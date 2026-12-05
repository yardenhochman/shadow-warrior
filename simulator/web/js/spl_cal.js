// Loudness calibration: what the user hears when the sim plays a shout "N dB above the background" (Yarden 5.12).
// The dB the game gets is digital and always exact (audio feeds the detector directly); this module only decides how loud
// the SPEAKERS/HEADPHONES play it, so that it sounds like a real shout N dB above the background of the station.
//
// How: the user plays a steady pink-noise reference at a fixed digital level (REF_DBFS) and turns the computer volume
// until a phone sound-meter app reads the target (default 70 dBA) at the ear. We store: reference digital level <-> 70 dBA.
// Mapping: the station background is `cal_room_floor_dba` (default 45 dBA, an event hall near the mic). A shout N dB above
// it should be (floor + N) dBA at the listener, capped at MAX_DBA (safe for headphones). The clip gain follows from the
// calibration and the clip's own A-weighted loudness (measured once per clip, pure JS below).
// Pure functions here (node-tested in test/spl_cal.mjs); the controller class takes ctx/storage/remote as dependencies.
import { ShoutVoice } from './shout_voice.js';
import { crossfadeLoop } from './voice_bank.js';

export const REF_DBFS = -30;          // digital RMS (dBFS, flat) of the reference pink noise
export const DEFAULT_REF_DBA = 70;    // what the user sets the volume to
export const MAX_DBA = 95;            // never louder than this in the ear (headphone safety)
export const FLOOR_DEFAULT_DBA = 45;  // cal_room_floor_dba default
export const SYNTH_CREST_DB = 12;     // synth voice: peak above RMS (it has a tanh limiter)
export const SPL_KEY = 'sw-sim-splcal-v1';
const lin = (db) => Math.pow(10, db / 20);
const db = (x) => 20 * Math.log10(Math.max(x, 1e-12));
const clamp = (x, a, b) => Math.min(Math.max(x, a), b);

// ------------------------------------------------------------------ A-weighting (IEC 61672 analog poles, bilinear transform)
function biquad(b, a, fs) { // analog b2 s^2 + b1 s + b0 over a2 s^2 + a1 s + a0, s = c (1 - z^-1) / (1 + z^-1)
  const c = 2 * fs, [b2, b1, b0] = b, [a2, a1, a0] = a;
  const n0 = b2 * c * c + b1 * c + b0, n1 = 2 * b0 - 2 * b2 * c * c, n2 = b2 * c * c - b1 * c + b0;
  const d0 = a2 * c * c + a1 * c + a0, d1 = 2 * a0 - 2 * a2 * c * c, d2 = a2 * c * c - a1 * c + a0;
  return { b0: n0 / d0, b1: n1 / d0, b2: n2 / d0, a1: d1 / d0, a2: d2 / d0 };
}
const warp = (f, fs) => (fs / Math.PI) * Math.tan(Math.PI * f / fs); // analog frequency that lands on f after the bilinear transform
const A_POLES = [20.598997, 107.65265, 737.86223, 12194.217];
function magAt(sections, f, fs) {
  const w = 2 * Math.PI * f / fs; let re = 1, im = 0;
  for (const s of sections) {
    const nr = s.b0 + s.b1 * Math.cos(w) + s.b2 * Math.cos(2 * w), ni = -s.b1 * Math.sin(w) - s.b2 * Math.sin(2 * w);
    const dr = 1 + s.a1 * Math.cos(w) + s.a2 * Math.cos(2 * w), di = -s.a1 * Math.sin(w) - s.a2 * Math.sin(2 * w);
    const k = dr * dr + di * di, hr = (nr * dr + ni * di) / k, hi = (ni * dr - nr * di) / k;
    [re, im] = [re * hr - im * hi, re * hi + im * hr];
  }
  return Math.hypot(re, im);
}
const filterCache = new Map();
/** The A-weighting filter for `fs`: {sections, gain} (gain makes it 0 dB at 1 kHz), and `gainDb(f)` for checking it. */
export function aWeighting(fs) {
  if (filterCache.has(fs)) return filterCache.get(fs);
  const [w1, w2, w3, w4] = A_POLES.map((f) => 2 * Math.PI * warp(f, fs));
  const sections = [
    biquad([1, 0, 0], [1, 2 * w1, w1 * w1], fs),
    biquad([1, 0, 0], [1, w2 + w3, w2 * w3], fs),
    biquad([0, 0, w4 * w4], [1, 2 * w4, w4 * w4], fs),
  ];
  const f = { sections, gain: 1 / magAt(sections, 1000, fs), gainDb: (hz) => db(magAt(sections, hz, fs) / magAt(sections, 1000, fs)) };
  filterCache.set(fs, f); return f;
}
/** A-weighted RMS of `x` in dBFS (the first 0.1 s is skipped: filter start-up). */
export function aWeightedRmsDb(x, fs) {
  const { sections, gain } = aWeighting(fs);
  const st = sections.map(() => [0, 0, 0, 0]); // x1 x2 y1 y2
  const skip = Math.min(Math.round(0.1 * fs), Math.floor(x.length / 4));
  let sum = 0, n = 0;
  for (let i = 0; i < x.length; i++) {
    let v = x[i];
    for (let k = 0; k < 3; k++) {
      const s = sections[k], m = st[k];
      const y = s.b0 * v + s.b1 * m[0] + s.b2 * m[1] - s.a1 * m[2] - s.a2 * m[3];
      m[1] = m[0]; m[0] = v; m[3] = m[2]; m[2] = y; v = y;
    }
    if (i >= skip) { sum += v * v; n++; }
  }
  return db(Math.sqrt(sum / Math.max(n, 1)) * gain);
}
/** Flat RMS and peak of `x`, in dBFS. */
export function levels(x) {
  let s = 0, p = 0; for (let i = 0; i < x.length; i++) { s += x[i] * x[i]; p = Math.max(p, Math.abs(x[i])); }
  return { rmsDb: db(Math.sqrt(s / Math.max(x.length, 1))), peakDb: db(p) };
}

