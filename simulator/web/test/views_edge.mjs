// Edge-case check of the page layout (js/views.js) and the Music view (js/focus_music.js),
// the companion of views.mjs: isolation vs. the Controls state and localStorage, ambience while
// entering / leaving the Music view, jukebox corners (pause, wraparound, Stop in FIGHT, a song
// ending, End-before-Start, a seek during a fade-out), view switching (rapid, hashchange, bad hash),
// Controls row filtering per view, the phone width, and console errors.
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
const ALL = ['arena', 'music', 'punch', 'shout', 'ambience', 'flow', 'controls'];

/** A fresh browser context (empty localStorage) with one page; console errors and page errors go to problems. */
async function open(tag, { width = 1440, height = 900, hash = '', query = '', phone = false } = {}) {
  const ctx = await browser.newContext({ viewport: { width, height }, ...(phone ? { deviceScaleFactor: 2, hasTouch: true } : {}) });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => problems.push(`[${tag}] pageerror: ${e.message}`));
  page.on('console', (m) => { if (m.type() === 'error') problems.push(`[${tag}] console.error: ${m.text()}`); });
  await page.goto(URL_ + query + hash);
  await page.waitForFunction(() => window.sim && window.sim.currentView);
  return { ctx, page };
}
const block = async (name, fn) => { try { await fn(); } catch (e) { problems.push(`[${name}] test crashed: ${e.message.split('\n')[0]}`); } };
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

