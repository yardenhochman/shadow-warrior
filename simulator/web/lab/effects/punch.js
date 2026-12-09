// The whole punch as the strip shows it in FIGHT (Yarden 6.12): every layer of one punch together, composed as the game composes them (brain-rs
// fight_fx.rs + brainleds.js + meter.rs), so you see how the layers sit on each other:
//   1. the beat dance under everything (fight.js), DUCKED to `duck` (0.1) while the punch plays - flash + two climbs + 80 ms - then back over 0.25 s,
//      ducking less while the dance fills the strip (meter::duck_with);
//   2. the impact FLASH takes the whole frame over while it holds (flash.js); after it the strong / festive ECHOES are added to the frame;
//   3. the RISE, the SPARKS at its top and the timing SEGMENT (rise.js), added (look "game") or drawn over the dance as one solid run (look "lab");
//   4. the FIGHT tab's effects table (tierfx.js: the rows that are on and whose gates the punch meets) added over everything.
// With the switch `v2` ON (default, Yarden 7.12) it composes the new punch instead of the layers above: punchv2.js, and renderV2 at the end of this file.
// It composes the OTHER proto files, so every number of those tabs (colours, ranges, thresholds) shows here too; the params below are only what the
// composition adds: which layers play, for which punch powers, and the duck. test/punch_check.mjs compares it with the wasm build.
import { clamp, riseUpSec } from '../fxlib.js';
import { duckWith } from '../meter.js';
import { beatPhaseAt, BEAT_STYLE } from '../../js/beatlayer.js';
import { effectTimelineRows } from '../fightfx.js';
import { PARAMS as V2_PARAMS, fullAmt, kickAt, shapeDance, flashAt, flashOwners, kindOf, addRings, addWave, trace, danceAt, capDance, danceOnBeat } from '../punchv2.js';
const G_L = 'שכבות המכה', G_D = 'עמעום הריקוד בזמן המכה';

export const meta = { title: 'מכה: כל מה שקורה כשמכים בשק', strips: 5, fold: 'max', seqSec: 2.2,
  note: 'כל מה שקורה כשמכים בשק, על פס חשוך ובלי ריקוד מאחורי המכה: הבזק הפגיעה שולט בכל הפס; אחריו הדהודים, עמוד עלייה וירידה עם ניצוצות ופס תזמון; ומעל הכול האפקטים הנוספים שהודלקו בטבלה. כל שכבה בשורה משלה, והאפקטים הנוספים מתחתיהן. הריקוד, הגדילה שלו והעמעום שלו בלשונית "ריקוד"; הכול יחד כמו במשחק: "FIGHT יחד".',
  buttons: '"מכה" נותנת מכה בעוצמה שבסליידר (חזקה מ-75, חגיגית מ-40); "זמן מאז המכה" עובר על הרצף פריים אחרי פריים; כל מכה מזינה גם את מילוי הריקוד (למטה).',
  axes: null, timeline: null };
