// Live hardware mode (simulator/live/bridge.py): mirror every rendered LED frame to the
// real WLED strip and take real punches from the bag. Active only when the page is
// served by the bridge with ?live=1 (the bridge's / redirects there), so the static
// GitHub Pages build never opens a socket.
import { keepConnected } from './reconnect.js';
import { COLUMNS } from './wled.js';
import { OutputSmoother } from './led-wasm/shadow_warrior_led_wasm.js';

const QS = new URLSearchParams(location.search);
/** The remote <-> engine protocol version, sent in the ws URL. Bump it whenever the commands or their meaning change: the
 * bridge refuses commands from a page whose version differs from the engine's and tells it to reload (5.12: a stale Plan
 * page kept the engine isolated for hours). 2 = 5.12: no Plan tab (hold / planpin / view / song gone), Force (cmd 'force'), Music only an explicit switch. */
export const REMOTE_PROTO = 2;
/** Brain mode (bridge.py --brain): the real brain-rs runs the game; the page shows and drives it. */
export const BRAIN_REQUESTED = QS.has('brain');
/** Engine (?engine=1, the headless sw-sim-engine service): this page always drives the strip; other pages remote-control it. */
export const ENGINE_REQUESTED = QS.has('engine') && !BRAIN_REQUESTED;
export const LIVE_REQUESTED = QS.has('live') || BRAIN_REQUESTED || ENGINE_REQUESTED;

/**
 * Resample one column (Float32Array RGB 0..1, n LEDs) into `m` 8-bit LEDs by area
 * averaging (upsampling falls back to nearest), writing into out[off..].
 */
export function resampleColumn(src, n, m, out, off, reverse = false) {
  const step = n / m;
  for (let j = 0; j < m; j++) {
    const a = j * step, b = a + step;
    let r = 0, g = 0, bl = 0, w = 0;
    for (let i = Math.floor(a); i < Math.min(n, Math.ceil(b)); i++) {
      const cover = Math.min(b, i + 1) - Math.max(a, i);
      if (cover <= 0) continue;
      r += src[i * 3] * cover; g += src[i * 3 + 1] * cover; bl += src[i * 3 + 2] * cover; w += cover;
    }
    if (!w) { const i = Math.min(n - 1, Math.floor(a)); r = src[i * 3]; g = src[i * 3 + 1]; bl = src[i * 3 + 2]; w = 1; }
    const k = off + (reverse ? m - 1 - j : j) * 3;
    out[k] = Math.round(Math.min(1, Math.max(0, r / w)) * 255);
    out[k + 1] = Math.round(Math.min(1, Math.max(0, g / w)) * 255);
    out[k + 2] = Math.round(Math.min(1, Math.max(0, bl / w)) * 255);
  }
}

/** Strip layouts (the Live panel's "Strip layout"): `one` = the whole strip is one column (home tuning:
 *  one 180-LED strip = one venue column), `four` = the bridge's four columns end to end. */
export const STRIP_LAYOUTS = { one: 'One column (whole strip)', four: '4 columns' };
export const DEFAULT_STRIP_LAYOUT = 'one';
export const stripLayout = (v) => (v in STRIP_LAYOUTS ? v : DEFAULT_STRIP_LAYOUT);

let maxBuf = new Float32Array(0);
/** Per-LED, per-channel maximum over the rig's columns (Float32Array RGB, rig.n LEDs). */
export function maxColumn(rig) {
  const len = rig.n * 3;
  if (maxBuf.length !== len) maxBuf = new Float32Array(len);
  maxBuf.fill(0);
  for (const col of rig.cols) for (let i = 0; i < len; i++) if (col[i] > maxBuf[i]) maxBuf[i] = col[i];
  return maxBuf;
}

/**
 * The rig as a strip frame of `count` LEDs (RGB bytes into `out`).
 * `layout` one (default): one column over the whole strip, base first: every LED is the brightest
 * of that height across the rig's columns (so a punch on any column still shows), resampled to `count`.
 * `serpentine` does not apply. With `column` set (SHOUT, see LiveLink.column) the strip is that one column
 * instead: the brain drives a single strip as column 0 alone.
 * `layout` four: the first four columns (the bridge's layout; a 5-column brain rig drops its 5th) end
 * to end, column 1 first, each base-first (`serpentine`: every other column runs top-down); leftover
 * LEDs stay dark.
 */
