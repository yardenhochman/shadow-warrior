// The tab regrouping (Yarden 6.12: "I'd expect to work on punches in one specific tab, and not see there the effects unrelated to punches, like the dance"):
//   node simulator/web/lab/test/tab_regroup_check.mjs      Exit 1 on a failed check. Needs the git history: OLD is the last commit with the old tabs.
//  1. frames: "FIGHT יחד" B frames are bit-identical to what the old FIGHT tab produced with "show the punch" on; the "מכה" tab's to the old full-punch tab
//     with its dance layer off; the "ריקוד" tab's to the old full-punch tab with the punch layers off (growth 0) and to the old full-strip tab at the same
//     level (growth 1); at the defaults, with every kind of tuning, parked and punch-fed dance fill, two scenes (5 columns, every frame);
//  2. nothing is lost: every param of the old effect files keeps its key, range and default (stored values stay valid); every param those tabs offered is
//     reachable in the new tabs (the few that a tab now forces are listed here); the tab list and the legacy ids;
//  3. the SHOUT help text no longer names the white "cap" (הכובע הלבן).
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as FIGHT from '../effects/fight.js';
import * as PUNCH from '../effects/punch.js';
import * as RISE from '../effects/rise.js';
import * as FLASH from '../effects/flash.js';
import * as TIERFX from '../effects/tierfx.js';
import * as RING from '../effects/ring.js';
import * as DANCE from '../effects/dance.js';
import * as FULL from '../effects/fullstrip.js';
import * as FX from '../fightfx.js';
import { LAYERS, layerDefs } from '../punchlayers.js';
import { STAGES, LEGACY, resolveStage, STAGE_OVERRIDES, SECTIONS, itemDefs, DEPS } from '../tabs.js';
import { StripPipe } from '../pipeline.js';
import { oldLook, noV2, OLD as OLDVAL } from './oldlook.mjs';
import { patchOldTreeRest80 } from './rest80_patch.mjs';
import { scorePunch } from '../../js/scoring.js';
import { defaults } from '../../js/config.js';

const here = dirname(fileURLToPath(import.meta.url)), lab = join(here, '..'), OLD = 'bb49b10';
let bad = 0;
const check = (ok, msg) => { if (!ok) { bad++; console.log(`FAIL  ${msg}`); } else console.log(`ok    ${msg}`); };

// ---------------------------------------------------------------- the old tree (git archive of OLD)
const dir = mkdtempSync(join(tmpdir(), 'tabregroup-'));
const root = execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: lab, encoding: 'utf8' }).trim();
let O = null;
try {
  writeFileSync(join(dir, 'old.tar'), execFileSync('git', ['archive', OLD, 'simulator/web/lab', 'simulator/web/js'], { cwd: root, maxBuffer: 1 << 28 }));
  execFileSync('tar', ['-xf', join(dir, 'old.tar'), '-C', dir]); writeFileSync(join(dir, 'package.json'), '{"type":"module"}');
  patchOldTreeRest80(dir); // the dance's 9.12 rest height is not under test here: the old tree gets it too
  const b = join(dir, 'simulator/web/lab');
  O = { fx: await import(join(b, 'fightfx.js')), mods: Object.fromEntries(await Promise.all(['fight', 'punch', 'rise', 'flash', 'tierfx', 'fullstrip', 'ko'].map(async (n) => [n, await import(join(b, `effects/${n}.js`))]))) };
} catch (e) { check(false, `could not load the old version ${OLD} from git: ${e.message}`); }
const NEWM = { fight: FIGHT, punch: PUNCH, rise: RISE, ring: RING, flash: FLASH, tierfx: TIERFX, fullstrip: FULL, dance: DANCE };
// 7.12: the lab's defaults of flash / rise / the effects table became the game's values (Yarden's 6.12 look), the old tree's are the old ones. The frame
// comparisons run the new files at the OLD defaults (oldlook.mjs: same code, old values); section 2 below checks the moved defaults on their own.
const NEWF = { ...NEWM, fight: oldLook('fight', FIGHT), rise: oldLook('rise', RISE), flash: oldLook('flash', FLASH), punch: noV2(PUNCH) };

