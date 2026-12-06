// SHOUT (WARMING): Yarden's "charging tank" (6.12), lab iteration 2.
// Base = a port of shout_tank.rs (branch shoutfill-rust): a solid fill in the scene colour from LED 0 to ceil(fill*n),
// whitening a little as it rises, with a brighter head, and a white blast at a full bar.
// Iteration 2 (Yarden in the lab): no colour cycling at the end; less colour (lower whitening);
// the flicker starts around 1/3, slow, and speeds up and deepens especially in the last fifth;
// Iteration 3 (6.12): sparks and rising bolts are separate layers, each with its own range (start, peak, end) and colour;
// a colour-cycle layer (whole fill, a rising wave, or jumps) with its own colours, range and accelerating rate.
import { SCENES, clamp } from '../fxlib.js';
const hexRgb = (h) => [1, 3, 5].map((i) => parseInt(String(h).slice(i, i + 2), 16) / 255 || 0);

export const meta = { title: 'SHOUT מיכל טעינה', strips: 5,
  timeline: [
    { label: 'הלבנה', from: 'whitenFrom', to: 'whitenTo', on: 'whiten', color: '#e8e0b0' },
    { label: 'לבן מלא', from: 'fullWhiteAt', on: 'fullWhite', color: '#ffffff' },
    { label: 'הבהוב', from: 'flickerAt', peak: 'rampAt', to: 'flickerEnd', on: 'flickStyle', color: '#ff8a3d' },
    { label: 'ניצוצות', from: 'sparkAt', peak: 'sparkPeakAt', to: 'sparkEnd', on: 'sparkOn', color: '#9cc4ff' },
    { label: 'ברק עולה', from: 'boltAt', peak: 'boltPeakAt', to: 'boltEnd', on: 'boltOn', color: '#5b8cff' },
    { label: 'מעבר צבעים', from: 'cycAt', to: 'cycEnd', on: 'cycMode', color: '#d86bff' },
    { label: 'פיצוץ', point: true, on: 'blast', color: '#ffffff' },
  ],
  note: 'לכל אפקט טאב משלו עם טווח משלו: מתחיל ב-, שיא ב-, נפסק ב-.' };
