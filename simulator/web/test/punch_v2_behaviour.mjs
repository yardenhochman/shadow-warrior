// Punch v2 in the game's renderer (docs/LEDS.md "Punch v2"; wasm `led.punch_fx.v2` 1): what the lab promised, measured on the renderer's own wire bytes.
//   node simulator/web/test/punch_v2_behaviour.mjs
//  1. cover: at the defaults the whole strip is covered (>= 90 % of the LEDs lit above 0.05) for <= 100 ms per punch, for every kind and for two strong
//     punches 50 ms apart (the second starts no flash), measured at 240 fps; the old look (v2 0) is measured the same way, so the check can fail;
//  2. no echo flashes: no whole-strip frame after the flash, `flash_active` never true, the renderer's strong accent and festive echoes are not drawn;
//  3. nothing moves down after the rise: the top lit LED and the ring head never decrease (medium, strong), the two rings of an on-the-beat punch only
//     close in (the documented exception: the upper ring moves down toward the middle), everything is gone 1 s later, the old look DOES fall;
//  4. the dance is still visible in a hard combo at a full meter: strong punches every 0.35 s, the meter full (background >= 0.8), a stand-in dance under
//     the renderer's own composition; "visible" = the frame is not covered (lab definition) and the dance is lit, in >= 70 % of the frames;
//  5. edge inputs for every v2 key and the new API (negative, zero, huge, NaN, +-Infinity, wrong types, buffers of the wrong size, 1..180-LED strips,
//     100 punches in one frame, NaN / negative dt): no panic (a wasm trap is `RuntimeError`), frames stay finite and in range;
//  6. the kinds the renderer decides (weak / medium / strong by power, combo every 5th of a streak, the beat by distance) by their frames, and what the
//     renderer has no input for (the lab's forced kinds) is not there.
// A bug this still misses: how the flash and ring look on the real strip through the bridge's gamma and dither, and the beat layer's real light under the
// kick (the stand-in dance here is a smooth pattern, the brain's golden frames and the lab e2e cover the real one).
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import * as V2 from '../lab/punchv2.js';
import { scorePunch } from '../js/scoring.js';
import { defaults } from '../js/config.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const dir = path.resolve(process.argv[2] || path.join(here, '../js/led-wasm'));
const w = await import(path.join(dir, 'shadow_warrior_led_wasm.js'));
w.initSync({ module: fs.readFileSync(path.join(dir, 'shadow_warrior_led_wasm_bg.wasm')) });
const cfg = defaults(), N = 180;
let bad = 0;
const check = (ok, msg) => { if (!ok) { bad++; console.log(`FAIL  ${msg}`); } else console.log(`ok    ${msg}`); };
const info = (msg) => console.log(`info  ${msg}`);

const lum = (f, i) => Math.max(f[i * 3], f[i * 3 + 1], f[i * 3 + 2]) / 255;
const covered = (f, n = N) => { let k = 0; for (let i = 0; i < n; i++) if (lum(f, i) > 0.05) k++; return k >= 0.9 * n; };
const lit = (f, th, n = N) => { let k = 0; for (let i = 0; i < n; i++) if (lum(f, i) > th) k++; return k; };
const topLit = (f, th, n = N) => { let t = -1; for (let i = 0; i < n; i++) if (lum(f, i) > th) t = i; return t; };
const peakOf = (f) => Math.max(...f) / 255;

/** A renderer, optionally with Punch v2 on; `script` [[frame, power, opts]] at `fps`; returns the frames (bytes) and flash_active per frame. */
function run({ script, frames, fps = 240, v2 = 1, win = 60, params = [], leds = N, cols = 1, preset = 'inferno', cut = null }) {
  const r = new w.LedRenderer(cols, leds, 'fight', preset), dt = 1 / fps, out = [], flash = [];
  r.set_fx_levels(1, 1, 1, 1, 0); r.set_fight_fx(3, false, 130); r.set_echo_style(1, 120); r.set_punch_param('rise_snap', 1);
  r.set_fight_table('x_heat_on', 0);
  r.set_punch_param('v2', v2 ? 1 : 0); // explicit both ways: Punch v2 is the default since 8.12
  if (win != null) r.set_punch_param('v2_beat_win', win); // the tests of the beat kind pin the 7.12 window of 60 ms; the default is 0 since 9.12 (`win: null` = the default)
  for (const [k, v] of params) if (!r.set_punch_param(k, v)) throw new Error(`rejected ${k}`);
  for (let f = 0; f < frames; f++) {
    for (const [, power, o = {}] of script.filter(([ff]) => ff === f)) {
      r.set_beat_ms(o.beatMs ?? (o.beat ? 10 : -1));
      const sc = scorePunch(cfg, power, 1);
      if (!sc.strong && sc.festive > 0) r.punch_festive(sc.intensity, sc.festive, false, 1); else r.punch_scored(sc.intensity, sc.strong, false, 1);
      if (sc.strong) r.accent('strong', sc.intensity, 1);
    }
    out.push(Array.from(r.render(dt))); flash.push(r.flash_active());
  }
  r.free();
  return { out, flash, dt };
}
const coverMs = ({ out, dt }) => out.filter((f) => covered(f)).length * dt * 1000;
const at = (ms, fps = 240) => Math.round((ms / 1000) * fps);

