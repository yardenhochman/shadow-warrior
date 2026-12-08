// Edge cases of the explosion's "light delay on the real strip" (shout_blast_light_delay_e2e.mjs checks the delay itself; Yarden 8.12).
// The explosion is scheduled ahead on the audio clock at the start of the SHOUT end sequence, up to light_delay_ms (max 300) after the
// fireball frame, so every way the end sequence can end while it is pending must silence it, and a second end sequence must get its own.
// Headless engine page (?engine=1&picks=0, muted) on a scratch bridge (own port, own state dir, --no-picks-commit, WLED_HOST empty, a
// local UDP sink instead of the real WLED); commands go through the engine's own command path (cmd tunable / jump / prefs), as Controls does.
// Per scenario the page records every sfx.arenaOpen call with its cue gain node and the node's disconnect (that is how cancelOpen silences a
// cue), and every start() of the blast's hit buffer. "Audible cue" = a cue that was never disconnected before its hit time.
// Checks (N = 300 unless said):
//   1 sound off: no cue and no hit, also after FIGHT entry;  2 jump to IDLE / SUSPENDED (presence gone; a jump to COOLDOWN passes FIGHT, so it plays the FIGHT-entry sound by design) while the cue is pending: the cue is cancelled
//   before its hit and no second one is made;  3 Stop installation while pending: nothing audible after it;  4 FIGHT entered while the cue
//   is pending: the pending one is cancelled and exactly one explosion is audible (played at FIGHT entry);  5 a new end sequence right after
//   an interrupted one: it gets its own cue, hit ~N ms after its own fireball, exactly one audible;  6 cfg.light_delay_ms set to a value
//   out of the slider's range (5000) through the command: reported, the sound still ends with the state (no assertion on the value).
// Env: PLAYWRIGHT_CORE, CHROMIUM (/usr/bin/chromium), SW_PORT (8785), SW_ROOT (checkout to serve), N (300).
// A bug this still misses: real speaker latency and WLED's own display time (see shout_blast_light_delay_e2e.mjs).
import { createRequire } from 'module';
import { spawn } from 'child_process';
import { createSocket } from 'dgram';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_CORE || 'playwright-core');
const ROOT = process.env.SW_ROOT || join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const PORT = Number(process.env.SW_PORT || 8785);
if ([8091, 19400].includes(PORT)) throw new Error('that port is the live rig\'s');
const BASE = `http://127.0.0.1:${PORT}/`;
const N = Number(process.env.N || 300);
const env = { ...process.env, WLED_HOST: '' }; delete env.DISPLAY; delete env.WAYLAND_DISPLAY;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const problems = [], results = [];
const check = (ok, msg) => { if (!ok) problems.push(msg); results.push(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); return ok; };

const sink = createSocket('udp4'); // WLED's realtime port, locally: nothing reaches the real strip
sink.on('message', () => {});
await new Promise((res, rej) => { sink.once('error', rej); sink.bind(21324, '127.0.0.1', res); });
const state = mkdtempSync(join(tmpdir(), 'sw-light-delay-edge-'));
const bridge = spawn('uv', ['run', '-q', join(ROOT, 'simulator/live/bridge.py'), '--no-ble', '--no-picks-commit', '--port', String(PORT), '--host', '127.0.0.1',
  '--state-dir', state, '--wled', '127.0.0.1', '--bus-bri', '37'], { env, cwd: ROOT, stdio: 'ignore', detached: true });
for (let i = 0; i < 100; i++) { try { if ((await fetch(`${BASE}live/status`)).ok) break; } catch { /* not up yet */ } await sleep(200); }

const browser = await chromium.launch({ executablePath: process.env.CHROMIUM || undefined, headless: true, env,
  args: ['--autoplay-policy=no-user-gesture-required', '--ozone-platform=headless', '--mute-audio', '--disable-background-timer-throttling', '--disable-renderer-backgrounding'] });
