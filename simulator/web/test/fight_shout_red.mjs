// FIGHT's red shout bar (Yarden 10.12: "a red light when shouting in fight mode"; brain `led.fight_shout_red`, sim tunable `fight_shout_red`) and the
// raised low ring height (`v2_ring_lo` 0.30 -> 0.40), through the simulator's real BrainLeds and the committed wasm, as a DIFFERENTIAL against the
// build before them (git 6a3a4fd, `git archive` of simulator/web into a temp dir). Each build runs in its own child process (own wasm, seeded
// Math.random, a fake clock); nothing live: no bridge, no ports, no audio.
//   node simulator/web/test/fight_shout_red.mjs            (PREV=<commit> to compare with another build)
// Scenario (every state the strip shows): IDLE 1 s, WARMING 3 s (voice level and shouts, the bar filling), FIGHT 8 s with a song (Doom, beats.json),
// punches of 30..100, shouts (detected, intensity 0.25..1) and a loud voice level, one punch in the middle of a shout, COOLDOWN 2 s, IDLE 1 s.
// Checks:
//   A. the new build with `fight_shout_red` 0 and `v2_ring_lo` 0.30 is byte-identical to PREV on every frame of every state (the strip bytes, layout
//      'one', and every column).
//   B. the new build with its defaults: IDLE, WARMING and COOLDOWN byte-identical to PREV (only FIGHT changes).
//   C. FIGHT, defaults: a shout shows a pure red run (R >= 0.9, G and B <= 0.1) from LED 0 on every column, about 0.85 of the strip for a full shout,
//      at least 0.36 for the weakest confirmed one (0.25); none before the first shout; gone within about 1.3 s after the last one.
//   D. FIGHT, defaults: a punch during a shout still flashes (every LED whitish) and its white ring climbs inside the red bar.
// A bug this still misses: how this red looks on the real strip through the bridge's gamma and next to the UV light (a person on the rig), and the
// brain's own detector timing (when ShoutDetected really fires during a long shout); the brain's frames are pinned by led_parity.mjs / golden.txt.
import fs from 'node:fs'; import path from 'node:path'; import os from 'node:os'; import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process'; import { fileURLToPath, pathToFileURL } from 'node:url';
const HERE = path.dirname(fileURLToPath(import.meta.url)), ROOT = path.join(HERE, '../../..');
const N = 180, DT = 1 / 30;
const md5 = (u8) => crypto.createHash('md5').update(u8).digest('hex');
const PLAN = [['Idle', 1], ['Warming', 3], ['Fight', 8], ['Cooldown', 2], ['Idle', 1]];
// FIGHT events (seconds into FIGHT): shouts [t, intensity], punches [t, power], a loud voice level [from, to]
const SHOUTS = [[1.0, 1.0], [3.0, 0.25], [5.0, 0.6], [5.3, 1.0]], PUNCHES = [[2.0, 30], [2.4, 100], [5.4, 90], [7.0, 55]], VOICE = [[6.0, 6.6]];