// ================================================================ 1. cover per punch
{
  const KINDS = { weak: [30, {}], medium: [55, {}], strong: [85, {}], 'strong 100': [100, {}], 'on the beat': [80, { beat: true }] };
  for (const [name, [power, o]] of Object.entries(KINDS)) {
    const v = run({ script: [[at(50), power, o]], frames: at(1500) }), old = run({ script: [[at(50), power, o]], frames: at(1500), v2: 0 });
    const ms = coverMs(v), oms = coverMs(old);
    check(ms <= 100 && ms > 0, `${name}: the whole strip is covered ${ms.toFixed(0)} ms (<= 100; the old look ${oms.toFixed(0)} ms)`);
    check(oms > ms, `${name}: the old look covers longer (${oms.toFixed(0)} vs ${ms.toFixed(0)} ms): the cover measure can tell them apart`);
  }
  const two = run({ script: [[at(50), 95], [at(100), 95]], frames: at(1500) });
  check(coverMs(two) <= 100 && coverMs(two) > 0, `two strong punches 50 ms apart: the whole strip is covered ${coverMs(two).toFixed(0)} ms (<= 100)`);
  const twoOld = run({ script: [[at(50), 95], [at(100), 95]], frames: at(1500), v2: 0 });
  info(`two strong punches 50 ms apart, old look: ${coverMs(twoOld).toFixed(0)} ms covered`);
  const five = run({ script: [0, 1, 2, 3, 4, 5].map((k) => [at(50 + k * 50), 95]), frames: at(2000) });
  const flashStarts = five.out.filter((f, k) => covered(f) && !(k && covered(five.out[k - 1]))).length;
  check(flashStarts === 3 && coverMs(five) <= 100 * flashStarts, `six strong punches 50 ms apart (0.25 s): ${flashStarts} flashes (a punch inside a flash window starts none), ${coverMs(five).toFixed(0)} ms covered in all, each <= 100 ms; flash_guard is what caps the rate at 3 a second`);
  // every individual run of covered frames is a punch's own flash: no run longer than 100 ms
  const runs = (res) => { let best = 0, cur = 0; for (const f of res.out) { cur = covered(f) ? cur + 1 : 0; best = Math.max(best, cur); } return best * res.dt * 1000; };
  check(runs(two) <= 100 && runs(five) <= 100, `longest uninterrupted cover: two punches ${runs(two).toFixed(0)} ms, six punches ${runs(five).toFixed(0)} ms (<= 100)`);
  const sliders = run({ script: [[at(50), 95], [at(100), 95]], frames: at(1500), params: [['v2_hold', 80], ['v2_fade', 40]] });
  info(`two strong punches 50 ms apart at the slider maximums (hold 80, fade 40): ${coverMs(sliders).toFixed(0)} ms covered`);
  const peak = Math.max(...run({ script: [[at(50), 100]], frames: at(200) }).out.slice(at(50), at(50) + at(60)).map(peakOf));
  check(peak <= 0.68 + 0.01, `the strongest flash peaks at ${peak.toFixed(2)} (the high slider 0.68, never 1.0)`);
  const guard = run({ script: [[at(50), 100]], frames: at(300), params: [['flash_guard', 1]] }), gp = Math.max(...guard.out.slice(at(50), at(50) + at(60)).map(peakOf));
  check(gp <= 0.6 + 0.01, `the flash guard still caps a v2 flash: peak ${gp.toFixed(2)} (<= 0.6)`);
  const guardRate = run({ script: Array.from({ length: 10 }, (_, k) => [at(50 + k * 200), 90]), frames: at(2500), params: [['flash_guard', 1]] });
  const onsets = guardRate.out.filter((f, k) => covered(f) && !(k && covered(guardRate.out[k - 1]))).length;
  check(onsets <= 3 * 2 && onsets >= 1, `10 strong punches 0.2 s apart in 2 s with the guard on: ${onsets} flashes (at most 3 a second)`);
}