export const params = [
  { group: 'צבע', key: 'useScene', label: 'צבע הסצנה (1) או צבע משלי (0)', min: 0, max: 1, step: 1, def: 0 },
  { group: 'צבע', key: 'fillColor', type: 'color', label: 'צבע המילוי', def: '#ffd500' },
  { group: 'הלבנה', key: 'whiten', label: 'כמה הלבנה בסוף הטווח', min: 0, max: 1, step: 0.01, def: 0.42 },
  { group: 'הלבנה', key: 'whitenFrom', label: 'מתחיל ב-', min: 0, max: 1, step: 0.01, def: 0 },
  { group: 'הלבנה', key: 'whitenTo', label: 'מגיע לסוף ב-', min: 0, max: 1, step: 0.01, def: 1 },
  { group: 'הלבנה', key: 'whitenCurve', label: 'עקומה (1 שווה, גבוה = בעיקר בסוף)', min: 0.3, max: 4, step: 0.1, def: 1.5 },
  { group: 'הלבנה', key: 'fullWhite', label: 'בר מלא = לבן לגמרי (0 לא, 1 כן)', min: 0, max: 1, step: 1, def: 1 },
  { group: 'הלבנה', key: 'fullWhiteAt', label: 'לבן לגמרי מ-', min: 0.5, max: 1, step: 0.005, def: 0.995 },
  { group: 'מילוי', key: 'lo', label: 'בהירות הקו בהתחלה', min: 0.2, max: 1, step: 0.01, def: 0.8 },
  { group: 'מילוי', key: 'hi', label: 'בהירות הקו בבר מלא', min: 0.2, max: 1, step: 0.01, def: 1.0 },
  { group: 'מילוי', key: 'headWhite', label: 'לובן הראש', min: 0, max: 1, step: 0.05, def: 1 },
  { group: 'הבהוב', key: 'flickStyle', label: 'סגנון (0 כבוי, 1 כל הקו, 2 רק הנורה העליונה, 3 ריצוד)', min: 0, max: 3, step: 1, def: 2 },
  { group: 'הבהוב', key: 'flickerAt', label: 'מתחיל ב-', min: 0, max: 1, step: 0.01, def: 0.33 },
  { group: 'הבהוב', key: 'rampAt', label: 'מאיץ מ-', min: 0, max: 1, step: 0.01, def: 0.8 },
  { group: 'הבהוב', key: 'flickerEnd', label: 'נפסק ב- (1 = עד הסוף)', min: 0, max: 1, step: 0.01, def: 1 },
  { group: 'הבהוב', key: 'hzSlow', label: 'מהירות בהתחלה (פעמים בשנייה)', min: 0.5, max: 6, step: 0.25, def: 1.5 },
  { group: 'הבהוב', key: 'hzMid', label: 'מהירות כשמתחיל להאיץ', min: 1, max: 10, step: 0.5, def: 8 },
  { group: 'הבהוב', key: 'hzFast', label: 'מהירות בבר מלא', min: 4, max: 25, step: 0.5, def: 14 },
  { group: 'הבהוב', key: 'depthSlow', label: 'עומק בהתחלה', min: 0, max: 1, step: 0.05, def: 0.25 },
  { group: 'הבהוב', key: 'flickOffMs', label: 'כמה זמן כבוי בכל הבהוב (מילישניות, 0 = שליש מכל מחזור)', min: 0, max: 400, step: 10, def: 0 },
  { group: 'הבהוב', key: 'flickTo', label: 'למה הוא מתחלף (0 כיבוי, 1 צבע אחד, 2 סבב צבעים לפי הסדר, 3 צבע אקראי מהסבב)', min: 0, max: 3, step: 1, def: 0 },
  { group: 'הבהוב', key: 'flickOver', label: 'מעלים גם את הניצוצות והברקים (0 לא, רק המילוי; 1 כן, כל הפס)', min: 0, max: 1, step: 1, def: 0 },
  { group: 'הבהוב', key: 'flickColor', type: 'color', label: 'צבע ההבהוב (בחירה מעבירה את "למה מתחלף" ל-1)', def: '#ffffff', onPick: () => ({ flickTo: 1 }) },
  { group: 'הבהוב', key: 'flickCols', label: 'צבעי הסבב (0 = צבעי טאב "מעבר צבעים", 1 = שלושה משלו)', min: 0, max: 1, step: 1, def: 0 },
  { group: 'הבהוב', key: 'flickC1', type: 'color', onPick: (p) => ({ flickCols: 1, flickTo: p.flickTo >= 2 ? p.flickTo : 2 }), label: 'סבב: צבע 1', def: '#ffffff' },
  { group: 'הבהוב', key: 'flickC2', type: 'color', onPick: (p) => ({ flickCols: 1, flickTo: p.flickTo >= 2 ? p.flickTo : 2 }), label: 'סבב: צבע 2', def: '#bfd9ff' },
  { group: 'הבהוב', key: 'flickC3', type: 'color', onPick: (p) => ({ flickCols: 1, flickTo: p.flickTo >= 2 ? p.flickTo : 2 }), label: 'סבב: צבע 3', def: '#000000' },
  { group: 'הבהוב', key: 'depthFast', label: 'עומק בבר מלא', min: 0, max: 1, step: 0.05, def: 0.7 },
  { group: 'ניצוצות', key: 'sparkOn', label: 'פעיל (0 כבוי, 1 נקודות, 2 קשתות)', min: 0, max: 2, step: 1, def: 1 },
  { group: 'ניצוצות', key: 'sparkSync', label: 'בין עמודי המתקן (1 זהה בכולם, 0 כל עמוד אקראי בנפרד)', min: 0, max: 1, step: 1, def: 0 },
  { group: 'ניצוצות', key: 'sparkColor', type: 'color', label: 'צבע הניצוצות', def: '#bfd9ff' },
  { group: 'ניצוצות', key: 'sparkAt', label: 'מתחיל ב-', min: 0, max: 1, step: 0.01, def: 0.4 },
  { group: 'ניצוצות', key: 'sparkPeakAt', label: 'מגיע לשיא ב-', min: 0, max: 1, step: 0.01, def: 0.65 },
  { group: 'ניצוצות', key: 'sparkEnd', label: 'נפסק ב- (1 = עד הסוף)', min: 0, max: 1, step: 0.01, def: 0.75 },
  { group: 'ניצוצות', key: 'sparkCurve', label: 'עקומה (1 שווה, גבוה = מתגבר בעיקר בסוף)', min: 0.3, max: 4, step: 0.1, def: 1.5 },
  { group: 'ניצוצות', key: 'sparkRateMin', label: 'כמה בשנייה בהתחלה', min: 0, max: 60, step: 0.5, def: 4 },
  { group: 'ניצוצות', key: 'sparkRate', label: 'כמה בשנייה בשיא', min: 0.5, max: 60, step: 0.5, def: 30 },
  { group: 'ניצוצות', key: 'sparkLife', label: 'משך כל ניצוץ (שניות)', min: 0.05, max: 1.5, step: 0.05, def: 0.35 },
  { group: 'ניצוצות', key: 'sparkCrackle', label: 'ריצוד בתוך הקשת (פעמים בשנייה, 0 יציב)', min: 0, max: 20, step: 1, def: 0 },
  { group: 'ברק עולה', key: 'boltSync', label: 'בין עמודי המתקן (1 אותו ברק בכולם, 0 כל עמוד בנפרד)', min: 0, max: 1, step: 1, def: 1 },
  { group: 'ברק עולה', key: 'boltOn', label: 'פעיל (0 כבוי, 1 פעיל)', min: 0, max: 1, step: 1, def: 1 },
  { group: 'ברק עולה', key: 'boltColor', type: 'color', label: 'צבע הברק', def: '#bfd9ff' },
  { group: 'ברק עולה', key: 'boltAt', label: 'מתחיל ב-', min: 0, max: 1, step: 0.01, def: 0.7 },
  { group: 'ברק עולה', key: 'boltPeakAt', label: 'מגיע לשיא ב-', min: 0, max: 1, step: 0.01, def: 1 },
  { group: 'ברק עולה', key: 'boltEnd', label: 'נפסק ב- (1 = עד הסוף)', min: 0, max: 1, step: 0.01, def: 1 },
  { group: 'ברק עולה', key: 'boltCurve', label: 'עקומה (1 שווה, גבוה = מתגבר בעיקר בסוף)', min: 0.3, max: 4, step: 0.1, def: 2 },
  { group: 'ברק עולה', key: 'boltRateMin', label: 'כמה ברקים בשנייה בהתחלה', min: 0, max: 10, step: 0.1, def: 0.4 },
  { group: 'ברק עולה', key: 'boltRate', label: 'כמה ברקים בשנייה בשיא', min: 0.2, max: 10, step: 0.1, def: 3 },
  { group: 'ברק עולה', key: 'boltRandom', label: 'אקראיות בקצב (0 קבוע, 1 אקראי לגמרי)', min: 0, max: 1, step: 0.05, def: 0.7 },
  { group: 'ברק עולה', key: 'boltSpeedVar', label: 'אקראיות במהירות (±)', min: 0, max: 0.8, step: 0.05, def: 0.3 },
  { group: 'ברק עולה', key: 'boltSpeed', label: 'מהירות עלייה (נורות בשנייה)', min: 10, max: 400, step: 5, def: 225 },
  { group: 'ברק עולה', key: 'boltTail', label: 'אורך הזנב (נורות)', min: 2, max: 60, step: 1, def: 19 },
  { group: 'מעבר צבעים', key: 'cycMode', label: 'סגנון (0 כבוי, 1 כל הקו מתחלף בהדרגה, 2 גל צבעים עולה, 3 קפיצה בין צבעים)', min: 0, max: 3, step: 1, def: 0 },
  { group: 'מעבר צבעים', key: 'cycCount', label: 'כמה צבעים (2 או 3)', min: 2, max: 3, step: 1, def: 3 },
  { group: 'מעבר צבעים', key: 'cycC1', type: 'color', label: 'צבע 1', def: '#ffd500' },
  { group: 'מעבר צבעים', key: 'cycC2', type: 'color', label: 'צבע 2', def: '#ff5a00' },
  { group: 'מעבר צבעים', key: 'cycC3', type: 'color', label: 'צבע 3', def: '#ff1e6e' },
  { group: 'מעבר צבעים', key: 'cycAt', label: 'מתחיל ב-', min: 0, max: 1, step: 0.01, def: 0.3 },
  { group: 'מעבר צבעים', key: 'cycEnd', label: 'נפסק ב- (1 = עד הסוף)', min: 0, max: 1, step: 0.01, def: 1 },
  { group: 'מעבר צבעים', key: 'cycMix', label: 'כמה חזק (0 רק צבע המילוי, 1 רק צבעי המעבר)', min: 0, max: 1, step: 0.05, def: 1 },
  { group: 'מעבר צבעים', key: 'cycHzMin', label: 'קצב בהתחלה (מחזורים בשנייה)', min: 0.05, max: 3, step: 0.05, def: 0.3 },
  { group: 'מעבר צבעים', key: 'cycHz', label: 'קצב בסוף הטווח (בקפיצה מוגבל ל-3)', min: 0.05, max: 6, step: 0.05, def: 1.5 },
  { group: 'מעבר צבעים', key: 'cycCurve', label: 'עקומת ההאצה (1 שווה, גבוה = מאיץ בעיקר בסוף)', min: 0.3, max: 4, step: 0.1, def: 1.5 },
  { group: 'מעבר צבעים', key: 'cycWave', label: 'אורך הגל (נורות, סגנון 2)', min: 10, max: 180, step: 5, def: 60 },
  { group: 'פיצוץ בסוף', key: 'blast', label: 'משך (שניות, 0 כבוי)', min: 0, max: 5, step: 0.1, def: 1.2 },
];

