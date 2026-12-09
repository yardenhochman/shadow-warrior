// The impact flash on the home strip's real settings (Yarden 5.12 evening, watching the strip: "the flash itself, and only it, on the
// whole strip"). An engine page (?engine=1&picks=0) on its own bridge with what the live engine ran: Controls all on,
// beat_dance 2, drum_hits 3 (and 2), the fight song playing, preset neon_dojo; punches of power 30 / 55 / 80 / 95.
// Checked on the frames sent to the bridge (the one-column home strip, <= 35 fps): from the first frame after the hit, >= 2 flash
// frames spanning >= 40 ms in which ALL 180 LEDs are one and the same colour (no beat dance, no preset base, no rise, no drum
// hits), bright (brightest channel >= 0.85), near-white for a strong punch (min/max channel >= 0.7); then the first frame after
// them is a normal one (not one colour) with the rise low on the strip, and the rise climbs. The flash frames stay under a
// quarter second (the echoes of a strong or festive punch come later as short flashes of the same kind). One column's own flash
// length (130 ms, the default) is checked frame-exactly in brain-rs led stage_tests `the_flash_is_the_whole_strip_and_nothing_else_for_its_whole_length`.
//   WLED_HOST= uv run simulator/live/bridge.py --no-ble --no-picks-commit --port <free port> --host 127.0.0.1 --wled 127.0.0.61
//   SIM_URL=http://127.0.0.1:<port>/simulator/web/index.html PLAYWRIGHT_CORE=... CHROMIUM=/usr/bin/chromium node simulator/web/test/punch_flash_e2e.mjs
// Needs the untracked music/*.mp3 (skips clearly without them).
// A bug this still misses: a flash that leaves the bridge right but is dimmed on the strip (WLED's power limiter, 1000 mA on the home controller (the older "1800" is set nowhere): the
// bridge's brightness 0.7 and WLED's bus brightness keep a full-strip white near 1 A by estimate, under it) or cut by the
// controller; check it on the strip.
import { createRequire } from 'module';
import { existsSync } from 'fs';
import { fileURLToPath } from 'url';
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_CORE || 'playwright-core');
if (!existsSync(fileURLToPath(new URL('../../../music/01-doom-rip-and-tear.mp3', import.meta.url)))) { console.log('SKIP: music/01-doom-rip-and-tear.mp3 is not here (untracked audio)'); process.exit(0); }
const URL0 = (process.env.SIM_URL || 'http://127.0.0.1:8765/simulator/web/index.html') + '?live=1&engine=1&picks=0#arena';
const env = { ...process.env }; delete env.DISPLAY; delete env.WAYLAND_DISPLAY;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const problems = [], results = [];
const check = (ok, what) => { (ok ? results : problems).push(what); };
const POWERS = [30, 55, 80, 95];
for (const drums of [3, 2]) {
  // a browser per run: the bridge takes the newest engine, and the last one must be gone (not just its page closed)
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM || undefined, headless: true, env,
    args: ['--autoplay-policy=no-user-gesture-required', '--ozone-platform=headless', '--mute-audio', '--disable-background-timer-throttling', '--disable-renderer-backgrounding'] });
  const page = await (await browser.newContext({ viewport: { width: 900, height: 700 } })).newPage();
  page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
  await page.addInitScript(() => {
    window.__wire = [];
    const send = WebSocket.prototype.send;
    WebSocket.prototype.send = function (d) {
      if (d instanceof Uint8Array && d.length >= 540) {
        const n = d.length / 3; let uni = true, hi = -1, mxs = 0, mns = 0;
        for (let i = 0; i < n; i++) {
          const r = d[i * 3], g = d[i * 3 + 1], b = d[i * 3 + 2], mx = Math.max(r, g, b);
          if (r !== d[0] || g !== d[1] || b !== d[2]) uni = false;
          if (mx > 51) hi = i;
        }
        const mx0 = Math.max(d[0], d[1], d[2]);
        window.__wire.push({ t: performance.now(), uni, level: mx0 / 255, white: Math.min(d[0], d[1], d[2]) / Math.max(mx0, 1), hi });
      }
      return send.call(this, d);
    };
  });
  await page.goto(URL0);
  await page.waitForFunction(() => window.sim?.engine && window.sim.live?.connected, null, { timeout: 20000 });
  await page.evaluate(async (drums) => {
    const cmd = (m) => window.sim.engine.onMessage({ type: 'cmd', ...m });
    const { allOn } = await import('./js/controls.js');
    cmd({ cmd: 'controls', state: allOn() });
    cmd({ cmd: 'tunables', values: { beat_dance: 2, drum_hits: drums, festive_from_power: 40, strong_punch_power: 75, punch_flash_ms: 130, punch_fx_v2: 0 /* the old punch: Punch v2 is the default since 8.12 */ } });
    cmd({ cmd: 'sensor', on: true });
  }, drums);
  // FIGHT plays its own song: wait until it is playing (the beat dance and drum hits draw over it)
  await page.evaluate(() => { window.sim.jump('FIGHT'); window.sim.engine.onMessage({ type: 'cmd', cmd: 'preset', pin: 'neon_dojo' }); });
  await page.waitForFunction(() => (window.sim.brainLeds.music()?.t ?? 0) > 1, null, { timeout: 15000 }).catch(() => {});
  await sleep(1000);
  // 4.5 s apart: one punch grows the beat dance part way up the strip (the full strip, Yarden 6.12) and it is back down
  // ~2.5 s later, so the top lit LED right after the next flash is the rise again, not the dance
  const hits = [];
  for (const p of POWERS) { hits.push({ p, ...await page.evaluate((p) => { const t = performance.now(); window.sim.punch(p); return { t, mt: window.sim.brainLeds.music()?.t ?? null }; }, p) }); await sleep(4500); }
  const { wire, st, preset, cfg } = await page.evaluate(() => ({ wire: window.__wire, st: window.sim.state, preset: window.sim.brainLeds.status().preset, cfg: { b: window.sim.cfg.beat_dance, d: window.sim.cfg.drum_hits } }));
  const mt = Math.min(...hits.map((h) => h.mt ?? 0)); // the song plays at every punch (the beat dance is drawn)
  check(st === 'FIGHT' && preset === 'neon_dojo' && mt > 1 && cfg.b === 2 && cfg.d === drums, `drums ${drums}: ${st}, ${preset}, the fight's song playing at every punch (from ${mt.toFixed(1)} s), beat_dance ${cfg.b}, drum_hits ${cfg.d}`);
  for (const h of hits) {
    // the bridge frames: the flash (one colour on all LEDs) first, then the normal frame with the rise low on the strip, then the climb
    const wf = wire.filter((f) => f.t >= h.t - 1 && f.t <= h.t + 700);
    const fl = []; for (const f of wf) { if (f.uni) fl.push(f); else break; }
    const span = fl.length ? fl[fl.length - 1].t - fl[0].t : 0;
    const desc = wf.slice(0, 7).map((f) => `${(f.t - h.t).toFixed(0)}ms ${f.uni ? 'ONE' : 'mixed'} ${f.level.toFixed(2)}/${f.white.toFixed(2)}/${f.hi}`).join(', ');
    const strong = h.p >= 75;
    check(fl.length >= 2 && span >= 40 && fl[0] === wf[0] && fl.every((f) => f.level >= 0.85 && (!strong || f.white >= 0.7)), `drums ${drums}, power ${h.p}: ${fl.length} whole-strip flash frames over ${span.toFixed(0)} ms on the bridge socket, bright${strong ? ' and near-white' : ''} (level/white/top: ${desc})`);
    const after = wf.filter((f) => fl.length && f.t > fl[fl.length - 1].t);
    check(after.length > 0 && !after[0].uni && after[0].hi < 140, `drums ${drums}, power ${h.p}: the frame after the flash is a normal one with the rise low (under 140: a power-95 rise is at ~125 by 150-170 ms; top LED ${after[0]?.hi})`);
    check(after.some((f) => !f.uni && f.hi > after[0].hi + 10), `drums ${drums}, power ${h.p}: then the rise climbs (top LEDs ${after.filter((f) => !f.uni).slice(0, 8).map((f) => f.hi).join(',')})`);
  }
  await browser.close();
  await sleep(500);
}
for (const r of results) console.log(`ok   ${r}`);
for (const p of problems) console.log(`FAIL ${p}`);
console.log(problems.length ? `${problems.length} PROBLEMS` : 'NO PROBLEMS');
process.exit(problems.length ? 1 : 0);
