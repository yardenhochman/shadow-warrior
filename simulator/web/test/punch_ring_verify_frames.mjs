// Independent verifier of "the rising punch ring is the old descending ring mirrored" (Yarden 9.12, cdf74e5), at the byte level of the strip frames the page hands to the bridge
// (BrainLeds.render -> live.js stripFrame, the exact bytes that go over the websocket), as a DIFFERENTIAL between two builds of simulator/web/js: the OLD one (git BASE, default 5895414, the
// build before the change) and the NEW one (this checkout). Nothing live is touched: no bridge, no ports, no audio; run in two child processes so each build has its own wasm instance.
//   node simulator/web/test/punch_ring_verify_frames.mjs [BASE commit]
// Checks (each prints ok/FAIL):
//   A  the reference: the OLD build with the beat window 60 (the beat kind, its upper ring is the old descending ring) renders byte-identically on the NEW build with window 60 (the beat kind is unchanged);
//   B  every power 5..100 step 5, with and without a song, on and off the beat: the NEW off-beat ring (LEDs 0..84, overlay over the same run without the punch) equals the OLD descending ring
//      mirrored (LED i <-> 179-i, OLD on-beat run, window 60), within dither, on every frame; no frame's ring head moves down (> 3 LED) at any power;
//   C  frames without a punch (IDLE moment, WARMING/SHOUT ramp to the full bar + the end sequence, FIGHT with and without a song, COOLDOWN, finale) are byte-identical OLD vs NEW; the SHOUT end sequence
//      lengths (fireball 0.37 s, fireworks 1.25 s) are the defaults of both builds;
//   D  a punch changes only the ring: for a weak punch and for the first 90 ms of every punch (the flash) the frames are byte-identical OLD vs NEW; the beat kind is identical for the whole run;
//   E  two punches 150 ms apart (and a burst of 3), a punch on the last FIGHT frame, a punch in WARMING / COOLDOWN (draws nothing), a punch then IDLE: no downward travel, nothing after the state change;
// A bug this still misses: what the real WLED / LED colour order does with the bytes (physical strip layout), and the page's real frame pacing under load (frames here are rendered at a fixed 30 fps).
import fs from 'node:fs'; import path from 'node:path'; import os from 'node:os'; import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
const HERE = path.dirname(fileURLToPath(import.meta.url)), ROOT = path.join(HERE, '../../..');
const N = 180, DT = 1 / 30;
const mode = process.argv[2] === '--child';

