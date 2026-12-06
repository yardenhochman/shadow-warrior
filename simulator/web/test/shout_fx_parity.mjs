// Parity of the SHOUT look: the lab proto (simulator/web/lab/effects/shout.js) against the brain renderer's port
// (brain-rs/led/src/shout_fx.rs, through the committed wasm) at the same params, over one fill/time script: the bar rising
// 0 -> 1 like a normal shout (13 s), then held full through the end sequence. Randomness differs (Math.random vs a seeded
// generator), so it compares per phase: lit LEDs, the fill colour at LED 0, the mean colour of the strip, dark frames
// (the blackouts), and where the end sequence's phases start.
//   node simulator/web/test/shout_fx_parity.mjs [params.json]     (params: a lab export or a bare params object)
// Seeded (SHOUT_PARITY_SEED, default 1): a run is reproducible. Other seeds fail the random-phase mean bounds about 1 run in 8 (40 seeds: 5 fails, by 0.3 to 2.5 over the bound), so a failure at a new seed means the bound is loose for noise, not necessarily a broken look.
//   node simulator/web/test/shout_fx_parity.mjs simulator/web/test/fixtures/yarden_lab_shout_6_12.json   (his saved look, all keys; the flying head is in shout_cap_parity.mjs)
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import * as lab from '../lab/effects/shout.js';
import * as wasm from '../js/led-wasm/shadow_warrior_led_wasm.js';

const here = fileURLToPath(new URL('.', import.meta.url));
wasm.initSync({ module: readFileSync(here + '../js/led-wasm/shadow_warrior_led_wasm_bg.wasm') });

