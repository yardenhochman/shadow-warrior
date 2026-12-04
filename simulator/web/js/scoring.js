// Port of brain-rs/src/services/scoring.rs: the scoring math and the two energy bars (docs/GAME.md).
// `cfg` is the live tunables object (config.js); its keys are the brain's `arena:` keys, read on
// every call like the brain's live ArenaConfig, so a tuned value applies at once.
//
// * SHOUT bar: shout_points_per_sec x shout seconds x shoutModifier, loses energy_decay_per_sec only after shout_drain_grace_sec of silence,
//   full starts the FIGHT.
// * FIGHT bar: starts at 0 in FIGHT, filled by punches and shouts, never decays; on reaching
//   energy_bar_size it resets to 0 (surplus dropped) and counts a fill.
// The brain does this in f32; JS uses doubles, so results can differ in the last float digits only.

const clamp01 = (x) => (Number.isFinite(x) ? Math.min(Math.max(x, 0), 1) : 0);

/** Strong-shout modifier 1..shout_strong_max_mult: 1x up to shout_strong_ref_db above the noise floor, linear up to the max at shout_strong_full_db. */
export function shoutModifier(cfg, dbAboveFloor) {
  const span = Math.max(cfg.shout_strong_full_db - cfg.shout_strong_ref_db, 0.01);
  const t = clamp01((dbAboveFloor - cfg.shout_strong_ref_db) / span);
  return 1 + t * (Math.max(cfg.shout_strong_max_mult, 1) - 1);
}

/** Points of one detected shout: points per shout-second x seconds x strong-shout modifier. */
export function shoutPoints(cfg, durationSec, dbAboveFloor) {
  if (!Number.isFinite(durationSec) || durationSec <= 0) return 0;
  return cfg.shout_points_per_sec * durationSec * shoutModifier(cfg, dbAboveFloor);
}

/** Strong-punch modifier: clamp(power / punch_ref_power, 1, punch_strong_max_mult). */
export function punchModifier(cfg, power) {
  const r = cfg.punch_ref_power > 0 ? power / cfg.punch_ref_power : 1;
  return Number.isFinite(r) ? Math.min(Math.max(r, 1), Math.max(cfg.punch_strong_max_mult, 1)) : 1;
}

/** Points of one punch: punch_points x punchModifier. */
export const punchPoints = (cfg, power) => cfg.punch_points * punchModifier(cfg, power);

/** Awarded points as a 0..100 share of the strongest possible punch (the LED punch pulse). */
export function punchPulseIntensity(cfg, points) {
  const max = cfg.punch_points * Math.max(cfg.punch_strong_max_mult, 1);
  return max > 0 ? Math.min(Math.max(points / max * 100, 0), 100) : 0;
}

/** Float slack: 30 punches of 1000/30 points must still fill the bar. */
const FULL_EPS = 0.01;

/** Both bars (points). The size comes from cfg on every call; a smaller size clamps the SHOUT bar on its next add. */
export class Bars {
  constructor() { this.shout = 0; this.fight = 0; this.fills = 0; this.quietSec = 0; }
  /** Entering SHOUT, entering FIGHT, any other state: both bars start from 0, nothing carried over. */
  clear() { this.shout = 0; this.fight = 0; this.fills = 0; this.quietSec = 0; }
  enterShout() { this.clear(); }
  enterFight() { this.clear(); }

  /** Add points to the SHOUT bar (clamped to the size). `filled` once it is full. */
  addShout(cfg, points) {
    const size = Math.max(cfg.energy_bar_size, 1);
    if (Number.isFinite(points) && points > 0) { this.shout += points; this.quietSec = 0; }
    this.shout = Math.min(this.shout, size);
    return { value: this.shout, filled: this.shout + FULL_EPS >= size, fills: 0 };
  }

  /** SHOUT bar decay over dtSec: only after shout_drain_grace_sec of quiet since the last shout points, then energy_decay_per_sec (a tick crossing the grace end drains only its later part); returns the new value. */
  decayShout(cfg, dtSec) {
    const grace = Math.max(cfg.shout_drain_grace_sec ?? 0, 0);
    const before = this.quietSec;
    this.quietSec += dtSec;
    const draining = Math.min(Math.max(this.quietSec - Math.max(grace, before), 0), dtSec);
    this.shout = Math.max(this.shout - Math.max(cfg.energy_decay_per_sec, 0) * draining, 0);
    return this.shout;
  }

  /** Add points to the FIGHT bar; on reaching the size it resets to 0 and the fill count goes up. */
  addFight(cfg, points) {
    const size = Math.max(cfg.energy_bar_size, 1);
    if (Number.isFinite(points) && points > 0) this.fight += points;
    if (this.fight + FULL_EPS >= size) {
      this.fight = 0; this.fills += 1;
      return { value: 0, filled: true, fills: this.fills };
    }
    return { value: this.fight, filled: false, fills: this.fills };
  }
}
