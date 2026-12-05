// Remote mode (card 930, Yarden 4.12): while the PC engine (the headless sw-sim-engine service,
// js/engine.js) is connected to the bridge, this page is a remote control for it:
// - it plays no audio (the AudioContext stays suspended, the local player never starts) and never
//   drives the strip (the bridge gives the strip to the engine);
// - the Music view, tunables, Controls, punches, shouts, presence and state jumps become commands
//   ({type: 'cmd', cmd: ...}) the bridge forwards to the engine;
// - the engine's state (engine_state, ~4 per second) fills the Music view, the Controls and the
//   arena panels, and its strip frames (binary tag 3) replace the locally rendered LEDs, so the
//   arena and the LED columns show what the real strip shows;
// - when the engine goes away the page goes back to local mode (its own settings come back) and the
//   header tag says so. The tag also switches remote mode off for this page.
// Without an engine nothing here does anything: the page works as before.
import { unstripFrame } from './live.js';

// After a local change the engine's echoes of that key are ignored until the engine reports the value just sent (older
// slider positions still in flight do not move the slider back, audit 5.12 item 13), or HOLD_MAX_MS passed (the engine
// changed or refused it: then its value wins and the console says so).
const HOLD_MAX_MS = 4000;
/** Stable JSON (sorted keys) for comparing object settings (the sandbox's stage presets and fine-tuning). */
const stable = (v) => JSON.stringify(v, (k, x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : x));
export const same = (a, b) => (typeof a === 'number' && typeof b === 'number' ? Math.abs(a - b) <= 1e-6 * Math.max(1, Math.abs(a))
  : a && b && typeof a === 'object' && typeof b === 'object' ? stable(a) === stable(b) : a === b);

export class RemoteMode {
  /**
   * api: { live, log, playlist, sfx, rig,
   *        snapshot() -> this page's own settings, restore(snap),
   *        apply(kind, value) for 'cfg' | 'ctl' | 'str' | 'mix' | 'prefs' | 'strip' | 'leds' engine values,
   *        onEngage(), onDisengage() }
   */
  constructor(api) {
    Object.assign(this, { live: api.live, log: api.log, playlist: api.playlist, sfx: api.sfx, rig: api.rig });
    this.api = api;
    this.engineUp = false; this.optOut = false; this.on = false; this.everSeen = false;
    this.state = {}; this.musicAt = 0; this.holdMusic = 0; this.recent = new Map(); this.frameAt = -1e9; this.frames = 0;
    this.musicView = null; this.saved = null; this.fileKey = '';
    this.tag = this.makeTag();
    // No sound on a remote: keep the AudioContext suspended; the local player never starts.
    const sfx = this.sfx, ensure = sfx.ensure.bind(sfx);
    sfx.ensure = () => {
      if (!this.on) return ensure();
      if (!sfx.ctx) ensure();
      if (sfx.ctx.state === 'running') sfx.ctx.suspend();
      return sfx.ctx;
    };
    for (const k of ['play', 'skip', 'stop']) {
      const orig = this.playlist[k].bind(this.playlist);
      this.playlist[k] = (...a) => (this.on ? false : orig(...a));
    }
  }

  get active() { return this.on; }

  /** Stop installation / Start on the PC engine (Yarden 5.12 22:20: the press never reached it, the phone's socket was down and the
   *  page stopped only itself). The wish is kept until engine_state.stopped says it happened: sent at once if this page controls the
   *  engine, re-sent every 1.5 s (the command is idempotent) and on every reconnect, given up after 2 min or on a refusal. The panel
   *  shows `stopWish` (side.js) so a press that did not arrive is never shown as done. */
  requestStop(on) {
    this.stopWish = { on: !!on, at: performance.now(), tries: 0, error: null, failed: false };
    this.log(`Remote: ${on ? 'Stop' : 'Start'} requested${this.on ? '' : ' (not connected to the PC engine yet: it is sent when the connection is back)'}`, 'state');
    this.pumpStop();
    if (!this.stopTimer) this.stopTimer = setInterval(() => this.pumpStop(), 1500);
  }

  pumpStop() {
    const w = this.stopWish;
    if (!w) { clearInterval(this.stopTimer); this.stopTimer = null; return; }
    if (this.on && this.state.stopped === w.on && w.tries > 0) { this.log(`Remote: the PC engine confirmed ${w.on ? 'Stop' : 'Start'}`, 'state'); this.stopWish = null; return; }
    if (w.failed) return;
    if (performance.now() - w.at > 120000) { w.failed = true; w.error = 'the PC engine did not answer for 2 minutes'; this.log(`Remote: ${w.on ? 'Stop' : 'Start'} NOT delivered (${w.error})`, 'ignored'); return; }
    if (!this.on) return;
    if (this.live.send({ type: 'cmd', cmd: 'installation', on: w.on })) w.tries++;
  }

