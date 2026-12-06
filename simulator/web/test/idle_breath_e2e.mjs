// The STANDBY breath on the wire (Yarden 6.12: "the light in standby should be the breaths we talked about"; docs/GAME.md
// "Standby breath", brain-rs/docs/LEDS.md "Standby: the breathing look"). The engine page (?engine=1&picks=0) on its own bridge,
// a short cooldown (COOLDOWN drains to dark), then IDLE: every UDP packet the bridge sends to a fake WLED is recorded.
// Checks on the IDLE wire frames (the bytes the real strip gets before WLED's master brightness):
//  - one colour, Yarden's lab values (hue 138: green, a little blue, no red);
//  - uniform: every LED of a packet the same bytes (snap: whole duty levels, so the bridge's dither draws no lines; needs the
//    bridge started with --bus-bri 37, as the home strip);
//  - it breathes: the strip mean peaks above a visible floor (PEAK_MIN wire bytes: at the home strip's bus brightness 37 the old
//    breath peaked at ~33, ~5/255 duty, and read as black) and its troughs stay lit (never dark);
//  - the period is the spec's (4 s breath; any value in 3..5 s passes);
//  - smooth: no packet-to-packet change of the strip mean above STEP_MAX bytes, from the end of COOLDOWN through the
//    first breath (eases in from dark, never a black-to-bright jump);
// then Stop installation: the strip goes dark (black packets) and stays dark while stopped, and Start brings the breath back.
//   WLED_HOST= uv run simulator/live/bridge.py --no-ble --no-picks-commit --port <free port> --host 127.0.0.1 --wled 127.0.0.81 --bus-bri 37
//   LIVE_URL=http://127.0.0.1:<port>/ FAKE_WLED=127.0.0.81 PLAYWRIGHT_CORE=... CHROMIUM=/usr/bin/chromium [IDLE_SEC=20] [OUT=dir] \
//     node simulator/web/test/idle_breath_e2e.mjs
// OUT=<dir> writes idle_frames.json (t, 180 x RGB per packet) for the time-strip PNG.
// A bug this still misses: how the breath looks on the real LEDs (WLED's own gamma and the bus brightness 37 dither); look at it.
import { createRequire } from 'module';
import { writeFileSync, mkdirSync } from 'fs';
import dgram from 'dgram';
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_CORE || 'playwright-core');
const BASE = (process.env.LIVE_URL || 'http://127.0.0.1:8781/').replace(/\/?$/, '/');
if (/:8091\//.test(BASE)) { console.log('refusing to drive the live :8091 bridge'); process.exit(2); }
const FAKE = process.env.FAKE_WLED || '127.0.0.81';
if (FAKE === '192.168.1.203') { console.log('refusing to stand in for the real strip'); process.exit(2); }
const IDLE_SEC = Number(process.env.IDLE_SEC || 20);
// Smoothness in duty levels: snapped, the breath moves in whole levels, one level = 256 / 38 = 6.7 wire bytes at bus 37 (the
// strip cannot show less). At its steepest the 4 s breath climbs ~0.6 level per frame, so two packets g frame times apart may
// differ by up to ceil(SLOPE * g) + 1 levels (rounding to whole levels adds one), plus one for send jitter: g is measured at
// the fake WLED, and a packet sent late then one on time squeeze a longer render step into a short gap. A cut from the
// cooldown's dark to the floor is 4-5 levels in one frame (over the 3 allowed), and the first-packets check catches it too.
const PEAK_MIN = 80, TROUGH_MIN = 8, LEVEL = 256 / 38, SLOPE = 0.65, PERIOD = [3, 5], EASE_MS = 4200;
const env = { ...process.env }; delete env.DISPLAY; delete env.WAYLAND_DISPLAY;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const problems = [], results = [];
const check = (ok, msg) => { if (!ok) problems.push(msg); results.push(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); };

// Fake WLED: DNRGB packets [4, timeout, start hi, start lo, RGB...]; 180 LEDs fit one packet.
const wire = [];
const udp = dgram.createSocket('udp4');
udp.on('message', (m) => { if (m[0] === 4 && m.length >= 4 + 540 && m[2] === 0 && m[3] === 0) wire.push({ t: performance.now(), d: Array.from(m.subarray(4, 4 + 540)) }); });
await new Promise((res, rej) => { udp.once('error', rej); udp.bind(21324, FAKE, res); });

const browser = await chromium.launch({ executablePath: process.env.CHROMIUM || undefined, headless: true, env,
  args: ['--autoplay-policy=no-user-gesture-required', '--ozone-platform=headless', '--mute-audio', '--disable-background-timer-throttling', '--disable-renderer-backgrounding'] });
const marks = {};
try {
  const page = await (await browser.newContext({ viewport: { width: 900, height: 700 } })).newPage();
  page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
  await page.goto(BASE + 'simulator/web/index.html?live=1&engine=1&picks=0#arena');
  await page.waitForFunction(() => window.sim?.engine && window.sim.live?.connected, null, { timeout: 20000 });
  await page.evaluate(async () => {
    const cmd = (m) => window.sim.engine.onMessage({ type: 'cmd', ...m });
    const { allOn } = await import('./js/controls.js');
    cmd({ cmd: 'controls', state: allOn() });
    cmd({ cmd: 'tunables', values: { cooldown_duration_sec: 4 } });
    cmd({ cmd: 'sensor', on: false });
    cmd({ cmd: 'presence', force: false });
  });
  await sleep(500);
  await page.evaluate(() => window.sim.jump('COOLDOWN'));
  for (let i = 0; i < 150 && marks.idle == null; i++) { // the cooldown ends by itself: COOLDOWN -> IDLE
    if (await page.evaluate(() => window.sim.state) === 'IDLE') marks.idle = performance.now();
    else await sleep(50);
  }
  check(marks.idle != null, 'the engine went from COOLDOWN to IDLE by itself');
  marks.cdEnd = marks.idle ?? performance.now();
  await sleep(IDLE_SEC * 1000);
  marks.idleState = await page.evaluate(() => window.sim.state);
  marks.stop = performance.now();
  await page.evaluate(() => window.sim.setStopped(true));
  await sleep(4000);
  marks.stopState = await page.evaluate(() => window.sim.state);
  marks.start = performance.now();
  await page.evaluate(() => window.sim.setStopped(false));
  await sleep(4000);
  marks.end = performance.now();
} finally { await browser.close(); udp.close(); }

const mean = (d) => { let s = 0; for (let i = 0; i < 180; i++) s += d[i * 3 + 1]; return s / 180; }; // green, the breath's main channel
const span = (a, b) => wire.filter((f) => f.t >= a && f.t < b);
check(marks.idleState === 'IDLE', `still IDLE after ${IDLE_SEC} s (${marks.idleState})`);
const idle = span(marks.idle, marks.stop);
check(idle.length > IDLE_SEC * 25, `${idle.length} packets at the fake WLED in ${IDLE_SEC} s of IDLE`);
const m = idle.map((f) => mean(f.d));
const max = Math.max(...m), avg = m.reduce((a, b) => a + b, 0) / Math.max(1, m.length);
const settled = idle.filter((f) => f.t > marks.idle + EASE_MS + 500).map((f) => mean(f.d)); // after the ease-in from the cooldown's dark
const trough = Math.min(...settled);
let red = 0, blueOver = 0, mixed = 0;
for (const f of idle) for (let i = 0; i < 180; i++) { red = Math.max(red, f.d[i * 3]); blueOver += f.d[i * 3 + 2] > f.d[i * 3 + 1]; }
for (const f of idle) if (f.d.some((b, i) => b !== f.d[i % 3])) mixed++;
let maxByte = 0; for (const f of idle) for (let i = 0; i < 180; i++) maxByte = Math.max(maxByte, f.d[i * 3 + 1]);
console.log(`IDLE wire: strip mean max ${max.toFixed(1)}, mean ${avg.toFixed(1)}, trough ${trough.toFixed(1)}, max LED byte ${maxByte}` +
  ` (home bus 37: peak duty ~${(max * 38 / 256).toFixed(1)}/255)`);
check(red === 0 && blueOver === 0, `green (hue 138): red at most ${red}, blue over green on ${blueOver} LEDs`);
check(mixed === 0, `uniform (snap): ${mixed} of ${idle.length} packets have LEDs that differ`);
check(max >= PEAK_MIN, `the breath peaks above a visible floor: strip mean ${max.toFixed(1)} >= ${PEAK_MIN} wire bytes`);
check(trough >= TROUGH_MIN && trough < 0.7 * max, `the troughs stay lit and read as a breath: ${trough.toFixed(1)} (>= ${TROUGH_MIN}, < 70 % of the peak)`);
// period: the peaks of the strip mean (a 0.5 s running mean first: the bridge's dither moves single LEDs by one level)
const sm = idle.map((f, k) => { const w = idle.filter((g) => Math.abs(g.t - f.t) < 250); return { t: f.t, v: w.reduce((a, g) => a + mean(g.d), 0) / w.length, k }; });
const peaks = [];
for (let k = 1; k < sm.length - 1; k++) {
  const s = sm[k];
  if (s.t < marks.idle + 1000) continue;
  const near = sm.filter((x) => Math.abs(x.t - s.t) < 1500);
  if (s.v >= Math.max(...near.map((x) => x.v)) && s.v > trough + 0.5 * (max - trough) && (!peaks.length || s.t - peaks.at(-1) > 2000)) peaks.push(s.t);
}
const gaps = peaks.slice(1).map((p, i) => (p - peaks[i]) / 1000);
const period = gaps.length ? gaps.reduce((a, b) => a + b, 0) / gaps.length : null;
check(period != null && period >= PERIOD[0] && period <= PERIOD[1], `period ${period?.toFixed(2)} s from ${peaks.length} peaks (spec 4 s; ${PERIOD.join('..')} passes)`);
// smoothness from the last cooldown second through the whole IDLE window
const all = span(marks.cdEnd - 1000, marks.stop);
// Per frame time (1/30 s): the change since the last packet at least a frame earlier, divided by the frames between them,
// so a page stall on a busy PC (the next frame catches up with the clock) is not counted as a jump, while a cut is.
let worst = 0, at = 0, stalls = 0, over = null;
for (let k = 1; k < all.length; k++) {
  if (all[k].t - all[k - 1].t > 70) stalls++;
  const g = Math.max(1, (all[k].t - all[k - 1].t) / (1000 / 30)), lv = Math.round(Math.abs(mean(all[k].d) - mean(all[k - 1].d)) / LEVEL);
  const allowed = Math.ceil(SLOPE * g) + 2;
  if (lv / allowed > worst) { worst = lv / allowed; at = (all[k].t - marks.idle) / 1000; over = `${lv} levels in ${g.toFixed(1)} frame times (allowed ${allowed})`; }
}
check(worst <= 1, `smooth: worst step ${over} at ${at.toFixed(2)} s of IDLE; ${stalls} page stalls over 70 ms`);
const first = idle.slice(0, 3).map((f) => mean(f.d));
check(first.every((v) => v < 0.5 * max), `eases in from the cooldown's dark, no jump to bright: first IDLE packets ${first.map((v) => v.toFixed(1)).join(', ')}`);
// Stop installation: dark
check(marks.stopState === 'SUSPENDED', `Stop installation: the arena is OFF (${marks.stopState})`);
const stopped = span(marks.stop + 500, marks.start);
check(stopped.length > 40 && stopped.every((f) => f.d.every((b) => b === 0)), `stopped: ${stopped.length} packets, all black (lit: ${stopped.filter((f) => f.d.some((b) => b > 0)).length})`);
const again = span(marks.start + 2500, marks.end).map((f) => mean(f.d));
check(again.length > 20 && Math.max(...again) > 2 * TROUGH_MIN, `Start: the breath comes back (strip mean up to ${Math.max(...again).toFixed(1)})`);
const back = span(marks.start, marks.start + 800).map((f) => mean(f.d));
check(back.length > 10 && back.every((v) => v < 0.5 * max), `Start: it rises from dark again, no jump to bright (${back.slice(0, 4).map((v) => v.toFixed(1)).join(', ')} ...)`);

if (process.env.OUT) {
  mkdirSync(process.env.OUT, { recursive: true });
  writeFileSync(process.env.OUT + '/idle_frames.json', JSON.stringify({ idle_sec: IDLE_SEC, max, avg, trough, period, frames: idle.map((f) => ({ t: (f.t - marks.idle) / 1000, d: f.d })) }));
}
console.log(results.join('\n'));
if (problems.length) { console.log(`\n${problems.length} problem(s)`); process.exit(1); }
console.log(`\nall ${results.length} checks passed`);
