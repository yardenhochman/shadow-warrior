// Headless check that a remote page (index.html?live=1 while the PC engine runs) really reaches the engine and shows
// the engine's state, for each item of the remote-vs-engine audit (5.12):
//  - Plan tab: strength / volume sliders and the song pick reach the engine; Plan writes nothing into the remote's own storage;
//  - Controls: Reset volumes resets the engine's volumes; Reset tunables is one command, not one per tunable;
//  - presence: the "Someone in arena" toggle follows the engine's sensor; Force present / absent act on the engine;
//  - settings the engine kept invisible (engine_state.prefs): Sound on/off, punch and fight-start sound, the Game flow fixes,
//    the pad's speaker / offset and the design sandbox go to the engine and follow it (another remote's change shows);
//  - ▶ previews play on the engine (a light preview lights the engine's strip frames); the pad table fills from the engine;
//  - a remote has no mic controls; an engine echo of an older value never moves a slider back; the engine status line;
//  - b3: the Music only banner and its exit, the engine's detector on the Shout tab, switches that are on but do nothing
//    say why, mode-only sliders hide, the warm-up heartbeat's own mixer channel;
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
/** Pick a select option and fire change (the select may sit in a folded group). */
const pick = (page, sel, v) => page.evaluate(([s, x]) => { const el = document.querySelector(s); el.value = x; el.dispatchEvent(new Event('change')); }, [sel, v]);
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

  // ---- settings mirrored with the engine (audit 4, 5, 10, 11, 12, 20)
  if (section('prefs')) {
    await r.evaluate(() => window.sim.view('arena')); await sleep(200);
    const prefs0 = await storage('sw-sim-prefs-v1');
    const p0 = (await es()).prefs;
    check(!!p0 && typeof p0.sound === 'boolean' && p0.impact && p0.open, `engine_state.prefs: ${JSON.stringify(p0)}`);
    const other = await r.evaluate((cur) => [...document.getElementById('impactSel').options].map((o) => o.value).find((v) => v !== cur), p0.impact);
    await pick(r, '#impactSel', other);
    check(await until(async () => (await es()).prefs.impact === other, 3000), `punch sound pick ${other} -> engine`);
    const openOther = await r.evaluate((cur) => [...document.getElementById('openSel').options].map((o) => o.value).find((v) => v !== cur), p0.open);
    await pick(r, '#openSel', openOther);
    check(await until(async () => (await es()).prefs.open === openOther, 3000), `fight start sound pick ${openOther} -> engine`);
    await r.click('#soundBtn');
    check(await until(async () => (await es()).prefs.sound === false, 3000), 'Sound off on the remote -> engine sound off');
    check(await r.evaluate(() => document.getElementById('soundBtn').textContent) === 'Sound off', 'the button shows Sound off');
    await r.click('#soundBtn');
    check(await until(async () => (await es()).prefs.sound === true, 3000), 'Sound on -> engine sound on');
    for (const k of ['koEnds', 'fixRearm']) {
      const want = !p0[k];
      await r.evaluate((id) => { const el = document.getElementById(id); el.checked = !el.checked; el.dispatchEvent(new Event('change')); }, k);
      check(await until(async () => (await es()).prefs[k] === want, 3000), `Game flow ${k} -> engine ${want}`);
    }
    await slide(r, '#padSpeaker', 0.3);
    await slide(r, '#padOffset', 6);
    check(await until(async () => { const p = (await es()).prefs; return p.padSpeaker === 0.3 && p.padOffsetDb === 6; }, 3000), 'pad Speaker volume 30 % and Detector offset +6 dB -> engine');
    await r.evaluate(() => { const el = document.getElementById('ledSandbox'); el.checked = true; el.dispatchEvent(new Event('change')); });
    check(await until(async () => (await es()).prefs.ledSandbox === true, 3000), 'design sandbox on -> engine');
    check(await r.evaluate(() => !document.getElementById('fxRemoteNote').hidden), 'the Effects panel says its stage choices stay on this page');
    await r.evaluate(() => { const el = document.getElementById('ledSandbox'); el.checked = false; el.dispatchEvent(new Event('change')); });
    check(await until(async () => (await es()).prefs.ledSandbox === false, 3000), 'design sandbox off -> engine');
    check(await storage('sw-sim-prefs-v1') === prefs0, 'none of these went into the remote\'s own saved prefs');
    // another remote's change shows here
    const r2 = await open(PAGE, 1280, 860, 'r2');
    await until(() => r2.evaluate(() => window.sim.remote?.active), 5000);
    await pick(r2, '#impactSel', p0.impact);
    await r2.evaluate(() => { const el = document.getElementById('koEnds'); el.checked = !el.checked; el.dispatchEvent(new Event('change')); });
    check(await until(() => r.evaluate((v) => document.getElementById('impactSel').value === v, p0.impact), 3000), 'r2 picks a punch sound: r\'s select follows the engine');
    check(await until(async () => (await r.evaluate(() => document.getElementById('koEnds').checked)) === p0.koEnds, 3000), 'r2 flips koEnds: r\'s toggle follows the engine');
    await r2.context().close();
    const line = await r.evaluate(() => document.getElementById('engineStatus').textContent);
    check(/^PC engine: sound on · brain renderer/.test(line) && /preset /.test(line) && /tab /.test(line), `engine status line: "${line}"`);
    await r.evaluate(() => { for (const id of ['fixRearm']) { const el = document.getElementById(id); el.checked = !el.checked; el.dispatchEvent(new Event('change')); } });
    await slide(r, '#padSpeaker', 0.6); await slide(r, '#padOffset', 0);
    await sleep(600);
  }

  // ---- previews play on the engine (audit 6)
  if (section('preview')) {
    await r.evaluate(() => window.sim.view('controls')); await sleep(300);
    await r.evaluate(() => window.sim.jump('IDLE'));
    await until(async () => (await es()).arena.currentState === 'IDLE', 4000);
    // idle glow off: the engine's strip is dark in IDLE
    await r.evaluate(() => { const cb = document.querySelector('.ctlItem[data-id="light.idle"] input[type=checkbox]'); if (cb.checked) cb.click(); });
    check(await until(async () => (await es()).ctl['light.idle'] === false, 3000), 'idle glow off -> engine');
    const litR = () => r.evaluate(() => window.sim.rig.cols.reduce((n, c) => n + c.filter((x) => x > 0.05).length, 0));
    check(await until(async () => (await litR()) === 0, 3000), 'engine strip dark in IDLE (frames on the remote)');
    const st0 = (await status()).engine;
    await r.evaluate(() => document.querySelector('.ctlItem[data-id="light.cooldown"] .ctlStr button[data-preview]').click());
    check(await until(async () => (await litR()) > 20, 2500, 50), 'Cooldown fire ▶ on the remote lights the engine\'s strip');
    await r.evaluate(() => document.querySelector('.ctlItem[data-id="sound.punch"] .mixTest').click());
    await sleep(500);
    const st1 = (await status()).engine;
    check(st1.cmds >= st0.cmds + 2 && st1.cmd_errors === st0.cmd_errors, `▶ commands reach the engine without errors (cmds ${st0.cmds} -> ${st1.cmds}, errors ${st1.cmd_errors})`);
    await r.evaluate(() => { const cb = document.querySelector('.ctlItem[data-id="light.idle"] input[type=checkbox]'); if (!cb.checked) cb.click(); });
  }

  // ---- mic (audit 9), echo hold (audit 13)
  if (section('misc')) {
    await r.evaluate(() => window.sim.view('controls')); await sleep(300);
    const mic = await r.evaluate(() => ({ btn: document.getElementById('micBtn').disabled, row: document.querySelector('.ctlItem[data-id="input.mic"] input').disabled, note: document.querySelector('.ctlItem[data-id="input.mic"] small').textContent }));
    check(mic.btn && mic.row && /no microphone/.test(mic.note), `remote: the mic controls are off with a note (${mic.note.slice(0, 60)})`);
    // a late engine echo of an older slider position (bridge/engine lag of 1-2 s) does not move the slider back:
    // the engine's own echoes are held back here for a moment to make that lag, then an echo of the older value arrives
    const k = 'energy_decay_per_sec';
    await r.evaluate(() => { const rm = window.sim.remote, on = rm.onMessage.bind(rm); window.__lag = []; rm.onMessage = (m) => { if (window.__lag && m.type === 'engine_state' && !m.__test) { window.__lag.push(m); return; } on(m); }; window.__unlag = () => { const q = window.__lag; window.__lag = null; for (const m of q) on(m); }; });
    await r.evaluate((key) => { window.sim.tunEls[key].set(41); window.sim.tunEls[key].set(42); }, k);
    await sleep(1000);
    await r.evaluate((key) => window.sim.remote.onMessage({ type: 'engine_state', __test: true, cfg: { ...window.sim.cfg, [key]: 41 } }), k);
    check(await r.evaluate((key) => window.sim.cfg[key], k) === 42, `an echo of the older slider value (41) arriving 1 s late does not move it back (shows ${await r.evaluate((key) => window.sim.cfg[key], k)})`);
    check(await until(async () => (await es()).cfg[k] === 42, 3000), 'the engine has the last value (42)');
    await r.evaluate(() => window.__unlag()); // the delayed engine messages arrive, with the echo of 42
    await sleep(800);
    await r.evaluate((key) => window.sim.remote.onMessage({ type: 'engine_state', __test: true, cfg: { ...window.sim.cfg, [key]: 9 } }), k);
    check(await r.evaluate((key) => window.sim.cfg[key], k) === 9, 'once the engine confirmed it, its later changes show again');
    await r.evaluate(() => window.sim.tunEls.energy_decay_per_sec.set(window.sim.cfg.energy_decay_per_sec)); // back in line with the engine
  }

  // ---- the pad table on a remote fills from the engine's detector (audit 11)
  if (section('pad')) {
    await r.evaluate(() => window.sim.view('shout')); await sleep(400);
    await r.evaluate(() => { window.sim.remote.cmd({ cmd: 'planpin', on: true }); window.sim.remote.cmd({ cmd: 'hold', state: 'WARMING' }); window.sim.jump('WARMING'); });
    await until(async () => (await es()).arena.currentState === 'WARMING', 4000);
    const el = r.locator('#padArea'); await el.scrollIntoViewIfNeeded(); const b = await el.boundingBox();
    await r.mouse.move(b.x + b.width * 0.55, b.y + b.height * 0.08); await r.mouse.down(); await sleep(1500); await r.mouse.up();
    const row = await until(() => r.evaluate(() => { const tr = document.querySelector('#padRows tr'); return tr ? [...tr.cells].map((c) => c.textContent) : null; }), 3000);
    check(!!row && /engine/.test(row.join(' ')), `the pad table gets a row from the engine's detector: ${JSON.stringify(row)}`);
    await r.evaluate(() => { window.sim.remote.cmd({ cmd: 'hold', state: null }); window.sim.remote.cmd({ cmd: 'planpin', on: false }); });
  }

  // ---- Music only banner, engine detector, the switches that said nothing (audit 15, 17, 19, 21, 22)
  if (section('b3')) {
    // another remote opens the Music tab: the engine is in Music only; this remote shows it on its own tab, with an exit
    await r.evaluate(() => window.sim.view('arena')); await sleep(300);
    const r2 = await open(PAGE, 390, 844, 'r2');
    await until(() => r2.evaluate(() => window.sim.remote?.active), 5000);
    await r2.evaluate(() => window.sim.view('music'));
    check(await until(async () => (await es()).music.isolated, 4000), 'a remote on the Music tab puts the engine in Music only');
    check(await until(() => r.evaluate(() => document.getElementById('musicOnlyBanner')?.hidden === false), 3000), 'the other remote (Arena tab) shows the Music only banner');
    check(/Music only on the PC engine/.test(await r.evaluate(() => document.getElementById('musicOnlyText')?.textContent)), 'the banner says what is off');
    if (process.env.SHOTS) await r.screenshot({ path: `${OUT}/music-only-banner.png`, clip: { x: 0, y: 0, width: 390, height: 300 } });
    await r.evaluate(() => document.getElementById('musicOnlyExit')?.click());
    check(await until(async () => !(await es()).music.isolated, 3000), 'Turn Music only off: the engine leaves Music only');
    check(await until(() => r.evaluate(() => document.getElementById('musicOnlyBanner')?.hidden), 3000), 'the banner goes away');
    await r2.evaluate(() => window.sim.remote.cmd({ cmd: 'musiconly', on: true })); await r2.evaluate(() => window.sim.view('arena')); await sleep(300); await r2.context().close();

    // the Shout tab's detector on a remote shows the engine's detector (engine_state.det)
    await r.evaluate(() => window.sim.view('shout')); await sleep(300);
    const det = await until(async () => (await es()).det?.f, 4000);
    check(!!det, `the engine publishes its detector (det.f band ${det?.band_db})`);
    check(await until(async () => { const d = (await es()).det?.f; const t = await r.evaluate(() => document.getElementById('lvlVal').textContent); return d && t.includes(`floor ${d.noise_floor_db.toFixed(1)}`); }, 3000),
      `the remote's detector panel shows the engine's floor (${await r.evaluate(() => document.getElementById('lvlVal').textContent)})`);
    check(await r.evaluate(() => document.getElementById('micStatus').textContent) === 'PC engine detector', 'the detector panel says it is the PC engine\'s');
    if (process.env.SHOTS) await r.locator('#detectorPanel').screenshot({ path: `${OUT}/shout-detector-remote.png` });

    // switches that are on but do nothing say why; mode sliders show only in their mode
    await r.evaluate(() => window.sim.view('controls')); await sleep(300);
    const unfold = (g) => r.evaluate((id) => { const f = document.querySelector(`.ctlGroup[data-group="${id}"] [aria-expanded]`); if (f?.getAttribute('aria-expanded') === 'false') f.click(); }, g);
    const tun = (k, v) => r.evaluate(([key, x]) => window.sim.tunEls[key].set(x), [k, v]);
    const gate = (id) => r.evaluate((i) => { const g = document.querySelector(`.ctlItem[data-id="${i}"] .ctlGate`); return g && !g.hidden ? g.textContent : ''; }, id);
    const rowHidden = (k) => r.evaluate((key) => document.querySelector(`.ctlItem .tun[data-tkey="${key}"]`)?.closest('.tun').hidden, k);
    const bd0 = (await es()).cfg.beat_dance, dh0 = (await es()).cfg.drum_hits;
    await tun('beat_dance', 3); await tun('drum_hits', 0); await sleep(400);
    check(/Lights hit with the drums.*0/.test(await gate('light.drums')), `drums on with drum hits 0: the drums switch says so (${await gate('light.drums')})`);
    check(await rowHidden('beat_flash_mix') === true && await rowHidden('beat_smooth') === true, 'beat mode 3: the mode-5 mix and smoothness sliders are hidden');
    await tun('beat_dance', 5); await tun('drum_hits', 2); await sleep(400);
    check(await gate('light.drums') === '', 'drum hits 2: no note');
    check(await rowHidden('beat_flash_mix') === false && await rowHidden('beat_smooth') === false, 'beat mode 5: the mix and smoothness sliders show');
    if (process.env.SHOTS) { await unfold('music'); await tun('drum_hits', 0); await sleep(300); await r.locator('.ctlGroup[data-group="music"]').screenshot({ path: `${OUT}/controls-music-gates.png` }); }
    await tun('beat_dance', bd0); await tun('drum_hits', dh0);
    const moments = (await es()).ctl['leds.moments'];
    if (moments) await r.evaluate(() => document.querySelector('.ctlItem[data-id="leds.moments"] input[type=checkbox]').click());
    await until(async () => (await es()).ctl['leds.moments'] === false, 3000);
    check(/Does nothing now/.test(await until(() => gate('light.victory'), 2000) || ''), 'victory finale on with the preset moments off (brain renderer): the switch says it does nothing');

    // the warm-up heartbeat has its own mixer channel; the dead K.O. sound is gone
    const mix = (await es()).mix;
    check(!!mix.heartwarm && !mix.ko, `engine mixer: heartwarm channel ${!!mix.heartwarm}, no ko channel ${!mix.ko}`);
    check(await r.evaluate(() => !document.querySelector('.ctlItem[data-id="sound.ko"]') && !!document.querySelector('.ctlItem[data-id="sound.heartwarm"] input[type=range]')), 'Controls: no K.O. row; the warm-up heartbeat has its own volume');
    const hv = mix.heart.vol;
    await slide(r, '.ctlItem[data-id="sound.heartwarm"] .ctlExtra > input[type=range]', 0.35);
    check(await until(async () => { const m = (await es()).mix; return Math.abs(m.heartwarm.vol - 0.35) < 1e-6 && m.heart.vol === hv; }, 3000), 'the warm-up heartbeat volume moves only its own engine channel');
    if (process.env.SHOTS) { await unfold('ambience'); await sleep(200); await r.locator('.ctlGroup[data-group="ambience"]').screenshot({ path: `${OUT}/controls-ambience-heartwarm.png` }); await unfold('shoutmeter'); await sleep(200); await r.locator('.ctlGroup[data-group="shoutmeter"]').screenshot({ path: `${OUT}/controls-shoutmeter-groups.png` }); }
    if (moments) await r.evaluate(() => document.querySelector('.ctlItem[data-id="leds.moments"] input[type=checkbox]').click());
  }

  const failed = elog.join('').split('\n').filter((l) => /command \w+ failed|unknown command/.test(l));
  check(!failed.length, `no engine command failed${failed.length ? `: ${failed.slice(0, 3).join(' | ')}` : ''}`);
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
