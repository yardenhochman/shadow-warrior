use axum::{extract::State, Json};

use crate::api::status::AppState;
use crate::services::arena_manager::{ArenaCommand, TuningOp};
use crate::config::ArenaConfig;
use crate::services::tuning::TuningState;
use crate::core::Event;
use crate::models::{
    ApiResponse, GameTunables, PresenceRequest, PresenceSensorRequest, PunchRequest, ShoutRequest,
    StateTransitionRequest,
};

/// Apply a manual presence override. With the fusion service running, the
/// override is applied to the fused state (single source of truth), which
/// publishes `PresenceDetected` only if the state changes. Without the
/// service (presence disabled) the event is published directly.
fn set_presence(state: &AppState, detected: bool) {
    match &state.presence {
        Some(svc) if svc.manual_sender().send(detected).is_ok() => {}
        _ => state.event_bus.publish(Event::PresenceDetected { detected }),
    }
}

/// POST /api/arena/presence - Manually set presence (routed through fusion;
/// no event if it matches the fused state)
pub async fn presence(
    State(state): State<AppState>,
    Json(payload): Json<PresenceRequest>,
) -> Json<ApiResponse<()>> {
    set_presence(&state, payload.detected);

    Json(ApiResponse::<()>::ok())
}

/// POST /api/presence/sensor - The dashboard "no sensor" switch: ignore the station radar
/// (voice and punches wake the arena, 30 s without them goes back to STANDBY). Applied at once
/// and saved in the config database (`presence.no_sensor`).
pub async fn presence_sensor(
    State(state): State<AppState>,
    Json(payload): Json<PresenceSensorRequest>,
) -> Json<ApiResponse<()>> {
    let Some(svc) = &state.presence else {
        return Json(ApiResponse::error("presence service is off (presence.enabled = false)"));
    };
    let on = payload.no_sensor;
    svc.set_no_sensor(on).await;
    let saved = state
        .db
        .config()
        .update_section("presence", "dashboard", |v| {
            v.as_object_mut().ok_or("presence section is not an object")?.insert("no_sensor".into(), on.into());
            Ok(())
        })
        .await;
    match saved {
        Ok(()) => Json(ApiResponse::<()>::ok()),
        Err(e) => Json(ApiResponse::error(format!("applied but not saved: {e:#}"))),
    }
}

/// POST /api/arena/suspend - Force the arena OFF (reason `manual`). Presence is cleared too;
/// it stays OFF until a state is set (POST /api/arena/state), a fault recovers or the schedule
/// reopens.
pub async fn suspend(State(state): State<AppState>) -> Json<ApiResponse<()>> {
    // OFF first: the presence-loss event must find the arena already OFF (it would otherwise
    // race a SHOUT -> STANDBY past the switch-off).
    let _ = state.state_machine.transition(crate::core::ArenaState::Off).await;
    set_presence(&state, false);

    Json(ApiResponse::<()>::ok())
}

/// POST /api/arena/shout - Simulate a shout
pub async fn shout(
    State(state): State<AppState>,
    Json(payload): Json<ShoutRequest>,
) -> Json<ApiResponse<()>> {
    // One second of shouting; the intensity (0..1) maps onto the strong-shout range of the
    // default tuning: 0 = a normal shout (30 dB over the floor, 1x), 1 = full strength (65 dB, 2x).
    let intensity = payload.intensity.clamp(0.0, 1.0);
    state.event_bus.publish(Event::shout_detected_at(
        payload.intensity,
        1.0,
        80.0,
        30.0 + intensity * 35.0,
    ));

    Json(ApiResponse::<()>::ok())
}

/// POST /api/arena/punch - Simulate a punch
pub async fn punch(
    State(state): State<AppState>,
    Json(payload): Json<PunchRequest>,
) -> Json<ApiResponse<()>> {
    state
        .event_bus
        .publish(Event::punch_detected(payload.power, 0.0, 0.0, 0.0));

    Json(ApiResponse::<()>::ok())
}

/// POST /api/arena/state - Force a state change. Leaving a running FIGHT (or COOLDOWN) for SHOUT or STANDBY is not one
/// step for the machine; it is walked through the states in between (`ArenaState::path_to`), so the exits run: a forced
/// STANDBY during a fight ends the fight and stops its music instead of being refused with the fight still running.
/// Every other target is one transition, refused when the machine does not allow it (SHOUT -> COOLDOWN would have to
/// start a fight).
pub async fn set_state(
    State(state): State<AppState>,
    Json(payload): Json<StateTransitionRequest>,
) -> Json<ApiResponse<()>> {
    use crate::core::ArenaState::{Cooldown, Fight, Shout, Standby};
    let from = state.state_machine.current_state().await;
    let steps = match (from, payload.state) {
        (Fight | Cooldown, Shout | Standby) => from.path_to(payload.state).unwrap_or_default(),
        (_, to) => vec![to],
    };
    for step in steps {
        if let Err(e) = state.state_machine.transition(step).await {
            return Json(ApiResponse::<()>::error(e.to_string()));
        }
    }
    Json(ApiResponse::<()>::ok())
}

/// POST /api/arena/reset_stats - Reset statistics
pub async fn reset_stats(State(state): State<AppState>) -> Json<ApiResponse<()>> {
    let _ = state.arena_tx.send(ArenaCommand::ResetStatistics);
    Json(ApiResponse::<()>::ok())
}

