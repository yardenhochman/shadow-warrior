use anyhow::Result;
use reqwest::Client;
use serde_json::json;
use std::net::UdpSocket;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::{Notify, RwLock};
use tokio::time::interval;
use tracing::{debug, error, info, warn};

use crate::config::{columns_total, LedConfig, next_free_column, pin_columns, StripConfig, DEFAULT_STRIP_LEDS, WledConfig, WledController, WledEffect};
use crate::core::{ArenaState, Event, FaultKind, SharedEventBus, Subscription};
use crate::led::arena::{ArenaScene, SceneStyle};
use crate::led::layout::controller_strips;
use crate::led::presets::{Mode as PresetMode, PresetSelector};
use crate::led::beat::{BeatGrids, BeatLayer, BeatStyle};
use crate::led::roles::PunchRoles;
use shadow_warrior_led::layers::fight_fx::{base_punch_sec, punch_flash_sec};
use shadow_warrior_led::presets::accent::Accent;
use crate::led::{ColumnLayout, Inputs};
use crate::services::music_manager::MusicClock;
use crate::models::{WledOutput, WledStatus};
use crate::services::database_manager::SharedDatabaseManager;
use crate::services::diagnostics::counters::{SendOutcome, WledStats};
use crate::services::diagnostics::timing::LoopStats;

mod health;
mod probe;
mod protocol;
mod push;
mod rediscover;
use health::LinkHealth;
use push::{Push, PushGate};
use rediscover::{locate, BrowseGate, Locator, MdnsLocator};

/// Standby liveness poll period; well under `server.health_stale_sec`.
const HEALTH_POLL_INTERVAL: Duration = Duration::from_secs(30);
/// Background detection: how often to look on the network while a configured controller is missing.
const DETECT_INTERVAL: Duration = Duration::from_secs(120);
/// Timeout of a control request (state push, effect list): a dead controller must not hold
/// anything up for long. The health poll and layout probe get a little more room.
const CONTROL_TIMEOUT: Duration = Duration::from_secs(1);
const HEALTH_TIMEOUT: Duration = Duration::from_secs(3);
use protocol::{
    add_overlay_cleanup, build_effect_payload, build_fault_payload, build_overlay_payload, fetch_name_list, is_pre_16, resolve_effect_id,
    resolve_palette_id, FAULT_RED, FAULT_YELLOW,
};

/// One push to make: controller address, payload, log label.
type Pending = (String, serde_json::Value, String);

/// A controller's connected socket, the strips its frame covers and its configured address
/// (the key of its diagnostics counters).
type ControllerSocket = (UdpSocket, Vec<ColumnLayout>, String);

pub struct WledManager {
    config: WledConfig,
    db: SharedDatabaseManager,
    event_bus: SharedEventBus,
    /// Short-timeout client for control calls.
    http_client: Client,
    /// Client for the periodic health poll and layout probe.
    health_client: Client,
    /// Per-controller latest-wins state pushes (see `push`).
    gate: PushGate,
    controllers: Arc<RwLock<Vec<WledController>>>,
    /// One connected socket per reachable controller, with the strips (columns) its LED
    /// range holds, in order. One frame per controller covers all of them.
    udp_sockets: Arc<RwLock<Vec<ControllerSocket>>>,
    realtime_task_handle: Arc<RwLock<Option<tokio::task::JoinHandle<()>>>>,
    current_state: Arc<RwLock<ArenaState>>,
    /// The fault behind an OFF state (red / yellow light); `None` = OFF is plain dark.
    fault: Arc<RwLock<Option<FaultKind>>>,
    effect_cache: RwLock<Vec<String>>,
    palette_cache: RwLock<Vec<String>>,
    /// Publishes disconnect/error/reconnect events from call outcomes.
    link: Arc<LinkHealth>,
    /// Outputs each controller reported in `/json/cfg` at its last probe.
    probed: std::sync::Mutex<std::collections::HashMap<String, Vec<WledOutput>>>,
    /// WLED `ver` each controller reported (`/json/info`), e.g. "16.0.1".
    versions: std::sync::Mutex<std::collections::HashMap<String, String>>,
    /// Controllers whose segments were last set up as an overlay (so segment 0 is narrowed).
    overlaid: std::sync::Mutex<std::collections::HashSet<String>>,
    /// UDP realtime port; WLED's own 21324 except in tests, which pick a free port.
    realtime_port: u16,
    /// Look of the brain-rendered scenes (`led:` in config.yaml).
    led: LedConfig,
    /// Effect preset per mode (SHOUT / FIGHT), see `led::presets`. Classic look until
    /// `with_led_config` enables the configured presets.
    presets: Arc<PresetSelector>,
    /// mDNS browse + MAC lookup used to find a controller again after an IP change.
    locator: Arc<dyn Locator>,
    /// Keeps the mDNS browse to once per `MIN_BROWSE_INTERVAL`.
    browse_gate: BrowseGate,
    /// Performance counters: realtime loop timing, per-controller sends and polls (diagnostics).
    loop_stats: Arc<LoopStats>,
    stats: Arc<WledStats>,
    /// Beat layer source (`led.beat_layer`): the music clock and the beat grids. `None` = off.
    beat: Option<BeatSource>,
    /// Seconds the COOLDOWN light takes to fade out (`arena.cooldown_duration_sec`, set by `with_cooldown_fade_sec`).
    cooldown_fade_sec: f32,
    /// The scoring numbers behind the shout multiplier (`arena.shout_strong_*`, set by `with_shout_scoring`): the SHOUT look's
    /// flying white head reads the multiplier from the `ShoutLevel` dB.
    shout_scoring: shadow_warrior_led::ShoutScoring,
    /// The punch effects gallery's roles (`led.punch_base`, `led.punch_strong`, `led.punch_barfull`).
    roles: PunchRoles,
    /// Wakes the applier (see `spawn_applier`): the desired HTTP state, fault or a controller's
    /// version changed. One stored permit, so a wake-up between two reads is never lost.
    apply_wake: Arc<Notify>,
}

/// The beat layer a realtime scene for `state` gets: only FIGHT, only with `led.beat_layer` on.
fn beat_for(led: &LedConfig, state: ArenaState, source: Option<&BeatSource>) -> Option<BeatSource> {
    source.filter(|_| led.beat_layer && state == ArenaState::Fight).cloned()
}

/// What the FIGHT beat layer reads: the playing file and position, and a grid per file.
#[derive(Clone)]
pub struct BeatSource {
    pub clock: Arc<MusicClock>,
    pub grids: Arc<BeatGrids>,
}

impl WledManager {
    pub fn new(config: WledConfig, db: SharedDatabaseManager, event_bus: SharedEventBus) -> Self {
        let (http_client, health_client) = http_clients(CONTROL_TIMEOUT, HEALTH_TIMEOUT);

        Self {
            config,
            db,
            event_bus: event_bus.clone(),
            gate: PushGate::new(http_client.clone()),
            http_client,
            health_client,
            controllers: Arc::new(RwLock::new(Vec::new())),
            udp_sockets: Arc::new(RwLock::new(Vec::new())),
            realtime_task_handle: Arc::new(RwLock::new(None)),
            current_state: Arc::new(RwLock::new(ArenaState::Standby)),
            fault: Arc::new(RwLock::new(None)),
            effect_cache: RwLock::new(Vec::new()),
            palette_cache: RwLock::new(Vec::new()),
            link: Arc::new(LinkHealth::new(event_bus.clone())),
            probed: Default::default(),
            versions: Default::default(),
            overlaid: Default::default(),
            realtime_port: REALTIME_PORT,
            led: LedConfig::default(),
            presets: Arc::new(PresetSelector::classic()),
            locator: Arc::new(MdnsLocator::new()),
            browse_gate: BrowseGate::new(rediscover::MIN_BROWSE_INTERVAL),
            loop_stats: Arc::default(),
            stats: Arc::default(),
            beat: None,
            cooldown_fade_sec: 30.0,
            shout_scoring: Default::default(),
            roles: PunchRoles::default(),
            apply_wake: Arc::new(Notify::new()),
        }
    }

    /// Realtime loop timing (read by the diagnostics report).
    pub fn loop_stats(&self) -> Arc<LoopStats> {
        self.loop_stats.clone()
    }

    /// Per-controller send / poll counters (read by the diagnostics report).
    pub fn stats(&self) -> Arc<WledStats> {
        self.stats.clone()
    }

    /// Set the look of the realtime scenes (shout meter colour / fight scale).
    pub fn with_led_config(mut self, led: LedConfig) -> Self {
        self.presets = Arc::new(PresetSelector::from_config(&led, Some(self.event_bus.clone())));
        self.roles = PunchRoles::from_config(&led);
        self.led = led;
        self
    }

    /// The COOLDOWN light (`effects.cooldown.effect: realtime`) fades out over this many seconds: the arena's cooldown length.
    pub fn with_cooldown_fade_sec(mut self, sec: f32) -> Self {
        self.cooldown_fade_sec = sec.max(0.0);
        self
    }

    /// The shout multiplier's scoring numbers (`arena.shout_strong_*`): the same ones that give the SHOUT bar its points.
    pub fn with_shout_scoring(mut self, scoring: shadow_warrior_led::ShoutScoring) -> Self {
        self.shout_scoring = scoring;
        self
    }

    /// Draw the beat layer in FIGHT (call only when `led.beat_layer` is on): the lower lights
    /// pump with the music's beat from `source`, `led.beat_latency` behind the player.
    pub fn with_beat_layer(mut self, source: BeatSource) -> Self {
        self.beat = Some(source);
        self
    }

    /// The effect preset selector (API, dashboard and tests force or advance presets through it).
    pub fn presets(&self) -> Arc<PresetSelector> {
        self.presets.clone()
    }

    /// Send realtime frames to `port` instead of 21324, so tests can listen on a free port
    /// of 127.0.0.1 (macOS has no 127.0.0.2..).
    #[cfg(test)]
    pub(crate) fn with_realtime_port(mut self, port: u16) -> Self {
        self.realtime_port = port;
        self
    }

    /// Test seam: scripted network instead of mDNS, with `browse_interval` between browses.
    #[cfg(test)]
    pub(crate) fn with_locator(mut self, locator: Arc<dyn Locator>, browse_interval: Duration) -> Self {
        self.locator = locator;
        self.browse_gate = BrowseGate::new(browse_interval);
        self
    }

    /// Test seam: shorter HTTP timeouts.
    #[cfg(test)]
    pub(crate) fn with_http_timeouts(mut self, control: Duration, health: Duration) -> Self {
        (self.http_client, self.health_client) = http_clients(control, health);
        self.gate = PushGate::new(self.http_client.clone());
        self
    }

