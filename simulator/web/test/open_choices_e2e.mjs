// The open choices for 7.12 on the simulator page (docs/LEDS.md "Open choices for 7.12"), headless: the controls render (screenshots),
// a click applies live to the running FIGHT (no reload): "Punch rise: shape" ring puts a white ring on the strip where the column was,
// "Punch flash: guard" on dims the punch flash, and the SHOUT top-segment cost quick picks set 3 / 7.5. Nothing is saved (no picks POST).
//   node simulator/web/test/picks_safety.mjs run simulator/web/test/open_choices_e2e.mjs        (scratch bridge, commits off)
//   LIVE_URL=http://127.0.0.1:PORT/ SHOT_DIR=/some/dir PLAYWRIGHT_CORE=... CHROMIUM=/usr/bin/chromium node simulator/web/test/open_choices_e2e.mjs
// Measures what the bridge would mirror (live.js stripFrame of the page's rig). A bug this still misses: how the ring and a capped
// flash look on the real strip (Yarden on 7.12), and the brain's own config path (config.rs test the_picked_punch_fx_line_reaches_the_punch_look).
import { createRequire } from 'module';
import { mkdirSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { assertPicksSafe } from './picks_safety.mjs';
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_CORE || 'playwright-core');
const BASE = (process.env.LIVE_URL || process.env.SIM_URL || 'http://127.0.0.1:18860/').replace(/\/?$/, '/');
if (/:(8091|19400)\//.test(BASE)) { console.error(`refusing ${BASE}: the live rig's port`); process.exit(2); }
const URL = `${BASE}simulator/web/index.html?picks=0#arena`;
// it never saves (a picks POST fails the test), but a stray click must not reach the live checkout: scratch bridge, commits off
await assertPicksSafe(BASE, join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..'));
const SHOTS = process.env.SHOT_DIR || ''; if (SHOTS) mkdirSync(SHOTS, { recursive: true });
const env = { ...process.env }; delete env.DISPLAY; delete env.WAYLAND_DISPLAY;
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM || undefined, headless: true, env, args: ['--autoplay-policy=no-user-gesture-required', '--ozone-platform=headless'] });
const problems = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const check = (ok, msg) => { if (!ok) problems.push(msg); console.log(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); };
let code = 1;
try {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 1400 } });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
  page.on('request', (r) => { if (r.method() === 'POST' && r.url().includes('/live/picks')) problems.push(`a picks save was sent: ${r.url()}`); });
  await page.goto(URL);
  await page.waitForFunction(() => window.sim && window.sim.state === 'IDLE', null, { timeout: 20000 });
  await page.evaluate(() => { window.sim.cfg.punch_fx_v2 = 0; window.sim.brainLeds.updateFightLook(); }); // this test is of the old punch; Punch v2 is the default since 8.12

  const shot = async (sel, name) => {
    const box = await page.evaluate((sel) => {
      const els = [...document.querySelectorAll(sel)]; if (!els.length) return null;
      els[els.length - 1].scrollIntoView({ block: 'end' }); // below the panel's sticky header
      const rs = els.map((e) => e.getBoundingClientRect()); const x = Math.min(...rs.map((r) => r.left)), y = Math.min(...rs.map((r) => r.top));
      return { x, y, width: Math.max(...rs.map((r) => r.right)) - x, height: Math.max(...rs.map((r) => r.bottom)) - y };
    }, sel);
    if (!box || box.width < 10 || box.height < 10) { check(false, `${name}: visible (${JSON.stringify(box)})`); return; }
    check(true, `${name}: visible ${Math.round(box.width)}x${Math.round(box.height)} px`);
    if (SHOTS) { await sleep(150); await page.screenshot({ path: `${SHOTS}/${name}.png`, clip: box }); console.log(`     screenshot ${SHOTS}/${name}.png`); }
  };
  // ---- SHOUT top segment cost: its row (in the Controls item of the SHOUT bar, or Game tuning) with both values one click away
  const topSel = await page.evaluate(() => {
    const row = document.querySelector('.tun[data-tkey="energy_top_cost"]'); if (!row) return null;
    for (let p = row.parentElement; p; p = p.parentElement) { if (p.tagName === 'DETAILS') p.open = true; if (p.hidden) p.hidden = false; }
    row.id ||= 'e2eTopCost'; return `#${row.id}`;
  });
  check(!!topSel, 'energy_top_cost has a row on the page');
  if (topSel) {
    await shot(topSel, 'energy_top_cost_control');
    for (const v of [3, 7.5]) {
      await page.click(`${topSel} .quickBtn[data-v="${v}"]`);
      const st = await page.evaluate((sel) => ({ cfg: window.sim.cfg.energy_top_cost, pressed: [...document.querySelectorAll(`${sel} .quickBtn[aria-pressed="true"]`)].map((b) => b.dataset.v), num: document.querySelector(`${sel} input[type=number]`).value }), topSel);
      check(st.cfg === v && st.pressed.join() === String(v) && Number(st.num) === v, `energy_top_cost quick ${v}: cfg ${st.cfg}, number field ${st.num}, pressed ${st.pressed}`);
    }
  }

  // ---- the controls render: Controls > Game tuning > LED look, found the way Yarden would (the Controls search "punch_fx"),
  // the four punch_fx rows with their quick picks
  await page.fill('#ctlSearch', 'punch_fx');
  const keys = ['punch_fx_rise_shape', 'punch_fx_flash_guard', 'punch_fx_flash_guard_amp', 'punch_fx_flash_guard_per_sec'];
  const rows = await page.evaluate((keys) => keys.map((k) => {
    const row = document.querySelector(`#tunables .tun[data-tkey="${k}"]`); if (!row) return null;
    row.closest('details').open = true;
    return { k, quick: [...row.querySelectorAll('.quickBtn')].map((b) => b.textContent), code: row.querySelector('code.key')?.textContent };
  }), keys);
  check(rows.every(Boolean), `the four led.punch_fx rows are in Game tuning > LED look (${rows.filter(Boolean).length}/4)`);
  check(rows[0]?.quick.join('/') === 'column/ring/both' && rows[1]?.quick.join('/') === 'off/on', `quick picks: shape ${rows[0]?.quick.join('/')}, guard ${rows[1]?.quick.join('/')}`);
  await shot(keys.map((k) => `#tunables .tun[data-tkey="${k}"]`).join(', '), 'punch_fx_controls');

  // ---- live: a FIGHT runs, the switches flip under it
  await page.evaluate(() => window.sim.jump('FIGHT')); await sleep(3500); // past the fight-start explosion
  check(await page.evaluate(() => window.sim.state) === 'FIGHT', 'FIGHT is running');
  const sample = (power, ms) => page.evaluate(async ({ power, ms }) => {
    const { stripFrame } = await import('./js/live.js');
    window.sim.punch(power);
    const frames = []; const end = performance.now() + ms;
    while (performance.now() < end) { frames.push(Array.from(stripFrame(window.sim.rig, 180, false, new Uint8Array(540)))); await new Promise((r) => requestAnimationFrame(r)); }
    return frames;
  }, { power, ms });
  // white LEDs that are not a whole-strip flash: channels within 12 % of each other, lit, on under half the strip (the column shape
  // shows at most a stray frame of the dance or the flash's edge; the ring shows white for most of the rise)
  const ringFrames = (frames) => frames.filter((f) => {
    let w = 0, lit = 0;
    for (let i = 0; i < 180; i++) { const c = [f[i * 3], f[i * 3 + 1], f[i * 3 + 2]], hi = Math.max(...c), lo = Math.min(...c); if (hi > 40) lit++; if (lo > 60 && hi - lo <= 0.12 * hi) w++; }
    return w >= 2 && w < 60;
  }).length;
  const flip = async (key, v) => { await page.click(`#tunables .tun[data-tkey="${key}"] .quickBtn[data-v="${v}"]`); return page.evaluate((key) => window.sim.cfg[key], key); };

  const col = ringFrames(await sample(80, 900)); await sleep(1500);
  check(await flip('punch_fx_rise_shape', 1) === 1, 'shape: "ring" clicked, cfg 1');
  if (SHOTS) await shot('#tunables .tun[data-tkey="punch_fx_rise_shape"]', 'punch_fx_rise_shape_ring_on');
  const rng = ringFrames(await sample(80, 900)); await sleep(1500);
  check(rng >= 5 && rng >= 5 * col, `rise shape applies live: white ring frames after a power-80 punch: column ${col}, ring ${rng}`);
  await flip('punch_fx_rise_shape', 0);
  const back = ringFrames(await sample(80, 900)); await sleep(1500);
  // the column shape still shows a few whitish frames (festive echoes' tails, the flash's edge: 1 in the first sample, up to 7 here); a ring that did not switch off shows ~30 (ring 31 above)
  check(back <= Math.max(3, Math.floor(rng / 2)), `back to column: ${back} ring frames (column ${col}, ring ${rng}; a ring still on would give about ${rng})`);

  // flash guard: the brightest value of the flash frames (the takeover: one colour on every LED), off vs on (cap 0.6); the rise
  // after it is not the flash and is not capped
  const peak = (frames) => Math.max(0, ...frames.filter((f) => f.every((v, i) => v === f[i % 3]) && f[0] + f[1] + f[2] > 0).map((f) => Math.max(...f)));
  const off = peak(await sample(60, 400)); await sleep(1500);
  check(await flip('punch_fx_flash_guard', 1) === 1, 'guard: "on" clicked, cfg 1');
  const on = peak(await sample(60, 400)); await sleep(1500);
  await flip('punch_fx_flash_guard', 0);
  const off2 = peak(await sample(60, 400));
  check(off > 100 && on > 0 && on <= Math.round(0.6 * off) + 1 && Math.abs(off2 - off) <= 2, `flash guard applies live: flash peak off ${off}, on ${on}, off again ${off2}`);
  if (SHOTS) { await page.evaluate(() => document.querySelector('#tunables .tun[data-tkey="punch_fx_flash_guard_per_sec"]').scrollIntoView({ block: 'end' })); await page.screenshot({ path: `${SHOTS}/page_led_look.png` }); console.log(`     screenshot ${SHOTS}/page_led_look.png`); }
  await ctx.close();
  code = problems.length ? 1 : 0;
} catch (e) { problems.push(`error: ${e.stack || e}`); } finally { await browser.close(); }
for (const p of problems) console.log(`FAIL ${p}`);
console.log(problems.length ? `open choices e2e: ${problems.length} problem(s)` : 'open choices e2e: all good');
process.exit(problems.length ? 1 : code);
