// COOLDOWN: the yellow drain. Seed = an exact port of brain-rs/led/src/cooldown.rs render_drain (led.cooldown_light 1):
// the strip starts full in amber-yellow and empties from the top down to LED 0, dark exactly at the end.
import { hsv, clamp, smooth } from '../fxlib.js';

export const meta = { title: 'COOLDOWN ריקון צהוב', note: 'Port of led::cooldown::render_drain.' };
export const params = [
  { key: 'hue', label: 'Hue (°)', min: 0, max: 60, step: 1, def: 42 },
  { key: 'level', label: 'Level', min: 0, max: 1, step: 0.01, def: 0.6 },
  { key: 'edge', label: 'Soft edge (LEDs)', min: 0.5, max: 20, step: 0.5, def: 3 },
  { key: 'ease', label: 'Ease-in (s)', min: 0, max: 3, step: 0.1, def: 0.8 },
  { key: 'light', label: 'cooldown_light', min: 0, max: 1, step: 0.05, def: 1 },
];

export function render(t, inp, out) {
  const p = inp.p, n = inp.n, prog = clamp(inp.progress ?? 0, 0, 1);
  const e = p.ease > 0 ? clamp((inp.elapsed ?? t) / p.ease, 0, 1) : 1;
  const k = p.level * clamp(p.light, 0, 1) * e * e * (3 - 2 * e);
  const c = hsv(p.hue, 1, 1), edge = (1 - prog) * (n + p.edge);
  for (let i = 0; i < n; i++) {
    const b = smooth((edge - i) / p.edge) * k;
    for (let ch = 0; ch < 3; ch++) out[i * 3 + ch] = Math.round(c[ch] * b * 255) / 255;
  }
}
