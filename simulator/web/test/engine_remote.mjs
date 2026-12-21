// Headless check of the PC engine and remote mode (card 930) against a test bridge:
// - without an engine the old ownership holds: the newest page drives the strip, a click claims it;
// - with the engine (simulator/live/engine.mjs, muted) two remote pages engage remote mode, play no
//   audio and never take the strip (not even on a click);
// - a remote's play, seek, next, pause, Controls toggle and tunable reach the engine; both remotes
//   show the same state; the remotes draw the engine's strip frames;
// - a remote's Shout pad plays on the engine: its detector counts a shout and the SHOUT bar rises, a higher pad
//   gives a higher engine dB, the remote shows that dB, a recorded clip plays, release or a remote closed
//   mid-hold stops the voice within ~1 s, a bad pad command is logged;
// - the page is one view (arena + side panel of <details> sections, no tabs): a remote's Force FIGHT / SHOUT holds the ENGINE's
//   game, is renewed by the page and released by the engine 6 s after a remote that set it went away; Music only is off on a
//   fresh engine and opening the Music section does not isolate;
// - the frames the bridge sends to WLED (counted as UDP packets at a fake WLED) keep the engine's
//   rate while remotes hide, close and connect;
// - when the engine stops, the remotes fall back to local mode and the newest page drives the strip.
// Run (fake WLED on 127.0.0.3, your own port, the engine is started by this test):
//   WLED_HOST= uv run simulator/live/bridge.py --no-ble --port 8767 --host 127.0.0.1 --wled 127.0.0.3
//   LIVE_URL=http://127.0.0.1:8767/ PLAYWRIGHT_CORE=<playwright-core> CHROMIUM=/usr/bin/chromium node simulator/web/test/engine_remote.mjs
// Env: FAKE_WLED (default 127.0.0.3; must be the bridge's --wled), SHOTS (screenshot dir). Exits 1 on any problem.
import { createRequire } from 'module';
import { mkdirSync, mkdtempSync, rmSync } from 'fs';
import { spawn } from 'child_process';
import { tmpdir } from 'os';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import dgram from 'dgram';
const require = createRequire(import.meta.url);
const PW = process.env.PLAYWRIGHT_CORE || 'playwright-core';
const { chromium } = require(PW);

const BASE = (process.env.LIVE_URL || 'http://127.0.0.1:8767/').replace(/\/?$/, '/');
const PAGE = `${BASE}simulator/web/index.html?live=1`;
const OUT = process.env.SHOTS || 'sim-shots'; mkdirSync(OUT, { recursive: true });
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const env = { ...process.env }; delete env.DISPLAY; delete env.WAYLAND_DISPLAY;
const problems = [], results = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const check = (ok, msg) => { if (!ok) problems.push(msg); results.push(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); return ok; };
const status = async () => (await fetch(`${BASE}live/status`)).json();
const engineState = async () => { const r = await fetch(`${BASE}live/engine`); return r.ok ? r.json() : null; };
const until = async (fn, ms = 8000, step = 100) => { const t0 = Date.now(); let v; while (Date.now() - t0 < ms) { try { v = await fn(); if (v) return v; } catch { /* retry */ } await sleep(step); } return v; };

// Fake WLED: count the bridge's DNRGB packets (180 LEDs = one packet per frame).
const udp = dgram.createSocket('udp4');
let packets = 0; udp.on('message', () => { packets++; });
await new Promise((res, rej) => { udp.once('error', rej); udp.bind(21324, process.env.FAKE_WLED || '127.0.0.3', res); });
/** WLED frames per second over `ms`, while `during()` runs. */
const wledFps = async (ms, during) => { const p0 = packets, t0 = Date.now(); await Promise.all([sleep(ms), during?.()]); return (packets - p0) / ((Date.now() - t0) / 1000); };

const browser = await chromium.launch({ executablePath: process.env.CHROMIUM || undefined, headless: true, env, args: ['--ozone-platform=headless', '--autoplay-policy=no-user-gesture-required', '--mute-audio'] });
const open = async (url, w = 1280, h = 860, tag = 'page') => {
  const page = await (await browser.newContext({ viewport: { width: w, height: h } })).newPage();
  // A 409 is GET /live/threshold under --no-ble (the Shout section asks for the bag threshold): expected here.
  page.on('console', (m) => { if (m.type() === 'error' && !/status of 409/.test(m.text())) problems.push(`[${tag}] console.error: ${m.text()}`); });
  page.on('pageerror', (e) => problems.push(`[${tag}] pageerror: ${e.message}`));
  await page.goto(url);
  await page.waitForFunction(() => window.sim?.live?.connected && window.sim.live.status, null, { timeout: 10000 });
  return page;
};
/** Open (or close) a side-panel section: <details id="sec-<name>">. */
const sec = (page, name, open = true) => page.evaluate(([n, o]) => { document.getElementById(`sec-${n}`).open = o; }, [name, open]);
const owner = (p) => p.evaluate(() => window.sim.live.status?.owner);
let engine = null, profile = null;

