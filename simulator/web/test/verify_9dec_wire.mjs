// Wire-level companion of verify_9dec_frames.mjs for change 2 (dance rests at 80 %): the frames that script dumps (VERIFY_DUMP=<dir>: the NEW and the 1c2bb39 build, FIGHT with a song, punches of power 60 / 100
// every 0.2 / 0.6 s, drum_hits 2 and 3, 30 fps) are sent over the websocket of a SCRATCH bridge (own port 18861, own state dir, --no-picks-commit, --wled 127.0.0.1 -> a UDP sink on 127.0.0.1:21324; the real WLED,
// port 8091 and 19400 are never addressed) and measured on the bytes the sink receives (after the bridge's gamma and brightness):
//   the strip's lit height per frame = the top LED whose wire brightness is >= 12 % of the brightest LED of that frame; "full" = >= 95 % of the LEDs at >= 12 % of the strip's maximum.
// Reported per scenario: median top, share of frames with a lit top above 0.9, longest run of frames with >= 95 % of the strip lit. The 1c2bb39 frames are the "red" reference: they sit at the top for seconds.
//   VERIFY_DUMP=/path node simulator/web/test/verify_9dec_frames.mjs && node simulator/web/test/verify_9dec_wire.mjs /path [port 18861]
// A bug this still misses: the physical strip (colour order, WLED's own smoothing) and frame drops of a loaded page (the sends are paced; a missing wire frame is retried).
import fs from 'node:fs'; import path from 'node:path'; import os from 'node:os'; import { spawn } from 'node:child_process'; import { createSocket } from 'node:dgram'; import { fileURLToPath } from 'node:url';
const HERE = path.dirname(fileURLToPath(import.meta.url)), ROOT = path.join(HERE, '../../..');
const DUMP = process.argv[2], PORT = Number(process.argv[3] || 18861);
if (!DUMP) throw new Error('usage: verify_9dec_wire.mjs <dump dir> [port]');
if ([8091, 19400, 8090, 8797].includes(PORT)) throw new Error('not a scratch port');
const N = 180, DT = 1 / 30, sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const NEWF = JSON.parse(fs.readFileSync(path.join(DUMP, 'dance_frames_new.json'), 'utf8')), OLDF = JSON.parse(fs.readFileSync(path.join(DUMP, 'dance_frames_old.json'), 'utf8'));
const wire = []; let cur = new Uint8Array(N * 3), any = false, curAt = 0;
const sink = createSocket('udp4');
sink.on('message', (m) => { const at = performance.now(); if (m[0] !== 4 || m.length < 7) return; const start = (m[2] << 8) | m[3];
  if (start === 0 && any) wire.push({ at: curAt, f: Uint8Array.from(cur) }); if (start === 0) { curAt = at; any = true; }
  for (let i = 4, j = start * 3; i < m.length && j < cur.length; i++, j++) cur[j] = m[i]; });
await new Promise((res, rej) => { sink.once('error', rej); sink.bind(21324, '127.0.0.1', res); });
const state = fs.mkdtempSync(path.join(os.tmpdir(), 'sw-v9wire-'));
const env = { ...process.env, WLED_HOST: '' }; delete env.DISPLAY; delete env.WAYLAND_DISPLAY;
const bridge = spawn('uv', ['run', '-q', path.join(ROOT, 'simulator/live/bridge.py'), '--no-ble', '--no-picks-commit', '--port', String(PORT), '--host', '127.0.0.1', '--state-dir', state, '--wled', '127.0.0.1', '--leds', '180', '--bus-bri', '37'], { env, cwd: ROOT, stdio: 'ignore', detached: true });
let ws;
const done = (code) => { try { ws?.close(); } catch {} try { process.kill(-bridge.pid); } catch {} try { sink.close(); } catch {} fs.rmSync(state, { recursive: true, force: true }); process.exit(code); };
for (let i = 0; i < 100; i++) { try { if ((await fetch(`http://127.0.0.1:${PORT}/live/status`)).ok) break; } catch {} await sleep(200); }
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
async function cap(b64s, tries = 5) { const frames = b64s.map((b) => Uint8Array.from(Buffer.from(b, 'base64'))); for (let t = 0; t < tries; t++) { const A = await play(frames); if (A.filter(Boolean).length >= frames.length - 3) return A; } throw new Error('wire frames missing'); }
const lum = (f, i) => Math.max(f[i * 3], f[i * 3 + 1], f[i * 3 + 2]);
const FPS = 30, FROM = 90, TO = 183;
function measure(A) {
  const top = [], full = [];
  for (let k = FROM; k < Math.min(TO, A.length); k++) { const f = A[k]; if (!f) continue; let mx = 0; for (let i = 0; i < N; i++) mx = Math.max(mx, lum(f, i)); const th = Math.max(3, mx * 0.12); let t = -1, lit = 0; for (let i = 0; i < N; i++) if (lum(f, i) >= th) { t = i; lit++; } top.push((t + 1) / N); full.push(lit / N >= 0.95); }
  let r = 0, best = 0; for (const x of full) { r = x ? r + 1 : 0; best = Math.max(best, r); }
  const s = [...top].sort((a, b) => a - b); return { med: s[s.length >> 1], above90: top.filter((x) => x > 0.9).length / top.length, longestFullMs: best * 1000 / FPS, mxTop: Math.max(...top) };
}
let bad = 0; const check = (ok, m) => { if (!ok) bad++; console.log((ok ? 'ok   ' : 'FAIL ') + m); };
try {
  for (const k of Object.keys(NEWF)) {
    const o = measure(await cap(OLDF[k])), n = measure(await cap(NEWF[k]));
    console.log(`info ${k}: wire, 3.0-6.1 s: BASE median top ${o.med.toFixed(2)}, ${(o.above90 * 100).toFixed(0)} % of frames above 0.9, strip >=95 % lit for ${o.longestFullMs.toFixed(0)} ms | NEW median top ${n.med.toFixed(2)}, ${(n.above90 * 100).toFixed(0)} % above 0.9, >=95 % lit for ${n.longestFullMs.toFixed(0)} ms`);
    // The wire frame is the whole strip (the dance plus the punches' flashes and rings, which also reach the top), so the measure is relative: the new frames must sit visibly lower than 1c2bb39's
    // (median top <= 0.95, or 25 % fewer frames above 0.9, and no stretch of >= 95 % lit longer than the base's). Reported for the instruments mode too, where the tallest column keeps the top lit (see verify_9dec_frames.mjs).
    check(n.med <= 0.95 || n.above90 <= 0.75 * o.above90, `${k}: on the wire the strip sits lower than with 1c2bb39 (median top ${n.med.toFixed(2)} vs ${o.med.toFixed(2)}, frames above 0.9: ${(n.above90 * 100).toFixed(0)} % vs ${(o.above90 * 100).toFixed(0)} %)`);
    check(n.longestFullMs <= o.longestFullMs && n.longestFullMs <= 700, `${k}: no stretch of the strip >= 95 % lit lasts seconds on the wire (${n.longestFullMs.toFixed(0)} ms; 1c2bb39 ${o.longestFullMs.toFixed(0)} ms)`);
  }
} catch (e) { console.log('FAIL exception ' + (e.stack || e)); bad++; }
console.log(bad ? `${bad} PROBLEMS` : 'NO PROBLEMS');
done(bad ? 1 : 0);
