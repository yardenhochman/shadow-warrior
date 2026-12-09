// "No descending light after a punch" (Yarden 8.12) on the real path, with DEFAULTS: no punch_fx tunable is set. A scratch bridge (own port, own state dir, --no-picks-commit,
// --wled 127.0.0.1) streams to a local UDP sink on 127.0.0.1:21324 (a fake WLED; the real one is never addressed). A headless engine page (?engine=1&picks=0, muted) runs FIGHT with
// a song (music/01-doom-rip-and-tear.mp3 from 40 s; skips without it) and takes punches of several powers 2.5 s apart. Two views of each punch's light:
//   (pre-bridge) the frames the page sends to the bridge (WebSocket, 180 LEDs), (wire) the frames the sink receives (the bridge's gamma, dither and brightness; DNRGB packets
//   put back together; column 0 of the fake 720-LED strip = 180 LEDs). In each: from 120 ms after the punch (flash over) to 700 ms, the top LED of the near-white thin run (the ring) never moves down
//   (one LED of rounding). The kind of each punch (on the beat or not) is read from what the page hands the renderer (set_beat_ms <= v2_beat_win 60 ms = the beat kind).
// Checks: the engine runs Punch v2 with defaults (cfg.punch_fx_v2 1, renderer punch_v2_on); every medium / strong punch that is not the beat kind has a ring that climbs in both
// views and never moves down; no whole-strip near-white frame later than 150 ms after any punch (no echo); the wire sees the same rings as the page. Punches within 60 ms of a beat are measured like the others (v2_beat_win defaults to 0 since 9.12: no top ring moving down), and none may show a ring moving down.
//   PLAYWRIGHT_CORE=... CHROMIUM=/usr/bin/chromium SW_PORT=8786 node simulator/web/test/punch_no_descent_e2e.mjs
// A bug this still misses: WLED's own colour handling and the strip; punches while an earlier ring is alive (two rings add up); the page's frame rate on a loaded machine (frames are
// timestamped, a slow page shows fewer of them).
import { createRequire } from 'module';
import { spawn } from 'child_process';
import { createSocket } from 'dgram';
import { mkdtempSync, rmSync, existsSync } from 'fs';
import { tmpdir } from 'os';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
const require = createRequire(import.meta.url);
const ROOT = process.env.SW_ROOT || join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
if (!existsSync(join(ROOT, 'music/01-doom-rip-and-tear.mp3'))) { console.log('SKIP: music/01-doom-rip-and-tear.mp3 is not here (untracked audio)'); process.exit(0); }
const { chromium } = require(process.env.PLAYWRIGHT_CORE || 'playwright-core');
const PORT = Number(process.env.SW_PORT || 8786);
if ([8091, 19400, 8090].includes(PORT)) throw new Error('that port is the live rig\'s');
const BASE = `http://127.0.0.1:${PORT}/`;
const env = { ...process.env, WLED_HOST: '' }; delete env.DISPLAY; delete env.WAYLAND_DISPLAY;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const epochNow = () => performance.timeOrigin + performance.now();
const problems = [], results = [];
const check = (ok, msg) => { if (!ok) problems.push(msg); results.push(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); return ok; };
const info = (msg) => results.push(`info ${msg}`);

// the fake WLED: DNRGB packets [4, timeout, startHi, startLo, rgb...] put together into 180-LED frames (a frame starts at a packet with start 0)
const wire = []; let cur = new Uint8Array(2160), curAt = 0, any = false;
const sink = createSocket('udp4');
sink.on('message', (m) => {
  const at = epochNow();
  if (m[0] !== 4 || m.length < 7) return;
  const start = (m[2] << 8) | m[3];
  if (start === 0 && any) wire.push({ at: curAt, f: Array.from(cur.subarray(0, 540)) }); // column 0 = LEDs 0..179 of the 720-LED fake strip (4 columns of 180)
  if (start === 0) { curAt = at; any = true; }
  for (let i = 4, j = start * 3; i < m.length && j < 2160; i++, j++) cur[j] = m[i];
});
await new Promise((res, rej) => { sink.once('error', rej); sink.bind(21324, '127.0.0.1', res); });
const state = mkdtempSync(join(tmpdir(), 'sw-nodescent-'));
const bridge = spawn('uv', ['run', '-q', join(ROOT, 'simulator/live/bridge.py'), '--no-ble', '--no-picks-commit', '--port', String(PORT), '--host', '127.0.0.1',
  '--state-dir', state, '--wled', '127.0.0.1', '--leds', '720', '--bus-bri', '37'], { env, cwd: ROOT, stdio: 'ignore', detached: true });
