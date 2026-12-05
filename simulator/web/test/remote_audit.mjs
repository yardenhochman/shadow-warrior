// Headless check that a remote page (index.html?live=1 while the PC engine runs) really reaches the engine and shows
// the engine's state, for each item of the remote-vs-engine audit (5.12):
//  - Plan tab: strength / volume sliders and the song pick reach the engine; Plan writes nothing into the remote's own storage;
//  - Controls: Reset volumes resets the engine's volumes; Reset tunables is one command, not one per tunable;
//  - presence: the "Someone in arena" toggle follows the engine's sensor; Force present / absent act on the engine;
// Run (fake WLED on its own address, your own free port; the engine is started by this test, muted, picks off):
//   WLED_HOST= uv run simulator/live/bridge.py --no-ble --port <port> --host 127.0.0.1 --wled 127.0.0.47
//   LIVE_URL=http://127.0.0.1:<port>/ PLAYWRIGHT_CORE=<playwright-core> CHROMIUM=/usr/bin/chromium node simulator/web/test/remote_audit.mjs
// Env: SHOTS (screenshot dir), ONLY (comma list of section names to run). Exits 1 on any problem.
import { createRequire } from 'module';
import { mkdirSync, mkdtempSync, rmSync } from 'fs';
import { spawn } from 'child_process';
import { tmpdir } from 'os';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
const require = createRequire(import.meta.url);
const PW = process.env.PLAYWRIGHT_CORE || 'playwright-core';
const { chromium } = require(PW);

const BASE = (process.env.LIVE_URL || 'http://127.0.0.1:8767/').replace(/\/?$/, '/');
const PAGE = `${BASE}simulator/web/index.html?live=1`;
const OUT = process.env.SHOTS || 'sim-shots'; mkdirSync(OUT, { recursive: true });
const ONLY = (process.env.ONLY || '').split(',').filter(Boolean);
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const env = { ...process.env }; delete env.DISPLAY; delete env.WAYLAND_DISPLAY;
const problems = [], results = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const check = (ok, msg) => { if (!ok) problems.push(msg); results.push(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); return ok; };
const status = async () => (await fetch(`${BASE}live/status`)).json();
const es = async () => { const r = await fetch(`${BASE}live/engine`); return r.ok ? r.json() : null; };
const until = async (fn, ms = 6000, step = 100) => { const t0 = Date.now(); let v; while (Date.now() - t0 < ms) { try { v = await fn(); if (v) return v; } catch { /* retry */ } await sleep(step); } return v; };
const section = (name) => !ONLY.length || ONLY.includes(name);

const browser = await chromium.launch({ executablePath: process.env.CHROMIUM || undefined, headless: true, env, args: ['--ozone-platform=headless', '--autoplay-policy=no-user-gesture-required', '--mute-audio'] });
const open = async (url, w = 390, h = 844, tag = 'page') => {
  const page = await (await browser.newContext({ viewport: { width: w, height: h } })).newPage();
  page.on('console', (m) => { if (m.type() === 'error' && !/status of 409/.test(m.text())) problems.push(`[${tag}] console.error: ${m.text()}`); });
  page.on('pageerror', (e) => problems.push(`[${tag}] pageerror: ${e.message}`));
  await page.goto(url);
  await page.waitForFunction(() => window.sim?.live?.connected && window.sim.live.status, null, { timeout: 10000 });
  return page;
};
/** Set a range input and fire input + change. */
const slide = (page, sel, v) => page.evaluate(([s, x]) => { const r = typeof s === 'string' ? document.querySelector(s) : s; r.value = String(x); r.dispatchEvent(new Event('input')); r.dispatchEvent(new Event('change')); }, [sel, v]);
let engine = null, profile = null;
const cmdsSeen = []; // engine log lines

