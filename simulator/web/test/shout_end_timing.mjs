// The SHOUT end sequence as the strip gets it (Yarden 7.12: fire rising and white falling at half their old length, same
// look; f3d0f0c. 8.12: the fireworks at half their old length too, 2.5 -> 1.25 s). Through the committed wasm, on 5 columns, at the wire's frame rate (about 35 fps) with a seeded +-30 %
// jitter on each frame's dt, the bar filling and then held full. Per column it checks:
//   * the blackouts, fireball and mushroom phases start and last as the renderer's defaults say (fireSec, mushSec), within
//     one frame, and the whole sequence ends at shout_end_sec (when the game enters FIGHT);
//   * the fireball is visible in at least 5 frames, reaches the top LED, is red/orange (no blue) at full brightness;
//   * the white cap reaches its full length (capLen) at full white, and the stem/cap fade out before the fireworks;
//   * the fireworks last fwSec = 1.25 s (the old 2.5 s fails), and fade out over their last fifth: the last frames are dim
//     and the sequence's last frame is not a cut-off;
//   * no all-black frame between the fireball's first frame and the end of the sequence except at most the 2 last (the fade's
//     tail): no dead gap before FIGHT;
//   * all columns are in the same phase on every frame.
//   node simulator/web/test/shout_end_timing.mjs
// A bug this still misses: the real WLED's frame pacing over UDP, and the speakers' latency against it (shout_blast_sound_e2e
// measures the sound against the frames the page hands to the bridge).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import * as wasm from '../js/led-wasm/shadow_warrior_led_wasm.js';

const here = fileURLToPath(new URL('.', import.meta.url));
wasm.initSync({ module: readFileSync(here + '../js/led-wasm/shadow_warrior_led_wasm_bg.wasm') });

const N = 180, COLS = 5, FPS = 35;
const P = Object.fromEntries(wasm.shout_fx_defaults().map((kv) => { const i = kv.indexOf('='); const v = kv.slice(i + 1); return [kv.slice(0, i), v.startsWith('#') ? v : Number(v)]; }));
const blinkSec = wasm.shout_fire_sec([], [], true), endSec = wasm.shout_end_sec([], [], true);
assert.ok(Math.abs(blinkSec - P.blinkN / Math.min(3, P.blinkHz)) < 1e-4, `blackouts ${blinkSec}`);
assert.ok(Math.abs(endSec - (blinkSec + P.fireSec + P.mushSec + P.fwSec)) < 1e-4, `end ${endSec}`);
assert.equal(P.fireSec, 0.37, `fireball default ${P.fireSec} s (Yarden 8.12: one blink beat, 0.37 s)`);
assert.ok(Math.abs(P.fireSec - 1 / P.blinkHz) < 0.001, `fireball ${P.fireSec} s is one blink beat ${1 / P.blinkHz}`);
assert.equal(P.fwSec, 1.25, `fireworks default ${P.fwSec} s (Yarden 8.12: 1.25 s)`);
console.log(`defaults: blackouts ${blinkSec.toFixed(3)} s, fireball ${P.fireSec} s, mushroom ${P.mushSec} s, fireworks ${P.fwSec} s, end ${endSec.toFixed(3)} s`);

let seed = 7; const rnd = () => { seed = (seed * 1103515245 + 12345) >>> 0; return seed / 4294967296; };
const r = new wasm.LedRenderer(COLS, N, 'shout', 'classic');
const frames = [];   // { age, cols: [Uint8Array] } while the end sequence runs
let t = 0, maxDt = 0;
while (t < 2.5 + endSec + 1) {
  const dt = (1 / FPS) * (0.7 + 0.6 * rnd()); maxDt = Math.max(maxDt, dt);
  t += dt;
  r.energy(Math.min(1, t / 2) * 1000, 1000);
  const fr = r.render(dt);
  const ages = Array.from({ length: COLS }, (_, c) => r.shout_end_age(c));
  assert.ok(ages.every((a) => Math.abs(a - ages[0]) < 1e-6), `columns out of phase at t=${t.toFixed(3)}: ${ages}`);
  if (ages[0] >= 0) frames.push({ age: ages[0], cols: Array.from({ length: COLS }, (_, c) => fr.slice(c * N * 3, (c + 1) * N * 3)) });
}
assert.ok(frames.length > 0, 'the end sequence never started');
const last = frames.at(-1).age;
assert.ok(Math.abs(last - endSec) <= maxDt + 1e-3, `the sequence's last frame at ${last.toFixed(3)} s, expected about ${endSec.toFixed(3)} s`);

