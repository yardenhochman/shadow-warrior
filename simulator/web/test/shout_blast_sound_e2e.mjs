// The explosion sound lands with the light (Yarden 6.12: in SHOUT, when the bar fills, the explosion plays on the strip and
// its sound comes only after it). The SHOUT end sequence (led::shout_fx: blackouts, fireball, mushroom, fireworks) plays
// between the full bar and FIGHT; the fight-start sound ('blast' by default) must hit on the fireball's first frame, not at
// FIGHT entry ~2.9 s later. The engine page (?engine=1&picks=0) runs in this test's own headless Chromium on a test bridge
// (this page IS the engine: it drives the bridge's strip), so every clock is read inside it: performance.now() for the
// renderer's frames (LedRenderer.render, with shout_end_age(0) after each) and the frames sent to the bridge, and the
// AudioContext time of the explosion's hit (the start() of the blast's 2.4 s hit buffer at half speed) mapped to
// performance.now() with ctx.getOutputTimestamp() (the moment it is heard; ctx.currentTime when that is not available).
// Two bar-fulls: the first after the page loaded (cold: the blast's offline-rendered hit is not cached yet) and a second one.
// Checks per bar-full: the hit is within 100 ms of the first fireball frame sent to the bridge; the explosion plays exactly
// once (not again at FIGHT entry); the fight music starts at FIGHT. Then the end sequence cut during its blackouts: a reset
// leaves it silent, a jump to FIGHT plays it at FIGHT entry.
//   WLED_HOST= uv run simulator/live/bridge.py --no-ble --no-picks-commit --state-dir <scratch dir> --port <free port> --host 127.0.0.1 --wled 127.0.0.3
//   LIVE_URL=http://127.0.0.1:<port>/ PLAYWRIGHT_CORE=... CHROMIUM=/usr/bin/chromium node simulator/web/test/shout_blast_sound_e2e.mjs
// Nothing else may drive that bridge (no engine.mjs on it): this page is the engine.
// A bug this still misses: latency after the page (PipeWire / speaker output delay vs the bridge -> WLED UDP path); both are
// measured where the page hands them over, not at the speaker and the LEDs. The other fight-start sounds are checked only
// by their hit offset (sfx.js openHitSec), not played here.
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
const runs = [];
let unit = null;
try {
  const page = await (await browser.newContext({ viewport: { width: 900, height: 700 } })).newPage();
  page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
  page.on('console', (m) => { if (/\[game\]/.test(m.text())) console.log(`  page: ${m.text()}`); });
  await page.addInitScript(() => {
    const T = window.__t = { wire: [], hits: [], renders: [], events: [] };
    const send = WebSocket.prototype.send;
    WebSocket.prototype.send = function (d) {
      if (d instanceof Uint8Array && d.length >= 540) T.wire.push({ at: performance.now(), s: window.sim?.state, r0: d[0], g0: d[1], b0: d[2], sum: d.slice(0, 540).reduce((a, v) => a + v, 0) });
      return send.call(this, d);
    };
    // the blast's hit: its 2.4 s offline-rendered Cinematic Boom heavy, played at half speed (sound-lab fightstart.js blast)
    const start = AudioBufferSourceNode.prototype.start;
    AudioBufferSourceNode.prototype.start = function (when = 0, ...rest) {
      if (this.playbackRate.value === 0.5 && this.buffer && Math.abs(this.buffer.duration - 2.4) < 0.05) {
        const c = this.context, ts = c.getOutputTimestamp?.() || {}, now = performance.now(), w = Math.max(when, c.currentTime);
        const viaOut = ts.performanceTime > 0 && ts.contextTime > 0 ? ts.performanceTime + (w - ts.contextTime) * 1000 : null;
        T.hits.push({ called: now, when, cur: c.currentTime, at: viaOut ?? now + (w - c.currentTime) * 1000, viaCur: now + (w - c.currentTime) * 1000, viaOut, s: window.sim?.state });
      }
      return start.call(this, when, ...rest);
    };
  });
  await page.goto(`${BASE}simulator/web/index.html?live=1&engine=1&picks=0#arena`);
  await page.waitForFunction(() => window.sim?.engine && window.sim.live?.connected, null, { timeout: 20000 });
  unit = await page.evaluate(async () => {
    const T = window.__t;
    const { LedRenderer, shout_fx_defaults } = await import('./js/led-wasm/shadow_warrior_led_wasm.js');
    const render = LedRenderer.prototype.render;
    LedRenderer.prototype.render = function (dt) { const f = render.call(this, dt); T.renders.push({ at: performance.now(), age: this.shout_end_age(0), s: window.sim.state, lvl: window.sim.sfx.outLevel() }); return f; };
    const renderBase = LedRenderer.prototype.render_base; // FIGHT with Punch v2 (the default since 8.12) renders with render_base
    LedRenderer.prototype.render_base = function (dt) { const f = renderBase.call(this, dt); T.renders.push({ at: performance.now(), age: this.shout_end_age(0), s: window.sim.state, lvl: window.sim.sfx.outLevel() }); return f; };
    const bus = window.sim.arena.eventBus;
    bus.subscribe((e) => { if (e.type === 'EnergyFull' || e.type === 'StateChanged' || e.type === 'FightStarted') T.events.push({ at: performance.now(), type: e.type, to: e.to }); });
    const kv = Object.fromEntries(shout_fx_defaults().map((s) => s.split('=')));
    const cmd = (m) => window.sim.engine.onMessage({ type: 'cmd', ...m });
    cmd({ cmd: 'sensor', on: true });
    const sfxMod = await import('./js/sfx.js');
    return { blinkSec: Number(kv.blinkN) / Math.min(Number(kv.blinkHz), 3), endSec: window.sim.brainLeds.shoutEndSec(), openId: window.sim.sfx.openId, labLook: window.sim.brainLeds.labLook(),
      hitSec: Object.fromEntries(sfxMod.OPEN_CHOICES.map((o) => [o.id, typeof sfxMod.openHitSec === 'function' ? sfxMod.openHitSec(o.id) : null])),
      fightstart: window.sim.brainLeds.level('fightstart'), ctx: window.sim.sfx.ctx?.state };
  });
  console.log(`engine: open sound '${unit.openId}', lab SHOUT look ${unit.labLook}, end sequence ${unit.endSec.toFixed(2)} s (blackouts ${unit.blinkSec.toFixed(3)} s), fight-start burst level ${unit.fightstart}, AudioContext ${unit.ctx}`);
  check(unit.openId === 'blast' && unit.labLook && unit.endSec > 1, `the engine plays the blast and the lab SHOUT look with an end sequence (${unit.openId}, ${unit.labLook}, ${unit.endSec.toFixed(2)} s)`);
  await sleep(800);
  for (const label of ['cold (first after start)', 'warm (second)']) {
    await page.evaluate(() => { const T = window.__t; T.mark = performance.now(); window.sim.jump('WARMING'); });
    await sleep(800);
    await page.evaluate(() => { const cmd = (m) => window.sim.engine.onMessage({ type: 'cmd', ...m }); cmd({ cmd: 'shout', ms: 450 }); window.__hold = setInterval(() => cmd({ cmd: 'shout', ms: 400 }), 350); });
    let s = null;
    for (let i = 0; i < 600 && s !== 'FIGHT'; i++) { s = await page.evaluate(() => window.sim.state); if (s !== 'FIGHT') await sleep(100); }
    await page.evaluate(() => clearInterval(window.__hold));
    await sleep(3000);
    const r = await page.evaluate(() => {
      const T = window.__t, after = (a) => a.filter((x) => x.at >= T.mark);
      return { events: after(T.events), renders: after(T.renders), wire: after(T.wire), hits: T.hits.filter((h) => h.called >= T.mark), music: window.sim.sfx.musicPlaying, state: window.sim.state };
    });
    r.label = label; runs.push(r);
    // leave FIGHT for the next run (COOLDOWN, then WARMING again)
    await page.evaluate(() => window.sim.jump('COOLDOWN'));
    await sleep(500);
  }
  // The end sequence cut short during its blackouts (before the hit): a reset silences the cued explosion; a jump straight
  // to FIGHT plays it at FIGHT entry instead (today's behaviour without an end sequence). Every other channel muted, so the
  // output meter (sfx.outLevel) hears only the fight-start sound.
  await page.evaluate(() => { for (const id of Object.keys(window.sim.sfx.mix)) if (id !== 'open') window.sim.sfx.setMix(id, { on: false }); });
  for (const [label, to] of [['reset during the blackouts', 'IDLE'], ['jump to FIGHT during the blackouts', 'FIGHT']]) {
    await page.evaluate(() => { window.__t.mark = performance.now(); window.sim.jump('WARMING'); });
    await sleep(800);
    await page.evaluate(() => { const cmd = (m) => window.sim.engine.onMessage({ type: 'cmd', ...m }); cmd({ cmd: 'shout', ms: 450 }); window.__hold = setInterval(() => cmd({ cmd: 'shout', ms: 400 }), 350); });
    let f = false;
    // the bar fill time is a tunable (difficulty, 6.12: ~20 s of shouting): wait for the full bar, and fail if it never comes
    for (let i = 0; i < 2500 && !f; i++) { f = await page.evaluate(() => !!window.sim.arena.finishing); if (!f) await sleep(20); }
    check(f, `${label}: the bar filled and the end sequence started before the cut`);
    await page.evaluate(() => clearInterval(window.__hold));
    await sleep(250);
    const tCut = await page.evaluate((to) => { const t = performance.now(); window.sim.jump(to); return t; }, to);
    await sleep(2000);
    const r = await page.evaluate(() => { const T = window.__t; return { renders: T.renders.filter((x) => x.at >= T.mark), state: window.sim.state }; });
    const peak = (a, b) => Math.max(0, ...r.renders.filter((x) => x.at >= a && x.at < b && x.lvl != null).map((x) => x.lvl));
    const before = peak(tCut - 300, tCut), after = peak(tCut, tCut + 2000);
    if (to === 'IDLE') check(after < 0.005, `${label}: no explosion sound plays (output peak ${after.toFixed(4)} in the 2 s after the reset, ${r.state})`);
    else check(before < 0.005 && after > 0.02, `${label}: the explosion plays at FIGHT entry (output peak ${before.toFixed(4)} before, ${after.toFixed(4)} after, ${r.state})`);
    await page.evaluate(() => window.sim.jump('COOLDOWN'));
    await sleep(300);
  }
} finally { await browser.close(); }

