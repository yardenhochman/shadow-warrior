// Punch v2 (lab proto, Yarden 7.12): "the white flash is over the top and will dazzle players, and when the meter is full the beat dance is almost invisible".
// A plain helper module (not an effect file: effects/punch.js calls it when its "Punch v2" switch is on; the lab's tests and the readout import it too).
//
// Principle: a punch owns the WHOLE strip for at most ~90 ms (the flash). After that it lives on THROUGH the dance, not on top of it, and at any
// moment only ONE layer may cover the whole strip. Everything is decided by the punch (its power, its place in a streak, whether it landed on the beat),
// never at random, so the same kind of punch always gives the same frames. All functions are pure in (time, punches, params), no state.
//   1. FLASH: white, crossfaded over the dance, `v2Hold` ms hold + `v2Fade` ms fade, brightness from `v2Low` (weak) to `v2High` (the hardest), never 1.0.
//   2. RING: no whole-strip echoes; a thin white band climbs the strip (the dance shows above and below it) and fades out AT THE TOP: nothing falls.
//   3. DANCE KICK: instead of ducking the dance, its brightness and height jump for `v2KickMs` and decay, scaled by the punch.
//   4. FULL METER: the flash drops to `v2Low` and the full column dims by `v2FullDim`, so the dance shows through.
//   5. VARIETY: weak = short dim flash + small kick; medium = flash + one ring; strong = brighter flash + faster, thicker ring + big kick;
//      on the beat = two rings from both ends that meet in the middle; combo (every N-th punch of a streak) = a wave in the scene's colour, no white.
//   6. NO DESCENT: the falling rise column, the white ring's way back down and the falling timing segment are off; each has its own switch.
import { clamp, smooth, riseColour } from './fxlib.js';

