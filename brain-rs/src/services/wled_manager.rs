use anyhow::Result;
use reqwest::Client;
use serde_json::json;
use std::net::UdpSocket;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::broadcast::error::TryRecvError;
use tokio::sync::RwLock;
use tokio::time::interval;
use tracing::{debug, error, info, warn};

use crate::config::{columns_total, LedConfig, next_free_column, pin_columns, StripConfig, DEFAULT_STRIP_LEDS, WledConfig, WledController, WledEffect};
use crate::core::{ArenaState, Event, FaultKind, SharedEventBus};
use crate::led::layout::{append_strip, controller_strips};
use crate::led::layers::ShoutMeterStyle;
use crate::led::presets::{Mode as PresetMode, PresetId, PresetSelector};
use crate::led::scenes::{FightScene, FightStyle};
use crate::led::{scenes, ColumnLayout, Compositor, Inputs, LiveInputs};
use crate::models::{WledOutput, WledStatus};
use crate::services::database_manager::SharedDatabaseManager;

mod health;
mod probe;
mod protocol;
mod rediscover;
use health::LinkHealth;
use rediscover::{locate, BrowseGate, Locator, MdnsLocator};

/// Standby liveness poll period; well under `server.health_stale_sec`.
const HEALTH_POLL_INTERVAL: Duration = Duration::from_secs(30);
use protocol::{
    add_overlay_cleanup, build_effect_payload, build_fault_payload, build_overlay_payload, fetch_name_list, is_pre_16, post_state, resolve_effect_id,
    resolve_palette_id, FAULT_RED, FAULT_YELLOW,
};

/// A controller's connected socket and the strips its frame covers.
type ControllerSocket = (UdpSocket, Vec<ColumnLayout>);

pub struct WledManager {
    config: WledConfig,
    db: SharedDatabaseManager,
    event_bus: SharedEventBus,
    http_client: Client,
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
}

impl WledManager {
    pub fn new(config: WledConfig, db: SharedDatabaseManager, event_bus: SharedEventBus) -> Self {
        let http_client = Client::builder()
            .timeout(Duration::from_secs(5))
            .build()
            .expect("Failed to create HTTP client");

        Self {
            config,
            db,
            event_bus: event_bus.clone(),
            http_client,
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
        }
    }

    /// Set the look of the realtime scenes (shout meter colour / fight scale).
    pub fn with_led_config(mut self, led: LedConfig) -> Self {
        self.presets = Arc::new(PresetSelector::from_config(&led, Some(self.event_bus.clone())));
        self.led = led;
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

        // Add controllers from database
        if let Ok(db_devices) = self.db.get_devices().await {
            for dev in db_devices {
                if dev.device_type == "wled" {
                    // Check if already exists from config
                    if !loaded_controllers.iter().any(|c| c.ip == dev.host) {
                        loaded_controllers.push(WledController {
                            ip: dev.host.clone(),
                            num_leds: DEFAULT_STRIP_LEDS, // until the device reports its own count
                            auto_layout: true,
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

        *self.controllers.write().await = loaded_controllers.clone();
        self.resolve_unaddressed().await;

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
                strips: vec![StripConfig { column, leds: DEFAULT_STRIP_LEDS, reverse: false }],
                auto_layout: true,
                ..Default::default()
            });
        }
        self.rebuild_sockets().await?;
        self.probe_layout_if_due(&ip).await;

        // Flash solid green
        let green_payload = serde_json::json!({
            "on": true, "bri": 255, "transition": 0,
            "seg": [{ "id": 0, "fx": 0, "col": [[0, 255, 0]] }]
        });
        let url = format!("http://{}/json/state", ip);
        if let Err(e) = self
            .http_client
            .post(&url)
            .json(&green_payload)
            .send()
            .await
        {
            self.link.fail(&ip, &e);
            warn!("Green flash failed for {}: {}", ip, e);
        } else {
            self.link.ok(&ip);
            info!("Flashed green on new controller {}", ip);
        }

        // After 2s, put the current arena state's effect back on all controllers.
        let this = Arc::clone(self);
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_secs(2)).await;
            this.reapply_state_effect().await;
        });

        Ok(())
    }

    /// Re-send the current arena state's effect to all controllers, through the same
    /// name resolution as every other effect change. Realtime states are left alone: the
    /// running realtime task already feeds every socket, including a new one.
    async fn reapply_state_effect(&self) {
        let state = *self.current_state.read().await;
        let is_realtime = match state {
            ArenaState::Off => false,
            ArenaState::Standby => self.config.effects.standby.effect == "realtime",
            ArenaState::Shout => self.config.effects.shout.effect == "realtime",
            ArenaState::Fight => self.config.effects.fight.effect == "realtime",
            ArenaState::Cooldown => self.config.effects.cooldown.effect == "realtime",
        };
        if is_realtime {
            return;
        }
        if let Err(e) = self.set_state_effect(state).await {
            warn!("WLED re-apply of {state} effect failed: {e}");
        }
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
        self.rebuild_sockets().await
    }

