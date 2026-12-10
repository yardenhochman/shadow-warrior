//! Wi-Fi station link: credentials, connection supervisor, UDP sockets.
//!
//! Settings come from flash (NVS namespace `station`: keys `ssid`, `pass`, `brain` = "ip:port"),
//! falling back to build-time env `STATION_WIFI_SSID`, `STATION_WIFI_PASS`, `STATION_BRAIN`, and can
//! be (re)written over BLE (`ble.rs`, a provisioning boot) through [`apply_update`]. With no SSID the station
//! boots into BLE provisioning instead (see `station_core::ble_policy`).
//!
//! Transport: one `station-proto` frame (`0x00 COBS 0x00`) per UDP datagram to the brain, and
//! command frames from the brain on UDP port [`CMD_PORT`]. Power save is off (modem sleep adds
//! 100+ ms of jitter). USB serial keeps working at the same time.

use std::net::{SocketAddr, UdpSocket};
use std::sync::atomic::{AtomicBool, AtomicI32, AtomicU16, AtomicU32, AtomicU8, Ordering};
use std::sync::Mutex;
use std::thread;
use std::time::{Duration, Instant};

use esp_idf_svc::eventloop::EspSystemEventLoop;
use esp_idf_svc::hal::modem::Modem;
use esp_idf_svc::nvs::{EspDefaultNvsPartition, EspNvs};
use esp_idf_svc::sys;
use esp_idf_svc::wifi::{AuthMethod, ClientConfiguration, Configuration, EspWifi};
use log::{info, warn};

/// Port on the station that receives command frames from the brain.
pub const CMD_PORT: u16 = 4211;
/// Default port on the brain when `brain` has no port.
pub const DEFAULT_BRAIN_PORT: u16 = 4210;

const CONNECT_TIMEOUT: Duration = Duration::from_secs(20);
const BACKOFF_MAX: Duration = Duration::from_secs(30);
const NVS_NS: &str = "station";

pub static UP: AtomicBool = AtomicBool::new(false);
pub static CONFIGURED: AtomicBool = AtomicBool::new(false);
/// `station_proto::provision::Link` as u8.
pub static LINK: AtomicU8 = AtomicU8::new(0);
/// IPv4 octets, big endian.
pub static IP: AtomicU32 = AtomicU32::new(0);
pub static RSSI: AtomicI32 = AtomicI32::new(0);
/// Frames should also go to the broadcast address (the brain is silent or unknown); see `station_core::discovery`.
pub static BCAST_ACTIVE: AtomicBool = AtomicBool::new(false);
/// UDP port of the brain, for the broadcast destination.
pub static BRAIN_PORT: AtomicU16 = AtomicU16::new(DEFAULT_BRAIN_PORT);
/// `now_ms()` of the last command datagram from anyone (0 = none yet; a real 0 ms is shifted to 1).
static LAST_CMD_MS: AtomicU32 = AtomicU32::new(0);
/// Source address of the last command datagram, taken by the supervisor to adopt a moved brain.
static COMMANDER: Mutex<Option<SocketAddr>> = Mutex::new(None);
/// Datagrams sent (each carries one or more batched frames) / frames inside them.
pub static UDP_SENT: AtomicU32 = AtomicU32::new(0);
pub static UDP_FRAMES: AtomicU32 = AtomicU32::new(0);
/// Datagrams whose send failed / frames inside them.
pub static UDP_DROPPED: AtomicU32 = AtomicU32::new(0);
pub static UDP_DROPPED_FRAMES: AtomicU32 = AtomicU32::new(0);
/// OS error code of the most recent failed UDP send (0 = none), shown in the net stats line.
pub static UDP_LAST_ERRNO: AtomicU32 = AtomicU32::new(0);
pub static CONNECTS: AtomicU32 = AtomicU32::new(0);

