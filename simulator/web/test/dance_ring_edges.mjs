// Independent verifier edge cases for the third-round ring/dance change (Yarden 9.12: the ring ends at a height set by the punch's power, the dance lives under it for
// ~5 s, then eases back). Frame level, through the sim's BrainLeds (wasm renderer) with the strip = per-LED max over the five columns (layout 'one').
//   node simulator/web/test/dance_ring_edges.mjs [--quick] [--wire [port 18872]]     env: WEBDIR=<dir with js/ and picks.json> runs the same scenarios on another build (an old commit's git archive)
// S1 song/position sweep: single punches (powers 20..100) at 12 song positions x drums 2 and 3: the dance never rises above the ring's height for the hold, and is back
//    at the no-punch dance after the ease (frame diff of the dance layer vs the run without the punch, from 6.6 s after the ring).
// S2 rhythms: punches every 0.15 / 0.3 / 0.7 / 1.5 s and random powers (20..100) / random gaps: the renderer's own level+weight (v2_dance) equals an independent oracle (the
//    lab's danceAt: highest live hold x envelope), never jumps by more than the smoothstep's slope, and no non-flash frame is lit above the oracle's cap + 0.03 once the rings
//    that set it have arrived.
// S3 edges: a punch during another ring (30 then 100 0.1 s later and the reverse), a punch exactly as a hold ends (-1 / 0 / +1 frame), the weakest counted punch and
//    punches below the counted range (power 0 / 5 / 19), a punch while a hold eases (level glides up, no jump), FIGHT left mid-hold (COOLDOWN frames byte-identical to a run
//    whose punch was never made?  no: they must not be capped; the dance light in the next FIGHT is the no-punch one, byte for byte).
// 9.12 fourth round: S2 also checks the renderer's beat-swung cut (v2_dance_cap) against the lab's danceCap(danceOnBeat(oracle, beatPhase)) and judges frames against it;
//    S3 also runs "FIGHT left mid-hold" WITHOUT zeroing the boost: COOLDOWN, WARMING and the next FIGHT must be byte-identical to the no-punch run (BrainLeds.enter zeroes it).
// A bug this still misses: the brain's own beat layer on a real rig (golden parity in brain-rs covers frames), the strip's gamma, a song without a beat grid.
import fs from 'node:fs'; import path from 'node:path'; import os from 'node:os'; import { spawn } from 'node:child_process'; import { createSocket } from 'node:dgram'; import { fileURLToPath, pathToFileURL } from 'node:url';
const here = path.dirname(fileURLToPath(import.meta.url)), webLab = path.join(here, '..'), web = process.env.WEBDIR || webLab, ROOT = path.join(webLab, '../..');
const QUICK = process.argv.includes('--quick'), WIRE = process.argv.includes('--wire'), PORT = Number(process.argv[process.argv.indexOf('--wire') + 1]) || 18872;
if ([8091, 19400, 8090, 8797].includes(PORT)) throw new Error(`port ${PORT} is not ours`);
const dir = path.join(web, 'js/led-wasm');
const w = await import(path.join(dir, 'shadow_warrior_led_wasm.js'));
w.initSync({ module: fs.readFileSync(path.join(dir, 'shadow_warrior_led_wasm_bg.wasm')) });
const realFetch = globalThis.fetch;
globalThis.fetch = async (u) => { const s = String(u); if (s.startsWith('file:')) return new Response(fs.readFileSync(new URL(s)), { headers: { 'content-type': 'application/wasm' } }); throw new Error('no network'); };
globalThis.location = { search: '', hash: '', href: 'http://x/', host: 'x', protocol: 'http:' };
const { BrainLeds } = await import(path.join(web, 'js/brainleds.js'));
const { ArenaState } = await import(path.join(web, 'js/state_machine.js'));
const { scorePunch } = await import(path.join(web, 'js/scoring.js'));
const { defaults } = await import(path.join(web, 'js/config.js'));
const { beatStyle } = await import(path.join(web, 'js/beatlayer.js'));
const { stripFrame } = await import(path.join(web, 'js/live.js'));
const V2 = await import(pathToFileURL(path.join(webLab, 'lab/punchv2.js')).href);
globalThis.fetch = realFetch;
let seed = 1; Math.random = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 4294967296; };
const nowMs = () => Number(process.hrtime.bigint()) / 1e6;
let clk = 100000; Object.defineProperty(performance, 'now', { value: () => clk, configurable: true });
const P = Object.fromEntries(V2.PARAMS.map((d) => [d.key, d.def]));
const N = 180, LIT = 0.15, FPS = 60, DT = 1 / FPS;
const beats = JSON.parse(fs.readFileSync(path.join(ROOT, 'music/beats.json'), 'utf8'));
let bad = 0;
const check = (ok, msg) => { if (!ok) { bad++; console.log(`FAIL  ${msg}`); } else console.log(`ok    ${msg}`); };
const info = (msg) => console.log(`info  ${msg}`);
const lum = (f, i) => Math.max(f[i * 3], f[i * 3 + 1], f[i * 3 + 2]);
const CFG = defaults();
const inten = (pw) => Math.min(100, Math.max(0, scorePunch(CFG, pw, 1).intensity));
const want = (pw) => V2.ringTop(P, inten(pw));
const heightAt = (d, th = LIT) => { for (let i = N - 1; i >= 0; i--) if (d[i] >= th) return (i + 1) / N; return 0; };
const isFlash = (d) => d.filter((v) => v >= 0.2).length >= 0.9 * N;
const pct = (v, q) => { const s = [...v].sort((x, y) => x - y); return s.length ? s[Math.min(s.length - 1, Math.floor(q * s.length))] : NaN; };