export const KINDS = ['weak', 'medium', 'strong', 'beat', 'combo'];
const G = {
  on: 'Punch v2', flash: 'Punch v2: הבזק', ring: 'Punch v2: טבעת', dance: 'Punch v2: גובה הריקוד אחרי הטבעת', kick: 'Punch v2: בעיטת ריקוד', full: 'Punch v2: מד מלא',
  beat: 'Punch v2: על הביט', combo: 'Punch v2: קומבו', desc: 'Punch v2: ירידה (כבויה)',
};
const W = (p) => p.v2 >= 1;   // the `when` of every v2 param: shown only while the switch is on
/** The v2 params, spread into effects/punch.js `params` (stored under swlab:p:punch). Defaults are the approved design (7.12). */
export const PARAMS = [
  { group: G.on, key: 'v2', label: 'Punch v2 (מכה חדשה)', min: 0, max: 1, step: 1, def: 1, names: ['כבוי: המכה כמו קודם', 'דולק: המכה החדשה'],
    help: 'דולק = המכה החדשה: הבזק קצר ועמום, טבעת שעולה דרך הריקוד, בעיטה לריקוד ואין ירידה. כבוי = בדיוק המראה שהיה (שום ערך שמור לא משתנה). רק במעבדה, עדיין לא במשחק.' },
  { group: G.flash, key: 'v2Hold', label: 'אחיזת ההבזק, מ״ש (flash hold)', min: 20, max: 80, step: 5, def: 60, when: W, help: 'כמה זמן ההבזק שולט בכל הפס בבהירות מלאה. מקסימום 80, ועם הדעיכה (עד 40) ההבזק לא עובר 120 מ״ש; בברירת המחדל כ-90. מכה שנוחתת בתוך הבזק קודם לא פותחת הבזק חדש.' },
  { group: G.flash, key: 'v2Fade', label: 'דעיכת ההבזק, מ״ש (flash fade)', min: 0, max: 40, step: 5, def: 30, when: W, help: 'כמה זמן ההבזק נמוג אל הריקוד אחרי האחיזה (עד 40).' },
  { group: G.flash, key: 'v2Low', label: 'בהירות הבזק חלשה (flash low)', min: 0.05, max: 0.9, step: 0.01, def: 0.35, when: W, help: 'בהירות ההבזק של המכה הכי חלשה, וגם בפס מלא. לעולם לא 1.0.' },
  { group: G.flash, key: 'v2High', label: 'בהירות הבזק חזקה (flash high)', min: 0.05, max: 0.9, step: 0.01, def: 0.68, when: W, help: 'בהירות ההבזק של המכה הכי חזקה. מקסימום 0.9, כדי שלא יסנוור.' },
  { group: G.flash, key: 'v2WeakLen', label: 'אורך הבזק במכה חלשה, % (weak flash length)', min: 20, max: 100, step: 5, def: 60, when: W, help: 'מכה חלשה מבזיקה קצר יותר: האחוז הזה מהאחיזה ומהדעיכה.' },
  { group: G.ring, key: 'v2Thick', label: 'עובי הטבעת, נורות (ring thickness)', min: 1, max: 10, step: 0.5, def: 3, when: W, help: 'כמה נורות רחבה הטבעת הלבנה (בכל עוצמה).' },
  { group: G.ring, key: 'v2Level', label: 'בהירות הטבעת (ring level)', min: 0.1, max: 1, step: 0.05, def: 0.9, when: W, help: 'בהירות הטבעת הלבנה, מתווספת מעל הריקוד. הטבעת פס דק שבהיר יותר מההבזק (0.35 עד 0.68), ואפשר להנמיך אותה.' },
  { group: G.ring, key: 'v2Trail', label: 'אורך הזנב, נורות (ring trail)', min: 0, max: 40, step: 1, def: 8, when: W, help: 'זנב דועך מתחת לטבעת בזמן העלייה. 0 = בלי זנב.' },
  { group: G.ring, key: 'v2RingFade', label: 'דעיכה בראש, מ״ש (ring fade at the top)', min: 20, max: 600, step: 10, def: 140, when: W, help: 'באמצע הפס (סוף העלייה) הטבעת נשארת במקומה ונמוגה. היא לא יורדת בחזרה.' },
  { group: G.ring, key: 'v2Height', label: 'גובה העלייה × (ring height)', min: 0.3, max: 1.2, step: 0.05, def: 1, when: W, help: 'מכפיל את הגובה שהטבעת מגיעה אליו, בכל עוצמה. 1 = הגובה של עוצמת המכה (בין "גובה הטבעת במכה החלשה" ל"במכה הכי חזקה").' },
  { group: G.ring, key: 'v2RingLo', label: 'גובה הטבעת במכה החלשה (ring height, weakest)', min: 0.1, max: 1, step: 0.01, def: 0.4, when: W, help: 'עד איפה (חלק מהפס) עולה הטבעת של המכה הכי חלשה שנספרת (עוצמה 20). מכה חזקה יותר עולה גבוה יותר, בקו ישר עד "במכה הכי חזקה". 0.4 = 40% מהפס (10.12, היה 0.3: אחרי מכות חלשות הפס נראה חשוך מדי).' },
  { group: G.ring, key: 'v2RingHi', label: 'גובה הטבעת במכה הכי חזקה (ring height, power 100)', min: 0.1, max: 1, step: 0.01, def: 0.85, when: W, help: 'עד איפה עולה הטבעת של מכה בעוצמה 100. 0.85 = הריקוד אף פעם לא ממלא את כל הפס.' },
  { group: G.dance, key: 'v2DanceHold', label: 'כמה זמן הריקוד נשאר מתחת לטבעת, שניות (dance hold)', min: 0, max: 30, step: 0.5, def: 5, when: W, help: 'כשהטבעת מגיעה לגובה שלה, הריקוד חי מתחתיו (נח קצת מתחת, הביטים לא עוברים אותו) כל כך הרבה שניות מהרגע שהטבעת הגיעה. מכה חלשה אחרי חזקה לא מורידה אותו עד שהזמן של החזקה נגמר.' },
  { group: G.dance, key: 'v2DanceEase', label: 'ירידה חזרה לריקוד הרגיל, שניות (dance ease)', min: 0.1, max: 5, step: 0.1, def: 1, when: W, help: 'אחרי הזמן הזה הריקוד יורד בעדינות לריקוד של FIGHT בלי מכות.' },
  { group: G.dance, key: 'v2DanceGap', label: 'כמה מתחת לטבעת הריקוד נח בין הביטים (dance gap)', min: 0, max: 0.5, step: 0.01, def: 0.2, when: W, help: 'חלק מהפס: בין הביטים הריקוד נח כל כך מתחת לגובה של הטבעת, ובכל ביט קופץ עד הגובה עצמו (ולא מעליו). 0.2 = במכה הכי חזקה נח ב-0.65 וקופץ ל-0.85; בגובה נמוך לכל היותר חצי מהגובה (0.30 נח ב-0.15; המכה הכי חלשה, 0.40, נחה ב-0.20).' },
  { group: G.kick, key: 'v2KickSize', label: 'גודל הבעיטה (kick size)', min: 0, max: 2, step: 0.05, def: 0.6, when: W, help: 'כמה הריקוד מתבהר ומתגבה ברגע המכה (0 = בלי בעיטה). מכה חזקה נותנת את הבעיטה המלאה, חלשה כ-40% ממנה.' },
  { group: G.kick, key: 'v2KickMs', label: 'אורך הבעיטה, מ״ש (kick length)', min: 50, max: 1000, step: 10, def: 300, when: W, help: 'כמה זמן הבעיטה דועכת בחזרה לריקוד הרגיל.' },
  { group: G.full, key: 'v2FullFrom', label: 'מד נחשב מלא מ- (full from)', min: 0.3, max: 1, step: 0.05, def: 0.8, when: W, help: 'מילוי הריקוד מהרמה הזאת ומעלה: ההבזק יורד לבהירות החלשה והעמוד מעומעם.' },
  { group: G.full, key: 'v2FullDim', label: 'עמעום העמוד המלא (full column dim)', min: 0, max: 0.8, step: 0.05, def: 0.2, when: W, help: 'כמה מהריקוד המלא מעומעם כשהמד מלא, כדי שהריקוד ייראה מבעד למכה. 0 = בלי עמעום.' },
  { group: G.beat, key: 'v2BeatMs', label: 'זמן עד המפגש באמצע, מ״ש (meet time)', min: 100, max: 800, step: 10, def: 300, when: W, help: 'כמה זמן הטבעת עולה מהתחתית עד גובהה, בכל מכה (בינונית וחזקה). במכה על הביט: שתי טבעות, אחת מכל קצה, נפגשות באמצע הפס בזמן הזה.' },
  { group: G.beat, key: 'v2BeatWin', label: 'חלון "על הביט", מ״ש (beat window)', min: 0, max: 200, step: 5, def: 0, when: W, help: 'מכה שנוחתת עד כמה מ״ש מביט של שיר שמתנגן באמת נחשבת "על הביט" אוטומטית (בלי ניגון: רק הכפתור "על הביט"). 0 = אף פעם לא אוטומטית: רק הכפתור "על הביט" במעבדה (במשחק עצמו אין כפתור, אז 0 = בלי מכה על הביט).' },
  { group: G.combo, key: 'v2ComboN', label: 'כל מכה מספר N ברצף (combo every N)', min: 2, max: 12, step: 1, def: 5, when: W, help: 'כל N-ית מכה ברצף היא קומבו: גל בצבע הסצנה לאורך כל הפס, בלי לבן.' },
  { group: G.combo, key: 'v2ComboGap', label: 'רווח מקסימלי ברצף, שניות (streak gap)', min: 0.3, max: 3, step: 0.1, def: 1.2, when: W, help: 'מכה שבאה אחרי יותר מהזמן הזה מהקודמת פותחת רצף חדש.' },
  { group: G.combo, key: 'v2WaveMs', label: 'זמן הגל, מ״ש (wave time)', min: 150, max: 1500, step: 10, def: 500, when: W, help: 'כמה זמן לוקח לגל לעבור את כל הפס.' },
  { group: G.combo, key: 'v2WaveWidth', label: 'רוחב הגל, נורות (wave width)', min: 6, max: 90, step: 1, def: 40, when: W },
  { group: G.combo, key: 'v2WaveLevel', label: 'בהירות הגל (wave level)', min: 0.1, max: 1, step: 0.05, def: 0.9, when: W },
  { group: G.desc, key: 'v2DescCol', label: 'עמוד העלייה הישן שעולה ויורד (old rise column)', min: 0, max: 1, step: 1, def: 0, names: ['כבוי', 'דולק'], when: W, help: 'הירידה 1 (עמוד): העמוד שעולה ואז יורד חזרה. ב-Punch v2 כבוי (הטבעת באה במקומו).' },
  { group: G.desc, key: 'v2DescRing', label: 'הטבעת הלבנה הישנה שחוזרת למטה (old ring fall)', min: 0, max: 1, step: 1, def: 0, names: ['כבוי', 'דולק'], when: W, help: 'הירידה 2 (טבעת): הטבעת של השורה "טבעת לבנה" יורדת בחזרה אחרי העלייה (גם אם מופעלת, הטבעת החדשה לא יורדת).' },
  { group: G.desc, key: 'v2DescTable', label: 'כל טבלת האפקטים, לא רק ירידה (whole effects table, e.g. the heat ring)', min: 0, max: 1, step: 1, def: 0, names: ['כבוי', 'דולק'], when: W, help: 'הירידה 3 (טבלה): מדליק או מכבה את כל טבלת האפקטים, לא רק תנועה כלפי מטה: כל האפקטים שהודלקו בה (למשל טבעת החום, שחציה התחתון זז למטה). ב-Punch v2 כבויים כברירת מחדל, כדי שאף דבר לא ירד.' },
  { group: G.desc, key: 'v2DescSeg', label: 'פס התזמון הנופל (falling timing segment)', min: 0, max: 1, step: 1, def: 0, names: ['כבוי', 'דולק'], when: W, help: 'הירידה 4 (פס תזמון): הפס התכלכל שיורד מהראש ל-LED 0 ונותן בונוס תזמון.' },
];
export const KEYS = PARAMS.map((d) => d.key);
export const GROUPS = Object.values(G);

