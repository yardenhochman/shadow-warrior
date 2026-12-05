// The COOLDOWN light on the PC engine page, on the frames it sends to the bridge (Yarden 5.12: "a full yellow light that slowly
// empties, to show how much time is left until the cooldown ends"). The engine page (?engine=1&picks=0) on its own bridge, a
// cooldown of COOL s (tunable cooldown_duration_sec), a jump to COOLDOWN: every frame of the one-column strip on the bridge socket is
// recorded. Checks: the strip is lit yellow (red > green > blue = 0) from the first second, lit LED count falls linearly and never
// rises (half at half time, +-6 %), empties from the top (lit LEDs always start at LED 0 with at most a 3-LED soft edge), is down to a dimming last LED on the arena's last cooldown frame, no black frame before that and no frame-to-frame jump of the level over 8 % of the strip;
// then with `cooldown_light` 0 the old fade (the preset's colour, lit everywhere). OUT=<dir> writes frames.json for the time-strip PNG.
//   WLED_HOST= uv run simulator/live/bridge.py --no-ble --no-picks-commit --port <free port> --host 127.0.0.1 --wled 127.0.0.77
//   LIVE_URL=http://127.0.0.1:<port>/ PLAYWRIGHT_CORE=... CHROMIUM=/usr/bin/chromium [COOL=20] [OUT=dir] node simulator/web/test/cooldown_light_e2e.mjs
// A bug this still misses: how the strip looks (brightness, banding at WLED's bus brightness 37, the edge on real LEDs); look at it.
import { createRequire } from 'module';
import { writeFileSync, mkdirSync } from 'fs';
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_CORE || 'playwright-core');
const BASE = (process.env.LIVE_URL || 'http://127.0.0.1:8771/').replace(/\/?$/, '/');
if (/:8091\//.test(BASE)) { console.log('refusing to drive the live :8091 bridge'); process.exit(2); }
const COOL = Number(process.env.COOL || 20);
const env = { ...process.env }; delete env.DISPLAY; delete env.WAYLAND_DISPLAY;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const problems = [], results = [];
const check = (ok, msg) => { if (!ok) problems.push(msg); results.push(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); };

async function run(light) {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM || undefined, headless: true, env,
    args: ['--autoplay-policy=no-user-gesture-required', '--ozone-platform=headless', '--mute-audio', '--disable-background-timer-throttling', '--disable-renderer-backgrounding'] });
  try {
    const page = await (await browser.newContext({ viewport: { width: 900, height: 700 } })).newPage();
    page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
    await page.addInitScript(() => {
      window.__wire = [];
      const send = WebSocket.prototype.send;
      WebSocket.prototype.send = function (d) {
        if (d instanceof Uint8Array && d.length >= 540) window.__wire.push({ t: performance.now(), d: Array.from(d.slice(0, 540)) });
        return send.call(this, d);
      };
    });
    await page.goto(BASE + 'simulator/web/index.html?live=1&engine=1&picks=0#arena');
    await page.waitForFunction(() => window.sim?.engine && window.sim.live?.connected, null, { timeout: 20000 });
    await page.evaluate(async ({ light, COOL }) => {
      const cmd = (m) => window.sim.engine.onMessage({ type: 'cmd', ...m });
      const { allOn } = await import('./js/controls.js');
      cmd({ cmd: 'controls', state: allOn() });
      cmd({ cmd: 'tunables', values: { cooldown_light: light, cooldown_duration_sec: COOL } });
      cmd({ cmd: 'sensor', on: true });
    }, { light, COOL });
    await sleep(500);
    const t0 = await page.evaluate(() => { window.sim.jump('COOLDOWN'); return performance.now(); });
    await sleep(2000);
    const st = await page.evaluate(() => window.sim.state);
    let endT = null;
    for (let i = 0; i < (COOL + 8) * 10; i++) { // until the arena leaves COOLDOWN
      if (await page.evaluate(() => window.sim.state) !== 'COOLDOWN') { endT = await page.evaluate(() => performance.now()); break; }
      await sleep(100);
    }
    await sleep(1500);
    const wire = await page.evaluate(() => window.__wire);
    return { wire: wire.filter((f) => f.t >= t0 - 100).map((f) => ({ t: (f.t - t0) / 1000, d: f.d })), st, endT: endT == null ? null : (endT - t0) / 1000 };
  } finally { await browser.close(); }
}
const lit = (d) => { let s = 0, top = -1, n = 0; for (let i = 0; i < 180; i++) { const m = Math.max(d[i * 3], d[i * 3 + 1], d[i * 3 + 2]); if (m > 0) { top = i; n++; } s += m; } return { sum: s, top, n }; };

