//! Fused presence detection.
//!
//! Sources (mic, punches, station radar, later motion) turn raw observations into
//! [`Evidence`] (weighted "evidence-seconds"). [`PresenceFusion`] is a pure
//! state machine: a leaky accumulator with an enter threshold and a leave
//! timeout. [`PresenceService`] wires it to the audio feature stream, the event
//! bus (punches) and an evidence channel, and publishes
//! `Event::PresenceDetected` only when the fused state changes.
//!
//! Adding a sensor: implement [`PresenceSource`] (or just hold a
//! [`PresenceService::evidence_sender`] and send `Evidence`) and give it a
//! `presence.source_weights` entry. `ArenaManager` is untouched; it only sees
//! `PresenceDetected`.
//!
//! Manual overrides (API) use [`PresenceService::manual_sender`] and are applied
//! to the fusion, never published directly. On `ScheduleChanged{active:true}`
//! the current state is re-published if present (the arena ignores presence
//! while scheduled off).
//!
//! Hook: a YAMNet classifier (Speech/Laughter/Shout/Footsteps) can sit inside
//! `MicSource::observe`, run only when the near-field gate passes, and scale
//! the returned units by class confidence.

use super::audio_frontend::{FrameFeatures, FRAME_SECS, SILENCE_DB};
use crate::config::PresenceConfig;
pub use crate::core::events::SensorMode;
use crate::core::events::PresenceSourceAge;
use crate::core::{Event, SharedEventBus};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::{mpsc, RwLock};
use tracing::info;

pub const SOURCE_MIC: &str = "mic";
pub const SOURCE_PUNCH: &str = "punch";
pub const SOURCE_RADAR: &str = "radar";

/// One piece of presence evidence. `units` are evidence-seconds before the
/// source weight: 1.0 ~ one second of unambiguous presence.
#[derive(Clone, Debug, PartialEq)]
pub struct Evidence {
    pub source: &'static str,
    pub units: f32,
}

/// A presence sensor: turns its native input into evidence.
pub trait PresenceSource {
    type Input;
    fn name(&self) -> &'static str;
    /// Evidence units for this observation, if any.
    fn observe(&mut self, input: &Self::Input, cfg: &PresenceConfig) -> Option<f32>;
}

/// Near-field microphone source: VAD + margin over the adaptive noise floor + margin over the
/// room baseline. Accepts any human sound, not just shouts. The noise floor follows the quiet
/// gaps, so loud moments of steady music or crowd noise clear it; the baseline (a low percentile
/// of the last `mic_baseline_window_sec`) sits at the steady level and rejects them.
#[derive(Debug, Default)]
pub struct MicSource {
    baseline: RoomBaseline,
}

/// Seconds of history before the baseline check applies (a fresh brain has no room level yet).
const BASELINE_WARMUP_SEC: f32 = 2.0;

/// Rolling percentile of the band level: a ring of 1 dB bins and their histogram, so an update is
/// O(1) and a query O(bins) on a window of thousands of frames.
#[derive(Debug, Default)]
pub struct RoomBaseline {
    ring: std::collections::VecDeque<u8>,
    hist: Vec<u32>,
}

impl RoomBaseline {
    const MIN_DB: f32 = -120.0;
    const BINS: usize = 121; // -120..=0 dB

    fn bin(db: f32) -> u8 {
        (db - Self::MIN_DB).round().clamp(0.0, (Self::BINS - 1) as f32) as u8
    }

    /// Add one frame's band level; keep at most `window` frames.
    pub fn push(&mut self, db: f32, window: usize) {
        if self.hist.is_empty() {
            self.hist = vec![0; Self::BINS];
        }
        let b = Self::bin(db);
        self.ring.push_back(b);
        self.hist[b as usize] += 1;
        while self.ring.len() > window.max(1) {
            if let Some(old) = self.ring.pop_front() {
                self.hist[old as usize] -= 1;
            }
        }
    }

    pub fn len(&self) -> usize {
        self.ring.len()
    }

    /// The `p` (0..1) percentile in dB, `None` before any frame.
    pub fn percentile(&self, p: f32) -> Option<f32> {
        let n = self.ring.len();
        if n == 0 {
            return None;
        }
        let rank = ((p.clamp(0.0, 1.0) * n as f32).ceil() as usize).clamp(1, n);
        let mut seen = 0;
        for (i, c) in self.hist.iter().enumerate() {
            seen += *c as usize;
            if seen >= rank {
                return Some(Self::MIN_DB + i as f32);
            }
        }
        None
    }
}

impl PresenceSource for MicSource {
    type Input = FrameFeatures;

    fn name(&self) -> &'static str {
        SOURCE_MIC
    }

    fn observe(&mut self, f: &FrameFeatures, cfg: &PresenceConfig) -> Option<f32> {
        // Every real frame feeds the baseline, also the ones that count as voice: a steady
        // sound (music, crowd) becomes the baseline within the window.
        if f.band_db >= SILENCE_DB {
            let window = (cfg.mic_baseline_window_sec / FRAME_SECS).round() as usize;
            self.baseline.push(f.band_db, window);
        }
        let margin =
            cfg.mic_margin_db + if f.playback_active { cfg.mic_playback_margin_db } else { 0.0 };
        if f.vad_prob <= cfg.mic_vad_threshold || f.db_above_floor < margin {
            return None;
        }
        if cfg.mic_baseline_margin_db > 0.0
            && self.baseline.len() as f32 * FRAME_SECS >= BASELINE_WARMUP_SEC
            && self
                .baseline
                .percentile(cfg.mic_baseline_percentile)
                .is_some_and(|b| f.band_db - b < cfg.mic_baseline_margin_db)
        {
            return None;
        }
        // 0.75 at the margin, 1.0 at margin + 5 dB.
        let strength = (0.75 +(f.db_above_floor - margin) / 20.0).min(1.0);
        Some(strength * FRAME_SECS)
    }
}

/// Punching-bag source: any punch is strong evidence.
#[derive(Debug, Default)]
pub struct PunchSource;

