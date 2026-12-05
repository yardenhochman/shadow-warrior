// Edge-case golden frames for the brain's dance mode (drum hits 3, src/led/beat/layer/dance.rs), made by the sim's
// own BeatLayer.dance() (simulator/web/js/beatlayer.js). Complements beat_dance_golden.mjs (40 LEDs, 4-5 columns,
// mid-track windows) with what it does not reach: one, two and three columns, strip lengths 37 and 180, music
// before the first beat (negative step), a track's end (last beat and last riff hit passed: ri = riff length,
// b[i + 1] missing), a riff lead before its first hit (ri = 0), a first section after beat 0 (negative block and a
// negative hash input), a drop, a seek forward past 0.5 s into a drop's block 0, a seek back, and a track change
// mid-song (set_track) with a stretch without music.
//
//   node brain-rs/led/testdata/beat_dance_edge_golden.mjs > brain-rs/led/testdata/beat_dance_edge_golden.json
//
// Each scenario carries its own n (LEDs per column) and k (columns); its grids (names in the top-level `grids`) are
// switched at `tracks` frames.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { BeatLayer, beatStyle } from '../../../simulator/web/js/beatlayer.js';
import { scaleLayer } from '../../../simulator/web/js/controls.js';

const here = fileURLToPath(new URL('.', import.meta.url));
const beats = JSON.parse(readFileSync(here + '../../../music/beats.json', 'utf8'));
const DT = 1 / 40;
// tests.rs `base(f, c, i, n)`
function base(f, c, i, n) {
  const y = i / n, w = Math.max(0, 1 - y / 0.4);
  const tri = (f * 3 + c * 37) % 200, pulse = 0.3 + 0.7 * Math.abs(tri - 100) / 100;
  if (c === 3) return [0, 0, f > 200 ? Math.round(120 * w) : 0];
  const rgb = c === 1 ? [10, 140, 220] : [230, 70 + 20 * c, 10];
  return rgb.map((x) => Math.round(x * w * pulse));
}
function real(name) {
  if (GRIDS[name]) return GRIDS[name];
  const e = beats[name], g = { beats: e.beats, accent: e.accent, energy: e.energy, bar: e.bar, sections: e.sections };
  for (const k of ['kick', 'snare', 'hat', 'mel']) if (e[k]) g[k] = e[k];
  if (e.lead) { g.lead = e.lead; g.riff = e.riff; g.gtr = e.gtr; }
  return named(name, g);
}
// A synthetic grid: `count` beats every `step` s from `t0`, hits on every beat (kick), off-beat (snare) and
// eighth (hat), `energy(j)` per beat.
function synth({ count, t0 = 1, step = 0.5, bar = 0, sections, energy }) {
  const b = Array.from({ length: count }, (_, j) => +(t0 + j * step).toFixed(3));
  const hits = (off, every, a) => {
    const t = [], s = [];
    for (let x = t0 + off; x < t0 + count * step; x += every) { t.push(+x.toFixed(3)); s.push(a(t.length)); }
    return { t, a: s };
  };
  return {
    beats: b, accent: b.map((_, j) => (j % 4 === bar ? 1 : 0.3)), bar, sections,
    energy: b.map((_, j) => energy(j)),
    kick: hits(0, step, (j) => (j % 2 ? 0.7 : 1)), snare: hits(step / 2, step, () => 0.9), hat: hits(step / 4, step / 2, () => 0.8),
  };
}
const walk = '07-pantera-walk.mp3', bjorth = '11-bjorth-drums-of-midgard.mp3', doom = '01-doom-rip-and-tear.mp3';
const span = (frames, start, { seekAt = null, seekTo = 0, gap = null, seek2At = null, seek2To = 0 } = {}) =>
  Array.from({ length: frames }, (_, f) => {
    if (gap && f >= gap[0] && f < gap[1]) return null;
    if (seek2At != null && f >= seek2At) return seek2To + (f - seek2At) * DT;
    if (seekAt != null && f >= seekAt) return seekTo + (f - seekAt) * DT;
    return start + f * DT;
  });
// 20 beats from 1.0 s; the only section starts at beat 18 (block -2 for beats 0-1: hash(0*101 - 2*17 + 20) = hash(-14))
const GRIDS = {};
const named = (name, g) => { GRIDS[name] = g; return g; };
const tiny = named('tiny', synth({ count: 20, bar: 3, sections: [10.0], energy: (j) => 0.1 + 0.04 * j }));
// 120 beats from 1.0 s, sections at beats 0, 32, 64; quiet then loud at 64 (a drop)
const dropGrid = named('drop', synth({ count: 120, bar: 1, sections: [1.0, 17.0, 33.0], energy: (j) => (j < 64 ? 0.2 : 0.95) }));

