//! Scoring math and the two energy bars (docs/GAME.md, Scoring and Fight).
//!
//! Pure and synchronous: the arena manager owns one [`Bars`] and feeds it events; nothing here
//! touches the event bus, so every rule is unit-testable.
//!
//! * SHOUT bar: filled by shouts (`shout_points_per_sec` x shout seconds x [`shout_modifier`]),
//!   loses `energy_decay_per_sec` (only after `shout_drain_grace_sec` of silence), full starts the FIGHT.
//! * FIGHT bar: its own bar, starts at 0 on entering FIGHT, filled by punches ([`punch_points`])
//!   and shouts, never decays; on reaching `energy_bar_size` it resets to 0 and counts a fill.
//! * Nothing is carried over between the bars or between rounds.

use crate::config::ArenaConfig;

/// Strong-shout modifier, 1..`shout_strong_max_mult`: 1x up to `shout_strong_ref_db` above the
/// noise floor (the detector's default margin), linear up to `shout_strong_max_mult` at
/// `shout_strong_full_db` and above (defaults 30 dB -> 1x, 65 dB -> 2x).
pub fn shout_modifier(cfg: &ArenaConfig, db_above_floor: f32) -> f32 {
    let span = (cfg.shout_strong_full_db - cfg.shout_strong_ref_db).max(0.01);
    let t = ((db_above_floor - cfg.shout_strong_ref_db) / span).clamp(0.0, 1.0);
    let t = if t.is_finite() { t } else { 0.0 };
    1.0 + t * (cfg.shout_strong_max_mult.max(1.0) - 1.0)
}

/// Points of one detected shout: points per shout-second x seconds x strong-shout modifier.
pub fn shout_points(cfg: &ArenaConfig, duration_sec: f32, db_above_floor: f32) -> f32 {
    if !duration_sec.is_finite() || duration_sec <= 0.0 {
        return 0.0;
    }
    cfg.shout_points_per_sec * duration_sec * shout_modifier(cfg, db_above_floor)
}

/// Strong-punch modifier, 1..`punch_strong_max_mult`: `clamp(power / punch_ref_power, 1, max)`.
pub fn punch_modifier(cfg: &ArenaConfig, power: f32) -> f32 {
    let r = if cfg.punch_ref_power > 0.0 { power / cfg.punch_ref_power } else { 1.0 };
    if r.is_finite() { r.clamp(1.0, cfg.punch_strong_max_mult.max(1.0)) } else { 1.0 }
}

/// Points of one punch: `punch_points` x [`punch_modifier`].
pub fn punch_points(cfg: &ArenaConfig, power: f32) -> f32 {
    cfg.punch_points * punch_modifier(cfg, power)
}

/// The awarded points as a 0..100 share of the strongest possible punch: what the LED punch
/// pulse renders (normal punch: 20, a punch at `punch_ref_power * max_mult` or harder: 100).
pub fn punch_pulse_intensity(cfg: &ArenaConfig, points: f32) -> f32 {
    let max = cfg.punch_points * cfg.punch_strong_max_mult.max(1.0);
    if max > 0.0 { (points / max * 100.0).clamp(0.0, 100.0) } else { 0.0 }
}

/// Float slack: 30 punches of 1000/30 points add up to 999.9998 in f32 and must still fill the bar.
const FULL_EPS: f32 = 0.01;

/// What a bar update did.
#[derive(Debug, Clone, Copy, PartialEq, Default)]
pub struct BarUpdate {
    /// Bar value after the update.
    pub value: f32,
    /// SHOUT bar: it is full now. FIGHT bar: it filled and was reset to 0.
    pub filled: bool,
    /// FIGHT bar only: how many times it has filled in this fight (counting this one).
    pub fills: u32,
}

/// Both bars. Values are points; the size comes from the live config on every call, so a tuned
/// `energy_bar_size` applies immediately (a smaller size clamps the current value).
#[derive(Debug, Clone, Default)]
pub struct Bars {
    shout: f32,
    fight: f32,
    fills: u32,
    /// Seconds since the last SHOUT-bar points were added (the drain waits `shout_drain_grace_sec`).
    quiet_sec: f32,
}