impl PresenceSource for PunchSource {
    type Input = f32; // punch power (unused for now; any punch counts)

    fn name(&self) -> &'static str {
        SOURCE_PUNCH
    }

    fn observe(&mut self, _power: &f32, cfg: &PresenceConfig) -> Option<f32> {
        Some(cfg.punch_units)
    }
}

/// Station radar source: the station's own presence bool, nothing else (static energy falls
/// with distance, so no energy threshold here). Fed by `Event::StationRadar`.
#[derive(Debug, Default)]
pub struct RadarSource;

impl PresenceSource for RadarSource {
    type Input = bool; // radar presence bool

    fn name(&self) -> &'static str {
        SOURCE_RADAR
    }

    fn observe(&mut self, present: &bool, cfg: &PresenceConfig) -> Option<f32> {
        present.then_some(cfg.radar_units)
    }
}

/// Which sensor counts right now: the dashboard switch wins, otherwise the radar counts only
/// while the station answers (Yarden 30.11, no-sensor mode A).
pub fn sensor_mode(cfg: &PresenceConfig, station_up: bool) -> SensorMode {
    if cfg.no_sensor {
        SensorMode::NoSensorSwitch
    } else if station_up {
        SensorMode::Radar
    } else {
        SensorMode::NoSensorAuto
    }
}

/// The fusion config for `mode`: without the radar, radar evidence weighs nothing and the
/// arena goes back to STANDBY after `no_sensor_leave_timeout_sec` without voice or a punch.
/// With the radar, voice weighs nothing unless `mic_with_radar` (party noise, 11.12).
pub fn effective(cfg: &PresenceConfig, mode: SensorMode) -> PresenceConfig {
    let mut c = cfg.clone();
    if mode == SensorMode::Radar && !cfg.mic_with_radar {
        c.source_weights.insert(SOURCE_MIC.to_string(), 0.0);
    }
    if mode != SensorMode::Radar {
        c.source_weights.insert(SOURCE_RADAR.to_string(), 0.0);
        c.leave_timeout_sec = cfg.no_sensor_leave_timeout_sec;
    }
    c
}

/// Pure fusion core. Time is passed in (monotonic, since an arbitrary epoch),
/// so tests drive it with synthetic clocks.
#[derive(Debug, Default)]
pub struct PresenceFusion {
    score: f32,
    present: bool,
    last_update: Duration,
    last_evidence: Duration,
    started: bool,
    /// Last time each source gave (weighted > 0) evidence.
    last_by_source: std::collections::BTreeMap<&'static str, Duration>,
}

impl PresenceFusion {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn present(&self) -> bool {
        self.present
    }

    fn weight(cfg: &PresenceConfig, source: &str) -> f32 {
        cfg.source_weights.get(source).copied().unwrap_or(cfg.default_weight)
    }

    fn advance(&mut self, now: Duration, cfg: &PresenceConfig) {
        if !self.started {
            self.started = true;
            self.last_update = now;
            return;
        }
        let dt = now.saturating_sub(self.last_update).as_secs_f32();
        self.last_update = now.max(self.last_update);
        self.score = (self.score - cfg.decay_per_sec * dt).max(0.0);
    }

    /// Detail for the dashboard at `now` (see `Event::PresenceStatus`).
    pub fn status(&self, now: Duration, cfg: &PresenceConfig, sensor: SensorMode) -> Event {
        let leave_in_sec = self
            .present
            .then(|| (cfg.leave_timeout_sec - now.saturating_sub(self.last_evidence).as_secs_f32()).max(0.0));
        Event::PresenceStatus {
            present: self.present,
            // Decay since the last update is applied lazily; show the current value.
            score: (self.score - cfg.decay_per_sec * now.saturating_sub(self.last_update).as_secs_f32()).max(0.0),
            enter_threshold: cfg.enter_threshold,
            max_score: cfg.max_score.max(cfg.enter_threshold),
            leave_in_sec,
            sources: self
                .last_by_source
                .iter()
                .map(|(k, t)| PresenceSourceAge { source: (*k).to_string(), age_sec: now.saturating_sub(*t).as_secs_f32() })
                .collect(),
            sensor,
        }
    }

    /// Add evidence at `now`. Returns the new state if it changed.
    pub fn add(&mut self, now: Duration, ev: &Evidence, cfg: &PresenceConfig) -> Option<bool> {
        self.advance(now, cfg);
        let units = ev.units * Self::weight(cfg, ev.source);
        if units <= 0.0 {
            return None;
        }
        self.last_evidence = now;
        self.last_by_source.insert(ev.source, now);
        self.score = (self.score + units).min(cfg.max_score.max(cfg.enter_threshold));
        if !self.present && self.score >= cfg.enter_threshold {
            self.present = true;
            return Some(true);
        }
        None
    }

    /// Operator override: force the fused state at `now`. Returns the new
    /// state if it changed. Forcing present seeds the score and the leave
    /// timer as if enough evidence had just arrived, so the normal leave
    /// timeout applies afterwards.
    pub fn force(&mut self, now: Duration, present: bool, cfg: &PresenceConfig) -> Option<bool> {
        self.advance(now, cfg);
        let changed = self.present != present;
        self.present = present;
        if present {
            self.last_evidence = now;
            self.score = cfg.enter_threshold;
        } else {
            self.score = 0.0;
        }
        changed.then_some(present)
    }

    /// Advance time without evidence (call periodically). Returns the new
    /// state if it changed.
    pub fn tick(&mut self, now: Duration, cfg: &PresenceConfig) -> Option<bool> {
        self.advance(now, cfg);
        if self.present
            && now.saturating_sub(self.last_evidence).as_secs_f32() >= cfg.leave_timeout_sec
        {
            self.present = false;
            self.score = 0.0;
            return Some(false);
        }
        None
    }
}

/// Inputs to one fusion step of the runtime loop.
#[derive(Default)]
struct Step {
    evidence: Vec<Evidence>,
    /// Manual override from the API (`Some(present)`).
    force: Option<bool>,
    /// The schedule just turned on.
    schedule_resumed: bool,
}

