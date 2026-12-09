// A-to-Z rehearsal of the whole game flow on the PC engine (Yarden 5.12, before the 9.12 event): what he will do at home
// with the phone panel, run headless against a TEST bridge, with a per-stage pass/fail table at the end.
//   1 empty arena: the STANDBY breath on the strip (green, hue 138), wind audible, no music
//   2 presence (the phone's sensor switch): WARMING, the SHOUT look (the lab look: dark above an empty bar), the wind goes
//   3 talk (25 dB): the bar moves, but only up to the talk cap (15 %)
//   4 shout (45 dB): the bar fills bottom-up, yellow turning green near the top; a full bar plays the end sequence
//     (blackouts, fireball, mushroom, fireworks), then FIGHT
//   5 fight start: explosion on the strip, opening sound, an arena track plays (not the jukebox)
//   6 punches 30 / 55 / 70 / 90: each rises higher; accents after the strong punch only; festive echoes in between
//   7 beat dance: low between punches, higher right after a burst
//   8 inactivity: the heartbeat in the last 5 s, FIGHT ends 12 s after the last punch (game over: defeat stinger)
//   9 cooldown: music silent and stopped by 6 s, wind back by its end, the strip fades, 30 s
//  10 after the cooldown (player still there): WARMING again with the shout look (spec: COOLDOWN -> IDLE -> WARMING)
//  11 round 2: the state is clean (empty bar, counters 0, no music / jukebox / pin), fill again, a K.O. (victory
//     fanfare), then inactivity: the music fades over 4 s instead of the defeat stop
//  12 round 3, time-up path: fight length 10 s via the phone's tunable, punching on, ends at 10 s (TimeElapsed)
//  13 the player leaves: back to the STANDBY breath and the wind
// Everything the script does goes through the bridge's /live/ws as the phone's commands ({type: 'cmd', ...}); the engine page
// is opened here (?engine=1&picks=0, as sw-sim-engine with SW_ENGINE_PICKS=0) so its audio buses and LED frames can be measured.
// Run (starts its own test bridge on a free port unless LIVE_URL is given; never :8091):
//   PLAYWRIGHT_CORE=... CHROMIUM=/usr/bin/chromium node simulator/web/test/rehearsal_e2e.mjs
//   LIVE_URL=http://127.0.0.1:<port>/ ...   (an already running test bridge, started as
//   WLED_HOST= uv run simulator/live/bridge.py --no-ble --port <port> --host 127.0.0.1 --wled 127.0.0.3)
// Needs the untracked music/*.mp3 (a worktree: hardlink them in). About 6 minutes of real time (three 30 s cooldowns).
// VERBOSE=1 prints the game journal and the per-punch measurements.
// A bug this still misses: the PC's real speaker output (PipeWire sink, volume) and the real WLED strip; only the page's own
// audio buses and the frames it sends to the bridge are measured.
import { createRequire } from 'module';
import { spawn } from 'child_process';
import { existsSync, readFileSync } from 'fs';
import { createServer } from 'net';
import { fileURLToPath } from 'url';
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_CORE || 'playwright-core');
const REPO = fileURLToPath(new URL('../../../', import.meta.url));
if (!existsSync(`${REPO}music/01-doom-rip-and-tear.mp3`)) { console.log('SKIP: music/*.mp3 are not here (untracked audio; hardlink them into a worktree)'); process.exit(0); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const VERBOSE = !!process.env.VERBOSE;
const SILENT = 0.003, AUDIBLE = 0.01; // RMS on a bus

// ---------------------------------------------------------------- the table
const rows = []; let stage = '';
const check = (ok, what, detail = '') => { rows.push({ stage, ok: !!ok, what, detail }); console.log(`${ok ? 'ok  ' : 'FAIL'} [${stage}] ${what}${detail ? ` (${detail})` : ''}`); };
const note = (what, detail = '') => { rows.push({ stage, ok: null, what, detail }); console.log(`note [${stage}] ${what}${detail ? ` (${detail})` : ''}`); };

// ---------------------------------------------------------------- the test bridge
const freePort = () => new Promise((res, rej) => { const s = createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); s.on('error', rej); });
let bridge = null, BASE = process.env.LIVE_URL;
if (!BASE) {
  const port = await freePort();
  BASE = `http://127.0.0.1:${port}/`;
  bridge = spawn('uv', ['run', 'simulator/live/bridge.py', '--no-ble', '--no-picks-commit', '--port', String(port), '--host', '127.0.0.1', '--wled', '127.0.0.3'],
    { cwd: REPO, env: { ...process.env, WLED_HOST: '', SW_BRIDGE_STATE_DIR: `${process.env.TMPDIR || '/tmp'}/sw-bridge-state-${port}` }, stdio: ['ignore', 'ignore', VERBOSE ? 'inherit' : 'ignore'], detached: true });
  for (let i = 0; ; i++) {
    try { if ((await fetch(`${BASE}live/status`)).ok) break; } catch { /* not up yet */ }
    if (i > 60) { console.log(`the test bridge did not start on :${port}`); process.kill(-bridge.pid); process.exit(2); }
    await sleep(500);
  }
}
BASE = BASE.replace(/\/?$/, '/');
if (/:8091\//.test(BASE)) { console.log('refusing to drive the live :8091 bridge'); process.exit(2); }
const stopBridge = () => { if (bridge) { try { process.kill(-bridge.pid, 'SIGTERM'); } catch { /* gone */ } bridge = null; } };
process.on('exit', stopBridge);

// ---------------------------------------------------------------- the engine page (what sw-sim-engine runs)
const env = { ...process.env }; delete env.DISPLAY; delete env.WAYLAND_DISPLAY;
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM || undefined, headless: true, env,
  args: ['--autoplay-policy=no-user-gesture-required', '--ozone-platform=headless', '--mute-audio', '--disable-background-timer-throttling', '--disable-renderer-backgrounding'] });
