// SHOUT colour cycle slows down near the full bar (Yarden 9.12: "the colour changes during the shout: toward the end I'd like it slower, at least half a
// second per colour, but only toward the transition to the white blink, say 2 seconds or so"). Through the committed wasm (the renderer the strip gets) and
// against the wasm of 1c2bb39 (the commit before the change, read with `git show`): the bar fills 0 -> 0.9 in 3 s, then 0.9 -> 0.99 in exactly 3 s, then
// 0.99 -> 1 in 0.2 s and is held through the end sequence, 35 fps. In the timing runs the fill is a plain red-green-blue cycle (no white mix, no bolts, no sparks),
// so LED 3's brightest channel changes exactly once per colour, half way between two palette colours: that frame is a "colour change". Checked:
//   * 1c2bb39's wasm: colour changes in the 0.9 -> 0.99 window are ~0.2 s apart (the cycle ACCELERATES: ~0.19 s per colour at 99 %), so the measure sees what Yarden saw
//     (the new default needs the params cycSlowAt 0.9 / cycSlowSec 0.5, which that wasm does not know);
//   * new wasm, defaults: every change in the window is >= 0.45 s after the one before (0.5 s per colour), about 6 changes in the 3 s;
//   * the eased band: on a slower rise the gaps grow from ~0.3 s to 0.5 s and never shrink, and no frame's colour step is larger than 1c2bb39's largest (no phase or colour jump);
//   * new wasm, cycSlowAt 1 (off): every byte of every frame equals 1c2bb39's, the end sequence included;
//   * new wasm, defaults: frames while the bar is under 0.84 are byte-identical to 1c2bb39's (the band starts at 0.85), and so are all frames from the
//     bar's 0.99 on (the cycle is off there; the white at 0.995, the blinks, the fireball 0.37 s, the fireworks 1.25 s and end_sec 2.861 do not move);
//   * cycSlowSec 1 gives >= 0.95 s per colour, and Yarden's saved look (fixtures/yarden_lab_shout_6_12.json, which has neither key) gets the defaults.
//   node simulator/web/test/shout_cycle_slow.mjs
// A bug this still misses: the lab proto's mirror (shout_fx_parity.mjs compares it per phase, not frame for frame), the other cycle modes (the wave, mode 2, and the hard jumps,
// mode 3, only share the rate code), and WLED/gamma on the wire (the cycle is slow, so gamma cannot hide it).
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as lab from '../lab/effects/shout.js';

const here = fileURLToPath(new URL('.', import.meta.url));
const root = here + '../../../';
const BASE = '1c2bb39';
let bad = 0;
const check = (ok, msg) => { if (!ok) { bad++; console.log(`FAIL  ${msg}`); } else console.log(`ok    ${msg}`); };
const info = (msg) => console.log(`info  ${msg}`);

// the two renderers: the working tree's wasm and the base commit's (a second copy of the glue module: a query string makes it a separate instance)
const tmp = mkdtempSync(tmpdir() + '/shout-cycle-');
let oldW;
try {
  for (const f of ['shadow_warrior_led_wasm.js', 'shadow_warrior_led_wasm_bg.wasm']) writeFileSync(`${tmp}/${f}`, execFileSync('git', ['show', `${BASE}:simulator/web/js/led-wasm/${f}`], { cwd: root, maxBuffer: 1 << 26 }));
} catch (e) { console.log(`SKIP: cannot read ${BASE} from git (${e.message.split('\n')[0]})`); process.exit(0); }
oldW = await import(pathToFileURL(`${tmp}/shadow_warrior_led_wasm.js`).href);
oldW.initSync({ module: readFileSync(`${tmp}/shadow_warrior_led_wasm_bg.wasm`) });
const newW = await import('../js/led-wasm/shadow_warrior_led_wasm.js');
newW.initSync({ module: readFileSync(here + '../js/led-wasm/shadow_warrior_led_wasm_bg.wasm') });

const N = 180, FPS = 35, DT = 1 / FPS;
const defs = Object.fromEntries(newW.shout_fx_defaults().map((kv) => { const i = kv.indexOf('='); const v = kv.slice(i + 1); return [kv.slice(0, i), v.startsWith('#') ? v : Number(v)]; }));
check('cycSlowAt' in defs && 'cycSlowSec' in defs, `the renderer has the params: cycSlowAt ${defs.cycSlowAt}, cycSlowSec ${defs.cycSlowSec}`);
check(defs.cycSlowAt === 0.9 && defs.cycSlowSec === 0.5, 'defaults: cycSlowAt 0.9 (1 = off), cycSlowSec 0.5 s per colour');
check(!oldW.shout_fx_defaults().some((kv) => kv.startsWith('cycSlowAt=')), `${BASE}'s wasm does not have them (the baseline is the old behaviour)`);
// The timing runs use a plain palette (red, green, blue), no white mix, no bolts and no sparks: LED 3's brightest channel is then the blend's dominant colour, and it
// changes exactly half way between two palette colours (smoothstep 0.5), once per colour, with no noise.
const ISO = { boltOn: 0, sparkOn: 0, whiten: 0, cycC1: '#ff0000', cycC2: '#00ff00', cycC3: '#0000ff' };
const dominant = (px) => px.indexOf(Math.max(...px));

