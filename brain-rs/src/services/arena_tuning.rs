//! Live tuning of the game scoring and timing (the `arena` config section) from the dashboard
//! (`/api/arena/tuning*`).
//!
//! [`PARAMS`] is the parameter table; the machinery is services/tuning.rs. The arena manager keeps
//! the live config in one `Arc<RwLock<ArenaConfig>>` that every scoring step re-reads, so a change
//! applies to the next shout, punch or tick. The only writer of the stored section is the
//! ConfigStore, through `tuning::save_into_json`.

use crate::config::ArenaConfig;
use crate::services::tuning::{param, Param, Tunable};

/// All live-tunable keys, in UI order.
static PARAMS: &[Param<ArenaConfig>] = &[
    param!(f32, shout_bar_size, "shout_difficulty", "SHOUT bar size", 100.0, 10000.0, 50.0, "pts",
        "points the SHOUT bar needs to fill and start the fight (the readout below shows the seconds of shouting this takes)"),
    param!(f32, shout_points_per_sec, "shout_difficulty", "Points per shout-second", 0.0, 1000.0, 5.0, "pts/s",
        "points for each second of detected shouting at normal loudness (before the fill curve and the top segment)"),
    param!(f32, energy_curve, "shout_difficulty", "SHOUT bar fill curve", 0.0, 0.8, 0.05, "",
        "shout points count 1+k on an empty SHOUT bar, falling linearly to 1-k on a full one: it fills fast at first and slower at the end (0 = linear)"),
    param!(f32, energy_top_from, "shout_difficulty", "SHOUT bar top segment from", 0.5, 1.0, 0.01, "",
        "from this fraction of the SHOUT bar on, shout points count less (energy_top_cost): the last stretch has to be earned"),
    param!(f32, energy_top_cost, "shout_difficulty", "SHOUT bar top segment cost", 1.0, 10.0, 0.1, "x",
        "each percent of the SHOUT bar above the top segment start needs this many times the points (1 = off)"),
    param!(f32, shout_drain_grace_sec, "shout_difficulty", "SHOUT drain grace", 0.0, 5.0, 0.1, "s",
        "the SHOUT bar drains only after this many quiet seconds since the last detected shout (no drain while shouting)"),
    param!(f32, energy_decay_per_sec, "shout_difficulty", "SHOUT bar decay", 0.0, 1000.0, 5.0, "pts/s",
        "once quiet, the SHOUT bar loses this many points per second (200 = a full bar empties in 5 s; the FIGHT bar has its own decay)"),
    param!(f32, talk_fill_min_db, "shout_difficulty", "Talk fill from", 0.0, 60.0, 1.0, "dB",
        "voice this many dB above the floor starts moving the SHOUT bar (0 pts at this level, full rate at 30 dB); below it nothing happens"),
    param!(f32, talk_points_per_sec, "shout_difficulty", "Talk fill rate", 0.0, 200.0, 1.0, "pts/s",
        "points per second of talking at 30 dB above the floor (20 = 6 % of the bar in 3 s); scaled linearly down to 0 at the start level, not shaped by the fill curve"),
    param!(f32, talk_fill_cap, "shout_difficulty", "Talk fill cap", 0.0, 1.0, 0.01, "",
        "talk stops at this fraction of the SHOUT bar and holds it there against the drain; above it only shouts count (0 = talk fill off)"),
    param!(f32, shout_strong_max_mult, "shout", "Strong-shout max", 1.0, 10.0, 0.1, "x",
        "points multiplier for the loudest shouts; scales linearly with loudness (1 = off)"),
    param!(f32, shout_strong_ref_db, "shout", "Normal shout loudness", 0.0, 80.0, 0.5, "dB",
        "dB above the noise floor of a normal shout: 1x at and below this (the detector margin)"),
    param!(f32, shout_strong_full_db, "shout", "Full-strength loudness", 1.0, 100.0, 0.5, "dB",
        "dB above the noise floor at which the strong-shout max applies"),
    param!(f32, fight_bar_size, "fight_difficulty", "FIGHT bar size", 100.0, 10000.0, 50.0, "pts",
        "points of the round-1 FIGHT bar (a full bar is a knock-out); later rounds grow by the round growth"),
    param!(f32, punch_points, "fight_difficulty", "Points per normal punch", 0.0, 500.0, 0.5, "pts",
        "points of a normal punch (33.3 = 30 punches fill 1000); also what the LED pulse is scaled from"),
    param!(f32, punch_strong_max_mult, "fight_difficulty", "Strong-punch max", 1.0, 20.0, 0.1, "x",
        "points multiplier for the hardest punches; scales linearly with punch power (1 = off)"),
    param!(f32, punch_ref_power, "fight_difficulty", "Normal punch power", 1.0, 100.0, 1.0, "",
        "PunchDetected power (0..100) of a normal punch: 1x here and below, up to the max at ref x max (capped at 100)"),
    param!(f32, round_hp_growth, "fight_difficulty", "Round growth", 0.0, 1.5, 0.05, "x",
        "each full FIGHT bar is a knock-out; the next round's bar is this much bigger (0.3 = round 2 needs 1.3x the points; 0 = all rounds the same)"),
    param!(f32, round_regen_per_sec, "fight_difficulty", "Shadow healing from round 2", 0.0, 50.0, 0.5, "pts/s",
        "from round 2 the FIGHT bar drains (round - 1) x this many points per second after 1 s without a punch (0 = off)"),
    param!(f32, fight_decay_per_sec, "fight_difficulty", "FIGHT bar decay", 0.0, 500.0, 1.0, "pts/s",
        "the FIGHT bar loses this many points per second from round 1 after 1 s without a punch, on top of the round healing (0 = off); keeps the player hitting"),
    param!(f32, strong_punch_power, "punch", "Strong punch from power", 1.0, 100.0, 1.0, "",
        "PunchDetected power from which a punch is strong: its own colour and echo flashes; the timing bonus never lifts a weaker punch to it"),
    param!(f32, festive_from_power, "punch", "Festive punch from power", 1.0, 100.0, 1.0, "",
        "from this power a punch below the strong tier gets some of the strong look (echoes, sparks, colour), growing to the full look at the strong power"),
    param!(f32, timing_fall_sec, "punch", "Timing: fall time", 0.2, 5.0, 0.05, "s",
        "after each punch a light segment falls down the strip in this time; a punch landing as it reaches the end gets the bonus"),
    param!(f32, timing_window_sec, "punch", "Timing: window", 0.0, 1.0, 0.05, "s",
        "a punch within +/- this of the segment reaching the end gets the bonus (full at the centre, none at the edge)"),
    param!(f32, timing_max_mult, "punch", "Timing: best bonus", 1.0, 3.0, 0.05, "x",
        "multiplier on that punch's score and flash for a perfectly timed punch (1 = off); capped below the strong tier for weak punches"),
    param!(u64, fight_duration_sec, "timing", "Fight length", 10.0, 3600.0, 5.0, "s",
        "the fight also ends when the song is over, whichever is first"),
    param!(u64, fight_inactivity_timeout_sec, "timing", "Fight inactivity", 5.0, 600.0, 5.0, "s",
        "no punch or shout for this long ends the fight"),
    param!(f32, fight_inactivity_warn_sec, "timing", "Heartbeat warning", 0.0, 30.0, 1.0, "s",
        "a heartbeat starts when this many seconds are left before the fight ends for inactivity, at half level, fading to silence (0 = off)"),
    param!(u64, cooldown_duration_sec, "timing", "Cooldown length", 0.0, 600.0, 5.0, "s",
        "COOLDOWN lasts this long (light and music fade out), then SHOUT (or STANDBY if the player left)"),
];

