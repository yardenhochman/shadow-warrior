// The open choices for 7.12 (docs/LEDS.md "Open choices for 7.12") in the simulator's tunables: their defaults are the renderer's
// (so the page pushes Yarden's look until he flips one), they export as ONE brain key `led.punch_fx: {...}` holding only the changed
// ones (Export YAML, and "Save my picks" through picks_core.brainEntries -> simulator/live/picks.py edit_yaml into config.yaml), and the
// SHOUT top-segment cost offers both values to compare.
//   node simulator/web/test/open_choices.mjs
// A bug this still misses: a live flip on the running engine (rise_shape_ui_e2e.mjs drives the page).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { TUNABLES, defaults, exportYaml, formatValue } from '../js/config.js';
import { brainEntries } from '../js/picks_core.js';

const here = path.dirname(fileURLToPath(import.meta.url)), root = path.resolve(here, '../../..');
const dir = path.resolve(here, '../js/led-wasm');
const w = await import(path.join(dir, 'shadow_warrior_led_wasm.js'));
w.initSync({ module: fs.readFileSync(path.join(dir, 'shadow_warrior_led_wasm_bg.wasm')) });
let n = 0;
const ok = (c, m) => { assert.ok(c, m); n++; console.log(`ok  ${m}`); };

const pfx = TUNABLES.filter((t) => t.punchFx);
ok(JSON.stringify(pfx.map((t) => [t.punchFx, t.def])) === JSON.stringify([['rise_shape', 0], ['flash_guard', 0], ['flash_guard_amp', 0.6], ['flash_guard_per_sec', 3], ['v2', 1]]), 'the led.punch_fx tunables and their defaults (off, guard values 0.6 / 3, Punch v2 ON since 8.12)');
ok(pfx.every((t) => t.key === `punch_fx_${t.punchFx}` && t.section === 'led'), 'each is led section, key punch_fx_<brain key> (main.js onTunable routes punch_fx_* to BrainLeds.updateFightLook)');

// the defaults are the renderer's: setting them (the guard values with the guard on) renders the same bytes as not setting them
{
  const N = 180, DT = 1 / 30;
  const run = (keys) => {
    const r = new w.LedRenderer(1, N, 'fight', 'inferno'); r.set_fx_levels(1, 1, 1, 1, 0); r.set_fight_fx(3, false, 130); r.set_echo_style(1, 0);
    for (const [k, v] of keys) assert.ok(r.set_punch_param(k, v), `renderer knows ${k}`);
    const out = []; for (let k = 0; k < 90; k++) { if (k % 7 === 1) r.punch_scored(k % 14 === 1 ? 95 : 60, false, k % 14 === 1, 1); out.push(Array.from(r.render(DT))); } r.free(); return out;
  };
  const same = (a, b) => a.every((f, k) => f.every((v, i) => v === b[k][i]));
  ok(same(run([]), run(pfx.map((t) => [t.punchFx, t.def]))), 'every punch_fx tunable at its default renders the renderer\'s default bytes');
  const guardOnly = run([['flash_guard', 1]]), guardDefs = run([['flash_guard', 1], ...pfx.filter((t) => t.punchFx.startsWith('flash_guard_')).map((t) => [t.punchFx, t.def])]);
  ok(same(guardOnly, guardDefs), 'guard on: the page\'s guard defaults (0.6, 3) are the renderer\'s');
  ok(!same(guardOnly, run([])), 'guard on changes the frames (the checks above are not vacuous)');
}

// export: nothing at the defaults; one punch_fx map of the changed keys
const d = defaults();
ok(!exportYaml(d).includes('punch_fx'), 'Export YAML at the defaults: no punch_fx line');
const picked = { ...d, punch_fx_rise_shape: 2, punch_fx_flash_guard: 1 };
const y = exportYaml(picked);
ok(/\nled:\n {2}punch_fx: \{rise_shape: 2, flash_guard: 1\}/.test(y), `Export YAML: led.punch_fx with the changed keys only (${y.split('\n').find((l) => l.includes('punch_fx'))})`);
const fmt = formatValue;
const e0 = brainEntries(d, TUNABLES, fmt), e1 = brainEntries(picked, TUNABLES, fmt);
ok(!e0.some((e) => e.key.startsWith('punch_fx_')) && !e1.some((e) => e.key.startsWith('punch_fx_')), 'picks: no flat punch_fx_* keys go to config.yaml (the brain does not know them)');
const p0 = e0.find((e) => e.key === 'punch_fx'), p1 = e1.find((e) => e.key === 'punch_fx');
ok(p0 && p0.section === 'led' && p0.text === '{}' && !p0.changed, 'picks at the defaults: punch_fx unchanged ({})');
ok(p1 && p1.text === '{rise_shape: 2, flash_guard: 1}' && p1.changed && p1.def_text === '{}', `picks with two flipped: ${p1?.text}`);

// picks.py writes that entry into a copy of config.yaml text, and takes it out again once back at the defaults (the real file is not touched)
{
  const yaml = fs.readFileSync(path.join(root, 'brain-rs/config.yaml'), 'utf8');
  const py = `import sys, json; sys.path.insert(0, ${JSON.stringify(path.join(root, 'simulator/live'))}); import picks
d = json.load(sys.stdin); out, touched = picks.edit_yaml(d["yaml"], d["entries"]); print(json.dumps({"out": out, "touched": touched}))`;
  const edit = (text, entries) => JSON.parse(execFileSync('python3', ['-I', '-c', py], { input: JSON.stringify({ yaml: text, entries }) }).toString());
  const a = edit(yaml, [p1]);
  const line = a.out.split('\n').find((l) => l.startsWith('  punch_fx:'));
  ok(line === '  punch_fx: {rise_shape: 2, flash_guard: 1}  # my pick (default {}; added)', `config.yaml gets one led line: ${line}`);
  const ledStart = a.out.indexOf('\nled:'), at = a.out.indexOf('\n  punch_fx:');
  const nextSection = a.out.slice(ledStart + 1).search(/\n[a-z_]+:/) + ledStart + 1;
  ok(at > ledStart && at < nextSection, 'the line sits inside the led: section');
  const b = edit(a.out, [p0]);
  ok(b.out === yaml, 'back at the defaults the line is removed: config.yaml byte-identical to before');
}

// the SHOUT top segment cost: both values one click away, 7.5 the default
{
  const t = TUNABLES.find((x) => x.key === 'energy_top_cost');
  ok(t.def === 7.5 && t.quick?.map((q) => q.v).join() === '3,7.5', 'energy_top_cost: default 7.5, quick picks 3 (until 6.12 evening) and 7.5');
  const s = TUNABLES.find((x) => x.key === 'punch_fx_rise_shape');
  ok(s.quick?.map((q) => q.v).join() === '0,1,2', 'rise shape: quick picks column / ring / both');
}
console.log(`open choices: ${n} checks ok`);
