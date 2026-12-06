//! Scoring math and the two energy bars (docs/GAME.md, Scoring and Fight).
//!
//! Pure and synchronous: the arena manager owns one [`Bars`] and feeds it events; nothing here
//! touches the event bus, so every rule is unit-testable.
//!
//! * SHOUT bar (`shout_bar_size` points): filled by shouts (`shout_points_per_sec` x shout seconds x [`shout_modifier`]),
//!   loses `energy_decay_per_sec` (only after `shout_drain_grace_sec` of silence), full starts the FIGHT.
//! * FIGHT bar: its own bar, starts at 0 on entering FIGHT, filled by punches ([`punch_points`])
//!   and shouts, never decays; on reaching its size (`fight_bar_size`, growing each round) it resets to 0 and counts a fill.
//! * Nothing is carried over between the bars or between rounds.

use crate::config::ArenaConfig;

/// Strong-shout modifier, 1..`shout_strong_max_mult`: 1x up to `shout_strong_ref_db` above the
/// noise floor (the detector's default margin), linear up to `shout_strong_max_mult` at
/// `shout_strong_full_db` and above (defaults 30 dB -> 1x, 65 dB -> 2x).
pub fn shout_modifier(cfg: &ArenaConfig, db_above_floor: f32) -> f32 {
    shout_scoring(cfg).modifier(db_above_floor)
}

/// The numbers behind [`shout_modifier`], shared with the LED renderer (the SHOUT look's flying white head uses the same multiplier).
pub fn shout_scoring(cfg: &ArenaConfig) -> shadow_warrior_led::ShoutScoring {
    shadow_warrior_led::ShoutScoring { ref_db: cfg.shout_strong_ref_db, full_db: cfg.shout_strong_full_db, max_mult: cfg.shout_strong_max_mult }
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

/// SHOUT bar fill curve (Yarden 5.12): the gain on shout points at bar level `x` (0..1) falls linearly from
/// `1 + k` on an empty bar to `1 - k` on a full one, `k = energy_curve` (0..0.8). Applied after the loudness modifier.
/// From `energy_top_from` of the bar on the gain is divided by `energy_top_cost` (Yarden 6.12: the last stretch costs more).
pub fn energy_curve_gain(cfg: &ArenaConfig, x: f32) -> f32 {
    let k = if cfg.energy_curve.is_finite() { cfg.energy_curve.clamp(0.0, 0.8) } else { 0.0 };
    let x = x.clamp(0.0, 1.0);
    let gain = 1.0 + k - 2.0 * k * x;
    if x >= top_from(cfg) { gain / top_cost(cfg) } else { gain }
}

/// `energy_top_from`, clamped to 0.5..1 (not finite = 1, no top segment).
fn top_from(cfg: &ArenaConfig) -> f32 {
    if cfg.energy_top_from.is_finite() { cfg.energy_top_from.clamp(0.5, 1.0) } else { 1.0 }
}

/// `energy_top_cost`, clamped to 1..10 (not finite = 1).
fn top_cost(cfg: &ArenaConfig) -> f32 {
    if cfg.energy_top_cost.is_finite() { cfg.energy_top_cost.clamp(1.0, 10.0) } else { 1.0 }
}

/// dB above the floor at which talk fills at the full `talk_points_per_sec` rate (the detector's normal shout margin).
pub const TALK_FULL_DB: f32 = 30.0;

/// Talk fill (Yarden 5.12): points for `dt_sec` of voice at `db_above_floor`. 0 below `talk_fill_min_db`, rising
/// linearly to `talk_points_per_sec` at [`TALK_FULL_DB`] (and no further). Not shaped by the energy curve.
pub fn talk_points(cfg: &ArenaConfig, dt_sec: f32, db_above_floor: f32) -> f32 {
    if !(dt_sec > 0.0) || !db_above_floor.is_finite() || db_above_floor < cfg.talk_fill_min_db {
        return 0.0;
    }
    let span = (TALK_FULL_DB - cfg.talk_fill_min_db).max(1.0);
    let scale = ((db_above_floor - cfg.talk_fill_min_db) / span).clamp(0.0, 1.0);
    cfg.talk_points_per_sec.max(0.0) * scale * dt_sec
}

/// Timing mechanic (Yarden 5.12): after each punch a light segment falls down the strip in
/// `timing_fall_sec`. A punch landing `since_last` seconds after the previous one gets a bonus when that is
/// within `timing_window_sec` of the fall time: `timing_max_mult` at the exact moment, linear down to 1 at
/// the edge of the window. The first punch of a fight (`None`) and anything outside the window: 1.
pub fn timing_multiplier(cfg: &ArenaConfig, since_last: Option<f32>) -> f32 {
    let Some(since) = since_last.filter(|s| s.is_finite()) else { return 1.0 };
    let window = cfg.timing_window_sec.max(0.0);
    let off = (since - cfg.timing_fall_sec).abs();
    if window <= 0.0 || off >= window {
        return 1.0;
    }
    1.0 + (cfg.timing_max_mult.max(1.0) - 1.0) * (1.0 - off / window)
}

/// What one punch is worth once the timing bonus is in.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ScoredPunch {
    pub points: f32,
    /// Awarded points as a 0..100 share of the strongest punch (what the LEDs flash with).
    pub intensity: f32,
    /// The punch is strong (`power >= strong_punch_power`), judged on the raw power: the bonus never changes it.
    pub strong: bool,
    /// The multiplier that applied (1 = none).
    pub timing: f32,
    /// How festive it looks on the strip, 0..1 ([`punch_festivity`]).
    pub festive: f32,
}

