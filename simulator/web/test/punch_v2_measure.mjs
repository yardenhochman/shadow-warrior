// Independent measurement of Punch v2 (docs/LEDS.md "Punch v2") on the GAME's frames, side by side with the lab JS (lab/effects/punch.js renderV2), with
// metric definitions written here (not taken from the builder's tests) and, for the strong punch, the game host's own call sequence:
//   node simulator/web/test/punch_v2_measure.mjs
// Per kind (weak 30, medium 55, strong 90, on the beat 80, combo = 5th of a streak) on a dark strip at 240 fps, game (a) as the brain calls it
// (punch_scored(strong flag) + accent 'strong') and (b) as the sim's BrainLeds.punch calls it (the real BrainLeds class, no beat layer), against the lab:
//   cover ms (>= 90 % of the LEDs above 0.05), longest cover run, peak flash (median level over the covered frames), downward moves after the rise (top lit
//   LED / brightest LED of the ring), echo flashes (separate covered runs after the first), two strong punches 50 ms apart.
// Checks: (a) equals the lab within 1 ms / 0.02 on every number; (b) the sim's strong punch is a STRONG punch (peak level, ring) — fails while BrainLeds.punch
// reports a strong-tier punch with strong = false.
// A bug this still misses: the beat layer's real dance (see the e2e); the wire gamma / dither of the bridge.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as punch from '../lab/effects/punch.js';
import * as flashMod from '../lab/effects/flash.js';
import * as V2 from '../lab/punchv2.js';
import { scorePunch } from '../js/scoring.js';
import { defaults } from '../js/config.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const dir = path.join(here, '../js/led-wasm');
const w = await import(path.join(dir, 'shadow_warrior_led_wasm.js'));
w.initSync({ module: fs.readFileSync(path.join(dir, 'shadow_warrior_led_wasm_bg.wasm')) });
const cfg = defaults(), N = 180, FPS = 240, DT = 1 / FPS;
let bad = 0;
const check = (ok, msg) => { if (!ok) { bad++; console.log(`FAIL  ${msg}`); } else console.log(`ok    ${msg}`); };
const info = (msg) => console.log(`info  ${msg}`);
const lum = (f, i) => Math.max(f[i * 3], f[i * 3 + 1], f[i * 3 + 2]);
const cov = (f) => { let k = 0; for (let i = 0; i < N; i++) if (lum(f, i) > 0.05) k++; return k >= 0.9 * N; };
const median = (f) => { const a = Array.from({ length: N }, (_, i) => lum(f, i)).sort((x, y) => x - y); return a[N >> 1]; };
const topLit = (f, th) => { let t = -1; for (let i = 0; i < N; i++) if (lum(f, i) > th) t = i; return t; };
const headOf = (f) => { let h = 0, m = -1; for (let i = 0; i < N; i++) if (lum(f, i) > m) { m = lum(f, i); h = i; } return h; };

function metrics(frames, startFrame) {
  const covered = frames.map(cov);
  let runs = [], cur = 0;
  covered.forEach((c, k) => { if (c) cur++; else { if (cur) runs.push(cur); cur = 0; } }); if (cur) runs.push(cur);
  const coverFrames = covered.filter(Boolean).length;
  let peak = 0; frames.forEach((f, k) => { if (covered[k]) peak = Math.max(peak, median(f)); });
  // after the flash: the top lit LED and the ring head never move down (frames brighter than 0.12 only)
  let top = -1, down = 0, head = -1, headDown = 0;
  frames.forEach((f, k) => {
    if (k < startFrame + Math.round(0.1 * FPS)) return;
    const pk = Math.max(...f); if (pk < 0.12) return;
    const t = topLit(f, 0.3 * pk); if (t < top) down++; top = Math.max(top, t);
    const h = headOf(f); if (h < head - 1) headDown++; head = Math.max(head, h);
  });
  return { coverMs: coverFrames * DT * 1000, longest: Math.max(0, ...runs) * DT * 1000, runs: runs.length, peak, down, headDown, top };
}

