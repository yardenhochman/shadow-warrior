// FIGHT: ריקוד + מד פעילות (tab name since 6.12: the base punch flash / rise is the 'מכה' tab; here the dance, the activity meter and what
// the meter adds - optionally with the punch itself layered, see showPunch). Beat dance between punches, and the FIGHT activity meter (Yarden 6.12: "the more the participant takes part and hits,
// the more effects, like in SHOUT"). Seed = the live dance itself: js/beatlayer.js (the engine's BeatLayer, style from the engine's
// beat_dance / beat_flash_mix / beat_smooth / drum_hits / hat_sparkle tunables) on a dark frame, as the strip shows it with the
// preset's fight look off (Controls light.fightlook off), on a real song's beat grid (music/beats.json). To prototype a new dance,
// replace render() with your own code (inp.beat: {t, grid}, inp.punches).
// The meter (lab/meter.js = brain-rs meter.rs; its state lives in the lab loop and is fed by every punch): this tab's params are its
// knobs (the game's led.meter_* / led.fullstrip_* keys, plus the constants meter.rs holds). What it does here, as in the game:
//   - the dance grows into the whole strip by the full-strip follower (meter.background): each beat style field moves toward
//     meter::beat_targets, the fallback colour follows the tier palette, the punch boost is at least beat_lift, and the light moves
//     in the eased envelope (BackgroundEnvelope) - brainleds.js meterBeat + calm;
//   - tier effects (tierfx.js) play on strong punches: heat ring (tier 1), arcade heavies (2), storm heavies and hooks (3).
// Columns (Yarden 6.12): the BeatLayer draws all of the rig's 5 columns at once (the dance differs between them: odd/even turns, chases),
// column 0's call advances it and the others read the same frame from inp.shared. meta.fold 'max': the strip the game drives is the
// brightest of the five (live.js maxColumn), so the lab's A/B view shows that fold; the "all columns" view shows each one.
import { BeatLayer, beatStyle, BEAT_STYLE } from '../../js/beatlayer.js';
import { riseColour } from '../fxlib.js';
import { BEAT_MODES } from '../info.js';
import { fxParams, timelineRows } from '../tierset.js';
import { beatTargets, beatField, beatLift, beatFallback, BackgroundEnvelope, METER_DEFAULTS as MD, METER_CONSTS as MC } from '../meter.js';

const G_DANCE = 'ריקוד', G_METER = 'מד פעילות', G_FULL = 'פס מלא', G_CONST = 'קבועים של המד', G_PALETTE = 'פלטת שלבים';
export const meta = { title: 'FIGHT: ריקוד + מד פעילות', strips: 5, fold: 'max',
  note: 'הריקוד של FIGHT ומד הפעילות (meter.rs) עם האפקטים שהוא מוסיף, כל אפקט עם הגדרות משלו. ההבזק והעלייה של המכה עצמה הם בטאב "מכה"; כאן אפשר להציג אותם יחד (הצג גם את המכה עצמה).',
  // every meter effect on the activity axis (the meter level 0..1): drag the ends to move the stage an effect appears at
  axis: 'רמת מד הפעילות', axisValue: (sim) => sim.meter?.level ?? 0,
  timeline: timelineRows() };
