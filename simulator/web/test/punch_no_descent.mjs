// "No descending light after a punch" (Yarden 8.12: "remove the descending light after a punch; only a rising light: a flash, then the ring that rises"),
// measured on the frames the simulator's BrainLeds renders BEFORE the bridge, with the DEFAULTS (config.js defaults(), no punch_fx key set: Punch v2 is
// the default punch since 8.12). The punch overlay of a frame = the frame of a run with the punch minus the frame of an identical run without it
// (same dt, same inputs, so the dance / ember / meter cancel). Per punch kind (weak 30, medium 55, strong 90, strong 100, combo = 5th punch of a streak,
// on the beat) at 240 fps on a dark strip, from the end of the flash on:
//   leading edge = the highest LED whose overlay is above 0.06; centroid = the overlay-weighted mean LED index (overlay above 0.02).
// Checked: with defaults Punch v2 is on; every kind, the on-the-beat punch too (v2_beat_win defaults to 0 since 9.12): after the flash the leading edge and the centroid never move down (more than 1 LED /
// 1.5 LED of a fading tail's rounding) until the overlay is gone; no whole-strip frame later than the flash window (no echo); the old look (switch 0) DOES
// descend by this measure (the measure can fail). The beat kind's second ring (starts at the top, travels DOWN) only comes back with v2_beat_win > 0 (checked), and what the dance does after its kick is reported.
//   node simulator/web/test/punch_no_descent.mjs
// A bug this still misses: the bridge's gamma / dither and WLED (punch_no_descent_e2e.mjs measures the bytes at a fake WLED sink), and punches that land
// while a previous overlay is still alive (overlays of two punches add up: only single punches are measured, and the two-punch case is in punch_v2_measure.mjs).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { scorePunch } from '../js/scoring.js';
import { defaults } from '../js/config.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const dir = path.join(here, '../js/led-wasm');
const w = await import(path.join(dir, 'shadow_warrior_led_wasm.js'));
w.initSync({ module: fs.readFileSync(path.join(dir, 'shadow_warrior_led_wasm_bg.wasm')) });
const realFetch = globalThis.fetch;
globalThis.fetch = async (u) => { const s = String(u); if (s.startsWith('file:')) return new Response(fs.readFileSync(new URL(s)), { headers: { 'content-type': 'application/wasm' } }); throw new Error('no network'); };
const { BrainLeds } = await import('../js/brainleds.js');
const { ArenaState } = await import('../js/state_machine.js');
globalThis.fetch = realFetch;

const N = 180, FPS = 240, DT = 1 / FPS;
let bad = 0;
const check = (ok, msg) => { if (!ok) { bad++; console.log(`FAIL  ${msg}`); } else console.log(`ok    ${msg}`); };
const info = (msg) => console.log(`info  ${msg}`);
const lum = (f, i) => Math.max(f[i * 3], f[i * 3 + 1], f[i * 3 + 2]);

const cfg0 = defaults();
check(cfg0.punch_fx_v2 === 1 && !('punch_fx' in cfg0 && cfg0.punch_fx && 'v2' in cfg0.punch_fx), 'defaults(): punch_fx_v2 is 1 and nothing else sets it');

/** One run: `script` [[ms, power, {beat}]] on a fresh BrainLeds with `cfg`; returns column 2's frames (one per 1/240 s) and the flash_active flags. */
function run(cfg, script, secs, { punches = true, song = null, v2 = null } = {}) {
  const b = new BrainLeds({ ...cfg }); b.pin = 'inferno'; b.gate.fightstart = false; b.enter(ArenaState.Fight, N);
  if (!song) b.beatOn = false;
  else { b.beatGrids = song.beats; b.music = () => ({ file: song.file, t: song.t0 + b.__t }); }
  if (v2 != null) b.r.set_punch_param('v2', v2);
  const beatAt = new Set(script.filter(([, , o]) => o?.beat).map(([ms]) => ms));
  const rig = { n: N, cols: Array.from({ length: 5 }, () => new Float32Array(N * 3)) }, out = [], flash = [];
  b.__t = 0;
  for (let k = 1; k <= Math.round(secs * FPS); k++) {
    b.__t += DT;
    if (punches) for (const [ms, power] of script) if (Math.round(ms * FPS / 1000) + 1 === k) {
      if (beatAt.has(ms)) b.beatDistanceMs = () => 10; else b.beatDistanceMs = () => 400;
      b.punch(power, scorePunch(cfg, power, 1));
    }
    b.render(DT, rig, 0, 1000); out.push(Float32Array.from(rig.cols[2])); flash.push(b.r.flash_active());
  }
  return { out, flash, on: b.r.punch_v2_on() };
}

