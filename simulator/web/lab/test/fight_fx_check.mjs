// The FIGHT tab's effects table (fightfx.js), without the theme meter (Yarden 6.12):   node simulator/web/lab/test/fight_fx_check.mjs
// Exit 1 on a failed check. Needs the git history for the "before" files (commit OLD, the last version with the theme meter).
//  1. defaults: all 9 effects off, so nothing extra fires at any power / fill; stale keys of the removed meter and of the removed K.O. progress are ignored;
//  2. every gate (punch power, dance fill) at and around its bounds, for each of the 9 effects (bounds inclusive);
//  3. every Nth qualifying punch; max extra effects per punch with the table order as the priority; preview = what a punch then does;
//  4. colours: the scene's own (default) vs hand-picked vs the game's originals; tierfx draws every effect in each mode;
//  5. no K.O. progress anywhere in the FIGHT / whole-punch tabs (state, params, help, labels, UI code, timing axes); Yarden 6.12: the knock-out is not a game element;
//  6. the follower is the old meter's, frame for frame; and with every effect off the whole B frames (dance, growth, punch flash / rise, 5 columns,
//     the FIGHT and whole-punch tabs) equal the old ones at the game's max tier 1 with the heat ring excluded: the look Yarden likes is untouched.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FightState, fxRowsOf, maxExtraOf, fxTableParams, sceneCols, sceneHues, colsOf, ROW_DEFAULTS } from '../fightfx.js';
import { EFFECTS } from '../tierset.js';
import { StripPipe } from '../pipeline.js';
import { scorePunch } from '../../js/scoring.js';
import { patchOldTreeLiftKnee } from './rest80_patch.mjs';
import { defaults } from '../../js/config.js';
import * as FIGHT from '../effects/fight.js';
import * as PUNCH from '../effects/punch.js';
import * as RISE from '../effects/rise.js';
import * as FLASH from '../effects/flash.js';
import * as TIERFX from '../effects/tierfx.js';
import { oldLook, noV2 } from './oldlook.mjs';

const here = dirname(fileURLToPath(import.meta.url)), lab = join(here, '..'), OLD = 'ce6ea84';
let bad = 0;
const check = (ok, msg) => { if (!ok) { bad++; console.log(`FAIL  ${msg}`); } else console.log(`ok    ${msg}`); };
const KEYS = EFFECTS.map((e) => e.key), k = (key, f) => `x_${key}_${f}`;
// the heat ring is on by default since 7.12 (the game's table); the rows below start from "all off" as these checks were written
const on = (...keys) => ({ x_heat_on: 0, ...Object.fromEntries(keys.map((x) => [k(x, 'on'), 1])) });
/** A state with the given param overrides (a partial `p` as the lab's paramsOf would give), the dance fill parked at `at.full`. */
function state(p = {}, at = {}) {
  const s = new FightState({}, {}); s.setStyle({}, {}, { rows: fxRowsOf({ x_heat_on: 0, ...p }), maxExtra: maxExtraOf(p), park: { fillOn: at.full != null, fill: at.full ?? 0 } });
  s.advance(0); return s;
}
const fired = (s, power) => s.punch(power, { intensity: power }).map((a) => a.fx);