/// Wi-Fi power save in effect: 0 none, 1 min modem, 2 max modem, 255 unknown (Wi-Fi not started).
pub fn ps_mode() -> u8 {
    let mut t: sys::wifi_ps_type_t = 0;
    // SAFETY: valid out pointer; fails harmlessly before Wi-Fi init.
    if unsafe { sys::esp_wifi_get_ps(&mut t) } == sys::ESP_OK {
        t as u8
    } else {
        255
    }
}
/// Milliseconds timestamp of the last time the link was up (0 = never since boot).
pub static LAST_UP_MS: AtomicU32 = AtomicU32::new(0);

const LINK_CONNECTING: u8 = 1;
const LINK_UP: u8 = 2;
const LINK_FAILED: u8 = 3;

#[derive(Clone)]
pub struct NetCfg {
    pub ssid: String,
    pub pass: String,
    /// `None`: Wi-Fi joins but there is nobody to send frames to yet.
    pub brain: Option<SocketAddr>,
}

/// A settings write from BLE. An empty `brain` keeps the previous one.
pub struct Update {
    pub ssid: String,
    pub pass: String,
    pub brain: String,
}

fn parse_brain(s: &str) -> Option<SocketAddr> {
    let s = s.trim();
    if s.is_empty() {
        return None;
    }
    s.parse().ok().or_else(|| format!("{s}:{DEFAULT_BRAIN_PORT}").parse().ok())
}

/// NVS first, then build-time env. `None` when there is no SSID.
pub fn load_cfg(nvs: &EspDefaultNvsPartition) -> Option<NetCfg> {
    let mut ssid = option_env!("STATION_WIFI_SSID").unwrap_or("").to_string();
    let mut pass = option_env!("STATION_WIFI_PASS").unwrap_or("").to_string();
    let mut brain = option_env!("STATION_BRAIN").unwrap_or("").to_string();
    if let Ok(h) = EspNvs::new(nvs.clone(), NVS_NS, false) {
        let mut buf = [0u8; 96];
        for (key, dst) in [("ssid", &mut ssid), ("pass", &mut pass), ("brain", &mut brain)] {
            if let Ok(Some(v)) = h.get_str(key, &mut buf) {
                *dst = v.to_string();
            }
        }
    }
    if ssid.is_empty() {
        info!("net: no Wi-Fi SSID stored (NVS station/ssid or STATION_WIFI_SSID); waiting for BLE provisioning");
        return None;
    }
    let b = parse_brain(&brain);
    if b.is_none() {
        warn!("net: no valid brain address ({brain:?}); Wi-Fi will join but no frames are sent until one is set");
    }
    Some(NetCfg { ssid, pass, brain: b })
}

pub fn save_cfg(nvs: &EspDefaultNvsPartition, c: &NetCfg) {
    let r = EspNvs::new(nvs.clone(), NVS_NS, true).and_then(|h| {
        h.set_str("ssid", &c.ssid)?;
        h.set_str("pass", &c.pass)?;
        h.set_str("brain", &c.brain.map(|b| b.to_string()).unwrap_or_default())
    });
    match r {
        Ok(()) => info!("net: settings saved to flash (ssid {:?})", c.ssid),
        Err(e) => warn!("net: could not save settings: {e}"),
    }
}

/// Erase the stored settings (used by the BLE `ClearConfig` command, followed by a restart).
pub fn clear_cfg(nvs: &EspDefaultNvsPartition) {
    if let Ok(h) = EspNvs::new(nvs.clone(), NVS_NS, true) {
        for k in ["ssid", "pass", "brain"] {
            let _ = h.remove(k);
        }
    }
}

/// One-shot flag: the next boot is a provisioning boot. Read and cleared by [`take_prov_flag`].
pub fn set_prov_flag(nvs: &EspDefaultNvsPartition) {
    if let Ok(h) = EspNvs::new(nvs.clone(), NVS_NS, true) {
        let _ = h.set_u8("prov", 1);
    }
}

pub fn take_prov_flag(nvs: &EspDefaultNvsPartition) -> bool {
    match EspNvs::new(nvs.clone(), NVS_NS, true) {
        Ok(h) => {
            let f = h.get_u8("prov").ok().flatten().unwrap_or(0) != 0;
            if f {
                let _ = h.remove("prov");
            }
            f
        }
        Err(_) => false,
    }
}

