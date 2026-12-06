// The SHOUT charging tank as it leaves for the strip (Yarden 6.12): an engine page (?engine=1&picks=0) on its own bridge, the
// SHOUT button held (cmd shout, as a remote's button: real detector, real scoring) from an empty bar until FIGHT starts, for
// storm, inferno and neon_dojo. Checked on the frames the page sends the bridge (after the <= 35 fps per-LED max fold) and on the
// UDP frames the bridge sends the WLED stand-in (after its dither):
//  * below the final stretch (bar < led.shout_flicker_at): the lit part starts at LED 0, every LED under the top one has the
//    same bytes (bar one LED of a folded frame, see below), the top LED is the brightest, everything above it is black, and the lit part never shrinks while shouting;
//  * the final stretch: the whole fill is white, yellow or red (body 230, top 255), every colour shows, they follow each other
//    white -> yellow -> red, each shown for about 125 ms (8 changes a second) - a readable whole-fill alternation;
//  * on the bridge's UDP output the red frames have no green and the yellow ones do;
//  * the full bar: a frame with all 180 LEDs white (>= 250), then the blast fades into FIGHT.
// Writes the frames to $OUT/shout_tank_<preset>.json for brain-rs/led/tools/shout_tank_png.py (time-strip PNG, WLED bus 37).
//   WLED_HOST= uv run simulator/live/bridge.py --no-ble --no-picks-commit --port <free port> --host 127.0.0.1 --wled 127.0.0.71
//   SIM_URL=http://127.0.0.1:<port>/simulator/web/index.html WLED_STANDIN=127.0.0.71 PLAYWRIGHT_CORE=... CHROMIUM=/usr/bin/chromium \
//     OUT=/tmp/x node simulator/web/test/shout_tank_wire.mjs
// A bug this still misses: the controller itself (WLED's power limiter or a slow C3) holding a colour longer than the bridge sends
// it; the strip has to be looked at.
import { createRequire } from 'module';
import { mkdirSync, writeFileSync } from 'fs';
import dgram from 'dgram';
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_CORE || 'playwright-core');
const URL0 = (process.env.SIM_URL || 'http://127.0.0.1:8765/simulator/web/index.html') + '?live=1&engine=1&picks=0#arena';
const OUT = process.env.OUT || '/tmp/shout_tank_wire';
mkdirSync(OUT, { recursive: true });
const env = { ...process.env }; delete env.DISPLAY; delete env.WAYLAND_DISPLAY;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const problems = [], results = [];
const check = (ok, what) => { (ok ? results : problems).push(what); console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); };

// the bridge's UDP output, at the WLED stand-in address (DNRGB: 4, timeout, start hi, start lo, rgb...)
const udp = [];
const sock = dgram.createSocket('udp4');
if (process.env.WLED_STANDIN) {
  sock.on('message', (m) => { if (m[0] === 4 && m.length > 4) udp.push({ t: performance.now(), rgb: Array.from(m.subarray(4)) }); });
  await new Promise((res) => sock.bind(21324, process.env.WLED_STANDIN, res));
}

const px = (f, i) => [f[i * 3], f[i * 3 + 1], f[i * 3 + 2]];
const eq = (a, b) => a[0] === b[0] && a[1] === b[1] && a[2] === b[2];
const sum = (p) => p[0] + p[1] + p[2];
/** Lit LEDs counted from LED 0 (the top lit LED + 1). */
const litOf = (f) => { for (let i = f.length / 3 - 1; i >= 0; i--) if (sum(px(f, i)) > 0) return i + 1; return 0; };
/** The final stretch's colour of a byte triple: 0 white, 1 yellow, 2 red, -1 none. */
const stretchColour = (p) => {
  const [r, g, b] = p, m = Math.max(r, g, b);
  if (m < 200) return -1;
  if (b > 0.85 * m && g > 0.85 * m) return 0;
  if (b < 0.1 * m && g > 0.6 * m && g < 0.95 * m) return 1;
  if (b < 0.1 * m && g < 0.1 * m) return 2;
  return -1;
};

