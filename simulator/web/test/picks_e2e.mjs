// Headless check of "my picks" (Yarden 5.12: "I want to make sure my choices stick"):
// - a fresh engine profile starts from picks.json (code defaults -> picks -> the engine's own values), no unsaved dot;
// - a remote changes a brain tunable, a sim tunable, a switch, a strength and a volume: the panel header chip and the bar count them;
// - the Music only switch is a pick: saved, a new engine starts with it;
// - "Save my picks" (from the remote) makes the engine POST to the bridge: picks.json holds exactly those values (sorted,
//   only differences from the code defaults), brain-rs/config.yaml gets the brain key with its comments kept, the dot clears,
//   the bar lists what changed; nothing is committed on this test bridge;
// - a change after the save shows as unsaved again; "Revert to saved" puts it back (also a value saved at a non-default);
// - a new engine with a fresh profile starts from the saved values; a local page (no engine) starts from them too and
//   saves from its own button; ?picks=0 ignores the file.
// The test overwrites simulator/web/picks.json and brain-rs/config.yaml of the checkout the bridge serves and restores both at the end.
// Run (your own port; the bridge must not commit):
//   node simulator/web/test/picks_safety.mjs run simulator/web/test/picks_e2e.mjs   (scratch copy + bridge with --no-picks-commit; refuses otherwise)
//   LIVE_URL=http://127.0.0.1:8798/ PLAYWRIGHT_CORE=<playwright-core> CHROMIUM=/usr/bin/chromium node simulator/web/test/picks_e2e.mjs
// Exits 1 on any problem.
import { createRequire } from 'module';
import { mkdtempSync, rmSync, readFileSync, writeFileSync, existsSync } from 'fs';
import { spawn } from 'child_process';
import { tmpdir } from 'os';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { assertPicksSafe } from './picks_safety.mjs';
const require = createRequire(import.meta.url);
const PW = process.env.PLAYWRIGHT_CORE || 'playwright-core';
const { chromium } = require(PW);

const BASE = (process.env.LIVE_URL || 'http://127.0.0.1:8798/').replace(/\/?$/, '/');
const PAGE = `${BASE}simulator/web/index.html?live=1`;
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const PICKS = join(ROOT, 'simulator/web/picks.json'), YAML = join(ROOT, 'brain-rs/config.yaml');
await assertPicksSafe(BASE, ROOT);  // before anything can save: exits 1 if the bridge would commit or serves the live checkout
const env = { ...process.env }; delete env.DISPLAY; delete env.WAYLAND_DISPLAY;
const problems = [], results = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const check = (ok, msg) => { if (!ok) problems.push(msg); results.push(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); return ok; };
const engineState = async () => { const r = await fetch(`${BASE}live/engine`); return r.ok ? r.json() : null; };
const until = async (fn, ms = 10000, step = 100) => { const t0 = Date.now(); let v; while (Date.now() - t0 < ms) { try { v = await fn(); if (v) return v; } catch { /* retry */ } await sleep(step); } return v; };
const readPicks = () => (existsSync(PICKS) ? JSON.parse(readFileSync(PICKS, 'utf8')) : null);

const backup = { picks: existsSync(PICKS) ? readFileSync(PICKS) : null, yaml: readFileSync(YAML) };
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM || undefined, headless: true, env, args: ['--ozone-platform=headless', '--autoplay-policy=no-user-gesture-required', '--mute-audio'] });
const open = async (url, tag) => {
  const page = await (await browser.newContext({ viewport: { width: 1280, height: 860 } })).newPage();
  page.on('console', (m) => { if (m.type() === 'error' && !/status of 409|status of 404/.test(m.text())) problems.push(`[${tag}] console.error: ${m.text()}`); });
  page.on('pageerror', (e) => problems.push(`[${tag}] pageerror: ${e.message}`));
  await page.goto(url);
  await page.waitForFunction(() => window.sim?.live?.connected && window.sim.live.status, null, { timeout: 10000 });
  return page;
};
const engines = [];
const startEngine = async () => {
  const profile = mkdtempSync(join(tmpdir(), 'sw-picks-test-'));
  const proc = spawn(process.execPath, [join(ROOT, 'simulator/live/engine.mjs'), '--url', BASE.replace(/\/$/, ''), '--mute', '--profile', profile], { env: { ...env, PLAYWRIGHT_CORE: PW, SW_ENGINE_PICKS: '1' }, stdio: ['ignore', 'pipe', 'pipe'] });
  const log = []; proc.stdout.on('data', (d) => log.push(String(d))); proc.stderr.on('data', (d) => log.push(String(d)));
  const e = { proc, profile, log };
  engines.push(e);
  await until(async () => (await engineState())?.picks, 25000);
  return e;
};
const stopEngine = async (e) => { e.proc.kill('SIGTERM'); await new Promise((r) => { e.proc.once('exit', r); setTimeout(r, 5000); }); await sleep(500); };
const bar = (p) => p.evaluate(() => ({ line: document.querySelector('#controlsRoot .picksLine')?.textContent, dot: document.getElementById('ehPicks')?.dataset.dirty === 'true', chip: document.getElementById('ehPicks')?.textContent, list: [...document.querySelectorAll('#controlsRoot .picksList li')].map((x) => x.textContent), revertOff: document.querySelector('#controlsRoot .picksRevert')?.disabled }));