try {
  check(!(await status()).engine.connected, 'no engine connected at the start (stop any engine on this bridge first)');

  // ---- 1. no engine: the old ownership
  const a = await open(PAGE, 1280, 860, 'a');
  const b = await open(PAGE, 1280, 860, 'b');
  await sleep(600);
  check(await owner(b) === true && await owner(a) === false, 'no engine: the newest page drives the strip');
  check(await a.evaluate(() => !window.sim.remote.active && document.getElementById('remoteTag').hidden), 'no engine: no remote mode, no remote tag');
  const fpsA = await wledFps(2000);
  check(fpsA >= 25, `no engine: frames to WLED ${fpsA.toFixed(1)}/s from the newest page`);
  await a.mouse.click(5, 5);
  check(await until(async () => (await owner(a)) === true && (await owner(b)) === false, 3000), 'no engine: a click on the older page takes the strip');
  await a.context().close(); await b.context().close();

  // ---- 2. engine + two remotes
  profile = mkdtempSync(join(tmpdir(), 'sw-engine-test-'));
  engine = spawn(process.execPath, [join(ROOT, 'simulator/live/engine.mjs'), '--url', BASE.replace(/\/$/, ''), '--mute', '--profile', profile],
    { env: { ...env, PLAYWRIGHT_CORE: PW, SW_ENGINE_PICKS: '0' }, stdio: ['ignore', 'pipe', 'pipe'] });
  const elog = []; engine.stdout.on('data', (d) => elog.push(String(d))); engine.stderr.on('data', (d) => elog.push(String(d)));
  const es0 = await until(async () => { const s = await engineState(); return s?.tracks?.length ? s : null; }, 20000);
  if (!check(!!es0, `engine up with ${es0?.tracks?.length} tracks`)) throw new Error(`engine did not start:\n${elog.join('')}`);
  check(es0.music.musicOnly === false && !es0.music.isolated && !es0.music.playing && es0.force === null, 'engine starts with Music only off, no force and nothing playing');
  check((await status()).engine.owns_strip, 'the engine owns the strip');

  const r1 = await open(`${PAGE}&focus=music`, 1280, 860, 'r1');
  const r2 = await open(`${PAGE}&focus=music`, 390, 844, 'r2');
  for (const [p, n] of [[r1, 'r1'], [r2, 'r2']]) {
    check(await until(() => p.evaluate(() => window.sim.remote?.active), 5000), `${n}: remote mode engaged`);
    check(await p.evaluate(() => document.getElementById('remoteTag').textContent) === 'Remote: PC engine', `${n}: tag says Remote: PC engine`);
  }
  await r1.mouse.click(5, 5); await r2.mouse.click(5, 5); await r1.keyboard.press('Shift');
  await sleep(500);
  const st1 = await status();
  check(st1.engine.owns_strip && await owner(r1) === false && await owner(r2) === false, 'a click or key on a remote does not move the strip off the engine');

  await sec(r1, 'music'); await sec(r2, 'music'); await sleep(500);
  // play track 3 from r1's song list
  await r1.click('#songList .songBtn[data-idx="2"]');
  const playing = await until(async () => { const s = await engineState(); return s.music.idx === 2 && s.music.playing && !s.music.paused && s.music.t > 0.5 ? s : null; }, 8000);
  check(!!playing, `r1 play track 3 -> engine plays ${playing?.music?.file} (t ${playing?.music?.t?.toFixed(1)})`);
  // seek on r1's seek bar
  await r1.evaluate(() => { const s = document.getElementById('musicSeek'); s.value = '60'; s.dispatchEvent(new Event('input')); s.dispatchEvent(new Event('change')); });
  const sought = await until(async () => { const s = await engineState(); return s.music.t >= 59.5 && s.music.t < 64 ? s : null; }, 4000);
  check(!!sought, `r1 seek 60 s -> engine at ${sought?.music?.t?.toFixed(1)} s`);
  // next on r2 (phone size)
  await r2.click('#musicView button[aria-label="Next song"]');
  const nexted = await until(async () => { const s = await engineState(); return s.music.idx === 3 && s.music.playing ? s : null; }, 4000);
  check(!!nexted, `r2 next -> engine on track ${nexted?.music?.idx + 1} ${nexted?.music?.file}`);
  // both remotes show the same song and play state
  await sleep(700);
  const view = (p) => p.evaluate(() => ({ idx: window.sim.playlist.idx, title: document.querySelector('#musicView .deckTitle').textContent, play: document.getElementById('musicPlay').getAttribute('aria-label'), t: window.sim.remote.clock().t }));
  const v1 = await view(r1), v2 = await view(r2);
  check(v1.idx === 3 && v1.title === v2.title && v1.play === 'Pause' && v2.play === 'Pause' && Math.abs(v1.t - v2.t) < 1, `both remotes show "${v1.title}" / "${v2.title}", ${v1.play}/${v2.play}, t ${v1.t.toFixed(1)}/${v2.t.toFixed(1)}`);
  // remotes make no sound and draw the engine's frames
  const quiet = await r1.evaluate(() => ({ paused: window.sim.playlist.audio.paused, ctx: window.sim.sfx.ctx?.state ?? 'none', frames: window.sim.remote.frames, lit: window.sim.rig.cols.reduce((n, c) => n + c.filter((x) => x > 0.05).length, 0) }));
  check(quiet.paused && quiet.ctx !== 'running', `r1 plays no audio (audio paused, AudioContext ${quiet.ctx})`);
  check(quiet.frames > 20, `r1 received ${quiet.frames} engine frames (${quiet.lit} lit channels)`);
  await r2.screenshot({ path: `${OUT}/remote-phone-playing.png` });
  // strip layout: the engine's (default one column over the whole strip); a remote shows that one column on every
  // column; a remote's change goes to the engine, which writes the strip
  check((await engineState()).strip?.layout === 'one', `engine strip layout defaults to one column (${(await engineState()).strip?.layout})`);
  const same = () => r1.evaluate(() => { const c = window.sim.rig.cols; return c.length === 4 && window.sim.rig.n === 180 && c.every((x) => x.every((v, i) => v === c[0][i])); });
  check(await until(same, 2000), 'r1 shows the one-column strip frame on every column (180 LEDs each)');
  await r2.selectOption('#liveLayout', 'four');
  check(await until(async () => (await engineState()).strip.layout === 'four', 3000), 'r2 Strip layout 4 columns -> engine');
  check(await until(() => r1.evaluate(() => document.getElementById('liveLayout').value === 'four' && window.sim.rig.n === 45), 3000), 'r1 follows: 4 columns of 45 LEDs');
  await r2.selectOption('#liveLayout', 'one');
  check(await until(async () => (await engineState()).strip.layout === 'one', 3000), 'r2 Strip layout one column -> engine');
  // pause from r1's mini player / deck button
  await r1.click('#musicPlay');
  const paused = await until(async () => { const s = await engineState(); return s.music.paused ? s : null; }, 3000);
  check(!!paused, 'r1 pause -> engine paused');
  // Controls toggle and a tunable from r2
  await sec(r2, 'controls');
  await r2.evaluate(() => { const cb = document.querySelector('.ctlItem[data-id="light.drums"] input[type=checkbox]'); cb.click(); });
  check(await until(async () => (await engineState()).ctl['light.drums'] === false, 3000), 'r2 Controls: light.drums off -> engine');
  await r2.evaluate(() => { const cb = document.querySelector('.ctlItem[data-id="light.drums"] input[type=checkbox]'); cb.click(); });
  check(await until(async () => (await engineState()).ctl['light.drums'] === true, 3000), 'r2 Controls: light.drums back on -> engine');
  const bd0 = (await engineState()).cfg.beat_dance;
  await r2.evaluate(() => { const r = document.getElementById('t_beat_dance'); r.value = '4'; r.dispatchEvent(new Event('input')); });
  check(await until(async () => (await engineState()).cfg.beat_dance === 4, 3000), `r2 tunable beat_dance ${bd0} -> 4 (flash) reaches the engine`);
  check(await until(() => r1.evaluate(() => window.sim.cfg.beat_dance === 4), 3000), 'r1 shows the new beat_dance');
  // mix (5) and its balance slider (Controls -> Music) from a remote
  await r2.evaluate(() => { const r = document.getElementById('t_beat_dance'); r.value = '5'; r.dispatchEvent(new Event('input')); });
  const fm0 = (await engineState()).cfg.beat_flash_mix;
  await r2.evaluate(() => { const r = document.getElementById('t_beat_flash_mix'); r.value = '0.8'; r.dispatchEvent(new Event('input')); });
  check(await until(async () => { const c = (await engineState()).cfg; return c.beat_dance === 5 && Math.abs(c.beat_flash_mix - 0.8) < 1e-6; }, 3000), `r2 beat_dance 5 (mix) and Mix: swell vs wave ${fm0} -> 0.8 reach the engine`);
  await r2.evaluate((v) => { const r = document.getElementById('t_beat_flash_mix'); r.value = String(v); r.dispatchEvent(new Event('input')); }, fm0);
  // smooth (6, Yarden 5.12) and its Smoothness slider
  const sm0 = (await engineState()).cfg.beat_smooth;
  await r2.evaluate(() => { for (const [id, v] of [['t_beat_dance', '6'], ['t_beat_smooth', '0.9']]) { const r = document.getElementById(id); r.value = v; r.dispatchEvent(new Event('input')); } });
  check(await until(async () => { const c = (await engineState()).cfg; return c.beat_dance === 6 && Math.abs(c.beat_smooth - 0.9) < 1e-6; }, 3000), `r2 beat_dance 6 (smooth) and Smoothness ${sm0} -> 0.9 reach the engine`);
  check(await until(() => r1.evaluate(() => window.sim.brainLeds.beat.s.smooth === true && Math.abs(window.sim.brainLeds.beat.s.smoothness - 0.9) < 1e-6), 3000), 'r1 draws the smooth mode with the new smoothness');
  await r2.evaluate((v) => { const r = document.getElementById('t_beat_smooth'); r.value = String(v); r.dispatchEvent(new Event('input')); }, sm0);
  await r2.evaluate((v) => { const r = document.getElementById('t_beat_dance'); r.value = String(v); r.dispatchEvent(new Event('input')); }, bd0);
  await until(async () => (await engineState()).cfg.beat_dance === bd0, 3000);
  // Music only is an explicit switch: both remotes have the Music section open and a song plays, nothing is isolated
  check(await until(async () => { const m = (await engineState()).music; return !m.musicOnly && !m.isolated; }, 3000), 'both remotes on the Music section: the engine is not in Music only');
  // A remote's Force FIGHT holds the ENGINE's game: one fight, not a re-jump every 2.5 s
  // (Meta 4.12: a remote compared its own idle state machine, so every 2.5 s it restarted the
  // engine's fight and the LED preset changed each time).
  await r2.click('#forceRow .forceBtn[data-force="FIGHT"]');
  check(await until(async () => { const s = await engineState(); return s.arena.currentState === 'FIGHT' && s.force?.target === 'FIGHT'; }, 4000), 'r2 Force FIGHT -> engine in FIGHT, force set');
  const s0 = (await engineState()).arena;
  await sleep(7000);
  const es1 = await engineState(), s1 = es1.arena;
  check(s1.currentState === 'FIGHT' && s1.sessions === s0.sessions && s1.timeInStateSec > s0.timeInStateSec + 5 && es1.force?.target === 'FIGHT',
    `forced fight runs on and the page renews the force: sessions ${s0.sessions} -> ${s1.sessions}, ${s0.timeInStateSec.toFixed(1)} s -> ${s1.timeInStateSec.toFixed(1)} s in FIGHT`);
  check(await r2.evaluate(() => document.getElementById('ehState').textContent) === 'FIGHT' && await r2.evaluate(() => !document.getElementById('forceBanner').hidden), 'r2 header shows the engine state FIGHT and the force banner');
  await r2.click('#forceExit');
  check(await until(async () => (await engineState()).force === null, 3000), 'r2 Stop forcing -> engine force off');
  // a remote that sets Force and dies: the engine's 6 s lease ends it, the game runs on by itself
  const r6 = await open(`${PAGE}`, 390, 844, 'r6');
  await until(() => r6.evaluate(() => window.sim.remote?.active), 5000);
  await r6.click('#forceRow .forceBtn[data-force="FIGHT"]');
  check(await until(async () => (await engineState()).force?.target === 'FIGHT', 3000), 'r6 Force FIGHT -> engine forced');
  const tDead = Date.now();
  await r6.context().close();
  const freed = await until(async () => (await engineState()).force === null, 10000, 100);
  check(!!freed && Date.now() - tDead < 9000, `the forcing remote closed: the engine's force is off after ${Date.now() - tDead} ms (lease 6 s)`);
  check(/\[force\] FIGHT: no renewal/.test(elog.join('')), 'the engine log notes the lapsed force lease');
  const s2a = (await engineState()).arena; await sleep(1500); const s2b = (await engineState()).arena;
  check(s2b.timeInStateSec !== s2a.timeInStateSec || s2b.currentState !== s2a.currentState, `the game runs on after the lease ended (${s2a.currentState} ${s2a.timeInStateSec.toFixed(1)} s -> ${s2b.currentState} ${s2b.timeInStateSec.toFixed(1)} s)`);
  // resume, so the strip is busy while remotes come and go. The button toggles, and the forced FIGHT above may have started the game's fight
  // track (the arena owns the music, a80fccf): click only while the engine is not playing, else the click pauses it.
  const m0 = (await engineState()).music;
  if (!(m0.playing && !m0.paused)) await r1.click('#musicPlay');
  check(await until(async () => { const s = await engineState(); return s.music.playing && !s.music.paused; }, 3000), `r1 resume -> engine plays again (${m0.playing && !m0.paused ? 'already playing the fight track' : 'clicked Play'})`);

  // ---- 2b. the Shout pad on a remote shouts through the ENGINE (Yarden 4.12: the remote's pad made no sound
  // and its readout was the pad's own dBFS): the engine plays the voice, its detector hears it, the SHOUT bar
  // rises, the remote shows the engine's dB above the floor; release or a closed remote stops the voice.
  await r1.click('#musicPlay'); // pause: no music under the pad shouts
  await until(async () => (await engineState()).music.paused, 3000);
  await sec(r1, 'shout');
  // the engine header is sticky inside the panel (taller still with a force banner on): scroll the pad clear below it
  const padBox = async (p) => {
    const el = p.locator('#padArea'); await el.scrollIntoViewIfNeeded();
    await p.evaluate(() => { const side = document.getElementById('side'), head = document.getElementById('engHead').getBoundingClientRect(), pad = document.getElementById('padArea').getBoundingClientRect(); if (pad.top < head.bottom + 6) side.scrollTop -= head.bottom + 6 - pad.top; });
    await sleep(150);
    return el.boundingBox();
  };
  const padAt = (b, x, y) => [b.x + b.width * x, b.y + b.height * (1 - y)];
  /** Hold r1's pad at (x, y) for `ms`; samples the engine's pad state and the remote's readout meanwhile. */
  const padHold = async (p, x, y, ms) => {
    const b = await padBox(p); const [px, py] = padAt(b, x, y);
    await p.mouse.move(px, py); await p.mouse.down();
    const t0 = Date.now(), seen = [];
    while (Date.now() - t0 < ms) {
      const [es, shown] = await Promise.all([engineState(), p.evaluate(() => document.getElementById('padDb').textContent)]);
      seen.push({ t: Date.now() - t0, pad: es.pad ?? null, energy: es.arena.shoutEnergy ?? 0, state: es.arena.currentState, shown });
      await sleep(120);
    }
    return seen;
  };
  const late = (seen) => seen.filter((s) => s.t > 700);
  const median = (xs) => { const v = xs.filter(Number.isFinite).sort((m, n) => m - n); return v.length ? v[v.length >> 1] : NaN; };
  // the SHOUT bar only fills in WARMING: keep the engine there (Force SHOUT on a remote; the page renews it)
  try {
    await r1.evaluate(() => { window.sim.force.set('WARMING'); window.sim.jump('WARMING'); });
    check(await until(async () => (await engineState()).force?.target === 'WARMING', 3000), 'r1 Force SHOUT -> engine force WARMING');
    check(await until(async () => (await engineState()).arena.currentState === 'WARMING', 4000), 'engine in WARMING for the pad test');
    await sleep(800);
    const e0 = (await engineState()).arena.shoutEnergy ?? 0;
    const loud = await padHold(r1, 0.55, 0.92, 1800);
    const peakE = Math.max(...loud.map((s) => s.energy)), fight = loud.some((s) => s.state === 'FIGHT');
    const loudPad = late(loud).map((s) => s.pad).filter(Boolean);
    check(loudPad.some((s) => s.shouty || s.detections > 0), `remote pad hold (top) -> the engine's detector counts a shout (${loudPad.length} pad states, detections ${Math.max(0, ...loudPad.map((s) => s.detections ?? 0))}; last ${JSON.stringify(loudPad.at(-1))})`);
    check(peakE > e0 + 1 || fight, `remote pad hold -> engine SHOUT bar ${e0.toFixed(1)} -> ${peakE.toFixed(1)}${fight ? ' (filled: FIGHT)' : ''}`);
    const loudDb = median(late(loud).map((s) => s.pad?.above));
    const shownLoud = late(loud).map((s) => s.shown);
    await r1.mouse.up();
    // release: the engine's voice stops within ~1 s
    const tRel = Date.now();
    const stopped = await until(async () => { const pd = (await engineState()).pad; return pd && !pd.on ? pd : null; }, 2500, 50);
    check(!!stopped && Date.now() - tRel < 1200, `release -> engine voice off after ${Date.now() - tRel} ms`);
    const silent = await until(async () => { const pd = (await engineState()).pad; return pd && !pd.on && pd.above != null && pd.above < 15 ? pd : null; }, 2000, 50);
    check(!!silent && Date.now() - tRel < 1300, `release -> the engine's detector hears the voice end (${silent?.above} dB above floor after ${Date.now() - tRel} ms)`);
    const r1Audio = await r1.evaluate(() => ({ ctx: window.sim.sfx.ctx?.state ?? 'none', padEngine: !!window.sim.pad.engine }));
    check(r1Audio.ctx !== 'running' && !r1Audio.padEngine, `r1 played the pad nowhere itself (AudioContext ${r1Audio.ctx}, pad audio graph ${r1Audio.padEngine ? 'built' : 'never built'})`);
    await r1.evaluate(() => window.sim.remote.cmd({ cmd: 'pad', id: 'bad', on: true, db: 'loud' }));
    check(await until(() => /command pad (from page \S+ )?failed: pad: bad db loud/.test(elog.join('')), 2000), 'a bad pad command is logged by the engine');
    await sleep(600);
    await r1.evaluate(() => window.sim.jump('WARMING'));
    const quiet = await padHold(r1, 0.55, 0.45, 1600);
    await r1.mouse.up();
    const quietDb = median(late(quiet).map((s) => s.pad?.above));
    check(loudDb > quietDb + 10, `higher pad level -> higher engine dB above floor: top ${loudDb?.toFixed?.(1)} dB, middle ${quietDb?.toFixed?.(1)} dB`);
    // the remote's readout is the engine's number, not a constant
    const shownQuiet = late(quiet).map((s) => s.shown);
    const num = (s) => parseFloat(String(s).replace(/[^\d.+-]/g, ''));
    const matches = late(loud).filter((s) => s.pad && Math.abs(num(s.shown) - s.pad.above) <= 6).length;
    check(matches >= late(loud).length / 2 && median(shownLoud.map(num)) > median(shownQuiet.map(num)) + 10,
      `r1 shows the engine's dB: loud "${shownLoud.at(-1)}", middle "${shownQuiet.at(-1)}", engine ${loudDb?.toFixed?.(1)} / ${quietDb?.toFixed?.(1)} (${matches}/${late(loud).length} within 6 dB)`);
    // a recorded clip in "Recorded voices" mode plays on the engine
    await r1.click('.padBank button[data-source="shout"]');
    await until(() => r1.evaluate(() => !document.getElementById('padClip').disabled && !!document.getElementById('padClip').value), 8000);
    await sleep(500);
    const clip = await padHold(r1, 0.5, 0.95, 1600);
    await r1.mouse.up();
    const clipPad = late(clip).map((s) => s.pad).filter(Boolean);
    check(clipPad.some((s) => s.clip && /^shout_/.test(s.clip)) && median(clipPad.map((s) => s.above)) > 20,
      `recorded voice: the engine plays ${clipPad.find((s) => s.clip)?.clip} at ${median(clipPad.map((s) => s.above)).toFixed?.(1)} dB above floor`);
    await r1.click('.padBank button[data-source="synth"]');
    // the loudness demo buttons (js/shout_demo.js): a remote's tap plays a ~3 s shout on the engine at the target level
    const demoFor = async (kind) => {
      const eStart = (await engineState()).arena.shoutEnergy ?? 0;
      await r1.click(`#padDemo .demoBtn[data-demo="${kind}"]`);
      const seenOn = await until(async () => (await engineState()).pad?.on, 3000, 50);
      let eMax = 0; // the bar drains again after the shout (0.7 s grace, 200 pts/s): judge it by its peak
      const res = await until(async () => { const es = await engineState(); eMax = Math.max(eMax, es.arena.shoutEnergy ?? 0); const d = es.pad?.demo; return d && !d.running && d.result ? d : null; }, 8000, 100);
      await until(() => r1.evaluate(() => /Measured|did not count/.test(document.querySelector('#padDemo .demoOut').textContent)), 4000, 100);
      const shownText = await r1.evaluate(() => document.querySelector('#padDemo .demoOut').textContent);
      return { eStart, seenOn, res, shownText, eEnd: eMax };
    };
    const demos = {};
    for (const kind of ['counts', 'average', 'strong']) {
      await sleep(1700); // the bar drains between demos (0.7 s grace, then 200 pts/s)
      demos[kind] = await demoFor(kind);
      const d = demos[kind], st = d.res?.result?.stats;
      check(!!d.seenOn && !!st?.counted, `demo ${kind}: the engine played a shout (voice on ${!!d.seenOn}) and its detector counted it (${st?.detections} detections)`);
      check(!!st && Math.abs(st.db - d.res.target) <= 2.5, `demo ${kind}: measured ${st?.db?.toFixed?.(1)} dB above floor, aimed at ${d.res?.target} dB`);
      check(d.eEnd > d.eStart + 5 || (await engineState()).arena.currentState !== 'WARMING', `demo ${kind}: the SHOUT bar reacted for real (${d.eStart.toFixed(0)} -> ${d.eEnd.toFixed(0)}, +${st?.points?.toFixed?.(0)} pts reported)`);
      check(new RegExp(`Measured ${st?.db?.toFixed?.(1)} dB`).test(d.shownText) && /pts\/s/.test(d.shownText) && /full bar in/.test(d.shownText), `demo ${kind}: the remote's readout shows the measured dB and the fill rate (${d.shownText.slice(0, 90)}...)`);
    }
    // counts and average aim only 1 dB apart (margin + 2 vs strong-ref + 3), inside the measurement noise: judge them by their aimed levels and allow 1 dB of noise in the measured ones
    const dbOf = (k) => demos[k].res?.result?.stats?.db, aim = (k) => demos[k].res?.target;
    check(aim('counts') <= aim('average') && dbOf('counts') < dbOf('average') + 1 && dbOf('average') < dbOf('strong'), `demo levels rise: just counts < average < strong (aimed ${aim('counts')} / ${aim('average')} / ${aim('strong')}, measured ${dbOf('counts')?.toFixed?.(1)} / ${dbOf('average')?.toFixed?.(1)} / ${dbOf('strong')?.toFixed?.(1)})`);
    check(demos.average.res?.result?.stats?.secs_to_fill > 14 && demos.average.res?.result?.stats?.secs_to_fill < 24 && demos.strong.res?.result?.stats?.secs_to_fill < 12, `average fills in 14-24 s (about 19 s with Yarden's difficulty since 6.12, config.js shout_bar_size: 'about 19.9 s of continuous normal shouting'; the bounds were 6-10.5 s / 5.6 s for the old curve; ${demos.average.res?.result?.stats?.secs_to_fill?.toFixed?.(1)}), strong under 12 s (${demos.strong.res?.result?.stats?.secs_to_fill?.toFixed?.(1)})`);
    await r1.evaluate(() => window.sim.remote.cmd({ cmd: 'padDemo', kind: 'loud' }));
    check(await until(() => /command padDemo (from page \S+ )?failed: bad demo loud/.test(elog.join('')), 2000), 'a bad demo kind is logged by the engine');
    // the Shout section's loudness slider on a remote reaches the engine, and its readout shows the fill rate
    await r1.evaluate(() => { const e = document.getElementById('shoutLoud'); e.value = 58; e.dispatchEvent(new Event('input')); });
    check(!!await until(async () => (await engineState()).cfg?.synth_shout_db === 58, 3000, 100), 'a remote\'s shout loudness slider sets synth_shout_db on the engine');
    const rateTxt = await r1.textContent('#shoutLoudRate');
    check(/pts\/s, bar full in/.test(rateTxt), `the remote's slider readout shows the fill rate ("${rateTxt}")`);
    await r1.evaluate(() => { const e = document.getElementById('shoutLoud'); e.value = 45; e.dispatchEvent(new Event('input')); });
    // presence from a remote: Force off first (a forced SHOUT would hold the engine in WARMING); sensor off drops WARMING at once; a jump to IDLE keeps the engine in IDLE
    await r1.evaluate(() => window.sim.force.set(null));
    check(await until(async () => (await engineState()).force === null, 3000), 'r1 Force off -> engine force off');
    await r1.evaluate(() => window.sim.remote.cmd({ cmd: 'sensor', on: true }));
    await sleep(600);
    await r1.evaluate(() => window.sim.remote.cmd({ cmd: 'sensor', on: false }));
    check(await until(async () => ['SUSPENDED'].includes((await engineState()).arena.currentState), 3000, 100), 'remote sensor off -> the engine leaves WARMING for SUSPENDED at once');
    await r1.evaluate(() => { window.sim.remote.cmd({ cmd: 'sensor', on: true }); });
    await until(async () => (await engineState()).arena.currentState === 'WARMING', 4000, 100);
    await r1.evaluate(() => window.sim.remote.cmd({ cmd: 'jump', state: 'IDLE' }));
    await sleep(2500);
    check((await engineState()).arena.currentState === 'IDLE', 'remote jump to IDLE: the engine stays in IDLE (sensor off, presence cleared)');
    await r1.evaluate(() => { window.sim.remote.cmd({ cmd: 'sensor', on: true }); window.sim.force.set('WARMING'); });
    await until(async () => (await engineState()).arena.currentState === 'WARMING', 5000, 100);
    // a remote that closes mid-hold: the engine stops the voice by itself
    const r5 = await open(`${PAGE}&focus=shout`, 390, 844, 'r5');
    await until(() => r5.evaluate(() => window.sim.remote?.active), 5000);
    await sec(r5, 'shout');
    await sleep(600);
    const b5 = await padBox(r5); const [x5, y5] = padAt(b5, 0.5, 0.9);
    const hit5 = await r5.evaluate(([x, y]) => { const e = document.elementFromPoint(x, y); return e ? (e.id || e.className || e.tagName) : null; }, [x5, y5]);
    check(hit5 === 'padArea', `r5 pad point is not covered by the sticky header (hit ${hit5})`);
    await r5.mouse.move(x5, y5); await r5.mouse.down();
    check(!!await until(async () => (await engineState()).pad?.on, 3000, 50), 'r5 (phone) pad hold -> engine voice on');
    const tClose = Date.now();
    await r5.context().close();
    const lost = await until(async () => { const pd = (await engineState()).pad; return pd && !pd.on ? pd : null; }, 3000, 50);
    check(!!lost && Date.now() - tClose < 1300, `r5 closed mid-hold -> engine voice off after ${Date.now() - tClose} ms`);
    check(await until(() => /pad.*(no update|lost)/i.test(elog.join('')), 2000), 'the engine log notes the lost pad remote');
  } finally { /* the force is released below */ }
  await r1.evaluate(() => window.sim.force.set(null));
  await r1.click('#musicPlay'); // resume, so the strip is busy while remotes come and go

  // ---- 3. WLED frames keep flowing while remotes hide, close and connect
  const base = await wledFps(2000);
  check(base >= 25, `engine frames to WLED: ${base.toFixed(1)}/s`);
  const churn = await wledFps(6000, async () => {
    await r1.evaluate(() => { Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true }); Object.defineProperty(document, 'hidden', { value: true, configurable: true }); document.dispatchEvent(new Event('visibilitychange')); });
    await sleep(800);
    await r2.context().close();
    await sleep(800);
    const r3 = await open(`${PAGE}&focus=music`, 800, 700, 'r3'); await sleep(1200);
    await r3.context().close();
  });
  check(churn >= base * 0.85 && churn >= 25, `frames to WLED while a remote hides, one closes, one comes and goes: ${churn.toFixed(1)}/s (before ${base.toFixed(1)}/s)`);
  check((await status()).engine.owns_strip, 'the engine still owns the strip after the churn');
  const s2 = await status();
  check(s2.engine.cmd_errors === 0, `bridge relayed ${s2.engine.cmds} commands, ${s2.engine.cmd_errors} errors`);

  // ---- 4. engine lost: remotes fall back to local mode, the newest page drives the strip
  const r4 = await open(`${PAGE}&focus=music`, 1280, 860, 'r4');
  await until(() => r4.evaluate(() => window.sim.remote.active), 4000);
  engine.kill('SIGTERM');
  await new Promise((r) => engine.once('exit', r)); engine = null;
  check(await until(() => r4.evaluate(() => !window.sim.remote.active), 5000), 'engine stopped: r4 back in local mode');
  check(/lost/.test(await r4.evaluate(() => document.getElementById('remoteTag').textContent)), 'r4 tag notes the engine is lost');
  check(await until(async () => (await owner(r4)) === true, 3000), 'engine lost: the newest page drives the strip');
  const after = await wledFps(2000);
  check(after >= 25, `after the engine: frames to WLED ${after.toFixed(1)}/s from r4`);
  await r4.screenshot({ path: `${OUT}/remote-engine-lost.png` });
  await r1.context().close(); await r4.context().close();
} catch (e) {
  problems.push(`exception: ${e.stack || e}`);
} finally {
  if (engine) { engine.kill('SIGTERM'); await new Promise((r) => engine.once('exit', r)); }
  if (profile) rmSync(profile, { recursive: true, force: true });
  await browser.close(); udp.close();
}
console.log(results.join('\n'));
if (problems.length) { console.log('\nPROBLEMS:\n' + problems.join('\n')); process.exit(1); }
console.log('\nall engine / remote checks passed');