/** Overlay metrics per frame. */
function overlay(withP, without, thEdge = 0.06, thC = 0.02) {
  return withP.map((f, k) => {
    let mass = 0, mom = 0, edge = -1, covered = 0;
    for (let i = 0; i < N; i++) {
      const o = Math.max(0, lum(f, i) - lum(without[k], i));
      if (o > thC) { mass += o; mom += o * i; }
      if (o > thEdge) edge = i;
      if (o > 0.05) covered++;
    }
    return { mass, centroid: mass > 0 ? mom / mass : -1, edge, covered };
  });
}

/** From the first frame after the flash (the flash's last covered frame + 1) to the last frame with overlay mass: the largest downward step of the edge and the centroid (LEDs, against the running max). */
function descent(m, flashEndK) {
  let maxEdge = -1, maxCen = -1, dEdge = 0, dCen = 0, last = -1;
  for (let k = flashEndK + 1; k < m.length; k++) {
    if (m[k].mass < 0.5) continue; // nothing of the punch left on the strip (a faded tail)
    last = k;
    if (m[k].edge >= 0) { dEdge = Math.max(dEdge, maxEdge - m[k].edge); maxEdge = Math.max(maxEdge, m[k].edge); }
    if (m[k].centroid >= 0) { dCen = Math.max(dCen, maxCen - m[k].centroid); maxCen = Math.max(maxCen, m[k].centroid); }
  }
  return { dEdge, dCen, endK: last, maxEdge };
}