// ---- 1. isolation vs the Controls state and localStorage
await block('isolation', async () => {
  const { ctx, page } = await open('iso', { hash: '#music' });
  await waitSongs(page);
  const first = await mixOn(page);
  check(offOnes(first).length === Object.keys(first).length - 1 && first.music, `Music view on a fresh profile: only music is on (${offOnes(first)} off)`);

  // toggle Music only off and on: the mixer follows
  await page.click('.onlyToggle'); await sleep(200);
  check(mutedBeyondDefaults(await mixOn(page)).length === 0, 'Music only off: every channel back on (but the default-off ones)');
  await page.click('.onlyToggle'); await sleep(200);
  check(offOnes(await mixOn(page)).length === Object.keys(first).length - 1, 'Music only on again: other channels off again');

  // a Controls switch changed while isolated: apply -> reapply keeps the isolation on top
  await toggleItem(page, 'sound.shout'); await sleep(200);
  let m = await mixOn(page);
  check(!m.punch && !m.shout && m.music, `Controls switch while isolated: still only music on (${offOnes(m)} off)`);
  await toggleItem(page, 'sound.music'); await sleep(200);
  check(!(await mixOn(page)).music, 'Controls: music switched off while isolated silences music at once');
  await toggleItem(page, 'sound.music'); await sleep(200);
  check((await mixOn(page)).music, 'Controls: music switched back on while isolated');

  // leaving the view: the mixer equals the Controls state (the shout chime, off by default, was switched on; the warm-up heartbeat stays default-off)
  await page.evaluate(() => window.sim.view('arena')); await sleep(300);
  m = await mixOn(page);
  check(m.shout && offOnes(m).join() === 'heartwarm', `after leaving: the mixer follows Controls: shout (switched on) on, only the default-off warm-up heartbeat off (${offOnes(m)} off)`);
  await toggleItem(page, 'sound.shout'); await sleep(100);

  // nothing muted by the isolation is saved: any savePrefs() while isolated writes sfx.mix by reference
  await page.evaluate(() => window.sim.view('music')); await sleep(200);
  await page.evaluate(() => document.getElementById('soundBtn').click()); await sleep(50);
  await page.evaluate(() => document.getElementById('soundBtn').click()); await sleep(100); // savePrefs() runs on each click
  const s1 = await savedMix(page);
  check(mutedBeyondDefaults(s1).length === 0, `localStorage prefs.mix has no isolation-muted channel after soundBtn in the Music view (${offOnes(s1)} off)`);
  // the volume slider and "Reset volumes" also save the mix
  await page.evaluate(() => { const r = document.querySelector('.ctlItem[data-id="sound.music"] input[type=range]'); if (r) { r.value = '0.8'; r.dispatchEvent(new Event('input')); r.dispatchEvent(new Event('change')); } });
  await sleep(100);
  check(mutedBeyondDefaults(await savedMix(page)).length === 0, `localStorage prefs.mix has no muted channel beyond the default-off ones after a volume change in the Music view (${offOnes(await savedMix(page))} off)`);
  await page.evaluate(() => document.getElementById('mixReset').click()); await sleep(100);
  check(mutedBeyondDefaults(await savedMix(page)).length === 0, `localStorage prefs.mix has no muted channel beyond the default-off ones after Reset volumes in the Music view (${offOnes(await savedMix(page))} off)`);

  // reload to Arena with no Controls state ever saved: sound must be on
  await ctx.close();
  const b = await open('iso2', { hash: '#music' });
  await b.page.evaluate(() => document.getElementById('soundBtn').click());
  await b.page.evaluate(() => document.getElementById('soundBtn').click());
  const ctl = await b.page.evaluate(() => localStorage.getItem('sw-sim-controls-v1') ?? Object.keys(localStorage).filter((k) => /control/i.test(k)).join());
  await b.page.reload(); // closing the tab or reloading while the Music view is open (no chance to leave it first)
  await b.page.waitForFunction(() => window.sim && window.sim.currentView === 'music');
  await b.page.evaluate(() => window.sim.view('arena')); await sleep(300);
  const after = await mixOn(b.page);
  check(mutedBeyondDefaults(after).length === 0, `fresh profile (no Controls state saved): save in the Music view, reload, go to Arena: no channel stays muted but the default-off shout chime and warm-up heartbeat (${offOnes(after)} off; controls key: ${String(ctl).slice(0, 40)})`);
  const ctl2 = await b.page.evaluate(() => Object.fromEntries(Object.entries(JSON.parse(localStorage.getItem('sw-sim-controls-v1') || '{}')).filter(([, v]) => v === false)));
  check(Object.keys(ctl2).length === 0, `no Controls switch got saved as off by it (${Object.keys(ctl2)})`);
  await b.ctx.close();

  // every mixer channel has a Controls item, so leaving the view can restore it
  const c = await open('iso3', { hash: '#music' });
  const orphan = await c.page.evaluate(async () => {
    const { ITEMS } = await import('/simulator/web/js/controls.js');
    const ids = new Set(ITEMS.map((i) => i.mixId).filter(Boolean));
    return Object.keys(window.sim.sfx.mix).filter((k) => !ids.has(k));
  });
  check(orphan.length === 0, `every mixer channel is restored by a Controls item (no Controls item for: ${orphan})`);
  await c.ctx.close();
});

