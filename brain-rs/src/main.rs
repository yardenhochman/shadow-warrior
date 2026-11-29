mod api;
mod config;
mod core;
mod led;
mod models;
mod services;
#[cfg(test)]
mod integration_tests;
#[cfg(test)]
mod api_tests;
#[cfg(test)]
mod architecture_tests;
#[cfg(test)]
mod test_util;

use anyhow::Result;
use axum::{
    routing::{get, post},
    Router,
};
use std::sync::Arc;
use tower_http::services::ServeDir;
use tower_http::trace::TraceLayer;
use tracing::{info, Level};
use tracing_subscriber::FmtSubscriber;

use crate::api::{arena, status, SharedState};
use crate::core::{EventBus, StateMachine};
use crate::services::{
    ArenaManager, AudioManager, BleManager, DatabaseManager, DiscoveryManager, MusicManager,
    TasmotaManager, WledManager, ScheduleManager,
};

#[tokio::main]
async fn main() -> Result<()> {
    // Offline shout evaluation over WAV files: no services, no hardware.
    let args: Vec<String> = std::env::args().collect();
    if args.get(1).map(String::as_str) == Some("eval-wav") {
        return services::wav_eval::cli(&args[2..]);
    }

    // Offline shout detector tuning on labelled recordings (docs/SOUND.md, "Tuning on recordings").
    if args.get(1).map(String::as_str) == Some("shout-replay") {
        if let Err(e) = services::shout_replay::cli(&args[2..]) {
            eprintln!("error: {e:#}");
            std::process::exit(1);
        }
        return Ok(());
    }

    if args.get(1).map(String::as_str) == Some("config") {
        return services::config_cli::cli(&args[2..]).await;
    }
    let flags = StartFlags::parse(&args[1..])?;

    // Database first: it holds the configuration (the DB path itself comes from DATABASE_URL).
    let database_url = services::database_manager::database_url();
    if database_url == "sqlite:shadow_warrior.db" && !std::path::Path::new("shadow_warrior.db").exists() {
        std::fs::File::create("shadow_warrior.db")?;
    }
    let db_manager: Arc<DatabaseManager> = Arc::new(DatabaseManager::new(&database_url).await?);
    let config_store = db_manager.config();
    if flags.reset_config {
        config_store.reset("reset-config flag").await?;
    }
    // First boot only: import config.yaml (never modified afterwards). See services/config_store.rs.
    config_store.seed_from_yaml(&flags.seed_path).await?;
    let mut config = config_store.load_config().await?;
    // Bootstrap values that override the stored ones: --bind / --port (BRAIN_SERVER works too).
    if let Some(b) = &flags.bind {
        config.server.host = b.clone();
    }
    if let Some(p) = flags.port {
        config.server.port = p;
    }

    // Initialize logging
    let subscriber = FmtSubscriber::builder()
        .with_max_level(
            config
                .server
                .log_level
                .parse::<Level>()
                .unwrap_or(Level::INFO),
        )
        .with_writer(|| BroadcastWriter)
        .finish();
    tracing::subscriber::set_global_default(subscriber)?;

    info!("🥊 Shadow Warrior Brain starting...");
    info!("Configuration loaded from the database {}", database_url);
    if flags.reset_config {
        tracing::warn!("--reset-config: stored configuration wiped, running on built-in defaults");
    }

    // Initialize event bus
    let event_bus = Arc::new(EventBus::new(1000));
    info!("Event bus initialized");

    // Initialize state machine
    let state_machine = Arc::new(StateMachine::new(event_bus.clone()));
    info!("State machine initialized");

    // Initialize hardware managers
    let ble_manager = Arc::new(BleManager::new(config.ble.clone(), event_bus.clone()));
    info!("BLE manager initialized");

    let audio_manager = Arc::new(AudioManager::new(config.audio.clone(), event_bus.clone()).with_config_store(config_store.clone()));
    info!("Audio manager initialized");

    let wled_manager = Arc::new(WledManager::new(config.wled.clone(), db_manager.clone(), event_bus.clone()).with_led_config(config.led.clone()));
    info!("WLED manager initialized");

    let tasmota_manager = Arc::new(TasmotaManager::new(
        config.tasmota.clone(),
        event_bus.clone(),
    ));
    info!("Tasmota manager initialized");

    let music_manager = Arc::new(MusicManager::new(config.music.clone(), event_bus.clone()));
    // A fight plays the one song it started with; its end ends the fight (docs/GAME.md).
    music_manager.set_single_track(true);
    info!("Music manager initialized");

    // A bad stored schedule must not keep the installation down: run unscheduled and say so.
    if let Err(e) = ScheduleManager::validate(&config.schedule) {
        tracing::error!("Invalid schedule in config ({e}); ignoring it. Fix with `config set schedule ...`");
        config.schedule = config::ScheduleConfig::default();
    }
    let schedule_manager = Arc::new(
        ScheduleManager::new(
            config.schedule.clone(),
            Arc::new(services::schedule_manager::LocalClock),
            state_machine.clone(),
            event_bus.clone(),
        )
        .with_persistence(db_manager.clone())
        .await,
    );
    info!("Schedule manager initialized");

    let arena_manager = Arc::new(
        ArenaManager::new(
            config.clone(),
            state_machine.clone(),
            event_bus.clone(),
            audio_manager.clone(),
            ble_manager.clone(),
        )
        .with_schedule_gate(schedule_manager.gate())
        .with_config_store(config_store.clone()),
    );
    info!("Arena manager initialized");

    // Start hardware managers
    info!("Starting hardware managers...");
    let health_registry = Arc::new(core::status_registry::StatusRegistry::with_stale_after(
        std::time::Duration::from_secs(config.server.health_stale_sec),
    ));
    health_registry.spawn(&event_bus);
    // Turns lasting device faults into OFF + the error light (docs/GAME.md, Error indication).
    services::fault_monitor::spawn(event_bus.clone(), health_registry.clone(), config.arena.fault_grace_sec);
    ble_manager.start().await?;
    // Keeps the paired Bluetooth speaker (and its A2DP profile) connected; off unless speaker.address is set.
    let _speaker = services::speaker_manager::spawn(config.speaker.clone(), event_bus.clone());
    // A missing/unsupported microphone must not take the whole brain down
    // (BLE, LEDs, plugs still work); report it through the health registry.
    let station_audio = config.station.enabled && config.station.stream_audio;
    if station_audio {
        // The station's raw stream replaces the local microphone.
        audio_manager.attach_external("sensor station", services::station_manager::AUDIO_RATE).await;
    } else {
        // Retries in the background until a microphone shows up (USB mic plugged in late).
        tokio::spawn(audio_manager.clone().start_with_retry());
    }
    health_registry.set_features(core::audio_health::FeatureFlags {
        audio_input: config.audio.input || station_audio,
        station_enabled: config.station.enabled,
        station_stream_audio: station_audio,
        provision_enabled: config.station.provision.enabled,
        speaker_configured: config.speaker.address.as_deref().is_some_and(|a| !a.trim().is_empty()),
    });
    // Default output sink (PipeWire/Pulse) for the dashboard's speaker card.
    let _sinks = services::audio_output::spawn(event_bus.clone());
    let _mdns = (!config.server.mdns_name.is_empty()).then(|| {
        let station_port = config.station.udp_bind.as_deref().and_then(|b| b.rsplit(':').next()).and_then(|p| p.parse().ok());
        services::mdns_advert::advertise(&config.server.mdns_name, config.server.port, station_port.filter(|_| config.station.enabled))
    });
    let _station = if config.station.enabled {
        match services::station_manager::spawn(
            config.station.clone(),
            event_bus.clone(),
            station_audio.then(|| audio_manager.clone()),
        )
        .await
        {
            Ok(h) => Some(h),
            Err(e) => {
                tracing::error!("Station link failed to start: {e:#}");
                event_bus.publish(core::Event::StationError { error: format!("start: {e:#}") });
                None
            }
        }
    } else {
        None
    };
    let _provisioner = if config.station.provision.enabled {
        match services::station_provisioner::spawn(&config.station, config.ble.adapter.clone(), event_bus.clone()) {
            Ok(h) => Some(h),
            Err(e) => {
                tracing::error!("{e:#}");
                None
            }
        }
    } else {
        None
    };
    audio_manager.clone().start_shout_clip_trigger();
    let presence_manual = if config.presence.enabled {
        let svc = Arc::new(services::presence::PresenceService::new(
            config.presence.clone(),
            event_bus.clone(),
        ));
        let manual = svc.manual_sender();
        svc.start(audio_manager.subscribe_features());
        info!("Presence service started");
        Some(manual)
    } else {
        None
    };
    wled_manager.start().await?;
    wled_manager.clone().start_event_loop();
    wled_manager.clone().spawn_cache_warmup();
    wled_manager.clone().spawn_health_poll();
    tasmota_manager.clone().start_event_loop();
    music_manager.load_playlist().await?;
    music_manager.clone().start_advance_loop();
    if config.sound.enabled {
        // Cue files are optional: a missing one is logged once and skipped (docs/SOUND.md).
        Arc::new(services::SoundManager::new(
            config.sound.clone(),
            event_bus.clone(),
            music_manager.clone(),
        ))
        .start();
        info!("Sound cues enabled (dir {:?})", config.sound.dir);
    }

    spawn_music_event_loop(music_manager.clone(), audio_manager.clone(), &event_bus);

    // Create channel for API commands to arena manager
    let (arena_tx, arena_rx) = tokio::sync::mpsc::unbounded_channel();

    // Start arena manager
    info!("Starting arena manager...");
    arena_manager.clone().start(arena_rx).await?;

    // Publish startup event
    event_bus.publish(core::Event::SystemStartup);

    // OFF -> STANDBY. The fault monitor and the schedule take it back to OFF if needed.
    state_machine
        .transition(core::ArenaState::Standby)
        .await?;
    info!("Initial state set to STANDBY");

    // Apply the schedule immediately, then keep enforcing it
    schedule_manager.tick().await;
    schedule_manager.clone().start();

    // Initialize discovery manager
    let discovery_manager = Arc::new(DiscoveryManager::new(
        db_manager.clone(),
        ble_manager.clone(),
        event_bus.clone(),
    ));
    info!("Discovery manager initialized");

    // Build shared state for API handlers
    let app_state = Arc::new(SharedState {
        event_bus: event_bus.clone(),
        state_machine: state_machine.clone(),
        arena_tx,
        db: db_manager,
        discovery: discovery_manager,
        wled: wled_manager.clone(),
        schedule: schedule_manager.clone(),
        health: health_registry.clone(),
        audio: audio_manager.clone(),
        presence_manual,
    });

    // Optional read-only BLE GATT status service (never fatal).
    let ble_status = if config.ble_status.enabled {
        services::ble_status::spawn(
            config.ble_status.clone(),
            config.ble.adapter.clone(),
            ble_status_snapshot_fn(app_state.clone()),
        )
    } else {
        None
    };

    let app = build_router(app_state);

    // Start server
    let addr = format!("{}:{}", config.server.host, config.server.port);
    info!("🚀 Starting server on {}", addr);
    info!("🌐 Dashboard available at http://localhost:{}", config.server.port);

    let listener = tokio::net::TcpListener::bind(&addr).await?;
    axum::serve(listener, app)
        .with_graceful_shutdown(shutdown_signal())
        .await?;

    // Cleanup on shutdown
    info!("Shutting down...");
    if let Some(h) = ble_status {
        h.shutdown().await;
    }
    ble_manager.shutdown().await;
    event_bus.publish(core::Event::SystemShutdown);

    Ok(())
}