// ================================================================ 2. no echo flashes
{
  for (const [name, power] of [['strong', 95], ['festive', 60]]) {
    const v = run({ script: [[at(50), power]], frames: at(2000) }), old = run({ script: [[at(50), power]], frames: at(2000), v2: 0 });
    const lateCover = (res) => res.out.filter((f, k) => k > at(50 + 130) && covered(f)).length * res.dt * 1000;
    check(lateCover(v) === 0 && !v.flash.some(Boolean), `${name}: no whole-strip frame after the flash (no echoes), flash_active never true`);
    check(lateCover(old) > 0 || old.flash.some(Boolean), `${name}: the old look has them (the echo check can fail)`);
  }
  const hot = run({ script: [[at(50), 100]], frames: at(1000) });
  // the strong colour (cyan: blue above red) of the old echoes and sparks is nowhere (the ring is white, the explosion is not part of a punch)
  check(hot.out.every((f) => { for (let i = 0; i < N; i++) if (lum(f, i) > 0.2 && f[i * 3 + 2] > f[i * 3] + 40) return false; return true; }), 'a strong punch draws nothing in the strong colour (no cyan echoes, no sparks)');
}

// ================================================================ 3. nothing moves down
{
  // under peak 0.12 the last fade-out is a few byte levels: the top LED drops under the threshold by rounding, not by moving, so those frames are skipped
  const monotone = (res, from) => { let top = -1, down = 0, drop = 0; for (let k = at(from); k < res.out.length; k++) { const f = res.out[k]; const pk = peakOf(f); if (pk < 0.12) continue; const tp = topLit(f, 0.3 * pk); if (tp < top) { down++; drop = Math.max(drop, top - tp); } top = Math.max(top, tp); } return { down, drop }; };
  for (const [name, power] of [['medium', 55], ['strong', 90]]) {
    const v = run({ script: [[at(50), power]], frames: at(2000) });
    const m = monotone(v, 50 + 100);
    check(m.down === 0, `${name}: the top lit LED never moves down after the flash (largest drop ${m.drop} LEDs)`);
    let head = -1, back = 0; for (let k = at(150); k < v.out.length; k++) { const f = v.out[k]; if (lit(f, 0.3) === 0) continue; let h = 0, hb = -1; for (let i = 0; i < N; i++) if (lum(f, i) > hb) { hb = lum(f, i); h = i; } if (h < head - 1) back++; head = Math.max(head, h); }
    check(back === 0, `${name}: the ring's head never moves down`);
    check(v.out.slice(at(50 + 1000)).every((f) => lit(f, 0.02) === 0), `${name}: everything is gone 1 s after the punch (it fades at the top)`);
    const top = Math.max(...v.out.map((f) => topLit(f, 0.1)));
    check(top >= (power === 90 ? 0.8 : 0.35) * (N - 1), `${name}: the ring climbs to LED ${top}`);
  }
  const old = run({ script: [[at(50), 90]], frames: at(2000), v2: 0, params: [['rise_look', 1]] });
  const mo = monotone(old, 50 + 140);
  check(mo.down > 0 && mo.drop > 20, `the old look's column falls back (the top edge drops ${mo.drop} LEDs): the monotone check can fail`);
  // on the beat: the lower ring only climbs, the upper one only comes in
  const b = run({ script: [[at(50), 80, { beat: true }]], frames: at(1200), fps: 240 });
  const heads = b.out.slice(at(50 + 95), at(50 + 90 + 300)).map((f) => { let lo = -1, hi = N; for (let i = 0; i < N; i++) if (lum(f, i) > 0.5) { if (i <= (N - 1) / 2) lo = Math.max(lo, i); else hi = Math.min(hi, i); } return { lo, hi }; });
  check(heads.length > 10 && heads.every((h, i) => i === 0 || (h.lo >= heads[i - 1].lo && h.hi <= heads[i - 1].hi)), `on the beat: the lower ring only climbs, the upper only comes in toward the middle (${heads.length} frames; the documented exception)`);
  check(heads.some((h) => h.lo > 0 && h.hi < N), 'on the beat: both rings are on the strip at once');
  const meet = heads.findIndex((h) => h.hi - h.lo <= 8 && h.lo >= 0), at300 = b.out[at(50 + 90 + 300)];
  // the rings ease out (quadratic), so they are within 8 LEDs of each other at about 79 % of the 300 ms and on top of each other at its end
  check(meet > 0 && Math.abs((meet / 240 + 0.095) * 1000 - (90 + 0.79 * 300)) < 30 && lit(at300, 0.5, N) > 0 && Math.abs(topLit(at300, 0.5) - 89.5) <= 8, `on the beat: they meet in the middle (within 8 LEDs at ${((meet / 240 + 0.095) * 1000).toFixed(0)} ms, together at LED ${topLit(at300, 0.5)} at 390 ms)`);
  const c = run({ script: [[at(50), 70]], frames: at(1000), params: [] });
  check(c.out.every((f) => !(peakOf(f) > 0.9)), 'no frame of a medium punch is brighter than the ring level 0.9');
}

