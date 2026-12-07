// Edge-case check of the one-view page (js/side.js) and the Music section (js/focus_music.js), the companion of views.mjs:
// Music only vs. the Controls state and localStorage (a Controls switch toggled while it is on, saving never stores the
// borrowed mutes, a reload with it on), ambience while the Music section opens / closes and Music only switches, Force and
// Music only together, jukebox corners (pause, wraparound, Stop in FIGHT, a song ending, End-before-Start, a seek during a
// fade-out), section toggling (rapid, corrupt stored state, old #view hashes ignored), the whole Controls panel always shown
// (no per-view filtering), the phone width, and console errors.
// Needs the bridge and the MP3s in music/, like views.mjs:
//   WLED_HOST= uv run simulator/live/bridge.py --no-ble --port <port> --host 127.0.0.1
//   SIM_URL=http://127.0.0.1:<port>/simulator/web/index.html PLAYWRIGHT_CORE=... CHROMIUM=... node simulator/web/test/views_edge.mjs
// "Whole song" posts to /live/music-segments: the test puts the file back at the end
// (the bridge rewrites it without its final newline: `git checkout music/segments.json` in a test checkout).
// Each block is independent: a failing block adds a problem and the rest still run.
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_CORE || 'playwright-core');

const URL_ = process.env.SIM_URL || 'http://127.0.0.1:8765/simulator/web/index.html';
const env = { ...process.env }; delete env.DISPLAY; delete env.WAYLAND_DISPLAY;
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM || undefined, headless: true, env,
  args: ['--autoplay-policy=no-user-gesture-required', '--ozone-platform=headless'] });
const problems = [], results = [];
const check = (ok, what) => { (ok ? results : problems).push(what); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const SECS = ['strip', 'controls', 'shout', 'music', 'days', 'status', 'log'];

/** A fresh browser context (empty localStorage) with one page; console errors and page errors go to problems.
 *  music: true opens the Music section before the page runs (the section state is stored like a visitor's). */
async function open(tag, { width = 1440, height = 900, hash = '', query = '', phone = false, music = false } = {}) {
  const ctx = await browser.newContext({ viewport: { width, height }, ...(phone ? { deviceScaleFactor: 2, hasTouch: true } : {}) });
  if (music) await ctx.addInitScript(() => { try { if (!localStorage.getItem('sw-sim-sections-v1')) localStorage.setItem('sw-sim-sections-v1', JSON.stringify({ music: true })); } catch { /* no storage */ } });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => problems.push(`[${tag}] pageerror: ${e.message}`));
  page.on('console', (m) => { if (m.type() === 'error') problems.push(`[${tag}] console.error: ${m.text()}`); });
  await page.goto(URL_ + query + hash);
  await page.waitForFunction(() => window.sim && window.sim.state && document.getElementById('side'));
  return { ctx, page };
}
const block = async (name, fn) => { try { await fn(); } catch (e) { problems.push(`[${name}] test crashed: ${e.message.split('\n')[0]}`); } };
const setSec = async (page, id, on) => { await page.evaluate(([id, on]) => { document.getElementById(`sec-${id}`).open = on; }, [id, on]); await sleep(150); };
const musicOnlyClick = async (page) => { await page.evaluate(() => document.getElementById('musicOnly').scrollIntoView({ block: 'center' })); await page.click('label:has(#musicOnly)'); await sleep(250); };
const gainsOf = (page) => page.evaluate(() => { const b = window.sim.sfx.buses; return { wind: b.wind?.gain.value ?? null, heart: b['heart!']?.gain.value ?? null }; });
const mixOn = (page) => page.evaluate(() => Object.fromEntries(Object.entries(window.sim.sfx.mix).map(([k, v]) => [k, v.on])));
const savedMix = (page) => page.evaluate(() => { try { const m = JSON.parse(localStorage.getItem('sw-sim-prefs-v1') || '{}').mix; return m ? Object.fromEntries(Object.entries(m).map(([k, v]) => [k, v.on])) : null; } catch { return null; } });
const offOnes = (m) => Object.entries(m || {}).filter(([, on]) => !on).map(([k]) => k);
const DEFAULT_OFF = ['shout', 'heartwarm']; // channels whose Controls switch is off on a fresh profile (shout chime, warm-up heartbeat)
const mutedBeyondDefaults = (m) => offOnes(m).filter((k) => !DEFAULT_OFF.includes(k));
const waitSongs = (page) => page.waitForFunction(() => document.querySelectorAll('#songList .songBtn').length > 10, null, { timeout: 15000 });
const playSong = async (page, i) => {
  await page.click(`#songList .songBtn >> nth=${i}`);
  await page.waitForFunction(() => { const a = window.sim.playlist.audio; return !a.paused && a.currentTime > 0.3; }, null, { timeout: 15000 });
};
const toggleItem = (page, id) => page.evaluate((id) => { document.querySelector(`.ctlItem[data-id="${id}"] input[type=checkbox]`).click(); }, id);
const status = (page) => page.evaluate(() => document.querySelector('.deckStatus').textContent);


