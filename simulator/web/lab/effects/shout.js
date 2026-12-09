// SHOUT (WARMING): Yarden's "charging tank" (6.12), lab iteration 2.
// Base = a port of shout_tank.rs (branch shoutfill-rust): a solid fill in the scene colour from LED 0 to ceil(fill*n),
// whitening a little as it rises, with a brighter head; at a full bar an end sequence (blackouts, fireball, mushroom, fireworks).
// Iteration 2 (Yarden in the lab): no colour cycling at the end; less colour (lower whitening);
// the flicker starts around 1/3, slow, and speeds up and deepens especially in the last fifth;
// Iteration 3 (6.12): sparks and rising bolts are separate layers, each with its own range (start, peak, end) and colour;
// a colour-cycle layer (whole fill, a rising wave, or jumps) with its own colours, range and accelerating rate.
import { SCENES, clamp, smooth, mix3 } from '../fxlib.js';
const hexRgb = (h) => [1, 3, 5].map((i) => parseInt(String(h).slice(i, i + 2), 16) / 255 || 0);

export const meta = { title: 'SHOUT מיכל טעינה', strips: 5,
  timeline: [
    { label: 'הלבנה', from: 'whitenFrom', to: 'whitenTo', on: 'whiten', color: '#e8e0b0' },
    { label: 'לבן מלא', from: 'fullWhiteAt', on: 'fullWhite', color: '#ffffff' },
    { label: 'הבהוב', from: 'flickerAt', peak: 'rampAt', to: 'flickerEnd', on: 'flickStyle', color: '#ff8a3d' },
    { label: 'ניצוצות', from: 'sparkAt', peak: 'sparkPeakAt', to: 'sparkEnd', on: 'sparkOn', color: '#9cc4ff' },
    { label: 'ברק עולה', from: 'boltAt', peak: 'boltPeakAt', to: 'boltEnd', on: 'boltOn', color: '#5b8cff' },
    { label: 'מעבר צבעים', from: 'cycAt', to: 'cycEnd', on: 'cycMode', color: '#d86bff' },
    { label: 'הקצה הלבן עף', from: 'capAt', to: 'capEnd', on: 'capOn', color: '#ffffff' },
    { label: 'פיצוץ', point: true, on: 'blast', color: '#ffffff' },
  ],
  note: 'לכל אפקט טאב משלו עם טווח משלו: מתחיל ב-, שיא ב-, נפסק ב-.' };
