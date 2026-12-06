// SHOUT (WARMING): Yarden's "charging tank" (6.12), lab iteration 2.
// Base = a port of shout_tank.rs (branch shoutfill-rust): a solid fill in the scene colour from LED 0 to ceil(fill*n),
// whitening a little as it rises, with a brighter head, and a white blast at a full bar.
// Iteration 2 (Yarden in the lab): no colour cycling at the end; less colour (lower whitening);
// the flicker starts around 1/3, slow, and speeds up and deepens especially in the last fifth;
// electricity from 1/2. `flickStyle` and `elecStyle` choose between alternative looks (0 = off).
import { SCENES, clamp } from '../fxlib.js';

export const meta = { title: 'SHOUT מיכל טעינה', note: 'flickStyle: 1 whole fill dips, 2 head only, 3 shimmer. elecStyle: 1 sparks, 2 arcs, 3 lightning crawling up.' };
export const params = [
  { key: 'whiten', label: 'Whiten at full (w)', min: 0, max: 1, step: 0.01, def: 0.3 },
  { key: 'lo', label: 'Body level empty (v)', min: 0.2, max: 1, step: 0.01, def: 0.8 },
  { key: 'hi', label: 'Body level full (v)', min: 0.2, max: 1, step: 0.01, def: 1.0 },
  { key: 'headWhite', label: 'Head white', min: 0, max: 1, step: 0.05, def: 0.4 },
  { key: 'flickStyle', label: 'Flicker style (0 off, 1 dips, 2 head, 3 shimmer)', min: 0, max: 3, step: 1, def: 1 },
  { key: 'flickerAt', label: 'Flicker from', min: 0.1, max: 1, step: 0.01, def: 0.33 },
  { key: 'rampAt', label: 'Flicker speeds up from', min: 0.5, max: 1, step: 0.01, def: 0.8 },
  { key: 'hzSlow', label: 'Flicker Hz at start', min: 0.5, max: 6, step: 0.25, def: 1.5 },
  { key: 'hzMid', label: 'Flicker Hz at speed-up', min: 1, max: 10, step: 0.5, def: 4 },
  { key: 'hzFast', label: 'Flicker Hz at full', min: 4, max: 25, step: 0.5, def: 14 },
  { key: 'depthSlow', label: 'Flicker depth at start', min: 0, max: 1, step: 0.05, def: 0.25 },
  { key: 'depthFast', label: 'Flicker depth at full', min: 0, max: 1, step: 0.05, def: 0.7 },
  { key: 'elecStyle', label: 'Electricity (0 off, 1 sparks, 2 arcs, 3 lightning up)', min: 0, max: 3, step: 1, def: 2 },
  { key: 'elecAt', label: 'Electricity from', min: 0.1, max: 1, step: 0.01, def: 0.5 },
  { key: 'elecRate', label: 'Electricity per second at full', min: 1, max: 40, step: 1, def: 14 },
  { key: 'elecBlue', label: 'Electricity blue tint', min: 0, max: 1, step: 0.05, def: 0.3 },
  { key: 'blast', label: 'Blast (s, 0 = off)', min: 0, max: 5, step: 0.1, def: 1.2 },
];

const lerp = (a, b, k) => a + (b - a) * k;

// Flicker rate and depth: slow from flickerAt to rampAt, then accelerating (quadratic) to full.
function flick(p, x) {
  if (x < p.flickerAt) return null;
  if (x < p.rampAt) {
    const k = (x - p.flickerAt) / Math.max(1e-3, p.rampAt - p.flickerAt);
    return { hz: lerp(p.hzSlow, p.hzMid, k), depth: lerp(p.depthSlow, (p.depthSlow + p.depthFast) / 2, k) };
  }
  const k = clamp((x - p.rampAt) / Math.max(1e-3, 1 - p.rampAt), 0, 1) ** 2;
  return { hz: lerp(p.hzMid, p.hzFast, k), depth: lerp((p.depthSlow + p.depthFast) / 2, p.depthFast, k) };
}

