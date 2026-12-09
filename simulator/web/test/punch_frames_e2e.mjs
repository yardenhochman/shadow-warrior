// The punch response on the REAL bridge-bound strip frames (Yarden 5.12: "often no flash, and a falling effect right after the hit"):
// the page is opened with ?live=1 against a bridge, every binary frame it sends over the live WebSocket is captured (what LiveLink.frame
// writes to the strip, after the 35 fps limit), then a series of punches of every power and spacing is played and checked on those frames:
//  (a) every punch produces a flash frame (lower part of the strip lit, rising over the frame before) within 110 ms of the hit;
//  (b) after an isolated weak punch (apart from its flash, one colour on the whole strip) nothing lights the top quarter (where the timing segment starts) until its flash, rise and fall are over,
//      and then the lit region first climbs, then falls;
//  (c) with the beat and drum lights on, they duck while a punch plays and the flash still shows.
//   WLED_HOST= uv run simulator/live/bridge.py --no-ble --port <port> --host 127.0.0.1
//   SIM_URL=http://127.0.0.1:<port>/simulator/web/index.html PLAYWRIGHT_CORE=... CHROMIUM=/usr/bin/chromium node simulator/web/test/punch_frames_e2e.mjs
// A bug this still misses: a flash that is on the wire but too dim to see on the real strip (the check is on byte values, not on a camera).
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_CORE || 'playwright-core');
const URL = (process.env.SIM_URL || 'http://127.0.0.1:8765/simulator/web/index.html') + '?live=1';
const env = { ...process.env }; delete env.DISPLAY; delete env.WAYLAND_DISPLAY;
const problems = [], results = [];
const check = (ok, what) => { (ok ? results : problems).push(what); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM || undefined, headless: true, env, args: ['--autoplay-policy=no-user-gesture-required', '--ozone-platform=headless'] });
const page = await (await browser.newContext({ viewport: { width: 1280, height: 900 } })).newPage();
page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
await page.addInitScript(() => {
  window.__frames = [];
  const send = WebSocket.prototype.send;
  WebSocket.prototype.send = function (d) {
    if (d instanceof Uint8Array && d.length >= 540) {
      const n = d.length / 3; let low = 0, top = 0, all = 0, uni = true;
      for (let i = 0; i < n; i++) { if (d[i * 3] !== d[0] || d[i * 3 + 1] !== d[1] || d[i * 3 + 2] !== d[2]) uni = false; const v = Math.max(d[i * 3], d[i * 3 + 1], d[i * 3 + 2]) / 255; all += v; if (i < n * 0.3) low += v; if (i >= n * 0.75) top += v; }
      let hi = -1; for (let i = 0; i < n; i++) if (Math.max(d[i * 3], d[i * 3 + 1], d[i * 3 + 2]) / 255 > 0.2) hi = i;
      window.__frames.push({ t: performance.now(), low: low / (n * 0.3), top: Math.max(0, top / (n * 0.25)), all: all / n, hi, uni });
    }
    return send.call(this, d);
  };
});
await page.goto(URL);
await page.waitForFunction(() => window.sim && window.sim.state === 'IDLE' && window.sim.live?.connected, null, { timeout: 15000 });
  await page.evaluate(() => { window.sim.cfg.punch_fx_v2 = 0; window.sim.brainLeds.updateFightLook(); }); // this test is of the old punch; Punch v2 is the default since 8.12
await page.evaluate(() => window.sim.jump('FIGHT')); await sleep(2500);
const frames = () => page.evaluate(() => window.__frames);
const punchAt = (p) => page.evaluate((p) => { const t = performance.now(); window.sim.punch(p); return t; }, p);

