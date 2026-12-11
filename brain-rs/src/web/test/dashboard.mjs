// Headless check of the brain dashboard's async feedback: pending states, failure toasts and
// reverts, tuning save, SSE drop / reconnect, the stale marker and the Performance panel. It starts its own throwaway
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

// A station in trouble for the Performance panel: one controller on the Pi's own Wi-Fi with send
// errors and a weak link, one healthy controller behind the router, under-voltage on the Pi.
const FAKE_DIAG = {
  generated_at: new Date().toISOString(), uptime_sec: 5400, window_sec: 30, level: 'bad',
  issues: [
    { level: 'bad', area: 'network', key: 'wled.198.51.100.7.send_errors', text: 'WLED 198.51.100.7: 37 UDP send errors (No buffer space available (os error 105))' },
    { level: 'bad', area: 'pi', key: 'pi.undervoltage', text: 'Pi under-voltage now: the power supply sags' },
    { level: 'bad', area: 'network', key: 'wled.198.51.100.7.latency', text: 'WLED 198.51.100.7: HTTP round trip up to 1450 ms' },
    { level: 'warn', area: 'render', key: 'loop.overruns', text: '14 late LED frames in 30 s (longest gap 180 ms)' },
    { level: 'warn', area: 'network', key: 'wled.198.51.100.7.rssi', text: 'WLED 198.51.100.7: weak Wi-Fi at the controller (-81 dBm)' },
  ],
  realtime: { running: true, state: 'FIGHT', target_fps: 30.3, target_interval_ms: 33, fps: 29.1, window_sec: 30,
    interval: { p50_ms: 33, p99_ms: 71, max_ms: 180 }, render: { p50_ms: 0.06, p99_ms: 0.11, max_ms: 0.4 },
    send: { p50_ms: 0.02, p99_ms: 0.08, max_ms: 0.9 }, overruns_window: 14, overruns_total: 52, dt_capped_window: 0, dt_capped_total: 0, frames_total: 81234 },
  controllers: [
    { ip: '192.0.2.40', iface: 'eth0', gateway: '192.0.2.1', source_ip: '192.0.2.10', frames_total: 40610, fps: 29.1,
      send_errors_total: 0, send_errors_window: 0, would_block_total: 0, would_block_window: 0, last_error: null, last_error_at: null,
      polls_ok: 180, polls_failed: 0, polls_failed_window: 0, poll_ms: 9, poll_ms_max: 22, wifi_rssi: -58, wifi_signal: 84, wifi_channel: 6,
      wled_fps: 30, uptime_sec: 86000, reboots: 0 },
    { ip: '198.51.100.7', iface: 'wlan0', gateway: null, source_ip: '198.51.100.1', frames_total: 40100, fps: 27.9,
      send_errors_total: 212, send_errors_window: 37, would_block_total: 0, would_block_window: 0,
      last_error: 'No buffer space available (os error 105)', last_error_at: new Date(Date.now() - 4000).toISOString(),
      polls_ok: 170, polls_failed: 6, polls_failed_window: 0, poll_ms: 380, poll_ms_max: 1450, wifi_rssi: -81, wifi_signal: 38, wifi_channel: 1,
      wled_fps: 22, uptime_sec: 3100, reboots: 1 },
  ],
  system: { load: [1.12, 0.94, 0.80], cpus: 4, cpu_pct: 31, busiest_core_pct: 64, brain_cpu_pct: 18, brain_threads: 23, brain_rss_mb: 41,
    temp_c: 64.8, cpu_mhz: 600, mem_available_mb: 512,
    throttled: { raw: 0x50005, under_voltage_now: true, freq_capped_now: false, throttled_now: true, soft_temp_limit_now: false,
      under_voltage_since_boot: true, freq_capped_since_boot: false, throttled_since_boot: true, soft_temp_limit_since_boot: false },
    udp: { out_datagrams: 912345, sndbuf_errors: 212, in_errors: 0 }, udp_sndbuf_errors_window: 0,
    interfaces: [
      { name: 'eth0', totals: { rx_packets: 1e6, rx_errs: 0, rx_drop: 3, tx_packets: 2e6, tx_errs: 0, tx_drop: 0, wifi_link: null, wifi_level_dbm: null, wifi_discarded: null },
        window: { rx_packets: 900, rx_errs: 0, rx_drop: 0, tx_packets: 1800, tx_errs: 0, tx_drop: 0, wifi_link: null, wifi_level_dbm: null, wifi_discarded: null } },
      { name: 'wlan0', totals: { rx_packets: 5e5, rx_errs: 0, rx_drop: 40, tx_packets: 9e5, tx_errs: 0, tx_drop: 12, wifi_link: null, wifi_level_dbm: null, wifi_discarded: 0 },
        window: { rx_packets: 400, rx_errs: 0, rx_drop: 2, tx_packets: 870, tx_errs: 0, tx_drop: 0, wifi_link: null, wifi_level_dbm: null, wifi_discarded: 0 } },
    ], sampled_sec_ago: 2.1 },
  audio: { active: true, nominal_rate: 16000, capture_rate: 15998, max_gap_ms: 22, callbacks_total: 540000, stream_errors_total: 0,
    stream_errors_window: 0, xruns_total: 0, busy_drops_total: 0, busy_drops_window: 0, last_error: null,
    music_output_errors_total: 0, music_output_errors_window: 0 },
  runtime: { lateness: { p50_ms: 0.3, p99_ms: 2.1, max_ms: 9 }, bus_skipped_total: 0, bus_skipped_window: 0 },
};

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

  // Station clock: rendered from GET /api/system/time. The set button is only ever clicked with
  // /api/system/time intercepted in the browser: the throwaway brain must never set a real clock.
  check((await text('#clockDiff')).includes('matches'), 'station clock row shows the brain time next to this device');
  let clockPost = null;
  const piThen = Date.now() - (41 * 3600 * 1000);
  await page.route('**/api/system/time', async (route) => {
    const req = route.request();
    if (req.method() === 'POST') {
      clockPost = JSON.parse(req.postData());
      await route.fulfill({ json: { success: true, data: { old_epoch_ms: piThen, new_epoch_ms: clockPost.epoch_ms } } });
    } else {
      await route.fulfill({ json: { success: true, data: { epoch_ms: piThen } } });
    }
  });
  const clickedAt = Date.now();
  await page.locator('#clockSetBtn').click();
  await page.waitForFunction(() => document.getElementById('clockDiff').textContent.includes('behind'));
  check(clockPost && Number.isInteger(clockPost.epoch_ms) && clockPost.epoch_ms >= clickedAt && clockPost.epoch_ms <= Date.now(),
    'clock button sends the device time as an integer epoch_ms taken at click time');
  check((await text('#clockDiff')).includes('1 d 17 h behind') && await page.locator('#clockDiff.warn').count() === 1,
    'clock difference over 2 minutes shows "Pi is 1 d 17 h behind" with a warning');
  await page.unroute('**/api/system/time');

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

  // default hint: the moved slider offers its built-in default; clicking it sets that value
  const hint = page.locator(`#tuneGroups .tune-row[data-key="${key}"] .tune-default`);
  const builtin = srv.data.builtin[key];
  check(builtin !== undefined && (await hint.textContent()).includes(String(builtin)), `default hint shows ${builtin} for ${key}`);
  if (Number(v1) !== Number(builtin)) {
    await hint.click();
    await page.waitForFunction((k) => !document.querySelector(`.tune-row[data-key="${k}"]`).classList.contains('pending'), key);
    const back = await (await fetch(`${BASE}/api/audio/tuning`)).json();
    check(back.data.values[key] === builtin, `default hint sets ${key} back to ${builtin}`);
    check(await hint.isDisabled(), 'default hint disabled once at the default');
  }

  // presence detection panel: rows from the server, a slider edit applies live
  await page.waitForSelector('#presenceTuneGroups .tune-row');
  const pRows = await page.locator('#presenceTuneGroups .tune-row').count();
  const pSrv = await (await fetch(`${BASE}/api/presence/tuning`)).json();
  check(pSrv.data && pRows === pSrv.data.params.length, `presence panel shows ${pRows} tuning rows`);
  await page.evaluate(() => {
    const r = document.getElementById('pr_leave_timeout_sec'); r.value = 120; r.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await page.waitForFunction(() => !document.querySelector('#presenceTuneGroups .tune-row[data-key="leave_timeout_sec"]').classList.contains('pending'));
  const pAfter = await (await fetch(`${BASE}/api/presence/tuning`)).json();
  check(pAfter.data.values.leave_timeout_sec === 120, 'presence leave timeout applied on the brain');
  await page.locator('#presenceTuningSection').screenshot({ path: `${OUT}/3p-presence-tuning.png` });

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
  // Game tuning: the SHOUT / FIGHT difficulty readouts under their groups follow a live edit (scoring::difficulty_readouts)
  {
    const ro = (g) => page.locator(`#arenaTuneGroups .tune-readout[data-group="${g}"]`);
    await page.waitForFunction(() => /s of continuous normal shouting/.test(document.querySelector('#arenaTuneGroups .tune-readout[data-group="shout_difficulty"]')?.textContent || ''), null, { timeout: 5000 }).catch(() => {});
    const before = await ro('shout_difficulty').textContent(), fight = await ro('fight_difficulty').textContent();
    check(/^≈ 13\.\d s of continuous normal shouting to fill \(\d+\.\d s at the loudest\)$/.test(before), `SHOUT difficulty readout at the defaults: "${before}"`);
    check(/^≈ 30 normal \/ 6 strong punches per round/.test(fight), `FIGHT difficulty readout at the defaults: "${fight}"`);
    const groups = await page.evaluate(() => [...document.querySelectorAll('#arenaTuneGroups .config-group h3')].map((h) => h.textContent));
    check(groups[0] === 'SHOUT difficulty' && groups[1] === 'FIGHT difficulty', `difficulty groups first: ${groups.join(', ')}`);
    await page.evaluate(() => { const n = document.getElementById('an_shout_bar_size'); n.value = '500'; n.dispatchEvent(new Event('change')); });
    await page.waitForFunction((b) => { const t = document.querySelector('#arenaTuneGroups .tune-readout[data-group="shout_difficulty"]')?.textContent; return t && t !== b; }, before, { timeout: 5000 }).catch(() => {});
    const after = await ro('shout_difficulty').textContent();
    const n0 = parseFloat(before.slice(2)), n1 = parseFloat(after.slice(2));
    check(Math.abs(n1 - n0 / 2) < 0.15, `halving the SHOUT bar size halves the readout live: "${after}"`);
    await shot('5-difficulty-readout');
    await page.evaluate(() => { const n = document.getElementById('an_shout_bar_size'); n.value = '1000'; n.dispatchEvent(new Event('change')); });
    await page.waitForFunction((b) => document.querySelector('#arenaTuneGroups .tune-readout[data-group="shout_difficulty"]')?.textContent === b, before, { timeout: 5000 }).catch(() => {});
  }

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

  // Performance panel: the live (idle, hardware-less) brain is OK; then a faked bad report
  // (fixed data, documentation addresses) must turn the badge, banner and cards red.
  const live = await (await fetch(`${BASE}/api/diagnostics`)).json();
  check(live.success && ['ok', 'warn', 'bad'].includes(live.data.level), `live /api/diagnostics answers (level ${live.data && live.data.level})`);
  await page.click('.tab-btn:has-text("Hardware")');
  await page.waitForFunction(() => !['--', 'no data'].includes(document.getElementById('perfBadge').textContent), null, { timeout: 10000 });
  check(await page.locator('#perfCards .health-row').count() >= 3, 'performance cards rendered from the live brain');
  await page.route('**/api/diagnostics', (r) => r.fulfill({ contentType: 'application/json', body: JSON.stringify({ success: true, data: FAKE_DIAG }) }));
  await page.evaluate(() => refreshDiagnostics());
  await page.waitForFunction(() => document.getElementById('perfBadge').textContent === 'Problem');
  check(await page.locator('#perfIssues li.bad').count() === 3, 'bad issues listed first, in red');
  check((await text('#perfNotice')).startsWith('Performance: WLED 198.51.100.7: 37 UDP send errors'), 'banner names the worst problem');
  check(await page.locator('#perfCards .health-row.down').count() === 2, 'the bad controller and the Pi card are red');
  check((await page.locator('#perfCards').innerText()).includes('wlan0 (direct link)'), 'controller route shown');
  await page.locator('#perfSection').screenshot({ path: `${OUT}/8-performance-panel.png` });
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.screenshot({ path: `${OUT}/9-performance-top.png` });
  await page.unroute('**/api/diagnostics');
} catch (e) {
  problems.push(`test aborted: ${e.stack || e}`);
} finally {
  if (browser) await browser.close();
  await stopBrain();
}
if (problems.length) { console.error('PROBLEMS:\n' + problems.join('\n')); process.exit(1); }
console.log('dashboard checks passed');