export function render(t, inp, out) {
  const p = inp.p, s = inp.state, n = inp.n, dt = Math.max(0, inp.dt);
  const x = clamp(Number.isFinite(inp.energy) ? inp.energy : 0, 0, 1);
  const c = SCENES[inp.scene]?.shout ?? SCENES.inferno.shout;
  s.arcs ??= [];
  if (s.blastAge != null) { s.blastAge += dt; if (s.blastAge >= s.blastSec) s.blastAge = null; }
  if (x >= 0.999 && !s.fired) { s.fired = true; s.blastSec = p.blast; s.blastAge = p.blast > 0 ? 0 : null; }
  else if (x < 0.9) s.fired = false;

  const w = p.whiten * x * Math.sqrt(x), v = lerp(p.lo, p.hi, x), hw = Math.min(1, w + p.headWhite);
  const body = c.map((ch) => v * (ch + (1 - ch) * w)), head = c.map((ch) => ch + (1 - ch) * hw);
  const lit = x > 0 ? clamp(Math.ceil(x * n), 1, n) : 0;

  // Flicker: phase integrates the rising rate, so speeding up never jumps.
  const f = p.flickStyle > 0 ? flick(p, x) : null;
  let dipBody = 1, dipHead = 1;
  if (f) {
    s.ph = ((s.ph ?? 0) + dt * f.hz) % 1;
    const off = s.ph < 0.35;                     // a short dip each cycle reads as flicker, not breathing
    if (p.flickStyle === 1) { dipBody = off ? 1 - f.depth : 1; dipHead = dipBody; }
    else if (p.flickStyle === 2) dipHead = off ? 1 - f.depth : 1;
    // style 3 (shimmer) is per LED below
  } else s.ph = 0;

  // Electricity: bright white/blue-white events inside the fill, more often as the bar rises.
  const ec = [lerp(1, 0.75, p.elecBlue), lerp(1, 0.85, p.elecBlue), 1];
  if (p.elecStyle > 0 && x >= p.elecAt && lit > 4) {
    const k = (x - p.elecAt) / Math.max(1e-3, 1 - p.elecAt);
    const rate = p.elecRate * (0.25 + 0.75 * k);
    s.eAcc = (s.eAcc ?? 0) + dt * rate;
    while (s.eAcc >= 1) {
      s.eAcc -= Math.random() * 1.5 + 0.25;      // irregular spacing
      if (p.elecStyle === 1) s.arcs.push({ at: Math.floor(Math.random() * (lit - 1)), len: 1, life: 0.06, age: 0 });
      else if (p.elecStyle === 2) { const len = 3 + Math.floor(Math.random() * 6); s.arcs.push({ at: Math.floor(Math.random() * Math.max(1, lit - len)), len, life: 0.05 + Math.random() * 0.07, age: 0 }); }
      else s.arcs.push({ at: 0, len: 6, life: 0.18, age: 0, crawl: true });
    }
  } else { s.eAcc = 0; }
  s.arcs = s.arcs.filter((a) => (a.age += dt) < a.life);

  for (let i = 0; i < n; i++) {
    let col = i + 1 < lit ? body : i + 1 === lit ? head : null;
    let k = i + 1 === lit ? dipHead : dipBody;
    if (col && f && p.flickStyle === 3) k = 1 - f.depth * (Math.random() < 0.5 ? Math.random() : 0);
    let r = col ? col[0] * k : 0, g = col ? col[1] * k : 0, b = col ? col[2] * k : 0;
    if (col) for (const a of s.arcs) {
      const at = a.crawl ? Math.floor((a.age / a.life) * lit) : a.at;
      if (i >= at && i < at + a.len && i < lit) {
        const e = a.crawl ? 1 - (i - at) / a.len : 1 - a.age / a.life * 0.5;
        r = lerp(r, ec[0], e); g = lerp(g, ec[1], e); b = lerp(b, ec[2], e);
      }
    }
    out[i * 3] = r; out[i * 3 + 1] = g; out[i * 3 + 2] = b;
  }
  if (s.blastAge != null) {
    const hold = 0.2 * s.blastSec;
    const a = s.blastAge <= hold ? 1 : clamp(1 - (s.blastAge - hold) / Math.max(1e-3, s.blastSec - hold), 0, 1) ** 2;
    for (let i = 0; i < n * 3; i++) out[i] = out[i] + (1 - out[i]) * a;
  }
}
