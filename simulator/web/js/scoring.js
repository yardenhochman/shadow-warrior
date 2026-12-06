// Port of brain-rs/src/services/scoring.rs: the scoring math and the two energy bars (docs/GAME.md).
// `cfg` is the live tunables object (config.js); its keys are the brain's `arena:` keys, read on
// every call like the brain's live ArenaConfig, so a tuned value applies at once.
//
// * SHOUT bar: shout_points_per_sec x shout seconds x shoutModifier, loses energy_decay_per_sec only after shout_drain_grace_sec of silence,
//   full starts the FIGHT.
// * FIGHT bar: starts at 0 in FIGHT, filled by punches and shouts, never decays; on reaching
//   fight_bar_size it resets to 0 (surplus dropped) and counts a fill. The SHOUT bar's size is shout_bar_size.
// The brain does this in f32; JS uses doubles, so results can differ in the last float digits only.

const clamp01 = (x) => (Number.isFinite(x) ? Math.min(Math.max(x, 0), 1) : 0);

/** Strong-shout modifier 1..shout_strong_max_mult: 1x up to shout_strong_ref_db above the noise floor, linear up to the max at shout_strong_full_db. */
export function shoutModifier(cfg, dbAboveFloor) {
  const span = Math.max(cfg.shout_strong_full_db - cfg.shout_strong_ref_db, 0.01);
  const t = clamp01((dbAboveFloor - cfg.shout_strong_ref_db) / span);
  return 1 + t * (Math.max(cfg.shout_strong_max_mult, 1) - 1);
}

/** SHOUT bar fill curve (Yarden 5.12): the gain on shout points at bar level x (0..1) falls linearly from 1+k on an empty bar to 1-k on a full one (k = energy_curve, 0..0.8); from energy_top_from it is divided by energy_top_cost (6.12). */
export function energyCurveGain(cfg, x) {
  const k = Number.isFinite(cfg.energy_curve) ? Math.min(Math.max(cfg.energy_curve, 0), 0.8) : 0;
  x = clamp01(x);
  const gain = 1 + k - 2 * k * x;
  return x >= topFrom(cfg) ? gain / topCost(cfg) : gain;
}
// SHOUT bar top segment (Yarden 6.12, scoring.rs): from energy_top_from (0.5..1) shout points count 1 / energy_top_cost (1..10).
const topFrom = (cfg) => (Number.isFinite(cfg.energy_top_from) ? Math.min(Math.max(cfg.energy_top_from, 0.5), 1) : 1);
const topCost = (cfg) => (Number.isFinite(cfg.energy_top_cost) ? Math.min(Math.max(cfg.energy_top_cost, 1), 10) : 1);

/** dB above the floor at which talk fills at the full `talk_points_per_sec` (the detector's normal shout margin). */
export const TALK_FULL_DB = 30;

/** Talk fill (Yarden 5.12): points for `dtSec` of voice at `dbAboveFloor`: 0 below `talk_fill_min_db`, linear up to `talk_points_per_sec` at 30 dB, no curve. */
export function talkPoints(cfg, dtSec, dbAboveFloor) {
  if (!(dtSec > 0) || !Number.isFinite(dbAboveFloor) || dbAboveFloor < cfg.talk_fill_min_db) return 0;
  const span = Math.max(TALK_FULL_DB - cfg.talk_fill_min_db, 1);
  return Math.max(cfg.talk_points_per_sec, 0) * clamp01((dbAboveFloor - cfg.talk_fill_min_db) / span) * dtSec;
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

/**
 * Timing mechanic (Yarden 5.12), brain-rs scoring::timing_multiplier: after each punch a light segment falls down the
 * strip in timing_fall_sec. A punch landing sinceLast seconds after the previous one gets a bonus when that is within
 * timing_window_sec of the fall time: timing_max_mult at the exact moment, linear down to 1 at the edge. null = first punch.
 */
export function timingMultiplier(cfg, sinceLast) {
  if (sinceLast == null || !Number.isFinite(sinceLast)) return 1;
  const window = Math.max(cfg.timing_window_sec, 0), off = Math.abs(sinceLast - cfg.timing_fall_sec);
  if (window <= 0 || off >= window) return 1;
  return 1 + (Math.max(cfg.timing_max_mult, 1) - 1) * (1 - off / window);
}

/**
 * Points, LED intensity, strong flag and multiplier of a punch with the timing multiplier (brain-rs scoring::score_punch).
 * The bonus never makes a weak punch strong: below strong_punch_power the boosted points stop at those of a punch just under it.
 */
export function scorePunch(cfg, power, timing) {
  const base = punchPoints(cfg, power);
  const mult = Number.isFinite(timing) ? Math.max(timing, 1) : 1;
  const strong = Number.isFinite(power) && power >= cfg.strong_punch_power;
  const boosted = base * mult;
  const points = strong ? boosted : Math.min(boosted, Math.max(punchPoints(cfg, cfg.strong_punch_power - 0.01), base));
  return { points, intensity: punchPulseIntensity(cfg, points), strong, timing: mult, festive: punchFestivity(cfg, power) };
}

/**
 * How festive a punch looks, 0..1 (Yarden 5.12: festivity grows gradually from a medium punch, no jump at the strong tier):
 * 0 below festive_from_power, rising linearly to 1 at strong_punch_power, 1 from there. Judged on the raw power, like the
 * strong flag. The LED renderer turns it into echoes, sparks and the rise colour (brain-rs led fight_fx `festive_*`).
 * Simulator only: the brain draws punches below the strong tier plain.
 */
export function punchFestivity(cfg, power) {
  if (!Number.isFinite(power)) return 0;
  const strong = cfg.strong_punch_power, from = Number.isFinite(cfg.festive_from_power) ? cfg.festive_from_power : 40;
  if (power >= strong) return 1;
  if (power <= from || from >= strong) return 0;
  return (power - from) / (strong - from);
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
    const size = Math.max(cfg.shout_bar_size, 1);
    if (Number.isFinite(points) && points > 0) { this.shout += points * energyCurveGain(cfg, this.shout / size); this.quietSec = 0; }
    this.shout = Math.min(this.shout, size);
    return { value: this.shout, filled: this.shout + FULL_EPS >= size, fills: 0 };
  }

  /** SHOUT bar decay over dtSec: only after shout_drain_grace_sec of quiet since the last shout points, then energy_decay_per_sec (a tick crossing the grace end drains only its later part); returns the new value. */
  /** Talk fill: up to `talk_fill_cap` of the bar, no curve; at or below the cap it also resets the drain grace (holds the bar there); above it nothing. */
  addTalk(cfg, points) {
    const size = Math.max(cfg.shout_bar_size, 1), cap = clamp01(cfg.talk_fill_cap) * size;
    if (this.shout <= cap) {
      if (Number.isFinite(points) && points > 0) this.shout = Math.min(this.shout + points, cap);
      if (cap > 0) this.quietSec = 0;
    }
    return { value: this.shout, filled: this.shout + 1e-3 >= size, fills: 0 };
  }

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
    const size = Math.max(cfg.fight_bar_size, 1);
    if (Number.isFinite(points) && points > 0) this.fight += points;
    if (this.fight + FULL_EPS >= size) {
      this.fight = 0; this.fills += 1;
      return { value: 0, filled: true, fills: this.fills };
    }
    return { value: this.fight, filled: false, fills: this.fills };
  }
}