const LAYER_ROWS = [
  { label: 'ריקוד מעומעם', from: 'duckFrom', to: 'duckTo', on: 'dance', color: '#ffb000' },
  { label: 'הבזק והדהודים', from: 'flashFrom', to: 'flashTo', on: 'flash', color: '#fff2d9' },
  { label: 'עלייה, ניצוצות, פס תזמון', from: 'riseFrom', to: 'riseTo', on: 'rise', color: '#ff8a3d' },
];
// the timing tab: the layers on the punch power, and the FIGHT tab's effect rows (their params live there) on power / dance fill
meta.axes = [
  { id: 'p', max: 100, ticks: [0, 25, 50, 75, 100], fmt: (v) => String(Math.round(v)), label: 'עוצמת המכה (power)', at: (s) => s.punches[s.punches.length - 1]?.power ?? s.drivePower, pointText: '100', rows: [...LAYER_ROWS, ...effectTimelineRows('p')] },
  { id: 'f', max: 1, ticks: [0, 0.25, 0.5, 0.75, 1], fmt: (v) => `${Math.round(v * 100)}%`, label: 'מילוי הריקוד', at: (s) => s.fight?.full ?? 0, rows: effectTimelineRows('f') },
];
meta.timeline = meta.axes[0].rows;
export const params = [
  { group: G_L, key: 'dance', label: 'ריקוד מתחת למכה (dance)', min: 0, max: 1, step: 1, def: 1, names: ['כבוי', 'דולק'],
    help: 'דולק = הריקוד מתחת למכה ("FIGHT יחד"); כבוי = רק שכבות המכה על רקע חשוך (לשונית "מכה"). הלשוניות קובעות אותו בעצמן, הערך השמור לא משתנה.' },
  { group: G_L, key: 'flash', label: 'הבזק והדהודים (flash)', min: 0, max: 1, step: 1, def: 1, names: ['כבוי', 'דולק'], help: 'ההבזק השולט בפס וההדהודים (שורות "הבזק" ו"הדהודים" בלשונית "מכה").' },
  { group: G_L, key: 'flashFrom', label: 'ההבזק מעוצמה', min: 0, max: 100, step: 1, def: 0, help: 'מתחת לעוצמה הזאת השכבה לא מנגנת בכלל כאן. במשחק: לכל מכה יש הבזק (0).' },
  { group: G_L, key: 'flashTo', label: 'ההבזק עד עוצמה (100 = בלי גבול)', min: 0, max: 100, step: 1, def: 100 },
  { group: G_L, key: 'rise', label: 'עלייה, ניצוצות ופס תזמון (rise)', min: 0, max: 1, step: 1, def: 1, names: ['כבוי', 'דולק'], help: 'שורות "עמוד העלייה", "ניצוצות" ו"פס תזמון" בלשונית "מכה".' },
  { group: G_L, key: 'riseFrom', label: 'העלייה מעוצמה', min: 0, max: 100, step: 1, def: 0 },
  { group: G_L, key: 'riseTo', label: 'העלייה עד עוצמה (100 = בלי גבול)', min: 0, max: 100, step: 1, def: 100 },
  { group: G_L, key: 'ring', label: 'טבעת לבנה (ring)', min: 0, max: 1, step: 1, def: 1, names: ['כבוי', 'דולק'], help: 'השורה "טבעת לבנה" בלשונית "מכה". היא עצמה כבויה עד שמדליקים אותה (בבורר "צורת העלייה").' },
  { group: G_L, key: 'tier', label: 'אפקטי הטבלה (tierfx)', min: 0, max: 1, step: 1, def: 1, names: ['כבוי', 'דולק'], help: 'האפקטים הנוספים שהודלקו בטבלה, בלשונית "מכה" (שם מגדירים מתי כל אחד נכנס).' },
  { group: G_D, key: 'duck', label: 'עמעום הריקוד בזמן מכה (duck)', min: 0, max: 1, step: 0.05, def: 0.1, when: (p) => p.dance >= 1,
    help: 'כמה מהריקוד נשאר בזמן שההבזק והעלייה מתנגנים: 0.1 = 10% (כמעט כבוי), 1 = בלי עמעום. במשחק: 0.1.' },
  { group: G_D, key: 'duckPad', label: 'שניות עמעום נוספות אחרי העלייה', min: 0, max: 0.5, step: 0.01, def: 0.08, when: (p) => p.dance >= 1, help: 'העמעום נמשך הבזק + שתי עליות + הזמן הזה (base_punch_sec + 0.08). במשחק: 0.08.' },
  { group: G_D, key: 'duckRecover', label: 'שניות חזרת הריקוד (0.25 במשחק)', min: 0.02, max: 1, step: 0.01, def: 0.25, when: (p) => p.dance >= 1, help: 'כמה זמן לוקח לריקוד לחזור לבהירות מלאה אחרי המכה.' },
  { group: G_D, key: 'duckFrom', label: 'מעומעם מעוצמה', min: 0, max: 100, step: 1, def: 0, when: (p) => p.dance >= 1, help: 'מכה חלשה מזה לא מעממת את הריקוד. במשחק: כל מכה מעממת (0).' },
  { group: G_D, key: 'duckTo', label: 'מעומעם עד עוצמה (100 = בלי גבול)', min: 0, max: 100, step: 1, def: 100, when: (p) => p.dance >= 1 },
  ...V2_PARAMS,   // Punch v2 (Yarden 7.12, punchv2.js): the new punch; the switch `v2` off = everything above, exactly as before
];

