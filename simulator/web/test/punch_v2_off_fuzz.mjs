// Independent check of "Punch v2 off = byte-identical" (docs/LEDS.md "Punch v2"): seeded random fights (every preset + classic, 1..5 columns, 1..180 LEDs,
// 30/60/240 fps, weak / medium / strong / festive / timed punches, accents, bursts, filled and empty activity meter, the older punch_fx keys) plus SHOUT,
// STANDBY, COOLDOWN and the preset moments, rendered by the BASE build and by the current wasm, byte for byte.
//   node simulator/web/test/punch_v2_off_fuzz.mjs [BASE_WASM_DIR] [N scenarios, default 300] [seed]
// BASE_WASM_DIR holds a build of the led crate from the commit before the port (a6e75de): `git worktree add <dir> a6e75de`, `just wasm`-style build there, or
// the default: the led-wasm of a6e75de taken from git (its bytes equal a fresh build of that source, checked 7.12).
// The new build runs each scenario three ways: v2 never mentioned; every v2 knob set with v2 0 and set_beat_ms called; v2 1 then back to 0 mid-fight is
// NOT compared (a switch flipped back keeps no history by design) — only the first two must equal the old bytes.
// A bug this still misses: the brain's wled_manager frame path (beat layer, gain) and the bridge gamma/dither; seeds are fixed so a rare input outside
// the generator's ranges is not covered.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url)), root = join(here, '../../..');
const argDir = process.argv[2] && existsSync(process.argv[2]) ? process.argv[2] : null;
const N = Number(process.argv[3] || 300), SEED = Number(process.argv[4] || 7);
const load = async (dir) => { const m = await import(join(dir, 'shadow_warrior_led_wasm.js')); m.initSync({ module: readFileSync(join(dir, 'shadow_warrior_led_wasm_bg.wasm')) }); return m; };
let tmp = null, OLD;
if (argDir) OLD = await load(argDir);
else {
  tmp = mkdtempSync(join(process.env.PUNCH_V2_SCRATCH || tmpdir(), 'v2fuzz-'));
  for (const f of ['shadow_warrior_led_wasm.js', 'shadow_warrior_led_wasm_bg.wasm']) writeFileSync(join(tmp, f), execFileSync('git', ['show', `a6e75de:simulator/web/js/led-wasm/${f}`], { cwd: root, maxBuffer: 1 << 26 }));
  writeFileSync(join(tmp, 'package.json'), '{"type":"module"}');
  OLD = await load(tmp);
}
const NEW = await load(join(here, '../js/led-wasm'));

let s = SEED >>> 0;
const rnd = () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296; };
const pick = (a) => a[Math.floor(rnd() * a.length)];
const PRESETS = NEW.preset_names().concat(['classic']);
const V2_INERT = [['v2', process.env.PUNCH_V2_MUTATE ? 1 : 0], ['v2_hold', 80], ['v2_fade', 40], ['v2_low', 0.9], ['v2_high', 0.05], ['v2_thick', 10], ['v2_kick_size', 2], ['v2_full_dim', 0.8], ['v2_combo_n', 2], ['v2_wave_level', 1], ['v2_desc_seg', 1], ['v2_desc_table', 1], ['v2_beat_win', 500]];
const OLD_KEYS = [['rise_shape', [0, 1, 2]], ['flash_guard', [0, 1]], ['ring_thick', [2, 8, 16]], ['ring_trail', [0, 20, 60]], ['rise_look', [0, 1]], ['rise_strong', [0, 1]], ['ring_tint', [0, 1]], ['rise_snap', [0, 1]]];