// ================================================================ 4. the dance in a hard combo at a full meter
{
  const fps = 60, dt = 1 / fps, frames = 60 * 14, DT = dt;
  const dance = (t) => Float32Array.from({ length: N * 3 }, (_, k) => { const i = Math.floor(k / 3), c = k % 3; return Math.fround(0.55 * (0.5 + 0.5 * Math.sin(0.09 * i + 2.3 * t + c)) * (i < 70 ? 1 : 0.35)); });
  const run4 = (kind) => {
    const r = new w.LedRenderer(1, N, 'fight', 'inferno'); r.set_fx_levels(1, 1, 1, 1, 0); r.set_fight_fx(3, false, 130); r.set_echo_style(1, 120); r.set_punch_param('v2', 1); r.set_fight_table('x_heat_on', 0);
    const P = { ...Object.fromEntries(V2.PARAMS.map((d) => [d.key, d.def])), v2: 1 }, fp = { strongFrom: 75, festiveFrom: 40 };
    const punches = []; let tf = 0, id = 0, prev = null; const rows = [];
    for (let k = 1; k <= frames; k++) {
      tf = Math.fround(tf + Math.fround(DT));
      if (k % Math.round(0.35 * fps) === 1) {
        const sc = scorePunch(cfg, kind, 1), streak = V2.streakOf(prev, tf, P.v2ComboGap); prev = { t: tf, streak };
        r.set_beat_ms(-1); r.punch_scored(sc.intensity, sc.strong, false, 1);
        punches.push({ id: ++id, t: tf, power: kind, intensity: sc.intensity, strong: sc.strong, festive: sc.festive, streak, onBeat: false });
      }
      const baseB = r.render_base(DT), bg = r.meter_background(), Dr = dance(tf);
      const base = Float32Array.from(baseB, (x) => x / 255), fr = Float32Array.from(base); for (let i = 0; i < fr.length; i++) fr[i] = Math.min(1, fr[i] + Dr[i]);
      r.punch_v2_compose(0, base, fr);
      // the reference dance layer as the lab computes it (kick, full dim) for the cover test
      const Dref = V2.shapeDance(Dr, N, V2.kickAt(tf, punches, P, fp), P.v2FullDim * V2.fullAmt(P, bg));
      rows.push({ t: tf, bg, F: fr, D: Dref });
    }
    r.free();
    return rows;
  };
  const rows = run4(90), full = rows.filter((r) => r.t > 7 && r.bg >= 0.8);
  const visible = full.filter((r) => !V2.coverOf(r.F, r.D, N) && V2.coverCount(r.D, null, N) >= 0.1 * N).length;
  check(full.length >= 5 * 60 * 0.9 && visible / full.length >= 0.7, `hard combo at a full meter: the dance is visible in ${(100 * visible / full.length).toFixed(0)} % of ${full.length} frames (>= 70 %; meter background ${Math.min(...full.map((r) => r.bg)).toFixed(2)}..1)`);
  const cov = full.filter((r) => V2.coverOf(r.F, r.D, N)).length;
  info(`hard combo at a full meter: ${cov} of ${full.length} frames covered by a flash (${(100 * cov / full.length).toFixed(0)} %)`);
  // the low flash at a full meter: the flash peaks at the low slider 0.35, never above (the strong punch's own 0.68 is for an empty meter)
  const flashPeaks = full.filter((r) => V2.coverOf(r.F, null, N) && Math.min(...r.F.filter((_, i) => i % 3 === 0)) > 0.3).map((r) => Math.min(...r.F));
  check(flashPeaks.length > 0 && Math.max(...flashPeaks) <= 0.36 + 0.02, `at a full meter the flash drops to the low level: whole-strip floor up to ${Math.max(...flashPeaks).toFixed(2)} (low slider 0.35)`);
}