/// GET /api/arena/config - Get game tunables
pub async fn get_config(State(state): State<AppState>) -> Json<ApiResponse<GameTunables>> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    let _ = state.arena_tx.send(ArenaCommand::GetTunables(tx));

    match rx.await {
        Ok(tunables) => Json(ApiResponse::success(tunables)),
        Err(_) => Json(ApiResponse::error("Failed to get config")),
    }
}

/// POST /api/arena/config - Update game tunables
pub async fn update_config(
    State(state): State<AppState>,
    Json(payload): Json<GameTunables>,
) -> Json<ApiResponse<()>> {
    let _ = state.arena_tx.send(ArenaCommand::UpdateTunables(payload));
    Json(ApiResponse::<()>::ok())
}

async fn tuning(state: &AppState, op: TuningOp) -> Json<ApiResponse<TuningState<ArenaConfig>>> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    let _ = state.arena_tx.send(ArenaCommand::Tuning { op, reply: tx });
    match rx.await {
        Ok(Ok(st)) => Json(ApiResponse::success(st)),
        Ok(Err(e)) => Json(ApiResponse::error(e)),
        Err(_) => Json(ApiResponse::error("arena manager not running")),
    }
}

/// GET /api/arena/tuning - live values, defaults and descriptors of the scoring / timing keys
pub async fn tuning_get(State(state): State<AppState>) -> Json<ApiResponse<TuningState<ArenaConfig>>> {
    tuning(&state, TuningOp::Get).await
}

/// POST /api/arena/tuning - partial update `{key: value, ...}`; validated and clamped, applied at once
pub async fn tuning_set(
    State(state): State<AppState>,
    Json(body): Json<serde_json::Map<String, serde_json::Value>>,
) -> Json<ApiResponse<TuningState<ArenaConfig>>> {
    tuning(&state, TuningOp::Apply(body)).await
}

/// POST /api/arena/tuning/reset - back to the saved (or default) values
pub async fn tuning_reset(State(state): State<AppState>) -> Json<ApiResponse<TuningState<ArenaConfig>>> {
    tuning(&state, TuningOp::Reset).await
}

/// POST /api/arena/tuning/save - persist the live values into the `arena` config section in the database
pub async fn tuning_save(State(state): State<AppState>) -> Json<ApiResponse<TuningState<ArenaConfig>>> {
    tuning(&state, TuningOp::Save).await
}

/// The presence service, or the error the presence endpoints answer while it is off.
fn presence_svc(state: &AppState) -> Result<&std::sync::Arc<crate::services::presence::PresenceService>, String> {
    state.presence.as_ref().ok_or_else(|| "presence service is off (presence.enabled = false)".to_string())
}

type PresenceTuning = Json<ApiResponse<TuningState<crate::config::PresenceConfig>>>;

/// GET /api/presence/tuning - live values, defaults and descriptors of the tunable presence keys
pub async fn presence_tuning_get(State(state): State<AppState>) -> PresenceTuning {
    match presence_svc(&state) {
        Ok(svc) => Json(ApiResponse::success(svc.tuning_state().await)),
        Err(e) => Json(ApiResponse::error(e)),
    }
}

/// POST /api/presence/tuning - partial update `{key: value, ...}`; validated and clamped, applied on the next step
pub async fn presence_tuning_set(
    State(state): State<AppState>,
    Json(body): Json<serde_json::Map<String, serde_json::Value>>,
) -> PresenceTuning {
    let svc = match presence_svc(&state) {
        Ok(s) => s,
        Err(e) => return Json(ApiResponse::error(e)),
    };
    if let Err(e) = svc.tuning_apply(&body).await {
        return Json(ApiResponse::error(e));
    }
    Json(ApiResponse::success(svc.tuning_state().await))
}

/// POST /api/presence/tuning/reset - back to the saved (or loaded) values
pub async fn presence_tuning_reset(State(state): State<AppState>) -> PresenceTuning {
    match presence_svc(&state) {
        Ok(svc) => {
            svc.tuning_reset().await;
            Json(ApiResponse::success(svc.tuning_state().await))
        }
        Err(e) => Json(ApiResponse::error(e)),
    }
}

/// POST /api/presence/tuning/save - persist the live values into the `presence` config section
pub async fn presence_tuning_save(State(state): State<AppState>) -> PresenceTuning {
    let svc = match presence_svc(&state) {
        Ok(s) => s,
        Err(e) => return Json(ApiResponse::error(e)),
    };
    match svc.tuning_save().await {
        Ok(()) => Json(ApiResponse::success(svc.tuning_state().await)),
        Err(e) => Json(ApiResponse::error(e)),
    }
}

/// POST /api/station/reprovision - Send the authenticated `Reprovision` command to the station: it reboots into
/// a BLE provisioning boot and `station_provisioner` writes the Wi-Fi settings from the config to it again
/// (use after changing `station.provision.wifi_ssid` / `wifi_pass`). Needs `station.enabled` and a station
/// that has sent at least one datagram (its address is the target).
pub async fn station_reprovision(State(state): State<AppState>) -> Json<ApiResponse<()>> {
    let health = state.health.snapshot();
    if !health.features.station_enabled {
        return Json(ApiResponse::error("station is off (station.enabled = false)"));
    }
    if !health.features.provision_enabled {
        return Json(ApiResponse::error("provisioning is off (station.provision.enabled = false): the station would not get Wi-Fi settings back"));
    }
    if health.station.ip.is_none() {
        return Json(ApiResponse::error("station address unknown: no frame received from the station yet"));
    }
    state.event_bus.publish(crate::core::Event::StationReprovision);
    Json(ApiResponse::<()>::ok())
}
