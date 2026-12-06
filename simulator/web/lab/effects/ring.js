// The white ring after a punch (Yarden 6.12): "after a punch a white ring; looks a bit like SHOUT's rising flashes but behaves like the rise column: a ring that
// rises and falls. I am evaluating it as a replacement for the rise column - it should blend better with the dance of the lights."
// NOT a filled column: only a short band, centred on the rise column's own head (rise.js head(): the same height from the punch power, the same easing, the
// same rise / fall seconds, the same interrupted-rise continuation and per-column stagger), ADDED on top of whatever is underneath - the dance stays visible
// below and above it. SHOUT's flashes (shout.js) are a white core with a soft falloff and a trail behind: the same here (soft edge, a trail behind the ring).
// Off (ringOn 0, the default) the effect draws nothing, and punch.js adds nothing: the frames are those of before. test/ring_check.mjs.
import { clamp, mix3, riseColour } from '../fxlib.js';
import { head, riseTimes } from './rise.js';
const G = 'טבעת לבנה';
const hexRgb = (h) => [1, 3, 5].map((i) => parseInt(String(h).slice(i, i + 2), 16) / 255 || 0);
const smooth = (x) => { x = clamp(x, 0, 1); return x * x * (3 - 2 * x); };

export const meta = { title: 'טבעת לבנה אחרי מכה', strips: 5, fold: 'max', seqSec: 2.2,
  note: 'אחרי מכה טבעת לבנה קצרה עולה לאורך הפס ויורדת בחזרה. הגובה, העקומה והזמנים הם אלה של עמוד העלייה (אותה עוצמה נותנת אותו גובה, ואפשר לקבוע זמנים משלה); היא לא ממלאת עמוד אלא מתווספת מעל מה שמתחתיה, כך שהריקוד נשאר גלוי. בבורר "צורת העלייה" בראש שכבות המכה עוברים בין עמוד, טבעת ושניהם.',
  buttons: '"מכה" נותנת מכה בעוצמה שבסליידר; "זמן מאז המכה" עובר על הרצף פריים אחרי פריים.',
  axis: { max: 100, ticks: [0, 25, 50, 75, 100], fmt: (v) => String(Math.round(v * 10) / 10), label: 'עוצמת המכה (power)', at: (s) => s.punches[s.punches.length - 1]?.power ?? s.drivePower, pointText: '100' },
  timeline: [{ label: 'טבעת לבנה', from: 'fromPower', to: 'toPower', on: 'ringOn', color: '#ffffff' }] };
