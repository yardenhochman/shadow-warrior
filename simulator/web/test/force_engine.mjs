// Headless check of Force mode and the stale-page protection against the PC engine (Yarden 5.12; replaces plan_exit.mjs,
// whose Plan tab is gone):
//  - a fresh engine is neither forced nor in Music only, and its empty-arena strip shows the standby breath (green since 6.12, not black);
//  - opening the Music section on a remote does not put the engine in Music only (5.12: it muted the game by itself);
//  - Force FIGHT from a remote: the engine stays in FIGHT past its time-up and the inactivity timeout, punches still count,
//    the Controls switches never change; a second remote shows the banner and its "Stop forcing" ends it for good
//    (the first remote stops renewing);
//  - Force COOLDOWN from a remote that dies silently: the engine's 6 s lease ends it and the game runs on;
//  - closing the Music section while a song plays from it stops the jukebox on the engine;
//  - a page of another protocol version (an old Plan page) gets its commands refused with "reload", the engine's switches
//    stay; removed commands (hold, planpin, view) change nothing;
//  - a deliberate solo (only the Shout meter on) stays when the last remote leaves and across an engine restart with the
//    same profile (no heuristic "leftover Plan isolation" repair: old Plan pages are refused by protocol);
//  - a local page (no engine): Force from the panel and Stop forcing.
// Run (own bridge, a free port; the engine is started by this test):
//   WLED_HOST= uv run simulator/live/bridge.py --no-ble --port N --host 127.0.0.1 --wled 127.0.0.3
//   LIVE_URL=http://127.0.0.1:N/ PLAYWRIGHT_CORE=<playwright-core> CHROMIUM=/usr/bin/chromium node simulator/web/test/force_engine.mjs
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
  const p = await open(PAGE, tag);
  await p.waitForFunction(() => window.sim?.remote?.active && window.sim.remote.state?.music, null, { timeout: 15000 });
  return p;
};
/** A raw websocket page (a stale page of another version: proto null; or the current one). Resolves with {ws, results}. */
const rawPage = (proto) => new Promise((res, rej) => {
  const ws = new WebSocket(`${BASE.replace(/^http/, 'ws')}live/ws${proto != null ? `?proto=${proto}` : ''}`);
  const out = { ws, results: [] };
  ws.onmessage = (e) => { if (typeof e.data !== 'string') return; try { const m = JSON.parse(e.data); if (m.type === 'cmd_result') out.results.push(m); } catch { /* frame */ } };
  ws.onopen = () => res(out); ws.onerror = (e) => rej(new Error(`ws error ${e.message || ''}`));
});
const send = (p, m) => p.ws.send(JSON.stringify({ type: 'cmd', ...m }));
const startEngine = (profile) => {
  const e = spawn(process.execPath, [join(ROOT, 'simulator/live/engine.mjs'), '--url', BASE.replace(/\/$/, ''), '--mute', '--profile', profile],
    { env: { ...env, PLAYWRIGHT_CORE: PW, SW_ENGINE_PICKS: '0' }, stdio: ['ignore', 'pipe', 'pipe'] });
  e.log = []; e.stdout.on('data', (d) => e.log.push(String(d))); e.stderr.on('data', (d) => e.log.push(String(d)));
  return e;
};
const stopEngine = async (e) => { if (!e) return; const done = new Promise((r) => e.once('exit', r)); e.kill('SIGTERM'); await Promise.race([done, sleep(15000)]); };
const engineUp = () => until(async () => { const s = await engineState(); return s?.tracks?.length && s.ctl ? s : null; }, 25000);
const ITEM_IDS = await (async () => { const p = await open(`${BASE}simulator/web/index.html`, 'ids'); await p.waitForFunction(() => window.sim); const ids = await p.evaluate(async () => (await import('./js/controls.js')).ITEM_IDS); await p.context().close(); return ids; })();
const only = (ids) => Object.fromEntries(ITEM_IDS.map((id) => [id, ids.includes(id)]));
const offCount = (ctl) => Object.values(ctl).filter((v) => !v).length;

