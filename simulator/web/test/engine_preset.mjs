// Headless check of the LED effect preset path from a remote to the PC engine (Yarden 5.12: "Retro arcade" picked on
// the phone did not switch the strip until a later random cut):
// - a remote pins retro_arcade during WARMING: the engine's renderer shows it at once (engine_state.leds, published
//   right after the command), and the remote's pickers and "Strip now" line show the engine's pin;
// - the pin holds across WARMING -> FIGHT and a full FIGHT bar (no random cut);
// - "Next preset" while pinned moves the pin to the next preset in the list; 'random' re-enables the rotation; a full
//   FIGHT bar then fires the bar-full accents (switch light.barfull) and does not cut the preset;
// - the Controls "Preset idle, fight start and victory" switch (leds.moments, off by default) reaches the engine: IDLE then shows the
//   pinned preset's idle look, FIGHT starts with its opening; off, IDLE is the idle glow again;
// - the FIGHT look pin ({cmd:'preset', fight:'neon_dojo'}) shows in FIGHT only (SHOUT keeps the global pin), clearing ('') never cuts a running fight;
// - the engine keeps the pin in its profile across a restart, and the FIGHT look as it was left (a pick since 10.12: here cleared, so it stays cleared).
// Run (fake WLED on 127.0.0.3, your own port, the engine is started by this test):
//   WLED_HOST= uv run simulator/live/bridge.py --no-ble --port 8767 --host 127.0.0.1 --wled 127.0.0.3
//   LIVE_URL=http://127.0.0.1:8767/ PLAYWRIGHT_CORE=<playwright-core> CHROMIUM=/usr/bin/chromium node simulator/web/test/engine_preset.mjs
// Env: SHOTS (screenshot dir). Exits 1 on any problem.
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
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const env = { ...process.env }; delete env.DISPLAY; delete env.WAYLAND_DISPLAY;
const problems = [], results = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const check = (ok, msg) => { if (!ok) problems.push(msg); results.push(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); return ok; };
const status = async () => (await fetch(`${BASE}live/status`)).json();
const engineState = async () => { const r = await fetch(`${BASE}live/engine`); return r.ok ? r.json() : null; };
const until = async (fn, ms = 8000, step = 50) => { const t0 = Date.now(); let v; while (Date.now() - t0 < ms) { try { v = await fn(); if (v) return v; } catch { /* retry */ } await sleep(step); } return v; };

const browser = await chromium.launch({ executablePath: process.env.CHROMIUM || undefined, headless: true, env, args: ['--ozone-platform=headless', '--autoplay-policy=no-user-gesture-required', '--mute-audio'] });
const open = async (url, w, h, tag) => {
  const page = await (await browser.newContext({ viewport: { width: w, height: h } })).newPage();
  page.on('console', (m) => { if (m.type() === 'error' && !/status of 409/.test(m.text())) problems.push(`[${tag}] console.error: ${m.text()}`); });
  page.on('pageerror', (e) => problems.push(`[${tag}] pageerror: ${e.message}`));
  await page.goto(url);
  await page.waitForFunction(() => window.sim?.live?.connected && window.sim.live.status, null, { timeout: 10000 });
  return page;
};
let engine = null, profile = null;
const startEngine = async () => {
  engine = spawn(process.execPath, [join(ROOT, 'simulator/live/engine.mjs'), '--url', BASE.replace(/\/$/, ''), '--mute', '--profile', profile],
    { env: { ...env, PLAYWRIGHT_CORE: PW, SW_ENGINE_PICKS: '0' }, stdio: ['ignore', 'pipe', 'pipe'] });
  const elog = []; engine.stdout.on('data', (d) => elog.push(String(d))); engine.stderr.on('data', (d) => elog.push(String(d)));
  const up = await until(async () => { const s = await engineState(); return s?.leds && s?.arena ? s : null; }, 20000);
  if (!up) throw new Error(`engine did not start:\n${elog.join('')}`);
  return up;
};
const stopEngine = async () => { if (!engine) return; engine.kill('SIGTERM'); await new Promise((r) => engine.once('exit', r)); engine = null; };
const leds = async () => (await engineState())?.leds;
const arena = async () => (await engineState())?.arena;