const P0 = 100; // ms: the punch (the first of each script)
const KINDS = [
  ['weak 30', [[P0, 30]], true], ['medium 55', [[P0, 55]], true], ['strong 90', [[P0, 90]], true], ['strong 100', [[P0, 100]], true],
  ['combo (5th punch of a streak, 55)', [0, 1, 2, 3, 4].map((k) => [P0 + 250 * k, 55]), true],
  ['on the beat 80', [[P0, 80, { beat: true }]], true],
];
const TOL_EDGE = 1, TOL_CEN = 1.5;
const res = {};
for (const [name, script, strict] of KINDS) {
  const secs = script.at(-1)[0] / 1000 + 2.2, lastMs = script.at(-1)[0];
  const A = run(cfg0, script, secs), B = run(cfg0, script.slice(0, -1), secs); // B: the same without the last punch (a combo's earlier punches cancel)
  check(A.on, `${name}: the renderer has Punch v2 on with the defaults`);
  const m = overlay(A.out, B.out);
  const pre = m.slice(0, Math.round(lastMs * FPS / 1000)).reduce((a, x) => a + x.mass, 0);
  check(pre === 0, `${name}: the runs with and without the (last) punch are identical before it (overlay mass ${pre.toFixed(3)})`);
  // the flash of the last punch: frames from it where the strip is covered; the flash is over at the first uncovered frame after it
  const k0 = Math.round(lastMs * FPS / 1000) + 1;
  let ke = k0; while (ke < m.length && m[ke].covered >= 0.9 * N) ke++;
  const flashMs = (ke - k0) * 1000 / FPS;
  // echoes: no whole-strip frame later than 150 ms after the (last) punch
  const late = m.slice(k0 + Math.round(0.15 * FPS)).filter((x) => x.covered >= 0.9 * N).length;
  const d = descent(m, ke);
  res[name] = { d, flashMs, late };
  const msg = `${name}: flash ${flashMs.toFixed(0)} ms, then the overlay (edge ${d.maxEdge}, until ${((d.endK - k0) * 1000 / FPS).toFixed(0)} ms after the punch) moves down by at most ${d.dEdge} LED (edge) / ${d.dCen.toFixed(2)} LED (centroid); whole-strip frames after 150 ms: ${late}`;
  if (strict) check(d.dEdge <= TOL_EDGE && d.dCen <= TOL_CEN && late === 0, msg + (d.endK <= ke + 5 ? ' (nothing is left after the flash: no ring for this kind)' : ''));
  else info(msg);
}
// the beat kind (a punch within v2_beat_win of a beat): off by default since 9.12 (v2_beat_win 0), so an on-beat punch is the same picture as the same punch off the beat;
// with the window set back to 60 the second ring DOWN from the top returns (the tunable still works, and the measure sees it)
{
  const on = run(cfg0, [[P0, 80, { beat: true }]], 2.3), offb = run(cfg0, [[P0, 80]], 2.3);
  check(on.out.every((f, k) => f.every((v, i) => v === offb.out[k][i])), 'on the beat 80 renders frame for frame like 80 off the beat (default v2_beat_win 0)');
  const c = { ...cfg0, punch_fx: { v2_beat_win: 60 } }; const script = [[P0, 80, { beat: true }]];
  const A = run(c, script, 2.3), B = run(c, script, 2.3, { punches: false }); const m = overlay(A.out, B.out); const k0 = Math.round(P0 * FPS / 1000) + 1; let ke = k0; while (ke < m.length && m[ke].covered >= 0.9 * N) ke++;
  const d = descent(m, ke);
  check(d.dEdge > 5, `v2_beat_win 60 brings the beat kind (second ring down from the top) back: the edge moves down ${d.dEdge} LED (so the measure is not vacuous for it)`);
}
// the measure can fail: the old look (switch 0) descends (its rise column falls back, its echoes flash again)
{
  const script = [[P0, 90]], secs = 2.5;
  const A = run(cfg0, script, secs, { v2: 0 }), B = run(cfg0, script, secs, { punches: false, v2: 0 });
  const m = overlay(A.out, B.out), k0 = Math.round(P0 * FPS / 1000) + 1; let ke = k0; while (ke < m.length && m[ke].covered >= 0.9 * N) ke++;
  const d = descent(m, ke), late = m.slice(k0 + Math.round(0.15 * FPS)).filter((x) => x.covered >= 0.9 * N).length;
  check(!A.on && (d.dEdge > 5 || late > 0), `the old look (v2 0) is caught by the same measure: edge moves down ${d.dEdge} LED, ${late} whole-strip echo frames after 150 ms (so the measure is not vacuous)`);
}
// with the sim's real beat layer and a song. In the real dance the punch changes more than the ring: the dance's reach and brightness follow the activity (punchReach, the
// meter: they grow with punching and relax over ~1.5 s) and the kick (300 ms taller and brighter, then back). Those relax, they do not travel; reported below, not
// asserted. The ring itself is the near-white thin run the punch adds (min channel > 0.5, spread < 0.25 in the punch frame, not near-white in the run without it) with
// the kick off (v2_kick_size 0, so the kicked dance does not whiten): its top LED must never move down after the flash.
{
  const beats = JSON.parse(fs.readFileSync(path.join(here, '../../../music/beats.json'), 'utf8')), file = Object.keys(beats)[0];
  const song = { beats, file, t0: 20 };
  const white = (f, i) => { const hi = Math.max(f[i * 3], f[i * 3 + 1], f[i * 3 + 2]), lo = Math.min(f[i * 3], f[i * 3 + 1], f[i * 3 + 2]); return lo > 0.5 && hi - lo < 0.25; };
  const ringTop = (f, g) => { let t = -1; for (let i = 0; i < N; i++) if (white(f, i) && !white(g, i)) t = i; return t; };
  const noKick = { ...cfg0, punch_fx: { v2_kick_size: 0 } };
  for (const [name, script] of KINDS.filter(([, , strict]) => strict).filter(([n]) => !/weak|combo/.test(n))) {
    const lastMs = script.at(-1)[0], secs = lastMs / 1000 + 2.2;
    const A = run(noKick, script, secs, { song }), B = run(noKick, script.slice(0, -1), secs, { song });
    const k0 = Math.round(lastMs * FPS / 1000) + 1, ke = k0 + Math.round(0.095 * FPS); // the flash is hold 60 + fade 30 ms (a bright dance hides it from the overlay test, so the window is by time)
    let top = -1, down = 0, seen = 0;
    for (let k = ke + 1; k < A.out.length; k++) { const t = ringTop(A.out[k], B.out[k]); if (t < 0) continue; seen++; if (t < top) down = Math.max(down, top - t); top = Math.max(top, t); }
    check(seen > 10 && down <= 1, `${name}, real beat layer + song: the white ring's top LED never moves down after the flash (${seen} frames with a ring, top LED ${top}, largest downward step ${down} LED)`);
  }
  const A = run(cfg0, [[P0, 90]], 2.2, { song }), B = run(cfg0, [], 2.2, { song });
  const m = overlay(A.out, B.out), k0 = Math.round(P0 * FPS / 1000) + 1; let ke = k0; while (ke < m.length && m[ke].covered >= 0.9 * N) ke++;
  const d = descent(m, ke);
  info(`strong 90 with the beat layer, default kick: the whole difference to a run without the punch (ring + the dance's kick and activity boost, which relax over 0.3..1.5 s) has its edge move down by up to ${d.dEdge} LED, centroid ${d.dCen.toFixed(1)} LED: the dance returning to its normal size, not a travelling light`);
}
console.log(bad ? `${bad} FAILED` : 'all ok'); process.exit(bad ? 1 : 0);
