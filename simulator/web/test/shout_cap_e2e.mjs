// The flying white head in the simulator page (Yarden 6.12): a held shout in WARMING lifts the white head LED above the fill by
// the shout's loudness (the ShoutLevel dB through the scoring numbers: 30 dB = a normal shout, 65 dB = the loudest), and silence
// puts it back on the fill. Serve the repo root first (python3 -m http.server PORT):
//   SIM_URL=http://127.0.0.1:PORT/simulator/web/index.html PLAYWRIGHT_CORE=... CHROMIUM=/usr/bin/chromium node simulator/web/test/shout_cap_e2e.mjs
// The head's offset is read off the strip frame the page draws (live.js stripFrame, column 0): the pure white LED above the
// bar's top LED. A bug this still misses: whether the lift reads well on the real strip (a look question, judged in the lab).
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_CORE || 'playwright-core');
const URL = process.env.SIM_URL || 'http://127.0.0.1:8765/simulator/web/index.html';
const env = { ...process.env }; delete env.DISPLAY; delete env.WAYLAND_DISPLAY;
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM || undefined, headless: true, env, args: ['--autoplay-policy=no-user-gesture-required', '--ozone-platform=headless', '--mute-audio'] });
const problems = [], results = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const check = (ok, msg) => { if (!ok) problems.push(msg); results.push(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); };
const page = await (await browser.newContext({ viewport: { width: 1280, height: 900 } })).newPage();
page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
page.on('console', (m) => { if (m.type() === 'error' && !/404/.test(m.text())) problems.push(`console.error: ${m.text()}`); });
await page.goto(URL);
await page.waitForFunction(() => window.sim && window.sim.state === 'IDLE'); await sleep(500);
const skip = (s) => page.evaluate((s) => window.sim.skip(s), s);
// the offset of the white head above the bar's top LED now (null = no white LED)
const head = () => page.evaluate(async () => {
  const { stripFrame } = await import('./js/live.js');
  const out = stripFrame(window.sim.rig, 180, false, new Uint8Array(180 * 3), 'one');
  const x = (window.sim.info.energy ?? 0) / (window.sim.info.maxEnergy ?? 1000), lit = Math.ceil(x * 180);
  let h = -1; for (let i = 179; i >= 0; i--) if (out[i * 3] >= 250 && out[i * 3 + 1] >= 250 && out[i * 3 + 2] >= 250) { h = i; break; }
  return { lift: h < 0 ? null : h - (lit - 1), lit, x };
});
try {
  await page.evaluate(() => window.sim.setSensor(true)); await skip(1); await sleep(300);
  check(await page.evaluate(() => window.sim.state) === 'WARMING', 'sensor on -> WARMING');
  const lifts = {};
  for (const db of [30, 65]) {
    await page.evaluate((db) => { const e = document.getElementById('shoutLoud'); e.value = db; e.dispatchEvent(new Event('input')); }, db);   // the Arena screen's slider = synth_shout_db
    check(await page.evaluate(() => window.sim.cfg.synth_shout_db) === db, `the slider is at ${db} dB`);
    const seen = [];
    await page.evaluate(() => window.sim.shoutFor(1800));
    for (let k = 0; k < 14; k++) { await sleep(100); const h = await head(); if (h.lift != null && h.lit > 3 && h.x < 0.65) seen.push(h.lift); }
    lifts[db] = Math.max(0, ...seen);
    console.log(`   ${db} dB: head lift over the fill (LEDs), per sample ${JSON.stringify(seen)}`);
    await sleep(1500);   // silence: the head comes back down
    const rest = await head();
    check(rest.lift === 0 || rest.lift === null, `after the ${db} dB shout the head is back on the fill (${rest.lift})`);
  }
  check(lifts[30] >= 3 && lifts[30] <= 8, `a normal shout (30 dB) lifts the head about 6 LEDs (${lifts[30]})`);
  check(lifts[65] >= 14 && lifts[65] <= 18, `the loudest shout (65 dB) lifts it about 18 LEDs (${lifts[65]})`);
  check(lifts[65] > lifts[30], 'a louder shout lifts higher');
} finally {
  await browser.close();
  console.log(results.join('\n'));
  if (problems.length) { console.log('\nPROBLEMS:\n' + problems.join('\n')); process.exit(1); }
  console.log(`\nall ${results.length} checks passed`);
}