/// Resolves on SIGINT or SIGTERM so `main` can run its cleanup.
async fn shutdown_signal() {
    use tokio::signal::unix::{signal, SignalKind};
    let mut term = signal(SignalKind::terminate()).expect("install SIGTERM handler");
    tokio::select! {
        _ = tokio::signal::ctrl_c() => {}
        _ = term.recv() => {}
    }
    info!("Shutdown signal received");
}

// Serve index.html at root

/// Music ends with the session (COOLDOWN entry) and on any other way out of FIGHT
/// (FIGHT -> OFF), otherwise it keeps playing with `playback_active` raised.
fn stops_music(event: &core::Event) -> bool {
    match event {
        core::Event::SessionEnded { .. } => true,
        core::Event::StateChanged { from, .. } => from == &core::ArenaState::Fight.to_string(),
        _ => false,
    }
}

/// Handle music playback via events (kept out of the managers to avoid non-Send issues).
fn spawn_music_event_loop(
    music_manager: Arc<MusicManager>,
    audio_manager: Arc<AudioManager>,
    event_bus: &Arc<EventBus>,
) {
    let mut music_event_rx = event_bus.subscribe();
    tokio::spawn(async move {
        use tracing::warn;
        loop {
            let Some(event) = music_event_rx.recv().await else { break };
            {
                match event {
                    core::Event::FightStarted { .. } => {
                        if let Err(e) = music_manager.play().await {
                            warn!("Failed to start music: {}", e);
                        }
                    }
                    core::Event::MusicStarted { .. } => audio_manager.set_playback_active(true),
                    core::Event::MusicStopped => audio_manager.set_playback_active(false),
                    ev if stops_music(&ev) => music_manager.stop().await,
                    _ => {}
                }
            }
        }
    });
}

