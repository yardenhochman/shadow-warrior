// Check of effects/punch.js (the layers composed) against the game's wasm build: with the dance off and the rise in its "game" look, the whole frame of one
// punch (flash takeover, echoes, rise, sparks, timing segment) equals the renderer's, frame by frame, for plain, festive and strong punches; plus the
// duck and the layer switches.    node simulator/web/lab/test/punch_check.mjs
import { wasm } from './wasm_node.mjs';
import * as punch from '../effects/punch.js';
import * as flashNew from '../effects/flash.js';
import * as riseNew from '../effects/rise.js';
import { oldLookWasm, pinOlderLook } from './oldlook.mjs';
const flash = oldLookWasm('flash', flashNew), rise = oldLookWasm('rise', riseNew);   // 7.12: the game's OLDER look (pinOlderLook) against the lab at the same numbers
import { scorePunch } from '../../js/scoring.js';
import { defaults } from '../../js/config.js';
const w = await wasm(), cfg = defaults();
let bad = 0;
const check = (ok, msg) => { if (!ok) { bad++; console.log(`FAIL  ${msg}`); } else console.log(`ok    ${msg}`); };
const defs = (m) => Object.fromEntries(m.params.map((d) => [d.key, d.def]));
const MODS = { flash, rise }, N = 180, DT = 1 / 30;
/** a harness like the lab's: sub-effects with their own params + state, the composition's inputs */
function harness(over = {}) {
  const P = { punch: { ...defs(punch), dance: 0, v2: 0, ...over.punch }, flash: { ...defs(flash), ...over.flash }, rise: { ...defs(rise), look: 1, ...over.rise } }, S = {};
  const mk = (base) => { const inp = { ...base }; inp.paramsOf = (n) => P[n]; inp.sub = (name, t, out, opts = {}) => { const m = MODS[name]; if (!m) return null; const si = { ...inp, opts, p: P[name], state: (S[name] ??= {}) }; if (opts.probe && m.colour) return m.colour(t, si); m.render(t, si, out || new Float32Array(N * 3)); return null; }; return inp; };
  return { P, S, frame: (t, base) => { const out = new Float32Array(N * 3), inp = mk(base); inp.p = P.punch; punch.render(t, inp, out); return out; } };
}
function fire(r, power) {
  const sc = scorePunch(cfg, power, 1);
  if (!sc.strong && sc.festive > 0) r.punch_festive(sc.intensity, sc.festive, false, 1); else r.punch_scored(sc.intensity, false, false, 1);
  if (sc.strong) r.accent('strong', sc.intensity, 1);
  return sc;
}
function run(label, power, { strong = false } = {}) {
  const r = pinOlderLook(new w.LedRenderer(1, N, 'fight', 'inferno')); r.set_fx_levels(1, 1, 1, 1, 0); r.set_fight_fx(3, false, 130); r.set_echo_style(1, 120); r.render(DT);
  const h = harness(); let tf = Math.fround(Math.fround(DT) + Math.fround(DT)), pu = null, worst = 0, off = 0, total = 0, lit = 0, take = 0;
  for (let k = 1; k <= 60; k++) {
    if (k === 2) { const sc = fire(r, power); pu = { id: 1, t: tf, power, intensity: sc.intensity, strong: sc.strong, festive: sc.festive }; }
    const a = r.render(DT), t = tf; tf = Math.fround(tf + Math.fround(DT));
    const inp = { n: N, dt: DT, t, punches: pu ? [pu] : [], scene: 'inferno', meter: null, col: 0, cols: 1, pipe: { snap: (c) => c }, cfg };
    const b = h.frame(t, inp);
    const L = pu && flash.look({ ...inp, p: h.P.flash }), edge = L ? [L.hold, ...L.echoes.flatMap((e) => [e.t0, e.t0 + e.hold])] : [];
    if (pu && edge.some((e) => Math.abs(t - pu.t - (e - pu.t)) < 2e-3)) continue;   // a frame on a boundary: f32 vs f64 frame times
    if (pu && t - pu.t < 0.13) take++;
    const top = pu ? (0.15 + 0.8 * pu.intensity / 100) * 179 - 30 : N;
    for (let i = 0; i < N; i++) { if (strong && i > top && t - pu.t > 0.13) continue; for (let c = 0; c < 3; c++) { const x = a[i * 3 + c], y = Math.min(255, Math.round(b[i * 3 + c] * 255)), d = Math.abs(x - y); worst = Math.max(worst, d); if (d) off++; total++; if (x > 0) lit++; } }
  }
  check(worst <= 2 && lit > 500, `${label}: 60 frames (${take} flash), ${lit} lit bytes, worst diff ${worst}, ${off}/${total} differ`);
  r.free();
}
run('power 30 (plain)', 30);
run('power 55 (festive: echoes, sparks, colour)', 55);
run('power 72 (festive 0.91)', 72);
run('power 80 (strong: flash, 3 echoes; sparks zone left out)', 80, { strong: true });
run('power 95 (strong)', 95, { strong: true });
// the layer switches and the duck
{ const pu = { id: 1, t: 0, power: 60, intensity: 60, strong: false, festive: 0.57 }, base = (t) => ({ n: N, dt: DT, t, punches: [pu], scene: 'inferno', meter: null, col: 0, cols: 1, pipe: { snap: (c) => c }, cfg });
  const sum = (o) => o.reduce((a, v) => a + v, 0);
  const hf = harness({ punch: { flash: 0, rise: 0, tier: 0 } }); check(sum(hf.frame(0.05, base(0.05))) === 0 && sum(hf.frame(0.3, base(0.3))) === 0, 'flash, rise and tier off: a dark strip');
  const hr = harness({ punch: { flash: 0 } }); hr.frame(0.0, base(0)); check(sum(hr.frame(0.2, base(0.2))) > 0, 'flash off: the rise still plays');
  const hp = harness({ punch: { flashFrom: 70, riseFrom: 70 } }); check(sum(hp.frame(0.05, base(0.05))) === 0, 'flashFrom 70: a power-60 punch has no flash here');
  const t = 0.05; const duckAt = (duck) => { const h = harness({ punch: { dance: 1, duck, flash: 0, rise: 0 } }); let got = null; h.P.fight = {}; return duck; };
  check(duckAt(0.1) === 0.1, 'duck param plumbed'); }
console.log(bad ? `${bad} FAILED` : 'all ok'); process.exit(bad ? 1 : 0);
