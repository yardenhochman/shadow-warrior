// Headless e2e of Punch v2 in the lab page (UI only, no bridge; own static server on a free port; nothing is written to any real lab store: the page runs on this
// browser's localStorage), 1280x900:
//   - the "Punch v2" param tab: the switch card + 7 more groups, every v2 param as a labelled control, v2 ON by default and nothing written to the store by a plain load;
//   - the buttons: 30 / 55 / 80 / 95 (weak, medium, strong), "על הביט", "קומבו", "קומבו קשה, פס מלא" (not in the sticky header), the readout line;
//   - the readout is right: the last punch covers the strip <= 100 ms with v2 on and far more with the switch off, the old look needs the switch only (the stored values stay);
//   - "hard combo, full meter": the meter is parked full, 5 s of strong punches every 0.35 s, the dance is visible in >= 70 % of the frames, the meter's own setting comes back;
//   - turning the switch off in the page gives the old look (the 8 layer cards act again), no page errors;
//   - screenshots (SHOT dir = argv[2]): the new control group, a filmstrip per punch kind (0 / 50 / 100 / 200 / 400 / 800 ms) for the old look and v2, the hard-combo run for both.
// Run: PLAYWRIGHT_CORE=~/dev/meat-watch/node_modules/playwright-core CHROMIUM=/usr/bin/chromium node simulator/web/lab/test/punch_v2_e2e.mjs [shots-dir]
// A bug this still misses: the real strip (gamma, dither, the 37 bus brightness make the dim levels differ) and how the flash feels to a person.
import { createRequire } from 'module';
import { createServer } from 'http';
import { readFile } from 'fs/promises';
import { mkdirSync, writeFileSync } from 'fs';
import { join, dirname, extname, normalize } from 'path';
import { fileURLToPath } from 'url';
const require = createRequire(import.meta.url);
const { chromium } = require((process.env.PLAYWRIGHT_CORE || `${process.env.HOME}/dev/meat-watch/node_modules/playwright-core`).replace(/^~/, process.env.HOME));
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const SHOTS = process.argv[2] || '';
if (SHOTS) mkdirSync(SHOTS, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const problems = [];
const check = (ok, msg) => { if (!ok) problems.push(msg); console.log(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); return ok; };
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.wasm': 'application/wasm' };
const server = createServer(async (req, res) => {
  const path = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  if (req.method !== 'GET') { res.writeHead(501).end(); return; }
  const file = normalize(join(ROOT, path));
  if (!file.startsWith(ROOT) || !(path.startsWith('/simulator/') || path === '/music/beats.json')) { res.writeHead(404).end(); return; }
  try { const b = await readFile(file); res.writeHead(200, { 'content-type': TYPES[extname(file)] || 'application/octet-stream' }).end(b); } catch { res.writeHead(404).end(); }
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}/simulator/web/lab/index.html`;
const env = { ...process.env }; delete env.DISPLAY; delete env.WAYLAND_DISPLAY;
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM || '/usr/bin/chromium', headless: true, env, args: ['--no-sandbox'] });
const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
async function open(hash) {
  const page = await ctx.newPage(), errs = [];
  page.on('pageerror', (e) => errs.push(e.message));
  await page.goto(`${base}${hash}`);
  await page.waitForFunction(() => document.getElementById('msg')?.textContent.includes('tunables') && window.lab?.sim, null, { timeout: 30000 });
  await sleep(500);
  return { page, errs };
}
const stored = (page, fx) => page.evaluate((fx) => localStorage.getItem(`swlab:p:${fx}`), fx);
/** Pause the sim, fire (kind: 'weak' 30 | 'medium' 55 | 'strong' 85 | 'beat' | 'combo'), then step `dt` x n frames; returns nothing. The page's own loop does not run while paused. */
const FIRE = { weak: [30, null], medium: [55, null], strong: [85, null], beat: [80, 'beat'], combo: [80, 'combo'] };
const fire = (page, kind) => page.evaluate(([pw, k]) => { window.lab.punchKind(pw, k); window.lab.sim.paused = true; }, FIRE[kind]);
const setV2 = (page, v) => page.evaluate((v) => { const s = window.lab.store.get('swlab:p:punch') || {}; s.v2 = v; window.lab.store.set('swlab:p:punch', s); }, v);
const prep = (page, fill = 0.5) => page.evaluate((fill) => { const l = window.lab; l.sim.paused = true; l.sim.beatT0 = -20; l.sim.meterManual = true; l.sim.meterFill = fill; l.step(1 / 120, 3); }, fill);

// ---------------------------------------------------------------- 1. the control group
const { page, errs } = await open('#punch');
check((await stored(page, 'punch')) === null, 'a plain load writes nothing to the punch store (v2 is the default, not a stored value)');
const defaultOn = await page.evaluate(() => { const l = window.lab; return l.inp?.paramsOf('punch').v2; });
check(defaultOn === 1, 'Punch v2 is ON by default for a store that never set it');
const tabs = await page.evaluate(() => [...document.querySelectorAll('#params .ptabs:not(.tl-axes) button')].map((b) => b.textContent));
check(tabs.includes('Punch v2'), `the מכה tab has a "Punch v2" param tab (${tabs.join(' | ')})`);
await page.evaluate(() => [...document.querySelectorAll('#params .ptabs:not(.tl-axes) button')].find((b) => b.textContent === 'Punch v2').click());
await sleep(300);
await page.click('#params .pbtn:nth-of-type(1)').catch(() => {});
await page.evaluate(() => { for (const b of document.querySelectorAll('#params .psearchbar .pbtn')) if (b.textContent === 'פתח הכול') b.click(); });
await sleep(300);
const cards = await page.evaluate(() => [...document.querySelectorAll('#params section.pcard')].map((c) => c.querySelector('h4, .ctitle, header')?.textContent?.trim() || c.id));
const nCtl = await page.evaluate(() => document.querySelectorAll('#params section.pcard input[type=range], #params section.pcard .sw, #params section.pcard [role=switch], #params section.pcard .stepper').length);
check(cards.length === 9, `9 groups in their own cards (the dance height after the ring is the 9th since dcf7306): ${cards.join(' | ')}`);
check(nCtl >= 27, `every one of the 27 v2 values has a control (${nCtl} sliders / switches found)`);
const labels = await page.evaluate(() => [...document.querySelectorAll('#params section.pcard .prow, #params section.pcard .slider, #params section.pcard .srow')].map((e) => e.textContent.slice(0, 40)));
if (SHOTS) await page.screenshot({ path: join(SHOTS, 'v2-controls-1280x900.png') });
// the second screenshot: scrolled to the lower groups
if (SHOTS) { await page.evaluate(() => document.querySelectorAll('#params section.pcard')[4]?.scrollIntoView({ block: 'start' })); await sleep(300); await page.screenshot({ path: join(SHOTS, 'v2-controls-lower-1280x900.png') }); }
await page.evaluate(() => window.scrollTo(0, 0));

// ---------------------------------------------------------------- 2. buttons and the readout
const ids = await page.evaluate(() => ['cta-punch30', 'cta-punch55', 'cta-punch80', 'cta-punch95', 'punchBeat', 'punchCombo', 'punchHard'].map((i) => !!document.getElementById(i)));
check(ids.every(Boolean), 'buttons: 30 / 55 / 80 / 95 in the header, "על הביט" / "קומבו" / "קומבו קשה, פס מלא" in the punch box');
check((await page.evaluate(() => document.querySelectorAll('#cta button').length)) === 5, 'the sticky header keeps its 5 buttons (4 punches + auto)');
await page.evaluate(() => { window.lab.sim.paused = false; });
const readTxt = async () => page.evaluate(() => document.getElementById('v2read')?.textContent);
await page.click('#punchBeat'); await sleep(900);
check(/כיסתה את כל הפס/.test(await readTxt()), `the readout line: ${await readTxt()}`);

// dark strip: cover ms per kind, exact steps of 1/120 s
async function coverOf(pg, kind, steps = 120) {
  await pg.evaluate(() => { window.lab.sim.paused = false; window.lab.sim.punches.length = 0; window.lab.v2Meter.reset(); });
  await prep(pg, 0); await fire(pg, kind);
  await pg.evaluate((n) => window.lab.step(1 / 120, n), steps);
  return pg.evaluate(() => ({ ms: window.lab.v2().lastMs, share: window.lab.v2().share }));
}
const res = {};
for (const k of ['weak', 'medium', 'strong', 'beat', 'combo']) res[k] = await coverOf(page, k);
check(['weak', 'medium', 'strong', 'beat'].every((k) => res[k].ms > 0 && res[k].ms <= 100.01) && res.combo.ms === 0, `readout, v2 on: covered ms weak ${res.weak.ms.toFixed(0)}, medium ${res.medium.ms.toFixed(0)}, strong ${res.strong.ms.toFixed(0)}, beat ${res.beat.ms.toFixed(0)}, combo ${res.combo.ms.toFixed(0)} (all <= 100)`);
await setV2(page, 0);
const oldStrong = await coverOf(page, 'strong');
check(oldStrong.ms > 300, `switch off (the old look): the strong punch covers the strip ${oldStrong.ms.toFixed(0)} ms (> 300)`);
const keep = await stored(page, 'punch');
check(JSON.parse(keep).v2 === 0 && Object.keys(JSON.parse(keep)).length === 1, 'the switch writes only its own key; no other stored value is touched');
await setV2(page, 1);
await page.evaluate(() => { window.lab.sim.paused = false; [...document.querySelectorAll('#params .ptabs:not(.tl-axes) button')].find((b) => b.textContent === 'המכה והאפקטים').click(); });
await sleep(400);
check(await page.evaluate(() => document.getElementById('v2layersNote')?.hidden === false), 'v2 on: the note on the old layer cards says they belong to the old look');

// ---------------------------------------------------------------- 3. hard combo, full meter (FIGHT tab: the dance is drawn)
async function hard(pg, label) {
  await pg.evaluate(() => { const l = window.lab; l.sim.meterManual = true; l.sim.meterFill = 0.25; l.sim.paused = false; l.sim.punches.length = 0; l.v2Meter.reset(); });
  await pg.evaluate(() => { window.lab.sim.beatT0 = -20; });
  await pg.evaluate(() => { window.lab.hardCombo(); window.lab.sim.paused = true; });
  const live = await pg.evaluate(() => ({ man: window.lab.sim.meterManual, fill: window.lab.sim.meterFill, hard: !!window.lab.sim.hard }));
  await pg.evaluate(() => window.lab.step(1 / 30, 150));   // 5 s at the lab's own 30 fps
  const r = await pg.evaluate(() => ({ share: window.lab.v2().share, danceOn: window.lab.v2().danceOn, n: window.lab.sim.punches.length, id: window.lab.sim.id, hard: !!window.lab.sim.hard, fill: window.lab.sim.meterFill, man: window.lab.sim.meterManual, streak: window.lab.sim.punches.at(-1)?.streak }));
  await pg.evaluate(() => window.lab.step(1 / 30, 3));
  const after = await pg.evaluate(() => ({ hard: !!window.lab.sim.hard, fill: window.lab.sim.meterFill }));
  return { live, r, after };
}
const { page: fp, errs: fErrs } = await open('#fight');
const hv2 = await hard(fp, 'v2');
check(hv2.live.hard && hv2.live.fill === 1, 'hard combo: the dance column is parked full');
check(hv2.r.id >= 14 && hv2.r.id <= 16, `hard combo: ${hv2.r.id} strong punches in 5 s (0.35 s apart)`);
check(hv2.r.danceOn && hv2.r.share >= 0.7, `hard combo, v2: the readout says the dance showed in ${(hv2.r.share * 100).toFixed(0)} % of the last 5 s of frames (>= 70 %)`);
check(!hv2.after.hard && hv2.after.fill === 0.25, 'hard combo: the meter goes back to the setting it had (0.25)');
if (SHOTS) {
  // the run for both looks: a montage of the strip every 0.5 s of the 5 s run (v2 above, old below)
  const film = async (pg, v2on) => { await setV2(pg, v2on ? 1 : 0); return pg.evaluate(async () => {
    const l = window.lab, out = []; l.sim.meterManual = true; l.sim.meterFill = 0.25; l.sim.paused = false; l.sim.punches.length = 0; l.sim.beatT0 = -20; l.v2Meter.reset();
    l.sim.hard = null; l.hardCombo(); l.sim.paused = true;
    const cv = document.getElementById('cvB');
    for (let i = 0; i < 10; i++) { l.step(1 / 30, 15); const c = document.createElement('canvas'); c.width = cv.width; c.height = cv.height; c.getContext('2d').drawImage(cv, 0, 0); out.push(c.toDataURL('image/png')); }
    return { frames: out, share: l.v2().share };
  }); };
  await sleep(100);
  const A = await film(fp, true); await fp.evaluate(() => { window.lab.step(1 / 30, 60); });
  const B = await film(fp, false);
  await setV2(fp, 1);
  const sheet = await fp.evaluate(async ([a, b]) => {
    const W = 1280, H = 900, c = document.createElement('canvas'); c.width = W; c.height = H; const g = c.getContext('2d'); g.fillStyle = '#101014'; g.fillRect(0, 0, W, H);
    g.fillStyle = '#ddd'; g.font = '20px sans-serif'; g.direction = 'ltr';
    g.fillText('hard combo, full meter: strip every 0.5 s of the 5 s run (LED 0 at the bottom)', 20, 28);
    const draw = async (list, y, label) => { g.fillStyle = '#ffb000'; g.fillText(label, 20, y + 18); for (let i = 0; i < list.length; i++) { const im = new Image(); im.src = list[i]; await im.decode(); g.drawImage(im, 20 + i * 124, y + 28, 116, 390); g.fillStyle = '#999'; g.font = '14px sans-serif'; g.fillText(`${(i * 0.5 + 0.5).toFixed(1)} s`, 20 + i * 124 + 40, y + 436); g.font = '20px sans-serif'; } };
    await draw(a, 44, 'Punch v2'); await draw(b, 470, 'old look (switch off)');
    return c.toDataURL('image/png');
  }, [A.frames, B.frames]);
  writeFileSync(join(SHOTS, 'hard-combo-v2-vs-old-1280x900.png'), Buffer.from(sheet.split(',')[1], 'base64'));
  console.log(`info hard combo readout share: v2 ${(A.share * 100).toFixed(0)} %, old ${(B.share * 100).toFixed(0)} %`);
}

// ---------------------------------------------------------------- 4. filmstrips per kind (FIGHT tab, dance at 50 % fill): old look above, v2 below
if (SHOTS) {
  const TIMES = [0, 50, 100, 200, 400, 800];
  const strips = async (pg, kind, v2on, tab) => { await setV2(pg, v2on ? 1 : 0); return pg.evaluate(async ([kind, FIRE, TIMES]) => {
    const l = window.lab, out = [], cv = document.getElementById('cvB'); l.sim.punches.length = 0; l.sim.paused = true; l.sim.beatT0 = -20; l.sim.meterManual = true; l.sim.meterFill = FIRE.fill;
    l.step(1 / 120, 60);   // let the dance settle for half a second
    const [pw, k] = FIRE.kinds[kind]; l.punchKind(pw, k); l.sim.paused = true;
    let t = 0;
    for (const ms of TIMES) { const n = Math.round((ms - t) / (1000 / 120)); if (n > 0) l.step(1 / 120, n); t = ms; if (ms === 0) l.step(1 / 120, 1), t = 8.33; const c = document.createElement('canvas'); c.width = cv.width; c.height = cv.height; c.getContext('2d').drawImage(cv, 0, 0); out.push(c.toDataURL('image/png')); }
    return out;
  }, [kind, { fill: tab === 'dark' ? 0 : 0.5, kinds: { weak: [30, null], medium: [55, null], strong: [85, null], beat: [80, 'beat'], combo: [80, 'combo'] } }, TIMES]); };
  const sheetOf = (title, rows) => fp.evaluate(async ([title, rows, TIMES]) => {
    const W = 1280, H = 900, c = document.createElement('canvas'); c.width = W; c.height = H; const g = c.getContext('2d'); g.fillStyle = '#101014'; g.fillRect(0, 0, W, H);
    g.fillStyle = '#ddd'; g.font = '20px sans-serif'; g.fillText(title, 20, 28);
    let y = 44;
    for (const [label, list] of rows) {
      g.fillStyle = '#ffb000'; g.font = '20px sans-serif'; g.fillText(label, 20, y + 18);
      for (let i = 0; i < list.length; i++) { const im = new Image(); im.src = list[i]; await im.decode(); const x = 20 + i * 205; g.drawImage(im, x, y + 28, 190, 380 / rows.length * (rows.length === 2 ? 1.0 : 1.0)); g.fillStyle = '#999'; g.font = '14px sans-serif'; g.fillText(`${TIMES[i]} ms`, x + 70, y + 28 + 380 / rows.length * 1 + 14); }
      y += 428;
    }
    return c.toDataURL('image/png');
  }, [title, rows, TIMES]);
  for (const kind of ['weak', 'medium', 'strong', 'beat', 'combo']) {
    for (const tab of ['dance', 'dark']) {
      const pg = tab === 'dark' ? (await open('#punch')).page : fp;
      const A = await strips(pg, kind, false, tab), B = await strips(pg, kind, true, tab);
      const png = await sheetOf(`${kind}: strip state at 0, 50, 100, 200, 400, 800 ms after the punch (${tab === 'dark' ? 'dark strip, no dance' : 'FIGHT tab, dance at 50 % fill'}; LED 0 at the bottom)`, [['old look (switch off)', A], ['Punch v2', B]]);
      writeFileSync(join(SHOTS, `film-${kind}-${tab === 'dark' ? 'dark' : 'dance'}-1280x900.png`), Buffer.from(png.split(',')[1], 'base64'));
      if (tab === 'dark') await pg.close();
    }
  }
  await setV2(fp, 1);
}

// ---------------------------------------------------------------- 5. the switch off in the page: the old layer cards act again
{
  const { page: pg, errs: e2 } = await open('#punch');
  await setV2(pg, 0); await sleep(300);
  await pg.evaluate(() => { const t = (n) => [...document.querySelectorAll('#params .ptabs:not(.tl-axes) button')].find((b) => b.textContent === n).click(); t('Punch v2'); t('המכה והאפקטים'); });   // a tab rebuild reads the stored switch
  await sleep(400);
  check(await pg.evaluate(() => document.getElementById('v2layersNote')?.hidden === true), 'v2 off: the "old look" note on the layer cards is hidden');
  await pg.evaluate(() => { window.lab.sim.paused = false; window.lab.punch(95); }); await sleep(250);
  const lit = (p2) => p2.evaluate(() => { const c = document.getElementById('cvB'), d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data; let k = 0; for (let i = 0; i < d.length; i += 4) if (d[i] + d[i + 1] + d[i + 2] > 60) k++; return k; });
  const before = await lit(pg);
  for (const l of ['impact', 'strongflash', 'echoes', 'festive', 'rise', 'strongcol', 'sparks', 'segment']) await pg.click(`#plon-${l}`).catch(() => {});
  await sleep(900); await pg.evaluate(() => window.lab.punch(95)); await sleep(150);
  check(before > 0 && (await lit(pg)) === 0, `v2 off: the 8 layer switches darken the strip again (${before} -> ${await lit(pg)} lit px)`);
  errs.push(...e2);
}
errs.push(...fErrs);
check(errs.length === 0, `no page errors (${errs.slice(0, 3).join(' | ')})`);
await browser.close(); server.close();
console.log(problems.length ? `\n${problems.length} FAILED` : '\nall punch v2 e2e checks passed');
process.exit(problems.length ? 1 : 0);
