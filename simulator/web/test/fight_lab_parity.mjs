// Yarden's lab values (6.12, test/fixtures/yarden_lab_6_12.json) in the game: the lab's side B (proto JS, lab/effects/flash.js, rise.js, punch.js with his
// saved params over the lab defaults) against the Rust renderer (wasm, at its DEFAULTS: nothing set), frame by frame, bytes.
//   node simulator/web/test/fight_lab_parity.mjs
// What is compared: one punch of power 30 (plain), 55 and 72 (festive), 80 and 95 (strong), on the 5 columns' column 0 at 30 fps, 180 LEDs, no dance under
// the punch: the whole strip each frame (flash takeover, echoes, the rise's solid snapped run, the timing segment), plus two quick punches (interrupt
// and continue), plus his facts. Tolerance: 1/255 (every frame measured so far is byte-identical, 0 differ): the lab runs in f64, the renderer in
// f32, so a value on a rounding edge may land one byte apart, and a colour on a duty-level edge may snap to the neighbouring level.
// Frames on an edge of the flash or an echo are skipped like punch_check.mjs does (the lab's frame times are f64, the renderer's f32: a frame exactly on
// t0 + hold may fall on either side). The heat ring of the effects table is compared in its own block (colour, timing, gate), with the ring switched
// off in the base comparison because the lab's tierfx needs the lab's accent bookkeeping (lab/test/fight_fx_check.mjs compares that against the game).
// A bug this still misses: how it reads on the real strip through the bridge's dither (lab/test/wire checks, a person on the rig).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import * as punch from '../lab/effects/punch.js';
import * as flash from '../lab/effects/flash.js';
import * as rise from '../lab/effects/rise.js';
import * as tierfx from '../lab/effects/tierfx.js';
import { sceneCols } from '../lab/fightfx.js';
import { StripPipe } from '../lab/pipeline.js';
import { scorePunch } from '../js/scoring.js';
import { defaults } from '../js/config.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const dir = path.resolve(here, '../js/led-wasm');
const w = await import(path.join(dir, 'shadow_warrior_led_wasm.js'));
w.initSync({ module: fs.readFileSync(path.join(dir, 'shadow_warrior_led_wasm_bg.wasm')) });
// The lab snaps the rise to the strip's duty levels; the renderer's default is the plain colour (the brain on a station), the sim's BrainLeds turns it on.
// Punch v2 (the default since 8.12) is off here: this test compares the old punch with the lab's old punch.
const snapped = (r) => { r.set_punch_param('rise_snap', 1); r.set_punch_param('v2', 0); return r; };
assert.ok(typeof w.LedRenderer.prototype.set_fight_table === 'function', 'the committed led-wasm build is older than the punch look knobs (brain-rs/led-wasm/src/punch_look.rs): run `just wasm` in brain-rs/');
const fixture = JSON.parse(fs.readFileSync(path.join(here, 'fixtures/yarden_lab_6_12.json'), 'utf8'));
const cfg = defaults(), N = 180, DT = 1 / 30;
let bad = 0;
const check = (ok, msg) => { if (!ok) { bad++; console.log(`FAIL  ${msg}`); } else console.log(`ok    ${msg}`); };
const defs = (m) => Object.fromEntries(m.params.map((d) => [d.key, d.def]));

// his keys must exist in the lab modules (a renamed lab param must fail here, not silently fall back to a default)
for (const [mod, name] of [[flash, 'flash'], [rise, 'rise']]) {
  const known = new Set(mod.params.map((p) => p.key));
  for (const k of Object.keys(fixture[name])) assert.ok(known.has(k), `lab ${name}.js has no param '${k}' any more (his saved key): update the fixture and the game`);
}
const knownPunch = new Set(punch.params.map((p) => p.key));
for (const k of Object.keys(fixture.punch)) assert.ok(knownPunch.has(k), `lab punch.js has no param '${k}' any more`);
assert.equal(cfg.energy_top_cost, fixture.game.energy_top_cost, 'the game default is his energy_top_cost');

