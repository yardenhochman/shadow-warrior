// Headless check of the PC engine and remote mode (card 930) against a test bridge:
// - without an engine the old ownership holds: the newest page drives the strip, a click claims it;
// - with the engine (simulator/live/engine.mjs, muted) two remote pages engage remote mode, play no
//   audio and never take the strip (not even on a click);
// - a remote's play, seek, next, pause, Controls toggle and tunable reach the engine; both remotes
//   show the same state; the remotes draw the engine's strip frames;
// - the frames the bridge sends to WLED (counted as UDP packets at a fake WLED) keep the engine's
//   rate while remotes hide, close and connect;
// - when the engine stops, the remotes fall back to local mode and the newest page drives the strip.
// Run (fake WLED on 127.0.0.3, your own port, the engine is started by this test):
//   WLED_HOST= uv run simulator/live/bridge.py --no-ble --port 8767 --host 127.0.0.1 --wled 127.0.0.3
//   LIVE_URL=http://127.0.0.1:8767/ PLAYWRIGHT_CORE=<playwright-core> CHROMIUM=/usr/bin/chromium node simulator/web/test/engine_remote.mjs
// Env: FAKE_WLED (default 127.0.0.3; must be the bridge's --wled), SHOTS (screenshot dir). Exits 1 on any problem.
import { createRequire } from 'module';
import { mkdirSync, mkdtempSync, rmSync } from 'fs';
import { spawn } from 'child_process';
import { tmpdir } from 'os';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import dgram from 'dgram';
const require = createRequire(import.meta.url);
const PW = process.env.PLAYWRIGHT_CORE || 'playwright-core';
const { chromium } = require(PW);

const BASE = (process.env.LIVE_URL || 'http://127.0.0.1:8767/').replace(/\/?$/, '/');
const PAGE = `${BASE}simulator/web/index.html?live=1`;
const OUT = process.env.SHOTS || 'sim-shots'; mkdirSync(OUT, { recursive: true });
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const env = { ...process.env }; delete env.DISPLAY; delete env.WAYLAND_DISPLAY;
const problems = [], results = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const check = (ok, msg) => { if (!ok) problems.push(msg); results.push(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); return ok; };
const status = async () => (await fetch(`${BASE}live/status`)).json();
const engineState = async () => { const r = await fetch(`${BASE}live/engine`); return r.ok ? r.json() : null; };
const until = async (fn, ms = 8000, step = 100) => { const t0 = Date.now(); let v; while (Date.now() - t0 < ms) { try { v = await fn(); if (v) return v; } catch { /* retry */ } await sleep(step); } return v; };

// Fake WLED: count the bridge's DNRGB packets (180 LEDs = one packet per frame).
const udp = dgram.createSocket('udp4');
let packets = 0; udp.on('message', () => { packets++; });
await new Promise((res, rej) => { udp.once('error', rej); udp.bind(21324, process.env.FAKE_WLED || '127.0.0.3', res); });
/** WLED frames per second over `ms`, while `during()` runs. */
const wledFps = async (ms, during) => { const p0 = packets, t0 = Date.now(); await Promise.all([sleep(ms), during?.()]); return (packets - p0) / ((Date.now() - t0) / 1000); };

const browser = await chromium.launch({ executablePath: process.env.CHROMIUM || undefined, headless: true, env, args: ['--ozone-platform=headless', '--autoplay-policy=no-user-gesture-required', '--mute-audio'] });
const open = async (url, w = 1280, h = 860, tag = 'page') => {
  const page = await (await browser.newContext({ viewport: { width: w, height: h } })).newPage();
  // A 409 is GET /live/threshold under --no-ble (the Plan tab asks for the bag threshold): expected here.
  page.on('console', (m) => { if (m.type() === 'error' && !/status of 409/.test(m.text())) problems.push(`[${tag}] console.error: ${m.text()}`); });
  page.on('pageerror', (e) => problems.push(`[${tag}] pageerror: ${e.message}`));
  await page.goto(url);
  await page.waitForFunction(() => window.sim?.live?.connected && window.sim.live.status, null, { timeout: 10000 });
  return page;
};
const owner = (p) => p.evaluate(() => window.sim.live.status?.owner);
let engine = null, profile = null;