try {
  check(!(await status()).engine.connected, 'no engine connected at the start (stop any engine on this bridge first)');
  profile = mkdtempSync(join(tmpdir(), 'sw-engine-preset-'));
  const es0 = await startEngine();
  check(es0.leds.pin === 'random' && es0.leds.moments === false, `engine default: pin ${es0.leds.pin}, moments ${es0.leds.moments}`);

  const r = await open(PAGE, 390, 844, 'phone');
  check(await until(() => r.evaluate(() => window.sim.remote?.active), 5000), 'phone page is a remote');
  const cmd = (c) => r.evaluate((c) => window.sim.remote.cmd(c), c);
  // Force the state (js/force.js: a 6 s lease, renewed here every 2 s like the page does); null releases it
  let kept = null; const renew = setInterval(() => { if (kept) cmd({ cmd: 'force', state: kept, token: 'engine_preset' }).catch(() => {}); }, 2000);
  const keep = async (s) => { kept = s; await cmd({ cmd: 'force', state: s, token: 'engine_preset' }); if (!s) clearInterval(renew); };
  await keep('WARMING'); await cmd({ cmd: 'jump', state: 'WARMING' });
  check(!!await until(async () => (await arena()).currentState === 'WARMING' && (await leds()).preset, 5000), 'engine in WARMING with a preset showing');
  const before = (await leds()).preset;

  // ---- pin retro_arcade from the Controls picker on the phone
  await r.evaluate(() => { document.getElementById('sec-controls').open = true; });
  const target = before === 'retro_arcade' ? 'storm' : 'retro_arcade'; // a real change, whatever the random pick was
  const t0 = Date.now();
  await r.selectOption('#presetPinCtl', target);
  const got = await until(async () => { const l = await leds(); return l.pin === target && l.preset === target ? l : null; }, 3000, 20);
  const ms = Date.now() - t0;
  check(!!got && ms < 1000, `phone pins ${target} in WARMING: engine shows ${got?.preset} (${got?.mode}) after ${ms} ms (was ${before})`);
  const nowText = await until(() => r.evaluate((t) => { const s = document.getElementById('presetNowCtl').textContent; return s.includes('pinned') && !s.includes('Switching') ? s : null; }, target), 3000);
  check(/Strip now: .*\(pinned\)/.test(nowText || ''), `phone "Strip now" line: ${nowText}`);
  check(await r.evaluate(() => [document.getElementById('presetPinCtl').value, document.getElementById('brainPreset').value]).then((v) => v.every((x) => x === v[0])), 'both pickers on the phone show the engine pin');
  await r.screenshot({ path: `${OUT}/preset-phone-pinned.png` });

  // ---- the pin holds across WARMING -> FIGHT and a full FIGHT bar
  await keep('FIGHT'); await cmd({ cmd: 'jump', state: 'FIGHT' });
  const inFight = await until(async () => { const a = await arena(), l = await leds(); return a.currentState === 'FIGHT' && l.mode === 'fight' ? l : null; }, 5000);
  check(inFight?.preset === target, `WARMING -> FIGHT keeps the pin: ${inFight?.preset}`);
  const fills0 = (await arena()).fightBarFills ?? 0;
  const fill = async (n0) => {
    for (let i = 0; i < 120; i++) {
      await cmd({ cmd: 'punch', power: 90 }); await sleep(60);
      if (((await arena()).fightBarFills ?? 0) > n0) return true;
    }
    return false;
  };
  check(await fill(fills0), `punches fill the FIGHT bar (fills ${fills0} -> ${(await arena()).fightBarFills})`);
  await sleep(400);
  check((await leds()).preset === target, `full FIGHT bar keeps the pinned ${target}: ${(await leds()).preset}`);

  // ---- Next while pinned: the pin moves to the next preset in the list
  const names = await r.evaluate(() => [...document.getElementById('presetPinCtl').options].map((o) => o.value).filter((v) => v !== 'random' && v !== 'classic'));
  const want = names[(names.indexOf(target) + 1) % names.length];
  await r.click('#presetNextCtl');
  const nx = await until(async () => { const l = await leds(); return l.pin === want && l.preset === want ? l : null; }, 3000);
  check(!!nx, `Next while pinned: pin ${target} -> ${nx?.pin} (want ${want})`);

  // ---- random re-enables the rotation
  await r.selectOption('#presetPinCtl', 'random');
  check(!!await until(async () => (await leds()).pin === 'random', 3000), 'phone picks random: engine pin random');
  // the fight stage no longer cuts the preset on a full bar (docs/GAME.md): with the bar-full switch (light.barfull) on, it
  // fires the effects in the bar-full role. Add 'pulse' to that role so this fill is told apart from the one above.
  const cur = (await leds()).preset, fills1 = (await arena()).fightBarFills ?? 0;
  check((await engineState()).ctl['light.barfull'] === true, 'the bar-full switch (light.barfull) is on');
  await cmd({ cmd: 'fxrole', id: 'pulse', role: 'barfull' });
  check(!!await until(async () => (await engineState()).fx.roles.pulse === 'barfull', 3000), 'pulse added to the bar-full role');
  check(await fill(fills1), 'punches fill the FIGHT bar again');
  const bf = await until(async () => { const l = await leds(); return Array.isArray(l.barfull) && l.barfull.includes('pulse') ? l : null; }, 2000);
  check(!!bf && bf.barfull.includes('explosion'), `random: a full FIGHT bar fires the bar-full accents ${JSON.stringify(bf?.barfull)}`);
  check((await leds()).preset === cur, `random: a full FIGHT bar does not cut the preset (${cur} -> ${(await leds()).preset})`);
  await cmd({ cmd: 'fxrole', id: 'pulse', role: 'off' });

  // ---- preset moments (Controls switch, off by default) on the engine
  await r.selectOption('#presetPinCtl', 'inferno');
  await until(async () => (await leds()).pin === 'inferno', 3000);
  await r.evaluate(() => document.querySelector('.ctlItem[data-id="leds.moments"] input[type=checkbox]').click());
  check(!!await until(async () => (await engineState()).ctl['leds.moments'] === true && (await leds()).moments === true, 3000), 'Controls "Preset idle, fight start and victory" switch on -> engine moments on');
  await keep('IDLE'); await cmd({ cmd: 'jump', state: 'IDLE' });
  const idle = await until(async () => { const l = await leds(); return l.state === 'IDLE' && l.moment === 'idle' ? l : null; }, 4000);
  check(idle?.preset === 'inferno', `IDLE with moments: ${idle?.preset} idle look`);
  await sleep(600);
  await sleep(500);
  await r.screenshot({ path: `${OUT}/preset-phone-idle-inferno.png` });
  // the pin cuts the idle look at once
  await cmd({ cmd: 'preset', pin: 'neon_dojo' });
  const idle2 = await until(async () => { const l = await leds(); return l.moment === 'idle' && l.preset === 'neon_dojo' ? l : null; }, 2000, 20);
  check(!!idle2, `pin in IDLE rebuilds the idle look: ${idle2?.preset}`);
  await keep('FIGHT'); await cmd({ cmd: 'jump', state: 'FIGHT' });
  const opened = await until(async () => { const l = await leds(); return l.moment === 'open' ? l : null; }, 3000, 20);
  check(opened?.preset === 'neon_dojo', `FIGHT starts with the preset's opening: ${opened?.preset} ${opened?.moment}`);
  check(!!await until(async () => { const l = await leds(); return l.moment === null && l.preset === 'neon_dojo' && l.mode === 'fight'; }, 4000), 'the opening ends in the pinned FIGHT look');
  await r.evaluate(() => { document.getElementById('sec-controls').open = true; });
  await r.evaluate(() => document.querySelector('.ctlItem[data-id="leds.moments"] input[type=checkbox]').click());
  await keep('IDLE'); await cmd({ cmd: 'jump', state: 'IDLE' });
  const plain = await until(async () => { const l = await leds(); return l.state === 'IDLE' && l.moments === false ? l : null; }, 4000);
  check(plain && plain.moment === null && plain.preset === null, `moments off: IDLE is the idle glow (moment ${plain?.moment}, preset ${plain?.preset})`);
  check(!!await until(async () => /idle glow\. Neon dojo shows in SHOUT \/ FIGHT/.test(await r.evaluate(() => document.getElementById('presetNowCtl').textContent)), 3000), 'phone says the pin applies in SHOUT / FIGHT while idle');
  // ---- the FIGHT look pin ({cmd:'preset', fight}): the punch stage only (kept in prefs.fightLook and the picks since 10.12: fight_look_picks_e2e.mjs)
  await cmd({ cmd: 'preset', pin: 'storm' }); await cmd({ cmd: 'preset', fight: 'neon_dojo' });
  check(!!await until(async () => { const l = await leds(); return l.pin === 'storm' && l.fightPin === 'neon_dojo'; }, 3000), 'fight look command: pin storm kept, fightPin neon_dojo reported');
  await keep('WARMING'); await cmd({ cmd: 'jump', state: 'WARMING' }); // the SHOUT stage is the arena's WARMING state
  const sh = await until(async () => { const l = await leds(); return l.mode === 'shout' && l.preset ? l : null; }, 4000);
  check(sh?.preset === 'storm', `SHOUT (WARMING) ignores the fight look: ${sh?.preset}`);
  await keep('FIGHT'); await cmd({ cmd: 'jump', state: 'FIGHT' });
  const fg = await until(async () => { const l = await leds(); return l.state === 'FIGHT' && l.mode === 'fight' ? l : null; }, 4000);
  check(fg?.preset === 'neon_dojo' && fg.pin === 'storm', `FIGHT shows the fight look ${fg?.preset} while the global pin stays ${fg?.pin}`);
  await cmd({ cmd: 'preset', fight: '' });
  check(!!await until(async () => (await leds()).fightPin === null, 3000), 'fight look cleared: fightPin null');
  check((await leds()).preset === 'neon_dojo', 'clearing it mid-fight does not cut the running fight');
  await keep('WARMING'); await cmd({ cmd: 'jump', state: 'WARMING' }); await keep('FIGHT'); await cmd({ cmd: 'jump', state: 'FIGHT' });
  const fg2 = await until(async () => { const l = await leds(); return l.state === 'FIGHT' && l.mode === 'fight' ? l : null; }, 4000);
  check(fg2?.preset === 'storm', `the next FIGHT after the clear is the global pin again: ${fg2?.preset}`);
  await cmd({ cmd: 'preset', pin: 'neon_dojo' });
  await keep('IDLE'); await cmd({ cmd: 'jump', state: 'IDLE' });
  await keep(null);

  // ---- the engine keeps the pin across a restart (its profile)
  await r.context().close();
  await stopEngine();
  const es1 = await startEngine();
  check(es1.leds.pin === 'neon_dojo', `engine restart keeps the pin: ${es1.leds.pin}`);
  check(es1.leds.fightPin === null, 'the fight look cleared before the restart stays cleared (the profile\'s prefs.fightLook \'\')');
  const s = await status();
  check(s.engine.cmd_errors === 0, `bridge relayed ${s.engine.cmds} commands, ${s.engine.cmd_errors} errors`);
} catch (e) {
  problems.push(`exception: ${e.stack || e}`);
} finally {
  await stopEngine();
  if (profile) rmSync(profile, { recursive: true, force: true });
  await browser.close();
}
console.log(results.join('\n'));
if (problems.length) { console.log('\nPROBLEMS:\n' + problems.join('\n')); process.exit(1); }
console.log('\nall engine preset checks passed');
