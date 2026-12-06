// COOLDOWN: the yellow drain. A port of brain-rs/led/src/cooldown.rs (render_drain, render_strip), checked frame by frame against the
// game's own wasm build by test/cooldown_check.mjs. COOLDOWN starts when the FIGHT ends and lasts cooldown_duration_sec (30 s);
// led.cooldown_light 1 (default): the strip starts full in amber-yellow and empties from the top down to LED 0, dark exactly when
// the cooldown ends; cooldown_light 0 = the old ember fade in the fight's colour. Yarden 6.12: every constant of cooldown.rs is a param.
import { hsv, clamp, smooth } from '../fxlib.js';
const hexRgb = (h) => [1, 3, 5].map((i) => parseInt(String(h).slice(i, i + 2), 16) / 255 || 0);
const byte = (x) => Math.round(clamp(x, 0, 1) * 255) / 255;   // the engine sends bytes
const G_DRAIN = 'ריקון הצהוב', G_EASE = 'כניסה הדרגתית', G_EMBER = 'דעיכת גחלים (ישן)';
export const DURATION = { sec: 30 };   // cooldown_duration_sec, set from the engine's config on every frame

export const meta = { title: 'COOLDOWN: ריקון הפס', strips: 1, seqSec: 30,
  note: 'אחרי שה-FIGHT נגמר מתחיל COOLDOWN (cooldown_duration_sec, 30 שניות במשחק): הפס מתחיל מלא בצהוב-ענבר ומתרוקן מלמעלה למטה עד שחור בדיוק בסוף הזמן.',
  buttons: 'הפעל/עצור מריץ את הזמן, ↺ מההתחלה מנגן מהרגע הראשון עם הכניסה ההדרגתית, ×1 / ×5 הם מהירות, והסליידר "התקדמות" קובע איפה בקולדאון אנחנו (הזמן עומד איפה שעוזבים).',
  axis: { max: 30, ticks: [0, 5, 10, 15, 20, 25, 30], fmt: (v) => String(Math.round(v * 10) / 10), label: 'שניות מתחילת הקולדאון', at: (s) => s.cool.p * DURATION.sec,
    help: '"עד הסוף" (30) = עד שהקולדאון נגמר, גם אם cooldown_duration_sec במנוע שונה.', pointText: 'בסוף' },
  timeline: [
    { label: 'כניסה הדרגתית', to: 'ease', color: '#ffb300' },
    { label: 'ריקון / דעיכה', from: 'drainFrom', to: 'drainTo', color: '#ffcc00' },
  ] };
