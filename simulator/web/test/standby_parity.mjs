// Parity of the STANDBY breath: the lab proto (lab/effects/standby.js with lab/pipeline.js StripPipe.snap) against the brain
// renderer's port (brain-rs/led/src/standby.rs through the committed wasm StandbyRenderer) at the same params, snap off and
// on, at a few bus brightnesses. Byte for byte, every frame of 60 s.
//   node simulator/web/test/standby_parity.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import * as lab from '../lab/effects/standby.js';
import { StripPipe } from '../lab/pipeline.js';
import * as wasm from '../js/led-wasm/shadow_warrior_led_wasm.js';

const here = fileURLToPath(new URL('.', import.meta.url));
wasm.initSync({ module: readFileSync(here + '../js/led-wasm/shadow_warrior_led_wasm_bg.wasm') });
const N = 12, DT = 1 / 30;
const P = Object.fromEntries(lab.params.map((d) => [d.key, d.def]));
assert.deepEqual(P, { hue: 138, period: 4, floor: 0.45, peak: 1, ease: 4.2, snap: 1 }, "the lab's defaults are Yarden's values");
// The lab levels in f64, the renderer in f32: where the level lands within a rounding of a byte edge the two bytes can differ
// by one, and snap can carry that one to a different level (under half a level = 0). Such a frame is counted apart ("edge"),
// found by drawing both unsnapped too; any other difference fails.
let bad = 0;
const cases = [[P, 37], [{ ...P, snap: 0 }, 37], [P, 110], [P, 255], [{ ...P, hue: 0, period: 6.6, floor: 0.35, peak: 0.8, ease: 2.5 }, 37]];
for (const [p, bus] of cases) {
  const r = new wasm.StandbyRenderer(1, N), raw = new wasm.StandbyRenderer(1, N), pipe = new StripPipe({ bri: bus });
  for (const x of [r, raw]) { x.set_style(p.hue, p.period, p.floor, p.peak); x.set_ease(p.ease); }
  if (p.snap) r.set_snap(0.7, 2.2, bus);
  const out = new Float32Array(N * 3), rawOut = new Float32Array(N * 3);
  let diff = 0, edge = 0, frames = 0, first = null;
  for (let k = 1; k <= 60 / DT; k++, frames++) {
    const t = Math.fround(k * Math.fround(DT));
    lab.render(t, { n: N, p, elapsed: t, pipe }, out);
    lab.render(t, { n: N, p: { ...p, snap: 0 }, elapsed: t, pipe }, rawOut);
    const f = r.render(t), g = raw.render(t);
    let fd = false, fe = false;
    for (let i = 0; i < N * 3; i++) {
      const L = Math.round(out[i] * 255);
      if (L === f[i]) continue;
      if (Math.abs(Math.round(rawOut[i] * 255) - g[i]) === 1) fe = true;
      else { fd = true; first ??= `t ${t.toFixed(3)} led ${(i / 3) | 0}: lab ${L} wasm ${f[i]}`; }
    }
    diff += fd; edge += fe && !fd;
  }
  r.free(); raw.free();
  const name = `hue ${p.hue} period ${p.period} ${p.floor}..${p.peak} ease ${p.ease} snap ${p.snap ? `on, bus ${bus}` : 'off'}`;
  if (diff || edge > 3) bad++;
  console.log(`${diff || edge > 3 ? 'FAIL' : 'ok  '} ${name}: ${frames} frames, ${diff} differ${first ? ` (first ${first})` : ''}, ${edge} byte-edge frame(s)`);
}
process.exit(bad ? 1 : 0);