// segments.json as the bridge has it now, put back at the end
const probe = await browser.newContext(); const pp = await probe.newPage();
await pp.goto(URL_);
const segs0 = await pp.evaluate(async () => { try { return await (await fetch('/live/music-segments', { cache: 'no-store' })).json(); } catch { return null; } });
await probe.close();

// ---- 1. Music only vs the Controls state and localStorage
await block('isolation', async () => {
  const { ctx, page } = await open('iso', { music: true });
  await waitSongs(page);
  const first = await mixOn(page);
  check(mutedBeyondDefaults(first).length === 0 && first.music, `Music section open on a fresh profile: nothing muted but the default-off ones (${offOnes(first)} off)`);
  await musicOnlyClick(page);
  const total = Object.keys(first).length;
  check(offOnes(await mixOn(page)).length === total - 1 && (await mixOn(page)).music, 'Music only on: every channel but music off');

  // a Controls switch changed while Music only is on: apply -> reapply keeps the isolation on top
  await setSec(page, 'controls', true);
  await toggleItem(page, 'sound.shout'); await sleep(200);
  let m = await mixOn(page);
  check(!m.punch && !m.shout && m.music, `Controls switch while Music only is on: still only music on (${offOnes(m)} off)`);
  await toggleItem(page, 'sound.music'); await sleep(200);
  check(!(await mixOn(page)).music, 'Controls: music switched off while Music only is on silences music at once');
  await toggleItem(page, 'sound.music'); await sleep(200);
  check((await mixOn(page)).music, 'Controls: music switched back on while Music only is on');

  // closing the Music section does not end Music only; the switch off brings the mixer back to the Controls state
  await setSec(page, 'music', false); await sleep(200);
  m = await mixOn(page);
  check(!m.punch && !m.shout && m.music, `Music section closed: Music only still holds (${offOnes(m)} off)`);
  await page.click('#musicOnlyExit'); await sleep(300);
  m = await mixOn(page);
  check(m.shout && offOnes(m).join() === 'heartwarm', `Music only off: the mixer follows Controls: shout (switched on) on, only the default-off warm-up heartbeat off (${offOnes(m)} off)`);
  await toggleItem(page, 'sound.shout'); await sleep(100);

  // nothing muted by Music only is saved: any savePrefs() while on writes sfx.mix by reference
  await setSec(page, 'music', true);
  await musicOnlyClick(page);
  await page.evaluate(() => document.getElementById('soundBtn').click()); await sleep(50);
  await page.evaluate(() => document.getElementById('soundBtn').click()); await sleep(100); // savePrefs() runs on each click
  const s1 = await savedMix(page);
  check(mutedBeyondDefaults(s1).length === 0, `localStorage prefs.mix has no Music-only-muted channel after soundBtn (${offOnes(s1)} off)`);
  await page.evaluate(() => { const r = document.querySelector('.ctlItem[data-id="sound.music"] input[type=range]'); if (r) { r.value = '0.8'; r.dispatchEvent(new Event('input')); r.dispatchEvent(new Event('change')); } });
  await sleep(100);
  check(mutedBeyondDefaults(await savedMix(page)).length === 0, `localStorage prefs.mix has no muted channel beyond the default-off ones after a volume change (${offOnes(await savedMix(page))} off)`);
  await page.evaluate(() => document.getElementById('mixReset').click()); await sleep(100);
  check(mutedBeyondDefaults(await savedMix(page)).length === 0, `localStorage prefs.mix has no muted channel beyond the default-off ones after Reset volumes (${offOnes(await savedMix(page))} off)`);
  const ctl1 = await page.evaluate(() => Object.entries(JSON.parse(localStorage.getItem('sw-sim-controls-v1') || '{}')).filter(([, v]) => v === false).map(([k]) => k));
  check(ctl1.every((k) => ['sound.shout', 'sound.heartwarm', 'light.fightlook', 'leds.moments'].includes(k)), `no Controls switch was saved as off by Music only (${ctl1})`);
  // reload with Music only still on (no chance to switch it off first): it holds, and switched off afterwards the mixer is whole
  await page.reload(); await page.waitForFunction(() => window.sim && window.sim.state && document.getElementById('side')); await sleep(500);
  m = await mixOn(page);
  check(!m.punch && m.music && await page.evaluate(() => !document.getElementById('musicOnlyBanner').hidden), 'reload with Music only on: still on (punch muted, banner shown)');
  await page.click('#musicOnlyExit'); await sleep(300);
  const after = await mixOn(page);
  check(mutedBeyondDefaults(after).length === 0, `Music only off after a reload: no channel stays muted but the default-off shout chime and warm-up heartbeat (${offOnes(after)} off)`);
  await ctx.close();

  // every mixer channel has a Controls item, so switching Music only off can restore it
  const c = await open('iso3');
  const orphan = await c.page.evaluate(async () => {
    const { ITEMS } = await import('/simulator/web/js/controls.js');
    const ids = new Set(ITEMS.map((i) => i.mixId).filter(Boolean));
    return Object.keys(window.sim.sfx.mix).filter((k) => !ids.has(k));
  });
  check(orphan.length === 0, `every mixer channel is restored by a Controls item (no Controls item for: ${orphan})`);
  await c.ctx.close();
});

