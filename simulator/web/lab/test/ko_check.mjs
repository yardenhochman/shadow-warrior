// Frame-for-frame check of effects/ko.js (B, JS) against the game's wasm build (A): the explosion of fight_fx.rs on a dark strip, played by
// LedRenderer.burst(); and the start time the knock-out punch gives it (flash + climb).    node simulator/web/lab/test/ko_check.mjs
import { wasm } from './wasm_node.mjs';
import * as fx from '../effects/ko.js';
import { riseUpSec } from '../fxlib.js';
const w = await wasm();
let bad = 0;
const check = (ok, msg) => { if (!ok) { bad++; console.log(`FAIL  ${msg}`); } else console.log(`ok    ${msg}`); };
const D = Object.fromEntries(fx.params.map((d) => [d.key, d.def])), N = 180, DT = 1 / 30;
const jsBytes = (p, a) => { const out = new Float32Array(N * 3); fx.explosion({ ...D, ...p }, N, a, out); return Uint8Array.from(out, (v) => Math.min(255, Math.round(v * 255))); };
// the explosion alone: wasm burst(strength) then frames; frame k is `a = (k - 1) / 30` after it began
for (const gain of [1, 0.5, 1.5]) {
  const r = new w.LedRenderer(1, N, 'fight', 'inferno'); r.set_fx_levels(1, 1, 1, 1, 0); r.render(DT); r.burst(gain);
  let worst = 0, off = 0, total = 0;
  for (let k = 1; k <= 33; k++) { const a = r.render(DT), b = jsBytes({ gain }, (k - 1) * DT); for (let i = 0; i < a.length; i++) { const d = Math.abs(a[i] - b[i]); worst = Math.max(worst, d); if (d) off++; total++; } }
  check(worst <= 2 && off <= total * 0.05, `strength ${gain}: 33 frames (to the burst_sec boundary frame, where f32 accumulation decides), worst byte diff ${worst}, ${off} of ${total} bytes differ (hex colours round to 1/255)`);
  r.free();
}
// the same with a whiter ring in the default numbers: the ring front is where the game puts it (bag 81, 2.4 strips/s)
{ const b = jsBytes({}, 0.25), front = 0.25 * 2.4 * N; let peak = 0, at = 0; for (let i = 100; i < N; i++) if (b[i * 3 + 2] > peak) { peak = b[i * 3 + 2]; at = i; } check(Math.abs(at - (0.45 * 179 + front)) <= width() + 1, `ring front at LED ${at} (game: ${Math.round(0.45 * 179 + front)})`); }
function width() { return 0.12 * N + 3; }
// start of the explosion after a knock-out punch of power 95: the game's last_peak (flash 0.13 + climb 0.30 - 0.14 k)
{ const s = fx.startAfter({ ...D }, { cfg: { punch_flash_ms: 130 } }, 0.95); check(Math.abs(s - (0.13 + riseUpSec(0.95))) < 1e-9 && Math.abs(s - 0.297) < 1e-3, `starts ${s.toFixed(3)} s after the punch (flash + climb)`); }
check(jsBytes({ gain: 0 }, 0.1).every((v) => v === 0), 'gain 0 = no explosion');
check(jsBytes({}, 1.2).every((v) => v === 0), 'nothing after burst_sec');
check(jsBytes({ whiteColor: '#000000', glowColor: '#000000' }, 0.05).every((v) => v === 0), 'black colours = dark');
check(jsBytes({ ringOn: 0, glowOn: 0 }, 0.3).every((v) => v === 0), 'flash gone by 0.3 s with ring and glow off');
console.log(bad ? `${bad} FAILED` : 'all ok'); process.exit(bad ? 1 : 0);
