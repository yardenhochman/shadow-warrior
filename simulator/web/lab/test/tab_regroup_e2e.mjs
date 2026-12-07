// Headless e2e of the regrouped tabs (מכה / ריקוד / FIGHT יחד), phone 400x850 and desktop 1300x800. UI only, no bridge (the script serves the repo statically on a free
// port; 404 for /live, /lab/state and PUT 501 are expected noise; /music/beats.json is served so the dance has a song).
//   - every tab loads without page errors, its header buttons work and the B strip changes; the param tabs are the planned ones, FIGHT יחד has no param control;
//   - מכה: dark without a punch even when a dance layer was stored on; the rise "look" and base colour are in the rise row; reset clears only what the tab shows;
//     the timing tab lists the 8 layers and the 9 effects;
//   - ריקוד: its three param tabs; the growth and duck params; the timing tab; the punch buttons feed it;
//   - a stored selection of a removed tab (#rise, #flash, #fullstrip, #ko, swlab:stage) falls back to a tab that exists; no K.O. tab.
// Run: PLAYWRIGHT_CORE=~/dev/meat-watch/node_modules/playwright-core CHROMIUM=/usr/bin/chromium node simulator/web/lab/test/tab_regroup_e2e.mjs [shots-dir]
import { createRequire } from 'module';
import { createServer } from 'http';
import { readFile } from 'fs/promises';
import { mkdirSync } from 'fs';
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
const VIEWS = [{ name: 'phone', viewport: { width: 400, height: 850 }, dpr: 2 }, { name: 'desk', viewport: { width: 1300, height: 800 }, dpr: 1 }];
const bPixels = (page) => page.evaluate(() => { const c = document.getElementById('cvB'), d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data; let h = 0, lit = 0; for (let i = 0; i < d.length; i += 4) { h = (h * 31 + d[i] + d[i + 1] * 3 + d[i + 2] * 7) | 0; if (d[i] | d[i + 1] | d[i + 2]) lit++; } return { h, lit }; });
const stored = (page, fx, k) => page.evaluate(([fx, k]) => { try { return JSON.parse(localStorage.getItem(`swlab:p:${fx}`) || '{}')[k]; } catch { return undefined; } }, [fx, k]);
async function open(ctx, hash, init) {
  const page = await ctx.newPage(), errs = [];
  page.on('pageerror', (e) => errs.push(e.message));
  if (init) await page.addInitScript(init);
  await page.goto(`${base}${hash}`);
  await page.waitForFunction(() => document.getElementById('msg')?.textContent.includes('tunables') && window.lab?.sim, null, { timeout: 30000 });
  await sleep(500);
  return { page, errs };
}
const ptabs = (page) => page.evaluate(() => [...document.querySelectorAll('#params > .ptabs:not(.tl-axes) button')].map((b) => b.textContent));
const labels = (page) => page.evaluate(() => [...document.querySelectorAll('#params .pctl [aria-label], #params .hdrsw')].map((i) => i.getAttribute('aria-label')).filter((l) => !/: (ערך|בחירת צבע|צבע חופשי)$/.test(l)));

