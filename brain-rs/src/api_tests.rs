//! HTTP API integration tests: the real router (`build_router`) over the same
//! manager graph `main()` builds, driven with `tower::ServiceExt::oneshot`.
//! No hardware: WLED has no controllers, BLE and the microphone are not started.
use std::sync::Arc;
use std::time::Duration;

use axum::body::Body;
use axum::http::{Method, Request, StatusCode};
use axum::Router;
use http_body_util::BodyExt;
use serde_json::{json, Value};
use tower::ServiceExt;

use crate::api::SharedState;
use crate::config::Config;
use crate::core::status_registry::StatusRegistry;
use crate::core::{EventBus, SharedEventBus, StateMachine};
use crate::services::schedule_manager::LocalClock;
use crate::services::{
    ArenaManager, AudioManager, BleManager, DatabaseManager, DiscoveryManager, ScheduleManager,
    WledManager,
};

struct Api {
    app: Router,
    state: Arc<SharedState>,
}

/// Build an `AppState` backed by an in-memory DB with the arena manager running
/// (no presence fusion, no hardware) and the router on top of it.
async fn api() -> Api {
    let mut config = Config::default();
    config.led.shout_fx = crate::services::arena_manager::short_end_sequence_for_tests(); // FIGHT 0.3 s after a full bar
    config.arena.shout_bar_size = 100.0;
    config.arena.fight_bar_size = 100.0;
    config.arena.energy_decay_per_sec = 0.0;

    let bus: SharedEventBus = Arc::new(EventBus::new(1000));
    let sm = Arc::new(StateMachine::new(bus.clone()));
    let health = Arc::new(StatusRegistry::new());
    health.spawn(&bus);
    let db = Arc::new(DatabaseManager::new("sqlite::memory:").await.unwrap());
    let wled = Arc::new(
        WledManager::new(config.wled.clone(), db.clone(), bus.clone()).with_led_config(config.led.clone()),
    );
    let audio = Arc::new(AudioManager::new(config.audio.clone(), bus.clone()));
    let ble = Arc::new(BleManager::new(config.ble.clone(), bus.clone()));
    let schedule = Arc::new(
        ScheduleManager::new(
            config.schedule.clone(),
            Arc::new(LocalClock),
            sm.clone(),
            bus.clone(),
        )
        .with_persistence(db.clone())
        .await,
    );
    let discovery = Arc::new(DiscoveryManager::new(db.clone(), ble.clone(), bus.clone()));
    let arena = Arc::new(ArenaManager::new(
        config,
        sm.clone(),
        bus.clone(),
        audio.clone(),
        ble,
    ));
    let (arena_tx, arena_rx) = tokio::sync::mpsc::unbounded_channel();
    arena.clone().start(arena_rx).await.unwrap();
    sm.transition(crate::core::ArenaState::Standby).await.unwrap();
    tokio::time::sleep(Duration::from_millis(50)).await;

    let diagnostics = Arc::new(crate::services::diagnostics::Diagnostics::new(wled.loop_stats(), wled.stats(), audio.input_stats()));
    let state = Arc::new(SharedState {
        event_bus: bus,
        state_machine: sm,
        arena_tx,
        db,
        discovery,
        wled,
        schedule,
        health,
        diagnostics,
        audio,
        presence: None,
    });
    Api {
        app: crate::build_router(state.clone()),
        state,
    }
}

/// A dead arena manager is reported as an error, not as a normal-looking OFF state.
#[tokio::test]
async fn state_reports_a_dead_arena_manager_as_an_error() {
    let api = api().await;
    let (dead_tx, dead_rx) = tokio::sync::mpsc::unbounded_channel();
    drop(dead_rx);
    let s = &api.state;
    let state = Arc::new(SharedState {
        event_bus: s.event_bus.clone(),
        state_machine: s.state_machine.clone(),
        arena_tx: dead_tx,
        db: s.db.clone(),
        discovery: s.discovery.clone(),
        wled: s.wled.clone(),
        schedule: s.schedule.clone(),
        health: s.health.clone(),
        audio: s.audio.clone(),
        presence: None,
        diagnostics: s.diagnostics.clone(),
    });
    let dead = Api { app: crate::build_router(state.clone()), state };
    let (status, body) = dead.send(Method::GET, "/api/state", None).await;
    assert_eq!(status, StatusCode::OK);
    let v: Value = serde_json::from_str(&body).unwrap();
    assert_eq!(v["success"], false, "{body}");
    assert!(v["error"].as_str().unwrap().contains("arena manager"), "{body}");
}

