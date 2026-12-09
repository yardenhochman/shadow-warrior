// Wire-level verifier of "the rising punch ring is the old descending ring mirrored" (Yarden 9.12, cdf74e5): the frames of punch_ring_verify_frames.mjs (the NEW build and the OLD build at BASE 5895414)
// are sent at 30 fps over the websocket of a SCRATCH bridge (own port 8796, own state dir, --no-picks-commit, --wled 127.0.0.1 -> a local UDP sink on 127.0.0.1:21324; the real WLED, port 8091 and port 19400
// are never addressed) and the checks are made on the bytes the sink receives (what the strip would get), not on the page's frames:
//   W1  every power 40..100 (step 10) and 69/70/71, without a song: the NEW ring on the wire equals the OLD descending ring (reference = the OLD build, beat window 60, on the beat) mirrored: head within 1.5 LED, width within 1, profile within dither, per frame
//   W2  with a song, the ring's head follows the same path (width / profile are informational: the dance under the mirrored half differs)
//   W3  nothing travels down at the wire: sweep of powers with and without a song, on and off the beat, plus two punches 150 ms apart, a 3 / 8-punch burst
//   W4  frames that are not a punch (idle moment, WARMING ramp with the SHOUT end sequence, fight with a song, cooldown, finale, fight start explosion) arrive at the sink byte-identical for the OLD and the NEW build
//   node simulator/web/test/punch_ring_verify_wire.mjs [port 8796]
// A bug this still misses: the physical strip (colour order, segments, the real WLED's own smoothing) and frame drops of a loaded page (the sends are paced here, a dropped frame only shows as a missing wire frame, which is retried).
import fs from 'node:fs'; import path from 'node:path'; import os from 'node:os'; import { spawn, execFileSync } from 'node:child_process'; import { createSocket } from 'node:dgram'; import { fileURLToPath } from 'node:url';
const HERE = path.dirname(fileURLToPath(import.meta.url)), ROOT = path.join(HERE, '../../..'), PORT = Number(process.argv[2] || 8796);
if ([8091, 19400, 8090].includes(PORT)) throw new Error('live port');
const N = 180, DT = 1 / 30, sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const dump = fs.mkdtempSync(path.join(process.env.PUNCH_VERIFY_SCRATCH || os.tmpdir(), 'ringwire-'));
try { execFileSync(process.execPath, [path.join(HERE, 'punch_ring_verify_frames.mjs')], { env: { ...process.env, PUNCH_VERIFY_DUMP: dump }, stdio: 'ignore', cwd: ROOT, maxBuffer: 1 << 28 }); } catch (e) { console.log('note: the frame differential reported failures (run it on its own); continuing with the dump'); }
const OLD = JSON.parse(fs.readFileSync(path.join(dump, 'old.json'), 'utf8')), NEW = JSON.parse(fs.readFileSync(path.join(dump, 'new.json'), 'utf8'));
const fr = (R, n) => R[n].map((b) => Uint8Array.from(Buffer.from(b, 'base64')));
const wire = []; let cur = new Uint8Array(N * 3), any = false, curAt = 0;
const sink = createSocket('udp4');
sink.on('message', (m) => { const at = performance.now(); if (m[0] !== 4 || m.length < 7) return; const start = (m[2] << 8) | m[3];
  if (start === 0 && any) wire.push({ at: curAt, f: Uint8Array.from(cur) }); if (start === 0) { curAt = at; any = true; }
  for (let i = 4, j = start * 3; i < m.length && j < cur.length; i++, j++) cur[j] = m[i]; });
