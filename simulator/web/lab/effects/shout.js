// SHOUT (WARMING): Yarden's "charging tank" (6.12), lab iteration 2.
// Base = a port of shout_tank.rs (branch shoutfill-rust): a solid fill in the scene colour from LED 0 to ceil(fill*n),
// whitening a little as it rises, with a brighter head, and a white blast at a full bar.
// Iteration 2 (Yarden in the lab): no colour cycling at the end; less colour (lower whitening);
// the flicker starts around 1/3, slow, and speeds up and deepens especially in the last fifth;
// electricity from 1/2. `flickStyle` and `elecStyle` choose between alternative looks (0 = off).
import { SCENES, clamp, hsv } from '../fxlib.js';

export const meta = { title: 'SHOUT מיכל טעינה', note: 'הפרמטרים מקובצים לפי אפקט: מילוי, הבהוב, חשמל, פיצוץ.' };
export const params = [
  { group: 'צבע', key: 'useScene', label: 'צבע הסצנה (1) או צבע משלי (0)', min: 0, max: 1, step: 1, def: 0 },
  { group: 'צבע', key: 'hue', label: 'גוון (0 אדום, 30 כתום, 50 צהוב, 120 ירוק, 210 כחול, 300 ורוד)', min: 0, max: 360, step: 1, def: 50 },
  { group: 'צבע', key: 'sat', label: 'רוויה', min: 0, max: 1, step: 0.01, def: 1 },
  { group: 'מילוי', key: 'whiten', label: 'הלבנה בבר מלא', min: 0, max: 1, step: 0.01, def: 0.42 },
  { group: 'מילוי', key: 'lo', label: 'בהירות הקו בהתחלה', min: 0.2, max: 1, step: 0.01, def: 0.8 },
  { group: 'מילוי', key: 'hi', label: 'בהירות הקו בבר מלא', min: 0.2, max: 1, step: 0.01, def: 1.0 },
  { group: 'מילוי', key: 'headWhite', label: 'לובן הראש', min: 0, max: 1, step: 0.05, def: 1 },
  { group: 'הבהוב', key: 'flickStyle', label: 'סגנון (0 כבוי, 1 כל הקו, 2 רק הראש, 3 ריצוד)', min: 0, max: 3, step: 1, def: 2 },
  { group: 'הבהוב', key: 'flickerAt', label: 'מתחיל ב-', min: 0.1, max: 1, step: 0.01, def: 0.33 },
  { group: 'הבהוב', key: 'rampAt', label: 'מאיץ מ-', min: 0.5, max: 1, step: 0.01, def: 0.8 },
  { group: 'הבהוב', key: 'hzSlow', label: 'מהירות בהתחלה (פעמים בשנייה)', min: 0.5, max: 6, step: 0.25, def: 1.5 },
  { group: 'הבהוב', key: 'hzMid', label: 'מהירות כשמתחיל להאיץ', min: 1, max: 10, step: 0.5, def: 8 },
  { group: 'הבהוב', key: 'hzFast', label: 'מהירות בבר מלא', min: 4, max: 25, step: 0.5, def: 14 },
  { group: 'הבהוב', key: 'depthSlow', label: 'עומק בהתחלה', min: 0, max: 1, step: 0.05, def: 0.25 },
  { group: 'הבהוב', key: 'depthFast', label: 'עומק בבר מלא', min: 0, max: 1, step: 0.05, def: 0.7 },
  { group: 'חשמל', key: 'elecStyle', label: 'סגנון (0 כבוי, 1 ניצוצות, 2 קשתות, 3 ברק עולה)', min: 0, max: 3, step: 1, def: 3 },
  { group: 'חשמל', key: 'elecAt', label: 'מתחיל ב-', min: 0.1, max: 1, step: 0.01, def: 0.5 },
  { group: 'חשמל', key: 'elecRate', label: 'כמה ניצוצות בשנייה בבר מלא (סגנונות 1–2 בלבד)', min: 0.5, max: 60, step: 0.5, def: 15 },
  { group: 'חשמל', key: 'elecLife', label: 'משך כל ניצוץ (סגנונות 1–2 בלבד)', min: 0.1, max: 1.5, step: 0.05, def: 0.35 },
  { group: 'חשמל', key: 'elecCrackle', label: 'ריצוד בתוך הקשת (פעמים בשנייה, 0 יציב)', min: 0, max: 20, step: 1, def: 0 },
  { group: 'ברק עולה (סגנון 3)', key: 'boltRate', label: 'כמה ברקים בשנייה בבר מלא', min: 0.2, max: 10, step: 0.1, def: 1.5 },
  { group: 'ברק עולה (סגנון 3)', key: 'boltSpeed', label: 'מהירות עלייה (נורות בשנייה)', min: 10, max: 400, step: 5, def: 90 },
  { group: 'ברק עולה (סגנון 3)', key: 'boltTail', label: 'אורך הזנב (נורות)', min: 2, max: 60, step: 1, def: 14 },
  { group: 'חשמל', key: 'elecBlue', label: 'גוון כחול', min: 0, max: 1, step: 0.05, def: 1 },
  { group: 'פיצוץ בסוף', key: 'blast', label: 'משך (שניות, 0 כבוי)', min: 0, max: 5, step: 0.1, def: 1.2 },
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
  const c = p.useScene ? (SCENES[inp.scene]?.shout ?? SCENES.inferno.shout) : hsv(p.hue, p.sat, 1);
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
    if (p.elecStyle === 3) {
      // Rising bolts: a bright head that climbs continuously from LED 0 to the top of the fill, with a fading tail.
      s.bAcc = (s.bAcc ?? 0.9) + dt * p.boltRate * (0.35 + 0.65 * k);
      if (s.bAcc >= 1) { s.bAcc -= 0.6 + Math.random() * 0.8; s.arcs.push({ bolt: true, pos: 0, life: 99, age: 0 }); }
    }
    const rate = p.elecStyle === 3 ? 0 : p.elecRate * (0.25 + 0.75 * k);
    s.eAcc = (s.eAcc ?? 0) + dt * rate;
    while (s.eAcc >= 1) {
      s.eAcc -= Math.random() * 1.2 + 0.4;       // irregular spacing
      const life = p.elecLife * (0.7 + 0.6 * Math.random());
      if (p.elecStyle === 1) s.arcs.push({ at: Math.floor(Math.random() * (lit - 1)), len: 1, life, age: 0 });
      else if (p.elecStyle === 2) { const len = 3 + Math.floor(Math.random() * 6); s.arcs.push({ at: Math.floor(Math.random() * Math.max(1, lit - len)), len, life, age: 0 }); }
    }
  } else { s.eAcc = 0; }
  for (const a of s.arcs) if (a.bolt) a.pos += p.boltSpeed * dt;
  s.arcs = s.arcs.filter((a) => (a.age += dt) < a.life && (!a.bolt || a.pos - p.boltTail < lit));

  for (let i = 0; i < n; i++) {
    let col = i + 1 < lit ? body : i + 1 === lit ? head : null;
    let k = i + 1 === lit ? dipHead : dipBody;
    if (col && f && p.flickStyle === 3) k = 1 - f.depth * (Math.random() < 0.5 ? Math.random() : 0);
    let r = col ? col[0] * k : 0, g = col ? col[1] * k : 0, b = col ? col[2] * k : 0;
    if (col) for (const a of s.arcs) {
      if (a.bolt) {
        const d = a.pos - i;                                   // LEDs behind the head (fractional, so it glides)
        if (i < lit && d > -1 && d < p.boltTail) {
          const e = d < 0 ? 1 + d : Math.pow(1 - d / p.boltTail, 1.5);
          r = lerp(r, ec[0], e); g = lerp(g, ec[1], e); b = lerp(b, ec[2], e);
        }
        continue;
      }
      const at = a.at;
      if (i >= at && i < at + a.len && i < lit) {
        const u = a.age / a.life, env = Math.min(1, u / 0.15, (1 - u) / 0.3);          // soft in, slower out
        const on = p.elecCrackle > 0 ? (Math.floor(a.age * p.elecCrackle * 2) % 2 === 0 ? 1 : 0.45) : 1;
        const e = env * on;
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