const specs = [
  // one column, 40 LEDs: Bjorth from 0 s (first beat 11.03 s, downbeat 2: negative steps before it)
  { name: 'k1_bjorth_before_first_beat', k: 1, n: 40, reach: true, grids: [real(bjorth)], pos: span(640, 0), punches: { 100: 90, 500: 40 } },
  // two columns, 37 LEDs: Walk (riff lead) from 0 s, before the first riff hit (0.255 s) and first beat (0.606 s)
  { name: 'k2_n37_walk_riff_start', k: 2, n: 37, reach: true, grids: [real(walk)], pos: span(480, 0), punches: { 60: 100, 300: 20 } },
  // three columns, 180 LEDs: Walk's end (last riff 304.88 s, last beat 309.41 s), the jukebox height
  { name: 'k3_n180_walk_end_jukebox', k: 3, n: 180, reach: false, grids: [real(walk)], pos: span(560, 302) },
  // same end in FIGHT with punches, 180 LEDs
  { name: 'k3_n180_walk_end_fight', k: 3, n: 180, reach: true, grids: [real(walk)], pos: span(560, 302), punches: { 30: 100, 200: 70, 400: 100 } },
  // a first section after beat 0 (negative block, negative hash input), past the last beat
  { name: 'k4_tiny_late_section', k: 4, n: 40, reach: true, grids: [tiny], pos: span(520, 0), punches: { 80: 50 } },
  // the drop at beat 64 (33 s): a seek forward from 22.5 s past 0.5 s into its block 0 (jumped: no drop, new
  // palette), then a seek back into the quiet part (the drop played into: k1_n180_drop_jukebox, track change)
  { name: 'k5_drop_then_seek_forward_back', k: 5, n: 40, reach: true, grids: [dropGrid], pos: span(600, 20, { seekAt: 100, seekTo: 33.2, seek2At: 420, seek2To: 5 }), punches: { 150: 100 } },
  // jukebox through the drop, one column of 180 LEDs
  { name: 'k1_n180_drop_jukebox', k: 1, n: 180, reach: false, grids: [dropGrid], pos: span(400, 30) },
  // a track change mid-song (set_track: the dance resets), music stops for a while, then Doom
  { name: 'k4_track_change_mid_song', k: 4, n: 40, reach: true, grids: [dropGrid, real(doom)], tracks: { 200: 1 },
    pos: span(560, 30, { seekAt: 200, seekTo: 60, gap: [300, 330] }), punches: { 210: 100 } },
];

function run(sc) {
  const { k, n, reach, grids, pos, punches = {}, tracks = {}, every = 4 } = sc;
  const layer = new BeatLayer({ ...beatStyle('stronger'), latency: 0 });
  layer.drums = 3; layer.punchReach = reach;
  layer.setTrack(grids[0]);
  const out = [];
  for (let f = 0; f < pos.length; f++) {
    if (tracks[f] != null) layer.setTrack(grids[tracks[f]]);
    if (punches[f] != null) layer.punch(punches[f]);
    const cols = [];
    for (let c = 0; c < k; c++) {
      const a = new Float64Array(n * 3);
      for (let i = 0; i < n; i++) { const p = base(f, c, i, n); a[i * 3] = p[0] / 255; a[i * 3 + 1] = p[1] / 255; a[i * 3 + 2] = p[2] / 255; }
      cols.push(a);
    }
    scaleLayer(cols, 1, () => layer.apply(cols, n, pos[f], DT));
    if (f % every === 0) out.push({ f, rgb: cols.flatMap((a) => Array.from(a, (v) => Math.round(Math.min(1, Math.max(0, v)) * 255))) });
  }
  return out;
}
const nameOf = (g) => Object.keys(GRIDS).find((x) => GRIDS[x] === g);
const scenarios = specs.map((sc) => ({ name: sc.name, k: sc.k, n: sc.n, punch_reach: sc.reach, grids: sc.grids.map(nameOf), tracks: sc.tracks || {},
  positions: sc.pos, punches: sc.punches || {}, frames: run(sc) }));
process.stdout.write(JSON.stringify({ dt: DT, grids: GRIDS, scenarios }) + '\n');
