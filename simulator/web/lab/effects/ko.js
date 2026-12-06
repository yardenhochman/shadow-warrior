// K.O.: the explosion (brain-rs fight_fx.rs "the explosion") that plays when the FIGHT bar fills, the shadow's knock-out, and when a
// fight starts (light.fightstart, no punch before it). It is the game's one K.O. look: the preset victory finale is off by default.
// In the game the knock-out punch plays its flash and rise first and the explosion starts at the TOP of that rise (fight_fx.rs: last_peak =
// hit + flash + climb of power k); here that punch is drawn by flash.js / rise.js under it (withPunch). The explosion = a white flash
// (0.12 s), a shockwave ring from the bag height out to both ends, and an orange afterglow; every number of fight_fx.rs is a param.
// Checked frame by frame against the game's wasm build by test/ko_check.mjs.
import { clamp, bagDistance, riseUpSec } from '../fxlib.js';
const hexRgb = (h) => [1, 3, 5].map((i) => parseInt(String(h).slice(i, i + 2), 16) / 255 || 0);
const G_PUNCH = 'המכה שלפני הפיצוץ', G_BOOM = 'הפיצוץ', G_WHITE = 'הבזק לבן', G_RING = 'גל הלם', G_GLOW = 'זוהר כתום';
const AGE = { t: -1 };   // seconds since the explosion began (the timing tab's cursor)
const SEC0 = 1.1;

export const meta = { title: 'פיצוץ K.O.: מילוי הבר', strips: 5, fold: 'max', seqSec: 2.5,
  note: 'כל פעם שהבר של ה-FIGHT מתמלא (נוק-אאוט לצל), ובתחילת FIGHT, מנגן פיצוץ: הבזק לבן, גל הלם שיוצא מגובה השק לשני הקצוות וזוהר כתום שדועך. המכה שמילאה את הבר מנגנת קודם את ההבזק והעלייה שלה, והפיצוץ מתחיל בשיא העלייה.',
  buttons: '"מכה" נותנת את המכה שממלאת את הבר, בעוצמה שבסליידר (בצד A המשחק האמיתי מנגן את זה). הסליידר "זמן מאז המכה" עובר על הרצף פריים אחרי פריים; ↺ מהתחלה חוזר לרגע המכה.',
  axis: { max: 1.5, ticks: [0, 0.25, 0.5, 0.75, 1, 1.25, 1.5], fmt: (v) => String(Math.round(v * 100) / 100), label: 'שניות מתחילת הפיצוץ', at: () => AGE.t, pointText: 'בסוף' },
  timeline: [
    { label: 'הבזק לבן', from: 'whiteFrom', to: 'flashEnd', on: 'whiteOn', color: '#ffffff' },
    { label: 'גל הלם', from: 'ringFrom', to: 'ringTo', on: 'ringOn', color: '#ffd9a0' },
    { label: 'זוהר כתום', from: 'glowFrom', to: 'glowTo', on: 'glowOn', color: '#ff8c26' },
    { label: 'הפיצוץ כולו', to: 'sec', color: '#888888' },
  ] };
