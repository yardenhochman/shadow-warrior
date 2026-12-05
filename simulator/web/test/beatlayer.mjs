// Timing and safety checks for js/beatlayer.js (card 930), plain node, no browser:
//   node simulator/web/test/beatlayer.mjs
// - a kick flash starts on the frame of the kick (within one 60 fps frame), not before;
// - a snare streak shows on the outer columns right after the snare;
// - `latency` moves the flashes later by that much;
// - a seek (jump in the music position) fires nothing on that frame;
// - the layer only adds light: no channel of the input frame gets darker;
// - instruments mode (drums = 2): a kick lights only the kick column, except a strong kick on an
//   accented beat (at most every unisonGap) which lights every column; hats and melody light
//   only their own columns.
// - parts (brainleds' separate beat / drums strengths): 'beat' + 'drums' drawn on black add up to
//   what 'all' draws (mode 1 within rounding; mode 2 at most 0.15 brighter where the beat pump and
//   an instrument glow overlap, since one pass takes the max of the two, and at most 0.08 darker); switching from 'beat' back to 'all' mid-song
//   bursts no backlog of drum hits.
// - dance mode (drums = 3): every column both turns on and goes dark, the columns differ from
//   each other, the pattern changes at a section start, a drop (quiet -> loud section) hits every
//   column, a seek fires no drop, and it only adds light.
// - flash mode (beat_dance = 4): the whole strip lights on the beat frame (every LED, every column),
//   is gone well before the next beat, a downbeat flashes brighter than a weak beat, a punch makes
//   it brighter, a seek fires nothing, drum hits draw nothing, and it only adds light.
// - riff lead (Yarden 5.12, Pantera "Walk"): a track with lead 'riff' pumps on its guitar hits, not
//   the beat grid, dims in the riff's stops, and in instruments mode the melody column follows the
//   riff and the riff coming back after a stop lights every column; without lead nothing changes.
// - smooth mode (beat_dance = 6): the lower lights never go dark, change without hard steps, still swell
//   after each beat, shift colour with the bars; the smoothness slider calms it; a punch brightens it.
// - mix mode (beat_dance = 5, Yarden 5.12): mixFlash 0 draws exactly the wave; 0.5 adds a whole-strip
//   swell that never goes dark at the top, has no hard steps and still swells after each beat; the
//   instrument drums still draw. (Before 5.12: 1 = exactly the flash; 0.5 flashes the
//   top of the strip on the beat while the wave keeps the floor lit between beats; only adds light.
import { BeatLayer, beatStyle } from '../js/beatlayer.js';

const FPS = 60, dt = 1 / FPS, COLS = 5, N = 180;
const problems = [];
const beats = Array.from({ length: 40 }, (_, i) => 1 + i * 0.5);
const grid = {
  beats, accent: beats.map(() => 0.8),
  kick: { t: beats.filter((_, i) => i % 2 === 0), a: beats.filter((_, i) => i % 2 === 0).map(() => 1) },
  snare: { t: beats.filter((_, i) => i % 2 === 1).map((b) => b + 0.01), a: beats.filter((_, i) => i % 2 === 1).map(() => 1) },
};
const cols = () => Array.from({ length: COLS }, () => new Float32Array(N * 3));
const lum = (a, i) => a[i * 3] + a[i * 3 + 1] + a[i * 3 + 2];

/** Run the layer from t0 to t1 on black frames, drums on vs off (so the beat glow cancels
 * out); returns the kick-flash and snare-streak onsets. */
function run(style, t0, t1) {
  const L = new BeatLayer(style), O = new BeatLayer(style); L.setTrack(grid); O.setTrack(grid); O.drums = false;
  const kicks = [], snares = [];
  let prevK = 0, prevS = 0;
  for (let t = t0; t < t1; t += dt) {
    const musicT = t;
    const c = cols(), o = cols();
    L.apply(c, N, musicT, dt); O.apply(o, N, musicT, dt);
    // kick: LED 2 of the middle column; snare: an outer column, a third up
    const k = lum(c[2], 2) - lum(o[2], 2), s = lum(c[0], Math.round(N * 0.3)) - lum(o[0], Math.round(N * 0.3));
    if (k - prevK > 0.6) kicks.push(+musicT.toFixed(4));
    if (s - prevS > 0.3) snares.push(+musicT.toFixed(4));
    prevK = k; prevS = s;
  }
  return { kicks, snares };
}

// 1. timing
const base = run(beatStyle(''), 0.5, 6);
const expectK = grid.kick.t.filter((t) => t > 0.5 && t < 6);
const near = (got, want, lag) => want.every((w) => got.some((g) => g >= w + lag - 1e-6 && g <= w + lag + 1.5 * dt));
if (!near(base.kicks, expectK, 0)) problems.push(`kick flashes ${JSON.stringify(base.kicks)} not within a frame of ${JSON.stringify(expectK)}`);
if (base.kicks.length !== expectK.length) problems.push(`${base.kicks.length} kick flashes for ${expectK.length} kicks`);
const expectS = grid.snare.t.filter((t) => t > 0.5 && t < 6);
if (base.snares.length < expectS.length - 1) problems.push(`snare streaks: ${base.snares.length} for ${expectS.length} snares`);
for (const s of base.snares) if (!expectS.some((w) => s >= w && s <= w + 0.12)) problems.push(`snare streak at ${s} with no snare just before`);

