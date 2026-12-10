// The punch ring sets the dance level (Yarden 9.12, third round: "right after a punch there is the light flash, then a ring rising according to the punch power,
// stronger rises higher, and below where the ring reached is the threshold of the dance for X seconds, maybe five"). Measured on the STRIP the rig shows: the
// per-LED max over the five columns (layout 'one'), on the frames the simulator's BrainLeds renders (180 LEDs, defaults, Punch v2, beat_dance 2, Doom from
// music/beats.json), and with --wire on the bytes a fake WLED UDP sink receives behind a scratch bridge.
//   node simulator/web/test/dance_ring_level.mjs [--wire [port 18871]] [--no-prev] [--quick]
// What it checks (each section prints its numbers):
//   A. ring end height vs punch power (no song, so no dance under it): the ring's highest lit LED after the flash; weakest counted punch (intensity 20) at
//      about 0.40 of the strip (0.30 until 10.12), power 100 at about 0.85, monotonic in between (powers 20..100).
//   B. one punch (power 100 and 50, drum_hits 2 and 3): from the ring's arrival the dance on the strip (final frame minus the strip without punch and dance,
//      max over the columns, LEDs with at least 15 % light) stays under the ring's height and lives just under it (rest = the level less the swing,
//      min(0.2, level / 2), 9.12 fourth round) for about 5 s, then eases back to the no-punch FIGHT baseline within about 1.5 s.
//   C. a weak punch (30) 2 s after a strong one (100) does not lower the level until the strong punch's hold ends; then the level is the weak punch's.
//   D. continuous strong punching (power 100 every 0.2 s for 6 s): the dance's cut (v2_dance_cap; the rings every 0.2 s are drawn over it) rests at the
//      level less the swing, not above ~0.70, and the final strip never stays above 0.87 for more than 300 ms (flash frames count as above).
//   F. the swing (Yarden 9.12, fourth round: "when the dance fills its area you cannot see it dance"): during a hold, powers 30/50/75/100, drums 2 and 3,
//      Doom and RATM: per beat of the song's grid the strip's dance height moves by at least 0.15 of the strip (median over the beats; 0.12 at least where the
//      level is low enough that the swing is half the level), its peaks reach the level (within 0.03) on most beats and never pass it, its rest (10th
//      percentile) is at least 0.12 under the level. Red at fc462ea (0.05 gap: median per-beat swing about 0.01).
//   E. no punches: every game state (IDLE, WARMING/SHOUT, FIGHT, COOLDOWN; with and without a song) byte-identical to d8d14b8, through the child mode of
//      verify_9dec_frames.mjs (old simulator/web/js from git archive; skipped with --no-prev).
//   --wire: B's power-100 run, A's powers 30 and 100 and a no-punch run through a scratch bridge (own port and state dir, --no-picks-commit, --wled 127.0.0.1)
//      into a UDP sink on 127.0.0.1:21324 (the real WLED is never addressed; run it alone): ring top and dance height on the received bytes.
// A bug this still misses: how the level looks on the real strip through its gamma (the thresholds are linear light), a song with no beat grid (no dance at
// all, so nothing to measure) and the brain's own beat layer on a real rig (brain-rs tests compare its frames with the sim's golden instead).
import fs from 'node:fs'; import path from 'node:path'; import os from 'node:os';
import { spawn, execFileSync } from 'node:child_process'; import { createSocket } from 'node:dgram';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url)), web = path.join(here, '..'), ROOT = path.join(web, '../..');
const argv = process.argv.slice(2), WIRE = argv.includes('--wire'), NO_PREV = argv.includes('--no-prev'), QUICK = argv.includes('--quick');
const PORT = Number(argv[argv.indexOf('--wire') + 1]) || 18871;
if ([8091, 19400, 8090, 8797].includes(PORT)) throw new Error(`port ${PORT} is not ours`);
const PREV = process.env.PREV || 'd8d14b8';
const dir = path.join(web, 'js/led-wasm');
const w = await import(path.join(dir, 'shadow_warrior_led_wasm.js'));
w.initSync({ module: fs.readFileSync(path.join(dir, 'shadow_warrior_led_wasm_bg.wasm')) });
const realFetch = globalThis.fetch;
globalThis.fetch = async (u) => { const s = String(u); if (s.startsWith('file:')) return new Response(fs.readFileSync(new URL(s)), { headers: { 'content-type': 'application/wasm' } }); throw new Error('no network'); };
globalThis.location = { search: '', hash: '', href: 'http://x/', host: 'x', protocol: 'http:' };
const { BrainLeds } = await import(path.join(web, 'js/brainleds.js'));
const { ArenaState } = await import(path.join(web, 'js/state_machine.js'));
const { scorePunch } = await import(path.join(web, 'js/scoring.js'));
const { defaults } = await import(path.join(web, 'js/config.js'));
const { beatStyle } = await import(path.join(web, 'js/beatlayer.js'));
const { stripFrame } = await import(path.join(web, 'js/live.js'));
globalThis.fetch = realFetch;
globalThis.performance ??= { now: () => Date.now() };