export const params = [
  { group: G_PUNCH, key: 'withPunch', label: 'המכה עצמה לפני הפיצוץ (0 בלי, 1 עם)', min: 0, max: 1, step: 1, def: 1, names: ['בלי', 'עם'],
    help: 'דולק = לפני הפיצוץ מתנגנים ההבזק והעלייה של המכה (כמו במשחק, מהלשוניות "הבזק והדהוד" ו"עמוד עלייה"). כבוי = רק הפיצוץ עצמו.' },
  { group: G_BOOM, key: 'gain', label: 'חוזק הפיצוץ (strength / light.barfull)', min: 0, max: 2, step: 0.05, def: 1,
    help: 'מכפיל את כל האור של הפיצוץ (לבן וזוהר). 0 = כבוי. 1 = כמו במשחק; המשחק מגביל ל-2 (Controls: חוזק "בר מלא").' },
  { group: G_BOOM, key: 'sec', label: 'אורך הפיצוץ בשניות (burst_sec)', min: 0.3, max: 4, step: 0.05, def: SEC0,
    help: 'כמה זמן נמשך הפיצוץ מרגע שהתחיל, עד שהוא נעלם. הטבעת נחלשת לאורך כל הזמן הזה. במשחק: 1.1.' },
  { group: G_BOOM, key: 'bag', label: 'גובה השק, מקור הגל (bag_height)', min: 0, max: 1, step: 0.01, def: 0.45,
    help: 'מאיזה גובה על הפס יוצא גל ההלם: 0 = הרצפה, 1 = הראש. 0.45 = גובה השק האמיתי.' },
  { group: G_BOOM, key: 'waitRise', label: 'מחכה לשיא העלייה (0 לא, 1 כן)', min: 0, max: 1, step: 1, def: 1, names: ['מיד', 'לשיא העלייה'],
    help: 'במשחק הפיצוץ של מכה שמילאה את הבר מתחיל כשהעלייה שלה מגיעה לשיא: הבזק 0.13 ש׳ + זמן העלייה לפי העוצמה (0.30 עד 0.16). כבוי = מתחיל ברגע המכה.' },
  { group: G_BOOM, key: 'delay', label: 'השהיה נוספת בשניות', min: 0, max: 1, step: 0.01, def: 0,
    help: 'עוד זמן אחרי שיא העלייה (או אחרי המכה) עד תחילת הפיצוץ. במשחק: 0.' },
  { group: G_WHITE, key: 'whiteOn', label: 'פעיל (0 כבוי, 1 פעיל)', min: 0, max: 1, step: 1, def: 1 },
  { group: G_WHITE, key: 'whiteColor', type: 'color', label: 'צבע ההבזק והטבעת', def: '#fff2d9',
    help: 'במשחק לבן חם: אדום מלא, ירוק 95%, כחול 85%. אפשר גם שחור.' },
  { group: G_WHITE, key: 'whiteFrom', label: 'מתחיל ב- (שניות)', min: 0, max: 1, step: 0.01, def: 0, help: 'במשחק ההבזק הלבן הוא הרגע הראשון של הפיצוץ.' },
  { group: G_WHITE, key: 'flashEnd', label: 'נעלם ב- (שניות; 0.12 במשחק)', min: 0.02, max: 1, step: 0.01, def: 0.12,
    help: 'ההבזק הלבן דועך ליניארית מהרגע שהפיצוץ מתחיל ועד כאן. מעבר לזה נשאר רק הגל והזוהר.' },
  { group: G_WHITE, key: 'whiteCap', label: 'תקרת הלבן (WHITE_CAP)', min: 1, max: 2, step: 0.05, def: 1.4,
    help: 'הלבן (הבזק + גל) לא עולה על זה לפני החוזק. קבוע בקוד: 1.4.' },
  { group: G_RING, key: 'ringOn', label: 'פעיל (0 כבוי, 1 פעיל)', min: 0, max: 1, step: 1, def: 1 },
  { group: G_RING, key: 'ringFrom', label: 'מתחיל ב- (שניות)', min: 0, max: 2, step: 0.01, def: 0 },
  { group: G_RING, key: 'ringTo', label: 'נפסק ב- (שניות; 1.1 = עד סוף הפיצוץ)', min: 0.05, max: 4, step: 0.01, def: SEC0,
    help: 'הטבעת נעלמת בשנייה הזאת גם אם הפיצוץ נמשך.' },
  { group: G_RING, key: 'speed', label: 'מהירות הגל (speed, אורכי-פס בשנייה)', min: 0.5, max: 6, step: 0.1, def: 2.4,
    help: 'כמה אורכי-פס בשנייה הטבעת רצה מהשק אל שני הקצוות. במשחק: 2.4.' },
  { group: G_RING, key: 'ringAmp', label: 'בהירות הטבעת (0.9 במשחק)', min: 0, max: 2, step: 0.05, def: 0.9 },
  { group: G_RING, key: 'ringWidthFrac', label: 'רוחב הטבעת: חלק מהפס (0.12 במשחק)', min: 0, max: 0.5, step: 0.01, def: 0.12,
    help: 'חצי-רוחב הטבעת = החלק הזה מאורך הפס ועוד הנורות שלמטה.' },
  { group: G_RING, key: 'ringWidthLeds', label: 'רוחב הטבעת: נורות נוספות (3 במשחק)', min: 0, max: 20, step: 0.5, def: 3 },
  { group: G_RING, key: 'ringFade', label: 'הטבעת נחלשת לאורך הפיצוץ (0 לא, 1 כן)', min: 0, max: 1, step: 1, def: 1, names: ['לא', 'כן'],
    help: 'במשחק הטבעת נחלשת ליניארית עד סוף הפיצוץ (burst_sec).' },
  { group: G_GLOW, key: 'glowOn', label: 'פעיל (0 כבוי, 1 פעיל)', min: 0, max: 1, step: 1, def: 1 },
  { group: G_GLOW, key: 'glowColor', type: 'color', label: 'צבע הזוהר', def: '#ff8c26', help: 'במשחק כתום: אדום מלא, ירוק 55%, כחול 15%. אפשר גם שחור.' },
  { group: G_GLOW, key: 'glowFrom', label: 'מתחיל ב- (שניות)', min: 0, max: 2, step: 0.01, def: 0 },
  { group: G_GLOW, key: 'glowTo', label: 'נפסק ב- (שניות; 1.1 = עד סוף הפיצוץ)', min: 0.05, max: 4, step: 0.01, def: SEC0 },
  { group: G_GLOW, key: 'glowAmp', label: 'בהירות הזוהר (0.55 במשחק)', min: 0, max: 2, step: 0.05, def: 0.55,
    help: 'הזוהר מתחיל בבהירות הזאת ודועך לפי הקבוע שלמטה.' },
  { group: G_GLOW, key: 'glowTau', label: 'קבוע הדעיכה בשניות (0.4 במשחק)', min: 0.05, max: 2, step: 0.05, def: 0.4,
    help: 'הזוהר יורד ל-37% אחרי זמן כזה, ל-14% אחרי פעמיים.' },
];

