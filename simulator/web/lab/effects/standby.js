// STANDBY / IDLE: the red breath. Seed = an exact port of brain-rs/led/src/standby.rs (led.standby_* defaults; the engine's
// picks may differ, the "current" side uses the engine's values).
import { hsv, clamp } from '../fxlib.js';

export const meta = { title: 'STANDBY נשימה', note: 'Port of led::standby. Snap on: the colour moves in whole duty levels, so all LEDs stay identical on the strip (no dither lines).' };
export const params = [
  { key: 'hue', label: 'Hue (°)', min: 0, max: 360, step: 1, def: 138 },
  { key: 'period', label: 'Period (s)', min: 1, max: 15, step: 0.1, def: 4 },
  { key: 'floor', label: 'Floor', min: 0, max: 1, step: 0.01, def: 0.24 },
  { key: 'peak', label: 'Peak', min: 0, max: 1, step: 0.01, def: 1 },
  { key: 'ease', label: 'Ease-in (s)', min: 0, max: 6, step: 0.1, def: 4.2 },
  { key: 'snap', label: 'Snap to duty levels (1 = on, uniform strip)', min: 0, max: 1, step: 1, def: 1 },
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
  let b = c.map((x) => Math.round(x * k * 255) / 255);
  // the bridge's per-LED sigma-delta dither offsets each LED's error, so an in-between level shows as lines crawling along
  // the strip (Yarden 6.12): snapped, every channel sits within 0.09 of a whole duty level (the bridge's spatial dither holds that on the level) and the dither has nothing to spread
  if (p.snap >= 1 && inp.pipe) b = inp.pipe.snap(b);
  for (let i = 0; i < inp.n; i++) { out[i * 3] = b[0]; out[i * 3 + 1] = b[1]; out[i * 3 + 2] = b[2]; }
}
