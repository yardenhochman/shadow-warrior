// The FIGHT tab's per-effect settings (tierset.js) against the version before them (ffbc5c4: meter.js + tierfx.js with the tier hard-wired):
//   node simulator/web/lab/test/fight_fx_check.mjs        (exit 1 on a failed check; needs the git history for the old files)
// 1. at the defaults the meter gives the same level / tier / palette / background / accents on every frame of a fixed punch script, and
//    the tier effects draw the same pixels (all 5 columns), at max tier 1 (the game) and 3;
// 2. what the new settings do: effect off / range / weakest punch / rotation skipping, palette and growth ranges, manual level, colours.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, copyFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ActivityMeter, METER_DEFAULTS, meterConstsOf } from '../meter.js';
import { FX_DEFAULTS, fxOf, fxParams, EFFECTS } from '../tierset.js';
import * as NEW from '../effects/tierfx.js';

const here = dirname(fileURLToPath(import.meta.url)), lab = join(here, '..'), OLD = 'ffbc5c4';
const dir = mkdtempSync(join(tmpdir(), 'fightfx-'));
mkdirSync(join(dir, 'effects'));
const show = (f) => execFileSync('git', ['show', `${OLD}:simulator/web/lab/${f}`], { cwd: lab, encoding: 'utf8' });
writeFileSync(join(dir, 'meter.js'), show('meter.js'));
writeFileSync(join(dir, 'effects/tierfx.js'), show('effects/tierfx.js'));
copyFileSync(join(lab, 'fxlib.js'), join(dir, 'fxlib.js'));
writeFileSync(join(dir, 'package.json'), '{"type":"module"}');
const OM = await import(join(dir, 'meter.js')), OT = await import(join(dir, 'effects/tierfx.js'));

let bad = 0;
const check = (ok, msg) => { if (!ok) { bad++; console.log(`FAIL  ${msg}`); } else console.log(`ok    ${msg}`); };
const DT = 1 / 30, N = 60, COLS = 5;

/** A fixed script: sustained heavy punching (all tiers), mixed powers, then idle and a second softer round. */
function script() {
  const pw = [95, 55, 80, 30, 90, 45, 70, 85, 60, 100, 75, 44, 46, 74], list = [];
  let t = 0, k = 0;
  while (t < 36) { list.push({ t, power: pw[k++ % pw.length] }); t += 0.35; }
  for (t = 44; t < 52; t += 1.1) list.push({ t, power: 62 });
  return list;
}
const STRONG = 75;

/** Runs both implementations side by side; returns the first difference or null. */
function compareRun(maxTier) {
  const style = { ...METER_DEFAULTS, maxTier };
  const o = new OM.ActivityMeter(style), n = new ActivityMeter(style, meterConstsOf(Object.fromEntries(fxParamsDefaults()), null));
  const punches = script(), hits = [];
  const stO = Array.from({ length: COLS }, () => ({})), stN = Array.from({ length: COLS }, () => ({}));
  const accO = [], accN = [], plist = [];
  let idx = 0, id = 0, accId = 0, diffs = null, frames = 0, lit = 0, kinds = new Set();
  for (let step = 0; step * DT < 60 && !diffs; step++) {
    const t = step * DT;
    while (idx < punches.length && punches[idx].t <= t) {
      const { power } = punches[idx++], strong = power >= STRONG;
      plist.push({ id: ++id, t, intensity: power });
      const ao = o.punch(power, strong), an = n.punch(power, strong);
      const sig = (a) => a.map((x) => `${x.preset}:${x.tier}:${x.kind}:${x.gain}`).join('|');
      if (sig(ao) !== sig(an)) { diffs = `t=${t.toFixed(2)} accents ${sig(ao)} vs ${sig(an)}`; break; }
      for (const a of ao) { accO.push({ id: ++accId, t, power, ...a }); kinds.add(`${a.preset}:${a.tier}:${a.kind}`); }
      for (const a of an) accN.push({ id: accId - ao.length + an.indexOf(a) + 1, t, power, ...a });
    }
    if (diffs) break;
    o.advance(DT); n.advance(DT);
    if (o.level !== n.level || o.tier !== n.tier || o.background !== n.background || o.weights.some((w, i) => w !== n.weights[i])) { diffs = `t=${t.toFixed(2)} meter level ${o.level}/${n.level} tier ${o.tier}/${n.tier} bg ${o.background}/${n.background} palette ${o.weights}/${n.weights}`; break; }
    for (let c = 0; c < COLS; c++) {
      const mk = (acc, st) => ({ p: { gain: 1, waitRise: 1 }, state: st[c], n: N, cols: COLS, col: c, punches: plist, accents: acc, cfg: { punch_flash_ms: 130 } });
      const a = new Float32Array(N * 3), b = new Float32Array(N * 3);
      OT.render(t, mk(accO, stO), a); NEW.render(t, mk(accN, stN), b);
      for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) { diffs = `t=${t.toFixed(2)} col ${c} pixel ${i}: ${a[i]} vs ${b[i]}`; break; }
      if (diffs) break;
      if (a.some((v) => v > 0)) lit++;
    }
    frames++;
  }
  return { diffs, frames, lit, kinds: [...kinds].sort().join(' ') };
}
function fxParamsDefaults() { // the FIGHT tab's params at their defaults (what paramsOf gives with nothing saved)
  const d = {};
  for (const q of fxParams('p', 'f')) d[q.key] = q.def;
  for (const [k, v] of Object.entries({ tierAt1: 0.2, tierAt2: 0.5, tierAt3: 0.8, hyst: 0.05, activityTau: 1.5, activityFull: 2, fadeSec: 1, fullPower: 30, fullHoldSec: 1.25 })) d[k] = v;
  return Object.entries(d);
}

