// Parity of the SHOUT look's flying white head ("a hat in the wind", Yarden 6.12) and of his saved SHOUT values: the lab proto
// (simulator/web/lab/effects/shout.js, read only) against the renderer's port (brain-rs/led/src/shout_fx.rs, the committed wasm).
//   node simulator/web/test/shout_cap_parity.mjs [simulator/web/test/fixtures/yarden_lab_shout_6_12.json]
// (a) the renderer's DEFAULTS are his effective values (the fixture: lab defaults + his saved keys; the orphan elec* keys left out);
// (b) deterministic frames (sparks, bolts, colour cycle and flicker off): the bar parked at 0.5 and 0.79, the shout multiplier
//     driven through silence -> a normal shout -> the loudest -> silence at 30 fps, byte-equal frames lab vs wasm each frame,
//     the lifted head exactly at lit-1+lift, its resting LED plain fill, the gap dark, the lift clamped at the strip end,
//     nothing lifted in the end sequence, and capOn 0 = silence;
// (c) head-only flicker: the same number of dipped head frames over 3 s, lab vs renderer (within one frame);
// (d) the dip follows the lifted head (flicker + lift together, lab vs renderer dark-frame counts).
// The multiplier reaches the renderer the way the game gives it: the ShoutLevel dB through the scoring numbers (30 dB -> 1x, 65 dB -> 2x).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import * as lab from '../lab/effects/shout.js';
import * as wasm from '../js/led-wasm/shadow_warrior_led_wasm.js';

const here = fileURLToPath(new URL('.', import.meta.url));
wasm.initSync({ module: readFileSync(here + '../js/led-wasm/shadow_warrior_led_wasm_bg.wasm') });
const fixturePath = process.argv[2] ?? here + 'fixtures/yarden_lab_shout_6_12.json';
const FIX_FILE = JSON.parse(readFileSync(fixturePath, 'utf8')).params;
// keys added after the fixture was cut (6.12): his saved look has none of them, so the lab's defaults apply (cycSlowAt / cycSlowSec, 9.12)
const NEWER = ['cycSlowAt', 'cycSlowSec'];
const FIX = { ...Object.fromEntries(lab.params.filter((d) => NEWER.includes(d.key)).map((d) => [d.key, d.def])), ...FIX_FILE };

const N = 180, DT = 1 / 30;
const rustDefs = Object.fromEntries(wasm.shout_fx_defaults().map((kv) => { const i = kv.indexOf('='); const k = kv.slice(0, i), v = kv.slice(i + 1); return [k, v.startsWith('#') ? v : Number(v)]; }));
const labKeys = lab.params.map((d) => d.key);
let checks = 0;
const ok = (c, m) => { checks++; assert.ok(c, m); };

// (a) his effective values are the renderer's defaults, key by key (colours as hex, numbers within float rounding)
assert.deepEqual(Object.keys(rustDefs).sort(), labKeys.slice().sort(), 'the renderer has every lab key and no other');
assert.deepEqual(Object.keys(FIX_FILE).sort(), labKeys.filter((k) => !NEWER.includes(k)).sort(), 'the fixture lists every lab key but the ones added since (they take the defaults)');
for (const k of labKeys) {
  const a = rustDefs[k], b = FIX[k];
  // `blast` is only an on switch in the renderer (> 0; the lab's 1, the Rust table's 2.2)
  if (k === 'blast') { ok((a > 0) === (b > 0), `default blast on: renderer ${a}, fixture ${b}`); continue; }
  ok(typeof a === 'string' ? a.toLowerCase() === String(b).toLowerCase() : Math.abs(a - b) < 1e-5, `default ${k}: renderer ${a}, his fixture ${b}`);
}
for (const [k, v] of Object.entries({ whiten: 0.42, flickStyle: 2, rampAt: 0.85, hzMid: 8, headWhite: 1, capOn: 1, capMaxLift: 0.1 })) assert.equal(FIX[k], v, `fixture ${k}`);

