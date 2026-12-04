// Headless check of music.html?review=suggested against a bridge started with SW_MUSIC_DIR=<temp dir
// holding a COPY of segments.json> (never the real file). Use the pre-review file with 10 flagged rows:
//   git show c3ae41c:music/segments.json > /tmp/x/segments.json
//   SW_MUSIC_DIR=/tmp/x uv run simulator/live/bridge.py --no-ble --port 8199 &
//   PLAYWRIGHT_CORE=<path to playwright-core> CHROMIUM=/usr/bin/chromium MUSIC_URL=http://127.0.0.1:8199 node simulator/web/test/music_review.mjs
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
const get = async () => (await fetch(BASE + '/live/music-segments')).json();
const before = await get();
const flagged = Object.keys(before).filter((k) => before[k].suggested);
await page.goto(BASE + '/simulator/web/music.html?review=suggested');
await page.waitForSelector('.card');
const rows = await page.$$eval('.card', (c) => c.map((e) => e.querySelector('.title').textContent + ' | ' + e.querySelector('.chip').textContent));
console.log(rows.join('\n'));
if (rows.length !== flagged.length || rows.length !== 10) problems.push(`expected 10 rows, got ${rows.length} (flagged ${flagged.length})`);
const card = (await page.$$('.card'))[0];
const first = await card.$eval('.title', (e) => e.textContent);
const file = flagged[0];
await (await card.$('[data-a="e1"]')).click();
await (await card.$('[data-a="s0.1"]')).click();
await (await card.$('[data-a="done"]')).click();
await page.waitForFunction(() => /Saved/.test(document.querySelector('#status').textContent), null, { timeout: 5000 });
const after = await get();
const a = before[file], b = after[file];
console.log(first, JSON.stringify(a), '->', JSON.stringify(b));
if (b.suggested) problems.push('flag not cleared on save');
if (Math.abs(b.start - (a.start + 0.1)) > 0.01) problems.push('start nudge not saved');
if (a.end != null && b.end !== null && Math.abs(b.end - (a.end + 1)) > 0.01) problems.push('end nudge not saved');
for (const k of flagged.slice(1)) if (!after[k].suggested || after[k].start !== before[k].start) problems.push('untouched row changed: ' + k);
for (const k of Object.keys(before)) if (!before[k].suggested && JSON.stringify(after[k]) !== JSON.stringify(before[k])) problems.push('hand pick changed: ' + k);

// Playlist bar: Play all, next / previous (buttons and arrows), pause (space), auto-advance at a section end.
const P = () => page.evaluate(() => window.__musicPage.player());
const until = async (f, what) => { try { await page.waitForFunction(f, null, { timeout: 8000 }); } catch { problems.push('playlist: ' + what + ' ' + JSON.stringify(await P())); } };
await page.click('#pl-all');
await until(() => { const p = window.__musicPage.player(); return p.playAll && p.cur === 0 && !p.paused; }, 'Play all did not start track 1');
await page.click('#pl-next');
await until(() => window.__musicPage.player().cur === 1, 'next');
await page.click('#pl-prev');
await until(() => window.__musicPage.player().cur === 0, 'prev');
await page.click('body', { position: { x: 5, y: 600 } }).catch(() => {});
await page.keyboard.press('ArrowRight');
await until(() => window.__musicPage.player().cur === 1, 'arrow right');
await until(() => !window.__musicPage.player().paused, 'track 2 playing');
await page.keyboard.press('Space');
await until(() => window.__musicPage.player().paused, 'space pause');
await page.keyboard.press('Space');
await until(() => !window.__musicPage.player().paused, 'space resume');
// Jump to 0.3 s before track 2's section end: the playlist must move on to track 3 by itself.
await page.evaluate(() => { const m = window.__musicPage, c = m.cards[1], s = m.segs()[c.track.file];
  m.audio.currentTime = (s.end ?? m.audio.duration) - 0.3; });
