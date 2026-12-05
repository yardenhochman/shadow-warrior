//! Live tuning of the shout meter and detector from the dashboard (`/api/audio/tuning*`).
//!
//! The running brain shares one `Arc<RwLock<AudioConfig>>` that the meter and the detector
//! re-read every frame (services/audio_manager.rs), so "live" means writing validated values into
//! it: they take effect on the next 16 ms frame, no restart. This module is the parameter table
//! and the cross-key invariants; the machinery is services/tuning.rs. Add a row to [`PARAMS`] to
//! expose a new `audio.*` key in the API and the dashboard.

use crate::config::{AudioConfig, Config};
use crate::services::audio_frontend::PITCH_MAX_HZ;
use crate::services::tuning::{param, Param, Tunable};

/// All live-tunable keys, in UI order.
static PARAMS: &[Param<AudioConfig>] = &[
    param!(bool, adaptive_enabled, "adaptive", "Adaptive sensitivity",
        "relax the meter/detector thresholds in a quiet room and tighten them in a noisy one"),
    param!(f32, adaptive_ref_db, "adaptive", "Reference ambient", -120.0, 0.0, 0.5, "dB",
        "ambient level (band dB) at which the configured thresholds apply as-is; set it to the 'Ambient' reading in a quiet room"),
    param!(f32, adaptive_gain, "adaptive", "Gain", 0.0, 2.0, 0.05, "",
        "dB of threshold change per dB of ambient change"),
    param!(f32, adaptive_max_up_db, "adaptive", "Max tighten", 0.0, 40.0, 0.5, "dB",
        "most the thresholds may be raised in a noisy room"),
    param!(f32, adaptive_max_down_db, "adaptive", "Max relax", 0.0, 30.0, 0.5, "dB",
        "most the thresholds may be lowered in a quiet room"),
    param!(f32, adaptive_deadband_db, "adaptive", "Deadband", 0.0, 20.0, 0.5, "dB",
        "ambient changes smaller than this do nothing"),
    param!(f32, adaptive_window_sec, "adaptive", "Window", 10.0, 900.0, 5.0, "s",
        "time constant of the ambient estimate"),
    param!(f32, adaptive_slew_db_per_sec, "adaptive", "Slew limit", 0.1, 10.0, 0.1, "dB/s",
        "how fast the offset may change"),
    param!(f32, shout_meter_lo_db, "meter", "Meter start (FIGHT)", 0.0, 80.0, 0.5, "dB",
        "dB above the noise floor where the meter starts; raise to ignore clicks, typing and talking"),
    param!(f32, shout_meter_hi_db, "meter", "Meter full (FIGHT)", 1.0, 100.0, 0.5, "dB",
        "dB above the noise floor where the meter is full; lower so a normal shout reaches 100 %"),
    param!(f32, shout_meter_shout_lo_db, "meter", "Meter start (SHOUT mode)", 0.0, 80.0, 0.5, "dB",
        "SHOUT mode only (no meter in STANDBY): dB above the floor where the meter starts; low so ordinary talking shows (loud talking ~28 dB, typing/room noise up to ~37)"),
    param!(f32, shout_meter_shout_hi_db, "meter", "Meter full (SHOUT mode)", 1.0, 100.0, 0.5, "dB",
        "SHOUT mode: dB above the noise floor where the meter is full; a loud shout (~70 dB) should saturate"),
    param!(f32, shout_meter_shout_attack_ms, "meter", "Attack (SHOUT mode)", 0.0, 500.0, 5.0, "ms",
        "SHOUT mode rise time; short so talking looks responsive, 0 = immediate"),
    param!(f32, shout_meter_attack_ms, "meter", "Attack (FIGHT)", 0.0, 500.0, 5.0, "ms",
        "rise time; higher filters key clicks and claps shorter than this, 0 = immediate"),
    param!(f32, shout_meter_release_ms, "meter", "Release", 16.0, 3000.0, 10.0, "ms",
        "fall time; higher holds the meter longer after a shout"),
    param!(bool, shout_meter_gate, "meter", "Spectral gate",
        "dim frames that do not look like a shout (voiced/bright/flat checks); off = loudness only"),
    param!(f32, shout_margin_db, "detector", "Margin over floor", 3.0, 60.0, 0.5, "dB",
        "required dB above the noise floor for a frame to count; raise if it fires on noise, lower if shouts are missed"),
    param!(f32, shout_playback_margin_db, "detector", "Playback margin", 0.0, 30.0, 0.5, "dB",
        "extra margin (also added to the meter start) while our own speakers play"),
    param!(f32, shout_score_threshold, "detector", "Score threshold", 1.0, 50.0, 0.5, "",
        "accumulated score at which ShoutDetected fires; lower = more sensitive"),
    param!(f32, shout_min_duration_sec, "detector", "Min duration", 0.02, 1.0, 0.01, "s",
        "a shout must last this long before it fires; keep below ~0.3 s for responsiveness"),
    param!(u32, vad_hangover_frames, "detector", "VAD hangover", 0.0, 60.0, 1.0, "frames",
        "keep the voice gate open this many 16 ms frames after the last voiced frame"),
    param!(f32, shout_sensitivity, "detector", "Sensitivity", 0.1, 5.0, 0.05, "x",
        "score gain per shouty frame; higher fires sooner"),
    param!(f32, vad_threshold, "detector", "VAD threshold", 0.0, 1.0, 0.01, "",
        "voice-activity probability that opens the gate; lower is more permissive"),
    param!(f32, shout_score_decay, "detector", "Score decay", 0.5, 0.999, 0.005, "",
        "per-frame score decay on non-shouty frames; closer to 1 = longer memory"),
    param!(u32, shout_gap_frames, "detector", "Gap tolerance", 0.0, 30.0, 1.0, "frames",
        "non-shouty frames tolerated inside a sustained shout"),
    param!(u32, shout_min_features, "detector", "Features required", 1.0, 4.0, 1.0, "of 4",
        "how many of the 4 checks (voiced, centroid, tilt, flatness) must pass"),
    param!(f32, shout_f0_min_hz, "detector", "Pitch min", 50.0, 600.0, 5.0, "Hz",
        "lowest voiced pitch that counts as a shout"),
    param!(f32, shout_f0_max_hz, "detector", "Pitch max", 200.0, PITCH_MAX_HZ as f64, 5.0, "Hz",
        "highest voiced pitch that counts as a shout"),
    param!(f32, shout_pitch_conf_min, "detector", "Pitch confidence", 0.0, 1.0, 0.01, "",
        "minimum autocorrelation confidence to count a frame as voiced"),
    param!(f32, shout_centroid_min_hz, "detector", "Centroid min", 0.0, 4000.0, 25.0, "Hz",
        "minimum spectral centroid; shouts are bright, rumble and bass are not"),
    param!(f32, shout_tilt_min_db_per_khz, "detector", "Tilt min", -60.0, 10.0, 0.5, "dB/kHz",
        "minimum spectral tilt; lower accepts darker sounds"),
    param!(f32, shout_flatness_max, "detector", "Flatness max", 0.0, 1.0, 0.01, "",
        "maximum spectral flatness; lower rejects noise-like frames (wind, crowd) more strictly"),
];

