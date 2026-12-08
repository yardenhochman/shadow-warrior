// Headless e2e: an open game page and an open lab page reconnect by themselves after the bridge process restarts (8.12: tabs
// open across a bridge restart stayed at `remotes: 0` for 40+ minutes, the Start button in a stale tab did nothing).
// The test starts its own scratch bridge (own port, own state dir, --no-picks-commit, no WLED), a fake engine (raw WebSocket,
// ?role=engine), a game page (remote) and, afterwards, a lab page (one headless browser at a time), kills the bridge process
// and starts a new one on the same port:
//   - the page's connection indicator reads disconnected while the bridge is down, connected again within 12 s of its return;
//   - /live/status shows the remote / lab again; the fake engine, once back, receives a command pressed in the page after the restart.
//   - a page callback that throws on disconnect (injected) does not end the retries.
// Run:  PLAYWRIGHT_CORE=<playwright-core> CHROMIUM=/usr/bin/chromium [SW_ROOT=<checkout to serve>] [SW_PORT=8977] node simulator/web/test/reconnect_e2e.mjs
// A bug this still misses: a page whose socket stays half-open (the bridge host vanishes without a TCP reset): no close event, so no retry.
import { createRequire } from 'module';
import { spawn } from 'child_process';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_CORE || 'playwright-core');
const ROOT = process.env.SW_ROOT || join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const PORT = Number(process.env.SW_PORT || 8977);
if ([8091, 19400].includes(PORT)) throw new Error('that port is the live rig\'s');
const BASE = `http://127.0.0.1:${PORT}/`;
const env = { ...process.env, WLED_HOST: '' }; delete env.DISPLAY; delete env.WAYLAND_DISPLAY;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms, step = 100) => { const t0 = Date.now(); let v; while (Date.now() - t0 < ms) { try { v = await fn(); if (v) return v; } catch { /* retry */ } await sleep(step); } return v; };
const problems = [];
const check = (ok, msg) => { if (!ok) problems.push(msg); console.log(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); return ok; };
const status = async () => { const s = await (await fetch(`${BASE}live/status`)).json(); s.remotes = s.engine?.remotes; return s; }; // engine.remotes = every page but the engine
const state = mkdtempSync(join(tmpdir(), 'sw-reconnect-'));
let bridge = null;
const startBridge = async () => {
  bridge = spawn('uv', ['run', '-q', join(ROOT, 'simulator/live/bridge.py'), '--no-ble', '--no-picks-commit', '--port', String(PORT), '--host', '127.0.0.1', '--state-dir', state], { env, cwd: ROOT, stdio: 'ignore', detached: true });
  if (!await until(async () => (await fetch(`${BASE}live/status`)).ok, 40000, 200)) throw new Error('scratch bridge did not start');
};
// `uv run` starts python as a child: kill the whole process group this test started, or the old bridge keeps the port
const killGroup = (b) => { try { process.kill(-b.pid, 'SIGKILL'); } catch { /* gone */ } };
const killBridge = async () => { const b = bridge; killGroup(b); await new Promise((r) => { b.once('exit', r); setTimeout(r, 4000); }); bridge = null; };

