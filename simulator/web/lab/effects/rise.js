// The rise and fall after a punch. Yarden 6.12: on the real strip the current line is NOT continuous (its brightness grows
// from 0.5 at LED 0 to 1 at the top, with a soft 1.5-LED head, so at bus 37 the dither and the dim channels break it into
// patches). Seed: the same motion as brain-rs fight_fx.rs (starts after the flash, climbs in 0.30 - 0.14 k s to
// 0.15 + 0.80 k of the strip, falls back as long, a follow-up punch continues from the lit height), drawn as ONE solid run:
// every LED from 0 to the head the same colour, snapped to whole duty levels (pipe.snap) so the bridge dither cannot make
// neighbours differ, channels under half a level dropped, no soft head.
// The wire diagnosis (6.12, ~/Work/.scratch/2026-12-06-lines) found four causes of the broken line, each avoided here:
// (1) the timing segment is 5-7 comets (each of the brain's 5 columns at its own position, max-folded): here ONE solid segment;
// (2) the rise drains in ~16-LED blocks, one per column, the lower ones under the lit floor: here one column, one height, drained
//     from the top; (3) echo fragments above the peak: none here; (4) a black / very short frame between the flash and the rise:
//     here the rise starts already `startAt` of its climb up, on the frame right after the flash.
import { clamp, mix3, riseColour, riseUpSec, riseHeight, bagDistance, put } from '../fxlib.js';
import { mixPalette } from '../meter.js';

export const meta = { title: 'עלייה וירידה', strips: 5, fold: 'max', note: 'Current motion, drawn as one continuous solid run (snapped to duty levels).' };
export const params = [
  { key: 'level', label: 'בהירות העלייה (level)', min: 0.2, max: 1, step: 0.01, def: 0.85,
    help: 'הבהירות של עמוד האור העולה (כפול הצבע של הסצנה). 1 = מלא.' },
  { key: 'byPower', label: 'כמה העוצמה מגבירה בהירות (byPower)', min: 0, max: 1, step: 0.05, def: 0.15,
    help: '0 = כל המכות באותה בהירות; 1 = מכה חלשה עמומה מאוד ומכה חזקה בהירה (הבהירות נמדדת לפי עוצמת המכה).' },
  { key: 'flashMs', label: 'העלייה מתחילה אחרי ההבזק (flashMs)', min: 0, max: 300, step: 5, def: 130,
    help: 'כמה מילי-שניות אחרי רגע המכה העלייה מתחילה (ההבזק הלבן מתנגן קודם). 130 = אורך ההבזק במשחק.' },
  { key: 'speed', label: 'מהירות ×', min: 0.3, max: 3, step: 0.05, def: 1,
    help: 'מכפיל את מהירות העלייה והירידה. 2 = פי שניים מהר; 0.5 = לאט. הזמן הבסיסי: 0.30 עד 0.14 שניות לפי עוצמה.' },
  { key: 'height', label: 'גובה ×', min: 0.3, max: 1.2, step: 0.05, def: 1,
    help: 'מכפיל את הגובה שהעמוד מגיע אליו. בסיס: 15% מהפס במכה חלשה עד 95% במכה חזקה מאוד.' },
  { key: 'startAt', label: 'כמה מהעלייה כבר בפריים הראשון (startAt)', min: 0, max: 0.8, step: 0.05, def: 0.3,
    help: 'מונע פריים שחור בין ההבזק לעלייה: העלייה מתחילה כשכבר חלק ממנה (0.3 = 30%) הושלם. 0 = מתחילה מהרצפה.' },
  { key: 'segment', label: 'פס תזמון (segment)', min: 0, max: 1, step: 1, def: 1, names: ['כבוי', 'דולק'],
    help: 'הפס הכחלחל שיורד מהראש ל-LED 0 אחרי המכה; מכה שנוחתת כשהוא למטה מקבלת בונוס תזמון.' },
  { key: 'segLevel', label: 'בהירות פס התזמון (segLevel)', min: 0.2, max: 1, step: 0.05, def: 0.8, when: (p) => p.segment >= 1,
    help: 'כמה בהיר הפס הכחלחל היורד.' },
  { key: 'segLen', label: 'אורך פס התזמון, ב-LED (segLen)', min: 2, max: 30, step: 1, def: 9, when: (p) => p.segment >= 1,
    help: 'כמה נוריות ארוך הפס. בפריימים מהירים הוא מתארך לכסות את מה שעבר מפריים לפריים.' },
  { key: 'snap', label: 'צמצום לרמות הפס (snap)', min: 0, max: 1, step: 1, def: 1, names: ['כבוי', 'דולק'],
    help: 'דולק = הצבע מוזז לרמות האור האמיתיות של הפס, כדי שהקו יראה רציף ולא מנוקד אחרי הדיתרינג. כבוי = הצבע המדויק (עלול להישבר לכתמים).' },
];
const STRONG = [1, 0.15, 0.85];

