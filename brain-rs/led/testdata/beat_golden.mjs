// Golden frames for the brain's beat layer (src/led/beat/layer.rs), made by the sim's own
// BeatLayer (simulator/web/js/beatlayer.js) with drums = 0 and BEAT_STYLE as is.
//
//   node brain-rs/led/testdata/beat_golden.mjs > brain-rs/led/testdata/beat_golden.json
//
// Same inputs both sides: the grid, the music position per frame (with a seek and a stretch with
// no music), punches, and a base frame (the FIGHT frame as bytes). Each recorded frame is the
// result as bytes (round(v * 255)), the way the brain sends it.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { BeatLayer, BEAT_STYLE } from '../../../simulator/web/js/beatlayer.js';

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

function run(style, K = 4) {
  const layer = new BeatLayer(style);
  layer.drums = 0;
  layer.setTrack(grid);
  const out = [];
  for (let f = 0; f < FRAMES; f++) {
    if (punches[f] != null) layer.punch(punches[f]);
    const bytes = [], cols = [];
    for (let c = 0; c < K; c++) {
      const a = new Float64Array(N * 3);
      for (let i = 0; i < N; i++) { const p = base(f, c, i); bytes.push(...p); a[i * 3] = p[0] / 255; a[i * 3 + 1] = p[1] / 255; a[i * 3 + 2] = p[2] / 255; }
      cols.push(a);
    }
    layer.apply(cols, N, pos(f), DT);
    if (f % 3 === 0) out.push({ f, rgb: cols.flatMap((a) => Array.from(a, (v) => Math.round(Math.min(1, Math.max(0, v)) * 255))) });
  }
  return out;
}

const scenarios = [
  { name: 'default', latency: 0, frames: run(BEAT_STYLE) },
  { name: 'latency_0.2', latency: 0.2, frames: run({ ...BEAT_STYLE, latency: 0.2 }) },
  { name: 'five_columns', latency: 0, k: 5, frames: run(BEAT_STYLE, 5) }, // odd count: the middle column is the only inner one
];
process.stdout.write(JSON.stringify({ k: 4, n: N, dt: DT, frames: FRAMES, grid, positions: Array.from({ length: FRAMES }, (_, f) => pos(f)), punches, scenarios }) + '\n');
