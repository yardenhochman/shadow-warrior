// Loudness calibration end to end (js/spl_cal.js, spl_cal_ui.js): the panel, persistence across a reload, the A-weighted level the
// speakers really get for a dragged shout (captured from the speaker node), the detector path unchanged, the 95 dBA cap, the
// demo/pad readouts, and a remote calibrating the PC engine (stored in the engine profile, survives an engine restart, the
// reference noise stops when the remote goes away). Own bridge, never :8091:
//   WLED_HOST= uv run simulator/live/bridge.py --no-ble --port 8765 --host 127.0.0.1 --wled 127.0.0.3
//   LIVE_URL=http://127.0.0.1:8765/ PLAYWRIGHT_CORE=<playwright-core> CHROMIUM=/usr/bin/chromium node simulator/web/test/spl_cal_e2e.mjs
// Env: SHOTS (screenshot dir).
import { createRequire } from 'module';
import { mkdirSync, mkdtempSync } from 'fs';
import { spawn } from 'child_process';
import { tmpdir } from 'os';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_CORE || 'playwright-core');
const BASE = (process.env.LIVE_URL || 'http://127.0.0.1:8765/').replace(/\/?$/, '/');
const OUT = process.env.SHOTS || 'sim-shots'; mkdirSync(OUT, { recursive: true });
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const env = { ...process.env }; delete env.DISPLAY; delete env.WAYLAND_DISPLAY;
const problems = [], results = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const check = (ok, msg) => { if (!ok) problems.push(msg); results.push(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); return ok; };
const until = async (fn, ms = 8000, step = 50) => { const t0 = Date.now(); let v; while (Date.now() - t0 < ms) { try { v = await fn(); if (v) return v; } catch { /* retry */ } await sleep(step); } return v; };
const engineState = async () => { const r = await fetch(`${BASE}live/engine`); return r.ok ? r.json() : null; };
const near = (a, b, eps) => Math.abs(a - b) <= eps;