impl Api {
    async fn send(&self, method: Method, uri: &str, body: Option<Value>) -> (StatusCode, String) {
        let mut req = Request::builder().method(method).uri(uri);
        let body = match body {
            Some(v) => {
                req = req.header("content-type", "application/json");
                Body::from(v.to_string())
            }
            None => Body::empty(),
        };
        let resp = self
            .app
            .clone()
            .oneshot(req.body(body).unwrap())
            .await
            .unwrap();
        let status = resp.status();
        let bytes = resp.into_body().collect().await.unwrap().to_bytes();
        (status, String::from_utf8_lossy(&bytes).into_owned())
    }

    async fn json(&self, method: Method, uri: &str, body: Option<Value>) -> Value {
        let (status, text) = self.send(method, uri, body).await;
        assert_eq!(status, StatusCode::OK, "{uri}: {text}");
        serde_json::from_str(&text).unwrap_or_else(|e| panic!("{uri}: bad json {e}: {text}"))
    }

    async fn get(&self, uri: &str) -> Value {
        self.json(Method::GET, uri, None).await
    }

    async fn post(&self, uri: &str, body: Value) -> Value {
        self.json(Method::POST, uri, Some(body)).await
    }

    async fn arena_state(&self) -> String {
        let v = self.get("/api/state").await;
        v["data"]["arena"]["current_state"]
            .as_str()
            .unwrap()
            .to_string()
    }