export const params = [
  { group: G, key: 'ringOn', label: 'פעילה (0 כבויה, 1 פעילה)', min: 0, max: 1, step: 1, def: 0, help: 'ברירת המחדל כבויה: עמוד העלייה כמו תמיד. אפשר גם בבורר "צורת העלייה".' },
  { group: G, key: 'fromPower', label: 'מופיעה מעוצמה', min: 0, max: 100, step: 1, def: 0, help: 'מתחת לעוצמה הזאת אין טבעת. הטווח שבלשונית "עלייה" (מעוצמה / עד עוצמה) חל גם עליה, יחד עם הטווח הזה. מתג העלייה וטווח העוצמה שבהרכבה (riseFrom / riseTo) חלים על העמוד בלבד; הטבעת נשלטת בבורר "צורת העלייה".' },
  { group: G, key: 'toPower', label: 'נפסקת מעוצמה (100 = בלי גבול)', min: 0, max: 100, step: 1, def: 100 },
  { group: G, key: 'thick', label: 'עובי הטבעת (נורות)', min: 0.5, max: 16, step: 0.5, def: 3, help: 'כמה נורות רחבה הטבעת במכה חלשה (לפני תוספת העוצמה). עובי גדול עם תוספת עוצמה גבוהה מעמעם מכה חלשה: הטבעת דוהה כשהיא נוחתת על נורה 0 ולא תמיד מגיעה לבהירות מלאה.' },
  { group: G, key: 'soft', label: 'רכות הקצוות', min: 0, max: 1, step: 0.05, def: 0.5, help: '0 = קצה חד, 1 = דעיכה רכה לכל אורך הטבעת, כמו ההבזקים העולים של SHOUT.' },
  { group: G, key: 'level', label: 'בהירות', min: 0.1, max: 1, step: 0.05, def: 1, help: 'בהירות הטבעת (נוספת מעל הרקע, עד 1).' },
  { group: G, key: 'trail', label: 'אורך הזנב מאחורי הטבעת (נורות, 0 = בלי)', min: 0, max: 60, step: 1, def: 8, help: 'זנב דועך מאחורי הטבעת: מתחתיה בעלייה, מעליה בירידה.' },
  { group: G, key: 'trailLevel', label: 'בהירות הזנב', min: 0, max: 1, step: 0.05, def: 0.5, when: (p) => p.trail > 0, help: 'כמה מבהירות הטבעת יש לזנב בנקודה שבה הוא נוגע בטבעת.' },
  { group: G, key: 'color', type: 'color', label: 'צבע הטבעת', def: '#ffffff', help: 'לבן כברירת מחדל.' },
  { group: G, key: 'tint', label: 'גוון מצבע הסצנה', min: 0, max: 1, step: 0.05, def: 0, help: '0 = הצבע שנבחר (לבן), 1 = צבע העלייה של הסצנה, ובאמצע מערבבים.' },
  { group: G, key: 'height', label: 'גובה ×', min: 0.3, max: 1.2, step: 0.05, def: 1, help: 'מכפיל את הגובה של עמוד העלייה (שאותו היא עוקבת אחריו). 1 = אותו גובה בדיוק.' },
  { group: G, key: 'upMs', label: 'זמן עלייה (מ״ש, 0 = כמו העמוד)', min: 0, max: 1500, step: 10, def: 0, help: '0 = בדיוק זמן העלייה של העמוד (0.30 עד 0.16 שניות לפי עוצמה, לפי המהירות ×). ערך אחר קובע זמן קבוע לכל המכות.' },
  { group: G, key: 'downMs', label: 'זמן ירידה (מ״ש, 0 = כמו העמוד)', min: 0, max: 1500, step: 10, def: 0, help: '0 = זמן ירידה שווה לזמן העלייה של הטבעת (זמן העלייה של העמוד, או זמן העלייה שנקבע כאן).' },
  { group: G, key: 'thickByPower', label: 'כמה העוצמה מעבה', min: 0, max: 2, step: 0.05, def: 0.5, help: '0 = אותו עובי לכל מכה. 0.5 = במכה הכי חזקה העובי גדל פי 1.5.' },
  { group: G, key: 'brightByPower', label: 'כמה העוצמה מבהירה', min: 0, max: 1, step: 0.05, def: 0.3, help: '0 = אותה בהירות לכל מכה. 0.3 = מכה חלשה ב-70% מהבהירות, חזקה במלואה.' },
];

/** Ring weight at signed distance `d` from its centre (LEDs): 1 inside, a soft fall to 0. */
function core(d, half, soft) {
  const inner = half * (1 - soft), outer = half + 0.5 + soft * 1.5;
  return d <= inner ? 1 : d >= outer ? 0 : 1 - smooth((d - inner) / (outer - inner));
}

export function render(t, inp, out) {
  const p = inp.p, s = inp.state, n = inp.n;
  if (p.ringOn <= 0) { s.rise = null; return; }
  const rp = inp.paramsOf('rise') ?? {};
  // the rise column's own head function on the rise column's params; only the ring's range, height factor and own seconds change
  const hp = { ...rp, riseOn: 1, segment: 0, sparkOn: 0, fromPower: Math.max(rp.fromPower ?? 0, p.fromPower), toPower: Math.min(rp.toPower ?? 100, p.toPower), height: (rp.height ?? 1) * p.height, upSec: p.upMs / 1000, downSec: p.downMs / 1000 };
  const h = head(t, { ...inp, p: hp, state: s }), r = s.rise;
  if (!r || t < r.t0) return;
  const ph = riseTimes(r, t, hp);
  if (ph.end || h <= 0) return;
  const k = r.k, th = p.thick * (1 + p.thickByPower * k), half = th / 2;
  const amp = p.level * (1 - p.brightByPower + p.brightByPower * k) * smooth(h / (half + 1));   // fades out as it lands on LED 0
  const col = mix3(hexRgb(p.color), riseColour(inp.scene), p.tint), dir = ph.up ? 1 : -1;
  const reach = half + 0.5 + p.soft * 1.5, tr = p.trail;
  const lo = Math.max(0, Math.floor(h - reach - (dir > 0 ? tr : 0))), hi = Math.min(n - 1, Math.ceil(h + reach + (dir < 0 ? tr : 0)));
  for (let i = lo; i <= hi; i++) {
    const d = i - h;
    let w = core(Math.abs(d), half, p.soft);
    const back = -d * dir;   // > 0 behind the ring (below it while rising)
    if (tr > 0 && back > 0) w = Math.max(w, p.trailLevel * (1 - clamp((back - half) / tr, 0, 1)) ** 2);
    if (w <= 0) continue;
    for (let c = 0; c < 3; c++) out[i * 3 + c] += col[c] * w * amp;
  }
}
