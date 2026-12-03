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

export const BEAT_STYLE = {
  floor: 0.16,        // share of the column the lower lights cover at rest
  reach: 0.12,        // extra height on a full beat
  boostReach: 0.30,   // extra height on a full beat at full boost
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
};

// Strength options shown to Yarden on card 930 (A = BEAT_STYLE as is). The sim's beat_dance
// tunable picks one: 1 = as is, 2 = stronger, 3 = subtler.
export const BEAT_VARIANTS = {
  stronger: { floor: 0.22, reach: 0.18, boostReach: 0.45, rest: 0.08, pump: 0.85, boostGain: 1.2 },
  subtler: { floor: 0.12, reach: 0.07, boostReach: 0.18, rest: 0.04, pump: 0.32, boostGain: 0.6 },
};
export const beatStyle = (variant) => ({ ...BEAT_STYLE, ...(BEAT_VARIANTS[variant] || {}) });

export class BeatLayer {
  constructor(style = BEAT_STYLE) {
    this.s = style;
    this.grid = null; this.idx = 0; this.lastT = null; this.n = 0;
    this.kick = []; this.bands = []; this.boost = 0; this.tint = [];
  }

  /** The playing track's grid ({beats, accent}) or null. Resets the dance. */
  setTrack(grid) {
    this.grid = grid && grid.beats?.length ? grid : null;
    this.idx = 0; this.lastT = null; this.bands = []; this.kick.fill(0);
  }

  /** A counted punch (power 0..100): the dance gets stronger for a while. */
  punch(power) {
    const p = Math.min(Math.max(power, 0), 100) / 100;
    this.boost = Math.min(this.s.boostMax, this.boost + 0.35 + 0.65 * p);
  }

  /** Index of the first beat after `t`. */
  seek(t) {
    const b = this.grid.beats; let lo = 0, hi = b.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (b[m] <= t) lo = m + 1; else hi = m; }
    return lo;
  }

  /** Beats crossed since the last call (music position `t`, seconds in the file). */
  advance(t) {
    const out = [];
    if (!this.grid || t == null) { this.lastT = null; return out; }
    if (this.lastT == null || t < this.lastT || t - this.lastT > 0.5) { this.idx = this.seek(t); this.lastT = t; return out; } // start or seek: no burst
    const b = this.grid.beats, a = this.grid.accent || [];
    for (; this.idx < b.length && b[this.idx] <= t; this.idx++) out.push({ n: this.idx, accent: a[this.idx] ?? 0.6, period: (b[this.idx + 1] ?? b[this.idx] + 0.5) - b[this.idx] });
    this.lastT = t;
    return out;
  }

  /**
   * Draw onto `cols` (one Float32Array of n x RGB 0..1 per column, LED 0 at the floor) after the
   * brain frame. `t` = music position (null = no music). Columns are ordered as in the arena,
   * the middle one(s) nearest the bag.
   */
  apply(cols, n, t, dt) {
    const s = this.s, k = cols.length;
    if (this.kick.length !== k) { this.kick = new Array(k).fill(0); this.tint = cols.map(() => s.fallback.slice()); }
    this.boost *= Math.exp(-dt / s.boostTau);
    const beats = this.advance(t);
    for (const b of beats) {
      const amp = 0.45 + 0.55 * b.accent;
      const innerTurn = b.n % 2 === 0;
      for (let c = 0; c < k; c++) {
        const inner = Math.abs(c - (k - 1) / 2) <= k / 4;
        this.kick[c] = Math.max(this.kick[c], amp * (inner === innerTurn ? 1 : s.otherSide));
      }
      this.bands.push({ age: 0, amp, life: s.bandLife * (1 + 0.6 * Math.min(1, this.boost)), inner: innerTurn });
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

      const kc = this.kick[c];
      const h = s.floor + kc * (s.reach + s.boostReach * Math.min(1, boost)); // top of the glow, share of the column
      const lvl = (s.rest + s.pump * kc) * gain;
      const inner = Math.abs(c - (k - 1) / 2) <= k / 4;
      const hi = Math.min(n, Math.ceil((h + s.edge) * n) + 1);
      for (let i = 0; i < hi; i++) {
        const y = i / n;
        // glow: full up to h, soft edge above, a little brighter near the floor
        let v = lvl * Math.min(1, Math.max(0, (h + s.edge - y) / s.edge)) * (1.15 - 0.3 * y / Math.max(h, 0.01));
        if (v > 0) { a[i * 3] = Math.min(1, a[i * 3] + tc[0] * v); a[i * 3 + 1] = Math.min(1, a[i * 3 + 1] + tc[1] * v); a[i * 3 + 2] = Math.min(1, a[i * 3 + 2] + tc[2] * v); }
      }
      // rising bands: from the floor up to ~2x the glow, fading as they go
      for (const b of this.bands) {
        const u = b.age / b.life, y0 = u * (2 * s.floor + s.boostReach * Math.min(1, boost) * 1.5);
        const bv = b.amp * (1 - u) * 0.5 * gain * (inner === b.inner ? 1 : s.otherSide);
        const lo = Math.max(0, Math.floor((y0 - 2 * s.band) * n)), up = Math.min(n - 1, Math.ceil((y0 + 2 * s.band) * n));
        for (let i = lo; i <= up; i++) {
          const d = (i / n - y0) / s.band, v = bv * Math.exp(-d * d);
          a[i * 3] = Math.min(1, a[i * 3] + Math.min(1, tc[0] * 0.6 + 0.4) * v);
          a[i * 3 + 1] = Math.min(1, a[i * 3 + 1] + Math.min(1, tc[1] * 0.6 + 0.4 * tc[1]) * v);
          a[i * 3 + 2] = Math.min(1, a[i * 3 + 2] + Math.min(1, tc[2] * 0.6 + 0.4 * tc[2]) * v);
        }
      }
    }
  }
}