// ---------------------------------------------------------------- the punch's kind
/** weak / medium / strong by power (the thresholds are the flash params': festiveFrom 40, strongFrom 75). */
export function powerKind(pu, fp = {}) {
  const pw = pu.power ?? pu.intensity ?? 0;
  return pw >= (fp.strongFrom ?? 75) ? 'strong' : pw >= (fp.festiveFrom ?? 40) ? 'medium' : 'weak';
}
/** The punch's kind: a forced one (the lab's buttons), else combo (every N-th punch of a streak), else on the beat, else by power. */
export function kindOf(pu, p, fp = {}) {
  if (pu.kind && KINDS.includes(pu.kind)) return pu.kind;
  if ((pu.streak ?? 0) >= 1 && pu.streak % Math.max(2, Math.round(p.v2ComboN)) === 0) return 'combo';
  if (pu.onBeat) return 'beat';
  return powerKind(pu, fp);
}
/** The streak position of a new punch at time t after `prev` (1 = starts a streak). */
export const streakOf = (prev, t, gapSec) => (prev && t - prev.t <= gapSec && t >= prev.t ? (prev.streak || 1) + 1 : 1);
/** Whether a punch at beat time `bt` lands within `winMs` of a beat of `grid` ({ beats: [s...] }). */
export function onBeatAt(grid, bt, winMs) {
  const b = grid?.beats; if (!b?.length || !(winMs > 0) || !Number.isFinite(bt)) return false;
  let lo = 0, hi = b.length - 1;
  while (lo < hi) { const m = (lo + hi) >> 1; if (b[m] < bt) lo = m + 1; else hi = m; }
  const d = Math.min(Math.abs(b[lo] - bt), lo > 0 ? Math.abs(b[lo - 1] - bt) : Infinity);
  return d * 1000 <= winMs;
}

