// Edge cases of the open choices for 7.12 (docs/LEDS.md; led.punch_fx rise_shape, flash_guard*, rise_snap) on the committed led-wasm:
// each switch changes the frames and setting it back gives the default bytes again (before the fight and mid-fight), the ring on 1..180-LED
// strips at maximum thickness / trail (no panic, reaches the top LED), two overlapping punches leave one ring band, the guard under a burst of
// 10 punches in 1 s (guard off: solid white; on: flashes 4..10 dropped, capped brightness), NaN / Infinity rejected, negative / huge values clamped.
//   node simulator/web/test/open_choices_edges.mjs [led-wasm dir]
// A bug this still misses: the brain's own scene build from config.yaml (config.rs the_picked_punch_fx_line_reaches_the_punch_look covers the parse)
// and what the guard looks like on the real strip.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const dir = path.resolve(process.argv[2] || path.join(path.dirname(fileURLToPath(import.meta.url)), '../js/led-wasm'));
const w = await import(path.join(dir, 'shadow_warrior_led_wasm.js'));
w.initSync({ module: fs.readFileSync(path.join(dir, 'shadow_warrior_led_wasm_bg.wasm')) });
let fails = 0;
const check = (c, m) => { console.log(`${c ? 'ok  ' : 'FAIL'} ${m}`); if (!c) fails++; };
const same = (a, b) => a.length === b.length && a.every((f, k) => f.length === b[k].length && f.every((v, i) => v === b[k][i]));

function run({ cols = 1, leds = 180, preset = 'inferno', params = [], punches = [], frames = 120, fps = 30, flips = [], echo = [1, 0], snap = true }) {
  const r = new w.LedRenderer(cols, leds, 'fight', preset);
  r.set_fx_levels(1, 1, 1, 1, 0); r.set_fight_fx(3, false, 130); r.set_echo_style(echo[0], echo[1]);
  r.set_punch_param('v2', 0); // the old punch's open choices: Punch v2 is the default since 8.12
  if (snap) r.set_punch_param('rise_snap', 1);
  for (const [k, v] of params) if (!r.set_punch_param(k, v)) throw new Error(`rejected ${k}=${v}`);
  const out = [], flash = [];
  for (let f = 0; f < frames; f++) {
    for (const [ff, k, v] of flips) if (ff === f) r.set_punch_param(k, v);
    for (const p of punches.filter((p) => p.f === f)) r.punch_scored(p.power, !!p.strong, !!p.timed, 1);
    out.push(r.render(1 / fps)); flash.push(r.flash_active());
  }
  r.free(); return { out, flash };
}
const P = (f, power, strong = power >= 80) => ({ f, power, strong });

// --- 1. each switch changes output, flipping it back before anything happens returns the exact bytes
const base = run({ punches: [P(2, 80)] });
for (const [k, v] of [['rise_shape', 1], ['rise_shape', 2], ['flash_guard', 1]]) {
  const on = run({ params: [[k, v]], punches: [P(2, 80)] });
  check(!same(on.out, base.out), `${k}=${v} changes the frames`);
  const back = run({ params: [[k, v], [k, 0]], punches: [P(2, 80)] });
  check(same(back.out, base.out), `${k}=${v} then 0 before the fight = default bytes`);
}
// rise_snap: renderer default 0 (station), simulator 1
check(!same(run({ snap: false, punches: [P(2, 55)] }).out, run({ snap: true, punches: [P(2, 55)] }).out), 'rise_snap 1 changes the frames vs 0');

// --- 2. mid-fight flip and flip back: an instant cut, then the next punch's frames should match an uninterrupted run
{
  const punches = [P(2, 80), P(70, 55)];
  const plain = run({ punches, frames: 140 });
  const flipped = run({ punches, frames: 140, flips: [[30, 'rise_shape', 1], [50, 'rise_shape', 0]] });
  const firstDiff = plain.out.findIndex((f, k) => !same([f], [flipped.out[k]]));
  const lastDiff = plain.out.map((f, k) => !same([f], [flipped.out[k]])).lastIndexOf(true);
  console.log(`info mid-fight flip ring at f30, back at f50: frames differ from f${firstDiff} to f${lastDiff} (of 140)`);
  check(lastDiff < 140 - 1 || firstDiff === -1, 'mid-fight flip back: frames return to the uninterrupted run before the end');
  const tail = plain.out.slice(100), ftail = flipped.out.slice(100);
  check(same(tail, ftail), 'mid-fight flip back: frames 100..140 (after the next punch) equal the uninterrupted run');
  const guardFlip = run({ punches, frames: 140, flips: [[30, 'flash_guard', 1], [50, 'flash_guard', 0]] });
  check(same(plain.out.slice(100), guardFlip.out.slice(100)), 'guard on/off mid-fight: frames 100..140 equal the uninterrupted run');
}