    #[cfg(test)]
    pub(crate) async fn set_controllers_for_test(&self, ips: &[&str]) {
        *self.controllers.write().await = ips
            .iter()
            .map(|ip| WledController {
                ip: ip.to_string(),
                num_leds: 10,
                ..Default::default()
            })
            .collect();
    }

    /// Initialize UDP sockets for realtime control
    pub async fn start(&self) -> Result<()> {
        let mut loaded_controllers = self.config.controllers.clone();

        // Look on the network first: addresses from the last run are only hints (DHCP).
        let identified = loaded_controllers.iter().any(|c| c.name.is_some() || c.mac.is_some());
        let known_rows = self.db.get_devices().await.map(|d| d.iter().any(|r| r.device_type == "wled")).unwrap_or(false);
        let found = if identified || known_rows {
            self.browse_gate.allow();
            self.locator.browse().await
        } else {
            Vec::new()
        };
        info!("WLED startup browse: {} controller(s) announce themselves", found.len());
        self.refresh_device_table(&found).await;

        // Add controllers from database
        if let Ok(db_devices) = self.db.get_devices().await {
            for dev in db_devices {
                if dev.device_type == "wled" {
                    // Already configured (same address, or the same mDNS name at any address)?
                    // A configured controller found under another address is merged into its
                    // entry once its MAC is read (`claim_by_mac`).
                    let instance = rediscover::instance_of(&dev.name);
                    let known = loaded_controllers
                        .iter()
                        .any(|c| c.ip == dev.host || c.name.as_deref().is_some_and(|n| rediscover::same_name(n, instance)));
                    if !known {
                        loaded_controllers.push(WledController {
                            ip: dev.host.clone(),
                            num_leds: DEFAULT_STRIP_LEDS, // until the device reports its own count
                            auto_layout: true,
                            discovered: true,
                            ..Default::default()
                        });
                    }
                }
            }
        }

        info!(
            "Starting WLED manager with {} controllers",
            loaded_controllers.len()
        );

        for m in rediscover::assign_at_startup(self.locator.as_ref(), &mut loaded_controllers, &found).await {
            let label = m.name.as_deref().or(m.mac.as_deref()).unwrap_or("?");
            info!("WLED {label} found at {} (was {})", m.new, if m.old.is_empty() { "(unknown)" } else { &m.old });
            self.persist_ip(m.name.as_deref(), m.mac.as_deref(), &m.new).await;
        }
        *self.controllers.write().await = loaded_controllers.clone();

        // Offline-tolerant: an unreachable/unresolvable controller is skipped
        // (and retried by the health poll / discovery), never fatal at startup.
        self.rebuild_sockets().await
    }

    pub async fn get_status(&self) -> Vec<WledStatus> {
        let controllers = self.controllers.read().await;
        let socket_count = self.udp_sockets.read().await.len();
        let probed = self.probed.lock().unwrap();
        controllers
            .iter()
            .enumerate()
            .map(|(i, c)| WledStatus {
                ip: c.ip.clone(),
                connected: i < socket_count,
                current_effect: None,
                last_error: None,
                outputs: probed.get(&c.ip).cloned().unwrap_or_default(),
            })
            .collect()
    }

    /// Add a newly discovered controller, flash green for 2s, then apply current state effect.
    pub async fn add_controller(self: &Arc<Self>, ip: String) -> Result<()> {
        {
            let mut controllers = self.controllers.write().await;
            if controllers.iter().any(|c| c.ip == ip) {
                debug!("WLED controller {ip} is already configured, not adding it again");
                return Ok(());
            }
            // Never reuse a column: the list position is only the column of controllers
            // without explicit strips, so take the lowest column nobody drives.
            let Some(column) = next_free_column(&controllers, self.config.columns) else {
                warn!(
                    "WLED controller {ip} discovered but all {} columns are taken; not adding it",
                    self.config.columns.unwrap_or(0)
                );
                return Ok(());
            };
            info!("WLED controller {ip} added on column {column}");
            controllers.push(WledController {
                ip: ip.clone(),
                num_leds: DEFAULT_STRIP_LEDS,
                strips: vec![StripConfig { column, leds: DEFAULT_STRIP_LEDS, reverse: false, dead_leds: 0 }],
                auto_layout: true,
                discovered: true,
                ..Default::default()
            });
        }
        // Adopt it and give it a realtime socket now; everything that talks HTTP runs later.
        self.rebuild_sockets().await?;

        let this = Arc::clone(self);
        tokio::spawn(async move {
            this.probe_layout_if_due(&ip).await;
            // Flash solid green (through the gate: it never queues behind the other controllers).
            let green_payload = serde_json::json!({
                "on": true, "bri": 255, "transition": 0,
                "seg": [{ "id": 0, "fx": 0, "col": [[0, 255, 0]] }]
            });
            let sent = this.gate.submit(&ip, green_payload);
            if this.record_push(&ip, "Green flash", sent.await.unwrap_or_else(|_| Push::Failed("push task ended".into()))) {
                info!("Flashed green on new controller {}", ip);
            }
            // After 2s the applier puts the current state's effect back on every controller
            // (realtime states need nothing: the running scene already feeds the new socket).
            tokio::time::sleep(Duration::from_secs(2)).await;
            this.apply_wake.notify_one();
        });

        Ok(())
    }

    /// Log a push outcome and feed the link health. True if the controller took it.
    fn record_push(&self, ip: &str, label: &str, push: Push) -> bool {
        match push {
            Push::Ok => {
                self.link.ok(ip);
                info!("{label} on {ip}");
                true
            }
            Push::Failed(e) => {
                self.link.fail(ip, &e);
                warn!("{label} on {ip} failed: {e}");
                false
            }
            Push::Superseded => {
                debug!("{label} on {ip} superseded by a newer state");
                false
            }
        }
    }

    /// Whether `state` is drawn by the realtime loop (UDP) instead of an HTTP effect.
    fn is_realtime(&self, state: ArenaState) -> bool {
        let e = &self.config.effects;
        match state {
            ArenaState::Off => false,
            ArenaState::Standby => e.standby.effect == "realtime",
            ArenaState::Shout => e.shout.effect == "realtime",
            ArenaState::Fight => e.fight.effect == "realtime",
            ArenaState::Cooldown => e.cooldown.effect == "realtime",
        }
    }

    /// The standby effect under its own low master brightness.
    fn standby_effect(&self) -> WledEffect {
        let mut e = self.config.effects.standby.clone();
        let bri = self.config.effects.standby_brightness;
        e.brightness = Some(bri);
        if let Some(f) = e.fallback.as_mut() {
            f.brightness = Some(bri);
        }
        e
    }

    /// Start or stop the realtime scene for `state`. Never waits for a controller.
    async fn sync_realtime(&self, state: ArenaState) {
        if self.is_realtime(state) {
            if let Err(e) = self.start_realtime_mode(state).await {
                error!("WLED realtime start for {state} failed: {e}");
            }
        } else {
            self.stop_realtime_mode().await;
        }
    }

    /// The pushes that put `state` on the controllers (empty for realtime states), built from
    /// caches only: no request is made here.
    async fn desired_pushes(&self, state: ArenaState) -> Vec<Pending> {
        if self.is_realtime(state) {
            if state == ArenaState::Standby {
                // The breath streams as realtime, but after OFF the strip is switched off, and the master brightness
                // `standby_brightness` is what SHOUT / FIGHT then run at too (as when standby was a WLED effect).
                let bri = self.config.effects.standby_brightness;
                return self
                    .targets()
                    .await
                    .into_iter()
                    .map(|(ip, _)| (ip, json!({ "on": true, "bri": bri }), "Standby breath: power on".to_string()))
                    .collect();
            }
            return Vec::new();
        }
        let targets = self.targets().await;
        match state {
            ArenaState::Off => match *self.fault.read().await {
                Some(kind) => targets.into_iter().map(|(ip, strips)| self.fault_push(kind, ip, &strips)).collect(),
                None => targets.into_iter().map(|(ip, _)| (ip, json!({ "on": false }), "Set power off".to_string())).collect(),
            },
            _ => {
                let effect = match state {
                    ArenaState::Standby => self.standby_effect(),
                    ArenaState::Shout => self.config.effects.shout.clone(),
                    ArenaState::Fight => self.config.effects.fight.clone(),
                    _ => self.config.effects.cooldown.clone(),
                };
                let effects = self.effect_cache.read().await.clone();
                let palettes = self.palette_cache.read().await.clone();
                self.build_http_pushes(&effect, &targets, &effects, &palettes)
            }
        }
    }

    async fn targets(&self) -> Vec<(String, Vec<StripConfig>)> {
        self.controllers.read().await.iter().enumerate().map(|(i, c)| (c.ip.clone(), c.strip_specs(i))).collect()
    }

    fn fault_push(&self, kind: FaultKind, ip: String, strips: &[StripConfig]) -> Pending {
        let rgb = match kind {
            FaultKind::Error => FAULT_RED,
            FaultKind::Network => FAULT_YELLOW,
        };
        let mut start = 0;
        let ranges: Vec<(usize, usize)> = strips
            .iter()
            .map(|s| {
                start += s.leds;
                (start - s.leds, start)
            })
            .collect();
        // The segments replace whatever layout was set up before.
        self.overlaid.lock().unwrap().insert(ip.clone());
        let payload = build_fault_payload(&ranges, rgb);
        (ip, payload, format!("Fault light ({})", kind.as_str()))
    }

    /// Submit the latest desired state to every controller and return at once; the outcomes
    /// are recorded by spawned tasks. Submitting replaces any older pending push per controller.
    async fn apply_desired(self: &Arc<Self>) {
        let state = *self.current_state.read().await;
        for (ip, payload, label) in self.desired_pushes(state).await {
            let rx = self.gate.submit(&ip, payload);
            let this = Arc::clone(self);
            tokio::spawn(async move {
                let push = rx.await.unwrap_or_else(|_| Push::Failed("push task ended".into()));
                this.record_push(&ip, &label, push);
            });
        }
    }

    /// The applier: one task that turns the latest desired HTTP state into pushes whenever the
    /// event loop (or the health poll, on learning a version) wakes it. Game events never wait
    /// for it, and it never waits for a controller.
    fn spawn_applier(self: Arc<Self>) {
        tokio::spawn(async move {
            loop {
                self.apply_wake.notified().await;
                self.apply_desired().await;
            }
        });
    }

    /// Remove a controller by IP from the runtime list and rebuild UDP sockets.
    pub async fn remove_controller(&self, ip: &str) -> Result<()> {
        {
            let mut controllers = self.controllers.write().await;
            // Pin list-index columns first: removing an earlier controller must not
            // renumber the ones after it.
            pin_columns(&mut controllers);
            controllers.retain(|c| c.ip != ip);
        }
        self.stats.remove(ip);
        self.rebuild_sockets().await
    }

