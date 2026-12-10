use crate::core::state_machine::ArenaState;
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use std::sync::Arc;
use tokio::sync::broadcast;

/// Telemetry channel capacity cap: about 5 s of the busiest telemetry mix (~55 events/s).
const TELEMETRY_CAPACITY: usize = 256;

/// Event bus for publishing and subscribing to system events.
///
/// Two channels: `control` carries the discrete game events (state changes, punches, faults, ...),
/// `telemetry` the high-rate continuous ones (`Event::is_telemetry`: shout/audio levels, station
/// sensors, presence detail). They are separate so a telemetry flood, or a subscriber too slow to
/// keep up with it, cannot push control events out of the buffer. Each lags independently and
/// drops its oldest events. A `Subscription` reads both (control first).
/// The station's Wi-Fi link and UDP send counters as it reports them (cumulative since its boot).
#[derive(Debug, Clone, Copy, Default, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct StationWifi {
    /// Access point signal at the station, dBm (0 = unknown).
    pub rssi_dbm: i8,
    /// Wi-Fi power save in effect: 0 none, 1 min modem, 2 max modem, 255 unknown.
    pub power_save: u8,
    /// UDP datagrams sent / frames inside them (frames are batched).
    pub datagrams: u32,
    pub frames: u32,
    /// Datagrams the station gave up on (sends kept failing, or its send queue was full) / their frames.
    pub dropped: u32,
    pub dropped_frames: u32,
    /// errno of the last failed send (12 = ENOMEM: no Wi-Fi TX buffer free).
    pub last_errno: i32,
    /// Audio chunks the station dropped before sending.
    pub chunks_dropped: u32,
    /// Sends retried after a transient failure.
    #[serde(default)]
    pub retries: u32,
    /// Station free heap now / lowest since its boot, bytes.
    #[serde(default)]
    pub heap_free: u32,
    #[serde(default)]
    pub heap_min: u32,
}

#[derive(Clone)]
pub struct EventBus {
    control: broadcast::Sender<Event>,
    telemetry: broadcast::Sender<Event>,
}

impl EventBus {
    /// Create a new event bus; `capacity` slots for control events, at most 256 for telemetry.
    pub fn new(capacity: usize) -> Self {
        Self::with_capacities(capacity, capacity.min(TELEMETRY_CAPACITY))
    }

    pub fn with_capacities(control: usize, telemetry: usize) -> Self {
        Self { control: broadcast::channel(control).0, telemetry: broadcast::channel(telemetry).0 }
    }

    /// Publish an event to all subscribers
    pub fn publish(&self, event: Event) {
        // Ignore send errors (happens when no subscribers)
        let _ = if event.is_telemetry() { self.telemetry.send(event) } else { self.control.send(event) };
    }

    /// Subscribe to all events published from now on, named by the caller's source location.
    /// Prefer `subscribe_named`: a stable name is what the lag diagnostics show.
    #[track_caller]
    #[cfg(test)]
    pub fn subscribe(&self) -> Subscription {
        let at = std::panic::Location::caller();
        self.subscribe_named(&format!("{}:{}", at.file(), at.line()))
    }

    /// Subscribe to all events (control and telemetry) from now on. The subscription tolerates
    /// lag: a subscriber that falls more than a channel's capacity behind skips the missed events
    /// of that channel and carries on, instead of ending its loop. Lag is counted per `name`
    /// (`lag_by_subscriber`) and logged, rate limited.
    pub fn subscribe_named(&self, name: &str) -> Subscription {
        Subscription { ctl: self.control.subscribe(), tel: Some(self.telemetry.subscribe()), name: name.into() }
    }
}

/// One subscriber's view of the bus (see `EventBus::subscribe_named`). The only way to read
/// events: every consumer gets the same lag handling.
pub struct Subscription {
    ctl: broadcast::Receiver<Event>,
    tel: Option<broadcast::Receiver<Event>>,
    name: Arc<str>,
}

impl Subscription {
    #[cfg(test)]
    pub fn name(&self) -> &str {
        &self.name
    }