export const params = [
  { group: G_DANCE, key: 'mode', label: 'סגנון הריקוד (beat_dance)', min: 0, max: 6, step: 1, def: 2, names: BEAT_MODES.map((m) => m.name), moreList: BEAT_MODES.map((m, i) => `${i} ${m.name}: ${m.help}`),
    help: 'איך האורות התחתונים רוקדים עם הביט. המספר והשם מופיעים ליד הערך; לחץ ⓘ לתיאור כל סגנון. 2 = ברירת המחדל במשחק.' },
  { group: G_DANCE, key: 'mix', label: 'מיקס: גל מול נשימה (beat_flash_mix)', min: 0, max: 1, step: 0.05, def: 0.5, when: (p) => p.mode === 5,
    help: 'רק בסגנון 5 (מיקס): 0 = רק הגל, 0.5 = גם הגל וגם הנשימה במלואם, 1 = רק נשימת כל הפס.' },
  { group: G_DANCE, key: 'smoothness', label: 'רכות (beat_smooth)', min: 0, max: 1, step: 0.05, def: 0.5, when: (p) => p.mode === 5 || p.mode === 6,
    help: 'סגנונות 5 ו-6: 0 = נשימות עמוקות שנופלות בתוך ביט אחד, 1 = רדודות שנופלות לאורך שני ביטים, והצבע גולש לאט יותר.' },
  { group: G_DANCE, key: 'drums', label: 'אורות עם התופים (drum_hits)', min: 0, max: 3, step: 1, def: 2, names: ['כבוי', 'הכול יחד', 'כלים', 'ריקוד עמודות'],
    help: 'מה הריקוד עושה עם הקיק והסנר: 0 כבוי, 1 כל העמודות יחד, 2 כל עמודה כלי אחר (ברירת המחדל במשחק), 3 ריקוד עמודות (תבניות שמחזיקות משפט מוזיקלי).' },
  { group: G_DANCE, key: 'hatSparkle', label: 'נצנוץ הי-האט (hat_sparkle)', min: 0, max: 1, step: 0.05, def: 1, when: (p) => p.drums === 3,
    help: 'רק בריקוד עמודות (תופים = 3): כמה נצנוץ הי-האט אקראי על העמודות הדולקות. 0 = בלי נצנוץ, 1 = כמו במשחק.' },
  { group: G_DANCE, key: 'gain', label: 'עוצמה כללית (Gain)', min: 0, max: 2, step: 0.05, def: 1,
    help: 'מכפיל את כל האור של הריקוד (רק במעבדה, לא פרמטר במשחק). 1 = כמו שהוא.' },
  { group: G_DANCE, key: 'showPunch', label: 'הצג גם את המכה עצמה (הבזק + עלייה)', min: 0, max: 1, step: 1, def: 1, names: ['כבוי', 'דולק'],
    help: 'דולק = ההבזק והעלייה של המכה (כמו בלשונית "מכה", עם ההגדרות שלה) מתנגנים כאן על הריקוד, כמו במשחק. כבוי = רק הריקוד ואפקטי השלבים, בלי המכה עצמה.' },
  { group: G_DANCE, key: 'accents', label: 'אפקטי השלבים על המכות (tierfx)', min: 0, max: 1, step: 1, def: 1, names: ['כבוי', 'דולק'],
    help: 'דולק = האפקטים שהמד מוסיף (טבעת חום, ארקייד, סערה) מתנגנים על המכות. כבוי = כולם מושתקים בבת אחת, בלי לגעת בהגדרות של כל אחד (הם בטאבים שלהם).' },

  { group: G_METER, key: 'maxTier', label: 'שלב מקסימלי (meter_max_tier)', min: 0, max: 3, step: 1, def: MD.maxTier, names: ['0 כבוי', '1 אש + טבעת', '2 ארקייד', '3 סערה'],
    help: 'עד איזה שלב המד מגיע: 0 = המד לא משנה כלום, 1 = פס מלא + טבעת חום, 2 = + ארקייד, 3 = + סערה. ברירת המחדל במשחק 1; העלו ל-3 כדי לראות הכול.' },
  { group: G_METER, key: 'fillSec', label: 'שניות עד שהמד מלא (meter_fill_sec)', min: 2, max: 120, step: 1, def: MD.fillSec,
    help: 'כמה שניות של מכות חזקות ורצופות ממלאות את המד מאפס. גבוה = קשה להגיע לשלבים הגבוהים. (מכה 85 פעמיים בשנייה: שלב 1 אחרי ~4 ש׳, 2 אחרי ~10, 3 אחרי ~16.)' },
  { group: G_METER, key: 'drainSec', label: 'שניות להתרוקנות המד (meter_drain_sec)', min: 0.5, max: 30, step: 0.5, def: MD.drainSec,
    help: 'כמה שניות לוקח למד מלא להתרוקן אחרי שהמכות נפסקות. שלב 0 חוזר כ-2.5 שניות אחרי המכה האחרונה.' },
  { group: G_METER, key: 'activityFull', label: 'מחלק יעד הפעילות (ACTIVITY_FULL)', min: 0.5, max: 6, step: 0.1, def: MC.activityFull,
    help: 'היעד של המד = פעילות ÷ המספר הזה. 2 = שתי מכות 85 בשנייה מחזיקות אותו על 1. נמוך = קל למלא (מכות בינוניות מספיקות), גבוה = צריך להכות הרבה יותר.' },
  { group: G_METER, key: 'activityTau', label: 'דעיכת הפעילות בשניות (ACTIVITY_TAU)', min: 0.3, max: 6, step: 0.1, def: MC.activityTau,
    help: 'כל מכה מוסיפה (עוצמה÷100)² לפעילות, והיא דועכת בקבוע הזמן הזה. נמוך = המד רגיש לקצב הנוכחי בלבד, גבוה = זוכר מכות ישנות.' },
  { group: G_METER, key: 'tierAt1', label: 'סף שלב 1 (TIER_AT[0])', min: 0.05, max: 0.5, step: 0.01, def: MC.tierAt1,
    help: 'באיזו מלאות של המד מתחיל שלב 1 (מוצג בסימון על הפס, וקובע את חיתוך השלב המקסימלי). הטווחים של כל אפקט הם משלו, בטאבים של האפקטים. קבוע בקוד: 0.2.' },
  { group: G_METER, key: 'tierAt2', label: 'סף שלב 2 (TIER_AT[1])', min: 0.1, max: 0.8, step: 0.01, def: MC.tierAt2,
    help: 'באיזו מלאות מתחיל שלב 2 (צבעי ארקייד ואפקטי ארקייד על מכות 75+). קבוע בקוד: 0.5.' },
  { group: G_METER, key: 'tierAt3', label: 'סף שלב 3 (TIER_AT[2])', min: 0.3, max: 1, step: 0.01, def: MC.tierAt3,
    help: 'באיזו מלאות מתחיל שלב 3 (סערה: ברק, רעם, ברד, משב ורעם רחוק). קבוע בקוד: 0.8.' },
  { group: G_METER, key: 'hyst', label: 'היסטרזיס בין שלבים (TIER_HYST)', min: 0, max: 0.2, step: 0.01, def: MC.hyst,
    help: 'כמה מתחת לסף השלב צריך לרדת כדי לצאת ממנו, כדי שהאפקטים לא יהבהבו על הגבול. קבוע בקוד: 0.05.' },
  { group: G_METER, key: 'fadeSec', label: 'שניות למעבר צבעים בין שלבים (FADE_SEC)', min: 0.1, max: 4, step: 0.1, def: MC.fadeSec,
    help: 'כמה זמן לוקח לצבעי המכה להיגלל מפלטה לפלטה (אש → ארקייד → סערה) כשהשלב משתנה. קבוע בקוד: 1.' },

  { group: G_FULL, key: 'fullSec', label: 'שניות עד פס מלא (fullstrip_sec)', min: 0.5, max: 30, step: 0.5, def: MD.fullSec,
    help: 'כמה שניות של מכות (פעם בשנייה, עוצמה 30+) עד שהריקוד ממלא את כל הפס. נמוך = מתמלא מהר.' },
  { group: G_FULL, key: 'fullDrainSec', label: 'שניות להתרוקנות הפס (fullstrip_drain_sec)', min: 1.5, max: 30, step: 0.5, def: MD.fullDrainSec,
    help: 'כמה שניות אחרי המכה האחרונה עד שהריקוד חוזר לחלק התחתון. הוא מחזיק 1.25 שניות ואז יורד בהדרגה.' },
  { group: G_FULL, key: 'fullMinLit', label: 'בהירות בין ביטים בפס מלא (fullstrip_min_lit)', min: 0, max: 1, step: 0.05, def: MD.fullMinLit,
    help: 'בפס מלא: כמה אור נשאר בין ביטים. 0 = חשוך בין ביטים (פעימה מלאה); 1 = בלי פעימה בכלל.' },
  { group: G_FULL, key: 'fullPower', label: 'עוצמה מינימלית שנספרת לפס מלא (FULL_POWER)', min: 0, max: 100, step: 1, def: MC.fullPower,
    help: 'מכה בעוצמה הזאת ומעלה, מכל אחד, שומרת את הפס פעיל. מתחתיה היא לא נספרת לפס המלא. קבוע בקוד: 30.' },
  { group: G_FULL, key: 'fullHoldSec', label: 'שניות שמכה שומרת על הפס פעיל (FULL_HOLD_SEC)', min: 0.3, max: 4, step: 0.05, def: MC.fullHoldSec,
    help: 'אחרי מכה, הפס ממשיך להתמלא כל כך הרבה זמן (פער שעדיין נחשב מכות כל שנייה). קבוע בקוד: 1.25.' },

  ...fxParams(G_PALETTE, G_FULL),
];