// ------------------------------------------------------------------ the reference: pink noise at exactly REF_DBFS RMS
/** `n` samples of pink noise (Kellet filter on a seeded generator), exactly `rmsDb` dBFS RMS, looped without a seam. */
export function pinkNoise(n, rmsDb = REF_DBFS, seed = 12345, fs = 48000) {
  let s = seed >>> 0 || 1; const rnd = () => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s / 2147483648 - 1; };
  const fade = Math.round(0.1 * fs), len = n + fade, y = new Float32Array(len);
  let b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0;
  for (let i = 0; i < len; i++) {
    const w = rnd();
    b0 = 0.99886 * b0 + w * 0.0555179; b1 = 0.99332 * b1 + w * 0.0750759; b2 = 0.969 * b2 + w * 0.153852;
    b3 = 0.8665 * b3 + w * 0.3104856; b4 = 0.55 * b4 + w * 0.5329522; b5 = -0.7616 * b5 - w * 0.016898;
    y[i] = b0 + b1 + b2 + b3 + b4 + b5 + b6 + w * 0.5362; b6 = w * 0.115926;
  }
  const loop = crossfadeLoop(y, fs, fade / fs);
  const out = loop.length > n ? loop.subarray(0, n) : loop;
  const r = levels(out).rmsDb, k = lin(rmsDb - r);
  return Float32Array.from(out, (v) => v * k);
}

// ------------------------------------------------------------------ the mapping
/** Target level at the listener for a shout `n` dB above a background of `floorDba`: {dba, capped}. */
export function targetDba(floorDba, n, maxDba = MAX_DBA) {
  const want = floorDba + n;
  return want > maxDba ? { dba: maxDba, capped: true } : { dba: want, capped: false };
}

/** A calibration record. `refDbfsA` = A-weighted level of the reference as played (dBFS). */
export function makeCal({ refDbfs = REF_DBFS, refDbfsA, refDba = DEFAULT_REF_DBA, device = '', output = 'this', at = Date.now() }) {
  return { ref_dbfs: +refDbfs, ref_dbfs_a: +refDbfsA, ref_dba: +refDba, device: String(device || '').slice(0, 120), output: output === 'engine' ? 'engine' : 'this', at: new Date(at).toISOString() };
}
/** Validate a stored/received calibration; returns the clean record or null. */
export function parseCal(o) {
  if (!o || typeof o !== 'object') return null;
  const ok = (v, a, b) => Number.isFinite(+v) && +v >= a && +v <= b;
  if (!ok(o.ref_dbfs, -90, 0) || !ok(o.ref_dbfs_a, -100, 0) || !ok(o.ref_dba, 30, 110)) return null;
  return makeCal({ refDbfs: o.ref_dbfs, refDbfsA: o.ref_dbfs_a, refDba: o.ref_dba, device: o.device, output: o.output, at: Date.parse(o.at) || Date.now() });
}

/**
 * The play plan of one shout. cal: calibration; floorDba; n = dB above the background; the source at gain 0 has A-weighted
 * RMS srcADb and peak srcPeakDb (dBFS); inGainDb = gain already applied before the speaker gain node.
 * Returns {targetDba, dba (what the ear gets: lower than the target when the digital headroom ran out), capped: null|'safe'|'digital',
 * totalDb (gain from the source to the speakers), spkDb (the speaker node gain), ratio (output / reference amplitude, A-weighted)}.
 */
