// Arena SHOUT button: press and hold, drag up/down to set the loudness live (Yarden 5.12).
// A plain click or a short press shouts at the "Shout loudness" slider's level as before (synthetic frames, main.js).
// Once the finger moves vertically (or the press lasts HOLD_ENGAGE_MS) the button hands over to the Shout pad
// machinery (shout_pad_ui.js holdStart): the sustained synth shout (or the recorded voice picked on the pad) plays through the speakers (the PC engine's speakers on a
// remote) and the same signal goes through the detector into the game, at the dragged dB above the background.
// The slider follows the drag; a floating readout shows the target, the fill time and, when known, the measured dB.
import { energyCurveGain, shoutModifier } from './scoring.js';

export const DRAG_DB_MIN = 20, DRAG_DB_MAX = 70, DRAG_PX = 200; // 20..70 dB over 200 px = 0.25 dB per px
export const DRAG_START_PX = 6;       // vertical movement before a press becomes a drag
export const HOLD_ENGAGE_MS = 300;    // a press this long plays the shout even without a drag

const clamp = (x, a, b) => Math.min(Math.max(x, a), b);
/** Dragged dB: `startDb` plus the upward movement (px) at 0.25 dB per px, whole dB, within 20..70. */
export const dbFromDrag = (startDb, dyUpPx) => clamp(Math.round(startDb + dyUpPx * (DRAG_DB_MAX - DRAG_DB_MIN) / DRAG_PX), DRAG_DB_MIN, DRAG_DB_MAX);

/** Seconds of shouting at `db` to fill the bar, or null when it does not count (below the shout margin). With the fill
 * curve (gain g0 on an empty bar falling linearly to g1 on a full one) the time is the linear one x ln(g0/g1)/(g0-g1). */
export function fillSecs(cfg, db) {
  if (db < cfg.shout_margin_db) return null;
  const pps = cfg.shout_points_per_sec * shoutModifier(cfg, db);
  const g0 = energyCurveGain(cfg, 0), g1 = energyCurveGain(cfg, 1);
  const slow = Math.abs(g0 - g1) > 1e-9 ? Math.log(g0 / g1) / (g0 - g1) : 1 / g0;
  return cfg.energy_bar_size / Math.max(pps, 1e-6) * slow;
}
/**
 * The readout text. `measured` = the detector's dB above the floor (NaN/null when unknown). `ear` = {calibrated, dba, capped}
 * from the loudness calibration (js/spl_cal.js), or undefined to leave the ear level out.
 */
export function tipText(cfg, db, measured, ear) {
  const f = fillSecs(cfg, db);
  let t = `${db} dB above background · ${f == null ? (db >= (cfg.talk_fill_min_db ?? 20) && (cfg.talk_fill_cap ?? 0) > 0 ? `below ${cfg.shout_margin_db} dB: not a shout, but talk fills the first ${Math.round(100 * cfg.talk_fill_cap)}% of the bar` : `below ${cfg.shout_margin_db} dB: not a shout`) : `fills in ${f.toFixed(1)} s`}`;
  if (Number.isFinite(measured)) t += ` · measured ${measured.toFixed(0)} dB`;
  if (ear) {
    t += ear.calibrated
      ? ` · ≈ ${Math.round(ear.dba)} dBA in your ear (calibrated)${ear.capped === 'safe' ? ', capped at the safe maximum' : ear.capped === 'digital' ? ', limited by the volume: turn the computer volume up' : ''}`
      : ' · uncalibrated: see Calibrate loudness';
  }
  return t;
}

/**
 * deps: btn, cfg, pad() -> the pad UI ({holdStart, measuredDb}) or null, setLoud(db) (slider + tunable),
 * down() / up(noPulse) = main.js's plain shout, enabled() -> false in brain mode.
 */
export function initShoutDrag({ btn, cfg, pad, setLoud, down, up, enabled = () => true, doc = document }) {
  const tip = doc.createElement('div');
  tip.id = 'shoutDragTip'; tip.className = 'shoutDragTip'; tip.hidden = true; tip.setAttribute('role', 'status');
  doc.body.append(tip);
  let press = null; // { id, startY, startDb, db, engaged, hold, timer, tipTimer }

  function placeTip() {
    const r = btn.getBoundingClientRect(), w = tip.offsetWidth || 240;
    tip.style.left = `${clamp(r.left + r.width / 2 - w / 2, 8, Math.max(8, doc.documentElement.clientWidth - w - 8))}px`;
    tip.style.top = `${Math.max(8, r.top - (tip.offsetHeight || 40) - 10)}px`;
  }
  function showTip(p) { tip.textContent = tipText(cfg, p.db, pad()?.measuredDb?.(), pad()?.earInfo?.(p.db)); tip.hidden = false; placeTip(); }

  function engage(p) {
    if (p.engaged || !enabled()) return;
    const ui = pad(); const hold = ui?.holdStart(p.db);
    if (!hold) return; // pad busy or unavailable: stay with the plain shout
    p.hold = hold; p.engaged = true;
    up(true); btn.classList.add('down'); // the plain synthetic shout stops (no pulse); the pad's recorded one takes over
    btn.classList.add('dragging');
    showTip(p); p.tipTimer = setInterval(() => showTip(p), 100);
  }
  function finish(e) {
    const p = press; if (!p || (e && e.pointerId !== p.id)) return;
    press = null; clearTimeout(p.timer); clearInterval(p.tipTimer);
    btn.classList.remove('dragging'); tip.hidden = true;
    if (p.engaged) { p.hold.end(); btn.classList.remove('down'); } else up(false);
  }
  btn.addEventListener('pointerdown', (e) => {
    if (e.button > 0 || press) return;
    e.preventDefault(); btn.setPointerCapture?.(e.pointerId);
    press = { id: e.pointerId, startY: e.clientY, startDb: clamp(+cfg.synth_shout_db || DRAG_DB_MIN, DRAG_DB_MIN, DRAG_DB_MAX), engaged: false };
    press.db = press.startDb;
    down();
    const p = press; p.timer = setTimeout(() => { if (press === p) engage(p); }, HOLD_ENGAGE_MS);
  });
  btn.addEventListener('pointermove', (e) => {
    const p = press; if (!p || e.pointerId !== p.id) return;
    e.preventDefault();
    const dy = p.startY - e.clientY;
    if (!p.engaged) { if (Math.abs(dy) < DRAG_START_PX) return; engage(p); if (!p.engaged) return; }
    const db = dbFromDrag(p.startDb, dy);
    if (db === p.db) return;
    p.db = db; setLoud(db); p.hold.setTarget(db); showTip(p);
  });
  for (const t of ['pointerup', 'pointercancel', 'lostpointercapture']) btn.addEventListener(t, finish);
  // a lost pointerup (window loses focus, tab hidden): end the press like a release
  doc.defaultView?.addEventListener('blur', () => finish(null));
  doc.addEventListener('visibilitychange', () => { if (doc.hidden) finish(null); });
  btn.addEventListener('contextmenu', (e) => e.preventDefault());
  return { get engaged() { return !!press?.engaged; }, tip };
}
