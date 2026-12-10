// Independent verifier, second round of 9.12 (b440faa, the dance rests at 80 % on the STRIP = per-LED max over the five columns): a wide sweep, frame level, NEW checkout vs BASE (1c2bb39).
//   node simulator/web/test/verify_9dec_sweep.mjs [--wire] [--quick]     env: SWEEP_BASE=<commit> (default 1c2bb39), SWEEP_SONGS=01,13 (file prefixes), SWEEP_DRUMS=0,1 (the non-default modes: informational,
//   the 'median peak >= 0.93' line reads 0.928 there; since the 9.12 third round that line is 'median peak - the punch's ring level >= -0.02', the level being the dance height)
// Frame level: 10 songs x (loudest 8 s, quietest 8 s, the 25 % mark) = 30 song positions x drum_hits 2 (instruments, the engine's default) and 3 x punches every 0.15/0.2/0.3/0.6 s at power 30/60/100 (12 scenarios):
// 720 punching runs per build, punches from 0 to 8 s, measured 3..8 s (5 s of continuous punching, longer than verify_9dec_frames.mjs's 3 s), through the sim's real BrainLeds and live.js stripFrame (layout 'one').
// Per run: strip dance height (top LED with >= half of the dance's peak light), longest run above 0.85, the dance light's top LED (>= 15 % lit share and longest lit run), the FINAL strip frame's top LEDs
// (what the physical strip gets before gamma: share of frames with the top LED >= 15 % / >= 50 %), longest stretch with >= 95 % of the LEDs lit, peak.
// --wire: the NEW frames of 15 positions (drums 2: three scenarios, drums 3: one) go through a SCRATCH bridge (port 18863, own state dir, --no-picks-commit, --wled 127.0.0.1 -> UDP sink 127.0.0.1:21324);
// measured on the bytes the sink receives (after gamma): the strip's lit height (top LED >= 12 % of that frame's brightest LED), the longest stretch of >= 95 % of the strip lit, the top LED's wire level.
// A bug this still misses: songs whose beats.json grid is absent (no song) or the page under load; WLED's own smoothing; and a quiet song's weak peak is only judged as the swing (peak - rest), not as taste.
import fs from 'node:fs'; import path from 'node:path'; import os from 'node:os';
import { execFileSync, spawn } from 'node:child_process'; import { createSocket } from 'node:dgram'; import { fileURLToPath, pathToFileURL } from 'node:url';
const HERE = path.dirname(fileURLToPath(import.meta.url)), ROOT = path.join(HERE, '../../..');
const V2 = await import(pathToFileURL(path.join(ROOT, 'simulator/web/lab/punchv2.js')).href), V2D = Object.fromEntries(V2.PARAMS.map((d) => [d.key, d.def]));
const N = 180, DT0 = 1 / 30, FPS = 30;
const SONGS = ['01-doom-rip-and-tear.mp3', '04-need-to-be-strong.mp3', '06-carpenter-brut-turbo-killer.mp3', '07-pantera-walk.mp3', '10-daft-punk-derezzed.mp3', '13-rob-zombie-dragula.mp3', '14-ratm-killing-in-the-name.mp3', '15-metallica-master-of-puppets.mp3', '16-mortal-kombat-techno-syndrome.mp3', '20-bleach-number-one.mp3'];