try {
  check(!(await status()).engine.connected, 'no engine connected at the start (stop any engine on this bridge first)');

  // ---- 1. no engine: the old ownership
  const a = await open(PAGE, 1280, 860, 'a');
  const b = await open(PAGE, 1280, 860, 'b');
  await sleep(600);
  check(await owner(b) === true && await owner(a) === false, 'no engine: the newest page drives the strip');
  check(await a.evaluate(() => !window.sim.remote.active && document.getElementById('remoteTag').hidden), 'no engine: no remote mode, no remote tag');
  const fpsA = await wledFps(2000);
  check(fpsA >= 25, `no engine: frames to WLED ${fpsA.toFixed(1)}/s from the newest page`);
  await a.mouse.click(5, 5);
  check(await until(async () => (await owner(a)) === true && (await owner(b)) === false, 3000), 'no engine: a click on the older page takes the strip');
  await a.context().close(); await b.context().close();

  // ---- 2. engine + two remotes
  profile = mkdtempSync(join(tmpdir(), 'sw-engine-test-'));
  engine = spawn(process.execPath, [join(ROOT, 'simulator/live/engine.mjs'), '--url', BASE.replace(/\/$/, ''), '--mute', '--profile', profile],
    { env: { ...env, PLAYWRIGHT_CORE: PW }, stdio: ['ignore', 'pipe', 'pipe'] });
  const elog = []; engine.stdout.on('data', (d) => elog.push(String(d))); engine.stderr.on('data', (d) => elog.push(String(d)));
  const es0 = await until(async () => { const s = await engineState(); return s?.tracks?.length ? s : null; }, 20000);
  if (!check(!!es0, `engine up with ${es0?.tracks?.length} tracks, view ${es0?.music?.view}`)) throw new Error(`engine did not start:\n${elog.join('')}`);
  check(es0.music.view === 'music' && !es0.music.playing, 'engine starts on the Music view with nothing playing');
  check((await status()).engine.owns_strip, 'the engine owns the strip');

  const r1 = await open(`${PAGE}&focus=music`, 1280, 860, 'r1');
  const r2 = await open(`${PAGE}&focus=music`, 390, 844, 'r2');
  for (const [p, n] of [[r1, 'r1'], [r2, 'r2']]) {
    check(await until(() => p.evaluate(() => window.sim.remote?.active), 5000), `${n}: remote mode engaged`);
    check(await p.evaluate(() => document.getElementById('remoteTag').textContent) === 'Remote: PC engine', `${n}: tag says Remote: PC engine`);
  }
  await r1.mouse.click(5, 5); await r2.mouse.click(5, 5); await r1.keyboard.press('Shift');
  await sleep(500);
  const st1 = await status();
  check(st1.engine.owns_strip && await owner(r1) === false && await owner(r2) === false, 'a click or key on a remote does not move the strip off the engine');

  // play track 3 from r1's song list
  await r1.click('#songList .songBtn[data-idx="2"]');
  const playing = await until(async () => { const s = await engineState(); return s.music.idx === 2 && s.music.playing && !s.music.paused && s.music.t > 0.5 ? s : null; }, 8000);
  check(!!playing, `r1 play track 3 -> engine plays ${playing?.music?.file} (t ${playing?.music?.t?.toFixed(1)})`);
  // seek on r1's seek bar
  await r1.evaluate(() => { const s = document.getElementById('musicSeek'); s.value = '60'; s.dispatchEvent(new Event('input')); s.dispatchEvent(new Event('change')); });
  const sought = await until(async () => { const s = await engineState(); return s.music.t >= 59.5 && s.music.t < 64 ? s : null; }, 4000);
  check(!!sought, `r1 seek 60 s -> engine at ${sought?.music?.t?.toFixed(1)} s`);
  // next on r2 (phone size)
  await r2.click('#musicView button[aria-label="Next song"]');
  const nexted = await until(async () => { const s = await engineState(); return s.music.idx === 3 && s.music.playing ? s : null; }, 4000);
  check(!!nexted, `r2 next -> engine on track ${nexted?.music?.idx + 1} ${nexted?.music?.file}`);
  // both remotes show the same song and play state
  await sleep(700);
  const view = (p) => p.evaluate(() => ({ idx: window.sim.playlist.idx, title: document.querySelector('#musicView .deckTitle').textContent, play: document.getElementById('musicPlay').getAttribute('aria-label'), t: window.sim.remote.clock().t }));
  const v1 = await view(r1), v2 = await view(r2);
  check(v1.idx === 3 && v1.title === v2.title && v1.play === 'Pause' && v2.play === 'Pause' && Math.abs(v1.t - v2.t) < 1, `both remotes show "${v1.title}" / "${v2.title}", ${v1.play}/${v2.play}, t ${v1.t.toFixed(1)}/${v2.t.toFixed(1)}`);
  // remotes make no sound and draw the engine's frames
  const quiet = await r1.evaluate(() => ({ paused: window.sim.playlist.audio.paused, ctx: window.sim.sfx.ctx?.state ?? 'none', frames: window.sim.remote.frames, lit: window.sim.rig.cols.reduce((n, c) => n + c.filter((x) => x > 0.05).length, 0) }));
  check(quiet.paused && quiet.ctx !== 'running', `r1 plays no audio (audio paused, AudioContext ${quiet.ctx})`);
  check(quiet.frames > 20, `r1 received ${quiet.frames} engine frames (${quiet.lit} lit channels)`);
  await r2.screenshot({ path: `${OUT}/remote-phone-playing.png` });
  // strip layout: the engine's (default one column over the whole strip); a remote shows that one column on every
  // column; a remote's change goes to the engine, which writes the strip
  check((await engineState()).strip?.layout === 'one', `engine strip layout defaults to one column (${(await engineState()).strip?.layout})`);
  const same = () => r1.evaluate(() => { const c = window.sim.rig.cols; return c.length === 4 && window.sim.rig.n === 180 && c.every((x) => x.every((v, i) => v === c[0][i])); });
  check(await until(same, 2000), 'r1 shows the one-column strip frame on every column (180 LEDs each)');
  await r2.evaluate(() => window.sim.view('arena'));
  await r2.selectOption('#liveLayout', 'four');
  check(await until(async () => (await engineState()).strip.layout === 'four', 3000), 'r2 Strip layout 4 columns -> engine');
  check(await until(() => r1.evaluate(() => document.getElementById('liveLayout').value === 'four' && window.sim.rig.n === 45), 3000), 'r1 follows: 4 columns of 45 LEDs');
  await r2.selectOption('#liveLayout', 'one');
  check(await until(async () => (await engineState()).strip.layout === 'one', 3000), 'r2 Strip layout one column -> engine');
  await r2.evaluate(() => window.sim.view('music'));
  // pause from r1's mini player / deck button
  await r1.click('#musicPlay');
  const paused = await until(async () => { const s = await engineState(); return s.music.paused ? s : null; }, 3000);
  check(!!paused, 'r1 pause -> engine paused');
  // Controls toggle and a tunable from r2
  await r2.evaluate(() => window.sim.view('controls'));
  await r2.evaluate(() => { const cb = document.querySelector('.ctlItem[data-id="light.drums"] input[type=checkbox]'); cb.click(); });
  check(await until(async () => (await engineState()).ctl['light.drums'] === false, 3000), 'r2 Controls: light.drums off -> engine');
  await r2.evaluate(() => { const cb = document.querySelector('.ctlItem[data-id="light.drums"] input[type=checkbox]'); cb.click(); });
  check(await until(async () => (await engineState()).ctl['light.drums'] === true, 3000), 'r2 Controls: light.drums back on -> engine');
  const bd0 = (await engineState()).cfg.beat_dance;
  await r2.evaluate(() => { const r = document.getElementById('t_beat_dance'); r.value = '4'; r.dispatchEvent(new Event('input')); });
  check(await until(async () => (await engineState()).cfg.beat_dance === 4, 3000), `r2 tunable beat_dance ${bd0} -> 4 (flash) reaches the engine`);
  check(await until(() => r1.evaluate(() => window.sim.cfg.beat_dance === 4), 3000), 'r1 shows the new beat_dance');
  await r2.evaluate((v) => { const r = document.getElementById('t_beat_dance'); r.value = String(v); r.dispatchEvent(new Event('input')); }, bd0);
  await until(async () => (await engineState()).cfg.beat_dance === bd0, 3000);
  // a remote's tab is the engine's tab: leaving the Music view ends its isolation (shout/punch lights back on, Meta 4.12)
  await r2.evaluate(() => window.sim.view('arena'));
  check(await until(async () => { const m = (await engineState()).music; return m.view === 'arena' && !m.isolated; }, 3000), 'r2 Arena tab -> engine on Arena, isolation off');
  await r2.evaluate(() => window.sim.view('music'));
  check(await until(async () => { const m = (await engineState()).music; return m.view === 'music' && m.isolated === m.musicOnly; }, 3000), 'r2 Music tab -> engine back on Music');
  // A remote's Plan "Stay in this state" holds the ENGINE's game: one fight, not a re-jump every 2.5 s
  // (Meta 4.12: a remote compared its own idle state machine, so every 2.5 s it restarted the
  // engine's fight and the LED preset changed each time).
  await r2.evaluate(() => { window.sim.view('plan'); window.sim.plan.start('punch'); });
  check(await until(async () => (await engineState()).arena.currentState === 'FIGHT', 4000), 'r2 Plan step 3 Start -> engine in FIGHT');
  const s0 = (await engineState()).arena;
  await sleep(7000);
  const s1 = (await engineState()).arena;
  check(s1.currentState === 'FIGHT' && s1.sessions === s0.sessions && s1.timeInStateSec > s0.timeInStateSec + 5,
    `held fight runs on: sessions ${s0.sessions} -> ${s1.sessions}, ${s0.timeInStateSec.toFixed(1)} s -> ${s1.timeInStateSec.toFixed(1)} s in FIGHT`);
  check(/FIGHT/.test(await r2.evaluate(() => document.querySelector('.planBar')?.textContent || document.getElementById('planRoot').textContent)), 'r2 Plan status shows the engine state FIGHT');
  await r2.evaluate(() => { const cb = document.getElementById('planHold'); if (cb.checked) cb.click(); window.sim.plan.restore(); });
  await r2.evaluate(() => window.sim.view('music'));
  await r1.click('#musicPlay'); // resume, so the strip is busy while remotes come and go
  check(await until(async () => { const s = await engineState(); return s.music.playing && !s.music.paused; }, 3000), 'r1 resume -> engine plays again');

  // ---- 3. WLED frames keep flowing while remotes hide, close and connect
  const base = await wledFps(2000);
  check(base >= 25, `engine frames to WLED: ${base.toFixed(1)}/s`);
  const churn = await wledFps(6000, async () => {
    await r1.evaluate(() => { Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true }); Object.defineProperty(document, 'hidden', { value: true, configurable: true }); document.dispatchEvent(new Event('visibilitychange')); });
    await sleep(800);
    await r2.context().close();
    await sleep(800);
    const r3 = await open(`${PAGE}&focus=music`, 800, 700, 'r3'); await sleep(1200);
    await r3.context().close();
  });
  check(churn >= base * 0.85 && churn >= 25, `frames to WLED while a remote hides, one closes, one comes and goes: ${churn.toFixed(1)}/s (before ${base.toFixed(1)}/s)`);
  check((await status()).engine.owns_strip, 'the engine still owns the strip after the churn');
  const s2 = await status();
  check(s2.engine.cmd_errors === 0, `bridge relayed ${s2.engine.cmds} commands, ${s2.engine.cmd_errors} errors`);

  // ---- 4. engine lost: remotes fall back to local mode, the newest page drives the strip
  const r4 = await open(`${PAGE}&focus=music`, 1280, 860, 'r4');
  await until(() => r4.evaluate(() => window.sim.remote.active), 4000);
  engine.kill('SIGTERM');
  await new Promise((r) => engine.once('exit', r)); engine = null;
  check(await until(() => r4.evaluate(() => !window.sim.remote.active), 5000), 'engine stopped: r4 back in local mode');
  check(/lost/.test(await r4.evaluate(() => document.getElementById('remoteTag').textContent)), 'r4 tag notes the engine is lost');
  check(await until(async () => (await owner(r4)) === true, 3000), 'engine lost: the newest page drives the strip');
  const after = await wledFps(2000);
  check(after >= 25, `after the engine: frames to WLED ${after.toFixed(1)}/s from r4`);
  await r4.screenshot({ path: `${OUT}/remote-engine-lost.png` });
  await r1.context().close(); await r4.context().close();
} catch (e) {
  problems.push(`exception: ${e.stack || e}`);
} finally {
  if (engine) { engine.kill('SIGTERM'); await new Promise((r) => engine.once('exit', r)); }
  if (profile) rmSync(profile, { recursive: true, force: true });
  await browser.close(); udp.close();
}
console.log(results.join('\n'));
if (problems.length) { console.log('\nPROBLEMS:\n' + problems.join('\n')); process.exit(1); }
console.log('\nall engine / remote checks passed');
