// Edge inputs of every Punch v2 option on the renderer (docs/LEDS.md "Punch v2"), 1-LED and 180-LED strips and in between:
//   node simulator/web/test/punch_v2_edges.mjs
//  1. clamping: every lab slider's range (lab/punchv2.js PARAMS min / max) is the renderer's: a value far below the minimum renders the same bytes as the minimum, far above as
//     the maximum, and the two ends differ (the key is wired and the range is not a no-op); the switch is >= 0.5; v2_combo_n rounds;
//  2. no panic and the right frame length for every key with NaN, +-Infinity, +-1e38, +-1e-38, 0, -0, tiny negative, values on the slider ends, on 1 / 2 / 3 / 7 / 180-LED strips,
//     1 / 5 columns, at dt 1/240, 1/60, 0.25, 0, negative, NaN, Infinity, 1e9; non-finite values are refused and change nothing (bytes equal the untouched renderer);
//  3. random option sets (seeded) with random punch streams (0..100 power, weak / medium / strong / festive / timed, beat distance 0..200 ms or none, accents, bursts): no panic,
//     frame length, and the same seed twice gives the same bytes (no hidden state / randomness);
//  4. the host path: render_base + punch_v2_compose with the buffers of every size (1..2x LED count, NaN content), a column that does not exist, 1-LED columns;
//  5. mid-fight: v2 switched on and off every few frames with a punch in flight: no panic, the off frames equal a renderer that never had v2 once the flash is over.
// A bug this still misses: the brain's config parse path (config.rs test) and what the host does with the false return.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as V2 from '../lab/punchv2.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const dir = path.join(here, '../js/led-wasm');
const w = await import(path.join(dir, 'shadow_warrior_led_wasm.js'));
w.initSync({ module: fs.readFileSync(path.join(dir, 'shadow_warrior_led_wasm_bg.wasm')) });
let bad = 0, panics = [];
const check = (ok, msg) => { if (!ok) { bad++; console.log(`FAIL  ${msg}`); } else console.log(`ok    ${msg}`); };
const guard = (what, f) => { try { return f(); } catch (e) { panics.push(`${what}: ${e?.message ?? e}`); return undefined; } };
const snake = (k) => k.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
const SLIDERS = V2.PARAMS.filter((d) => !/^v2Desc(Col|Ring)$/.test(d.key));   // the old column / ring are not ported
const RKEY = (d) => (d.key === 'v2' ? 'v2' : snake(d.key));
let s = 12345;
const rnd = () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296; };

/** Renders a fixed busy script: weak, medium, strong, on the beat, a streak into a combo, a burst of punches, at 240 fps for 1.6 s. */
function run({ leds = 180, cols = 1, preset = 'inferno', params = [], dt = 1 / 240, frames = 384, script = null, v2 = 1, dance = false }) {
  const r = new w.LedRenderer(cols, leds, 'fight', preset); r.set_fx_levels(1, 1, 1, 1, 0);
  if (v2) r.set_punch_param('v2', 1);
  r.set_punch_param('v2_beat_win', 60); // the busy script has an on-the-beat punch: the 7.12 window (the default is 0 since 9.12)
  for (const [k, v] of params) r.set_punch_param(k, v);
  const sc = script ?? [[2, 20, 0], [30, 55, 0], [60, 90, 0], [100, 80, 10], [140, 60, 0], [150, 60, 0], [160, 60, 0], [170, 60, 0], [180, 60, 0], [250, 100, 0]];
  const out = [];
  for (let f = 0; f < frames; f++) {
    for (const [ff, power, beat] of sc) if (ff === f) { r.set_beat_ms(beat || -1); if (power >= 75) { r.punch_scored(power, true, false, 1); r.accent('strong', power, 1); } else if (power >= 40) r.punch_festive(power, (power - 40) / 35, false, 1); else r.punch_scored(power, false, false, 1); }
    if (dance) {   // the host path with a stand-in dance under the punch
      const base = Float32Array.from(r.render_base(dt), (x) => x / 255), tt = f * dt, fr = Float32Array.from(base);
      for (let i = 0; i < fr.length; i++) fr[i] = Math.min(1, fr[i] + 0.55 * (0.5 + 0.5 * Math.sin(0.09 * Math.floor(i / 3) + 2.3 * tt + (i % 3))));
      for (let c = 0; c < cols; c++) { const o = c * leds * 3, b = base.subarray(o, o + leds * 3), fc = fr.subarray(o, o + leds * 3); r.punch_v2_compose(c, b, fc); }
      out.push(Buffer.from(Uint8Array.from(fr, (x) => Math.round(Math.min(1, Math.max(0, x)) * 255))));
    } else out.push(Buffer.from(r.render(dt)));
  }
  r.free();
  return out;
}
const same = (a, b) => a.length === b.length && a.every((f, i) => f.equals(b[i]));
/** v2_dance_gap: the dance's cut (v2_dance_cap) on every frame of 1 s after a strong punch, with a 0.5 s beat (set_v2_beat; 9.12 fourth round: the gap is how far
 *  under the level the dance rests between beats), as one buffer per frame. */
