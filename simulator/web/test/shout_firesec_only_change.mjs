// "The fireball got longer and nothing else changed" (Yarden 8.12: fireSec 0.225 -> 0.37 s). The shipped wasm with fireSec set back to 0.225 must draw
// every frame of the SHOUT end sequence byte-identically to the wasm of BASE (default d33a0a5, before the change), and the old wasm with fireSec 0.37 must
// draw the shipped default's frames: the one difference between the builds is that value. Also: the fireball starts at the same age (shout_fire_sec),
// the sound cue's anchor. Not tested on purpose: "mushroom/fireworks frames shifted by 0.145 s are byte-identical": they are NOT after the fireball, because
// the renderer's seeded RNG is drawn per frame during the fireball (more frames = another draw of the same fireworks); the two ends above are the proof.
//   node simulator/web/test/shout_firesec_only_change.mjs [BASE commit]
// A bug this still misses: the brain's native renderer (shout_fx_parity.mjs and the crate's golden tests cover it) and the lab JS preview (its default is asserted in shout_end_timing.mjs).
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
const here = dirname(fileURLToPath(import.meta.url)), root = join(here, '../../..');
const BASE = process.argv[2] || 'd33a0a5';
const load = async (dir) => { const m = await import(join(dir, 'shadow_warrior_led_wasm.js') + '?' + Math.random()); m.initSync({ module: readFileSync(join(dir, 'shadow_warrior_led_wasm_bg.wasm')) }); return m; };
const tmp = mkdtempSync(join(tmpdir(), 'firesec-'));
let bad = 0; const check = (c, m) => { console.log(`${c ? 'ok  ' : 'FAIL'} ${m}`); if (!c) bad++; };
try {
  for (const f of ['shadow_warrior_led_wasm.js', 'shadow_warrior_led_wasm_bg.wasm']) writeFileSync(join(tmp, f), execFileSync('git', ['show', `${BASE}:simulator/web/js/led-wasm/${f}`], { cwd: root, maxBuffer: 1 << 26 }));
  writeFileSync(join(tmp, 'package.json'), '{"type":"module"}');
  const OLD = await load(tmp), NEW = await load(join(here, '../js/led-wasm'));
  const DT = 0.005;
  const run = (m, fire) => {
    const r = new m.LedRenderer(3, 180, 'shout', 'classic'); if (fire != null) r.shout_fx_set('fireSec', String(fire));
    r.shout_fx_set('cycSlowAt', '1'); // 9.12: the colour cycle's slow end is another change (shout_cycle_slow.mjs); off here (the old wasm has no such key: refused), so only fireSec differs
    const out = []; let t = 0;
    for (let k = 0; k < 1500; k++) { t += DT; r.energy(Math.min(1, t / 0.8) * 1000, 1000); const fr = r.render(DT).slice(); out.push({ age: r.shout_end_age(0), fr }); if (k > 200 && out.at(-1).age < 0 && out.some((x) => x.age >= 0)) break; }
    return out;
  };
  const same = (a, b) => a.length === b.length && a.every((x, k) => x.fr.every((v, i) => v === b[k].fr[i]));
  const oldD = run(OLD), new0225 = run(NEW, 0.225), old037 = run(OLD, 0.37), newD = run(NEW);
  check(new0225.length > 600 && same(new0225, oldD), `shipped wasm with fireSec 0.225 == ${BASE} default, every frame of the whole end sequence byte-identical (${new0225.length} frames)`);
  check(old037.length > 600 && same(old037, newD), `${BASE} wasm with fireSec 0.37 == shipped default, every frame byte-identical (${newD.length} frames)`);
  check(newD.length - oldD.length === 29, `the end sequence is 29 frames (0.145 s at 5 ms) longer (${newD.length - oldD.length})`);
  check(OLD.shout_fire_sec([], [], true) === NEW.shout_fire_sec([], [], true), `the fireball starts at the same age (${NEW.shout_fire_sec([], [], true).toFixed(4)} s): the explosion's sound cue is anchored there`);
  check(Math.abs(NEW.shout_end_sec([], [], true) - OLD.shout_end_sec([], [], true) - 0.145) < 1e-4, 'the whole end sequence is 0.145 s longer');
} finally { rmSync(tmp, { recursive: true, force: true }); }
console.log(bad ? `${bad} FAILED` : 'all ok'); process.exit(bad ? 1 : 0);