/// Apply one step at `now`; returns the `PresenceDetected` values to publish,
/// in order. Normally one per fused-state change. Additionally, when the
/// schedule resumes while fused presence is "present", the current state is
/// re-published: `ArenaManager` ignored the earlier event while scheduled off
/// and nothing else would tell it a player is still there.
fn step(fusion: &mut PresenceFusion, now: Duration, cfg: &PresenceConfig, s: Step) -> Vec<bool> {
    let mut out = Vec::new();
    for e in &s.evidence {
        out.extend(fusion.add(now, e, cfg));
    }
    out.extend(fusion.tick(now, cfg));
    if let Some(p) = s.force {
        out.extend(fusion.force(now, p, cfg));
    }
    // A resume re-fire is only needed if this step did not already publish
    // the (present) state itself.
    if s.schedule_resumed && fusion.present() && out.last() != Some(&true) {
        out.push(true);
    }
    out
}

/// Runtime glue. Owns the fusion and publishes `PresenceDetected` on changes.
pub struct PresenceService {
    config: Arc<RwLock<PresenceConfig>>,
    /// Values the live tuning resets to: the config as loaded, or as last saved.
    tuning_base: crate::services::tuning::TuningBase<PresenceConfig>,
    store: Option<Arc<crate::services::config_store::ConfigStore>>,
    event_bus: SharedEventBus,
    #[allow(dead_code)] // kept for evidence_sender (extra sensors not yet wired)
    tx: mpsc::UnboundedSender<Evidence>,
    rx: std::sync::Mutex<Option<mpsc::UnboundedReceiver<Evidence>>>,
    manual_tx: mpsc::UnboundedSender<bool>,
    manual_rx: std::sync::Mutex<Option<mpsc::UnboundedReceiver<bool>>>,
}

impl PresenceService {
    pub fn new(config: PresenceConfig, event_bus: SharedEventBus) -> Self {
        let (tx, rx) = mpsc::unbounded_channel();
        let (manual_tx, manual_rx) = mpsc::unbounded_channel();
        Self {
            manual_tx,
            manual_rx: std::sync::Mutex::new(Some(manual_rx)),
            tuning_base: crate::services::tuning::TuningBase::new(config.clone()),
            store: None,
            config: Arc::new(RwLock::new(config)),
            event_bus,
            tx,
            rx: std::sync::Mutex::new(Some(rx)),
        }
    }

    /// The live config (the switch below changes it).
    #[cfg(test)]
    pub async fn config(&self) -> PresenceConfig {
        self.config.read().await.clone()
    }

    /// Where Save writes the tuned values (the `presence` section).
    pub fn with_config_store(mut self, store: Arc<crate::services::config_store::ConfigStore>) -> Self {
        self.store = Some(store);
        self
    }

    /// Live tuning (services/tuning.rs): current values, defaults and descriptors.
    pub async fn tuning_state(&self) -> crate::services::tuning::TuningState<PresenceConfig> {
        self.tuning_base.state(&self.config).await
    }

    /// Partial update, clamped; applies on the next fusion step.
    pub async fn tuning_apply(&self, updates: &serde_json::Map<String, serde_json::Value>) -> Result<(), String> {
        self.tuning_base.apply(&self.config, updates).await
    }

    /// Back to the config as loaded or last saved.
    pub async fn tuning_reset(&self) {
        self.tuning_base.reset(&self.config).await
    }

    /// Store the live values in the `presence` config section.
    pub async fn tuning_save(&self) -> Result<(), String> {
        self.tuning_base.save(&self.config, self.store.as_ref()).await
    }

    /// The dashboard "no sensor" switch; the running loop picks it up on its next step.
    pub async fn set_no_sensor(&self, on: bool) {
        self.config.write().await.no_sensor = on;
    }

    /// Handle for additional sensors (radar, motion...) to report evidence.
    #[allow(dead_code)] // reserved for additional sensors (motion)
    pub fn evidence_sender(&self) -> mpsc::UnboundedSender<Evidence> {
        self.tx.clone()
    }

    /// Handle for manual (API) presence overrides: `true` = force present,
    /// `false` = force absent. The override goes through the fusion, so the
    /// fused state stays the single source of truth and `PresenceDetected` is
    /// published only if the state actually changes.
    pub fn manual_sender(&self) -> mpsc::UnboundedSender<bool> {
        self.manual_tx.clone()
    }

