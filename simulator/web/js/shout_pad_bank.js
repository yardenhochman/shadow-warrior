// Shout pad "Recorded voices": pick a real recording (shout / speech / crowd / cheer, js/voice_bank.js) instead of
// the synth. While the pad is held the clip loops through the speakers and the same detector path as the synth;
// the pad's Y axis is the playback level (dBFS RMS, clips are normalised to -20 dBFS), X is unused for clips
// (pitch-shifting a recording also shifts its formants and speed, so it would no longer be a real voice).
import { aWeightedRmsDb } from './spl_cal.js';
import { CLASSES, CLASS_LABELS, loadBank, clipPath, clipGain, attribution, crossfadeLoop } from './voice_bank.js';

const CYCLE = '*';
const lin = (db) => Math.pow(10, db / 20);

export function initRecordedVoices({ anchor, prefs, savePrefs, onChange = () => {}, fetchFn = (...a) => fetch(...a) }) {
  const state = { source: CLASSES.includes(prefs.padSource) ? prefs.padSource : 'synth', pick: prefs.padClip || {} };
  let bank = null, bankPromise = null, cycleIdx = 0;
  const buffers = new Map();

  const wrap = document.createElement('div');
  wrap.className = 'padBank';
  const row = document.createElement('div'); row.className = 'padTones'; row.setAttribute('role', 'group'); row.setAttribute('aria-label', 'Sound source');
  const label = document.createElement('label'); label.className = 'padSlider'; label.textContent = 'Recorded voice';
  const sel = document.createElement('select'); sel.id = 'padClip'; label.append(sel);
  const note = document.createElement('span'); note.className = 'padNote'; note.id = 'padBankNote';
  wrap.append(row, label, note);
  anchor.before(wrap);

  for (const s of ['synth', ...CLASSES]) {
    const b = document.createElement('button'); b.type = 'button'; b.className = 'btn small'; b.dataset.source = s;
    b.textContent = s === 'synth' ? 'Synth' : CLASS_LABELS[s];
    b.onclick = () => select(s);
    row.append(b);
  }

  function ensureBank() {
    bankPromise ||= loadBank(fetchFn).then((b) => { bank = b; return b; });
    return bankPromise;
  }

  async function select(s) {
    state.source = s; prefs.padSource = s; savePrefs();
    row.querySelectorAll('button').forEach((b) => b.classList.toggle('on', b.dataset.source === s));
    label.style.display = s === 'synth' ? 'none' : '';
    onChange(s);
    if (s === 'synth') { note.textContent = ''; return; }
    note.textContent = 'loading the voice bank...';
    const b = await ensureBank();
    if (state.source !== s) return;
    fill(s, b);
  }

  function fill(s, b) {
    sel.textContent = '';
    const list = b.clips.filter((c) => c.class === s);
    const present = list.filter((c) => c.present);
    if (present.length > 1) sel.add(new Option(`cycle through all ${present.length}`, CYCLE));
    for (const c of list) {
      const o = new Option(`${c.id.replace(/^[a-z]+_/, '')} (${c.voice}, ${c.dur ?? '?'} s)${c.present ? '' : ' - missing'}`, c.id);
      o.disabled = !c.present; o.title = attribution(c); sel.add(o);
    }
    const want = state.pick[s];
    sel.value = [...sel.options].some((o) => o.value === want && !o.disabled) ? want : (present[0] ? (present.length > 1 ? CYCLE : present[0].id) : '');
    sel.disabled = !present.length;
    note.textContent = b.error
      ? `Recorded voices unavailable: ${b.error}. To get them: ${b.hint}.`
      : present.length
        ? `${present.length} ${CLASS_LABELS[s].toLowerCase()} clips${b.missing ? ` (${b.missing} missing in the bank: ${b.hint})` : ''}. Hold to loop; down-up = level, left-right unused.`
        : `No ${s} clips downloaded: ${b.hint}.`;
  }
  sel.onchange = () => { state.pick[state.source] = sel.value; prefs.padClip = state.pick; savePrefs(); };

  /** The clip to play for this press (advances the cycle), or null. */
  function nextClip() {
    if (state.source === 'synth' || !bank || sel.disabled || !sel.value) return null;
    if (sel.value !== CYCLE) return bank.clips.find((c) => c.id === sel.value) || null;
    const present = bank.clips.filter((c) => c.class === state.source && c.present);
    return present.length ? present[cycleIdx++ % present.length] : null;
  }

  async function decoded(ctx, clip) {
    if (!buffers.has(clip.id)) {
      buffers.set(clip.id, (async () => {
        const r = await fetchFn(clipPath(clip.id));
        if (!r.ok) throw new Error(`${clip.id}: HTTP ${r.status} (${bank?.hint || 'run sounds/voice-bank/fetch.sh'})`);
        const raw = await ctx.decodeAudioData(await r.arrayBuffer());
        // loop without a seam: the end is crossfaded into the start (a held shout must not restart audibly)
        const buffer = ctx.createBuffer(raw.numberOfChannels, Math.max(raw.length - Math.min(Math.round(0.15 * raw.sampleRate), Math.floor(raw.length / 3)), 1), raw.sampleRate);
        for (let c = 0; c < raw.numberOfChannels; c++) buffer.copyToChannel(crossfadeLoop(raw.getChannelData(c), raw.sampleRate, 0.15), c);
        let peak = 0; for (const x of buffer.getChannelData(0)) peak = Math.max(peak, Math.abs(x));
        return { buffer, peak, aDb: aWeightedRmsDb(buffer.getChannelData(0), buffer.sampleRate), peakDb: 20 * Math.log10(Math.max(peak, 1e-9)) }; // A-weighted loudness measured once (spl_cal.js)
      })().catch((e) => { buffers.delete(clip.id); throw e; }));
    }
    return buffers.get(clip.id);
  }

  /** A-weighted RMS and peak (dBFS) of the looped clip at gain 0, and its linear peak: what the loudness calibration needs. */
  async function info(ctx, clip) { const { aDb, peakDb, peak } = await decoded(ctx, clip); return { aDb, peakDb, peak }; }

  /** Start looping `clip` into every node of `dests` at pad level `db`; returns {setDb, stop, capped}. */
  async function play(ctx, clip, dests, db) {
    const { buffer, peak } = await decoded(ctx, clip);
    const src = ctx.createBufferSource(); src.buffer = buffer; src.loop = true;
    const g = ctx.createGain();
    const player = { clip, capped: false, setDb(d) { const k = clipGain(d, peak); player.capped = k.capped; g.gain.setTargetAtTime(lin(k.gainDb), ctx.currentTime, 0.015); },
      stop() { const t = ctx.currentTime; g.gain.cancelScheduledValues(t); g.gain.setTargetAtTime(0, t, 0.008); try { src.stop(t + 0.06); } catch { /* not started */ } } };
    const k0 = clipGain(db, peak); g.gain.value = lin(k0.gainDb); player.capped = k0.capped;
    src.connect(g); for (const d of dests) g.connect(d);
    src.start();
    return player;
  }

  select(state.source);
  /** A present clip of class `cls` (default: a steady, loud, long shout first: no pauses to split a long hold), or null: for callers that are not the pad picker. */
  async function pickClip(cls = 'shout', prefer = ['shout_now_screaming', 'shout_alligator_a']) {
    const b = await ensureBank();
    const list = b.clips.filter((c) => c.class === cls && c.present);
    return list.find((c) => prefer.includes(c.id)) || list[0] || null;
  }

  return { pickClip, info, state, get recording() { return state.source !== 'synth'; }, nextClip, play, ensureBank, get bank() { return bank; } };
}