await new Promise((res, rej) => { sink.once('error', rej); sink.bind(21324, '127.0.0.1', res); });
const state = fs.mkdtempSync(path.join(os.tmpdir(), 'sw-ringwire-'));
const env = { ...process.env, WLED_HOST: '' }; delete env.DISPLAY; delete env.WAYLAND_DISPLAY;
const bridge = spawn('uv', ['run', '-q', path.join(ROOT, 'simulator/live/bridge.py'), '--no-ble', '--no-picks-commit', '--port', String(PORT), '--host', '127.0.0.1', '--state-dir', state, '--wled', '127.0.0.1', '--leds', '180', '--bus-bri', '37'], { env, cwd: ROOT, stdio: 'ignore', detached: true });
const done = (code) => { try { ws?.close(); } catch {} try { process.kill(-bridge.pid); } catch {} try { sink.close(); } catch {} fs.rmSync(state, { recursive: true, force: true }); fs.rmSync(dump, { recursive: true, force: true }); process.exit(code); };
let ws; for (let i = 0; i < 100; i++) { try { if ((await fetch(`http://127.0.0.1:${PORT}/live/status`)).ok) break; } catch {} await sleep(200); }
ws = new WebSocket(`ws://127.0.0.1:${PORT}/live/ws`); ws.binaryType = 'arraybuffer';
await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; }); await sleep(300);
async function play(frames) {
  wire.length = 0; const sends = []; const t0 = performance.now();
  for (let k = 0; k < frames.length; k++) { const due = t0 + (k + 1) * DT * 1000; const d = due - performance.now(); if (d > 0) await sleep(d); sends.push(performance.now()); ws.send(frames[k]); }
  await sleep(250);
  const per = frames.map(() => null);
  for (const x of wire) { let k = -1; for (let q = 0; q < sends.length; q++) if (sends[q] <= x.at + 0.5) k = q; else break; if (k >= 0 && !per[k]) per[k] = x.f; }
  return per;
}
async function cap(frames, tries = 5) { for (let t = 0; t < tries; t++) { const A = await play(frames); if (A.every(Boolean)) return A; } throw new Error('wire frames missing'); }
const lum = (f, i) => Math.max(f[i * 3], f[i * 3 + 1], f[i * 3 + 2]);
const white = (f, i) => { const hi = lum(f, i), lo = Math.min(f[i * 3], f[i * 3 + 1], f[i * 3 + 2]); return hi >= 40 && lo >= 0.55 * hi; };
const ov = (f, g) => { const o = new Array(N).fill(0); for (let i = 0; i < N; i++) if (white(f, i) && (!white(g, i) || lum(f, i) > lum(g, i) + 40)) o[i] = lum(f, i) - Math.min(lum(g, i), 40); return o; };
const flashy = (o) => o.filter((v) => v > 25).length >= 0.9 * N;
const seg = (o, lo, hi) => { let cnt = 0, ms = 0, mm = 0, mx = 0, edge = -1; for (let i = lo; i <= hi; i++) if (o[i] > 25) { cnt++; mx = Math.max(mx, o[i]); edge = i; } for (let i = lo; i <= hi; i++) if (o[i] >= 0.8 * mx && mx > 0) { ms += o[i] * i; mm += o[i]; } return { cnt, head: mm ? ms / mm : -1, edge }; };
let bad = 0; const check = (ok, m) => { if (!ok) bad++; console.log((ok ? 'ok   ' : 'FAIL ') + m); };
const KP = Math.round(0.3 / DT) + 1;
const seqOf = (rows) => rows.map((r) => r.flash ? 'F' : r.cnt ? `${r.edge}/${r.head.toFixed(0)}` : '-').join(' ');
// "travels down": the union's top edge drops by > 3 LED (a) while the ring that held it is still below the middle (it is travelling, not fading out there), or (b) on 2+ frames in a row. A ring that has reached the middle
// fades out (the top edge then falls to the next lower ring's edge on a multi-punch frame: that is a disappearing ring, not a moving one); frames of the flash and its 90 ms tail are skipped (k0).
const travel = (rows) => { let run = 0, down = 0, prev = null; for (const r of rows) { if (r.flash || !r.cnt) { prev = null; run = 0; continue; } const drop = prev != null && r.edge < prev - 3; if (drop) { run++; if (prev < 84 || run >= 2) down = Math.max(down, run); } else run = 0; prev = r.edge; } return down; };
const rowsOf = (A, B, k0 = KP + 4) => { const rows = []; for (let k = k0; k < A.length; k++) { const o = ov(A[k], B[k]); rows.push(flashy(o) ? { k, flash: true } : { k, ...seg(o, 0, N - 1) }); } return rows; };
// ---- baselines at the wire (NEW build, no punch)
const B0 = await cap(fr(NEW, 'base song0')), B1 = await cap(fr(NEW, 'base song1')), O0 = await cap(fr(OLD, 'base song0')), O1 = await cap(fr(OLD, 'base song1'));
check(B0.every((f, k) => f.every((v, i) => v === O0[k][i])) && B1.every((f, k) => f.every((v, i) => v === O1[k][i])), 'W4: the no-punch baselines (with and without a song) arrive byte-identical OLD vs NEW');
// ---- W1 / W2
const ONLY = process.env.WIRE_ONLY;
for (const song of ONLY ? [] : [false, true]) {
  const base = song ? B1 : B0, obase = song ? O1 : O0; let wH = 0, wW = 0, wP = 0, frames = 99;
  for (const p of [40, 55, 69, 70, 71, 80, 90, 100]) {
    const A = await cap(fr(NEW, `off p${p} s${+song}`)), R = await cap(fr(OLD, `beat60 p${p} s${+song}`)); const rows = [];
    for (let k = KP; k < A.length; k++) { const a = ov(A[k], base[k]), r = ov(R[k], obase[k]); if (flashy(a) || flashy(r)) continue; const sa = seg(a, 0, N - 1), sr = seg(r, 95, 179); if (!sr.cnt || sa.head > 82.6) continue; let prof = 0; for (let i = 0; i <= 84; i++) prof = Math.max(prof, Math.abs(a[i] - r[179 - i])); rows.push({ dH: Math.abs(sa.head - (179 - sr.head)), dW: Math.abs(sa.cnt - sr.cnt), prof }); }
    frames = Math.min(frames, rows.length); wH = Math.max(wH, ...rows.map((r) => r.dH)); wW = Math.max(wW, ...rows.map((r) => r.dW)); wP = Math.max(wP, ...rows.map((r) => r.prof));
  }
  if (!song) { check(frames >= 6, `W1: >= 6 ring frames per power are compared at the wire (min ${frames})`); check(wH <= 1.5, `W1: head equals the OLD descending ring mirrored on every wire frame, 8 powers (worst ${wH.toFixed(2)} LED)`); check(wW <= 1, `W1: lit width equal (worst ${wW})`); check(wP <= 30, `W1: profile equal within dither (worst ${wP} levels)`); }
  else { check(frames >= 6 && wH <= 1.5, `W2: with a song, head follows the mirrored old path on every wire frame (worst ${wH.toFixed(2)} LED, min frames ${frames}); width diff ${wW}, profile diff ${wP} are informational`); }
}
// ---- W3
let n3 = 0, worstDown = 0, shown = 0;
for (const song of [false, true]) for (const p of [40, 55, 70, 90, 100]) for (const beatdef of [false, true]) { const A = await cap(fr(NEW, `${beatdef ? 'beatdef' : 'off'} p${p} s${+song}`)); const rr = rowsOf(A, song ? B1 : B0), d = travel(rr); if (d && !shown++) console.log(`  [debug] edge/head per frame, ${beatdef ? 'beatdef' : 'off'} p${p} song ${song}: ${seqOf(rr)}`); worstDown = Math.max(worstDown, d); n3++; }
check(worstDown === 0, `W3: ${n3} single punches (powers 40..100, with/without song, on/off beat) travel down on no wire frame (longest run ${worstDown})`);
{ const A = await cap(fr(OLD, 'beat60 p90 s0')); const d = travel(rowsOf(A, O0)); check(d > 0, `W3 sensitivity: the detector DOES flag the old descending ring (OLD build, beat window 60, power 90: travel-down run ${d})`); }
for (const n of ['two 150 off 55+90', 'two 150 off 90+90', 'two 150 off 30+90', 'two 150 off 90+30', 'burst3 150', 'burst6 nocombo', 'burst8 nocombo 100']) { const A = await cap(fr(NEW, n)); const rr = rowsOf(A, B0), d = travel(rr); check(d === 0, `W3: ${n}: no downward travel at the wire (top-edge run ${d})`); if (d) console.log('  [debug] ' + seqOf(rr)); }
for (const n of ['two 150 song 55+90', 'two 150 song on-beat 90+90']) { const A = await cap(fr(NEW, n)); const d = travel(rowsOf(A, B1)); check(d === 0, `W3: ${n}: no downward travel at the wire (${d})`); }
// ---- W4
for (const n of ['idle moment', 'warming ramp+end seq', 'fight nopunch song', 'cooldown', 'finale', 'fight start explosion', 'punch in warming']) {
  const a = await cap(fr(OLD, n)), b = await cap(fr(NEW, n)); const same = a.every((f, k) => f.every((v, i) => v === b[k][i])); const lit = b.some((f) => f.some((v) => v));
  check(same && lit, `W4: "${n}" arrives at the sink byte-identical OLD vs NEW (${b.length} frames, ${lit ? 'lit' : 'ALL BLACK'})`);
}
console.log(bad ? `${bad} FAILED` : 'all ok'); done(bad ? 1 : 0);
