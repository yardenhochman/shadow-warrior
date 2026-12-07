// The white ring (effects/ring.js): off = the frames of before; on = a band centred on the rise column's own head, added over the dance.   node simulator/web/lab/test/ring_check.mjs
//  1. ring off (default, explicit, shape "column") gives frames BIT-IDENTICAL to a run where the ring file does not exist; the column hidden with the ring off draws less;
//  2. the ring's centre follows rise.js head() frame by frame up and down (same curve, same seconds), its peak scales with the punch power (riseHeight), and nothing is
//     drawn once the fall ends; own rise / fall seconds move the peak; the trail sits behind (below when rising, above when falling), 0 = none;
//  3. composed over the FIGHT tab's dance: pixels away from the ring keep the dance's exact colours, the ring's pixels are lit, light only ever adds;
//  4. params: strong punches thicker / brighter, tint, brightness, the shape control's writes.
import * as FIGHT from '../effects/fight.js';
import * as PUNCH from '../effects/punch.js';
import { noV2 } from './oldlook.mjs';
import * as RISE from '../effects/rise.js';
import * as RING from '../effects/ring.js';
import * as FLASH from '../effects/flash.js';
import * as TIERFX from '../effects/tierfx.js';
import { SHAPES, shapeOf, shapeWrites } from '../punchlayers.js';
import { riseHeight, riseUpSec } from '../fxlib.js';
import { FightState, fxRowsOf } from '../fightfx.js';
import { StripPipe } from '../pipeline.js';
import { scorePunch } from '../../js/scoring.js';
import { defaults } from '../../js/config.js';

