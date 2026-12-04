// Headless check of the Plan tab (js/plan.js):
//  - the tab exists and its step cards render (Hebrew text right-to-left, the shout pad in step 2b);
//  - every Start sets exactly the step's isolation (the Controls state) and forces its game state;
//    music steps start the music;
//  - a toggle, a strength and a tunable changed in Plan are the same state as in All controls, and back;
//  - "Stay in this state" keeps a fight alive past the inactivity timeout;
//  - Restore everything turns every layer back on; Copy my changes lists only non-default values;
//  - live mode (?live=1): Weak / Strong punch go through the bridge's POST /live/punch and land as punches;
//  - 375 px phone: no sideways scroll, the steps come before the arena, touch targets >= 44 px;
//  - screenshots at 1440 and 375 px (SHOTS dir).
// Needs the bridge without hardware (it serves the page and /live/punch):
//   WLED_HOST= uv run simulator/live/bridge.py --no-ble --port <port> --host 127.0.0.1
//   SIM_URL=http://127.0.0.1:<port>/simulator/web/index.html SHOTS=dir PLAYWRIGHT_CORE=... CHROMIUM=/usr/bin/chromium node simulator/web/test/plan.mjs
import { createRequire } from 'module';
import { mkdirSync } from 'fs';
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_CORE || 'playwright-core');
const URL = process.env.SIM_URL || 'http://127.0.0.1:8765/simulator/web/index.html';
const OUT = process.env.SHOTS || 'sim-shots'; mkdirSync(OUT, { recursive: true });
const env = { ...process.env }; delete env.DISPLAY; delete env.WAYLAND_DISPLAY;
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM || undefined, headless: true, env, args: ['--autoplay-policy=no-user-gesture-required', '--ozone-platform=headless'] });
const problems = [], results = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const check = (ok, msg) => { if (!ok) problems.push(msg); results.push(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); };

const open = async (w, h, query = '') => {
  const ctx = await browser.newContext({ viewport: { width: w, height: h } });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
  page.on('console', (m) => { if (m.type() === 'error' && !/404|Failed to load resource/.test(m.text())) problems.push(`console.error: ${m.text()}`); });
  await page.goto(`${URL}${query}#plan`);
  await page.waitForFunction(() => window.sim && window.sim.plan && window.sim.currentView === 'plan');
  await sleep(400);
  return { ctx, page };
};
const ctlState = (page) => page.evaluate(() => JSON.parse(localStorage.getItem('sw-sim-controls-v1') || '{}'));
const STEPS = await (async () => { const { page, ctx } = await open(800, 600); const s = await page.evaluate(async () => { const m = await import('./js/plan.js'); return Object.values(m.UNITS).map((u) => ({ id: u.id, state: u.state, items: u.items, music: !!u.music })); }); await ctx.close(); return s; })();

