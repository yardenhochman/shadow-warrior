// The FIGHT meter's per-effect settings (Yarden 6.12: "let me control each effect separately and the stage it appears at, like SHOUT").
// One table = the nine tier effects of brain-rs meter.rs / accent.rs (tierfx.js draws them), the two palette shifts (arcade, storm) and the
// dance's growth to the full strip, each with its own row of params in the FIGHT tab: on / off, the meter level it can appear at
// (from .. to, 0..1; defaults = the game's tier thresholds 0.2 / 0.5 / 0.8), the weakest punch that sets it off (defaults = HEAVY_POWER 75 /
// HOOK_POWER 45), brightness, and its colours. Every default reproduces the game exactly (test/fight_fx_check.mjs compares the frames
// with the version before this table existed). fight.js turns the table into params and meta.timeline rows; meter.js reads it.
import { hsv, clamp } from './fxlib.js';

const hex = (c) => `#${c.map((v) => Math.round(clamp(v, 0, 1) * 255).toString(16).padStart(2, '0')).join('')}`;
const H = (h, s) => hex(hsv(h, s, 1));

/** Hex colour -> { h, s, v } (hue in degrees). */
export function hexHsv(x) {
  const m = /^#?([0-9a-f]{6})$/i.exec(String(x ?? ''));
  if (!m) return null;
  const [r, g, b] = [0, 2, 4].map((i) => parseInt(m[1].slice(i, i + 2), 16) / 255);
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn;
  let h = 0;
  if (d > 0) h = mx === r ? ((g - b) / d + 6) % 6 : mx === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return { h: h * 60, s: mx > 0 ? d / mx : 0, v: mx };
}

/** cat: 'heat' | 'heavy' | 'hook' (how a punch picks one), tierNo: the game's tier it belongs to, preset / tier / kind: what tierfx.js plays,
 *  base: the gain the game gives it, from / to / power: defaults, cols: the colours (label, default hex = the game's own). */
export const EFFECTS = [
  { key: 'heat', cat: 'heat', tierNo: 1, preset: 'inferno', tier: 'hook', kind: 1, base: 0.6, from: 0.2, to: 0.5, power: 75, name: 'טבעת חום', en: 'Heat ring', color: '#ff7a1a',
    help: 'שתי טבעות אור חמות שנפתחות מנקודת המכה לשני הצדדים ודועכות תוך שליש שנייה. גוון האש מתחלף בין מכה למכה.',
    cols: [{ label: 'צבע הטבעת (עד שבוחרים: גווני אש מתחלפים)', def: H(20, 1) }] },
  { key: 'ko', cat: 'heavy', tierNo: 2, preset: 'retro', tier: 'heavy', kind: 0, base: 1, from: 0.5, to: 0.8, power: 75, name: 'הבזק K.O.', en: 'K.O. FLASH', color: '#ffd23f',
    help: 'חמישה הבזקי לוח שחמט (בלוקים לסירוגין על העמודים) ברצף של כחצי שנייה, כל הבזק בצבע אחר.',
    cols: [52, 0, 300, 232, 112].map((h, i) => ({ label: `צבע הבזק ${i + 1}`, def: H(h, 0.85) })) },
  { key: 'pix', cat: 'heavy', tierNo: 2, preset: 'retro', tier: 'heavy', kind: 1, base: 1, from: 0.5, to: 0.8, power: 75, name: 'פיצוץ פיקסלים', en: 'PIXEL BLAST', color: '#ff4fd8',
    help: 'בלוק לבן אחד במרכז, ואחריו בלוקים צבעוניים שרצים לשני הכיוונים וצבעם מתחלף מבלוק לבלוק.',
    cols: [{ label: 'צבע הבלוק הראשון', def: '#ffffff' }, { label: 'צבע הבלוקים הרצים (גוון ההתחלה)', def: H(0, 0.9) }] },
  { key: 'fire', cat: 'heavy', tierNo: 2, preset: 'retro', tier: 'heavy', kind: 2, base: 1, from: 0.5, to: 0.8, power: 75, name: 'כדור אש', en: 'FIREBALL', color: '#ff5a1f',
    help: 'שלושה בלוקים עולים במהירות כלפי מעלה מנקודת המכה בגוון אש, והזנב שלהם דוהה.',
    cols: [{ label: 'צבע האש', def: H(22, 0.95) }] },
  { key: 'ltn', cat: 'heavy', tierNo: 3, preset: 'storm', tier: 'heavy', kind: 0, base: 1, from: 0.8, to: 1, power: 75, name: 'ברק', en: 'LIGHTNING', color: '#9cc4ff',
    help: 'כל עמוד נפגע בברק בתורו: פסים בהירים מהבהבים לאורך כל העמוד, בכחול קר ובצהוב חם.',
    cols: [{ label: 'צבע הברק החם', def: H(52, 0.4) }, { label: 'צבע הברק הקר', def: H(235, 0.55) }] },
  { key: 'thu', cat: 'heavy', tierNo: 3, preset: 'storm', tier: 'heavy', kind: 1, base: 1, from: 0.8, to: 1, power: 75, name: 'רעם', en: 'THUNDERCLAP', color: '#e8f0ff',
    help: 'הפסקה חשוכה קצרה, ואז פס כמעט לבן על כל האורך ורעם כחול שמתגלגל ודועך.',
    cols: [{ label: 'צבע הרעם', def: H(240, 0.7) }] },
  { key: 'hail', cat: 'heavy', tierNo: 3, preset: 'storm', tier: 'heavy', kind: 2, base: 1, from: 0.8, to: 1, power: 75, name: 'ברד', en: 'HAIL', color: '#bfe6ff',
    help: 'תשע גולות אור קטנות נופלות מלמעלה, מקפצות על הרצפה ונעלמות.',
    cols: [{ label: 'צבע הגולות', def: hex([0.9, 0.95, 1]) }] },
  { key: 'gust', cat: 'hook', tierNo: 3, preset: 'storm', tier: 'hook', kind: 0, base: 0.8, from: 0.8, to: 1, power: 45, name: 'משב', en: 'GUST', color: '#7fb2ff',
    help: 'פס רחב ורך שקופץ מעמוד לעמוד כמו משב רוח. מכות בינוניות (לא כבדות).',
    cols: [{ label: 'צבע המשב (עד שבוחרים: גוונים מתחלפים)', def: H(262, 0.55) }] },
  { key: 'rum', cat: 'hook', tierNo: 3, preset: 'storm', tier: 'hook', kind: 1, base: 0.8, from: 0.8, to: 1, power: 45, name: 'רעם רחוק', en: 'RUMBLE', color: '#6a7fd6',
    help: 'פס רחב שרוטט ודועך סביב נקודת המכה, כמו רעם מרחוק. מכות בינוניות (לא כבדות).',
    cols: [{ label: 'צבע הרעם (עד שבוחרים: גוונים מתחלפים)', def: H(262, 0.7) }] },
];
/** The palette shifts (the punch / rise / dance colours go from fire to this palette) and the dance's growth: ranges only. */
export const RANGES = [
  { key: 'palArcade', from: 0.5, to: 0.8, name: 'פלטת ארקייד', color: '#40ff26',
    help: 'בטווח הזה צבעי המכה, העלייה והריקוד גולשים מאש לירוק־צהוב של הארקייד (גלישה של שנייה). אם גם הסערה פעילה, הסערה גוברת בטווח שלה.' },
  { key: 'palStorm', from: 0.8, to: 1, name: 'פלטת סערה', color: '#3352ff',
    help: 'בטווח הזה הצבעים גולשים לכחול־ניאון של הסערה (גלישה של שנייה).' },
  { key: 'grow', from: 0, to: 1, name: 'הריקוד ממלא את הפס', color: '#ff9a3d',
    help: 'בטווח הזה הריקוד מורשה לגדול מהחלק התחתון לכל הפס (בקצב של "שניות עד פס מלא", לפי המכות). מחוץ לטווח הוא חוזר לחלק התחתון בשנייה אחת.' },
];