// 2. latency
const late = run({ ...beatStyle(''), latency: 0.2 }, 0.5, 6);
const expectLate = expectK.filter((t) => t + 0.2 < 6);
if (!near(late.kicks, expectLate, 0.2)) problems.push(`latency 0.2: kicks at ${JSON.stringify(late.kicks)}`);

// 3. seek: jump 5 s ahead at t = 3; no flash on the jump frame
const L = new BeatLayer(beatStyle('')); L.setTrack(grid);
let burst = false;
for (let t = 2.6; t < 3.2; t += dt) {
  const c = cols(), jumped = t >= 3 && t < 3 + dt;
  L.apply(c, N, t >= 3 ? t + 5 : t, dt);
  if (jumped && (L.thump > 0.5 || L.streaks.some((s) => s.age === 0))) burst = true;
}
if (burst) problems.push('a seek fired drum hits');

// 4. only adds light, with a busy input frame and a punch boost
const M = new BeatLayer(beatStyle('stronger')); M.setTrack(grid);
let darker = 0;
for (let t = 1; t < 4; t += dt) {
  if (Math.abs(t - 2) < dt / 2) M.punch(100);
  const c = cols();
  for (const a of c) for (let j = 0; j < a.length; j++) a[j] = (j * 7919 % 97) / 97;
  const before = c.map((a) => a.slice());
  M.apply(c, N, t, dt);
  for (let x = 0; x < COLS; x++) for (let j = 0; j < N * 3; j++) if (c[x][j] < before[x][j] - 1e-6 || c[x][j] > 1) darker++;
}
if (darker) problems.push(`${darker} channel values got darker or went over 1`);

// 5. instruments mode
const zgrid = { ...grid, hat: { t: [3.25, 5.25], a: [1, 1] }, mel: { t: [2.75, 4.75], a: [1, 1] } };
const Z = new BeatLayer(beatStyle('')), Z0 = new BeatLayer(beatStyle('')); Z.setTrack(zgrid); Z0.setTrack(zgrid); Z.drums = 2; Z0.drums = 0;
const lit = {}; // event time -> which columns lit up within 50 ms after it
const events = [...zgrid.kick.t.map((t) => ['kick', t]), ['hat', 3.25], ['hat', 5.25], ['mel', 2.75], ['mel', 4.75]].filter(([, t]) => t > 1.2 && t < 5.5);
let zdark = 0;
for (let t = 1; t < 5.6; t += dt) {
  const c = cols(), o = cols();
  for (const a of c) for (let j = 0; j < a.length; j++) a[j] = 0.1;
  for (const a of o) for (let j = 0; j < a.length; j++) a[j] = 0.1;
  Z.apply(c, N, t, dt); Z0.apply(o, N, t, dt);
  for (let x = 0; x < 4; x++) for (let j = 0; j < N * 3; j++) if (c[x][j] < 0.1 - 1e-6) zdark++;
  for (const [kind, et] of events) if (t >= et && t < et + 0.05) {
    const key = `${kind}@${et}`; lit[key] = lit[key] || new Set();
    for (let x = 0; x < 4; x++) { let d = 0; for (let i = 0; i < N * 0.4; i++) d = Math.max(d, lum(c[x], i) - lum(o[x], i)); if (d > 0.25) lit[key].add(x); }
  }
}
const own = { kick: 0, snare: 1, mel: 2, hat: 3 };
let unisons = 0;
for (const [kind, et] of events) {
  const s = lit[`${kind}@${et}`] || new Set();
  if (!s.has(own[kind])) problems.push(`instruments: ${kind} at ${et} did not light its column ${own[kind]} (lit ${[...s]})`);
  if (s.size === 4 && kind === 'kick') unisons++;
  else if ([...s].some((x) => x !== own[kind] && x !== 1)) problems.push(`instruments: ${kind} at ${et} also lit columns ${[...s]}`); // snares share kick times +10 ms
}
const kicksIn = events.filter(([k]) => k === 'kick').length;
if (unisons < 1 || unisons > Math.ceil(kicksIn / 2)) problems.push(`instruments: ${unisons} all-together kicks of ${kicksIn} (want 1..${Math.ceil(kicksIn / 2)})`);
if (zdark) problems.push(`instruments: ${zdark} channel values got darker`);

// 6. parts
for (const mode of [1, 2]) {
  const A = new BeatLayer(beatStyle('')), B = new BeatLayer(beatStyle('')), D = new BeatLayer(beatStyle(''));
  for (const [x, part] of [[A, 'all'], [B, 'beat'], [D, 'drums']]) { x.setTrack(zgrid); x.drums = mode; x.part = part; }
  let over = 0, under = 0, drumsLit = 0;
  for (let t = 1; t < 5.6; t += dt) {
    const a = cols(), b = cols(), d = cols();
    A.apply(a, N, t, dt); B.apply(b, N, t, dt); D.apply(d, N, t, dt);
    for (let x = 0; x < COLS; x++) for (let j = 0; j < N * 3; j++) {
      const e = Math.min(1, b[x][j] + d[x][j]) - a[x][j]; over = Math.max(over, e); under = Math.max(under, -e);
      if (d[x][j] > 0.05) drumsLit++;
    }
  }
  if (over > (mode === 1 ? 0.02 : 0.15) || under > (mode === 1 ? 0.02 : 0.08)) problems.push(`parts, drums ${mode}: beat + drums vs all: ${over.toFixed(3)} brighter, ${under.toFixed(3)} darker`);
  if (!drumsLit) problems.push(`parts, drums ${mode}: the drums part drew nothing`);
}
{
  const P = new BeatLayer(beatStyle('')); P.setTrack(grid); P.drums = 1; P.part = 'beat';
  let t = 1;
  for (; t < 4; t += dt) P.apply(cols(), N, t, dt);
  P.part = 'all'; P.apply(cols(), N, t, dt);
  if (P.thump > 0.02 || P.streaks.length) problems.push(`parts: back to 'all' fired ${P.streaks.length} streaks, thump ${P.thump.toFixed(2)}`);
}

