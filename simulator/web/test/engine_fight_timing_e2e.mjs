// The PC engine's FIGHT timing on a test bridge (Yarden 5.12; inactivity 30 s since 10.12): GET /live/engine reports fight_inactivity_timeout_sec 30,
// fight_duration_sec 180, cooldown_duration_sec 30 and the heartbeat window 5; a remote's FIGHT with one punch ends by inactivity
// 30 s after that punch (not at 29), and COOLDOWN hands over to IDLE 30 s later. Wall-clock times, measured on the engine's state.
// Needs an engine on a test bridge, started with the code defaults (never the :8091 bridge):
//   WLED_HOST= uv run simulator/live/bridge.py --no-ble --port <port> --host 127.0.0.1 --wled 127.0.0.3
//   SW_ENGINE_PICKS=0 node simulator/live/engine.mjs --url http://127.0.0.1:<port> --mute --profile <fresh dir>
//   LIVE_URL=http://127.0.0.1:<port>/ PLAYWRIGHT_CORE=... CHROMIUM=/usr/bin/chromium node simulator/web/test/engine_fight_timing_e2e.mjs
// A bug this still misses: the 180 s fight length in the engine (only the tunable is read here; test/fight_stage.mjs runs it on a sim clock).
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_CORE || 'playwright-core');
const BASE = (process.env.LIVE_URL || 'http://127.0.0.1:8767/').replace(/\/?$/, '/');
if (/:8091\//.test(BASE)) { console.log('refusing to drive the live :8091 bridge'); process.exit(2); }
const env = { ...process.env }; delete env.DISPLAY; delete env.WAYLAND_DISPLAY;
const problems = [], results = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const check = (ok, msg) => { if (!ok) problems.push(msg); results.push(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); };
const engine = async () => { const r = await fetch(`${BASE}live/engine`); if (!r.ok) throw new Error(`/live/engine ${r.status}: start an engine on this bridge`); return r.json(); };
const stateNow = async () => (await engine()).arena?.currentState;
/** Poll the engine every 100 ms until the state differs from `from`; returns [state, ms]. */
async function waitLeave(from, t0, maxMs) {
  for (;;) { const s = await stateNow(); const dt = Date.now() - t0; if (s !== from || dt > maxMs) return [s, dt]; await sleep(100); }
}

const e = await engine();
const c = e.cfg || {};
check(c.fight_inactivity_timeout_sec === 30, `engine tunable fight_inactivity_timeout_sec = ${c.fight_inactivity_timeout_sec} (30)`);
check(c.fight_inactivity_warn_sec === 5, `engine tunable fight_inactivity_warn_sec = ${c.fight_inactivity_warn_sec} (heartbeat in the last 5 s)`);
check(c.fight_duration_sec === 180, `engine tunable fight_duration_sec = ${c.fight_duration_sec} (180)`);
check(c.cooldown_duration_sec === 30, `engine tunable cooldown_duration_sec = ${c.cooldown_duration_sec} (30)`);
check(e.ctl?.['light.fightlook'] === false && e.ctl?.['sound.shout'] === false, `engine Controls: FIGHT background look ${e.ctl?.['light.fightlook']}, shout chime ${e.ctl?.['sound.shout']} (both off)`);

const browser = await chromium.launch({ executablePath: process.env.CHROMIUM || undefined, headless: true, env, args: ['--ozone-platform=headless', '--mute-audio'] });
const page = await (await browser.newContext()).newPage();
page.on('pageerror', (err) => problems.push(`pageerror: ${err.message}`));
await page.goto(`${BASE}simulator/web/index.html?live=1#arena`);
await page.waitForFunction(() => window.sim?.remote?.active, null, { timeout: 15000 });
const cmd = (m) => page.evaluate((m) => window.sim.remote.cmd(m), m);
await cmd({ cmd: 'sensor', on: true });
await cmd({ cmd: 'jump', state: 'FIGHT' });
let s = null; for (let i = 0; i < 50 && s !== 'FIGHT'; i++) { await sleep(100); s = await stateNow(); }
check(s === 'FIGHT', `a remote's jump puts the engine in FIGHT (${s})`);
await sleep(2000);
await cmd({ cmd: 'punch', power: 50 });
const tPunch = Date.now();
const [after, ms] = await waitLeave('FIGHT', tPunch, 40000);
const info = (await engine()).arena;
check(after === 'COOLDOWN' && ms >= 29500 && ms <= 31600, `FIGHT ends ${(ms / 1000).toFixed(1)} s after the last punch -> ${after} (30 s, checked once a second)`);
const tCool = Date.now();
const [next, ms2] = await waitLeave('COOLDOWN', tCool, 40000);
check(next !== 'COOLDOWN' && ms2 >= 29000 && ms2 <= 31500, `COOLDOWN lasts ${(ms2 / 1000).toFixed(1)} s -> ${next} (30 s)`);
await cmd({ cmd: 'sensor', on: false });
await browser.close();
console.log(`engine arena after the fight: ${JSON.stringify(info).slice(0, 200)}`);
for (const r of results) console.log(r);
console.log(problems.length ? `${problems.length} PROBLEMS` : 'NO PROBLEMS');
process.exit(problems.length ? 1 : 0);
