// Headless e2e of the param cards (Yarden 6.12: "easier to arrange each effect, fun, not only sliders"), phone 400x850 and desktop 1300x800. No bridge (static server,
// 404 / PUT 501 noise expected). Checks, per tab (STANDBY, SHOUT, מכה, ריקוד, COOLDOWN):
//   - every param the tab shows is a control in a card (none lost in the redesign), grouped under headings, and the page has no horizontal overflow;
//   - the control kinds: a switch toggles a 0/1 param (and the strip changes), a segmented choice sets its mode, a select sets its mode, a dual range sets BOTH keys
//     (and pushes the other thumb when crossed), a stepper steps, a number box edits a slider's value in the shown unit;
//   - changed marker, per-param reset, per-card reset and the changed count; the search filters by Hebrew label and by key; a mode-dependent param hides;
//   - a value changed from the other device (store.onRemote) shows in the control; touch targets >= 40px; no page errors;
//   - screenshots of every tab: collapsed cards, one expanded card, search active.
// Run: PLAYWRIGHT_CORE=~/dev/meat-watch/node_modules/playwright-core CHROMIUM=/usr/bin/chromium node simulator/web/lab/test/param_ui_e2e.mjs [shots-dir]
import { createRequire } from 'module';
import { createServer } from 'http';
import { readFile } from 'fs/promises';
import { mkdirSync } from 'fs';
import { join, dirname, extname, normalize } from 'path';
import { fileURLToPath } from 'url';
import { SECTIONS, itemDefs } from '../tabs.js';
import { LAYERS, layerDefs } from '../punchlayers.js';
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
const VIEWS = [{ name: 'phone', viewport: { width: 400, height: 850 }, dpr: 2 }, { name: 'desk', viewport: { width: 1300, height: 800 }, dpr: 1 }];
const fxMod = async (f) => import(new URL(`../effects/${f}.js`, import.meta.url).href);

/** The keys a tab must offer as controls (computed from the tab data, not from the page). */
async function expectedKeys(id) {
  const out = new Set();
  const secs = SECTIONS[id];
  if (!secs) { for (const d of (await fxMod(id)).params) if (!d.table) out.add(d.key); return out; }
  for (const sec of secs) for (const it of sec.items) {
    if (it.custom === 'punchLayers') { for (const k of await expectedLayerKeys()) out.add(k); continue; }
    if (it.custom === 'fxTable') { for (const d of (await fxMod('fight')).params.filter((q) => q.table)) out.add(d.key); continue; }
    for (const d of itemDefs(it, (await fxMod(it.fx)).params)) out.add(d.key);
  }
  return out;
}
async function expectedLayerKeys() {
  const mods = { flash: await fxMod('flash'), rise: await fxMod('rise') }, out = new Set();
  for (const L of LAYERS) for (const d of layerDefs(L, (fx) => mods[fx])) out.add(d.key);
  return out;
}
const bLit = (page) => page.evaluate(() => { const c = document.getElementById('cvB'), d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data; let lit = 0; for (let i = 0; i < d.length; i += 4) if (d[i] + d[i + 1] + d[i + 2] > 30) lit++; return lit; });
const stored = (page, fx, k) => page.evaluate(([fx, k]) => { try { return JSON.parse(localStorage.getItem(`swlab:p:${fx}`) || '{}')[k]; } catch { return undefined; } }, [fx, k]);
async function open(ctx, id, init, noCards) {
  const page = await ctx.newPage(), errs = [];
  page.on('pageerror', (e) => errs.push(e.message));
  await page.addInitScript((a) => { try { localStorage.setItem(`swlab:pg:${a.id}`, JSON.stringify(a.pg)); localStorage.setItem('swlab:stage', JSON.stringify(a.id)); } catch { /* none */ } }, { id, pg: 'הכול' });
  if (init) await page.addInitScript(init);
  if (noCards) await page.addInitScript(() => { window.__nc = true; });
  await page.goto(`${base}#${id}`);
  try { await page.waitForFunction(() => window.lab?.sim && (window.__nc || document.querySelector('#params .pcard')), null, { timeout: 60000 }); } catch (e) { console.log(`load failed for #${id}: msg=${await page.evaluate(() => document.getElementById('msg')?.textContent)} errs=${errs.join(' | ')}`); throw e; }
  await sleep(500);
  return { page, errs };
}
const allOpen = (page) => page.evaluate(() => { for (const b of [...document.querySelectorAll('.pbtn')]) if (b.textContent === 'פתח הכול') b.click(); });