// ---- 2. heartbeat and wind already playing when the Music view opens
await block('ambience', async () => {
  const { ctx, page } = await open('amb', { hash: '#arena' });
  await page.evaluate(() => { window.sim.sfx.ensure(); window.sim.sfx.ctx.resume(); });
  await page.waitForFunction(() => window.sim.sfx.ctx.state === 'running', null, { timeout: 5000 });
  const gains = () => page.evaluate(() => { const b = window.sim.sfx.buses; return { wind: b.wind?.gain.value ?? null, heart: b['heart!']?.gain.value ?? null }; });
  await sleep(1500); // idle: wind is the state's sound
  const g0 = await gains();
  check(g0.wind > 0.05, `Arena idle: the wind channel is open (${JSON.stringify(g0)})`);
  await page.evaluate(() => window.sim.view('music')); await sleep(600);
  const g1 = await gains();
  check(g1.wind < 0.01 && (g1.heart ?? 0) < 0.01, `Music view: wind and heart channels silent (${JSON.stringify(g1)})`);
  await page.evaluate(() => window.sim.view('arena')); await sleep(600);
  const g2 = await gains();
  check(g2.wind > 0.05, `leaving the Music view: the wind comes back (${JSON.stringify(g2)})`);
  // heartbeat: present + WARMING
  await page.evaluate(() => window.sim.jump('WARMING')); await sleep(500);
  const st = await page.evaluate(() => window.sim.state);
  if (st === 'WARMING') {
    await sleep(800);
    await page.evaluate(() => window.sim.view('music')); await sleep(600);
    const h1 = await gains();
    check((h1.heart ?? 0) < 0.01, `WARMING, Music view: heart channel silent (${JSON.stringify(h1)})`);
    await page.evaluate(() => window.sim.view('arena')); await sleep(600);
    const h2 = await gains();
    check((h2.heart ?? 0) > 0.05, `WARMING, back in Arena: heart channel open again (${JSON.stringify(h2)})`);
  } else results.push(`ambience: WARMING not reached (${st}), heartbeat part skipped`);
  await ctx.close();
});

// ---- 3. jukebox corners
await block('jukebox', async () => {
  const { ctx, page } = await open('juke', { hash: '#music' });
  await waitSongs(page);
  await page.waitForFunction(() => window.sim.playlist.tracks.some((t) => t.candidate), null, { timeout: 15000 }).catch(() => {});
  await sleep(300);
  const N = await page.evaluate(() => window.sim.playlist.tracks.length);
  await playSong(page, 0);
  // pause, switch views, come back: still paused, same song, position kept
  await page.click('#musicPlay'); await sleep(200);
  const t0 = await page.evaluate(() => window.sim.playlist.audio.currentTime);
  await page.evaluate(() => window.sim.view('punch')); await sleep(300);
  await page.evaluate(() => window.sim.view('music')); await sleep(300);
  const p = await page.evaluate(() => ({ paused: window.sim.playlist.audio.paused, t: window.sim.playlist.audio.currentTime, idx: window.sim.playlist.idx, label: document.getElementById('musicPlay').getAttribute('aria-label'), mini: document.getElementById('mpToggle').getAttribute('aria-label') }));
  check(p.paused && p.idx === 0 && Math.abs(p.t - t0) < 0.5 && p.label === 'Play' && p.mini === 'Play', `pause + switch views keeps the pause (${JSON.stringify(p)})`);
  // resume from the mini player in another view
  await page.evaluate(() => window.sim.view('punch'));
  await page.click('#mpToggle'); await sleep(500);
  check(await page.evaluate(() => !window.sim.playlist.audio.paused), 'mini player resumes the song from another view');
  await page.evaluate(() => window.sim.view('music'));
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
  await page.evaluate(() => { const a = window.sim.playlist.audio; a.currentTime = 0.0; });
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
  await page.evaluate(() => window.sim.view('arena'));
  await page.evaluate(() => window.sim.jump('FIGHT')); await sleep(800);
  check(await page.evaluate(() => !window.sim.playlist.audio.paused), 'FIGHT with a jukebox song: the song plays on');
  await page.evaluate(() => window.sim.view('music'));
  await page.click('button[aria-label="Stop and give the music back to the game"]'); await sleep(500);
  check(await page.evaluate(() => window.sim.playlist.audio.paused && !window.sim.playlist.playing), 'Stop during FIGHT stops the song');
  const stopFight = await page.evaluate(() => ({ state: window.sim.state, mini: !document.getElementById('miniPlayer').hidden }));
  results.push(`note: Stop during FIGHT leaves the rest of that fight silent (the game starts music only at the next FIGHT): ${JSON.stringify(stopFight)}`);
  await page.evaluate(() => window.sim.jump('IDLE')); await sleep(300);
  // after Stop the game's own start/stop work again
  await page.evaluate(() => window.sim.view('arena'));
  await page.evaluate(() => window.sim.jump('FIGHT')); await sleep(1200);
  check(await page.evaluate(() => window.sim.playlist.playing && !window.sim.playlist.audio.paused), 'after Stop, a new FIGHT plays the playlist again');
  await page.evaluate(() => window.sim.jump('COOLDOWN')); await sleep(2500);
  check(await page.evaluate(() => window.sim.playlist.audio.paused), 'after Stop, the fight end stops the music again');
  await ctx.close();
});