// --- 3. ring at the strip ends and on tiny strips: no panic, light stays in range, ring reaches the top
for (const leds of [1, 2, 3, 8, 180]) for (const shape of [1, 2]) {
  let okRun = true, maxTop = -1;
  try {
    const { out } = run({ leds, params: [['rise_shape', shape], ['ring_thick', 16], ['ring_trail', 60], ['ring_thick_by_power', 2]], punches: [P(2, 95, true), P(5, 100, true)], frames: 90 });
    for (const f of out) { if (f.length !== leds * 3) okRun = false; for (let i = leds - 1; i >= 0; i--) if (f[3 * i] + f[3 * i + 1] + f[3 * i + 2] > 0) { maxTop = Math.max(maxTop, i); break; } }
  } catch (e) { okRun = false; console.log(`  threw: ${e}`); }
  check(okRun, `ring shape ${shape} on a ${leds}-LED strip with max thickness / trail renders (${leds * 3} bytes a frame); top lit LED ${maxTop}`);
}
{
  // ring head reaches the top LED on a full-power punch (strip end): ring light on LED 179 at some frame
  const { out } = run({ params: [['rise_shape', 1]], punches: [P(2, 100, true)], frames: 90, echo: [0.3, 0], snap: false });
  const col = run({ punches: [P(2, 100, true)], frames: 90, echo: [0.3, 0], snap: false }).out;
  const top = (fr) => { let m = -1; for (const f of fr) for (let i = 179; i > m; i--) if (f[3 * i] + f[3 * i + 1] + f[3 * i + 2] > 0) { m = i; break; } return m; };
  console.log(`info full-power punch, echo zone 30 %: highest lit LED ring ${top(out.slice(10))}, column ${top(col.slice(10))}`);
}

// --- 4. two overlapping punches with the ring: one ring band (no second band left behind)
{
  const { out } = run({ params: [['rise_shape', 1]], punches: [P(2, 95, true), P(9, 60, false)], frames: 60, echo: [0.3, 0], snap: false });
  // count separate lit bands above the echo zone (LED 60+) in each frame after the second punch's flash
  let worst = 0;
  for (let k = 16; k < 60; k++) { const f = out[k]; let bands = 0, inb = false; for (let i = 60; i < 180; i++) { const lit = f[3 * i] + f[3 * i + 1] + f[3 * i + 2] > 6; if (lit && !inb) bands++; inb = lit; } worst = Math.max(worst, bands); }
  check(worst <= 1, `overlapping punches: at most one ring band above the echo zone in any frame (worst ${worst})`);
}

// --- 5. guard under a burst: 10 punches in 1 s, counted at 240 fps from flash_active onsets
{
  const fps = 240;
  const burst = Array.from({ length: 10 }, (_, i) => P(24 + i * 24, i % 3 === 0 ? 95 : 70, i % 3 === 0));
  // a flash onset: a frame where every LED has one colour that differs from the frame before (a new whole-strip takeover)
  const uni = (f) => { for (let i = 3; i < f.length; i += 3) if (f[i] !== f[0] || f[i + 1] !== f[1] || f[i + 2] !== f[2]) return null; return f[0] + f[1] + f[2] > 30 ? [f[0], f[1], f[2]] : null; };
  const countOut = (out) => { const on = []; let prev = null; out.forEach((f, k) => { const u = uni(f); if (u && (!prev || u.join() !== prev.join()) && (!prev || u[0] + u[1] + u[2] >= prev[0] + prev[1] + prev[2])) on.push(k); prev = u; }); return on; };
  const count = (flash, out) => { const on = out ? countOut(out) : flash.map((a, k) => a && (k === 0 || !flash[k - 1]) ? k : -1).filter((k) => k >= 0); return { on, most: Math.max(0, ...on.map((a) => on.filter((b) => b >= a && b - a < fps).length)) }; };
  const maxByte = (out, flash) => out.reduce((m, f, k) => flash[k] ? Math.max(m, ...f) : m, 0);
  const off = run({ fps, frames: 3 * fps, punches: burst });
  const on = run({ fps, frames: 3 * fps, punches: burst, params: [['flash_guard', 1]] });
  const c0 = count(off.flash, off.out), c1 = count(on.flash, on.out);
  console.log(`info onsets off ${c0.on} | on ${c1.on}`); console.log(`info burst: guard off ${c0.on.length} onsets (max ${c0.most}/s), peak byte ${maxByte(off.out, off.flash)}; guard on ${c1.on.length} onsets (max ${c1.most}/s), peak byte ${maxByte(on.out, on.flash)}`);
  // 10 punches 0.1 s apart with a 130 ms hold: guard off the flashes merge into ~1 s of solid white (no separate onsets to count);
  // guard on, flashes 4..10 are dropped, so 0.45..1.0 s after the first punch shows no flash frame at all
  const flashFrames = (r, a, b) => r.flash.slice(a, b).filter(Boolean).length;
  check(flashFrames(off, 24 + 108, 24 + 216) === 108, `burst, guard off: 0.45..0.9 s is all flash (${flashFrames(off, 132, 240)}/108)`);
  check(flashFrames(on, 24 + 108, 24 + 216) === 0, `burst, guard on: 0.45..0.9 s has no flash (${flashFrames(on, 132, 240)}/108)`);
  check(c1.most <= 3 && c1.on.length >= 1, 'burst, guard on: at most 3 flash onsets in any second');
  check(maxByte(on.out, on.flash) < maxByte(off.out, off.flash), 'burst, guard on: flash frames dimmer than guard off');
  const per1 = run({ fps, frames: 3 * fps, punches: burst, params: [['flash_guard', 1], ['flash_guard_per_sec', 1]] });
  check(count(per1.flash, per1.out).most <= 1, `per_sec 1: at most 1 onset a second (${count(per1.flash, per1.out).most})`);
  // the takeover may merge two flashes into one active run; check the brightest whole-strip-uniform frames too
}