// ---- (b) one isolated weak punch
await page.evaluate(() => { window.__frames.length = 0; });
const t0 = await punchAt(25); await sleep(1600);
let fr = (await frames()).filter((f) => f.t >= t0 - 100);
const after = fr.filter((f) => f.t >= t0);
check(after.length > 10, `frames reach the bridge socket while fighting (${after.length} in 1.6 s)`);
const base = after.filter((f) => f.t < t0 + 330 && !f.uni); // the flash is the whole strip (one colour), not the timing segment
check(Math.max(...base.map((f) => f.top)) < 0.12, `no light in the top quarter during the flash, rise and fall (max ${Math.max(...base.map((f) => f.top)).toFixed(2)})`);
const his = after.filter((f) => f.t >= t0 + 110 && f.t < t0 + 580).map((f) => f.hi); // after the flash
while (his.length > 1 && (his[0] >= 80 || his[1] < his[0] - 10)) his.shift(); // the tail of the flash
const pk = his.indexOf(Math.max(...his));
check(his.length > 4 && pk > 0 && his[pk] > his[0] + 10 && his.slice(pk).some((h) => h < his[pk] - 10), `the lit region climbs then falls (top LED ${his.join(',')})`);
check(after[0].low > 0.25 || after[1]?.low > 0.25, `the first frames after the hit are the flash (lower-part level ${after[0].low.toFixed(2)}, ${after[1]?.low.toFixed(2)})`);

// ---- (a) every punch, every power, every spacing
const gaps = [900, 600, 250, 120, 50, 400, 150, 80, 700, 30];
const powers = [15, 30, 55, 75, 100, 20, 90, 45, 65, 25];
await page.evaluate(() => { window.__frames.length = 0; });
const hits = [];
for (let i = 0; i < 40; i++) { hits.push({ t: await punchAt(powers[i % 10]), p: powers[i % 10] }); await sleep(gaps[(i * 3) % 10]); }
await sleep(400);
fr = await frames();
let missing = 0; const detail = [];
for (const [hi, h] of hits.entries()) {
  const near = hi > 0 && h.t - hits[hi - 1].t < 400; // within another punch's rise a flash cannot out-shine it: then only its absolute level counts (>= 0.45)
  const win = fr.filter((f) => f.t >= h.t - 1 && f.t <= h.t + 110);
  const prev = [...fr].reverse().find((f) => f.t < h.t);
  const ok = win.some((f) => (near ? f.low >= 0.45 : f.low >= 0.25 && (f.low >= (prev?.low ?? 0) + 0.08 || f.low >= 0.6)));
  if (!ok) { missing++; detail.push(`${h.p}@${Math.round(h.t)}: ${win.map((f) => f.low.toFixed(2)).join(',')} prev ${prev?.low.toFixed(2)}`); }
}
check(missing === 0, `all ${hits.length} punches (power 15-100, 30 ms to 900 ms apart) have a flash frame on the bridge socket${missing ? `; missing ${missing}: ${detail.slice(0, 4).join(' | ')}` : ''}`);

// ---- (c) beat and drums on: they duck during the punch
await page.evaluate(() => { window.sim.brainLeds.beatOn = true; window.sim.brainLeds.beat.drums = 1; });
const d = await page.evaluate(async () => { const b = window.sim.brainLeds; b.punch(60); const during = b.punchDuck(); await new Promise((r) => setTimeout(r, 1500)); return { during, later: b.punchDuck() }; });
check(d.during <= 0.11 && d.later >= 0.99, `beat and drum lights duck during a punch (x${d.during.toFixed(2)}) and return after it (x${d.later.toFixed(2)})`);
await page.evaluate(() => { window.__frames.length = 0; });
const tb = await punchAt(60); await sleep(300);
const fb = (await frames()).filter((f) => f.t >= tb && f.t <= tb + 110);
check(fb.some((f) => f.low >= 0.25), `flash still shows with the beat layer on (${fb.map((f) => f.low.toFixed(2)).join(',')})`);
await browser.close();
for (const r of results) console.log(`ok   ${r}`);
for (const p of problems) console.log(`FAIL ${p}`);
console.log(problems.length ? `${problems.length} PROBLEMS` : 'NO PROBLEMS');
process.exit(problems.length ? 1 : 0);
