// FIGHT full strip on the frames the page sends to the bridge (Yarden 6.12, "when players are hitting and active, the dancing
// lights fill the WHOLE strip"; docs/GAME.md "Activity meter"). Engine page (?engine=1&picks=0), Controls allOn(), beat_dance 2,
// music playing (Doom at 40 s), the default meter (highest tier 1, fires), for drum_hits 3 (dance) and 2 (instruments):
//  (a) idle: the dance is the lower part (p90 coverage < 0.5);
//  (b) power 50 once a second for 4 s (5 punches): from 3.3 s after the first punch until 1.2 s after the last one EVERY frame still has
//      >= 75 % of its LEDs lit (brightest channel > 10 %), the frames between beats included, but (Yarden 9.12: "never fill the bar all
//      the way with the dancing lights, then you can't see them") no stretch of frames has >= 95 % lit for longer than 0.4 s: the dance
//      rests at ~80 % and only the beats, kicks and the punch flash fill the strip for a moment;
//  (c) after the last punch the coverage falls under half within 2.5-4.6 s (drain ~4 s, eased: no frame-to-frame coverage
//      drop over 0.25) and stays under half;
//  (d) during the fill and the drain no frame-to-frame jump in the background level (the meter status) above 0.1.
//   uv run simulator/live/bridge.py --no-ble --no-picks-commit --wled 127.0.0.66 --port <free port> --host 127.0.0.1
//   SIM_URL=http://127.0.0.1:<port>/simulator/web/index.html PLAYWRIGHT_CORE=... CHROMIUM=/usr/bin/chromium node simulator/web/test/fullstrip_e2e.mjs
// FULLSTRIP_DUMP=<dir> also writes the captured frames (fullstrip-drums<N>.json) for the time-strip pictures.
// Needs the untracked music/*.mp3 and music/beats.json (skips clearly without the audio).
// A bug this still misses: a stretch of full-strip frames shorter than the frame gaps of a loaded page (it samples ~30 fps), a strip that is lit on the wire but too dim to read on the real LEDs after the bridge's gamma and
// brightness (10 % on the wire is ~1 % duty at gamma 2.2), and the colour of the full strip (coverage only).
import { createRequire } from 'module';
import { existsSync, writeFileSync } from 'fs';
import { fileURLToPath } from 'url';
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_CORE || 'playwright-core');
if (!existsSync(fileURLToPath(new URL('../../../music/01-doom-rip-and-tear.mp3', import.meta.url)))) { console.log('SKIP: music/01-doom-rip-and-tear.mp3 is not here (untracked audio)'); process.exit(0); }
const URL0 = (process.env.SIM_URL || 'http://127.0.0.1:8765/simulator/web/index.html') + '?live=1&engine=1&picks=0#arena';
const env = { ...process.env }; delete env.DISPLAY; delete env.WAYLAND_DISPLAY;
const PUNCH_SECS = Number(process.env.FULLSTRIP_SECS || 4); // FULLSTRIP_SECS=6 for the time-strip pictures
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const problems = [], results = [];
const check = (ok, what) => { (ok ? results : problems).push(what); };
for (const drums of (process.env.FULLSTRIP_DRUMS || '3,2').split(',').map(Number)) {
  // a browser per mode: a second context in the same browser did not start the music
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM || undefined, headless: true, env,
    args: ['--autoplay-policy=no-user-gesture-required', '--ozone-platform=headless', '--mute-audio', '--disable-background-timer-throttling', '--disable-renderer-backgrounding'] });
  const page = await (await browser.newContext({ viewport: { width: 900, height: 700 } })).newPage();
  page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
  await page.addInitScript((dump) => {
    window.__fr = [];
    const send = WebSocket.prototype.send;
    WebSocket.prototype.send = function (d) {
      if (d instanceof Uint8Array && d.length >= 540) {
        const n = d.length / 3; let lit = 0;
        for (let i = 0; i < n; i++) if (Math.max(d[i * 3], d[i * 3 + 1], d[i * 3 + 2]) > 25.5) lit++;
        const m = window.sim?.brainLeds?.meterStatus?.() ?? null;
        window.__fr.push({ t: performance.now(), c: lit / n, bg: m ? m.background : null, rgb: dump ? Array.from(d) : null });
      }
      return send.call(this, d);
    };
  }, !!process.env.FULLSTRIP_DUMP);
  await page.goto(URL0);
  await page.waitForFunction(() => window.sim?.engine && window.sim.live?.connected, null, { timeout: 20000 });
  await page.evaluate(async (drums) => {
    const cmd = (m) => window.sim.engine.onMessage({ type: 'cmd', ...m });
    const { allOn } = await import('./js/controls.js');
    cmd({ cmd: 'controls', state: allOn() });
    cmd({ cmd: 'tunables', values: { beat_dance: 2, drum_hits: drums } });
    cmd({ cmd: 'song', idx: 0 }); cmd({ cmd: 'sensor', on: true });
    window.sim.jump('FIGHT');
  }, drums);
  // the music must be playing before the measurement (it sometimes starts late on a fresh page): wait, re-ask once
  const playing = () => page.waitForFunction(() => (window.sim.brainLeds.music()?.t ?? 0) > 0, null, { timeout: 8000 }).then(() => true, () => false);
  // FIGHT ends after led fight_inactivity_timeout_sec = 30 s without a punch (Yarden 10.12; 12 s before); a song that starts late (up to 2 x 8 s here) used to let the fight end before the first
  // measuring punch (drums 2: COOLDOWN at the check). A feather punch every 4 s keeps it alive while waiting; its dance is gone (drain ~4 s) before the measurement starts.
  await page.evaluate(() => { window.__keep = setInterval(() => window.sim.punch(8), 4000); });
  if (!(await playing())) { console.log('note: the song started late; keeping the fight alive with feather punches'); await page.evaluate(() => window.sim.engine.onMessage({ type: 'cmd', cmd: 'song', idx: 0 })); await playing(); }
  await page.evaluate(() => clearInterval(window.__keep)); await sleep(5000);
  await page.evaluate(() => { window.sim.playlist.audio.currentTime = 40; });
  await sleep(500);
  const t0 = await page.evaluate(() => { window.__fr.length = 0; return performance.now(); });
  await sleep(3000);
  // power 50 once a second for 4 s (punches at 0, 1, 2, 3, 4 s), then the drain
  const tp = [];
  for (let i = 0; i <= PUNCH_SECS; i++) {
    tp.push(await page.evaluate(() => { const t = performance.now(); window.sim.punch(50); return t; }));
    await sleep(1000 - (await page.evaluate(() => performance.now()) - tp[i]));
  }
  const last = tp[tp.length - 1];
  await sleep(6000);
  const { fr, st, mt } = await page.evaluate(() => ({ fr: window.__fr, st: window.sim.state, mt: window.sim.brainLeds.music()?.t ?? null }));
  if (process.env.FULLSTRIP_DUMP) writeFileSync(`${process.env.FULLSTRIP_DUMP}/fullstrip-drums${drums}.json`, JSON.stringify({ t0: tp[0], last, frames: fr.map((f) => ({ t: f.t - tp[0], rgb: f.rgb })) }));
  check(st === 'FIGHT' && mt > 45, `drums ${drums}: still FIGHT with the music playing (${st}, music at ${mt?.toFixed(1)} s)`);
  const win = (a, b) => fr.filter((f) => f.t >= a && f.t < b);
  const p90 = (v) => { const s = v.map((f) => f.c).sort((x, y) => x - y); return s[Math.floor(0.9 * (s.length - 1))] ?? 0; };
  const idle = win(t0 + 500, tp[0]);
  check(idle.length > 40 && p90(idle) < 0.5, `drums ${drums}: idle the dance is the lower part (p90 coverage ${p90(idle).toFixed(2)}, ${idle.length} frames)`);
  const full = win(tp[0] + 3300, last + 1200);
  const worst = Math.min(...full.map((f) => f.c));
  const under = full.filter((f) => f.c < 0.75).length;
  check(full.length > 40 && worst >= 0.75, `drums ${drums}: power 50 once a second, from 3.3 s on every frame still >= 75 % lit (min ${(worst * 100).toFixed(1)} %, ${under}/${full.length} frames under)`);
  let stretch = 0, longestFull = 0, startFull = 0;
  for (const f of full) { if (f.c >= 0.95) { if (!stretch) startFull = f.t; stretch = f.t - startFull; longestFull = Math.max(longestFull, stretch); } else stretch = 0; }
  check(longestFull <= 400, `drums ${drums}: and it never stays >= 95 % lit for more than 0.4 s (longest stretch ${longestFull.toFixed(0)} ms: the beats and the punch flash only)`);
  const after = win(last, last + 6000);
  const down = after.find((f) => f.c < 0.5);
  const back = down ? (down.t - last) / 1000 : null;
  check(back != null && back >= 2.5 && back <= 4.6, `drums ${drums}: under half lit ${back == null ? 'never' : back.toFixed(2) + ' s'} after the last punch (drain ~4 s)`);
  check(win(last + 5000, last + 6000).every((f) => f.c < 0.5), `drums ${drums}: and it stays at the lower part 5-6 s after`);
  let drop = 0, bgJump = 0;
  const run = win(tp[0], last + 6000);
  for (let i = 1; i < run.length; i++) {
    if (run[i].t > last + 1200) drop = Math.max(drop, run[i - 1].c - run[i].c);
    if (run[i].bg != null && run[i - 1].bg != null) bgJump = Math.max(bgJump, Math.abs(run[i].bg - run[i - 1].bg));
  }
  check(drop <= 0.25, `drums ${drums}: the drain is smooth (largest coverage drop between two frames ${drop.toFixed(2)})`);
  check(bgJump <= 0.1, `drums ${drums}: the background level moves eased (largest step between two frames ${bgJump.toFixed(3)})`);
  console.log(`drums ${drums}: worst lit ${(worst * 100).toFixed(1)} %, drain ${back?.toFixed(2)} s`);
  await browser.close();
}
for (const r of results) console.log(`ok   ${r}`);
for (const p of problems) console.log(`FAIL ${p}`);
console.log(problems.length ? `${problems.length} PROBLEMS` : 'NO PROBLEMS');
process.exit(problems.length ? 1 : 0);