export function stripFrame(rig, count, serpentine, out, layout = DEFAULT_STRIP_LAYOUT, column = null) {
  out.fill(0);
  if (stripLayout(layout) === 'one') {
    resampleColumn(column != null && rig.cols[column] ? rig.cols[column] : maxColumn(rig), rig.n, count, out, 0);
    return out;
  }
  // The bridge's strip layout is COLUMNS (4) wide (simulator/live/layout.py PAGE_COLUMNS); a 5-column
  // brain rig mirrors its first four columns rather than squeezing five into four columns' LEDs.
  const cols = Math.min(rig.cols.length, COLUMNS), per = Math.floor(count / COLUMNS);
  for (let c = 0; c < cols; c++) resampleColumn(rig.cols[c], rig.n, per, out, c * per * 3, serpentine && c % 2 === 1);
  return out;
}

/**
 * Inverse of stripFrame: a strip frame (`count` x RGB bytes) back onto the four columns of `rig`.
 * `layout` four: count / 4 LEDs per column, column 1 first, base first (`serpentine`: odd columns run
 * top-down). `layout` one: the strip is one column, shown on every column (`count` LEDs each), as the
 * real strip shows it. Resizes the rig to that many LEDs per column.
 */
export function unstripFrame(rgb, count, serpentine, rig, layout = 'four') {
  const one = stripLayout(layout) === 'one', per = one ? count : Math.floor(count / COLUMNS);
  rig.setColumns(COLUMNS); // the bridge's canonical frame has four columns
  if (rig.n !== per) rig.resize(per);
  for (let c = 0; c < COLUMNS; c++) {
    const col = rig.cols[c], rev = !one && serpentine && c % 2 === 1, base = one ? 0 : c * per;
    for (let j = 0; j < per; j++) {
      const k = (base + (rev ? per - 1 - j : j)) * 3;
      col[j * 3] = rgb[k] / 255; col[j * 3 + 1] = rgb[k + 1] / 255; col[j * 3 + 2] = rgb[k + 2] / 255;
    }
  }
  return rig;
}

/** Frame tags the bridge puts before relayed frames (bridge.py FRAME_BRAIN / FRAME_WLED / FRAME_ENGINE). */
export const FRAME_SOURCE = { 1: 'brain', 2: 'wled', 3: 'engine' };

export class LiveLink {
  constructor({ onPunch, onStatus, onFrame, onMessage, log }) {
    this.onPunch = onPunch; this.onStatus = onStatus; this.onFrame = onFrame; this.onMessage = onMessage; this.log = log;
    this.ws = null; this.status = null; this.connected = false;
    this.enabled = true; this.serpentine = false; this.layout = DEFAULT_STRIP_LAYOUT;
    // `one` layout: null = the max over the rig's columns; a column index = that column alone (main.js sets 0 while the
    // brain renderer draws SHOUT: its five columns have their own seeded flicker, arcs and sparks, and their max hid every
    // dip; the brain drives a home strip as column 0 alone; Yarden 6.12, test/shout_wire_e2e.mjs)
    this.column = null;
    this.count = 180; this.buf = new Uint8Array(this.count * 3);
    this.lastSent = 0; this.minInterval = 1000 / 35; this.sent = 0;
    this.smoothRelease = 0; this.smoothFloor = 0; this.smoother = null; this.smoothT = null; this.smoothHere = true;
    this.connect();
    // The tab in use drives the strip: a hidden tab renders no frames, so the newest-tab rule alone
    // left the strip frozen while Yarden punched in an older tab (4.12).
    // While the PC engine is connected it owns the strip (remote.js): no claim, the bridge refuses it too.
    const claim = (why) => { if (this.connected && this.status?.owner === false && !this.status?.engine?.connected && document.visibilityState === 'visible') { this.log?.(`Live: this tab now drives the strip (${why})`, 'state'); this.take(); } };
    document.addEventListener('visibilitychange', () => claim('tab shown'));
    window.addEventListener('pointerdown', () => claim('input'), { capture: true });
    window.addEventListener('keydown', () => claim('input'), { capture: true });
  }

  connect() {
    // js/reconnect.js: the retry loop (capped backoff, silence watchdog, retry on tab shown); this page's role and protocol are in the URL
    this.link = keepConnected({
      url: () => `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/live/ws?proto=${REMOTE_PROTO}${ENGINE_REQUESTED ? '&role=engine' : ''}`,
      log: (m) => this.log?.(m, 'ignored'),
      onSocket: (ws) => { this.ws = ws; },
      onOpen: () => { this.connected = true; this.log?.(BRAIN_REQUESTED ? 'Live bridge connected: showing the brain\'s LED frames' : 'Live bridge connected: LED frames go to the real strip', 'state'); this.onStatus?.(this); },
      onClose: (ws, was) => {
        this.connected = false;
        if (was) this.log?.('Live bridge disconnected, retrying', 'ignored');
        this.onStatus?.(this);
      },
      onMessage: (e) => this.onWsMessage(e),
    });
  }

