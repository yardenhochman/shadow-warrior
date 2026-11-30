// Headless check of the brain dashboard's async feedback: pending states, failure toasts and
// reverts, tuning save, SSE drop / reconnect and the stale marker. It starts its own throwaway
// brain (never real hardware) and kills only that PID.
//   cd brain-rs && cargo build
//   BRAIN_BIN=<target>/debug/shadow-warrior-brain PLAYWRIGHT_CORE=<path to playwright-core> \
//     CHROMIUM=/usr/bin/chromium node src/web/test/dashboard.mjs
// WIDTH=390 runs at phone width. Screenshots go to $SHOTS (default dash-shots). Exits 1 on any problem. Never opens a window
// (DISPLAY/WAYLAND_DISPLAY are removed for the browser).
import { createRequire } from 'module';
import { mkdirSync, mkdtempSync } from 'fs';
import { spawn } from 'child_process';
import { tmpdir } from 'os';
import { join } from 'path';
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_CORE || 'playwright-core');

const PORT = process.env.BRAIN_PORT || '18671';
const BASE = `http://127.0.0.1:${PORT}`;
const BIN = process.env.BRAIN_BIN;
if (!BIN) { console.error('set BRAIN_BIN to the brain binary'); process.exit(1); }
const OUT = process.env.SHOTS || 'dash-shots'; mkdirSync(OUT, { recursive: true });
const dbDir = mkdtempSync(join(tmpdir(), 'sw-dash-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const problems = [];
const check = (ok, msg) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); if (!ok) problems.push(msg); };

let brain = null;
async function startBrain() {
  brain = spawn(BIN, [], {
    cwd: process.env.BRAIN_CWD || process.cwd(), stdio: 'ignore',
    env: { ...process.env, DATABASE_URL: `sqlite:${dbDir}/dash.db?mode=rwc`, BRAIN_SERVER: `{port=${PORT}}`,
      BRAIN_AUDIO: '{input=false}', BRAIN_BLE: '{auto_connect=false}', BRAIN_MUSIC: '{playlist_dir="/nonexistent"}',
      BRAIN_STATION: '{enabled=false}',
      // never import the repo's config.yaml (real WLED controllers, plugs, speaker): defaults are all empty/off
      SEED_CONFIG: `${dbDir}/no-seed.yaml` },
  });
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(`${BASE}/api/state`)).ok) return; } catch { /* not yet */ }
    await sleep(200);
  }
  throw new Error('brain did not start');
}
async function stopBrain() {
  if (!brain) return;
  const b = brain; brain = null;
  b.kill('SIGTERM');
  await new Promise((r) => { b.once('exit', r); setTimeout(() => { b.kill('SIGKILL'); r(); }, 5000); });
}

