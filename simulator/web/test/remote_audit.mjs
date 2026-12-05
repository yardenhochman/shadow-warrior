// Headless check that a remote page (index.html?live=1 while the PC engine runs) really reaches the engine and shows
// the engine's state, for each item of the remote-vs-engine audit (5.12):
//  - the page is one view (arena + a side panel of <details> sections, no tabs): Controls strength / volume sliders and
//    switches reach the engine and write nothing into the remote's own storage; the Music section's song list plays on the
//    engine (a jukebox song) and closing the section stops it;
//  - Controls: Reset volumes resets the engine's volumes; Reset tunables is one command, not one per tunable;
//  - presence: the "Someone in arena" toggle follows the engine's sensor; Force present / absent act on the engine;
//  - settings the engine kept invisible (engine_state.prefs): Sound on/off, punch and fight-start sound, the Game flow fixes,
//    the pad's speaker / offset and the design sandbox go to the engine and follow it (another remote's change shows);
//  - ▶ previews play on the engine (a light preview lights the engine's strip frames); the pad table fills from the engine;
//  - a remote has no mic controls; an engine echo of an older value never moves a slider back; the engine status line;
//  - Force mode (header buttons) reaches the engine (engine_state.force) and shows on another remote;
//  - Music only is an explicit switch, off on a fresh engine; opening the Music section does not isolate; the switch on one
//    remote shows the banner on another, and the banner's exit turns it off on the engine;
//  - b3: the engine's detector in the Shout section, switches that are on but do nothing
//    say why, mode-only sliders hide, the warm-up heartbeat's own mixer channel;
// Run (fake WLED on its own address, your own free port; the engine is started by this test, muted, picks off):
//   WLED_HOST= uv run simulator/live/bridge.py --no-ble --port <port> --host 127.0.0.1 --wled 127.0.0.47
//   LIVE_URL=http://127.0.0.1:<port>/ PLAYWRIGHT_CORE=<playwright-core> CHROMIUM=/usr/bin/chromium node simulator/web/test/remote_audit.mjs
// Env: SHOTS (screenshot dir), ONLY (comma list of section names to run: plan, song, reset, presence, prefs, fx, preview, misc, pad, force, b3). Exits 1 on any problem.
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
/** Open (or close) a side-panel section: <details id="sec-<name>">. */
const sec = (page, name, open = true) => page.evaluate(([n, o]) => { const d = document.getElementById(`sec-${n}`); d.open = o; }, [name, open]);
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

  // ---- Controls strength / volume sliders and switches (audit 2) and the remote's own storage (audit 18)
  if (section('plan')) {
    await sec(r, 'controls'); await sleep(300);
    const str0 = await storage('sw-sim-strengths-v1'), prefs0 = await storage('sw-sim-prefs-v1');
    await slide(r, '.ctlItem[data-id="light.beat"] .ctlStr input[type=range]', 0.6);
    check(await until(async () => (await es()).str['light.beat'] === 0.6, 3000), 'Controls strength slider (Lights dance) -> engine strength 0.6');
    await slide(r, '.ctlItem[data-id="sound.music"] .ctlExtra input[type=range]', 0.7);
    check(await until(async () => Math.abs((await es()).mix.music.vol - 0.7) < 1e-6, 3000), 'Controls volume slider (Fight music) -> engine volume 0.7');
    await sleep(800);
    check(await r.evaluate(() => document.querySelector('.ctlItem[data-id="light.beat"] .ctlStr input[type=range]').value) === '0.6', 'the strength slider still shows 0.6 after the engine echo');
    check(await storage('sw-sim-strengths-v1') === str0, 'a strength on a remote leaves the remote\'s own saved strengths alone');
    check(await storage('sw-sim-prefs-v1') === prefs0, 'a volume on a remote leaves the remote\'s own saved prefs alone');
    // a Controls switch goes to the engine, not into the remote's own storage
    const ctl0 = await storage('sw-sim-controls-v1');
    const wind = () => r.evaluate(() => document.querySelector('.ctlItem[data-id="sound.wind"] input[type=checkbox]').click());
    await wind();
    check(await until(async () => (await es()).ctl['sound.wind'] === false, 3000), 'Controls switch (Night wind off) -> engine');
    check(await storage('sw-sim-controls-v1') === ctl0, 'a Controls switch on a remote leaves the remote\'s own saved Controls alone');
    await wind();
    check(await until(async () => (await es()).ctl['sound.wind'] === true, 3000), 'Controls switch (Night wind on) -> engine');
    await slide(r, '.ctlItem[data-id="light.beat"] .ctlStr input[type=range]', 1); await slide(r, '.ctlItem[data-id="sound.music"] .ctlExtra input[type=range]', 1);
  }

  // ---- the Music section's song list (audit 1): the picked song plays on the engine; closing the section stops it
  if (section('song')) {
    await sec(r, 'music'); await sleep(300);
    const tracks = (await es()).tracks, pick = tracks.findIndex((t, i) => i > 1 && !t.candidate);
    await r.click(`#songList .songBtn[data-idx="${pick}"]`);
    const playing = await until(async () => { const s = await es(); return s.music.playing && s.music.idx === pick ? s : null; }, 6000);
    check(!!playing, `Music section song list (${tracks[pick].title}) -> engine plays it (${playing?.music?.title ?? JSON.stringify((await es()).music)})`);
    check(!!(await es()).music.jukebox, 'a song picked in the list plays as a jukebox song');
    check(!(await es()).music.isolated, 'playing a song from the list does not isolate (Music only is a switch)');
    await sleep(700);
    const deck = await r.evaluate(() => document.querySelector('#musicView .deckTitle')?.textContent);
    check(deck === `${pick + 1}. ${tracks[pick].title}`, `the deck keeps the pick after the engine echo (deck "${deck}", engine "${tracks[pick].title}")`);
    await r.click('#musicView button[aria-label="Next song"]');
    const want = tracks.findIndex((t, i) => i > pick && !t.candidate);
    check(await until(async () => { const s = await es(); return s.music.idx === want && s.music.playing; }, 4000), `Next song -> engine plays the next song (${want})`);
    await sec(r, 'music', false);
    check(await until(async () => { const s = await es(); return !s.music.playing && !s.music.jukebox; }, 4000), 'closing the Music section stops the jukebox song on the engine');
    await r.evaluate(() => window.sim.jump('IDLE'));
    await until(async () => (await es()).arena.currentState === 'IDLE', 4000);
  }

  // ---- Controls: Reset volumes (audit 3), Reset tunables as one command (audit 14)
  if (section('reset')) {
    await sec(r, 'controls'); await sleep(300);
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
    await sleep(200);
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
    await sleep(200);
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
    check(await r.evaluate(() => !document.getElementById('fxRemoteNote').hidden), 'the Effects panel says its stage choices change the engine');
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
    check(/^PC engine: sound on · brain renderer/.test(line) && /preset /.test(line) && /forced/.test(line), `engine status line: "${line}"`);
    await r.evaluate(() => { for (const id of ['fixRearm']) { const el = document.getElementById(id); el.checked = !el.checked; el.dispatchEvent(new Event('change')); } });
    await slide(r, '#padSpeaker', 0.6); await slide(r, '#padOffset', 0);
    await sleep(600);
  }

  // ---- the design sandbox's effect choices reach the engine (verifier 5.12: they changed only the remote's hidden rig)
  if (section('fx')) {
    await r.evaluate(() => { const el = document.getElementById('ledSandbox'); el.checked = true; el.dispatchEvent(new Event('change')); });
    check(await until(async () => (await es()).prefs.ledSandbox === true, 3000), 'fx: design sandbox on -> engine');
    const fx0 = (await es()).prefs;
    check(typeof fx0.ledMode === 'string' && fx0.fxOverrides && fx0.fxParams, `fx: engine_state.prefs has the sandbox look (${JSON.stringify({ m: fx0.ledMode, o: fx0.fxOverrides, p: fx0.fxParams })})`);
    const mode = await r.evaluate((cur) => [...document.getElementById('ledMode').options].map((o) => o.value).find((v) => v !== cur), fx0.ledMode);
    await pick(r, '#ledMode', mode);
    check(await until(async () => (await es()).prefs.ledMode === mode, 3000), `fx: effect preset ${mode} -> engine`);
    const stage = await r.evaluate(() => document.querySelector('#fxStages .fxStage').dataset.stage);
    const other = await r.evaluate((st) => [...document.getElementById(`fxsel_${st}`).options].map((o) => o.value).find((v) => v && v !== document.getElementById('ledMode').value), stage);
    await pick(r, `#fxsel_${stage}`, other);
    check(await until(async () => (await es()).prefs.fxOverrides[stage] === other, 3000), `fx: ${stage} stage preset ${other} -> engine`);
    const rng = await r.evaluate((st) => { const el = document.querySelector(`.fxStage[data-stage="${st}"] input[type=range]`); return { id: el.id, min: Number(el.min), max: Number(el.max), v: Number(el.value) }; }, stage);
    const key = rng.id.slice(`fx_${stage}_`.length), want = rng.v === rng.max ? rng.min : rng.max;
    await slide(r, `#${rng.id}`, want);
    check(await until(async () => (await es()).prefs.fxParams[stage]?.[key] === want, 3000), `fx: fine-tune ${stage}.${key} = ${want} -> engine`);
    check(await r.evaluate(([id, w]) => Number(document.getElementById(id).value) === w, [rng.id, want]), 'fx: the slider stays where it was put (the echo does not rebuild it)');
    await r.evaluate(() => document.getElementById('fxReset').click()); // inside the closed Effects fold
    check(await until(async () => { const p = (await es()).prefs; return !Object.keys(p.fxOverrides).length && !Object.keys(p.fxParams).length; }, 3000), 'fx: Reset effects -> the engine\'s stage presets and fine-tuning are cleared');
    await pick(r, '#ledMode', fx0.ledMode);
    await until(async () => (await es()).prefs.ledMode === fx0.ledMode, 3000);
    await r.evaluate(() => { const rm = window.sim.remote, on = rm.onMessage.bind(rm); window.__fails = []; rm.onMessage = (m) => { if (m.type === 'cmd_result' && !m.ok) window.__fails.push(m); on(m); }; rm.cmd({ cmd: 'prefs', set: { fxOverrides: { nope: 'x' } } }); });
    const bad = await until(() => r.evaluate(() => window.__fails.find((m) => m.cmd === 'prefs')), 3000);
    check(!!bad && /unknown stage/.test(bad.error) && Object.keys((await es()).prefs.fxOverrides).length === 0, `fx: an unknown stage is refused by the engine (${bad?.error})`);
    await r.evaluate(() => { const el = document.getElementById('ledSandbox'); el.checked = false; el.dispatchEvent(new Event('change')); });
    await until(async () => (await es()).prefs.ledSandbox === false, 3000);
    check(await r.evaluate(() => { const b = document.getElementById('fxReset'); return !b.offsetParent; }), 'fx: Reset effects is hidden with the design sandbox off');
    // the Fight music bar's next button steps the engine's playlist; Load music (local files) is not offered on a remote
    const i0 = (await es()).music.idx;
    await r.evaluate(() => document.getElementById('musicNext').click());
    check(await until(async () => (await es()).music.idx !== i0, 3000), `fx: the music bar's next button steps the engine (${i0} -> ${(await es()).music.idx})`);
    check(await r.evaluate(() => document.getElementById('musicFiles').closest('label').hidden), 'fx: Load music is hidden on a remote');
    await r.evaluate(() => window.sim.remote.cmd({ cmd: 'stop' }));
    await sleep(300);
  }

  // ---- previews play on the engine (audit 6)
  if (section('preview')) {
    await sec(r, 'controls'); await sleep(300);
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
    await sec(r, 'controls'); await sleep(300);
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
    await sec(r, 'shout'); await sleep(400);
    await r.evaluate(() => { window.sim.force.set('WARMING'); window.sim.jump('WARMING'); });
    await until(async () => (await es()).arena.currentState === 'WARMING', 4000);
    const el = r.locator('#padArea'); await el.scrollIntoViewIfNeeded(); const b = await el.boundingBox();
    await r.mouse.move(b.x + b.width * 0.55, b.y + b.height * 0.08); await r.mouse.down(); await sleep(1500); await r.mouse.up();
    const row = await until(() => r.evaluate(() => { const tr = document.querySelector('#padRows tr'); return tr ? [...tr.cells].map((c) => c.textContent) : null; }), 3000);
    check(!!row && /engine/.test(row.join(' ')), `the pad table gets a row from the engine's detector: ${JSON.stringify(row)}`);
    await r.evaluate(() => window.sim.force.set(null));
  }

  // ---- Force mode (header buttons): reaches the engine, shows on another remote, Stop forcing ends it
  if (section('force')) {
    const r2 = await open(PAGE, 390, 844, 'r2');
    await until(() => r2.evaluate(() => window.sim.remote?.active), 5000);
    check(await until(async () => (await es()).force === null, 3000), 'engine: no force on a fresh engine');
    await r.click('#forceRow .forceBtn[data-force="FIGHT"]');
    check(await until(async () => { const s = await es(); return s.force?.target === 'FIGHT' && s.arena.currentState === 'FIGHT'; }, 5000), 'Force FIGHT button -> engine forced and in FIGHT');
    check(await until(() => r2.evaluate(() => document.getElementById('forceBanner').hidden === false), 3000), 'the other remote shows the force banner');
    check(await until(() => r2.evaluate(() => document.querySelector('#forceRow .forceBtn[data-force="FIGHT"]').classList.contains('on')), 3000), 'the other remote marks Force FIGHT as on');
    await sleep(8000); // past the engine's 6 s lease: the page renews it
    check((await es()).force?.target === 'FIGHT', 'the remote renews the force: still FIGHT after 8 s');
    await r2.click('#forceExit');
    check(await until(async () => (await es()).force === null, 3000), 'Stop forcing on the other remote -> the engine\'s force is off');
    check(await until(() => r.evaluate(() => document.getElementById('forceBanner').hidden), 3000), 'the first remote\'s banner goes away');
    await r2.context().close();
    await r.evaluate(() => window.sim.jump('IDLE')); await until(async () => (await es()).arena.currentState === 'IDLE', 4000);
  }

  // ---- Music only, engine detector, the switches that said nothing (audit 15, 17, 19, 21, 22)
  if (section('b3')) {
    // Music only is an explicit switch, off by default; opening the Music section does not isolate
    const r2 = await open(PAGE, 390, 844, 'r2');
    await until(() => r2.evaluate(() => window.sim.remote?.active), 5000);
    const m0 = (await es()).music;
    check(m0.musicOnly === false && m0.isolated === false, `a fresh engine: Music only off (musicOnly ${m0.musicOnly}, isolated ${m0.isolated})`);
    check(m0.view === undefined, 'engine_state.music has no view any more');
    await sec(r2, 'music'); await sleep(1500);
    check(await r2.evaluate(() => document.getElementById('musicOnly').checked) === false, 'the Music only switch shows off on a remote');
    const m1 = (await es()).music;
    check(m1.isolated === false && m1.musicOnly === false, `opening the Music section does not isolate (isolated ${m1.isolated})`);
    check(await r.evaluate(() => document.getElementById('musicOnlyBanner').hidden), 'no Music only banner while it is off');
    // r2 turns it on: the engine isolates; the other remote shows the banner with an exit
    await r2.evaluate(() => document.getElementById('musicOnly').click());
    check(await until(async () => { const m = (await es()).music; return m.musicOnly && m.isolated; }, 4000), 'the Music only switch on a remote -> the engine is in Music only');
    check(await until(() => r.evaluate(() => document.getElementById('musicOnlyBanner')?.hidden === false), 3000), 'the other remote shows the Music only banner');
    check(/Music only on the PC engine/i.test(await r.evaluate(() => document.getElementById('musicOnlyText')?.textContent)), 'the banner says what is off');
    if (process.env.SHOTS) await r.screenshot({ path: `${OUT}/music-only-banner.png`, clip: { x: 0, y: 0, width: 390, height: 300 } });
    await r.evaluate(() => document.getElementById('musicOnlyExit')?.click());
    check(await until(async () => { const m = (await es()).music; return !m.musicOnly && !m.isolated; }, 3000), 'Turn off in the banner: the engine leaves Music only');
    check(await until(() => r.evaluate(() => document.getElementById('musicOnlyBanner')?.hidden), 3000), 'the banner goes away');
    check(await until(() => r2.evaluate(() => document.getElementById('musicOnly').checked === false), 3000), 'the other remote\'s switch follows (off)');
    await sec(r2, 'music', false); await sleep(300); await r2.context().close();

    // the Shout section's detector on a remote shows the engine's detector (engine_state.det)
    await sec(r, 'shout'); await sleep(300);
    const det = await until(async () => (await es()).det?.f, 4000);
    check(!!det, `the engine publishes its detector (det.f band ${det?.band_db})`);
    check(await until(async () => { const d = (await es()).det?.f; const t = await r.evaluate(() => document.getElementById('lvlVal').textContent); return d && t.includes(`floor ${d.noise_floor_db.toFixed(1)}`); }, 3000),
      `the remote's detector panel shows the engine's floor (${await r.evaluate(() => document.getElementById('lvlVal').textContent)})`);
    check(await r.evaluate(() => document.getElementById('micStatus').textContent) === 'PC engine detector', 'the detector panel says it is the PC engine\'s');
    if (process.env.SHOTS) await r.locator('#detectorPanel').screenshot({ path: `${OUT}/shout-detector-remote.png` });

    // switches that are on but do nothing say why; mode sliders show only in their mode
    await sec(r, 'controls'); await sleep(300);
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