/** One run. script: [[seconds, power]] punches, plus [seconds, 'enter', 'Cooldown'] state changes. Per frame: pre (dance as drawn), fin (strip minus base), one (bytes),
 *  dance = [level, weight, lift] from the renderer. */
function run({ drums = 2, seed0 = 7, zeroBoost = false, file = '01-doom-rip-and-tear.mp3', t0 = 40, script = [], secs, overrides = {} }) {
  seed = seed0; clk = 100000;
  const cfg = { ...defaults(), beat_dance: 2, drum_hits: drums };
  const b = new BrainLeds(cfg); b.pin = 'inferno'; b.gate.fightstart = false; b.enter(ArenaState.Fight, N);
  for (const [k, v] of Object.entries(overrides)) b.r.set_punch_param(k, v);
  b.beatGrids = beats; b.music = () => ({ file, t: t0 + b.__t });
  b.beat.s = { ...beatStyle('stronger'), mixFlash: cfg.beat_flash_mix, smoothness: cfg.beat_smooth }; b.beat.drums = drums;
  let cap = null; let orig = b.r.punch_v2_compose.bind(b.r);
  const hook = () => { orig = b.r.punch_v2_compose.bind(b.r); b.r.punch_v2_compose = (c, base, a) => { const e = { base: Float32Array.from(base), pre: Float32Array.from(a) }; const ok = orig(c, base, a); e.fin = Float32Array.from(a); (cap ??= [])[c] = e; return ok; }; };
  hook();
  const rig = { n: N, cols: Array.from({ length: 5 }, () => new Float32Array(N * 3)) }, out = [];
  b.__t = 0; const todo = script.map((s) => ({ t: s[0], p: s[1], st: s[2] }));
  for (let k = 0; k < Math.round(secs * FPS); k++) {
    b.__t += DT; clk += DT * 1000;
    for (const s of todo) if (!s.done && b.__t >= s.t - 1e-9) {
      s.done = true;
      if (s.p === 'enter') { seed = 99; b.enter(ArenaState[s.st], N); if (zeroBoost) { b.beat.boost = 0; b.drumLayer.boost = 0; } if (s.st === 'Fight') { b.gate.fightstart = false; for (const [kk, v] of Object.entries(overrides)) b.r?.set_punch_param?.(kk, v); } if (b.r?.punch_v2_compose) hook(); }
      else { b.beatDistanceMs = () => 400; b.punch(s.p, scorePunch(cfg, s.p, 1)); }
    }
    for (const c of rig.cols) c.fill(0);
    cap = null; b.render(DT, rig, 0, 1000);
    const pre = new Float32Array(N), fin = new Float32Array(N);
    for (const c of cap || []) for (let i = 0; i < N; i++) { const bl = lum(c.base, i); pre[i] = Math.max(pre[i], lum(c.pre, i) - bl); fin[i] = Math.max(fin[i], lum(c.fin, i) - bl); }
    const one = new Uint8Array(N * 3); stripFrame(rig, N, false, one, 'one', null);
    const vd = b.r?.v2_dance ? Array.from(b.r.v2_dance()) : [];
    out.push({ t: b.__t, pre, fin, one, dance: vd, state: b.state, boost: [b.beat.boost, b.drumLayer.boost], cap: b.r?.v2_dance_cap?.() ?? NaN, phase: b.beat.beatPhase?.(b.music().t) ?? null });
  }
  return out;
}
const win = (R, a, b) => R.filter((f) => f.t >= a && f.t < b);
const ARR = (t, p) => t + DT + (p < 40 ? 0.054 : 0.09) + 0.3;   // the renderer's t is one frame ahead of the script's clock
/** The oracle: lab danceAt for the punches that were sent. Hold timing = the renderer's (flash + beat_ms), intensity = power. */
const oracle = (t, punches) => V2.danceAt(t, punches.map(([pt, pw]) => ({ t: pt, power: inten(pw), intensity: inten(pw) })), P, {});