// ---------------------------------------------------------------- the full meter
/** 0..1: how full the dance column is (inp.fight.background, the follower through its smoothstep) past `v2FullFrom`. */
export const fullAmt = (p, bg) => clamp((bg - p.v2FullFrom) / Math.max(1e-6, 1 - p.v2FullFrom), 0, 1);

// ---------------------------------------------------------------- 1. the flash
const hiOf = (p) => Math.max(p.v2Low, p.v2High);
/** { alpha, level } of the punch's flash at time t, or null: white at `level` fully over the dance for the hold, then crossfaded away (quadratic) over the fade. */
export function flashAt(t, pu, kind, p, fp, full) {
  if (kind === 'combo') return null;   // a combo has no white
  const base = powerKind(pu, fp), pw = pu.power ?? pu.intensity ?? 0, sf = fp.strongFrom ?? 75, ff = fp.festiveFrom ?? 40;
  const s = base === 'weak' ? 0 : base === 'medium' ? 0.2 + 0.3 * clamp((pw - ff) / Math.max(1, sf - ff), 0, 1) : 0.6 + 0.4 * clamp((pw - sf) / Math.max(1, 100 - sf), 0, 1);
  let level = p.v2Low + (hiOf(p) - p.v2Low) * s;
  level += (p.v2Low - level) * full;   // a full meter: the low flash
  const wk = base === 'weak' ? p.v2WeakLen / 100 : 1, hold = (p.v2Hold / 1000) * wk, fade = (p.v2Fade / 1000) * wk, a = t - pu.t;
  if (a < 0 || a >= hold + fade) return null;
  const alpha = a < hold || fade <= 0 ? 1 : (1 - (a - hold) / fade) ** 2;
  return { alpha, level, hold };
}
/** The punches whose flash really starts: one landing inside the flash window of an earlier flashing punch does not start a new flash (its ring / kick / kind still happen), so the whole-strip cover never restarts. */
export function flashOwners(punches, p, fp) {
  const own = new Set(); let end = -Infinity;
  for (const pu of [...punches].sort((a, b) => a.t - b.t)) {
    if (kindOf(pu, p, fp) === 'combo' || pu.t < end) continue;
    own.add(pu); end = pu.t + ((p.v2Hold + p.v2Fade) / 1000) * (powerKind(pu, fp) === 'weak' ? p.v2WeakLen / 100 : 1);
  }
  return own;
}
/** When (seconds after the punch) its ring starts: when the flash is over (hold + fade), so the ring never sits on the flash and nothing is brighter than the ring's level. */
export const ringStart = (pu, kind, p, fp) => ((p.v2Hold + p.v2Fade) / 1000) * (kind === 'combo' ? 0 : powerKind(pu, fp) === 'weak' ? p.v2WeakLen / 100 : 1);

