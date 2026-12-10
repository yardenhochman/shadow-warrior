// FIGHT dancing lights rest at 80 % of the strip, not 100 % (Yarden 9.12: "never fill the bar all the way with them, because then you can't see
// them. At most 80% or so. While dancing it's fine if they fill momentarily, just not stay full for seconds. Right now this happens when you
// punch continuously"). Measured on the frames the simulator's BrainLeds renders (the 180-LED strip, defaults, Punch v2, Doom from music/beats.json,
// the 2-second stretch with the highest song energy): power 60 every 200 ms for 5 s in FIGHT, beat_dance 2, drum_hits 2 (instruments, the engine's
// default) and 3 (dance). The dance's own light = the strip right after the beat layer minus the strip right before it (Punch v2's compose hook sees
// both: the punch's flash and ring are laid over the dance afterwards, so a power-60 punch every 200 ms would hide it in the final frame).
// What is measured is the STRIP the real rig shows (layout 'one': the per-LED MAX over the five columns, 9.12 second round: the first version of this test
// took the median column and so hid the tallest one, the melody column, which kept the top LED dimly lit for seconds): the strip's dance height at a frame =
// the highest LED that still has half of the strip's brightest dance light (the glow's soft edge counts half); plus the level of the top LED itself.
//   node simulator/web/test/dance_rest80.mjs          (DUMP=1 prints the per-frame heights)
// Checked per mode: the meter follower is full (this is the case Yarden meant); the resting height (the lowest the dance gets from 3 s on) is <= 0.84
// (0.8 plus the glow's soft edge); the strip's dance is above 0.85 for no more than 330 ms in a row (600 ms in the dance mode, whose beat pump is unchanged) and above 0.9 for no more than 300 ms; the top LED is
// lit (dance light >= 15 %) in at most half of the frames and never for more than 400 ms in a row; the peak still reaches the top (instruments >= 0.95; the dance
// mode's beat peak is the song's energy height 0.55 + 0.45 x energy, so >= 0.9); without punches the dance stays the lower part (< 0.7).
// Since the 9.12 third round (punch ring sets the dance level) the runs are power 60 and power 100 and the peak check is: the beats still pump the dance up
// to the punch's level (V2.ringTop: 0.63 at power 60 since 10.12, 0.58 before; 0.85 at power 100), no longer to the top; the compose cuts the dance above the level.
// A bug this still misses: the bridge's gamma / WLED colour handling (the e2e tests measure the wire), a song whose beats are sparser than Doom's
// (verify_9dec_frames.mjs adds a quiet stretch as info) and a 15 % light on the top LED that the real strip's gamma makes invisible anyway (the threshold is a
// linear value, not what the eye sees).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const web = path.join(here, '..');
const dir = path.join(web, 'js/led-wasm');
const w = await import(path.join(dir, 'shadow_warrior_led_wasm.js'));
w.initSync({ module: fs.readFileSync(path.join(dir, 'shadow_warrior_led_wasm_bg.wasm')) });
const realFetch = globalThis.fetch;
globalThis.fetch = async (u) => { const s = String(u); if (s.startsWith('file:')) return new Response(fs.readFileSync(new URL(s)), { headers: { 'content-type': 'application/wasm' } }); throw new Error('no network'); };
const { BrainLeds } = await import(path.join(web, 'js/brainleds.js'));
const { ArenaState } = await import(path.join(web, 'js/state_machine.js'));
const { scorePunch } = await import(path.join(web, 'js/scoring.js'));
const { defaults } = await import(path.join(web, 'js/config.js'));
const { beatStyle } = await import(path.join(web, 'js/beatlayer.js'));
const V2 = await import(path.join(web, 'lab/punchv2.js'));
const V2D = Object.fromEntries(V2.PARAMS.map((d) => [d.key, d.def]));
globalThis.fetch = realFetch;

