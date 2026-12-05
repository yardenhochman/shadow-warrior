//! Shout meter: a continuous, low-latency loudness signal for the LED shout meter.
//!
//! `ShoutDetected` fires ~300-500 ms after onset (it needs a sustained, scored shout), far
//! too late to drive a live meter. This runs on the same per-frame (16 ms) front-end
//! features as the detector, without touching it:
//!
//! ```text
//! raw   = clamp((db_above_floor - lo) / (hi - lo), 0, 1)     lo/hi = shout_meter_{lo,hi}_db in FIGHT,
//!                                                            shout_meter_shout_{lo,hi}_db in SHOUT
//!                                                            (+ playback margin while our speakers play)
//! gate  = 0.25 + 0.75 * passed/4     passed = voiced, centroid, tilt, flatness checks
//!                                    (shout_meter_gate: false -> 1)
//! level = attack: jump to raw*gate, release: exponential, tau = shout_meter_release_ms
//! ```
//!
//! The meter only runs in SHOUT and FIGHT (docs/GAME.md): [`MeterMode::for_state`]. SHOUT has its
//! own, much lower range (and attack) so ordinary talking shows; FIGHT keeps the tuned-to-ignore-
//! clicks-and-typing range. In every other state `push(.., None)` forces the level to 0.
//!
//! The gate keeps talking, music and claps from lighting the meter fully: a loud frame that
//! fails every check reads at 25 %, one that passes all four at 100 %. The result is published
//! as `Event::ShoutLevel` at most every 2nd frame (~31 Hz) and a final 0 once it has decayed.
//! Both audio sources (local mic and the station stream) feed the same front-end, so both work.

use super::audio_frontend::{FrameFeatures, FRAME_SECS};
use crate::config::AudioConfig;
use crate::core::ArenaState;

/// Never publish more often than one event per this many front-end frames (2 = ~31 Hz).
pub const PUBLISH_EVERY_FRAMES: u64 = 2;
/// Gate value of a frame that passes none of the spectral checks.
const GATE_FLOOR: f32 = 0.25;
/// Levels below this count as silent (so the decay ends in an exact 0).
const SILENT: f32 = 0.005;
/// Frames skipped by a lossy channel are credited, up to this many (as in the detector).
const MAX_CREDITED_FRAMES: u64 = 8;

/// Which threshold pair the meter uses (selected by the arena state).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MeterMode {
    Shout,
    Fight,
}

impl MeterMode {
    /// `None`: the meter is silent in this state.
    pub fn for_state(state: ArenaState) -> Option<Self> {
        match state {
            ArenaState::Shout => Some(Self::Shout),
            ArenaState::Fight => Some(Self::Fight),
            ArenaState::Off | ArenaState::Standby | ArenaState::Cooldown => None,
        }
    }