try {
  // ---- known starting picks
  writeFileSync(PICKS, JSON.stringify({ cfg: { beat_dance: 5 }, ctl: { 'light.idle': false }, prefs: { fightOpen: 'blast' } }, null, 2) + '\n');
  let eng = await startEngine();
  let st = await engineState();
  check(st.cfg.beat_dance === 5, `fresh engine profile starts from picks.json: beat_dance ${st.cfg.beat_dance} (code default 2)`);
  check(st.ctl['light.idle'] === false, 'fresh engine: the saved switch light.idle is off');
  check(st.picks.dirtyN === 0 && st.picks.n === 3, `fresh engine: nothing unsaved (dirty ${st.picks.dirtyN}, ${st.picks.n} picked values)`);

  // ---- a remote: change things, see the dot, save
  const r = await open(PAGE, 'remote');
  await r.evaluate(() => { document.getElementById('sec-controls').open = true; });
  check(await until(() => r.evaluate(() => window.sim.remote?.active)), 'the page is a remote of the engine');
  let b = await until(async () => { const x = await bar(r); return x.line ? x : null; });
  check(b && !b.dot && /All saved/.test(b.line) && b.revertOff, `remote bar: all saved, no dot, Revert disabled (${b?.line})`);
  check(b && b.chip === 'picks saved', `the panel header says the picks are saved (${b?.chip})`);
  await r.evaluate(() => {
    const c = (o) => window.sim.remote.cmd(o);
    c({ cmd: 'tunable', key: 'shout_bar_size', value: 1500 }); c({ cmd: 'tunable', key: 'beat_flash_mix', value: 0.8 });
    c({ cmd: 'controls', state: { 'sound.heart': false } }); c({ cmd: 'strength', id: 'light.beat', value: 0.7 }); c({ cmd: 'volume', id: 'wind', value: 0.9 });
  });
  b = await until(async () => { const x = await bar(r); return x.dot && /5 unsaved/.test(x.line) ? x : null; });
  check(!!b, `five changes show as unsaved in the bar and the panel header (${(await bar(r)).line})`);
  check(b && b.list.some((l) => l.includes('shout_bar_size')) && b.list.some((l) => l.includes('light.beat')), 'the change list names them');
  await r.click('#controlsRoot .picksSave');
  b = await until(async () => { const x = await bar(r); return !x.dot && /All saved/.test(x.line) ? x : null; }, 12000);
  check(!!b, `after Save the dot clears: ${(await bar(r)).line}`);
  const saved = readPicks();
  const want = { cfg: { beat_dance: 5, beat_flash_mix: 0.8, shout_bar_size: 1500 }, ctl: { 'light.idle': false, 'sound.heart': false }, str: { 'light.beat': 0.7 }, vol: { wind: 0.9 } };
  const flat = (o) => JSON.stringify(o, Object.keys(o).sort());
  check(saved && saved.cfg?.beat_dance === 5 && saved.cfg.beat_flash_mix === 0.8 && saved.cfg.shout_bar_size === 1500, `picks.json holds the tunables: ${JSON.stringify(saved?.cfg)}`);
  check(saved?.ctl?.['sound.heart'] === false && saved.ctl['light.idle'] === false && saved.str?.['light.beat'] === 0.7 && saved.vol?.wind === 0.9, 'picks.json holds the switches, strength and volume');
  check(saved && !('fightOpen' in (saved.prefs || {})), 'only differences from the code defaults are kept (fightOpen blast is the default, dropped)');
  check(b && b.list.some((l) => l.startsWith('saved:') && l.includes('shout_bar_size')), 'the bar lists what changed against the previous picks');
  const y = readFileSync(YAML, 'utf8');
  check(/^  shout_bar_size: 1500\.0\s+# my pick \(default 1000\)/m.test(y), 'config.yaml: the brain key is written with a marker');
  check(/shout_drain_grace_sec: 0\.7 +# quiet seconds/.test(y) && y.includes('# Scoring (docs/GAME.md)'), 'config.yaml: other values and comments untouched');
  check(!/beat_flash_mix/.test(y), 'config.yaml: sim-only keys are not exported');

  // ---- the Music only switch is a pick (Yarden 5.12: an explicit switch that persists through the picks)
  await r.evaluate(() => window.sim.remote.cmd({ cmd: 'musiconly', on: true }));
  b = await until(async () => { const x = await bar(r); return x.dot && /1 unsaved/.test(x.line) ? x : null; });
  check(!!b && (await engineState()).music.musicOnly === true, `Music only on shows as 1 unsaved pick (${(await bar(r)).line})`);
  await r.click('#controlsRoot .picksSave');
  check(!!(await until(async () => readPicks()?.prefs?.musicOnly === true, 12000)), `Save keeps Music only in picks.json (${JSON.stringify(readPicks()?.prefs)})`);

  // ---- unsaved again, then revert
  await r.evaluate(() => { window.sim.remote.cmd({ cmd: 'tunable', key: 'beat_dance', value: 3 }); window.sim.remote.cmd({ cmd: 'tunable', key: 'shout_bar_size', value: 1000 }); });
  b = await until(async () => { const x = await bar(r); return x.dot && /2 unsaved/.test(x.line) ? x : null; });
  check(!!b, `a change of a saved value shows as unsaved (${(await bar(r)).line})`);
  await r.click('#controlsRoot .picksRevert');
  b = await until(async () => { const x = await bar(r); return !x.dot ? x : null; });
  st = await engineState();
  check(!!b && st.cfg.beat_dance === 5 && st.cfg.shout_bar_size === 1500, `Revert puts the engine back: beat_dance ${st.cfg.beat_dance}, shout_bar_size ${st.cfg.shout_bar_size}`);
  // reverting a key that is a default in the picks (shout_bar_size 1000 saved? no: back to default when removed from the picks)
  await r.evaluate(() => window.sim.remote.cmd({ cmd: 'strength', id: 'light.shout', value: 0.4 }));
  await until(async () => (await bar(r)).dot);
  await r.click('#controlsRoot .picksRevert');
  check(!!(await until(async () => (await engineState()).str['light.shout'] === 1)), 'Revert puts a never-saved change back to its default');
  await r.context().close();

  // ---- a new engine, fresh profile: starts from the saved values
  await stopEngine(eng);
  eng = await startEngine();
  st = await engineState();
  check(st.cfg.shout_bar_size === 1500 && st.cfg.beat_dance === 5 && st.cfg.beat_flash_mix === 0.8, `new engine profile: tunables from the picks (${st.cfg.shout_bar_size}, ${st.cfg.beat_dance}, ${st.cfg.beat_flash_mix})`);
  check(st.ctl['sound.heart'] === false && st.ctl['light.idle'] === false && st.str['light.beat'] === 0.7 && st.mix.wind.vol === 0.9, 'new engine profile: switches, strength and volume from the picks');
  check(st.picks.dirtyN === 0, 'new engine profile: nothing unsaved');
  check(st.music.musicOnly === true, 'new engine profile: Music only from the picks');
  await stopEngine(eng);

  // ---- local page (no engine): starts from the picks, saves from its own button, ?picks=0 ignores the file
  const l = await open(PAGE, 'local');
  await l.evaluate(() => { document.getElementById('sec-controls').open = true; });
  check(await l.evaluate(() => window.sim.cfg.shout_bar_size === 1500 && !window.sim.remote?.active), 'local page starts from the picks');
  b = await until(async () => { const x = await bar(l); return x.line ? x : null; });
  check(b && !b.dot && /All saved/.test(b.line), `local bar: all saved (${b?.line})`);
  const tunSet = await l.evaluate(() => { const el = document.getElementById('t_shout_points_per_sec'); if (!el) return false; el.value = '150'; el.dispatchEvent(new Event('input', { bubbles: true })); return true; });
  check(tunSet, 'found the shout_points_per_sec field');
  // the header chip follows each frame, the bar every 400 ms: wait for both
  b = await until(async () => { const x = await bar(l); return x.dot && /unsaved/.test(x.line) ? x : null; });
  check(!!b && /1 unsaved/.test(b.line), `local: a change shows the dot (${(await bar(l)).line})`);
  await l.click('#controlsRoot .picksSave');
  check(!!(await until(async () => readPicks()?.cfg?.shout_points_per_sec === 150)), 'local save writes picks.json');
  await l.context().close();
  const p0 = await open(`${PAGE}&picks=0`, 'picks0');
  check(await p0.evaluate(() => window.sim.cfg.shout_bar_size === 1000), '?picks=0 starts from the code defaults');
  await p0.context().close();
} catch (e) {
  problems.push(`test crashed: ${e?.stack || e}`);
} finally {
  for (const e of engines) { try { e.proc.kill('SIGTERM'); } catch { /* gone */ } rmSync(e.profile, { recursive: true, force: true }); }
  if (backup.picks) writeFileSync(PICKS, backup.picks); else rmSync(PICKS, { force: true });
  writeFileSync(YAML, backup.yaml);
  await browser.close();
}
console.log(results.join('\n'));
if (problems.length) { console.log(`\n${problems.length} problem(s):\n- ${problems.join('\n- ')}`); process.exit(1); }
console.log('\npicks e2e: all good');
