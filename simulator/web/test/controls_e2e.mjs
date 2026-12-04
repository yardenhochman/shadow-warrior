// Headless check of the Controls panel: presets gate the layers, the gate reaches the strip frame
// (live.js stripFrame of the rig = what the bridge mirrors), persistence, no-storage fallback,
// search / tag filter, and screenshots. Serve the repo root first (python3 -m http.server PORT):
//   SIM_URL=http://127.0.0.1:PORT/simulator/web/index.html SHOTS=dir PLAYWRIGHT_CORE=... CHROMIUM=/usr/bin/chromium node simulator/web/test/controls_e2e.mjs
import { createRequire } from 'module';
import { mkdirSync } from 'fs';
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_CORE || 'playwright-core');
const URL = process.env.SIM_URL || 'http://127.0.0.1:8765/simulator/web/index.html';
const OUT = process.env.SHOTS || 'sim-shots'; mkdirSync(OUT, { recursive: true });
const env = { ...process.env }; delete env.DISPLAY; delete env.WAYLAND_DISPLAY;
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM || undefined, headless: true, env, args: ['--autoplay-policy=no-user-gesture-required', '--ozone-platform=headless'] });
const problems = [], results = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const check = (ok, msg) => { if (!ok) problems.push(msg); results.push(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); };
const open = async (w, h, init) => {
  const ctx = await browser.newContext({ viewport: { width: w, height: h } });
  if (init) await ctx.addInitScript(init);
  const page = await ctx.newPage();
  page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
  page.on('console', (m) => { if (m.type() === 'error' && !/404/.test(m.text())) problems.push(`console.error: ${m.text()}`); });
  await page.goto(URL); await page.waitForFunction(() => window.sim && window.sim.state === 'IDLE'); await sleep(500);
  return { ctx, page };
};
// brightest LED value of the rig and of the frame sent to the strip
const lit = (page) => page.evaluate(async () => {
  const { stripFrame } = await import('./js/live.js');
  const rig = window.sim.rig, out = stripFrame(rig, 720, false, new Uint8Array(720 * 3));
  let c = 0, s = 0; for (const a of rig.cols) for (const v of a) c = Math.max(c, v); for (const v of out) s = Math.max(s, v);
  return { cols: c, strip: s };
});
const jsclick = (page, sel) => page.$eval(sel, (e) => e.click()); // sticky header can cover the target; the click is what we test
const preset = (page, id) => jsclick(page, `.ctlPreset[data-preset="${id}"]`);
const toState = async (page, s) => { await page.evaluate((x) => window.sim.jump(x), s); await page.waitForFunction((x) => window.sim.state === x, s); };

