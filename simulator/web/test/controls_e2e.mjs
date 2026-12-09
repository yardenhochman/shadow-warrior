// Headless check of the Controls panel (the Controls section of the right-hand panel, #sec-controls, always whole): presets gate the layers, the gate reaches the strip frame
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
  await page.goto(URL);
  await page.waitForFunction(() => window.sim && window.sim.state === 'IDLE' && document.getElementById('sec-controls')); await sleep(500);
  await page.evaluate(() => { document.getElementById('sec-controls').open = true; }); await sleep(200); // the whole Controls panel is its section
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
  check((await page.evaluate(() => window.sim.cfg.energy_decay_per_sec)) === 200, 'energy_decay_per_sec default untouched (200)');
  const drainTxt = await page.textContent('#drainReadout'); check(/empties in 5\.0 s/.test(drainTxt), `drain readout: ${drainTxt}`);
  // a fresh profile (no saved Controls, no saved mixer) starts with the shout chime off (Yarden 5.12), in the Controls state and the mixer
  const fresh = await page.evaluate(() => ({ mix: window.sim.sfx.mix.shout.on, saved: localStorage.getItem('sw-sim-controls-v1') }));
  check(fresh.mix === false, `fresh profile: the shout chime is off (mixer shout ${fresh.mix}, saved Controls ${fresh.saved ? 'present' : 'none'})`);

  // IDLE glow: on by default, blank when "Reactions only"
  // the standby breath rises from dark over led.standby_ease_sec (4.2 s) when the arena empties (6.12): wait until it has left the dark
  await page.waitForFunction(() => { let m = 0; for (const a of window.sim.rig.cols) for (const v of a) m = Math.max(m, v); return m > 0.05; }, null, { timeout: 10000 }).catch(() => {});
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
  // the FIGHT look between punches is the beat dance on the fight music: only when this checkout has the (untracked) music audio
  const audible = await page.evaluate(() => { const p = window.sim.playlist, a = p.audio; return !!(p.playing && !a.paused && a.readyState >= 2); });
  if (audible) { l = await lit(page); check(l.cols > 0 && l.strip > 0, 'Everything: FIGHT look (beat dance on the fight music) on the strip'); }
  else results.push('skip Everything: FIGHT beat look (no fight-music audio here: music/*.mp3 are untracked; checked where they exist)');
  await page.evaluate(() => window.sim.punch(90)); await sleep(250);
  l = await lit(page); check(l.cols > 0 && l.strip > 0, 'Everything: punch lights back, a punch lights the LEDs and the strip frame');
  check(await page.evaluate(() => Object.entries(window.sim.sfx.mix).every(([k, m]) => m.on === (k !== 'shout' && k !== 'heartwarm'))), 'Everything: every sound channel on');

  // beat gates
  // drum_hits defaults to 0 (Yarden 4.12: the first effect); pick a drum mode so the gate is visible
  await page.evaluate(() => { window.sim.cfg.drum_hits = 1; });
  await preset(page, 'musicdance');
  check(await page.evaluate(() => window.sim.brainLeds.beatOn === true && window.sim.brainLeds.beat.drums === 1 && window.sim.sfx.mix.music.on && !window.sim.sfx.mix.punch.on), 'Music dance only: beat + drums on, punch sound off');
  await preset(page, 'reactions');
  check(await page.evaluate(() => window.sim.brainLeds.beatOn === false && window.sim.brainLeds.beat.drums === 0), 'Reactions only: beat + drums off');
  // solo + master
  await jsclick(page, '.ctlGroup[data-group="ambience"] .ctlSolo');
  check(await page.evaluate(() => window.sim.sfx.mix.wind.on && window.sim.sfx.mix.heart.on && !window.sim.sfx.mix.punch.on), 'Solo Ambience: wind and heart only');
  await jsclick(page, '.ctlGroup[data-group="ambience"] .ctlSolo');
  check(await page.evaluate(() => Object.entries(window.sim.sfx.mix).every(([k, m]) => m.on === (k !== 'shout' && k !== 'heartwarm'))), 'Solo again returns to Everything');

  // search
  await page.fill('#ctlSearch', 'heart'); await sleep(100);
  const visItems = await page.$$eval('.ctlItem:not([hidden])', (els) => els.filter((e) => e.offsetParent).map((e) => e.dataset.id));
  check(visItems.sort().join() === 'sound.heart,sound.heartwarm', `search "heart" -> ${visItems}`);
  await (await page.$('#controlsPanel')).screenshot({ path: `${OUT}/panel-search-heart.png` });
  await page.fill('#ctlSearch', 'drain'); await sleep(100);
  check((await page.$$eval('.ctlFeature', (e) => e.filter((x) => x.offsetParent).length)) === 1, 'search "drain" finds the SHOUT bar drain row');
  await page.fill('#ctlSearch', ''); await jsclick(page, '.ctlTagBar [data-tag="ambience"]'); await sleep(100);
  const amb = await page.$$eval('.ctlItem', (els) => els.filter((e) => e.offsetParent).map((e) => e.dataset.id).sort());
  check(amb.join() === 'sound.heart,sound.heartwarm,sound.wind', `tag chip ambience -> ${amb}`);
  await page.fill('#ctlSearch', 'zzzz'); await sleep(100);
  check(await page.isVisible('.ctlNone'), 'no-match message shown');
  await jsclick(page, '.ctlSearchRow button'); await sleep(100);

  // drain live readout
  await jsclick(page, '[data-group="tuning"] .ctlFold');
  await page.evaluate(() => { const el = document.getElementById('t_energy_decay_per_sec'); el.value = 20; el.dispatchEvent(new Event('input')); });
  const d2 = await page.textContent('#drainReadout'); check(/empties in 50 s/.test(d2), `drain readout follows slider: ${d2}`);
  await (await page.$('#controlsPanel')).screenshot({ path: `${OUT}/panel-tuning.png` });
  await page.evaluate(() => { const el = document.getElementById('t_energy_decay_per_sec'); el.value = 200; el.dispatchEvent(new Event('input')); });

  // ---- strength sliders and ▶ previews (round 2)
  await preset(page, 'everything'); await page.reload(); await page.waitForFunction(() => window.sim && window.sim.state === 'IDLE'); await sleep(500);
  const ids = await page.$$eval('.ctlStr input[type=range]', (e) => e.map((x) => x.closest('.ctlItem').dataset.id));
  check(ids.length === 17 && ids.includes('sound.heart') && ids.includes('sound.heartwarm') && ids.includes('light.beat'), `strength slider on every light + heartbeat (${ids.length})`);
  check((await page.$$eval('.ctlItem', (els) => els.filter((e) => /^sound\./.test(e.dataset.id)).every((e) => e.querySelector('.mixTest') && e.querySelector('input[type=range]')))), 'every sound item has volume + ▶ (the warm-up heartbeat has its own channel)');
  check((await page.$$eval('.ctlStr .mixTest', (b) => b.length)) === 15, 'every light item has a ▶ preview');
  const setStr = (id, v) => page.$eval(`[data-id="${id}"] .ctlStr input`, (e, v) => { e.value = v; e.dispatchEvent(new Event('input')); }, v);
  const frames2 = () => page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  // idle glow: 100 % = same, 50 % half, 200 % brighter, 0 % dark (read two frames after each change)
  // the breath (4 s, 0.45..1 of full) clips at 1: one sample cannot tell 200 % from 100 %, so this is the MEAN level over one full breath (sampled every 50 ms for 4.5 s)
  const peak = async () => { await frames2(); return page.evaluate(async () => { let sum = 0, n = 0; const t0 = performance.now(); while (performance.now() - t0 < 4500) { let m = 0; for (const a of window.sim.rig.cols) for (const v of a) m = Math.max(m, v); sum += m; n++; await new Promise((r) => setTimeout(r, 50)); } return sum / n; }); };
  await sleep(4500); // past the breath's ease-in from dark (4.2 s), so the three levels are measured on the same breath
  await setStr('light.idle', 1); const i1 = await peak();
  await setStr('light.idle', 0.5); const ih = await peak();
  await setStr('light.idle', 2); const i2 = await peak();
  await setStr('light.idle', 0); const i0 = await peak();
  await setStr('light.idle', 1); const ib = await peak();
  check(i1 > 0 && ih < i1 && i1 < i2 && i0 === 0 && ib > 0, /* the glow breathes (6.5 s): only the order is checked here; exact scaling is in controls.mjs */ `idle strength 0/50/100/200 %: ${i0} ${ih.toFixed(4)} ${i1.toFixed(4)} ${i2.toFixed(4)}`);
  // brain-renderer layers: ▶ plays them in IDLE; total light over the preview, per strength
  const total = (ms) => page.evaluate(async (ms) => { const t0 = performance.now(); let sum = 0; while (performance.now() - t0 < ms) { await new Promise((r) => requestAnimationFrame(r)); for (const a of window.sim.rig.cols) for (const v of a) sum += v; } return sum; }, ms);
  const run = async (id, v, ms) => { await setStr(id, v); await jsclick(page, `[data-preview="${id}"]`); return total(ms); };
  await page.evaluate(() => { window.sim.brainLeds.pin = 'classic'; }); // same base look every run
  for (const [id, ms] of [['light.shout', 700], ['light.punch', 900], ['light.meter', 700 /* the SHOUT end sequence starts 0.74 s in; its fireball (0.37 s since 8.12, was 0.225) is bright whatever the strength, so the window stops before it */], ['light.beat', 1600], ['light.drums', 1600]]) {
    await preset(page, 'silentlights'); // everything light on; idle glow would add the same constant to each run
    await setStr('light.idle', 0);
    const a0 = await run(id, 0, ms), a1 = await run(id, 1, ms), a2 = await run(id, 2, ms);
    await setStr(id, 1);
    // Punch v2 (the default punch since 8.12): the flash is capped (0.35..0.68) and a stronger punch is a shorter, faster ring, so 200 % (a strong punch) carries about 87 % of
    // the light of 100 % (a medium one) over the preview: the order 0 < 100 % holds and 200 % stays within 25 % of it; every other layer scales as before
    const floor = id === 'light.punch' ? 0.75 : 0.9;
    check(a1 > 0 && a0 < a1 && a2 >= a1 * floor, `${id} preview: 0 % (${a0.toFixed(0)}) < 100 % (${a1.toFixed(0)}) <= 200 % (${a2.toFixed(0)}, at least ${(floor * 100).toFixed(0)} % of 100 %)`);
  }
  await setStr('light.idle', 1);
  await jsclick(page, '[data-preview="light.cooldown"]'); await sleep(300);
  check((await lit(page)).cols > 0, '▶ Cooldown fire lights the LEDs while the arena is IDLE');
  await jsclick(page, '[data-preview="light.victory"]'); await sleep(500);
  check((await lit(page)).cols > 0, '▶ Victory finale (sandbox look) plays even with the brain renderer selected');
  // heartbeat: sound strength scales the thump
  const heart = async (v) => { await setStr('sound.heart', v); return page.evaluate(() => {
    const sim = window.sim; sim.sfx.ensure(); sim.ambience.setup(); const peaks = [], c = sim.sfx.ctx, og = c.createGain;
    c.createGain = function () { const g = og.call(this), f = g.gain.exponentialRampToValueAtTime.bind(g.gain); g.gain.exponentialRampToValueAtTime = (x, t) => { peaks.push(x); return f(x, t); }; return g; };
    sim.ambience.beat(c.currentTime + 0.1, 0.6, 0.75); c.createGain = og; return Math.max(0, ...peaks.filter((x) => x > 0.001)); }); };
  const h1 = await heart(1), hh = await heart(0.5), h0 = await heart(0);
  check(h1 > 0 && Math.abs(hh / h1 - 0.5) < 0.01 && h0 === 0, `heartbeat strength 100/50/0 %: ${h1.toFixed(3)} ${hh.toFixed(3)} ${h0}`);
  await setStr('sound.heart', 1);
  await (await page.$('#controlsPanel')).screenshot({ path: `${OUT}/panel-strength.png` });
  await jsclick(page, '#ctlReset');
  // strengths persist across reload
  await setStr('light.beat', 0.4); await page.reload(); await page.waitForFunction(() => window.sim && window.sim.state); await sleep(400);
  check(await page.evaluate(() => Math.abs(window.sim.brainLeds.strength.beat - 0.4) < 1e-9), 'strength persists across reload');
  await setStr('light.beat', 1);

  // persistence
  await preset(page, 'silentlights'); await page.reload(); await page.waitForFunction(() => window.sim && window.sim.state); await sleep(400);
  check(await page.evaluate(() => !window.sim.sfx.mix.punch.on && window.sim.brainLeds.gate.punch), 'Silent lights persists across reload');
  check((await page.$eval('.ctlPreset[data-preset="silentlights"]', (b) => b.classList.contains('on'))), 'active preset restored after reload');
  await jsclick(page, '#ctlReset'); await sleep(100);
  check(await page.evaluate(() => Object.entries(window.sim.sfx.mix).every(([k, m]) => m.on === (k !== 'shout' && k !== 'heartwarm'))), 'Reset to everything');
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
{ // the Shout meter group: Controls sliders reach the renderer, ▶ Full bar moment, phone 375 px
  const { ctx, page } = await open(375, 812);
  await page.evaluate(() => window.sim.sm.transition('WARMING')); await sleep(300);
  const g = '#controlsPanel .ctlGroup[data-group="shoutmeter"]';
  if (await page.evaluate((g) => document.querySelector(g).classList.contains('collapsed'), g)) await page.click(`${g} .ctlFold`);
  const rows = await page.evaluate((g) => ({
    items: [...document.querySelectorAll(`${g} .ctlItem`)].map((r) => r.dataset.id),
    tuns: [...document.querySelectorAll(`${g} .ctlItem[data-id="light.meter"] .tun`)].map((r) => `${r.dataset.tkey}:${r.querySelector('.nm').textContent}`),
    bg: [...document.querySelectorAll(`${g} .ctlItem[data-id="light.background"] .tun`)].map((r) => `${r.dataset.tkey}:${r.querySelector('.nm').textContent}`),
    labels: [...document.querySelectorAll(`${g} .ctlStr span:first-child`)].map((s) => s.textContent),
    inTuning: !!document.querySelector('#tunables [data-tkey="shout_meter_shout_scale"]'),
  }), g);
  check(rows.items.join() === 'light.background,light.meter', `Shout meter group: points bar and voice level (${rows.items})`);
  check(rows.tuns.length === 4 && /Prominence over the points bar/.test(rows.tuns[0]) && /Fall speed/.test(rows.tuns[3]), `voice level sliders: ${rows.tuns.join(' | ')}`);
  check(rows.bg.some((t) => /Points bar fill brightness/.test(t)) && rows.bg.some((t) => /shout_low_flame/.test(t)), `points bar sliders hold fill brightness and low flame: ${rows.bg.join(' | ')}`);
  check(rows.labels.join() === 'Brightness,Height' && !rows.inTuning, `labels ${rows.labels}; prominence not repeated in Game tuning (${rows.inTuning})`);
  await page.evaluate(() => { const r = document.getElementById('t_shout_meter_shout_scale'); r.value = '0.8'; r.dispatchEvent(new Event('input')); });
  const sc = await page.evaluate(() => ({ cfg: window.sim.cfg.shout_meter_shout_scale, r: window.sim.brainLeds.meterScale, saved: JSON.parse(localStorage.getItem('sw-sim-tunables-v1') || '{}').shout_meter_shout_scale }));
  check(sc.cfg === 0.8 && sc.r === 0.8 && sc.saved === 0.8, `Controls prominence -> cfg, renderer, saved (${JSON.stringify(sc)})`);
  await page.evaluate(() => { for (const [k, v] of [['shout_meter_shout_lo_db', 40], ['shout_meter_release_ms', 600]]) { const r = document.getElementById(`t_${k}`); r.value = String(v); r.dispatchEvent(new Event('input')); } });
  // sensitivity: a 30 dB voice frame moves the meter at the default start (13 dB), not at 40 dB
  const meterAt = () => page.evaluate(() => { const L = window.sim.brainLeds; L.meter = 0; L.meterIndex = null; L.meterFrame({ index: 1, db_above_floor: 30 }, 'WARMING', false); return L.meter; });
  const m40 = await meterAt();
  await page.evaluate(() => { const r = document.getElementById('t_shout_meter_shout_lo_db'); r.value = '13'; r.dispatchEvent(new Event('input')); });
  const m13 = await meterAt();
  check(m40 === 0 && m13 > 0.1, `sensitivity start 40 dB / 13 dB: a 30 dB voice -> meter ${m40} / ${m13.toFixed(2)}`);
  // fall speed: one quiet frame after full keeps more with 600 ms than with 200 ms
  const fall = (ms) => page.evaluate((ms) => { const r = document.getElementById('t_shout_meter_release_ms'); r.value = String(ms); r.dispatchEvent(new Event('input')); const L = window.sim.brainLeds; L.meter = 1; L.meterIndex = 1; L.meterFrame({ index: 6, db_above_floor: 0 }, 'WARMING', false); return L.meter; }, ms);
  const f600 = await fall(600), f200 = await fall(200);
  check(f600 > f200 && f200 > 0, `fall speed 600 / 200 ms: level after 5 quiet frames ${f600.toFixed(2)} / ${f200.toFixed(2)}`);
  await page.click(`${g} button[data-preview="fullbar"]`);
  check(await page.evaluate(() => window.sim.brainLeds.pv?.kind === 'fullbar'), '▶ Full bar moment plays the full-bar preview');
  check(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), '375 px: no horizontal scroll with the Shout meter open');
  await page.evaluate(() => { const r = document.getElementById('t_shout_meter_shout_scale'); r.value = '0.4'; r.dispatchEvent(new Event('input')); });
  await (await page.$(g)).screenshot({ path: `${OUT}/controls-375-shout-meter.png` });
  await ctx.close();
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
