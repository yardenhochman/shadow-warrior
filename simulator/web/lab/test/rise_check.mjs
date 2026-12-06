// Frame-for-frame check of effects/rise.js look 1 ("as the game") against the game's wasm build: the rise and fall, a follow-up punch continuing from the
// lit height, the festive sparks, and the timing segment; the strong punch's sparks (the game seeds them with an accent id the lab does not have) are
// compared away from their zone.    node simulator/web/lab/test/rise_check.mjs
import { wasm } from './wasm_node.mjs';
import * as fxNew from '../effects/rise.js';
import { oldLookWasm, pinOlderLook } from './oldlook.mjs';
const fx = oldLookWasm('rise', fxNew);   // 7.12: the lab's defaults are the game's new look; this check compares the game's OLDER look (set_punch_param, pinOlderLook) with the lab at the same numbers
import { scorePunch } from '../../js/scoring.js';
import { defaults } from '../../js/config.js';
const w = await wasm(), cfg = defaults();
let bad = 0;
const check = (ok, msg) => { if (!ok) { bad++; console.log(`FAIL  ${msg}`); } else console.log(`ok    ${msg}`); };
const D = Object.fromEntries(fx.params.map((d) => [d.key, d.def])), N = 180, DT = 1 / 30;
const pipe = { snap: (c) => c };
/** the game's path for a punch (brainleds.js punch) */
function fire(r, power, fall = 1) {
  const sc = scorePunch(cfg, power, 1);
  if (!sc.strong && sc.festive > 0) r.punch_festive(sc.intensity, sc.festive, false, fall); else r.punch_scored(sc.intensity, false, false, fall);
  if (sc.strong) r.accent('strong', sc.intensity, 1);
  return sc;
}
/** punches: [[frame, power]]; compares frames 1..frames; `mask(k, i, pu)` false = skip the LED */
function run(label, punches, frames, over = {}, { sparksOff = false, skipAbove = null, bag = 0 } = {}) {
  const r = pinOlderLook(new w.LedRenderer(1, N, 'fight', 'inferno')); r.set_fx_levels(1, 1, 1, 1, 0); r.set_fight_fx(0, false, over.flashMs ?? 130); r.render(DT);
  const p = { ...D, look: 1, ...over }; const state = {}, pus = [];
  let worst = 0, off = 0, total = 0, lit = 0, tf = Math.fround(Math.fround(DT) + Math.fround(DT));   // the renderer's own clock is a running f32 sum of dt (one warm-up frame before frame 1)
  for (let k = 1; k <= frames; k++) {
    for (const [fr, power] of punches) if (fr === k) { const sc = fire(r, power, over.fall ?? 1); pus.push({ id: pus.length + 1, t: tf, power, intensity: sc.intensity, strong: sc.strong, festive: sc.festive }); }
    const a = r.render(DT), t = tf; tf = Math.fround(tf + Math.fround(DT));
    const out = new Float32Array(N * 3);
    fx.render(t, { p: sparksOff ? { ...p, sparkOn: 0 } : p, n: N, punches: pus, state, pipe, scene: 'inferno', meter: null, col: 0, cols: 1 }, out);
    const flashOn = pus.some((u) => t - u.t < p.flashMs / 1000 - 1e-3 && t - u.t >= -1e-6) ;
    if (flashOn) continue;   // the flash takes the whole strip over in the game
    for (let i = 0; i < N; i++) { if (skipAbove != null && i > skipAbove(pus, t)) continue; for (let c = 0; c < 3; c++) { const x = a[i * 3 + c], y = Math.min(255, Math.round(out[i * 3 + c] * 255)); const d = Math.abs(x - y); worst = Math.max(worst, d); if (d) off++; total++; if (x > 0) lit++; } }
  }
  check(worst <= 2 && lit > 100 && off <= total * 0.03, `${label}: ${frames} frames, ${lit} lit bytes, worst diff ${worst}, ${off}/${total} differ`);
  r.free();
}
run('power 30 (plain): rise, fall, afterglow, timing segment', [[2, 30]], 60);
run('power 45 (festive 0.14, no sparks yet)', [[2, 45]], 60);
run('power 60 (festive 0.57: sparks, colour toward strong)', [[2, 60]], 60);
run('power 72 (festive 0.91)', [[2, 72]], 60);
run('power 20, then 55 during its rise (continues from the lit height)', [[2, 20], [8, 55]], 70);
run('power 40 then 40 again 0.5 s later (segment restarts)', [[2, 40], [17, 40]], 70);
run('timing_fall_sec 2', [[2, 30]], 90, { fall: 2 });
run('strong power 80 (sparks of the accent compared away from their zone)', [[2, 80]], 60, {}, { sparksOff: true, skipAbove: (pus) => (0.15 + 0.8 * (pus[pus.length - 1]?.intensity ?? 80) / 100) * 179 - 30 });
run('strong power 95', [[2, 95]], 60, {}, { sparksOff: true, skipAbove: (pus) => (0.15 + 0.8 * (pus[pus.length - 1]?.intensity ?? 95) / 100) * 179 - 30 });
// look 0: the lab's solid run: one colour, a continuous run from LED 0 to the head, no sparks of the weakest punch
{ const state = {}, pu = { id: 1, t: 0, power: 50, intensity: 50, strong: false, festive: 0.3 }, out = new Float32Array(N * 3);
  fx.render(0.30, { p: { ...D, segment: 0 }, n: N, punches: [pu], state, pipe, scene: 'inferno', meter: null }, out);
  let top = -1; for (let i = 0; i < N; i++) if (out[i * 3] + out[i * 3 + 1] + out[i * 3 + 2] > 0) top = i;
  const solid = Array.from({ length: top + 1 }, (_, i) => out[i * 3 + 1]).every((v) => v === out[1]);
  check(top > 10 && solid, `look 0: one solid run (LED 0..${top}, the same colour on every LED)`); }
{ const out = new Float32Array(N * 3); fx.render(0.3, { p: { ...D, riseOn: 0 }, n: N, punches: [{ id: 1, t: 0, power: 50, intensity: 50 }], state: {}, pipe, scene: 'inferno' }, out); check(out.every((v) => v === 0), 'riseOn 0: nothing'); }
console.log(bad ? `${bad} FAILED` : 'all ok'); process.exit(bad ? 1 : 0);
