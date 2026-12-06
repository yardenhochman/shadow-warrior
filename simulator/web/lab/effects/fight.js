// FIGHT: ריקוד + אפקטים (tab name since 6.12). Beat dance between punches, the full-strip follower that grows it into the whole strip, and the
// nine effects as a table of rows (fightfx.js), each with its own gates; optionally with the punch itself layered (showPunch).
// Yarden 6.12: the theme meter (tiers, palette shift, level gating) is gone - the colours are the scene's own, and every effect is tuned and
// placed by its own row: punch power range, dance fill range, K.O. progress range, every Nth punch, brightness, colours. All off by default.
// Seed = the live dance itself: js/beatlayer.js (the engine's BeatLayer, style from the engine's beat_dance / beat_flash_mix / beat_smooth /
// drum_hits / hat_sparkle tunables) on a dark frame, as the strip shows it with the preset's fight look off (Controls light.fightlook off),
// on a real song's beat grid (music/beats.json). To prototype a new dance, replace render() with your own code (inp.beat: {t, grid}, inp.punches).
// What the follower does on the beat style, as in the game (brainleds.js meterBeat + calm): the dance grows into the whole strip by the
// full-strip follower (fight.background): each beat style field moves toward beat_targets, the punch boost is at least beat_lift, and the light
// moves in the eased envelope (BackgroundEnvelope). Side A (Rust) still shows today's game with its meter; only B changed.
// Columns (Yarden 6.12): the BeatLayer draws all of the rig's 5 columns at once (the dance differs between them: odd/even turns, chases),
// column 0's call advances it and the others read the same frame from inp.shared. meta.fold 'max': the strip the game drives is the
// brightest of the five (live.js maxColumn), so the lab's A/B view shows that fold; the "all columns" view shows each one.
import { BeatLayer, beatStyle, BEAT_STYLE } from '../../js/beatlayer.js';
import { riseColour } from '../fxlib.js';
import { BEAT_MODES } from '../info.js';
import { fxTableParams, effectTimelineRows } from '../fightfx.js';
import { beatTargets, beatField, beatLift, BackgroundEnvelope, METER_DEFAULTS as MD, METER_CONSTS as MC } from '../meter.js';

const G_DANCE = 'ריקוד', G_FULL = 'מילוי הריקוד', G_FX = 'אפקטים', G_KO = 'התקדמות K.O.';
const pw = (s) => s.punches[s.punches.length - 1]?.power ?? s.drivePower;
/** The timing tab's axes (lab.js timeline): the effect rows on the punch power, on the dance fill, on the K.O. progress. */
export const axes = [
  { id: 'p', label: 'עוצמת המכה (power)', max: 100, ticks: [0, 25, 50, 75, 100], fmt: (v) => String(Math.round(v)), at: pw, rows: effectTimelineRows('p'), pointText: '100' },
  { id: 'f', label: 'מילוי הריקוד', max: 1, ticks: [0, 0.25, 0.5, 0.75, 1], fmt: (v) => `${Math.round(v * 100)}%`, at: (s) => s.fight?.full ?? 0, rows: effectTimelineRows('f') },
  { id: 'k', label: 'התקדמות K.O.', max: 1, ticks: [0, 0.25, 0.5, 0.75, 1], fmt: (v) => `${Math.round(v * 100)}%`, at: (s) => s.fight?.ko ?? 0, rows: effectTimelineRows('k') },
];
export const meta = { title: 'FIGHT: ריקוד + אפקטים', strips: 5, fold: 'max',
  note: 'הריקוד של FIGHT והאפקטים שנוספים למכות, כל אפקט בשורה משלו בטבלה: מתי הוא נכנס (עוצמת מכה, מילוי הריקוד, התקדמות K.O.), כל כמה מכות, כמה חזק ובאיזה צבע. הכול כבוי עד שמדליקים. הצבעים תמיד של הסצנה. ההבזק והעלייה של המכה עצמה הם בטאב "מכה"; כאן אפשר להציג אותם יחד (הצג גם את המכה עצמה). צד A (Rust) לא השתנה: הוא עדיין מראה את המשחק של היום, עם המד וערכת הצבעים שלו.',
  axes, timeline: axes[0].rows, defaultGroup: G_FX };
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
    help: 'דולק = ההבזק והעלייה של המכה (כמו בלשונית "מכה", עם ההגדרות שלה) מתנגנים כאן על הריקוד, כמו במשחק. כבוי = רק הריקוד והאפקטים, בלי המכה עצמה.' },
  { group: G_DANCE, key: 'accents', label: 'אפקטי הטבלה על המכות (tierfx)', min: 0, max: 1, step: 1, def: 1, names: ['כבוי', 'דולק'],
    help: 'דולק = האפקטים שהודלקו בטבלה מתנגנים על המכות. כבוי = כולם מושתקים בבת אחת, בלי לגעת בהגדרות של כל שורה.' },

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

  { group: G_KO, key: 'koBar', label: 'גודל פס הנקודות (נקודות עד K.O.)', min: 100, max: 5000, step: 50, def: 1000,
    help: 'במצב "מהמכות": כל מכה מוסיפה לפס נקודות לפי העוצמה שלה (מדד המשחק: 33 נקודות למכה עד עוצמה 20, ומשם עד פי 5 בעוצמה 100) וההתקדמות היא הנקודות חלקי הגודל הזה. 1000 = fight_bar_size של המשחק (30 מכות רגילות). פס מלא מחזיק שנייה וחצי ומתחיל מאפס. בלי סבבים עולים ובלי בונוס תזמון.' },
  { group: G_KO, key: 'koDecay', label: 'התרוקנות הפס (נקודות בשנייה)', min: 0, max: 500, step: 5, def: 0,
    help: 'במצב "מהמכות": כמה נקודות הפס מאבד בשנייה, שנייה אחרי המכה האחרונה. 0 = לא מתרוקן (fight_decay_per_sec במשחק: 0).' },
  ...fxTableParams(G_FX),
];