/// Points and intensity of a punch with the timing multiplier `timing`. The bonus strengthens the punch's score
/// and flash but never makes a weak punch count or look strong: below `strong_punch_power` the boosted points
/// stop at those of a punch just under it (so the LED intensity stays below the strong tier too).
pub fn score_punch(cfg: &ArenaConfig, power: f32, timing: f32) -> ScoredPunch {
    let base = punch_points(cfg, power);
    let timing = if timing.is_finite() { timing.max(1.0) } else { 1.0 };
    let strong = power.is_finite() && power >= cfg.strong_punch_power;
    let boosted = base * timing;
    let points = if strong { boosted } else { boosted.min(punch_points(cfg, cfg.strong_punch_power - 0.01).max(base)) };
    ScoredPunch { points, intensity: punch_pulse_intensity(cfg, points), strong, timing, festive: punch_festivity(cfg, power) }
}

/// How festive a punch looks, 0..1 (docs/GAME.md "Festive punch"; the simulator's `punchFestivity`): 0 up to
/// `festive_from_power`, rising linearly to 1 at `strong_punch_power`, 1 from there. Raw power, like the strong flag.
pub fn punch_festivity(cfg: &ArenaConfig, power: f32) -> f32 {
    if !power.is_finite() {
        return 0.0;
    }
    let (from, strong) = (cfg.festive_from_power, cfg.strong_punch_power);
    if power >= strong {
        1.0
    } else if power <= from || from >= strong {
        0.0
    } else {
        (power - from) / (strong - from)
    }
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
/// `shout_bar_size` / `fight_bar_size` applies immediately (a smaller size clamps the current value).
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
        let size = cfg.shout_bar_size.max(1.0);
        if points.is_finite() && points > 0.0 {
            self.shout += points * energy_curve_gain(cfg, self.shout / size);
            self.quiet_sec = 0.0;
        }
        self.shout = self.shout.min(size);
        BarUpdate { value: self.shout, filled: self.shout + FULL_EPS >= size, fills: 0 }
    }

    /// Talk fill: `points` from [`talk_points`] while the voice is in the talk band (>= `talk_fill_min_db`). Only up to
    /// `talk_fill_cap` of the bar, with no curve gain; while the bar is at or below the cap, talk also resets the
    /// drain grace so continuous talk holds it there. Above the cap (after shouts) it does nothing.
    pub fn add_talk(&mut self, cfg: &ArenaConfig, points: f32) -> BarUpdate {
        let size = cfg.shout_bar_size.max(1.0);
        let cap = cfg.talk_fill_cap.clamp(0.0, 1.0) * size;
        if self.shout <= cap {
            if points.is_finite() && points > 0.0 {
                self.shout = (self.shout + points).min(cap);
            }
            if cap > 0.0 {
                self.quiet_sec = 0.0;
            }
        }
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
        let size = self.fight_size(cfg);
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

    /// The round of this fight (1 until the FIGHT bar first fills; each fill is a knock-out and starts the next).
    pub fn round(&self) -> u32 {
        self.fills + 1
    }

    /// FIGHT bar size this round (rounds get harder, docs/GAME.md "Rounds"): `fight_bar_size x (1 + round_hp_growth)^(round - 1)`.
    pub fn fight_size(&self, cfg: &ArenaConfig) -> f32 {
        let g = if cfg.round_hp_growth.is_finite() { cfg.round_hp_growth.max(0.0) } else { 0.0 };
        (cfg.fight_bar_size.max(1.0) * (1.0 + g).powi(self.fills.min(64) as i32)).min(1.0e9)
    }

    /// The FIGHT bar drains `fight_decay_per_sec` points per second from round 1, plus from round 2 the shadow heals
    /// `(round - 1) x round_regen_per_sec` points per second,
    /// but only once more than [`REGEN_AFTER_SEC`] have passed since the last punch (`since_punch_sec` at the end of this
    /// `dt_sec` tick; `None` = no punch yet this round counts as long ago). Returns the new value.
    pub fn regen_fight(&mut self, cfg: &ArenaConfig, dt_sec: f32, since_punch_sec: Option<f32>) -> f32 {
        let rate = cfg.fight_decay_per_sec.max(0.0) + cfg.round_regen_per_sec.max(0.0) * self.fills as f32;
        if !(rate > 0.0) || !(dt_sec > 0.0) {
            return self.fight;
        }
        let since = since_punch_sec.unwrap_or(f32::INFINITY);
        let healing = (since - REGEN_AFTER_SEC).clamp(0.0, dt_sec);
        self.fight = (self.fight - rate * healing).max(0.0);
        self.fight
    }
}