// ---- desktop
{
  const { page, ctx } = await open(1440, 900);
  check(await page.evaluate(() => !!document.querySelector('#viewTabs .viewTab[data-view="plan"]')), 'Plan tab exists');
  check(await page.evaluate(() => !document.getElementById('view-plan').hidden && document.querySelectorAll('.planStep').length === 6), 'Plan view shows 6 step cards');
  check(await page.evaluate(() => [...document.querySelectorAll('.planStep .planText')].every((t) => t.dir === 'rtl')), 'step text is right-to-left');
  check(await page.evaluate(() => !!document.querySelector('.planStep[data-step="shout"] #shoutPad')), 'shout pad sits in step 2b while Plan is open');

  for (const u of STEPS) {
    await page.click(`.planStart[data-unit="${u.id}"]`);
    await page.waitForFunction((s) => window.sim.state === s, u.state, { timeout: 4000 }).catch(() => {});
    const st = await ctlState(page);
    const on = Object.keys(st).filter((k) => st[k]).sort();
    check(JSON.stringify(on) === JSON.stringify([...u.items].sort()), `${u.id}: Start isolates ${u.items.join(',')} (on: ${on.join(',')})`);
    check(await page.evaluate(() => window.sim.state) === u.state, `${u.id}: Start forces ${u.state} (now ${await page.evaluate(() => window.sim.state)})`);
    if (u.music) {
      await sleep(600);
      const m = await page.evaluate(() => ({ pl: window.sim.playlist.playing, synth: !!window.sim.sfx.music, mix: window.sim.sfx.mix.music.on }));
      check((m.pl || m.synth) && m.mix, `${u.id}: music plays and is audible (${JSON.stringify(m)})`);
    }
    if (u.id === 'punch') check(await page.evaluate(() => !window.sim.sfx.mix.music.on), 'punch: music muted');
    if (u.id === 'idle') check(await page.evaluate(() => !document.getElementById('presenceToggle').checked), 'idle: nobody in the arena');
    check(await page.evaluate((id) => document.querySelector(`[data-unit="${id}"].planMode, .planStep[data-step="${id}"]`)?.classList.contains('active'), u.id), `${u.id}: its card is marked active`);
  }

  // hold: punch step, 40 s of sim time without a punch, still FIGHT
  await page.click('.planStart[data-unit="punch"]'); await sleep(300);
  for (let i = 0; i < 8; i++) { await page.evaluate(() => window.sim.skip(5)); await sleep(600); }
  check(await page.evaluate(() => window.sim.state) === 'FIGHT', `hold: FIGHT survives 40 s without punches (${await page.evaluate(() => window.sim.state)})`);
  await page.uncheck('#planHold', { force: true });
  for (let i = 0; i < 8; i++) { await page.evaluate(() => window.sim.skip(5)); await sleep(100); }
  check(await page.evaluate(() => window.sim.state) !== 'FIGHT', 'hold off: the fight times out as usual');
  await page.check('#planHold', { force: true });

  // Plan toggle -> All controls
  await page.click('.planStart[data-unit="music"]'); await sleep(300);
  const planCb = '.planStep[data-step="music"] .planItem[data-id="light.drums"] input[type=checkbox]';
  await page.click(`.planStep[data-step="music"] .planItem[data-id="light.drums"] .planToggle`);
  const allCb = '#controlsPanel .ctlItem[data-id="light.drums"] input[type=checkbox]';
  const a1 = await page.evaluate((s) => ({ plan: document.querySelector(s[0]).checked, all: document.querySelector(s[1]).checked, saved: JSON.parse(localStorage.getItem('sw-sim-controls-v1'))['light.drums'], drums: window.sim.brainLeds.beat.drums }), [planCb, allCb]);
  check(!a1.plan && !a1.all && a1.saved === false && a1.drums === 0, `Plan toggle off = All controls off, saved, gate off (${JSON.stringify(a1)})`);
  // All controls toggle -> Plan
  await page.evaluate(() => window.sim.view('controls')); await sleep(200);
  await page.click('#controlsPanel .ctlItem[data-id="light.drums"] label.toggle');
  await page.evaluate(() => window.sim.view('plan')); await sleep(200);
  const a2 = await page.evaluate((s) => ({ plan: document.querySelector(s[0]).checked, all: document.querySelector(s[1]).checked }), [planCb, allCb]);
  check(a2.plan && a2.all, `All controls toggle on = Plan toggle on (${JSON.stringify(a2)})`);
  // strength: Plan -> All controls; tunable: Plan -> cfg and All controls row
  await page.evaluate(() => { const r = document.querySelector('.planStep[data-step="music"] .planItem[data-id="light.beat"] .planSlider input[type=range]'); r.value = '1.4'; r.dispatchEvent(new Event('input')); });
  const s1 = await page.evaluate(() => ({ all: document.querySelector('#controlsPanel .ctlItem[data-id="light.beat"] .ctlStr input[type=range]').value, saved: JSON.parse(localStorage.getItem('sw-sim-strengths-v1'))['light.beat'], gate: window.sim.brainLeds.strength.beat }));
  check(Number(s1.all) === 1.4 && s1.saved === 1.4 && s1.gate === 1.4, `Plan strength = All controls strength, saved, applied (${JSON.stringify(s1)})`);
  await page.evaluate(() => { const r = document.getElementById('plan_t_beat_dance'); r.value = '2'; r.dispatchEvent(new Event('input')); });
  const t1 = await page.evaluate(() => ({ cfg: window.sim.cfg.beat_dance, all: document.getElementById('t_beat_dance').value }));
  check(t1.cfg === 2 && t1.all === '2', `Plan tunable = cfg = All controls slider (${JSON.stringify(t1)})`);
  // All controls strength -> Plan (after a view switch)
  await page.evaluate(() => window.sim.view('controls'));
  await page.evaluate(() => { const r = document.querySelector('#controlsPanel .ctlItem[data-id="light.beat"] .ctlStr input[type=range]'); r.value = '0.6'; r.dispatchEvent(new Event('input')); });
  await page.evaluate(() => window.sim.view('plan')); await sleep(200);
  check(await page.evaluate(() => document.querySelector('.planStep[data-step="music"] .planItem[data-id="light.beat"] .planSlider input[type=range]').value) === '0.6', 'All controls strength shows in Plan');

  // Restore everything
  await page.click('#planRestore'); await sleep(100);
  const r = await ctlState(page);
  check(Object.values(r).length >= 19 && Object.entries(r).every(([k, v]) => v === (k !== 'sound.heartwarm')), 'Restore everything: every layer on (the warm-up heartbeat is off by default)');
  check(await page.evaluate(() => document.querySelectorAll('.planItem:not([data-id="sound.heartwarm"]) input[type=checkbox]:not(:checked)').length) === 0, 'Restore everything: every Plan toggle on');

  // Copy my changes: only non-default values
  await ctx.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.click('.planStep[data-step="idle"] .planItem[data-id="sound.wind"] .planToggle');
  await page.evaluate(() => { const r = document.getElementById('plan_t_energy_decay_per_sec'); r.value = '20'; r.dispatchEvent(new Event('input')); });
  await page.click('#planCopy'); await sleep(200);
  const txt = await page.evaluate(() => document.getElementById('planCopyOut').value);
  let got = null; try { got = JSON.parse(txt); } catch { /* reported below */ }
  const want = { off: ['sound.wind'], strength: { 'light.beat': 0.6 }, tunables: { beat_dance: 2, energy_decay_per_sec: 20 } };
  const canon = (o) => JSON.stringify(o, (k, v) => (v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort()) : v));
  check(canon(got) === canon(want), `Copy my changes lists only the changes (${txt})`);
  const clip = await page.evaluate(() => navigator.clipboard.readText()).catch(() => null);
  check(clip === txt, `Copy my changes reaches the clipboard (${clip})`);
  check(await page.evaluate(() => document.getElementById('planDrain').textContent).then((t) => /empties in 50 s/.test(t)), 'shout step: drain readout follows the tunable');

  await page.screenshot({ path: `${OUT}/plan-1440.png` });
  // put the defaults back so the next context starts clean (contexts do not share storage anyway)
  await ctx.close();
}