for (const v of VIEWS) {
  const ctx = await browser.newContext({ viewport: v.viewport, deviceScaleFactor: v.dpr });
  await ctx.addInitScript(() => { try { if (!localStorage.getItem('swlab:p:punch')) localStorage.setItem('swlab:p:punch', '{"v2":0}'); } catch { /* none */ } });   // Punch v2 (7.12) is ON by default: this test checks the old look
  const tag = (t) => `${v.name} ${t}`;
  const shot = async (page, n) => { if (SHOTS) await page.screenshot({ path: join(SHOTS, `${v.name}-${n}.png`) }); };

  // ---------------- every tab: all params reachable, headings, overflow, touch targets, screenshots
  for (const id of ['standby', 'shout', 'punch', 'dance', 'cooldown']) {
    const { page, errs } = await open(ctx, id);
    const want = await expectedKeys(id);
    const found = await page.evaluate(() => { const s = new Set(); for (const e of document.querySelectorAll('#params [data-key]')) { s.add(e.dataset.key); for (const k of (e.dataset.keys || '').split(' ')) if (k) s.add(k); } return [...s]; });
    const missing = [...want].filter((k) => !found.includes(k));
    check(missing.length === 0, `${tag(id)}: all ${want.size} params of the tab are controls in cards${missing.length ? ` (missing: ${missing.slice(0, 8).join(', ')})` : ''}`);
    const kinds = await page.evaluate(() => ({ cards: document.querySelectorAll('#params .pcard').length, sw: document.querySelectorAll('#params .swt').length, seg: document.querySelectorAll('#params .segc').length, rng: document.querySelectorAll('#params .rng').length, headings: document.querySelectorAll('#params .pgh').length, search: !!document.getElementById('psearch') }));
    check(kinds.cards >= 1 && kinds.search, `${tag(id)}: ${kinds.cards} cards, a search field; ${kinds.sw} switches, ${kinds.seg} radio groups, ${kinds.rng} range inputs, ${kinds.headings} headings`);
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.evaluate(() => document.getElementById('params').scrollIntoView({ block: 'start' })); await sleep(200); await shot(page, `${id}-collapsed`);
    // one card expanded (the second one when there are several)
    await page.evaluate(() => { const cs = [...document.querySelectorAll('#params .pcard:not(.plain)')]; const c = cs[Math.min(1, cs.length - 1)]; if (!c.classList.contains('open')) c.querySelector('.ctog').click(); c.scrollIntoView({ block: 'start' }); }); await sleep(250); await shot(page, `${id}-expanded`);
    // search active
    const q = { standby: 'peak', shout: 'ברק', punch: 'ניצוצות', dance: 'עמעום', cooldown: 'גחלים' }[id];
    await page.evaluate(() => document.getElementById('params').scrollIntoView({ block: 'start' }));
    await page.fill('#psearch', q); await sleep(300);
    const sr = await page.evaluate(() => ({ shown: [...document.querySelectorAll('#params .pcard:not(.plain)')].filter((c) => !c.hidden).length, all: document.querySelectorAll('#params .pcard:not(.plain)').length }));
    check(sr.shown >= 1 && (sr.all === 1 || sr.shown < sr.all), `${tag(id)}: search "${q}" shows ${sr.shown} of ${sr.all} cards`);
    await shot(page, `${id}-search`);
    await page.fill('#psearch', ''); await sleep(200);
    // everything open: overflow and touch targets
    await allOpen(page); await sleep(300);
    const ov = await page.evaluate(() => [document.documentElement.scrollWidth, innerWidth]);
    check(ov[0] <= ov[1] + 1, `${tag(id)}: no horizontal overflow with every card open (${ov[0]} <= ${ov[1]})`);
    const small = await page.evaluate(() => [...document.querySelectorAll('#params :is(.swt, .segb, .stpb, .pinfo, .prst, .ctog, .colsw, .pbtn, .creset)')].filter((e) => e.offsetParent && !e.closest('[hidden]')).map((e) => { const r = e.getBoundingClientRect(); return { c: e.className, w: Math.round(r.width), h: Math.round(r.height) }; }).filter((x) => x.h < 40 || x.w < 40));
    check(small.length === 0, `${tag(id)}: every switch / radio / stepper / info / reset / header button is >= 40px${small.length ? ` (${JSON.stringify(small.slice(0, 3))})` : ''}`);
    const clip = await page.evaluate(() => [...document.querySelectorAll('#params .pcard')].filter((c) => !c.hidden && c.getBoundingClientRect().right > innerWidth + 1).length);
    check(clip === 0, `${tag(id)}: no card pokes out of the screen`);
    await page.close(); check(errs.length === 0, `${tag(id)}: no page errors${errs.length ? ` (${errs[0]})` : ''}`);
  }

  // ---------------- SHOUT: switch, radio, dual, number box, changed marker, resets, live sync, mode-dependent hiding
  {
    const { page, errs } = await open(ctx, 'shout');
    await allOpen(page); await sleep(200);
    // switch
    await page.click('.hdrsw[data-key=boltOn]'); await sleep(200);
    check((await stored(page, 'shout', 'boltOn')) === 0 && (await page.getAttribute('.hdrsw[data-key=boltOn]', 'aria-checked')) === 'false', `${tag('shout')}: the card switch writes boltOn=0 and reads off`);
    await page.click('.hdrsw[data-key=boltOn]'); await sleep(150);
    check((await stored(page, 'shout', 'boltOn')) === 1, `${tag('shout')}: ... and back on`);
    // radio buttons: flickStyle has 4 named modes
    const radios = await page.$$eval('#params .prm[data-key=flickStyle] [role=radio]', (b) => b.map((x) => x.textContent));
    check(radios.join('|') === 'כבוי|כל הקו|רק הנורה העליונה|ריצוד', `${tag('shout')}: flickStyle is radio buttons with the mode names (${radios.join(' | ')})`);
    await page.click('#params .prm[data-key=flickStyle] [role=radio]:nth-child(2)'); await sleep(150);
    check((await stored(page, 'shout', 'flickStyle')) === 1 && (await page.$$eval('#params .prm[data-key=flickStyle] [role=radio]', (b) => b.map((x) => x.getAttribute('aria-checked')).join())) === 'false,true,false,false', `${tag('shout')}: picking "כל הקו" stores flickStyle=1 and marks it`);
    // dual range: both keys; crossing pushes the other
    await page.evaluate(() => { const r = document.querySelector('#params .prm[data-keys="whitenFrom whitenTo"] input.rng'); r.value = '0.3'; r.dispatchEvent(new Event('input', { bubbles: true })); }); await sleep(200);
    check(Math.abs((await stored(page, 'shout', 'whitenFrom')) - 0.3) < 1e-6 && (await stored(page, 'shout', 'whitenTo')) === undefined, `${tag('shout')}: the dual range's low thumb sets whitenFrom=0.3 and leaves whitenTo`);
    await page.evaluate(() => { const rs = document.querySelectorAll('#params .prm[data-keys="whitenFrom whitenTo"] input.rng'); const hi = rs[1]; hi.value = '0.2'; hi.dispatchEvent(new Event('input', { bubbles: true })); }); await sleep(200);
    const a = await stored(page, 'shout', 'whitenFrom'), b = await stored(page, 'shout', 'whitenTo');
    check(Math.abs(a - 0.2) < 1e-6 && Math.abs(b - 0.2) < 1e-6, `${tag('shout')}: dragging the high thumb below the low one pushes it (${a}, ${b})`);
    // changed marker, per-param reset
    const chg = await page.evaluate(() => ({ row: document.querySelector('#params .prm[data-keys="whitenFrom whitenTo"]').classList.contains('chg'), badge: [...document.querySelectorAll('#params .pcard')].find((c) => c.querySelector('.prm[data-keys="whitenFrom whitenTo"]')).querySelector('.cbadge').textContent }));
    check(chg.row && /2/.test(chg.badge), `${tag('shout')}: the changed row is marked and the card header counts it (${chg.badge})`);
    await page.click('#params .prm[data-keys="whitenFrom whitenTo"] .prst'); await sleep(200);
    check((await stored(page, 'shout', 'whitenFrom')) === 0 && (await stored(page, 'shout', 'whitenTo')) === 1, `${tag('shout')}: the row reset puts both keys back to their defaults`);
    // number box on a slider: typed in the shown unit (% of a fraction)
    await page.fill('#params .prm[data-key=whiten] .num', '40'); await page.press('#params .prm[data-key=whiten] .num', 'Enter'); await sleep(200);
    check(Math.abs((await stored(page, 'shout', 'whiten')) - 0.4) < 1e-6, `${tag('shout')}: typing 40 in the % box stores 0.4`);
    await page.fill('#params .prm[data-key=whiten] .num', '900'); await page.press('#params .prm[data-key=whiten] .num', 'Enter'); await sleep(200);
    check((await stored(page, 'shout', 'whiten')) === 1, `${tag('shout')}: a number beyond the range is clamped (900% -> 100%)`);
    // typed garbage must not touch the stored value (it used to become the minimum)
    await page.fill('#params .prm[data-key=whiten] .num', '35'); await page.press('#params .prm[data-key=whiten] .num', 'Enter'); await sleep(150);
    for (const junk of ['abc', '', '  ', '-', '.', 'NaN', 'Infinity', '12abc']) {
      await page.fill('#params .prm[data-key=whiten] .num', junk); await page.press('#params .prm[data-key=whiten] .num', 'Enter'); await sleep(80);
      const sv = await stored(page, 'shout', 'whiten'), shown = await page.inputValue('#params .prm[data-key=whiten] .num');
      check(Math.abs(sv - 0.35) < 1e-6 && shown === '35', `${tag('shout')}: typing ${JSON.stringify(junk)} keeps whiten at 35% (stored ${sv}, shown ${shown})`);
    }
    await page.fill('#params .prm[data-key=whiten] .num', '50'); await page.press('#params .prm[data-key=whiten] .num', 'Enter'); await sleep(100);
    check(await page.evaluate(() => document.activeElement?.classList.contains('num')), `${tag('shout')}: Enter in a number box keeps the focus in the box`);
    // the dual boxes and a stepper reject garbage too
    const wf = await stored(page, 'shout', 'whitenFrom');
    await page.fill('#params .prm[data-keys="whitenFrom whitenTo"] .num', 'zzz'); await page.press('#params .prm[data-keys="whitenFrom whitenTo"] .num', 'Enter'); await sleep(100);
    check((await stored(page, 'shout', 'whitenFrom')) === wf, `${tag('shout')}: garbage in a dual range's number box changes nothing`);
    // radio group: arrows move and choose, only the chosen one is a tab stop
    await page.focus('#params .prm[data-key=flickStyle] [role=radio][aria-checked=true]'); await page.keyboard.press('ArrowRight'); await sleep(120);
    const fs = await stored(page, 'shout', 'flickStyle'), tabs = await page.$$eval('#params .prm[data-key=flickStyle] [role=radio]', (b) => b.map((x) => x.tabIndex).join());
    check(fs !== undefined && tabs.split(',').filter((x) => x === '0').length === 1, `${tag('shout')}: ArrowRight chooses the next mode (${fs}) and only one radio is a tab stop (${tabs})`);
    // search with no match says so
    await page.fill('#psearch', 'zzzzqq'); await sleep(200);
    check(await page.evaluate(() => { const m = document.querySelector('#params .pnomatch'); return !!m && !m.hidden && /zzzzqq/.test(m.textContent); }), `${tag('shout')}: a search without a match shows "nothing found"`);
    await page.fill('#psearch', ''); await sleep(150);
    check(await page.evaluate(() => document.querySelector('#params .pnomatch').hidden), `${tag('shout')}: ... and it goes away with the search`);
    // card reset
    await page.evaluate(() => { const c = [...document.querySelectorAll('#params .pcard')].find((x) => x.querySelector('.prm[data-key=whiten]')); c.querySelector('.creset').click(); }); await sleep(200);
    check((await stored(page, 'shout', 'whiten')) === 0.42 && (await stored(page, 'shout', 'flickStyle')) === fs, `${tag('shout')}: "reset card" resets that card's params only (whiten back to its default 0.42, flickStyle in another card stays 1)`);
    // live sync from the other device
    await page.evaluate(() => { const s = window.lab.store.get('swlab:p:shout') || {}; s.whiten = 0.6; s.flickStyle = 3; s.fillColor = '#12ab34'; window.lab.store.set('swlab:p:shout', s); window.lab.applyRemote(['swlab:p:shout']); }); await sleep(400);
    const live = await page.evaluate(() => ({ num: document.querySelector('#params .prm[data-key=whiten] .num').value, on: [...document.querySelectorAll('#params .prm[data-key=flickStyle] [role=radio]')].findIndex((x) => x.getAttribute('aria-checked') === 'true'), hex: document.querySelector('#params .prm[data-key=fillColor] .hex').textContent }));
    check(live.num === '60' && live.on === 3 && live.hex === '#12ab34', `${tag('shout')}: values changed on the other device show in the controls (${live.num}%, mode ${live.on}, ${live.hex})`);
    // colour swatch opens the palette; collapsed by default
    const pal = await page.evaluate(() => { const p = document.querySelector('#params .prm[data-key=fillColor] .palpanel'); return p.hidden; });
    check(pal === true, `${tag('shout')}: the colour palette is collapsed by default`);
    await page.click('#params .prm[data-key=fillColor] .colsw'); await sleep(150);
    await page.click('#params .prm[data-key=fillColor] .sw[data-c="#ff00c8"]'); await sleep(150);
    check((await stored(page, 'shout', 'fillColor')) === '#ff00c8', `${tag('shout')}: a palette swatch sets the colour`);
    await page.close(); check(errs.length === 0, `${tag('shout ctl')}: no page errors${errs.length ? ` (${errs[0]})` : ''}`);
  }

  // ---------------- מכה: layer switches change the strip; stepper; select / radio in the dance tab
  {
    const { page, errs } = await open(ctx, 'punch');
    await page.evaluate(() => window.lab.punch(95)); await sleep(150);
    const on = await bLit(page);
    for (const l of ['impact', 'strongflash', 'echoes', 'festive', 'rise', 'strongcol', 'sparks', 'segment']) await page.click(`#plon-${l}`);
    await sleep(900); await page.evaluate(() => window.lab.punch(95)); await sleep(150);
    const off = await bLit(page);
    check(on > 0 && off === 0, `${tag('מכה')}: switching the 8 layer switches off darkens the strip after a punch (${on} -> ${off} lit px)`);
    await page.click('#plon-impact'); await sleep(900); await page.evaluate(() => window.lab.punch(95)); await sleep(100);
    check((await bLit(page)) > 0 && (await stored(page, 'flash', 'flashOn')) === 1, `${tag('מכה')}: switching the impact flash back on lights it again`);
    const m0 = await stored(page, 'fight', 'maxExtra');
    await page.click('#params .prm[data-key=maxExtra] .stpb:last-of-type'); await sleep(200);
    check((await stored(page, 'fight', 'maxExtra')) === (m0 ?? 1) + 1, `${tag('מכה')}: the stepper "+" raises maxExtra by 1`);
    await page.click('#params .prm[data-key=maxExtra] .stpb:first-of-type'); await sleep(150); await page.click('#params .prm[data-key=maxExtra] .stpb:first-of-type'); await sleep(150);
    check((await stored(page, 'fight', 'maxExtra')) === Math.max(0, (m0 ?? 1) - 1), `${tag('מכה')}: "−" lowers it`);
    // the effects table: on switch + dual power range + colour swatch picks "manual colours"
    // the heat ring is on by default since 7.12 (power 75+, as in the game): its card switch turns it off, and on again
    await page.click('#fxon-heat'); await sleep(150);
    check((await stored(page, 'fight', 'x_heat_on')) === 0, `${tag('מכה')}: the heat ring (on by default) is turned off by its card switch`);
    await page.click('#fxon-heat'); await sleep(150);
    check((await stored(page, 'fight', 'x_heat_on')) === 1, `${tag('מכה')}: the heat ring's card switch turns it on again`);
    await page.evaluate(() => { const c = document.getElementById('fx-heat'); if (!c.classList.contains('open')) c.querySelector('.ctog').click(); });
    await page.evaluate(() => { const r = document.getElementById('fxs-heat-pFrom'); r.value = '40'; r.dispatchEvent(new Event('input', { bubbles: true })); }); await sleep(150);
    check((await stored(page, 'fight', 'x_heat_pFrom')) === 40, `${tag('מכה')}: the heat ring's power range low thumb sets x_heat_pFrom`);
    await page.click('#fxs-heat-x_heat_C1').catch(() => {});
    await page.evaluate(() => { const i = document.querySelector('#fx-heat input[type=color]'); i.value = '#2040ff'; i.dispatchEvent(new Event('input', { bubbles: true })); }); await sleep(200);
    check((await stored(page, 'fight', 'x_heat_C1')) === '#2040ff' && (await stored(page, 'fight', 'x_heat_colMode')) === 2, `${tag('מכה')}: picking a colour stores it and switches the colour source to "בחירה ידנית"`);
    await page.close(); check(errs.length === 0, `${tag('מכה ctl')}: no page errors${errs.length ? ` (${errs[0]})` : ''}`);
  }
  {
    const { page, errs } = await open(ctx, 'dance');
    await allOpen(page); await sleep(200);
    const detail = () => page.evaluate(() => [...document.querySelectorAll('#params .pcard')].filter((c) => !c.classList.contains('allhid') && c.querySelector('.prm[data-key=hFrom], .prm[data-keys="hFrom hTo"]')).length);
    check((await detail()) === 0, `${tag('ריקוד')}: at growth 0 the full-strip detail cards (which the game's growth ignores) are not shown`);
    await page.click('#params .prm[data-key=growth] [role=radio]:nth-child(2)'); await sleep(250);
    check((await detail()) >= 1, `${tag('ריקוד')}: choosing "מפורטת" shows them`);
    await page.click('#params .prm[data-key=growth] [role=radio]:nth-child(1)'); await sleep(250);
    check((await detail()) === 0, `${tag('ריקוד')}: ... and back to "כמו במשחק" hides them`);
    const opts = await page.$$eval('#params .prm[data-key=mode] select option', (o) => o.length);
    check(opts === 7, `${tag('ריקוד')}: the 7 dance styles are a select (${opts} options)`);
    await page.selectOption('#params .prm[data-key=mode] select', '4'); await sleep(150);
    check((await stored(page, 'fight', 'mode')) === 4, `${tag('ריקוד')}: choosing from the select stores the mode`);
    await page.click('#params .prm[data-key=drums] [role=radio]:nth-child(4)'); await sleep(150);
    check((await stored(page, 'fight', 'drums')) === 3, `${tag('ריקוד')}: drums (4 modes) are radio buttons`);
    await page.close(); check(errs.length === 0, `${tag('ריקוד ctl')}: no page errors${errs.length ? ` (${errs[0]})` : ''}`);
  }

  // ---------------- COOLDOWN: a param that only matters in a mode hides; hue gets a gradient track
  {
    const { page, errs } = await open(ctx, 'cooldown');
    await allOpen(page); await sleep(200);
    const vis = () => page.evaluate(() => { const r = document.querySelector('#params .prm[data-key=hue]'); return !!r && !r.hidden; });
    check((await vis()) === true, `${tag('cooldown')}: the hue shows while "גוון" is chosen`);
    check((await page.$$('#params .prm[data-key=useOwn] [role=switch]')).length === 1, `${tag('cooldown')}: the two-name choice "useOwn" is a switch that names its state`);
    await page.click('#params .prm[data-key=useOwn] [role=switch]'); await sleep(200);
    check((await page.textContent('#params .prm[data-key=useOwn] .swstate')) === 'צבע משלי', `${tag('cooldown')}: the switch shows the state name`);
    check((await vis()) === false && (await stored(page, 'cooldown', 'useOwn')) === 1, `${tag('cooldown')}: choosing "צבע משלי" hides the hue (it only matters in the other mode)`);
    check((await page.evaluate(() => document.querySelector('#params .prm[data-key=hue] .rng')?.classList.contains('hue'))) === true, `${tag('cooldown')}: the hue slider has the hue-gradient track`);
    await page.close(); check(errs.length === 0, `${tag('cooldown ctl')}: no page errors${errs.length ? ` (${errs[0]})` : ''}`);
  }
  // ---------------- no K.O. wording on the retro scene panel; the first card is near the top (the scene/song panels sit under the cards)
  for (const id of ['punch', 'dance', 'fight']) {
    const { page, errs } = await open(ctx, id, () => { try { localStorage.setItem('swlab:scene', JSON.stringify('retro_arcade')); } catch { /* none */ } }, id === 'fight');
    const r = await page.evaluate(() => { const p = document.querySelector('#params .pcard:not(.allhid)') || document.querySelector('#params'); return { top: Math.round(p.getBoundingClientRect().top + scrollY), text: document.body.innerText, ko: /K\.O\./i.test(document.body.innerText) }; });
    check(!r.ko, `${tag(id)}: no "K.O." wording on screen with the retro scene`);
    if (id !== 'fight') check(r.top < (v.name === 'phone' ? 1000 : 900), `${tag(id)}: the first param card starts at y=${r.top} (not pushed down by the scene panels)`);
    await page.close(); check(errs.length === 0, `${tag(id + ' retro')}: no page errors`);
  }
  await ctx.close();
}
await browser.close(); server.close();
console.log(problems.length ? `\n${problems.length} FAILED` : '\nall ok');
process.exit(problems.length ? 1 : 0);