const G_CAP = 'הקצה הלבן עף (עוצמת הצעקה)';
export const params = [
  { group: 'צבע', key: 'useScene', label: 'צבע הסצנה (1) או צבע משלי (0)', min: 0, max: 1, step: 1, def: 0 },
  { group: 'צבע', key: 'fillColor', type: 'color', label: 'צבע המילוי', def: '#ffd500' },
  { group: 'הלבנה', key: 'whiten', label: 'כמה הלבנה בסוף הטווח', min: 0, max: 1, step: 0.01, def: 0.42 },
  { group: 'הלבנה', key: 'whitenFrom', label: 'מתחיל ב-', min: 0, max: 1, step: 0.01, def: 0 },
  { group: 'הלבנה', key: 'whitenTo', label: 'מגיע לסוף ב-', min: 0, max: 1, step: 0.01, def: 1 },
  { group: 'הלבנה', key: 'whitenCurve', label: 'עקומה (1 שווה, גבוה = בעיקר בסוף)', min: 0.3, max: 4, step: 0.1, def: 1.5 },
  { group: 'הלבנה', key: 'fullWhite', label: 'בר מלא = לבן לגמרי (0 לא, 1 כן)', min: 0, max: 1, step: 1, def: 1 },
  { group: 'הלבנה', key: 'fullWhiteAt', label: 'לבן לגמרי מ-', min: 0.5, max: 1, step: 0.005, def: 0.995 },
  { group: 'מילוי', key: 'lo', label: 'בהירות הקו בהתחלה', min: 0.2, max: 1, step: 0.01, def: 1 },
  { group: 'מילוי', key: 'hi', label: 'בהירות הקו בבר מלא', min: 0.2, max: 1, step: 0.01, def: 1 },
  { group: 'מילוי', key: 'headWhite', label: 'לובן הראש', min: 0, max: 1, step: 0.05, def: 1 },
  { group: 'הבהוב', key: 'flickStyle', label: 'סגנון (0 כבוי, 1 כל הקו, 2 רק הנורה העליונה, 3 ריצוד)', min: 0, max: 3, step: 1, def: 2 },
  { group: 'הבהוב', key: 'flickerAt', label: 'מתחיל ב-', min: 0, max: 1, step: 0.01, def: 0.7 },
  { group: 'הבהוב', key: 'rampAt', label: 'מאיץ מ-', min: 0, max: 1, step: 0.01, def: 0.85 },
  { group: 'הבהוב', key: 'flickerEnd', label: 'נפסק ב- (1 = עד הסוף)', min: 0, max: 1, step: 0.01, def: 1 },
  { group: 'הבהוב', key: 'hzSlow', label: 'מהירות בהתחלה (פעמים בשנייה)', min: 0.5, max: 6, step: 0.25, def: 1 },
  { group: 'הבהוב', key: 'hzMid', label: 'מהירות כשמתחיל להאיץ', min: 1, max: 10, step: 0.5, def: 8 },
  { group: 'הבהוב', key: 'hzFast', label: 'מהירות בבר מלא', min: 4, max: 25, step: 0.5, def: 14 },
  { group: 'הבהוב', key: 'depthSlow', label: 'עומק בהתחלה', min: 0, max: 1, step: 0.05, def: 1 },
  { group: 'הבהוב', key: 'flickOffMs', label: 'כמה זמן כבוי בכל הבהוב (מילישניות, 0 = שליש מכל מחזור)', min: 0, max: 400, step: 10, def: 0 },
  { group: 'הבהוב', key: 'flickTo', label: 'למה הוא מתחלף (0 כיבוי, 1 צבע אחד, 2 סבב צבעים לפי הסדר, 3 צבע אקראי מהסבב)', min: 0, max: 3, step: 1, def: 0 },
  { group: 'הבהוב', key: 'flickOver', label: 'מעלים גם את הניצוצות והברקים (0 לא, רק המילוי; 1 כן, כל הפס)', min: 0, max: 1, step: 1, def: 0 },
  { group: 'הבהוב', key: 'flickColor', type: 'color', label: 'צבע ההבהוב (בחירה מעבירה את "למה מתחלף" ל-1)', def: '#ff00c8', onPick: () => ({ flickTo: 1 }) },
  { group: 'הבהוב', key: 'flickCols', label: 'צבעי הסבב (0 = צבעי טאב "מעבר צבעים", 1 = שלושה משלו)', min: 0, max: 1, step: 1, def: 0 },
  { group: 'הבהוב', key: 'flickC1', type: 'color', onPick: (p) => ({ flickCols: 1, flickTo: p.flickTo >= 2 ? p.flickTo : 2 }), label: 'סבב: צבע 1', def: '#ffffff' },
  { group: 'הבהוב', key: 'flickC2', type: 'color', onPick: (p) => ({ flickCols: 1, flickTo: p.flickTo >= 2 ? p.flickTo : 2 }), label: 'סבב: צבע 2', def: '#bfd9ff' },
  { group: 'הבהוב', key: 'flickC3', type: 'color', onPick: (p) => ({ flickCols: 1, flickTo: p.flickTo >= 2 ? p.flickTo : 2 }), label: 'סבב: צבע 3', def: '#000000' },
  { group: 'הבהוב', key: 'depthFast', label: 'עומק בבר מלא', min: 0, max: 1, step: 0.05, def: 0.7 },
  { group: 'ניצוצות', key: 'sparkOn', label: 'פעיל (0 כבוי, 1 נקודות, 2 קשתות)', min: 0, max: 2, step: 1, def: 1 },
  { group: 'ניצוצות', key: 'sparkSync', label: 'בין עמודי המתקן (1 זהה בכולם, 0 כל עמוד אקראי בנפרד)', min: 0, max: 1, step: 1, def: 0 },
  { group: 'ניצוצות', key: 'sparkColor', type: 'color', label: 'צבע הניצוצות', def: '#bfd9ff' },
  { group: 'ניצוצות', key: 'sparkAt', label: 'מתחיל ב-', min: 0, max: 1, step: 0.01, def: 0.1 },
  { group: 'ניצוצות', key: 'sparkPeakAt', label: 'מגיע לשיא ב-', min: 0, max: 1, step: 0.01, def: 0.65 },
  { group: 'ניצוצות', key: 'sparkEnd', label: 'נפסק ב- (1 = עד הסוף)', min: 0, max: 1, step: 0.01, def: 0.65 },
  { group: 'ניצוצות', key: 'sparkCurve', label: 'עקומה (1 שווה, גבוה = מתגבר בעיקר בסוף)', min: 0.3, max: 4, step: 0.1, def: 1.5 },
  { group: 'ניצוצות', key: 'sparkRateMin', label: 'כמה בשנייה בהתחלה', min: 0, max: 60, step: 0.5, def: 4 },
  { group: 'ניצוצות', key: 'sparkRate', label: 'כמה בשנייה בשיא', min: 0.5, max: 60, step: 0.5, def: 30 },
  { group: 'ניצוצות', key: 'sparkLife', label: 'משך כל ניצוץ (שניות)', min: 0.05, max: 1.5, step: 0.05, def: 0.35 },
  { group: 'ניצוצות', key: 'sparkCrackle', label: 'ריצוד בתוך הקשת (פעמים בשנייה, 0 יציב)', min: 0, max: 20, step: 1, def: 0 },
  { group: 'ברק עולה', key: 'boltSync', label: 'בין עמודי המתקן (1 אותו ברק בכולם, 0 כל עמוד בנפרד)', min: 0, max: 1, step: 1, def: 0 },
  { group: 'ברק עולה', key: 'boltOn', label: 'פעיל (0 כבוי, 1 פעיל)', min: 0, max: 1, step: 1, def: 1 },
  { group: 'ברק עולה', key: 'boltColor', type: 'color', label: 'צבע הברק', def: '#bfd9ff' },
  { group: 'ברק עולה', key: 'boltAt', label: 'מתחיל ב-', min: 0, max: 1, step: 0.01, def: 0.65 },
  { group: 'ברק עולה', key: 'boltPeakAt', label: 'מגיע לשיא ב-', min: 0, max: 1, step: 0.01, def: 0.85 },
  { group: 'ברק עולה', key: 'boltEnd', label: 'נפסק ב- (1 = עד הסוף)', min: 0, max: 1, step: 0.01, def: 0.95 },
  { group: 'ברק עולה', key: 'boltCurve', label: 'עקומה (1 שווה, גבוה = מתגבר בעיקר בסוף)', min: 0.3, max: 4, step: 0.1, def: 2 },
  { group: 'ברק עולה', key: 'boltRateMin', label: 'כמה ברקים בשנייה בהתחלה', min: 0, max: 10, step: 0.1, def: 2 },
  { group: 'ברק עולה', key: 'boltRate', label: 'כמה ברקים בשנייה בשיא', min: 0.2, max: 10, step: 0.1, def: 10 },
  { group: 'ברק עולה', key: 'boltRandom', label: 'אקראיות בקצב (0 קבוע, 1 אקראי לגמרי)', min: 0, max: 1, step: 0.05, def: 0.7 },
  { group: 'ברק עולה', key: 'boltSpeedVar', label: 'אקראיות במהירות (±)', min: 0, max: 0.8, step: 0.05, def: 0.3 },
  { group: 'ברק עולה', key: 'boltSpeed', label: 'מהירות עלייה (נורות בשנייה)', min: 10, max: 400, step: 5, def: 225 },
  { group: 'ברק עולה', key: 'boltTail', label: 'אורך הזנב (נורות)', min: 2, max: 60, step: 1, def: 19 },
  { group: 'מעבר צבעים', key: 'cycMode', label: 'סגנון (0 כבוי, 1 כל הקו מתחלף בהדרגה, 2 גל צבעים עולה, 3 קפיצה בין צבעים)', min: 0, max: 3, step: 1, def: 1 },
  { group: 'מעבר צבעים', key: 'cycCount', label: 'כמה צבעים (2 או 3)', min: 2, max: 3, step: 1, def: 3 },
  { group: 'מעבר צבעים', key: 'cycC1', type: 'color', label: 'צבע 1', def: '#ffd500' },
  { group: 'מעבר צבעים', key: 'cycC2', type: 'color', label: 'צבע 2', def: '#ff3800' },
  { group: 'מעבר צבעים', key: 'cycC3', type: 'color', label: 'צבע 3', def: '#40ff14' },
  { group: 'מעבר צבעים', key: 'cycAt', label: 'מתחיל ב-', min: 0, max: 1, step: 0.01, def: 0.5 },
  { group: 'מעבר צבעים', key: 'cycEnd', label: 'נפסק ב- (1 = עד הסוף)', min: 0, max: 1, step: 0.01, def: 0.99 },
  { group: 'מעבר צבעים', key: 'cycMix', label: 'כמה חזק (0 רק צבע המילוי, 1 רק צבעי המעבר)', min: 0, max: 1, step: 0.05, def: 1 },
  { group: 'מעבר צבעים', key: 'cycHzMin', label: 'קצב בהתחלה (מחזורים בשנייה)', min: 0.05, max: 3, step: 0.05, def: 0.3 },
  { group: 'מעבר צבעים', key: 'cycHz', label: 'קצב בסוף הטווח (בקפיצה מוגבל ל-3)', min: 0.05, max: 6, step: 0.05, def: 1.75 },
  { group: 'מעבר צבעים', key: 'cycCurve', label: 'עקומת ההאצה (1 שווה, גבוה = מאיץ בעיקר בסוף)', min: 0.3, max: 4, step: 0.1, def: 1.5 },
  { group: 'מעבר צבעים', key: 'cycWave', label: 'אורך הגל (נורות, סגנון 2)', min: 10, max: 180, step: 5, def: 60 },
  { group: 'מעבר צבעים', key: 'cycSlowAt', label: 'מאט מרמה (1 = לא מאט)', min: 0, max: 1, step: 0.01, def: 0.9, help: 'מרמת המילוי הזאת ועד סוף המעבר (נפסק ב-) המעבר לא מאיץ אלא נרגע לקצב איטי: צבע אחד כל "שניות לצבע". הוא מתחיל להאט קצת לפני (CYC_SLOW_BAND, 5% מהפס), בלי קפיצה בצבע. 1 = כבוי: המעבר כמו שהיה. עד הרמה הזאת פחות 5% הכול בדיוק כמו קודם.' },
  { group: 'מעבר צבעים', key: 'cycSlowSec', label: 'שניות לצבע בהאטה', min: 0.1, max: 3, step: 0.05, def: 0.5, help: 'בסוף המילוי (מ"מאט מרמה"): צבע אחד כל כך הרבה שניות (קצב = 1 / (כמה צבעים × זה)). 0.5 = לפחות חצי שנייה לצבע. 9.12.' },
  // The flying white edge (Yarden 6.12, "a hat in the wind"): the EXISTING white head at the top of the fill (same size, colour,
  // flicker) lifts off the bar with the shout's multiplier; no second white line. In the Rust renderer since 6.12 (shout_fx.rs, same keys, shout_cap_parity.mjs); off = the frames are unchanged.
  { group: G_CAP, key: 'capOn', label: 'הקצה הלבן עף (0 כבוי, 1 דולק)', min: 0, max: 1, step: 1, def: 1, names: ['כבוי', 'דולק'],
    help: 'דולק = הקו הלבן הקיים בראש המילוי (אותו קו, אותו גודל וצבע, לפי "לובן הראש" וההבהוב) עף מעל הבר לפי חוזק הצעקה עכשיו: צעקה שקטה = הוא יושב על המילוי בדיוק כמו היום, צעקה חזקה = הוא למעלה, והמילוי נשאר בלי לבן בראשו. לא נוסף קו לבן שני. כבוי = המראה של היום, בלי שינוי.',
    more: 'מה מניע אותו: המכפיל של הצעקה, אותו מספר שהמשחק מכפיל בו את ההתקדמות של הבר (scoring.rs shout_modifier: 1 = צעקה רגילה, עד shout_strong_max_mult = הכי חזקה). הוא נכנס כ-inp.mult; הגובה: בשקט 0, בצעקה רגילה "הרמה בצעקה רגילה", ומשם עד 1 לפי (מכפיל−1) / (מקסימום−1) והעקומה, ואז ההחלקה. כשהוא למעלה, הנורה העליונה של המילוי בצבע המילוי הרגיל.' },
  { group: G_CAP, key: 'capMaxLift', label: 'גובה מקסימלי מעל המילוי (שבר מהפס)', min: 0, max: 0.5, step: 0.01, def: 0.1, when: (p) => p.capOn > 0,
    help: 'כמה גבוה מעל ראש המילוי הקו הלבן עולה בצעקה הכי חזקה. 0.15 = 15% מאורך הפס. בצעקה שקטה הוא על המילוי, ואף פעם לא עובר את סוף הפס.' },
  { group: G_CAP, key: 'capBaseLift', label: 'הרמה בצעקה רגילה (שבר מהגובה המקסימלי)', min: 0, max: 1, step: 0.05, def: 0.35, when: (p) => p.capOn > 0,
    help: 'כמה מהגובה המקסימלי הקו הלבן כבר עולה בזמן שיש צעקה רגילה (מכפיל 1). בצעקה חזקה יותר הוא ממשיך עד הגובה המקסימלי. בשקט (אין צעקה) הוא יושב על המילוי והפס כמו בכבוי. "יש צעקה" = עוצמת הקול שהמעבדה מזינה (inp.level) מעל 0.05, או מכפיל מעל 1. מד הקול במעבדה יורד מהר אחרי הצעקה, אז ההרמה נגמרת כרבע שנייה אחריה; במצב ידני בלי מכפיל מעל 1 אין הרמה. 0 = בצעקה רגילה הוא לא עולה.' },
  { group: G_CAP, key: 'capRiseMs', label: 'זמן עלייה (מילישניות)', min: 0, max: 1000, step: 10, def: 80, when: (p) => p.capOn > 0,
    help: 'כמה זמן לוקח לו לעלות 90% מהדרך כשהצעקה מתחזקת. קצר = קופץ עם הצעקה. 0 = מיד.' },
  { group: G_CAP, key: 'capFallMs', label: 'זמן ירידה (מילישניות)', min: 0, max: 2000, step: 10, def: 350, when: (p) => p.capOn > 0,
    help: 'כמה זמן לוקח לו לרדת 90% מהדרך כשהצעקה נחלשת. ארוך = הוא מרחף ונוחת לאט, כמו כובע ברוח. 0 = מיד.' },
  { group: G_CAP, key: 'capCurve', label: 'עקומה: חוזק צעקה ← גובה (1 ישר, גבוה = עולה רק בצעקות חזקות)', min: 0.3, max: 4, step: 0.1, def: 1, when: (p) => p.capOn > 0,
    help: 'הגובה = (חוזק הצעקה 0..1) בחזקת המספר הזה. 1 = פרופורציונלי. 2 = צעקה בינונית מרימה רק רבע מהגובה.' },
  { group: G_CAP, key: 'capGap', label: 'מה בין המילוי לקו הלבן (0 חשוך, 1 שובל)', min: 0, max: 1, step: 1, def: 0, names: ['חשוך', 'שובל'], when: (p) => p.capOn > 0,
    help: 'חשוך = רווח שחור, הקו הלבן צף לבד. שובל = הנורות שבין המילוי לקו דולקות בצבע המילוי בעמעום.' },
  { group: G_CAP, key: 'capTrailBri', label: 'בהירות השובל', min: 0, max: 1, step: 0.05, def: 0.3, when: (p) => p.capOn > 0 && p.capGap > 0,
    help: 'כמה מבהירות המילוי יש בנורות שבין המילוי לקו הלבן (רק כשהבחירה למעלה היא שובל).' },
  { group: G_CAP, key: 'capSnap', label: 'צמצום לרמות הפס (snap)', min: 0, max: 1, step: 1, def: 1, names: ['כבוי', 'דולק'], when: (p) => p.capOn > 0,
    help: 'דולק = צבע השובל מוזז לרמות האור האמיתיות של הפס, כדי שייראה כצורה מלאה אחרי הדיתרינג. הקו הלבן עצמו לא משתנה. כבוי = הצבע המדויק.' },
  { group: G_CAP, key: 'capAt', label: 'מופיע מ- (מילוי הבר)', min: 0, max: 1, step: 0.01, def: 0, when: (p) => p.capOn > 0,
    help: 'העפת הקו הלבן פועלת רק כשהבר מלא לפחות כל כך. בפיצוץ בסוף הוא תמיד מוסתר.' },
  { group: G_CAP, key: 'capEnd', label: 'נעלם ב- (1 = עד הסוף)', min: 0, max: 1, step: 0.01, def: 1, when: (p) => p.capOn > 0 },
  { group: 'פיצוץ בסוף', key: 'blast', label: 'פעיל (0 כבוי, 1 פעיל)', min: 0, max: 1, step: 1, def: 1 },
  { group: 'פיצוץ בסוף', key: 'blinkN', label: '1. כמה הבהובים לשחור לפני (0 בלי)', min: 0, max: 6, step: 1, def: 2 },
  { group: 'פיצוץ בסוף', key: 'blinkHz', label: '1. קצב ההבהובים (בשנייה, עד 3)', min: 0.5, max: 3, step: 0.1, def: 2.7 },
  { group: 'פיצוץ בסוף', key: 'blinkOffMs', label: '1. כמה זמן שחור בכל הבהוב (מילישניות)', min: 40, max: 300, step: 10, def: 150 },
  { group: 'פיצוץ בסוף', key: 'fireSec', label: '2. כדור אש: משך (שניות)', min: 0, max: 2, step: 0.005, def: 0.37 },
  { group: 'פיצוץ בסוף', key: 'fireC1', type: 'color', label: '2. כדור אש: צבע 1', def: '#ff1e00' },
  { group: 'פיצוץ בסוף', key: 'fireC2', type: 'color', label: '2. כדור אש: צבע 2', def: '#ff8a00' },
  { group: 'פיצוץ בסוף', key: 'mushSec', label: '3. פטריה לבנה: משך (שניות)', min: 0, max: 3, step: 0.025, def: 0.5 },
  { group: 'פיצוץ בסוף', key: 'mushColor', type: 'color', label: '3. פטריה: צבע', def: '#ffffff' },
  { group: 'פיצוץ בסוף', key: 'capLen', label: '3. פטריה: גודל הכיפה (נורות)', min: 5, max: 120, step: 1, def: 45 },
  { group: 'פיצוץ בסוף', key: 'stemBri', label: '3. פטריה: בהירות הגבעול', min: 0, max: 1, step: 0.05, def: 0.45 },
  { group: 'פיצוץ בסוף', key: 'fwSec', label: '4. זיקוקים: משך (שניות)', min: 0, max: 6, step: 0.05, def: 1.25 },
  { group: 'פיצוץ בסוף', key: 'fwBursts', label: '4. זיקוקים: כמה פיצוצים', min: 1, max: 40, step: 1, def: 15 },
  { group: 'פיצוץ בסוף', key: 'fwParts', label: '4. זיקוקים: ניצוצות בכל פיצוץ', min: 2, max: 30, step: 1, def: 10 },
  { group: 'פיצוץ בסוף', key: 'fwSpeed', label: '4. זיקוקים: מהירות פיזור (נורות בשנייה)', min: 10, max: 200, step: 5, def: 70 },
  { group: 'פיצוץ בסוף', key: 'fwGravity', label: '4. זיקוקים: כוח משיכה (נפילה למטה)', min: 0, max: 200, step: 5, def: 70 },
  { group: 'פיצוץ בסוף', key: 'fwC1', type: 'color', label: '4. זיקוקים: צבע 1', def: '#ffd500' },
  { group: 'פיצוץ בסוף', key: 'fwC2', type: 'color', label: '4. זיקוקים: צבע 2', def: '#ffffff' },
  { group: 'פיצוץ בסוף', key: 'fwC3', type: 'color', label: '4. זיקוקים: צבע 3', def: '#ff5a00' },
];