    async fn rebuild_sockets(&self) -> Result<()> {
        let controllers = self.controllers.read().await;
        let columns = columns_total(&controllers, self.config.columns);
        let mut sockets = Vec::new();
        for (index, controller) in controllers.iter().enumerate() {
            if controller.ip.is_empty() {
                continue; // not found yet (configured by name / MAC, or its address went to another device)
            }
            match std::net::UdpSocket::bind("0.0.0.0:0") {
                Ok(socket) => {
                    if let Err(e) = socket.set_nonblocking(true) {
                        warn!("UDP socket for {} not usable: {}", controller.ip, e);
                        continue;
                    }
                    let addr = realtime_addr(&controller.ip, self.realtime_port);
                    match socket.connect(&addr) {
                        Ok(()) => {
                            info!("UDP socket connected to {}", addr);
                            let dest = socket.peer_addr().ok().map(|a| a.ip());
                            self.stats.set_route(&controller.ip, dest, socket.local_addr().ok().map(|a| a.ip()));
                            sockets.push((socket, controller_strips(controller, index, columns), controller.ip.clone()));
                        }
                        Err(e) => warn!("UDP connect to {} failed (offline?): {}", addr, e),
                    }
                }
                Err(e) => {
                    error!("Failed to create UDP socket for {}: {}", controller.ip, e);
                }
            }
        }
        *self.udp_sockets.write().await = sockets;
        Ok(())
    }

    /// Set effect for a specific state, waiting for the controllers. The event loop does not use it (it
    /// starts realtime scenes itself and leaves HTTP states to the applier); tests do.
    #[cfg(test)]
    pub async fn set_state_effect(&self, state: ArenaState) -> Result<()> {
        let effect = match state {
            ArenaState::Off => {
                self.stop_realtime_mode().await;
                // A fault shows a red / yellow light in the middle of every strip, any
                // other reason (schedule, manual) switches the LEDs off.
                match *self.fault.read().await {
                    Some(kind) => {
                        self.set_fault_light(kind).await;
                    }
                    None => {
                        self.set_power(false).await?;
                    }
                }
                return Ok(());
            }
            ArenaState::Standby if !self.is_realtime(ArenaState::Standby) => {
                // Minor ambient light: the standby effect under its own low master brightness.
                let e = self.standby_effect();
                self.stop_realtime_mode().await;
                self.set_http_effect(&e).await?;
                return Ok(());
            }
            ArenaState::Standby => &self.config.effects.standby,
            ArenaState::Shout => &self.config.effects.shout,
            ArenaState::Fight => &self.config.effects.fight,
            ArenaState::Cooldown => &self.config.effects.cooldown,
        };

        // Check if we need realtime mode
        if effect.effect == "realtime" {
            self.start_realtime_mode(state).await?;
        } else {
            // Stop realtime if running
            self.stop_realtime_mode().await;
            // Set HTTP effect
            self.set_http_effect(effect).await?;
        }

        Ok(())
    }

    /// The OFF-because-of-a-fault light: solid red (`Error`) or yellow (`Network`) in the middle
    /// tenth of every strip, the rest dark. Best effort: unreachable controllers are only
    /// logged (if WLED itself is down nothing can be shown).
    #[cfg(test)]
    async fn set_fault_light(&self, kind: FaultKind) {
        let pushes = self.targets().await.into_iter().map(|(ip, strips)| self.fault_push(kind, ip, &strips)).collect();
        self.push_all(pushes).await;
    }


    /// Apply an arbitrary effect (stops realtime mode first). Used by the API.
    /// Returns the number of controllers that accepted the change.
    pub async fn apply_effect(&self, effect: &WledEffect) -> Result<usize> {
        if effect.effect.eq_ignore_ascii_case("realtime") {
            anyhow::bail!("realtime effect can only be set via arena state");
        }
        self.stop_realtime_mode().await;
        self.set_http_effect(effect).await
    }

    /// Effect names as reported by the first reachable controller
    /// (index == WLED effect id). Falls back to the cached list.
    pub async fn list_effects(&self) -> Result<Vec<String>> {
        self.fetch_names("effects", &self.effect_cache).await
    }

    /// Palette names as reported by the first reachable controller.
    pub async fn list_palettes(&self) -> Result<Vec<String>> {
        self.fetch_names("palettes", &self.palette_cache).await
    }

    /// Fill the effect and palette caches from the first reachable controller.
    /// Never fails: unreachable devices are logged and the caches stay empty,
    /// so the next list/apply call retries. Returns (effects_ok, palettes_ok).
    pub async fn warm_caches(&self) -> (bool, bool) {
        let effects = self.list_effects().await.map(|l| l.len());
        let palettes = self.list_palettes().await.map(|l| l.len());
        match &effects {
            Ok(n) => info!("WLED effect cache warmed ({} effects)", n),
            Err(e) => warn!("WLED effect cache warm-up skipped: {}", e),
        }
        match &palettes {
            Ok(n) => info!("WLED palette cache warmed ({} palettes)", n),
            Err(e) => warn!("WLED palette cache warm-up skipped: {}", e),
        }
        (effects.is_ok(), palettes.is_ok())
    }

    /// Warm the caches in the background without blocking startup.
    pub fn spawn_cache_warmup(self: Arc<Self>) {
        tokio::spawn(async move {
            self.warm_caches().await;
        });
    }

    /// Cached list if present, otherwise try the device (empty on failure).
    async fn cached_or_fetch(&self, path: &str, cache: &RwLock<Vec<String>>) -> Vec<String> {
        let cached = cache.read().await.clone();
        if !cached.is_empty() {
            return cached;
        }
        self.fetch_names(path, cache).await.unwrap_or_default()
    }

    async fn fetch_names(&self, path: &str, cache: &RwLock<Vec<String>>) -> Result<Vec<String>> {
        let ips: Vec<String> = self
            .controllers
            .read()
            .await
            .iter()
            .map(|c| c.ip.clone())
            .collect();
        // All controllers at once; the first to answer wins, so a dead one never holds up a
        // live one (the rest are dropped, a failure is recorded as it arrives).
        let mut pending: futures::stream::FuturesUnordered<_> = ips
            .iter()
            .map(|ip| async move { (ip, fetch_name_list(&self.http_client, ip, path).await) })
            .collect();
        while let Some((ip, answer)) = futures::StreamExt::next(&mut pending).await {
            match answer {
                Ok(list) => {
                    self.link.ok(ip);
                    *cache.write().await = list.clone();
                    return Ok(list);
                }
                Err(e) => {
                    self.link.fail(ip, &e);
                    warn!("Failed to fetch WLED {} from {}: {}", path, ip, e)
                }
            }
        }
        let cached = cache.read().await.clone();
        if cached.is_empty() {
            anyhow::bail!("no WLED controller reachable and no cached {}", path);
        }
        Ok(cached)
    }

    /// WLED version of `ip`, from the last health poll or (once) a `GET /json/info`.
    async fn controller_version(&self, ip: &str) -> Option<String> {
        if let Some(v) = self.versions.lock().unwrap().get(ip) {
            return Some(v.clone());
        }
        let info = self.http_client.get(format!("http://{ip}/json/info")).send().await.ok()?;
        let info = info.json::<serde_json::Value>().await.ok()?;
        let ver = info["ver"].as_str()?.to_string();
        self.versions.lock().unwrap().insert(ip.to_string(), ver.clone());
        Some(ver)
    }

    /// Set effect via HTTP/JSON API, waiting for the controllers. Returns number of controllers updated.
    ///
    /// An effect with `segments` becomes overlaid segments on every strip's LED range when the
    /// controller runs WLED 16+; older controllers get its `fallback` (or the plain effect).
    /// Any single-segment effect clears segments 1.. so a former overlay cannot multiply into it.
    async fn set_http_effect(&self, effect: &WledEffect) -> Result<usize> {
        let targets = self.targets().await;
        // Resolve names against the device's list when we have one (cached or fetched).
        let effects = self.cached_or_fetch("effects", &self.effect_cache).await;
        let palettes = if effect.palette.is_some()
            || effect.segments.iter().any(|s| s.palette.is_some())
            || effect.fallback.as_ref().is_some_and(|f| f.palette.is_some())
        {
            self.cached_or_fetch("palettes", &self.palette_cache).await
        } else {
            Vec::new()
        };
        // This path may wait: learn the versions of controllers we know nothing about yet.
        if !effect.segments.is_empty() {
            futures::future::join_all(targets.iter().map(|(ip, _)| self.controller_version(ip))).await;
        }
        let pushes = self.build_http_pushes(effect, &targets, &effects, &palettes);
        Ok(self.push_all(pushes).await)
    }

    /// The payload of `effect` for every controller, from caches only (names, versions): an
    /// unknown version means the fallback effect, never a request. `effects` / `palettes` are
    /// the device's name lists (empty = the protocol table).
    fn build_http_pushes(&self, effect: &WledEffect, targets: &[(String, Vec<StripConfig>)], effects: &[String], palettes: &[String]) -> Vec<Pending> {
        let pal_id = |p: &Option<String>| p.as_deref().map(|p| resolve_palette_id(p, palettes));
        let overlay_wanted = !effect.segments.is_empty();
        targets
            .iter()
            .map(|(ip, strips)| {
                let pre16 = overlay_wanted && !self.versions.lock().unwrap().get(ip).is_some_and(|v| !is_pre_16(v));
                let (payload, label) = if overlay_wanted && !pre16 {
                    let ids: Vec<(u8, Option<u8>)> = effect
                        .segments
                        .iter()
                        .map(|s| (resolve_effect_id(&s.effect, effects), pal_id(&s.palette)))
                        .collect();
                    let mut start = 0;
                    let ranges: Vec<(usize, usize)> = strips
                        .iter()
                        .map(|s| {
                            start += s.leds;
                            (start - s.leds, start)
                        })
                        .collect();
                    self.overlaid.lock().unwrap().insert(ip.clone());
                    (build_overlay_payload(effect, &ids, &ranges), format!("Set effect (overlay of {} layers)", effect.segments.len()))
                } else {
                    let plain = if overlay_wanted { effect.fallback.as_deref().unwrap_or(effect) } else { effect };
                    let mut payload = build_effect_payload(plain, resolve_effect_id(&plain.effect, effects), pal_id(&plain.palette));
                    let narrowed = strips.len() > 1 || self.overlaid.lock().unwrap().remove(ip);
                    let total = narrowed.then(|| strips.iter().map(|s| s.leds).sum());
                    add_overlay_cleanup(&mut payload, total);
                    (payload, format!("Set effect {}", plain.effect))
                };
                (ip.clone(), payload, label)
            })
            .collect()
    }

