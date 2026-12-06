// The rise and fall after a punch, the sparks at its top and the timing segment (brain-rs fight_fx.rs, Yarden 6.12).
// After the impact flash a light RISES from LED 0, climbs in 0.30 - 0.14 k s to 0.15 + 0.80 k of the strip (k = power/100) and FALLS back as long; a quick
// follow-up punch continues from the lit height. Strong punches (power 75+) and festive ones (40..75, growing) take the strong colour and dissolve into
// SPARKS at the top. A timing SEGMENT falls from the top to LED 0 in timing_fall_sec: the punch that lands when it arrives gets a timing bonus.
// Two looks of the column: "מעבדה" (0, Yarden 6.12) = ONE solid run, every LED the same colour snapped to whole duty levels so the bridge dither cannot
// break the line on the real strip (the wire diagnosis, ~/Work/.scratch/2026-12-06-lines: patches came from the gradient and the soft head); "משחק" (1) =
// the Rust column exactly (brightness 0.5 at LED 0 growing to 1 at the top, a soft 1.5-LED head, a 50 ms fade-in, a 0.7 s afterglow at the foot).
// test/rise_check.mjs compares look 1, the sparks and the segment with the wasm build frame by frame.
import { clamp, mix3, riseColour, riseUpSec, riseHeight, bagDistance, put } from '../fxlib.js';
const hexRgb = (h) => [1, 3, 5].map((i) => parseInt(String(h).slice(i, i + 2), 16) / 255 || 0);
const G_SHAPE = 'צורת העלייה (עמוד / טבעת)';
const G_RISE = 'עמוד העלייה', G_COL = 'צבעים', G_SPARK = 'ניצוצות בראש העלייה', G_SEG = 'פס תזמון נופל';
const STRONG_HEX = '#ff26d9', SEG_HEX = '#8cd9ff', EXACT_STRONG = [1, 0.15, 0.85], EXACT_SEG = [0.55, 0.85, 1];
const COL_BODY = 0.5, COL_EDGE = 1.5, RISE_IN = 0.05;   // fight_fx.rs consts of the column

export const meta = { title: 'עמוד עלייה וירידה, ניצוצות ופס תזמון', strips: 5, fold: 'max', seqSec: 2.2,
  note: 'אחרי הבזק הפגיעה עולה עמוד אור מ-LED 0: גובהו 15% מהפס במכה חלשה עד 95% בחזקה מאוד, הוא עולה ב-0.30 עד 0.16 שניות ויורד באותו זמן. מכה חזקה (75+) וחגיגית (40-75) צבועות בצבע החזק ומתפזרות לניצוצות בראש העלייה; פס תכלכל דק יורד מהראש ל-LED 0 ב-timing_fall_sec, ומכה שנוחתת כשהוא למטה מקבלת בונוס תזמון. כל עמודה מתחילה עד 80 מילי-שניות אחרי הקודמת (הפנימיות קודם).',
  buttons: '"מכה" נותנת מכה בעוצמה שבסליידר; "זמן מאז המכה" עובר על הרצף פריים אחרי פריים; מכה חדשה באמצע ממשיכה מהגובה שכבר דולק (כמו במשחק). "מראה העמוד" בקבוצה הראשונה: מעבדה = קו אחיד לפס האמיתי, משחק = בדיוק מה שהמנוע מצייר.',
  axis: { max: 100, ticks: [0, 25, 50, 75, 100], fmt: (v) => String(Math.round(v * 10) / 10), label: 'עוצמת המכה (power)', at: (s) => s.punches[s.punches.length - 1]?.power ?? s.drivePower, pointText: '100' },
  timeline: [
    { label: 'עמוד עלייה', from: 'fromPower', to: 'toPower', peak: 'peakPower', on: 'riseOn', color: '#ff8a3d' },
    { label: 'צבע חגיגי (מעבר לחזק)', from: 'festiveFrom', to: 'strongFrom', color: '#ff9a5a' },
    { label: 'צבע חזק', from: 'strongFrom', on: 'strongOn', color: '#ff26d9' },
    { label: 'ניצוצות', from: 'sparkFrom', to: 'strongFrom', on: 'sparkOn', color: '#ffe9a0' },
    { label: 'פס תזמון', from: 'segFrom', to: 'segTo', on: 'segment', color: '#8cd9ff' },
  ] };
