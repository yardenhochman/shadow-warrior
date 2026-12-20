// Punch v2 (lab proto, Yarden 7.12): the new punch in effects/punch.js + punchv2.js.   node simulator/web/lab/test/punch_v2_check.mjs
// Every check runs the lab's own composition frame by frame (the harness mirrors lab.js frame / makeSub / paramsOf), 5 columns folded like the strip.
//  1. switch OFF = the old frames: BIT-IDENTICAL to the tree before this change (git BASE) for every punch kind, dark strip and dance, parked and live meter, with Yarden's
//     stored 6.12 values; every old param keeps its key, range and default; the v2 keys are new (nothing stored is reinterpreted); v2 is ON by default (a store that never set it);
//  2. per kind (weak / medium / strong / on the beat / combo) on a dark strip: the whole strip is covered <= 100 ms (definition: punchv2.js coverOf), the peak flash is inside the
//     sliders (never 1.0), weak = short + dim + no ring, medium / strong have a ring, strong is brighter + faster + thicker, the beat has two rings that meet in the middle, a combo
//     is the scene's colour and has no white, kinds come from the punch alone (power, streak, beat grid, forced), sliders move the numbers;
//  3. nothing moves downward after the rise (top edge and ring head never decrease; the beat's upper ring only moves inward); the three legacy "descents" each come back with their
//     own switch (and the old look does fall, so this check can fail); the new ring is the only thing that rises;
//  4. same punch kind twice (and a rerun) gives the same frames; no randomness;
//  5. dance kick: bigger with power and slider, gone after v2KickMs, taller + brighter; full meter: low flash + dimmed column;
//  6. hard combo, full meter (FIGHT tab, strong punches every 0.35 s for 5 s): the dance is visible in >= 70 % of the frames (visible = NOT covered and the dance layer is lit), old look measured;
//  7. the numbers old vs v2 per kind are printed (info lines) for the report.
// A bug this still misses: how it LOOKS on the real strip (the pipeline's gamma, dither and the 37 bus brightness change the dim levels) and the lab page wiring (punch_v2_e2e.mjs).
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as FIGHT from '../effects/fight.js';
import * as PUNCH from '../effects/punch.js';
import * as RISE from '../effects/rise.js';
import * as RING from '../effects/ring.js';
import * as FLASH from '../effects/flash.js';
import * as TIERFX from '../effects/tierfx.js';
import * as DANCE from '../effects/dance.js';
import * as FULL from '../effects/fullstrip.js';
import * as FX from '../fightfx.js';
import * as V2 from '../punchv2.js';
import { STAGE_OVERRIDES } from '../tabs.js';
import { StripPipe } from '../pipeline.js';
import { scorePunch } from '../../js/scoring.js';
import { defaults } from '../../js/config.js';
import { patchOldTreeRest80 } from './rest80_patch.mjs';

const here = dirname(fileURLToPath(import.meta.url)), lab = join(here, '..'), BASE = '4829c2f';
let bad = 0;
const check = (ok, msg) => { if (!ok) { bad++; console.log(`FAIL  ${msg}`); } else console.log(`ok    ${msg}`); };
const info = (msg) => console.log(`info  ${msg}`);
const N = 180, COLS = 5, cfg = defaults();
const grids = JSON.parse(readFileSync(join(lab, '../../../music/beats.json'), 'utf8')), SONG = grids[Object.keys(grids)[0]];

// ---------------------------------------------------------------- the tree before this change (git archive of BASE)
const dir = mkdtempSync(join(tmpdir(), 'punchv2-'));
let OLD = null;
try {
  const root = execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: lab, encoding: 'utf8' }).trim();
  writeFileSync(join(dir, 'old.tar'), execFileSync('git', ['archive', BASE, 'simulator/web/lab', 'simulator/web/js'], { cwd: root, maxBuffer: 1 << 28 }));
  execFileSync('tar', ['-xf', join(dir, 'old.tar'), '-C', dir]); writeFileSync(join(dir, 'package.json'), '{"type":"module"}');
  patchOldTreeRest80(dir); // the dance's 9.12 rest height is not under test here: the old tree gets it too
  const b = join(dir, 'simulator/web/lab');
  OLD = { fx: await import(join(b, 'fightfx.js')), mods: Object.fromEntries(await Promise.all(['fight', 'punch', 'rise', 'ring', 'flash', 'tierfx', 'dance', 'fullstrip'].map(async (n) => [n, await import(join(b, `effects/${n}.js`))]))) };
} catch (e) { check(false, `could not load the tree before the change (${BASE}) from git: ${e.message}`); }
const NEW = { fx: FX, mods: { fight: FIGHT, punch: PUNCH, rise: RISE, ring: RING, flash: FLASH, tierfx: TIERFX, dance: DANCE, fullstrip: FULL } };

