// The punch's own layers as rows of the מכה tab (Yarden 6.12: "I don't see that you let me configure the punch effect itself, e.g. the purple or pink
// light after a punch"). One row per layer: flash impact, strong flash, echoes, festive echoes, the rise, the STRONG COLOUR (the magenta), the sparks, the
// falling timing segment. Pure data + text helpers, no DOM (lab.js draws the rows, fight.js uses the timing rows, test/punch_layers_check.mjs checks them).
//
// ONE SOURCE OF TRUTH: a row does not own parameters. Its controls are the very params of effects/flash.js and effects/rise.js (the same defs, filtered by
// the group they have in those tabs), read and written under `swlab:p:flash` / `swlab:p:rise` - the keys the dedicated tabs, the whole-punch composition and the FIGHT
// tab's punch (effects/punch.js -> inp.sub('flash'|'rise') -> paramsOf) read, and the keys the phone / PC shared store syncs.
// The one layer that lives in both files is the STRONG COLOUR (flash.js and rise.js each keep strongOn / strongColor / strongFrom / festiveFrom /
// festiveExp, separate stored values): its row writes both, so after a change in FIGHT every tab shows the same value.
import { mix3 } from './fxlib.js';

export const STRONG_KEYS = ['strongOn', 'strongColor', 'strongFrom', 'festiveFrom', 'festiveExp'];
/** id, name (Hebrew), fx: the file whose params the row shows, group (the group name in that file) or keys, on: its on/off param, plus: more keys of the same file (the rise's base colour sits in the colours group of rise.js), mirror: also written to this file. */
export const LAYERS = [
  { id: 'impact', name: 'הבזק פגיעה', fx: 'flash', group: 'הבזק פגיעה', on: 'flashOn', help: 'ההבזק שפותח כל מכה: כל הפס בצבע אחד לכמה מילי-שניות.' },
  { id: 'strongflash', name: 'הבזק מכה חזקה', fx: 'flash', group: 'הבזק מכה חזקה', on: 'strongOn', help: 'מכה חזקה מבזיקה כמעט בלבן בגוון הצבע החזק.' },
  { id: 'echoes', name: 'הדהודים (מכה חזקה)', fx: 'flash', group: 'הדהודים (מכה חזקה)', on: 'echoOn', help: 'כמה הבזקים דועכים אחרי המכה החזקה, בצבע החזק.' },
  { id: 'festive', name: 'הדהודים חגיגיים (מכה בינונית)', fx: 'flash', group: 'הדהודים חגיגיים (מכה בינונית)', on: 'festiveOn', help: 'מכה בינונית מקבלת הדהודים בצבע שנע לצבע החזק.' },
  { id: 'rise', name: 'עמוד העלייה', fx: 'rise', group: 'עמוד העלייה', plus: ['baseOwn', 'baseColor'], on: 'riseOn', help: 'עמוד האור שעולה מ-LED 0 ויורד: המראה, הגובה והמהירות, באילו עוצמות, וצבע העמוד (צבע הסצנה או צבע משלך).' },
  { id: 'ring', name: 'טבעת לבנה', fx: 'ring', group: 'טבעת לבנה', on: 'ringOn', help: 'חלופה לעמוד: טבעת לבנה קצרה שעולה ויורדת באותו גובה ובאותם זמנים של העמוד, ומתווספת מעל הריקוד במקום למלא אותו. מדליקים בבורר "צורת העלייה" שלמעלה או במתג של הכרטיס.' },
  { id: 'strongcol', name: 'הצבע החזק (מג׳נטה)', fx: 'rise', keys: STRONG_KEYS, mirror: 'flash', on: 'strongOn',
    note: 'זה הוורוד/סגול שרואים אחרי מכה חזקה (עמוד העלייה, ההבזק והדהודיו).',
    help: 'שורה אחת שכותבת גם להגדרות העלייה וגם להגדרות ההבזק (לכל אחת מהן יש עותק משלה של הערכים האלה), כך שהכול נשאר מסונכרן.' },
  { id: 'sparks', name: 'ניצוצות בראש העלייה', fx: 'rise', group: 'ניצוצות בראש העלייה', on: 'sparkOn', help: 'ניצוצות שמתפזרים מראש העמוד במכה חזקה וחגיגית.' },
  { id: 'segment', name: 'פס תזמון נופל', fx: 'rise', group: 'פס תזמון נופל', on: 'segment', help: 'הפס הכחלחל שיורד מהראש ל-LED 0 ונותן בונוס תזמון.' },
];

/** The param defs a row shows: the file's params of its group (or its key list), in the file's order. `modOf(fx)` returns the effect module. */
export const layerDefs = (layer, modOf) => { const ps = modOf(layer.fx)?.params || []; return layer.keys ? layer.keys.map((k) => ps.find((d) => d.key === k)).filter(Boolean) : ps.filter((d) => d.group === layer.group || layer.plus?.includes(d.key)); };
/** The files a change of this row's param is written to. */
export const layerWrites = (layer, key) => (layer.mirror && layer.keys?.includes(key) ? [layer.fx, layer.mirror] : [layer.fx]);