    /// Spawn the service. `features` is `AudioManager::subscribe_features()`.
    /// Call once.
    pub fn start(
        self: Arc<Self>,
        mut features: tokio::sync::watch::Receiver<Option<FrameFeatures>>,
    ) {
        let Some(mut ev_rx) = self.rx.lock().ok().and_then(|mut g| g.take()) else { return };
        let Some(mut manual_rx) = self.manual_rx.lock().ok().and_then(|mut g| g.take()) else {
            return;
        };
        let mut bus_rx = self.event_bus.subscribe_named("presence");
        tokio::spawn(async move {
            let epoch = tokio::time::Instant::now();
            let mut fusion = PresenceFusion::new();
            let mut mic = MicSource::default();
            let mut punch = PunchSource;
            let mut radar = RadarSource;
            let mut last_index: Option<u64> = None;
            let mut ticker = tokio::time::interval(Duration::from_millis(250));
            let mut last_status = tokio::time::Instant::now() - Duration::from_secs(10);
            let mut features_open = true;
            let mut station_up = false;
            // The radar counts only while its reports keep coming (a station without a working
            // radar still answers).
            let mut last_radar: Option<tokio::time::Instant> = None;
            let mut last_mode: Option<SensorMode> = None;
            loop {
                let mut st = Step::default();
                // Sources read the raw config; the fusion gets the mode's config (below).
                let cfg = self.config.read().await.clone();
                tokio::select! {
                    r = features.changed(), if features_open => {
                        if r.is_err() {
                            features_open = false;
                            continue;
                        }
                        let Some(f) = features.borrow_and_update().clone() else { continue };
                        // Credit frames skipped by the lossy watch channel (up to 8).
                        let missed = match last_index {
                            Some(l) if f.index > l => ((f.index - l) as usize).clamp(1, 8),
                            _ => 1,
                        };
                        last_index = Some(f.index);
                        if let Some(u) = mic.observe(&f, &cfg) {
                            st.evidence.push(Evidence { source: mic.name(), units: u * missed as f32 });
                        }
                    }
                    r = bus_rx.recv() => {
                        match r {
                            Some(Event::PunchDetected { power, .. }) => {
                                if let Some(u) = punch.observe(&power, &cfg) {
                                    st.evidence.push(Evidence { source: punch.name(), units: u });
                                }
                            }
                            Some(Event::StationRadar { present, .. }) => {
                                station_up = true; // radar data proves the link
                                last_radar = Some(tokio::time::Instant::now());
                                if let Some(u) = radar.observe(&present, &cfg) {
                                    st.evidence.push(Evidence { source: radar.name(), units: u });
                                }
                            }
                            Some(Event::ScheduleChanged { active: true }) => st.schedule_resumed = true,
                            Some(Event::StationConnected { .. }) => station_up = true,
                            Some(Event::StationDisconnected { .. }) => station_up = false,
                            None => break,
                            _ => {}
                        }
                    }
                    Some(e) = ev_rx.recv() => st.evidence.push(e),
                    Some(p) = manual_rx.recv() => st.force = Some(p),
                    _ = ticker.tick() => {}
                }
                let radar_fresh = last_radar
                    .is_some_and(|t| t.elapsed().as_secs_f32() < cfg.radar_stale_sec);
                let mode = sensor_mode(&cfg, station_up && radar_fresh);
                let cfg = effective(&cfg, mode);
                let changes = step(&mut fusion, epoch.elapsed(), &cfg, st);
                let changed = !changes.is_empty();
                for detected in changes {
                    info!("Fused presence -> {detected}");
                    self.event_bus.publish(Event::PresenceDetected { detected });
                }
                // The dashboard detail: at most once a second, and right after a change of state or mode.
                let mode_changed = last_mode.replace(mode) != Some(mode);
                if changed || mode_changed || last_status.elapsed() >= Duration::from_secs(1) {
                    last_status = tokio::time::Instant::now();
                    self.event_bus.publish(fusion.status(epoch.elapsed(), &cfg, mode));
                }
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Live tuning changes the config the fusion reads; Save stores only what differs from the
    /// built-in defaults (plus keys already stored); Reset returns to the saved values.
    #[tokio::test]
    async fn tuning_applies_live_and_saves_to_the_presence_section() {
        let db = std::sync::Arc::new(crate::services::database_manager::DatabaseManager::new("sqlite::memory:").await.unwrap());
        let store = db.config();
        store.set_section("presence", serde_json::json!({"no_sensor": true}), "test").await.unwrap();
        let bus: SharedEventBus = std::sync::Arc::new(crate::core::EventBus::new(10));
        let svc = PresenceService::new(PresenceConfig::default(), bus).with_config_store(store.clone());
        let upd = serde_json::json!({"leave_timeout_sec": 90.0, "mic_with_radar": true});
        svc.tuning_apply(upd.as_object().unwrap()).await.unwrap();
        assert_eq!(svc.config().await.leave_timeout_sec, 90.0);
        assert!(svc.tuning_state().await.modified.contains(&"leave_timeout_sec"));
        svc.tuning_save().await.unwrap();
        let stored = store.get_section("presence").await.unwrap().unwrap();
        assert_eq!(stored, serde_json::json!({"no_sensor": true, "leave_timeout_sec": 90.0, "mic_with_radar": true}));
        svc.tuning_apply(serde_json::json!({"leave_timeout_sec": 20.0}).as_object().unwrap()).await.unwrap();
        svc.tuning_reset().await;
        assert_eq!(svc.config().await.leave_timeout_sec, 90.0, "reset goes back to the saved value");
        assert_eq!(svc.tuning_state().await.builtin["leave_timeout_sec"], serde_json::json!(60.0));
    }

    /// Defaults without the room baseline: the mic tests below feed steady synthetic speech, which
    /// the baseline (rightly) takes for steady noise after a while. The baseline has its own tests.
    fn cfg() -> PresenceConfig {
        PresenceConfig { mic_baseline_margin_db: 0.0, ..PresenceConfig::default() }
    }

    fn frame(i: u64, above: f32, vad: f32) -> FrameFeatures {
        FrameFeatures {
            index: i,
            band_db: -50.0 + above,
            noise_floor_db: -50.0,
            db_above_floor: above,
            vad_prob: vad,
            pitch_hz: 0.0,
            pitch_conf: 0.0,
            spectral_centroid_hz: 600.0,
            spectral_tilt_db_per_khz: -20.0,
            spectral_flatness: 0.5,
            playback_active: false,
        }
    }

    /// Drive fusion with per-frame mic features; returns (time_sec, state) changes.
    fn run_mic(
        fusion: &mut PresenceFusion,
        cfg: &PresenceConfig,
        frames: impl Iterator<Item = FrameFeatures>,
    ) -> Vec<(f32, bool)> {
        let mut mic = MicSource::default();
        let mut out = vec![];
        for f in frames {
            let now = Duration::from_secs_f32(f.index as f32 * FRAME_SECS);
            if let Some(u) = mic.observe(&f, cfg) {
                if let Some(s) = fusion.add(now, &Evidence { source: SOURCE_MIC, units: u }, cfg) {
                    out.push((now.as_secs_f32(), s));
                }
            }
            if let Some(s) = fusion.tick(now, cfg) {
                out.push((now.as_secs_f32(), s));
            }
        }
        out
    }

    fn frames_for(s: f32) -> u64 {
        (s / FRAME_SECS) as u64
    }

    #[test]
    fn radar_presence_enters_and_leaves() {
        let c = cfg();
        let mut radar = RadarSource;
        let mut f = PresenceFusion::new();
        assert_eq!(radar.observe(&false, &c), None, "no target, no evidence");
        let mut entered = None;
        // Station radar events arrive about every 500 ms while a target is seen.
        for i in 0..8 {
            let now = Duration::from_millis(500 * i);
            let u = radar.observe(&true, &c).unwrap();
            if f.add(now, &Evidence { source: SOURCE_RADAR, units: u }, &c) == Some(true) {
                entered = Some(now);
            }
        }
        assert!(entered.is_some_and(|t| t <= Duration::from_secs(3)), "{entered:?}");
        assert!(f.present());
        // Radar stops reporting a target: leaves after the timeout.
        assert_eq!(f.tick(Duration::from_secs(3 + 30), &c), None);
        assert_eq!(f.tick(Duration::from_secs(3 + 61), &c), Some(false));
    }

    #[tokio::test]
    async fn station_radar_event_drives_presence_service() {
        let bus: SharedEventBus = Arc::new(crate::core::EventBus::new(100));
        let mut rx = bus.subscribe();
        let svc = Arc::new(PresenceService::new(PresenceConfig::default(), bus.clone()));
        let (_ftx, frx) = tokio::sync::watch::channel(None);
        svc.start(frx);
        tokio::task::yield_now().await;
        for _ in 0..4 {
            bus.publish(Event::StationRadar {
                present: true,
                distance_cm: Some(300),
                moving_energy: 0,
                static_energy: 25,
            });
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        let got = tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                if let Some(Event::PresenceDetected { detected }) = rx.recv().await {
                    return detected;
                }
            }
        })
        .await;
        assert_eq!(got, Ok(true));
    }

    #[test]
    fn steady_party_noise_never_triggers() {
        // Distant party: VAD fires constantly (vocals) but the adaptive floor
        // follows, so the margin stays ~0-3 dB.
        let c = cfg();
        let mut f = PresenceFusion::new();
        let ev = run_mic(
            &mut f,
            &c,
            (0..frames_for(600.0)).map(|i| frame(i, (i % 7) as f32 * 0.5, 0.9)),
        );
        assert!(ev.is_empty());
        assert!(!f.present());
    }

    #[test]
    fn loud_non_voice_noise_does_not_trigger() {
        let c = cfg();
        let mut f = PresenceFusion::new();
        let ev = run_mic(&mut f, &c, (0..frames_for(30.0)).map(|i| frame(i, 25.0, 0.1)));
        assert!(ev.is_empty());
    }

    #[test]
    fn sporadic_bursts_do_not_trigger() {
        // 0.4 s near-field-looking burst every 8 s for 10 minutes.
        let c = cfg();
        let mut f = PresenceFusion::new();
        let ev = run_mic(
            &mut f,
            &c,
            (0..frames_for(600.0)).map(|i| {
                let t = i as f32 * FRAME_SECS;
                frame(i, if t % 8.0 < 0.4 { 15.0 } else { 0.0 }, 0.9)
            }),
        );
        assert!(ev.is_empty());
    }

    #[test]
    fn normal_talking_triggers_within_2s() {
        let c = cfg();
        let mut f = PresenceFusion::new();
        let start = frames_for(5.0);
        let ev = run_mic(
            &mut f,
            &c,
            (0..frames_for(10.0)).map(|i| {
                let on = i >= start;
                frame(i, if on { 12.0 } else { 0.0 }, if on { 0.9 } else { 0.1 })
            }),
        );
        assert_eq!(ev.len(), 1);
        assert!(ev[0].1);
        let latency = ev[0].0 - 5.0;
        assert!(latency <= 2.0, "latency {latency}");
        assert!(latency >= 0.5, "hysteresis: should not fire instantly, got {latency}");
    }

    #[test]
    fn intermittent_talking_still_triggers() {
        // 50% speech duty cycle (pauses between words), ~0.5 s on / 0.5 s off.
        let c = cfg();
        let mut f = PresenceFusion::new();
        let ev = run_mic(
            &mut f,
            &c,
            (0..frames_for(15.0)).map(|i| {
                let on = (i / 30) % 2 == 0;
                frame(i, if on { 14.0 } else { 0.0 }, if on { 0.9 } else { 0.1 })
            }),
        );
        assert_eq!(ev.first().map(|e| e.1), Some(true));
        assert!(ev[0].0 <= 8.0, "entered at {}", ev[0].0);
    }

    #[test]
    fn punch_counts_as_presence() {
        let c = cfg();
        let mut f = PresenceFusion::new();
        let u = PunchSource.observe(&5.0, &c).unwrap();
        let r = f.add(Duration::from_secs(3), &Evidence { source: SOURCE_PUNCH, units: u }, &c);
        assert_eq!(r, Some(true));
    }

    #[test]
    fn weights_scale_evidence() {
        let mut c = cfg();
        c.source_weights.insert(SOURCE_PUNCH.into(), 0.3);
        let mut f = PresenceFusion::new();
        let e = Evidence { source: SOURCE_PUNCH, units: 1.0 };
        assert_eq!(f.add(Duration::from_secs(0), &e, &c), None);
        assert_eq!(f.add(Duration::from_millis(100), &e, &c), None);
        assert_eq!(f.add(Duration::from_millis(200), &e, &c), None);
        assert_eq!(f.add(Duration::from_millis(300), &e, &c), Some(true));
    }

    #[test]
    fn unknown_source_uses_default_weight() {
        let mut c = cfg();
        c.default_weight = 2.0;
        let mut f = PresenceFusion::new();
        let e = Evidence { source: "motion", units: 0.5 };
        assert_eq!(f.add(Duration::ZERO, &e, &c), Some(true));
    }

    #[test]
    fn leave_after_timeout_and_events_only_on_change() {
        let mut c = cfg();
        c.leave_timeout_sec = 30.0;
        let mut f = PresenceFusion::new();
        let punch = Evidence { source: SOURCE_PUNCH, units: 1.0 };
        let mut changes = vec![];
        // Punches every 5 s for 20 s: one enter event, no repeats.
        for s in (0..=20).step_by(5) {
            if let Some(x) = f.add(Duration::from_secs(s), &punch, &c) {
                changes.push((s, x));
            }
        }
        assert_eq!(changes, vec![(0, true)]);
        // Last evidence at 20 s: still present at +29 s, gone at +30 s, one leave event.
        for s in 21..=100u64 {
            if let Some(x) = f.tick(Duration::from_secs(s), &c) {
                changes.push((s, x));
            }
        }
        assert_eq!(changes, vec![(0, true), (50, false)]);
        assert!(!f.present());
    }

    #[test]
    fn evidence_resets_leave_timer() {
        let mut c = cfg();
        c.leave_timeout_sec = 10.0;
        let mut f = PresenceFusion::new();
        let punch = Evidence { source: SOURCE_PUNCH, units: 1.0 };
        f.add(Duration::from_secs(0), &punch, &c);
        assert_eq!(f.tick(Duration::from_secs(9), &c), None);
        f.add(Duration::from_secs(9), &punch, &c);
        assert_eq!(f.tick(Duration::from_secs(18), &c), None);
        assert_eq!(f.tick(Duration::from_secs(19), &c), Some(false));
    }

    #[test]
    fn can_reenter_after_leaving() {
        let mut c = cfg();
        c.leave_timeout_sec = 5.0;
        let mut f = PresenceFusion::new();
        let punch = Evidence { source: SOURCE_PUNCH, units: 1.0 };
        assert_eq!(f.add(Duration::ZERO, &punch, &c), Some(true));
        assert_eq!(f.tick(Duration::from_secs(5), &c), Some(false));
        assert_eq!(f.add(Duration::from_secs(6), &punch, &c), Some(true));
    }

    #[test]
    fn playback_raises_mic_margin() {
        let c = cfg();
        let mut m = MicSource::default();
        let mut fr = frame(0, 12.0, 0.9);
        assert!(m.observe(&fr, &c).is_some());
        fr.playback_active = true;
        assert!(m.observe(&fr, &c).is_none());
    }

    #[test]
    fn config_defaults_via_serde() {
        let c: PresenceConfig = serde_yaml::from_str("leave_timeout_sec: 12").unwrap();
        assert_eq!(c.leave_timeout_sec, 12.0);
        assert_eq!(c.enter_threshold, 1.0);
        assert_eq!(c.source_weights.get("punch"), Some(&1.0));
    }

    fn punch() -> Evidence {
        Evidence { source: SOURCE_PUNCH, units: 1.0 }
    }

    fn secs(s: u64) -> Duration {
        Duration::from_secs(s)
    }

    fn ev(e: Evidence) -> Step {
        Step { evidence: vec![e], ..Default::default() }
    }

    fn force(p: bool) -> Step {
        Step { force: Some(p), ..Default::default() }
    }

    fn resume() -> Step {
        Step { schedule_resumed: true, ..Default::default() }
    }

    #[test]
    fn resume_refires_when_present() {
        let c = cfg();
        let mut f = PresenceFusion::new();
        assert_eq!(step(&mut f, secs(0), &c, ev(punch())), vec![true]);
        assert_eq!(step(&mut f, secs(5), &c, resume()), vec![true]);
    }

    #[test]
    fn resume_does_not_refire_when_absent() {
        let c = cfg();
        let mut f = PresenceFusion::new();
        assert!(step(&mut f, secs(0), &c, resume()).is_empty());
        // Left, then resume: still nothing.
        step(&mut f, secs(1), &c, ev(punch()));
        assert_eq!(step(&mut f, secs(1000), &c, Step::default()), vec![false]);
        assert!(step(&mut f, secs(1001), &c, resume()).is_empty());
    }

    #[test]
    fn resume_in_same_step_as_enter_publishes_once() {
        let c = cfg();
        let mut f = PresenceFusion::new();
        let s = Step { evidence: vec![punch()], schedule_resumed: true, ..Default::default() };
        assert_eq!(step(&mut f, secs(0), &c, s), vec![true]);
    }

    #[test]
    fn manual_force_consistent_with_fusion() {
        let c = cfg();
        let mut f = PresenceFusion::new();
        // Manual absent while already absent: no event.
        assert!(step(&mut f, secs(0), &c, force(false)).is_empty());
        // Manual present: one event, fused state present.
        assert_eq!(step(&mut f, secs(1), &c, force(true)), vec![true]);
        assert!(f.present());
        // Repeated manual present and real evidence: no duplicate events.
        assert!(step(&mut f, secs(2), &c, force(true)).is_empty());
        assert!(step(&mut f, secs(3), &c, ev(punch())).is_empty());
        // Manual left: one event, stays absent without evidence.
        assert_eq!(step(&mut f, secs(4), &c, force(false)), vec![false]);
        assert!(!f.present());
        assert!(step(&mut f, secs(5), &c, Step::default()).is_empty());
        // Forced present then leaves via the normal leave timer.
        step(&mut f, secs(10), &c, force(true));
        let later = secs(10) + Duration::from_secs_f32(c.leave_timeout_sec);
        assert_eq!(step(&mut f, later, &c, Step::default()), vec![false]);
    }

    #[test]
    fn manual_present_while_scheduled_off_refires_on_resume() {
        let c = cfg();
        let mut f = PresenceFusion::new();
        step(&mut f, secs(0), &c, force(true));
        assert_eq!(step(&mut f, secs(10), &c, resume()), vec![true]);
    }

    fn drain(rx: &mut crate::core::Subscription) -> Vec<bool> {
        let mut v = vec![];
        while let Some(e) = rx.try_recv() {
            if let Event::PresenceDetected { detected } = e {
                v.push(detected);
            }
        }
        v
    }

    #[tokio::test]
    async fn service_routes_manual_and_resume_through_fusion() {
        use crate::core::EventBus;
        let bus = Arc::new(EventBus::new(64));
        let mut rx = bus.subscribe();
        let svc = Arc::new(PresenceService::new(cfg(), bus.clone()));
        let manual = svc.manual_sender();
        let (_ftx, frx) = tokio::sync::watch::channel(None);
        svc.start(frx);
        let settle = || tokio::time::sleep(Duration::from_millis(100));
        manual.send(true).unwrap();
        settle().await;
        assert_eq!(drain(&mut rx), vec![true]);
        bus.publish(Event::ScheduleChanged { active: true });
        settle().await;
        assert_eq!(drain(&mut rx), vec![true]);
        manual.send(false).unwrap();
        settle().await;
        assert_eq!(drain(&mut rx), vec![false]);
        bus.publish(Event::ScheduleChanged { active: true });
        settle().await;
        assert!(drain(&mut rx).is_empty());
    }

    #[test]
    fn status_reports_score_leave_timer_and_source_ages() {
        let c = cfg();
        let mut f = PresenceFusion::new();
        let t0 = Duration::from_secs(10);
        let big = Evidence { source: SOURCE_RADAR, units: 100.0 };
        assert_eq!(f.add(t0, &big, &c), Some(true));
        let Event::PresenceStatus { present, score, enter_threshold, leave_in_sec, sources, .. } =
            f.status(t0 + Duration::from_secs(2), &c, SensorMode::Radar)
        else {
            panic!("not a PresenceStatus")
        };
        assert!(present);
        assert!(score >= enter_threshold - 0.01 - c.decay_per_sec * 2.0);
        let left = leave_in_sec.expect("present has a leave timer");
        assert!((left - (c.leave_timeout_sec - 2.0)).abs() < 0.01, "{left}");
        assert_eq!(sources.len(), 1);
        assert_eq!(sources[0].source, SOURCE_RADAR);
        assert!((sources[0].age_sec - 2.0).abs() < 0.01);
        // Absent: no leave timer.
        let g = PresenceFusion::new();
        let Event::PresenceStatus { present, leave_in_sec, sources, .. } = g.status(t0, &c, SensorMode::Radar) else { panic!() };
        assert!(!present && leave_in_sec.is_none() && sources.is_empty());
    }

    // ---- No-sensor mode (Yarden 30.11, answer A): voice or a punch wakes SHOUT, 30 s without
    // either goes back to STANDBY; radar is ignored when the switch is on or the station is down.

    #[test]
    fn sensor_mode_follows_switch_and_station_link() {
        let mut c = cfg();
        assert_eq!(sensor_mode(&c, true), SensorMode::Radar);
        assert_eq!(sensor_mode(&c, false), SensorMode::NoSensorAuto);
        c.no_sensor = true;
        assert_eq!(sensor_mode(&c, true), SensorMode::NoSensorSwitch);
        assert_eq!(sensor_mode(&c, false), SensorMode::NoSensorSwitch);
    }

    #[test]
    fn without_sensor_voice_wakes_and_30s_quiet_leaves() {
        let c = effective(&cfg(), SensorMode::NoSensorAuto);
        assert_eq!(c.leave_timeout_sec, 30.0);
        let mut f = PresenceFusion::new();
        // Two seconds of near-field voice, then silence.
        let ev = run_mic(&mut f, &c, (0..frames_for(2.0)).map(|i| frame(i, 15.0, 0.9)));
        assert_eq!(ev.len(), 1);
        assert!(ev[0].1);
        assert_eq!(f.tick(Duration::from_secs_f32(2.0 + 29.0), &c), None);
        assert_eq!(f.tick(Duration::from_secs_f32(2.0 + 30.5), &c), Some(false));
    }

    #[test]
    fn a_punch_alone_wakes_without_sensor() {
        let c = effective(&cfg(), SensorMode::NoSensorSwitch);
        let mut f = PresenceFusion::new();
        let u = PunchSource.observe(&50.0, &c).unwrap();
        assert_eq!(f.add(Duration::from_secs(1), &Evidence { source: SOURCE_PUNCH, units: u }, &c), Some(true));
    }

    #[test]
    fn switch_ignores_a_radar_that_always_sees_someone() {
        let c = effective(&cfg(), SensorMode::NoSensorSwitch);
        let mut f = PresenceFusion::new();
        for i in 0..100 {
            let u = RadarSource.observe(&true, &c).unwrap();
            assert_eq!(f.add(Duration::from_millis(500 * i), &Evidence { source: SOURCE_RADAR, units: u }, &c), None);
        }
        assert!(!f.present());
        // With the radar trusted the leave timeout stays the configured one.
        assert_eq!(effective(&cfg(), SensorMode::Radar).leave_timeout_sec, cfg().leave_timeout_sec);
    }

    #[tokio::test]
    async fn service_switch_ignores_radar_and_reports_the_mode() {
        let bus: SharedEventBus = Arc::new(crate::core::EventBus::new(100));
        let mut rx = bus.subscribe();
        let svc = Arc::new(PresenceService::new(PresenceConfig::default(), bus.clone()));
        svc.set_no_sensor(true).await;
        let (_ftx, frx) = tokio::sync::watch::channel(None);
        svc.clone().start(frx);
        tokio::task::yield_now().await;
        bus.publish(Event::StationConnected { station_id: None, fw_version: None, name: None });
        for _ in 0..6 {
            bus.publish(Event::StationRadar { present: true, distance_cm: Some(300), moving_energy: 0, static_energy: 25 });
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        let mode = tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                match rx.recv().await {
                    Some(Event::PresenceDetected { detected }) => panic!("radar counted: {detected}"),
                    Some(Event::PresenceStatus { sensor, .. }) => return sensor,
                    _ => {}
                }
            }
        })
        .await
        .unwrap();
        assert_eq!(mode, SensorMode::NoSensorSwitch);
    }