/// Rounds: the shadow heals only after this many seconds without a punch (the simulator's 1 s).
pub const REGEN_AFTER_SEC: f32 = 1.0;

/// SHOUT difficulty: seconds of continuous shouting at loudness multiplier `mult` (1 = a normal shout,
/// `shout_strong_max_mult` = the loudest) to fill the SHOUT bar from empty, by the engine's rule ([`Bars::add_shout`]:
/// `d(bar)/dt = shout_points_per_sec x mult x` [`energy_curve_gain`]). Closed form: the gain is linear in the bar level
/// below the top segment and divided by its cost above, so the time is `size / (pps x mult) x` the integral of
/// `1 / gain`. Without drain (shouting never pauses), without talk fill. `None` when shouting adds nothing.
pub fn shout_fill_secs(cfg: &ArenaConfig, mult: f32) -> Option<f32> {
    let rate = cfg.shout_points_per_sec * mult;
    if !(rate > 0.0) || !rate.is_finite() {
        return None;
    }
    let k = if cfg.energy_curve.is_finite() { cfg.energy_curve.clamp(0.0, 0.8) } else { 0.0 } as f64;
    // integral of 1 / (1 + k - 2 k x) from a to b
    let inv = |a: f64, b: f64| if k < 1e-6 { b - a } else { ((1.0 + k - 2.0 * k * a) / (1.0 + k - 2.0 * k * b)).ln() / (2.0 * k) };
    let from = top_from(cfg) as f64;
    let levels = inv(0.0, from) + top_cost(cfg) as f64 * inv(from, 1.0);
    Some((cfg.shout_bar_size.max(1.0) as f64 / rate as f64 * levels) as f32)
}

/// FIGHT difficulty: punches to fill the FIGHT bar in `round` (1, 2, ...) at punch modifier `mult` (1 = a normal punch,
/// `punch_strong_max_mult` = the hardest), no timing bonus and no healing or decay. `None` when a punch adds nothing.
pub fn punches_per_round(cfg: &ArenaConfig, round: u32, mult: f32) -> Option<u32> {
    let pts = cfg.punch_points * mult;
    if !(pts > 0.0) || !pts.is_finite() {
        return None;
    }
    let bars = Bars { fills: round.saturating_sub(1), ..Bars::default() };
    Some(((bars.fight_size(cfg) - FULL_EPS) / pts).ceil().max(1.0) as u32)
}

/// The dashboard's difficulty readouts (docs/GAME.md "Difficulty"), keyed by tuning group: `shout_difficulty` (seconds of
/// continuous normal / loudest shouting to fill) and `fight_difficulty` (normal / strong punches in rounds 1 to 3).
pub fn difficulty_readouts(cfg: &ArenaConfig) -> serde_json::Map<String, serde_json::Value> {
    use serde_json::json;
    let loud = cfg.shout_strong_max_mult.max(1.0);
    let (normal, loudest) = (shout_fill_secs(cfg, 1.0), shout_fill_secs(cfg, loud));
    let secs = |s: Option<f32>| s.map_or("never".to_string(), |s| format!("{s:.1} s"));
    let shout_text = format!("≈ {} of continuous normal shouting to fill ({} at the loudest)", secs(normal), secs(loudest));
    let strong = cfg.punch_strong_max_mult.max(1.0);
    let rounds: Vec<(Option<u32>, Option<u32>)> = (1..=3).map(|r| (punches_per_round(cfg, r, 1.0), punches_per_round(cfg, r, strong))).collect();
    let n = |p: Option<u32>| p.map_or("never".to_string(), |p| p.to_string());
    let fight_text = format!(
        "≈ {} normal / {} strong punches per round (round 2: {} / {}, round 3: {} / {})",
        n(rounds[0].0), n(rounds[0].1), n(rounds[1].0), n(rounds[1].1), n(rounds[2].0), n(rounds[2].1)
    );
    let mut m = serde_json::Map::new();
    m.insert("shout_difficulty".into(), json!({ "text": shout_text, "normal_sec": normal, "loudest_sec": loudest }));
    m.insert("fight_difficulty".into(), json!({ "text": fight_text,
        "normal_punches": rounds.iter().map(|r| r.0).collect::<Vec<_>>(), "strong_punches": rounds.iter().map(|r| r.1).collect::<Vec<_>>() }));
    m
}

