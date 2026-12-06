// Headless e2e of the lab's shared settings (store.js + the bridge's /lab/state; Yarden 6.12). Starts its own bridge on a free port
// with a temp state dir and no strip (never 8091, never WLED), and two browser contexts = the phone and the PC:
//   - a SHOUT param changed in one shows up in the other within ~3 s, and survives a reload of both;
//   - first run: localStorage of the first browser seeds the empty server (the second one adopts it);
//   - the bridge killed: the lab still loads from its cache and says so; it comes back and the offline edit reaches the server.
// Run: PLAYWRIGHT_CORE=~/dev/meat-watch/node_modules/playwright-core CHROMIUM=/usr/bin/chromium node simulator/web/lab/test/store_e2e.mjs [shots-dir]
import { createRequire } from 'module';
import { spawn } from 'child_process';
import { mkdtempSync, mkdirSync, rmSync, readFileSync } from 'fs';
import { tmpdir } from 'os';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import net from 'net';
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_CORE || 'playwright-core');
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const SHOTS = process.argv[2] || '';
if (SHOTS) mkdirSync(SHOTS, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const problems = [];
const check = (ok, msg) => { if (!ok) problems.push(msg); console.log(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); return ok; };
const until = async (fn, ms = 5000, step = 100) => { const t0 = Date.now(); let v; while (Date.now() - t0 < ms) { try { v = await fn(); if (v) return v; } catch { /* retry */ } await sleep(step); } return v; };
const freePort = () => new Promise((res) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); });

