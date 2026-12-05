// Music view (card 930; Yarden 4.12): every song in one list, a player that keeps playing while you
// switch views, a seek bar, the fight section of each song, and the lights that dance to it.
// - One player for the whole page: the game's own Playlist (music.js). Pressing play here starts
//   "jukebox" playback: the playlist plays nonstop, track after track, while the Music section is open.
//   The arena owns the music otherwise (5.12): closing the section, or the arena's WARMING / FIGHT,
//   ends the jukebox (release()), and the fight plays its own track. Stop hands the music back too.
// - Music only (off by default, an explicit switch since 5.12, see main.js setMusicOnly): while on, every other sound is
//   silent and the LEDs show only the beat layer (js/beatlayer.js) on black, in every state. The
//   "Lights dance to the beat" and "Lights hit with the drums" tunables apply live. Leaving the
//   view brings the whole game back.
// - The section (segments.json via the bridge) is what plays in a fight: Start here / End here at
//   the play position. A manual seek frees the song from its section end until the next track.
// - Candidates (music/candidates.tsv) are in the list too, with Keep / Skip (music/candidates.json).
// ?focus=music opens this view.
// - Remote (js/remote.js): while the PC engine runs, opts.remote() returns the link to it. The
//   controls then send commands, and the clock, play state and Music only come from the engine.
import { loadSegments, loadLocal, saveLocal, saveToBridge } from './segments.js';

const KEEP = new Set(['constructor', 'ensure', 'bus', 'level', 'busGain', 'isOn', 'setMix', 'env', 'noiseHit', 'tone']);
const ONLY_KEY = 'sw-sim-musiconly-v1';
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
const fmt = (s) => (Number.isFinite(s) ? `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}` : '-:--');
const fmt1 = (s) => (Number.isFinite(s) ? `${Math.floor(s / 60)}:${(s % 60).toFixed(1).padStart(4, '0')}` : '-');

/**
 * opts: { brainLeds, rig, playlist, sfx, ambience, log, restoreMix() (re-apply the Controls state to the mixer),
 *         remote() -> the engine link while this page is a remote, else null }
 * Returns { setActive(viewIsMusic), control (for the engine), refresh(), tick() }.
 */