// ---- 4. views: rapid switching, hashchange, bad hash
await block('views', async () => {
  const { ctx, page } = await open('views', { hash: '#arena' });
  const consistent = (label) => page.evaluate((label) => {
    const vis = [...document.querySelectorAll('.view')].filter((v) => !v.hidden).map((v) => v.id);
    const on = [...document.querySelectorAll('#viewTabs .viewTab')].filter((t) => t.classList.contains('on')).map((t) => t.dataset.view);
    const homes = ['controlsPanel', 'statusPanel', 'logPanel'].map((id) => { const e = document.getElementById(id); return e ? !!e.closest('.view:not([hidden]), #parked') : false; });
    return { vis, on, body: document.body.dataset.view, homes, view: window.sim.currentView };
  }, label);
  for (let i = 0; i < 60; i++) await page.evaluate((v) => window.sim.view(v), ALL[(i * 5 + 3) % 7]); // no waits
  let c = await consistent();
  check(c.vis.length === 1 && c.on.length === 1 && c.vis[0] === `view-${c.view}` && c.on[0] === c.view && c.body === c.view && c.homes.slice(0, 2).every(Boolean), `60 rapid switches: one view, one tab, panels placed (${JSON.stringify(c)})`);
  // rapid tab clicks
  for (let i = 0; i < 20; i++) await page.click(`#viewTabs .viewTab[data-view="${ALL[(i * 3) % 7]}"]`, { force: true });
  c = await consistent();
  check(c.vis.length === 1 && c.vis[0] === `view-${c.view}`, `20 rapid tab clicks: consistent (${JSON.stringify(c)})`);
  // hashchange from the URL
  await page.evaluate(() => { location.hash = '#punch'; }); await sleep(250);
  check(await page.evaluate(() => window.sim.currentView) === 'punch', 'hashchange to #punch switches the view');
  await page.evaluate(() => { location.hash = '#nonsense'; }); await sleep(250);
  const bad = await page.evaluate(() => ({ v: window.sim.currentView, hash: location.hash }));
  check(bad.v === 'arena', `unknown hash falls back to Arena (${JSON.stringify(bad)})`);
  check(bad.hash === '#arena' || bad.hash === '', `unknown hash is replaced in the URL (stays "${bad.hash}")`);
  await page.evaluate(() => { location.hash = ''; }); await sleep(200);
  check(await page.evaluate(() => window.sim.currentView) === 'arena', 'empty hash shows Arena');
  await page.evaluate(() => { location.hash = '#MUSIC'; }); await sleep(200);
  results.push(`note: #MUSIC (upper case) opens "${await page.evaluate(() => window.sim.currentView)}"`);
  await page.evaluate(() => window.sim.view('nope')); await sleep(100);
  check(await page.evaluate(() => window.sim.currentView) === 'arena', 'sim.view("nope") falls back to Arena');
  // back button after tab clicks (replaceState only: the history does not grow)
  const len0 = await page.evaluate(() => history.length);
  await page.click('#viewTabs .viewTab[data-view="flow"]'); await page.click('#viewTabs .viewTab[data-view="shout"]');
  check(await page.evaluate(() => history.length) === len0, 'tab clicks do not add history entries');
  await ctx.close();
  // loading with a bad hash / focus param conflicts
  let o = await open('bad', { hash: '#bogus' });
  check(await o.page.evaluate(() => window.sim.currentView) === 'arena', 'load with #bogus opens Arena');
  await o.ctx.close();
  o = await open('conf', { hash: '#punch', query: '?focus=music' });
  check(await o.page.evaluate(() => window.sim.currentView) === 'punch', '#punch wins over ?focus=music');
  await o.page.evaluate(() => window.sim.view('flow')); await o.page.goto(URL_ + '?focus=music'); await o.page.reload();
  await o.page.waitForFunction(() => window.sim && window.sim.currentView);
  check(await o.page.evaluate(() => window.sim.currentView) === 'music', '?focus=music beats the remembered view');
  await o.ctx.close();
});

