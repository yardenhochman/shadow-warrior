// music.html: pick the section of each fight track that plays in FIGHT (see segments.js).
import { loadSegments, saveLocal, saveToBridge } from './segments.js';
import { loadLoudness, gainFor } from './loudness.js';
import { features, suggest, DECODE_RATE } from './suggest.js';

const mode = new URLSearchParams(location.search).get('review');
const review = mode === 'suggested' || mode === 'candidates';   // listening pass (nudges + Save)
const candidates = mode === 'candidates';   // new tracks not in the game yet: Keep / Skip each
const BASE = '../../music/', LIST = candidates ? 'candidates.tsv' : 'playlist.tsv';
const AUDIO = candidates ? BASE + 'candidates/' : BASE;
const FADE_IN = 0.8, FADE_OUT = 1.5;
const NUDGES = [-1, -0.1, 0.1, 1];   // seconds, for the Start and End fields
const RANGE_HELP = `<br><b>Start</b> and <b>End</b> hold the exact range: type a time like <b>1:23.5</b> or just seconds (<b>83.5</b>), then press
  Enter or tap away to save. Leave End empty to play to the end of the track. The buttons nudge the time by 0.1 s or 1 s.`;
const $ = (s, el = document) => el.querySelector(s);
const status = $('#status');
const audio = new Audio(); audio.preload = 'auto';

let segs = {};
let loud = {};           // file -> {lufs, peak_dbtp, gain_db} (music/loudness.json): every track plays at the same loudness
let ctx = null, gainNode = null;
// audio -> GainNode -> speakers; the gain of the loaded track is set in load(). Made on first use (a click).
function ensureGraph() {
  if (!ctx) {
    ctx = new AudioContext(); gainNode = ctx.createGain();
    ctx.createMediaElementSource(audio).connect(gainNode); gainNode.connect(ctx.destination);
  }
  if (ctx.state === 'suspended') ctx.resume().catch(() => {});
}
let cards = [];
let cur = null;          // card whose track is loaded in `audio`
let gameMode = false;    // playing "as in game": fades and stop/loop at the end
let gameStart = 0;       // where that play began (the pick, or the suggestion)
let saveTimer = null;
let playAll = false;     // playlist mode: each section in order, the next starts when one ends
let choice = {};          // candidates: file -> 'keep' | 'skip' (music/candidates.json through the bridge)

const fmt = (t) => {
  if (t == null || !isFinite(t)) return '–';
  const m = Math.floor(t / 60), s = t - m * 60;
  return `${m}:${s.toFixed(1).padStart(4, '0')}`;
};

function setStatus(text, ok = false) { status.textContent = text; status.classList.toggle('ok', ok); }

function save() {
  saveLocal(segs);
  setStatus('Saving…');
  clearTimeout(saveTimer);
  saveTimer = setTimeout(async () => {
    const ok = await saveToBridge(segs);
    setStatus(ok ? 'Saved (game uses it)' : 'Saved in this browser', true);
  }, 300);
}

async function loadTracks() {
  const r = await fetch(BASE + LIST, { cache: 'no-store' });
  if (!r.ok) throw new Error(LIST + ' not found');
  return (await r.text()).split('\n').filter((l) => l.trim() && !l.startsWith('#'))
    .map((l) => l.split('\t')).filter((c) => c.length >= 3)
    .map(([, file, title]) => ({ file: file.trim(), title: title.trim(), url: AUDIO + file.trim() }));
}