const N = 180, LIT = 0.15;
const beats = JSON.parse(fs.readFileSync(path.join(ROOT, 'music/beats.json'), 'utf8'));
const FILE = '01-doom-rip-and-tear.mp3', T0 = 40;
let bad = 0;
const check = (ok, msg) => { if (!ok) { bad++; console.log(`FAIL  ${msg}`); } else console.log(`ok    ${msg}`); };
const info = (msg) => console.log(`info  ${msg}`);
const lum = (f, i) => Math.max(f[i * 3], f[i * 3 + 1], f[i * 3 + 2]);
/** The ring's end height for a punch of scored intensity `p` (the defaults: 0.40 at the weakest counted punch since 10.12, was 0.30; 0.85 at 100). */
const want = (p) => 0.40 + 0.45 * Math.min(1, Math.max(0, (p - 20) / 80));
/** How far under the level the dance rests between beats (led::punch_v2 PunchV2Look::dance_swing at the defaults: v2_dance_gap 0.2, at most half the level). */
const swingOf = (h) => Math.min(0.2, 0.5 * h);

/** One FIGHT run. script: [[seconds, power]]. Per frame: `pre` the dance strip as drawn (per-LED max over the columns of dance - base), `fin` the final strip
 *  minus the base (dance shaped + flash + rings), `one` the 'one' layout bytes the bridge gets. */
function run({ drums = 2, song = true, script = [], secs, fps = 60, file = FILE, t0 = T0 }) {
  const DT = 1 / fps, cfg = { ...defaults(), beat_dance: 2, drum_hits: drums };
  const b = new BrainLeds(cfg); b.pin = 'inferno'; b.gate.fightstart = false; b.enter(ArenaState.Fight, N);
  if (song) { b.beatGrids = beats; b.music = () => ({ file, t: t0 + b.__t }); } else b.beatOn = false;
  b.beat.s = { ...beatStyle('stronger'), mixFlash: cfg.beat_flash_mix, smoothness: cfg.beat_smooth }; b.beat.drums = drums;
  const orig = b.r.punch_v2_compose.bind(b.r); let cap = null;
  b.r.punch_v2_compose = (c, base, a) => { const e = { base: Float32Array.from(base), pre: Float32Array.from(a) }; const ok = orig(c, base, a); e.fin = Float32Array.from(a); (cap ??= [])[c] = e; return ok; };
  const rig = { n: N, cols: Array.from({ length: 5 }, () => new Float32Array(N * 3)) }, out = [];
  b.__t = 0; const todo = script.map(([t, p]) => ({ t, p }));
  for (let k = 0; k < Math.round(secs * fps); k++) {
    b.__t += DT;
    for (const s of todo) if (!s.done && b.__t >= s.t) { s.done = true; b.beatDistanceMs = () => 400; b.punch(s.p, scorePunch(cfg, s.p, 1)); }
    for (const c of rig.cols) c.fill(0);
    cap = null; b.render(DT, rig, 0, 1000);
    const pre = new Float32Array(N), fin = new Float32Array(N);
    for (const c of cap || []) for (let i = 0; i < N; i++) { const bl = lum(c.base, i); pre[i] = Math.max(pre[i], lum(c.pre, i) - bl); fin[i] = Math.max(fin[i], lum(c.fin, i) - bl); }
    const one = new Uint8Array(N * 3); stripFrame(rig, N, false, one, 'one', null);
    out.push({ t: b.__t, pre, fin, one, cap: b.r.v2_dance_cap?.() ?? NaN });
  }
  return out;
}
/** Highest lit LED as a share of the strip ((index + 1) / N), 0 when nothing reaches `th`. */
const heightAt = (d, th = LIT) => { for (let i = N - 1; i >= 0; i--) if (d[i] >= th) return (i + 1) / N; return 0; };
const isFlash = (d) => d.filter((v) => v >= 0.2).length >= 0.9 * N;
const win = (R, a, b) => R.filter((f) => f.t >= a && f.t < b);
const pct = (v, q) => { const s = [...v].sort((x, y) => x - y); return s.length ? s[Math.min(s.length - 1, Math.floor(q * s.length))] : NaN; };
const longest = (R, pred, fps = 60) => { let r = 0, best = 0; for (const f of R) { r = pred(f) ? r + 1 : 0; best = Math.max(best, r); } return best * 1000 / fps; };
/** The ring's highest LED (weight >= 0.3) over the frames after the flash, as a share of the strip (LED index / (N - 1), its centre's scale). */
const ringTop = (R) => { let top = -1; for (const f of R) { if (isFlash(f.fin)) continue; for (let i = N - 1; i >= 0; i--) if (f.fin[i] >= 0.3) { top = Math.max(top, i); break; } } return top < 0 ? 0 : top / (N - 1); };