// ---- 2. heartbeat and wind: the Music section does not silence them, Music only does
await block('ambience', async () => {
  const { ctx, page } = await open('amb');
  await page.evaluate(() => { window.sim.sfx.ensure(); window.sim.sfx.ctx.resume(); });
  await page.waitForFunction(() => window.sim.sfx.ctx.state === 'running', null, { timeout: 5000 });
  await sleep(1500); // idle: wind is the state's sound
  const g0 = await gainsOf(page);
  check(g0.wind > 0.05, `idle: the wind channel is open (${JSON.stringify(g0)})`);
  await setSec(page, 'music', true); await sleep(600);
  const g1 = await gainsOf(page);
  check(g1.wind > 0.05, `opening the Music section leaves the wind alone (${JSON.stringify(g1)})`);
  await musicOnlyClick(page); await sleep(600);
  const g2 = await gainsOf(page);
  check(g2.wind < 0.01 && (g2.heart ?? 0) < 0.01, `Music only on: wind and heart channels silent (${JSON.stringify(g2)})`);
  await setSec(page, 'music', false); await sleep(400);
  const g2b = await gainsOf(page);
  check(g2b.wind < 0.01, `Music only on, Music section closed: the wind stays silent (${JSON.stringify(g2b)})`);
  await page.click('#musicOnlyExit'); await sleep(700);
  const g3 = await gainsOf(page);
  check(g3.wind > 0.05, `Music only off: the wind comes back (${JSON.stringify(g3)})`);
  await page.evaluate(() => window.sim.jump('WARMING')); await sleep(500);
  const st = await page.evaluate(() => window.sim.state);
  if (st === 'WARMING') {
    await sleep(800);
    await setSec(page, 'music', true); await sleep(500);
    const h0 = await gainsOf(page);
    check((h0.heart ?? 0) > 0.05, `WARMING, Music section open: the heart channel stays open (${JSON.stringify(h0)})`);
    await musicOnlyClick(page); await sleep(600);
    const h1 = await gainsOf(page);
    check((h1.heart ?? 0) < 0.01, `WARMING, Music only on: heart channel silent (${JSON.stringify(h1)})`);
    await page.click('#musicOnlyExit'); await sleep(700);
    const h2 = await gainsOf(page);
    check((h2.heart ?? 0) > 0.05, `WARMING, Music only off: heart channel open again (${JSON.stringify(h2)})`);
  } else results.push(`ambience: WARMING not reached (${st}), heartbeat part skipped`);
  await ctx.close();
});