const lerp = (a, b, k) => a + (b - a) * k;

// Flicker rate and depth: slow from flickerAt to rampAt, then accelerating (quadratic) to full.
function flick(p, x) {
  if (x < p.flickerAt || x > p.flickerEnd) return null;
  if (x < p.rampAt) {
    const k = (x - p.flickerAt) / Math.max(1e-3, p.rampAt - p.flickerAt);
    return { hz: lerp(p.hzSlow, p.hzMid, k), depth: lerp(p.depthSlow, (p.depthSlow + p.depthFast) / 2, k) };
  }
  const k = clamp((x - p.rampAt) / Math.max(1e-3, 1 - p.rampAt), 0, 1) ** 2;
  return { hz: lerp(p.hzMid, p.hzFast, k), depth: lerp((p.depthSlow + p.depthFast) / 2, p.depthFast, k) };
}

// Strength 0..1 of an effect with its own range: off outside [from, end], growing from `from` to `peak` along `curve`.
/** The colour cycle's rate near a full bar (brain-rs shout_fx.rs cyc_rate; Yarden 9.12: "toward the end slower, at least half a second per colour"): `hz` eases (smoothstep over CYC_SLOW_BAND below cycSlowAt) to one colour per cycSlowSec and stays there until cycEnd; cycSlowAt >= 1 = off, below the band it is `hz` itself. */
export const CYC_SLOW_BAND = 0.05;
export function cycRate(p, x, hz) {
  if (p.cycSlowAt >= 1) return hz;
  const s = clamp((x - (p.cycSlowAt - CYC_SLOW_BAND)) / CYC_SLOW_BAND, 0, 1);
  if (s <= 0) return hz;
  return lerp(hz, 1 / (Math.max(1, p.cycCount) * Math.max(0.05, p.cycSlowSec)), s * s * (3 - 2 * s));
}
function strength(x, from, peak, end, curve) {
  if (x < from || x > end) return null;
  return clamp((x - from) / Math.max(1e-3, peak - from), 0, 1) ** curve;
}
// Colour at cycle position u (0..1 around the loop of cols); `hard` jumps instead of blending.
function cycColour(cols, u, hard) {
  const m = cols.length, q = (((u % 1) + 1) % 1) * m, i = Math.floor(q) % m;
  if (hard) return cols[i];
  const a = cols[i], b = cols[(i + 1) % m], k = q - Math.floor(q), e = k * k * (3 - 2 * k);
  return [lerp(a[0], b[0], e), lerp(a[1], b[1], e), lerp(a[2], b[2], e)];
}