function makeCard(track, i) {
  const el = document.createElement('section');
  el.className = 'card';
  el.innerHTML = `
    <div class="top"><span class="num">${String(i + 1).padStart(2, '0')}</span>
      <span class="title"></span><span class="chip"></span></div>
    <canvas></canvas>
    <div class="controls">
      <button data-a="play">Play</button>
      <button data-a="start">Start here</button>
      <button data-a="end">End here</button>
      <button data-a="game" class="primary">Play as in game</button>
      <button data-a="accept" class="sugg">Use suggestion</button>
      <button data-a="loop">Loop section</button>
      <button data-a="reset">Whole track</button>
      <span class="time"></span>
    </div>
    <div class="range">${['start', 'end'].map((w) => `
      <div class="rg">
        <label class="rl" for="f-${i}-${w}">${w === 'start' ? 'Start' : 'End'}</label>
        <input id="f-${i}-${w}" data-f="${w}" inputmode="decimal" autocomplete="off" spellcheck="false" placeholder="${w === 'start' ? '0:00.0' : 'end'}"
          title="${w === 'start' ? 'm:ss.s or seconds' : 'm:ss.s or seconds; empty = to the end of the track'}; Enter saves">
        <span class="nb">${NUDGES.map((d) => `<button data-a="${w[0]}${d}" aria-label="${w} ${d > 0 ? 'later' : 'earlier'} by ${Math.abs(d)} s">${d > 0 ? '+' : '−'}${Math.abs(d)}</button>`).join('')}</span>
      </div>`).join('')}
    </div>${review ? `
    <div class="controls">
      <button data-a="segplay" class="primary">Play segment</button>
      <button data-a="done" class="save">Save</button>
    </div>` : ''}${candidates ? `
    <div class="controls pick">
      <span class="lbl">In the game?</span>
      <button data-a="keep" class="keep">Keep</button>
      <button data-a="skip" class="skip">Skip</button>
    </div>` : ''}`;
  $('.title', el).textContent = track.title;
  const c = { track, el, prefilled: false, canvas: $('canvas', el), peaks: null, feats: null, sugg: [], dur: null, pos: 0, loop: false, missing: false, drag: null };
  el.addEventListener('click', (e) => { const a = e.target.dataset?.a; if (a) action(c, a); });
  el.querySelectorAll('input[data-f]').forEach((inp) => {
    inp.addEventListener('change', () => typed(c, inp));
    inp.addEventListener('focus', () => { inp.dataset.orig = inp.value; inp.select(); });
    inp.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') inp.blur();
      else if (e.key === 'Escape') { inp.value = inp.dataset.orig ?? ''; inp.classList.remove('bad'); inp.blur(); update(c); }   // back to what it was
    });
  });
  bindCanvas(c);
  return c;
}

const segOf = (c) => segs[c.track.file] || null;
const startOf = (c) => segOf(c)?.start || 0;
const endOf = (c) => segOf(c)?.end ?? c.dur;

function setSeg(c, start, end) {
  if (!start && end == null) delete segs[c.track.file];
  else segs[c.track.file] = { start: Math.max(0, +start.toFixed(2)), end: end == null ? null : +end.toFixed(2) };
  clearBad(c); update(c); save(); refreshSuggestions();
}
const clearBad = (c) => c.el.querySelectorAll('input.bad').forEach((i) => i.classList.remove('bad'));   // a red field resyncs once the range changes

function load(c) {
  if (cur !== c) {
    if (cur) cur.el.classList.remove('playing');
    cur = c; audio.src = c.track.url; c.el.classList.add('playing');
  }
  ensureGraph(); gainNode.gain.value = gainFor(loud, c.track.file);
  // The bridge re-measures a track after its pick is saved: re-read loudness.json at each play, so the new gain applies without a reload.
  loadLoudness(BASE).then((l) => { loud = l; if (cur === c) gainNode.gain.value = gainFor(loud, c.track.file); });
}

function seek(c, t) {
  load(c);
  const go = () => { audio.currentTime = t; update(c); };
  if (audio.readyState >= 1) go(); else audio.addEventListener('loadedmetadata', go, { once: true });
  update(c);
}

function playFrom(c, t, asGame = false) {
  load(c);
  gameMode = asGame; if (asGame) gameStart = t;
  const go = () => { audio.currentTime = t; audio.volume = asGame ? 0 : 1; audio.play().catch(() => {}); };
  if (audio.readyState >= 1) go(); else audio.addEventListener('loadedmetadata', go, { once: true });
}

function action(c, a) {
  const here = cur === c ? audio.currentTime : c.pos;
  const s = segOf(c);
  if (a === 'play') {
    if (cur === c && !audio.paused) audio.pause(); else playFrom(c, here);
  } else if (a === 'start') {
    const end = s?.end != null && s.end > here + 3 ? s.end : null;
    setSeg(c, here, end);
  } else if (a === 'end') {
    if (here <= startOf(c) + 3) { setStatus('End must be at least 3 s after the start'); return; }
    setSeg(c, startOf(c), here);
  } else if (a === 'game') {
    playFrom(c, s ? startOf(c) : c.sugg[0]?.start ?? 0, true);
  } else if (a === 'accept') {
    const g = c.sugg[0]; if (g) setSeg(c, g.start, g.end);
  } else if (a === 'loop') {
    c.loop = !c.loop; update(c);
  } else if (a === 'reset') {
    setSeg(c, 0, null);
  } else if (review && /^[se]-?[\d.]+$/.test(a)) {
    nudge(c, a[0], +a.slice(1));
  } else if (a === 'segplay') {
    playFrom(c, startOf(c), true);
  } else if (a === 'done') {
    setSeg(c, startOf(c), s?.end ?? null);   // setSeg writes a plain entry: the "suggested" flag is gone
    $('.chip', c.el).textContent += ' saved';
    if (candidates) pick(c, 'keep');         // saving a section means he wants the track
  } else if (a === 'keep' || a === 'skip') {
    pick(c, choice[c.track.file] === a ? null : a);   // pressing the lit one again clears it
  }
}

