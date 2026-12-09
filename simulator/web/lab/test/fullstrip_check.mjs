// Check of effects/fullstrip.js against the game's own numbers (the wasm build of meter.rs): the beat-style targets for any min_lit, the follower (the
// level the dance grows with) frame by frame through a punching sequence and the drain, and the lift.    node simulator/web/lab/test/fullstrip_check.mjs
import { wasm } from './wasm_node.mjs';
import * as fx from '../effects/fullstrip.js';
import { riseColour } from '../fxlib.js';
const w = await wasm();
let bad = 0;
const check = (ok, msg) => { if (!ok) { bad++; console.log(`FAIL  ${msg}`); } else console.log(`ok    ${msg}`); };
const D = Object.fromEntries(fx.params.map((d) => [d.key, d.def])), DT = 1 / 30, N = 180;
// 1. the targets of every field, for several min_lit (rust: ["name=value"], f32 -> compare to 1e-6)
for (const minLit of [0, 0.3, 0.6, 1]) {
  const rust = Object.fromEntries(w.meter_beat_targets(minLit).map((s) => { const [k, v] = s.split('='); return [k, Number(v)]; }));
  const js = Object.fromEntries(fx.targets({ ...D, minLit }).map(([k, v]) => [k, v]));
  const keys = Object.keys(rust);
  check(keys.length === 14 && keys.every((k) => Math.abs(rust[k] - js[k]) < 1e-5) && Object.keys(js).length === keys.length, `min_lit ${minLit}: the 14 targets equal the game's (${keys.map((k) => `${k}=${rust[k].toFixed(2)}`).slice(0, 4).join(' ')} ...)`);
}
// 2. the follower: punch power P every `every` s for `secs` s, then silence; JS background = Rust meter_background() every frame
function follow(power, every, secs, total, over = {}) {
  const r = new w.LedRenderer(1, N, 'fight', 'inferno'); r.set_meter(3, 20, 3, over.fullSec ?? 3, over.fullDrainSec ?? 4, over.minLit ?? 0.6); r.render(DT);
  const p = { ...D, ...over }, s = {}; let next = 0, worst = 0, max = 0;
  for (let k = 0, t = 0; t < total; k++, t += DT) {
    if (t < secs && t >= next - 1e-9) { r.punch_scored(power, power >= 75, false, 1); s.since = 0; next += every; }
    r.render(DT);
    const js = fx.followStep(s, p, DT), rs = r.meter_background(); worst = Math.max(worst, Math.abs(js - rs)); max = Math.max(max, rs);
  }
  r.free(); return { worst, max };
}
for (const [power, every, secs] of [[85, 0.5, 6], [50, 1, 8], [35, 1, 5], [90, 2, 12]]) {
  const { worst, max } = follow(power, every, secs, secs + 8);
  check(worst < 0.01 && max > 0.2, `power ${power} every ${every} s for ${secs} s then 8 s of silence: JS follower = Rust meter_background (worst diff ${worst.toFixed(4)}, peak ${max.toFixed(2)})`);
}
{ const { worst } = follow(85, 0.5, 6, 14, { fullSec: 1.5, fullDrainSec: 8 }); check(worst < 0.01, `fullstrip_sec 1.5 / fullstrip_drain_sec 8: worst diff ${worst.toFixed(4)}`); }
{ const r = new w.LedRenderer(1, N, 'fight', 'inferno'); r.set_meter(3, 20, 3, 3, 4, 0.6); r.render(DT); let bg = 0; for (let t = 0; t < 1.5; t += DT) { r.punch_scored(60, false, false, 1); r.render(DT); bg = r.meter_background(); }
  check(Math.abs(r.meter_beat_lift() - fx.params.find((d) => d.key === 'lift').def * bg) < 1e-4, `beat lift = BEAT_LIFT_FULL (${D.lift}) x background (rust ${r.meter_beat_lift().toFixed(3)} at background ${bg.toFixed(3)})`); }
// 3. the knobs
{ const p = { ...D }; check(fx.growth(p, 'h', 0.5) === 0.5 && fx.growth({ ...p, hFrom: 0.5, hTo: 1 }, 'h', 0.5) === 0 && fx.growth({ ...p, hOn: 0 }, 'h', 1) === 0 && fx.growth({ ...p, hFrom: 0.2, hTo: 0.6 }, 'h', 0.8) === 1, 'growth: linear by default, start / full-at shift it, off = 0'); }
{ const s = { since: 0 }, p = { ...D, ease: 0 }; let v = 0; for (let i = 0; i < 45; i++) { s.since = 0; v = fx.followStep(s, p, DT); } check(Math.abs(v - 0.5) < 0.02, `ease 0: the follower is linear (0.5 after 1.5 s of 3: ${v.toFixed(3)})`); }
console.log(bad ? `${bad} FAILED` : 'all ok'); process.exit(bad ? 1 : 0);
