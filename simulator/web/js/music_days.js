// The Music tab (Yarden 5.12: "a music tab that shows the songs and on which day they'll be heard, and lets me move songs
// between days, so a song can play on both or only on Friday"). A top-level tab next to Arena (index.html#days), made for a
// 390 px phone. One row per playlist song: number, title and artist, the length that plays in a fight (its section, else the
// whole track), a toggle per event day and a preview that plays on this device only. Each day shows its song count and minutes.
//
// Data: GET /live/music-schedule (the bridge; music/schedule.json + playlist.tsv + lengths). A toggle saves at once
// (optimistic) with POST {file, days, who}; a refused or failed save puts the toggle back and says why. A song keeps at
// least one day. The engine re-reads the file every 15 s, so a change applies from the next fight; nothing restarts.
// Without the bridge (a static copy of the page) the tab says it needs the live bridge.
//
// mountMusicDays() adds the tab row under the top bar and the tab's own section; everything else on the page is the Arena
// and is hidden while the tab is open (the game, the music and the strip keep running).
const POLL_MS = 15000;
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
const WD = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
export const dayLabel = (iso) => { const [y, m, d] = iso.split('-').map(Number); return `${WD[new Date(y, m - 1, d).getDay()]} ${d}.${m}`; };
export const clock = (s) => (s == null ? '–' : `${Math.floor(s / 60)}:${String(Math.round(s % 60)).padStart(2, '0')}`);
/** Seconds a fight plays of the track: its section, else the whole track (null when unknown). */
export function playLength(t) {
  const sec = t.section;
  if (!sec) return t.duration ?? null;
  const end = sec.end ?? t.duration;
  return end == null ? null : Math.max(0, end - (sec.start || 0));
}
const splitTitle = (title) => { const i = title.indexOf(' - '); return i > 0 ? { artist: title.slice(0, i), song: title.slice(i + 3) } : { artist: '', song: title }; };
const who = () => { const m = /(iPhone|iPad|Android|Macintosh|Windows|Linux)/.exec(navigator.userAgent); return `music tab (${m ? m[1] : 'browser'})`; };