#[cfg(test)]
mod tests {

    /// `fight_decay_per_sec`: the FIGHT bar drains from round 1, after the same 1 s without a punch, and adds to the
    /// round healing from round 2. Off (0) by default.
    #[test]
    fn fight_decay_drains_from_round_1_and_stacks_with_the_round_healing() {
        let c = ArenaConfig { fight_decay_per_sec: 50.0, ..ArenaConfig::default() };
        let mut b = Bars::default();
        b.enter_fight();
        b.add_fight(&c, 500.0);
        assert_eq!(b.regen_fight(&c, 1.0, Some(0.5)), 500.0, "no decay within 1 s of a punch");
        let v = b.regen_fight(&c, 1.0, Some(3.0));
        assert!((v - 450.0).abs() < 1e-3, "round 1 decays 50 pts/s: {v}");
        let v = b.regen_fight(&c, 0.5, Some(1.2));
        assert!((v - (450.0 - 50.0 * 0.2)).abs() < 1e-3, "only the part after 1 s decays: {v}");
        assert_eq!(b.regen_fight(&c, 100.0, None), 0.0, "never below 0");
        assert!(b.add_fight(&c, 1000.0).filled);
        b.add_fight(&c, 500.0);
        let v = b.regen_fight(&c, 1.0, Some(9.0));
        assert!((v - (500.0 - (50.0 + 4.4))).abs() < 1e-3, "round 2: decay plus healing: {v}");
        let off = ArenaConfig::default();
        assert_eq!(off.fight_decay_per_sec, 0.0);
    }

    /// docs/GAME.md "Festive punch": 0 to 40, linear to 1 at 75, 1 above; the simulator's punchFestivity.
    #[test]
    fn festivity_ramps_from_40_to_the_strong_power() {
        let c = ArenaConfig::default();
        let f = |p: f32| punch_festivity(&c, p);
        assert_eq!((f(0.0), f(40.0), f(75.0), f(100.0), f(f32::NAN)), (0.0, 0.0, 1.0, 1.0, 0.0));
        assert!((f(57.5) - 0.5).abs() < 1e-6);
        assert_eq!(score_punch(&c, 57.5, 1.5).festive, 0.5, "raw power: the timing bonus does not count");
        let off = ArenaConfig { festive_from_power: 75.0, ..c };
        assert_eq!(punch_festivity(&off, 74.0), 0.0, "from = strong: no ramp");
    }
    use super::*;

    /// Rounds get harder: round 2 needs 1.3x the points of round 1, round 3 1.69x; round 1 never heals, round 2 heals
    /// 4.4 pts/s and round 3 8.8 pts/s, only after 1 s without a punch.
    #[test]
    fn rounds_grow_the_fight_bar_and_heal_from_round_2() {
        let c = ArenaConfig::default();
        let mut b = Bars::default();
        b.enter_fight();
        assert_eq!((b.round(), b.fight_size(&c)), (1, 1000.0));
        b.add_fight(&c, 500.0);
        assert_eq!(b.regen_fight(&c, 1.0, Some(5.0)), 500.0, "round 1 never heals");
        assert!(b.add_fight(&c, 500.0).filled);
        assert_eq!(b.round(), 2);
        assert!((b.fight_size(&c) - 1300.0).abs() < 0.01);
        let u = b.add_fight(&c, 1000.0);
        assert!(!u.filled && u.value == 1000.0, "1000 points no longer fill round 2");
        assert_eq!(b.regen_fight(&c, 0.5, Some(0.8)), 1000.0, "no healing within 1 s of a punch");
        let v = b.regen_fight(&c, 0.5, Some(1.2));
        assert!((v - (1000.0 - 4.4 * 0.2)).abs() < 1e-3, "only the part after 1 s heals: {v}");
        let v = b.regen_fight(&c, 1.0, None);
        assert!((v - (1000.0 - 4.4 * 1.2)).abs() < 1e-3, "{v}");
        assert!(b.add_fight(&c, 400.0).filled);
        assert_eq!(b.round(), 3);
        assert!((b.fight_size(&c) - 1690.0).abs() < 0.05);
        b.add_fight(&c, 100.0);
        assert!((b.regen_fight(&c, 1.0, Some(10.0)) - (100.0 - 8.8)).abs() < 1e-3, "round 3 heals twice as fast");
        assert_eq!(b.regen_fight(&c, 100.0, None), 0.0, "never below 0");
        let flat = ArenaConfig { round_hp_growth: 0.0, round_regen_per_sec: 0.0, ..c };
        assert_eq!(b.fight_size(&flat), 1000.0);
        assert_eq!(b.regen_fight(&flat, 1.0, None), 0.0);
    }