/** The punch that filled the bar, drawn the way the other tabs draw it (flash takes the frame over, then the rise). */
function punchLook(t, inp, out) {
  const fc = inp.sub('flash', t, out, { probe: true });
  if (fc) { for (let i = 0; i < inp.n; i++) { out[i * 3] = fc[0]; out[i * 3 + 1] = fc[1]; out[i * 3 + 2] = fc[2]; } inp.sub('rise', t, null); return; }
  inp.sub('rise', t, out);
}

/** Seconds from the punch to the explosion's start (fight_fx.rs last_peak - hit: the flash, then the rise's climb of power k). */
export function startAfter(p, inp, k) {
  const flash = clamp((inp.cfg?.punch_flash_ms ?? 130) / 1000, 0.02, 0.3);
  return (p.waitRise >= 1 ? flash + riseUpSec(k) : 0) + p.delay;
}

/** One column's explosion, added into `out` (fight_fx.rs, the explosion). `a` = seconds since it began. */
export function explosion(p, n, a, out) {
  if (a < 0 || a > p.sec || p.gain <= 0) return;
  const bag = p.bag * (n - 1), k = p.gain, W = p.whiteColor === '#fff2d9' ? [1, 0.95, 0.85] : hexRgb(p.whiteColor), G = p.glowColor === '#ff8c26' ? [1, 0.55, 0.15] : hexRgb(p.glowColor); // the defaults are the game's exact floats
  const flash = p.whiteOn > 0 && a >= p.whiteFrom ? clamp(1 - (a - p.whiteFrom) / Math.max(1e-3, p.flashEnd - p.whiteFrom), 0, 1) : 0;
  const glow = p.glowOn > 0 && a >= p.glowFrom && (p.glowTo >= SEC0 || a <= p.glowTo) ? Math.exp(-a / p.glowTau) * p.glowAmp : 0;
  const ringOn = p.ringOn > 0 && a >= p.ringFrom && (p.ringTo >= SEC0 || a <= p.ringTo), front = a * p.speed * n, width = p.ringWidthFrac * n + p.ringWidthLeds;
  const fade = p.ringFade >= 1 ? clamp(1 - a / p.sec, 0, 1) : 1;
  for (let i = 0; i < n; i++) {
    const ring = ringOn ? clamp(1 - Math.abs(Math.abs(i - bag) - front) / Math.max(1e-3, width), 0, 1) * fade : 0;
    const white = Math.min(p.whiteCap, flash + ring * p.ringAmp);
    for (let c = 0; c < 3; c++) out[i * 3 + c] += (white * W[c] + glow * G[c]) * k;
  }
}

export function render(t, inp, out) {
  const p = inp.p, n = inp.n, last = inp.punches[inp.punches.length - 1];
  if (!last) { AGE.t = -1; return; }
  const k = clamp(last.intensity / 100, 0, 1), stagger = bagDistance(inp.col ?? 0, inp.cols ?? 1) * 0.08; // an outer column's explosion starts up to 80 ms later
  const a = t - last.t - startAfter(p, inp, k) - stagger;
  if (inp.col === 0 || inp.col == null) AGE.t = a;
  if (p.withPunch >= 1) punchLook(t, inp, out);
  explosion(p, n, a, out);
}
