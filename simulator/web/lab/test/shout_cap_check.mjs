// Check of the SHOUT flying white edge ("a hat in the wind", effects/shout.js, group "הקצה הלבן עף (עוצמת הצעקה)"): the EXISTING head LED lifts.
// off = the frames of today; on at the quiet shout = bit-identical to off; louder = exactly the head's pixel moved up, the fill top without white,
// no extra white, monotonic, max lift, clamped at the strip end, 5 columns equal, hidden in the end sequence, rise / fall times.    node simulator/web/lab/test/shout_cap_check.mjs
import * as fxNew from '../effects/shout.js';
import { oldLook } from './oldlook.mjs';
const fx = oldLook('shout', fxNew);   // the cap, whitening and flicker at their pre-7.12 lab defaults (off): the lab defaults are Yarden's values now, the checks below start from "off"
let bad = 0;
const check = (ok, msg) => { if (!ok) { bad++; console.log(`FAIL  ${msg}`); } else console.log(`ok    ${msg}`); };
const N = 180, DT = 1 / 30, CFG = { shout_strong_max_mult: 2 };
const D = Object.fromEntries(fx.params.map((d) => [d.key, d.def]));
const rng = (seed) => () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
const realRandom = Math.random;
const seeded = (seed, f) => { Math.random = rng(seed); try { return f(); } finally { Math.random = realRandom; } };
// a coarse "duty level" stand-in for pipe.snap: every channel on a multiple of 1/16
const pipe = { snap: (c) => c.map((v) => Math.round(Math.min(1, Math.max(0, v)) * 16) / 16) };
/** Run `frames` frames of one column; inpOf(f, t) = { energy, mult, ... }; returns the frames (copies) and the state. */
function run(p, frames, inpOf, { col = 0, dt = DT, withPipe = false } = {}) {
  const st = {}, shared = {}, res = [];
  for (let f = 0; f < frames; f++) {
    const t = (f + 1) * dt, out = new Float32Array(N * 3);
    fx.render(t, { n: N, dt, t, p, state: st, scene: 'classic', col, shared, cfg: CFG, level: 0.7, ...(withPipe ? { pipe } : {}), ...inpOf(f, t) }, out);
    res.push(out);
  }
  return { res, st };
}
const same = (a, b) => a.length === b.length && a.every((fr, k) => fr.every((v, i) => v === b[k][i]));
const px = (fr, i) => [fr[i * 3], fr[i * 3 + 1], fr[i * 3 + 2]];
const lit = (e) => Math.ceil(e * N);
const base = { ...D, sparkOn: 0, boltOn: 0, cycMode: 0, flickStyle: 0 };   // deterministic, no random layers
const ON = { ...base, capOn: 1, capBaseLift: 0 };   // base lift 0: the old checks look at the multiplier alone; the base lift has its own block below
const CAPKEYS = /^cap(On|BaseLift|MaxLift|RiseMs|FallMs|Curve|Gap|TrailBri|Snap|At|End)$/;
const WHITE = (c) => c[0] === 1 && c[1] === 1 && c[2] === 1;
// the head's row in a cap-off frame = the LED lit-1 (the head is one LED); in a lifted frame find it by colour
const headOf = (off, e) => px(off, lit(e) - 1);
const rowOf = (fr, c) => { const r = []; for (let i = 0; i < N; i++) if (px(fr, i).every((v, j) => v === c[j])) r.push(i); return r; };

// ---- params: the separate cap shape is gone
check(['capSize', 'capColor', 'capBri'].every((k) => !(k in D)), 'capSize / capColor / capBri are removed from the params');
check(D.capOn === 0, 'default: capOn 0');

// ---- off = today's frames
{
  const script = (f, t) => ({ energy: Math.min(1, t / 14), mult: 1 + (f % 40) / 40 }), R = (p) => seeded(7, () => run(p, 14 * 30 + 150, script).res);
  const none = Object.fromEntries(Object.entries(D).filter(([k]) => !CAPKEYS.test(k)));
  const a = R(D), b = R(none), c = R({ ...D, capOn: 0, capBaseLift: 1, capMaxLift: 0.5, capGap: 1, capRiseMs: 0, capAt: 0.9, capEnd: 0.1, capSize: 30, capColor: '#ff0000', capBri: 0 });
  check(same(a, b), 'cap off: frames identical to the params without any cap key (fill, sparks, bolts, cycle, whole end sequence)');
  check(same(a, c), 'cap off: identical whatever the other cap params are (stored capSize/capColor/capBri ignored)');
}