    /// Set power state, waiting for the controllers (API / state paths that want the outcome).
    #[cfg(test)]
    async fn set_power(&self, on: bool) -> Result<()> {
        let word = if on { "on" } else { "off" };
        let pushes = self.targets().await.into_iter().map(|(ip, _)| (ip, json!({ "on": on }), format!("Set power {word}"))).collect();
        self.push_all(pushes).await;
        Ok(())
    }

    /// Push every item through the per-controller gate and wait for all outcomes; returns how
    /// many controllers took theirs.
    async fn push_all(&self, pushes: Vec<Pending>) -> usize {
        let results = futures::future::join_all(pushes.into_iter().map(|(ip, payload, label)| async move {
            let push = self.gate.push(&ip, payload).await;
            self.record_push(&ip, &label, push)
        }))
        .await;
        results.into_iter().filter(|ok| *ok).count()
    }

    /// Start realtime UDP mode
    async fn start_realtime_mode(&self, state: ArenaState) -> Result<()> {
        // Stop any existing realtime task
        self.stop_realtime_mode().await;

        info!("Starting realtime mode for state: {}", state);

        let sockets = self.udp_sockets.clone();
        let link = self.link.clone();
        let fps = self.config.udp_fps.max(1);
        let led = self.led.clone();
        let presets = self.presets.clone();
        let beat = beat_for(&self.led, state, self.beat.as_ref());
        let period = Duration::from_millis(1000 / fps as u64);
        let cooldown_fade_sec = self.cooldown_fade_sec;
        let shout_scoring = self.shout_scoring;
        let roles = self.roles.clone();
        let loop_stats = self.loop_stats.clone();
        let stats = self.stats.clone();
        loop_stats.start(&state.to_string(), period);
        // Warming and fight read events; subscribe before spawning so none are missed.
        let mut events = matches!(state, ArenaState::Shout | ArenaState::Fight)
            .then(|| self.event_bus.subscribe_named("wled.health"));

        let handle = crate::core::rt::spawn_realtime(async move {
            let mut ticker = interval(period);
            ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            let mut scene = Scene::with_presets(state, &led, presets);
            scene.set_roles(roles);
            scene.set_cooldown_fade_sec(cooldown_fade_sec);
            scene.set_shout_scoring(shout_scoring);
            scene.fight_start_burst();
            if let Some(source) = beat {
                scene.set_beat(source, &led);
            }
            let mut last_frame = Instant::now();
            // UDP send errors are reported at most once per second per controller.
            let mut last_report: std::collections::HashMap<std::net::IpAddr, std::time::Instant> =
                std::collections::HashMap::new();
            let mut first = true;
            // led.out_release_ms: one output envelope per controller (instant attack, exponential release), on the bytes
            // that go to WLED, as the simulator's live.js does on the frame it sends the bridge. FIGHT only: SHOUT's
            // white/yellow/red flicker and the WARMING fill go out as drawn
            let release_ms = if state == ArenaState::Fight { led.out_release_ms.clamp(0.0, 300.0) } else { 0.0 };
            let mut smoothers: Vec<shadow_warrior_led::smooth::OutputSmoother> = Vec::new();

            loop {
                ticker.tick().await;
                let now = Instant::now();
                // Real elapsed time, capped so a stall does not make animations jump.
                let elapsed = now.duration_since(last_frame);
                let dt = elapsed.as_secs_f32().min(0.25);
                last_frame = now;
                let (mut render_time, mut send_time) = (Duration::ZERO, Duration::ZERO);
                if let Some(rx) = events.as_mut() {
                    scene.drain_events(rx);
                }
                let inputs = scene.begin_frame(dt);

                // Send to all controllers, each frame covering that controller's strips
                let sockets_guard = sockets.read().await;
                scene.begin_beat(dt, || {
                    sockets_guard.iter().flat_map(|(_, s, _)| s.iter()).map(|s| s.columns_total).max().unwrap_or(0)
                });
                let mut outcomes: Vec<(&str, SendOutcome)> = Vec::with_capacity(sockets_guard.len());
                for (idx, (socket, strips, ip)) in sockets_guard.iter().enumerate() {
                    // Frames go out every tick even when nothing changed: WLED leaves
                    // realtime mode REALTIME_TIMEOUT_SEC after the last packet.
                    let t_render = Instant::now();
                    let mut rgb = scene.render(idx, strips, &inputs, dt);
                    if smoothers.len() <= idx {
                        smoothers.resize_with(idx + 1, || shadow_warrior_led::smooth::OutputSmoother::new(release_ms, 0));
                    }
                    smoothers[idx].apply(&mut rgb, dt);
                    let t_send = Instant::now();
                    render_time += t_send - t_render;
                    let mut outcome = SendOutcome::Sent;
                    for frame in encode_realtime_frames(&rgb, REALTIME_TIMEOUT_SEC) {
                        let Err(e) = socket.send(&frame) else {
                            continue;
                        };
                        if e.kind() == std::io::ErrorKind::WouldBlock {
                            outcome = SendOutcome::WouldBlock;
                            continue;
                        }
                        outcome = SendOutcome::Error(e.to_string());
                        debug!("UDP send error: {}", e);
                        if let Ok(peer) = socket.peer_addr() {
                            let due = last_report
                                .get(&peer.ip())
                                .is_none_or(|t| t.elapsed() >= Duration::from_secs(1));
                            if due {
                                last_report.insert(peer.ip(), std::time::Instant::now());
                                link.fail(&peer.ip().to_string(), format!("udp: {e}"));
                            }
                        }
                        break;
                    }
                    send_time += t_send.elapsed();
                    outcomes.push((ip.as_str(), outcome));
                }
                stats.record_frame(&outcomes);
                drop(outcomes);
                drop(sockets_guard);
                loop_stats.record((!std::mem::take(&mut first)).then_some(elapsed), render_time, send_time);
            }
        });

        *self.realtime_task_handle.write().await = Some(handle);

        Ok(())
    }

    /// Stop realtime mode
    async fn stop_realtime_mode(&self) {
        if let Some(handle) = self.realtime_task_handle.write().await.take() {
            handle.abort();
            self.loop_stats.stop();
            info!("Stopped realtime mode");
        }
    }

    /// Probe every controller once with `GET /json/info`, feeding the link
    /// health tracker. WLED has no push channel, so without this an idle
    /// controller (no effect changes) would only ever look stale.
    pub async fn poll_health_once(&self) {
        let ips: Vec<String> = self
            .controllers
            .read()
            .await
            .iter()
            .map(|c| c.ip.clone())
            .filter(|ip| !ip.is_empty()) // not found yet: mDNS looks for it (rediscover_if_needed)
            .collect();
        futures::future::join_all(ips.iter().map(|ip| self.poll_one(ip))).await;
        self.rediscover_if_needed().await;
    }

    async fn poll_one(&self, ip: &str) {
        let url = format!("http://{ip}/json/info");
        let sent = Instant::now();
        match self
            .health_client
            .get(&url)
            .send()
            .await
            .and_then(|r| r.error_for_status())
        {
            Ok(resp) => {
                self.link.ok(ip);
                let rtt = sent.elapsed();
                let info = resp.json::<serde_json::Value>().await.ok();
                self.stats.record_poll(ip, rtt, info.as_ref());
                // Which controller this is comes first: the layout probe must not write one
                // device's layout into another's entry.
                if let Some(mac) = info.as_ref().and_then(|v| v["mac"].as_str()) {
                    if !self.claim_by_mac(ip, mac).await {
                        return; // the entries moved; the next poll sees the right one here
                    }
                }
                // Layout (once per connect), then the count as a fallback/check.
                self.probe_layout_if_due(ip).await;
                if let Some(ver) = info.as_ref().and_then(|v| v["ver"].as_str()) {
                    let old = self.versions.lock().unwrap().insert(ip.to_string(), ver.to_string());
                    if old.is_none() {
                        // Payloads are built from known versions only: re-apply with it.
                        self.apply_wake.notify_one();
                    }
                    if old.as_deref() != Some(ver) {
                        info!("WLED {ip} runs {ver}{}", if is_pre_16(ver) { " (no segment blending: idle uses its fallback)" } else { "" });
                    }
                }
                // The device knows its real strip length; config/discovery only guess.
                if let Some(n) = info
                    .and_then(|v| v["leds"]["count"].as_u64())
                    .filter(|n| *n > 0)
                {
                    self.update_led_count(ip, n as usize).await;
                }
            }
            Err(e) => {
                self.stats.record_poll_failure(ip);
                let why = health::describe_error(&anyhow::Error::from(e), sent.elapsed());
                warn!("WLED {ip} health poll failed: {why}");
                self.link.fail(ip, &why)
            }
        }
    }

    /// The device at `ip` says its MAC is `mac`: make sure the controller entry with that MAC is
    /// the one at `ip`. MAC is the identity, the address only where it was last seen:
    /// - no entry has this MAC: the entry at `ip` learns it (first contact), unless it is
    ///   configured with another MAC, then it is not here (DHCP gave its address to another
    ///   controller) and is looked for again by mDNS;
    /// - another entry has it (a configured controller found again under a new address): that
    ///   entry moves to `ip`, with its settings (column, dead_leds, ...); the entry that was at `ip`
    ///   is dropped when discovery added it, else it is looked for again.
    ///
    /// Returns false when the entry at `ip` was re-pointed (its poll result is not its own).
    async fn claim_by_mac(&self, ip: &str, mac: &str) -> bool {
        let want = rediscover::norm_mac(mac);
        if want.is_empty() {
            return true;
        }
        let has = |c: &WledController| c.mac.as_deref().map(rediscover::norm_mac).as_deref() == Some(want.as_str());
        let moved = {
            let mut controllers = self.controllers.write().await;
            // configured entries win over discovered ones carrying the same MAC
            let owner = controllers
                .iter()
                .position(|c| has(c) && !c.discovered)
                .or_else(|| controllers.iter().position(|c| has(c)));
            let Some(here) = controllers.iter().position(|c| c.ip == ip) else {
                // nobody is at `ip` (e.g. an address swap: the entry that was here already moved)
                return match owner {
                    Some(o) => {
                        pin_columns(&mut controllers);
                        let old = std::mem::replace(&mut controllers[o].ip, ip.to_string());
                        let name = controllers[o].name.clone();
                        drop(controllers);
                        self.after_claim(&old, ip, name, mac).await;
                        false
                    }
                    None => true,
                };
            };
            match owner {
                Some(o) if o == here => return true,
                None if controllers[here].mac.is_none() => {
                    debug!("WLED {ip}: learned MAC {mac}");
                    controllers[here].mac = Some(mac.to_string());
                    return true;
                }
                None => {
                    let c = &mut controllers[here];
                    warn!(
                        "WLED {ip} answers with MAC {mac}, not {}'s {}; looking for {} again",
                        c.name.as_deref().unwrap_or(ip),
                        c.mac.as_deref().unwrap_or_default(),
                        c.name.as_deref().unwrap_or("it")
                    );
                    pin_columns(&mut controllers);
                    controllers[here].ip.clear();
                    None
                }
                Some(o) => {
                    // removing or re-pointing entries must not renumber implicit columns
                    pin_columns(&mut controllers);
                    let old = std::mem::replace(&mut controllers[o].ip, ip.to_string());
                    let name = controllers[o].name.clone();
                    let label = name.as_deref().unwrap_or(mac);
                    if controllers[here].discovered {
                        info!("WLED {ip} (MAC {mac}) is configured controller {label}: merged, using its settings");
                        controllers.remove(here);
                    } else {
                        warn!("WLED {ip} answers with MAC {mac}, configured as {label}; the entry that was at {ip} is looked for again");
                        controllers[here].ip.clear();
                    }
                    Some((old, name))
                }
            }
        };
        if let Some((old, name)) = moved {
            self.after_claim(&old, ip, name, mac).await;
        } else {
            // the entry at `ip` was cleared: its tracking there is not its own any more
            self.forget_address(ip);
            if let Err(e) = self.rebuild_sockets().await {
                warn!("WLED socket rebuild after a MAC mismatch failed: {e}");
            }
        }
        false
    }