const phase = (a) => (a < blinkSec ? 'blink' : a < blinkSec + P.fireSec ? 'fire' : a < blinkSec + P.fireSec + P.mushSec ? 'mush' : 'fw');
const fw = frames.filter((f) => phase(f.age) === 'fw');
const fire = frames.filter((f) => phase(f.age) === 'fire'), mush = frames.filter((f) => phase(f.age) === 'mush');
const span = (fs) => fs.at(-1).age - fs[0].age;
assert.ok(fire.length >= 5, `the fireball shows in ${fire.length} frames at ${FPS} fps (at least 5)`);
assert.ok(Math.abs(span(fire) - P.fireSec) <= 2 * maxDt, `fireball spans ${span(fire).toFixed(3)} s, expected about ${P.fireSec}`);
assert.ok(Math.abs(span(fw) - P.fwSec) <= 2 * maxDt, `fireworks span ${span(fw).toFixed(3)} s, expected about ${P.fwSec}`);
assert.ok(Math.abs(span(mush) - P.mushSec) <= 2 * maxDt, `mushroom spans ${span(mush).toFixed(3)} s, expected about ${P.mushSec}`);

const rgb = (fr, i) => [fr[i * 3], fr[i * 3 + 1], fr[i * 3 + 2]];
for (let c = 0; c < COLS; c++) {
  // fireball: red/orange, no blue, full brightness, reaches the top LED
  let top = -1, peak = 0;
  for (const f of fire) for (let i = 0; i < N; i++) { const [R, G, B] = rgb(f.cols[c], i); if (R || G || B) { top = Math.max(top, i); assert.equal(B, 0, `col ${c} fireball LED ${i} has blue`); assert.ok(R >= G, `col ${c} fireball LED ${i} not red/orange (${R},${G},${B})`); } peak = Math.max(peak, R); }
  assert.equal(top, N - 1, `col ${c}: the fireball reaches LED ${top}, not the top`);
  assert.equal(peak, 255, `col ${c}: fireball peak red ${peak}`);
  // mushroom: the white cap reaches capLen LEDs down from the top at full white; dark by the end of the phase
  let capMax = 0;
  for (const f of mush) { let k = 0; while (k < N && rgb(f.cols[c], N - 1 - k).every((v) => v === 255)) k++; capMax = Math.max(capMax, k); }
  assert.ok(capMax >= Math.round(P.capLen * 0.8) && capMax <= P.capLen, `col ${c}: full-white cap reached ${capMax} LEDs (capLen ${P.capLen}, the lowest 20 % glows warm)`);
  const lastMush = mush.at(-1).cols[c].reduce((a, v) => Math.max(a, v), 0);
  assert.ok(lastMush < 40, `col ${c}: the mushroom has not faded by its end (max byte ${lastMush})`);
  // no dead gap: every frame from the fireball to the end has something lit
  const peakOf = (f) => f.cols[c].reduce((a, v) => Math.max(a, v), 0);
  const dark = frames.filter((f) => f.age >= blinkSec && f.age < endSec - 2 * maxDt && f.cols[c].every((v) => v === 0)).map((f) => f.age.toFixed(3));
  assert.deepEqual(dark, [], `col ${c}: all-black frames after the fireball started (s into the sequence)`);
  let trailing = 0; for (let k = frames.length - 1; k >= 0 && peakOf(frames[k]) === 0; k--) trailing++;
  assert.ok(trailing <= 2, `col ${c}: ${trailing} all-black frames at the end of the sequence before FIGHT (at most 2)`);
  // fireworks end by fading, not by a cut: the last 3 frames are dimmer than any frame in the first 60 % of the phase's peak
  const early = Math.max(...fw.filter((f) => f.age < blinkSec + P.fireSec + P.mushSec + 0.6 * P.fwSec).map(peakOf));
  const lastPeak = Math.max(...frames.slice(-3).map(peakOf));
  assert.ok(lastPeak < 0.25 * early, `col ${c}: the fireworks end at brightness ${lastPeak} of ${early}: cut off, not faded`);
}
console.log(`ok: ${COLS} columns at ${FPS} fps +-30 %: fireball ${fire.length} frames / ${span(fire).toFixed(3)} s, mushroom ${mush.length} frames / ${span(mush).toFixed(3)} s, last frame ${last.toFixed(3)} s of ${endSec.toFixed(3)}; same phase on every column; fireworks ${fw.length} frames / ${span(fw).toFixed(3)} s fade out; no black gap after the fireball`);
