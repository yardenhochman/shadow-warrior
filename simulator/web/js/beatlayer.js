// Beat dance (card 930, prototype): the lower lights move with the music's beat, and punches
// make that dance bigger. Pure module (no DOM): the page (brainleds.js) and the offline video
// render (test/beat_video.mjs) both run it on the brain renderer's frame.
//
// Rules:
// - Only ADDS light on top of the frame (punch pulses, signatures, preset ambient), so it never
//   dims or hides a punch effect.
// - Between punches it stays in the lower part of each column: a glow that pumps on every beat,
//   inner and outer columns taking turns, plus a short band that runs up from the floor.
// - A punch raises `boost` (stronger hits more); the pump gets brighter and taller while it
//   decays over ~1.5 s, so the beat layer joins the punch effect instead of competing with it.
// - Beat times come from music/beats.json (offline grid, seconds in the file), matched against
//   the music's play position. No music or no grid = the layer draws nothing.
// - Colour: the hue of the frame's own lower lights (slow average), so it fits every preset.
// - Drum hits (Yarden 4.12, "tighter to the drums, a bit more meaningful"): a separate effect on
//   top of the dance, locked to the track's own kick and snare hits (music/beats.py finds them
//   offline). Kick = a hard flash from the floor on every column; snare = a bright streak that
//   shoots up the outer columns. Both short (~0.1-0.2 s), so they read as hits, not glow.
// - Instruments (Yarden 4.12, "not all three spots doing the same; each a different instrument or
//   pitch range, sometimes together, sometimes apart"; drums = 2): each column is one instrument,
//   in its own colour: kick (ember flash), snare (ice streak), melody (violet band that rises),
//   hi-hats (gold shimmer). The shared beat pump drops to a faint pulse. Only a strong kick on an
//   accented beat (at most every ~1.5 s) lights every column together.
// - Dance (Yarden 4.12, "too analytical; I want something that looks like dancing lights: by the
//   instruments' rhythm and different between the lines, but mainly a play of lines turning on and
//   off"; drums = 3): whole columns switch on and off in a pattern that stays for a phrase, the way
//   a stage operator runs chases (program on phrases, not on every kick). The pattern changes at
//   each song section (music/beats.py "sections") and every 4 bars inside one; its kind and speed
//   follow the song's loudness ("energy"): calm = slow swaps per bar, loud = chases on eighths.
//   A jump from quiet to loud (a drop) hits every column at once and strobes for a bar. On top:
//   a snare lights the columns that are off for a moment, hi-hats sparkle on the lit ones, a kick
//   makes the lit ones brighter. Two colours per section, alternating along the columns.
//   In FIGHT (`punchReach`, Yarden 5.12) the lit columns pump with the beat instead of standing at a fixed
//   height: on every beat (and kick) they jump up and fall back within the beat, between danceFightLo and
//   danceFightHi of the strip between punches, dimmer between beats; a punch raises the floor, the peak
//   (up to the full dance height) and the brightness with the boost, settling back over ~1.5 s. Before
//   (5.12 morning) the height was fixed per frame, so with the one-column layout (brightest of the five
//   columns) the strip stood still between punches: "they're supposed to really go up and down".
// - Flash (Yarden 4.12, "a quick flash on the music's beat instead of the wave"; beat_dance = 4):
//   on every beat the whole strip flashes once, in the frame's own colour mixed with white, and
//   fades in ~70 ms. Accented beats (downbeats) flash brighter; a punch makes the flashes brighter.
//   No pump, no rising bands, no drum hits.
// - Mix (Yarden 4.12, "maybe best a mix"; beat_dance = 5): the wave (the pump as in 1) stays
//   underneath and the whole strip swells with the music on top. Until 5.12 that top layer was a
//   flash per beat; Yarden 5.12 found it too flickery ("change with the song's rhythm, not on and
//   off"), so it is now the smooth swell below over the whole strip (brightest at the floor), never
//   dark between beats. `mixFlash` (0..1, the sim tunable beat_flash_mix) balances them: 0 = wave
//   only, 0.5 = both full, 1 = swell only; `smoothness` (beat_smooth) sets how calm the swell is.
// - Smooth (Yarden 5.12, "too flickery; I'd rather it changes with the song's rhythm instead of
//   turning on and off all the time"; beat_dance = 6): the lower lights stay on (a floor that never
//   goes dark) and swell on each beat with a soft rise and a slow fall, inner and outer columns
//   leaning in turn. The colour glides between two shades of the scene's own colour, flipping every
//   bar, so the light changes with the music instead of blinking. A kick also pushes the swell up
//   a little; the drum hits (drums 1 or 2) draw on top as in the wave modes. `smoothness`
//   (0..1, the sim tunable beat_smooth) sets how slow the fall and how shallow the swell.
//   While music plays it is never dark, also before the first beat and when the track has no grid
//   (the floor glow alone; Meta 5.12).
// - Riff lead (Yarden 5.12, Pantera "Walk": "the effect doesn't sit on the sound; maybe on the
//   guitar riff, the most important part of the song"): a track whose grid has lead 'riff'
//   (music/beats.py RIFF_LEAD; riff and loudness from the guitar stem, music/stems.py; Walk, Break
//   Stuff, Dragula, RATM, Metallica) pumps / swells / flashes on its guitar hits (grid.riff) instead of
//   the beat grid, and everything this layer adds dims to `riffGate` while the guitar is silent
//   (grid.gtr, the riff's stops). In instruments mode the melody column plays the riff, and the
//   riff coming back after a stop (a hit of strength 1) lights every column instead of a kick.
//   In dance mode (drums 3) the column pattern steps on every guitar hit instead of the grid.
//   Kick, snare and hi-hat hits only draw when they land on a riff hit (within riffNear): on Walk
//   the drum detection mostly misses the riff (20 % of kicks near a guitar hit).