// ---------------------------------------------------------------- 1. defaults
{
  let any = 0;
  for (const full of [0, 0.5, 1]) for (let pw = 0; pw <= 100; pw += 5) any += fired(state({}, { full }), pw).length;
  check(any === 0, 'rows all off: nothing extra fires at any power or fill');
  // the defaults since 7.12 are the game's table (fight_table.rs): the heat ring on for power 75+ at any dance fill, the other 8 rows off
  const dRows = fxRowsOf({}), stateDef = (full) => { const st = new FightState({}, {}); st.setStyle({}, {}, { rows: dRows, maxExtra: maxExtraOf({}), park: { fillOn: true, fill: full } }); st.advance(0); return st; };
  check(dRows.length === 9 && dRows.filter((r) => r.on).map((r) => r.key).join() === 'heat' && dRows.find((r) => r.key === 'heat').pFrom === 75, 'defaults: only the heat ring row is on (power from 75), the other 8 rows off');
  const heatOnly = [0, 0.5, 1].every((full) => [...Array(21).keys()].every((i) => { const pw = i * 5, f = fired(stateDef(full), pw); return pw >= 75 ? f.join() === 'heat' : f.length === 0; }));
  check(heatOnly, 'defaults: the heat ring fires at power 75+ at any fill, nothing else fires at any power');
  // the lab fills a param's default from the param definition; fxRowsOf({}) must say the same (a drifting default would show only in the UI)
  const defs = Object.fromEntries(fxTableParams('g').map((d) => [d.key, d.def]));
  check(JSON.stringify(fxRowsOf(defs)) === JSON.stringify(fxRowsOf({})) && maxExtraOf(defs) === 1, 'defaults: the params\' defaults equal fxRowsOf({}) (max extra 1)');
  const stale = { maxTier: 3, fillSec: 9, tierAt2: 0.1, heatOn: 1, koOn: 1, koFrom: 0, palStormOn: 1, meterLevel: 0.9, ko_on: 1, koManual: true, koLevel: 0.5, koBar: 100, koDecay: 9, [k('ko', 'kFrom')]: 0.7, [k('ko', 'kTo')]: 0.9, [k('pix', 'kFrom')]: 0.5, [k('ko', 'on')]: 'x' };
  check(JSON.stringify(fxRowsOf(stale)) === JSON.stringify(fxRowsOf({})), 'stale keys of the removed meter (maxTier, heatOn, koFrom, koManual, x_*_kFrom, ...) and junk values are ignored, no error');
  check(fxTableParams('g').every((d) => d.label && d.help), 'every table param has a Hebrew label and help');
  check([FIGHT, PUNCH].every((m) => m.params.every((d) => d.label && /[֐-׿]/.test(d.label))), 'every FIGHT / whole-punch param label is Hebrew');
}

// ---------------------------------------------------------------- 2. gates, at and around the bounds
for (const key of KEYS) {
  const e = EFFECTS.find((x) => x.key === key);
  const run = (over, at, pw) => fired(state({ ...on(key), ...over }, at), pw).includes(key);
  const a = 40, b = 60;
  // power
  const P = { [k(key, 'pFrom')]: a, [k(key, 'pTo')]: b };
  check(!run(P, {}, a - 1) && run(P, {}, a) && run(P, {}, b) && !run(P, {}, b + 1) && run(P, {}, 50), `${key}: power gate ${a}..${b}: fires at ${a} and ${b}, not at ${a - 1} / ${b + 1}`);
  // dance fill
  const F = { [k(key, 'pFrom')]: 0, [k(key, 'fFrom')]: 0.3, [k(key, 'fTo')]: 0.6 };
  check(!run(F, { full: 0.29 }, 50) && run(F, { full: 0.3 }, 50) && run(F, { full: 0.6 }, 50) && !run(F, { full: 0.61 }, 50), `${key}: dance fill gate 0.3..0.6 (inclusive)`);
  // the two gates are an AND; stale K.O. range keys change nothing (a row with them behaves as before)
  const A = { ...P, ...F, [k(key, 'pFrom')]: a, [k(key, 'pTo')]: b };
  check(run(A, { full: 0.4 }, 50) && !run(A, { full: 0.1 }, 50) && !run(A, { full: 0.4 }, 10), `${key}: the two gates are ANDed (each one alone blocks)`);
  const Z = { ...A, [k(key, 'kFrom')]: 0.9, [k(key, 'kTo')]: 0.95 };
  check(run(Z, { full: 0.4 }, 50) === run(A, { full: 0.4 }, 50) && !run(Z, { full: 0.1 }, 50), `${key}: stale K.O. range keys are ignored`);
  check(e.power >= 0 && ROW_DEFAULTS[key].pFrom === e.power, `${key}: default weakest power is the game's (${e.power})`);
}
{ // the gate reads the follower as the punch LANDS: the punch's own contribution does not count
  const s = new FightState({}, {}); s.setStyle({}, {}, { rows: fxRowsOf({ ...on('ko'), [k('ko', 'fFrom')]: 0.5, [k('ko', 'pFrom')]: 0 }), maxExtra: 1, park: {} });
  s.full = 0.4; const a1 = s.punch(80, { intensity: 80 }).length; s.advance(0.1); s.full = 0.5; const a2 = s.punch(80, { intensity: 80 }).length;
  check(a1 === 0 && a2 === 1, 'the fill gate sees the follower as the punch lands (this strong punch\'s own rise does not count)');
}