await until(() => window.__musicPage.player().cur === 2 && !window.__musicPage.player().paused, 'auto-advance at section end');
const now = await page.$eval('#pl-now', (e) => e.textContent);
console.log('now playing:', now);
if (!/^3\/10 /.test(now)) problems.push('now playing text: ' + now);

// Paused: a waveform click only moves the cursor, and Start here marks exactly that point.
await page.keyboard.press('Space');
await until(() => window.__musicPage.player().paused, 'pause before marking');
const c4 = (await page.$$('.card'))[3];
await c4.$eval('canvas', (e) => e.scrollIntoView({ block: 'center' }));
await page.waitForTimeout(700);
await page.waitForFunction(() => window.__musicPage.cards[3].dur, null, { timeout: 10000 });
const box = await (await c4.$('canvas')).boundingBox();
await page.mouse.click(box.x + box.width * 0.6, box.y + box.height / 2);
await page.waitForTimeout(800);
const p4 = await P();
if (!p4.paused) problems.push('waveform click while paused started playback');
const want = await page.evaluate(() => window.__musicPage.cards[3].dur * 0.6);
await (await c4.$('[data-a="start"]')).click();
const f4 = await page.evaluate(() => window.__musicPage.cards[3].track.file);
await page.waitForTimeout(600);
const g4 = (await get())[f4];
const got = g4?.start;
console.log('clicked', want.toFixed(2), 'start saved', got);
if (!(Math.abs(got - want) <= 0.3)) problems.push(`Start here after a paused click: ${got} vs ${want}`);

// Typed times: m:ss.s or seconds, saved on Enter; a bad value is refused and saves nothing.
const c5 = (await page.$$('.card'))[4];
const f5 = await page.evaluate(() => window.__musicPage.cards[4].track.file);
await page.waitForFunction(() => window.__musicPage.cards[4].dur, null, { timeout: 10000 });
const before5 = (await get())[f5];
await (await c5.$('input[data-f="end"]')).fill('0:50');
await page.keyboard.press('Enter');
await page.waitForTimeout(600);
if (JSON.stringify((await get())[f5]) !== JSON.stringify(before5)) problems.push('end before start + 3 was saved');
await (await c5.$('input[data-f="start"]')).fill('1:02.5');
await page.keyboard.press('Enter');
await (await c5.$('input[data-f="end"]')).fill('95');
await page.keyboard.press('Enter');
await page.waitForTimeout(700);
const typed5 = (await get())[f5];
console.log('typed', f5, JSON.stringify(typed5));
if (!typed5 || typed5.start !== 62.5 || typed5.end !== 95 || typed5.suggested) problems.push('typed times not saved: ' + JSON.stringify(typed5));
const shown = await c5.$$eval('input[data-f]', (a) => a.map((e) => e.value).join(' '));
if (shown !== '1:02.5 1:35.0') problems.push('inputs show ' + shown);

