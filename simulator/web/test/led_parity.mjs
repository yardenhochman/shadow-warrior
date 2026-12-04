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
  const r = new wasm.LedRenderer(1, 60, mode, 'classic');
  if (scale != null) r.set_shout_meter_shout_scale(scale);
  r.energy(900, 1000);
  let f = null;
  for (let i = 0; i < 6; i++) { r.shout_level(1); f = r.render(0.033); }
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
console.log(bad ? `${bad} problem(s)` : `${results.length} cases byte-identical to the brain; picker never repeats`);
process.exit(bad ? 1 : 0);