for (const maxTier of [1, 3]) {
  const r = compareRun(maxTier);
  console.log(`max tier ${maxTier}: ${r.frames} frames, tier effect drawn on ${r.lit} column-frames, kinds ${r.kinds}`);
  check(!r.diffs, `defaults, max tier ${maxTier}: identical level / tier / palette / background / accents / pixels to ${OLD}${r.diffs ? ` (${r.diffs})` : ''}`);
  check(r.lit > 0 && (maxTier === 1 ? r.kinds === 'inferno:hook:1' : r.kinds.includes('storm:heavy') && r.kinds.includes('retro:heavy') && r.kinds.includes('storm:hook')), `max tier ${maxTier}: the script reaches the effects it should`);
}

// ---------------------------------------------------------------- the new settings
const DEF = Object.fromEntries(fxParamsDefaults());
const meterWith = (over = {}, o = {}, style = {}) => new ActivityMeter({ ...METER_DEFAULTS, maxTier: 3, ...style }, { ...meterConstsOf({ ...DEF, ...over }, o.manual ? { on: true, level: o.level ?? 0 } : null) });
const settle = (m, secs = 3) => { for (let i = 0; i < secs / DT; i++) m.advance(DT); };
const names = (a) => a.map((x) => x.fx).join(',');

{ // manual level: parked, no drain, the level's stage
  const m = meterWith({}, { manual: true, level: 0.9 }); settle(m);
  check(m.level === 0.9 && m.tier === 3 && m.palette[1] === 1, 'manual 0.9: level parked, tier 3, storm palette');
  m.punch(95, true); settle(m, 30); check(m.level === 0.9, 'manual: no drain after 30 s, punches do not move it');
  m.setStyle({ ...METER_DEFAULTS, maxTier: 1 }, meterConstsOf(DEF, { on: true, level: 0.9 })); m.advance(DT);
  check(m.tier === 3 && m.style.maxTier === 3, 'manual ignores the max tier cap (the parked level is the choice)');
  { // a parked LEVEL does not park the fill: no punches, the follower stays empty
    const g = meterWith({}, { manual: true, level: 0.95 }); settle(g); check(g.full === 0 && g.background === 0, 'parked level 0.95 alone leaves the dance fill at 0 (the 70e81e3 coupling is gone)'); }
  const lo = meterWith({}, { manual: true, level: 0.1 }); settle(lo);
  check(lo.tier === 0 && lo.punch(95, true).length === 0, 'manual 0.1: tier 0, a heavy punch adds nothing');
  const mid = meterWith({}, { manual: true, level: 0.45 }); settle(mid); mid.setStyle(mid.style, { ...mid.c, manualLevel: 0.55 }); mid.advance(DT); mid.setStyle(mid.style, { ...mid.c, manualLevel: 0.47 }); mid.advance(DT);
  check(mid.tier === 1, 'manual: no hysteresis (0.55 -> 0.47 is tier 1 at once)');
}
{ // parked dance fill (the lab's main manual control): the follower is parked, the level and palette stay the game's
  const fillWith = (fill, style = {}, over = {}) => new ActivityMeter({ ...METER_DEFAULTS, ...style }, meterConstsOf({ ...DEF, ...over }, { fillOn: true, fill }));
  const f95 = fillWith(0.95); settle(f95);
  check(f95.full === 0.95 && f95.background > 0.99, 'fill 0.95 parked: the dance fills the strip with no punches');
  check(f95.level === 0 && f95.tier === 0 && f95.palette.every((w) => w === 0), 'fill 0.95: the level stays 0, the palette is the scene\'s own');
  check(f95.style.maxTier === METER_DEFAULTS.maxTier, 'fill parked: max tier stays the game\'s (not forced to 3)');
  const f10 = fillWith(0.1); settle(f10);
  check(f10.full === 0.1 && f10.background < 0.05, 'fill 0.1 parked: the dance stays low');
  for (const m of [f95, f10]) { m.punch(100, true); settle(m, 30); }
  check(f95.full === 0.95 && f10.full === 0.1, 'fill parked: no drain after 30 s, strong punches do not move it');
  check(f95.level < 0.5 && f95.palette.every((w) => w === 0) && f10.palette.every((w) => w === 0), 'fill parked with a punch: the level follows the punch but the max tier 1 keeps the palette fire');
  const hot = fillWith(0.95, { maxTier: 3 }); for (let i = 0; i < 60 / DT; i++) { if (i % 10 === 0) hot.punch(100, true); hot.advance(DT); }
  check(hot.level > 0.9 && hot.palette[1] > 0.99, 'fill parked, max tier 3 and punches: the level and storm palette come from the punches as in the game');
  const z = fillWith(0.9, { maxTier: 0 }); settle(z); check(z.background === 0, 'max tier 0: no dance growth even with a parked fill (as the game)');
  const same = fillWith(0.4, {}, {}); const free = new ActivityMeter({ ...METER_DEFAULTS }, meterConstsOf(DEF, null));
  for (let i = 0; i < 20 / DT; i++) { if (i % 12 === 0) { same.punch(70, true); free.punch(70, true); } same.advance(DT); free.advance(DT); }
  check(same.level === free.level && same.tier === free.tier && same.weights.join() === free.weights.join() && same.activity === free.activity, 'fill parked vs from punches: level, tier, palette and activity identical');
}
{ // one effect off: the rotation skips it
  const kinds = (over) => { const m = meterWith(over, { manual: true, level: 0.9 }); settle(m); return Array.from({ length: 6 }, () => names(m.punch(90, true))); };
  check(kinds({}).join() === 'ltn,thu,hail,ltn,thu,hail', 'storm heavies in turn: ltn, thu, hail');
  check(kinds({ thuOn: 0 }).join() === 'ltn,hail,ltn,hail,ltn,hail', 'THUNDERCLAP off: skipped, the others keep their turn');
  const m = meterWith({ ltnOn: 0, thuOn: 0, hailOn: 0 }, { manual: true, level: 0.9 }); settle(m);
  check(names(m.punch(90, true)) === 'gust', 'all storm heavies off: a heavy punch falls to the hook (gust)');
}
{ // ranges, weakest punch, gain, colours
  const at = (lvl, over = {}) => { const m = meterWith(over, { manual: true, level: lvl }); settle(m); return m; };
  check(names(at(0.6).punch(90, true)) === 'ko', 'level 0.6: K.O. FLASH (retro heavy)');
  check(names(at(0.6, { koFrom: 0.7 }).punch(90, true)) === 'pix', 'K.O. FLASH from 0.7: level 0.6 skips to PIXEL BLAST');
  check(names(at(0.9, { ltnFrom: 0.95 }).punch(90, true)) === 'thu', 'LIGHTNING from 0.95: skipped at 0.9');
  check(names(at(0.6, { koPower: 95 }).punch(90, true)) === 'pix', 'weakest punch 95 for K.O. FLASH: a power-90 punch skips it');
  check(names(at(0.3).punch(30, false)) === '' && names(at(0.3).punch(50, false)) === '' && names(at(0.3).punch(80, false)) === 'heat', 'heat ring: not at power 30 / 50, yes at 80');
  check(names(at(0.3, { heatPower: 40, heatStrong: 0 }).punch(50, false)) === 'heat', 'heat ring weakest punch 40: power 50 fires it');
  check(names(at(0.3, { heatStrong: 0 }).punch(60, true)) === '', 'heat ring without the "strong punch" rule: a strong punch of power 60 does not');
  check(names(at(0.9).punch(60, false)) === 'gust' && names(at(0.9, { gustPower: 70, rumPower: 70 }).punch(60, false)) === '', 'gust at power 60; weakest punch 70 (both hooks) silences it');
  check(names(at(0.9, { heatTo: 1, heatFrom: 0 }).punch(90, true)) === 'heat,ltn', 'heat ring range widened to 0..1: ring and a heavy together');
  const g = at(0.6, { koGain: 0.5 }).punch(90, true)[0]; check(g.gain === 0.5, 'gain x0.5: accent gain 0.5');
  const c = at(0.6, { koC2: '#123456' }).punch(90, true)[0]; check(c.cols[1] === '#123456' && c.cols[0] === null, 'a picked colour travels with the accent, default ones as null');
  check(at(0.9, { palStormOn: 0, palArcadeOn: 0 }).palette.every((w) => w === 0), 'both palette shifts off: fire at 0.9');
  check(at(0.9, { palStormOn: 0 }).palette.every((w) => w === 0), 'storm palette off: fire at 0.9 (the arcade range ends at 0.8)');
  const ap = at(0.6, { palArcadeFrom: 0.55, palArcadeTo: 0.65 }); check(ap.palette[0] === 1, 'palette range moved: arcade at 0.6');
  const gr = at(0.1, { growFrom: 0.3 }); const gm = (m) => { m.punch(60, true); for (let i = 0; i < 4 / DT; i++) { m.punch(60, true); m.advance(DT); } return m.background; };
  check(gm(gr) === 0 && gm(at(0.4, { growFrom: 0.3 })) > 0.99, 'dance growth range from 0.3: no growth at 0.1, full growth at 0.4');
  const hot = new ActivityMeter({ ...METER_DEFAULTS, maxTier: 1 }, meterConstsOf(DEF, null)); for (let i = 0; i < 60 / DT; i++) { if (i % 10 === 0) hot.punch(100, true); hot.advance(DT); }
  check(hot.level > 0.9 && hot.tier === 1 && names(hot.punch(90, true)) === 'heat', 'max tier 1 (the game) still cuts the level under tier 2: level >0.9, only the heat ring'); 
}
{ // tierfx draws a picked colour; the defaults are the game's
  const draw = (cols) => {
    const st = {}, out = new Float32Array(N * 3), acc = [{ id: 1, t: 0, preset: 'storm', tier: 'hook', kind: 1, power: 70, gain: 0.8, cols }];
    for (let i = 0; i < 6; i++) NEW.render(0.05 + i * 0.03, { p: { gain: 1, waitRise: 0 }, state: st, n: N, cols: 1, col: 0, punches: [], accents: acc, cfg: {} }, out);
    return out;
  };
  const a = draw([null]), b = draw(['#00ff00']);
  const peak = (o) => { let mx = 0, at = 0; for (let i = 0; i < N; i++) { const s = o[i * 3] + o[i * 3 + 1] + o[i * 3 + 2]; if (s > mx) { mx = s; at = i; } } return [o[at * 3], o[at * 3 + 1], o[at * 3 + 2]]; };
  const pa = peak(a), pb = peak(b);
  check(pb[1] > pb[0] && pb[1] > pb[2] && !(pa[1] > pa[0] && pa[1] > pa[2]), `RUMBLE in a picked green is green (${pb.map((v) => v.toFixed(2))}), in the game's hue it is not (${pa.map((v) => v.toFixed(2))})`);
}
check(Object.keys(FX_DEFAULTS).length === EFFECTS.length + 3 && Object.keys(fxOf({})).length === EFFECTS.length + 3, 'fxOf({}) = the defaults for the 9 effects, 2 palettes and the growth');
console.log(bad ? `\n${bad} check(s) FAILED` : '\nall checks passed');
process.exit(bad ? 1 : 0);
