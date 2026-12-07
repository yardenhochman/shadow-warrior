// Headless e2e of the מכה tab's "המכה עצמה" section (punchlayers.js, lab.js punchLayers), phone 400x850 and desktop 1300x800. UI only, no bridge (the script serves
// the repo statically on a free port; 404 for /live, /lab/state, /music and PUT 501 are expected noise).
//   - the section sits above the effects table with its 8 rows collapsed (name, on/off, one-line summary with a swatch); a row opens to its params, colours collapsed;
//   - the strong colour row (the pink/purple after a strong punch) carries its note; its on/off switch removes the magenta from the B strip after a punch of 95, a new
//     colour (written through the picker) shows in the B strip, and the "עמוד עלייה" tab shows the same value;
//   - a "נסה" button fires a punch; no page errors; no horizontal overflow.
// Run: PLAYWRIGHT_CORE=~/dev/meat-watch/node_modules/playwright-core CHROMIUM=/usr/bin/chromium node simulator/web/lab/test/punch_layers_e2e.mjs [shots-dir]
import { createRequire } from 'module';
import { createServer } from 'http';
import { readFile } from 'fs/promises';
import { mkdirSync } from 'fs';
import { join, dirname, extname, normalize } from 'path';
import { fileURLToPath } from 'url';
import { OLD } from './oldlook.mjs';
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
  if (!file.startsWith(ROOT) || !path.startsWith('/simulator/')) { res.writeHead(404).end(); return; }
  try { const b = await readFile(file); res.writeHead(200, { 'content-type': TYPES[extname(file)] || 'application/octet-stream' }).end(b); } catch { res.writeHead(404).end(); }
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}/simulator/web/lab/index.html`;
const env = { ...process.env }; delete env.DISPLAY; delete env.WAYLAND_DISPLAY;
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM || '/usr/bin/chromium', headless: true, env, args: ['--no-sandbox'] });
const VIEWS = [{ name: 'phone', viewport: { width: 400, height: 850 }, dpr: 2 }, { name: 'desk', viewport: { width: 1300, height: 800 }, dpr: 1 }];

/** Fire a punch of 95 and watch the B strip for 1.2 s: the most magenta-ish and the most green-ish LED rows seen (bytes of the canvas = the strip after the pipeline). */
const watchStrip = (page) => page.evaluate(async () => {
  window.lab.punch(95);
  const c = document.getElementById('cvB'), out = { pink: 0, green: 0, lit: 0 };
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 30));
    const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data; let pink = 0, green = 0, lit = 0;
    for (let k = 0; k < d.length; k += 4) { const r = d[k], g = d[k + 1], b = d[k + 2]; if (r | g | b) lit++; if (r > 120 && b > 90 && g < b * 0.6) pink++; if (g > 120 && r < g * 0.5) green++; }
    out.pink = Math.max(out.pink, pink); out.green = Math.max(out.green, green); out.lit = Math.max(out.lit, lit);
  }
  return out;
});
const stored = (page, fx, k) => page.evaluate(([fx, k]) => { try { return JSON.parse(localStorage.getItem(`swlab:p:${fx}`) || '{}')[k]; } catch { return undefined; } }, [fx, k]);

for (const v of VIEWS) {
  const ctx = await browser.newContext({ viewport: v.viewport, deviceScaleFactor: v.dpr });
  await ctx.addInitScript(() => { try { if (!localStorage.getItem('swlab:p:punch')) localStorage.setItem('swlab:p:punch', '{"v2":0}'); } catch { /* none */ } });   // Punch v2 (7.12) is ON by default: this test checks the old look
  const page = await ctx.newPage(), errs = [], tag = v.name;
  page.on('pageerror', (e) => errs.push(e.message));
  // this test is about the layer rows (switches, picker, summaries), written when the lab's defaults were the pre-7.12 look (strong colour on, heat ring off): seed
  // that look as stored values, so the rows' defaults it asserts are still the ones it sees (oldlook.mjs; today's defaults are the game's)
  await page.addInitScript((o) => { try { for (const [fx, v] of Object.entries(o)) localStorage.setItem(`swlab:p:${fx}`, JSON.stringify(v)); } catch { /* none */ } }, { flash: OLD.flash, rise: OLD.rise, fight: OLD.fight });
  await page.goto(`${base}#punch`);
  await page.waitForFunction(() => document.getElementById('msg')?.textContent.includes('tunables') && window.lab?.sim, null, { timeout: 30000 });
  await page.waitForSelector('#pl-impact', { timeout: 10000 });
  await sleep(500);
  const shot = (n) => SHOTS && page.screenshot({ path: join(SHOTS, `${tag}-${n}.png`) });

  // the section: above the effects table, 9 collapsed rows
  const sec = await page.evaluate(() => {
    const s = document.getElementById('pl-impact'), t = document.getElementById('fx-heat'), rows = [...document.querySelectorAll('.plrow')];
    return { above: !!(s.compareDocumentPosition(t) & Node.DOCUMENT_POSITION_FOLLOWING), n: rows.length, open: rows.filter((r) => r.classList.contains('open')).length, names: rows.map((r) => r.querySelector('.cname').textContent),
      sums: rows.map((r) => r.querySelector('.csum').textContent), chips: rows.map((r) => r.querySelectorAll('.csum .chip').length), toggles: rows.map((r) => r.querySelector('.hdrsw').getAttribute('aria-checked')) };
  });
  check(sec.above && sec.n === 9 && sec.open === 0, `${tag}: "המכה עצמה" has 9 collapsed rows above the effects table`);
  check(sec.names.join('|') === 'הבזק פגיעה|הבזק מכה חזקה|הדהודים (מכה חזקה)|הדהודים חגיגיים (מכה בינונית)|עמוד העלייה|טבעת לבנה|הצבע החזק (מג׳נטה)|ניצוצות בראש העלייה|פס תזמון נופל', `${tag}: row names ${sec.names.join(' | ')}`);
  check(sec.sums.every((s) => s.length > 3) && sec.chips.every((n) => n >= 1) && sec.toggles.every((t, i) => t === (sec.names[i] === 'טבעת לבנה' ? 'false' : 'true')), `${tag}: every row shows a summary line, a swatch and an on toggle (the ring row is off by default, the rest on)`);
  check(sec.sums[6].includes('הוורוד/סגול'), `${tag}: the strong colour row says it is the pink/purple (collapsed: "${sec.sums[6]}")`);
  await page.evaluate(() => document.getElementById('pl-impact').scrollIntoView({ block: 'start' }));
  await sleep(300); await shot('section-collapsed');

  // default: a strong punch has magenta
  const base0 = await watchStrip(page);
  check(base0.pink > 0, `${tag}: strong punch 95 at the defaults shows magenta in the B strip (${base0.pink} px)`);

  // open the strong colour row
  await page.click('#pl-strongcol .ctog');
  await sleep(200);
  const open = await page.evaluate(() => { const d = document.getElementById('pl-strongcol'), c = d.querySelector('.palpanel'); return { open: d.classList.contains('open'), note: d.querySelector('.plnote')?.textContent, colorsCollapsed: c && c.hidden, sliders: [...d.querySelectorAll('[id^=pls-strongcol-]')].map((i) => i.id).sort(), sw: document.documentElement.scrollWidth <= innerWidth + 1 }; });
  check(open.open && open.colorsCollapsed && open.note?.includes('וורוד') && open.sliders.join() === 'pls-strongcol-festiveExp,pls-strongcol-festiveFrom,pls-strongcol-strongColor,pls-strongcol-strongFrom', `${tag}: strong card opens with its note, the festive..strong range, the curve and the colour swatch, the palette collapsed (${open.sliders})`);
  await page.evaluate(() => document.getElementById('pl-strongcol').scrollIntoView({ block: 'start' }));
  await sleep(300); await shot('strongcol-open');
  await page.click('#pls-strongcol-strongColor'); await sleep(200);
  await page.evaluate(() => document.querySelector('#pl-strongcol .palpanel').scrollIntoView({ block: 'center' })); await sleep(200); await shot('strongcol-colour-open');
  await page.click('#pls-strongcol-strongColor');   // collapse again

  // off: no magenta, and both stored files say so
  await page.click('#plon-strongcol'); await sleep(200);
  check((await stored(page, 'rise', 'strongOn')) === 0 && (await stored(page, 'flash', 'strongOn')) === 0, `${tag}: the on/off switch wrote strongOn=0 to BOTH the rise and the flash params`);
  const off = await watchStrip(page);
  check(off.pink === 0 && off.lit > 0, `${tag}: strong colour off: no magenta in the B strip after a punch of 95 (${off.pink} px, ${off.lit} lit)`);

  // the rise tab shows it off too
  await page.click('#tabs [data-id="dance"]'); await sleep(500); await page.click('#tabs [data-id="punch"]'); await sleep(600);   // another tab and back: the row reads the stored value again
  const riseOff = await page.evaluate(() => { return document.getElementById('plon-strongcol').getAttribute('aria-checked'); });
  check(riseOff === 'false', `${tag}: after a tab round trip the strong colour switch still reads off (${riseOff})`);

  // on again, new colour through the picker
  await page.evaluate(() => { const d = document.getElementById('pl-strongcol'); if (!d.classList.contains('open')) d.querySelector('.ctog').click(); });
  await page.click('#plon-strongcol'); await sleep(150);
  await page.evaluate(() => { const i = document.querySelector('#pl-strongcol input[type=color]'); i.value = '#00ff40'; i.dispatchEvent(new Event('input', { bubbles: true })); });
  await sleep(200);
  check((await stored(page, 'rise', 'strongColor')) === '#00ff40' && (await stored(page, 'flash', 'strongColor')) === '#00ff40' && (await stored(page, 'rise', 'strongOn')) === 1, `${tag}: the picker wrote #00ff40 to both files, switch on again`);
  const green = await watchStrip(page);
  check(green.pink === 0 && green.green > 0, `${tag}: new strong colour #00ff40: green in the B strip, no magenta (${green.green} green px, ${green.pink} pink)`);
  await shot('strongcol-green');
  const sum = await page.evaluate(() => document.querySelector('#pl-strongcol .csum i')?.style.background);
  check(/0, 255, 64|#00ff40/i.test(sum || ''), `${tag}: the row's swatch follows the colour (${sum})`);

  // the rise tab shows the new colour
  check((await stored(page, 'rise', 'strongColor')) === '#00ff40' && (await stored(page, 'flash', 'strongColor')) === '#00ff40', `${tag}: the new strong colour is stored for both the rise and the flash`);
  await page.click('#tabs [data-id="fight"]'); await sleep(600);
  const joint = await watchStrip(page);
  check(joint.pink === 0 && joint.green > 0, `${tag}: "FIGHT יחד" shows the same new strong colour (${joint.green} green px, ${joint.pink} pink)`);
  await page.click('#tabs [data-id="punch"]'); await sleep(600);

  // the flash impact row's switch: off, then reads off after a rebuild
  await page.click('#plon-impact'); await sleep(200);
  check((await stored(page, 'flash', 'flashOn')) === 0 && (await page.evaluate(() => document.getElementById('plon-impact').getAttribute('aria-checked'))) === 'false', `${tag}: the impact switch writes flashOn=0 and reads off`);
  await page.click('#plon-impact'); await sleep(200);

  // open one more row (rise) with its params, try button
  await page.evaluate(() => { const d = document.getElementById('pl-rise'); if (!d.classList.contains('open')) d.querySelector('.ctog').click(); });
  await sleep(200);
  await page.evaluate(() => document.getElementById('pl-rise').scrollIntoView({ block: 'start' })); await sleep(250); await shot('rise-open');
  const n0 = await page.evaluate(() => window.lab.sim.punches.length);
  await page.click('#pltry-rise'); await sleep(150);
  check((await page.evaluate(() => window.lab.sim.punches.length)) === n0 + 1, `${tag}: "נסה" fires a punch`);

  // the timing tab lists the layers
  await page.evaluate(() => { const b = [...document.querySelectorAll('#params .ptabs button')].find((x) => x.textContent === 'תזמון'); b.click(); });
  await sleep(400);
  const tl = await page.evaluate(() => [...document.querySelectorAll('.tl-row .tl-label')].map((l) => l.firstChild.textContent));
  check(['הבזק פגיעה', 'הבזק מכה חזקה', 'עמוד העלייה', 'הצבע החזק (עלייה)', 'ניצוצות', 'פס תזמון נופל'].every((n) => tl.includes(n)), `${tag}: the timing tab lists the layers (${tl.length} rows)`);
  await page.evaluate(() => document.querySelector('.tl').scrollIntoView({ block: 'start' })); await sleep(250); await shot('timing');

  const ov = await page.evaluate(() => [document.documentElement.scrollWidth, innerWidth]);
  check(ov[0] <= ov[1] + 1, `${tag}: no horizontal overflow (${ov[0]} <= ${ov[1]})`);
  check(errs.length === 0, `${tag}: no page errors${errs.length ? ` (${errs[0]})` : ''}`);
  await ctx.close();
}
await browser.close(); server.close();
console.log(problems.length ? `\n${problems.length} FAILED` : '\nall ok');
process.exit(problems.length ? 1 : 0);
