// Punch v2 (docs/LEDS.md "Punch v2") on the simulator's own page, headless, as the PC engine runs it: FIGHT with a song playing, the switch turned on the way the
// engine takes any tunable (the `tunables` command to the engine page: {punch_fx_v2: 1, punch_fx_rise_shape: 2} = the look "Punch v2, rise shape both"), measured on the frames the
// page sends to the bridge (WebSocket binary frames, one column of 180 LEDs = the brightest of the five columns per height). No song needs to be picked by hand: song 0 plays from 40 s.
//   WLED_HOST= uv run simulator/live/bridge.py --no-ble --no-picks-commit --port <free port> --host 127.0.0.1 --wled 127.0.0.3 --state-dir <scratch dir>
//   SIM_URL=http://127.0.0.1:<port>/simulator/web/index.html PLAYWRIGHT_CORE=... CHROMIUM=/usr/bin/chromium node simulator/web/test/punch_v2_e2e.mjs
// Checked: the tunable reaches the renderer (cfg.punch_fx_v2 1; a punch then covers the whole strip for <= 130 ms at the page's frame rate, the old look for 5x that), the dance is
// kicked, not ducked (the dance is still on the strip a second after a punch), nothing falls (the top lit LED never drops after the flash, ring
// only), the flash is gone 150 ms after the punch (no echoes), and with the switch back to 0 the old look returns. No page error, no "not composed" log line.
// Needs the untracked music/01-doom-rip-and-tear.mp3 (skips clearly without it). A bug this still misses: the same on the real strip through the bridge's gamma and dither, and the
// brain's own composition (wled_manager render; its golden tests in `just check`).
import { createRequire } from 'module';
import { existsSync } from 'fs';
import { fileURLToPath } from 'url';
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_CORE || '/home/yarden/dev/meat-watch/node_modules/playwright-core');
if (!existsSync(fileURLToPath(new URL('../../../music/01-doom-rip-and-tear.mp3', import.meta.url)))) { console.log('SKIP: music/01-doom-rip-and-tear.mp3 is not here (untracked audio)'); process.exit(0); }
const BASE = process.env.SIM_URL || 'http://127.0.0.1:8765/simulator/web/index.html';
if (/:(8091|19400)\//.test(BASE)) { console.error(`refusing ${BASE}: the live rig's port`); process.exit(2); }
const URL0 = BASE + '?live=1&engine=1&picks=0#arena';
const env = { ...process.env }; delete env.DISPLAY; delete env.WAYLAND_DISPLAY;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const problems = [], results = [], logs = [];
const check = (ok, what) => { (ok ? results : problems).push(what); };
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM || undefined, headless: true, env,
  args: ['--autoplay-policy=no-user-gesture-required', '--ozone-platform=headless', '--mute-audio', '--disable-background-timer-throttling', '--disable-renderer-backgrounding'] });
