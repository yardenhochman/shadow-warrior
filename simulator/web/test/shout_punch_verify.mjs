// Independent verification of "punches react in SHOUT" (sim tunable shout_punch, 8577778, Yarden 10.12), frame level, written apart from
// shout_punch.mjs. Runs the simulator's real BrainLeds + the committed wasm in child processes (seeded Math.random, fake clock, 60 fps,
// Yarden's picks.json loaded as the page loads it: cfg picks and prefs.fightLook), measures the strip frame the bridge is sent
// (stripFrame layout 'one', 180 LEDs) and compares against the build before the change (PREV_WEB, a simulator/web dir of 93cc417).
//   PREV_WEB=<dir of 93cc417's simulator/web> node simulator/web/test/shout_punch_verify.mjs [--dump <file.json>]
// Without PREV_WEB the byte-identity part (I) is skipped. Nothing live: no bridge, no ports, no audio, no LED controller.
// Parts:
//   M. matrix: power 20 / 60 / 100 x bar 0 / 0.5 / 0.9, one punch in SHOUT vs the same in FIGHT (each minus its own no-punch run):
//      flash frames, ring top (fraction of the strip), time until the strip is byte-identical to the no-punch run again.
//   I. byte identity vs PREV: switch off, all stages (punches everywhere, end sequence included); switch on: SHOUT without punches,
//      STANDBY / FIGHT / COOLDOWN with punches; FIGHT after a SHOUT full of punches.
//   E. edges: punches every 100 ms; a punch on the frame the bar is full; punches during the end sequence; STANDBY / COOLDOWN punches;
//      switch toggled mid-stage (off mid-ring = no-punch bytes from the next frame; on mid-stage = rings again); Punch light off / strength 0.
// A bug this still misses: the bridge's gamma / dither on the real strip, and the arena side (score, music, state): shout_punch_e2e.mjs and
// shout_punch_verify_e2e.mjs.
import fs from 'node:fs'; import path from 'node:path'; import os from 'node:os';
import { execFileSync } from 'node:child_process'; import { fileURLToPath, pathToFileURL } from 'node:url';
const HERE = path.dirname(fileURLToPath(import.meta.url));
const N = 180, FPS = 60, DT = 1 / FPS;

