// Check of the SHOUT white cap ("a hat flying in the wind", effects/shout.js, group "כובע לבן (עוצמת הצעקה)"):
// off = the frames of today; on = lift 0 at the quiet shout, monotonic in the multiplier, the max lift at the loudest, clamped at the strip end,
// the same on all 5 columns, hidden in the end sequence, rise / fall times as set, trail / snap / range.    node simulator/web/lab/test/shout_cap_check.mjs
import * as fx from '../effects/shout.js';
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
    fx.render(t, { n: N, dt, t, p, state: st, scene: 'classic', col, shared, cfg: CFG, ...(withPipe ? { pipe } : {}), ...inpOf(f, t) }, out);
    res.push(out);
  }
  return { res, st };
}
const same = (a, b) => a.length === b.length && a.every((fr, k) => fr.every((v, i) => v === b[k][i]));
const px = (fr, i) => [fr[i * 3], fr[i * 3 + 1], fr[i * 3 + 2]];
const lit = (e) => Math.ceil(e * N);
// the cap's lift = how far its lowest (white: blue channel up, the fill is yellow) LED sits above the fill top LED (lit-1); -1 = no cap
const liftOf = (fr, e) => { const top = lit(e) - 1; for (let i = top; i < N; i++) if (fr[i * 3 + 2] > 0.5) return i - top; return -1; };
const base = { ...D, sparkOn: 0, boltOn: 0, cycMode: 0, flickStyle: 0, };   // deterministic, no random layers
const ON = { ...base, capOn: 1 };

// ---- off = today's frames
{
  const script = (f, t) => ({ energy: Math.min(1, t / 14), mult: 1 + (f % 40) / 40 }), R = (p) => seeded(7, () => run(p, 14 * 30 + 150, script).res);
  const none = Object.fromEntries(Object.entries(D).filter(([k]) => !/^cap(On|MaxLift|Size|Color|Bri|RiseMs|FallMs|Curve|Gap|TrailBri|Snap|At|End)$/.test(k)));
  const a = R(D), b = R(none), c = R({ ...D, capOn: 0, capMaxLift: 0.5, capSize: 30, capColor: '#ff0000', capGap: 1, capRiseMs: 0, capAt: 0.9, capEnd: 0.1 });
  check(D.capOn === 0, 'default: capOn 0');
  check(same(a, b), 'cap off: frames identical to the params without any cap key (fill, sparks, bolts, cycle, whole end sequence)');
  check(same(a, c), 'cap off: identical whatever the other cap params are');
}

// ---- lift 0 at the quiet shout: the cap sits on the fill top (its bottom LED is the old white head)
{
  const e = 0.5, steady = (f, t) => ({ energy: e, mult: 1 });
  const off = run({ ...base, capOn: 0 }, 60, steady).res[59], on = run(ON, 60, steady).res[59], top = lit(e) - 1;
  check(liftOf(on, e) === 0 && px(on, top).every((v) => v === 1), 'mult 1: the cap rests on the fill top (LED lit-1 white, the gap is 0)');
  let ok = true; for (let i = 0; i < N; i++) { const inCap = i >= top && i < top + 3; const want = inCap ? [1, 1, 1] : px(off, i); if (px(on, i).some((v, j) => v !== want[j])) ok = false; }
  check(ok, 'mult 1: = today\'s frame with the white head extended to the cap size (3 LEDs), nothing else changed');
  check(px(on, top + 3).every((v) => v === 0), 'mult 1: nothing above the cap');
  const nom = run(ON, 60, () => ({ energy: e })).res[59];
  check(same([nom], [on]), 'no inp.mult at all = mult 1 = no lift');
}

