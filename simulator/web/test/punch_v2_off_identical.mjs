// Punch v2 (docs/LEDS.md "Punch v2") with its switch OFF (`led.punch_fx.v2` 0, the default) is byte-identical on the wire to the build before it
// (git BASE, the committed led-wasm of that commit), over the cases the open-choices check of 3ad2913 used (open_choices_edges.mjs `run`: one
// column, the punch scripts, ring / guard / snap keys and mid-fight flips, 1..180-LED strips, the 10-punch burst) and more: five columns on every
// preset and the classic look, festive / strong / timed punches, accents, explosions, the activity meter filled by hard punching, SHOUT frames.
//   node simulator/web/test/punch_v2_off_identical.mjs [BASE commit]
// With v2 off the new keys (every `v2_*` knob, set_beat_ms, render_base) must change nothing either: they are set on the new build only (the old one
// does not know them) and the bytes still equal the old build's.
// A bug this still misses: the brain's own frame path (wled_manager render with the beat layer: led_golden / stage_port tests in `just check` cover it)
// and anything the old build did that depends on a clock or a random seed this harness does not set.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url)), root = join(here, '../../..');
const BASE = process.argv[2] || 'a6e75de';
const load = async (dir) => { const m = await import(join(dir, 'shadow_warrior_led_wasm.js')); m.initSync({ module: readFileSync(join(dir, 'shadow_warrior_led_wasm_bg.wasm')) }); return m; };
const tmp = mkdtempSync(join(process.env.PUNCH_V2_SCRATCH || tmpdir(), 'v2off-'));
let OLD;
try {
  for (const f of ['shadow_warrior_led_wasm.js', 'shadow_warrior_led_wasm_bg.wasm']) writeFileSync(join(tmp, f), execFileSync('git', ['show', `${BASE}:simulator/web/js/led-wasm/${f}`], { cwd: root, maxBuffer: 1 << 26 }));
  writeFileSync(join(tmp, 'package.json'), '{"type":"module"}');
  OLD = await load(tmp);
} catch (e) { console.log(`FAIL  could not load the led-wasm of ${BASE} from git: ${e.message}`); process.exit(1); }
const NEW = await load(join(here, '../js/led-wasm'));
let fails = 0, cases = 0, frames = 0;
const check = (c, m) => { console.log(`${c ? 'ok  ' : 'FAIL'} ${m}`); if (!c) fails++; };

// a scenario = what to do to a renderer of either build; `v2off` is applied to the new build only (inert knobs that must change nothing)
const V2_INERT = [['v2', 0], ['v2_hold', 80], ['v2_fade', 40], ['v2_low', 0.9], ['v2_high', 0.05], ['v2_thick', 10], ['v2_kick_size', 2], ['v2_full_dim', 0.8], ['v2_combo_n', 2], ['v2_wave_level', 1], ['v2_desc_seg', 1], ['v2_desc_table', 1]];
function drive(w, sc, isNew, inert) {
  const r = new w.LedRenderer(sc.cols ?? 1, sc.leds ?? 180, sc.mode ?? 'fight', sc.preset ?? 'inferno');
  const fps = sc.fps ?? 30, dt = 1 / fps;
  r.set_fx_levels(...(sc.levels ?? [1, 1, 1, 1, 0])); r.set_fight_fx(3, false, 130); r.set_echo_style(...(sc.echo ?? [1, 120]));
  if (isNew) r.set_punch_param('v2', 0); // Punch v2 is the default since 8.12: this test is about the switch OFF (a scenario's params may set it on)
  if (isNew) r.shout_fx_set('cycSlowAt', '1'); // 1b26450 (9.12): the SHOUT colour cycle eases down near a full bar; BASE has the old cycle, so compare with that ease off
  if (sc.snap !== false) r.set_punch_param('rise_snap', 1);
  if (sc.table) for (const [k, v] of sc.table) r.set_fight_table(k, v);
  for (const [k, v] of sc.params ?? []) if (!r.set_punch_param(k, v)) throw new Error(`rejected ${k}`);
  if (isNew && inert) for (const [k, v] of V2_INERT) if (!r.set_punch_param(k, v)) throw new Error(`new build rejected ${k}`);
  const out = [];
  for (let f = 0; f < sc.frames; f++) {
    for (const [ff, k, v] of sc.flips ?? []) if (ff === f) r.set_punch_param(k, v);
    for (const p of (sc.punches ?? []).filter((p) => p.f === f)) {
      if (isNew && inert) r.set_beat_ms(10);
      if (p.festive) r.punch_festive(p.power, p.festive, !!p.timed, 1); else r.punch_scored(p.power, !!p.strong, !!p.timed, 1);
      if (p.accent) r.accent(p.accent, p.power, 1);
      if (p.burst) r.burst(p.burst);
    }
    if (sc.energy) r.energy(sc.energy(f), 1);
    if (sc.shout) r.shout(sc.shout(f));
    const bytes = isNew && inert && f % 2 ? r.render_base(dt) : r.render(dt);   // new build: render_base is render while v2 is off
    out.push(Array.from(bytes));
  }
  r.free();
  return out;
}
const same = (a, b) => a.length === b.length && a.every((f, k) => f.length === b[k].length && f.every((v, i) => v === b[k][i]));
function compare(name, sc) {
  const old = drive(OLD, sc, false, false);
  for (const inert of [false, true]) {
    const nw = drive(NEW, sc, true, inert);
    const ok = same(old, nw); cases++; frames += old.length;
    if (!ok) { const k = old.findIndex((f, i) => !same([f], [nw[i]])); const i = old[k].findIndex((v, j) => v !== nw[k][j]); console.log(`     first difference: frame ${k}, byte ${i}: old ${old[k][i]} new ${nw[k][i]}`); }
    check(ok, `${name}${inert ? ' (+ every v2 knob set, v2 0, set_beat_ms, render_base)' : ''}: ${old.length} frames identical`);
  }
}
const P = (f, power, strong = power >= 75, extra = {}) => ({ f, power, strong, ...extra });