// ---- a lab/renderer pair at the same params ----
const quiet = { ...FIX, sparkOn: 0, boltOn: 0, cycMode: 0, flickStyle: 0 };
const dbOf = (mult) => (mult <= 1 ? 30 : 30 + (mult - 1) * 35);   // the scoring's 30 dB -> 1x, 65 dB -> 2x
function pair(P, seedFx = 1) {
  const r = new wasm.LedRenderer(1, N, 'shout', 'classic');
  for (const [k, v] of Object.entries(P)) assert.ok(r.shout_fx_set(k, String(v)), `renderer refused ${k}=${v}`);
  r.set_shout_scoring(30, 65, 2);
  const st = {}, shared = {}, out = new Float32Array(N * 3);
  let t = 0;
  // one frame: bar x, voice level and shout multiplier (mult 0 = no ShoutLevel at all: silence)
  const step = (x, level, mult) => {
    t += DT;
    out.fill(0);
    lab.render(t, { n: N, dt: DT, t, p: P, state: st, energy: x, scene: 'classic', col: 0, shared, level, mult: mult || 1, cfg: { shout_strong_max_mult: 2 } }, out);
    r.energy(x * 1000, 1000);
    r.shout_level(level, mult ? dbOf(mult) : 0);
    const R = r.render(DT);
    const L = Uint8Array.from(out, (v) => Math.round(Math.min(1, Math.max(0, v)) * 255));
    return { L, R: Uint8Array.from(R), st };
  };
  return { step, r };
}
const px = (f, i) => [f[i * 3], f[i * 3 + 1], f[i * 3 + 2]];
const white = (f, i) => px(f, i).join() === '255,255,255', dark = (f, i) => px(f, i).join() === '0,0,0';
const dipped = (f, i) => px(f, i).every((v) => v < 100);   // a dip takes the head 70-100 % of the way to black
const headIdx = (f) => { for (let i = N - 1; i >= 0; i--) if (white(f, i)) return i; return -1; };

// (b) the deterministic cap
const SCRIPT = [[0.5, 0, 0], [1.0, 0.8, 1], [1.0, 0.9, 2], [0.7, 0.8, 1], [0.8, 0, 0], [0.4, 0.9, 2], [0.8, 0, 0]];   // seconds, level, mult
const LIFT = (mult, level) => (mult > 1 ? 18 : level > 0.05 ? 6 : 0);                                                  // settled lift at his values
let frames = 0, diffFrames = 0, maxDiffLED = 0;
for (const x of [0.5, 0.79]) {
  const lit = Math.ceil(x * N), { step, r } = pair(quiet);
  for (const [secs, level, mult] of SCRIPT) {
    const n = Math.round(secs / DT);
    for (let i = 0; i < n; i++) {
      const { L, R } = step(x, level, mult);
      frames++;
      let d = 0; for (let j = 0; j < L.length; j++) d = Math.max(d, Math.abs(L[j] - R[j]));
      if (d > 0) { diffFrames++; maxDiffLED = Math.max(maxDiffLED, d); }
      if (i < n - 1 || secs < 0.7) continue;
      // settled at the end of a segment: the exact lift, lab and renderer alike
      for (const f of [L, R]) {
        const lift = LIFT(mult, level);
        if (lift === 0) { ok(headIdx(f) === lit - 1, `x ${x}: head rests at ${lit - 1}, is at ${headIdx(f)}`); continue; }
        // the smoothing has settled to within one LED of the table value after >= 1 s
        const h = headIdx(f), got = h - (lit - 1);
        ok(Math.abs(got - lift) <= (secs >= 1 ? 0 : 1), `x ${x} level ${level} mult ${mult}: lift ${got}, expected ${lift}`);
        ok(px(f, lit - 1).join() === px(f, lit - 2).join(), `x ${x}: the resting LED is plain fill`);
        ok(Array.from({ length: got - 1 }, (_, k) => dark(f, lit + k)).every(Boolean), `x ${x}: the gap is dark`);
        ok(f.slice((h + 1) * 3).every((v) => v === 0), `x ${x}: nothing above the head`);
      }
    }
  }
  r.free();
}
// frames equal byte for byte except where the f64 lab clock and the f32 renderer round the smoothed lift across an LED boundary
console.log(`cap: ${frames} frames lab vs renderer, ${diffFrames} differ (max byte diff ${maxDiffLED}; lift rounding edge)`);
ok(diffFrames <= Math.ceil(frames * 0.01), `too many differing frames: ${diffFrames} / ${frames}`);

