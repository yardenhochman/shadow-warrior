// The FIGHT tab's "המכה עצמה" rows (punchlayers.js, lab.js punchLayers) and the one source of truth behind them:   node simulator/web/lab/test/punch_layers_check.mjs
//  1. the rows are the flash / rise params themselves: every row's defs exist in effects/flash.js / rise.js, every param of those groups is reachable from a row
//     (the rise's base colour sits in the rise row too), the strong colour writes both files, nothing else does, summaries and timing rows are well formed;
//  2. the FIGHT tab's punch (stage 'fight' -> punch.js -> flash.js / rise.js) reads the SHARED stored params through paramsOf (the lab's own: swlab:p:<effect> over
//     the defs): strongColor / strongOn / flashOn / riseOn / strongFrom change or remove the matching pixels in the B frames of a strong punch (95), while the
//     defaults give frames identical to a run without any stored value, and the whole-punch tab shows the same change;
//  3. the FIGHT timing tab lists every layer on the punch-power axis.
import * as FIGHT from '../effects/fight.js';
import * as PUNCH from '../effects/punch.js';
import * as RISE from '../effects/rise.js';
import * as RING from '../effects/ring.js';
import * as FLASH from '../effects/flash.js';
import * as TIERFX from '../effects/tierfx.js';
import { LAYERS, layerDefs, layerWrites, summaryOf, layerTimelineRows, STRONG_KEYS } from '../punchlayers.js';
import { FightState, fxRowsOf } from '../fightfx.js';
import { StripPipe } from '../pipeline.js';
import { oldLook, noV2 } from './oldlook.mjs';
import { scorePunch } from '../../js/scoring.js';
import { defaults } from '../../js/config.js';

let bad = 0;
const check = (ok, msg) => { if (!ok) { bad++; console.log(`FAIL  ${msg}`); } else console.log(`ok    ${msg}`); };
// the flash / rise / fight files at their pre-7.12 lab defaults (oldlook.mjs): these checks look for the magenta strong colour and an all-off table
const MODS = { fight: oldLook('fight', FIGHT), punch: noV2(PUNCH), rise: oldLook('rise', RISE), ring: RING, flash: oldLook('flash', FLASH), tierfx: TIERFX }, modOf = (fx) => MODS[fx];
const cfg = defaults(), N = 180, DT = 1 / 30, COLS = 5;