export function earPlan({ cal, floorDba, n, srcADb, srcPeakDb, inGainDb = 0, maxDba = MAX_DBA }) {
  const t = targetDba(floorDba, n, maxDba);
  const want = cal.ref_dbfs_a + (t.dba - cal.ref_dba) - srcADb; // the source's A-weighted level lands at the reference level + (target - 70 dBA)
  const room = -srcPeakDb;                                        // the peak must stay at or below full scale
  const totalDb = Math.min(want, room);
  const lost = want - totalDb;
  return { targetDba: t.dba, dba: t.dba - lost, capped: lost > 0.05 ? 'digital' : t.capped ? 'safe' : null, totalDb, spkDb: totalDb - inGainDb, ratio: lin(t.dba - lost - cal.ref_dba) };
}
/** What to show before anything plays (the remote's view): the target and whether it is calibrated. */
export function predict(cal, floorDba, n) {
  const t = targetDba(floorDba, n);
  return { calibrated: !!cal, dba: t.dba, capped: t.capped ? 'safe' : null };
}

// A-weighted offset of the synth voice (A-weighted RMS minus flat RMS), measured once per tone and ~1/3 octave of f0.
const synthOff = new Map();
export function synthAOffsetDb(tone = 'AH', f0 = 300, fs = 48000) {
  const key = `${tone}:${Math.round(Math.log2(clamp(f0, 80, 700)) * 3)}`;
  if (!synthOff.has(key)) {
    const v = new ShoutVoice(fs); v.set({ gate: true, f0: 2 ** (Math.round(Math.log2(clamp(f0, 80, 700)) * 3) / 3), db: -20, tone });
    const x = new Float32Array(Math.round(0.6 * fs)); v.render(x);
    synthOff.set(key, aWeightedRmsDb(x, fs) - levels(x.subarray(Math.round(0.1 * fs))).rmsDb);
  }
  return synthOff.get(key);
}
/** The source description of a synth shout at pad level `padDb` (flat dBFS RMS): feeds earPlan. */
export const synthSource = (padDb, tone, f0) => ({ srcADb: padDb + synthAOffsetDb(tone, f0), srcPeakDb: padDb + SYNTH_CREST_DB, inGainDb: 0 });

/** The name of the default audio output, when the browser tells (labels need a permission; '' otherwise). */
export async function outputDeviceName() {
  try { const d = (await navigator.mediaDevices.enumerateDevices()).filter((x) => x.kind === 'audiooutput'); return (d.find((x) => x.deviceId === 'default') || d[0])?.label?.replace(/^Default - /, '') || ''; } catch { return ''; }
}

// ------------------------------------------------------------------ the controller
/**
 * deps: ensureCtx() -> AudioContext, storage (getItem/setItem; may throw or be absent), remote() -> RemoteMode|null,
 * log(msg, kind), device() -> Promise<string>, setTimeoutFn / clearTimeoutFn (tests).
 * `cal` = the calibration of the output THIS page plays to; on a remote the output is the PC engine: `engineCal` (from engine_state.spl).
 */
export class SplCal {
  constructor({ ensureCtx, storage = null, remote = () => null, log = () => {}, device = async () => '' }) {
    Object.assign(this, { ensureCtx, storage, remoteFn: remote, log, deviceFn: device });
    this.store = this.readStore(); this.src = null; this.refBuf = null; this.refKeep = null; this.refTimer = null; this.listeners = [];
  }
  readStore() { try { const o = JSON.parse(this.storage?.getItem(SPL_KEY) || '{}'); return { this: parseCal(o.this), engine: parseCal(o.engine) }; } catch { return { this: null, engine: null }; } }
  writeStore() {
    try { this.storage?.setItem(SPL_KEY, JSON.stringify(this.store)); return true; }
    catch (e) { this.log(`Loudness calibration could not be saved in this browser (${e?.message || e}); it holds until the page closes`, 'ignored'); return false; }
  }
  get remote() { const r = this.remoteFn(); return r?.active ? r : null; }
  /** What this page's speakers are calibrated to (the engine page, or a page that plays itself). */
  get cal() { return this.store.this; }
  /** The calibration of the output the user hears: the engine's on a remote. */
  get effectiveCal() { const r = this.remote; return r ? parseCal(r.state?.spl?.cal) || null : this.store.this; }
  get outputName() { return this.remote ? 'the PC engine speakers' : 'this device'; }
  get playing() { const r = this.remote; return r ? !!r.state?.spl?.ref : !!this.src; }
  onChange(fn) { this.listeners.push(fn); }
  changed() { for (const fn of this.listeners) try { fn(); } catch { /* a view gone */ } }

