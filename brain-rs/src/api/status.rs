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

use tokio::sync::{mpsc::UnboundedSender, oneshot};

use crate::services::arena_manager::ArenaCommand;

use crate::core::SharedEventBus;
use crate::models::{
    ApiResponse, BrainState, ConnectionStatus, HardwareStatus, MusicStatus,
    Statistics,
};

pub type AppState = Arc<SharedState>;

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
    /// The fusion service: manual overrides and the "no sensor" switch (None when the
    /// presence service is disabled).
    pub presence: Option<Arc<crate::services::presence::PresenceService>>,
    /// Performance counters and host vitals (GET /api/diagnostics).
    pub diagnostics: Arc<crate::services::diagnostics::Diagnostics>,
}

/// GET /api/state - Get complete brain state
pub async fn get_state(State(state): State<AppState>) -> Json<ApiResponse<BrainState>> {
    // Request state via channel
    let (state_tx, state_rx) = oneshot::channel();
    let (stats_tx, stats_rx) = oneshot::channel();

    let _ = state.arena_tx.send(ArenaCommand::GetState(state_tx));
    let _ = state.arena_tx.send(ArenaCommand::GetStatistics(stats_tx));

    // No answer = the arena manager is gone: say so instead of reporting a made-up OFF.
    let Ok(arena_state) = state_rx.await else {
        return Json(ApiResponse::error("arena manager is not running"));
    };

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

/// GET /api/diagnostics - performance report: realtime LED loop timing, per-controller sends,
/// host vitals, audio input and runtime lag, with the problems they show (docs/DIAGNOSTICS.md).
pub async fn get_diagnostics(State(state): State<AppState>) -> Json<ApiResponse<crate::services::diagnostics::Report>> {
    Json(ApiResponse::success(state.diagnostics.report()))
}

/// GET /api/events - SSE stream for real-time events
pub async fn get_events(State(state): State<AppState>) -> impl IntoResponse {
    let stream = state.event_bus.subscribe_named("sse").into_stream().filter_map(|event| {
        let json_data = serde_json::to_string(&event).ok()?;
        Some(Ok::<_, Infallible>(Event::default().event(event.event_type()).data(json_data)))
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

/// GET /api/logs - SSE stream for real-time system logs
pub async fn get_logs(State(_state): State<AppState>) -> impl IntoResponse {
    let log_rx = crate::core::log_stream::subscribe();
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

