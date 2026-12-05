// Golden frames for the brain's beat layer (src/led/beat/layer.rs), made by the sim's own
// BeatLayer (simulator/web/js/beatlayer.js): BEAT_STYLE and the "stronger" style (beat_dance 2),
// drum hits 0, 1 and 2, the riff lead with its guitar gate, and the punch duck (scaleLayer).
//
//   node brain-rs/led/testdata/beat_golden.mjs > brain-rs/led/testdata/beat_golden.json
//
// Same inputs both sides: the grid, the music position per frame (with a seek and a stretch with
// no music), punches, and a base frame (the FIGHT frame as bytes). Each recorded frame is the
// result as bytes (round(v * 255)), the way the brain sends it.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { BeatLayer, BEAT_STYLE, beatStyle } from '../../../simulator/web/js/beatlayer.js';
import { scaleLayer } from '../../../simulator/web/js/controls.js';

const here = fileURLToPath(new URL('.', import.meta.url));
// A real grid: the first 9 s of a track (irregular periods, real accents).
const all = JSON.parse(readFileSync(here + '../../../music/beats.json', 'utf8'))['01-doom-rip-and-tear.mp3'];
const keep = all.beats.map((t, i) => i).filter((i) => all.beats[i] < 9);
const grid = { beats: keep.map((i) => all.beats[i]), accent: keep.map((i) => all.accent[i]) };

const N = 40, DT = 1 / 40, FRAMES = 360;
// Base frame: ember lower lights in columns 0 and 2, cyan in 1, column 3 dark (colour = fallback);
// it changes over time so the slow tint follows it. src/led/beat/layer/tests.rs rebuilds it (`base`).
function base(f, c, i) {
  const y = i / N, w = Math.max(0, 1 - y / 0.4);
  const tri = (f * 3 + c * 37) % 200, pulse = 0.3 + 0.7 * Math.abs(tri - 100) / 100; // integer maths: exact in Rust too
  if (c === 3) return [0, 0, f > 200 ? Math.round(120 * w) : 0];
  const rgb = c === 1 ? [10, 140, 220] : [230, 70 + 20 * c, 10];
  return rgb.map((x) => Math.round(x * w * pulse));
}
// Music position: plays from 0.2 s; a seek forward at frame 150; no music for frames 240-259.
function pos(f) {
  if (f >= 240 && f < 260) return null;
  if (f >= 150) return 5.0 + (f - 150) * DT;
  return 0.2 + f * DT;
}
const punches = { 40: 80, 45: 30, 120: 100, 170: 55, 300: 90 };

// A grid trimmed to the window [t0, t1] of a real track (drum hits, riff and beats keep their
// strengths; `gtr` stays whole up to t1, it is indexed by t / 0.04 from the file start).
function window(name, t0, t1) {
  const e = JSON.parse(readFileSync(here + '../../../music/beats.json', 'utf8'))[name];
  const cut = (t, a) => { const i = t.map((x, j) => j).filter((j) => t[j] >= t0 && t[j] < t1); return { t: i.map((j) => t[j]), a: i.map((j) => a[j]) }; };
  const b = cut(e.beats, e.accent);
  const g = { beats: b.t, accent: b.a };
  for (const k of ['kick', 'snare', 'hat', 'mel']) g[k] = cut(e[k].t, e[k].a);
  if (e.lead) { g.lead = e.lead; g.riff = cut(e.riff.t, e.riff.a); g.gtr = e.gtr.slice(0, Math.ceil(t1 / 0.04) + 2); }
  return g;
}

// opts: style, drums, grid, off (added to the music position), gain(f) (the punch duck), every
function run(opts, K = 4) {
  const { style, drums = 0, grid: gr = grid, off = 0, gain = () => 1, every = 3, punch = punches } = opts;
  const layer = new BeatLayer(style);
  layer.drums = drums;
  layer.setTrack(gr);
  const out = [];
  for (let f = 0; f < FRAMES; f++) {
    if (punch[f] != null) layer.punch(punch[f]);
    const bytes = [], cols = [];
    for (let c = 0; c < K; c++) {
      const a = new Float64Array(N * 3);
      for (let i = 0; i < N; i++) { const p = base(f, c, i); bytes.push(...p); a[i * 3] = p[0] / 255; a[i * 3 + 1] = p[1] / 255; a[i * 3 + 2] = p[2] / 255; }
      cols.push(a);
    }
    const p = pos(f);
    scaleLayer(cols, gain(f), () => layer.apply(cols, N, p == null ? null : p + off, DT));
    if (f % every === 0) out.push({ f, rgb: cols.flatMap((a) => Array.from(a, (v) => Math.round(Math.min(1, Math.max(0, v)) * 255))) });
  }
  return out;
}