if (mode) {
  // ---------- child: run every scenario on the build at webroot argv[3], write frames to argv[4]
  const web = process.argv[3], outFile = process.argv[4];
  let seed = 12345; Math.random = () => { seed = (seed * 1103515245 + 12345) >>> 0; return seed / 4294967296; };
  let clk = 100000; Object.defineProperty(performance, 'now', { value: () => clk, configurable: true });
  const dir = path.join(web, 'js/led-wasm');
  const w = await import(pathToFileURL(path.join(dir, 'shadow_warrior_led_wasm.js')));
  w.initSync({ module: fs.readFileSync(path.join(dir, 'shadow_warrior_led_wasm_bg.wasm')) });
  globalThis.fetch = async (u) => { const s = String(u); if (s.startsWith('file:')) return new Response(fs.readFileSync(new URL(s)), { headers: { 'content-type': 'application/wasm' } }); throw new Error('no network'); };
  globalThis.location = { search: '', hash: '', href: 'http://x/', host: 'x', protocol: 'http:' };
  const imp = (f) => import(pathToFileURL(path.join(web, 'js', f)));
  const { BrainLeds } = await imp('brainleds.js'); const { ArenaState } = await imp('state_machine.js'); const { scorePunch } = await imp('scoring.js'); const { defaults } = await imp('config.js'); const { stripFrame } = await imp('live.js');
  const beats = JSON.parse(fs.readFileSync(path.join(ROOT, 'music/beats.json'), 'utf8')), file = Object.keys(beats)[0];
  const cfg0 = defaults();
  const SPEC = JSON.parse(fs.readFileSync(process.argv[5], 'utf8'));
  const out = {};
  const S = ArenaState;
  function run(sc) {
    const b = new BrainLeds({ ...cfg0 }); b.pin = 'inferno'; b.gate.fightstart = !!sc.fightstart; b.moments = !!sc.moments;
    b.enter(sc.start === 'idle' ? S.Idle : sc.start === 'warming' ? S.Warming : S.Fight, N);
    if (!sc.song) b.beatOn = false; else { b.beatGrids = beats; b.music = () => ({ file, t: 20 + b.__t }); }
    if (sc.win != null && b.r) b.r.set_punch_param('v2_beat_win', sc.win);
    for (const [k2, v2] of sc.params ?? []) b.r.set_punch_param(k2, v2);
    const rig = { n: N, cols: Array.from({ length: 5 }, () => new Float32Array(N * 3)) }, frames = [];
    b.__t = 0; const total = Math.round(sc.secs / DT);
    for (let k = 1; k <= total; k++) {
      b.__t += DT; clk += DT * 1000;
      for (const [fk, st] of sc.states ?? []) if (fk === k) { b.enter(st === 'cooldown' ? S.Cooldown : st === 'idle' ? S.Idle : st === 'fight' ? S.Fight : S.Warming, N); if (sc.win != null && b.r) b.r.set_punch_param('v2_beat_win', sc.win); }
      for (const [ms, power, o] of sc.punches ?? []) if (Math.round(ms / 1000 / DT) + 1 === k) { b.beatDistanceMs = o?.beat ? () => 10 : () => 400; b.punch(power, scorePunch(cfg0, power, 1)); }
      if (sc.victory === k) b.victory(N);
      if (sc.open === k) b.open(N);
      const en = sc.energyRamp ? Math.min(1000, Math.max(0, (k - sc.energyRamp[0]) / (sc.energyRamp[1] - sc.energyRamp[0]) * 1000)) : sc.energyFlat ?? 0;
      if (!b.render(DT, rig, en, 1000)) { // COOLDOWN / IDLE without a moment: the engine (main.js) draws the cooldown fire / idle glow itself, not the punch renderer
        if (b.state === S.Cooldown) { const p = Math.min(1, (k - (sc.cdFrom ?? 0)) / 90); if (!b.cooldownFrame(rig, p, p * 30)) for (const c of rig.cols) c.fill(0); } else for (const c of rig.cols) c.fill(0);
      }
      const f = new Uint8Array(N * 3); stripFrame(rig, N, false, f, 'one', null); frames.push(Buffer.from(f).toString('base64'));
    }
    return frames;
  }
  for (const [name, sc] of Object.entries(SPEC)) {
    seed = 12345; clk = 100000; out[name] = run(sc);
  }
  // the SHOUT end sequence lengths of this build
  const P = Object.fromEntries(w.shout_fx_defaults().map((kv) => { const i = kv.indexOf('='); const v = kv.slice(i + 1); return [kv.slice(0, i), v.startsWith('#') ? v : Number(v)]; }));
  out.__shout = { fireSec: P.fireSec, fwSec: P.fwSec, mushSec: P.mushSec, end: w.shout_end_sec([], [], true) };
  fs.writeFileSync(outFile, JSON.stringify(out)); process.exit(0);
}

// ---------- parent
const BASE = process.argv[2] || '5895414';
const scratch = fs.mkdtempSync(path.join(process.env.PUNCH_VERIFY_SCRATCH || os.tmpdir(), 'ringverify-'));
const oldWeb = path.join(scratch, 'old'); fs.mkdirSync(oldWeb, { recursive: true });
execFileSync('sh', ['-c', `git archive ${BASE} simulator/web/js | tar -x -C ${oldWeb} --strip-components=2`], { cwd: ROOT });
fs.copyFileSync(path.join(ROOT, 'simulator/web/picks.json'), path.join(oldWeb, 'picks.json'));
const newWeb = process.env.PUNCH_VERIFY_NEW_WEB || path.join(ROOT, 'simulator/web'); // PUNCH_VERIFY_NEW_WEB: a build to test instead of this checkout (red/green: point it at the BASE build and the checks must fail)
let bad = 0; const check = (ok, m) => { if (!ok) bad++; console.log((ok ? 'ok   ' : 'FAIL ') + m); };

