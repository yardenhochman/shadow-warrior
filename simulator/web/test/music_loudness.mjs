// Headless check that every fight track plays at its stored loudness gain (music/loudness.json):
// the song page (Play and "Play as in game") and the game's Playlist both put a GainNode
// with 10^(gain_db/20) after the track, and the stored values are level (within 1 LU of the
// target after gain, or at the -1 dBTP peak cap). Run against your own bridge:
//   WLED_HOST= uv run simulator/live/bridge.py --no-ble --port 8198 --host 127.0.0.1 --wled 127.0.0.3 &
//   PLAYWRIGHT_CORE=<path to playwright-core> CHROMIUM=/usr/bin/chromium MUSIC_URL=http://127.0.0.1:8198 node simulator/web/test/music_loudness.mjs
// Needs the MP3s in music/. Plays no audio, never opens a window. Exits 1 on any problem.
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_CORE || 'playwright-core');
const BASE = process.env.MUSIC_URL || 'http://127.0.0.1:8198';
const env = { ...process.env }; delete env.DISPLAY; delete env.WAYLAND_DISPLAY;
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM || undefined, headless: true, env, args: ['--ozone-platform=headless', '--mute-audio', '--autoplay-policy=no-user-gesture-required'] });
const page = await (await browser.newContext({ viewport: { width: 390, height: 844 } })).newPage();
const problems = [];
page.on('pageerror', (e) => problems.push('pageerror: ' + e.message));
const lin = (db) => Math.pow(10, db / 20);
const near = (a, b) => Math.abs(a - b) < 1e-4;

// The stored values themselves: level after gain, true peak under -1 dBTP.
const loud = await (await fetch(BASE + '/music/loudness.json')).json();
const files = Object.keys(loud);
const tsv = (await (await fetch(BASE + '/music/playlist.tsv')).text()).split('\n').filter((l) => l.trim() && !l.startsWith('#')).map((l) => l.split('\t')[1].trim());
for (const f of tsv) if (!loud[f]) problems.push('no loudness entry for ' + f);
let lo = 1e9, hi = -1e9; const caps = [];
for (const f of files) {
  const { lufs, peak_dbtp: pk, gain_db: g } = loud[f], after = lufs + g, capped = Math.abs(pk + g + 1) < 0.05;
  lo = Math.min(lo, after); hi = Math.max(hi, after); if (capped) caps.push(f);
  if (Math.abs(after + 14) > 1 && !capped) problems.push(`${f} not level: ${after.toFixed(2)} LUFS`);
  if (pk + g > -0.95) problems.push(`${f} peaks at ${(pk + g).toFixed(2)} dBTP after gain`);
}
console.log(`${files.length} tracks, after gain ${lo.toFixed(2)} .. ${hi.toFixed(2)} LUFS, at peak cap: ${caps.join(', ') || 'none'}`);

// Song page: each card's Play and Play as in game set the GainNode.
await page.goto(BASE + '/simulator/web/music.html');
await page.waitForSelector('.card');
const n = await page.evaluate(() => window.__musicPage.cards.length);
if (n !== tsv.length) problems.push(`song page shows ${n} cards, playlist has ${tsv.length}`);
const cardFiles = await page.evaluate(() => window.__musicPage.cards.map((c) => c.track.file));
for (const act of ['play', 'game']) {
  for (let i = 0; i < n; i++) {
    const card = (await page.$$('.card'))[i];
    await (await card.$(`[data-a="${act}"]`)).click();
    const g = await page.evaluate(() => window.__musicPage.gain());
    const want = lin(loud[cardFiles[i]].gain_db);
    if (g == null || !near(g, want)) problems.push(`song page ${act} ${cardFiles[i]}: gain ${g}, want ${want}`);
    await page.evaluate(() => window.__musicPage.audio.pause());
  }
}

// The game's playlist (same class main.js uses): play() sets the gain of the current track.
await page.goto(BASE + '/simulator/web/index.html');
const res = await page.evaluate(async () => {
  const { Playlist } = await import('./js/music.js'), { Sfx } = await import('./js/sfx.js');
  const sfx = new Sfx(), pl = new Playlist(sfx);
  await new Promise((r) => setTimeout(r, 800));   // loudness.json + segments load
  if (!(await pl.loadDefault())) return { err: 'loadDefault failed' };
  const out = [];
  for (let i = 0; i < pl.tracks.length; i++) { pl.idx = i; pl.play(); out.push([pl.current.file, pl.gainNode.gain.value]); }
  pl.stop(true);
  return { out };
});
if (res.err) problems.push(res.err);
else {
  for (const [f, g] of res.out) if (!near(g, lin(loud[f].gain_db))) problems.push(`game ${f}: gain ${g}, want ${lin(loud[f].gain_db)}`);
  console.log(`game playlist: ${res.out.length} tracks checked`);
}
await browser.close();
if (problems.length) { console.log('PROBLEMS:\n' + problems.join('\n')); process.exit(1); }
console.log('ok');