if (process.argv[2] === '--child') {
  const web = process.argv[3], outFile = process.argv[4], spec = JSON.parse(fs.readFileSync(process.argv[5], 'utf8'));
  let seed = 1; const seedRng = (s) => { seed = s >>> 0; };
  Math.random = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 4294967296; };
  let clk = 100000; Object.defineProperty(performance, 'now', { value: () => clk, configurable: true });
  const dir = path.join(web, 'js/led-wasm');
  const w = await import(pathToFileURL(path.join(dir, 'shadow_warrior_led_wasm.js')).href);
  w.initSync({ module: fs.readFileSync(path.join(dir, 'shadow_warrior_led_wasm_bg.wasm')) });
  globalThis.fetch = async (u) => { const s = String(u); if (s.startsWith('file:')) return new Response(fs.readFileSync(new URL(s)), { headers: { 'content-type': 'application/wasm' } }); throw new Error('no network'); };
  globalThis.location = { search: '', hash: '', href: 'http://x/', host: 'x', protocol: 'http:' };
  const imp = (f) => import(pathToFileURL(path.join(web, 'js', f)).href);
  const { BrainLeds } = await imp('brainleds.js'); const { ArenaState: S } = await imp('state_machine.js'); const { scorePunch } = await imp('scoring.js');
  const { defaults } = await imp('config.js'); const { stripFrame } = await imp('live.js'); const { beatStyle } = await imp('beatlayer.js');
  const beats = JSON.parse(fs.readFileSync(path.join(ROOT, 'music/beats.json'), 'utf8'));
  const lum = (f, i) => Math.max(f[i * 3], f[i * 3 + 1], f[i * 3 + 2]);
  const longest = (v, from) => { let r = 0, b = 0; for (let k = from; k < v.length; k++) { r = v[k] ? r + 1 : 0; b = Math.max(b, r); } return b * 1000 / FPS; };
  const out = {};
  function run(sc) {
    seedRng(7); clk = 100000;
    const cfg = { ...defaults(), beat_dance: sc.nodance ? 0 : 2, drum_hits: sc.drums };
    const b = new BrainLeds(cfg); b.pin = 'inferno'; b.gate.fightstart = false; b.enter(S.Fight, N);
    b.beatGrids = beats; b.music = () => ({ file: sc.file, t: sc.t0 + b.__t });
    const orig = b.r.punch_v2_compose.bind(b.r); let fr = null;
    b.r.punch_v2_compose = (c, base, a) => { (fr ??= [])[c] = { base: Float32Array.from(base), dance: Float32Array.from(a) }; return orig(c, base, a); };
    b.beat.s = { ...beatStyle('stronger'), mixFlash: cfg.beat_flash_mix, smoothness: cfg.beat_smooth }; b.beat.drums = sc.drums;
    const rig = { n: N, cols: Array.from({ length: 5 }, () => new Float32Array(N * 3)) }, f = new Uint8Array(N * 3);
    const h50 = [], h15 = [], dTop = [], dSum = [], sTop15 = [], sTop50 = [], cov95 = [], frames = [];
    b.__t = 0; let next = 0.1; const total = Math.round(sc.secs / DT0);
    for (let k = 0; k < total; k++) {
      b.__t += DT0; clk += DT0 * 1000;
      while (b.__t >= next && next <= sc.punchSecs + 0.1) { b.beatDistanceMs = () => 400; b.punch(sc.power, scorePunch(cfg, sc.power, 1)); next += sc.every; }
      for (const c of rig.cols) c.fill(0);
      fr = null; b.render(DT0, rig, 0, 1000);
      const d = new Float32Array(N);
      for (let c = 0; c < 5; c++) for (let i = 0; i < N; i++) d[i] = Math.max(d[i], Math.max(0, lum(fr[c].dance, i) - lum(fr[c].base, i)));
      let pk = 0; for (let i = 0; i < N; i++) pk = Math.max(pk, d[i]);
      let t50 = -1, t15 = -1; for (let i = 0; i < N; i++) { if (pk >= 0.15 && d[i] >= pk / 2) t50 = i; if (d[i] >= 0.15) t15 = i; }
      dSum.push(d.reduce((x, y) => x + y, 0) / N); h50.push((t50 + 1) / N); h15.push((t15 + 1) / N); dTop.push(d[N - 1]);
      stripFrame(rig, N, false, f, 'one', null);
      const top = Math.max(lum(f, N - 1), lum(f, N - 2), lum(f, N - 3)) / 255; sTop15.push(top >= 0.15); sTop50.push(top >= 0.5);
      let lit = 0; for (let i = 0; i < N; i++) if (lum(f, i) > 25.5) lit++; cov95.push(lit / N >= 0.95);
      if (sc.keep) frames.push(Buffer.from(f).toString('base64'));
    }
    const F = Math.round(3 * FPS), win = (a) => a.slice(F), mean = (a) => a.reduce((x, y) => x + y, 0) / a.length;
    const srt = [...win(h50)].sort((x, y) => x - y);
    const r = {
      rest: Math.min(...win(h50)), med: srt[srt.length >> 1], peak: Math.max(...win(h50)), run85: longest(h50.map((x) => x > 0.85), F), run90: longest(h50.map((x) => x > 0.90), F),
      dTopShare: mean(win(dTop).map((x) => x >= 0.15 ? 1 : 0)), dTopRun: longest(dTop.map((x) => x >= 0.15), F), dTopMed: [...win(dTop)].sort((x, y) => x - y)[win(dTop).length >> 1],
      pulse: (() => { const e = [...win(dSum)].sort((x, y) => x - y), a = e[Math.floor(e.length * 0.05)], z = e[Math.floor(e.length * 0.95)]; return z > 1e-6 ? (z - a) / z : 0; })(), dMean: mean(win(dSum)),
      sTop15Share: mean(win(sTop15).map(Number)), sTop15Run: longest(sTop15, F), sTop50Share: mean(win(sTop50).map(Number)), sTop50Run: longest(sTop50, F), cov95Run: longest(cov95, F),
    };
    if (sc.keep) r.frames = frames;
    return r;
  }
  for (const [name, sc] of Object.entries(spec)) out[name] = run(sc);
  fs.writeFileSync(outFile, JSON.stringify(out)); process.exit(0);
}