// bar level over time: 0 -> 0.9 in 3 s, 0.9 -> 0.99 in 3 s, 0.99 -> 1 in 0.2 s, then held
const T1 = 3, T2 = 6, T3 = 6.2;
const levelAt = (t) => (t < T1 ? 0.9 * t / T1 : t < T2 ? 0.9 + 0.09 * (t - T1) / (T2 - T1) : t < T3 ? 0.99 + 0.01 * (t - T2) / (T3 - T2) : 1);

/** One run: frames (Uint8Array per frame, 2 columns), the fill estimate (lit LEDs / N of column 0), the classified colour, and the colour class's changes. */
function run(W, set = {}) {
  const r = new W.LedRenderer(2, N, 'shout', 'classic');
  for (const [k, v] of Object.entries(set)) assert.ok(r.shout_fx_set(k, String(v)), `refused ${k}=${v}`);
  const endSec = W.shout_end_sec([], [], true), out = [];
  for (let k = 1, t = DT; t < T3 + endSec + 0.6; k++, t = k * DT) {
    r.energy(levelAt(t) * 1000, 1000);
    const f = r.render(DT), c0 = f.slice(0, N * 3);
    let lit = 0; for (let i = 0; i < N; i++) if (Math.max(c0[i * 3], c0[i * 3 + 1], c0[i * 3 + 2]) > 8) lit++;
    const endAge = r.shout_end_age(0);
    const px3 = [c0[9] / 255, c0[10] / 255, c0[11] / 255]; // LED 3: deep inside the fill (the head is far above)
    out.push({ t, f, level: lit / N, cls: dominant(px3), px3, endAge });
  }
  r.free();
  return out;
}
// a change = the dominant colour of LED 3 changes (half way between two palette colours)
const changesIn = (fr, lo, hi) => {
  const ts = [];
  for (let i = 1; i < fr.length; i++) if (fr[i].cls !== fr[i - 1].cls && fr[i].level >= lo && fr[i].level < hi) ts.push(fr[i].t);
  return ts;
};
const gaps = (ts) => ts.slice(1).map((t, i) => t - ts[i]);
const same = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);

const baseIso = run(oldW, ISO), base = run(oldW);
const baseCh = changesIn(baseIso, 0.9, 0.99), baseGaps = gaps(baseCh);
info(`${BASE}: ${baseCh.length} colour changes while the bar goes 0.9 -> 0.99, gaps (s): ${baseGaps.map((g) => g.toFixed(2)).join(' ')}`);
check(baseCh.length >= 10 && Math.min(...baseGaps) < 0.3, `${BASE}: the cycle is fast there (${baseCh.length} changes in 3 s, closest ${Math.min(...baseGaps).toFixed(2)} s apart): the measure sees the complaint`);

const cur = run(newW), curIso = run(newW, ISO);
const ch = changesIn(curIso, 0.9, 0.99), g = gaps(ch);
info(`new defaults: ${ch.length} changes in the window, gaps (s): ${g.map((x) => x.toFixed(2)).join(' ')}`);
check(ch.length >= 4 && Math.min(...g) >= 0.45, `new defaults: colour changes in 0.9 -> 0.99 are >= 0.45 s apart (closest ${Math.min(...g).toFixed(2)} s, ${ch.length} changes)`);
// the ease: a slower rise (0 -> 0.8 in 2 s, 0.8 -> 0.95 in 6 s) puts 1 s of the bar in the band 0.85-0.9, so the gaps there can be seen growing from today's ~0.25 s to 0.5 s
{
  const sched = (t) => (t < 2 ? 0.4 * t : 0.8 + 0.15 * Math.min(1, (t - 2) / 6));
  const slowRise = (W) => { const r = new W.LedRenderer(1, N, 'shout', 'classic'); for (const [k, v] of Object.entries(ISO)) r.shout_fx_set(k, String(v)); const out = []; for (let k = 1; k * DT < 8.5; k++) { r.energy(sched(k * DT) * 1000, 1000); const f = r.render(DT); out.push({ t: k * DT, level: sched(k * DT), cls: dominant([f[9] / 255, f[10] / 255, f[11] / 255]) }); } return out; };
  const g2 = gaps(changesIn(slowRise(newW), 0.8, 0.95));
  info(`slow rise, bar 0.8 -> 0.95, gaps (s): ${g2.map((x) => x.toFixed(2)).join(' ')}`);
  check(g2.length >= 5 && g2.every((x, i) => i === 0 || x >= g2[i - 1] - DT - 1e-6) && g2.at(-1) >= 0.47 && g2[0] < 0.35, `the ease: the gaps grow from ${g2[0]?.toFixed(2)} s to ${g2.at(-1)?.toFixed(2)} s and never shrink (no jump in rate)`);
}
const stepOf = (fr) => { let m = 0; for (let i = 1; i < fr.length; i++) if (fr[i].level >= 0.6 && fr[i].level < 0.99) m = Math.max(m, ...fr[i].px3.map((v, j) => Math.abs(v - fr[i - 1].px3[j]))); return m; };
check(stepOf(curIso) <= stepOf(baseIso) + 1e-6, `no colour jump: the largest frame-to-frame step of LED 3's colour is ${stepOf(curIso).toFixed(3)} (${BASE}: ${stepOf(baseIso).toFixed(3)})`);

