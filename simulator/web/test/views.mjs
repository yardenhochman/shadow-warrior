// Headless check of the one-view page (js/side.js, side.css) and the Music section (js/focus_music.js):
//  - no tabs: no #viewTabs, no window.sim.view / currentView, no folds; every panel is in a section of the right-hand panel
//    (#side) which scrolls on its own, while the page itself never scrolls;
//  - every section (strip, controls, shout, music, music days, status, log) exists, opens, closes and keeps its open state across a reload;
//  - the arena stays put while the panel scrolls, at 1440x900 and on a phone (390x844: arena on top, panel below, scene at
//    least ~150 px tall, no sideways scroll); the engine header stays at the top of the panel;
//  - Music only is an explicit switch, off by default, persisted across reloads: opening the Music section mutes nothing, the
//    switch mutes the punch sound and shows the header banner, the banner's exit turns it off;
//  - a song started in the Music section keeps playing across the page and a fight start / end; seeking past the section end
//    keeps it; Start here saves through the bridge; candidates; Stop hands the music back; closing the section while a
//    jukebox song plays stops it;
//  - touch targets in the Force row and the arena action bar are at least 44 px high on the phone.
// Needs the bridge (Start here posts to /live/music-segments) and the MP3s in music/:
//   WLED_HOST= uv run simulator/live/bridge.py --no-ble --port <port> --host 127.0.0.1
//   SIM_URL=http://127.0.0.1:<port>/simulator/web/index.html PLAYWRIGHT_CORE=... CHROMIUM=... node simulator/web/test/views.mjs
// It changes music/segments.json for one song and puts the old value back at the end (the bridge
// rewrites the file without its final newline: `git checkout music/segments.json` in a test checkout).
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_CORE || 'playwright-core');

const URL = process.env.SIM_URL || 'http://127.0.0.1:8765/simulator/web/index.html';
const env = { ...process.env }; delete env.DISPLAY; delete env.WAYLAND_DISPLAY;
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM || undefined, headless: true, env,
  args: ['--autoplay-policy=no-user-gesture-required', '--ozone-platform=headless'] });