if (process.argv[2] === '--child') {
  const web = process.argv[3], outFile = process.argv[4], spec = JSON.parse(fs.readFileSync(process.argv[5], 'utf8'));
  let seed = 7; Math.random = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 4294967296; };
  let clk = 50000; Object.defineProperty(performance, 'now', { value: () => clk, configurable: true });
  globalThis.location = { search: '', hash: '', href: 'http://x/', host: 'x', protocol: 'http:' };
  // picks.json as the page reads it (fetch of ../picks.json next to js/)
  globalThis.fetch = async (u) => { const p = fileURLToPath(String(u)); return { ok: fs.existsSync(p), json: async () => JSON.parse(fs.readFileSync(p, 'utf8')) }; };
  const dir = path.join(web, 'js/led-wasm');
  const w = await import(pathToFileURL(path.join(dir, 'shadow_warrior_led_wasm.js')).href);
  w.initSync({ module: fs.readFileSync(path.join(dir, 'shadow_warrior_led_wasm_bg.wasm')) });
  const imp = (f) => import(pathToFileURL(path.join(web, 'js', f)).href);
  const { PICKS } = await imp('picks_load.js');
  const { BrainLeds } = await imp('brainleds.js'); const { ArenaState: S } = await imp('state_machine.js'); const { scorePunch } = await imp('scoring.js');
  const { base } = await imp('config.js'); const { stripFrame } = await imp('live.js');
  const cfg = { ...base(), ...(spec.cfg || {}) };
  const b = new BrainLeds(cfg); b.gate.meter = true;
  if (PICKS.prefs.fightLook) b.setFightPin(PICKS.prefs.fightLook);
  const rig = { n: N, cols: Array.from({ length: 5 }, () => new Float32Array(N * 3)) }, f = new Uint8Array(N * 3);
  const res = { picks: PICKS.cfg, fightPin: b.fightPin, marks: [], strip: [], mode: [], endAge: [], sp: [] };
  let idx = 0;
  for (const st of spec.plan) {
    b.enter(S[st.state], N);
    res.marks.push({ state: st.state, from: res.strip.length });
    const ev = (st.events || []).map((e) => ({ ...e }));
    const frames = Math.round(st.secs * FPS);
    for (let i = 0; i < frames; i++) {
      clk += DT * 1000;
      const ts = i * DT;
      // energy: constant, or a ramp [from, to] over [t0, t1] (bar of 1000)
      let en = st.energy ?? 0;
      if (Array.isArray(en)) { const [e0, e1, t0, t1] = en; en = ts <= t0 ? e0 : ts >= t1 ? e1 : e0 + (e1 - e0) * (ts - t0) / (t1 - t0); }
      for (const o of ev) if (!o.done && (o.frame != null ? i === o.frame : ts >= o.at - 1e-9)) {
        o.done = true;
        if (o.kind === 'punch') b.punch(o.v, st.state === 'Fight' ? scorePunch(cfg, o.v, 1) : null);
        else if (o.kind === 'shout') b.shout({ intensity: o.v });
        else if (o.kind === 'cfg') { cfg[o.key] = o.v; }
        else if (o.kind === 'gate') { b.gate.punch = !!o.v; }
        else if (o.kind === 'str') { b.strength.punch = o.v; }
      }
      // punches every `every` s between [from, to)
      if (st.every) { const [p, step, t0, t1] = st.every; const k = Math.round(ts / step); if (Math.abs(ts - k * step) < DT / 2 && ts >= t0 && ts < t1) b.punch(p, st.state === 'Fight' ? scorePunch(cfg, p, 1) : null); }
      for (let k = 0; k < 2; k++) b.meterFrame({ index: ++idx, db_above_floor: 10 }, S[st.state], false);
      for (const c of rig.cols) c.fill(0);
      const ok = b.render(DT, rig, en, 1000);
      if (!ok && st.state === 'Cooldown') b.cooldownFrame(rig, i / frames, ts);
      if (!ok && st.state === 'Idle') b.standbyFrame(rig, ts);
      stripFrame(rig, N, false, f, 'one', null);
      let bad = false; for (const c of rig.cols) for (const v of c) if (!Number.isFinite(v)) bad = true;
      res.strip.push(bad ? 'NaN' : Buffer.from(f).toString('base64'));
      res.mode.push(b.mode); res.endAge.push(b.shoutEndAge()); res.sp.push(b.sp ? 1 : 0);
    }
  }
  fs.writeFileSync(outFile, JSON.stringify(res));
  process.exit(0);
}

