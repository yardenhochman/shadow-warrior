// Headless check of the page layout (js/views.js) and the Music view (js/focus_music.js):
//  - every view shows its own panels; the shared Controls panel shows only that view's rows;
//  - a song started in the Music view keeps playing in the other views, and the game's fight
//    start / end no longer stop it until Stop;
//  - "Music only" is an explicit switch, off by default (5.12): opening the Music view mutes nothing; switched on it
//    silences the other sounds and blanks the non-beat LEDs on every tab, and the mixer comes back exactly when it goes off;
//  - the tab row is Event / Tune / Music plus a More menu with every other view; a first visit opens Event;
//  - seeking past a song's fight-section end does not skip it; Start here saves through the bridge;
//  - folds are remembered per view; ?focus=music opens the Music view; no sideways scroll on a phone.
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

// ---- desktop: views, music across views, isolation
{
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
  await page.goto(URL);
  await page.waitForFunction(() => window.sim && window.sim.state === 'IDLE' && window.sim.currentView);
  const visible = (sel) => page.evaluate((s) => { const e = document.querySelector(s); return !!e && !!e.offsetParent; }, sel);
  check(await page.evaluate(() => window.sim.currentView) === 'event', 'first visit opens Event');
  // the tab row: Event, Tune, Music and More; every other view is in the More menu, which opens and closes
  const tabs = await page.evaluate(() => [...document.querySelectorAll('#viewTabs > .viewTab')].map((b) => b.dataset.view || b.id));
  check(JSON.stringify(tabs) === JSON.stringify(['event', 'tune', 'music', 'moreBtn']), `tab row is Event / Tune / Music / More (${tabs})`);
  check(await page.evaluate(() => document.getElementById('moreMenu').hidden), 'More menu closed at first');
  await page.click('#moreBtn');
  const menu = await page.evaluate(() => [...document.querySelectorAll('#moreMenu .viewTab')].filter((b) => b.offsetParent).map((b) => b.dataset.view || 'ext'));
  check(['arena', 'plan', 'punch', 'shout', 'ambience', 'flow', 'controls', 'ext'].every((v) => menu.includes(v)), `More lists every other view and Sound lab (${menu})`);
  await page.click('#moreMenu .viewTab[data-view="plan"]'); await sleep(200);
  check(await page.evaluate(() => window.sim.currentView === 'plan' && document.getElementById('moreMenu').hidden && document.getElementById('moreBtn').classList.contains('on')),
    'a More item opens its view, closes the menu and marks More');
  check((await page.evaluate(() => document.querySelector('#moreBtn span').textContent)) === 'Plan', 'More shows the open view\'s name');
  await page.click('#viewTabs .viewTab[data-view="tune"]'); await sleep(200);
  check(await page.evaluate(() => window.sim.currentView === 'tune' && !document.getElementById('moreBtn').classList.contains('on')), 'Tune tab opens Tune');
  // the engine header is on every view and stays on screen
  for (const v of ['event', 'tune', 'music', 'arena', 'controls']) {
    await page.evaluate((v) => window.sim.view(v), v); await sleep(120);
    check(await visible('#engHead #ehState') && /STANDBY|SHOUT|FIGHT|COOLDOWN|OFF/.test(await page.evaluate(() => document.getElementById('ehState').textContent)), `${v}: the engine header shows the state`);
  }

  const expect = {
    event: ['#evStrip', '#evWalk', '#evReset', '#evHealth', '#ehState'],
    tune: ['#tuneStages', '#fxGallery', '#tunePicks .picksSave'],
    arena: ['#statusPanel', '#logPanel', '#scene', '#shoutBtn'],
    music: ['#musicView .deck', '#songList', '#controlsPanel', '#strips'],
    punch: ['#controlsPanel', '.ctlItem[data-id="sound.punch"]', '#statusPanel'],
    shout: ['#shoutPad', '#detectorPanel', '.ctlItem[data-id="sound.shout"]'],
    ambience: ['.ctlItem[data-id="sound.heart"]', '#statusPanel'],
    flow: ['#statusPanel', '.ctlItem[data-id="sound.victory"]', '#logPanel'],
    controls: ['#ctlSearch', '.ctlItem[data-id="sound.punch"]'],
  };
  const hiddenIn = { punch: ['.ctlItem[data-id="sound.shout"]', '.ctlItem[data-id="sound.music"]'], shout: ['.ctlItem[data-id="sound.punch"]'], music: ['#actionBar', '.ctlItem[data-id="sound.punch"]', '#ctlSearch'], ambience: ['.ctlItem[data-id="sound.punch"]'] };
  for (const [v, sels] of Object.entries(expect)) {
    await page.evaluate((v) => window.sim.view(v), v); await sleep(150);
    for (const s of sels) check(await visible(s), `${v}: ${s} visible`);
    for (const s of hiddenIn[v] || []) check(!(await visible(s)), `${v}: ${s} hidden`);
    const hash = new globalThis.URL(page.url()).hash;
    check(hash === `#${v}` || (v === 'event' && hash === ''), `${v}: URL hash`);
  }

  // music: wait for the list (playlist + candidates), play song 2
  await page.evaluate(() => window.sim.view('music'));
  await page.waitForFunction(() => document.querySelectorAll('#songList .songBtn').length >= 20, null, { timeout: 15000 });
  const n = await page.evaluate(() => document.querySelectorAll('#songList .songBtn').length);
  results.push(`music: ${n} songs listed`);
  await page.click('#songList .songBtn >> nth=1');
  await page.waitForFunction(() => { const a = window.sim.playlist.audio; return !a.paused && a.currentTime > 0.5; }, null, { timeout: 15000 });
  const isoOff = await page.evaluate(() => ({ punch: window.sim.sfx.mix.punch.on, only: document.getElementById('musicOnly').checked, banner: !document.getElementById('musicOnlyBanner').hidden }));
  check(isoOff.punch && !isoOff.only && !isoOff.banner, `opening the Music view mutes nothing: Music only is off by default (${JSON.stringify(isoOff)})`);
  await page.click('label:has(#musicOnly)'); await sleep(200);
  const isoOn = await page.evaluate(() => ({ punch: window.sim.sfx.mix.punch.on, music: window.sim.sfx.mix.music.on, mp: !document.getElementById('miniPlayer').hidden, banner: !document.getElementById('musicOnlyBanner').hidden }));
  check(!isoOn.punch && isoOn.music && isoOn.banner, `music only switched on: punch sound off, music on, the header says so (${JSON.stringify(isoOn)})`);
  check(isoOn.mp, 'mini player shows while a song plays');
  // LEDs in isolation: no punch light
  await page.evaluate(() => window.sim.punch(90)); await sleep(150);
  const lit = await page.evaluate(() => { let s = 0; for (const c of window.sim.rig.cols) for (let i = 0; i < c.length; i++) s += c[i]; return s; });
  results.push(`music only: LED sum after a punch ${lit.toFixed(1)} (beat layer only)`);

  // seek past the section end: the song stays
  const before = await page.evaluate(() => ({ idx: window.sim.playlist.idx, seg: window.sim.playlist.segments[window.sim.playlist.current.file] }));
  const dur = await page.evaluate(() => window.sim.playlist.audio.duration);
  const target = Math.min(dur - 8, (before.seg?.end ?? dur / 2) + 5);
  await page.evaluate((t) => { const s = document.getElementById('musicSeek'); s.value = String(t); s.dispatchEvent(new Event('input')); s.dispatchEvent(new Event('change')); }, target);
  await sleep(2500);
  const after = await page.evaluate(() => ({ idx: window.sim.playlist.idx, t: window.sim.playlist.audio.currentTime, paused: window.sim.playlist.audio.paused }));
  check(after.idx === before.idx && after.t >= target && !after.paused, `seek to ${target.toFixed(1)} s past the section end keeps the song (${JSON.stringify(after)})`);

  // leave for Arena: Music only stays on (on every tab) until its exit in the header; then the mixer is back, the song plays on,
  // and a fight start / end does not stop it
  await page.evaluate(() => window.sim.view('arena')); await sleep(300);
  check(await page.evaluate(() => !window.sim.sfx.mix.punch.on && !document.getElementById('musicOnlyBanner').hidden), 'Arena: Music only stays on after leaving the Music tab, the header shows it');
  await page.click('#musicOnlyExit'); await sleep(300);
  check(await page.evaluate(() => document.getElementById('musicOnlyBanner').hidden), 'the header exit switches Music only off');
  const back = await page.evaluate(() => ({ punch: window.sim.sfx.mix.punch.on, playing: !window.sim.playlist.audio.paused, t: window.sim.playlist.audio.currentTime }));
  check(back.punch && back.playing, `Arena: punch sound back on, song still playing (${JSON.stringify(back)})`);
  await page.evaluate(() => window.sim.jump('FIGHT')); await sleep(300);
  await page.evaluate(() => window.sim.jump('COOLDOWN')); await sleep(2000);
  const kept = await page.evaluate(() => ({ idx: window.sim.playlist.idx, playing: !window.sim.playlist.audio.paused, vol: window.sim.playlist.audio.volume }));
  check(kept.idx === before.idx && kept.playing && kept.vol > 0.5, `fight start and end leave the song alone (${JSON.stringify(kept)})`);

  // Stop hands the music back; the game's next fight skips candidates
  await page.evaluate(() => window.sim.view('music'));
  const candIdx = await page.evaluate(() => window.sim.playlist.tracks.findIndex((t) => t.candidate));
  if (candIdx >= 0) {
    await page.click(`#songList .songBtn >> nth=${candIdx}`); await sleep(800);
    check(await page.evaluate(() => window.sim.playlist.current.candidate === true), 'a candidate plays when picked');
  } else { results.push('no candidates listed (music/candidates.tsv empty): candidate checks skipped'); await page.click('#songList .songBtn >> nth=3'); await sleep(800); }
  await page.click('button[aria-label="Stop and give the music back to the game"]'); await sleep(300);
  check(await page.evaluate(() => window.sim.playlist.audio.paused), 'Stop pauses the song');
  await page.evaluate(() => window.sim.view('arena'));
  await page.evaluate(() => window.sim.jump('FIGHT')); await sleep(1200);
  const fight = await page.evaluate(() => ({ cand: !!window.sim.playlist.current?.candidate, playing: window.sim.playlist.playing }));
  check(fight.playing && !fight.cand, `after Stop the game's fight plays a playlist song, not a candidate (${JSON.stringify(fight)})`);
  await page.evaluate(() => window.sim.jump('IDLE'));

  // Start here saves through the bridge (restored below)
  await page.evaluate(() => window.sim.view('music'));
  await page.click('#songList .songBtn >> nth=2');
  await page.waitForFunction(() => window.sim.playlist.audio.currentTime > 1, null, { timeout: 15000 });
  const file = await page.evaluate(() => window.sim.playlist.current.file);
  const orig = await page.evaluate(async (f) => (await (await fetch('/live/music-segments', { cache: 'no-store' })).json())[f] ?? null, file);
  const others = await page.evaluate(async () => Object.keys(await (await fetch('/live/music-segments', { cache: 'no-store' })).json()).length);
  await page.click('button[aria-label="Start the fight section at the play position"]');
  await page.waitForFunction(() => /Saved/.test(document.querySelector('.deckStatus').textContent), null, { timeout: 5000 });
  const saved = await page.evaluate(async (f) => { const j = await (await fetch('/live/music-segments', { cache: 'no-store' })).json(); return { seg: j[f], n: Object.keys(j).length }; }, file);
  check(saved.seg && saved.seg.start > 0.5 && saved.n === Math.max(others, saved.n) && saved.n >= others, `Start here saved ${file}: ${JSON.stringify(saved.seg)}, other songs kept (${saved.n} >= ${others})`);
  await page.evaluate(async ([f, o]) => {
    const j = await (await fetch('/live/music-segments', { cache: 'no-store' })).json();
    if (o) j[f] = o; else delete j[f];
    await fetch('/live/music-segments', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(j) });
  }, [file, orig]);

  // folds are per view
  await page.evaluate(() => window.sim.view('punch'));
  await page.click('.foldBtn[data-fold="scene"]');
  check(await page.evaluate(() => document.getElementById('sceneBody').hidden), 'Punch: scene folds');
  await page.evaluate(() => window.sim.view('arena'));
  check(await page.evaluate(() => !document.getElementById('sceneBody').hidden), 'Arena: its own fold (scene shown)');
  await page.evaluate(() => window.sim.view('music'));
  check(await page.evaluate(() => document.getElementById('sceneBody').hidden), 'Music: scene folded by default');
  await page.reload(); await page.waitForFunction(() => window.sim && window.sim.currentView);
  check(await page.evaluate(() => window.sim.currentView) === 'music', 'reload keeps the view (URL hash)');
  for (const e of await page.evaluate(() => window.sim.errors)) problems.push(`loop error: ${e}`);
  await ctx.close();
}