const POW = []; for (let p = 5; p <= 100; p += 5) POW.push(p); POW.push(1, 33, 69, 70, 71, 99);
const SECS = 2.0, T0 = 300;
const spec = {};
const add = (n, sc) => { spec[n] = { secs: SECS, ...sc }; };
const sweep = [];
for (const p of POW) for (const song of [false, true]) {
  add(`base song${+song}`, { song });                                         // no punch
  add(`off p${p} s${+song}`, { song, punches: [[T0, p, { beat: false }]] });  // default window (0)
  add(`beat60 p${p} s${+song}`, { song, win: 60, punches: [[T0, p, { beat: true }]] });  // the beat kind (old descending ring)
  add(`beatdef p${p} s${+song}`, { song, punches: [[T0, p, { beat: true }]] });  // on the beat, default window (0): a normal punch
  sweep.push([p, song]);
}
// C: no punch states
add('idle moment', { start: 'idle', moments: true, secs: 3 });
add('idle plain', { start: 'idle', moments: false, secs: 1 });
add('warming ramp+end seq', { start: 'warming', secs: 11, energyRamp: [10, 130] });         // SHOUT bar filling, then the end sequence (blackouts, fireball, mushroom, fireworks)
add('warming flat', { start: 'warming', secs: 3, energyFlat: 300 });
add('fight nopunch', { secs: 3 }); add('fight nopunch song', { secs: 3, song: true });
add('cooldown', { start: 'fight', secs: 2, states: [[20, 'cooldown']], cdFrom: 20 });
add('cooldown song', { start: 'fight', secs: 2, song: true, states: [[20, 'cooldown']], cdFrom: 20 });
add('finale', { secs: 3, moments: true, victory: 5, song: true });
add('fight start explosion', { secs: 3, fightstart: true, open: 1, moments: true, song: true });
add('fight start explosion nosong', { secs: 3, fightstart: true, open: 1, moments: true });
add('fight->idle', { start: 'fight', secs: 2, states: [[20, 'idle']], moments: true });
// D/E
add('punch in warming', { start: 'warming', secs: 3, punches: [[300, 90], [450, 55]], energyFlat: 300 });
add('punch in cooldown', { start: 'fight', secs: 2.5, states: [[10, 'cooldown']], cdFrom: 10, punches: [[500, 90], [700, 55]] });
add('cooldown base10', { start: 'fight', secs: 2.5, states: [[10, 'cooldown']], cdFrom: 10 });
add('two 150 off 55+90', { punches: [[300, 55, { beat: false }], [450, 90, { beat: false }]], secs: 2.8 });
add('two 150 off 90+90', { punches: [[300, 90, { beat: false }], [450, 90, { beat: false }]], secs: 2.8 });
add('two 150 off 30+90', { punches: [[300, 30, { beat: false }], [450, 90, { beat: false }]], secs: 2.8 });
add('two 150 off 90+30', { punches: [[300, 90, { beat: false }], [450, 30, { beat: false }]], secs: 2.8 });
add('two 150 song 55+90', { song: true, punches: [[300, 55, { beat: false }], [450, 90, { beat: false }]], secs: 2.8 });
add('two 150 song on-beat 90+90', { song: true, punches: [[300, 90, { beat: true }], [450, 90, { beat: true }]], secs: 2.8 });
add('burst3 150', { punches: [[300, 60], [450, 70], [600, 90]], secs: 2.8 });
add('burst6 nocombo', { params: [['v2_combo_n', 12]], punches: [[300, 60], [450, 70], [600, 90], [750, 50], [900, 90], [1050, 90]], secs: 3.2 });
add('burst8 nocombo 100', { params: [['v2_combo_n', 12]], punches: [0, 1, 2, 3, 4, 5, 6, 7].map((i) => [300 + 100 * i, [60, 90, 45, 100, 70, 55, 90, 80][i]]), secs: 3.2 });
add('combo5', { punches: [0, 1, 2, 3, 4].map((i) => [300 + 900 * i, 90]), secs: 5.5 });
add('combo4', { punches: [0, 1, 2, 3].map((i) => [300 + 900 * i, 90]), secs: 5.5 });
add('burst6 150', { punches: [[300, 60], [450, 70], [600, 90], [750, 50], [900, 90], [1050, 90]], secs: 3.2 });
add('end-of-fight p90', { start: 'fight', secs: 1.5, states: [[19, 'cooldown']], cdFrom: 19, punches: [[T0, 90]], song: true });   // the punch lands on frame 11, COOLDOWN on 19
add('end-of-fight base', { start: 'fight', secs: 1.5, states: [[19, 'cooldown']], cdFrom: 19, song: true });
const endK = 25;
add('last-frame base', { start: 'fight', secs: 1.5, states: [[endK + 1, 'cooldown']], cdFrom: endK + 1 });
add('last-frame p90', { start: 'fight', secs: 1.5, states: [[endK + 1, 'cooldown']], cdFrom: endK + 1, punches: [[(endK - 1) * DT * 1000, 90]] });
add('idle base14', { start: 'fight', secs: 1.5, states: [[14, 'idle']], moments: true });
add('punch then idle p90', { start: 'fight', secs: 1.5, states: [[14, 'idle']], punches: [[300, 90]], moments: true });
fs.writeFileSync(path.join(scratch, 'spec.json'), JSON.stringify(spec));
const runBuild = (web, name) => { const o = path.join(scratch, name + '.json'); execFileSync(process.execPath, [fileURLToPath(import.meta.url), '--child', web, o, path.join(scratch, 'spec.json')], { cwd: scratch, stdio: ['ignore', 'inherit', 'inherit'], maxBuffer: 1 << 28 }); return JSON.parse(fs.readFileSync(o, 'utf8')); };
const dec = (b) => Uint8Array.from(Buffer.from(b, 'base64'));
const OLD = runBuild(oldWeb, 'old'), NEW = runBuild(newWeb, 'new'), NEW2 = runBuild(newWeb, 'new2');
const fr = (R, n) => R[n].map(dec);
const eq = (a, b) => a.length === b.length && a.every((f, k) => f.every((v, i) => v === b[k][i]));
const firstDiff = (a, b) => { for (let k = 0; k < a.length; k++) for (let i = 0; i < a[k].length; i++) if (a[k][i] !== b[k][i]) return `frame ${k} byte ${i} (LED ${i / 3 | 0}): ${a[k][i]} vs ${b[k][i]}`; return 'none'; };
check(eq(fr(NEW, 'fight nopunch'), fr(NEW2, 'fight nopunch')) && eq(fr(NEW, 'off p90 s1'), fr(NEW2, 'off p90 s1')), 'control: two runs of the same build are byte-identical (the harness is deterministic)');
// ----- A
for (const [p, song] of sweep) { const n = `beat60 p${p} s${+song}`; if (!eq(fr(OLD, n), fr(NEW, n))) check(false, `A: the beat kind differs OLD vs NEW at power ${p} song ${song}: ${firstDiff(fr(OLD, n), fr(NEW, n))}`); }
check(!bad, `A: the beat kind (window 60, on the beat) is byte-identical OLD vs NEW for ${sweep.length} power/song combos`);
// ----- B
const lum = (f, i) => Math.max(f[i * 3], f[i * 3 + 1], f[i * 3 + 2]);
const white = (f, i) => { const hi = lum(f, i), lo = Math.min(f[i * 3], f[i * 3 + 1], f[i * 3 + 2]); return hi >= 40 && lo >= 0.55 * hi; };
const ov = (f, g) => { const o = new Array(N).fill(0); for (let i = 0; i < N; i++) if (white(f, i) && (!white(g, i) || lum(f, i) > lum(g, i) + 40)) o[i] = lum(f, i) - Math.min(lum(g, i), 40); return o; };
const flashy = (o) => o.filter((v) => v > 25).length >= 0.9 * N;
const seg = (o, lo, hi) => { let cnt = 0, ms = 0, mm = 0, mx = 0; for (let i = lo; i <= hi; i++) if (o[i] > 25) { cnt++; mx = Math.max(mx, o[i]); } for (let i = lo; i <= hi; i++) if (o[i] >= 0.8 * mx && mx > 0) { ms += o[i] * i; mm += o[i]; } return { cnt, head: mm ? ms / mm : -1, mx }; };
const KP = Math.round(T0 / 1000 / DT) + 1;
let songProf = 0, fullN = 99; const weakCells = []; let worstH = 0, worstW = 0, worstP = 0, minFrames = 99, downMax = 0, cells = 0, topMax = 0;
const detail = [];
for (const [p, song] of sweep) {
  const base = fr(NEW, `base song${+song}`), obase = fr(OLD, `base song${+song}`);
  const A = fr(NEW, `off p${p} s${+song}`), Bf = fr(NEW, `beatdef p${p} s${+song}`), R = fr(OLD, `beat60 p${p} s${+song}`);
  check_same: if (!eq(A, Bf)) { check(false, `B: default window: an on-beat punch differs from an off-beat one at power ${p} song ${song} (${firstDiff(A, Bf)})`); }
  const rows = [], newOnly = [];
  for (let k = KP; k < A.length; k++) { const a = ov(A[k], base[k]), r = ov(R[k], obase[k]); if (flashy(a) || flashy(r)) continue; const sa = seg(a, 0, N - 1), sr = seg(r, 95, 179); if (sa.cnt) newOnly.push(k);
    if (!sr.cnt && !(sa.cnt && sa.head < 85)) continue; let prof = 0; for (let i = 0; i <= 84; i++) prof = Math.max(prof, Math.abs(a[i] - r[179 - i])); rows.push({ k, sa, sr, prof }); }
  if (!newOnly.length) { if (!eq(A, fr(OLD, `off p${p} s${+song}`))) check(false, `B: power ${p} song ${song}: no ring in the NEW run but it differs from OLD`); weakCells.push(p + (song ? 's' : '')); continue; }
  const dbg = rows.map((r) => `${r.k}:${r.sa.head.toFixed(1)}w${r.sa.cnt}|${(179 - r.sr.head).toFixed(1)}w${r.sr.cnt}p${r.prof}`);
  const full = rows.filter((r) => r.sa.head <= 82.6); const dH = Math.max(...full.map((r) => (!r.sa.cnt || !r.sr.cnt) ? 999 : Math.abs(r.sa.head - (179 - r.sr.head))), 0), dW = song ? 0 : Math.max(...full.map((r) => Math.abs(r.sa.cnt - r.sr.cnt)), 0), dP = song ? 0 : Math.max(...rows.map((r) => r.prof), 0); const dPsong = song ? Math.max(...rows.map((r) => r.prof), 0) : 0; if (song) songProf = Math.max(songProf, dPsong); fullN = Math.min(fullN, full.length);
  if ((p === 55 || p === 95) && song || (p === 90 && !song)) console.log(`  [debug p${p}] frame:newHead w | oldMirroredHead w profDiff -> ${dbg.join(' ')}`);
  let run = 0, down = 0, prev = null, top = 0; for (const r of rows) { const h = r.sa.head; if (r.sa.cnt) { top = Math.max(top, h); if (prev != null && h < prev - 3) { run++; down = Math.max(down, run); } else run = 0; prev = h; } }
  worstH = Math.max(worstH, dH); worstW = Math.max(worstW, dW); worstP = Math.max(worstP, dP); minFrames = Math.min(minFrames, rows.length);
  downMax = Math.max(downMax, down); topMax = Math.max(topMax, top); cells++;
  detail.push(`p${p}${song ? 's' : ''}:${rows.length}f/h${dH.toFixed(1)}/w${dW}/pr${dP}${down ? '/DOWN' + down : ''}`);
}
console.log('  per cell (ring frames / worst head diff / width diff / profile diff): ' + detail.join(' '));
check(worstH <= 1.5, `B: ring head equals the OLD descending ring mirrored on every frame, ${cells} power/song cells (worst ${worstH.toFixed(2)} LED)`);
check(worstW <= 1, `B: lit width equal, no song (worst ${worstW} LED); with a song the white-overlay detector sees a different dance under the mirrored half of the strip, so widths there are informational`);
check(worstP <= 30, `B: LED profile (LEDs 0..84, no song) equal within dither (worst ${worstP} levels); with a song the dance kick of the beat kind differs from a medium punch's so the profile is informational only (worst ${songProf})`);
check(fullN >= 6, `B: at least ${fullN} frames per cell are compared for head/width`);
check(downMax === 0, `B: no frame's ring head moves down at any power, with/without song (longest run ${downMax}); highest head ever ${topMax.toFixed(1)} (<= 92 = the middle)`);
check(topMax <= 92, `B: the ring never goes above the middle of the strip (top ${topMax.toFixed(1)})`);
console.log(`  min ring frames over powers that show a ring: ${minFrames}; cells with NO ring (weak punches, as before): ${weakCells.join(' ')}`);
// ring contrast over the dance (informational, the bug the mirror test cannot see): per frame, max over the ring LEDs of (frame - same run without the punch) on the luminance at the ring head
for (const p of [55, 90]) {
  const base = fr(NEW, 'base song1'), obase = fr(OLD, 'base song1'); const nu = fr(NEW, `off p${p} s1`), oldRise = fr(OLD, `off p${p} s1`), oldDesc = fr(OLD, `beat60 p${p} s1`);
  const contrast = (F, B, dir) => { const o = []; for (let k = KP + 3; k < KP + 11; k++) { let m = 0; for (let i = 0; i < N; i++) m = Math.max(m, (dir < 0 ? (i >= 95) : (i <= 84)) ? lum(F[k], i) - lum(B[k], i) : 0); o.push(m); } return o; };
  console.log(`  [info] ring contrast over a song, power ${p}, frames 3..10 after the flash (max luminance added over the dance): NEW rising ${contrast(nu, base, 1).join(' ')} | OLD rising ${contrast(oldRise, obase, 1).join(' ')} | OLD descending (top half) ${contrast(oldDesc, obase, -1).join(' ')}`);
}
// superposition: a burst of punches is the clamped sum of the single punches' rings (each is verified to only rise), outside the flash frames
{
  const singles = {}; const single = (pw) => singles[pw] ??= fr(NEW, `off p${pw} s0`);
  for (const [n, list] of [['two 150 off 55+90', [[300, 55], [450, 90]]], ['two 150 off 90+90', [[300, 90], [450, 90]]], ['two 150 off 30+90', [[300, 30], [450, 90]]], ['burst3 150', [[300, 60], [450, 70], [600, 90]]], ['burst6 nocombo', [[300, 60], [450, 70], [600, 90], [750, 50], [900, 90], [1050, 90]]], ['burst8 nocombo 100', [0, 1, 2, 3, 4, 5, 6, 7].map((i) => [300 + 100 * i, [60, 90, 45, 100, 70, 55, 90, 80][i]])]]) {
    const A = fr(NEW, n); let worst = 0, cmp = 0, bad2 = '';
    for (let k = KP; k < A.length; k++) { if (flashy(ov(A[k], A[0]))) continue; let anyFlashSingle = false; const pred = new Array(N * 3).fill(0);
      for (const [ms, pw] of list) { const kk = k - Math.round((ms - T0) / 1000 / DT); if (kk < 0) continue; const f = single(pw)[kk]; if (!f) continue; if (flashy(ov(f, single(pw)[0]))) anyFlashSingle = true; for (let i = 0; i < N * 3; i++) pred[i] += f[i]; }
      if (anyFlashSingle) continue; cmp++; let d = 0; for (let i = 0; i < N * 3; i++) d = Math.max(d, Math.abs(Math.min(255, pred[i]) - A[k][i])); if (d > worst) { worst = d; bad2 = `frame ${k}`; } }
    check(worst <= 40, `E: ${n}: the frames are the clamped sum of the single punches' frames (${cmp} non-flash frames compared, worst byte diff ${worst} at ${bad2 || '-'}): each ring rises on its own, overlap only adds`);
  }
}
// ----- C
for (const n of ['idle moment', 'idle plain', 'warming ramp+end seq', 'warming flat', 'fight nopunch', 'fight nopunch song', 'cooldown', 'cooldown song', 'finale', 'fight start explosion', 'fight start explosion nosong', 'fight->idle']) {
  const a = fr(OLD, n), b = fr(NEW, n); const same = eq(a, b); const lit = a.some((f) => f.some((v) => v)); check(same, `C: "${n}" byte-identical OLD vs NEW (${a.length} frames, ${lit ? 'non-black' : 'ALL BLACK: scenario proves nothing'}${same ? '' : '; ' + firstDiff(a, b)})`); if (!lit && !['idle plain', 'fight nopunch'].includes(n)) bad++; // those two are dark by design (no idle glow without moments, no dance without a song)
}
check(JSON.stringify(OLD.__shout) === JSON.stringify(NEW.__shout) && NEW.__shout.fireSec === 0.37 && NEW.__shout.fwSec === 1.25, `C: SHOUT end sequence defaults OLD==NEW: ${JSON.stringify(NEW.__shout)} (fireball 0.37 s, fireworks 1.25 s)`);
{ // the warming scenario really contains the end sequence: a frame with a bright red/orange fireball and a long run of non-black
  const f = fr(NEW, 'warming ramp+end seq'); const lit = f.map((x) => x.some((v) => v > 0)); console.log(`  warming ramp scenario: ${f.length} frames, ${lit.filter(Boolean).length} lit, peak byte ${Math.max(...f.map((x) => Math.max(...x)))}`); }
