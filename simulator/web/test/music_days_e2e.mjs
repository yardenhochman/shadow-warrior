// Music days end to end (Yarden 5.12: "a music tab that shows the songs and on which day they'll be heard, and lets me move
// songs between days"). Starts its own bridge on a free port with SW_MUSIC_DIR = a temp copy of the music metadata (never
// writes music/schedule.json), opens the engine page (?engine=1, what engine.mjs loads) and a phone page (390 px) on the
// Music days tab, then:
//  - toggles song 1 to day-1-only in the tab: schedule.json in the temp dir lists it with day 1 only, the bridge log names the
//    change, and the engine (no reload, its 15 s poll) leaves it out of the 11.12 playlist and keeps it on 9.12; a fight on
//    11.12 standing on song 1 passes over it;
//  - the last day of a song cannot be switched off (the toggle refuses, the API answers 400, the file is unchanged);
//  - an unknown file and a day that is not an event day are refused (400, file unchanged);
//  - toggling day 2 back puts the song on both days again (unlisted in the file);
//  - a day with no song picked (every song Fri only) says the arena plays all of them, and the engine does.
// Run: PLAYWRIGHT_CORE=<playwright-core> CHROMIUM=/usr/bin/chromium node simulator/web/test/music_days_e2e.mjs
// Env: SW_TEST_WLED = the test bridge's fake WLED address (default 127.0.0.3; parallel runs pick their own). SHOTS=<dir> also saves 390 px and 1440 px screenshots of the tab. Needs uv, ffprobe and the untracked music/*.mp3
// (a worktree: hardlink them in). About 1 minute. Exits 1 on any problem.
// A bug this still misses: the brain on the station reads schedule.json only from its own playlist_dir (deploy copies it).
import { createRequire } from 'module';
import { mkdtempSync, copyFileSync, readFileSync, writeFileSync, rmSync, mkdirSync, existsSync } from 'fs';
import { spawn } from 'child_process';
import { tmpdir } from 'os';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import net from 'net';
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_CORE || 'playwright-core');
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const D1 = '2026-12-09', D2 = '2026-12-11';
const SONG = '01-doom-rip-and-tear.mp3', DAY2_ONLY = '29-propellerheads-spybreak-matrix.mp3';
const env = { ...process.env }; delete env.DISPLAY; delete env.WAYLAND_DISPLAY;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const problems = [], results = [];
const check = (ok, msg) => { if (!ok) problems.push(msg); results.push(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); return ok; };
const until = async (fn, ms = 8000, step = 150) => { const t0 = Date.now(); let v; while (Date.now() - t0 < ms) { try { v = await fn(); if (v) return v; } catch { /* retry */ } await sleep(step); } return v; };

const dir = mkdtempSync(join(tmpdir(), 'sw-musicdays-'));
for (const f of ['playlist.tsv', 'schedule.json', 'segments.json', 'loudness.json', 'beats.json']) copyFileSync(join(ROOT, 'music', f), join(dir, f));
const sched = () => JSON.parse(readFileSync(join(dir, 'schedule.json'), 'utf8'));
const port = await new Promise((res) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); });
const BASE = `http://127.0.0.1:${port}/`;
let blog = '';
const bridge = spawn('uv', ['run', '-q', join(ROOT, 'simulator/live/bridge.py'), '--no-ble', '--port', String(port), '--host', '127.0.0.1', '--wled', process.env.SW_TEST_WLED || '127.0.0.3', '--no-picks-commit'],
  { env: { ...env, SW_MUSIC_DIR: dir, WLED_HOST: '', SW_ENGINE_PICKS: '0', SW_BRIDGE_STATE_DIR: join(dir, 'bridge-state') }, stdio: ['ignore', 'pipe', 'pipe'] });
