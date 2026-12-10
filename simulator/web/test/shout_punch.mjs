// Punches react in SHOUT (Yarden 10.12: "both games run in parallel": a punch in WARMING draws the approved Punch v2 flash and ring over the
// SHOUT bar, fills nothing, starts nothing; sim tunable `shout_punch`, default on), through the simulator's real BrainLeds and the committed wasm,
// as a DIFFERENTIAL against the build before it (PREV, default 93cc417: `git archive` of simulator/web into a temp dir). Each run is its own
// child process (own wasm, seeded Math.random, a fake clock); nothing live: no bridge, no ports, no audio, no LED controller.
//   node simulator/web/test/shout_punch.mjs                 (PREV=<commit> to compare with another build; WEB=<a simulator/web dir> tests that build)
// Red before the change: WEB=<git archive of 93cc417's simulator/web> fails B3 / D (a punch in SHOUT changes no LED).
// Scenario: IDLE 1 s, WARMING 6 s (bar 0 -> 700 of 1000, a shout, a loud voice level), FIGHT 3 s, COOLDOWN 1.5 s, IDLE 1 s; punches in EVERY state
// (BrainLeds.punch, as main.js landPunch calls it: FIGHT with the arena's verdict, WARMING with none; IDLE / COOLDOWN too, which must do nothing).
// Checks:
//   A. shout_punch 0: every frame of every state byte-identical to PREV (the strip, layout 'one', and every column).
//   B. shout_punch 1 (default): IDLE, FIGHT, COOLDOWN byte-identical to PREV; WARMING before the first punch and after the last ring (2.5 s) too;
//      WARMING frames after a punch differ.
//   C. shout_punch 1 with no punch in WARMING: every frame byte-identical to PREV (no punch = today's SHOUT).
//   D. the look is FIGHT's: a lone punch in SHOUT vs the same punch in FIGHT (both measured as the frame minus the same run without the punch):
//      the whole strip flashes, then the ring's top LED follows the same path frame by frame and ends at the same height (power sets it,
//      0.40 .. 0.85 of the strip); a stronger punch's ring ends higher.
//   E. BrainLeds stays in SHOUT (mode, state) and the SHOUT renderer's end sequence does not start (shout_end_age < 0): the punch is lights only.
// The arena side (bar, score, music, state, timers, the sound) is shout_punch_e2e.mjs.
// A bug this still misses: how the ring reads over the SHOUT bar on the real strip (gamma, the bridge's smoothing; a person on the rig), and the
// brain: this is simulator only until Yarden OKs the Rust port.
import fs from 'node:fs'; import path from 'node:path'; import os from 'node:os'; import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process'; import { fileURLToPath, pathToFileURL } from 'node:url';
const HERE = path.dirname(fileURLToPath(import.meta.url)), ROOT = path.join(HERE, '../../..');
const N = 180, DT = 1 / 30;
const md5 = (u8) => crypto.createHash('md5').update(u8).digest('hex');

if (process.argv[2] === '--child') {
  const web = process.argv[3], outFile = process.argv[4], spec = JSON.parse(process.argv[5]);
  let seed = 1; Math.random = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 4294967296; };
  let clk = 100000; Object.defineProperty(performance, 'now', { value: () => clk, configurable: true });
  const dir = path.join(web, 'js/led-wasm');
  const w = await import(pathToFileURL(path.join(dir, 'shadow_warrior_led_wasm.js')).href);
  w.initSync({ module: fs.readFileSync(path.join(dir, 'shadow_warrior_led_wasm_bg.wasm')) });
  globalThis.fetch = async () => { throw new Error('no network'); };
  globalThis.location = { search: '', hash: '', href: 'http://x/', host: 'x', protocol: 'http:' };
  const imp = (f) => import(pathToFileURL(path.join(web, 'js', f)).href);
  const { BrainLeds } = await imp('brainleds.js'); const { ArenaState: S } = await imp('state_machine.js'); const { scorePunch } = await imp('scoring.js');
  const { defaults } = await imp('config.js'); const { stripFrame } = await imp('live.js');
  const cfg = { ...defaults(), ...spec.cfg };
  const b = new BrainLeds(cfg); b.gate.meter = true;
  const rig = { n: N, cols: Array.from({ length: 5 }, () => new Float32Array(N * 3)) }, f = new Uint8Array(N * 3);
  const res = { marks: [], strip: [], cols: [], raw: [], mode: [], endAge: [] };
  let idx = 0;
  for (const [state, secs, events] of spec.plan) {
    b.enter(S[state], N);
    res.marks.push({ state, from: res.strip.length });
    const todo = events.map(([at, kind, v]) => ({ at, kind, v }));
    const frames = Math.round(secs / DT);
    for (let i = 0; i < frames; i++) {
      clk += DT * 1000; const ts = i * DT;
      for (const o of todo) if (!o.done && ts >= o.at - 1e-9) {
        o.done = true;
        if (o.kind === 'shout') b.shout({ intensity: o.v });
        else b.punch(o.v, state === 'Fight' ? scorePunch(cfg, o.v, 1) : null); // main.js landPunch: FIGHT with the arena's verdict, WARMING with none
      }
      const loud = state === 'Warming' && spec.voice && ts > 0.5 && ts < 3.0;
      for (let k = 0; k < 2; k++) b.meterFrame({ index: ++idx, db_above_floor: loud ? 75 : 10 }, S[state], false);
      for (const c of rig.cols) c.fill(0);
      const en = state === 'Warming' ? (spec.energy === 'flat' ? 0 : Math.min(700, (i / frames) * 700)) : state === 'Fight' ? 300 : 0;
      const ok = b.render(DT, rig, en, 1000);
      if (!ok && state === 'Cooldown') b.cooldownFrame(rig, i / frames, i * DT);
      if (!ok && state === 'Idle') b.standbyFrame(rig, i * DT);
      stripFrame(rig, N, false, f, 'one', null);
      res.strip.push(md5(f));
      res.cols.push(md5(new Uint8Array(rig.cols.flatMap((c) => Array.from(c, (v) => Math.round(v * 255))))));
      if (spec.raw) res.raw.push(Buffer.from(f).toString('base64'));
      res.mode.push(b.mode); res.endAge.push(b.shoutEndAge());
    }
  }
  fs.writeFileSync(outFile, JSON.stringify(res));
  process.exit(0);
}

