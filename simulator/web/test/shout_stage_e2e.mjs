// Headless check of the shout-stage sim changes. Serve the repo root first (python3 -m http.server PORT):
//   SIM_URL=http://127.0.0.1:PORT/simulator/web/index.html SHOTS=dir PLAYWRIGHT_CORE=... CHROMIUM=/usr/bin/chromium node simulator/web/test/shout_stage_e2e.mjs
// - presence: sensor off = the arena leaves WARMING at once (SUSPENDED), no 60 s leave timeout; a manual jump to IDLE or
//   SUSPENDED turns the sensor off and clears the fusion silently, so the arena stays there until the sensor goes on;
// - strip frame: a shout in WARMING fills the SHOUT bar from LED 0 up; the lit LEDs follow the bar, never the whole strip;
// - the Arena screen has no separate energy gauge, but has the shout loudness slider (and its fill-rate readout);
//   the slider drives synth_shout_db, a shouted button then fills at that loudness; screenshots of the Arena screen.
import { createRequire } from 'module';
import { mkdirSync } from 'fs';
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_CORE || 'playwright-core');
const URL = process.env.SIM_URL || 'http://127.0.0.1:8765/simulator/web/index.html';
const OUT = process.env.SHOTS || 'sim-shots'; mkdirSync(OUT, { recursive: true });
const env = { ...process.env }; delete env.DISPLAY; delete env.WAYLAND_DISPLAY;
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM || undefined, headless: true, env, args: ['--autoplay-policy=no-user-gesture-required', '--ozone-platform=headless', '--mute-audio'] });
const problems = [], results = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const check = (ok, msg) => { if (!ok) problems.push(msg); results.push(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); };
const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
const page = await ctx.newPage();
page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
page.on('console', (m) => { if (m.type() === 'error' && !/404/.test(m.text())) problems.push(`console.error: ${m.text()}`); });
await page.goto(URL);
await page.waitForFunction(() => window.sim && window.sim.state === 'IDLE'); await sleep(500);
const state = () => page.evaluate(() => window.sim.state);
const skip = (s) => page.evaluate((s) => window.sim.skip(s), s);
const settle = async () => { await sleep(150); };
try {
  // ---- presence
  await page.evaluate(() => window.sim.setSensor(true)); await skip(1); await settle();
  check(await state() === 'WARMING', `sensor on -> WARMING (${await state()})`);
  await page.evaluate(() => window.sim.setSensor(false)); await settle();
  check(await state() === 'SUSPENDED', `sensor off in WARMING -> SUSPENDED at once, not after 60 s (${await state()})`);
  check(await page.evaluate(() => !window.sim.presence.fusion.present && window.sim.presence.fusion.score === 0), 'sensor off: the fusion is absent with score 0');

  await page.evaluate(() => window.sim.setSensor(true)); await skip(1); await settle();
  check(await state() === 'WARMING', 'sensor on again -> WARMING');
  await page.evaluate(() => window.sim.jump('IDLE')); await settle();
  check(await state() === 'IDLE', `jump to IDLE from WARMING (${await state()})`);
  check(await page.evaluate(() => !document.getElementById('presenceToggle').checked && !window.sim.presence.fusion.present && window.sim.presence.fusion.score === 0), 'a jump to IDLE turned the sensor off and cleared the fusion');
  await skip(10); await settle();
  check(await state() === 'IDLE', `IDLE stays IDLE with the sensor off, 10 s later (${await state()})`);
  await page.evaluate(() => window.sim.setSensor(true)); await skip(1); await settle();
  check(await state() === 'WARMING', `sensor on from IDLE -> WARMING (${await state()})`);
  await page.evaluate(() => window.sim.jump('SUSPENDED')); await settle(); await skip(5); await settle();
  check(await state() === 'SUSPENDED' && await page.evaluate(() => !document.getElementById('presenceToggle').checked), 'a jump to SUSPENDED stays SUSPENDED, sensor off');
  // mic evidence/leave: the 60 s timeout is not what ends a session any more
  await page.evaluate(() => window.sim.setSensor(true)); await skip(1); await settle();
  check(await state() === 'WARMING', 'sensor on from SUSPENDED -> WARMING');

  // ---- Arena screen: no energy gauge, a shout loudness slider with its fill rate
  check(await page.evaluate(() => !document.getElementById('energyBar') && !document.getElementById('energyVal')), 'the standalone energy gauge is gone from the Arena screen');
  // the panel is one view with sections (5567424): the slider lives in the 'shout' section, so open it first (the stale
  // version of this check looked at the default section and found the slider hidden)
  await page.evaluate(() => window.sim.section('shout')); await settle();
  check(await page.isVisible('#shoutLoud'), 'the Arena screen has the shout loudness slider (Shout section)');
  const rate = async () => page.textContent('#shoutLoudRate');
  await page.evaluate(() => { const e = document.getElementById('shoutLoud'); e.value = 30; e.dispatchEvent(new Event('input')); });
  const r30 = await rate(); check(/x1\.00: 100 pts\/s, bar full in 10\.0 s/.test(r30), `30 dB reads "${r30}"`);
  await page.evaluate(() => { const e = document.getElementById('shoutLoud'); e.value = 65; e.dispatchEvent(new Event('input')); });
  const r65 = await rate(); check(/x2\.00: 200 pts\/s, bar full in 5\.0 s/.test(r65), `65 dB reads "${r65}"`);
  check(await page.evaluate(() => window.sim.cfg.synth_shout_db) === 65, 'the slider sets synth_shout_db (the tunable the engine applies for remotes)');
  await page.evaluate(() => { const e = document.getElementById('shoutLoud'); e.value = 22; e.dispatchEvent(new Event('input')); });
  check(/does not count/.test(await rate()), `below the detector margin the readout says so ("${await rate()}")`);

  // ---- strip frame: the lit LEDs follow the SHOUT bar from LED 0, never the whole strip
  const frame = () => page.evaluate(async () => {
    const { stripFrame } = await import('./js/live.js');
    const rig = window.sim.rig, out = stripFrame(rig, 180, false, new Uint8Array(180 * 3), 'one');
    const lit = []; for (let i = 0; i < 180; i++) lit.push(Math.max(out[i * 3], out[i * 3 + 1], out[i * 3 + 2]));
    return { lit, energy: window.sim.info.energy ?? 0, max: window.sim.info.maxEnergy ?? 1000, state: window.sim.state };
  });
  await page.evaluate(() => { const e = document.getElementById('shoutLoud'); e.value = 45; e.dispatchEvent(new Event('input')); });
  const samples = [];
  for (let k = 0; k < 6; k++) {
    await page.evaluate(() => window.sim.shoutFor(900)); await sleep(1100);
    const f = await frame();
    const on = f.lit.filter((v) => v >= 128).length, first = f.lit.findIndex((v) => v >= 128);
    samples.push({ pct: Math.round(100 * f.energy / f.max), on, first, state: f.state });
    if (f.state !== 'WARMING') break;
  }
  console.log('   strip frames while shouting:', JSON.stringify(samples));
  const warm = samples.filter((s) => s.state === 'WARMING');
  check(warm.length >= 2, `shouting kept WARMING for ${warm.length} samples`);
  check(warm.every((s) => s.first <= 3 || s.on === 0), 'the lit part starts at LED 0 (the bar fills from the strip base, LED 0)');
  // the sparks off the fill line (led.shout_sparks, from 25 %) add a few lit LEDs well above the bar: slack 0.4 of the strip
  check(warm.every((s) => s.on <= (s.pct / 100) * 180 + 0.4 * 180), 'lit LEDs track the bar fill + the low flame and sparks, never the whole strip');
  check(warm.length > 1 && warm.at(-1).on > warm[0].on, 'the lit part grows as the bar fills');
  await page.evaluate(() => window.sim.jump('WARMING'));
  await (await page.$('.view[data-view="arena"], body')).screenshot({ path: `${OUT}/arena-screen.png` });
  await page.screenshot({ path: `${OUT}/arena-screen-full.png`, fullPage: false });
  const sh = await page.$('#shoutLoudBox'); if (sh) await sh.screenshot({ path: `${OUT}/arena-shout-loudness.png` });
} finally {
  await browser.close();
  console.log(results.join('\n'));
  if (problems.length) { console.log('\nPROBLEMS:\n' + problems.join('\n')); process.exit(1); }
  console.log(`\nall ${results.length} checks passed`);
}
