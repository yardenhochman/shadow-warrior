// The held SHOUT button's voice is a Shout sound (Yarden 6.12: "the annoying shout sound is back"): with the Shout sounds channel off
// (the default, and Yarden's setting) a held shout plays NOTHING through the speakers (measured after the Stop gate, sfx.outLevel), the
// shout still reaches the game; with the channel on, the voice plays. The engine runs the same code for a remote's hold ({cmd: 'pad'} -> begin -> earApply).
// Needs your own bridge (never :8091):
//   uv run simulator/live/bridge.py --no-ble --no-picks-commit --port 8772 --host 127.0.0.1 --wled 127.0.0.4
//   LIVE_URL=http://127.0.0.1:8772/ PLAYWRIGHT_CORE=<playwright-core> CHROMIUM=/usr/bin/chromium node simulator/web/test/shout_voice_off_e2e.mjs
// A bug this still misses: a voice that reaches the speakers by another route than the Stop gate (ctx.destination directly).
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_CORE || 'playwright-core');
const BASE = (process.env.LIVE_URL || 'http://127.0.0.1:8772/').replace(/\/?$/, '/');
const env = { ...process.env }; delete env.DISPLAY; delete env.WAYLAND_DISPLAY;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const problems = [], results = [];
const check = (ok, what) => { (ok ? results : problems).push(what); console.log(ok ? 'ok  ' : 'FAIL', what); };
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM || undefined, headless: true, env, args: ['--autoplay-policy=no-user-gesture-required', '--ozone-platform=headless'] });
try {
  const page = await (await browser.newContext({ viewport: { width: 1280, height: 900 } })).newPage();
  page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
  await page.goto(`${BASE}simulator/web/index.html?picks=0`);
  await page.waitForFunction(() => window.sim?.pad && window.sim.sfx, null, { timeout: 20000 });
  await page.evaluate(() => { window.sim.sfx.ensure(); window.sim.setSensor(true); window.sim.skip(1); window.sim.jump('WARMING'); });
  await sleep(300);
  // loudest speaker level over `ms` while a held shout at 60 dB plays, and the shouts the game counted
  const hold = (ms) => page.evaluate(async (ms) => {
    const s = window.sim, n0 = s.game.shouts, h = s.pad.holdStart(60);
    if (!h) return { err: 'holdStart refused' };
    let peak = 0; const t0 = performance.now();
    while (performance.now() - t0 < ms) { await new Promise((r) => setTimeout(r, 20)); if (performance.now() - t0 > 300) peak = Math.max(peak, s.sfx.outLevel() ?? 0); }
    h.end(); await new Promise((r) => setTimeout(r, 900));
    return { peak, shouts: s.game.shouts - n0 };
  }, ms);
  const quiet = await page.evaluate(async () => { let p = 0; for (let i = 0; i < 30; i++) { await new Promise((r) => setTimeout(r, 20)); p = Math.max(p, window.sim.sfx.outLevel() ?? 0); } return p; });
  check(await page.evaluate(() => !window.sim.sfx.isOn('shout')), 'the Shout sounds channel is off by default');
  const off = await hold(1500);
  check(!off.err, `held shout started (${off.err || 'ok'})`);
  check(off.peak <= Math.max(0.002, 2 * quiet), `channel off: the held shout is silent on the speakers (peak ${off.peak.toExponential(1)}, room ${quiet.toExponential(1)})`);
  check(off.shouts > 0, `channel off: the shout still reaches the game (${off.shouts} shouts)`);
  await page.evaluate(() => { window.sim.jump('WARMING'); window.sim.sfx.setMix('shout', { on: true }); });
  await sleep(300);
  const on = await hold(1500);
  check(on.peak > 0.01, `channel on: the held shout plays (peak ${on.peak.toExponential(1)})`);
} finally { await browser.close(); }
console.log(problems.length ? `\n${problems.length} problem(s)` : `\nall ${results.length} checks pass`);
process.exit(problems.length ? 1 : 0);