let bad = 0;
const check = (ok, msg) => { if (!ok) bad++; console.log(`${ok ? 'ok  ' : 'FAIL'}  ${msg}`); };
const info = (msg) => console.log(`info  ${msg}`);
const PREV = process.env.PREV || '93cc417';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sw-shoutpunch-'));
const prevWeb = path.join(tmp, 'prev');
fs.mkdirSync(prevWeb, { recursive: true });
execFileSync('bash', ['-c', `git -C "${ROOT}" archive ${PREV} simulator/web/js simulator/web/picks.json | tar -x -C "${prevWeb}" --strip-components=2`]);
const NEW = process.env.WEB || path.join(ROOT, 'simulator/web');
let runs = 0;
const child = (web, spec) => { const out = path.join(tmp, `r${runs++}.json`); execFileSync(process.execPath, [fileURLToPath(import.meta.url), '--child', web, out, JSON.stringify(spec)], { stdio: 'inherit' }); return JSON.parse(fs.readFileSync(out, 'utf8')); };

const SHOUT_PUNCHES = [[1.0, 'punch', 30], [1.8, 'punch', 100], [2.5, 'punch', 60]];
const plan = (shoutPunches) => [
  ['Idle', 1, [[0.5, 'punch', 70]]],
  ['Warming', 6, [[0.7, 'shout', 1], ...(shoutPunches ? SHOUT_PUNCHES : [])]],
  ['Fight', 3, [[1.0, 'punch', 50], [2.0, 'punch', 100]]],
  ['Cooldown', 1.5, [[0.5, 'punch', 80]]],
  ['Idle', 1, []],
];
const PLAN = plan(true), FULL = { plan: PLAN, voice: true };
const prevP = child(prevWeb, FULL), prevN = child(prevWeb, { ...FULL, plan: plan(false) });
const off = child(NEW, { ...FULL, cfg: { shout_punch: 0 } }), on = child(NEW, FULL), onN = child(NEW, { ...FULL, plan: plan(false) });

const range = (r, k) => { const m = r.marks[k], e = r.marks[k + 1]?.from ?? r.strip.length; return [m.from, e]; };
const diffIn = (a, b, s, e) => { let d = 0; for (let i = s; i < e; i++) if (a.strip[i] !== b.strip[i] || a.cols[i] !== b.cols[i]) d++; return d; };

console.log(`---- A. shout_punch 0 vs ${PREV}, punches in every state: every frame`);
PLAN.forEach(([st], k) => { const [s, e] = range(off, k); const d = diffIn(off, prevP, s, e); check(d === 0, `${st} (${k}): ${d} of ${e - s} frames differ`); });