// ---- 5. Controls filtering per view
await block('filter', async () => {
  const { ctx, page } = await open('filter');
  const rowsOf = async (v) => { await page.evaluate((v) => window.sim.view(v), v); await sleep(120); return page.evaluate(() => {
    const root = document.getElementById('controlsPanel');
    const rows = [...root.querySelectorAll('.ctlItem,.ctlFeature,.tun[data-tkey]')].filter((n) => !(n.matches('.tun') && n.closest('.ctlItem,.ctlFeature')));
    const keep = rows.filter((n) => !n.closest('.viewOut'));
    const emptyGroups = [...root.querySelectorAll('.ctlGroup')].filter((g) => !g.closest('.viewOut') && g.offsetParent && ![...g.querySelectorAll('.ctlItem,.ctlFeature,.tun[data-tkey]')].some((n) => !n.closest('.viewOut'))).map((g) => g.dataset.group);
    const emptyDetails = [...root.querySelectorAll('details.group')].filter((d) => !d.classList.contains('viewOut') && ![...d.querySelectorAll('.tun[data-tkey]')].some((t) => !t.closest('.viewOut'))).map((d) => d.querySelector('summary')?.textContent.trim());
    const strengthShown = [...root.querySelectorAll('.ctlItem')].filter((n) => !n.closest('.viewOut') && n.querySelector('input[aria-label$="strength"]')).map((n) => n.dataset.id);
    const previews = [...root.querySelectorAll('button[data-preview]')].filter((b) => !b.closest('.viewOut') && b.offsetParent).map((b) => b.dataset.preview);
    const visTools = [...root.querySelectorAll('.ctlTunTools,.ctlFid,.yamlBox,.ctlPresets,#ctlSearch')].filter((n) => n.offsetParent).map((n) => n.className || n.id);
    return { ids: keep.map((n) => n.dataset.id || n.dataset.tkey), emptyGroups, emptyDetails, strengthShown, previews, visTools, noMatch: [...root.querySelectorAll('.ctlNoMatch, .noMatch')].filter((n) => n.offsetParent).length };
  }); };
  const R = {};
  for (const v of ['music', 'punch', 'shout', 'ambience', 'flow', 'controls']) R[v] = await rowsOf(v);
  for (const v of Object.keys(R)) check(R[v].emptyGroups.length === 0 && R[v].emptyDetails.length === 0, `${v}: no group or fold without a visible row (${R[v].emptyGroups} ${R[v].emptyDetails})`);
  const has = (v, ids) => ids.every((i) => R[v].ids.includes(i)), none = (v, ids) => ids.every((i) => !R[v].ids.includes(i));
  check(has('music', ['sound.music', 'light.beat', 'light.drums']) && none('music', ['sound.punch', 'sound.heart', 'light.idle']), 'music: its rows only');
  check(has('punch', ['sound.punch', 'light.punch']) && none('punch', ['sound.music', 'sound.shout', 'light.shout']), 'punch: its rows only');
  check(has('shout', ['sound.shout', 'light.shout', 'light.meter', 'input.mic', 'shout_margin_db']) && none('shout', ['sound.punch', 'sound.music', 'light.idle', 'fight_duration_sec']), 'shout: its rows only');
  check(has('ambience', ['sound.wind', 'sound.heart']) && none('ambience', ['sound.punch', 'light.background', 'light.idle']), 'ambience: wind and heartbeat only');
  check(has('flow', ['sound.open', 'sound.victory', 'sound.defeat', 'light.fightstart', 'light.victory', 'light.idle', 'light.cooldown', 'fight_duration_sec']) && none('flow', ['sound.punch', 'sound.music', 'sound.heart', 'shout_margin_db']), 'flow: its rows only');
  // rows Meta added: strength sliders and previews sit with their rows
  check(R.music.strengthShown.includes('light.beat') && R.music.strengthShown.includes('light.drums') && R.music.previews.includes('light.beat') && R.music.previews.includes('light.drums'), `music: beat/drums strength and ▶ (${R.music.strengthShown} | ${R.music.previews})`);
  check(R.punch.strengthShown.includes('light.punch') && R.punch.previews.includes('light.punch'), 'punch: light strength and ▶');
  check(R.ambience.strengthShown.includes('sound.heart'), 'ambience: heartbeat strength slider');
  check(R.shout.previews.includes('light.shout') && R.shout.previews.includes('light.meter'), 'shout: shout and meter ▶');
  check(['light.idle', 'light.cooldown', 'light.fightstart', 'light.victory'].every((i) => R.flow.previews.includes(i)), `flow: idle/cooldown/fight start/victory ▶ (${R.flow.previews})`);
  check(R.controls.visTools.length > 0 && R.controls.ids.length >= 55, `All controls: tools and all rows (${R.controls.ids.length})`);
  for (const v of ['music', 'punch', 'ambience']) check(!R[v].visTools.length, `${v}: no preset/search/export tools (${R[v].visTools})`);

  // a search typed in All controls must not empty an area view
  await page.evaluate(() => window.sim.view('controls'));
  await page.fill('#ctlSearch', 'zzzznothing'); await sleep(200);
  await page.evaluate(() => window.sim.view('punch')); await sleep(200);
  const srch = await page.evaluate(() => ({ visibleRows: [...document.querySelectorAll('#controlsPanel .ctlItem')].filter((n) => n.offsetParent).length, search: document.getElementById('ctlSearch').offsetParent !== null, text: [...document.querySelectorAll('#controlsPanel')].map((p) => p.innerText).join('').includes('No matching') }));
  check(srch.visibleRows >= 2, `a search left in All controls does not blank the Punch view (${JSON.stringify(srch)})`);
  await page.evaluate(() => window.sim.view('controls')); await page.fill('#ctlSearch', '');
  await ctx.close();
});

