use anyhow::{Context, Result};
use btleplug::api::{
    Central, Manager as _, Peripheral as _, ScanFilter, WriteType,
};
use btleplug::platform::{Adapter, Manager, Peripheral};
use std::sync::atomic::{AtomicBool, AtomicU8, AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::RwLock;
use tokio::time::sleep;
use tracing::{debug, error, info, warn};
use uuid::Uuid;

use crate::config::BleConfig;
use crate::core::{ArenaState, Event, SharedEventBus};

// Nordic UART Service UUIDs
const ACCELERATION_UUID: Uuid = Uuid::from_u128(0x6E400002_B5A3_F393_E0A9_E50E24DCCA9E);
const ALPHA_UUID: Uuid = Uuid::from_u128(0x6E400004_B5A3_F393_E0A9_E50E24DCCA9E);
const THRESHOLD_UUID: Uuid = Uuid::from_u128(0x6E400005_B5A3_F393_E0A9_E50E24DCCA9E);
/// Standard Battery Level characteristic (0x2A19), percent.
const BATTERY_LEVEL_UUID: Uuid = Uuid::from_u128(0x00002A19_0000_1000_8000_00805F9B34FB);
const FIGHT_MODE_UUID: Uuid = Uuid::from_u128(0x6E400006_B5A3_F393_E0A9_E50E24DCCA9E);

/// Serialises scan/connect phases of the bag and the station provisioner, which may share one
/// BlueZ adapter (two concurrent discovery sessions and connects confuse cheap controllers).
pub(crate) static ADAPTER_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// Bound for one GATT read/write/subscribe. btleplug calls on a dead link can hang forever
/// (BlueZ itself only gives up after ~30 s), and callers must never wait that long.
pub(crate) const GATT_TIMEOUT: Duration = Duration::from_secs(5);
/// Bound for a BLE disconnect: a wedged stack must not block shutdown or the next attempt.
pub(crate) const DISCONNECT_TIMEOUT: Duration = Duration::from_secs(3);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
const DISCOVER_TIMEOUT: Duration = Duration::from_secs(10);
/// Bound for adapter calls that should answer at once (start/stop scan, list peripherals).
const SCAN_CALL_TIMEOUT: Duration = Duration::from_secs(5);
/// Bound for opening the D-Bus session (`Manager::new`): bluetoothd/dbus wedged must not hang the
/// reconnect loop while it holds the adapter lock.
const SESSION_OPEN_TIMEOUT: Duration = Duration::from_secs(10);
/// Bound for one `adapter_info()` read.
const ADAPTER_INFO_TIMEOUT: Duration = Duration::from_secs(3);
/// Bound for taking the notification stream from the peripheral.
const NOTIFY_STREAM_TIMEOUT: Duration = Duration::from_secs(5);
/// Safety net around the whole locked scan/connect phase (every call in it is bounded on its own;
/// the scan sleep is added): if it still overruns, something unbounded hangs and the attempt is
/// abandoned so the loop carries on.
const CONNECT_PHASE_SLACK: Duration = Duration::from_secs(60);
/// An adapter that worked earlier in this process and then fails every attempt for this long is
/// wedged (BlueZ hung, adapter gone, D-Bus session dead): exit so systemd starts a clean process.
const ADAPTER_DEAD_AFTER: Duration = Duration::from_secs(600);

/// Run a btleplug call with a deadline; a hang becomes an error naming `what`.
pub(crate) async fn bounded<T, E, F>(what: &str, dur: Duration, fut: F) -> Result<T>
where
    E: Into<anyhow::Error>,
    F: std::future::Future<Output = std::result::Result<T, E>>,
{
    match tokio::time::timeout(dur, fut).await {
        Ok(r) => r.map_err(|e| e.into().context(what.to_string())),
        Err(_) => Err(anyhow::anyhow!("{what} timed out after {}s", dur.as_secs())),
    }
}

/// Whether radio-hungry discovery (LE scans, speaker paging) may run now. The adapter is shared by
/// the bag's LE link and A2DP music, so discovery is held off while a session is on: SHOUT, FIGHT
/// and COOLDOWN. Fed from `StateChanged` by [`track_radio`].
pub(crate) struct RadioGate {
    quiet: AtomicBool,
}

impl RadioGate {
    pub(crate) const fn new() -> Self {
        Self { quiet: AtomicBool::new(false) }
    }

    /// True for the arena states during which discovery must not run.
    pub(crate) fn state_is_quiet(state: ArenaState) -> bool {
        matches!(state, ArenaState::Shout | ArenaState::Fight | ArenaState::Cooldown)
    }

    pub(crate) fn observe(&self, ev: &Event) {
        if let Event::StateChanged { to, .. } = ev {
            self.quiet.store(Self::state_is_quiet(*to), Ordering::SeqCst);
        }
    }

    pub(crate) fn discovery_allowed(&self) -> bool {
        !self.quiet.load(Ordering::SeqCst)
    }
}

pub(crate) static RADIO: RadioGate = RadioGate::new();

/// Keep [`RADIO`] current from the bus. Idempotent: the first caller's bus wins (one bus per process).
pub(crate) fn track_radio(bus: &SharedEventBus) {
    static ONCE: std::sync::Once = std::sync::Once::new();
    ONCE.call_once(|| {
        let mut rx = bus.subscribe_named("ble.radio_gate");
        tokio::spawn(async move {
            while let Some(ev) = rx.recv().await {
                RADIO.observe(&ev);
            }
        });
    });
}

/// Process-wide btleplug [`Manager`], created lazily and shared by the bag and the provisioner.
///
/// `Manager::new()` opens a NEW system D-Bus connection (bluez-async 0.8 `BluetoothSession::new`:
/// `dbus_tokio::connection::new_system_sync()` plus a detached `tokio::spawn` of the connection IO
/// task). btleplug discards the returned join future, and that task only ends when the bus
/// connection is lost, so dropping a `Manager` does NOT close its connection: every
/// `Manager::new()` leaks one connection for the life of the process. The bus allows 256 per UID,
/// so a retry loop calling it every few seconds exhausts it (shadow-warrior-9nw).
/// Number of D-Bus sessions this process created via `Manager::new()` (each leaks until exit).
pub(crate) static SESSIONS_CREATED: AtomicUsize = AtomicUsize::new(0);

/// Re-creating after a fatal error leaks the old connection, so rate-limit it and cap it.
const SESSION_RECREATE_MIN_INTERVAL: Duration = Duration::from_secs(60);
const SESSION_MAX_TOTAL: usize = 8;

/// One lazily-created value plus bookkeeping; generic so the policy is testable without BlueZ.
pub(crate) struct SharedSlot<T> {
    slot: Option<T>,
    last_created: Option<std::time::Instant>,
    created: &'static AtomicUsize,
}

impl<T: Clone> SharedSlot<T> {
    pub(crate) const fn new(created: &'static AtomicUsize) -> Self {
        Self { slot: None, last_created: None, created }
    }

    pub(crate) async fn get_or_create<F, Fut>(&mut self, make: F) -> Result<T>
    where
        F: FnOnce() -> Fut,
        Fut: std::future::Future<Output = Result<T>>,
    {
        if let Some(v) = &self.slot {
            return Ok(v.clone());
        }
        if let Some(t) = self.last_created {
            if t.elapsed() < SESSION_RECREATE_MIN_INTERVAL {
                anyhow::bail!("bluetooth session was re-created recently; waiting before retrying");
            }
        }
        if self.created.load(Ordering::SeqCst) >= SESSION_MAX_TOTAL {
            anyhow::bail!("too many bluetooth sessions created ({SESSION_MAX_TOTAL}); refusing to leak more");
        }
        self.last_created = Some(std::time::Instant::now());
        let v = make().await?;
        let n = self.created.fetch_add(1, Ordering::SeqCst) + 1;
        debug!("ble: sessions created={n}");
        self.slot = Some(v.clone());
        Ok(v)
    }

    /// Forget the value after a fatal error (next `get_or_create` makes a new one).
    pub(crate) fn invalidate(&mut self) {
        self.slot = None;
    }
}

/// True for the D-Bus "too many connections for this UID" error.
pub(crate) fn is_connection_limit_error(msg: &str) -> bool {
    msg.contains("maximum number of active connections")
}

static SHARED_MANAGER: tokio::sync::Mutex<SharedSlot<Manager>> =
    tokio::sync::Mutex::const_new(SharedSlot::new(&SESSIONS_CREATED));

/// The shared btleplug Manager. On a D-Bus connection-limit error, log once at ERROR and exit
/// non-zero so systemd (Restart=always) starts a fresh process with no leaked connections.
pub(crate) async fn shared_manager() -> Result<Manager> {
    let mut g = SHARED_MANAGER.lock().await;
    match g.get_or_create(|| bounded("open bluetooth session", SESSION_OPEN_TIMEOUT, Manager::new())).await {
        Ok(m) => Ok(m),
        Err(e) => {
            let msg = format!("{e:#}");
            if is_connection_limit_error(&msg) {
                error!("ble: D-Bus connection limit reached ({msg}); exiting so systemd restarts the service");
                std::process::exit(1);
            }
            Err(e)
        }
    }
}

/// Call when the shared manager's bus connection looks dead (not for ordinary scan/connect errors).
#[allow(dead_code)]
pub(crate) async fn invalidate_shared_manager() {
    SHARED_MANAGER.lock().await.invalidate();
}

/// The Bluetooth adapter itself could not be used (no session, no adapter, scan refused, or the
/// scan/connect phase overran). Not raised when the bag is simply not found or not connectable.
#[derive(Debug)]
pub(crate) struct AdapterUnavailable(pub String);

impl std::fmt::Display for AdapterUnavailable {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for AdapterUnavailable {}

/// Tracks whether the adapter is usable, to decide when a restart is the only cure.
/// Exits only if the adapter worked at least once in this process: a station that never had a
/// working adapter would otherwise restart in a loop for nothing.
#[derive(Default)]
pub(crate) struct AdapterWatch {
    ever_ok: bool,
    failing_since: Option<std::time::Instant>,
}

impl AdapterWatch {
    /// A scan completed: the adapter works.
    pub(crate) fn ok(&mut self) {
        self.ever_ok = true;
        self.failing_since = None;
    }

    /// An attempt failed on the adapter. True once it has failed continuously for `dead_after`
    /// after having worked before.
    pub(crate) fn failed(&mut self, now: std::time::Instant, dead_after: Duration) -> bool {
        let since = *self.failing_since.get_or_insert(now);
        self.ever_ok && now.duration_since(since) >= dead_after
    }
}

pub struct BleManager {
    config: Arc<RwLock<BleConfig>>,
    event_bus: SharedEventBus,
    peripheral: Arc<RwLock<Option<Peripheral>>>,
    /// Keeps the btleplug Manager/Adapter (and its event loop) alive while connected;
    /// dropping them leaves the peripheral's connection state stale.
    keepalive: Arc<RwLock<Option<(Manager, Adapter)>>>,
    /// Listener for acceleration notifications. Exactly one may run: BlueZ keeps
    /// the same device object across reconnects, so a leftover listener would
    /// receive every notification again and double-count punches.
    notify_task: Arc<std::sync::Mutex<Option<tokio::task::JoinHandle<()>>>>,
    connected: Arc<RwLock<bool>>,
    /// True while the arena is in FIGHT; the bag only streams while this is set.
    fight_wanted: Arc<AtomicBool>,
    /// Set by [`BleManager::shutdown`]; stops the auto-connect loop from reconnecting.
    shutting_down: Arc<AtomicBool>,
    /// Wakes the fight-mode writer; the latest `fight_wanted` wins, so a hung write never queues up.
    fight_notify: Arc<tokio::sync::Notify>,
    adapter_watch: Arc<std::sync::Mutex<AdapterWatch>>,
    /// Last bag battery percent written to the log ([`NO_BATTERY`] = none yet).
    battery_logged: Arc<AtomicU8>,
}

impl BleManager {
    pub fn new(config: BleConfig, event_bus: SharedEventBus) -> Self {
        Self {
            config: Arc::new(RwLock::new(config)),
            event_bus,
            peripheral: Arc::new(RwLock::new(None)),
            keepalive: Arc::new(RwLock::new(None)),
            notify_task: Arc::new(std::sync::Mutex::new(None)),
            connected: Arc::new(RwLock::new(false)),
            fight_wanted: Arc::new(AtomicBool::new(false)),
            shutting_down: Arc::new(AtomicBool::new(false)),
            fight_notify: Arc::new(tokio::sync::Notify::new()),
            adapter_watch: Arc::new(std::sync::Mutex::new(AdapterWatch::default())),
            battery_logged: Arc::new(AtomicU8::new(NO_BATTERY)),
        }
    }

    /// Start the BLE manager (auto-connect loop if enabled)
    pub async fn start(&self) -> Result<()> {
        info!("Starting BLE manager");

        track_radio(&self.event_bus);

        // Mirror arena FIGHT state onto the bag's fight-mode characteristic. The bus follower only
        // records the wish; a separate writer task does the (bounded) GATT write, so a slow bag
        // can never stall the follower or lag its bus subscription.
        let manager = self.clone_for_task();
        tokio::spawn(async move {
            loop {
                manager.fight_notify.notified().await;
                manager.sync_fight_mode().await;
            }
        });
        let manager = self.clone_for_task();
        let mut rx = self.event_bus.subscribe_named("ble");
        tokio::spawn(async move {
            loop {
                match rx.recv().await {
                    Some(Event::StateChanged { to, .. }) => {
                        let fight = to == ArenaState::Fight;
                        if manager.fight_wanted.swap(fight, Ordering::SeqCst) != fight {
                            manager.fight_notify.notify_one();
                        }
                    }
                    None => break,
                    _ => {}
                }
            }
        });

        if self.config.read().await.auto_connect {
            let manager = self.clone_for_task();
            tokio::spawn(async move {
                manager.auto_connect_loop().await;
            });
        }

        Ok(())
    }

    /// Auto-connect loop with retry logic
    async fn auto_connect_loop(&self) {
        loop {
            if self.shutting_down.load(Ordering::SeqCst) {
                return;
            }
            if *self.connected.read().await {
                if self.link_is_up().await {
                    // Idle bag sends nothing; keep health `last_seen` fresh.
                    self.event_bus.publish(Event::BleAlive);
                } else {
                    self.mark_disconnected("link lost").await;
                }
            }
            if !*self.connected.read().await && !RADIO.discovery_allowed() {
                debug!("ble: session in progress, not scanning for the bag");
            } else if !*self.connected.read().await {
                info!("Attempting to connect to punching bag...");
                match self.connect().await {
                    Ok(()) => {
                        info!("Successfully connected to punching bag");
                        // Bag powers up with fight mode off; match current arena state.
                        self.sync_fight_mode().await;
                        // Start listening for notifications
                        if let Err(e) = self.start_notifications().await {
                            error!("Failed to start notifications: {}", e);
                            self.event_bus.publish(Event::BleConnectionError {
                                error: format!("notifications: {e}"),
                            });
                            // A link without a listener counts no punches: drop it and reconnect.
                            self.mark_disconnected("notifications failed").await;
                        }
                    }
                    Err(e) => {
                        warn!("Failed to connect to punching bag: {}", e);
                        self.event_bus.publish(Event::BleConnectionError {
                            error: format!("{e:#}"),
                        });
                        self.check_adapter_dead(&e);
                    }
                }
            }

            let retry_interval = self.config.read().await.retry_interval_sec;
            sleep(Duration::from_secs(retry_interval)).await;
        }
    }

    /// Exit for a systemd restart when the adapter has been unusable for [`ADAPTER_DEAD_AFTER`]
    /// after working earlier in this process. Does nothing for a bag that is merely absent.
    fn check_adapter_dead(&self, e: &anyhow::Error) {
        if e.downcast_ref::<AdapterUnavailable>().is_none() {
            return;
        }
        let dead = self.adapter_watch.lock().unwrap().failed(std::time::Instant::now(), ADAPTER_DEAD_AFTER);
        if dead {
            error!(
                "ble: the Bluetooth adapter has been unusable for {} s ({e:#}); exiting so systemd restarts the brain",
                ADAPTER_DEAD_AFTER.as_secs()
            );
            std::process::exit(1);
        }
    }

    /// Resolve the configured adapter (default: first).
    async fn pick_adapter(&self, manager: &Manager) -> Result<Adapter> {
        let adapters = bounded("list adapters", SCAN_CALL_TIMEOUT, manager.adapters()).await?;
        let mut names = Vec::with_capacity(adapters.len());
        for a in &adapters {
            names.push(
                bounded("adapter info", ADAPTER_INFO_TIMEOUT, a.adapter_info()).await.unwrap_or_else(|_| "unknown".into()),
            );
        }
        let wanted = self.config.read().await.adapter.clone();
        let idx = select_adapter(&names, wanted.as_deref()).map_err(anyhow::Error::msg)?;
        info!("Using Bluetooth adapter: {}", names[idx]);
        Ok(adapters.into_iter().nth(idx).expect("index validated"))
    }

    /// Connect to the punching bag. Every btleplug call is bounded; ADAPTER_LOCK covers only the
    /// scan and the connect/discover phase, not the property reads and parameter writes after it.
    async fn connect(&self) -> Result<()> {
        let scan_timeout = self.config.read().await.scan_timeout_sec;
        let (manager, adapter, peripheral) = {
            let _adapter_guard = ADAPTER_LOCK.lock().await;
            let phase = async {
                let adapter_phase = async {
                    let manager = shared_manager().await?;
                    let adapter = self.pick_adapter(&manager).await?;

                    info!("Starting BLE scan...");
                    bounded("start scan", SCAN_CALL_TIMEOUT, adapter.start_scan(ScanFilter::default()))
                        .await
                        .context("Failed to start scan")?;

                    sleep(Duration::from_secs(scan_timeout)).await;
                    let _ = bounded("stop scan", SCAN_CALL_TIMEOUT, adapter.stop_scan()).await;

                    let peripherals =
                        bounded("list peripherals", SCAN_CALL_TIMEOUT, adapter.peripherals()).await?;
                    Ok::<_, anyhow::Error>((manager, adapter, peripherals))
                }
                .await
                .map_err(|e| anyhow::Error::new(AdapterUnavailable(format!("{e:#}"))))?;
                let (manager, adapter, peripherals) = adapter_phase;
                // A completed scan shows the adapter works, whether or not the bag is there.
                self.adapter_watch.lock().unwrap().ok();
                info!("Found {} peripherals", peripherals.len());

                // Find device matching name patterns
                let peripheral = self.find_matching_peripheral(&peripherals).await?;

                bounded("connect", CONNECT_TIMEOUT, peripheral.connect())
                    .await
                    .context("Failed to connect to device")?;
                bounded("discover services", DISCOVER_TIMEOUT, peripheral.discover_services())
                    .await
                    .context("Failed to discover services")?;
                Ok::<_, anyhow::Error>((manager, adapter, peripheral))
            };
            let budget = Duration::from_secs(scan_timeout) + CONNECT_PHASE_SLACK;
            match tokio::time::timeout(budget, phase).await {
                Ok(r) => r?,
                Err(_) => {
                    return Err(anyhow::Error::new(AdapterUnavailable(format!(
                        "scan/connect phase overran {} s (a bluetooth call is hung)",
                        budget.as_secs()
                    ))))
                }
            }
        };

        let props = bounded("read properties", GATT_TIMEOUT, peripheral.properties()).await?;
        let device_name = props
            .as_ref()
            .and_then(|p| p.local_name.clone())
            .unwrap_or_else(|| "Unknown".to_string());
        let address = props
            .as_ref()
            .map(|p| p.address.to_string())
            .unwrap_or_else(|| "Unknown".to_string());

        *self.peripheral.write().await = Some(peripheral);
        *self.keepalive.write().await = Some((manager, adapter));
        *self.connected.write().await = true;

        self.event_bus.publish(Event::BleDeviceConnected {
            device_name: device_name.clone(),
            address,
        });

        // Set initial parameters; copy them out so the config lock is not held across the writes.
        let (alpha, threshold) = {
            let config = self.config.read().await;
            (config.alpha, config.threshold)
        };
        self.set_alpha(alpha).await?;
        self.set_threshold(threshold).await?;
        self.read_battery().await;

        Ok(())
    }

    /// Find a peripheral matching the configured name patterns
    async fn find_matching_peripheral(&self, peripherals: &[Peripheral]) -> Result<Peripheral> {
        for peripheral in peripherals {
            if let Ok(Ok(Some(properties))) = tokio::time::timeout(GATT_TIMEOUT, peripheral.properties()).await {
                if let Some(name) = properties.local_name {
                    let name_lower = name.to_lowercase();
                    let config = self.config.read().await;
                    for pattern in &config.device_name_patterns {
                        if name_lower.contains(&pattern.to_lowercase()) {
                            info!("Found matching device: {}", name);
                            return Ok(peripheral.clone());
                        }
                    }
                }
            }
        }

        Err(anyhow::anyhow!(
            "No device found matching patterns: {:?}",
            self.config.read().await.device_name_patterns
        ))
    }

    /// Explicitly scan for devices and return found punching bags
    pub async fn scan_for_devices(&self) -> Result<Vec<(String, String)>> {
        let _adapter_guard = ADAPTER_LOCK.lock().await;
        let manager = shared_manager().await?;
        let adapter = self.pick_adapter(&manager).await?;

        bounded("start scan", SCAN_CALL_TIMEOUT, adapter.start_scan(ScanFilter::default())).await?;
        sleep(Duration::from_secs(5)).await;
        let _ = bounded("stop scan", SCAN_CALL_TIMEOUT, adapter.stop_scan()).await;

        let peripherals = bounded("list peripherals", SCAN_CALL_TIMEOUT, adapter.peripherals()).await?;
        let mut found = Vec::new();
        
        for peripheral in peripherals {
            if let Ok(Ok(Some(properties))) = tokio::time::timeout(GATT_TIMEOUT, peripheral.properties()).await {
                if let Some(name) = properties.local_name {
                    let name_lower = name.to_lowercase();
                    let config = self.config.read().await;
                    for pattern in &config.device_name_patterns {
                        if name_lower.contains(&pattern.to_lowercase()) {
                            found.push((name, properties.address.to_string()));
                            break;
                        }
                    }
                }
            }
        }
        
        Ok(found)
    }

    /// Start listening for acceleration notifications
    async fn start_notifications(&self) -> Result<()> {
        let peripheral = self.current_peripheral().await?;

        // Find acceleration characteristic
        let accel_char = peripheral
            .characteristics()
            .into_iter()
            .find(|c| c.uuid == ACCELERATION_UUID)
            .context("Acceleration characteristic not found")?;

        // Subscribe to notifications
        bounded("subscribe", GATT_TIMEOUT, peripheral.subscribe(&accel_char)).await?;

        // Spawn notification handler
        let event_bus = self.event_bus.clone();
        let manager = self.clone_for_task();
        let peripheral_clone = peripheral.clone();
        let accel_char_clone = accel_char.clone();
        let mut punch_gate = PunchGate::new(Duration::from_millis(self.config.read().await.punch_refractory_ms));

        let handle = tokio::spawn(async move {
            let mut notification_stream =
                match bounded("notification stream", NOTIFY_STREAM_TIMEOUT, peripheral_clone.notifications()).await {
                    Ok(stream) => stream,
                    Err(e) => {
                        error!("Failed to get notification stream: {e:#}");
                        event_bus.publish(Event::BleConnectionError {
                            error: format!("notification stream: {e:#}"),
                        });
                        // Connected but deaf would never recover: drop the link so the loop reconnects.
                        manager.mark_disconnected("notification stream unavailable").await;
                        return;
                    }
                };

            loop {
                use futures::StreamExt;
                match notification_stream.next().await {
                    Some(data) => {
                        if data.uuid == accel_char_clone.uuid {
                            Self::handle_acceleration_data(&event_bus, &data.value, &mut punch_gate);
                        } else if data.uuid == BATTERY_LEVEL_UUID {
                            if let Some(percent) = parse_battery(&data.value) {
                                manager.report_battery(percent);
                            }
                        }
                    }
                    None => {
                        warn!("Notification stream ended");
                        manager.mark_disconnected("notification stream ended").await;
                        break;
                    }
                }
            }
        });
        self.replace_notify_task(Some(handle));

        Ok(())
    }

    /// Publish a bag battery reading, and log it when it moved enough to matter
    /// (see [`battery_log_level`]) so a discharge curve survives in the logs.
    fn report_battery(&self, percent: u8) {
        let prev = self.battery_logged.load(Ordering::Relaxed);
        let prev = (prev != NO_BATTERY).then_some(prev);
        match battery_log_level(prev, percent) {
            Some(BatteryLog::Warn) => {
                warn!(battery_pct = percent, "punching bag battery low: {percent}%");
                self.battery_logged.store(percent, Ordering::Relaxed);
            }
            Some(BatteryLog::Info) => {
                info!(battery_pct = percent, "punching bag battery: {percent}%");
                self.battery_logged.store(percent, Ordering::Relaxed);
            }
            None => {}
        }
        self.event_bus.publish(Event::BleBattery { percent });
    }

    /// Read the bag battery once and publish it. Best effort: old firmware has no battery service.
    async fn read_battery(&self) {
        let Ok(peripheral) = self.current_peripheral().await else { return };
        let Some(ch) = peripheral.characteristics().into_iter().find(|c| c.uuid == BATTERY_LEVEL_UUID) else {
            debug!("bag has no battery service (old firmware?)");
            return;
        };
        match bounded("read battery", GATT_TIMEOUT, peripheral.read(&ch)).await {
            Ok(v) => {
                if let Some(percent) = parse_battery(&v) {
                    self.report_battery(percent);
                }
            }
            Err(e) => debug!("battery read failed: {e:#}"),
        }
        if let Err(e) = bounded("subscribe battery", GATT_TIMEOUT, peripheral.subscribe(&ch)).await {
            debug!("battery subscribe failed: {e:#}");
        }
    }

    /// Install (or clear) the notification listener, aborting any previous one.
    fn replace_notify_task(&self, new: Option<tokio::task::JoinHandle<()>>) {
        let old = std::mem::replace(&mut *self.notify_task.lock().unwrap(), new);
        if let Some(old) = old {
            old.abort();
        }
    }

    /// Handle incoming acceleration data. The firmware sends gravity-free
    /// acceleration (m/s^2) only while above its threshold, about every 100 ms,
    /// so one hit arrives as a burst of samples; `gate` folds a burst into one punch.
    fn handle_acceleration_data(event_bus: &SharedEventBus, data: &[u8], gate: &mut PunchGate) {
        let Some((x, y, z, magnitude)) = parse_acceleration(data) else {
            debug!("Ignoring acceleration payload of {} bytes", data.len());
            return;
        };
        debug!("Acceleration: x={:.2}, y={:.2}, z={:.2}, mag={:.2}", x, y, z, magnitude);
        if magnitude > 1.0 && gate.accept(std::time::Instant::now()) {
            let power = (magnitude * 10.0).min(100.0); // Scale to 0-100
            event_bus.publish(Event::punch_detected(power, x, y, z));
        }
    }

    /// Set the alpha parameter (smoothing factor)
    pub async fn set_alpha(&self, alpha: f32) -> Result<()> {
        self.write_char(ALPHA_UUID, "alpha", &alpha.to_le_bytes()).await?;
        info!("Set alpha to {}", alpha);
        Ok(())
    }

    /// Set the threshold parameter
    pub async fn set_threshold(&self, threshold: f32) -> Result<()> {
        self.write_char(THRESHOLD_UUID, "threshold", &threshold.to_le_bytes()).await?;
        info!("Set threshold to {}", threshold);
        Ok(())
    }

    /// Update parameters dynamically
    pub async fn update_parameters(&self, alpha: f32, threshold: f32) -> Result<()> {
        {
            let mut config = self.config.write().await;
            config.alpha = alpha;
            config.threshold = threshold;
        }

        if *self.connected.read().await {
            self.set_alpha(alpha).await?;
            self.set_threshold(threshold).await?;
        }

        info!("BLE parameters updated: alpha={:.2}, threshold={:.2}", alpha, threshold);
        Ok(())
    }

    /// Get current config
    pub fn config(&self) -> Arc<RwLock<BleConfig>> {
        self.config.clone()
    }

    /// Whether the BLE link to the stored peripheral is still up.
    ///
    /// btleplug calls on a dead link can hang forever (observed on macOS after
    /// the bag reset: `is_connected()` never returned, freezing the reconnect
    /// loop), so the whole probe is bounded: a hang counts as "down".
    async fn link_is_up(&self) -> bool {
        let Some(p) = self.peripheral.read().await.clone() else {
            return false;
        };
        let probe = async {
            if !p.is_connected().await.unwrap_or(false) {
                return false;
            }
            let Some(ch) = p.characteristics().into_iter().find(|c| c.uuid == FIGHT_MODE_UUID)
            else {
                return false;
            };
            p.read(&ch).await.is_ok()
        };
        tokio::time::timeout(Duration::from_secs(3), probe).await.unwrap_or(false)
    }

    /// Release the bag on process exit.
    ///
    /// bluetoothd keeps a connection alive after its owner dies, and a connected
    /// bag stops advertising, so nothing could find it until a manual
    /// `bluetoothctl disconnect`. Bounded so a wedged stack cannot block exit.
    pub async fn shutdown(&self) {
        self.shutting_down.store(true, Ordering::SeqCst);
        let peripheral = self.peripheral.read().await.clone();
        if let Some(p) = peripheral {
            match tokio::time::timeout(DISCONNECT_TIMEOUT, p.disconnect()).await {
                Ok(Ok(())) => info!("Disconnected from punching bag"),
                Ok(Err(e)) => warn!("Failed to disconnect from punching bag: {e}"),
                Err(_) => warn!("Timed out disconnecting from punching bag"),
            }
        }
        self.mark_disconnected("shutdown").await;
    }

    /// Clear connection state so the auto-connect loop reconnects, and
    /// announce the drop once.
    async fn mark_disconnected(&self, reason: &str) {
        let was_connected = std::mem::replace(&mut *self.connected.write().await, false);
        *self.peripheral.write().await = None;
        *self.keepalive.write().await = None;
        if was_connected {
            self.event_bus.publish(Event::BleDeviceDisconnected {
                reason: reason.to_string(),
            });
        }
        // Last on purpose: if the listener itself called us, aborting only takes
        // effect at its next await point, after we have returned.
        self.replace_notify_task(None);
    }

    /// Push the desired fight mode to the bag if connected; log failures.
    async fn sync_fight_mode(&self) {
        if !*self.connected.read().await {
            return;
        }
        let want = self.fight_wanted.load(Ordering::SeqCst);
        if let Err(e) = self.set_fight_mode(want).await {
            warn!("Failed to set bag fight mode to {want}: {e:#}");
        }
    }

    /// Set fight mode
    pub async fn set_fight_mode(&self, enabled: bool) -> Result<()> {
        self.write_char(FIGHT_MODE_UUID, "fight mode", &[if enabled { 1u8 } else { 0u8 }]).await?;
        info!("Set fight mode to {}", enabled);
        Ok(())
    }

    /// The stored peripheral, cloned out so no lock is held while talking to it.
    async fn current_peripheral(&self) -> Result<Peripheral> {
        self.peripheral.read().await.clone().context("Not connected to device")
    }

    /// Bounded write-with-response to one of the bag's characteristics.
    async fn write_char(&self, uuid: Uuid, what: &str, bytes: &[u8]) -> Result<()> {
        let peripheral = self.current_peripheral().await?;
        let ch = peripheral
            .characteristics()
            .into_iter()
            .find(|c| c.uuid == uuid)
            .with_context(|| format!("{what} characteristic not found"))?;
        bounded(what, GATT_TIMEOUT, peripheral.write(&ch, bytes, WriteType::WithResponse)).await
    }

    /// Helper to clone for async tasks
    fn clone_for_task(&self) -> Self {
        Self {
            config: self.config.clone(),
            event_bus: self.event_bus.clone(),
            peripheral: self.peripheral.clone(),
            keepalive: self.keepalive.clone(),
            notify_task: self.notify_task.clone(),
            connected: self.connected.clone(),
            fight_wanted: self.fight_wanted.clone(),
            shutting_down: self.shutting_down.clone(),
            fight_notify: self.fight_notify.clone(),
            adapter_watch: self.adapter_watch.clone(),
            battery_logged: self.battery_logged.clone(),
        }
    }
}

/// How an adapter is attached, read from sysfs (the BlueZ info string is useless
/// for this: every adapter reports the same `usb:v1D6Bp0246...` root-hub id).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum AdapterHw {
    /// USB adapter with `(vendor id, product id)`.
    Usb(u16, u16),
    /// Anything else: UART/serdev combo chip, SDIO, virtual.
    Builtin,
}

impl AdapterHw {
    fn describe(self) -> String {
        match self {
            AdapterHw::Usb(v, p) => format!("usb {v:04x}:{p:04x}"),
            AdapterHw::Builtin => "builtin".into(),
        }
    }
}

/// Look up `hciN` in `/sys/class/bluetooth`. `None` when sysfs has no such
/// adapter (non-Linux, or a name we cannot map).
fn sysfs_adapter_hw(hci: &str) -> Option<AdapterHw> {
    let path = std::fs::canonicalize(std::path::Path::new("/sys/class/bluetooth").join(hci)).ok()?;
    let read_hex = |dir: &std::path::Path, f: &str| {
        u16::from_str_radix(std::fs::read_to_string(dir.join(f)).ok()?.trim(), 16).ok()
    };
    for dir in path.ancestors() {
        if let (Some(v), Some(p)) = (read_hex(dir, "idVendor"), read_hex(dir, "idProduct")) {
            return Some(AdapterHw::Usb(v, p));
        }
    }
    Some(AdapterHw::Builtin)
}

/// Pick an adapter from the names reported by BlueZ (`"hci0 (usb:...)"`).
/// `None` -> first. Digits-only -> index. Otherwise exact id (first token), then
/// a hardware selector, then case-insensitive substring. Errors list the
/// available adapters.
///
/// Hardware selectors survive `hciN` renumbering between boots (an onboard
/// UART radio and a USB dongle can enumerate in either order):
/// `usb` (first USB adapter), `usb:VVVV:PPPP` (hex ids, e.g. `usb:2357:0604`),
/// `builtin` (first non-USB adapter).
pub(crate) fn select_adapter(names: &[String], wanted: Option<&str>) -> std::result::Result<usize, String> {
    select_adapter_with(names, wanted, &|hci| sysfs_adapter_hw(hci))
}

pub(crate) fn select_adapter_with(
    names: &[String],
    wanted: Option<&str>,
    hw: &dyn Fn(&str) -> Option<AdapterHw>,
) -> std::result::Result<usize, String> {
    let hw_of = |n: &String| n.split_whitespace().next().and_then(hw);
    let list = || {
        if names.is_empty() { "none".to_string() } else {
            names
                .iter()
                .enumerate()
                .map(|(i, n)| match hw_of(n) {
                    Some(h) => format!("{i}: {n} [{}]", h.describe()),
                    None => format!("{i}: {n}"),
                })
                .collect::<Vec<_>>()
                .join(", ")
        }
    };
    let Some(w) = wanted.map(str::trim).filter(|w| !w.is_empty()) else {
        return if names.is_empty() { Err("No Bluetooth adapter found".into()) } else { Ok(0) };
    };
    let lw = w.to_lowercase();
    if let Ok(i) = w.parse::<usize>() {
        if i < names.len() { return Ok(i); }
    } else if let Some(i) = names.iter().position(|n| n.split_whitespace().next() == Some(w)) {
        return Ok(i);
    } else if lw == "usb" || lw.starts_with("usb:") || lw == "builtin" {
        let matches = |h: AdapterHw| match (lw.as_str(), h) {
            ("usb", AdapterHw::Usb(..)) | ("builtin", AdapterHw::Builtin) => true,
            (sel, AdapterHw::Usb(v, p)) if sel.starts_with("usb:") => {
                let id: Vec<&str> = sel[4..].split(':').collect();
                id.len() == 2
                    && u16::from_str_radix(id[0], 16) == Ok(v)
                    && u16::from_str_radix(id[1], 16) == Ok(p)
            }
            _ => false,
        };
        if let Some(i) = names.iter().position(|n| hw_of(n).is_some_and(matches)) {
            return Ok(i);
        }
    } else if let Some(i) = names.iter().position(|n| n.to_lowercase().contains(&lw)) {
        return Ok(i);
    }
    Err(format!("Configured Bluetooth adapter '{w}' not found; available: {}", list()))
}

// SAFETY: BleManager is always wrapped in Arc and access is synchronized
unsafe impl Send for BleManager {}
unsafe impl Sync for BleManager {}


#[cfg(test)]
mod adapter_tests {
    use super::{select_adapter, select_adapter_with, AdapterHw};

    fn names() -> Vec<String> {
        vec!["hci0 (usb:v1D6Bp0246d0540)".into(), "hci1 (usb:v0A12p0001d8891)".into()]
    }

    #[test]
    fn default_is_first() {
        assert_eq!(select_adapter(&names(), None), Ok(0));
        assert_eq!(select_adapter(&names(), Some("  ")), Ok(0));
    }

    #[test]
    fn by_id_index_and_substring() {
        assert_eq!(select_adapter(&names(), Some("hci1")), Ok(1));
        assert_eq!(select_adapter(&names(), Some("1")), Ok(1));
        assert_eq!(select_adapter(&names(), Some("0A12")), Ok(1));
    }

    fn hw(hci: &str) -> Option<AdapterHw> {
        match hci {
            "hci0" => Some(AdapterHw::Builtin),
            "hci1" => Some(AdapterHw::Usb(0x2357, 0x0604)),
            _ => None,
        }
    }

    #[test]
    fn by_hardware_survives_renumbering() {
        let n = names();
        assert_eq!(select_adapter_with(&n, Some("usb"), &hw), Ok(1));
        assert_eq!(select_adapter_with(&n, Some("usb:2357:0604"), &hw), Ok(1));
        assert_eq!(select_adapter_with(&n, Some("USB:2357:0604"), &hw), Ok(1));
        assert_eq!(select_adapter_with(&n, Some("builtin"), &hw), Ok(0));
        // dongle enumerated first this boot: same config, right adapter
        let swapped = vec!["hci0 (x)".to_string(), "hci1 (x)".to_string()];
        let swapped_hw = |h: &str| match h {
            "hci0" => Some(AdapterHw::Usb(0x2357, 0x0604)),
            "hci1" => Some(AdapterHw::Builtin),
            _ => None,
        };
        assert_eq!(select_adapter_with(&swapped, Some("usb:2357:0604"), &swapped_hw), Ok(0));
        assert_eq!(select_adapter_with(&swapped, Some("builtin"), &swapped_hw), Ok(1));
    }

    #[test]
    fn hardware_selector_misses_are_errors_with_hw_listed() {
        let n = names();
        let e = select_adapter_with(&n, Some("usb:dead:beef"), &hw).unwrap_err();
        assert!(e.contains("usb:dead:beef") && e.contains("[builtin]") && e.contains("[usb 2357:0604]"), "{e}");
        assert!(select_adapter_with(&n, Some("usb:2357"), &hw).is_err());
        // no sysfs info (non-Linux): hardware selectors cannot match
        assert!(select_adapter_with(&n, Some("usb"), &|_| None).is_err());
    }

    #[test]
    fn missing_lists_available() {
        let e = select_adapter(&names(), Some("hci7")).unwrap_err();
        assert!(e.contains("hci7") && e.contains("0: hci0") && e.contains("1: hci1"), "{e}");
        assert!(select_adapter(&names(), Some("5")).is_err());
        assert!(select_adapter(&[], None).is_err());
    }
}

/// Parse an acceleration notification: 12 bytes = x,y,z f32, 4 bytes = magnitude f32.
fn parse_acceleration(data: &[u8]) -> Option<(f32, f32, f32, f32)> {
    let f = |i: usize| f32::from_le_bytes([data[i], data[i + 1], data[i + 2], data[i + 3]]);
    match data.len() {
        12 => {
            let (x, y, z) = (f(0), f(4), f(8));
            Some((x, y, z, (x * x + y * y + z * z).sqrt()))
        }
        4 => Some((0.0, 0.0, f(0), f(0))),
        _ => None,
    }
}

/// Counts one punch per burst: a sample is a new punch only if the last punch
/// was at least `refractory` ago.
struct PunchGate {
    refractory: Duration,
    last_punch: Option<std::time::Instant>,
}

impl PunchGate {
    fn new(refractory: Duration) -> Self {
        Self { refractory, last_punch: None }
    }

    fn accept(&mut self, now: std::time::Instant) -> bool {
        if self.last_punch.is_some_and(|t| now.duration_since(t) < self.refractory) {
            return false;
        }
        self.last_punch = Some(now);
        true
    }
}

#[cfg(test)]
mod tests {
    #[tokio::test]
    async fn bounded_turns_a_hang_into_an_error_naming_the_call() {
        let r: Result<()> = bounded("write alpha", Duration::from_millis(20), async {
            std::future::pending::<std::result::Result<(), std::io::Error>>().await
        })
        .await;
        let msg = format!("{:#}", r.unwrap_err());
        assert!(msg.contains("write alpha") && msg.contains("timed out"), "{msg}");
        let ok = bounded("x", Duration::from_secs(1), async { Ok::<_, std::io::Error>(7) }).await.unwrap();
        assert_eq!(ok, 7);
        let e = bounded::<(), _, _>("y", Duration::from_secs(1), async { Err(std::io::Error::other("boom")) })
            .await
            .unwrap_err();
        assert!(format!("{e:#}").contains("boom"));
    }

    /// A `Manager::new()` that never answers (D-Bus wedged) is bounded, leaves the slot empty, and
    /// does not count as a created session.
    #[tokio::test(start_paused = true)]
    async fn a_hung_session_open_times_out_and_leaves_the_slot_empty() {
        static COUNT: AtomicUsize = AtomicUsize::new(0);
        let mut slot: SharedSlot<u32> = SharedSlot::new(&COUNT);
        let r = slot
            .get_or_create(|| bounded("open bluetooth session", SESSION_OPEN_TIMEOUT, std::future::pending::<std::result::Result<u32, std::io::Error>>()))
            .await;
        let msg = format!("{:#}", r.unwrap_err());
        assert!(msg.contains("open bluetooth session") && msg.contains("timed out"), "{msg}");
        assert_eq!(COUNT.load(Ordering::SeqCst), 0);
        assert!(slot.slot.is_none());
    }

    /// Verification edge: a hang is followed by a fast refusal (the re-create guard spaces retries
    /// by 60 s of wall time), never by a second hang; the slot stays empty and counts nothing.
    /// (The guard uses std::time::Instant, so paused tokio time cannot skip it: tested as is.)
    #[tokio::test(start_paused = true)]
    async fn after_a_session_hang_the_next_attempt_is_refused_fast_not_hung_again() {
        static COUNT: AtomicUsize = AtomicUsize::new(0);
        let mut slot: SharedSlot<u32> = SharedSlot::new(&COUNT);
        let t = tokio::time::Instant::now();
        let r = slot
            .get_or_create(|| bounded("open bluetooth session", SESSION_OPEN_TIMEOUT, std::future::pending::<std::result::Result<u32, std::io::Error>>()))
            .await;
        assert!(format!("{:#}", r.unwrap_err()).contains("timed out"));
        assert_eq!(t.elapsed(), SESSION_OPEN_TIMEOUT, "bounded to exactly the session timeout");
        for _ in 0..3 {
            let t = tokio::time::Instant::now();
            let again = slot
                .get_or_create(|| bounded("open bluetooth session", SESSION_OPEN_TIMEOUT, std::future::pending::<std::result::Result<u32, std::io::Error>>()))
                .await;
            assert!(format!("{:#}", again.unwrap_err()).contains("re-created recently"));
            assert_eq!(t.elapsed(), Duration::ZERO, "refused without waiting");
        }
        assert_eq!(COUNT.load(Ordering::SeqCst), 0);
        assert!(slot.slot.is_none());
    }

    /// Verification edge: the adapter list or adapter info hanging is an error, not a hang, and a
    /// fast empty answer is told apart from a timeout only by the message.
    #[tokio::test(start_paused = true)]
    async fn hung_adapter_list_and_info_calls_time_out() {
        let t = tokio::time::Instant::now();
        let r: Result<Vec<u8>> =
            bounded("list adapters", SCAN_CALL_TIMEOUT, std::future::pending::<std::result::Result<Vec<u8>, std::io::Error>>()).await;
        assert!(format!("{:#}", r.unwrap_err()).contains("list adapters timed out"));
        let r: Result<String> =
            bounded("adapter info", ADAPTER_INFO_TIMEOUT, std::future::pending::<std::result::Result<String, std::io::Error>>()).await;
        assert!(format!("{:#}", r.unwrap_err()).contains("adapter info timed out"));
        assert_eq!(t.elapsed(), SCAN_CALL_TIMEOUT + ADAPTER_INFO_TIMEOUT);
    }

    /// Verification edge: the whole scan/connect budget is longer than the sum of its bounded
    /// calls at the default scan time, so the net only fires when something unbounded hangs (one adapter, as on the Pi).
    #[test]
    fn connect_phase_net_is_longer_than_the_sum_of_its_bounded_calls() {
        let scan = 5u64; // config.yaml ble.scan_timeout_sec
        let worst_calls = SESSION_OPEN_TIMEOUT.as_secs() + SCAN_CALL_TIMEOUT.as_secs() + ADAPTER_INFO_TIMEOUT.as_secs() /* one adapter */
            + SCAN_CALL_TIMEOUT.as_secs() * 3 + CONNECT_TIMEOUT.as_secs() + DISCOVER_TIMEOUT.as_secs();
        assert!(scan + CONNECT_PHASE_SLACK.as_secs() > scan + worst_calls, "net {} vs calls {}", CONNECT_PHASE_SLACK.as_secs(), worst_calls);
    }

    /// Verification edge: failures that are separated by a success never add up to "dead", and a
    /// gap in attempts (the radio gate closed for a session) followed by one more failure is
    /// counted from the first failure of the unbroken run.
    #[test]
    fn adapter_watch_intermittent_failures_never_add_up() {
        let t0 = std::time::Instant::now();
        let dead = Duration::from_secs(600);
        let mut w = AdapterWatch::default();
        w.ok();
        for i in 0..100u64 {
            assert!(!w.failed(t0 + Duration::from_secs(i * 300), dead));
            w.ok();
        }
    }

    #[test]
    fn adapter_watch_asks_for_a_restart_only_after_it_worked_and_then_stayed_dead() {
        let t0 = std::time::Instant::now();
        let dead = Duration::from_secs(600);
        let mut never = AdapterWatch::default();
        assert!(!never.failed(t0, dead));
        assert!(!never.failed(t0 + Duration::from_secs(7200), dead), "never worked: a restart cannot help, no loop");

        let mut w = AdapterWatch::default();
        w.ok();
        assert!(!w.failed(t0, dead));
        assert!(!w.failed(t0 + Duration::from_secs(599), dead), "short outage");
        w.ok(); // recovered: the clock restarts
        assert!(!w.failed(t0 + Duration::from_secs(700), dead));
        assert!(!w.failed(t0 + Duration::from_secs(1299), dead));
        assert!(w.failed(t0 + Duration::from_secs(1300), dead), "10 minutes of failures after it worked");
    }

    #[test]
    fn adapter_unavailable_is_recognised_through_anyhow() {
        let e = anyhow::Error::new(AdapterUnavailable("no adapter".into()));
        assert!(e.downcast_ref::<AdapterUnavailable>().is_some());
        assert!(anyhow::anyhow!("No device found matching patterns").downcast_ref::<AdapterUnavailable>().is_none());
    }

    #[test]
    fn radio_gate_closes_for_shout_fight_and_cooldown_only() {
        let g = RadioGate::new();
        let go = |to: ArenaState| g.observe(&Event::state_changed(ArenaState::Off, to));
        assert!(g.discovery_allowed());
        for (to, open) in [(ArenaState::Shout, false), (ArenaState::Fight, false), (ArenaState::Cooldown, false), (ArenaState::Standby, true), (ArenaState::Fight, false), (ArenaState::Off, true)] {
            go(to);
            assert_eq!(g.discovery_allowed(), open, "after {to}");
        }
    }

    use super::*;
    use crate::core::EventBus;

    #[tokio::test]
    async fn shared_slot_creates_once_across_many_calls() {
        static COUNT: AtomicUsize = AtomicUsize::new(0);
        let mut slot: SharedSlot<u32> = SharedSlot::new(&COUNT);
        for _ in 0..100 {
            let v = slot.get_or_create(|| async { Ok(7u32) }).await.unwrap();
            assert_eq!(v, 7);
        }
        assert_eq!(COUNT.load(Ordering::SeqCst), 1, "a leak-per-iteration regression would show >1");
    }

    #[tokio::test]
    async fn shared_slot_recreate_is_rate_limited_and_capped() {
        static COUNT: AtomicUsize = AtomicUsize::new(0);
        let mut slot: SharedSlot<u32> = SharedSlot::new(&COUNT);
        slot.get_or_create(|| async { Ok(1u32) }).await.unwrap();
        slot.invalidate();
        assert!(slot.get_or_create(|| async { Ok(2u32) }).await.is_err(), "immediate re-create refused");
        assert_eq!(COUNT.load(Ordering::SeqCst), 1);
        static CAPPED: AtomicUsize = AtomicUsize::new(SESSION_MAX_TOTAL);
        let mut capped: SharedSlot<u32> = SharedSlot::new(&CAPPED);
        assert!(capped.get_or_create(|| async { Ok(1u32) }).await.is_err());
    }

    #[test]
    fn detects_dbus_connection_limit_error() {
        assert!(is_connection_limit_error(
            "D-Bus error: The maximum number of active connections for UID 1001 has been reached"
        ));
        assert!(!is_connection_limit_error("No Bluetooth adapters found"));
    }

    #[test]
    fn parses_both_payload_shapes() {
        let mag = 3.5f32.to_le_bytes();
        assert_eq!(parse_acceleration(&mag), Some((0.0, 0.0, 3.5, 3.5)));
        let xyz: Vec<u8> = [3.0f32, 4.0, 0.0].iter().flat_map(|v| v.to_le_bytes()).collect();
        assert_eq!(parse_acceleration(&xyz), Some((3.0, 4.0, 0.0, 5.0)));
        assert_eq!(parse_acceleration(&[0u8; 7]), None);
    }

    #[test]
    fn gate_folds_a_burst_into_one_punch() {
        let t0 = std::time::Instant::now();
        let ms = |n| t0 + Duration::from_millis(n);
        let mut gate = PunchGate::new(Duration::from_millis(350));
        // One hit: samples every 100 ms while the bag swings.
        let hits: Vec<bool> = [0, 100, 200, 300].iter().map(|&n| gate.accept(ms(n))).collect();
        assert_eq!(hits, vec![true, false, false, false]);
        // A second hit after the window counts.
        assert!(gate.accept(ms(400)));
    }

    #[tokio::test]
    async fn burst_of_samples_publishes_one_punch() {
        let bus: SharedEventBus = Arc::new(EventBus::new(100));
        let mut rx = bus.subscribe();
        let mut gate = PunchGate::new(Duration::from_secs(10));
        for _ in 0..4 {
            BleManager::handle_acceleration_data(&bus, &6.0f32.to_le_bytes(), &mut gate);
        }
        // Below 1.0 never counts.
        BleManager::handle_acceleration_data(&bus, &0.5f32.to_le_bytes(), &mut PunchGate::new(Duration::ZERO));
        let mut punches = 0;
        while let Some(ev) = rx.try_recv() {
            if let Event::PunchDetected { power, .. } = ev {
                assert_eq!(power, 60.0);
                punches += 1;
            }
        }
        assert_eq!(punches, 1);
    }
}

/// Battery Level payload: one byte, percent. Anything else is ignored.
fn parse_battery(data: &[u8]) -> Option<u8> {
    match data {
        [p] if *p <= 100 => Some(*p),
        _ => None,
    }
}

/// Sentinel for "no battery reading logged yet".
const NO_BATTERY: u8 = u8::MAX;
/// The bag reports a voltage-derived percent every 30 s that jitters by a point;
/// only log a change of at least this much.
const BATTERY_LOG_STEP: u8 = 2;
/// At or below this percent the log line is a warning.
const BATTERY_LOW_PCT: u8 = 20;

#[derive(Debug, PartialEq, Eq)]
enum BatteryLog {
    Info,
    Warn,
}

/// Whether a battery reading should be logged, given the last logged one.
fn battery_log_level(prev: Option<u8>, percent: u8) -> Option<BatteryLog> {
    let moved = prev.is_none_or(|p| p.abs_diff(percent) >= BATTERY_LOG_STEP);
    if !moved {
        return None;
    }
    Some(if percent <= BATTERY_LOW_PCT { BatteryLog::Warn } else { BatteryLog::Info })
}

#[cfg(test)]
mod battery_tests {
    use super::{battery_log_level, parse_battery, BatteryLog};

    #[test]
    fn logs_first_reading_and_steps_of_two() {
        assert_eq!(battery_log_level(None, 90), Some(BatteryLog::Info));
        assert_eq!(battery_log_level(Some(90), 89), None, "1-point jitter is not logged");
        assert_eq!(battery_log_level(Some(90), 91), None);
        assert_eq!(battery_log_level(Some(90), 88), Some(BatteryLog::Info));
        assert_eq!(battery_log_level(Some(40), 100), Some(BatteryLog::Info), "fresh cell after a swap");
    }

    #[test]
    fn warns_when_low() {
        assert_eq!(battery_log_level(None, 20), Some(BatteryLog::Warn));
        assert_eq!(battery_log_level(Some(22), 20), Some(BatteryLog::Warn));
        assert_eq!(battery_log_level(Some(20), 19), None);
        assert_eq!(battery_log_level(Some(12), 5), Some(BatteryLog::Warn));
    }

    #[test]
    fn parses_one_byte_percent_only() {
        assert_eq!(parse_battery(&[92]), Some(92));
        assert_eq!(parse_battery(&[101]), None);
        assert_eq!(parse_battery(&[]), None);
        assert_eq!(parse_battery(&[1, 2]), None);
    }
}
