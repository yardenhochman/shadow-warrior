// The open choice "rise shape" (docs/LEDS.md "Open choices for 7.12"): the white ring of the LED lab (lab/effects/ring.js, the lab's
// "shape: column / ring / both") against its port in the Rust renderer (led::layers::fight_fx `rise_shape`, wasm), frame by frame, bytes.
//   node simulator/web/test/rise_shape_parity.mjs
// Same harness as fight_lab_parity.mjs: Yarden's lab values (test/fixtures/yarden_lab_6_12.json) on the lab side, the renderer at its
// defaults with only `rise_snap` 1 (as the simulator) and `rise_shape` set. Compared: shape 1 (ring only: rise.js colOn 0, ring.js
// ringOn 1) and shape 2 (both: colOn 1, ringOn 1) at the lab's ring defaults, for plain, festive and strong punches and a quick
// follow-up punch (the ring continues from the lit height), plus one set of non-default ring knobs (so a key wired to the wrong
// field fails), on the whole 180-LED strip at 30 fps, no dance under the punch. Tolerance 1/255 (the lab runs in f64, the
// renderer in f32). It also checks that shape 0 with ring knobs set is byte-identical to the renderer's defaults.
// A bug this still misses: how the ring reads on the real strip through the bridge's dither (a person on the rig, 7.12).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import * as punch from '../lab/effects/punch.js';
import * as flash from '../lab/effects/flash.js';
import * as rise from '../lab/effects/rise.js';
import * as ring from '../lab/effects/ring.js';
import { StripPipe } from '../lab/pipeline.js';
import { scorePunch } from '../js/scoring.js';
import { defaults } from '../js/config.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const dir = path.resolve(here, '../js/led-wasm');
const w = await import(path.join(dir, 'shadow_warrior_led_wasm.js'));
w.initSync({ module: fs.readFileSync(path.join(dir, 'shadow_warrior_led_wasm_bg.wasm')) });
const fixture = JSON.parse(fs.readFileSync(path.join(here, 'fixtures/yarden_lab_6_12.json'), 'utf8'));
const cfg = defaults(), N = 180, DT = 1 / 30, TOL = 1;
let bad = 0;
const check = (ok, msg) => { if (!ok) { bad++; console.log(`FAIL  ${msg}`); } else console.log(`ok    ${msg}`); };
const defs = (m) => Object.fromEntries(m.params.map((d) => [d.key, d.def]));

// the lab keys the renderer's ring_* keys mirror (a renamed lab param must fail here)
const RING_KEYS = { level: 'ring_level', thick: 'ring_thick', soft: 'ring_soft', trail: 'ring_trail', trailLevel: 'ring_trail_level', thickByPower: 'ring_thick_by_power', brightByPower: 'ring_bright_by_power', tint: 'ring_tint' };
const known = new Set(ring.params.map((p) => p.key));
for (const k of [...Object.keys(RING_KEYS), 'ringOn', 'height', 'upMs', 'downMs', 'fromPower', 'toPower', 'color']) assert.ok(known.has(k), `lab ring.js has no param '${k}' any more: update the port and this test`);
assert.ok(rise.params.some((p) => p.key === 'colOn'), 'lab rise.js has no colOn any more');
// the port follows the column: the lab's own range / height / seconds / colour must be at their "follow the column" defaults
const rd = defs(ring);
assert.deepEqual([rd.fromPower, rd.toPower, rd.height, rd.upMs, rd.downMs, rd.color], [0, 100, 1, 0, 0, '#ffffff'], 'ring.js defaults the port assumes');

