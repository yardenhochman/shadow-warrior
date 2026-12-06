// K.O. (the shadow knocked out). The live strip has NO dedicated K.O. light today: the preset victory finale is off by default
// (Controls "Preset moments"), so the strip shows the knock-out punch over the fight. Seed = the brain's explosion
// (fight_fx.rs "the explosion", what a full FIGHT bar plays): a white flash, a shockwave ring from the bag height out to both
// ends and an orange afterglow, ported 1:1, plus the strong-punch flash before it.
import { clamp } from '../fxlib.js';

export const meta = { title: 'K.O. נוק-אאוט', note: 'No K.O. light today; seed = the explosion (fight_fx.rs burst).' };
export const params = [
  { key: 'sec', label: 'Length (s)', min: 0.3, max: 4, step: 0.1, def: 1.1 },
  { key: 'bag', label: 'Bag height', min: 0, max: 1, step: 0.01, def: 0.45 },
  { key: 'speed', label: 'Ring speed (strips/s)', min: 0.5, max: 6, step: 0.1, def: 2.4 },
  { key: 'gain', label: 'Strength', min: 0, max: 2, step: 0.05, def: 1 },
  { key: 'delay', label: 'After the punch (s)', min: 0, max: 1, step: 0.01, def: 0.3 },
];

export function render(t, inp, out) {
  const p = inp.p, n = inp.n, last = inp.punches[inp.punches.length - 1];
  if (!last) return;
  const a = t - last.t - p.delay;
  if (a < 0) { if (t - last.t < 0.13) for (let i = 0; i < n * 3; i++) out[i] = 1; return; } // the knock-out punch's flash
  if (a > p.sec) return;
  const nf = n, bag = p.bag * (nf - 1), k = p.gain;
  const flash = clamp(1 - a / 0.12, 0, 1), glow = Math.exp(-a / 0.4) * 0.55, front = a * p.speed * nf, width = 0.12 * nf + 3;
  for (let i = 0; i < n; i++) {
    const d = Math.abs(i - bag);
    const ring = clamp(1 - Math.abs(d - front) / width, 0, 1) * clamp(1 - a / p.sec, 0, 1);
    const white = Math.min(1.4, flash + ring * 0.9);
    out[i * 3] += (white + glow) * k; out[i * 3 + 1] += (white * 0.95 + glow * 0.55) * k; out[i * 3 + 2] += (white * 0.85 + glow * 0.15) * k;
  }
}