const inRange = (pu, from, to) => !pu || (pu.power ?? pu.intensity) >= from && (pu.power ?? pu.intensity) <= to;
/** The dance's factor at `t` under the punch `last` (1 = untouched): `p.duck` while the flash + two climbs + pad play, then back to 1 over p.duckRecover. `fl` = the flash params (its length). Used by the ריקוד tab too. */
export function duckAt(t, last, p, fl = {}) {
  if (!last || !inRange(last, p.duckFrom, p.duckTo)) return 1;
  const k = clamp(last.intensity / 100, 0, 1), until = last.t + (fl.ms ?? 130) / 1000 + 2 * riseUpSec(k) + p.duckPad, left = until - t;
  return left > 0 ? p.duck : Math.min(1, p.duck + ((1 - p.duck) * -left) / p.duckRecover);
}

export function render(t, inp, out) {
  if (inp.p.v2 >= 1) { renderV2(t, inp, out); return; }
  const dbg = {};
  renderV1(t, inp, out, dbg);
  trace(inp.col ?? 0, out, dbg.D, inp.p.dance >= 1);   // for the readout only (punchv2.js): no pixel of `out` is touched
}

function renderV1(t, inp, out, dbg) {
  const p = inp.p, last = inp.punches[inp.punches.length - 1], fl = inp.paramsOf?.('flash') ?? {}, rp = inp.paramsOf?.('rise') ?? {};
  const doFlash = p.flash >= 1 && inRange(last, p.flashFrom, p.flashTo), doRise = p.rise >= 1 && inRange(last, p.riseFrom, p.riseTo);
  const fc = doFlash ? inp.sub('flash', t, out, { probe: true }) : null;
  if (fc) { for (let i = 0; i < inp.n; i++) { out[i * 3] = fc[0]; out[i * 3 + 1] = fc[1]; out[i * 3 + 2] = fc[2]; } inp.sub('rise', t, null); inp.sub('ring', t, null);
    { const dd = new Float32Array(out.length); inp.sub('fight', t, dd); if (p.dance >= 1) { const k = duckWith(duckAt(t, last, p, fl), inp.fight?.background ?? 0); dbg.D = dd.map((v) => v * k); } }   // the dance's own light under the takeover (readout only)
    // the table's effects keep their clock under the takeover too (the game's accent layer runs every frame and only the output is replaced): called first
    // after the flash, the heat ring took its start (punch time + flash + rise top) from the first frame it saw and began 130 ms late
    if (!(inp.opts?.accents === 0 || p.tier < 1)) inp.sub('tierfx', t, null);
    return; }
  if (p.dance >= 1) {
    let duck = duckAt(t, last, p, fl);
    const tmp = new Float32Array(out.length);
    inp.sub('fight', t, tmp, { noAccents: true });
    duck = duckWith(duck, inp.fight?.background ?? 0);
    for (let i = 0; i < out.length; i++) out[i] += tmp[i] * duck;
    dbg.D = Float32Array.from(out);
  }
  if (doFlash) inp.sub('flash', t, out);   // the echoes: a light added to the frame (the takeover case returned above)
  const r = new Float32Array(out.length);
  inp.sub('rise', t, r);
  if (doRise) {
    if (rp.look >= 1) for (let i = 0; i < out.length; i++) out[i] += r[i];   // the game's column is added to the frame
    else for (let i = 0; i < inp.n; i++) if (r[i * 3] + r[i * 3 + 1] + r[i * 3 + 2] > 0) { out[i * 3] = r[i * 3]; out[i * 3 + 1] = r[i * 3 + 1]; out[i * 3 + 2] = r[i * 3 + 2]; }   // the lab's solid run
  }
  if (p.ring >= 1) {   // the white ring (ring.js): added over the dance AND the rise column, only where it lights (off: no pixel is touched)
    const g = new Float32Array(out.length);
    inp.sub('ring', t, g);
    for (let i = 0; i < out.length; i++) if (g[i] > 0) out[i] = Math.min(1, out[i] + g[i]);
  }
  if (inp.opts?.accents === 0 || p.tier < 1) return; // called from the FIGHT tab with its tier effects switched off, or off here
  const x = new Float32Array(out.length); // the table's effects, added over everything (accent layer, Blend::Add)
  inp.sub('tierfx', t, x);
  for (let i = 0; i < out.length; i++) out[i] = Math.min(1, out[i] + x[i]);
}

