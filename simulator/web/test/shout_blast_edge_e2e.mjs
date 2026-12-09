// Edge cases of the SHOUT end-sequence explosion cue (see shout_blast_sound_e2e.mjs for the main timing check). Same rig: an
// engine page (?engine=1&picks=0) on a test bridge nothing else drives; never :8091.
//   WLED_HOST= uv run simulator/live/bridge.py --no-ble --no-picks-commit --state-dir <scratch> --port <port> --host 127.0.0.1 --wled 127.0.0.3
//   LIVE_URL=http://127.0.0.1:<port>/ PLAYWRIGHT_CORE=... CHROMIUM=/usr/bin/chromium node simulator/web/test/shout_blast_edge_e2e.mjs
// Checks: Stop installation or leaving WARMING during the blackouts leaves no explosion (and none leaks into the next session);
// a second SHOUT->FIGHT right after the first plays exactly once; a jump straight to FIGHT plays at FIGHT entry; sound off / mixer
// channel off is silent without errors; every fight-start sound's hit lands within 100 ms of the fireball; no page/console errors.
// A bug this still misses: speaker/LED output latency (both measured where the page hands them over).
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_CORE || 'playwright-core');
const BASE = (process.env.LIVE_URL || 'http://127.0.0.1:8781/').replace(/\/?$/, '/');
if (/:8091\//.test(BASE)) { console.log('refusing to drive the live :8091 bridge'); process.exit(2); }
const env = { ...process.env }; delete env.DISPLAY; delete env.WAYLAND_DISPLAY;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const problems = [], results = [];
const check = (ok, msg) => { if (!ok) problems.push(msg); results.push(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); };
const MAX_GAP_MS = 100;
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM || undefined, headless: true, env,
  args: ['--autoplay-policy=no-user-gesture-required', '--ozone-platform=headless', '--mute-audio', '--disable-background-timer-throttling', '--disable-renderer-backgrounding'] });
