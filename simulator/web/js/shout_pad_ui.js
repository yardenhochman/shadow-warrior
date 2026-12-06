// Shout pad UI: press and hold on the XY pad to shout through the speakers; the same signal goes
// through the real front-end into the shout detector (FeatureSource.startNode). Pure parts: shout_pad.js, shout_voice.js.
// "Recorded voices" (shout_pad_bank.js): the same path with a looped recording instead of the synth.
// Remote mode (js/remote.js, Yarden 4.12): a remote plays nothing itself. While held, the pad sends its live
// position to the PC engine ({cmd: 'pad', id, on, f0, db, tone, clip}, ~25 per second; on: false on release); the
// engine (engineCmd below, via js/engine.js) plays that voice or clip to the PC speakers through the same detector
// tap, stops it by itself when updates stop for PAD_LOST_MS, and reports its detector reading as engine_state.pad,
// which the remote's readout shows.
// Readout: "detector hears" = the front-end's db_above_floor (dB above the room's noise floor), the scale of
// shout_margin_db and of the shout meter's shout_lo_db / shout_hi_db; the tag next to it = the detector's per-frame
// shout state. "pad out" = the pad's own output level (dBFS RMS).
import { TONES, TONE_IDS, BED_DB } from './shout_voice.js';
import { padToParams, xFromF0, yFromDb, PAD_F0_MIN, PAD_F0_MAX, PAD_DB_MIN, PAD_DB_MAX, brainIntensity, PadRun, makeRecord, engineRecord, recordLine } from './shout_pad.js';
import { initRecordedVoices } from './shout_pad_bank.js';
import { clipGain } from './voice_bank.js';
import { earPlan, synthSource, predict as splPredict } from './spl_cal.js';
import { createDemoRow, demoTargetDb, padDbFor, padMeasuredDb, fillStats, resultText, DEMO_HOLD_S } from './shout_demo.js';

const IDLE_STOP_MS = 4000;   // keep the detector tap open this long after the last shout (no worklet restart per press)
const SETTLE_MS = 900;       // after release: let the detector finish (hangover, release tail) before reporting
// Seeded noise floor of the tap (the bed's band-limited level, see test/shout_pad.mjs), so the first frame is not the shout.
const FLOOR_SEED_DB = BED_DB - 8;
export const PAD_SEND_MS = 40;    // remote: pad updates to the engine (25 per second)
export const PAD_MAX_HOLD_MS = 60000; // engine + remote: a single hold never lasts longer (a lost pointerup must not leave the voice on)
export const PAD_LOST_MS = 500;   // engine: no update for this long = the remote is gone, stop the voice
const PAD_STATE_KEEP_MS = 2000;   // engine: keep reporting the detector reading this long after a remote shout
const METER_HOLD_FRAMES = 6;      // readout = the loudest of the last ~100 ms of frames (a steady number)