/** Punch v2 (Yarden 7.12, punchv2.js): the dance with its kick (and dimmed when the meter is full), the one white flash over it for ~90 ms at most, the rings / the combo wave
 *  added through it, the table's effects over everything. No ducking, no falling layer; `v2DescCol` / `v2DescRing` / `v2DescSeg` bring the old falling parts back one by one. */
function renderV2(t, inp, out) {
  const p = inp.p, n = inp.n, fp = inp.paramsOf?.('flash') ?? {}, pun = inp.punches, full = fullAmt(p, inp.fight?.background ?? 0);
  const dance = danceAt(t, pun, p, fp);   // the dance level the rings leave (Yarden 9.12, third round): the dance lives under it for v2DanceHold s
  let D = null;
  if (p.dance >= 1) {   // the beat dance under everything: kicked by the punches, dimmed a little at a full meter, cut above the dance level
    const tmp = new Float32Array(out.length);
    inp.sub('fight', t, tmp, { noAccents: true, v2Dance: dance });
    D = shapeDance(tmp, n, kickAt(t, pun, p, fp), p.v2FullDim * full);
    // the cut bounces with the beat (9.12 fourth round): the level less the beat's drop (the same BeatLayer phase the sim and the brain use)
    const g = inp.beat?.grid;
    capDance(D, n, danceOnBeat(dance, p, beatPhaseAt(g?.beats, inp.beat?.t ?? t, BEAT_STYLE.latency)));
    for (let i = 0; i < out.length; i++) out[i] += D[i];
  }
  if (p.flash >= 1) {   // the flash: white at `level` over the whole strip, crossfaded away; the strongest one of the recent punches
    let best = null; const own = flashOwners(pun, p, fp);
    for (const pu of pun) { if (!own.has(pu)) continue; const f = flashAt(t, pu, kindOf(pu, p, fp), p, fp, full); if (f && (!best || f.alpha * f.level > best.alpha * best.level)) best = f; }
    if (best) { const a = best.alpha, w = best.level * a; for (let i = 0; i < out.length; i++) out[i] = out[i] * (1 - a) + w; }
  }
  if (p.rise >= 1) {   // the white rings (medium / strong / on the beat) and the combo's wave, added over the dance
    for (const pu of pun) {
      if (t - pu.t > 2) continue;
      const kind = kindOf(pu, p, fp);
      if (p.ring >= 1) addRings(out, n, t, pu, kind, p, fp);
      addWave(out, n, t, pu, kind, p, inp.scene);
    }
    for (let i = 0; i < out.length; i++) if (out[i] > 1) out[i] = 1;
    if (p.v2DescCol >= 1 || p.v2DescSeg >= 1) {   // the old falling parts, one switch each: the rise column (it falls back) and the timing segment (it falls from the top)
      const r = new Float32Array(out.length), rp = inp.paramsOf?.('rise') ?? {};
      inp.sub('rise', t, r, { pOver: { colOn: p.v2DescCol >= 1 ? 1 : 0, segment: p.v2DescSeg >= 1 ? 1 : 0, sparkOn: 0 } });
      if (rp.look >= 1) for (let i = 0; i < out.length; i++) out[i] = Math.min(1, out[i] + r[i]);
      else for (let i = 0; i < inp.n; i++) if (r[i * 3] + r[i * 3 + 1] + r[i * 3 + 2] > 0) { out[i * 3] = r[i * 3]; out[i * 3 + 1] = r[i * 3 + 1]; out[i * 3 + 2] = r[i * 3 + 2]; }
    }
    if (p.v2DescRing >= 1) {   // the old white ring (ring.js): it rises and comes back down
      const g = new Float32Array(out.length);
      inp.sub('ring', t, g, { pOver: { ringOn: 1 } });
      for (let i = 0; i < out.length; i++) if (g[i] > 0) out[i] = Math.min(1, out[i] + g[i]);
    }
  }
  if (p.v2DescTable >= 1 && !(inp.opts?.accents === 0 || p.tier < 1)) {   // the table's effects (the heat ring's lower half moves down: off by default in v2), added over everything as before
    const x = new Float32Array(out.length);
    inp.sub('tierfx', t, x);
    for (let i = 0; i < out.length; i++) out[i] = Math.min(1, out[i] + x[i]);
  }
  trace(inp.col ?? 0, out, D, p.dance >= 1);
}
