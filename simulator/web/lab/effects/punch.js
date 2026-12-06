// The whole punch as the strip shows it in FIGHT: the beat dance (fight.js) under, ducked while the punch plays, the rise and
// fall (rise.js) over it, and the flash (flash.js) taking the frame over while it holds. Seed = the current composition
// (brainleds.js: flash wins over everything, the dance ducks to 0.1 for flash + 2 x climb + 80 ms, then recovers over 0.25 s).
// It composes the OTHER proto files, so a change in rise.js / flash.js / fight.js shows here too.
// The FIGHT activity meter (fight.js params, meter.js) shows here as in the game: the dance ducks less while the background level is
// up (meter::duck_with), the rise takes the tier palette (rise.js), and the tier effects (tierfx.js) play over the rise.
import { clamp, riseUpSec } from '../fxlib.js';
import { duckWith } from '../meter.js';

export const meta = { title: 'מכה (הכל ביחד)', strips: 5, fold: 'max', note: 'הריקוד + העלייה + ההבזק ביחד, בכל 5 העמודות (העלייה מתחילה עד 80ms מאוחר יותר בעמודות החיצוניות; ההבזק זהה בכולן).' };
export const params = [
  { key: 'duck', label: 'עמעום הריקוד בזמן מכה (duck)', min: 0, max: 1, step: 0.05, def: 0.1, when: (p) => p.dance >= 1,
    help: 'כמה מהריקוד נשאר בזמן שההבזק והעלייה מתנגנים: 0.1 = 10% (כמעט כבוי), 1 = בלי עמעום. אחרי העלייה הריקוד חוזר תוך רבע שנייה.' },
  { key: 'dance', label: 'ריקוד מתחת למכה (dance)', min: 0, max: 1, step: 1, def: 1, names: ['כבוי', 'דולק'],
    help: 'דולק = הריקוד של לשונית FIGHT מתחת למכה; כבוי = רק ההבזק והעלייה, על רקע חשוך.' },
];

export function render(t, inp, out) {
  const p = inp.p, last = inp.punches[inp.punches.length - 1];
  const fc = inp.sub('flash', t, out, { probe: true });
  if (fc) { for (let i = 0; i < inp.n; i++) { out[i * 3] = fc[0]; out[i * 3 + 1] = fc[1]; out[i * 3 + 2] = fc[2]; } inp.sub('rise', t, null); inp.sub('fight', t, null); return; }
  if (p.dance >= 1) {
    let duck = 1;
    if (last) {
      const k = clamp(last.intensity / 100, 0, 1), until = last.t + 0.13 + 2 * riseUpSec(k) + 0.08, left = until - t;
      duck = left > 0 ? p.duck : Math.min(1, p.duck + ((1 - p.duck) * -left) / 0.25);
    }
    const tmp = new Float32Array(out.length);
    inp.sub('fight', t, tmp, { noAccents: true });
    duck = duckWith(duck, inp.meter?.background ?? 0);
    for (let i = 0; i < out.length; i++) out[i] += tmp[i] * duck;
  }
  const r = new Float32Array(out.length);
  inp.sub('rise', t, r);
  for (let i = 0; i < inp.n; i++) if (r[i * 3] + r[i * 3 + 1] + r[i * 3 + 2] > 0) { out[i * 3] = r[i * 3]; out[i * 3 + 1] = r[i * 3 + 1]; out[i * 3 + 2] = r[i * 3 + 2]; }
  if (inp.opts?.accents === 0) return; // called from the FIGHT tab with its tier effects switched off
  const x = new Float32Array(out.length); // the meter's tier effects, added over everything (accent layer, Blend::Add)
  inp.sub('tierfx', t, x);
  for (let i = 0; i < out.length; i++) out[i] = Math.min(1, out[i] + x[i]);
}
