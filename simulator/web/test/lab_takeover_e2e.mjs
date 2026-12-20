// Headless e2e of the LED lab's strip takeover (simulator/web/lab, bridge.py Hub lab_*; Yarden 6.12). The real engine process
// (simulator/live/engine.mjs, muted, its own profile) drives this test's own bridge; the lab page runs on a phone viewport.
//   - takeover: the strip (fake WLED, the bridge's DNRGB bytes) shows the lab's frames, not the engine's breath; release gives it back;
//   - a closed lab tab, and a lab socket that goes silent, give the strip back too (watchdog), and the engine's hold ends;
//   - while the lab holds the strip, presence + shouts + punches + jump + force never start a fight; a take during FIGHT is refused;
//   - Stop installation (engine_state.stopped, the profile's installation-stopped.json) is the same before and after;
//   - the wire bytes of the proto rise (and the current one) at power 30 and 95 are saved as JSON + PNG (time x LED) in LAB_SHOTS.
// Run (own bridge on a free port, own fake WLED address; never the live 8091):
//   WLED_HOST= uv run simulator/live/bridge.py --no-ble --no-picks-commit --port N --host 127.0.0.1 --wled 127.0.0.47
//   LIVE_URL=http://127.0.0.1:N/ FAKE_WLED=127.0.0.47 LAB_SHOTS=<dir> PLAYWRIGHT_CORE=<playwright-core> CHROMIUM=/usr/bin/chromium node simulator/web/test/lab_takeover_e2e.mjs
import { createRequire } from 'module';
import dgram from 'dgram';
import zlib from 'zlib';
import { mkdtempSync, rmSync, mkdirSync, readFileSync, writeFileSync, existsSync } from 'fs';
import { spawn } from 'child_process';
import { tmpdir } from 'os';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { StripPipe } from '../lab/pipeline.js';
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_CORE || 'playwright-core');
const BASE = (process.env.LIVE_URL || 'http://127.0.0.1:8937/').replace(/\/?$/, '/');
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const SHOTS = process.env.LAB_SHOTS || '';
const env = { ...process.env }; delete env.DISPLAY; delete env.WAYLAND_DISPLAY;
const problems = [], results = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const check = (ok, msg) => { if (!ok) problems.push(msg); results.push(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); console.log(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); return ok; };
const engineState = async () => { const r = await fetch(`${BASE}live/engine`); return r.ok ? r.json() : null; };
const status = async () => (await fetch(`${BASE}live/status`)).json();
const until = async (fn, ms = 8000, step = 50) => { const t0 = Date.now(); let v; while (Date.now() - t0 < ms) { try { v = await fn(); if (v) return v; } catch { /* retry */ } await sleep(step); } return v; };

// Fake WLED: every DNRGB packet the bridge sends (the real strip's bytes), with its arrival time.
const udp = dgram.createSocket('udp4'); const frames = [];
udp.on('message', (m) => { if (m[0] === 4 && m.length > 4) { frames.push({ t: Date.now(), rgb: Uint8Array.from(m.subarray(4)) }); if (frames.length > 6000) frames.shift(); } });
await new Promise((res, rej) => { udp.once('error', rej); udp.bind(21324, process.env.FAKE_WLED || '127.0.0.47', res); });
const since = (t) => frames.filter((f) => f.t >= t);
const lit = (f) => { let n = 0; for (let i = 0; i < f.rgb.length; i += 3) if (f.rgb[i] | f.rgb[i + 1] | f.rgb[i + 2]) n++; return n; };
const allLit = (fs) => fs.length > 0 && fs.every((f) => lit(f) >= 170); // the STANDBY breath lights every LED
const allDark = (fs) => fs.length > 0 && fs.every((f) => lit(f) === 0);

