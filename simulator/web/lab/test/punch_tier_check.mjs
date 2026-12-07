// The whole-punch tab (effects/punch.js) and the table's effects (effects/tierfx.js): the heat ring starts at the same time whether the tab runs
// the table's effects through the flash takeover or not (7.12: punch.js called tierfx only after the takeover, so the ring's start - punch time +
// flash + rise top, read from the first frame tierfx sees the punch - came 130 ms late; the game's accent layer runs every frame).
//   node simulator/web/lab/test/punch_tier_check.mjs
// A bug this still misses: the ring's look or its time against the Rust accent layer (fight_fx_check.mjs / the game) - this is the lab's clock only.
import * as punch from '../effects/punch.js';
import * as flash from '../effects/flash.js';
import * as rise from '../effects/rise.js';
import * as tierfx from '../effects/tierfx.js';
import { defaults } from '../../js/config.js';
let bad = 0;
const check = (ok, msg) => { if (!ok) { bad++; console.log(`FAIL  ${msg}`); } else console.log(`ok    ${msg}`); };
const defs = (m) => Object.fromEntries(m.params.map((d) => [d.key, d.def]));
const N = 180, DT = 1 / 30, cfg = defaults(), MODS = { flash, rise, tierfx };
function harness(punchP) {
  const P = { punch: { ...defs(punch), dance: 0, rise: 0, v2: 0, ...punchP }, flash: defs(flash), rise: { ...defs(rise), look: 1 }, tierfx: defs(tierfx) }, S = {};
  return (t, base) => {
    const inp = { ...base, paramsOf: (n) => P[n], p: P.punch };
    inp.sub = (name, tt, out, opts = {}) => { const m = MODS[name]; if (!m) return null; const si = { ...inp, opts, p: P[name], state: (S[name] ??= {}) }; if (opts.probe && m.colour) return m.colour(tt, si); m.render(tt, si, out || new Float32Array(N * 3)); return null; };
    const out = new Float32Array(N * 3); punch.render(t, inp, out); return out;
  };
}
const pu = { id: 1, t: 0, power: 90, intensity: 90, strong: true, festive: 0 };
const accents = [{ id: 1, t: 0, preset: 'inferno', tier: 'hook', kind: 1, power: 90, gain: 1, cols: [] }];   // inferno hook 1: Heat ring
const firstDiff = (tierOn) => {
  const a = harness({ tier: tierOn }), b = harness({ tier: 0 });
  for (let k = 0; k < 60; k++) {
    const t = k * DT, base = { n: N, dt: DT, t, punches: [pu], accents, scene: 'inferno', meter: null, col: 0, cols: 1, pipe: { snap: (c) => c }, cfg };
    const x = a(t, base), y = b(t, base);
    if (x.some((v, i) => v !== y[i])) return t;
  }
  return null;
};
// the reference clock: tierfx called on every frame from the punch (what the game's accent layer does)
function refStart() {
  const st = {}, p = defs(tierfx);
  for (let k = 0; k < 60; k++) {
    const t = k * DT, out = new Float32Array(N * 3);
    tierfx.render(t, { n: N, dt: DT, t, p, state: st, punches: [pu], accents, cfg, col: 0, cols: 1, scene: 'inferno' }, out);
    if (out.some((v) => v > 0)) return t;
  }
  return null;
}
const ref = refStart(), got = firstDiff(1), flashSec = (cfg.punch_flash_ms ?? 130) / 1000;
check(ref != null && ref > flashSec, `reference: the heat ring first lights at ${ref?.toFixed(3)} s, after the ${flashSec} s flash`);
check(got != null && Math.abs(got - ref) < DT / 2 + 1e-9, `the punch tab shows the heat ring at ${got?.toFixed(3)} s, the reference clock says ${ref?.toFixed(3)} s`);
console.log(bad ? `${bad} FAILED` : 'all ok'); process.exit(bad ? 1 : 0);
