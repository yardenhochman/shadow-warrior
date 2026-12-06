// The fight's song ends the fight (Yarden 5.12; docs/GAME.md; brain: MusicTrackEnded -> FightEnded SongFinished -> COOLDOWN,
// arena_manager.rs fight_ends_when_the_song_ends). Run on the PC engine page (?engine=1) on its own test bridge, never :8091:
//   1 real end: FIGHT, the song is fast-forwarded to its last second, ends: COOLDOWN at once, reason SongFinished (banner SONG OVER),
//     no second song starts, nothing plays in the cooldown, the sim's own fight timer was nowhere near up
//   2 picked section: a segment end (the 1.5 s fade) ends the fight the same way
//   3 next fight: starts the NEXT track (stop() advanced the index), and its end ends that fight too
//   4 manual next (music bar) in FIGHT: the brain has no manual skip; the button keeps working (next song, still FIGHT) and that
//     song's end still ends the fight
//   5 jukebox (Music view free play) outside a fight: its end still steps to the next song, no state change
//   6 fight timer expiry first (song longer than the fight): TimeElapsed, as before
// Run: PLAYWRIGHT_CORE=... CHROMIUM=/usr/bin/chromium node simulator/web/test/songend_e2e.mjs  (LIVE_URL=<test bridge> to reuse one)
// Needs the untracked music/*.mp3 (a worktree: hardlink them in).
// A bug this still misses: the brain's real rodio player (the Pi's queue draining, a real decode/underrun) - the sim's end comes from
// the browser's 'ended' event, and parity with the brain is asserted by reason/state names, not by running brain-rs against audio.
import { createRequire } from 'module';
import { spawn } from 'child_process';
import { existsSync } from 'fs';
import { createServer } from 'net';
import { fileURLToPath } from 'url';
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_CORE || 'playwright-core');
const REPO = fileURLToPath(new URL('../../../', import.meta.url));
if (!existsSync(`${REPO}music/01-doom-rip-and-tear.mp3`)) { console.log('SKIP: music/*.mp3 are not here'); process.exit(0); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const problems = [];
const check = (ok, msg) => { if (!ok) problems.push(msg); console.log(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); };
const freePort = () => new Promise((res, rej) => { const s = createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); s.on('error', rej); });
let bridge = null, BASE = process.env.LIVE_URL;
if (!BASE) {
  const port = await freePort(); BASE = `http://127.0.0.1:${port}/`;
  bridge = spawn('uv', ['run', 'simulator/live/bridge.py', '--no-ble', '--no-picks-commit', '--port', String(port), '--host', '127.0.0.1', '--wled', '127.0.0.5'],
    { cwd: REPO, env: { ...process.env, WLED_HOST: '', SW_BRIDGE_STATE_DIR: `${process.env.TMPDIR || '/tmp'}/sw-bridge-state-${port}` }, stdio: 'ignore', detached: true });
  for (let i = 0; ; i++) {
    try { if ((await fetch(`${BASE}live/status`)).ok) break; } catch { /* not up yet */ }
    if (i > 60) { console.log('the test bridge did not start'); process.kill(-bridge.pid); process.exit(2); }
    await sleep(500);
  }
}
BASE = BASE.replace(/\/?$/, '/');
if (/:8091\//.test(BASE)) { console.log('refusing to drive the live :8091 bridge'); process.exit(2); }
const stopBridge = () => { if (bridge) try { process.kill(-bridge.pid); } catch { /* gone */ } };
const env = { ...process.env }; delete env.DISPLAY; delete env.WAYLAND_DISPLAY;
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM || undefined, headless: true, env,
  args: ['--autoplay-policy=no-user-gesture-required', '--ozone-platform=headless', '--mute-audio'] });