// The punch duck of brainleds.punchDuck(): 0.1 while a punch plays (here 12 frames), back to 1 over 0.25 s.
const duck = (f) => { const at = [40, 120, 300].find((p) => f >= p && f < p + 12 + 10); if (at == null) return 1; return f < at + 12 ? 0.1 : 0.1 + 0.9 * (f - at - 12) / 10; };
const gains = Object.fromEntries(Array.from({ length: FRAMES }, (_, f) => [f, duck(f)]).filter(([, g]) => g !== 1));

const stronger = beatStyle('stronger');
const doom = window('01-doom-rip-and-tear.mp3', 0, 10.6);
const walk = window('07-pantera-walk.mp3', 19, 31); // played from 20.2 s: guitar stops at 20-30 s dim the layer
// Fast riff with many full-strength hits less than 0.8 s apart: the riff-return gap
const met = window('15-metallica-master-of-puppets.mp3', 4, 16); // played from 4.2 s
// A track with strong kicks on accented beats (the all-columns moment of instruments mode)
const uni = window('04-need-to-be-strong.mp3', 0, 10.6);
const scenarios = [
  { name: 'default', latency: 0, frames: run({ style: BEAT_STYLE }) },
  { name: 'latency_0.2', latency: 0.2, frames: run({ style: { ...BEAT_STYLE, latency: 0.2 } }) },
  { name: 'five_columns', latency: 0, k: 5, frames: run({ style: BEAT_STYLE }, 5) }, // odd count: the middle column is the only inner one
  // beat_dance 2 and drum hits as in Yarden's picks; own grids and (for the riff) own music position
  { name: 'stronger_drums0', latency: 0, style: 'stronger', drums: 0, every: 4, frames: run({ style: stronger, every: 4 }) },
  { name: 'stronger_drums2_doom', latency: 0, style: 'stronger', drums: 2, every: 4, grid: doom, frames: run({ style: stronger, drums: 2, grid: doom, every: 4 }) },
  { name: 'stronger_drums2_unison', latency: 0, style: 'stronger', drums: 2, every: 4, grid: uni, frames: run({ style: stronger, drums: 2, grid: uni, every: 4 }) },
  { name: 'stronger_drums2_riff_walk', latency: 0, style: 'stronger', drums: 2, every: 4, grid: walk, off: 20, frames: run({ style: stronger, drums: 2, grid: walk, off: 20, every: 4 }) },
  { name: 'stronger_drums2_riff_metallica', latency: 0, style: 'stronger', drums: 2, every: 4, grid: met, off: 4, frames: run({ style: stronger, drums: 2, grid: met, off: 4, every: 4 }) },
  { name: 'default_drums1_doom', latency: 0, style: 'default', drums: 1, every: 4, grid: doom, frames: run({ style: BEAT_STYLE, drums: 1, grid: doom, every: 4 }) },
  { name: 'stronger_drums1_riff_walk', latency: 0.1, style: 'stronger', drums: 1, every: 4, grid: walk, off: 20, frames: run({ style: { ...stronger, latency: 0.1 }, drums: 1, grid: walk, off: 20, every: 4 }) },
  { name: 'stronger_drums2_gain', latency: 0, style: 'stronger', drums: 2, every: 4, grid: doom, gains, frames: run({ style: stronger, drums: 2, grid: doom, gain: (f) => gains[f] ?? 1, every: 4 }) },
];
process.stdout.write(JSON.stringify({ k: 4, n: N, dt: DT, frames: FRAMES, grid, positions: Array.from({ length: FRAMES }, (_, f) => pos(f)), punches, scenarios }) + '\n');
