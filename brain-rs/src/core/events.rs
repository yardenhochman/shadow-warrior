use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use std::sync::Arc;
use tokio::sync::broadcast;

/// Event bus for publishing and subscribing to system events
#[derive(Clone)]
pub struct EventBus {
    sender: broadcast::Sender<Event>,
}

impl EventBus {
    /// Create a new event bus with specified channel capacity
    pub fn new(capacity: usize) -> Self {
        let (sender, _) = broadcast::channel(capacity);
        Self { sender }
    }

    /// Publish an event to all subscribers
    pub fn publish(&self, event: Event) {
        // Ignore send errors (happens when no subscribers)
        let _ = self.sender.send(event);
    }

    /// Subscribe to all events published from now on. The subscription tolerates lag: a
    /// subscriber that falls more than the bus capacity behind skips the missed events (logged
    /// with the subscriber's source location) and carries on, instead of ending its loop.
    #[track_caller]
    pub fn subscribe(&self) -> Subscription {
        Subscription { rx: self.sender.subscribe(), at: std::panic::Location::caller() }
    }
}

/// One subscriber's view of the bus (see `EventBus::subscribe`). The only way to read events:
/// every consumer gets the same lag handling.
pub struct Subscription {
    rx: broadcast::Receiver<Event>,
    at: &'static std::panic::Location<'static>,
}

impl Subscription {
    /// The next event, waiting for one. `None` only once the bus is gone (shutdown).
    pub async fn recv(&mut self) -> Option<Event> {
        loop {
            match self.rx.recv().await {
                Ok(ev) => return Some(ev),
                Err(broadcast::error::RecvError::Lagged(n)) => self.lagged(n),
                Err(broadcast::error::RecvError::Closed) => return None,
            }
        }
    }

    /// The next event if one is queued, without waiting.
    pub fn try_recv(&mut self) -> Option<Event> {
        loop {
            match self.rx.try_recv() {
                Ok(ev) => return Some(ev),
                Err(broadcast::error::TryRecvError::Lagged(n)) => self.lagged(n),
                Err(_) => return None,
            }
        }
    }

    /// The subscription as a stream (ends with the bus), for SSE.
    pub fn into_stream(self) -> impl futures::Stream<Item = Event> + Send {
        futures::stream::unfold(self, |mut sub| async move { sub.recv().await.map(|ev| (ev, sub)) })
    }

    fn lagged(&self, n: u64) {
        SKIPPED_EVENTS.fetch_add(n, std::sync::atomic::Ordering::Relaxed);
        tracing::warn!("event subscriber at {} lagged: skipped {n} events", self.at);
    }
}

/// Events skipped by lagging subscribers since start, all buses (performance diagnostics).
static SKIPPED_EVENTS: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

pub fn skipped_events_total() -> u64 {
    SKIPPED_EVENTS.load(std::sync::atomic::Ordering::Relaxed)
}

impl Default for EventBus {
    fn default() -> Self {
        Self::new(1000)
    }
}

