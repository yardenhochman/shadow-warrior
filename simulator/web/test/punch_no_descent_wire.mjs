// "No descending light after a punch", measured on the BYTES at a fake WLED with a no-punch baseline (Yarden 8.12), deterministic: BrainLeds frames (defaults, 30 fps like the
// live strip) are sent over the websocket of a scratch bridge (own port, own state dir, --no-picks-commit, --wled 127.0.0.1 -> a local UDP sink on 127.0.0.1:21324; the real WLED is
// never addressed) and each run's wire frames are compared with the wire frames of the same run without the punch (spatial dither, so equal input = equal bytes: checked first).
// The punch's light = the near-white LEDs it adds. Per scenario: from ~130 ms after the first punch (flash over) the ring's top LED must not travel DOWN (2+ frames in a row, 3+ LED
// each: a second punch's new ring restarting at the bottom is one jump, not a travel), and no whole-strip frame later than 150 ms after the last punch.
// Scenarios: light 30 / medium 55 / strong 90 off the beat, two punches 150 ms apart, and with the song's beat layer. REPORTED, not asserted: the beat kind (a punch within v2_beat_win 60 ms of
// a beat) sends a second ring DOWN from the top (by design of 7.12; v2_beat_win 0 turns it off): the script prints its travel-down run.
//   node simulator/web/test/punch_no_descent_wire.mjs [port 8797] [v2 0|1]
// A bug this still misses: WLED's own colour handling, the page's real frame rate under load (frames here are paced, not the page's), punches whose ring is hidden by a bright dance (the music scenarios use a near-white overlay vs the same song).
import fs from 'node:fs'; import path from 'node:path'; import { spawn } from 'node:child_process'; import { createSocket } from 'node:dgram'; import os from 'node:os';
import { fileURLToPath } from 'node:url';
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../..'), PORT = Number(process.argv[2] || 8797), V2 = process.argv[3];
if ([8091, 19400, 8090].includes(PORT)) throw new Error('live port');
const web = path.join(ROOT, 'simulator/web');
const dir = path.join(web, 'js/led-wasm');
const w = await import(path.join(dir, 'shadow_warrior_led_wasm.js'));
w.initSync({ module: fs.readFileSync(path.join(dir, 'shadow_warrior_led_wasm_bg.wasm')) });
globalThis.fetch = async (u) => { const s = String(u); if (s.startsWith('file:')) return new Response(fs.readFileSync(new URL(s)), { headers: { 'content-type': 'application/wasm' } }); throw new Error('no network'); };
const { BrainLeds } = await import(path.join(web, 'js/brainleds.js'));
const { ArenaState } = await import(path.join(web, 'js/state_machine.js'));
const { scorePunch } = await import(path.join(web, 'js/scoring.js'));
const { defaults } = await import(path.join(web, 'js/config.js'));
globalThis.location = { search: '', hash: '', href: 'http://x/', host: 'x', protocol: 'http:' }; const { stripFrame } = await import(path.join(web, 'js/live.js'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const N = 180, DT = 1 / 30;
const cfg0 = defaults();
// --- sink + bridge
const wire = []; let cur = new Uint8Array(N * 3), any = false, curAt = 0;
const sink = createSocket('udp4');
sink.on('message', (m) => { const at = performance.now(); if (m[0] !== 4 || m.length < 7) return; const start = (m[2] << 8) | m[3];
  if (start === 0 && any) wire.push({ at: curAt, f: Uint8Array.from(cur) }); if (start === 0) { curAt = at; any = true; }
  for (let i = 4, j = start * 3; i < m.length && j < cur.length; i++, j++) cur[j] = m[i]; });
await new Promise((res, rej) => { sink.once('error', rej); sink.bind(21324, '127.0.0.1', res); });
const state = fs.mkdtempSync(path.join(os.tmpdir(), 'sw-v2wire-'));
const env = { ...process.env, WLED_HOST: '' }; delete env.DISPLAY; delete env.WAYLAND_DISPLAY;
const bridge = spawn('uv', ['run', '-q', path.join(ROOT, 'simulator/live/bridge.py'), '--no-ble', '--no-picks-commit', '--port', String(PORT), '--host', '127.0.0.1', '--state-dir', state, '--wled', '127.0.0.1', '--leds', '180', '--bus-bri', '37'], { env, cwd: ROOT, stdio: 'ignore', detached: true });
for (let i = 0; i < 100; i++) { try { if ((await fetch(`http://127.0.0.1:${PORT}/live/status`)).ok) break; } catch {} await sleep(200); }
const ws = new WebSocket(`ws://127.0.0.1:${PORT}/live/ws`); ws.binaryType = 'arraybuffer';
await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; }); await sleep(300);