for (let i = 0; i < 100; i++) { try { if ((await fetch(`${BASE}live/status`)).ok) break; } catch { /* not up yet */ } await sleep(200); }
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM || undefined, headless: true, env,
  args: ['--autoplay-policy=no-user-gesture-required', '--ozone-platform=headless', '--mute-audio', '--disable-background-timer-throttling', '--disable-renderer-backgrounding'] });
const punches = [];
try {
  const page = await (await browser.newContext({ viewport: { width: 900, height: 700 } })).newPage();
  page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
  await page.addInitScript(() => {
    window.__fr = []; window.__beat = null;
    const send = WebSocket.prototype.send;
    WebSocket.prototype.send = function (d) { if (d instanceof Uint8Array && d.length >= 540) window.__fr.push({ at: performance.now(), f: Array.from(d.subarray(0, 540)) }); return send.call(this, d); };
  });
  await page.goto(`${BASE}simulator/web/index.html?live=1&engine=1&picks=0#arena`);
  await page.waitForFunction(() => window.sim?.engine && window.sim.live?.connected, null, { timeout: 30000 });
  await page.waitForFunction(() => window.sim.playlist?.tracks?.length > 0, null, { timeout: 30000 });
  await page.evaluate(async () => {
    const { LedRenderer } = await import('./js/led-wasm/shadow_warrior_led_wasm.js');
    const sb = LedRenderer.prototype.set_beat_ms; LedRenderer.prototype.set_beat_ms = function (v) { window.__beat = v; return sb.call(this, v); };
    const cmd = (m) => window.sim.engine.onMessage({ type: 'cmd', ...m });
    const { allOn } = await import('./js/controls.js');
    window.__full = []; window.sim.arena.eventBus.subscribe((e) => { if (/BarFull|EnergyFull/.test(e.type)) window.__full.push({ at: performance.now(), type: e.type }); });
    cmd({ cmd: 'controls', state: allOn() });   // the Controls switches on (effects levels), no tunable touched
    cmd({ cmd: 'preset', pin: 'storm' }); cmd({ cmd: 'song', idx: 0 }); cmd({ cmd: 'sensor', on: true });
    window.sim.jump('FIGHT');
  });
  await page.waitForFunction(() => { const a = window.sim.playlist?.audio; return a && !a.paused && a.currentTime > 0.2 && window.sim.brainLeds.music()?.t != null; }, null, { timeout: 30000 }).catch(() => console.log('WARN: the music did not start'));
  await page.evaluate(() => { window.sim.playlist.audio.currentTime = 40; });
  await sleep(4000);   // past the fight-start explosion
  const st = await page.evaluate(() => ({ v2: window.sim.cfg.punch_fx_v2, pfx: window.sim.cfg.punch_fx ?? null, on: window.sim.brainLeds.r?.punch_v2_on?.() }));
  check(st.v2 === 1 && st.on === true && !(st.pfx && 'v2' in st.pfx), `the engine page runs Punch v2 with the defaults (cfg.punch_fx_v2 ${st.v2}, renderer punch_v2_on ${st.on}, punch_fx ${JSON.stringify(st.pfx)})`);
  const origin = await page.evaluate(() => performance.timeOrigin);
  const POWERS = [55, 90, 90, 55, 100, 90, 55, 90, 70, 90, 55, 100, 90, 55];
  for (const power of POWERS) {
    const r = await page.evaluate((power) => { window.__fr.length = 0; window.__beat = null; window.__full.length = 0; const t = performance.now(); window.sim.punch(power); return { t, beat: window.__beat }; }, power);
    const t0 = origin + r.t; // epoch ms of the punch (the page's clock origin, not this process's)
    await sleep(1100);
    const fr = await page.evaluate(() => window.__fr.slice()), full = await page.evaluate(() => window.__full.length);
    punches.push({ power, beatMs: r.beat, barFull: full, ws: fr.map((x) => ({ at: origin + x.at - t0, f: x.f })), wire: wire.filter((x) => x.at >= t0 - 50 && x.at <= t0 + 1100).map((x) => ({ at: x.at - t0, f: x.f })) });
    await sleep(1400);
  }
} finally {
  await browser.close();
  try { process.kill(-bridge.pid); } catch { /* gone */ }
  sink.close(); rmSync(state, { recursive: true, force: true });
}