const page = await (await browser.newContext({ viewport: { width: 900, height: 700 } })).newPage();
const pageErrors = [], engineErrors = [], journal = [];
page.on('pageerror', (e) => pageErrors.push(e.message));
page.on('console', (m) => {
  const t = m.text();
  if (/^\[(game|ambience|music|engine|picks)\]/.test(t)) journal.push(`${((Date.now() - T0) / 1000).toFixed(1).padStart(6)} ${t}`);
  if (/^\[engine\]/.test(t) && m.type() === 'error') engineErrors.push(t);
});
// every strip frame the engine sends to the bridge (one-column layout: byte i*3 = LED i, LED 0 at the bottom), with the state
await page.addInitScript(() => {
  window.__frames = [];
  const send = WebSocket.prototype.send;
  WebSocket.prototype.send = function (d) {
    if (d instanceof Uint8Array && d.length >= 300 && d.length % 3 === 0) {
      const s = window.sim, i = s?.info;
      window.__frames.push({ t: performance.now(), st: s?.state ?? null, e: i?.energyPercentage ?? null, d: d.slice() });
      if (window.__frames.length > 20000) window.__frames.splice(0, 5000);
    }
    return send.call(this, d);
  };
});
const T0 = Date.now();
await page.goto(`${BASE}simulator/web/index.html?live=1&engine=1&picks=0#arena`);
await page.waitForFunction(() => window.sim?.engine && window.sim.live?.connected && window.sim.playlist.available, null, { timeout: 30000 });
// this rehearsal measures the old punch's rise column ("a harder punch rises higher"); Punch v2 is the default since 8.12 and has its own tests (punch_v2_e2e, punch_no_descent_e2e)
await page.evaluate(() => window.sim.engine.onMessage({ type: 'cmd', cmd: 'tunables', values: { punch_fx_v2: 0 } }));
// the sampler: state, game, music and the audio buses 10 times a second (a bus is tapped once the page made it: tapping
// creates nothing, so a missing AudioContext at boot stays visible)
await page.evaluate(() => {
  window.__log = []; window.__taps = {}; window.__raf = 0;
  const raf = () => { window.__raf++; requestAnimationFrame(raf); }; requestAnimationFrame(raf);
  const s = window.sim, sfx = s.sfx;
  const rms = (a) => { const d = new Float32Array(a.fftSize); a.getFloatTimeDomainData(d); let x = 0; for (const v of d) x += v * v; return Math.sqrt(x / d.length); };
  setInterval(() => {
    const a = {};
    if (sfx.ctx) for (const [key, bus] of Object.entries(sfx.buses)) {
      const id = key.replace('!', '');
      if (!window.__taps[key]) { const an = sfx.ctx.createAnalyser(); an.fftSize = 2048; bus.connect(an); window.__taps[key] = an; }
      a[id] = Math.max(a[id] ?? 0, rms(window.__taps[key]));
    }
    const i = s.info, g = s.game, snap = s.engine.snapshot();
    window.__log.push({ t: performance.now(), sim: s.arena.now(), raf: window.__raf, st: s.state, ctx: sfx.ctx?.state ?? 'none', a, e: i.energyPercentage ?? null, shoutE: i.shoutEnergy ?? null,
      left: i.cooldownRemainingSec ?? null, kos: g.kos, round: g.round, punches: s.arena.currentSessionPunches, reason: s.arena.lastEndReason,
      playing: !!s.playlist.playing, paused: s.playlist.audio.paused, file: s.playlist.current?.file ?? null, candidate: !!s.playlist.current?.candidate,
      jukebox: snap.music.jukebox, musicOnly: snap.music.musicOnly, isolated: snap.music.isolated, force: snap.force ?? null, accent: s.brainLeds.lastAccent ?? null, summary: g.summary ?? null });
    if (window.__log.length > 20000) window.__log.splice(0, 5000);
  }, 100);
});
const now = () => page.evaluate(() => performance.now());
const logSince = (t0, t1 = Infinity) => page.evaluate(([a, b]) => window.__log.filter((x) => x.t >= a && x.t < b), [t0, t1]);
const last = () => page.evaluate(() => window.__log.at(-1));
const waitState = async (want, ms) => { const t = Date.now(); for (;;) { const s = await page.evaluate(() => window.sim.state); if ((Array.isArray(want) ? want : [want]).includes(s)) return (Date.now() - t) / 1000; if (Date.now() - t > ms) return null; await sleep(100); } };
const mx = (xs, k) => (xs.length ? Math.max(...xs.map((x) => x.a[k] ?? 0)) : 0);
const mn = (xs, k) => (xs.length ? Math.min(...xs.map((x) => x.a[k] ?? 0)) : 0);
const f4 = (x) => (x ?? 0).toFixed(4);

