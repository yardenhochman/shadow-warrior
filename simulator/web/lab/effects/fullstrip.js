// The FULL STRIP (Yarden 6.12: "when players are hitting and active, the dancing lights fill the WHOLE strip"): brain-rs meter.rs "Full strip" +
// beat_targets. The beat dance of FIGHT grows into the whole strip with a level `background` 0..1: any punch of power 30+ keeps a follower active
// for 1.25 s, it climbs to full in fullstrip_sec (3) and falls back so it is empty fullstrip_drain_sec (4) after the last punch, shown through a
// smoothstep. The level moves each beat-style field of the dance (floor, reach, pump ...) from its own value toward a target, lifts the punch boost,
// and the light moves through an eased envelope. The dance itself (style, drums, hat sparkle) is the FIGHT tab's; here are the numbers the full strip
// adds to it, each a param (meter.rs beat_targets, BEAT_LIFT_FULL, ENV_*), as a growth range of the level (start .. full at). Checked against the wasm
// build's meter numbers by test/fullstrip_check.mjs.
import { BeatLayer, beatStyle, BEAT_STYLE } from '../../js/beatlayer.js';
import { riseColour, clamp, smooth } from '../fxlib.js';
const hexRgb = (h) => [1, 3, 5].map((i) => parseInt(String(h).slice(i, i + 2), 16) / 255 || 0);
const G_FOLLOW = 'מילוי הרקע (מאיפה הרמה באה)', G_H = 'גובה הריקוד', G_PUMP = 'פעימה', G_REST = 'אור בין ביטים', G_COL = 'צבע', G_DANCE = 'ריקוד עמודות (תופים 3)', G_ENV = 'ריכוך האור';
const AGE = { bg: 0 };
const MODES = ['', '', 'stronger', 'subtler', 'flash', 'mix', 'smooth'];
const ranges = (key, label, def = [0, 1]) => [
  { group: label, key: `${key}On`, label: 'פעיל (0 כבוי, 1 פעיל)', min: 0, max: 1, step: 1, def: 1, help: 'כבוי = הקבוצה הזאת לא משתנה עם מילוי הפס: הריקוד נשאר כמו בלי הפס המלא.' },
  { group: label, key: `${key}From`, label: 'מתחיל לגדול מרמה', min: 0, max: 1, step: 0.01, def: def[0], help: 'מתחת לרמה הזאת של מילוי הפס הקבוצה לא זזה. במשחק: 0 (גדלה לאורך כל הדרך).' },
  { group: label, key: `${key}To`, label: 'מגיעה לערך המלא ברמה', min: 0, max: 1, step: 0.01, def: def[1], help: 'ברמה הזאת הקבוצה בערך המלא (היעד). בין השניים היא גדלה ליניארית. במשחק: 1.' },
];

export const meta = { title: 'מילוי הפס: הריקוד גדל לכל הפס', strips: 5, fold: 'max', seqSec: 3,
  note: 'כשמכים בקצב (מכה כל ~שנייה בעוצמה 30+), ריקוד הביט של FIGHT גדל מהחלק התחתון עד 80% מהפס (ובביטים ובקיקים עד הראש, לרגע), פועם חזק יותר ולא נכבה בין ביטים. כאן בצד B רמת המילוי (0 עד 1) בידיים; במשחק (צד A) היא עולה ויורדת לפי המכות עצמן. סגנון הריקוד בלשונית "ריקוד", שבה היא נמצאת (סוג גדילה: מפורטת).',
  buttons: '"מכה" נותנת מכה אחת (עוצמה 30+ מזינה את המילוי האוטומטי). "ביד / אוטומטי" בוחר אם רמת המילוי שווה לסליידר או נגזרת מהמכות לפי מילוי הרקע (fullstrip_sec וחבריו).',
  axis: { max: 1, ticks: [0, 0.25, 0.5, 0.75, 1], fmt: (v) => `${Math.round(v * 100)}%`, label: 'רמת מילוי הפס (background)', at: () => AGE.bg },
  timeline: [
    { label: 'גובה הריקוד', from: 'hFrom', to: 'hTo', on: 'hOn', color: '#ffb000' },
    { label: 'פעימה', from: 'pumpFrom', to: 'pumpTo', on: 'pumpOn', color: '#ff6a00' },
    { label: 'אור בין ביטים', from: 'restFrom', to: 'restTo', on: 'restOn', color: '#ffd9a0' },
    { label: 'צבע הסצנה', from: 'colFrom', to: 'colTo', on: 'colOn', color: '#ff2a55' },
    { label: 'ריקוד עמודות', from: 'danceFrom', to: 'danceTo', on: 'danceOn', color: '#8a3dff' },
  ] };