try {
  const page = await (await browser.newContext({ viewport: { width: 900, height: 700 } })).newPage();
  page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
  page.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') problems.push(`console ${m.type()}: ${m.text()}`); if (/\[game\]/.test(m.text())) console.log(`  page: ${m.text()}`); });
  await page.addInitScript(() => {
    const T = window.__t = { wire: [], renders: [], cues: [] };
    const send = WebSocket.prototype.send;
    WebSocket.prototype.send = function (d) { if (d instanceof Uint8Array && d.length >= 540) T.wire.push({ at: performance.now() }); return send.call(this, d); };
  });
  await page.goto(`${BASE}simulator/web/index.html?live=1&engine=1&picks=0#arena`);
  await page.waitForFunction(() => window.sim?.engine && window.sim.live?.connected, null, { timeout: 20000 });
  const unit = await page.evaluate(async () => {
    const T = window.__t;
    const { LedRenderer, shout_fx_defaults } = await import('./js/led-wasm/shadow_warrior_led_wasm.js');
    const render = LedRenderer.prototype.render;
    LedRenderer.prototype.render = function (dt) { const f = render.call(this, dt); T.renders.push({ at: performance.now(), age: this.shout_end_age(0), s: window.sim.state, lvl: window.sim.sfx.outLevel() }); return f; };
    const renderBase = LedRenderer.prototype.render_base; // FIGHT with Punch v2 (the default since 8.12) renders with render_base
    LedRenderer.prototype.render_base = function (dt) { const f = renderBase.call(this, dt); T.renders.push({ at: performance.now(), age: this.shout_end_age(0), s: window.sim.state, lvl: window.sim.sfx.outLevel() }); return f; };
    const sfx = window.sim.sfx, orig = sfx.arenaOpen;
    // every arenaOpen call: whether it played and where its hit lands (output timestamp mapped to performance.now())
    sfx.arenaOpen = function (a) {
      const r = orig.call(this, a), c = this.ctx, ts = c.getOutputTimestamp?.() || {};
      let hit = null;
      if (r && this.openCue) hit = ts.performanceTime > 0 ? ts.performanceTime + (this.openCue.hitAt - ts.contextTime) * 1000 : performance.now() + (this.openCue.hitAt - c.currentTime) * 1000;
      T.cues.push({ at: performance.now(), arg: a, played: !!r, hit, s: window.sim.state, id: this.openId });
      return r;
    };
    const kv = Object.fromEntries(shout_fx_defaults().map((s) => s.split('=')));
    window.sim.engine.onMessage({ type: 'cmd', cmd: 'sensor', on: true });
    return { blinkSec: Number(kv.blinkN) / Math.min(Number(kv.blinkHz), 3), ids: (await import('./js/sfx.js')).OPEN_CHOICES.map((o) => o.id) };
  });
  // the bar fill time is a tunable (difficulty, 6.12: ~20 s of shouting, top segment 7.5x): a flat top keeps the ~20 sessions here short
  await page.evaluate(() => window.sim.engine.onMessage({ type: 'cmd', cmd: 'tunable', key: 'energy_top_cost', value: 1 }));
  await sleep(800);
  const ev = (f, a) => page.evaluate(f, a);
  const mark = () => ev(() => { window.__t.mark = performance.now(); return window.__t.mark; });
  const only = (on) => ev((on) => { for (const id of Object.keys(window.sim.sfx.mix)) window.sim.sfx.setMix(id, { on: id === 'open' ? on : false }); }, on);
  if (!process.env.NO_ONLY) await only(true);
  /** WARMING, then a full SHOUT bar; resolves once the arena has `finishing` set. */
  async function fillBar() {
    await ev(() => window.sim.jump('WARMING'));
    await sleep(700);
    await ev(() => { const cmd = (m) => window.sim.engine.onMessage({ type: 'cmd', ...m }); cmd({ cmd: 'shout', ms: 450 }); window.__hold = setInterval(() => cmd({ cmd: 'shout', ms: 400 }), 350); });
    // the bar can take a while to fill (it also decays): keep shouting until the full bar starts the end sequence
    let ok = false;
    for (let i = 0; i < 1500 && !ok; i++) { ok = await ev(() => !!window.sim.arena.finishing); if (!ok) await sleep(20); }
    await ev(() => clearInterval(window.__hold));
    if (!ok) problems.push('the SHOUT bar never filled (harness)');
  }
  const data = (m) => ev((m) => { const T = window.__t, a = (x) => x.filter((v) => v.at >= m); return { renders: a(T.renders), wire: a(T.wire), cues: a(T.cues), state: window.sim.state, music: window.sim.sfx.musicPlaying }; }, m);
  const peak = (r, a, b) => Math.max(0, ...r.renders.filter((x) => x.at >= a && x.at < b && x.lvl != null).map((x) => x.lvl));
  const fireAt = (r) => { const f = r.renders.find((x) => x.s === 'WARMING' && x.age >= unit.blinkSec); if (!f) return null; return (r.wire.find((w) => w.at >= f.at) || f).at; };
  const toState = (s) => ev((s) => window.sim.jump(s), s);
  const waitState = async (s, ms = 9000) => { for (let t = 0; t < ms; t += 50) { if ((await ev(() => window.sim.state)) === s) return true; await sleep(50); } return false; };

  // 1. Stop installation during the blackouts, then Start and a new session: first silent, second plays once on its fireball
  {
    const m = await mark(); await fillBar(); await sleep(250);
    const tCut = await ev(() => { const t = performance.now(); window.sim.setStopped(true); return t; });
    await sleep(2500);
    const r = await data(m);
    check(peak(r, tCut, tCut + 2500) < 0.005, `Stop during the blackouts: no explosion (peak ${peak(r, tCut, tCut + 2500).toFixed(4)}, ${r.state})`);
    await ev(() => window.sim.setStopped(false)); await sleep(1500);
    const m2 = await mark(); await fillBar(); await waitState('FIGHT'); await sleep(2500);
    const r2 = await data(m2), fa = fireAt(r2), hit = r2.cues.filter((c) => c.played && c.hit != null);
    check(hit.length === 1 && fa != null && Math.abs(hit[0].hit - fa) <= MAX_GAP_MS, `session after Stop/Start: exactly one explosion on its fireball (${hit.length} played cues, gap ${hit[0] && fa ? (hit[0].hit - fa).toFixed(0) : '-'} ms)`);
    check(r2.cues.length === 1, `session after Stop/Start: arenaOpen called once (${r2.cues.length}), not again at FIGHT entry`);
    await toState('COOLDOWN'); await sleep(500);
  }
  // 2. Reset (IDLE) during the blackouts, then immediately a new session: no leak, the new one plays once on its fireball
  {
    const m = await mark(); await fillBar(); await sleep(250);
    const tCut = await ev(() => { const t = performance.now(); window.sim.jump('IDLE'); return t; });
    const m2 = await mark(); await fillBar(); await waitState('FIGHT'); await sleep(2500);
    const r = await data(m), fa = fireAt({ ...r, renders: r.renders.filter((x) => x.at >= m2), wire: r.wire.filter((x) => x.at >= m2) });
    const hit = r.cues.filter((c) => c.played && c.hit != null && c.at >= m2);
    check(hit.length === 1 && fa != null && Math.abs(hit[0].hit - fa) <= MAX_GAP_MS, `reset then new session at once: one explosion on the new fireball (${hit.length} cues after the reset, gap ${hit[0] && fa ? (hit[0].hit - fa).toFixed(0) : '-'} ms)`);
    check(peak(r, tCut, m2 + 600) < 0.005, `reset then new session: nothing audible between the reset and the new session's blackouts (peak ${peak(r, tCut, m2 + 600).toFixed(4)})`);
    await toState('COOLDOWN'); await sleep(500);
  }
  // 3. Leaving WARMING for COOLDOWN / SUSPENDED-like states during the blackouts
  for (const to of ['COOLDOWN']) {
    const m = await mark(); await fillBar(); await sleep(250);
    const tCut = await ev((to) => { const t = performance.now(); window.sim.jump(to); return t; }, to);
    await sleep(2500);
    const r = await data(m);
    check(peak(r, tCut, tCut + 2500) < 0.005, `${to} during the blackouts: no explosion (peak ${peak(r, tCut, tCut + 2500).toFixed(4)}, ${r.state})`);
    await toState('IDLE'); await sleep(300);
  }
  // 4. Second SHOUT->FIGHT right after the first (no waiting in COOLDOWN)
  for (let n = 1; n <= 2; n++) {
    const m = await mark(); await fillBar(); await waitState('FIGHT'); await sleep(1500);
    const r = await data(m), fa = fireAt(r), hit = r.cues.filter((c) => c.played && c.hit != null);
    check(hit.length === 1 && fa != null && Math.abs(hit[0].hit - fa) <= MAX_GAP_MS, `back-to-back session ${n}: exactly one explosion on its fireball (${hit.length} cues, gap ${hit[0] && fa ? (hit[0].hit - fa).toFixed(0) : '-'} ms)`);
    await toState('COOLDOWN');
  }
  await toState('IDLE'); await sleep(500);
  // 5. Jump straight to FIGHT (no end sequence), from IDLE and from WARMING
  for (const from of ['IDLE', 'WARMING']) {
    await toState(from); await sleep(1800);
    const m = await mark(); const tCut = await ev(() => { const t = performance.now(); window.sim.jump('FIGHT'); return t; }); await sleep(1500);
    const r = await data(m);
    check(r.cues.length === 1 && r.cues[0].played && peak(r, tCut, tCut + 1500) > 0.02, `jump ${from} -> FIGHT: the fight-start sound plays once at FIGHT entry (${r.cues.length} cues, peak ${peak(r, tCut, tCut + 1500).toFixed(3)})`);
    await toState('COOLDOWN'); await sleep(400); await toState('IDLE'); await sleep(2000);
  }
  // 6. Sound off (pref) and the 'open' mixer channel off: silent, no errors, the game still reaches FIGHT with its music
  for (const mode of ['sound off', 'open channel off']) {
    await ev((mode) => { if (mode === 'sound off') window.sim.sfx.enabled = false; else window.sim.sfx.setMix('open', { on: false }); }, mode);
    const m = await mark(); await fillBar(); await waitState('FIGHT'); await sleep(2000);
    const r = await data(m);
    check(peak(r, m, m + 9000) < 0.005, `${mode}: the explosion is silent (peak ${peak(r, m, m + 9000).toFixed(4)}), game reached ${r.state}`);
    check(r.state === 'FIGHT', `${mode}: the game still reaches FIGHT`);
    await ev(() => { window.sim.sfx.enabled = true; window.sim.sfx.setMix('open', { on: true }); });
    await toState('COOLDOWN'); await sleep(400); await toState('IDLE'); await sleep(500);
  }
  // 7. Sound switched off while the cue would be scheduled and back on before FIGHT (the cue cannot play then: the sound plays at FIGHT entry)
  {
    await ev(() => { window.sim.sfx.enabled = false; });
    const m = await mark(); await fillBar(); await sleep(1500);
    await ev(() => { window.sim.sfx.enabled = true; });
    await waitState('FIGHT'); await sleep(2000);
    const r = await data(m);
    check(r.cues.filter((c) => c.played).length === 1, `sound off at the bar-full and on again before FIGHT: the explosion plays once, at FIGHT entry (${r.cues.filter((c) => c.played).length} played)`);
    await toState('COOLDOWN'); await sleep(400); await toState('IDLE'); await sleep(500);
  }
  // 8. Every fight-start sound's hit lands on the fireball (hit time = start of the 'hit' mapped through the output timestamp)
  for (const id of unit.ids) {
    await ev((id) => { window.sim.sfx.openId = id; window.sim.sfx.lastOpen = 0; }, id);
    const m = await mark(); await fillBar(); await waitState('FIGHT'); await sleep(1500);
    const r = await data(m), fa = fireAt(r), hit = r.cues.filter((c) => c.played && c.hit != null);
    const gap = hit[0] && fa ? hit[0].hit - fa : null;
    console.log(`open sound ${id}: gap ${gap == null ? '-' : gap.toFixed(0)} ms, cues ${r.cues.length}`);
    check(hit.length === 1 && r.cues.length === 1 && gap != null && Math.abs(gap) <= MAX_GAP_MS, `open sound '${id}': one cue, hit ${gap == null ? '-' : gap.toFixed(0)} ms from the fireball (within ${MAX_GAP_MS})`);
    await toState('COOLDOWN'); await sleep(400); await toState('IDLE'); await sleep(500);
  }
} finally { await browser.close(); }
console.log(results.join('\n'));
console.log(problems.length ? `${problems.length} PROBLEMS:\n${problems.join('\n')}` : 'NO PROBLEMS');
process.exit(problems.length ? 1 : 0);