let engine = null, profile = null;
try {
  profile = mkdtempSync(join(tmpdir(), 'sw-force-'));
  engine = startEngine(profile);
  const es0 = await engineUp();
  if (!check(!!es0, 'engine up')) throw new Error(`engine did not start:\n${engine.log.join('')}`);
  check(!es0.force && !es0.music.isolated && !es0.music.musicOnly, `fresh engine: not forced, not Music only (force ${JSON.stringify(es0.force)}, isolated ${es0.music.isolated})`);
  frames.length = 0; await sleep(6000);
  // the standby breath is Yarden's lab one since 6.12: hue 138, green with a little blue, no red
  let maxG = 0, greenish = 0;
  for (const f of frames) for (let i = 0; i + 2 < f.length; i += 3) { maxG = Math.max(maxG, f[i + 1]); if (f[i + 1] > 20 && f[i] < f[i + 1] / 3 && f[i + 2] < f[i + 1] * 0.6) greenish++; }
  check(frames.length > 20 && maxG > 20 && greenish > 0, `fresh engine, empty arena: strip shows the green breath (${frames.length} frames, max green ${maxG}, ${greenish} green pixels)`);
  const base = es0.ctl;
  const ctlSame = async () => JSON.stringify((await engineState()).ctl) === JSON.stringify(base);
  const stateOf = async () => (await engineState()).arena?.currentState;

  // ---- Music section: opening it never isolates
  const r = await remotePage('r');
  await r.evaluate(() => { const d = document.getElementById('sec-music'); d.open = true; d.dispatchEvent(new Event('toggle')); });
  await sleep(1500);
  const mu = (await engineState()).music;
  check(!mu.isolated && !mu.musicOnly, `a remote opening the Music section does not put the engine in Music only (isolated ${mu.isolated})`);

  // ---- Force FIGHT from a remote: past time-up and inactivity
  await r.evaluate(() => window.sim.remote.cmd({ cmd: 'tunables', values: { fight_duration_sec: 20, fight_inactivity_timeout_sec: 8 } }));
  await r.click('.forceBtn[data-force="FIGHT"]');
  check(!!(await until(async () => { const s = await engineState(); return s.force?.target === 'FIGHT' && s.arena?.currentState === 'FIGHT'; }, 6000)), 'Force FIGHT from a remote: the engine is forced and in FIGHT');
  check(!!(await until(() => r.evaluate(() => !document.getElementById('forceBanner').hidden && document.querySelector('.forceBtn[data-force="FIGHT"]').getAttribute('aria-pressed') === 'true'), 3000)), 'the remote shows the force banner and the pressed FIGHT button');
  await sleep(26000);
  check((await stateOf()) === 'FIGHT', `forced FIGHT outlives a 20 s fight and an 8 s inactivity timeout (${await stateOf()})`);
  const p0 = (await engineState()).arena.punches;
  await r.click('#actionBar .btn.punch[data-power="90"]');
  check(!!(await until(async () => (await engineState()).arena.punches > p0, 3000)), 'a punch still counts in the forced FIGHT');
  check(await ctlSame(), 'forcing changed no Controls switch');
  // a second remote sees it and stops it
  const r2 = await remotePage('r2');
  check(!!(await until(() => r2.evaluate(() => !document.getElementById('forceBanner').hidden && /another page/.test(document.getElementById('forceText').textContent)), 4000)), 'a second remote shows the banner (set by another page)');
  await r2.click('#forceExit');
  check(!!(await until(async () => !(await engineState()).force, 4000)), 'Stop forcing on the second remote ends the force');
  await sleep(5000);
  check(!(await engineState()).force, 'the first remote does not renew a force another page stopped');
  check(!!(await until(async () => (await stateOf()) !== 'FIGHT', 12000)), `the game runs on after the force (${await stateOf()})`);
  await r.evaluate(() => window.sim.remote.cmd({ cmd: 'tunables', values: { fight_duration_sec: 180, fight_inactivity_timeout_sec: 12 } }));
  await r2.context().close();

  // ---- Force COOLDOWN, then the page dies silently: the lease ends it
  await r.click('.forceBtn[data-force="COOLDOWN"]');
  check(!!(await until(async () => (await engineState()).force?.target === 'COOLDOWN' && (await stateOf()) === 'COOLDOWN', 8000)), 'Force COOLDOWN from a remote');
  await r.evaluate(() => { window.sim.remote.cmd = () => {}; });
  await r.context().close();
  const t0 = Date.now();
  check(!!(await until(async () => !(await engineState()).force, 12000)), `page gone: the lease ends the force after ${Date.now() - t0} ms`);
  const dt = Date.now() - t0;
  check(dt > 2000 && dt < 10000, `released by the 6 s lease (${dt} ms)`);
  check(!!(await until(async () => (await stateOf()) !== 'COOLDOWN', 40000)), `the cooldown then ends on its own (${await stateOf()})`);
  check(await ctlSame(), 'after both forces the Controls switches are as before');

  // ---- closing the Music section stops a jukebox song
  const r3 = await remotePage('r3');
  await r3.evaluate(() => { const d = document.getElementById('sec-music'); d.open = true; });
  await r3.waitForFunction(() => document.querySelectorAll('#songList .songBtn').length > 5, null, { timeout: 15000 });
  await r3.click('#songList .songBtn >> nth=2');
  check(!!(await until(async () => (await engineState()).music.jukebox, 6000)), 'a song from the Music section plays on the engine (jukebox)');
  await r3.evaluate(() => { document.getElementById('sec-music').open = false; });
  check(!!(await until(async () => !(await engineState()).music.jukebox, 6000)), 'closing the Music section stops the jukebox: the game has its music back');
  await r3.context().close();

  // ---- stale pages
  const old = await rawPage(null);
  send(old, { cmd: 'controls', state: only(['light.background', 'light.meter', 'light.shout']) });
  send(old, { cmd: 'hold', state: 'WARMING' });
  await until(async () => old.results.length >= 2, 3000);
  check(old.results.length >= 2 && old.results.every((m) => !m.ok && m.reload), `an old page's commands are refused with "reload" (${JSON.stringify(old.results[0])})`);
  await sleep(500);
  check(await ctlSame(), 'the old page changed no switch');
  const cur = await rawPage(2);
  for (const c of [{ cmd: 'hold', state: 'FIGHT' }, { cmd: 'planpin', on: true }, { cmd: 'view', view: 'music' }]) send(cur, c);
  await sleep(1000);
  const es1 = await engineState();
  check(!es1.force && !es1.music.isolated && es1.arena.currentState !== 'FIGHT', 'removed commands (hold, planpin, view) change nothing');
  send(cur, { cmd: 'force', state: 'NOPE' });
  check(!!(await until(async () => cur.results.some((m) => m.cmd === 'force' && !m.ok), 3000)), `a bad force is answered to the page that sent it (${JSON.stringify(cur.results.find((m) => m.cmd === 'force'))})`);
  old.ws.close();

  // ---- a deliberate solo (only the Shout meter on) stays: when the last remote leaves and across an engine restart
  // (verifier 5.12: a heuristic "leftover Plan isolation" repair undid it; old Plan pages are refused by protocol instead)
  const solo = only(['light.background', 'light.meter', 'light.shout', 'sound.shout']);
  const sameCtl = (c, want) => !!c && Object.keys(want).every((k) => c[k] === want[k]);
  const isSolo = async () => sameCtl((await engineState()).ctl, { ...base, ...solo });
  const r4 = await remotePage('r4');
  send(cur, { cmd: 'controls', state: solo });
  check(!!(await until(isSolo, 3000)), 'a Shout meter solo reaches the engine');
  await r4.context().close(); cur.ws.close();
  await until(async () => (await (await fetch(`${BASE}live/status`)).json()).engine.remotes === 0, 5000);
  await sleep(3000);
  check(await isSolo(), 'the last remote left: the solo stays');
  await sleep(5000); // the engine profile commits its localStorage
  await stopEngine(engine);
  engine = startEngine(profile);
  const es2 = await engineUp();
  check(!!es2 && sameCtl(es2.ctl, { ...base, ...solo }), `engine restart: the solo is kept (${es2 ? Object.keys({ ...base, ...solo }).filter((k) => es2.ctl[k] !== { ...base, ...solo }[k]).join(', ') || 'same' : '?'} differ)`);
  const cur2 = await rawPage(2);
  send(cur2, { cmd: 'controls', state: base });
  check(!!(await until(async () => sameCtl((await engineState()).ctl, base), 3000)), 'the switches back on from a page');
  cur2.ws.close();
  check(!!es2 && !es2.force && !es2.music.musicOnly, 'engine restart: not forced, Music only still off');

  // ---- local page (no engine)
  await stopEngine(engine); engine = null;
  await until(async () => !(await (await fetch(`${BASE}live/status`)).json()).engine.connected, 8000);
  const l = await open(`${BASE}simulator/web/index.html`, 'local');
  await l.waitForFunction(() => window.sim?.force && window.sim.state);
  await l.click('.forceBtn[data-force="WARMING"]');
  await sleep(300);
  check(await l.evaluate(() => window.sim.state === 'WARMING' && window.sim.force.status?.target === 'WARMING' && !document.getElementById('forceBanner').hidden), 'local: Force SHOUT from the panel');
  await l.evaluate(() => window.sim.jump('FIGHT')); await sleep(300);
  check(await l.evaluate(() => window.sim.state === 'WARMING'), 'local: a jump elsewhere is refused while forced');
  await l.click('#forceExit'); await sleep(300);
  check(await l.evaluate(() => !window.sim.force.status && document.getElementById('forceBanner').hidden), 'local: Stop forcing');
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
