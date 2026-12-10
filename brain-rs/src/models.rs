use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

use crate::config::{AudioConfig, BleConfig};
use crate::core::{ArenaState, FaultKind};

/// Complete brain state snapshot for API responses
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BrainState {
    pub arena: ArenaStateInfo,
    pub hardware: HardwareStatus,
    pub statistics: Statistics,
    /// Effect preset now showing per mode (docs/LEDS.md, presets).
    #[serde(default)]
    pub led_presets: LedPresetsStatus,
}

/// Effect preset names per mode (`None` = classic look or the mode has not run yet).
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct LedPresetsStatus {
    pub shout: Option<String>,
    pub fight: Option<String>,
    /// `led.fight_look`: the preset FIGHT is drawn in (`classic` = the ember fight) while `fight` stays the picker's (the
    /// COOLDOWN colour); absent = FIGHT shows `fight`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fight_look: Option<String>,
    pub available: Vec<LedPresetInfo>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LedPresetInfo {
    pub name: String,
    pub label: String,
}

/// Arena state information
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ArenaStateInfo {
    pub current_state: ArenaState,
    pub state_entered_at: DateTime<Utc>,
    pub time_in_state_sec: f64,

    // Energy bar (for SHOUT state)
    #[serde(skip_serializing_if = "Option::is_none")]
    pub energy: Option<f32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_energy: Option<f32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub energy_percentage: Option<f32>,
    /// Both bars (in SHOUT and FIGHT; `energy` above is the active one). Size = `max_energy`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub shout_energy: Option<f32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fight_energy: Option<f32>,
    /// How many times the FIGHT bar has filled in this fight.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fight_bar_fills: Option<u32>,

    // Fight timers (for FIGHT state)
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fight_elapsed_sec: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fight_remaining_sec: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub time_since_last_activity_sec: Option<f64>,

    /// Why the arena is OFF: `error` | `network` (a fault, red / yellow light), `schedule`
    /// (scheduled off) or `manual` (API). Only set while OFF.
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub off_reason: Option<OffReason>,
    /// Human readable fault description while `off_reason` is `error` or `network`.
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub fault_reason: Option<String>,
}

/// Why the arena is OFF; the lower-case names are the wire strings the dashboard switches on
/// (`web/app.js`, `updateArenaState`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum OffReason {
    /// A fault, red light ([`FaultKind::Error`]).
    Error,
    /// A fault, yellow light ([`FaultKind::Network`]).
    Network,
    /// Scheduled off.
    Schedule,
    /// Switched off through the API.
    Manual,
}

impl From<FaultKind> for OffReason {
    fn from(kind: FaultKind) -> Self {
        match kind {
            FaultKind::Error => OffReason::Error,
            FaultKind::Network => OffReason::Network,
        }
    }
}

/// Hardware connection status
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HardwareStatus {
    pub ble: ConnectionStatus,
    pub audio: ConnectionStatus,
    pub wled: Vec<WledStatus>,
    pub tasmota: Vec<TasmotaStatus>,
    pub music: MusicStatus,
    /// Detailed per-device health (timestamps, errors) from the status registry
    #[serde(default)]
    pub health: crate::core::status_registry::HardwareHealth,
}

/// Generic connection status
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct ConnectionStatus {
    pub connected: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub device_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub connected_at: Option<DateTime<Utc>>,
}

/// WLED controller status
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WledStatus {
    pub ip: String,
    pub connected: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub current_effect: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_error: Option<String>,
    /// LED outputs the controller reported in `/json/cfg` (`hw.led.ins`), empty until probed.
    /// `rev` is informational: the brain's own `reverse` config is the only flip it applies.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub outputs: Vec<WledOutput>,
}

/// One LED output of a WLED controller, as probed from `/json/cfg` `hw.led.ins[]`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WledOutput {
    pub start: usize,
    pub len: usize,
    pub rev: bool,
    /// WLED colour order code (0 = GRB).
    pub order: u8,
}

/// Tasmota plug status
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TasmotaStatus {
    pub name: String,
    pub ip: String,
    pub connected: bool,
    pub powered: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_error: Option<String>,
}

/// Music player status
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct MusicStatus {
    pub playing: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub current_track: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub playlist_size: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_error: Option<String>,
}

/// Statistics and metrics
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct Statistics {
    // Session stats
    pub total_sessions: u64,
    pub current_session_punches: u32,
    pub current_session_max_power: f32,

    // Sensor data
    #[serde(skip_serializing_if = "Option::is_none")]
    pub latest_acceleration: Option<AccelerationSample>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub latest_audio_level_db: Option<f32>,

    // System uptime
    pub uptime_sec: f64,
}