console.log(`---- B. shout_punch 1 (default) vs ${PREV}, same punches`);
PLAN.forEach(([st], k) => { if (st === 'Warming') return; const [s, e] = range(on, k); const d = diffIn(on, prevP, s, e); check(d === 0, `${st} (${k}): ${d} of ${e - s} frames differ`); });
const wk = PLAN.findIndex(([s]) => s === 'Warming'), [ws, we] = range(on, wk), wAt = (t) => ws + Math.round(t / DT);
check(diffIn(on, prevP, ws, wAt(1.0)) === 0, `B1. WARMING before the first punch (0..1.0 s): ${diffIn(on, prevP, ws, wAt(1.0))} frames differ`);
check(diffIn(on, prevP, wAt(2.5 + 2.6), we) === 0, `B2. WARMING after the last ring is done (5.1..6 s): ${diffIn(on, prevP, wAt(5.1), we)} frames differ`);
const after = SHOUT_PUNCHES.map(([t]) => diffIn(on, prevP, wAt(t), wAt(t) + 3));
check(after.every((d) => d === 3), `B3. WARMING: the 3 frames after each punch (1.0 / 1.8 / 2.5 s) differ (${after.join(' / ')} of 3)`);
info(`WARMING frames differing from ${PREV}: ${diffIn(on, prevP, ws, we)} of ${we - ws}`);

console.log(`---- C. shout_punch 1, no punch in WARMING, vs ${PREV}: every frame`);
PLAN.forEach(([st], k) => { const [s, e] = range(onN, k); const d = diffIn(onN, prevN, s, e); check(d === 0, `${st} (${k}): ${d} of ${e - s} frames differ`); });

console.log('---- E. lights only: BrainLeds stays in SHOUT, the end sequence does not start');
check(on.mode.slice(ws, we).every((m) => m === 'shout'), 'BrainLeds mode stays shout through the punches');
check(on.endAge.slice(ws, we).every((a) => a < 0), 'the SHOUT end sequence (the explosion before FIGHT) never starts');

console.log('---- D. the look is FIGHT\'s: one punch at 1.0 s, SHOUT (empty bar) vs FIGHT, each minus its own run without the punch');
// per frame: is the whole strip lifted (the flash), and the top LED the punch lifted (the ring)
const dec = (b64) => Buffer.from(b64, 'base64');
const overlay = (p, n) => p.raw.map((x, i) => {
  const a = dec(x), z = dec(n.raw[i]); let top = -1, lifted = 0;
  for (let j = 0; j < N; j++) { let d = 0; for (let ch = 0; ch < 3; ch++) d += a[j * 3 + ch] - z[j * 3 + ch]; if (d > 40) { top = j; lifted++; } }
  return { top, all: lifted >= N - 2 };
});
const one = (state, power) => { const pl = (ev) => ({ plan: [[state, 3, ev]], energy: 'flat', raw: true }); return overlay(child(NEW, pl([[1.0, 'punch', power]])), child(NEW, pl([]))); };
const at1 = Math.round(1.0 / DT), ringTops = {};
for (const power of [30, 60, 100]) {
  const s = one('Warming', power), fgt = one('Fight', power);
  const flashS = s.slice(at1, at1 + 5).filter((x) => x.all).length, flashF = fgt.slice(at1, at1 + 5).filter((x) => x.all).length;
  check(flashS > 0 && flashS === flashF, `power ${power}: the whole strip flashes for ${flashS} frame(s) in SHOUT, ${flashF} in FIGHT`);
  // the ring after the flash: frames where both show a ring (not the flash); the top LED frame by frame
  const pairs = []; for (let i = at1; i < at1 + Math.round(1.2 / DT); i++) if (!s[i].all && !fgt[i].all && s[i].top >= 0 && fgt[i].top >= 0) pairs.push([s[i].top, fgt[i].top]);
  const worst = Math.max(0, ...pairs.map(([a, c]) => Math.abs(a - c)));
  const peakS = Math.max(-1, ...s.slice(at1, at1 + 45).filter((x) => !x.all).map((x) => x.top)), peakF = Math.max(-1, ...fgt.slice(at1, at1 + 45).filter((x) => !x.all).map((x) => x.top));
  check(pairs.length >= 8 && worst <= 3, `power ${power}: the ring's top follows FIGHT's path (${pairs.length} frames, worst ${worst} LEDs apart)`);
  check(Math.abs(peakS - peakF) <= 3 && peakS / (N - 1) >= 0.36 && peakS / (N - 1) <= 0.9, `power ${power}: the ring ends at ${(peakS / (N - 1)).toFixed(2)} of the strip in SHOUT, ${(peakF / (N - 1)).toFixed(2)} in FIGHT`);
  const gone = s.slice(at1 + Math.round(2.0 / DT)).every((x) => x.top < 0);
  check(gone, `power ${power}: nothing of the punch left 2 s after it`);
  ringTops[power] = peakS;
}
check(ringTops[30] < ringTops[60] && ringTops[60] < ringTops[100], `a stronger punch rings higher (${ringTops[30]} < ${ringTops[60]} < ${ringTops[100]} LEDs)`);

fs.rmSync(tmp, { recursive: true, force: true });
console.log(bad ? `${bad} check(s) FAILED` : 'all checks passed');
process.exit(bad ? 1 : 0);
