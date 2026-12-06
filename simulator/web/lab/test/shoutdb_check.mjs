// The lab's "current" side gets the shout's dB from the lab's multiplier (lab/shoutdb.js, used by lab/current.js), so the renderer's white head lifts
// as in the game (7.12: current.js called shout_level(level) with no dB, side A never lifted).    node simulator/web/lab/test/shoutdb_check.mjs
// (a) the inverse of the scoring modifier: dB -> multiplier (as input.rs) -> dB; (b) in the renderer a louder shout lifts the head (capOn 1), a
// shout_level without the dB (the old call) does not.
// A bug this still misses: current.js not calling shoutDb at all (it is read from the source text below, not run: the page needs a browser).
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { wasm } from './wasm_node.mjs';
import { shoutDb } from '../shoutdb.js';
let bad = 0;
const check = (ok, msg) => { if (!ok) { bad++; console.log(`FAIL  ${msg}`); } else console.log(`ok    ${msg}`); };
const cfg = { shout_strong_ref_db: 30, shout_strong_full_db: 65, shout_strong_max_mult: 2 };
const modifier = (db) => 1 + Math.min(1, Math.max(0, (db - 30) / 35)) * 1;   // input.rs ShoutScoring::modifier at the defaults
check(shoutDb(cfg, 1) === 0 && shoutDb(cfg, 0) === 0 && shoutDb(cfg, NaN) === 0, 'a normal shout (mult 1), none (0) and a bad value give 0 dB');
for (const m of [1.1, 1.5, 1.9, 2]) check(Math.abs(modifier(shoutDb(cfg, m)) - m) < 1e-9, `mult ${m} -> ${shoutDb(cfg, m).toFixed(2)} dB -> scoring gives ${modifier(shoutDb(cfg, m)).toFixed(3)} back`);
check(shoutDb(cfg, 5) === 65, 'a multiplier above the maximum is clamped to the full-bonus dB');
const c2 = { shout_strong_ref_db: 20, shout_strong_full_db: 60, shout_strong_max_mult: 3 };
check(Math.abs(shoutDb(c2, 2) - 40) < 1e-9, 'other scoring numbers: ref 20, full 60, max 3, mult 2 -> 40 dB');
check(shoutDb({}, 2) === 65, 'no cfg keys: the game defaults (30 / 65 / 2)');

const w = await wasm(), N = 180, DT = 1 / 30;
const head = (db) => {
  const r = new w.LedRenderer(1, N, 'shout', 'classic');
  r.shout_fx_set('capOn', '1'); r.shout_fx_set('capBaseLift', '0'); r.shout_fx_set('flickStyle', '0'); r.shout_fx_set('sparkOn', '0'); r.shout_fx_set('boltOn', '0'); r.shout_fx_set('cycMode', '0');
  r.set_shout_scoring(30, 65, 2); let f;
  for (let k = 0; k < 60; k++) { r.energy(500, 1000); r.shout_level(0.8, db); f = r.render(DT); }
  let top = -1; for (let i = N - 1; i >= 0; i--) if (f[i * 3] === 255 && f[i * 3 + 1] === 255 && f[i * 3 + 2] === 255) { top = i; break; }
  r.free(); return top;
};
const quiet = head(0), loud = head(shoutDb(cfg, 2)), mid = head(shoutDb(cfg, 1.5));
check(loud > quiet + 5 && mid > quiet && mid < loud, `the renderer's white head: no dB at LED ${quiet}, mult 1.5 at ${mid}, mult 2 at ${loud} (lifts with the dB)`);
const src = readFileSync(fileURLToPath(new URL('../current.js', import.meta.url)), 'utf8');
check(/shout_level\(.*shoutDb\(cfg, inp\.mult\)\)/.test(src), 'lab/current.js passes shoutDb(cfg, inp.mult) to shout_level');
console.log(bad ? `${bad} FAILED` : 'all ok'); process.exit(bad ? 1 : 0);