const env = { ...process.env }; delete env.DISPLAY; delete env.WAYLAND_DISPLAY;
let browser;
try {
  await startBrain();
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM || undefined, headless: true, env, args: ['--ozone-platform=headless'] });
  const page = await (await browser.newContext({ viewport: { width: +(process.env.WIDTH || 1280), height: 1000 } })).newPage();
  let outage = false; // expected failures (injected errors, brain down): browser logs them as console errors
  page.on('console', (m) => { if (m.type() === 'error' && !outage) problems.push(`console.error: ${m.text()}`); });
  page.on('response', (r) => { if (r.status() === 404) console.log('404:', r.url()); });
  page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
  const shot = (n) => page.screenshot({ path: `${OUT}/${n}.png`, fullPage: true });
  const text = (sel) => page.locator(sel).first().innerText();
  const toastText = () => page.locator('#toasts .toast').allInnerTexts();

  await page.goto(BASE);
  await page.waitForFunction(() => document.getElementById('stateText').textContent !== 'LOADING');
  await page.waitForFunction(() => document.getElementById('connectionText').textContent === 'Connected');
  check(true, 'dashboard loads, state rendered, SSE connected');
  await sleep(1500);
  await shot('1-normal');

  const tuneBoot = await (await fetch(`${BASE}/api/audio/tuning`)).json();
  check(!!tuneBoot.data, 'test brain runs with built-in defaults (no seeded hardware)');

  // presence toggle: pending + optimistic, then reconciled by PresenceStatus
  await page.route('**/api/arena/presence', async (r) => { await sleep(900); await r.continue(); });
  await page.click('text=Enter Arena');
  check(await page.locator('.button-group button[aria-busy=true]').count() === 1, 'presence button marked pending (aria-busy)');
  check((await text('#presenceBadge')).includes('requested'), 'presence badge optimistic "requested"');
  await shot('2-pending-presence');
  await page.waitForFunction(() => !document.querySelector('[aria-busy=true]'));
  await page.unroute('**/api/arena/presence');
  await page.waitForFunction(() => !document.getElementById('presenceBadge').textContent.includes('requested'), null, { timeout: 8000 });
  check(true, 'presence badge reconciled with the server');

  // "No sensor" switch: no station here, so the fusion runs without the radar on its own;
  // ticking the box switches to the explicit mode and the server reports it back.
  await page.waitForFunction(() => document.getElementById('presenceSensorMode').textContent.includes('station not answering'), null, { timeout: 8000 });
  check(!(await page.locator('#noSensorSwitch').isChecked()), 'no-sensor box unticked, auto mode shown');
  await page.locator('#noSensorSwitch').check();
  await page.waitForFunction(() => document.getElementById('presenceSensorMode').textContent.includes('radar ignored'), null, { timeout: 8000 });
  check(await page.locator('#noSensorSwitch').isChecked(), 'no-sensor switch applied by the server');
  await shot('2b-no-sensor');
  await page.locator('#noSensorSwitch').uncheck();
  await page.waitForFunction(() => document.getElementById('presenceSensorMode').textContent.includes('station not answering'), null, { timeout: 8000 });
  check(true, 'no-sensor switch off again');

  // force state: "requested -> FIGHT" until the state really changes
  await page.route('**/api/arena/state', async (r) => { await sleep(700); await r.continue(); });
  await page.selectOption('#stateSelect', 'Fight');
  await page.click('button:text-is("Apply")');
  check((await text('#stateRequest')).includes('requested'), 'force state shows "requested -> X"');
  await shot('3-pending-force-state');
  await page.waitForFunction(() => document.getElementById('stateText').textContent === 'FIGHT', null, { timeout: 8000 });
  await page.unroute('**/api/arena/state');
  check(await page.locator('#stateRequest').isHidden(), 'requested marker cleared once FIGHT confirmed');

  // LED preset select
  const opts = await page.locator('#presetSelect option').count();
  if (opts > 1) {
    await page.selectOption('#presetSelect', { index: 1 });
    await page.waitForFunction(() => !document.querySelector('#presetBox [aria-busy=true]'));
    check(await page.locator('#presetSelect').inputValue() === '', 'preset select reset after the change');
  } else check(false, 'no LED presets offered');

  // tuning: slider change then save
  await page.click('text=Config');
  await page.waitForSelector('#tuneGroups .tune-row');
  const key = await page.locator('#tuneGroups .tune-row input[type=range]').first().evaluate((el) => el.id.slice(3));
  const setSlider = (k, f) => page.evaluate(([k, f]) => {
    const r = document.getElementById('tr_' + k); const v = +r.min + (+r.max - +r.min) * f;
    r.value = v; r.dispatchEvent(new Event('input', { bubbles: true })); return r.value;
  }, [k, f]);
  const v1 = await setSlider(key, 0.5);
  await page.waitForFunction((k) => !document.querySelector(`.tune-row[data-key="${k}"]`).classList.contains('pending'), key);
  const srv = await (await fetch(`${BASE}/api/audio/tuning`)).json();
  check(Math.abs(srv.data.values[key] - v1) < 1e-6, `tuning ${key} applied on the brain (${srv.data.values[key]})`);
  await page.click('#tuneSave');
  await page.waitForFunction(() => document.getElementById('tuneOk').textContent.startsWith('Saved'));
  check(true, 'tuning Save reports success');

  // Reset right after a typed edit: the dropped edit must not stay "(sending...)"
  await page.evaluate(() => { audioTuner.set(audioTuner.s.params[0].key, audioTuner.s.params[0].min); });
  const k0 = await page.evaluate(() => audioTuner.s.params[0].key);
  check(await page.locator(`.tune-row[data-key="${k0}"].pending`).count() === 1, 'edit marks the row pending');
  const hBefore = await page.evaluate((k) => document.querySelector(`.tune-row[data-key="${k}"]`).getBoundingClientRect().height, k0);
  await page.locator(`.tune-row[data-key="${k0}"]`).screenshot({ path: `${OUT}/3a-pending-row.png` });
  await page.waitForFunction((k) => !document.querySelector(`.tune-row[data-key="${k}"]`).classList.contains('pending'), k0);
  const hAfter = await page.evaluate((k) => document.querySelector(`.tune-row[data-key="${k}"]`).getBoundingClientRect().height, k0);
  check(Math.abs(hBefore - hAfter) < 1, `pending state does not change row height (${hBefore} vs ${hAfter})`);
  await page.evaluate(() => { audioTuner.set(audioTuner.s.params[0].key, audioTuner.s.params[0].min + 1); });
  await page.evaluate(() => audioTuner.reset(document.getElementById('tuneReset')));
  await page.waitForFunction(() => document.getElementById('tuneOk').textContent.startsWith('Reset'));
  check(await page.locator('.tune-row.pending').count() === 0, 'Reset un-marks the dropped pending edit');

  // Save in flight: inputs disabled (an edit cannot race it), re-enabled afterwards
  await page.route('**/api/audio/tuning/save', async (r) => { await sleep(900); await r.continue(); });
  await page.evaluate(() => document.getElementById('tuneSave').click());
  await sleep(200);
  check(await page.evaluate(() => [...document.querySelectorAll('#tuneGroups input')].every((i) => i.disabled)), 'tuner inputs disabled while Save is in flight');
  check(await page.locator('#tuneGroups.tuner-locked').count() === 1, 'locked tuner is visibly marked');
  await shot('3b-tuner-locked');
  await page.waitForFunction(() => document.getElementById('tuneOk').textContent.startsWith('Saved'));
  check(await page.evaluate(() => [...document.querySelectorAll('#tuneGroups input')].every((i) => !i.disabled)), 'tuner inputs enabled again after Save');
  await page.unroute('**/api/audio/tuning/save');

  outage = true;
  // failing tuning edit: reverted, row marked failed, Save must not report success
  await page.route('**/api/audio/tuning', async (r) => {
    if (r.request().method() === 'POST') await r.fulfill({ status: 200, contentType: 'application/json', body: '{"success":false,"error":"value rejected (test)"}' });
    else await r.continue();
  });
  await page.evaluate(() => { document.getElementById('tuneOk').textContent = ''; });
  const before = await page.locator(`#tr_${key}`).inputValue();
  await setSlider(key, 0.9);
  await page.waitForSelector(`.tune-row[data-key="${key}"].failed`);
  check(await page.locator(`#tr_${key}`).inputValue() === before, 'failed tuning edit reverted to the confirmed value');
  check((await toastText()).some((t) => t.includes('value rejected (test)')), 'tuning failure toast carries the server error');
  await shot('4-failure-toast-tuning');
  await setSlider(key, 0.2);
  await page.click('#tuneSave');
  await page.waitForFunction(() => document.getElementById('tuneError').textContent !== '');
  check(!(await text('#tuneOk')).startsWith('Saved'), 'Save does not say "Saved" after a rejected value');
  await page.unroute('**/api/audio/tuning');

  // failing action with server error text
  await page.click('.tab-btn >> text=Arena');
  await page.route('**/api/arena/shout', (r) => r.fulfill({ status: 500, contentType: 'application/json', body: '{"success":false,"error":"mic is on fire (test)"}' }));
  await page.click('text=Simulate Shout');
  await page.waitForFunction(() => document.getElementById('toasts').textContent.includes('mic is on fire'));
  check(true, 'failed Simulate Shout shows the server error in a toast');
  await shot('5-failure-toast');
  await page.unroute('**/api/arena/shout');

  outage = false;

  // device name is escaped
  const dev = await fetch(`${BASE}/api/devices`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: '<img src=x onerror="window.__xss=1">', device_type: 'wled', host: '<b>h</b>', port: 80 }) });
  check(dev.ok, 'device with markup in its name added');
  await page.click('.tab-btn >> text=Hardware');
  await page.evaluate(() => loadDevices());
  await page.waitForSelector('#deviceListContainer table');
  check(await page.evaluate(() => !window.__xss && !document.querySelector('#deviceListContainer img, #deviceListContainer b')), 'device name/host rendered as text');
  await page.click('.tab-btn >> text=Arena');

  // brain goes away: reconnecting indicator, failed click reverts, stale marker
  outage = true;
  await stopBrain();
  await page.waitForFunction(() => /Reconnecting \(attempt \d+\)/.test(document.getElementById('connectionText').textContent), null, { timeout: 15000 });
  check(true, 'indicator shows "Reconnecting (attempt n)"');
  await page.click('text=Enter Arena');
  // wait for this click's own toast: the state poll's "unreachable" toast may already be showing
  await page.waitForFunction(() => document.getElementById('toasts').textContent.includes('Presence change failed'), null, { timeout: 5000 });
  check(!(await text('#presenceBadge')).includes('requested'), 'failed presence click reverted the optimistic badge');
  await page.waitForFunction(() => !document.getElementById('staleNotice').hidden, null, { timeout: 20000 });
  check(await page.evaluate(() => document.body.classList.contains('stale')), 'stale marker shown after ~10 s without data');
  await shot('6-stale-reconnecting');

  // brain back: reconnects (retries never stop), refreshes state, stale clears
  await startBrain();
  await page.waitForFunction(() => document.getElementById('connectionText').textContent === 'Connected', null, { timeout: 45000 });
  await page.waitForFunction(() => document.getElementById('staleNotice').hidden, null, { timeout: 10000 });
  outage = false;
  check(true, 'SSE reconnected and stale marker cleared');
  check(!(await toastText()).some((t) => t.includes('State refresh failed')), 'condition toast "State refresh failed" cleared by itself');
  await sleep(800);
  await shot('7-recovered');
} catch (e) {
  problems.push(`test aborted: ${e.stack || e}`);
} finally {
  if (browser) await browser.close();
  await stopBrain();
}
if (problems.length) { console.error('PROBLEMS:\n' + problems.join('\n')); process.exit(1); }
console.log('dashboard checks passed');
