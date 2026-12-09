// Golden frames for the brain's dance mode (drum hits 3, src/led/beat/layer/dance.rs), made by the sim's own
// BeatLayer.dance() (simulator/web/js/beatlayer.js): FIGHT (punchReach, sim c1b8df7) and the jukebox (full height),
// whole real grids (energy, bar, sections, the pattern hash uses the beat count), a drop, the riff lead stepping on
// guitar hits with its gate, a seek back, a stretch without music, latency, five columns and the punch duck.
//
//   node brain-rs/led/testdata/beat_dance_golden.mjs > brain-rs/led/testdata/beat_dance_golden.json   (reads the committed wasm for the v2 scenarios)
//
// The base frame is beat_golden.mjs's (tests.rs `base`). Each recorded frame is bytes (round(v * 255)).
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { BeatLayer, beatStyle } from '../../../simulator/web/js/beatlayer.js';
import { scaleLayer } from '../../../simulator/web/js/controls.js';

const here = fileURLToPath(new URL('.', import.meta.url));
const beats = JSON.parse(readFileSync(here + '../../../music/beats.json', 'utf8'));
const N = 40, DT = 1 / 40;
function base(f, c, i) {
  const y = i / N, w = Math.max(0, 1 - y / 0.4);
  const tri = (f * 3 + c * 37) % 200, pulse = 0.3 + 0.7 * Math.abs(tri - 100) / 100;
  if (c === 3) return [0, 0, f > 200 ? Math.round(120 * w) : 0];
  const rgb = c === 1 ? [10, 140, 220] : [230, 70 + 20 * c, 10];
  return rgb.map((x) => Math.round(x * w * pulse));
}
// The fields the layer reads, whole track (the brain parses the same keys from beats.json).
function grid(name, strip = false) {
  const e = beats[name], g = { beats: e.beats, accent: e.accent };
  for (const k of ['kick', 'snare', 'hat', 'mel']) if (e[k]) g[k] = e[k];
  if (e.lead) { g.lead = e.lead; g.riff = e.riff; g.gtr = e.gtr; }
  if (!strip) { g.energy = e.energy; g.bar = e.bar; g.sections = e.sections; }
  return g;
}
// Music position per frame: plays from `start`; optional seek at frame `seekAt` to `seekTo`; no music in `gap`.
function positions(frames, start, { seekAt = null, seekTo = 0, gap = null } = {}) {
  return Array.from({ length: frames }, (_, f) => {
    if (gap && f >= gap[0] && f < gap[1]) return null;
    if (seekAt != null && f >= seekAt) return seekTo + (f - seekAt) * DT;
    return start + f * DT;
  });
}
const duckAt = (at, frames) => {
  const g = {};
  for (let f = 0; f < frames; f++) {
    const p = at.find((x) => f >= x && f < x + 22);
    if (p != null) g[f] = f < p + 12 ? 0.1 : 0.1 + 0.9 * (f - p - 12) / 10;
  }
  return g;
};

// The activity meter's full strip at `level` (Yarden 6.12; led crate meter::beat_targets(0.6), f32 values as the wasm hands
// them to brainleds.js): each frame the style moves from the base toward the targets and the boost is at least the lift, as
// brainleds.js meterBeat() does and the brain's BeatLayer::set_activity.
const MIN_LIT = Math.fround(0.6);
const FULL_TARGETS = [['floor', 0.8], ['reach', 0.45], ['boostReach', 0.15], ['liftKnee', 0.4], ['rest', MIN_LIT * 0.5], ['pump', 1], ['kickH', 0.6], ['zoneTint', 0.85],
  ['danceFightLo', 0.8], ['danceFightHi', 1], ['danceFightLoPunch', 0.8], ['danceFightDim', 1], ['danceFightBeatDim', MIN_LIT], ['danceFightBed', MIN_LIT]]
  .map(([k, v]) => [k, Math.fround(v)]);