// ---- monotonic in the multiplier, max lift at the loudest, no more above it
{
  const e = 0.5, lifts = [];
  for (let m = 1; m <= 2.0001; m += 0.1) lifts.push(liftOf(run(ON, 90, () => ({ energy: e, mult: m })).res[89], e));
  const mono = lifts.every((v, i) => i === 0 || v >= lifts[i - 1]);
  check(lifts[0] === 0 && mono && lifts[lifts.length - 1] === Math.round(0.15 * N), `mult 1..2 in steps of 0.1: lift ${lifts.join(' ')} (0 at 1, monotonic, ${Math.round(0.15 * N)} = 0.15 of the strip at 2)`);
  const over = liftOf(run(ON, 90, () => ({ energy: e, mult: 3 })).res[89], e);
  check(over === Math.round(0.15 * N), `mult 3 (above shout_strong_max_mult): clamped to the max lift (${over})`);
  const cfg5 = run({ ...ON, capMaxLift: 0.3 }, 90, () => ({ energy: e, mult: 2 })).res[89];
  check(liftOf(cfg5, e) === Math.round(0.3 * N), 'capMaxLift 0.3: lift = 0.3 of the strip');
  const curve2 = liftOf(run({ ...ON, capCurve: 2 }, 90, () => ({ energy: e, mult: 1.5 })).res[89], e);
  check(curve2 === Math.round(0.15 * N * 0.25), `capCurve 2 at half loudness: a quarter of the lift (${curve2})`);
  const m1 = run(ON, 90, () => ({ energy: e, mult: 1.5, cfg: { shout_strong_max_mult: 3 } })).res[89];
  check(liftOf(m1, e) === Math.round(0.15 * N * 0.25), 'the loudness is (mult-1)/(max-1) of the engine max (max 3: mult 1.5 = a quarter)');
}

// ---- clamp at the strip end
{
  const e = 0.97, t = lit(e) - 1, room = N - 3 - t;   // 174 -> room 3
  const fr = run({ ...ON, blast: 0 }, 90, () => ({ energy: e, mult: 2 })).res[89];
  check(liftOf(fr, e) === room && px(fr, N - 1).every((v) => v === 1), `fill 0.97: the lift is clamped to the room left (${room}), the cap top is LED ${N - 1}`);
  const top = run({ ...ON, blast: 0 }, 90, () => ({ energy: 0.995, mult: 2 })).res[89];
  check(top.every((v) => Number.isFinite(v) && v >= 0 && v <= 1) && top.length === N * 3, 'fill 0.995: no write outside the strip, all values finite');
}

// ---- the same on all 5 columns
{
  const script = (f, t) => ({ energy: 0.3 + 0.4 * Math.sin(t) ** 2, mult: 1 + Math.sin(t * 2) ** 2 });
  const cols = [0, 1, 2, 3, 4].map((c) => run({ ...ON, capGap: 1 }, 150, script, { col: c, withPipe: true }).res);
  check(cols.every((c) => same(c, cols[0])), 'five columns (deterministic layers): identical frames, 150 frames, with the trail and the snap');
  // with the random layers on, the cap region (above the fill) is still the same
  const rnd = [0, 1, 2, 3, 4].map((c) => seeded(100 + c, () => run({ ...D, capOn: 1 }, 150, script, { col: c }).res));
  let ok = true; for (let f = 0; f < 150; f++) { const top = lit(script(f, (f + 1) * DT).energy); for (let c = 1; c < 5; c++) for (let i = top; i < N; i++) if (px(rnd[c][f], i).some((v, j) => v !== px(rnd[0][f], i)[j])) ok = false; }
  check(ok, 'five columns with sparks / bolts on (different random draws): the cap and everything above the fill top is identical');
}

// ---- hidden in the end sequence
{
  const mag = { ...base, capOn: 1, capColor: '#ff00ff', fullWhite: 0, headWhite: 0.5 };
  const script = (f, t) => ({ energy: Math.min(1, t / 6), mult: 2 }), F = 6 * 30 + Math.round((fx.endSec(mag) + 1) * 30);
  const on = seeded(3, () => run(mag, F, script).res), off = seeded(3, () => run({ ...mag, capOn: 0 }, F, script).res);
  const seen = on.slice(0, 150).some((fr) => Array.from({ length: N }, (_, i) => px(fr, i)).some((c) => c[1] === 0 && c[0] > 0.5 && c[2] > 0.5));
  check(seen, 'before the end sequence the magenta cap is drawn (the check can see it)');
  const endF = 180 + Math.floor(fx.endSec(mag) * 30) - 2;   // the bar then stays full and the lab resets it: the cap may come back after the sequence
  check(endF > 250 && same(on.slice(180, endF), off.slice(180, endF)), `during the end sequence (frames 180..${endF - 1}) the frames equal the cap-off frames: the cap is hidden`);
}