// ----- D
let dBad1 = 0, dBad2 = 0;
for (const [p, song] of sweep) { // flash window: the first frames after the punch are identical OLD vs NEW (hold 60 + fade 30 ms = 3 frames at 30 fps)
  const a = fr(OLD, `off p${p} s${+song}`), b = fr(NEW, `off p${p} s${+song}`); const upto = KP + 2;
  for (let k = 0; k < Math.min(upto, a.length); k++) if (!a[k].every((v, i) => v === b[k][i])) { dBad1++; check(false, `D: power ${p} song ${song}: frame ${k} (<= flash) differs OLD vs NEW: ${firstDiff([a[k]], [b[k]])}`); break; }
}
check(!dBad1, 'D: the punch flash window (first 3 frames) is byte-identical OLD vs NEW at every power');
for (const [p, song] of sweep) { const n = `off p${p} s${+song}`; const a = fr(OLD, n), b = fr(NEW, n), base = fr(NEW, `base song${+song}`);
  // late frames (the ring and its fade are over: 0.3 s ring + 0.14 s fade + 0.3 s kick + margin) must be the same as OLD
  const late = Math.round(1.2 / DT); for (let k = late; k < a.length; k++) if (!a[k].every((v, i) => v === b[k][i])) { dBad2++; check(false, `D: power ${p} song ${song}: frame ${k} (1.2 s after the punch) still differs OLD vs NEW`); break; } }
