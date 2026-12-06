// Shout loudness demo: three one-tap buttons that play a sustained shout (~3 s) at a level aimed at a target
// (what the detector measures), so the SHOUT bar reacts for real and the readout shows the measured dB and the
// resulting fill rate. Pure parts (targets, level mapping, fill statistics) are tested in test/shout_demo.mjs;
// the playing is shout_pad_ui.js (runDemo), on the PC engine when this page is a remote.
import { Bars, energyCurveGain, shoutModifier, shoutPoints } from './scoring.js';
import { PAD_DB_MIN, PAD_DB_MAX } from './shout_pad.js';

export const DEMO_HOLD_S = 3;
/**
 * Calibration of the synth voice (300 Hz AH, 3 s) through the real front-end: pad dBFS -> the detector's mean dB above
 * the floor (test/shout_demo.mjs re-measures it). About +71.4 dB, a little less at the top (the voice's tanh limiter).
 */
const CAL = [[-40, 30.9], [-38, 31.7], [-36, 33.4], [-34, 35.4], [-32, 37.4], [-30, 39.4], [-28, 41.4], [-26, 43.4], [-24, 45.4], [-22, 47.4], [-20, 49.4]];
/** The pad level the speakers get at most in a demo; the rest of a loud demo is detector gain (the limiter stays out of it). */
export const DEMO_PAD_MAX_DB = CAL[CAL.length - 1][0];

export const DEMOS = [
  { id: 'counts', label: 'Just counts', sub: 'the detector threshold', title: 'A shout right at the detector threshold (shout margin + 2 dB): the smallest sound that still counts' },
  { id: 'average', label: 'Average', sub: 'fills in ~9 s', title: 'A normal shout (a few dB above the normal-shout level): about 1x points, the bar fills in about 9 s' },
  { id: 'strong', label: 'Strong', sub: 'max points', title: 'A very loud shout at the full-strength loudness: the loud-shout bonus is at its maximum' },
];

/** Target mean dB above the floor of a demo (`playbackMarginDb`: the extra detector margin while the speakers play music). */
export function demoTargetDb(kind, cfg, playbackMarginDb = 0) {
  const margin = cfg.shout_margin_db + playbackMarginDb; // the detector's margin is higher while music plays
  if (kind === 'counts') return margin + 2;
  if (kind === 'average') return Math.max(cfg.shout_strong_ref_db, margin) + 3;
  if (kind === 'strong') return cfg.shout_strong_full_db;
  throw new Error(`no such demo ${kind}`);
}

/** The detector's mean dB above the floor for a synth pad level `db` (dBFS), from the calibration table (extended linearly below it). */
export function padMeasuredDb(db) {
  const lo = CAL[0];
  if (db < lo[0]) return lo[1] - (lo[0] - db);
  const k = CAL.findIndex((c) => c[0] >= db), i = k < 0 ? CAL.length - 1 : Math.max(1, k); // above the table: extend the last segment
  const [d0, m0] = CAL[i - 1], [d1, m1] = CAL[i];
  return m0 + (m1 - m0) * (db - d0) / (d1 - d0);
}

/**
 * The pad level (dBFS, on the pad's range, at most DEMO_PAD_MAX_DB) and the extra dB on the detector path that make the
 * detector measure `target` dB above the floor, given the detector offset slider `offsetDb`. The speakers play the pad level.
 */
export function padDbFor(target, offsetDb = 0) {
  const eff = target - offsetDb;
  const hi = CAL[CAL.length - 1][1], lo = CAL[0];
  let db;
  if (eff >= hi) db = DEMO_PAD_MAX_DB;
  else if (eff <= lo[1]) db = lo[0] - (lo[1] - eff);
  else {
    const i = CAL.findIndex((c) => c[1] >= eff);
    const [d0, m0] = CAL[i - 1], [d1, m1] = CAL[i];
    db = d0 + (d1 - d0) * (eff - m0) / (m1 - m0);
  }
  db = Math.min(Math.max(db, PAD_DB_MIN), PAD_DB_MAX);
  const measured = padMeasuredDb(db);
  return { db, extraDb: eff - measured };
}

/**
 * What a demo gave: `dets` = the ShoutDetected events of the run ({duration_sec, db_above_floor}).
 * The fill rate is the one the scoring applies to that loudness (points per second of shouting x the loud-shout bonus).
 */