// ================================================================ 5. edge inputs
{
  const panics = [];
  const guard = (what, f) => { try { return f(); } catch (e) { if (e instanceof WebAssembly.RuntimeError || /unreachable|panicked/.test(String(e?.message))) panics.push(`${what}: ${e}`); return undefined; } };
  const KEYS = ['v2', 'v2_hold', 'v2_fade', 'v2_low', 'v2_high', 'v2_weak_len', 'v2_thick', 'v2_level', 'v2_trail', 'v2_ring_fade', 'v2_height', 'v2_kick_size', 'v2_kick_ms', 'v2_full_from', 'v2_full_dim', 'v2_beat_ms', 'v2_beat_win', 'v2_combo_n', 'v2_combo_gap', 'v2_wave_ms', 'v2_wave_width', 'v2_wave_level', 'v2_desc_seg', 'v2_desc_table'];
  const VALUES = [NaN, Infinity, -Infinity, -1, -1e30, 0, 1e-30, 0.5, 1, 2.5, 1e30, '1', '0.5', 'abc', '', null, undefined, {}, [], [3], true, false];
  let tried = 0, rejected = 0, finiteOk = true;
  for (const k of KEYS) for (const v of VALUES) {
    const r = new w.LedRenderer(2, 30, 'fight', 'inferno'); r.set_fx_levels(1, 1, 1, 1, 0); r.set_punch_param('v2', 1);
    const ok = guard(`${k}=${String(v)}`, () => r.set_punch_param(k, v)); tried++; if (ok === false) rejected++;
    guard(`render after ${k}=${String(v)}`, () => {
      for (let f = 0; f < 90; f++) { if (f % 9 === 0) r.punch_scored(f % 2 ? 95 : 40, f % 2 === 1, false, 1); r.set_beat_ms(f % 3 ? 10 : -1); const o = r.render(1 / 60); if (o.length !== 2 * 30 * 3) finiteOk = false; }
    });
    r.free();
  }
  check(panics.length === 0, `${tried} (v2 key x value) pairs, every v2 knob with NaN, +-Infinity, negative, zero, huge, strings, null, undefined, objects, booleans: no panic${panics.length ? ' ' + panics.slice(0, 3).join(' | ') : ''}`);
  check(finiteOk, 'frames keep their size after every one of those');
  const r0 = new w.LedRenderer(1, 20, 'fight', 'inferno');
  check(r0.set_punch_param('v2_hold', NaN) === false && r0.set_punch_param('v2', Infinity) === false && r0.set_punch_param('v3', 1) === false && r0.set_punch_param('v2_nope', 1) === false, 'non-finite and unknown v2 keys are refused (false), not applied');
  r0.free();
  // keys clamp: v2_hold 1e30 = 80, -1 = 20; the switch: 0.49 off, 0.5 on
  const probe = (k, v) => { const r = new w.LedRenderer(1, N, 'fight', 'inferno'); r.set_fx_levels(1, 1, 1, 1, 0); r.set_punch_param('v2', 1); r.set_punch_param(k, v); r.punch_scored(90, true, false, 1); const o = []; for (let f = 0; f < 30; f++) o.push(Array.from(r.render(1 / 240))); r.free(); return JSON.stringify(o); };
  check(probe('v2_hold', 1e30) === probe('v2_hold', 80) && probe('v2_hold', -1) === probe('v2_hold', 20) && probe('v2_combo_n', 1e30) === probe('v2_combo_n', 12), 'huge and negative values clamp to the lab slider ends (hold 20..80, combo N 2..12)');
  const off = (v) => { const r = new w.LedRenderer(1, N, 'fight', 'inferno'); r.set_fx_levels(1, 1, 1, 1, 0); r.set_punch_param('v2', v); r.punch_scored(90, true, false, 1); const o = []; for (let f = 0; f < 30; f++) o.push(Array.from(r.render(1 / 240))); r.free(); return JSON.stringify(o); };
  check(off(0.49) === off(0) && off(-5) === off(0) && off(0.5) === off(1) && off(1e30) === off(1) && off(0) !== off(1), 'the switch: below 0.5 and negative = off, 0.5 and above = on');
  // the buffers of punch_v2_compose
  const r = new w.LedRenderer(2, 10, 'fight', 'inferno'); r.set_punch_param('v2', 1); r.render_base(1 / 60);
  const ok1 = [[0, new Float32Array(30), new Float32Array(30)], [1, new Float32Array(30), new Float32Array(30)]].every(([c, a, b]) => guard('compose', () => r.punch_v2_compose(c, a, b)) === true);
  const refused = [[0, new Float32Array(0), new Float32Array(0)], [0, new Float32Array(31), new Float32Array(31)], [0, new Float32Array(30), new Float32Array(33)], [0, new Float32Array(3), new Float32Array(30)], [2, new Float32Array(30), new Float32Array(30)], [4294967295, new Float32Array(30), new Float32Array(30)], [0, new Float32Array(1), new Float32Array(1)]].map(([c, a, b]) => guard('compose', () => r.punch_v2_compose(c, a, b)));
  check(ok1 && refused.every((x) => x === false), `punch_v2_compose: right-sized buffers compose, a wrong size / empty / not whole LEDs / no such column is refused with false (${refused.join(',')})`);
  const nan = new Float32Array(30).fill(NaN), nanOut = new Float32Array(30).fill(NaN);
  guard('compose NaN', () => r.punch_v2_compose(0, nan, nanOut));
  check(!nanOut.some((x) => x > 1), 'NaN buffers do not panic and do not light anything above 1');
  check(guard('beat NaN', () => { r.set_beat_ms(NaN); r.set_beat_ms(-1); r.set_beat_ms(Infinity); r.set_beat_ms(1e30); r.set_beat_ms('x'); r.set_beat_ms(undefined); return true; }) === true, 'set_beat_ms with NaN, -1, Infinity, huge, a string, undefined: no panic');
  r.free();
  // strips of 1..180 LEDs, many columns, 100 punches in a frame, odd dt
  for (const leds of [1, 2, 3, 8, 180]) {
    const rr = new w.LedRenderer(5, leds, 'fight', 'storm'); rr.set_fx_levels(1, 1, 1, 1, 0); rr.set_punch_param('v2', 1); rr.set_punch_param('v2_thick', 10); rr.set_punch_param('v2_trail', 40); rr.set_punch_param('v2_wave_width', 90); rr.set_punch_param('v2_combo_n', 2);
    let ok = true;
    guard(`strip ${leds}`, () => {
      for (let f = 0; f < 200; f++) {
        if (f === 3) for (let k = 0; k < 100; k++) { rr.set_beat_ms(k % 2 ? 5 : -1); rr.punch_scored(k % 101, k % 3 === 0, false, 1); }
        if (f % 20 === 7) rr.punch_scored(100, true, false, 1);
        const o = rr.render([1 / 60, 0, -1, NaN, 5, Infinity, 1e-9][f % 7]);
        if (o.length !== 5 * leds * 3) ok = false;
      }
    });
    check(ok && panics.length === 0, `${leds}-LED strips x 5 columns, 100 punches in a frame, dt 0 / negative / NaN / 5 s / Infinity: no panic, frames keep their size`);
    rr.free();
  }
  // a v2 renderer in SHOUT mode, on an unknown column; v2 asked while in SHOUT: harmless
  const sh = new w.LedRenderer(2, 20, 'shout', 'inferno');
  check(guard('shout', () => { sh.set_punch_param('v2', 1); sh.render(1 / 30); return sh.punch_v2_on() === false && sh.punch_v2_compose(0, new Float32Array(60), new Float32Array(60)) === false; }) === true, 'SHOUT mode: v2 is accepted but never on, compose returns false');
  sh.free();
  check(panics.length === 0, `no panic anywhere above (${panics.length})`);
}

