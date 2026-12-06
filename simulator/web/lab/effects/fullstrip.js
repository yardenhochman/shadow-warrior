// The activity full-strip fill (Yarden 6.12: "when players are hitting and active, the dancing lights fill the WHOLE strip").
// Seed = a JS sketch of brain-rs meter.rs "Full strip": any punch of power 30+ keeps it active for 1.25 s; while active the
// background climbs linearly to full over fullstrip_sec (3), then empties fullstrip_drain_sec (4) after the last punch, shown
// through a smoothstep. At full the light covers the whole strip and pumps on every beat between min_lit (0.6) and full.
// The real one moves beatlayer.js's style fields toward meter::beat_targets; this file draws the fill itself in the scene colour
// so its shape can be tuned on its own (the "current" side is the real meter + dance).
import { clamp, smooth, riseColour, put } from '../fxlib.js';

export const meta = { title: 'מילוי פס מלא', strips: 5, fold: 'max', note: 'סקיצה של meter.rs "Full strip", לא פורט בייט-בייט. כל העמודות זהות כאן; במשחק הריקוד האמיתי נבדל בין העמודות (תבניות לפי העמודה).' };
export const params = [
  { key: 'fullSec', label: 'שניות עד פס מלא (fullstrip_sec)', min: 0.5, max: 10, step: 0.1, def: 3,
    help: 'כמה שניות של מכות רצופות (מכה כל ~שנייה, עוצמה 30 ומעלה) עד שהריקוד ממלא את כל הפס. נמוך = מתמלא מהר.' },
  { key: 'drainSec', label: 'שניות להתרוקנות (fullstrip_drain_sec)', min: 1.5, max: 10, step: 0.1, def: 4,
    help: 'כמה שניות אחרי המכה האחרונה עד שהפס חוזר לחלק התחתון. הוא מחזיק 1.25 שניות ואז יורד בהדרגה.' },
  { key: 'minLit', label: 'בהירות בין ביטים בפס מלא (fullstrip_min_lit)', min: 0, max: 1, step: 0.05, def: 0.6,
    help: 'בפס מלא: כמה אור נשאר בין ביטים. 0 = חשוך בין ביטים (פעימה מלאה); 1 = בלי פעימה בכלל.' },
  { key: 'low', label: 'גובה הריקוד במנוחה (low)', min: 0, max: 0.6, step: 0.01, def: 0.25,
    help: 'איזה חלק מהפס דולק כשאף אחד לא מכה (0.25 = רבע מהפס מלמטה). הפס גדל מכאן עד מלא.' },
  { key: 'level', label: 'בהירות כללית (level)', min: 0.1, max: 1, step: 0.01, def: 0.6,
    help: 'הבהירות המקסימלית של המילוי (בפעימה של ביט), בצבע הסצנה.' },
  { key: 'decay', label: 'דעיכת הפעימה בשניות (decay)', min: 0.05, max: 1, step: 0.01, def: 0.3,
    help: 'כמה מהר האור יורד אחרי כל ביט: נמוך = פעימה חדה וקצרה, גבוה = נשימה רכה.' },
];

/** 0..1 eased background level now (kept in state). */
export function background(t, inp) {
  const p = inp.p, s = inp.state, dt = Math.max(0, inp.dt);
  for (const pu of inp.punches) if (pu.id > (s.seen ?? -1)) { s.seen = pu.id; if (pu.power >= 30) s.lastHit = pu.t; }
  const active = s.lastHit != null && t - s.lastHit <= 1.25;
  s.b = s.b ?? 0;
  if (active) s.b = Math.min(1, s.b + dt / p.fullSec);
  else if (s.lastHit != null) { const left = Math.max(0, p.drainSec - (t - s.lastHit)); s.b = Math.min(s.b, left / p.drainSec); }
  return smooth(s.b);
}

/** Beat envelope 0..1: 1 on a beat, decaying. */
export function beatEnv(t, inp, decay) {
  const g = inp.beat?.grid, bt = inp.beat?.t ?? t;
  if (!g?.beats?.length) return 0.5 + 0.5 * Math.cos(t * Math.PI * 2 * 2); // no grid: 120 bpm swell
  let lo = 0, hi = g.beats.length - 1;
  if (bt < g.beats[0]) return 0;
  while (lo < hi) { const m = (lo + hi + 1) >> 1; if (g.beats[m] <= bt) lo = m; else hi = m - 1; }
  return Math.exp(-(bt - g.beats[lo]) / decay);
}

export function render(t, inp, out) {
  const p = inp.p, n = inp.n, b = background(t, inp), e = beatEnv(t, inp, p.decay);
  const h = (p.low + (1 - p.low) * b) * n;
  const lift = p.minLit * b; // between beats: never below min_lit at a full strip
  const k = p.level * clamp(lift + (1 - lift) * e, 0, 1);
  const c = riseColour(inp.scene);
  for (let i = 0; i < n; i++) {
    const w = clamp(h - i, 0, 1) * (1 - 0.5 * (1 - b) * (i / Math.max(1, h))); // idle: fades upwards; full: flat
    if (w > 0) put(out, i, c, k * w, true);
  }
}