const lerp = (a, b, k) => a + (b - a) * k;

// Flicker rate and depth: slow from flickerAt to rampAt, then accelerating (quadratic) to full.
function flick(p, x) {
  if (x < p.flickerAt || x > p.flickerEnd) return null;
  if (x < p.rampAt) {
    const k = (x - p.flickerAt) / Math.max(1e-3, p.rampAt - p.flickerAt);
    return { hz: lerp(p.hzSlow, p.hzMid, k), depth: lerp(p.depthSlow, (p.depthSlow + p.depthFast) / 2, k) };
  }
  const k = clamp((x - p.rampAt) / Math.max(1e-3, 1 - p.rampAt), 0, 1) ** 2;
  return { hz: lerp(p.hzMid, p.hzFast, k), depth: lerp((p.depthSlow + p.depthFast) / 2, p.depthFast, k) };
}

// Strength 0..1 of an effect with its own range: off outside [from, end], growing from `from` to `peak` along `curve`.
function strength(x, from, peak, end, curve) {
  if (x < from || x > end) return null;
  return clamp((x - from) / Math.max(1e-3, peak - from), 0, 1) ** curve;
}
// Colour at cycle position u (0..1 around the loop of cols); `hard` jumps instead of blending.
function cycColour(cols, u, hard) {
  const m = cols.length, q = (((u % 1) + 1) % 1) * m, i = Math.floor(q) % m;
  if (hard) return cols[i];
  const a = cols[i], b = cols[(i + 1) % m], k = q - Math.floor(q), e = k * k * (3 - 2 * k);
  return [lerp(a[0], b[0], e), lerp(a[1], b[1], e), lerp(a[2], b[2], e)];
}