export const params = [
  // colOn: whether the column is DRAWN (the "צורת העלייה" control above the punch layers writes it together with the ring's ringOn); the rise state, the sparks and the timing segment run either way.
  { group: G_SHAPE, key: 'colOn', label: 'להציג את העמוד (0 מוסתר, 1 מוצג)', min: 0, max: 1, step: 1, def: 1, help: 'מוסתר = העמוד לא מצויר, אבל העלייה עצמה (גובה, תזמון, ניצוצות, פס תזמון) ממשיכה, ואפשר להציג במקומו את הטבעת הלבנה. נקבע בבורר "צורת העלייה".' },
  { group: G_RISE, key: 'riseOn', label: 'פעיל (0 כבוי, 1 פעיל)', min: 0, max: 1, step: 1, def: 1 },
  { group: G_RISE, key: 'look', label: 'מראה העמוד', min: 0, max: 1, step: 1, def: 0, names: ['מעבדה: קו אחיד (המשחק מ-6.12)', 'משחק: העמוד הישן של המנוע'],
    help: 'מעבדה = קו אחד אחיד בצבע אחד על רמות האור של הפס (כך הוא לא נשבר על הפס האמיתי); זה מה שהמשחק מצייר מ-6.12 (rise_look 0). משחק = העמוד הישן של המנוע (rise_look 1: דרגת בהירות, ראש רך, דעיכה). במצב משחק הפרמטרים של הבהירות והקו האחיד למטה לא פועלים.' },
  { group: G_RISE, key: 'level', label: 'בהירות העלייה (level)', min: 0.2, max: 1, step: 0.01, def: 1, when: (p) => p.look < 1, help: 'הבהירות של עמוד האור העולה (כפול הצבע). במשחק: 1 (עד 6.12 המעבדה התחילה ב-0.85).' },
  { group: G_RISE, key: 'byPower', label: 'כמה העוצמה מגבירה בהירות (byPower)', min: 0, max: 1, step: 0.05, def: 0.5, when: (p) => p.look < 1, help: '0 = כל המכות באותה בהירות. במשחק (מ-6.12): 0.5 (עד אז 0.3).' },
  { group: G_RISE, key: 'flashMs', label: 'העלייה מתחילה אחרי ההבזק (flashMs)', min: 0, max: 300, step: 5, def: 130, help: 'כמה מילי-שניות אחרי רגע המכה העלייה מתחילה (ההבזק מתנגן קודם). 130 = punch_flash_ms במשחק.' },
  { group: G_RISE, key: 'speed', label: 'מהירות ×', min: 0.3, max: 3, step: 0.05, def: 1, help: 'מכפיל את מהירות העלייה והירידה. 2 = פי שניים מהר. הזמן הבסיסי: 0.30 עד 0.16 שניות לפי עוצמה.' },
  { group: G_RISE, key: 'height', label: 'גובה ×', min: 0.3, max: 1.2, step: 0.05, def: 1, help: 'מכפיל את הגובה שהעמוד מגיע אליו. בסיס: 15% מהפס במכה חלשה עד 95% במכה חזקה מאוד.' },
  { group: G_RISE, key: 'startAt', label: 'כמה מהעלייה כבר בפריים הראשון (startAt)', min: 0, max: 0.8, step: 0.05, def: 0.3, when: (p) => p.look < 1, help: 'מונע פריים שחור בין ההבזק לעלייה: העלייה מתחילה כשכבר 30% ממנה הושלם. במשחק: 0 (נכנסת בהדרגה ב-50 מילי-שניות).' },
  { group: G_RISE, key: 'snap', label: 'צמצום לרמות הפס (snap)', min: 0, max: 1, step: 1, def: 1, names: ['כבוי', 'דולק'], when: (p) => p.look < 1, help: 'דולק = הצבע מוזז לרמות האור האמיתיות של הפס כדי שהקו יראה רציף אחרי הדיתרינג. כבוי = הצבע המדויק.' },
  { group: G_RISE, key: 'fromPower', label: 'מופיע מעוצמה', min: 0, max: 100, step: 1, def: 0, help: 'מתחת לעוצמה הזאת אין עלייה. במשחק: לכל מכה יש (0).' },
  { group: G_RISE, key: 'peakPower', label: 'גובה ומהירות מלאים בעוצמה', min: 1, max: 100, step: 1, def: 100, help: 'הגובה, המהירות והבהירות גדלים עם העוצמה עד כאן, ושם הם במקסימום. במשחק: 100.' },
  { group: G_RISE, key: 'toPower', label: 'נפסק מעוצמה (100 = בלי גבול)', min: 0, max: 100, step: 1, def: 100 },
  { group: G_COL, key: 'baseOwn', label: 'צבע עמוד משלי (0 צבע הסצנה, 1 הצבע שלמטה)', min: 0, max: 1, step: 1, def: 0, help: 'במשחק צבע העמוד הוא הגוון הראשון של הסצנה.' },
  { group: G_COL, key: 'baseColor', type: 'color', label: 'צבע העמוד', def: '#ff8c14', onPick: () => ({ baseOwn: 1 }) },
  { group: G_COL, key: 'strongOn', label: 'מכה חזקה בצבע חזק (0 כבוי, 1 פעיל)', min: 0, max: 1, step: 1, def: 0, help: 'כבוי = אין צבע חזק ואין מכה חגיגית, כמו כשרמת ה"חזק" במשחק היא 0.' },
  { group: G_COL, key: 'strongColor', type: 'color', label: 'הצבע החזק', def: '#ff0000', help: 'במשחק (מ-6.12) העמוד לא מקבל צבע חזק (המתג למעלה כבוי); כשהוא דולק: אדום. עד אז מג׳נטה [1, .15, .85]. אפשר גם שחור.' },
  { group: G_COL, key: 'strongFrom', label: 'מכה חזקה מעוצמה (strong_punch_power)', min: 1, max: 100, step: 1, def: 75, help: 'במשחק הערך נקרא מהמנוע (75), וצד A משתמש בו.' },
  { group: G_COL, key: 'festiveFrom', label: 'מכה חגיגית מעוצמה (festive_from_power)', min: 0, max: 100, step: 1, def: 40, help: 'מהעוצמה הזאת עד "חזקה" הצבע נע בהדרגה מצבע הסצנה לחזק. במשחק: 40.' },
  { group: G_COL, key: 'festiveExp', label: 'עקומת הצבע (festive_mix, חזקה)', min: 0.3, max: 4, step: 0.1, def: 1.5, help: 'מכה בינונית רק נצבעת קלות, ורק כמעט-חזקה נראית כמעט חזקה. במשחק: 1.5.' },
  { group: G_SPARK, key: 'sparkOn', label: 'פעיל (0 כבוי, 1 פעיל)', min: 0, max: 1, step: 1, def: 1 },
  { group: G_SPARK, key: 'sparkFrom', label: 'מתחילים מעוצמה (FESTIVE_SPARKS_FROM = 0.42 חגיגיות)', min: 0, max: 100, step: 0.1, def: 54.7, help: '54.7 = 42% בדרך מ"חגיגית" ל"חזקה": 4 ניצוצות קטנים וקרובים, שגדלים ל-16 במכה חזקה. מתחת אין ניצוצות.' },
  { group: G_SPARK, key: 'sparkCount', label: 'ניצוצות במכה חזקה (STRONG_SPARKS)', min: 0, max: 16, step: 1, def: 16, help: 'המנוע מגביל ל-16.' },
  { group: G_SPARK, key: 'sparkMin', label: 'ניצוצות בתחילת הטווח', min: 0, max: 16, step: 1, def: 4 },
  { group: G_SPARK, key: 'sparkSpread', label: 'פיזור במכה חזקה, חלק מהפס (STRONG_SPREAD)', min: 0.02, max: 0.8, step: 0.01, def: 0.28 },
  { group: G_SPARK, key: 'sparkLife', label: 'חיי ניצוץ בשניות', min: 0.05, max: 1, step: 0.05, def: 0.4 },
  { group: G_SPARK, key: 'sparkBorn', label: 'פיזור זמני הלידה בשניות', min: 0, max: 0.5, step: 0.01, def: 0.18 },
  { group: G_SPARK, key: 'sparkDrift', label: 'סחיפה למעלה (חלק מהפס בשנייה)', min: 0, max: 0.5, step: 0.01, def: 0.1 },
  { group: G_SPARK, key: 'sparkGain', label: 'בהירות הניצוצות ×', min: 0, max: 2, step: 0.05, def: 1 },
  { group: G_SEG, key: 'segment', label: 'פעיל (0 כבוי, 1 פעיל)', min: 0, max: 1, step: 1, def: 1, names: ['כבוי', 'דולק'], help: 'הפס הכחלחל שיורד מהראש ל-LED 0 אחרי המכה; מכה שנוחתת כשהוא למטה מקבלת בונוס תזמון.' },
  { group: G_SEG, key: 'segFrom', label: 'מופיע מעוצמה', min: 0, max: 100, step: 1, def: 0, help: 'במשחק לכל מכה יש פס (0).' },
  { group: G_SEG, key: 'segTo', label: 'נפסק מעוצמה (100 = בלי גבול)', min: 0, max: 100, step: 1, def: 100 },
  { group: G_SEG, key: 'segColor', type: 'color', label: 'צבע הפס', def: SEG_HEX, help: 'במשחק [.55, .85, 1].' },
  { group: G_SEG, key: 'segLevel', label: 'בהירות הפס (segLevel)', min: 0.2, max: 1, step: 0.05, def: 0.8, help: 'במשחק 0.8 בראש הפס ודועך לזנב.' },
  { group: G_SEG, key: 'fall', label: 'שניות עד LED 0 (timing_fall_sec)', min: 0.2, max: 4, step: 0.05, def: 1, help: 'הפס מגיע ל-LED 0 כל כך הרבה זמן אחרי המכה. במשחק: 1 (מנוע: arena.timing_fall_sec). צד A קורא אותו מהמנוע.' },
  { group: G_SEG, key: 'segLen', label: 'אורך הפס ב-LED (segLen)', min: 2, max: 30, step: 1, def: 9, help: 'במשחק 5% מהפס, לפחות 4: 9 על 180. בפריימים מהירים הוא מתארך לכסות את מה שעבר.' },
  { group: G_SEG, key: 'targetOn', label: 'שתי נורות יעד בסוף הפס (0 כבוי, 1 פעיל)', min: 0, max: 1, step: 1, def: 1, help: 'בזמן שהפס בדרך, שתי נורות עמומות ב-LED 0 ו-1 מסמנות את היעד.' },
  { group: G_SEG, key: 'targetLevel', label: 'בהירות נורות היעד', min: 0, max: 1, step: 0.01, def: 0.18 },
];