    async fn wait_state(&self, want: &str) {
        for _ in 0..50 {
            if self.arena_state().await.eq_ignore_ascii_case(want) {
                return;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        panic!("state never became {want}, is {}", self.arena_state().await);
    }
}

#[tokio::test]
async fn get_state_reports_standby_arena() {
    let api = api().await;
    let v = api.get("/api/state").await;
    assert_eq!(v["success"], true);
    assert!(v["data"]["arena"]["current_state"]
        .as_str()
        .unwrap()
        .eq_ignore_ascii_case("standby"));
    assert!(v["data"]["hardware"].is_object());
    assert!(v["data"]["statistics"].is_object());
}

#[tokio::test]
async fn presence_moves_standby_to_shout() {
    let api = api().await;
    let v = api
        .post("/api/arena/presence", json!({"detected": true}))
        .await;
    assert_eq!(v["success"], true);
    api.wait_state("shout").await;
}

#[tokio::test]
async fn presence_loss_moves_shout_back_to_standby() {
    let api = api().await;
    api.post("/api/arena/presence", json!({"detected": true})).await;
    api.wait_state("shout").await;
    api.post("/api/arena/presence", json!({"detected": false})).await;
    api.wait_state("standby").await;
}

#[tokio::test]
async fn suspend_endpoint_turns_the_arena_off() {
    let api = api().await;
    api.post("/api/arena/presence", json!({"detected": true}))
        .await;
    api.wait_state("shout").await;
    // /suspend clears presence and forces the arena OFF; it stays OFF (reason `manual`)
    // until a state is set again, presence does not wake it.
    let v = api.post("/api/arena/suspend", json!({})).await;
    assert_eq!(v["success"], true);
    api.wait_state("off").await;
    api.post("/api/arena/presence", json!({"detected": true})).await;
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert!(api.arena_state().await.eq_ignore_ascii_case("off"));
    let v = api.get("/api/state").await;
    assert_eq!(v["data"]["arena"]["off_reason"], "manual");
    let v = api.post("/api/arena/state", json!({"state": "Standby"})).await;
    assert_eq!(v["success"], true, "{v}");
}

#[tokio::test]
async fn shout_and_punch_return_ok_and_publish_events() {
    let api = api().await;
    let mut rx = api.state.event_bus.subscribe();
    assert_eq!(
        api.post("/api/arena/shout", json!({"intensity": 0.8}))
            .await["success"],
        true
    );
    assert_eq!(
        api.post("/api/arena/punch", json!({"power": 500.0})).await["success"],
        true
    );
    let mut saw = (false, false);
    while let Ok(Some(ev)) = tokio::time::timeout(Duration::from_millis(200), rx.recv()).await {
        match ev {
            crate::core::Event::ShoutDetected { .. } => saw.0 = true,
            crate::core::Event::PunchDetected { .. } => saw.1 = true,
            _ => {}
        }
    }
    assert_eq!(saw, (true, true));
}

/// A forced STANDBY during a fight is not refused with the fight (and its music) still running: it walks FIGHT -> COOLDOWN ->
/// SHOUT -> STANDBY, so the music manager sees the FIGHT exit and stops.
#[tokio::test]
async fn forcing_standby_during_a_fight_ends_the_fight() {
    use crate::core::ArenaState::{Fight, Shout};
    use crate::core::Event;
    let api = api().await;
    api.state.state_machine.transition(Shout).await.unwrap();
    api.state.state_machine.transition(Fight).await.unwrap();
    let mut rx = api.state.event_bus.subscribe();

    let v = api.post("/api/arena/state", json!({"state": "Standby"})).await;
    assert_eq!(v["success"], true, "{v}");
    assert!(api.arena_state().await.eq_ignore_ascii_case("standby"));

    let mut chain = Vec::new();
    while let Ok(Some(e)) = tokio::time::timeout(std::time::Duration::from_millis(200), rx.recv()).await {
        if let Event::StateChanged { from, to, .. } = e {
            chain.push(format!("{from}->{to}"));
        }
    }
    assert!(chain.starts_with(&["FIGHT->COOLDOWN".into(), "COOLDOWN->SHOUT".into(), "SHOUT->STANDBY".into()]), "{chain:?}");
}

#[tokio::test]
async fn shout_fills_energy_and_starts_fight() {
    let api = api().await;
    api.post("/api/arena/presence", json!({"detected": true}))
        .await;
    api.wait_state("shout").await;
    // 1 s of full-strength shouting = 200 points >= the 100-point bar (set above).
    api.post("/api/arena/shout", json!({"intensity": 1.0}))
        .await;
    api.wait_state("fight").await;
}

#[tokio::test]
async fn set_state_valid_and_invalid() {
    let api = api().await;
    let v = api
        .post("/api/arena/state", json!({"state": "Shout"}))
        .await;
    assert_eq!(v["success"], true, "{v}");
    assert!(api.arena_state().await.eq_ignore_ascii_case("shout"));

    // Shout -> Cooldown is not an allowed transition.
    let v = api
        .post("/api/arena/state", json!({"state": "Cooldown"}))
        .await;
    assert_eq!(v["success"], false);
    assert!(
        v["error"]
            .as_str()
            .unwrap()
            .to_lowercase()
            .contains("invalid"),
        "{v}"
    );
    assert!(api.arena_state().await.eq_ignore_ascii_case("shout"));

    // The pre-rework names are still accepted (old dashboards, scripts).
    let v = api.post("/api/arena/state", json!({"state": "Idle"})).await;
    assert_eq!(v["success"], true, "{v}");
    assert!(api.arena_state().await.eq_ignore_ascii_case("standby"));
    let v = api.post("/api/arena/state", json!({"state": "Suspended"})).await;
    assert_eq!(v["success"], true, "{v}");
    assert!(api.arena_state().await.eq_ignore_ascii_case("off"));
}

#[tokio::test]
async fn set_state_unknown_state_is_rejected_by_extractor() {
    let api = api().await;
    let (status, _) = api
        .send(
            Method::POST,
            "/api/arena/state",
            Some(json!({"state": "Bogus"})),
        )
        .await;
    assert!(status.is_client_error(), "{status}");
    let (status, _) = api
        .send(Method::POST, "/api/arena/state", Some(json!({})))
        .await;
    assert!(status.is_client_error(), "{status}");
}

#[tokio::test]
async fn arena_config_round_trip() {
    let api = api().await;
    let v = api.get("/api/arena/config").await;
    assert_eq!(v["success"], true);
    let mut t = v["data"].clone();
    t["punch_threshold"] = json!(3.5);
    let v = api.post("/api/arena/config", t).await;
    assert_eq!(v["success"], true);
    // The update goes through the arena command channel; poll for it.
    for _ in 0..50 {
        let d = api.get("/api/arena/config").await["data"].clone();
        if d["punch_threshold"] == 3.5 {
            return;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    panic!("config update never applied");
}

#[tokio::test]
async fn arena_config_rejects_malformed_body() {
    let api = api().await;
    let (status, _) = api
        .send(
            Method::POST,
            "/api/arena/config",
            Some(json!({"fight_duration_sec": "x"})),
        )
        .await;
    assert!(status.is_client_error(), "{status}");
}

#[tokio::test]
async fn wled_effects_without_controllers_is_an_error_response() {
    let api = api().await;
    // Behaviour note: errors are HTTP 200 with success=false.
    let v = api.get("/api/wled/effects").await;
    assert_eq!(v["success"], false);
    assert!(v["error"].as_str().is_some_and(|e| !e.is_empty()), "{v}");
    assert!(v.get("data").is_none());
}

#[tokio::test]
async fn wled_set_effect_requires_effect_name() {
    let api = api().await;
    let v = api.post("/api/wled/effect", json!({"effect": " "})).await;
    assert_eq!(v["success"], false);
    assert!(v["error"].as_str().unwrap().contains("required"));
}

#[tokio::test]
async fn schedule_get_returns_config_and_active_flag() {
    let api = api().await;
    let v = api.get("/api/schedule").await;
    assert_eq!(v["success"], true);
    assert!(v["data"]["config"].is_object());
    assert!(v["data"]["active"].is_boolean());
}

#[tokio::test]
async fn index_route_serves_html_and_bad_routes_fail() {
    let api = api().await;
    let (status, body) = api.send(Method::GET, "/", None).await;
    assert_eq!(status, StatusCode::OK);
    assert!(body.to_lowercase().contains("<html"), "{body}");
    let (status, _) = api.send(Method::GET, "/api/nope", None).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, _) = api.send(Method::GET, "/api/arena/presence", None).await;
    assert_eq!(status, StatusCode::METHOD_NOT_ALLOWED);
}

/// Publish events and wait until the health registry (a bus subscriber) has folded them in.
async fn health_after(api: &Api, events: Vec<crate::core::Event>, ready: impl Fn(&Value) -> bool) -> Value {
    for e in events {
        api.state.event_bus.publish(e);
    }
    for _ in 0..50 {
        let h = api.get("/api/state").await["data"]["hardware"]["health"].clone();
        if ready(&h) {
            return h;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    panic!("health never reached the expected state: {}", api.get("/api/state").await["data"]["hardware"]["health"]);
}

#[tokio::test]
async fn health_reports_missing_microphone_and_recovery() {
    use crate::core::audio_health::FeatureFlags;
    use crate::core::Event;
    let api = api().await;
    api.state.health.set_features(FeatureFlags { audio_input: true, ..Default::default() });
    let reason = "no microphone: only null/monitor devices present (Discard all samples (playback) or generate zero samples (capture))";
    let h = health_after(&api, vec![Event::AudioInputMissing { reason: reason.into() }], |h| h["audio_in"]["reason"].is_string()).await;
    assert_eq!(h["audio"]["connected"], false);
    assert_eq!(h["audio"]["last_error"], reason);
    assert_eq!(h["audio_in"]["status"], "no_microphone");
    assert_eq!(api.get("/api/state").await["data"]["hardware"]["audio"]["connected"], false);

    let h = health_after(
        &api,
        vec![
            Event::AudioInputInfo { device_name: "default".into(), sample_rate: 16000, pulse_source: Some("BOMGE (alsa_input.usb)".into()), external: false },
            Event::AudioDeviceConnected { device_name: "default".into() },
            Event::AudioLevelChanged { level_db: -30.0 },
        ],
        |h| h["audio_in"]["level_db"].is_number(),
    )
    .await;
    assert_eq!(h["audio"]["connected"], true);
    assert_eq!(h["audio_in"]["status"], "signal");
    assert_eq!(h["audio_in"]["source"], "microphone");
    assert_eq!(h["audio_in"]["pulse_source"], "BOMGE (alsa_input.usb)");
    assert_eq!(h["audio_in"]["sample_rate"], 16000);
    assert!(h["audio_in"]["reason"].is_null());
}

#[tokio::test]
async fn health_reports_station_audio_source_station_state_and_provisioning() {
    use crate::core::audio_health::FeatureFlags;
    use crate::core::Event;
    let api = api().await;
    let h = api.get("/api/state").await["data"]["hardware"]["health"].clone();
    assert_eq!(h["features"]["station_enabled"], false, "disabled in config, not an error");
    assert_eq!(h["station"]["connected"], false);

    api.state.health.set_features(FeatureFlags {
        audio_input: true,
        station_enabled: true,
        station_stream_audio: true,
        provision_enabled: true,
        ..Default::default()
    });
    let h = health_after(
        &api,
        vec![
            Event::AudioInputInfo { device_name: "sensor station".into(), sample_rate: 16000, pulse_source: None, external: true },
            Event::StationConnected { station_id: Some(0xabcd), fw_version: Some("0.3".into()), name: None },
            Event::StationRadar { present: true, distance_cm: Some(120), moving_energy: 5, static_energy: 7 },
            Event::StationLevel { rms_dbfs_l: -40.0, rms_dbfs_r: -42.5, peak_dbfs: -30.0 },
            Event::StationProvision { station: "station-abcd".into(), state: "failed".into(), detail: Some("no frames after provisioning".into()) },
        ],
        |h| h["station_provision"]["station-abcd"]["state"].is_string() && h["station"]["rms_dbfs_l"].is_number(),
    )
    .await;
    assert_eq!(h["features"]["station_stream_audio"], true);
    assert_eq!(h["audio_in"]["source"], "station");
    assert_eq!(h["station"]["connected"], true);
    assert_eq!(h["station"]["radar_present"], true);
    assert_eq!(h["station"]["radar_distance_cm"], 120);
    assert_eq!(h["station_provision"]["station-abcd"]["detail"], "no frames after provisioning");
}

#[tokio::test]
async fn health_reports_speaker_and_output_sink() {
    use crate::core::audio_health::FeatureFlags;
    use crate::core::Event;
    let api = api().await;
    let h = api.get("/api/state").await["data"]["hardware"]["health"].clone();
    assert_eq!(h["audio_out"]["speaker_state"], "not_configured");
    api.state.health.set_features(FeatureFlags { speaker_configured: true, ..Default::default() });
    let h = health_after(
        &api,
        vec![
            Event::SpeakerError { error: "page timeout".into() },
            Event::SpeakerBackoff { attempts: 3, retry_in_sec: 40 },
            Event::AudioOutputSink { sink: Some("alsa_output.builtin".into()), description: Some("Built-in Audio".into()), bluetooth: false, volume_pct: Some(90), muted: Some(false) },
        ],
        |h| h["audio_out"]["sink"].is_string(),
    )
    .await;
    assert_eq!(h["audio_out"]["speaker_state"], "failed");
    assert_eq!(h["audio_out"]["speaker_attempts"], 3);
    assert_eq!(h["audio_out"]["speaker_retry_in_sec"], 40);
    assert_eq!(h["audio_out"]["route"], "builtin");
    assert_eq!(h["speaker"]["last_error"], "page timeout");
    assert_eq!(h["audio_out"]["volume_pct"], 90);
}

#[tokio::test]
async fn led_preset_can_be_forced_and_is_in_the_state() {
    let api = api().await;
    let v = api.get("/api/state").await;
    assert_eq!(v["data"]["led_presets"]["available"].as_array().unwrap().len(), 5);
    let mut rx = api.state.event_bus.subscribe();
    let r = api.post("/api/led/preset", json!({"mode": "fight", "preset": "inferno"})).await;
    assert_eq!(r["success"], true);
    assert_eq!(r["data"]["fight"], "inferno");
    let v = api.get("/api/state").await;
    assert_eq!(v["data"]["led_presets"]["fight"], "inferno");
    let mut saw = false;
    while let Some(e) = rx.try_recv() {
        if matches!(e, crate::core::Event::PresetChanged { ref mode, ref preset } if mode == "fight" && preset == "inferno") {
            saw = true;
        }
    }
    assert!(saw, "PresetChanged published");
    assert_eq!(api.post("/api/led/preset", json!({"mode": "fight", "preset": "bogus"})).await["success"], false);
    assert_eq!(api.post("/api/led/preset", json!({"mode": "nope", "preset": "storm"})).await["success"], false);
    let before = api.get("/api/state").await["data"]["led_presets"]["fight"].clone();
    let r = api.post("/api/led/preset", json!({"mode": "fight", "preset": "next"})).await;
    assert_eq!(r["success"], true);
    assert_ne!(r["data"]["fight"], before, "next is a different preset");
}

/// The simulator (`simulator/web/js/brain.js` `info()`) reads these `/api/state` fields. A rename
/// on the brain side would silently zero the sim's HUD, so each one is pinned here per state.
#[tokio::test]
async fn api_state_has_the_fields_the_simulator_reads() {
    let api = api().await;
    let has = |v: &serde_json::Value, path: &[&str]| {
        let mut cur = &v["data"];
        for p in path {
            cur = &cur[*p];
        }
        assert!(!cur.is_null(), "/api/state lacks data.{}: {v}", path.join("."));
    };
    let v = api.get("/api/state").await;
    for f in ["current_state", "time_in_state_sec"] {
        has(&v, &["arena", f]);
    }
    for f in ["current_session_punches", "current_session_max_power", "total_sessions"] {
        has(&v, &["statistics", f]);
    }
    api.post("/api/arena/presence", json!({"detected": true})).await;
    let v = api.get("/api/state").await;
    for f in ["energy", "max_energy", "energy_percentage"] {
        has(&v, &["arena", f]);
    }
    api.post("/api/arena/state", json!({"state": "Fight"})).await;
    let v = api.get("/api/state").await;
    assert!(v["data"]["arena"]["current_state"].as_str().unwrap().eq_ignore_ascii_case("fight"), "{v}");
    for f in ["fight_remaining_sec", "time_since_last_activity_sec"] {
        has(&v, &["arena", f]);
    }
}

/// The dashboard "no sensor" switch: applied to the running presence service and saved in the
/// config database, so it survives a restart. Without the service it is refused.
#[tokio::test]
async fn presence_sensor_switch_applies_and_persists() {
    let api = api().await;
    let (status, body) = api.send(Method::POST, "/api/presence/sensor", Some(json!({"no_sensor": true}))).await;
    assert_eq!(status, StatusCode::OK);
    assert!(body.contains("\"success\":false"), "no presence service: {body}");

    let s = &api.state;
    let svc = Arc::new(crate::services::presence::PresenceService::new(Default::default(), s.event_bus.clone()));
    let state = Arc::new(SharedState {
        event_bus: s.event_bus.clone(),
        state_machine: s.state_machine.clone(),
        arena_tx: s.arena_tx.clone(),
        db: s.db.clone(),
        discovery: s.discovery.clone(),
        wled: s.wled.clone(),
        schedule: s.schedule.clone(),
        health: s.health.clone(),
        audio: s.audio.clone(),
        presence: Some(svc.clone()),
        diagnostics: s.diagnostics.clone(),
    });
    let with = Api { app: crate::build_router(state.clone()), state };
    let v = with.post("/api/presence/sensor", json!({"no_sensor": true})).await;
    assert_eq!(v["success"], true, "{v}");
    assert!(svc.config().await.no_sensor);
    assert!(with.state.db.config().load_config().await.unwrap().presence.no_sensor);
    let v = with.post("/api/presence/sensor", json!({"no_sensor": false})).await;
    assert_eq!(v["success"], true, "{v}");
    assert!(!svc.config().await.no_sensor);
    assert!(!with.state.db.config().load_config().await.unwrap().presence.no_sensor);
}

/// GET /api/diagnostics: the report's sections are there before any sample (no vitals yet) and
/// the verdict is OK on an idle test brain.
#[tokio::test]
async fn diagnostics_report_is_served() {
    let api = api().await;
    let v = api.get("/api/diagnostics").await;
    assert_eq!(v["success"], true, "{v}");
    let d = &v["data"];
    assert_eq!(d["level"], "ok", "{d}");
    assert_eq!(d["issues"], json!([]));
    assert_eq!(d["realtime"]["running"], false);
    assert!(d["controllers"].is_array());
    assert!(d["system"].is_null(), "no sample taken yet: {d}");
    assert!(d["audio"]["active"].is_boolean());
    assert!(d["runtime"]["bus_skipped_total"].is_u64());
}