// ---- the cases of open_choices_edges.mjs / rise_shape_parity.mjs (one 180-LED column)
const L = { frames: 120 };
compare('one strong punch', { ...L, punches: [P(2, 80)] });
for (const [k, v] of [['rise_shape', 1], ['rise_shape', 2], ['flash_guard', 1]]) compare(`${k} ${v}`, { ...L, params: [[k, v]], punches: [P(2, 80)] });
compare('rise_snap off (the station)', { ...L, snap: false, punches: [P(2, 55)] });
compare('mid-fight ring flip', { frames: 140, punches: [P(2, 80), P(70, 55)], flips: [[30, 'rise_shape', 1], [50, 'rise_shape', 0]] });
compare('mid-fight guard flip', { frames: 140, punches: [P(2, 80), P(70, 55)], flips: [[30, 'flash_guard', 1], [50, 'flash_guard', 0]] });
for (const leds of [1, 2, 3, 8, 180]) for (const shape of [1, 2]) compare(`ring shape ${shape} on ${leds} LEDs, max thickness`, { leds, frames: 90, params: [['rise_shape', shape], ['ring_thick', 16], ['ring_trail', 60], ['ring_thick_by_power', 2]], punches: [P(2, 95), P(5, 100)] });
compare('overlapping punches with the ring, echo zone 30 %', { frames: 60, echo: [0.3, 0], snap: false, params: [['rise_shape', 1]], punches: [P(2, 95), P(9, 60)] });
compare('10-punch burst in 1 s at 240 fps, guard off', { fps: 240, frames: 720, punches: Array.from({ length: 10 }, (_, i) => P(24 + i * 24, i % 3 === 0 ? 95 : 70, i % 3 === 0)) });
compare('10-punch burst in 1 s at 240 fps, guard on, 1 per second', { fps: 240, frames: 720, params: [['flash_guard', 1], ['flash_guard_per_sec', 1]], punches: Array.from({ length: 10 }, (_, i) => P(24 + i * 24, i % 3 === 0 ? 95 : 70, i % 3 === 0)) });
compare('huge / negative ring and guard values', { frames: 60, params: [['rise_shape', 2], ['ring_thick', 1e30], ['ring_trail', 1e30], ['ring_level', 1e30], ['ring_thick_by_power', -1e30], ['flash_guard_amp', -3], ['flash_guard_per_sec', 1e30]], punches: [P(2, 100)] });

// ---- the game: five columns, every preset and the classic look, punches of every class, timing, accents, explosions
const MIX = [P(2, 20), P(14, 45, false, { festive: 0.14 }), P(25, 60, false, { festive: 0.57 }), P(37, 72, false, { festive: 0.91 }), P(49, 85, true, { accent: 'strong' }), P(55, 95, true, { timed: true }), P(70, 30), P(71, 100, true), P(72, 90, true, { burst: 1 }), P(100, 55, false, { festive: 0.43, timed: true })];
for (const preset of ['inferno', 'neon_dojo', 'storm', 'retro_arcade', 'ice_ghost', 'classic']) compare(`5 columns, ${preset}`, { cols: 5, preset, frames: 160, punches: MIX });
compare('5 columns, rise look 1 + strong colour (the older look)', { cols: 5, frames: 120, params: [['rise_look', 1], ['rise_strong', 1]], punches: MIX });
compare('5 columns, every open choice on', { cols: 5, frames: 120, params: [['rise_shape', 2], ['flash_guard', 1], ['ring_tint', 1]], punches: MIX });
compare('flash level 0 / 2 (Controls strength)', { cols: 2, frames: 80, levels: [0, 1, 1, 1, 0], punches: MIX });
compare('flash level 2, ambient 1', { cols: 2, frames: 80, levels: [2, 2, 2, 2, 1], punches: MIX });
compare('effects table: heat ring on, hail on', { cols: 3, frames: 120, table: [['x_heat_on', 1], ['x_hail_on', 1]], punches: MIX });
// the activity meter filled by hard punching (the dance follower: background up to 1), then drained
compare('hard combo, 10 s, the meter fills', { cols: 5, frames: 400, punches: Array.from({ length: 28 }, (_, i) => P(2 + i * 10, 88, true)) });
// SHOUT and its bar. 140 frames at 30 fps stop before the end sequence's fireball (full bar at frame 120 + 0.74 s of blackouts): the fireball lasts one blink
// beat since 8.12 (fireSec 0.37), which is not what BASE drew; everything up to it (bar fill, voice, blackouts) still has to be byte-identical.
compare('SHOUT with energy and voice', { cols: 5, mode: 'shout', frames: 140, energy: (f) => Math.min(1, f / 120), shout: (f) => (f % 30 === 0 ? 0.9 : 0) });
// the comparison can fail: with the switch ON the new build's frames differ from the old build's (flash, ring, kick all change bytes)
{
  const sc = { frames: 120, punches: [P(2, 80)] };
  const old = drive(OLD, sc, false, false), on = drive(NEW, { ...sc, params: [['v2', 1]] }, true, false);
  const differing = old.filter((f, k) => !same([f], [on[k]])).length;
  check(differing > 5, `v2 ON differs from the old build in ${differing} of ${old.length} frames (the identical rows above are not vacuous)`);
}
console.log(`${cases} comparisons, ${frames} frames`);
rmSync(tmp, { recursive: true, force: true });
console.log(fails ? `${fails} FAILED` : 'all ok');
process.exit(fails ? 1 : 0);
