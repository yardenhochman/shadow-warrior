// The effects the FIGHT activity meter adds on top of the base punch (brain-rs/led/src/meter.rs "adds" column), drawn additively over
// whatever is under (the dance in FIGHT, the whole punch in "מכה"). Not a tab: fight.js and punch.js call it with inp.sub('tierfx').
// A port of brain-rs/led presets/rig.rs (the column Rig), presets/accent.rs (AccentLayer: when an accent starts, the 8-accent cap, hue /
// column / seed per accent id) and the preset tables it plays, kind by kind and number by number:
//   inferno hook 1 "Heat ring" (tier 1+, strong punches), retro heavies K.O. FLASH / PIXEL BLAST / FIREBALL (tier 2),
//   storm heavies LIGHTNING / THUNDERCLAP / HAIL and storm hooks GUST / RUMBLE (tier 3).
// All ported 1:1 except what an accent does to the ambient under it: the Rust layer can only add light (its ambient buffer is empty,
// so dim_all is a no-op there as well), and so does this. Per column (inp.col), like the Rust strips; accents come from the lab's
// meter (inp.accents: { id, t, preset, tier, kind, power, gain, cols }); cols = the colours Yarden picked per effect in the FIGHT tab
// (hex, or null = the game's own), applied as the hue (offsets between an effect's layers kept) with the picked saturation and brightness.
import { hsv, bagDistance, riseUpSec, clamp } from '../fxlib.js';
import { hexHsv } from '../tierset.js';

export const meta = { title: 'אפקטי שלבי המד', strips: 5, fold: 'max', note: 'אפקטים שהמד מוסיף למכות חזקות (פורט של accent.rs ושל טבלאות הסצנות).' };
export const params = [
  { key: 'gain', label: 'עוצמת אפקטי השלבים ×', min: 0, max: 2, step: 0.05, def: 1,
    help: 'מכפיל את כל האפקטים שהמד מוסיף (רק במעבדה). 1 = כמו במשחק.' },
  { key: 'waitRise', label: 'מחכים לשיא העלייה (accent)', min: 0, max: 1, step: 1, def: 1, names: ['כבוי', 'דולק'],
    help: 'דולק (כמו במשחק): אפקט שמגיע תוך 0.3 שניות מהמכה מתחיל רק בשיא העלייה של המכה הבסיסית. כבוי: מתחיל מיד עם המכה.' },
];

const NB = 12;
const fract = (x) => x - Math.floor(x);
const smooth = (x) => { x = clamp(x, 0, 1); return x * x * (3 - 2 * x); };
const hash = (a, b) => fract(Math.sin(a * 127.1 + b * 311.7) * 43758.5453);
/** Teal / aqua (150..200 deg) is reserved for shouts (layer.rs safe_hue). */
const safeHue = (h) => { h = ((h % 360) + 360) % 360; return h >= 150 && h <= 200 ? (h < 175 ? 145 : 205) : h; };

// ---- the preset tables: dur of each kind, hue of heavies (0 = the preset's accent hue in turn), accents per preset
const PRESETS = {
  inferno: { accents: [6, 20, 34, 48, 352], hook: [{ hue: 0, dur: 0.6 }, { hue: 0, dur: 0.6 }], heavy: [{ hue: 18, dur: 1.4 }, { hue: 40, dur: 1.3 }, { hue: 5, dur: 1.2 }] },
  retro: { accents: [0, 52, 112, 232, 300], hook: [{ hue: 0, dur: 0.55 }, { hue: 0, dur: 0.55 }], heavy: [{ hue: 52, dur: 1.0 }, { hue: 0, dur: 1.2 }, { hue: 22, dur: 1.2 }] },
  storm: { accents: [48, 232, 262, 290, 40], hook: [{ hue: 0, dur: 0.55 }, { hue: 0, dur: 0.6 }], heavy: [{ hue: 52, dur: 1.0 }, { hue: 240, dur: 1.2 }, { hue: 210, dur: 1.4 }] },
};
export const KIND_NAMES = {
  'inferno:hook': ['Flame lick', 'Heat ring'], 'retro:heavy': ['K.O. FLASH', 'PIXEL BLAST', 'FIREBALL'],
  'storm:heavy': ['LIGHTNING', 'THUNDERCLAP', 'HAIL'], 'storm:hook': ['GUST', 'RUMBLE'],
};
const STRIKE_ORDER = [1, 3, 0, 2, 4], STRIKE_AT = [0, 0.09, 0.18, 0.3, 0.4];

