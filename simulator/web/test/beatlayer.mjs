// Timing and safety checks for js/beatlayer.js (card 930), plain node, no browser:
//   node simulator/web/test/beatlayer.mjs
// - a kick flash starts on the frame of the kick (within one 60 fps frame), not before;
// - a snare streak shows on the outer columns right after the snare;
// - `latency` moves the flashes later by that much;
// - a seek (jump in the music position) fires nothing on that frame;
// - the layer only adds light: no channel of the input frame gets darker.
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

console.log(`kicks ${base.kicks.length}/${expectK.length} on the frame, snares ${base.snares.length}/${expectS.length}, latency ok: ${near(late.kicks, expectLate, 0.2)}`);
console.log(problems.length ? `PROBLEMS:\n- ${problems.join('\n- ')}` : 'NO PROBLEMS');
process.exit(problems.length ? 1 : 0);
