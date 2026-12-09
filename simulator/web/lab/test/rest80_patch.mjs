// 9.12: the FIGHT dance rests at 80 % of the strip (meter.rs REST_HEIGHT) instead of 100 %. Two old-tree differential tests
// (punch_v2_check.mjs, tab_regroup_check.mjs) compare the current lab with the lab at an older commit and expect identical frames, so their
// extracted OLD tree gets the same intended change (and only it): the dance's rest height 0.8 in meter.js beatTargets and in the full-strip tab's
// defaults / targets. Every replacement must match, so a changed baseline fails loudly instead of silently comparing nothing.
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

const sub = (text, from, to, what) => { if (!text.includes(from)) throw new Error(`rest80_patch: ${what} not found in the old tree`); return text.replace(from, to); };

export function patchOldTreeRest80(dir) {
  const lab = join(dir, 'simulator/web/lab');
  const mp = join(lab, 'meter.js'); let m = readFileSync(mp, 'utf8');
  m = sub(m, "[['floor', 1], ['reach', 0.15]", "[['floor', Math.fround(0.8)], ['reach', 0.15]", 'beatTargets floor');
  m = sub(m, "['danceFightLo', 1], ['danceFightHi', 1], ['danceFightLoPunch', 1]", "['danceFightLo', Math.fround(0.8)], ['danceFightHi', 1], ['danceFightLoPunch', Math.fround(0.8)]", 'beatTargets dance lo / hi / lo-punch');
  writeFileSync(mp, m);
  const fp = join(lab, 'effects/fullstrip.js'); let f = readFileSync(fp, 'utf8');
  f = sub(f, "key: 'floorT', label: 'רצפת האור (floor) ביעד', min: 0, max: 1, step: 0.01, def: 1,", "key: 'floorT', label: 'רצפת האור (floor) ביעד', min: 0, max: 1, step: 0.01, def: 0.8,", 'floorT default');
  f = sub(f, "key: 'danceLoT', label: 'בהירות העמודות הכבויות (danceFightLo/Hi/LoPunch/Dim) ביעד', min: 0, max: 1, step: 0.05, def: 1,", "key: 'danceLoT', label: 'בהירות העמודות הכבויות (danceFightLo/Hi/LoPunch/Dim) ביעד', min: 0, max: 1, step: 0.05, def: 0.8,", 'danceLoT default');
  f = sub(f, "['danceFightHi', p.danceLoT, 'dance']", "['danceFightHi', 1, 'dance']", 'targets danceFightHi');
  f = sub(f, "['danceFightDim', p.danceLoT, 'dance']", "['danceFightDim', 1, 'dance']", 'targets danceFightDim');
  writeFileSync(fp, f);
  patchOldTreeLiftKnee(dir);
}

/**
 * 9.12 second round: the wave modes' glow only follows a hit above `liftKnee` (0.4 at a full strip) and `reach` is 0.45 there (meter.rs LIFT_KNEE / REACH_FULL; the strip is the max over
 * the columns and the melody column kept the top LED lit). The old tree gets the same: js/beatlayer.js (style field + height formula), the lab's meter.js targets and, where the tab exists,
 * the full-strip tab's reachT default, liftKneeT param and target. Called by patchOldTreeRest80 and by fight_fx_check.mjs (whose old tree has its own rest-height patch).
 */
export function patchOldTreeLiftKnee(dir) {
  const bp = join(dir, 'simulator/web/js/beatlayer.js'); let b = readFileSync(bp, 'utf8');
  b = sub(b, "  boostReach: 0.30,   // extra height on a full beat at full boost\n", "  boostReach: 0.30,   // extra height on a full beat at full boost\n  liftKnee: 0,\n", 'beatlayer style boostReach');
  b = sub(b, "const h = s.floor + kc * (s.reach + s.boostReach * Math.min(1, boost)) * zr;", "const h = s.floor + Math.max(0, kc - (s.liftKnee ?? 0)) * (s.reach + s.boostReach * Math.min(1, boost)) * zr;", 'beatlayer height formula');
  writeFileSync(bp, b);
  const lab = join(dir, 'simulator/web/lab');
  const mp = join(lab, 'meter.js'); let m = readFileSync(mp, 'utf8');
  m = sub(m, "['reach', 0.15], ['boostReach', 0.15],", "['reach', Math.fround(0.45)], ['boostReach', 0.15], ['liftKnee', Math.fround(0.4)],", 'beatTargets reach / boostReach');
  writeFileSync(mp, m);
  const fp = join(lab, 'effects/fullstrip.js');
  if (!existsSync(fp)) return;
  let f = readFileSync(fp, 'utf8');
  f = sub(f, "key: 'reachT', label: 'כמה גבוה מגיע הגל (reach) ביעד', min: 0, max: 1, step: 0.01, def: 0.15 },", "key: 'reachT', label: 'כמה גבוה מגיע הגל (reach) ביעד', min: 0, max: 1, step: 0.01, def: 0.45 },", 'reachT default');
  f = sub(f, "key: 'boostReachT', label: 'גובה נוסף במכה (boostReach) ביעד', min: 0, max: 1, step: 0.01, def: 0.15 },\n", "key: 'boostReachT', label: 'גובה נוסף במכה (boostReach) ביעד', min: 0, max: 1, step: 0.01, def: 0.15 },\n  { group: G_H, key: 'liftKneeT', label: 'liftKnee', min: 0, max: 1, step: 0.01, def: 0.4 },\n", 'liftKneeT param');
  f = sub(f, "['boostReach', p.boostReachT, 'h'],", "['boostReach', p.boostReachT, 'h'], ['liftKnee', p.liftKneeT, 'h'],", 'targets boostReach');
  writeFileSync(fp, f);
}