if (process.argv[2] === '--child') {
  const web = process.argv[3], outFile = process.argv[4], mode = process.argv[5];
  let seed = 1; Math.random = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 4294967296; };
  let clk = 100000; Object.defineProperty(performance, 'now', { value: () => clk, configurable: true });
  const dir = path.join(web, 'js/led-wasm');
  const w = await import(pathToFileURL(path.join(dir, 'shadow_warrior_led_wasm.js')).href);
  w.initSync({ module: fs.readFileSync(path.join(dir, 'shadow_warrior_led_wasm_bg.wasm')) });
  globalThis.fetch = async (u) => { const s = String(u); if (s.startsWith('file:')) return new Response(fs.readFileSync(new URL(s)), { headers: { 'content-type': 'application/wasm' } }); throw new Error('no network'); };
  globalThis.location = { search: '', hash: '', href: 'http://x/', host: 'x', protocol: 'http:' };
  const imp = (f) => import(pathToFileURL(path.join(web, 'js', f)).href);
  const { BrainLeds } = await imp('brainleds.js'); const { ArenaState: S } = await imp('state_machine.js'); const { scorePunch } = await imp('scoring.js');
  const { defaults } = await imp('config.js'); const { stripFrame } = await imp('live.js');
  const beats = JSON.parse(fs.readFileSync(path.join(ROOT, 'music/beats.json'), 'utf8'));
  const cfg = { ...defaults() };
  if (mode === 'off') cfg.fight_shout_red = 0;
  const b = new BrainLeds(cfg); b.gate.meter = true;
  b.beatGrids = beats; b.music = () => ({ file: '01-doom-rip-and-tear.mp3', t: 20 + b.__t });
  const rig = { n: N, cols: Array.from({ length: 5 }, () => new Float32Array(N * 3)) }, f = new Uint8Array(N * 3);
  const res = { marks: [], strip: [], cols: [], red: [], white: [], ringIn: [] };
  b.__t = 0; let t = 0, idx = 0;
  for (const [state, secs] of PLAN) {
    b.enter(S[state], N);
    if (state === 'Fight' && mode === 'off') b.r.set_punch_param('v2_ring_lo', 0.3); // the ring's low end as before 10.12
    res.marks.push({ state, from: res.strip.length });
    const todo = state === 'Fight' ? [...SHOUTS.map(([at, v]) => ({ at, shout: v })), ...PUNCHES.map(([at, p]) => ({ at, punch: p }))] : state === 'Warming' ? [{ at: 1, shout: 0.8 }, { at: 2.2, shout: 1 }] : [];
    for (let i = 0; i < Math.round(secs / DT); i++) {
      t += DT; b.__t = t; clk += DT * 1000; const ts = i * DT;
      for (const o of todo) if (!o.done && ts >= o.at) { o.done = true; if (o.shout) b.shout({ intensity: o.shout }); else { b.beatDistanceMs = () => 400; b.punch(o.punch, scorePunch(cfg, o.punch, 1)); } }
      const loud = state === 'Warming' ? (ts > 0.5 && ts < 2.5) : VOICE.some(([a, z]) => ts >= a && ts < z);
      for (let k = 0; k < 2; k++) b.meterFrame({ index: ++idx, db_above_floor: loud ? 75 : 10 }, S[state], state === 'Fight');
      for (const c of rig.cols) c.fill(0);
      const en = state === 'Warming' ? Math.min(1000, i / 60 * 1000) : state === 'Fight' ? 500 : 0;
      const ok = b.render(DT, rig, en, 1000);
      if (!ok && state === 'Cooldown') b.cooldownFrame(rig, i / Math.round(secs / DT), i * DT);
      stripFrame(rig, N, false, f, 'one', null);
      res.strip.push(md5(f));
      res.cols.push(md5(new Uint8Array(rig.cols.flatMap((c) => Array.from(c, (v) => Math.round(v * 255))))));
      // per column: the pure red run from LED 0 (share of the strip); whether every LED is whitish (a flash); a white ring LED inside the red run
      const reds = rig.cols.map((c) => { let k = 0; while (k < N && c[k * 3] >= 0.9 && c[k * 3 + 1] <= 0.1 && c[k * 3 + 2] <= 0.1) k++; return k / N; });
      res.red.push(reds);
      res.white.push(rig.cols.every((c) => { for (let k = 0; k < N; k++) if (c[k * 3 + 1] < 0.35 || c[k * 3 + 2] < 0.35) return false; return true; }));
      // a white ring LED (red full, green up) with pure red LEDs both below and above it: the ring inside the red bar
      const pure = (c, k) => c[k * 3] >= 0.9 && c[k * 3 + 1] <= 0.1 && c[k * 3 + 2] <= 0.1;
      res.ringIn.push(rig.cols.some((c) => { for (let k = 1; k < 150; k++) if (c[k * 3] >= 0.9 && c[k * 3 + 1] >= 0.45 && [...Array(k).keys()].some((j) => pure(c, j)) && [...Array(N - k - 1).keys()].some((j) => pure(c, k + 1 + j))) return true; return false; }));
    }
  }
  fs.writeFileSync(outFile, JSON.stringify(res));
  process.exit(0);
}

let bad = 0;
const check = (ok, msg) => { if (!ok) { bad++; console.log(`FAIL  ${msg}`); } else console.log(`ok    ${msg}`); };
const info = (msg) => console.log(`info  ${msg}`);
const PREV = process.env.PREV || '6a3a4fd';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sw-fightshout-'));
const prevWeb = path.join(tmp, 'prev');
fs.mkdirSync(prevWeb, { recursive: true });
execFileSync('bash', ['-c', `git -C "${ROOT}" archive ${PREV} simulator/web/js simulator/web/picks.json | tar -x -C "${prevWeb}" --strip-components=2`]);
const child = (web, mode) => { const out = path.join(tmp, `${mode}.json`); execFileSync(process.execPath, [fileURLToPath(import.meta.url), '--child', web, out, mode], { stdio: 'inherit' }); return JSON.parse(fs.readFileSync(out, 'utf8')); };
const NEW = process.env.WEB || path.join(ROOT, 'simulator/web'); // WEB=<another build's simulator/web> runs the checks on it (red at 6a3a4fd)
const prev = child(prevWeb, 'prev'), off = child(NEW, 'off'), on = child(NEW, 'on');
fs.rmSync(tmp, { recursive: true, force: true });
const range = (r, k) => { const m = r.marks[k], e = r.marks[k + 1]?.from ?? r.strip.length; return [m.from, e]; };
const sameIn = (a, b, k) => { const [s, e] = range(a, k); let d = 0; for (let i = s; i < e; i++) if (a.strip[i] !== b.strip[i] || a.cols[i] !== b.cols[i]) d++; return d; };