// ---- 6. phone width: nothing clipped, no sideways scroll, LED panel whole
await block('phone', async () => {
  const { ctx, page } = await open('phone', { width: 390, height: 844, phone: true, hash: '#arena' });
  await page.evaluate(() => window.sim.sfx.ensure());
  for (const v of ALL) {
    await page.evaluate((v) => window.sim.view(v), v); await sleep(250);
    const r = await page.evaluate(() => {
      const W = window.innerWidth, out = [];
      const clipped = (e) => { for (let p = e.parentElement; p && p !== document.body; p = p.parentElement) { const o = getComputedStyle(p).overflowX; if (o !== 'visible') return true; } return false; };
      for (const e of document.querySelectorAll('body *')) {
        if (!e.offsetParent && getComputedStyle(e).position !== 'fixed') continue;
        const b = e.getBoundingClientRect(); if (!b.width || !b.height) continue;
        if ((b.right > W + 1 || b.left < -1) && !clipped(e)) out.push(`${e.tagName.toLowerCase()}${e.id ? '#' + e.id : ''}.${String(e.className).split(' ')[0]} ${Math.round(b.left)}..${Math.round(b.right)}`);
      }
      const led = document.getElementById('ledPanel'), lb = led.getBoundingClientRect(), strips = document.getElementById('strips').getBoundingClientRect();
      const ledBody = document.getElementById('ledBody');
      return { sw: document.documentElement.scrollWidth, over: out.slice(0, 6), ledL: Math.round(lb.left), ledR: Math.round(lb.right), ledScroll: led.scrollWidth - led.clientWidth, stripsW: Math.round(strips.width), stripsR: Math.round(strips.right), ledFolded: ledBody.hidden, panels: [...document.querySelectorAll('.view:not([hidden]) .panel, .stageCard')].filter((p) => p.offsetParent).map((p) => [p.id || p.className.split(' ')[1], Math.round(p.getBoundingClientRect().left), Math.round(p.getBoundingClientRect().right)]).filter(([, l, rr]) => l < 0 || rr > 391) };
    });
    check(r.sw <= 390, `[phone] ${v}: no sideways scroll (${r.sw})`);
    check(r.over.length === 0, `[phone] ${v}: nothing sticks out of the screen (${r.over.join('; ')})`);
    check(r.ledL >= 0 && r.ledR <= 391 && r.ledScroll <= 1 && (r.ledFolded || (r.stripsW > 200 && r.stripsR <= 391)), `[phone] ${v}: LED panel whole (${JSON.stringify({ l: r.ledL, r: r.ledR, scroll: r.ledScroll, strips: r.stripsW, folded: r.ledFolded })})`);
    check(r.panels.length === 0, `[phone] ${v}: panels inside the screen (${JSON.stringify(r.panels)})`);
  }
  // the header on a phone: mini player + tabs reachable while a song plays
  await page.evaluate(() => window.sim.view('music')); await waitSongs(page); await playSong(page, 1);
  for (const v of ['arena', 'punch']) {
    await page.evaluate((v) => window.sim.view(v), v); await sleep(200);
    const h = await page.evaluate(() => { const m = document.getElementById('miniPlayer').getBoundingClientRect(), t = document.getElementById('viewTabs').getBoundingClientRect(); return { sw: document.documentElement.scrollWidth, miniR: Math.round(m.right), miniH: Math.round(m.height), tabsR: Math.round(t.right) }; });
    check(h.sw <= 390 && h.miniR <= 391, `[phone] ${v} with the mini player: fits (${JSON.stringify(h)})`);
  }
  await ctx.close();
});

