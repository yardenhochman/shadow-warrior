// The explosion's hit against the light that really leaves the bridge (Yarden 8.12, on the REAL strip: "the explosion sound comes a
// little before the red light"). shout_blast_sound_e2e.mjs checks the hit against the fireball frame the page sends; this one checks
// it against the first UDP packet with fireball pixels that the bridge sends to WLED, and the tunable `light_delay_ms` ("Light delay
// on the real strip", Controls, section sim) that moves the hit later by the strip's delay.
// A scratch bridge (own port, own state dir, --no-picks-commit) streams to a local UDP sink on 127.0.0.1:21324 (WLED's realtime port;
// the real WLED is never addressed), a headless engine page (?engine=1&picks=0, muted) runs SHOUT end sequences. Every clock is read
// as epoch ms: page performance.timeOrigin + performance.now(), the sink's receive time in this process the same way.
// Per bar-full, at each light delay N (0 first, then N_TEST): path = first fireball packet at the sink - the renderer's first fireball
// frame (the moment the sound was scheduled for); gap = the explosion's hit (heard, through getOutputTimestamp) - the first fireball packet.
// Checks:  N = 0: gap ~ -path (today: the hit is scheduled on the render frame, so the sound leads the light by the path delay);
//          N > 0: gap ~ N - path, within TOL_MS (the median over RUNS bar-fulls); the tunable exists (section sim) and applies live.
// Env: PLAYWRIGHT_CORE, CHROMIUM (/usr/bin/chromium), SW_PORT (8783), RUNS (bar-fulls per setting, 3), DELAYS ("0,150"), TOL_MS (20),
//      SW_ROOT (checkout to serve), STATS=1 (print every run). Prints `MEASURE` lines with the path delay's min/median/max.
// A bug this still misses: WLED's own UDP -> pixel time and Wi-Fi (the sink is on localhost) and the speaker's real output latency
// (the page's getOutputTimestamp is trusted); the default of the tunable is an estimate for those, not a measurement.
import { createRequire } from 'module';
import { spawn } from 'child_process';
import { createSocket } from 'dgram';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_CORE || 'playwright-core');
const ROOT = process.env.SW_ROOT || join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const PORT = Number(process.env.SW_PORT || 8783);
if ([8091, 19400].includes(PORT)) throw new Error('that port is the live rig\'s');
const BASE = `http://127.0.0.1:${PORT}/`;
const RUNS = Number(process.env.RUNS || 3), TOL = Number(process.env.TOL_MS || 20);
const DELAYS = (process.env.DELAYS || '0,150').split(',').map(Number);
const env = { ...process.env, WLED_HOST: '' }; delete env.DISPLAY; delete env.WAYLAND_DISPLAY;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const epochNow = () => performance.timeOrigin + performance.now();
const problems = [], results = [];
const check = (ok, msg) => { if (!ok) problems.push(msg); results.push(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); return ok; };
const median = (a) => { const s = [...a].sort((x, y) => x - y), n = s.length; return n ? (n % 2 ? s[(n - 1) >> 1] : (s[n / 2 - 1] + s[n / 2]) / 2) : NaN; };
const stat = (a) => (a.length ? `min ${Math.min(...a).toFixed(1)} / median ${median(a).toFixed(1)} / max ${Math.max(...a).toFixed(1)} ms (n=${a.length})` : 'none');

// the fake WLED: every DNRGB packet [4, timeout, startHi, startLo, rgb...] with its receive time
const packets = [];
const sink = createSocket('udp4');
sink.on('message', (m) => { const at = epochNow(); if (m[0] === 4 && m.length >= 7) packets.push({ at, start: (m[2] << 8) | m[3], r0: m[4], g0: m[5], b0: m[6], sum: m.reduce((a, v, i) => (i >= 4 ? a + v : a), 0) }); });
await new Promise((res, rej) => { sink.once('error', rej); sink.bind(21324, '127.0.0.1', res); });

const state = mkdtempSync(join(tmpdir(), 'sw-light-delay-'));
const bridge = spawn('uv', ['run', '-q', join(ROOT, 'simulator/live/bridge.py'), '--no-ble', '--no-picks-commit', '--port', String(PORT), '--host', '127.0.0.1',
  '--state-dir', state, '--wled', '127.0.0.1', '--bus-bri', '37'], { env, cwd: ROOT, stdio: 'ignore', detached: true });
for (let i = 0; i < 100; i++) { try { if ((await fetch(`${BASE}live/status`)).ok) break; } catch { /* not up yet */ } await sleep(200); }