let bad = 0;
const check = (ok, msg) => { if (!ok) bad++; console.log(`${ok ? 'ok  ' : 'FAIL'}  ${msg}`); };
const info = (msg) => console.log(`info  ${msg}`);
const NEW = path.join(HERE, '..'), PREV = process.env.PREV_WEB;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sw-spverify-'));
let n = 0;
const run = (web, spec) => {
  const sf = path.join(tmp, `s${n}.json`), of = path.join(tmp, `o${n++}.json`);
  fs.writeFileSync(sf, JSON.stringify(spec));
  execFileSync(process.execPath, [fileURLToPath(import.meta.url), '--child', web, of, sf], { stdio: ['ignore', 'ignore', 'inherit'] });
  return JSON.parse(fs.readFileSync(of, 'utf8'));
};
const dec = (s) => Buffer.from(s, 'base64');
const span = (r, k) => [r.marks[k].from, r.marks[k + 1]?.from ?? r.strip.length];
const ndiff = (a, b, s, e) => { let d = 0; for (let i = s; i < e; i++) if (a.strip[i] !== b.strip[i]) d++; return d; };
// one frame vs the no-punch frame: lifted LEDs (sum of the channels' rise > 40), the top one, and whether it is a whole-strip white flash
const over = (a, z) => {
  let top = -1, lifted = 0, changed = 0, liftSum = 0;
  for (let j = 0; j < N; j++) {
    let d = 0, ad = 0; for (let c = 0; c < 3; c++) { d += a[j * 3 + c] - z[j * 3 + c]; ad += Math.abs(a[j * 3 + c] - z[j * 3 + c]); }
    if (d > 40) { top = j; lifted++; liftSum += d; }
    if (ad > 40) changed++;
  }
  // the flash: the whole strip changed (over a bright bar the flash's grey-white is darker than the bar, so "lifted" is not enough)
  return { top, lifted, flash: changed >= N / 2, liftSum };
};
const measure = (p, z, at) => {
  const ov = p.strip.map((s, i) => over(dec(s), dec(z.strip[i])));
  const after = ov.slice(at);
  let flash = 0; for (const o of after.slice(0, 12)) if (o.flash) flash++;
  const ring = after.filter((o) => !o.flash && o.top >= 0);
  const peak = Math.max(-1, ...after.slice(0, Math.round(1.5 * FPS)).filter((o) => !o.flash).map((o) => o.top));
  let last = -1; for (let i = at; i < p.strip.length; i++) if (p.strip[i] !== z.strip[i]) last = i;
  const path = after.slice(0, Math.round(0.8 * FPS)).map((o) => (o.flash ? 'F' : o.top));
  const vis = ring.length ? Math.round(Math.max(...ring.map((o) => o.liftSum / Math.max(1, o.lifted)))) : 0;
  return { flash, peak, peakFrac: peak < 0 ? 0 : peak / (N - 1), backMs: last < 0 ? 0 : Math.round((last - at + 1) * 1000 / FPS), path, vis, ov };
};

// ---------------------------------------------------------------- M. the matrix
console.log('---- M. one punch at 1.0 s: SHOUT vs FIGHT, bar 0 / 0.5 / 0.9 (strip = stripFrame layout one, 180 LEDs, 60 fps)');
const AT = FPS; // frame of the punch
const table = [];
const dump = {};
for (const E of [0, 0.5, 0.9]) for (const P of [20, 60, 100]) {
  const one = (state, ev) => run(NEW, { plan: [{ state, secs: 4, energy: E * 1000, events: ev }] });
  const sP = one('Warming', [{ at: 1.0, kind: 'punch', v: P }]), sZ = one('Warming', []);
  const fP = one('Fight', [{ at: 1.0, kind: 'punch', v: P }]), fZ = one('Fight', []);
  const s = measure(sP, sZ, AT), f = measure(fP, fZ, AT);
  if (E === 0.5 && P === 60) dump.shout = { p: sP.strip, z: sZ.strip, at: AT };
  const pathSame = s.path.every((x, i) => x === f.path[i]);
  table.push({ E, P, s, f, pathSame });
  console.log(`info  bar ${E} power ${String(P).padStart(3)}: SHOUT flash ${s.flash} fr, ring top ${s.peakFrac.toFixed(2)} (LED ${s.peak}), back to no-punch bytes ${s.backMs} ms, ring lift ${s.vis}` +
    ` | FIGHT flash ${f.flash} fr, top ${f.peakFrac.toFixed(2)} (LED ${f.peak}), back ${f.backMs} ms, lift ${f.vis} | top path same: ${pathSame}`);
  check(s.flash > 0, `bar ${E} power ${P}: SHOUT flashes (${s.flash} frames)`);
  check(s.flash === f.flash, `bar ${E} power ${P}: flash length as FIGHT (${s.flash} vs ${f.flash})`);
  check(s.peak >= 0 && Math.abs(s.peak - f.peak) <= 2, `bar ${E} power ${P}: ring top as FIGHT (${s.peak} vs ${f.peak} LEDs)`);
  check(s.backMs > 0 && s.backMs <= 2600, `bar ${E} power ${P}: SHOUT back to the no-punch bytes after ${s.backMs} ms`);
  check(sP.mode.every((m) => m === 'shout') && sP.endAge.every((a, i) => a === sZ.endAge[i]), `bar ${E} power ${P}: stays SHOUT, end sequence timing unchanged`);
}
for (const E of [0, 0.5, 0.9]) {
  const r = table.filter((t) => t.E === E).map((t) => t.s.peak);
  check(r[0] < r[1] && r[1] < r[2], `bar ${E}: a stronger punch rings higher (${r.join(' < ')})`);
}
const lo = table.find((t) => t.P === 20 && t.E === 0).s.peakFrac, hi = table.find((t) => t.P === 100 && t.E === 0).s.peakFrac;
check(lo >= 0.36 && lo <= 0.45 && hi >= 0.82 && hi <= 0.89, `ring height range ${lo.toFixed(2)} .. ${hi.toFixed(2)} (v2_ring_lo 0.40 .. v2_ring_hi 0.85)`);