/// The NVS partition, shared so a `SetName` command on the serial link can save without owning it.
pub static NVS: std::sync::OnceLock<EspDefaultNvsPartition> = std::sync::OnceLock::new();

/// The station's name from flash (`None` when unset or not valid).
pub fn load_name(nvs: &EspDefaultNvsPartition) -> Option<String> {
    let h = EspNvs::new(nvs.clone(), NVS_NS, false).ok()?;
    let mut buf = [0u8; 32];
    let v = h.get_str("name", &mut buf).ok().flatten()?;
    station_proto::valid_name(v).then(|| v.to_string())
}

/// Store the station's name. Survives `clear_cfg`: the name belongs to the board, not to a Wi-Fi setup.
pub fn save_name(nvs: &EspDefaultNvsPartition, name: &str) -> bool {
    match EspNvs::new(nvs.clone(), NVS_NS, true).and_then(|h| h.set_str("name", name)) {
        Ok(()) => true,
        Err(e) => {
            warn!("net: could not save the station name: {e}");
            false
        }
    }
}

/// Boot counter for the triple power-cycle gesture (`station_core::ble_policy::power_cycle_decision`).
pub fn power_cycles(nvs: &EspDefaultNvsPartition) -> u8 {
    EspNvs::new(nvs.clone(), NVS_NS, false).ok().and_then(|h| h.get_u8("pcyc").ok().flatten()).unwrap_or(0)
}

pub fn set_power_cycles(nvs: &EspDefaultNvsPartition, n: u8) {
    if let Ok(h) = EspNvs::new(nvs.clone(), NVS_NS, true) {
        let _ = if n == 0 { h.remove("pcyc").map(|_| ()) } else { h.set_u8("pcyc", n) };
    }
}

/// `seq` of the last accepted authenticated `Reprovision` (replay protection that survives the reboot it causes).
pub fn reprovision_last_seq(nvs: &EspDefaultNvsPartition) -> Option<u16> {
    EspNvs::new(nvs.clone(), NVS_NS, false).ok().and_then(|h| h.get_u16("rpseq").ok().flatten())
}

pub fn set_reprovision_last_seq(nvs: &EspDefaultNvsPartition, seq: u16) {
    if let Ok(h) = EspNvs::new(nvs.clone(), NVS_NS, true) {
        let _ = h.set_u16("rpseq", seq);
    }
}

/// True when the reset reason of this boot is a cold power-on (not software, panic, watchdog, brownout, EN pin).
pub fn reset_was_power_on() -> bool {
    // SAFETY: plain getter.
    unsafe { sys::esp_reset_reason() == sys::esp_reset_reason_t_ESP_RST_POWERON }
}

/// Merge a BLE settings write with the stored ones and save them.
pub fn apply_update(nvs: &EspDefaultNvsPartition, u: Update) {
    let cur = load_cfg(nvs);
    save_cfg(nvs, &merge(cur.as_ref(), u));
}

fn merge(cur: Option<&NetCfg>, u: Update) -> NetCfg {
    NetCfg { ssid: u.ssid, pass: u.pass, brain: parse_brain(&u.brain).or(cur.and_then(|c| c.brain)) }
}

fn set_link(l: u8) {
    LINK.store(l, Ordering::Relaxed);
}