/** Seconds the end sequence lasts (the lab waits this long before FIGHT would start). */
export function endSec(p) { return p.blast > 0 ? (p.blinkN > 0 ? p.blinkN / Math.min(3, p.blinkHz) : 0) + p.fireSec + p.mushSec + p.fwSec : 0.5; }

export function render(t, inp, out) {
  const p = inp.p, s = inp.state, n = inp.n, dt = Math.max(0, inp.dt);
  const x = clamp(Number.isFinite(inp.energy) ? inp.energy : 0, 0, 1);
  const c = p.useScene ? (SCENES[inp.scene]?.shout ?? SCENES.inferno.shout) : hexRgb(p.fillColor);
  // The end sequence at a full bar: blackouts -> fireball -> white mushroom -> fireworks (Yarden 6.12). Its clock runs
  // on its own, so it plays out even when the bar resets meanwhile.
  const blinkSec = p.blinkN > 0 ? p.blinkN / Math.min(3, p.blinkHz) : 0;
  const blastSec = blinkSec + p.fireSec + p.mushSec + p.fwSec;
  if (s.blastAge != null) { s.blastAge += dt; if (s.blastAge >= blastSec) { s.blastAge = null; s.fw = []; } }
  if (x >= 0.999 && !s.fired) { s.fired = true; s.blastAge = p.blast > 0 ? 0 : null; s.fw = []; s.fwDone = 0; }
  else if (x < 0.9) s.fired = false;

  const wk = clamp((x - p.whitenFrom) / Math.max(1e-3, p.whitenTo - p.whitenFrom), 0, 1) ** p.whitenCurve;
  const allWhite = p.fullWhite && x >= p.fullWhiteAt;
  const w = allWhite ? 1 : p.whiten * wk, v = allWhite ? 1 : lerp(p.lo, p.hi, x), hw = Math.min(1, w + p.headWhite);
  const body = c.map((ch) => v * (ch + (1 - ch) * w)), head = c.map((ch) => ch + (1 - ch) * hw);
  const lit = x > 0 ? clamp(Math.ceil(x * n), 1, n) : 0;
  // The flying white edge (capOn): the smoothed loudness 0..1 of the shout drives how far the existing head LED floats above
  // the fill top (0 = it stays where it is, the frame is identical to cap off). Off during the end sequence.
  const capAct = capStep(p, inp, s, dt, x, lit);
  const lift = capAct ? capLift(p, n, lit, s.capL) : 0;
  const headIdx = lit;

  // Flicker: phase integrates the rising rate, so speeding up never jumps.
  const f = p.flickStyle > 0 ? flick(p, x) : null;
  // Each dip moves the lit LEDs `depth` of the way to the dip colour: black (off), one colour, or the next colour of a
  // rotation (in order or random; the colour-cycle tab's colours or three of its own). The dip lasts flickOffMs.
  let dipBody = 0, dipHead = 0, dipCol = [0, 0, 0];
  if (f) {
    const ph = (s.ph ?? 0) + dt * f.hz;
    if (ph >= 1) s.fi = p.flickTo === 3 ? Math.floor(Math.random() * 3) : (s.fi ?? 0) + 1;   // a new dip: next colour
    s.ph = ph % 1;
    const duty = p.flickOffMs > 0 ? clamp((p.flickOffMs / 1000) * f.hz, 0.05, 0.9) : 0.35;
    const off = s.ph < duty;                     // a short dip each cycle reads as flicker, not breathing
    if (p.flickTo === 1) dipCol = hexRgb(p.flickColor);
    else if (p.flickTo >= 2) {
      const pal = (p.flickCols ? [p.flickC1, p.flickC2, p.flickC3] : [p.cycC1, p.cycC2, p.cycC3].slice(0, p.cycCount)).map(hexRgb);
      dipCol = pal[(s.fi ?? 0) % pal.length];
    }
    if (p.flickStyle === 1) { dipBody = off ? f.depth : 0; dipHead = dipBody; }
    else if (p.flickStyle === 2) dipHead = off ? f.depth : 0;
    // style 3 (shimmer) is per LED below
  } else s.ph = 0;

  // Colour cycle: its own range, the rate grows from cycHzMin to cycHz along cycCurve; the phase integrates the rate.
  const cyc = p.cycMode > 0 ? strength(x, p.cycAt, p.cycEnd, p.cycEnd, p.cycCurve) : null;
  let cycCols = null;
  if (cyc != null) {
    let hz = cycRate(p, x, lerp(p.cycHzMin, p.cycHz, cyc));
    if (p.cycMode === 3) hz = Math.min(hz, 3);   // whole-strip colour jumps: at most 3 a second (photosensitivity)
    s.cph = ((s.cph ?? 0) + dt * hz) % 1;
    cycCols = [p.cycC1, p.cycC2, p.cycC3].slice(0, p.cycCount).map(hexRgb);
  }

  // Sparks: short points/arcs at random places inside the fill, with their own range and rate.
  const SP = p.sparkSync && inp.shared ? (inp.shared.spark ??= {}) : s, ownS = !(p.sparkSync && inp.shared) || (inp.col ?? 0) === 0;
  SP.arcs ??= [];
  const sk = p.sparkOn > 0 && lit > 4 ? strength(x, p.sparkAt, p.sparkPeakAt, p.sparkEnd, p.sparkCurve) : null;
  if (!ownS) { /* another column advances the shared sparks */ }
  else if (sk != null) {
    SP.eAcc = (SP.eAcc ?? 0) + dt * lerp(p.sparkRateMin, p.sparkRate, sk);
    while (SP.eAcc >= 1) {
      SP.eAcc -= Math.random() * 1.2 + 0.4;       // irregular spacing
      const life = p.sparkLife * (0.7 + 0.6 * Math.random());
      const len = p.sparkOn === 2 ? 3 + Math.floor(Math.random() * 6) : 1;
      SP.arcs.push({ at: Math.floor(Math.random() * Math.max(1, lit - len)), len, life, age: 0 });
    }
  } else SP.eAcc = 0;

  // Rising bolts: a bright head that climbs from LED 0 to the top of the fill with a fading tail, own range and rate.
  // Random spacing: the mean gap is 1 / rate; boltRandom blends a fixed gap with an exponential (Poisson) one.
  // boltSync: one bolt list for all the rig's columns (inp.shared), advanced by column 0 only, so every column shows
  // the same bolts at the same moment; sparkSync likewise for the sparks.
  const col0 = (inp.col ?? 0) === 0;
  const B = p.boltSync && inp.shared ? (inp.shared.bolt ??= {}) : s, ownB = !(p.boltSync && inp.shared) || col0;
  B.bolts ??= [];
  const bk = p.boltOn > 0 && lit > 4 ? strength(x, p.boltAt, p.boltPeakAt, p.boltEnd, p.boltCurve) : null;
  if (!ownB) { /* another column advances the shared bolts */ }
  else if (bk != null) {
    const rate = lerp(p.boltRateMin, p.boltRate, bk);
    B.bNext = (B.bNext ?? Math.random() / Math.max(0.05, rate)) - dt;   // a random first gap, so separate columns do not fire together
    if (rate > 0.01 && B.bNext <= 0) {
      const jitter = lerp(1, -Math.log(1 - Math.random() * 0.999), p.boltRandom);
      B.bNext = clamp(jitter, 0.12, 5) / rate;
      const sp = p.boltSpeed * (1 + p.boltSpeedVar * (Math.random() * 2 - 1));
      B.bolts.push({ bolt: true, pos: 0, speed: sp });
    }
  } else B.bNext = undefined;
  const sc = hexRgb(p.sparkColor), bc = hexRgb(p.boltColor);
  if (ownB) { for (const a of B.bolts) a.pos += a.speed * dt; B.bolts = B.bolts.filter((a) => a.pos - p.boltTail < lit); }
  if (ownS) SP.arcs = SP.arcs.filter((a) => (a.age += dt) < a.life);

  const pix = (i, bodyOnly) => {
    const isHead = i + 1 === headIdx && !bodyOnly;
    let col = i + 1 < lit || bodyOnly ? body : i + 1 === lit ? head : null;
    if (col && cycCols && !allWhite) {
      const u = p.cycMode === 2 ? s.cph - i / p.cycWave : s.cph;   // mode 2: the colours travel up the strip
      const cc = cycColour(cycCols, u, p.cycMode === 3), base = c.map((ch, j) => lerp(ch, cc[j], p.cycMix));
      const ww = isHead ? hw : w, vv = isHead ? 1 : v;
      col = base.map((ch) => vv * (ch + (1 - ch) * ww));
    }
    let k = isHead ? dipHead : dipBody;
    if (col && f && p.flickStyle === 3) k = f.depth * (Math.random() < 0.5 ? Math.random() : 0);
    const kIn = p.flickOver ? 0 : k;   // flickOver: the dip is applied after the sparks/bolts, so it hides them too
    let r = col ? lerp(col[0], dipCol[0], kIn) : 0, g = col ? lerp(col[1], dipCol[1], kIn) : 0, b = col ? lerp(col[2], dipCol[2], kIn) : 0;
    if (col) for (const a of [...B.bolts, ...SP.arcs]) {
      if (a.bolt) {
        const d = a.pos - i;                                   // LEDs behind the head (fractional, so it glides)
        if (i < lit && d > -1 && d < p.boltTail) {
          const e = d < 0 ? 1 + d : Math.pow(1 - d / p.boltTail, 1.5);
          r = lerp(r, bc[0], e); g = lerp(g, bc[1], e); b = lerp(b, bc[2], e);
        }
        continue;
      }
      const at = a.at;
      if (i >= at && i < at + a.len && i < lit) {
        const u = a.age / a.life, env = Math.min(1, u / 0.15, (1 - u) / 0.3);          // soft in, slower out
        const on = p.sparkCrackle > 0 ? (Math.floor(a.age * p.sparkCrackle * 2) % 2 === 0 ? 1 : 0.45) : 1;
        const e = env * on;
        r = lerp(r, sc[0], e); g = lerp(g, sc[1], e); b = lerp(b, sc[2], e);
      }
    }
    if (col && p.flickOver && k > 0) { r = lerp(r, dipCol[0], k); g = lerp(g, dipCol[1], k); b = lerp(b, dipCol[2], k); }
    out[i * 3] = r; out[i * 3 + 1] = g; out[i * 3 + 2] = b;
  };
  for (let i = 0; i < n; i++) pix(i, false);
  if (lift > 0) capLiftHead(p, inp, n, lit, lift, body, pix, out);
  if (s.blastAge != null) blastFrame(p, s, n, dt, out, blinkSec);
}