// ---------------------------------------------------------------- the lab's harness (lab.js: paramsOf, makeSub, frame, punch)
const paramsOfStore = (stored, mods, stageId) => (name) => {
  const defs = mods[name]?.params || [], saved = stored[name] || {}, out = {};
  for (const d of defs) out[d.key] = d.type === 'color' ? (/^#[0-9a-f]{6}$/i.test(saved[d.key] ?? '') ? saved[d.key] : d.def) : Number.isFinite(saved[d.key]) ? saved[d.key] : d.def;
  return Object.assign(out, STAGE_OVERRIDES[stageId]?.[name]);
};
/**
 * Runs `stage` ('punch' = the dark strip, 'fight' = dance + punch, 'dance') for `frames` frames at `dt`. script = [{ t, power, kind? }]. Returns per frame
 * { t, F: the folded 5-column frame, D: the folded dance layer (v1 / v2 trace) }. park = the dance fill (0..1), or null = from the punches (live follower).
 */
function run(tree, stage, stored, script, { frames = 120, dt = 1 / 60, park = 0.5, scene = 'inferno', song = true, beats = false } = {}) {
  const mods = tree.mods, paramsOf = paramsOfStore(stored, mods, stage), S = {}, punches = [], accents = [], res = [], fight = new tree.fx.FightState();
  const fp0 = paramsOf('fight'); let id = 0, accId = 0;
  const setStyle = () => fight.setStyle({ fullSec: fp0.fullSec, fullDrainSec: fp0.fullDrainSec, fullMinLit: fp0.fullMinLit }, { fullPower: fp0.fullPower, fullHoldSec: fp0.fullHoldSec }, { rows: tree.fx.fxRowsOf(fp0), maxExtra: tree.fx.maxExtraOf(fp0), park: park == null ? {} : { fillOn: true, fill: park } });
  setStyle();
  const mkSub = (inp, col) => (name, t, out, opts = {}) => {
    const m = mods[name]; if (!m) return null;
    const si = { ...inp, ...(opts.inp || {}), col, opts, sub: mkSub(inp, col), p: opts.pOver ? { ...paramsOf(name), ...opts.pOver } : paramsOf(name), shared: (S[`${name}@shared`] ??= {}), state: (S[col ? `${name}#${col + 1}` : name] ??= {}) };
    if (opts.probe && m.colour) return m.colour(t, si);
    m.render(t, si, out || new Float32Array(N * 3)); return null;
  };
  const queue = [...script].sort((a, b) => a.t - b.t);
  for (let f = 0; f < frames; f++) {
    const t = (f + 1) * dt, bt = t + 20;   // beat time: 20 s into the song, so there are beats and a real dance
    while (queue.length && queue[0].t <= t + 1e-9) {
      const q = queue.shift(), sc = scorePunch(cfg, q.power, 1), prev = punches[punches.length - 1], pp = paramsOf('punch');
      const streak = V2.streakOf(prev, t, pp.v2ComboGap ?? 1.2), onBeat = beats && V2.onBeatAt(song ? SONG : null, bt, pp.v2BeatWin ?? 0);   // the lab only asks the grid while a song really plays: `beats` = true here
      punches.push({ id: ++id, t, power: q.power, intensity: sc.intensity, strong: sc.strong, festive: sc.festive, streak, onBeat, ...(q.kind ? { kind: q.kind } : {}) });
      for (const a of fight.punch(q.power, { intensity: sc.intensity, scene })) accents.push({ id: ++accId, t, power: q.power, ...a });
    }
    setStyle(); fight.advance(dt);
    const inp = { n: N, dt, t, elapsed: t, energy: 0, level: 0, shouts: [], punches, beat: { grid: song ? SONG : null, t: bt }, scene, cfg, pipe: new StripPipe(), accents, paramsOf, meter: fight, fight, cols: COLS };
    inp.sub = mkSub(inp, 0);
    V2.TRACE.cols.length = 0;
    const cols = [];
    for (let c = 0; c < COLS; c++) { const o = new Float32Array(N * 3); mods[stage].render(t, { ...inp, col: c, sub: mkSub(inp, c), shared: (S[`${stage}@shared`] ??= {}), p: paramsOf(stage), state: (S[c ? `${stage}#${c + 1}` : stage] ??= {}) }, o); cols.push(o); }
    const F = new Float32Array(N * 3); for (const o of cols) for (let i = 0; i < F.length; i++) if (o[i] > F[i]) F[i] = o[i];
    const fold = V2.foldTrace(N);
    res.push({ t, cols, F, D: fold?.D ?? null, TF: fold?.F ?? null, punch: punches[punches.length - 1] });
  }
  return res;
}
const sameFrames = (A, B) => A.length === B.length && A.every((f, i) => f.cols.every((c, j) => c.every((v, k) => v === B[i].cols[j][k])));
const lum = (o, i) => Math.max(o[i * 3], o[i * 3 + 1], o[i * 3 + 2]);
const litCount = (o, th = 0.04) => { let k = 0; for (let i = 0; i < N; i++) if (lum(o, i) > th) k++; return k; };
const topLit = (o, th = 0.04) => { let top = -1; for (let i = 0; i < N; i++) if (lum(o, i) > th) top = i; return top; };
const peak = (o) => { let m = 0; for (let i = 0; i < o.length; i++) m = Math.max(m, o[i]); return m; };
const argmax = (o) => { let b = -1, bi = -1; for (let i = 0; i < N; i++) if (lum(o, i) > b + 1e-9) { b = lum(o, i); bi = i; } return bi; };
const meanLum = (o) => { let s = 0; for (let i = 0; i < N; i++) s += lum(o, i); return s / N; };
const T0 = 0.1;
const KINDS = { weak: { power: 30 }, medium: { power: 55 }, strong: { power: 85 }, beat: { power: 80, kind: 'beat' }, combo: { power: 80, kind: 'combo' } };
const one = (k, t = T0) => [{ t, ...KINDS[k] }];
/** ms the whole strip was covered (frames x dt) on a dark strip, and the peak. */
const coverMs = (res, dt) => res.filter((f) => V2.coverOf(f.F, null, N)).length * dt * 1000;

const yarden = JSON.parse(readFileSync(join(lab, '../test/fixtures/yarden_lab_6_12.json'), 'utf8'));

// ================================================================ 1. switch off = before
{
  const defOf = (m) => Object.fromEntries(m.params.map((d) => [d.key, d]));
  const oldP = OLD ? defOf(OLD.mods.punch) : {}, newP = defOf(PUNCH);
  check(OLD && Object.keys(oldP).every((k) => newP[k] && newP[k].def === oldP[k].def && newP[k].min === oldP[k].min && newP[k].max === oldP[k].max && newP[k].step === oldP[k].step && newP[k].group === oldP[k].group),
    `every old punch param keeps its key, range, step, group and default (${Object.keys(oldP).length} keys); nothing stored is reinterpreted`);
  const added = Object.keys(newP).filter((k) => !oldP[k]);
  check(added.length === V2.PARAMS.length && added.every((k) => /^v2/.test(k)), `the ${added.length} new punch keys are all v2 keys (none collides with an old one)`);
  check(newP.v2.def === 1 && newP.v2.min === 0 && newP.v2.max === 1, 'the switch v2 is ON by default (a store that never set it) and is a 0/1 switch');
  check(V2.PARAMS.every((d) => d.def >= d.min && d.def <= d.max) && V2.PARAMS.filter((d) => d.group !== 'Punch v2').every((d) => typeof d.when === 'function'), 'every v2 default is inside its range; every v2 slider hides while the switch is off');
  check(newP.v2High.max <= 0.9 && newP.v2Low.max <= 0.9, 'the flash sliders stop at 0.9: a flash can never be 1.0');
  if (OLD) {
    const off = { punch: { v2: 0 } };
    const SCRIPT = [{ t: 0.1, power: 30 }, { t: 0.7, power: 55 }, { t: 1.3, power: 85 }, { t: 1.7, power: 95 }, { t: 2.0, power: 40 }, { t: 2.35, power: 100 }, { t: 2.7, power: 75 }, { t: 3.05, power: 20 }, { t: 3.4, power: 90 }, { t: 3.75, power: 90 }];
    for (const [label, stage, stored, opt] of [
      ['dark strip, defaults', 'punch', off, { park: 0.5 }], ['FIGHT tab, parked fill 0.5', 'fight', off, { park: 0.5 }], ['FIGHT tab, live follower', 'fight', off, { park: null }],
      ['FIGHT tab, full meter', 'fight', off, { park: 1 }], ['dance tab', 'dance', off, { park: 0.7 }],
      ["dark strip, Yarden's 6.12 stored values", 'punch', { ...yarden, punch: { ...(yarden.punch || {}), v2: 0 } }, { park: 0.5 }], ["FIGHT tab, Yarden's 6.12 stored values", 'fight', { ...yarden, punch: { ...(yarden.punch || {}), v2: 0 } }, { park: null }],
    ]) {
      const a = run(OLD, stage, label.includes('Yarden') ? Object.fromEntries(Object.entries(stored).map(([k, v]) => [k, k === 'punch' ? Object.fromEntries(Object.entries(v).filter(([kk]) => kk !== 'v2')) : v])) : {}, SCRIPT, { frames: 270, ...opt });
      const b = run(NEW, stage, stored, SCRIPT, { frames: 270, ...opt });
      check(sameFrames(a, b), `switch off: ${label}: 270 frames x 5 columns bit-identical to ${BASE}`);
    }
    const a1 = run(OLD, 'fight', {}, SCRIPT, { frames: 270, park: 0.5, scene: 'storm' }), b1 = run(NEW, 'fight', off, SCRIPT, { frames: 270, park: 0.5, scene: 'storm' });
    check(sameFrames(a1, b1), 'switch off: another scene (storm) bit-identical');
    check(!sameFrames(run(NEW, 'punch', {}, SCRIPT, { frames: 270 }), run(OLD, 'punch', {}, SCRIPT, { frames: 270 })), 'with the switch ON (the default) the frames DO differ from before (the new punch is on)');
  }
}

// ================================================================ 2. per kind on a dark strip
const P = (o = {}) => ({ punch: o });
const dark = {};
for (const k of Object.keys(KINDS)) dark[k] = run(NEW, 'punch', {}, one(k), { frames: 140, park: 0, song: false });
{
  const DT = 1 / 60, hold = 60 / 1000, d = (k) => dark[k];
  for (const k of Object.keys(KINDS)) {
    const ms = coverMs(d(k), DT);
    if (k === 'combo') check(ms === 0, `${k}: the whole strip is never covered (a wave, not a flash): ${ms.toFixed(0)} ms`);
    else check(ms > 0 && ms <= 100, `${k}: the whole strip is covered ${ms.toFixed(0)} ms (<= 100)`);
  }
  // peak flash brightness
  const flashPeak = (res) => Math.max(...res.filter((f) => f.t < T0 + 0.058).map((f) => peak(f.F)));
  const fpk = Object.fromEntries(Object.keys(KINDS).map((k) => [k, flashPeak(d(k))]));
  check(Math.abs(fpk.weak - 0.35) < 1e-6, `weak flash = the low slider: ${fpk.weak.toFixed(3)} (0.35)`);
  check(fpk.medium > fpk.weak && fpk.strong > fpk.medium && fpk.strong <= 0.68 + 1e-6 && Object.entries(fpk).every(([k, v]) => k === 'combo' || v < 0.9), `flash by power: weak ${fpk.weak.toFixed(2)} < medium ${fpk.medium.toFixed(2)} < strong ${fpk.strong.toFixed(2)} <= high slider 0.68, never near 1.0`);
  check(flashPeak(d('combo')) < 0.9 && d('combo').every((f) => { for (let i = 0; i < N; i++) { const r = f.F[i * 3], g = f.F[i * 3 + 1], b = f.F[i * 3 + 2], m = Math.max(r, g, b); if (m > 0.05 && Math.min(r, g, b) > 0.6 * m) return false; } return true; }), 'combo: every lit pixel is the scene colour, no white anywhere in the run');
  const maxAll = Math.max(...Object.keys(KINDS).flatMap((k) => d(k).map((f) => peak(f.F))));
  check(maxAll <= 0.9 + 1e-6, `nothing in any kind's run is brighter than ${maxAll.toFixed(2)} (the ring's level slider 0.9)`);
  // sliders move it
  const lowhi = run(NEW, 'punch', P({ v2Low: 0.2, v2High: 0.5 }), [{ t: T0, power: 30 }, { t: 1.0, power: 100 }], { frames: 140, park: 0 });
  const wpk = Math.max(...lowhi.filter((f) => f.t < T0 + 0.036).map((f) => peak(f.F))), spk = Math.max(...lowhi.filter((f) => f.t > 1.0 && f.t < 1.0 + 0.058).map((f) => peak(f.F)));
  check(Math.abs(wpk - 0.2) < 1e-6 && Math.abs(spk - 0.5) < 1e-6, `low / high sliders: weak flash ${wpk.toFixed(2)} (low 0.2), power 100 flash ${spk.toFixed(2)} (high 0.5)`);
  const lng = run(NEW, 'punch', P({ v2Hold: 80, v2Fade: 40 }), one('strong'), { frames: 140, park: 0 });
  check(coverMs(lng, DT) > coverMs(d('strong'), DT) + 20, `hold / fade sliders: a longer flash covers longer (${coverMs(lng, DT).toFixed(0)} ms vs ${coverMs(d('strong'), DT).toFixed(0)})`);
  {   // a second punch inside the first one's flash does not restart it: two strong punches 50 ms apart, and slider maximums
    const two = run(NEW, 'punch', {}, [{ t: T0, power: 95 }, { t: T0 + 0.05, power: 95 }], { frames: 140, park: 0 }), mx = run(NEW, 'punch', P({ v2Hold: 80, v2Fade: 40 }), [{ t: T0, power: 95 }, { t: T0 + 0.05, power: 95 }], { frames: 140, park: 0 });
    check(coverMs(two, DT) > 0 && coverMs(two, DT) <= 100, `two strong punches 50 ms apart: the whole strip is covered ${coverMs(two, DT).toFixed(0)} ms (<= 100)`);
    const hm = V2.PARAMS.filter((q) => q.key === 'v2Hold' || q.key === 'v2Fade').map((q) => q.max);
    check(hm[0] === 80 && hm[1] === 40, `hold / fade slider maximums are ${hm.join(' / ')} (80 / 40)`);
    info(`two strong punches 50 ms apart at the slider maximums: cover ${coverMs(mx, DT).toFixed(0)} ms`);
  }
  // ring: weak has none, medium / strong / beat do
  const after = (res) => res.filter((f) => f.t > T0 + 0.1);
  // 9.12 third round: a weak punch has its ring too (it sets the dance level), a low one: the weakest punch's height, 0.40 + 0.45 x (30 - 20) / 80 of the strip (0.30 + 0.55 x until 10.12)
  const weakTop = Math.max(...after(d('weak')).map((f) => topLit(f.F, 0.3)));
  check(Math.abs(weakTop - Math.round(V2.ringTop(Object.fromEntries(V2.PARAMS.map((q) => [q.key, q.def])), 30) * (N - 1))) <= 2 && weakTop < 0.5 * N && after(d('combo')).some((f) => litCount(f.F) > 0), `weak: after the short flash only its low ring (top LED ${weakTop}, about 0.46 of the strip) and a small kick; combo: the wave is there`);
  check(after(d('medium')).some((f) => litCount(f.F) > 2) && after(d('strong')).some((f) => litCount(f.F) > 2), 'medium and strong: a ring after the flash');
  const ringOnly = (res) => res.filter((f) => f.t > T0 + 0.095), maxTop = (res) => Math.max(...ringOnly(res).map((f) => topLit(f.F)));
  const tu = (k) => 0.30 - 0.14 * k;
  const t95 = (res) => ringOnly(res).find((f) => topLit(f.F) >= 0.9 * maxTop(res)).t - T0;
  // one ring look (Yarden 9.12): the same speed at every power; its END height follows the power since the third round of 9.12 (strong higher than medium,
  // each at 0.40 + 0.45 x (power - 20) / 80 of the strip since 10.12), and with both ends of the height range at the middle they are the same ring again
  const defs = Object.fromEntries(V2.PARAMS.map((q) => [q.key, q.def])), at = (pw) => Math.round(V2.ringTop(defs, pw) * (N - 1));
  check(Math.abs(maxTop(d('strong')) - at(85)) <= 2 && Math.abs(maxTop(d('medium')) - at(55)) <= 2 && maxTop(d('strong')) > maxTop(d('medium')) + 20 && Math.abs(t95(d('strong')) - t95(d('medium'))) < 0.04, `strong and medium share one ring look (Yarden 9.12): the strong one ends higher (${maxTop(d('strong'))} vs ${maxTop(d('medium'))}, wanted ${at(85)} / ${at(55)}) at the same speed (${(t95(d('strong')) * 1000).toFixed(0)} vs ${(t95(d('medium')) * 1000).toFixed(0)} ms to 90 %)`);
  const mids = ['strong', 'medium'].map((k) => run(NEW, 'punch', P({ v2RingLo: 0.5, v2RingHi: 0.5 }), one(k), { frames: 140, park: 0, song: false }));
  check(Math.abs(maxTop(mids[0]) - maxTop(mids[1])) <= 1 && maxTop(mids[0]) >= 85 && maxTop(mids[0]) <= 95, `with v2RingLo = v2RingHi = 0.5 both end at the middle, as before (${maxTop(mids[0])} vs ${maxTop(mids[1])})`);
  const widthMid = (res) => { const f = res.find((x) => x.t > T0 + 0.13 && x.t < T0 + 0.25 && topLit(x.F) > 30); return f ? litCount(f.F, 0.5) : 0; };
  const thin = run(NEW, 'punch', P({ v2Trail: 0 }), one('medium'), { frames: 140, park: 0 }), thick = run(NEW, 'punch', P({ v2Trail: 0 }), one('strong'), { frames: 140, park: 0 });
  check(widthMid(thick) === widthMid(thin), `strong ring is as wide as medium (${widthMid(thick)} vs ${widthMid(thin)} LEDs above 0.5, no trail)`);
  const rt = run(NEW, 'punch', P({ v2Thick: 8, v2Trail: 0 }), one('medium'), { frames: 140, park: 0 });
  check(widthMid(rt) > widthMid(thin) + 2, `thickness slider: 8 LED ring is wider than 3 (${widthMid(rt)} vs ${widthMid(thin)})`);
  // beat: two rings, meet in the middle
  const bres = d('beat'), mid = (N - 1) / 2;
  const heads = bres.map((f) => { const lo = [], hi = []; for (let i = 0; i < N; i++) if (lum(f.F, i) > 0.5 && f.t > T0 + 0.07) (i <= mid ? lo : hi).push(i); return { t: f.t, lo: lo.length ? Math.max(...lo) : null, hi: hi.length ? Math.min(...hi) : null }; });
  const both = heads.filter((h) => h.lo != null && h.hi != null && h.lo < mid - 6);
  check(both.length > 5 && both.every((h) => h.hi > mid) && both.every((h, i) => i === 0 || (h.lo >= both[i - 1].lo && h.hi <= both[i - 1].hi)), `on the beat: two rings at once, the lower one climbs and the upper one comes down toward the middle (${both.length} frames)`);
  const meet = heads.find((h) => h.lo != null && h.lo >= mid - 3);
  check(meet && meet.hi != null && Math.abs(meet.hi - meet.lo) <= 8 && Math.abs(meet.t - (T0 + 0.06 + 0.3)) < 0.06, `on the beat: they meet in the middle (LED ${meet?.lo}/${meet?.hi}) at ${meet ? ((meet.t - T0) * 1000).toFixed(0) : '-'} ms (hold 60 + 300 ms)`);
  // combo: a wave across the whole strip
  const wv = d('combo').filter((f) => litCount(f.F) > 0).map((f) => argmax(f.F));
  check(wv.length > 10 && wv.every((v, i) => i === 0 || v >= wv[i - 1] - 1) && wv[0] <= 25 && wv.at(-1) >= N - 25, `combo: the wave crosses the whole strip from LED ${wv[0]} to ${wv.at(-1)}, only upward`);
  const wwid = Math.max(...d('combo').map((f) => litCount(f.F, 0.1)));
  check(wwid < N * 0.5, `combo: a band (${wwid} LEDs at most), not a whole-strip cover`);
}

// ---- kinds come from the punch alone
{
  const fp = { strongFrom: 75, festiveFrom: 40 }, p = { v2ComboN: 5 };
  const K = (pu) => V2.kindOf(pu, p, fp);
  check(K({ power: 30 }) === 'weak' && K({ power: 40 }) === 'medium' && K({ power: 74 }) === 'medium' && K({ power: 75 }) === 'strong' && K({ power: 100 }) === 'strong', 'kind by power: <40 weak, 40..74 medium, >=75 strong');
  check(K({ power: 30, onBeat: true }) === 'beat' && K({ power: 90, kind: 'beat' }) === 'beat' && K({ power: 90, kind: 'combo' }) === 'combo', 'on the beat and forced kinds');
  check([1, 2, 3, 4, 5, 6, 9, 10, 15].map((s) => K({ power: 90, streak: s })).join() === 'strong,strong,strong,strong,combo,strong,strong,combo,combo', 'every 5th punch of a streak is a combo (the slider N: 5)');
  check(V2.kindOf({ power: 90, streak: 3, onBeat: true }, { v2ComboN: 3 }, fp) === 'combo' && V2.kindOf({ power: 90, streak: 4, onBeat: true }, { v2ComboN: 3 }, fp) === 'beat', 'N is a slider (3); a combo beats on-the-beat');
  const s1 = V2.streakOf(null, 1, 1.2), s2 = V2.streakOf({ t: 1, streak: s1 }, 1.4, 1.2), s3 = V2.streakOf({ t: 1.4, streak: s2 }, 3, 1.2);
  check(s1 === 1 && s2 === 2 && s3 === 1, 'streak: counts punches closer than the gap, restarts after a pause');
  check(V2.onBeatAt(SONG, SONG.beats[10] + 0.04, 60) && !V2.onBeatAt(SONG, SONG.beats[10] + 0.1, 60) && !V2.onBeatAt(SONG, SONG.beats[10], 0) && !V2.onBeatAt(null, 1, 60), 'on the beat: within the window of a beat of the song; window 0 or no song = never');
  // a streak run through the real harness: every 5th is the wave
  const strk = run(NEW, 'punch', {}, [0.1, 0.4, 0.7, 1.0, 1.3, 1.6].map((t) => ({ t, power: 85 })), { frames: 180, park: 0, song: false });
  const wavePunches = strk.filter((f, i) => i > 0 && f.punch?.streak === 5).length;
  check(wavePunches > 0 && strk.some((f) => f.t > 1.3 && f.t < 1.7 && litCount(f.F, 0.1) > 0 && V2.coverOf(f.F, null, N) === false), 'a streak of strong punches 0.3 s apart: the 5th shows the wave, no flash');
  // a punch that lands on a beat of the song (the lab asks only while a song plays) looks like the beat kind: two rings
  const k0 = SONG.beats.findIndex((b) => b > 20.3), tb = SONG.beats[k0] - 20 + 0.01;
  const win60 = { punch: { v2BeatWin: 60 } }, onb = run(NEW, 'punch', win60, [{ t: tb, power: 55 }], { frames: Math.round((tb + 0.6) * 60), park: 0, beats: true }), offb = run(NEW, 'punch', win60, [{ t: tb + 0.2, power: 55 }], { frames: Math.round((tb + 0.8) * 60), park: 0, beats: true });
  // two rings = two separate lit runs in one frame. (It counted "lit below and above LED 90", which one ring passing LED 90 also is: since dcf7306 a
  // power-55 ring ends near LED 107, so the off-beat punch's single ring straddled 90 inside the window.)
  const twoRings = (res, t0) => res.some((f) => f.t > t0 + 0.12 && f.t < t0 + 0.3 && (() => { let runs = 0; for (let i = 0; i < N; i++) if (lum(f.F, i) > 0.5 && (i === 0 || !(lum(f.F, i - 1) > 0.5))) runs++; return runs >= 2; })());
  check(twoRings(onb, tb) && !twoRings(offb, tb + 0.2), `a punch 10 ms after a beat of the song (beats: ${SONG.beats[k0].toFixed(2)} s) shows two rings; one 210 ms after it (off the beat) shows one`);
}

// ================================================================ 3. nothing moves downward
{
  const DT = 1 / 60, dark2 = (stored, k, extra = {}) => run(NEW, 'punch', stored, one(k), { frames: 150, park: 0, ...extra });
  const monotoneTop = (res, from) => { let top = -1, bad2 = 0, falling = 0; for (const f of res) { if (f.t < from) continue; const tp = topLit(f.F, 0.3 * peak(f.F)); if (peak(f.F) < 0.05) continue; if (tp < top) { bad2++; falling = Math.max(falling, top - tp); } top = Math.max(top, tp); } return { bad: bad2, fall: falling }; };
  for (const k of ['medium', 'strong']) {
    const res = dark[k], m = monotoneTop(res, T0 + 0.08);
    check(m.bad === 0, `${k}: the top edge of the lit part never moves down (largest drop ${m.fall} LEDs)`);
    let head = -1, back = 0; for (const f of res) { if (f.t < T0 + 0.07 || litCount(f.F, 0.3) === 0) continue; const h = argmax(f.F); if (h < head - 1) back++; head = Math.max(head, h); }
    check(back === 0, `${k}: the ring's head never moves down`);
    check(res.filter((f) => f.t > T0 + 1.0).every((f) => litCount(f.F) === 0), `${k}: everything is gone 1 s after the punch (it fades at the top)`);
  }
  // the OLD look does fall (so the check above can fail)
  const old1 = run(NEW, 'punch', P({ v2: 0 }), one('strong'), { frames: 150, park: 0 }), mo = monotoneTop(old1, T0 + 0.14);
  check(mo.bad > 0 && mo.fall > 30, `the old look falls after the rise (top edge drops ${mo.fall} LEDs): the monotone check can fail`);
  // the three descents, one switch each
  const col = monotoneTop(dark2(P({ v2DescCol: 1 }), 'strong'), T0 + 0.14), seg = monotoneTop(dark2(P({ v2DescSeg: 1 }), 'strong'), T0 + 0.14), ring = monotoneTop(dark2({ punch: { v2DescRing: 1 }, ring: { ringOn: 1 } }, 'strong'), T0 + 0.14);
  const none = monotoneTop(dark2({ ring: { ringOn: 1 } }, 'strong'), T0 + 0.14);
  check(col.bad > 0, 'descent 1 switch (old rise column): ON brings the falling column back');
  check(seg.bad > 0, 'descent 3 switch (falling timing segment): ON brings the falling segment back');
  check(ring.bad > 0, 'descent 2 switch (old white ring on its way back down): ON (with the ring row enabled) brings its fall back');
  check(none.bad === 0, 'all three switches OFF, even with the old ring row enabled and the old rise column / segment enabled in their own rows: no fall');
  // beat: only the upper ring moves down, inward
  const heads = dark.beat.filter((f) => f.t > T0 + 0.07 && f.t < T0 + 0.06 + 0.3).map((f) => { let lo = -1, hi = N; for (let i = 0; i < N; i++) if (lum(f.F, i) > 0.5) { if (i <= (N - 1) / 2) lo = Math.max(lo, i); else hi = Math.min(hi, i); } return { lo, hi }; });
  check(heads.every((h, i) => i === 0 || (h.lo >= heads[i - 1].lo && h.hi <= heads[i - 1].hi)), 'on the beat: the lower ring only climbs, the upper ring only comes in toward the middle');
  check(dark.beat.filter((f) => f.t > T0 + 0.06 + 0.3 + 0.01).every((f, i, a) => i === 0 || topLit(f.F, 0.3) <= topLit(a[i - 1].F, 0.3) + 1) && true, 'on the beat: after they meet nothing travels, the pair just fades');
}

// ================================================================ 4. the same punch kind gives the same frames
{
  const DT = 1 / 60;
  for (const k of Object.keys(KINDS)) {
    const a = run(NEW, 'punch', {}, [{ t: 0.1, ...KINDS[k] }, { t: 2.1, ...KINDS[k] }], { frames: 270, park: 0, song: false });
    const A = a.filter((f) => f.t >= 0.1 && f.t < 1.5), B = a.filter((f) => f.t >= 2.1 && f.t < 3.5);
    let worst = 0; for (let i = 0; i < Math.min(A.length, B.length); i++) for (let j = 0; j < A[i].F.length; j++) worst = Math.max(worst, Math.abs(A[i].F[j] - B[i].F[j]));
    check(A.length === B.length && worst < 1e-6, `${k}: the same punch twice (0.1 s and 2.1 s) gives the same frames (worst difference ${worst.toExponential(1)})`);
    check(sameFrames(a, run(NEW, 'punch', {}, [{ t: 0.1, ...KINDS[k] }, { t: 2.1, ...KINDS[k] }], { frames: 270, park: 0, song: false })), `${k}: a rerun is bit-identical (no randomness)`);
  }
  const f1 = run(NEW, 'fight', {}, one('strong'), { frames: 150, park: 1 }), f2 = run(NEW, 'fight', {}, one('strong'), { frames: 150, park: 1 });
  check(sameFrames(f1, f2), 'with the dance (FIGHT tab, full meter): a rerun is bit-identical');
}

// ================================================================ 5. the dance kick, the full meter
{
  const fp = { strongFrom: 75, festiveFrom: 40 }, p = Object.fromEntries(V2.PARAMS.map((d) => [d.key, d.def])), mk = (power, kind) => [{ t: 1, power, intensity: power, kind }];
  const kk = (power, t = 1.0, kind) => V2.kickAt(t, mk(power, kind), p, fp);
  check(kk(30) > 0 && kk(30) < kk(55) && kk(55) < kk(85) && kk(85) < kk(100), `kick scales with power: weak ${kk(30).toFixed(2)} < medium ${kk(55).toFixed(2)} < strong ${kk(85).toFixed(2)} <= ${kk(100).toFixed(2)}`);
  check(kk(85, 1.0) > kk(85, 1.1) && kk(85, 1.1) > kk(85, 1.25) && kk(85, 1.3) === 0 && kk(85, 0.9) === 0, 'the kick decays and is gone after v2KickMs (300 ms)');
  check(V2.kickAt(1, mk(85), { ...p, v2KickSize: 0 }, fp) === 0 && V2.kickAt(1, mk(85), { ...p, v2KickSize: 1.2 }, fp) > 1.9 * kk(85), 'the kick size slider scales it (0 = none)');
  check(V2.kickAt(1.2, mk(85), { ...p, v2KickMs: 600 }, fp) > kk(85, 1.2), 'the kick length slider keeps it longer');
  const D = new Float32Array(N * 3); for (let i = 0; i < 40; i++) { D[i * 3] = 0.4; D[i * 3 + 1] = 0.2; }
  const K = V2.shapeDance(D, N, 0.5, 0), I = V2.shapeDance(D, N, 0, 0);
  check(I.every((v, i) => v === D[i]), 'no kick, no dim: the dance frame is unchanged');
  check(K[0] > D[0] * 1.4 && topLit(K, 0.05) > topLit(D, 0.05) + 5, `a kick makes the dance brighter (x${(K[0] / D[0]).toFixed(2)}) and taller (top LED ${topLit(D, 0.05)} -> ${topLit(K, 0.05)})`);
  const Dim = V2.shapeDance(D, N, 0, 0.2);
  check(Math.abs(Dim[0] / D[0] - 0.8) < 1e-6, 'the full column dim scales the dance by 1 - dim');
  const hot = new Float32Array(N * 3).fill(0.9), HK = V2.shapeDance(hot, N, 1, 0);
  check(Math.max(...HK) <= 1 + 1e-6 && Math.abs(HK[0] - HK[1]) < 1e-6, 'a kick on a bright dance clips by scaling the pixel (colour kept), never past 1');
  // full meter in the run: the flash drops to the low brightness; strong punch at 0.2 fill vs 1.0 fill
  const fl = (park, power = 95) => { const r = run(NEW, 'fight', {}, [{ t: T0, power }], { frames: 40, park }); return r.filter((f) => f.t < T0 + 0.05).map((f) => { let m = 0; for (let i = 0; i < N; i++) if (V2.coverOf(f.F, f.D, N)) m = Math.max(m, lum(f.F, i)); return m; }); };
  const fullRun = run(NEW, 'fight', {}, [{ t: T0, power: 95 }], { frames: 40, park: 1 }), calmRun = run(NEW, 'fight', {}, [{ t: T0, power: 95 }], { frames: 40, park: 0 });
  const lv = (res) => { const f = res.find((x) => x.t > T0 + 0.01 && x.t < T0 + 0.03 && V2.coverOf(x.TF, x.D, N)); if (!f) return null; const arr = []; for (let i = 0; i < N; i++) arr.push(lum(f.TF, i)); return arr.reduce((a, b) => a + b, 0) / N; };
  check(lv(fullRun) != null && lv(calmRun) != null && Math.abs(lv(fullRun) - 0.35) < 0.02 && lv(calmRun) > 0.6, `full meter: the strong flash is the low ${lv(fullRun)?.toFixed(2)} (calm meter: ${lv(calmRun)?.toFixed(2)})`);
  const before = (park, fd) => { const r = run(NEW, 'fight', P({ v2FullDim: fd }), [], { frames: 12, park }); return meanLum(r.at(-1).D); };
  const r1 = before(1, 0.2) / before(1, 0);
  check(Math.abs(r1 - 0.8) < 0.02 && Math.abs(before(0, 0.2) / before(0, 0) - 1) < 1e-6, `the full column is dimmed to ${(r1 * 100).toFixed(0)} % (slider 0.2) only while the meter is full`);
  // kick in a run: the dance layer is brighter right after a punch than with the kick off
  const withKick = run(NEW, 'fight', {}, [{ t: T0, power: 90 }], { frames: 40, park: 0.3 }), noKick = run(NEW, 'fight', P({ v2KickSize: 0 }), [{ t: T0, power: 90 }], { frames: 40, park: 0.3 });
  const sumD = (r) => r.filter((f) => f.t > T0 + 0.05 && f.t < T0 + 0.25).reduce((a, f) => a + meanLum(f.D), 0);
  // (9.12 third round: under v2 the parked fill no longer lifts the dance, the rings' level does and it starts only when the ring arrives, so the dance under
  // the kick is the plain low dance and the kick adds about 14 % here, not over 15 %)
  check(sumD(withKick) > sumD(noKick) * 1.1, `in the FIGHT tab the dance is brighter for the kick (${sumD(withKick).toFixed(2)} vs ${sumD(noKick).toFixed(2)} summed over 200 ms)`);
}

// ================================================================ 6. hard combo, full meter
const hardScript = (t0, n = 15) => Array.from({ length: n }, (_, i) => ({ t: t0 + i * 0.35, power: 90 }));
/** Per frame of the hard run: covered / dance lit / visible. visible = NOT covered (>= 90 % of the LEDs changed by more than 0.05 from the dance layer) and the dance layer is lit (>= 10 % of the LEDs above 0.05). */
function hardStats(tree, stored, dt) {
  const T = 1.0, res = run(tree, 'fight', stored, hardScript(T), { frames: Math.round(7 / dt), dt, park: 1 });
  const win = res.filter((f) => f.t >= T && f.t < T + 5);
  let cov = 0, vis = 0, lit = 0, anyCov = 0;
  for (const f of win) {
    const D = f.D; const covered = D ? V2.coverOf(f.TF, D, N) : false, dl = D ? litCount(D, 0.05) >= 0.1 * N : false;
    if (covered) cov++; if (dl) lit++; if (!covered && dl) vis++;
  }
  return { n: win.length, covShare: cov / win.length, visible: vis / win.length, danceLit: lit / win.length, win, res };
}
for (const dt of [1 / 30, 1 / 60]) {
  const v2 = hardStats(NEW, {}, dt), old = OLD ? hardStats(NEW, { punch: { v2: 0 } }, dt) : null;
  check(v2.danceLit > 0.95, `hard run (${Math.round(1 / dt)} fps): the dance layer itself is lit in ${(v2.danceLit * 100).toFixed(0)} % of the frames (the check is not vacuous)`);
  check(v2.visible >= 0.7, `hard combo, full meter, v2 (${Math.round(1 / dt)} fps): the dance is visible in ${(v2.visible * 100).toFixed(1)} % of ${v2.n} frames (>= 70 %); covered ${(v2.covShare * 100).toFixed(1)} %`);
  if (old) { info(`hard combo, full meter, OLD look (${Math.round(1 / dt)} fps): dance visible ${(old.visible * 100).toFixed(1)} %, covered ${(old.covShare * 100).toFixed(1)} %`); check(old.visible < v2.visible - 0.1, `the old look shows the dance less (${(old.visible * 100).toFixed(0)} % vs ${(v2.visible * 100).toFixed(0)} %): the measure can tell them apart`); }
}
{
  // at the full-meter run no frame is covered longer than 100 ms in a row, and the combos (every 5th) are waves
  const s = hardStats(NEW, {}, 1 / 60); let run1 = 0, worst = 0; for (const f of s.win) { if (f.D && V2.coverOf(f.TF, f.D, N)) { run1++; worst = Math.max(worst, run1); } else run1 = 0; }
  check(worst * (1 / 60) * 1000 <= 100, `hard run: the longest cover in a row is ${(worst / 60 * 1000).toFixed(0)} ms (<= 100)`);
  check(s.win.filter((f) => f.punch?.streak === 5 || f.punch?.streak === 10).length > 0, 'the streak counts 5 and 10 in the run (combos)');
}

// ================================================================ 7. old vs v2, per kind (for the report)
{
  const DT = 1 / 60, FR = 120;
  for (const [label, pw, k] of [['weak', 30, 'weak'], ['medium', 55, 'medium'], ['strong', 85, 'strong'], ['on the beat', 80, 'beat'], ['combo', 80, 'combo']]) {
    const oldD = run(NEW, 'punch', P({ v2: 0 }), [{ t: T0, power: pw }], { frames: FR, park: 0 }), newD = dark[k];
    // dance-visible share over 1 s after one punch, full meter, FIGHT tab: visible = not covered and the dance lit
    const share = (stored, kind) => { const r = run(NEW, 'fight', stored, [{ t: T0, power: pw, ...(kind ? { kind } : {}) }], { frames: 90, park: 1 }).filter((f) => f.t >= T0 && f.t < T0 + 1); return r.filter((f) => f.D && !V2.coverOf(f.TF, f.D, N) && litCount(f.D, 0.05) >= 0.1 * N).length / r.length; };
    info(`${label.padEnd(11)} cover: old ${coverMs(oldD, DT).toFixed(0).padStart(3)} ms, v2 ${coverMs(newD, DT).toFixed(0).padStart(3)} ms | dance visible in the 1 s after one punch at a full meter: old ${(share({ punch: { v2: 0 } }) * 100).toFixed(0)} %, v2 ${(share({}, ['beat', 'combo'].includes(k) ? k : null) * 100).toFixed(0)} %`);
  }
}

rmSync(dir, { recursive: true, force: true });
console.log(bad ? `\n${bad} check(s) FAILED` : '\nall punch v2 checks passed');
process.exit(bad ? 1 : 0);