// ---------------------------------------------------------------- 1. the rows
{
  check(LAYERS.length === 9 && LAYERS.every((L) => L.name && L.help && /[֐-׿]/.test(L.name)), '9 layer rows, each with a Hebrew name and help');
  check(LAYERS.every((L) => layerDefs(L, modOf).length > 0 && layerDefs(L, modOf).some((d) => d.key === L.on)), 'every row finds its params and its on/off switch in the flash / rise file');
  const reach = { flash: new Set(), rise: new Set(), ring: new Set() };
  reach.rise.add('colOn');   // the column's visibility is the "צורת העלייה" control (shapeWrites), not a row's param
  for (const L of LAYERS) for (const d of layerDefs(L, modOf)) { reach[L.fx].add(d.key); if (L.mirror && L.keys.includes(d.key)) reach[L.mirror].add(d.key); }
  const left = (fx) => MODS[fx].params.map((d) => d.key).filter((k) => !reach[fx].has(k));
  check(left('flash').length === 0, `every flash.js param is reachable from a row (left out: ${left('flash').join(', ') || 'none'})`);
  check(left('ring').length === 0, `every ring.js param is reachable from the ring row (left out: ${left('ring').join(', ') || 'none'})`);
  check(left('rise').length === 0, `every rise.js param is reachable from a row, the base colour and its own-colour switch included (left out: ${left('rise').join(', ') || 'none'})`);
  const strong = LAYERS.find((L) => L.id === 'strongcol');
  check(STRONG_KEYS.every((k) => layerWrites(strong, k).join() === 'rise,flash' && FLASH.params.some((d) => d.key === k) && RISE.params.some((d) => d.key === k)), 'the strong colour row writes the rise AND the flash value of each of its 5 params');
  check(LAYERS.filter((L) => L !== strong).every((L) => layerDefs(L, modOf).every((d) => layerWrites(L, d.key).join() === L.fx)), 'every other row writes only its own file');
  check(layerDefs(strong, modOf).map((d) => d.key).join() === STRONG_KEYS.join(), 'the strong colour row shows on/off, colour, strong-from, festive-from and curve');
  check(layerDefs(strong, modOf).find((d) => d.key === 'strongColor').type === 'color' && strong.note.includes('וורוד'), 'the strong colour is a colour picker and the row carries the pink/purple note');
  const P = { flash: Object.fromEntries(MODS.flash.params.map((d) => [d.key, d.def])), rise: Object.fromEntries(MODS.rise.params.map((d) => [d.key, d.def])), ring: Object.fromEntries(RING.params.map((d) => [d.key, d.def])) };
  const S = LAYERS.map((L) => summaryOf(L, P, '#ff4d14'));
  check(S.every((s) => s.text && s.chips.length && s.chips.every((c) => /^#[0-9a-f]{6}$/i.test(c))), 'every summary line has text and valid colour swatches at the defaults');
  check(summaryOf(strong, P, '#ff4d14').chips.join() === '#ff26d9' && summaryOf(strong, { ...P, flash: { ...P.flash, strongColor: '#00ff00' } }, '#ff4d14').chips.length === 2, 'the strong colour summary shows the magenta, and flags a flash value that drifted apart');
  // 3. the timing rows
  const rows = layerTimelineRows();
  check(rows.every((r) => MODS[r.of].params.some((d) => d.key === r.from) && (!r.to || MODS[r.of].params.some((d) => d.key === r.to)) && (!r.peak || MODS[r.of].params.some((d) => d.key === r.peak)) && MODS[r.of].params.some((d) => d.key === r.on)), 'every timing row points at real flash / rise params');
  const ax = FIGHT.meta.axes.find((a) => a.id === 'p').rows, labels = ax.map((r) => r.label);
  check(rows.every((r) => labels.includes(r.label)) && rows.length === 9 && ax.length === 9 + 9, `the FIGHT timing tab lists the 9 layers and the 9 effects on the punch-power axis (${ax.length} rows)`);
  check(FIGHT.meta.axes.find((a) => a.id === 'f').rows.every((r) => r.of === 'fight'), 'the dance-fill axis lists only the effect rows');
}

// ---------------------------------------------------------------- 2. the FIGHT tab's frames from the stored params
// the lab's own paramsOf (lab.js): the defs over what swlab:p:<effect> holds
const paramsOfStore = (stored) => (name) => { const defs = MODS[name]?.params || [], saved = stored[name] || {}, out = {}; for (const d of defs) out[d.key] = d.type === 'color' ? (/^#[0-9a-f]{6}$/i.test(saved[d.key] ?? '') ? saved[d.key] : d.def) : Number.isFinite(saved[d.key]) ? saved[d.key] : d.def; return out; };
/** The B frames (5 columns) of a punch of `power` at frame 3 on stage `stage`, with `stored` as the shared store (`{flash:{..}, rise:{..}, fight:{..}}`). */
function run(stage, stored, power = 95, nFrames = 45, scene = 'inferno') {
  const paramsOf = paramsOfStore(stored), S = {}, punches = [], accents = [], res = [], fight = new FightState();
  fight.setStyle({}, {}, { rows: fxRowsOf(paramsOf('fight')), maxExtra: 1, park: { fillOn: true, fill: 0.5 } });
  const mkSub = (inp, col) => (name, t, out, opts = {}) => { const m = MODS[name]; if (!m) return null; const si = { ...inp, col, opts, sub: mkSub(inp, col), p: paramsOf(name), shared: (S[`${name}@shared`] ??= {}), state: (S[col ? `${name}#${col + 1}` : name] ??= {}) }; if (opts.probe && m.colour) return m.colour(t, si); m.render(t, si, out || new Float32Array(N * 3)); return null; };
  let id = 0;
  for (let f = 0; f < nFrames; f++) {
    const t = (f + 1) * DT;
    if (f === 2) { const sc = scorePunch(cfg, power, 1); punches.push({ id: ++id, t, power, intensity: sc.intensity, strong: sc.strong, festive: sc.festive }); fight.punch(power, { intensity: sc.intensity, scene }); }
    fight.advance(DT);
    const inp = { n: N, dt: DT, t, elapsed: t, energy: 0, level: 0, shouts: [], punches, beat: { grid: null, t }, scene, cfg, pipe: new StripPipe(), accents, paramsOf, meter: fight, fight, cols: COLS };
    inp.sub = mkSub(inp, 0);
    const cols = [];
    for (let c = 0; c < COLS; c++) { const o = new Float32Array(N * 3); MODS[stage].render(t, { ...inp, col: c, sub: mkSub(inp, c), shared: (S[`${stage}@shared`] ??= {}), p: paramsOf(stage), state: (S[c ? `${stage}#${c + 1}` : stage] ??= {}) }, o); cols.push(o); }
    res.push({ t, cols });
  }
  return res;
}
const pink = (o) => { let n = 0; for (let i = 0; i < o.length; i += 3) if (o[i] > 0.3 && o[i + 2] > 0.4 && o[i + 1] < 0.5 * o[i + 2] && o[i + 2] > 0.5 * o[i]) n++; return n; };
const near = (o, rgb, tol = 0.12) => { let n = 0; for (let i = 0; i < o.length; i += 3) if (Math.abs(o[i] - rgb[0]) < tol && Math.abs(o[i + 1] - rgb[1]) < tol && Math.abs(o[i + 2] - rgb[2]) < tol) n++; return n; };
const total = (fr, fn) => fr.reduce((a, f) => a + f.cols.reduce((b, c) => b + fn(c), 0), 0);
const same = (A, B) => A.length === B.length && A.every((f, i) => f.cols.every((c, j) => c.every((v, k) => v === B[i].cols[j][k])));
const both = (o) => ({ flash: o, rise: o });   // what the strong colour row writes

{
  const D = run('fight', {});
  check(total(D, pink) > 200, `FIGHT tab, strong punch 95 at the defaults: the magenta is in the B frames (${total(D, pink)} pink LED-columns)`);
  check(same(D, run('fight', { flash: {}, rise: {}, fight: {} })) && same(D, run('fight', { flash: { strongOn: 1, strongColor: '#ff26d9', flashOn: 1 }, rise: { riseOn: 1, strongColor: '#ff26d9' } })), 'defaults: frames are identical with nothing stored and with the defaults stored explicitly');
  // the strong colour row: off in both files -> no magenta anywhere; the same frames as the whole-punch tab
  const off = run('fight', { ...{ flash: { strongOn: 0 }, rise: { strongOn: 0 } } });
  check(total(off, pink) === 0 && !same(off, D), 'strong colour off (what the row writes to both files): no magenta left in the FIGHT frames');
  check(total(run('punch', { flash: { strongOn: 0 }, rise: { strongOn: 0 } }), pink) === 0, 'the whole-punch tab shows the same change (no magenta)');
  // each file separately: a change in the dedicated tab shows in FIGHT too
  const offRise = run('fight', { rise: { strongOn: 0 } }), offFlash = run('fight', { flash: { strongOn: 0 } });
  check(total(offRise, pink) < total(D, pink) && total(offRise, pink) > 0, 'rise tab alone: strong colour off removes the column\'s magenta in FIGHT, the flash echoes keep theirs');
  check(total(offFlash, pink) < total(D, pink) && total(offFlash, pink) > 0, 'flash tab alone: strong colour off removes the flash magenta in FIGHT, the column keeps its colour');
  // a new colour in both files
  const GREEN = [0, 1, 0.25], g = run('fight', { flash: { strongColor: '#00ff40' }, rise: { strongColor: '#00ff40' } });
  check(total(g, pink) === 0 && total(g, (o) => near(o, GREEN, 0.3)) > 200 && total(D, (o) => near(o, GREEN, 0.3)) === 0, 'strong colour #00ff40: FIGHT frames hold it and no magenta (the default frames hold no such green)');
  check(total(run('punch', { flash: { strongColor: '#00ff40' }, rise: { strongColor: '#00ff40' } }), (o) => near(o, GREEN, 0.3)) > 200, 'the whole-punch tab shows the same new colour');
  // from which power: 95 is strong at 75 but not at 99 (festive then): fewer pink
  const from = run('fight', { flash: { strongFrom: 99 }, rise: { strongFrom: 99 } });
  check(total(from, pink) < total(D, pink), 'strong-from 99: a punch of 95 is no longer "strong" in FIGHT (less magenta)');
  // layers on/off
  const flashFrames = (fr) => fr.filter((f) => f.cols[2].every((v, i) => Math.abs(v - f.cols[2][i % 3]) < 1e-6) && f.cols[2][0] > 0.5).length;
  check(flashFrames(D) >= 3 && flashFrames(run('fight', { flash: { flashOn: 0 } })) < flashFrames(D), `flash off (impact): the whole-strip takeover frames go away (${flashFrames(D)} -> ${flashFrames(run('fight', { flash: { flashOn: 0 } }))})`);
  const late = (fr) => fr.filter((f) => f.t > 0.4);
  const risePink = (fr) => total(late(fr), pink);
  check(risePink(D) > 0 && risePink(run('fight', { rise: { riseOn: 0 } })) < risePink(D), `rise off: the climbing column's pixels go away (${risePink(D)} -> ${risePink(run('fight', { rise: { riseOn: 0 } }))})`);
  check(total(run('fight', { rise: { sparkOn: 0 } }), (o) => o.reduce((a, v) => a + v, 0)) < total(D, (o) => o.reduce((a, v) => a + v, 0)), 'sparks off: light disappears from the FIGHT frames');
  check(!same(D, run('fight', { rise: { segment: 0 } })), 'timing segment off: the FIGHT frames change');
  // the stored value of another tab is read live, not copied once: a second run on the same store object with an edit in between
  const store = { flash: {}, rise: {} }, a = run('fight', store); store.rise.strongColor = '#00ff40'; store.flash.strongColor = '#00ff40'; const b = run('fight', store);
  check(!same(a, b), 'an edit of the shared store between two runs shows in the next FIGHT frames (read live)');
}

console.log(bad ? `${bad} FAILED` : 'all ok');
process.exit(bad ? 1 : 0);