    /// Linear SHOUT fill (the older tests count exact points); the curve and the top segment have their own tests.
    fn cfg() -> ArenaConfig {
        ArenaConfig { energy_curve: 0.0, energy_top_cost: 1.0, round_hp_growth: 0.0, ..ArenaConfig::default() }
    }

    /// Seconds of continuous normal shouting from bar level `lo` to `hi` (0..1).
    fn shout_secs(c: &ArenaConfig, lo: f32, hi: f32) -> f32 {
        let mut b = Bars::default();
        let (mut t, mut at_lo) = (0.0f32, None);
        while b.shout() < hi * c.shout_bar_size {
            if at_lo.is_none() && b.shout() >= lo * c.shout_bar_size { at_lo = Some(t); }
            b.add_shout(c, shout_points(c, 0.01, 30.0));
            t += 0.01;
        }
        t - at_lo.unwrap_or(0.0)
    }

    /// Seconds the engine's own fill step ([`Bars::add_shout`] every 10 ms, the way the detector feeds it) takes to report
    /// the SHOUT bar full at loudness multiplier `mult`.
    fn engine_fill_secs(c: &ArenaConfig, mult: f32) -> f32 {
        let mut b = Bars::default();
        let mut t = 0.0f64;
        while !b.add_shout(c, c.shout_points_per_sec * 0.01 * mult).filled {
            t += 0.01;
            assert!(t < 1e4, "never fills");
        }
        (t + 0.01) as f32
    }

    /// The dashboard's "SHOUT difficulty" readout is the engine's fill time: the closed form against the stepped bar, at
    /// the defaults, top cost 1 and 2, curve 0, a big bar, the loudest multiplier and odd mixes.
    #[test]
    fn shout_fill_secs_matches_the_engine_fill_step() {
        let d = ArenaConfig::default();
        let cases = [
            d.clone(),
            ArenaConfig { energy_top_cost: 1.0, ..d.clone() },
            ArenaConfig { energy_top_cost: 2.0, ..d.clone() },
            ArenaConfig { energy_curve: 0.0, ..d.clone() },
            ArenaConfig { shout_bar_size: 2500.0, energy_curve: 0.8, energy_top_from: 0.5, energy_top_cost: 10.0, ..d.clone() },
            ArenaConfig { shout_points_per_sec: 37.0, energy_curve: 0.2, energy_top_from: 1.0, ..d.clone() },
        ];
        for c in &cases {
            for mult in [1.0, c.shout_strong_max_mult] {
                let (want, got) = (engine_fill_secs(c, mult), shout_fill_secs(c, mult).unwrap());
                assert!((got - want).abs() <= 0.02 + 0.002 * want, "{got:.3} s vs engine {want:.3} s ({mult}x) {c:?}");
            }
        }
        assert_eq!(shout_fill_secs(&ArenaConfig { shout_points_per_sec: 0.0, ..d }, 1.0), None);
    }

    /// FIGHT readout: punches per round against the engine's `add_fight`, rounds 1-3, normal and strong.
    #[test]
    fn punches_per_round_matches_add_fight() {
        let d = ArenaConfig::default();
        for c in [d.clone(), ArenaConfig { fight_bar_size: 1700.0, punch_points: 41.0, round_hp_growth: 0.55, ..d.clone() }] {
            let mut b = Bars::default();
            b.enter_fight();
            for round in 1..=3 {
                for mult in [1.0, c.punch_strong_max_mult] {
                    let mut probe = b.clone();
                    let mut n = 1;
                    while !probe.add_fight(&c, c.punch_points * mult).filled { n += 1; }
                    assert_eq!(punches_per_round(&c, round, mult), Some(n), "round {round} {mult}x");
                }
                while !b.add_fight(&c, c.punch_points).filled {}
            }
        }
        // the defaults: 30 normal / 6 strong punches in round 1
        assert_eq!((punches_per_round(&d, 1, 1.0), punches_per_round(&d, 1, 5.0)), (Some(30), Some(6)));
        let r = difficulty_readouts(&d);
        // the same texts simulator/web/test/scoring.mjs pins for scoring.js difficultyText
        assert_eq!(r["shout_difficulty"]["text"], "≈ 19.9 s of continuous normal shouting to fill (10.0 s at the loudest)");
        assert_eq!(r["fight_difficulty"]["text"], "≈ 30 normal / 6 strong punches per round (round 2: 39 / 8, round 3: 51 / 11)");
    }

