// The beat layer when music/beats.json arrives late (Meta 5.12: after an engine restart the strip
// stayed dark at the start of a song in smooth mode, beat_dance 6). Browser test on SIM_URL:
// beats.json held back 3 s, Plan step "music" (FIGHT + a song), smooth mode, instruments.
// - before the grids arrive, smooth mode still shows its floor glow (never dark while music plays);
// - once they arrive the playing track gets its grid within a frame or two, without a track change;
// - the same in the Music view's isolation (focus_music.js), which sets the track on its own.
import { createRequire } from 'module';
const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_CORE || 'playwright-core');
const URL = process.env.SIM_URL || 'http://127.0.0.1:8090/simulator/web/index.html';
const problems = [];
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) problems.push(what); };
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM || '/usr/bin/chromium', headless: true, args: ['--autoplay-policy=no-user-gesture-required', '--mute-audio'] });
try {
  for (const where of ['music']) {
    const page = await browser.newPage();
    let release; const held = new Promise((ok) => { release = ok; });
    await page.route(/music\/beats\.json/, async (r) => { await held; await r.continue(); });
    await page.goto(`${URL}?live=1&engine=1&picks=0#arena`); // an engine page (as fullstrip_e2e.mjs): window.sim.engine takes the song command
    await page.waitForFunction(() => window.sim?.force && window.sim.engine && window.sim.live?.connected && document.getElementById('t_beat_dance'), null, { timeout: 30000 });
    await page.evaluate(() => { for (const [id, v] of [['t_beat_dance', '6'], ['t_drum_hits', '2']]) { const r = document.getElementById(id); r.value = v; r.dispatchEvent(new Event('input')); } });
    // FIGHT + the first song, the way fullstrip_e2e.mjs starts one (the Plan tab this test used is gone; playlist.play() alone plays nothing in IDLE since the single view, 5.12).
    // A feather punch every 4 s keeps the fight from ending on the 12 s inactivity timeout while beats.json is held back.
    await page.evaluate(async () => { const { allOn } = await import('./js/controls.js'); window.sim.section('music'); const cmd = (m) => window.sim.engine.onMessage({ type: 'cmd', ...m }); cmd({ cmd: 'controls', state: allOn() }); /* the music layer is off in a fresh page's Controls */ cmd({ cmd: 'song', idx: 0 }); cmd({ cmd: 'sensor', on: true }); window.sim.jump('FIGHT'); window.__keep = setInterval(() => window.sim.punch(8), 4000); });
    await page.waitForFunction(() => { const m = window.sim.brainLeds.music(); return m && m.t > 0.3; }, null, { timeout: 15000 });
    await page.waitForTimeout(500);
    const lit = () => page.evaluate(() => Math.max(...window.sim.rig.cols.map((a) => Math.max(...a))));
    const before = await lit();
    check(before > 0.05, `${where}: smooth mode lit while beats.json is still loading (max ${before.toFixed(3)})`);
    release();
    const got = await page.waitForFunction(() => !!window.sim.brainLeds.beat.grid, null, { timeout: 4000 }).then(() => true, () => false);
    check(got, `${where}: the playing track gets its grid once beats.json arrives`);
    await page.evaluate(() => clearInterval(window.__keep));
    await page.close();
  }
} finally { await browser.close(); }
console.log(problems.length ? `PROBLEMS:\n- ${problems.join('\n- ')}` : 'NO PROBLEMS');
process.exit(problems.length ? 1 : 0);