// frame stats over a time window, computed in the page (the frames stay there)
const frameStats = (t0, t1) => page.evaluate(([a, b]) => {
  const fs = window.__frames.filter((f) => f.t >= a && f.t < b);
  const hue = (r, g, bl) => { const M = Math.max(r, g, bl), m = Math.min(r, g, bl); if (M - m < 1e-6) return null; let h = M === r ? ((g - bl) / (M - m)) % 6 : M === g ? (bl - r) / (M - m) + 2 : (r - g) / (M - m) + 4; return (h * 60 + 360) % 360; };
  return fs.map((f) => {
    const d = f.d, n = d.length / 3; let uni = true, lit = 0, top = -1, top40 = -1, sum = 0, R = 0, G = 0, B = 0, art = '', above = 0;
    for (let i = 0; i < n; i++) { const r = d[i * 3], g = d[i * 3 + 1], bl = d[i * 3 + 2], m = Math.max(r, g, bl); if (r !== d[0] || g !== d[1] || bl !== d[2]) uni = false; sum += r + g + bl; R += r; G += g; B += bl; if (m > 25) { lit++; top = i; if (i >= n * 0.35) above++; } if (m > 40) top40 = i; }
    // run: how far the SOLID column reaches from LED 0 (every LED within 24 of LED 0's colour, LED 0 lit). The rise is one solid run in the scene colour (Yarden 6.12);
    // top40 (the highest LED over 40) also counts the festive echoes, which light the whole strip, and the heat ring, so it said 99 % for every punch from 55 up
    // ("a harder punch rises higher: 39/99/99/99 %", 7.12: the test, not the game). An echo added over the whole strip leaves the column's colour different from what is above it.
    let run = -1;
    if (Math.max(d[0], d[1], d[2]) > 40) { run = 0; for (let i = 1; i < n; i++) { if (Math.abs(d[i * 3] - d[0]) > 24 || Math.abs(d[i * 3 + 1] - d[1]) > 24 || Math.abs(d[i * 3 + 2] - d[2]) > 24) break; run = i; } }
    for (let i = 0; i < n; i += 5) { let m = 0; for (let j = i; j < Math.min(n, i + 5); j++) m = Math.max(m, d[j * 3], d[j * 3 + 1], d[j * 3 + 2]); art += ' .:-=+*#%@'[Math.min(9, Math.floor(m / 26))]; }
    // the SHOUT bar's fill (WARMING): energy e fills LEDs 0 .. e*n; the voice meter may draw above it while shouting.
    // fill hue and whiteness (min / max channel): LEDs 20 % .. 90 % of the fill line (the body of the fill, not its edge); below: share of LEDs lit under 90 % of it
    let fr = 0, fg = 0, fb = 0, white = 0, wn = 0, below = null;
    if (f.e != null && f.e > 0.1) {
      const line = Math.floor(f.e * n); let on = 0, cnt = 0;
      for (let i = Math.floor(n * 0.2); i < Math.floor(line * 0.9); i++) { fr += d[i * 3]; fg += d[i * 3 + 1]; fb += d[i * 3 + 2]; }
      for (let i = Math.floor(n * 0.2); i < Math.floor(line * 0.9); i++) { const r = d[i * 3], g = d[i * 3 + 1], bl = d[i * 3 + 2], M = Math.max(r, g, bl); if (M > 25) { white += Math.min(r, g, bl) / M; wn++; } }
      for (let i = 0; i < Math.floor(line * 0.9); i++) { cnt++; if (Math.max(d[i * 3], d[i * 3 + 1], d[i * 3 + 2]) > 25) on++; }
      below = cnt ? on / cnt : null;
    }
    return { t: f.t, st: f.st, e: f.e, n, uni, lit: lit / n, top: top / n, top40: top40 / n, run: run / n, above: above / n, mean: sum / (n * 3 * 255), R, G, B, fillHue: hue(fr, fg, fb), white: wn ? white / wn : null, below, art };
  });
}, [t0, t1]);
const p90 = (v) => { const s = [...v].sort((a, b) => a - b); return s[Math.floor(0.9 * (s.length - 1))] ?? 0; };
const hueDist = (a, b) => (a == null || b == null ? null : Math.min(Math.abs(a - b), 360 - Math.abs(a - b)));

// ---------------------------------------------------------------- the phone: commands through the bridge, as the panel sends them
// the page protocol the bridge expects from remotes (js/live.js REMOTE_PROTO): an old phone page is refused
const PROTO = Number(/export const REMOTE_PROTO = (\d+)/.exec(readFileSync(`${REPO}simulator/web/js/live.js`, 'utf8'))?.[1] ?? 0);
const phone = new WebSocket(`${BASE.replace(/^http/, 'ws')}live/ws${PROTO ? `?proto=${PROTO}` : ''}`);
const phoneErrors = []; let engineState = {};
phone.onmessage = (ev) => {
  if (typeof ev.data !== 'string') return;
  try { const m = JSON.parse(ev.data); if (m.type === 'cmd_result' && !m.ok) phoneErrors.push(`${m.cmd}: ${m.error}`); if (m.type === 'engine_state') Object.assign(engineState, m); } catch { /* not JSON */ }
};
await new Promise((res, rej) => { phone.onopen = res; phone.onerror = () => rej(new Error('phone socket did not open')); });
const cmd = async (m) => {
  phone.send(JSON.stringify({ type: 'cmd', ...m })); await sleep(120);
  if (phoneErrors.length) throw new Error(`a phone command was refused: ${phoneErrors[0]}`); // nothing after it would mean anything
};
let shoutTimer = null;
/** Hold a voice at `db` over the noise floor (the SHOUT button / pad: synthetic frames at that level), or stop (null). */
async function voice(db) {
  clearInterval(shoutTimer); shoutTimer = null;
  if (db == null) return;
  await cmd({ cmd: 'tunable', key: 'synth_shout_db', value: db });
  await cmd({ cmd: 'shout', ms: 1500 });
  shoutTimer = setInterval(() => phone.send(JSON.stringify({ type: 'cmd', cmd: 'shout', ms: 1500 })), 1000);
}
const punchAt = async (p) => { const t = await now(); await cmd({ cmd: 'punch', power: p }); return t; };

// shared measurements across stages
const hues = [];

async function emptyArena(label) {
  await sleep(6000);
  const t1 = await now(), log = await logSince(t1 - 5000, t1), fr = await frameStats(t1 - 5000, t1);
  const st = log.at(-1)?.st;
  check(['IDLE', 'SUSPENDED'].includes(st), `${label}: the arena is empty (state ${st})`);
  // the STANDBY breath (Yarden 6.12): green (hue 138: green, a little blue, no red), the whole strip one colour, 0.45 .. 1 over 4 s
  const R = fr.reduce((a, f) => a + f.R, 0), G = fr.reduce((a, f) => a + f.G, 0), B = fr.reduce((a, f) => a + f.B, 0), means = fr.map((f) => f.mean);
  check(fr.length > 20 && G > 0 && R < 0.05 * G && B < 0.6 * G && fr.every((f) => f.uni), `${label}: the strip is the green STANDBY breath, one colour (red ${(100 * R / Math.max(1, G)).toFixed(1)} %, blue ${(100 * B / Math.max(1, G)).toFixed(0)} % of green, ${fr.filter((f) => !f.uni).length} of ${fr.length} frames not uniform)`);
  const lo = Math.min(...means), hi = Math.max(...means);
  check(hi > 0.02 && hi > 1.3 * lo, `${label}: the green breathes (mean brightness ${lo.toFixed(3)} .. ${hi.toFixed(3)} over 5 s)`);
  check(log.length && log.at(-1).ctx === 'running', `${label}: the engine's AudioContext runs (${log.at(-1)?.ctx})`);
  check(mn(log.slice(-10), 'wind') > AUDIBLE, `${label}: wind and crickets audible (RMS min ${f4(mn(log.slice(-10), 'wind'))}, last second)`);
  check(mx(log, 'music') < SILENT && !log.at(-1)?.playing, `${label}: no music (RMS max ${f4(mx(log, 'music'))})`);
}