const browser = await chromium.launch({ executablePath: process.env.CHROMIUM || undefined, headless: true, env,
  args: ['--autoplay-policy=no-user-gesture-required', '--ozone-platform=headless', '--mute-audio', '--disable-background-timer-throttling', '--disable-renderer-backgrounding'] });
const perSetting = new Map();
try {
  const page = await (await browser.newContext({ viewport: { width: 900, height: 700 } })).newPage();
  page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
  page.on('console', (m) => { if (/\[game\].*(SHOUT end sequence|fireball on the strip)/.test(m.text()) && process.env.STATS) console.log(`  page: ${m.text()}`); });
  await page.addInitScript(() => {
    const T = window.__t = { wire: [], hits: [], renders: [], events: [] };
    const send = WebSocket.prototype.send;
    WebSocket.prototype.send = function (d) {
      if (d instanceof Uint8Array && d.length >= 540) T.wire.push({ at: performance.now(), r0: d[0], g0: d[1], b0: d[2] });
      return send.call(this, d);
    };
    const start = AudioBufferSourceNode.prototype.start; // the blast's hit: its 2.4 s offline-rendered heavy at half speed
    AudioBufferSourceNode.prototype.start = function (when = 0, ...rest) {
      if (this.playbackRate.value === 0.5 && this.buffer && Math.abs(this.buffer.duration - 2.4) < 0.05) {
        const c = this.context, ts = c.getOutputTimestamp?.() || {}, now = performance.now(), w = Math.max(when, c.currentTime);
        const viaOut = ts.performanceTime > 0 && ts.contextTime > 0 ? ts.performanceTime + (w - ts.contextTime) * 1000 : null;
        T.hits.push({ called: now, at: viaOut ?? now + (w - c.currentTime) * 1000 });
      }
      return start.call(this, when, ...rest);
    };
  });
  await page.goto(`${BASE}simulator/web/index.html?live=1&engine=1&picks=0#arena`);
  await page.waitForFunction(() => window.sim?.engine && window.sim.live?.connected, null, { timeout: 30000 });
  const unit = await page.evaluate(async () => {
    const T = window.__t;
    const { LedRenderer, shout_fx_defaults } = await import('./js/led-wasm/shadow_warrior_led_wasm.js');
    const render = LedRenderer.prototype.render;
    LedRenderer.prototype.render = function (dt) { const f = render.call(this, dt); T.renders.push({ at: performance.now(), age: this.shout_end_age(0), s: window.sim.state }); return f; };
    window.sim.arena.eventBus.subscribe((e) => { if (e.type === 'EnergyFull' || (e.type === 'StateChanged' && e.to === 'FIGHT')) T.events.push({ at: performance.now(), type: e.type }); });
    const kv = Object.fromEntries(shout_fx_defaults().map((s) => s.split('=')));
    window.sim.engine.onMessage({ type: 'cmd', cmd: 'sensor', on: true });
    return { origin: performance.timeOrigin, blinkSec: Number(kv.blinkN) / Math.min(Number(kv.blinkHz), 3), openId: window.sim.sfx.openId,
      tunable: (window.sim.cfg.light_delay_ms ?? null), def: null };
  });
  const cmd = (m) => page.evaluate((m) => window.sim.engine.onMessage({ type: 'cmd', ...m }), m);
  const setTunable = async (key, value) => { try { await cmd({ cmd: 'tunable', key, value }); return true; } catch (e) { return String(e.message || e); } };
  await cmd({ cmd: 'tunable', key: 'shout_bar_size', value: 100 }); // a short bar: the end sequence is what is measured, not the shouting
  check(unit.openId === 'blast', `the engine plays the blast (${unit.openId})`);
  await sleep(800);
  for (const N of DELAYS) {
    const set = await setTunable('light_delay_ms', N);
    check(set === true, `light_delay_ms = ${N} is accepted by the engine's tunable command${set === true ? '' : ` (${set})`}`);
    const applied = await page.evaluate(() => window.sim.cfg.light_delay_ms);
    check(applied === N, `light_delay_ms applies live on the engine page (cfg ${applied}, wanted ${N})`);
    const runs = [];
    for (let k = 0; k < RUNS; k++) {
      await page.evaluate(() => { window.__t.mark = performance.now(); window.sim.jump('WARMING'); });
      await sleep(600);
      const mark = packets.length;
      await cmd({ cmd: 'shout', ms: 450 });
      await page.evaluate(() => { window.__hold = setInterval(() => window.sim.engine.onMessage({ type: 'cmd', cmd: 'shout', ms: 400 }), 350); });
      let s = null;
      for (let i = 0; i < 400 && s !== 'FIGHT'; i++) { s = await page.evaluate(() => window.sim.state); if (s !== 'FIGHT') await sleep(50); }
      await page.evaluate(() => clearInterval(window.__hold));
      await sleep(600);
      const r = await page.evaluate(() => { const T = window.__t, after = (a, k = 'at') => a.filter((x) => x[k] >= T.mark); return { renders: after(T.renders), wire: after(T.wire), hits: after(T.hits, 'called') }; });
      const shout = r.renders.filter((x) => x.s === 'WARMING' && x.age >= 0);
      const fire = shout.find((x) => x.age >= unit.blinkSec);
      const lit = (w) => w.r0 > w.b0 && w.r0 > 0;
      const fireWire = fire && r.wire.find((w) => w.at >= fire.at && lit(w));
      const tFire = fire ? unit.origin + fire.at : null;
      const pk = tFire == null ? null : packets.slice(mark).find((p) => p.at >= tFire && p.start === 0 && p.r0 > p.b0 && p.r0 > 0);
      const hit = r.hits[0] ? unit.origin + r.hits[0].at : null;
      const row = { path: pk && tFire != null ? pk.at - tFire : null, toWs: fireWire && fire ? fireWire.at - fire.at : null, gap: hit != null && pk ? hit - pk.at : null,
        lead: hit != null && tFire != null ? hit - tFire : null, hits: r.hits.length };
      runs.push(row);
      if (process.env.STATS) console.log(`  N=${N} run ${k + 1}: render->ws ${row.toWs?.toFixed(1)}, render->udp ${row.path?.toFixed(1)}, hit-render ${row.lead?.toFixed(1)}, hit-udp ${row.gap?.toFixed(1)} ms, hits ${row.hits}`);
      await page.evaluate(() => window.sim.jump('COOLDOWN'));
      await sleep(400);
    }
    perSetting.set(N, runs);
  }
} finally {
  await browser.close();
  try { process.kill(-bridge.pid); } catch { /* gone */ }
  sink.close(); rmSync(state, { recursive: true, force: true });
}