  onWsMessage(e) {
      if (e.data instanceof ArrayBuffer) {
        // Brain mode: [tag, seq u32 BE, RGB x count] from the brain (UDP) or WLED's live view.
        const b = new Uint8Array(e.data);
        if (b.length > 5) this.onFrame?.({ source: FRAME_SOURCE[b[0]] || '?', seq: new DataView(e.data).getUint32(1), rgb: b.subarray(5) });
        return;
      }
      let m; try { m = JSON.parse(e.data); } catch { return; }
      if (m.type === 'status') {
        const prevBag = this.status?.bag?.state;
        this.status = m;
        const leds = m.wled?.leds;
        if (leds && leds !== this.count) { this.count = leds; this.buf = new Uint8Array(leds * 3); }
        if (m.bag && m.bag.state !== prevBag && prevBag !== undefined) this.log?.(`Bag: ${m.bag.state}${m.bag.detail ? ` (${m.bag.detail})` : ''}`, 'presence');
        this.onStatus?.(this);
      } else if (m.type === 'punch') {
        this.onPunch?.(m);
      } else this.onMessage?.(m); // engine_state / cmd / cmd_result (engine.js, remote.js)
  }

  /** Send a JSON message to the bridge; false when not connected. */
  send(obj) {
    if (!this.connected || this.ws.readyState !== 1) return false;
    this.ws.send(JSON.stringify(obj)); return true;
  }

  /** Make this tab the one that drives the strip (the newest tab does by default). */
  take() { if (this.connected) this.ws.send(JSON.stringify({ type: 'take' })); }

  /** Called once per rendered frame; sends at most ~35 fps. */
  frame(rig, tms) {
    if (!this.enabled || !this.connected || this.status?.owner === false) return;
    // A frame that is not sent (too soon after the last one, or the socket is backed up) is folded into the next one by
    // per-LED maximum, so a one-frame light (the punch flash) is never lost to the 35 fps limit (Yarden 5.12: "often no flash").
    const skip = tms - this.lastSent < this.minInterval || this.ws.bufferedAmount > 4 * this.buf.length;
    if (skip) {
      if (!this.held || this.held.length !== this.buf.length) { this.held = new Uint8Array(this.buf.length); this.tmp = new Uint8Array(this.buf.length); this.heldN = 0; }
      stripFrame(rig, this.count, this.serpentine, this.tmp, this.layout, this.column);
      for (let i = 0; i < this.tmp.length; i++) if (this.tmp[i] > this.held[i]) this.held[i] = this.tmp[i];
      this.heldN = (this.heldN || 0) + 1;
      return;
    }
    this.lastSent = tms;
    stripFrame(rig, this.count, this.serpentine, this.buf, this.layout, this.column);
    if (this.heldN) { for (let i = 0; i < this.buf.length; i++) if (this.held[i] > this.buf[i]) this.buf[i] = this.held[i]; this.held.fill(0); this.heldN = 0; }
    // led.out_release_ms (Yarden 6.12: 60 ms) and the sim's out_floor: the led crate's per-LED output envelope on the frame that goes to the
    // strip, the same smooth.rs the brain runs on its WLED frames (the page keeps drawing its raw frame); FIGHT only (`smoothHere`,
    // set by main.js), as the brain: SHOUT's flicker and the WARMING fill go out as drawn
    if (this.smoothOn()) {
      try {
        if (!this.smoother) this.smoother = new OutputSmoother(this.smoothRelease, this.smoothFloor);
        else this.smoother.set(this.smoothRelease, this.smoothFloor);
        const dt = this.smoothT == null ? 0.033 : Math.min(0.25, Math.max(0.001, (tms - this.smoothT) / 1000));
        this.smoothT = tms;
        this.buf.set(this.smoother.apply(this.buf, dt));
      } catch (e) { console.error('live: output smoothing failed, sending raw frames from now on', e); this.smoothRelease = 0; this.smoothFloor = 0; this.log?.(`Output smoothing off: ${e?.message || e}`, 'ignored'); }
    } else { this.smoothT = null; this.smoother = null; }
    this.ws.send(this.buf);
    this.sent++;
  }

  /** `out_release_ms` / `out_floor` (tunables): the strip output envelope; 0 and 0 = off. */
  setSmoothing(releaseMs, floor) { this.smoothRelease = Math.max(0, Number(releaseMs) || 0); this.smoothFloor = Math.max(0, Math.round(Number(floor) || 0)); }
  smoothOn() { return this.smoothHere && (this.smoothRelease > 0 || this.smoothFloor > 0); }
}
