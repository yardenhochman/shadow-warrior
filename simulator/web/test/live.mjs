// Headless check of live hardware mode against a running bridge (simulator/live/bridge.py):
// the page connects, streams strip frames at ~35 fps that match the rendered LEDs, the
// bridge forwards them to WLED, and a bridge punch message lands as a counted FIGHT punch.
//   uv run simulator/live/bridge.py --port 8090 &
//   PLAYWRIGHT_CORE=<path to playwright-core> CHROMIUM=/usr/bin/chromium node simulator/web/test/live.mjs
// Env: LIVE_URL (default http://127.0.0.1:8090/), WLED_HOST (optional: also GET its
// /json/info once and require live: true), SHOTS (screenshot dir). Exits 1 on any problem.
import { createRequire } from 'module';
import { mkdirSync } from 'fs';
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_CORE || 'playwright-core');

const BASE = (process.env.LIVE_URL || 'http://127.0.0.1:8090/').replace(/\/?$/, '/');
const OUT = process.env.SHOTS || 'sim-shots'; mkdirSync(OUT, { recursive: true });
const env = { ...process.env }; delete env.DISPLAY; delete env.WAYLAND_DISPLAY;
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM || undefined, headless: true, env, args: ['--ozone-platform=headless', '--autoplay-policy=no-user-gesture-required'] });
const problems = [], results = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const status = async () => (await fetch(`${BASE}live/status`)).json();

const page = await (await browser.newContext({ viewport: { width: 1280, height: 900 } })).newPage();
// A 409 is GET /live/threshold under --no-ble (the Shout section asks for the bag threshold): expected here, as in engine_remote.mjs.
page.on('console', (m) => { if (m.type() === 'error' && !/status of 409/.test(m.text())) problems.push(`console.error: ${m.text()}`); });
page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
await page.goto(BASE); // bridge redirects to index.html?live=1
await page.waitForFunction(() => window.sim?.live?.connected, null, { timeout: 8000 });
if (await page.isHidden('#livePanel')) problems.push('live panel hidden');

// Resampler: 90 LEDs per column -> 45, area average; serpentine reverses odd columns.
const unit = await page.evaluate(async () => {
  const { resampleColumn, stripFrame, unstripFrame } = await import('./js/live.js');
  const src = new Float32Array(90 * 3); for (let i = 0; i < 90; i++) src[i * 3] = i < 45 ? 1 : 0;
  const out = new Uint8Array(45 * 3); resampleColumn(src, 90, 45, out, 0);
  const rig = { n: 4, cols: [0, 1, 2, 3].map((c) => Float32Array.from({ length: 12 }, (_, k) => (k % 3 === 0 ? (c + 1) / 4 * (k / 3 + 1) / 4 : 0))) };
  const s = stripFrame(rig, 8, true, new Uint8Array(24), 'four');
  // one column (the default): per-LED max over the columns, over the whole strip (8 LEDs from 4)
  const r2 = { n: 4, cols: [0, 1, 2, 3].map(() => new Float32Array(12)) };
  r2.cols[0][0] = 1;            // red at the base of column 1
  r2.cols[2][3 * 3 + 2] = 0.5;  // blue at the top of column 3 (a punch on one column)
  r2.cols[1][3 * 3 + 2] = 0.2;  // dimmer blue on column 2: the max wins
  const o = stripFrame(r2, 8, true, new Uint8Array(24));
  // remotes: a one-column strip frame back onto the rig = the same column on every column
  const rig4 = { n: 0, cols: [], setColumns() {}, resize(n) { this.n = n; this.cols = [0, 1, 2, 3].map(() => new Float32Array(n * 3)); } };
  unstripFrame(o, 8, true, rig4, 'one');
  return { half: [out[0], out[21 * 3], out[23 * 3], out[44 * 3]], serp: [s[0], s[3], s[6], s[9]],
    one: [o[0], o[3], o[6 * 3 + 2], o[7 * 3 + 2], o[2 * 3], o[2 * 3 + 2]], back: rig4.cols.map((c) => Math.round(c[7 * 3 + 2] * 255)).join(), n4: rig4.n };
});
if (unit.half.join() !== '255,255,0,0') problems.push(`resample edge wrong: ${unit.half}`);
if (unit.serp[2] <= unit.serp[3]) problems.push(`serpentine column 2 not reversed: ${unit.serp}`);
if (unit.one.join() !== '255,255,128,128,0,0') problems.push(`one-column strip frame wrong (want base red, top blue = max 0.5, middle dark): ${unit.one}`);
if (unit.back !== '128,128,128,128' || unit.n4 !== 8) problems.push(`one-column frame back on the rig: every column the whole strip (${unit.back}, ${unit.n4} LEDs)`);
results.push(`resampler ok: ${unit.half} serpentine ${unit.serp} one column ${unit.one}`);