// "1:23.4", "83.4" or "1:23" -> seconds; '' -> null; anything else -> NaN.
export function parseTime(v) {
  v = v.trim().replace(',', '.');
  if (!v) return null;
  const m = /^(?:(\d+):)?(\d+(?:\.\d*)?)$/.exec(v);
  return m ? (+(m[1] || 0)) * 60 + +m[2] : NaN;
}

// A time typed into Start / End: saved at once (like Save, it drops the "suggested" flag).
function typed(c, inp) {
  const v = parseTime(inp.value), dur = c.dur ?? Infinity;
  let start = startOf(c), end = segOf(c)?.end ?? null;
  if (inp.dataset.f === 'start') start = v ?? 0; else end = v;
  if (end != null && end >= dur - 0.05) end = null;
  const bad = Number.isNaN(start) || Number.isNaN(end) || start < 0 || start >= dur - 3 || (end != null && end < start + 3);
  inp.classList.toggle('bad', bad);
  if (bad) { setStatus('Times are m:ss.s or seconds, and the end at least 3 s after the start'); return; }
  setSeg(c, start, end);
  if (review) $('.chip', c.el).textContent += ' saved';
  if (candidates) pick(c, 'keep');
}

// Candidates: Keep / Skip, saved at once to music/candidates.json (and this browser).
async function pick(c, v) {
  if (v) choice[c.track.file] = v; else delete choice[c.track.file];
  update(c);
  try { localStorage.setItem('sw-music-candidates', JSON.stringify(choice)); } catch {}
  setStatus('Saving…');
  let ok = false;
  try { ok = (await fetch('/live/music-candidates', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(choice) })).ok; } catch {}
  const k = Object.values(choice).filter((x) => x === 'keep').length, sk = Object.values(choice).filter((x) => x === 'skip').length;
  setStatus(`${ok ? 'Saved' : 'Saved in this browser'}: ${k} keep, ${sk} skip, ${cards.length - k - sk} to go`, true);
}
async function loadChoice() {
  try { const r = await fetch('/live/music-candidates', { cache: 'no-store' }); if (r.ok) return await r.json(); } catch {}
  try { return JSON.parse(localStorage.getItem('sw-music-candidates')) || {}; } catch { return {}; }
}

// ± buttons. Review pages: the entry stays "suggested" until Save. Elsewhere it saves at once, like Start here.
function nudge(c, which, d) {
  const had = segOf(c), s = had ? { ...had } : { start: 0, end: null };
  const dur = c.dur ?? Infinity;
  if (which === 's') s.start = Math.max(0, Math.min(+(s.start + d).toFixed(2), (s.end ?? dur) - 3));
  else s.end = Math.min(dur, Math.max(+((s.end ?? dur) + d).toFixed(2), s.start + 3));
  if (s.end != null && s.end >= dur - 0.05) s.end = null;
  if (review && had) { Object.assign(had, s); clearBad(c); update(c); } else setSeg(c, s.start, s.end);
  if (which === 's') playFrom(c, s.start, true);   // hear the new start; the end nudge just moves the edge
}