    /// A controller entry now lives at `ip` (was `old`, maybe ""): drop the old address's
    /// tracking, probe the layout again for this entry, rebuild sockets, re-apply the state.
    /// The entry is `name` / `mac`; its new address is stored.
    async fn after_claim(&self, old: &str, ip: &str, name: Option<String>, mac: &str) {
        if !old.is_empty() && old != ip {
            self.forget_address(old);
        }
        self.link.probe_failed(ip); // the probe that ran here was for another entry
        if let Err(e) = self.rebuild_sockets().await {
            warn!("WLED socket rebuild after a MAC match failed: {e}");
        }
        self.apply_wake.notify_one();
        if old != ip {
            self.persist_ip(name.as_deref(), Some(mac), ip).await;
            let label = name.unwrap_or_else(|| mac.to_string());
            info!("WLED {label} moved {} -> {ip}", if old.is_empty() { "(unknown)" } else { old });
            self.event_bus.publish(Event::WledMoved { old: old.to_string(), new: ip.to_string(), name: label });
        }
    }

    /// Forget everything tracked under address `ip`.
    fn forget_address(&self, ip: &str) {
        self.link.forget(ip);
        self.stats.remove(ip);
        self.probed.lock().unwrap().remove(ip);
        self.versions.lock().unwrap().remove(ip);
        self.overlaid.lock().unwrap().remove(ip);
    }

    /// A configured controller that is not driven now: no address, or its address stopped answering.
    fn is_missing(&self, c: &WledController) -> bool {
        !c.discovered && (c.ip.is_empty() || self.link.fails(&c.ip) > 0)
    }

    /// One round of background detection: while a configured controller is missing, browse mDNS
    /// and follow the missing ones to where they are now. Nothing is browsed while all are present.
    pub(crate) async fn detect_once(&self) {
        let (configured, missing) = {
            let controllers = self.controllers.read().await;
            let configured = controllers.iter().filter(|c| !c.discovered).count();
            (configured, controllers.iter().filter(|c| self.is_missing(c)).count())
        };
        if missing == 0 {
            return;
        }
        info!("WLED detection: {}/{configured} configured controllers present, looking on the network", configured - missing);
        self.browse_gate.allow();
        let found = self.locator.browse().await;
        self.refresh_device_table(&found).await;
        for new_ip in self.relocate_all(&found, &|c| self.is_missing(c)).await {
            self.poll_one(&new_ip).await;
        }
    }

    /// Run [`Self::detect_once`] every `DETECT_INTERVAL`.
    pub fn spawn_detection(self: Arc<Self>) {
        tokio::spawn(async move {
            loop {
                tokio::time::sleep(DETECT_INTERVAL).await;
                self.detect_once().await;
            }
        });
    }

    /// One device row per controller announcing itself, at its current address.
    async fn refresh_device_table(&self, found: &[crate::services::discovery_manager::WledFound]) {
        for f in found {
            if let Err(e) = self.db.upsert_device_by_name(&f.fullname, "wled", &f.ip, f.port as i32).await {
                warn!("WLED device table update for {} failed: {e}", f.fullname);
            }
        }
    }

    /// Remember where a configured controller (matched by MAC, else name) lives now, so the next
    /// start begins there. Entries configured without an address stay so (found by mDNS each time).
    async fn persist_ip(&self, name: Option<&str>, mac: Option<&str>, new: &str) {
        let store = self.db.config();
        match store.get_section("wled").await {
            Ok(Some(_)) => {}
            Ok(None) => return,
            Err(e) => return warn!("WLED: reading the stored config failed: {e}"),
        }
        let want_mac = mac.map(rediscover::norm_mac).filter(|m| !m.is_empty());
        let res = store
            .update_section("wled", "wled-detection", |v| {
                let Some(list) = v.get_mut("controllers").and_then(|c| c.as_array_mut()) else { return Ok(()) };
                let pos = list.iter().position(|c| {
                    want_mac.as_deref().is_some_and(|w| c["mac"].as_str().is_some_and(|m| rediscover::norm_mac(m) == w))
                })
                .or_else(|| list.iter().position(|c| name.is_some_and(|n| c["name"].as_str().is_some_and(|s| rediscover::same_name(s, n)))));
                if let Some(c) = pos.map(|i| &mut list[i]) {
                    if c["ip"].as_str().is_some_and(|ip| !ip.is_empty() && ip != new) {
                        c["ip"] = serde_json::Value::String(new.to_string());
                    }
                }
                Ok(())
            })
            .await;
        if let Err(e) = res {
            warn!("WLED: storing the new address {new} failed: {e}");
        }
    }

    /// After `REDISCOVER_AFTER_FAILS` consecutive failures, look for the controller on mDNS
    /// (at most one browse per `MIN_BROWSE_INTERVAL`) and follow it to its new address.
    async fn rediscover_if_needed(&self) {
        let lost = {
            let controllers = self.controllers.read().await;
            controllers
                .iter()
                .any(|c| self.is_lost(c) && (c.name.is_some() || c.mac.is_some()))
        };
        if !lost || !self.browse_gate.allow() {
            return;
        }
        let found = self.locator.browse().await;
        for new_ip in self.relocate_all(&found, &|c| self.is_lost(c)).await {
            self.poll_one(&new_ip).await;
        }
    }

    fn is_lost(&self, c: &WledController) -> bool {
        c.ip.is_empty() || self.link.fails(&c.ip) >= rediscover::REDISCOVER_AFTER_FAILS
    }

    /// Match every controller `eligible` picks against `found`; returns the new addresses of the moved ones.
    async fn relocate_all(&self, found: &[crate::services::discovery_manager::WledFound], eligible: &(dyn Fn(&WledController) -> bool + Sync)) -> Vec<String> {
        let snapshot: Vec<WledController> = self.controllers.read().await.clone();
        let mut moved = Vec::new();
        for c in &snapshot {
            if !eligible(c) || (c.name.is_none() && c.mac.is_none()) {
                continue;
            }
            // a discovered entry may be this very controller under its new address: not taken
            let taken: Vec<String> = snapshot.iter().filter(|o| o.ip != c.ip && !o.discovered).map(|o| o.ip.clone()).collect();
            let Some(new_ip) = locate(self.locator.as_ref(), c, found, &taken).await else { continue };
            if new_ip == c.ip {
                continue;
            }
            self.apply_move(c, &new_ip).await;
            moved.push(new_ip);
        }
        moved
    }

    /// Re-point controller `old` to `new` everywhere: runtime list (HTTP base URL), per-address
    /// bookkeeping, realtime UDP sockets, status registry (via `WledMoved`). the stored config is untouched.
    /// A discovered entry already at `new` is the same device: it is dropped.
    async fn apply_move(&self, moving: &WledController, new: &str) {
        let old = moving.ip.as_str();
        let label = moving.name.as_deref().or(moving.mac.as_deref());
        let merged = {
            let mut controllers = self.controllers.write().await;
            // identify by name and MAC too: several unaddressed entries all have ip ""
            let Some(i) = controllers.iter().position(|c| c.ip == old && c.name == moving.name && c.mac == moving.mac) else { return };
            pin_columns(&mut controllers);
            controllers[i].ip = new.to_string();
            let before = controllers.len();
            let mut k = 0;
            controllers.retain(|c| {
                let same_device = c.mac.as_deref().is_none_or(|m| moving.mac.as_deref().is_none_or(|w| rediscover::norm_mac(m) == rediscover::norm_mac(w)));
                let keep = k == i || !(c.discovered && c.ip == new && same_device);
                k += 1;
                keep
            });
            before != controllers.len()
        };
        if merged {
            // the discovered entry's tracking of `new` is the live one; the old address's is stale
            self.forget_address(old);
            self.link.probe_failed(new); // probe the layout again for this entry
        } else {
            self.link.rename(old, new);
            self.stats.rename(old, new);
        }
        {
            let mut m = self.probed.lock().unwrap();
            if let Some(v) = m.remove(old) {
                m.insert(new.to_string(), v);
            }
        }
        {
            let mut m = self.versions.lock().unwrap();
            if let Some(v) = m.remove(old) {
                m.insert(new.to_string(), v);
            }
        }
        {
            let mut m = self.overlaid.lock().unwrap();
            if m.remove(old) {
                m.insert(new.to_string());
            }
        }
        if let Err(e) = self.rebuild_sockets().await {
            warn!("WLED socket rebuild after move failed: {e}");
        }
        if !moving.discovered {
            self.persist_ip(moving.name.as_deref(), moving.mac.as_deref(), new).await;
        }
        let name = label.unwrap_or(old);
        if old.is_empty() {
            info!("WLED {name} found at {new}");
        } else {
            info!("WLED {name} moved {old} -> {new}");
        }
        self.event_bus.publish(Event::WledMoved { old: old.to_string(), new: new.to_string(), name: name.to_string() });
    }