const page = await (await browser.newContext({ viewport: { width: 900, height: 700 } })).newPage();
page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
page.on('console', (m) => { if (/Punch v2|punch_fx|not applied/.test(m.text())) logs.push(m.text()); });
await page.addInitScript(() => {
  window.__fr = [];
  const send = WebSocket.prototype.send;
  WebSocket.prototype.send = function (d) {
    if (d instanceof Uint8Array && d.length >= 540) window.__fr.push({ t: performance.now(), f: Array.from(d.subarray(0, 540)) });
    return send.call(this, d);
  };
});
try {
  await page.goto(URL0);
  await page.waitForFunction(() => window.sim?.engine && window.sim.live?.connected, null, { timeout: 20000 });
  await page.waitForFunction(() => window.sim.playlist?.tracks?.length > 0, null, { timeout: 30000 });
  await page.evaluate(async () => {
    const { LedRenderer } = await import('./js/led-wasm/shadow_warrior_led_wasm.js');
    const sb = LedRenderer.prototype.set_beat_ms; LedRenderer.prototype.set_beat_ms = function (v) { window.__beat = v; return sb.call(this, v); };
    const cmd = (m) => window.sim.engine.onMessage({ type: 'cmd', ...m });
    const { allOn } = await import('./js/controls.js');
    cmd({ cmd: 'controls', state: allOn() });
    cmd({ cmd: 'tunables', values: { beat_dance: 2, drum_hits: 3 } });
    cmd({ cmd: 'preset', pin: 'storm' }); cmd({ cmd: 'song', idx: 0 }); cmd({ cmd: 'sensor', on: true });
    window.sim.jump('FIGHT');
  });
  await page.waitForFunction(() => { const a = window.sim.playlist?.audio; return a && !a.paused && a.currentTime > 0.2 && window.sim.brainLeds.music()?.t != null; }, null, { timeout: 30000 }).catch(() => console.log('WARN: the music did not start'));
  await page.evaluate(() => { window.sim.playlist.audio.currentTime = 40; });
  await sleep(4000);   // past the fight-start explosion
  const tun = (values) => page.evaluate((values) => { window.sim.engine.onMessage({ type: 'cmd', cmd: 'tunables', values }); return { v2: window.sim.cfg.punch_fx_v2, shape: window.sim.cfg.punch_fx_rise_shape }; }, values);
  const fire = (power) => page.evaluate((power) => { window.__fr.length = 0; const t = performance.now(); window.sim.punch(power); return t; }, power);
  const lum = (f, i) => Math.max(f[i * 3], f[i * 3 + 1], f[i * 3 + 2]) / 255;
  const cov = (f) => { let k = 0; for (let i = 0; i < 180; i++) { const lo = Math.min(f[i * 3], f[i * 3 + 1], f[i * 3 + 2]) / 255; if (lum(f, i) > 0.5 && lo > 0.25) k++; } return k >= 0.9 * 180; };
  const covLoose = (f) => { let k = 0; for (let i = 0; i < 180; i++) if (lum(f, i) > 0.05) k++; return k >= 0.9 * 180; };
  const litShare = (f) => { let k = 0; for (let i = 0; i < 180; i++) if (lum(f, i) > 0.04) k++; return k / 180; };
  const topLit = (f, th) => { let t = -1; for (let i = 0; i < 180; i++) if (lum(f, i) > th) t = i; return t; };
  const grab = async (power, ms = 1400) => { const t0 = await fire(power); await sleep(ms); const fr = await page.evaluate(() => window.__fr.slice()); return { t0, fr }; };
  const coverMs = ({ fr }, c = cov) => { let s = 0; for (let k = 1; k < fr.length; k++) if (c(fr[k].f)) s += fr[k].t - fr[k - 1].t; return s; };
  const mean = (a) => a.reduce((x, y) => x + y, 0) / Math.max(1, a.length);

  if (process.env.DBG) globalThis.__dbg = true;
  check((await page.evaluate(() => window.sim.cfg.punch_fx_v2)) === 1, 'Punch v2 is on by default (cfg.punch_fx_v2 1, since 8.12)');
  await tun({ punch_fx_v2: 0 }); await sleep(300);   // the old punch, for the comparison below
  const off = await grab(85); await sleep(2500);
  check(Math.round(coverMs(off, covLoose)) > 300, `v2 switched off: a power-85 punch covers the whole strip ${coverMs(off, covLoose).toFixed(0)} ms (the old punch)`);
  const st = await tun({ punch_fx_v2: 1, punch_fx_rise_shape: 2 });
  check(st.v2 === 1 && st.shape === 2, `the engine took the tunables punch_fx_v2 = 1 and punch_fx_rise_shape = 2 (cfg ${JSON.stringify(st)})`);
  await sleep(300);
  // the beat kind (a punch within 60 ms of a beat) sends a second ring DOWN from the top by design (7.12): this check is about the plain ring, so a beat-kind punch is repeated
  let on = null;
  for (let k = 0; k < 10; k++) {
    await page.evaluate(() => { window.__beat = null; }); on = await grab(85); const b = await page.evaluate(() => window.__beat); await sleep(2500);
    if (!(b != null && b >= 0 && b <= 60)) break;
  }
  check(coverMs(on) > 0 && coverMs(on) <= 130, `v2 on: a power-85 punch covers the whole strip ${coverMs(on).toFixed(0)} ms (<= 130 at the page's frame rate; off, lit at all: ${coverMs(off, covLoose).toFixed(0)})`);
  // no echoes: 150 ms after the punch no whole-strip frame; a ring climbs; nothing falls
  const late = on.fr.filter((f) => f.t - on.t0 > 150 && cov(f.f)).length;
  check(late === 0, `v2 on: no whole-strip frame from 150 ms after the punch on (${late}): no echo flashes`);
  let top = -1, down = 0; for (const f of on.fr) { if (f.t - on.t0 < 150) continue; const pk = Math.max(...f.f) / 255; if (pk < 0.12) continue; const tp = topLit(f.f, 0.3 * pk); if (tp < top - 1) down++; top = Math.max(top, tp); }
  // the dance is under the ring on a live page: the top lit LED of the whole frame may wobble with the beat, so this only asserts the ring part: white LEDs (the ring) climb
  const ringTops = on.fr.filter((f) => f.t - on.t0 > 120 && f.t - on.t0 < 700).map((f) => { let t = -1; for (let i = 0; i < 180; i++) { const c = [f.f[i * 3], f.f[i * 3 + 1], f.f[i * 3 + 2]], hi = Math.max(...c), lo = Math.min(...c); if (lo > 150 && hi - lo < 0.15 * hi) t = i; } return t; }).filter((t) => t >= 0);
  const climbs = ringTops.length > 5 && ringTops.at(-1) > ringTops[0] + 40 && ringTops.every((t, i) => i === 0 || t >= ringTops[i - 1] - 1);
  check(climbs, `v2 on: a white ring climbs through the dance and never moves down (ring top LED ${ringTops[0]} -> ${ringTops.at(-1)} over ${ringTops.length} frames)`);
  // the dance is kicked, not ducked: its lit share 250..600 ms after a punch (after the ring is gone) vs the old look's 10 % duck
  const share = (g) => mean(g.fr.filter((f) => f.t - g.t0 > 700 && f.t - g.t0 < 1100).map((f) => litShare(f.f)));
  const offShare = share(off), onShare = share(on);
  check(onShare >= 0.5, `0.7..1.1 s after the punch the dance is still on the strip (lit share v2 ${onShare.toFixed(2)}, old look ${offShare.toFixed(2)})`);
  const duckWin = (g) => mean(g.fr.filter((f) => f.t - g.t0 > 150 && f.t - g.t0 < 500).map((f) => litShare(f.f)));
  check(duckWin(on) > duckWin(off), `150..500 ms after the punch the lit share of the strip is higher with v2 (dance + ring ${duckWin(on).toFixed(2)}) than with the old look (ducked dance + column ${duckWin(off).toFixed(2)})`);
  // back off: the old look returns
  await tun({ punch_fx_v2: 0, punch_fx_rise_shape: 0 }); await sleep(300);
  const back = await grab(85);
  check(coverMs(back, covLoose) > 300, `v2 back to 0: the old look is back (covers ${coverMs(back, covLoose).toFixed(0)} ms)`);
  check(!logs.some((l) => /not composed|not applied/.test(l)), `no "not composed" / "not applied" log line (${logs.length} Punch v2 / punch_fx lines: ${logs.slice(0, 2).join(' | ')})`);
} catch (e) { problems.push(`error: ${e.stack || e}`); }
await browser.close();
for (const r of results) console.log(`ok   ${r}`);
for (const p of problems) console.log(`FAIL ${p}`);
console.log(problems.length ? `${problems.length} PROBLEMS` : 'NO PROBLEMS');
process.exit(problems.length ? 1 : 0);