// ---------------------------------------------------------------- I. byte identity vs PREV
const GAME = (shoutPunches, extra = {}) => [
  { state: 'Idle', secs: 1.5, events: [{ at: 0.4, kind: 'punch', v: 80 }, { at: 1.0, kind: 'punch', v: 30 }] },
  { state: 'Warming', secs: 7, energy: [0, 1000, 0.2, 5.0], events: [{ at: 0.8, kind: 'shout', v: 1 }, ...(shoutPunches ? [20, 60, 100, 45, 90, 70].map((v, i) => ({ at: 0.5 + i * 0.9, kind: 'punch', v })) : [])], ...extra },
  { state: 'Fight', secs: 4, energy: 400, events: [{ at: 0.5, kind: 'punch', v: 60 }, { at: 1.5, kind: 'punch', v: 100 }, { at: 2.0, kind: 'punch', v: 20 }] },
  { state: 'Cooldown', secs: 2, events: [{ at: 0.5, kind: 'punch', v: 90 }] },
  { state: 'Idle', secs: 1, events: [{ at: 0.2, kind: 'punch', v: 50 }] },
];
const names = ['STANDBY', 'SHOUT', 'FIGHT', 'COOLDOWN', 'STANDBY2'];
if (PREV) {
  console.log(`---- I. byte identity vs PREV_WEB (${PREV})`);
  const prevP = run(PREV, { plan: GAME(true) }), prevZ = run(PREV, { plan: GAME(false) });
  check(JSON.stringify(prevP.picks) === JSON.stringify(run(NEW, { plan: [{ state: 'Idle', secs: 0.1 }] }).picks) && prevP.fightPin === 'neon_dojo', `both builds load the same picks (${JSON.stringify(prevP.picks)}, fight look ${prevP.fightPin})`);
  check(prevP.endAge.some((a) => a >= 0), 'the scenario reaches the SHOUT end sequence (bar full at 5 s)');
  const off = run(NEW, { plan: GAME(true), cfg: { shout_punch: 0 } });
  names.forEach((nm, k) => { const [s, e] = span(off, k); check(ndiff(off, prevP, s, e) === 0, `off, punches in every stage: ${nm} ${ndiff(off, prevP, s, e)} of ${e - s} frames differ`); });
  const onZ = run(NEW, { plan: GAME(false) });
  names.forEach((nm, k) => { const [s, e] = span(onZ, k); check(ndiff(onZ, prevZ, s, e) === 0, `on, no SHOUT punch: ${nm} ${ndiff(onZ, prevZ, s, e)} of ${e - s} frames differ`); });
  const on = run(NEW, { plan: GAME(true) });
  names.forEach((nm, k) => { if (nm === 'SHOUT') return; const [s, e] = span(on, k); check(ndiff(on, prevP, s, e) === 0, `on, punches everywhere: ${nm} ${ndiff(on, prevP, s, e)} of ${e - s} frames differ`); });
  const [ws, we] = span(on, 1);
  info(`on, punches in SHOUT: ${ndiff(on, prevP, ws, we)} of ${we - ws} SHOUT frames differ from PREV (the rings)`);
  check(ndiff(on, prevP, ws, ws + Math.round(0.5 * FPS)) === 0, 'on: SHOUT before its first punch identical');
}

