// The lab hands the SHOUT look a shout multiplier; the game hands the renderer a dB (shout_level(level, db)) that scoring turns into the multiplier.
// This is the inverse of the renderer's ShoutScoring::modifier (brain-rs/led/src/input.rs), so side A of the lab lifts the white head as the game does.
/** dB above the floor whose scoring multiplier is `mult` (1 = a normal shout: 0 dB, the head stays down). */
export function shoutDb(cfg, mult) {
  const ref = cfg.shout_strong_ref_db ?? 30, full = cfg.shout_strong_full_db ?? 65, max = Math.max(1, cfg.shout_strong_max_mult ?? 2);
  if (!(Number.isFinite(mult) && mult > 1) || max <= 1) return 0;
  return ref + Math.min(1, (mult - 1) / (max - 1)) * Math.max(0.01, full - ref);
}
