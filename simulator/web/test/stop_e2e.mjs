// Headless e2e of "Stop installation" and "Force: Auto" against the PC engine (Yarden 5.12: "when I press Force off it doesn't stop the
// sounds of the installation, and it also didn't really stop the installation").
//   Phase A: the engine is this test's own headless page (?engine=1), so the test can read the audio output gate's analyser and audit
//            every connection to the audio destination; a phone-sized remote page presses the buttons.
//   - Stop during FIGHT, IDLE and SHOUT: the output (master bus analyser) is silent within 500 ms and stays silent while every
//     kind of sound is still being generated into the mixer (punch, shout chime, arena open, victory, defeat, heartbeat, synth music, wind);
//     the LED frames the bridge sends to the fake WLED go dark (and keep flowing); presence, punches, shouts, jumps, force and music
//     commands change nothing; Start resumes the normal flow (STANDBY, wind, lights, a game can be started again).
//   - the button reacts at once on the remote (optimistic) and the engine catches up (engine_state.stopped);
//   - every connection to the audio destination comes from the one gate, and the page makes exactly one realtime AudioContext;
//   - Force Auto: a forced SHOUT with nobody there ends in OFF (it never ended before), a forced FIGHT ends by its own timeouts and
//     its music stops; the buttons read "Auto" (no "off").
//   Phase B: the real engine process (simulator/live/engine.mjs): Stop survives an engine restart, the strip stays dark, Start survives one too.
// Run (own bridge on a free port, own fake WLED address; never the live 8091):
//   WLED_HOST= uv run simulator/live/bridge.py --no-ble --no-picks-commit --port N --host 127.0.0.1 --wled 127.0.0.31
//   LIVE_URL=http://127.0.0.1:N/ FAKE_WLED=127.0.0.31 PLAYWRIGHT_CORE=<playwright-core> CHROMIUM=/usr/bin/chromium node simulator/web/test/stop_e2e.mjs
import { createRequire } from 'module';
import dgram from 'dgram';
import { mkdtempSync, rmSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'fs';
import { spawn, execFileSync } from 'child_process';
import { tmpdir } from 'os';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
const require = createRequire(import.meta.url);
const PW = process.env.PLAYWRIGHT_CORE || 'playwright-core';
const { chromium } = require(PW);
const BASE = (process.env.LIVE_URL || 'http://127.0.0.1:8913/').replace(/\/?$/, '/');
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const SHOTS = process.env.STOP_SHOTS || '';
const env = { ...process.env }; delete env.DISPLAY; delete env.WAYLAND_DISPLAY;
const problems = [], results = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const check = (ok, msg) => { if (!ok) problems.push(msg); results.push(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); return ok; };
const engineState = async () => { const r = await fetch(`${BASE}live/engine`); return r.ok ? r.json() : null; };
const until = async (fn, ms = 8000, step = 50) => { const t0 = Date.now(); let v; while (Date.now() - t0 < ms) { try { v = await fn(); if (v) return v; } catch { /* retry */ } await sleep(step); } return v; };

// Fake WLED: the bridge's DNRGB frames (the real strip output), each with its arrival time.
const udp = dgram.createSocket('udp4'); const frames = [];
udp.on('message', (m) => { if (m[0] === 4 && m.length > 4) { frames.push({ t: Date.now(), max: Math.max(...m.subarray(4)) }); if (frames.length > 3000) frames.shift(); } });
await new Promise((res, rej) => { udp.once('error', rej); udp.bind(21324, process.env.FAKE_WLED || '127.0.0.31', res); });
const framesSince = (t) => frames.filter((f) => f.t >= t);
const ledMax = (t) => framesSince(t).reduce((m, f) => Math.max(m, f.max), 0);

const browser = await chromium.launch({ executablePath: process.env.CHROMIUM || undefined, headless: true, env, args: ['--ozone-platform=headless', '--autoplay-policy=no-user-gesture-required', '--mute-audio'] });
const open = async (url, tag, vp = { width: 1280, height: 860 }, init = null) => {
  const ctx = await browser.newContext({ viewport: vp });
  if (init) await ctx.addInitScript(init);
  const page = await ctx.newPage();
  page.on('console', (m) => { if (m.type() === 'error' && !/status of 409|404|Failed to load resource|the installation is stopped/.test(m.text())) problems.push(`[${tag}] console.error: ${m.text()}`); });
  page.on('pageerror', (e) => problems.push(`[${tag}] pageerror: ${e.message}`));
  await page.goto(url);
  return page;
};
// audit hook for the engine page: which nodes connect to the audio destination, and how many realtime contexts exist
const AUDIT = () => {
  window.__dest = []; window.__ctxs = 0;
  const AC = window.AudioContext;
  window.AudioContext = class extends AC { constructor(...a) { super(...a); window.__ctxs++; } };
  const c = AudioNode.prototype.connect;
  AudioNode.prototype.connect = function (t, ...a) {
    if (t instanceof AudioDestinationNode && !(this.context instanceof OfflineAudioContext)) window.__dest.push({ gate: this === this.context.swOut, zero: this.gain?.value === 0, type: this.constructor.name });
    return c.call(this, t, ...a);
  };
};
const phone = { width: 390, height: 844 };
const PAGE = `${BASE}simulator/web/index.html?live=1`;
const remotePage = async (tag) => {
  const p = await open(PAGE, tag, phone);
  await p.waitForFunction(() => window.sim?.remote?.active && window.sim.remote.state?.music, null, { timeout: 15000 });
  return p;
};
const rawPage = () => new Promise((res, rej) => {
  const ws = new WebSocket(`${BASE.replace(/^http/, 'ws')}live/ws?proto=2`);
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
const stopEngine = async (e) => { if (!e) return; const done = new Promise((r) => e.once('exit', r)); e.kill('SIGTERM'); await Promise.race([done, sleep(20000)]); };
const engineUp = () => until(async () => { const s = await engineState(); return s?.ctl && s.arena && s.stopped !== undefined ? s : null; }, 25000);

let E = null, R = null, engine = null, profile = null;
const level = () => E.evaluate(() => window.sim.sfx.outLevel());
/** Highest output level seen over `ms` (polled every 25 ms). */
const peak = async (ms) => { const t0 = Date.now(); let m = 0; while (Date.now() - t0 < ms) { m = Math.max(m, (await level()) ?? 0); await sleep(25); } return m; };
const st = () => E.evaluate(() => window.sim.state);
const cmd = (c) => R.evaluate((m) => window.sim.remote.cmd(m), c);
const SILENT = 1e-5;
try {
  // ================= Phase A: this test's own engine page
  E = await open(`${BASE}simulator/web/index.html?live=1&engine=1&picks=0`, 'engine', { width: 900, height: 700 }, AUDIT);
  await E.waitForFunction(() => window.sim?.live?.connected && window.sim.sfx.ctx?.state === 'running' && window.sim.sfx.gate, null, { timeout: 25000 });
  R = await remotePage('remote');
  check(!!(await until(async () => (await engineState())?.stopped === false, 5000)), 'fresh engine: engine_state.stopped is false');
  // labels: Force reads "Auto", nothing says "off", and the Stop button is there
  const labels = await R.evaluate(() => [...document.querySelectorAll('#forceRow .forceBtn')].map((b) => b.textContent.trim()));
  check(labels[0] === 'Auto' && !labels.some((l) => /^off$/i.test(l)), `Force buttons read "${labels.join(' / ')}" (Auto first, none says off)`);
  check(await R.evaluate(() => /Stop installation/.test(document.getElementById('stopBtn').textContent) && !document.getElementById('stopBtn').hidden), 'the panel has a visible "Stop installation" button');
  await cmd({ cmd: 'tunables', values: { fight_duration_sec: 180, fight_inactivity_timeout_sec: 60 } });
  // every kind of sound the game makes, kept coming into the mixer whenever __spamOn is set (also while stopped): "whatever the game still tries to play"
  await E.evaluate(() => {
    const { sfx, ambience: a } = window.sim; sfx.setMix('shout', { on: true, vol: 1 }); sfx.setMix('heartwarm', { on: true, vol: 1 }); sfx.setMix('heart', { on: true, vol: 1 });
    window.__spamOn = true;
    window.__spam = setInterval(() => {
      if (!window.__spamOn) return;
      sfx.punch(90, null); sfx.shout(1);
      if ((window.__n = (window.__n || 0) + 1) % 5 === 0) { sfx.lastOpen = 0; sfx.arenaOpen(); sfx.victory(); sfx.defeat(); }
      a.setup(); const t = sfx.ctx.currentTime + 0.02; for (let i = 0; i < 3; i++) a.beat(t + i * 0.2, 0.9, 0.5, i % 2 === 0);
      if (!sfx.musicPlaying) sfx.startMusic();
    }, 150);
  });
  check((await peak(600)) > 0.01, 'precondition: the sound generators make audible output before Stop');
  await E.evaluate(() => { window.__spamOn = false; window.sim.sfx.stopMusic(); });

  const toStage = async (name) => {
    await cmd({ cmd: 'sensor', on: false }); await cmd({ cmd: 'presence', force: false }); await sleep(300);
    if (name === 'FIGHT') { await cmd({ cmd: 'jump', state: 'FIGHT' }); await until(async () => (await st()) === 'FIGHT', 4000); await cmd({ cmd: 'punch', power: 90 }); }
    if (name === 'IDLE') { await cmd({ cmd: 'jump', state: 'IDLE' }); await until(async () => (await st()) === 'IDLE', 4000); }
    if (name === 'SHOUT') { await cmd({ cmd: 'jump', state: 'WARMING' }); await until(async () => (await st()) === 'WARMING', 4000); await cmd({ cmd: 'shout', ms: 1500 }); }
    await sleep(1500);
  };
  const stopScenario = async (name) => {
    await toStage(name);
    const before = await peak(500), ledBefore = ledMax(Date.now() - 600);
    // keep generating every sound while we stop: the gate has to hold them all
    await E.evaluate(() => { window.__spamOn = true; });
    await sleep(300);
    const pBefore = (await engineState()).arena.punches;
    const t0 = Date.now();
    await R.click('#stopBtn');
    const optMs = await until(async () => { const s = await R.evaluate(() => !document.getElementById('stopBanner').hidden && document.getElementById('stopBtn').hidden); return s ? Date.now() - t0 : 0; }, 1500, 10);
    check(!!optMs && optMs < 400, `${name}: the button reacts at once on the remote (banner after ${optMs} ms)`);
    let quietAt = 0;
    while (Date.now() - t0 < 2500) { const l = (await level()) ?? 0; if (l < SILENT && !quietAt) quietAt = Date.now() - t0; if (l >= SILENT) quietAt = 0; await sleep(20); if (quietAt && Date.now() - t0 > 2000) break; }
    check(quietAt > 0 && quietAt < 500, `${name}: every audio output is silent ${quietAt} ms after pressing Stop (was ${before.toFixed(3)} before)`);
    check(await until(async () => (await engineState()).stopped === true, 2000), `${name}: the engine caught up (engine_state.stopped)`);
    const holdPeak = await peak(2000);
    check(holdPeak < SILENT, `${name}: the output stays silent while the game keeps trying to play everything (peak ${holdPeak.toExponential(1)})`);
    const music = await E.evaluate(() => ({ synth: !!window.sim.sfx.music, el: !window.sim.playlist.audio.paused, playing: window.sim.playlist.playing, wind: window.sim.ambience.windTarget }));
    check(!music.el && !music.playing, `${name}: the song is paused (flags: element playing ${music.el}, playlist ${music.playing})`);
    check(ledMax(t0 + 500) === 0 && framesSince(t0 + 500).length > 15, `${name}: LED frames go dark from 500 ms on and keep flowing (${framesSince(t0 + 500).length} frames, max ${ledMax(t0 + 500)}; before ${ledBefore})`);
    check((await st()) === 'SUSPENDED', `${name}: the game sits in OFF (${await st()})`);
    // presence, punches, shouts, jumps, force and music commands change nothing
    await E.evaluate(() => { window.__spamOn = false; });
    await cmd({ cmd: 'sensor', on: true }); await cmd({ cmd: 'presence', force: true });
    for (let i = 0; i < 4; i++) { await cmd({ cmd: 'punch', power: 90 }); await sleep(100); }
    await cmd({ cmd: 'shout', ms: 800 }); await cmd({ cmd: 'jump', state: 'FIGHT' }); await cmd({ cmd: 'force', state: 'FIGHT', token: 'x' }); await cmd({ cmd: 'resume' });
    await E.evaluate(() => { window.__spamOn = true; });
    await sleep(2500);
    const es = await engineState();
    check((await st()) === 'SUSPENDED' && es.arena.punches === pBefore && !es.force && !es.music.playing, `${name}: presence, 4 punches, a shout, jump, force and music commands change nothing (state ${await st()}, punches ${es.arena.punches}/${pBefore}, force ${JSON.stringify(es.force)})`);
    check((await peak(500)) < SILENT && ledMax(t0 + 3000) === 0, `${name}: still silent and dark after those`);
    // Start
    await cmd({ cmd: 'presence', force: false }); await cmd({ cmd: 'sensor', on: false });
    await E.evaluate(() => { window.__spamOn = false; });
    const t1 = Date.now();
    await R.click('#startBtn');
    check(!!(await until(async () => (await st()) === 'IDLE' && !(await engineState()).stopped, 3000)), `${name}: Start resumes (STANDBY; ${await st()})`);
    check(!!(await until(async () => (await level()) > 0.002, 6000)) && !!(await until(() => ledMax(t1) > 10, 3000)), `${name}: after Start the wind plays again and the strip is lit (level ${(await level()).toExponential(1)}, LED max ${ledMax(t1)})`);
  };
  for (const name of ['FIGHT', 'IDLE', 'SHOUT']) await stopScenario(name);

  // after Start a game really runs again: presence -> SHOUT, a jump to FIGHT with its music and a counted punch
  await cmd({ cmd: 'jump', state: 'FIGHT' });
  check(!!(await until(async () => (await st()) === 'FIGHT', 4000)), 'after Start: a game can be started (FIGHT)');
  const pA = (await engineState()).arena.punches; await cmd({ cmd: 'punch', power: 80 });
  check(!!(await until(async () => (await engineState()).arena.punches > pA, 3000)) && (await peak(800)) > 0.01, 'after Start: a punch counts and the fight is audible');
  await cmd({ cmd: 'jump', state: 'IDLE' }); await sleep(500);
  await cmd({ cmd: 'sensor', on: true });
  check(!!(await until(async () => { const s = await st(); return s === 'WARMING' || s === 'FIGHT'; }, 8000)), `after Start: presence takes the game on (${await st()})`);
  await cmd({ cmd: 'sensor', on: false }); await cmd({ cmd: 'presence', force: false });
  await cmd({ cmd: 'jump', state: 'IDLE' }); await sleep(500);

  // the audio graph: one realtime context, everything to the speakers goes through the gate
  const audit = await E.evaluate(() => ({ ctxs: window.__ctxs, dest: window.__dest }));
  const stray = audit.dest.filter((d) => !d.gate && !d.zero);
  check(audit.ctxs === 1 && stray.length === 0 && audit.dest.some((d) => d.gate), `the audio graph: ${audit.ctxs} realtime context, ${audit.dest.length} connections to the destination, ${stray.length} not through the gate ${stray.map((d) => d.type).join(',')}`);

  // ---- Force Auto
  await cmd({ cmd: 'tunables', values: { fight_inactivity_timeout_sec: 4, cooldown_duration_sec: 6 } });
  await E.evaluate(() => { window.__spamOn = false; });
  await R.click('.forceBtn[data-force="WARMING"]');
  check(!!(await until(async () => (await st()) === 'WARMING' && (await engineState()).force?.target === 'WARMING', 5000)), 'Force SHOUT (nobody there): the engine is forced into SHOUT');
  await sleep(2500);
  check((await st()) === 'WARMING', 'forced SHOUT stays');
  await R.click('.forceBtn[data-force=""]');
  check(!!(await until(async () => !(await engineState()).force, 3000)), 'Force Auto clears the force');
  check(!!(await until(async () => (await st()) === 'SUSPENDED', 3000)), `Force Auto from SHOUT with nobody there: the stage ends in OFF at once (${await st()}); before the fix it stayed in SHOUT for good`);
  await until(() => E.evaluate(() => window.sim.ambience.windTarget > 0.001), 2000);
  const sA = await E.evaluate(() => ({ music: window.sim.sfx.musicPlaying, wind: window.sim.ambience.windTarget }));
  await sleep(1500);
  check(!sA.music && sA.wind > 0.001 && (await st()) === 'SUSPENDED', `Force Auto from SHOUT: only the state's own sound is left (no music; wind ${sA.wind})`);
  await R.click('.forceBtn[data-force="FIGHT"]');
  check(!!(await until(async () => (await st()) === 'FIGHT' && (await engineState()).force?.target === 'FIGHT', 5000)), 'Force FIGHT');
  await sleep(6000);
  check((await st()) === 'FIGHT' && await E.evaluate(() => window.sim.sfx.musicPlaying), 'forced FIGHT outlives its 4 s inactivity timeout with its music');
  await R.click('.forceBtn[data-force=""]');
  check(!!(await until(async () => { const s = await st(); return s === 'IDLE' || s === 'SUSPENDED'; }, 30000)), `Force Auto from FIGHT: the fight ends by its own timeouts and the game is back in standby (${await st()})`);
  const sB = await E.evaluate(() => ({ music: window.sim.sfx.musicPlaying, el: !window.sim.playlist.audio.paused, synth: !!window.sim.sfx.music }));
  check(!sB.music && !sB.el && !sB.synth, `Force Auto from FIGHT: no music left (${JSON.stringify(sB)})`);
  await cmd({ cmd: 'tunables', values: { fight_inactivity_timeout_sec: 12, cooldown_duration_sec: 30 } });
  await E.evaluate(() => clearInterval(window.__spam));

  // ---- screenshots of the panel at phone width (the test reads them back for the report)
  if (SHOTS) {
    mkdirSync(SHOTS, { recursive: true });
    await sleep(500);
    await R.screenshot({ path: join(SHOTS, 'panel-running.png') });
    await R.click('#stopBtn'); await sleep(1200);
    await R.screenshot({ path: join(SHOTS, 'panel-stopped.png') });
    await R.click('#startBtn'); await sleep(800);
    await R.click('.forceBtn[data-force="FIGHT"]'); await sleep(1200);
    await R.screenshot({ path: join(SHOTS, 'panel-forced.png') });
    await R.click('.forceBtn[data-force=""]'); await sleep(500);
  }
  await R.context().close(); R = null; await E.context().close(); E = null;
  await until(async () => !(await (await fetch(`${BASE}live/status`)).json()).engine.connected, 8000);

  // ================= Phase B: the real engine process: Stop survives a restart, and so does Start
  profile = mkdtempSync(join(tmpdir(), 'sw-stop-'));
  engine = startEngine(profile);
  const es0 = await engineUp();
  check(!!es0 && es0.stopped === false, `engine process up, not stopped (${es0 ? Object.keys(es0).join(',') : engine.log.join('').slice(-600)})`);
  const raw = await rawPage();
  send(raw, { cmd: 'installation', on: true });
  check(!!(await until(async () => (await engineState()).stopped === true && (await engineState()).arena.currentState === 'SUSPENDED', 4000)), 'Stop on the engine process: stopped and OFF');
  await sleep(1000);
  await stopEngine(engine);
  frames.length = 0;
  engine = startEngine(profile);
  const es1 = await engineUp();
  check(!!es1 && es1.stopped === true, `engine restart: still stopped (${es1?.stopped})`);
  await sleep(3500);
  const t2 = Date.now() - 3000;
  const es1b = await engineState();
  check(es1b.arena.currentState === 'SUSPENDED' && !es1b.music.playing && ledMax(t2) === 0 && framesSince(t2).length > 15, `engine restart: the game stays OFF, no music, the strip dark (state ${es1b.arena.currentState}, ${framesSince(t2).length} frames, max ${ledMax(t2)})`);
  const raw2 = await rawPage();
  send(raw2, { cmd: 'sensor', on: true }); send(raw2, { cmd: 'punch', power: 90 }); send(raw2, { cmd: 'jump', state: 'FIGHT' });
  await sleep(2000);
  check((await engineState()).arena.currentState === 'SUSPENDED' && (await engineState()).arena.punches === es1b.arena.punches, 'engine restart: presence, a punch and a jump still change nothing');
  send(raw2, { cmd: 'sensor', on: false }); send(raw2, { cmd: 'presence', force: false });
  const R2 = await remotePage('remote2');
  check(await until(() => R2.evaluate(() => !document.getElementById('stopBanner').hidden && /STOPPED/.test(document.getElementById('ehState').textContent)), 4000), 'a page opened after the restart shows INSTALLATION STOPPED');
  await R2.click('#startBtn');
  check(!!(await until(async () => (await engineState()).stopped === false && (await engineState()).arena.currentState === 'IDLE', 4000)), 'Start on the engine process: STANDBY');
  await R2.context().close();
  await sleep(1500); // the profile commits its localStorage (engine.mjs waits for it on stop)
  await stopEngine(engine);
  engine = startEngine(profile);
  const es2 = await engineUp();
  check(!!es2 && es2.stopped === false && (await until(async () => (await engineState()).arena.currentState === 'IDLE', 5000)), `engine restart after Start: running (stopped ${es2?.stopped})`);

  // ---- Phase B2: the live loss (Yarden 5.12 22:31): a Stop whose localStorage write Chromium has not committed (it commits late and rate-limited;
  // the live engine had been tuned for a while) must still survive the restart. Here the engine and its Chromium are killed with SIGKILL right after
  // the Stop, before any commit, so only the engine's own state file can bring it back. (Before the fix: stopped false after the restart.)
  const rawB2 = await rawPage();
  send(rawB2, { cmd: 'installation', on: true });
  check(!!(await until(async () => (await engineState()).stopped === true, 4000)), 'B2: Stop on the engine process');
  await sleep(300);
  const tree = (pid) => { let kids = []; try { kids = execFileSync('pgrep', ['-P', String(pid)]).toString().split('\n').filter(Boolean).map(Number); } catch { /* none */ } return [pid, ...kids.flatMap(tree)]; };
  const doomed = tree(engine.pid); for (const pid of doomed) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }
  await sleep(1500);
  frames.length = 0;
  engine = startEngine(profile);
  const es3 = await engineUp();
  check(!!es3 && es3.stopped === true && es3.arena.currentState === 'SUSPENDED', `B2: the Stop survives a killed engine (no localStorage commit): stopped ${es3?.stopped}, state ${es3?.arena?.currentState}`);
  send(rawB2, { cmd: 'installation', on: false });
  check(!!(await until(async () => (await engineState()).stopped === false && (await engineState()).arena.currentState === 'IDLE', 5000)), 'B2: Start again');
  await sleep(500);
  await stopEngine(engine);
  engine = startEngine(profile);
  const es4 = await engineUp();
  check(!!es4 && es4.stopped === false, `B2: the Start survives the next restart too (stopped ${es4?.stopped})`);

  // ---- Phase B3: the actual cause of the live loss (22:31): the live profile's localStorage leveldb log had a corrupt record (checksum
  // mismatch), and on every start leveldb drops that record and everything after it in the block ("dropping 3971 bytes"), then reuses the log, so
  // every write since (the Stop of 22:22 among them) was thrown away at each restart. Here a clean Stop and shutdown, then the first record of the
  // profile's log gets a wrong checksum: only the engine's state file can bring the Stop back.
  const rawB3 = await rawPage();
  send(rawB3, { cmd: 'installation', on: true });
  check(!!(await until(async () => (await engineState()).stopped === true, 4000)), 'B3: Stop on the engine process');
  await sleep(7000); await stopEngine(engine);
  const ldb = join(profile, 'Default', 'Local Storage', 'leveldb'), logs = readdirSync(ldb).filter((f) => f.endsWith('.log'));
  for (const f of logs) { const b = readFileSync(join(ldb, f)); if (b.length > 8) { b[0] ^= 0xff; writeFileSync(join(ldb, f), b); } }
  check(logs.length > 0, `B3: corrupted the checksum of the first record of ${logs.join(', ')}`);
  engine = startEngine(profile);
  const es5 = await engineUp();
  check(!!es5 && es5.stopped === true, `B3: the Stop survives a corrupt localStorage log (stopped ${es5?.stopped})`);
  send(rawB3, { cmd: 'installation', on: false });
  check(!!(await until(async () => (await engineState()).stopped === false, 5000)), 'B3: Start again');
  await sleep(500);

  // ================= Phase C: a press that cannot reach the engine is never shown as done (Yarden 5.12 22:20: the phone's socket was
  // down, the button flipped, the PC kept playing and nothing ever reached the engine). Uses the engine process of phase B.
  const stopBanner = (p) => p.evaluate(() => ({ shown: !document.getElementById('stopBanner').hidden, pending: document.getElementById('stopBanner').dataset.pending === 'true', text: document.getElementById('stopText').textContent }));
  const R3 = await remotePage('remote3');
  // C1: the socket is down while the button is pressed (no reconnect until we allow it)
  await R3.evaluate(() => { window.sim.live.connect = () => {}; window.sim.live.ws.close(); });
  check(!!(await until(() => R3.evaluate(() => !window.sim.remote.active), 4000)), 'C1: the remote page lost its connection (local mode)');
  await R3.click('#stopBtn');
  await sleep(2500);
  check((await engineState()).stopped === false, 'C1: while the socket is down the engine is (of course) not stopped');
  const b1 = await stopBanner(R3);
  check(b1.shown && b1.pending && /NOT CONFIRMED/.test(b1.text), `C1: the panel says the Stop is not confirmed instead of showing it as done (${b1.text.trim()})`);
  await R3.evaluate(() => { delete window.sim.live.connect; window.sim.live.connect(); });
  check(!!(await until(async () => (await engineState()).stopped === true, 8000)), 'C1: the connection is back: the kept Stop reaches the engine (engine_state.stopped)');
  check(!!(await until(async () => { const b = await stopBanner(R3); return b.shown && !b.pending && /INSTALLATION STOPPED/.test(b.text); }, 4000)), 'C1: the panel then reads INSTALLATION STOPPED on the PC engine');
  // C2: the socket is up but the command is lost on the way (first Start swallowed): it is re-sent
  await R3.evaluate(() => { const l = window.sim.live, o = l.send.bind(l); let n = 0; l.send = (m) => { if (m.cmd === 'installation' && n++ < 1) return true; return o(m); }; });
  await R3.click('#startBtn');
  check(!!(await until(async () => (await engineState()).stopped === false, 8000)), 'C2: a Start lost on the way is re-sent and the engine starts');
  await R3.evaluate(() => { delete window.sim.live.send; });
  // C3: the engine refuses: the panel says so
  await R3.evaluate(() => { const l = window.sim.live, o = l.send.bind(l); l.send = (m) => (m.cmd === 'installation' ? true : o(m)); });
  await R3.click('#stopBtn');
  await R3.evaluate(() => window.sim.remote.onMessage({ type: 'cmd_result', ok: false, cmd: 'installation', error: 'boom' }));
  await sleep(300);
  const b3 = await stopBanner(R3);
  check(b3.shown && /NOT DONE/.test(b3.text) && /boom/.test(b3.text), `C3: a refused Stop shows why (${b3.text.trim()})`);
  await R3.evaluate(() => { delete window.sim.live.send; });
  check((await engineState()).stopped === false, 'C3: and the engine is untouched');
  await R3.context().close();
} catch (e) { problems.push(`exception: ${e.stack || e}`); }
finally {
  console.log(results.join('\n'));
  try { await stopEngine(engine); } catch { /* gone */ }
  udp.close();
  await browser.close();
  if (profile) rmSync(profile, { recursive: true, force: true });
  if (problems.length) { console.log(`\n${problems.length} problem(s):\n${problems.join('\n')}`); process.exit(1); }
  console.log('\nall ok');
  process.exit(0);
}