/** The lab's frames for a script [[ms, power, {beat}]] at 240 fps, dark strip, no dance. */
function lab(script, frames) {
  const dflt = Object.fromEntries(punch.params.map((d) => [d.key, d.def])), P = { ...dflt, dance: 0, v2: 1, tier: 0 };
  const punches = [], out = []; let prev = null, tf = 0, id = 0;
  for (let k = 1; k <= frames; k++) {
    tf = Math.fround(tf + Math.fround(DT));
    for (const [ms, power, o = {}] of script.filter(([ms]) => Math.round(ms * FPS / 1000) + 1 === k)) {
      const sc = scorePunch(cfg, power, 1), streak = V2.streakOf(prev, tf, P.v2ComboGap); prev = { t: tf, streak };
      punches.push({ id: ++id, t: tf, power, intensity: sc.intensity, strong: sc.strong, festive: sc.festive, streak, onBeat: !!o.beat });
    }
    const f = new Float32Array(N * 3);
    punch.render(tf, { n: N, dt: DT, t: tf, punches, scene: 'inferno', col: 0, cols: 1, opts: {}, fight: { background: 0 }, accents: [], p: P, state: (lab.S ??= {}), paramsOf: (n) => (n === 'punch' ? P : n === 'flash' ? Object.fromEntries(flashMod.params.map((d) => [d.key, d.def])) : {}), sub: () => null }, f);
    out.push(f);
  }
  lab.S = undefined;
  return out;
}
/** The game's frames, brain-style (punch_scored with the strong flag + the strong accent) or sim-style (the real BrainLeds class). */
function game(script, frames, rise = 0) {
  const r = new w.LedRenderer(1, N, 'fight', 'inferno'); r.set_fx_levels(1, 1, 1, 1, 0); r.set_fight_fx(3, false, 130); r.set_echo_style(1, 120); r.set_punch_param('rise_snap', 1);
  r.set_fight_table('x_heat_on', 0); r.set_punch_param('v2', 1); r.set_punch_param('v2_beat_win', 60); /* lab side onBeat is given; 7.12 window, default 0 since 9.12 */ if (rise) r.set_punch_param('rise_shape', rise);
  const out = [];
  for (let k = 1; k <= frames; k++) {
    for (const [, power, o = {}] of script.filter(([ms]) => Math.round(ms * FPS / 1000) + 1 === k)) {
      const sc = scorePunch(cfg, power, 1); r.set_beat_ms(o.beat ? 10 : -1);
      if (!sc.strong && sc.festive > 0) r.punch_festive(sc.intensity, sc.festive, false, 1); else r.punch_scored(sc.intensity, sc.strong, false, 1);
      if (sc.strong) r.accent('strong', sc.intensity, 1);
    }
    out.push(Float32Array.from(r.render(DT), (x) => x / 255));
  }
  r.free();
  return out;
}
// the sim's host class, loaded the way the page loads it (wasm through fetch)
const realFetch = globalThis.fetch;
globalThis.fetch = async (u) => { const s = String(u); if (s.startsWith('file:')) return new Response(fs.readFileSync(new URL(s)), { headers: { 'content-type': 'application/wasm' } }); throw new Error('no network'); };
const { BrainLeds } = await import('../js/brainleds.js');
const { ArenaState } = await import('../js/state_machine.js');
globalThis.fetch = realFetch;
function sim(script, frames) {
  const b = new BrainLeds({ ...defaults(), punch_fx_v2: 1 }); b.pin = 'inferno'; b.beatOn = false; b.gate.fightstart = false; b.enter(ArenaState.Fight, N);
  const rig = { n: N, cols: Array.from({ length: 5 }, () => new Float32Array(N * 3)) }, out = [];
  for (let k = 1; k <= frames; k++) {
    for (const [, power] of script.filter(([ms]) => Math.round(ms * FPS / 1000) + 1 === k)) b.punch(power, scorePunch(cfg, power, 1));
    b.render(DT, rig, 0, 1000); out.push(Float32Array.from(rig.cols[2]));
  }
  return out;
}
const fmt = (m) => `cover ${m.coverMs.toFixed(0)} ms (longest ${m.longest.toFixed(0)}, ${m.runs} runs), peak ${m.peak.toFixed(2)}, down ${m.down}/${m.headDown}`;
const CASES = [
  ['weak 30', [[100, 30]]], ['medium 55', [[100, 55]]], ['strong 90', [[100, 90]]], ['strong 100', [[100, 100]]], ['on the beat 80', [[100, 80, { beat: true }]]],
  ['combo (5th of a streak, 55)', [0, 1, 2, 3, 4].map((k) => [100 + 250 * k, 55])],
  ['two strong 50 ms apart', [[100, 90], [150, 95]]],
];
const R = {};
for (const [name, script] of CASES) {
  const frames = Math.round(((script.at(-1)[0]) / 1000 + 2) * FPS), start = Math.round(script.at(-1)[0] / 1000 * FPS);
  const L = metrics(lab(script, frames), start), G = metrics(game(script, frames), start), G2 = metrics(game(script, frames, 2), start);
  R[name] = { L, G };
  info(`${name}: lab ${fmt(L)}`); info(`${name}: game ${fmt(G)}`); info(`${name}: game rise_shape 2 ${fmt(G2)}`);
  const same = Math.abs(L.coverMs - G.coverMs) <= 1 && Math.abs(L.peak - G.peak) <= 0.02 && L.down === G.down && L.runs === G.runs;
  check(same, `${name}: game (brain call order) = lab on cover / peak / downward moves / flash count`);
  check(JSON.stringify(G) === JSON.stringify(G2), `${name}: rise_shape 2 changes nothing under v2`);
}
// the sim host, a strong punch: must be the strong kind
for (const [name, script] of CASES.filter(([n]) => /strong/.test(n) && !/two/.test(n))) {
  const frames = Math.round(((script.at(-1)[0]) / 1000 + 2) * FPS), start = Math.round(script.at(-1)[0] / 1000 * FPS);
  const S = metrics(sim(script, frames), start), G = R[name].G;
  info(`${name}: sim BrainLeds ${fmt(S)}`);
  check(Math.abs(S.peak - G.peak) <= 0.02 && Math.abs(S.coverMs - G.coverMs) <= 1, `${name}: the sim's BrainLeds.punch gives the same punch as the brain's call order (peak ${S.peak.toFixed(2)} vs ${G.peak.toFixed(2)})`);
}