/** The "צורת העלייה" control (עמוד / טבעת / שניהם): ONE choice written to two params, so the column and the ring switch together. Not a param of its own. */
export const SHAPES = [
  { id: 'col', name: 'עמוד', col: 1, ring: 0 },
  { id: 'ring', name: 'טבעת', col: 0, ring: 1 },
  { id: 'both', name: 'שניהם', col: 1, ring: 1 },
];
/** Which shape the stored values stand for (null when both are off). P = { rise, ring } (paramsOf of each). */
export const shapeOf = (P) => SHAPES.find((x) => x.col === (P.rise.colOn > 0 ? 1 : 0) && x.ring === (P.ring.ringOn > 0 ? 1 : 0)) || null;
/** The writes a shape means: [file, key, value]. */
export const shapeWrites = (sh) => [['rise', 'colOn', sh.col], ['ring', 'ringOn', sh.ring]];

const LRI = '⁦', PDI = '⁩';
const iso = (s) => `${LRI}${s}${PDI}`;
const range = (a, b, lo, hi) => (a <= lo && b >= hi ? 'כל עוצמה' : `עוצמה ${iso(`${a}–${b >= hi ? 100 : b}`)}`);
const hexRgb = (h) => [1, 3, 5].map((i) => parseInt(String(h).slice(i, i + 2), 16) / 255 || 0);
const rgbHex = (c) => `#${c.map((v) => Math.round(Math.min(1, Math.max(0, v)) * 255).toString(16).padStart(2, '0')).join('')}`;

/** The collapsed row's one line: { text, chips: [hex...] }. P = { flash, rise, ring } (paramsOf of each), sceneHex = the scene's rise colour. */
export function summaryOf(layer, P, sceneHex) {
  const f = P.flash, r = P.rise;
  switch (layer.id) {
    case 'impact': return { text: `${range(f.fromPower, f.toPower, 0, 100)} · ${iso(f.ms)} מ״ש`, chips: [f.flashColor] };
    case 'strongflash': return { text: `מעוצמה ${iso(f.strongFrom)} · לבן ${iso(f.strongWhite)}`, chips: [rgbHex(mix3(hexRgb(f.strongColor), [1, 1, 1], f.strongWhite))] };
    case 'echoes': return { text: `${iso(f.echoes)} הדהודים · מעוצמה ${iso(f.strongFrom)}`, chips: [f.strongColor] };
    case 'festive': return { text: `עוצמה ${iso(`${f.festiveFrom}–${f.strongFrom}`)} · עקומה ${iso(f.festiveExp)}`, chips: [sceneHex, f.strongColor] };
    case 'rise': return { text: `${range(r.fromPower, r.toPower, 0, 100)} · גובה ×${iso(r.height)} · מהירות ×${iso(r.speed)}`, chips: [r.baseOwn >= 1 ? r.baseColor : sceneHex] };
    case 'ring': { const g = P.ring; return { text: `${range(g.fromPower, g.toPower, 0, 100)} · עובי ${iso(g.thick)} · זנב ${iso(g.trail)}`, chips: [g.tint > 0 ? sceneHex : g.color] }; }
    case 'strongcol': {
      const same = STRONG_KEYS.every((k) => f[k] === r[k]);
      return { text: `הוורוד/סגול אחרי מכה חזקה · מעוצמה ${iso(r.strongFrom)} · חגיגי מ-${iso(r.festiveFrom)}${same ? '' : ' · ההבזק והעלייה שונים'}`, chips: same ? [r.strongColor] : [r.strongColor, f.strongColor] };
    }
    case 'sparks': return { text: `מעוצמה ${iso(r.sparkFrom)} · עד ${iso(r.sparkCount)} ניצוצות`, chips: [r.strongColor] };
    case 'segment': return { text: `${range(r.segFrom, r.segTo, 0, 100)} · נופל ${iso(r.fall)} ש׳`, chips: [r.segColor] };
    default: return { text: '', chips: [] };
  }
}

/** The FIGHT tab's timing rows for the punch layers on the punch-power axis (each row belongs to the flash / rise params, `of`; the timing tab edits them in place). */
export const layerTimelineRows = () => [
  { label: 'הבזק פגיעה', of: 'flash', from: 'fromPower', to: 'toPower', peak: 'peakPower', on: 'flashOn', color: '#ffebc7' },
  { label: 'הבזק מכה חזקה', of: 'flash', from: 'strongFrom', on: 'strongOn', color: '#ff7aa0' },
  { label: 'הדהודים (מכה חזקה)', of: 'flash', from: 'strongFrom', on: 'echoOn', color: '#ff26d9' },
  { label: 'הדהודים חגיגיים', of: 'flash', from: 'festiveFrom', to: 'strongFrom', on: 'festiveOn', color: '#ff9a5a' },
  { label: 'עמוד העלייה', of: 'rise', from: 'fromPower', to: 'toPower', peak: 'peakPower', on: 'riseOn', color: '#ff8a3d' },
  { label: 'טבעת לבנה', of: 'ring', from: 'fromPower', to: 'toPower', on: 'ringOn', color: '#ffffff' },
  { label: 'הצבע החזק (עלייה)', of: 'rise', from: 'strongFrom', on: 'strongOn', color: '#ff26d9' },
  { label: 'ניצוצות', of: 'rise', from: 'sparkFrom', to: 'strongFrom', on: 'sparkOn', color: '#ffe9a0' },
  { label: 'פס תזמון נופל', of: 'rise', from: 'segFrom', to: 'segTo', on: 'segment', color: '#8cd9ff' },
];
