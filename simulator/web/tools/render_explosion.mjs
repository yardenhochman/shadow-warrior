// Renders the simulator's explosion (the fight-start sound 'blast', sound-lab/js/fightstart.js) offline into the WAV the brain
// embeds (brain-rs/assets/explosion.wav, services/explosion.rs): the station plays the same sound as the simulator when the
// SHOUT bar fills. Offline render in headless Chromium (OfflineAudioContext): nothing is played on any speaker.
// The 'open' mixer channel at 100 % is the 'loud' path (past the 0.7 master), so the render is what the sim sends out.
// Run from the repo root:
//   PLAYWRIGHT_CORE=<playwright-core> CHROMIUM=<chromium or headless shell> node simulator/web/tools/render_explosion.mjs [out.wav]
import { createRequire } from 'module';
import { createServer } from 'http';
import { readFileSync, writeFileSync } from 'fs';
import { join, dirname, extname, normalize } from 'path';
import { fileURLToPath } from 'url';
import { encodeWav } from './wav.mjs';

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_CORE || 'playwright-core');
const WEB = join(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = process.argv[2] || join(WEB, '..', '..', 'brain-rs', 'assets', 'explosion.wav');
const RATE = 48000, LEAD = 0.02; // renderOffline starts the build at 0.02 s; the blast's hit is at its start (hit 0.0)

const types = { '.js': 'text/javascript', '.mjs': 'text/javascript', '.html': 'text/html', '.json': 'application/json' };
const server = createServer((req, res) => {
  const p = normalize(decodeURIComponent(new URL(req.url, 'http://x').pathname)).replace(/^(\.\.[/\\])+/, '');
  try { const body = p === '/' ? '<!doctype html><title>render</title>' : readFileSync(join(WEB, p)); res.writeHead(200, { 'content-type': types[extname(p)] || 'text/html' }); res.end(body); }
  catch { res.writeHead(404); res.end(); }
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const env = { ...process.env }; delete env.DISPLAY; delete env.WAYLAND_DISPLAY;
const browser = await chromium.launch({ headless: true, env, ...(process.env.CHROMIUM ? { executablePath: process.env.CHROMIUM } : {}), args: ['--mute-audio'] });
try {
  const page = await browser.newPage();
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  const data = await page.evaluate(async ({ rate }) => {
    const { FIGHT_STARTS } = await import('/sound-lab/js/fightstart.js');
    const { renderOffline } = await import('/sound-lab/js/dsp.js');
    const f = FIGHT_STARTS.find((x) => x.id === 'blast');
    const buf = await renderOffline(f.dur + 0.05, (c, d, t) => f.build(c, d, t), rate);
    return Array.from(buf.getChannelData(0));
  }, { rate: RATE });
  const s = Float32Array.from(data.slice(Math.round(LEAD * RATE)));
  let peak = 0, sq = 0; for (const v of s) { peak = Math.max(peak, Math.abs(v)); sq += v * v; }
  writeFileSync(OUT, encodeWav(s, RATE));
  console.log(`explosion: ${(s.length / RATE).toFixed(2)} s at ${RATE} Hz, peak ${peak.toFixed(3)}, rms ${Math.sqrt(sq / s.length).toFixed(3)} -> ${OUT}`);
} finally { await browser.close(); server.close(); }
