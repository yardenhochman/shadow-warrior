// The simulator's wasm LED renderer (simulator/web/js/led-wasm) against the brain's golden frames:
// the shared input script through every mode x preset must hash exactly like
// brain-rs/led/testdata/golden.txt (the brain's realtime path and the led crate check the same file).
//   node simulator/web/test/led_parity.mjs [path/to/shadow_warrior_led_wasm_bg.wasm]
// Plain node, no browser. Exits 1 on any mismatch.
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import * as wasm from '../js/led-wasm/shadow_warrior_led_wasm.js';
import { runAll, runSignatures } from './led_parity_run.js';

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, '../../..');
const wasmPath = process.argv[2] || join(here, '../js/led-wasm/shadow_warrior_led_wasm_bg.wasm');
wasm.initSync({ module: readFileSync(wasmPath) });
const script = JSON.parse(readFileSync(join(repo, 'brain-rs/led/testdata/script.json'), 'utf8'));
const sigScript = JSON.parse(readFileSync(join(repo, 'brain-rs/led/testdata/signatures.json'), 'utf8'));
const golden = readFileSync(join(repo, 'brain-rs/led/testdata/golden.txt'), 'utf8');

// Default look (heavy signatures off), then the heavy signatures on (signatures.json).
const results = [...runAll(wasm, script, golden), ...runSignatures(wasm, sigScript, golden)];
let bad = 0;
for (const r of results) {
  const ok = r.got === r.want;
  if (!ok) bad++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${r.key.padEnd(20)} wasm ${r.got}  brain ${r.want ?? '(missing)'}`);
}
// The picker follows the brain's rules: never the same preset twice in a row, all of them reached.
const picker = new wasm.PresetPicker(wasm.preset_names(), wasm.preset_names(), 7);
const seen = new Set();
let prev = picker.change('fight');
for (let i = 0; i < 200; i++) {
  const p = picker.change('fight');
  if (p === prev) { bad++; console.log(`FAIL picker repeated ${p}`); break; }
  seen.add(p); prev = p;
}
if (seen.size !== 5) { bad++; console.log(`FAIL picker reached ${[...seen]}`); }
const classic = new wasm.PresetPicker([], [], 1);
if (classic.change('shout') !== 'classic') { bad++; console.log('FAIL empty list is not the classic look'); }
// led.shout_meter_shout_scale through the wasm setter: the voice meter's light on a 90% bar (LED 10; the meter stays on the bar)
// scales with it (brain default 0.4 = the golden SHOUT frames); FIGHT ignores it.
const topBlue = (mode, scale) => {
  const r = wasm.LedRenderer.with_look(1, 60, mode, 'classic', false);
  if (scale != null) r.set_shout_meter_shout_scale(scale);
  r.energy(900, 1000);
  let f = null;
  for (let i = 0; i < 6; i++) { r.shout_level(1, 0); f = r.render(0.033); }
  r.free();
  return f[10 * 3 + 2];
};
const [bDef, b04, b1, b0] = [topBlue('shout'), topBlue('shout', 0.4), topBlue('shout', 1), topBlue('shout', 0)];
const scaleOk = bDef === b04 && b1 > 200 && Math.abs(b04 / b1 - 0.4) < 0.05 && b0 < 8;
if (!scaleOk) bad++;
console.log(`${scaleOk ? 'ok  ' : 'FAIL'} shout meter scale (wasm setter): default ${bDef}, 0.4 ${b04}, 1 ${b1}, 0 ${b0}`);
const fightSame = topBlue('fight') === topBlue('fight', 1);
if (!fightSame) bad++;
console.log(`${fightSame ? 'ok  ' : 'FAIL'} FIGHT ignores the SHOUT meter scale`);
// led.shout_flicker / _flicker_dir / _electric through the wasm setter: the SHOUT build-up changes a filling storm bar, and
// switching it off again gives the frames of a renderer that never had it on
const buildUp = (v) => {
  const r = wasm.LedRenderer.with_look(1, 180, 'shout', 'storm', false);
  if (v) r.set_shout_elec(...v);
  const out = [];
  for (let i = 0; i < 240; i++) { r.energy(Math.min(1, i / 200) * 1000, 1000); out.push(...r.render(0.033)); }
  r.free();
  return out.join(',');
};
const [elecOn, elecOff, elecOff2] = [buildUp(null), buildUp([0, 1, 0]), buildUp([0, -1, 0])];
const elecOk = elecOn !== elecOff && elecOff === elecOff2;
if (!elecOk) bad++;
console.log(`${elecOk ? 'ok  ' : 'FAIL'} SHOUT build-up (wasm set_shout_elec): on differs from off, off is off`);
// STANDBY breath (led::standby): 600 frames of the default look on 180 LEDs hash like brain-rs/led/testdata/standby_golden.txt
// (the led crate's golden_frames test and the brain's realtime Scene draw the same bytes)
{
  const r = new wasm.StandbyRenderer(1, 180);
  let h = 0x811c9dc5;
  for (let k = 0; k < 600; k++) { const f = r.render(Math.fround((k + 1) * Math.fround(1 / 30))); for (const b of f) h = Math.imul(h ^ b, 0x01000193) >>> 0; }
  r.free();
  const got = h.toString(16).padStart(8, '0'), want = readFileSync(join(repo, 'brain-rs/led/testdata/standby_golden.txt'), 'utf8').trim();
  if (got !== want) bad++;
  console.log(`${got === want ? 'ok  ' : 'FAIL'} standby breath (wasm StandbyRenderer) ${got}  brain ${want}`);
}
console.log(bad ? `${bad} problem(s)` : `${results.length} cases byte-identical to the brain; picker never repeats`);
process.exit(bad ? 1 : 0);
