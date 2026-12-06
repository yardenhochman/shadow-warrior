// FIGHT with music on the Arena defaults (Yarden 5.12, "the meter is full even when I'm not punching"): the beat dance takes
// only part of the strip between punches and reaches higher around punches, in every drum mode. Measured on the frames the
// page sends to the bridge (one-column layout: the brightest of the five columns per height), as an engine page
// (?engine=1&picks=0), Controls allOn(), beat_dance 2, music playing, preset storm, script: 8 s idle, 8 punches in ~3 s, 6 s idle.
//   WLED_HOST= uv run simulator/live/bridge.py --no-ble --port <free port> --host 127.0.0.1 --wled 127.0.0.3
//   SIM_URL=http://127.0.0.1:<port>/simulator/web/index.html PLAYWRIGHT_CORE=... CHROMIUM=/usr/bin/chromium node simulator/web/test/fight_beat_reach_e2e.mjs
// Needs the untracked music/*.mp3 and music/beats.json (skips clearly without the audio).
// Also (Yarden 5.12, after a live fight: "they're supposed to really go up and down"): between punches the lit height
// swings with the beat (median per-beat max - min of coverage, beats from music/beats.json, >= 0.1).
// A bug this still misses: a reach that is right on the wire but too dim or the wrong colour on the real strip (coverage only).
import { createRequire } from 'module';
import { existsSync, readFileSync } from 'fs';
import { fileURLToPath } from 'url';
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_CORE || 'playwright-core');
if (!existsSync(fileURLToPath(new URL('../../../music/01-doom-rip-and-tear.mp3', import.meta.url)))) { console.log('SKIP: music/01-doom-rip-and-tear.mp3 is not here (untracked audio)'); process.exit(0); }
const URL0 = (process.env.SIM_URL || 'http://127.0.0.1:8765/simulator/web/index.html') + '?live=1&engine=1&picks=0#arena';
const env = { ...process.env }; delete env.DISPLAY; delete env.WAYLAND_DISPLAY;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const problems = [], results = [];
const GRID = JSON.parse(readFileSync(fileURLToPath(new URL('../../../music/beats.json', import.meta.url))))['01-doom-rip-and-tear.mp3'];
const check = (ok, what) => { (ok ? results : problems).push(what); };
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM || undefined, headless: true, env,
  args: ['--autoplay-policy=no-user-gesture-required', '--ozone-platform=headless', '--mute-audio', '--disable-background-timer-throttling', '--disable-renderer-backgrounding'] });