/// System-wide event types
/// One presence source and how long ago it last gave evidence (see `Event::PresenceStatus`).
/// Which presence sensor the fusion uses (see `Event::PresenceStatus`, services/presence.rs).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SensorMode {
    /// The station radar counts, with the normal leave timeout.
    Radar,
    /// The station does not answer: voice and punches only, short leave timeout.
    NoSensorAuto,
    /// The dashboard switch is on: the radar is ignored, short leave timeout.
    NoSensorSwitch,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PresenceSourceAge {
    pub source: String,
    pub age_sec: f32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", content = "data")]
pub enum Event {
    // System events
    SystemStartup,
    SystemShutdown,
    SystemError { error: String },

    // State machine events
    StateChanged {
        from: String,
        to: String,
        timestamp: DateTime<Utc>,
    },

    // Arena events
    SessionStarted { timestamp: DateTime<Utc> },
    SessionEnded { timestamp: DateTime<Utc> },
    PresenceDetected { detected: bool },
    /// Fused presence detail, about once a second (services/presence.rs): for the dashboard.
    /// `score` / `enter_threshold` / `max_score` are weighted evidence-seconds; `leave_in_sec` is
    /// the time left before an unrefreshed presence times out; `sources` lists the sources that
    /// ever gave evidence, with the time since their last evidence.
    PresenceStatus {
        present: bool,
        score: f32,
        enter_threshold: f32,
        max_score: f32,
        leave_in_sec: Option<f32>,
        sources: Vec<PresenceSourceAge>,
        sensor: SensorMode,
    },

    // Energy bar events. `EnergyChanged` reports the ACTIVE bar: the SHOUT bar while in SHOUT,
    // the FIGHT bar while in FIGHT (services/scoring.rs). The LED energy bar follows it.
    EnergyChanged { energy: f32, max_energy: f32 },
    /// The SHOUT bar reached its size (starts the FIGHT).
    EnergyFull,
    /// The FIGHT bar reached its size and was reset to 0. `n` = how many times it has filled in
    /// this fight (1, 2, ...). The LED module plays the explosion on it (it no longer cuts to another preset).
    FightBarFull { n: u32 },
    /// FIGHT is about to end for inactivity: `left_sec` until the timeout, inside the warning window `window_sec`
    /// (`arena.fight_inactivity_warn_sec`). Published by the arena's fight monitor about 4 times a second while it
    /// lasts; the heartbeat (services/heartbeat.rs) plays from it. A punch or shout ends it.
    FightInactivityWarning { left_sec: f32, window_sec: f32 },
    /// Points awarded for one punch in FIGHT (also added to the FIGHT bar). `intensity` 0..100
    /// is the awarded points as a share of the strongest possible punch: what the punch pulse
    /// renders (a normal punch is 20 with the defaults).
    /// `strong`: power >= `arena.strong_punch_power` (own colour and echo flashes). `timing`: the timing
    /// multiplier that applied (1 = none; the strip shows a cue above 1). `fall_sec`: the time the light
    /// segment now falling takes to reach the end (`arena.timing_fall_sec`).
    PunchScored { points: f32, intensity: f32, strong: bool, timing: f32, fall_sec: f32, festive: f32 },

    // LED effect presets (led/src/presets): the preset now showing in a mode. `mode` is
    // `shout` or `fight`, `preset` a registry name (`inferno`, `ice_ghost`, ...).
    PresetChanged { mode: String, preset: String },

    // Fight events
    FightStarted { timestamp: DateTime<Utc> },
    FightEnded {
        reason: FightEndReason,
        timestamp: DateTime<Utc>,
    },
    ActivityTimeout,

    // Audio events
    AudioDeviceConnected { device_name: String },
    AudioDeviceDisconnected,
    AudioError { error: String },
    ShoutDetected {
        intensity: f32,
        duration_sec: f32,
        level_db: f32,
        /// Mean dB over the noise floor of the shouty frames in this detection; scores the
        /// strong-shout modifier. Defaults to 30 (a normal shout, 1x) when a sender has none.
        #[serde(default = "default_shout_db_above_floor")]
        db_above_floor: f32,
    },
    AudioLevelChanged { level_db: f32 },
    /// Continuous, low-latency shout level for the LED shout meter (~30 Hz while active, one
    /// final 0 when it falls silent). `level` 0..1 (fast attack, ~200 ms release),
    /// `db_above_floor` the band level over the adaptive noise floor. Not a detection:
    /// `ShoutDetected` stays the event that counts shouts.
    ShoutLevel { level: f32, db_above_floor: f32 },
    /// Adaptive sensitivity state (~1 Hz while audio flows, services/adaptive.rs): the slow
    /// ambient band level (dBFS) and the dB currently added to `shout_margin_db` and the
    /// meter lo/hi (negative = relaxed in a quiet room, positive = tightened in a noisy one).
    AdaptiveSensitivity { ambient_db: f32, adaptive_offset_db: f32 },
    /// Which input the brain captures from. `pulse_source` is the PipeWire/Pulse source
    /// node behind an alias device ("default"), `external` = the station's stream.
    AudioInputInfo { device_name: String, sample_rate: u32, pulse_source: Option<String>, external: bool },
    /// No usable microphone (only null/monitor devices, or none at all). The capture
    /// is retried; this is published when the reason changes.
    AudioInputMissing { reason: String },
    /// The default PipeWire/Pulse output sink (services/audio_output.rs), on change.
    AudioOutputSink {
        sink: Option<String>,
        description: Option<String>,
        bluetooth: bool,
        volume_pct: Option<u32>,
        muted: Option<bool>,
    },

    // Sensor station (services/station_manager.rs). Sensor values only: the brain
    // decides what they mean. Radar, level and direction are throttled (about 2 / 2 / 5 Hz).
    /// First frame after a (re)connect, and again when the station's Hello arrives.
    StationConnected { station_id: Option<u32>, fw_version: Option<String> },
    StationDisconnected { reason: String },
    StationError { error: String },
    /// `present` is the radar's own bool (targets 1..=3); distance is of the nearest
    /// reported target (moving if the moving bit is set, else static), cm.
    StationRadar { present: bool, distance_cm: Option<u16>, moving_energy: u8, static_energy: u8 },
    StationLevel { rms_dbfs_l: f32, rms_dbfs_r: f32, peak_dbfs: f32 },
    /// GCC-PHAT angle, positive = toward mic B (right). Not used for game decisions.
    StationDirection { angle_deg: f32, confidence: f32, rms_dbfs: f32 },
    /// BLE provisioning progress of one station (services/station_provisioner.rs).
    /// `state`: found | provisioning | up | failed. `detail`: ip for up, reason for failed.
    StationProvision { station: String, state: String, detail: Option<String> },
    StationLinkStats { frames: u64, seq_gaps: u64, frames_lost: u64, bad_frames: u64, audio_gap_frames: u64 },
    /// IP address the station's frames come from (or `station_cmd_addr`), for the dashboard.
    StationAddress { ip: String },
    /// Operator request (POST /api/station/reprovision): `station_manager` sends the authenticated
    /// `Reprovision` command, `station_provisioner` then looks for the station over BLE right away.
    StationReprovision,

    // BLE events
    BleDeviceConnected {
        device_name: String,
        address: String,
    },
    BleDeviceDisconnected { reason: String },
    /// Link probe succeeded while idle (no punches); refreshes health `last_seen`.
    BleAlive,
    PunchDetected {
        power: f32,
        acceleration: AccelerationData,
    },
    BleConnectionError { error: String },

    // Bluetooth speaker (services/speaker_manager.rs)
    SpeakerConnected { name: String },
    SpeakerDisconnected,
    /// Link check passed; refreshes health `last_seen`.
    SpeakerAlive,
    SpeakerError { error: String },
    /// Reconnect attempts failed `attempts` times in a row; next try in about `retry_in_sec`.
    SpeakerBackoff { attempts: u32, retry_in_sec: u64 },

    // Music events
    MusicStarted { track_name: String },
    MusicStopped,
    /// The track a fight started with played to its end (single-track mode); the arena
    /// ends the fight on it.
    MusicTrackEnded { track_name: String },
    MusicError { error: String },

    // WLED events
    WledConnected { ip: String },
    WledDisconnected { ip: String },
    WledError { ip: String, error: String },
    /// A controller was found at a new address (mDNS re-discovery); `old` is no longer used.
    WledMoved { old: String, new: String, name: String },

    // Schedule events
    ScheduleChanged { active: bool },

    // Faults (services/fault_monitor.rs). `Fault` is the input: a source raises (`kind` set) or
    // clears (`kind` None) its own fault. `FaultChanged` is the output: the aggregate after the
    // grace period, which makes the arena go OFF and shows the error light.
    Fault { source: String, kind: Option<FaultKind>, reason: String },
    FaultChanged { kind: Option<FaultKind>, reason: String },

    // Tasmota events
    TasmotaStateChanged { name: String, powered: bool },
    TasmotaError { name: String, error: String },
}

/// Why the arena is OFF when it is not the schedule (docs/GAME.md, Error indication).
/// `Network` (yellow light): the brain has no network, or no WLED controller / station answers.
/// `Error` (red light): anything else (audio device lost, bag gone for good, internal failure).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum FaultKind {
    Error,
    Network,
}

