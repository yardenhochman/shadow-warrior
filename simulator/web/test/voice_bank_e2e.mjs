// Headless check of the Shout pad's "Recorded voices" picker (js/shout_pad_bank.js), independent of the downloaded bank:
// clip requests are answered by the test (missing = 404, present = a synthesized WAV), so it runs on a fresh checkout.
//  - bank missing: the picker says to run fetch.sh, a press logs why nothing plays, no page errors;
//  - bank present: holding the pad loops the clip into the detector (ShoutDetected at the top of the pad,
//    nothing at the bottom: Y = level); the record names the clip; back to Synth restores the tones.
// Serve the repo root (python3 -m http.server <port> --bind 127.0.0.1, or the bridge), then:
//   SIM_URL=http://127.0.0.1:<port>/simulator/web/index.html PLAYWRIGHT_CORE=... CHROMIUM=... node simulator/web/test/voice_bank_e2e.mjs
import { createRequire } from 'module';
import { mkdirSync } from 'node:fs';
import { ShoutVoice, Bed } from '../js/shout_voice.js';
import { encodeWav } from '../tools/wav.mjs';
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_CORE || 'playwright-core');

const URL = process.env.SIM_URL || 'http://127.0.0.1:8765/simulator/web/index.html';
const env = { ...process.env }; delete env.DISPLAY; delete env.WAYLAND_DISPLAY;
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM || undefined, headless: true, env,
  args: ['--autoplay-policy=no-user-gesture-required', '--ozone-platform=headless'] });
const problems = [], results = [];
const check = (ok, what) => { (ok ? results : problems).push(what); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// a 0.6 s 300 Hz AH at -20 dBFS (the bank's normalised level), as a 48 kHz clip: shorter than a hold, so looping shows
const voice = new ShoutVoice(48000); voice.set({ gate: true, f0: 300, db: -20, tone: 'AH' });
const clipWav = encodeWav(voice.render(new Float32Array(28800)), 48000);

async function open(ctxOpts, clipsPresent) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, ...ctxOpts });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
  await page.route('**/sounds/voice-bank/clips/*.wav', (route) => (clipsPresent
    ? route.fulfill({ status: 200, contentType: 'audio/wav', body: clipWav })
    : route.fulfill({ status: 404, body: 'not found' })));
  await page.goto(`${URL}#shout`);
  await page.waitForFunction(() => window.sim?.pad?.recorded, null, { timeout: 15000 });
  await page.evaluate(() => window.sim.section('shout')); await sleep(300); // the panel is one view with sections (5567424): the pad bank is in the 'shout' one
  return { ctx, page };
}
const note = (page) => page.textContent('#padBankNote');
// the pad is scrolled to the middle of the panel before every press: window.sim.section('shout') leaves the pad's top under the panel's sticky state header
// (STANDBY / Stop installation / FORCE rows, 182 px at 1280x900), so a press at 90 % of the pad's height lands on that header (7.12: product note, not changed)
const padBox = async (page) => { await page.evaluate(() => document.getElementById('padArea').scrollIntoView({ block: 'center' })); await sleep(150); return (await page.$('#padArea')).boundingBox(); };
async function hold(page, yFrac, ms) {
  const box = await padBox(page);
  await page.mouse.move(box.x + box.width / 2, box.y + box.height * (1 - yFrac)); await page.mouse.down();
  await sleep(ms); await page.mouse.up(); await sleep(1500);
  return page.evaluate(() => window.sim.pad.records[0] || null);
}