export const params = [
  { group: G_FOLLOW, key: 'fullSec', label: 'שניות עד פס מלא (fullstrip_sec)', min: 0.5, max: 30, step: 0.5, def: 3, help: 'כמה שניות של מכות (פעם בשנייה ומעלה, עוצמה 30+) עד שהריקוד ממלא את כל הפס. נמוך = מתמלא מהר. במשחק: 3. פועל במצב אוטומטי.' },
  { group: G_FOLLOW, key: 'fullDrainSec', label: 'שניות להתרוקנות (fullstrip_drain_sec)', min: 1.5, max: 30, step: 0.5, def: 4, help: 'כמה שניות אחרי המכה האחרונה עד שהפס חוזר לחלק התחתון. במשחק: 4.' },
  { group: G_FOLLOW, key: 'fullPower', label: 'עוצמה שנספרת (FULL_POWER)', min: 0, max: 100, step: 1, def: 30, help: 'מכה בעוצמה הזאת ומעלה, מכל אחד, שומרת את הפס פעיל. קבוע בקוד: 30.' },
  { group: G_FOLLOW, key: 'fullHoldSec', label: 'שניות שמכה שומרת על הפס פעיל (FULL_HOLD_SEC)', min: 0.3, max: 4, step: 0.05, def: 1.25, help: 'פער בין מכות שעדיין נחשב רצף. קבוע בקוד: 1.25.' },
  { group: G_FOLLOW, key: 'ease', label: 'החלקת המילוי (smoothstep, 0 לא, 1 כן)', min: 0, max: 1, step: 1, def: 1, names: ['ליניארי', 'smoothstep'], help: 'במשחק הרמה עוברת smoothstep כך שהגדילה והריקון מתחילים ונגמרים בעדינות.' },
  ...ranges('h', G_H),
  { group: G_H, key: 'floorT', label: 'רצפת האור (floor) ביעד', min: 0, max: 1, step: 0.01, def: 0.8, help: 'הגובה שהאור נח בו בין ביטים כשהפס מלא (1 = עד הראש, ואז לא רואים את הריקוד). הביטים והקיקים עדיין מגיעים לראש לרגע. במשחק: 0.8 (REST_HEIGHT, 9.12).' },
  { group: G_H, key: 'reachT', label: 'כמה גבוה מגיע הגל (reach) ביעד', min: 0, max: 1, step: 0.01, def: 0.45, help: 'בסגנונות הגל (תופים 0-2): כמה מרים הגל מעל הרצפה מכה חזקה מאוד, אחרי שהברך (liftKnee) כבר ירדה ממנה. במשחק: 0.45 (REACH_FULL, 9.12), כדי שמכה חזקה עדיין מגיעה לראש.' },
  { group: G_H, key: 'boostReachT', label: 'גובה נוסף במכה (boostReach) ביעד', min: 0, max: 1, step: 0.01, def: 0.15 },
  { group: G_H, key: 'liftKneeT', label: 'ברך ההרמה (liftKnee) ביעד', min: 0, max: 1, step: 0.01, def: 0.4, help: 'בסגנונות הגל (תופים 0-2): רק החלק של עוצמת המכה שמעל הערך הזה מרים את האור מעל הרצפה. 0 = כל העוצמה מרימה: הזנב הארוך של הדעיכה (בעיקר בעמודת הלחן) החזיק את הפס כמעט מלא שניות. במשחק: 0.4 (LIFT_KNEE, 9.12).' },
  ...ranges('pump', G_PUMP),
  { group: G_PUMP, key: 'pumpT', label: 'עומק הפעימה (pump) ביעד', min: 0, max: 1, step: 0.01, def: 1 },
  { group: G_PUMP, key: 'kickHT', label: 'גובה הקיק (kickH) ביעד', min: 0, max: 1, step: 0.01, def: 0.6 },
  { group: G_PUMP, key: 'lift', label: 'הרמת המכה בפס מלא (BEAT_LIFT_FULL)', min: 0, max: 1.6, step: 0.05, def: 0.6, help: 'כשהרקע מלא, "בוסט" המכה של הריקוד לא יורד מזה (הריקוד פועם גבוה ובהיר יותר). קבוע בקוד: 0.6.' },
  ...ranges('rest', G_REST),
  { group: G_REST, key: 'minLit', label: 'בהירות בין ביטים בפס מלא (fullstrip_min_lit)', min: 0, max: 1, step: 0.05, def: 0.6, help: '0 = חשוך בין ביטים (פעימה מלאה); 1 = בלי פעימה בכלל. במשחק: 0.6. מזין את "rest" (חצי ממנו), ואת הבהירות של ריקוד העמודות.' },
  { group: G_REST, key: 'restMul', label: 'כמה מזה נכנס ל-rest', min: 0, max: 1, step: 0.05, def: 0.5, help: 'האור בין ביטים של סגנונות הגל הוא min_lit × זה. קבוע בקוד: 0.5.' },
  ...ranges('col', G_COL),
  { group: G_COL, key: 'zoneTintT', label: 'כמה העמודות לובשות את צבע הסצנה (zoneTint)', min: 0, max: 1, step: 0.01, def: 0.85, help: 'בסגנון "כלים" העמודות לובשות את צבע הסצנה במקום צבע הכלי שלהן, כדי שהרקע ייראה בצבעי המכות. ביעד: 0.85.' },
  { group: G_COL, key: 'fbOwn', label: 'צבע משלי לרקע (0 צבע הסצנה, 1 הצבע שלמטה)', min: 0, max: 1, step: 1, def: 0 },
  { group: G_COL, key: 'fbColor', type: 'color', label: 'צבע הרקע בין ביטים (fallback)', def: '#ff5a10', onPick: () => ({ fbOwn: 1 }), help: 'הצבע שהריקוד מראה כשאין מתחתיו אור. אפשר גם שחור.' },
  ...ranges('dance', G_DANCE),
  { group: G_DANCE, key: 'danceLoT', label: 'גובה המנוחה של העמודות (danceFightLo ו-danceFightLoPunch) ביעד', min: 0, max: 1, step: 0.05, def: 0.8, help: 'רק בריקוד עמודות (תופים = 3). הגובה שהעמודות חוזרות אליו בין ביטים כשהפס מלא. במשחק: 0.8 (REST_HEIGHT, 9.12).' },
  { group: G_DANCE, key: 'danceHiT', label: 'גובה השיא של העמודות בביט (danceFightHi) ביעד', min: 0, max: 1, step: 0.05, def: 1, help: 'רק בריקוד עמודות (תופים = 3). בביט העמודות קופצות לכאן: במשחק 1 (כל הפס, לרגע).' },
  { group: G_DANCE, key: 'danceDimT', label: 'בהירות העמודות בין מכות (danceFightDim) ביעד', min: 0, max: 1, step: 0.05, def: 1, help: 'רק בריקוד עמודות (תופים = 3). במשחק: 1.' },
  { group: G_DANCE, key: 'danceBedT', label: 'אור לעמודות שהתבנית משאירה כבויות (danceFightBed) כחלק מ-min_lit', min: 0, max: 1, step: 0.05, def: 1, help: 'ביעד: min_lit כפול זה. במשחק: 1 (בדיוק min_lit).' },
  { group: G_ENV, key: 'envOn', label: 'פעיל (0 כבוי, 1 פעיל)', min: 0, max: 1, step: 1, def: 1, help: 'האור של הריקוד על הרקע עובר ריכוך (עלייה מהירה, דעיכה איטית) כדי שהפס האמיתי לא יהבהב מכיבויים חדים.' },
  { group: G_ENV, key: 'envAttack', label: 'עלייה בשניות (ENV_ATTACK_SEC)', min: 0.005, max: 0.3, step: 0.005, def: 0.035 },
  { group: G_ENV, key: 'envRelease', label: 'דעיכה בשניות (ENV_RELEASE_SEC)', min: 0.01, max: 0.6, step: 0.01, def: 0.11, help: 'אור שכבה נעלם בזמן הזה (קבוע זמן). במשחק: 0.11.' },
  { group: G_ENV, key: 'envFullAt', label: 'מרמה זו הריכוך מלא (ENV_FULL_AT)', min: 0.01, max: 1, step: 0.01, def: 0.2 },
  { group: G_ENV, key: 'envMaxRise', label: 'עלייה מקסימלית בשנייה (ENV_MAX_RISE_PER_SEC)', min: 0.5, max: 20, step: 0.5, def: 5, help: 'הכי מהר שאור עולה: 5 = שישית בפריים של 30 לשנייה.' },
];