// ---- the flying white edge ("a hat in the wind", Yarden 6.12) ----
// Loudness 0..1 = the game's shout multiplier (inp.mult, scoring.rs shout_modifier: 1 = normal, shout_strong_max_mult = the
// loudest) mapped (mult - 1) / (max - 1). The lift target is 0 in silence, capBaseLift at a normal shout (mult 1) and 1 at the loudest; it follows with its own rise / fall times.
function capLoud(inp) {
  const mx = Math.max(Number.isFinite(inp.cfg?.shout_strong_max_mult) ? inp.cfg.shout_strong_max_mult : 2, 1), m = Number.isNaN(inp.mult) || typeof inp.mult !== 'number' ? 1 : Math.min(inp.mult, mx);
  return mx > 1 ? clamp((m - 1) / (mx - 1), 0, 1) : 0;
}
/** A shout is sounding now: the lab's / game's voice level (inp.level) is up, or the multiplier is above 1 (the game only has one while shouting). */
const capSounding = (inp) => (Number.isFinite(inp.level) && inp.level > 0.05) || (Number.isFinite(inp.mult) && inp.mult > 1);
/** Advance the smoothed lift target 0..1 (an exponential approach, rise / fall = the time to cover 90 % of the way); true when the lift applies this frame. */
function capStep(p, inp, s, dt, x, lit) {
  if (!(p.capOn > 0)) { s.capL = 0; return false; }
  const target = capSounding(inp) ? p.capBaseLift + (1 - p.capBaseLift) * capLoud(inp) ** p.capCurve : 0, cur = s.capL ?? 0, ms = target > cur ? p.capRiseMs : p.capFallMs;
  s.capL = ms > 0 ? cur + (target - cur) * (1 - Math.exp(-dt / ((ms / 1000) / Math.LN10))) : target;
  return lit > 0 && s.blastAge == null && x >= p.capAt && x <= p.capEnd;
}
/** Lift in whole LEDs of the head above its resting LED (lit-1) for the current smoothed loudness, never past the strip end. */
export function capLift(p, n, lit, loud) {
  const room = Math.max(0, n - lit);
  return Math.min(Math.round(p.capMaxLift * n * clamp(loud, 0, 1)), room);
}
/** Move the already drawn head LED up by `lift`: its resting LED becomes plain fill, the gap is dark or a dim trail, the head pixel is copied as it was drawn. */
function capLiftHead(p, inp, n, lit, lift, body, pix, out) {
  const h = lit - 1, b0 = h + lift, hp = [out[h * 3], out[h * 3 + 1], out[h * 3 + 2]];
  pix(h, true);   // the fill's top LED without the white head
  if (p.capGap > 0) {
    const tc = body.map((ch) => ch * p.capTrailBri), t2 = p.capSnap > 0 && inp.pipe?.snap ? inp.pipe.snap(tc) : tc;
    for (let i = lit; i < b0; i++) { out[i * 3] = t2[0]; out[i * 3 + 1] = t2[1]; out[i * 3 + 2] = t2[2]; }
  }
  out[b0 * 3] = hp[0]; out[b0 * 3 + 1] = hp[1]; out[b0 * 3 + 2] = hp[2];
}