export function initShoutPad({ $, ensureCtx, feats, cfg, log, isBrain, brainClient, prefs, savePrefs, remote = () => null, prepare = () => {}, spl = null, onCfg = () => {}, voiceLevel = () => 1 }) {
  const pad = $('padArea'), mark = $('padMark');
  const state = { tone: prefs.padTone && TONES[prefs.padTone] ? prefs.padTone : 'AH', speaker: prefs.padSpeaker ?? 0.6, offsetDb: prefs.padOffsetDb ?? 0 };
  const records = [];
  let engine = null, enginePromise = null, idleTimer = null;
  let held = null; // {pointerId | remoteId (engine: a remote's shout) | streamId (remote page: streamed to the engine), t0, p, run, brainTimer, clip, player, tone, sendTimer (remote page)}
  // What the detector hears through the pad tap (this page's frames): recent db_above_floor, shout state, detections.
  const meter = { recent: [], above: NaN, shouty: false, why: '', detections: 0, at: -1e9 };
  let engineWarn = null, lastPadCmdAt = 0, padStateUntil = 0, lastRemote = null; // engine side (engineCmd)
  const R = () => { const r = remote(); return r?.active ? r : null; };
  let rec = null;   // recorded voices picker (below)
  let demo = null;  // the last / running loudness demo: { running, kind, target, text, result, at } (see runDemo)

  const dbStr = (db) => `${db.toFixed(1)} dB`;
  const lin = (db) => Math.pow(10, db / 20);

  // ---- loudness calibration (js/spl_cal.js): the SPEAKER gain follows the calibration so the ear gets floor + N dBA; the detector path is untouched
  /** dB above the background the detector is aimed at for hold `h` (exact for the button and the demos, estimated for the pad). */
  const earN = (h) => padMeasuredDb(h.last.db) + state.offsetDb + (h.extra || 0);
  /** Set the speaker gain for hold `h` (calibrated: the plan; else the Speaker volume slider) and note what the ear gets in h.ear. */
  function earApply(h) {
    if (!engine || isBrain) return;
    // The voice a held SHOUT button / the pad plays through the PC speakers follows the Shout sounds channel (off by default, Yarden 6.12:
    // "the annoying shout sound is back"); a loudness demo plays anyway. The detector path (det -> tap) is not affected.
    engine.out.gain.value = h.demo ? 1 : voiceLevel();
    const cal = spl?.cal;
    if (!cal || (h.clip && !h.src)) { engine.spk.gain.value = state.speaker; h.ear = { calibrated: false }; return; }
    const n = earN(h);
    const src = h.clip ? { srcADb: h.src.aDb, srcPeakDb: h.src.peakDb, inGainDb: clipGain(h.last.db, h.src.peak).gainDb } : synthSource(h.last.db, h.tone, h.last.f0);
    const pl = earPlan({ cal, floorDba: cfg.cal_room_floor_dba, n, ...src });
    engine.spk.gain.value = lin(pl.spkDb);
    h.ear = { calibrated: true, dba: +pl.dba.toFixed(1), capped: pl.capped, n: +n.toFixed(1) };
  }
  /** What the ear gets for a shout at `n` dB above the background: the running shout's plan, else a prediction ({calibrated, dba, capped}). */
  function earInfo(n) {
    const r = R();
    if (r) { const e = r.state.pad?.ear; if (e && r.state.pad?.on && e.calibrated) return e; return splPredict(spl?.effectiveCal, cfg.cal_room_floor_dba, n); }
    if (held?.ear && held.ear.calibrated) return held.ear;
    return splPredict(spl?.cal, cfg.cal_room_floor_dba, n);
  }

  async function ensureEngine() {
    if (engine) return engine;
    enginePromise ||= (async () => {
      const ctx = ensureCtx();
      await ctx.audioWorklet.addModule(new URL('./shout-voice-worklet.js', import.meta.url));
      const node = new AudioWorkletNode(ctx, 'sw-shout-voice', { numberOfInputs: 0, numberOfOutputs: 2, outputChannelCount: [1, 1] });
      const spk = ctx.createGain(); spk.gain.value = state.speaker;      // speaker volume
      const det = ctx.createGain(); det.gain.value = lin(state.offsetDb); // detector level offset
      const tap = ctx.createGain();                                      // what the front-end hears
      const out = ctx.createGain(); out.gain.value = isBrain ? 1 : voiceLevel(); // the Shout sounds channel (earApply); spk stays the volume/calibration gain
      node.connect(spk, 0); spk.connect(out); out.connect(ctx.swOut || ctx.destination); // swOut: the Stop installation gate (sfx.js)
      node.connect(det, 0); det.connect(tap);
      node.connect(tap, 1);                                              // quiet-room bed, detector path only
      engine = { ctx, node, spk, out, det, tap, tapOn: false };
      return engine;
    })();
    return enginePromise;
  }

  async function openTap() {
    const e = await ensureEngine();
    if (!e.tapOn && !isBrain) {
      e.tapOn = true;
      try { await feats.startNode(e.ctx, e.tap, { floorDb: FLOOR_SEED_DB }); } catch (err) { e.tapOn = false; throw err; }
    }
    clearTimeout(idleTimer);
    return e;
  }
  function scheduleClose() {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => { if (engine?.tapOn && !held) { feats.stopNode(); engine.tapOn = false; } }, IDLE_STOP_MS);
  }

  const send = (msg) => engine?.node.port.postMessage(msg);
  function paramsFrom(e) {
    const r = pad.getBoundingClientRect();
    return padToParams(e.clientX - r.left, e.clientY - r.top, r.width, r.height);
  }
  function render(p, on) {
    mark.style.left = `${xFromF0(p.f0) * 100}%`; mark.style.top = `${(1 - yFromDb(p.db)) * 100}%`;
    mark.classList.toggle('on', on);
    $('padF0').textContent = rec?.recording ? (held?.clip?.id ?? '-') : `${Math.round(p.f0)} Hz`; $('padOut').textContent = `${p.db.toFixed(1)} dBFS`;
  }
  /** The detector readout: this page's tap, or on a remote the engine's report (engine_state.pad). */
  function renderMeter() {
    const r = R();
    let above = NaN, shouty = false, why = '';
    if (r) { const pd = r.state.pad; if (pd) { above = pd.above; shouty = !!pd.shouty; why = pd.why || ''; } }
    else if (engine?.tapOn && performance.now() - meter.at < 400) { above = meter.above; shouty = meter.shouty; why = meter.why; }
    $('padDb').textContent = Number.isFinite(above) ? dbStr(above) : '-';
    const tag = $('padShout');
    tag.textContent = Number.isFinite(above) ? (shouty ? 'counts as a shout' : why || 'not a shout') : r ? 'engine: idle' : '-';
    tag.classList.toggle('on', shouty);
    const ear = r ? (r.state.pad?.on ? r.state.pad.ear : null) : held?.ear, el = $('padEar');
    if (el) el.textContent = ear?.calibrated ? `${ear.dba.toFixed(0)} dBA` : ear ? 'uncalibrated' : '-';
  }
  function renderHelp() {
    const m = cfg.shout_margin_db, lo = cfg['audio.shout_meter_shout_lo_db'] ?? 13, hi = cfg['audio.shout_meter_shout_hi_db'] ?? 50;
    const text = `"Detector hears" is how many dB the sound is above the room's background noise, as the shout detector ${R() ? 'on the PC engine ' : ''}measures it. `
      + `It counts as a shout from ${m} dB above the background (shout margin) when it also sounds like a voice. The SHOUT light meter starts at ${lo} dB and is full at ${hi} dB. `
      + `"Pad out" is the pad's own output level (dBFS), before the speakers and the room.`;
    if ($('padHelp').textContent !== text) $('padHelp').textContent = text;
  }

  pad.addEventListener('pointerenter', () => { if (!R()) ensureEngine().catch(() => {}); }); // load the worklet before the press
  pad.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    if (held) return;
    pad.setPointerCapture?.(e.pointerId);
    const p = paramsFrom(e);
    const clip = rec.recording ? rec.nextClip() : null;
    if (rec.recording && !clip) { log(`Shout pad: no recorded clip to play (${$('padBankNote').textContent || 'voice bank still loading'})`, 'ignored'); return; }
    if (R()) { remoteDown(e.pointerId, p, clip); return; }
    begin({ pointerId: e.pointerId, p, clip, tone: state.tone });
  });
  pad.addEventListener('pointermove', (e) => {
    if (!held || e.pointerId !== held.pointerId) return;
    const p = paramsFrom(e); render(p, true);
    if (held.sendTimer) held.last = p; else move(held, p);
  });
  const release = (e) => { if (held && e.pointerId === held.pointerId) end(held); };
  pad.addEventListener('pointerup', release);
  pad.addEventListener('pointercancel', release);
  pad.addEventListener('lostpointercapture', release);

  const report = (h, msg) => { log(`Shout pad: ${msg}`, 'ignored'); if (h.remoteId) engineWarn?.('error', `pad: ${msg}`); };

  /** Start a shout in this page's audio (a local press, or a remote's on the engine). */
  async function begin({ pointerId = null, remoteId = null, p, clip, tone, demo: isDemo = false, extraDb }) {
    held = { pointerId, remoteId, t0: performance.now(), p, run: new PadRun(), brainTimer: null, last: p, clip, player: null, tone, demo: isDemo, extra: extraDb };
    const h = held; if (!isBrain) current = h.run;
    if (!remoteId && !isDemo) h.maxTimer = setTimeout(() => { if (held === h) { log('Shout pad: hold limit reached, released', 'ignored'); end(h); } }, PAD_MAX_HOLD_MS);
    meter.detections = 0;
    render(p, true);
    try { await openTap(); } catch (err) { report(h, err.message || err); if (held === h) held = null; return; }
    if (held !== h) { send({ gate: false }); return; } // released while loading
    if (extraDb !== undefined) applyExtra(extraDb);
    if (clip && !isBrain && spl?.cal) { try { h.src = await rec.info(engine.ctx, clip); } catch { /* play() reports it */ } if (held !== h) return; }
    earApply(h);
    if (clip) { // brain mode: speakers only, the brain hears the room with its own mic
      try { h.player = await rec.play(engine.ctx, clip, isBrain ? [engine.spk] : [engine.spk, engine.det], h.last.db); }
      catch (err) { report(h, err.message || err); if (held === h) held = null; current = null; return; }
      if (held !== h) { h.player.stop(); return; }
      h.t0 = performance.now();
      return;
    }
    h.t0 = performance.now();
    send({ gate: true, f0: h.last.f0, db: h.last.db, tone: h.tone });
    if (isBrain) {
      const fire = () => { const b = brainIntensity(h.last.db, h.last.f0, { marginDb: brainClient()?.tunables?.shout_margin_db ?? 15 }); if (b.intensity > 0) brainClient().shout(b.intensity); };
      fire(); h.brainTimer = setInterval(fire, 350);
    }
  }
  /** Extra dB on the detector path only (a loud target the speakers cannot give without clipping). */
  function applyExtra(extraDb) { if (engine) engine.det.gain.value = lin(state.offsetDb + (extraDb || 0)); }
  function move(h, p, extraDb) {
    h.last = p; if (extraDb !== undefined && extraDb !== h.extra) { h.extra = extraDb; applyExtra(extraDb); }
    if (h.clip) h.player?.setDb(p.db); else send({ f0: p.f0, db: p.db });
    earApply(h);
  }
  function end(h) {
    if (held !== h) return;
    held = null;
    clearInterval(h.brainTimer); clearInterval(h.sendTimer); clearTimeout(h.maxTimer);
    const heldS = (performance.now() - h.t0) / 1000;
    render(h.last, false);
    $('padHeld').textContent = `${heldS.toFixed(2)} s`;
    if (h.pending) return; // a remote's clip still loading: nothing plays yet
    if (h.sendTimer) { const r = remote(); if (r?.active) r.cmd({ cmd: 'pad', id: h.streamId, on: false }); finishRemote(h, heldS); return; }
    send({ gate: false }); h.player?.stop();
    if (!h.demo && h.extra !== undefined) applyExtra(0);
    if (h.remoteId) padStateUntil = performance.now() + PAD_STATE_KEEP_MS;
    finish(h, heldS);
  }

  // ---- remote page: stream the pad to the engine, play nothing here
  function remoteDown(pointerId, p, clip, extraDb) {
    const h = held = { pointerId, extra: extraDb, streamId: `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`, t0: performance.now(), p, last: p, clip, sendTimer: null };
    render(p, true);
    const tick = () => {
      const r = R();
      if (held !== h) return;
      noteEngine(h);
      const ok = r && r.cmd({ cmd: 'pad', id: h.streamId, on: true, f0: +h.last.f0.toFixed(1), db: +h.last.db.toFixed(1), tone: state.tone, clip: h.clip?.id ?? null, ...(h.extra ? { extra_db: +h.extra.toFixed(1) } : {}) });
      if (!ok) { log('Shout pad: the PC engine is not reachable, pad released', 'ignored'); clearInterval(h.sendTimer); h.sendTimer = null; held = null; render(h.last, false); }
    };
    h.sendTimer = setInterval(tick, PAD_SEND_MS);
    h.maxTimer = setTimeout(() => { if (held === h) { log('Shout pad: hold limit reached, released', 'ignored'); end(h); } }, PAD_MAX_HOLD_MS);
    tick();
  }

  /** A remote's hold: keep the engine detector's report for it (engine_state.pad with this hold's id). */
  function noteEngine(h) {
    const pd = R()?.state.pad;
    if (!pd || pd.id !== h.streamId) return;
    const e = h.eng ||= { peak: NaN, detections: 0, why: '' };
    if (Number.isFinite(pd.above)) e.peak = Number.isFinite(e.peak) ? Math.max(e.peak, pd.above) : pd.above;
    e.detections = Math.max(e.detections, pd.detections || 0); if (pd.why) e.why = pd.why;
  }
  /** A remote's hold ended: once the engine's detector settled, a table row from its report (the engine hears, not this page). */
  function finishRemote(h, heldS) {
    if (h.demo) return;
    const poll = setInterval(() => noteEngine(h), 100);
    setTimeout(() => {
      clearInterval(poll); noteEngine(h);
      const e = h.eng, clip = h.clip ? { id: h.clip.id, class: h.clip.class } : null;
      if (!e) { log(`Shout pad: no report from the PC engine for this shout (held ${heldS.toFixed(2)} s); not added to the table`, 'ignored'); return; }
      push(engineRecord({ f0: h.last.f0, tone: state.tone, db: h.last.db, held: heldS, offsetDb: state.offsetDb, clip, peak: e.peak, detections: e.detections, why: e.why }));
    }, SETTLE_MS + 300);
  }

  // ---- the Arena SHOUT button (js/shout_drag.js): hold + vertical drag = a recorded shout at a chosen dB above the background
  /** The detector's reading of the pad tap (dB above the floor; on a remote the engine's report), or NaN. */
  function measuredDb() {
    const r = R();
    if (r) { const v = r.state.pad?.above; return Number.isFinite(v) ? v : NaN; }
    return engine?.tapOn && performance.now() - meter.at < 400 ? meter.above : NaN;
  }
  let btnClipIdx = 0;
  /**
   * Start a shout at `target` dB above the background: the sustained synth voice (one steady shout, no restarts) plays through the
   * speakers and the detector tap for as long as it is held; a recorded clip loops instead (crossfaded) only when the pad's "Recorded voices" picked one. On a remote
   * the PC engine plays it ({cmd: 'pad'} stream). Returns {setTarget(db), end()} or null when the pad is busy / brain mode.
   * It ends itself after PAD_MAX_HOLD_MS, when the page is hidden, or on pagehide.
   */
  function holdStart(target) {
    if (held || isBrain) return null;
    const hd = { target, ended: false, h: null };
    const params = (t) => { const { db, extraDb } = padDbFor(t, state.offsetDb); return { p: { f0: 300, db }, extraDb }; };
    const api = {
      get active() { return !hd.ended; },
      setTarget(t) {
        hd.target = t;
        if (!hd.h || held !== hd.h) return;
        const { p, extraDb } = params(t);
        if (hd.h.sendTimer) { hd.h.last = p; hd.h.extra = extraDb; render(p, true); } else { move(hd.h, p, extraDb); render(p, true); }
      },
      end() { hd.ended = true; if (hd.h && held === hd.h) end(hd.h); },
    };
    (async () => {
      let clip = null;
      // the button's own sound is the sustained synth voice (one steady shout for the whole hold, 5.12); a recorded
      // voice only when the pad's "Recorded voices" tab picked one on purpose
      try { clip = rec.recording ? rec.nextClip() : null; } catch { clip = null; }
      if (hd.ended || held) { return; }
      const { p, extraDb } = params(hd.target);
      if (R()) { remoteDown(`btn-${Date.now()}`, p, clip, extraDb); hd.h = held; }
      else { await begin({ pointerId: `btn-${Date.now()}`, p, clip, tone: state.tone, extraDb }); hd.h = held; }
      if (hd.ended && hd.h && held === hd.h) end(hd.h);
    })().catch((err) => { hd.ended = true; log(`Shout button: ${err.message || err}`, 'ignored'); });
    return api;
  }
  // a lost pointerup (finger off the screen, tab hidden) must not leave the shout on
  const dropHeldButton = () => { if (held && typeof held.pointerId === 'string' && held.pointerId.startsWith('btn-')) end(held); };
  document.addEventListener('visibilitychange', () => { if (document.hidden) dropHeldButton(); });
  window.addEventListener('pagehide', dropHeldButton);
  window.addEventListener('blur', dropHeldButton);

  // ---- engine page: a remote's pad ({cmd: 'pad'}), see the header
  const num = (v, what) => { const x = Number(v); if (!Number.isFinite(x)) throw new Error(`pad: bad ${what} ${v}`); return x; };
  const clampN = (x, a, b) => Math.min(Math.max(x, a), b);
  async function remoteClip(id) {
    const bank = await rec.ensureBank();
    const c = bank.clips.find((x) => x.id === id);
    if (!c || !c.present) throw new Error(`no recorded clip ${id} on the engine (${bank.error || bank.hint || 'not in the bank'})`);
    return c;
  }
  /** Run one pad command from a remote. Throws on bad input (engine.js logs it). */
  function engineCmd(m) {
    const id = String(m.id ?? '').slice(0, 40);
    if (!id) throw new Error('pad: no id');
    if (m.on === false) { if (held?.remoteId === id) end(held); return; }
    const p = { f0: clampN(num(m.f0 ?? 300, 'f0'), PAD_F0_MIN, PAD_F0_MAX), db: clampN(num(m.db, 'db'), PAD_DB_MIN, PAD_DB_MAX) };
    const tone = TONES[m.tone] ? m.tone : 'AH';
    const extra = m.extra_db == null ? undefined : clampN(num(m.extra_db, 'extra_db'), 0, 40);
    const clipId = m.clip == null ? null : String(m.clip);
    lastPadCmdAt = performance.now();
    if (held?.remoteId === id) {
      if (!held.clip && tone !== held.tone) { held.tone = tone; send({ tone }); }
      move(held, p, extra); render(p, true);
      return;
    }
    if (held && !held.remoteId) throw new Error('pad: the engine page\'s own pad is held');
    if (held) end(held); // another remote took over
    lastRemote = { id, clip: clipId };
    if (!clipId) { begin({ remoteId: id, p, clip: null, tone, extraDb: extra }); return; }
    const h0 = { remoteId: id, p, clip: { id: clipId }, tone };
    held = { ...h0, last: p, t0: performance.now(), pending: true, extra }; // claim now; updates move held.last while the bank loads
    const claim = held;
    remoteClip(clipId).then((clip) => {
      if (held !== claim) return; // released or replaced while loading
      held = null;
      begin({ remoteId: id, p: claim.last, clip, tone, extraDb: claim.extra });
    }).catch((err) => { if (held === claim) held = null; engineWarn?.('error', `pad: ${err.message || err}`); padStateUntil = performance.now() + PAD_STATE_KEEP_MS; });
  }
  // the engine stops a remote's voice when its updates stop (closed page, lost connection)
  setInterval(() => {
    if (!held?.remoteId || held.demo) return;
    if (performance.now() - held.t0 > PAD_MAX_HOLD_MS) { engineWarn?.('warn', `pad: a remote hold lasted over ${PAD_MAX_HOLD_MS / 1000} s, voice stopped`); end(held); padStateUntil = performance.now() + PAD_STATE_KEEP_MS; return; }
    const gap = performance.now() - lastPadCmdAt;
    if (gap > PAD_LOST_MS) { engineWarn?.('warn', `pad: no update from the remote for ${Math.round(gap)} ms (connection lost?), voice stopped`); end(held); padStateUntil = performance.now() + PAD_STATE_KEEP_MS; }
  }, 100);
  /** engine_state.pad: the detector's reading while a remote's pad shout is on and briefly after, else null. */
  function padState() {
    const on = !!held?.remoteId;
    if (!on && performance.now() > padStateUntil) return demo ? { on: false, id: null, clip: null, above: null, shouty: false, why: '', detections: 0, out_db: null, f0: null, demo } : null;
    const live = engine?.tapOn && performance.now() - meter.at < 400;
    const last = on ? held.last : null;
    return {
      on, id: on ? held.remoteId : lastRemote?.id ?? null, clip: on ? (held.clip?.id ?? null) : lastRemote?.clip ?? null,
      above: live && Number.isFinite(meter.above) ? +meter.above.toFixed(1) : null, shouty: live && meter.shouty, why: live ? meter.why : '',
      detections: meter.detections, margin: meter.margin ?? null, out_db: last ? +last.db.toFixed(1) : null, ear: on ? held.ear ?? null : null, f0: last && !held.clip ? Math.round(last.f0) : null, demo,
    };
  }

  // ---- loudness demo (js/shout_demo.js): a sustained synth shout at a level aimed at a measured dB above the floor
  /** Play demo `kind` on this page (the PC engine when a remote asked): ~3 s, the detector hears it, the SHOUT bar reacts. */
  async function runDemo(kind) {
    if (held) throw new Error('the pad is busy');
    if (demo?.running) throw new Error('a demo is already playing');
    const target = demoTargetDb(kind, cfg, feats.playbackActive ? cfg.shout_playback_margin_db : 0);
    const { db, extraDb } = padDbFor(target, state.offsetDb);
    const cur = demo = { running: true, kind, target, text: '', result: null, at: Date.now() };
    log(`Shout demo "${kind}": aiming at ${target.toFixed(1)} dB above the floor (pad ${db.toFixed(1)} dBFS${extraDb ? `, detector +${extraDb.toFixed(1)} dB` : ''})`, 'state');
    try {
      prepare();
      const e = await ensureEngine();
      e.det.gain.value = lin(state.offsetDb + extraDb);
      cur.extraDb = extraDb;
      lastPadCmdAt = performance.now();
      await begin({ remoteId: `demo-${Date.now().toString(36)}`, p: { f0: 300, db }, tone: 'AH', demo: true, extraDb });
      if (!held) throw new Error('the voice did not start (audio blocked?)');
      cur.t0 = performance.now();
      setTimeout(() => { if (held?.demo && demo === cur) end(held); }, DEMO_HOLD_S * 1000);
    } catch (err) {
      engine && (engine.det.gain.value = lin(state.offsetDb));
      cur.running = false; cur.result = { kind, target, error: err.message || String(err) }; cur.text = resultText(cur.result);
      log(`Shout demo failed: ${cur.text}`, 'ignored'); engineWarn?.('error', `pad demo: ${cur.text}`);
      throw err;
    }
  }
  function finishDemo(h, heldS) {
    const cur = demo;
    setTimeout(() => {
      if (current === h.run) current = null;
      if (engine) engine.det.gain.value = lin(state.offsetDb);
      if (!cur || demo !== cur) return;
      const result = { kind: cur.kind, target: cur.target, brain: isBrain };
      result.stats = fillStats(cfg, isBrain ? [] : h.run.detections, heldS);
      if (!result.stats.counted) result.why = h.run.frames ? `${explainMissShort(h.run)}; detector margin ${meter.margin ?? '?'} dB, ${h.run.shouty}/${h.run.frames} frames shout-like` : 'no audio frames reached the detector';
      cur.result = result; cur.text = resultText(result); cur.running = false; cur.at = Date.now();
      padStateUntil = performance.now() + PAD_STATE_KEEP_MS;
      log(`Shout demo "${cur.kind}": ${cur.text}`, result.stats.counted ? 'shout' : 'ignored');
      scheduleClose();
    }, SETTLE_MS);
    padStateUntil = performance.now() + PAD_STATE_KEEP_MS + SETTLE_MS;
  }
  const explainMissShort = (run) => (run.loud ? 'loud enough, but it did not sound like a shout' : `peak ${run.peakAbove.toFixed(1)} dB above the floor`);
  /** The button handler: on a remote the PC engine plays it. */
  function demoStart(kind) {
    const r = R();
    if (r) { if (!r.cmd({ cmd: 'padDemo', kind })) throw new Error('the PC engine is not reachable'); return; }
    runDemo(kind).catch(() => {});
  }
  /** The readout source: this page's demo, or the engine's report on a remote. */
  const demoReading = () => (R() ? R().state.pad?.demo ?? null : demo);
  const demoRow = (idPrefix) => createDemoRow({ run: demoStart, reading: demoReading, cfg, idPrefix });
  const mount = $('padDemo'); if (mount) mount.append(demoRow('pad'));

  // live held-time readout
  setInterval(() => { if (held) $('padHeld').textContent = `${((performance.now() - held.t0) / 1000).toFixed(2)} s`; renderMeter(); if (++helpTick % 20 === 0) renderHelp(); }, 50);
  let helpTick = 0;

  /** Collects the detector's frames for the current pad shout; called from main's frame callback. */
  let current = null;
  function onFrame(f, detector, detection) {
    current?.add(f, detector, detection);
    if (!feats.nodeActive) return; // synthetic or mic frames: not the pad's
    meter.recent.push(f.db_above_floor); if (meter.recent.length > METER_HOLD_FRAMES) meter.recent.shift();
    meter.above = Math.max(...meter.recent); meter.at = performance.now();
    const l = detector.last;
    meter.shouty = !!l?.shouty; meter.margin = l?.margin ?? null; meter.loud = !!l?.loud; meter.gate = !!l?.gate;
    meter.why = !l || l.shouty ? '' : !l.loud ? 'below the shout margin' : !l.gate ? 'no voice (VAD)' : 'not shout-like';
    if (detection) meter.detections++;
  }

  function finish(h, heldS) {
    const last = h.last;
    if (h.demo) { finishDemo(h, heldS); return; }
    if (h.clip) {
      const clip = { id: h.clip.id, class: h.clip.class };
      if (isBrain) { push(makeRecord({ db: last.db, held: heldS, offsetDb: state.offsetDb, brain: {}, clip })); return; }
      setTimeout(() => {
        if (current === h.run) current = null;
        push(makeRecord({ db: last.db, held: heldS, offsetDb: state.offsetDb, run: h.run, cfg, clip }));
        scheduleClose();
      }, SETTLE_MS);
      return;
    }
    if (isBrain) {
      const b = brainIntensity(last.db, last.f0, { marginDb: brainClient()?.tunables?.shout_margin_db ?? 15 });
      push(makeRecord({ f0: last.f0, tone: h.tone, db: last.db, held: heldS, offsetDb: state.offsetDb, brain: b }));
      return;
    }
    setTimeout(() => { // frames keep counting through the release tail
      if (current === h.run) current = null;
      push(makeRecord({ f0: last.f0, tone: h.tone, db: last.db, held: heldS, offsetDb: state.offsetDb, run: h.run, cfg }));
      scheduleClose();
    }, SETTLE_MS);
  }
  function push(r) {
    records.unshift(r); records.length = Math.min(records.length, 10);
    log(recordLine(r), r.detected || r.approx_intensity ? 'shout' : 'ignored');
    renderTable();
  }
  function renderTable() {
    const body = $('padRows'); body.textContent = '';
    for (const r of records) {
      const tr = body.insertRow();
      const cells = r.mode === 'brain'
        ? [r.f0_hz ?? '-', r.tone, r.level_dbfs, r.held_s, r.approx_intensity ? `~${r.approx_intensity} (sent)` : 'not sent', '-', '-']
        : [r.f0_hz ?? '-', r.tone, r.level_dbfs, r.held_s, r.detected ? r.intensity : 'no', r.detected ? r.duration_sec : '-', r.detected ? r.level_db : r.reason];
      cells.forEach((c, i) => { const td = tr.insertCell(); td.textContent = c; if (i === 6) td.className = 'wide'; });
      tr.className = r.detected || r.approx_intensity ? 'hit' : 'miss';
    }
    $('padTable').hidden = !records.length;
  }
  $('padCopy').onclick = async () => {
    const json = JSON.stringify(records, null, 2);
    try { await navigator.clipboard.writeText(json); log(`Pad calibration copied (${records.length} shouts, JSON)`, 'ignored'); }
    catch { window.prompt('Copy the calibration JSON', json); }
  };
  $('padClear').onclick = () => { records.length = 0; renderTable(); };

  // controls
  const toneRow = $('padTones');
  for (const id of TONE_IDS) {
    const b = document.createElement('button'); b.type = 'button'; b.className = 'btn small'; b.textContent = TONES[id].label; b.dataset.tone = id;
    b.onclick = () => { state.tone = id; prefs.padTone = id; savePrefs(); markTone(); if (held && !held.sendTimer && !held.remoteId) { held.tone = id; send({ tone: id }); } };
    toneRow.append(b);
  }
  const markTone = () => toneRow.querySelectorAll('button').forEach((b) => b.classList.toggle('on', b.dataset.tone === state.tone));
  markTone();
  const spk = $('padSpeaker'), off = $('padOffset');
  spk.value = state.speaker; off.value = state.offsetDb;
  const showVals = () => { $('padSpeakerVal').textContent = `${Math.round(state.speaker * 100)} %`; $('padOffsetVal').textContent = `${state.offsetDb > 0 ? '+' : ''}${state.offsetDb} dB`; };
  showVals();
  /** Speaker volume / detector level offset: this page's (or, from main.js, the PC engine's on a remote) values. */
  function setCfg({ speaker, offsetDb }) {
    if (Number.isFinite(speaker)) { state.speaker = Math.max(0, Math.min(1, speaker)); prefs.padSpeaker = state.speaker; spk.value = state.speaker; if (engine && !(held?.ear?.calibrated)) engine.spk.gain.value = state.speaker; }
    if (Number.isFinite(offsetDb)) { state.offsetDb = Math.max(-30, Math.min(30, offsetDb)); prefs.padOffsetDb = state.offsetDb; off.value = state.offsetDb; if (engine) engine.det.gain.value = lin(state.offsetDb); }
    savePrefs(); showVals();
  }
  // on a remote these are the engine's settings (main.js sends them as a 'prefs' command)
  spk.oninput = () => { setCfg({ speaker: +spk.value }); onCfg('padSpeaker', state.speaker); };
  off.oninput = () => { setCfg({ offsetDb: +off.value }); onCfg('padOffsetDb', state.offsetDb); };
  rec = initRecordedVoices({ anchor: toneRow, prefs, savePrefs, onChange: (s) => {
    toneRow.style.display = s === 'synth' ? '' : 'none';
    const n = document.querySelector('.padHead .padNote'); if (n) n.textContent = s === 'synth' ? 'hold to shout: left-right = pitch, down-up = loudness' : 'hold to play the recording: down-up = level (left-right unused)';
    render(padToParams(0.4, 0.4, 1, 1), false); } });
  render(padToParams(0.4, 0.4, 1, 1), false);
  renderHelp();

  return { onFrame, records, state, setCfg, recorded: rec, holdStart, measuredDb, earInfo, get engine() { return engine; }, renderHelp,
    /** Engine page: run remotes' pad commands; `warn(level, msg)` goes to the engine log. */
    attachEngine(warn) { engineWarn = warn; return { cmd: engineCmd, state: padState, demo: (kind) => { runDemo(String(kind)).catch(() => {}); } }; },
    runDemo, demoStart, demoReading, demoRow };
}
