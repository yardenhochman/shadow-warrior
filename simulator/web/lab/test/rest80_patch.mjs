// 9.12: the FIGHT dance rests at 80 % of the strip (meter.rs REST_HEIGHT) instead of 100 %. Two old-tree differential tests
// (punch_v2_check.mjs, tab_regroup_check.mjs) compare the current lab with the lab at an older commit and expect identical frames, so their
// extracted OLD tree gets the same intended change (and only it): the dance's rest height 0.8 in meter.js beatTargets and in the full-strip tab's
// defaults / targets. Every replacement must match, so a changed baseline fails loudly instead of silently comparing nothing.
import { readFileSync, writeFileSync } from 'node:fs';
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
}
