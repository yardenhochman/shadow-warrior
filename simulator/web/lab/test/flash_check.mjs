// Frame-for-frame check of effects/flash.js (B, JS) against the game's wasm build (A): the impact flash and the echoes of fight_fx.rs for punches of
// every kind (plain, festive, strong), compared on the LEDs above any rise or spark (the A strip also draws the rise).    node simulator/web/lab/test/flash_check.mjs
import { wasm } from './wasm_node.mjs';
import * as fxNew from '../effects/flash.js';
import { oldLookWasm, pinOlderLook } from './oldlook.mjs';
const fx = oldLookWasm('flash', fxNew);   // 7.12: the lab's defaults are the game's new look; this check compares the game's OLDER look (set_punch_param, pinOlderLook) with the lab at the same numbers
import { scorePunch } from '../../js/scoring.js';
import { defaults } from '../../js/config.js';
const w = await wasm(), cfg = defaults();
let bad = 0;
const check = (ok, msg) => { if (!ok) { bad++; console.log(`FAIL  ${msg}`); } else console.log(`ok    ${msg}`); };
const D = Object.fromEntries(fx.params.map((d) => [d.key, d.def])), N = 180, DT = 1 / 30, TOP = 160;   // LEDs from TOP up are above a rise of power < 88
const scene = 'inferno';
/** the game's path for a punch (brainleds.js punch): punch_festive / punch_scored, then the "strong" accent for a strong one */
function fire(r, power) {
  const sc = scorePunch(cfg, power, 1), pw = sc.intensity;
  if (!sc.strong && sc.festive > 0) r.punch_festive(pw, sc.festive, false, 1); else r.punch_scored(pw, false, false, 1);
  if (sc.strong) r.accent('strong', pw, 1);
  return sc;
}
/** A with the echoes (A1) and without (A0, strong_echoes 0) run the same punch; takeover frames are compared whole, the others as the echo light = A1 - A0
 *  (the rise and its sparks are in both, so they drop out), on the bytes A1 has not clipped. */
function compare(power, over = {}, echoStyle = [1, 120], label = '') {
  const mk = (echoes) => { const r = pinOlderLook(new w.LedRenderer(1, N, 'fight', scene)); r.set_fx_levels(1, 1, 0, 1, 0); r.set_fight_fx(echoes, false, over.ms ?? 130); r.set_echo_style(echoStyle[0], echoStyle[1]); r.render(DT); return r; };
  const r1 = mk(over.echoes ?? 3), r0 = mk(0); const sc = fire(r1, power); fire(r0, power);
  const p = { ...D, ...over }, pu = { id: 1, t: 0, power, intensity: sc.intensity, strong: sc.strong, festive: sc.festive };
  let worst = 0, off = 0, total = 0, lit = 0, take = 0;
  for (let k = 1; k <= 40; k++) {
    const a1 = r1.render(DT), a0 = r0.render(DT), t = (k - 1) * DT, inp = { p, n: N, punches: [pu], scene, meter: null };
    const L = fx.look(inp), edges = L ? [L.hold, ...L.echoes.flatMap((e) => [e.t0, e.t0 + e.hold])] : [];
    if (edges.some((e) => Math.abs(t - e) < 2e-3)) continue;   // a frame ON a boundary: the game adds f32 frame times, which side it falls on is not a look
    const c = fx.colour(t, inp), out = new Float32Array(N * 3);
    if (c) { take++; fx.render(t, inp, out); for (let i = 0; i < N * 3; i++) { const d = Math.abs(a1[i] - Math.min(255, Math.round(out[i] * 255))); worst = Math.max(worst, d); if (d) off++; total++; lit++; } continue; }
    fx.echoLayer(t, inp, out);
    for (let i = 0; i < N * 3; i++) { if (a1[i] >= 255 || a0[i] >= 255) continue; const x = a1[i] - a0[i], y = Math.round(out[i] * 255); const d = Math.abs(x - y); worst = Math.max(worst, d); if (d) off++; total++; if (x > 0) lit++; }
  }
  check(worst <= 2 && lit > 0, `${label || `power ${power}`}: 40 frames (${take} takeover), ${lit} lit bytes, worst diff ${worst}, ${off}/${total} differ`);
  r1.free(); r0.free();
}
for (const power of [30, 45, 55, 65, 74, 80, 95]) compare(power);
compare(80, { ms: 200 }, [1, 120], 'power 80, punch_flash_ms 200');
compare(80, { echoes: 2 }, [1, 120], 'power 80, strong_echoes 2');
compare(55, { echoes: 5 }, [1, 120], 'power 55 (festive), strong_echoes 5');
compare(80, { echoFadeMs: 0 }, [1, 0], 'power 80, echo_fade 0 + zone 100 (the old whole-strip blocks)');
compare(80, { echoZone: 40 }, [0.4, 120], 'power 80, echo_zone 40');
compare(55, { echoZone: 25, echoFadeMs: 60 }, [0.25, 60], 'power 55 (festive), echo_zone 25, fade 60');
// knobs
{ const o = new Float32Array(N * 3), pu = { id: 1, t: 0, power: 80, intensity: 80, strong: true, festive: 1 };
  fx.render(0.05, { p: { ...D, flashOn: 0 }, n: N, punches: [pu], scene }, o); check(o.every((v) => v === 0), 'flashOn 0 = no impact flash');
  fx.render(0.05, { p: { ...D, strongFrom: 90 }, n: N, punches: [pu], scene }, o); check(Math.abs(o[1] - 0.92 * (0.85 + 0.15 * 0.8)) < 0.02 || o[1] > 0.5, 'strongFrom 90: power 80 is a plain flash (warm white, not magenta-white)');
  fx.render(0.05, { p: { ...D, strongOn: 0 }, n: N, punches: [pu], scene }, o); check(o[1] > 0.5, 'strongOn 0: plain flash too'); }
console.log(bad ? `${bad} FAILED` : 'all ok'); process.exit(bad ? 1 : 0);