// ================================================================ parent
const BASE = process.env.SWEEP_BASE || '1c2bb39';
const wire = process.argv.includes('--wire'), quick = process.argv.includes('--quick');
const scratch = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'v9sweep-'));
const baseWeb = path.join(scratch, 'old'); fs.mkdirSync(baseWeb, { recursive: true });
execFileSync('sh', ['-c', `git archive ${BASE} simulator/web/js | tar -x -C ${baseWeb} --strip-components=2`], { cwd: ROOT });
fs.copyFileSync(path.join(ROOT, 'simulator/web/picks.json'), path.join(baseWeb, 'picks.json')); fs.writeFileSync(path.join(baseWeb, 'package.json'), '{"type":"module"}');
let bad = 0; const check = (ok, m) => { if (!ok) bad++; console.log((ok ? 'ok   ' : 'FAIL ') + m); }; const info = (m) => console.log('info ' + m);
const beats = JSON.parse(fs.readFileSync(path.join(ROOT, 'music/beats.json'), 'utf8'));
const energyAt = (file, t) => { const g = beats[file], b = g.beats; let lo = 0, hi = b.length - 1; while (lo < hi) { const m = (lo + hi + 1) >> 1; if (b[m] <= t) lo = m; else hi = m - 1; } return g.energy[lo]; };
const positions = [];
for (const file of SONGS) {
  const end = beats[file].beats.at(-1) - 12; let hi = [-1, 0], lo = [9, 0];
  for (let t = 10; t < end; t += 0.5) { let a = 0, c = 0; for (let u = t + 3; u <= t + 8; u += 0.25) { a += energyAt(file, u); c++; } a /= c; if (a > hi[0]) hi = [a, t]; if (a < lo[0]) lo = [a, t]; }
  positions.push({ file, t0: hi[1], tag: 'loud', e: hi[0] }, { file, t0: lo[1], tag: 'quiet', e: lo[0] }, { file, t0: Math.round(end * 0.25 * 2) / 2, tag: 'mid', e: energyAt(file, end * 0.25 + 5) });
}
const only = (process.env.SWEEP_SONGS || '').split(',').filter(Boolean);
const use = (quick ? positions.filter((_, i) => i % 2 === 0) : positions).filter((p) => !only.length || only.includes(p.file.slice(0, 2)));
const spec = {};
const DRUMS = (process.env.SWEEP_DRUMS || '2,3').split(',').map(Number); // 0/1 (the non-default modes) are informational only
for (const p of use) for (const drums of DRUMS) for (const every of [0.15, 0.2, 0.3, 0.6]) for (const power of [30, 60, 100]) {
  spec[`${p.file.slice(0, 2)} ${p.tag} t${p.t0} d${drums} e${every} p${power}`] = { file: p.file, t0: p.t0, drums, every, power, secs: 8.5, punchSecs: 8, keep: wire && drums === 2 && p.tag !== 'mid' && ((every === 0.15 && power === 100) || (every === 0.3 && power === 60) || (every === 0.6 && power === 30)) || (wire && drums === 3 && p.tag !== 'mid' && every === 0.2 && power === 60) };
}
for (const p of use) for (const [every, power] of [[0.15, 100], [0.6, 30]]) spec[`ND ${p.file.slice(0, 2)} ${p.tag} t${p.t0} e${every} p${power}`] = { file: p.file, t0: p.t0, drums: 2, every, power, secs: 8.5, punchSecs: 8, nodance: true };
fs.writeFileSync(path.join(scratch, 'spec.json'), JSON.stringify(spec));
const runBuild = (web, name) => { const o = path.join(scratch, name + '.json'); execFileSync(process.execPath, [fileURLToPath(import.meta.url), '--child', web, o, path.join(scratch, 'spec.json')], { cwd: scratch, stdio: ['ignore', 'inherit', 'inherit'], maxBuffer: 1 << 28 }); return JSON.parse(fs.readFileSync(o, 'utf8')); };
const OLD = runBuild(baseWeb, 'old'), NEW = runBuild(path.join(ROOT, 'simulator/web'), 'new');
const pct = (a, q) => { const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(q * s.length))]; };
const f2 = (x) => x.toFixed(2), f3 = (x) => x.toFixed(3);
console.log(`---- frame level: ${positions.length} song positions (${use.length} used), ${Object.keys(spec).length} runs per build; window 3..8 s of continuous punching`);
const summary = {};
for (const drums of DRUMS) {
  const keys = Object.keys(spec).filter((k) => spec[k].drums === drums && !spec[k].nodance), col = (R, f) => keys.map((k) => R[k][f]);
  const S = (R) => ({
    restMax: Math.max(...col(R, 'rest')), restP95: pct(col(R, 'rest'), 0.95), restMin: Math.min(...col(R, 'rest')), run85Max: Math.max(...col(R, 'run85')), run85P95: pct(col(R, 'run85'), 0.95), run90Max: Math.max(...col(R, 'run90')),
    dTopShareMax: Math.max(...col(R, 'dTopShare')), dTopRunMax: Math.max(...col(R, 'dTopRun')), sTop15ShareMax: Math.max(...col(R, 'sTop15Share')), sTop15RunMax: Math.max(...col(R, 'sTop15Run')), sTop15ShareMed: pct(col(R, 'sTop15Share'), 0.5),
    sTop50ShareMax: Math.max(...col(R, 'sTop50Share')), sTop50RunMax: Math.max(...col(R, 'sTop50Run')), cov95RunMax: Math.max(...col(R, 'cov95Run')), peakMin: Math.min(...col(R, 'peak')), peakP05: pct(col(R, 'peak'), 0.05), peakMed: pct(col(R, 'peak'), 0.5),
    swingMin: Math.min(...keys.map((k) => R[k].peak - R[k].rest)), swingMed: pct(keys.map((k) => R[k].peak - R[k].rest), 0.5),
  });
  const o = S(OLD), n = S(NEW); summary[drums] = { o, n };
  console.log(`info drums ${drums} (${keys.length} runs)  BASE: rest min ${f3(o.restMin)} max ${f3(o.restMax)}; run>0.85 max ${o.run85Max.toFixed(0)} ms; dance top LED lit share max ${f2(o.dTopShareMax)}; final strip top LED>=15 % share max ${f2(o.sTop15ShareMax)} run ${o.sTop15RunMax.toFixed(0)} ms; >=95 % lit run ${o.cov95RunMax.toFixed(0)} ms; peak min ${f3(o.peakMin)}`);
  console.log(`info drums ${drums} (${keys.length} runs)  NEW : rest min ${f3(n.restMin)} p95 ${f3(n.restP95)} max ${f3(n.restMax)}; run>0.85 p95 ${n.run85P95.toFixed(0)} max ${n.run85Max.toFixed(0)} ms (run>0.90 max ${n.run90Max.toFixed(0)}); dance top LED lit share max ${f2(n.dTopShareMax)} run max ${n.dTopRunMax.toFixed(0)} ms; final strip top LED>=15 % share median ${f2(n.sTop15ShareMed)} max ${f2(n.sTop15ShareMax)} run max ${n.sTop15RunMax.toFixed(0)} ms, >=50 % share max ${f2(n.sTop50ShareMax)} run max ${n.sTop50RunMax.toFixed(0)} ms; >=95 % lit run max ${n.cov95RunMax.toFixed(0)} ms; peak min ${f3(n.peakMin)} p05 ${f3(n.peakP05)} median ${f3(n.peakMed)}; swing (peak-rest) min ${f3(n.swingMin)} median ${f3(n.swingMed)}`);
  // worst offenders by song
  const bySong = {}; for (const k of keys) { const s = spec[k].file.slice(0, 2) + '/' + k.split(' ')[1]; const r = NEW[k]; (bySong[s] ??= { rest: 0, run85: 0, peak: 9, sTop15Run: 0 }); const q = bySong[s]; q.rest = Math.max(q.rest, r.rest); q.run85 = Math.max(q.run85, r.run85); q.peak = Math.min(q.peak, r.peak); q.sTop15Run = Math.max(q.sTop15Run, r.sTop15Run); }
  const worst = Object.entries(bySong).sort((a, b) => b[1].rest - a[1].rest).slice(0, 3), weak = Object.entries(bySong).sort((a, b) => a[1].peak - b[1].peak).slice(0, 4);
  info(`drums ${drums}: highest rest by song/position: ${worst.map(([k, v]) => `${k} ${f3(v.rest)}`).join(', ')}; weakest peaks: ${weak.map(([k, v]) => `${k} ${f3(v.peak)}`).join(', ')}`);
  // diagnostics: flat runs (no height swing) and the brightness pulse; the no-dance reference (beat_dance 0, same punches) says what the fight look + punch effects alone do to the top
  const flat = keys.filter((k) => NEW[k].peak - NEW[k].rest < 0.03), flatBy = {}; for (const k of flat) { const q = k.split(' ').slice(0, 2).join('/'); flatBy[q] = (flatBy[q] ?? 0) + 1; }
  info(`drums ${drums}: runs with no height swing (peak - rest < 0.03): ${flat.length} of ${keys.length}${flat.length ? ' (' + Object.entries(flatBy).map(([q, c]) => `${q} x${c}`).join(', ') + ')' : ''}; dance pulse (p95-p05 of the dance light, NEW median ${f2(pct(col(NEW, 'pulse'), 0.5))}, lowest ${f2(Math.min(...col(NEW, 'pulse')))} vs BASE median ${f2(pct(col(OLD, 'pulse'), 0.5))}, lowest ${f2(Math.min(...col(OLD, 'pulse')))})`);
  if (drums === 2) {
    const nd = Object.keys(spec).filter((k) => spec[k].nodance), ndAt = (k) => NEW[k];
    let worstCov = -1e9, worstTop = -1e9, ndCovMax = 0; const lines = [];
    for (const k of nd) { const m = k.match(/^ND (\S+) (\S+) (t\S+) (e\S+) (p\S+)$/); const dk = `${m[1]} ${m[2]} ${m[3]} d2 ${m[4]} ${m[5]}`; worstCov = Math.max(worstCov, NEW[dk].cov95Run - ndAt(k).cov95Run); worstTop = Math.max(worstTop, NEW[dk].sTop15Run - ndAt(k).sTop15Run); ndCovMax = Math.max(ndCovMax, ndAt(k).cov95Run); }
    info(`drums 2 reference without any dance (beat_dance 0, ${nd.length} runs): >=95 % lit run up to ${ndCovMax.toFixed(0)} ms from the fight look and punch effects alone; the final strip's top LED is >= 15 % bright in up to ${f2(Math.max(...nd.map((k) => ndAt(k).sTop15Share)))} of the frames there; the dance adds at most ${worstCov.toFixed(0)} ms to that stretch and ${worstTop.toFixed(0)} ms to the top LED's lit stretch`);
    check(worstCov <= 300, `drums 2: the dance does not lengthen any >=95 %-lit stretch of the final strip by more than 300 ms over the same punches without a dance (worst +${worstCov.toFixed(0)} ms)`);
    check(worstTop <= 400, `drums 2: the dance does not lengthen the top LED's lit stretch by more than 400 ms over the same punches without a dance (worst +${worstTop.toFixed(0)} ms)`);
  }
  check(o.restMin >= 0.9 || drums === 3, `drums ${drums}: BASE sits at the top at rest in this sweep too (lowest rest ${f3(o.restMin)}): the measure sees the complaint`);
  check(n.restMax <= 0.86, `drums ${drums}: strip dance rests at about 0.8-0.85 in all ${keys.length} runs (highest rest ${f3(n.restMax)}, p95 ${f3(n.restP95)}; the glow edge adds ~0.03)`);
  const w85 = keys.reduce((a, k) => (NEW[k].run85 > NEW[a].run85 ? k : a), keys[0]);
  info(`drums ${drums}: longest run above 0.85 is ${n.run85Max.toFixed(0)} ms (${w85}; peak there ${f3(NEW[w85].peak)}); above 0.90: ${n.run90Max.toFixed(0)} ms`);
  check(n.run85Max <= (drums === 2 ? 400 : 1500) && n.run90Max <= 300, `drums ${drums}: never near the top for seconds: above 0.85 at most ${n.run85Max.toFixed(0)} ms (limit ${drums === 2 ? 400 : "1500, mode 3 is a beat pump whose peak is 0.94"}), above 0.90 at most ${n.run90Max.toFixed(0)} ms (limit 300) in all ${keys.length} runs`);
  check(n.dTopShareMax <= 0.5 && n.dTopRunMax <= 400, `drums ${drums}: the dance's light on the top LED is dark between beats (lit share <= 50 %, worst ${f2(n.dTopShareMax)}; longest lit run ${n.dTopRunMax.toFixed(0)} ms <= 400)`);
  // loud and mid positions are normal music; the quietest 5 s stretch of a song (near-silent intro/outro) has hits too weak to lift the glow above the knee: reported as a LIMIT, not failed
  const norm = keys.filter((k) => !k.includes(' quiet ')), qt = keys.filter((k) => k.includes(' quiet '));
  const pm = pct(norm.map((k) => NEW[k].peak), 0.5), pmin = Math.min(...norm.map((k) => NEW[k].peak)), sw = Math.min(...norm.map((k) => NEW[k].peak - NEW[k].rest));
  info(`drums ${drums}: LIMIT quietest stretches (${qt.length} runs): median peak ${f3(pct(qt.map((k) => NEW[k].peak), 0.5))}, weakest ${f3(Math.min(...qt.map((k) => NEW[k].peak)))}, median swing ${f3(pct(qt.map((k) => NEW[k].peak - NEW[k].rest), 0.5))}`);
  const flatN = norm.filter((k) => NEW[k].peak - NEW[k].rest < 0.03), flatSongs = [...new Set(flatN.map((k) => k.split(' ').slice(0, 2).join('/')))];
  info(`drums ${drums}: normal music: ${flatN.length} of ${norm.length} runs show no height swing (the dance is a steady bar at its rest height with only its brightness pulsing): ${flatSongs.join(', ') || 'none'}; swing is the same as at f0b514b for these (re-run with SWEEP_BASE=f0b514b to compare)`);
  // until 9.12 third round: median peak >= 0.93 (the top). Since then a punch's ring height (V2.ringTop: 0.46 / 0.63 / 0.85 at power 30 / 60 / 100 since 10.12; 0.37 / 0.58 / 0.85 before) is the dance level, so the
  // beats must pump the dance (this measure is before the compose's cut) up to the run's level: the median of peak - level >= -0.02
  const rel = norm.map((k) => NEW[k].peak - V2.ringTop(V2D, spec[k].power)), rm = pct(rel, 0.5);
  check(rm >= -0.02, `drums ${drums}: on normal music (loud and mid positions, ${norm.length} runs) peaks reach the punch's level: median peak - level ${f3(rm)}, lowest ${f3(Math.min(...rel))} (median peak ${f3(pm)}, weakest ${f3(pmin)})`);
  check(flatN.length <= 0.25 * norm.length, `drums ${drums}: on normal music at most a quarter of the runs have no height swing (${flatN.length} of ${norm.length}; weak-hit songs only)`);
}
if (wire) {
  console.log('---- wire level: NEW frames through a scratch bridge into a fake WLED sink');
  const PORT = 18863, wkeys = Object.keys(spec).filter((k) => NEW[k].frames);
  const wirelog = [], sinkFrames = []; let cur = new Uint8Array(N * 3), any = false, curAt = 0;
  const sink = createSocket('udp4');
  sink.on('message', (m) => { const at = performance.now(); if (m[0] !== 4 || m.length < 7) return; const start = (m[2] << 8) | m[3]; if (start === 0 && any) sinkFrames.push({ at: curAt, f: Uint8Array.from(cur) }); if (start === 0) { curAt = at; any = true; } for (let i = 4, j = start * 3; i < m.length && j < cur.length; i++, j++) cur[j] = m[i]; });
  await new Promise((res, rej) => { sink.once('error', rej); sink.bind(21324, '127.0.0.1', res); });
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'sw-v9sweep-')); const env = { ...process.env, WLED_HOST: '' }; delete env.DISPLAY; delete env.WAYLAND_DISPLAY;
  const bridge = spawn('uv', ['run', '-q', path.join(ROOT, 'simulator/live/bridge.py'), '--no-ble', '--no-picks-commit', '--port', String(PORT), '--host', '127.0.0.1', '--state-dir', state, '--wled', '127.0.0.1', '--leds', '180', '--bus-bri', '37'], { env, cwd: ROOT, stdio: 'ignore', detached: true });
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms)); let ws;
  const fin = (code) => { try { ws?.close(); } catch {} try { process.kill(-bridge.pid); } catch {} try { sink.close(); } catch {} fs.rmSync(state, { recursive: true, force: true }); fs.rmSync(scratch, { recursive: true, force: true }); process.exit(code); };
  try {
    for (let i = 0; i < 100; i++) { try { if ((await fetch(`http://127.0.0.1:${PORT}/live/status`)).ok) break; } catch {} await sleep(200); }
    ws = new WebSocket(`ws://127.0.0.1:${PORT}/live/ws`); ws.binaryType = 'arraybuffer'; await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; }); await sleep(300);
    const play = async (frames) => { sinkFrames.length = 0; const sends = [], t0 = performance.now(); for (let k = 0; k < frames.length; k++) { const d = t0 + (k + 1) * DT0 * 1000 - performance.now(); if (d > 0) await sleep(d); sends.push(performance.now()); ws.send(frames[k]); } await sleep(250);
      const per = frames.map(() => null); for (const x of sinkFrames) { let k = -1; for (let q = 0; q < sends.length; q++) if (sends[q] <= x.at + 0.5) k = q; else break; if (k >= 0 && !per[k]) per[k] = x.f; } return per; };
    const lumw = (f, i) => Math.max(f[i * 3], f[i * 3 + 1], f[i * 3 + 2]);
    const longestW = (v) => { let r = 0, b = 0; for (const x of v) { r = x ? r + 1 : 0; b = Math.max(b, r); } return b * 1000 / FPS; };
    const agg = { d2: [], d3: [] };
    for (const k of wkeys) {
      const frames = NEW[k].frames.map((b) => Uint8Array.from(Buffer.from(b, 'base64'))); let A = null;
      for (let t = 0; t < 5; t++) { A = await play(frames); if (A.filter(Boolean).length >= frames.length - 4) break; A = null; }
      if (!A) { check(false, `${k}: wire frames missing`); continue; }
      const topH = [], full = [], topLvl = [], hot = [];
      for (let q = 90; q < A.length; q++) { const f = A[q]; if (!f) continue; let mx = 0; for (let i = 0; i < N; i++) mx = Math.max(mx, lumw(f, i)); const th = Math.max(3, mx * 0.12); let t = -1, lit = 0; for (let i = 0; i < N; i++) if (lumw(f, i) >= th) { t = i; lit++; } topH.push((t + 1) / N); full.push(lit / N >= 0.95); topLvl.push(Math.max(lumw(f, N - 1), lumw(f, N - 2), lumw(f, N - 3)) / Math.max(1, mx)); hot.push(lumw(f, N - 1) >= 0.5 * Math.max(1, mx)); }
      const m = { med: pct(topH, 0.5), above90: topH.filter((x) => x > 0.9).length / topH.length, fullRun: longestW(full), topLvlMed: pct(topLvl, 0.5), topHotRun: longestW(topH.map((x) => x > 0.95)) };
      (spec[k].drums === 2 ? agg.d2 : agg.d3).push({ k, ...m });
    }
    for (const [nm, arr] of [['drums 2', agg.d2], ['drums 3', agg.d3]]) {
      if (!arr.length) continue;
      const wk = arr.reduce((a, x) => (x.med > a.med ? x : a), arr[0]); info(`wire ${nm}: highest median top is ${wk.k} (${f2(wk.med)})`);
      const w = (f) => Math.max(...arr.map((x) => x[f])), wm = (f) => pct(arr.map((x) => x[f]), 0.5);
      info(`wire ${nm} (${arr.length} runs, 3.0-8.5 s): median of median-top ${f2(wm('med'))}, worst median-top ${f2(w('med'))}; frames above 0.9: median ${f2(wm('above90'))}, worst ${f2(w('above90'))}; >=95 % of strip lit: longest ${w('fullRun').toFixed(0)} ms; top LED height >0.95 longest ${w('topHotRun').toFixed(0)} ms; top-3-LED level vs the frame's max, median ${f2(wm('topLvlMed'))}`);
      check(w('fullRun') <= 700, `wire ${nm}: no stretch of >= 95 % of the strip lit lasts seconds (longest ${w('fullRun').toFixed(0)} ms in ${arr.length} runs)`);
      check(w('topHotRun') <= 700, `wire ${nm}: the lit top (>0.95 of the strip) is momentary (longest ${w('topHotRun').toFixed(0)} ms)`);
      check(wm('med') <= 0.93, `wire ${nm}: typical median lit height of the strip stays below the top (median over runs ${f2(wm('med'))}; punch flashes/rings included)`);
    }
  } catch (e) { console.log('FAIL exception ' + (e.stack || e)); bad++; }
  console.log(bad ? `${bad} PROBLEMS` : 'NO PROBLEMS'); fin(bad ? 1 : 0);
} else { fs.rmSync(scratch, { recursive: true, force: true }); console.log(bad ? `${bad} PROBLEMS` : 'NO PROBLEMS'); process.exit(bad ? 1 : 0); }