// ---- 3. jukebox corners
await block('jukebox', async () => {
  const { ctx, page } = await open('juke', { music: true });
  await waitSongs(page);
  await page.waitForFunction(() => window.sim.playlist.tracks.some((t) => t.candidate), null, { timeout: 15000 }).catch(() => {});
  await sleep(300);
  const N = await page.evaluate(() => window.sim.playlist.tracks.length);
  await playSong(page, 0);
  // pause, then a fight starts: the arena takes the music back (5.12: a paused jukebox song left on kept the next fight silent)
  await page.click('#musicPlay'); await sleep(200);
  await page.evaluate(() => window.sim.jump('FIGHT')); await sleep(400);
  const p = await page.evaluate(() => ({ playing: window.sim.playlist.playing, paused: window.sim.playlist.audio.paused, candidate: !!window.sim.playlist.current?.candidate, label: document.getElementById('musicPlay').getAttribute('aria-label') }));
  check(p.playing && !p.paused && !p.candidate, `a fight start ends a paused jukebox song and plays the arena's own track (${JSON.stringify(p)})`);
  await page.evaluate(() => window.sim.jump('IDLE')); await sleep(300);
  await playSong(page, 0);
  // Prev from the first song wraps to the last; Next from the last wraps to the first
  await page.click('button[aria-label="Previous song"]'); await sleep(600);
  check(await page.evaluate(() => window.sim.playlist.idx) === N - 1, `Prev on song 1 wraps to the last (idx ${await page.evaluate(() => window.sim.playlist.idx)} of ${N})`);
  await page.click('button[aria-label="Next song"]'); await sleep(600);
  check(await page.evaluate(() => window.sim.playlist.idx) === 0, 'Next on the last song wraps to the first');
  // Next while paused starts the next song (it does not stay paused on a new title)
  await page.click('#musicPlay'); await sleep(200);
  await page.click('button[aria-label="Next song"]'); await sleep(900);
  const np = await page.evaluate(() => ({ idx: window.sim.playlist.idx, paused: window.sim.playlist.audio.paused }));
  check(np.idx === 1 && !np.paused, `Next while paused plays song 2 (${JSON.stringify(np)})`);

  // a song that ends naturally: the next one starts (jukebox keeps going)
  await page.waitForFunction(() => Number.isFinite(window.sim.playlist.audio.duration), null, { timeout: 10000 });
  const dur = await page.evaluate(() => window.sim.playlist.audio.duration);
  await page.evaluate((t) => { const s = document.getElementById('musicSeek'); s.value = String(t); s.dispatchEvent(new Event('input')); s.dispatchEvent(new Event('change')); }, dur - 1.5);
  await page.waitForFunction(() => window.sim.playlist.idx === 2 && !window.sim.playlist.audio.paused, null, { timeout: 12000 }).catch(() => {});
  const ended = await page.evaluate(() => ({ idx: window.sim.playlist.idx, paused: window.sim.playlist.audio.paused, t: window.sim.playlist.audio.currentTime, title: document.querySelector('.deckTitle').textContent }));
  check(ended.idx === 2 && !ended.paused && ended.t < 6, `a song ending naturally moves on to the next (${JSON.stringify(ended)})`);

  // a seek during a fade-out: the fade stops, volume is back, the song goes on
  await page.waitForFunction(() => window.sim.playlist.audio.volume === 1 && !window.sim.playlist.fade, null, { timeout: 8000 }); // the section's fade-in is over
  await page.evaluate(() => window.sim.playlist.fadeOut(() => window.sim.playlist.skip())); await sleep(300);
  const vMid = await page.evaluate(() => window.sim.playlist.audio.volume);
  await page.evaluate(() => { const s = document.getElementById('musicSeek'); s.value = '5'; s.dispatchEvent(new Event('input')); s.dispatchEvent(new Event('change')); });
  await sleep(2500);
  const fd = await page.evaluate(() => ({ idx: window.sim.playlist.idx, vol: window.sim.playlist.audio.volume, paused: window.sim.playlist.audio.paused, fade: !!window.sim.playlist.fade }));
  check(vMid < 1 && fd.idx === 2 && fd.vol === 1 && !fd.paused && !fd.fade, `seek during a fade-out cancels it (vol was ${vMid.toFixed(2)}, now ${JSON.stringify(fd)})`);
  // ... and a seek during the fade-IN of a section start
  // End here before Start: at 0:00 on a song without a start the end must be refused
  await playSong(page, 3);
  const before = await page.evaluate(async () => JSON.stringify(await (await fetch('/live/music-segments', { cache: 'no-store' })).json()));
  await page.evaluate(() => { const a = window.sim.playlist.audio; a.pause(); a.currentTime = 0.0; }); // paused: a playing song is past 0:00 by the time of the click, which is a legal end
  await page.click('button[aria-label="End the fight section at the play position"]'); await sleep(400);
  const msg = await status(page);
  const afterEnd = await page.evaluate(async () => JSON.stringify(await (await fetch('/live/music-segments', { cache: 'no-store' })).json()));
  check(/end must come after the start/i.test(msg) || /Saved/.test(msg) === false, `End here at the start: refused (status "${msg}")`);
  check(afterEnd === before, 'End here before Start did not change segments.json');
  // End here when a start exists later than the play position
  await page.evaluate(() => { window.sim.playlist.segments = { ...window.sim.playlist.segments, [window.sim.playlist.current.file]: { start: 50, end: null } }; });
  await page.evaluate(() => { window.sim.playlist.audio.currentTime = 20; });
  await sleep(300);
  await page.click('button[aria-label="End the fight section at the play position"]'); await sleep(500);
  // the bridge file is the truth, so with no start there the end at 20 s is legal; the label must agree with what was saved
  const seg = await page.evaluate(() => window.sim.playlist.segments[window.sim.playlist.current.file]);
  check(!seg || seg.end == null || seg.end > (seg.start || 0), `an end never lands before the start (${JSON.stringify(seg)})`);
  // Whole song clears the section
  await page.click('button[aria-label="No section: the fight plays the song from the top"]'); await sleep(800);
  const whole = await page.evaluate(() => ({ seg: window.sim.playlist.segments[window.sim.playlist.current.file], label: document.querySelector('.segLabel').textContent }));
  check(!whole.seg && whole.label === 'whole song', `Whole song clears the section (${JSON.stringify(whole)})`);

  // Stop during FIGHT: the song stops; the game gets music at the next FIGHT
  await page.evaluate(() => window.sim.jump('FIGHT')); await sleep(800);
  check(await page.evaluate(() => !window.sim.playlist.audio.paused && !window.sim.playlist.current?.candidate), 'FIGHT after a jukebox song: the arena plays its own track (5.12)');
  await page.click('button[aria-label="Stop and give the music back to the game"]'); await sleep(500);
  check(await page.evaluate(() => window.sim.playlist.audio.paused && !window.sim.playlist.playing), 'Stop during FIGHT stops the song');
  const stopFight = await page.evaluate(() => ({ state: window.sim.state, mini: !document.getElementById('miniPlayer').hidden }));
  results.push(`note: Stop during FIGHT leaves the rest of that fight silent (the game starts music only at the next FIGHT): ${JSON.stringify(stopFight)}`);
  await page.evaluate(() => window.sim.jump('IDLE')); await sleep(300);
  // after Stop the game's own start/stop work again
  await page.evaluate(() => window.sim.jump('FIGHT')); await sleep(1200);
  check(await page.evaluate(() => window.sim.playlist.playing && !window.sim.playlist.audio.paused), 'after Stop, a new FIGHT plays the playlist again');
  await page.evaluate(() => window.sim.jump('COOLDOWN')); await sleep(2500);
  check(await page.evaluate(() => window.sim.playlist.audio.paused), 'after Stop, the fight end stops the music again');
  await ctx.close();
});