// ---- rise / fall times as set (the time to cover 90 %)
{
  const dt = 1 / 1000, e = 0.4, p = { ...ON, capMaxLift: 0.2 };   // 36 LEDs of lift: fine enough to read the time off
  const step = (from, to, ms) => { const st = {}, out = new Float32Array(N * 3); let at = null; for (let f = 0; f < 3000; f++) { const t = (f + 1) * dt; fx.render(t, { n: N, dt, t, p, state: st, energy: e, scene: 'classic', cfg: CFG, mult: f < 500 ? from : to }, out); if (f >= 500 && at == null && (to > from ? st.capL >= 0.9 : st.capL <= 0.1)) at = f - 499; } return at; };
  const up = step(1, 2), down = step(2, 1);
  check(Math.abs(up - 80) <= 2, `rise: 90 % of the way in ${up} ms (set 80)`);
  check(Math.abs(down - 350) <= 2, `fall: 10 % left after ${down} ms (set 350)`);
  const slow = run({ ...ON, capRiseMs: 0, capFallMs: 0 }, 5, (f) => ({ energy: e, mult: f < 3 ? 1 : 2 })).res;
  check(liftOf(slow[2], e) === 0 && liftOf(slow[3], e) === Math.round(0.15 * N), 'rise / fall 0 ms: it jumps in the same frame');
}

// ---- gap: dark or a dim trail; snap; range
{
  const e = 0.5, top = lit(e) - 1, mk = (o) => run({ ...ON, ...o }, 120, () => ({ energy: e, mult: 2 }), { withPipe: true }).res[119];
  const dark = mk({}), trail = mk({ capGap: 1, capTrailBri: 0.3 }), lift = Math.round(0.15 * N);
  check([1, 2, lift - 1].every((d) => px(dark, top + d).every((v) => v === 0)), 'gap 0: dark between the fill and the cap');
  const body = px(dark, top - 5);
  check([1, lift - 1].every((d) => px(trail, top + d).every((v, j) => Math.abs(v - Math.round(body[j] * 0.3 * 16) / 16) < 1e-6)), 'gap 1: the gap shows the fill colour at trailBri 0.3 (snapped)');
  const raw = mk({ capSnap: 0, capColor: '#7b3fa0', capBri: 0.6 }), snapped = mk({ capSnap: 1, capColor: '#7b3fa0', capBri: 0.6 });
  const c0 = px(raw, top + lift), c1 = px(snapped, top + lift);
  check(c1.every((v) => Math.abs(v * 16 - Math.round(v * 16)) < 1e-6) && c0.some((v) => Math.abs(v * 16 - Math.round(v * 16)) > 1e-3), 'capSnap: the cap colour is moved to whole duty levels (off = the exact colour)');
  check(Array.from({ length: 3 }, (_, k) => px(snapped, top + lift + k)).every((c) => c.every((v, j) => v === c1[j])) && px(snapped, top + lift + 3).every((v) => v === 0), 'the cap is a solid shape: 3 whole LEDs of one colour, then dark');
  const dim = mk({ capBri: 0.5, capSnap: 0 }); check(Math.abs(px(dim, top + lift)[0] - 0.5) < 1e-6, 'capBri 0.5 halves the cap');
  const wt = run({ ...ON, capAt: 0.6 }, 90, () => ({ energy: 0.5, mult: 2 })).res[89];
  check(px(wt, top).every((v) => v === 1) && px(wt, top + 1).every((v) => v === 0), 'capAt 0.6: the head is the normal white head at 50 %');
}

console.log(bad ? `\n${bad} FAILED` : '\nall ok');
process.exit(bad ? 1 : 0);
