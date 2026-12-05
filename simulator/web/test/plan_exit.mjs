// Headless check that leaving the Plan tab releases everything a Plan step pinned (Yarden 5.12), against the PC engine:
//  - a step on a remote pins the engine: Controls isolated, state WARMING, sensor on;
//  - leaving the tab, "Exit plan" and a page closed mid-pin (the engine's 6 s lease) each restore the Controls switches,
//    drop the hold and send the empty arena back to SUSPENDED (its breath); re-entering Plan works as before;
//  - a local page (no engine) restores the same way.
// Run (own bridge, a free port; the engine is started by this test):
//   WLED_HOST= uv run simulator/live/bridge.py --no-ble --port N --host 127.0.0.1 --wled 127.0.0.3
//   LIVE_URL=http://127.0.0.1:N/ PLAYWRIGHT_CORE=<playwright-core> CHROMIUM=/usr/bin/chromium node simulator/web/test/plan_exit.mjs
import { createRequire } from 'module';
import dgram from 'dgram';
import { mkdtempSync, rmSync } from 'fs';
import { spawn } from 'child_process';
import { tmpdir } from 'os';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
const require = createRequire(import.meta.url);
const PW = process.env.PLAYWRIGHT_CORE || 'playwright-core';
const { chromium } = require(PW);
const BASE = (process.env.LIVE_URL || 'http://127.0.0.1:8913/').replace(/\/?$/, '/');
const PAGE = `${BASE}simulator/web/index.html?live=1`;
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const env = { ...process.env }; delete env.DISPLAY; delete env.WAYLAND_DISPLAY;
const problems = [], results = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const check = (ok, msg) => { if (!ok) problems.push(msg); results.push(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); return ok; };
const engineState = async () => { const r = await fetch(`${BASE}live/engine`); return r.ok ? r.json() : null; };
const until = async (fn, ms = 8000, step = 100) => { const t0 = Date.now(); let v; while (Date.now() - t0 < ms) { try { v = await fn(); if (v) return v; } catch { /* retry */ } await sleep(step); } return v; };
// Fake WLED: keep the bridge's last DNRGB frames (the real strip output; 180 LEDs = one packet per frame).
const udp = dgram.createSocket('udp4'); const frames = [];
udp.on('message', (m) => { if (m[0] === 4 && m.length > 4) { frames.push(m.subarray(4)); if (frames.length > 400) frames.shift(); } });
await new Promise((res, rej) => { udp.once('error', rej); udp.bind(21324, process.env.FAKE_WLED || '127.0.0.3', res); });
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM || undefined, headless: true, env, args: ['--ozone-platform=headless', '--autoplay-policy=no-user-gesture-required', '--mute-audio'] });
const open = async (url, tag) => {
  const page = await (await browser.newContext({ viewport: { width: 1280, height: 860 } })).newPage();
  page.on('console', (m) => { if (m.type() === 'error' && !/status of 409|404|Failed to load resource/.test(m.text())) problems.push(`[${tag}] console.error: ${m.text()}`); });
  page.on('pageerror', (e) => problems.push(`[${tag}] pageerror: ${e.message}`));
  await page.goto(url);
  return page;
};
const remotePage = async (tag) => {
  const p = await open(`${PAGE}&focus=music`, tag);
  await p.waitForFunction(() => window.sim?.remote?.active, null, { timeout: 10000 });
  return p;
};
let engine = null, profile = null;
try {
  profile = mkdtempSync(join(tmpdir(), 'sw-planexit-'));
  engine = spawn(process.execPath, [join(ROOT, 'simulator/live/engine.mjs'), '--url', BASE.replace(/\/$/, ''), '--mute', '--profile', profile],
    { env: { ...env, PLAYWRIGHT_CORE: PW, SW_ENGINE_PICKS: '0' }, stdio: ['ignore', 'pipe', 'pipe'] });
  const elog = []; engine.stdout.on('data', (d) => elog.push(String(d))); engine.stderr.on('data', (d) => elog.push(String(d)));
  const es0 = await until(async () => { const s = await engineState(); return s?.tracks?.length ? s : null; }, 20000);
  if (!check(!!es0, 'engine up')) throw new Error(`engine did not start:\n${elog.join('')}`);
  // the engine boots unpinned: Arena view, no Music isolation, and the empty arena's strip shows the red breath (not black)
  check(es0.music.view === 'arena' && !es0.music.isolated, `engine boots on the Arena view, not isolated (view ${es0.music.view})`);
  frames.length = 0; await sleep(6000);
  let maxR = 0, redish = 0;
  for (const f of frames) for (let i = 0; i + 2 < f.length; i += 3) { maxR = Math.max(maxR, f[i]); if (f[i] > 20 && f[i + 1] < f[i] / 3 && f[i + 2] < f[i] / 3) redish++; }
  check(frames.length > 20 && maxR > 20 && redish > 0, `fresh engine, empty arena: strip shows the red breath (${frames.length} frames, max red ${maxR}, ${redish} red pixels)`);
  const base = es0.ctl;
  check(Object.keys(base).length > 10, `engine starts with ${Object.keys(base).length} Controls switches (the pre-Plan values)`);
  const restored = async () => { const s = await engineState(); return JSON.stringify(s.ctl) === JSON.stringify(base); };
  const stateOf = async () => (await engineState()).arena?.currentState;

  const pinStep = async (p) => {
    await p.evaluate(() => window.sim.view('plan'));
    await p.evaluate(() => window.sim.plan.start('shout'));
    return until(async () => { const s = await engineState(); return JSON.stringify(s.ctl) !== JSON.stringify(base) && s.arena?.currentState === 'WARMING' ? s : null; }, 8000);
  };
  const released = async (label) => {
    check(!!(await until(restored, 10000)), `${label}: Controls switches back to the pre-Plan values`);
    check(!!(await until(async () => (await stateOf()) !== 'WARMING', 10000)), `${label}: engine no longer pinned in WARMING (state ${await stateOf()})`);
  };

  const r = await remotePage('r');
  // 1. leave the tab
  let s = await pinStep(r);
  check(!!s, `Plan step pins the engine (state ${s?.arena?.currentState}, some switches off)`);
  await r.evaluate(() => window.sim.view('arena'));
  await released('leave tab');
  const sus = await until(async () => ['SUSPENDED', 'IDLE'].includes(await stateOf()), 10000);
  check(!!sus, `leave tab: empty arena is back at its breath (${await stateOf()})`);
  // 2. re-enter works, 3. Exit plan button
  s = await pinStep(r);
  check(!!s, 're-entering Plan and starting a step pins again');
  await r.click('#planExit');
  await released('Exit plan button');
  // a re-pin after the button still works while staying on the tab
  s = await pinStep(r);
  check(!!s, 'a step after Exit plan pins again');
  // 4. page closed while pinned: the lease runs out
  // the page dies without a word (pagehide's release never arrives): only the engine's 6 s lease can release
  await r.evaluate(() => { window.sim.remote.cmd = () => {}; });
  await r.context().close();
  const t0 = Date.now();
  await released('page closed without a goodbye (lease)');
  const dt = Date.now() - t0;
  check(dt > 2000 && dt < 12000, `page closed without a goodbye: released by the lease after ${dt} ms`);
  // 5. page reload while pinned
  const r2 = await remotePage('r2');
  s = await pinStep(r2);
  check(!!s, 'pin again before reload');
  await r2.reload();
  await released('page reload');
  await r2.context().close();

  // 5b. Music view lease: a remote on the Music tab that dies silently must not leave the engine isolated
  const r3 = await remotePage('r3');
  await r3.evaluate(() => window.sim.view('music'));
  check(!!(await until(async () => (await engineState()).music.view === 'music', 4000)), 'remote Music tab -> engine on Music');
  await r3.evaluate(() => { window.sim.remote.cmd = () => {}; });
  await r3.context().close();
  const t1 = Date.now();
  check(!!(await until(async () => { const m = (await engineState()).music; return m.view === 'arena' && !m.isolated; }, 14000)), `Music tab remote gone: engine back on Arena, isolation off after ${Date.now() - t1} ms`);
  // a remote that stays keeps its view past the lease
  const r4 = await remotePage('r4');
  await r4.evaluate(() => window.sim.view('music'));
  await sleep(9000);
  check((await engineState()).music.view === 'music', 'a connected remote on the Music tab keeps the engine on Music past 9 s');
  await r4.context().close();

  // 6. local page (no engine involvement): ?live absent -> its own state machine
  engine.kill(); engine = null;
  await until(async () => !(await (await fetch(`${BASE}live/status`)).json()).engine.connected, 8000);
  const l = await open(`${BASE}simulator/web/index.html#plan`, 'local');
  await l.waitForFunction(() => window.sim?.plan);
  const before = await l.evaluate(async () => { const { allOn } = await import('./js/controls.js'); return JSON.stringify({ ...allOn(), ...JSON.parse(localStorage.getItem('sw-sim-controls-v1') || '{}') }); });
  await l.evaluate(() => window.sim.plan.start('shout'));
  await sleep(500);
  check(await l.evaluate(() => Object.values(JSON.parse(localStorage.getItem('sw-sim-controls-v1') || '{}')).some((v) => v === false)), 'local: step isolates the Controls');
  await l.evaluate(() => window.sim.view('arena'));
  await sleep(600);
  const after = await l.evaluate(async () => { const { allOn } = await import('./js/controls.js'); return JSON.stringify({ ...allOn(), ...JSON.parse(localStorage.getItem('sw-sim-controls-v1') || '{}') }); });
  check(after === before, 'local: leaving Plan restores the Controls');
  check(await l.evaluate(() => window.sim.plan.active === null), 'local: no step is active after leaving');
} catch (e) { problems.push(`exception: ${e.stack || e}`); }
finally {
  console.log(results.join('\n'));
  try { engine?.kill(); } catch { /* gone */ }
  udp.close();
  await browser.close();
  if (profile) rmSync(profile, { recursive: true, force: true });
  if (problems.length) { console.log(`\n${problems.length} problem(s):\n${problems.join('\n')}`); process.exit(1); }
  console.log('\nall ok');
}
