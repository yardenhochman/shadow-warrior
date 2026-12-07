// The FIGHT activity meter on the REAL bridge-bound strip frames (Yarden 5.12, docs/GAME.md "Activity meter"): the page is
// opened with ?live=1 against a bridge, every binary frame it sends over the live WebSocket is captured, and the meter is
// driven with punches:
//  (a) the fight starts in fire (inferno) and the first punches rise in fire colours;
//  (b) with "Activity meter: highest tier" at 3 (the Controls slider), sustained strong punching climbs tier 1, 2, 3 in
//      order, and the punch colours on the wire turn arcade (yellow strong, green rise) in tier 2 and storm (violet, blue)
//      in tier 3 (fire: the strong punch's magenta over inferno's red);
//  (c) the palette crossfades (no frame-to-frame jump in its weights) and, after the punching stops, the tier is back at 0
//      within a few seconds and a probe punch is fire again;
//  (d) at the default highest tier (1) the same punching stays fire on the wire.
//   uv run simulator/live/bridge.py --no-ble --no-picks-commit --wled 127.0.0.41 --port <port> --host 127.0.0.1
//   SIM_URL=http://127.0.0.1:<port>/simulator/web/index.html PLAYWRIGHT_CORE=... CHROMIUM=/usr/bin/chromium node simulator/web/test/meter_e2e.mjs
// A bug this still misses: the growing background itself on the wire (no music plays here, so the beat dance draws nothing;
// only the level that drives it is checked); the brain's dance growth is checked in brain-rs wled_manager::meter_strip.
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_CORE || 'playwright-core');
const URL = (process.env.SIM_URL || 'http://127.0.0.1:8765/simulator/web/index.html') + '?live=1&picks=0';
const env = { ...process.env }; delete env.DISPLAY; delete env.WAYLAND_DISPLAY;
const problems = [], results = [];
const check = (ok, what) => { (ok ? results : problems).push(what); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM || undefined, headless: true, env, args: ['--autoplay-policy=no-user-gesture-required', '--ozone-platform=headless'] });
const page = await (await browser.newContext({ viewport: { width: 1280, height: 900 } })).newPage();
page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
await page.addInitScript(() => {
  // per frame: the summed colour of the saturated lit LEDs (the rise; whitish flashes left out) and the meter at that moment
  window.__frames = [];
  const send = WebSocket.prototype.send;
  WebSocket.prototype.send = function (d) {
    if (d instanceof Uint8Array && d.length >= 540) {
      const c = [0, 0, 0];
      for (let i = 0; i + 2 < d.length; i += 3) {
        const mx = Math.max(d[i], d[i + 1], d[i + 2]), mn = Math.min(d[i], d[i + 1], d[i + 2]);
        if (mx > 120 && mn < 0.6 * mx) { c[0] += d[i]; c[1] += d[i + 1]; c[2] += d[i + 2]; }
      }
      const m = window.sim?.brainLeds?.meterStatus?.() ?? null;
      window.__frames.push({ t: performance.now(), c, m });
    }
    return send.call(this, d);
  };
});
await page.goto(URL);
await page.waitForFunction(() => window.sim && window.sim.state === 'IDLE' && window.sim.live?.connected, null, { timeout: 15000 });

const setTier = (v) => page.evaluate((v) => { const el = window.sim.tunEls?.meter_max_tier; if (el) el.set(v); else { window.sim.cfg.meter_max_tier = v; window.sim.brainLeds.updateFx(); } return window.sim.cfg.meter_max_tier; }, v);
/** Normalised colour of the frames in [t0, t1). */
const colour = (fr, t0, t1) => {
  const c = [0, 0, 0];
  for (const f of fr) if (f.t >= t0 && f.t < t1) for (let j = 0; j < 3; j++) c[j] += f.c[j];
  const m = Math.max(...c, 1); return c.map((x) => +(x / m).toFixed(2));
};
/** Punch `power` every `every` ms for `ms`; returns the start time. */
async function punching(power, every, ms) {
  const t0 = await page.evaluate(() => performance.now());
  for (let t = 0; t < ms; t += every) { await page.evaluate((p) => window.sim.punch(p), power); await sleep(every); }
  return t0;
}