/// Gather the BLE status snapshot from the same sources as `/api/state`
/// plus presence (tracked from events) and the schedule gate.
fn ble_status_snapshot_fn(state: Arc<SharedState>) -> services::ble_status::SnapshotFn {
    use crate::services::arena_manager::ArenaCommand;
    use crate::services::ble_status::{DeviceFlag, DeviceKind, StatusSnapshot};
    use std::sync::atomic::{AtomicBool, Ordering};

    let presence = Arc::new(AtomicBool::new(false));
    {
        let presence = presence.clone();
        let mut rx = state.event_bus.subscribe();
        tokio::spawn(async move {
            loop {
                match rx.recv().await {
                    Some(core::Event::PresenceDetected { detected }) => presence.store(detected, Ordering::Relaxed),
                    Some(_) => {}
                    None => break,
                }
            }
        });
    }
    Arc::new(move || {
        let state = state.clone();
        let presence = presence.clone();
        Box::pin(async move {
            let (st_tx, st_rx) = tokio::sync::oneshot::channel();
            let (stats_tx, stats_rx) = tokio::sync::oneshot::channel();
            let _ = state.arena_tx.send(ArenaCommand::GetState(st_tx));
            let _ = state.arena_tx.send(ArenaCommand::GetStatistics(stats_tx));
            let arena = st_rx.await.ok();
            let stats = stats_rx.await.unwrap_or_default();
            let health = state.health.snapshot();
            // Names (WLED IPs, Tasmota labels) are used only for ordering and never
            // leave this function: the BLE encoder derives opaque ids from position.
            let flag = |k: DeviceKind, d: &core::status_registry::DeviceHealth| DeviceFlag {
                kind: k,
                connected: d.connected,
                stale: d.stale,
            };
            let mut devices = vec![
                flag(DeviceKind::Ble, &health.ble),
                flag(DeviceKind::Audio, &health.audio),
                flag(DeviceKind::Music, &health.music),
            ];
            let mut wled: Vec<_> = health.wled.iter().collect();
            wled.sort_by(|a, b| a.0.cmp(b.0));
            devices.extend(wled.into_iter().map(|(_, d)| flag(DeviceKind::Wled, d)));
            let mut tasmota: Vec<_> = health.tasmota.iter().collect();
            tasmota.sort_by(|a, b| a.0.cmp(b.0));
            devices.extend(tasmota.into_iter().map(|(_, d)| flag(DeviceKind::Tasmota, d)));
            StatusSnapshot {
                state: arena
                    .as_ref()
                    .map(|a| ble_state_label(a.current_state))
                    .unwrap_or_else(|| "unknown".into()),
                energy_pct: arena.as_ref().and_then(|a| a.energy_percentage),
                fight_remaining_sec: arena.as_ref().and_then(|a| a.fight_remaining_sec),
                punches: stats.current_session_punches,
                max_power: stats.current_session_max_power,
                total_sessions: stats.total_sessions,
                schedule_active: state.schedule.status().await.active,
                presence: presence.load(Ordering::Relaxed),
                uptime_sec: stats.uptime_sec,
                devices,
            }
        })
    })
}