export function mountMusicDays({ after = document.querySelector('.topbar'), arena = () => [...document.body.children].filter((n) => n.matches('main, .layout, footer')) } = {}) {
  if (!document.querySelector('link[href$="music_days.css"]')) { const l = document.createElement('link'); l.rel = 'stylesheet'; l.href = new URL('../music_days.css', import.meta.url).href; document.head.append(l); }
  const tabs = el('nav', 'mdTabs'); tabs.setAttribute('aria-label', 'Page');
  const tArena = el('button', 'mdTab', 'Arena'), tMusic = el('button', 'mdTab', 'Music');
  for (const [b, id] of [[tArena, 'arena'], [tMusic, 'days']]) { b.type = 'button'; b.dataset.tab = id; b.setAttribute('role', 'tab'); tabs.append(b); }
  tabs.setAttribute('role', 'tablist');
  after.after(tabs);

  const sec = el('section', 'mdPage'); sec.id = 'musicDays'; sec.hidden = true; sec.setAttribute('aria-label', 'Music: which day each song plays');
  const head = el('div', 'mdHead');
  head.append(el('h1', 'mdTitle', 'Music'), el('p', 'mdSub', 'Which event day each fight song plays on. Tap a day to add or remove the song. Changes reach the arena within 15 s and apply from the next fight.'));
  const daysBox = el('div', 'mdDays');
  const status = el('div', 'mdStatus'); status.id = 'mdStatus'; status.setAttribute('role', 'status'); status.setAttribute('aria-live', 'polite');
  const list = el('ol', 'mdList');
  sec.append(head, daysBox, status, list);
  tabs.after(sec);

  let data = null, pending = 0, poll = 0, statusTimer = 0;
  const preview = new Audio(); preview.preload = 'none'; let previewing = null, previewStop = 0;

  const say = (msg, kind = '') => { status.textContent = msg; status.dataset.kind = kind; clearTimeout(statusTimer); if (kind !== 'error') statusTimer = setTimeout(() => { status.textContent = ''; }, 6000); };

  function renderDays() {
    const today = data.today_day;
    daysBox.replaceChildren(...data.days.map((d, i) => {
      const on = data.tracks.filter((t) => t.days.includes(d));
      const known = on.map(playLength).filter((x) => x != null), mins = Math.round(known.reduce((a, b) => a + b, 0) / 60);
      const only = on.filter((t) => t.days.length === 1).length;
      const card = el('div', 'mdDayHead' + (d === today ? ' today' : '')); card.dataset.day = d;
      const notes = [`${mins} min`, only ? `${only} only this day` : '', d === data.today ? 'today' : d === today ? 'the arena plays this list now' : '',
        known.length < on.length ? `${on.length - known.length} without a length` : ''].filter(Boolean);
      card.append(el('div', 'mdDayName', `${dayLabel(d)} · day ${i + 1}`), el('div', 'mdDayCount', `${on.length} songs`), el('div', 'mdDayNote', notes.join(' · ')));
      return card;
    }));
  }

  function renderRow(li, t) {
    const { artist, song } = splitTitle(t.title), len = playLength(t);
    const play = el('button', 'mdPlay' + (previewing === t.file ? ' on' : ''), previewing === t.file ? '■' : '▶');
    play.type = 'button'; play.dataset.a = 'preview'; play.setAttribute('aria-label', `${previewing === t.file ? 'Stop preview of' : 'Preview'} ${t.title} on this device`);
    const info = el('div', 'mdInfo');
    const line1 = el('div', 'mdSong'); line1.append(el('span', 'mdNum', String(t.n)), el('span', 'mdName', song));
    const line2 = el('div', 'mdMeta', [artist, len == null ? '' : `${clock(len)}${t.section ? ' section' : ''}`].filter(Boolean).join(' · '));
    if (t.days.length < data.days.length) line1.append(el('span', 'mdOnly', `${t.days.map((d) => dayLabel(d).split(' ')[0]).join(' + ')} only`));
    info.append(line1, line2);
    const toggles = el('div', 'mdToggles');
    data.days.forEach((d) => {
      const b = el('button', 'mdDay', dayLabel(d).split(' ')[0]);
      const on = t.days.includes(d);
      b.type = 'button'; b.dataset.day = d; b.setAttribute('aria-pressed', String(on));
      b.title = `${on ? 'Plays' : 'Does not play'} on ${dayLabel(d)}`;
      b.setAttribute('aria-label', `${t.title}: ${dayLabel(d)}`);
      b.append(el('small', null, dayLabel(d).split(' ')[1]));
      toggles.append(b);
    });
    li.className = 'mdRow' + (t.days.length < data.days.length ? ' partial' : ''); li.dataset.file = t.file;
    li.replaceChildren(play, info, toggles);
  }

  function render() {
    if (!data) return;
    renderDays();
    const rows = data.tracks.map((t) => { const li = list.querySelector(`li[data-file="${CSS.escape(t.file)}"]`) || el('li'); renderRow(li, t); return li; });
    list.replaceChildren(...rows);
  }

  async function load(quiet) {
    if (pending) return;   // a save in flight: its answer is newer
    try {
      const r = await fetch('/live/music-schedule', { cache: 'no-store' });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const fresh = await r.json();
      if (pending) return;
      data = fresh; render();
    } catch (e) {
      if (!data) { list.replaceChildren(); daysBox.replaceChildren(); }
      if (!quiet || !data) say(`Could not load the schedule (${e.message}). The Music tab needs the live bridge (simulator/live/bridge.py).`, 'error');
    }
  }

  async function toggle(file, day) {
    const t = data?.tracks.find((x) => x.file === file); if (!t) return;
    const on = t.days.includes(day);
    if (on && t.days.length === 1) { say(`${splitTitle(t.title).song} must play on at least one day: add the other day first.`, 'warn'); list.querySelector(`li[data-file="${CSS.escape(file)}"]`)?.classList.add('shake'); setTimeout(() => list.querySelector('.shake')?.classList.remove('shake'), 500); return; }
    const old = t.days, days = on ? t.days.filter((d) => d !== day) : [...t.days, day].sort();
    t.days = days; render();   // optimistic
    pending++;
    let res = null, err = null;
    try {
      const r = await fetch('/live/music-schedule', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ file, days, who: who() }) });
      res = await r.json().catch(() => null);
      if (!r.ok || !res?.ok) err = res?.error || `HTTP ${r.status}`;
    } catch (e) { err = e.message; }
    pending--;
    const name = splitTitle(t.title).song;
    if (err) { t.days = old; render(); say(`Not saved: ${err}. ${name} stays on ${old.map(dayLabel).join(' and ')}.`, 'error'); return; }
    if (!pending) { data = { ...data, ...res }; render(); }
    say(`Saved: ${name} plays ${days.length === data.days.length ? 'on every day' : `only on ${days.map(dayLabel).join(' and ')}`}.`, 'ok');
  }

  function togglePreview(file) {
    clearTimeout(previewStop);
    if (previewing === file) { preview.pause(); previewing = null; render(); return; }
    const t = data.tracks.find((x) => x.file === file);
    previewing = file; preview.src = `/music/${encodeURIComponent(file)}`;
    const start = t.section?.start || 0;
    preview.addEventListener('loadedmetadata', () => { preview.currentTime = start; }, { once: true });
    preview.play().catch((e) => { previewing = null; render(); say(`Preview did not start: ${e.message}`, 'error'); });
    previewStop = setTimeout(() => { if (previewing === file) { preview.pause(); previewing = null; render(); } }, 30000);   // a taste, not the whole song
    render();
  }
  preview.addEventListener('ended', () => { previewing = null; render(); });

  list.addEventListener('click', (ev) => {
    const li = ev.target.closest('li[data-file]'); if (!li) return;
    const day = ev.target.closest('[data-day]'), pv = ev.target.closest('[data-a="preview"]');
    if (day) toggle(li.dataset.file, day.dataset.day);
    else if (pv) togglePreview(li.dataset.file);
  });

  const isOpen = () => location.hash === '#days';
  function show() {
    const open = isOpen();
    sec.hidden = !open;
    for (const n of arena()) n.hidden = open;
    tArena.setAttribute('aria-selected', String(!open)); tMusic.setAttribute('aria-selected', String(open));
    document.body.classList.toggle('mdOpen', open);
    clearInterval(poll);
    if (open) { load(false); poll = setInterval(() => load(true), POLL_MS); }
    else if (previewing) { preview.pause(); previewing = null; }
  }
  tArena.addEventListener('click', () => { if (isOpen()) history.pushState(null, '', location.pathname + location.search + '#arena'); show(); });
  tMusic.addEventListener('click', () => { if (!isOpen()) history.pushState(null, '', location.pathname + location.search + '#days'); show(); });
  addEventListener('hashchange', show); addEventListener('popstate', show);
  show();
  return { show, load, get data() { return data; } };
}
