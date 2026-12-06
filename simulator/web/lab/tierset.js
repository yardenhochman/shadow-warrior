// The nine FIGHT effects of brain-rs meter.rs / accent.rs (tierfx.js draws them): the table of their kinds, the game's own settings and colours.
// fightfx.js builds the lab's effects table (all off by default, own gates per row) from it. The RANGES / FX_DEFAULTS / fxOf part is the old theme
// meter's per-tier settings, kept only for meter.js (the JS port of meter.rs, checked against the Rust tests by test/meter_check.mjs); the lab no longer uses it.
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