// Canvas: click to seek and play, drag the section edges.
function bindCanvas(c) {
  const tAt = (e) => {
    const r = c.canvas.getBoundingClientRect();
    return Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)) * (c.dur || 0);
  };
  const xOf = (t) => (t / c.dur) * c.canvas.getBoundingClientRect().width;
  c.canvas.addEventListener('pointerdown', (e) => {
    if (!c.dur) return;
    const r = c.canvas.getBoundingClientRect(), x = e.clientX - r.left, s = segOf(c);
    if (s) {
      if (Math.abs(x - xOf(startOf(c))) < 12) c.drag = 'start';
      else if (s.end != null && Math.abs(x - xOf(s.end)) < 12) c.drag = 'end';
    }
    if (c.drag) { c.canvas.setPointerCapture(e.pointerId); return; }
    // Playing: jump there and keep playing. Paused: only move the cursor, so Start here / End here
    // mark exactly the clicked point (Play then listens from it).
    c.pos = tAt(e);
    if (cur === c && !audio.paused) playFrom(c, c.pos, gameMode); else seek(c, c.pos);
  });
  c.canvas.addEventListener('pointermove', (e) => {
    if (!c.drag) return;
    const t = tAt(e), s = segOf(c);
    if (c.drag === 'start') s.start = Math.max(0, Math.min(t, (s.end ?? c.dur) - 3));
    else s.end = Math.min(c.dur, Math.max(t, s.start + 3));
    clearBad(c); update(c);
  });
  const done = () => { if (c.drag) { c.drag = null; setSeg(c, segOf(c).start, segOf(c).end); } };
  c.canvas.addEventListener('pointerup', done);
  c.canvas.addEventListener('pointercancel', done);
}

function update(c) {
  const s = segOf(c), chip = $('.chip', c.el);
  chip.classList.toggle('set', !!s);
  const g = c.sugg[0];
  chip.classList.toggle('guess', !s && !!g);
  chip.textContent = c.missing && !s ? 'file missing' : s ? `${fmt(s.start)} – ${s.end != null ? fmt(s.end) : 'end'}${s.suggested ? ' (auto)' : ''}`
    : g ? `Suggested ${fmt(g.start)} – ${g.end != null ? fmt(g.end) : 'end'}` : 'Whole track';
  $('[data-a=accept]', c.el).hidden = !!s || !g;
  if (candidates) {
    const ch = choice[c.track.file];
    $('[data-a=keep]', c.el).classList.toggle('on', ch === 'keep');
    $('[data-a=skip]', c.el).classList.toggle('on', ch === 'skip');
    c.el.classList.toggle('skipped', ch === 'skip');
  }
  $('[data-a=loop]', c.el).classList.toggle('on', c.loop);
  $('[data-a=play]', c.el).textContent = cur === c && !audio.paused ? 'Pause' : 'Play';
  const t = cur === c ? audio.currentTime : c.pos;
  $('.time', c.el).textContent = c.dur ? `${fmt(t)} / ${fmt(c.dur)}` : '';
  for (const inp of c.el.querySelectorAll('input[data-f]')) {   // never overwrite what is being typed
    if (inp === document.activeElement || inp.classList.contains('bad')) continue;
    const v = inp.dataset.f === 'start' ? (s ? s.start : null) : s?.end;
    inp.value = v == null ? '' : fmt(v);
  }
  draw(c);
}

function draw(c) {
  const cv = c.canvas, dpr = window.devicePixelRatio || 1;
  const w = cv.clientWidth, h = cv.clientHeight;
  if (cv.width !== Math.round(w * dpr)) { cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr); }
  const g = cv.getContext('2d'); g.setTransform(dpr, 0, 0, dpr, 0, 0); g.clearRect(0, 0, w, h);
  const css = getComputedStyle(document.documentElement), v = (n) => css.getPropertyValue(n).trim();
  if (!c.dur) {
    g.fillStyle = v('--muted'); g.font = '12px system-ui';
    g.fillText(c.missing ? 'Not downloaded: run uv run music/fetch.py' : 'Loading waveform…', 10, h / 2 + 4); return;
  }
  const s = segOf(c), a = startOf(c), b = endOf(c), X = (t) => (t / c.dur) * w;
  if (s) { g.fillStyle = v('--sel'); g.fillRect(X(a), 0, X(b) - X(a), h); }
  const top = c.sugg[0];
  if (!s && top) {
    const ge = top.end ?? c.dur;
    g.fillStyle = v('--guess-bg'); g.fillRect(X(top.start), 0, X(ge) - X(top.start), h);
    g.strokeStyle = v('--guess'); g.setLineDash([4, 3]); g.lineWidth = 1.5;
    g.strokeRect(X(top.start) + 0.75, 0.75, X(ge) - X(top.start) - 1.5, h - 1.5); g.setLineDash([]);
  }
  if (c.peaks) {
    const n = c.peaks.length;
    for (let i = 0; i < n; i++) {
      const t = (i / n) * c.dur, x = (i / n) * w, ph = Math.max(1, c.peaks[i] * (h - 6));
      g.fillStyle = s && t >= a && t <= b ? v('--wave-sel') : v('--wave');
      g.fillRect(x, (h - ph) / 2, Math.max(1, w / n - 0.5), ph);
    }
  }
  if (s) {
    g.fillStyle = v('--accent');
    g.fillRect(X(a) - 1.5, 0, 3, h);
    if (s.end != null) g.fillRect(X(b) - 1.5, 0, 3, h);
  }
  // Candidate starts (1 = best): click one to listen from there.
  c.sugg.forEach((q, i) => {
    const x = X(q.start); g.fillStyle = v('--guess');
    g.beginPath(); g.moveTo(x - 5, 0); g.lineTo(x + 5, 0); g.lineTo(x, 7); g.fill();
    g.font = '10px system-ui'; g.fillText(String(i + 1), x + 6, 9);
  });
  const t = cur === c ? audio.currentTime : c.pos;
  if (t > 0) { g.fillStyle = v('--head'); g.fillRect(X(t) - 0.5, 0, 1, h); }
}