export const params = [
  { group: G_DRAIN, key: 'light', label: 'בהירות האור הצהוב (cooldown_light)', min: 0, max: 1, step: 0.05, def: 1,
    help: 'כמה בהיר האור הצהוב המתרוקן (מכפיל את הרמה שלמטה). 0 = בלי אור צהוב: הדעיכה הישנה של גחלים (הקבוצה האחרונה).' },
  { group: G_DRAIN, key: 'level', label: 'רמת בהירות מקסימלית (DRAIN_LEVEL)', min: 0, max: 1, step: 0.01, def: 0.6,
    help: 'הבהירות של הפס המלא ברגע הראשון, לפני cooldown_light. קבוע בקוד: 0.6, מתון כדי שפס מלא יישאר רחוק ממגבלת הזרם של WLED.', when: (p) => p.light > 0 },
  { group: G_DRAIN, key: 'hue', label: 'גוון (DRAIN_HUE)', min: 0, max: 60, step: 1, def: 42,
    help: 'גוון האור במעלות: 0 אדום, 30 כתום, 42 ענבר-צהוב (קבוע בקוד), 60 צהוב לימון. על הפס האמיתי 42 נראה ענבר.', when: (p) => p.light > 0 && !p.useOwn },
  { group: G_DRAIN, key: 'useOwn', label: 'צבע משלי במקום הגוון (0 לא, 1 כן)', min: 0, max: 1, step: 1, def: 0, when: (p) => p.light > 0,
    help: 'דולק = הצבע שנבחר למטה במקום הגוון. בחירת צבע מדליקה את זה.' },
  { group: G_DRAIN, key: 'ownColor', type: 'color', label: 'צבע האור (אפשר גם שחור)', def: '#ffb300', onPick: () => ({ useOwn: 1 }) },
  { group: G_DRAIN, key: 'edge', label: 'רוחב הקצה הרך בנורות (DRAIN_EDGE_LEDS)', min: 0.5, max: 20, step: 0.5, def: 3,
    help: 'הקצה העליון של האור הוא מעבר חלק על כל כך הרבה נורות, לא מדרגה של נורה אחת. קבוע בקוד: 3.', when: (p) => p.light > 0 },
  { group: G_DRAIN, key: 'drainFrom', label: 'הריקון מתחיל ב- (שניות)', min: 0, max: 30, step: 0.5, def: 0,
    help: 'עד אז הפס מלא. במשחק הריקון מתחיל ברגע הראשון (0).' },
  { group: G_DRAIN, key: 'drainTo', label: 'הפס ריק ב- (שניות, 30 = סוף הקולדאון)', min: 1, max: 30, step: 0.5, def: 30,
    help: 'באיזו שנייה הפס כבר שחור. במשחק: בדיוק בסוף הקולדאון.' },
  { group: G_EASE, key: 'ease', label: 'שניות כניסה מחשיכה (DRAIN_EASE_IN_SEC)', min: 0, max: 3, step: 0.1, def: 0.8,
    help: 'האור עולה מחשיכה לרמה המלאה בזמן הזה בתחילת הקולדאון, כדי שהמעבר מה-FIGHT לא יקפוץ. קבוע בקוד: 0.8.' },
  { group: G_EMBER, key: 'emberLevel', label: 'בהירות בהתחלה (START_LEVEL)', min: 0, max: 1, step: 0.01, def: 0.55,
    help: 'רק כש-cooldown_light = 0: הדעיכה הישנה, מבהירות הזאת לשחור. קבוע בקוד: 0.55.', when: (p) => p.light <= 0 },
  { group: G_EMBER, key: 'emberTilt', label: 'כמה העליון עמום יותר מהתחתון', min: 0, max: 1, step: 0.01, def: 0.35,
    help: 'שיפוע קל: הנורה העליונה עמומה ב-35% מהתחתונה (קבוע בקוד).', when: (p) => p.light <= 0 },
  { group: G_EMBER, key: 'emberHue', label: 'גוון הגחלים (EMBER_HUE)', min: 0, max: 360, step: 1, def: 20,
    help: 'במשחק הצבע הוא הגוון הראשון של הסצנה בה נערך ה-FIGHT; בלי סצנה (קלאסי) גחלים בגוון 20.', when: (p) => p.light <= 0 && !p.emberUseOwn },
  { group: G_EMBER, key: 'emberSat', label: 'רוויה (0.85 במשחק)', min: 0, max: 1, step: 0.01, def: 0.85, when: (p) => p.light <= 0 && !p.emberUseOwn },
  { group: G_EMBER, key: 'emberUseOwn', label: 'צבע משלי לגחלים (0 לא, 1 כן)', min: 0, max: 1, step: 1, def: 0, when: (p) => p.light <= 0 },
  { group: G_EMBER, key: 'emberColor', type: 'color', label: 'צבע הגחלים', def: '#ff6a26', onPick: () => ({ emberUseOwn: 1 }) },
];

/** LED i of n at progress p (cooldown.rs drain_led): 0..1 brightness, the soft edge falling from the top. */
export function drainLed(i, n, p, edgeLeds) {
  const e = (1 - clamp(p, 0, 1)) * (n + edgeLeds), x = clamp((e - i) / edgeLeds, 0, 1);
  return smooth(x);
}

export function render(t, inp, out) {
  const p = inp.p, n = inp.n; DURATION.sec = Math.max(1, inp.cfg?.cooldown_duration_sec ?? 30);
  const sec = clamp(inp.progress ?? 0, 0, 1) * DURATION.sec, end = p.drainTo >= 30 ? DURATION.sec : Math.min(p.drainTo, DURATION.sec);
  const prog = end - p.drainFrom > 0.01 ? clamp((sec - p.drainFrom) / (end - p.drainFrom), 0, 1) : sec >= p.drainFrom ? 1 : 0;
  if (p.light > 0) {
    const e = p.ease > 0 ? clamp((inp.elapsed ?? t) / p.ease, 0, 1) : 1, k = p.level * clamp(p.light, 0, 1) * smooth(e);
    const c = p.useOwn ? hexRgb(p.ownColor) : hsv(p.hue, 1, 1);
    for (let i = 0; i < n; i++) { const b = drainLed(i, n, prog, p.edge) * k; for (let ch = 0; ch < 3; ch++) out[i * 3 + ch] = byte(c[ch] * b); }
  } else {   // the ember fade (render_strip): brightness only goes down, a little brighter at LED 0 than at the top
    const c = p.emberUseOwn ? hexRgb(p.emberColor) : hsv(p.emberHue, p.emberSat, 1), k = p.emberLevel * (1 - prog);
    for (let i = 0; i < n; i++) { const g = n > 1 ? 1 - (p.emberTilt * i) / (n - 1) : 1; for (let ch = 0; ch < 3; ch++) out[i * 3 + ch] = byte(c[ch] * k * g); }
  }
}