    async fn wait_mode(rx: &mut crate::core::events::Subscription, m: SensorMode) {
        tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                if let Some(Event::PresenceStatus { sensor, .. }) = rx.recv().await {
                    if sensor == m {
                        return;
                    }
                }
            }
        })
        .await
        .unwrap_or_else(|_| panic!("no status with {m:?}"));
    }

    #[tokio::test]
    async fn service_falls_back_when_the_station_drops() {
        let bus: SharedEventBus = Arc::new(crate::core::EventBus::new(100));
        let mut rx = bus.subscribe();
        let svc = Arc::new(PresenceService::new(PresenceConfig::default(), bus.clone()));
        let (_ftx, frx) = tokio::sync::watch::channel(None);
        svc.clone().start(frx);
        tokio::task::yield_now().await;
        bus.publish(Event::StationConnected { station_id: None, fw_version: None, name: None });
        bus.publish(Event::StationRadar { present: false, distance_cm: None, moving_energy: 0, static_energy: 5 });
        wait_mode(&mut rx, SensorMode::Radar).await;
        bus.publish(Event::StationDisconnected { reason: "timeout".into() });
        wait_mode(&mut rx, SensorMode::NoSensorAuto).await;
    }

    // ---- Party noise (11.12): the radar decides while it reports; voice only without it, and
    // only over the room baseline.

    #[test]
    fn with_the_radar_voice_does_not_count() {
        let c = effective(&PresenceConfig::default(), SensorMode::Radar);
        let mut f = PresenceFusion::new();
        let ev = run_mic(&mut f, &c, (0..frames_for(10.0)).map(|i| frame(i, 25.0, 0.95)));
        assert!(ev.is_empty(), "{ev:?}");
        // Unless configured to.
        let c = effective(&PresenceConfig { mic_with_radar: true, ..cfg() }, SensorMode::Radar);
        let ev = run_mic(&mut PresenceFusion::new(), &c, (0..frames_for(3.0)).map(|i| frame(i, 25.0, 0.95)));
        assert_eq!(ev.first(), Some(&(ev[0].0, true)));
        // Without the radar voice counts again.
        let c = effective(&PresenceConfig::default(), SensorMode::NoSensorAuto);
        assert_eq!(c.source_weights.get(SOURCE_MIC), Some(&1.0));
    }

    /// Frame at `db` absolute band level over a -60 dB noise floor that has followed a quiet gap.
    fn party_frame(i: u64, db: f32) -> FrameFeatures {
        FrameFeatures { band_db: db, noise_floor_db: -60.0, db_above_floor: db + 60.0, ..frame(i, 0.0, 0.95) }
    }

    #[test]
    fn steady_music_over_the_floor_is_not_voice_but_a_shout_over_it_is() {
        let c = effective(&PresenceConfig::default(), SensorMode::NoSensorAuto);
        let mut mic = MicSource::default();
        let n = frames_for(30.0);
        // Party music around -30 dB (±3 dB), VAD fooled by vocals: 30 dB over the floor, but
        // never 8 dB over the room baseline.
        let counted = (0..n)
            .filter(|&i| mic.observe(&party_frame(i, -30.0 + 3.0 * ((i as f32) * 0.05).sin()), &c).is_some())
            .count();
        let warmup = (BASELINE_WARMUP_SEC / FRAME_SECS) as usize;
        assert!(counted <= warmup, "music counted as voice in {counted} frames (warm-up {warmup})");
        // Someone shouting at the station: 15 dB over the music.
        assert!(mic.observe(&party_frame(n, -15.0), &c).is_some());
        // The fusion stays absent with the music only and enters on a shout.
        let mut f = PresenceFusion::new();
        let mut mic = MicSource::default();
        let mut entered = None;
        for i in 0..frames_for(40.0) {
            let db = if i >= frames_for(35.0) { -15.0 } else { -30.0 };
            let now = Duration::from_secs_f32(i as f32 * FRAME_SECS);
            if let Some(u) = mic.observe(&party_frame(i, db), &c) {
                if f.add(now, &Evidence { source: SOURCE_MIC, units: u }, &c) == Some(true) {
                    entered = Some(now.as_secs_f32());
                }
            }
            if i == frames_for(34.0) {
                // Whatever warm-up evidence there was has leaked away by now.
                f.tick(now, &c);
            }
        }
        assert!(entered.is_some_and(|t| t >= 35.0 && t < 37.0), "{entered:?}");
    }

    #[test]
    fn baseline_percentile_and_window() {
        let mut b = RoomBaseline::default();
        assert_eq!(b.percentile(0.5), None);
        for db in [-50.0, -40.0, -30.0, -20.0, -10.0] {
            b.push(db, 4);
        }
        assert_eq!(b.len(), 4, "the oldest frame left the window");
        assert_eq!(b.percentile(0.0), Some(-40.0));
        assert_eq!(b.percentile(0.5), Some(-30.0));
        assert_eq!(b.percentile(1.0), Some(-10.0));
        b.push(-200.0, 4);
        assert_eq!(b.percentile(0.0), Some(-120.0), "clamped to the lowest bin");
    }

    #[tokio::test]
    async fn service_stops_trusting_a_silent_radar() {
        let bus: SharedEventBus = Arc::new(crate::core::EventBus::new(100));
        let mut rx = bus.subscribe();
        let cfg = PresenceConfig { radar_stale_sec: 0.3, ..PresenceConfig::default() };
        let svc = Arc::new(PresenceService::new(cfg, bus.clone()));
        let (_ftx, frx) = tokio::sync::watch::channel(None);
        svc.clone().start(frx);
        tokio::task::yield_now().await;
        // Connected but no radar report yet: voice counts.
        bus.publish(Event::StationConnected { station_id: None, fw_version: None, name: None });
        wait_mode(&mut rx, SensorMode::NoSensorAuto).await;
        bus.publish(Event::StationRadar { present: false, distance_cm: None, moving_energy: 0, static_energy: 5 });
        wait_mode(&mut rx, SensorMode::Radar).await;
        // The station still answers, the radar went quiet.
        wait_mode(&mut rx, SensorMode::NoSensorAuto).await;
    }
}