const off = run(newW, { cycSlowAt: 1 });
check(off.length === base.length && off.every((x, i) => same(x.f, base[i].f)), `cycSlowAt 1: every byte of ${off.length} frames equals ${BASE}'s, the end sequence included`);
const firstBand = cur.findIndex((x) => x.level >= 0.84);
check(firstBand > 20 && cur.slice(0, firstBand).every((x, i) => same(x.f, base[i].f)), `defaults: the ${firstBand} frames while the bar is under 0.84 equal ${BASE}'s byte for byte`);
const lastCyc = cur.findLastIndex((x) => x.t < T2 + 0.15); // the bar is at 0.9925 there, past cycEnd 0.99 (the renderer's fill follows the energy within a frame or two)
check(cur.slice(lastCyc + 1).every((x, i) => same(x.f, base[lastCyc + 1 + i].f)) && cur.length - lastCyc > 60, `defaults: the ${cur.length - lastCyc - 1} frames from the bar's 0.99 on (white, blinks, fireball, fireworks) equal ${BASE}'s byte for byte`);
const endAges = cur.filter((x) => x.endAge >= 0);
check(Math.abs(endAges.at(-1).endAge - newW.shout_end_sec([], [], true)) < 2 * DT && Math.abs(newW.shout_end_sec([], [], true) - 2.861) < 0.01, `end_sec ${newW.shout_end_sec([], [], true).toFixed(3)} (2.861), the end sequence's last frame at ${endAges.at(-1).endAge.toFixed(3)} s`);

const slow = gaps(changesIn(run(newW, { ...ISO, cycSlowSec: 1 }), 0.9, 0.99));
check(slow.length >= 2 && Math.min(...slow) >= 0.95, `cycSlowSec 1: >= 0.95 s per colour (${slow.map((x) => x.toFixed(2)).join(' ')})`);

const fx = JSON.parse(readFileSync(here + 'fixtures/yarden_lab_shout_6_12.json', 'utf8')).params;
check(!('cycSlowAt' in fx) && !('cycSlowSec' in fx), "Yarden's saved look has neither key");
const fxSet = Object.fromEntries(Object.entries(fx).filter(([k]) => k in defs));
const fxCh = gaps(changesIn(run(newW, { ...fxSet, ...ISO }), 0.9, 0.99));
check(fxCh.length >= 2 && Math.min(...fxCh) >= 0.45, `his saved look with the defaults for the new keys: >= 0.45 s per colour (${fxCh.map((x) => x.toFixed(2)).join(' ')})`);

// the lab proto's mirror (lab/effects/shout.js cycRate): the same schedule and params through lab.render, the same colour-change times as the wasm
{
  const P = { ...Object.fromEntries(lab.params.map((d) => [d.key, d.def])), ...ISO };
  const st = {}, shared = {}, out = new Float32Array(N * 3), fr = [];
  for (let k = 1; k * DT < T3 + 0.1; k++) {
    const t = k * DT, x = levelAt(t); out.fill(0);
    lab.render(t, { n: N, dt: DT, t, p: P, state: st, energy: x, scene: 'classic', col: 0, shared, level: 0, mult: 1, cfg: { shout_strong_max_mult: 2 } }, out);
    fr.push({ t, level: x, cls: dominant([out[9], out[10], out[11]]) });
  }
  const lg = gaps(changesIn(fr, 0.9, 0.99));
  info(`lab proto: gaps in the window (s): ${lg.map((x) => x.toFixed(2)).join(' ')}`);
  check(lg.length >= 4 && Math.min(...lg) >= 0.45 && lg.length === g.length && lg.every((x, i) => Math.abs(x - g[i]) <= 2 * DT), `the lab proto changes colour as the renderer does in the window: ${lg.length} changes, all >= 0.45 s apart, within 2 frames of the wasm's`);
  check(lab.cycRate({ ...P, cycSlowAt: 1 }, 0.95, 1.5) === 1.5 && lab.cycRate(P, 0.80, 1.2) === 1.2 && Math.abs(lab.cycRate(P, 0.95, 1.7) - 1 / 1.5) < 1e-9, 'lab cycRate: off and below the band it is the old rate, past cycSlowAt one colour per cycSlowSec');
}
console.log(bad ? `${bad} PROBLEMS` : 'NO PROBLEMS');
process.exit(bad ? 1 : 0);