const MODS = { flash, rise, tierfx };
const pipe = new StripPipe();
function harness(ring = false) {
  const P = { punch: { ...defs(punch), dance: 0, tier: 0, v2: 0, ...fixture.punch }   /* v2 = Punch v2 (7.12) is lab-only: the game's punch is the old composition */, flash: { ...defs(flash), ...fixture.flash }, rise: { ...defs(rise), ...fixture.rise }, tierfx: { ...defs(tierfx) } }, S = {};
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
const newRenderer = (ring = false) => {
  const r = snapped(new w.LedRenderer(1, N, 'fight', 'inferno'));
  r.set_fx_levels(1, 1, 1, 1, 0); r.set_fight_fx(3, false, 130); r.set_echo_style(1, 120); // BrainLeds.pushFx at the Controls defaults; every look knob stays at its default
  if (!ring) r.set_fight_table('x_heat_on', 0); // the base comparison has no ring; the ring has its own block
  r.render(DT);
  return r;
};
function fire(r, power) {
  const sc = scorePunch(cfg, power, 1);
  if (!sc.strong && sc.festive > 0) r.punch_festive(sc.intensity, sc.festive, false, 1); else r.punch_scored(sc.intensity, false, false, 1);
  if (sc.strong) r.accent('strong', sc.intensity, 1);
  return sc;
}
/** Run `script` ([[frame, power], ...]) through both chains; returns the per-frame byte diffs and the frames. */
function both(script, frames = 70, ring = false) {
  const r = newRenderer(ring), h = harness(ring);
  const accents = []; let ringState;
  let tf = Math.fround(Math.fround(DT) + Math.fround(DT)), pu = null, id = 0;
  const punches = [], out = [];
  for (let k = 1; k <= frames; k++) {
    const hit = script.find(([f]) => f === k);
    if (hit) { const sc = fire(r, hit[1]); pu = { id: ++id, t: tf, power: hit[1], intensity: sc.intensity, strong: sc.strong, festive: sc.festive }; punches.push(pu);
      // the table's row, as the lab's FightState.punch hands it to tierfx (his only row: heat, power 75..100, scene colour)
      if (ring && hit[1] >= 75) accents.push({ id: accents.length + 1 + (sc.strong ? punches.length : 0), t: tf, preset: 'inferno', tier: 'hook', kind: 1, power: sc.intensity, gain: 0.6, cols: sceneCols('heat', fixture.scene) }); }
    const a = r.render(DT), t = tf; tf = Math.fround(tf + Math.fround(DT));
    const inp = { n: N, dt: DT, t, punches: punches.slice(), accents, scene: fixture.scene, meter: null, col: 0, cols: 1, pipe, cfg };
    const b = h.frame(t, inp);
    if (ring) {
      // the table's effects added over everything, tierfx run EVERY frame like the game's accent layer. (lab punch.js calls tierfx only after its flash takeover,
      // so inside the lab's whole-punch composition the ring starts one flash length (130 ms) later than in the game: the game keeps its own timing, "the accent
      // waits for the top of the rise", and the lab's punch.js should call tierfx during the flash too.)
      const x = new Float32Array(N * 3);
      tierfx.render(t, { ...inp, p: h.P.tierfx, state: (ringState ??= {}) }, x);
      for (let i = 0; i < b.length; i++) b[i] = Math.min(1, b[i] + Math.min(1, x[i]) * h.P.tierfx.gain);
    }
    const bytes = Uint8Array.from(b, (v) => Math.min(255, Math.round(v * 255)));
    // a frame on an edge of the flash / an echo: f64 vs f32 frame times may fall on either side
    const L = pu && flash.look({ ...inp, p: h.P.flash }, pu), edge = L ? [L.hold, ...L.echoes.flatMap((e) => [e.t0 - pu.t, e.t0 - pu.t + e.hold])] : [];
    // the segment reaches LED 0 `fall` s after the hit: the frame on that edge is the same f64 vs f32 coin toss
    const skip = pu && (edge.some((e) => Math.abs(t - pu.t - e) < 2e-3) || Math.abs(t - pu.t - (h.P.rise.fall ?? 1)) < 2e-3);
    out.push({ k, t, a, bytes, skip });
  }
  r.free();
  return out;
}
function compare(label, script, frames, tol, ring = false) {
  const fr = both(script, frames, ring);
  let worst = 0, off = 0, total = 0, lit = 0, used = 0;
  for (const f of fr) {
    if (f.skip) continue; used++;
    for (let i = 0; i < f.a.length; i++) { const d = Math.abs(f.a[i] - f.bytes[i]); worst = Math.max(worst, d); total++; if (d) off++; if (f.a[i] > 20) lit++; }
  }
  check(worst <= tol && lit > 300, `${label}: ${used} frames, ${lit} lit bytes, worst diff ${worst}/255, ${off}/${total} bytes differ (tolerance ${tol})`);
  return fr;
}
const TOL = 1;
compare('power 30 (plain)', [[2, 30]], 70, TOL);
compare('power 55 (festive 0.43: echo near the scene colour, not cyan)', [[2, 55]], 70, TOL);
compare('power 72 (festive 0.91: echoes turn cyan)', [[2, 72]], 70, TOL);
compare('power 80 (strong: white flash, cyan echoes, no sparks)', [[2, 80]], 70, TOL);
const f95 = compare('power 95 (strong)', [[2, 95]], 70, TOL);
compare('power 95 with his heat ring (tierfx accent vs the table row, scene hue 6)', [[2, 95]], 70, TOL, true);
compare('power 80 with the ring', [[2, 80]], 70, TOL, true);
compare('power 60 with the ring row on: no ring (below 75)', [[2, 60]], 70, TOL, true);
compare('two quick punches (the second interrupts, the rise continues)', [[2, 60], [9, 80]], 80, TOL);

// ---- his facts, read from the game's own frames
{
  const r = newRenderer(); fire(r, 95);
  const fr = Array.from({ length: 40 }, () => r.render(DT));
  const px = (f, i) => [f[i * 3], f[i * 3 + 1], f[i * 3 + 2]];
  check([0, 1].every((k) => fr[k].every((v) => v === 255)), 'strong punch: the impact flash (frames 0-1, 0..33 ms) is pure white on every LED (strongWhite 1, flashColor #ffffff)');
  // a column of one colour from LED 0 to its head: every lit LED of one frame is the same byte triple
  let solid = 0, scene = 0;
  for (let k = 5; k < 12; k++) { // the rise frames (after them an echo covers the strip)
    const f = fr[k], c = px(f, 0); let top = 0; while (top + 1 < N && px(f, top + 1).every((v, j) => v === c[j])) top++;
    if (top > 5) { solid++; if (c[0] > c[1] + 25 && c[1] >= c[2] && c[0] > 60) scene++; }
  }
  check(solid >= 6 && scene === solid, `the rise is one solid run in the scene's own red-orange (no magenta, no cyan): ${solid} solid frames, ${scene} scene-coloured`);
  // his strongOn 0 on the rise: no spark pixel anywhere after the run
  let spark = 0; for (let k = 5; k < 30; k++) { const f = fr[k]; const on = (i) => i >= 0 && i < N && (f[i * 3] + f[i * 3 + 1] + f[i * 3 + 2]) > 90; for (let i = 1; i < N - 1; i++) if (on(i) && !on(i - 1) && !on(i + 1)) spark++; }
  check(spark === 0, `power 95: no spark pixels (the rise has no strong class): ${spark}`);
  // echoes: cyan-only light added at t = 0.065 + 0.2 e (frames 3 at 0.265 s, 8 at 0.465 s, 12-13 at 0.665 s), the rest of the strip not red-white
  const cyanFrames = fr.map((f, k) => [k, f]).filter(([k, f]) => k >= 4 && Array.from({ length: N }, (_, i) => i).some((i) => f[i * 3] < 30 && f[i * 3 + 2] > 150 && f[i * 3 + 1] > 120));
  check(cyanFrames.length >= 3, `the strong echoes are cyan light over the frame (seen in ${cyanFrames.length} frames after the flash)`);
  r.free();
}
// medium punch: the echo colour (the lab's own look(), which the frames above prove the game equals) stays warm at 55 and is cyan near 75 (festive^4)
{
  const h = harness();
  const echo = (power) => { const sc = scorePunch(cfg, power, 1), pu = { id: 1, t: 0, power, intensity: sc.intensity, strong: sc.strong, festive: sc.festive }; return flash.look({ n: N, scene: fixture.scene, punches: [pu], p: h.P.flash, cfg }, pu).echoes[0].color; };
  const c55 = echo(55), c72 = echo(72);
  check(c55[0] > c55[2] + 0.3, `power 55: the first echo stays near the scene colour (rgb ${c55.map((v) => v.toFixed(2))})`);
  check(c72[2] > c72[0] + 0.1, `power 72: the first echo has turned toward cyan (rgb ${c72.map((v) => v.toFixed(2))})`);
}
// the heat ring of the effects table (the only row he switched on): power 75..100 at any dance fill, the first strong punch, scene colour hue 6 (+12)
{
  const frames = (power, fill) => { const r = snapped(new w.LedRenderer(1, N, 'fight', 'inferno')); r.set_fx_levels(1, 1, 1, 1, 0); r.set_fight_fx(0, false, 130); r.render(DT); fire(r, power); const out = Array.from({ length: 40 }, () => r.render(DT)); r.free(); return out; };
  const off = (power) => { const r = snapped(new w.LedRenderer(1, N, 'fight', 'inferno')); r.set_fx_levels(1, 1, 1, 1, 0); r.set_fight_fx(0, false, 130); r.set_fight_table('x_heat_on', 0); r.render(DT); fire(r, power); const out = Array.from({ length: 40 }, () => r.render(DT)); r.free(); return out; };
  const differ = (a, b) => a.filter((f, k) => f.some((v, i) => v !== b[k][i])).length;
  check(differ(frames(74, 0), off(74)) === 0, 'heat ring: power 74 adds nothing (his row starts at 75)');
  const d80 = differ(frames(80, 0), off(80));
  check(d80 >= 5, `heat ring: the first power-80 punch adds a ring at once, no 4 s of punching first (${d80} frames differ)`);
  assert.ok(true);
}
check(f95.length > 0, 'ran');
console.log(bad ? `${bad} FAILED` : 'all ok'); process.exit(bad ? 1 : 0);
