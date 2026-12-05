// Edge cases of the FIGHT activity meter in the simulator (verifier pass 5.12, docs/GAME.md "Activity meter"), on a page
// opened with ?live=1 against the test's own bridge (frames go to a fake WLED). The fill time is set to 5 s so tier 3 comes
// after ~4 s of punching instead of ~16 s.
//  (a) a tier-3 meter does not leak out of FIGHT: in SHOUT (the sim's WARMING) and COOLDOWN there is no meter, and the next
//      FIGHT starts empty and in fire with the beat dance's plain style (no lifted fields); "Jump to FIGHT" during a fight (the
//      restart) starts it empty too;
//  (b) Stop installation in a tier-3 fight: OFF, no meter; after Start the next fight starts empty;
//  (c) the highest-tier slider moved mid-fight: 3 -> 1 shows tier 1 at once and the palette fades to fire within ~1 s with
//      no step larger than a few frames' share; 1 -> 0 drops the background to 0; back to 3 shows tier 3 again;
//  (d) a 3 s stall of the page (a paused tab / a long GC) at tier 3: the meter stays finite, the level falls by at most what
//      the brain's 0.25 s dt cap allows in one frame, and the fight goes on;
//  (e) extremes: the meter is fed the punch's LED intensity (points share: max(power, 20) x the timing bonus with the default
//      punch_ref_power 20 / punch_strong_max_mult 5), so the weakest punch still counts as 20: at the bag's fastest rate (one
//      per 350 ms, ble refractory) they stay in tier 0, and even ten a second stay below tier 2; ten full-power punches a
//      second still need >= 0.2 x fill time for tier 1.
//   uv run simulator/live/bridge.py --no-ble --no-picks-commit --wled 127.0.0.57 --port <port> --host 127.0.0.1
//   SIM_URL=http://127.0.0.1:<port>/simulator/web/index.html PLAYWRIGHT_CORE=... CHROMIUM=/usr/bin/chromium node simulator/web/test/meter_edges_e2e.mjs
// A bug this still misses: what the meter looks like on the strip itself (colours and the background on the wire are in
// meter_e2e.mjs and brain-rs wled_manager::meter_strip), and the brain's own state changes (it builds a new scene per state).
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
await page.goto(URL);
await page.waitForFunction(() => window.sim && window.sim.state === 'IDLE' && window.sim.live?.connected, null, { timeout: 15000 });

const setTun = (k, v) => page.evaluate(([k, v]) => { const el = window.sim.tunEls?.[k]; if (el) el.set(v); else { window.sim.cfg[k] = v; window.sim.brainLeds.updateFx(); } return window.sim.cfg[k]; }, [k, v]);
const meter = () => page.evaluate(() => window.sim.brainLeds.meterStatus());
const status = () => page.evaluate(() => window.sim.brainLeds.status());
const jump = async (s) => { await page.evaluate((s) => window.sim.jump(s), s); await sleep(600); };
/** Sample the meter every animation frame in the page for `ms`. */
const sampleMeter = (ms) => page.evaluate((ms) => new Promise((res) => {
  const out = [], t0 = performance.now();
  const f = () => { const m = window.sim.brainLeds.meterStatus(); out.push({ t: performance.now() - t0, m }); if (performance.now() - t0 < ms) requestAnimationFrame(f); else res(out); };
  requestAnimationFrame(f);
}), ms);
async function punching(power, every, ms) {
  for (let t = 0; t < ms; t += every) { await page.evaluate((p) => window.sim.punch(p), power); await sleep(every); }
}
/** A fight at tier 3 (fill 5 s: about 5 s of power-95 punching twice a second and a bit). */
async function tierThreeFight() {
  await jump('FIGHT');
  await punching(95, 400, 7000);
  return meter();
}
/** The beat dance's style object is the plain one (none of the meter's lifted fields). */
const beatPlain = () => page.evaluate(() => { const b = window.sim.brainLeds; return b.beat.s === b.beatBase || b.beatBase === undefined; });

await page.evaluate(() => { window.sim.brainLeds.gate.barfull = false; });
check((await setTun('meter_max_tier', 3)) === 3, 'highest tier 3');
check((await setTun('meter_fill_sec', 5)) === 5, 'fill time 5 s');

// ---- (a) SHOUT / COOLDOWN / next FIGHT
let m = await tierThreeFight();
check(m && m.tier === 3, `tier 3 after 7 s of punching at fill 5 s (${JSON.stringify(m)})`);
for (const s of ['WARMING', 'COOLDOWN']) {
  await jump('FIGHT'); await punching(95, 400, 7000);
  const before = await meter();
  await jump(s);
  const st = await status();
  check(st.state === s && st.meter === null, `${s} after a tier-${before?.tier} fight: no meter (${JSON.stringify(st.meter)}, state ${st.state})`);
  await punching(95, 400, 1200);
  check((await meter()) === null, `${s}: punches do not bring a meter`);
  await jump('FIGHT');
  check(await beatPlain(), `the next FIGHT after ${s}: the beat dance's style is the plain one`);
  m = await meter();
  check(m && m.level === 0 && m.tier === 0 && m.palette[0] === 0 && m.palette[1] === 0, `the next FIGHT after ${s} starts empty and in fire (${JSON.stringify(m)})`);
  check((await status()).preset === 'inferno', 'and in inferno');
}