impl Bars {
    pub fn shout(&self) -> f32 {
        self.shout
    }
    pub fn fight(&self) -> f32 {
        self.fight
    }
    pub fn fills(&self) -> u32 {
        self.fills
    }

    /// Entering SHOUT: the SHOUT bar starts empty; the FIGHT bar is not kept either.
    pub fn enter_shout(&mut self) {
        *self = Bars::default();
    }

    /// Entering FIGHT: the FIGHT bar starts at 0 and the fill counter at 0. The SHOUT bar is
    /// not carried over.
    pub fn enter_fight(&mut self) {
        *self = Bars::default();
    }

    /// Any other state: both bars are gone.
    pub fn clear(&mut self) {
        *self = Bars::default();
    }

    /// Add points to the SHOUT bar (clamped to the size). `filled` once it is full.
    pub fn add_shout(&mut self, cfg: &ArenaConfig, points: f32) -> BarUpdate {
        let size = cfg.energy_bar_size.max(1.0);
        if points.is_finite() && points > 0.0 {
            self.shout += points;
        }
        if points.is_finite() && points > 0.0 {
            self.quiet_sec = 0.0;
        }
        self.shout = self.shout.min(size);
        BarUpdate { value: self.shout, filled: self.shout + FULL_EPS >= size, fills: 0 }
    }

    /// SHOUT bar decay over `dt_sec`: only once `shout_drain_grace_sec` of quiet has passed since the
    /// last shout points (no drain while shouting), then `energy_decay_per_sec`. A tick that crosses
    /// the end of the grace drains only its part after it. Returns the new value.
    pub fn decay_shout(&mut self, cfg: &ArenaConfig, dt_sec: f32) -> f32 {
        let grace = cfg.shout_drain_grace_sec.max(0.0);
        let before = self.quiet_sec;
        self.quiet_sec += dt_sec;
        let draining = (self.quiet_sec - grace.max(before)).clamp(0.0, dt_sec);
        self.shout = (self.shout - cfg.energy_decay_per_sec.max(0.0) * draining).max(0.0);
        self.shout
    }