// 7. dance mode
{
  const db = Array.from({ length: 64 }, (_, i) => 1 + i * 0.5); // 33 s, 120 bpm
  const dgrid = { beats: db, accent: db.map((_, i) => (i % 4 ? 0.5 : 1)), bar: 0, sections: [1, 17],
    energy: db.map((x) => (x < 17 ? 0.25 : 0.95)), kick: { t: db.filter((_, i) => i % 2 === 0), a: db.map(() => 0.9) },
    snare: { t: db.filter((_, i) => i % 2 === 1).map((x) => x + 0.01), a: db.map(() => 0.9) }, hat: { t: db.map((x) => x + 0.25), a: db.map(() => 0.8) }, mel: { t: [], a: [] } };
  const D3 = new BeatLayer(beatStyle('')); D3.setTrack(dgrid); D3.drums = 3;
  const K = 4, on = Array(K).fill(0), off = Array(K).fill(0), flips = Array(K).fill(0), prev = Array(K).fill(false);
  const pats = new Set(); let same = 0, frames = 0, dropAll = false, ddark = 0;
  for (let t = 1; t < 32; t += dt) {
    const c = Array.from({ length: K }, () => new Float32Array(N * 3).fill(0.05));
    D3.apply(c, N, t, dt);
    const lv = c.map((a) => lum(a, Math.floor(N * 0.3)));
    for (let x = 0; x < K; x++) { const l = lv[x] > 0.6; if (l) on[x]++; else off[x]++; if (l !== prev[x]) flips[x]++; prev[x] = l; }
    for (const a of c) for (let j = 0; j < a.length; j++) if (a[j] < 0.05 - 1e-6) ddark++;
    if (lv.every((v) => Math.abs(v - lv[0]) < 0.05)) same++;
    frames++;
    if (D3.danceInfo) pats.add(`${D3.danceInfo.sec}:${D3.danceInfo.pat}`);
    if (t >= 17 && t < 17.3 && D3.danceInfo?.pat === 'drop' && lv.every((v) => v > 0.6)) dropAll = true;
  }
  for (let x = 0; x < K; x++) if (!on[x] || !off[x] || flips[x] < 6) problems.push(`dance: column ${x} on ${on[x]} off ${off[x]} flips ${flips[x]} (want both, >= 6 flips)`);
  if (same > frames * 0.5) problems.push(`dance: all columns alike in ${same} of ${frames} frames`);
  if (![...pats].some((p) => p.startsWith('0:')) || ![...pats].some((p) => p.startsWith('1:'))) problems.push(`dance: patterns ${[...pats]}`);
  if (!dropAll) problems.push('dance: the quiet -> loud section start did not hit every column');
  if (ddark) problems.push(`dance: ${ddark} channel values got darker`);
  const S3 = new BeatLayer(beatStyle('')); S3.setTrack(dgrid); S3.drums = 3;
  for (let t = 10; t < 12; t += dt) S3.apply(cols(), N, t, dt);
  S3.apply(cols(), N, 17.05, dt); // seek into the loud section
  if (S3.danceInfo?.pat === 'drop') problems.push('dance: a seek fired the drop');
  console.log(`dance: flips ${flips}, alike ${same}/${frames}, patterns ${[...pats]}`);

  // 7b. dance in FIGHT (punchReach, Yarden 5.12 "the meter is full even when I'm not punching"): the strip as the
  // one-column layout sends it (brightest of the five columns per height) covers under 45 % between punches, more
  // than 70 % right after a burst, and relaxes again within ~4 s. Misses: a reach that is right on the wire but whose
  // colour or brightness reads wrong on the real strip (coverage only).
  const cover = (c) => { let lit = 0; for (let i = 0; i < N; i++) if (c.some((a) => Math.max(a[i * 3], a[i * 3 + 1], a[i * 3 + 2]) > 0.1)) lit++; return lit / N; };
  const F = new BeatLayer(beatStyle('stronger')); F.setTrack(dgrid); F.drums = 3; F.punchReach = true;
  const covAt = (t0, t1, punchAt = []) => { const out = []; for (let t = t0; t < t1; t += dt) { if (punchAt.some((p) => Math.abs(p - t) < dt / 2)) F.punch(70); const c = Array.from({ length: COLS }, () => new Float32Array(N * 3)); F.apply(c, N, t, dt); out.push(cover(c)); } return out; };
  const idle = covAt(17.5, 24), burst = covAt(24, 26, [24, 24.4, 24.8, 25.2, 25.6]), relax = covAt(26, 31);
  const mx = (a) => Math.max(...a), avgOf = (a) => a.reduce((x, y) => x + y, 0) / a.length;
  if (!(mx(idle) < 0.45)) problems.push(`fight dance: idle coverage up to ${mx(idle).toFixed(2)} (want < 0.45 between punches)`);
  if (!(mx(burst) > 0.7)) problems.push(`fight dance: a punch burst reaches only ${mx(burst).toFixed(2)} of the strip (want > 0.7)`);
  if (!(mx(relax.slice(-60)) < 0.45)) problems.push(`fight dance: still ${mx(relax.slice(-60)).toFixed(2)} 4 s after the burst (want < 0.45)`);
  const J = new BeatLayer(beatStyle('stronger')); J.setTrack(dgrid); J.drums = 3; // outside FIGHT (jukebox): the full dance
  let jmax = 0; for (let t = 17.5; t < 24; t += dt) { const c = Array.from({ length: COLS }, () => new Float32Array(N * 3)); J.apply(c, N, t, dt); jmax = Math.max(jmax, cover(c)); }
  if (!(jmax > 0.8)) problems.push(`dance outside FIGHT shrank to ${jmax.toFixed(2)} (want the full height)`);
  console.log(`fight dance coverage: idle max ${mx(idle).toFixed(2)} avg ${avgOf(idle).toFixed(2)}, burst max ${mx(burst).toFixed(2)}, 4 s later ${mx(relax.slice(-60)).toFixed(2)}; jukebox max ${jmax.toFixed(2)}`);

  // 7c. the FIGHT beat dance rises and falls with every beat between punches (Yarden 5.12, after a live fight: "they're
  // supposed to really go up and down within their range" in mode 2): per beat, the one-column strip's lit height swings by
  // at least 0.12 of the strip (median over the beats) in beat_dance 2 with every drum mode, and in dance mode (drums 3,
  // which ignores beat_dance) for every beat_dance; still about half the strip at most (a snare streak may pass it). Before, drums 3 stood still (swing 0).
  // Misses: a swing that is on the beat in the model but late on the real strip (Bluetooth latency; see `latency`).
  const litH = (c) => { let top = 0; for (let i = 0; i < N; i++) if (c.some((a) => Math.max(a[i * 3], a[i * 3 + 1], a[i * 3 + 2]) > 0.1)) top = i + 1; return top / N; };
  for (const [variant, drums] of [['stronger', 0], ['stronger', 1], ['stronger', 2], ['stronger', 3], ['', 3], ['subtler', 3]]) {
    for (const [t0, t1, what] of [[2, 15, 'calm'], [17.5, 30, 'loud']]) {
      const B = new BeatLayer(beatStyle(variant)); B.setTrack(dgrid); B.drums = drums; B.punchReach = true;
      const hs = [];
      for (let t = t0 - 1; t < t1; t += dt) { const c = Array.from({ length: COLS }, () => new Float32Array(N * 3)); B.apply(c, N, t, dt); if (t >= t0) hs.push({ t, h: litH(c) }); }
      const sw = db.filter((b) => b >= t0 && b + 0.5 <= t1).map((b) => { const w = hs.filter((x) => x.t >= b && x.t < b + 0.5).map((x) => x.h); return Math.max(...w) - Math.min(...w); }).sort((x, y) => x - y);
      const med = sw[Math.floor(sw.length / 2)], top = Math.max(...hs.map((x) => x.h));
      if (!(med >= 0.12)) problems.push(`fight beat swing, beat_dance ${variant || 'as is'} drums ${drums} ${what}: the strip moves only ${med.toFixed(3)} per beat (want >= 0.12)`);
      if (!(top <= 0.55)) problems.push(`fight beat swing, beat_dance ${variant || 'as is'} drums ${drums} ${what}: reaches ${top.toFixed(2)} between punches (want <= 0.55)`);
      console.log(`fight beat swing ${variant || 'as is'}/${drums} ${what}: median ${med.toFixed(3)} per beat, top ${top.toFixed(2)}`);
    }
  }
}