// ---------------------------------------------------------------- A. ring end height vs power
console.log('---- A. ring end height vs punch power (no song: no dance under the ring)');
const POWERS = [20, 30, 40, 50, 60, 75, 90, 100], tops = [];
for (const p of POWERS) tops.push(ringTop(run({ song: false, script: [[0.2, p]], secs: 1.2 })));
info(`ring top per power: ${POWERS.map((p, i) => `${p}:${tops[i].toFixed(3)}`).join(' ')} (wanted ${POWERS.map((p) => want(p).toFixed(2)).join(' ')})`);
check(Math.abs(tops[0] - 0.40) <= 0.04, `the weakest counted punch (intensity 20) rings up to about 0.40 of the strip (${tops[0].toFixed(3)})`);
check(Math.abs(tops[tops.length - 1] - 0.85) <= 0.04, `power 100 rings up to about 0.85 of the strip (${tops[tops.length - 1].toFixed(3)})`);
check(tops.every((v, i) => i === 0 || v >= tops[i - 1] - 1 / N), 'the ring end height never falls with more power (monotonic)');
check(POWERS.every((p, i) => Math.abs(tops[i] - want(p)) <= 0.04), 'every power ends within 0.04 of 0.40 + 0.45 x (power - 20) / 80');

// ---------------------------------------------------------------- B. one punch: the dance level follows the ring height for 5 s, then eases back
console.log('---- B. one punch: the dance lives under the ring height for about 5 s, then eases back to the no-punch dance');
const PUNCH_AT = 1.0, ARRIVE = (p) => PUNCH_AT + (p < 40 ? 0.054 : 0.09) + 0.3;
const idle = {};
for (const drums of QUICK ? [2] : [2, 3]) {
  idle[drums] = run({ drums, secs: 10 });
  for (const p of [100, 50]) {
    const R = run({ drums, script: [[PUNCH_AT, p]], secs: 10 }), h = want(p), a0 = ARRIVE(p);
    const A = win(R, a0 + 0.35, a0 + 4.9), H = A.map((f) => heightAt(f.fin));
    const top = Math.max(...H), low = pct(H, 0.25), mid = pct(H, 0.5);
    info(`drums ${drums} power ${p}: level ${h.toFixed(3)}; the strip's dance from ${(a0 + 0.35).toFixed(2)} to ${(a0 + 4.9).toFixed(2)} s: max ${top.toFixed(3)}, median ${mid.toFixed(3)}, 25th percentile ${low.toFixed(3)}`);
    check(top <= h + 0.02, `drums ${drums} power ${p}: the dance stays under the ring's height ${h.toFixed(3)} for the whole hold (max ${top.toFixed(3)})`);
    check(low >= h - swingOf(h) - 0.04, `drums ${drums} power ${p}: and lives just under it (25th percentile ${low.toFixed(3)} >= level - swing - 0.04 = ${(h - swingOf(h) - 0.04).toFixed(3)})`);
    // back to the baseline: after the hold + the ~1 s ease the strip is the no-punch dance again (heights within 0.03 of the run without the punch)
    const B = win(R, a0 + 6.6, a0 + 8.3).map((f) => heightAt(f.fin)), I = win(idle[drums], a0 + 6.6, a0 + 8.3).map((f) => heightAt(f.fin));
    const dmax = Math.max(...B.map((v, i) => Math.abs(v - I[i]))), bmax = Math.max(...B), imax = Math.max(...I);
    check(bmax <= imax + 0.03 && pct(B, 0.5) <= pct(I, 0.5) + 0.03, `drums ${drums} power ${p}: back at the no-punch dance from ${(a0 + 6.6).toFixed(1)} s (max ${bmax.toFixed(3)} vs ${imax.toFixed(3)}, median ${pct(B, 0.5).toFixed(3)} vs ${pct(I, 0.5).toFixed(3)}, worst frame diff ${dmax.toFixed(3)})`);
    // the ease is a glide: the strip's median height per 100 ms never drops more than 0.2 between neighbours
    const E = win(R, a0 + 4.9, a0 + 6.6), med = [];
    for (let s = a0 + 4.9; s < a0 + 6.6 - 1e-9; s += 0.1) med.push(pct(E.filter((f) => f.t >= s && f.t < s + 0.1).map((f) => heightAt(f.fin)), 0.5));
    const drop = Math.max(...med.slice(1).map((v, i) => med[i] - v));
    check(drop <= 0.2, `drums ${drums} power ${p}: the end of the hold eases down (largest 100 ms step of the median height ${drop.toFixed(3)})`);
  }
}