/** meter.rs full-strip follower: up while the last punch of power >= fullPower is within the hold, then down so it is empty fullDrainSec after the punch. */
export function followStep(s, p, dt) {
  s.since = (s.since ?? Infinity) + dt;
  s.full = s.since <= p.fullHoldSec ? Math.min(1, (s.full ?? 0) + dt / p.fullSec) : Math.max(0, (s.full ?? 0) - dt / Math.max(0.25, p.fullDrainSec - p.fullHoldSec));
  return p.ease >= 1 ? smooth(s.full) : s.full;
}
/** The growth (0..1) of a group at background `bg`: linear between its start and full levels, 0 when it is off. */
export const growth = (p, key, bg) => (p[`${key}On`] > 0 ? (p[`${key}To`] > p[`${key}From`] ? clamp((bg - p[`${key}From`]) / (p[`${key}To`] - p[`${key}From`]), 0, 1) : bg >= p[`${key}From`] ? 1 : 0) : 0);
/** The beat-style fields at `bg` (meter.rs beat_targets with this tab's targets and ranges): [[field, target, group]]. */
export function targets(p) {
  const m = p.minLit;
  return [['floor', p.floorT, 'h'], ['reach', p.reachT, 'h'], ['boostReach', p.boostReachT, 'h'], ['liftKnee', p.liftKneeT, 'h'], ['rest', m * p.restMul, 'rest'], ['pump', p.pumpT, 'pump'], ['kickH', p.kickHT, 'pump'], ['zoneTint', p.zoneTintT, 'col'],
    ['danceFightLo', p.danceLoT, 'dance'], ['danceFightHi', p.danceHiT, 'dance'], ['danceFightLoPunch', p.danceLoT, 'dance'], ['danceFightDim', p.danceDimT, 'dance'], ['danceFightBeatDim', m, 'dance'], ['danceFightBed', m * p.danceBedT, 'dance']];
}
class Envelope {   // meter.rs BackgroundEnvelope with this tab's constants
  constructor() { this.env = new Map(); }
  reset() { this.env.clear(); }
  apply(col, before, after, dt, level, p) {
    let env = this.env.get(col);
    if (!env || env.length !== after.length) { env = Float32Array.from(after, (a, i) => a - before[i]); this.env.set(col, env); }
    const w = clamp(level / p.envFullAt, 0, 1), up = 1 - Math.exp(-dt / p.envAttack), down = 1 - Math.exp(-dt / p.envRelease), maxRise = p.envMaxRise * dt;
    for (let i = 0; i < after.length; i++) {
      const raw = after[i] - before[i];
      env[i] += raw > env[i] ? Math.min((raw - env[i]) * up, maxRise) : (raw - env[i]) * down;
      if (w > 0) after[i] = clamp(before[i] + raw + (env[i] - raw) * w, 0, 1);
    }
  }
}

