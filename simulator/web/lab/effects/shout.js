// SHOUT (WARMING): Yarden's "option 1, charging tank" (6.12). Seed = a port of the finished Rust version on branch
// shoutfill-rust (brain-rs/led/src/layers/shout_tank.rs, commits ce67218 / f55584c), which is not on main yet:
// - a clean solid fill in the scene colour from LED 0 up to ceil(fill * n); body v * (c + (1 - c) * w), v = lo + (hi - lo) * fill,
//   w = whiten * fill^1.5; the head LED is c + (1 - c) * min(w + headWhite, 1) at full;
// - from `flickerAt` the whole fill cycles white -> yellow (1, .8, 0) -> red at `hz` colour changes a second (body x 0.9, head full);
// - at a full bar (>= 0.999) a white blast holds for a fifth of `blast` seconds, then fades k^2;
// - no sparks, flames or noise. The bar fill speed (1.7 -> 0.65 gain) is the lab's input model (SHOUT tab), not this file.
import { SCENES, clamp } from '../fxlib.js';

export const meta = { title: 'SHOUT מיכל טעינה', note: 'Port of shout_tank.rs (shoutfill-rust).' };
export const params = [
  { key: 'whiten', label: 'Whiten at full (w)', min: 0, max: 1, step: 0.01, def: 0.6 },
  { key: 'lo', label: 'Body level empty (v)', min: 0.2, max: 1, step: 0.01, def: 0.8 },
  { key: 'hi', label: 'Body level full (v)', min: 0.2, max: 1, step: 0.01, def: 1.0 },
  { key: 'headWhite', label: 'Head white', min: 0, max: 1, step: 0.05, def: 0.4 },
  { key: 'flickerAt', label: 'Flicker from', min: 0.5, max: 1, step: 0.01, def: 0.88 },
  { key: 'hz', label: 'Flicker Hz', min: 2, max: 20, step: 0.5, def: 8 },
  { key: 'flickerBody', label: 'Flicker body', min: 0.3, max: 1, step: 0.05, def: 0.9 },
  { key: 'blast', label: 'Blast (s, 0 = off)', min: 0, max: 5, step: 0.1, def: 1.2 },
];
const FLICKER = [[1, 1, 1], [1, 0.8, 0], [1, 0, 0]];

export function render(t, inp, out) {
  const p = inp.p, s = inp.state, n = inp.n, dt = Math.max(0, inp.dt);
  const x = clamp(Number.isFinite(inp.energy) ? inp.energy : 0, 0, 1);
  const c = SCENES[inp.scene]?.shout ?? SCENES.inferno.shout;
  s.stretch = x >= p.flickerAt && p.flickerAt < 1 ? (s.stretch == null ? 0 : s.stretch + dt) : null;
  if (s.blastAge != null) { s.blastAge += dt; if (s.blastAge >= s.blastSec) s.blastAge = null; }
  if (x >= 0.999 && !s.fired) { s.fired = true; s.blastSec = p.blast; s.blastAge = p.blast > 0 ? 0 : null; }
  else if (x < Math.min(p.flickerAt, 0.999)) s.fired = false;
  let body, head;
  if (s.stretch != null) {
    const f = FLICKER[Math.floor(s.stretch * p.hz) % 3];
    body = f.map((v) => v * p.flickerBody); head = f;
  } else {
    const w = p.whiten * x * Math.sqrt(x), v = p.lo + (p.hi - p.lo) * x, hw = Math.min(1, w + p.headWhite);
    body = c.map((ch) => v * (ch + (1 - ch) * w)); head = c.map((ch) => ch + (1 - ch) * hw);
  }
  const lit = x > 0 ? clamp(Math.ceil(x * n), 1, n) : 0;
  let a = 0;
  if (s.blastAge != null) {
    const hold = 0.2 * s.blastSec;
    a = s.blastAge <= hold ? 1 : clamp(1 - (s.blastAge - hold) / Math.max(1e-3, s.blastSec - hold), 0, 1) ** 2;
  }
  for (let i = 0; i < n; i++) {
    const col = i + 1 < lit ? body : i + 1 === lit ? head : [0, 0, 0];
    for (let ch = 0; ch < 3; ch++) out[i * 3 + ch] = col[ch] + (1 - col[ch]) * a;
  }
}