// ---------------------------------------------------------------- C. a weak punch after a strong one
console.log('---- C. a weak punch (30) 2 s after a strong one (100)');
{
  const R = run({ drums: 2, script: [[PUNCH_AT, 100], [PUNCH_AT + 2, 30]], secs: 11 }), hs = want(100), hw = want(30), a0 = ARRIVE(100), aw = PUNCH_AT + 2 + 0.054 + 0.3;
  const S = win(R, aw + 0.3, a0 + 4.9).map((f) => heightAt(f.fin));
  info(`strong level ${hs.toFixed(3)}, weak level ${hw.toFixed(3)}; from the weak ring's arrival to the strong hold's end: min ${Math.min(...S).toFixed(3)}, 25th percentile ${pct(S, 0.25).toFixed(3)}, max ${Math.max(...S).toFixed(3)}`);
  check(pct(S, 0.25) >= hs - swingOf(hs) - 0.04 && Math.max(...S) >= hs - 0.03 && Math.max(...S) <= hs + 0.02, `the weak punch does not lower the level while the strong hold lasts (25th percentile ${pct(S, 0.25).toFixed(3)} >= ${(hs - swingOf(hs) - 0.04).toFixed(3)}, peaks ${Math.max(...S).toFixed(3)} at the level)`);
  const Wk = win(R, a0 + 6.3, aw + 4.9).map((f) => heightAt(f.fin));
  info(`after the strong hold and its ease (${(a0 + 6.3).toFixed(1)} to ${(aw + 4.9).toFixed(1)} s): max ${Math.max(...Wk).toFixed(3)}, 25th percentile ${pct(Wk, 0.25).toFixed(3)}`);
  check(Math.max(...Wk) <= hw + 0.02 && pct(Wk, 0.25) >= hw - swingOf(hw) - 0.04, `then the level is the weak punch's ${hw.toFixed(3)} until its own hold ends (max ${Math.max(...Wk).toFixed(3)}, 25th percentile ${pct(Wk, 0.25).toFixed(3)})`);
}

