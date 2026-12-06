// STANDBY / IDLE: the red breath. Seed = an exact port of brain-rs/led/src/standby.rs (led.standby_* defaults; the engine's
// picks may differ, the "current" side uses the engine's values).
import { hsv, clamp } from '../fxlib.js';

export const meta = { title: 'STANDBY נשימה', note: 'Port of led::standby (byte for byte at the same values).' };
export const params = [
  { key: 'hue', label: 'Hue (°)', min: 0, max: 360, step: 1, def: 0 },
  { key: 'period', label: 'Period (s)', min: 1, max: 15, step: 0.1, def: 6.6 },
  { key: 'floor', label: 'Floor', min: 0, max: 1, step: 0.01, def: 0.35 },
  { key: 'peak', label: 'Peak', min: 0, max: 1, step: 0.01, def: 0.8 },
  { key: 'ease', label: 'Ease-in (s)', min: 0, max: 6, step: 0.1, def: 2.5 },
];

export function level(p, t) {
  const lo = Math.min(p.floor, p.peak), hi = Math.max(p.floor, p.peak), E = p.ease;
  if (t < E) { const e = t / E; return lo * e * e * (3 - 2 * e); }
  const wave = 0.5 - 0.5 * Math.cos((2 * Math.PI * (t - E)) / Math.max(1, p.period));
  return lo + (hi - lo) * wave;
}

export function render(t, inp, out) {
  const p = inp.p, k = clamp(level(p, inp.elapsed ?? t), 0, 1), c = hsv(p.hue, 1, 1);
  // the brain rounds to bytes: keep that so proto = current at the same values
  const b = c.map((x) => Math.round(x * k * 255) / 255);
  for (let i = 0; i < inp.n; i++) { out[i * 3] = b[0]; out[i * 3 + 1] = b[1]; out[i * 3 + 2] = b[2]; }
}