    /// The next event, waiting for one (control events before telemetry ones). `None` only once
    /// the bus is gone (shutdown).
    pub async fn recv(&mut self) -> Option<Event> {
        use broadcast::error::RecvError;
        loop {
            let tel = &mut self.tel;
            tokio::select! {
                biased;
                r = self.ctl.recv() => match r {
                    Ok(ev) => return Some(ev),
                    Err(RecvError::Lagged(n)) => note_lag(&self.name, false, n),
                    Err(RecvError::Closed) => return None,
                },
                r = async { match tel { Some(rx) => rx.recv().await, None => std::future::pending().await } } => match r {
                    Ok(ev) => return Some(ev),
                    Err(RecvError::Lagged(n)) => note_lag(&self.name, true, n),
                    Err(RecvError::Closed) => self.tel = None,
                },
            }
        }
    }

    /// The next event if one is queued, without waiting.
    pub fn try_recv(&mut self) -> Option<Event> {
        use broadcast::error::TryRecvError;
        loop {
            match self.ctl.try_recv() {
                Ok(ev) => return Some(ev),
                Err(TryRecvError::Lagged(n)) => {
                    note_lag(&self.name, false, n);
                    continue;
                }
                Err(_) => {}
            }
            match self.tel.as_mut()?.try_recv() {
                Ok(ev) => return Some(ev),
                Err(TryRecvError::Lagged(n)) => note_lag(&self.name, true, n),
                Err(_) => return None,
            }
        }
    }

    /// The subscription as a stream (ends with the bus), for SSE.
    pub fn into_stream(self) -> impl futures::Stream<Item = Event> + Send {
        futures::stream::unfold(self, |mut sub| async move { sub.recv().await.map(|ev| (ev, sub)) })
    }
}

/// How often one subscriber's lag is logged at most (the counts of the quiet time are added to the next line).
const LAG_LOG_EVERY: std::time::Duration = std::time::Duration::from_secs(10);

/// What one subscriber skipped so far, and the log rate limit.
#[derive(Default)]
struct LagState {
    control_skipped: u64,
    telemetry_skipped: u64,
    held_back: u64,
    last_log: Option<std::time::Instant>,
}

impl LagState {
    /// Count `n` skipped events. Returns how many to report in a log line now (the new ones plus
    /// those held back), or `None` while the rate limit holds the line back.
    fn note(&mut self, telemetry: bool, n: u64, now: std::time::Instant) -> Option<u64> {
        if telemetry {
            self.telemetry_skipped += n;
        } else {
            self.control_skipped += n;
        }
        self.held_back += n;
        if self.last_log.is_some_and(|t| now.duration_since(t) < LAG_LOG_EVERY) {
            return None;
        }
        self.last_log = Some(now);
        Some(std::mem::take(&mut self.held_back))
    }
}

/// Lag per subscriber name, process wide (all buses; names are unique per consumer in production).
static LAGS: std::sync::Mutex<Option<std::collections::HashMap<String, LagState>>> = std::sync::Mutex::new(None);

/// Events skipped by lagging subscribers since start, all buses (performance diagnostics).
static SKIPPED_EVENTS: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

pub fn skipped_events_total() -> u64 {
    SKIPPED_EVENTS.load(std::sync::atomic::Ordering::Relaxed)
}

/// Control events skipped since start (a skipped control event desyncs its consumer; telemetry does not).
static SKIPPED_CONTROL: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

pub fn skipped_control_events_total() -> u64 {
    SKIPPED_CONTROL.load(std::sync::atomic::Ordering::Relaxed)
}

fn note_lag(name: &str, telemetry: bool, n: u64) {
    use std::sync::atomic::Ordering::Relaxed;
    SKIPPED_EVENTS.fetch_add(n, Relaxed);
    if !telemetry {
        SKIPPED_CONTROL.fetch_add(n, Relaxed);
    }
    let report = {
        let mut g = LAGS.lock().unwrap_or_else(|e| e.into_inner());
        g.get_or_insert_with(Default::default).entry(name.to_string()).or_default().note(telemetry, n, std::time::Instant::now())
    };
    if let Some(k) = report {
        let kind = if telemetry { "telemetry (harmless)" } else { "CONTROL (may desync the subscriber)" };
        tracing::warn!("event subscriber '{name}' lagged on the {kind} channel: skipped {k} events since the last report");
    }
}