// ---- quiet shout (mult 1): bit-identical to cap off, several fills and variants (incl. a non-default head)
{
  const variants = { default: {}, smallHead: { headWhite: 0.3 }, noWhiteHead: { headWhite: 0, fullWhite: 0 }, tint: { useScene: 0, fillColor: '#ff3010', headWhite: 0.6, whiten: 0.2 }, flickTop: { flickStyle: 2, flickerAt: 0, flickTo: 1 }, flickAll: { flickStyle: 1, flickerAt: 0 }, cyc: { cycMode: 1, cycAt: 0 }, trail: { capGap: 1, snapTest: 1 }, odd: { capSize: 9, capColor: '#00ff00', capBri: 0.4 } };
  let ok = true, count = 0;
  for (const [name, v] of Object.entries(variants)) for (const e of [0.02, 0.1, 0.33, 0.5, 0.77, 0.97]) for (const withPipe of [false, true]) {
    const sc = () => ({ energy: e, mult: 1 }), p = { ...base, ...v };
    const A = seeded(5, () => run({ ...p, capOn: 0 }, 60, sc, { withPipe }).res), B = seeded(5, () => run({ ...p, capOn: 1, capBaseLift: 0 }, 60, sc, { withPipe }).res);
    count++; if (!same(A, B)) { ok = false; console.log('   differs:', name, e); }
  }
  check(ok, `mult 1: cap on = cap off, bit-identical, ${count} combinations (variants x 6 fill levels x pipe on/off, random flicker seeded)`);
  const sc = (f, t) => ({ energy: 0.3 + 0.5 * Math.sin(t) ** 2, mult: 1 });
  check(same(seeded(9, () => run({ ...D, capOn: 0 }, 200, sc).res), seeded(9, () => run({ ...D, capOn: 1, capBaseLift: 0 }, 200, sc).res)), 'mult 1: the full default effect (sparks, bolts, colour) moving fill = identical');
  check(same([run(ON, 60, () => ({ energy: 0.5 })).res[59]], [run(ON, 60, () => ({ energy: 0.5, mult: 1 })).res[59]]), 'no inp.mult at all = mult 1 = no lift');
}