const problems = [], results = [];
const check = (ok, what) => { (ok ? results : problems).push(what); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const SECS = ['strip', 'controls', 'shout', 'music', 'days', 'status', 'log'];
const ready = (page) => page.waitForFunction(() => window.sim && window.sim.state === 'IDLE' && document.getElementById('side'));
const openSec = async (page, id) => { await page.evaluate((id) => { document.getElementById(`sec-${id}`).open = true; }, id); await sleep(150); };
const closeSec = async (page, id) => { await page.evaluate((id) => { document.getElementById(`sec-${id}`).open = false; }, id); await sleep(150); };
const secOpen = (page) => page.evaluate(() => Object.fromEntries([...document.querySelectorAll('details.sec')].map((d) => [d.dataset.sec, d.open])));
const mixPunch = (page) => page.evaluate(() => window.sim.sfx.mix.punch.on);
const bannerShown = (page) => page.evaluate(() => !document.getElementById('musicOnlyBanner').hidden);

/** The layout facts: the page does not scroll, the panel does; the arena's box. */
const layout = (page) => page.evaluate(() => {
  const side = document.getElementById('side'), sc = document.getElementById('scene').getBoundingClientRect(), sr = side.getBoundingClientRect();
  const eh = document.getElementById('engHead').getBoundingClientRect();
  return { docH: document.documentElement.scrollHeight, innerH: innerHeight, docTop: document.documentElement.scrollTop, bodyTop: document.body.scrollTop,
    sideScrollable: side.scrollHeight > side.clientHeight + 4, sideTop: side.scrollTop, sideR: { t: sr.top, l: sr.left, b: sr.bottom, h: sr.height },
    scene: { t: Math.round(sc.top * 10) / 10, l: Math.round(sc.left * 10) / 10, w: sc.width, h: sc.height, b: sc.bottom }, eh: { t: eh.top, h: eh.height },
    sw: document.documentElement.scrollWidth, iw: innerWidth };
});

// ---- desktop: one view, sections, scrolling, music, Music only
{
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
  await page.goto(URL); await ready(page);

  // no tabs, no views
  const gone = await page.evaluate(() => ({ tabs: !!document.getElementById('viewTabs'), more: !!document.getElementById('moreMenu'), view: typeof window.sim.view, cur: window.sim.currentView,
    folds: document.querySelectorAll('.foldBtn').length, viewEls: document.querySelectorAll('.view').length, plan: !!document.getElementById('view-plan') }));
  check(!gone.tabs && !gone.more && gone.view === 'undefined' && gone.cur === undefined && gone.folds === 0 && gone.viewEls === 0 && !gone.plan, `no tabs, no sim.view / currentView, no folds, no Plan (${JSON.stringify(gone)})`);
  check(await page.evaluate(() => document.querySelector('#side #engHead') !== null && document.querySelector('#scene').closest('#side') === null), 'the engine header is in the panel, the arena is not');

  // every section exists and holds its panels
  const holds = { strip: ['#ledPanel', '#strips'], controls: ['#controlsPanel', '#fxGallery', '#mixReset', '#ctlSearch', '#exportBtn'], shout: ['#shoutLoudBox', '#shoutPad', '#detectorPanel'],
    music: ['#musicView', '#musicOnly', '#musicFiles'], days: ['#mdStatus', '.mdList'], status: ['#statusPanel'], log: ['#logPanel'] };
  const meta = await page.evaluate((holds) => Object.fromEntries(Object.entries(holds).map(([id, sels]) => { const d = document.getElementById(`sec-${id}`);
    return [id, { exists: !!d && d.matches('details.sec') && d.dataset.sec === id && d.closest('#side') !== null, holds: sels.filter((s) => !(d && d.querySelector(s))) }]; })), holds);
  for (const id of SECS) check(meta[id].exists && !meta[id].holds.length, `section ${id}: exists in the panel and holds its parts (missing: ${meta[id].holds})`);
  check(await page.evaluate(() => document.getElementById('exportBtn').closest('#sec-controls') !== null && document.getElementById('shoutBtn').closest('#side') === null
    && ['scene', 'presenceToggle', 'shoutBtn', 'stateChips'].every((i) => document.getElementById(i).closest('.stage'))), 'Export YAML is in Controls; the arena parts (chips, scene, presence, SHOUT) are on the left');
  check(await page.evaluate(() => document.querySelectorAll('.punch[data-power]').length === 3 && [...document.querySelectorAll('.punch[data-power]')].every((b) => b.closest('.stage'))), 'Jab / Hook / Heavy are in the arena');

  // open / close each, state remembered across a reload
  for (const id of SECS) {
    await openSec(page, id); const o = (await secOpen(page))[id];
    await closeSec(page, id); const c = (await secOpen(page))[id];
    check(o === true && c === false, `section ${id}: opens and closes (${o}/${c})`);
  }
  // click on the summary toggles too
  await page.click('#sec-log > summary'); await sleep(100);
  check((await secOpen(page)).log === true, 'a click on the section title opens it');
  await page.click('#sec-log > summary'); await sleep(100);
  check((await secOpen(page)).log === false, 'and closes it');
  // set a pattern different from the default and reload
  const pattern = { strip: false, controls: true, shout: true, music: false, days: true, status: true, log: false };
  for (const [id, on] of Object.entries(pattern)) { await page.evaluate(([id, on]) => { document.getElementById(`sec-${id}`).open = on; }, [id, on]); }
  await sleep(200);
  const stored = await page.evaluate(() => JSON.parse(localStorage.getItem('sw-sim-sections-v1') || '{}'));
  check(JSON.stringify(stored) === JSON.stringify(pattern) || Object.entries(pattern).every(([k, v]) => stored[k] === v), `open state is saved in sw-sim-sections-v1 (${JSON.stringify(stored)})`);
  await page.reload(); await ready(page); await sleep(300);
  const back = await secOpen(page);
  check(JSON.stringify(back) === JSON.stringify(pattern), `open state survives a reload (${JSON.stringify(back)})`);
  // a broken stored value does not break the page
  await page.evaluate(() => localStorage.setItem('sw-sim-sections-v1', '{not json')); await page.reload(); await ready(page);
  check(await page.evaluate(() => document.querySelectorAll('details.sec').length === 7), 'a corrupt sections value: the page still loads with its seven sections');
  await page.evaluate(() => localStorage.removeItem('sw-sim-sections-v1')); await page.reload(); await ready(page);
  for (const id of SECS) await openSec(page, id);   // everything open: the panel is long

  // the page does not scroll, the panel does; the arena stays put
  const l0 = await layout(page);
  check(l0.docH === l0.innerH && l0.docTop === 0, `desktop: the page itself does not scroll (scrollHeight ${l0.docH} = innerHeight ${l0.innerH})`);
  check(l0.sideScrollable, 'desktop: the panel has its own scroll (content taller than the panel)');
  check(l0.scene.l < l0.sideR.l && l0.scene.w > 300 && l0.scene.h > 200, `desktop: the arena is left of the panel (scene ${JSON.stringify(l0.scene)}, panel left ${Math.round(l0.sideR.l)})`);
  await page.evaluate(() => { const s = document.getElementById('side'); s.scrollTop = s.scrollHeight; }); await sleep(250);
  const l1 = await layout(page);
  check(l1.sideTop > 200, `desktop: the panel scrolled to the bottom (scrollTop ${Math.round(l1.sideTop)})`);
  check(l1.scene.t === l0.scene.t && l1.scene.l === l0.scene.l && l1.docTop === 0 && l1.bodyTop === 0, `desktop: the arena stays put while the panel scrolls (top ${l0.scene.t} -> ${l1.scene.t}, page scrollTop ${l1.docTop})`);
  // the wheel over the panel scrolls the panel, not the page
  await page.evaluate(() => { document.getElementById('side').scrollTop = 0; });
  const sbox = await page.evaluate(() => { const r = document.getElementById('side').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; });
  await page.mouse.move(sbox.x, sbox.y); await page.mouse.wheel(0, 600); await sleep(300);
  const l2 = await layout(page);
  check(l2.sideTop > 100 && l2.docTop === 0 && l2.scene.t === l0.scene.t, `desktop: the mouse wheel over the panel scrolls the panel only (panel ${Math.round(l2.sideTop)}, page ${l2.docTop})`);
  // the engine header stays at the top of the panel
  const eh = await page.evaluate(() => { const s = document.getElementById('side').getBoundingClientRect(), e = document.getElementById('engHead').getBoundingClientRect(); return { dt: e.top - s.top, vis: e.bottom > s.top && e.top < s.bottom, h: e.height, st: document.getElementById('ehState').textContent }; });
  check(Math.abs(eh.dt) <= 4 && eh.vis && /STANDBY|SHOUT|FIGHT|COOLDOWN|OFF/.test(eh.st), `desktop: the engine header stays at the top of the panel while it is scrolled (${JSON.stringify(eh)})`);
  // the header is live: the state follows the game
  await page.evaluate(() => window.sim.jump('FIGHT')); await sleep(500);
  check(await page.evaluate(() => /FIGHT/.test(document.getElementById('ehState').textContent)), 'the engine header shows FIGHT in a fight');
  await page.evaluate(() => window.sim.jump('IDLE')); await sleep(300);
  // the arena controls still work while the panel is scrolled
  await page.evaluate(() => window.sim.jump('FIGHT')); await sleep(300);
  const p0 = await page.evaluate(() => document.getElementById('punches').textContent);
  await page.click('.punch[data-power="55"]'); await sleep(300);
  check(await page.evaluate((p0) => document.getElementById('punches').textContent !== p0, p0), 'a Hook button in the arena punches while the panel is scrolled');
  await page.evaluate(() => window.sim.jump('IDLE')); await sleep(300);
  await page.evaluate(() => { document.getElementById('side').scrollTop = 0; });

  // ---- music: the list, play, Music only
  await closeSec(page, 'music'); await openSec(page, 'music');
  await page.waitForFunction(() => document.querySelectorAll('#songList .songBtn').length >= 20, null, { timeout: 15000 });
  results.push(`music: ${await page.evaluate(() => document.querySelectorAll('#songList .songBtn').length)} songs listed`);
  await page.evaluate(() => document.querySelectorAll('#songList .songBtn')[1].scrollIntoView({ block: 'center' }));
  await page.click('#songList .songBtn >> nth=1');
  await page.waitForFunction(() => { const a = window.sim.playlist.audio; return !a.paused && a.currentTime > 0.5; }, null, { timeout: 15000 });
  const isoOff = await page.evaluate(() => ({ punch: window.sim.sfx.mix.punch.on, only: document.getElementById('musicOnly').checked, banner: !document.getElementById('musicOnlyBanner').hidden }));
  check(isoOff.punch && !isoOff.only && !isoOff.banner, `opening the Music section mutes nothing: Music only is off by default (${JSON.stringify(isoOff)})`);
  check(await page.evaluate(() => !document.getElementById('miniPlayer').hidden && document.getElementById('mpText').textContent.length > 0), 'mini player shows while a song plays');
  await page.evaluate(() => document.getElementById('musicOnly').scrollIntoView({ block: 'center' }));
  await page.click('label:has(#musicOnly)'); await sleep(250);
  const isoOn = await page.evaluate(() => ({ punch: window.sim.sfx.mix.punch.on, music: window.sim.sfx.mix.music.on, banner: !document.getElementById('musicOnlyBanner').hidden, text: document.getElementById('musicOnlyText').textContent }));
  check(!isoOn.punch && isoOn.music && isoOn.banner && /MUSIC ONLY/.test(isoOn.text), `the Music only switch: punch sound off, music on, the header banner shows (${JSON.stringify(isoOn)})`);
  await page.evaluate(() => window.sim.punch(90)); await sleep(150);
  const lit = await page.evaluate(() => { let s = 0; for (const c of window.sim.rig.cols) for (let i = 0; i < c.length; i++) s += c[i]; return s; });
  results.push(`music only: LED sum after a punch ${lit.toFixed(1)} (beat layer only)`);
  // a punch may wake the arena (SHOUT takes the music back from the jukebox, 5.12): back to STANDBY and the song again
  await page.evaluate(() => window.sim.jump('IDLE')); await sleep(200);
  await page.click('#songList .songBtn >> nth=1');
  await page.waitForFunction(() => { const a = window.sim.playlist.audio; return !a.paused && a.currentTime > 0.5; }, null, { timeout: 15000 });
  // it stays on with the Music section closed? closing stops the jukebox song, Music only itself stays
  // (checked below). First: seek past the section end keeps the song.
  const before = await page.evaluate(() => ({ idx: window.sim.playlist.idx, seg: window.sim.playlist.segments[window.sim.playlist.current.file] }));
  const dur = await page.evaluate(() => window.sim.playlist.audio.duration);
  const target = Math.min(dur - 8, (before.seg?.end ?? dur / 2) + 5);
  await page.evaluate((t) => { const s = document.getElementById('musicSeek'); s.value = String(t); s.dispatchEvent(new Event('input')); s.dispatchEvent(new Event('change')); }, target);
  await sleep(2500);
  const after = await page.evaluate(() => ({ idx: window.sim.playlist.idx, t: window.sim.playlist.audio.currentTime, paused: window.sim.playlist.audio.paused }));
  check(after.idx === before.idx && after.t >= target && !after.paused, `seek to ${target.toFixed(1)} s past the section end keeps the song (${JSON.stringify(after)})`);

  // Music only is on every part of the page: scroll the panel to the status section, the banner is in the header
  await page.evaluate(() => { const s = document.getElementById('side'); s.scrollTop = s.scrollHeight; }); await sleep(200);
  check(await page.evaluate(() => { const b = document.getElementById('musicOnlyBanner').getBoundingClientRect(), s = document.getElementById('side').getBoundingClientRect(); return !document.getElementById('musicOnlyBanner').hidden && b.top >= s.top - 2 && b.bottom <= s.bottom && !window.sim.sfx.mix.punch.on; }),
    'Music only: the header banner stays visible at the top of the scrolled panel, punch sound still muted');
  await page.evaluate(() => { document.getElementById('side').scrollTop = 0; });
  // the Music section closed: the jukebox song stops, Music only stays on (it is a switch, not a view)
  await closeSec(page, 'music');
  const closed = await page.evaluate(() => ({ paused: window.sim.playlist.audio.paused, jb: window.sim.playlist.playing, punch: window.sim.sfx.mix.punch.on, banner: !document.getElementById('musicOnlyBanner').hidden }));
  check(closed.paused && !closed.punch && closed.banner, `closing the Music section while a jukebox song plays stops the song; Music only stays on (${JSON.stringify(closed)})`);
  // the header exit turns it off
  await page.click('#musicOnlyExit'); await sleep(300);
  const off = await page.evaluate(() => ({ banner: document.getElementById('musicOnlyBanner').hidden, punch: window.sim.sfx.mix.punch.on, box: document.getElementById('musicOnly').checked }));
  check(off.banner && off.punch && !off.box, `the header exit switches Music only off, the mixer is back, the Music switch follows (${JSON.stringify(off)})`);
  // the game gets its music back: a fight plays a playlist song
  await page.evaluate(() => window.sim.jump('FIGHT')); await sleep(1500);
  const fightMusic = await page.evaluate(() => ({ playing: window.sim.playlist.playing && !window.sim.playlist.audio.paused, cand: !!window.sim.playlist.current?.candidate }));
  check(fightMusic.playing && !fightMusic.cand, `after the Music section closed, a fight plays the game's own music (${JSON.stringify(fightMusic)})`);
  await page.evaluate(() => window.sim.jump('COOLDOWN')); await sleep(2000);
  await page.evaluate(() => window.sim.jump('IDLE')); await sleep(300);

  // a fight start takes the music back from a jukebox song (5.12: a jukebox song left on kept the next fight silent)
  await openSec(page, 'music');
  await page.waitForFunction(() => document.querySelectorAll('#songList .songBtn').length >= 20);
  await page.evaluate(() => document.querySelectorAll('#songList .songBtn')[1].scrollIntoView({ block: 'center' }));
  await page.click('#songList .songBtn >> nth=1');
  await page.waitForFunction(() => { const a = window.sim.playlist.audio; return !a.paused && a.currentTime > 0.5; }, null, { timeout: 15000 });
  await page.evaluate(() => window.sim.jump('FIGHT')); await sleep(800);
  const taken = await page.evaluate(() => ({ playing: window.sim.playlist.playing && !window.sim.playlist.audio.paused, cand: !!window.sim.playlist.current?.candidate, open: document.getElementById('sec-music').open }));
  check(taken.playing && !taken.cand && taken.open, `a fight start plays the arena's own track over a jukebox song; the Music section stays open (${JSON.stringify(taken)})`);
  await page.evaluate(() => window.sim.jump('COOLDOWN')); await sleep(6000);
  const faded = await page.evaluate(() => ({ playing: window.sim.playlist.playing && !window.sim.playlist.audio.paused }));
  check(!faded.playing, `the fight's music is gone 6 s into COOLDOWN (${JSON.stringify(faded)})`);
  await page.evaluate(() => window.sim.jump('IDLE')); await sleep(300);

  // Stop hands the music back; the game's next fight skips candidates
  const candIdx = await page.evaluate(() => window.sim.playlist.tracks.findIndex((t) => t.candidate));
  if (candIdx >= 0) {
    await page.evaluate((i) => document.querySelectorAll('#songList .songBtn')[i].scrollIntoView({ block: 'center' }), candIdx);
    await page.click(`#songList .songBtn >> nth=${candIdx}`); await sleep(800);
    check(await page.evaluate(() => window.sim.playlist.current.candidate === true), 'a candidate plays when picked');
  } else { results.push('no candidates listed (music/candidates.tsv empty): candidate checks skipped'); await page.evaluate(() => document.querySelectorAll('#songList .songBtn')[3].scrollIntoView({ block: 'center' })); await page.click('#songList .songBtn >> nth=3'); await sleep(800); }
  await page.evaluate(() => document.querySelector('button[aria-label="Stop and give the music back to the game"]').scrollIntoView({ block: 'center' }));
  await page.click('button[aria-label="Stop and give the music back to the game"]'); await sleep(300);
  check(await page.evaluate(() => window.sim.playlist.audio.paused), 'Stop pauses the song');
  await page.evaluate(() => window.sim.jump('FIGHT')); await sleep(1200);
  const fight = await page.evaluate(() => ({ cand: !!window.sim.playlist.current?.candidate, playing: window.sim.playlist.playing }));
  check(fight.playing && !fight.cand, `after Stop the game's fight plays a playlist song, not a candidate (${JSON.stringify(fight)})`);
  await page.evaluate(() => window.sim.jump('IDLE')); await sleep(300);

  // Start here saves through the bridge (restored below)
  await page.evaluate(() => document.querySelectorAll('#songList .songBtn')[2].scrollIntoView({ block: 'center' }));
  await page.click('#songList .songBtn >> nth=2');
  await page.waitForFunction(() => window.sim.playlist.audio.currentTime > 1, null, { timeout: 15000 });
  const file = await page.evaluate(() => window.sim.playlist.current.file);
  const orig = await page.evaluate(async (f) => (await (await fetch('/live/music-segments', { cache: 'no-store' })).json())[f] ?? null, file);
  const others = await page.evaluate(async () => Object.keys(await (await fetch('/live/music-segments', { cache: 'no-store' })).json()).length);
  await page.evaluate(() => document.querySelector('button[aria-label="Start the fight section at the play position"]').scrollIntoView({ block: 'center' }));
  await page.click('button[aria-label="Start the fight section at the play position"]');
  await page.waitForFunction(() => /Saved/.test(document.querySelector('.deckStatus').textContent), null, { timeout: 5000 });
  const saved = await page.evaluate(async (f) => { const j = await (await fetch('/live/music-segments', { cache: 'no-store' })).json(); return { seg: j[f], n: Object.keys(j).length }; }, file);
  check(saved.seg && saved.seg.start > 0.5 && saved.n >= others, `Start here saved ${file}: ${JSON.stringify(saved.seg)}, other songs kept (${saved.n} >= ${others})`);
  // restored on a reload of the page
  await page.reload(); await ready(page);
  await page.waitForFunction(() => window.sim.playlist.segments && Object.keys(window.sim.playlist.segments).length > 0, null, { timeout: 10000 }).catch(() => {});
  const restored = await page.evaluate((f) => window.sim.playlist.segments[f] ?? null, file);
  check(restored && Math.abs(restored.start - saved.seg.start) < 0.05, `Start here is restored after a reload (${JSON.stringify(restored)})`);
  await page.evaluate(async ([f, o]) => {
    const j = await (await fetch('/live/music-segments', { cache: 'no-store' })).json();
    if (o) j[f] = o; else delete j[f];
    await fetch('/live/music-segments', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(j) });
  }, [file, orig]);

  // the mini player's title opens the Music section
  await page.evaluate(() => { for (const id of ['music']) document.getElementById(`sec-${id}`).open = true; });
  await page.waitForFunction(() => document.querySelectorAll('#songList .songBtn').length >= 20);
  await page.evaluate(() => document.querySelectorAll('#songList .songBtn')[1].scrollIntoView({ block: 'center' }));
  await page.click('#songList .songBtn >> nth=1'); await page.waitForFunction(() => !window.sim.playlist.audio.paused);
  await page.evaluate(() => { document.getElementById('sec-music').open = false; }); await sleep(300);  // closing stops it: start a game song for the mini player
  await page.evaluate(() => window.sim.jump('FIGHT')); await sleep(1200);
  check(await page.evaluate(() => !document.getElementById('miniPlayer').hidden), 'mini player shows during a game fight song');
  await page.click('#mpTitle'); await sleep(900);
  check(await page.evaluate(() => document.getElementById('sec-music').open), 'the mini player title opens the Music section');
  const lm = await layout(page);
  check(lm.docTop === 0 && lm.docH === lm.innerH, `opening Music from the mini player scrolls the panel, not the page (page scrollTop ${lm.docTop})`);
  await page.evaluate(() => window.sim.jump('IDLE')); await sleep(300);
  for (const e of await page.evaluate(() => window.sim.errors)) problems.push(`loop error: ${e}`);
  await ctx.close();
}

