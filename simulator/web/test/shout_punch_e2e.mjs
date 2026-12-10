// Punches react in SHOUT (tunable shout_punch, Yarden 10.12), the arena side, on the real simulator page in headless Chromium:
//   PLAYWRIGHT_CORE=<playwright-core> CHROMIUM=/usr/bin/chromium node simulator/web/test/shout_punch_e2e.mjs
// It serves the checkout itself (python3 -m http.server on a free loopback port, stopped at the end; SIM_URL=<index.html url> uses another
// server). No bridge: the page sends no LED frames anywhere; Chromium runs with --mute-audio, so nothing reaches the speakers; a fresh profile,
// nothing saved (no picks).
// Checks:
//   1. the tunable: row "Punches react in SHOUT" (key shout_punch) in the tuning list's "Simulator only" group, default 1.
//   2. in WARMING with the bar part full (drain 0, so it holds), punches 30 / 60 / 100 / 85 / 45 about 0.55 s apart: the strip flashes white
//      after the first four (every LED of the strip whitish within 0.3 s) and the 5th of the streak is FIGHT's combo wave (no white); the bar energy, the arena's session punches and max power, the game's punch count,
//      the state (WARMING), the fight timer (fightStartedAt null), the music (none playing, none started) and the end sequence are all unchanged;
//      the punch sound is played once per punch (sfx.punch) and its channel follows the punch-sound switch.
//   3. shout_punch 0 (not a pick: no unsaved change, Revert keeps it): the same punches flash nothing (the same 0.3 s window); the rest unchanged as in 2.
//   4. the bar still fills from shouts after the punches, and a full bar still starts FIGHT (the punches broke nothing).
// A bug this still misses: the PC engine (sw-sim-engine) runs the same page, but this does not drive it through the bridge from a phone (remote
// mode); the brain (Rust) has none of this until Yarden OKs the port.
import { createRequire } from 'module';
import { spawn } from 'child_process';
import net from 'net';
import path from 'path';
import { fileURLToPath } from 'url';
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_CORE || 'playwright-core');
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((res, rej) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); s.on('error', rej); });