// Frames: count what the bridge receives over 3 s and compare one sent frame with the rig.
await page.evaluate(() => {
  const l = window.sim.live, send = l.ws.send.bind(l.ws);
  l.ws.send = (buf) => { window.__lastFrame = Array.from(buf); window.__lastCols = window.sim.rig.cols.map((c) => Array.from(c)); send(buf); };
});
await page.evaluate(() => window.sim.setSensor(true));
await page.waitForFunction(() => window.sim.state === 'WARMING', null, { timeout: 8000 });
await page.evaluate(() => window.sim.sm.transition('FIGHT'));
const s0 = await status(); await sleep(3000); const s1 = await status();
const fps = (s1.wled.frames - s0.wled.frames) / 3;
results.push(`bridge received ${fps.toFixed(1)} frames/s, streaming=${s1.wled.streaming}, WLED ${s1.wled.host} ${s1.wled.leds} LEDs`);
if (fps < 25 || fps > 45) problems.push(`frame rate ${fps.toFixed(1)} outside 25-45`);
if (!s1.wled.streaming) problems.push('bridge not streaming');
// The sent frame vs the rendered columns: `one` (default) = the per-LED max of all columns over the
// whole strip; `four` = the first four columns side by side.
const compare = () => page.evaluate(() => {
  const f = window.__lastFrame, all = window.__lastCols, one = window.sim.live.layout === 'one';
  const cols = one ? [all[0].map((_, i) => Math.max(...all.map((c) => c[i])))] : all.slice(0, 4);
  const per = Math.floor(f.length / 3 / (one ? 1 : 4));
  let maxErr = 0, lit = 0;
  for (let c = 0; c < cols.length; c++) for (let j = 0; j < per; j++) for (let k = 0; k < 3; k++) {
    const n = cols[c].length / 3, a = j * n / per, b = a + n / per; let s = 0;
    for (let i = Math.floor(a); i < Math.ceil(b); i++) s += cols[c][i * 3 + k];
    const want = Math.round(Math.min(1, s / (Math.ceil(b) - Math.floor(a))) * 255), got = f[(c * per + j) * 3 + k];
    maxErr = Math.max(maxErr, Math.abs(want - got)); if (got > 20) lit++;
  }
  return { len: f.length, maxErr, lit, layout: window.sim.live.layout };
});
const cmp = await compare();
if (cmp.layout !== 'one') problems.push(`default strip layout ${cmp.layout}, want one column`);
results.push(`sent frame ${cmp.len} bytes, max diff vs rendered LEDs ${cmp.maxErr}, ${cmp.lit} lit channels`);
if (cmp.len !== s1.wled.leds * 3) problems.push(`frame length ${cmp.len} != ${s1.wled.leds} x 3`);
if (cmp.maxErr > 1) problems.push(`sent frame differs from rendered LEDs by ${cmp.maxErr}`);
if (cmp.lit < 10) problems.push('FIGHT frame looks black');
// Strip layout 4 columns: chosen in the Live panel, saved, frames follow
await page.selectOption('#liveLayout', 'four'); await sleep(300);
const c4 = await compare();
const saved4 = await page.evaluate(() => JSON.parse(localStorage.getItem('sw-sim-prefs-v1') || '{}').liveLayout);
results.push(`4 columns: max diff ${c4.maxErr}, saved ${saved4}, serpentine enabled ${await page.isEnabled('#liveSerp')}`);
if (c4.layout !== 'four' || c4.maxErr > 1 || saved4 !== 'four') problems.push(`4-column layout: ${JSON.stringify(c4)} saved ${saved4}`);
if (!(await page.isEnabled('#liveSerp'))) problems.push('serpentine disabled in 4 columns');
await page.selectOption('#liveLayout', 'one'); await sleep(200);
if (await page.isEnabled('#liveSerp')) problems.push('serpentine still enabled in one-column layout');

if (process.env.WLED_HOST) {
  const info = await (await fetch(`http://${process.env.WLED_HOST}/json/info`)).json();
  results.push(`WLED /json/info: live=${info.live} lm="${info.lm}" lip=${info.lip}`);
  if (!info.live) problems.push('WLED not in realtime mode');
}

// Punch round trip through the bridge (same message a bag punch produces).
const p0 = await page.evaluate(() => window.sim.arena.currentSessionPunches);
const r = await (await fetch(`${BASE}live/punch?power=80`, { method: 'POST' })).json();
await page.waitForFunction((n) => window.sim.arena.currentSessionPunches > n, p0, { timeout: 3000 }).catch(() => {});
const p1 = await page.evaluate(() => ({ n: window.sim.arena.currentSessionPunches, max: window.sim.arena.currentSessionMaxPower }));
results.push(`bridge punch (clients ${r.clients}): session punches ${p0} -> ${p1.n}, max power ${p1.max.toFixed(0)}`);
if (p1.n !== p0 + 1 || Math.round(p1.max) !== 80) problems.push('bridge punch not counted as an 80-power FIGHT punch');
await sleep(150);
await page.screenshot({ path: `${OUT}/live-fight.png` });
for (const e of await page.evaluate(() => window.sim.errors)) problems.push(`loop error: ${e}`);
results.push(`status line: ${await page.textContent('#wledStatus')} | ${await page.textContent('#bagStatus')}`);
await browser.close();
console.log(results.join('\n'));
console.log(problems.length ? `PROBLEMS (${problems.length}):\n${problems.join('\n')}` : 'NO PROBLEMS');
process.exit(problems.length ? 1 : 0);