// Each scenario also records the beat phase per frame (BeatLayer.beatPhase: [since, period] or null) and, with v2, the wasm's dance cut after set_v2_beat
// (9.12 fourth round: the dance bounces with the beat under the level).
// Punch v2's dance level (Yarden 9.12, third round): the led crate's DanceLevel through the wasm renderer (the same punches at the same frames), applied as
// brainleds.js meterBeat does: the boost its lift held up is released as the lift falls, the style moves toward v2_dance_targets() by the weight, the boost is
// at least the lift. The brain: BeatLayer::set_v2_dance with led::punch_v2::DanceLevel and meter::dance_targets.
const wasmDir = here + '../../../simulator/web/js/led-wasm/';
const W = await import(wasmDir + 'shadow_warrior_led_wasm.js');
W.initSync({ module: readFileSync(wasmDir + 'shadow_warrior_led_wasm_bg.wasm') });
function run(sc) {
  const { style = 'stronger', latency = 0, reach, gr, pos, punches = {}, gains = {}, k = 4, every = 5, level = null, drums = 3, v2 = false } = sc;
  const layer = new BeatLayer({ ...beatStyle(style), latency });
  layer.drums = drums; layer.punchReach = reach;
  layer.setTrack(gr);
  const base0 = layer.s;
  const out = [];
  const r = v2 ? new W.LedRenderer(1, N, 'fight', 'inferno') : null;
  let v2Lift = 0;
  sc.dance = []; sc.phases = []; sc.caps = [];
  for (let f = 0; f < pos.length; f++) {
    if (punches[f] != null) layer.punch(punches[f]);
    if (r) {
      if (punches[f] != null) r.punch_scored(punches[f], false, false, 1);
      r.render_base(DT);
      const [, weight, lift] = r.v2_dance(), targets = r.v2_dance_targets().map((x) => { const [kk, v] = x.split('='); return [kk, Math.fround(Number(v))]; });
      sc.dance.push(weight);
      const drop = v2Lift - lift; v2Lift = lift;
      if (drop > 0) layer.boost = Math.max(0, layer.boost - drop);
      const s = { ...base0 };
      for (const [key, v] of targets) s[key] = s[key] + (v - s[key]) * weight;
      layer.s = s;
      if (lift > 0) layer.boost = Math.max(layer.boost, Math.min(lift, s.boostMax ?? 1.6));
    }
    // the beat under the dance level (9.12 fourth round): BeatLayer.beatPhase (the brain's BeatLayer::beat_phase) and, with v2, the wasm's cut after set_v2_beat
    const ph = layer.beatPhase(pos[f]);
    sc.phases.push(ph);
    if (r) { r.set_v2_beat(ph ? ph[0] : NaN, ph ? ph[1] : NaN); sc.caps.push(r.v2_dance_cap()); }
    if (level != null) {
      const s = { ...base0 };
      for (const [key, v] of FULL_TARGETS) s[key] = s[key] + (v - s[key]) * level;
      layer.s = s;
      const lift = Math.fround(Math.fround(0.6) * level);
      if (lift > 0) layer.boost = Math.max(layer.boost, Math.min(lift, s.boostMax ?? 1.6));
    }
    const cols = [];
    for (let c = 0; c < k; c++) {
      const a = new Float64Array(N * 3);
      for (let i = 0; i < N; i++) { const p = base(f, c, i); a[i * 3] = p[0] / 255; a[i * 3 + 1] = p[1] / 255; a[i * 3 + 2] = p[2] / 255; }
      cols.push(a);
    }
    scaleLayer(cols, gains[f] ?? 1, () => layer.apply(cols, N, pos[f], DT));
    if (f % every === 0) out.push({ f, rgb: cols.flatMap((a) => Array.from(a, (v) => Math.round(Math.min(1, Math.max(0, v)) * 255))) });
  }
  return out;
}