try {
  // ---- bank not downloaded
  {
    const { ctx, page } = await open({}, false);
    await page.click('.padBank button[data-source="speech"]');
    await page.waitForFunction(() => /fetch\.sh/.test(document.querySelector('#padBankNote').textContent), null, { timeout: 15000 });
    check(/fetch\.sh/.test(await note(page)), `missing bank: note says how to fetch ("${(await note(page)).slice(0, 80)}...")`);
    check(await page.evaluate(() => document.querySelector('#padClip').disabled), 'missing bank: clip picker disabled');
    const before = await page.evaluate(() => window.sim.pad.records.length);
    await hold(page, 0.9, 400);
    check(await page.evaluate(() => window.sim.pad.records.length) === before, 'missing bank: a press records nothing');
    check(await page.evaluate(() => /no recorded clip/.test(document.querySelector('#log').textContent)), 'missing bank: the log says why nothing plays');
    await ctx.close();
  }
  // ---- bank present (clips answered by the test)
  {
    const { ctx, page } = await open({}, true);
    await page.click('.padBank button[data-source="shout"]');
    await page.waitForFunction(() => /shout clips/.test(document.querySelector('#padBankNote').textContent), null, { timeout: 15000 });
    check(!(await page.isVisible('#padTones')), 'recording: synth tones hidden');
    check(/left-right unused/.test(await page.textContent('.padHead .padNote')), 'recording: pad hint says Y = level, X unused');
    const n = await page.evaluate(() => document.querySelectorAll('#padClip option:not([disabled])').length);
    check(n >= 2, `recording: ${n} options (cycle + clips)`);
    const loud = await hold(page, 0.95, 2400);
    check(loud?.clip && loud.clip_class === 'shout' && loud.f0_hz === null, `loud clip record names the clip (${loud?.clip})`);
    check(loud?.detected === true, `loud clip (pad ${loud?.level_dbfs} dB) -> ShoutDetected x${loud?.detections}`);
    check(loud?.held_s >= 2 && loud?.detections >= 5, `held ${loud?.held_s} s on a 0.6 s clip -> ${loud?.detections} detections (it loops while held)`);
    const quiet = await hold(page, 0.02, 1200);
    check(quiet && quiet.detected === false && quiet.level_dbfs < -55, `quiet clip (pad ${quiet?.level_dbfs} dB) -> not detected (${quiet?.reason})`);
    check((await page.textContent('#padRows')).includes('shout:'), 'table row shows the clip');
    mkdirSync('sim-shots', { recursive: true });
    await page.screenshot({ path: 'sim-shots/voice_bank_shout.png' });
    // back to the synth
    await page.click('.padBank button[data-source="synth"]');
    check(await page.isVisible('#padTones'), 'synth: tones visible again');
    check(!(await page.isVisible('#padClip')), 'synth: clip picker hidden');
    const syn = await hold(page, 0.9, 1000);
    check(syn && syn.f0_hz > 0 && !syn.clip, `synth record has f0 ${syn?.f0_hz} Hz again`);
    // local mode readout: the detector's dB above the floor (not the pad's dBFS) and its shout state
    const readout = async (yFrac) => {
      const box = await padBox(page);
      await page.mouse.move(box.x + box.width / 2, box.y + box.height * (1 - yFrac)); await page.mouse.down(); await sleep(900);
      const r = await page.evaluate(() => ({ db: document.getElementById('padDb').textContent, tag: document.getElementById('padShout').textContent, on: document.getElementById('padShout').classList.contains('on'), out: document.getElementById('padOut').textContent }));
      await page.mouse.up(); await sleep(1200);
      return { ...r, n: parseFloat(r.db) };
    };
    const hi = await readout(0.9), mid = await readout(0.45);
    check(hi.n > 40 && hi.on && /counts as a shout/.test(hi.tag) && /dBFS/.test(hi.out), `local readout at the top: detector hears ${hi.db} (${hi.tag}), pad out ${hi.out}`);
    check(mid.n < hi.n - 10 && mid.n > 0, `local readout follows the level: middle ${mid.db} (${mid.tag}) < top ${hi.db}`);
    check(/30 dB above the background/.test(await page.textContent('#padHelp')), 'help text names the 30 dB shout margin');
    // the choice is remembered
    await page.click('.padBank button[data-source="cheer"]');
    await page.reload(); await page.waitForFunction(() => window.sim?.pad?.recorded, null, { timeout: 15000 });
    check(await page.evaluate(() => window.sim.pad.recorded.state.source) === 'cheer', 'source remembered across reloads');
    await ctx.close();
  }
  // ---- phone: no sideways scroll with the picker open
  {
    const { ctx, page } = await open({ viewport: { width: 390, height: 844 } }, true);
    await page.click('.padBank button[data-source="crowd"]');
    await sleep(500);
    check(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), 'phone: no horizontal scroll');
    await ctx.close();
  }
} catch (e) {
  problems.push(`test crashed: ${e.message}`);
}
await browser.close();
for (const r of results) console.log(`ok   ${r}`);
for (const p of problems) console.log(`FAIL ${p}`);
console.log(problems.length ? `${problems.length} PROBLEMS` : 'NO PROBLEMS');
process.exit(problems.length ? 1 : 0);