  makeTag() {
    const ref = document.getElementById('liveTag');
    const b = document.createElement('button');
    b.type = 'button'; b.id = 'remoteTag'; b.className = 'liveTag'; b.hidden = true; b.style.cursor = 'pointer';
    b.onclick = () => { this.optOut = !this.optOut; this.log(this.optOut ? 'Remote: off for this page (local simulator; the PC engine keeps the strip)' : 'Remote: controlling the PC engine again', 'state'); this.update(); };
    ref?.after(b);
    return b;
  }

  renderTag(note) {
    const b = this.tag;
    b.hidden = !this.everSeen;
    b.classList.toggle('on', this.on);
    b.textContent = this.on ? 'Remote: PC engine' : this.engineUp ? 'Local (PC engine on)' : 'Local: PC engine lost';
    b.title = note || (this.on ? 'This page controls the PC engine: sound from the PC, the strip shows the engine. Click: use this page on its own.'
      : this.engineUp ? 'This page runs its own simulator; the PC engine keeps the strip. Click: control the PC engine.'
        : 'The PC engine disconnected: this page runs on its own (and drives the strip when it is the newest page).');
  }

  /** LiveLink status: engage when the bridge reports an engine, fall back when it goes. */
  onStatus(st) {
    const up = !!(this.live.connected && st?.engine?.connected);
    if (up !== this.engineUp) {
      this.engineUp = up;
      if (up) { this.everSeen = true; this.log('Bridge: the PC engine is running', 'state'); }
      else if (this.everSeen) this.log(this.live.connected ? 'PC engine disconnected: this page is back in local mode' : 'Bridge connection lost: local mode', 'ignored');
    }
    this.update();
  }

  update() {
    const want = this.engineUp && !this.optOut;
    if (want !== this.on) { if (want) this.engage(); else this.disengage(); }
    this.renderTag();
    if (this.on && this.stopWish) this.pumpStop(); // a Stop pressed while the connection was down goes out as soon as it is back
  }

  engage() {
    this.saved = this.api.snapshot();
    this.on = true;
    this.playlist.audio.pause();
    if (this.sfx.ctx?.state === 'running') this.sfx.ctx.suspend();
    this.api.onEngage?.();
    this.applyAll(this.state, true);
    this.log('Remote mode: this page controls the PC engine (sound from the PC, the strip and these LEDs show the engine)', 'state');
  }

  disengage() {
    this.on = false;
    this.playlist.playing = false;
    if (this.saved) { this.api.restore(this.saved); this.saved = null; }
    this.recent.clear();
    this.api.onDisengage?.();
    this.playlist.onchange();
  }

  /** Text messages the LiveLink does not handle itself. */
  onMessage(m) {
    if (m.type === 'engine_state') {
      if (m.full) this.state = {};
      for (const [k, v] of Object.entries(m)) if (k !== 'type' && k !== 'full') this.state[k] = v;
      if (m.music) this.musicAt = performance.now();
      if (this.on) this.applyAll(m, !!m.full);
    } else if (m.type === 'cmd_result' && !m.ok) {
      if (m.cmd === 'installation' && this.stopWish) { this.stopWish.failed = true; this.stopWish.error = m.error || 'refused'; }
      console.warn('remote: command failed', m);
      this.log(`Remote: ${m.cmd} not done (${m.error})`, 'ignored');
      if (m.reload) this.reload(m.error);
    }
  }

  /** The bridge or the engine says this page is stale (old version, or a Plan step the engine no longer knows): reload,
   *  at most once a minute (a page that comes back stale again keeps its error in the log instead of looping). */
  reload(why) {
    let last = 0; try { last = Number(sessionStorage.getItem('sw-remote-reload-at')) || 0; } catch { /* no storage */ }
    if (Date.now() - last < 60000) return;
    try { sessionStorage.setItem('sw-remote-reload-at', String(Date.now())); } catch { /* no storage */ }
    console.warn(`remote: reloading this page: ${why}`);
    this.log(`Remote: reloading this page (${why})`, 'ignored');
    setTimeout(() => location.reload(), 300);
  }

  /** Engine strip frames: shown on the arena and the LED columns instead of the local render. */
  onFrame(f) {
    if (!this.on || f.source !== 'engine') return;
    unstripFrame(f.rgb, f.rgb.length / 3, !!this.state.strip?.serpentine, this.rig, this.state.strip?.layout || 'four'); // an engine without layout = 4 columns
    this.frameAt = performance.now(); this.frames++;
  }

