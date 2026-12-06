// The rise and fall after a punch. Yarden 6.12: on the real strip the current line is NOT continuous (its brightness grows
// from 0.5 at LED 0 to 1 at the top, with a soft 1.5-LED head, so at bus 37 the dither and the dim channels break it into
// patches). Seed: the same motion as brain-rs fight_fx.rs (starts after the flash, climbs in 0.30 - 0.14 k s to
// 0.15 + 0.80 k of the strip, falls back as long, a follow-up punch continues from the lit height), drawn as ONE solid run:
// every LED from 0 to the head the same colour, snapped to whole duty levels (pipe.snap) so the bridge dither cannot make
// neighbours differ, channels under half a level dropped, no soft head.
import { clamp, mix3, riseColour, riseUpSec, riseHeight, put } from '../fxlib.js';

export const meta = { title: 'עלייה וירידה', note: 'Current motion, drawn as one continuous solid run (snapped to duty levels).' };
export const params = [
  { key: 'level', label: 'Brightness', min: 0.2, max: 1, step: 0.01, def: 0.85 },
  { key: 'byPower', label: 'Brightness by power', min: 0, max: 1, step: 0.05, def: 0.15 },
  { key: 'flashMs', label: 'Starts after (ms)', min: 0, max: 300, step: 5, def: 130 },
  { key: 'speed', label: 'Speed ×', min: 0.3, max: 3, step: 0.05, def: 1 },
  { key: 'height', label: 'Height ×', min: 0.3, max: 1.2, step: 0.05, def: 1 },
  { key: 'snap', label: 'Snap to duty levels (1 = on)', min: 0, max: 1, step: 1, def: 1 },
];
const STRONG = [1, 0.15, 0.85];

/** Lit height (LEDs, float) of the current rise at t, keeping the interrupted-rise state in `s`. */
export function head(t, inp) {
  const p = inp.p, s = inp.state, n = inp.n;
  const seen = s.seen ?? -1;
  for (const pu of inp.punches) {
    if (pu.id <= seen) continue;
    s.seen = pu.id;
    const k = clamp(pu.intensity / 100, 0, 1);
    const lit = s.rise && pu.t >= s.rise.t0 ? riseHead(s.rise, pu.t, p) : 0;
    const t0 = pu.t + p.flashMs / 1000;
    s.rise = { t0, k, h0: lit, hmax: Math.max(Math.min(1, riseHeight(k) * p.height) * (n - 1), lit), strong: pu.strong, festive: pu.festive };
  }
  if (!s.rise || t < s.rise.t0) return 0;
  return riseHead(s.rise, t, p);
}

function riseHead(r, t, p) {
  const a = t - r.t0, tu = riseUpSec(r.k) / p.speed;
  if (a < tu) { const u = Math.max(0, a / tu); return r.h0 + (r.hmax - r.h0) * (1 - (1 - u) * (1 - u)); }
  const v = Math.min(1, (a - tu) / tu);
  return r.hmax * (1 - v * v * (3 - 2 * v));
}

export function render(t, inp, out) {
  const p = inp.p, s = inp.state, h = head(t, inp), r = s.rise;
  if (!r || h <= 0) return;
  const base = r.strong ? STRONG : mix3(riseColour(inp.scene), STRONG, clamp(r.festive ?? 0, 0, 1) ** 1.5);
  const k = p.level * (1 - p.byPower + p.byPower * r.k);
  let c = base.map((v) => v * k);
  if (p.snap >= 1) c = inp.pipe.snap(c);
  const top = Math.min(inp.n - 1, Math.round(h));
  for (let i = 0; i <= top; i++) put(out, i, c);
}