// Waveforms: decode one track at a time, at a low sample rate (enough for an envelope).
const queue = [];
let busy = false;
async function pump() {
  if (busy || !queue.length) return;
  busy = true;
  const c = queue.shift();
  try {
    const r = await fetch(c.track.url);
    if (!r.ok) throw new Error(String(r.status));
    const buf = await new OfflineAudioContext(1, 1, DECODE_RATE).decodeAudioData(await r.arrayBuffer());
    const data = buf.getChannelData(0), n = 400, step = Math.floor(data.length / n), peaks = new Float32Array(n);
    let max = 0;
    for (let i = 0; i < n; i++) {
      let p = 0;
      for (let j = i * step, e = j + step; j < e; j++) { const x = Math.abs(data[j]); if (x > p) p = x; }
      peaks[i] = p; if (p > max) max = p;
    }
    if (max > 0) for (let i = 0; i < n; i++) peaks[i] /= max;
    c.peaks = peaks; c.dur = buf.duration;
    c.feats = features(data); suggestFor(c);
  } catch { c.missing = true; }
  update(c);
  busy = false; pump();
}

// Suggestions learn from the other tracks' hand picks (all of segments.json, also tracks not on this
// page), so they refresh whenever a pick changes.
function suggestFor(c) {
  const picks = Object.entries(segs).filter(([f, s]) => f !== c.track.file && !s.suggested).map(([, s]) => s);
  c.sugg = c.feats ? suggest(c.feats, picks) : [];
  // Candidates start like the earlier listening pass: the first suggestion, flagged until saved.
  if (candidates && !c.prefilled && !segOf(c) && c.sugg[0]) {   // once: Whole track later stays whole
    c.prefilled = true;
    segs[c.track.file] = { start: c.sugg[0].start, end: c.sugg[0].end ?? null, suggested: true };
    save();
  }
}
function refreshSuggestions() { cards.forEach((c) => { if (c.feats) { suggestFor(c); update(c); } }); }

function tick() {
  if (cur && !audio.paused) {
    const c = cur, s = segOf(c), t = audio.currentTime, end = endOf(c);
    if (gameMode) {
      const a = gameStart;
      if (t < a + FADE_IN) audio.volume = Math.max(0, Math.min(1, (t - a) / FADE_IN));
      else if (s && end && t > end - FADE_OUT) audio.volume = Math.max(0, (end - t) / FADE_OUT);
      else audio.volume = 1;
    }
    if (s && end && t >= end) {
      if (c.loop) playFrom(c, startOf(c), gameMode);
      else if (playAll) step(1);
      else { audio.pause(); audio.volume = 1; }
    }
    c.pos = t; update(c);
  }
  if (cur) {
    const t = audio.currentTime;
    $('#pl-now').textContent = `${cards.indexOf(cur) + 1}/${cards.length} ${cur.track.title} · ${fmt(t)} in ${fmt(startOf(cur))}–${fmt(endOf(cur))}`;
  }
  requestAnimationFrame(tick);
}

audio.addEventListener('play', () => { if (cur) update(cur); updatePlayer(); });
audio.addEventListener('pause', () => { if (cur) update(cur); updatePlayer(); });
audio.addEventListener('ended', () => { if (playAll && !cur?.loop) step(1); });