// ---- Music only persists across reloads (desktop profile)
{
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => problems.push(`[persist] pageerror: ${e.message}`));
  await page.goto(URL); await ready(page); await sleep(300);
  check(!(await page.evaluate(() => document.getElementById('musicOnly').checked)) && !(await bannerShown(page)) && await mixPunch(page), 'fresh profile: Music only off, no banner, punch sound on');
  await openSec(page, 'music');
  await page.evaluate(() => document.getElementById('musicOnly').scrollIntoView({ block: 'center' }));
  await page.click('label:has(#musicOnly)'); await sleep(250);
  await page.reload(); await ready(page); await sleep(500);
  check(await page.evaluate(() => document.getElementById('musicOnly').checked && !document.getElementById('musicOnlyBanner').hidden && !window.sim.sfx.mix.punch.on), 'Music only switched on survives a reload (switch, header banner, punch muted)');
  await closeSec(page, 'music'); await sleep(200);
  check(await page.evaluate(() => !window.sim.sfx.mix.punch.on && !document.getElementById('musicOnlyBanner').hidden), 'with the Music section closed Music only still holds');
  await page.click('#musicOnlyExit'); await sleep(250);
  await page.reload(); await ready(page); await sleep(500);
  check(await page.evaluate(() => !document.getElementById('musicOnly').checked && document.getElementById('musicOnlyBanner').hidden && window.sim.sfx.mix.punch.on), 'switched off by the header exit it stays off after a reload');
  await ctx.close();
}

