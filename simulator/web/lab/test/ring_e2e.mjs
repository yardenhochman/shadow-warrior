// Headless e2e of the white ring and the "צורת העלייה" control (UI only, no bridge; own static server on a free port), phone 400x850 and desktop 1300x800:
//   - מכה tab: the control sits above the rise layers with עמוד selected (nothing changed by default: the ring row exists, off); a tap on טבעת / שניהם / עמוד writes
//     rise.colOn + ring.ringOn together, the cards' switches follow, the stored values survive a reload;
//   - the B strip: column only = amber column, no neutral white; ring only = a white (R~G~B) band and no column below it; both = both;
//   - "נסה" on the ring row fires a punch; FIGHT יחד shows the control and the ring over the dance; no page errors, no horizontal overflow;
//   - screenshots (pages and a strip close-up mid-rise over an active dance) into the dir given as argument.
// Run: PLAYWRIGHT_CORE=~/dev/meat-watch/node_modules/playwright-core CHROMIUM=/usr/bin/chromium node simulator/web/lab/test/ring_e2e.mjs [shots-dir]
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
const stored = (page, fx, k) => page.evaluate(([fx, k]) => { try { return JSON.parse(localStorage.getItem(`swlab:p:${fx}`) || '{}')[k]; } catch { return undefined; } }, [fx, k]);
async function open(ctx, hash) {
  const page = await ctx.newPage(), errs = [];
  page.on('pageerror', (e) => errs.push(e.message));
  await page.goto(`${base}${hash}`);
  await page.waitForFunction(() => document.getElementById('msg')?.textContent.includes('tunables') && window.lab?.sim, null, { timeout: 30000 });
  await sleep(600);
  return { page, errs };
}
/** One punch; for 1.2 s the B canvas is sampled: max of neutral-white pixels (R~G~B, bright), amber column pixels (R >> B), and the topmost lit row of each kind (rows from the bottom, 0..1). */
const watch = (page, power = 35) => page.evaluate(async (power) => {
  window.lab.punch(power);
  const c = document.getElementById('cvB'), out = { white: 0, amber: 0, whiteTop: 0, amberTop: 0, whiteBelowAmber: 0 };
  const t0 = performance.now();
  while (performance.now() - t0 < 1200) {
    await new Promise((r) => setTimeout(r, 25));
    if (performance.now() - t0 < 260) continue;   // the impact flash takes the whole strip first
    const W = c.width, H = c.height, d = c.getContext('2d').getImageData(Math.floor(W / 2), 0, 1, H).data;
    let w = 0, a = 0, wTop = 0, aTop = 0;
    for (let y = 0; y < H; y++) { const r = d[y * 4], g = d[y * 4 + 1], b = d[y * 4 + 2], row = 1 - y / H; if (r > 150 && g > 150 && b > 150 && Math.max(r, g, b) - Math.min(r, g, b) < 60) { w++; wTop = Math.max(wTop, row); } else if (r > 120 && b < 60) { a++; aTop = Math.max(aTop, row); } }
    out.white = Math.max(out.white, w); out.amber = Math.max(out.amber, a); out.whiteTop = Math.max(out.whiteTop, wTop); out.amberTop = Math.max(out.amberTop, aTop);
  }
  return out;
}, power);