// ---------------------------------------------------------------- 3b. counters across toggling / N changes, garbage power, Hebrew help text
{
  const base = { ...on('hail'), [k('hail', 'every')]: 3, [k('hail', 'pFrom')]: 0 };
  const s = state(base); fired(s, 50); fired(s, 50); // 2 counted
  s.setStyle({}, {}, { rows: fxRowsOf({ ...base, [k('hail', 'on')]: 0 }) }); fired(s, 50);
  s.setStyle({}, {}, { rows: fxRowsOf(base) });
  check([50, 50, 50].map((pw) => fired(s, pw).length).join() === '0,0,1', 'switching a row off and on starts its every-3rd count afresh');
  const s2 = state({ ...base, [k('hail', 'every')]: 5 }); for (let i = 0; i < 4; i++) fired(s2, 50);
  s2.setStyle({}, {}, { rows: fxRowsOf({ ...base, [k('hail', 'every')]: 2 }) });
  check([50, 50].map((pw) => fired(s2, pw).length).join() === '0,1', 'changing N restarts the count (lowering 5 -> 2 does not fire at once)');
  const s3 = state({ ...on('hail'), [k('hail', 'pFrom')]: 0 }), s4 = state({ ...on('hail'), [k('hail', 'pFrom')]: 60 });
  check([NaN, undefined, 'x', null].every((v) => fired(s3, v).length === 0), 'non-finite / garbage power is no punch: nothing fires, even with the range 0..100');
  check(fired(s3, Infinity).length === 1 && fired(s4, Infinity).length === 1 && fired(s3, -Infinity).length === 1 && fired(s4, -Infinity).length === 0, 'power +-Infinity clamps to 100 / 0');
  const src = readFileSync(join(lab, 'lab.js'), 'utf8') + readFileSync(join(lab, 'effects/tierfx.js'), 'utf8') + readFileSync(join(lab, 'index.html'), 'utf8');
  check(!/מד הפעילות|מד מהמכות|שלב 3|ברמה שהמד|אפקטי שלבי המד|האפקטים שהמד|עוצמת אפקטי השלבים/.test(src), 'no Hebrew help or title still describes the removed meter, tiers or levels');
  check(!/Real bag punches|As on the strip/.test(src), 'the side checkboxes are Hebrew');
}

// ---------------------------------------------------------------- 3. every Nth, max per punch, priority, preview
{
  const p = { ...on('hail'), [k('hail', 'every')]: 3, [k('hail', 'pFrom')]: 50 }, s = state(p);
  const seq = [60, 10, 60, 60, 20, 60, 60, 60, 60].map((pw) => fired(s, pw).length);   // qualifying: 60s; the 10 / 20 do not count
  check(seq.join() === '0,0,0,1,0,0,0,1,0'.split(',').join() || seq.join() === [0, 0, 0, 1, 0, 0, 0, 1, 0].join(), `every 3rd qualifying punch (weak punches do not count): ${seq.join('')}`);
  const s1 = state({ ...on('hail'), [k('hail', 'pFrom')]: 0 }); check([1, 2, 3, 4].every(() => fired(s1, 50).length === 1), 'every 1 = every qualifying punch');
  const s5 = state({ ...on('hail'), [k('hail', 'every')]: 2, [k('hail', 'pFrom')]: 0 }); fired(s5, 50);
  check(s5.plan(50, false).length === 1 && s5.plan(50, false).length === 1 && fired(s5, 50).length === 1, 'preview does not move the counters (the next punch fires after any number of previews)');
  const s6 = state({ ...on('hail'), [k('hail', 'every')]: 2, [k('hail', 'pFrom')]: 50 }); fired(s6, 49); fired(s6, 49);
  check(fired(s6, 60).length === 0 && fired(s6, 60).length === 1, 'a gated-out punch does not advance the counter');
}
{
  const p = { ...on('ko', 'pix', 'fire'), [k('ko', 'pFrom')]: 0, [k('pix', 'pFrom')]: 0, [k('fire', 'pFrom')]: 0 };
  const run = (mx) => { const s = state({ ...p, maxExtra: mx }); return fired(s, 80); };
  check(run(1).join() === 'ko' && run(2).join() === 'ko,pix' && run(3).join() === 'ko,pix,fire' && run(9).join() === 'ko,pix,fire' && run(0).length === 0, 'max extra per punch: the table order is the priority (ko, pix, fire), 0 = none');
  // priority is the TABLE order, not the order the rows were switched on or their power thresholds
  const s = state({ ...on('rum', 'ko'), [k('rum', 'pFrom')]: 0, [k('ko', 'pFrom')]: 90, maxExtra: 1 });
  check(fired(s, 95).join() === 'ko' && fired(s, 50).join() === 'rum', 'priority = table order (ko above rum) among the rows that qualify; a row that does not qualify does not take the slot');
  // a row cut by the limit keeps its turn (no hidden rotation, no lost turn)
  const c = state({ ...on('ko', 'pix'), [k('ko', 'pFrom')]: 0, [k('pix', 'pFrom')]: 0, [k('pix', 'every')]: 2, maxExtra: 1 });
  const r = [1, 2, 3, 4].map(() => fired(c, 70).join('+'));
  check(r.join() === 'ko,ko,ko,ko', `a row that reached its Nth but is cut by the limit does not rotate in (${r.join(' ')})`);
  check(c.plan(70, false).join() === String(KEYS.indexOf('ko')), 'while a cut row waits, the preview still names the row that fires');
}
{ // preview = what the punch does, over a random mix of gates, powers, every and limits
  let seed = 7; const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  let same = 0, total = 0;
  for (let t = 0; t < 300; t++) {
    const p = { maxExtra: Math.floor(rnd() * 4) };
    for (const key of KEYS) if (rnd() < 0.5) Object.assign(p, on(key), { [k(key, 'pFrom')]: Math.floor(rnd() * 60), [k(key, 'every')]: 1 + Math.floor(rnd() * 3), [k(key, 'fTo')]: rnd() < 0.5 ? 1 : 0.5 });
    const s = state(p, { full: rnd() });
    for (let i = 0; i < 6; i++) { const pw = Math.floor(rnd() * 101), pre = s.plan(pw, false).map((j) => KEYS[j]).join(), act = fired(s, pw).join(); total++; if (pre === act) same++; }
  }
  check(same === total, `preview equals the real punch in ${total} random punches`);
}

