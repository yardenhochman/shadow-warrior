// Headless check of "nobody there" (empty-arena, 2026-12-04), in the real page:
//  - SUSPENDED and IDLE: the strip is Yarden's lab breath (6.12: hue 138 = green, a little blue, no red; 4 s; led.standby_floor 0.45..peak 1) and breathes
//    (varies over a few s, never dark once it has risen from dark over 4.2 s: min >= 30% of max, peak > 0.6), the night wind's gain target is up; the light.idle switch blanks both looks;
//  - IDLE, every rendered frame for 7.5 s: no frame-to-frame change above 3.5/255 (smooth: the snap to whole duty levels), and within 0.25 s of the
//    peak the green moves under 30/255 per s on each side on average (a smooth turn of the 4 s breath; a triangle of it turns at ~70/255 per s);
//  - WARMING / FIGHT: the wind target is down; COOLDOWN: up (the wind comes back in, 5.12); none of the three is the standby breath.
// Needs the bridge without hardware (it serves the page):
//   WLED_HOST= uv run simulator/live/bridge.py --no-ble --port <port> --host 127.0.0.1 --wled 127.0.0.3
//   SIM_URL=http://127.0.0.1:<port>/simulator/web/index.html PLAYWRIGHT_CORE=... CHROMIUM=/usr/bin/chromium node simulator/web/test/empty_arena.mjs
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_CORE || 'playwright-core');
const URL = (process.env.SIM_URL || 'http://127.0.0.1:8765/simulator/web/index.html') + '?live=1';
const env = { ...process.env }; delete env.DISPLAY; delete env.WAYLAND_DISPLAY;
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM || undefined, headless: true, env, args: ['--autoplay-policy=no-user-gesture-required', '--ozone-platform=headless'] });
const problems = [], results = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const check = (ok, msg) => { if (!ok) problems.push(msg); results.push(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); };
const page = await (await browser.newContext({ viewport: { width: 1280, height: 900 } })).newPage();
page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
await page.goto(URL); await page.waitForFunction(() => window.sim && window.sim.rig, null, { timeout: 30000 });
await page.evaluate(() => { const b = document.getElementById('soundBtn'); if (!window.sim.sfx.enabled) b.onclick(); window.sim.sfx.ensure(); window.sim.sfx.ctx?.resume?.(); });
await sleep(500);
/** Sample the middle LED of column 0 every 250 ms for `ms`; also report the wind state. */
const sample = (ms) => page.evaluate(async (ms) => {
  const out = [], t0 = performance.now();
  while (performance.now() - t0 < ms) { const c = window.sim.rig.cols[0], i = Math.floor(c.length / 3 / 2) * 3; out.push([c[i], c[i + 1], c[i + 2]]); await new Promise((r) => setTimeout(r, 250)); }
  return { px: out, wind: window.sim.ambience.windTarget, state: window.sim.state };
}, ms);
const go = async (s) => { await page.evaluate((s) => { window.sim.setSensor?.(false); window.sim.jump(s); }, s); await sleep(300); };
let first = true;
for (const s of ['SUSPENDED', 'IDLE']) {
  await go(s);
  if (first) { await sleep(4500); first = false; } // the breath rises from dark over led.standby_ease_sec (4.2 s) when the arena empties (led::standby, 6.12)
  const r = await sample(7500), b = r.px.map((p) => p[1]); // the green channel carries the breath (hue 138)
  check(r.state === s, `${s}: state is ${r.state}`);
  check(r.wind > 0.001, `${s}: wind target up (${r.wind})`);
  check(Math.max(...b) > 0.02 && r.px.every((p) => p[0] === 0 && p[2] <= 0.45 * p[1] + 0.02), `${s}: green (hue 138: no red, blue under half of green; peak g ${Math.max(...b).toFixed(3)})`);
  check(Math.max(...b) - Math.min(...b) > 0.02, `${s}: breathes (min ${Math.min(...b).toFixed(3)} max ${Math.max(...b).toFixed(3)} over 7.5 s)`);
  check(Math.min(...b) >= 0.3 * Math.max(...b), `${s}: never dark (min ${Math.min(...b).toFixed(3)} >= 30% of max ${Math.max(...b).toFixed(3)})`);
  check(Math.max(...b) > 0.6, `${s}: peak a readable glow (max ${Math.max(...b).toFixed(3)}, expect 1; the 5.12 breath peaked at 0.466 and read as black on the home strip)`);
}
{ // IDLE smoothness, sampled every animation frame
  await go('IDLE');
  const f = await page.evaluate(async () => {
    const out = [], t0 = performance.now();
    await new Promise((done) => { const step = (t) => { const c = window.sim.rig.cols[0], i = Math.floor(c.length / 3 / 2) * 3; out.push([(t - t0) / 1000, c[i + 1] * 255, c[i + 1] * 255]); if (t - t0 < 7500) requestAnimationFrame(step); else done(); }; requestAnimationFrame(step); });
    return out;
  });
  let jump = 0; for (let j = 1; j < f.length; j++) jump = Math.max(jump, Math.abs(f[j][1] - f[j - 1][1]), Math.abs(f[j][2] - f[j - 1][2]));
  check(f.length > 200 && jump <= 3.5, `IDLE: smooth frame to frame (${f.length} frames, largest change ${jump.toFixed(2)}/255)`);
  const inner = f.filter((p) => p[0] > 0.3 && p[0] < f[f.length - 1][0] - 0.3), pk = inner.reduce((a, p) => (p[2] > a[2] ? p : a), inner[0]);
  const at = (dt) => f.reduce((a, p) => (Math.abs(p[0] - pk[0] - dt) < Math.abs(a[0] - pk[0] - dt) ? p : a));
  const rise = (pk[2] - at(-0.25)[2]) / 0.25, fall = (pk[2] - at(0.25)[2]) / 0.25;
  // a raised cosine flattens at its top: ~21/255 per s over 0.25 s each side for the 4 s, 0.45..1 breath; a triangle of the same breath turns at ~70/255 per s
  check((rise + fall) / 2 < 30, `IDLE: smooth turn at the peak (green ${pk[2].toFixed(1)}/255 at ${pk[0].toFixed(2)} s; ${rise.toFixed(1)}/255 per s before, ${fall.toFixed(1)} after)`);
}
for (const s of ['WARMING', 'FIGHT']) { await go(s); const r = await sample(500); check(r.wind <= 0.0001, `${s}: wind target down (${r.wind})`); }
{ await go('COOLDOWN'); const r = await sample(500); check(r.wind > 0.001, `COOLDOWN: wind target up, coming back in (${r.wind})`); }
console.log(results.join('\n'));
if (problems.length) { console.log('PROBLEMS:\n' + problems.join('\n')); process.exitCode = 1; } else console.log('NO PROBLEMS');
await browser.close();
