// End-to-end check of the FIGHT-only look pin (9469b86) on the real engine page: headless Chromium (?live=1&engine=1, the page IS the engine) -> a SCRATCH bridge (own port, a scratch copy of the tree with its own git repo,
// --no-picks-commit, --wled 127.0.0.1 -> a UDP sink on 127.0.0.1:21324; the real WLED, port 8091 and 19400 are never addressed). Commands go through the engine's own handler (window.sim.engine.onMessage, the
// function the bridge's websocket calls), the arena states through window.sim.jump, the state of the strip through BrainLeds.status() and the bytes the sink receives.
// Checked: the pin shows in status() and in the bridge's /live/engine (leds.fightPin); WARMING (SHOUT) and IDLE keep the global pin; FIGHT shows neon_dojo; COOLDOWN does not; a second round is neon again; set / cleared
// in the middle of a fight changes nothing until the next entry (the preset is polled every 50 ms through the fight, never anything else); an unknown name changes nothing and is logged by the engine as an error;
// 'fight' with a pin in one message. Since 10.12 the fight look is a pick (prefs.fightLook; fight_look_picks_e2e.mjs saves it for real): the engine starts with the saved
// neon_dojo, "Save my picks" posts it (the POST is intercepted and answered by the test, the scratch copy's picks.json is also compared), the engine profile keeps it, a change
// shows as unsaved and setting the saved value again does not; the picks.json of the real checkout keeps its md5.
//   PLAYWRIGHT_CORE=<playwright-core> CHROMIUM=/usr/bin/chromium node simulator/web/test/verify_9dec_pin_e2e.mjs [port 18862]
// A bug this still misses: a remote's Controls select (DOM; engine_preset.mjs clicks it) and the real arena's own state changes (the test forces the states with jump()).
import { createRequire } from 'module';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createSocket } from 'node:dgram';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startScratchBridge, assertPicksSafe } from './picks_safety.mjs';
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_CORE || 'playwright-core');
const HERE = dirname(fileURLToPath(import.meta.url)), ROOT = join(HERE, '../../..');
const PORT = Number(process.argv[2] || 18862);
if ([8091, 19400, 8797, 8860].includes(PORT)) throw new Error('not a scratch port');
const md5 = (p) => createHash('md5').update(readFileSync(p)).digest('hex');
const PICKS0 = md5(join(ROOT, 'simulator/web/picks.json'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let bad = 0; const check = (ok, m) => { if (!ok) bad++; console.log((ok ? 'ok   ' : 'FAIL ') + m); };
let frames = 0; const sink = createSocket('udp4'); sink.on('message', (m) => { if (m[0] === 4) frames++; });
await new Promise((res, rej) => { sink.once('error', rej); sink.bind(21324, '127.0.0.1', res); });
const br = await startScratchBridge({ port: PORT, wled: '127.0.0.1' });
await assertPicksSafe(br.url, br.root); // the save below is intercepted; should it ever reach the bridge, it is a scratch copy with commits off
const env = { ...process.env }; delete env.DISPLAY; delete env.WAYLAND_DISPLAY;
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM || undefined, headless: true, env, args: ['--autoplay-policy=no-user-gesture-required', '--ozone-platform=headless', '--mute-audio'] });
let code = 1;
try {
  const page = await (await browser.newContext({ viewport: { width: 900, height: 700 } })).newPage();
  const logs = []; page.on('console', (m) => logs.push(`${m.type()}: ${m.text()}`)); page.on('pageerror', (e) => { bad++; console.log('FAIL pageerror ' + e.message); });
  const posted = []; await page.route('**/live/picks', async (route) => { const req = route.request(); if (req.method() === 'POST') { posted.push(req.postData()); await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, n: 0, changes: [], committed: false, note: 'intercepted by verify_9dec_pin_e2e' }) }); } else await route.continue(); });
  await page.goto(`${br.url}simulator/web/index.html?live=1&engine=1#arena`);
  await page.waitForFunction(() => window.sim?.engine && window.sim.live?.connected, null, { timeout: 30000 });
  const cmd = (m) => page.evaluate((m) => window.sim.engine.onMessage({ type: 'cmd', ...m }), m);
  const st = () => page.evaluate(() => { const s = window.sim.brainLeds.status(); return { preset: s.preset, pin: s.pin, fightPin: s.fightPin, mode: s.mode, state: s.state }; });
  const jump = async (s) => { await page.evaluate((s) => window.sim.jump(s), s); await sleep(450); };
  const eng = async () => (await (await fetch(`${br.url}live/engine`)).json());
  await cmd({ cmd: 'preset', pin: 'storm' }); await sleep(200);
  check((await st()).fightPin === 'neon_dojo', `default: the saved pick, fightPin neon_dojo (${JSON.stringify(await st())})`);
  check(!!(await page.evaluate(() => window.sim.picks)), 'the page has the picks object (the save path exists)');
  const dirty0 = await page.evaluate(() => window.sim.picks.status().dirtyN);
  await cmd({ cmd: 'preset', fight: '' }); await sleep(200);
  check((await st()).fightPin === null && await page.evaluate(() => window.sim.picks.status().dirtyN) === dirty0 + 1, 'cleared: fightPin null, one more unsaved change');
  await jump('IDLE'); await cmd({ cmd: 'preset', fight: 'neon_dojo' }); await sleep(300);
  let s0 = await st(); check(s0.fightPin === 'neon_dojo' && s0.pin === 'storm', `set in IDLE: fightPin neon_dojo, global pin ${s0.pin}`);
  let e0 = await eng(); check(e0.leds?.fightPin === 'neon_dojo' && e0.leds?.pin === 'storm', `the bridge's /live/engine says leds.fightPin ${e0.leds?.fightPin}, pin ${e0.leds?.pin}`);
  check(await page.evaluate(() => window.sim.picks.status().dirtyN) === dirty0, `set to the saved neon_dojo again: nothing unsaved because of it (dirtyN ${dirty0})`);
    for (const round of [1, 2]) {
    await jump('WARMING'); const w = await st(); check(w.mode === 'shout' && w.preset === 'storm', `round ${round}: WARMING (SHOUT) shows the global pin: ${w.preset}`);
    await jump('FIGHT'); const f = await st(); check(f.mode === 'fight' && f.preset === 'neon_dojo' && f.pin === 'storm', `round ${round}: FIGHT shows neon_dojo ambient, the global pin stays ${f.pin}`);
    // punches in the fight: the preset must not change
    const seen = new Set(); for (let i = 0; i < 12; i++) { await page.evaluate(() => window.sim.punch(70)); await sleep(80); seen.add((await st()).preset); }
    check(seen.size === 1 && seen.has('neon_dojo'), `round ${round}: punches do not change the fight preset (${[...seen]})`);
    if (round === 1) {
      // set mid-fight to something else would be a cut: set the SAME pin again and clear it, polling every 50 ms
      const poll = page.evaluate(() => new Promise((res) => { const seen = new Set(); const t0 = performance.now(); const id = setInterval(() => { seen.add(window.sim.brainLeds.status().preset); if (performance.now() - t0 > 1500) { clearInterval(id); res([...seen]); } }, 50); }));
      await sleep(300); await cmd({ cmd: 'preset', fight: '' }); await sleep(300); await cmd({ cmd: 'preset', fight: 'storm' }); await sleep(300); await cmd({ cmd: 'preset', fight: 'neon_dojo' });
      const seenP = await poll; check(seenP.length === 1 && seenP[0] === 'neon_dojo', `cleared and set to storm and back in the middle of the fight: the running fight stays neon_dojo (every 50 ms: ${seenP})`);
    }
    await jump('COOLDOWN'); const c = await st(); check(c.preset !== 'neon_dojo' || c.mode == null, `round ${round}: COOLDOWN does not show the fight look (status preset ${c.preset}, mode ${c.mode})`);
    await jump('IDLE'); const i = await st(); check(i.preset == null || i.preset === 'storm', `round ${round}: IDLE keeps the global pin / idle glow (preset ${i.preset})`);
  }
  // clear: the next FIGHT is the global pin
  await cmd({ cmd: 'preset', fight: null }); await jump('WARMING'); await jump('FIGHT');
  let f2 = await st(); check(f2.fightPin === null && f2.preset === 'storm', `fight look cleared (null): the next FIGHT is the global pin again (${f2.preset})`);
  await jump('IDLE');
  // both in one message
  await cmd({ cmd: 'preset', pin: 'inferno', fight: 'neon_dojo' }); await sleep(200);
  const both = await st(); check(both.pin === 'inferno' && both.fightPin === 'neon_dojo', `pin + fight in one message: ${JSON.stringify(both)}`);
  // unknown name
  const nLog = logs.length; await cmd({ cmd: 'preset', fight: 'nope_dojo' }); await sleep(300);
  const bad_ = await st(); check(bad_.fightPin === 'neon_dojo', `unknown name: fightPin unchanged (${bad_.fightPin})`);
  const said = logs.slice(nLog).filter((l) => /bad fight look|nope_dojo/.test(l)); check(said.length >= 1, `unknown name is logged by the engine: ${said[0]?.slice(0, 160)}`);
  await cmd({ cmd: 'preset', fight: 'classic' }); await sleep(100); check((await st()).fightPin === 'classic', "'classic' is accepted (the look of an empty preset list)"); await cmd({ cmd: 'preset', fight: 'neon_dojo' });
  // in the picks (10.12)
  const before = posted.length;
  const res = await page.evaluate(() => window.sim.picks.save());
  check(posted.length === before + 1 && JSON.parse(posted.at(-1)).picks?.prefs?.fightLook === 'neon_dojo' && !/fightPin/.test(posted.at(-1)), `"Save my picks" payload (${posted.at(-1)?.length} bytes) holds prefs.fightLook neon_dojo (intercepted; result ${JSON.stringify(res).slice(0, 80)})`);
  const body = JSON.parse(posted.at(-1)); check(body.picks?.prefs ? body.picks.prefs.brainPreset === undefined || body.picks.prefs.brainPreset === 'inferno' : true, `picks.prefs.brainPreset is the GLOBAL pin (${body.picks?.prefs?.brainPreset})`);
  const ls = await page.evaluate(() => JSON.stringify(Object.fromEntries(Object.entries(localStorage))));
  check(/\\"fightLook\\":\\"neon_dojo\\"/.test(ls), `localStorage (prefs, the engine profile) holds fightLook neon_dojo (${ls.length} bytes)`);
  check(!/fightPin/.test(ls), 'localStorage has no fightPin key');
  // a picks REVERT puts the saved fight look back (the scratch picks.json: neon_dojo)
  await cmd({ cmd: 'preset', fight: 'storm' }); await sleep(100);
  await page.evaluate(() => window.sim.picks.revert()); await sleep(200); check((await st()).fightPin === 'neon_dojo', 'a picks revert puts the saved fight look back (storm -> neon_dojo)');
  // frames reached the fake WLED
  const f0 = frames; await sleep(1000); check(frames > f0, `the fake WLED sink keeps receiving frames (${frames - f0} in 1 s)`);
  check(md5(join(ROOT, 'simulator/web/picks.json')) === PICKS0 && PICKS0 === '98d33f71bc7d4f2725e53921b9d07b7e', `picks.json of the real checkout unchanged (${PICKS0})`);
  check(md5(join(br.root, 'simulator/web/picks.json')) === PICKS0, "the scratch copy's picks.json was not rewritten either (the save was intercepted)");
  const errs = logs.filter((l) => /^error/.test(l) && !/bad fight look/.test(l) && !/status of 409|Failed to load resource/.test(l)); check(errs.length === 0, `no other console errors (${errs.slice(0, 2).join(' | ')})`);
  code = bad ? 1 : 0;
} catch (e) { console.log('FAIL exception ' + (e.stack || e)); bad++; }
await browser.close(); await br.stop(); sink.close();
console.log(bad ? `${bad} PROBLEMS` : 'NO PROBLEMS');
process.exit(bad ? 1 : 0);