// ---------------------------------------------------------------- the lab's harness (lab.js frame / makeSub / paramsOf), the same for both trees
const DT = 1 / 30, N = 180, COLS = 5, cfg = defaults();
const grid = JSON.parse(readFileSync(join(lab, '../../../music/beats.json'), 'utf8')), song = grid[Object.keys(grid)[0]];
const SCRIPT = (() => { const pw = [95, 55, 80, 30, 90, 45, 70, 85, 60, 100, 75, 44, 46, 74], l = []; let t = 0.2, i = 0; while (t < 7) { l.push({ t, power: pw[i++ % pw.length] }); t += 0.45; } return l; })();
const defs = (m) => Object.fromEntries(m.params.map((d) => [d.key, d.def]));
/** Runs `file` of module set `mods` for nFrames: params = defaults + over (+ the tab's overrides for the new tree), a FightState of `fx`, the punch script. Returns every frame's 5 columns. */
function frames(mods, fx, file, { over = {}, forced = {}, park = null, scene = 'inferno', nFrames = 30 * 9, script = SCRIPT, extra = null }) {
  let r = 12345; const real = Math.random; Math.random = () => (r = (r * 1103515245 + 12345) % 2147483648) / 2147483648;
  try {
    const P = Object.fromEntries(Object.entries(mods).map(([n, m]) => [n, { ...defs(m), ...(over[n] || {}), ...(forced[n] || {}) }]));
    const S = {}, punches = [], accents = [], res = [], fight = new fx.FightState();
    fight.setStyle({ fullSec: P.fight.fullSec, fullDrainSec: P.fight.fullDrainSec, fullMinLit: P.fight.fullMinLit }, { fullPower: P.fight.fullPower, fullHoldSec: P.fight.fullHoldSec }, { rows: fx.fxRowsOf(P.fight), maxExtra: fx.maxExtraOf(P.fight), park: park ? { fillOn: true, fill: park } : {} });
    const mkSub = (inp, col) => (name, t, out, opts = {}) => { const m = mods[name]; if (!m) return null; const si = { ...inp, ...(opts.inp || {}), col, opts, sub: mkSub(inp, col), p: P[name], shared: (S[`${name}@shared`] ??= {}), state: (S[col ? `${name}#${col + 1}` : name] ??= {}) }; if (opts.probe && m.colour) return m.colour(t, si); m.render(t, si, out || new Float32Array(N * 3)); return null; };
    let idx = 0, id = 0, aid = 0;
    for (let f = 0; f < nFrames; f++) {
      const t = (f + 1) * DT;
      while (idx < script.length && script[idx].t <= t) { const { power } = script[idx++], sc = scorePunch(cfg, power, 1); punches.push({ id: ++id, t, power, intensity: sc.intensity, strong: sc.strong, festive: sc.festive }); for (const a of fight.punch(power, { intensity: sc.intensity, scene })) accents.push({ id: ++aid, t, power, ...a }); }
      fight.advance(DT);
      const inp = { n: N, dt: DT, t, elapsed: t, energy: 0, level: 0, shouts: [], punches, beat: { grid: song, t }, scene, cfg, pipe: new StripPipe(), accents, paramsOf: (n) => P[n], fight, cols: COLS, ...(extra ? extra(fight) : {}) };
      inp.sub = mkSub(inp, 0);
      const cols = [];
      for (let c = 0; c < COLS; c++) { const o = new Float32Array(N * 3); mods[file].render(t, { ...inp, col: c, sub: mkSub(inp, c), shared: (S[`${file}@shared`] ??= {}), p: P[file], state: (S[c ? `${file}#${c + 1}` : file] ??= {}) }, o); cols.push(o); }
      res.push(cols);
    }
    return res;
  } finally { Math.random = real; }
}
const cmp = (a, b) => { if (a.length !== b.length) return 'length'; for (let f = 0; f < a.length; f++) for (let c = 0; c < a[f].length; c++) for (let i = 0; i < a[f][c].length; i++) if (a[f][c][i] !== b[f][c][i]) return `frame ${f} col ${c} led ${i / 3 | 0}: ${a[f][c][i]} vs ${b[f][c][i]}`; return null; };
const lit = (A) => A.filter((fr) => fr.some((c) => c.some((v) => v > 0.02))).length;
const TUNED = { fight: { mode: 4, drums: 3, gain: 1.2, x_hail_on: 1, x_hail_pFrom: 0, x_ltn_on: 1, x_ltn_pFrom: 0, x_ko_on: 1, x_ko_pFrom: 0, maxExtra: 3 }, flash: { ms: 200, strongColor: '#00ff40', echoes: 4 },
  rise: { look: 1, baseOwn: 1, baseColor: '#2040ff', strongColor: '#00ff40', sparkCount: 9 }, punch: { duck: 0.3, duckRecover: 0.4 } };
