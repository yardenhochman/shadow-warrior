// FIGHT effects, without the theme meter (Yarden 6.12: "players will not understand a theme that keeps changing"). The old activity meter
// (meter.js: tiers, palette shift, level gating) is no longer used by the lab's B side; the colours are always the scene's own. What stays:
//   (a) the punch itself (flash + rise) and (b) the beat dance with its full-strip follower (meter.js `full` / `background`, same maths:
//       rises with strong punches, drains ~4 s after them) - the look Yarden likes, untouched;
//   (c) NINE EFFECTS (tierset.js: heat ring, K.O. FLASH, PIXEL BLAST, FIREBALL, LIGHTNING, THUNDERCLAP, HAIL, GUST, RUMBLE), each a ROW of a table
//       with its own gates, so Yarden decides where every effect enters: punch power range, dance fill range (the follower when the punch lands),
//       K.O. progress range (how full the FIGHT points bar is), "every Nth qualifying punch", brightness, colours. All OFF by default.
// A punch fires every row that is on and whose three ranges hold (bounds inclusive) and whose own counter reached N, in TABLE ORDER, at most
// `maxExtra` of them per punch (the table order is the priority; a row cut by the limit keeps its turn for the next qualifying punch). No other
// rotation or turn-taking exists. Test: test/fight_fx_check.mjs. UI: lab.js (fxTable, fightBox); params: effects/fight.js.
import { EFFECTS, hexHsv } from './tierset.js';
import { riseColour, hsv, clamp } from './fxlib.js';
import { SCENE_INFO } from './info.js';

const num = (x, d) => (Number.isFinite(x) ? x : d);
const hexOf = (c) => `#${c.map((v) => Math.round(clamp(v, 0, 1) * 255).toString(16).padStart(2, '0')).join('')}`;
const H = (h, s = 1) => hexOf(hsv(((h % 360) + 360) % 360, s, 1));

// ---------------------------------------------------------------- scene colours
/** The scene's hues: `base` (its rise / punch colour) and five `acc` accents (SCENE_INFO; a scene without accents, classic, fans out around base). */
export function sceneHues(scene) {
  const rc = riseColour(scene), base = hexHsv(hexOf(rc))?.h ?? 20;
  let acc = SCENE_INFO[scene]?.accents;
  if (!Array.isArray(acc) || acc.length < 5) acc = [0, 30, -30, 60, -60].map((d) => base + d);
  return { base, acc: acc.slice(0, 5) };
}
/** Per effect, the colour of each of its slots (hex, saturation / brightness full: tierfx's P() keeps the game's own saturation for each layer)
 *  derived from the scene's palette. `null` = the game's colour for that slot (the pixel blast's white first block stays white). */
export function sceneCols(key, scene) {
  const { base, acc } = sceneHues(scene);
  switch (key) {
    case 'heat': return [H(base)];
    case 'ko': return acc.map((h) => H(h));
    case 'pix': return [null, H(acc[0])];
    case 'fire': return [H(base)];
    case 'ltn': return [H(acc[0]), H(acc[1])];
    case 'thu': return [H(base)];
    case 'hail': return [H(base, 0.12)]; // pellets: near white, tinted by the scene
    case 'gust': case 'rum': return [H(acc[2])];
    default: return [];
  }
}

