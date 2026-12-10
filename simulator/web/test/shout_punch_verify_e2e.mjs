// Independent verification of "punches react in SHOUT" (shout_punch, 8577778, Yarden 10.12), the arena side and the wire, on the ENGINE page
// (?live=1&engine=1, the page sw-sim-engine runs, with Yarden's picks) behind a scratch bridge (scratch copy of this checkout, own port in
// 18800-18999, own state dir, --no-picks-commit) that streams to a fake WLED: a UDP sink on 127.0.0.1:21324 (the real controller is never
// addressed). Chromium headless and muted (--mute-audio): nothing reaches the speakers.
//   PLAYWRIGHT_CORE=<playwright-core> CHROMIUM=/usr/bin/chromium node simulator/web/test/shout_punch_verify_e2e.mjs [port]
// Checks:
//   1. WARMING, bar held part full (drain 0): 20 punches (power 20..100, 150 ms apart): energy, arena session punches / max power, the game's
//      punch count, the FIGHT bar, fightStartedAt, lastActivityAt, finishing, music (sfx / playlist), state all unchanged; the end sequence
//      did not start; the wire shows a whole-strip change (the flash) after punches; the punch sound was asked once per punch.
//   2. punches every 100 ms while shouting the bar full: FIGHT still comes, after the end sequence's length (BrainLeds.shoutEndSec), and
//      the FIGHT starts clean (game / session punches 0, the FIGHT bar 0 at entry).
//   3. a punch in the same call as the bar becoming full (wrapped handleEnergyFull) and punches through the end sequence: FIGHT at the same delay.
//   4. switched off mid-WARMING (tunEls.shout_punch 0): the wire shows no flash after punches.
// A bug this still misses: the phone as a remote (the punch cmd over the bridge), the real strip's look, and timing under a loaded machine.
import { createRequire } from 'module';
import { spawn } from 'child_process';
import { createSocket } from 'dgram';
import { join, dirname } from 'path';
import { rmSync } from 'fs';
import { fileURLToPath } from 'url';
import { makeScratchCopy } from './picks_safety.mjs';
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_CORE || 'playwright-core');
const HERE = dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.argv[2] || 18893);
if ([8091, 19400, 8797, 8090].includes(PORT) || PORT < 18800 || PORT > 18999) throw new Error(`port ${PORT}: use 18800-18999`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const epochNow = () => performance.timeOrigin + performance.now();
let bad = 0;
const check = (ok, msg) => { if (!ok) bad++; console.log(`${ok ? 'ok  ' : 'FAIL'}  ${msg}`); };
const info = (msg) => console.log(`info  ${msg}`);

// the fake WLED: DNRGB packets [4, timeout, startHi, startLo, rgb...]; LEDs 0..179 (column 0 of the 720-LED layout) per frame
const wire = []; const cur = new Uint8Array(2160); let curAt = 0, any = false;
const sink = createSocket('udp4');
sink.on('message', (m) => {
  if (m[0] !== 4 || m.length < 7) return;
  const start = (m[2] << 8) | m[3];
  if (start === 0 && any) wire.push({ at: curAt, f: Uint8Array.from(cur.subarray(0, 540)) });
  if (start === 0) { curAt = epochNow(); any = true; }
  for (let i = 4, j = start * 3; i < m.length && j < 2160; i++, j++) cur[j] = m[i];
});
await new Promise((res, rej) => { sink.once('error', rej); sink.bind(21324, '127.0.0.1', res); });

const root = makeScratchCopy(join(HERE, '..', '..', '..'));
const env = { ...process.env, WLED_HOST: '' }; delete env.DISPLAY; delete env.WAYLAND_DISPLAY;
const bridge = spawn('uv', ['run', '-q', join(root, 'simulator/live/bridge.py'), '--no-ble', '--no-picks-commit', '--port', String(PORT), '--host', '127.0.0.1',
  '--state-dir', join(root, '.bridge-state'), '--wled', '127.0.0.1', '--leds', '720', '--bus-bri', '37'], { env, cwd: root, stdio: 'ignore' });
const BASE = `http://127.0.0.1:${PORT}/`;
for (let i = 0; i < 150; i++) { try { if ((await fetch(`${BASE}live/status`)).ok) break; } catch { /* not up yet */ } await sleep(200); }
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM || undefined, headless: true, env,
  args: ['--autoplay-policy=no-user-gesture-required', '--ozone-platform=headless', '--mute-audio', '--disable-background-timer-throttling', '--disable-renderer-backgrounding'] });