const N = 180, FPS = 60, DT = 1 / FPS, LIT = 0.15; // a column with less dance light than this is dark
const beats = JSON.parse(fs.readFileSync(path.join(web, '../../music/beats.json'), 'utf8'));
const FILE = '01-doom-rip-and-tear.mp3';
// The song position to start at: the 2-second stretch (3 s to 5.1 s into the run) with the highest song energy, so the dance mode (whose peak height is
// 0.55 + 0.45 x the song's energy) can reach the top at all; the other windows only make the peak lower, the resting height is the same.
const energyAt = (t) => { const g = beats[FILE], b = g.beats; let i = 0; while (i < b.length - 1 && b[i + 1] <= t) i++; return g.energy[i]; };
let T0 = 20, bestE = -1;
for (let t = 20; t < 150; t += 0.5) { let m = 1; for (let u = t + 3; u <= t + 5.1; u += 0.1) m = Math.min(m, energyAt(u)); if (m > bestE) { bestE = m; T0 = t; } }
let bad = 0;
const check = (ok, msg) => { if (!ok) { bad++; console.log(`FAIL  ${msg}`); } else console.log(`ok    ${msg}`); };
const info = (msg) => console.log(`info  ${msg}`);
const lum = (f, i) => Math.max(f[i * 3], f[i * 3 + 1], f[i * 3 + 2]);
globalThis.performance ??= { now: () => Date.now() };

/** One run: FIGHT, the song at T0, `punchEvery` seconds between power-60 punches for `punchSecs`, `secs` in all; per frame the 5 columns' RGB. */
function run({ drums, power = 60, punchEvery = 0.2, punchSecs = 5, secs = 8 }) {
  const cfg = { ...defaults(), beat_dance: 2, drum_hits: drums };
  const b = new BrainLeds(cfg); b.pin = 'inferno'; b.gate.fightstart = false; b.enter(ArenaState.Fight, N);
  b.beatGrids = beats; b.music = () => ({ file: FILE, t: T0 + b.__t });
  const orig = b.r.punch_v2_compose.bind(b.r); let frame = null;
  b.r.punch_v2_compose = (c, base, a) => { (frame ??= [])[c] = { base: Float32Array.from(base), dance: Float32Array.from(a), cap: b.r.v2_dance_cap?.() ?? 1 }; return orig(c, base, a); };
  b.beat.s = { ...beatStyle('stronger'), mixFlash: cfg.beat_flash_mix, smoothness: cfg.beat_smooth }; b.beat.drums = drums;
  const rig = { n: N, cols: Array.from({ length: 5 }, () => new Float32Array(N * 3)) }, out = [], bg = [];
  b.__t = 0; let nextPunch = 0.1;
  for (let k = 0; k < Math.round(secs * FPS); k++) {
    b.__t += DT;
    while (punchEvery > 0 && b.__t >= nextPunch && nextPunch <= punchSecs + 0.1) { b.beatDistanceMs = () => 400; b.punch(power, scorePunch(cfg, power, 1)); nextPunch += punchEvery; }
    for (const c of rig.cols) c.fill(0);
    frame = null; b.render(DT, rig, 0, 1000);
    out.push(frame); bg.push(b.r.meter_background());
  }
  return { out, bg, t: (k) => (k + 1) * DT };
}

/** The strip's dance height: the share of the strip up to the highest LED that still has at least half of the strip's brightest dance light (and at least LIT).
 *  The strip is what the rig shows: the per-LED max over the columns of (after the beat layer - before it). Also the top LED's own dance light. */
function stripDance(cols) {
  const d = new Float32Array(N);
  // the compose's cut (9.12 fourth round: the beat layer fills up to the punch's level and the cut at the level less the beat's drop makes it bounce): the same
  // soft edge as led::punch_v2 cap_dance, so this is the dance light the strip shows, without the flash and rings drawn over it
  const cut = (c, i) => (c.cap >= 1 ? 1 : Math.min(1, Math.max(0, (c.cap * (N - 1) + 0.5 - i) / 2)));
  for (const c of cols) for (let i = 0; i < N; i++) d[i] = Math.max(d[i], (lum(c.dance, i) - lum(c.base, i)) * cut(c, i));
  let peak = 0;
  for (let i = 0; i < N; i++) peak = Math.max(peak, d[i]);
  let top = -1;
  if (peak >= LIT) for (let i = 0; i < N; i++) if (d[i] >= peak / 2) top = i;
  return { h: (top + 1) / N, topLed: d[N - 1] };
}
/** Per frame: the strip's dance height and the top LED's dance light. */
const danceHeights = (A) => A.out.map(stripDance);