/**
 * SHOUT difficulty (scoring.rs shout_fill_secs): seconds of continuous shouting at loudness multiplier `mult` (1 = normal,
 * shout_strong_max_mult = the loudest) to fill the SHOUT bar from empty: shout_bar_size / (pps x mult) x the integral of
 * 1 / energyCurveGain over the bar (linear below the top segment, divided by its cost above). No drain, no talk fill.
 * null when shouting adds nothing.
 */
export function shoutFillSecs(cfg, mult = 1) {
  const rate = cfg.shout_points_per_sec * mult;
  if (!(rate > 0) || !Number.isFinite(rate)) return null;
  const k = Number.isFinite(cfg.energy_curve) ? Math.min(Math.max(cfg.energy_curve, 0), 0.8) : 0;
  const inv = (a, b) => (k < 1e-6 ? b - a : Math.log((1 + k - 2 * k * a) / (1 + k - 2 * k * b)) / (2 * k));
  const from = topFrom(cfg);
  return (Math.max(cfg.shout_bar_size, 1) / rate) * (inv(0, from) + topCost(cfg) * inv(from, 1));
}

/** FIGHT difficulty (scoring.rs punches_per_round): punches at modifier `mult` to fill the round's FIGHT bar (fight_bar_size x (1 + round_hp_growth)^(round - 1)), no timing bonus, no healing. */
export function punchesPerRound(cfg, round = 1, mult = 1) {
  const pts = cfg.punch_points * mult;
  if (!(pts > 0) || !Number.isFinite(pts)) return null;
  const g = Number.isFinite(cfg.round_hp_growth) ? Math.max(cfg.round_hp_growth, 0) : 0;
  const size = Math.min(Math.max(cfg.fight_bar_size, 1) * (1 + g) ** Math.min(round - 1, 64), 1e9);
  return Math.max(1, Math.ceil((size - FULL_EPS) / pts));
}

/** The difficulty readouts, the same text as the brain dashboard's (scoring.rs difficulty_readouts). */
export function difficultyText(cfg) {
  const secs = (s) => (s == null ? 'never' : `${s.toFixed(1)} s`), n = (p) => (p == null ? 'never' : String(p));
  const strong = Math.max(cfg.punch_strong_max_mult, 1), r = [1, 2, 3].map((k) => [punchesPerRound(cfg, k, 1), punchesPerRound(cfg, k, strong)]);
  return {
    shout: `≈ ${secs(shoutFillSecs(cfg, 1))} of continuous normal shouting to fill (${secs(shoutFillSecs(cfg, Math.max(cfg.shout_strong_max_mult, 1)))} at the loudest)`,
    fight: `≈ ${n(r[0][0])} normal / ${n(r[0][1])} strong punches per round (round 2: ${n(r[1][0])} / ${n(r[1][1])}, round 3: ${n(r[2][0])} / ${n(r[2][1])})`,
  };
}
