// Edge cases of the game flow on the PC engine that rehearsal_e2e.mjs does not walk (same harness: a headless engine page
// with its own test bridge, the phone's commands over /live/ws, LED frames and audio buses measured):
//   a  the player leaves in the middle of FIGHT: the music does not play on into the empty arena, wind and the standby breath return
//   b  the player leaves during COOLDOWN (K.O. fade path): the music still ends within ~6 s, no stuck state, breath + wind after
//   c  shouts and punches during COOLDOWN are ignored (no state change, nothing counted); punches in WARMING add nothing to the SHOUT bar
//   d  talking (25 dB) for 15 s never lifts the bar above the talk cap and the arena stays in WARMING
//   e  a cooldown shorter than the 4 s music fade (3 s): nothing is left playing when WARMING starts
//   f  "knocking out ends the fight" (prefs koEnds): a K.O. ends the fight to COOLDOWN, the music fades out over 4 s
//   g  two fights back to back: a different track from its section start, FIGHT counters reset
//   h  every tunable and pref the script changed is back at its boot value
// Run (starts its own test bridge on a free port unless LIVE_URL is given; never :8091):
//   PLAYWRIGHT_CORE=... CHROMIUM=/usr/bin/chromium node simulator/web/test/rehearsal_edge_e2e.mjs
// Needs the untracked music/*.mp3 (a worktree: hardlink them in). About 6 minutes. VERBOSE=1 prints the game journal.
// A bug this still misses: the PC's real speaker output and the real WLED strip; only the page's own audio buses and the
// frames it sends to the bridge are measured. The punch sound in COOLDOWN and WARMING still plays (landPunch); only the counting is asserted.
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
      ct: s.playlist.audio.currentTime, segStart: s.playlist.segment()?.start ?? null, hp: g.hp, maxHp: g.maxHp, combo: g.combo, shouts: g.shouts, fightE: i.fightEnergy ?? null, playing: !!s.playlist.playing, paused: s.playlist.audio.paused, file: s.playlist.current?.file ?? null, candidate: !!s.playlist.current?.candidate,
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
    const d = f.d, n = d.length / 3; let lit = 0, top = -1, top40 = -1, sum = 0, R = 0, G = 0, B = 0, art = '', above = 0;
    for (let i = 0; i < n; i++) { const r = d[i * 3], g = d[i * 3 + 1], bl = d[i * 3 + 2], m = Math.max(r, g, bl); sum += r + g + bl; R += r; G += g; B += bl; if (m > 25) { lit++; top = i; if (i >= n * 0.35) above++; } if (m > 40) top40 = i; }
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
    return { t: f.t, st: f.st, e: f.e, n, lit: lit / n, top: top / n, top40: top40 / n, above: above / n, mean: sum / (n * 3 * 255), R, G, B, fillHue: hue(fr, fg, fb), white: wn ? white / wn : null, below, art };
  });
}, [t0, t1]);
const p90 = (v) => { const s = [...v].sort((a, b) => a - b); return s[Math.floor(0.9 * (s.length - 1))] ?? 0; };
const hueDist = (a, b) => (a == null || b == null ? null : Math.min(Math.abs(a - b), 360 - Math.abs(a - b)));

// ---------------------------------------------------------------- the phone: commands through the bridge, as the panel sends them
const PROTO = Number(/export const REMOTE_PROTO = (\d+)/.exec(readFileSync(`${REPO}simulator/web/js/live.js`, 'utf8'))?.[1] ?? 0); // the bridge refuses old pages
const phone = new WebSocket(`${BASE.replace(/^http/, 'ws')}live/ws${PROTO ? `?proto=${PROTO}` : ''}`);
const phoneErrors = []; let engineState = {};
phone.onmessage = (ev) => {
  if (typeof ev.data !== 'string') return;
  try { const m = JSON.parse(ev.data); if (m.type === 'cmd_result' && !m.ok) phoneErrors.push(`${m.cmd}: ${m.error}`); if (m.type === 'engine_state') Object.assign(engineState, m); } catch { /* not JSON */ }
};
await new Promise((res, rej) => { phone.onopen = res; phone.onerror = () => rej(new Error('phone socket did not open')); });
const cmd = async (m) => { phone.send(JSON.stringify({ type: 'cmd', ...m })); await sleep(120); };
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