/// Arena state as the BLE status label. OFF keeps its pre-rework wire word `suspended`
/// (the only exact state that is public with `expose_activity: false`); the rest are the
/// lowercase state names.
fn ble_state_label(state: core::ArenaState) -> String {
    match state {
        core::ArenaState::Off => "suspended".to_string(),
        s => s.to_string().to_ascii_lowercase(),
    }
}

/// Build the HTTP router: web UI, static files and all `/api` routes.
fn build_router(app_state: Arc<SharedState>) -> Router {
    Router::new()
        // Serve web UI
        .route("/", get(serve_index))
        .nest_service("/static", ServeDir::new("src/web"))
        // API routes
        .route("/api/state", get(status::get_state))
        .route("/api/events", get(status::get_events))
        .route("/api/logs", get(status::get_logs))
        .route("/api/stats", get(status::get_statistics))
        .route("/api/arena/presence", post(arena::presence))
        .route("/api/arena/suspend", post(arena::suspend))
        .route("/api/arena/shout", post(arena::shout))
        .route("/api/arena/punch", post(arena::punch))
        .route("/api/arena/state", post(arena::set_state))
        .route("/api/arena/reset_stats", post(arena::reset_stats))
        .route("/api/arena/config", get(arena::get_config))
        .route("/api/arena/config", post(arena::update_config))
        .route("/api/arena/tuning", get(arena::tuning_get).post(arena::tuning_set))
        .route("/api/arena/tuning/reset", post(arena::tuning_reset))
        .route("/api/arena/tuning/save", post(arena::tuning_save))
        .route("/api/audio/clip", post(api::audio::record_clip))
        .route("/api/audio/record/start", post(api::audio::record_start))
        .route("/api/audio/record/stop", post(api::audio::record_stop))
        .route("/api/audio/record/status", get(api::audio::record_status))
        .route("/api/audio/tuning", get(api::audio::tuning_get).post(api::audio::tuning_set))
        .route("/api/audio/tuning/reset", post(api::audio::tuning_reset))
        .route("/api/audio/tuning/save", post(api::audio::tuning_save))
        .route("/api/schedule", get(api::schedule::get_schedule))
        .route("/api/schedule", post(api::schedule::update_schedule))
        // WLED routes
        .route("/api/wled/effects", get(api::wled::get_effects))
        .route("/api/wled/palettes", get(api::wled::get_palettes))
        .route("/api/wled/effect", post(api::wled::set_effect))
        // LED effect presets
        .route("/api/led/presets", get(api::led::get_presets))
        .route("/api/led/preset", post(api::led::set_preset))
        // Discovery routes
        .route("/api/discovery/scan", post(api::discovery::scan_hardware))
        .route("/api/devices", get(api::discovery::get_devices))
        .route("/api/devices", post(api::discovery::add_device))
        .route("/api/devices/:id", post(api::discovery::delete_device)) // Use post for delete in some simple UIs or just use delete
        // Add state for all routes
        .with_state(app_state)
        // Add tracing middleware
        .layer(TraceLayer::new_for_http())
}

