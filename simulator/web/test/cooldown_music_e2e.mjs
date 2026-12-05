// Every way into COOLDOWN on the PC engine page (Yarden 5.12): the fight music fades out on entering the cooldown and stays
// off, and the empty-arena wind (wind and crickets) is audible by the end of the cooldown. Measured on the engine's own audio
// graph: an AnalyserNode on the music bus and one on the wind bus (what reaches the speakers, before the master volume).
// Paths, all with the player still present (the sensor on), so COOLDOWN hands over straight to WARMING:
//   inactivity-ko  : a K.O., then no punch for 12 s (Yarden's game of 5.12: "56 punches, max 97, 1 KO, ended: no punches")
//   game-over      : no K.O., no punch for 12 s (the defeat stinger)
//   timeout        : the fight length runs out (fight_duration_sec set to 10 s), a K.O. before
//   ko-ends        : "knocking out ends the fight" on, the K.O. ends it
//   jump           : a remote's / the Plan's jump to COOLDOWN, after a K.O.
//   music-only     : the Music view open with Music only during the fight (no wind there by design: every other sound is off)
//   jukebox-left   : a candidate played and paused in the Music view, then the tab left (Yarden's 5.12 11:43 fight had no music:
//                    jukebox stayed on, paused, and the arena could not start its track): the fight plays an arena track
//   jukebox-in-view: a jukebox song still playing in the Music view when the fight starts: the arena's track replaces it
// The page this opens IS the engine (?engine=1, the URL engine.mjs loads), on its own test bridge, never :8091:
//   WLED_HOST= uv run simulator/live/bridge.py --no-ble --port <port> --host 127.0.0.1 --wled 127.0.0.3
//   LIVE_URL=http://127.0.0.1:<port>/ PLAYWRIGHT_CORE=... CHROMIUM=/usr/bin/chromium node simulator/web/test/cooldown_music_e2e.mjs [path ...]
// Needs the untracked music/*.mp3 (a worktree: hardlink them in). About 5 minutes (real time, 30 s cooldowns).
// A bug this still misses: the PC's real output (PipeWire sink, volume); only the page's own buses are measured.
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_CORE || 'playwright-core');
const BASE = (process.env.LIVE_URL || 'http://127.0.0.1:8771/').replace(/\/?$/, '/');
if (/:8091\//.test(BASE)) { console.log('refusing to drive the live :8091 bridge'); process.exit(2); }
const env = { ...process.env }; delete env.DISPLAY; delete env.WAYLAND_DISPLAY;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const problems = [], results = [];
const check = (ok, msg) => { if (!ok) problems.push(msg); results.push(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); };
const SILENT = 0.003, AUDIBLE = 0.01, MUSIC_OFF_BY = 6; // RMS on the bus; the music must be off 6 s into the cooldown (4 s fade + margin)

const PATHS = {
  'inactivity-ko': { ko: true },
  'game-over': { ko: false },
  timeout: { ko: true, setup: (p) => p.evaluate(() => window.sim.tunEls.fight_duration_sec.set(10)), keepPunching: true },
  'ko-ends': { ko: true, setup: (p) => p.evaluate(() => { const b = document.getElementById('koEnds'); if (!b.checked) b.click(); }) },
  jump: { ko: true, end: (p) => p.evaluate(() => window.sim.jump('COOLDOWN')) },
  'music-only': { ko: true, during: (p) => p.evaluate(() => window.sim.view('music')), noWind: true },
  'jukebox-left': { ko: true, pre: (p) => p.evaluate(async () => { const s = window.sim; window.sim.engine.onMessage({ type: 'cmd', cmd: 'view', view: 'music' }); const c = s.playlist.tracks.findIndex((t) => t.candidate);
    window.sim.engine.onMessage({ type: 'cmd', cmd: 'play', idx: c >= 0 ? c : 3 }); await new Promise((r) => setTimeout(r, 1500)); window.sim.engine.onMessage({ type: 'cmd', cmd: 'pause' });
    const on = window.sim.engine.snapshot().music.jukebox; window.sim.engine.onMessage({ type: 'cmd', cmd: 'view', view: 'controls' }); return on; }) },
  'jukebox-in-view': { ko: true, noWind: true, pre: (p) => p.evaluate(async () => { const s = window.sim; window.sim.engine.onMessage({ type: 'cmd', cmd: 'view', view: 'music' }); const c = s.playlist.tracks.findIndex((t) => t.candidate);
    window.sim.engine.onMessage({ type: 'cmd', cmd: 'play', idx: c >= 0 ? c : 3 }); await new Promise((r) => setTimeout(r, 1500)); return window.sim.engine.snapshot().music.jukebox; }) },
};
const only = process.argv.slice(2);

const browser = await chromium.launch({ executablePath: process.env.CHROMIUM || undefined, headless: true, env,
  args: ['--autoplay-policy=no-user-gesture-required', '--ozone-platform=headless', '--mute-audio'] });

async function run(name, P) {
  const ctx = await browser.newContext(), page = await ctx.newPage();
  const errs = []; page.on('pageerror', (e) => errs.push(e.message));
  const journal = []; page.on('console', (m) => { if (/^\[(game|ambience|music)\]/.test(m.text())) journal.push(m.text()); });
  await page.goto(`${BASE}simulator/web/index.html?live=1&engine=1&picks=0#arena`);
  await page.waitForFunction(() => window.sim?.engine && window.sim.live?.connected && window.sim.playlist.available, null, { timeout: 30000 });
  await page.evaluate(() => {
    const s = window.sim.sfx; s.ensure(); s.ctx.resume();
    const tap = (bus) => { const a = s.ctx.createAnalyser(); a.fftSize = 2048; bus.connect(a); return a; };
    window.__tap = { music: tap(s.bus('music')), wind: tap(s.bus('wind')) };
    window.__rms = (a) => { const d = new Float32Array(a.fftSize); a.getFloatTimeDomainData(d); let x = 0; for (const v of d) x += v * v; return Math.sqrt(x / d.length); };
    window.sim.setSensor(true);
  });
  const sample = () => page.evaluate(() => {
    const s = window.sim, i = s.info;
    return { st: s.state, left: i.cooldownRemainingSec ?? null, music: window.__rms(window.__tap.music), wind: window.__rms(window.__tap.wind), playing: !!s.playlist.playing, paused: s.playlist.audio.paused };
  });
  await P.setup?.(page);
  let wasJukebox = false;
  if (P.pre) { // nobody there while the songs are reviewed (a present player's WARMING would take the music back at once)
    await page.waitForFunction(() => window.sim.playlist.tracks.some((t) => t.candidate), null, { timeout: 10000 });
    await page.evaluate(() => window.sim.jump('IDLE')); await sleep(300);
    wasJukebox = await P.pre(page);
  }
  const pre = await page.evaluate(() => ({ jukebox: window.sim.engine.snapshot().music.jukebox, file: window.sim.playlist.current?.file }));
  await page.evaluate(() => { window.sim.setSensor(true); window.sim.jump('FIGHT'); });
  await sleep(1500);
  const inFight = await page.evaluate(() => { const m = window.sim.engine.snapshot().music, t = window.sim.playlist.current; return { ...m, candidate: !!t?.candidate }; });
  if (P.pre) check(wasJukebox && !inFight.jukebox && inFight.playing && !inFight.paused && !inFight.candidate,
    `${name}: FIGHT plays an arena track after the jukebox (jukebox on before: ${wasJukebox}, then ${pre.jukebox} ${pre.file}; in FIGHT: jukebox ${inFight.jukebox}, playing ${inFight.playing}, paused ${inFight.paused}, ${inFight.file}${inFight.candidate ? ' (a candidate)' : ''})`);
  const log = []; let tCool = null, tAfter = null;
  const t0 = Date.now(), at = () => (Date.now() - t0) / 1000;
  const step = async () => { const s = await sample(); s.t = at(); log.push(s); if (s.st === 'COOLDOWN' && tCool == null) tCool = s.t; if (tCool != null && s.st !== 'COOLDOWN' && tAfter == null) tAfter = s.t; return s; };
  for (let i = 0; i < 8; i++) { await page.evaluate(() => window.sim.punch(70)); await step(); await sleep(250); }
  await P.during?.(page);
  if (P.ko) { await page.evaluate(() => { window.sim.game.hp = 1; window.sim.punch(95); }); await step(); }
  let lastPunch = Date.now(), ended = false;
  while (at() < 120) {
    const s = await step();
    if (P.keepPunching && s.st === 'FIGHT' && Date.now() - lastPunch > 2000) { await page.evaluate(() => window.sim.punch(60)); lastPunch = Date.now(); }
    if (P.end && !ended && s.st === 'FIGHT' && !(await page.evaluate(() => window.sim.game.respawnAt != null))) { ended = true; await sleep(1500); await P.end(page); }
    if (tAfter != null && s.t > tAfter + 3) break;
    await sleep(250);
  }
  const fight = log.filter((s) => s.st === 'FIGHT'), cool = log.filter((s) => s.st === 'COOLDOWN');
  const coolLate = cool.filter((s) => s.t >= tCool + MUSIC_OFF_BY), endCool = cool.filter((s) => s.left != null && s.left <= 3), after = log.filter((s) => tAfter != null && s.t >= tAfter);
  const mx = (xs, k) => (xs.length ? Math.max(...xs.map((s) => s[k])) : NaN);
  const summary = await page.evaluate(() => window.sim.game.summary);
  check(tCool != null && tAfter != null, `${name}: FIGHT -> COOLDOWN at ${tCool?.toFixed(1)} s -> ${after[0]?.st ?? '?'} at ${tAfter?.toFixed(1)} s (${summary})`);
  check(mx(fight, 'music') > AUDIBLE, `${name}: music audible in FIGHT (peak RMS ${mx(fight, 'music').toFixed(4)})`);
  check(coolLate.length > 0 && mx(coolLate, 'music') < SILENT, `${name}: music silent from ${MUSIC_OFF_BY} s into COOLDOWN to its end (peak RMS ${mx(coolLate, 'music').toFixed(4)}; at 1 s / 3 s / 15 s: ${[1, 3, 15].map((d) => cool.find((s) => s.t >= tCool + d)?.music.toFixed(4)).join(' / ')})`);
  check(coolLate.length > 0 && coolLate.every((s) => !s.playing && s.paused), `${name}: the song is stopped (not only silent) ${MUSIC_OFF_BY} s into COOLDOWN (playing ${coolLate.at(-1)?.playing}, paused ${coolLate.at(-1)?.paused})`);
  check(after.length > 0 && mx(after, 'music') < SILENT && after.every((s) => !s.playing), `${name}: no music after COOLDOWN (${after[0]?.st}, peak RMS ${mx(after, 'music').toFixed(4)})`);
  if (!P.noWind) check(endCool.length > 0 && Math.min(...endCool.map((s) => s.wind)) > AUDIBLE, `${name}: wind audible by the end of COOLDOWN (last 3 s RMS min ${endCool.length ? Math.min(...endCool.map((s) => s.wind)).toFixed(4) : 'no samples'})`);
  check(!errs.length, `${name}: no page errors${errs.length ? `: ${errs.slice(0, 2).join(' | ')}` : ''}`);
  if (process.env.VERBOSE) for (const j of journal) console.log(`   journal: ${j}`);
  await ctx.close();
}

for (const [name, P] of Object.entries(PATHS)) {
  if (only.length && !only.includes(name)) continue;
  try { await run(name, P); } catch (e) { check(false, `${name}: ${e.message.split('\n')[0]}`); }
  console.log(results.filter((r) => r.includes(` ${name}:`)).join('\n'));
}
await browser.close();
console.log(problems.length ? `${problems.length} PROBLEMS` : 'NO PROBLEMS');
process.exit(problems.length ? 1 : 0);
