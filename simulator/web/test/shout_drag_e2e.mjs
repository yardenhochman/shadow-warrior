// Headless check of the Arena SHOUT button drag (js/shout_drag.js): hold, drag up/down, the sustained synth shout plays at the
// dragged dB while held, the game gets a continuous shout for the whole hold, silence at release; local and remote.
// Needs your own bridge (never :8091) serving the repo root (sounds/voice-bank/clips must exist: fetch.sh or hard links):
//   WLED_HOST= uv run simulator/live/bridge.py --no-ble --port 8771 --host 127.0.0.1 --wled 127.0.0.3
//   LIVE_URL=http://127.0.0.1:8771/ PLAYWRIGHT_CORE=<playwright-core> CHROMIUM=/usr/bin/chromium node simulator/web/test/shout_drag_e2e.mjs
// Env: HOLD_S (local hold, default 12), SHOTS (screenshot dir).
import { createRequire } from 'module';
import { mkdirSync, mkdtempSync } from 'fs';
import { spawn } from 'child_process';
import { tmpdir } from 'os';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { dbFromDrag, tipText } from '../js/shout_drag.js';
import { crossfadeLoop } from '../js/voice_bank.js';
import { padDbFor } from '../js/shout_demo.js';
const require = createRequire(import.meta.url);
const PW = process.env.PLAYWRIGHT_CORE || 'playwright-core';
const { chromium } = require(PW);
const BASE = (process.env.LIVE_URL || 'http://127.0.0.1:8771/').replace(/\/?$/, '/');
const OUT = process.env.SHOTS || 'sim-shots'; mkdirSync(OUT, { recursive: true });
const HOLD_S = +(process.env.HOLD_S || 12);
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const env = { ...process.env }; delete env.DISPLAY; delete env.WAYLAND_DISPLAY;
const problems = [], results = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const check = (ok, msg) => { if (!ok) problems.push(msg); results.push(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); return ok; };
const until = async (fn, ms = 8000, step = 50) => { const t0 = Date.now(); let v; while (Date.now() - t0 < ms) { try { v = await fn(); if (v) return v; } catch { /* retry */ } await sleep(step); } return v; };
const engineState = async () => { const r = await fetch(`${BASE}live/engine`); return r.ok ? r.json() : null; };

// pure mapping
check(dbFromDrag(40, 100) === 65 && dbFromDrag(40, -1000) === 20 && dbFromDrag(40, 1000) === 70, 'dbFromDrag: 100 px up = +25 dB, clamped to 20..70');

{ // a clip that decays to silence at its end and starts from silence: the loop must not jump at the wrap
  const sr = 1000, x = Float32Array.from({ length: 2000 }, (_, i) => Math.sin(i / 7) * Math.min(1, i / 300, (2000 - i) / 300));
  const y = crossfadeLoop(x, sr, 0.15);
  const jump = (a, b) => Math.abs(a - b);
  check(y.length === 2000 - 150 && jump(y[y.length - 1], y[0]) < 0.15, /* the natural per-sample step of this signal is up to 0.14 */ `crossfadeLoop: ${y.length} samples, wrap-around step ${jump(y[y.length - 1], y[0]).toFixed(3)}`);
}
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM || undefined, headless: true, env, args: ['--ozone-platform=headless', '--autoplay-policy=no-user-gesture-required', '--mute-audio'] });
const open = async (url, w, h, tag) => {
  const ctx = await browser.newContext({ viewport: { width: w, height: h } });
  const page = await ctx.newPage();
  page.on('console', (m) => { if (m.type() === 'error' && !/status of 40[49]/.test(m.text())) problems.push(`[${tag}] console.error: ${m.text()}`); });
  page.on('pageerror', (e) => problems.push(`[${tag}] pageerror: ${e.message}`));
  await page.addInitScript(() => { // log every audio source start/stop with a time, for "a clip played while held and stopped on release"
    window.__src = []; window.__gate = [];
    const mp = MessagePort.prototype.postMessage; // the synth voice worklet gets {gate: true|false} once per shout
    MessagePort.prototype.postMessage = function (m, ...a) { if (m && typeof m === 'object' && 'gate' in m) window.__gate.push({ t: performance.now(), on: !!m.gate }); return mp.call(this, m, ...a); };
    const S = AudioBufferSourceNode.prototype, st = S.start, sp = S.stop;
    S.start = function (...a) { if (this.loop && this.buffer.duration > 3 && this.buffer.duration < 4.5) window.__src.push({ ev: 'start', t: performance.now(), loop: true, dur: this.buffer.duration }); return st.apply(this, a); };
    S.stop = function (...a) { if (this.loop && this.buffer?.duration > 3 && this.buffer.duration < 4.5) window.__src.push({ ev: 'stop', t: performance.now(), when: a[0] }); return sp.apply(this, a); };
  });
  await page.goto(url);
  await page.evaluate(() => { window.__setLoud = (v) => { const r = document.getElementById('shoutLoud'); r.value = v; r.dispatchEvent(new Event('input')); }; });
  await page.waitForFunction(() => window.sim?.pad, null, { timeout: 15000 });
  return page;
};
const center = async (page) => { const b = await (await page.$('#shoutBtn')).boundingBox(); return { x: b.x + b.width / 2, y: b.y + b.height / 2 }; };
// samples the speaker output (the pad's speaker gain node) every 20 ms: RMS and time
const startMeter = (page) => page.evaluate(() => {
  const e = window.sim.pad.engine; if (!e) return false;
  const an = e.ctx.createAnalyser(); an.fftSize = 1024; e.spk.connect(an);
  const buf = new Float32Array(1024); window.__rms = [];
  window.__meterTimer = setInterval(() => { an.getFloatTimeDomainData(buf); let s = 0; for (const x of buf) s += x * x; window.__rms.push({ t: performance.now(), rms: Math.sqrt(s / buf.length) }); }, 20);
  return true;
});
// polls the game's last shout and keeps every distinct detection
const startEvents = (page) => page.evaluate(() => {
  window.__ev = []; let seen = null;
  window.__evTimer = setInterval(() => { const l = window.sim.game.lastShout; if (l && l !== seen) { seen = l; window.__ev.push({ t: performance.now(), dur: l.duration_sec, db: l.db_above_floor }); } }, 10);
});
const markUp = (page) => page.evaluate(() => { window.__up = null; document.getElementById('shoutBtn').addEventListener('pointerup', () => { window.__up = performance.now(); }, { capture: true, once: true }); });
const SILENT = 0.002;