export const BEAT_STYLE = {
  floor: 0.16,        // share of the column the lower lights cover at rest
  reach: 0.12,        // extra height on a full beat
  boostReach: 0.30,   // extra height on a full beat at full boost
  liftKnee: 0,        // wave modes: the glow's height only follows a beat/hit strength above this (0 = all of it; the activity meter raises it so a full strip rests at floor and only strong hits lift it, Yarden 9.12)
  rest: 0.06,         // light between beats (keeps the lower lights "on")
  pump: 0.55,         // brightness of a full beat
  boostGain: 0.9,     // pump x (1 + boostGain x boost)
  edge: 0.05,         // soft top edge (share of the column)
  band: 0.035,        // width of the rising band
  bandLife: 0.45,     // seconds a band lives (scaled by boost up to x1.6)
  otherSide: 0.5,     // the columns whose turn it is not get this share of the beat
  boostMax: 1.6,
  boostTau: 1.4,      // seconds
  tintTau: 1.5,       // seconds, colour follows the lower lights this slowly
  fallback: [1.0, 0.32, 0.06], // ember, when the lower lights are too dark to read a colour
  latency: 0,         // seconds the speaker plays behind the page's audio clock (Bluetooth ~0.15-0.25)
  drumMin: 0.45,      // weaker drum hits (0..1 per track) are skipped, so hi-hats and bass don't flicker
  kick: 0.9,          // brightness of a full kick flash
  kickH: 0.24,        // height of a full kick flash (share of the column), +50% at full boost
  kickTau: 0.085,     // seconds
  snare: 0.8,         // brightness of a full snare streak
  snareRise: 2.4,     // streak speed, columns per second
  snareLife: 0.2,     // seconds
  white: 0.35,        // drum hits mix this much white into the colour, so they pop out of the glow
  // instruments mode (drums = 2)
  zoneBeat: 0.3,      // the shared beat pump, x this
  zoneTint: 0.25,     // share of the frame's own colour in an instrument's colour
  unison: 0.7,        // a kick at least this strong (0.4..1) on an accented beat lights every column
  unisonGap: 1.5,     // seconds, at most one all-together moment per this
  unisonAccent: 0.4,  // ... on a beat with at least this accent (0..1)
  hat: 0.75, hatTau: 0.06, mel: 0.7, melTau: 0.22, zoneKickTau: 0.11, zoneSnareTau: 0.14,
  // dance mode (drums = 3)
  danceLevel: 0.85,   // brightness of a lit column
  danceDecay: 0.45,   // a column fades over this share of a step after it turns off
  danceCalm: 0.35, danceLoud: 0.7, // energy below = calm patterns, above = loud ones
  dancePhrase: 16,    // beats: the pattern also changes every 4 bars inside a section
  danceDrop: 0.35,    // energy rise over two bars that counts as a drop
  danceSnare: 0.45,   // a snare lights the dark columns this much
  danceHat: 0.5,      // hi-hat sparkle on lit columns
  danceKick: 0.25,    // a kick adds this to the lit columns
  danceLow: 0.55,     // column height at zero energy (share), full height at energy 1
  // FIGHT (punchReach on, set by brainleds; Yarden 5.12 "full even when I'm not punching"): punches drive the dance
  danceFightLo: 0.12,   // strip share the lit columns fall back to between beats (no punch)
  danceFightHi: 0.42,   // ... and jump to on a full beat (no punch); at boost 1 the floor is danceFightLoPunch
  danceFightLoPunch: 0.3, // and the peak the full dance height (danceLow..1 by energy)
  danceFightFall: 0.33, // the beat pump falls with this share of the beat period (time constant)
  danceFightDim: 0.7,   // brightness between punches, full at boost 1
  danceFightBeatDim: 0.5, // brightness between beats, x this (full on the beat)
  danceFightBed: 0,     // FIGHT: no column below this level, also where the pattern leaves it dark (the activity meter raises it: a full strip, Yarden 6.12)
  // flash mode (beat_dance = 4)
  flash: false,
  flashLevel: 0.45,   // brightness of a full-accent flash before the punch boost
  flashTau: 0.07,     // seconds, the flash fades this fast
  flashWhite: 0.4,    // white mixed into the colour
  flashMinAccent: 0.35, // a beat's flash x (this + (1 - this) x accent), so downbeats stand out
  // mix mode (beat_dance = 5)
  mix: false,
  mixFlash: 0.5,      // 0 = wave only, 0.5 = wave and flash both full, 1 = flash only
  // smooth mode (beat_dance = 6)
  smooth: false,
  smoothness: 0.6,    // 0 = lively (deeper swell, faster fall), 1 = calm
  smoothBase: 0.22,   // light that always stays on while the music plays
  smoothDepth: 0.8,   // swell on a full beat at smoothness 0 (x (1 - 0.6 x smoothness))
  smoothLean: 0.65,   // the columns whose turn it is not swell this much
  smoothKick: 0.5,    // a kick pushes the swell this much (x its strength)
  smoothHue: 0.09,    // the bar-to-bar colour shift, share of the colour wheel (~30 degrees)
  smoothFloor: 0.2, smoothReach: 0.1, // glow height at rest, extra on a full swell
  smoothFull: false,  // the whole strip (mix), fading to smoothTop at the top, instead of the lower lights
  smoothTop: 0.45,
  smoothMix: 0.55,    // the swell's level in mix at full share
  // riff lead (grid.lead === 'riff')
  riffGate: 0.2,      // share of the layer's light left while the guitar is silent
  riffOff: 0.1, riffOn: 0.3, // guitar loudness (0..1): at or under riffOff the layer is at riffGate, from riffOn at full
                      // light; only real stops dim, not the dips between the notes of a fast riff (Metallica)
  riffAttack: 0.015, riffRelease: 0.05, // seconds
  riffBack: 0.97,     // a riff hit at least this strong is the riff coming back: every column lights
  riffBackGap: 0.8,   // s, at most one all-columns riff return per this (Walk's stops come ~1 s apart)
  riffNear: 0.07,     // s: drum hits further than this from a riff hit are dropped (they miss the riff)
};
/** Dance mode (drums = 3): column patterns. f(step, k, c) -> 0..1 for column c of k. */
const tri = (s, k) => { const m = Math.max(1, 2 * (k - 1)), x = ((s % m) + m) % m; return x < k ? x : m - x; };
const hash = (x) => { x = Math.imul(x ^ (x >>> 16), 0x45d9f3b); x = Math.imul(x ^ (x >>> 16), 0x45d9f3b); return ((x ^ (x >>> 16)) >>> 0) / 4294967296; };
export const DANCE_PATTERNS = {
  swap: (s, k, c) => (c % 2 === ((s % 2) + 2) % 2 ? 1 : 0),           // odd and even columns take turns
  chase: (s, k, c) => (c === ((s % k) + k) % k ? 1 : 0),              // one column at a time, left to right
  bounce: (s, k, c) => (c === tri(s, k) ? 1 : 0),                     // there and back
  mirror: (s, k, c) => ((Math.min(c, k - 1 - c) === 0) === (((s % 2) + 2) % 2 === 0) ? 1 : 0), // outer pair, inner pair
  build: (s, k, c) => { const j = ((s % 4) + 4) % 4; return j === 0 ? 1 : c < Math.ceil(k * j / 4) ? 1 : 0; }, // fill up over a bar, all on the downbeat
  scatter: (s, k, c) => { const a = Math.floor(hash(s * 7 + 1) * k), b = Math.floor(hash(s * 13 + 5) * k); return c === a || (s % 2 && c === b) ? 1 : 0; },
  pulse: (s, k, c) => (((s % 2) + 2) % 2 === 0 ? 1 : 0.25),          // everything, hard on the beat
};
// [pattern, steps per beat]; picked by energy, then by a per-section hash
const DANCE_CALM = [['swap', 0.5], ['bounce', 0.5], ['mirror', 0.5]];
const DANCE_MID = [['swap', 1], ['chase', 1], ['bounce', 1], ['mirror', 1], ['build', 1]];
const DANCE_LOUD = [['chase', 2], ['scatter', 2], ['swap', 2], ['bounce', 2], ['build', 1], ['pulse', 1]];
export const DANCE_PALETTES = [
  [[1, 0.25, 0.04], [1, 0.75, 0.2]],   // ember, gold
  [[0.7, 0.25, 1], [0.3, 0.8, 1]],     // violet, ice
  [[1, 0.1, 0.12], [1, 0.85, 0.75]],   // red, warm white
  [[0.15, 0.9, 0.8], [1, 0.2, 0.7]],   // teal, magenta
  [[1, 0.45, 0.05], [0.45, 0.2, 1]],   // orange, purple
];