/** Presence -> WARMING, talk, shout until FIGHT. Returns the fill hue measured. */
async function shoutStage(round, { talk = true } = {}) {
  const st0 = await page.evaluate(() => window.sim.state);
  if (st0 !== 'WARMING') { await cmd({ cmd: 'sensor', on: true }); }
  const dt = await waitState('WARMING', 3000);
  check(dt != null, `round ${round}: someone there -> WARMING (${st0} -> WARMING in ${dt?.toFixed(1) ?? '-'} s)`);
  const tW = await now();
  const fillHue = await page.evaluate(() => window.sim.brainLeds.r?.shout_fill_hue?.() ?? null);
  const endSec = await page.evaluate(() => window.sim.brainLeds.shoutEndSec());
  await sleep(2500);
  const t1 = await now(), fr = await frameStats(t1 - 1500, t1), log = await logSince(tW, t1);
  const hiF = fr.reduce((a, f) => (f.top > (a?.top ?? -1) ? f : a), null);
  // the empty bar in the SHOUT look (the lab look, every preset): the strip above 35 % dark (a spark or the head may light a few LEDs)
  const preset = await page.evaluate(() => window.sim.brainLeds.status().preset);
  check(fr.length > 20 && p90(fr.map((f) => f.above)) < 0.08, `round ${round}: the SHOUT look (${preset}) at an empty bar: the strip above 35 % dark (p90 ${(100 * p90(fr.map((f) => f.above))).toFixed(0)} % of LEDs lit there; highest lit LED ${(100 * (hiF?.top ?? 0)).toFixed(0)} %)`);
  if (VERBOSE || (hiF && hiF.top >= 0.35)) console.log(`   highest WARMING frame (LED 0 left, 5 LEDs per char): |${hiF?.art}| bar ${((hiF?.e ?? 0) * 100).toFixed(0)} %`);
  const breath = fr.filter((f) => f.uni && f.lit > 0.9).length;
  check(breath === 0, `round ${round}: the STANDBY breath is gone in WARMING (${breath} of ${fr.length} frames a lit uniform strip)`);
  check(mx(log.slice(-10), 'music') < SILENT && !log.at(-1).playing && !log.at(-1).jukebox, `round ${round}: no music in WARMING (RMS ${f4(mx(log.slice(-10), 'music'))}, jukebox ${log.at(-1).jukebox})`);
  note(`round ${round}: wind in WARMING`, `RMS ${f4(mx(log.slice(-5), 'wind'))}; the ambience fades it out from WARMING on (ambience_live.js)`);
  if (talk) {
    await voice(25);
    await sleep(5000);
    const l = await last();
    await voice(null);
    const e = l.shoutE ?? 0;
    check(e > 10 && e <= 150 + 1 && l.st === 'WARMING', `round ${round}: talking (25 dB, 5 s) moves the bar only up to the talk cap (${(e / 10).toFixed(1)} % of the bar, cap 15 %)`);
    await sleep(1500);
  }
  const tS = await now();
  await voice(45);
  const full = await waitState('FIGHT', 20000);
  await voice(null);
  const tF = (await logSince(tS, await now())).find((x) => x.st === 'FIGHT')?.t ?? (await now()); // the first sample in FIGHT
  check(full != null && full > 3 && full < 24, `round ${round}: shouting (45 dB) fills the bar -> FIGHT in ${full?.toFixed(1) ?? 'never'} s (spec: about 19.9 s at 30 dB and 10 s at 65 dB with energy_top_cost 7.5, plus the end sequence)`);
  const fr2 = (await frameStats(tS, tF)).filter((f) => f.st === 'WARMING' && f.e != null);
  const at = (lo, hi) => fr2.filter((f) => f.e >= lo && f.e < hi);
  const belowAt = (lo, hi) => { const x = at(lo, hi).map((f) => f.below).filter((v) => v != null); return x.length ? x.reduce((a, b) => a + b, 0) / x.length : null; };
  // the 95 % bin stops short of a full bar: with a full bar the end sequence plays (blackouts, fireworks) before FIGHT
  const lows = [[0.2, 0.3], [0.45, 0.55], [0.7, 0.8], [0.9, 0.995]].map(([a, b]) => belowAt(a, b));
  check(lows.every((x) => x != null && x > 0.9), `round ${round}: the bar fills bottom-up: the strip is lit from LED 0 to the fill line (share lit under the line at 25/50/75/95 % of the bar: ${lows.map((x) => (x == null ? '-' : `${(100 * x).toFixed(0)} %`)).join(' / ')})`);
  // the lab look (Yarden's values): a yellow fill (#ffd500, about 50 deg); above half a bar its colour cycle flashes the fill
  // through its other colours (green #40ff14 among them) for a share of the frames, yellow the rest
  const hueAt = (lo, hi) => { const x = at(lo, hi).map((f) => f.fillHue).filter((v) => v != null).sort((a, b) => a - b); return x.length ? x[Math.floor(x.length / 2)] : null; };
  const h25 = hueAt(0.2, 0.3), upper = at(0.65, 0.995).filter((f) => f.fillHue != null), cyc = upper.filter((f) => f.fillHue > 70).length;
  check(h25 != null && h25 > 30 && h25 < 65, `round ${round}: the fill is yellow (median fill hue ${h25?.toFixed(0)} deg at 25 % of the bar)`);
  check(cyc > 0.05 * upper.length, `round ${round}: the colour cycle shows above 65 % of the bar (${cyc} of ${upper.length} frames a greener fill)`);
  // the end sequence between the full bar and FIGHT (brain handle_energy_full): two whole-strip blackouts, then FIGHT after endSec
  const tFull = (await logSince(tS, tF + 1)).find((x) => (x.shoutE ?? 0) >= 999)?.t;
  const seq = (await frameStats(tFull ?? tF, tF)).filter((f) => f.st === 'WARMING');
  let blackouts = 0, wasDark = false;
  for (const f of seq) { const dark = f.lit === 0 && f.mean === 0; if (dark && !wasDark) blackouts++; wasDark = dark; }
  const wait = tFull != null ? (tF - tFull) / 1000 : null;
  check(wait != null && Math.abs(wait - endSec) < 0.6, `round ${round}: FIGHT starts after the end sequence (${wait?.toFixed(2) ?? '-'} s after the full bar; end sequence ${endSec.toFixed(2)} s)`);
  check(blackouts === 2, `round ${round}: the end sequence's blackouts (${blackouts} whole-strip dark runs between the full bar and FIGHT, expected 2; ${seq.length} frames)`);
  const h = at(0.4, 0.6).map((f) => f.fillHue).filter((v) => v != null);
  const seen = h.length ? h[Math.floor(h.length / 2)] : null;
  hues.push(fillHue);
  note(`round ${round}: fill hue`, `${fillHue?.toFixed(0) ?? '-'} deg set, ${seen?.toFixed(0) ?? '-'} deg measured on the strip at half a bar`);
  return tF;
}