for (const preset of ['storm', 'inferno', 'neon_dojo']) {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM || undefined, headless: true, env,
    args: ['--autoplay-policy=no-user-gesture-required', '--ozone-platform=headless', '--mute-audio', '--disable-background-timer-throttling', '--disable-renderer-backgrounding'] });
  const page = await (await browser.newContext({ viewport: { width: 900, height: 700 } })).newPage();
  page.on('pageerror', (e) => problems.push(`${preset}: pageerror ${e.message}`));
  await page.addInitScript(() => {
    window.__wire = [];
    const send = WebSocket.prototype.send;
    WebSocket.prototype.send = function (d) {
      if (d instanceof Uint8Array && d.length >= 540 && window.__rec) {
        const i = window.sim?.info;
        window.__wire.push({ t: performance.now(), st: window.sim?.state, e: i?.energyPercentage ?? null, rgb: Array.from(d) });
      }
      return send.call(this, d);
    };
  });
  await page.goto(URL0);
  await page.waitForFunction(() => window.sim?.engine && window.sim.live?.connected, null, { timeout: 20000 });
  await page.evaluate(async (preset) => {
    const cmd = (m) => window.sim.engine.onMessage({ type: 'cmd', ...m });
    const { allOn } = await import('./js/controls.js');
    cmd({ cmd: 'controls', state: allOn() });
    cmd({ cmd: 'sensor', on: true });
    cmd({ cmd: 'preset', pin: preset });
    window.sim.jump('WARMING');
  }, preset);
  await page.waitForFunction(() => window.sim.state === 'WARMING', null, { timeout: 5000 });
  await sleep(600);
  const u0 = udp.length;
  const t0 = await page.evaluate(() => { window.__rec = true; return performance.now(); });
  // hold the SHOUT button (a remote's button sends 450 ms, then 400 ms every 350 ms) until the fight starts
  let st = 'WARMING';
  for (let k = 0; k < 120 && st === 'WARMING'; k++) {
    st = await page.evaluate((first) => { window.sim.engine.onMessage({ type: 'cmd', cmd: 'shout', ms: first ? 450 : 400 }); return window.sim.state; }, k === 0);
    await sleep(350);
  }
  await sleep(2000); // the blast and the first FIGHT frames
  const { wire, shown } = await page.evaluate(() => { window.__rec = false; return { wire: window.__wire, shown: window.sim.brainLeds.status().preset }; });
  const out = udp.slice(u0).map((u) => ({ ...u, t: u.t - t0 })); // node's clock is not the page's: only the order is used
  await browser.close();
  writeFileSync(`${OUT}/shout_tank_${preset}.json`, JSON.stringify({ preset, wire: wire.map((f) => ({ ...f, t: f.t - t0 })), udp: out }));

  const shout = wire.filter((f) => f.st === 'WARMING');
  const fight = wire.filter((f) => f.st === 'FIGHT');
  check(shown === preset || fight.length > 0, `${preset}: pinned (${shown}); ${shout.length} SHOUT and ${fight.length} FIGHT frames on the bridge socket`);
  check(shout.length > 30 && fight.length > 10, `${preset}: the button filled the bar and the fight started (${shout.length} SHOUT frames, last bar ${shout.at(-1)?.e?.toFixed(2)})`);
  // ---- below the final stretch
  const lower = shout.filter((f) => f.e != null && f.e < 0.87);
  let lastLit = 0, shrink = 0, bad = [];
  for (const f of lower) {
    const lit = litOf(f.rgb);
    if (lit < lastLit - 1) shrink++;
    lastLit = Math.max(lastLit, lit);
    if (lit < 3) continue;
    const body = px(f.rgb, 0), head = px(f.rgb, lit - 1);
    // the page folds frames it could not send (per-LED max, live.js): over a bar step the last sent frame's head stays lit
    // inside the new body for that one frame. Allowed: at most one such LED, brighter than the body in every channel.
    let one = true, stray = 0;
    for (let i = 1; i < lit - 1; i++) {
      const p = px(f.rgb, i);
      if (eq(p, body)) continue;
      if (++stray > 1 || !p.every((v, c) => v > body[c])) { one = false; break; }
    }
    const top = sum(head) > sum(body) && head.every((v, c) => v >= body[c]);
    if (!one || !top) bad.push(`${f.t.toFixed(0)} ms bar ${f.e.toFixed(2)}: ${one ? '' : 'body not one colour '}${top ? '' : `head ${head} not over body ${body}`}`);
  }
  check(lower.length > 20 && bad.length === 0, `${preset}: below the final stretch every frame is one solid colour with the top LED brightest (${lower.length} frames; ${bad.slice(0, 3).join('; ') || 'none bad'})`);
  check(shrink === 0 && lastLit > 140, `${preset}: the fill only grows while shouting (up to ${lastLit} LEDs; ${shrink} shrinking frames)`);
  // ---- the final stretch: whole-fill alternation
  const stretch = shout.filter((f) => f.e != null && f.e >= 0.885 && f.e < 0.999);
  const cols = [];
  let mixed = 0;
  for (const f of stretch) {
    const lit = litOf(f.rgb), c = stretchColour(px(f.rgb, 0));
    let uni = c >= 0; for (let i = 1; uni && i < lit - 1; i++) uni = stretchColour(px(f.rgb, i)) === c;
    if (!uni) { mixed++; continue; }
    cols.push([c, f.t]);
  }
  // runs of one colour: [colour, frames, first t, last t]
  const runs = [];
  for (const [c, t] of cols) { if (runs.length && runs.at(-1)[0] === c) { runs.at(-1)[1]++; runs.at(-1)[3] = t; } else runs.push([c, 1, t, t]); }
  const order = runs.slice(1).every((r, i) => r[0] === (runs[i][0] + 1) % 3);
  // how long each inner colour could have shown: from the previous colour's last frame to the next colour's first (a page
  // stall shortens a colour's frame count, not this window)
  const inner = runs.slice(1, -1).map((r, i) => Math.round(runs[i + 2][2] - runs[i][3]));
  const med = [...inner].sort((a, b) => a - b)[Math.floor(inner.length / 2)];
  check(stretch.length >= 8 && mixed === 0, `${preset}: in the final stretch every frame is one of white / yellow / red over the whole fill (${stretch.length} frames, ${mixed} not)`);
  check(new Set(cols.map((c) => c[0])).size === 3 && order, `${preset}: white -> yellow -> red in turn (${runs.map((r) => `${'WYR'[r[0]]}${r[1]}`).join(' ')})`);
  check(inner.length > 0 && inner.every((ms) => ms >= 70 && ms <= 260) && med >= 95 && med <= 190, `${preset}: each colour holds about 125 ms on the wire (${inner.join(',')} ms, median ${med}): a readable 8 Hz, not per-frame noise`);
  // ---- on the bridge's UDP output (dithered): red has no green, yellow has some
  if (process.env.WLED_STANDIN) {
    const u = out.filter((f) => f.rgb.length === 540);
    // after the bridge's 0.7 brightness and gamma 2.2: body red 230 -> ~93, yellow 230/184/0 -> ~93/57/0
    const red = u.filter((f) => { const p = px(f.rgb, 5); return p[0] > 60 && p[1] === 0 && p[2] === 0; }).length;
    const yel = u.filter((f) => { const p = px(f.rgb, 5); return p[0] > 60 && p[1] > 30 && p[2] === 0; }).length;
    check(u.length > 50 && red >= 2 && yel >= 2, `${preset}: the bridge's UDP frames carry the red and the yellow apart (${u.length} frames, ${red} red, ${yel} yellow at LED 5)`);
  }
  // ---- the blast at 100 %
  const firstWhite = wire.findIndex((f) => f.rgb.every((v) => v >= 250));
  const after = firstWhite >= 0 ? wire.slice(firstWhite, firstWhite + 50).map((f) => f.rgb.reduce((a, v) => a + v, 0) / f.rgb.length) : [];
  check(firstWhite >= 0 && ['WARMING', 'FIGHT'].includes(wire[firstWhite].st), `${preset}: the full bar blasts all 180 LEDs white (${firstWhite >= 0 ? `${wire[firstWhite].st}, bar ${wire[firstWhite].e?.toFixed(2)}` : 'never'})`);
  check(after.length > 30 && after.at(-1) < 0.5 * after[0], `${preset}: then the blast fades (${after.filter((_, i) => i % 6 === 0).map((v) => v.toFixed(0)).join(' ')})`);
}
sock.close();
console.log(problems.length ? `\nPROBLEMS:\n${problems.join('\n')}` : `\nall ${results.length} checks passed`);
process.exit(problems.length ? 1 : 0);