// fake engine: a raw socket that reconnects like the real one and records every command it receives
const cmds = []; let engWs = null, engStop = false;
const engConnect = () => {
  if (engStop) return;
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}/live/ws?proto=2&role=engine`); engWs = ws;
  ws.onopen = () => ws.send(JSON.stringify({ type: 'engine_state', full: true, arena: { currentState: 'IDLE', timeInStateSec: 0 }, stopped: false, lab: false }));
  ws.onmessage = (e) => { if (typeof e.data === 'string') { try { const m = JSON.parse(e.data); if (m.type === 'cmd') cmds.push(m); } catch { /* ignore */ } } };
  ws.onclose = () => setTimeout(engConnect, 500);
  ws.onerror = () => {};
};

let browser;
const cleanup = async () => { engStop = true; try { engWs?.close(); } catch { /* gone */ } try { await browser?.close(); } catch { /* gone */ } if (bridge) killGroup(bridge); rmSync(state, { recursive: true, force: true }); };
try {
  await startBridge(); engConnect();
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM || undefined, headless: true, env, args: ['--ozone-platform=headless', '--mute-audio'] });
  const open = async (url, tag) => {
    const page = await (await browser.newContext({ viewport: { width: 1100, height: 800 } })).newPage();
    page.on('pageerror', (e) => problems.push(`[${tag}] pageerror: ${e.message}`));
    await page.goto(url); return page;
  };

  // ---- game page (remote)
  const game = await open(`${BASE}?live=1`, 'game');
  const gameText = () => game.evaluate(() => document.querySelector('#wledStatus')?.textContent || '');
  check(!!await until(() => game.evaluate(() => window.sim?.remote?.active), 20000), 'game page is a remote of the engine before the restart');
  { const s = await status(); check(s.remotes === 1, `bridge counts 1 remote (status: ${JSON.stringify(s).slice(0, 300)})`); }
  await killBridge();
  check(!!await until(async () => /not connected/.test(await gameText()), 8000), 'game page shows "disconnected" while the bridge is down');
  await game.evaluate(() => window.sim.setStopped(false)); // the Start button's code path while the socket is down
  await sleep(3000); // still down: the page keeps retrying, the press must not have vanished
  const t0 = Date.now(); cmds.length = 0;
  await startBridge();
  const back = await until(async () => (await status()).remotes === 1, 12000, 150);
  check(!!back, `game page reconnected by itself (remotes back to 1 after ${Date.now() - t0} ms)`);
  check(!!await until(async () => !/not connected/.test(await gameText()), 3000), 'game page shows connected again');
  check(!!await until(() => game.evaluate(() => window.sim.remote.active), 8000), 'game page controls the engine again (remote mode re-engaged)');
  await game.evaluate(() => window.sim.remote.cmd({ cmd: 'reconnect_probe' }));
  check(!!await until(() => cmds.some((c) => c.cmd === 'reconnect_probe'), 4000), 'a command sent from the page after the restart reaches the engine through the bridge');
  check(!!await until(() => cmds.some((c) => c.cmd === 'installation'), 4000), 'the Start pressed while the bridge was down was re-sent after the reconnect');
  await game.context().close();

  // ---- lab page
  const lab = await open(`${BASE}simulator/web/lab/index.html#rise`, 'lab');
  const conn = () => lab.evaluate(() => document.querySelector('#conn').textContent);
  check(!!await until(async () => (await conn()).includes('✓'), 20000), 'lab page connected before the restart');
  check((await status()).remotes === 1, 'bridge counts the lab page');
  await killBridge();
  check(!!await until(async () => (await conn()).includes('✗'), 8000), 'lab page shows "disconnected" while the bridge is down');
  const t1 = Date.now();
  await startBridge();
  check(!!await until(async () => (await conn()).includes('✓'), 12000, 150), `lab page reconnected by itself (${Date.now() - t1} ms after the bridge answered)`);
  check(!!await until(async () => (await status()).remotes === 1, 3000), 'bridge counts the lab page again');
  await lab.evaluate(() => window.lab.take());
  check(!!await until(() => lab.evaluate(() => window.lab.held), 4000), 'a take pressed in the lab page after the restart reaches the bridge (the lab holds the strip)');

  // the same with a lab disconnect handler that throws (injected into the take button's text setter, which setHeld(false) writes)
  await lab.evaluate(() => { Object.defineProperty(document.getElementById('take'), 'textContent', { set() { throw new Error('injected: lab setHeld failed'); }, get() { return ''; }, configurable: true }); });
  lab.removeAllListeners('pageerror');
  await killBridge(); await sleep(2500);
  const t3 = Date.now(); await startBridge();
  check(!!await until(async () => (await conn()).includes('✓'), 12000, 150), `lab page whose disconnect handler throws reconnected by itself (${Date.now() - t3} ms)`);
  await lab.context().close(); // only the page under test may count as a remote below
  // ---- a page callback that throws while the link goes down (a status renderer, remote mode falling back to local) must not end the retries
  const bad = await open(`${BASE}?live=1`, 'game-throwing');
  check(!!await until(() => bad.evaluate(() => window.sim?.remote?.active), 20000), 'second game page is a remote');
  await bad.evaluate(() => { const r = window.sim.remote, o = r.onStatus.bind(r); r.onStatus = (st) => { if (!window.sim.remote.live.connected) throw new Error('injected: status renderer failed while disconnected'); return o(st); }; });
  bad.removeAllListeners('pageerror'); // the injected error is the point of this phase
  await killBridge(); await sleep(2500);
  const t2 = Date.now(); await startBridge();
  check(!!await until(async () => (await status()).remotes === 1, 12000, 150), `game page whose disconnect handler throws reconnected by itself (${Date.now() - t2} ms)`);
} catch (e) { problems.push(`test error: ${e.stack || e}`); console.log(`FAIL ${e.message}`); }
finally { await cleanup(); }
console.log(problems.length ? `FAILED (${problems.length})\n${problems.join('\n')}` : 'ALL OK');
process.exit(problems.length ? 1 : 0);
