// Headless frame check of the preset moments (brain-rs/led/src/presets/moments via the wasm MomentRenderer) on a
// local page: for every preset, pinned, with the Controls "Preset idle, fight start and victory" switch on, the LED columns are lit on
// every column in IDLE (the preset's idle look), WARMING, the FIGHT opening, FIGHT and the victory finale after a
// knock-out; with the switch off (the default) IDLE stays the idle glow and FIGHT has no opening.
// Run against any server of the repo root (e.g. the test bridge of engine_remote.mjs):
//   LIVE_URL=http://127.0.0.1:8767/ PLAYWRIGHT_CORE=<playwright-core> CHROMIUM=/usr/bin/chromium node simulator/web/test/preset_moments.mjs
// Env: SHOTS (screenshot dir: <preset>-<moment>.png of the LED panel). Exits 1 on any problem.
import { createRequire } from 'module';
import { mkdirSync } from 'fs';
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_CORE || 'playwright-core');

const BASE = (process.env.LIVE_URL || 'http://127.0.0.1:8767/').replace(/\/?$/, '/');
const OUT = process.env.SHOTS || 'sim-shots'; mkdirSync(OUT, { recursive: true });
const env = { ...process.env }; delete env.DISPLAY; delete env.WAYLAND_DISPLAY;
const problems = [], results = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const check = (ok, msg) => { if (!ok) problems.push(msg); results.push(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); return ok; };

const browser = await chromium.launch({ executablePath: process.env.CHROMIUM || undefined, headless: true, env, args: ['--ozone-platform=headless', '--mute-audio'] });
try {
  const page = await (await browser.newContext({ viewport: { width: 1280, height: 900 } })).newPage();
  page.on('console', (m) => { if (m.type() === 'error') problems.push(`console.error: ${m.text()}`); });
  page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
  await page.goto(`${BASE}simulator/web/index.html`);
  await page.waitForFunction(() => window.sim?.brainLeds);
  const st = () => page.evaluate(() => window.sim.brainLeds.status());
  /** Lit LEDs per column (a channel above 0.03) of what the page shows now. */
  const lit = () => page.evaluate(() => window.sim.rig.cols.map((c) => { let n = 0; for (let i = 0; i < c.length; i += 3) if (c[i] > 0.03 || c[i + 1] > 0.03 || c[i + 2] > 0.03) n++; return n; }));
  const shot = (name) => page.locator('#ledPanel').screenshot({ path: `${OUT}/${name}.png` });
  const jump = async (s) => { await page.evaluate((s) => window.sim.jump(s), s); await sleep(150); };

  // default: the switch is off, IDLE is the idle glow, FIGHT has no opening
  await jump('IDLE'); await sleep(400);
  let s = await st();
  check(!s.moments && s.moment === null && s.preset === null, `default: moments off, IDLE shows no preset (${JSON.stringify(s)})`);
  await jump('WARMING'); await jump('FIGHT'); await sleep(100);
  check((await st()).moment === null, 'default: FIGHT starts without a preset opening');
  await jump('COOLDOWN'); await jump('IDLE');

  await page.evaluate(() => window.sim.section('controls'));
  await page.evaluate(() => document.querySelector('.ctlItem[data-id="leds.moments"] input[type=checkbox]').click());
  check((await st()).moments === true, 'Controls switch turns the moments on');
  const names = await page.evaluate(() => [...document.getElementById('brainPreset').options].map((o) => o.value).filter((v) => v !== 'random' && v !== 'classic'));
  check(names.length === 5, `five presets in the picker: ${names.join(', ')}`);

  for (const p of names) {
    await page.selectOption('#brainPreset', p);
    await jump('IDLE'); await sleep(700);
    s = await st(); let l = await lit();
    check(s.moment === 'idle' && s.preset === p && l.every((n) => n > 0), `${p} IDLE: idle look, lit per column ${l}`);
    await shot(`${p}-idle`);
    await jump('WARMING'); await page.evaluate(() => window.sim.shoutFor(900)); await sleep(1200);
    s = await st(); l = await lit();
    check(s.mode === 'shout' && s.preset === p && l.every((n) => n > 0), `${p} WARMING: lit per column ${l}`);
    await shot(`${p}-warming`);
    await jump('FIGHT'); await sleep(700);
    s = await st(); l = await lit();
    check(s.moment === 'open' && s.preset === p && l.every((n) => n > 0), `${p} FIGHT opening (0.7 s): lit per column ${l}`);
    await shot(`${p}-open`);
    await sleep(1600);
    // the per-column maximum over 1.5 s: one instant of the fire preset's flicker can be dark in some columns (inferno: 14,0,0,11,14 and 0,0,0,0,0 seen in single samples, 49,46,53,47,49 in others)
    s = await st(); l = await page.evaluate(async () => { const m = [0, 0, 0, 0, 0]; const t0 = performance.now(); while (performance.now() - t0 < 1500) { window.sim.rig.cols.forEach((c, k) => { let n = 0; for (let i = 0; i < c.length; i += 3) if (c[i] > 0.03 || c[i + 1] > 0.03 || c[i + 2] > 0.03) n++; m[k] = Math.max(m[k], n); }); await new Promise((r) => setTimeout(r, 40)); } return m; });
    check(s.moment === null && s.mode === 'fight' && s.preset === p && l.every((n) => n > 0), `${p} FIGHT after the opening: lit per column (max over 1.5 s) ${l}`);
    await page.evaluate(() => { window.sim.punch(90); window.sim.punch(60); }); await sleep(150);
    await shot(`${p}-fight`);
    // knock the shadow out
    await page.evaluate(() => { window.sim.game.hp = 1; window.sim.punch(90); });
    await sleep(600);
    s = await st(); l = await lit();
    check(s.moment === 'victory' && s.preset === p && l.every((n) => n > 0), `${p} victory (shatter, 0.6 s): lit per column ${l}`);
    await shot(`${p}-victory-shatter`);
    await sleep(2200);
    l = await lit();
    check((await st()).moment === 'victory' && l.every((n) => n > 0), `${p} victory (climax, 2.8 s): lit per column ${l}`);
    await shot(`${p}-victory-climax`);
    await jump('COOLDOWN'); await sleep(100);
    check((await st()).moment === null, `${p} COOLDOWN ends the moment`);
  }
  // classic: no preset moments
  await page.selectOption('#brainPreset', 'classic');
  await jump('IDLE'); await sleep(300);
  check((await st()).moment === null, 'classic pin: IDLE keeps the idle glow');
} catch (e) {
  problems.push(`exception: ${e.stack || e}`);
} finally {
  await browser.close();
}
console.log(results.join('\n'));
if (problems.length) { console.log('\nPROBLEMS:\n' + problems.join('\n')); process.exit(1); }
console.log('\nall preset moment checks passed');