const FROM = Math.round(3 * FPS), UPTO = Math.round(5.1 * FPS);
for (const drums of [2, 3]) for (const power of [60, 100]) {
  const A = run({ drums, power });
  const level = V2.ringTop(V2D, power); // Punch v2's dance level (9.12, third round): the punch's ring height, which the compose cuts the dance at
  const hs = danceHeights(A), h = hs.map((x) => x.h), top = hs.map((x) => x.topLed);
  const win = (v) => v.slice(FROM, UPTO);
  const rest = Math.min(...win(h)), peak = Math.max(...win(h));
  const stretch = (v, th) => { let r = 0, best = 0; for (const x of v) { r = x > th ? r + 1 : 0; best = Math.max(best, r); } return best * 1000 / FPS; };
  const long90 = stretch(win(h), 0.9), long85 = stretch(win(h), 0.85), mean = win(h).reduce((a, x) => a + x, 0) / (UPTO - FROM);
  const topLit = win(top).filter((x) => x >= LIT).length / (UPTO - FROM), topRun = stretch(win(top), LIT);
  info(`drums ${drums} power ${power}: strip (max over the columns) from 3 s to 5.1 s: min ${rest.toFixed(3)}, mean ${mean.toFixed(3)}, max ${peak.toFixed(3)}, longest stretch above 0.85 ${long85.toFixed(0)} ms, above 0.9 ${long90.toFixed(0)} ms; top LED lit in ${(topLit * 100).toFixed(0)} % of the frames, longest ${topRun.toFixed(0)} ms; meter background ${A.bg[4 * FPS].toFixed(2)} at 4 s`);
  if (process.env.DUMP) for (let k = FROM; k < UPTO; k++) console.log(`${(k / FPS).toFixed(2)} ${h[k].toFixed(3)} top ${top[k].toFixed(2)}`);
  check(A.bg[Math.round(4.5 * FPS)] > 0.99, `drums ${drums} power ${power}: the meter's background follower is full while punching (${A.bg[Math.round(4.5 * FPS)].toFixed(2)}): this is the case Yarden meant`);
  check(rest <= 0.84, `drums ${drums} power ${power}: the dance's resting height on the strip while punching continuously is about 80 % (<= 0.84: 0.8 and the glow's soft edge; strip ${rest.toFixed(3)})`);
  const max85 = drums === 3 ? 600 : 330; // the dance mode (unchanged since f7ad894) pumps a whole column pattern on the beat: one beat's pump is ~0.4 s above 0.85
  check(long85 <= max85 && long90 <= 300, `drums ${drums} power ${power}: it never stays nearly full on the strip: above 0.85 for at most ${max85} ms in a row (${long85.toFixed(0)} ms), above 0.9 for at most 300 ms (${long90.toFixed(0)} ms)`);
  check(topLit <= 0.5 && topRun <= 400, `drums ${drums} power ${power}: the top LED is dark between beats: lit (>= 15 %) in at most half of the frames (${(topLit * 100).toFixed(0)} %) and at most 400 ms in a row (${topRun.toFixed(0)} ms)`);
  // until 9.12 (third round) the peak had to reach the top (>= 0.95 / 0.9); now the level is the punch's ring height (at most 0.85) and the compose cuts the dance
  // above it, so the beats must still pump the dance up to the level (since the fourth round measured after the cut, which follows the beat: the dance rests
  // v2_dance_gap under the level and reaches it on the beats; the per-beat swing: dance_ring_level.mjs F)
  const needPeak = level - 0.05;
  check(peak >= needPeak, `drums ${drums} power ${power}: the beats still lift the dance up to the punch's level for a moment (strip after the cut ${peak.toFixed(3)} >= ${needPeak.toFixed(3)}, level ${level.toFixed(3)})`);
}
for (const drums of [2, 3]) {
  const C = run({ drums, punchEvery: 0 });
  const idleMax = Math.max(...danceHeights(C).map((x) => x.h).slice(FROM, UPTO));
  check(idleMax < 0.7, `drums ${drums}: without punches the dance is still the lower part (strip ${idleMax.toFixed(3)})`);
}
console.log(bad ? `${bad} PROBLEMS` : 'NO PROBLEMS');
process.exit(bad ? 1 : 0);