for (const v of VIEWS) {
  const ctx = await browser.newContext({ viewport: v.viewport, deviceScaleFactor: v.dpr });
  await ctx.addInitScript(() => { try { if (!localStorage.getItem('swlab:p:punch')) localStorage.setItem('swlab:p:punch', '{"v2":0}'); } catch { /* none */ } });   // Punch v2 (7.12) is ON by default: this test checks the old look
  const tag = (t) => `${v.name} ${t}`;
  const shot = async (page, n) => { if (SHOTS) await page.screenshot({ path: join(SHOTS, `${v.name}-${n}.png`) }); };
  const { page, errs } = await open(ctx, '#punch');
  await page.waitForSelector('#shapeBox', { timeout: 10000 });
  const on = (id) => page.evaluate((id) => document.getElementById(id)?.classList.contains('on'), id);
  const order = await page.evaluate(() => { const ids = [...document.querySelectorAll('#params section.pcard, #params #shapeBox')].map((e) => e.id); return ids; });
  check(order.indexOf('shapeBox') >= 0 && order.indexOf('shapeBox') === order.indexOf('pl-rise') - 1 && order.includes('pl-ring') && order.indexOf('pl-ring') === order.indexOf('pl-rise') + 1, `${tag('מכה')}: the control sits right above the rise row, the ring row right after it (${order.slice(0, 8).join(', ')})`);
  const names = await page.evaluate(() => [...document.querySelectorAll('#shapeSeg button')].map((b) => b.textContent));
  check(names.join('/') === 'עמוד/טבעת/שניהם', `${tag('control')}: ${names.join(' / ')}`);
  check(await on('shape-col') && !(await on('shape-ring')) && !(await on('shape-both')), `${tag('default')}: עמוד selected, nothing stored changed`);
  check((await stored(page, 'ring', 'ringOn')) === undefined && (await stored(page, 'rise', 'colOn')) === undefined, `${tag('default')}: nothing written to the store`);
  const sw = (id) => page.evaluate((id) => document.getElementById(id)?.getAttribute('aria-checked'), id);
  check((await sw('plon-rise')) === 'true' && (await sw('plon-ring')) === 'false', `${tag('default')}: the rise card is on, the ring card is off`);
  const colOnly = await watch(page);
  check(colOnly.amber > 5 && colOnly.white === 0, `${tag('column only')}: an amber column, no white band (amber ${colOnly.amber} px, white ${colOnly.white})`);

  await page.click('#shape-ring'); await sleep(300);
  check(await on('shape-ring') && (await stored(page, 'ring', 'ringOn')) === 1 && (await stored(page, 'rise', 'colOn')) === 0 && (await sw('plon-ring')) === 'true', `${tag('טבעת')}: writes ringOn 1 + colOn 0, the ring card turns on`);
  const ringOnly = await watch(page);
  check(ringOnly.white > 2 && ringOnly.amber === 0, `${tag('ring only')}: a white band and no amber column (white ${ringOnly.white} px up to ${ringOnly.whiteTop.toFixed(2)} of the strip, amber ${ringOnly.amber})`);
  check(ringOnly.white < colOnly.amber, `${tag('ring only')}: the ring (${ringOnly.white} px) is a band, not a filled column (${colOnly.amber} px)`);

  await page.click('#shape-both'); await sleep(300);
  check(await on('shape-both') && (await stored(page, 'rise', 'colOn')) === 1 && (await stored(page, 'ring', 'ringOn')) === 1, `${tag('שניהם')}: writes both on`);
  const both = await watch(page);
  check(both.white > 2 && both.amber > 5, `${tag('both')}: white band and amber column together (white ${both.white}, amber ${both.amber})`);
  await shot(page, 'punch-tab-both');

  // the ring's card: open, its params, "נסה"
  await page.click('#pl-ring .ctog'); await sleep(200);
  const prm = await page.evaluate(() => [...document.querySelectorAll('#pl-ring .pctl [aria-label]')].map((e) => e.getAttribute('aria-label')).length);
  check(prm >= 12, `${tag('ring card')}: its params are there (${prm} controls)`);
  await page.locator('#pl-ring').scrollIntoViewIfNeeded(); await shot(page, 'ring-card');
  const n0 = await page.evaluate(() => window.lab.sim.punches.length);
  await page.click('#pltry-ring'); await sleep(200);
  check((await page.evaluate(() => window.lab.sim.punches.length)) === n0 + 1, `${tag('ring card')}: "נסה" fires a punch`);

  // reload: the choice survives
  await page.reload(); await page.waitForSelector('#shapeBox'); await sleep(500);
  check(await on('shape-both'), `${tag('reload')}: the choice is still שניהם`);
  await page.click('#shape-col'); await sleep(200);
  check(await on('shape-col') && (await stored(page, 'ring', 'ringOn')) === 0 && (await stored(page, 'rise', 'colOn')) === 1, `${tag('עמוד')}: back to the column (ringOn 0, colOn 1)`);
  check(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), `${tag('מכה')}: no horizontal overflow`);
  check(errs.length === 0, `${tag('מכה')}: no page errors ${errs.join(' | ')}`);

  // FIGHT יחד: the control, the ring over the dance
  await page.click('#shape-ring'); await sleep(200);
  await page.evaluate(() => window.lab.select('fight')); await sleep(900);
  check(await page.evaluate(() => !!document.getElementById('shapeBox')) && await on('shape-ring'), `${tag('FIGHT יחד')}: the control is there and shows טבעת`);
  const fw = await watch(page, 90);
  check(fw.white > 2 && fw.whiteTop > 0.3, `${tag('FIGHT יחד')}: the white ring over the dance (white ${fw.white} px up to ${fw.whiteTop.toFixed(2)} of the strip)`);
  // a strip close-up mid-rise over an active dance: pause when the rise is ~60% up
  await page.evaluate(() => { window.lab.sim.paused = false; });
  await page.evaluate(async () => {
    window.lab.punch(90);
    const p = window.lab.sim.punches.at(-1);
    await new Promise((res) => { const f = () => { if (window.lab.sim.t - p.t > 0.30) { window.lab.sim.paused = true; res(); } else setTimeout(f, 5); }; f(); });
  });
  await sleep(250);
  if (SHOTS) {
    await page.screenshot({ path: join(SHOTS, `${v.name}-fight-ring-mid-rise.png`) });
    const box = await page.locator('#cvB').boundingBox();
    if (box) await page.screenshot({ path: join(SHOTS, `${v.name}-strip-closeup-mid-rise.png`), clip: { x: Math.max(0, box.x - 12), y: box.y, width: Math.min(box.width + 24, v.viewport.width - Math.max(0, box.x - 12)), height: box.height } });
  }
  check(errs.length === 0, `${tag('FIGHT יחד')}: no page errors ${errs.join(' | ')}`);
  await ctx.close();
}
await browser.close(); server.close();
console.log(problems.length ? `${problems.length} FAILED` : 'all ok');
process.exit(problems.length ? 1 : 0);
