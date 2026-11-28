use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

use crate::core::ArenaState;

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
    pub off_reason: Option<String>,
    /// Human readable fault description while `off_reason` is `error` or `network`.
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub fault_reason: Option<String>,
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

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GameTunables {
    // The arena scoring and timing tunables (bar size, decay, points, fight / cooldown length)
    // moved to `/api/arena/tuning` (services/arena_tuning.rs). Old posted bodies that still
    // carry those keys are accepted: unknown fields are ignored.
    // Shout detector (applied live to the running detector). A legacy
    // `shout_threshold_db` key in posted JSON is ignored; missing fields
    // fall back to the defaults.
    pub shout_sensitivity: f32,
    pub vad_threshold: f32,
    #[serde(default = "d_margin")]
    pub shout_margin_db: f32,
    #[serde(default = "d_playback_margin")]
    pub shout_playback_margin_db: f32,
    #[serde(default = "d_min_duration")]
    pub shout_min_duration_sec: f32,
    #[serde(default = "d_min_features")]
    pub shout_min_features: u32,
    #[serde(default = "d_gap_frames")]
    pub shout_gap_frames: u32,
    #[serde(default = "d_score_threshold")]
    pub shout_score_threshold: f32,

    // BLE/Punch
    pub punch_threshold: f32,
    pub punch_alpha: f32,
}

fn d_margin() -> f32 { 30.0 }
fn d_playback_margin() -> f32 { 8.0 }
fn d_min_duration() -> f32 { 0.2 }
fn d_min_features() -> u32 { 3 }
fn d_gap_frames() -> u32 { 3 }
fn d_score_threshold() -> f32 { 8.0 }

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