let server = null, URL = process.env.SIM_URL;
if (!URL) {
  let port; do { port = await freePort(); } while ([8091, 19400, 8797].includes(port));
  server = spawn('python3', ['-m', 'http.server', String(port), '--bind', '127.0.0.1', '--directory', ROOT], { stdio: 'ignore' });
  URL = `http://127.0.0.1:${port}/simulator/web/index.html`;
  for (let i = 0; i < 50; i++) { try { const r = await fetch(URL); if (r.ok) break; } catch { /* not up yet */ } await sleep(100); }
}
const env = { ...process.env }; delete env.DISPLAY; delete env.WAYLAND_DISPLAY;
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM || undefined, headless: true, env, args: ['--autoplay-policy=no-user-gesture-required', '--ozone-platform=headless', '--mute-audio'] });
const problems = [];
let bad = 0;
const check = (ok, msg) => { if (!ok) bad++; console.log(`${ok ? 'ok  ' : 'FAIL'}  ${msg}`); };
try {
  const page = await (await browser.newContext({ viewport: { width: 1280, height: 900 } })).newPage();
  page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
  page.on('console', (m) => { if (m.type() === 'error' && !/404|Failed to load resource|WebSocket|ERR_CONNECTION/.test(m.text())) problems.push(`console.error: ${m.text()}`); });
  await page.goto(URL);
  await page.waitForFunction(() => window.sim && window.sim.state === 'IDLE');
  await sleep(500);

  // 1. the tunable
  const row = await page.evaluate(() => { const r = document.querySelector('#tunables .tun[data-tkey="shout_punch"]'); return r ? { name: r.querySelector('.nm').textContent, group: r.closest('details')?.querySelector('summary')?.textContent } : null; });
  check(row?.name === 'Punches react in SHOUT' && /Simulator only/.test(row?.group || ''), `tuning row: ${JSON.stringify(row)}`);
  check(await page.evaluate(() => window.sim.cfg.shout_punch) === 1, 'shout_punch defaults to 1 (on)');

  // to WARMING, the bar part full and holding (drain 0)
  await page.evaluate(() => { window.sim.tunEls.energy_decay_per_sec.set(0); window.sim.setSensor(true); window.sim.skip(1); });
  await sleep(200);
  check(await page.evaluate(() => window.sim.state) === 'WARMING', 'sensor on -> WARMING');
  await page.evaluate(() => window.sim.shoutFor(1500)); await sleep(2500);
  await page.evaluate(() => { const s = window.sim; s.__sfxPunches = 0; const o = s.sfx.punch.bind(s.sfx); s.sfx.punch = (...a) => { s.__sfxPunches++; return o(...a); }; });

  const snap = () => page.evaluate(() => {
    const s = window.sim, i = s.info;
    return { state: s.state, energy: i.energy, pct: i.energyPercentage * 100, sessPunches: s.arena.currentSessionPunches, sessMax: s.arena.currentSessionMaxPower, gamePunches: s.game.punches || 0,
      fightStartedAt: s.arena.fightStartedAt, finishing: !!s.arena.finishing, music: s.sfx.musicPlaying, playlist: !!s.playlist?.playing, endAge: s.brainLeds.shoutEndAge(), mode: s.brainLeds.mode };
  });
  // a punch, then up to 0.3 s of frames: was there one where every LED of the strip (max over the columns) is whitish?
  const punchAndWatch = (p) => page.evaluate((p) => new Promise((res) => {
    const s = window.sim, t0 = performance.now(); let flash = false;
    s.punch(p);
    const look = () => {
      const n = s.rig.n, cols = s.rig.cols; let all = true;
      for (let j = 0; j < n && all; j++) { let lo = 1; for (let ch = 0; ch < 3; ch++) lo = Math.min(lo, Math.max(...cols.map((c) => c[j * 3 + ch]))); if (lo < 0.3) all = false; }
      if (all) flash = true;
      if (performance.now() - t0 < 300) requestAnimationFrame(look); else res(flash);
    };
    requestAnimationFrame(look);
  }), p);

  const round = async (label, expectFlash) => {
    const before = await snap();
    check(before.state === 'WARMING' && before.pct > 5 && before.pct < 95, `${label}: WARMING with the bar at ${before.pct.toFixed(1)} %`);
    const sfx0 = await page.evaluate(() => window.sim.__sfxPunches);
    const flashes = [];
    for (const p of [30, 60, 100, 85, 45]) { flashes.push(await punchAndWatch(p)); await sleep(250); }
    const after = await snap(), sfx1 = await page.evaluate(() => window.sim.__sfxPunches);
    // Punch v2 as FIGHT draws it: every 5th punch of a streak (gaps under v2_combo_gap 1.2 s) is the combo wave in the scene's colour, no white
    const want = expectFlash ? [true, true, true, true, false] : [false, false, false, false, false];
    check(flashes.every((f, i) => f === want[i]), `${label}: ${expectFlash ? 'the strip flashes white after punches 1-4, the 5th of the streak is the combo wave (no white), as in FIGHT' : 'the strip flashes after no punch'} (${flashes.join(', ')})`);
    for (const k of ['state', 'energy', 'sessPunches', 'sessMax', 'gamePunches', 'fightStartedAt', 'finishing', 'music', 'playlist', 'mode']) check(after[k] === before[k], `${label}: ${k} unchanged (${before[k]} -> ${after[k]})`);
    check(after.endAge < 0, `${label}: the SHOUT end sequence did not start`);
    check(sfx1 - sfx0 === 5, `${label}: the punch sound played once per punch (${sfx1 - sfx0} of 5)`);
  };
  await round('shout_punch 1', true);
  // the punch sound's switch is the existing one: its channel goes silent with it, and back
  const sw = await page.evaluate(() => { const s = window.sim; const was = s.sfx.isOn('punch'); s.sfx.setMix('punch', { on: false }); const off = s.sfx.isOn('punch'); s.sfx.setMix('punch', { on: true }); return { was, off, back: s.sfx.isOn('punch') }; });
  check(sw.was && !sw.off && sw.back, `the punch sound's channel follows its switch (${JSON.stringify(sw)})`);

  await page.evaluate(() => window.sim.tunEls.shout_punch.set(0)); await sleep(2700); // the last ring of the round above is done
  // not a pick: switched off it is no unsaved change, and "Revert to saved" leaves it alone (the page's picks object; nothing is saved)
  const pk = await page.evaluate(() => { const p = window.sim.picks; const dirty = (p.status().dirty || []).map((c) => c.key); p.revert(); const after = window.sim.cfg.shout_punch; window.sim.tunEls.energy_decay_per_sec.set(0); return { dirty, after }; }); // revert brought the drain back: hold the bar again
  check(!pk.dirty.includes('shout_punch') && pk.after === 0, `picks: shout_punch 0 is not an unsaved change (${JSON.stringify(pk.dirty)}) and revert keeps it (${pk.after})`);
  await round('shout_punch 0', false);
  await page.evaluate(() => window.sim.tunEls.shout_punch.set(1));

  // 4. shouting still works after all that: the bar fills, and a full bar starts FIGHT
  const e0 = (await snap()).energy;
  await page.evaluate(() => window.sim.shoutFor(1500)); await sleep(2500);
  const e1 = (await snap()).energy;
  check(e1 > e0, `a shout after the punches still fills the bar (${e0.toFixed(0)} -> ${e1.toFixed(0)})`);
  let st = '';
  for (let i = 0; i < 40 && st !== 'FIGHT'; i++) { await page.evaluate(() => window.sim.shoutFor(1000)); await sleep(700); st = await page.evaluate(() => window.sim.state); }
  check(st === 'FIGHT', `shouting the bar full still starts FIGHT (${st})`);
  check(problems.length === 0, `no page errors${problems.length ? `: ${problems.slice(0, 3).join(' | ')}` : ''}`);
} finally {
  await browser.close();
  if (server) server.kill(); // our own python server, by its PID
}
console.log(bad ? `${bad} check(s) FAILED` : 'all checks passed');
process.exit(bad ? 1 : 0);
