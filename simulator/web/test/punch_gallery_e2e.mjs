// Headless check of the punch effects gallery (Yarden 5.12), from a phone remote to the PC engine to the fake WLED:
//  (a) every effect's test button (the remote's {cmd: 'fxtest'}, three of them clicked as real buttons on a 390 px phone) puts
//      frames on the wire to WLED that differ from the empty arena's red breath, and the strip goes back to the breath after;
//  (b) every base look keeps the flash at the hit (the whole strip lit within 110 ms on the WLED wire), then the rise;
//  (c) the roles change the fight: a strong punch plays the effect in the strong role (rotating through several), nothing
//      when the role is empty; a full FIGHT bar plays the bar-full ones; the fill base lights more of the strip than the comet;
//  (d) the roles persist through "Save my picks" (picks.json prefs keys) and "Revert to saved", with the unsaved dot;
//      a local page (no engine) then starts from the saved roles.
// Run (fake WLED on 127.0.0.3: this test listens on its UDP port 21324; your own bridge port, no commits):
//   node simulator/web/test/picks_safety.mjs run simulator/web/test/punch_gallery_e2e.mjs   (scratch copy + bridge with --no-picks-commit; refuses otherwise)
//   LIVE_URL=http://127.0.0.1:<port>/ PLAYWRIGHT_CORE=<playwright-core> CHROMIUM=/usr/bin/chromium node simulator/web/test/punch_gallery_e2e.mjs
// Env: SHOTS (screenshot dir). A 404 is a problem except for music files (a worktree has no audio). The test overwrites simulator/web/picks.json and brain-rs/config.yaml of the checkout the bridge
// serves and restores both. Exits 1 on any problem.
// A bug this still misses: an effect that is on the wire but looks wrong (the checks are on byte values, not on a camera).
import { createRequire } from 'module';
import { mkdirSync, mkdtempSync, rmSync, readFileSync, writeFileSync, existsSync } from 'fs';
import { spawn } from 'child_process';
import dgram from 'dgram';
import { tmpdir } from 'os';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { assertPicksSafe } from './picks_safety.mjs';
const require = createRequire(import.meta.url);
const PW = process.env.PLAYWRIGHT_CORE || 'playwright-core';
const { chromium } = require(PW);

const BASE = (process.env.LIVE_URL || 'http://127.0.0.1:8941/').replace(/\/?$/, '/');
const PAGE = `${BASE}simulator/web/index.html?live=1`;
const OUT = process.env.SHOTS || 'sim-shots'; mkdirSync(OUT, { recursive: true });
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const PICKS = join(ROOT, 'simulator/web/picks.json'), YAML = join(ROOT, 'brain-rs/config.yaml');
await assertPicksSafe(BASE, ROOT);  // before anything can save: exits 1 if the bridge would commit or serves the live checkout
const env = { ...process.env }; delete env.DISPLAY; delete env.WAYLAND_DISPLAY;
const problems = [], results = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const check = (ok, msg) => { if (!ok) problems.push(msg); results.push(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); return ok; };
const engineState = async () => { const r = await fetch(`${BASE}live/engine`); return r.ok ? r.json() : null; };
const until = async (fn, ms = 8000, step = 50) => { const t0 = Date.now(); let v; while (Date.now() - t0 < ms) { try { v = await fn(); if (v) return v; } catch { /* retry */ } await sleep(step); } return v; };