    /// Probe `GET /json/cfg` if this controller connected (or reconnected) since the last
    /// probe. One request per connect, never polled. A transport failure allows a retry on
    /// the next health poll; an unusable answer falls back to the `/json/info` LED count.
    async fn probe_layout_if_due(&self, ip: &str) {
        if !self.link.take_probe_due(ip) {
            return;
        }
        let url = format!("http://{ip}/json/cfg");
        let cfg = match self.health_client.get(&url).send().await.and_then(|r| r.error_for_status()) {
            Ok(r) => r.json::<serde_json::Value>().await,
            Err(e) => Err(e),
        };
        let cfg = match cfg {
            Ok(v) => v,
            Err(e) if e.is_connect() || e.is_timeout() => {
                debug!("WLED {ip} layout probe unreachable: {e}");
                self.link.probe_failed(ip);
                return;
            }
            Err(e) => {
                warn!("WLED {ip} /json/cfg unusable ({e}); using the /json/info LED count");
                return;
            }
        };
        match probe::parse_cfg(&cfg) {
            Ok(outputs) => self.apply_probe(ip, outputs).await,
            Err(why) => warn!("WLED {ip} /json/cfg layout unusable ({why}); using the /json/info LED count"),
        }
    }

    /// Fit the probed outputs to the controller's strips. `auto_layout` controllers take
    /// one strip per output. For others the configuration wins: a mismatch is only logged,
    /// except a single strip on a single output, whose length is adopted like the
    /// `/json/info` count. Probed `rev` is reported (status, log) but never applied.
    async fn apply_probe(&self, ip: &str, outputs: Vec<WledOutput>) {
        let desc: Vec<String> = outputs
            .iter()
            .map(|o| format!("{} LEDs{}", o.len, if o.rev { " (WLED rev)" } else { "" }))
            .collect();
        info!("WLED {ip} reports {} output(s): {}", outputs.len(), desc.join(", "));
        let changed = {
            let mut controllers = self.controllers.write().await;
            let Some(i) = controllers.iter().position(|c| c.ip == ip) else { return };
            let specs = controllers[i].strip_specs(i);
            let matches = specs.len() == outputs.len() && specs.iter().zip(&outputs).all(|(s, o)| s.leds == o.len);
            if matches {
                false
            } else if controllers[i].auto_layout {
                let (strips, dropped) = probe::auto_strips(&controllers, ip, &outputs, self.config.columns);
                if dropped > 0 {
                    warn!("WLED {ip}: {dropped} output(s) found no free column and are not drawn");
                }
                let c = &mut controllers[i];
                c.num_leds = strips.iter().map(|s| s.leds).sum();
                c.strips = strips;
                true
            } else if specs.len() == 1 && outputs.len() == 1 {
                let c = &mut controllers[i];
                info!("WLED {ip} output is {} LEDs (configured {})", outputs[0].len, specs[0].leds);
                c.num_leds = outputs[0].len;
                c.strips = vec![StripConfig { leds: outputs[0].len, ..specs[0].clone() }];
                true
            } else {
                warn!(
                    "WLED {ip}: probed {} output(s) ({}) but {} strip(s) are configured ({}); keeping the configuration. \
                     Fix config.yaml (strips) or set auto_layout: true",
                    outputs.len(),
                    desc.join(", "),
                    specs.len(),
                    specs.iter().map(|s| format!("column {}: {} LEDs", s.column, s.leds)).collect::<Vec<_>>().join(", ")
                );
                false
            }
        };
        self.probed.lock().unwrap().insert(ip.to_string(), outputs);
        if changed {
            if let Err(e) = self.rebuild_sockets().await {
                warn!("WLED socket rebuild after layout probe failed: {e}");
            }
        }
    }

    /// Adopt the LED count the device reports and resize the realtime frames.
    async fn update_led_count(&self, ip: &str, count: usize) {
        let changed = {
            let mut controllers = self.controllers.write().await;
            match controllers.iter_mut().find(|c| c.ip == ip) {
                Some(c) if c.num_leds != count && c.strips.len() > 1 => {
                    // Several strips: cannot tell which one is off, keep the configured layout.
                    warn!(
                        "WLED {ip} reports {count} LEDs but {} strips are configured ({}); keeping the configuration",
                        c.strips.len(),
                        c.num_leds
                    );
                    false
                }
                Some(c) if c.num_leds != count => {
                    info!("WLED {ip} reports {count} LEDs (was {})", c.num_leds);
                    c.num_leds = count;
                    if let Some(s) = c.strips.first_mut() {
                        s.leds = count;
                    }
                    true
                }
                _ => false,
            }
        };
        if changed {
            if let Err(e) = self.rebuild_sockets().await {
                warn!("WLED socket rebuild after LED count change failed: {e}");
            }
        }
    }

    /// Run [`Self::poll_health_once`] forever every `HEALTH_POLL_INTERVAL`.
    pub fn spawn_health_poll(self: Arc<Self>) {
        tokio::spawn(async move {
            loop {
                // First poll right away: learns the real LED counts at startup.
                self.poll_health_once().await;
                tokio::time::sleep(HEALTH_POLL_INTERVAL).await;
            }
        });
    }

    /// Rebuild UDP sockets if some controller has none (it was unreachable or
    /// unresolvable at startup and is reachable now).
    async fn ensure_sockets(&self) {
        let missing = self.udp_sockets.read().await.len() < self.controllers.read().await.len();
        if missing {
            if let Err(e) = self.rebuild_sockets().await {
                warn!("WLED socket rebuild failed: {}", e);
            }
        }
    }

    /// Subscribe to StateChanged, FaultChanged and WledConnected events.
    ///
    /// The loop never waits for a controller: a state change starts or stops the realtime
    /// scene right here and wakes the applier, which sends the HTTP state (see `spawn_applier`).
    pub fn start_event_loop(self: Arc<Self>) {
        let mut event_rx = self.event_bus.subscribe_named("wled");
        self.clone().spawn_applier();
        tokio::spawn(async move {
            loop {
                match event_rx.recv().await {
                    Some(Event::StateChanged { to, .. }) => {
                        *self.current_state.write().await = to;
                        self.sync_realtime(to).await;
                        self.apply_wake.notify_one();
                    }
                    Some(Event::FaultChanged { kind, .. }) => {
                        *self.fault.write().await = kind;
                        // Already OFF: swap between dark and the red / yellow light.
                        if *self.current_state.read().await == ArenaState::Off {
                            self.apply_wake.notify_one();
                        }
                    }
                    Some(Event::WledConnected { ip }) => {
                        if let Err(e) = self.add_controller(ip).await {
                            error!("WLED add_controller error: {}", e);
                        }
                        self.ensure_sockets().await;
                    }
                    None => break,
                    _ => {}
                }
            }
        });
    }
}

/// WLED's UDP realtime port.
const REALTIME_PORT: u16 = 21324;

/// UDP realtime target for a controller address. `ip` may carry an HTTP port
/// (`"192.168.1.5:8090"`, e.g. the browser simulator's bridge standing in for WLED);
/// the HTTP calls use it as given and realtime goes to that host's port 21324.
fn http_clients(control: Duration, health: Duration) -> (Client, Client) {
    let build = |t| Client::builder().timeout(t).build().expect("Failed to create HTTP client");
    (build(control), build(health))
}

fn realtime_addr(ip: &str, port: u16) -> String {
    let host = match ip.rsplit_once(':') {
        Some((host, port)) if !host.contains(':') && port.parse::<u16>().is_ok() => host,
        _ => ip,
    };
    format!("{host}:{port}")
}

/// What the realtime loop draws for one arena state. SHOUT and FIGHT are the renderer's
/// [`ArenaScene`] (the same code the browser simulator runs as wasm); this adds the brain's
/// preset selector and event bus. The seam for new scenes: add a variant, feed it in
/// `drain_events`/`begin_frame`, draw it in `render`.
enum Scene {
    /// SHOUT or FIGHT: one compositor per strip, keyed by (controller, strip) index.
    Live { scene: ArenaScene, presets: Option<Arc<PresetSelector>>, beat: Option<Box<BeatState>>, extras: Box<FightPunchExtras> },
    /// COOLDOWN: the strip fades out in the colour of the fight's preset (`led::cooldown`).
    Cooldown { colour: [f32; 3], fade_sec: f32, elapsed: f32, light: f32, frame: Vec<u8> },
    /// STANDBY: the slow breath (`led::standby`), `elapsed` seconds since it began (wrapped to whole breaths).
    Standby { style: shadow_warrior_led::standby::BreathStyle, elapsed: f32, frame: Vec<u8> },
    Dark,
}

/// Seed of the WARMING fill hue: starts at a clock-derived value, then steps by 1 per session: the next entry of `FILL_HUES`,
/// whose list neighbours differ by 72 deg or more (the simulator's brainleds.js steps the same way).
fn next_fill_seed() -> u32 {
    if cfg!(test) {
        return 0; // the golden frames must not depend on the clock
    }
    use std::sync::atomic::{AtomicU32, Ordering};
    static SEED: AtomicU32 = AtomicU32::new(u32::MAX);
    let start = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.subsec_nanos() / 1000);
    let mut cur = SEED.load(Ordering::Relaxed);
    loop {
        let next = if cur == u32::MAX { start } else { cur.wrapping_add(1) };
        match SEED.compare_exchange(cur, next, Ordering::Relaxed, Ordering::Relaxed) {
            Ok(_) => return next,
            Err(c) => cur = c,
        }
    }
}

/// What the FIGHT scene adds to the renderer's punches: the gallery roles and the beat duck.
#[derive(Default)]
struct FightPunchExtras {
    roles: PunchRoles,
    /// Scene time, seconds (advanced by `begin_frame`).
    clock: f32,
    /// Scene time until which the last punch's flash, rise and fall play (the beat ducks until then).
    punch_until: f32,
    /// `led.punch_flash_ms`.
    flash_ms: f32,
}

impl FightPunchExtras {
    /// The sim's `punchDuck`: 0.1 while a punch plays, back to 1 over 0.25 s after it.
    fn duck(&self) -> f32 {
        let left = self.punch_until - self.clock;
        if left > 0.0 {
            DUCK_LEVEL
        } else {
            (DUCK_LEVEL + (1.0 - DUCK_LEVEL) * -left / DUCK_RECOVER_SEC).min(1.0)
        }
    }

    /// A punch with pulse intensity 0..100 landed: the beat ducks for its flash, rise and fall (the sim's punch()).
    fn on_punch(&mut self, intensity: f32) {
        let k = intensity.clamp(0.0, 100.0) / 100.0;
        self.punch_until = self.clock + base_punch_sec(k, punch_flash_sec(self.flash_ms)) + 0.08;
    }
}

/// The beat and drum lights while a punch plays (docs/GAME.md: they duck to 10 %) ...
const DUCK_LEVEL: f32 = 0.1;
/// ... and come back over this long after it.
const DUCK_RECOVER_SEC: f32 = 0.25;