console.log(`---- A. fight_shout_red 0 + v2_ring_lo 0.30 vs ${PREV}: every frame of every state`);
PLAN.forEach(([st], k) => { const d = sameIn(off, prev, k); check(d === 0, `${st} (${k}): ${d} of ${range(off, k)[1] - range(off, k)[0]} frames differ`); });

console.log(`---- B. defaults vs ${PREV}: only FIGHT changes`);
PLAN.forEach(([st], k) => { if (st === 'Fight') return; const d = sameIn(on, prev, k); check(d === 0, `${st} (${k}): ${d} frames differ`); });
const fk = PLAN.findIndex(([s]) => s === 'Fight'), [fs0, fe] = range(on, fk), at = (s) => fs0 + Math.round(s / DT);
info(`FIGHT frames differing from ${PREV} with the defaults: ${Array.from({ length: fe - fs0 }, (_, i) => on.strip[fs0 + i] !== prev.strip[fs0 + i]).filter(Boolean).length} of ${fe - fs0}`);

console.log('---- C. FIGHT, defaults: the red bar');
const minRed = (i) => Math.min(...on.red[i]), maxRed = (i) => Math.max(...on.red[i]);
const before = Math.max(...on.red.slice(fs0, at(1.0)).map((r) => Math.max(...r)));
check(before < 0.05, `no red bar before the first shout (max run ${before.toFixed(3)}; the dance's own colours are not pure red)`);
const full = Math.max(...on.red.slice(at(1.0), at(1.3)).map((r, i) => minRed(at(1.0) + i)));
check(full >= 0.8 && full <= 0.87, `a full shout: pure red from LED 0 on every column to ${full.toFixed(3)} of the strip (about 0.85) within 0.3 s`);
const up = on.red.slice(at(1.0), at(1.0) + 4).findIndex((r) => Math.min(...r) >= 0.7);
check(up >= 0 && up * DT <= 0.12, `it is up fast: at 0.7 of the strip after ${(up * DT * 1000).toFixed(0)} ms`);
const goneAt = on.red.slice(at(1.0)).findIndex((r, i) => i > 3 && maxRed(at(1.0) + i) === 0);
check(goneAt > 0 && goneAt * DT <= 1.3, `gone ${(goneAt * DT).toFixed(2)} s after the shout`);
const weak = Math.max(...on.red.slice(at(3.0), at(3.5)).map((r, i) => minRed(at(3.0) + i)));
check(weak >= 0.36 && weak < full - 0.2, `the weakest confirmed shout (0.25) reaches ${weak.toFixed(3)} (about 0.40), below a full one`);
const voice = Math.max(...on.red.slice(at(6.0), at(6.6)).map((r, i) => minRed(at(6.0) + i)));
info(`a loud voice level alone (75 dB above the floor while music plays): red to ${voice.toFixed(3)} of the strip`);
check(voice >= 0.8, 'a loud voice alone shows the bar too (the live level)');
const offRed = Math.max(...off.red.slice(fs0, fe).map((r) => Math.max(...r)));
check(offRed < 0.05, `fight_shout_red 0: no red bar in FIGHT (max run ${offRed.toFixed(3)})`);

console.log('---- D. FIGHT, defaults: a punch during a shout (shouts at 5.0 / 5.3 s, punch 90 at 5.4 s)');
check(minRed(at(5.34)) >= 0.8, `red before the punch (${minRed(at(5.34)).toFixed(3)})`);
const flash = on.white.slice(at(5.4), at(5.55)).some(Boolean);
check(flash, 'the punch still flashes the whole strip white over the red');
const ring = on.ringIn.slice(at(5.5), at(5.9)).filter(Boolean).length;
check(ring >= 3, `its white ring climbs inside the red bar (${ring} frames)`);

console.log(bad ? `${bad} check(s) FAILED` : 'all checks passed');
process.exit(bad ? 1 : 0);
