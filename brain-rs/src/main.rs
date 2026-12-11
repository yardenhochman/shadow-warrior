mod api;
mod config;
mod core;
mod led;
mod models;
mod services;
mod version;
#[cfg(test)]
mod integration_tests;
#[cfg(test)]
mod api_tests;
#[cfg(test)]
mod architecture_tests;
#[cfg(test)]
mod test_util;
#[cfg(test)]
mod schedule_parity_tests;

use anyhow::Result;
use axum::{
    routing::{get, post},
    Router,
};
use std::future::IntoFuture;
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

fn main() -> Result<()> {
    // First: a panic in any task or thread must end the process so systemd restarts it.
    core::panic_exit::install();
    let rt = core::rt::build_main()?;
    // Realtime loops (LED, station DSP) get their own threads; kept alive until exit.
    let realtime = core::rt::install_realtime()?;
    let result = rt.block_on(run());
    // Dropping a runtime waits for its blocking threads (BLE, audio, file I/O) without limit; a
    // stuck one would hold the process until systemd SIGKILLs it. Bound the wait.
    realtime.shutdown_timeout(core::rt::RUNTIME_EXIT);
    rt.shutdown_timeout(core::rt::RUNTIME_EXIT);
    result
}

async fn run() -> Result<()> {
    // Offline shout evaluation over WAV files: no services, no hardware.
    let args: Vec<String> = std::env::args().collect();
    if matches!(args.get(1).map(String::as_str), Some("--version" | "-V")) {
        println!("shadow-warrior-brain {}", version::long());
        return Ok(());
    }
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
    if args.get(1).map(String::as_str) == Some("speaker") {
        if let Err(e) = services::speaker_cli::cli(&args[2..]).await {
            eprintln!("error: {e:#}");
            std::process::exit(1);
        }
        return Ok(());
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
        .with_writer(|| core::log_stream::Writer)
        .finish();
    tracing::subscriber::set_global_default(subscriber)?;

    // systemd watchdog pings (only when the unit has WatchdogSec=; a no-op otherwise).
    core::watchdog::spawn();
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

    let music_manager = Arc::new(MusicManager::new(config.music.clone(), event_bus.clone()).with_cooldown_fade_sec(config.music.cooldown_fade_sec.min(config.arena.cooldown_duration_sec as f32)));
    // A fight plays the one song it started with; its end ends the fight (docs/GAME.md).
    music_manager.set_single_track(true);
    info!("Music manager initialized");

    let mut wled_manager = WledManager::new(config.wled.clone(), db_manager.clone(), event_bus.clone()).with_led_config(config.led.clone())
        .with_cooldown_fade_sec(config.arena.cooldown_duration_sec as f32)
        .with_shout_scoring(services::scoring::shout_scoring(&config.arena));
    // Beat layer (led.beat_layer, off by default): FIGHT lights pump with the music's beat,
    // reading the music manager's play position without locks (docs/MUSIC.md "Play position").
    if config.led.beat_layer {
        let grids = crate::led::beat::load_beat_grids(&config.music.playlist_dir);
        info!("Beat layer on: latency {} s", config.led.beat_latency);
        wled_manager = wled_manager.with_beat_layer(crate::services::wled_manager::BeatSource { clock: music_manager.clock(), grids: Arc::new(grids) });
    }
    let wled_manager = Arc::new(wled_manager);
    info!("WLED manager initialized");

    let tasmota_manager = Arc::new(TasmotaManager::new(
        config.tasmota.clone(),
        event_bus.clone(),
    ));
    info!("Tasmota manager initialized");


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
    info!("shadow-warrior-brain {}", version::long());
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
        punch_starts_fight: config.arena.punch_starts_fight,
    });
    if config.arena.punch_starts_fight {
        tracing::warn!("EMERGENCY switch arena.punch_starts_fight is ON: a punch in SHOUT starts the fight and a lost microphone does not turn the arena OFF");
    }
    // Reopens the microphone and the speaker output when PipeWire restarts under the running brain.
    let _audio_watch = services::audio_watch::spawn(audio_manager.clone());
    // Default output sink (PipeWire/Pulse) for the dashboard's speaker card.
    let _sinks = services::audio_output::spawn(event_bus.clone(), Some(config_store.clone()), config.speaker.volume);
    let _mdns = (!config.server.mdns_name.is_empty()).then(|| {
        let station_port = config.station.udp_port().filter(|_| config.station.enabled);
        services::mdns_advert::advertise(&config.server.mdns_name, config.server.port, station_port)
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
    let presence = if config.presence.enabled {
        let svc = Arc::new(
            services::presence::PresenceService::new(config.presence.clone(), event_bus.clone())
                .with_config_store(config_store.clone()),
        );
        svc.clone().start(audio_manager.subscribe_features());
        info!("Presence service started");
        Some(svc)
    } else {
        None
    };
    wled_manager.start().await?;
    wled_manager.clone().start_event_loop();
    wled_manager.clone().spawn_cache_warmup();
    wled_manager.clone().spawn_health_poll();
    wled_manager.clone().spawn_detection();
    tasmota_manager.clone().start_event_loop();
    music_manager.load_playlist().await?;
    music_manager.clone().start_advance_loop();
    services::shout_origin::ShoutOrigin::default().spawn(event_bus.clone());
    if config.sound.heartbeat {
        services::heartbeat::Heartbeat::new(config.sound.heartbeat_volume, Box::new(services::heartbeat::RodioBeatOutput::default()))
            .spawn(event_bus.clone());
    }
    // the SHOUT bar's explosion: built in, independent of `sound.enabled` (services/explosion.rs)
    services::explosion::start(&config, event_bus.clone());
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

    music_manager.clone().start_event_loop();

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

    // Performance diagnostics: counters, host vitals every 5 s, a summary log line every 30 s.
    let diagnostics = Arc::new(services::diagnostics::Diagnostics::new(
        wled_manager.loop_stats(),
        wled_manager.stats(),
        audio_manager.input_stats(),
    ));
    diagnostics.clone().spawn();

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
        presence,
        diagnostics,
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
    // Open SSE/WebSocket streams never end, so axum's graceful drain alone can wait forever:
    // give it a short grace after the signal, then carry on with the cleanup below.
    let stop = Arc::new(tokio::sync::Notify::new());
    let serve = axum::serve(listener, app)
        .with_graceful_shutdown(shutdown_signal(stop.clone()))
        .into_future();
    if let Some(served) = core::rt::serve_with_grace(serve, stop.notified(), core::rt::SHUTDOWN_DRAIN).await {
        served?;
    }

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
async fn shutdown_signal(stop: Arc<tokio::sync::Notify>) {
    use tokio::signal::unix::{signal, SignalKind};
    let mut term = signal(SignalKind::terminate()).expect("install SIGTERM handler");
    tokio::select! {
        _ = tokio::signal::ctrl_c() => {}
        _ = term.recv() => {}
    }
    info!("Shutdown signal received");
    stop.notify_one();
}

// Serve index.html at root

/// Music ends with the session (COOLDOWN entry) and on any other way out of FIGHT
/// (FIGHT -> OFF), otherwise it keeps playing with `playback_active` raised.
/// Gather the BLE status snapshot from the same sources as `/api/state`
/// plus presence (tracked from events) and the schedule gate.
fn ble_status_snapshot_fn(state: Arc<SharedState>) -> services::ble_status::SnapshotFn {
    use crate::services::arena_manager::ArenaCommand;
    use crate::services::ble_status::{state_label, DeviceFlag, DeviceKind, StatusSnapshot, UNKNOWN_STATE_LABEL};
    use std::sync::atomic::{AtomicBool, Ordering};

    let presence = Arc::new(AtomicBool::new(false));
    {
        let presence = presence.clone();
        let mut rx = state.event_bus.subscribe_named("main.tap");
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
                    .map(|a| state_label(a.current_state))
                    .unwrap_or_else(|| UNKNOWN_STATE_LABEL.into()),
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

/// Build the HTTP router: web UI, static files and all `/api` routes.
fn build_router(app_state: Arc<SharedState>) -> Router {
    web_ui()
        // API routes
        .route("/api/state", get(status::get_state))
        .route("/api/events", get(status::get_events))
        .route("/api/logs", get(status::get_logs))
        .route("/api/stats", get(status::get_statistics))
        .route("/api/diagnostics", get(status::get_diagnostics))
        .route("/api/arena/presence", post(arena::presence))
        .route("/api/presence/sensor", post(arena::presence_sensor))
        .route("/api/presence/tuning", get(arena::presence_tuning_get).post(arena::presence_tuning_set))
        .route("/api/presence/tuning/reset", post(arena::presence_tuning_reset))
        .route("/api/presence/tuning/save", post(arena::presence_tuning_save))
        .route("/api/station/reprovision", post(arena::station_reprovision))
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
        .route("/api/audio/volume", post(api::audio::volume_set))
        .route("/api/version", get(api::system::version_get))
        .route("/api/system/time", get(api::system::time_get).post(api::system::time_set))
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

/// The dashboard page and its static files. Browsers must revalidate them on every load
/// (`Cache-Control: no-cache`; Last-Modified makes that a cheap 304): without it a browser keeps
/// a heuristically cached old app.js next to a new index.html after a deploy, and new panels
/// stay empty.
fn web_ui<S: Clone + Send + Sync + 'static>() -> Router<S> {
    use axum::http::{header::CACHE_CONTROL, HeaderValue};
    Router::new()
        .route("/", get(serve_index))
        .nest_service("/static", ServeDir::new("src/web"))
        .layer(tower_http::set_header::SetResponseHeaderLayer::overriding(CACHE_CONTROL, HeaderValue::from_static("no-cache")))
}

async fn serve_index() -> axum::response::Html<String> {
    let html = std::fs::read_to_string("src/web/index.html")
        .unwrap_or_else(|_| "<h1>Error loading dashboard</h1>".to_string());
    axum::response::Html(html)
}

#[cfg(test)]
mod web_ui_tests {
    use tower::ServiceExt;

    /// The page and its scripts are revalidated on every load, so a deploy is picked up at once.
    #[tokio::test]
    async fn dashboard_files_are_never_used_from_cache_unchecked() {
        for path in ["/", "/static/app.js", "/static/style.css"] {
            let req = axum::http::Request::get(path).body(axum::body::Body::empty()).unwrap();
            let res = super::web_ui::<()>().oneshot(req).await.unwrap();
            assert_eq!(res.status(), 200, "{path}");
            assert_eq!(res.headers().get("cache-control").map(|v| v.to_str().unwrap()), Some("no-cache"), "{path}");
        }
    }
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
                    "unknown argument {other}\nflags: --version  --reset-config  --seed-config PATH (env SEED_CONFIG)  --port N  --bind ADDR\nsubcommands: config, eval-wav, shout-replay"
                ),
            }
        }
        Ok(f)
    }
}