async fn serve_index() -> axum::response::Html<String> {
    let html = std::fs::read_to_string("src/web/index.html")
        .unwrap_or_else(|_| "<h1>Error loading dashboard</h1>".to_string());
    axum::response::Html(html)
}

fn strip_ansi(s: &str) -> String {
    let mut result = String::with_capacity(s.len());
    let mut in_escape = false;
    let mut chars = s.chars().peekable();
    
    while let Some(c) = chars.next() {
        if c == '\x1b' {
            if let Some(&'[') = chars.peek() {
                chars.next(); // consume '['
                in_escape = true;
                continue;
            }
        }
        if in_escape {
            if c.is_ascii_alphabetic() {
                in_escape = false;
            }
            continue;
        }
        result.push(c);
    }
    result
}

/// Start flags (bootstrap values that cannot live in the database).
#[derive(Debug, Default)]
struct StartFlags {
    reset_config: bool,
    seed_path: std::path::PathBuf,
    port: Option<u16>,
    bind: Option<String>,
}

impl StartFlags {
    fn parse(args: &[String]) -> Result<Self> {
        let mut f = StartFlags {
            seed_path: std::env::var("SEED_CONFIG").unwrap_or_else(|_| "config.yaml".into()).into(),
            ..Default::default()
        };
        let mut it = args.iter();
        while let Some(a) = it.next() {
            let mut val = |name: &str| it.next().cloned().ok_or_else(|| anyhow::anyhow!("{name} needs a value"));
            match a.as_str() {
                "--reset-config" => f.reset_config = true,
                "--seed-config" => f.seed_path = val("--seed-config")?.into(),
                "--port" => f.port = Some(val("--port")?.parse().map_err(|_| anyhow::anyhow!("--port: not a port number"))?),
                "--bind" => f.bind = Some(val("--bind")?),
                other => anyhow::bail!(
                    "unknown argument {other}\nflags: --reset-config  --seed-config PATH (env SEED_CONFIG)  --port N  --bind ADDR\nsubcommands: config, eval-wav"
                ),
            }
        }
        Ok(f)
    }
}