/// Acceleration data sample
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AccelerationSample {
    pub x: f32,
    pub y: f32,
    pub z: f32,
    pub magnitude: f32,
    pub timestamp: DateTime<Utc>,
}

/// API request/response types

#[derive(Debug, Deserialize)]
pub struct PresenceRequest {
    pub detected: bool,
}

/// POST /api/presence/sensor: the dashboard "no sensor" switch.
#[derive(Debug, Deserialize)]
pub struct PresenceSensorRequest {
    pub no_sensor: bool,
}

#[derive(Debug, Deserialize)]
pub struct ShoutRequest {
    pub intensity: f32,
}

#[derive(Debug, Deserialize)]
pub struct PunchRequest {
    pub power: f32,
}

#[derive(Debug, Deserialize)]
pub struct StateTransitionRequest {
    pub state: ArenaState,
}

/// The shout and punch detector tunables of `GET/POST /api/arena/config`: a view of the live
/// `audio` and `ble` config. GET fills every key. In a POST the shout keys are optional: an absent
/// key leaves the live value alone, and present ones are clamped by the Shout tuning sliders' table
/// (`audio_tuning`, one range per key; card 915). The dashboard edits them on the sliders only; the
/// Config tab posts the punch keys. Unknown keys (old arena timing keys, the legacy
/// `shout_threshold_db`) are ignored.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GameTunables {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub shout_sensitivity: Option<f32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub vad_threshold: Option<f32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub shout_margin_db: Option<f32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub shout_playback_margin_db: Option<f32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub shout_min_duration_sec: Option<f32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub shout_min_features: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub shout_gap_frames: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub shout_score_threshold: Option<f32>,
    pub punch_threshold: f32,
    pub punch_alpha: f32,
}

impl GameTunables {
    /// The shout keys that are set, as a live-tuning update (`audio_tuning` keys).
    pub fn shout_updates(&self) -> serde_json::Map<String, serde_json::Value> {
        let mut m = serde_json::Map::new();
        let mut put = |k: &str, v: Option<f64>| {
            if let Some(v) = v {
                m.insert(k.to_string(), serde_json::json!(v));
            }
        };
        put("shout_sensitivity", self.shout_sensitivity.map(f64::from));
        put("vad_threshold", self.vad_threshold.map(f64::from));
        put("shout_margin_db", self.shout_margin_db.map(f64::from));
        put("shout_playback_margin_db", self.shout_playback_margin_db.map(f64::from));
        put("shout_min_duration_sec", self.shout_min_duration_sec.map(f64::from));
        put("shout_min_features", self.shout_min_features.map(f64::from));
        put("shout_gap_frames", self.shout_gap_frames.map(f64::from));
        put("shout_score_threshold", self.shout_score_threshold.map(f64::from));
        m
    }
}

impl GameTunables {
    pub fn from_config(audio: &AudioConfig, ble: &BleConfig) -> Self {
        Self {
            shout_sensitivity: Some(audio.shout_sensitivity),
            vad_threshold: Some(audio.vad_threshold),
            shout_margin_db: Some(audio.shout_margin_db),
            shout_playback_margin_db: Some(audio.shout_playback_margin_db),
            shout_min_duration_sec: Some(audio.shout_min_duration_sec),
            shout_min_features: Some(audio.shout_min_features),
            shout_gap_frames: Some(audio.shout_gap_frames),
            shout_score_threshold: Some(audio.shout_score_threshold),
            punch_threshold: ble.threshold,
            punch_alpha: ble.alpha,
        }
    }
}

#[derive(Debug, Serialize)]
pub struct ApiResponse<T> {
    pub success: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data: Option<T>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

impl<T> ApiResponse<T> {
    pub fn success(data: T) -> Self {
        Self {
            success: true,
            data: Some(data),
            error: None,
        }
    }

    pub fn error(error: impl Into<String>) -> Self {
        Self {
            success: false,
            data: None,
            error: Some(error.into()),
        }
    }
}

impl ApiResponse<()> {
    pub fn ok() -> Self {
        Self {
            success: true,
            data: None,
            error: None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The dashboard switches on these strings (`web/app.js`); `FaultKind::as_str` is the same
    /// spelling for the two fault reasons.
    #[test]
    fn off_reason_wire_names() {
        for (reason, wire) in [
            (OffReason::Error, "error"),
            (OffReason::Network, "network"),
            (OffReason::Schedule, "schedule"),
            (OffReason::Manual, "manual"),
        ] {
            assert_eq!(serde_json::to_value(reason).unwrap(), wire);
        }
        for kind in [FaultKind::Error, FaultKind::Network] {
            assert_eq!(serde_json::to_value(OffReason::from(kind)).unwrap(), kind.as_str());
        }
    }
}