// ================================================================ 6. the kinds the renderer decides
{
  const stripe = (res, from, to) => res.out.slice(from, to);
  // weak: a short dim flash and nothing after it (no ring); medium: flash then one ring; combo: the 5th of a streak is a wave (no white), the others are not
  const weak = run({ script: [[at(50), 25]], frames: at(1000) }), med = run({ script: [[at(50), 55]], frames: at(1000) });
  // since the 9.12 ring height (Yarden): a weak punch has a ring too, a low one (V2.ringTop: 0.40 of the strip at the weakest counted punch since 10.12, was 0.30), gone with its fade; nothing after it
  const top = (res, from, to) => Math.max(-1, ...stripe(res, from, to).map((f) => { let e = -1; for (let i = 0; i < N; i++) if (lum(f, i) > 0.3) e = i; return e; }));
  const weakTop = top(weak, at(50 + 80), at(1000)), weakWant = V2.ringTop(Object.fromEntries(V2.PARAMS.map((d) => [d.key, d.def])), 25) * (N - 1), medTop = top(med, at(50 + 100), at(1000));
  check(weakTop >= 0 && Math.abs(weakTop - weakWant) <= 3 && medTop > weakTop + 10, `weak: a low ring after the short flash, top LED ${weakTop} (ringTop(25) = LED ${weakWant.toFixed(1)}), below the medium punch's ring (top ${medTop})`);
  check(stripe(weak, at(50 + 600), at(1000)).every((f) => lit(f, 0.02) === 0), 'weak: nothing after its ring has faded (no echo)');
  check(stripe(med, at(50 + 100), at(50 + 400)).some((f) => lit(f, 0.3) >= 2 && lit(f, 0.3) < 40), 'medium: a ring after the flash');
  const streak = run({ script: [0, 1, 2, 3, 4].map((k) => [at(50 + 250 * k), 85]), frames: at(2500) });
  // the 5th punch at 1050 ms: no whole-strip flash in its window, a wave band across the strip
  const win5 = stripe(streak, at(1050), at(1050 + 100));
  check(win5.every((f) => !covered(f)) && stripe(streak, at(1050), at(1050 + 520)).some((f) => lit(f, 0.2) >= 10), 'the 5th punch of a streak is a combo: a wave, no whole-strip flash');
  const win4 = stripe(streak, at(800), at(800 + 60));
  check(win4.some((f) => covered(f)), 'the 4th punch of the streak still flashes');
  const gap = run({ script: [0, 1, 2, 3, 4].map((k) => [at(50 + 1500 * k), 85]), frames: at(9000), fps: 120 });
  check(gap.out.filter((f) => covered(f)).length > 10, 'five strong punches 1.5 s apart (each starts a new streak): all five flash, none is a combo');
  const none = run({ script: [[at(50), 80]], frames: at(1000) }), beat = run({ script: [[at(50), 80, { beat: true }]], frames: at(1000) });
  check(JSON.stringify(none.out) !== JSON.stringify(beat.out), 'a punch landing 10 ms from a beat is not the same as one with no song: the on-the-beat kind');
  const same = (a, b) => JSON.stringify(a.out) === JSON.stringify(b.out);
  check(same(run({ script: [[at(50), 80, { beatMs: 61 }]], frames: at(1000) }), none) && !same(run({ script: [[at(50), 80, { beatMs: 59 }]], frames: at(1000) }), none), '61 ms from a beat (window 60) is not on the beat, 59 ms is');
  const used = (() => { const r = new w.LedRenderer(1, N, 'fight', 'inferno'); r.set_fx_levels(1, 1, 1, 1, 0); r.set_punch_param('v2', 1); r.set_punch_param('v2_beat_win', 60); r.set_beat_ms(10); r.punch_scored(80, true, false, 1); r.punch_scored(80, true, false, 1); r.free(); return true; })();
  const second = run({ script: [[at(50), 80, { beat: true }], [at(1500), 80]], frames: at(2500) }), plain = run({ script: [[at(50), 80], [at(1500), 80]], frames: at(2500) });
  check(used && JSON.stringify(second.out.slice(at(1500))) === JSON.stringify(plain.out.slice(at(1500))), 'a beat distance is used up by its punch: the next punch with no new distance is not on the beat')
  { const d1 = run({ script: [[at(50), 80, { beat: true }]], frames: at(1000), win: null }), d0 = run({ script: [[at(50), 80]], frames: at(1000), win: null });
    check(JSON.stringify(d1.out) === JSON.stringify(d0.out), 'default v2_beat_win (0): a punch 10 ms from a beat renders the same bytes as one with no song (no beat kind, no ring from the top)'); }
}
console.log(bad ? `${bad} FAILED` : 'all ok'); process.exit(bad ? 1 : 0);