// ---- the fake WLED: DNRGB packets [4, timeout, start hi, start lo, rgb...] put together into frames
const N = 180;
const wire = []; // { t (ms, Date.now), px: Uint8Array(N*3) } per completed frame (a packet that starts at LED 0 starts a frame)
let cur = new Uint8Array(N * 3), curT = 0;
const udp = dgram.createSocket('udp4');
udp.on('message', (m) => {
  if (m[0] !== 4 || m.length < 4) return;
  const start = (m[2] << 8) | m[3];
  if (start === 0 && curT) { wire.push({ t: curT, px: cur }); cur = new Uint8Array(N * 3); }
  if (start === 0) curT = Date.now();
  for (let i = 4; i < m.length && (start * 3 + i - 4) < N * 3; i++) cur[start * 3 + i - 4] = m[i];
  if (wire.length > 6000) wire.splice(0, 3000);
});
await new Promise((res, rej) => { udp.once('error', rej); udp.bind(21324, '127.0.0.3', res); });
/** How far a frame is from the red breath: any green / blue, or red that is not even along the strip. */
// how far a frame is from the standby breath (Yarden's lab one since 6.12: uniform, hue 138 = green with a third as much blue, no red): red anywhere, blue above half the green, or a spread of the red
const effectness = (px) => { let bx = 0, rmax = 0, rmin = 255; for (let i = 0; i < N; i++) { bx = Math.max(bx, px[i * 3 + 2] - 0.5 * px[i * 3 + 1]); rmax = Math.max(rmax, px[i * 3]); rmin = Math.min(rmin, px[i * 3]); } return Math.max(bx, rmax - rmin); };
const lowLevel = (px) => { let s = 0; const n = Math.round(N * 0.3); for (let i = 0; i < n; i++) s += Math.max(px[i * 3], px[i * 3 + 1], px[i * 3 + 2]) / 255; return s / n; };
const litCount = (px, thr = 40) => { let c = 0; for (let i = 0; i < N; i++) if (Math.max(px[i * 3], px[i * 3 + 1], px[i * 3 + 2]) > thr) c++; return c; };
const topLit = (px, thr = 50) => { let hi = -1; for (let i = 0; i < N; i++) if (Math.max(px[i * 3], px[i * 3 + 1], px[i * 3 + 2]) > thr) hi = i; return hi; };
const whole = (px) => { let lo = 255, hi = 0; for (let i = 0; i < N; i++) { const m = Math.max(px[i * 3], px[i * 3 + 1], px[i * 3 + 2]); lo = Math.min(lo, m); hi = Math.max(hi, m); } return hi > 40 && lo >= 0.75 * hi; }; // the punch flash (and a strong punch's echoes): one colour on every LED, the wire dithers it a little
const framesSince = (t0, t1 = Infinity) => wire.filter((f) => f.t >= t0 && f.t <= t1);

const backup = { picks: existsSync(PICKS) ? readFileSync(PICKS) : null, yaml: readFileSync(YAML) };
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM || undefined, headless: true, env, args: ['--ozone-platform=headless', '--autoplay-policy=no-user-gesture-required', '--mute-audio'] });
const open = async (url, w, h, tag) => {
  const page = await (await browser.newContext({ viewport: { width: w, height: h } })).newPage();
  page.on('console', (m) => { if (m.type() === 'error' && !/status of (409|404)/.test(m.text())) problems.push(`[${tag}] console.error: ${m.text()}`); });
  page.on('pageerror', (e) => problems.push(`[${tag}] pageerror: ${e.message}`));
  page.on('response', (res) => { if (res.status() === 404 && !/\/music\/[^/]+\.(mp3|ogg|m4a)$/.test(res.url())) problems.push(`[${tag}] 404 ${res.url()}`); });
  await page.goto(url);
  await page.waitForFunction(() => window.sim?.live?.connected && window.sim.live.status, null, { timeout: 15000 });
  return page;
};
let engine = null, profile = null;
const elog = [];
const startEngine = async () => {
  engine = spawn(process.execPath, [join(ROOT, 'simulator/live/engine.mjs'), '--url', BASE.replace(/\/$/, ''), '--mute', '--profile', profile],
    { env: { ...env, PLAYWRIGHT_CORE: PW, SW_ENGINE_PICKS: '0' }, stdio: ['ignore', 'pipe', 'pipe'] });
  engine.stdout.on('data', (d) => elog.push(String(d))); engine.stderr.on('data', (d) => elog.push(String(d)));
  const up = await until(async () => { const s = await engineState(); return s?.leds && s?.arena && s?.fx ? s : null; }, 25000);
  if (!up) throw new Error(`engine did not start:\n${elog.join('')}`);
  return up;
};
const stopEngine = async () => { if (!engine) return; engine.kill('SIGTERM'); await new Promise((r) => engine.once('exit', r)); engine = null; };