// ---------------------------------------------------------------- the rows (settings)
/** Row defaults: all off; power from the game's own weakest punch for that effect, the other ranges open, every punch, brightness 1, scene colour. */
export const ROW_DEFAULTS = Object.fromEntries(EFFECTS.map((e) => [e.key, { on: 0, pFrom: e.power, pTo: 100, fFrom: 0, fTo: 1, kFrom: 0, kTo: 1, every: 1, gain: 1, colMode: 0, cols: e.cols.map(() => null) }]));
export const MAX_EXTRA_DEFAULT = 1;
export const COL_MODES = ['צבע הסצנה', 'צבעי המשחק', 'בחירה ידנית'];
const kk = (k, f) => `x_${k}_${f}`;
/** The rows from the FIGHT tab's params (keys x_<effect>_<field>); anything missing / stale falls back to the defaults. Keys of the removed theme meter are ignored. */
export function fxRowsOf(p = {}) {
  return EFFECTS.map((e) => {
    const d = ROW_DEFAULTS[e.key], g = (f) => num(p[kk(e.key, f)], d[f]);
    return { key: e.key, on: g('on') > 0, pFrom: g('pFrom'), pTo: g('pTo'), fFrom: g('fFrom'), fTo: g('fTo'), kFrom: g('kFrom'), kTo: g('kTo'),
      every: Math.max(1, Math.round(g('every'))), gain: g('gain'), colMode: Math.min(2, Math.max(0, Math.round(g('colMode')))),
      cols: e.cols.map((c, i) => { const v = p[kk(e.key, `C${i + 1}`)]; return typeof v === 'string' && /^#[0-9a-f]{6}$/i.test(v) && v.toLowerCase() !== c.def.toLowerCase() ? v : null; }) };
  });
}
export const maxExtraOf = (p = {}) => Math.max(0, Math.round(num(p.maxExtra, MAX_EXTRA_DEFAULT)));
/** The colours an accent carries for row `r` in `scene`: the scene's own (default), the game's (all null), or the hand-picked ones. */
export function colsOf(r, scene) {
  if (r.colMode === 1) return r.cols.map(() => null);
  if (r.colMode === 2) return r.cols;
  return sceneCols(r.key, scene);
}

const ON = ['כבוי', 'דולק'];
/** The params (lab sliders / pickers) of the table: group G, `table: true` = lab.js draws them in the effects table, not as plain sliders. */
export function fxTableParams(G) {
  const out = [{ group: G, table: true, key: 'maxExtra', label: 'מקסימום אפקטים נוספים למכה', min: 0, max: 9, step: 1, def: MAX_EXTRA_DEFAULT,
    help: 'כמה אפקטים מהטבלה יכולים לרוץ על מכה אחת. כשיותר שורות מתאימות, סדר הטבלה הוא העדיפות (למעלה קודם). אין סבב נסתר: רק "כל N-ית" של כל שורה.' }];
  for (const e of EFFECTS) {
    const n = e.name, d = ROW_DEFAULTS[e.key], k = (f) => kk(e.key, f), T = { group: G, table: true, fx: e.key };
    out.push(
      { ...T, key: k('on'), label: `${n}: פעיל`, min: 0, max: 1, step: 1, def: 0, names: ON, help: `${e.help} כבוי = לא מופיע בכלל (ברירת המחדל: הכול כבוי, מדליקים אחד אחד).` },
      { ...T, key: k('pFrom'), label: `${n}: מעוצמת מכה`, min: 0, max: 100, step: 1, def: d.pFrom, help: 'המכה החלשה ביותר שיכולה להפעיל אותו (0..100, כמו כפתורי המכה). הגבול כלול.' },
      { ...T, key: k('pTo'), label: `${n}: עד עוצמת מכה`, min: 0, max: 100, step: 1, def: d.pTo, help: 'המכה החזקה ביותר שיכולה להפעיל אותו. 100 = בלי גבול. הגבול כלול.' },
      { ...T, key: k('fFrom'), label: `${n}: ממילוי ריקוד`, min: 0, max: 1, step: 0.01, def: d.fFrom, help: 'כמה הריקוד ממלא את הפס ברגע שהמכה נוחתת (0..1, הפס "מילוי הריקוד"). הגבול כלול.' },
      { ...T, key: k('fTo'), label: `${n}: עד מילוי ריקוד`, min: 0, max: 1, step: 0.01, def: d.fTo, help: 'מעל המילוי הזה הוא לא מופיע. 1 = בלי גבול.' },
      { ...T, key: k('kFrom'), label: `${n}: מהתקדמות K.O.`, min: 0, max: 1, step: 0.01, def: d.kFrom, help: 'כמה פס הנקודות של FIGHT מלא ברגע המכה (0..1, "התקדמות K.O."). הגבול כלול.' },
      { ...T, key: k('kTo'), label: `${n}: עד התקדמות K.O.`, min: 0, max: 1, step: 0.01, def: d.kTo, help: 'מעל ההתקדמות הזאת הוא לא מופיע. 1 = בלי גבול.' },
      { ...T, key: k('every'), label: `${n}: תדירות, כל מכה מתאימה מספר N`, min: 1, max: 20, step: 1, def: 1, help: 'כל N-ית מבין המכות שעומדות בשלושת הטווחים מפעילה אותו (1 = כל מכה מתאימה). הספירה היא של השורה הזאת בלבד ומתאפסת כשהוא רץ.' },
      { ...T, key: k('gain'), label: `${n}: בהירות ×`, min: 0, max: 2, step: 0.05, def: 1, help: `כמה חזק האור שלו. 1 = כמו במשחק (${e.base}), 0 = שקוף.` },
      { ...T, key: k('colMode'), label: `${n}: מקור הצבעים`, min: 0, max: 2, step: 1, def: 0, names: COL_MODES, help: 'צבע הסצנה (ברירת המחדל): הצבעים נגזרים מהסצנה שנבחרה, בלי ערכת צבעים זרה. צבעי המשחק: הצבעים המקוריים של האפקט. בחירה ידנית: הצבעים שנבחרו בבורר.' },
      ...e.cols.map((c, i) => ({ ...T, key: k(`C${i + 1}`), type: 'color', label: `${n}: ${c.label}`, def: c.def, help: 'הצבע של המשחק מסומן מראש. בחירה בצבע אחר עוברת לבחירה ידנית (הגוון מוחלף; הרוויה והבהירות נלקחות מהבחירה).' })),
    );
  }
  return out;
}

// ---------------------------------------------------------------- the timeline rows (one axis each)
export const AXES = [
  { id: 'p', label: 'עוצמת המכה', from: 'pFrom', to: 'pTo' },
  { id: 'f', label: 'מילוי הריקוד', from: 'fFrom', to: 'fTo' },
  { id: 'k', label: 'התקדמות K.O.', from: 'kFrom', to: 'kTo' },
];
/** Timing-tab rows of the effects on axis `id` ('p' power, 'f' dance fill, 'k' K.O. progress), in table order. */
export const effectTimelineRows = (id) => { const a = AXES.find((x) => x.id === id); return EFFECTS.map((e) => ({ label: e.name, from: kk(e.key, a.from), to: kk(e.key, a.to), on: kk(e.key, 'on'), color: e.color, of: 'fight' })); };

// ---------------------------------------------------------------- the model
export const KO_HOLD_SEC = 1.5; // a full K.O. bar holds this long (the strip shows it), then the bar starts again from 0 as in the game
/** Rust parity of the follower: meter.rs full-strip (the same maths as ActivityMeter.advance, test/fight_fx_check.mjs compares them frame by frame). */
export class FightState {
  constructor(style = {}, consts = {}) {
    this.full = 0; this.since = Infinity; this.ko = 0; this.koHold = 0; this.quiet = 99;
    this.counts = Object.fromEntries(EFFECTS.map((e) => [e.key, 0]));
    this.rows = fxRowsOf({}); this.maxExtra = MAX_EXTRA_DEFAULT; this.park = {};
    this.setStyle(style, consts);
  }
  /** style: { fullSec, fullDrainSec, fullMinLit }; consts: { fullPower, fullHoldSec, koBar, koDecay }; park: { fillOn, fill, koOn, ko }; rows / maxExtra: the table. */
  setStyle(style, consts, { rows, maxExtra, park } = {}) {
    const cl = (x, lo, hi, d) => Math.min(hi, Math.max(lo, num(x, d))); // meter.js clampedStyle
    this.style = { fullSec: cl(style.fullSec, 0.5, 30, 3), fullDrainSec: cl(style.fullDrainSec, 1.5, 30, 4), fullMinLit: cl(style.fullMinLit, 0, 1, 0.6) };
    this.c = { fullPower: num(consts.fullPower, 30), fullHoldSec: num(consts.fullHoldSec, 1.25), koBar: Math.max(1, num(consts.koBar, 1000)), koDecay: Math.max(0, num(consts.koDecay, 0)) };
    if (rows) { // a row switched off, or whose N changed, starts counting afresh
      for (const r of rows) { const o = this.rows.find((x) => x.key === r.key); if (!r.on || (o && o.every !== r.every)) this.counts[r.key] = 0; }
      this.rows = rows;
    }
    if (maxExtra != null) this.maxExtra = maxExtra;
    if (park) this.park = park;
  }
  /** Palette weights: always the scene's own (the theme meter is gone). */
  get palette() { return [0, 0]; }
  /** How far the beat dance grows into the background 0..1: the follower through a smoothstep (meter.js `background`). */
  get background() { const x = Math.min(1, Math.max(0, this.full)); return x * x * (3 - 2 * x); }

  /** Which rows a punch of `power` (0..100) fires now, as indexes into this.rows; with `commit` the every-Nth counters move on (a preview leaves them). */
  plan(power, commit) {
    const eligible = [], counts = { ...this.counts };
    for (const r of this.rows) if (!r.on) counts[r.key] = 0; // a row that is off starts counting from zero when it is switched on
    const valid = typeof power === 'number' && !Number.isNaN(power), p = valid ? Math.min(100, Math.max(0, power)) : 0; // +-Infinity clamp; NaN / garbage = no punch
    for (let i = 0; i < this.rows.length && valid; i++) {
      const r = this.rows[i];
      if (!r.on || p < r.pFrom || p > r.pTo || this.full < r.fFrom || this.full > r.fTo || this.ko < r.kFrom || this.ko > r.kTo) continue;
      counts[r.key] += 1;
      if (counts[r.key] >= r.every) eligible.push(i);
    }
    const fired = eligible.slice(0, Math.max(0, this.maxExtra));
    for (const i of fired) counts[this.rows[i].key] = 0;
    if (commit) this.counts = counts;
    return fired;
  }
  /** One punch: `power` 0..100 as the gates see it, `intensity` the scored intensity (feeds the follower exactly as before), `points` the scored points
   *  (the K.O. bar), `scene` for the colours. Returns the accents to play: [{ preset, tier, kind, gain, fx, cols }]. The gates see the state as the punch lands. */
  punch(power, { intensity = power, points = 0, scene = 'inferno' } = {}) {
    const out = this.plan(power, true).map((i) => {
      const r = this.rows[i], e = EFFECTS.find((x) => x.key === r.key);
      return { preset: e.preset, tier: e.tier, kind: e.kind, gain: e.base * r.gain, fx: e.key, cols: colsOf(r, scene) };
    });
    const p = Math.min(100, Math.max(0, num(intensity, 0)));
    if (p >= this.c.fullPower) this.since = 0;
    if (!this.park.koOn && this.koHold <= 0 && Number.isFinite(points)) {
      this.ko += Math.max(0, points) / this.c.koBar; this.quiet = 0;
      if (this.ko >= 1) { this.ko = 1; this.koHold = KO_HOLD_SEC; }
    }
    return out;
  }
  /** One effect fired by hand ("נסה"): ignores every gate and counter. */
  fire(key, scene = 'inferno') {
    const e = EFFECTS.find((x) => x.key === key), r = this.rows.find((x) => x.key === key);
    return e ? { preset: e.preset, tier: e.tier, kind: e.kind, gain: e.base * r.gain, fx: e.key, cols: colsOf(r, scene) } : null;
  }
  advance(dt) {
    dt = Number.isFinite(dt) ? Math.max(0, dt) : 0;
    const s = this.style, c = this.c;
    this.since += dt;
    this.full = this.since <= c.fullHoldSec ? Math.min(1, this.full + dt / s.fullSec) : Math.max(0, this.full - dt / Math.max(0.25, s.fullDrainSec - c.fullHoldSec));
    if (this.park.fillOn) this.full = Math.min(1, Math.max(0, num(this.park.fill, 0))); // parked: no rise, no drain
    if (this.park.koOn) { this.ko = Math.min(1, Math.max(0, num(this.park.ko, 0))); this.koHold = 0; return; }
    this.quiet += dt;
    if (this.koHold > 0) { this.koHold -= dt; if (this.koHold <= 0) { this.koHold = 0; this.ko = 0; } } // the K.O. bar: full holds, then restarts
    else if (c.koDecay > 0 && this.quiet > 1) this.ko = Math.max(0, this.ko - (c.koDecay * dt) / c.koBar);
  }
}

/** The A side (Rust) keeps today's game with its meter: only the full-strip keys are forwarded, so its dance follows the same knobs. */
export const rustMeterCfgOf = (p) => ({ fullstrip_sec: p.fullSec, fullstrip_drain_sec: p.fullDrainSec, fullstrip_min_lit: p.fullMinLit });