/// One lagging subscriber, for /api/diagnostics (`runtime.bus_lag_by_subscriber`).
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct SubscriberLag {
    pub name: String,
    /// Skipped control events: the subscriber missed game events.
    pub control_skipped: u64,
    /// Skipped telemetry events: it missed some levels / sensor readings.
    pub telemetry_skipped: u64,
}

/// The subscribers that skipped events, worst first (control skips weigh before telemetry), at most 10.
pub fn lag_by_subscriber() -> Vec<SubscriberLag> {
    let g = LAGS.lock().unwrap_or_else(|e| e.into_inner());
    let mut v: Vec<SubscriberLag> = g
        .iter()
        .flatten()
        .map(|(name, s)| SubscriberLag { name: name.clone(), control_skipped: s.control_skipped, telemetry_skipped: s.telemetry_skipped })
        .collect();
    v.sort_by(|a, b| (b.control_skipped, b.telemetry_skipped, &a.name).cmp(&(a.control_skipped, a.telemetry_skipped, &b.name)));
    v.truncate(10);
    v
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
        #[serde(with = "crate::core::state_machine::wire_name")]
        from: ArenaState,
        #[serde(with = "crate::core::state_machine::wire_name")]
        to: ArenaState,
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
    /// `name` is the station's own name from its flash (`None` until it has reported one).
    StationConnected { station_id: Option<u32>, fw_version: Option<String>, name: Option<String> },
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
    /// The station's own Wi-Fi and UDP send counters (station_proto::NetStats, cumulative since its boot).
    StationNetStats { wifi: StationWifi },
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
    /// Bag battery charge (BLE Battery Service, percent 0..=100).
    BleBattery { percent: u8 },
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
    /// Speaker battery charge (BlueZ Battery1, percent 0..=100); sent only when it changes.
    SpeakerBattery { percent: u8 },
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
    /// High-rate continuous readings that go on the bus's telemetry channel (see `EventBus`):
    /// losing some is harmless, so they must never share a buffer with the discrete game events.
    pub fn is_telemetry(&self) -> bool {
        matches!(
            self,
            Event::ShoutLevel { .. }
                | Event::AudioLevelChanged { .. }
                | Event::AdaptiveSensitivity { .. }
                | Event::StationDirection { .. }
                | Event::StationLevel { .. }
                | Event::StationRadar { .. }
                | Event::FightInactivityWarning { .. }
                | Event::PresenceStatus { .. }
                | Event::EnergyChanged { .. }
        )
    }

    /// Create a state changed event
    pub fn state_changed(from: ArenaState, to: ArenaState) -> Self {
        Event::StateChanged {
            from,
            to,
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
            Event::StationNetStats { .. } => "StationNetStats",
            Event::StationAddress { .. } => "StationAddress",
            Event::StationReprovision => "StationReprovision",
            Event::BleDeviceConnected { .. } => "BleDeviceConnected",
            Event::BleDeviceDisconnected { .. } => "BleDeviceDisconnected",
            Event::BleAlive => "BleAlive",
            Event::BleBattery { .. } => "BleBattery",
            Event::PunchDetected { .. } => "PunchDetected",
            Event::BleConnectionError { .. } => "BleConnectionError",
            Event::SpeakerConnected { .. } => "SpeakerConnected",
            Event::SpeakerDisconnected => "SpeakerDisconnected",
            Event::SpeakerAlive => "SpeakerAlive",
            Event::SpeakerBattery { .. } => "SpeakerBattery",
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

    #[tokio::test]
    async fn telemetry_floods_cannot_push_control_events_out() {
        let bus = EventBus::new(4);
        let mut rx = bus.subscribe_named("t.flood");
        bus.publish(Event::EnergyFull);
        for i in 0..1000 {
            bus.publish(Event::ShoutLevel { level: i as f32, db_above_floor: 0.0 });
        }
        bus.publish(Event::SystemShutdown);
        let mut types = Vec::new();
        while let Some(ev) = rx.try_recv() {
            types.push(ev.event_type().to_string());
        }
        assert_eq!(types[0], "EnergyFull", "control events come first and survive: {types:?}");
        assert!(types.iter().any(|t| t == "SystemShutdown"), "{types:?}");
        assert!(types.iter().filter(|t| *t == "ShoutLevel").count() <= 4, "telemetry is bounded: {types:?}");
    }

    #[tokio::test]
    async fn lag_is_counted_per_named_subscriber_and_split_by_channel() {
        let bus = EventBus::new(4);
        let mut slow = bus.subscribe_named("t.slow");
        let mut fine = bus.subscribe_named("t.fine");
        for _ in 0..10 {
            bus.publish(Event::EnergyFull);
            bus.publish(Event::EnergyChanged { energy: 1.0, max_energy: 2.0 });
            if fine.try_recv().is_some() {
                while fine.try_recv().is_some() {}
            }
        }
        while slow.try_recv().is_some() {}
        let lag = lag_by_subscriber();
        let s = lag.iter().find(|l| l.name == "t.slow").expect("slow subscriber listed");
        assert_eq!(s.control_skipped, 6, "{s:?}");
        assert_eq!(s.telemetry_skipped, 6, "{s:?}");
        assert!(lag.iter().all(|l| l.name != "t.fine"), "a subscriber that keeps up is not listed");
    }

    #[test]
    fn unnamed_subscribers_are_named_by_their_call_site() {
        let bus = EventBus::new(4);
        let sub = bus.subscribe();
        assert!(sub.name().starts_with("src/core/events.rs:"), "{}", sub.name());
    }

    #[test]
    fn lag_warnings_are_rate_limited_per_subscriber() {
        let mut st = LagState::default();
        let t0 = std::time::Instant::now();
        assert_eq!(st.note(false, 3, t0), Some(3), "the first lag logs");
        assert_eq!(st.note(false, 2, t0 + std::time::Duration::from_secs(1)), None, "then quiet");
        assert_eq!(st.note(true, 1, t0 + std::time::Duration::from_secs(2)), None);
        assert_eq!(st.note(false, 4, t0 + LAG_LOG_EVERY), Some(7), "the next line carries what was held back");
        assert_eq!((st.control_skipped, st.telemetry_skipped), (9, 1));
    }

    #[test]
    fn telemetry_events_are_classified() {
        assert!(Event::ShoutLevel { level: 0.0, db_above_floor: 0.0 }.is_telemetry());
        assert!(Event::AudioLevelChanged { level_db: 0.0 }.is_telemetry());
        assert!(!Event::EnergyFull.is_telemetry());
        assert!(!Event::state_changed(ArenaState::Off, ArenaState::Standby).is_telemetry());
        assert!(!Event::PunchDetected { power: 1.0, acceleration: AccelerationData { x: 0.0, y: 0.0, z: 0.0, magnitude: 0.0, timestamp: chrono::Utc::now() } }.is_telemetry());
    }

    #[test]
    fn test_event_type() {
        let event = Event::SystemStartup;
        assert_eq!(event.event_type(), "SystemStartup");

        let event = Event::state_changed(ArenaState::Standby, ArenaState::Shout);
        assert_eq!(event.event_type(), "StateChanged");
    }

    /// The dashboard and recorded sessions read `data.from` / `data.to` as upper-case names, not
    /// the derived serde spelling (`"Off"`), and old clients may still send the legacy names.
    #[test]
    fn state_changed_wire_format_is_upper_case_names() {
        let ev = Event::state_changed(ArenaState::Fight, ArenaState::Cooldown);
        let json = serde_json::to_value(&ev).unwrap();
        assert_eq!(json["type"], "StateChanged");
        assert_eq!(json["data"]["from"], "FIGHT");
        assert_eq!(json["data"]["to"], "COOLDOWN");
        let legacy = serde_json::json!({"type": "StateChanged", "data": {
            "from": "IDLE", "to": "WARMING", "timestamp": "2026-01-01T00:00:00Z"}});
        match serde_json::from_value::<Event>(legacy).unwrap() {
            Event::StateChanged { from, to, .. } => {
                assert_eq!((from, to), (ArenaState::Standby, ArenaState::Shout));
            }
            other => panic!("{other:?}"),
        }
    }
}