for (const drums of [3, 2]) {
  const page = await (await browser.newContext({ viewport: { width: 900, height: 700 } })).newPage();
  page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
  await page.addInitScript(() => {
    window.__cov = [];
    const send = WebSocket.prototype.send;
    WebSocket.prototype.send = function (d) {
      if (d instanceof Uint8Array && d.length >= 540) { const n = d.length / 3; let lit = 0; for (let i = 0; i < n; i++) if (Math.max(d[i * 3], d[i * 3 + 1], d[i * 3 + 2]) > 25.5) lit++; window.__cov.push({ t: performance.now(), c: lit / n, mt: window.sim?.brainLeds?.music()?.t ?? null }); }
      return send.call(this, d);
    };
  });
  await page.goto(URL0);
  await page.waitForFunction(() => window.sim?.engine && window.sim.live?.connected, null, { timeout: 20000 });
  // the playlist loads asynchronously; a `song` command before it has tracks selects nothing (DIAG of a failed run: audio src empty)
  await page.waitForFunction(() => window.sim.playlist?.tracks?.length > 0, null, { timeout: 30000 });
  await page.evaluate(async (drums) => {
    const cmd = (m) => window.sim.engine.onMessage({ type: 'cmd', ...m });
    const { allOn } = await import('./js/controls.js');
    cmd({ cmd: 'controls', state: allOn() });
    cmd({ cmd: 'tunables', values: { beat_dance: 2, drum_hits: drums } });
    cmd({ cmd: 'preset', pin: 'storm' }); cmd({ cmd: 'song', idx: 0 }); cmd({ cmd: 'sensor', on: true });
    window.sim.jump('FIGHT');
  }, drums);
  // wait for the song to be really playing (7.12: a fixed 1.5 s was not enough when the machine was busy: the seek came before the audio had
  // loaded, the music never reached 45 s and the run failed with "music at undefined s"); then seek into the song
  await page.waitForFunction(() => { const a = window.sim.playlist?.audio; return a && !a.paused && a.currentTime > 0.2 && window.sim.brainLeds.music()?.t != null; }, null, { timeout: 30000 }).catch(() => console.log(`WARN drums ${drums}: the music did not start within 30 s`));
  await page.evaluate(() => { window.sim.playlist.audio.currentTime = 40; });
  await sleep(500);
  const t0 = await page.evaluate(() => { window.__cov.length = 0; return performance.now(); });
  await sleep(8000);
  let last = 0;
  for (const [gap, p] of [[0, 55], [350, 70], [300, 60], [400, 85], [350, 50], [300, 65], [450, 90], [350, 60]]) { await sleep(gap); last = await page.evaluate((p) => { const t = performance.now(); window.sim.punch(p); return t; }, p); }
  await sleep(6000);
  const { cov, st, mt } = await page.evaluate(() => ({ cov: window.__cov, st: window.sim.state, mt: window.sim.brainLeds.music()?.t ?? null }));
  if (!(st === 'FIGHT' && mt > 45)) console.log('DIAG music state', JSON.stringify(await page.evaluate(() => { const a = window.sim.playlist?.audio; return { src: a?.src, paused: a?.paused, rs: a?.readyState, err: a?.error?.message, t: a?.currentTime, net: a?.networkState, engine: !!window.sim.engine, st: window.sim.state, mus: window.sim.brainLeds.music(), log: (window.sim.logLines || []).slice(-8) }; })));
  check(st === 'FIGHT' && mt > 45, `drums ${drums}: still FIGHT with the music playing (${st}, music at ${mt?.toFixed(1)} s)`);
  const win = (a, b) => cov.filter((f) => f.t >= a && f.t < b).map((f) => f.c).sort((x, y) => x - y);
  const p90 = (v) => v[Math.floor(0.9 * (v.length - 1))] ?? 0;
  const idle = win(t0 + 1000, t0 + 8000), after = win(last + 500, last + 2000), relax = win(last + 4000, last + 6000);
  check(idle.length > 100 && p90(idle) < 0.5, `drums ${drums}: between punches the strip is lit under half way (p90 coverage ${p90(idle).toFixed(2)}, ${idle.length} frames)`);
  check(p90(after) > 0.55 && p90(after) > p90(idle) + 0.15, `drums ${drums}: after the punch burst the dance reaches higher (p90 ${p90(after).toFixed(2)} vs idle ${p90(idle).toFixed(2)})`);
  const sw = [], iw = cov.filter((f) => f.t >= t0 + 1000 && f.t < t0 + 8000 && f.mt != null);
  for (let i = 0; i + 1 < GRID.beats.length; i++) { const x = iw.filter((f) => f.mt >= GRID.beats[i] && f.mt < GRID.beats[i + 1]).map((f) => f.c); if (x.length >= 3) sw.push(Math.max(...x) - Math.min(...x)); }
  sw.sort((x, y) => x - y); const swing = sw[Math.floor(sw.length / 2)] ?? 0;
  check(sw.length > 8 && swing >= 0.1, `drums ${drums}: between punches the lights rise and fall with the beat (median per-beat swing ${swing.toFixed(3)} over ${sw.length} beats)`);
  check(p90(relax) < 0.55, `drums ${drums}: 4-6 s after the burst it relaxes (p90 ${p90(relax).toFixed(2)})`);
  await page.context().close();
}
await browser.close();
for (const r of results) console.log(`ok   ${r}`);
for (const p of problems) console.log(`FAIL ${p}`);
console.log(problems.length ? `${problems.length} PROBLEMS` : 'NO PROBLEMS');
process.exit(problems.length ? 1 : 0);