/** The punch's class from its raw power with this tab's thresholds: { strong, festive 0..1 }. */
export function classOf(p, power) {
  if (p.strongOn <= 0) return { strong: false, festive: 0 };
  if (power >= p.strongFrom) return { strong: true, festive: 1 };
  if (power <= p.festiveFrom || p.festiveFrom >= p.strongFrom) return { strong: false, festive: 0 };
  return { strong: false, festive: (power - p.festiveFrom) / (p.strongFrom - p.festiveFrom) };
}
const hash01 = (a, b) => {   // fight_fx.rs hash01 (u32 wrapping)
  let h = (Math.imul(a, 0x9E3779B1) ^ (Math.imul(b, 0x85EBCA6B) + 0x27D4EB2F)) >>> 0;
  h ^= h >>> 15; h = Math.imul(h, 0x2C1B3C6D) >>> 0; h ^= h >>> 12;
  return (h & 0xFFFF) / 65535;
};
const festiveSparks = (p, f) => {   // fight_fx.rs festive_sparks: (count, spread, brightness) or null
  const f0 = (p.sparkFrom - p.festiveFrom) / Math.max(1e-6, p.strongFrom - p.festiveFrom);
  if (f < f0) return null;
  if (f >= 1) return { count: p.sparkCount, spread: p.sparkSpread, b: 1 };
  const s = (f - f0) / (1 - f0);
  return { count: Math.min(p.sparkCount, Math.round(p.sparkMin + (p.sparkCount - p.sparkMin) * s ** 1.5)), spread: p.sparkSpread * (0.4 + 0.6 * s), b: 0.6 + 0.4 * s };
};