// ---- flash mode
{
  const fgrid = { ...grid, accent: beats.map((_, i) => (i % 4 === 0 ? 1 : 0.3)) };
  const F = new BeatLayer(beatStyle('flash')); F.setTrack(fgrid); F.drums = 1;
  const peaks = [], gaps = []; let darker = false, partial = false, seekFire = false;
  for (let f = 0; f < 4 * FPS; f++) {
    const t = 0.9 + f * dt, c = cols();
    for (const a of c) for (let i = 0; i < a.length; i++) a[i] = 0.1;
    if (f === 2 * FPS) F.punch(100);
    F.apply(c, N, t, dt);
    for (const a of c) for (let i = 0; i < a.length; i++) if (a[i] < 0.1 - 1e-6) darker = true;
    const tot = c.reduce((s, a) => s + a.reduce((x, y) => x + y, 0), 0) / (COLS * N * 3) - 0.1;
    const bi = beats.findIndex((b) => b <= t && t < b + dt);
    if (bi >= 0) {
      peaks.push({ bi, tot, t });
      for (const a of c) if (lum(a, 0) - 0.3 < 0.05 || lum(a, N - 1) - 0.3 < 0.05 || Math.abs(lum(a, 0) - lum(a, N - 1)) > 1e-6) partial = true;
    }
    if (bi < 0 && beats.some((b) => t - b > 0.3 && t - b < 0.35)) gaps.push(tot);
  }
  if (peaks.length < 7) problems.push(`flash: only ${peaks.length} flashes on beat frames`);
  if (peaks.some((p) => p.tot < 0.05)) problems.push(`flash: a beat frame without a flash ${JSON.stringify(peaks.map((p) => p.tot.toFixed(3)))}`);
  if (partial) problems.push('flash: not the whole strip (floor and top differ or unlit)');
  if (gaps.some((g) => g > 0.005)) problems.push(`flash: still lit 0.3 s after a beat (${Math.max(...gaps).toFixed(3)})`);
  if (darker) problems.push('flash: made a pixel darker');
  const pre = peaks.filter((p) => p.t < 2.9), down = pre.filter((p) => p.bi % 4 === 0), weak = pre.filter((p) => p.bi % 4 !== 0);
  if (!(down.length && weak.length && Math.min(...down.map((p) => p.tot)) > Math.max(...weak.map((p) => p.tot)) * 1.3)) problems.push('flash: downbeats not brighter than weak beats');
  const after = peaks.filter((p) => p.t >= 2.9 && p.t < 3.6 && p.bi % 4 !== 0);
  if (!(after.length && after[0].tot > Math.max(...weak.map((p) => p.tot)) * 1.2)) problems.push('flash: a punch does not make the flash brighter');
  // a seek fires nothing on that frame
  let c = cols(); F.apply(c, N, 10.0001, dt); F.apply(c = cols(), N, 15.0001, dt);
  if (c.some((a) => a.some((x) => x > 0.02))) seekFire = true;
  if (seekFire) problems.push('flash: a seek flashed');
  console.log(`flash: ${peaks.length} flashes, downbeat ${down.length ? down[0].tot.toFixed(3) : '-'} vs weak ${weak.length ? weak[0].tot.toFixed(3) : '-'}, after a punch ${after.length ? after[0].tot.toFixed(3) : '-'}`);
}