bridge.stdout.on('data', (d) => { blog += d; }); bridge.stderr.on('data', (d) => { blog += d; });
const post = async (body) => { const r = await fetch(`${BASE}live/music-schedule`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); return { status: r.status, body: await r.json().catch(() => null) }; };
let browser;
try {
  check(await until(() => fetch(`${BASE}live/status`).then((r) => r.ok), 30000), `bridge up on :${port}`);
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM || undefined, headless: true, env,
    args: ['--autoplay-policy=no-user-gesture-required', '--ozone-platform=headless', '--mute-audio'] });

  // The engine page.
  const eng = await (await browser.newContext()).newPage();
  const errs = []; eng.on('pageerror', (e) => errs.push(e.message));
  await eng.goto(`${BASE}simulator/web/index.html?live=1&engine=1&picks=0#arena`);
  await eng.waitForFunction(() => window.sim?.engine && window.sim.playlist.available, null, { timeout: 30000 });
  const forDay = (d) => eng.evaluate((d) => (window.sim.playlist.gameFiles ? window.sim.playlist.gameFiles(d) : null), d);
  const a1 = await forDay(D1), a2 = await forDay(D2);
  check(Array.isArray(a1) && a1.includes(SONG) && !a1.includes(DAY2_ONLY), 'engine before: 9.12 has song 1, not the day-2-only song 29');
  check(Array.isArray(a2) && a2.includes(SONG) && a2.includes(DAY2_ONLY), 'engine before: 11.12 has song 1 and song 29');

  // The phone: the Music days tab.
  const phone = await (await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2 })).newPage();
  phone.on('pageerror', (e) => errs.push('phone: ' + e.message));
  await phone.goto(`${BASE}simulator/web/index.html?live=1#days`);
  const row = (f) => phone.locator(`.mdRow[data-file="${f}"]`);
  const hasTab = await until(() => row(SONG).count(), 15000);
  check(hasTab, 'the Music days tab lists song 1');
  if (hasTab) {
    check(await phone.locator('.mdRow').count() === 28, 'the tab lists all 28 playlist songs');
    check(await phone.evaluate(() => { const d = document.getElementById('sec-days'); return !!d && d.open && !d.hidden && d.closest('#side') !== null; }), '#days opens the Music days section of the controls panel');
    const counts = await phone.locator('.mdDayCount').allTextContents(), notes = await phone.locator('.mdDayNote').allTextContents();
    check(JSON.stringify(counts) === JSON.stringify(['18 songs', '28 songs']) && notes.every((c) => /^\d+ min/.test(c)), `per-day counts and minutes: ${JSON.stringify(counts)} ${JSON.stringify(notes)}`);
    if (process.env.SHOTS) { mkdirSync(process.env.SHOTS, { recursive: true }); await phone.screenshot({ path: join(process.env.SHOTS, 'days-390.png'), fullPage: false }); await phone.evaluate(() => { const side = document.getElementById('side'); side.scrollTop += document.querySelector('.mdDays').getBoundingClientRect().top - side.getBoundingClientRect().top - 120; }); await sleep(300); await phone.screenshot({ path: join(process.env.SHOTS, 'days-390-list.png') }); }
    // Preview plays on this device, a second press stops it.
    await row(SONG).locator('[data-a="preview"]').click();
    check(await until(() => row(SONG).locator('.mdPlay.on').count(), 4000), 'preview starts (the button shows stop)');
    await row(SONG).locator('[data-a="preview"]').click();
    check(!(await row(SONG).locator('.mdPlay.on').count()), 'preview stops on a second press');
    // Song 1 to day 1 only: switch day 2 off.
    await row(SONG).locator(`[data-day="${D2}"]`).click();
    await until(() => JSON.stringify(sched().tracks[SONG]) === JSON.stringify([D1]), 5000);
    check((await phone.locator('.mdDayCount').allTextContents())[1] === '27 songs', 'day 2 count drops to 27');
    check(await row(SONG).locator('.mdOnly').textContent() === 'Wed only', 'song 1 is tagged Wed only');
  } else {
    const r = await post({ file: SONG, days: [D1], who: 'e2e' });   // no tab: still check the rest
    check(r.status === 200, `POST day-1-only answered ${r.status}`);
  }
  check(JSON.stringify(sched().tracks[SONG]) === JSON.stringify([D1]), `schedule.json: song 1 on day 1 only (${JSON.stringify(sched().tracks[SONG])})`);
  check(/music schedule: .* set 01-doom-rip-and-tear\.mp3: 2026-12-09,2026-12-11 -> 2026-12-09/.test(blog), 'the bridge log names the change');

  // The engine picks it up without a reload (15 s poll).
  const picked = await until(async () => { const d2 = await forDay(D2); return d2 && !d2.includes(SONG); }, 20000, 500);
  check(picked, 'engine: 11.12 playlist leaves out song 1 (no restart)');
  check((await forDay(D1))?.includes(SONG), 'engine: 9.12 playlist still has song 1');
  const fight = await eng.evaluate(({ SONG, D2 }) => { const p = window.sim.playlist; if (!p.toGameTrack) return null; const day = p.day; p.day = D2; p.idx = p.tracks.findIndex((t) => t.file === SONG); p.toGameTrack(); const f = p.current.file; p.day = day; return f; }, { SONG, D2 });
  check(fight && fight !== SONG, `a fight on 11.12 standing on song 1 plays ${fight} instead`);

  // The last day stays.
  const before = readFileSync(join(dir, 'schedule.json'), 'utf8');
  if (hasTab) {
    const last = row(SONG).locator(`[data-day="${D1}"]`);
    await last.click({ force: true }); await sleep(800);
    check(await last.getAttribute('aria-pressed') === 'true', 'the tab keeps song 1 on its last day');
    check(/at least one day/.test(await phone.locator('#mdStatus').textContent()), 'the tab says a song needs a day');
  }
  let r = await post({ file: SONG, days: [], who: 'e2e' });
  check(r.status === 400 && /at least one day/.test(r.body?.error), `API refuses no day (${r.status})`);
  r = await post({ file: 'evil.mp3', days: [D1], who: 'e2e' });
  check(r.status === 400 && /unknown track/.test(r.body?.error), `API refuses an unknown file (${r.status})`);
  r = await post({ file: '../schedule.json', days: [D1], who: 'e2e' });
  check(r.status === 400, `API refuses a path (${r.status})`);
  r = await post({ file: SONG, days: ['2026-12-10'], who: 'e2e' });
  check(r.status === 400 && /not an event day/.test(r.body?.error), `API refuses a day that is not an event day (${r.status})`);
  check(readFileSync(join(dir, 'schedule.json'), 'utf8') === before, 'refusals left schedule.json unchanged');

  // Back to both days.
  if (hasTab) {
    await row(SONG).locator(`[data-day="${D2}"]`).click();
    await until(() => !(SONG in sched().tracks), 5000);
    if (process.env.SHOTS) {
      await phone.setViewportSize({ width: 1440, height: 900 }); await sleep(400);
      await phone.screenshot({ path: join(process.env.SHOTS, 'days-1440.png') });
    }
  } else await post({ file: SONG, days: [D1, D2], who: 'e2e' });
  check(!(SONG in sched().tracks) && sched().tracks[DAY2_ONLY]?.join() === D2, 'song 1 back on both days (unlisted), song 29 still day 2 only');
  check(!existsSync(join(dir, 'schedule.tmp')), 'no temp file left');
  // A day with no song picked (every song Fri only): the arena plays all of them, and the card says so (not "0 songs").
  if (hasTab) {
    const files = (await (await fetch(`${BASE}live/music-schedule`)).json()).tracks.map((t) => t.file);
    writeFileSync(join(dir, 'schedule.json'), JSON.stringify({ days: [D1, D2], tracks: Object.fromEntries(files.map((f) => [f, [D2]])) }));
    await phone.reload();
    await until(() => phone.locator('.mdDayCount').count(), 15000);
    const counts = await phone.locator('.mdDayCount').allTextContents(), note = await phone.locator('.mdDayHead.fallback .mdDayNote').allTextContents();
    check(JSON.stringify(counts) === JSON.stringify([`All ${files.length} songs`, `${files.length} songs`]) && note.length === 1 && /plays all of them/.test(note[0]),
      `a day with no song picked says the arena plays all of them: ${JSON.stringify(counts)} ${JSON.stringify(note)}`);
    const sum = await phone.locator('#sec-days summary small').textContent().catch(() => '');
    check(/all \d+ \(none picked\)/.test(sum) && !/\b0 songs/.test(sum), `summary line: ${sum}`);
    if (process.env.SHOTS) await phone.screenshot({ path: join(process.env.SHOTS, 'days-fallback.png') });
    const engDay1 = await until(async () => { const d1 = await forDay(D1); return d1 && d1.length === files.length && d1; }, 20000, 500);
    check(engDay1, 'engine: 9.12 with no song picked plays all of them');
  }
  check(!errs.length, `no page errors ${errs.join(' | ')}`);
} catch (e) {
  check(false, `test crashed: ${e.stack || e}`);
} finally {
  await browser?.close().catch(() => {});
  bridge.kill('SIGTERM');
  rmSync(dir, { recursive: true, force: true });
}
console.log(results.join('\n'));
if (problems.length) { console.log(`\nPROBLEMS (${problems.length}):\n` + problems.join('\n') + '\n--- bridge log tail ---\n' + blog.split('\n').slice(-15).join('\n')); process.exit(1); }
console.log('OK');