// ---- 4. sections: rapid toggling, corrupt state, old hashes
await block('sections', async () => {
  const { ctx, page } = await open('secs', { hash: '#arena' });
  for (let i = 0; i < 90; i++) await page.evaluate((i) => { const d = document.getElementById(`sec-${['strip', 'controls', 'shout', 'music', 'days', 'status', 'log'][(i * 5 + 3) % 7]}`); d.open = !d.open; }, i); // no waits
  await sleep(300);
  const o = await page.evaluate(() => ({ open: Object.fromEntries([...document.querySelectorAll('details.sec')].map((d) => [d.dataset.sec, d.open])), stored: JSON.parse(localStorage.getItem('sw-sim-sections-v1') || '{}') }));
  check(Object.keys(o.open).every((k) => o.stored[k] === o.open[k]), `90 rapid toggles: the stored state equals the page's (${JSON.stringify(o)})`);
  const lay = await page.evaluate(() => ({ docTop: document.documentElement.scrollTop, scene: document.getElementById('scene').getBoundingClientRect().top }));
  check(lay.docTop === 0, `rapid toggling never scrolls the page (${lay.docTop})`);
  check(await page.evaluate(() => window.sim.errors.length) === 0, 'no loop errors after rapid toggling');
  // old per-view URLs do nothing: the same page, no view state
  for (const h of ['#punch', '#plan', '#nonsense', '#music']) { await page.evaluate((h) => { location.hash = h; }, h); await sleep(150); }
  check(await page.evaluate(() => window.sim.currentView === undefined && document.querySelectorAll('.view, #viewTabs').length === 0 && document.getElementById('scene').offsetParent !== null), 'old #view hashes change nothing: still the one page with its arena');
  const hashMusic = await page.evaluate(() => document.getElementById('sec-music').open);
  results.push(`note: #music in the URL opens the Music section: ${hashMusic}`);
  await ctx.close();
  // stored values of the wrong type or unknown ids
  for (const bad of ['{not json', 'null', '[1,2]', '{"strip":"yes","nope":true,"music":1}', '"x"']) {
    const c = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    await c.addInitScript((v) => { try { localStorage.setItem('sw-sim-sections-v1', v); } catch { /* none */ } }, bad);
    const p = await c.newPage(); p.on('pageerror', (e) => problems.push(`[badsec ${bad}] pageerror: ${e.message}`));
    await p.goto(URL_); await p.waitForFunction(() => window.sim && window.sim.state && document.getElementById('side'));
    check(await p.evaluate(() => document.querySelectorAll('details.sec').length === 7 && document.getElementById('sec-music').open === false), `stored sections ${bad}: the page loads with its default sections`);
    await c.close();
  }
  // a no-storage browser: sections still toggle
  const c2 = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await c2.addInitScript(() => { const boom = () => { throw new Error('storage blocked'); }; Object.defineProperty(window, 'localStorage', { get() { return { getItem: boom, setItem: boom, removeItem: boom }; } }); });
  const p2 = await c2.newPage(); p2.on('pageerror', (e) => problems.push(`[nostorage] pageerror: ${e.message}`));
  await p2.goto(URL_); await p2.waitForFunction(() => window.sim && window.sim.state && document.getElementById('side'));
  await p2.click('#sec-log > summary'); await sleep(100);
  check(await p2.evaluate(() => document.getElementById('sec-log').open), 'no storage: a section still opens by click');
  await c2.close();
});