// ---- mix mode (Yarden 5.12: the per-beat flash was too flickery; mix = the wave + a smooth swell)
{
  const mgrid = { ...grid, accent: beats.map((_, i) => (i % 4 === 0 ? 1 : 0.3)) };
  const frames = (style, drums = 0) => {
    const L = new BeatLayer(style); L.setTrack(mgrid); L.drums = drums; const out = [];
    for (let f = 0; f < 3 * FPS; f++) {
      const c = cols(); for (const a of c) for (let i = 0; i < a.length; i++) a[i] = 0.1;
      if (f === FPS) L.punch(80);
      L.apply(c, N, 0.9 + f * dt, dt); out.push(c);
    }
    return out;
  };
  const diff = (A, B) => { let d = 0; A.forEach((c, f) => c.forEach((a, k) => a.forEach((v, i) => { d = Math.max(d, Math.abs(v - B[f][k][i])); }))); return d; };
  const wave = frames(beatStyle(''));
  const m0 = frames({ ...beatStyle('mix'), mixFlash: 0 }), mh = frames({ ...beatStyle('mix'), mixFlash: 0.5 });
  if (diff(m0, wave) > 1e-6) problems.push(`mix 0 is not the wave (max diff ${diff(m0, wave)})`);
  // the top of the strip (only the swell reaches it): lit between beats, no hard steps, still swells on the beat
  let topLo = 1e9, topHi = 0, topStep = 0, prev = null, darker = false;
  const onB = [], mid = [];
  mh.forEach((c, f) => {
    const t = 0.9 + f * dt, top = lum(c[0], N - 1) - 0.3;
    if (t > 1.6) { topLo = Math.min(topLo, top); topHi = Math.max(topHi, top); if (prev != null && Math.abs(t - 1.9) > dt / 2) topStep = Math.max(topStep, Math.abs(top - prev)); } // not the punch frame (a punch may jump)
    prev = top;
    if (t > 1.6 && beats.some((b) => t - b >= 0.04 && t - b < 0.19)) onB.push(top);
    if (t > 1.6 && beats.some((b) => t - b >= 0.32 && t - b < 0.47)) mid.push(top);
    for (const a of c) for (const v of a) if (v < 0.1 - 1e-6) darker = true;
  });
  const avg = (xs) => xs.reduce((x, y) => x + y, 0) / Math.max(1, xs.length);
  if (!(topLo > 0.02 && topLo > 0.35 * topHi)) problems.push(`mix 0.5: the top goes dark between beats (lowest ${topLo.toFixed(3)} of ${topHi.toFixed(3)})`);
  if (!(topStep < 0.1)) problems.push(`mix 0.5: hard on/off at the top (step ${topStep.toFixed(3)})`);
  if (!(avg(onB) > avg(mid) * 1.05)) problems.push(`mix 0.5: the top does not swell with the beat (${avg(onB).toFixed(3)} vs ${avg(mid).toFixed(3)})`);
  if (darker) problems.push('mix: made a pixel darker');
  // the instrument drums (drum_hits 2) still draw in mix, as with the wave
  const md = frames({ ...beatStyle('mix'), mixFlash: 0.5 }, 2);
  if (!(diff(md, mh) > 0.2)) problems.push(`mix: the instrument drums are not drawn (${diff(md, mh).toFixed(3)})`);
  console.log(`mix: 0 = wave (diff ${diff(m0, wave).toExponential(1)}), 0.5 top ${topLo.toFixed(2)}..${topHi.toFixed(2)}, step ${topStep.toFixed(3)}, swell ${avg(onB).toFixed(3)} vs ${avg(mid).toFixed(3)}, drums diff ${diff(md, mh).toFixed(2)}`);
}