export function render(t, inp, out) {
  const p = inp.p, n = inp.n, K = Math.max(1, inp.cols || 1), col = inp.col ?? 0, sh = inp.shared || inp.state;
  if (col === 0) {
    const fp = inp.paramsOf?.('fight') || {}, mode = fp.mode ?? 2, drums = fp.drums ?? 2;
    const own = riseColour(inp.scene), key = `${mode}|${fp.mix}|${fp.smoothness}|${fp.hatSparkle}|${K}|${own}`;
    if (!sh.beat) { sh.beat = new BeatLayer(); sh.seen = -1; sh.env = new Envelope(); sh.f = {}; }
    if (sh.key !== key) {
      sh.key = key;
      sh.base = { ...beatStyle(MODES[mode] || ''), mixFlash: fp.mix ?? 0.5, smoothness: fp.smoothness ?? 0.5, danceHat: BEAT_STYLE.danceHat * (fp.hatSparkle ?? 1), fallback: own };
      sh.beat.setTrack(inp.beat?.grid || null); sh.grid = inp.beat?.grid;
    }
    if (sh.grid !== inp.beat?.grid) { sh.grid = inp.beat?.grid; sh.beat.setTrack(sh.grid || null); }
    sh.beat.drums = drums;
    const dt = Math.min(0.25, Math.max(0, inp.dt));
    for (const pu of inp.punches) if (pu.id > sh.seen) { sh.seen = pu.id; sh.beat.punch(pu.power); if (pu.intensity >= p.fullPower) sh.f.since = 0; }
    const auto = followStep(sh.f, p, dt), bg = inp.bgManual != null ? clamp(inp.bgManual, 0, 1) : auto;
    AGE.bg = bg;
    let s = sh.base;
    if (bg > 0) {
      s = { ...sh.base };
      for (const [k, v, g] of targets(p)) if (typeof s[k] === 'number') { const w = growth(p, g, bg); s[k] = s[k] + (v - s[k]) * w; }
      if (p.fbOwn >= 1) s.fallback = hexRgb(p.fbColor);
    }
    sh.beat.s = s;
    if (bg > 0 && p.pumpOn > 0) { const lift = p.lift * growth(p, 'pump', bg); if (lift > 0) sh.beat.boost = Math.max(sh.beat.boost, Math.min(lift, s.boostMax ?? 1.6)); }
    sh.beat.punchReach = true;
    sh.frames = mode === 0 ? null : Array.from({ length: K }, () => new Float32Array(n * 3));
    if (sh.frames) {
      const before = bg > 0 && p.envOn > 0 ? sh.frames.map((f) => Float32Array.from(f)) : null;
      sh.beat.apply(sh.frames, n, inp.beat?.t ?? t, dt);
      if (before) sh.frames.forEach((f, c) => sh.env.apply(c, before[c], f, dt, bg, p)); else sh.env.reset();
    }
  }
  const f = sh.frames?.[col];
  if (f) for (let i = 0; i < out.length; i++) out[i] += f[i];
}