try {
  check(!(await status()).engine.connected, 'no engine connected at the start (use your own bridge)');
  profile = mkdtempSync(join(tmpdir(), 'sw-engine-audit-'));
  engine = spawn(process.execPath, [join(ROOT, 'simulator/live/engine.mjs'), '--url', BASE.replace(/\/$/, ''), '--mute', '--profile', profile],
    { env: { ...env, PLAYWRIGHT_CORE: PW, SW_ENGINE_PICKS: '0' }, stdio: ['ignore', 'pipe', 'pipe'] });
  const elog = []; engine.stdout.on('data', (d) => elog.push(String(d))); engine.stderr.on('data', (d) => elog.push(String(d)));
  const e0 = await until(async () => { const s = await es(); return s?.tracks?.length ? s : null; }, 20000);
  if (!check(!!e0, `engine up with ${e0?.tracks?.length} tracks`)) throw new Error(`engine did not start:\n${elog.join('')}`);

  const r = await open(PAGE, 390, 844, 'r');
  check(await until(() => r.evaluate(() => window.sim.remote?.active), 5000), 'remote mode engaged');
  const storage = (k) => r.evaluate((key) => localStorage.getItem(key), k);

  // ---- Plan sliders (audit 2) and the remote's own storage (audit 18)
  if (section('plan')) {
    await r.evaluate(() => window.sim.view('plan')); await sleep(300);
    const str0 = await storage('sw-sim-strengths-v1'), prefs0 = await storage('sw-sim-prefs-v1');
    await slide(r, '.planStep[data-step="music"] .planItem[data-id="light.beat"] .planSlider input[type=range]', 0.6);
    check(await until(async () => (await es()).str['light.beat'] === 0.6, 3000), 'Plan strength slider (Lights dance) -> engine strength 0.6');
    await slide(r, '.planStep[data-step="music"] .planItem[data-id="sound.music"] .planSlider input[type=range]', 0.7);
    check(await until(async () => Math.abs((await es()).mix.music.vol - 0.7) < 1e-6, 3000), 'Plan volume slider (Fight music) -> engine volume 0.7');
    await sleep(800);
    check(await r.evaluate(() => document.querySelector('.planStep[data-step="music"] .planItem[data-id="light.beat"] .planSlider .planVal').textContent) === '60%', 'Plan still shows 60% after the engine echo');
    check(await storage('sw-sim-strengths-v1') === str0, 'Plan strength on a remote leaves the remote\'s own saved strengths alone');
    check(await storage('sw-sim-prefs-v1') === prefs0, 'Plan volume on a remote leaves the remote\'s own saved prefs alone');
    // a Plan toggle commits the Controls state: not into the remote's own storage either
    const ctl0 = await storage('sw-sim-controls-v1');
    await r.click('.planStep[data-step="idle"] .planItem[data-id="sound.wind"] .planToggle');
    check(await until(async () => (await es()).ctl['sound.wind'] === false, 3000), 'Plan toggle (Night wind off) -> engine');
    check(await storage('sw-sim-controls-v1') === ctl0, 'Plan toggle on a remote leaves the remote\'s own saved Controls alone');
    await r.click('.planStep[data-step="idle"] .planItem[data-id="sound.wind"] .planToggle');
    check(await until(async () => (await es()).ctl['sound.wind'] === true, 3000), 'Plan toggle (Night wind on) -> engine');
  }

  // ---- Plan song pick (audit 1): the chosen song plays on the engine
  if (section('song')) {
    await r.evaluate(() => window.sim.view('plan')); await sleep(300);
    const tracks = (await es()).tracks, pick = tracks.findIndex((t, i) => i > 1 && !t.candidate);
    await r.selectOption('#planSong-music', String(pick));
    check(await until(async () => (await es()).music.idx === pick, 3000), `Plan song select (${tracks[pick].title}) -> engine's next song`);
    await sleep(700);
    check(await r.evaluate(() => document.getElementById('planSong-music').value) === String(pick), 'Plan song select keeps the pick after the engine echo');
    await r.click('.planStep[data-step="music"] .planStart');
    const playing = await until(async () => { const s = await es(); return s.arena.currentState === 'FIGHT' && s.music.playing && s.music.idx === pick ? s : null; }, 6000);
    check(!!playing, `Plan Start -> engine FIGHT playing the picked song (${playing?.music?.title ?? JSON.stringify((await es()).music)})`);
    check(!(await es()).music.jukebox, 'the Plan song plays as the game\'s fight music (not the Music tab jukebox)');
    await r.click('.planStep[data-step="music"] .planNext');
    const want = tracks.findIndex((t, i) => i > pick && !t.candidate);
    check(await until(async () => { const s = await es(); return s.music.idx === want && s.music.playing; }, 4000), `Plan Next song -> engine plays the next song (${want})`);
    await r.evaluate(() => window.sim.jump('IDLE'));
    await until(async () => (await es()).arena.currentState === 'IDLE', 4000);
  }

  // ---- Controls: Reset volumes (audit 3), Reset tunables as one command (audit 14)
  if (section('reset')) {
    await r.evaluate(() => window.sim.view('controls')); await sleep(300);
    await slide(r, '.ctlItem[data-id="sound.wind"] .ctlExtra input[type=range]', 0.4);
    check(await until(async () => Math.abs((await es()).mix.wind.vol - 0.4) < 1e-6, 3000), 'Controls wind volume 40% -> engine');
    await r.evaluate(() => document.getElementById('mixReset').click());
    check(await until(async () => (await es()).mix.wind.vol === 1 && (await es()).mix.music.vol === 1, 3000), 'Reset volumes -> every engine volume back to 100%');
    await r.evaluate(() => window.sim.tunEls.energy_decay_per_sec.set(33));
    check(await until(async () => (await es()).cfg.energy_decay_per_sec === 33, 3000), 'tunable 33 -> engine');
    const c0 = (await status()).engine.cmds ?? null;
    await r.evaluate(() => { window.__sent = 0; const s = window.sim.live.send.bind(window.sim.live); window.sim.live.send = (m) => { if (m?.type === 'cmd') window.__sent++; return s(m); }; });
    await r.evaluate(() => document.getElementById('resetBtn').click());
    check(await until(async () => (await es()).cfg.energy_decay_per_sec !== 33, 3000), 'Reset tunables -> engine back to the defaults');
    const sent = await r.evaluate(() => window.__sent);
    check(sent <= 2, `Reset tunables sends ${sent} command(s), not one per tunable${c0 != null ? '' : ''}`);
  }

  // ---- presence (audit 7, 8)
  if (section('presence')) {
    await r.evaluate(() => window.sim.view('arena')); await sleep(200);
    // this page turns the sensor off, another remote turns it on: this page's toggle follows the engine
    await r.evaluate(() => window.sim.setSensor(false));
    check(await until(async () => (await es()).arena.sensor === false, 3000), 'r sensor off -> engine');
    await sleep(1700); // past this page's own echo hold
    const r2 = await open(PAGE, 1280, 860, 'r2');
    await until(() => r2.evaluate(() => window.sim.remote?.active), 5000);
    await r2.evaluate(() => window.sim.setSensor(true));
    check(await until(async () => (await es()).arena.sensor === true, 3000), 'r2 sensor on -> engine');
    check(await until(() => r.evaluate(() => document.getElementById('presenceToggle').checked), 3000), 'r\'s "Someone in arena" toggle follows the engine (on)');
    // P on r now turns it off (computed from the engine's state, not a stale local flag)
    await r.keyboard.press('p');
    check(await until(async () => (await es()).arena.sensor === false, 3000), 'P on r -> engine sensor off');
    await r2.context().close();
    // Force present / absent act on the engine's fusion (from nobody there: sensor off, fusion absent)
    await r.evaluate(() => window.sim.setSensor(false));
    check(await until(async () => { const a = (await es()).arena; return a.sensor === false && a.present === false; }, 3000), 'engine: sensor off, nobody present');
    await r.evaluate(() => document.getElementById('forcePresent').click());
    check(await until(async () => (await es()).arena.present === true, 3000), 'Force present -> engine present');
    await r.evaluate(() => document.getElementById('forceAbsent').click());
    check(await until(async () => (await es()).arena.present === false, 3000), 'Force absent -> engine absent');
    await r.evaluate(() => window.sim.jump('IDLE'));
  }

  await r.screenshot({ path: `${OUT}/remote-audit-last.png` });
} catch (e) {
  problems.push(`exception: ${e?.stack || e}`);
} finally {
  await browser.close().catch(() => {});
  if (engine) { engine.kill('SIGTERM'); await sleep(500); }
  if (profile) rmSync(profile, { recursive: true, force: true });
}
console.log(results.join('\n'));
if (problems.length) { console.log(`\n${problems.length} problem(s):\n${problems.join('\n')}`); process.exit(1); }
console.log('\nall good');