/// The beat layer of a FIGHT scene (`led.beat_layer`): drawn on each strip after the FIGHT frame.
struct BeatState {
    layer: BeatLayer,
    /// The style the layer was built with; the activity meter moves it each frame (`BeatLayer::set_activity`).
    base: BeatStyle,
    source: BeatSource,
    /// File whose grid the layer has (`None` = no music).
    file: Option<Arc<str>>,
    /// The meter background eased for the real strip (fast attack, ~110 ms release; docs/GAME.md "Activity meter").
    calm: shadow_warrior_led::meter::BackgroundEnvelope,
}

/// The STANDBY breath from the brain's `led:` config.
fn standby_style(led: &LedConfig) -> shadow_warrior_led::standby::BreathStyle {
    shadow_warrior_led::standby::BreathStyle {
        hue: led.standby_hue,
        period_sec: led.standby_period_sec,
        floor: led.standby_floor,
        peak: led.standby_peak,
        ease_sec: led.standby_ease_sec,
        // no snap: the brain streams to WLED with no bridge dither (led.standby_snap is the simulator engine's)
        snap: None,
    }
}

/// The renderer's style from the brain's `led:` config.
fn scene_style(led: &LedConfig) -> SceneStyle {
    SceneStyle {
        shout_meter_color: led.shout_meter_color,
        shout_meter_fight_scale: led.shout_meter_fight_scale,
        shout_meter_shout_scale: led.shout_meter_shout_scale,
        fight_shout_red: led.fight_shout_red,
        shout_fill_boost: led.shout_fill_boost,
        shout_low_flame: led.shout_low_flame,
        shout_fill_hue: led.shout_fill_hue,
        shout_fill_seed: 0,
        shout_white_point: led.shout_white_point,
        shout_white_exp: led.shout_white_exp,
        shout_alive: led.shout_alive,
        shout_sparks: led.shout_sparks,
        shout_charge: led.shout_charge,
        shout_flicker: led.shout_flicker,
        shout_flicker_dir: led.shout_flicker_dir,
        shout_electric: led.shout_electric,
        heavy_signatures: led.heavy_signatures,
        fight_ambient: if led.fight_ambient { 1.0 } else { 0.0 },
        strong_echoes: led.strong_echoes,
        punch_flash_ms: led.punch_flash_ms,
        echo_zone: led.echo_zone / 100.0,
        echo_fade_ms: led.echo_fade_ms,
        timing_fall_from_led0: led.timing_fall_from_led0,
        meter: shadow_warrior_led::meter::MeterStyle {
            max_tier: led.meter_max_tier,
            fill_sec: led.meter_fill_sec,
            drain_sec: led.meter_drain_sec,
            full_sec: led.fullstrip_sec,
            full_drain_sec: led.fullstrip_drain_sec,
            full_min_lit: led.fullstrip_min_lit,
        },
        shout_fx: led.shout_lab_look.then(|| shout_fx_params(led)),
        punch_fx: look_pairs("led.punch_fx", led.punch_fx_pairs()),
        fight_fx: look_pairs("led.fight_fx", led.fight_fx_pairs()),
    }
}

/// The valid pairs of a look object; the keys that did not apply are logged (once per scene build) and skipped.
fn look_pairs(name: &str, (ok, bad): (Vec<(String, f32)>, Vec<String>)) -> Vec<(String, f32)> {
    if !bad.is_empty() {
        warn!("{name}: skipped {} key(s) that are unknown or not finite numbers: {}", bad.len(), bad.join(", "));
    }
    ok
}

/// `led.shout_fx` over Yarden's tuned defaults; keys that do not apply are logged (once per SHOUT entry) and skipped.
fn shout_fx_params(led: &LedConfig) -> shadow_warrior_led::shout_fx::ShoutFxParams {
    let (p, bad) = led.shout_fx_params();
    if !bad.is_empty() {
        warn!("led.shout_fx: skipped {} key(s) that are not SHOUT lab params or have the wrong type: {}", bad.len(), bad.join(", "));
    }
    p
}

impl Scene {
    fn new(state: ArenaState, led: &LedConfig) -> Self {
        let mode = match state {
            ArenaState::Shout => PresetMode::Shout,
            ArenaState::Fight => PresetMode::Fight,
            ArenaState::Cooldown => {
                return Scene::Cooldown { colour: shadow_warrior_led::cooldown::scene_colour(None), fade_sec: 30.0, elapsed: 0.0, light: led.cooldown_light, frame: Vec::new() }
            }
            ArenaState::Standby => {
                return Scene::Standby { style: standby_style(led), elapsed: 0.0, frame: Vec::new() };
            }
            _ => return Scene::Dark,
        };
        let extras = Box::new(FightPunchExtras { flash_ms: led.punch_flash_ms, ..FightPunchExtras::default() });
        Scene::Live { scene: ArenaScene::new(mode, &scene_style(led), None), presets: None, beat: None, extras }
    }

    /// Like [`Scene::new`], with effect presets: entering SHOUT / FIGHT picks a random one.
    fn with_presets(state: ArenaState, led: &LedConfig, sel: Arc<PresetSelector>) -> Self {
        let mut scene = Self::new(state, led);
        if let Scene::Live { scene, presets, .. } = &mut scene {
            // the picker enters as always (the COOLDOWN colour and `led_presets` follow it); FIGHT is drawn in `led.fight_look` when set
            sel.enter(scene.mode());
            scene.set_preset(sel.showing(scene.mode()));
            // Each WARMING session gets its own fill hue (docs/GAME.md): the seed steps by 1 per session
            if scene.mode() == PresetMode::Shout {
                scene.set_shout_fill(led.shout_fill_hue, next_fill_seed(), led.shout_white_point, led.shout_white_exp);
            }
            *presets = Some(sel);
        } else if let Scene::Cooldown { colour, .. } = &mut scene {
            // fade in the colour of the preset the fight ran in
            *colour = shadow_warrior_led::cooldown::scene_colour(sel.current(PresetMode::Fight));
        }
        scene
    }

    /// The fight opens with the explosion (the same one the FIGHT bar plays when it fills); called when the realtime loop starts.
    fn fight_start_burst(&mut self) {
        if let Scene::Live { scene, .. } = self {
            if scene.mode() == PresetMode::Fight {
                scene.inputs().on_burst(1.0);
            }
        }
    }

    /// The punch effects gallery's roles: the base look now, the accents on the next punches and full bars.
    fn set_roles(&mut self, roles: PunchRoles) {
        if let Scene::Live { scene, extras, .. } = self {
            if scene.mode() == PresetMode::Fight && roles.base != shadow_warrior_led::layers::BaseLook::Comet {
                scene.set_base_look(roles.base);
            }
            extras.roles = roles;
        }
    }

    /// The scoring numbers of the shout multiplier (live scenes only).
    fn set_shout_scoring(&mut self, scoring: shadow_warrior_led::ShoutScoring) {
        if let Scene::Live { scene, .. } = self {
            scene.inputs().set_shout_scoring(scoring);
        }
    }

    /// COOLDOWN: how long the fade takes (no effect on other scenes).
    fn set_cooldown_fade_sec(&mut self, sec: f32) {
        if let Scene::Cooldown { fade_sec, .. } = self {
            *fade_sec = sec;
        }
    }

    /// Add the beat layer (FIGHT only; a SHOUT or dark scene ignores it).
    fn set_beat(&mut self, source: BeatSource, led: &LedConfig) {
        if let Scene::Live { scene, beat, .. } = self {
            if scene.mode() == PresetMode::Fight {
                let style = BeatStyle::variant(led.beat_dance).unwrap_or_else(|| {
                    warn!("Beat layer: led.beat_dance {} is not ported to the brain (1 wave, 2 strong, 3 subtle); using 2", led.beat_dance);
                    BeatStyle::variant(2).expect("mode 2 exists")
                });
                let style = BeatStyle { latency: led.beat_latency as f64, ..style };
                let mut layer = BeatLayer::new(style.clone());
                if !layer.set_drums(led.drum_hits) {
                    warn!("Beat layer: led.drum_hits {} is not ported to the brain (0 off, 1 all together, 2 instruments, 3 dance); no drum hits", led.drum_hits);
                }
                // FIGHT: the dance mode's columns pump with the beat, punches drive their reach (the sim's punchReach)
                layer.set_punch_reach(true);
                *beat = Some(Box::new(BeatState { layer, base: style, source, file: None, calm: Default::default() }));
            }
        }
    }

    /// Advance the beat layer one frame: read the music clock (no async lock), switch grids on a
    /// track change. `columns` (the arena's column count) is only computed when the layer is on.
    fn begin_beat(&mut self, dt: f32, columns: impl FnOnce() -> usize) {
        let Scene::Live { scene, beat: Some(b), extras, .. } = self else {
            return;
        };
        // the activity meter (docs/GAME.md): the dance grows into the background with its level, in its palette, and
        // ducks less around punches while it is up (as the sim's brainleds.js, before the frame)
        let (level, palette, min_lit) = scene.meter().map_or((0.0, [0.0; 2], 0.0), |m| (m.background(), m.palette(), m.style().full_min_lit));
        // Punch v2 (Yarden 9.12, third round): the height the last punch rings reached sets the dance, held 5 s, not the punch-rate meter
        let fallback = shadow_warrior_led::meter::beat_fallback(palette);
        match (scene.v2_dance(), scene.v2_dance_targets()) {
            (Some(d), Some(targets)) => b.layer.set_v2_dance(&b.base, &targets, d.weight, fallback),
            _ => b.layer.set_activity(&b.base, &shadow_warrior_led::meter::beat_targets(min_lit), level, fallback),
        }
        // the beat and drum lights duck while a punch plays: the punch must read clean (Yarden 5.12)
        // Punch v2 does not duck the dance (it kicks it, `ArenaScene::v2_compose`)
        let duck = if scene.punch_v2_on() { 1.0 } else { shadow_warrior_led::meter::duck_with(extras.duck(), level) };
        b.layer.set_gain(duck as f64);
        let now = b.source.clock.now();
        let file = now.as_ref().map(|(f, _)| f.clone());
        if file != b.file {
            let grid = file.as_ref().and_then(|f| b.source.grids.get(f.as_ref()).cloned());
            if let Some(f) = &file {
                debug!("Beat layer: {} ({})", f, if grid.is_some() { "grid" } else { "no grid in beats.json" });
            }
            b.layer.set_track(grid);
            b.file = file;
        }
        let t = now.map(|(_, t)| t);
        b.layer.begin_frame(t, dt as f64, columns());
        // Punch v2's dance level bounces with the beat (9.12 fourth round): the cut in `v2_compose` follows the pulse of this frame's beat
        let (since, period) = b.layer.beat_phase(t).map_or((f32::NAN, f32::NAN), |(s, p)| (s as f32, p as f32));
        scene.set_v2_beat(since, period);
    }