// ---------------------------------------------------------------- E. edges
console.log('---- E. edges');
// E1. punches every 100 ms, power 60, SHOUT at bar 0.5 vs FIGHT at bar 0.5
{
  const sh = run(NEW, { plan: [{ state: 'Warming', secs: 7, energy: 500, every: [60, 0.1, 1.0, 4.0] }] });
  const shZ = run(NEW, { plan: [{ state: 'Warming', secs: 7, energy: 500 }] });
  const fi = run(NEW, { plan: [{ state: 'Fight', secs: 7, energy: 500, every: [60, 0.1, 1.0, 4.0] }] });
  const fiZ = run(NEW, { plan: [{ state: 'Fight', secs: 7, energy: 500 }] });
  const ms = measure(sh, shZ, AT), mf = measure(fi, fiZ, AT);
  const flS = ms.ov.filter((o) => o.flash).length, flF = mf.ov.filter((o) => o.flash).length;
  const topS = ms.ov.map((o) => o.top), topF = mf.ov.map((o) => o.top);
  const worst = Math.max(...topS.map((t, i) => Math.abs(t - topF[i])));
  check(!sh.strip.includes('NaN') && sh.mode.every((m) => m === 'shout') && sh.endAge.every((a) => a < 0), 'every 100 ms for 3 s: no NaN, stays SHOUT, no end sequence');
  info(`every 100 ms: flash frames SHOUT ${flS} / FIGHT ${flF}; ring top worst difference ${worst} LEDs; max top SHOUT ${Math.max(...topS)} FIGHT ${Math.max(...topF)}`);
  check(flS === flF && worst <= 2, `every 100 ms: same flashes and ring tops as FIGHT (${flS} vs ${flF}, worst ${worst})`);
  let last = -1; for (let i = 0; i < sh.strip.length; i++) if (sh.strip[i] !== shZ.strip[i]) last = i;
  check(last >= 0 && last * DT <= 4.0 - 0.1 + 2.6, `every 100 ms: back to the no-punch bytes at ${(last * DT).toFixed(2)} s (last punch 3.9 s)`);
  check(sh.sp.slice(-Math.round(0.4 * FPS)).every((x) => x === 0), 'every 100 ms: the punch renderer is dropped after the streak');
}
// E2. a punch on the frame the bar becomes full; E3. punches during the end sequence
{
  const fullAt = 90; // frame
  const plan = (ev) => [{ state: 'Warming', secs: 5, energy: [0, 1000, 0, fullAt * DT], events: ev }];
  const z = run(NEW, { plan: plan([]) });
  const startZ = z.endAge.findIndex((a) => a >= 0);
  const p = run(NEW, { plan: plan([{ frame: fullAt, kind: 'punch', v: 100 }]) });
  const startP = p.endAge.findIndex((a) => a >= 0);
  check(startZ >= 0 && startP === startZ && p.endAge.every((a, i) => a === z.endAge[i]), `punch on the bar-full frame ${fullAt}: end sequence starts at frame ${startP} (no punch ${startZ}), same timing throughout`);
  const m = measure(p, z, fullAt);
  info(`punch on the bar-full frame: flash ${m.flash} frames, ring top ${m.peak}, differs from no-punch for ${m.backMs} ms (drawn over the start of the end sequence)`);
  const endSec = z.endAge.filter((a) => a >= 0).length * DT;
  info(`end sequence lasts about ${endSec.toFixed(2)} s in BrainLeds (until the arena leaves SHOUT)`);
  const p3 = run(NEW, { plan: plan([{ frame: startZ + 12, kind: 'punch', v: 60 }, { frame: startZ + 40, kind: 'punch', v: 100 }]) });
  check(p3.endAge.every((a, i) => a === z.endAge[i]) && p3.mode.every((x) => x === 'shout'), 'punches 0.2 s and 0.67 s into the end sequence: end-sequence timing unchanged');
  const m3 = measure(p3, z, startZ + 12);
  info(`punches during the end sequence: ${m3.flash} white-flash frames, ring top ${m3.peak}: the punch IS drawn over the explosion`);
  // the punch right before FIGHT: FIGHT identical to the run without it
  const g = (ev) => [{ state: 'Warming', secs: 2, energy: 1000, events: ev }, { state: 'Fight', secs: 3, energy: 0, events: [{ at: 1, kind: 'punch', v: 50 }] }];
  const a = run(NEW, { plan: g([{ at: 1.95, kind: 'punch', v: 100 }]) }), bz = run(NEW, { plan: g([]) });
  const [fs0, fe0] = span(a, 1);
  check(ndiff(a, bz, fs0, fe0) === 0, `punch 50 ms before FIGHT: FIGHT frames identical to no punch (${ndiff(a, bz, fs0, fe0)} differ)`);
}
// E4. STANDBY and COOLDOWN punches do nothing (switch on)
{
  for (const st of ['Idle', 'Cooldown']) {
    const p = run(NEW, { plan: [{ state: st, secs: 3, every: [100, 0.1, 0.2, 2.0] }] }), z = run(NEW, { plan: [{ state: st, secs: 3 }] });
    check(ndiff(p, z, 0, p.strip.length) === 0 && p.sp.every((x) => x === 0), `${st}: punches every 100 ms change no frame (${ndiff(p, z, 0, p.strip.length)} differ)`);
  }
}
// E5. switch toggled mid-stage
{
  const plan = (ev) => [{ state: 'Warming', secs: 5, energy: 500, events: ev }];
  const z = run(NEW, { plan: plan([]) });
  const offMid = run(NEW, { plan: plan([{ at: 1.0, kind: 'punch', v: 100 }, { frame: AT + 15, kind: 'cfg', key: 'shout_punch', v: 0 }]) });
  let firstSame = -1; for (let i = AT + 15; i < z.strip.length; i++) if (offMid.strip[i] === z.strip[i]) { firstSame = i; break; }
  check(ndiff(offMid, z, AT + 15, z.strip.length) === 0, `off at frame ${AT + 15} mid-ring: from that frame on no-punch bytes (${ndiff(offMid, z, AT + 15, z.strip.length)} differ; first equal ${firstSame})`);
  const onMid = run(NEW, { plan: plan([{ at: 0.2, kind: 'cfg', key: 'shout_punch', v: 0 }, { at: 0.5, kind: 'punch', v: 100 }, { at: 1.5, kind: 'cfg', key: 'shout_punch', v: 1 }, { at: 2.0, kind: 'punch', v: 60 }]) });
  check(ndiff(onMid, z, 0, Math.round(2.0 * FPS)) === 0, `off then punch: nothing (${ndiff(onMid, z, 0, Math.round(2.0 * FPS))} differ before 2.0 s)`);
  const mm = measure(onMid, z, Math.round(2.0 * FPS));
  check(mm.flash > 0 && mm.peak > 0, `switched back on mid-stage: the next punch rings (flash ${mm.flash}, top ${mm.peak})`);
  const g0 = run(NEW, { plan: plan([{ at: 0.1, kind: 'gate', v: 0 }, { at: 1.0, kind: 'punch', v: 100 }]) }), g0z = run(NEW, { plan: plan([{ at: 0.1, kind: 'gate', v: 0 }]) });
  check(ndiff(g0, g0z, 0, g0.strip.length) === 0, 'Punch light switch off: a SHOUT punch shows nothing');
  const s0 = run(NEW, { plan: plan([{ at: 0.1, kind: 'str', v: 0 }, { at: 1.0, kind: 'punch', v: 100 }]) }), s0z = run(NEW, { plan: plan([{ at: 0.1, kind: 'str', v: 0 }]) });
  check(ndiff(s0, s0z, 0, s0.strip.length) === 0, 'Punch light strength 0: a SHOUT punch shows nothing');
}

const di = process.argv.indexOf('--dump');
if (di > 0) fs.writeFileSync(process.argv[di + 1], JSON.stringify(dump.shout));
fs.rmSync(tmp, { recursive: true, force: true });
console.log(bad ? `${bad} check(s) FAILED` : 'all checks passed');
process.exit(bad ? 1 : 0);