export function fillStats(cfg, dets, heldS) {
  const shoutS = dets.reduce((a, d) => a + d.duration_sec, 0);
  if (!dets.length || shoutS <= 0) return { counted: false, detections: 0, held_s: heldS, shout_s: 0, db: null, mod: null, pts_per_sec: 0, secs_to_fill: null, points: 0 };
  const db = dets.reduce((a, d) => a + d.db_above_floor * d.duration_sec, 0) / shoutS;
  const mod = shoutModifier(cfg, db);
  const pps = cfg.shout_points_per_sec * mod;
  // the SHOUT bar's fill curve (arena.energy_gain_start -> _end): the points the bar really got from an empty one, and the
  // whole-bar time (the integral of 1 / gain over the bar)
  const bar = new Bars(); let points = 0;
  for (const d of dets) points = bar.addShout(cfg, shoutPoints(cfg, d.duration_sec, d.db_above_floor)).value;
  const g0 = energyCurveGain(cfg, 0), g1 = energyCurveGain(cfg, 1);
  const curveSlow = Math.abs(g0 - g1) > 1e-9 ? Math.log(g0 / g1) / (g0 - g1) : 1 / g0;
  return {
    counted: true, detections: dets.length, held_s: heldS, shout_s: shoutS, db, mod, pts_per_sec: pps,
    secs_to_fill: pps > 0 ? cfg.energy_bar_size / pps * curveSlow : null,
    points,
  };
}

const f1 = (x) => x.toFixed(1);
/** The readout text of a finished demo result {kind, target, stats}. */
export function resultText(r) {
  const s = r.stats;
  if (r.error) return `Demo failed: ${r.error}`;
  if (r.brain) return `Played at the speaker volume: in brain mode the brain's own microphone measures it (target ${f1(r.target)} dB above the floor); watch the SHOUT bar.`;
  if (!s.counted) return `Measured: it did not count as a shout (target ${f1(r.target)} dB above the floor; ${r.why || 'below the detector threshold'}).`;
  return `Measured ${f1(s.db)} dB above the floor (target ${f1(r.target)}): ${s.detections} detections, ${f1(s.shout_s)} s of shout, +${Math.round(s.points)} points.`
    + ` Fill rate ${Math.round(s.pts_per_sec)} pts/s (x${s.mod.toFixed(2)}, fast at first and slower at the end): a full bar in ${f1(s.secs_to_fill)} s of continuous shouting.`;
}

/**
 * The button row. `run(kind)` starts a demo; `reading()` -> null | { running, kind, target, result?, text? }.
 * Returns the node; it keeps itself up to date.
 */
export function createDemoRow({ run, reading, cfg, idPrefix = 'demo' }) {
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
  const box = el('div', 'demoRow'); box.dataset.demo = idPrefix;
  const head = el('div', 'demoHead', 'Shout loudness demo');
  const btns = el('div', 'demoBtns'); btns.setAttribute('role', 'group'); btns.setAttribute('aria-label', 'Shout loudness demo');
  const buttons = {};
  for (const d of DEMOS) {
    const b = el('button', 'btn demoBtn'); b.type = 'button'; b.dataset.demo = d.id; b.title = d.title;
    b.append(el('b', '', d.label), el('small', '', d.sub), el('small', 'demoDb', ''));
    b.onclick = () => { try { run(d.id); } catch (e) { out.textContent = `Demo failed: ${e?.message || e}`; } };
    buttons[d.id] = b; btns.append(b);
  }
  const out = el('div', 'demoOut'); out.setAttribute('aria-live', 'polite');
  const note = el('p', 'demoNote', 'Each demo plays a ~3 s shout through the PC speakers and adds to the SHOUT bar. What counts is the microphone (detector) reading, not the speakers: speaker volume changes what a real microphone hears, and the dB shown is the detector measurement.');
  box.append(head, btns, out, note);
  const tick = () => {
    for (const d of DEMOS) buttons[d.id].querySelector('.demoDb').textContent = `~${Math.round(demoTargetDb(d.id, cfg))} dB`;
    const r = reading();
    const running = !!r?.running;
    for (const b of Object.values(buttons)) { b.disabled = running; b.classList.toggle('on', running && r.kind === b.dataset.demo); }
    out.textContent = !r ? 'Tap a button: the SHOUT bar reacts for real.' : running ? `Playing "${DEMOS.find((x) => x.id === r.kind)?.label}" (target ${f1(r.target)} dB above the floor)...` : r.text || '';
    out.classList.toggle('miss', !!r && !running && r.result?.stats && !r.result.stats.counted);
  };
  tick();
  const timer = setInterval(() => { if (box.isConnected) tick(); }, 150);
  box.destroy = () => clearInterval(timer);
  return box;
}