/** Lit height (LEDs, float) of the current rise at t, keeping the interrupted-rise state in `s`. */
export function head(t, inp) {
  const p = inp.p, s = inp.state, n = inp.n;
  const seen = s.seen ?? -1, stagger = bagDistance(inp.col ?? 0, inp.cols ?? 1) * 0.08; // fight_fx.rs: a column's punch starts bag_distance x 80 ms late, inner columns first
  for (const pu of inp.punches) {
    if (pu.id <= seen) continue;
    s.seen = pu.id;
    const power = pu.power ?? pu.intensity;
    if (p.riseOn <= 0 || power < p.fromPower || power > p.toPower) { s.rise = null; s.seg = null; s.spark = null; continue; }
    const k = clamp(pu.intensity / Math.max(1, p.peakPower), 0, 1), tp = pu.t + stagger, cl = classOf(p, power);
    const lit = s.rise && tp >= s.rise.t0 ? riseHead(s.rise, tp, p) : 0;
    const t0 = tp + p.flashMs / 1000, hmax = Math.max(Math.min(1, riseHeight(k) * p.height) * (n - 1), lit);
    s.seg = p.segment > 0 && power >= p.segFrom && power <= p.segTo ? { t0: tp, fall: p.fall, k } : null;
    s.rise = { t0, k, h0: lit, hmax, strong: cl.strong, festive: cl.festive, up: p.upSec || 0, down: p.downSec || 0 };   // up / down: the ring's own rise / fall seconds (0 = the column's)
    s.spark = null;   // a new punch drops the sparks that had not started (fight_fx.rs)
    if (p.sparkOn > 0) {
      const d = cl.strong ? { count: p.sparkCount, spread: p.sparkSpread, b: 1 } : festiveSparks(p, cl.festive);
      if (d) s.spark = { t0: t0 + riseUpSec(k) / p.speed, hmax, k, seed: Math.floor(Math.fround(Math.fround(tp + Math.fround(p.flashMs / 1000)) * 1000)) >>> 0, gain: p.sparkGain * d.b, count: d.count, spread: d.spread, strong: cl.strong, festive: cl.festive };
    }
  }
  if (!s.rise || t < s.rise.t0) return 0;
  return riseHead(s.rise, t, p);
}