async function fightStart(round, tF) {
  await sleep(2500);
  const t1 = await now(), log = await logSince(tF - 200, t1), fr = await frameStats(tF - 100, tF + 1500);
  const l = log.at(-1);
  check(mx(log.slice(-10), 'music') > AUDIBLE && l.playing && !l.paused, `round ${round}: fight music plays (${l.file}, RMS ${f4(mx(log.slice(-10), 'music'))})`);
  check(!l.candidate && !l.jukebox && !l.isolated, `round ${round}: an arena track, not the jukebox (candidate ${l.candidate}, jukebox ${l.jukebox}, isolated ${l.isolated})`);
  // the fight-start sound hits on the end sequence's fireball (after the blackouts), before FIGHT, and not again at FIGHT entry
  const endSec = await page.evaluate(() => window.sim.brainLeds.shoutEndSec()), seqLog = await logSince(tF - endSec * 1000 - 300, tF - 300);
  check(mx(seqLog, 'open') > AUDIBLE, `round ${round}: the fight-start sound with the end sequence's fireball (open bus peak ${f4(mx(seqLog, 'open'))} before FIGHT)`);
  const peak = fr.length ? Math.max(...fr.map((f) => f.lit)) : 0;
  check(peak > 0.6, `round ${round}: the fight-start explosion lights the strip (peak ${(100 * peak).toFixed(0)} % lit in the first 1.5 s)`);
  return l.file;
}

async function punchesStage(round) {
  const out = [];
  for (const p of [30, 55, 70, 90]) {
    const tp = await punchAt(p);
    await sleep(2400);
    const fr = await frameStats(tp, tp + 1300), lg = await logSince(tp, tp + 1300);
    // the rise: 100-500 ms after the hit (the flash first, the timing segment only after the rise and fall), its height = the solid run from LED 0 (frameStats `run`); beat lights are ducked to 10 %
    // (the punch flash and the echoes of a strong or festive punch are one colour on the whole strip: not the rise)
    const tops = fr.filter((f) => f.t > tp + 100 && f.t < tp + 500 && !f.uni).map((f) => f.run), means = fr.map((f) => f.mean);
    // flashes: local maxima of the mean brightness, each at least 15 % of the window's peak above the dip before it
    let peaks = 0, dip = Infinity; const pk = Math.max(...means, 1e-6);
    for (let i = 1; i < means.length - 1; i++) { dip = Math.min(dip, means[i]); if (means[i] >= means[i - 1] && means[i] > means[i + 1] && means[i] - dip > 0.15 * pk) { peaks++; dip = means[i]; } }
    out.push({ p, rise: Math.max(...tops), peaks, accent: lg.map((x) => x.accent).find((a) => a) ?? null, frames: fr.length });
    if (VERBOSE) console.log(`   punch ${p}: top ${(100 * Math.max(...tops)).toFixed(0)} %, flashes ${peaks}, accent ${out.at(-1).accent}, ${fr.length} frames`);
  }
  const by = Object.fromEntries(out.map((o) => [o.p, o]));
  check(by[30].rise < by[55].rise && by[55].rise < by[70].rise && by[70].rise <= by[90].rise + 0.02 && by[30].rise < 0.75, `round ${round}: a harder punch rises higher (top 30/55/70/90: ${out.map((o) => `${(100 * o.rise).toFixed(0)} %`).join(' / ')})`);
  check(by[90].accent === 'strong' && !by[30].accent && !by[55].accent && !by[70].accent, `round ${round}: the strong accent after the strong punch only (30/55/70/90: ${out.map((o) => o.accent ?? '-').join(' / ')})`);
  note(`round ${round}: brightness peaks in 1.3 s after each punch (flash, echoes, beat; coarse)`, `30/55/70/90: ${out.map((o) => o.peaks).join(' / ')}; the echo and spark counts are checked frame-exact in test/fight_stage.mjs and brain-rs stage_port`);
  const l = await last();
  check(l.punches === 4 && l.st === 'FIGHT', `round ${round}: 4 punches counted, still FIGHT (${l.punches}, ${l.st})`);
}