export function render(t, inp, out) {
  // the punch itself on top (the 'מכה' tab: dance ducked under flash + rise, the effects over them), the dance coming back here
  // through punch.js's own call of this effect (inp.opts set = a sub-call: no delegating again)
  if (inp.p.showPunch >= 1 && !inp.opts) { inp.sub('punch', t, out, { fromFight: true, accents: inp.p.accents }); return; }
  const p = inp.p, n = inp.n, K = Math.max(1, inp.cols || 1), col = inp.col ?? 0, sh = inp.shared || (inp.state);
  if (col === 0) {
    // one BeatLayer for all columns, advanced once per frame by column 0
    const own = riseColour(inp.scene), m = inp.fight;
    const key = `${p.mode}|${p.mix}|${p.smoothness}|${p.hatSparkle}|${K}|${own}`;
    if (!sh.beat) { sh.beat = new BeatLayer(); sh.seen = -1; sh.env = new BackgroundEnvelope(); }
    if (sh.key !== key) {
      sh.key = key;
      sh.base = { ...beatStyle(['', '', 'stronger', 'subtler', 'flash', 'mix', 'smooth'][p.mode] || ''), mixFlash: p.mix, smoothness: p.smoothness, danceHat: BEAT_STYLE.danceHat * p.hatSparkle, fallback: own };
      sh.beat.setTrack(inp.beat?.grid || null); sh.grid = inp.beat?.grid;
    }
    if (sh.grid !== inp.beat?.grid) { sh.grid = inp.beat?.grid; sh.beat.setTrack(sh.grid || null); }
    sh.beat.drums = p.drums;
    // the follower on the beat style (brainleds.js meterBeat): fields toward their full-strip targets by the background level, the
    // boost at least the lift. No follower / level 0: the style exactly as built.
    const bg = m ? m.background : 0;
    let s = sh.base;
    if (m && bg > 0) {
      s = { ...sh.base };
      for (const [k, v] of beatTargets(m.style.fullMinLit)) if (typeof s[k] === 'number') s[k] = beatField(s[k], v, bg);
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
  if (p.accents >= 1 && !inp.opts?.noAccents) { // the table's effects over the dance (the whole-punch tab draws them over the rise instead)
    const x = new Float32Array(out.length);
    inp.sub('tierfx', t, x);
    for (let i = 0; i < out.length; i++) out[i] = Math.min(1, out[i] + x[i]);
  }
}