/** Seconds up and down of a rise (the column's: riseUpSec / speed, both ways; the ring may set its own) and where `t` falls in it. */
export function riseTimes(r, t, p) {
  const tu = r.up > 0 ? r.up : riseUpSec(r.k) / p.speed, td = r.down > 0 ? r.down : tu, a = t - r.t0 + (r.h0 > 0 || p.look >= 1 ? 0 : p.startAt * tu);
  return { tu, td, a, up: a < tu, end: a >= tu + td };
}
function riseHead(r, t, p) {
  const { tu, td, a } = riseTimes(r, t, p);
  if (a < tu) { const u = Math.max(0, a / tu); return r.h0 + (r.hmax - r.h0) * (1 - (1 - u) * (1 - u)); }
  const v = Math.min(1, (a - tu) / td);
  return r.hmax * (1 - v * v * (3 - 2 * v));
}

const colours = (inp) => {
  const p = inp.p, own = { base: p.baseOwn >= 1 ? hexRgb(p.baseColor) : riseColour(inp.scene), strong: p.strongColor === STRONG_HEX ? EXACT_STRONG : hexRgb(p.strongColor) };
  return own;   // always the scene's own colours (Yarden 6.12: no theme that changes with the activity)
};

export function render(t, inp, out) {
  const p = inp.p, s = inp.state, h = head(t, inp), r = s.rise;
  const seg = new Float32Array(out.length);
  if (p.segment > 0) segment(t, inp, seg);
  if (p.look >= 1) for (let i = 0; i < out.length; i++) out[i] += seg[i];   // the game adds it to the column
  else for (let i = 0; i < out.length; i++) if (seg[i] > 0) out[i] = seg[i];   // the lab's solid run draws the column over it
  if (r && s.rise && p.riseOn > 0 && p.colOn > 0) column(t, inp, out, h);
  if (s.spark) sparks(t, inp, out);
}

function column(t, inp, out, h) {
  const p = inp.p, r = inp.state.rise, n = inp.n, pal = colours(inp);
  const base = r.strong ? pal.strong : mix3(pal.base, pal.strong, clamp(r.festive, 0, 1) ** p.festiveExp);
  if (p.look >= 1) {   // fight_fx.rs: one solid column from LED 0 to the head, brighter toward its top, a soft head, faded in over RISE_IN, an afterglow of 0.7 s
    const tu = riseUpSec(r.k) / p.speed, a = t - r.t0; if (a < 0) return;
    const fade = a > 2 * tu ? clamp(1 - (a - 2 * tu) / 0.7, 0, 1) : r.h0 > 0 ? 1 : Math.min(1, a / RISE_IN);
    if (a > 2 * tu + 0.7) return;
    for (let i = 0; i < n; i++) {
      const d = i - h; if (d >= COL_EDGE) continue;
      const body = COL_BODY + (1 - COL_BODY) * Math.min(1, i / Math.max(1, r.hmax)), edge = d <= 0 ? 1 : 1 - d / COL_EDGE, w = body * edge * (0.7 + 0.3 * r.k) * fade;
      put(out, i, base, w, true);
    }
    return;
  }
  if (h <= 0) return;
  const k = p.level * (1 - p.byPower + p.byPower * r.k);
  let c = base.map((v) => v * k);
  if (p.snap >= 1) c = inp.pipe.snap(c);
  const top = Math.min(n - 1, Math.round(h));
  for (let i = 0; i <= top; i++) put(out, i, c);
}