// ---------------------------------------------------------------- 3. the dance kick (and 4. the full column's dimming)
const KICK_SCALE = { weak: 0.4, medium: 0.7, strong: 1, beat: 0.85, combo: 1 };
/** The kick's size now (0 = none): the biggest of the recent punches, size x kind x power, decaying quadratically over v2KickMs. */
export function kickAt(t, punches, p, fp) {
  let best = 0;
  for (const pu of punches) {
    const a = t - pu.t, len = p.v2KickMs / 1000; if (a < 0 || a >= len) continue;
    const k = clamp((pu.intensity ?? pu.power ?? 0) / 100, 0, 1), kind = kindOf(pu, p, fp);
    best = Math.max(best, p.v2KickSize * KICK_SCALE[kind] * (0.6 + 0.4 * k) * (1 - a / len) ** 2);
  }
  return best;
}
/** The dance frame `D` (RGB floats, LED 0 first) after the full column's dimming and the kick: brighter (x1 + kick) and taller (the pattern stretched upward by 1 + kick / 2). New array. */
export function shapeDance(D, n, kick, dim) {
  let S = D;
  if (kick > 1e-4) {
    const hs = 1 + 0.5 * kick; S = new Float32Array(D.length);
    for (let i = 0; i < n; i++) { const s = i / hs, i0 = Math.floor(s), f = s - i0, i1 = Math.min(n - 1, i0 + 1); for (let c = 0; c < 3; c++) S[i * 3 + c] = D[i0 * 3 + c] * (1 - f) + D[i1 * 3 + c] * f; }
  }
  const g = (1 - dim) * (1 + kick), out = new Float32Array(D.length);
  for (let i = 0; i < n; i++) {
    const r = S[i * 3] * g, gg = S[i * 3 + 1] * g, b = S[i * 3 + 2] * g, m = Math.max(r, gg, b), k = m > 1 ? 1 / m : 1;   // over 1: scale the pixel, keep its colour
    out[i * 3] = r * k; out[i * 3 + 1] = gg * k; out[i * 3 + 2] = b * k;
  }
  return out;
}