#[derive(Clone, Copy)]
struct BroadcastWriter;

impl std::io::Write for BroadcastWriter {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        let stdout = std::io::stdout();
        let mut handle = stdout.lock();
        let n = handle.write(buf)?;
        
        if let Ok(s) = std::str::from_utf8(&buf[..n]) {
            let cleaned = strip_ansi(s);
            let broadcaster = crate::api::status::get_log_broadcaster();
            let _ = broadcaster.send(cleaned);
        }
        Ok(n)
    }

    fn flush(&mut self) -> std::io::Result<()> {
        std::io::stdout().flush()
    }
}


#[cfg(test)]
mod music_stop_tests {
    use super::*;
    use chrono::Utc;

    fn changed(from: &str, to: &str) -> core::Event {
        core::Event::StateChanged { from: from.into(), to: to.into(), timestamp: Utc::now() }
    }

    #[test]
    fn music_stops_on_every_exit_from_fight() {
        assert!(stops_music(&core::Event::SessionEnded { timestamp: Utc::now() }));
        for to in ["COOLDOWN", "STANDBY", "OFF"] {
            assert!(stops_music(&changed("FIGHT", to)), "FIGHT -> {to}");
        }
        assert!(!stops_music(&changed("SHOUT", "FIGHT")));
        assert!(!stops_music(&changed("STANDBY", "SHOUT")));
        assert!(!stops_music(&core::Event::EnergyFull));
    }
}

#[cfg(test)]
mod ble_label_tests {
    use super::*;

    #[test]
    fn off_is_reported_as_suspended_on_the_wire() {
        assert_eq!(ble_state_label(core::ArenaState::Off), "suspended");
        assert_eq!(ble_state_label(core::ArenaState::Standby), "standby");
        assert_eq!(ble_state_label(core::ArenaState::Shout), "shout");
        assert_eq!(ble_state_label(core::ArenaState::Fight), "fight");
    }
}
