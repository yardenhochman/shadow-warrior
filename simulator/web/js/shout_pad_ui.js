// Shout pad UI: press and hold on the XY pad to shout through the speakers; the same signal goes
// through the real front-end into the shout detector (FeatureSource.startNode). Pure parts: shout_pad.js, shout_voice.js.
// "Recorded voices" (shout_pad_bank.js): the same path with a looped recording instead of the synth.
import { TONES, TONE_IDS, BED_DB } from './shout_voice.js';
import { padToParams, xFromF0, yFromDb, brainIntensity, PadRun, makeRecord, recordLine } from './shout_pad.js';
import { initRecordedVoices } from './shout_pad_bank.js';

const IDLE_STOP_MS = 4000;   // keep the detector tap open this long after the last shout (no worklet restart per press)
const SETTLE_MS = 900;       // after release: let the detector finish (hangover, release tail) before reporting
// Seeded noise floor of the tap (the bed's band-limited level, see test/shout_pad.mjs), so the first frame is not the shout.
const FLOOR_SEED_DB = BED_DB - 8;

export function initShoutPad({ $, ensureCtx, feats, cfg, log, isBrain, brainClient, prefs, savePrefs }) {
  const pad = $('padArea'), mark = $('padMark');
  const state = { tone: prefs.padTone && TONES[prefs.padTone] ? prefs.padTone : 'AH', speaker: prefs.padSpeaker ?? 0.6, offsetDb: prefs.padOffsetDb ?? 0 };
  const records = [];
  let engine = null, enginePromise = null, idleTimer = null;
  let held = null; // {pointerId, t0, p, run, brainTimer, clip, player}
  let rec = null;   // recorded voices picker (below)

  const dbStr = (db) => `${db.toFixed(1)} dB`;
  const lin = (db) => Math.pow(10, db / 20);

  async function ensureEngine() {
    if (engine) return engine;
    enginePromise ||= (async () => {
      const ctx = ensureCtx();
      await ctx.audioWorklet.addModule(new URL('./shout-voice-worklet.js', import.meta.url));
      const node = new AudioWorkletNode(ctx, 'sw-shout-voice', { numberOfInputs: 0, numberOfOutputs: 2, outputChannelCount: [1, 1] });
      const spk = ctx.createGain(); spk.gain.value = state.speaker;      // speaker volume
      const det = ctx.createGain(); det.gain.value = lin(state.offsetDb); // detector level offset
      const tap = ctx.createGain();                                      // what the front-end hears
      node.connect(spk, 0); spk.connect(ctx.destination);
      node.connect(det, 0); det.connect(tap);
      node.connect(tap, 1);                                              // quiet-room bed, detector path only
      engine = { ctx, node, spk, det, tap, tapOn: false };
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
    $('padF0').textContent = rec?.recording ? (held?.clip?.id ?? '-') : `${Math.round(p.f0)} Hz`; $('padDb').textContent = dbStr(p.db);
  }

  pad.addEventListener('pointerenter', () => { ensureEngine().catch(() => {}); }); // load the worklet before the press
  pad.addEventListener('pointerdown', async (e) => {
    e.preventDefault();
    if (held) return;
    pad.setPointerCapture?.(e.pointerId);
    const p = paramsFrom(e);
    const clip = rec.recording ? rec.nextClip() : null;
    if (rec.recording && !clip) { log(`Shout pad: no recorded clip to play (${$('padBankNote').textContent || 'voice bank still loading'})`, 'ignored'); return; }
    held = { pointerId: e.pointerId, t0: performance.now(), p, run: new PadRun(), brainTimer: null, last: p, clip, player: null };
    const h = held; if (!isBrain) current = h.run;
    render(p, true);
    try { await openTap(); } catch (err) { log(`Shout pad: ${err.message || err}`, 'ignored'); held = null; return; }
    if (held !== h) { send({ gate: false }); return; } // released while loading
    if (clip) { // brain mode: speakers only, the brain hears the room with its own mic
      try { h.player = await rec.play(engine.ctx, clip, isBrain ? [engine.spk] : [engine.spk, engine.det], h.last.db); }
      catch (err) { log(`Shout pad: ${err.message || err}`, 'ignored'); if (held === h) held = null; current = null; return; }
      if (held !== h) { h.player.stop(); return; }
      h.t0 = performance.now();
      return;
    }
    h.t0 = performance.now();
    send({ gate: true, f0: h.last.f0, db: h.last.db, tone: state.tone });
    if (isBrain) {
      const fire = () => { const b = brainIntensity(h.last.db, h.last.f0, { marginDb: brainClient()?.tunables?.shout_margin_db ?? 15 }); if (b.intensity > 0) brainClient().shout(b.intensity); };
      fire(); h.brainTimer = setInterval(fire, 350);
    }
  });
  pad.addEventListener('pointermove', (e) => {
    if (!held || e.pointerId !== held.pointerId) return;
    const p = paramsFrom(e); held.last = p; render(p, true);
    if (held.clip) held.player?.setDb(p.db); else send({ f0: p.f0, db: p.db });
  });
  const release = (e) => {
    if (!held || e.pointerId !== held.pointerId) return;
    const h = held; held = null;
    clearInterval(h.brainTimer);
    const heldS = (performance.now() - h.t0) / 1000;
    send({ gate: false }); h.player?.stop();
    render(h.last, false);
    $('padHeld').textContent = `${heldS.toFixed(2)} s`;
    finish(h, heldS);
  };
  pad.addEventListener('pointerup', release);
  pad.addEventListener('pointercancel', release);
  pad.addEventListener('lostpointercapture', release);

  // live held-time readout
  setInterval(() => { if (held) $('padHeld').textContent = `${((performance.now() - held.t0) / 1000).toFixed(2)} s`; }, 50);

  /** Collects the detector's frames for the current pad shout; called from main's frame callback. */
  let current = null;
  function onFrame(f, detector, detection) { current?.add(f, detector, detection); }

  function finish(h, heldS) {
    const last = h.last;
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
      push(makeRecord({ f0: last.f0, tone: state.tone, db: last.db, held: heldS, offsetDb: state.offsetDb, brain: b }));
      return;
    }
    setTimeout(() => { // frames keep counting through the release tail
      if (current === h.run) current = null;
      push(makeRecord({ f0: last.f0, tone: state.tone, db: last.db, held: heldS, offsetDb: state.offsetDb, run: h.run, cfg }));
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
    b.onclick = () => { state.tone = id; prefs.padTone = id; savePrefs(); markTone(); send({ tone: id }); };
    toneRow.append(b);
  }
  const markTone = () => toneRow.querySelectorAll('button').forEach((b) => b.classList.toggle('on', b.dataset.tone === state.tone));
  markTone();
  const spk = $('padSpeaker'), off = $('padOffset');
  spk.value = state.speaker; off.value = state.offsetDb;
  const showVals = () => { $('padSpeakerVal').textContent = `${Math.round(state.speaker * 100)} %`; $('padOffsetVal').textContent = `${state.offsetDb > 0 ? '+' : ''}${state.offsetDb} dB`; };
  showVals();
  spk.oninput = () => { state.speaker = +spk.value; prefs.padSpeaker = state.speaker; savePrefs(); showVals(); if (engine) engine.spk.gain.value = state.speaker; };
  off.oninput = () => { state.offsetDb = +off.value; prefs.padOffsetDb = state.offsetDb; savePrefs(); showVals(); if (engine) engine.det.gain.value = lin(state.offsetDb); };
  rec = initRecordedVoices({ anchor: toneRow, prefs, savePrefs, onChange: (s) => {
    toneRow.style.display = s === 'synth' ? '' : 'none';
    const n = document.querySelector('.padHead .padNote'); if (n) n.textContent = s === 'synth' ? 'hold to shout: left-right = pitch, down-up = loudness' : 'hold to play the recording: down-up = level (left-right unused)';
    render(padToParams(0.4, 0.4, 1, 1), false); } });
  render(padToParams(0.4, 0.4, 1, 1), false);

  return { onFrame, records, state, recorded: rec, get engine() { return engine; } };
}