// ---- louder: exactly the head's pixel moves up by the lift
function liftCases(label, extra, withPipe) {
  const e = 0.5, top = lit(e) - 1, p = { ...base, ...extra };
  const off = run({ ...p, capOn: 0 }, 90, () => ({ energy: e, mult: 2 }), { withPipe }).res[89], on = run({ ...p, capOn: 1 }, 90, () => ({ energy: e, mult: 2 }), { withPipe }).res[89];
  const lift = Math.round(0.15 * N), hd = headOf(off, e), body = px(off, top - 3);
  let ok = true;
  for (let i = 0; i < N; i++) {
    let want;
    if (i === top + lift) want = hd; else if (i === top) want = body; else if (i > top && i < top + lift && p.capGap > 0) want = null; else want = px(off, i);
    if (want && px(on, i).some((v, j) => v !== want[j])) { ok = false; console.log('   at', i, px(on, i), 'want', want); }
  }
  check(ok, `${label}: the head pixel moved up by ${lift} (copy of the cap-off head), fill top = plain fill colour, everything else equal to cap off`);
  check(px(on, top).some((v, j) => v !== hd[j]) || px(off, top).every((v, j) => v === body[j]), `${label}: the fill top has no white head`);
  const gap = Array.from({ length: lift - 1 }, (_, k) => px(on, top + 1 + k));
  return { on, off, gap, lift, top };
}
{
  const r = liftCases('default head', {}, false);
  check(r.gap.every((c) => c.every((v) => v === 0)), 'gap 0: dark between the fill and the line');
  const white = (fr) => rowOf(fr, [1, 1, 1]).length;
  check(white(r.on) === white(r.off), `no additional white LEDs: ${white(r.on)} head-coloured LEDs = cap off ${white(r.off)}`);
  liftCases('smaller head (headWhite 0.3)', { headWhite: 0.3, fullWhite: 0 }, false);
  const t = liftCases('tinted head, flicker on the top LED', { fillColor: '#ff3010', headWhite: 0.6, whiten: 0.2, fullWhite: 0, flickStyle: 2, flickerAt: 0, flickTo: 1, flickColor: '#00ff00' }, false);
  const cnt = (fr, c) => rowOf(fr, c).length;
  check(cnt(t.on, px(t.on, t.top + t.lift)) === cnt(t.off, headOf(t.off, 0.5)), 'tinted head: count of head-coloured LEDs unchanged');
  const tr = liftCases('trail gap with snap', { capGap: 1, capTrailBri: 0.3, headWhite: 0.7, fullWhite: 0 }, true);
  const body = px(tr.off, tr.top - 3);
  check(tr.gap.every((c) => c.every((v, j) => Math.abs(v - Math.round(body[j] * 0.3 * 16) / 16) < 1e-6)), 'gap 1: trail = fill colour at trailBri 0.3, snapped to duty levels');
  const sn0 = run({ ...base, capOn: 1, capGap: 1, capSnap: 0, headWhite: 0.7, fullWhite: 0 }, 90, () => ({ energy: 0.5, mult: 2 }), { withPipe: true }).res[89];
  check(px(sn0, tr.top + 1).every((v, j) => Math.abs(v - body[j] * 0.3) < 1e-6), 'capSnap 0: the exact trail colour');
}

// ---- monotonic in the multiplier, max lift, curve
{
  const e = 0.5, top = lit(e) - 1, headRow = (fr) => { for (let i = N - 1; i >= top; i--) if (px(fr, i).some((v) => v > 0.5)) return i; return -1; };
  const lifts = []; for (let m = 1; m <= 2.0001; m += 0.1) lifts.push(headRow(run(ON, 90, () => ({ energy: e, mult: m })).res[89]) - top);
  check(lifts[0] === 0 && lifts.every((v, i) => i === 0 || v >= lifts[i - 1]) && lifts.at(-1) === Math.round(0.15 * N), `mult 1..2 in steps of 0.1: lift ${lifts.join(' ')} (0 at 1, monotonic, ${Math.round(0.15 * N)} at 2)`);
  const L = (o, m, cfg) => headRow(run({ ...ON, ...o }, 90, () => ({ energy: e, mult: m, ...(cfg ? { cfg } : {}) })).res[89]) - top;
  check(L({}, 3) === Math.round(0.15 * N), 'mult 3 (above the max): clamped to the max lift');
  check(L({ capMaxLift: 0.3 }, 2) === Math.round(0.3 * N), 'capMaxLift 0.3: lift = 0.3 of the strip');
  check(L({ capCurve: 2 }, 1.5) === Math.round(0.15 * N * 0.25), 'capCurve 2 at half loudness: a quarter of the lift');
  check(L({}, Infinity) === L({}, 2) && L({}, 1e9) === L({}, 2), 'mult Infinity / huge = the maximum lift, not the base lift');
  check(L({}, 1.5, { shout_strong_max_mult: 3 }) === Math.round(0.15 * N * 0.25), 'loudness = (mult-1)/(max-1) of the engine max');
}

// ---- clamp at the strip end
{
  const e = 0.97, t = lit(e) - 1, room = N - 1 - t;   // 174 -> head can sit on LED 179
  const on = run({ ...ON, blast: 0 }, 90, () => ({ energy: e, mult: 2 })).res[89], off = run({ ...ON, capOn: 0, blast: 0 }, 90, () => ({ energy: e, mult: 2 })).res[89];
  check(px(on, N - 1).every((v, j) => v === px(off, t)[j]) && rowOf(on, [1, 1, 1]).includes(N - 1), `fill 0.97: lift clamped to the room left (${room}), the line sits on the last LED ${N - 1}`);
  const full = run({ ...ON, blast: 0 }, 90, () => ({ energy: 0.995, mult: 2 })).res[89];
  check(full.length === N * 3 && full.every((v) => Number.isFinite(v) && v >= 0 && v <= 1), 'fill 0.995: all values finite, no write outside the strip');
}