export function render(t, inp, out) {
  const p = inp.p, s = inp.state, n = inp.n, dt = Math.max(0, inp.dt);
  const x = clamp(Number.isFinite(inp.energy) ? inp.energy : 0, 0, 1);
  const c = p.useScene ? (SCENES[inp.scene]?.shout ?? SCENES.inferno.shout) : hexRgb(p.fillColor);
  if (s.blastAge != null) { s.blastAge += dt; if (s.blastAge >= s.blastSec) s.blastAge = null; }
  if (x >= 0.999 && !s.fired) { s.fired = true; s.blastSec = p.blast; s.blastAge = p.blast > 0 ? 0 : null; }
  else if (x < 0.9) s.fired = false;

  const wk = clamp((x - p.whitenFrom) / Math.max(1e-3, p.whitenTo - p.whitenFrom), 0, 1) ** p.whitenCurve;
  const allWhite = p.fullWhite && x >= p.fullWhiteAt;
  const w = allWhite ? 1 : p.whiten * wk, v = allWhite ? 1 : lerp(p.lo, p.hi, x), hw = Math.min(1, w + p.headWhite);
  const body = c.map((ch) => v * (ch + (1 - ch) * w)), head = c.map((ch) => ch + (1 - ch) * hw);
  const lit = x > 0 ? clamp(Math.ceil(x * n), 1, n) : 0;

  // Flicker: phase integrates the rising rate, so speeding up never jumps.
  const f = p.flickStyle > 0 ? flick(p, x) : null;
  // Each dip moves the lit LEDs `depth` of the way to the dip colour: black (off), one colour, or the next colour of a
  // rotation (in order or random; the colour-cycle tab's colours or three of its own). The dip lasts flickOffMs.
  let dipBody = 0, dipHead = 0, dipCol = [0, 0, 0];
  if (f) {
    const ph = (s.ph ?? 0) + dt * f.hz;
    if (ph >= 1) s.fi = p.flickTo === 3 ? Math.floor(Math.random() * 3) : (s.fi ?? 0) + 1;   // a new dip: next colour
    s.ph = ph % 1;
    const duty = p.flickOffMs > 0 ? clamp((p.flickOffMs / 1000) * f.hz, 0.05, 0.9) : 0.35;
    const off = s.ph < duty;                     // a short dip each cycle reads as flicker, not breathing
    if (p.flickTo === 1) dipCol = hexRgb(p.flickColor);
    else if (p.flickTo >= 2) {
      const pal = (p.flickCols ? [p.flickC1, p.flickC2, p.flickC3] : [p.cycC1, p.cycC2, p.cycC3].slice(0, p.cycCount)).map(hexRgb);
      dipCol = pal[(s.fi ?? 0) % pal.length];
    }
    if (p.flickStyle === 1) { dipBody = off ? f.depth : 0; dipHead = dipBody; }
    else if (p.flickStyle === 2) dipHead = off ? f.depth : 0;
    // style 3 (shimmer) is per LED below
  } else s.ph = 0;

  // Colour cycle: its own range, the rate grows from cycHzMin to cycHz along cycCurve; the phase integrates the rate.
  const cyc = p.cycMode > 0 ? strength(x, p.cycAt, p.cycEnd, p.cycEnd, p.cycCurve) : null;
  let cycCols = null;
  if (cyc != null) {
    let hz = lerp(p.cycHzMin, p.cycHz, cyc);
    if (p.cycMode === 3) hz = Math.min(hz, 3);   // whole-strip colour jumps: at most 3 a second (photosensitivity)
    s.cph = ((s.cph ?? 0) + dt * hz) % 1;
    cycCols = [p.cycC1, p.cycC2, p.cycC3].slice(0, p.cycCount).map(hexRgb);
  }

  // Sparks: short points/arcs at random places inside the fill, with their own range and rate.
  const SP = p.sparkSync && inp.shared ? (inp.shared.spark ??= {}) : s, ownS = !(p.sparkSync && inp.shared) || (inp.col ?? 0) === 0;
  SP.arcs ??= [];
  const sk = p.sparkOn > 0 && lit > 4 ? strength(x, p.sparkAt, p.sparkPeakAt, p.sparkEnd, p.sparkCurve) : null;
  if (!ownS) { /* another column advances the shared sparks */ }
  else if (sk != null) {
    SP.eAcc = (SP.eAcc ?? 0) + dt * lerp(p.sparkRateMin, p.sparkRate, sk);
    while (SP.eAcc >= 1) {
      SP.eAcc -= Math.random() * 1.2 + 0.4;       // irregular spacing
      const life = p.sparkLife * (0.7 + 0.6 * Math.random());
      const len = p.sparkOn === 2 ? 3 + Math.floor(Math.random() * 6) : 1;
      SP.arcs.push({ at: Math.floor(Math.random() * Math.max(1, lit - len)), len, life, age: 0 });
    }
  } else SP.eAcc = 0;

  // Rising bolts: a bright head that climbs from LED 0 to the top of the fill with a fading tail, own range and rate.
  // Random spacing: the mean gap is 1 / rate; boltRandom blends a fixed gap with an exponential (Poisson) one.
  // boltSync: one bolt list for all the rig's columns (inp.shared), advanced by column 0 only, so every column shows
  // the same bolts at the same moment; sparkSync likewise for the sparks.
  const col0 = (inp.col ?? 0) === 0;
  const B = p.boltSync && inp.shared ? (inp.shared.bolt ??= {}) : s, ownB = !(p.boltSync && inp.shared) || col0;
  B.bolts ??= [];
  const bk = p.boltOn > 0 && lit > 4 ? strength(x, p.boltAt, p.boltPeakAt, p.boltEnd, p.boltCurve) : null;
  if (!ownB) { /* another column advances the shared bolts */ }
  else if (bk != null) {
    const rate = lerp(p.boltRateMin, p.boltRate, bk);
    B.bNext = (B.bNext ?? Math.random() / Math.max(0.05, rate)) - dt;   // a random first gap, so separate columns do not fire together
    if (rate > 0.01 && B.bNext <= 0) {
      const jitter = lerp(1, -Math.log(1 - Math.random() * 0.999), p.boltRandom);
      B.bNext = clamp(jitter, 0.12, 5) / rate;
      const sp = p.boltSpeed * (1 + p.boltSpeedVar * (Math.random() * 2 - 1));
      B.bolts.push({ bolt: true, pos: 0, speed: sp });
    }
  } else B.bNext = undefined;
  const sc = hexRgb(p.sparkColor), bc = hexRgb(p.boltColor);
  if (ownB) { for (const a of B.bolts) a.pos += a.speed * dt; B.bolts = B.bolts.filter((a) => a.pos - p.boltTail < lit); }
  if (ownS) SP.arcs = SP.arcs.filter((a) => (a.age += dt) < a.life);

  for (let i = 0; i < n; i++) {
    let col = i + 1 < lit ? body : i + 1 === lit ? head : null;
    if (col && cycCols && !allWhite) {
      const u = p.cycMode === 2 ? s.cph - i / p.cycWave : s.cph;   // mode 2: the colours travel up the strip
      const cc = cycColour(cycCols, u, p.cycMode === 3), base = c.map((ch, j) => lerp(ch, cc[j], p.cycMix));
      const ww = i + 1 === lit ? hw : w, vv = i + 1 === lit ? 1 : v;
      col = base.map((ch) => vv * (ch + (1 - ch) * ww));
    }
    let k = i + 1 === lit ? dipHead : dipBody;
    if (col && f && p.flickStyle === 3) k = f.depth * (Math.random() < 0.5 ? Math.random() : 0);
    const kIn = p.flickOver ? 0 : k;   // flickOver: the dip is applied after the sparks/bolts, so it hides them too
    let r = col ? lerp(col[0], dipCol[0], kIn) : 0, g = col ? lerp(col[1], dipCol[1], kIn) : 0, b = col ? lerp(col[2], dipCol[2], kIn) : 0;
    if (col) for (const a of [...B.bolts, ...SP.arcs]) {
      if (a.bolt) {
        const d = a.pos - i;                                   // LEDs behind the head (fractional, so it glides)
        if (i < lit && d > -1 && d < p.boltTail) {
          const e = d < 0 ? 1 + d : Math.pow(1 - d / p.boltTail, 1.5);
          r = lerp(r, bc[0], e); g = lerp(g, bc[1], e); b = lerp(b, bc[2], e);
        }
        continue;
      }
      const at = a.at;
      if (i >= at && i < at + a.len && i < lit) {
        const u = a.age / a.life, env = Math.min(1, u / 0.15, (1 - u) / 0.3);          // soft in, slower out
        const on = p.sparkCrackle > 0 ? (Math.floor(a.age * p.sparkCrackle * 2) % 2 === 0 ? 1 : 0.45) : 1;
        const e = env * on;
        r = lerp(r, sc[0], e); g = lerp(g, sc[1], e); b = lerp(b, sc[2], e);
      }
    }
    if (col && p.flickOver && k > 0) { r = lerp(r, dipCol[0], k); g = lerp(g, dipCol[1], k); b = lerp(b, dipCol[2], k); }
    out[i * 3] = r; out[i * 3 + 1] = g; out[i * 3 + 2] = b;
  }
  if (s.blastAge != null) {
    const hold = 0.2 * s.blastSec;
    const a = s.blastAge <= hold ? 1 : clamp(1 - (s.blastAge - hold) / Math.max(1e-3, s.blastSec - hold), 0, 1) ** 2;
    for (let i = 0; i < n * 3; i++) out[i] = out[i] + (1 - out[i]) * a;
  }
}