// ---- 5. the whole Controls panel is always there (no per-view filtering)
await block('controls-whole', async () => {
  const { ctx, page } = await open('whole');
  const r = await page.evaluate(() => {
    const root = document.getElementById('controlsPanel');
    const rows = [...root.querySelectorAll('.ctlItem,.ctlFeature,.tun[data-tkey]')].filter((n) => !(n.matches('.tun') && n.closest('.ctlItem,.ctlFeature')));
    return { n: rows.length, ids: rows.map((n) => n.dataset.id || n.dataset.tkey), hiddenRows: rows.filter((n) => n.closest('.viewOut')).length,
      tools: ['#ctlSearch', '.ctlPresets', '.ctlTagBar', '#exportBtn', '#mixReset'].filter((s) => !document.querySelector(s)), bodyView: document.body.dataset.view ?? null,
      viewOut: document.querySelectorAll('.viewOut').length };
  });
  check(r.n >= 55 && r.hiddenRows === 0 && r.viewOut === 0, `Controls: every row present and none filtered out (${r.n} rows, ${r.hiddenRows} hidden, ${r.viewOut} .viewOut)`);
  check(['sound.punch', 'sound.music', 'sound.shout', 'sound.heart', 'sound.wind', 'light.idle', 'light.beat', 'light.punch', 'light.shout', 'light.meter', 'shout_margin_db', 'fight_duration_sec'].every((i) => r.ids.includes(i)), 'Controls: sound, light and tunable rows of every area are in the one panel');
  check(r.tools.length === 0 && r.bodyView === null, `Controls: presets, search, tags, Export YAML and Reset volumes exist (missing: ${r.tools}; body data-view ${r.bodyView})`);
  const shown = () => page.$$eval('.ctlItem', (els) => els.filter((e) => e.checkVisibility()).length);
  const shown0 = await shown();
  // the search narrows the one panel and survives closing / opening other sections
  await page.fill('#ctlSearch', 'heart'); await sleep(150);
  await setSec(page, 'music', true); await setSec(page, 'music', false);
  const vis = await page.$$eval('.ctlItem', (els) => els.filter((e) => e.offsetParent).map((e) => e.dataset.id).sort());
  check(vis.join() === 'sound.heart,sound.heartwarm', `a search stays while other sections open and close (${vis})`);
  await page.fill('#ctlSearch', 'zzzznothing'); await sleep(150);
  check(await page.isVisible('.ctlNone'), 'a search with no match shows the no-match note');
  await page.fill('#ctlSearch', ''); await sleep(150);
  check(await shown() === shown0 && shown0 >= 5, `clearing the search shows the same rows again (${shown0} -> ${await shown()})`);
  // closing Controls hides the rows but does not disturb them; reopening shows them
  await setSec(page, 'controls', false);
  check(await shown() === 0, 'Controls section closed: no row on screen');
  await setSec(page, 'controls', true);
  check(await shown() === shown0, `Controls section opened again: the same rows back (${await shown()})`);
  // a preset from the panel still changes the game while other sections are closed
  await setSec(page, 'strip', false);
  await page.$eval('.ctlPreset[data-preset="reactions"]', (e) => e.click()); await sleep(250);
  check(await page.evaluate(() => !window.sim.sfx.mix.wind.on && window.sim.sfx.mix.punch.on), 'the Reactions only preset applies from the panel');
  await page.$eval('#ctlReset', (e) => e.click()); await sleep(200);
  await ctx.close();
});