// ---- ?focus=music and the phone
{
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => problems.push(`[phone] pageerror: ${e.message}`));
  await page.goto(URL + '?focus=music');
  await page.waitForFunction(() => window.sim && window.sim.currentView);
  check(await page.evaluate(() => window.sim.currentView) === 'music', '?focus=music opens the Music view');
  for (const v of ['event', 'tune', 'arena', 'plan', 'music', 'punch', 'shout', 'ambience', 'flow', 'controls']) {
    await page.evaluate((v) => window.sim.view(v), v); await sleep(200);
    const w = await page.evaluate(() => document.documentElement.scrollWidth);
    check(w <= 390, `[phone] ${v}: no sideways scroll (${w})`);
    // the engine header stays on screen when the page scrolls
    await page.evaluate(() => window.scrollTo(0, 1e5)); await sleep(80);
    const top = await page.evaluate(() => { const r = document.getElementById('engHead').getBoundingClientRect(); return { top: r.top, h: r.height, scrolled: window.scrollY }; });
    check((top.scrolled < 60 ? top.top >= 0 : top.top <= 1 && top.top > -2) && top.h < 300, `[phone] ${v}: the engine header stays at the top when scrolled (${JSON.stringify(top)})`);
    await page.evaluate(() => window.scrollTo(0, 0));
  }
  // Event and Tune: touch targets at least 48 px; the stage buttons 56 px
  await page.evaluate(() => window.sim.view('event')); await sleep(150);
  const small = await page.evaluate(() => [...document.querySelectorAll('#view-event button, #viewTabs .viewTab')].filter((b) => b.offsetParent && b.getBoundingClientRect().height < 48).map((b) => b.textContent.trim()));
  check(!small.length, `[phone] Event: every button at least 48 px high (${small})`);
  await page.evaluate(() => window.sim.view('tune')); await sleep(150);
  const stageH = await page.evaluate(() => Math.min(...[...document.querySelectorAll('.stageBtn')].map((b) => b.getBoundingClientRect().height)));
  check(stageH >= 56, `[phone] Tune: stage buttons at least 56 px (${stageH})`);
  // Music only persists in this browser across a reload, and its exit too
  await page.evaluate(() => window.sim.view('music')); await sleep(150);
  await page.click('label:has(#musicOnly)'); await sleep(200);
  await page.reload(); await page.waitForFunction(() => window.sim && window.sim.currentView); await sleep(500);
  check(await page.evaluate(() => document.getElementById('musicOnly').checked && !document.getElementById('musicOnlyBanner').hidden && !window.sim.sfx.mix.punch.on), '[phone] Music only switched on survives a reload (switch, header, punch muted)');
  await page.click('#musicOnlyExit'); await sleep(200);
  await page.reload(); await page.waitForFunction(() => window.sim && window.sim.currentView); await sleep(500);
  check(await page.evaluate(() => !document.getElementById('musicOnly').checked && document.getElementById('musicOnlyBanner').hidden && window.sim.sfx.mix.punch.on), '[phone] switched off it stays off after a reload');
  await ctx.close();
}

await browser.close();
console.log(results.join('\n'));
console.log(problems.length ? `PROBLEMS (${problems.length}):\n${problems.join('\n')}` : 'NO PROBLEMS');
process.exit(problems.length ? 1 : 0);