export const FX_DEFAULTS = Object.fromEntries([
  ...EFFECTS.map((e) => [e.key, { on: 1, from: e.from, to: e.to, power: e.power, gain: 1, ...(e.cat === 'heat' ? { strong: 1 } : {}), cols: e.cols.map(() => null) }]),
  ...RANGES.map((r) => [r.key, { on: 1, from: r.from, to: r.to }]),
]);

const num = (x, d) => (Number.isFinite(x) ? x : d);
/** The per-effect settings from the FIGHT tab's params (keys <effect>On / From / To / Power / Gain / Strong / C1..): what meter.js takes as `fx`. */
export function fxOf(p) {
  const out = {};
  for (const e of EFFECTS) {
    const d = FX_DEFAULTS[e.key];
    out[e.key] = { on: num(p[`${e.key}On`], d.on), from: num(p[`${e.key}From`], d.from), to: num(p[`${e.key}To`], d.to), power: num(p[`${e.key}Power`], d.power), gain: num(p[`${e.key}Gain`], d.gain),
      ...(e.cat === 'heat' ? { strong: num(p[`${e.key}Strong`], d.strong) } : {}),
      cols: e.cols.map((c, i) => { const v = p[`${e.key}C${i + 1}`]; return typeof v === 'string' && v.toLowerCase() !== c.def ? v : null; }) };
  }
  for (const r of RANGES) { const d = FX_DEFAULTS[r.key]; out[r.key] = { on: num(p[`${r.key}On`], d.on), from: num(p[`${r.key}From`], d.from), to: num(p[`${r.key}To`], d.to) }; }
  return out;
}