/** Instrument per column (instruments mode), repeating; colours are RGB 0..1. */
export const ZONES = ['kick', 'snare', 'mel', 'hat'];
export const ZONE_COLOR = { kick: [1, 0.3, 0.05], snare: [0.35, 0.8, 1], mel: [0.75, 0.3, 1], hat: [1, 0.82, 0.3] };

// Strength options shown to Yarden on card 930 (A = BEAT_STYLE as is). The sim's beat_dance
// tunable picks one: 1 = as is, 2 = stronger, 3 = subtler.
export const BEAT_VARIANTS = {
  stronger: { floor: 0.22, reach: 0.18, boostReach: 0.45, rest: 0.08, pump: 0.85, boostGain: 1.2 },
  subtler: { floor: 0.12, reach: 0.07, boostReach: 0.18, rest: 0.04, pump: 0.32, boostGain: 0.6 },
  mix: { mix: true },     // beat_dance = 5 (Yarden 4.12): the wave underneath plus a flash per beat
  smooth: { smooth: true }, // beat_dance = 6 (Yarden 5.12): swells and colour shifts, never on/off
  flash: { flash: true }, // beat_dance = 4 (Yarden 4.12): a fast whole-strip flash per beat instead of the pump
};
export const beatStyle = (variant) => ({ ...BEAT_STYLE, ...(BEAT_VARIANTS[variant] || {}) });

/** BeatLayer.beatPhase on a beat list (seconds, sorted) at music position `t` with `latency`: [since the last beat, its length] or null. */
export function beatPhaseAt(beats, t, latency = 0) {
  if (!beats?.length || t == null) return null;
  const x = t - latency;
  if (!Number.isFinite(x)) return null;
  let lo = 0, hi = beats.length;
  while (lo < hi) { const m = (lo + hi) >> 1; if (beats[m] <= x) lo = m + 1; else hi = m; }
  if (lo === 0) return null;
  const period = lo < beats.length ? beats[lo] - beats[lo - 1] : lo >= 2 ? beats[lo - 1] - beats[lo - 2] : null;
  return period == null ? null : [x - beats[lo - 1], period];
}

export class BeatLayer {
  constructor(style = BEAT_STYLE) {
    this.s = style;
    this.grid = null; this.idx = 0; this.lastT = null; this.n = 0;
    this.kick = []; this.bands = []; this.boost = 0; this.tint = [];
    this.drums = 1; this.cur = { kick: 0, snare: 0, hat: 0, mel: 0 }; this.thump = 0; this.streaks = [];
    this.ze = []; this.zthump = 0; this.lastUnison = -1e9; this.frameNo = 0; this.hitT = null;
    // which part to draw: 'all', 'beat' (the dance, no drum hits) or 'drums' (the hits only, no
    // glow or beat bands); the two halves let brainleds scale them with separate strengths
    this.part = 'all';
    // FIGHT (brainleds): the dance mode's height and brightness follow the punch boost, as the wave's do
    this.punchReach = false;
  }

  /** The playing track's grid ({beats, accent}) or null. Resets the dance. */
  setTrack(grid) {
    this.grid = grid && grid.beats?.length ? grid : null;
    this.idx = 0; this.lastT = null; this.bands = []; this.kick.fill(0); this.thump = 0; this.streaks = [];
    this.ze.fill(0); this.zthump = 0; this.lastUnison = -1e9; this.hitT = null; this.dz = null; this.fl = 0; this.sz = null;
    this.fx?.setTrack(grid); this.dl?.setTrack(grid);
    this.lead = this.grid?.lead === 'riff' && this.grid.riff?.t?.length ? this.grid.riff : null; this.gate = 1;
  }

  /** Is `t` within 70 ms of a beat with accent >= unisonAccent? */
  onAccent(t) {
    const b = this.grid.beats, a = this.grid.accent || [], i = this.seek(t);
    return [i - 1, i].some((j) => j >= 0 && j < b.length && Math.abs(b[j] - t) < 0.07 && (a[j] ?? 0) >= this.s.unisonAccent);
  }