impl Tunable for ArenaConfig {
    const SECTION: &'static str = "arena";
    const ACCEPTS_BOOL: bool = false;
    /// Every key is written, and the pre-0da aliases are dropped, so a stale legacy value can
    /// never override a saved one (see `ArenaConfig`). Foreign keys (`fault_grace_sec`, ...) stay.
    const SAVE_ALL: bool = true;
    const LEGACY_KEYS: &'static [&'static str] = crate::config::ARENA_LEGACY_KEYS;

    fn params() -> &'static [Param<Self>] {
        PARAMS
    }

    fn builtin_defaults() -> Self {
        ArenaConfig::default()
    }

    /// The SHOUT / FIGHT difficulty readouts under those groups (`scoring::difficulty_readouts`).
    fn readouts(&self) -> serde_json::Map<String, serde_json::Value> {
        crate::services::scoring::difficulty_readouts(self)
    }

    /// Keeps `full_db > ref_db`.
    fn constrain(&mut self) {
        if self.shout_strong_full_db < self.shout_strong_ref_db + 1.0 {
            self.shout_strong_full_db = self.shout_strong_ref_db + 1.0;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::services::tuning::{apply, reset, save_into_json, state, values};
    use serde_json::{json, Map, Value};

    fn upd(v: Value) -> Map<String, Value> {
        v.as_object().unwrap().clone()
    }

    #[test]
    fn partial_update_clamps_and_rounds() {
        let mut c = ArenaConfig::default();
        apply(&mut c, &upd(json!({"punch_points": 40.0, "fight_duration_sec": 99.6, "shout_strong_max_mult": 99}))).unwrap();
        assert_eq!(c.punch_points, 40.0);
        assert_eq!(c.fight_duration_sec, 100);
        assert_eq!(c.shout_strong_max_mult, 10.0, "clamped to the range");
        assert_eq!(c.shout_bar_size, 1000.0, "untouched");
    }

    #[test]
    fn invalid_request_applies_nothing() {
        let mut c = ArenaConfig::default();
        let before = values(&c);
        assert!(apply(&mut c, &upd(json!({"punch_points": 40.0, "nope": 1}))).is_err());
        assert!(apply(&mut c, &upd(json!({"punch_points": 40.0, "shout_bar_size": "x"}))).is_err());
        assert_eq!(values(&c), before);
    }

    #[test]
    fn full_db_stays_above_ref_db() {
        let mut c = ArenaConfig::default();
        apply(&mut c, &upd(json!({"shout_strong_ref_db": 70.0, "shout_strong_full_db": 20.0}))).unwrap();
        assert!(c.shout_strong_full_db >= c.shout_strong_ref_db + 1.0);
    }

    #[test]
    fn descriptors_are_consistent_and_cover_every_tunable() {
        let c = ArenaConfig::default();
        for p in PARAMS {
            let v = (p.get)(&c);
            assert!(v >= p.min && v <= p.max, "{} default {} outside {}..{}", p.key, v, p.min, p.max);
            assert!(p.step > 0.0 && p.min < p.max);
        }
        let keys: std::collections::HashSet<_> = PARAMS.iter().map(|p| p.key).collect();
        assert_eq!(keys.len(), PARAMS.len());
        // Every key of the section except fault_grace_sec and the emergency switch (a bool, set in config only) is tunable.
        let ser = serde_json::to_value(&c).unwrap();
        for k in ser.as_object().unwrap().keys().filter(|k| *k != "fault_grace_sec" && *k != "punch_starts_fight") {
            assert!(keys.contains(k.as_str()), "{k} has no tuning descriptor");
        }
    }

    #[test]
    fn reset_restores_defaults_and_state_reports_modified() {
        let defaults = ArenaConfig::default();
        let mut c = defaults.clone();
        apply(&mut c, &upd(json!({"energy_decay_per_sec": 9.0, "cooldown_duration_sec": 5}))).unwrap();
        let st = state(&c, &defaults);
        assert_eq!(st.modified, vec!["energy_decay_per_sec", "cooldown_duration_sec"]);
        reset(&mut c, &defaults);
        assert!(state(&c, &defaults).modified.is_empty());
    }

    /// Save writes the section; loading it back (as the next boot does) yields the same values,
    /// and a stored legacy alias cannot override a saved key.
    #[test]
    fn save_roundtrips_through_the_stored_section_and_drops_legacy_keys() {
        let mut c = ArenaConfig::default();
        apply(&mut c, &upd(json!({"shout_bar_size": 1000.0, "punch_points": 40.0, "fight_duration_sec": 90}))).unwrap();
        let mut stored = json!({
            "fault_grace_sec": 12, "warming_energy_threshold": 500.0, "energy_decay_rate": 2.0,
            "shout_energy_multiplier": 10.0, "energy_bar_size": 1500.0
        });
        save_into_json(&mut stored, &c, &ArenaConfig::default()).unwrap();
        assert_eq!(stored["fault_grace_sec"], json!(12), "foreign keys untouched");
        assert!(stored.get("warming_energy_threshold").is_none() && stored.get("energy_decay_rate").is_none());
        assert!(stored.get("energy_bar_size").is_none(), "the shared bar size is gone once both stage sizes are saved");
        let back: ArenaConfig = serde_json::from_value(stored.clone()).unwrap();
        assert_eq!(values(&back), values(&c));
        assert_eq!(back.shout_bar_size, 1000.0, "the legacy 500 does not come back");
        assert_eq!(back.fault_grace_sec, 12);
        // idempotent, and a null section becomes an object
        let again = stored.clone();
        save_into_json(&mut stored, &c, &ArenaConfig::default()).unwrap();
        assert_eq!(stored, again);
        let mut n = Value::Null;
        save_into_json(&mut n, &c, &ArenaConfig::default()).unwrap();
        assert_eq!(n["punch_points"], json!(40.0));
        assert!(save_into_json(&mut json!(5), &c, &ArenaConfig::default()).is_err());
    }
}