const port = await freePort();
const stateDir = mkdtempSync(join(tmpdir(), 'sw-labstate-'));
const stateFile = join(stateDir, 'lab-state.json');
const env = { ...process.env }; delete env.DISPLAY; delete env.WAYLAND_DISPLAY; delete env.WLED_HOST;
let bridge = null;
const startBridge = async () => {
  bridge = spawn('uv', ['run', join(ROOT, 'simulator/live/bridge.py'), '--no-ble', '--no-picks-commit', '--port', String(port), '--state-dir', stateDir], { env, cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
  bridge.stderr.on('data', () => {}); bridge.stdout.on('data', () => {});
  if (!await until(async () => (await fetch(`http://127.0.0.1:${port}/lab/state`)).ok, 20000)) throw new Error('bridge did not start');
};
const stopBridge = async () => { if (!bridge) return; const b = bridge; bridge = null; b.kill('SIGTERM'); await new Promise((r) => { b.once('exit', r); setTimeout(r, 4000); }); };
const URL = `http://127.0.0.1:${port}/simulator/web/lab/index.html#shout`;
const LABEL = 'כמה הלבנה בסוף הטווח';
const server = async () => (await fetch(`http://127.0.0.1:${port}/lab/state`)).json();

const browser = await chromium.launch({ executablePath: process.env.CHROMIUM || '/usr/bin/chromium', headless: true, env, args: ['--no-sandbox'] });
const ctxs = [];
const open = async (name, viewport) => {
  const ctx = await browser.newContext({ viewport }); ctxs.push(ctx);
  const page = await ctx.newPage();
  const errs = [];
  page.on('pageerror', (e) => errs.push(e.message));
  page.on('console', (m) => { if (m.text().includes('[lab store]')) console.log(`    ${name}: ${m.text()}`); });
  await page.goto(URL);
  await page.waitForFunction(() => document.getElementById('msg')?.textContent.includes('tunables'), null, { timeout: 20000 });
  return { ctx, page, errs, name };
};
const slider = (p) => p.page.locator(`input[type=range][aria-label^="${LABEL}"]`);
const value = (p) => slider(p).inputValue();
const setSlider = (p, v) => slider(p).evaluate((el, x) => { el.value = x; el.dispatchEvent(new Event('input', { bubbles: true })); }, String(v));
const sync = (p) => p.page.locator('#syncMsg').evaluate((e) => (e.hidden ? '' : e.textContent));
const msg = (p) => p.page.locator('#msg').textContent();

try {
  await startBridge();
  // ---- first run: the "PC" browser has settings in localStorage only; the server is empty
  const pcCtx = await browser.newContext({ viewport: { width: 1280, height: 900 } }); ctxs.push(pcCtx);
  await pcCtx.addInitScript(() => { if (!localStorage.getItem('swlab:p:shout') && !sessionStorage.getItem('seeded')) { sessionStorage.setItem('seeded', '1'); localStorage.setItem('swlab:p:shout', JSON.stringify({ whiten: 0.37 })); localStorage.setItem('swlab:scene', JSON.stringify('storm')); } });
  const pcPage = await pcCtx.newPage(); const pc = { ctx: pcCtx, page: pcPage, errs: [], name: 'pc' };
  pcPage.on('pageerror', (e) => pc.errs.push(e.message));
  pcPage.on('console', (m) => { if (m.text().includes('[lab store]')) console.log(`    pc: ${m.text()}`); });
  await pcPage.goto(URL);
  await pcPage.waitForFunction(() => document.getElementById('msg')?.textContent.includes('tunables'), null, { timeout: 20000 });
  const s0 = await server();
  check(s0.state['swlab:p:shout']?.whiten === 0.37 && s0.state['swlab:scene'] === 'storm', `first run: the PC browser's localStorage seeded the empty server (${Object.keys(s0.state).length} keys)`);
  check(Number(await value(pc)) === 0.37, 'PC shows the seeded SHOUT value 0.37');

  // ---- the phone opens later with empty storage and gets the PC's value
  const phone = await open('phone', { width: 390, height: 844 });
  check(Number(await value(phone)) === 0.37, 'phone (empty browser) loads the shared SHOUT value 0.37 from the server');

  // ---- a change on the phone reaches the PC within ~3 s
  const t0 = Date.now();
  await setSlider(phone, 0.63);
  const got = await until(async () => Number(await value(pc)) === 0.63, 6000, 100);
  const dt = Date.now() - t0;
  check(got && dt < 3500, `phone change 0.63 appeared on the PC after ${dt} ms`);
  check((await server()).state['swlab:p:shout'].whiten === 0.63, 'server holds 0.63');
  check(/הגדרות עודכנו/.test(await msg(pc)), `PC status line says it updated (${await msg(pc)})`);
  if (SHOTS) await pc.page.screenshot({ path: join(SHOTS, 'pc-after-remote.png') });
  if (SHOTS) await phone.page.screenshot({ path: join(SHOTS, 'phone.png') });

  // ---- and the other way
  await setSlider(pc, 0.21);
  check(await until(async () => Number(await value(phone)) === 0.21, 6000), 'PC change 0.21 appeared on the phone');

  // ---- reload both: the value stays
  await pc.page.reload(); await phone.page.reload();
  for (const p of [pc, phone]) await p.page.waitForFunction(() => document.getElementById('msg')?.textContent.includes('tunables'), null, { timeout: 20000 });
  check(Number(await value(pc)) === 0.21 && Number(await value(phone)) === 0.21, 'after reloading both, both still show 0.21');

  // ---- the settings route unreachable at page load (e.g. an old bridge, or the bridge down): the page loads from this browser's cache and says so
  const cached = await browser.newContext({ viewport: { width: 390, height: 844 } }); ctxs.push(cached);
  const cp = await cached.newPage(); const c = { ctx: cached, page: cp, errs: [], name: 'cached' };
  cp.on('pageerror', (e) => c.errs.push(e.message));
  await cp.goto(URL);  // online first load: fills the cache
  await cp.waitForFunction(() => document.getElementById('msg')?.textContent.includes('tunables'), null, { timeout: 20000 });
  await cp.route('**/lab/state*', (r) => r.abort());
  await cp.reload();
  await cp.waitForFunction(() => document.getElementById('msg')?.textContent.includes('tunables'), null, { timeout: 20000 });
  check(Number(await value(c)) === 0.21, 'server route blocked at load: the lab loads its cached value 0.21');
  check(/שרת ההגדרות לא זמין/.test(await sync(c)), `...and the lab says the settings are local only (${await sync(c)})`);
  if (SHOTS) await cp.screenshot({ path: join(SHOTS, 'cache-fallback.png') });
  await setSlider(c, 0.44);   // edited offline
  await sleep(600);
  check((await server()).state['swlab:p:shout'].whiten === 0.21, 'the offline edit has not reached the server (it is blocked)');
  await cp.unroute('**/lab/state*');
  check(await until(async () => (await server()).state['swlab:p:shout'].whiten === 0.44, 8000), 'route back: the offline edit 0.44 is sent to the server by the retry');
  check(await until(async () => Number(await value(pc)) === 0.44, 8000), '...and the PC shows it');

  // ---- the bridge itself killed while a page is open: the page keeps working, says so, and catches up when the bridge returns
  await stopBridge();
  await sleep(2600);
  check(/שרת ההגדרות לא זמין/.test(await sync(pc)), `bridge killed: open page says the settings are local only (${await sync(pc)})`);
  await setSlider(pc, 0.52);
  await sleep(500);
  await startBridge();
  check(JSON.parse(readFileSync(stateFile, 'utf8')).state['swlab:p:shout'].whiten === 0.44, 'restarted bridge: the file still holds 0.44 (nothing lost across a restart)');
  check(await until(async () => (await server()).state['swlab:p:shout'].whiten === 0.52, 10000), 'bridge back: the edit made while it was down (0.52) reaches the server');
  check(await until(async () => Number(await value(phone)) === 0.52, 8000), '...and the phone shows 0.52');
  check((await sync(pc)) === '', 'the local-only note is gone once the bridge is back');
  check(pc.errs.length + phone.errs.length + c.errs.length === 0, `no page errors (${[...pc.errs, ...phone.errs, ...c.errs].join('; ')})`);
  console.log(problems.length ? `\nFAILED: ${problems.length}` : '\nall ok');
} catch (e) {
  problems.push(`crashed: ${e.stack || e}`); console.log(`crashed: ${e.stack || e}`);
} finally {
  for (const c of ctxs) await c.close().catch(() => {});
  await browser.close().catch(() => {});
  await stopBridge();
  rmSync(stateDir, { recursive: true, force: true });
}
process.exit(problems.length ? 1 : 0);