/// Start the Wi-Fi supervisor. `publish(Some(sock))` hands the connected UDP socket to the frame
/// sender when an IP address is obtained, `publish(None)` when the link drops. New settings arrive
/// on `updates`; they are saved to flash and applied without a restart.
pub fn spawn(
    modem: Modem<'static>,
    sysloop: EspSystemEventLoop,
    nvs: EspDefaultNvsPartition,
    cfg: NetCfg,
    publish: impl Fn(Option<UdpSocket>) + Send + 'static,
) -> anyhow::Result<()> {
    let heap = |tag: &str| {
        // SAFETY: plain getters.
        unsafe { info!("net: heap {tag}: free {} largest block {}", sys::esp_get_free_heap_size(), sys::heap_caps_get_largest_free_block(sys::MALLOC_CAP_8BIT)) }
    };
    heap("before Wi-Fi init");
    let mut wifi = EspWifi::new(modem, sysloop, Some(nvs.clone()))?;
    heap("after Wi-Fi init");
    wifi.set_configuration(&Configuration::Client(ClientConfiguration::default()))?;
    wifi.start()?;
    // SAFETY: Wi-Fi is started; plain setter.
    let rc = unsafe { sys::esp_wifi_set_ps(sys::wifi_ps_type_t_WIFI_PS_NONE) };
    // with Bluetooth compiled in, coexistence may refuse "no power save": say so, it costs latency and throughput
    info!("net: power save off -> rc {rc}, now mode {}", ps_mode());
    CONFIGURED.store(true, Ordering::Relaxed);

    thread::Builder::new().name("wifi".into()).stack_size(5120).spawn(move || {
        // The brain's address can change at runtime (see `station_core::discovery`), so it lives here, not in `cfg`.
        let mut brain = cfg.brain;
        BRAIN_PORT.store(brain.map_or(DEFAULT_BRAIN_PORT, |b| b.port()), Ordering::Relaxed);
        let make_sock = |b: Option<SocketAddr>| {
            b.and_then(|b| {
                UdpSocket::bind("0.0.0.0:0")
                    .and_then(|s| {
                        s.connect(b)?;
                        s.set_nonblocking(true)?;
                        Ok(s)
                    })
                    .map_err(|e| warn!("net: udp socket failed: {e}"))
                    .ok()
            })
        };
        let mut backoff = Duration::from_secs(1);
        let mut failed_since: Option<Instant> = None;
        loop {
            let cfg = cfg.clone();
            let mut client = ClientConfiguration {
                auth_method: if cfg.pass.is_empty() { AuthMethod::None } else { AuthMethod::WPA2Personal },
                ..Default::default()
            };
            let ok = client.ssid.push_str(&cfg.ssid).is_ok() && client.password.push_str(&cfg.pass).is_ok();
            if !ok {
                warn!("net: SSID (max 32) or password (max 64) too long; rebooting into provisioning");
                set_prov_flag(&nvs);
                // SAFETY: plain restart.
                unsafe { sys::esp_restart() };
            }
            let _ = wifi.disconnect();
            if let Err(e) = wifi.set_configuration(&Configuration::Client(client)) {
                warn!("net: set_configuration failed: {e}");
                thread::sleep(backoff);
                continue;
            }
            set_link(LINK_CONNECTING);
            info!("net: joining {:?}, brain {:?}", cfg.ssid, cfg.brain);
            if let Err(e) = wifi.connect() {
                warn!("net: connect call failed: {e}");
            }
            let t0 = Instant::now();
            while t0.elapsed() < CONNECT_TIMEOUT && !wifi.is_up().unwrap_or(false) {
                thread::sleep(Duration::from_millis(200));
            }
            if !wifi.is_up().unwrap_or(false) {
                set_link(LINK_FAILED);
                let since = *failed_since.get_or_insert_with(Instant::now);
                warn!("net: no connection after {CONNECT_TIMEOUT:?}, retry in {backoff:?}");
                if since.elapsed().as_millis() as u32 >= station_core::ble_policy::FAILED_BEFORE_PROVISION_MS {
                    warn!("net: Wi-Fi failing for 5 min; rebooting into BLE provisioning");
                    set_prov_flag(&nvs);
                    // SAFETY: plain restart.
                    unsafe { sys::esp_restart() };
                }
                thread::sleep(backoff);
                backoff = (backoff * 2).min(BACKOFF_MAX);
                continue;
            }
            failed_since = None;
            backoff = Duration::from_secs(1);
            let ip = wifi.sta_netif().get_ip_info().map(|i| i.ip).ok();
            if let Some(ip) = ip {
                IP.store(u32::from(ip), Ordering::Relaxed);
            }
            publish(make_sock(brain));
            CONNECTS.fetch_add(1, Ordering::Relaxed);
            UP.store(true, Ordering::Relaxed);
            set_link(LINK_UP);
            info!("net: up, ip {:?}, frames to {:?}", ip, brain);
            let up_since = now_ms();
            // Supervise: refresh RSSI, notice a lost link, find or follow the brain.
            while wifi.is_up().unwrap_or(false) {
                let mut ap: sys::wifi_ap_record_t = Default::default();
                // SAFETY: valid out pointer; fails harmlessly when not associated.
                if unsafe { sys::esp_wifi_sta_get_ap_info(&mut ap) } == sys::ESP_OK {
                    RSSI.store(ap.rssi as i32, Ordering::Relaxed);
                }
                LAST_UP_MS.store(now_ms(), Ordering::Relaxed);
                // A command from a new address means the brain moved: adopt it and remember it.
                let commander = COMMANDER.lock().unwrap_or_else(|e| e.into_inner()).take();
                if let Some(std::net::SocketAddr::V4(from)) = commander {
                    let cur = brain.and_then(|b| match b {
                        SocketAddr::V4(v4) => Some(station_core::discovery::Brain { ip: v4.ip().octets(), port: v4.port() }),
                        _ => None,
                    });
                    if let Some(n) = station_core::discovery::adopt(cur, from.ip().octets(), DEFAULT_BRAIN_PORT) {
                        let addr = SocketAddr::from((n.ip, n.port));
                        info!("net: brain moved to {addr} (was {brain:?}); adopting");
                        brain = Some(addr);
                        BRAIN_PORT.store(n.port, Ordering::Relaxed);
                        save_cfg(&nvs, &NetCfg { ssid: cfg.ssid.clone(), pass: cfg.pass.clone(), brain });
                        publish(make_sock(brain));
                    }
                }
                let last = LAST_CMD_MS.load(Ordering::Relaxed);
                let want = station_core::discovery::broadcast_wanted(
                    brain.is_some(),
                    now_ms(),
                    up_since,
                    (last != 0).then_some(last),
                );
                if BCAST_ACTIVE.swap(want, Ordering::Relaxed) != want {
                    info!("net: broadcast discovery {}", if want { "on (brain silent)" } else { "off" });
                }
                thread::sleep(Duration::from_millis(500));
            }
            BCAST_ACTIVE.store(false, Ordering::Relaxed);
            UP.store(false, Ordering::Relaxed);
            publish(None);
            warn!("net: link down, rejoining");
        }
    })?;
    Ok(())
}