impl Tunable for AudioConfig {
    const SECTION: &'static str = "audio";
    const ACCEPTS_BOOL: bool = true;
    const SAVE_ALL: bool = false;

    fn params() -> &'static [Param<Self>] {
        PARAMS
    }

    fn builtin_defaults() -> Self {
        Config::default().audio
    }

    /// Keeps `hi >= lo + 1` for both meter ranges and `f0_max >= f0_min`.
    fn constrain(&mut self) {
        if self.shout_meter_hi_db < self.shout_meter_lo_db + 1.0 {
            self.shout_meter_hi_db = self.shout_meter_lo_db + 1.0;
        }
        if self.shout_meter_shout_hi_db < self.shout_meter_shout_lo_db + 1.0 {
            self.shout_meter_shout_hi_db = self.shout_meter_shout_lo_db + 1.0;
        }
        if self.shout_f0_max_hz < self.shout_f0_min_hz {
            self.shout_f0_max_hz = self.shout_f0_min_hz;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::services::tuning::{apply, reset, save_into_json, state, values};
    use serde_json::{json, Map, Value};

    fn cfg() -> AudioConfig {
        Config::default().audio
    }
    fn upd(v: Value) -> Map<String, Value> {
        v.as_object().unwrap().clone()
    }

    #[test]
    fn partial_update_changes_only_given_keys() {
        let mut c = cfg();
        let before = values(&c);
        apply(&mut c, &upd(json!({"shout_meter_lo_db": 30.0}))).unwrap();
        let after = values(&c);
        assert_eq!(after["shout_meter_lo_db"], json!(30.0));
        for (k, v) in &before {
            if k != "shout_meter_lo_db" {
                assert_eq!(&after[k], v, "{k} changed");
            }
        }
    }

    #[test]
    fn clamps_out_of_range_and_rounds_ints() {
        let mut c = cfg();
        apply(&mut c, &upd(json!({"shout_margin_db": 999, "vad_hangover_frames": 7.6, "vad_threshold": -3, "shout_min_features": 0}))).unwrap();
        assert_eq!(c.shout_margin_db, 60.0);
        assert_eq!(c.vad_hangover_frames, 8);
        assert_eq!(c.vad_threshold, 0.0);
        assert_eq!(c.shout_min_features, 1);
    }

    #[test]
    fn bool_accepts_bool_and_number() {
        let mut c = cfg();
        apply(&mut c, &upd(json!({"shout_meter_gate": true}))).unwrap();
        assert!(c.shout_meter_gate);
        apply(&mut c, &upd(json!({"shout_meter_gate": 0}))).unwrap();
        assert!(!c.shout_meter_gate);
    }

    #[test]
    fn invalid_request_applies_nothing() {
        let mut c = cfg();
        let before = values(&c);
        assert!(apply(&mut c, &upd(json!({"shout_margin_db": 20.0, "nope": 1}))).is_err());
        assert!(apply(&mut c, &upd(json!({"shout_margin_db": 20.0, "shout_meter_lo_db": "x"}))).is_err());
        assert_eq!(values(&c), before);
    }

    #[test]
    fn hi_stays_above_lo() {
        let mut c = cfg();
        apply(&mut c, &upd(json!({"shout_meter_lo_db": 60.0, "shout_meter_hi_db": 20.0}))).unwrap();
        assert!(c.shout_meter_hi_db >= c.shout_meter_lo_db + 1.0);
    }

    #[test]
    fn reset_restores_defaults_and_state_reports_modified() {
        let defaults = cfg();
        let mut c = defaults.clone();
        apply(&mut c, &upd(json!({"shout_score_threshold": 5.0, "shout_meter_gate": !defaults.shout_meter_gate}))).unwrap();
        let st = state(&c, &defaults);
        assert_eq!(st.modified.len(), 2);
        assert!(st.modified.contains(&"shout_score_threshold") && st.modified.contains(&"shout_meter_gate"));
        reset(&mut c, &defaults);
        assert!(state(&c, &defaults).modified.is_empty());
        assert_eq!(values(&c), values(&defaults));
    }

    #[test]
    fn descriptors_are_consistent() {
        let c = cfg();
        for p in PARAMS {
            let v = (p.get)(&c);
            assert!(v >= p.min && v <= p.max, "{} default {} outside {}..{}", p.key, v, p.min, p.max);
            assert!(p.step > 0.0 && p.min < p.max);
        }
        let keys: std::collections::HashSet<_> = PARAMS.iter().map(|p| p.key).collect();
        assert_eq!(keys.len(), PARAMS.len());
    }

    #[test]
    fn save_writes_changed_and_already_stored_keys_only() {
        let defaults = cfg();
        let mut c = defaults.clone();
        apply(&mut c, &upd(json!({"shout_margin_db": 20.0, "shout_meter_lo_db": 33.0}))).unwrap();
        let mut stored = json!({"sample_rate": 16000, "shout_sensitivity": defaults.shout_sensitivity});
        save_into_json(&mut stored, &c, &defaults).unwrap();
        assert_eq!(stored["shout_margin_db"], json!(20.0));
        assert_eq!(stored["shout_meter_lo_db"], json!(33.0));
        assert_eq!(stored["sample_rate"], json!(16000), "foreign keys untouched");
        assert!(stored.get("shout_sensitivity").is_some(), "already stored key stays");
        assert!(stored.get("vad_threshold").is_none(), "unchanged default is not pinned");
        // idempotent
        let again = stored.clone();
        save_into_json(&mut stored, &c, &defaults).unwrap();
        assert_eq!(stored, again);
        // a null section becomes an object
        let mut n = Value::Null;
        save_into_json(&mut n, &c, &defaults).unwrap();
        assert_eq!(n["shout_margin_db"], json!(20.0));
        assert!(save_into_json(&mut json!(5), &c, &defaults).is_err());
    }

    #[test]
    fn shout_mode_meter_keys_apply_clamp_and_save() {
        let defaults = cfg();
        assert_eq!(defaults.shout_meter_shout_lo_db, 13.0);
        assert_eq!(defaults.shout_meter_shout_hi_db, 50.0);
        assert_eq!(defaults.shout_meter_shout_attack_ms, 30.0);
        let mut c = defaults.clone();
        apply(&mut c, &upd(json!({"shout_meter_shout_lo_db": 20.0, "shout_meter_shout_hi_db": 10.0, "shout_meter_shout_attack_ms": 0.0}))).unwrap();
        assert_eq!(c.shout_meter_shout_lo_db, 20.0);
        assert!(c.shout_meter_shout_hi_db >= 21.0, "hi kept above lo");
        assert_eq!(c.shout_meter_shout_attack_ms, 0.0);
        assert_eq!(c.shout_meter_lo_db, defaults.shout_meter_lo_db, "FIGHT pair untouched");
        let mut stored = json!({});
        save_into_json(&mut stored, &c, &defaults).unwrap();
        assert_eq!(stored["shout_meter_shout_lo_db"], json!(20.0));
        assert!(stored.get("shout_meter_lo_db").is_none());
        let mut c2 = defaults.clone();
        let m: serde_json::Map<String, Value> = stored.as_object().unwrap().clone();
        apply(&mut c2, &m).unwrap();
        assert_eq!(c2.shout_meter_shout_lo_db, 20.0, "saved values roundtrip");
        assert!(PARAMS.iter().any(|p| p.key == "shout_meter_shout_lo_db" && p.group == "meter" && p.label == "Meter start (SHOUT mode)"));
    }

    /// The "Pitch max" slider stops where the pitch search stops: above `PITCH_MAX_HZ` no pitch is
    /// ever found, so a higher limit could not change the detector.
    #[test]
    fn pitch_max_slider_ends_at_the_pitch_search_limit() {
        let p = PARAMS.iter().find(|p| p.key == "shout_f0_max_hz").unwrap();
        assert_eq!(p.max, PITCH_MAX_HZ as f64);
        assert!(AudioConfig::default().shout_f0_max_hz as f64 <= p.max);
    }
}