// ---- 7. every view while a song plays and the game runs: no loop errors
await block('errors', async () => {
  const { ctx, page } = await open('errs', { hash: '#music' });
  await waitSongs(page); await playSong(page, 1);
  for (const v of ALL) { await page.evaluate((v) => window.sim.view(v), v); await sleep(150); }
  await page.evaluate(() => window.sim.jump('FIGHT')); await sleep(300);
  await page.evaluate(() => { window.sim.punch(80); }); await sleep(300);
  await page.evaluate(() => window.sim.view('music')); await sleep(300);
  await page.evaluate(() => window.sim.jump('COOLDOWN')); await sleep(500);
  for (const e of await page.evaluate(() => window.sim.errors)) problems.push(`loop error: ${e}`);
  await ctx.close();
});

// ---- 8. a jukebox song with Music only off: the beat layer lights the strip in every state (Yarden 4.12:
// "when I play I see no effect" - it drew only in FIGHT). Beat on vs off, peak light over ~2.5 s per state.
await block('beat-any-state', async () => {
  const { ctx, page } = await open('beatall', { hash: '#music' });
  await waitSongs(page);
  await page.click('.onlyToggle'); await sleep(200); // Music only off: the whole game, not the beat on black
  await playSong(page, 0);
  const peak = (on) => page.evaluate(async (on) => {
    window.sim.brainLeds.beatOn = on; let best = 0;
    for (let i = 0; i < 50; i++) {
      await new Promise((r) => setTimeout(r, 50));
      let sum = 0; for (const c of window.sim.rig.cols) for (const v of c) sum += v; best = Math.max(best, sum);
    }
    return best;
  }, on);
  for (const st of ['IDLE', 'WARMING', 'COOLDOWN']) {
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