fn now_ms() -> u32 {
    // SAFETY: esp_timer_get_time has no preconditions.
    ((unsafe { sys::esp_timer_get_time() }) / 1000) as u32
}

/// Receive command frames from the brain on UDP `CMD_PORT`; each datagram is one frame
/// (`0x00 COBS 0x00`). `on_frame` gets the bytes between the delimiters.
pub fn spawn_cmd_rx(mut on_frame: impl FnMut(&[u8]) + Send + 'static) -> anyhow::Result<()> {
    thread::Builder::new().name("udp-cmd".into()).stack_size(4096).spawn(move || {
        let mut buf = [0u8; 128];
        let sock = loop {
            // Binding needs an IP stack; retry until Wi-Fi is up.
            match UdpSocket::bind(("0.0.0.0", CMD_PORT)) {
                Ok(s) => break s,
                Err(_) => thread::sleep(Duration::from_secs(2)),
            }
        };
        let _ = sock.set_read_timeout(Some(Duration::from_millis(500)));
        info!("net: command port UDP {CMD_PORT}");
        loop {
            let Ok((n, from)) = sock.recv_from(&mut buf) else { continue };
            LAST_CMD_MS.store(now_ms().max(1), Ordering::Relaxed);
            *COMMANDER.lock().unwrap_or_else(|e| e.into_inner()) = Some(from);
            for f in buf[..n].split(|&b| b == 0).filter(|f| !f.is_empty()) {
                on_frame(f);
            }
        }
    })?;
    Ok(())
}