const N = 180, DT = 1 / 30;
// The lab proto draws sparks, bolts, the fireball flicker and the fireworks with Math.random; the renderer uses a seeded generator.
// Unseeded, the mean-colour bounds of those random phases failed about 1 run in 3 (7.12: 10.46 vs 10.0, 14.07 vs 12.0). Math.random is
// replaced here by a seeded generator (mulberry32), so a run is reproducible; SHOUT_PARITY_SEED=<n> tries another stream
// (the seed is printed, a failure at any seed can be replayed).
const SEED = Number(process.env.SHOUT_PARITY_SEED ?? 1) >>> 0;
{ let a = SEED; Math.random = () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
console.log(`lab randomness seeded: Math.random = mulberry32(${SEED}) (SHOUT_PARITY_SEED to change)`);
const labDefs = Object.fromEntries(lab.params.map((d) => [d.key, d.def]));   // every lab key, the flying white head's cap* too (the renderer has them since 6.12)
const arg = process.argv[2] ? JSON.parse(readFileSync(process.argv[2], 'utf8')) : null;
// the params under test: the renderer's defaults (Yarden's tuned values), or a file over them
const rustDefs = Object.fromEntries(wasm.shout_fx_defaults().map((kv) => { const i = kv.indexOf('='); const k = kv.slice(0, i), v = kv.slice(i + 1); return [k, v.startsWith('#') ? v : Number(v)]; }));
const P = { ...labDefs, ...rustDefs, ...(arg?.params ?? arg ?? {}) };
assert.deepEqual(Object.keys(labDefs).sort(), Object.keys(rustDefs).sort(), 'the renderer has every lab key and no other');

const r = new wasm.LedRenderer(1, N, 'shout', 'classic');
for (const [k, v] of Object.entries(P)) assert.ok(r.shout_fx_set(k, String(v)), `renderer refused ${k}=${v}`);
const end = lab.endSec(P), rustEnd = wasm.shout_end_sec(Object.keys(P), Object.values(P).map(String), true);
assert.ok(Math.abs(end - rustEnd) < 1e-4, `endSec lab ${end} vs renderer ${rustEnd}`);

// the script: the energy fed to both sides, filling in RISE s (a harness value; the game's own fill takes about 19.9 s at 30 dB since energy_top_cost 7.5), then held
const RISE = 13.4, frames = Math.round((RISE + end + 0.8) / DT);
const energyAt = (t) => Math.min(1, t / RISE) ** 1.15;
const phaseOf = (t, labState) => {
  if (t < RISE) { const x = energyAt(t); return x < 0.1 ? 'fill <10%' : x < 0.5 ? 'fill 10-50% sparks' : x < 0.65 ? 'fill 50-65% sparks+cycle' : x < 0.95 ? 'fill 65-95% bolts+cycle' : 'fill 95-100%'; }
  const a = labState.blastAge; if (a == null) return 'after';
  const blink = P.blinkN > 0 ? P.blinkN / Math.min(3, P.blinkHz) : 0;
  return a < blink ? 'end 1 blackouts' : a < blink + P.fireSec ? 'end 2 fireball' : a < blink + P.fireSec + P.mushSec ? 'end 3 mushroom' : 'end 4 fireworks';
};
const st = {}, shared = {}, out = new Float32Array(N * 3);
const rows = new Map();
const acc = (ph) => { if (!rows.has(ph)) rows.set(ph, { runsL: 0, runsR: 0, prevL: false, prevR: false, n: 0, litL: 0, litR: 0, meanL: [0, 0, 0], meanR: [0, 0, 0], led0Diff: 0, led0N: 0, darkL: 0, darkR: 0, maxDiff: 0 }); return rows.get(ph); };
const starts = { lab: {}, rust: {} };
let t = 0;
for (let f = 0; f < frames; f++) {
  t += DT;
  const x = energyAt(t);
  out.fill(0);
  lab.render(t, { n: N, dt: DT, t, p: P, state: st, energy: x, scene: 'classic', col: 0, shared }, out);
  r.energy(x * 1000, 1000);
  const fr = r.render(DT);
  const ph = phaseOf(t, st), row = acc(ph);
  const rustAge = r.shout_end_age(0);
  if (st.blastAge != null && starts.lab[ph] == null) starts.lab[ph] = t;
  if (rustAge >= 0) { const rp = phaseOf(t, { blastAge: rustAge }); if (starts.rust[rp] == null) starts.rust[rp] = t; }
  row.n++;
  let litL = 0, litR = 0, darkL = true, darkR = true;
  for (let i = 0; i < N; i++) {
    const L = [0, 1, 2].map((j) => Math.round(Math.min(1, Math.max(0, out[i * 3 + j])) * 255)), R = [0, 1, 2].map((j) => fr[i * 3 + j]);
    if (L.some((v) => v)) { litL++; darkL = false; } if (R.some((v) => v)) { litR++; darkR = false; }
    for (let j = 0; j < 3; j++) { row.meanL[j] += L[j] / N; row.meanR[j] += R[j] / N; row.maxDiff = Math.max(row.maxDiff, Math.abs(L[j] - R[j])); }
  }
  // the fill colour: the most common colour of the lit LEDs (sparks and bolts cover a few, at random places)
  if (ph.startsWith('fill')) {
    const mode = (get) => { const c = new Map(); for (let i = 0; i < N; i++) { const k = get(i).join(','); if (k !== '0,0,0') c.set(k, (c.get(k) ?? 0) + 1); } let best = '0,0,0', bn = 0; for (const [k, v] of c) if (v > bn) { best = k; bn = v; } return best.split(',').map(Number); };
    const mL = mode((i) => [0, 1, 2].map((j) => Math.round(Math.min(1, Math.max(0, out[i * 3 + j])) * 255))), mR = mode((i) => [0, 1, 2].map((j) => fr[i * 3 + j]));
    row.led0Diff = Math.max(row.led0Diff, ...mL.map((v, j) => Math.abs(v - mR[j])));
  }
  row.litL += litL; row.litR += litR; row.darkL += darkL; row.darkR += darkR;
  row.runsL += darkL && !row.prevL; row.runsR += darkR && !row.prevR; row.prevL = darkL; row.prevR = darkR;
}
console.log(`SHOUT parity, lab shout.js vs renderer (wasm), ${frames} frames at ${Math.round(1 / DT)} fps, end sequence ${end.toFixed(3)} s`);
console.log('phase                         frames  lit lab/rust   mean RGB lab          mean RGB rust         fill colour diff  dark frames (blackouts) lab/rust');
let bad = 0;
for (const [ph, w] of rows) {
  const m = (a) => a.map((v) => (v / w.n).toFixed(1).padStart(5)).join(' ');
  const litL = w.litL / w.n, litR = w.litR / w.n, meanDiff = Math.max(...w.meanL.map((v, j) => Math.abs(v - w.meanR[j]) / w.n));
  console.log(`${ph.padEnd(30)}${String(w.n).padStart(5)}  ${litL.toFixed(1).padStart(6)}/${litR.toFixed(1).padEnd(6)}  ${m(w.meanL)}     ${m(w.meanR)}     ${String(w.led0Diff).padStart(4)}          ${w.darkL}/${w.darkR} (${w.runsL}/${w.runsR})`);
  // the deterministic parts must match: lit count, the fill colour, blackout frames; the random parts (sparks, bolts,
  // fireball flicker, fireworks) only in mean colour
  // blackouts: the same number of them; one can be a frame longer where its edge lands exactly on a frame (f64 lab clock vs
  // f32 renderer clock), which also moves that phase's lit count and mean colour
  if (w.runsL !== w.runsR) { bad++; console.log(`  FAIL blackouts differ: ${w.runsL} vs ${w.runsR}`); }
  const edge = Math.abs(w.darkL - w.darkR);
  if (edge > Math.max(1, w.runsL)) { bad++; console.log(`  FAIL dark frames differ beyond one per blackout: ${w.darkL} vs ${w.darkR}`); }
  if (Math.abs(litL - litR) > (ph.includes('fireworks') ? 12 : 1 + (N * edge) / w.n)) { bad++; console.log(`  FAIL lit count differs: ${litL} vs ${litR}`); }
  if (w.led0Diff > 1) { bad++; console.log(`  FAIL fill colour differs by ${w.led0Diff}`); }
  // random parts (the 95-100 % phase is only 18 frames of random bolts: 12 like the fireworks): sparks, bolts (they keep flying after the sequence when boltEnd is 1), fireball flicker, fireworks
  const tol = ph.includes('fireworks') || ph.includes('95-100') ? 12 : /bolts|sparks|fireball|after/.test(ph) ? 10 : 1.5 + (255 * edge) / w.n;
  if (meanDiff > tol) { bad++; console.log(`  FAIL mean colour differs by ${meanDiff.toFixed(2)} (tolerance ${tol.toFixed(1)})`); }
}
console.log('end phase starts (s), lab vs rust:', Object.keys(starts.lab).map((k) => `${k} ${starts.lab[k].toFixed(3)}/${starts.rust[k]?.toFixed(3)}`).join(', '));
for (const k of Object.keys(starts.lab)) if (Math.abs(starts.lab[k] - (starts.rust[k] ?? -9)) > DT + 1e-6) { bad++; console.log(`FAIL ${k} starts at different frames`); }
r.free();
if (bad) { console.log(`${bad} parity failures`); process.exit(1); }
console.log('ok  SHOUT lab vs renderer: phases, timing, colours match');
