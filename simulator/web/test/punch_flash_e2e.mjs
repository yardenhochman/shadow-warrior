// The impact flash on the home strip's real settings (Yarden 5.12 evening, watching the strip: "I'm still missing the flash you get
// when you land the punch, before the upward wave"). An engine page (?engine=1&picks=0) on its own bridge with what the live engine
// ran: Controls all on, beat_dance 2, drum_hits 3 (and 2), the fight song playing, preset neon_dojo; punches of power 30 / 55 / 80 / 95.
// Checked on the frames sent to the bridge (the one-column home strip, <= 35 fps): from the first frame after the hit, >= 3 flash frames spanning >= 60 ms in which the
// lower 30 % is >= 0.6 and whitish (min/max channel >= 0.4; before the fix a strong punch flashed in the scene's own magenta),
// with nothing of the rise above LED 120 yet, and the rise climbing above the flash zone afterwards. One column's own flash
// length (what a station strip shows; before the fix 40 ms full) is checked frame-exactly in brain-rs led stage_tests
// `the_flash_holds_for_its_whole_length_before_the_rise` (page frames jitter too much for it here).
//   WLED_HOST= uv run simulator/live/bridge.py --no-ble --no-picks-commit --port <free port> --host 127.0.0.1 --wled 127.0.0.7
//   SIM_URL=http://127.0.0.1:<port>/simulator/web/index.html PLAYWRIGHT_CORE=... CHROMIUM=/usr/bin/chromium node simulator/web/test/punch_flash_e2e.mjs
// Needs the untracked music/*.mp3 (skips clearly without them).
// A bug this still misses: a flash that leaves the bridge right but is dimmed on the strip (WLED's power limiter, 1800 mA here:
// the flash frames estimate ~1.1-1.5 A, under it) or that the eye merges with the beat; check it on the strip.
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
        const n = d.length / 3, nl = Math.floor(n * 0.3); let low = 0, white = 0, hi = -1;
        for (let i = 0; i < n; i++) {
          const r = d[i * 3], g = d[i * 3 + 1], b = d[i * 3 + 2], mx = Math.max(r, g, b);
          if (i < nl) { low += mx / 255; white += Math.min(r, g, b) / Math.max(mx, 1); }
          if (mx > 51) hi = i;
        }
        window.__wire.push({ t: performance.now(), low: low / nl, white: white / nl, hi });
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
    cmd({ cmd: 'tunables', values: { beat_dance: 2, drum_hits: drums, festive_from_power: 40, strong_punch_power: 75, punch_flash_ms: 80 } });
    cmd({ cmd: 'sensor', on: true });
  }, drums);
  // FIGHT plays its own song: wait until it is playing (the beat dance and drum hits draw over it)
  await page.evaluate(() => { window.sim.jump('FIGHT'); window.sim.engine.onMessage({ type: 'cmd', cmd: 'preset', pin: 'neon_dojo' }); });
  await page.waitForFunction(() => (window.sim.brainLeds.music()?.t ?? 0) > 1, null, { timeout: 15000 }).catch(() => {});
  await sleep(1000);
  const hits = [];
  for (const p of POWERS) { hits.push({ p, ...await page.evaluate((p) => { const t = performance.now(); window.sim.punch(p); return { t, mt: window.sim.brainLeds.music()?.t ?? null }; }, p) }); await sleep(1800); }
  const { wire, st, preset, cfg } = await page.evaluate(() => ({ wire: window.__wire, st: window.sim.state, preset: window.sim.brainLeds.status().preset, cfg: { b: window.sim.cfg.beat_dance, d: window.sim.cfg.drum_hits } }));
  const mt = Math.min(...hits.map((h) => h.mt ?? 0)); // the song plays at every punch (the beat dance is drawn)
  check(st === 'FIGHT' && preset === 'neon_dojo' && mt > 1 && cfg.b === 2 && cfg.d === drums, `drums ${drums}: ${st}, ${preset}, the fight's song playing at every punch (from ${mt.toFixed(1)} s), beat_dance ${cfg.b}, drum_hits ${cfg.d}`);
  for (const h of hits) {
    // the bridge frames: >= 3 bright whitish flash frames over >= 60 ms, nothing above LED 120 yet, then the rise above the flash
    const wf = wire.filter((f) => f.t >= h.t - 1 && f.t <= h.t + 700);
    const fl = []; for (const f of wf) { if (f.low >= 0.6 && f.white >= 0.4 && f.hi < 120) fl.push(f); else if (fl.length) break; }
    const span = fl.length ? fl[fl.length - 1].t - fl[0].t : 0;
    const desc = wf.slice(0, 7).map((f) => `${(f.t - h.t).toFixed(0)}ms ${f.low.toFixed(2)}/${f.white.toFixed(2)}/${f.hi}`).join(', ');
    check(fl.length >= 3 && span >= 60 && fl[0] === wf[0], `drums ${drums}, power ${h.p}: ${fl.length} flash frames over ${span.toFixed(0)} ms on the bridge socket (low/white/top: ${desc})`);
    const after = wf.filter((f) => fl.length && f.t > fl[fl.length - 1].t);
    check(after.some((f) => f.hi > Math.max(...fl.map((x) => x.hi)) + 10), `drums ${drums}, power ${h.p}: then the rise climbs above the flash (top LEDs ${after.slice(0, 8).map((f) => f.hi).join(',')})`);
  }
  await browser.close();
  await sleep(500);
}
for (const r of results) console.log(`ok   ${r}`);
for (const p of problems) console.log(`FAIL ${p}`);
console.log(problems.length ? `${problems.length} PROBLEMS` : 'NO PROBLEMS');
process.exit(problems.length ? 1 : 0);