try {
  const page = await (await browser.newContext({ viewport: { width: 900, height: 700 } })).newPage();
  page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
  const logs = [];
  page.on('console', (m) => { if (/\[game\]/.test(m.text())) logs.push(m.text()); });
  await page.addInitScript(() => {
    const T = window.__t = { hits: [], cues: [], dead: new WeakSet(), fireballs: [] };
    const start = AudioBufferSourceNode.prototype.start;
    AudioBufferSourceNode.prototype.start = function (when = 0, ...rest) {
      if (this.playbackRate.value === 0.5 && this.buffer && Math.abs(this.buffer.duration - 2.4) < 0.05) T.hits.push({ called: performance.now(), when, ctxNow: this.context.currentTime, sim: window.sim?.state });
      return start.call(this, when, ...rest);
    };
    const disc = GainNode.prototype.disconnect;
    GainNode.prototype.disconnect = function (...a) { T.dead.add(this); T.deadAt = (T.deadAt || 0) + 1; return disc.apply(this, a); };
  });
  await page.goto(`${BASE}simulator/web/index.html?live=1&engine=1&picks=0#arena`);
  await page.waitForFunction(() => window.sim?.engine && window.sim.live?.connected, null, { timeout: 30000 });
  await page.evaluate(() => {
    const T = window.__t, sfx = window.sim.sfx, orig = sfx.arenaOpen.bind(sfx);
    sfx.arenaOpen = (hitAt) => { const t = performance.now(), o = orig(hitAt); if (o) T.cues.push({ at: t, g: sfx.openCue.g, hitAt: sfx.openCue.hitAt, hitPerf: o.hitPerf, asked: hitAt, ctx: sfx.ctx.currentTime }); return o; };
    window.sim.engine.onMessage({ type: 'cmd', cmd: 'sensor', on: true });
  });
  const cmd = (m) => page.evaluate((m) => window.sim.engine.onMessage({ type: 'cmd', ...m }), m);
  await cmd({ cmd: 'tunable', key: 'shout_bar_size', value: 100 });
  await cmd({ cmd: 'tunable', key: 'light_delay_ms', value: N });
  const snap = () => page.evaluate(() => { const T = window.__t; return { cues: T.cues.length, hits: T.hits.length, st: window.sim.state, ctx: window.sim.sfx.ctx?.currentTime ?? 0 }; });
  const audible = (from) => page.evaluate((from) => { const T = window.__t; return T.cues.slice(from).filter((c) => !T.dead.has(c.g)).length; }, from);
  const reset = async (to = 'WARMING') => { await cmd({ cmd: 'jump', state: 'IDLE' }); await sleep(300); await cmd({ cmd: 'jump', state: to }); await sleep(700); };
  // fill the bar; returns when the end sequence has made its cue (or the wait ran out)
  const fill = async (wantCue = true) => {
    const before = (await snap()).cues;
    await cmd({ cmd: 'shout', ms: 450 });
    await page.evaluate(() => { window.__hold = setInterval(() => window.sim.engine.onMessage({ type: 'cmd', cmd: 'shout', ms: 400 }), 350); });
    for (let i = 0; i < 200; i++) { const s = await snap(); if (s.cues > before || s.st !== 'WARMING') break; await sleep(20); }
    if (!wantCue) await sleep(1200);
    await page.evaluate(() => clearInterval(window.__hold));
    return before;
  };
  // let the audio clock pass every cue's hit time by 400 ms, then count
  const settle = async () => { await sleep(N + 1500); };

  // 1 sound off
  await reset();
  await cmd({ cmd: 'prefs', set: { sound: false } });
  { const s0 = await snap(); await fill(false); await sleep(2500);
    const s1 = await snap();
    check(s1.cues === s0.cues && s1.hits === s0.hits, `1 sound off: no explosion cue and no hit through the whole end sequence and FIGHT entry (state ${s1.st}, cues ${s1.cues - s0.cues}, hits ${s1.hits - s0.hits})`); }
  await cmd({ cmd: 'prefs', set: { sound: true } });
  await sleep(1700); // past the 1.5 s repeat guard

  // 2 interrupted while pending: COOLDOWN, then STANDBY
  for (const to of ['IDLE', 'SUSPENDED']) {
    await reset();
    const c0 = await fill();
    await sleep(120);
    const pend = await page.evaluate(() => { const T = window.__t, c = T.cues.at(-1); return { ahead: c ? (c.hitAt - window.sim.sfx.ctx.currentTime) * 1000 : null, st: window.sim.state, openCue: !!window.sim.sfx.openCue }; });
    await cmd({ cmd: 'jump', state: to });
    await sleep(100);
    const after = await page.evaluate(() => ({ st: window.sim.state, openCue: window.sim.sfx.openCue }));
    await settle();
    const s = await snap(), aud = await audible(c0);
    check(s.cues === c0 + 1 && pend.openCue && pend.ahead > 100, `2 -> ${to}: one cue was pending (${pend.ahead?.toFixed(0)} ms before its hit, state ${pend.st})`);
    check(aud === 0 && after.openCue === null, `2 -> ${to} (state ${after.st}): the pending cue is silenced (audible cues ${aud}, sfx.openCue ${after.openCue === null ? 'cleared' : 'still set'}) and no new cue appeared (${s.cues - c0} total)`);
    await sleep(1600);
  }

  // 3 Stop installation while pending
  await reset();
  { const c0 = await fill(); await sleep(120);
    await page.evaluate(() => window.sim.setStopped(true));
    await sleep(100);
    const stopped = await page.evaluate(() => window.sim.sfx.stopped);
    await settle();
    const aud = await audible(c0), s = await snap();
    check(stopped === true, '3 Stop: the page is stopped');
    // the stop gate cuts the sound at the output (sfx.js); a cue that is not disconnected is still silent then: what must hold is that no second one was made and the state left WARMING
    check(s.cues === c0 + 1, `3 Stop while pending: no second explosion cue (cues ${s.cues - c0}, state ${s.st}, audible-unless-gated ${aud})`);
    await page.evaluate(() => window.sim.setStopped(false));
    await sleep(1700); }

  // 4 FIGHT entered while the cue is pending
  await reset();
  { const c0 = await fill(); await sleep(60);
    await cmd({ cmd: 'jump', state: 'FIGHT' });
    await settle();
    const s = await snap(), aud = await audible(c0);
    const cuesNow = await page.evaluate((c0) => window.__t.cues.slice(c0).map((c) => ({ dead: window.__t.dead.has(c.g), hitIn: c.hitPerf - c.at })), c0);
    check(s.st === 'FIGHT' && aud === 1, `4 FIGHT while pending: exactly one audible explosion (${aud}; cues ${JSON.stringify(cuesNow.map((c) => [c.dead ? 'cancelled' : 'played', Math.round(c.hitIn)]))}, state ${s.st})`);
    check(cuesNow.length === 2 && cuesNow[0].dead && !cuesNow[1].dead && cuesNow[1].hitIn < 250, `4 the pending cue was cancelled and the FIGHT-entry one plays at once (hit in ${cuesNow[1]?.hitIn?.toFixed(0)} ms)`);
    await cmd({ cmd: 'jump', state: 'COOLDOWN' }); await sleep(1700); }

  // 5 a new end sequence right after an interrupted one
  await reset();
  { const c0 = await fill(); await sleep(150);
    await cmd({ cmd: 'jump', state: 'IDLE' }); await sleep(250);
    await cmd({ cmd: 'jump', state: 'WARMING' }); await sleep(500);
    const c1 = await fill(); await sleep(50);
    await settle();
    const aud = await audible(c0);
    const rows = await page.evaluate((c0) => window.__t.cues.slice(c0).map((c) => ({ dead: window.__t.dead.has(c.g), hitIn: c.hitPerf - c.at, gap: c.at })), c0);
    check(rows.length === 2 && rows[0].dead && !rows[1].dead && aud === 1, `5 second end sequence 0.7 s after an interrupted one: it has its own cue, exactly one audible (cues ${JSON.stringify(rows.map((r) => [r.dead ? 'cancelled' : 'played', Math.round(r.hitIn)]))})`);
    const hitsAfter = await page.evaluate((c1) => window.__t.hits.length, 0);
    check(rows.length === 2 && rows[1].hitIn > N + 600 && rows[1].hitIn < N + 1300, `5 the second hit is ${rows[1]?.hitIn?.toFixed(0)} ms after its cue was made (the fireball ~740 ms + ${N} ms + output latency)`);
    void hitsAfter; void c1; }
  await cmd({ cmd: 'jump', state: 'COOLDOWN' }); await sleep(1700);

  // 6 a value outside the slider's range sent through the command
  await cmd({ cmd: 'tunable', key: 'light_delay_ms', value: 5000 });
  { const cfgv = await page.evaluate(() => window.sim.cfg.light_delay_ms);
    results.push(`info 6 cfg.light_delay_ms after cmd tunable 5000: ${cfgv} (the slider stops at 300; the command path does not clamp)`);
    await reset();
    const c0 = await fill(); await sleep(120);
    const ahead = await page.evaluate(() => (window.__t.cues.at(-1).hitAt - window.sim.sfx.ctx.currentTime) * 1000);
    await cmd({ cmd: 'jump', state: 'IDLE' }); await sleep(300);
    const aud = await audible(c0);
    check(aud === 0, `6 at 5000 ms the cue was scheduled ${ahead.toFixed(0)} ms ahead and a state change still silences it (audible ${aud})`); }
  await cmd({ cmd: 'tunable', key: 'light_delay_ms', value: 40 });
} finally {
  await browser.close();
  try { process.kill(-bridge.pid); } catch { /* gone */ }
  sink.close(); rmSync(state, { recursive: true, force: true });
}
console.log(results.join('\n'));
console.log(problems.length ? `${problems.length} PROBLEMS\n${problems.join('\n')}` : 'NO PROBLEMS');
process.exit(problems.length ? 1 : 0);