/** presets/rig.rs Rig, one column: only the effect light (`add`) is kept, the accent layer reads nothing else. */
class Rig {
  constructor(n, col, cols, bagDist) {
    this.n = n; this.col = col; this.cols = Math.max(1, cols); this.inner = bagDist <= 0.5; this.cf = col;
    this.add = new Float32Array(n * 3);
  }
  clear() { this.add.fill(0); }
  order(dir) { return dir > 0 ? this.col : this.cols - 1 - this.col; }
  x(i) { return (i + 0.5) / this.n; }
  range(lo, hi) { const a = Math.max(0, Math.floor(lo * this.n)), b = Math.min(this.n - 1, Math.ceil(hi * this.n)); return b < a ? [1, 0] : [a, b]; }
  addPx(i, rgb, k) {
    if (k <= 0.002) return;
    const o = i * 3; this.add[o] += Math.max(0, rgb[0]) * k; this.add[o + 1] += Math.max(0, rgb[1]) * k; this.add[o + 2] += Math.max(0, rgb[2]) * k;
  }
  blob(xc, w, rgb, k) {
    const [lo, hi] = this.range(xc - 2.2 * w, xc + 2.2 * w);
    for (let i = lo; i <= hi; i++) { const d = (this.x(i) - xc) / w; this.addPx(i, rgb, k * Math.exp(-d * d)); }
  }
  band(x0, x1, rgb, k) { this.bandS(x0, x1, rgb, k, 0.02); }
  bandS(x0, x1, rgb, k, soft) {
    const [lo, hi] = this.range(x0 - soft, x1 + soft);
    for (let i = lo; i <= hi; i++) { const x = this.x(i); this.addPx(i, rgb, k * Math.min(smooth((x - x0 + soft) / (2 * soft)), smooth((x1 + soft - x) / (2 * soft)))); }
  }
  block(b, rgb, k) { if (b >= 0 && b < NB) this.bandS(b / NB + 0.012, (b + 1) / NB - 0.012, rgb, k, 0.002); }
}

/** The colour of slot `i` of effect `f`: the game's hue `base` (+ `off`, the layer's own shift) at saturation `sat`, or the picked colour's hue
 *  (saturation scaled by the pick's, brightness by its value). */
function P(f, i, base, off, sat, val = 1) {
  const c = f.cols?.[i];
  if (!c) return hsv(base + off, sat, val);
  const r = hsv(c.h + off, sat * c.s, val);
  return [r[0] * c.v, r[1] * c.v, r[2] * c.v];
}

/** One effect of `f` at age `a` on rig `r` (the presets' `fx`, for the kinds the meter plays). */
function drawFx(r, f, a) {
  const c = r.cf, inner = r.inner, innerDelay = (slow) => (inner ? 0 : slow), col = r.col, x0 = f.x0;
  const b0 = Math.floor(x0 * NB);
  switch (`${f.preset}:${f.tier}:${f.kind}`) {
    case 'inferno:hook:1': { // Heat ring
      const ac = a - innerDelay(0.05);
      if (ac < 0) return;
      const rr = 1.1 * ac, env = 0.65 * Math.exp(-ac / 0.2);
      for (const s of [1, -1]) {
        r.blob(x0 + s * rr, 0.035, P(f, 0, f.hue, 12, 0.75), env);
        r.band(Math.min(x0, x0 + s * rr), Math.max(x0, x0 + s * rr), P(f, 0, f.hue, -10, 1), 0.15 * env);
      }
      return;
    }
    case 'retro:heavy:0': { // K.O. FLASH: five alternating checkerboard flashes
      const k = Math.floor(a / 0.12);
      if (k < 5 && a - k * 0.12 < 0.07) {
        const hue = [f.hue, 0, 300, 232, 112][k];
        for (let b = 0; b < NB; b++) if ((b + col + k) % 2 === 1) r.block(b, P(f, k, hue, 0, 0.85), 0.85);
      }
      return;
    }
    case 'retro:heavy:1': { // PIXEL BLAST: a white block, then blocks racing both ways
      const bt = 0.15;
      if (a < bt) { if (inner) r.block(b0, f.cols?.[0] ? P(f, 0, 0, 0, 1) : [1, 1, 1], 0.6); return; }
      const ab = a - bt, rr = Math.floor(ab * 16), env = Math.exp(-ab / 0.5);
      for (const s of [1, -1]) {
        r.block(b0 + s * rr, P(f, 1, f.hue, 50 * rr, 0.9), 0.9 * env);
        r.block(b0 + s * (rr - 1), P(f, 1, f.hue, 50 * rr + 30, 0.9), 0.35 * env);
      }
      return;
    }
    case 'retro:heavy:2': { // FIREBALL: three blocks climbing
      const at = a - innerDelay(0.1);
      if (at < 0) return;
      const b = Math.floor(x0 * NB + at * 14), env = Math.exp(-at / 0.6);
      r.block(b, P(f, 0, f.hue, 25, 0.6), 0.95 * env);
      r.block(b - 1, P(f, 0, f.hue, 0, 0.95), 0.6 * env);
      r.block(b - 2, P(f, 0, f.hue, -15, 1), 0.25 * env);
      return;
    }
    case 'storm:hook:0': { // GUST: a band hopping across the columns
      const j = r.order(f.dir), ac = a - j * 0.045;
      if (ac < 0) return;
      const env = ac < 0.02 ? ac / 0.02 : Math.exp(-(ac - 0.02) / 0.1), x = x0 + 0.08 * j - 0.1;
      r.bandS(x - 0.1, x + 0.1, P(f, 0, f.hue, 0, 0.55), 0.55 * env, 0.06);
      return;
    }
    case 'storm:hook:1': { // RUMBLE
      const env = Math.exp(-a / 0.2) * (0.6 + 0.4 * Math.sin(a * 55 + c));
      r.bandS(x0 - 0.2, x0 + 0.2, P(f, 0, f.hue, 0, 0.7), 0.4 * env, 0.08);
      return;
    }
    case 'storm:heavy:0': { // LIGHTNING: columns struck one after the other
      const order = STRIKE_ORDER.filter((q) => q < r.cols), rank = order.indexOf(r.col);
      if (rank < 0) return;
      const aS = a - STRIKE_AT[rank];
      if (aS < 0) return;
      const env = aS < 0.05 ? 1 : Math.exp(-(aS - 0.05) / 0.07), fl = aS > 0.025 && aS < 0.04 ? 0.3 : 1;
      for (let i = 0; i < r.n; i++) {
        const h = hash(f.seed + c, Math.floor(r.x(i) * 18));
        if (h < 0.2) continue;
        const hot = h > 0.75;
        r.addPx(i, hot ? P(f, 0, f.hue, 0, 0.4) : P(f, 1, 235, 0, 0.55), 0.95 * env * fl * (0.4 + 0.6 * h));
      }
      return;
    }
    case 'storm:heavy:1': { // THUNDERCLAP: dark beat, then a white band and a rolling glow
      const b = 0.18;
      if (a < b) return;
      const ab = a - b;
      r.bandS(0, 1, P(f, 0, f.hue, 0, 0.12), 0.85 * Math.exp(-ab / 0.06), 0.01);
      r.bandS(0, 1, P(f, 0, f.hue, 25, 0.7), 0.25 * Math.exp(-ab / 0.4) * (0.6 + 0.4 * Math.sin(ab * 40 + c)), 0.05);
      return;
    }
    case 'storm:heavy:2': { // HAIL: nine pellets falling and bouncing
      for (let k = 0; k < 9; k++) {
        const t0 = 0.6 * hash(c, k);
        if (a < t0) continue;
        const at = a - t0, xs = 0.6 + 0.4 * hash(k, c);
        let x = xs - 2.4 * at * at;
        if (x < 0.02) { const bounce = at - Math.sqrt(xs / 2.4); x = 0.02 + Math.max(0, 0.35 * bounce - 1.5 * bounce * bounce); }
        r.blob(x, 0.012, f.cols?.[0] ? P(f, 0, 0, 0, 1) : [0.9, 0.95, 1], 0.9 * (1 - a / f.dur));
      }
      return;
    }
    default: // an effect the meter does not play: nothing
  }
}