check(!dBad2, 'D: frames 1.2 s after any punch are byte-identical OLD vs NEW (no lingering state)');
// weak punch: no ring in either build => whole run identical
for (const p of [1, 5, 10]) for (const song of [false, true]) { const n = `off p${p} s${+song}`; const a = fr(OLD, n), b = fr(NEW, n); const lit = a.some((f, k) => f.some((v, i) => v !== fr(OLD, `base song${+song}`)[k][i])); check(eq(a, b), `D: weak punch power ${p} song ${song} (visible vs no-punch: ${lit}) byte-identical OLD vs NEW${eq(a, b) ? '' : ': ' + firstDiff(a, b)}`); }
// ----- E
const trackRows = (A, base, k0) => { const rows = []; for (let k = k0; k < A.length; k++) { const a = ov(A[k], base[k]); if (flashy(a)) { rows.push({ k, flash: true }); continue; } const s = seg(a, 0, N - 1); let edge = -1; for (let i = 0; i < N; i++) if (a[i] > 25) edge = i; rows.push({ k, ...s, edge }); } return rows; };
const travel = (rows, key = 'head') => { let run = 0, down = 0, prev = null; for (const r of rows) { if (r.flash || !r.cnt) { prev = null; run = 0; continue; } if (prev != null && r[key] < prev - 3) { run++; down = Math.max(down, run); } else run = 0; prev = r[key]; } return down; };
for (const n of ['two 150 off 55+90', 'two 150 off 90+90', 'two 150 off 30+90', 'two 150 off 90+30', 'burst3 150', 'burst6 nocombo', 'burst8 nocombo 100']) {
  const base = fr(NEW, 'base song0'); const A = fr(NEW, n); const rows = trackRows(A, base, KP); const d = travel(rows, 'edge'), dc = travel(rows, 'head');
  const flashes = rows.filter((r) => r.flash).map((r) => r.k).join(',');
  check(d === 0 && dc < 2, `E: ${n}: no downward travel (top-edge run ${d}, brightness-centre run ${dc} - a single-frame dip is a second ring starting at the bottom); whole-strip flash frames at ${flashes}; ring heads ${rows.filter((r) => !r.flash && r.cnt).map((r) => r.head.toFixed(0)).join(' ')}`);
}
for (const n of ['two 150 song 55+90', 'two 150 song on-beat 90+90']) { const base = fr(NEW, 'base song1'), A = fr(NEW, n), d = travel(trackRows(A, base, KP), 'edge'); check(d === 0, `E: ${n}: no downward travel of the top edge (${d})`); }
{ const a = fr(NEW, 'punch in warming'), base = fr(NEW, 'warming flat'); check(a.length === base.length && eq(a, base) && base.some((f) => f.some((v) => v)), `E: a punch during WARMING draws nothing (frames equal the no-punch run, ${a.length} frames)`); }
{ const a = fr(NEW, 'punch in cooldown'), o = fr(OLD, 'punch in cooldown'), base = fr(NEW, 'cooldown base10'); check(eq(a, base) && eq(a, o) && a.some((f) => f.some((v) => v)), `E: a punch during COOLDOWN draws nothing: frames equal the no-punch cooldown run and OLD (${a.length} frames, lit ${a.filter((f) => f.some((v) => v)).length})`); }
for (const [n, bn, from] of [['last-frame p90', 'last-frame base', endK], ['end-of-fight p90', 'end-of-fight base', 19]]) {
  const a = fr(NEW, n), o = fr(OLD, n), base = fr(NEW, bn);
  check(eq(a.slice(from), base.slice(from)) && eq(a.slice(from), o.slice(from)) && a.slice(from).some((f) => f.some((v) => v)), `E: ${n}: from the first COOLDOWN frame (${from}) the frames equal the no-punch run and OLD (${a.length - from} frames, lit ${a.slice(from).filter((f) => f.some((v) => v)).length}): no ring or flash leaks into COOLDOWN`);
  check(eq(a.slice(0, KP + 2), o.slice(0, KP + 2)), `E: ${n}: frames up to the flash end identical OLD vs NEW`);
}
{ const a = fr(NEW, 'punch then idle p90'), o = fr(OLD, 'punch then idle p90'), base = fr(NEW, 'idle base14'); check(eq(a.slice(14), base.slice(14)) && eq(a.slice(14), o.slice(14)) && base.slice(14).some((f) => f.some((v) => v)), 'E: a punch then IDLE: from the IDLE frame on, equal to the no-punch run and OLD (nothing leaks into idle)'); }
{ // the streak's 5th punch is the combo wave (scene colour, LED 0 -> top, no white): unchanged by the ring change, and it only rises
  const c5 = fr(NEW, 'combo5'), c4 = fr(NEW, 'combo4'), o5 = fr(OLD, 'combo5'); const k5 = Math.round(3900 / 1000 / DT) + 1;
  check(eq(c5.slice(k5), o5.slice(k5)), 'E: the combo wave (5th punch of a streak) is byte-identical OLD vs NEW from its start');
  const cen = []; for (let k = k5; k < k5 + 18; k++) { let sm = 0, mm = 0; for (let i = 0; i < N; i++) { const d = Math.abs(lum(c5[k], i) - lum(c4[k], i)); sm += d * i; mm += d; } cen.push(mm > 30 ? sm / mm : null); }
  let ok = true, prev = -1; for (const c of cen) if (c != null) { if (c < prev - 3) ok = false; prev = Math.max(prev, c); }
  check(ok && cen.filter((c) => c != null).length >= 6, `E: the combo wave only rises (diff centre per frame: ${cen.map((c) => c == null ? '-' : c.toFixed(0)).join(' ')})`);
  const burstBad = fr(NEW, 'burst6 150'); console.log(`  [info] burst6 at the default combo_n 5: the 5th punch is a combo wave, so the sum-of-rings check uses the no-combo burst (${burstBad.length} frames)`);
}
if (process.env.PUNCH_VERIFY_DUMP) { fs.mkdirSync(process.env.PUNCH_VERIFY_DUMP, { recursive: true }); for (const f of ['old.json', 'new.json']) fs.copyFileSync(path.join(scratch, f), path.join(process.env.PUNCH_VERIFY_DUMP, f)); } // the wire test (punch_ring_verify_wire.mjs) plays these frames through a scratch bridge
fs.rmSync(scratch, { recursive: true, force: true });
console.log(bad ? `${bad} FAILED` : 'all ok'); process.exit(bad ? 1 : 0);