// ---------------------------------------------------------------- helpers copied from rehearsal_e2e.mjs
async function emptyArena(label) {
  await sleep(6000);
  const t1 = await now(), log = await logSince(t1 - 5000, t1), fr = await frameStats(t1 - 5000, t1);
  const st = log.at(-1)?.st;
  check(['IDLE', 'SUSPENDED'].includes(st), `${label}: the arena is empty (state ${st})`);
  const G = fr.reduce((a, f) => a + f.G, 0), R = fr.reduce((a, f) => a + f.R, 0), B = fr.reduce((a, f) => a + f.B, 0), means = fr.map((f) => f.mean);
  // standby is Yarden's lab breath since 6.12 (hue 138: green, blue about a third of it, no red)
  check(fr.length > 20 && G > 0 && R < 0.05 * G && B < 0.6 * G, `${label}: the strip is the green standby breath (red ${(100 * R / Math.max(1, G)).toFixed(1)} % and blue ${(100 * B / Math.max(1, G)).toFixed(1)} % of green, ${fr.length} frames)`);
  const lo = Math.min(...means), hi = Math.max(...means);
  check(hi > 0.02 && hi > 1.3 * lo, `${label}: the breath breathes (mean brightness ${lo.toFixed(3)} .. ${hi.toFixed(3)} over 5 s)`);
  check(log.length && log.at(-1).ctx === 'running', `${label}: the engine's AudioContext runs (${log.at(-1)?.ctx})`);
  // The wind is one seeded 60 s loop with gusts: its RMS at 10 Hz swings 0.009 .. 0.06 at full level (measured 7.12 over 2 loops,
  // 1309 samples, median 0.037). The lowest single second (min of 10 samples) is 0.0094, below AUDIBLE, so a min over the last second
  // fails whenever the check lands in a trough (the loop phase depends on how long the earlier stages ran: 0.0092 at 40a55df,
  // 0.040 at d47d3ae, 0.031 at 4829c2f). The mean over the last 3 s never drops below 0.026 in the loop (2.6x the threshold).
  const w3 = log.slice(-30).map((x) => x.a.wind ?? 0), wMean = w3.reduce((a, b) => a + b, 0) / Math.max(1, w3.length);
  check(w3.length >= 25 && wMean > AUDIBLE, `${label}: wind and crickets audible (RMS mean ${f4(wMean)} over the last 3 s, loop minimum 0.026)`);
  check(mx(log, 'music') < SILENT && !log.at(-1)?.playing, `${label}: no music (RMS max ${f4(mx(log, 'music'))})`);
}
async function cooldownStage(round, tC0, { expectKo, presentAfter = true }) {
  await page.waitForFunction(() => window.sim.state !== 'COOLDOWN', null, { timeout: 60000 }).catch(() => {});
  const all = await logSince(tC0 - 3000, await now());
  const tC = all.find((x) => x.st === 'COOLDOWN')?.t ?? tC0, tA = all.find((x) => x.t > tC && x.st !== 'COOLDOWN')?.t ?? (await now());
  await sleep(1500);
  const log = await logSince(tC, tA + 1500), cool = log.filter((x) => x.st === 'COOLDOWN');
  const dur = (tA - tC) / 1000, cfgCool = await page.evaluate(() => window.sim.cfg.cooldown_duration_sec);
  check(Math.abs(dur - cfgCool) < 1.6, `round ${round}: cooldown lasts ${dur.toFixed(1)} s (setting ${cfgCool} s)`);
  const late = cool.filter((x) => x.t > tC + 6000);
  check(late.length && mx(late, 'music') < SILENT && late.every((x) => !x.playing), `round ${round}: music silent and stopped from 6 s into the cooldown (RMS ${f4(mx(late, 'music'))}, playing ${late.at(-1)?.playing})`);
  if (expectKo) {
    const at1 = cool.filter((x) => x.t > tC + 800 && x.t < tC + 1500), at5 = cool.filter((x) => x.t > tC + 4500 && x.t < tC + 5500);
    check(mx(at1, 'music') > AUDIBLE && mx(at5, 'music') < mx(at1, 'music') * 0.3, `round ${round}: after a K.O. the music fades out over the first 4 s (RMS at 1 s ${f4(mx(at1, 'music'))}, at 5 s ${f4(mx(at5, 'music'))})`);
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

// ---------------------------------------------------------------- edge-case helpers
const stateNow = () => page.evaluate(() => window.sim.state);
const gameNow = () => page.evaluate(() => { const s = window.sim; return { st: s.state, punches: s.arena.currentSessionPunches, kos: s.game.kos, round: s.game.round, hp: s.game.hp, maxHp: s.game.maxHp, combo: s.game.combo, shoutE: s.info.shoutEnergy ?? null, fightE: s.info.fightEnergy ?? null, reason: s.arena.lastEndReason, left: s.info.cooldownRemainingSec ?? null }; });
/** first sample time after which every later sample satisfies `ok` (null if the last one does not) */
const settledAt = (log, ok) => { let t = null; for (const x of log) { if (ok(x)) { if (t == null) t = x.t; } else t = null; } return t; };
const silentStopped = (x) => (x.a.music ?? 0) < SILENT && !x.playing;
const sec = (a, b) => ((b - a) / 1000).toFixed(1);
const setPref = (k, v) => cmd({ cmd: 'prefs', set: { [k]: v } });
const tun = (key, value) => cmd({ cmd: 'tunable', key, value });
/** the phone's presence switch off, and wait for the empty arena (a jump to IDLE if the state machine holds on) */
async function toEmpty() {
  clearInterval(shoutTimer); shoutTimer = null;
  await cmd({ cmd: 'sensor', on: false });
  if (await waitState(['IDLE', 'SUSPENDED'], 8000) == null) { note('toEmpty: the sensor off did not empty the arena, jumping to IDLE', await stateNow()); await cmd({ cmd: 'jump', state: 'IDLE' }); await waitState(['IDLE', 'SUSPENDED'], 5000); }
  await sleep(500);
}
/** presence, then a loud voice until FIGHT; returns the time (page clock) of the first FIGHT sample and the track playing 2.5 s later */
async function toFight(db = 65) {
  const st0 = await stateNow();
  if (st0 !== 'WARMING') await cmd({ cmd: 'sensor', on: true });
  const w = await waitState('WARMING', 4000);
  if (w == null) throw new Error(`no WARMING after the sensor on (state ${await stateNow()})`);
  await sleep(300);
  const tS = await now();
  await voice(db);
  const f = await waitState('FIGHT', 25000);
  await voice(null);
  if (f == null) throw new Error(`no FIGHT after the shout (state ${await stateNow()})`);
  const tF = (await logSince(tS, await now())).find((x) => x.st === 'FIGHT')?.t ?? (await now());
  await sleep(2500);
  return { tF, l: await last() };
}
/** wait for a state in the page's own sample log; returns the first sample in it at or after `since` */
async function waitSample(pred, ms, since) {
  const t = Date.now();
  for (;;) { const x = (await logSince(since)).find(pred); if (x) return x; if (Date.now() - t > ms) return null; await sleep(100); }
}
const KO_PUNCHES = async (n = 4) => { for (let i = 0; i < n; i++) { await cmd({ cmd: 'punch', power: 90 }); await sleep(400); } };
const DEFAULTS = await page.evaluate(() => ({ cfg: JSON.parse(JSON.stringify(window.sim.cfg)), prefs: window.sim.engine.snapshot().prefs }));

try {
  stage = '0 boot';
  await sleep(3000);
  await cmd({ cmd: 'sensor', on: false });
  await toEmpty();

  // ------------------------------------------------------------ a) the player leaves in the middle of FIGHT
  stage = 'a leave in FIGHT';
  {
    const { tF, l } = await toFight();
    check(l.st === 'FIGHT' && l.playing && mx([l], 'music') > AUDIBLE, `a fight is on with music (${l.file}, RMS ${f4(mx([l], 'music'))})`);
    await cmd({ cmd: 'punch', power: 60 }); await sleep(600);
    const tL = await now();
    await cmd({ cmd: 'sensor', on: false });
    const idle = await waitSample((x) => x.t > tL && x.st !== 'FIGHT', 30000, tL);
    const log = await logSince(tL, await now());
    const trace = log.map((x) => x.st).filter((s, i, a) => s !== a[i - 1]).join(' -> ');
    note('state after the player left', `${trace}; left FIGHT ${idle ? sec(tL, idle.t) : 'never (30 s)'} s after the sensor went off`);
    await sleep(8000);
    const log2 = await logSince(tL, await now());
    const quiet = settledAt(log2, silentStopped);
    check(quiet != null && (quiet - tL) / 1000 <= 6, `the fight music does not play on into the empty arena: silent and stopped ${quiet ? sec(tL, quiet) : 'never'} s after the player left (limit 6 s; state trace ${trace})`);
    const tI = (await waitSample((x) => x.t > tL && ['IDLE', 'SUSPENDED'].includes(x.st), 45000, tL))?.t;
    check(tI != null, `the arena reaches the empty state (${tI ? sec(tL, tI) : 'never'} s after leaving)`);
    await emptyArena('a after leaving FIGHT');
    const lg = await logSince(tL, await now());
    const wind = settledAt(lg.filter((x) => x.t > tL), (x) => (x.a.wind ?? 0) > AUDIBLE);
    note('wind back in', wind ? `${sec(tL, wind)} s after the player left` : 'not audible at the end');
  }

  // ------------------------------------------------------------ b) the player leaves during COOLDOWN (K.O. fade path)
  stage = 'b leave in COOLDOWN';
  await setPref('koEnds', true); await tun('shadow_hp', 60);
  {
    await toEmpty();
    const { tF, l } = await toFight();
    check(l.playing && mx([l], 'music') > AUDIBLE, `a fight is on with music (${l.file})`);
    await KO_PUNCHES();
    const cd = await waitSample((x) => x.st === 'COOLDOWN', 25000, tF);
    check(cd != null, `a K.O. with "knocking out ends the fight" on ends in COOLDOWN (${cd ? sec(tF, cd.t) : 'never'} s after FIGHT start; reason ${(await last()).reason})`);
    if (cd) {
      await sleep(1000);
      const mid = (await last());
      const tL = await now();
      await cmd({ cmd: 'sensor', on: false });
      await sleep(8000);
      const log = await logSince(cd.t, await now());
      check(mid.a.music > AUDIBLE && mid.playing, `precondition: the K.O. fade is still audible when the player leaves (music RMS ${f4(mid.a.music)}, playing ${mid.playing})`);
      const quiet = settledAt(log, silentStopped);
      check(quiet != null && (quiet - cd.t) / 1000 <= 6.5, `the music still ends after the player left at ~1 s of the cooldown: silent and stopped ${quiet ? sec(cd.t, quiet) : 'never'} s into the cooldown (limit ~6 s; music RMS when leaving ${f4(mid.a.music)})`);
      const tI = (await waitSample((x) => x.t > tL && ['IDLE', 'SUSPENDED'].includes(x.st), 45000, tL))?.t;
      const trace = (await logSince(cd.t, await now())).map((x) => x.st).filter((s, i, a) => s !== a[i - 1]).join(' -> ');
      check(tI != null, `no stuck state: the empty arena comes back (${tI ? sec(tL, tI) : 'never'} s after leaving; ${trace})`);
      await emptyArena('b after leaving COOLDOWN');
    }
  }

  // ------------------------------------------------------------ f) a K.O. ends the fight (koEnds on), the full 30 s cooldown with the player present
  stage = 'f KO ends fight';
  {
    await toEmpty();
    check((await page.evaluate(() => window.sim.engine.snapshot().prefs)).koEnds === true, 'the pref koEnds is on in the engine (prefs echo)');
    const { tF, l } = await toFight();
    const f1 = l.file;
    await KO_PUNCHES();
    const cd = await waitSample((x) => x.st === 'COOLDOWN', 25000, tF);
    const g = await gameNow();
    check(cd != null && g.reason === 'KnockOut' && g.kos >= 1, `the K.O. ends the fight: COOLDOWN ${cd ? sec(tF, cd.t) : 'never'} s after FIGHT start, reason ${g.reason}, K.O.s ${g.kos}`);
    const aft = await logSince(tF, await now());
    // no victory fanfare since 6.12 (rehearsal_e2e: "a K.O.: no victory fanfare"), and no defeat stinger either
    check(mx(aft, 'victory') < SILENT && mx(aft.filter((x) => x.t > (cd?.t ?? 0)), 'defeat') < AUDIBLE, `no victory fanfare (${f4(mx(aft, 'victory'))}), no defeat stinger (${f4(mx(aft.filter((x) => x.t > (cd?.t ?? 0)), 'defeat'))})`);
    if (cd) await cooldownStage('f', cd.t, { expectKo: true, presentAfter: true });
  }
  await setPref('koEnds', false);
  await sleep(300);
  check((await page.evaluate(() => window.sim.engine.snapshot().prefs)).koEnds === false, 'koEnds is back off in the engine');

  // ------------------------------------------------------------ c) shouts and punches during COOLDOWN and WARMING; d) talking
  stage = 'c cooldown ignores';
  await setPref('koEnds', true);
  {
    await toEmpty();
    const { tF } = await toFight();
    await KO_PUNCHES();
    const cd = await waitSample((x) => x.st === 'COOLDOWN', 25000, tF);
    if (!cd) throw new Error('no COOLDOWN for the cooldown-ignores check');
    await sleep(2500);
    const before = await gameNow(), tB = await now();
    // a loud shout for 3 s, then 5 hard punches, 2 s of rest
    await voice(65); await sleep(3000); await voice(null);
    for (let i = 0; i < 5; i++) { await cmd({ cmd: 'punch', power: 95 }); await sleep(300); }
    await sleep(1500);
    const after = await gameNow(), tA = await now();
    const log = await logSince(tB, tA);
    const trace = log.map((x) => x.st).filter((s, i, a) => s !== a[i - 1]).join(' -> ');
    check(trace === 'COOLDOWN' && after.st === 'COOLDOWN', `shouts and punches in COOLDOWN change no state (${trace}; 3 s voice at 65 dB, 5 punches at 95)`);
    check(after.punches === before.punches && after.hp === before.hp && after.kos === before.kos && after.round === before.round && after.combo === before.combo,
      `no punch is counted or scored in COOLDOWN (punches ${before.punches} -> ${after.punches}, K.O.s ${before.kos} -> ${after.kos}, HP ${before.hp} -> ${after.hp}, combo ${after.combo})`);
    check(after.shoutE == null && after.fightE == null, `no bar exists in COOLDOWN, nothing fills (shout bar ${after.shoutE}, fight bar ${after.fightE})`);
    const lefts = log.map((x) => x.left).filter((v) => v != null);
    check(lefts.length > 20 && lefts.every((v, i) => i === 0 || v <= lefts[i - 1] + 0.05), `the cooldown clock is not disturbed (remaining ${lefts[0]?.toFixed(1)} -> ${lefts.at(-1)?.toFixed(1)} s, never up)`);
    note('punch sound in COOLDOWN', `punch bus peak ${f4(mx(log, 'punch'))} (the punch sound and the page scene react, nothing is counted: main.js landPunch)`);

    // wait for the end of the cooldown: the player is present, so WARMING
    const w = await waitSample((x) => x.st === 'WARMING', 40000, tA);
    check(w != null, `after the cooldown the arena is in WARMING (${w ? sec(tA, w.t) : 'never'} s later)`);
    if (w) {
      await sleep(1500);
      const w0 = await gameNow();
      check((w0.shoutE ?? 0) < 5, `the 3 s shout during COOLDOWN left nothing in the SHOUT bar for the next WARMING (bar ${((w0.shoutE ?? 0) / 10).toFixed(1)} % when WARMING came)`);
      for (let i = 0; i < 6; i++) { await cmd({ cmd: 'punch', power: 95 }); await sleep(300); }
      await sleep(1000);
      const w1 = await gameNow();
      const lw = await logSince(w.t, await now());
      check(w1.st === 'WARMING' && (w1.shoutE ?? 0) <= (w0.shoutE ?? 0) + 5, `punches in WARMING add nothing to the SHOUT bar (bar ${((w0.shoutE ?? 0) / 10).toFixed(1)} % -> ${((w1.shoutE ?? 0) / 10).toFixed(1)} %, state ${w1.st}, 6 punches at 95)`);
      check(Math.max(...lw.map((x) => x.shoutE ?? 0)) < 60, `the SHOUT bar stays near empty while punching (max ${(Math.max(...lw.map((x) => x.shoutE ?? 0)) / 10).toFixed(1)} %)`);

      // d) talking at 25 dB for 15 s
      stage = 'd talk cap';
      await sleep(500);
      const tT = await now();
      await voice(25);
      await sleep(15000);
      await voice(null);
      const lt = await logSince(tT, await now());
      const maxE = Math.max(...lt.map((x) => x.shoutE ?? 0)), cap = DEFAULTS.cfg.talk_fill_cap * 1000;
      check(maxE > 20, `talking moves the bar at all (max ${(maxE / 10).toFixed(1)} % of the bar; otherwise the cap check proves nothing)`);
      check(maxE <= cap + 1, `15 s of talking (25 dB) never lifts the bar above the talk cap (max ${(maxE / 10).toFixed(1)} % vs cap ${(cap / 10).toFixed(1)} %)`);
      check(lt.every((x) => x.st === 'WARMING'), `the arena stays in WARMING while talking (${[...new Set(lt.map((x) => x.st))].join(', ')})`);
    }
  }
  await setPref('koEnds', false);

  // ------------------------------------------------------------ e) a cooldown shorter than the 4 s music fade; g) two fights back to back
  stage = 'e short cooldown';
  await setPref('koEnds', true); await tun('cooldown_duration_sec', 3);
  let fight1 = null;
  {
    await toEmpty();
    const { tF, l } = await toFight();
    fight1 = { file: l.file, segStart: l.segStart, ct: l.ct, playing: l.playing, rmsOk: mx([l], 'music') > AUDIBLE };
    check(l.playing && l.ct >= (l.segStart ?? 0) - 0.3 && l.ct < (l.segStart ?? 0) + 8, `fight 1 starts its track at the section start (${l.file}: position ${l.ct?.toFixed(1)} s 2.5 s in, section start ${l.segStart} s)`);
    for (let i = 0; i < 4; i++) { await cmd({ cmd: 'punch', power: 90 }); await sleep(400); }
    const cd = await waitSample((x) => x.st === 'COOLDOWN', 25000, tF);
    const g1 = await gameNow();
    check(cd != null && g1.reason === 'KnockOut', `the K.O. ends fight 1 (cooldown set to 3 s; reason ${g1.reason})`);
    const pre = { punches: g1.punches, kos: g1.kos };
    if (cd) {
      const w = await waitSample((x) => x.t > cd.t && x.st !== 'COOLDOWN', 12000, cd.t);
      check(w != null && w.st === 'WARMING', `the 3 s cooldown ends in WARMING (${w ? `${w.st} after ${sec(cd.t, w.t)} s` : 'never'})`);
      if (w) {
        await sleep(3000);
        const lg = await logSince(w.t, await now());
        const bad = lg.filter((x) => !silentStopped(x) || x.jukebox);
        check(bad.length === 0, `nothing is left playing when WARMING starts (3 s window: ${lg.length} samples, ${bad.length} with music; music RMS max ${f4(mx(lg, 'music'))}, playing ${lg.at(-1)?.playing}, paused ${lg.at(-1)?.paused})`);
        const cdlog = await logSince(cd.t, w.t);
        check(mx(cdlog.slice(0, 5), 'music') > AUDIBLE && mx(cdlog.slice(-3), 'music') < mx(cdlog.slice(0, 5), 'music'), `precondition: the music was audible at the start of the 3 s cooldown and already fading at its end (RMS ${f4(mx(cdlog.slice(0, 5), 'music'))} -> ${f4(mx(cdlog.slice(-3), 'music'))})`);
        note('music during the 3 s cooldown', `RMS at start ${f4(mx(cdlog.slice(0, 5), 'music'))}, last 0.5 s ${f4(mx(cdlog.slice(-5), 'music'))}`);

        // g) fight 2 straight away
        stage = 'g back-to-back fights';
        const tS = await now();
        await voice(65);
        const f2 = await waitState('FIGHT', 25000);
        await voice(null);
        check(f2 != null, `the second fight starts (${f2?.toFixed(1)} s of shouting)`);
        await sleep(300);
        const c0 = await gameNow();
        check(c0.st === 'FIGHT' && c0.punches === 0 && c0.kos === 0 && c0.round === 1 && c0.hp === c0.maxHp && c0.maxHp === 60,
          `FIGHT counters reset for fight 2 (punches ${pre.punches} -> ${c0.punches}, K.O.s ${pre.kos} -> ${c0.kos}, round ${c0.round}, HP ${c0.hp}/${c0.maxHp})`);
        await sleep(2300);
        const l2 = await last(), l2w = await logSince((await now()) - 2000); // a window: a song's intro can be quiet for a moment (07-pantera-walk: 0.0022 in one sample)
        check(l2.playing && !l2.paused && mx(l2w, 'music') > AUDIBLE / 2, `fight 2 has music (${l2.file}, RMS max over 2 s ${f4(mx(l2w, 'music'))})`);
        check(l2.file && l2.file !== fight1.file, `fight 2 plays a different track (${fight1.file} -> ${l2.file})`);
        check(l2.ct >= (l2.segStart ?? 0) - 0.3 && l2.ct < (l2.segStart ?? 0) + 8, `fight 2 starts from its section start (position ${l2.ct?.toFixed(1)} s 2.6 s in, section start ${l2.segStart} s)`);
        await cmd({ cmd: 'punch', power: 50 }); await sleep(300);
        const c1 = await gameNow();
        check(c1.punches === 1, `fight 2 counts its own punches from 0 (${c1.punches} after one punch)`);
      }
    }
  }
  await setPref('koEnds', false); await tun('cooldown_duration_sec', DEFAULTS.cfg.cooldown_duration_sec);

  // ------------------------------------------------------------ h) the settings changed are back
  stage = 'h restored';
  await tun('shadow_hp', DEFAULTS.cfg.shadow_hp); await tun('synth_shout_db', DEFAULTS.cfg.synth_shout_db);
  await toEmpty();
  await sleep(500);
  const fin = await page.evaluate(() => ({ cfg: JSON.parse(JSON.stringify(window.sim.cfg)), prefs: window.sim.engine.snapshot().prefs }));
  const diffs = Object.keys(DEFAULTS.cfg).filter((k) => fin.cfg[k] !== DEFAULTS.cfg[k]).map((k) => `${k} ${DEFAULTS.cfg[k]} -> ${fin.cfg[k]}`);
  const pdiffs = Object.keys(DEFAULTS.prefs ?? {}).filter((k) => JSON.stringify(fin.prefs?.[k]) !== JSON.stringify(DEFAULTS.prefs[k])).map((k) => `${k} ${JSON.stringify(DEFAULTS.prefs[k])} -> ${JSON.stringify(fin.prefs?.[k])}`);
  check(diffs.length === 0, `every tunable is back to its boot value (${Object.keys(DEFAULTS.cfg).length} checked${diffs.length ? `; differ: ${diffs.join(', ')}` : ''})`);
  check(pdiffs.length === 0 && fin.prefs?.koEnds === false, `every pref is back (koEnds ${fin.prefs?.koEnds}; ${Object.keys(DEFAULTS.prefs ?? {}).length} checked${pdiffs.length ? `; differ: ${pdiffs.join(', ')}` : ''})`);
} catch (e) {
  check(false, `the script stopped: ${e.message.split('\n')[0]}`);
}
stage = 'all';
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