  /** May the engine's value `v` of kind:key be shown? Not while a value this page sent is still on its way. */
  fresh(kind, key, v) {
    const id = `${kind}:${key}`, r = this.recent.get(id);
    if (!r) return true;
    const val = kind === 'mix' ? v?.vol : v;
    if (same(val, r.value)) { this.recent.delete(id); return true; }
    if (performance.now() - r.at > HOLD_MAX_MS) {
      console.warn(`remote: the engine did not confirm ${id}=${JSON.stringify(r.value)} within ${HOLD_MAX_MS} ms; showing its ${JSON.stringify(val)}`);
      this.recent.delete(id); return true;
    }
    return false;
  }

  applyAll(m, full) {
    for (const kind of ['cfg', 'ctl', 'str', 'mix', 'prefs']) {
      if (!m[kind]) continue;
      const v = Object.fromEntries(Object.entries(m[kind]).filter(([k, x]) => this.fresh(kind, k, x)));
      if (Object.keys(v).length) this.api.apply(kind, v);
    }
    if (m.strip) this.api.apply('strip', m.strip);
    if (m.leds) this.api.apply('leds', m.leds);
    let relist = false;
    if (m.tracks) {
      const key = m.tracks.map((t) => t.file).join('\n');
      if (key !== this.fileKey || full) { this.fileKey = key; this.playlist.tracks = m.tracks.map((t) => ({ ...t })); relist = true; }
    }
    const mu = this.state.music;
    if (mu) { this.playlist.idx = mu.idx; this.playlist.playing = !!mu.playing; }
    if (m.music || relist) { this.playlist.onchange(); this.musicView?.refresh(relist); }
  }

  /** The Music view's clock: the engine's position, run forward since its last update. */
  clock() {
    const m = this.state.music;
    if (!m) return { t: 0, dur: NaN, paused: true };
    const run = !!m.playing && !m.paused;
    const dur = Number.isFinite(m.dur) ? m.dur : NaN;
    let t = (m.t || 0) + (run ? (performance.now() - this.musicAt) / 1000 : 0);
    if (Number.isFinite(dur)) t = Math.min(t, dur);
    return { t, dur, paused: !run };
  }

  get musicOnly() { return this.state.music?.musicOnly ?? false; } // explicit switch, off by default (5.12)

  /** The engine's arena state for the scene and panels (IDLE until the first update). */
  info() { return this.state.arena || { currentState: 'IDLE', timeInStateSec: 0 }; }

  /** Send a command to the engine (via the bridge); the shown state moves at once where it can. */
  cmd(c) {
    const ok = this.live.send({ type: 'cmd', ...c });
    if (!ok) { this.log(`Remote: ${c.cmd} not sent (bridge not connected)`, 'ignored'); return false; }
    const m = this.state.music;
    if (m) {
      const now = performance.now(), cur = this.clock().t;
      if (c.cmd === 'seek') { m.t = c.t; this.musicAt = now; }
      else if (c.cmd === 'pause') { m.t = cur; m.paused = true; this.musicAt = now; }
      else if (c.cmd === 'resume' && m.playing) { m.t = cur; m.paused = false; this.musicAt = now; }
      this.musicView?.refresh();
    }
    return true;
  }

  /** A change made on this page: send it to the engine and keep the engine's stale echo off it for a moment. */
  local(kind, key, value, { play = false } = {}) {
    if (!this.on) return;
    this.recent.set(`${kind}:${key}`, { at: performance.now(), value });
    if (kind === 'cfg') this.cmd({ cmd: 'tunable', key, value });
    else if (kind === 'str') this.cmd({ cmd: 'strength', id: key, value });
    else if (kind === 'mix') this.cmd({ cmd: 'volume', id: key, value });
    else if (kind === 'prefs') this.cmd({ cmd: 'prefs', set: { [key]: value }, ...(play ? { play: true } : {}) });
  }

  /** Several values of one kind changed here at once (Reset tunables): one command for all of them. */
  localMany(kind, values) {
    if (!this.on || kind !== 'cfg') return;
    for (const [k, value] of Object.entries(values)) this.recent.set(`${kind}:${k}`, { at: performance.now(), value });
    this.cmd({ cmd: 'tunables', values });
  }

  /** The whole Controls state changed here (a toggle, a preset). */
  controls(st) {
    if (!this.on) return;
    for (const [k, value] of Object.entries(st)) this.recent.set(`ctl:${k}`, { at: performance.now(), value });
    this.cmd({ cmd: 'controls', state: st });
  }
}
