// The FIGHT look is a saved pick (Yarden 10.12: "the punch stage Neon dojo: let's save it"): prefs.fightLook in picks.json, read at start, written by
// "Save my picks" (and exported to the brain's led.fight_look in config.yaml), shown as unsaved when changed live, put back by "Revert to saved".
// Headless Chromium on the real engine page (?live=1&engine=1) -> a SCRATCH bridge (own port, a scratch copy of the tree with its own git repo, --no-picks-commit,
// --wled 127.0.0.1 -> a UDP sink on 127.0.0.1:21324; the real WLED, port 8091 / 19400 / 8797 and ~/.local/state/sw-bridge are never addressed). Saves go to the scratch
// copy only (assertPicksSafe first). Checked:
//   * load: the scratch picks.json says fightLook neon_dojo -> the engine starts with fightPin neon_dojo (status() and /live/engine), no unsaved change, FIGHT shows neon_dojo;
//   * dirty: storm or '' live -> one unsaved change {prefs, fightLook}; back to neon_dojo -> none;
//   * save: picks.json holds fightLook storm and every other value as before, config.yaml `fight_look: "storm"` (my pick), nothing unsaved;
//   * revert: a live change goes back to the saved storm; a fresh profile starts with storm; cleared and saved: no key, config.yaml `fight_look: ""`;
//   * the real checkout's picks.json and config.yaml keep their md5.
//   PLAYWRIGHT_CORE=<playwright-core> CHROMIUM=/usr/bin/chromium node simulator/web/test/fight_look_picks_e2e.mjs [port 18863]
// A bug this still misses: a remote page's Controls select (DOM; engine_preset.mjs clicks it) and a station that never gets the exported config.yaml (the brain's
// config DB is seeded from config.yaml once; its led.fight_look default carries neon_dojo, see brain-rs led_golden.rs).
import { createRequire } from 'module';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { createSocket } from 'node:dgram';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startScratchBridge, assertPicksSafe } from './picks_safety.mjs';
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_CORE || 'playwright-core');
const HERE = dirname(fileURLToPath(import.meta.url)), ROOT = join(HERE, '../../..');
const PORT = Number(process.argv[2] || 18863);
if ([8091, 19400, 8797, 8860].includes(PORT)) throw new Error('not a scratch port');
const md5 = (p) => createHash('md5').update(readFileSync(p)).digest('hex');
const REAL = { picks: join(ROOT, 'simulator/web/picks.json'), yaml: join(ROOT, 'brain-rs/config.yaml') };
const REAL0 = { picks: md5(REAL.picks), yaml: md5(REAL.yaml) };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let bad = 0; const check = (ok, m) => { if (!ok) bad++; console.log((ok ? 'ok   ' : 'FAIL ') + m); return ok; };
const until = async (fn, ms = 5000, step = 50) => { const t0 = Date.now(); let v; while (Date.now() - t0 < ms) { try { v = await fn(); if (v) return v; } catch { /* retry */ } await sleep(step); } return v; };
let frames = 0; const sink = createSocket('udp4'); sink.on('message', (m) => { if (m[0] === 4) frames++; });
await new Promise((res, rej) => { sink.once('error', rej); sink.bind(21324, '127.0.0.1', res); });
const br = await startScratchBridge({ port: PORT, wled: '127.0.0.1' });
await assertPicksSafe(br.url, br.root); // before anything can save: the bridge serves the scratch copy with commits off
const SP = join(br.root, 'simulator/web/picks.json'), SY = join(br.root, 'brain-rs/config.yaml');
// the scratch copy starts from the real picks with the fight look saved as neon_dojo (true for the checked-in picks.json since 10.12; set here so the test also runs on older trees)
const start = JSON.parse(readFileSync(SP, 'utf8')); start.prefs = { ...(start.prefs || {}), fightLook: 'neon_dojo' };
const sorted = (o) => (o && typeof o === 'object' && !Array.isArray(o) ? Object.fromEntries(Object.keys(o).sort().map((k) => [k, sorted(o[k])])) : o);
writeFileSync(SP, JSON.stringify(sorted(start), null, 2) + '\n');
const env = { ...process.env }; delete env.DISPLAY; delete env.WAYLAND_DISPLAY;
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM || undefined, headless: true, env, args: ['--autoplay-policy=no-user-gesture-required', '--ozone-platform=headless', '--mute-audio'] });
const errors = [];
const open = async () => {
  const ctx = await browser.newContext({ viewport: { width: 900, height: 700 } }); // a fresh profile: no localStorage
  const page = await ctx.newPage();
  page.on('console', (m) => { if (m.type() === 'error' && !/status of 409|Failed to load resource/.test(m.text())) errors.push(m.text()); });
  page.on('pageerror', (e) => errors.push(`pageerror ${e.message}`));
  await page.goto(`${br.url}simulator/web/index.html?live=1&engine=1#arena`);
  await page.waitForFunction(() => window.sim?.engine && window.sim.live?.connected && window.sim.picks, null, { timeout: 30000 });
  return { ctx, page };
};
const readJson = (p) => JSON.parse(readFileSync(p, 'utf8'));
try {
  let { ctx, page } = await open();
  const cmd = (m) => page.evaluate((m) => window.sim.engine.onMessage({ type: 'cmd', ...m }), m);
  const st = () => page.evaluate(() => window.sim.brainLeds.status());
  const picks = () => page.evaluate(() => window.sim.picks.status());
  const fl = (p) => p.dirty.filter((c) => c.key === 'fightLook');
  const eng = async () => (await fetch(`${br.url}live/engine`)).json();

  // load
  check((await st()).fightPin === 'neon_dojo', `load: the engine starts with the saved fight look (fightPin ${(await st()).fightPin})`);
  const p0 = await picks(); check(p0.dirtyN === 0, `load: nothing unsaved (${JSON.stringify(p0.dirty)})`);
  check(!!await until(async () => (await eng()).leds?.fightPin === 'neon_dojo', 5000), 'load: the bridge\'s /live/engine reports leds.fightPin neon_dojo');
  check(await page.evaluate(() => document.getElementById('fightLook')?.value) === 'neon_dojo', 'load: the Fight look select shows Neon dojo');
  await page.evaluate(() => window.sim.jump('WARMING')); await sleep(300); await page.evaluate(() => window.sim.jump('FIGHT'));
  const f = await until(async () => { const s = await st(); return s.mode === 'fight' && s.preset ? s : null; }, 3000);
  check(f?.preset === 'neon_dojo', `load: FIGHT shows neon_dojo (${f?.preset}, global pin ${f?.pin})`);
  const fr0 = frames; await sleep(600); check(frames > fr0, `the fake WLED sink receives the FIGHT frames (${frames - fr0} in 0.6 s)`);
  await page.evaluate(() => window.sim.jump('IDLE'));

  // dirty
  await cmd({ cmd: 'preset', fight: 'storm' }); await sleep(100);
  let d = fl(await picks()); check(d.length === 1 && d[0].group === 'prefs' && d[0].from === 'neon_dojo' && d[0].to === 'storm', `dirty: storm live is one unsaved change (${JSON.stringify(d)})`);
  check(!!await until(async () => (await eng()).picks?.dirty?.some((c) => c.key === 'fightLook'), 5000), 'dirty: the engine state a remote reads says so too');
  await cmd({ cmd: 'preset', fight: 'neon_dojo' }); await sleep(100);
  check(fl(await picks()).length === 0, 'dirty: back to neon_dojo, nothing unsaved');
  await cmd({ cmd: 'preset', fight: '' }); await sleep(100);
  d = fl(await picks()); check(d.length === 1 && d[0].to === '', `dirty: cleared live is unsaved too (${JSON.stringify(d)})`);

  // save
  await cmd({ cmd: 'preset', fight: 'storm' }); await sleep(100);
  const before = readJson(SP);
  const res = await page.evaluate(() => window.sim.picks.save());
  check(res?.ok === true, `save: ok (${JSON.stringify(res).slice(0, 140)})`);
  const after = readJson(SP);
  check(after.prefs?.fightLook === 'storm', `save: picks.json prefs.fightLook storm (${after.prefs?.fightLook})`);
  // every other value as before, except one the page drops because it equals the code default (cfg.beat_dance 2 in the 10.12 picks: same game, the file only holds differences)
  const others = (res?.changes || []).filter((c) => c.key !== 'fightLook');
  check(others.every((c) => c.to === null), `save: no other value changes; dropped only as equal to the code default: ${JSON.stringify(others.map((c) => `${c.group}.${c.key}`))}`);
  const kept = (o, drop) => JSON.stringify(Object.fromEntries(Object.entries(o).map(([g, v]) => [g, Object.fromEntries(Object.entries(v).filter(([k]) => k !== 'fightLook' && !drop.some((c) => c.group === g && c.key === k)))]).filter(([, v]) => Object.keys(v).length)));
  check(kept(after, others) === kept(before, others), `save: every other value in picks.json is as before (${kept(after, others)})`);
  check(/^ {2}fight_look: "storm"\s+# my pick \(default "neon_dojo"\)/m.test(readFileSync(SY, 'utf8')), 'save: config.yaml led.fight_look "storm" (my pick, default neon_dojo)');
  check((await picks()).dirtyN === 0, 'save: nothing unsaved');

  // revert
  await cmd({ cmd: 'preset', fight: 'inferno' }); await sleep(100);
  check(fl(await picks()).length === 1, 'revert: inferno live is unsaved');
  await page.evaluate(() => window.sim.picks.revert()); await sleep(200);
  check((await st()).fightPin === 'storm' && fl(await picks()).length === 0, `revert: back to the saved storm (${(await st()).fightPin})`);

  // a fresh profile loads the saved value
  await ctx.close(); await sleep(500);
  ({ ctx, page } = await open());
  check(await page.evaluate(() => window.sim.brainLeds.status().fightPin) === 'storm', 'restart (fresh profile): the engine starts with the saved storm');
  check(await page.evaluate(() => window.sim.picks.status().dirtyN) === 0, 'restart: nothing unsaved');

  // cleared and saved: no key, the station's key empty
  await page.evaluate(() => window.sim.engine.onMessage({ type: 'cmd', cmd: 'preset', fight: '' })); await sleep(100);
  await page.evaluate(() => window.sim.picks.save());
  const cleared = readJson(SP);
  check(!('fightLook' in (cleared.prefs || {})), `cleared + saved: no fightLook in picks.json (the default '') (${JSON.stringify(cleared.prefs || {})})`);
  check(/^ {2}fight_look: ""\s+# my pick \(default "neon_dojo"\)/m.test(readFileSync(SY, 'utf8')), 'cleared + saved: config.yaml led.fight_look ""');
  await ctx.close();
  check(md5(REAL.picks) === REAL0.picks && md5(REAL.yaml) === REAL0.yaml, `the real checkout's picks.json (${REAL0.picks}) and config.yaml are untouched`);
  check(errors.filter((e) => !/bad fight look/.test(e)).length === 0, `no console errors (${errors.slice(0, 2).join(' | ')})`);
} catch (e) { console.log('FAIL exception ' + (e.stack || e)); bad++; }
await browser.close(); await br.stop(); sink.close();
console.log(bad ? `${bad} PROBLEMS` : 'NO PROBLEMS');
process.exit(bad ? 1 : 0);