const col = (runs, k) => runs.map((r) => r[k]).filter((v) => v != null && Number.isFinite(v));
const base = perSetting.get(0);
if (base) {
  console.log(`MEASURE renderer first fireball frame -> first fireball UDP packet at the sink: ${stat(col(base, 'path'))}`);
  console.log(`MEASURE   of which render -> websocket send in the page: ${stat(col(base, 'toWs'))}`);
  console.log(`MEASURE explosion hit minus first fireball UDP packet (today): ${stat(col(base, 'gap'))}`);
}
const lead0 = base ? median(col(base, 'lead')) : NaN; // today's hit - renderer fireball frame (the render quantisation: the frame comes after the scheduled time)
for (const [N, runs] of perSetting) {
  check(runs.every((r) => r.path != null && r.gap != null && r.hits === 1), `N=${N}: every bar-full has a fireball packet at the sink and exactly one explosion (${runs.map((r) => r.hits).join(',')} hits)`);
  // per bar-full the packet's own path delay: gap_i should be N - path_i + today's offset (lead0); the median of the residuals is the error
  const res = runs.filter((r) => r.gap != null && r.path != null).map((r) => r.gap - (N - r.path + lead0));
  const gap = median(col(runs, 'gap'));
  check(res.length > 0 && Math.abs(median(res)) <= TOL, `N=${N}: hit minus first fireball packet ${gap.toFixed(1)} ms (median); per run it equals N - path delay ${N} - ${median(col(runs, 'path')).toFixed(1)} + ${lead0.toFixed(1)} (today's offset) within ${TOL} ms: median error ${median(res).toFixed(1)} ms`);
  if (N > 0 && base) check(gap - median(col(base, 'gap')) >= N - TOL && gap - median(col(base, 'gap')) <= N + TOL, `N=${N}: the hit moved ${(gap - median(col(base, 'gap'))).toFixed(1)} ms later than at N=0 (wanted ${N} +-${TOL})`);
}
const gap0 = lead0;
check(Number.isFinite(gap0) && Math.abs(gap0) <= 40, `N=0: the hit is where it is today, on the renderer's fireball frame (hit - render ${gap0.toFixed(1)} ms, within 40)`);
console.log(results.join('\n'));
console.log(problems.length ? `${problems.length} PROBLEMS` : 'NO PROBLEMS');
process.exit(problems.length ? 1 : 0);