// Playlist bar: play every section in order; prev / next / pause / restart act on the current track,
// whose card (with its ± and Save buttons) is scrolled into view.
function playCard(c) {
  playFrom(c, startOf(c), true);
  c.el.scrollIntoView({ block: 'center', behavior: 'smooth' });
  updatePlayer();
}
function step(d) {
  if (!cards.length) return;
  const i = cur ? cards.indexOf(cur) : -1;
  let j = i + d;
  while (j >= 0 && j < cards.length && choice[cards[j].track.file] === 'skip') j += d;   // Play all skips Skip
  if (j >= cards.length) { playAll = false; audio.pause(); audio.volume = 1; setStatus('Playlist finished', true); updatePlayer(); return; }
  playCard(cards[Math.max(0, j)]);
}
function togglePlay() {
  if (!cur) { playAll = true; playCard(cards[0]); return; }
  if (audio.paused) audio.play().catch(() => {}); else audio.pause();
}
function updatePlayer() {
  $('#pl-all').textContent = playAll ? 'Playing all' : 'Play all';
  $('#pl-all').classList.toggle('on', playAll);
  $('#pl-toggle').textContent = cur && !audio.paused ? '⏸' : '▶';
}
$('#pl-all').addEventListener('click', () => {
  playAll = !playAll;
  if (playAll && (!cur || audio.paused)) playCard(cur ?? cards[0]);
  updatePlayer();
});
$('#pl-prev').addEventListener('click', () => step(-1));
$('#pl-next').addEventListener('click', () => step(1));
$('#pl-toggle').addEventListener('click', togglePlay);
$('#pl-restart').addEventListener('click', () => cur && playCard(cur));
document.addEventListener('keydown', (e) => {
  if (e.metaKey || e.ctrlKey || e.altKey || /INPUT|TEXTAREA|SELECT/.test(e.target.tagName)) return;
  const k = e.key;
  if (k === ' ') { e.preventDefault(); togglePlay(); }
  else if (k === 'ArrowRight') { e.preventDefault(); step(1); }
  else if (k === 'ArrowLeft') { e.preventDefault(); step(-1); }
  else if (k === 'r' || k === 'R') { if (cur) playCard(cur); }
});

$('#export').addEventListener('click', () => {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([JSON.stringify(segs, null, 1)], { type: 'application/json' }));
  a.download = 'segments.json'; a.click();
});
window.addEventListener('resize', () => cards.forEach(draw));

(async () => {
  try {
    const [tracks, s, ch, ld] = await Promise.all([loadTracks(), loadSegments(), candidates ? loadChoice() : {}, loadLoudness(BASE)]);
    segs = s; choice = ch; loud = ld;
    const list = $('#list');
    cards = tracks.map(makeCard);
    if (candidates) {
      $('h1').textContent = 'New tracks: keep or skip, and pick the part';
      $('.help').innerHTML = `${cards.length} candidate tracks, not in the game yet. Each starts on a suggested section.
        <b>Play segment</b> plays it with the game's fades; the ± buttons move the start and end, or type the times.
        <b>Keep</b> / <b>Skip</b> says whether it goes in the game (<b>Save</b> or a typed time also counts as Keep).
        <b>Play all</b> goes through them in order and leaves out the skipped ones.${RANGE_HELP}`;
    } else if (review) {   // only the automatic picks, fixed at load so a saved row stays visible
      cards = cards.filter((c) => segs[c.track.file]?.suggested);
      $('h1').textContent = 'Review the suggested sections';
      $('.help').innerHTML = `${cards.length} automatic picks to check. <b>Play segment</b> plays from the start with the game's fades;
        the start nudges replay from the new start. <b>Save</b> keeps the row and marks it reviewed.${RANGE_HELP}`;
    }
    if (!review) $('.help').insertAdjacentHTML('beforeend', RANGE_HELP);
    cards.forEach((c) => { list.append(c.el); update(c); });
    const io = new IntersectionObserver((es) => es.forEach((e) => {
      if (!e.isIntersecting) return;
      const c = cards.find((k) => k.el === e.target);
      io.unobserve(e.target); queue.push(c); pump();
    }), { rootMargin: '300px' });
    cards.forEach((c) => io.observe(c.el));
    const n = Object.keys(segs).length;
    setStatus(n ? `${n} sections picked` : 'No sections yet', !!n);
    window.__musicPage = { gain: () => gainNode ? gainNode.gain.value : null, loud: () => loud, choice: () => choice, cards, segs: () => segs, suggest: (c) => c.sugg, audio, player: () => ({ playAll, cur: cur ? cards.indexOf(cur) : -1, paused: audio.paused, t: audio.currentTime }) };
  } catch (e) {
    setStatus('Music not found: serve the repo with the bridge and run uv run music/fetch.py');
  }
  requestAnimationFrame(tick);
})();
