// Fight playlist player: stands in for brain-rs music_manager (plays a folder of
// tracks during FIGHT). Tracks come from ../../music/playlist.tsv when the repo
// root is served locally (after music/fetch.py), or from files the user picks.
// Picked files are kept in IndexedDB, so on GitHub Pages or a phone the playlist
// is still there after a reload, with no network needed for the audio.
// Each fight starts the next track (proposal; brain-rs restarts from track 1). A fight never changes songs: when its song ends the
// fight ends (songDone / onSongEnd, wired in main.js); only a manual skip or the Music view's jukebox steps on.
// A track with a section picked on music.html plays only that part (fade in, fade out,
// then the next track's section).
// A fight plays only the tracks on air today (music/schedule.json, schedule.js): toGameTrack() passes over the others and the
// candidates. The schedule is re-read every 15 s, so a change on the Music days tab applies from the next fight.
import { loadSegments } from './segments.js';
import { loadSchedule, onAir, localToday } from './schedule.js';
import { loadLoudness, gainFor } from './loudness.js';

export class Playlist {
  constructor(sfx) {
    this.sfx = sfx; this.tracks = []; this.idx = 0; this.playing = false; this.node = null; this.fade = null;
    this.source = 'none'; this.onchange = () => {};
    this.audio = new Audio(); this.audio.preload = 'auto';
    this.segments = {}; loadSegments().then((s) => { this.segments = s; });
    this.schedule = { days: [], tracks: {} }; this.day = new URLSearchParams(globalThis.location?.search || '').get('day');   // ?day=YYYY-MM-DD stands in for today (rehearsals, tests)
    this.isJukebox = () => false;   // the Music view's free play (focus_music.js): its next track ignores the schedule
    this.loudness = {}; this.gainNode = null; loadLoudness().then((l) => { this.loudness = l; this.applyGain(); });
    // A fight plays the one song it started with and its end ends the fight, like the brain (docs/GAME.md): while
    // fightOwned() the song's end (real end or a picked section's end) goes to onSongEnd, never to the next song.
    this.fightOwned = () => false; this.onSongEnd = () => {};
    this.songDone = () => { if (this.fightOwned()) { console.log(`[music] song end ${this.current?.file}: ends the fight`); this.onSongEnd(); } else this.skip(); };
    this.audio.addEventListener('ended', () => this.songDone());
    this.audio.addEventListener('timeupdate', () => {
      const seg = this.segment();
      if (this.playing && seg && seg.end && !this.fade && this.audio.currentTime >= seg.end - 1.5) this.fadeOut(() => this.songDone());
    });
    this.audio.addEventListener('error', () => { if (this.playing && this.tracks.length > 1) this.skip(); });
  }
  get available() { return this.tracks.length > 0; }
  get current() { return this.tracks[this.idx] || null; }
  segment() { const t = this.current; return t ? this.segments[t.file] : null; }

  today() { return this.day || localToday(); }
  /** The game tracks (no candidates) that a fight on `day` may play, in playlist order. */
  gameFiles(day = this.today()) { return onAir(this.tracks.filter((t) => !t.candidate).map((t) => t.file), this.schedule, day); }
  async refreshSchedule(base = this.base || '../../music/', quiet = false) {
    const before = JSON.stringify(this.schedule);
    this.schedule = await loadSchedule(base);
    if (quiet && JSON.stringify(this.schedule) === before) return this.schedule;
    const off = this.tracks.filter((t) => !t.candidate).length - this.gameFiles().length;
    console.log(`[music] schedule: ${this.today()} plays ${this.gameFiles().length} track(s)${off ? `, ${off} not today` : ''}`);
    return this.schedule;
  }
  /** Move idx forward to the next track a fight may play today (not a candidate, on air). */
  toGameTrack() {
    const ok = new Set(this.gameFiles()), n = this.tracks.length;
    for (let k = 0; k < n && this.current && !ok.has(this.current.file); k++) this.idx = (this.idx + 1) % n;
  }

  async loadDefault(base = '../../music/') {
    try {
      const r = await fetch(base + 'playlist.tsv', { cache: 'no-store' });
      if (!r.ok) return false;
      const rows = (await r.text()).split('\n').filter((l) => l.trim() && !l.startsWith('#')).map((l) => l.split('\t'));
      const tracks = rows.filter((c) => c.length >= 3).map(([, file, title]) => ({ title: title.trim(), url: base + file.trim(), file: file.trim() }));
      if (!tracks.length) return false;
      const probe = await fetch(tracks[0].url, { method: 'HEAD' });
      if (!probe.ok) return false;
      this.base = base; this.schedule = await loadSchedule(base);   // before the tracks: no fight without its schedule
      this.tracks = tracks; this.idx = 0; this.source = 'repo';
      console.log(`[music] schedule: ${this.today()} plays ${this.gameFiles().length} of ${tracks.length} track(s)`);
      clearInterval(this.schedPoll); this.schedPoll = setInterval(() => this.refreshSchedule(base, true), 15000);
      this.onchange(); return true;
    } catch { return false; }
  }