const MODS = { flash, rise, ring };
const pipe = new StripPipe();
function harness(shape, ringOver = {}) {
  const P = {
    punch: { ...defs(punch), dance: 0, tier: 0, v2: 0, ...fixture.punch, ring: 1 },   // v2 = Punch v2 (7.12) is lab-only
    flash: { ...defs(flash), ...fixture.flash },
    rise: { ...defs(rise), ...fixture.rise, colOn: shape === 1 ? 0 : 1 },
    ring: { ...defs(ring), ringOn: shape >= 1 ? 1 : 0, ...ringOver },
  }, S = {};
  const mk = (base) => {
    const inp = { ...base };
    inp.paramsOf = (n) => P[n];
    inp.sub = (name, t, out, opts = {}) => {
      const m = MODS[name]; if (!m) return null;
      const si = { ...inp, opts, p: P[name], state: (S[name] ??= {}) };
      if (opts.probe && m.colour) return m.colour(t, si);
      m.render(t, si, out || new Float32Array(N * 3)); return null;
    };
    return inp;
  };
  return { P, frame: (t, base) => { const out = new Float32Array(N * 3), inp = mk(base); inp.p = P.punch; punch.render(t, inp, out); return out; } };
}
const newRenderer = (keys) => {
  const r = new w.LedRenderer(1, N, 'fight', 'inferno');
  r.set_punch_param('rise_snap', 1); r.set_punch_param('v2', 0); // the old punch: Punch v2 is the default since 8.12
  for (const [k, v] of Object.entries(keys)) assert.ok(r.set_punch_param(k, v), `the renderer knows led.punch_fx.${k} (run \`just wasm\` in brain-rs/ if not)`);
  r.set_fx_levels(1, 1, 1, 1, 0); r.set_fight_fx(3, false, 130); r.set_echo_style(1, 120);
  r.set_fight_table('x_heat_on', 0); // the rise alone, no heat ring (fight_lab_parity.mjs compares the ring of the effects table)
  r.render(DT);
  return r;
};
function fire(r, power) {
  const sc = scorePunch(cfg, power, 1);
  if (!sc.strong && sc.festive > 0) r.punch_festive(sc.intensity, sc.festive, false, 1); else r.punch_scored(sc.intensity, false, false, 1);
  if (sc.strong) r.accent('strong', sc.intensity, 1);
  return sc;
}
/** `script` ([[frame, power], ...]) through both chains: per frame the renderer's bytes, the lab's bytes, and whether the frame is on an f64/f32 edge. */
function both(shape, script, frames, ringOver = {}) {
  const keys = { rise_shape: shape, ...Object.fromEntries(Object.entries(ringOver).map(([k, v]) => [RING_KEYS[k], v])) };
  const r = newRenderer(keys), h = harness(shape, ringOver);
  let tf = Math.fround(Math.fround(DT) + Math.fround(DT)), pu = null, id = 0;
  const punches = [], out = [];
  for (let k = 1; k <= frames; k++) {
    const hit = script.find(([f]) => f === k);
    if (hit) { const sc = fire(r, hit[1]); pu = { id: ++id, t: tf, power: hit[1], intensity: sc.intensity, strong: sc.strong, festive: sc.festive }; punches.push(pu); }
    const a = r.render(DT), t = tf; tf = Math.fround(tf + Math.fround(DT));
    const inp = { n: N, dt: DT, t, punches: punches.slice(), accents: [], scene: fixture.scene, meter: null, col: 0, cols: 1, pipe, cfg };
    const b = h.frame(t, inp);
    const bytes = Uint8Array.from(b, (v) => Math.min(255, Math.round(v * 255)));
    const L = pu && flash.look({ ...inp, p: h.P.flash }, pu), edge = L ? [L.hold, ...L.echoes.flatMap((e) => [e.t0 - pu.t, e.t0 - pu.t + e.hold])] : [];
    const skip = pu && (edge.some((e) => Math.abs(t - pu.t - e) < 2e-3) || Math.abs(t - pu.t - (h.P.rise.fall ?? 1)) < 2e-3);
    out.push({ k, a, bytes, skip });
  }
  r.free();
  return out;
}
/** White-ish LEDs (all channels above 120, spread under 40): where the ring lights. */
const whiteLeds = (f) => { let n = 0; for (let i = 0; i < N; i++) { const [x, y, z] = [f[i * 3], f[i * 3 + 1], f[i * 3 + 2]]; if (Math.min(x, y, z) > 120 && Math.max(x, y, z) - Math.min(x, y, z) < 40) n++; } return n; };
function compare(label, shape, script, frames, ringOver = {}) {
  const fr = both(shape, script, frames, ringOver);
  let worst = 0, off = 0, total = 0, used = 0, ringFrames = 0;
  for (const f of fr) {
    if (f.skip) continue; used++;
    for (let i = 0; i < f.a.length; i++) { const d = Math.abs(f.a[i] - f.bytes[i]); worst = Math.max(worst, d); total++; if (d) off++; }
    // a ring frame: white LEDs, but not a whole-strip white flash
    const wl = whiteLeds(f.a); if (wl > 0 && wl < N / 2) ringFrames++;
  }
  check(worst <= TOL && ringFrames >= 4, `${label}: ${used} frames, ${ringFrames} with the white ring, worst diff ${worst}/255, ${off}/${total} bytes differ (tolerance ${TOL})`);
}

for (const shape of [1, 2]) {
  const s = shape === 1 ? 'shape 1 (ring only)' : 'shape 2 (column + ring)';
  compare(`${s}, power 30 (plain)`, shape, [[2, 30]], 70);
  compare(`${s}, power 55 (festive)`, shape, [[2, 55]], 70);
  compare(`${s}, power 80 (strong)`, shape, [[2, 80]], 70);
  compare(`${s}, power 95 (strong)`, shape, [[2, 95]], 70);
  compare(`${s}, two quick punches (the second continues the lit height)`, shape, [[2, 60], [9, 80]], 80);
  compare(`${s}, power 70, other ring knobs (thick 6, soft 0, trail 20, trail level 0.8, level 0.7, by power 1 / 0.6, tint 0.4)`, shape, [[2, 70]], 70,
    { thick: 6, soft: 0, trail: 20, trailLevel: 0.8, level: 0.7, thickByPower: 1, brightByPower: 0.6, tint: 0.4 });
}
// shape 0 with every ring knob set: byte-identical to the renderer's defaults (the knobs act only with a ring shape)
{
  const run = (keys) => { const r = newRenderer(keys); const out = []; for (let k = 0; k < 60; k++) { if (k === 1) fire(r, 95); if (k === 8) fire(r, 60); out.push(Array.from(r.render(DT))); } r.free(); return out; };
  const base = run({}), set = run({ rise_shape: 0, ring_thick: 9, ring_trail: 30, ring_level: 0.3, ring_tint: 1, flash_guard: 0, flash_guard_amp: 0.1, flash_guard_per_sec: 1 });
  check(base.every((f, k) => f.every((v, i) => v === set[k][i])), 'shape 0 + guard 0 with other ring / guard values: every byte as at the defaults');
  const ringOn = run({ rise_shape: 1 });
  check(ringOn.some((f, k) => f.some((v, i) => v !== base[k][i])), 'shape 1 changes the frames (the check above is not vacuous)');
}
console.log(bad ? `${bad} FAILED` : 'all ok'); process.exit(bad ? 1 : 0);