try {
  const page = await (await browser.newContext()).newPage();
  const errs = [], journal = [];
  page.on('pageerror', (e) => errs.push(e.message));
  page.on('console', (m) => { if (/^\[(game|music)\]/.test(m.text())) journal.push(m.text()); });
  await page.goto(`${BASE}simulator/web/index.html?live=1&engine=1&picks=0#arena`);
  await page.waitForFunction(() => window.sim?.engine && window.sim.live?.connected && window.sim.playlist.available, null, { timeout: 30000 });
  await page.evaluate(() => { window.sim.sfx.ensure(); window.sim.sfx.ctx.resume(); window.sim.setSensor(true); window.sim.tunEls.fight_duration_sec.set(300); });
  const st = () => page.evaluate(() => ({ s: window.sim.state, playing: !!window.sim.playlist.playing, file: window.sim.playlist.current?.file, idx: window.sim.playlist.idx,
    reason: ({ 'song over': 'SongFinished', 'time up': 'TimeElapsed' })[(window.sim.game.summary || '').split('ended: ')[1]] || null, sum: window.sim.game.summary, dur: window.sim.playlist.audio.duration, t: window.sim.playlist.audio.currentTime }));
  const starts = () => journal.filter((j) => /track start/.test(j)).length;
  const waitState = async (want, ms) => { const t0 = Date.now(); let s; while (Date.now() - t0 < ms) { s = await st(); if (s.s === want) return s; await sleep(150); } return s; };
  const startFight = async () => { await page.evaluate(() => window.sim.jump('FIGHT')); await waitState('FIGHT', 5000);
    await page.waitForFunction(() => window.sim.playlist.playing && window.sim.playlist.audio.duration > 5 && !window.sim.playlist.audio.paused, null, { timeout: 15000 }); await sleep(500); };
  const toCooldownEnd = async () => { await page.evaluate(() => window.sim.jump('IDLE')); await sleep(300); };
  const seek = (fromEnd) => page.evaluate((d) => { const a = window.sim.playlist.audio; a.currentTime = Math.max(0, a.duration - d); }, fromEnd);

  // 1 real end
  await startFight(); const before1 = await st(), n1 = starts();
  check(before1.s === 'FIGHT' && before1.playing, `1 FIGHT plays ${before1.file} (${before1.dur?.toFixed(0)} s, fight length 300 s)`);
  await seek(1.2);
  const c1 = await waitState('COOLDOWN', 6000); await sleep(1500); const a1 = await st();
  check(c1?.s === 'COOLDOWN' && c1.t > before1.dur - 4, `1 the fight ends with the song: COOLDOWN at ${c1?.t?.toFixed(1)} of ${before1.dur?.toFixed(1)} s (fight time 300 s)`);
  check(a1.reason === 'SongFinished' && /song over/.test(a1.sum || ''), `1 reason SongFinished like the brain (${a1.reason}; ${a1.sum})`);
  check(starts() === n1 && !a1.playing, `1 no second song starts (track starts ${n1} -> ${starts()}, playing ${a1.playing})`);
  check(a1.idx !== before1.idx, `1 the next fight's song is queued (idx ${before1.idx} -> ${a1.idx})`);
  await toCooldownEnd();

  // 2 section end
  await startFight(); const b2 = await st(), n2 = starts();
  await page.evaluate(() => { const p = window.sim.playlist; p.segments = { ...p.segments, [p.current.file]: { start: 0, end: 20 } }; p.audio.currentTime = 18.6; });
  const c2 = await waitState('COOLDOWN', 8000); await sleep(1500); const a2 = await st();
  check(c2?.s === 'COOLDOWN' && a2.reason === 'SongFinished' && starts() === n2 && !a2.playing, `2 a picked section's end ends the fight too (${c2?.s}, ${a2.reason}, starts ${n2} -> ${starts()}, playing ${a2.playing}) on ${b2.file}`);
  await page.evaluate(() => { const p = window.sim.playlist; p.segments = {}; });
  await toCooldownEnd();

  // 3 next fight plays the next track
  await startFight(); const b3 = await st();
  check(b3.file !== b1(before1) && b3.file !== undefined, `3 the next fight starts the next track (${before1.file} -> ${b3.file})`);
  function b1(x) { return x.file; }
  await seek(1.2); const c3 = await waitState('COOLDOWN', 6000);
  check(c3?.s === 'COOLDOWN', `3 that song's end ends that fight too`);
  await toCooldownEnd();

  // 4 manual next in FIGHT
  await startFight(); const b4 = await st();
  await page.evaluate(() => document.getElementById('musicNext').click()); await sleep(1500); const m4 = await st();
  check(m4.s === 'FIGHT' && m4.playing && m4.file !== b4.file, `4 manual next in FIGHT: still FIGHT, ${b4.file} -> ${m4.file} (the brain has no manual skip; the button is unchanged)`);
  await seek(1.2); const c4 = await waitState('COOLDOWN', 6000);
  check(c4?.s === 'COOLDOWN', `4 the skipped-to song's end ends the fight`);
  await toCooldownEnd();

  // 6 timer first
  await page.evaluate(() => window.sim.tunEls.fight_duration_sec.set(10)); await startFight();
  await page.evaluate(() => window.sim.punch(60));
  const c6 = await waitState('COOLDOWN', 16000); const a6 = await st();
  check(c6?.s === 'COOLDOWN' && a6.reason === 'TimeElapsed', `6 fight timer first: ${a6.reason} at ${c6?.t?.toFixed(1)} s of a ${before1.dur?.toFixed(0)} s song`);
  await toCooldownEnd();

  // 5 jukebox outside a fight: its end steps on, state unchanged
  const j0 = await page.evaluate(() => { const m = window.sim.engine; m.onMessage({ type: 'cmd', cmd: 'play', idx: 3 }); return window.sim.playlist.idx; });
  await sleep(1500); const j1 = await page.evaluate(() => ({ jb: window.sim.engine.snapshot().music.jukebox, s: window.sim.state }));
  await seek(1.0); await sleep(3500); const j2 = await st();
  check(j1.jb && j1.s !== 'FIGHT' && j2.s !== 'FIGHT' && j2.idx !== j0 && j2.playing, `5 jukebox outside FIGHT still steps to the next song (idx ${j0} -> ${j2.idx}, state ${j2.s}, playing ${j2.playing})`);
  check(!errs.length, `no page errors${errs.length ? `: ${errs.slice(0, 2).join(' | ')}` : ''}`);
  if (process.env.VERBOSE) journal.forEach((j) => console.log('   ' + j));
} catch (e) { check(false, `test crashed: ${e.message.split('\n')[0]}`); }
finally { await browser.close(); stopBridge(); }
console.log(problems.length ? `${problems.length} PROBLEMS` : 'NO PROBLEMS');
process.exit(problems.length ? 1 : 0);