// ---- 6. phone width: nothing clipped, no sideways scroll, LED panel whole
await block('phone', async () => {
  const { ctx, page } = await open('phone', { width: 390, height: 844, phone: true });
  await page.evaluate(() => window.sim.sfx.ensure());
  for (const id of SECS) {
    await page.evaluate((id) => { for (const d of document.querySelectorAll('details.sec')) d.open = d.dataset.sec === id; }, id); await sleep(250);
    const r = await page.evaluate(() => {
      const W = window.innerWidth, out = [];
      const clipped = (e) => { for (let p = e.parentElement; p && p !== document.body; p = p.parentElement) { const o = getComputedStyle(p).overflowX; if (o !== 'visible') return true; } return false; };
      for (const e of document.querySelectorAll('body *')) {
        if (!e.offsetParent && getComputedStyle(e).position !== 'fixed') continue;
        const b = e.getBoundingClientRect(); if (!b.width || !b.height) continue;
        if ((b.right > W + 1 || b.left < -1) && !clipped(e)) out.push(`${e.tagName.toLowerCase()}${e.id ? '#' + e.id : ''}.${String(e.className).split(' ')[0]} ${Math.round(b.left)}..${Math.round(b.right)}`);
      }
      const panels = [...document.querySelectorAll('#side .secBody .panel, .stageCard')].filter((p) => p.offsetParent).map((p) => [p.id || p.className.split(' ')[0], Math.round(p.getBoundingClientRect().left), Math.round(p.getBoundingClientRect().right)]).filter(([, l, rr]) => l < 0 || rr > W + 1);
      const led = document.getElementById('ledPanel'), lb = led.getBoundingClientRect(), strips = document.getElementById('strips').getBoundingClientRect();
      return { sw: document.documentElement.scrollWidth, over: out.slice(0, 6), ledShown: led.offsetParent !== null, ledL: Math.round(lb.left), ledR: Math.round(lb.right), ledScroll: led.scrollWidth - led.clientWidth, stripsW: Math.round(strips.width), stripsR: Math.round(strips.right), panels };
    });
    check(r.sw <= 390, `[phone] ${id}: no sideways scroll (${r.sw})`);
    check(r.over.length === 0, `[phone] ${id}: nothing sticks out of the screen (${r.over.join('; ')})`);
    check(r.panels.length === 0, `[phone] ${id}: panels inside the screen (${JSON.stringify(r.panels)})`);
    if (id === 'strip') check(r.ledShown && r.ledL >= 0 && r.ledR <= 391 && r.ledScroll <= 1 && r.stripsW > 200 && r.stripsR <= 391, `[phone] strip: LED panel whole (${JSON.stringify({ l: r.ledL, r: r.ledR, scroll: r.ledScroll, strips: r.stripsW })})`);
  }
  // the header on a phone: the mini player and the banners fit while a song plays and Music only / Force are on
  await page.evaluate(() => { for (const d of document.querySelectorAll('details.sec')) d.open = d.dataset.sec === 'music'; });
  await waitSongs(page); await playSong(page, 1);
  await musicOnlyClick(page);
  await page.evaluate(() => window.sim.force.set('FIGHT')); await sleep(600);
  const h = await page.evaluate(() => { const m = document.getElementById('miniPlayer').getBoundingClientRect(), side = document.getElementById('side'), eh = document.getElementById('engHead').getBoundingClientRect();
    return { sw: document.documentElement.scrollWidth, miniR: Math.round(m.right), ehR: Math.round(eh.right), ehH: Math.round(eh.height), sideH: side.clientHeight, scene: Math.round(document.getElementById('scene').getBoundingClientRect().height) }; });
  check(h.sw <= 390 && h.miniR <= 391 && h.ehR <= 391, `[phone] mini player, Music only and Force banners fit (${JSON.stringify(h)})`);
  check(h.ehH < h.sideH * 0.7, `[phone] the header with both banners leaves room for the panel (${h.ehH} of ${h.sideH} px)`);
  check(h.scene >= 150, `[phone] the scene keeps its height with both banners (${h.scene})`);
  await ctx.close();
});

// ---- 7. every section opening and closing while a song plays and the game runs: no loop errors
await block('errors', async () => {
  const { ctx, page } = await open('errs', { music: true });
  await waitSongs(page); await playSong(page, 1);
  for (const id of SECS) { await setSec(page, id, true); await sleep(120); }
  await page.evaluate(() => window.sim.jump('FIGHT')); await sleep(300);
  await page.evaluate(() => { window.sim.punch(80); }); await sleep(300);
  for (const id of SECS) { await setSec(page, id, false); await sleep(120); }
  await page.evaluate(() => window.sim.jump('COOLDOWN')); await sleep(500);
  for (const e of await page.evaluate(() => window.sim.errors)) problems.push(`loop error: ${e}`);
  await ctx.close();
});

// ---- 8. a jukebox song with Music only off: the beat layer lights the strip in every state (Yarden 4.12:
// "when I play I see no effect" - it drew only in FIGHT). Beat on vs off, peak light over ~2.5 s per state.
await block('beat-any-state', async () => {
  const { ctx, page } = await open('beatall', { music: true });
  await waitSongs(page);
  // Music only is off by default: the whole game, not the beat on black
  await playSong(page, 0);
  const peak = (on) => page.evaluate(async (on) => {
    window.sim.brainLeds.beatOn = on; let best = 0;
    for (let i = 0; i < 50; i++) {
      await new Promise((r) => setTimeout(r, 50));
      let sum = 0; for (const c of window.sim.rig.cols) for (const v of c) sum += v; best = Math.max(best, sum);
    }
    return best;
  }, on);
  for (const st of ['IDLE']) { // WARMING / FIGHT take the music back from the jukebox (5.12), so a song plays on only in IDLE
    await page.evaluate((st) => window.sim.jump(st), st); await sleep(400);
    const off = await peak(false), on = await peak(true);
    check(on > off * 1.05 + 1, `${st} with a song playing: the beat adds light (peak ${off.toFixed(0)} -> ${on.toFixed(0)})`);
  }
  // no song: the beat layer is not drawn outside FIGHT (the idle glow breathes, so count draws, not light)
  await page.evaluate(() => window.sim.playlist.audio.pause()); await page.evaluate(() => window.sim.jump('IDLE')); await sleep(400);
  const draws = await page.evaluate(async () => {
    const b = window.sim.brainLeds, orig = b.drawBeat; let n = 0;
    b.beatOn = true; b.drawBeat = function (...a) { n++; return orig.apply(this, a); };
    await new Promise((r) => setTimeout(r, 1000)); b.drawBeat = orig; return n;
  });
  check(draws === 0, `IDLE, song paused: no beat drawn (${draws} draws in 1 s)`);
  await ctx.close();
});