async function burstAndInactivity(round, { expectKo, burst = true }) {
  // a quick burst, then nobody punches: beat dance low between punches, higher right after the burst
  let lastP = await now();
  if (burst) for (const p of [60, 70, 65, 80, 60, 70]) { lastP = await punchAt(p); await sleep(300); }
  else lastP = await page.evaluate(() => performance.now() - (window.sim.info.timeSinceLastActivitySec ?? 0) * 1000);
  const tEndBurst = await now();
  const cool = await waitState('COOLDOWN', 20000);
  const tC = await now();
  const sinceLast = (tC - lastP) / 1000;
  await sleep(1200); // the end-of-game info arrives in a later frame than the first COOLDOWN one
  const log = await logSince(lastP, tC + 1500);
  const endInfo = log.filter((x) => x.reason).at(-1) ?? log.at(-1);
  check(cool != null && sinceLast > 11.5 && sinceLast < 14, `round ${round}: no punches -> COOLDOWN ${sinceLast.toFixed(1)} s after the last punch (spec 12 s; reason ${endInfo.reason})`);
  check(endInfo.reason === 'InactivityTimeout', `round ${round}: ended by inactivity (${endInfo.reason}; ${endInfo.summary})`);
  // the warning starts when 5 s are left of the 12 s, i.e. 7 s after the last punch (the end itself comes on the 1 s monitor tick, 12-13 s)
  const quiet = log.filter((x) => x.t > lastP + 1000 && x.t < lastP + 6700 && x.st === 'FIGHT'), warn = log.filter((x) => x.t >= lastP + 7000 && x.t < tC - 300 && x.st === 'FIGHT');
  check(mx(quiet, 'heart') < SILENT && mx(warn, 'heart') > AUDIBLE, `round ${round}: the heartbeat only in the last 5 s (RMS before ${f4(mx(quiet, 'heart'))}, last 5 s peak ${f4(mx(warn, 'heart'))})`);
  const fr = await frameStats(lastP, tC);
  const after = fr.filter((f) => f.t > tEndBurst + 200 && f.t < tEndBurst + 1500).map((f) => f.lit), rest = fr.filter((f) => f.t > lastP + 4000 && f.t < tC - 500).map((f) => f.lit);
  check(rest.length > 50 && p90(rest) < 0.5, `round ${round}: between punches the beat dance stays low (p90 lit ${p90(rest).toFixed(2)} of the strip)`);
  if (burst) check(after.length > 10 && p90(after) > p90(rest) + 0.1, `round ${round}: right after a burst the dance reaches higher (p90 lit ${p90(after).toFixed(2)} vs ${p90(rest).toFixed(2)} at rest)`);
  if (!expectKo) {
    await sleep(2000);
    const l2 = await logSince(tC, tC + 2000);
    check(mx(l2, 'defeat') > AUDIBLE, `round ${round}: game over without a K.O.: the defeat stinger (peak ${f4(mx(l2, 'defeat'))})`);
  }
  return tC;
}

async function cooldownStage(round, tC0, { expectKo, presentAfter = true }) {
  await page.waitForFunction(() => window.sim.state !== 'COOLDOWN', null, { timeout: 60000 }).catch(() => {});
  const all = await logSince(tC0 - 3000, await now());
  const tC = all.find((x) => x.st === 'COOLDOWN')?.t ?? tC0, tA = all.find((x) => x.t > tC && x.st !== 'COOLDOWN')?.t ?? (await now());
  await sleep(1500);
  const log = await logSince(tC, tA + 1500), cool = log.filter((x) => x.st === 'COOLDOWN');
  // in game time (the sim clock: a slow page under PC load stretches real time, the game clock check below reports that)
  const simAt = (t) => all.reduce((a, x) => (Math.abs(x.t - t) < Math.abs(a.t - t) ? x : a), all[0]).sim;
  const dur = (tA - tC) / 1000, simDur = simAt(tA) - simAt(tC), cfgCool = await page.evaluate(() => window.sim.cfg.cooldown_duration_sec);
  check(Math.abs(simDur - cfgCool) < 1.0, `round ${round}: cooldown lasts ${simDur.toFixed(1)} s of game time, ${dur.toFixed(1)} s real (setting ${cfgCool} s)`);
  const late = cool.filter((x) => x.t > tC + 6000);
  check(late.length && mx(late, 'music') < SILENT && late.every((x) => !x.playing), `round ${round}: music silent and stopped from 6 s into the cooldown (RMS ${f4(mx(late, 'music'))}, playing ${late.at(-1)?.playing})`);
  if (expectKo) { // the fade time and the wind's way back are the phone's tunables (cooldown_music_fade_sec, wind_return_sec)
    const fade = await page.evaluate(() => window.sim.cfg.cooldown_music_fade_sec), back = await page.evaluate(() => window.sim.cfg.wind_return_sec);
    const at1 = cool.filter((x) => x.t > tC + 300 && x.t < tC + 1000 * fade * 0.5), atEnd = cool.filter((x) => x.t > tC + 1000 * (fade + 0.7) && x.t < tC + 1000 * (fade + 1.5));
    check(mx(at1, 'music') > AUDIBLE && mx(atEnd, 'music') < SILENT, `round ${round}: after a K.O. the music fades out over the fade-out setting (${fade} s: RMS in its first half ${f4(mx(at1, 'music'))}, just after it ${f4(mx(atEnd, 'music'))})`);
    const wind = cool.filter((x) => x.t > tC + 1000 * (back + 0.5) && x.t < tC + 1000 * (back + 2));
    check(mn(wind, 'wind') > AUDIBLE, `round ${round}: the wind is back after its setting (${back} s; RMS min ${f4(mn(wind, 'wind'))} from ${back + 0.5} s)`);
  }
  const end = cool.filter((x) => x.left != null && x.left <= 3);
  check(end.length && mn(end, 'wind') > AUDIBLE, `round ${round}: the wind is back by the end of the cooldown (last 3 s RMS min ${f4(mn(end, 'wind'))})`);
  const fr = (await frameStats(tC, tA)).filter((f) => f.st === 'COOLDOWN');
  const early = fr.filter((f) => f.t < tC + 5000).map((f) => f.mean), lateF = fr.filter((f) => f.t > tA - 5000).map((f) => f.mean);
  const avg = (v) => (v.length ? v.reduce((a, b) => a + b, 0) / v.length : 0);
  check(early.length && lateF.length && avg(lateF) < avg(early), `round ${round}: the strip fades over the cooldown (mean brightness ${avg(early).toFixed(3)} -> ${avg(lateF).toFixed(3)})`);
  const after = log.filter((x) => x.t > tA);
  check(after.length && mx(after, 'music') < SILENT && after.every((x) => !x.playing && !x.jukebox), `round ${round}: no music after the cooldown (${after.at(-1)?.st})`);
  if (presentAfter) check(after.at(-1)?.st === 'WARMING', `round ${round}: still present -> back to WARMING after the cooldown (${log.filter((x) => x.t > tA - 300).map((x) => x.st).filter((s, i, a) => s !== a[i - 1]).join(' -> ')}); spec: COOLDOWN -> IDLE -> WARMING at once`);
}