export function render(t, inp, out) {
  // the punch itself on top (the 'מכה' tab: dance ducked under flash + rise, the tier effects over them), the dance coming back here
  // through punch.js's own call of this effect (inp.opts set = a sub-call: no delegating again)
  if (inp.p.showPunch >= 1 && !inp.opts) { inp.sub('punch', t, out, { fromFight: true, accents: inp.p.accents }); return; }
  const p = inp.p, n = inp.n, K = Math.max(1, inp.cols || 1), col = inp.col ?? 0, sh = inp.shared || (inp.state);
  if (col === 0) {
    // one BeatLayer for all columns, advanced once per frame by column 0
    const own = riseColour(inp.scene), m = inp.meter;
    const key = `${p.mode}|${p.mix}|${p.smoothness}|${p.hatSparkle}|${K}|${own}`;
    if (!sh.beat) { sh.beat = new BeatLayer(); sh.seen = -1; sh.env = new BackgroundEnvelope(); }
    if (sh.key !== key) {
      sh.key = key;
      sh.base = { ...beatStyle(['', '', 'stronger', 'subtler', 'flash', 'mix', 'smooth'][p.mode] || ''), mixFlash: p.mix, smoothness: p.smoothness, danceHat: BEAT_STYLE.danceHat * p.hatSparkle, fallback: own };
      sh.beat.setTrack(inp.beat?.grid || null); sh.grid = inp.beat?.grid;
    }
    if (sh.grid !== inp.beat?.grid) { sh.grid = inp.beat?.grid; sh.beat.setTrack(sh.grid || null); }
    sh.beat.drums = p.drums;
    // the meter on the beat style (brainleds.js meterBeat): fields toward their full-strip targets by the background level, the
    // fallback colour in the tier palette, the boost at least the lift. No meter / level 0 at fire: the style exactly as built.
    const bg = m ? m.background : 0, fb = m ? beatFallback(m.palette, own) : null;
    let s = sh.base;
    if (m && (bg > 0 || fb)) {
      s = { ...sh.base };
      for (const [k, v] of beatTargets(m.style.fullMinLit)) if (typeof s[k] === 'number') s[k] = beatField(s[k], v, bg);
      if (fb) s.fallback = fb;
    }
    sh.beat.s = s;
    if (bg > 0) { const lift = beatLift(bg); if (lift > 0) sh.beat.boost = Math.max(sh.beat.boost, Math.min(lift, s.boostMax ?? 1.6)); }
    for (const pu of inp.punches) if (pu.id > sh.seen) { sh.seen = pu.id; sh.beat.punch(pu.power); }
    sh.beat.punchReach = true;
    sh.frames = p.mode === 0 ? null : Array.from({ length: K }, () => new Float32Array(n * 3));
    if (sh.frames) {
      const dt = Math.min(0.25, Math.max(0, inp.dt)), before = bg > 0 ? sh.frames.map((f) => Float32Array.from(f)) : null;
      sh.beat.apply(sh.frames, n, inp.beat?.t ?? t, dt);
      if (before) sh.frames.forEach((f, c) => sh.env.apply(c, before[c], f, dt, bg)); // the eased light of the background
      else sh.env.reset();
    }
  }
  const f = sh.frames?.[col];
  if (f) for (let i = 0; i < out.length; i++) out[i] += f[i] * p.gain;
  if (p.accents >= 1 && !inp.opts?.noAccents) { // the tier effects over the dance (the whole-punch tab draws them over the rise instead)
    const x = new Float32Array(out.length);
    inp.sub('tierfx', t, x);
    for (let i = 0; i < out.length; i++) out[i] = Math.min(1, out[i] + x[i]);
  }
}