// ---- 9. Force and Music only together
await block('force-musiconly', async () => {
  const { ctx, page } = await open('force', { music: true });
  const fstate = () => page.evaluate(() => ({ st: window.sim.state, f: window.sim.force.status?.target ?? null, banner: !document.getElementById('forceBanner').hidden, mo: !document.getElementById('musicOnlyBanner').hidden,
    on: [...document.querySelectorAll('#forceRow .forceBtn.on')].map((b) => b.dataset.force), punch: window.sim.sfx.mix.punch.on }));
  let s = await fstate();
  check(s.f === null && !s.banner && s.on.join() === '', `Force off at the start, no banner, "off" button on (${JSON.stringify(s)})`);
  await page.click('.forceBtn[data-force="FIGHT"]'); await sleep(1200);
  s = await fstate();
  check(s.st === 'FIGHT' && s.f === 'FIGHT' && s.banner && s.on.join() === 'FIGHT', `Force FIGHT: the game is in FIGHT, banner shown, button on (${JSON.stringify(s)})`);
  // a state chip jump elsewhere is refused while forced
  await page.evaluate(() => window.sim.jump('COOLDOWN')); await sleep(600);
  check((await fstate()).st === 'FIGHT', 'while forced, a jump to another state is refused');
  // Music only on / off while forced: independent
  await musicOnlyClick(page);
  s = await fstate();
  check(s.st === 'FIGHT' && s.f === 'FIGHT' && s.banner && s.mo && !s.punch, `Force FIGHT + Music only on: both banners, still FIGHT, punch muted (${JSON.stringify(s)})`);
  await page.click('#musicOnlyExit'); await sleep(300);
  s = await fstate();
  check(s.st === 'FIGHT' && s.f === 'FIGHT' && s.banner && !s.mo && s.punch, `Music only off: the force is untouched, the mixer is back (${JSON.stringify(s)})`);
  // Force off while Music only is on: the game runs on, Music only stays
  await musicOnlyClick(page);
  await page.click('#forceExit'); await sleep(400);
  s = await fstate();
  check(s.f === null && !s.banner && s.mo && !s.punch, `Stop forcing with Music only on: Music only stays (${JSON.stringify(s)})`);
  await page.click('#musicOnlyExit'); await sleep(300);
  // Force a state, Force another one: the second wins; Force off button
  await page.click('.forceBtn[data-force="WARMING"]'); await sleep(900);
  check((await fstate()).st === 'WARMING', 'Force SHOUT: the game goes to WARMING');
  await page.click('.forceBtn[data-force="IDLE"]'); await sleep(900);
  s = await fstate();
  check(s.st === 'IDLE' && s.f === 'IDLE', `Force STANDBY after SHOUT: the second force wins (${JSON.stringify(s)})`);
  await page.click('.forceBtn[data-force=""]'); await sleep(300);
  s = await fstate();
  check(s.f === null && !s.banner && s.on.join() === '', `the "off" button clears the force (${JSON.stringify(s)})`);
  // via the API, a bad state is refused and leaves nothing forced
  await page.evaluate(() => { try { window.sim.force.set('NOPE'); } catch { /* the page logs it */ } }); await sleep(200);
  check((await fstate()).f === null, 'sim.force.set("NOPE") forces nothing');
  // a forced game with a jukebox song: closing the Music section stops the song, the force stays
  await waitSongs(page); await playSong(page, 0);
  await page.evaluate(() => window.sim.force.set('IDLE')); await sleep(400);
  await setSec(page, 'music', false); await sleep(300);
  s = await fstate();
  check(await page.evaluate(() => window.sim.playlist.audio.paused) && s.f === 'IDLE' && s.st === 'IDLE', `Force + jukebox: closing Music stops the song, the force stays (${JSON.stringify(s)})`);
  await page.evaluate(() => window.sim.force.set(null)); await sleep(200);
  for (const e of await page.evaluate(() => window.sim.errors)) problems.push(`[force] loop error: ${e}`);
  await ctx.close();
});

// ---- put segments.json back
if (segs0) {
  const rp = await browser.newContext(); const q = await rp.newPage(); await q.goto(URL_);
  await q.evaluate(async (s) => { await fetch('/live/music-segments', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(s) }); }, segs0);
  await rp.close();
}
await browser.close();
console.log(results.join('\n'));
console.log(problems.length ? `PROBLEMS (${problems.length}):\n${problems.join('\n')}` : 'NO PROBLEMS');
process.exit(problems.length ? 1 : 0);