  /** Samples + A-weighted level of the reference at `fs`. */
  reference(fs) { if (!this.refBuf || this.refBuf.fs !== fs) { const x = pinkNoise(fs * 4, REF_DBFS, 12345, fs); this.refBuf = { fs, x, a: aWeightedRmsDb(x, fs) }; } return this.refBuf; }

  async refStart() {
    const r = this.remote;
    if (r) { // the engine plays it; a keep-alive every second, or it stops by itself (a closed page must not leave noise on the TV)
      const send = () => { if (!r.cmd({ cmd: 'splCal', op: 'ref', on: true })) { this.log('Calibration: the PC engine is not reachable, reference stopped', 'ignored'); this.refStop(); } };
      clearInterval(this.refKeep); this.refKeep = setInterval(send, 1000); send(); this.refRemote = true; this.changed(); return;
    }
    if (this.src) return;
    const ctx = this.ensureCtx(); if (ctx.state === 'suspended') await ctx.resume?.();
    const { x } = this.reference(ctx.sampleRate);
    const buf = ctx.createBuffer(1, x.length, ctx.sampleRate); buf.copyToChannel(x, 0);
    const src = ctx.createBufferSource(); src.buffer = buf; src.loop = true; src.connect(ctx.swOut || ctx.destination); src.start();
    this.src = src; clearTimeout(this.refTimer); this.refTimer = setTimeout(() => this.refStop(), 120000); // never forgotten for long
    this.log('Calibration: reference noise on', 'state'); this.changed();
  }
  refStop() {
    const r = this.remote;
    clearInterval(this.refKeep); this.refKeep = null;
    if (r || this.refRemote) { r?.cmd({ cmd: 'splCal', op: 'ref', on: false }); this.refRemote = false; }
    if (this.src) { try { this.src.stop(); this.src.disconnect(); } catch { /* stopped */ } this.src = null; clearTimeout(this.refTimer); this.log('Calibration: reference noise off', 'state'); }
    this.changed();
  }
  /** Save a calibration at `refDba` (the app's reading). On a remote it goes to the engine too. Returns the record. */
  async save(refDba, device = '') {
    const r = this.remote, fs = r ? 48000 : this.ensureCtx().sampleRate;
    const rec = makeCal({ refDbfsA: this.reference(fs).a, refDba, device: device || await this.deviceFn(), output: r ? 'engine' : 'this' });
    if (r) {
      this.store.engine = rec; this.writeStore();
      if (!r.cmd({ cmd: 'splCal', op: 'set', cal: rec })) { this.log('Calibration kept on this page only: the PC engine is not reachable, calibrate again when it is', 'ignored'); }
    } else { this.store.this = rec; this.writeStore(); }
    this.log(`Calibration saved for ${this.outputName}: reference ${rec.ref_dbfs} dBFS = ${rec.ref_dba} dBA${rec.device ? ` (${rec.device})` : ''}`, 'state');
    this.changed(); return rec;
  }
  clear() {
    const r = this.remote;
    if (r) { this.store.engine = null; r.cmd({ cmd: 'splCal', op: 'clear' }); } else this.store.this = null;
    this.writeStore(); this.changed();
  }

  // ---- engine side: commands from a remote ({cmd: 'splCal', op: 'set' | 'clear' | 'ref'}), state for engine_state.spl
  engineCmd(m, warn = () => {}) {
    if (m.op === 'set') {
      const c = parseCal(m.cal); if (!c) throw new Error('splCal: bad calibration');
      this.store.this = { ...c, output: 'engine' }; this.writeStore(); warn('info', `loudness calibrated for the engine speakers: ${c.ref_dbfs} dBFS = ${c.ref_dba} dBA${c.device ? ` (${c.device})` : ''}`);
    } else if (m.op === 'clear') { this.store.this = null; this.writeStore(); warn('info', 'loudness calibration cleared'); }
    else if (m.op === 'ref') {
      if (m.on) {
        clearTimeout(this.engineRefTimer); this.engineRefTimer = setTimeout(() => { warn('warn', 'calibration reference: no keep-alive for 3 s, stopped'); this.refStop(); }, 3000);
        if (!this.src) this.refStart().catch((e) => { warn('error', `calibration reference did not start: ${e?.message || e}`); });
      } else { clearTimeout(this.engineRefTimer); this.refStop(); }
    } else throw new Error(`splCal: bad op ${m.op}`);
  }
  state() { return { cal: this.store.this, ref: !!this.src }; }
}