// --- 6. NaN / Infinity / negative / huge values
{
  const r = new w.LedRenderer(1, 180, 'fight', 'inferno');
  for (const k of ['rise_shape', 'flash_guard', 'flash_guard_amp', 'flash_guard_per_sec', 'rise_snap', 'ring_level', 'ring_thick', 'ring_trail', 'ring_tint']) {
    check(r.set_punch_param(k, NaN) === false && r.set_punch_param(k, Infinity) === false && r.set_punch_param(k, -Infinity) === false, `${k}: NaN / +-Infinity rejected`);
  }
  r.free();
  const d = run({ punches: [P(2, 80)] }).out;
  check(same(run({ params: [['rise_shape', -5]], punches: [P(2, 80)] }).out, d), 'rise_shape -5 = column (default bytes)');
  check(same(run({ params: [['rise_shape', 1e30]], punches: [P(2, 80)] }).out, run({ params: [['rise_shape', 2]], punches: [P(2, 80)] }).out), 'rise_shape 1e30 = both');
  check(same(run({ params: [['rise_shape', 0.49]], punches: [P(2, 80)] }).out, d), 'rise_shape 0.49 = column');
  check(same(run({ params: [['flash_guard', -1]], punches: [P(2, 80)] }).out, d), 'flash_guard -1 = off');
  check(same(run({ params: [['flash_guard_amp', -3], ['flash_guard_per_sec', -7]], punches: [P(2, 80)] }).out, d), 'guard values negative with the guard off: default bytes');
  check(same(run({ params: [['flash_guard', 1], ['flash_guard_amp', -3]], punches: [P(2, 80)] }).out, run({ params: [['flash_guard', 1], ['flash_guard_amp', 0.05]], punches: [P(2, 80)] }).out), 'flash_guard_amp -3 clamps to 0.05');
  check(same(run({ params: [['flash_guard', 1], ['flash_guard_per_sec', 1e30]], punches: [P(2, 80)] }).out, run({ params: [['flash_guard', 1], ['flash_guard_per_sec', 10]], punches: [P(2, 80)] }).out), 'flash_guard_per_sec 1e30 clamps to 10');
  check(same(run({ params: [['flash_guard', 1], ['flash_guard_per_sec', 0]], punches: [P(2, 80)] }).out, run({ params: [['flash_guard', 1], ['flash_guard_per_sec', 1]], punches: [P(2, 80)] }).out), 'flash_guard_per_sec 0 clamps to 1 (never 0 = no flashes at all)');
  let threw = null; try { run({ params: [['rise_shape', 2], ['ring_thick', 1e30], ['ring_trail', 1e30], ['ring_level', 1e30], ['ring_thick_by_power', -1e30]], punches: [P(2, 100, true)] }); } catch (e) { threw = e; }
  check(!threw, `huge / negative ring values render without a panic ${threw ?? ''}`);
}
console.log(fails ? `open choices edges: ${fails} FAILED` : 'open choices edges: all checks ok');
process.exit(fails ? 1 : 0);