m = await tierThreeFight();
await jump('FIGHT');
const re = await status();
check(re.state === 'FIGHT' && re.meter && re.meter.level < 0.05 && re.meter.tier === 0, `Jump to FIGHT in a tier-${m?.tier} fight restarts it empty (${re.state} ${JSON.stringify(re.meter)})`);

// ---- (b) Stop installation mid-fight
m = await tierThreeFight();
await page.evaluate(() => window.sim.setStopped(true)); await sleep(800);
const off = await status();
check(off.meter === null && /OFF|SUSPENDED/i.test(String(off.state)), `Stop in a tier-${m?.tier} fight: ${off.state}, no meter`);
await page.evaluate(() => window.sim.setStopped(false)); await sleep(800);
await jump('FIGHT');
m = await meter();
check(m && m.level === 0 && m.tier === 0, `after Start the next fight starts empty (${JSON.stringify(m)})`);

// ---- (c) the slider mid-fight
m = await tierThreeFight();
check(m.tier === 3 && m.palette[1] === 1, `tier 3, storm (${JSON.stringify(m)})`);
const keep = (async () => { await punching(95, 400, 3000); })();
await setTun('meter_max_tier', 1);
const fade = await sampleMeter(1600);
await keep;
check(fade[0].m.tier === 1, `3 -> 1: tier 1 at once (${fade[0].m.tier})`);
const end = fade[fade.length - 1].m;
check(end.palette[0] === 0 && end.palette[1] === 0, `3 -> 1: back at fire within 1.6 s (${end.palette})`);
const back = fade.find((f) => f.m.palette[1] === 0);
check(back && back.t > 700 && back.t < 1400, `3 -> 1: the crossfade takes about 1 s (${back ? (back.t / 1000).toFixed(2) : 'never'} s)`);
let step = 0;
for (let i = 1; i < fade.length; i++) step = Math.max(step, Math.abs(fade[i].m.palette[1] - fade[i - 1].m.palette[1]), Math.abs(fade[i].m.palette[0] - fade[i - 1].m.palette[0]));
check(step <= 0.15, `3 -> 1: no hard cut (largest step between frames ${step.toFixed(3)})`);
check(end.background > 0.5, `3 -> 1: the background stays grown (${end.background})`);
await setTun('meter_max_tier', 0); await sleep(100);
m = await meter();
check(m.tier === 0 && m.background === 0, `1 -> 0: tier 0, background 0 (${JSON.stringify(m)})`);
await setTun('meter_max_tier', 3);
await punching(95, 400, 800);
m = await meter();
check(m.tier === 3, `0 -> 3 with the level still up: tier 3 again (${JSON.stringify(m)})`);

// ---- (d) a 3 s stall at tier 3
const pre = await meter();
const stall = await page.evaluate(() => new Promise((res) => {
  requestAnimationFrame(() => {
    const before = window.sim.brainLeds.meterStatus();
    const t0 = performance.now(); while (performance.now() - t0 < 3000) { /* the page hangs */ }
    requestAnimationFrame(() => requestAnimationFrame(() => res({ before, after: window.sim.brainLeds.meterStatus() })));
  });
}));
const fin = (x) => x && [x.level, x.background, ...x.palette].every(Number.isFinite);
check(fin(stall.after), `after a 3 s stall the meter is finite (${JSON.stringify(stall.after)})`);
// two frames after the stall: the level falls by at most 2 x 0.25 s / drain (3 s) plus the frame before
check(stall.before.level - stall.after.level <= 2 * 0.25 / 3 + 0.05, `the stall drops the level by ${(stall.before.level - stall.after.level).toFixed(3)} (dt is capped), from ${pre.level}`);
check((await page.evaluate(() => window.sim.state)) === 'FIGHT', 'and the fight goes on');

// ---- (e) extremes
await jump('IDLE'); await jump('FIGHT');
await punching(0, 350, 8000);
m = await meter();
check(m.tier === 0, `power-0 punches (counted as power 1, intensity 20) once per 350 ms for 8 s: tier 0 (${JSON.stringify(m)})`);
await jump('IDLE'); await jump('FIGHT');
await punching(0, 100, 8000);
m = await meter();
check(m.tier <= 1 && m.level < 0.45, `the same ten a second: below tier 2 (${JSON.stringify(m)})`);
await jump('IDLE'); await jump('FIGHT');
const fast = page.evaluate(async () => { for (let i = 0; i < 40; i++) { window.sim.punch(100); await new Promise((r) => setTimeout(r, 100)); } });
const climb = await sampleMeter(4200);
await fast;
const t1 = climb.find((f) => f.m && f.m.tier >= 1)?.t;
check(t1 == null || t1 >= 0.2 * 5000 - 100, `ten full punches a second: tier 1 no earlier than 0.2 x fill (${t1 == null ? 'not yet' : (t1 / 1000).toFixed(2) + ' s'})`);
check(climb.every((f) => !f.m || f.m.level <= 1), 'the level never passes 1');

await browser.close();
for (const r of results) console.log(`ok   ${r}`);
for (const p of problems) console.log(`FAIL ${p}`);
console.log(problems.length ? `${problems.length} PROBLEMS` : 'NO PROBLEMS');
process.exit(problems.length ? 1 : 0);