    /// The two stages have their own sizes: a bigger FIGHT bar leaves the SHOUT fill alone and the other way round.
    #[test]
    fn shout_and_fight_bar_sizes_are_separate() {
        let c = ArenaConfig { shout_bar_size: 500.0, fight_bar_size: 2000.0, round_hp_growth: 0.0, ..cfg() };
        let mut b = Bars::default();
        assert!(b.add_shout(&c, 500.0).filled);
        b.enter_fight();
        assert!(!b.add_fight(&c, 1999.0).filled);
        assert!(b.add_fight(&c, 1.0).filled);
        assert_eq!(b.fight_size(&c), 2000.0);
    }

    /// Yarden 6.12: the last stretch costs more. From `energy_top_from` the points count 1 / `energy_top_cost`: with the
    /// defaults (0.9, 7.5) the last 10 % takes 7.5 times as long, the bar below it is unchanged, cost 1 is the old bar.
    #[test]
    fn the_top_segment_costs_more_points_and_nothing_below_it_changes() {
        let d = ArenaConfig::default();
        assert_eq!((d.energy_top_from, d.energy_top_cost), (0.9, 7.5));
        let off = ArenaConfig { energy_top_cost: 1.0, ..d.clone() };
        let (below_on, below_off) = (shout_secs(&d, 0.0, 0.89), shout_secs(&off, 0.0, 0.89));
        assert!((below_on - below_off).abs() < 0.02, "below the top: {below_on} vs {below_off}");
        let (top_on, top_off) = (shout_secs(&d, 0.9, 1.0 - 1e-4), shout_secs(&off, 0.9, 1.0 - 1e-4));
        assert!((top_on / top_off - 7.5).abs() < 0.1, "top 10 %: {top_on:.2} s vs {top_off:.2} s");
        let total = shout_secs(&d, 0.0, 1.0 - 1e-4);
        assert!((19.0..20.8).contains(&total), "a whole bar of normal shouting: {total:.2} s");
        assert_eq!(energy_curve_gain(&d, 0.95), (1.35 - 0.7 * 0.95) / 7.5);
        // the knobs are clamped, and not-finite values switch the top segment off
        for (from, cost, want) in [(0.2, 3.0, 0.5), (0.9, 50.0, 0.9), (f32::NAN, 3.0, 1.0)] {
            let c = ArenaConfig { energy_curve: 0.0, energy_top_from: from, energy_top_cost: cost, ..d.clone() };
            assert_eq!(top_from(&c), want);
            assert!(energy_curve_gain(&c, 0.99) >= 0.1, "{from} {cost}");
        }
        let c = ArenaConfig { energy_top_cost: f32::INFINITY, ..d.clone() };
        assert_eq!(energy_curve_gain(&c, 0.95), 1.35 - 0.7 * 0.95);
        // talk fill is not shaped by it (it stops at its cap, far below the top)
        let mut b = Bars::default();
        b.add_talk(&d, 50.0);
        assert_eq!(b.shout(), 50.0);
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
    fn the_leds_get_the_same_multiplier_as_the_points() {
        let mut c = cfg();
        c.shout_strong_max_mult = 3.0;
        c.shout_strong_ref_db = 25.0;
        for db in [-3.0, 25.0, 30.0, 47.5, 65.0, 80.0, f32::NAN] {
            assert_eq!(shout_scoring(&c).modifier(db).to_bits(), shout_modifier(&c, db).to_bits(), "{db} dB");
        }
        let mut live = shadow_warrior_led::LiveInputs::default();
        live.set_shout_scoring(shout_scoring(&c));
        live.on_shout_level(0.8, 65.0);
        let f = live.frame(0.03);
        assert_eq!((f.shout_mult, f.shout_max_mult), (3.0, 3.0), "the renderer's inputs carry the arena's numbers");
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
    fn the_curve_fills_the_start_faster_than_the_end_and_the_total_stays_about_ten_seconds() {
        let c = ArenaConfig { energy_curve: 0.35, ..cfg() };
        let t_for = |lo: f32, hi: f32| shout_secs(&c, lo, hi);
        let (first, last) = (t_for(0.0, 0.25), t_for(0.75, 1.0));
        assert!(first < last * 0.6, "first quarter {first:.2} s, last quarter {last:.2} s");
        let total = t_for(0.0, 1.0 - 1e-4);
        assert!((9.5..11.0).contains(&total), "average shout fills the bar in about 10 s: {total:.2}");
        let flat = ArenaConfig { energy_curve: 0.0, ..cfg() };
        let mut b = Bars::default();
        b.add_shout(&flat, 100.0);
        assert_eq!(b.shout(), 100.0, "0 = linear");
        assert_eq!(energy_curve_gain(&c, 0.0), 1.35);
        assert!((energy_curve_gain(&c, 1.0) - 0.65).abs() < 1e-6);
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
    fn timing_bonus_is_graded_in_the_window_and_one_outside() {
        let c = cfg();
        assert_eq!(timing_multiplier(&c, None), 1.0, "first punch");
        assert_eq!(timing_multiplier(&c, Some(1.0)), 1.5, "exactly on time");
        assert!((timing_multiplier(&c, Some(1.1)) - 1.25).abs() < 1e-5, "halfway to the edge");
        assert!((timing_multiplier(&c, Some(0.9)) - 1.25).abs() < 1e-5, "early is as good as late");
        assert_eq!(timing_multiplier(&c, Some(1.2)), 1.0, "at the window edge");
        assert_eq!(timing_multiplier(&c, Some(0.3)), 1.0, "a quick follow-up");
        assert_eq!(timing_multiplier(&c, Some(5.0)), 1.0, "a late one");
        assert_eq!(timing_multiplier(&c, Some(f32::NAN)), 1.0);
        let c2 = ArenaConfig { timing_max_mult: 1.0, ..cfg() };
        assert_eq!(timing_multiplier(&c2, Some(1.0)), 1.0, "tunable off");
    }

    #[test]
    fn the_timing_bonus_never_makes_a_weak_punch_strong() {
        let c = cfg();
        for power in [5.0, 20.0, 40.0, 60.0, 70.0, 74.9] {
            for m in [1.0, 1.25, 1.5, 3.0] {
                let s = score_punch(&c, power, m);
                assert!(!s.strong, "power {power} x{m}");
                assert!(s.intensity < c.strong_punch_power, "intensity {} for power {power} x{m}", s.intensity);
                assert!(s.points >= punch_points(&c, power) - 1e-4, "never less than without the bonus");
            }
        }
        let weak = score_punch(&c, 40.0, 1.5);
        assert!((weak.points / punch_points(&c, 40.0) - 1.5).abs() < 1e-4, "a weak punch still gets the full 1.5: {weak:?}");
        let near = score_punch(&c, 74.0, 1.5);
        assert!(near.intensity < 75.0 && near.points <= punch_points(&c, 74.99) + 1e-3, "capped just under the strong tier: {near:?}");
        // strong punches take the whole bonus
        let strong = score_punch(&c, 80.0, 1.5);
        assert!(strong.strong && (strong.points / punch_points(&c, 80.0) - 1.5).abs() < 1e-4);
        assert!(score_punch(&c, 75.0, 1.0).strong && !score_punch(&c, 74.99, 1.0).strong);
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
        c.shout_bar_size = 500.0;
        c.fight_bar_size = 500.0;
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

    // ---- talk fill (Yarden 5.12)
    #[test]
    fn talk_points_scale_linearly_from_the_start_level_to_30_db() {
        let c = cfg();
        assert_eq!(talk_points(&c, 1.0, 15.0), 0.0, "below the start level: nothing");
        assert_eq!(talk_points(&c, 1.0, 20.0), 0.0);
        assert!((talk_points(&c, 1.0, 25.0) - 10.0).abs() < 1e-4, "halfway: half the rate");
        assert!((talk_points(&c, 3.0, 30.0) - 60.0).abs() < 1e-3, "30 dB x 3 s = 6 % of a 1000 bar");
        assert!((talk_points(&c, 3.0, 34.0) - 60.0).abs() < 1e-3, "no faster above 30 dB");
        assert_eq!(talk_points(&c, 1.0, f32::NAN), 0.0);
    }

    #[test]
    fn talk_stops_at_the_cap_holds_the_bar_and_leaves_shouts_alone() {
        let c = ArenaConfig { energy_decay_per_sec: 200.0, ..cfg() };
        let mut b = Bars::default();
        for _ in 0..100 {
            b.add_talk(&c, 10.0);
        }
        assert_eq!(b.shout(), 150.0, "capped at 15 % of 1000");
        // talk holds the bar at the cap against the drain (grace is reset by every talk step)
        for _ in 0..50 {
            b.decay_shout(&c, 0.1);
            b.add_talk(&c, 2.0);
        }
        assert!(b.shout() >= 149.0, "held at the cap: {}", b.shout());
        // a shout lifts it above the cap as before; talk then adds nothing and does not hold it
        b.add_shout(&c, 100.0);
        let high = b.shout();
        assert!(high > 150.0);
        b.add_talk(&c, 50.0);
        assert_eq!(b.shout(), high, "above the cap talk changes nothing");
        for _ in 0..20 {
            b.decay_shout(&c, 0.1);
            b.add_talk(&c, 0.0);
        }
        assert!(b.shout() < high, "and the drain still runs above the cap");
    }

    #[test]
    fn talk_cap_zero_turns_it_off() {
        let c = ArenaConfig { talk_fill_cap: 0.0, ..cfg() };
        let mut b = Bars::default();
        b.add_talk(&c, 50.0);
        assert_eq!(b.shout(), 0.0);
    }

    // ------------------------------------------------------------ edge cases (independent verification, 5.12)

    /// Whatever the round tunables (negative, zero, NaN, infinite, huge) and whatever points arrive (NaN, negative,
    /// infinite), the FIGHT bar stays finite, never below 0 and always under its round's size; the size stays finite and
    /// positive; healing never adds points.
    #[test]
    fn the_fight_bar_stays_in_range_whatever_the_round_config() {
        let weird = [-5.0, 0.0, 0.3, 4.4, 1.0e6, f32::NAN, f32::INFINITY];
        let points = [33.3, 500.0, 1.0e7, -40.0, f32::NAN, f32::INFINITY, 0.0];
        for &bar in &[0.0, -10.0, 1.0, 1000.0, f32::NAN] {
            for &growth in &weird {
                for &regen in &weird {
                    let c = ArenaConfig { fight_bar_size: bar, round_hp_growth: growth, round_regen_per_sec: regen, ..ArenaConfig::default() };
                    let mut b = Bars::default();
                    b.enter_fight();
                    for (k, &p) in points.iter().cycle().take(60).enumerate() {
                        let before = b.fight();
                        let u = b.add_fight(&c, p);
                        let size = b.fight_size(&c);
                        assert!(size.is_finite() && size >= 1.0, "size {size} (bar {bar} growth {growth})");
                        assert!(u.value.is_finite() && u.value >= 0.0 && u.value < size, "value {} of {size} after +{p} (bar {bar} growth {growth} regen {regen})", u.value);
                        let healed = b.regen_fight(&c, 0.25, if k % 3 == 0 { None } else { Some(k as f32) });
                        assert!(healed.is_finite() && healed >= 0.0 && healed <= u.value, "healing {before}->{} -> {healed} (regen {regen})", u.value);
                    }
                }
            }
        }
    }

    /// Festivity is always in 0..1 for finite tunables in any order (festive_from at, above or below strong, negative),
    /// and it never lifts a punch to strong.
    #[test]
    fn festivity_is_bounded_for_any_finite_tunables() {
        for &from in &[-50.0, 0.0, 40.0, 74.99, 75.0, 90.0, 200.0] {
            for &strong in &[-10.0, 0.0, 40.0, 75.0, 100.0] {
                let c = ArenaConfig { festive_from_power: from, strong_punch_power: strong, ..ArenaConfig::default() };
                for &p in &[-100.0, 0.0, 39.9, 40.0, 40.1, 57.5, 74.9, 75.0, 75.1, 100.0, 1.0e9, f32::NAN, f32::INFINITY] {
                    let f = punch_festivity(&c, p);
                    assert!((0.0..=1.0).contains(&f), "from {from} strong {strong} power {p}: {f}");
                    let s = score_punch(&c, p, 1.5);
                    assert_eq!(s.festive, f);
                    if p.is_finite() && p >= strong {
                        assert_eq!(f, 1.0, "strong is full festivity");
                    }
                }
            }
        }
        let c = ArenaConfig::default();
        assert_eq!(punch_festivity(&c, 40.0), 0.0, "exactly 40: not yet");
        assert!(punch_festivity(&c, 40.01) > 0.0);
        assert!(punch_festivity(&c, 74.999) < 1.0 && !score_punch(&c, 74.999, 1.5).strong, "just under strong: festive, never strong");
        assert_eq!(punch_festivity(&c, f32::INFINITY), 0.0, "infinite power is no punch at all");
    }
}