const ms = (v) => (v == null ? 'none' : `${v.toFixed(0)} ms`);
for (const r of runs) {
  const tFull = r.events.find((e) => e.type === 'EnergyFull')?.at;
  const tFight = r.events.find((e) => e.type === 'StateChanged' && e.to === 'FIGHT')?.at;
  const shoutRenders = r.renders.filter((x) => x.s === 'WARMING' && x.age >= 0);
  const tBlink0 = shoutRenders[0]?.at;
  const fireRender = shoutRenders.find((x) => x.age >= unit.blinkSec);
  const tFireRender = fireRender?.at;
  const fireWire = tFireRender == null ? null : r.wire.find((w) => w.at >= tFireRender);
  const tFire0 = fireWire?.at ?? tFireRender;
  const hit = r.hits[0], tSound = hit?.at;
  const rel = (t) => (t == null || tFull == null ? 'none' : `${(t - tFull).toFixed(0)}`);
  console.log(`${r.label}: t_full 0, t_blink0 ${rel(tBlink0)}, t_fire0 ${rel(tFireRender)} (render) / ${rel(tFire0)} (sent to the bridge, LED0 rgb ${fireWire ? `${fireWire.r0},${fireWire.g0},${fireWire.b0}` : '-'}), t_fight ${rel(tFight)}, t_sound ${rel(tSound)} (ctx->perf via ${hit?.viaOut != null ? 'getOutputTimestamp' : 'currentTime'}; via currentTime ${rel(hit?.viaCur)}; scheduled ${hit ? ((hit.when - hit.cur) * 1000).toFixed(0) : '-'} ms ahead, in ${hit?.s ?? '-'}) ms`);
  check(tFull != null && tFight != null && tBlink0 != null && tFireRender != null, `${r.label}: bar full, end sequence, fireball and FIGHT all seen`);
  // the 35 fps sampler can fold the last SHOUT frame into the first fireball one (live.js), so look a few frames on
  const fireLit = tFireRender == null ? null : r.wire.find((w) => w.at >= tFireRender && w.at <= tFireRender + 100 && w.r0 > w.b0 && w.r0 > 0);
  check(fireLit != null, `${r.label}: the fireball shows on the wire right after the blackouts (red/orange at LED 0: ${fireLit ? `${fireLit.r0},${fireLit.g0},${fireLit.b0}` : 'none'})`);
  // what the strip shows at FIGHT entry after the end sequence (the fight-start burst, Controls light.fightstart)
  const mean = (a) => (a.length ? a.reduce((x, w) => x + w.sum, 0) / a.length / 540 : 0);
  if (tFight != null) console.log(`  strip around FIGHT entry (mean byte, LEDs 0-179): 500 ms before ${mean(r.wire.filter((w) => w.at >= tFight - 500 && w.at < tFight)).toFixed(1)}, 0-300 ms after ${mean(r.wire.filter((w) => w.at >= tFight && w.at < tFight + 300)).toFixed(1)}, 300-1000 ms after ${mean(r.wire.filter((w) => w.at >= tFight + 300 && w.at < tFight + 1000)).toFixed(1)}`);
  const gap = tSound != null && tFire0 != null ? tSound - tFire0 : null;
  check(gap != null && Math.abs(gap) <= MAX_GAP_MS, `${r.label}: the explosion's hit is ${ms(gap)} from the fireball's first frame (within ${MAX_GAP_MS} ms)`);
  check(r.hits.length === 1, `${r.label}: the explosion plays once per bar-full (${r.hits.length} hits, none again at FIGHT entry)`);
  check(r.state === 'FIGHT' && r.music, `${r.label}: the fight music plays in FIGHT (${r.state}, music ${r.music})`);
}
if (unit?.hitSec) {
  const h = unit.hitSec;
  check(h.blast === 0 && h.current === 0.35 && Object.values(h).every((v) => Number.isFinite(v) && v >= 0), `every fight-start sound has a hit offset (blast 0, current 0.35): ${JSON.stringify(h)}`);
}
console.log(results.join('\n'));
console.log(problems.length ? `${problems.length} PROBLEMS` : 'NO PROBLEMS');
process.exit(problems.length ? 1 : 0);
