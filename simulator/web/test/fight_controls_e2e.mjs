// Which Controls items light the strip in FIGHT (Yarden 5.12: "between punches only music and beat"; `light.fightlook` default off).
// For each light item the page runs with that item alone (punch sub-items also get the `light.punch` master), plus the default state,
// and measures the brightest strip-frame value (live.js stripFrame = what the bridge mirrors) in four windows of a FIGHT:
// quiet (music playing, no punch, no voice), a weak punch (30), a strong punch (90), a shout (synthetic, FIGHT threshold).
//   SIM_URL=http://127.0.0.1:PORT/simulator/web/index.html PLAYWRIGHT_CORE=... CHROMIUM=/usr/bin/chromium node simulator/web/test/fight_controls_e2e.mjs
// Needs the music files (music/*.mp3) under the served root for the beat rows; without them the quiet window of light.beat/drums is dark.
// A bug this still misses: a layer that lights the strip only in a preset other than the one picked for this FIGHT (one random preset per run).
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_CORE || 'playwright-core');
const URL = (process.env.SIM_URL || 'http://127.0.0.1:8765/simulator/web/index.html') + '?picks=0';
const env = { ...process.env }; delete env.DISPLAY; delete env.WAYLAND_DISPLAY;
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM || undefined, headless: true, env, args: ['--autoplay-policy=no-user-gesture-required', '--ozone-platform=headless'] });
const problems = [], results = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const check = (ok, msg) => { if (!ok) problems.push(msg); results.push(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); };

const PUNCH_SUB = ['light.punchflash', 'light.strongpunch', 'light.timing', 'light.barfull'];
async function measure(ctl) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  if (ctl) await ctx.addInitScript((s) => { try { if (!sessionStorage.getItem('seeded')) { localStorage.setItem('sw-sim-controls-v1', s); localStorage.setItem('sw.migrate.shoutchime-off', '1'); sessionStorage.setItem('seeded', '1'); } } catch { /* */ } }, JSON.stringify(ctl));
  const page = await ctx.newPage();
  page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
  await page.goto(URL + '#arena');
  await page.waitForFunction(() => window.sim && window.sim.state === 'IDLE', null, { timeout: 15000 });
  const ids = await page.evaluate(async () => (await import('./js/controls.js')).ITEM_IDS);
  await page.evaluate(() => { const s = window.sim.sfx; if (!s.enabled) document.getElementById('soundBtn').onclick(); s.ensure(); s.ctx?.resume?.(); });
  const peak = async (ms) => page.evaluate(async (ms) => {
    const { stripFrame } = await import('./js/live.js');
    let m = 0, sum = 0; const t0 = performance.now(), end = t0 + ms;
    while (performance.now() < end) { const first = performance.now() - t0 < 700, out = stripFrame(window.sim.rig, 180, false, new Uint8Array(540)); for (const v of out) { m = Math.max(m, v); if (first) sum += v; } await new Promise((r) => setTimeout(r, 30)); }
    window.__sum = sum; // of the first 700 ms; // the total light over the window: the peak saturates at 255 for every punch (the white impact flash)
    return m;
  }, ms);
  await page.evaluate(() => window.sim.jump('FIGHT')); await sleep(3500); // past the fight-start explosion, music running
  const music = await page.evaluate(() => !!(window.sim.sfx.music || window.sim.playlist?.playing));
  const quiet = await peak(2500);
  await page.evaluate(() => window.sim.punch(30)); const weak = await peak(700); const weakSum = await page.evaluate(() => window.__sum); await sleep(2200);
  await page.evaluate(() => window.sim.punch(90)); const strong = await peak(1200); const strongSum = await page.evaluate(() => window.__sum); await sleep(2500);
  await page.evaluate(() => window.sim.shoutFor(900)); const shout = await peak(1500);
  const st = await page.evaluate(() => window.sim.state);
  await ctx.close();
  return { quiet, weak, strong, weakSum, strongSum, shout, music, st, ids };
}

const def = await measure(null);
const ids = def.ids, lights = ids.filter((id) => id.startsWith('light.') || id.startsWith('leds.'));
const row = (name, m) => `${name.padEnd(22)} quiet ${String(m.quiet).padStart(3)}  weak ${String(m.weak).padStart(3)}  strong ${String(m.strong).padStart(3)}  shout ${String(m.shout).padStart(3)}${m.music ? '' : '  (no music)'}${m.st !== 'FIGHT' ? `  state ${m.st}` : ''}`;
const table = [row('default', def)];
const allOff = Object.fromEntries(ids.map((id) => [id, id.startsWith('sound.') ? id !== 'sound.shout' : false]));
const solo = {};
table.push(row('no light', solo.none = await measure(allOff)));
for (const id of lights) {
  const st = { ...allOff, [id]: true }; if (PUNCH_SUB.includes(id)) st['light.punch'] = true;
  solo[id] = await measure(st);
  table.push(row(id + (PUNCH_SUB.includes(id) ? '+punch' : ''), solo[id]));
}
const noBeat = await measure(Object.fromEntries(ids.map((id) => [id, !['light.beat', 'light.drums', 'light.fightlook', 'light.shout', 'light.meter', 'sound.shout', 'sound.heartwarm', 'leds.moments'].includes(id)])));
table.push(row('default - beat/drums/voice', noBeat));
await browser.close();
console.log(table.join('\n'));

check(def.music, 'music plays in FIGHT (the beat rows mean something)');
check(def.st === 'FIGHT' && Object.values(solo).every((m) => m.st === 'FIGHT'), 'every run stayed in FIGHT through the measurement');
check(solo.none.quiet === 0 && solo.none.weak === 0 && solo.none.strong === 0, `all light items off: the strip stays dark in FIGHT (${row('', solo.none)})`);
check(noBeat.quiet === 0, `default minus beat, drums and voice layers: dark between punches (quiet ${noBeat.quiet})`);
const quietLit = lights.filter((id) => solo[id].quiet > 4);
check(quietLit.every((id) => ['light.beat', 'light.drums', 'light.fightlook'].includes(id)), `between punches only the music layers (and the off-by-default FIGHT look) light the strip: ${quietLit.join(', ') || 'none'}`);
check(solo['light.punchflash'].weak > 40 && solo['light.punch'].weak === 0, 'the base punch effect is the "flash, rise and fall" item (under the punch master); the master alone draws nothing');
check(def.weak > 40 && def.strong >= def.weak && def.strongSum > 1.15 * def.weakSum, `defaults: a weak punch lights the strip, a strong one more (peak ${def.weak} / ${def.strong}: both 255 with the white impact flash; total light in the first 700 ms ${def.weakSum} / ${def.strongSum})`);
const shoutLit = lights.filter((id) => solo[id].shout > 4 && solo[id].quiet <= 4);
console.log(`shouting in FIGHT also lights the strip through: ${shoutLit.join(', ') || 'nothing'}`);
for (const r of results) console.log(r);
console.log(problems.length ? `${problems.length} PROBLEMS` : 'NO PROBLEMS');
process.exit(problems.length ? 1 : 0);