const ov = (stage) => STAGE_OVERRIDES[stage] || {};

if (O) {
  const om = O.mods;
  for (const [label, over, park, scene] of [['defaults, fill from the punches', {}, null, 'inferno'], ['tuned (dance style, 3 effects, flash / rise colours, duck), fill parked 0.7, storm', TUNED, 0.7, 'storm']]) {
    const base = { over, park, scene };
    const A = frames(om, O.fx, 'fight', base), B = frames(NEWF, FX, 'fight', { ...base, forced: ov('fight') });
    let d = cmp(A, B); check(!d && lit(A) > 40, `FIGHT יחד = old FIGHT with "show the punch" on: ${label} (${A.length} frames x 5 columns, ${lit(A)} lit)${d ? `: ${d}` : ''}`);
    const A2 = frames(om, O.fx, 'punch', { ...base, over: { ...over, punch: { ...over.punch, dance: 0 } } }), B2 = frames(NEWF, FX, 'punch', { ...base, forced: ov('punch') });
    d = cmp(A2, B2); check(!d && lit(A2) > 40, `מכה = old full-punch tab with the dance off: ${label} (${lit(A2)} lit)${d ? `: ${d}` : ''}`);
    const A3 = frames(om, O.fx, 'punch', { ...base, over: { ...over, punch: { ...over.punch, dance: 1, flash: 0, rise: 0, tier: 0 } } }), B3 = frames(NEWF, FX, 'dance', { ...base, forced: ov('dance') });
    d = cmp(A3, B3); check(!d && lit(A3) > 40, `ריקוד (growth 0) = old full-punch tab with the punch layers off: ${label} (${lit(A3)} lit)${d ? `: ${d}` : ''}`);
  }
  // the tab with the dance off is dark without a punch, and the dance tab draws no punch layer
  const dark = frames(NEWF, FX, 'punch', { forced: ov('punch'), script: [], nFrames: 60 });
  check(dark.every((fr) => fr.every((c) => c.every((v) => v === 0))), 'מכה: with no punch the strip is dark (no dance behind the punch)');
  const dn = frames(NEWF, FX, 'dance', { forced: ov('dance'), script: [{ t: 0.1, power: 95 }], nFrames: 12, over: { punch: { duck: 1 } } }), fullDance = frames(NEWF, FX, 'fight', { forced: { ...ov('fight'), punch: { dance: 1, flash: 0, rise: 0, tier: 0 } }, script: [{ t: 0.1, power: 95 }], nFrames: 12, over: { punch: { duck: 1 } } });
  check(cmp(dn, fullDance) === null && dn.slice(5).every((fr) => fr.every((c) => c.every((v) => v <= 1))), 'ריקוד: a punch of 95 draws neither the flash nor the rise (the frames are the dance alone)');
  const withPunch = frames(NEWF, FX, 'fight', { forced: ov('fight'), script: [{ t: 0.1, power: 95 }], nFrames: 12 });
  check(cmp(dn, withPunch) !== null, 'harness sensitivity: FIGHT יחד with the same punch differs from the dance alone');
  // growth 1 (fullstrip) = the old full-strip tab at the level the follower parks (no punches, so no duck)
  const lvl = 0.6, bg = lvl * lvl * (3 - 2 * lvl);
  const F0 = frames(om, O.fx, 'fullstrip', { script: [], nFrames: 90, extra: () => ({ bgManual: bg }) }), F1 = frames(NEWF, FX, 'dance', { script: [], nFrames: 90, park: lvl, over: { dance: { growth: 1 } }, forced: ov('dance') });
  const d1 = cmp(F0, F1); check(!d1 && lit(F0) > 20, `ריקוד growth 1 = old מילוי הפס at the same level (${lit(F0)} lit)${d1 ? `: ${d1}` : ''}`);
  const F2 = frames(NEWF, FX, 'dance', { script: SCRIPT, nFrames: 120, over: { dance: { growth: 1 } }, forced: ov('dance') }), F3 = frames(NEWF, FX, 'dance', { script: SCRIPT, nFrames: 120, over: { dance: { growth: 1 }, punch: { duck: 1 } }, forced: ov('dance') });
  check(cmp(F2, F3) !== null, 'ריקוד growth 1: the duck param dims the dance while a punch plays');
  // the harness can fail
  const T = frames(NEWF, FX, 'fight', { forced: ov('fight'), over: { flash: { strongColor: '#00ff40' } } }), A = frames(om, O.fx, 'fight', {});
  check(cmp(A, T) !== null, 'harness sensitivity: a changed flash colour makes the frames differ from the old ones');

  // ------------------------------------------------------------ 2. nothing is lost
  for (const n of ['fight', 'punch', 'rise', 'flash', 'fullstrip']) {
    const o = om[n].params, nw = NEWM[n].params, miss = o.filter((d) => { const q = nw.find((x) => x.key === d.key); return !q || q.min !== d.min || q.max !== d.max || (q.def !== d.def && !(d.key in (OLDVAL[n] || {}))) || q.type !== d.type; });
    check(miss.length === 0, `${n}.js: every old param keeps its key, range and default (stored values stay valid)${miss.length ? `: ${miss.map((d) => d.key).join(',')}` : ''}`);
    // the defaults that moved on 7.12 to the game's values: oldlook.mjs holds the old value (it must equal the old tree's) and today's differs from it
    const moved = Object.keys(OLDVAL[n] || {}).filter((k) => nw.some((x) => x.key === k));
    if (moved.length) { const wrong = moved.filter((k) => { const od = o.find((x) => x.key === k), nd = nw.find((x) => x.key === k); return !od || od.def !== OLDVAL[n][k] || nd.def === od.def; }); check(wrong.length === 0, `${n}.js: ${moved.length} defaults moved to the game's values on 7.12 (${moved.join(',')}); the old ones in oldlook.mjs equal the old tree's${wrong.length ? `; WRONG: ${wrong.join(',')}` : ''}`); }
  }
}
{
  const reach = (stage) => { const R = {}, add = (fx, k) => (R[fx] ??= new Set()).add(k); const mods = (fx) => NEWM[fx];
    for (const sec of SECTIONS[stage]) for (const it of sec.items) {
      if (it.custom === 'punchLayers') { add('rise', 'colOn'); /* the shape control */ } if (it.custom === 'punchLayers') for (const L of LAYERS) for (const d of layerDefs(L, mods)) { add(L.fx, d.key); if (L.mirror && L.keys?.includes(d.key)) add(L.mirror, d.key); }
      else if (it.custom === 'fxTable') for (const d of FIGHT.params.filter((q) => q.table)) add('fight', d.key);
      else for (const d of itemDefs(it, NEWM[it.fx].params)) add(it.fx, d.key);
    }
    return R; };
  const P = reach('punch'), D = reach('dance'), keys = (m) => m.params.map((d) => d.key), left = (R, fx, tabs) => keys(NEWM[fx]).filter((k) => !R[fx]?.has(k) && !tabs.some((T) => T[fx]?.has(k)));
  // the old "עמוד עלייה" and "הבזק והדהוד" tabs: every param, the rise base colour and its own-colour switch and the look included
  check(left(P, 'rise', []).length === 0 && left(P, 'flash', []).length === 0, `מכה offers every flash.js and rise.js param (left out: ${[...left(P, 'rise', []), ...left(P, 'flash', [])].join(', ') || 'none'})`);
  check(P.rise.has('look') && P.rise.has('baseColor') && P.rise.has('baseOwn'), 'מכה offers the rise "look" choice and the rise base colour');
  // the old FIGHT tab: the effects table and the effects switch in מכה, the dance / growth in ריקוד; the old whole-punch tab: layers in מכה, duck in ריקוד
  const fightLeft = left(P, 'fight', [D]).filter((k) => k !== 'showPunch');
  check(fightLeft.length === 0, `every old FIGHT param is in מכה or ריקוד (only "show the punch" is gone: FIGHT יחד always shows it; left out: ${fightLeft.join(', ') || 'none'})`);
  const punchLeft = left(P, 'punch', [D]).filter((k) => k !== 'dance');
  check(punchLeft.length === 0, `every old whole-punch param is in מכה or ריקוד (only the dance layer switch is gone: מכה has none, ריקוד is all dance; left out: ${punchLeft.join(', ') || 'none'})`);
  const fsLeft = left(D, 'fullstrip', []);
  check(fsLeft.join() === 'fullSec,fullDrainSec,fullPower,fullHoldSec,ease', `ריקוד offers the old מילוי הפס growth; its own follower (${fsLeft.join(',')}) is replaced by the game follower of "מילוי הריקוד"`);
  check(Object.keys(STAGE_OVERRIDES).join() === 'punch,dance,fight' && STAGE_OVERRIDES.punch.punch.dance === 0 && STAGE_OVERRIDES.fight.fight.showPunch === 1, 'what a tab forces is only the dance layer (מכה), the punch layers (ריקוד) and show-the-punch (FIGHT יחד)');
  check(SECTIONS.fight.length === 0 && STAGES.find((s) => s.id === 'fight').view === true, 'FIGHT יחד has no param sections (view only)');
  // tabs
  check(STAGES.map((s) => s.id).join() === 'standby,shout,punch,dance,fight,cooldown' && !STAGES.some((s) => s.id === 'ko' || /K\.O|פיצוץ/.test(s.label)), `tabs: ${STAGES.map((s) => s.label).join(' | ')} (no K.O. tab)`);
  check(['rise', 'flash'].every((i) => resolveStage(i).id === 'punch') && resolveStage('fullstrip').id === 'dance' && resolveStage('ko').id === 'fight' && resolveStage('nope').id === 'standby' && resolveStage('').id === 'standby' && Object.keys(LEGACY).length === 4, 'a stored tab id that no longer exists falls back (rise / flash -> מכה, fullstrip -> ריקוד, ko -> FIGHT יחד, unknown -> STANDBY)');
  check(STAGES.every((s) => (DEPS[s.id] || [s.id]).length >= 1) && DEPS.dance.includes('fullstrip') && DEPS.punch.includes('flash') && DEPS.punch.includes('rise'), 'every tab loads the files it composes');
  const src = readFileSync(join(lab, 'lab.js'), 'utf8');
  check(src.includes('הקצה הלבן העף') && !src.includes('הכובע הלבן'), 'SHOUT "החזקת חוזק צעקה" help says "הקצה הלבן העף", not "הכובע הלבן"');
  check(!/stage\.kind === 'ko'|id: 'ko'/.test(src) && !readFileSync(join(lab, 'tabs.js'), 'utf8').includes("id: 'ko'"), 'the lab UI has no K.O. tab or button (ko.js and its check stay)');
}
console.log(bad ? `\n${bad} check(s) FAILED` : '\nall checks passed');
process.exit(bad ? 1 : 0);