function gen(script, secs, { song = null, cfg = cfg0, v2 = V2 } = {}) {
  const b = new BrainLeds({ ...cfg }); b.pin = 'inferno'; b.gate.fightstart = false; b.enter(ArenaState.Fight, N);
  if (!song) b.beatOn = false; else { b.beatGrids = song.beats; b.music = () => ({ file: song.file, t: song.t0 + b.__t }); }
  if (v2 != null) b.r.set_punch_param('v2', Number(v2));
  const rig = { n: N, cols: Array.from({ length: 5 }, () => new Float32Array(N * 3)) }, out = [];
  b.__t = 0; const total = Math.round(secs / DT);
  for (let k = 1; k <= total; k++) {
    b.__t += DT;
    for (const [ms, power, o] of script) if (Math.round(ms / 1000 / DT) + 1 === k) { b.beatDistanceMs = o?.beat ? () => 10 : () => 400; b.punch(power, scorePunch(cfg, power, 1)); }
    b.render(DT, rig, 0, 1000); const f = new Uint8Array(N * 3); stripFrame(rig, N, false, f, 'one', null); out.push(f);
  }
  return { frames: out, on: b.r.punch_v2_on() };
}
async function play(frames) { // returns one wire frame per page frame
  wire.length = 0; const sends = [];
  const t0 = performance.now();
  for (let k = 0; k < frames.length; k++) { const due = t0 + (k + 1) * DT * 1000; const d = due - performance.now(); if (d > 0) await sleep(d); sends.push(performance.now()); ws.send(frames[k]); }
  await sleep(200);
  const per = frames.map(() => null);
  for (const x of wire) { let k = -1; for (let q = 0; q < sends.length; q++) if (sends[q] <= x.at + 0.5) k = q; else break; if (k >= 0 && !per[k]) per[k] = x.f; }
  return per;
}
// --- the measure
const lum = (f, i) => Math.max(f[i * 3], f[i * 3 + 1], f[i * 3 + 2]);
const white = (f, i) => { const hi = lum(f, i), lo = Math.min(f[i * 3], f[i * 3 + 1], f[i * 3 + 2]); return hi >= 40 && lo >= 0.55 * hi; };
// per frame: the punch's overlay = LEDs near-white in the run with the punch and not near-white (or much dimmer) in the run without it; flash = >=90% of LEDs
function track(A, B, k0) {
  const rows = [];
  for (let k = k0; k < A.length; k++) { const f = A[k], g = B[k]; if (!f || !g) { rows.push(null); continue; }
    let cnt = 0, edge = -1, ms = 0, mm = 0, bright = 0;
    const ov = new Array(N).fill(0);
    for (let i = 0; i < N; i++) if (white(f, i) && (!white(g, i) || lum(f, i) > lum(g, i) + 40)) { ov[i] = lum(f, i); cnt++; edge = i; }
    const mx = Math.max(...ov); for (let i = 0; i < N; i++) if (ov[i] >= 0.8 * mx && mx > 0) { ms += ov[i] * i; mm += ov[i]; }
    rows.push({ k, cnt, edge, peak: mm ? ms / mm : -1, flash: cnt >= 0.9 * N }); }
  return rows;
}
// "travels down": the bright feature (edge of the white overlay, or its brightest position) moves down on 2+ frames in a row by >= 3 LED each (a restart at the bottom by a second punch is one jump, not a travel)
function descent(rows) {
  const out = { n: 0, top: -1, single: 0, travel: 0, flash: 0 };
  let prevE = null, prevP = null, runE = 0, runP = 0, maxE = -1;
  for (const r of rows) { if (!r) continue; if (r.flash) { out.flash++; prevE = prevP = null; runE = runP = 0; continue; } if (r.cnt === 0) { prevE = prevP = null; runE = runP = 0; continue; }
    out.n++; out.top = Math.max(out.top, r.edge);
    if (maxE >= 0) out.single = Math.max(out.single, maxE - r.edge); maxE = Math.max(maxE, r.edge);
    if (prevE != null) { runE = r.edge <= prevE - 3 ? runE + 1 : 0; runP = r.peak <= prevP - 3 ? runP + 1 : 0; out.travel = Math.max(out.travel, runE, runP); }
    prevE = r.edge; prevP = r.peak; }
  return out;
}
const results = []; let bad = 0;
const check = (ok, m) => { if (!ok) bad++; console.log((ok ? 'ok   ' : 'FAIL ') + m); };
const beats = JSON.parse(fs.readFileSync(path.join(web, '../../music/beats.json'), 'utf8')), file = Object.keys(beats)[0];
const scen = [];
for (const [pn, pw] of [['light 30', 30], ['medium 55', 55], ['strong 90', 90]]) for (const beat of [false, true]) scen.push({ name: `${pn} ${beat ? 'ON beat' : 'off beat'}`, script: [[300, pw, { beat }]], beat });
scen.push({ name: 'two punches 150 ms apart, 55+90, off beat', script: [[300, 55], [450, 90]], beat: false });
scen.push({ name: 'two punches 150 ms apart, 90+90, off beat', script: [[300, 90], [450, 90]], beat: false });
scen.push({ name: 'two punches 150 ms apart, 55+90, first ON beat', script: [[300, 55, { beat: true }], [450, 90]], beat: true });
const SECS = 2.8, k0 = Math.round(0.3 / DT) + 1 + 4; // from ~130 ms after the first punch (flash over: hold 60 + fade 30 ms)
const det = await play(gen([], SECS).frames); const det2 = await play(gen([], SECS).frames);
check(det.every(Boolean) && det.length === det2.length && det.every((f, k) => f.every((v, i) => v === det2[k][i])), `baseline runs are reproducible at the wire (${det.length} frames each, ${det.filter(Boolean).length} captured, identical twice)`);
const baseline = det;
async function runScen(s, base, opts = {}) {
  let g, A, miss; for (let t = 0; t < 4; t++) { g = gen(s.script, SECS, opts); A = await play(g.frames); miss = A.filter((x) => !x).length; if (!miss) break; }
  const lastK = Math.round(s.script.at(-1)[0] / 1000 / DT) + 1;
  const rows = track(A, base, k0); const d = descent(rows);
  // echoes = near-white whole-strip frames later than 150 ms after the LAST punch
  const echo = rows.filter((r) => r && r.flash && r.k > lastK + Math.round(0.15 / DT)).length;
  const seq = rows.filter((r) => r && r.cnt && !r.flash).slice(0, 14).map((r) => r.edge).join(' ');
  return { g, miss, d, echo, seq };
}
for (const s of scen) {
  const r = await runScen(s, baseline);
  console.log(`  [${s.name}] v2on=${r.g.on} missing wire frames ${r.miss}; frames with a white ring ${r.d.n}; ring top reached ${r.d.top}; largest single step down ${r.d.single} LED; travel-down run (frames in a row) ${r.d.travel}; echo flash frames ${r.echo}; ring top per frame: ${r.seq}`);
  if (s.beat) results.push({ name: s.name, travel: r.d.travel });
  else check(r.miss === 0 && r.d.travel < 2 && r.echo === 0 && (s.script.length > 1 || r.d.single <= 1), `${s.name}: flash then rising only, nothing travels down (travel-down run ${r.d.travel}, echo frames ${r.echo}, ring frames ${r.d.n})`);
}
// with real music (beat layer, a song)
const song = { beats, file, t0: 20 };
const bS = await play(gen([], SECS, { song }).frames);
for (const [pn, pw, beat] of [['medium 55 off beat', 55, false], ['strong 90 off beat', 90, false], ['strong 90 ON beat', 90, true]]) { const r = await runScen({ name: pn, script: [[300, pw, { beat }]] }, bS, { song }); console.log(`  [music, ${pn}] white-ring overlay vs the same song without a punch: ring frames ${r.d.n}, top ${r.d.top}, largest step down ${r.d.single}, travel-down run ${r.d.travel}, echo ${r.echo}; ring tops: ${r.seq}`); if (!beat) check(r.d.n >= 2 && r.d.travel < 2 && r.echo === 0, `music, ${pn}: no travelling-down ring (ring frames ${r.d.n})`); }
try { ws.close(); } catch {} try { process.kill(-bridge.pid); } catch {} sink.close(); fs.rmSync(state, { recursive: true, force: true });
console.log(bad ? `${bad} FAILED` : 'all ok'); process.exit(bad ? 1 : 0);