// ---------------------------------------------------------------- S0: what the raw power maps to
{ const m = [0, 5, 19, 20, 30, 40, 50, 75, 100].map((pw) => `${pw}->${inten(pw).toFixed(1)}/${want(pw).toFixed(3)}`); info(`raw punch power -> scored intensity / ring top: ${m.join('  ')}`); }

// ---------------------------------------------------------------- S1: songs x positions x drums x powers, one punch
console.log('---- S1. one punch over song positions');
const SONGS = Object.keys(beats).filter((k) => beats[k].beats?.length > 100);
const POS = [[0, 20], [1, 60], [3, 100], [5, 30], [8, 75], [12, 45]], pick = (i) => SONGS[Math.floor((i * SONGS.length) / (QUICK ? 3 : 6)) % SONGS.length];
const PUNCH_AT = 1.0;
let s1n = 0, s1over = 0, s1below = 0, s1worst = 0, s1back = 0;
for (const drums of QUICK ? [2] : [2, 3]) for (let q = 0; q < (QUICK ? 3 : 6); q++) {
  const file = pick(q + (drums === 3 ? 1 : 0)), t0 = 10 + 37 * q;
  const idle = run({ drums, file, t0, secs: 10.5 });
  for (const pw of [20, 30, 50, 75, 100]) {
    const R = run({ drums, file, t0, script: [[PUNCH_AT, pw]], secs: 10.5 }), h = want(pw), a0 = ARR(PUNCH_AT, inten(pw));
    const A = win(R, a0 + 0.3, a0 + 4.9).filter((f) => !isFlash(f.fin)), H = A.map((f) => heightAt(f.fin));
    const top = Math.max(...H), med = pct(H, 0.5); s1n++;
    if (top > h + 0.03) { s1over++; console.log(`FAIL  ${file} t0=${t0} drums ${drums} power ${pw}: dance reaches ${top.toFixed(3)} above the level ${h.toFixed(3)}`); }
    if (med < h - V2.danceSwing(P, h) - 0.04) { s1below++; console.log(`info  ${file} t0=${t0} drums ${drums} power ${pw}: median ${med.toFixed(3)} well below the level ${h.toFixed(3)} (quiet stretch?)`); }
    s1worst = Math.max(s1worst, top - h);
    // after hold + ease the dance layer (pre) is the no-punch dance again
    const B = win(R, a0 + 6.6, 10.5), I = win(idle, a0 + 6.6, 10.5); let dmax = 0;
    for (let k = 0; k < Math.min(B.length, I.length); k++) for (let i = 0; i < N; i++) dmax = Math.max(dmax, Math.abs(B[k].pre[i] - I[k].pre[i]));
    if (dmax > 0.02) { s1back++; console.log(`FAIL  ${file} t0=${t0} drums ${drums} power ${pw}: dance layer differs from the no-punch run by ${dmax.toFixed(3)} after the ease`); }
  }
}
check(s1over === 0, `S1: ${s1n} single-punch runs: the dance never rises more than 0.03 above the ring's height during the hold (worst +${s1worst.toFixed(3)})`);
check(s1back === 0, `S1: after the hold and ease the dance layer is back at the no-punch dance (the pre-cap light within 0.02) in all ${s1n} runs`);
info(`S1: ${s1below} of ${s1n} runs had a median dance height more than the swing (v2_dance_gap, at most half the level) + 0.04 under the level`);

