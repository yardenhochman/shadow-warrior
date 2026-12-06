// Frame-for-frame check of effects/cooldown.js (B, JS) against the game's own renderer (A: led::cooldown through the wasm build, what the engine runs),
// plus the scenarios of cooldown.rs's tests:   node simulator/web/lab/test/cooldown_check.mjs   (exit 1 on a failed check)
import { wasm } from './wasm_node.mjs';
import * as fx from '../effects/cooldown.js';
const w = await wasm();
let bad = 0;
const check = (ok, msg) => { if (!ok) { bad++; console.log(`FAIL  ${msg}`); } else console.log(`ok    ${msg}`); };
const defaults = Object.fromEntries(fx.params.map((d) => [d.key, d.def]));
const N = 180;
function jsFrame(p, progress, elapsed, over = {}) {
  const out = new Float32Array(N * 3);
  fx.render(0, { p: { ...defaults, ...over }, n: N, progress, elapsed, cfg: { cooldown_duration_sec: 30 } }, out);
  return Uint8Array.from(out, (v) => Math.round(v * 255));
}
// B vs A, byte for byte (Rust computes in f32, this in f64: a rounding tie may differ by one byte, never more, and rarely)
for (const light of [1, 0.5, 0.25, 0]) {
  const r = new w.CooldownRenderer(1, N, 'classic'); r.set_light(light);
  let worst = 0, off = 0, total = 0;
  for (const progress of [0, 0.01, 0.1, 0.25, 0.5, 0.75, 0.9, 0.99, 1]) for (const elapsed of [0, 0.2, 0.4, 0.8, 10]) {
    const a = r.render(progress, elapsed), b = jsFrame(defaults, progress, elapsed, { light });
    for (let i = 0; i < a.length; i++) { const d = Math.abs(a[i] - b[i]); worst = Math.max(worst, d); if (d) off++; total++; }
  }
  check(worst <= 1 && off <= total * 0.002, `cooldown_light ${light}: JS = wasm frame for 45 (progress, elapsed) pairs; worst byte diff ${worst}, ${off} of ${total} bytes off by one`);
  r.free();
}
// the scenarios of cooldown.rs's tests, on the JS side
const lit = (progress) => { let s = 0; for (let i = 0; i < N; i++) s += fx.drainLed(i, N, progress, 3); return s; };
check(Math.abs(lit(0) - N) < 0.01, 'starts full: every LED lit');
check(Math.abs(lit(0.5) - N / 2) < 0.6, `half the time, half the strip (${lit(0.5).toFixed(2)})`);
check(lit(1) === 0, 'ends empty');
{ let last = Infinity, mono = true; for (let k = 0; k <= 1000; k++) { const v = lit(k / 1000); if (v > last + 1e-4) mono = false; last = v; } check(mono, 'monotonic over 1000 steps'); }
{ let ok = true; for (let k = 1; k < 100; k++) { const b = Array.from({ length: N }, (_, i) => fx.drainLed(i, N, k / 100, 3)); if (!b.every((v, i) => i === 0 || b[i - 1] >= v)) ok = false; if (!b.every((v, i) => i === 0 || b[i - 1] - v < 0.6)) ok = false; } check(ok, 'bright at the bottom, dark at the top, no step wider than 60%'); }
// the ease-in: no black frame at the start, no jump > 20 bytes a frame (cooldown.rs drain_eases_in...)
{ let last = 0, ok = true; for (let k = 0; k <= 60; k++) { const v = jsFrame(defaults, 0, (k / 60) * 0.8)[0]; if (v < last || v - last > 20) ok = false; last = v; } check(ok, 'ease-in rises smoothly (max 20 bytes a frame)'); }
// the new knobs do what they say
{ const f = jsFrame(defaults, 0.5, 99, { drainFrom: 10, drainTo: 20 }), g = jsFrame(defaults, 0, 99, {}); check(jsFrame(defaults, 10 / 30, 99, { drainFrom: 10, drainTo: 20 })[0] === g[0] && f[0] === jsFrame(defaults, 0.5, 99, { drainFrom: 10, drainTo: 20 })[0], 'drainFrom 10 s: still full at 10 s'); }
check(jsFrame(defaults, 0.7, 99, { drainFrom: 10, drainTo: 20 }).every((v) => v === 0), 'drainTo 20 s: empty at 21 s with the range 10..20 s');
check(jsFrame(defaults, 0.5, 99, { drainFrom: 10, drainTo: 20 }).slice(0, 3).some((v) => v > 0), '... and lit at 15 s');
check(jsFrame(defaults, 0, 99, { ownColor: '#000000', useOwn: 1 }).every((v) => v === 0), 'own colour black = dark strip');
console.log(bad ? `${bad} FAILED` : 'all ok'); process.exit(bad ? 1 : 0);
