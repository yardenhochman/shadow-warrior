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
// The SHOUT tank's sliders through the wasm setter (led.shout_whiten / _flicker_at / _flicker_hz / _blast_sec): the defaults
// give the golden frames, another value changes a filling storm bar, and FIGHT's blast() opens on every LED white.
const tank = (v) => {
  const r = new wasm.LedRenderer(1, 180, 'shout', 'storm');
  if (v) r.set_shout_tank(...v);
  const out = [];
  for (let i = 0; i < 240; i++) { r.energy(Math.min(1, i / 200) * 1000, 1000); out.push(...r.render(0.033)); }
  r.free();
  return out.join(',');
};
const tankOk = tank(null) === tank([0.6, 0.88, 8, 1.2]) && tank(null) !== tank([0.6, 0.88, 6, 1.2]) && tank(null) !== tank([0, 0.88, 8, 1.2]);
if (!tankOk) bad++;
console.log(`${tankOk ? 'ok  ' : 'FAIL'} SHOUT tank (wasm set_shout_tank): defaults = the plain renderer, a changed slider changes the frames`);
{
  const r = new wasm.LedRenderer(2, 60, 'fight', 'inferno');
  r.blast();
  const first = r.render(0.033), during = r.flash_active();
  for (let i = 0; i < 40; i++) r.render(0.033);
  const blastOk = first.every((b) => b === 255) && during && !r.flash_active();
  r.free();
  if (!blastOk) bad++;
  console.log(`${blastOk ? 'ok  ' : 'FAIL'} FIGHT blast (wasm blast): opens white on every LED, flash_active while it plays, over after 1.2 s`);
}
console.log(bad ? `${bad} problem(s)` : `${results.length} cases byte-identical to the brain; picker never repeats`);
process.exit(bad ? 1 : 0);