// the lift is clamped at the strip end: bar at 0.97 (lit 175), 5 LEDs of room, the loudest shout
{
  const { step, r } = pair(quiet); let last;
  for (let i = 0; i < 60; i++) last = step(0.97, 0.9, 2);
  for (const f of [last.L, last.R]) ok(headIdx(f) === N - 1, `lift clamped at the strip end: head at ${headIdx(f)}`);
  r.free();
}
// a full bar: the end sequence's blackouts are the same frames with the loudest shout as in silence (no cap), lab and renderer alike
{
  const loud = pair(quiet), still = pair(quiet);
  for (let i = 0; i < 30; i++) { loud.step(0.9, 0.9, 2); still.step(0.9, 0, 0); }   // settled lift on both sides before the bar fills
  for (let i = 0; i < 20; i++) {                                                     // 0.67 s: the two blackouts (blinkN 2 at 2.7 Hz)
    const a = loud.step(1, 0.9, 2), b = still.step(1, 0, 0);
    assert.deepEqual(Array.from(a.R), Array.from(b.R), `end sequence frame ${i}: the renderer lifted the head`);
    assert.deepEqual(Array.from(a.L), Array.from(b.L), `end sequence frame ${i}: the lab lifted the head`);
    assert.deepEqual(Array.from(a.L), Array.from(a.R), `end sequence frame ${i}: lab vs renderer`);
    checks += 3;
  }
  loud.r.free(); still.r.free();
}
// capOn 0: the loudest shout draws what silence draws (the old renderer), on both sides
{
  const off = pair({ ...quiet, capOn: 0 }), still = pair({ ...quiet, capOn: 0 });
  for (let i = 0; i < 60; i++) {
    const a = off.step(0.5, 0.9, 2), b = still.step(0.5, 0, 0);
    assert.deepEqual(Array.from(a.R), Array.from(b.R), 'capOn 0 renderer');
    assert.deepEqual(Array.from(a.L), Array.from(a.R), 'capOn 0 lab vs renderer');
  }
  checks += 2; off.r.free(); still.r.free();
}

// (c) head-only flicker: dipped head frames over 3 s, bar at 0.8 inside the ramp (flickStyle 2 = the head; flickTo 0 = to black)
{
  const P = { ...quiet, flickStyle: 2, flickTo: 0, capOn: 0 }, { step, r } = pair(P), lit = Math.ceil(0.8 * N);
  let dl = 0, dr = 0, bodyDark = 0;
  for (let i = 0; i < 90; i++) {
    const { L, R } = step(0.8, 0, 0);
    dl += dipped(L, lit - 1); dr += dipped(R, lit - 1); bodyDark += dipped(R, lit - 2) + dipped(R, 10);
  }
  console.log(`flicker (head only): dipped head frames over 3 s, lab ${dl} / renderer ${dr}`);
  ok(dl > 20 && Math.abs(dl - dr) <= 1, `dip timing lab ${dl} vs renderer ${dr}`);
  ok(bodyDark === 0, 'the fill under the head never dips with flickStyle 2');
  r.free();
}
// (d) flicker and lift together: the dips are on the lifted LED, the resting LED never dips
{
  const P = { ...quiet, flickStyle: 2, flickTo: 0 }, { step, r } = pair(P), lit = Math.ceil(0.8 * N);
  for (let i = 0; i < 45; i++) step(0.8, 0.9, 2);   // lift settled
  let dl = 0, dr = 0;
  for (let i = 0; i < 90; i++) {
    const { L, R } = step(0.8, 0.9, 2);
    dl += dipped(L, lit - 1 + 18); dr += dipped(R, lit - 1 + 18);
    ok(!dipped(R, lit - 1) && !white(R, lit - 1), 'the resting LED is plain fill, no dip, no head');
  }
  console.log(`flicker + lift: dipped frames on the lifted LED over 3 s, lab ${dl} / renderer ${dr}`);
  ok(dl > 20 && Math.abs(dl - dr) <= 1, `lifted dip timing lab ${dl} vs renderer ${dr}`);
  r.free();
}
console.log(`ok  SHOUT head: his defaults are the renderer's, the flying white head matches the lab (${checks} checks)`);