    /// Preset showing (`None` = classic look or dark).
    #[cfg(test)]
    fn active(&self) -> Option<crate::led::presets::PresetId> {
        match self {
            Scene::Live { scene, .. } => scene.preset(),
            Scene::Cooldown { .. } | Scene::Standby { .. } | Scene::Dark => None,
        }
    }

    /// Cut to the selector's current preset when it changed (fight bar full, API, dashboard); a FIGHT in its own look
    /// (`led.fight_look`) is never cut.
    fn sync_preset(&mut self) {
        if let Scene::Live { scene, presets: Some(sel), .. } = self {
            scene.set_preset(sel.showing(scene.mode()));
        }
    }

    /// Fold queued bus events into the scene's inputs without blocking.
    fn drain_events(&mut self, rx: &mut Subscription) {
        let Scene::Live { scene, beat, extras, .. } = self else {
            return;
        };
        let fight = scene.mode() == PresetMode::Fight;
        let inputs = scene.inputs();
        loop {
            match rx.try_recv() {
                // The FIGHT bar filled: the strip plays the explosion and play goes on (no preset cut any more).
                // The FIGHT bar filled: every effect of the bar-full role plays (default: the explosion; none = no accent).
                // The explosion goes through the renderer's own burst (the same drawing as its accent).
                Some(Event::FightBarFull { .. }) => {
                    if fight {
                        for a in &extras.roles.barfull {
                            if *a == Accent::Explosion {
                                inputs.on_burst(1.0);
                            } else {
                                inputs.on_accent(*a, BARFULL_POWER, 1.0);
                            }
                        }
                    }
                }
                Some(Event::EnergyChanged { energy, max_energy }) => {
                    inputs.on_energy(energy, max_energy)
                }
                Some(Event::ShoutDetected { intensity, .. }) => inputs.on_shout(intensity),
                Some(Event::ShoutLevel { level, db_above_floor }) => inputs.on_shout_level(level, db_above_floor),
                // The arena scores the punch (services/scoring.rs); the pulse renders the awarded
                // points as a share of the strongest punch, 0..100.
                // Every punch gets the base effect (flash, rise, fall); a strong one then the next effect of the strong
                // role, rotating (default: the strong punch's own colour, echo and sparks). As the sim's BrainLeds.punch().
                // The `strong` accent itself is the renderer's own strong punch (same colour, echoes and sparks as its
                // accent; only the spark pattern's seed differs), which keeps brain, crate and sim on one golden.
                Some(Event::PunchScored { intensity, strong, timing, fall_sec, festive, .. }) => {
                    // Punch v2's "on the beat": how far the nearest beat of the song that is playing is (no song: unknown)
                    if let Some(ms) = beat.as_ref().and_then(|b| b.source.clock.now().and_then(|(_, t)| b.layer.beat_distance_ms(t))) {
                        inputs.beat_for_next_punch(ms as f32);
                    }
                    let accent = if strong { extras.roles.next_strong() } else { None };
                    // Below the strong tier a medium punch is festive (docs/GAME.md "Festive punch"): some echoes, sparks
                    // and the strong colour, growing with its power, as the simulator's BrainLeds.punch.
                    if !strong && festive > 0.0 {
                        inputs.on_punch_festive(intensity, festive, timing > 1.0, fall_sec);
                    } else {
                        inputs.on_punch_scored(intensity, accent == Some(Accent::Strong), timing > 1.0, fall_sec);
                    }
                    if let Some(a) = accent.filter(|a| *a != Accent::Strong) {
                        inputs.on_accent(a, intensity, 1.0);
                    }
                    extras.on_punch(intensity);
                }
                // The beat layer gets bigger with the punch's power, as in the sim (every punch
                // in FIGHT counts).
                Some(Event::PunchDetected { power, .. }) => {
                    if let Some(b) = beat.as_mut() {
                        b.layer.punch(power);
                    }
                }
                Some(_) => {}
                None => break,
            }
        }
    }

    /// Advance shared input state by `dt` and return this frame's inputs.
    fn begin_frame(&mut self, dt: f32) -> Inputs {
        self.sync_preset();
        match self {
            Scene::Live { scene, extras, .. } => {
                extras.clock += dt;
                scene.begin_frame(dt)
            }
            Scene::Cooldown { elapsed, .. } => {
                *elapsed += dt;
                Inputs::default()
            }
            Scene::Standby { style, elapsed, .. } => {
                *elapsed = style.wrap(*elapsed + dt);
                Inputs::default()
            }
            Scene::Dark => Inputs::default(),
        }
    }

    /// RGB bytes of controller `idx`: each of its `strips` rendered on its own, then
    /// concatenated in LED order (flipped for `reverse` strips). A changed strip length (the
    /// device reported its real count) rebuilds that strip's compositor.
    fn render(
        &mut self,
        idx: usize,
        strips: &[ColumnLayout],
        inputs: &Inputs,
        dt: f32,
    ) -> Vec<u8> {
        match self {
            Scene::Live { scene, beat: Some(b), .. } if b.layer.active() => {
                // As ArenaScene::render, with the beat layer drawn on each strip (LED 0 at the floor).
                let mut frame = Vec::with_capacity(strips.iter().map(|s| s.wired_leds() * 3).sum());
                for (j, strip) in strips.iter().enumerate() {
                    let mut rgb = scene.render_strip(idx, j, strip, inputs, dt).to_vec();
                    // Punch v2 (`led.punch_fx.v2`): the strip without its punch, the dance on it, then the punch over both (`v2_compose`)
                    let v2_base: Option<Vec<f32>> = scene.punch_v2_on().then(|| rgb.iter().map(|&x| x as f32 / 255.0).collect());
                    // a punch flash holds the whole strip: nothing else is drawn on it (Yarden 5.12)
                    if !scene.flash_active(idx, j) {
                        // the dance's level: Punch v2's ring level when it is on, else the activity meter's background
                        let level = scene.v2_dance().map_or_else(|| scene.meter().map_or(0.0, |m| m.background()), |d| d.weight);
                        if level > 0.0 {
                            // the meter background moves in eased envelopes, not frame cuts (the real strip flickered)
                            let before: Vec<f32> = rgb.iter().map(|&x| x as f32 / 255.0).collect();
                            b.layer.draw_column_bytes(&mut rgb, strip.column);
                            let mut after: Vec<f32> = rgb.iter().map(|&x| x as f32 / 255.0).collect();
                            b.calm.apply((idx as u32, j as u32), &before, &mut after, dt, level);
                            for (o, v) in rgb.iter_mut().zip(after) {
                                *o = (v * 255.0).round() as u8;
                            }
                        } else {
                            b.layer.draw_column_bytes(&mut rgb, strip.column);
                            b.calm.reset();
                        }
                    }
                    if let Some(base) = v2_base {
                        let mut f: Vec<f32> = rgb.iter().map(|&x| x as f32 / 255.0).collect();
                        if scene.v2_compose(idx, j, &base, &mut f) {
                            for (o, v) in rgb.iter_mut().zip(f) {
                                *o = (v.clamp(0.0, 1.0) * 255.0).round() as u8;
                            }
                        } else {
                            warn!("Punch v2: strip {idx}/{j} not composed (the buffers do not fit or the strip is not built); showing it without the punch");
                        }
                    }
                    shadow_warrior_led::layout::append_strip(&mut frame, &rgb, strip);
                }
                frame
            }
            Scene::Live { scene, .. } => scene.render(idx, strips, inputs, dt),
            Scene::Cooldown { colour, fade_sec, elapsed, light, frame } => {
                let progress = if *fade_sec > 0.0 { *elapsed / *fade_sec } else { 1.0 };
                let mut out = Vec::with_capacity(strips.iter().map(|s| s.wired_leds() * 3).sum());
                for strip in strips {
                    shadow_warrior_led::cooldown::render(*colour, strip.leds, progress, *elapsed, *light, frame);
                    shadow_warrior_led::layout::append_strip(&mut out, frame, strip);
                }
                out
            }
            Scene::Standby { style, elapsed, frame } => {
                let mut out = Vec::with_capacity(strips.iter().map(|s| s.wired_leds() * 3).sum());
                for strip in strips {
                    shadow_warrior_led::standby::render(style, strip.leds, *elapsed, frame);
                    shadow_warrior_led::layout::append_strip(&mut out, frame, strip);
                }
                out
            }
            Scene::Dark => vec![0u8; strips.iter().map(|s| s.wired_leds() * 3).sum()],
        }
    }
}

/// Punch power the bar-full accents are drawn at (the sim's `fightBarFull`: 90).
const BARFULL_POWER: f32 = 90.0;

/// Seconds WLED stays in realtime mode after the last frame before it resumes its own effect.
const REALTIME_TIMEOUT_SEC: u8 = 2;
/// DRGB carries at most 490 LEDs per packet; DNRGB at most 489 per packet.
const DRGB_MAX_LEDS: usize = 490;
const DNRGB_MAX_LEDS: usize = 489;

/// Wrap `r,g,b`-per-LED pixels in WLED UDP realtime packets: one DRGB (protocol 2)
/// packet up to 490 LEDs, otherwise DNRGB (protocol 4) chunks with a start index.
/// (Protocol 1, WARLS, wants `index,r,g,b` per LED and garbles a plain RGB layout.)
fn encode_realtime_frames(rgb: &[u8], timeout_sec: u8) -> Vec<Vec<u8>> {
    let leds = rgb.len() / 3;
    if leds <= DRGB_MAX_LEDS {
        let mut frame = Vec::with_capacity(2 + leds * 3);
        frame.extend_from_slice(&[2, timeout_sec]);
        frame.extend_from_slice(&rgb[..leds * 3]);
        return vec![frame];
    }
    rgb[..leds * 3]
        .chunks(DNRGB_MAX_LEDS * 3)
        .enumerate()
        .map(|(i, chunk)| {
            let start = (i * DNRGB_MAX_LEDS) as u16;
            let mut frame = Vec::with_capacity(4 + chunk.len());
            frame.extend_from_slice(&[4, timeout_sec]);
            frame.extend_from_slice(&start.to_be_bytes());
            frame.extend_from_slice(chunk);
            frame
        })
        .collect()
}

#[cfg(test)]
mod tests;
#[cfg(test)]
mod led_golden;
#[cfg(test)]
mod stage_port;
#[cfg(test)]
mod meter_strip;