// ---- the real engine process on this bridge
const profile = mkdtempSync(join(tmpdir(), 'sw-lab-engine-'));
const stateFile = join(profile, 'installation-stopped.json');
const engine = spawn(process.execPath, [join(ROOT, 'simulator/live/engine.mjs'), '--url', BASE.replace(/\/$/, ''), '--mute', '--profile', profile], { env, stdio: ['ignore', 'pipe', 'pipe'] });
const elog = [];
engine.stdout.on('data', (d) => elog.push(...String(d).split('\n').filter(Boolean)));
engine.stderr.on('data', (d) => elog.push(...String(d).split('\n').filter(Boolean)));
const cleanup = async () => { try { engine.kill('SIGTERM'); } catch { /* gone */ } await sleep(300); try { rmSync(profile, { recursive: true, force: true }); } catch { /* kept */ } };
try {
  const es0 = await until(async () => { const s = await engineState(); return s && 'lab' in s && s.arena ? s : null; }, 30000, 250);
  if (!check(!!es0, 'the engine connected and reports engine_state.lab')) throw new Error('no engine');
  await until(async () => (await engineState())?.arena?.currentState === 'IDLE', 15000, 200);
  const stoppedBefore = (await engineState()).stopped, fileBefore = existsSync(stateFile) ? readFileSync(stateFile, 'utf8') : null;
  await sleep(3500); // the breath eases in from dark over 2.5 s
  check(allLit(since(Date.now() - 800)), 'before the takeover the strip shows the engine (STANDBY breath on every LED)');

  // ---- the lab page on a phone
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM || undefined, headless: true, env, args: ['--ozone-platform=headless'] });
  const openLab = async (hash) => {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2 });
    const page = await ctx.newPage();
    page.on('pageerror', (e) => problems.push(`[lab] pageerror: ${e.message}`));
    page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) problems.push(`[lab] console.error: ${m.text()}`); });
    await page.goto(`${BASE}simulator/web/lab/index.html#${hash}`);
    await page.waitForFunction(() => window.lab?.sim && document.querySelector('#conn')?.textContent.includes('✓'), null, { timeout: 20000 });
    return { ctx, page };
  };
  let { ctx, page } = await openLab('rise');
  if (SHOTS) { mkdirSync(SHOTS, { recursive: true }); await sleep(800); await page.screenshot({ path: join(SHOTS, 'lab-phone-rise.png'), fullPage: true }); }
  await page.evaluate(() => { window.lab.side('proto'); window.lab.take(); });
  check(!!await until(() => page.evaluate(() => window.lab.held), 3000), 'Take over: the lab holds the strip');
  check(!!await until(async () => (await engineState())?.lab === true, 3000), 'the engine reports the hold (engine_state.lab)');
  await sleep(600);
  check(allDark(since(Date.now() - 400)), 'during the takeover the strip shows the lab (rise with no punch: dark), not the breath');

  // the wire bytes of the rise: proto and current at 30 and 95
  const capture = async (sideName, power) => {
    await page.evaluate((s) => window.lab.side(s), sideName);
    await sleep(1200);
    const t0 = Date.now();
    await page.evaluate((p) => window.lab.punch(p), power);
    await sleep(1600);
    return since(t0).filter((f) => f.t <= t0 + 1600);
  };
  // the continuity check below is about the rise and its timing segment on the wire: the other layers (the impact flash, echoes, festive echoes, sparks, the heat ring,
  // the strong colour) are switched off for it. Today's lab defaults are the game's (7.12: they are ON); the check was written when the lab's were off.
  // #rise opens the whole-punch tab since the tabs were regrouped (93d5e45), and Punch v2 is the default punch since 8.12 (84cd597): its flash and climbing
  // ring replace the rise column. The check is of the rise, so the punch tab draws the older punch with only its rise layer.
  await page.evaluate(() => { const put = (k, v) => { const s = window.lab.store.get(`swlab:p:${k}`) || {}; window.lab.store.set(`swlab:p:${k}`, { ...s, ...v }); window.lab.applyRemote([`swlab:p:${k}`]); };
    put('flash', { flashOn: 0, echoOn: 0, festiveOn: 0, strongOn: 0 }); put('rise', { sparkOn: 0, strongOn: 0 }); put('fight', { x_heat_on: 0 });
    put('punch', { v2: 0, dance: 0, flash: 0, ring: 0, tier: 0 }); });
  await sleep(300);
  const caps = {};
  for (const s of ['proto', 'current']) for (const p of [30, 95]) caps[`${s}-${p}`] = await capture(s, p);
  check(caps['proto-95'].some((f) => lit(f) > 120) && caps['proto-30'].every((f) => lit(f) < 80), 'the lab punch reaches the strip (95 rises above LED 120, 30 stays low)');
  // continuity: every lit run of a proto frame is solid (each LED within one duty level of the run's first LED: no comets, soft heads or
  // dithered fragments). The 6.12 proto drew one column, so the check then allowed only the rise plus ONE segment. Since e20e1be the lab
  // draws the game's rise: the strip is the per-LED max of the 5 columns (meta.fold 'max'), each column's punch bag_distance x 80 ms late
  // (fight_fx.rs), so the timing segment shows as up to 5 solid dashes (the game's own picture on one strip), plus the two target dots
  // at LEDs 0-1, which add to the rise while the segment is up. Those two LEDs are left out of the solid-run test.
  const COLS = 5;
  const pipe = new StripPipe({ bri: (await status()).wled.bus_bri ?? 37 });
  const runOk = (f) => {
    const lv = pipe.levels(f.rgb), on = (i) => (lv[i * 3] | lv[i * 3 + 1] | lv[i * 3 + 2]) > 0, runs = [];
    for (let i = 2; i < 180; i++) if (on(i) && (i === 2 || !on(i - 1))) runs.push(i);
    if (runs.length > 1 + COLS) return false;
    // the rise (not the segment's blue-green, b > r) is ONE run from LED 0: a rise drained in blocks, one per column, is the 6.12 break
    const rise = runs.filter((r0) => !(lv[r0 * 3 + 2] > lv[r0 * 3]));
    if (rise.length > 1 || (rise.length === 1 && rise[0] !== 2)) return false;
    for (const r0 of runs) for (let i = r0; i < 180 && on(i); i++) for (let c = 0; c < 3; c++) if (Math.abs(lv[i * 3 + c] - lv[r0 * 3 + c]) > 1) return false;
    return true;
  };
  for (const p of [30, 95]) { // diagnosis line (kept: a failure here is otherwise only a verdict)
    const lv = caps[`proto-${p}`].map((f) => lit(f)); console.log(`proto ${p}: ${lv.length} frames, top LED per frame ${lv.filter((x) => x > 0).slice(0, 40).join(',')}`);
  }
  for (const p of [30, 95]) {
    const fs = caps[`proto-${p}`].filter((f) => lit(f) > 0);
    { const bad = fs.find((f) => !runOk(f)); if (bad) { const lv = pipe.levels(bad.rgb); const on = []; for (let i = 0; i < 180; i++) if ((lv[i * 3] | lv[i * 3 + 1] | lv[i * 3 + 2]) > 0) on.push(`${i}:${lv[i * 3]},${lv[i * 3 + 1]},${lv[i * 3 + 2]}`); console.log(`proto ${p}: first frame that is not solid runs: ${on.length} lit LEDs`, on.join(' '), 'rgb 160..170:', Array.from(bad.rgb.slice(160 * 3, 171 * 3)).join(',')); } }
    check(fs.length > 5 && fs.every(runOk), `proto rise ${p}: every lit run of every wire frame is solid (the rise from LED 0, the segment's dashes) (${fs.length} lit frames)`);
    const cur = caps[`current-${p}`].filter((f) => lit(f) > 0);
    results.push(`info current rise ${p}: ${cur.filter(runOk).length}/${cur.length} wire frames pass the same check`);
  }
  if (SHOTS) {
    writeFileSync(join(SHOTS, 'rise-wire.json'), JSON.stringify(Object.fromEntries(Object.entries(caps).map(([k, fs]) => [k, fs.map((f) => ({ t: f.t - fs[0]?.t, rgb: Buffer.from(f.rgb).toString('hex') }))]))));
    for (const [k, fs] of Object.entries(caps)) writeFileSync(join(SHOTS, `rise-${k}.png`), wirePng(fs, pipe));
  }

  // ---- no fight while held: presence, shouts, punches, jump and force from a remote
  await page.evaluate(() => window.lab.side('proto'));
  const ws = new WebSocket(`${BASE.replace(/^http/, 'ws')}live/ws?proto=2`);
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  const cmd = (m) => ws.send(JSON.stringify({ type: 'cmd', ...m }));
  const seen = new Set();
  const watch = setInterval(async () => { const s = await engineState().catch(() => null); if (s?.arena?.currentState) seen.add(s.arena.currentState); }, 100);
  cmd({ cmd: 'presence', force: true });
  for (let i = 0; i < 8; i++) { cmd({ cmd: 'shout', ms: 2000 }); cmd({ cmd: 'punch', power: 95 }); await sleep(400); }
  cmd({ cmd: 'jump', state: 'FIGHT' });
  cmd({ cmd: 'force', state: 'FIGHT', token: 'labtest' });
  await sleep(3000);
  clearInterval(watch);
  check(!seen.has('FIGHT') && seen.size > 0, `no fight while the lab holds the strip (states seen: ${[...seen].join(', ')})`);
  check((await engineState()).arena?.currentState !== 'FIGHT', 'still no FIGHT after the jump and the force');
  cmd({ cmd: 'force', state: null }); cmd({ cmd: 'presence', force: false }); cmd({ cmd: 'jump', state: 'IDLE' });

  // ---- release
  await page.evaluate(() => window.lab.release());
  check(!!await until(async () => !(await page.evaluate(() => window.lab.held)), 3000), 'Release: the lab lets go');
  check(!!await until(async () => (await engineState())?.lab === false, 3000), 'Release: the engine hold ends');
  await until(async () => (await engineState())?.arena?.currentState === 'IDLE', 8000, 200);
  await sleep(3500);
  check(allLit(since(Date.now() - 600)), 'after Release the strip shows the engine again (the breath)');
  // the game runs again: presence starts WARMING and a shout can fill on
  // ---- a take during FIGHT is refused
  cmd({ cmd: 'jump', state: 'FIGHT' });
  await until(async () => (await engineState())?.arena?.currentState === 'FIGHT', 5000);
  check((await engineState())?.arena?.currentState === 'FIGHT', 'after Release a fight can start again (jump)');
  await page.evaluate(() => window.lab.take()); await sleep(800);
  check(!(await page.evaluate(() => window.lab.held)) && /FIGHT/.test(await page.textContent('#msg')), 'a take during FIGHT is refused with the reason');
  cmd({ cmd: 'jump', state: 'IDLE' });
  await until(async () => (await engineState())?.arena?.currentState === 'IDLE', 8000, 200);

  // ---- a closed lab tab gives the strip back
  await page.evaluate(() => window.lab.take());
  check(!!await until(() => page.evaluate(() => window.lab.held), 3000), 'take again');
  await ctx.close();
  const t1 = Date.now();
  check(!!await until(async () => !(await status()).lab.held, 3000), `closed tab: the bridge gives the strip back (${Date.now() - t1} ms)`);
  check(!!await until(async () => (await engineState())?.lab === false, 3000), 'closed tab: the engine hold ends');
  await sleep(3500);
  check(allLit(since(Date.now() - 600)), 'closed tab: the strip shows the engine again');

  // ---- a lab socket that goes silent (a frozen tab) loses the strip after the watchdog
  const raw = new WebSocket(`${BASE.replace(/^http/, 'ws')}live/ws?proto=2&role=lab`);
  await new Promise((r, j) => { raw.onopen = r; raw.onerror = j; });
  raw.send(JSON.stringify({ type: 'lab_take' }));
  for (let i = 0; i < 5; i++) { raw.send(new Uint8Array(540)); await sleep(30); }
  check(!!await until(async () => (await status()).lab.held, 2000), 'silent lab: took the strip');
  const t2 = Date.now();
  check(!!await until(async () => !(await status()).lab.held, 6000, 100), `silent lab: the watchdog gives the strip back (${Date.now() - t2} ms)`);
  check(!!await until(async () => (await engineState())?.lab === false, 3000), 'silent lab: the engine hold ends');
  raw.close(); ws.close();

  const stoppedAfter = (await engineState()).stopped, fileAfter = existsSync(stateFile) ? readFileSync(stateFile, 'utf8') : null;
  check(stoppedBefore === false && stoppedAfter === false && fileBefore === fileAfter, `installation-stopped unchanged (stopped ${stoppedBefore} -> ${stoppedAfter}, file ${fileBefore === fileAfter ? 'same' : 'CHANGED'})`);
  await browser.close();
} catch (e) { problems.push(`exception: ${e.stack || e}`); } finally {
  await cleanup(); udp.close();
}
const labLines = elog.filter((l) => /lab/i.test(l));
console.log(`engine log lab lines:\n  ${labLines.slice(-12).join('\n  ')}`);
console.log(problems.length ? `\n${problems.length} problem(s):\n- ${problems.join('\n- ')}` : '\nall ok');
process.exit(problems.length ? 1 : 0);

/** Wire frames -> PNG: one row per UDP frame (time downward), one column per LED (LED 0 left), 4 x 2 px, as the LED looks (pipeline.display). */
function wirePng(fs, pipe) {
  const SX = 4, SY = 2, W = 180 * SX, H = Math.max(1, fs.length) * SY;
  const raw = Buffer.alloc((W * 3 + 1) * H);
  fs.forEach((f, r) => {
    const d = pipe.display(f.rgb);
    for (let y = 0; y < SY; y++) {
      const row = (r * SY + y) * (W * 3 + 1);
      for (let i = 0; i < 180; i++) for (let x = 0; x < SX; x++) { const o = row + 1 + (i * SX + x) * 3; raw[o] = d[i * 3]; raw[o + 1] = d[i * 3 + 1]; raw[o + 2] = d[i * 3 + 2]; }
    }
  });
  const crc = (b) => { let c = ~0; for (const x of b) { c ^= x; for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xEDB88320 & -(c & 1)); } return ~c >>> 0; };
  const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type), data]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([len, td, c]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(W, 0); ihdr.writeUInt32BE(H, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
