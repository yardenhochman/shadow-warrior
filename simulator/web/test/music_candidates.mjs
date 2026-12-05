// Headless check of music.html?review=candidates (new tracks: Keep / Skip and the section) against a
// bridge started with SW_MUSIC_DIR=<temp dir holding a COPY of segments.json> (never the real files;
// candidates.json is written there too). Needs the candidate MP3s:
//   uv run music/fetch.py music/candidates --list music/candidates.tsv
//   SW_MUSIC_DIR=/tmp/x uv run simulator/live/bridge.py --no-ble --port 8199 &
//   PLAYWRIGHT_CORE=<path to playwright-core> CHROMIUM=/usr/bin/chromium MUSIC_URL=http://127.0.0.1:8199 node simulator/web/test/music_candidates.mjs
// Plays no audio, never opens a window. Exits 1 on any problem.
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_CORE || 'playwright-core');
const BASE = process.env.MUSIC_URL || 'http://127.0.0.1:8199';
const env = { ...process.env }; delete env.DISPLAY; delete env.WAYLAND_DISPLAY;
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM || undefined, headless: true, env, args: ['--ozone-platform=headless', '--mute-audio', '--autoplay-policy=no-user-gesture-required'] });
const page = await (await browser.newContext({ viewport: { width: 390, height: 844 } })).newPage();
const problems = [];
page.on('pageerror', (e) => problems.push('pageerror: ' + e.message));
const segs = async () => (await fetch(BASE + '/live/music-segments')).json();
const choice = async () => (await fetch(BASE + '/live/music-candidates')).json();
const until = async (f, what, arg) => { try { await page.waitForFunction(f, arg, { timeout: 15000 }); } catch { problems.push(what); } };
const before = await segs();
const handPicks = Object.keys(before).filter((k) => !before[k].suggested);

await page.goto(BASE + '/simulator/web/music.html?review=candidates');
await page.waitForSelector('.card');
const cards = await page.$$('.card');
const files = await page.evaluate(() => window.__musicPage.cards.map((c) => c.track.file));
const rows = (await (await fetch(BASE + '/music/candidates.tsv')).text()).split('\n').filter((l) => l.trim() && !l.startsWith('#')).length;
if (cards.length !== rows) problems.push(`expected ${rows} candidates (candidates.tsv rows), got ${cards.length}`);
if (files.some((f) => !f.startsWith('c'))) problems.push('a game track is on the candidates page');

// Each card starts on the first suggestion, flagged like the earlier listening pass.
await until((f) => window.__musicPage.segs()[f]?.suggested, 'card 1 got no suggested section', files[0]);
const s0 = (await page.evaluate(() => window.__musicPage.segs()))[files[0]];
console.log(files[0], 'suggested', JSON.stringify(s0));

// Skip card 2, Keep card 3 then press it again (clears), nudge + Save card 1 (counts as Keep).
await (await cards[1].$('[data-a="skip"]')).click();
await (await cards[2].$('[data-a="keep"]')).click();
await (await cards[2].$('[data-a="keep"]')).click();
await (await cards[0].$('[data-a="s0.1"]')).click();
await (await cards[0].$('[data-a="done"]')).click();
await until(() => /keep/.test(document.querySelector('#status').textContent), 'no keep/skip status');
await new Promise((r) => setTimeout(r, 800));   // the segments save is debounced by 300 ms
const ch = await choice(), after = await segs();
console.log('choice', JSON.stringify(ch), '| status:', await page.$eval('#status', (e) => e.textContent));
if (JSON.stringify(ch) !== JSON.stringify({ [files[0]]: 'keep', [files[1]]: 'skip' })) problems.push('wrong keep/skip saved: ' + JSON.stringify(ch));
if (!after[files[0]] || after[files[0]].suggested) problems.push('Save left the flag on card 1');
if (Math.abs(after[files[0]].start - (s0.start + 0.1)) > 0.01) problems.push('start nudge not saved');
for (const k of handPicks) if (JSON.stringify(after[k]) !== JSON.stringify(before[k])) problems.push('game track pick changed: ' + k);
if (!(await cards[1].evaluate((e) => e.classList.contains('skipped')))) problems.push('skipped card not dimmed');

// Whole track on a candidate stays whole (the suggestion is not put back).
await until((f) => window.__musicPage.segs()[f], 'card 3 got no section', files[2]);
await (await cards[2].$('[data-a="reset"]')).click();
await new Promise((r) => setTimeout(r, 800));
if ((await segs())[files[2]]) problems.push('Whole track was replaced by the suggestion again');

// Play all leaves out the skipped track: 1 -> 3.
await page.click('#pl-all');
await until(() => window.__musicPage.player().cur === 0, 'Play all did not start card 1');
await page.click('#pl-next');
await until(() => window.__musicPage.player().cur === 2, 'next did not skip the skipped card');

// Reload: the choices come back from the bridge.
await page.reload(); await page.waitForSelector('.card');
await until(() => document.querySelectorAll('.card')[1].classList.contains('skipped') && document.querySelector('.card [data-a=keep]').classList.contains('on'), 'choices not restored after reload');

await browser.close();
if (problems.length) { console.log('PROBLEMS:\n' + problems.join('\n')); process.exit(1); }
console.log('OK');
