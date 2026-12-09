// "The rising punch ring looks like the old descending ring, mirrored" (Yarden 9.12: "the ring that went down looked better than the ring that rises now"), measured on the BYTES at a
// fake WLED (like punch_no_descent_wire.mjs: BrainLeds frames at 30 fps over the websocket of a scratch bridge on its own port + state dir, --no-picks-commit, --wled 127.0.0.1 -> a local
// UDP sink on 127.0.0.1:21324; the real WLED is never addressed; run it alone, it uses that sink port).
// Reference = the on-beat punch with v2_beat_win 60 (the beat kind, unchanged): its upper ring is the old descending ring (LED 179 down to the middle). A NORMAL (off-beat, default window)
// medium/strong punch must draw, per frame, the same ring mirrored (LED i <-> 179-i): same head position, same lit width, same profile (within dither), and nothing may travel down.
// Compared only where the two beat rings do not overlap: normal LEDs 0..84 vs beat LEDs 95..179.
//   node simulator/web/test/punch_ring_mirror_wire.mjs [port 8798]
// A bug this still misses: the ring's brightness over a bright dance (white added on a white-ish frame hides it), the page's real frame rate under load (frames here are paced), and a wrong ring on the
// real strip's other segments/colour order (the measure reads the bridge's UDP bytes in index order, not the physical layout).
import fs from 'node:fs'; import path from 'node:path'; import { spawn } from 'node:child_process'; import { createSocket } from 'node:dgram'; import os from 'node:os';
import { fileURLToPath } from 'node:url';
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../..'), PORT = Number(process.argv[2] || 8798), V2 = process.argv[3];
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

function gen(script, secs, { song = null, cfg = cfg0, v2 = V2, win = null } = {}) {
  const b = new BrainLeds({ ...cfg }); b.pin = 'inferno'; b.gate.fightstart = false; b.enter(ArenaState.Fight, N);
  if (!song) b.beatOn = false; else { b.beatGrids = song.beats; b.music = () => ({ file: song.file, t: song.t0 + b.__t }); }
  if (v2 != null) b.r.set_punch_param('v2', Number(v2));
  if (win != null) b.r.set_punch_param('v2_beat_win', win);
  // 9.12 third round: a ring now ends at a height set by its power (v2_ring_lo .. v2_ring_hi); both at 0.5 put every ring at the middle again, where this mirror
  // comparison (normal LEDs 0..84 vs the beat ring's 95..179) was defined. The power-height itself: dance_ring_level.mjs.
  b.r.set_punch_param('v2_ring_lo', 0.5); b.r.set_punch_param('v2_ring_hi', 0.5);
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
const ov = (f, g) => { const o = new Array(N).fill(0); for (let i = 0; i < N; i++) if (white(f, i) && (!white(g, i) || lum(f, i) > lum(g, i) + 40)) o[i] = lum(f, i) - Math.min(lum(g, i), 40); return o; };
const flashy = (o) => o.filter((v) => v > 25).length >= 0.9 * N;
function seg(o, lo, hi) { let cnt = 0, ms = 0, mm = 0, mx = 0; for (let i = lo; i <= hi; i++) if (o[i] > 25) { cnt++; mx = Math.max(mx, o[i]); } for (let i = lo; i <= hi; i++) if (o[i] >= 0.8 * mx && mx > 0) { ms += o[i] * i; mm += o[i]; } return { cnt, head: mm ? ms / mm : -1, mx }; }
const results = []; let bad = 0;
const check = (ok, m) => { if (!ok) bad++; console.log((ok ? 'ok   ' : 'FAIL ') + m); };
const SECS = 1.6, KP = Math.round(0.3 / DT) + 1;
const baseline = await play(gen([], SECS).frames);
check(baseline.every(Boolean), `baseline captured at the wire (${baseline.length} frames)`);
async function capture(power, beat) {
  for (let t = 0; t < 4; t++) { const g = gen([[300, power, { beat }]], SECS, { win: beat ? 60 : null }); const A = await play(g.frames); if (A.every(Boolean)) return A; }
  throw new Error('wire frames missing');
}
for (const power of [55, 90]) {
  const N_ = await capture(power, false), B_ = await capture(power, true);
  const rows = [];
  for (let k = KP; k < N_.length; k++) { const a = ov(N_[k], baseline[k]), b = ov(B_[k], baseline[k]); if (flashy(a) || flashy(b)) continue;
    const sa = seg(a, 0, N - 1), sb = seg(b, 95, 179); if (!sb.cnt && !(sa.cnt && sa.head < 85)) continue;   // reference present, or the normal ring still below the middle
    let prof = 0; for (let i = 0; i <= 84; i++) prof = Math.max(prof, Math.abs(a[i] - b[179 - i]));
    rows.push({ k, sa, sb, prof }); }
  console.log(`  [power ${power}] ring frames (normal | old descending mirrored): ` + rows.map((r) => `${r.sa.head.toFixed(0)}w${r.sa.cnt}|${(179 - r.sb.head).toFixed(0)}w${r.sb.cnt}`).join(' '));
  check(rows.length >= 7, `power ${power}: the ring is drawn on ${rows.length} frames (a rise like the old one, not a 3-4 frame blip)`);
  const dHead = Math.max(...rows.map((r) => (!r.sa.cnt || !r.sb.cnt) ? 999 : Math.abs(r.sa.head - (179 - r.sb.head)))), dW = Math.max(...rows.map((r) => Math.abs(r.sa.cnt - r.sb.cnt))), dProf = Math.max(...rows.map((r) => r.prof));
  check(dHead <= 1.5, `power ${power}: head position equals the mirrored descending ring on every frame (worst diff ${dHead.toFixed(2)} LED)`);
  check(dW <= 1, `power ${power}: lit width equals on every frame (worst diff ${dW} LED)`);
  check(dProf <= 30, `power ${power}: LED profile equals within dither (worst diff ${dProf} levels)`);
  let down = 0, run = 0, prev = null; for (const r of rows) { const h = r.sa.head; if (prev != null && h < prev - 3) { run++; down = Math.max(down, run); } else run = 0; prev = h; }
  check(down === 0, `power ${power}: no frame travels down (longest run of frames moving down ${down})`);
}
try { ws.close(); } catch {} try { process.kill(-bridge.pid); } catch {} sink.close(); fs.rmSync(state, { recursive: true, force: true });
console.log(bad ? `${bad} FAILED` : 'all ok'); process.exit(bad ? 1 : 0);