// Range fields at phone width: typed + nudged + waveform edges stay in sync.
{
  const ph = await (await browser.newContext({ viewport: { width: 375, height: 800 } })).newPage();
  ph.on('pageerror', (e) => problems.push('range pageerror: ' + e.message));
  await ph.goto(BASE + '/simulator/web/music.html?review=suggested');
  await ph.waitForSelector('.card');
  const card = (await ph.$$('.card'))[2];
  await card.scrollIntoViewIfNeeded();   // waveforms decode lazily, when a card comes near the screen
  await ph.waitForFunction(() => window.__musicPage.cards[2].dur, null, { timeout: 20000 });
  const file = await ph.evaluate(() => window.__musicPage.cards[2].track.file);
  const seg = async () => (await get())[file];
  const val = (w) => card.$eval(`input[data-f="${w}"]`, (e) => e.value);
  const settle = () => ph.waitForTimeout(700);
  const small = await card.$$eval('.range input, .range button', (els) => els.filter((e) => { const r = e.getBoundingClientRect(); return r.width < 43.5 || r.height < 43.5; }).map((e) => e.outerHTML.slice(0, 60)));
  if (small.length) problems.push('range controls under 44 px: ' + small.join(' '));
  const nBtn = await card.$$eval('.range button', (b) => b.map((e) => e.textContent).join(' '));
  if (nBtn !== '−1 −0.1 +0.1 +1 −1 −0.1 +0.1 +1') problems.push('nudge buttons: ' + nBtn);
  if (await ph.evaluate(() => document.documentElement.scrollWidth > innerWidth)) problems.push('page scrolls sideways at 375 px');
  // Typed: seconds and m:ss.s, saved on blur (not only Enter).
  await (await card.$('input[data-f="start"]')).fill('10');
  await (await card.$('input[data-f="end"]')).fill('1:40.5');
  await (await card.$('input[data-f="end"]')).evaluate((e) => e.blur());
  await settle();
  let s = await seg();
  if (!s || s.start !== 10 || s.end !== 100.5) problems.push('range: typed 10 / 1:40.5 saved as ' + JSON.stringify(s));
  // Nudges move the saved range and the fields follow.
  await (await card.$('[data-a="e1"]')).click();
  await (await card.$('[data-a="e-0.1"]')).click();
  await (await card.$('[data-a="s-1"]')).click();
  await (await card.$('[data-a="s0.1"]')).click();
  await ph.evaluate(() => window.__musicPage.audio.pause());
  await settle();
  const shown = [await val('start'), await val('end')].join(' ');
  if (shown !== '0:09.1 1:41.4') problems.push('range: after nudges the fields show ' + shown);
  // Escape puts the old text back and saves nothing; a bad value turns red and saves nothing.
  const keep = JSON.stringify(await seg());
  const st = await card.$('input[data-f="start"]');
  await st.focus(); await st.fill('7'); await ph.keyboard.press('Escape');
  if ((await val('start')) !== '0:09.1') problems.push('range: Escape did not restore ' + (await val('start')));
  await (await card.$('input[data-f="end"]')).fill('abc'); await ph.keyboard.press('Enter');
  await settle();
  if (!(await card.$eval('input[data-f="end"]', (e) => e.classList.contains('bad')))) problems.push('range: bad end not marked');
  if (JSON.stringify(await seg()) !== keep) problems.push('range: Escape / bad value changed the saved pick');
  // Waveform edge -> field: drag the end edge; the red mark clears and the field follows.
  await card.evaluate((e) => e.querySelector('canvas').scrollIntoView({ block: 'center' }));   // clear of the sticky header
  const box = await (await card.$('canvas')).boundingBox();
  const dur = await ph.evaluate(() => window.__musicPage.cards[2].dur);
  const x = (t) => box.x + (t / dur) * box.width, y = box.y + box.height / 2;
  await ph.mouse.move(x(101.4), y); await ph.mouse.down(); await ph.mouse.move(x(60), y, { steps: 8 }); await ph.mouse.up();
  await settle();
  s = await seg();
  const endField = await val('end');
  console.log('range: dragged end', JSON.stringify(s), 'field', endField);
  if (!s || Math.abs(s.end - 60) > 3 || endField !== `${Math.floor(s.end / 60)}:${(s.end % 60).toFixed(1).padStart(4, '0')}`) problems.push('range: dragged end not in the field: ' + JSON.stringify(s) + ' ' + endField);
  if (await card.$eval('input[data-f="end"]', (e) => e.classList.contains('bad'))) problems.push('range: red mark stayed after the range changed');
  // Empty End = to the end of the track.
  await (await card.$('input[data-f="end"]')).fill(''); await ph.keyboard.press('Enter');
  await settle();
  s = await seg();
  if (!s || s.end !== null) problems.push('range: empty End did not mean "to the end": ' + JSON.stringify(s));
}
await browser.close();
console.log(problems.length ? 'PROBLEMS:\n' + problems.join('\n') : 'OK');
process.exit(problems.length ? 1 : 0);