export function initMusicView({ brainLeds, rig, playlist, sfx, ambience, log, restoreMix, remote = () => null }) {
  const root = document.getElementById('musicView');
  let viewOpen = false, jukebox = false, freed = null;
  let musicOnly = false; try { musicOnly = localStorage.getItem(ONLY_KEY) === '1'; } catch { /* default off */ } // off unless switched on (5.12; main.js setMusicOnly owns it)
  const isolated = () => viewOpen && musicOnly;

  // ---- isolation: wrap once, decide per call (reversible, unlike a one-way patch)
  for (const k of Object.getOwnPropertyNames(Object.getPrototypeOf(sfx))) {
    if (KEEP.has(k) || typeof sfx[k] !== 'function') continue;
    const orig = sfx[k].bind(sfx);
    const game = k === 'startMusic' || k === 'stopMusic' || k === 'setMusicFade';
    // the game's own fight music starts, fades and stops under Music only too (5.12: it played on past the fight, or never
    // started); only a jukebox song is out of the game's hands, and the arena's WARMING / FIGHT end the jukebox (release)
    sfx[k] = (...a) => ((game ? jukebox : isolated()) ? undefined : orig(...a));
  }
  for (const k of ['setup', 'update', 'beat']) {
    if (typeof ambience[k] !== 'function') continue;
    const orig = ambience[k].bind(ambience); ambience[k] = (...a) => (isolated() ? undefined : orig(...a));
  }
  for (const k of ['shout', 'punch']) { const orig = brainLeds[k].bind(brainLeds); brainLeds[k] = (...a) => (isolated() ? undefined : orig(...a)); }
  let last = performance.now();
  const beatOnly = (r) => {
    const now = performance.now(), dt = Math.min(Math.max((now - last) / 1000, 0), 0.25); last = now;
    for (const c of r.cols) c.fill(0);
    if (!brainLeds.beatOn) return true;
    const m = brainLeds.music(), file = m ? m.file : null;
    if (file !== brainLeds.beatFile) { brainLeds.beatFile = file; brainLeds.beat.setTrack(file ? brainLeds.beatGrids[file] : null); }
    brainLeds.beat.apply(r.cols.slice(0, brainLeds.columns), r.n, m ? m.t : null, dt);
    return true;
  };
  const blRender = brainLeds.render.bind(brainLeds), rigRender = rig.render.bind(rig);
  brainLeds.render = (dt, r, ...rest) => (isolated() ? beatOnly(r) : blRender(dt, r, ...rest)); // rest = energy, maxEnergy: dropping them drew the SHOUT bar as empty
  rig.render = (...a) => (isolated() ? beatOnly(rig) : rigRender(...a));
  // Channels muted here are only borrowed: mixForSave() reports them on, so a save while the
  // Music view is open never stores the mute (main.js saveMix).
  const borrowed = new Set();
  const applyIsolation = () => {
    if (isolated()) { sfx.ensure(); for (const id of Object.keys(sfx.mix)) if (id !== 'music' && sfx.mix[id].on) { sfx.setMix(id, { on: false }); borrowed.add(id); } }
    else { borrowed.clear(); restoreMix(); }
    root.classList.toggle('isolated', isolated());
  };

  // ---- player: segment end released after a manual seek; prev/next; jukebox start/stop
  const segOf = playlist.segment.bind(playlist);
  playlist.segment = () => { const s = segOf(); return s && freed && playlist.current?.file === freed ? { ...s, end: null } : s; };
  const playOf = playlist.play.bind(playlist);
  // The game's own fights keep to the chosen playlist: candidates play only when picked here.
  // The game's tracks: no candidates, and only songs on today's event day (music/schedule.json, the Music tab).
  const toGameTrack = () => playlist.toGameTrack();
  playlist.isJukebox = () => jukebox;   // the jukebox's next song ignores the day schedule
  playlist.play = () => { freed = null; if (!jukebox) toGameTrack(); return playOf(); };
  const skipOf = playlist.skip.bind(playlist);
  playlist.skip = () => { skipOf(); if (!jukebox && !playlist.playing) toGameTrack(); };
  const a = playlist.audio;
  // The play position, length and pause state shown: this page's player, or the engine's while remote.
  const clk = () => remote()?.clock() || { t: a.currentTime, dur: a.duration, paused: a.paused };
  const startJukebox = (idx) => {
    const r = remote(); if (r) { r.cmd(idx != null ? { cmd: 'play', idx } : { cmd: 'resume' }); return; }
    if (!playlist.available) { status('No songs loaded yet'); return; }
    sfx.ensure(); sfx.ctx?.resume?.(); if (!jukebox) console.log(`[music] jukebox on (${idx != null ? `song ${idx} picked` : 'play pressed'})`); jukebox = true;
    if (idx != null) { playlist.idx = idx; playlist.play(); }
    else if (playlist.playing && a.paused) a.play().catch(() => {});
    else if (!playlist.playing) playlist.play();
    render();
  };
  const pause = () => { if (remote()) { remote().cmd({ cmd: 'pause' }); return; } a.pause(); render(); };
  // the arena takes the music back (5.12): leaving the Music view (or its lease running out), the arena's WARMING / FIGHT
  const release = (why) => { if (!jukebox) return; jukebox = false; playlist.stop(true); console.log(`[music] jukebox off (${why}): the arena owns the music again`); render(); };
  const stop = () => { if (remote()) { remote().cmd({ cmd: 'stop' }); return; } if (jukebox) console.log('[music] jukebox off (stop pressed)'); jukebox = false; playlist.stop(true); playlist.idx = (playlist.idx - 1 + playlist.tracks.length) % Math.max(1, playlist.tracks.length); render(); log('Music: stopped, the game plays music in FIGHT again', 'state'); };
  const step = (d) => { if (remote()) { remote().cmd({ cmd: 'step', d }); return; } const n = playlist.tracks.length; if (!n) return; startJukebox((playlist.idx + d + n) % n); };
  const playing = () => playlist.playing && !clk().paused;

  // ---- DOM
  const deck = el('section', 'panel deck'); deck.setAttribute('aria-label', 'Player');
  const title = el('div', 'deckTitle', 'No song yet'); const badge = el('span', 'deckBadge', 'candidate'); badge.hidden = true;
  const titleRow = el('div', 'deckTitleRow'); titleRow.append(title, badge);
  const wave = el('canvas', 'wave'); wave.setAttribute('aria-hidden', 'true');
  const seek = el('input', 'seek'); seek.type = 'range'; seek.min = '0'; seek.max = '0'; seek.step = '0.1'; seek.value = '0'; seek.id = 'musicSeek'; seek.setAttribute('aria-label', 'Position in the song');
  const tNow = el('span', 'tNow', '0:00'), tDur = el('span', 'tDur', '-:--');
  const seekRow = el('div', 'seekRow'); seekRow.append(tNow, seek, tDur);
  const btn = (text, label, fn, cls = 'btn small') => { const b = el('button', cls, text); b.type = 'button'; b.setAttribute('aria-label', label); b.title = label; b.onclick = fn; return b; };
  const bPrev = btn('⏮', 'Previous song', () => step(-1));
  const bPlay = btn('▶', 'Play', () => (playing() ? pause() : startJukebox()), 'btn small primary playBtn'); bPlay.id = 'musicPlay';
  const bNext = btn('⏭', 'Next song', () => step(1));
  const bStop = btn('⏹', 'Stop and give the music back to the game', stop);
  const transport = el('div', 'transport'); transport.append(bPrev, bPlay, bNext, bStop);
  const segLabel = el('span', 'segLabel');
  const bStart = btn('Start here', 'Start the fight section at the play position', () => setSeg('start'));
  const bEnd = btn('End here', 'End the fight section at the play position', () => setSeg('end'));
  const bWhole = btn('Whole song', 'No section: the fight plays the song from the top', () => setSeg('clear'), 'btn small ghost');
  const bGame = btn('▶ As in a fight', 'Play the section the way a fight does: fade in at its start, fade out at its end', () => startJukebox(playlist.idx));
  const segBtns = el('div', 'segBtns'); segBtns.append(bStart, bEnd, bWhole, bGame);
  const segRow = el('div', 'segRow'); segRow.append(el('span', 'segKey', 'Fight section'), segLabel, segBtns);
  const keep = btn('Keep', 'Keep this candidate for the game', () => pick('keep'), 'btn small pickBtn keep');
  const skip = btn('Skip', 'Skip this candidate', () => pick('skip'), 'btn small pickBtn skip');
  const pickRow = el('div', 'pickRow'); pickRow.append(el('span', 'segKey', 'Candidate'), keep, skip);
  const stat = el('div', 'deckStatus'); stat.setAttribute('role', 'status');
  const status = (t) => { stat.textContent = t; };
  const onlyLab = el('label', 'toggle onlyToggle'); const onlyCb = el('input'); onlyCb.type = 'checkbox'; onlyCb.id = 'musicOnly'; onlyCb.checked = musicOnly;
  const onlyTxt = el('span'); onlyTxt.append(el('b', '', 'Music only'), el('small', '', 'While this view is open: other sounds off, the LEDs show just the beat and the drums.'));
  onlyLab.append(onlyCb, el('span', 'sw'), onlyTxt);
  const setOnly = (v) => { musicOnly = !!v; onlyCb.checked = musicOnly; try { localStorage.setItem(ONLY_KEY, musicOnly ? '1' : '0'); } catch { /* no storage */ } applyIsolation(); };
  onlyCb.onchange = () => { if (remote()) { remote().cmd({ cmd: 'musiconly', on: onlyCb.checked }); return; } musicOnly = onlyCb.checked; try { localStorage.setItem(ONLY_KEY, musicOnly ? '1' : '0'); } catch { /* no storage */ } applyIsolation(); };
  deck.append(titleRow, wave, seekRow, transport, segRow, pickRow, stat, onlyLab);

  const listBox = el('section', 'panel songs');
  const listHead = el('div', 'panelHead'); listHead.append(el('h2', '', 'Songs'), el('span', 'songCount'));
  const list = el('ol', 'songList'); list.id = 'songList';
  listBox.append(listHead, list);
  const full = el('p', 'note'); full.innerHTML = 'Every song’s waveform with suggested sections: the <a href="music.html" target="_blank" rel="noopener">fight sections page</a>.';
  listBox.append(full);
  root.append(deck, listBox);

  // ---- sections and candidate picks (both saved through the bridge; reload first, change one key)
  let choice = {};
  fetch('/live/music-candidates', { cache: 'no-store' }).then((r) => (r.ok ? r.json() : {})).catch(() => ({})).then((c) => { choice = c || {}; renderList(); render(); });
  async function setSeg(what) {
    const t = playlist.current; if (!t) return;
    const pos = clk().t || 0;
    // the bridge file is the truth (other chats edit it too): reload it, change this one song
    let segs = null; try { const r = await fetch('/live/music-segments', { cache: 'no-store' }); if (r.ok) segs = await r.json(); } catch { /* no bridge */ }
    const bridge = !!segs; if (!segs) segs = { ...playlist.segments };
    const cur = { start: 0, end: null, ...(segs[t.file] || {}) };
    if (what === 'start') { cur.start = Math.round(pos * 100) / 100; if (cur.end != null && cur.end <= cur.start) cur.end = null; }
    else if (what === 'end') { if (pos <= (cur.start || 0)) { status('The end must come after the start'); return; } cur.end = Math.round(pos * 100) / 100; }
    if (what === 'clear') delete segs[t.file]; else segs[t.file] = cur;
    if (what === 'end') freed = t.file; // keep playing past the new end while you listen
    status('Saving…');
    const ok = bridge && await saveToBridge(segs);
    // this browser's copy (segments.js lays it over the file): drop the song once the file has it
    const local = loadLocal(); if (ok) delete local[t.file]; else if (what === 'clear') delete local[t.file]; else local[t.file] = cur; saveLocal(local);
    playlist.segments = { ...segs, ...local };
    status(ok ? 'Saved: fights use it' : 'Saved in this browser only (no bridge)');
    if (ok) remote()?.cmd({ cmd: 'segments' }); // the engine reloads the sections file
    renderList(); render();
  }
  async function pick(v) {
    const t = playlist.current; if (!t?.candidate) return;
    let fresh = {}; try { const r = await fetch('/live/music-candidates', { cache: 'no-store' }); if (r.ok) fresh = await r.json(); } catch { fresh = { ...choice }; }
    if (fresh[t.file] === v) delete fresh[t.file]; else fresh[t.file] = v;
    choice = fresh;
    let ok = false; try { ok = (await fetch('/live/music-candidates', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(choice) })).ok; } catch { /* offline */ }
    status(ok ? 'Saved' : 'Not saved: no bridge'); renderList(); render();
  }

  // ---- waveform (decoded per song on demand, kept for the session)
  const peaks = new Map(); let loadingPeaks = null;
  async function wantPeaks(t) {
    if (!t || peaks.has(t.file) || loadingPeaks === t.file) return;
    loadingPeaks = t.file;
    try {
      const buf = await (await fetch(t.url)).arrayBuffer();
      const audio = await new OfflineAudioContext(1, 1, 22050).decodeAudioData(buf);
      const d = audio.getChannelData(0), N = 600, per = Math.floor(d.length / N), p = new Float32Array(N);
      for (let i = 0; i < N; i++) { let m = 0; for (let j = i * per, e = j + per; j < e; j += 16) { const v = Math.abs(d[j]); if (v > m) m = v; } p[i] = m; }
      peaks.set(t.file, p);
    } catch (e) { console.warn('music view: waveform not loaded', t.file, e); peaks.set(t.file, null); }
    loadingPeaks = null; drawWave();
  }
  function drawWave() {
    const r = wave.getBoundingClientRect(); if (!r.width) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2), W = Math.round(r.width * dpr), H = Math.round(r.height * dpr);
    if (wave.width !== W || wave.height !== H) { wave.width = W; wave.height = H; }
    const g = wave.getContext('2d'); g.clearRect(0, 0, W, H);
    const c = clk(), t = playlist.current, d = c.dur, p = t ? peaks.get(t.file) : null;
    const seg = t ? playlist.segments[t.file] : null;
    const css = getComputedStyle(wave);
    if (seg && Number.isFinite(d)) {
      const x0 = (seg.start || 0) / d * W, x1 = (seg.end ?? d) / d * W;
      g.fillStyle = css.getPropertyValue('--seg-bg'); g.fillRect(x0, 0, x1 - x0, H);
      g.fillStyle = css.getPropertyValue('--seg-edge'); g.fillRect(x0, 0, 2 * dpr, H); g.fillRect(x1 - 2 * dpr, 0, 2 * dpr, H);
    }
    if (p) {
      const bw = W / p.length;
      for (let i = 0; i < p.length; i++) {
        const tt = (i / p.length) * d, inSeg = seg && Number.isFinite(d) ? tt >= (seg.start || 0) && tt <= (seg.end ?? d) : true;
        g.fillStyle = css.getPropertyValue(inSeg ? '--wave-on' : '--wave-off');
        const h = Math.max(1, p[i] * H * 0.92); g.fillRect(i * bw, (H - h) / 2, Math.max(1, bw - dpr * 0.5), h);
      }
    } else { g.fillStyle = css.getPropertyValue('--wave-off'); g.fillRect(0, H / 2 - dpr, W, 2 * dpr); }
    if (Number.isFinite(d) && d > 0) { g.fillStyle = css.getPropertyValue('--head'); g.fillRect((c.t / d) * W - dpr, 0, 2 * dpr, H); }
  }
  const seekTo = (s) => {
    const r = remote(); if (r) { const d = clk().dur; if (Number.isFinite(d)) r.cmd({ cmd: 'seek', t: Math.max(0, Math.min(d - 0.05, s)) }); return; }
    if (!Number.isFinite(a.duration)) return;
    freed = playlist.current?.file ?? null;
    if (playlist.fade) { clearInterval(playlist.fade); playlist.fade = null; a.volume = 1; }
    a.currentTime = Math.max(0, Math.min(a.duration - 0.05, s)); showTime();
  };
  let dragging = false;
  seek.addEventListener('input', () => { dragging = true; tNow.textContent = fmt(Number(seek.value)); });
  seek.addEventListener('change', () => { dragging = false; seekTo(Number(seek.value)); });
  const waveSeek = (e) => { const r = wave.getBoundingClientRect(); seekTo(((e.clientX - r.left) / r.width) * clk().dur); };
  wave.addEventListener('pointerdown', (e) => { if (!Number.isFinite(clk().dur)) return; wave.setPointerCapture(e.pointerId); waveSeek(e); wave.onpointermove = waveSeek; });
  wave.addEventListener('pointerup', () => { wave.onpointermove = null; });
  function showTime() {
    const c = clk(), d = c.dur;
    seek.max = Number.isFinite(d) ? String(d) : '0'; seek.disabled = !Number.isFinite(d);
    if (!dragging) { seek.value = String(c.t || 0); tNow.textContent = fmt(c.t); }
    tDur.textContent = fmt(d);
    if (viewOpen) drawWave();
  }
  for (const ev of ['timeupdate', 'loadedmetadata', 'durationchange', 'emptied', 'seeked']) a.addEventListener(ev, showTime);

  // ---- song list
  let listed = -1;
  function renderList() {
    const n = playlist.tracks.length;
    if (listed !== n) {
      listed = n;
      list.replaceChildren(...playlist.tracks.map((t, i) => {
        const li = el('li', 'song'); const b = el('button', 'songBtn'); b.type = 'button'; b.dataset.idx = String(i);
        b.append(el('span', 'songNum', String(i + 1)), el('span', 'songTitle', t.title), el('span', 'songMeta'));
        b.onclick = () => startJukebox(i);
        li.append(b); return li;
      }));
      const nc = playlist.tracks.filter((t) => t.candidate).length;
      listHead.querySelector('.songCount').textContent = n ? `${n - nc} in the game${nc ? `, ${nc} candidates` : ''}` : 'Loading…';
    }
    list.querySelectorAll('.songBtn').forEach((b) => {
      const i = Number(b.dataset.idx), t = playlist.tracks[i], seg = playlist.segments[t.file];
      const meta = b.querySelector('.songMeta'); meta.replaceChildren();
      if (t.candidate) { const c = choice[t.file]; meta.append(el('span', `tag cand ${c || ''}`, c === 'keep' ? 'keep' : c === 'skip' ? 'skip' : 'candidate')); }
      if (seg) meta.append(el('span', 'tag sec', `${fmt(seg.start || 0)}–${seg.end != null ? fmt(seg.end) : 'end'}`));
      const cur = i === playlist.idx && playlist.playing;
      b.classList.toggle('current', cur); if (cur) b.setAttribute('aria-current', 'true'); else b.removeAttribute('aria-current');
    });
  }

  // ---- header mini player: the song keeps going in every view
  const mp = document.getElementById('miniPlayer'), mpText = document.getElementById('mpText'), mpToggle = document.getElementById('mpToggle');
  document.getElementById('mpTitle').onclick = () => { location.hash = 'music'; };
  mpToggle.onclick = () => (playing() ? pause() : startJukebox());
  document.getElementById('mpNext').onclick = () => step(1);

  function render() {
    const t = playlist.current, on = playing(), r = remote();
    onlyCb.checked = r ? r.musicOnly : musicOnly;
    title.textContent = t ? `${playlist.idx + 1}. ${t.title}` : (playlist.tracks.length ? 'Pick a song' : 'Loading songs…');
    badge.hidden = !t?.candidate;
    bPlay.textContent = on ? '❚❚' : '▶'; bPlay.setAttribute('aria-label', on ? 'Pause' : 'Play'); bPlay.title = on ? 'Pause' : 'Play';
    bStop.disabled = !playlist.playing;
    const seg = t ? playlist.segments[t.file] : null;
    segLabel.textContent = seg ? `${fmt1(seg.start || 0)} – ${seg.end != null ? fmt1(seg.end) : 'end'}` : 'whole song';
    for (const b of [bStart, bEnd, bWhole, bGame]) b.disabled = !t;
    pickRow.hidden = !t?.candidate;
    keep.classList.toggle('on', choice[t?.file] === 'keep'); skip.classList.toggle('on', choice[t?.file] === 'skip');
    keep.setAttribute('aria-pressed', String(choice[t?.file] === 'keep')); skip.setAttribute('aria-pressed', String(choice[t?.file] === 'skip'));
    mp.hidden = !playlist.playing;
    mpText.textContent = t ? t.title : '';
    mpToggle.innerHTML = on ? '&#10074;&#10074;' : '&#9654;'; mpToggle.setAttribute('aria-label', on ? 'Pause' : 'Play');
    if (t) wantPeaks(t);
    renderList(); showTime();
  }
  addCandidates(playlist).then(render);
  const prev = playlist.onchange;
  playlist.onchange = () => { prev(); render(); };
  a.addEventListener('play', render); a.addEventListener('pause', render);
  loadSegments().then((s) => { playlist.segments = s; render(); });
  new ResizeObserver(() => drawWave()).observe(wave);
  render();

  return {
    setActive(open) {
      if (open === viewOpen) return;
      viewOpen = open; applyIsolation(); render();
      if (!open) release('left the Music view');
      if (open && musicOnly) log('Music view: music only (other sounds off, the LEDs show just the beat and drums)', 'state');
    },
    reapply() { if (isolated()) applyIsolation(); },
    /** The engine (js/engine.js) drives this view's own player with these. */
    control: { play: (idx) => startJukebox(idx), pause, stop, step, seek: (t) => seekTo(t), setMusicOnly: setOnly },
    get musicOnly() { return musicOnly; },
    get isolated() { return isolated(); },
    /** Re-draw from the playlist (remote.js after an engine update; relist: the track list changed). */
    refresh(relist = false) { if (relist) listed = -1; render(); },
    tick: () => showTime(),
    /** The mixer as the user set it (a copy, without this view's borrowed mutes), for saving. */
    mixForSave() { return Object.fromEntries(Object.entries(sfx.mix).map(([id, m]) => [id, { ...m, on: borrowed.has(id) ? true : m.on }])); },
    get jukebox() { return jukebox; },
    release,
  };
}

/** Append the candidate tracks (music/candidates.tsv, files in music/candidates/) once the
 * playlist has loaded, so every song with a beat grid can be tried. */
async function addCandidates(playlist, base = '../../music/') {
  for (let i = 0; i < 50 && playlist.source === 'none'; i++) await new Promise((r) => setTimeout(r, 100));
  if (playlist.source !== 'repo') return;
  try {
    const r = await fetch(base + 'candidates.tsv', { cache: 'no-store' });
    if (!r.ok) return;
    const have = new Set(playlist.tracks.map((t) => t.file));
    const rows = (await r.text()).split('\n').filter((l) => l.trim() && !l.startsWith('#')).map((l) => l.split('\t')).filter((c) => c.length >= 3);
    for (const [, file, title] of rows) if (!have.has(file.trim())) playlist.tracks.push({ title: title.trim(), url: `${base}candidates/${file.trim()}`, file: file.trim(), candidate: true });
    playlist.onchange();
  } catch (e) { console.warn('music view: candidates not loaded', e); }
}