const problems = [];
// whole-strip change in the wire frames within (t0, t0+ms] vs the last frame at or before t0
const flashOnWire = (t0, ms = 250) => {
  let k = -1; for (let i = 0; i < wire.length; i++) if (wire[i].at <= t0) k = i; else break;
  if (k < 0) return null;
  const z = wire[k].f; let best = 0;
  for (let i = k + 1; i < wire.length && wire[i].at <= t0 + ms; i++) {
    let ch = 0; for (let j = 0; j < 180; j++) { let d = 0; for (let c = 0; c < 3; c++) d += Math.abs(wire[i].f[j * 3 + c] - z[j * 3 + c]); if (d > 12) ch++; }
    best = Math.max(best, ch);
  }
  return best;
};
try {
  const page = await (await browser.newContext({ viewport: { width: 900, height: 700 } })).newPage();
  page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
  await page.goto(`${BASE}simulator/web/index.html?live=1&engine=1#arena`);
  await page.waitForFunction(() => window.sim && window.sim.state === 'IDLE', null, { timeout: 30000 });
  await sleep(1500);
  check(await page.evaluate(() => window.sim.cfg.shout_punch) === 1, 'engine page with the picks: shout_punch 1');
  await page.evaluate(() => { const s = window.sim; s.tunEls.energy_decay_per_sec.set(0); s.setSensor(true); s.skip(1); s.__sfx = 0; const o = s.sfx.punch.bind(s.sfx); s.sfx.punch = (...a) => { s.__sfx++; return o(...a); }; });
  await sleep(300);
  check(await page.evaluate(() => window.sim.state) === 'WARMING', 'sensor -> WARMING');
  await page.evaluate(() => window.sim.shoutFor(1200)); await sleep(2200);
  const snap = () => page.evaluate(() => {
    const s = window.sim, a = s.arena;
    return { state: s.state, energy: s.info.energy, fightBar: a.bars.fight ?? null, sess: a.currentSessionPunches, sessMax: a.currentSessionMaxPower, game: s.game.punches || 0,
      started: a.fightStartedAt, act: a.lastActivityAt, finishing: !!a.finishing, music: s.sfx.musicPlaying, playlist: !!s.playlist?.playing, endAge: s.brainLeds.shoutEndAge(), sfx: s.__sfx };
  });
  // 1. 20 punches in WARMING
  const b0 = await snap();
  info(`WARMING bar ${b0.energy}`);
  const flashes = [];
  for (let i = 0; i < 20; i++) {
    const p = 20 + Math.round((i * 37) % 81);
    const t0 = epochNow(); await page.evaluate((p) => window.sim.punch(p), p); await sleep(150);
    flashes.push({ p, t0 });
  }
  await sleep(400);
  const b1 = await snap();
  for (const k of ['state', 'energy', 'fightBar', 'sess', 'sessMax', 'game', 'started', 'act', 'finishing', 'music', 'playlist']) check(JSON.stringify(b1[k]) === JSON.stringify(b0[k]), `20 punches in WARMING: ${k} unchanged (${JSON.stringify(b0[k])} -> ${JSON.stringify(b1[k])})`);
  check(b1.endAge < 0, 'no end sequence');
  check(b1.sfx - b0.sfx === 20, `punch sound asked ${b1.sfx - b0.sfx} times for 20 punches`);
  const w = flashes.map((f) => flashOnWire(f.t0, 140));
  info(`wire: LEDs changed (of 180) within 140 ms after each punch: ${w.join(' ')}`);
  check(w.filter((x) => x >= 150).length >= 10, `the wire shows a whole-strip flash after most punches (${w.filter((x) => x >= 150).length} of 20)`);

  // 4. switch off mid-WARMING: no flash on the wire
  await page.evaluate(() => window.sim.tunEls.shout_punch.set(0)); await sleep(2700);
  const offW = [];
  for (const p of [60, 100, 40]) { const t0 = epochNow(); await page.evaluate((p) => window.sim.punch(p), p); await sleep(600); offW.push(flashOnWire(t0, 140)); }
  check(offW.every((x) => x != null && x < 60), `switch off: no whole-strip change after punches (${offW.join(' ')} LEDs)`);
  await page.evaluate(() => window.sim.tunEls.shout_punch.set(1));

  // 2 + 3. shout the bar full with punches every 100 ms; a punch in the same call as the bar becoming full
  const endSec = await page.evaluate(() => window.sim.brainLeds.shoutEndSec());
  const r = await page.evaluate(() => new Promise((res) => {
    const s = window.sim, a = s.arena; let fullAt = null, fightAt = null, gamePunchesAtFull = null, punchesInEnd = 0;
    const o = a.handleEnergyFull.bind(a);
    a.handleEnergyFull = () => { s.punch(90); o(); s.punch(70); if (!fullAt && a.finishing) { fullAt = performance.now(); gamePunchesAtFull = s.game.punches || 0; } };
    const iv = setInterval(() => { if (s.state !== 'WARMING') return; s.punch(30 + Math.random() * 70); if (fullAt) punchesInEnd++; }, 100);
    const sh = setInterval(() => { if (s.state === 'WARMING' && !a.finishing) s.shoutFor(900); }, 700);
    const watch = () => {
      if (s.state === 'FIGHT' && fightAt == null) {
        fightAt = performance.now();
        clearInterval(iv); clearInterval(sh);
        return res({ fullAt, fightAt, wait: (fightAt - fullAt) / 1000, sess: a.currentSessionPunches, game: s.game.punches || 0, gamePunchesAtFull, fightBar: a.bars.fight ?? null, started: a.fightStartedAt != null, punchesInEnd });
      }
      if (performance.now() - (window.__t0 ??= performance.now()) > 40000) { clearInterval(iv); clearInterval(sh); return res({ timeout: true, state: s.state, energy: s.info.energy }); }
      requestAnimationFrame(watch);
    };
    requestAnimationFrame(watch);
  }));
  check(!r.timeout, `shouting the bar full with punches every 100 ms reaches FIGHT (${JSON.stringify(r)})`);
  if (!r.timeout) {
    info(`bar full -> FIGHT ${r.wait.toFixed(2)} s (end sequence ${endSec.toFixed(2)} s); ${r.punchesInEnd} punches during the end sequence`);
    check(Math.abs(r.wait - endSec) < 0.25, `FIGHT after the end sequence's length despite punches (${r.wait.toFixed(2)} vs ${endSec.toFixed(2)} s)`);
    check(r.sess === 0 && r.game === 0 && r.gamePunchesAtFull === 0 && r.started, `FIGHT starts clean: session punches ${r.sess}, game punches ${r.game}, FIGHT bar ${JSON.stringify(r.fightBar)}, fight timer started`);
  }
  check(problems.length === 0, `no page errors${problems.length ? `: ${problems.slice(0, 3).join(' | ')}` : ''}`);
} finally {
  await browser.close();
  bridge.kill('SIGTERM'); await new Promise((res) => { bridge.once('exit', res); setTimeout(res, 4000); });
  sink.close();
  rmSync(root, { recursive: true, force: true });
}
console.log(bad ? `${bad} check(s) FAILED` : 'all checks passed');
process.exit(bad ? 1 : 0);