let engine = null;
try {
  // ================= local mode (this page plays the sound and runs the game)
  {
    const page = await open(`${BASE}simulator/web/index.html`, 1280, 900, 'local');
    await page.evaluate(() => { window.sim.setSensor(true); window.sim.skip(1); window.__setLoud(40); });
    await sleep(200);
    check(await page.evaluate(() => window.sim.state) === 'WARMING', 'local: WARMING');
    check(await page.evaluate(() => getComputedStyle(document.getElementById('shoutBtn')).touchAction) === 'none', 'SHOUT button has touch-action: none');

    // plain click = the old shout at the slider's level, no clip, no readout, slider unchanged
    const c = await center(page); const sh0 = await page.evaluate(() => window.sim.game.shouts);
    await page.mouse.move(c.x, c.y); await page.mouse.down(); await sleep(120); await page.mouse.up(); await sleep(900);
    check(await page.evaluate(() => window.__src.length) === 0 && await page.evaluate(() => document.getElementById('shoutDragTip').hidden), 'plain click: no recorded clip, no readout');
    await page.evaluate(() => { window.__gate.length = 0; });
    check(await page.evaluate(() => window.sim.cfg.synth_shout_db) === 40, 'plain click leaves the slider at 40');
    check(await page.evaluate((n) => window.sim.game.shouts > n, sh0), `plain click: a shout reached the game (${sh0} -> ${await page.evaluate(() => window.sim.game.shouts)})`);

    // drag: down, up 100 px, hold HOLD_S, release
    await page.evaluate(() => { window.sim.jump('WARMING'); });
    await page.evaluate(() => window.__setLoud(40));
    await page.evaluate(() => window.sim.pad.holdStart && 0); // (api exists)
    await page.evaluate(() => { window.__src.length = 0; });
    await page.mouse.move(c.x, c.y); await markUp(page);
    await page.mouse.down();
    const tDown = Date.now();
    await sleep(80);
    for (let i = 1; i <= 10; i++) { await page.mouse.move(c.x, c.y - i * 10); await sleep(30); }
    await until(() => page.evaluate(() => window.__gate.some((g) => g.on)), 5000);
    check(await startMeter(page), 'speaker meter attached');
    await startEvents(page);
    const tHeld0 = await page.evaluate(() => performance.now());
    await sleep(600);
    const mid = await page.evaluate(() => ({ tip: document.getElementById('shoutDragTip').textContent, hidden: document.getElementById('shoutDragTip').hidden, slider: +document.getElementById('shoutLoud').value, cfgdb: window.sim.cfg.synth_shout_db, val: document.getElementById('shoutLoudVal').textContent }));
    check(!mid.hidden && /^65 dB above background · fills in [\d.]+ s/.test(mid.tip), `readout while dragging: "${mid.tip}"`);
    // the fill curve (1.7 -> 0.65, 6.12): a loud (2x) shout fills in 5 s x ln(1.7/0.65)/1.05 = 4.6 s, not the linear 5.0
    check(/fills in 4\.6 s/.test(mid.tip), `the readout counts the fill curve: 65 dB fills in 4.6 s ("${mid.tip}")`);
    check(mid.cfgdb === 65 && mid.slider === 65 && mid.val === '65 dB', `(a) dB rose 25: slider ${mid.slider}, cfg ${mid.cfgdb}, label "${mid.val}"`);
    await page.screenshot({ path: `${OUT}/drag-desktop.png` });
    await sleep(HOLD_S * 1000 - 700);
    const heldMs = await page.evaluate((t0) => performance.now() - t0, tHeld0);
    const filled = await page.evaluate(() => ({ state: window.sim.state, e: window.sim.info.shoutEnergy ?? window.sim.info.energy, max: window.sim.cfg.energy_bar_size, fights: window.sim.info.fightBarFills }));
    await page.mouse.up();
    const tUp = await until(() => page.evaluate(() => window.__up), 2000);
    await sleep(500);
    await sleep(800);
    const r = await page.evaluate(() => ({ src: window.__src, gate: window.__gate, rms: window.__rms, ev: window.__ev, up: window.__up, tip: document.getElementById('shoutDragTip').hidden, down: document.getElementById('shoutBtn').classList.contains('down'), slider: window.sim.cfg.synth_shout_db, pad: window.sim.pad.records[0] }));
    // (b) events at the new dB, continuous
    const evs = r.ev.filter((e) => e.t > tHeld0 + 1500 && e.t < r.up);
    const secs = evs.reduce((a, e) => a + e.dur, 0), win = (r.up - (tHeld0 + 1500)) / 1000;
    const mean = evs.reduce((a, e) => a + e.db * e.dur, 0) / Math.max(secs, 1e-9);
    check(Math.abs(mean - 65) <= 8, `(b) shouts reached the arena at the dragged dB: ${evs.length} events, duration-weighted mean ${mean.toFixed(1)} dB above floor (target 65)`);
    check(secs >= 0.9 * win, `(b) continuous: ${secs.toFixed(1)} s of shout counted in the last ${win.toFixed(1)} s of the hold (${(100 * secs / win).toFixed(0)} %)`);
    let maxGap = 0; for (let i = 1; i < evs.length; i++) maxGap = Math.max(maxGap, evs[i].t - evs[i - 1].t - evs[i].dur * 1000);
    check(maxGap < 250, `(b) no dropout between detections: largest gap ${maxGap.toFixed(0)} ms`);
    const fillS = Math.round(80 / 1) && (await page.evaluate(() => { const c = window.sim.cfg; return c.energy_bar_size; }));
    check(filled.state !== 'WARMING' || filled.e >= 0.95 * filled.max, `bar filled during the ${(heldMs / 1000).toFixed(1)} s hold (state ${filled.state}, SHOUT bar ${Number(filled.e).toFixed(0)}/${filled.max})`);
    // (c) ONE steady synth shout while held (no recorded clip, no restarts), stopped on release; audio continuous; silent after
    const gOn = r.gate.filter((g) => g.on), gOff = r.gate.filter((g) => !g.on);
    check(r.src.length === 0, `(c) no recorded clip loop plays (${r.src.length} looping sources)`);
    check(gOn.length === 1 && gOn[0].t < tHeld0 + 100, `(c) the synth voice was opened once on the drag (${gOn.length} gate-on, no restarts)`);
    check(gOff.length === 1 && gOff[0].t >= r.up - 5 && gOff[0].t - r.up < 100, `(c) voice closed on release (${(gOff[0]?.t - r.up).toFixed(0)} ms after pointerup)`);
    const during = r.rms.filter((s) => s.t > tHeld0 + 100 && s.t < r.up - 20);
    const gaps = []; let low0 = null; for (const s of during) { if (s.rms < SILENT) { low0 ??= s.t; } else if (low0 != null) { gaps.push(s.t - low0); low0 = null; } }
    check(during.length > HOLD_S * 30 && Math.max(0, ...gaps) < 60, `(c) audio playing throughout: ${during.length} speaker samples, longest quiet stretch ${Math.max(0, ...gaps).toFixed(0)} ms`);
    const after = r.rms.filter((s) => s.t > r.up + 400);
    check(after.length > 5 && after.every((s) => s.rms < SILENT), `(c) silence within 400 ms of release (the voice has a 140 ms release fade) (max RMS after ${Math.max(...after.map((s) => s.rms)).toExponential(1)})`);
    check(r.tip && !r.down && r.slider === 65, 'release: readout hidden, button not down, slider stays at the dragged 65');
    check(r.pad && !r.pad.clip && r.pad.held_s >= HOLD_S - 1, `pad record is a synth shout (clip ${r.pad?.clip ?? 'none'}), held ${r.pad?.held_s} s`);

    // drag down lowers; a quiet drag shows "not a shout"
    const c2 = await center(page); await page.mouse.move(c2.x, c2.y); await page.mouse.down(); await sleep(100);
    for (let i = 1; i <= 20; i++) { await page.mouse.move(c2.x, c2.y + i * 10); await sleep(15); }
    await sleep(400);
    const lo = await page.evaluate(() => ({ tip: document.getElementById('shoutDragTip').textContent, db: window.sim.cfg.synth_shout_db }));
    check(lo.db === 20 && /^20 dB above background · below/.test(lo.tip), `drag down 200 px: ${lo.db} dB, "${lo.tip}"`);
    await page.mouse.up(); await sleep(300);
    check(tipText({ shout_margin_db: 30, shout_points_per_sec: 10, energy_bar_size: 100, shout_strong_ref_db: 40, shout_strong_full_db: 60 }, 50, 47.4).endsWith('measured 47 dB'), 'tipText appends the measured dB');

    // a lost pointerup (window blur / tab hidden) cannot leave the clip playing
    await page.evaluate(() => { window.__gate.length = 0; });
    const c3 = await center(page); await page.mouse.move(c3.x, c3.y); await page.mouse.down(); await sleep(100); await page.mouse.move(c3.x, c3.y - 20); await sleep(700);
    const playing = await page.evaluate(() => window.__gate.filter((g) => g.on).length);
    await page.evaluate(() => window.dispatchEvent(new Event('blur'))); await sleep(300);
    check(playing === 1 && await page.evaluate(() => window.__gate.filter((g) => !g.on).length) === 1, 'lost pointerup (window blur) stops the shout');
    await page.mouse.up();

    // phone width screenshot of the readout
    await page.setViewportSize({ width: 390, height: 844 }); await sleep(300);
    const pc = await center(page);
    await page.mouse.move(pc.x, pc.y); await page.mouse.down(); await sleep(100);
    for (let i = 1; i <= 8; i++) { await page.mouse.move(pc.x, pc.y - i * 10); await sleep(20); }
    await sleep(1200);
    await page.screenshot({ path: `${OUT}/drag-phone.png` });
    check(await page.evaluate(() => { const t = document.getElementById('shoutDragTip').getBoundingClientRect(); return t.left >= 0 && t.right <= innerWidth && t.top >= 0 && document.documentElement.scrollWidth <= innerWidth + 1; }), 'phone: readout inside the viewport, no horizontal scroll');
    await page.mouse.up();
    await page.context().close();
  }

  // ================= remote mode (the PC engine plays and runs the game)
  {
    const profile = mkdtempSync(join(tmpdir(), 'sw-drag-test-'));
    engine = spawn(process.execPath, [join(ROOT, 'simulator/live/engine.mjs'), '--url', BASE.replace(/\/$/, ''), '--mute', '--profile', profile],
      { env: { ...env, PLAYWRIGHT_CORE: PW, SW_ENGINE_PICKS: '0' }, stdio: ['ignore', 'pipe', 'pipe'] });
    const elog = []; engine.stdout.on('data', (d) => elog.push(String(d))); engine.stderr.on('data', (d) => elog.push(String(d)));
    const es0 = await until(async () => { const s = await engineState(); return s?.tracks?.length ? s : null; }, 25000);
    if (!check(!!es0, 'engine up')) throw new Error(`engine did not start:\n${elog.join('')}`);
    const page = await open(`${BASE}simulator/web/index.html?live=1`, 390, 844, 'remote');
    check(!!await until(() => page.evaluate(() => window.sim.remote?.active), 8000), 'remote mode engaged');
    await page.evaluate(() => { window.__setLoud(40); });
    await page.evaluate(() => { window.sim.jump('WARMING'); });
    await page.evaluate(() => { window.__cmds = []; const r = window.sim.remote, o = r.cmd.bind(r); r.cmd = (m) => { if (m.cmd === 'pad' || m.cmd === 'shout') window.__cmds.push({ ...m, t: performance.now() }); return o(m); }; });
    const c = await center(page);
    await page.mouse.move(c.x, c.y); await markUp(page); await page.mouse.down(); await sleep(80);
    for (let i = 1; i <= 10; i++) { await page.mouse.move(c.x, c.y - i * 10); await sleep(30); }
    const during = await until(async () => { const s = await engineState(); return s?.pad?.on && Number.isFinite(s.pad.above) ? s : null; }, 6000);
    // the engine's voice keeps sounding across the repeating commands: 2 s of samples, every one on and above the floor
    const seen = []; for (let i = 0; i < 20; i++) { const s0 = await engineState(); seen.push({ on: s0?.pad?.on, above: s0?.pad?.above }); await sleep(100); }
    check(seen.every((x) => x.on === true && Number.isFinite(x.above) && x.above > 30), `(d) engine voice continuous over 2 s: ${seen.filter((x) => x.on).length}/20 samples on, min ${Math.min(...seen.map((x) => x.above ?? -99)).toFixed(0)} dB over floor`);
    await sleep(500);
    const es = await engineState();
    const tip = await page.evaluate(() => document.getElementById('shoutDragTip').textContent);
    await page.screenshot({ path: `${OUT}/drag-remote-phone.png` });
    const want = padDbFor(65, 0);
    const cmds = await page.evaluate(() => window.__cmds);
    const pads = cmds.filter((m) => m.cmd === 'pad' && m.on), last = pads[pads.length - 1];
    check(pads.length > 40 && last.clip == null && Math.abs(last.db - want.db) < 0.2 && Math.abs((last.extra_db || 0) - want.extraDb) < 0.2, `(d) remote streams pad cmds: ${pads.length} of them, last db ${last?.db} extra ${last?.extra_db ?? 0} clip ${last?.clip} (expected ${want.db.toFixed(1)}, +${want.extraDb.toFixed(1)})`);
    check(!!during && es.pad.on && es.pad.clip == null && es.pad.above > 40, `(d) the engine plays the synth voice: pad.on ${es.pad?.on}, clip ${es.pad?.clip}, detector hears ${es.pad?.above} dB`);
    check(/^65 dB above background · .* · measured \d+ dB(?: · uncalibrated.*)?$/.test(tip), `remote readout shows the engine's measured dB: "${tip}"`);
    check(es.arena && es.arena.state !== 'IDLE' && (es.arena.energy > 0 || es.arena.state === 'FIGHT'), `the engine's arena got the shout (${JSON.stringify(es.arena).slice(0, 120)})`);
    await page.mouse.up();
    const tUp = await until(() => page.evaluate(() => window.__up), 2000);
    const offCmd = await page.evaluate(() => window.__cmds.filter((m) => m.cmd === 'pad' && m.on === false).length);
    check(offCmd === 1, `release sends one pad on:false (${offCmd})`);
    const quiet = await until(async () => { const s = await engineState(); return s?.pad && s.pad.on === false ? s : null; }, 1500, 30);
    check(!!quiet, 'engine reports pad.on false after release');

    // lost pointerup on a remote (tab hidden): the page stops streaming, the engine stops
    await page.mouse.move(c.x, c.y); await page.mouse.down(); await sleep(80); await page.mouse.move(c.x, c.y - 30); await sleep(1500);
    check((await engineState()).pad.on === true, 'second hold: engine playing');
    await page.evaluate(() => window.dispatchEvent(new Event('pagehide')));
    check(!!await until(async () => (await engineState()).pad?.on === false, 1500, 30), 'remote page hidden mid-hold: engine stops within 1.5 s');
    await page.mouse.up();
    // the whole page gone mid-hold: the engine's own lost-stream timeout
    await page.mouse.move(c.x, c.y); await page.mouse.down(); await sleep(80); await page.mouse.move(c.x, c.y - 30); await sleep(1500);
    check((await engineState()).pad.on === true, 'third hold: engine playing');
    await page.context().close();
    check(!!await until(async () => (await engineState()).pad?.on === false, 2500, 50), 'remote closed mid-hold: engine stops by itself');
  }
} catch (e) {
  problems.push(`test crashed: ${e.stack || e.message}`);
}
await browser.close();
if (engine) { engine.kill('SIGTERM'); }
for (const r of results) console.log(r);
for (const p of problems) console.log(`PROBLEM ${p}`);
console.log(problems.length ? `${problems.length} PROBLEMS` : 'NO PROBLEMS');
process.exit(problems.length ? 1 : 0);