impl FaultKind {
    pub fn as_str(&self) -> &'static str {
        match self {
            FaultKind::Error => "error",
            FaultKind::Network => "network",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum FightEndReason {
    TimeElapsed,
    /// The song the fight started with is over (it is never replaced).
    SongFinished,
    InactivityTimeout,
    ManualStop,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AccelerationData {
    pub x: f32,
    pub y: f32,
    pub z: f32,
    pub magnitude: f32,
    pub timestamp: DateTime<Utc>,
}

fn default_shout_db_above_floor() -> f32 {
    30.0
}

impl Event {
    /// Create a state changed event
    pub fn state_changed(from: impl Into<String>, to: impl Into<String>) -> Self {
        Event::StateChanged {
            from: from.into(),
            to: to.into(),
            timestamp: Utc::now(),
        }
    }

    /// Create a shout detected event (normal loudness, 1x)
    #[cfg(test)]
    pub fn shout_detected(intensity: f32, duration_sec: f32, level_db: f32) -> Self {
        Self::shout_detected_at(intensity, duration_sec, level_db, default_shout_db_above_floor())
    }

    /// Create a shout detected event with its level over the noise floor
    pub fn shout_detected_at(intensity: f32, duration_sec: f32, level_db: f32, db_above_floor: f32) -> Self {
        Event::ShoutDetected {
            intensity,
            duration_sec,
            level_db,
            db_above_floor,
        }
    }

    /// Create a punch detected event
    pub fn punch_detected(power: f32, x: f32, y: f32, z: f32) -> Self {
        let magnitude = (x * x + y * y + z * z).sqrt();
        Event::PunchDetected {
            power,
            acceleration: AccelerationData {
                x,
                y,
                z,
                magnitude,
                timestamp: Utc::now(),
            },
        }
    }

    /// Create an energy changed event
    pub fn energy_changed(energy: f32, max_energy: f32) -> Self {
        Event::EnergyChanged { energy, max_energy }
    }

    /// Get event type as string for logging/display
    pub fn event_type(&self) -> &str {
        match self {
            Event::SystemStartup => "SystemStartup",
            Event::SystemShutdown => "SystemShutdown",
            Event::SystemError { .. } => "SystemError",
            Event::StateChanged { .. } => "StateChanged",
            Event::SessionStarted { .. } => "SessionStarted",
            Event::SessionEnded { .. } => "SessionEnded",
            Event::PresenceDetected { .. } => "PresenceDetected",
            Event::PresenceStatus { .. } => "PresenceStatus",
            Event::EnergyChanged { .. } => "EnergyChanged",
            Event::EnergyFull => "EnergyFull",
            Event::FightBarFull { .. } => "FightBarFull",
            Event::FightInactivityWarning { .. } => "FightInactivityWarning",
            Event::PunchScored { .. } => "PunchScored",
            Event::PresetChanged { .. } => "PresetChanged",
            Event::FightStarted { .. } => "FightStarted",
            Event::FightEnded { .. } => "FightEnded",
            Event::ActivityTimeout => "ActivityTimeout",
            Event::AudioDeviceConnected { .. } => "AudioDeviceConnected",
            Event::AudioDeviceDisconnected => "AudioDeviceDisconnected",
            Event::AudioError { .. } => "AudioError",
            Event::AudioInputInfo { .. } => "AudioInputInfo",
            Event::AudioInputMissing { .. } => "AudioInputMissing",
            Event::AudioOutputSink { .. } => "AudioOutputSink",
            Event::ShoutDetected { .. } => "ShoutDetected",
            Event::AudioLevelChanged { .. } => "AudioLevelChanged",
            Event::ShoutLevel { .. } => "ShoutLevel",
            Event::AdaptiveSensitivity { .. } => "AdaptiveSensitivity",
            Event::StationConnected { .. } => "StationConnected",
            Event::StationDisconnected { .. } => "StationDisconnected",
            Event::StationError { .. } => "StationError",
            Event::StationRadar { .. } => "StationRadar",
            Event::StationLevel { .. } => "StationLevel",
            Event::StationDirection { .. } => "StationDirection",
            Event::StationProvision { .. } => "StationProvision",
            Event::StationLinkStats { .. } => "StationLinkStats",
            Event::StationAddress { .. } => "StationAddress",
            Event::StationReprovision => "StationReprovision",
            Event::BleDeviceConnected { .. } => "BleDeviceConnected",
            Event::BleDeviceDisconnected { .. } => "BleDeviceDisconnected",
            Event::BleAlive => "BleAlive",
            Event::PunchDetected { .. } => "PunchDetected",
            Event::BleConnectionError { .. } => "BleConnectionError",
            Event::SpeakerConnected { .. } => "SpeakerConnected",
            Event::SpeakerDisconnected => "SpeakerDisconnected",
            Event::SpeakerAlive => "SpeakerAlive",
            Event::SpeakerError { .. } => "SpeakerError",
            Event::SpeakerBackoff { .. } => "SpeakerBackoff",
            Event::MusicStarted { .. } => "MusicStarted",
            Event::MusicStopped => "MusicStopped",
            Event::MusicTrackEnded { .. } => "MusicTrackEnded",
            Event::MusicError { .. } => "MusicError",
            Event::WledConnected { .. } => "WledConnected",
            Event::WledDisconnected { .. } => "WledDisconnected",
            Event::WledError { .. } => "WledError",
            Event::WledMoved { .. } => "WledMoved",
            Event::ScheduleChanged { .. } => "ScheduleChanged",
            Event::Fault { .. } => "Fault",
            Event::FaultChanged { .. } => "FaultChanged",
            Event::TasmotaStateChanged { .. } => "TasmotaStateChanged",
            Event::TasmotaError { .. } => "TasmotaError",
        }
    }
}

/// Shared event bus wrapped in Arc for easy cloning
pub type SharedEventBus = Arc<EventBus>;

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn test_event_bus_publish_subscribe() {
        let bus = EventBus::new(10);
        let mut rx = bus.subscribe();

        bus.publish(Event::SystemStartup);

        let event = rx.recv().await.unwrap();
        assert!(matches!(event, Event::SystemStartup));
    }

    #[tokio::test]
    async fn a_lagging_subscriber_skips_ahead_instead_of_ending() {
        let bus = EventBus::new(4);
        let mut rx = bus.subscribe();
        for _ in 0..10 {
            bus.publish(Event::EnergyFull);
        }
        bus.publish(Event::SystemStartup);
        let mut got = Vec::new();
        while let Some(ev) = rx.try_recv() {
            got.push(ev.event_type().to_string());
        }
        assert_eq!(got.len(), 4, "the last capacity-many events survive: {got:?}");
        assert_eq!(got.last().map(String::as_str), Some("SystemStartup"));
        bus.publish(Event::SystemShutdown);
        assert!(matches!(rx.recv().await, Some(Event::SystemShutdown)), "still subscribed after the lag");
    }

    #[tokio::test]
    async fn recv_ends_when_the_bus_is_dropped() {
        let bus = EventBus::new(4);
        let mut rx = bus.subscribe();
        drop(bus);
        assert!(rx.recv().await.is_none());
    }

    #[test]
    fn test_event_type() {
        let event = Event::SystemStartup;
        assert_eq!(event.event_type(), "SystemStartup");

        let event = Event::state_changed("IDLE", "WARMING");
        assert_eq!(event.event_type(), "StateChanged");
    }
}