for (const v of VIEWS) {
  const ctx = await browser.newContext({ viewport: v.viewport, deviceScaleFactor: v.dpr });
  const tag = (t) => `${v.name} ${t}`;
  const shot = async (page, n) => { if (SHOTS) await page.screenshot({ path: join(SHOTS, `${v.name}-${n}.png`) }); };

  // ---- the tab bar and the three new tabs: errors, buttons, strip
  {
    const { page, errs } = await open(ctx, '#punch');
    const tabs = await page.evaluate(() => [...document.querySelectorAll('#tabs button')].map((b) => b.textContent));
    check(tabs.join('|') === 'STANDBY|SHOUT|מכה|ריקוד|FIGHT יחד|COOLDOWN ריקון' && !tabs.some((t) => /K\.O|פיצוץ/.test(t)), `${tag('tab bar')}: ${tabs.join(' | ')}`);
    await page.close(); check(errs.length === 0, `${tag('tab bar')}: no page errors`);
  }
  for (const id of ['punch', 'dance', 'fight']) {
    const { page, errs } = await open(ctx, `#${id}`);
    const cta = await page.evaluate(() => [...document.querySelectorAll('#cta button')].map((b) => b.textContent));
    check(cta.length === 5 && /30/.test(cta[0]) && /95/.test(cta[3]), `${tag(id)}: header holds the 4 punch buttons and the auto toggle (${cta.join(' | ')})`);
    const b0 = await bPixels(page); await page.click('#cta-punch80'); await sleep(150); const b1 = await bPixels(page);
    check(b1.h !== b0.h && (await page.evaluate(() => window.lab.sim.punches.length)) === 1, `${tag(id)}: the header punch button reaches its handler and the B strip changes (lit ${b0.lit} -> ${b1.lit})`);
    const pt = await ptabs(page), sl = await page.evaluate(() => document.querySelectorAll('#params input[type=range]').length);
    if (id === 'fight') check(pt.length === 0 && sl === 0 && (await page.$('#params .viewnote')) && (await page.$('.cpick')) === null, `${tag(id)}: view only: no param tabs, no param control, a note that says where to tune`);
    if (id === 'punch') check(pt.join('|') === 'הכול|תזמון|המכה והאפקטים|הרכבה|Punch v2', `${tag(id)}: param tabs ${pt.join(' | ')}`);
    if (id === 'dance') check(pt.join('|') === 'הכול|תזמון|סגנון הריקוד|גדילה לפס מלא|עמעום בזמן מכה', `${tag(id)}: param tabs ${pt.join(' | ')}`);
    await page.evaluate(() => window.scrollTo(0, 0)); await shot(page, `${id}-top`);
    await page.evaluate(() => document.getElementById('params').scrollIntoView({ block: 'start' })); await sleep(250); await shot(page, `${id}-params`);
    const sw = await page.evaluate(() => [document.documentElement.scrollWidth, innerWidth]);
    check(sw[0] <= sw[1] + 1, `${tag(id)}: no horizontal overflow (${sw[0]} <= ${sw[1]})`);
    await page.close(); check(errs.length === 0, `${tag(id)}: no page errors${errs.length ? ` (${errs[0]})` : ''}`);
  }

  // ---- מכה: dark without a punch, even with a stored dance layer; the rise look and base colour; reset; timing
  {
    const { page, errs } = await open(ctx, '#punch', () => { try { localStorage.setItem('swlab:p:punch', JSON.stringify({ dance: 1, duck: 0.5 })); localStorage.setItem('swlab:p:dance', JSON.stringify({ growth: 1 })); } catch { /* none */ } });
    await sleep(700);
    const idle = await bPixels(page);
    check(idle.lit === 0, `${tag('מכה')}: no punch = a dark strip, although the punch.js dance layer is stored on (${idle.lit} lit px)`);
    check((await stored(page, 'punch', 'dance')) === 1, `${tag('מכה')}: the stored value is untouched (dance stays 1 in swlab:p:punch)`);
    await page.evaluate(() => window.lab.punch(95)); await sleep(100);
    const hit = await bPixels(page);
    check(hit.lit > 0, `${tag('מכה')}: a punch lights the strip (${hit.lit} px)`);
    await page.evaluate(() => { const d = document.getElementById('pl-rise'); if (!d.classList.contains('open')) d.querySelector('.ctog').click(); }); await sleep(200);
    const look = await page.evaluate(() => { const i = document.getElementById('pls-rise-look'); return i ? [i.id, i.getAttribute('role'), i.querySelectorAll('[role=radio]').length] : null; });
    check(look && look[0] === 'pls-rise-look' && look[1] === 'radiogroup' && look[2] === 2, `${tag('מכה')}: the rise "look" choice is in the rise row (${look})`);
    const own = await page.evaluate(() => [...document.querySelectorAll('#pl-rise [id]')].map((x) => x.id));
    check(own.includes('pls-rise-baseOwn') && (await page.evaluate(() => !!document.querySelector('#pl-rise input[type=color]'))), `${tag('מכה')}: the rise base colour and its own-colour switch are in the rise row`);
    await page.evaluate(() => { const i = document.querySelector('#pl-rise input[type=color]'); i.value = '#2040ff'; i.dispatchEvent(new Event('input', { bubbles: true })); }); await sleep(300);
    check((await stored(page, 'rise', 'baseColor')) === '#2040ff' && (await stored(page, 'rise', 'baseOwn')) === 1, `${tag('מכה')}: picking the rise colour stores it and switches "my own colour" on`);
    await page.evaluate(() => { const b = [...document.querySelectorAll('#params .ptabs button')].find((x) => x.textContent === 'הרכבה'); b.click(); }); await sleep(300);
    const lab2 = await labels(page);
    check(['flash', 'rise', 'tier'].every((k) => lab2.some((l) => l.includes(`(${k})`))) && lab2.some((l) => /accents|tierfx/.test(l)) === false || lab2.length >= 7, `${tag('מכה')}: the composition tab offers the layer switches and ranges (${lab2.length} controls)`);
    await page.evaluate(() => { const b = [...document.querySelectorAll('#params .ptabs button')].find((x) => x.textContent === 'תזמון'); b.click(); }); await sleep(300);
    const tl = await page.evaluate(() => [...document.querySelectorAll('.tl-row .tl-label')].map((l) => l.firstChild.textContent));
    check(tl.length >= 18 && ['הבזק פגיעה', 'עמוד העלייה', 'ניצוצות', 'פס תזמון נופל', 'הבזק צבעוני'].every((n) => tl.includes(n)), `${tag('מכה')}: the timing tab lists the layers and the effects (${tl.length} rows)`);
    await page.evaluate(() => document.querySelector('.tl').scrollIntoView({ block: 'start' })); await sleep(200); await shot(page, 'punch-timing');
    // reset clears what מכה shows (the flash / rise values), not the other tabs' values (dance growth, punch.js duck)
    await page.evaluate(() => { const b = [...document.querySelectorAll('#params .ptabs button')].find((x) => x.textContent === 'המכה והאפקטים'); b.click(); }); await sleep(300);
    await page.click('#resetParams'); await sleep(300);
    check((await stored(page, 'rise', 'baseColor')) === undefined && (await stored(page, 'dance', 'growth')) === 1 && (await stored(page, 'punch', 'duck')) === 0.5, `${tag('מכה')}: "ברירת מחדל" resets the punch values only (the dance growth and the duck stay)`);
    await page.close(); check(errs.length === 0, `${tag('מכה')}: no page errors${errs.length ? ` (${errs[0]})` : ''}`);
  }

  // ---- ריקוד: params, timing, punch feeds the dance, no punch layers drawn
  {
    const { page, errs } = await open(ctx, '#dance');
    const sel = async (t) => { await page.evaluate((t) => [...document.querySelectorAll('#params .ptabs button')].find((x) => x.textContent === t).click(), t); await sleep(300); return labels(page); };
    const style = await sel('סגנון הריקוד'), full = await sel('גדילה לפס מלא'), duck = await sel('עמעום בזמן מכה');
    check(style.some((l) => l.includes('beat_dance')) && style.some((l) => l.includes('growth')) && !style.some((l) => /showPunch|הצג גם את המכה/.test(l)), `${tag('ריקוד')}: style tab has the dance style and the growth choice, no "show the punch" (${style.length} controls)`);
    check(full.some((l) => l.includes('fullstrip_sec')) && full.some((l) => /גובה הריקוד|רצפת האור/.test(l)) && full.length > 20, `${tag('ריקוד')}: growth tab has the follower and the detailed growth (${full.length} controls)`);
    check(duck.some((l) => l.includes('duck')) && duck.length === 5, `${tag('ריקוד')}: duck tab has the 5 ducking params (${duck.length})`);
    await page.evaluate(() => { [...document.querySelectorAll('#params .ptabs button')].find((x) => x.textContent === 'תזמון').click(); }); await sleep(300);
    const tl = await page.evaluate(() => [...document.querySelectorAll('.tl-row .tl-label')].map((l) => l.firstChild.textContent));
    check(tl.includes('ריקוד מעומעם'), `${tag('ריקוד')}: the timing tab lists the ducked powers (${tl.join(', ')})`);
    await page.evaluate(() => { [...document.querySelectorAll('#params .ptabs button')].find((x) => x.textContent === 'סגנון הריקוד').click(); }); await sleep(200);
    await page.evaluate(() => { const i = document.getElementById('in-fill'); i.value = '0.8'; i.dispatchEvent(new Event('input', { bubbles: true })); }); await sleep(400);
    const before = await bPixels(page);
    await page.evaluate(() => window.lab.punch(95)); await sleep(60);
    const after = await bPixels(page);
    const maxBright = await page.evaluate(() => { const c = document.getElementById('cvB'), d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data; let m = 0; for (let i = 0; i < d.length; i += 4) m = Math.max(m, d[i] + d[i + 1] + d[i + 2]); return m; });
    check(before.lit > 0 && after.h !== before.h && maxBright < 3 * 255, `${tag('ריקוד')}: the dance plays at fill 0.8 (${before.lit} px) and a punch changes it (ducking) without a white flash takeover`);
    await page.close(); check(errs.length === 0, `${tag('ריקוד')}: no page errors${errs.length ? ` (${errs[0]})` : ''}`);
  }

  // ---- stored selections of removed tabs
  for (const [hash, want] of [['#rise', 'punch'], ['#flash', 'punch'], ['#fullstrip', 'dance'], ['#ko', 'fight'], ['#bogus', 'standby']]) {
    const { page, errs } = await open(ctx, hash);
    const on = await page.evaluate(() => document.querySelector('#tabs .on')?.dataset.id), h = await page.evaluate(() => location.hash);
    check(on === want && h === `#${want}` && errs.length === 0, `${tag(`legacy ${hash}`)}: opens "${on}" (want ${want}), hash ${h}`);
    await page.close();
  }
  {
    const { page, errs } = await open(ctx, '', () => { try { localStorage.setItem('swlab:stage', JSON.stringify('ko')); } catch { /* none */ } });
    const on = await page.evaluate(() => document.querySelector('#tabs .on')?.dataset.id);
    check(on === 'fight' && errs.length === 0, `${tag('stored swlab:stage = ko')}: opens "${on}"`);
    await page.close();
  }
  await ctx.close();
}
await browser.close(); server.close();
console.log(problems.length ? `\n${problems.length} FAILED` : '\nall ok');
process.exit(problems.length ? 1 : 0);