// ---------------------------------------------------------------- 4. colours
{
  const row = (over) => fxRowsOf({ ...on('ko'), ...over })[KEYS.indexOf('ko')];
  const acc = (s, over, key = 'ko') => { const st = state({ ...on(key), [k(key, 'pFrom')]: 0, ...over }); return st.punch(80, { intensity: 80, scene: s })[0]; };
  const inf = acc('inferno', {}).cols, sto = acc('storm', {}).cols;
  check(inf.length === 5 && inf.every((c) => /^#[0-9a-f]{6}$/.test(c)) && JSON.stringify(inf) !== JSON.stringify(sto), 'default colours = the scene\'s own: 5 hex colours, different for inferno and storm');
  check(JSON.stringify(inf) === JSON.stringify(sceneCols('ko', 'inferno')), 'default colours are sceneCols(effect, scene)');
  const h = sceneHues('ice_ghost'), cc = sceneCols('heat', 'ice_ghost');
  check(cc.length === 1 && Math.abs(hueOf(cc[0]) - h.base) < 2, 'heat ring in ice_ghost takes the scene\'s base hue');
  check(sceneHues('classic').acc.length === 5 && KEYS.every((x) => sceneCols(x, 'classic').every((c) => c === null || /^#[0-9a-f]{6}$/.test(c))), 'classic (a scene without accents) still gets valid colours');
  check(acc('inferno', { [k('ko', 'colMode')]: 1 }).cols.every((c) => c === null), 'colour mode "game" = the original colours (all null: tierfx keeps its own)');
  const pick = acc('inferno', { [k('ko', 'colMode')]: 2, [k('ko', 'C2')]: '#123456' }).cols;
  check(pick[1] === '#123456' && pick[0] === null && pick.length === 5, 'colour mode "manual": the picked slot, the others stay the game\'s');
  check(row({ [k('ko', 'colMode')]: 2, [k('ko', 'C1')]: EFFECTS[1].cols[0].def }).cols[0] === null, 'a picker left on the game\'s colour counts as "not picked"');
  check(row({ [k('ko', 'C1')]: '#123456' }).colMode === 0 && colsOf(row({ [k('ko', 'C1')]: '#123456' }), 'storm').join() === sceneCols('ko', 'storm').join(), 'a stored pick does not override while the mode is "scene" (the mode decides)');
  // tierfx draws every effect in each mode: lit, finite, and the scene colours differ from the game's (a broken colour plumbing would draw the same)
  const draw = (key, cols) => {
    const st = {}, e = EFFECTS.find((x) => x.key === key), out = new Float32Array(60 * 3);
    const inp = { p: { gain: 1, waitRise: 0 }, state: st, n: 60, cols: 5, col: 2, punches: [], dt: 1 / 30, accents: [{ id: 1, t: 0, power: 90, preset: e.preset, tier: e.tier, kind: e.kind, gain: 1, cols }] };
    const acc = new Float32Array(60 * 3);
    for (let f = 0; f < 40; f++) { const o = new Float32Array(60 * 3); TIERFX.render(f / 30, inp, o); for (let i = 0; i < o.length; i++) acc[i] += o[i]; }
    return acc;
  };
  for (const key of KEYS) {
    const g = draw(key, null), s = draw(key, sceneCols(key, 'ice_ghost')), m = draw(key, EFFECTS.find((x) => x.key === key).cols.map(() => '#ff00ff'));
    const lit = (a) => a.some((v) => v > 0.05) && a.every(Number.isFinite);
    check(lit(g) && lit(s) && lit(m), `${key}: draws lit, finite pixels in the game / scene / picked colours`);
    check(g.some((v, i) => Math.abs(v - s[i]) > 0.02), `${key}: the scene (ice_ghost) colours differ from the game's`);
  }
}
function hueOf(hex) { const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255), mx = Math.max(r, g, b), d = mx - Math.min(r, g, b); if (!d) return 0; const h = mx === r ? ((g - b) / d + 6) % 6 : mx === g ? (b - r) / d + 2 : (r - g) / d + 4; return h * 60; }

// ---------------------------------------------------------------- 5. no K.O. progress in the FIGHT / whole-punch tabs (Yarden 6.12)
{
  const KOKEY = /^ko[A-Z]|_k(From|To)$|^k(From|To)$/;   // koBar, koDecay, koManual, koLevel, x_<effect>_kFrom / kTo (x_ko_on is the effect row 'ko')
  const KOHEB = /K\.O\.|KO\b|נוקאאוט|התקדמות ל/;
  const texts = (d) => [d.label, d.help, d.group, ...(d.names || []), ...(d.moreList || [])].filter((x) => typeof x === 'string');
  const params = [...FIGHT.params, ...PUNCH.params, ...fxTableParams('g')];
  check(!params.some((d) => KOKEY.test(d.key)), 'no K.O. key among the FIGHT / whole-punch params (koBar, koDecay, kFrom, kTo, ...)');
  check(!params.some((d) => texts(d).some((t) => KOKEY.test(t) || KOHEB.test(t))), 'no K.O. wording in any FIGHT / whole-punch param label, help or group');
  check(![FIGHT.meta, PUNCH.meta].some((m) => [m.title, m.note, m.buttons].some((t) => KOHEB.test(t || ''))), 'no K.O. wording in the FIGHT / whole-punch tab title, note or button help');
  const axTexts = [FIGHT, PUNCH].flatMap((m) => m.meta.axes.flatMap((a) => [a.label, a.id, ...a.rows.map((r) => r.label)]));
  check(!axTexts.some((t) => KOHEB.test(t)) && FIGHT.meta.axes.map((a) => a.id).join() === 'p,f' && PUNCH.meta.axes.map((a) => a.id).join() === 'p,f', 'timing tab: only the punch power and dance fill axes');
  check(!EFFECTS.some((e) => [e.name, e.en, e.help, ...e.cols.map((c) => c.label)].some((t) => KOHEB.test(t))), 'no K.O. wording in the nine effects\' names, English names, help or colour labels');
  check(EFFECTS.find((e) => e.key === 'ko').name === 'הבזק צבעוני' && EFFECTS.find((e) => e.key === 'ko').en === 'FLASH', 'the former "K.O. FLASH" row is the neutral "הבזק צבעוני / FLASH" (internal key stays ko)');
  const rows = fxRowsOf({});
  check(rows.every((r) => !Object.keys(r).some((x) => /^k[A-Z]/.test(x))), 'the rows have no K.O. gate fields');
  const f = new FightState();
  check(!['ko', 'koHold', 'quiet'].some((x) => x in f) && !('koBar' in f.c) && !('koDecay' in f.c), 'FightState has no K.O. progress or points model');
  f.punch(100, { intensity: 100, points: 999 }); f.advance(5);
  check(!('ko' in f), 'points passed to punch() are ignored, no K.O. state appears');
  const src = readFileSync(join(lab, 'lab.js'), 'utf8'), a = src.indexOf('the FIGHT drivers, status and effects table'), b = src.indexOf('timing tab: every effect', a);
  const wiring = (src.slice(a, b) + src.slice(src.indexOf('function punch(power)'), src.indexOf('function stepModel')) + src.slice(src.indexOf('function restoreInputs'), src.indexOf('function buildInputs'))).split('\n').filter((l) => !/kind === 'ko'/.test(l)).join('\n');   // the separate פיצוץ K.O. tab keeps its own button
  check(a > 0 && b > a && !/\bko(Manual|Level|Hold|Bar|Decay)\b|\.ko\b|'k(From|To)'|K\.O\.|נקודות/.test(wiring), 'lab.js FIGHT / punch drivers, status, table and input restore have no K.O. progress (manual driver, status line, gate fields, Hebrew help)');
  const tab = src.slice(src.indexOf('function punchInputs'), src.indexOf('function driveBox') > 0 ? src.indexOf('function punchInputs') + 6000 : undefined);
  check(!/ה-K\.O\.|פס ה-K|K\.O\. ידני/.test(tab), 'the punch input box mentions no K.O. bar');
}

// ---------------------------------------------------------------- 6. the follower and the whole frames against the old version
const dir = mkdtempSync(join(tmpdir(), 'fightfx-'));
let OLDTREE = null;
try {
  const tar = execFileSync('git', ['archive', OLD, 'simulator/web/lab', 'simulator/web/js'], { cwd: execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: lab, encoding: 'utf8' }).trim(), maxBuffer: 1 << 28 });
  writeFileSync(join(dir, 'old.tar'), tar);
  execFileSync('tar', ['-xf', join(dir, 'old.tar'), '-C', dir]);
  writeFileSync(join(dir, 'package.json'), '{"type":"module"}');
  const base = join(dir, 'simulator/web/lab');
  // 9.12: the dance now RESTS at 0.8 of the strip at a full meter (meter.rs REST_HEIGHT, Yarden: "never fill the bar all the way with the dancing lights"): floor, danceFightLo and
  // danceFightLoPunch targets are 0.8 instead of 1. The old tree gets the same three numbers, so everything else is still compared frame for frame with ce6ea84.
  const oldMeter = join(base, 'meter.js'); let oldSrc = readFileSync(oldMeter, 'utf8');
  for (const k of ['floor', 'danceFightLo', 'danceFightLoPunch']) { const next = oldSrc.replace(`['${k}', 1]`, `['${k}', Math.fround(0.8)]`); if (next === oldSrc) throw new Error(`old meter.js has no ['${k}', 1] target to patch`); oldSrc = next; }
  writeFileSync(oldMeter, oldSrc);
  patchOldTreeLiftKnee(dir); // 9.12 second round: the wave glow's liftKnee / reach 0.45 at a full meter (not under test here either)
  OLDTREE = { meter: await import(join(base, 'meter.js')), fight: await import(join(base, 'effects/fight.js')), punch: await import(join(base, 'effects/punch.js')), rise: await import(join(base, 'effects/rise.js')),
    flash: await import(join(base, 'effects/flash.js')), tierfx: await import(join(base, 'effects/tierfx.js')) };
} catch (e) { check(false, `could not load the old version ${OLD} from git: ${e.message}`); }
const DT = 1 / 30;
/** The lab's punch script: mixed powers, a burst, a pause (the follower drains), a second round. */
const SCRIPT = (() => { const pw = [95, 55, 80, 30, 90, 45, 70, 85, 60, 100, 75, 44, 46, 74], l = []; let t = 0.2, i = 0; while (t < 9) { l.push({ t, power: pw[i++ % pw.length] }); t += 0.35; } for (t = 13; t < 17; t += 0.9) l.push({ t, power: 62 }); return l; })();
const STRONG = 75;
if (OLDTREE) {
  const O = OLDTREE.meter, style = { ...O.METER_DEFAULTS, maxTier: 1 }, noHeat = { fx: { heat: { on: 0 } } };
  // the follower: old ActivityMeter (max tier 1) vs FightState, every frame, parked and not
  for (const park of [false, true]) {
    const o = new O.ActivityMeter(style, { ...O.METER_CONSTS, ...noHeat, fillManual: park, fillLevel: 0.37 }), n = new FightState({ fullSec: style.fullSec, fullDrainSec: style.fullDrainSec, fullMinLit: style.fullMinLit }, O.METER_CONSTS);
    n.setStyle({ fullSec: style.fullSec, fullDrainSec: style.fullDrainSec, fullMinLit: style.fullMinLit }, O.METER_CONSTS, { rows: fxRowsOf({ x_heat_on: 0 }), park: { fillOn: park, fill: 0.37 } });
    let idx = 0, diff = null, maxBg = 0;
    for (let f = 0; f < 30 * 24 && !diff; f++) {
      const t = f * DT;
      while (idx < SCRIPT.length && SCRIPT[idx].t <= t) { const { power } = SCRIPT[idx++]; const ao = o.punch(power, power >= STRONG), an = n.punch(power, { intensity: power }); if (ao.length || an.length) diff = `accents at ${t}`; }
      o.advance(DT); n.advance(DT);
      if (o.full !== n.full || o.background !== n.background) diff = `t=${t.toFixed(2)} full ${o.full}/${n.full} background ${o.background}/${n.background}`;
      if (n.palette[0] !== 0 || n.palette[1] !== 0 || o.palette[0] !== 0) diff = `palette at ${t}`;
      maxBg = Math.max(maxBg, n.background);
    }
    check(!diff && (park || maxBg > 0.9), `the follower equals the old meter's at max tier 1 every frame${park ? ' (parked fill)' : ` (reaches ${maxBg.toFixed(2)}, drains)`}${diff ? `: ${diff}` : ''}`);
  }

  // whole frames
  const grid = JSON.parse(readFileSync(join(lab, '../../../music/beats.json'), 'utf8'));
  const song = grid[Object.keys(grid)[0]], cfg = defaults();
  const tree = (T) => ({ fight: T.fight, punch: T.punch, rise: T.rise, flash: T.flash, tierfx: T.tierfx });
  const NEW = tree({ fight: oldLook('fight', FIGHT), punch: noV2(PUNCH), rise: oldLook('rise', RISE), flash: oldLook('flash', FLASH), tierfx: TIERFX }), OLDM = tree(OLDTREE);   // the new files at the pre-7.12 lab defaults (oldlook.mjs): the old tree has those
  /** Runs a stage ('fight' / 'punch') on a module set with a fight object; returns every frame's 5 columns. */
  function frames(mods, stage, over, mkFight, advanceFight, punchFight, scene, nFrames) {
    let r = 12345; const realRandom = Math.random; Math.random = () => (r = (r * 1103515245 + 12345) % 2147483648) / 2147483648;
    try {
      const P = Object.fromEntries(Object.entries(mods).map(([n, m]) => [n, { ...Object.fromEntries(m.params.map((d) => [d.key, d.def])), ...(over[n] || {}) }]));
      const S = {}, N = 180, COLS = 5, fight = mkFight(), punches = [], accents = [], res = [];
      const mkSub = (inp, col) => (name, t, out, opts = {}) => { const m = mods[name]; if (!m) return null; const si = { ...inp, col, opts, sub: mkSub(inp, col), p: P[name], shared: (S[`${name}@shared`] ??= {}), state: (S[col ? `${name}#${col + 1}` : name] ??= {}) }; if (opts.probe && m.colour) return m.colour(t, si); m.render(t, si, out || new Float32Array(N * 3)); return null; };
      let idx = 0, id = 0, aid = 0;
      for (let f = 0; f < nFrames; f++) {
        const t = (f + 1) * DT;
        while (idx < SCRIPT.length && SCRIPT[idx].t <= t) { const { power } = SCRIPT[idx++], sc = scorePunch(cfg, power, 1); punches.push({ id: ++id, t, power, intensity: sc.intensity, strong: sc.strong, festive: sc.festive }); for (const a of punchFight(fight, power, sc) || []) accents.push({ id: ++aid, t, power: sc.intensity, ...a }); }
        advanceFight(fight);
        const inp = { n: N, dt: DT, t, elapsed: t, energy: 0, level: 0, shouts: [], punches, beat: { grid: song, t }, scene, cfg, pipe: new StripPipe(), accents, paramsOf: (n) => P[n], meter: fight, fight, cols: COLS };
        inp.sub = mkSub(inp, 0);
        const cols = [];
        for (let c = 0; c < COLS; c++) { const o = new Float32Array(N * 3); mods[stage].render(t, { ...inp, col: c, sub: mkSub(inp, c), shared: (S[`${stage}@shared`] ??= {}), p: P[stage], state: (S[c ? `${stage}#${c + 1}` : stage] ??= {}) }, o); cols.push(o); }
        res.push(cols);
      }
      return res;
    } finally { Math.random = realRandom; }
  }
  const oldFight = (fillManual) => () => new O.ActivityMeter(style, { ...O.METER_CONSTS, ...noHeat, fillManual, fillLevel: 0.5 });
  const newFight = (fillManual) => () => { const s = new FightState(); s.setStyle({ fullSec: style.fullSec, fullDrainSec: style.fullDrainSec, fullMinLit: style.fullMinLit }, O.METER_CONSTS, { rows: fxRowsOf({ x_heat_on: 0 }), maxExtra: 1, park: { fillOn: fillManual, fill: 0.5 } }); return s; };
  const cmp = (a, b) => { for (let f = 0; f < a.length; f++) for (let c = 0; c < a[f].length; c++) for (let i = 0; i < a[f][c].length; i++) if (a[f][c][i] !== b[f][c][i]) return `frame ${f} col ${c} led ${i / 3 | 0}: ${a[f][c][i]} vs ${b[f][c][i]}`; return null; };
  let litFrames = 0;
  for (const [stage, over, park, scene, label] of [['fight', {}, false, 'inferno', 'FIGHT tab (dance + punch), fill from the punches'], ['fight', {}, true, 'storm', 'FIGHT tab, fill parked, storm scene'], ['fight', { fight: { showPunch: 0 } }, false, 'inferno', 'FIGHT tab, the dance alone'], ['punch', {}, false, 'neon_dojo', 'whole-punch tab']]) {
    const A = frames(OLDM, stage, over, oldFight(park), (m) => m.advance(DT), (m, pw, sc) => m.punch(sc.intensity, sc.strong), scene, 30 * 20);
    const B = frames(NEW, stage, over, newFight(park), (m) => m.advance(DT), (m, pw, sc) => m.punch(pw, { intensity: sc.intensity, scene }), scene, 30 * 20);
    const d = cmp(A, B); litFrames = A.filter((fr) => fr[2].some((v) => v > 0.2)).length;
    check(!d && litFrames > 50, `all effects off: ${label} - B frames equal the old ones (${A.length} frames x 5 columns, ${litFrames} lit)${d ? `: ${d}` : ''}`);
  }
  // the harness can fail: with the FLASH effect on, the frames differ from the old ones (so "equal" above is not trivially true)
  const A = frames(OLDM, 'fight', {}, oldFight(false), (m) => m.advance(DT), (m, pw, sc) => m.punch(sc.intensity, sc.strong), 'inferno', 30 * 6);
  const B = frames(NEW, 'fight', {}, () => { const s = newFight(false)(); s.setStyle({ fullSec: 3 }, O.METER_CONSTS, { rows: fxRowsOf({ ...on('ko'), [k('ko', 'pFrom')]: 0 }), maxExtra: 1, park: {} }); return s; }, (m) => m.advance(DT), (m, pw, sc) => m.punch(pw, { intensity: sc.intensity, scene: 'inferno' }), 'inferno', 30 * 6);
  check(cmp(A, B) !== null, 'harness sensitivity: with one effect on, the B frames differ from the old ones');
}

// ---------------------------------------------------------------- the lab wiring (static): what the UI code relies on
{
  const src = readFileSync(join(lab, 'lab.js'), 'utf8');
  check(!/ActivityMeter|TIER_NAMES|PALETTE_NAMES|meterParkLevel|mixPalette/.test(src), 'lab.js no longer uses the theme meter (ActivityMeter, tiers, palette names, level parking)');
  const rs = readFileSync(join(lab, 'effects/rise.js'), 'utf8') + readFileSync(join(lab, 'effects/flash.js'), 'utf8') + readFileSync(join(lab, 'effects/fight.js'), 'utf8');
  check(!/mixPalette|beatFallback|inp\.meter/.test(rs), 'rise / flash / fight draw no palette shift');
  check(FIGHT.meta.axes.length === 2 && PUNCH.meta.axes.length === 2 && FIGHT.meta.axes.every((a) => a.rows.filter((r) => r.of === 'fight').length === 9) && FIGHT.meta.axes.every((a) => a.rows.filter((r) => r.of === 'fight').every((r) => FIGHT.params.some((d) => d.key === r.from) && FIGHT.params.some((d) => d.key === r.to) && FIGHT.params.some((d) => d.key === r.on))), 'timing tab: nine effect rows on each of the 2 axes (the power axis also lists the punch layers: test/punch_layers_check.mjs), every row names real params');
  check(PUNCH.meta.axes[0].rows.length === 12 && PUNCH.meta.axes[1].rows.length === 9, 'whole-punch timing: layers + effects on power, effects on fill');
}
console.log(bad ? `\n${bad} check(s) FAILED` : '\nall checks passed');
process.exit(bad ? 1 : 0);
