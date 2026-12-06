// FIGHT base / beat dance between punches. Seed = the live dance itself: js/beatlayer.js (the engine's BeatLayer, style from
// the engine's beat_dance / beat_flash_mix / beat_smooth / hat_sparkle tunables) on a dark frame, as the strip shows it with
// the preset's fight look off (Controls light.fightlook off), on a real song's beat grid (music/beats.json). To prototype a new dance,
// replace render() with your own code (inputs.beat: {t, grid}, inputs.punches).
// Columns (Yarden 6.12): the BeatLayer draws all of the rig's 5 columns at once (the dance differs between them: odd/even turns, chases),
// column 0's call advances it and the others read the same frame from inp.shared. meta.fold 'max': the strip the game drives is the
// brightest of the five (live.js maxColumn), so the lab's A/B view shows that fold; the "all columns" view shows each one.
import { BeatLayer, beatStyle, BEAT_STYLE } from '../../js/beatlayer.js';
import { riseColour } from '../fxlib.js';
import { BEAT_MODES } from '../info.js';

export const meta = { title: 'FIGHT ריקוד ביט', strips: 5, fold: 'max', note: 'beatlayer.js על כל 5 העמודות; הפס מציג את הבהיר מביניהן, כמו המנוע.' };
export const params = [
  { key: 'mode', label: 'סגנון הריקוד (beat_dance)', min: 0, max: 6, step: 1, def: 2, names: BEAT_MODES.map((m) => m.name), moreList: BEAT_MODES.map((m, i) => `${i} ${m.name}: ${m.help}`),
    help: 'איך האורות התחתונים רוקדים עם הביט. המספר והשם מופיעים ליד הערך; לחץ ⓘ לתיאור כל סגנון. 2 = ברירת המחדל במשחק.' },
  { key: 'mix', label: 'מיקס: גל מול נשימה (beat_flash_mix)', min: 0, max: 1, step: 0.05, def: 0.5, when: (p) => p.mode === 5,
    help: 'רק בסגנון 5 (מיקס): 0 = רק הגל, 0.5 = גם הגל וגם הנשימה במלואם, 1 = רק נשימת כל הפס.' },
  { key: 'smoothness', label: 'רכות (beat_smooth)', min: 0, max: 1, step: 0.05, def: 0.5, when: (p) => p.mode === 5 || p.mode === 6,
    help: 'סגנונות 5 ו-6: 0 = נשימות עמוקות שנופלות בתוך ביט אחד, 1 = רדודות שנופלות לאורך שני ביטים, והצבע גולש לאט יותר.' },
  { key: 'gain', label: 'עוצמה כללית (Gain)', min: 0, max: 2, step: 0.05, def: 1,
    help: 'מכפיל את כל האור של הריקוד (רק במעבדה, לא פרמטר במשחק). 1 = כמו שהוא.' },
];

export function render(t, inp, out) {
  const p = inp.p, n = inp.n, K = Math.max(1, inp.cols || 1), col = inp.col ?? 0, sh = inp.shared || (inp.state);
  if (col === 0) {
    // one BeatLayer for all columns, advanced once per frame by column 0
    const key = `${p.mode}|${p.mix}|${p.smoothness}|${K}|${riseColour(inp.scene)}`;
    if (!sh.beat) { sh.beat = new BeatLayer(); sh.seen = -1; }
    if (sh.key !== key) {
      sh.key = key;
      sh.beat.s = { ...beatStyle(['', '', 'stronger', 'subtler', 'flash', 'mix', 'smooth'][p.mode] || ''), mixFlash: p.mix, smoothness: p.smoothness, danceHat: BEAT_STYLE.danceHat, fallback: riseColour(inp.scene) };
      sh.beat.setTrack(inp.beat?.grid || null); sh.grid = inp.beat?.grid;
    }
    if (sh.grid !== inp.beat?.grid) { sh.grid = inp.beat?.grid; sh.beat.setTrack(sh.grid || null); }
    for (const pu of inp.punches) if (pu.id > sh.seen) { sh.seen = pu.id; sh.beat.punch(pu.power); }
    sh.beat.punchReach = true;
    sh.frames = p.mode === 0 ? null : Array.from({ length: K }, () => new Float32Array(n * 3));
    if (sh.frames) sh.beat.apply(sh.frames, n, inp.beat?.t ?? t, Math.min(0.25, Math.max(0, inp.dt)));
  }
  const f = sh.frames?.[col];
  if (f) for (let i = 0; i < out.length; i++) out[i] += f[i] * p.gain;
}
