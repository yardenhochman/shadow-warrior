// Music focus (?focus=music, card 930): only the music's own light effects reach the strip,
// so the beat dance and drum hits can be tuned by ear and eye (Yarden 4.12).
// - The fight playlist plus the candidate tracks play nonstop, track after track, from a Start
//   button (browsers need a click before sound); a list picks any song. The state machine no longer starts or stops it.
// - Every other sound is silent: punch, shout, arena open, victory, defeat, K.O., heartbeat, wind.
// - The LEDs show only the beat layer (js/beatlayer.js) on black, in every state: no preset,
//   no shout, punch or game-flow lights. The tunables "Lights dance to the beat" and
//   "Lights hit with the drums" still apply, live.
// Without ?focus=music the page is unchanged.

const KEEP = new Set(['constructor', 'ensure', 'bus', 'level', 'isOn', 'setMix', 'env', 'noiseHit', 'tone']);

export const musicFocusRequested = () => new URLSearchParams(location.search).get('focus') === 'music';

export function initMusicFocus({ brainLeds, rig, playlist, sfx, ambience, log }) {
  // silence everything but the playlist
  for (const k of Object.getOwnPropertyNames(Object.getPrototypeOf(sfx))) if (!KEEP.has(k) && typeof sfx[k] === 'function') sfx[k] = () => {};
  for (const k of ['setup', 'update', 'beat']) if (typeof ambience[k] === 'function') ambience[k] = () => {};
  // no shout / punch input to the lights (punches would also boost the dance)
  brainLeds.shout = () => {}; brainLeds.punch = () => {};

  // LEDs: black + the beat layer, whichever renderer the page would use
  let last = performance.now();
  const draw = (r) => {
    const now = performance.now(), dt = Math.min(Math.max((now - last) / 1000, 0), 0.25); last = now;
    for (const c of r.cols) c.fill(0);
    if (!brainLeds.beatOn) return true;
    const m = brainLeds.music(), file = m ? m.file : null;
    if (file !== brainLeds.beatFile) { brainLeds.beatFile = file; brainLeds.beat.setTrack(file ? brainLeds.beatGrids[file] : null); }
    brainLeds.beat.apply(r.cols.slice(0, brainLeds.columns), r.n, m ? m.t : null, dt);
    return true;
  };
  brainLeds.render = (dt, r) => draw(r);
  rig.render = () => draw(rig);

  // nonstop playlist + a small bar to start, pause and skip
  const bar = document.createElement('div');
  bar.id = 'musicFocus';
  bar.style.cssText = 'position:fixed;z-index:1000;bottom:12px;left:50%;transform:translateX(-50%);display:flex;gap:8px;align-items:center;'
    + 'max-width:calc(100vw - 32px);padding:8px 12px;border-radius:10px;background:#1d1030;color:#f3e9ff;font:14px system-ui,sans-serif;'
    + 'box-shadow:0 4px 18px #0008;border:1px solid #7a4bd1';
  const label = document.createElement('span'); label.style.cssText = 'overflow:hidden;text-overflow:ellipsis;white-space:nowrap';
  const btn = (text, title, fn) => { const b = document.createElement('button'); b.type = 'button'; b.className = 'btn small'; b.textContent = text; b.title = title; b.onclick = fn; return b; };
  const start = btn('▶ Start music', 'Play the fight playlist nonstop', () => {
    if (!playlist.available) { label.textContent = 'Music only: no tracks loaded'; return; }
    sfx.ensure(); sfx.ctx?.resume?.();
    if (playlist.playing && playlist.audio.paused) playlist.audio.play().catch(() => {});
    else if (!playlist.playing) playlist.play();
    render();
  });
  const pause = btn('⏸', 'Pause', () => { playlist.audio.pause(); render(); });
  const next = btn('⏭', 'Next track', () => { if (!playlist.playing) playlist.play(); else playlist.skip(); render(); });
  // any song: pick it from the list (the chosen tracks, then the candidates)
  const pick = document.createElement('select'); pick.title = 'Play this song';
  pick.style.cssText = 'max-width:min(52vw,420px);font:inherit;padding:4px;border-radius:6px;background:#2b1a45;color:inherit;border:1px solid #7a4bd1';
  pick.onchange = () => { playlist.idx = Number(pick.value); sfx.ensure(); sfx.ctx?.resume?.(); playlist.play(); render(); };
  let listed = -1;
  bar.append(label, pick, start, pause, next);
  document.body.append(bar);
  const render = () => {
    const on = playlist.playing && !playlist.audio.paused;
    if (listed !== playlist.tracks.length) {
      listed = playlist.tracks.length;
      pick.replaceChildren(...playlist.tracks.map((t, i) => Object.assign(document.createElement('option'), { value: i, textContent: `${i + 1}. ${t.title}${t.candidate ? ' (candidate)' : ''}` })));
    }
    pick.value = String(playlist.idx);
    label.textContent = `Music only${playlist.tracks.length ? '' : ': loading tracks'}`;
    start.style.display = on ? 'none' : ''; pause.style.display = on ? '' : 'none';
  };
  addCandidates(playlist).then(render);
  const prev = playlist.onchange;
  playlist.onchange = () => { prev(); render(); };
  playlist.audio.addEventListener('play', render); playlist.audio.addEventListener('pause', render);
  render();
  log('Music focus: only the beat dance and drum hits on the LEDs, the playlist plays nonstop, all other sounds off', 'state');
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
  } catch (e) { console.warn('music focus: candidates not loaded', e); }
}