// ---------------------------------------------------------------- D. continuous strong punching
console.log('---- D. power 100 every 0.2 s for 6 s');
for (const drums of QUICK ? [2] : [2, 3]) {
  const script = []; for (let t = 0.5; t <= 6.5; t += 0.2) script.push([t, 100]);
  const R = run({ drums, script, secs: 7 }), A = win(R, 3, 6.5);
  const rest = pct(A.map((f) => f.cap), 0.1), above = longest(A, (f) => isFlash(f.fin) || heightAt(f.fin) > 0.87), dmax = Math.max(...A.filter((f) => !isFlash(f.fin)).map((f) => heightAt(f.fin)));
  info(`drums ${drums}: dance rest (10th percentile of the renderer's dance cut, v2_dance_cap: the rings over it are not cut) ${rest.toFixed(3)}; the final strip above 0.87 for at most ${above.toFixed(0)} ms in a row (flash frames count); highest lit LED outside the flashes ${dmax.toFixed(3)}`);
  check(rest <= 0.70, `drums ${drums}: continuous strong punching rests at the level less the swing, not above 0.70 (${rest.toFixed(3)})`);
  check(above <= 300, `drums ${drums}: the strip never stays above 0.87 for more than 300 ms (${above.toFixed(0)} ms)`);
}

// ---------------------------------------------------------------- F. the swing under the level
console.log('---- F. the dance swings with the beat under the level (per beat of the grid: rest, peak, swing)');
for (const [file, t0] of QUICK ? [[FILE, T0]] : [[FILE, T0], ['14-ratm-killing-in-the-name.mp3', 30]]) for (const drums of [2, 3]) for (const p of [30, 50, 75, 100]) {
  const R = run({ drums, script: [[PUNCH_AT, p]], secs: 6.5, file, t0 }), h = want(p), a0 = ARRIVE(p);
  const A = win(R, a0 + 0.35, a0 + 4.9).filter((f) => !isFlash(f.fin)), H = A.map((f) => heightAt(f.fin));
  const bt = beats[file].beats, per = [];
  for (let i = 0; i + 1 < bt.length; i++) { const F = A.filter((f) => t0 + f.t >= bt[i] && t0 + f.t < bt[i + 1]).map((f) => heightAt(f.fin)); if (F.length >= 6) per.push([Math.min(...F), Math.max(...F)]); }
  const sw = pct(per.map(([lo, hi]) => hi - lo), 0.5), peaks = per.filter(([, hi]) => hi >= h - 0.03).length / per.length, rest = pct(H, 0.1), top = Math.max(...H);
  const need = swingOf(h) >= 0.2 ? 0.15 : 0.12;
  info(`${file.slice(0, 7)} drums ${drums} power ${p}: level ${h.toFixed(3)}, rest ${rest.toFixed(3)}, median ${pct(H, 0.5).toFixed(3)}, max ${top.toFixed(3)}; ${per.length} beats: median swing ${sw.toFixed(3)}, peaks at the level on ${(100 * peaks).toFixed(0)} %`);
  check(sw >= need && peaks >= 0.75 && top <= h + 0.02 && rest <= h - 0.12, `${file.slice(0, 7)} drums ${drums} power ${p}: the dance swings ${sw.toFixed(3)} per beat (>= ${need}), peaks at the level on ${(100 * peaks).toFixed(0)} % of the beats, never above it (max ${top.toFixed(3)} <= ${(h + 0.02).toFixed(3)}), rests ${(h - rest).toFixed(3)} under it`);
}