// ---------------------------------------------------------------- the ring's height and the dance level it leaves (Yarden 9.12, third round)
/** The share of the strip (of LED n - 1) a punch of scored intensity `i` rings up to: v2RingLo at the weakest counted punch (20) and below, v2RingHi at 100, linear
 *  between, times v2Height, at most 1 (led::punch_v2 PunchV2Look::ring_top). */
export const RING_POWER_LO = 20, DANCE_RISE_SEC = 0.15;
export function ringTop(p, i) {
  const u = clamp(((Number.isFinite(i) ? i : 0) - RING_POWER_LO) / (100 - RING_POWER_LO), 0, 1);
  return clamp((p.v2RingLo + (p.v2RingHi - p.v2RingLo) * u) * (p.v2Height ?? 1), 0, 1);
}
/** One hold's envelope `a` s after its ring arrived: a smoothstep up over DANCE_RISE_SEC, 1 until v2DanceHold s, a smoothstep down over v2DanceEase s. */
export function holdEnvelope(a, hold, easeSec) {
  hold = Math.max(hold, DANCE_RISE_SEC);
  if (!Number.isFinite(a) || a < 0) return 0;
  if (a < DANCE_RISE_SEC) return smooth(a / DANCE_RISE_SEC);
  if (a < hold) return 1;
  if (a < hold + easeSec) return 1 - smooth((a - hold) / easeSec);
  return 0;
}
/** The dance level at t (led::punch_v2 DanceLevel): every punch holds its ring's height from the ring's arrival (punch + flash + v2BeatMs); level = the highest
 *  height x envelope, weight = the highest envelope (0 = the no-punch dance, 1 = the dance lives fully under `level`). */
export function danceAt(t, punches, p, fp = {}) {
  let level = 0, weight = 0;
  for (const pu of punches) {
    const weak = powerKind(pu, fp) === 'weak', arrive = pu.t + ((p.v2Hold + p.v2Fade) / 1000) * (weak ? p.v2WeakLen / 100 : 1) + p.v2BeatMs / 1000;
    const e = holdEnvelope(t - arrive, p.v2DanceHold, p.v2DanceEase);
    level = Math.max(level, ringTop(p, pu.intensity ?? pu.power ?? 0) * e); weight = Math.max(weight, e);
  }
  return { level, weight };
}
/** led::punch_v2 DANCE_SWING_SHARE / DANCE_PULSE_FALL (Yarden 9.12, fourth round: the dance must visibly bounce under the ring's height). */
export const DANCE_SWING_SHARE = 0.5, DANCE_PULSE_FALL = 0.35;
/** led::punch_v2 beat_pulse: 1 on a beat, exp(-since / (DANCE_PULSE_FALL x period)) after it; no beat (null / bad numbers) = 1, no swing. */
export function beatPulse(since, period) {
  if (!(Number.isFinite(since) && Number.isFinite(period)) || since < 0 || period <= 0) return 1;
  return Math.exp(-since / (DANCE_PULSE_FALL * clamp(period, 0.25, 2)));
}
/** PunchV2Look::dance_swing: how far under the level the dance rests between beats: v2DanceGap, at most DANCE_SWING_SHARE of the level. */
export const danceSwing = (p, level) => Math.min(Math.max(0, p.v2DanceGap), DANCE_SWING_SHARE * (Number.isFinite(level) ? clamp(level, 0, 1) : 0));
/** DanceLevel::now_on_beat: danceAt's {level, weight} with the beat's drop (`phase` = beatlayer.js beatPhase: [since, period] or null). */
export function danceOnBeat(d, p, phase) {
  const pulse = phase ? beatPulse(phase[0], phase[1]) : 1;
  return { ...d, drop: danceSwing(p, d.level) * (1 - pulse) };
}
/** The height above which the dance is cut: the level less the beat's drop at full weight, the whole strip at weight 0. */
export const danceCap = (d) => {
  const l = clamp(d.level, 0, 1), c = l - (Number.isFinite(d.drop) ? clamp(d.drop, 0, l) : 0);
  return clamp(c + (1 - clamp(d.weight, 0, 1)) * (1 - c), 0, 1);
};
/** Cuts the dance D (RGB, LED 0 first) above the cap (LED cap x (n - 1), where the ring's centre ends): full light up to 1.5 LEDs under it, none from half a LED above. */
export function capDance(D, n, d) {
  if (!(d.weight > 0)) return;
  const cap = danceCap(d); if (cap >= 1) return;
  const pos = cap * (n - 1);
  for (let i = 0; i < n; i++) { const k = clamp((pos + 0.5 - i) / 2, 0, 1); if (k < 1) for (let c = 0; c < 3; c++) D[i * 3 + c] *= k; }
}