// ---------------------------------------------------------------- S2: rhythms vs the oracle
console.log('---- S2. rhythms: renderer level/weight vs the oracle, jumps, cap');
let rngS = 12345; const rnd = () => (rngS = (Math.imul(rngS, 1664525) + 1013904223) >>> 0) / 4294967296;
const RH = [['every 0.15 s', () => 0.15], ['every 0.3 s', () => 0.3], ['every 0.7 s', () => 0.7], ['every 1.5 s', () => 1.5], ['random 0.1..2 s', () => 0.1 + rnd() * 1.9]];
const maxStep = 0.85 * 1.5 / 0.15 * DT + 1e-3;
for (const drums of QUICK ? [2] : [2, 3]) for (const [name, gap] of RH) for (const [pname, pwf] of [['powers 20..100 random', () => 20 + Math.round(rnd() * 80)], ['power 100', () => 100], ['power 20', () => 20]]) {
  const script = []; let t = 0.5; while (t < 12) { script.push([Math.round(t * FPS) / FPS, pwf()]); t += gap(); }
  const file = SONGS[(drums * 3 + script.length) % SONGS.length], R = run({ drums, file, t0: 20 + 11 * script.length % 150, script, secs: 20 });
  let capErr = 0, lvlErr = 0, wErr = 0, stepMax = 0, above = 0, overMax = 0, frames = 0, full = 0, prev = null;
  for (const f of R) {
    const o = oracle(f.t, script); if (f.dance.length === 3) { lvlErr = Math.max(lvlErr, Math.abs(f.dance[0] - o.level)); wErr = Math.max(wErr, Math.abs(f.dance[1] - o.weight)); if (prev != null) stepMax = Math.max(stepMax, Math.abs(f.dance[0] - prev)); prev = f.dance[0]; }
    // a frame is judged when no ring is alive: every punch is either > 0.55 s old or not yet sent
    const young = script.some(([pt, pw]) => f.t >= pt && f.t < ARR(pt, inten(pw)) + 0.2);
    // the cut bounces with the beat (9.12 fourth round): the renderer's cut equals the lab's (danceOnBeat with the sim beat layer's phase)
    const ob = V2.danceOnBeat(o, P, f.phase);
    if (o.weight > 0) capErr = Math.max(capErr, Math.abs(f.cap - V2.danceCap(ob)));
    if (young || isFlash(f.fin) || o.weight <= 0) continue;
    const cap = V2.danceCap(ob); frames++; const hgt = heightAt(f.fin); if (hgt > cap + 0.03) { above++; overMax = Math.max(overMax, hgt - cap); } if (hgt > 0.87) full++;
  }
  check(lvlErr <= 0.01 && wErr <= 0.01, `S2 drums ${drums} ${name} ${pname} (${script.length} punches, ${file.slice(0, 12)}): renderer level/weight equal the oracle (worst ${lvlErr.toFixed(4)} / ${wErr.toFixed(4)})`);
  check(capErr <= 0.012, `S2 drums ${drums} ${name} ${pname}: the renderer's beat-swung cut (v2_dance_cap) equals the lab's danceCap(danceOnBeat) (worst ${capErr.toFixed(4)})`);
  check(stepMax <= maxStep, `S2 drums ${drums} ${name} ${pname}: the level never jumps (largest frame step ${stepMax.toFixed(4)} <= ${maxStep.toFixed(3)})`);
  check(above === 0 && full === 0, `S2 drums ${drums} ${name} ${pname}: ${frames} judged frames, none above the cap + 0.03 (${above}, worst +${overMax.toFixed(3)}) or above 0.87 (${full})`);
}