let bad = 0;
const check = (ok, msg) => { if (!ok) { bad++; console.log(`FAIL  ${msg}`); } else console.log(`ok    ${msg}`); };
const N = 180, DT = 1 / 60, COLS = 5, cfg = defaults();
const MODS = { fight: FIGHT, punch: noV2(PUNCH), rise: RISE, ring: RING, flash: FLASH, tierfx: TIERFX };
const NORING = { fight: FIGHT, punch: noV2(PUNCH), rise: RISE, flash: FLASH, tierfx: TIERFX };   // "before": the ring file does not exist
const paramsOfStore = (stored, mods) => (name) => { const defs = mods[name]?.params || [], saved = stored[name] || {}, out = {}; for (const d of defs) out[d.key] = d.type === 'color' ? (/^#[0-9a-f]{6}$/i.test(saved[d.key] ?? '') ? saved[d.key] : d.def) : Number.isFinite(saved[d.key]) ? saved[d.key] : d.def; return out; };

/** B frames of ONE punch (frame 3) through `stage` (the FIGHT tab: dance + punch): { t, cols[5] } per frame. */
function run(stage, stored, { power = 80, frames = 120, mods = MODS, scene = 'inferno' } = {}) {
  const paramsOf = paramsOfStore(stored, mods), S = {}, punches = [], accents = [], res = [], fight = new FightState();
  fight.setStyle({}, {}, { rows: fxRowsOf(paramsOf('fight')), maxExtra: 1, park: { fillOn: true, fill: 0.5 } });
  const mkSub = (inp, col) => (name, t, out, opts = {}) => { const m = mods[name]; if (!m) return null; const si = { ...inp, col, opts, sub: mkSub(inp, col), p: paramsOf(name), shared: (S[`${name}@shared`] ??= {}), state: (S[col ? `${name}#${col + 1}` : name] ??= {}) }; if (opts.probe && m.colour) return m.colour(t, si); m.render(t, si, out || new Float32Array(N * 3)); return null; };
  let id = 0, pu = null;
  for (let f = 0; f < frames; f++) {
    const t = (f + 1) * DT;
    if (f === 2) { const sc = scorePunch(cfg, power, 1); pu = { id: ++id, t, power, intensity: sc.intensity, strong: sc.strong, festive: sc.festive }; punches.push(pu); fight.punch(power, { intensity: sc.intensity, scene }); }
    fight.advance(DT);
    const inp = { n: N, dt: DT, t, elapsed: t, energy: 0, level: 0, shouts: [], punches, beat: { grid: null, t }, scene, cfg, pipe: new StripPipe(), accents, paramsOf, meter: fight, fight, cols: COLS };
    inp.sub = mkSub(inp, 0);
    const cols = [];
    for (let c = 0; c < COLS; c++) { const o = new Float32Array(N * 3); mods[stage].render(t, { ...inp, col: c, sub: mkSub(inp, c), shared: (S[`${stage}@shared`] ??= {}), p: paramsOf(stage), state: (S[c ? `${stage}#${c + 1}` : stage] ??= {}) }, o); cols.push(o); }
    res.push({ t, cols });
  }
  return { res, pu };
}
const same = (A, B) => A.length === B.length && A.every((f, i) => f.cols.every((c, j) => c.every((v, k) => v === B[i].cols[j][k])));

// ---------------------------------------------------------------- the ring alone: ring.render on a dark strip, the rise's own head as the reference
const RD = Object.fromEntries(RISE.params.map((d) => [d.key, d.def]));
function solo(power, ringP = {}, riseP = {}, { frames = 150, col = 2 } = {}) {
  const rp = { ...RD, ...riseP }, p = { ...Object.fromEntries(RING.params.map((d) => [d.key, d.def])), ringOn: 1, ...ringP };
  const paramsOf = (n) => (n === 'rise' ? rp : p), sc = scorePunch(cfg, power, 1), pu = { id: 1, t: 0.05, power, intensity: sc.intensity, strong: sc.strong, festive: sc.festive };
  const st = {}, ref = {}, out = [];
  for (let f = 1; f <= frames; f++) {
    const t = f * DT, o = new Float32Array(N * 3);
    const base = { n: N, punches: f * DT >= pu.t ? [pu] : [], scene: 'inferno', cfg, pipe: new StripPipe(), paramsOf, col, cols: COLS };
    RING.render(t, { ...base, p, state: st }, o);
    const h = RISE.head(t, { ...base, p: { ...rp, riseOn: 1, height: rp.height * (ringP.height ?? 1), upSec: (ringP.upMs ?? 0) / 1000, downSec: (ringP.downMs ?? 0) / 1000 }, state: ref });
    out.push({ t, o, h });
  }
  return { out, pu, k: Math.min(1, sc.intensity / 100) };
}
const px = (o) => { const a = []; for (let i = 0; i < N; i++) a.push(Math.max(o[i * 3], o[i * 3 + 1], o[i * 3 + 2])); return a; };
const centroid = (o) => { const a = px(o); let s = 0, m = 0; a.forEach((v, i) => { s += v * i; m += v; }); return m > 0 ? s / m : null; };
const lit = (o) => px(o).filter((v) => v > 1e-4).length;
const peakLed = (o) => { const a = px(o); let top = -1; a.forEach((v, i) => { if (v > 0.05) top = i; }); return top; };

{
  const A = solo(80, { trail: 0, soft: 0.5, thickByPower: 0, brightByPower: 0 }), pk = Math.max(...A.out.map((f) => f.h));
  let worst = 0, n = 0, rising = 0, falling = 0, prevH = 0, peakT = 0;
  for (const f of A.out) {
    if (f.h > pk * 0.15 && f.h < pk - 0.01 || f.h > pk * 0.15) { const c = centroid(f.o); if (c != null && f.h > 3) { worst = Math.max(worst, Math.abs(c - f.h)); n++; } }
    if (f.h > prevH + 1e-9) rising++; else if (f.h < prevH - 1e-9) falling++;
    if (f.h === pk) peakT = f.t;
    prevH = f.h;
  }
  check(n > 12 && worst < 0.6, `ring centre = the rise column's head every frame, up and down (${n} frames, worst gap ${worst.toFixed(2)} LED)`);
  check(rising > 5 && falling > 5, `the ring rises (${rising} frames) and falls (${falling} frames)`);
  const t0 = A.pu.t + RD.flashMs / 1000, tu = riseUpSec(A.k) / RD.speed, tPeak = t0 + tu * (1 - RD.startAt);   // the lab look starts startAt of the way up
  check(Math.abs(pk - riseHeight(A.k) * (N - 1)) < 2.5   /* sampled at 60 fps */ && Math.abs(peakT - tPeak) <= DT * 1.5, `peak ${pk.toFixed(1)} LED = riseHeight(power 80) x strip, reached at ${peakT.toFixed(3)} s = flash + the rise column's seconds (${tPeak.toFixed(3)} s)`);
  const last = [...A.out].reverse().find((f) => lit(f.o) > 0), endT = t0 + 2 * tu;
  check(last && last.t <= endT + DT && A.out.filter((f) => f.t > endT + DT).every((f) => lit(f.o) === 0), `nothing after the fall ends (last lit frame ${last?.t.toFixed(3)} s, fall ends ${endT.toFixed(3)} s)`);
  check(A.out.filter((f) => f.t < t0 - 1e-6).every((f) => lit(f.o) === 0), 'nothing before the rise starts (the flash plays first)');
  // heights by power
  const peaks = [30, 55, 80, 95].map((pw) => { const S = solo(pw, {}, {}), top = Math.max(...S.out.map((f) => peakLed(f.o))); return { pw, top, want: riseHeight(S.k) * (N - 1) }; });
  check(peaks.every((x, i) => i === 0 || x.top > peaks[i - 1].top) && peaks.every((x) => x.top >= x.want && x.top - x.want <= 8), `peak height scales with power (the soft edge adds a few LEDs): ${peaks.map((x) => `${x.pw}->${x.top} (rise ${x.want.toFixed(0)})`).join(', ')}`);
  // the rise params carry over: speed x2 halves the time, height x0.5 halves the peak, the power range gates
  const fast = solo(80, { trail: 0 }, { speed: 2 }), fastLast = [...fast.out].reverse().find((f) => lit(f.o) > 0);
  check(fastLast.t < last.t - 0.05 && Math.max(...solo(80, { trail: 0 }, { height: 0.5 }).out.map((f) => f.h)) < pk * 0.55, 'the rise\'s speed and height params move the ring too');
  check(solo(20, {}, { fromPower: 40 }).out.every((f) => lit(f.o) === 0) && solo(80, { toPower: 50 }).out.every((f) => lit(f.o) === 0), 'below the rise\'s from-power / above the ring\'s own to-power: no ring');
  // own seconds
  const slow = solo(80, { trail: 0, upMs: 400, downMs: 100 }), sp = Math.max(...slow.out.map((f) => f.h)), spT = slow.out.find((f) => f.h === sp).t;
  check(Math.abs(spT - (t0 + 0.4 * (1 - RD.startAt))) <= DT * 1.5 && Math.abs(sp - pk) < 2.5, `own rise 400 ms / fall 100 ms: same peak, reached at ${spT.toFixed(3)} s (want ${(t0 + 0.4 * (1 - RD.startAt)).toFixed(3)})`);
  // trail: behind the ring
  const T0 = solo(80, { trail: 0 }), T1 = solo(80, { trail: 12 }), midUp = A.out.find((f) => f.h > pk * 0.5 && f.t < peakT), midDn = A.out.find((f) => f.h > pk * 0.5 && f.t > peakT + DT);
  const at = (S, f0) => S.out.find((f) => f.t === f0.t).o;
  const below = (o, h) => px(o).slice(0, Math.floor(h - 6)).reduce((a, v) => a + v, 0), above = (o, h) => px(o).slice(Math.ceil(h + 6)).reduce((a, v) => a + v, 0);
  check(below(at(T0, midUp), midUp.h) === 0 && below(at(T1, midUp), midUp.h) > 0.1 && above(at(T1, midUp), midUp.h) === 0, 'trail 12 while rising: light below the ring only; trail 0: none');
  check(above(at(T0, midDn), midDn.h) === 0 && above(at(T1, midDn), midDn.h) > 0.1 && below(at(T1, midDn), midDn.h) === 0, 'trail 12 while falling: light above the ring only');
  // thickness / brightness / tint
  const wid = (S, f0) => lit(at(S, f0)), bright = (S, f0) => Math.max(...px(at(S, f0)));
  const thin = solo(40, { trail: 0, thick: 2, thickByPower: 0 }), thick = solo(40, { trail: 0, thick: 6, thickByPower: 0 }), mid = thin.out.find((f) => f.h > 5);
  check(wid(thick, mid) > wid(thin, mid) + 2, `thickness: 2 LED ring lights ${wid(thin, mid)} LEDs, 6 LED ring ${wid(thick, mid)}`);
  const w40 = solo(30, { trail: 0, thickByPower: 1, brightByPower: 0.6 }), w95 = solo(98, { trail: 0, thickByPower: 1, brightByPower: 0.6 }), f40 = w40.out.find((f) => f.h > 8), f95 = w95.out.find((f) => f.h > 8);
  check(wid(w95, f95) > wid(w40, f40) && bright(w95, f95) > bright(w40, f40), `a strong punch is thicker (${wid(w40, f40)} -> ${wid(w95, f95)} LEDs) and brighter (${bright(w40, f40).toFixed(2)} -> ${bright(w95, f95).toFixed(2)})`);
  const flat = solo(30, { trail: 0, thickByPower: 0, brightByPower: 0 }), flat2 = solo(98, { trail: 0, thickByPower: 0, brightByPower: 0 });
  check(wid(flat, flat.out.find((f) => f.h > 8)) === wid(flat2, flat2.out.find((f) => f.h > 8)), 'by-power off: the same thickness for weak and strong');
  const wh = solo(80, { trail: 0 }), tn = solo(80, { trail: 0, tint: 1 }), fw = wh.out.find((f) => f.h > 20), cw = at(wh, fw), ct = at(tn, fw), i = px(cw).indexOf(Math.max(...px(cw)));
  check(Math.abs(cw[i * 3] - cw[i * 3 + 1]) < 1e-6 && Math.abs(cw[i * 3 + 1] - cw[i * 3 + 2]) < 1e-6 && ct[i * 3 + 2] < ct[i * 3] * 0.5, 'default colour is white (equal R G B); tint 1 takes the scene colour');
  check(solo(80, { level: 0.5, trail: 0 }).out.every((f) => Math.max(...px(f.o)) <= 0.5 + 1e-6), 'brightness 0.5 caps the ring at 0.5');
  check(solo(80, { ringOn: 0 }).out.every((f) => lit(f.o) === 0), 'ringOn 0: draws nothing');
}

// ---------------------------------------------------------------- off = before; on = added over the dance
{
  const before = run('fight', {}, { mods: NORING }).res;
  check(same(before, run('fight', {}).res), 'ring off (the default, FIGHT tab with the dance): frames bit-identical to a run without the ring file');
  check(same(before, run('fight', { ring: { ringOn: 0 }, rise: { colOn: 1 } }).res) && same(before, run('fight', { ring: { ringOn: 0, thick: 9, trail: 40 } }).res), 'ring off with other ring values stored, column shown: still bit-identical');
  check(same(before, run('fight', { rise: { colOn: 1 }, punch: { ring: 1 } }).res), 'shape "column" (colOn 1, ringOn 0) = before');
  const whole = run('punch', {}, { mods: NORING }).res;
  check(same(whole, run('punch', {}).res), 'ring off: the whole-punch tab is identical too');
  const hidden = run('fight', { rise: { colOn: 0 } }).res, ringOnly = run('fight', { rise: { colOn: 0 }, ring: { ringOn: 1 } }).res, both = run('fight', { ring: { ringOn: 1 } }).res;
  check(!same(before, hidden) && !same(hidden, ringOnly) && !same(before, both) && !same(ringOnly, both), 'column hidden / ring only / both / column only are four different looks');
  // away from the ring the dance keeps its exact colours: compare ring-only against column-hidden-no-ring, column 2
  const { pu } = run('fight', {}), t0 = pu.t + RD.flashMs / 1000, tu = riseUpSec(Math.min(1, pu.intensity / 100));
  const ringP = Object.fromEntries(RING.params.map((d) => [d.key, d.def]));
  let checkedFrames = 0, badPx = 0, litRing = 0, lowerLit = 0, minusPx = 0;
  const refSt = {};
  hidden.forEach((hf, fi) => {
    const t = hf.t, h = RISE.head(t, { p: { ...RD, riseOn: 1 }, state: refSt, n: N, punches: [pu], col: 2, cols: COLS }), rf = ringOnly[fi];
    if (t < t0 + 0.02 || t > t0 + 2 * tu - 0.02) return;
    const half = ringP.thick * (1 + ringP.thickByPower * Math.min(1, pu.intensity / 100)) / 2, reach = half + 0.5 + ringP.soft * 1.5 + ringP.trail + 1;
    checkedFrames++;
    for (let i = 0; i < N; i++) for (let c = 0; c < 3; c++) {
      const a = hf.cols[2][i * 3 + c], b = rf.cols[2][i * 3 + c];
      if (b < a - 1e-9) minusPx++;
      if (Math.abs(i - h) > reach && a !== b) badPx++;
      if (Math.abs(i - h) <= half && b > a + 0.2) litRing++;
    }
    if (h > 20 && px(rf.cols[2]).slice(0, Math.floor(h - reach)).every((v, i) => v === px(hf.cols[2])[i])) lowerLit++;
  });
  check(checkedFrames > 10 && badPx === 0, `pixels away from the ring keep the dance's exact values (${checkedFrames} frames of the rise and fall, ${badPx} changed)`);
  check(litRing > 20 && minusPx === 0, `the ring's own pixels are brighter than the dance below it (${litRing} px), and light only ever adds (${minusPx} dimmed)`);
  check(lowerLit > 5, 'below the ring the dance is intact while the ring climbs');
}

// ---------------------------------------------------------------- the "צורת העלייה" control's writes
{
  const names = SHAPES.map((s) => s.name).join('/');
  const P = (sh) => { const st = { rise: { colOn: 1 }, ring: { ringOn: 0 } }; for (const [fx, k, v] of shapeWrites(sh)) st[fx][k] = v; return st; };
  check(names === 'עמוד/טבעת/שניהם' && SHAPES.every((sh) => shapeOf(P(sh)) === sh), `the control: ${names}, every choice reads back as itself`);
  check(shapeOf({ rise: { colOn: 0 }, ring: { ringOn: 0 } }) === null && RISE.params.find((d) => d.key === 'colOn').def === 1 && RING.params.find((d) => d.key === 'ringOn').def === 0, 'defaults = עמוד (column shown, ring off); neither on reads as no choice');
}
console.log(bad ? `${bad} FAILED` : 'all ok');
process.exit(bad ? 1 : 0);