// ---------------------------------------------------------------- 2. the ring, the two rings on the beat, the combo wave
/** Ring weight at distance d from its centre (LEDs): 1 inside, a soft fall to 0 (ring.js core). */
const core = (d, half, soft = 0.5) => { const inner = half * (1 - soft), outer = half + 0.5 + soft * 1.5; return d <= inner ? 1 : d >= outer ? 0 : 1 - smooth((d - inner) / (outer - inner)); };
function addBand(out, n, centre, half, dir, amp, tr, trailLevel = 0.5) {
  const reach = half + 0.5 + 0.75, lo = Math.max(0, Math.floor(centre - reach - (dir > 0 ? tr : 0))), hi = Math.min(n - 1, Math.ceil(centre + reach + (dir < 0 ? tr : 0)));
  for (let i = lo; i <= hi; i++) {
    const d = i - centre; let w = core(Math.abs(d), half);
    const back = -d * dir;   // > 0 behind the band
    if (tr > 0 && back > 0) w = Math.max(w, trailLevel * (1 - clamp((back - half) / tr, 0, 1)) ** 2);
    if (w > 0) for (let c = 0; c < 3; c++) out[i * 3 + c] = Math.max(out[i * 3 + c], w * amp);   // white; two bands of one punch overlap by max, never double
  }
}
const ease = (u) => 1 - (1 - u) * (1 - u);
/** Adds the punch's ring layer (white, over whatever is in `out`) of this punch at time t: one ring (weak, medium, strong), two meeting in the middle (beat), none (combo). Never moves down, except the beat's top ring moving inward. */
export function addRings(out, n, t, pu, kind, p, fp) {
  if (kind !== 'weak' && kind !== 'medium' && kind !== 'strong' && kind !== 'beat') return;
  const a0 = ringStart(pu, kind, p, fp), a = t - pu.t - a0; if (a < 0) return;
  const g = new Float32Array(out.length);   // this punch's ring layer; it is added to the frame at the end
  try { return ringInto(g, n, a, pu, kind, p); } finally { for (let i = 0; i < out.length; i++) if (g[i] > 0) out[i] = Math.min(1, out[i] + g[i]); }
}
function ringInto(out, n, a, pu, kind, p) {
  const k = clamp((pu.intensity ?? pu.power ?? 0) / 100, 0, 1), fade = p.v2RingFade / 1000, lvl = p.v2Level * (0.75 + 0.25 * k);
  const half = p.v2Thick / 2, tr = p.v2Trail;
  const tu = p.v2BeatMs / 1000;   // one ring look for every power (Yarden 9.12: the ring that came down from the top looked better): v2BeatMs to its top, eased out; the power shows in how high it ends, the brightness, the flash and the kick
  const u = clamp(a / tu, 0, 1), alive = a < tu ? 1 : 1 - smooth((a - tu) / fade);
  if (alive <= 0) return;
  if (kind === 'beat') {
    const mid = (n - 1) / 2, lo = mid * ease(u), hi = (n - 1) - mid * ease(u);
    addBand(out, n, lo, half, 1, lvl * alive * smooth(lo / (half + 1)), tr);
    addBand(out, n, hi, half, -1, lvl * alive * smooth(lo / (half + 1)), tr);   // the top ring comes in from the other end (its trail is above it)
    return;
  }
  const h = ringTop(p, pu.intensity ?? pu.power ?? 0) * (n - 1), pos = h * ease(u);   // stronger rises higher (Yarden 9.12, third round)
  addBand(out, n, pos, half, 1, lvl * alive * smooth(pos / (half + 1)), tr);
}
/** The combo's wave: a soft band in the scene's colour that crosses the whole strip from LED 0 to the top in v2WaveMs (no white): it mixes the dance toward the colour. */
export function addWave(out, n, t, pu, kind, p, scene) {
  if (kind !== 'combo') return;
  const a = t - pu.t, len = p.v2WaveMs / 1000; if (a < 0 || a >= len) return;
  const wd = p.v2WaveWidth, c = -wd / 2 + (n - 1 + wd) * (a / len), col = riseColour(scene), lo = Math.max(0, Math.floor(c - wd / 2)), hi = Math.min(n - 1, Math.ceil(c + wd / 2));
  for (let i = lo; i <= hi; i++) {
    const d = Math.abs(i - c) / (wd / 2); if (d >= 1) continue;
    const w = Math.cos((d * Math.PI) / 2) ** 2 * p.v2WaveLevel;   // the band MIXES the dance toward the scene's colour (adding would whiten a bright dance)
    for (let ch = 0; ch < 3; ch++) out[i * 3 + ch] = out[i * 3 + ch] * (1 - w) + col[ch] * w;
  }
}