const doom = '01-doom-rip-and-tear.mp3', strong = '04-need-to-be-strong.mp3', ratm = '14-ratm-killing-in-the-name.mp3', walk = '07-pantera-walk.mp3';
const fightPunches = { 60: 80, 70: 30, 200: 100, 320: 55, 420: 95 };
const specs = [
  // FIGHT across Doom's drop at 77.6 s (section 2), with punches and a stretch without music
  { name: 'fight_doom_drop', reach: true, gr: grid(doom), pos: positions(560, 70, { gap: [380, 395] }), punches: fightPunches },
  // the jukebox (no punchReach): the full fixed height, the same music
  { name: 'jukebox_doom_drop', reach: false, gr: grid(doom), pos: positions(560, 70, { gap: [380, 395] }), punches: fightPunches },
  // a drop at 25.1 s, then a seek back (no drop flash, new palette), latency 0.1, default style
  { name: 'fight_strong_seek_latency', style: 'default', latency: 0.1, reach: true, gr: grid(strong), pos: positions(480, 20, { seekAt: 300, seekTo: 10 }), punches: { 100: 60, 340: 100 } },
  // riff lead: the pattern steps on guitar hits; the drop at 17.8 s strobes on the grid; the gate dims the stops
  { name: 'fight_ratm_riff_drop', reach: true, gr: grid(ratm), pos: positions(480, 12), punches: { 150: 90 } },
  { name: 'fight_walk_riff', reach: true, gr: grid(walk), pos: positions(480, 20.2), punches: { 50: 70, 260: 100 } },
  // five columns and the punch duck
  { name: 'fight_doom_five_duck', reach: true, k: 5, gr: grid(doom), pos: positions(480, 40), punches: { 40: 80, 200: 100, 330: 50 }, gains: duckAt([40, 200, 330], 480) },
  // a grid without energy, bar or sections (energy 0.6, one section from the first beat)
  { name: 'fight_doom_no_energy', reach: true, gr: grid(doom, true), pos: positions(400, 30), punches: { 100: 100 } },
  // the activity meter's full strip (Yarden 6.12): full and half way, the whole height, no dark columns between beats
  { name: 'fight_doom_full_strip', reach: true, level: 1, gr: grid(doom), pos: positions(400, 70), punches: fightPunches },
  { name: 'fight_ratm_half_strip', reach: true, level: 0.5, k: 5, gr: grid(ratm), pos: positions(400, 12), punches: { 150: 90 } },
  // the wave modes at a full and half strip (9.12 second round: liftKnee, reach 0.45): instruments (the engine's default, five columns: kick, snare, melody, hat, kick) and all-together drums
  { name: 'fight_doom_instruments_full_strip', reach: true, level: 1, drums: 2, k: 5, gr: grid(doom), pos: positions(400, 70), punches: fightPunches },
  { name: 'fight_strong_instruments_half_strip', reach: true, level: 0.5, drums: 2, k: 5, gr: grid(strong), pos: positions(400, 20), punches: { 100: 60, 300: 100 } },
  { name: 'fight_doom_drums1_full_strip', reach: true, level: 1, drums: 1, k: 4, gr: grid(doom), pos: positions(400, 70), punches: fightPunches },
  // Punch v2's dance level (9.12 third round): a strong punch, a weak one under its hold, the hold's end and ease (frame 40 = 1 s), dance mode and instruments
  { name: 'fight_doom_v2_level_dance', reach: true, v2: true, drums: 3, k: 5, gr: grid(doom), pos: positions(400, 70), punches: { 20: 100, 100: 30, 300: 60 } },
  { name: 'fight_doom_v2_level_instruments', reach: true, v2: true, drums: 2, k: 5, gr: grid(doom), pos: positions(400, 70), punches: { 20: 100, 100: 30, 300: 60 } },
];
const scenarios = specs.map((sc) => ({ name: sc.name, style: sc.style || 'stronger', latency: sc.latency || 0, punch_reach: sc.reach, k: sc.k || 4,
  drums: sc.drums ?? 3, grid: sc.gr, positions: sc.pos, punches: sc.punches || {}, gains: sc.gains || {}, ...(sc.level != null ? { level: sc.level, min_lit: MIN_LIT, targets: FULL_TARGETS } : {}), frames: run(sc), phases: sc.phases, ...(sc.v2 ? { v2: true, weights: sc.dance, caps: sc.caps } : {}) }));
process.stdout.write(JSON.stringify({ n: N, dt: DT, scenarios }) + '\n');