{
  const { ctx, page } = await open(1280, 900);
  await (await page.$('#controlsPanel')).screenshot({ path: `${OUT}/panel-default.png` });
  check((await page.evaluate(() => window.sim.cfg.energy_decay_rate)) === 0.5, 'energy_decay_rate default untouched (0.5)');
  const drainTxt = await page.textContent('#drainReadout'); check(/empties in 200 s/.test(drainTxt), `drain readout: ${drainTxt}`);

  // IDLE glow: on by default, blank when "Reactions only"
  let l = await lit(page); check(l.cols > 0 && l.strip > 0, 'Everything: IDLE glow reaches the strip frame');
  await preset(page, 'reactions'); await sleep(300);
  l = await lit(page); check(l.cols === 0 && l.strip === 0, 'Reactions only: IDLE LEDs and strip frame are dark');
  check(await page.evaluate(() => window.sim.sfx.mix.wind.on === false && window.sim.sfx.mix.punch.on === true), 'Reactions only: wind muted, punch sound on');
  check((await page.textContent('.ctlPresetNote')).startsWith('Only what shouts'), 'active preset note shown');
  await (await page.$('#controlsPanel')).screenshot({ path: `${OUT}/panel-reactions.png` });

  // FIGHT: dark until a punch, then lit (also on the strip), then dark again
  await toState(page, 'FIGHT'); await sleep(2500);
  l = await lit(page); check(l.cols === 0 && l.strip === 0, 'Reactions only: FIGHT look blank between reactions (strip too)');
  await page.evaluate(() => window.sim.punch(90)); await sleep(250);
  l = await lit(page); check(l.cols > 0 && l.strip > 0, 'Reactions only: a punch lights the LEDs and the strip frame');
  await sleep(4000);
  l = await lit(page); check(l.cols === 0 && l.strip === 0, 'Reactions only: dark again after the reaction');
  // punch lights off: a punch shows nothing
  await jsclick(page, '[data-id="light.punch"] input'); await sleep(100);
  await page.evaluate(() => window.sim.punch(90)); await sleep(250);
  l = await lit(page); check(l.cols === 0 && l.strip === 0, 'punch lights off: punch leaves the LEDs and strip dark');
  check((await page.textContent('.ctlCustom.on')) === 'Custom', 'manual change shows Custom');
  // Everything: FIGHT look back
  await preset(page, 'everything'); await sleep(400);
  l = await lit(page); check(l.cols > 0 && l.strip > 0, 'Everything: FIGHT look on the strip');
  check(await page.evaluate(() => Object.values(window.sim.sfx.mix).every((m) => m.on)), 'Everything: every sound channel on');

  // beat gates
  await preset(page, 'musicdance');
  check(await page.evaluate(() => window.sim.brainLeds.beatOn === true && window.sim.brainLeds.beat.drums === true && window.sim.sfx.mix.music.on && !window.sim.sfx.mix.punch.on), 'Music dance only: beat + drums on, punch sound off');
  await preset(page, 'reactions');
  check(await page.evaluate(() => window.sim.brainLeds.beatOn === false && window.sim.brainLeds.beat.drums === false), 'Reactions only: beat + drums off');
  // solo + master
  await jsclick(page, '.ctlGroup[data-group="ambience"] .ctlSolo');
  check(await page.evaluate(() => window.sim.sfx.mix.wind.on && window.sim.sfx.mix.heart.on && !window.sim.sfx.mix.punch.on), 'Solo Ambience: wind and heart only');
  await jsclick(page, '.ctlGroup[data-group="ambience"] .ctlSolo');
  check(await page.evaluate(() => Object.values(window.sim.sfx.mix).every((m) => m.on)), 'Solo again returns to Everything');

  // search
  await page.fill('#ctlSearch', 'heart'); await sleep(100);
  const visItems = await page.$$eval('.ctlItem:not([hidden])', (els) => els.filter((e) => e.offsetParent).map((e) => e.dataset.id));
  check(visItems.length === 1 && visItems[0] === 'sound.heart', `search "heart" -> ${visItems}`);
  await (await page.$('#controlsPanel')).screenshot({ path: `${OUT}/panel-search-heart.png` });
  await page.fill('#ctlSearch', 'drain'); await sleep(100);
  check((await page.$$eval('.ctlFeature', (e) => e.filter((x) => x.offsetParent).length)) === 1, 'search "drain" finds the SHOUT bar drain row');
  await page.fill('#ctlSearch', ''); await jsclick(page, '.ctlTagBar [data-tag="ambience"]'); await sleep(100);
  const amb = await page.$$eval('.ctlItem', (els) => els.filter((e) => e.offsetParent).map((e) => e.dataset.id).sort());
  check(amb.join() === 'sound.heart,sound.wind', `tag chip ambience -> ${amb}`);
  await page.fill('#ctlSearch', 'zzzz'); await sleep(100);
  check(await page.isVisible('.ctlNone'), 'no-match message shown');
  await jsclick(page, '.ctlSearchRow button'); await sleep(100);

  // drain live readout
  await jsclick(page, '[data-group="tuning"] .ctlFold');
  await page.evaluate(() => { const el = document.getElementById('t_energy_decay_rate'); el.value = 2; el.dispatchEvent(new Event('input')); });
  const d2 = await page.textContent('#drainReadout'); check(/empties in 50 s/.test(d2), `drain readout follows slider: ${d2}`);
  await (await page.$('#controlsPanel')).screenshot({ path: `${OUT}/panel-tuning.png` });
  await page.evaluate(() => { const el = document.getElementById('t_energy_decay_rate'); el.value = 0.5; el.dispatchEvent(new Event('input')); });

  // persistence
  await preset(page, 'silentlights'); await page.reload(); await page.waitForFunction(() => window.sim && window.sim.state); await sleep(400);
  check(await page.evaluate(() => !window.sim.sfx.mix.punch.on && window.sim.brainLeds.gate.punch), 'Silent lights persists across reload');
  check((await page.$eval('.ctlPreset[data-preset="silentlights"]', (b) => b.classList.contains('on'))), 'active preset restored after reload');
  await jsclick(page, '#ctlReset'); await sleep(100);
  check(await page.evaluate(() => Object.values(window.sim.sfx.mix).every((m) => m.on)), 'Reset to everything');
  check((await page.evaluate(() => window.sim.errors)).length === 0, 'no loop errors');
  await ctx.close();
}
{ // storage that throws: the page still works
  const { ctx, page } = await open(1280, 900, () => {
    const boom = () => { throw new Error('storage blocked'); };
    Object.defineProperty(window, 'localStorage', { get() { return { getItem: boom, setItem: boom, removeItem: boom }; } });
  });
  await preset(page, 'reactions'); await sleep(200);
  check(await page.evaluate(() => !window.sim.sfx.mix.wind.on), 'no-storage page: preset still applies');
  ctx.close();
}
{ // phone width
  const { ctx, page } = await open(390, 844);
  const box = await (await page.$('#controlsPanel')).boundingBox();
  await page.evaluate(() => document.getElementById('controlsPanel').scrollIntoView());
  check(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), 'phone: no horizontal scroll');
  await (await page.$('#controlsPanel')).screenshot({ path: `${OUT}/panel-phone.png` });
  await preset(page, 'reactions'); await page.fill('#ctlSearch', 'heart');
  await (await page.$('#controlsPanel')).screenshot({ path: `${OUT}/panel-phone-heart.png` });
  await ctx.close();
}
await browser.close();
console.log(results.join('\n'));
console.log(problems.length ? `PROBLEMS (${problems.length}):\n${problems.join('\n')}` : 'NO PROBLEMS');
process.exit(problems.length ? 1 : 0);