// ================================================================ hard combo at a full meter with the sim's real beat layer (BrainLeds + beatlayer.js + a song's grid)
// "visible" = the lab's rule (punchv2.js coverOf): the frame is NOT covered, i.e. fewer than 90 % of the LEDs differ from the dance layer alone by > 0.05, where the
// dance layer is the frame the host had just before punch_v2_compose (beat layer drawn over the strip), shaped the lab's way (kick, full-meter dim) from the punches
// played. The old look (v2 0) is measured against its own un-ducked dance with the same rule applied to the frame after the flash (flat flashes differ from it).
{
  const beats = JSON.parse(fs.readFileSync(path.join(here, '../../../music/beats.json'), 'utf8')), file = Object.keys(beats)[0];
  const P = { ...Object.fromEntries(V2.PARAMS.map((d) => [d.key, d.def])), v2: 1 }, fp = { strongFrom: 75, festiveFrom: 40 };
  const hard = (brainStrong, power = 90) => {
    const b = new BrainLeds({ ...defaults(), punch_fx_v2: 1 }); b.pin = 'inferno'; b.gate.fightstart = false; b.enter(ArenaState.Fight, N);
    b.beatGrids = beats; let song = 20; b.music = () => ({ file, t: song });
    if (brainStrong) { const o = b.r.punch_scored.bind(b.r); b.r.punch_scored = (i, s2, t, f) => o(i, s2 || i >= 75, t, f); }
    let A = null; const oc = b.r.punch_v2_compose.bind(b.r); b.r.punch_v2_compose = (c, base, fr) => { if (c === 2) A = Float32Array.from(fr); return oc(c, base, fr); };
    const rig = { n: N, cols: Array.from({ length: 5 }, () => new Float32Array(N * 3)) }, dt = 1 / 60, punches = []; let t = 0, n = 0, covered = 0, danceLit = 0, bgMin = 9, bgMax = 0, prev = null, id = 0;
    for (let k = 0; k < 60 * 14; k++) {
      t += dt;
      if (k % 21 === 1) { const sc = scorePunch(cfg, power, 1), streak = V2.streakOf(prev, t, P.v2ComboGap); prev = { t, streak }; punches.push({ id: ++id, t, power, intensity: sc.intensity, strong: sc.strong, festive: sc.festive, streak, onBeat: false }); b.punch(power, sc); }
      song += dt; b.render(dt, rig, 0, 1000);
      const bg = b.r.meter_background(); bgMax = Math.max(bgMax, bg);
      if (k > 60 * 7 && bg >= 0.8) {
        n++; bgMin = Math.min(bgMin, bg);
        const D = V2.shapeDance(A, N, V2.kickAt(t, punches, P, fp), P.v2FullDim * V2.fullAmt(P, bg)), F = rig.cols[2];
        if (V2.coverOf(F, D, N)) covered++;
        if (V2.coverCount(D, null, N) >= 0.1 * N) danceLit++;
      }
    }
    return { n, covered, share: 100 * (n - covered) / Math.max(1, n), danceLit: 100 * danceLit / Math.max(1, n), bgMin, bgMax };
  };
  const s1 = hard(false), s2 = hard(true);
  info(`hard combo at a full meter, real beat layer, 14 s at 60 fps (the lab's own run: 80 % visible, old look 37 %): v2 as the sim calls it: dance visible in ${s1.share.toFixed(0)} % of ${s1.n} frames (${s1.covered} covered; dance lit in ${s1.danceLit.toFixed(0)} %); v2 with the strong flag (brain order): ${s2.share.toFixed(0)} % of ${s2.n} (${s2.covered} covered); meter ${s2.bgMin.toFixed(2)}..${s2.bgMax.toFixed(2)}`);
  check(s2.n > 300 && s2.share >= 70, `v2 (brain call order): the dance is visible in ${s2.share.toFixed(0)} % of ${s2.n} frames at a full meter (>= 70 %)`);
  check(s1.n > 300 && s1.share >= 70, `v2 (sim call order): the dance is visible in ${s1.share.toFixed(0)} % of ${s1.n} frames at a full meter (>= 70 %)`);
  check(s2.danceLit > 60, `the measure is not vacuous: the dance layer itself is lit in ${s2.danceLit.toFixed(0)} % of those frames`);
}
console.log(bad ? `${bad} FAILED` : 'all ok'); process.exit(bad ? 1 : 0);