// ---------------------------------------------------------------- E. no punches: byte-identical to d8d14b8
if (!NO_PREV) {
  console.log(`---- E. no punches: every state byte-identical to ${PREV}`);
  const scratch = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'ringlevel-'));
  const oldWeb = path.join(scratch, 'old'); fs.mkdirSync(oldWeb, { recursive: true });
  execFileSync('sh', ['-c', `git archive ${PREV} simulator/web/js | tar -x -C ${oldWeb} --strip-components=2`], { cwd: ROOT });
  fs.copyFileSync(path.join(web, 'picks.json'), path.join(oldWeb, 'picks.json')); fs.writeFileSync(path.join(oldWeb, 'package.json'), '{"type":"module"}');
  const PLAN = [['Idle', 1], ['Warming', 3], ['Fight', 5], ['Cooldown', 2], ['Idle', 1], ['Warming', 3], ['Fight', 4], ['Cooldown', 2], ['Idle', 1]];
  const spec = {};
  for (const seed of QUICK ? [4] : [4, 9, 23]) for (const [label, extra] of [['random', {}], ['pin storm', { pin: 'storm' }], ['ember', { ember: true }], ['fightstart', { fightstart: true }], ['moments', { moments: true, open: true, victoryAt: 80 }]])
    for (const song of [false, true]) spec[`game ${label} s${seed} ${song ? 'song' : 'nosong'} nopunch`] = { kind: 'game', seed, plan: PLAN, punches: 0, rampFrames: 70, song, ...extra };
  fs.writeFileSync(path.join(scratch, 'spec.json'), JSON.stringify(spec));
  const frames = path.join(here, 'verify_9dec_frames.mjs');
  const runBuild = (wd, name) => { const o = path.join(scratch, name + '.json'); execFileSync(process.execPath, [frames, '--child', wd, o, path.join(scratch, 'spec.json')], { cwd: scratch, stdio: ['ignore', 'ignore', 'inherit'], maxBuffer: 1 << 28 }); return JSON.parse(fs.readFileSync(o, 'utf8')); };
  const OLD = runBuild(oldWeb, 'old'), NEW = runBuild(web, 'new');
  let frames0 = 0, diff = 0;
  for (const name of Object.keys(spec)) {
    const o = OLD[name]?.hash, n = NEW[name]?.hash;
    if (!o || !n) { check(false, `${name}: missing from one build`); continue; }
    frames0 += n.length; let d = 0; for (let k = 0; k < Math.max(o.length, n.length); k++) if (o[k] !== n[k]) d++;
    diff += d; if (d) check(false, `${name}: ${d} of ${n.length} frames differ from ${PREV}`);
  }
  check(diff === 0 && frames0 > 0, `${Object.keys(spec).length} games without punches (IDLE, WARMING, FIGHT, COOLDOWN; with and without a song): ${frames0} frames, ${diff} differ from ${PREV}`);
  fs.rmSync(scratch, { recursive: true, force: true });
}