// ---- phone: arena on top, panel below, Force and arena touch targets
{
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => problems.push(`[phone] pageerror: ${e.message}`));
  await page.goto(URL); await ready(page);
  for (const id of SECS) await openSec(page, id);
  const p0 = await layout(page);
  check(p0.sw <= 390, `[phone] no sideways scroll (${p0.sw})`);
  check(p0.docH === p0.innerH && p0.docTop === 0, `[phone] the page itself does not scroll (scrollHeight ${p0.docH} = innerHeight ${p0.innerH})`);
  check(p0.scene.b <= p0.sideR.t + 2 && p0.scene.t < p0.sideR.t, `[phone] the arena is on top, the panel below it (scene bottom ${Math.round(p0.scene.b)}, panel top ${Math.round(p0.sideR.t)})`);
  check(p0.scene.h >= 150 && p0.scene.w > 300, `[phone] the scene is at least 150 px tall (${Math.round(p0.scene.h)} x ${Math.round(p0.scene.w)})`);
  check(p0.sideR.h > 250, `[phone] the panel has room below the arena (${Math.round(p0.sideR.h)} px)`);
  check(p0.sideScrollable, '[phone] the panel has its own scroll');
  await page.evaluate(() => { const s = document.getElementById('side'); s.scrollTop = s.scrollHeight; }); await sleep(250);
  const p1 = await layout(page);
  check(p1.sideTop > 300 && p1.scene.t === p0.scene.t && p1.docTop === 0, `[phone] scrolling the panel to the bottom leaves the arena in place (scene top ${p0.scene.t} -> ${p1.scene.t}, page ${p1.docTop})`);
  check(await page.evaluate(() => { const r = document.getElementById('scene').getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight && r.height >= 150; }), '[phone] the scene is still visible and at least 150 px tall after scrolling the panel');
  check(p1.sw <= 390, `[phone] no sideways scroll after scrolling (${p1.sw})`);
  const eh = await page.evaluate(() => { const s = document.getElementById('side').getBoundingClientRect(), e = document.getElementById('engHead').getBoundingClientRect(); return { dt: e.top - s.top, h: e.height, bottom: e.bottom, sideB: s.bottom }; });
  check(Math.abs(eh.dt) <= 4 && eh.h < 300, `[phone] the engine header stays at the top of the panel when it scrolls (${JSON.stringify(eh)})`);
  // touch targets
  const forceH = await page.evaluate(() => [...document.querySelectorAll('#forceRow .forceBtn')].map((b) => Math.round(b.getBoundingClientRect().height)));
  check(forceH.length === 5 && forceH.every((h) => h >= 44), `[phone] the five Force buttons are at least 44 px high (${forceH})`);
  const actH = await page.evaluate(() => [...document.querySelectorAll('#shoutBtn, .punch[data-power]')].map((b) => Math.round(b.getBoundingClientRect().height)));
  check(actH.length === 4 && actH.every((h) => h >= 44), `[phone] SHOUT / Jab / Hook / Heavy at least 44 px high (${actH})`);
  const pres = await page.evaluate(() => Math.round(document.querySelector('#presenceToggle').closest('label').getBoundingClientRect().height));
  check(pres >= 44, `[phone] the presence toggle row is at least 44 px high (${pres})`);
  // the arena controls reach the page: all four fit inside the screen
  check(await page.evaluate(() => [...document.querySelectorAll('#actionBar button, #actionBar label')].every((b) => { const r = b.getBoundingClientRect(); return r.left >= 0 && r.right <= innerWidth + 1; })), '[phone] the arena action bar fits the screen width');
  // every section on the phone: no sideways scroll, nothing sticks out
  for (const id of SECS) {
    await page.evaluate((id) => { for (const d of document.querySelectorAll('details.sec')) d.open = d.dataset.sec === id; }, id); await sleep(200);
    const r = await page.evaluate(() => { const side = document.getElementById('side'); side.scrollTop = side.scrollHeight; return { sw: document.documentElement.scrollWidth, ssw: side.scrollWidth - side.clientWidth, docTop: document.documentElement.scrollTop }; });
    check(r.sw <= 390 && r.ssw <= 1 && r.docTop === 0, `[phone] only ${id} open: no sideways scroll (${JSON.stringify(r)})`);
  }
  // Music only on the phone: the banner shows in the header; its exit is at least 44 px
  await openSec(page, 'music');
  await page.evaluate(() => document.getElementById('musicOnly').scrollIntoView({ block: 'center' }));
  await page.click('label:has(#musicOnly)'); await sleep(250);
  check(await bannerShown(page) && !(await mixPunch(page)), '[phone] the Music only switch shows the banner and mutes the punch sound');
  const exitH = await page.evaluate(() => Math.round(document.getElementById('musicOnlyExit').getBoundingClientRect().height));
  check(exitH >= 44, `[phone] the Music only exit is at least 44 px high (${exitH})`);
  await page.reload(); await ready(page); await sleep(500);
  check(await page.evaluate(() => document.getElementById('musicOnly').checked && !document.getElementById('musicOnlyBanner').hidden && !window.sim.sfx.mix.punch.on), '[phone] Music only survives a reload (switch, banner, punch muted)');
  await page.click('#musicOnlyExit'); await sleep(200);
  await page.reload(); await ready(page); await sleep(500);
  check(await page.evaluate(() => !document.getElementById('musicOnly').checked && document.getElementById('musicOnlyBanner').hidden && window.sim.sfx.mix.punch.on), '[phone] switched off it stays off after a reload');
  // sections remembered on the phone too
  const st = await secOpen(page);
  check(st.music === true && st.strip === false && st.controls === false, `[phone] the section state is remembered across the reload (${JSON.stringify(st)})`);
  for (const e of await page.evaluate(() => window.sim.errors)) problems.push(`[phone] loop error: ${e}`);
  await ctx.close();
}

await browser.close();
console.log(results.join('\n'));
console.log(problems.length ? `PROBLEMS (${problems.length}):\n${problems.join('\n')}` : 'NO PROBLEMS');
process.exit(problems.length ? 1 : 0);
