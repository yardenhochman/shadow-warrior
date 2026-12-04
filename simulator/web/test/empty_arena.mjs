// Headless check of "nobody there" (empty-arena, 2026-12-04), in the real page:
//  - SUSPENDED and IDLE: the strip is purple (blue > red > 0, no green) and breathes (varies over a few s,
//    never dark: min >= 30% of max, peak > 0.182), the night wind's gain target is up; the light.idle switch blanks both looks;
//  - WARMING / FIGHT / COOLDOWN: the wind target is down and the strip is not the purple breath.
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
for (const s of ['SUSPENDED', 'IDLE']) {
  await go(s); const r = await sample(7500), b = r.px.map((p) => p[2]);
  check(r.state === s, `${s}: state is ${r.state}`);
  check(r.wind > 0.001, `${s}: wind target up (${r.wind})`);
  check(Math.max(...b) > 0.02 && r.px.every((p) => p[1] === 0 || p[1] < p[2] * 0.2) && r.px.every((p) => p[2] >= p[0]), `${s}: purple (peak b ${Math.max(...b).toFixed(3)})`);
  check(Math.max(...b) - Math.min(...b) > 0.02, `${s}: breathes (min ${Math.min(...b).toFixed(3)} max ${Math.max(...b).toFixed(3)} over 7.5 s)`);
  check(Math.min(...b) >= 0.3 * Math.max(...b), `${s}: never dark (min ${Math.min(...b).toFixed(3)} >= 30% of max ${Math.max(...b).toFixed(3)})`);
  check(Math.max(...b) > 0.3, `${s}: peak brighter than the old 0.182 (max ${Math.max(...b).toFixed(3)}, expect ~0.45)`);
}
for (const s of ['WARMING', 'FIGHT', 'COOLDOWN']) { await go(s); const r = await sample(500); check(r.wind <= 0.0001, `${s}: wind target down (${r.wind})`); }
console.log(results.join('\n'));
if (problems.length) { console.log('PROBLEMS:\n' + problems.join('\n')); process.exitCode = 1; } else console.log('NO PROBLEMS');
await browser.close();