    /// `(lo_db, hi_db, attack_ms)` of this mode.
    pub fn range(self, cfg: &AudioConfig) -> (f32, f32, f32) {
        match self {
            Self::Shout => (cfg.shout_meter_shout_lo_db, cfg.shout_meter_shout_hi_db, cfg.shout_meter_shout_attack_ms),
            Self::Fight => (cfg.shout_meter_lo_db, cfg.shout_meter_hi_db, cfg.shout_meter_attack_ms),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct ShoutLevel {
    pub level: f32,
    pub db_above_floor: f32,
}

/// Turns the audio front-end features into [`ShoutLevel`]s (not the LED layer `led::layers::ShoutMeter`
/// that draws them).
#[derive(Debug, Default)]
pub struct ShoutLevelMeter {
    level: f32,
    last_index: Option<u64>,
    last_publish_index: Option<u64>,
    last_published: f32,
}

impl ShoutLevelMeter {
    pub fn new() -> Self {
        Self::default()
    }

    #[cfg(test)]
    /// Current smoothed level, 0..1.
    pub fn level(&self) -> f32 {
        self.level
    }

    /// Gate in `0.25..=1` from the detector's per-frame feature checks.
    pub fn gate(f: &FrameFeatures, cfg: &AudioConfig) -> f32 {
        if !cfg.shout_meter_gate {
            return 1.0;
        }
        let voiced = f.pitch_conf >= cfg.shout_pitch_conf_min
            && (cfg.shout_f0_min_hz..=cfg.shout_f0_max_hz).contains(&f.pitch_hz);
        let passed = [
            voiced,
            f.spectral_centroid_hz >= cfg.shout_centroid_min_hz,
            f.spectral_tilt_db_per_khz >= cfg.shout_tilt_min_db_per_khz,
            f.spectral_flatness <= cfg.shout_flatness_max,
        ]
        .iter()
        .filter(|&&b| b)
        .count() as f32;
        GATE_FLOOR + (1.0 - GATE_FLOOR) * passed / 4.0
    }

    /// Instantaneous (unsmoothed) meter reading of one frame.
    pub fn raw(f: &FrameFeatures, cfg: &AudioConfig, mode: MeterMode) -> f32 {
        let (mode_lo, mode_hi, _) = mode.range(cfg);
        let shift = if f.playback_active { cfg.shout_playback_margin_db } else { 0.0 };
        let lo = mode_lo + shift;
        let span = (mode_hi - mode_lo).max(1.0);
        let x = ((f.db_above_floor - lo) / span).clamp(0.0, 1.0);
        if x.is_finite() {
            x * Self::gate(f, cfg)
        } else {
            0.0
        }
    }

    /// Feed one frame; `Some` when an event is due. `mode` `None` (state without a meter):
    /// the level is forced to 0 and a final 0 is published if it was non-zero.
    pub fn push(&mut self, f: &FrameFeatures, cfg: &AudioConfig, mode: Option<MeterMode>) -> Option<ShoutLevel> {
        let frames = match self.last_index {
            Some(last) if f.index > last => (f.index - last).clamp(1, MAX_CREDITED_FRAMES),
            _ => 1,
        };
        self.last_index = Some(f.index);
        let raw = mode.map_or(0.0, |m| Self::raw(f, cfg, m));
        if mode.is_none() {
            self.level = 0.0;
        } else if raw >= self.level {
            let att = mode.map_or(0.0, |m| m.range(cfg).2) / 1000.0;
            self.level = if att <= FRAME_SECS * 0.5 {
                raw
            } else {
                let k = 1.0 - (-(frames as f32) * FRAME_SECS / att).exp();
                self.level + (raw - self.level) * k
            };
        } else {
            let tau = (cfg.shout_meter_release_ms / 1000.0).max(FRAME_SECS);
            let k = (-(frames as f32) * FRAME_SECS / tau).exp();
            self.level = (self.level * k).max(raw);
        }
        if self.level < SILENT {
            self.level = 0.0;
        }
        let due = self
            .last_publish_index
            .is_none_or(|p| f.index.saturating_sub(p) >= PUBLISH_EVERY_FRAMES);
        let active = self.level > 0.0 || self.last_published > 0.0;
        if !(due && active) {
            return None;
        }
        self.last_publish_index = Some(f.index);
        self.last_published = self.level;
        Some(ShoutLevel { level: self.level, db_above_floor: f.db_above_floor })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::Config;

    /// The math tests use round numbers: 6..35 dB, gate on, immediate attack (not the shipped defaults).
    fn cfg() -> AudioConfig {
        let mut a = Config::default().audio;
        a.shout_meter_lo_db = 6.0;
        a.shout_meter_hi_db = 35.0;
        a.shout_meter_gate = true;
        a.shout_meter_attack_ms = 0.0;
        a
    }

    fn quiet(i: u64) -> FrameFeatures {
        FrameFeatures {
            index: i,
            band_db: -50.0,
            noise_floor_db: -50.0,
            db_above_floor: 0.0,
            vad_prob: 0.1,
            pitch_hz: 0.0,
            pitch_conf: 0.05,
            spectral_centroid_hz: 600.0,
            spectral_tilt_db_per_khz: -30.0,
            spectral_flatness: 0.7,
            playback_active: false,
        }
    }

    /// A frame that passes all four shout checks, `above` dB over the floor.
    fn shout(i: u64, above: f32) -> FrameFeatures {
        FrameFeatures {
            band_db: -50.0 + above,
            db_above_floor: above,
            vad_prob: 0.9,
            pitch_hz: 380.0,
            pitch_conf: 0.8,
            spectral_centroid_hz: 1800.0,
            spectral_tilt_db_per_khz: -8.0,
            spectral_flatness: 0.15,
            ..quiet(i)
        }
    }

    #[test]
    fn step_input_rises_within_two_frames() {
        let (c, mut m) = (cfg(), ShoutLevelMeter::new());
        for i in 0..10 {
            m.push(&quiet(i), &c, Some(MeterMode::Fight));
        }
        assert_eq!(m.level(), 0.0);
        m.push(&shout(10, 35.0), &c, Some(MeterMode::Fight));
        assert!(m.level() > 0.95, "immediate attack: {}", m.level());
        m.push(&shout(11, 35.0), &c, Some(MeterMode::Fight));
        assert_eq!(m.level(), 1.0);
    }

    #[test]
    fn maps_db_above_floor_between_lo_and_hi() {
        let c = cfg(); // 6..35
        assert_eq!(ShoutLevelMeter::raw(&shout(0, 6.0), &c, MeterMode::Fight), 0.0);
        assert!((ShoutLevelMeter::raw(&shout(0, 20.5), &c, MeterMode::Fight) - 0.5).abs() < 1e-5);
        assert_eq!(ShoutLevelMeter::raw(&shout(0, 60.0), &c, MeterMode::Fight), 1.0);
        let mut f = shout(0, 20.5);
        f.playback_active = true; // our own speakers raise the bottom by the playback margin
        assert!(ShoutLevelMeter::raw(&f, &c, MeterMode::Fight) < 0.3);
    }

    #[test]
    fn release_is_about_the_configured_time_constant() {
        let (c, mut m) = (cfg(), ShoutLevelMeter::new());
        m.push(&shout(0, 35.0), &c, Some(MeterMode::Fight));
        // 200 ms = 12.5 frames: ~1/e
        for i in 1..=12 {
            m.push(&quiet(i), &c, Some(MeterMode::Fight));
        }
        let l = m.level();
        assert!((0.33..0.42).contains(&l), "{l}");
        for i in 13..120 {
            m.push(&quiet(i), &c, Some(MeterMode::Fight));
        }
        assert_eq!(m.level(), 0.0, "decays to exact zero");
    }

    #[test]
    fn gate_dims_a_flat_noise_frame_and_can_be_switched_off() {
        let mut c = cfg();
        let mut noise = shout(0, 35.0);
        noise.pitch_conf = 0.05;
        noise.spectral_flatness = 0.9;
        noise.spectral_centroid_hz = 300.0;
        noise.spectral_tilt_db_per_khz = -40.0;
        let dim = ShoutLevelMeter::raw(&noise, &c, MeterMode::Fight);
        assert!((dim - 0.25).abs() < 1e-6, "all checks failed -> floor, not zero: {dim}");
        noise.spectral_centroid_hz = 1500.0; // one check passes
        assert!(ShoutLevelMeter::raw(&noise, &c, MeterMode::Fight) > dim);
        assert_eq!(ShoutLevelMeter::raw(&shout(0, 35.0), &c, MeterMode::Fight), 1.0);
        c.shout_meter_gate = false;
        assert_eq!(ShoutLevelMeter::raw(&noise, &c, MeterMode::Fight), 1.0);
    }

    #[test]
    fn publishes_at_most_every_second_frame_and_ends_with_a_zero() {
        let (c, mut m) = (cfg(), ShoutLevelMeter::new());
        let mut events = Vec::new();
        for i in 0..150u64 {
            let f = if i < 50 { shout(i, 30.0) } else { quiet(i) };
            if let Some(e) = m.push(&f, &c, Some(MeterMode::Fight)) {
                events.push((i, e.level));
            }
        }
        for w in events.windows(2) {
            assert!(w[1].0 - w[0].0 >= PUBLISH_EVERY_FRAMES, "{events:?}");
        }
        assert!(events.len() <= 75, "{}", events.len());
        assert_eq!(events.last().unwrap().1, 0.0, "a final zero is published");
        let n = events.len();
        for i in 150..250 {
            assert!(m.push(&quiet(i), &c, Some(MeterMode::Fight)).is_none(), "silence publishes nothing");
        }
        assert_eq!(n, events.len());
    }

    #[test]
    fn skipped_frames_decay_by_real_time() {
        let (c, mut a, mut b) = (cfg(), ShoutLevelMeter::new(), ShoutLevelMeter::new());
        a.push(&shout(0, 35.0), &c, Some(MeterMode::Fight));
        b.push(&shout(0, 35.0), &c, Some(MeterMode::Fight));
        a.push(&quiet(6), &c, Some(MeterMode::Fight)); // 6 frames lost
        for i in 1..=6 {
            b.push(&quiet(i), &c, Some(MeterMode::Fight));
        }
        assert!((a.level() - b.level()).abs() < 1e-4, "{} {}", a.level(), b.level());
    }

    #[test]
    fn attack_time_makes_a_click_small_and_a_sustained_shout_full() {
        let mut c = Config::default().audio; // shipped defaults: lo 35, hi 60, attack 50 ms
        c.shout_meter_gate = false;
        let loud = |i: u64| FrameFeatures { db_above_floor: 70.0, ..quiet(i) };
        // a 2-frame click (~32 ms)
        let mut m = ShoutLevelMeter::new();
        let mut peak = 0.0f32;
        for i in 0..2 {
            m.push(&loud(i), &c, Some(MeterMode::Fight));
            peak = peak.max(m.level());
        }
        assert!(peak > 0.1 && peak < 0.5, "click peak {peak}");
        // a sustained shout (~0.5 s) gets to full scale
        let mut m = ShoutLevelMeter::new();
        for i in 0..32 {
            m.push(&loud(i), &c, Some(MeterMode::Fight));
        }
        assert!(m.level() > 0.99, "shout level {}", m.level());
    }

    #[test]
    fn talking_level_stays_below_the_meter_start() {
        let c = Config::default().audio;
        // talking peaks ~28 dB above the station floor; the meter starts at 35
        let f = FrameFeatures { db_above_floor: 28.0, ..quiet(0) };
        assert_eq!(ShoutLevelMeter::raw(&f, &c, MeterMode::Fight), 0.0);
    }

    #[test]
    fn shout_mode_uses_its_own_pair_and_attack() {
        let mut c = Config::default().audio;
        c.shout_meter_gate = false;
        c.shout_meter_shout_lo_db = 10.0;
        c.shout_meter_shout_hi_db = 30.0;
        c.shout_meter_lo_db = 40.0;
        c.shout_meter_hi_db = 60.0;
        let f = FrameFeatures { db_above_floor: 20.0, ..quiet(0) };
        assert!((ShoutLevelMeter::raw(&f, &c, MeterMode::Shout) - 0.5).abs() < 1e-5);
        assert_eq!(ShoutLevelMeter::raw(&f, &c, MeterMode::Fight), 0.0);
        assert_eq!(MeterMode::Shout.range(&c), (10.0, 30.0, c.shout_meter_shout_attack_ms));
        assert_eq!(MeterMode::Fight.range(&c), (40.0, 60.0, c.shout_meter_attack_ms));
        // separate attack: immediate in SHOUT, slow in FIGHT
        c.shout_meter_shout_attack_ms = 0.0;
        c.shout_meter_attack_ms = 500.0;
        let (mut a, mut b) = (ShoutLevelMeter::new(), ShoutLevelMeter::new());
        let loud = FrameFeatures { db_above_floor: 30.0, ..quiet(0) };
        a.push(&loud, &c, Some(MeterMode::Shout));
        let loud_fight = FrameFeatures { db_above_floor: 60.0, ..quiet(0) };
        b.push(&loud_fight, &c, Some(MeterMode::Fight));
        assert_eq!(a.level(), 1.0);
        assert!(b.level() < 0.2, "{}", b.level());
    }

    #[test]
    fn mode_follows_the_arena_state() {
        assert_eq!(MeterMode::for_state(ArenaState::Shout), Some(MeterMode::Shout));
        assert_eq!(MeterMode::for_state(ArenaState::Fight), Some(MeterMode::Fight));
        for s in [ArenaState::Off, ArenaState::Standby, ArenaState::Cooldown] {
            assert_eq!(MeterMode::for_state(s), None, "{s}");
        }
    }

    #[test]
    fn talking_shows_in_shout_mode_but_not_in_fight() {
        let mut c = Config::default().audio;
        c.shout_meter_gate = false;
        let talk = |i| FrameFeatures { db_above_floor: 28.0, ..quiet(i) };
        let (mut shout_m, mut fight_m) = (ShoutLevelMeter::new(), ShoutLevelMeter::new());
        for i in 0..32 {
            shout_m.push(&talk(i), &c, MeterMode::for_state(ArenaState::Shout));
            fight_m.push(&talk(i), &c, MeterMode::for_state(ArenaState::Fight));
        }
        assert!(shout_m.level() > 0.3, "talking in SHOUT: {}", shout_m.level());
        assert_eq!(fight_m.level(), 0.0, "talking in FIGHT stays dark");
    }

    #[test]
    fn silent_outside_shout_and_fight_with_a_final_zero() {
        let mut c = Config::default().audio;
        c.shout_meter_gate = false;
        let loud = |i| FrameFeatures { db_above_floor: 70.0, ..quiet(i) };
        for state in [ArenaState::Off, ArenaState::Standby, ArenaState::Cooldown] {
            let mut m = ShoutLevelMeter::new();
            for i in 0..40 {
                assert!(m.push(&loud(i), &c, MeterMode::for_state(state)).is_none(), "{state}");
            }
            assert_eq!(m.level(), 0.0);
        }
        // leaving SHOUT while lit: level drops to 0 at once and a final 0 goes out
        let mut m = ShoutLevelMeter::new();
        for i in 0..40 {
            m.push(&loud(i), &c, Some(MeterMode::Shout));
        }
        assert!(m.level() > 0.9);
        let e = m.push(&loud(40), &c, None).expect("final zero");
        assert_eq!(e.level, 0.0);
        assert!(m.push(&loud(44), &c, None).is_none());
    }
}
