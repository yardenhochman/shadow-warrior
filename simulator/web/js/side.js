// The controls panel (Yarden 5.12: "remove the other tabs entirely and keep only Arena, with all the controls on the right
// side in a separate scroll while the arena is open, plus a force mode"). The page is one view: the arena on the left (on top
// on a phone) stays on screen; this panel scrolls on its own.
// - Engine header (top of the panel, always visible while it scrolls): the game state (OFF / STANDBY / SHOUT / FIGHT /
//   COOLDOWN) and its time, the connection, layers switched off ("Everything on"), unsaved picks, the song and the preset.
// - Stop installation / Start: all sound off, strip dark, presence and punches ignored (main.js setStopped); the engine keeps it across restarts.
// - Force state: Auto / STANDBY / SHOUT / FIGHT / COOL (js/force.js), with a banner and "Back to Auto" while a force is on.
// - Music only: a banner with its exit while on (the switch itself is in the Music section).
// - Sections (<details class="sec">): Strip and LED preset, Controls (with picks and the punch effects gallery), Shout, Music,
//   Arena status, Event log. Each remembers whether it is open. Closing Music stops a jukebox song (main.js).
const setText = (node, t) => { if (node && node.textContent !== t) node.textContent = t; };
const fmtT = (s) => (Number.isFinite(s) ? `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}` : '-:--');
const SEC_KEY = 'sw-sim-sections-v1';
/** A banner's text: the bold part always shows, the explanation hides on a phone (side.css) so the sticky header stays short. */
const banner = (node, what, more) => { setText(node.querySelector('.ehWhat'), what); setText(node.querySelector('.ehMore'), more); };

/** The game's state names as docs/GAME.md has them (the sim keeps brain-rs's internal names). */
export const STATE_NAME = { SUSPENDED: 'OFF', IDLE: 'STANDBY', WARMING: 'SHOUT', FIGHT: 'FIGHT', COOLDOWN: 'COOLDOWN' };

/**
 * ctx: { $, brain, remote() -> RemoteMode|null, conn() -> {ok, text}, musicOnly(), setMusicOnly(on), layersOff() -> [names],
 *        stopped() -> bool, setStopped(on), everythingOn(), picks() -> status|null, force() -> {target, token, leftMs}|null, canForce(), setForce(state|null),
 *        forceMine() -> bool, music() -> {title, t, playing}|null, preset() -> text, onMusicSection(open) }
 */