// ---------------------------------------------------------------- the wire: a scratch bridge into a fake WLED sink
if (WIRE) {
  console.log(`---- wire: scratch bridge on 127.0.0.1:${PORT} -> UDP sink 127.0.0.1:21324`);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const wire = []; let cur = new Uint8Array(N * 3), any = false, curAt = 0;
  const sink = createSocket('udp4');
  sink.on('message', (m) => { const at = performance.now(); if (m[0] !== 4 || m.length < 7) return; const start = (m[2] << 8) | m[3];
    if (start === 0 && any) wire.push({ at: curAt, f: Uint8Array.from(cur) }); if (start === 0) { curAt = at; any = true; }
    for (let i = 4, j = start * 3; i < m.length && j < cur.length; i++, j++) cur[j] = m[i]; });
  await new Promise((res, rej) => { sink.once('error', rej); sink.bind(21324, '127.0.0.1', res); });
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'sw-ringlevel-'));
  const env = { ...process.env, WLED_HOST: '', SW_BRIDGE_STATE_DIR: state }; delete env.DISPLAY; delete env.WAYLAND_DISPLAY;
  const bridge = spawn('uv', ['run', '-q', path.join(ROOT, 'simulator/live/bridge.py'), '--no-ble', '--no-picks-commit', '--port', String(PORT), '--host', '127.0.0.1', '--state-dir', state, '--wled', '127.0.0.1', '--leds', '180', '--bus-bri', '37'], { env, cwd: ROOT, stdio: 'ignore', detached: true });
  try {
    for (let i = 0; i < 100; i++) { try { if ((await fetch(`http://127.0.0.1:${PORT}/live/status`)).ok) break; } catch {} await sleep(200); }
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}/live/ws`); ws.binaryType = 'arraybuffer';
    await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; }); await sleep(300);
    const FPS = 30, DTW = 1 / FPS;
    const play = async (frames) => {
      for (let tries = 0; tries < 4; tries++) {
        wire.length = 0; const sends = [], t0 = performance.now();
        for (let k = 0; k < frames.length; k++) { const d = t0 + (k + 1) * DTW * 1000 - performance.now(); if (d > 0) await sleep(d); sends.push(performance.now()); ws.send(frames[k]); }
        await sleep(250);
        const per = frames.map(() => null);
        for (const x of wire) { let k = -1; for (let q = 0; q < sends.length; q++) if (sends[q] <= x.at + 0.5) k = q; else break; if (k >= 0 && !per[k]) per[k] = x.f; }
        if (per.filter(Boolean).length >= 0.95 * per.length) return per;
      }
      throw new Error('wire frames missing');
    };
    const wl = (f) => Float32Array.from({ length: N }, (_, i) => lum(f, i) / 255);
    // the ring top on the wire (no song): the received bytes minus the no-punch run's
    const quiet = await play(run({ song: false, secs: 1.2, fps: FPS }).map((f) => f.one));
    // brightness is scaled by the bus brightness: take the highest LED of the overlay at >= 25 % of the overlay's own brightest
    const topRel = async (p) => { const got = await play(run({ song: false, script: [[0.2, p]], secs: 1.2, fps: FPS }).map((f) => f.one)); let top = -1;
      for (let k = 0; k < got.length; k++) { if (!got[k] || !quiet[k]) continue; const d = wl(got[k]).map((v, i) => Math.max(0, v - wl(quiet[k])[i])); const pk = Math.max(...d); if (pk <= 0 || d.filter((v) => v >= 0.5 * pk).length >= 0.9 * N) continue; for (let i = N - 1; i >= 0; i--) if (d[i] >= 0.25 * pk) { top = Math.max(top, i); break; } }
      return top / (N - 1); };
    const r30 = await topRel(30), r100 = await topRel(100);
    info(`wire: ring top power 30 ${r30.toFixed(3)}, power 100 ${r100.toFixed(3)} (frames: ${want(30).toFixed(3)} / ${want(100).toFixed(3)})`);
    check(Math.abs(r30 - want(30)) <= 0.05 && Math.abs(r100 - want(100)) <= 0.05 && r100 > r30 + 0.3, 'wire: the ring ends at its power\'s height on the received bytes');
    // the dance level on the wire: power 100 with the song, against the same song without the punch
    const Rf = run({ drums: 2, script: [[PUNCH_AT, 100]], secs: 9, fps: FPS }), Ri = run({ drums: 2, secs: 9, fps: FPS });
    const gp = await play(Rf.map((f) => f.one)), gi = await play(Ri.map((f) => f.one));
    const hW = (arr, a, b) => arr.map((f, k) => ({ f, t: (k + 1) * DTW })).filter((x) => x.f && x.t >= a && x.t < b).map((x) => { const d = wl(x.f); const pk = Math.max(...d); for (let i = N - 1; i >= 0; i--) if (d[i] >= 0.25 * pk) return (i + 1) / N; return 0; });
    const a0 = ARRIVE(100), HP = hW(gp, a0 + 0.35, a0 + 4.9), HI = hW(gi, a0 + 0.35, a0 + 4.9), HB = hW(gp, a0 + 6.6, 9), HBI = hW(gi, a0 + 6.6, 9);
    info(`wire: power 100 with the song, 0.4-4.9 s after the ring: max ${Math.max(...HP).toFixed(3)}, median ${pct(HP, 0.5).toFixed(3)} (no punch: median ${pct(HI, 0.5).toFixed(3)}); after the ease: median ${pct(HB, 0.5).toFixed(3)} (no punch ${pct(HBI, 0.5).toFixed(3)})`);
    check(Math.max(...HP) <= want(100) + 0.03 && pct(HP, 0.5) >= want(100) - swingOf(want(100)) - 0.04 && pct(HP, 0.95) - pct(HP, 0.1) >= 0.12, `wire: the strip holds the dance under the ring's height ${want(100).toFixed(3)}, just under it and swinging (10th to 95th percentile ${pct(HP, 0.1).toFixed(3)} to ${pct(HP, 0.95).toFixed(3)}) for the hold`);
    check(Math.abs(pct(HB, 0.5) - pct(HBI, 0.5)) <= 0.05, 'wire: after the hold the strip is back at the no-punch dance');
    try { ws.close(); } catch {}
  } finally { try { process.kill(-bridge.pid); } catch {} sink.close(); fs.rmSync(state, { recursive: true, force: true }); }
}
console.log(bad ? `${bad} PROBLEMS` : 'NO PROBLEMS');
process.exit(bad ? 1 : 0);