// ---------------------------------------------------------------- S3: edges
console.log('---- S3. edges');
const lvlOf = (R, a, b) => win(R, a, b).map((f) => f.dance[0]);
{ // a punch during another ring: the level is the highest hold either way round
  for (const [a, b] of [[30, 100], [100, 30]]) {
    const script = [[1.0, a], [1.1, b]], R = run({ script, secs: 9 }), t = (x) => R.find((f) => f.t >= x).dance;
    const lv = Math.max(want(a), want(b)); const mid = t(1.1 + 0.4 + 0.6);
    check(Math.abs(mid[0] - lv) < 0.01 && mid[1] === 1, `S3 punch ${a} then ${b} 0.1 s later (the first ring still rising): the level is the higher hold ${lv.toFixed(3)} (${mid[0].toFixed(3)})`);
    const H = win(R, 1.8, 6.2).filter((f) => !isFlash(f.fin)).map((f) => heightAt(f.fin));
    check(Math.max(...H) <= lv + 0.03, `S3 punch ${a} then ${b}: the strip's dance stays under ${lv.toFixed(3)} (max ${Math.max(...H).toFixed(3)})`);
  }
}
{ // a punch exactly as a hold ends
  const base = 1.0 + 0.09 + 0.3 + 5.0;   // the strong hold's end (ARR + hold)
  for (const dk of [-2, -1, 0, 1, 2]) {
    const tp = Math.round((base - 0.09 - 0.3 + dk * DT) * FPS) / FPS, script = [[1.0, 100], [tp, 60]];   // the second ring arrives at the first hold's end +- frames
    const R = run({ script, secs: 11 }); const L = lvlOf(R, 0, 11); let step = 0; for (let k = 1; k < L.length; k++) step = Math.max(step, Math.abs(L[k] - L[k - 1]));
    const o2 = (t) => oracle(t, script); let err = 0; for (const f of R) err = Math.max(err, Math.abs(f.dance[0] - o2(f.t).level));
    check(step <= maxStep && err <= 0.01, `S3 punch at the hold's end ${dk >= 0 ? '+' : ''}${dk} frames (second punch 60 at ${tp.toFixed(3)} s): level glides (largest step ${step.toFixed(4)}), equals the oracle (${err.toFixed(4)})`);
    const H = win(R, base + 0.4, base + 5.0).filter((f) => !isFlash(f.fin)).map((f) => heightAt(f.fin));
    check(Math.max(...H) <= want(60) + 0.03 || dk > 0, `S3 punch at the hold's end ${dk}: the dance lives under the new level ${want(60).toFixed(3)} (max ${Math.max(...H).toFixed(3)})`);
  }
}
{ // the weakest counted punch and punches below the range
  for (const pw of [0, 5, 19, 20]) {
    const R = run({ script: [[1.0, pw]], secs: 9 }), a0 = ARR(1.0, inten(pw)); const H = win(R, a0 + 0.3, a0 + 4.9).filter((f) => !isFlash(f.fin)).map((f) => heightAt(f.fin));
    check(Math.abs(want(pw) - 0.40) < 1e-6 && Math.max(...H) <= 0.43 && Math.abs(R.find((f) => f.t >= a0 + 1).dance[0] - 0.40) < 0.01, `S3 raw power ${pw} (scored ${inten(pw).toFixed(0)}): level 0.40 (v2_ring_lo, 0.30 until 10.12), the dance under it (max ${Math.max(...H).toFixed(3)})`);
  }
}
{ // a punch while a hold eases: the level glides up
  const R = run({ script: [[1.0, 50], [1.0 + 0.09 + 0.3 + 5.4 - 0.39, 100]], secs: 10 }); const L = lvlOf(R, 0, 10); let step = 0; for (let k = 1; k < L.length; k++) step = Math.max(step, Math.abs(L[k] - L[k - 1]));
  check(step <= maxStep, `S3 a strong punch during the easing of a weak hold: the level glides (largest frame step ${step.toFixed(4)})`);
}
{ // FIGHT left mid-hold, re-entered inside the old hold's time. The sim's beat/drum boost is not reset by a state change (pre-existing: d8d14b8 carries it too), so the
  // carry-over is zeroed here to ask the question of THIS change: does the hold leave anything else behind (a cap, a lift, a style)?
  const script = [[1.0, 100], [2.0, 'enter', 'Cooldown'], [3.0, 'enter', 'Warming'], [4.0, 'enter', 'Fight']];
  for (const drums of [2, 3]) {
    const R = run({ drums, script, secs: 8, zeroBoost: true }), I = run({ drums, script: script.slice(1), secs: 8, zeroBoost: true });
    let cd = 0, wm = 0, fg = 0, fgn = 0;
    for (let k = 0; k < R.length; k++) {
      let d = 0; for (let i = 0; i < N * 3; i++) if (R[k].one[i] !== I[k].one[i]) d++;
      if (R[k].t >= 2.1 && R[k].t < 3.0 && d) cd++; if (R[k].t >= 3.0 && R[k].t < 4.0 && d) wm++; if (R[k].t >= 4.0) { fgn++; if (d) fg++; }
    }
    check(cd === 0 && wm === 0, `S3 drums ${drums}: COOLDOWN and WARMING after a punched FIGHT are byte-identical to the run without the punch, beat boost aside (${cd} / ${wm} frames differ)`);
    check(fg === 0, `S3 drums ${drums}: FIGHT re-entered 3 s after the punch (inside its 5 s hold) has no cap and no lift (${fg} of ${fgn} frames differ; level ${R.find((f) => f.t >= 4.5).dance})`);
    const B = (x) => R.find((f) => f.t >= x).boost.map((v) => v.toFixed(3)).join('/'), Bi = (x) => I.find((f) => f.t >= x).boost.map((v) => v.toFixed(3)).join('/');
    info(`S3 drums ${drums}: beat/drum boost carried out of the punched FIGHT: at 1.9 s ${B(1.9)}; unzeroed it would reach WARMING (this run zeroes it)`);
  }
  // the same without zeroing (verifier 9.12, fixed in BrainLeds.enter): the punched FIGHT's boost and the hold's lift must not reach COOLDOWN, WARMING or the next
  // FIGHT; every frame after the exit byte-identical to the run without the punch (was up to 136/255 apart at fc462ea)
  for (const drums of [2, 3]) {
    const R = run({ drums, script, secs: 8 }), I = run({ drums, script: script.slice(1), secs: 8 });
    let diff = 0, worst = 0, n = 0, fb = 0;
    for (let k = 0; k < R.length; k++) { if (R[k].t < 2.0 + DT) continue; n++; let d = 0; for (let i = 0; i < N * 3; i++) { const x = Math.abs(R[k].one[i] - I[k].one[i]); if (x) { d++; worst = Math.max(worst, x); } } if (d) diff++; if (R[k].boost.some((v) => v !== 0) !== I[k].boost.some((v) => v !== 0) || R[k].boost.some((v, j) => v !== I[k].boost[j])) fb++; }
    check(diff === 0 && fb === 0, `S3 drums ${drums}: after leaving a punched FIGHT mid-hold, COOLDOWN, WARMING and the re-entered FIGHT are byte-identical to the run without the punch (${diff} of ${n} frames differ, worst ${worst}/255; beat boost differs on ${fb} frames)`);
  }
  // the stale boost itself (the sim only): what a punched FIGHT leaves in the beat layer versus d8d14b8 (run this file with WEBDIR=<old> to see d8d14b8's)
  const Rn = run({ drums: 2, script: script.slice(0, 2).concat([[2.0, 'enter', 'Cooldown']]), secs: 3 }); info(`S3 stale beat boost at the FIGHT exit (after one power-100 punch 1 s before): ${Rn[Rn.length - 1].boost.map((v) => v.toFixed(3)).join(' / ')} (d8d14b8: 0.490 / 1.000)`);
  // exit and punch-free re-entry; and re-entry with a new punch shortly after
  const R2 = run({ script: [[1.0, 100], [2.0, 'enter', 'Cooldown'], [3.0, 'enter', 'Warming'], [4.0, 'enter', 'Fight'], [4.5, 30]], secs: 12 }), a1 = ARR(4.5, inten(30));
  const H = win(R2, a1 + 0.3, a1 + 4.9).filter((f) => !isFlash(f.fin)).map((f) => heightAt(f.fin));
  check(Math.max(...H) <= want(30) + 0.03 && pct(H, 0.5) >= want(30) - V2.danceSwing(P, want(30)) - 0.04, `S3 new FIGHT, weak punch: the level is the weak one's ${want(30).toFixed(3)}, not the old strong hold's (max ${Math.max(...H).toFixed(3)}, median ${pct(H, 0.5).toFixed(3)})`);
}
// ---------------------------------------------------------------- the wire: several songs / rhythms through a scratch bridge into a fake WLED sink (127.0.0.1:21324; run it alone)
if (WIRE) {
  console.log(`---- wire: scratch bridge on 127.0.0.1:${PORT} -> UDP sink 127.0.0.1:21324`);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms)), WF = 30, WDT = 1 / WF;
  const wire = []; let cur = new Uint8Array(N * 3), any = false, curAt = 0;
  const sink = createSocket('udp4');
  sink.on('message', (m) => { const at = nowMs(); if (m[0] !== 4 || m.length < 7) return; const st = (m[2] << 8) | m[3];
    if (st === 0 && any) wire.push({ at: curAt, f: Uint8Array.from(cur) }); if (st === 0) { curAt = at; any = true; }
    for (let i = 4, j = st * 3; i < m.length && j < cur.length; i++, j++) cur[j] = m[i]; });
  await new Promise((res, rej) => { sink.once('error', rej); sink.bind(21324, '127.0.0.1', res); });
  const state = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'sw-ringedges-'));
  const env = { ...process.env, WLED_HOST: '', SW_BRIDGE_STATE_DIR: state }; delete env.DISPLAY; delete env.WAYLAND_DISPLAY;
  const bridge = spawn('uv', ['run', '-q', path.join(ROOT, 'simulator/live/bridge.py'), '--no-ble', '--no-picks-commit', '--port', String(PORT), '--host', '127.0.0.1', '--state-dir', state, '--wled', '127.0.0.1', '--leds', '180', '--bus-bri', '37'], { env, cwd: ROOT, stdio: 'ignore', detached: true });
  try {
    for (let i = 0; i < 100; i++) { try { if ((await fetch(`http://127.0.0.1:${PORT}/live/status`)).ok) break; } catch {} await sleep(200); }
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}/live/ws`); ws.binaryType = 'arraybuffer';
    await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; }); await sleep(300);
    const play = async (frames) => {
      for (let tries = 0; tries < 4; tries++) {
        wire.length = 0; const sends = [], t0 = nowMs();
        for (let k = 0; k < frames.length; k++) { const d = t0 + (k + 1) * WDT * 1000 - nowMs(); if (d > 0) await sleep(d); sends.push(nowMs()); ws.send(frames[k]); }
        await sleep(250);
        const per = frames.map(() => null);
        for (const x of wire) { let k = -1; for (let q = 0; q < sends.length; q++) if (sends[q] <= x.at + 0.5) k = q; else break; if (k >= 0 && !per[k]) per[k] = x.f; }
        if (per.filter(Boolean).length >= 0.95 * per.length) return per;
      }
      throw new Error('wire frames missing');
    };
    const SC = [['every 0.15 s power 100', () => 0.15, () => 100], ['every 0.4 s random', () => 0.4, () => 20 + Math.round(rnd() * 80)], ['single 50', () => 99, () => 50], ['single 100', () => 99, () => 100], ['random gaps/powers', () => 0.1 + rnd() * 1.4, () => 20 + Math.round(rnd() * 80)]];
    let k0 = 0;
    for (const drums of [2, 3]) for (const [name, gap, pwf] of SC) {
      const script = []; let t = 0.5; while (t < 6) { script.push([Math.round(t * WF) / WF, pwf()]); t += gap(); }
      const file = SONGS[(k0 * 5 + 2) % SONGS.length], t0 = 15 + 29 * k0++;
      const Rw = run({ drums, file, t0, script, secs: 13 }).filter((_, k) => k % 2 === 1);   // 30 fps: every other 60 fps frame
      const got = await play(Rw.map((f) => f.one));
      let judged = 0, over = 0, worst = 0, full = 0, peakHi = 0;
      got.forEach((g, k) => { if (!g) return; const f = Rw[k], o = oracle(f.t, script); if (o.weight <= 0) return;
        const young = script.some(([pt, pw]) => f.t >= pt && f.t < ARR(pt, inten(pw)) + 0.2); const d = Float32Array.from({ length: N }, (_, i) => lum(g, i) / 255), pk = Math.max(...d);
        if (young || pk <= 0 || d.filter((v) => v >= 0.25 * pk).length >= 0.9 * N) return;
        let top = 0; for (let i = N - 1; i >= 0; i--) if (d[i] >= 0.25 * pk) { top = (i + 1) / N; break; }
        judged++; const cap = V2.danceCap(o); if (top > cap + 0.05) { over++; worst = Math.max(worst, top - cap); } if (top > 0.9) full++; });
      check(over === 0 && full === 0, `wire drums ${drums} ${name} (${script.length} punches, ${file.slice(0, 12)}): ${judged} judged frames on the received bytes, none above the cap + 0.05 (${over}, worst +${worst.toFixed(3)}) or above 0.9 (${full})`);
    }
    try { ws.close(); } catch {}
  } finally { try { process.kill(-bridge.pid); } catch {} sink.close(); fs.rmSync(state, { recursive: true, force: true }); }
}
console.log(bad ? `${bad} PROBLEMS` : 'NO PROBLEMS');
process.exit(bad ? 1 : 0);
