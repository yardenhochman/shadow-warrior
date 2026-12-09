// The SHOUT strip on the wire is the brain's own strip (Yarden 6.12: the dad9da1 build-up flicker "does not show on the
// strip"). The brain drives one home strip as column 0 alone (brain-rs config.yaml wled: "one strip = column 0"); the page
// renders five columns, each with its own seeded SHOUT layers (presets/layer.rs ShoutElec seed per column). The `one` strip
// layout took the per-LED maximum over the five, so a dip (flicker, the dark gaps around an arc) showed only where all
// five columns dipped at once: the strip got a flattened bar. In SHOUT the strip must be column 0.
// The engine page (?engine=1&picks=0) on its own bridge, the preset pinned, a held phone Shout button (main.js: shout 450 ms,
// then 400 ms every 350 ms) through WARMING; every frame the wasm renderer returns and every frame on the bridge socket is
// recorded. Checks: each WARMING wire frame is column 0 of a render (or of two folded by the 35 fps sampler, live.js frame),
// never the max over the columns; the FIGHT strip is still the max over the columns (a punch on any column shows).
//   WLED_HOST= uv run simulator/live/bridge.py --no-ble --no-picks-commit --port <free port> --host 127.0.0.1 --wled 127.0.0.77
//   LIVE_URL=http://127.0.0.1:<port>/ PLAYWRIGHT_CORE=... CHROMIUM=/usr/bin/chromium node simulator/web/test/shout_wire_e2e.mjs
// FIGHT runs with the output envelope off (out_release_ms 0), see the comment in the page script.
// A bug this still misses: whether the SHOUT look itself reads on the real LEDs (bus brightness 37, how deep a dip is
// against the held-shout layers); that is a look question, measured on frames, not a parity one.
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_CORE || 'playwright-core');
const BASE = (process.env.LIVE_URL || 'http://127.0.0.1:8772/').replace(/\/?$/, '/');
if (/:8091\//.test(BASE)) { console.log('refusing to drive the live :8091 bridge'); process.exit(2); }
const env = { ...process.env }; delete env.DISPLAY; delete env.WAYLAND_DISPLAY;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const problems = [], results = [];
const check = (ok, msg) => { if (!ok) problems.push(msg); results.push(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); };

const browser = await chromium.launch({ executablePath: process.env.CHROMIUM || undefined, headless: true, env,
  args: ['--autoplay-policy=no-user-gesture-required', '--ozone-platform=headless', '--mute-audio', '--disable-background-timer-throttling', '--disable-renderer-backgrounding'] });
let wire, renders, fightFrom;
try {
  const page = await (await browser.newContext({ viewport: { width: 900, height: 700 } })).newPage();
  page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
  await page.addInitScript(() => {
    window.__wire = [];
    const send = WebSocket.prototype.send;
    WebSocket.prototype.send = function (d) {
      if (d instanceof Uint8Array && d.length >= 540) window.__wire.push({ s: window.sim?.state, d: Array.from(d.slice(0, 540)) });
      return send.call(this, d);
    };
  });
  await page.goto(BASE + 'simulator/web/index.html?live=1&engine=1&picks=0#arena');
  await page.waitForFunction(() => window.sim?.engine && window.sim.live?.connected, null, { timeout: 20000 });
  await page.evaluate(async () => {
    // every frame the brain renderer returns: its column 0 and the max over its columns (LED 0 first, 180 LEDs each)
    const { LedRenderer } = await import('./js/led-wasm/shadow_warrior_led_wasm.js');
    const render = LedRenderer.prototype.render;
    window.__renders = [];
    LedRenderer.prototype.render = function (dt) {
      const f = render.call(this, dt), n = f.length / 15;
      if (n === 180) {
        const c0 = Array.from(f.slice(0, 540)), mx = c0.slice();
        for (let c = 1; c < 5; c++) for (let i = 0; i < 540; i++) mx[i] = Math.max(mx[i], f[c * 540 + i]);
        window.__renders.push({ s: window.sim.state, c0, mx });
      }
      return f;
    };
    const cmd = (m) => window.sim.engine.onMessage({ type: 'cmd', ...m });
    const { allOn } = await import('./js/controls.js');
    cmd({ cmd: 'controls', state: allOn() });
    // out_release_ms 0 (diagnosis 7.12 of the old "FIGHT keeps the max: 0 of 44"): since 8d3217e/29a035a the FIGHT frame on the wire
    // goes through the 60 ms output envelope (smooth.rs, Yarden 6.12), so it is no longer byte-equal to a render. The envelope
    // is switched off here to compare the layout (max over the columns) on its own; the envelope has its own checks
    // (punch_flash_e2e, punch_frames_e2e).
    cmd({ cmd: 'tunables', values: { synth_shout_db: 69, out_release_ms: 0, out_floor: 0, punch_fx_v2: 0 } }); // punch_fx_v2 0: under Punch v2 (the default since 8.12) the FIGHT wire frame is the renderer's base plus the beat dance plus the punch, not a render's bytes; this check compares the column layout alone
    cmd({ cmd: 'preset', pin: 'ice_ghost' });
    cmd({ cmd: 'sensor', on: true });
  });
  await sleep(800);
  await page.evaluate(() => window.sim.jump('WARMING'));
  await sleep(1000);
  await page.evaluate(() => { const cmd = (m) => window.sim.engine.onMessage({ type: 'cmd', ...m }); cmd({ cmd: 'shout', ms: 450 }); window.__hold = setInterval(() => cmd({ cmd: 'shout', ms: 400 }), 350); });
  for (let i = 0; i < 300; i++) { if (await page.evaluate(() => window.sim.state) === 'FIGHT') break; await sleep(100); }
  await sleep(1500);
  await page.evaluate(() => clearInterval(window.__hold));
  // the fight-start explosion is drawn by the page on top of the brain's frame (not in the renders compared here): let it end, and compare only what follows
  await sleep(3500);
  await page.evaluate(() => { window.__fightFrom = window.__wire.length; });
  // punches in FIGHT: a punch lights one column more than the others, so max-over-columns and column 0 differ there
  for (let i = 0; i < 5; i++) { await page.evaluate((p) => window.sim.engine.onMessage({ type: 'cmd', cmd: 'punch', power: p }), 60 + i * 8); await sleep(350); }
  await sleep(500);
  ({ wire, renders, fightFrom } = await page.evaluate(() => ({ wire: window.__wire, renders: window.__renders, fightFrom: window.__fightFrom })));
} finally { await browser.close(); }

const key = (a) => a.join(',');
const fold = (a, b) => a.map((v, i) => Math.max(v, b[i]));
const sets = (s, k) => { const r = renders.filter((x) => x.s === s), out = new Set(r.map((x) => key(x[k]))); for (let i = 1; i < r.length; i++) out.add(key(fold(r[i - 1][k], r[i][k]))); return out; };
const lit = (d) => d.some((v) => v > 0);
const ww = wire.filter((f) => f.s === 'WARMING' && lit(f.d)).slice(2); // the first frames can still hold the last IDLE frame (fold)
const c0 = sets('WARMING', 'c0'), mx = sets('WARMING', 'mx');
const isC0 = ww.filter((f) => c0.has(key(f.d))).length, isMax = ww.filter((f) => mx.has(key(f.d)) && !c0.has(key(f.d))).length;
check(ww.length > 60, `${ww.length} lit WARMING frames on the bridge socket`);
check(isC0 === ww.length, `every WARMING wire frame is the brain's column 0 (one render or two folded): ${isC0} of ${ww.length} (${isMax} are the max over the columns)`);
const differ = renders.filter((x) => x.s === 'WARMING' && key(x.c0) !== key(x.mx)).length;
check(differ > 20, `the columns differ in SHOUT (${differ} renders), so this check can tell column 0 from the max`);
// FIGHT: for about 6 frames after each punch the wire frame is a render's max plus a decaying extra (up to ~30 per channel, whitish; measured 7.12 with the
// output envelope off, so not the OutputSmoother; its source is not pinned down: an open question in the 7.12 report). So the comparison is "dominates the max over the columns of a render whose columns differ", with that bounded extra.
// Column 0 alone cannot pass it: where a punch lights one column more than the others the max is far above column 0 (by 100+), not by the extra.
const fw = wire.slice(fightFrom).filter((f) => f.s === 'FIGHT' && lit(f.d)).slice(3);
const diffr = renders.filter((x) => x.s === 'FIGHT' && key(x.c0) !== key(x.mx));
const EXTRA = 70;
const dominates = (d, m) => { for (let i = 0; i < d.length; i++) if (d[i] < m[i] - 2 || d[i] > m[i] + EXTRA) return false; return true; };
const fIsMax = fw.filter((f) => diffr.some((r) => dominates(f.d, r.mx))).length;
const fIsC0 = fw.filter((f) => diffr.some((r) => dominates(f.d, r.c0) && !dominates(f.d, r.mx))).length;
check(diffr.length > 5, `the columns differ in FIGHT (${diffr.length} renders), so this check can tell column 0 from the max`);
check(fw.length > 10 && fIsMax >= 10 && fIsMax > fIsC0, `FIGHT keeps the max over the columns: ${fIsMax} of ${fw.length} frames sit on a render's max over the columns (${fIsC0} on its column 0 only)`);
console.log(results.join('\n'));
if (problems.length) { console.log(`\n${problems.length} problem(s)`); process.exit(1); }
console.log(`\nall ${results.length} checks passed`);