    /// Add points to the FIGHT bar. On reaching the size it resets to 0 (the surplus is dropped:
    /// "reset to 0") and the fill counter goes up; `value` is then 0.
    pub fn add_fight(&mut self, cfg: &ArenaConfig, points: f32) -> BarUpdate {
        let size = cfg.energy_bar_size.max(1.0);
        if points.is_finite() && points > 0.0 {
            self.fight += points;
        }
        if self.fight + FULL_EPS >= size {
            self.fight = 0.0;
            self.fills += 1;
            return BarUpdate { value: 0.0, filled: true, fills: self.fills };
        }
        BarUpdate { value: self.fight, filled: false, fills: self.fills }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cfg() -> ArenaConfig {
        ArenaConfig::default()
    }

    #[test]
    fn shout_modifier_is_1x_at_the_reference_and_2x_at_full_loudness() {
        let c = cfg();
        assert_eq!(shout_modifier(&c, 10.0), 1.0, "below the reference");
        assert_eq!(shout_modifier(&c, 30.0), 1.0);
        assert!((shout_modifier(&c, 47.5) - 1.5).abs() < 1e-5, "linear in between");
        assert_eq!(shout_modifier(&c, 65.0), 2.0);
        assert_eq!(shout_modifier(&c, 120.0), 2.0, "clamped");
        assert_eq!(shout_modifier(&c, f32::NAN), 1.0);
    }

    #[test]
    fn shout_points_are_time_times_amplitude() {
        let c = cfg();
        assert_eq!(shout_points(&c, 1.0, 30.0), 100.0, "1 s normal = 100 points");
        assert_eq!(shout_points(&c, 1.0, 65.0), 200.0, "1 s loud = 200");
        assert!((shout_points(&c, 0.3, 30.0) - 30.0).abs() < 1e-4, "linear in time");
        assert_eq!(shout_points(&c, 0.0, 65.0), 0.0);
        assert_eq!(shout_points(&c, -1.0, 65.0), 0.0);
        let mut c2 = cfg();
        c2.shout_strong_max_mult = 3.0;
        assert_eq!(shout_points(&c2, 1.0, 65.0), 300.0, "tunable max");
    }

    #[test]
    fn about_10_s_of_normal_or_5_s_of_loud_shouting_fills_the_bar() {
        let c = cfg();
        let mut b = Bars::default();
        let mut full = false;
        for _ in 0..100 {
            full = b.add_shout(&c, shout_points(&c, 0.1, 30.0)).filled;
        }
        assert!(full, "10 s normal");
        let mut b = Bars::default();
        for _ in 0..49 {
            assert!(!b.add_shout(&c, shout_points(&c, 0.1, 65.0)).filled);
        }
        assert!(b.add_shout(&c, shout_points(&c, 0.1, 65.0)).filled, "5 s loud");
    }

    #[test]
    fn punch_modifier_clamps_between_1_and_the_max() {
        let c = cfg();
        assert_eq!(punch_modifier(&c, 0.0), 1.0);
        assert_eq!(punch_modifier(&c, 20.0), 1.0, "the reference power is a normal punch");
        assert_eq!(punch_modifier(&c, 50.0), 2.5, "linear");
        assert_eq!(punch_modifier(&c, 100.0), 5.0);
        assert_eq!(punch_modifier(&c, 400.0), 5.0, "clamped");
        assert_eq!(punch_modifier(&c, f32::NAN), 1.0);
        let mut c2 = cfg();
        c2.punch_ref_power = 0.0;
        assert_eq!(punch_modifier(&c2, 50.0), 1.0, "no division by zero");
    }

    #[test]
    fn thirty_normal_punches_fill_the_bar() {
        let c = cfg();
        let mut b = Bars::default();
        b.enter_fight();
        for i in 1..=29 {
            let u = b.add_fight(&c, punch_points(&c, 20.0));
            assert!(!u.filled, "punch {i}");
        }
        let u = b.add_fight(&c, punch_points(&c, 20.0));
        assert!(u.filled && u.fills == 1 && u.value == 0.0, "the 30th fills and resets: {u:?}");
        // 6 maximum punches fill it too.
        for _ in 0..5 {
            assert!(!b.add_fight(&c, punch_points(&c, 100.0)).filled);
        }
        assert!(b.add_fight(&c, punch_points(&c, 100.0)).filled);
        assert_eq!(b.fills(), 2);
    }

    #[test]
    fn punch_pulse_intensity_reflects_the_awarded_points() {
        let c = cfg();
        assert!((punch_pulse_intensity(&c, punch_points(&c, 20.0)) - 20.0).abs() < 1e-3);
        assert!((punch_pulse_intensity(&c, punch_points(&c, 60.0)) - 60.0).abs() < 1e-3);
        assert_eq!(punch_pulse_intensity(&c, punch_points(&c, 100.0)), 100.0);
        assert_eq!(punch_pulse_intensity(&c, 1e9), 100.0);
    }

    #[test]
    fn decay_applies_to_the_shout_bar_only() {
        let c = ArenaConfig { energy_decay_per_sec: 5.0, shout_drain_grace_sec: 0.0, ..cfg() };
        let mut b = Bars::default();
        b.add_shout(&c, 100.0);
        assert_eq!(b.decay_shout(&c, 10.0), 50.0, "5 pts/s for 10 s");
        assert_eq!(b.decay_shout(&c, 100.0), 0.0, "never below 0");
        // A full untouched bar empties in 200 s.
        b.add_shout(&c, 5000.0);
        assert_eq!(b.shout(), 1000.0);
        assert!((b.decay_shout(&c, 200.0)).abs() < 1e-3);

        // The FIGHT bar has no decay: decay_shout leaves it alone.
        b.enter_fight();
        b.add_fight(&c, 300.0);
        b.decay_shout(&c, 60.0);
        assert_eq!(b.fight(), 300.0);
    }

    #[test]
    fn fight_bar_resets_on_full_and_counts_fills() {
        let c = cfg();
        let mut b = Bars::default();
        b.enter_fight();
        assert_eq!(b.add_fight(&c, 600.0).fills, 0);
        let u = b.add_fight(&c, 600.0);
        assert!(u.filled);
        assert_eq!((u.fills, u.value, b.fight()), (1, 0.0, 0.0), "surplus is dropped");
        let u = b.add_fight(&c, 1000.0);
        assert_eq!(u.fills, 2, "n increments");
    }

    #[test]
    fn bars_are_not_carried_over() {
        let c = cfg();
        let mut b = Bars::default();
        b.enter_shout();
        b.add_shout(&c, 1000.0);
        b.enter_fight();
        assert_eq!((b.shout(), b.fight(), b.fills()), (0.0, 0.0, 0), "FIGHT starts from 0");
        b.add_fight(&c, 400.0);
        b.add_fight(&c, 1000.0);
        b.enter_shout();
        assert_eq!((b.shout(), b.fight(), b.fills()), (0.0, 0.0, 0), "next SHOUT starts empty");
        b.add_shout(&c, 50.0);
        b.clear();
        assert_eq!(b.shout(), 0.0);
    }

    #[test]
    fn a_tuned_bar_size_applies_at_once() {
        let mut c = cfg();
        let mut b = Bars::default();
        b.add_shout(&c, 800.0);
        c.energy_bar_size = 500.0;
        let u = b.add_shout(&c, 0.0);
        assert!(u.filled && u.value == 500.0, "shrinking clamps the bar and fills it");
    }

    /// Drain only in silence: nothing during the grace after the last shout points, then 200 pts/s
    /// (a full bar empties in 5 s); a new shout restarts the grace; mid-tick crossing drains only its later part.
    #[test]
    fn drain_waits_for_the_quiet_grace_then_empties_a_full_bar_in_5_s() {
        let c = cfg();
        assert_eq!((c.shout_drain_grace_sec, c.energy_decay_per_sec), (0.7, 200.0));
        let mut b = Bars::default();
        b.add_shout(&c, 1000.0);
        for _ in 0..6 {
            b.decay_shout(&c, 0.1);
        }
        assert!((b.shout() - 1000.0).abs() < 0.01, "grace 0.6 s: no drain, {}", b.shout());
        b.decay_shout(&c, 0.1); // 0.7 s: grace over exactly
        assert!((b.shout() - 1000.0).abs() < 0.01, "{}", b.shout());
        b.decay_shout(&c, 0.1);
        assert!((b.shout() - 980.0).abs() < 0.01, "{}", b.shout());
        let mut t = 0.0;
        while b.shout() > 0.0 && t < 10.0 {
            b.decay_shout(&c, 0.1);
            t += 0.1;
        }
        assert!((4.7..5.1).contains(&(t + 0.1)), "drained in {t} s after the grace");
        // shouting again restarts the grace
        b.add_shout(&c, 500.0);
        b.decay_shout(&c, 0.5);
        assert!((b.shout() - 500.0).abs() < 0.01);
        b.decay_shout(&c, 0.5); // crosses the grace end at 0.2 s into the tick: drains 0.3 s
        assert!((b.shout() - 440.0).abs() < 0.01, "{}", b.shout());
    }

    /// While shouting (points arriving more often than the grace) the bar never drains.
    #[test]
    fn no_drain_while_shouting() {
        let c = cfg();
        let mut b = Bars::default();
        b.add_shout(&c, 300.0);
        for _ in 0..50 {
            for _ in 0..4 {
                b.decay_shout(&c, 0.1); // 0.4 s between detections < 0.7 s grace
            }
            b.add_shout(&c, 0.0001);
        }
        assert!(b.shout() >= 300.0, "{}", b.shout());
    }
}