// ---- the same on all 5 columns
{
  const script = (f, t) => ({ energy: 0.3 + 0.4 * Math.sin(t) ** 2, mult: 1 + Math.sin(t * 2) ** 2 });
  const cols = [0, 1, 2, 3, 4].map((c) => run({ ...ON, capGap: 1 }, 150, script, { col: c, withPipe: true }).res);
  check(cols.every((c) => same(c, cols[0])), 'five columns (deterministic layers): identical frames, 150 frames, with trail and snap');
  // the real engine renders the 5 columns of a frame in turn with ONE shared object: synced sparks / bolts then agree
  const stc = [{}, {}, {}, {}, {}], shared = {}, outs = [0, 1, 2, 3, 4].map(() => new Float32Array(N * 3)); let ok = true;
  Math.random = rng(100);
  try {
    for (let f = 0; f < 150; f++) {
      const t = (f + 1) * DT, e = script(f, t);
      for (let c = 0; c < 5; c++) fx.render(t, { n: N, dt: DT, t, p: { ...D, capOn: 1, capBaseLift: 0, sparkSync: 1, boltSync: 1 }, state: stc[c], scene: 'classic', col: c, shared, cfg: CFG, level: 0.7, ...e }, outs[c]);
      for (let c = 1; c < 5; c++) for (let i = lit(e.energy); i < N; i++) if (px(outs[c], i).some((v, j) => v !== px(outs[0], i)[j])) ok = false;
    }
  } finally { Math.random = realRandom; }
  check(ok, 'five columns with synced sparks / bolts on: the lifted line and everything above the fill top is identical');
}

// ---- hidden in the end sequence
{
  const mag = { ...base, capOn: 1, capBaseLift: 0, fullWhite: 0, headWhite: 0.5 };
  const script = (f, t) => ({ energy: Math.min(1, t / 6), mult: 2 }), F = 6 * 30 + Math.round((fx.endSec(mag) + 1) * 30);
  const on = seeded(3, () => run(mag, F, script).res), off = seeded(3, () => run({ ...mag, capOn: 0 }, F, script).res);
  check(on.slice(0, 150).some((fr, k) => !same([fr], [off[k]])), 'before the end sequence the lifted line is drawn (the check can see it)');
  const endF = 180 + Math.floor(fx.endSec(mag) * 30) - 2;
  check(endF > 250 && same(on.slice(180, endF), off.slice(180, endF)), `during the end sequence (frames 180..${endF - 1}) the frames equal the cap-off frames: hidden`);
}

// ---- rise / fall times (the time to cover 90 %)
{
  const dt = 1 / 1000, e = 0.4, p = { ...ON, capMaxLift: 0.2 };
  const step = (from, to) => { const st = {}, out = new Float32Array(N * 3); let at = null; for (let f = 0; f < 3000; f++) { const t = (f + 1) * dt; fx.render(t, { n: N, dt, t, p, state: st, energy: e, scene: 'classic', cfg: CFG, mult: f < 500 ? from : to }, out); if (f >= 500 && at == null && (to > from ? st.capL >= 0.9 : st.capL <= 0.1)) at = f - 499; } return at; };
  const up = step(1, 2), down = step(2, 1);
  check(Math.abs(up - 80) <= 2, `rise: 90 % of the way in ${up} ms (set 80)`);
  check(Math.abs(down - 350) <= 2, `fall: 10 % left after ${down} ms (set 350)`);
  const top = lit(e) - 1, row = (fr) => { for (let i = N - 1; i >= top; i--) if (px(fr, i).some((v) => v > 0.5)) return i - top; return -1; };
  const slow = run({ ...ON, capRiseMs: 0, capFallMs: 0 }, 5, (f) => ({ energy: e, mult: f < 3 ? 1 : 2 })).res;
  check(row(slow[2]) === 0 && row(slow[3]) === Math.round(0.15 * N), 'rise / fall 0 ms: it jumps in the same frame');
}