  // Restore tracks picked in an earlier visit. Used when the repo folder is not served.
  async loadSaved() {
    try {
      const rows = await idb('readonly', (st) => st.getAll());
      if (!rows || !rows.length || this.source === 'repo') return false;
      rows.sort((a, b) => a.name.localeCompare(b.name));
      this.tracks = rows.map((r) => ({ title: titleOf(r.name), url: URL.createObjectURL(r.blob), file: r.name }));
      this.idx = 0; this.source = 'saved'; this.onchange(); return true;
    } catch { return false; }
  }

  async forget() {
    try { await idb('readwrite', (st) => st.clear()); } catch {}
  }

  loadFiles(files) {
    const audio = [...files].filter((f) => f.type.startsWith('audio/') || /\.(mp3|ogg|opus|flac|wav|m4a)$/i.test(f.name))
      .sort((a, b) => a.name.localeCompare(b.name));
    if (!audio.length) return 0;
    this.stop(true);
    if (this.source === 'files' || this.source === 'saved') this.tracks.forEach((t) => URL.revokeObjectURL(t.url));
    this.tracks = audio.map((f) => ({ title: titleOf(f.name), url: URL.createObjectURL(f), file: f.name }));
    this.idx = 0; this.source = 'files'; this.onchange();
    this.saved = idb('readwrite', (st) => { st.clear(); audio.forEach((f) => st.put({ name: f.name, blob: f })); }).then(() => true, () => false);
    return audio.length;
  }

  attach() {
    const ctx = this.sfx.ensure();
    if (!this.node) {
      this.node = ctx.createMediaElementSource(this.audio);
      this.gainNode = ctx.createGain();   // per-track loudness gain (loudness.js)
      this.node.connect(this.gainNode); this.gainNode.connect(this.sfx.bus('music'));
    }
    this.applyGain();
  }

  // Set the loudness gain of the current track (also when loudness.json arrives after play started).
  applyGain() {
    if (this.gainNode && this.current) this.gainNode.gain.value = gainFor(this.loudness, this.current.file);
  }

  play() {
    if (!this.available) return false;
    this.attach(); clearInterval(this.fade); this.fade = null;
    loadLoudness().then((l) => { this.loudness = l; this.applyGain(); });   // picks re-measured since the page loaded
    const seg = this.segment();
    this.audio.src = this.current.url;
    if (seg && seg.start > 0) {
      // Start at the picked section with a short fade in.
      this.audio.volume = 0;
      this.audio.addEventListener('loadedmetadata', () => { this.audio.currentTime = seg.start; }, { once: true });
      this.fade = setInterval(() => {
        this.audio.volume = Math.min(1, this.audio.volume + 0.08);
        if (this.audio.volume >= 1) { clearInterval(this.fade); this.fade = null; }
      }, 60);
    } else this.audio.volume = 1;
    this.audio.play().catch(() => {});
    console.log(`[music] track start ${this.current.file}`);
    this.playing = true; this.onchange(); return true;
  }

  skip() {
    if (!this.available) return;
    this.idx = (this.idx + 1) % this.tracks.length;
    if (this.playing && !this.isJukebox()) this.toGameTrack();   // a fight's next track is one on air today
    if (this.playing) this.play(); else this.onchange();
  }

  stop(now = false) {
    if (!this.playing) return;
    console.log(`[music] track stop ${this.current?.file} (${now ? 'cut' : 'fade out'})`);
    this.playing = false; this.idx = (this.idx + 1) % this.tracks.length; this.onchange();
    clearInterval(this.fade); this.fade = null;
    if (now) { this.audio.pause(); return; }
    this.fadeOut();
  }

  fadeOut(then) {
    clearInterval(this.fade);
    this.fade = setInterval(() => {
      this.audio.volume = Math.max(0, this.audio.volume - 0.05);
      if (this.audio.volume <= 0) { clearInterval(this.fade); this.fade = null; this.audio.pause(); if (then) then(); }
    }, 60);
  }
}

const titleOf = (name) => name.replace(/\.[^.]+$/, '').replace(/^\d+[-_ ]*/, '').replace(/[-_]+/g, ' ');

// One object store of {name, blob}. Rejects when IndexedDB is unavailable (private mode).
function idb(mode, fn) {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open('shadow-warrior-sim', 1);
    req.onupgradeneeded = () => req.result.createObjectStore('tracks', { keyPath: 'name' });
    req.onerror = () => reject(req.error);
    req.onsuccess = () => {
      const db = req.result, tx = db.transaction('tracks', mode), st = tx.objectStore('tracks');
      let out; const r = fn(st);
      if (r && 'onsuccess' in r) r.onsuccess = () => { out = r.result; };
      tx.oncomplete = () => { db.close(); resolve(out); };
      tx.onerror = tx.onabort = () => { db.close(); reject(tx.error); };
    };
  });
}
