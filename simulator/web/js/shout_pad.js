// Shout pad: pure mappings and bookkeeping (no DOM, no WebAudio), shared by the UI and node tests.
import { FRAME_SECS } from './audio_frontend.js';

export const PAD_F0_MIN = 80, PAD_F0_MAX = 700;   // Hz, X axis, log scale
export const PAD_DB_MIN = -60, PAD_DB_MAX = -12;  // dBFS RMS while sustained, Y axis, linear in dB
export const BRAIN_ASSUMED_FLOOR_DB = -50;        // brain mode: background level assumed (the sim's synthetic floor)

const clamp = (x, a, b) => Math.min(Math.max(x, a), b);

/** x in 0..1 (left..right) -> f0 Hz: 80 * (700/80)^x. */
export const f0FromX = (x) => PAD_F0_MIN * Math.pow(PAD_F0_MAX / PAD_F0_MIN, clamp(x, 0, 1));
export const xFromF0 = (f0) => clamp(Math.log(f0 / PAD_F0_MIN) / Math.log(PAD_F0_MAX / PAD_F0_MIN), 0, 1);
/** y in 0..1 (bottom..top) -> dBFS: -60 + 48 y. */
export const dbFromY = (y) => PAD_DB_MIN + clamp(y, 0, 1) * (PAD_DB_MAX - PAD_DB_MIN);
export const yFromDb = (db) => clamp((db - PAD_DB_MIN) / (PAD_DB_MAX - PAD_DB_MIN), 0, 1);

/** Pointer position inside the pad box (px, origin top-left) -> {x, y, f0, db}. */
export function padToParams(px, py, width, height) {
  const x = clamp(px / width, 0, 1), y = clamp(1 - py / height, 0, 1);
  return { x, y, f0: f0FromX(x), db: dbFromY(y) };
}

/**
 * Brain mode: the brain hears the speakers with its own mic, so the sim can only guess. Mirrors
 * shout_detector.rs: strength = min((above - margin) / 10 + 1, 2), intensity = clamp(strength / 2, 0.25, 1),
 * with above = padDb - BRAIN_ASSUMED_FLOOR_DB. Returns {intensity, reason}; intensity 0 = the real
 * detector would not fire (below the margin, or f0 outside its voice range), so nothing is sent.
 */
export function brainIntensity(db, f0, { floorDb = BRAIN_ASSUMED_FLOOR_DB, marginDb = 15, f0Min = 150, f0Max = 700 } = {}) {
  if (f0 < f0Min || f0 > f0Max) return { intensity: 0, reason: `f0 ${Math.round(f0)} Hz outside ${f0Min}-${f0Max} Hz` };
  const above = db - floorDb;
  if (above < marginDb) return { intensity: 0, reason: `${above.toFixed(1)} dB above assumed floor < margin ${marginDb} dB` };
  const strength = Math.min((above - marginDb) / 10 + 1, 2);
  return { intensity: clamp(strength * 0.5, 0.25, 1), reason: '' };
}

/** Per-shout accumulation of what the detector saw (read from the detector's own per-frame diagnostics). */
export class PadRun {
  constructor() {
    this.frames = 0; this.loud = 0; this.gateOpen = 0; this.voiced = 0; this.shouty = 0;
    this.peakAbove = -Infinity; this.maxScore = 0; this.maxRunFrames = 0; this.detections = [];
  }
  add(f, detector, detection) {
    this.frames++;
    const l = detector.last;
    if (l) {
      if (l.loud) this.loud++;
      if (l.gate) this.gateOpen++;
      if (l.checks.voiced) this.voiced++;
      if (l.shouty) this.shouty++;
    }
    this.peakAbove = Math.max(this.peakAbove, f.db_above_floor);
    this.maxScore = Math.max(this.maxScore, detector.score);
    this.maxRunFrames = Math.max(this.maxRunFrames, detector.runFrames);
    if (detection) this.detections.push(detection);
  }
}

/** Why nothing was detected, from the run stats and the tunables. */
export function explainMiss(run, cfg) {
  if (!run.frames) return 'no audio frames reached the detector';
  if (!run.loud) return `never ${cfg.shout_margin_db} dB above floor (peak ${run.peakAbove.toFixed(1)} dB)`;
  if (!run.gateOpen) return 'VAD gate never opened';
  if (!run.shouty) return `loud but fewer than ${cfg.shout_min_features} voice checks passed (voiced frames ${run.voiced}/${run.frames})`;
  return `score ${run.maxScore.toFixed(1)} < ${cfg.shout_score_threshold} or run ${(run.maxRunFrames * FRAME_SECS).toFixed(2)} s < ${cfg.shout_min_duration_sec} s`;
}

/** The calibration record of one pad shout. */
export function makeRecord({ f0, tone, db, held, offsetDb = 0, run, cfg, brain = null, at = Date.now() }) {
  const r = {
    at: new Date(at).toISOString(), f0_hz: Math.round(f0), tone, level_dbfs: +db.toFixed(1), held_s: +held.toFixed(2), detector_offset_db: offsetDb,
  };
  if (brain) return { ...r, mode: 'brain', approx_intensity: +brain.intensity.toFixed(2), note: brain.reason || 'approximate: derived from the pad, the brain heard it with its own mic' };
  const d = run.detections[0];
  return {
    ...r, mode: 'sim', detected: !!d, detections: run.detections.length,
    intensity: d ? +d.intensity.toFixed(2) : null, duration_sec: d ? +d.duration_sec.toFixed(2) : null,
    level_db: d ? +d.level_db.toFixed(1) : null, db_above_floor: d ? +d.db_above_floor.toFixed(1) : null,
    peak_above_floor_db: Number.isFinite(run.peakAbove) ? +run.peakAbove.toFixed(1) : null, max_score: +run.maxScore.toFixed(1),
    reason: d ? '' : explainMiss(run, cfg),
  };
}

export function recordLine(r) {
  const head = `Pad shout: f0 ${r.f0_hz} Hz, ${r.tone}, pad ${r.level_dbfs} dB, held ${r.held_s} s`;
  if (r.mode === 'brain') return `${head} -> brain POST intensity ~${r.approx_intensity} (approximate)${r.approx_intensity ? '' : `: not sent, ${r.note}`}`;
  return r.detected
    ? `${head} -> ShoutDetected x${r.detections}: intensity ${r.intensity}, ${r.duration_sec} s, level ${r.level_db} dB (${r.db_above_floor} above floor)`
    : `${head} -> not detected: ${r.reason}`;
}