// ---- live mode: the punch buttons go through the bridge
{
  const { page, ctx } = await open(1000, 800, '?live=1');
  await page.waitForFunction(() => window.sim.live?.connected, null, { timeout: 5000 }).catch(() => {});
  await page.click('.planStart[data-unit="punch"]'); await sleep(400);
  const before = await page.evaluate(() => window.sim.game.punches);
  await page.click('.planStep[data-step="punch"] .planPunch button[data-power="90"]');
  await page.waitForFunction((b) => window.sim.game.punches > b, before, { timeout: 4000 }).catch(() => {});
  const p = await page.evaluate(() => ({ n: window.sim.game.punches, max: window.sim.game.maxPower, bag: document.querySelector('.planStep[data-step="punch"] .planBag').textContent }));
  check(p.n === before + 1 && p.max === 90, `live: Strong punch arrives through POST /live/punch (${JSON.stringify(p)})`);
  check(/disabled/.test(p.bag), `live: bag state from the bridge status (${p.bag})`);
  await ctx.close();
}

// ---- phone 375 px
{
  const { page, ctx } = await open(375, 812);
  const m = await page.evaluate(() => {
    const over = [...document.querySelectorAll('#planRoot *')].filter((e) => e.offsetParent && e.getBoundingClientRect().right > window.innerWidth + 0.5).map((e) => e.className || e.tagName).slice(0, 5);
    const small = [...document.querySelectorAll('#planRoot .planStart, #planRoot .planToggle, #planRoot .planPlay, #planRoot .planBig, #planRoot .planHold')].filter((e) => e.offsetParent && e.getBoundingClientRect().height < 44).map((e) => e.className);
    return { sw: document.documentElement.scrollWidth, over, small, planTop: document.getElementById('planRoot').getBoundingClientRect().top, stageTop: document.querySelector('.stage').getBoundingClientRect().top };
  });
  check(m.sw <= 375 && !m.over.length, `375 px: no sideways scroll (scrollWidth ${m.sw}; ${m.over})`);
  check(m.planTop < m.stageTop && m.planTop < 400, `375 px: steps come before the arena (plan ${Math.round(m.planTop)}, arena ${Math.round(m.stageTop)})`);
  check(!m.small.length, `375 px: touch targets >= 44 px (${m.small.slice(0, 4)})`);
  await page.click('.planStart[data-unit="shout"]'); await sleep(300);
  check(await page.evaluate(() => window.sim.state) === 'WARMING', '375 px: Start works');
  await page.screenshot({ path: `${OUT}/plan-375.png` });
  await page.screenshot({ path: `${OUT}/plan-375-full.png`, fullPage: true });
  await ctx.close();
}

await browser.close();
console.log(results.join('\n'));
if (problems.length) { console.error(`\n${problems.length} problem(s):\n${problems.join('\n')}`); process.exit(1); }
console.log(`\nall ${results.length} checks passed`);