function scenario() {
  const fps = pick([30, 60, 240]), secs = 1 + rnd() * 5, frames = Math.round(fps * secs);
  const sc = { cols: 1 + Math.floor(rnd() * 5), leds: pick([1, 2, 7, 30, 90, 180, 180]), preset: pick(PRESETS), fps, frames, params: [], punches: [], levels: [pick([0, 1, 2]), pick([0, 1, 2]), pick([0, 1, 2]), pick([0, 1, 2]), pick([0, 1])], hard: rnd() < 0.4 };
  for (const [k, vs] of OLD_KEYS) if (rnd() < 0.3) sc.params.push([k, pick(vs)]);
  const n = Math.floor(rnd() * (sc.hard ? 3 * secs * 4 : 8));
  for (let i = 0; i < n; i++) {
    const power = pick([5, 20, 35, 45, 60, 74, 76, 90, 100, rnd() * 100]);
    sc.punches.push({ f: Math.floor(rnd() * frames), power, strong: power >= 75, timed: rnd() < 0.2, festive: power < 75 && power >= 40 && rnd() < 0.7 ? (power - 40) / 35 : 0, accent: power >= 75 && rnd() < 0.4 ? 'strong' : null, burst: rnd() < 0.05 ? 1 : 0 });
  }
  return sc;
}
function drive(w, sc, isNew, inert) {
  const r = new w.LedRenderer(sc.cols, sc.leds, 'fight', sc.preset), dt = 1 / sc.fps, out = [];
  r.set_fx_levels(...sc.levels); r.set_fight_fx(3, false, 130); r.set_echo_style(1, 120);
  if (isNew) r.set_punch_param('v2', 0); // Punch v2 is the default since 8.12: this test is about the switch OFF
  for (const [k, v] of sc.params) r.set_punch_param(k, v);
  if (isNew && inert) for (const [k, v] of V2_INERT) if (!r.set_punch_param(k, v)) throw new Error(`rejected ${k}`);
  for (let f = 0; f < sc.frames; f++) {
    for (const p of sc.punches) if (p.f === f) {
      if (isNew && inert) r.set_beat_ms(10);
      if (p.festive > 0) r.punch_festive(p.power, p.festive, p.timed, 1); else r.punch_scored(p.power, p.strong, p.timed, 1);
      if (p.accent) r.accent(p.accent, p.power, 1);
      if (p.burst) r.burst(1);
    }
    out.push(Buffer.from(isNew && inert && f % 2 ? r.render_base(dt) : r.render(dt)));
  }
  const tail = { level: r.meter_background(), flash: r.flash_active() };
  r.free();
  return { out, tail };
}
const eq = (a, b) => a.out.length === b.out.length && a.out.every((f, i) => f.equals(b.out[i])) && a.tail.level === b.tail.level && a.tail.flash === b.tail.flash;
let fails = 0, frames = 0, cases = 0, meterSeen = 0, hardKinds = new Set();
for (let i = 0; i < N; i++) {
  const sc = scenario(), o = drive(OLD, sc, false, false);
  for (const inert of [false, true]) {
    const n = drive(NEW, sc, true, inert); cases++; frames += o.out.length;
    if (!eq(o, n)) { fails++; const k = o.out.findIndex((f, j) => !f.equals(n.out[j])); console.log(`FAIL scenario ${i} (inert ${inert}) ${JSON.stringify({ ...sc, punches: sc.punches.length })} first diff frame ${k}`); }
  }
  if (o.tail.level > 0.5) meterSeen++;
  for (const p of sc.punches) hardKinds.add(p.strong ? 'strong' : p.festive > 0 ? 'festive' : 'weak');
}
console.log(`${fails ? 'FAIL' : 'ok  '} fights: ${N} random scenarios x2 builds-modes = ${cases} comparisons, ${frames} frames; ${meterSeen} scenarios ended with the activity meter background > 0.5; punch kinds seen ${[...hardKinds].join('/')}`);

// SHOUT (energy + voice), STANDBY, COOLDOWN and preset moments
let other = 0, otherFrames = 0;
const cmp = (name, a, b) => { other++; otherFrames += a.length; const ok = a.length === b.length && a.every((f, i) => f.equals(b[i])); if (!ok) { fails++; console.log(`FAIL ${name}`); } };
for (const preset of PRESETS) for (const [cols, leds] of [[1, 1], [5, 180], [3, 17]]) {
  const mk = (w) => { const r = new w.LedRenderer(cols, leds, 'shout', preset), o = []; if (w === NEW) r.shout_fx_set('cycSlowAt', '1'); // 1b26450 (9.12) eases the SHOUT colour cycle down near a full bar; BASE has the old cycle, so compare with that ease off
    for (let f = 0; f < 240; f++) { r.energy(Math.min(1, f / 200), 1); r.shout(f % 40 === 0 ? 0.9 : f % 40 < 8 ? 0.4 : 0); if (f === 100) r.punch_scored(90, true, false, 1); o.push(Buffer.from(r.render(1 / 60))); } r.free(); return o; };
  cmp(`shout ${preset} ${cols}x${leds}`, mk(OLD), mk(NEW));
  if (preset !== 'classic') for (const m of ['idle', 'open', 'victory']) {
    const mm = (w) => { const r = new w.MomentRenderer(cols, leds, preset, m), o = []; for (let f = 0; f < 200; f++) o.push(Buffer.from(r.render(1 / 60))); r.free(); return o; };
    cmp(`moment ${preset}/${m} ${cols}x${leds}`, mm(OLD), mm(NEW));
  }
  const cd = (w) => { const r = new w.CooldownRenderer(cols, leds, preset), o = []; for (let f = 0; f <= 120; f++) { r.set_light(f % 2 ? 1 : 0); o.push(Buffer.from(r.render(f / 120, f / 30))); } r.free(); return o; };
  cmp(`cooldown ${preset} ${cols}x${leds}`, cd(OLD), cd(NEW));
}
for (const [cols, leds] of [[1, 1], [5, 180], [2, 33]]) {
  const sb = (w) => { const r = new w.StandbyRenderer(cols, leds), o = []; for (let f = 0; f < 600; f++) { if (f === 300) r.set_style(0.5, 3, 0.2, 0.9); o.push(Buffer.from(r.render(f / 30))); } r.set_snap(1, 2.2, 255); o.push(Buffer.from(r.render(5))); r.free(); return o; };
  cmp(`standby ${cols}x${leds}`, sb(OLD), sb(NEW));
}
console.log(`${fails ? 'FAIL' : 'ok  '} shout / moments / cooldown / standby: ${other} comparisons, ${otherFrames} frames`);
if (tmp) rmSync(tmp, { recursive: true, force: true });
console.log(fails ? `${fails} FAILED` : 'all ok');
process.exit(fails ? 1 : 0);