/** The sparks at the top of a strong / festive rise (fight_fx.rs dissolve): `count` of them, each born up to sparkBorn late, living sparkLife s, spread over `spread` of the strip, drifting up. */
function sparks(t, inp, out) {
  const p = inp.p, d = inp.state.spark, n = inp.n, at = t - d.t0;
  if (at > 0.55) { inp.state.spark = null; return; }
  if (at <= 0 || d.gain <= 0) return;
  const pal = colours(inp), col = d.strong ? pal.strong : mix3(pal.base, pal.strong, clamp(d.festive, 0, 1) ** p.festiveExp);
  for (let j = 0; j < Math.min(d.count, 16); j++) {
    const born = hash01(d.seed, j) * p.sparkBorn;
    if (at < born) continue;
    const life = clamp(1 - (at - born) / p.sparkLife, 0, 1), pos = d.hmax + (hash01(j, (d.seed ^ 7) >>> 0) - 0.5) * d.spread * n + (at - born) * p.sparkDrift * n, i = Math.round(pos);
    if (i >= 0 && i < n) for (let c = 0; c < 3; c++) out[i * 3 + c] += (0.6 * col[c] + 0.4) * life * d.gain * (0.5 + 0.5 * d.k);
  }
}

/** The timing segment falling from the top to LED 0, reaching it `fall` s after the hit (fight_fx.rs timing); look 0 draws one solid run (the lab's). */
function segment(t, inp, out) {
  const p = inp.p, sg = inp.state.seg, n = inp.n;
  if (!sg) return;
  const sc = p.segColor === SEG_HEX ? EXACT_SEG : hexRgb(p.segColor);
  const vis = sg.t0 + Math.min(0.13 + 2 * riseUpSec(sg.k) / p.speed + 0.03, 0.6 * sg.fall);
  if (p.look >= 1) {
    const span = Math.max(0.1, sg.t0 + Math.max(0.05, sg.fall) - vis), q = (t - vis) / span;
    if (q > 1.3) { inp.state.seg = null; return; }
    if (q < 0) return;
    const len = p.segLen, headF = q * (n - 1), fadeOut = clamp((1.3 - q) / 0.3, 0, 1);
    for (let along = 0; along < n; along++) {
      const d = headF - along; if (d < -0.5 || d > len) continue;
      const w = (1 - Math.max(0, d) / len) ** 2 * fadeOut * (p.segLevel); const i = Math.round(n - 1 - along);
      if (i >= 0 && i < n) for (let c = 0; c < 3; c++) out[i * 3 + c] += sc[c] * w;
    }
    if (p.targetOn > 0) for (let e = 0; e < 2; e++) for (let c = 0; c < 3; c++) out[e * 3 + c] += sc[c] * p.targetLevel;
    return;
  }
  const span = Math.max(0.1, sg.t0 + Math.max(0.05, sg.fall) - vis), q = (t - vis) / span;
  if (q < 0 || q > 1) { inp.state.segPrev = null; return; }
  const headLed = Math.round((1 - q) * (n - 1));
  let c = sc.map((v) => v * p.segLevel);
  if (p.snap >= 1) c = inp.pipe.snap(c);
  // at 30 fps the segment moves ~12 LEDs a frame: the run also covers the LEDs it swept since the last frame, so consecutive
  // frames overlap on the strip and it reads as one moving line, not dashes
  const prev = inp.state.segPrev != null && inp.state.segPrev > headLed ? inp.state.segPrev : headLed;
  inp.state.segPrev = headLed;
  const len = Math.max(p.segLen, prev - headLed + 1);
  for (let i = headLed; i < Math.min(n, headLed + len); i++) put(out, i, c);
  if (p.targetOn > 0) { const tc = sc.map((v) => v * p.targetLevel); for (let e = 0; e < 2; e++) put(out, e, tc); }
}