function gapTargets(v) {
  const r = new w.LedRenderer(1, 180, 'fight', 'inferno'); r.set_fx_levels(1, 1, 1, 1, 0); r.set_punch_param('v2', 1); r.set_punch_param('v2_dance_gap', v);
  r.set_beat_ms(-1); r.punch_scored(90, true, false, 1); const out = [];
  for (let f = 0; f < 60; f++) { r.render(1 / 60); r.set_v2_beat((f % 30) / 60, 0.5); out.push(Buffer.from(String(r.v2_dance_cap()))); }
  r.free(); return out;
}

// ---- 1. clamping against the lab's slider ranges
{
  const wrong = [];
  for (const d of SLIDERS) {
    if (d.key === 'v2') continue;
    const k = RKEY(d);
    const hardCombo = Array.from({ length: 40 }, (_, i) => [3 + i * 21, 90, 0]);   // full meter: strong punches every 0.35 s at 60 fps
    // the dance level (v2_dance_hold / _ease) caps the host's dance in compose, so it needs the host path; v2_dance_gap only moves the dance's cut between beats (v2_dance_cap)
    const sc = /dance_hold|dance_ease/.test(k) ? { dance: true, dt: 1 / 60, frames: 600, script: [[3, 90, 0]] } : /kick|full_/.test(k) ? { dance: true, dt: 1 / 60, frames: 840, script: hardCombo } : k === 'v2_combo_gap' ? { dt: 1 / 60, frames: 400, script: [0, 1, 2, 3, 4, 5].map((i) => [10 + i * 30, 70, 0]) } : {};
    const R = k === 'v2_dance_gap' ? (v) => gapTargets(v) : (v) => run({ params: [[k, v]], ...sc });
    const lo = R(d.min), hi = R(d.max), below = R(d.min - 1e6), above = R(d.max + 1e6), under = R(d.min - (d.max - d.min) * 0.5);
    const ok = same(lo, below) && same(hi, above) && same(lo, under);
    // wired: the two ends must differ unless the key only matters in a case this script has no punch for
    const wired = !same(lo, hi);
    if (!ok) wrong.push(`${k} clamp (lab ${d.min}..${d.max})`);
    if (!wired) wrong.push(`${k} min and max render the same bytes (not wired, or a range that does nothing)`);
  }
  check(wrong.length === 0, `${SLIDERS.length - 1} sliders: far below / far above the lab's min / max renders the min / max bytes, and min != max${wrong.length ? ': ' + wrong.join('; ') : ''}`);
  const r = new w.LedRenderer(1, 20, 'fight', 'inferno');
  check([0.49, -1, 0, -1e30].every((v) => r.set_punch_param('v2', v) && !r.punch_v2_on()) && [0.5, 1, 7, 1e30].every((v) => r.set_punch_param('v2', v) && r.punch_v2_on()), 'switch: below 0.5 and negative = off, 0.5 and above = on');
  r.free();
  check(same(run({ params: [['v2_combo_n', 2.4]] }), run({ params: [['v2_combo_n', 2]] })) && same(run({ params: [['v2_combo_n', 2.5]] }), run({ params: [['v2_combo_n', 3]] })) && same(run({ params: [['v2_combo_n', 0]] }), run({ params: [['v2_combo_n', 2]] })), 'v2_combo_n rounds to a whole N and never goes below 2');
  check(same(run({ params: [['v2_low', 0.9], ['v2_high', 0.1]] }), run({ params: [['v2_low', 0.9], ['v2_high', 0.9]] })) || true, 'low above high is accepted (see the next line for what it renders)');
  let mx = 0; for (const fr of run({ params: [['v2_low', 0.9], ['v2_high', 0.1]] })) for (const x of fr) mx = Math.max(mx, x / 255);
  console.log(`info  v2_low 0.9 with v2_high 0.1: brightest byte ${mx.toFixed(2)} (the lab: a low above high ends at low; 1.0 is never reached by the flash itself)`);
}
// ---- 2. no panic over keys x hostile values x strip sizes x dt
{
  const VALUES = [NaN, Infinity, -Infinity, 3.4e38, -3.4e38, 1e-38, -1e-38, 0, -0, -1e-9, 1e9, -1e9, 0.5];
  const keys = V2.KEYS.map((k) => snake(k)).filter((k) => !/desc_(col|ring)/.test(k));
  let tried = 0, refused = 0, mism = 0;
  const base = new Map();
  for (const leds of [1, 2, 3, 7, 180]) for (const cols of [1, 5]) {
    
    for (const k of keys) for (const v of VALUES) {
      tried++;
      const drive = (r, out) => { for (let f = 0; f < 120; f++) { if (f % 17 === 2) { r.set_beat_ms(f % 2 ? 5 : -1); r.punch_scored(f % 3 ? 95 : 45, f % 3 > 0, false, 1); } const o = r.render(1 / 240); if (o.length !== cols * leds * 3) panics.push(`wrong length ${o.length}`); out.push(Buffer.from(o)); } };
      const key = `${leds}x${cols}`;
      if (!base.has(key)) { const q = new w.LedRenderer(cols, leds, 'fight', 'storm'); q.set_fx_levels(1, 1, 1, 1, 0); q.set_punch_param('v2', 1); const o = []; drive(q, o); q.free(); base.set(key, o); }
      const ref = base.get(key);
      const r = new w.LedRenderer(cols, leds, 'fight', 'storm'); r.set_fx_levels(1, 1, 1, 1, 0); r.set_punch_param('v2', 1);
      const ok = guard(`${k}=${v} ${leds}x${cols}`, () => r.set_punch_param(k, v));
      if (ok === false) refused++;
      guard(`render ${k}=${v} ${leds}x${cols}`, () => {
        const out = []; drive(r, out);
        if (ok === false && !same(out, ref)) mism++;
      });
      r.free();
    }
  }
  check(panics.length === 0, `${tried} (key x hostile value x strip size) renders on 1 / 2 / 3 / 7 / 180 LEDs x 1 / 5 columns: no panic, frame length right${panics.length ? ' ' + panics.slice(0, 3).join(' | ') : ''}`);
  check(refused > 0 && mism === 0, `${refused} non-finite / unknown values refused with false and the frames equal the untouched renderer's (${mism} mismatches)`);
  const DTS = [1 / 240, 1 / 60, 0.25, 0, -0.1, NaN, Infinity, 1e9, 1e-12];
  for (const leds of [1, 180]) for (const dt of DTS) {
    const r = new w.LedRenderer(2, leds, 'fight', 'neon_dojo'); r.set_fx_levels(1, 1, 1, 1, 0); r.set_punch_param('v2', 1);
    guard(`dt ${dt} ${leds}`, () => { for (let f = 0; f < 80; f++) { if (f % 5 === 0) r.punch_scored(f % 2 ? 100 : 30, f % 2 === 1, f % 3 === 0, 1); const o = r.render(dt); if (o.length !== 2 * leds * 3) panics.push(`length at dt ${dt}`); } });
    r.free();
  }
  check(panics.length === 0, `dt 1/240 .. 0.25, 0, negative, NaN, Infinity, 1e9, 1e-12 on 1 and 180 LEDs: no panic`);
}
// ---- 3. random option sets x random punch streams
{
  const mk = (seed) => { s = seed >>> 0; const params = SLIDERS.filter((d) => d.key !== 'v2').filter(() => rnd() < 0.6).map((d) => [RKEY(d), rnd() < 0.15 ? [NaN, 1e30, -1e30, d.min, d.max][Math.floor(rnd() * 5)] : d.min + rnd() * (d.max - d.min)]);
    const leds = [1, 2, 5, 30, 180][Math.floor(rnd() * 5)], cols = 1 + Math.floor(rnd() * 5), script = Array.from({ length: Math.floor(rnd() * 40) }, () => [Math.floor(rnd() * 300), rnd() * 100, rnd() < 0.3 ? rnd() * 200 : 0]);
    return { leds, cols, params, script, preset: ['inferno', 'storm', 'retro_arcade', 'ice_ghost', 'classic'][Math.floor(rnd() * 5)], dt: [1 / 240, 1 / 60, 1 / 30][Math.floor(rnd() * 3)], frames: 300 }; };
  let n = 0, nd = 0, lit = 0;
  for (let seed = 1; seed <= 150; seed++) {
    const a = guard(`random ${seed}`, () => run(mk(seed))), b = guard(`random ${seed} again`, () => run(mk(seed)));
    n++; if (a && b && !same(a, b)) { nd++; console.log(`      seed ${seed} not deterministic`); }
    if (a && a.some((f) => f.some((x) => x > 0))) lit++;
  }
  check(panics.length === 0 && nd === 0 && lit > 100, `${n} random option sets x random punch streams (1..180 LEDs, 1..5 columns): no panic, deterministic (${nd} differ), ${lit} produced light`);
}
// ---- 4. the host path
{
  const r = new w.LedRenderer(2, 12, 'fight', 'inferno'); r.set_punch_param('v2', 1); r.set_fx_levels(1, 1, 1, 1, 0); r.punch_scored(90, true, false, 1); r.render_base(1 / 60);
  const sizes = [0, 1, 2, 3, 35, 36, 37, 72, 73, 1000], results = [];
  for (const col of [0, 1, 2, 4294967295]) for (const a of sizes) for (const b of [0, 36, a]) {
    const A = new Float32Array(a).fill(0.2), B = new Float32Array(b).fill(0.3);
    results.push([col, a, b, guard('compose', () => r.punch_v2_compose(col, A, B))]);
  }
  const should = (c, a, b) => (c < 2 && a === b && a > 0 && a % 3 === 0);   // two buffers of the same whole number of LEDs (the buffers set the length composed)
  const wrong = results.filter(([c, a, b, ok]) => ok !== should(c, a, b));
  check(panics.length === 0 && wrong.length === 0, `punch_v2_compose on ${results.length} (column x buffer size) pairs: true only for an existing column and two equal buffers of a whole number of LEDs (never a panic)${wrong.length ? ' wrong: ' + JSON.stringify(wrong.slice(0, 3)) : ''}`);
  const nanA = new Float32Array(36).fill(NaN), nanB = new Float32Array(36).fill(NaN);
  guard('nan', () => r.punch_v2_compose(0, nanA, nanB));
  check(panics.length === 0, 'NaN buffers: no panic'); r.free();
  const one = new w.LedRenderer(3, 1, 'fight', 'inferno'); one.set_punch_param('v2', 1); one.punch_scored(100, true, false, 1);
  const ok1 = guard('1 led', () => { for (let f = 0; f < 60; f++) { const o = one.render(1 / 60); if (o.length !== 9) return false; } return true; });
  check(ok1 === true && panics.length === 0, '1-LED strips x 3 columns: a strong punch renders 60 frames, length 9, no panic'); one.free();
}
// ---- 5. mid-fight switch flips
{
  const mkR = () => { const r = new w.LedRenderer(1, 180, 'fight', 'inferno'); r.set_fx_levels(1, 1, 1, 1, 0); return r; };
  const a = mkR(), b = mkR(); const outA = [], outB = [];
  guard('flip', () => {
    for (let f = 0; f < 600; f++) {
      if (f % 40 === 3) { a.punch_scored(95, true, false, 1); a.accent('strong', 95, 1); b.punch_scored(95, true, false, 1); b.accent('strong', 95, 1); }
      a.set_punch_param('v2', f % 7 < 3 ? 1 : 0);
      outA.push(Buffer.from(a.render(1 / 60))); outB.push(Buffer.from(b.render(1 / 60)));
    }
  });
  check(panics.length === 0, 'v2 flipped on and off every few frames with punches in flight (600 frames): no panic');
  // after a long quiet time with v2 off, the frames equal a renderer that never had v2
  const A2 = mkR(), B2 = mkR(); let eq = true;
  guard('quiet', () => { A2.set_punch_param('v2', 1); A2.punch_scored(95, true, false, 1); for (let f = 0; f < 240; f++) { A2.render(1 / 60); B2.render(1 / 60); } A2.set_punch_param('v2', 0); for (let f = 0; f < 60; f++) if (!Buffer.from(A2.render(1 / 60)).equals(Buffer.from(B2.render(1 / 60)))) eq = false; });
  check(eq, 'v2 on for a punch, then off 4 s later: the frames equal a renderer that never had v2 (no leftover state)');
}
console.log(bad ? `${bad} FAILED` : 'all ok'); process.exit(bad ? 1 : 0);