/** Lit height (LEDs, float) of the current rise at t, keeping the interrupted-rise state in `s`. */
export function head(t, inp) {
  const p = inp.p, s = inp.state, n = inp.n;
  const seen = s.seen ?? -1, stagger = bagDistance(inp.col ?? 0, inp.cols ?? 1) * 0.08; // fight_fx.rs: a column's punch starts bag_distance x 80 ms late, inner columns first
  for (const pu of inp.punches) {
    if (pu.id <= seen) continue;
    s.seen = pu.id;
    const k = clamp(pu.intensity / 100, 0, 1), tp = pu.t + stagger;
    const lit = s.rise && tp >= s.rise.t0 ? riseHead(s.rise, tp, p) : 0;
    const t0 = tp + p.flashMs / 1000;
    s.seg = { t0: tp, fall: inp.cfg?.timing_fall_sec ?? 1, k };
    s.rise = { t0, k, h0: lit, hmax: Math.max(Math.min(1, riseHeight(k) * p.height) * (n - 1), lit), strong: pu.strong, festive: pu.festive };
  }
  if (!s.rise || t < s.rise.t0) return 0;
  return riseHead(s.rise, t, p);
}

function riseHead(r, t, p) {
  const tu = riseUpSec(r.k) / p.speed, a = t - r.t0 + (r.h0 > 0 ? 0 : p.startAt * tu);
  if (a < tu) { const u = Math.max(0, a / tu); return r.h0 + (r.hmax - r.h0) * (1 - (1 - u) * (1 - u)); }
  const v = Math.min(1, (a - tu) / tu);
  return r.hmax * (1 - v * v * (3 - 2 * v));
}

export function render(t, inp, out) {
  const p = inp.p, s = inp.state, h = head(t, inp), r = s.rise;
  if (p.segment >= 1) segment(t, inp, out);
  if (!r || h <= 0) return;
  // the FIGHT meter's palette (arcade / storm weights) crossfades the rise and strong colours (meter::mix_palette, fight_fx.rs)
  const pal = mixPalette({ base: riseColour(inp.scene), strong: STRONG }, inp.meter?.palette ?? [0, 0]);
  const base = r.strong ? pal.strong : mix3(pal.base, pal.strong, clamp(r.festive ?? 0, 0, 1) ** 1.5);
  const k = p.level * (1 - p.byPower + p.byPower * r.k);
  let c = base.map((v) => v * k);
  if (p.snap >= 1) c = inp.pipe.snap(c);
  const top = Math.min(inp.n - 1, Math.round(h));
  for (let i = 0; i <= top; i++) put(out, i, c);
}

/** The timing segment: ONE solid run falling from the top to LED 0, entering once the rise is over and reaching LED 0
 *  timing_fall_sec after the hit (fight_fx.rs timing), in the segment colour; drawn under the rise. */
function segment(t, inp, out) {
  const p = inp.p, sg = inp.state.seg, n = inp.n;
  if (!sg) return;
  const vis = sg.t0 + Math.min(0.13 + 2 * riseUpSec(sg.k) / p.speed + 0.03, 0.6 * sg.fall);
  const span = Math.max(0.1, sg.t0 + Math.max(0.05, sg.fall) - vis), q = (t - vis) / span;
  if (q < 0 || q > 1) { inp.state.segPrev = null; return; }
  const headLed = Math.round((1 - q) * (n - 1));
  let c = [0.55, 0.85, 1].map((v) => v * p.segLevel);
  if (p.snap >= 1) c = inp.pipe.snap(c);
  // at 30 fps the segment moves ~12 LEDs a frame: the run also covers the LEDs it swept since the last frame, so consecutive
  // frames overlap on the strip and it reads as one moving line, not dashes
  const prev = inp.state.segPrev != null && inp.state.segPrev > headLed ? inp.state.segPrev : headLed;
  inp.state.segPrev = headLed;
  const len = Math.max(p.segLen, prev - headLed + 1);
  for (let i = headLed; i < Math.min(n, headLed + len); i++) put(out, i, c);
}