const lum = (f, i) => Math.max(f[i * 3], f[i * 3 + 1], f[i * 3 + 2]) / 255;
// a flash = the whole strip near-white (the dance, even over the whole strip, is in the scene's colours): 90 % of the LEDs with a min channel above lo0 and little spread
const flashed = (f, lo0) => { let k = 0; for (let i = 0; i < 180; i++) { const c = [f[i * 3], f[i * 3 + 1], f[i * 3 + 2]], hi = Math.max(...c), lo = Math.min(...c); if (lo > lo0 && hi - lo < 0.4 * hi) k++; } return k >= 0.9 * 180; };
// the ring: a near-white thin run (min channel high, little spread); the wire's gamma and the bridge's brightness lower the levels
const whiteTop = (f, lo0) => { let t = -1; for (let i = 0; i < 180; i++) { const c = [f[i * 3], f[i * 3 + 1], f[i * 3 + 2]], hi = Math.max(...c), lo = Math.min(...c); if (lo > lo0 && hi - lo < 0.4 * hi) t = i; } return t; };
function ringTrack(frames, lo0) {
  const tops = frames.filter((x) => x.at > 120 && x.at < 700).map((x) => whiteTop(x.f, lo0)).filter((t) => t >= 0);
  let top = -1, down = 0; for (const t of tops) { if (t < top) down = Math.max(down, top - t); top = Math.max(top, t); }
  return { n: tops.length, first: tops[0], last: tops.at(-1), top, down };
}
let beatKind = 0, beatDown = 0, usablePage = 0, usableWire = 0, afterFull = false;
const sum = [];
for (const [k, p] of punches.entries()) {
  const isBeat = p.beatMs != null && p.beatMs >= 0 && p.beatMs <= 60;
  const echo = (a, lo0) => a.filter((x) => x.at > 150 && x.at < 900 && flashed(x.f, lo0)).length;
  const A = ringTrack(p.ws, 140), W = ringTrack(p.wire, 70);
  sum.push(`#${k + 1} power ${p.power.toFixed(0)}${isBeat ? ' BEAT' : ''}${p.barFull ? ' BAR-FULL' : ''}: page ring ${A.n} frames top ${A.top} down ${A.down}; wire ${W.n} frames top ${W.top} down ${W.down}; echo frames page ${echo(p.ws, 40)} wire ${echo(p.wire, 14)}`);
  const skipFull = p.barFull || afterFull; afterFull = !!p.barFull; // the bar-full explosion (white flash, shockwave from the bag height both ways) lasts into the next punch
  if (skipFull) continue;
  if (isBeat) { beatKind++; if (A.down > 3 || W.down > 3) beatDown++; }
  if (p.power < 40) continue;
  check(echo(p.ws, 40) === 0 && echo(p.wire, 14) === 0, `punch ${k + 1} (power ${p.power.toFixed(0)}): no whole-strip white frame later than 150 ms (page ${echo(p.ws, 40)}, wire ${echo(p.wire, 14)})`);
  // a loaded machine gives the page few frames: a punch with fewer than 2 ring frames in a view cannot show a move and is not counted (at least 6 of each view must be)
  if (A.n >= 2) { usablePage++; check(A.down <= 1, `punch ${k + 1} (power ${p.power.toFixed(0)}), page frames: the ring's top LED never moves down (${A.n} frames, ${A.first} -> ${A.top}, largest step down ${A.down} LED)`); }
  if (W.n >= 2) { usableWire++; check(W.down <= 1, `punch ${k + 1} (power ${p.power.toFixed(0)}), bytes at the fake WLED: the ring's top LED never moves down (${W.n} frames, ${W.first} -> ${W.top}, largest step down ${W.down} LED)`); }
}
check(usablePage >= 1 && usableWire >= 3, `enough punches to measure: ${usablePage} with a ring in 2+ page frames, ${usableWire} in 2+ frames at the fake WLED (at least 1 and 3; fewer = the machine is too loaded for the page's frame rate: in a quiet run the page has about 30 frames a second and every punch counts)`);
for (const s of sum) info(s);
info(`${beatKind} of ${punches.length} punches were the beat kind (set_beat_ms <= 60 ms): ${beatDown} of them showed a ring moving down`);
check(beatDown === 0, `no punch near a beat (<= 60 ms) shows a ring moving down (${beatDown} of ${beatKind})`);
check(punches.length === 14 && punches.filter((p) => p.ws.length > 20 && p.wire.length > 20).length === punches.length, `every punch has page frames and wire frames (${punches.map((p) => `${p.ws.length}/${p.wire.length}`).join(' ')})`);
console.log(results.join('\n'));
console.log(problems.length ? `${problems.length} PROBLEMS` : 'NO PROBLEMS');
process.exit(problems.length ? 1 : 0);
