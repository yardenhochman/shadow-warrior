// Headless check of the Plan tab (js/plan.js):
//  - the tab exists and its step cards render (Hebrew text right-to-left, the shout pad in step 2b);
//  - every Start sets exactly the step's isolation (the Controls state) and forces its game state;
//    music steps start the music;
//  - a toggle, a strength and a tunable changed in Plan are the same state as in All controls, and back;
//  - "Stay in this state" keeps a fight alive past the inactivity timeout;
//  - Restore everything turns every layer back on; the "My picks" bar (which replaced Copy my changes, 5.12) sits in the
//    Plan tab and lists exactly the values changed since the saved picks;
//  - step 2b's Shout meter: Start turns the points bar and the voice level on, the prominence slider
//    reaches the wasm renderer live (the voice level's light scales with it), ▶ Full bar moment flashes white;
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
  // Leaving the Plan tab released the step's pin (Yarden 5.12): light.drums is back on, so this click turns it off, in both views
  check(a2.plan === a2.all && a2.all === false, `All controls toggle = Plan toggle, after the leave-Plan restore (${JSON.stringify(a2)})`);
  // strength: Plan -> All controls; tunable: Plan -> cfg and All controls row
  await page.evaluate(() => { const r = document.querySelector('.planStep[data-step="music"] .planItem[data-id="light.beat"] .planSlider input[type=range]'); r.value = '1.4'; r.dispatchEvent(new Event('input')); });
  const s1 = await page.evaluate(() => ({ all: document.querySelector('#controlsPanel .ctlItem[data-id="light.beat"] .ctlStr input[type=range]').value, saved: JSON.parse(localStorage.getItem('sw-sim-strengths-v1'))['light.beat'], gate: window.sim.brainLeds.strength.beat }));
  check(Number(s1.all) === 1.4 && s1.saved === 1.4 && s1.gate === 1.4, `Plan strength = All controls strength, saved, applied (${JSON.stringify(s1)})`);
  await page.evaluate(() => { const r = document.getElementById('plan_t_beat_dance'); r.value = '3'; r.dispatchEvent(new Event('input')); }); // 2 is the default (5.12)
  const t1 = await page.evaluate(() => ({ cfg: window.sim.cfg.beat_dance, all: document.getElementById('t_beat_dance').value }));
  check(t1.cfg === 3 && t1.all === '3', `Plan tunable = cfg = All controls slider (${JSON.stringify(t1)})`);
  // All controls strength -> Plan (after a view switch)
  await page.evaluate(() => window.sim.view('controls'));
  await page.evaluate(() => { const r = document.querySelector('#controlsPanel .ctlItem[data-id="light.beat"] .ctlStr input[type=range]'); r.value = '0.6'; r.dispatchEvent(new Event('input')); });
  await page.evaluate(() => window.sim.view('plan')); await sleep(200);
  check(await page.evaluate(() => document.querySelector('.planStep[data-step="music"] .planItem[data-id="light.beat"] .planSlider input[type=range]').value) === '0.6', 'All controls strength shows in Plan');

  // Restore everything
  const OFF_BY_DEFAULT = ['sound.heartwarm', 'sound.shout', 'light.fightlook', 'leds.moments'];
  await page.click('#planRestore'); await sleep(100);
  const r = await ctlState(page);
  check(Object.values(r).length >= 19 && Object.entries(r).every(([k, v]) => v === !OFF_BY_DEFAULT.includes(k)), 'Restore everything: every layer on (the warm-up heartbeat, the shout chime and the FIGHT background look are off by default)');
  check(await page.evaluate(() => document.querySelectorAll('.planItem:not([data-id="sound.heartwarm"]):not([data-id="sound.shout"]):not([data-id="light.fightlook"]):not([data-id="leds.moments"]) input[type=checkbox]:not(:checked)').length) === 0, 'Restore everything: every Plan toggle on');

  // The "My picks" bar (replaces Copy my changes): in the Plan tab, lists exactly what changed since the saved picks
  check(!(await page.$('#planCopy')), 'Copy my changes is gone (folded into the My picks bar)');
  const before = await page.evaluate(() => window.sim.picks.status().dirty.map((c) => c.key));
  await page.click('.planStep[data-step="idle"] .planItem[data-id="sound.wind"] .planToggle');
  await page.evaluate(() => { const r = document.getElementById('plan_t_energy_decay_per_sec'); r.value = '20'; r.dispatchEvent(new Event('input')); });
  await page.evaluate(() => { for (const [k, v] of [['shout_meter_shout_scale', '0.6'], ['shout_meter_shout_lo_db', '20']]) { const r = document.getElementById(`plan_t_${k}`); r.value = v; r.dispatchEvent(new Event('input')); } });
  await sleep(600);
  const dirty = await page.evaluate(() => window.sim.picks.status().dirty.map((c) => c.key));
  const added = dirty.filter((k) => !before.includes(k)).sort();
  check(JSON.stringify(added) === JSON.stringify(['energy_decay_per_sec', 'shout_meter_shout_lo_db', 'shout_meter_shout_scale', 'sound.wind']), `My picks lists the Plan changes as unsaved (${added.join(', ')})`);
  const bar = await page.evaluate(() => { const b = document.querySelector('#planRoot .picksBar'); return b && !b.hidden ? { line: b.querySelector('.picksLine').textContent, items: [...b.querySelectorAll('.picksList li')].map((li) => li.textContent) } : null; });
  check(!!bar && /unsaved change/.test(bar.line) && bar.items.some((t) => /energy_decay_per_sec: .* → 20/.test(t)), `the Plan tab shows the My picks bar with the change (${bar?.line}; ${bar?.items?.find((t) => /energy_decay/.test(t))})`);
  check(await page.evaluate(() => document.getElementById('planDrain').textContent).then((t) => /empties in 50 s/.test(t)), 'shout step: drain readout follows the tunable');

  await page.screenshot({ path: `${OUT}/plan-1440.png` });

  // ---- step 2b: the Shout meter
  const card = '.planStep[data-step="shout"]';
  // both layers off first: Start must turn them on
  await page.evaluate(() => window.sim.plan.restore());
  for (const id of ['light.background', 'light.meter']) await page.click(`${card} .planItem[data-id="${id}"] .planToggle`);
  await page.click(`.planStart[data-unit="shout"]`); await sleep(400);
  const sm = await page.evaluate((c) => {
    const q = (s) => document.querySelector(`${c} ${s}`);
    const st = JSON.parse(localStorage.getItem('sw-sim-controls-v1'));
    return {
      on: st['light.background'] && st['light.meter'], gates: window.sim.brainLeds.gate.background && window.sim.brainLeds.gate.meter,
      bright: q('.planItem[data-id="light.background"] .planSLabel')?.textContent, height: q('.planItem[data-id="light.meter"] .planSLabel')?.textContent,
      tuns: [...document.querySelectorAll(`${c} .planItem[data-id="light.meter"] .planTun`)].map((r) => r.dataset.tkey),
      bgTuns: [...document.querySelectorAll(`${c} .planItem[data-id="light.background"] .planTun`)].map((r) => r.dataset.tkey),
      prom: q('#plan_t_shout_meter_shout_scale')?.value, promName: q('label[for="plan_t_shout_meter_shout_scale"]')?.textContent,
      full: !!q('.planItem[data-id="light.background"] button[data-preview="fullbar"]'),
    };
  }, card);
  check(sm.on && sm.gates, `2b Start turns the points bar and the voice level on (${JSON.stringify(sm)})`);
  check(sm.bright === 'Brightness' && sm.height === 'Height', `2b: points bar Brightness, voice level Height (${sm.bright}, ${sm.height})`);
  check(JSON.stringify(sm.tuns) === JSON.stringify(['shout_meter_shout_scale', 'shout_meter_shout_lo_db', 'shout_meter_shout_hi_db', 'shout_meter_release_ms']), `2b: prominence, sensitivity start/full, fall speed under the voice level (${sm.tuns})`);
  check(sm.bgTuns.includes('shout_fill_boost') && sm.bgTuns.includes('shout_low_flame'), `2b: fill brightness and low flame under the points bar (${sm.bgTuns})`);
  check(sm.prom === '0.6' && /Prominence over the points bar/.test(sm.promName) && sm.full, `2b: prominence slider (${sm.prom}, ${sm.promName}) and ▶ Full bar moment (${sm.full})`);
  // prominence reaches the wasm renderer live: the voice level's light at the top of an empty bar scales with it
  const topBlue = (v) => page.evaluate((v) => {
    const r = document.getElementById('plan_t_shout_meter_shout_scale'); r.value = String(v); r.dispatchEvent(new Event('input'));
    const L = window.sim.brainLeds, R = L.r; R.energy(0.9, 1); // the voice level stays on the bar in SHOUT, so look at a bar that reaches the top
    let f = null;
    for (let i = 0; i < 6; i++) { R.shout_level(1); f = R.render(0.033); }
    const n = f.length / 3 / L.columns;
    return { scale: L.meterScale, blue: f[(n * 0.5 | 0) * 3 + 2] };
  }, v);
  // classic: a random preset (ice, storm...) has blue of its own, so the 0 case read 18 now and then
  await page.evaluate(() => window.sim.brainLeds.setPin('classic'));
  const p1 = await topBlue(1), p0 = await topBlue(0), p04 = await topBlue(0.4);
  check(p1.scale === 1 && p1.blue > 200 && Math.abs((p04.blue - p0.blue) / (p1.blue - p0.blue) - 0.4) < 0.08 && p0.blue < 60, `2b: prominence 1 / 0.4 / 0 = voice level blue ${p1.blue} / ${p04.blue} / ${p0.blue}`);
  // ▶ Full bar moment: the SHOUT renderer at a full bar, flashing white for about 3 s
  await page.evaluate(() => window.sim.brainLeds.setPin('classic')); // the classic bar flashes white; presets have their own full look
  await page.click(`${card} button[data-preview="fullbar"]`);
  const pv = await page.evaluate(() => { const p = window.sim.brainLeds.pv; return p && { kind: p.kind, dur: Math.round((p.until - p.t0) * 10) / 10, mode: p.mode }; });
  // white-ish LEDs (the frame cap may dim them): every channel high and close together; the most seen over 2 s
  let white = 0;
  for (let i = 0; i < 16; i++) {
    await sleep(120);
    white = Math.max(white, await page.evaluate(() => window.sim.rig.cols.reduce((n, c) => { let k = 0; for (let j = 0; j < c.length; j += 3) { const lo = Math.min(c[j], c[j + 1], c[j + 2]), hi = Math.max(c[j], c[j + 1], c[j + 2]); if (lo > 0.5 && hi - lo < 0.2) k++; } return n + k; }, 0)));
  }
  check(white > 300 && pv?.kind === 'fullbar' && pv.mode === 'shout' && pv.dur === 3, `2b: Full bar moment = SHOUT full bar flashing white (${white} white LEDs, ${JSON.stringify(pv)})`);
  await sleep(1400);
  check(await page.evaluate(() => !window.sim.brainLeds.hasPreview()), '2b: the Full bar moment ends by itself');
  await page.evaluate(() => window.sim.brainLeds.setPin('random'));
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
  await page.locator('.planStep[data-step="shout"]').screenshot({ path: `${OUT}/plan-375-shout-meter.png` });
  await ctx.close();
}

await browser.close();
console.log(results.join('\n'));
if (problems.length) { console.error(`\n${problems.length} problem(s):\n${problems.join('\n')}`); process.exit(1); }
console.log(`\nall ${results.length} checks passed`);