// 1. blackouts of the whole strip (effects included), at most 3 a second; between them the normal frame shows.
// 2. fireball: red/orange rising from LED 0 to the top in a flickering gradient.
// 3. white mushroom: a stem climbing from the bottom and a bright cap at the top growing down, then fading.
// 4. fireworks: bursts at random heights throwing particles up and down, slowed by drag, pulled down, fading.
// The fireworks' physics is written for this phase length (2.5 s until 8.12); fwSec plays it faster or slower.
const FW_REF_SEC = 2.5, FW_END_FADE = 0.2;
function blastFrame(p, s, n, dt, out, blinkSec) {
  let t = s.blastAge;
  const put = (i, c, k) => { if (i < 0 || i >= n || k <= 0) return; const o = i * 3; out[o] = Math.min(1, out[o] + c[0] * k); out[o + 1] = Math.min(1, out[o + 1] + c[1] * k); out[o + 2] = Math.min(1, out[o + 2] + c[2] * k); };
  if (t < blinkSec) {
    const per = 1 / Math.min(3, p.blinkHz), ph = t % per;
    if (ph < Math.min(per * 0.8, p.blinkOffMs / 1000)) out.fill(0);
    return;
  }
  t -= blinkSec;
  out.fill(0);
  if (t < p.fireSec) {
    const u = t / Math.max(1e-3, p.fireSec), h = Math.ceil(n * Math.min(1, (u * 1.6) ** 0.7)), c1 = hexRgb(p.fireC1), c2 = hexRgb(p.fireC2);
    for (let i = 0; i < h; i++) {
      const m = clamp(i / Math.max(1, h) + 0.25 * (Math.random() - 0.5), 0, 1);   // red at the bottom, orange towards the top
      put(i, mix3(c1, c2, m), 0.75 + 0.25 * Math.random());
    }
    return;
  }
  t -= p.fireSec;
  if (t < p.mushSec) {
    const u = t / Math.max(1e-3, p.mushSec), mc = hexRgb(p.mushColor), warm = hexRgb(p.fireC2);
    const fade = u < 0.6 ? 1 : (1 - (u - 0.6) / 0.4) ** 1.5;
    const stemTop = Math.ceil(n * Math.min(1, u / 0.3));                  // the stem climbs in the first 30 %
    const cap = Math.ceil(p.capLen * smooth(clamp((u - 0.15) / 0.4, 0, 1)));   // then the cap swells down from the top
    for (let i = 0; i < stemTop; i++) put(i, mc, p.stemBri * fade);
    for (let j = 0; j < cap; j++) {
      const i = n - 1 - j, edge = j / Math.max(1, cap);                    // the lower rim of the cap glows warm
      put(i, edge > 0.8 ? mix3(mc, warm, (edge - 0.8) / 0.2) : mc, fade);
    }
    return;
  }
  t -= p.mushSec;
  // fireworks: spawn bursts spread over the first 70 % of the phase
  s.fw ??= []; s.fwDone ??= 0;
  const due = Math.min(p.fwBursts, Math.floor((t / Math.max(1e-3, p.fwSec * 0.7)) * p.fwBursts) + 1);
  const cols = [p.fwC1, p.fwC2, p.fwC3].map(hexRgb);
  while (s.fwDone < due) {
    s.fwDone++;
    const at = n * (0.25 + 0.7 * Math.random()), c = cols[Math.floor(Math.random() * cols.length)];
    for (let k = 0; k < p.fwParts; k++) s.fw.push({ x: at, v: (Math.random() * 2 - 1) * p.fwSpeed, age: 0, life: 0.6 + Math.random() * 0.9, c });
  }
  // Yarden 8.12: fwSec 2.5 -> 1.25 s. The particles' physics (life, drag, gravity, speed) is written for FW_REF_SEC; the phase
  // runs it FW_REF_SEC / fwSec times faster: the same fireworks in less time, not a truncated one.
  const fdt = dt * FW_REF_SEC / Math.max(1e-3, p.fwSec);
  for (const f of s.fw) { f.age += fdt; f.v = f.v * Math.exp(-2.5 * fdt) - p.fwGravity * fdt; f.x += f.v * fdt; }
  s.fw = s.fw.filter((f) => f.age < f.life && f.x > -2);
  for (const f of s.fw) {
    const k = (1 - f.age / f.life) ** 1.3 * (f.age < 0.05 ? 1 : 0.7 + 0.3 * Math.random());   // fading, twinkling
    const i = Math.floor(f.x), fr = f.x - i;
    put(i, f.c, k * (1 - fr)); put(i + 1, f.c, k * fr);
  }
  // the last FW_END_FADE of the phase fades what is left to black, so FIGHT does not start on a cut-off
  const left = clamp((p.fwSec - t) / Math.max(1e-3, p.fwSec * FW_END_FADE), 0, 1);
  if (left < 1) { const g = smooth(left); for (let i = 0; i < out.length; i++) out[i] *= g; }
}