const on = await run(1);
check(on.st === 'COOLDOWN' && on.endT != null, `the engine entered COOLDOWN and left it after ${on.endT?.toFixed(1)} s (cooldown_duration_sec ${COOL})`);
const end = on.endT ?? COOL;
const fr = on.wire.filter((f) => f.t < end + 0.3);
check(fr.length > 15 * COOL * 0.5, `${fr.length} frames on the bridge socket during the cooldown`);
const peak = Math.max(...fr.map((f) => lit(f.d).sum / 180)); // mean of the max channel at full = the light's level
const g = fr.filter((f) => f.t > 1.0 && f.t < end - 0.2);
const f0 = g[0], fh = fr.reduce((b, f) => Math.abs(f.t - end / 2) < Math.abs(b.t - end / 2) ? f : b);
const px = (f, i) => f.d.slice(i * 3, i * 3 + 3);
const [r, gg, b] = px(f0, 0);
check(r > 80 && gg > 0.4 * r && gg < 0.95 * r && b <= 2, `yellow from the first second: LED 0 = ${r},${gg},${b} at ${f0.t.toFixed(1)} s`);
check(lit(f0.d).n >= 180 * (1 - f0.t / end) - 8, `full at the start (less what the first second drained): ${lit(f0.d).n} of 180 LEDs lit at ${f0.t.toFixed(1)} s`);
const frac = (f) => lit(f.d).sum / 180 / peak;
const half = frac(fh);
check(Math.abs(half - 0.5) < 0.06, `half the light at half the time: ${half.toFixed(2)} at ${fh.t.toFixed(1)} s of ${end.toFixed(1)}`);
let worst = 0, black = 0, rise = 0, prev = null;
for (const f of fr) {
  if (f.t < 1 || f.t > end - 0.5) { prev = frac(f); continue; }
  const v = frac(f);
  if (lit(f.d).n === 0) black++;
  if (prev != null) { worst = Math.max(worst, Math.abs(v - prev)); if (v > prev + 0.02) rise++; }
  prev = v;
}
check(black === 0, `no black frame before the end (${black})`);
check(worst < 0.08, `the level moves smoothly: largest step ${worst.toFixed(3)} of the strip between frames`);
check(rise === 0, `it only drains (${rise} frames brighter than the one before)`);
const from = (f) => { const d = f.d; let hole = 0, seen = false; for (let i = 0; i < 180; i++) { const m = Math.max(d[i * 3], d[i * 3 + 1], d[i * 3 + 2]); if (m === 0) seen = true; else if (seen) hole++; } return hole; };
check(g.every((f) => from(f) === 0), 'lit LEDs always start at LED 0: it drains from the top, with no hole');
const lastCd = fr.filter((f) => f.t <= end + 0.1 && f.d[0] > 0 && f.d[1] > 0.4 * f.d[0] && f.d[2] === 0 && lit(f.d).n < 180).slice(-3); // the last frames the arena draws as COOLDOWN, before the next state's own first frame
const mx = (f) => Math.max(...f.d);
check(lastCd.length > 0 && lastCd.at(-1).t > end - 0.25 && lit(lastCd.at(-1).d).n <= 1 && mx(lastCd.at(-1)) < 0.25 * Math.max(...g.map(mx)), `empty at the end: the last cooldown frame (${lastCd.at(-1)?.t.toFixed(2)} s of ${end.toFixed(2)}) has ${lit(lastCd.at(-1).d).n} LED lit at ${mx(lastCd.at(-1))}/${Math.max(...g.map(mx))}`);
const at90 = frac(fr.reduce((b2, f) => Math.abs(f.t - end * 0.9) < Math.abs(b2.t - end * 0.9) ? f : b2));
check(at90 > 0.03 && at90 < 0.2, `still a little at 90 % of the time: ${at90.toFixed(2)}`);

const off = await run(0);
const o = off.wire.find((f) => f.t > 3 && f.t < 6);
check(o && lit(o.d).n === 180 && lit(o.d).sum > 0, `cooldown_light 0: the old fade in the fight's colour, lit on every LED at 3-6 s, not a drain (${o?.d.slice(0, 3)})`);

if (process.env.OUT) { mkdirSync(process.env.OUT, { recursive: true }); writeFileSync(process.env.OUT + '/frames.json', JSON.stringify({ cool: COOL, end, frames: on.wire.map((f) => ({ t: f.t, d: f.d })) })); }
console.log(results.join('\n'));
if (problems.length) { console.log(`\n${problems.length} problem(s)`); process.exit(1); }
console.log(`\nall ${results.length} checks passed`);
