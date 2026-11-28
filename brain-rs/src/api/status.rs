use crate::models::GameTunables;
use axum::{
    extract::State,
    response::sse::{Event, KeepAlive, Sse},
    response::IntoResponse,
    Json,
};
use std::convert::Infallible;
use std::sync::Arc;
use tokio_stream::wrappers::BroadcastStream;
use tokio_stream::StreamExt;

use tokio::sync::{oneshot, mpsc::UnboundedSender};

use crate::core::SharedEventBus;
use crate::models::{
    ApiResponse, ArenaStateInfo, BrainState, ConnectionStatus, HardwareStatus, MusicStatus,
    Statistics,
};

pub type AppState = Arc<SharedState>;

pub enum TuningOp {
    Get,
    Apply(serde_json::Map<String, serde_json::Value>),
    Reset,
    Save,
}

pub enum ArenaCommand {
    GetState(oneshot::Sender<ArenaStateInfo>),
    GetStatistics(oneshot::Sender<Statistics>),
    ResetStatistics,
    GetTunables(oneshot::Sender<GameTunables>),
    /// Scoring / timing tuning (`/api/arena/tuning`): one writer, the arena manager.
    Tuning {
        op: TuningOp,
        reply: oneshot::Sender<Result<crate::services::arena_tuning::TuningState, String>>,
    },
    UpdateTunables(GameTunables),
}

pub struct SharedState {
    pub event_bus: SharedEventBus,
    pub state_machine: Arc<crate::core::StateMachine>,
    pub arena_tx: UnboundedSender<ArenaCommand>,
    pub db: Arc<crate::services::database_manager::DatabaseManager>,
    pub discovery: Arc<crate::services::discovery_manager::DiscoveryManager>,
    pub wled: Arc<crate::services::wled_manager::WledManager>,
    pub schedule: Arc<crate::services::schedule_manager::ScheduleManager>,
    pub health: Arc<crate::core::status_registry::StatusRegistry>,
    pub audio: Arc<crate::services::audio_manager::AudioManager>,
    /// Manual presence overrides into the fusion service (None when the
    /// presence service is disabled).
    pub presence_manual: Option<UnboundedSender<bool>>,
}

/// GET /api/state - Get complete brain state
pub async fn get_state(State(state): State<AppState>) -> Json<ApiResponse<BrainState>> {
    // Request state via channel
    let (state_tx, state_rx) = oneshot::channel();
    let (stats_tx, stats_rx) = oneshot::channel();

    let _ = state.arena_tx.send(ArenaCommand::GetState(state_tx));
    let _ = state.arena_tx.send(ArenaCommand::GetStatistics(stats_tx));

    let arena_state = state_rx.await.unwrap_or_else(|_| ArenaStateInfo {
        current_state: crate::core::ArenaState::Off,
        state_entered_at: chrono::Utc::now(),
        time_in_state_sec: 0.0,
        energy: None,
        max_energy: None,
        energy_percentage: None,
        shout_energy: None,
        fight_energy: None,
        fight_bar_fills: None,
        fight_elapsed_sec: None,
        fight_remaining_sec: None,
        time_since_last_activity_sec: None,
        off_reason: None,
        fault_reason: None,
    });

    let statistics = stats_rx.await.unwrap_or_default();

    let health = state.health.snapshot();
    let conn = |d: &crate::core::status_registry::DeviceHealth| ConnectionStatus {
        connected: d.connected,
        device_name: d.name.clone(),
        last_error: d.last_error.clone(),
        connected_at: d.connected_at,
    };
    let mut wled = state.wled.get_status().await;
    for w in &mut wled {
        if let Some(d) = health.wled.get(&w.ip) {
            // The registry (call outcomes + discovery) beats the socket-count heuristic.
            w.connected = d.connected;
            if w.last_error.is_none() {
                w.last_error = d.last_error.clone();
            }
        }
    }
    let tasmota = health
        .tasmota
        .iter()
        .map(|(name, d)| crate::models::TasmotaStatus {
            name: name.clone(),
            ip: String::new(),
            connected: d.connected,
            powered: d.powered.unwrap_or(false),
            last_error: d.last_error.clone(),
        })
        .collect();
    let hardware = HardwareStatus {
        ble: conn(&health.ble),
        audio: conn(&health.audio),
        wled,
        tasmota,
        music: MusicStatus {
            playing: health.music.powered.unwrap_or(false),
            current_track: health.music.detail.clone(),
            playlist_size: None,
            last_error: health.music.last_error.clone(),
        },
        health,
    };

    let brain_state = BrainState {
        arena: arena_state,
        hardware,
        statistics,
        led_presets: crate::api::led::status(&state.wled.presets()),
    };

    Json(ApiResponse::success(brain_state))
}

/// GET /api/events - SSE stream for real-time events
pub async fn get_events(State(state): State<AppState>) -> impl IntoResponse {
    let event_rx = state.event_bus.subscribe();
    let stream = BroadcastStream::new(event_rx).filter_map(|result| match result {
        Ok(event) => {
            // Convert our Event to SSE Event
            let json_data = serde_json::to_string(&event).ok()?;
            Some(Ok::<_, Infallible>(
                Event::default()
                    .event(event.event_type())
                    .data(json_data),
            ))
        }
        Err(_) => None,
    });

    Sse::new(stream).keep_alive(KeepAlive::default())
}

/// GET /api/stats - Get detailed statistics
pub async fn get_statistics(State(state): State<AppState>) -> Json<ApiResponse<Statistics>> {
    let (tx, rx) = oneshot::channel();
    let _ = state.arena_tx.send(ArenaCommand::GetStatistics(tx));

    let statistics = rx.await.unwrap_or_default();

    Json(ApiResponse::success(statistics))
}

use std::sync::OnceLock;
use tokio::sync::broadcast;

static LOG_BROADCASTER: OnceLock<broadcast::Sender<String>> = OnceLock::new();

pub fn get_log_broadcaster() -> &'static broadcast::Sender<String> {
    LOG_BROADCASTER.get_or_init(|| {
        let (tx, _) = broadcast::channel(1000);
        tx
    })
}

/// GET /api/logs - SSE stream for real-time system logs
pub async fn get_logs(State(_state): State<AppState>) -> impl IntoResponse {
    let log_rx = get_log_broadcaster().subscribe();
    let stream = BroadcastStream::new(log_rx).filter_map(|result| match result {
        Ok(log) => {
            Some(Ok::<_, Infallible>(
                Event::default().data(log),
            ))
        }
        Err(_) => None,
    });

    Sse::new(stream).keep_alive(KeepAlive::default())
}