export function initSide(ctx) {
  const { $ } = ctx;
  const H = { state: $('ehState'), time: $('ehTime'), conn: $('ehConn'), layers: $('ehLayers'), picks: $('ehPicks'), line: $('ehLine'),
    sb: $('stopBanner'), sbText: $('stopText'), mo: $('musicOnlyBanner'), moText: $('musicOnlyText'), fb: $('forceBanner'), fbText: $('forceText') };
  H.layers.onclick = () => ctx.everythingOn();
  $('musicOnlyExit').onclick = () => ctx.setMusicOnly(false);
  $('forceExit').onclick = () => ctx.setForce(null);
  // Stop installation / Start: optimistic (the button flips at once; the engine's answer takes over, or it flips back after 4 s)
  let stopOpt = null; // { on, at }
  const setStop = (on) => { stopOpt = { on, at: performance.now() }; ctx.setStopped(on); tick.last && tick(tick.last); };
  $('stopBtn').onclick = () => setStop(true);
  $('startBtn').onclick = () => setStop(false);
  if (!ctx.canForce()) { $('stopBtn').hidden = true; }
  const forceBtns = [...document.querySelectorAll('#forceRow .forceBtn')];
  for (const b of forceBtns) b.onclick = () => ctx.setForce(b.dataset.force || null);
  if (!ctx.canForce()) $('forceRow').hidden = true;

  // ---- sections: open state remembered per section
  let open = {}; try { open = JSON.parse(localStorage.getItem(SEC_KEY) || '{}') || {}; } catch { open = {}; }
  const secs = [...document.querySelectorAll('details.sec')];
  for (const d of secs) {
    const id = d.dataset.sec;
    if (typeof open[id] === 'boolean') d.open = open[id];
    d.addEventListener('toggle', () => {
      open = { ...open, [id]: d.open }; try { localStorage.setItem(SEC_KEY, JSON.stringify(open)); } catch { /* not kept */ }
      if (id === 'music') ctx.onMusicSection(d.open);
      if (d.open) window.dispatchEvent(new Event('resize')); // canvases inside size themselves on resize
    });
  }
  const music = $('sec-music');
  if (music?.open) ctx.onMusicSection(true);
  /** Open a section and bring it into view (the mini player's title opens Music). */
  function openSection(id) {
    const d = $(`sec-${id}`); if (!d) return;
    d.open = true;
    // scroll the panel only (scrollIntoView would also move the page and with it the arena)
    const side = $('side'), head = $('engHead');
    side.scrollTo({ top: Math.max(0, side.scrollTop + d.getBoundingClientRect().top - side.getBoundingClientRect().top - head.offsetHeight - 8), behavior: 'smooth' });
  }
  const mp = $('mpTitle'); if (mp) { mp.onclick = () => openSection('music'); mp.title = 'Open the Music section'; }

  function tick(info) {
    tick.last = info;
    const st = info.currentState, R = ctx.remote();
    let isStopped = !!ctx.stopped();
    if (stopOpt) { if (isStopped === stopOpt.on || performance.now() - stopOpt.at > 4000) stopOpt = null; else isStopped = stopOpt.on; }
    // A Stop/Start the PC engine has not confirmed yet (connection down, command lost, refused): shown as such, never as done.
    const wish = ctx.stopWish?.();
    if (wish && !wish.failed) isStopped = wish.on;
    setText(H.state, isStopped ? 'STOPPED' : STATE_NAME[st] || st); H.state.dataset.s = isStopped ? 'SUSPENDED' : st;
    const showSb = isStopped || !!wish;
    $('stopBtn').hidden = isStopped || !ctx.canForce(); if (H.sb.hidden === showSb) H.sb.hidden = !showSb;
    $('startBtn').hidden = !isStopped;
    if (H.sb.dataset.pending !== String(!!wish)) H.sb.dataset.pending = String(!!wish);
    if (wish) banner(H.sbText, wish.failed ? `${wish.on ? 'STOP' : 'START'} NOT DONE` : `${wish.on ? 'STOP' : 'START'} NOT CONFIRMED YET`,
      wish.failed ? `: ${wish.error}. The PC may still be playing; press ${wish.on ? 'Stop' : 'Start'} again.` : `: ${R ? 'the PC engine has not answered, retrying' : 'not connected to the PC engine, it is sent when the connection is back'}. The PC may still be playing.`);
    else if (isStopped) banner(H.sbText, `INSTALLATION STOPPED${R ? ' on the PC engine' : ''}`, ': no sound, strip dark, presence and punches ignored until Start.');
    for (const b of forceBtns) b.disabled = isStopped;
    const left = st === 'FIGHT' ? info.fightRemainingSec : st === 'COOLDOWN' ? info.cooldownRemainingSec : null;
    setText(H.time, left != null && Number.isFinite(left) ? `${fmtT(left)} left` : `${fmtT(info.timeInStateSec)} in`);
    const c = ctx.conn(); setText(H.conn, c.text); H.conn.dataset.ok = c.ok;
    const off = ctx.layersOff();
    H.layers.hidden = !off.length;
    if (off.length) { setText(H.layers.querySelector('b'), `${off.length} layer${off.length === 1 ? '' : 's'} off`); H.layers.title = `Off: ${off.join(', ')}. Tap: switch them on (the defaults)`; }
    const p = ctx.picks();
    H.picks.hidden = !p;
    if (p) { setText(H.picks, p.dirtyN ? `${p.dirtyN} unsaved` : 'picks saved'); H.picks.dataset.dirty = String(!!p.dirtyN); }
    const mo = ctx.musicOnly();
    if (H.mo.hidden === mo) H.mo.hidden = !mo;
    if (mo) banner(H.moText, `MUSIC ONLY${R ? ' on the PC engine' : ''}`, ': only the music and its beat lights; no other sounds, shout or punch lights.');
    const f = ctx.force(), target = f?.target ?? '';
    for (const b of forceBtns) { const on = (b.dataset.force || '') === target; b.classList.toggle('on', on); b.setAttribute('aria-pressed', String(on)); }
    if (H.fb.hidden === !!f) H.fb.hidden = !f;
    if (f) banner(H.fbText, `FORCED ${STATE_NAME[f.target] || f.target}${R ? ' on the PC engine' : ''}${ctx.forceMine() || !R ? '' : ' (set by another page)'}`, ': no timeouts, presence or time-up changes.');
    const m = ctx.music();
    setText(H.line, `${m?.title ? `♫ ${m.title}${m.playing ? ` ${fmtT(m.t)}` : ' (next fight)'}` : '♫ nothing playing'} · ${ctx.preset()}`);
  }
  return { tick, openSection };
}