try {
  check(!(await (await fetch(`${BASE}live/status`)).json()).engine.connected, 'no engine on the bridge at the start');
  profile = mkdtempSync(join(tmpdir(), 'sw-punch-gallery-'));
  const es0 = await startEngine();
  const effects = await (async () => { // the catalogue as the engine page has it
    const ids = es0.fx; return ids;
  })();
  check(effects.base === 'base' && effects.roles.strong === 'strong' && effects.roles.explosion === 'barfull' && Object.keys(effects.roles).length === 2,
    `default roles = today's fight: base comet, strong accent = strong, bar-full = explosion (${JSON.stringify(effects)})`);

  const r = await open(PAGE, 390, 844, 'phone');
  check(await until(() => r.evaluate(() => window.sim.remote?.active), 5000), 'phone page is a remote');
  const cmd = (c) => r.evaluate((c) => window.sim.remote.cmd(c), c);
  // the gallery plays the old punch's base looks and accents; under Punch v2 (the default since 8.12) the punch layer draws none of them: the engine is put on the old punch
  await cmd({ cmd: 'tunables', values: { punch_fx_v2: 0 } });
  const catalogue = await r.evaluate(async () => (await import('./js/brainleds.js')).PUNCH_FX.map((f) => ({ id: f.id, kind: f.kind, name: f.name, desc: f.desc })));
  check(catalogue.length === 48 && catalogue.every((f) => f.desc), `the gallery lists ${catalogue.length} effects (4 base looks, 44 accents), each with a description`);

  // ---- the gallery on the phone: rows, 44 px targets, screenshot
  await r.evaluate(() => window.sim.section('controls'));
  await r.evaluate(() => { const d = document.getElementById('fxGallery'); d.open = true; d.scrollIntoView(); });
  await sleep(500);
  const ui = await r.evaluate(() => {
    const rows = [...document.querySelectorAll('#fxGallery .fxGalRow')];
    const small = [...document.querySelectorAll('#fxGallery .fxGalTest, #fxGallery .fxGalRole')].filter((b) => { const q = b.getBoundingClientRect(); return q.height < 44 || q.width < 44; }).length;
    return { rows: rows.length, small, scroll: document.documentElement.scrollWidth, w: innerWidth, tests: document.querySelectorAll('#fxGallery .fxGalTest').length };
  });
  check(ui.rows === 48 && ui.tests === 144, `phone: ${ui.rows} rows with ${ui.tests} test buttons`);
  check(ui.small === 0, `phone: every test button and role picker is at least 44 px (${ui.small} smaller)`);
  check(ui.scroll <= ui.w, `phone: no horizontal scroll (${ui.scroll} > ${ui.w})`);
  await r.evaluate(() => document.querySelector('#fxGallery .fxGalGroup').scrollIntoView());
  await r.screenshot({ path: join(OUT, 'gallery-390-top.png') });
  await r.evaluate(() => document.querySelector('#fxGallery .fxGalRow[data-fx="sig:thunder"]').scrollIntoView());
  await r.screenshot({ path: join(OUT, 'gallery-390-signatures.png') });

  // ---- (a) every test on the wire, the arena empty (IDLE: the standby breath)
  check((await engineState()).arena.currentState === 'IDLE', 'engine in IDLE (nobody there)');
  await sleep(800);
  const idle = framesSince(Date.now() - 700);
  const breath = Math.max(...idle.map((f) => effectness(f.px)));
  check(idle.length > 10 && breath < 25, `fake WLED gets the idle breath (${idle.length} frames in 0.7 s, effect level ${breath})`);
  const bad = [], peaks = [];
  for (const [i, f] of catalogue.entries()) {
    const t0 = Date.now();
    if (i < 3) await r.click(`#fxGallery .fxGalRow[data-fx="${f.id}"] .fxGalTest[data-power="55"]`); // real taps for some
    else await cmd({ cmd: 'fxtest', id: f.id, power: 55 });
    await sleep(f.id === 'explosion' || f.id.startsWith('sig:') ? 1500 : 1100);
    const fr = framesSince(t0);
    const peak = Math.max(0, ...fr.map((x) => effectness(x.px)));
    if (peak < breath + 15) bad.push(`${f.id} ${peak}`);
    peaks.push(`${f.id} ${peak}`);
    await sleep(f.id === 'explosion' || f.id.startsWith('sig:') ? 900 : 900);
  }
  check(!bad.length, `all ${catalogue.length} test buttons put the effect on the WLED wire (empty arena, breath level ${breath}; peaks ${peaks.join(', ')})${bad.length ? `; too faint: ${bad.join(', ')}` : ''}`);
  await sleep(600);
  const back = framesSince(Date.now() - 500);
  check(back.length > 5 && Math.max(...back.map((f) => effectness(f.px))) < 25, 'after the tests the strip is the idle breath again');
  // weak / medium / strong: the base rises higher for a harder punch
  const heights = {};
  for (const [k, p] of Object.entries({ weak: 25, strong: 90 })) {
    const t0 = Date.now(); await cmd({ cmd: 'fxtest', id: 'base', power: p }); await sleep(900);
    heights[k] = Math.max(...framesSince(t0).filter((f) => !whole(f.px)).map((f) => topLit(f.px)));
    await sleep(1100);
  }
  check(heights.strong > heights.weak + 30, `a strong test rises higher than a weak one (top LED ${heights.weak} vs ${heights.strong})`);

  // ---- into FIGHT (held), timing segment and ambient do not matter: punches through the engine
  const force = () => cmd({ cmd: 'force', state: 'FIGHT', token: 'punch_gallery' }); // Force FIGHT (6 s lease, renewed)
  const keep = setInterval(force, 1500);
  await force();
  check(!!await until(async () => (await engineState()).arena.currentState === 'FIGHT', 6000), 'engine in FIGHT');
  await cmd({ cmd: 'controls', state: { 'light.timing': false } });
  await sleep(2600); // past the fight-start explosion
  const punch = async (p) => { const t = Date.now(); await cmd({ cmd: 'punch', power: p }); return t; };

  // ---- (b) every base look: flash at the hit, then the rise
  for (const b of catalogue.filter((f) => f.kind === 'base')) {
    await r.selectOption(`#fxGallery .fxGalRow[data-fx="${b.id}"] .fxGalRole`, 'base');
    check(!!await until(async () => (await engineState()).fx.base === b.id, 3000), `phone picks ${b.id} as the base: the engine has it`);
    await sleep(1300); // the pick may play a preview punch: let it end
    const prev = framesSince(Date.now() - 200).at(-1);
    const t = await punch(25); await sleep(900);
    const fr = framesSince(t);
    const flash = fr.filter((f) => f.t <= t + 160).map((f) => lowLevel(f.px)); // + the bridge hop
    const tops = fr.filter((f) => f.t > t + 120).map((f) => topLit(f.px));
    check(Math.max(0, ...flash) >= 0.25 && fr.filter((f) => f.t <= t + 160 && whole(f.px)).length >= 2, `${b.id}: flash on the wire at the hit (the whole strip for >= 2 frames, lower-part ${flash.map((x) => x.toFixed(2)).join(',')}; before ${lowLevel(prev.px).toFixed(2)})`);
    check(Math.max(...tops) > 25, `${b.id}: then the rise (top LED up to ${Math.max(...tops)})`);
    await sleep(500);
  }
  // fill lights more of the strip than the comet at a hard punch
  const spread = async (id) => {
    await r.selectOption(`#fxGallery .fxGalRow[data-fx="${id}"] .fxGalRole`, 'base');
    await until(async () => (await engineState()).fx.base === id, 3000); await sleep(400);
    const t = await punch(70); await sleep(900);
    // from 350 ms: the flash and the echoes (whole strip, one colour) are over
    return Math.max(...framesSince(t + 350).filter((f) => !whole(f.px)).map((f) => litCount(f.px)));
  };
  const comet = await spread('base'), fill = await spread('base_fill');
  check(fill > comet + 15, `the filling-column base lights more LEDs than the comet (${fill} vs ${comet})`);
  await r.selectOption('#fxGallery .fxGalRow[data-fx="base"] .fxGalRole', 'base');

  // ---- (c) roles change the fight
  const leds = async () => (await engineState()).leds;
  let t = await punch(90); await sleep(400);
  check((await leds()).accent === 'strong', `default: a strong punch plays the strong accent (${(await leds()).accent})`);
  await sleep(800);
  t = await punch(30); await sleep(400);
  check((await leds()).accent === null, 'a weak punch plays no accent');
  // two strong accents: they rotate
  await r.selectOption('#fxGallery .fxGalRow[data-fx="strong"] .fxGalRole', 'off');
  await r.selectOption('#fxGallery .fxGalRow[data-fx="sig:thunder"] .fxGalRole', 'strong');
  await r.selectOption('#fxGallery .fxGalRow[data-fx="storm:lightning"] .fxGalRole', 'strong');
  check(!!await until(async () => { const f = (await engineState()).fx.roles; return f['sig:thunder'] === 'strong' && f['storm:lightning'] === 'strong' && !f.strong; }, 3000), 'phone sets the strong accents: the engine has them');
  const seen = [];
  for (let i = 0; i < 4; i++) { await punch(92); await sleep(450); seen.push((await leds()).accent); await sleep(900); }
  check(seen.every((a) => ['sig:thunder', 'storm:lightning'].includes(a)) && new Set(seen).size === 2 && seen[0] !== seen[1], `strong punches rotate through the strong accents (${seen.join(', ')})`);
  // the thunder accent shows on the wire after a strong punch, beyond what the base alone does
  // the strip's total light over the 1 s after the punch (not the count of lit LEDs: since 6.12 the base of a strong punch lights all 180 LEDs for that second, so a count cannot show what an accent adds)
  const tops = async () => { const t0 = await punch(92); await sleep(1200); return framesSince(t0 + 250, t0 + 1200).map((f) => f.px.reduce((a, b) => a + b, 0)).reduce((a, b) => a + b, 0); };
  const withAccent = (await tops()) + (await tops());
  for (const id of ['sig:thunder', 'storm:lightning']) await r.selectOption(`#fxGallery .fxGalRow[data-fx="${id}"] .fxGalRole`, 'off');
  check(!!await until(async () => Object.keys((await engineState()).fx.roles).every((k) => (k === 'explosion')), 3000), 'strong role emptied on the engine');
  await sleep(300);
  await punch(92); await sleep(450);
  check((await leds()).accent === null, 'with nothing in the strong role a strong punch has no accent');
  await sleep(900);
  const without = (await tops()) + (await tops());
  check(withAccent > without * 1.15, `the accents light the strip after the base (total light ${withAccent} with, ${without} without)`);
  // bar full: explosion off, eruption + gold rush on
  await r.selectOption('#fxGallery .fxGalRow[data-fx="explosion"] .fxGalRole', 'off');
  await r.selectOption('#fxGallery .fxGalRow[data-fx="inferno:eruption"] .fxGalRole', 'barfull');
  await r.selectOption('#fxGallery .fxGalRow[data-fx="sig:gold_rush"] .fxGalRole', 'barfull');
  await until(async () => (await engineState()).fx.roles['inferno:eruption'] === 'barfull', 3000);
  const fullBefore = await leds();
  let filled = null;
  for (let i = 0; i < 25 && !filled; i++) { await punch(100); await sleep(250); const l = await leds(); if (l.barfull && JSON.stringify(l.barfull) !== JSON.stringify(fullBefore.barfull)) filled = l.barfull; }
  if (!filled) { const l = await leds(); filled = l.barfull; }
  check(Array.isArray(filled) && filled.length === 2 && filled.includes('inferno:eruption') && filled.includes('sig:gold_rush'), `a full FIGHT bar plays the bar-full accents (${JSON.stringify(filled)})`);
  clearInterval(keep); await cmd({ cmd: 'force', state: null, token: 'punch_gallery' });

  // ---- (d) Save / Revert through the picks layer
  const pst = async () => (await engineState()).picks;
  check(!!await until(async () => { const p = await pst(); return p?.dirty?.some((c) => c.key === 'fxrole:explosion'); }, 3000), 'the role changes are unsaved picks (fxrole:explosion in the change list)');
  check(await r.evaluate(() => document.getElementById('ehPicks').dataset.dirty === 'true'), 'the panel header shows unsaved picks');
  await cmd({ cmd: 'picks_save' });
  const saved = await until(async () => { const p = await pst(); return p?.saved?.ok && !p.dirtyN ? p : null; }, 8000);
  check(!!saved, `Save my picks: saved, nothing unsaved (${JSON.stringify((await pst())?.saved)})`);
  const file = existsSync(PICKS) ? JSON.parse(readFileSync(PICKS, 'utf8')) : {};
  check(file.prefs?.['fxrole:explosion'] === 'off' && file.prefs?.['fxrole:inferno:eruption'] === 'barfull' && file.prefs?.['fxrole:sig:gold_rush'] === 'barfull' && file.prefs?.['fxrole:strong'] === 'off' && !('fxrole:pulse' in file.prefs) && !('fxBase' in file.prefs),
    `picks.json holds only the changed roles (${JSON.stringify(file.prefs)})`);
  await r.selectOption('#fxGallery .fxGalRow[data-fx="pulse"] .fxGalRole', 'strong');
  await r.selectOption('#fxGallery .fxGalRow[data-fx="base_white"] .fxGalRole', 'base');
  check(!!await until(async () => (await pst())?.dirtyN === 2, 3000), `a change after the save is unsaved again (${(await pst())?.dirtyN})`);
  await cmd({ cmd: 'picks_revert' });
  const rev = await until(async () => { const s = await engineState(); return s.fx.base === 'base' && !s.fx.roles.pulse && s.fx.roles['inferno:eruption'] === 'barfull' && !s.picks.dirtyN ? s : null; }, 3000);
  check(!!rev, `Revert to saved: the roles are the saved ones again (${JSON.stringify((await engineState()).fx)})`);
  check(!!await until(() => r.evaluate(() => document.querySelector('#fxGallery .fxGalRow[data-fx="pulse"] .fxGalRole').value === 'off' && document.querySelector('#fxGallery .fxGalRow[data-fx="base"] .fxGalRole').value === 'base'), 4000),
    'the phone gallery shows the reverted roles');
  await r.close();
  await stopEngine();
  // a local page (no engine on the bridge) starts from the saved picks
  const local = await open(PAGE, 1280, 860, 'local');
  const lr = await local.evaluate(() => ({ remote: !!window.sim.remote?.active, st: window.sim.brainLeds.fx.status() }));
  check(!lr.remote && lr.st.roles['inferno:eruption'] === 'barfull' && lr.st.roles['sig:gold_rush'] === 'barfull' && !lr.st.roles.explosion && !lr.st.roles.strong,
    `a local page starts from the saved roles (${JSON.stringify(lr.st)})`);
  await local.close();
} catch (e) {
  problems.push(`test aborted: ${e.stack || e}`);
} finally {
  await stopEngine().catch(() => {});
  await browser.close();
  udp.close();
  if (backup.picks) writeFileSync(PICKS, backup.picks); else if (existsSync(PICKS)) rmSync(PICKS);
  writeFileSync(YAML, backup.yaml);
  if (profile) rmSync(profile, { recursive: true, force: true });
}
for (const l of results) console.log(l);
if (problems.length) { console.log(`\n${problems.length} PROBLEMS`); for (const p of problems) if (!results.some((r) => r.endsWith(p))) console.log(`FAIL ${p}`); if (elog.length) console.log(`engine log tail:\n${elog.join('').slice(-1500)}`); process.exit(1); }
console.log('\nNO PROBLEMS');
