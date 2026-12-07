// Punch v2 (Yarden 7.12, docs/LEDS.md "Punch v2"): the lab's effects/punch.js `renderV2` (punchv2.js) against its port in the Rust renderer
// (led::punch_v2, wasm `led.punch_fx.v2`), frame by frame, for each punch kind.
//   node simulator/web/test/punch_v2_parity.mjs
// Both sides get the same punches and the same stand-in for the dance (a smooth pattern of LED, time and channel: the beat layer itself is not
// part of the renderer, so the lab's `fight` effect is replaced by the same Float32Array the renderer's `punch_v2_compose` is given). The
// renderer's meter background (how full the dance is) is read from the renderer and handed to the lab, so the full-meter case compares the
// composition, not the two meters (fight_lab_parity.mjs compares those). Tolerance: 2/1000 of full scale per channel (the lab runs in f64,
// the renderer in f32; measured worst diffs are printed). Frames on a flash edge (within 2 ms) are counted but compared like the others: the
// times are the renderer's own f32 clock.
//   kinds: weak 30, medium 55, strong 85, on the beat (renderer: set_beat_ms(10), lab: onBeat), combo (the 5th punch of a streak, both through
//   their own streak rule), two strong punches 50 ms apart (no second flash), a hard combo at a full meter.
// Also here: the lab itself with "rise shape: both" (rise.js colOn 1 + ring.js ringOn 1) under v2 never calls the old column or ring (so `both` does
// nothing under v2, and the game's rise_shape does nothing under v2), and with the descents switched on it does call them (the check can fail).
// A bug this still misses: the beat layer's own light under the punch on the real strip and what the flash looks like through the bridge's gamma and
// dither (a person on the rig); the lab's frame time is the renderer's f32 clock, a host with another clock would be off by its own jitter.
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import * as punch from '../lab/effects/punch.js';
import * as V2 from '../lab/punchv2.js';
import { scorePunch } from '../js/scoring.js';
import { defaults } from '../js/config.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const dir = path.resolve(process.argv[2] || path.join(here, '../js/led-wasm'));
const w = await import(path.join(dir, 'shadow_warrior_led_wasm.js'));
w.initSync({ module: fs.readFileSync(path.join(dir, 'shadow_warrior_led_wasm_bg.wasm')) });
const cfg = defaults(), N = 180, TOL = 2e-3;
let bad = 0;
const check = (ok, msg) => { if (!ok) { bad++; console.log(`FAIL  ${msg}`); } else console.log(`ok    ${msg}`); };
const info = (msg) => console.log(`info  ${msg}`);
const defs = (m) => Object.fromEntries(m.params.map((d) => [d.key, d.def]));
const snake = (k) => k.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`).replace(/^v2_/, 'v2_');
// lab key -> renderer key: every lab v2 slider has one, a renamed lab param fails here
const KEY = Object.fromEntries(V2.PARAMS.filter((d) => !/^v2Desc/.test(d.key) && d.key !== 'v2').map((d) => [d.key, snake(d.key).replace('v2_ring_fade', 'v2_ring_fade')]));
const dflt = defs(punch);
for (const [lab, rs] of Object.entries(KEY)) {
  const r = new w.LedRenderer(1, N, 'fight', 'inferno');
  if (!r.set_punch_param(rs, dflt[lab])) { check(false, `renderer key ${rs} for lab ${lab} exists`); }
  r.free();
}

/** The dance stand-in: a smooth pattern, brightest low on the strip, moving with time. */
const dance = (t, n = N) => Float32Array.from({ length: n * 3 }, (_, k) => { const i = Math.floor(k / 3), c = k % 3; return Math.fround(0.55 * (0.5 + 0.5 * Math.sin(0.09 * i + 2.3 * t + c)) * (i < 70 ? 1 : 0.35)); });

/**
 * Runs `script` ([[frame, power, opts]]) for `frames` frames at `dt` through the lab's renderV2 and the renderer's compose.
 * Returns the worst per-channel difference, the frames, the lab's and the renderer's frames.
 */
function both({ script, frames, dt = 1 / 60, scene = 'inferno', withDance = true, overrides = {}, meterWarm = null, label }) {
  const r = new w.LedRenderer(1, N, 'fight', scene);
  r.set_fx_levels(1, 1, 1, 1, 0); r.set_fight_fx(3, false, 130); r.set_echo_style(1, 120);
  r.set_punch_param('v2', 1);
  for (const [lab, v] of Object.entries(overrides)) if (!r.set_punch_param(KEY[lab], v)) throw new Error(`renderer rejected ${lab}`);
  const P = { punch: { ...dflt, dance: withDance ? 1 : 0, v2: 1, tier: 0, ...overrides }, flash: {} }, punches = [];
  const S = {};
  let tf = 0, id = 0, prev = null, worst = 0, worstAt = '', covered = 0;
  const out = [];
  for (let k = 1; k <= frames; k++) {
    const hit = script.filter(([f]) => f === k);
    for (const [, power, opts = {}] of hit) {
      const sc = scorePunch(cfg, power, 1), tNow = Math.fround(tf + Math.fround(dt));   // the punch lands in this frame: its time is this frame's
      const streak = V2.streakOf(prev, tNow, P.punch.v2ComboGap), onBeat = !!opts.beat && 10 <= P.punch.v2BeatWin;   // the renderer is told the beat is 10 ms away
      if (opts.beat) r.set_beat_ms(10); else r.set_beat_ms(-1);
      if (!sc.strong && sc.festive > 0) r.punch_festive(sc.intensity, sc.festive, false, 1); else r.punch_scored(sc.intensity, sc.strong, false, 1);
      if (sc.strong) r.accent('strong', sc.intensity, 1);
      prev = { t: tNow, streak };
      punches.push({ id: ++id, t: tNow, power, intensity: sc.intensity, strong: sc.strong, festive: sc.festive, streak, onBeat });
    }
    tf = Math.fround(tf + Math.fround(dt));
    const baseBytes = r.render_base(dt);                 // renderer: the strip without the punch (dark here)
    const bg = r.meter_background();
    const D = withDance ? dance(tf) : new Float32Array(N * 3);
    const base = Float32Array.from(baseBytes, (x) => x / 255);
    const frame = Float32Array.from(base); for (let i = 0; i < frame.length; i++) frame[i] = Math.min(1, frame[i] + D[i]);
    const ok = r.punch_v2_compose(0, base, frame);
    if (!ok) throw new Error('punch_v2_compose refused');
    // the lab
    const labOut = new Float32Array(N * 3);
    const inp = { n: N, dt, t: tf, punches, scene, col: 0, cols: 1, opts: {}, fight: { background: bg }, accents: [], p: P.punch, state: (S.p ??= {}) };
    inp.paramsOf = (n) => (n === 'punch' ? P.punch : n === 'flash' ? defs(flashMod) : {});
    inp.sub = (name, t, o) => {
      if (name === 'fight') { for (let i = 0; i < o.length; i++) o[i] += D[i]; return null; }
      throw new Error(`the v2 path called the old '${name}' effect`);
    };
    punch.render(tf, inp, labOut);
    let w0 = 0, wi = -1;
    for (let i = 0; i < labOut.length; i++) { const d = Math.abs(labOut[i] - frame[i]); if (d > w0) { w0 = d; wi = i; } }
    if (w0 > worst) { worst = w0; worstAt = `frame ${k} (t ${tf.toFixed(4)}) LED ${Math.floor(wi / 3)} ch ${wi % 3}: lab ${labOut[wi].toFixed(4)} renderer ${frame[wi].toFixed(4)}`; }
    out.push({ lab: labOut, game: frame, t: tf, bg, D });
  }
  r.free();
  return { worst, worstAt, out, punches };
}
import * as flashMod from '../lab/effects/flash.js';

const KINDS = [
  ['weak (power 30)', { script: [[3, 30]], frames: 150 }],
  ['medium (power 55)', { script: [[3, 55]], frames: 150 }],
  ['strong (power 85)', { script: [[3, 85]], frames: 150 }],
  ['strong (power 100)', { script: [[3, 100]], frames: 150 }],
  ['on the beat (power 80)', { script: [[3, 80, { beat: true }]], frames: 150 }],
  ['combo: the 5th punch of a streak (one every 0.2 s: 30, 55, 85, 60, 70)', { script: [[3, 30], [15, 55], [27, 85], [39, 60], [51, 70]], frames: 180 }],
  ['two strong punches 50 ms apart (the second starts no flash)', { script: [[3, 85], [6, 95]], frames: 150 }],
  ['a weak punch inside a strong one\'s flash window', { script: [[3, 90], [5, 30]], frames: 150 }],
  ['retro_arcade scene (his scene on 7.12), combo', { script: [[3, 60], [15, 60], [27, 60], [39, 60], [51, 60]], frames: 180, scene: 'retro_arcade' }],
  ['no dance under it, strong', { script: [[3, 85]], frames: 150, withDance: false }],
  ['30 fps, medium', { script: [[2, 55]], frames: 70, dt: 1 / 30 }],
];
const lum = (f, i) => Math.max(f[i * 3], f[i * 3 + 1], f[i * 3 + 2]);
for (const [name, c] of KINDS) {
  const { worst, worstAt, out } = both(c);
  // not vacuous: the frames hold a whole-strip flash (every LED within 0.02 of the same value above 0.3) or, for a combo, the scene's colour wave
  const peak = Math.max(...out.map((f) => Math.max(...f.game))), flashFrames = out.filter((f) => { const a = lum(f.game, 0); return a > 0.3 && f.game.every((_, k) => k % 3 || Math.abs(lum(f.game, k / 3) - a) < 0.02); }).length;
  check(worst <= TOL && peak > 0.3, `${name}: ${c.frames} frames, ${flashFrames} whole-strip flash frames, peak ${peak.toFixed(2)}, worst diff ${worst.toExponential(2)}${worst > TOL ? ` at ${worstAt}` : ''}`);
}
// the sliders: a changed one reaches the renderer (a key wired to the wrong field fails), each at a non-default value
{
  const sliders = { v2Hold: 80, v2Fade: 10, v2Low: 0.2, v2High: 0.9, v2WeakLen: 100, v2Thick: 6, v2StrongThick: 2.5, v2Fast: 2, v2Level: 0.6, v2Trail: 20, v2RingFade: 400, v2Height: 0.6, v2KickSize: 1.4, v2KickMs: 600, v2FullFrom: 0.5, v2FullDim: 0.6, v2BeatMs: 500, v2BeatWin: 5, v2ComboN: 3, v2ComboGap: 0.3, v2WaveMs: 900, v2WaveWidth: 70, v2WaveLevel: 0.5 };
  for (const [k, v] of Object.entries(sliders)) {
    const d = both({ script: [[3, 85], [27, 55], [51, 40], [75, 90, { beat: true }], [99, 70], [123, 30]], frames: 300, overrides: { [k]: v } });
    check(d.worst <= TOL, `slider ${k} = ${v}: renderer follows the lab, worst diff ${d.worst.toExponential(2)}${d.worst > TOL ? ` at ${d.worstAt}` : ''}`);
  }
  // and each slider changes the frames against the defaults (so the rows above are not vacuous)
  const ref = both({ script: [[3, 85], [27, 55], [51, 40], [75, 90, { beat: true }], [99, 70], [123, 30]], frames: 300 });
  for (const [k, v] of Object.entries(sliders)) {
    const d = both({ script: [[3, 85], [27, 55], [51, 40], [75, 90, { beat: true }], [99, 70], [123, 30]], frames: 300, overrides: { [k]: v } });
    const moved = d.out.some((f, i) => f.game.some((x, j) => x !== ref.out[i].game[j]));
    // v2ComboN 3 / v2ComboGap / v2BeatWin only matter in the script above when the punches fall that way: they do (3rd punch is a combo; beat 10 ms is inside 60 and 100)
    if (!moved) info(`slider ${k} = ${v}: no frame differs from the defaults in this script`);
    else check(true, `slider ${k} = ${v} changes the frames`);
  }
}
// a full meter: hard combo, strong punches every 0.35 s for 6 s (the dance column is full from about 4 s; the lab's `fullAmt` and dim, the low flash)
{
  const script = []; for (let f = 3, k = 0; f < 420; f += 21, k++) script.push([f, 90]);
  const d = both({ script, frames: 420 });
  const maxBg = Math.max(...d.out.map((f) => f.bg));
  check(d.worst <= TOL && maxBg >= 0.8, `hard combo at a full meter: 420 frames, meter background up to ${maxBg.toFixed(2)}, worst diff ${d.worst.toExponential(2)}${d.worst > TOL ? ` at ${d.worstAt}` : ''}`);
}
// ---------------------------------------------------------------- the lab with "both" under v2
{
  const base = { script: [[3, 85]], frames: 60 };
  let called = [];
  const run = (over) => {
    const P = { punch: { ...dflt, dance: 1, v2: 1, tier: 0, ...over }, rise: { colOn: 1 }, ring: { ringOn: 1 } }, out = [];
    const sc = scorePunch(cfg, 85, 1), punches = [{ id: 1, t: 0.05, power: 85, intensity: sc.intensity, strong: true, festive: 1, streak: 1, onBeat: false }];
    for (let k = 1; k <= 60; k++) {
      const t = k / 60, o = new Float32Array(N * 3);
      const inp = { n: N, dt: 1 / 60, t, punches, scene: 'inferno', col: 0, cols: 1, opts: {}, fight: { background: 0.5 }, accents: [], p: P.punch, state: {}, paramsOf: (n) => P[n] ?? {} };
      inp.sub = (name, tt, oo) => { if (name === 'fight') return null; called.push(name); return null; };
      punch.render(t, inp, o); out.push(o);
    }
    return out;
  };
  const a = run({}); const calledDefault = called.slice(); called = [];
  check(calledDefault.length === 0, 'lab, v2 at its defaults, rise shape "both" (colOn 1 + ringOn 1): the old rise column and old ring are never drawn (rise_shape does nothing under v2)');
  run({ v2DescCol: 1 }); check(called.includes('rise'), 'lab, v2DescCol 1: the old rise column IS drawn (the descent switch brings it back; the check above can fail)'); called = [];
  run({ v2DescRing: 1 }); check(called.includes('ring'), 'lab, v2DescRing 1: the old ring IS drawn'); called = [];
  const b = (() => { const r = new w.LedRenderer(1, N, 'fight', 'inferno'); r.set_fx_levels(1, 1, 1, 1, 0); r.set_punch_param('v2', 1); r.set_punch_param('rise_shape', 2); const f = []; for (let k = 0; k < 60; k++) { if (k === 2) r.punch_scored(85, true, false, 1); f.push(Array.from(r.render(1 / 60))); } r.free(); return f; })();
  const c = (() => { const r = new w.LedRenderer(1, N, 'fight', 'inferno'); r.set_fx_levels(1, 1, 1, 1, 0); r.set_punch_param('v2', 1); const f = []; for (let k = 0; k < 60; k++) { if (k === 2) r.punch_scored(85, true, false, 1); f.push(Array.from(r.render(1 / 60))); } r.free(); return f; })();
  check(b.every((f, k) => f.every((v, i) => v === c[k][i])), 'renderer: v2 with rise_shape 2 = v2 with rise_shape 0, byte for byte (the look he picked is {v2: 1, rise_shape: 2})');
}
console.log(bad ? `${bad} FAILED` : 'all ok'); process.exit(bad ? 1 : 0);