    async fn rebuild_sockets(&self) -> Result<()> {
        let controllers = self.controllers.read().await;
        let columns = columns_total(&controllers, self.config.columns);
        let mut sockets = Vec::new();
        for (index, controller) in controllers.iter().enumerate() {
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
                            sockets.push((socket, controller_strips(controller, index, columns)));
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

    /// Set effect for a specific state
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
            ArenaState::Standby => {
                // Minor ambient light: the standby effect under its own low master brightness.
                let mut e = self.config.effects.standby.clone();
                let bri = self.config.effects.standby_brightness;
                e.brightness = Some(bri);
                if let Some(f) = e.fallback.as_mut() {
                    f.brightness = Some(bri);
                }
                self.stop_realtime_mode().await;
                self.set_http_effect(&e).await?;
                return Ok(());
            }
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
    async fn set_fault_light(&self, kind: FaultKind) {
        let rgb = match kind {
            FaultKind::Error => FAULT_RED,
            FaultKind::Network => FAULT_YELLOW,
        };
        let targets: Vec<(String, Vec<StripConfig>)> = self
            .controllers
            .read()
            .await
            .iter()
            .enumerate()
            .map(|(i, c)| (c.ip.clone(), c.strip_specs(i)))
            .collect();
        for (ip, strips) in &targets {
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
            match post_state(&self.http_client, ip, &build_fault_payload(&ranges, rgb)).await {
                Ok(()) => {
                    self.link.ok(ip);
                    info!("Fault light ({}) on {}", kind.as_str(), ip);
                }
                Err(e) => {
                    self.link.fail(ip, &e);
                    warn!("Fault light on {} failed: {}", ip, e);
                }
            }
        }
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
        for ip in &ips {
            match fetch_name_list(&self.http_client, ip, path).await {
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

    /// Set effect via HTTP/JSON API. Returns number of controllers updated.
    ///
    /// An effect with `segments` becomes overlaid segments on every strip's LED range when the
    /// controller runs WLED 16+; older controllers get its `fallback` (or the plain effect).
    /// Any single-segment effect clears segments 1.. so a former overlay cannot multiply into it.
    async fn set_http_effect(&self, effect: &WledEffect) -> Result<usize> {
        let targets: Vec<(String, Vec<StripConfig>)> = self
            .controllers
            .read()
            .await
            .iter()
            .enumerate()
            .map(|(i, c)| (c.ip.clone(), c.strip_specs(i)))
            .collect();
        // Resolve names against the device's list when we have one (cached or fetched).
        let effects = self.cached_or_fetch("effects", &self.effect_cache).await;
        let uses_palette = effect.palette.is_some()
            || effect.segments.iter().any(|s| s.palette.is_some())
            || effect.fallback.as_ref().is_some_and(|f| f.palette.is_some());
        let palettes = if uses_palette {
            self.cached_or_fetch("palettes", &self.palette_cache).await
        } else {
            Vec::new()
        };
        let pal_id = |p: &Option<String>| p.as_deref().map(|p| resolve_palette_id(p, &palettes));

        let mut ok = 0;
        for (ip, strips) in &targets {
            let overlay_wanted = !effect.segments.is_empty();
            let pre16 = if overlay_wanted {
                self.controller_version(ip).await.is_some_and(|v| is_pre_16(&v))
            } else {
                false
            };
            let (payload, label) = if overlay_wanted && !pre16 {
                let ids: Vec<(u8, Option<u8>)> = effect
                    .segments
                    .iter()
                    .map(|s| (resolve_effect_id(&s.effect, &effects), pal_id(&s.palette)))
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
                (build_overlay_payload(effect, &ids, &ranges), format!("overlay of {} layers", effect.segments.len()))
            } else {
                let plain = if overlay_wanted { effect.fallback.as_deref().unwrap_or(effect) } else { effect };
                let mut payload = build_effect_payload(plain, resolve_effect_id(&plain.effect, &effects), pal_id(&plain.palette));
                let narrowed = strips.len() > 1 || self.overlaid.lock().unwrap().remove(ip);
                let total = narrowed.then(|| strips.iter().map(|s| s.leds).sum());
                add_overlay_cleanup(&mut payload, total);
                (payload, plain.effect.clone())
            };
            match post_state(&self.http_client, ip, &payload).await {
                Ok(()) => {
                    self.link.ok(ip);
                    info!("Set effect on {}: {}", ip, label);
                    ok += 1;
                }
                Err(e) => {
                    self.link.fail(ip, &e);
                    error!("Failed to set effect on {}: {}", ip, e)
                }
            }
        }
        Ok(ok)
    }

    /// Set power state
    async fn set_power(&self, on: bool) -> Result<()> {
        let payload = json!({ "on": on });

        let controllers = self.controllers.read().await;
        for controller in controllers.iter() {
            let url = format!("http://{}/json/state", controller.ip);
            match self.http_client.post(&url).json(&payload).send().await {
                Ok(resp) if resp.status().is_success() => {
                    self.link.ok(&controller.ip);
                    info!(
                        "Set power {} on {}",
                        if on { "on" } else { "off" },
                        controller.ip
                    );
                }
                Ok(resp) => {
                    self.link
                        .fail(&controller.ip, format!("status {}", resp.status()));
                    error!("Set power on {} returned {}", controller.ip, resp.status());
                }
                Err(e) => {
                    self.link.fail(&controller.ip, &e);
                    error!("Failed to set power on {}: {}", controller.ip, e);
                }
            }
        }

        Ok(())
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
        // Warming and fight read events; subscribe before spawning so none are missed.
        let mut events = matches!(state, ArenaState::Shout | ArenaState::Fight)
            .then(|| self.event_bus.subscribe());

        let handle = tokio::spawn(async move {
            let mut ticker = interval(Duration::from_millis(1000 / fps as u64));
            ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            let mut scene = Scene::with_presets(state, &led, presets);
            let mut last_frame = Instant::now();
            // UDP send errors are reported at most once per second per controller.
            let mut last_report: std::collections::HashMap<std::net::IpAddr, std::time::Instant> =
                std::collections::HashMap::new();

            loop {
                ticker.tick().await;
                let now = Instant::now();
                // Real elapsed time, capped so a stall does not make animations jump.
                let dt = now.duration_since(last_frame).as_secs_f32().min(0.25);
                last_frame = now;
                if let Some(rx) = events.as_mut() {
                    scene.drain_events(rx);
                }
                let inputs = scene.begin_frame(dt);

                // Send to all controllers, each frame covering that controller's strips
                let sockets_guard = sockets.read().await;
                for (idx, (socket, strips)) in sockets_guard.iter().enumerate() {
                    // Frames go out every tick even when nothing changed: WLED leaves
                    // realtime mode REALTIME_TIMEOUT_SEC after the last packet.
                    let rgb = scene.render(idx, strips, &inputs, dt);
                    for frame in encode_realtime_frames(&rgb, REALTIME_TIMEOUT_SEC) {
                        let Err(e) = socket.send(&frame) else {
                            continue;
                        };
                        if e.kind() == std::io::ErrorKind::WouldBlock {
                            continue;
                        }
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
                }
            }
        });

        *self.realtime_task_handle.write().await = Some(handle);

        Ok(())
    }

    /// Stop realtime mode
    async fn stop_realtime_mode(&self) {
        if let Some(handle) = self.realtime_task_handle.write().await.take() {
            handle.abort();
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
            .collect();
        for ip in ips {
            self.poll_one(&ip).await;
        }
        self.rediscover_if_needed().await;
    }

    async fn poll_one(&self, ip: &str) {
        let url = format!("http://{ip}/json/info");
        match self
            .http_client
            .get(&url)
            .send()
            .await
            .and_then(|r| r.error_for_status())
        {
            Ok(resp) => {
                self.link.ok(ip);
                // Layout first (once per connect), then the count as a fallback/check.
                self.probe_layout_if_due(ip).await;
                let info = resp.json::<serde_json::Value>().await.ok();
                if let Some(mac) = info.as_ref().and_then(|v| v["mac"].as_str()) {
                    self.learn_mac(ip, mac).await;
                }
                if let Some(ver) = info.as_ref().and_then(|v| v["ver"].as_str()) {
                    let old = self.versions.lock().unwrap().insert(ip.to_string(), ver.to_string());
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
            Err(e) => self.link.fail(ip, &e),
        }
    }

    /// First contact with a controller configured by `ip` only: remember its MAC so it can
    /// be found again if its address changes.
    async fn learn_mac(&self, ip: &str, mac: &str) {
        if rediscover::norm_mac(mac).is_empty() {
            return;
        }
        let mut controllers = self.controllers.write().await;
        if let Some(c) = controllers.iter_mut().find(|c| c.ip == ip && c.mac.is_none()) {
            debug!("WLED {ip}: learned MAC {mac}");
            c.mac = Some(mac.to_string());
        }
    }

    /// Controllers given by `name`/`mac` only (no `ip`): find them on the network at startup.
    /// Not found is not fatal; the health poll keeps looking.
    async fn resolve_unaddressed(&self) {
        let wanted = self.controllers.read().await.iter().any(|c| c.ip.is_empty());
        if !wanted {
            return;
        }
        self.browse_gate.allow();
        let found = self.locator.browse().await;
        self.relocate_all(&found, false).await;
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
        for new_ip in self.relocate_all(&found, true).await {
            self.poll_one(&new_ip).await;
        }
    }

    fn is_lost(&self, c: &WledController) -> bool {
        c.ip.is_empty() || self.link.fails(&c.ip) >= rediscover::REDISCOVER_AFTER_FAILS
    }

    /// Match every lost controller against `found`; returns the new addresses of the moved ones.
    /// `only_lost` false considers just address-less entries (startup).
    async fn relocate_all(&self, found: &[crate::services::discovery_manager::WledFound], only_lost: bool) -> Vec<String> {
        let snapshot: Vec<WledController> = self.controllers.read().await.clone();
        let mut moved = Vec::new();
        for c in &snapshot {
            let eligible = if only_lost { self.is_lost(c) } else { c.ip.is_empty() };
            if !eligible || (c.name.is_none() && c.mac.is_none()) {
                continue;
            }
            let taken: Vec<String> = snapshot.iter().filter(|o| o.ip != c.ip).map(|o| o.ip.clone()).collect();
            let Some(new_ip) = locate(self.locator.as_ref(), c, found, &taken).await else { continue };
            if new_ip == c.ip {
                continue;
            }
            self.apply_move(&c.ip, &new_ip, c.name.as_deref().or(c.mac.as_deref())).await;
            moved.push(new_ip);
        }
        moved
    }

    /// Re-point controller `old` to `new` everywhere: runtime list (HTTP base URL), per-address
    /// bookkeeping, realtime UDP sockets, status registry (via `WledMoved`). the stored config is untouched.
    async fn apply_move(&self, old: &str, new: &str, label: Option<&str>) {
        {
            let mut controllers = self.controllers.write().await;
            let Some(c) = controllers.iter_mut().find(|c| c.ip == old) else { return };
            c.ip = new.to_string();
        }
        self.link.rename(old, new);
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
        let cfg = match self.http_client.get(&url).send().await.and_then(|r| r.error_for_status()) {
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

    /// Subscribe to StateChanged and WledConnected events.
    pub fn start_event_loop(self: Arc<Self>) {
        let mut event_rx = self.event_bus.subscribe();
        tokio::spawn(async move {
            loop {
                match event_rx.recv().await {
                    Ok(Event::StateChanged { to, .. }) => {
                        if let Ok(state) = to.parse::<ArenaState>() {
                            *self.current_state.write().await = state;
                            if let Err(e) = self.set_state_effect(state).await {
                                error!("WLED set_state_effect error: {}", e);
                            }
                        }
                    }
                    Ok(Event::FaultChanged { kind, .. }) => {
                        *self.fault.write().await = kind;
                        // Already OFF: swap between dark and the red / yellow light.
                        let state = *self.current_state.read().await;
                        if state == ArenaState::Off {
                            if let Err(e) = self.set_state_effect(state).await {
                                error!("WLED set_state_effect error: {}", e);
                            }
                        }
                    }
                    Ok(Event::WledConnected { ip }) => {
                        if let Err(e) = self.add_controller(ip).await {
                            error!("WLED add_controller error: {}", e);
                        }
                        self.ensure_sockets().await;
                    }
                    Err(e) => {
                        warn!("WLED event bus error: {}", e);
                        break;
                    }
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
fn realtime_addr(ip: &str, port: u16) -> String {
    let host = match ip.rsplit_once(':') {
        Some((host, port)) if !host.contains(':') && port.parse::<u16>().is_ok() => host,
        _ => ip,
    };
    format!("{host}:{port}")
}

/// What the realtime loop draws for one arena state. The seam for new scenes: add a variant,
/// feed it in `drain_events`/`begin_frame`, draw it in `render`.
enum Scene {
    /// Energy bar + shout glow, one compositor per strip, keyed by (controller, strip) index
    /// (strips may differ in LED count).
    Shout {
        inputs: LiveInputs,
        comps: std::collections::HashMap<(usize, usize), Compositor>,
        meter: ShoutMeterStyle,
        presets: Option<Arc<PresetSelector>>,
        /// Preset the compositors were built with; a change cuts to the new one.
        active: Option<PresetId>,
    },
    /// Ember base + punch pulses + shout ripple, one scene per strip like shout.
    Fight {
        inputs: LiveInputs,
        scenes: std::collections::HashMap<(usize, usize), FightScene>,
        style: FightStyle,
        presets: Option<Arc<PresetSelector>>,
        active: Option<PresetId>,
    },
    Dark,
}

impl Scene {
    fn new(state: ArenaState, led: &LedConfig) -> Self {
        match state {
            ArenaState::Shout => Scene::Shout {
                inputs: LiveInputs::default(),
                comps: Default::default(),
                meter: ShoutMeterStyle::new(led.shout_meter_color, 1.0),
                presets: None,
                active: None,
            },
            ArenaState::Fight => Scene::Fight {
                inputs: LiveInputs::default(),
                scenes: Default::default(),
                style: FightStyle {
                    shout_meter: Some(ShoutMeterStyle::new(
                        led.shout_meter_color,
                        led.shout_meter_fight_scale,
                    )),
                    ..FightStyle::default()
                },
                presets: None,
                active: None,
            },
            _ => Scene::Dark,
        }
    }

    /// Like [`Scene::new`], with effect presets: entering SHOUT / FIGHT picks a random one.
    fn with_presets(state: ArenaState, led: &LedConfig, sel: Arc<PresetSelector>) -> Self {
        let mut scene = Self::new(state, led);
        match &mut scene {
            Scene::Shout { presets, active, .. } => {
                *active = sel.enter(PresetMode::Shout);
                *presets = Some(sel);
            }
            Scene::Fight { presets, active, style, .. } => {
                *active = sel.enter(PresetMode::Fight);
                style.preset = *active;
                *presets = Some(sel);
            }
            Scene::Dark => {}
        }
        scene
    }

    /// Cut to the selector's current preset when it changed (fight bar full, API, dashboard).
    fn sync_preset(&mut self) {
        match self {
            Scene::Shout { presets: Some(sel), active, comps, .. } => {
                let cur = sel.current(PresetMode::Shout);
                if cur != *active {
                    *active = cur;
                    comps.clear();
                }
            }
            Scene::Fight { presets: Some(sel), active, scenes, style, .. } => {
                let cur = sel.current(PresetMode::Fight);
                if cur != *active {
                    *active = cur;
                    style.preset = cur;
                    scenes.clear();
                }
            }
            _ => {}
        }
    }

    /// Fold queued bus events into the scene's inputs without blocking.
    fn drain_events(&mut self, rx: &mut tokio::sync::broadcast::Receiver<Event>) {
        let fight_presets = match self {
            Scene::Fight { presets, .. } => presets.clone(),
            _ => None,
        };
        let (Scene::Shout { inputs, .. } | Scene::Fight { inputs, .. }) = self else {
            return;
        };
        loop {
            match rx.try_recv() {
                // The fight bar filled: cut to a different random fight preset.
                Ok(Event::FightBarFull { .. }) => {
                    if let Some(sel) = &fight_presets {
                        sel.advance(PresetMode::Fight);
                    }
                }
                Ok(Event::EnergyChanged { energy, max_energy }) => {
                    inputs.on_energy(energy, max_energy)
                }
                Ok(Event::ShoutDetected { intensity, .. }) => inputs.on_shout(intensity),
                Ok(Event::ShoutLevel { level, .. }) => inputs.on_shout_level(level),
                // The arena scores the punch (services/scoring.rs); the pulse renders the awarded
                // points as a share of the strongest punch, 0..100.
                Ok(Event::PunchScored { intensity, .. }) => inputs.on_punch(intensity),
                Ok(_) | Err(TryRecvError::Lagged(_)) => {}
                Err(TryRecvError::Empty | TryRecvError::Closed) => break,
            }
        }
    }

    /// Advance shared input state by `dt` and return this frame's inputs.
    fn begin_frame(&mut self, dt: f32) -> Inputs {
        self.sync_preset();
        match self {
            Scene::Shout { inputs, .. } | Scene::Fight { inputs, .. } => inputs.frame(dt),
            _ => Inputs::default(),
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
        let mut frame = Vec::with_capacity(strips.iter().map(|s| s.leds * 3).sum());
        for (j, strip) in strips.iter().enumerate() {
            let rgb = self.render_strip(idx, j, strip, inputs, dt);
            append_strip(&mut frame, &rgb, strip.reverse);
        }
        frame
    }

    /// One strip, bottom LED first. The seam for per-column scenes: `layout` says which
    /// column this is and how far from the bag (the fight scene delays punch pulses by it).
    fn render_strip(
        &mut self,
        idx: usize,
        j: usize,
        layout: &ColumnLayout,
        inputs: &Inputs,
        dt: f32,
    ) -> Vec<u8> {
        match self {
            Scene::Shout { comps, meter, active, .. } => {
                let build = |meter: &ShoutMeterStyle| match *active {
                    Some(p) => scenes::warming_preset(*layout, meter.clone(), p),
                    None => scenes::warming_with(layout.leds, meter.clone()),
                };
                let comp = match comps.entry((idx, j)) {
                    std::collections::hash_map::Entry::Occupied(e) if e.get().len() == layout.leds => {
                        e.into_mut()
                    }
                    std::collections::hash_map::Entry::Occupied(mut e) => {
                        e.insert(build(meter));
                        e.into_mut()
                    }
                    std::collections::hash_map::Entry::Vacant(e) => e.insert(build(meter)),
                };
                comp.render(dt, inputs).to_vec()
            }
            Scene::Fight { scenes, style, .. } => {
                let stale = scenes.get(&(idx, j)).is_none_or(|sc| {
                    sc.layout().leds != layout.leds
                        || sc.layout().bag_distance != layout.bag_distance
                });
                if stale {
                    scenes.insert((idx, j), scenes::fight_with(layout.leds, *layout, style.clone()));
                }
                let sc = scenes.get_mut(&(idx, j)).expect("just inserted");
                sc.render(dt, inputs).to_vec()
            }
            Scene::Dark => vec![0u8; layout.leds * 3],
        }
    }
}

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
mod tests {
    use super::*;
    use crate::config::Config;
    use crate::core::status_registry::StatusRegistry;
    use crate::core::EventBus;
    use crate::services::database_manager::DatabaseManager;
    use crate::test_util::{dead_addr, mock_http};

    async fn wait_connected(reg: &StatusRegistry, addr: &str, want: bool) -> bool {
        for _ in 0..100 {
            if reg
                .snapshot()
                .wled
                .get(addr)
                .is_some_and(|d| d.connected == want)
            {
                return true;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        false
    }

    /// Failing controller -> disconnected after N failures; device coming back
    /// -> reconnected. Registry fed from the real bus.
    #[tokio::test]
    async fn http_failures_disconnect_and_success_reconnects() {
        let config = Config::default();
        let db = Arc::new(DatabaseManager::new("sqlite::memory:").await.unwrap());
        let bus: SharedEventBus = Arc::new(EventBus::new(100));
        let reg = Arc::new(StatusRegistry::new());
        reg.spawn(&bus);
        tokio::task::yield_now().await;
        let wled = WledManager::new(config.wled.clone(), db, bus.clone());

        let (addr, routes, _) =
            mock_http(&[("*", 200, "{}"), ("GET /json/effects", 200, r#"["Solid"]"#)]).await;
        wled.set_controllers_for_test(&[&addr]).await;
        let fx = WledEffect {
            effect: "solid".into(),
            ..Default::default()
        };

        assert_eq!(wled.apply_effect(&fx).await.unwrap(), 1);
        assert!(wait_connected(&reg, &addr, true).await);

        // device starts failing (HTTP 500): below the threshold stays connected
        routes.lock().await.insert("*".into(), (500, "{}".into()));
        for _ in 0..health::FAIL_THRESHOLD - 1 {
            wled.apply_effect(&fx).await.unwrap();
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(reg.snapshot().wled[&addr].connected);
        wled.apply_effect(&fx).await.unwrap();
        assert!(wait_connected(&reg, &addr, false).await);
        let d = reg.snapshot().wled[&addr].clone();
        assert!(d.error_count >= health::FAIL_THRESHOLD as u64);
        assert!(d.disconnect_reason.is_some());

        // recovery
        routes.lock().await.insert("*".into(), (200, "{}".into()));
        wled.apply_effect(&fx).await.unwrap();
        assert!(wait_connected(&reg, &addr, true).await);
        assert!(reg.snapshot().wled[&addr].disconnect_reason.is_none());
    }

    /// A controller adopted at runtime gets the current state's effect resolved like any
    /// other (device list, then protocol table), not through a stale private id table.
    #[tokio::test]
    async fn reapply_after_add_resolves_effect_by_device_list() {
        let mut config = Config::default();
        config.wled.effects.cooldown = WledEffect { effect: "Fire 2012".into(), ..Default::default() };
        let db = Arc::new(DatabaseManager::new("sqlite::memory:").await.unwrap());
        let bus: SharedEventBus = Arc::new(EventBus::new(100));
        let wled = WledManager::new(config.wled.clone(), db, bus);
        let (addr, _routes, seen) = mock_http(&[
            ("*", 200, "{}"),
            ("GET /json/effects", 200, r#"["Solid","Blink","Fire 2012"]"#),
        ])
        .await;
        wled.set_controllers_for_test(&[&addr]).await;
        *wled.current_state.write().await = ArenaState::Cooldown;

        wled.reapply_state_effect().await;

        let seen = seen.lock().await;
        let post = seen.iter().find(|r| r.starts_with("POST /json/state")).expect("state posted");
        assert!(post.contains(r#""fx":2"#), "fx must be the device index of Fire 2012: {post}");
    }

    const INFO_16: &str = include_str!("wled_manager/fixtures/info_16_0_1.json");
    const INFO_0: &str = include_str!("wled_manager/fixtures/info_0_15_4.json");

    async fn idle_manager(info: &str, strips: usize) -> (WledManager, crate::test_util::Seen) {
        let config = Config::default();
        let db = Arc::new(DatabaseManager::new("sqlite::memory:").await.unwrap());
        let bus: SharedEventBus = Arc::new(EventBus::new(100));
        let wled = WledManager::new(config.wled.clone(), db, bus);
        let (addr, _routes, seen) = mock_http(&[
            ("*", 200, "{}"),
            ("GET /json/info", 200, info),
            ("GET /json/effects", 200, r#"["Solid","Blink","Breathe","Wipe","Wipe Random","Random Colors","Sweep","Dynamic","Colorloop","Rainbow","Scan","Scan Dual","Fade"]"#),
        ])
        .await;
        wled.set_controllers_for_test(&[&addr]).await;
        if strips > 0 {
            let mut c = wled.controllers.write().await;
            c[0].strips = (0..strips).map(|i| StripConfig { column: i, leds: 180, reverse: false }).collect();
            c[0].num_leds = 180 * strips;
        }
        (wled, seen)
    }

    async fn last_state_post(seen: &crate::test_util::Seen) -> serde_json::Value {
        let seen = seen.lock().await;
        let post = seen.iter().rev().find(|r| r.starts_with("POST /json/state")).expect("state posted");
        serde_json::from_str(&post[post.find("\r\n\r\n").unwrap() + 4..]).unwrap()
    }

    #[tokio::test]
    async fn idle_posts_overlaid_segments_to_a_wled_16_controller() {
        let (wled, seen) = idle_manager(INFO_16, 0).await;
        wled.set_state_effect(ArenaState::Standby).await.unwrap();
        let p = last_state_post(&seen).await;
        let seg = p["seg"].as_array().unwrap();
        assert_eq!(seg[0]["fx"], 0);
        assert_eq!(seg[0]["bm"], 0);
        assert_eq!(seg[1]["fx"], 12, "Fade by device index");
        assert_eq!(seg[1]["bm"], 6);
        assert_eq!(seg[1]["sx"], 0);
        assert_eq!((seg[1]["start"].as_u64(), seg[1]["stop"].as_u64()), (Some(0), Some(10)));
    }

    #[tokio::test]
    async fn idle_overlay_covers_every_strip_of_a_controller() {
        let (wled, seen) = idle_manager(INFO_16, 2).await;
        wled.set_state_effect(ArenaState::Standby).await.unwrap();
        let p = last_state_post(&seen).await;
        let seg = p["seg"].as_array().unwrap();
        assert_eq!(seg.len(), 16, "4 layers + removal of ids 4..=15");
        assert_eq!((seg[2]["id"].as_u64(), seg[2]["start"].as_u64(), seg[2]["stop"].as_u64()), (Some(2), Some(180), Some(360)));
        assert_eq!((seg[3]["id"].as_u64(), seg[3]["bm"].as_u64()), (Some(3), Some(6)));
    }

    #[tokio::test]
    async fn pre_16_controller_gets_the_single_segment_fallback() {
        let (wled, seen) = idle_manager(INFO_0, 0).await;
        wled.set_state_effect(ArenaState::Standby).await.unwrap();
        let p = last_state_post(&seen).await;
        assert_eq!(p["bri"], 40, "standby_brightness overrides the fallback's own");
        let seg = p["seg"].as_array().unwrap();
        let seg0 = seg.iter().find(|s| s["id"] == 0 && s.get("fx").is_some()).unwrap();
        assert_eq!(seg0["sx"], 48);
        assert!(seg.iter().all(|s| s["bm"] != 6), "no multiply layer on 0.15.4");
        assert!(seg.iter().filter(|s| s["id"] != 0).all(|s| s["stop"] == 0));
    }

    #[tokio::test]
    async fn leaving_idle_for_cooldown_removes_the_multiply_layer() {
        let (wled, seen) = idle_manager(INFO_16, 0).await;
        wled.set_state_effect(ArenaState::Standby).await.unwrap();
        wled.set_state_effect(ArenaState::Cooldown).await.unwrap();
        let p = last_state_post(&seen).await;
        let seg = p["seg"].as_array().unwrap();
        assert!(seg.iter().any(|s| s["id"] == 1 && s["stop"] == 0), "segment 1 removed: {p}");
        let seg0 = seg.iter().find(|s| s["id"] == 0).unwrap();
        assert_eq!(seg0["bm"], 0);
        assert_eq!(seg0["fx"], 66, "Fire 2012 from the static table");
    }

    #[tokio::test]
    async fn version_is_stored_by_the_health_poll() {
        let (wled, _seen) = idle_manager(INFO_16, 0).await;
        wled.poll_health_once().await;
        let ip = wled.controllers.read().await[0].ip.clone();
        assert_eq!(wled.versions.lock().unwrap().get(&ip).map(String::as_str), Some("16.0.1"));
    }

    #[tokio::test]
    async fn connection_refused_counts_as_failure() {
        let config = Config::default();
        let db = Arc::new(DatabaseManager::new("sqlite::memory:").await.unwrap());
        let bus: SharedEventBus = Arc::new(EventBus::new(100));
        let mut rx = bus.subscribe();
        let wled = WledManager::new(config.wled.clone(), db, bus);
        let dead = dead_addr().await;
        wled.set_controllers_for_test(&[&dead]).await;
        let fx = WledEffect {
            effect: "solid".into(),
            ..Default::default()
        };
        for _ in 0..health::FAIL_THRESHOLD {
            assert_eq!(wled.apply_effect(&fx).await.unwrap(), 0);
        }
        let mut kinds = Vec::new();
        while let Ok(e) = rx.try_recv() {
            kinds.push(e.event_type().to_string());
        }
        assert!(kinds.contains(&"WledDisconnected".to_string()), "{kinds:?}");
    }

    /// Idle controller: the health poll refreshes last_seen, and failures
    /// eventually mark it disconnected without any effect traffic.
    #[tokio::test]
    async fn health_poll_tracks_idle_controller() {
        let config = Config::default();
        let db = Arc::new(DatabaseManager::new("sqlite::memory:").await.unwrap());
        let bus: SharedEventBus = Arc::new(EventBus::new(100));
        let reg = Arc::new(StatusRegistry::new());
        reg.spawn(&bus);
        tokio::task::yield_now().await;
        let wled = WledManager::new(config.wled.clone(), db, bus.clone());
        let (addr, routes, _) = mock_http(&[("GET /json/info", 200, "{}")]).await;
        wled.set_controllers_for_test(&[&addr]).await;

        wled.poll_health_once().await;
        assert!(wait_connected(&reg, &addr, true).await);

        routes
            .lock()
            .await
            .insert("GET /json/info".into(), (500, "{}".into()));
        for _ in 0..health::FAIL_THRESHOLD {
            wled.poll_health_once().await;
        }
        assert!(wait_connected(&reg, &addr, false).await);

        routes
            .lock()
            .await
            .insert("GET /json/info".into(), (200, "{}".into()));
        wled.poll_health_once().await;
        assert!(wait_connected(&reg, &addr, true).await);
    }

    /// No network / bad host must not abort startup.
    #[tokio::test]
    async fn start_survives_unconnectable_controller() {
        let mut config = Config::default();
        config.wled.controllers = vec![crate::config::WledController {
            ip: "no-such-host.invalid".into(),
            num_leds: 10,
            ..Default::default()
        }];
        let db = Arc::new(DatabaseManager::new("sqlite::memory:").await.unwrap());
        let bus: SharedEventBus = Arc::new(EventBus::new(100));
        let wled = WledManager::new(config.wled.clone(), db, bus);
        wled.start().await.expect("start must not fail offline");
        assert_eq!(wled.get_status().await.len(), 1);
        assert!(!wled.get_status().await[0].connected);
    }

    /// A controller without a UDP socket (skipped at boot) gets one once it is
    /// seen alive again.
    #[tokio::test]
    async fn ensure_sockets_recovers_missing_socket() {
        let config = Config::default();
        let db = Arc::new(DatabaseManager::new("sqlite::memory:").await.unwrap());
        let bus: SharedEventBus = Arc::new(EventBus::new(100));
        let wled = WledManager::new(config.wled.clone(), db, bus);
        wled.set_controllers_for_test(&["127.0.0.1"]).await;
        assert!(!wled.get_status().await[0].connected);
        wled.ensure_sockets().await;
        assert!(wled.get_status().await[0].connected);
    }

    #[test]
    fn realtime_frames_use_drgb_up_to_490_leds() {
        let rgb: Vec<u8> = (0..150 * 3).map(|i| i as u8).collect();
        let frames = encode_realtime_frames(&rgb, 2);
        assert_eq!(frames.len(), 1);
        assert_eq!(&frames[0][..2], &[2, 2], "protocol 2 = DRGB, then timeout");
        assert_eq!(&frames[0][2..], &rgb[..]);
        assert_eq!(encode_realtime_frames(&vec![0; 490 * 3], 2).len(), 1);
    }

    #[test]
    fn realtime_frames_use_dnrgb_chunks_above_490_leds() {
        let leds = 1000;
        let rgb: Vec<u8> = (0..leds * 3).map(|i| (i % 251) as u8).collect();
        let frames = encode_realtime_frames(&rgb, 2);
        assert_eq!(frames.len(), 3); // 489 + 489 + 22
        let mut rebuilt = Vec::new();
        for (i, f) in frames.iter().enumerate() {
            assert_eq!(f[0], 4, "protocol 4 = DNRGB");
            let start = u16::from_be_bytes([f[2], f[3]]) as usize;
            assert_eq!(start, i * 489);
            assert!(f.len() - 4 <= 489 * 3);
            rebuilt.extend_from_slice(&f[4..]);
        }
        assert_eq!(rebuilt, rgb);
    }

    /// Each controller gets a frame sized to its own strip, not the first one's.
    /// Multi-threaded: the blocking `recv_from` must not starve the sender task.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn realtime_sends_per_controller_led_counts() {
        // Both controllers are 127.0.0.1 (the only loopback address on macOS), so one
        // socket hears both; the frame sizes tell them apart.
        let rx = std::net::UdpSocket::bind("127.0.0.1:0").unwrap();
        rx.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
        let port = rx.local_addr().unwrap().port();
        let config = Config::default();
        let db = Arc::new(DatabaseManager::new("sqlite::memory:").await.unwrap());
        let bus: SharedEventBus = Arc::new(EventBus::new(100));
        let wled = WledManager::new(config.wled.clone(), db, bus).with_realtime_port(port);
        *wled.controllers.write().await = vec![
            WledController {
                ip: "127.0.0.1".into(),
                num_leds: 30,
                ..Default::default()
            },
            WledController {
                ip: "127.0.0.1".into(),
                num_leds: 200,
                ..Default::default()
            },
        ];
        wled.rebuild_sockets().await.unwrap();
        wled.start_realtime_mode(ArenaState::Fight).await.unwrap();
        let mut buf = [0u8; 2048];
        let mut sizes = std::collections::BTreeSet::new();
        for _ in 0..20 {
            let (n, _) = rx.recv_from(&mut buf).unwrap();
            assert_eq!(buf[0], 2, "DRGB");
            sizes.insert(n);
            if sizes.len() == 2 {
                break;
            }
        }
        assert_eq!(sizes, [2 + 30 * 3, 2 + 200 * 3].into_iter().collect());
        wled.stop_realtime_mode().await;
    }

    /// Read `n` consecutive packets and return the last RGB payload (after the 2 byte header).
    fn last_of(rx: &std::net::UdpSocket, n: usize) -> Vec<u8> {
        let mut buf = [0u8; 2048];
        let mut last = Vec::new();
        for _ in 0..n {
            let (len, _) = rx.recv_from(&mut buf).expect("frames keep arriving");
            assert_eq!(buf[0], 2, "DRGB");
            last = buf[2..len].to_vec();
        }
        last
    }

    fn lit(rgb: &[u8]) -> usize {
        rgb.chunks(3).filter(|p| p[0] > 20).count()
    }

    fn total(rgb: &[u8]) -> u32 {
        rgb.iter().map(|&b| b as u32).sum()
    }

    /// WARMING over the real event path: StateChanged starts the scene, EnergyChanged sets the
    /// bar length, ShoutDetected adds a glow that fades, and frames never stop. Uses
    /// a free port on 127.0.0.1.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn warming_draws_energy_bar_and_shout_glow() {
        let rx = std::net::UdpSocket::bind("127.0.0.1:0").unwrap();
        rx.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
        let port = rx.local_addr().unwrap().port();
        let mut config = Config::default();
        config.wled.effects.shout.effect = "realtime".into();
        let db = Arc::new(DatabaseManager::new("sqlite::memory:").await.unwrap());
        let bus: SharedEventBus = Arc::new(EventBus::new(100));
        let wled = Arc::new(WledManager::new(config.wled.clone(), db, bus.clone()).with_realtime_port(port));
        *wled.controllers.write().await = vec![WledController {
            ip: "127.0.0.1".into(),
            num_leds: 60,
            ..Default::default()
        }];
        wled.rebuild_sockets().await.unwrap();
        wled.clone().start_event_loop();
        bus.publish(Event::state_changed("IDLE", "WARMING"));

        let empty = last_of(&rx, 5);
        assert_eq!(empty.len(), 60 * 3);
        assert_eq!(lit(&empty), 0, "no energy, no bar");

        bus.publish(Event::energy_changed(50.0, 100.0));
        let half = last_of(&rx, 30);
        let half_lit = lit(&half);
        assert!(
            (25..=35).contains(&half_lit),
            "half bar of 60 LEDs, got {half_lit}"
        );
        assert!(half[..3].iter().any(|&b| b > 100), "bar starts at LED 0");

        bus.publish(Event::energy_changed(30.0, 60.0)); // same ratio, tuned threshold
        assert_eq!(lit(&last_of(&rx, 30)), half_lit);

        bus.publish(Event::energy_changed(90.0, 100.0));
        let big = last_of(&rx, 30);
        assert!(
            lit(&big) > half_lit + 15,
            "bar grows with energy: {half_lit} -> {}",
            lit(&big)
        );

        let quiet = total(&big);
        bus.publish(Event::shout_detected(1.0, 0.5, -20.0));
        let glow = (0..6).map(|_| total(&last_of(&rx, 1))).max().unwrap();
        assert!(glow > quiet, "shout adds light: {quiet} -> {glow}");
        let after = total(&last_of(&rx, 60));
        assert!(
            after < glow && after <= quiet + 30,
            "glow fades: {glow} -> {after} (was {quiet})"
        );

        // leaving warming stops the packets
        wled.stop_realtime_mode().await;
        rx.set_read_timeout(Some(Duration::from_millis(300)))
            .unwrap();
        let mut buf = [0u8; 2048];
        while rx.recv_from(&mut buf).is_ok() {}
        assert!(rx.recv_from(&mut buf).is_err(), "no frames after stop");
    }

    /// `ShoutLevel` on the bus reaches the very next frame's inputs (warming and fight).
    #[test]
    fn shout_level_events_feed_the_next_frame() {
        for state in [ArenaState::Shout, ArenaState::Fight] {
            let bus = crate::core::EventBus::new(16);
            let mut rx = bus.subscribe();
            let mut scene = Scene::new(state, &LedConfig::default());
            bus.publish(Event::ShoutLevel { level: 0.6, db_above_floor: 20.0 });
            scene.drain_events(&mut rx);
            assert_eq!(scene.begin_frame(1.0 / 30.0).shout_level, 0.6);
        }
    }

    /// SHOUT / FIGHT start with a random enabled preset; FightBarFull cuts to a different one;
    /// a forced preset replaces the scene on the next frame.
    #[test]
    fn presets_pick_on_entry_switch_on_fight_bar_full_and_can_be_forced() {
        let bus = Arc::new(crate::core::EventBus::new(64));
        let led = LedConfig::default();
        let sel = Arc::new(PresetSelector::from_config(&led, Some(bus.clone())));
        let mut rx = bus.subscribe();
        let mut scene = Scene::with_presets(ArenaState::Fight, &led, sel.clone());
        let first = sel.current(PresetMode::Fight).expect("picked on entry");
        let inputs = Inputs::default();
        let strips = [ColumnLayout::new(0, 4, 60, false)];
        scene.begin_frame(0.033);
        assert_eq!(scene.render(0, &strips, &inputs, 0.033).len(), 180);
        for _ in 0..20 {
            let before = sel.current(PresetMode::Fight).unwrap();
            bus.publish(Event::FightBarFull { n: 1 });
            scene.drain_events(&mut rx);
            let after = sel.current(PresetMode::Fight).unwrap();
            assert_ne!(before, after, "bar full cuts to a different preset");
            scene.begin_frame(0.033);
            let Scene::Fight { active, .. } = &scene else { unreachable!() };
            assert_eq!(*active, Some(after), "the scene follows");
        }
        let _ = first;
        sel.force(PresetMode::Fight, PresetId::Inferno);
        scene.begin_frame(0.033);
        let Scene::Fight { active, scenes, .. } = &scene else { unreachable!() };
        assert_eq!(*active, Some(PresetId::Inferno));
        assert!(scenes.is_empty(), "rebuilt on the next render");
        // shout: same mechanism
        let mut sh = Scene::with_presets(ArenaState::Shout, &led, sel.clone());
        sel.force(PresetMode::Shout, PresetId::Storm);
        sh.begin_frame(0.033);
        let Scene::Shout { active, .. } = &sh else { unreachable!() };
        assert_eq!(*active, Some(PresetId::Storm));
        // FightBarFull is ignored outside fight
        let before = sel.current(PresetMode::Fight);
        bus.publish(Event::FightBarFull { n: 2 });
        sh.drain_events(&mut rx);
        assert_eq!(sel.current(PresetMode::Fight), before);
    }

    /// A controller that reports a different LED count gets a bar of the new length.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn warming_rebuilds_the_compositor_when_the_led_count_changes() {
        let mut scene = Scene::new(ArenaState::Shout, &LedConfig::default());
        let inputs = Inputs {
            energy: 1.0,
            ..Default::default()
        };
        let a = scene.render(0, &[ColumnLayout::single(30)], &inputs, 0.033);
        assert_eq!(a.len(), 90);
        let b = scene.render(0, &[ColumnLayout::single(120)], &inputs, 0.033);
        assert_eq!(b.len(), 360);
        let c = scene.render(1, &[ColumnLayout::single(10)], &inputs, 0.033);
        assert_eq!(c.len(), 30, "second controller is independent");
    }

    /// A controller hosting two strips: one frame, each half is its own bar rising from its
    /// own bottom; a `reverse` strip is flipped.
    #[test]
    fn multi_strip_frame_has_an_independent_bar_per_strip() {
        let mut scene = Scene::new(ArenaState::Shout, &LedConfig::default());
        let inputs = Inputs {
            energy: 0.5,
            ..Default::default()
        };
        let strips = [
            ColumnLayout::new(0, 4, 60, false),
            ColumnLayout::new(1, 4, 60, true),
        ];
        let mut frame = Vec::new();
        for _ in 0..30 {
            frame = scene.render(0, &strips, &inputs, 0.033);
        }
        assert_eq!(frame.len(), 120 * 3);
        let (a, b) = frame.split_at(60 * 3);
        assert!((25..=35).contains(&lit(a)), "first strip half lit: {}", lit(a));
        assert!((25..=35).contains(&lit(b)), "second strip half lit: {}", lit(b));
        assert!(a[..3].iter().any(|&v| v > 100), "forward strip: bar starts at its first LED");
        assert!(a[59 * 3..].iter().all(|&v| v < 20));
        assert!(b[59 * 3..].iter().any(|&v| v > 100), "reversed strip: bar starts at its last LED");
        assert!(b[..3].iter().all(|&v| v < 20));
    }

    /// Over UDP: the controller's one DRGB frame covers both strips; the single-strip
    /// controller next to it is unchanged. Uses 127.0.0.1 only.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn realtime_sends_one_frame_for_a_multi_strip_controller() {
        use crate::config::StripConfig;
        let rx = std::net::UdpSocket::bind("127.0.0.1:0").unwrap();
        rx.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
        let port = rx.local_addr().unwrap().port();
        let config = Config::default();
        let db = Arc::new(DatabaseManager::new("sqlite::memory:").await.unwrap());
        let bus: SharedEventBus = Arc::new(EventBus::new(100));
        let wled = Arc::new(WledManager::new(config.wled.clone(), db, bus.clone()).with_realtime_port(port));
        *wled.controllers.write().await = vec![WledController {
            ip: "127.0.0.1".into(),
            num_leds: 120,
            strips: vec![
                StripConfig { column: 0, leds: 60, reverse: false },
                StripConfig { column: 1, leds: 60, reverse: true },
            ],
            auto_layout: false,
            ..Default::default()
        }];
        wled.rebuild_sockets().await.unwrap();
        {
            let socks = wled.udp_sockets.read().await;
            let strips = &socks[0].1;
            assert_eq!(strips.len(), 2);
            assert_eq!(strips[0].columns_total, 2);
        }
        wled.start_realtime_mode(ArenaState::Shout).await.unwrap();
        bus.publish(Event::energy_changed(50.0, 100.0));
        let frame = last_of(&rx, 40);
        assert_eq!(frame.len(), 120 * 3);
        let (a, b) = frame.split_at(60 * 3);
        assert!((25..=35).contains(&lit(a)) && (25..=35).contains(&lit(b)), "{} {}", lit(a), lit(b));
        assert!(a[..3].iter().any(|&v| v > 100));
        assert!(b[59 * 3..].iter().any(|&v| v > 100), "second strip is reversed");
        wled.stop_realtime_mode().await;
    }

    /// FIGHT over the real event path: PunchDetected makes a bright pulse that shows on the
    /// strip nearest the bag before the outer one (both strips hang off one controller), a
    /// heavy punch is brighter than a jab, the ember base alone stays dim, and the packets
    /// stop when the realtime task is stopped (cooldown's HTTP effect takes over).
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn fight_punch_pulse_reaches_the_inner_strip_first() {
        use crate::config::StripConfig;
        let rx = std::net::UdpSocket::bind("127.0.0.1:0").unwrap();
        let port = rx.local_addr().unwrap().port();
        let mut config = Config::default();
        config.wled.effects.fight.effect = "realtime".into();
        let db = Arc::new(DatabaseManager::new("sqlite::memory:").await.unwrap());
        let bus: SharedEventBus = Arc::new(EventBus::new(100));
        let wled = Arc::new(WledManager::new(config.wled.clone(), db, bus.clone()).with_realtime_port(port));
        // three columns: column 1 hangs at the bag (distance 0), column 2 is the outermost
        *wled.controllers.write().await = vec![WledController {
            ip: "127.0.0.1".into(),
            num_leds: 120,
            strips: vec![
                StripConfig { column: 1, leds: 60, reverse: false },
                StripConfig { column: 2, leds: 60, reverse: false },
            ],
            auto_layout: false,
            ..Default::default()
        }];
        wled.rebuild_sockets().await.unwrap();
        wled.clone().start_event_loop();
        bus.publish(Event::state_changed("WARMING", "FIGHT"));

        rx.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
        let calm = last_of(&rx, 10);
        assert_eq!(calm.len(), 120 * 3);
        assert!(calm.iter().all(|&b| b < 140), "ember alone stays dim");

        // Packets from before the punch may be queued; drop them.
        let drain = |rx: &std::net::UdpSocket| {
            rx.set_read_timeout(Some(Duration::from_millis(5))).unwrap();
            let mut buf = [0u8; 2048];
            while rx.recv_from(&mut buf).is_ok() {}
            rx.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
        };
        // peak of the pulse per half over the next 40 frames and the first frame each half is bright
        let capture = |rx: &std::net::UdpSocket| {
            let (mut peak, mut first) = ([0u8; 2], [None::<usize>; 2]);
            for k in 0..40 {
                let f = last_of(rx, 1);
                for (h, half) in f.chunks(60 * 3).enumerate() {
                    let m = *half.iter().max().unwrap();
                    peak[h] = peak[h].max(m);
                    // the LED at bag height (0.45 of the strip) has no ember at rest
                    let at_bag = half[26 * 3..26 * 3 + 3].iter().max().unwrap();
                    if *at_bag > 60 && first[h].is_none() {
                        first[h] = Some(k);
                    }
                }
            }
            (peak, first)
        };
        drain(&rx);
        bus.publish(Event::PunchScored { points: 0.0, intensity: 30.0 });
        let (jab, _) = capture(&rx);
        drain(&rx);
        bus.publish(Event::PunchScored { points: 0.0, intensity: 95.0 });
        let (heavy, _) = capture(&rx);
        assert!(heavy[0] > jab[0], "heavy brighter than jab: {jab:?} {heavy:?}");
        // a hook has no whole-strip flash: its arrival time shows the per-column delay
        drain(&rx);
        bus.publish(Event::PunchScored { points: 0.0, intensity: 60.0 });
        let (_, first) = capture(&rx);
        let (inner, outer) = (first[0].expect("inner strip lit"), first[1].expect("outer strip lit"));
        assert!(inner < outer, "inner strip first: {inner} vs {outer}");

        // pulses end: back to dim ember
        let after = last_of(&rx, 90);
        assert!(after.iter().all(|&b| b < 140), "pulse is over");

        wled.stop_realtime_mode().await;
        rx.set_read_timeout(Some(Duration::from_millis(300))).unwrap();
        let mut buf = [0u8; 2048];
        while rx.recv_from(&mut buf).is_ok() {}
        assert!(rx.recv_from(&mut buf).is_err(), "no frames after stop");
    }

    /// A device reporting another count resizes a single-strip controller but not a
    /// multi-strip one (which strip would be off?).
    #[tokio::test]
    async fn led_count_adoption_scales_single_strip_only() {
        use crate::config::StripConfig;
        let config = Config::default();
        let db = Arc::new(DatabaseManager::new("sqlite::memory:").await.unwrap());
        let bus: SharedEventBus = Arc::new(EventBus::new(100));
        let wled = WledManager::new(config.wled.clone(), db, bus);
        *wled.controllers.write().await = vec![
            WledController { ip: "a".into(), num_leds: 120, strips: vec![
                StripConfig { column: 0, leds: 60, reverse: false },
                StripConfig { column: 1, leds: 60, reverse: false },
            ], auto_layout: false, ..Default::default() },
            WledController { ip: "b".into(), num_leds: 180, strips: vec![
                StripConfig { column: 2, leds: 180, reverse: false },
            ], auto_layout: false, ..Default::default() },
        ];
        wled.update_led_count("a", 90).await;
        wled.update_led_count("b", 150).await;
        let cs = wled.controllers.read().await;
        assert_eq!(cs[0].num_leds, 120, "multi-strip keeps its configuration");
        assert_eq!((cs[1].num_leds, cs[1].strips[0].leds), (150, 150));
    }

    #[test]
    fn realtime_addr_strips_an_http_port() {
        assert_eq!(realtime_addr("192.168.1.203", REALTIME_PORT), "192.168.1.203:21324");
        assert_eq!(realtime_addr("wled.local", REALTIME_PORT), "wled.local:21324");
        assert_eq!(realtime_addr("127.0.0.1:8090", REALTIME_PORT), "127.0.0.1:21324");
        assert_eq!(realtime_addr("pi.local:8090", REALTIME_PORT), "pi.local:21324");
    }

    /// A controller given as host:port (HTTP port) gets realtime on the realtime port of that
    /// host, not on its HTTP port.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn realtime_goes_to_the_realtime_port_of_a_host_port_controller() {
        let rx = std::net::UdpSocket::bind("127.0.0.1:0").unwrap();
        rx.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
        let port = rx.local_addr().unwrap().port();
        let config = Config::default();
        let db = Arc::new(DatabaseManager::new("sqlite::memory:").await.unwrap());
        let bus: SharedEventBus = Arc::new(EventBus::new(100));
        let wled = WledManager::new(config.wled.clone(), db, bus).with_realtime_port(port);
        *wled.controllers.write().await = vec![WledController {
            ip: "127.0.0.1:8090".into(),
            num_leds: 12,
            ..Default::default()
        }];
        wled.rebuild_sockets().await.unwrap();
        assert!(wled.get_status().await[0].connected);
        wled.start_realtime_mode(ArenaState::Fight).await.unwrap();
        let mut buf = [0u8; 256];
        let (n, _) = rx.recv_from(&mut buf).unwrap();
        assert_eq!((buf[0], n), (2, 2 + 12 * 3));
        wled.stop_realtime_mode().await;
    }

    /// The device's own LED count replaces the 180 guess (discovery) and the
    /// frames are resized; a device that does not report one keeps its value.
    #[tokio::test]
    async fn health_poll_adopts_reported_led_count() {
        let config = Config::default();
        let db = Arc::new(DatabaseManager::new("sqlite::memory:").await.unwrap());
        let bus: SharedEventBus = Arc::new(EventBus::new(100));
        let wled = WledManager::new(config.wled.clone(), db, bus);
        let (addr, routes, _) =
            mock_http(&[("GET /json/info", 200, r#"{"leds":{"count":180}}"#)]).await;
        wled.set_controllers_for_test(&[&addr]).await;
        assert_eq!(wled.controllers.read().await[0].num_leds, 10);

        wled.poll_health_once().await;
        assert_eq!(wled.controllers.read().await[0].num_leds, 180);

        routes
            .lock()
            .await
            .insert("GET /json/info".into(), (200, "{}".into()));
        wled.poll_health_once().await;
        assert_eq!(
            wled.controllers.read().await[0].num_leds,
            180,
            "missing count keeps the known one"
        );
    }

    const CFG_ONE: &str = include_str!("wled_manager/fixtures/cfg_0_15_4_one_strip.json");
    const CFG_TWO: &str = include_str!("wled_manager/fixtures/cfg_two_outputs.json");
    const INFO_REAL: &str = include_str!("wled_manager/fixtures/info_0_15_4.json");

    async fn probe_manager(controllers: Vec<WledController>, cfg: &str, info: &str) -> (WledManager, crate::test_util::Seen) {
        let config = Config::default();
        let db = Arc::new(DatabaseManager::new("sqlite::memory:").await.unwrap());
        let bus: SharedEventBus = Arc::new(EventBus::new(100));
        let wled = WledManager::new(config.wled.clone(), db, bus);
        let (addr, _routes, seen) =
            mock_http(&[("GET /json/cfg", 200, cfg), ("GET /json/info", 200, info)]).await;
        let controllers = controllers
            .into_iter()
            .map(|mut c| {
                c.ip = addr.clone();
                c
            })
            .collect();
        *wled.controllers.write().await = controllers;
        (wled, seen)
    }

    async fn cfg_gets(seen: &crate::test_util::Seen) -> usize {
        seen.lock().await.iter().filter(|r| r.starts_with("GET /json/cfg")).count()
    }

    fn one_strip(leds: usize) -> WledController {
        WledController {
            num_leds: leds,
            strips: vec![StripConfig { column: 0, leds, reverse: false }],
            ..Default::default()
        }
    }

    #[tokio::test]
    async fn probe_matching_the_config_changes_nothing_and_runs_once() {
        let (wled, seen) = probe_manager(vec![one_strip(180)], CFG_ONE, INFO_REAL).await;
        wled.poll_health_once().await;
        wled.poll_health_once().await;
        wled.poll_health_once().await;
        assert_eq!(cfg_gets(&seen).await, 1, "layout is probed once per connect, not polled");
        assert_eq!(wled.controllers.read().await[0].num_leds, 180);
        let st = wled.get_status().await;
        assert_eq!(st[0].outputs, vec![WledOutput { start: 0, len: 180, rev: false, order: 0 }]);
    }

    #[tokio::test]
    async fn probe_fills_in_the_length_of_a_single_strip() {
        // the info answer has no count, so only the probe can know
        let (wled, _) = probe_manager(vec![one_strip(90)], CFG_ONE, "{}").await;
        wled.poll_health_once().await;
        let c = wled.controllers.read().await;
        assert_eq!((c[0].num_leds, c[0].strips[0].leds), (180, 180));
    }

    #[tokio::test]
    async fn auto_layout_builds_one_strip_per_output_and_ignores_wled_rev() {
        let c = WledController { num_leds: 180, auto_layout: true, ..Default::default() };
        let (wled, _) = probe_manager(vec![c], CFG_TWO, "{}").await;
        wled.poll_health_once().await;
        {
            let c = wled.controllers.read().await;
            assert_eq!(c[0].num_leds, 360);
            let specs = c[0].strip_specs(0);
            // WLED says the second output is rev; the brain's own `reverse` stays false
            assert_eq!(
                specs,
                vec![
                    StripConfig { column: 0, leds: 180, reverse: false },
                    StripConfig { column: 1, leds: 180, reverse: false },
                ]
            );
        }
        let st = wled.get_status().await;
        assert!(st[0].outputs[1].rev, "probed rev is reported");
        let socks = wled.udp_sockets.read().await;
        assert_eq!(socks[0].1.len(), 2);
    }

    #[tokio::test]
    async fn probe_disagreeing_with_a_multi_strip_config_keeps_the_config() {
        let two = WledController {
            num_leds: 120,
            strips: vec![
                StripConfig { column: 0, leds: 60, reverse: false },
                StripConfig { column: 1, leds: 60, reverse: true },
            ],
            ..Default::default()
        };
        let (wled, _) = probe_manager(vec![two.clone()], CFG_ONE, "{}").await;
        wled.poll_health_once().await;
        assert_eq!(wled.controllers.read().await[0].strips, two.strips);
        // the same strips against a 2 x 180 device: still the config, no silent override
        let (wled, _) = probe_manager(vec![two.clone()], CFG_TWO, "{}").await;
        wled.poll_health_once().await;
        assert_eq!(wled.controllers.read().await[0].strips, two.strips);
        assert_eq!(wled.get_status().await[0].outputs.len(), 2);
    }

    #[tokio::test]
    async fn unusable_cfg_falls_back_to_the_info_count() {
        for cfg in ["not json", "{}", r#"{"hw":{"led":{"ins":[]}}}"#] {
            let (wled, seen) = probe_manager(vec![one_strip(90)], cfg, INFO_REAL).await;
            wled.poll_health_once().await;
            wled.poll_health_once().await;
            assert_eq!(wled.controllers.read().await[0].num_leds, 180, "{cfg}");
            assert!(wled.get_status().await[0].outputs.is_empty());
            assert_eq!(cfg_gets(&seen).await, 1, "an unusable answer is not retried until reconnect");
        }
    }

    #[tokio::test]
    async fn unreachable_cfg_is_retried_on_the_next_poll() {
        let (wled, seen) = probe_manager(vec![one_strip(180)], CFG_ONE, INFO_REAL).await;
        // the mock cannot refuse a connection for one path only: mark the probe as failed by hand
        wled.poll_health_once().await;
        wled.link.probe_failed(&wled.controllers.read().await[0].ip);
        wled.poll_health_once().await;
        assert_eq!(cfg_gets(&seen).await, 2);
    }

    fn ctrl(ip: &str, strips: Vec<StripConfig>) -> WledController {
        WledController { ip: ip.into(), num_leds: 180, strips, auto_layout: false, ..Default::default() }
    }

    #[test]
    fn next_free_column_skips_taken_and_respects_limit() {
        let strip = |column| StripConfig { column, leds: 180, reverse: false };
        // implicit controller 0 drives column 0; an explicit strip drives column 2
        let cs = vec![ctrl("a", vec![]), ctrl("b", vec![strip(2)])];
        assert_eq!(next_free_column(&cs, None), Some(1));
        assert_eq!(next_free_column(&cs, Some(4)), Some(1));
        let full = vec![ctrl("a", vec![]), ctrl("b", vec![strip(1)])];
        assert_eq!(next_free_column(&full, Some(2)), None, "all configured columns taken");
        assert_eq!(next_free_column(&full, None), Some(2), "unconfigured arena grows");
        assert_eq!(next_free_column(&[], Some(4)), Some(0));
    }

    #[tokio::test]
    async fn remove_controller_keeps_the_columns_of_the_others() {
        let config = Config::default().wled;
        let db = Arc::new(DatabaseManager::new("sqlite::memory:").await.unwrap());
        let bus: SharedEventBus = Arc::new(EventBus::new(100));
        let wled = Arc::new(WledManager::new(config, db, bus));
        let strip = |column| StripConfig { column, leds: 180, reverse: false };
        // implicit columns 0 and 1, then an explicit strip on column 2
        *wled.controllers.write().await =
            vec![ctrl("127.0.0.1:1", vec![]), ctrl("127.0.0.1:2", vec![]), ctrl("127.0.0.1:3", vec![strip(2)])];
        wled.remove_controller("127.0.0.1:1").await.unwrap();
        {
            let cs = wled.controllers.read().await;
            assert_eq!(cs.len(), 2);
            assert_eq!(cs[0].ip, "127.0.0.1:2");
            // would be column 0 by list index, and collide with nothing yet, but it was column 1
            assert_eq!(cs[0].strip_specs(0)[0].column, 1);
            assert_eq!(cs[1].strip_specs(1)[0].column, 2);
        }
        // the freed column is the next one a discovered controller takes
        assert_eq!(next_free_column(&wled.controllers.read().await, Some(4)), Some(0));
        let sockets = wled.udp_sockets.read().await;
        let cols: Vec<usize> = sockets.iter().flat_map(|(_, l)| l.iter().map(|c| c.column)).collect();
        assert_eq!(cols, vec![1, 2]);
    }

    #[tokio::test]
    async fn add_controller_takes_free_column_and_rejects_dupes_and_full() {
        let mut config = Config::default().wled;
        config.columns = Some(3);
        let db = Arc::new(DatabaseManager::new("sqlite::memory:").await.unwrap());
        let bus: SharedEventBus = Arc::new(EventBus::new(100));
        let wled = Arc::new(WledManager::new(config, db, bus));
        let strip = |column| StripConfig { column, leds: 180, reverse: false };
        // configured: implicit column 0 and a two-column-gap layout (column 1 taken explicitly)
        *wled.controllers.write().await = vec![ctrl("127.0.0.1:1", vec![]), ctrl("127.0.0.1:2", vec![strip(1)])];

        let a = dead_addr().await;
        wled.add_controller(a.clone()).await.unwrap();
        wled.add_controller(a.clone()).await.unwrap(); // duplicate address: ignored
        let b = dead_addr().await;
        wled.add_controller(b.clone()).await.unwrap(); // columns full: rejected

        let cs = wled.controllers.read().await;
        assert_eq!(cs.len(), 3);
        assert_eq!(cs[2].ip, a);
        assert_eq!(cs[2].strip_specs(2)[0].column, 2);
        assert!(!cs.iter().any(|c| c.ip == b));
    }

    // ---- IP change / mDNS re-discovery ----

    use super::rediscover::fake::{found, FakeLocator};
    use std::sync::atomic::Ordering;

    async fn manager_with(loc: Arc<FakeLocator>, interval: Duration) -> (WledManager, Arc<StatusRegistry>) {
        let db = Arc::new(DatabaseManager::new("sqlite::memory:").await.unwrap());
        let bus: SharedEventBus = Arc::new(EventBus::new(100));
        let reg = Arc::new(StatusRegistry::new());
        reg.spawn(&bus);
        tokio::task::yield_now().await;
        (WledManager::new(Config::default().wled, db, bus).with_locator(loc, interval), reg)
    }

    fn port_of(addr: &str) -> u16 {
        addr.rsplit_once(':').unwrap().1.parse().unwrap()
    }

    async fn poll_n(wled: &WledManager, n: u32) {
        for _ in 0..n {
            wled.poll_health_once().await;
        }
    }

    #[tokio::test]
    async fn moved_controller_is_found_by_name() {
        let loc = Arc::new(FakeLocator::default());
        let (wled, reg) = manager_with(loc.clone(), Duration::ZERO).await;
        let dead = dead_addr().await;
        let (live, _, _) = mock_http(&[("*", 200, r#"{"ver":"16.0.1","mac":"aabbccddeeff"}"#)]).await;
        *wled.controllers.write().await =
            vec![WledController { ip: dead.clone(), name: Some("wled-ab12cd".into()), num_leds: 10, ..Default::default() }];
        loc.found.lock().unwrap().push({
            let mut f = found("wled-ab12cd", "127.0.0.1");
            f.port = port_of(&live);
            f
        });

        // Below the threshold nothing is browsed.
        poll_n(&wled, health::FAIL_THRESHOLD - 1).await;
        assert_eq!(loc.browses.load(Ordering::SeqCst), 0);
        assert_eq!(wled.controllers.read().await[0].ip, dead);

        poll_n(&wled, 1).await;
        assert_eq!(wled.controllers.read().await[0].ip, live);
        assert_eq!(wled.get_status().await[0].ip, live);
        assert!(wait_connected(&reg, &live, true).await, "re-polled at the new address");
        assert!(!reg.snapshot().wled.contains_key(&dead), "old registry key dropped");
        // Config-given name stays, MAC learned from the device after the move.
        assert_eq!(wled.controllers.read().await[0].mac.as_deref(), Some("aabbccddeeff"));
    }

    #[tokio::test]
    async fn ip_only_controller_learns_mac_then_is_found_by_it() {
        let loc = Arc::new(FakeLocator::default());
        let (wled, _reg) = manager_with(loc.clone(), Duration::ZERO).await;
        let (old, old_routes, _) = mock_http(&[("*", 200, r#"{"ver":"16.0.1","mac":"AA:BB:CC:DD:EE:FF"}"#)]).await;
        let (new, _, _) = mock_http(&[("*", 200, r#"{"ver":"16.0.1","mac":"aabbccddeeff"}"#)]).await;
        *wled.controllers.write().await = vec![WledController { ip: old.clone(), num_leds: 10, ..Default::default() }];

        wled.poll_health_once().await;
        assert_eq!(wled.controllers.read().await[0].mac.as_deref(), Some("AA:BB:CC:DD:EE:FF"));

        // The device vanishes from `old`; mDNS lists some other unknown WLED and the real one.
        old_routes.lock().await.insert("*".into(), (500, "{}".into()));
        loc.found.lock().unwrap().extend([found("wled-other", "10.9.9.9"), {
            let mut f = found("wled-new", "127.0.0.1");
            f.port = port_of(&new);
            f
        }]);
        loc.macs.lock().unwrap().insert("10.9.9.9".into(), "001122334455".into());
        loc.macs.lock().unwrap().insert("127.0.0.1".into(), "aabbccddeeff".into());
        poll_n(&wled, health::FAIL_THRESHOLD).await;
        assert_eq!(wled.controllers.read().await[0].ip, new);
    }

    #[tokio::test]
    async fn no_match_leaves_state_untouched() {
        let loc = Arc::new(FakeLocator::default());
        let (wled, _reg) = manager_with(loc.clone(), Duration::ZERO).await;
        let dead = dead_addr().await;
        *wled.controllers.write().await = vec![WledController {
            ip: dead.clone(),
            name: Some("wled-ab12cd".into()),
            mac: Some("aabbccddeeff".into()),
            num_leds: 10,
            ..Default::default()
        }];
        loc.found.lock().unwrap().push(found("wled-someone-else", "10.9.9.9"));
        loc.macs.lock().unwrap().insert("10.9.9.9".into(), "001122334455".into());
        poll_n(&wled, health::FAIL_THRESHOLD + 2).await;
        assert!(loc.browses.load(Ordering::SeqCst) >= 1);
        assert_eq!(wled.controllers.read().await[0].ip, dead);
        assert_eq!(wled.controllers.read().await.len(), 1);
    }

    #[tokio::test]
    async fn mdns_browse_is_rate_limited() {
        let loc = Arc::new(FakeLocator::default());
        let (wled, _reg) = manager_with(loc.clone(), Duration::from_secs(10)).await;
        let dead = dead_addr().await;
        *wled.controllers.write().await =
            vec![WledController { ip: dead, name: Some("wled-ab12cd".into()), num_leds: 10, ..Default::default() }];
        poll_n(&wled, health::FAIL_THRESHOLD + 5).await;
        assert_eq!(loc.browses.load(Ordering::SeqCst), 1, "failing every poll still browses once per interval");
    }

    #[tokio::test]
    async fn ip_swap_repoints_the_realtime_sender() {
        let loc = Arc::new(FakeLocator::default());
        let (wled, _reg) = manager_with(loc, Duration::ZERO).await;
        let listener = std::net::UdpSocket::bind("127.0.0.1:0").unwrap();
        listener.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
        let wled = wled.with_realtime_port(listener.local_addr().unwrap().port());
        // UDP connect() sends nothing, so a made-up old address is fine.
        *wled.controllers.write().await =
            vec![WledController { ip: "10.254.254.1".into(), name: Some("n".into()), num_leds: 10, ..Default::default() }];
        wled.rebuild_sockets().await.unwrap();
        assert_eq!(wled.udp_sockets.read().await[0].0.peer_addr().unwrap().ip().to_string(), "10.254.254.1");

        wled.apply_move("10.254.254.1", "127.0.0.1", Some("n")).await;

        let socks = wled.udp_sockets.read().await;
        assert_eq!(socks.len(), 1);
        assert_eq!(socks[0].0.peer_addr().unwrap().ip().to_string(), "127.0.0.1");
        socks[0].0.send(b"ping").unwrap();
        let mut buf = [0u8; 8];
        assert_eq!(listener.recv(&mut buf).unwrap(), 4);
    }

    #[tokio::test]
    async fn address_less_controller_is_resolved_at_start() {
        let loc = Arc::new(FakeLocator::default());
        loc.found.lock().unwrap().push(found("wled-ab12cd", "10.254.254.7"));
        let db = Arc::new(DatabaseManager::new("sqlite::memory:").await.unwrap());
        let bus: SharedEventBus = Arc::new(EventBus::new(100));
        let mut config = Config::default();
        config.wled.controllers = vec![WledController { name: Some("wled-ab12cd".into()), num_leds: 10, ..Default::default() }];
        let wled = WledManager::new(config.wled, db, bus).with_locator(loc, Duration::ZERO);
        wled.start().await.unwrap();
        assert_eq!(wled.controllers.read().await[0].ip, "10.254.254.7");
    }

    #[test]
    fn name_and_mac_are_optional_in_config() {
        let c: WledController = serde_yaml::from_str("{ip: 10.0.0.5, num_leds: 180}").unwrap();
        assert!(c.name.is_none() && c.mac.is_none());
        let c: WledController = serde_yaml::from_str("{name: wled-ab12cd, mac: 'AA:BB:CC:DD:EE:FF', num_leds: 180}").unwrap();
        assert!(c.ip.is_empty());
        assert_eq!(c.name.as_deref(), Some("wled-ab12cd"));
    }
}