const MAX_ACCENTS = 8;
export function render(t, inp, out) {
  const p = inp.p, s = inp.state, n = inp.n, cols = inp.cols ?? 1, col = inp.col ?? 0;
  const bag = bagDistance(col, cols);
  if (!s.rig || s.rig.n !== n || s.rig.cols !== cols) Object.assign(s, { rig: new Rig(n, col, cols, bag), live: [], seenP: -1, seenA: -1, lastHit: -10, lastPeak: 0 });
  const flashSec = clamp((inp.cfg?.punch_flash_ms ?? 130) / 1000, 0.02, 0.3);
  // AccentLayer::take_inputs: a new punch interrupts accents that have not started; a new accent right after a punch waits for its rise top
  for (const pu of inp.punches) {
    if (pu.id <= s.seenP) continue;
    s.seenP = pu.id;
    s.live = s.live.filter((l) => l.start <= t);
    const k = clamp(pu.intensity / 100, 0, 1);
    s.lastHit = t; s.lastPeak = t + clamp(bag, 0, 1) * 0.08 + flashSec + riseUpSec(k);
  }
  for (const c of inp.accents || []) {
    if (c.id <= s.seenA) continue;
    s.seenA = c.id;
    const pr = PRESETS[c.preset], d = pr?.[c.tier]?.[c.kind];
    if (!d) continue;
    const start = p.waitRise >= 1 && t - s.lastHit < 0.3 ? Math.max(s.lastPeak, t) : t;
    const hue = c.tier === 'heavy' ? d.hue : pr.accents[c.id % pr.accents.length];
    if (s.live.length >= MAX_ACCENTS) s.live.shift();
    s.live.push({ start, gain: clamp(c.gain, 0, 2), f: { preset: c.preset, tier: c.tier, kind: c.kind, hue: safeHue(hue), x0: 0.45, seed: (c.id * 37) % 1000, dir: c.id % 2 === 0 ? 1 : -1, dur: d.dur, cols: (c.cols || []).map((x) => (x ? hexHsv(x) : null)) } });
  }
  if (!s.live.length) return;
  const acc = new Float32Array(n * 3), r = s.rig;
  for (const l of s.live) {
    const a = t - l.start;
    if (a < 0 || a > l.f.dur) continue;
    r.clear();
    drawFx(r, l.f, a);
    for (let i = 0; i < n * 3; i++) acc[i] += r.add[i] * l.gain;
  }
  s.live = s.live.filter((l) => t - l.start <= l.f.dur);
  for (let i = 0; i < n * 3; i++) out[i] += Math.min(1, acc[i]) * p.gain;
}