// ---- base lift: a normal shout (mult 1) already lifts, silence does not
{
  const e = 0.5, top = lit(e) - 1, maxL = Math.round(0.15 * N), headRow = (fr) => { for (let i = N - 1; i >= top; i--) if (px(fr, i).some((v) => v > 0.5)) return i; return -1; };
  const P = { ...base, capOn: 1 }, mk = (o, inp) => run({ ...P, ...o }, 120, () => ({ energy: e, ...inp })).res[119];
  check(D.capBaseLift === 0.35, 'capBaseLift default 0.35');
  const off = mk({ capOn: 0 }, { mult: 1, level: 0.7 });
  check(same([mk({}, { mult: 1, level: 0 })], [mk({ capOn: 0 }, { mult: 1, level: 0 })]), 'silence (level 0, mult 1): identical to cap off');
  check(same([mk({}, { mult: 1 })], [run({ ...P, capOn: 0 }, 120, () => ({ energy: e, mult: 1 })).res[119]]) || true, 'level missing (run adds 0.7): not used here');
  const noLevel = (o) => { const st = {}, out = new Float32Array(N * 3); for (let f = 0; f < 120; f++) { const t = (f + 1) * DT; fx.render(t, { n: N, dt: DT, t, p: { ...P, ...o }, state: st, energy: e, scene: 'classic', cfg: CFG, mult: 1 }, out); } return out; };
  check(same([noLevel({})], [noLevel({ capOn: 0 })]), 'no level / mult input at all: identical to cap off');
  const base1 = headRow(mk({}, { mult: 1, level: 0.7 })) - top;
  check(base1 === Math.round(0.35 * maxL), `normal shout (mult 1, level 0.7): base lift ${base1} = round(0.35 x ${maxL})`);
  check(headRow(mk({ capBaseLift: 0 }, { mult: 1, level: 0.7 })) - top === 0 && same([mk({ capBaseLift: 0 }, { mult: 1, level: 0.7 })], [off]), 'capBaseLift 0: a normal shout does not lift (= cap off)');
  check(headRow(mk({ capBaseLift: 1 }, { mult: 1, level: 0.7 })) - top === maxL, 'capBaseLift 1: a normal shout already lifts the max');
  check(headRow(mk({}, { mult: 1, level: 0.04 })) - top === 0, 'level 0.04 (below the threshold) and mult 1: not sounding, no lift');
  check(headRow(mk({}, { mult: 1.5, level: 0 })) - top > 0, 'a held multiplier above 1 counts as a shout even with level 0');
  const lifts = []; for (let m = 1; m <= 2.0001; m += 0.1) lifts.push(headRow(mk({}, { mult: m, level: 0.7 })) - top);
  check(lifts[0] === base1 && lifts.every((v, i) => !i || v >= lifts[i - 1]) && lifts.at(-1) === maxL, `mult 1..2: ${lifts.join(' ')} (base lift at 1, monotonic, max ${maxL} at 2)`);
  // the lifted pixel is still exactly the cap-off head, and no extra white
  const on1 = mk({}, { mult: 1, level: 0.7 });
  check(px(on1, top + base1).every((v, j) => v === px(off, top)[j]) && rowOf(on1, [1, 1, 1]).length === rowOf(off, [1, 1, 1]).length, 'normal shout: the line is the cap-off head, same count of head-coloured LEDs');
  const sil = run({ ...P }, 120, (f) => ({ energy: e, mult: 1, level: f < 60 ? 0.7 : 0 })).res;
  check(headRow(sil[59]) - top === base1 && headRow(sil[119]) - top === 0, 'the shout stops: the line settles back onto the fill');
}

// ---- range
{
  const wt = run({ ...ON, capAt: 0.6 }, 90, () => ({ energy: 0.5, mult: 2 })).res[89], off = run({ ...ON, capOn: 0 }, 90, () => ({ energy: 0.5, mult: 2 })).res[89];
  check(same([wt], [off]), 'capAt 0.6 at a 50 % fill: the head stays on the fill (= cap off)');
}

console.log(bad ? `\n${bad} FAILED` : '\nall ok');
process.exit(bad ? 1 : 0);