// ---- smooth mode (beat_dance = 6, Yarden 5.12 "too flickery: change with the song's rhythm, not on and off")
{
  const sgrid = { ...grid, accent: beats.map((_, i) => (i % 4 === 0 ? 1 : 0.5)),
    hat: { t: beats.flatMap((b) => [b + 0.125, b + 0.375]), a: beats.flatMap(() => [1, 1]) }, mel: { t: beats.filter((_, i) => i % 4 === 1), a: beats.filter((_, i) => i % 4 === 1).map(() => 1) } };
  const watch = (style, drums, punchAt = -1) => {
    const L = new BeatLayer(style); L.setTrack(sgrid); L.drums = drums;
    const fl = [], hue = []; let darker = false;
    for (let f = 0; f < 8 * FPS; f++) {
      const t = 0.9 + f * dt, c = cols(); for (const a of c) for (let i = 0; i < a.length; i++) a[i] = 0.1;
      if (f === punchAt) L.punch(100);
      L.apply(c, N, t, dt);
      for (const a of c) for (const v of a) if (v < 0.1 - 1e-6) darker = true;
      // the lower lights of every column (LED 2 and a few up), and the colour of the middle column
      fl.push({ t, v: c.map((a) => lum(a, 2) + lum(a, Math.round(N * 0.08)) - 0.6) });
      const a = c[2], i = 2, r = a[i * 3] - 0.1, g = a[i * 3 + 1] - 0.1, b = a[i * 3 + 2] - 0.1, m = Math.max(r, g, b, 1e-6);
      hue.push([r / m, g / m, b / m]);
    }
    return { fl: fl.filter((x) => x.t > 2), hue: hue.slice(Math.round(1.1 * FPS)), darker };
  };
  const stats = (w) => {
    const all = w.fl.flatMap((x) => x.v), lo = Math.min(...all), hi = Math.max(...all);
    let jump = 0; for (let f = 1; f < w.fl.length; f++) for (let c = 0; c < COLS; c++) jump = Math.max(jump, Math.abs(w.fl[f].v[c] - w.fl[f - 1].v[c]));
    const after = w.fl.filter((x) => beats.some((b) => x.t - b >= 0.04 && x.t - b < 0.19)), late = w.fl.filter((x) => beats.some((b) => x.t - b >= 0.32 && x.t - b < 0.47));
    const mean = (xs) => xs.reduce((s, x) => s + x.v.reduce((p, q) => p + q, 0) / COLS, 0) / Math.max(1, xs.length);
    let hueMove = 0; for (let f = 0; f < w.hue.length; f += 30) for (let g = f; g < w.hue.length; g += 30) hueMove = Math.max(hueMove, Math.hypot(...w.hue[f].map((x, j) => x - w.hue[g][j])));
    return { lo, hi, ratio: lo / Math.max(hi, 1e-6), jump, pulse: mean(after) / Math.max(mean(late), 1e-6), hueMove };
  };
  const live = stats(watch(beatStyle(''), 0)); // the wave alone
  // the swell alone (drums off; the instrument drums on top are checked below)
  const sm = stats(watch({ ...beatStyle('smooth'), smoothness: 0.6 }, 0));
  const calm = stats(watch({ ...beatStyle('smooth'), smoothness: 1 }, 0)), lively = stats(watch({ ...beatStyle('smooth'), smoothness: 0 }, 0));
  const sw = watch({ ...beatStyle('smooth'), smoothness: 0.6 }, 2), sp = stats(watch({ ...beatStyle('smooth'), smoothness: 0.6 }, 0, 3 * FPS));
  if (!(sm.lo > 0.08)) problems.push(`smooth: the lower lights go dark (lowest ${sm.lo.toFixed(3)})`);
  if (!(sm.ratio > 0.4)) problems.push(`smooth: still switches on and off (lowest/highest ${sm.ratio.toFixed(2)}; live wave ${live.ratio.toFixed(2)})`);
  if (!(sm.jump < 0.4)) problems.push(`smooth: a hard step between frames (${sm.jump.toFixed(3)}; live wave ${live.jump.toFixed(3)})`);
  if (!(sm.pulse > 1.08)) problems.push(`smooth: does not follow the beat (just after / late in the beat ${sm.pulse.toFixed(2)})`);
  if (!(sm.hueMove > 0.15)) problems.push(`smooth: the colour does not move with the music (${sm.hueMove.toFixed(3)})`);
  if (!(calm.jump < sm.jump && sm.jump < lively.jump && calm.ratio > lively.ratio)) problems.push(`smooth: the smoothness slider does not calm it (jump ${lively.jump.toFixed(3)} / ${sm.jump.toFixed(3)} / ${calm.jump.toFixed(3)}, ratio ${lively.ratio.toFixed(2)} / ${calm.ratio.toFixed(2)})`);
  if (!(lively.ratio > 0.25)) problems.push(`smooth 0: goes dark (${lively.ratio.toFixed(2)})`);
  if (!(sp.hi > sm.hi * 1.15)) problems.push(`smooth: a punch does not make it brighter (${sp.hi.toFixed(3)} vs ${sm.hi.toFixed(3)})`);
  if (sw.darker) problems.push('smooth: made a pixel darker');
  { // never dark while music plays, also with no grid (not loaded yet / none for the track); dark without music
    const g0 = new BeatLayer(beatStyle('smooth')); g0.setTrack(null); g0.drums = 2;
    let lit = 0, dark = 0;
    for (let f = 0; f < 30; f++) { const c = cols(); g0.apply(c, N, 0.5 + f * dt, dt); lit = Math.max(lit, lum(c[0], 2)); }
    const c = cols(); g0.apply(c, N, null, dt); dark = Math.max(...c.map((a) => Math.max(...a)));
    const w0 = new BeatLayer(beatStyle('')); w0.setTrack(null); const cw = cols(); w0.apply(cw, N, 1, dt);
    if (!(lit > 0.1)) problems.push(`smooth: dark with music but no grid (${lit.toFixed(3)})`);
    if (dark > 0) problems.push('smooth: lit with no music');
    if (cw.some((a) => a.some((v) => v > 0))) problems.push('wave: draws with no grid (should stay as before)');
  }
  { // the instrument drums (drum_hits 2) still draw on top of the smooth swell (Yarden 5.12: instruments look good)
    const on = new BeatLayer({ ...beatStyle('smooth') }), off = new BeatLayer({ ...beatStyle('smooth') }); on.setTrack(sgrid); off.setTrack(sgrid); on.drums = 2; off.drums = 0;
    let d = 0;
    for (let f = 0; f < 4 * FPS; f++) { const a = cols(), b = cols(), t = 0.9 + f * dt; on.apply(a, N, t, dt); off.apply(b, N, t, dt); a.forEach((x, c) => x.forEach((v, i) => { if (i / 3 > 0.4 * N) d = Math.max(d, v - b[c][i]); })); }
    if (!(d > 0.2)) problems.push(`smooth: the instrument drums are not drawn above the swell (${d.toFixed(3)})`);
  }
  console.log(`smooth: lowest/highest ${sm.ratio.toFixed(2)} (live wave ${live.ratio.toFixed(2)}), step ${sm.jump.toFixed(3)} (live ${live.jump.toFixed(3)}), beat pulse ${sm.pulse.toFixed(2)}, colour move ${sm.hueMove.toFixed(2)}, slider 0/1 step ${lively.jump.toFixed(3)}/${calm.jump.toFixed(3)}`);
}