// ---------------------------------------------------------------- the readout: how long the whole strip was covered, how often the dance showed
/** A frame is COVERED when at least COVER_FRAC of the LEDs differ from the dance alone (F = the frame, D = the dance layer after the kick) by more than COVER_DELTA in some channel (0..1). */
export const COVER_DELTA = 0.05, COVER_FRAC = 0.9;
export function coverCount(F, D, n) {
  let k = 0;
  for (let i = 0; i < n; i++) { const o = i * 3; if (Math.max(Math.abs(F[o] - (D ? D[o] : 0)), Math.abs(F[o + 1] - (D ? D[o + 1] : 0)), Math.abs(F[o + 2] - (D ? D[o + 2] : 0))) > COVER_DELTA) k++; }
  return k;
}
export const coverOf = (F, D, n) => coverCount(F, D, n) >= COVER_FRAC * n;
/** The composition leaves (final frame, dance layer) of each column here every frame (punch.js, v1 and v2); foldTrace takes the brightest of the columns, as the strip does. */
export const TRACE = { cols: [], danceOn: false };
export const trace = (col, F, D, danceOn) => { TRACE.cols[col] = { F: Float32Array.from(F), D: D ? Float32Array.from(D) : null }; if (col === 0) TRACE.danceOn = !!danceOn; };
export function foldTrace(n) {
  const cs = TRACE.cols.filter(Boolean); if (!cs.length) return null;
  const F = new Float32Array(n * 3), D = cs.some((c) => c.D) ? new Float32Array(n * 3) : null;
  for (const c of cs) for (let i = 0; i < n * 3; i++) { if (c.F[i] > F[i]) F[i] = c.F[i]; if (D && c.D && c.D[i] > D[i]) D[i] = c.D[i]; }
  return { F, D };
}
/** The readout's numbers: ms covered by the last punch, the share of the last `winSec` seconds of frames that were NOT covered (they showed the dance). */
export class CoverMeter {
  constructor(winSec = 5) { this.win = winSec; this.reset(); }
  reset() { this.frames = []; this.per = new Map(); this.lastId = 0; }
  /** One frame of dt seconds ending at time t; punchId = the newest punch's id (the frame's cover counts for it). */
  add(t, dt, covered, punchId) {
    if (!(dt > 0)) return;
    this.frames.push({ t, dt, covered });
    while (this.frames.length && this.frames[0].t < t - this.win) this.frames.shift();
    if (punchId) { this.per.set(punchId, (this.per.get(punchId) || 0) + (covered ? dt : 0)); this.lastId = punchId; if (this.per.size > 64) this.per.delete(this.per.keys().next().value); }
  }
  get lastMs() { return (this.per.get(this.lastId) || 0) * 1000; }
  get danceShare() { let all = 0, vis = 0; for (const f of this.frames) { all += f.dt; if (!f.covered) vis += f.dt; } return all > 0 ? vis / all : null; }
}