// ---- (a)-(c) highest tier 3
// the FIGHT bar's explosion (every few strong punches) has an orange afterglow that would muddy the colour readings: off here
await page.evaluate(() => { window.sim.brainLeds.gate.barfull = false; });
// block echoes (led.echo_fade_ms 0): the default fading echoes (6.12) are added over the whole strip, and power 90 every 0.5 s
// keeps the strip washed in them, so no saturated rise pixel is left to read the palette from (tier 2 read pink, storm none)
await page.evaluate(() => { const el = window.sim.tunEls?.echo_fade_ms; if (el) el.set(0); else { window.sim.cfg.echo_fade_ms = 0; window.sim.brainLeds.updateFx(); } });
check((await setTier(3)) === 3, 'the highest-tier slider sets 3');
await page.evaluate(() => window.sim.jump('FIGHT')); await sleep(2500);
const st = await page.evaluate(() => window.sim.brainLeds.status());
check(st.preset === 'inferno' && st.meter && st.meter.tier === 0, `the fight starts in fire at tier 0 (preset ${st.preset}, meter ${JSON.stringify(st.meter)})`);
await page.evaluate(() => { window.__frames.length = 0; });
const tStart = await punching(90, 500, 26000);
let fr = await page.evaluate(() => window.__frames);
const firstAt = (tier) => fr.find((f) => f.t >= tStart && f.m && f.m.tier >= tier)?.t;
const [t1, t2, t3] = [firstAt(1), firstAt(2), firstAt(3)];
const secs = (t) => (t == null ? 'never' : ((t - tStart) / 1000).toFixed(1) + ' s');
check(t1 && t2 && t3 && t1 < t2 && t2 < t3, `tiers climb in order under sustained strong punching (tier 1 at ${secs(t1)}, 2 at ${secs(t2)}, 3 at ${secs(t3)})`);
const fire = colour(fr, tStart, tStart + 2500);
check(fire[0] >= 0.99 && fire[1] < 0.6, `the first punches (strong: magenta over inferno red) rise in fire colours on the wire (${fire})`);
if (t2) { const c = colour(fr, t2 + 1200, t2 + 2600); check(c[1] >= 0.75 && c[2] < 0.5, `tier 2 rises arcade yellow/green on the wire (${c})`); }
if (t3) { const c = colour(fr, t3 + 1200, t3 + 3000); check(c[2] >= 0.85 && c[0] < 0.85 && c[2] > fire[2] + 0.4, `tier 3 is storm blue / ice on the wire (${c}; blue at least 0.85 of the brightest channel: the ice is 0.76,1,0.9 since 6.12)`); }
// the background (the beat dance's height and fullness) follows the level: it grows with the punching
const bg = fr.filter((f) => f.m).map((f) => f.m.background);
check(bg[0] < 0.05 && Math.max(...bg) > 0.9, `the background level grows with the punching (${bg[0].toFixed(2)} -> ${Math.max(...bg).toFixed(2)})`);
let jump = 0;
for (let i = 1; i < fr.length; i++) if (fr[i].m && fr[i - 1].m) jump = Math.max(jump, Math.abs(fr[i].m.palette[0] - fr[i - 1].m.palette[0]), Math.abs(fr[i].m.palette[1] - fr[i - 1].m.palette[1]));
// one engine frame moves a weight by dt / 1 s; between two sent frames (35 fps cap) at most a few engine frames pass
check(jump > 0 && jump <= 0.15, `the palette crossfades: largest weight step between two wire frames ${jump.toFixed(3)} (a hard cut is 1)`);

// stop: back to tier 0 and to fire
const tStop = await page.evaluate(() => performance.now());
await sleep(5000);
fr = await page.evaluate(() => window.__frames);
const zero = fr.find((f) => f.t >= tStop && f.m && f.m.tier === 0)?.t;
check(zero != null && zero - tStop < 4000, `tier 0 ${zero == null ? 'never' : ((zero - tStop) / 1000).toFixed(1) + ' s'} after the last punch`);
const pal = fr[fr.length - 1].m?.palette;
check(pal && pal[0] === 0 && pal[1] === 0, `the palette is back at fire (${pal})`);
const bgEnd = fr[fr.length - 1].m?.background ?? 1;
check(bgEnd < 0.1, `the background is back to the lower part (level ${bgEnd.toFixed(2)})`);
const tProbe = await punching(90, 600, 600);
fr = await page.evaluate(() => window.__frames);
const again = colour(fr, tProbe, tProbe + 600);
check(again[0] >= 0.99 && again[1] < 0.6, `a probe punch after the drain is fire again (${again})`);

// ---- (d) the default highest tier (1): fire all along
await page.evaluate(() => window.sim.jump('IDLE')); await sleep(800);
check((await setTier(1)) === 1, 'the highest-tier slider back at 1');
await page.evaluate(() => window.sim.jump('FIGHT')); await sleep(2500);
await page.evaluate(() => { window.__frames.length = 0; });
const tD = await punching(90, 500, 22000);
fr = await page.evaluate(() => window.__frames);
const maxTier = Math.max(...fr.filter((f) => f.m).map((f) => f.m.tier));
check(maxTier === 1, `at highest tier 1 the meter stops at tier 1 (max ${maxTier})`);
const late = colour(fr, tD + 15000, tD + 22000);
// fire = red full, green below 0.8, blue below 0.5 (Yarden's rise colour since 6.12 is a warm orange-yellow, e.g. 1,0.68,0.32; the storm blue is 0.76,1,0.91)
check(late[0] >= 0.99 && late[1] < 0.8 && late[2] < 0.5, `and the rise stays fire (${late})`);

await browser.close();
for (const r of results) console.log(`ok   ${r}`);
for (const p of problems) console.log(`FAIL ${p}`);
console.log(problems.length ? `${problems.length} PROBLEMS` : 'NO PROBLEMS');
process.exit(problems.length ? 1 : 0);