// ---- riff lead (Yarden 5.12, Pantera "Walk": the lights should sit on the guitar riff, not the drum grid)
{
  // a riff off the beat grid: hits at 0.3 s and 0.8 s into every 2 s bar, a stop (silence) from 1.6 to 2.0 s
  const rt = [], ra = [], gtr = [];
  for (let bar = 0; bar < 10; bar++) { rt.push(1 + bar * 2, 1.3 + bar * 2, 1.8 + bar * 2); ra.push(1, 0.6, 0.6); }
  for (let t = 0; t < 22; t += 0.04) { const u = ((t - 1) % 2 + 2) % 2; gtr.push(t < 1 ? 0 : u >= 1.6 ? 0 : 0.85); }
  // the stop is 1.6..2.0 inside each bar; the bar's first hit (u = 0) is the riff coming back
  rt.splice(0, rt.length, ...rt.filter((_, i) => i % 3 !== 2)); ra.splice(0, ra.length, ...ra.filter((_, i) => i % 3 !== 2));
  // kicks 0.4 s off the riff, so all-columns moments from kicks cannot pass for the riff's
  // (plus one kick right on the riff at 5.31, 10 ms after the hit at 5.3)
  const offKick = [...grid.kick.t.map((t) => t + 0.4), 5.31].sort((a, b) => a - b);
  const base = { ...grid, accent: beats.map(() => 0.8), kick: { t: offKick, a: offKick.map(() => 1) }, riff: { t: rt, a: ra }, gtr, mel: { t: [], a: [] }, hat: { t: [], a: [] } };
  const lead = { ...base, lead: 'riff' };
  const run = (g, style, drums, f) => {
    const L = new BeatLayer(style); L.setTrack(g); L.drums = drums; const out = [];
    for (let t = 0.9; t < 9; t += dt) { const c = cols(); L.apply(c, N, t, dt); out.push({ t, c, v: f(c) }); }
    return out;
  };
  const floorAll = (c) => c.reduce((s, a) => s + lum(a, 2), 0);
  const avg = (xs) => xs.reduce((a, b) => a + b, 0) / Math.max(1, xs.length);
  // 1. without lead the riff data changes nothing (other tracks stay as they are)
  const plain = run(base, beatStyle(''), 2, floorAll), none = run({ ...grid, accent: beats.map(() => 0.8), kick: base.kick, mel: { t: [], a: [] }, hat: { t: [], a: [] } }, beatStyle(''), 2, floorAll);
  if (plain.some((x, i) => Math.abs(x.v - none[i].v) > 1e-9)) problems.push('riff: riff data without lead changed the lights');
  // 2. lead: the pump rises right after riff hits, not after beats that have no riff hit
  for (const [name, st] of [['wave', beatStyle('')], ['mix', { ...beatStyle('mix'), mixFlash: 0.5 }], ['smooth', beatStyle('smooth')]]) {
    const w = run(lead, st, 0, floorAll);
    const rise = (t0) => { const a = w.find((x) => x.t >= t0 - 0.03), b = w.find((x) => x.t >= t0 + 0.08); return a && b ? b.v - a.v : 0; };
    const onRiff = rt.filter((t) => t > 1.5 && t < 8.5).map(rise);
    const onBeatOnly = beats.filter((b) => b > 1.5 && b < 8.5 && rt.every((r) => Math.abs(r - b) > 0.2)).map(rise);
    if (!(avg(onRiff) > 0.05 && avg(onRiff) > 3 * Math.max(0, avg(onBeatOnly)))) problems.push(`riff ${name}: the pump does not follow the riff (rise on riff hits ${avg(onRiff).toFixed(3)}, on beats without one ${avg(onBeatOnly).toFixed(3)})`);
    // 3. the stops: the layer dims while the guitar is silent
    const inStop = avg(w.filter((x) => { const u = ((x.t - 1) % 2 + 2) % 2; return u > 1.7 && u < 1.95 && x.t > 2; }).map((x) => x.v));
    const playing = avg(w.filter((x) => { const u = ((x.t - 1) % 2 + 2) % 2; return u > 0.9 && u < 1.5 && x.t > 2; }).map((x) => x.v));
    if (!(inStop < 0.5 * playing)) problems.push(`riff ${name}: the stops do not dim (${inStop.toFixed(3)} vs ${playing.toFixed(3)} while playing)`);
    console.log(`riff ${name}: rise on riff ${avg(onRiff).toFixed(3)} vs beats without ${avg(onBeatOnly).toFixed(3)}, stop ${inStop.toFixed(3)} vs playing ${playing.toFixed(3)}`);
  }
  // 6. a fast riff (loudness dipping to 0.35 between notes every 70 ms, Metallica) does not dim; only stops do
  {
    const fast = { ...lead, gtr: gtr.map((_, i) => (i % 2 ? 0.35 : 0.9)) };
    const L = new BeatLayer(beatStyle('')); L.setTrack(fast); L.drums = 0;
    let lo = 1; for (let t = 0.9; t < 6; t += dt) { L.apply(cols(), N, t, dt); if (t > 1.5) lo = Math.min(lo, L.gate); }
    if (!(lo > 0.95)) problems.push(`riff: a fast riff's dips dim the layer (gate down to ${lo.toFixed(2)})`);
  }
  // 5. dance (drums 3): columns turn on only on riff hits, not on the beat grid
  {
    const L = new BeatLayer(beatStyle('')); L.setTrack(lead); L.drums = 3;
    const changes = []; let prev = null;
    for (let t = 0.9; t < 9; t += dt) {
      const c = cols(); L.apply(c, N, t, dt);
      const on = c.map((a) => lum(a, Math.round(N * 0.4)) > 0.3 ? 1 : 0).join('');
      if (prev != null && t > 1.2 && [...on].some((x, k) => x === '1' && prev[k] === '0')) changes.push(+t.toFixed(3)); // a column turns on
      prev = on;
    }
    const offRiff = changes.filter((t) => !rt.some((r) => t - r >= -0.005 && t - r < 0.06));
    if (!(changes.length >= 4 && offRiff.length === 0)) problems.push(`riff dance: column pattern changes off the riff ${JSON.stringify(offRiff)} (of ${changes.length})`);
    console.log(`riff dance: ${changes.length} pattern changes, ${offRiff.length} off the riff`);
  }
  // 4. instruments (drums 2): the melody column's hits are the riff's; the riff coming back lights every column
  {
    const L = new BeatLayer(beatStyle('')); L.setTrack(lead); L.drums = 2;
    const mel = [], all = [], other = []; const own = L.drumHits.bind(L);
    L.drumHits = (t) => { const h = own(t); for (const x of h) (x.kind === 'mel' ? mel : other).push(+x.t.toFixed(3)); return h; };
    let lu = L.lastUnison;
    for (let t = 0.9; t < 9; t += dt) { L.apply(cols(), N, t, dt); if (L.lastUnison !== lu) { lu = L.lastUnison; all.push(+lu.toFixed(3)); } }
    const want = rt.filter((t) => t >= 1 && t < 9), wantAll = want.filter((t) => ra[rt.indexOf(t)] === 1);
    if (JSON.stringify(mel) !== JSON.stringify(want)) problems.push(`riff instruments: melody hits ${JSON.stringify(mel)} are not the riff ${JSON.stringify(want)}`);
    if (JSON.stringify(all) !== JSON.stringify(wantAll)) problems.push(`riff instruments: all-columns moments ${JSON.stringify(all)}, want the riff coming back ${JSON.stringify(wantAll)}`);
    // drum hits off the riff are dropped (on Walk the drum detection mostly misses the riff); on it they stay
    if (JSON.stringify(other) !== JSON.stringify([5.31])) problems.push(`riff instruments: drum hits ${JSON.stringify(other)}, want only the one on the riff [5.31]`);
    console.log(`riff instruments: drums kept ${JSON.stringify(other)}, melody ${mel.length}/${want.length} on the riff, all columns at ${JSON.stringify(all)}`);
  }
}

console.log(`instruments: ${unisons}/${kicksIn} kicks all together, ${JSON.stringify(Object.fromEntries(Object.entries(lit).map(([k, v]) => [k, [...v]])))}`);
console.log(`kicks ${base.kicks.length}/${expectK.length} on the frame, snares ${base.snares.length}/${expectS.length}, latency ok: ${near(late.kicks, expectLate, 0.2)}`);
console.log(problems.length ? `PROBLEMS:\n- ${problems.join('\n- ')}` : 'NO PROBLEMS');
process.exit(problems.length ? 1 : 0);