const ON = ['כבוי', 'דולק'];
const rangeParams = (g, k, from, to, what) => [
  { group: g, key: `${k}On`, label: 'פעיל', min: 0, max: 1, step: 1, def: 1, names: ON, help: `דולק = ${what}. כבוי = מדלגים עליו.` },
  { group: g, key: `${k}From`, label: 'מופיע מרמת מד', min: 0, max: 1, step: 0.01, def: from, help: 'רמת המד (0..1, הפס העליון בלשונית) שממנה הוא יכול להופיע. ברירת המחדל היא סף השלב של המשחק.' },
  { group: g, key: `${k}To`, label: 'עד רמת מד (1 = בלי גבול)', min: 0, max: 1, step: 0.01, def: to, help: 'מעל הרמה הזאת הוא כבר לא מופיע. 1 = עד המד המלא.' },
];
/** The params of the FIGHT tab for the per-effect settings (groups: one per effect, one for the palette, the growth goes with the full strip). */
export function fxParams(G_PALETTE, G_FULL) {
  const out = [];
  for (const r of RANGES.filter((x) => x.key !== 'grow')) out.push(...rangeParams(G_PALETTE, r.key, r.from, r.to, `${r.name}: הצבעים עוברים לפלטה`).map((q) => ({ ...q, label: `${r.name}: ${q.label}`, help: q.key.endsWith('On') ? `${r.help}` : q.help })));
  const gr = RANGES.find((x) => x.key === 'grow');
  out.push(...rangeParams(G_FULL, 'grow', gr.from, gr.to, 'הריקוד גדל לכל הפס').map((q) => ({ ...q, label: `ריקוד בכל הפס: ${q.label}`, help: q.key.endsWith('On') ? gr.help : q.help })));
  for (const e of EFFECTS) {
    const g = e.name, k = e.key;
    out.push(
      { group: g, key: `${k}On`, label: `פעיל (${e.en})`, min: 0, max: 1, step: 1, def: 1, names: ON, help: `${e.help} כבוי = מדלגים עליו (ובתור של הכבדים עוברים לבא).` },
      { group: g, key: `${k}From`, label: 'מופיע מרמת מד', min: 0, max: 1, step: 0.01, def: e.from, help: `רמת המד (0..1) שממנה הוא יכול להופיע. ברירת המחדל = סף שלב ${e.tierNo} של המשחק (${e.from}).` },
      { group: g, key: `${k}To`, label: 'עד רמת מד (1 = בלי גבול)', min: 0, max: 1, step: 0.01, def: e.to, help: `מעל הרמה הזאת הוא לא מופיע. ברירת המחדל ${e.to}${e.to < 1 ? ' (תחילת השלב הבא)' : ''}.` },
      { group: g, key: `${k}Power`, label: e.cat === 'heat' ? 'או מעוצמת מכה' : 'עוצמת מכה מינימלית', min: 0, max: 100, step: 1, def: e.power,
        help: e.cat === 'heat' ? 'מכה בעוצמה הזאת ומעלה (או "מכה חזקה" של המשחק, אם הבא למטה דולק) מפעילה אותו. במשחק: 75.' : `המכה החלשה ביותר שמפעילה אותו (0–100, כמו כפתורי המכה). במשחק: ${e.power}.` },
      ...(e.cat === 'heat' ? [{ group: g, key: `${k}Strong`, label: '"מכה חזקה" של המשחק מפעילה גם אם העוצמה נמוכה', min: 0, max: 1, step: 1, def: 1, names: ON, help: 'מכה חזקה לפי הסף של המשחק (strong_punch_power) מפעילה את הטבעת בכל מקרה. כבוי = רק לפי העוצמה שלמעלה.' }] : []),
      { group: g, key: `${k}Gain`, label: 'בהירות ×', min: 0, max: 2, step: 0.05, def: 1, help: `כמה חזק האור שלו. 1 = כמו במשחק (${e.base}), 0 = שקוף.` },
      ...e.cols.map((c, i) => ({ group: g, key: `${k}C${i + 1}`, type: 'color', label: c.label, def: c.def, help: i === 0 ? 'הצבע של המשחק מסומן מראש. בחירה בצבע אחר מחליפה את הגוון (הרוויה והבהירות נלקחות מהצבע שבחרת).' : undefined })),
    );
  }
  return out;
}
export const timelineRows = () => [
  ...EFFECTS.filter((e) => e.cat === 'heat').map((e) => ({ label: e.name, from: `${e.key}From`, to: `${e.key}To`, on: `${e.key}On`, color: e.color })),
  { label: RANGES[0].name, from: 'palArcadeFrom', to: 'palArcadeTo', on: 'palArcadeOn', color: RANGES[0].color },
  ...EFFECTS.filter((e) => e.tierNo === 2).map((e) => ({ label: e.name, from: `${e.key}From`, to: `${e.key}To`, on: `${e.key}On`, color: e.color })),
  { label: RANGES[1].name, from: 'palStormFrom', to: 'palStormTo', on: 'palStormOn', color: RANGES[1].color },
  ...EFFECTS.filter((e) => e.tierNo === 3).map((e) => ({ label: e.name, from: `${e.key}From`, to: `${e.key}To`, on: `${e.key}On`, color: e.color })),
  { label: RANGES[2].name, from: 'growFrom', to: 'growTo', on: 'growOn', color: RANGES[2].color },
];
