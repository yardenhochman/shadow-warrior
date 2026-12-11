//! Live tuning of presence detection (the `presence` config section) from the dashboard
//! (`/api/presence/tuning*`).
//!
//! [`PARAMS`] is the parameter table; the machinery is services/tuning.rs. The presence service
//! keeps the live config in one `Arc<RwLock<PresenceConfig>>` that every fusion step re-reads, so
//! a change applies to the next frame, punch or radar report. The "No sensor" switch has its own
//! control (`/api/presence/sensor`) and is not in this table; neither are the per-source weights.

use crate::config::PresenceConfig;
use crate::services::tuning::{param, Param, Tunable};

/// All live-tunable keys, in UI order.
static PARAMS: &[Param<PresenceConfig>] = &[
    param!(f32, enter_threshold, "fusion", "Enter at score", 0.1, 10.0, 0.1, "",
        "evidence score at which a player counts as present (STANDBY -> SHOUT)"),
    param!(f32, decay_per_sec, "fusion", "Score leak", 0.0, 5.0, 0.05, "/s",
        "the score loses this much per second; must beat the rate background noise adds, or noise alone lets someone in"),
    param!(f32, max_score, "fusion", "Score cap", 0.1, 20.0, 0.1, "",
        "the score never goes above this, so a long burst of evidence does not linger (kept at or above the enter score)"),
    param!(f32, leave_timeout_sec, "fusion", "Leave after (radar)", 5.0, 600.0, 5.0, "s",
        "seconds without any evidence before going back to STANDBY while the radar is used"),
    param!(f32, no_sensor_leave_timeout_sec, "fusion", "Leave after (no radar)", 5.0, 600.0, 5.0, "s",
        "the same without the radar (No sensor switch on, or the station not answering): seconds without voice or a punch"),
    param!(f32, radar_units, "sensors", "Radar evidence", 0.0, 5.0, 0.05, "units",
        "evidence per radar report while the station sees a target (reports come at most every 0.5 s)"),
    param!(f32, punch_units, "sensors", "Punch evidence", 0.0, 5.0, 0.05, "units",
        "evidence one punch is worth"),
    param!(f32, radar_stale_sec, "sensors", "Radar silent after", 1.0, 60.0, 0.5, "s",
        "no radar report for this long: the radar is not trusted and voice counts again"),
    param!(bool, mic_with_radar, "sensors", "Voice counts with the radar",
        "off: while the radar reports, only the radar and punches decide (a party room is never quiet); on: voice counts too"),
    param!(f32, mic_margin_db, "mic", "Voice above floor", 0.0, 40.0, 0.5, "dB",
        "a frame counts as voice only this many dB above the adaptive noise floor (near-field gate)"),
    param!(f32, mic_playback_margin_db, "mic", "Extra while music plays", 0.0, 30.0, 0.5, "dB",
        "added to the margin above while our own speakers play"),
    param!(f32, mic_vad_threshold, "mic", "Voice probability", 0.0, 1.0, 0.01, "",
        "voice-activity probability a frame needs to count"),
    param!(f32, mic_baseline_margin_db, "mic", "Above room baseline", 0.0, 30.0, 0.5, "dB",
        "a frame also needs this many dB over the room baseline (steady music or crowd); 0 = baseline check off"),
    param!(f32, mic_baseline_percentile, "mic", "Room baseline percentile", 0.0, 1.0, 0.05, "",
        "the room baseline is this percentile of the band level over the window below"),
    param!(f32, mic_baseline_window_sec, "mic", "Room baseline window", 5.0, 300.0, 5.0, "s",
        "seconds of band level the room baseline is taken over"),
];

impl Tunable for PresenceConfig {
    const SECTION: &'static str = "presence";
    const ACCEPTS_BOOL: bool = true;
    /// Untouched keys keep following the built-in defaults.
    const SAVE_ALL: bool = false;

    fn params() -> &'static [Param<Self>] {
        PARAMS
    }

    fn builtin_defaults() -> Self {
        PresenceConfig::default()
    }

    /// Keeps `max_score >= enter_threshold` (the fusion caps the score there).
    fn constrain(&mut self) {
        if self.max_score < self.enter_threshold {
            self.max_score = self.enter_threshold;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::services::tuning::{apply, state};
    use serde_json::json;

    #[test]
    fn defaults_are_inside_their_ranges() {
        let c = PresenceConfig::default();
        for p in PARAMS {
            let v = (p.get)(&c);
            assert!(v >= p.min && v <= p.max, "{} default {} outside {}..{}", p.key, v, p.min, p.max);
        }
    }

    #[test]
    fn every_key_is_a_presence_field() {
        let fields = serde_json::to_value(PresenceConfig::default()).unwrap();
        for p in PARAMS {
            assert!(fields.get(p.key).is_some(), "{} is not a presence config key", p.key);
        }
    }

    #[test]
    fn the_cap_follows_the_enter_score() {
        let mut c = PresenceConfig::default();
        apply(&mut c, json!({"enter_threshold": 5.0}).as_object().unwrap()).unwrap();
        assert_eq!((c.enter_threshold, c.max_score), (5.0, 5.0));
        apply(&mut c, json!({"mic_with_radar": true}).as_object().unwrap()).unwrap();
        assert!(c.mic_with_radar);
    }

    /// The state carries the built-in defaults next to the reset target (the saved values).
    #[test]
    fn state_reports_the_builtin_defaults_apart_from_the_reset_target() {
        let saved = PresenceConfig { leave_timeout_sec: 90.0, ..Default::default() };
        let st = state(&saved, &saved);
        assert_eq!(st.defaults["leave_timeout_sec"], json!(90.0));
        assert_eq!(st.builtin["leave_timeout_sec"], json!(60.0));
    }
}