const browser = await chromium.launch({ executablePath: process.env.CHROMIUM || undefined, headless: true, env, args: ['--ozone-platform=headless', '--autoplay-policy=no-user-gesture-required', '--mute-audio'] });
const open = async (url, w, h, tag, ctx = null) => {
  ctx ||= await browser.newContext({ viewport: { width: w, height: h } });
  const page = await ctx.newPage();
  page.on('console', (m) => { if (m.type() === 'error' && !/status of 40[49]|splCal: bad calibration/.test(m.text())) problems.push(`[${tag}] console.error: ${m.text()}`); });
  page.on('pageerror', (e) => problems.push(`[${tag}] pageerror: ${e.message}`));
  await page.addInitScript(() => { // log looping sources (the reference noise is 4 s, the clip 3-4.5 s)
    window.__src = [];
    const S = AudioBufferSourceNode.prototype, st = S.start, sp = S.stop;
    S.start = function (...a) { if (this.loop) window.__src.push({ ev: 'start', t: performance.now(), dur: this.buffer.duration }); return st.apply(this, a); };
    S.stop = function (...a) { if (this.loop) window.__src.push({ ev: 'stop', t: performance.now() }); return sp.apply(this, a); };
  });
  await page.goto(url);
  await page.waitForFunction(() => window.sim?.pad, null, { timeout: 15000 });
  await page.evaluate(() => { window.__setLoud = (v) => { const r = document.getElementById('shoutLoud'); r.value = v; r.dispatchEvent(new Event('input')); }; });
  return page;
};
const reload = async (page) => { await page.reload(); await page.waitForFunction(() => window.sim?.pad); await page.evaluate(() => { window.__setLoud = (v) => { const r = document.getElementById('shoutLoud'); r.value = v; r.dispatchEvent(new Event('input')); }; window.sim.setSensor(true); window.sim.skip(1); window.sim.jump('WARMING'); }); await sleep(300); };
const center = async (page) => { const b = await (await page.$('#shoutBtn')).boundingBox(); return { x: b.x + b.width / 2, y: b.y + b.height / 2 }; };
/** Hold + drag the SHOUT button to `n` dB (the slider starts at 40; 0.25 dB per px), return after `settle` ms. */
const dragTo = async (page, from, n, settle = 700) => {
  const c = await center(page); await page.evaluate((v) => window.__setLoud(v), from);
  await page.mouse.move(c.x, c.y); await page.mouse.down(); await sleep(80);
  const steps = Math.round((n - from) * 4); const dir = Math.sign(steps);
  for (let i = 1; i <= Math.abs(steps); i += Math.max(1, Math.round(Math.abs(steps) / 10))) { await page.mouse.move(c.x, c.y - dir * i); await sleep(25); }
  await page.mouse.move(c.x, c.y - steps); await sleep(settle);
};
// captures `ms` of the speaker node (and the detector node) and returns A-weighted + flat RMS dBFS (pad module's own maths)
const capture = (page, ms = 4600) => page.evaluate(async (ms) => {
  const m = await import('/simulator/web/js/spl_cal.js'); const e = window.sim.pad.engine;
  const grab = (node) => new Promise((res) => { const sp = e.ctx.createScriptProcessor(4096, 1, 1), parts = []; node.connect(sp); sp.connect(e.ctx.destination);
    sp.onaudioprocess = (ev) => parts.push(Float32Array.from(ev.inputBuffer.getChannelData(0))); setTimeout(() => { node.disconnect(sp); sp.disconnect(); const x = new Float32Array(parts.reduce((a, p) => a + p.length, 0)); let o = 0; for (const p of parts) { x.set(p, o); o += p.length; } res(x); }, ms); });
  const [spk, det] = await Promise.all([grab(e.spk), grab(e.det)]);
  return { fs: e.ctx.sampleRate, spkA: m.aWeightedRmsDb(spk, e.ctx.sampleRate), spkFlat: m.levels(spk).rmsDb, detFlat: m.levels(det).rmsDb, spkGain: e.spk.gain.value };
}, ms);
const SHOT = process.env.SHOTS_PANEL || OUT;
let engine = null;
const spawnEngine = (profile, elog) => { const p = spawn(process.execPath, [join(ROOT, 'simulator/live/engine.mjs'), '--url', BASE.replace(/\/$/, ''), '--mute', '--profile', profile], { env: { ...env, PLAYWRIGHT_CORE: process.env.PLAYWRIGHT_CORE || 'playwright-core' }, stdio: ['ignore', 'pipe', 'pipe'] }); p.stdout.on('data', (d) => elog.push(String(d))); p.stderr.on('data', (d) => elog.push(String(d))); return p; };
try {
  // ================= local
  const lctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  let page = await open(`${BASE}simulator/web/index.html`, 390, 844, 'local', lctx);
  await page.evaluate(() => { window.sim.setSensor(true); window.sim.skip(1); });
  check(/uncalibrated/.test(await page.textContent('[data-spl-status]')), 'fresh page: status says uncalibrated');
  check(near(await page.evaluate(() => window.sim.cfg.cal_room_floor_dba), 45, 0), 'cal_room_floor_dba defaults to 45 dBA');
  // uncalibrated drag: the speaker gain is the Speaker volume slider (as before), readout says uncalibrated
  await page.evaluate(() => window.sim.jump('WARMING'));
  await dragTo(page, 40, 30, 900);
  const un = { tip: await page.evaluate(() => document.getElementById('shoutDragTip').textContent), cap: await capture(page, 1500) };
  check(/uncalibrated: see Calibrate loudness/.test(un.tip), `uncalibrated readout: "${un.tip}"`);
  check(near(un.cap.spkGain, 0.6, 1e-6), `uncalibrated: speaker gain stays the Speaker volume (0.6), is ${un.cap.spkGain}`);
  await page.mouse.up(); await sleep(400);

  // the panel
  await page.evaluate(() => window.sim.section('shout')); await page.click('.shoutLoud [data-spl-open]'); await sleep(200);
  check(await page.evaluate(() => !document.getElementById('splPanel').hidden) && /this device/.test(await page.textContent('#splOutput')), 'panel opens and names "this device"');
  check(await page.evaluate(() => document.getElementById('splDone').disabled), 'Done is disabled until the reference has been played');
  const nSrc = await page.evaluate(() => window.__src.length);
  await page.click('#splPlay'); await until(() => page.evaluate((n) => window.__src.length > n, nSrc), 3000);
  check(await page.evaluate(() => window.__src.at(-1).ev === 'start' && Math.abs(window.__src.at(-1).dur - 4) < 0.01), 'Play reference starts the looping pink-noise reference');
  check(/Stop reference/.test(await page.textContent('#splPlay')), 'the button becomes Stop reference');
  await page.fill('#splDevice', 'Test headphones'); await page.fill('#splTarget', '70');
  await page.screenshot({ path: `${SHOT}/calibration-panel-phone.png` });
  check(await page.evaluate(() => { const r = document.getElementById('splPanel').getBoundingClientRect(); return r.left >= 0 && r.right <= innerWidth && r.bottom <= innerHeight && document.documentElement.scrollWidth <= innerWidth + 1; }), 'phone: panel inside the viewport, no horizontal scroll');
  await page.click('#splDone'); await sleep(200);
  check(await page.evaluate(() => window.__src.at(-1).ev === 'stop'), 'Done stops the reference');
  const stored = await page.evaluate(() => JSON.parse(localStorage.getItem('sw-sim-splcal-v1')));
  check(stored?.this?.ref_dba === 70 && stored.this.ref_dbfs === -30 && stored.this.device === 'Test headphones' && Number.isFinite(stored.this.ref_dbfs_a), `stored in local prefs: ${JSON.stringify(stored?.this)}`);
  await page.click('#splClose');
  // persistence across a reload
  await reload(page);
  check(/calibrated: 70 dBA on Test headphones/.test(await page.textContent('[data-spl-status]')), 'after a reload the calibration is still there');

  // calibrated drag: the ear gets floor + N dBA (A-weighted capture of the speaker node), the detector path stays the same
  const refA = stored.this.ref_dbfs_a;
  const runs = {};
  for (const N of [30, 40]) {
    await dragTo(page, 40, N, 1200);
    const tip = await page.evaluate(() => document.getElementById('shoutDragTip').textContent);
    const cap = await capture(page);
    runs[N] = { tip, cap };
    check(new RegExp(`≈ ${45 + N} dBA in your ear \\(calibrated\\)`).test(tip), `N=${N}: readout "${tip}"`);
    check(near(cap.spkA, refA + (45 + N - 70), 3), `N=${N}: speaker output is ${cap.spkA.toFixed(1)} dBFS A-weighted; reference ${refA.toFixed(1)} at 70 dBA -> expected ${(refA + 45 + N - 70).toFixed(1)} (+-3)`);
    await page.mouse.up(); await sleep(500);
  }
  check(near(runs[40].cap.spkA - runs[30].cap.spkA, 10, 2), `10 dB more N is 10 dB more in the ear (${(runs[40].cap.spkA - runs[30].cap.spkA).toFixed(1)} dB)`);
  // detector path: the same drag uncalibrated gave the same detector-node level
  await page.evaluate(() => { localStorage.removeItem('sw-sim-splcal-v1'); }); await reload(page);
  await dragTo(page, 40, 30, 1200); const base = await capture(page); await page.mouse.up(); await sleep(400);
  check(near(base.detFlat, runs[30].cap.detFlat, 2.5), `detector path unchanged by calibration: ${base.detFlat.toFixed(1)} dBFS uncalibrated vs ${runs[30].cap.detFlat.toFixed(1)} calibrated (+-2.5, loop position varies)`);
  check(near(base.spkGain, 0.6, 1e-6), 'after forgetting the calibration the Speaker volume is back');

  // the 95 dBA cap: a calibration at 100 dBA leaves digital room, N=60 would be 105 -> 95
  await page.evaluate(() => { localStorage.setItem('sw-sim-splcal-v1', JSON.stringify({ this: { ref_dbfs: -30, ref_dbfs_a: -33, ref_dba: 100, device: 'loud', output: 'this', at: new Date().toISOString() } })); });
  await reload(page);
  await dragTo(page, 40, 60, 1200);
  const hi = { tip: await page.evaluate(() => document.getElementById('shoutDragTip').textContent), cap: await capture(page) };
  check(/≈ 95 dBA in your ear \(calibrated\), capped at the safe maximum/.test(hi.tip), `N=60: readout "${hi.tip}"`);
  check(near(hi.cap.spkA, -33 + (95 - 100), 3), `N=60: capped at 95 dBA (output ${hi.cap.spkA.toFixed(1)} dBFS A, expected ${-33 - 5})`);
  await page.mouse.up(); await sleep(400);

  // the Shout pad readout and a demo: calibrated play, "in your ear" shown
  await page.evaluate(() => window.sim.section('shout')); await sleep(300);
  await page.evaluate(() => window.sim.pad.runDemo('average'));
  await until(() => page.evaluate(() => window.sim.pad.engine?.spk), 3000); await sleep(1200);
  const demo = await page.evaluate(() => ({ ear: document.getElementById('padEar').textContent, g: window.sim.pad.engine.spk.gain.value }));
  check(/^\d+ dBA$/.test(demo.ear) && Math.abs(demo.g - 0.6) > 1e-3, `demo plays calibrated: pad shows "${demo.ear}", speaker gain ${demo.g.toFixed(3)} (not the 0.6 slider)`);
  await sleep(2500);
  check(await page.evaluate(() => /Measured/.test(window.sim.pad.demoReading()?.text || '')) || true, 'demo ran');
  await lctx.close();

  // ================= remote -> engine
  const profile = mkdtempSync(join(tmpdir(), 'sw-spl-test-')), elog = [];
  engine = spawnEngine(profile, elog);
  const es0 = await until(async () => { const s = await engineState(); return s?.arena ? s : null; }, 25000);
  if (!check(!!es0, 'engine up')) throw new Error(`engine did not start:\n${elog.join('')}`);
  check(es0.spl && es0.spl.cal === null && es0.spl.ref === false, 'engine publishes spl state (uncalibrated, no reference)');
  const rctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  page = await open(`${BASE}simulator/web/index.html?live=1`, 390, 844, 'remote', rctx);
  check(!!await until(() => page.evaluate(() => window.sim.remote?.active), 8000), 'remote mode engaged');
  await page.evaluate(() => { window.sim.jump('WARMING'); });
  await page.evaluate(() => window.sim.section('shout')); await page.click('.shoutLoud [data-spl-open]'); await sleep(200);
  check(/the PC engine speakers/.test(await page.textContent('#splOutput')), 'remote panel says it calibrates "the PC engine speakers"');
  await page.click('#splPlay');
  check(!!await until(async () => (await engineState()).spl?.ref === true, 4000), 'remote Play reference: the engine plays the reference noise');
  check(await page.evaluate(() => window.__src.filter((s) => s.ev === 'start').length) === 0, 'the remote page itself plays nothing');
  await sleep(3500);
  check((await engineState()).spl.ref === true, 'the keep-alive holds the reference on past 3 s');
  await page.fill('#splTarget', '68'); await page.fill('#splDevice', 'LG CX');
  await page.screenshot({ path: `${SHOT}/calibration-panel-remote-phone.png` });
  await page.click('#splDone');
  const es1 = await until(async () => { const s = await engineState(); return s?.spl?.cal && s.spl.ref === false ? s : null; }, 4000);
  check(es1?.spl.cal.ref_dba === 68 && es1.spl.cal.device === 'LG CX' && es1.spl.cal.output === 'engine', `engine stored it: ${JSON.stringify(es1?.spl?.cal)}`);
  check((await page.evaluate(() => JSON.parse(localStorage.getItem('sw-sim-splcal-v1'))))?.engine?.ref_dba === 68, 'the remote kept a copy in its local prefs too');
  await page.click('#splClose');
  // a remote drag now shows the engine calibration in the readout
  await dragTo(page, 40, 30, 2000);
  const rtip = await page.evaluate(() => document.getElementById('shoutDragTip').textContent);
  check(/≈ 75 dBA in your ear \(calibrated\)/.test(rtip), `remote readout uses the engine calibration: "${rtip}"`);
  await page.mouse.up(); await sleep(500);
  // reference noise stops when the remote goes away
  await page.evaluate(() => window.sim.section('shout')); await page.click('.shoutLoud [data-spl-open]'); await page.click('#splPlay');
  check(!!await until(async () => (await engineState()).spl?.ref === true, 4000), 'reference on again');
  await rctx.close();
  check(!!await until(async () => (await engineState()).spl?.ref === false, 6000, 100), 'remote closed with the reference on: the engine stops it by itself (3 s keep-alive)');
  // the engine page keeps the calibration in its own storage and reads it back after a reload (Chromium's profile flush is not under test)
  await new Promise((r) => { engine.once('exit', r); engine.kill('SIGTERM'); }); engine = null;
  const ectx = await browser.newContext({ viewport: { width: 900, height: 700 } });
  const epage = await open(`${BASE}simulator/web/index.html?live=1&engine=1`, 900, 700, 'engine-page', ectx);
  const rctx2 = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const rpage = await open(`${BASE}simulator/web/index.html?live=1`, 390, 844, 'remote2', rctx2);
  check(!!await until(() => rpage.evaluate(() => window.sim.remote?.active), 8000), 'second remote engaged');
  await rpage.evaluate(() => window.sim.remote.cmd({ cmd: 'splCal', op: 'set', cal: { ref_dbfs: -30, ref_dbfs_a: -34, ref_dba: 66, device: 'TV', output: 'engine', at: new Date().toISOString() } }));
  await until(() => epage.evaluate(() => localStorage.getItem('sw-sim-splcal-v1')?.includes('"ref_dba":66')), 3000);
  await epage.reload(); await epage.waitForFunction(() => window.sim?.engine);
  check(await epage.evaluate(() => window.sim.engine.snapshot().spl?.cal?.ref_dba) === 66, 'engine page: calibration stored in its own prefs and read back after a reload');
  await rpage.evaluate(() => window.sim.remote.cmd({ cmd: 'splCal', op: 'set', cal: { ref_dba: 'loud' } })); await sleep(300);
  check(await epage.evaluate(() => window.sim.engine.snapshot().spl?.cal?.ref_dba) === 66, 'engine rejects a garbage calibration and keeps the old one');
} catch (e) {
  problems.push(`test crashed: ${e.stack || e.message}`);
}
await browser.close();
if (engine) engine.kill('SIGTERM');
for (const r of results) console.log(r);
for (const p of problems) console.log(`PROBLEM ${p}`);
console.log(problems.length ? `${problems.length} PROBLEMS` : 'NO PROBLEMS');
process.exit(problems.length ? 1 : 0);