  /**
   * The beat at music position `t` (latency applied here): [seconds since the last beat at or before it, that beat's length (the gap to the next
   * beat, or the previous gap after the last one)], or null without a grid or music, before the first beat or with a one-beat grid. Punch v2's
   * dance level bounces with it (wasm `set_v2_beat`, 9.12 fourth round); the brain's BeatLayer::beat_phase.
   */
  beatPhase(t) { return this.grid ? beatPhaseAt(this.grid.beats, t, this.s.latency) : null; }

  /** A counted punch (power 0..100): the dance gets stronger for a while. */
  punch(power) {
    const p = Math.min(Math.max(power, 0), 100) / 100;
    this.boost = Math.min(this.s.boostMax, this.boost + 0.35 + 0.65 * p);
    this.fx?.punch(power); this.dl?.punch(power); // mix swell / smooth drums get stronger too
  }

  /** Riff lead: is there a guitar hit within riffNear of `t`? */
  nearRiff(t) {
    const r = this.lead.t, i = this.seek(t, r);
    return (i < r.length && r[i] - t <= this.s.riffNear) || (i > 0 && t - r[i - 1] <= this.s.riffNear);
  }

  /** Index of the first time in `list` (default: the beats) after `t`. */
  seek(t, list = this.grid.beats) {
    let lo = 0, hi = list.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (list[m] <= t) lo = m + 1; else hi = m; }
    return lo;
  }

  /** Drum hits ({kind, a}) crossed between the last call and `t`; call before advance(). */
  drumHits(t) {
    const out = [], g = this.grid;
    if (!g || t == null) { this.hitT = null; return out; }
    // own clock: a frame without drum hits (part 'beat') must not burst them all on return
    const jump = this.hitT == null || t < this.hitT || t - this.hitT > 0.5;
    this.hitT = t;
    for (const kind of this.drums >= 2 ? ZONES : ['kick', 'snare']) {
      const d = kind === 'mel' && this.lead ? this.lead : g[kind]; if (!d?.t?.length) continue;
      if (jump) { this.cur[kind] = this.seek(t, d.t); this.lastUnison = -1e9; continue; }
      for (; this.cur[kind] < d.t.length && d.t[this.cur[kind]] <= t; this.cur[kind]++) {
        const a = d.a[this.cur[kind]] ?? 0.6;
        if (this.lead && d !== this.lead && !this.nearRiff(d.t[this.cur[kind]])) continue; // riff lead: drums only on the riff
        if (a >= this.s.drumMin) out.push({ kind, a: (a - this.s.drumMin) / (1 - this.s.drumMin) * 0.6 + 0.4, raw: a, n: this.cur[kind], t: d.t[this.cur[kind]] });
      }
    }
    return out;
  }

  /** Beats crossed since the last call (music position `t`, seconds in the file). */
  advance(t) {
    const out = [];
    if (!this.grid || t == null) { this.lastT = null; return out; }
    // riff lead: the guitar hits are the pulse (period clamped, riffs are uneven)
    const b = this.lead ? this.lead.t : this.grid.beats, a = this.lead ? this.lead.a : this.grid.accent || [];
    if (this.lastT == null || t < this.lastT || t - this.lastT > 0.5) { this.idx = this.seek(t, b); this.lastT = t; return out; } // start or seek: no burst
    for (; this.idx < b.length && b[this.idx] <= t; this.idx++) {
      const p = (b[this.idx + 1] ?? b[this.idx] + 0.5) - b[this.idx];
      out.push({ n: this.idx, accent: a[this.idx] ?? 0.6, period: this.lead ? Math.min(1, Math.max(0.2, p)) : p });
    }
    this.lastT = t;
    return out;
  }

  /**
   * Draw onto `cols` (one Float32Array of n x RGB 0..1 per column, LED 0 at the floor) after the
   * brain frame. `t` = music position (null = no music). Columns are ordered as in the arena,
   * the middle one(s) nearest the bag.
   */
  apply(cols, n, t, dt) {
    if (!this.lead || !this.grid?.gtr?.length || t == null) { this.mixApply(cols, n, t, dt); return; }
    // riff lead: everything this layer adds dims while the guitar is silent (the riff's stops)
    const s = this.s, gt = this.grid.gtr, x = Math.max(0, t - s.latency) / 0.04, i = Math.min(gt.length - 1, Math.floor(x));
    const e = gt[i]; // held, not interpolated: the gate must not open before the riff comes back
    const want = s.riffGate + (1 - s.riffGate) * Math.min(1, Math.max(0, (e - s.riffOff) / (s.riffOn - s.riffOff)));
    this.gate += (want - this.gate) * (1 - Math.exp(-dt / (want > this.gate ? s.riffAttack : s.riffRelease)));
    const before = cols.map((a) => a.slice());
    this.mixApply(cols, n, t, dt);
    for (let c = 0; c < cols.length; c++) { const a = cols[c], b = before[c]; for (let j = 0; j < a.length; j++) a[j] = b[j] + (a[j] - b[j]) * this.gate; }
  }

  mixApply(cols, n, t, dt) {
    const s = this.s;
    if (!s.mix || s.flash || s.smooth) { this.applyWave(cols, n, t, dt); return; }
    // mix: the wave (with its drum hits) scaled by its share, then a whole-strip smooth swell on top
    const m = Math.min(Math.max(s.mixFlash, 0), 1), ww = Math.min(1, 2 * (1 - m)), wf = Math.min(1, 2 * m);
    if (!this.fx) { this.fx = new BeatLayer(); this.fx.setTrack(this.grid); }
    this.fx.s = { ...s, mix: false, smooth: true, smoothFull: true, smoothBase: s.smoothBase * s.smoothMix * wf, smoothDepth: s.smoothDepth * s.smoothMix * wf };
    this.fx.drums = this.drums; this.fx.part = 'beat'; // its kicks push the swell; the wave draws the drum hits
    if (ww >= 1) this.applyWave(cols, n, t, dt);
    else {
      const before = cols.map((a) => a.slice());
      this.applyWave(cols, n, t, dt);
      for (let c = 0; c < cols.length; c++) { const a = cols[c], b = before[c]; for (let i = 0; i < a.length; i++) a[i] = b[i] + (a[i] - b[i]) * ww; }
    }
    if (this.part !== 'drums') this.fx.applyWave(cols, n, t, dt);
  }

  applyWave(cols, n, t, dt) {
    const s = this.s, k = cols.length;
    if (this.kick.length !== k) { this.kick = new Array(k).fill(0); this.tint = cols.map(() => s.fallback.slice()); }
    this.boost *= Math.exp(-dt / s.boostTau);
    if (t != null) t -= s.latency;
    const part = this.part, hits = this.drums && part !== 'beat' && !s.smooth ? this.drumHits(t) : [];
    if (part === 'beat' && !s.smooth) this.hitT = null;
    if (s.flash) { if (part !== 'drums') this.flashBeat(cols, n, t, dt); return; }
    if (s.smooth) {
      if (part !== 'drums') this.smoothBeat(cols, n, t, dt);
      if (this.drums && part !== 'beat') { // the drum hits on top, as the wave draws them (own clock)
        if (!this.dl) { this.dl = new BeatLayer(); this.dl.setTrack(this.grid); }
        this.dl.s = { ...s, smooth: false, mix: false, flash: false }; this.dl.drums = this.drums; this.dl.part = 'drums';
        this.dl.boost = this.boost; this.dl.applyWave(cols, n, t + s.latency, dt);
      }
      return;
    }
    if (this.drums === 3) { const bt = this.advance(t); if (part !== 'beat') this.dance(cols, n, t, dt, hits, bt); return; }
    const beats = this.advance(t);
    const zones = this.drums === 2;
    if (this.ze.length !== k) this.ze = new Array(k).fill(0);
    this.thump *= Math.exp(-dt / s.kickTau);
    this.zthump *= Math.exp(-dt / s.kickTau);
    for (let c = 0; c < k; c++) this.ze[c] *= Math.exp(-dt / s[{ kick: 'zoneKickTau', snare: 'zoneSnareTau', hat: 'hatTau', mel: 'melTau' }[ZONES[c % ZONES.length]]]);
    for (const st of this.streaks) st.age += dt;
    this.streaks = this.streaks.filter((st) => st.age < s.snareLife);
    for (const h of hits) {
      if (!zones) {
        if (h.kind === 'kick') this.thump = Math.max(this.thump, h.a);
        else this.streaks.push({ age: 0, a: h.a, side: h.n % 2 });
        continue;
      }
      for (let c = 0; c < k; c++) if (ZONES[c % ZONES.length] === h.kind) this.ze[c] = Math.max(this.ze[c], h.a);
      const back = this.lead && h.kind === 'mel' && h.raw >= s.riffBack && h.t - this.lastUnison >= s.riffBackGap;
      if (back) { // riff lead: the riff coming back after a stop lights every column
        this.lastUnison = h.t; this.thump = Math.max(this.thump, h.a);
        this.bands.push({ age: 0, amp: h.a, life: s.bandLife * 1.3, all: true });
      } else if (h.kind === 'kick') {
        if (!this.lead && h.a >= s.unison && h.t - this.lastUnison >= s.unisonGap && this.onAccent(h.t)) {
          this.lastUnison = h.t; this.thump = Math.max(this.thump, h.a);
          this.bands.push({ age: 0, amp: h.a, life: s.bandLife * 1.3, all: true });
        } else this.zthump = Math.max(this.zthump, h.a);
      } else if (h.kind === 'snare') this.streaks.push({ age: 0, a: h.a, side: h.n % 2, zone: true });
      else if (h.kind === 'mel') this.bands.push({ age: 0, amp: h.a * s.mel, life: s.bandLife * 1.4, zone: 'mel' });
    }
    this.frameNo++;
    for (const b of part === 'drums' ? [] : beats) {
      const amp = 0.45 + 0.55 * b.accent;
      const innerTurn = b.n % 2 === 0;
      for (let c = 0; c < k; c++) {
        const inner = Math.abs(c - (k - 1) / 2) <= k / 4;
        this.kick[c] = Math.max(this.kick[c], amp * (inner === innerTurn ? 1 : s.otherSide));
      }
      if (!zones) this.bands.push({ age: 0, amp, life: s.bandLife * (1 + 0.6 * Math.min(1, this.boost)), inner: innerTurn });
      this.tau = Math.min(0.25, Math.max(0.08, 0.4 * b.period));
    }
    const tau = this.tau ?? 0.15;
    for (let c = 0; c < k; c++) this.kick[c] *= Math.exp(-dt / tau);
    for (const b of this.bands) b.age += dt;
    this.bands = this.bands.filter((b) => b.age < b.life);
    if (!this.grid || t == null) return; // no music: nothing drawn

    const boost = this.boost, gain = 1 + s.boostGain * boost;
    const kt = 1 - Math.exp(-dt / s.tintTau);
    for (let c = 0; c < k; c++) {
      const a = cols[c];
      // colour of this column's own lower lights (slowly)
      const top = Math.max(1, Math.round(n * 0.3));
      let r = 0, g = 0, bl = 0;
      for (let i = 0; i < top; i++) { r += a[i * 3]; g += a[i * 3 + 1]; bl += a[i * 3 + 2]; }
      const m = Math.max(r, g, bl), tc = this.tint[c];
      const want = m > top * 0.02 ? [r / m, g / m, bl / m] : s.fallback;
      for (let j = 0; j < 3; j++) tc[j] += (want[j] - tc[j]) * kt;

      // instruments mode: this column's instrument sets its colour, height and pulse
      const zone = zones ? ZONES[c % ZONES.length] : null;
      const col = zone ? ZONE_COLOR[zone].map((x, j) => x * (1 - s.zoneTint) + tc[j] * s.zoneTint) : tc;
      const zr = zone === 'mel' ? 1.6 : zone === 'hat' ? 0.6 : 1;
      const kc = zone ? Math.max(s.zoneBeat * this.kick[c], this.ze[c] * (zone === 'hat' ? s.hat : zone === 'mel' ? s.mel : 0.85)) : this.kick[c];
      const h = s.floor + Math.max(0, kc - (s.liftKnee ?? 0)) * (s.reach + s.boostReach * Math.min(1, boost)) * zr; // top of the glow, share of the column (only the part of kc above liftKnee lifts it)
      const lvl = ((part === 'drums' ? 0 : s.rest) + s.pump * kc) * gain;
      const inner = Math.abs(c - (k - 1) / 2) <= k / 4;
      const hi = Math.min(n, Math.ceil((h + s.edge) * n) + 1);
      for (let i = 0; i < hi; i++) {
        const y = i / n;
        // glow: full up to h, soft edge above, a little brighter near the floor
        let v = lvl * Math.min(1, Math.max(0, (h + s.edge - y) / s.edge)) * (1.15 - 0.3 * y / Math.max(h, 0.01));
        if (v > 0) { a[i * 3] = Math.min(1, a[i * 3] + col[0] * v); a[i * 3 + 1] = Math.min(1, a[i * 3 + 1] + col[1] * v); a[i * 3 + 2] = Math.min(1, a[i * 3 + 2] + col[2] * v); }
      }
      // hi-hats: a gold shimmer, a few LEDs above the floor glow twinkling while the hats play
      if (zone === 'hat' && this.ze[c] > 0.05) {
        const lo = Math.floor(s.floor * 0.5 * n), span = Math.max(1, Math.ceil(0.3 * n));
        for (let i = lo; i < Math.min(n, lo + span); i++) {
          const r = ((i * 2654435761 + this.frameNo * 40503) >>> 0) % 1000 / 1000;
          if (r > 0.82) { const v = this.ze[c] * s.hat * (r - 0.82) / 0.18 * gain; a[i * 3] = Math.min(1, a[i * 3] + (col[0] * 0.6 + 0.4) * v); a[i * 3 + 1] = Math.min(1, a[i * 3 + 1] + (col[1] * 0.6 + 0.4) * v); a[i * 3 + 2] = Math.min(1, a[i * 3 + 2] + (col[2] * 0.6 + 0.4) * v); }
        }
      }
      // rising bands: from the floor up to ~2x the glow, fading as they go
      for (const b of this.bands) {
        const u = b.age / b.life, y0 = u * (2 * s.floor + s.boostReach * Math.min(1, boost) * 1.5);
        const share = b.all ? 1 : b.zone ? (zone === b.zone ? 1 : 0) : inner === b.inner ? 1 : s.otherSide;
        if (!share) continue;
        const bv = b.amp * (1 - u) * 0.5 * gain * share;
        const lo = Math.max(0, Math.floor((y0 - 2 * s.band) * n)), up = Math.min(n - 1, Math.ceil((y0 + 2 * s.band) * n));
        for (let i = lo; i <= up; i++) {
          const d = (i / n - y0) / s.band, v = bv * Math.exp(-d * d);
          a[i * 3] = Math.min(1, a[i * 3] + Math.min(1, col[0] * 0.6 + 0.4) * v);
          a[i * 3 + 1] = Math.min(1, a[i * 3 + 1] + Math.min(1, col[1] * 0.6 + 0.4 * col[1]) * v);
          a[i * 3 + 2] = Math.min(1, a[i * 3 + 2] + Math.min(1, col[2] * 0.6 + 0.4 * col[2]) * v);
        }
      }
      // drums: a kick flashes every column from the floor, a snare shoots a streak up the outer
      // columns (left and right take turns); white-mixed so they stand out of the beat glow
      const w = s.white, hc = [col[0] * (1 - w) + w, col[1] * (1 - w) + w, col[2] * (1 - w) + w];
      const add = (i, v) => { a[i * 3] = Math.min(1, a[i * 3] + hc[0] * v); a[i * 3 + 1] = Math.min(1, a[i * 3 + 1] + hc[1] * v); a[i * 3 + 2] = Math.min(1, a[i * 3 + 2] + hc[2] * v); };
      const th = Math.max(this.thump, zone === 'kick' ? this.zthump : 0);
      if (th > 0.02) {
        const kh = s.kickH * (0.6 + 0.4 * th) * (1 + 0.5 * Math.min(1, boost)), top = Math.min(n, Math.ceil(kh * n));
        const kv = s.kick * th * (1 + 0.4 * boost);
        for (let i = 0; i < top; i++) add(i, kv * (1 - 0.7 * i / top));
      }
      const side = c < (k - 1) / 2 ? 0 : c > (k - 1) / 2 ? 1 : -1;
      for (const st of this.streaks) {
        const share = st.zone ? (zone === 'snare' ? 1 : 0) : inner ? 0.35 : side === st.side ? 1 : 0.6;
        if (!share) continue;
        const u = st.age / s.snareLife, y0 = s.floor * 0.5 + u * s.snareLife * s.snareRise * (1 + 0.4 * Math.min(1, boost));
        const sv = s.snare * st.a * (1 - u) * share * (1 + 0.3 * boost);
        const tail = 0.12, lo = Math.max(0, Math.floor((y0 - tail) * n)), up = Math.min(n - 1, Math.ceil((y0 + 0.02) * n));
        for (let i = lo; i <= up; i++) { const y = i / n; add(i, sv * Math.max(0, y > y0 ? 1 - (y - y0) / 0.02 : 1 - (y0 - y) / tail)); }
      }
    }
  }

  /** Smooth mode: a floor that stays on, soft swells on the beat, a colour that glides per bar. */
  smoothBeat(cols, n, t, dt) {
    const s = this.s, k = cols.length, sm = Math.min(Math.max(s.smoothness, 0), 1);
    const z = this.sz || (this.sz = { imp: [], env: [], hue: 0, hueT: 1, period: 0.5 });
    if (z.env.length !== k) { z.imp = new Array(k).fill(0); z.env = new Array(k).fill(0); }
    // kicks push the swell (any drum mode); hi-hats, snares and melody are not drawn here
    const kicks = this.drums ? this.drumHits(t).filter((h) => h.kind === 'kick') : (this.hitT = null, []);
    const beats = this.advance(t);
    for (const b of beats) {
      const amp = 0.5 + 0.5 * b.accent, innerTurn = b.n % 2 === 0;
      for (let c = 0; c < k; c++) {
        const inner = Math.abs(c - (k - 1) / 2) <= k / 4;
        z.imp[c] = Math.max(z.imp[c], amp * (inner === innerTurn ? 1 : s.smoothLean));
      }
      z.period = Math.min(1, Math.max(0.25, b.period));
      if (b.n % 4 === 0) z.hueT = -z.hueT; // a new bar: glide to the other shade
    }
    for (const h of kicks) for (let c = 0; c < k; c++) z.imp[c] = Math.min(1.2, Math.max(z.imp[c], z.imp[c] * 0.6 + s.smoothKick * h.a));
    if (t == null) { z.env.fill(0); z.imp.fill(0); return; } // no music: nothing
    // music without a grid (not loaded yet, or none for the track): the floor glow alone, never dark
    // the swell: a soft rise towards the impulse, which itself falls over most of a beat or more
    const fall = z.period * (0.35 + 1.2 * sm), rise = 0.06 + 0.1 * sm;
    const kr = 1 - Math.exp(-dt / rise), kf = Math.exp(-dt / fall);
    for (let c = 0; c < k; c++) { z.env[c] += (z.imp[c] - z.env[c]) * kr; z.imp[c] *= kf; }
    z.hue += (z.hueT - z.hue) * (1 - Math.exp(-dt / (z.period * (1 + 1.5 * sm))));
    const gain = 1 + s.boostGain * this.boost, depth = s.smoothDepth * (1 - 0.6 * sm);
    const kt = 1 - Math.exp(-dt / s.tintTau);
    // hue rotation around the grey axis (angle = this bar's shade)
    const ang = z.hue * s.smoothHue * 2 * Math.PI, cs = Math.cos(ang), sn = Math.sin(ang), q = (1 - cs) / 3, r3 = Math.sqrt(1 / 3) * sn;
    const rot = (v) => [
      v[0] * (cs + q) + v[1] * (q - r3) + v[2] * (q + r3),
      v[0] * (q + r3) + v[1] * (cs + q) + v[2] * (q - r3),
      v[0] * (q - r3) + v[1] * (q + r3) + v[2] * (cs + q)].map((x) => Math.min(1, Math.max(0, x)));
    for (let c = 0; c < k; c++) {
      const a = cols[c], tc = this.tint[c];
      const top = Math.max(1, Math.round(n * 0.3));
      let r = 0, g = 0, bl = 0;
      for (let i = 0; i < top; i++) { r += a[i * 3]; g += a[i * 3 + 1]; bl += a[i * 3 + 2]; }
      const m = Math.max(r, g, bl), want = m > top * 0.02 ? [r / m, g / m, bl / m] : s.fallback;
      for (let j = 0; j < 3; j++) tc[j] += (want[j] - tc[j]) * kt;
      const col = rot(tc), e = z.env[c];
      const lvl = (s.smoothBase + depth * e) * gain;
      if (s.smoothFull) { // the whole strip, brightest at the floor
        for (let i = 0; i < n; i++) { const v = lvl * (1 - (1 - s.smoothTop) * i / Math.max(1, n - 1)); for (let j = 0; j < 3; j++) a[i * 3 + j] = Math.min(1, a[i * 3 + j] + col[j] * v); }
        continue;
      }
      const h = s.smoothFloor + e * (s.smoothReach + s.boostReach * Math.min(1, this.boost));
      const hi = Math.min(n, Math.ceil((h + s.edge) * n) + 1);
      for (let i = 0; i < hi; i++) {
        const y = i / n, v = lvl * Math.min(1, Math.max(0, (h + s.edge - y) / s.edge)) * (1.15 - 0.3 * y / Math.max(h, 0.01));
        if (v > 0) for (let j = 0; j < 3; j++) a[i * 3 + j] = Math.min(1, a[i * 3 + j] + col[j] * v);
      }
    }
  }

  /** Dance mode (drums = 3): whole columns on and off in phrase-long patterns. Only adds light. */
  /** Flash mode: the whole strip flashes once per beat in the frame's colour, then fades fast. */
  flashBeat(cols, n, t, dt) {
    const s = this.s, k = cols.length;
    for (const b of this.advance(t)) this.fl = Math.max(this.fl || 0, s.flashMinAccent + (1 - s.flashMinAccent) * b.accent);
    this.fl = (this.fl || 0) * Math.exp(-dt / s.flashTau);
    if (!this.grid || t == null) return;
    const kt = 1 - Math.exp(-dt / s.tintTau);
    const v = Math.min(1, s.flashLevel * this.fl * (1 + s.boostGain * this.boost));
    for (let c = 0; c < k; c++) {
      const a = cols[c], tc = this.tint[c];
      // the colour of this column's lower lights, slowly (as the pump does)
      const top = Math.max(1, Math.round(n * 0.3));
      let r = 0, g = 0, bl = 0;
      for (let i = 0; i < top; i++) { r += a[i * 3]; g += a[i * 3 + 1]; bl += a[i * 3 + 2]; }
      const m = Math.max(r, g, bl), want = m > top * 0.02 ? [r / m, g / m, bl / m] : s.fallback;
      for (let j = 0; j < 3; j++) tc[j] += (want[j] - tc[j]) * kt;
      if (v < 0.01) continue;
      const w = s.flashWhite, hc = tc.map((x) => (x * (1 - w) + w) * v);
      for (let i = 0; i < n; i++) for (let j = 0; j < 3; j++) a[i * 3 + j] = Math.min(1, a[i * 3 + j] + hc[j]);
    }
  }

  dance(cols, n, t, dt, hits, beats = []) {
    const s = this.s, k = cols.length, g = this.grid;
    const d = this.dz || (this.dz = { lvl: [], snare: [], hat: [], key: null, pat: null, rate: 1, pal: 0, drop: -1, pump: 0 });
    if (d.lvl.length !== k) { d.lvl = new Array(k).fill(0); d.snare = new Array(k).fill(0); d.hat = new Array(k).fill(0); }
    if (!g || t == null) { d.lvl.fill(0); d.pump = 0; return; }
    const b = g.beats, i = Math.max(0, this.seek(t) - 1);
    const b0 = b[i], b1 = b[i + 1] ?? b0 + 0.5, period = Math.max(0.15, b1 - b0);
    const pos = i + Math.min(1, Math.max(0, (t - b0) / period)); // fractional beat index
    const E = (j) => (g.energy?.length ? g.energy[Math.min(g.energy.length - 1, Math.max(0, j))] : 0.6);
    const e = E(i), bar = g.bar ?? 0;
    // phrase: the section this beat is in, and which 8-bar block inside it
    const secs = (g.sections?.length ? g.sections : [b[0]]).map((x) => Math.max(0, this.seek(x + 0.01) - 1));
    let sec = 0; for (let j = 0; j < secs.length; j++) if (secs[j] <= i) sec = j;
    const block = Math.floor((i - secs[sec]) / s.dancePhrase);
    const key = `${sec}:${block}`;
    const jumped = d.t == null || t < d.t || t - d.t > 0.5; // start or seek: no drop flash
    d.t = t;
    if (key !== d.key) {
      d.key = key;
      const pe = E(i + 4), list = pe < s.danceCalm ? DANCE_CALM : pe > s.danceLoud ? DANCE_LOUD : DANCE_MID;
      let pick = list[Math.floor(hash(sec * 101 + block * 17 + b.length) * list.length)];
      if (pick[0] === d.pat && list.length > 1) pick = list[(list.indexOf(pick) + 1) % list.length]; // never the same twice in a row
      [d.pat, d.rate] = pick;
      if (block === 0 || jumped) d.pal = Math.floor(hash(sec * 31 + b.length * 7) * DANCE_PALETTES.length);
      // a drop: a section that starts much louder than two bars before -> every column hits, strobe for a bar
      d.drop = !jumped && block === 0 && sec > 0 && e - E(i - 8) >= s.danceDrop ? i : -1;
    }
    const dropOn = d.drop >= 0 && i - d.drop < 4;
    const rate = dropOn ? 2 : d.rate;
    // riff lead: the pattern steps on every guitar hit (and the drop strobe stays on the grid)
    const ri = this.lead && !dropOn ? this.seek(t, this.lead.t) : -1;
    const step = ri >= 0 ? ri : Math.floor((pos - bar) * rate);
    const stepLen = ri >= 0 ? Math.min(1, Math.max(0.15, (this.lead.t[ri] ?? t + 0.5) - (this.lead.t[ri - 1] ?? t - 0.5))) : period / rate;
    const fn = DANCE_PATTERNS[dropOn ? 'pulse' : d.pat] || DANCE_PATTERNS.swap;
    const fall = Math.exp(-dt / Math.max(0.03, s.danceDecay * stepLen));
    let kick = 0;
    for (const h of hits) {
      if (h.kind === 'kick') kick = Math.max(kick, h.a);
      else if (h.kind === 'snare') { for (let c = 0; c < k; c++) if (fn(step, k, c) < 0.5) d.snare[c] = Math.max(d.snare[c], h.a); }
      else if (h.kind === 'hat') for (let c = 0; c < k; c++) d.hat[c] = Math.max(d.hat[c], h.a);
    }
    const pal = DANCE_PALETTES[d.pal], frameNo = this.frameNo++;
    // FIGHT: the lit columns pump with the beat (and kicks) between a low floor and a modest peak; a punch raises
    // floor, peak and brightness, relaxing with the boost (~1.4 s). Outside FIGHT: the full fixed height, as before.
    d.pump *= Math.exp(-dt / Math.max(0.05, s.danceFightFall * period));
    for (const bb of beats) d.pump = Math.max(d.pump, 0.7 + 0.3 * bb.accent);
    d.pump = Math.max(d.pump, kick);
    const pr = Math.min(1, this.boost), full = s.danceLow + (1 - s.danceLow) * e;
    const fv = this.punchReach ? (s.danceFightDim + (1 - s.danceFightDim) * pr) * (s.danceFightBeatDim + (1 - s.danceFightBeatDim) * Math.min(1, d.pump)) : 1;
    const lo = s.danceFightLo + (s.danceFightLoPunch - s.danceFightLo) * pr, hi = s.danceFightHi + (full - s.danceFightHi) * pr;
    const height = this.punchReach ? lo + (Math.max(lo, hi) - lo) * Math.min(1, d.pump) : full;
    const top = Math.max(1, Math.round(n * height));
    for (let c = 0; c < k; c++) {
      const want = fn(step, k, c) * (dropOn ? 1 : 0.55 + 0.45 * Math.max(e, 0.3));
      d.lvl[c] = want >= d.lvl[c] ? want : Math.max(want, d.lvl[c] * fall);
      d.snare[c] *= Math.exp(-dt / 0.09); d.hat[c] *= Math.exp(-dt / 0.07);
      const lit = d.lvl[c] > 0.3;
      const lv = this.punchReach ? Math.max(d.lvl[c], s.danceFightBed ?? 0) : d.lvl[c]; // FIGHT with the meter up: no column below the bed
      const v = s.danceLevel * (lv + (lit ? s.danceKick * kick : 0)) * (dropOn ? 1.15 : 1) * fv;
      const col = pal[c % 2], other = pal[(c + 1) % 2], w = dropOn ? 0.45 : 0.1, a = cols[c];
      const sv = s.danceSnare * d.snare[c];
      for (let j = 0; j < top; j++) {
        const y = j / top, shade = 1 - 0.35 * y;
        let r = (col[0] * (1 - w) + w) * v * shade, gg = (col[1] * (1 - w) + w) * v * shade, bb = (col[2] * (1 - w) + w) * v * shade;
        if (sv > 0.02) { r += (other[0] * 0.5 + 0.5) * sv * (1 - y); gg += (other[1] * 0.5 + 0.5) * sv * (1 - y); bb += (other[2] * 0.5 + 0.5) * sv * (1 - y); }
        if (lit && d.hat[c] > 0.05) { const q = ((j * 2654435761 + frameNo * 40503 + c * 977) >>> 0) % 1000 / 1000; if (q > 0.86) { const hv = s.danceHat * d.hat[c] * (q - 0.86) / 0.14; r += hv; gg += hv; bb += hv; } }
        a[j * 3] = Math.min(1, a[j * 3] + r); a[j * 3 + 1] = Math.min(1, a[j * 3 + 1] + gg); a[j * 3 + 2] = Math.min(1, a[j * 3 + 2] + bb);
      }
    }
    this.danceInfo = { pat: dropOn ? 'drop' : d.pat, rate, sec, block, energy: e, pal: d.pal };
  }
}