// ================================================================= the rehearsal
try {
  stage = '0 boot';
  await sleep(3000); // the first samples (and what the page made by itself at boot)
  const boot = await last();
  check(boot.ctx !== 'none', `the engine has an AudioContext right after boot (${boot.ctx})`);
  check(['IDLE', 'SUSPENDED'].includes(boot.st), `the engine boots into the empty arena (${boot.st})`);
  check(!boot.jukebox && !boot.isolated && !boot.musicOnly && !boot.force, `no isolation at boot (jukebox ${boot.jukebox}, Music only ${boot.musicOnly}, isolated ${boot.isolated}, force ${JSON.stringify(boot.force)})`);

  stage = '1 empty arena';
  await cmd({ cmd: 'sensor', on: false });
  await emptyArena('start');

  stage = '2-4 shout';
  const tF1 = await shoutStage(1);
  stage = '5 fight start';
  const song1 = await fightStart(1, tF1);
  stage = '6 punches';
  await punchesStage(1);
  stage = '7-8 inactivity';
  const tC1 = await burstAndInactivity(1, { expectKo: false });
  stage = '9-10 cooldown';
  await cooldownStage(1, tC1, { expectKo: false });

  stage = '11 round 2';
  const r2 = await last();
  check(r2.st === 'WARMING' && (r2.shoutE ?? 0) < 160 && r2.kos === 0 && !r2.playing && !r2.jukebox && !r2.musicOnly && !r2.force,
    `the second round starts clean (state ${r2.st}, bar ${((r2.shoutE ?? 0) / 10).toFixed(0)} %, K.O.s ${r2.kos}, music ${r2.playing}, jukebox ${r2.jukebox}, Music only ${r2.musicOnly}, force ${JSON.stringify(r2.force)})`);
  await cmd({ cmd: 'tunable', key: 'shadow_hp', value: 60 }); // a quick K.O. (the phone's Shadow health)
  const tF2 = await shoutStage(2, { talk: false });
  // the lab SHOUT look has one fixed palette (Yarden's values, 6.12), no per-session hue (shout_fill_hue -1); the older look's
  // per-session hue rotation is checked only when that look is on
  if (hues.every((h) => h != null && h >= 0)) check(hueDist(hues[0], hues[1]) >= 60, `round 2 has a clearly new fill hue (${hues.map((h) => h?.toFixed(0)).join(' -> ')} deg)`);
  else note('round 2 fill hue', `the lab SHOUT look: one palette, no per-session hue (${hues.join(', ')})`);
  const song2 = await fightStart(2, tF2);
  note('fight tracks', `${song1} -> ${song2}`);
  const g2 = await page.evaluate(() => ({ punches: window.sim.arena.currentSessionPunches, kos: window.sim.game.kos, round: window.sim.game.round, hp: window.sim.game.hp, maxHp: window.sim.game.maxHp }));
  check(g2.punches === 0 && g2.kos === 0 && g2.round === 1 && g2.maxHp === 60, `FIGHT 2 counters reset (punches ${g2.punches}, K.O.s ${g2.kos}, round ${g2.round}, shadow ${g2.hp}/${g2.maxHp} HP)`);
  const tK = await now();
  for (let i = 0; i < 4; i++) { await cmd({ cmd: 'punch', power: 90 }); await sleep(400); }
  await sleep(2500);
  const lk = await logSince(tK, await now());
  check(lk.at(-1).kos >= 1 && mx(lk, 'victory') === 0, `a K.O.: no victory fanfare (K.O.s ${lk.at(-1).kos}, victory bus peak ${f4(mx(lk, 'victory'))})`);
  await page.waitForFunction(() => window.sim.game.respawnAt == null, null, { timeout: 15000 }).catch(() => {});
  await cmd({ cmd: 'tunable', key: 'shadow_hp', value: 900 });
  // the cooldown's own timings from the phone (defaults 4 s and 8 s): checked in this round's cooldown
  await cmd({ cmd: 'tunables', values: { cooldown_music_fade_sec: 2, wind_return_sec: 3 } });
  const tC2 = await burstAndInactivity(2, { expectKo: true, burst: false }); // no burst: the round-2 shadow (78 HP) would fall again and the finale pauses the clock
  await cooldownStage(2, tC2, { expectKo: true });
  await cmd({ cmd: 'tunables', values: { cooldown_music_fade_sec: 4, wind_return_sec: 8 } });

  stage = '12 time up';
  await cmd({ cmd: 'tunable', key: 'fight_duration_sec', value: 10 });
  await cmd({ cmd: 'tunable', key: 'synth_shout_db', value: 65 });
  const tF3 = await shoutStage(3, { talk: false });
  for (let i = 0; i < 7; i++) { if ((await page.evaluate(() => window.sim.state)) !== 'FIGHT') break; await cmd({ cmd: 'punch', power: 50 + 5 * i }); await sleep(2000); }
  const cool3 = await waitState('COOLDOWN', 8000);
  const l3 = await last(), tC3 = (await logSince(tF3, await now())).find((x) => x.st === 'COOLDOWN')?.t ?? (await now());
  check(cool3 != null && l3.reason === 'TimeElapsed' && (tC3 - tF3) / 1000 > 9.5 && (tC3 - tF3) / 1000 < 11.5, `time up: FIGHT ends at the fight length (10 s) while punching (${((tC3 - tF3) / 1000).toFixed(1)} s after the full bar, ${l3.reason}; ${l3.summary})`);
  await cmd({ cmd: 'tunable', key: 'fight_duration_sec', value: 180 });
  await cmd({ cmd: 'tunable', key: 'synth_shout_db', value: 45 });
  await cooldownStage(3, tC3, { expectKo: false });

  stage = '12b picks';
  { // every flow switch is a pick: a change shows as unsaved, the phone's Revert puts the saved picks back
    await cmd({ cmd: 'prefs', set: { koEnds: true, fixRearm: false } });
    await cmd({ cmd: 'tunables', values: { cooldown_music_fade_sec: 6, wind_return_sec: 5 } });
    await sleep(400);
    const d = await page.evaluate(() => window.sim.engine.snapshot().picks.dirty.map((x) => x.key));
    check(['koEnds', 'fixRearm', 'cooldown_music_fade_sec', 'wind_return_sec'].every((k) => d.includes(k)), `game-flow switches and cooldown timings are tracked by the picks (unsaved: ${d.join(', ')})`);
    await cmd({ cmd: 'picks_revert' });
    await sleep(400);
    const after = await page.evaluate(() => ({ d: window.sim.engine.snapshot().picks.dirty.map((x) => x.key), p: window.sim.engine.snapshot().prefs, fade: window.sim.cfg.cooldown_music_fade_sec }));
    check(after.d.length === 0 && after.p.koEnds === false && after.p.fixRearm === true && after.fade === 4, `Revert puts them back (unsaved now: ${after.d.join(', ') || 'none'}; K.O. ends ${after.p.koEnds}, re-arm ${after.p.fixRearm}, fade ${after.fade} s)`);
  }

  stage = '13 player leaves';
  await cmd({ cmd: 'sensor', on: false });
  await emptyArena('end');
  const fin = await page.evaluate(() => ({ cfg: { fight_duration_sec: window.sim.cfg.fight_duration_sec, shadow_hp: window.sim.cfg.shadow_hp }, picks: window.sim.engine.snapshot().picks }));
  check(fin.cfg.fight_duration_sec === 180 && fin.cfg.shadow_hp === 900, `the rehearsal's own changes are undone (fight ${fin.cfg.fight_duration_sec} s, shadow ${fin.cfg.shadow_hp} HP)`);
  note('values that differ from the picks after the rehearsal', `${fin.picks?.dirtyN ?? '?'}: ${(fin.picks?.dirty ?? []).map((d) => `${d.key} ${d.from} -> ${d.to}`).join(', ') || 'none'} (synth_shout_db is the SHOUT button's loudness)`);
} catch (e) {
  check(false, `the script stopped: ${e.message.split('\n')[0]}`);
}
stage = 'all';
{ // the game clock (sim time, advanced per animation frame with dt capped at 0.1 s) must keep up with real time: a slow or
  // stalled page stretches every timer (fight length, inactivity, cooldown)
  const lg = await page.evaluate(() => window.__log.filter((_, i) => i % 10 === 0).slice(10)); // from 10 s after boot
  let worst = { rate: Infinity }; let fpsMin = Infinity;
  for (let i = 1; i < lg.length; i++) { const dt = (lg[i].t - lg[i - 1].t) / 1000; if (dt <= 0) continue; const rate = (lg[i].sim - lg[i - 1].sim) / dt, fps = (lg[i].raf - lg[i - 1].raf) / dt; if (rate < worst.rate) worst = { rate, at: (lg[i].t - lg[0].t) / 1000, st: lg[i].st }; fpsMin = Math.min(fpsMin, fps); }
  const tot = (lg.at(-1).sim - lg[0].sim) / ((lg.at(-1).t - lg[0].t) / 1000);
  const { loadavg } = await import('os');
  check(tot > 0.97, `the game clock keeps real time (overall ${tot.toFixed(3)}x, worst second ${worst.rate.toFixed(2)}x at ${worst.at?.toFixed(0)} s in ${worst.st}; page frames min ${fpsMin.toFixed(0)}/s; PC load ${loadavg().map((x) => x.toFixed(1)).join(' ')})`);
}
check(!pageErrors.length, `no page errors${pageErrors.length ? `: ${pageErrors.slice(0, 2).join(' | ')}` : ''}`);
check(!engineErrors.length, `no engine errors${engineErrors.length ? `: ${engineErrors.slice(0, 3).join(' | ')}` : ''}`);
check(!phoneErrors.length, `every phone command reached the engine${phoneErrors.length ? `: ${phoneErrors.slice(0, 3).join(' | ')}` : ''}`);
clearInterval(shoutTimer);
phone.close();
if (VERBOSE) for (const j of journal) console.log(`   journal ${j}`);
await browser.close();
stopBridge();

// ---------------------------------------------------------------- the per-stage table
const stages = [...new Set(rows.map((r) => r.stage))];
console.log('\nStage               | pass | fail | notes');
console.log('--------------------|------|------|------');
for (const s of stages) {
  const r = rows.filter((x) => x.stage === s);
  console.log(`${s.padEnd(20)}| ${String(r.filter((x) => x.ok === true).length).padStart(4)} | ${String(r.filter((x) => x.ok === false).length).padStart(4)} | ${r.filter((x) => x.ok === false).map((x) => x.what).join('; ')}`);
}
const fails = rows.filter((r) => r.ok === false).length;
console.log(fails ? `${fails} PROBLEMS` : 'NO PROBLEMS');
process.exit(fails ? 1 : 0);
