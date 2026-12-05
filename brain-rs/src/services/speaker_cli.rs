//! `shadow-warrior-brain speaker <cmd>`: find, pair and forget the Bluetooth speaker in the field.
//!
//! Run over ssh on the station, with the service stopped (it owns the speaker link and the radio:
//! `sudo systemctl stop shadow-brain`). Uses the same database resolution as the `config` CLI and
//! writes `speaker.address` (and `speaker.adapter`) exactly like `config set`. The running brain
//! reads its configuration once at start (`speaker_manager::spawn`), so it must be restarted to
//! pick the new speaker up.
//!
//! The decisions (classifying devices, matching a name or address, formatting, explaining
//! failures, the config write) are plain functions with unit tests; the BlueZ glue is in
//! [`bluez`] (Linux only) and needs real hardware.
#![cfg_attr(not(target_os = "linux"), allow(dead_code))]

use super::config_cli::{open_db, split_db_args};
use super::config_store::ConfigStore;
use anyhow::{anyhow, bail, Result};
use serde_json::Value;

const USAGE: &str = "usage: shadow-warrior-brain speaker <command>
  scan [--secs N] [--adapter A] [--all]   discover for N seconds (default 10); audio-capable first
  pair <address|name> [--secs N] [--adapter A]
                                          pair, trust and connect, then store speaker.address
                                          (and speaker.adapter when --adapter is given)
  status                                  configured speaker, paired/connected, battery
  forget <address> [--adapter A]          unpair and remove the device (config is left alone)
Adapter A: hciN, an index, usb, usb:VVVV:PPPP or builtin (default: speaker.adapter, else the first).
Options (before the command): --db <file>. Database: --db, else DATABASE_URL, else ./shadow_warrior.db,
else /opt/shadow-brain/shadow_warrior.db; a missing database is an error.
The service owns the speaker and the radio: stop it first (sudo systemctl stop shadow-brain), run this,
then start it again; the brain reads speaker.* only at start.";

/// Seconds `scan` and `pair` look for devices unless `--secs` says otherwise.
const DEFAULT_SECS: u64 = 10;
/// A2DP sink service class: what a speaker offers to a phone or PC.
const A2DP_SINK_PREFIX: &str = "0000110b-";

// ----------------------------------------------------------------------------------------------
// Pure parts
// ----------------------------------------------------------------------------------------------

/// Whether a device looks like an audio sink, judged from its advertised service UUIDs.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Audio {
    /// Offers the A2DP sink profile.
    Sink,
    /// BlueZ knows no services (yet): could be anything.
    Unknown,
    /// Services are known and A2DP sink is not among them.
    Other,
}

fn classify(uuids: &[String]) -> Audio {
    if uuids.is_empty() {
        Audio::Unknown
    } else if uuids.iter().any(|u| u.to_lowercase().starts_with(A2DP_SINK_PREFIX)) {
        Audio::Sink
    } else {
        Audio::Other
    }
}

/// One device as BlueZ reports it.
#[derive(Debug, Clone, PartialEq)]
struct Found {
    address: String,
    name: Option<String>,
    rssi: Option<i16>,
    paired: bool,
    trusted: bool,
    connected: bool,
    audio: Audio,
}

impl Found {
    fn known(&self) -> bool {
        self.paired || self.trusted || self.connected
    }
}

/// `aa-bb-cc-dd-ee-ff` / `aa:bb:...` to canonical `AA:BB:CC:DD:EE:FF`; `None` if it is not an address.
fn parse_address(s: &str) -> Option<String> {
    let up = s.trim().to_uppercase().replace('-', ":");
    let parts: Vec<&str> = up.split(':').collect();
    let ok = parts.len() == 6 && parts.iter().all(|p| p.len() == 2 && p.chars().all(|c| c.is_ascii_hexdigit()));
    ok.then_some(up)
}

/// What `scan` shows: devices that are not plainly something else (known services without A2DP
/// sink, and not paired/trusted/connected) are hidden unless `all`; audio-capable and already
/// known devices come first, strongest signal first. Returns the list and the number hidden.
fn arrange(mut devices: Vec<Found>, all: bool) -> (Vec<Found>, usize) {
    let before = devices.len();
    if !all {
        devices.retain(|d| d.audio != Audio::Other || d.known());
    }
    let hidden = before - devices.len();
    let rank = |d: &Found| match (d.audio, d.known()) {
        (Audio::Sink, _) => 0,
        (_, true) => 1,
        (Audio::Unknown, false) => 2,
        (Audio::Other, false) => 3,
    };
    devices.sort_by(|a, b| {
        rank(a)
            .cmp(&rank(b))
            .then(b.rssi.unwrap_or(i16::MIN).cmp(&a.rssi.unwrap_or(i16::MIN)))
            .then(a.address.cmp(&b.address))
    });
    (devices, hidden)
}

fn format_scan(devices: &[Found], hidden: usize) -> String {
    if devices.is_empty() {
        return format!("no devices found{}\n", hidden_note(hidden));
    }
    let mut out = format!("{:<18} {:<28} {:>5}  {:<6} {}\n", "ADDRESS", "NAME", "RSSI", "AUDIO", "STATE");
    for d in devices {
        let state: Vec<&str> = [(d.paired, "paired"), (d.trusted, "trusted"), (d.connected, "connected")]
            .iter()
            .filter_map(|(on, w)| on.then_some(*w))
            .collect();
        out.push_str(&format!(
            "{:<18} {:<28} {:>5}  {:<6} {}\n",
            d.address,
            d.name.as_deref().unwrap_or("(unnamed)").chars().take(28).collect::<String>(),
            d.rssi.map_or("-".to_string(), |r| r.to_string()),
            match d.audio {
                Audio::Sink => "yes",
                Audio::Unknown => "?",
                Audio::Other => "no",
            },
            if state.is_empty() { "-".to_string() } else { state.join(",") },
        ));
    }
    out.push_str(hidden_note(hidden).trim_start());
    if hidden > 0 {
        out.push('\n');
    }
    out
}

fn hidden_note(hidden: usize) -> String {
    if hidden == 0 {
        String::new()
    } else {
        format!(" ({hidden} non-audio device(s) hidden; --all shows them)")
    }
}

/// Resolve `pair`'s argument against what is in range: an address (any case, `:` or `-`), else a
/// unique case-insensitive name match (an exact name wins over a substring).
fn pick<'a>(query: &str, devices: &'a [Found]) -> std::result::Result<&'a Found, String> {
    if let Some(addr) = parse_address(query) {
        return devices
            .iter()
            .find(|d| d.address == addr)
            .ok_or_else(|| format!("{addr} was not found (is it switched on and in pairing mode? try a longer --secs)"));
    }
    let q = query.trim().to_lowercase();
    if q.is_empty() {
        return Err("empty name".into());
    }
    let name = |d: &Found| d.name.as_deref().unwrap_or("").to_lowercase();
    let exact: Vec<&Found> = devices.iter().filter(|d| name(d) == q).collect();
    let hits: Vec<&Found> = if exact.len() == 1 { exact } else { devices.iter().filter(|d| name(d).contains(&q)).collect() };
    match hits.as_slice() {
        [] => Err(format!("no device named like '{query}' was found (is it switched on and in pairing mode? try a longer --secs)")),
        [one] => Ok(one),
        many => Err(format!(
            "'{query}' matches {} devices, use the address: {}",
            many.len(),
            many.iter()
                .map(|d| format!("{} ({})", d.address, d.name.as_deref().unwrap_or("unnamed")))
                .collect::<Vec<_>>()
                .join(", ")
        )),
    }
}

/// Turn a BlueZ failure into what the person at the speaker should do. `stage` is "pair" or "connect".
fn explain_failure(stage: &str, raw: &str) -> String {
    let m = raw.to_lowercase().replace([' ', '_', '.', '-'], "");
    let hint = if m.contains("authenticationfailed") || m.contains("authenticationrejected") || m.contains("authenticationcanceled") {
        "authentication failed: the speaker refused. Put it in pairing mode (hold its Bluetooth button until \
         it blinks fast) and retry; if it was paired to a phone, switch that phone's Bluetooth off"
    } else if m.contains("authenticationtimeout") {
        "authentication timed out: the speaker did not answer the pairing request; re-enter pairing mode and retry"
    } else if m.contains("pagetimeout") || m.contains("hostisdown") || m.contains("connectionattemptfailed") || m.contains("timedout") {
        "the speaker did not answer: it is off, out of range, or not in pairing mode (a speaker already \
         connected to another device does not advertise)"
    } else if m.contains("doesnotexist") || m.contains("notavailable") {
        "BlueZ lost the device (it stopped advertising): put the speaker in pairing mode and retry"
    } else if m.contains("inprogress") {
        "another Bluetooth operation is in progress: is the shadow-brain service still running? Stop it and retry"
    } else {
        "unexpected error"
    };
    format!("{stage} failed: {hint} [{raw}]")
}

/// One changed config key, for the report after `pair`.
#[derive(Debug, PartialEq)]
struct Change {
    key: &'static str,
    old: Option<String>,
    new: String,
}

fn text(v: Option<Value>) -> Option<String> {
    match v {
        Some(Value::String(s)) if !s.is_empty() => Some(s),
        _ => None,
    }
}

/// Store the paired speaker the way `config set speaker.address <addr>` does (source
/// `cli-speaker`, validated, recorded in history). Only keys that actually change are written.
async fn save_speaker(store: &ConfigStore, address: &str, adapter: Option<&str>) -> Result<Vec<Change>> {
    let mut changes = Vec::new();
    let mut wanted: Vec<(&'static str, &str)> = vec![("speaker.address", address)];
    if let Some(a) = adapter {
        wanted.push(("speaker.adapter", a));
    }
    for (key, new) in wanted {
        let old = text(store.get_path(key).await?);
        if old.as_deref() == Some(new) {
            continue;
        }
        store.set_path(key, Value::String(new.to_string()), "cli-speaker").await?;
        changes.push(Change { key, old, new: new.to_string() });
    }
    Ok(changes)
}

fn report_save(changes: &[Change], address: &str) -> String {
    if changes.is_empty() {
        return format!("config already has speaker {address}; nothing to change\n");
    }
    let mut out = String::new();
    for c in changes {
        out.push_str(&format!("config: {} {} -> {}\n", c.key, c.old.as_deref().unwrap_or("(unset)"), c.new));
    }
    out.push_str(
        "The brain reads speaker.* only at start: `sudo systemctl start shadow-brain` (or restart it) to use it.\n",
    );
    out
}

/// Options after the subcommand name.
#[derive(Debug, Default, PartialEq)]
struct Opts {
    secs: Option<u64>,
    adapter: Option<String>,
    all: bool,
    positional: Vec<String>,
}

fn parse_opts(args: &[String]) -> Result<Opts> {
    let mut o = Opts::default();
    let mut it = args.iter();
    while let Some(a) = it.next() {
        match a.as_str() {
            "--secs" => {
                let v = it.next().ok_or_else(|| anyhow!("--secs needs a number"))?;
                o.secs = Some(v.parse().map_err(|_| anyhow!("--secs needs a number, got '{v}'"))?);
            }
            "--adapter" => o.adapter = Some(it.next().ok_or_else(|| anyhow!("--adapter needs a value"))?.clone()),
            "--all" => o.all = true,
            s if s.starts_with("--") => bail!("unknown option {s}\n{USAGE}"),
            _ => o.positional.push(a.clone()),
        }
    }
    Ok(o)
}

// ----------------------------------------------------------------------------------------------
// Commands
// ----------------------------------------------------------------------------------------------

/// Best effort: tell the person the service is still running. A failed check never blocks.
fn warn_if_service_running() {
    let active = std::process::Command::new("systemctl")
        .args(["is-active", "--quiet", "shadow-brain"])
        .status()
        .map(|s| s.success())
        .unwrap_or(false);
    if active {
        eprintln!(
            "warning: the shadow-brain service is running; it owns the speaker and the Bluetooth radio.\n         \
             Stop it first: sudo systemctl stop shadow-brain"
        );
    }
}

pub async fn cli(args: &[String]) -> Result<()> {
    let (explicit, create, rest) = split_db_args(args)?;
    if create {
        bail!("the speaker commands never create a database\n{USAGE}");
    }
    let Some(cmd) = rest.first().map(String::as_str) else { bail!("{USAGE}") };
    if !matches!(cmd, "scan" | "pair" | "status" | "forget") {
        bail!("{USAGE}");
    }
    let opts = parse_opts(&rest[1..])?;
    // The database is needed by every command except that `scan` may run without one.
    let db = match open_db("speaker", explicit.as_deref(), false).await {
        Ok(db) => Some(db),
        Err(e) if cmd == "scan" => {
            eprintln!("speaker: {e:#}; scanning on the default adapter");
            None
        }
        Err(e) => return Err(e),
    };
    let store = db.as_ref().map(|d| d.config());
    let configured = match &store {
        Some(s) => s.load_config().await?.speaker,
        None => Default::default(),
    };
    let adapter = opts.adapter.clone().or(configured.adapter.clone());
    if cmd != "status" {
        warn_if_service_running();
    }
    let secs = opts.secs.unwrap_or(DEFAULT_SECS);
    match cmd {
        "scan" => {
            let found = bluez::scan(adapter.as_deref(), secs).await?;
            let (shown, hidden) = arrange(found, opts.all);
            print!("{}", format_scan(&shown, hidden));
        }
        "pair" => {
            let query = opts.positional.first().ok_or_else(|| anyhow!("missing <address|name>\n{USAGE}"))?;
            let store = store.expect("database required for pair");
            let address = bluez::pair(adapter.as_deref(), query, secs).await?;
            let changes = save_speaker(&store, &address, opts.adapter.as_deref()).await?;
            print!("{}", report_save(&changes, &address));
        }
        "status" => {
            let address = configured.address.clone().filter(|a| !a.trim().is_empty());
            println!("configured address: {}", address.as_deref().unwrap_or("(none)"));
            println!("configured adapter: {}", configured.adapter.as_deref().unwrap_or("(default: first)"));
            match address.as_deref().and_then(parse_address) {
                Some(addr) => match bluez::device_status(adapter.as_deref(), &addr).await {
                    Ok(s) => print!("{s}"),
                    Err(e) => println!("bluetooth: unavailable ({e:#})"),
                },
                None if address.is_some() => println!("speaker.address is not a Bluetooth address"),
                None => {}
            }
        }
        _ => {
            let raw = opts.positional.first().ok_or_else(|| anyhow!("missing <address>\n{USAGE}"))?;
            let address = parse_address(raw).ok_or_else(|| anyhow!("'{raw}' is not a Bluetooth address (aa:bb:cc:dd:ee:ff)"))?;
            bluez::forget(adapter.as_deref(), &address).await?;
            println!("removed {address} from BlueZ (unpaired)");
            if configured.address.as_deref().and_then(parse_address).as_deref() == Some(address.as_str()) {
                println!(
                    "note: this is the configured speaker; speaker.address is unchanged. Clear it with \
                     `shadow-warrior-brain config set speaker.address null` or pair another one."
                );
            }
        }
    }
    Ok(())
}

// ----------------------------------------------------------------------------------------------
// BlueZ glue (needs hardware; Linux only)
// ----------------------------------------------------------------------------------------------

#[cfg(target_os = "linux")]
mod bluez {
    use super::*;
    use anyhow::Context;
    use std::time::Duration;
    use tokio::time::{sleep, timeout};

    const PAIR_TIMEOUT: Duration = Duration::from_secs(30);
    const CONNECT_TIMEOUT: Duration = Duration::from_secs(20);

    async fn open_adapter(wanted: Option<&str>) -> Result<(bluer::Session, bluer::Adapter)> {
        let session = bluer::Session::new().await.context("cannot reach bluetoothd (is bluetooth.service running?)")?;
        let names = session.adapter_names().await.context("listing Bluetooth adapters")?;
        let idx = crate::services::ble_manager::select_adapter(&names, wanted).map_err(anyhow::Error::msg)?;
        eprintln!("speaker: adapter {} (selector {:?})", names[idx], wanted);
        let adapter = session.adapter(&names[idx]).context("opening adapter")?;
        adapter.set_powered(true).await.context("powering adapter")?;
        Ok((session, adapter))
    }

    async fn describe(adapter: &bluer::Adapter, addr: bluer::Address) -> Result<Found> {
        let d = adapter.device(addr)?;
        let uuids: Vec<String> = d.uuids().await?.unwrap_or_default().iter().map(|u| u.to_string()).collect();
        Ok(Found {
            address: addr.to_string().to_uppercase(),
            name: d.name().await?,
            rssi: d.rssi().await?,
            paired: d.is_paired().await?,
            trusted: d.is_trusted().await?,
            connected: d.is_connected().await?,
            audio: classify(&uuids),
        })
    }

    /// Devices BlueZ currently knows that were seen in this scan (they report an RSSI) or are
    /// known to it (paired, trusted or connected; those carry no RSSI when out of range).
    async fn snapshot(adapter: &bluer::Adapter) -> Result<Vec<Found>> {
        let mut out = Vec::new();
        for addr in adapter.device_addresses().await? {
            if let Ok(f) = describe(adapter, addr).await {
                if f.rssi.is_some() || f.known() {
                    out.push(f);
                }
            }
        }
        Ok(out)
    }

    pub async fn scan(wanted: Option<&str>, secs: u64) -> Result<Vec<Found>> {
        let (_session, adapter) = open_adapter(wanted).await?;
        eprintln!("speaker: scanning for {secs}s (put the speaker in pairing mode)...");
        let _discovery = adapter.discover_devices().await.context("starting discovery")?;
        sleep(Duration::from_secs(secs)).await;
        snapshot(&adapter).await
    }

    pub async fn pair(wanted: Option<&str>, query: &str, secs: u64) -> Result<String> {
        let (session, adapter) = open_adapter(wanted).await?;
        // A default agent answers BlueZ's pairing and authorisation questions (speakers have no
        // display or keys, so this is "just works"). Another agent already present is not fatal.
        let _agent = session
            .register_agent(bluer::agent::Agent {
                request_default: true,
                request_authorization: Some(Box::new(|_| Box::pin(async { Ok(()) }))),
                authorize_service: Some(Box::new(|_| Box::pin(async { Ok(()) }))),
                ..Default::default()
            })
            .await
            .map_err(|e| eprintln!("speaker: could not register a pairing agent ({e}); trying anyway"))
            .ok();
        eprintln!("speaker: looking for '{query}' for up to {secs}s (put the speaker in pairing mode)...");
        let _discovery = adapter.discover_devices().await.context("starting discovery")?;
        let mut waited = 0;
        let target = loop {
            let devices = snapshot(&adapter).await?;
            match pick(query, &devices) {
                Ok(d) => break d.clone(),
                // An ambiguous name will not fix itself with time.
                Err(e) if e.contains("matches") => bail!("{e}"),
                Err(e) if waited >= secs => bail!("{e}"),
                Err(_) => {}
            }
            sleep(Duration::from_secs(1)).await;
            waited += 1;
        };
        let label = target.name.clone().unwrap_or_else(|| "unnamed".into());
        println!("found {} ({label}), rssi {}", target.address, target.rssi.map_or("-".to_string(), |r| r.to_string()));
        let addr: bluer::Address = target.address.parse().map_err(|_| anyhow!("bad address {}", target.address))?;
        let device = adapter.device(addr)?;

        if device.is_paired().await? {
            println!("already paired");
        } else {
            match timeout(PAIR_TIMEOUT, device.pair()).await {
                Ok(Ok(())) => println!("paired"),
                Ok(Err(e)) if matches!(e.kind, bluer::ErrorKind::AlreadyExists) => println!("already paired"),
                Ok(Err(e)) => bail!("{}", explain_failure("pair", &e.to_string())),
                Err(_) => bail!("{}", explain_failure("pair", "timed out")),
            }
        }
        device.set_trusted(true).await.context("trusting the device")?;
        println!("trusted (it will reconnect by itself)");
        if device.is_connected().await? {
            println!("already connected");
        } else {
            match timeout(CONNECT_TIMEOUT, device.connect()).await {
                Ok(Ok(())) => println!("connected"),
                Ok(Err(e)) if matches!(e.kind, bluer::ErrorKind::AlreadyConnected) => println!("already connected"),
                Ok(Err(e)) => bail!("{}", explain_failure("connect", &e.to_string())),
                Err(_) => bail!("{}", explain_failure("connect", "timed out")),
            }
        }
        // The brain asks for this profile itself; failing here only means no audio server yet.
        let sink: bluer::Uuid = "0000110b-0000-1000-8000-00805f9b34fb".parse().expect("valid uuid");
        match timeout(CONNECT_TIMEOUT, device.connect_profile(&sink)).await {
            Ok(Ok(())) => println!("audio profile connected"),
            Ok(Err(e)) if matches!(e.kind, bluer::ErrorKind::AlreadyConnected) => println!("audio profile connected"),
            Ok(Err(e)) => println!("note: audio profile not connected yet ({e}); needs PipeWire running (docs/STATION_INSTALL.md 3b)"),
            Err(_) => println!("note: audio profile request timed out"),
        }
        Ok(target.address)
    }

    pub async fn device_status(wanted: Option<&str>, address: &str) -> Result<String> {
        let (_session, adapter) = open_adapter(wanted).await?;
        let addr: bluer::Address = address.parse().map_err(|_| anyhow!("bad address {address}"))?;
        if !adapter.device_addresses().await?.contains(&addr) {
            return Ok("device: not known to BlueZ on this adapter (not paired here; run `speaker pair`)\n".into());
        }
        let f = describe(&adapter, addr).await?;
        let mut out = format!(
            "device: {} ({})\npaired: {}\ntrusted: {}\nconnected: {}\n",
            f.address,
            f.name.as_deref().unwrap_or("unnamed"),
            f.paired,
            f.trusted,
            f.connected
        );
        let battery = adapter.device(addr)?.battery_percentage().await.ok().flatten();
        out.push_str(&match battery {
            Some(p) => format!("battery: {p}%\n"),
            None => "battery: unknown (only reported while connected)\n".to_string(),
        });
        Ok(out)
    }

    pub async fn forget(wanted: Option<&str>, address: &str) -> Result<()> {
        let (_session, adapter) = open_adapter(wanted).await?;
        let addr: bluer::Address = address.parse().map_err(|_| anyhow!("bad address {address}"))?;
        adapter
            .remove_device(addr)
            .await
            .map_err(|e| anyhow!("remove failed: {e} (not known to BlueZ on this adapter? check --adapter)"))
    }
}

#[cfg(not(target_os = "linux"))]
mod bluez {
    use super::*;

    fn no() -> anyhow::Error {
        anyhow!("the speaker commands need Linux/BlueZ (run them on the station)")
    }
    pub async fn scan(_: Option<&str>, _: u64) -> Result<Vec<Found>> {
        Err(no())
    }
    pub async fn pair(_: Option<&str>, _: &str, _: u64) -> Result<String> {
        Err(no())
    }
    pub async fn device_status(_: Option<&str>, _: &str) -> Result<String> {
        Err(no())
    }
    pub async fn forget(_: Option<&str>, _: &str) -> Result<()> {
        Err(no())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::services::database_manager::DatabaseManager;

    fn dev(addr: &str, name: Option<&str>, rssi: Option<i16>, audio: Audio) -> Found {
        Found { address: addr.into(), name: name.map(Into::into), rssi, paired: false, trusted: false, connected: false, audio }
    }

    #[test]
    fn uuids_classify_audio_sinks() {
        assert_eq!(classify(&[]), Audio::Unknown);
        assert_eq!(classify(&["0000110B-0000-1000-8000-00805f9b34fb".into()]), Audio::Sink);
        assert_eq!(classify(&["0000180f-0000-1000-8000-00805f9b34fb".into()]), Audio::Other);
    }

    #[test]
    fn addresses_are_normalised() {
        assert_eq!(parse_address("f4:2b:7d:2e:46:6c").as_deref(), Some("F4:2B:7D:2E:46:6C"));
        assert_eq!(parse_address(" F4-2B-7D-2E-46-6C ").as_deref(), Some("F4:2B:7D:2E:46:6C"));
        assert_eq!(parse_address("Boom 2"), None);
        assert_eq!(parse_address("F4:2B:7D:2E:46"), None);
        assert_eq!(parse_address("G4:2B:7D:2E:46:6C"), None);
    }

    #[test]
    fn scan_lists_audio_first_hides_obvious_non_audio_and_keeps_known_ones() {
        let mut known_other = dev("00:00:00:00:00:04", Some("Watch"), None, Audio::Other);
        known_other.paired = true;
        let devices = vec![
            dev("00:00:00:00:00:01", Some("Tag"), Some(-40), Audio::Other),
            dev("00:00:00:00:00:02", None, Some(-50), Audio::Unknown),
            dev("00:00:00:00:00:03", Some("Boom 2"), Some(-70), Audio::Sink),
            known_other,
            dev("00:00:00:00:00:05", Some("Other speaker"), Some(-60), Audio::Sink),
        ];
        let (shown, hidden) = arrange(devices.clone(), false);
        let order: Vec<&str> = shown.iter().map(|d| &d.address[15..]).collect();
        assert_eq!(order, ["05", "03", "04", "02"], "audio by signal, then known, then unknown");
        assert_eq!(hidden, 1);
        let (all, hidden) = arrange(devices, true);
        assert_eq!((all.len(), hidden), (5, 0));
        assert_eq!(all.last().unwrap().name.as_deref(), Some("Tag"));
    }

    #[test]
    fn scan_table_shows_state_and_the_hidden_count() {
        let mut d = dev("F4:2B:7D:2E:46:6C", Some("Soundcore Boom 2"), Some(-48), Audio::Sink);
        d.paired = true;
        d.trusted = true;
        let t = format_scan(&[d], 3);
        assert!(t.contains("F4:2B:7D:2E:46:6C"), "{t}");
        assert!(t.contains("Soundcore Boom 2") && t.contains("-48") && t.contains("yes"), "{t}");
        assert!(t.contains("paired,trusted"), "{t}");
        assert!(t.contains("3 non-audio device(s) hidden"), "{t}");
        assert!(format_scan(&[], 0).starts_with("no devices found"));
    }

    #[test]
    fn pairing_target_is_matched_by_address_or_unique_name() {
        let devices = vec![
            dev("F4:2B:7D:2E:46:6C", Some("Soundcore Boom 2"), Some(-48), Audio::Sink),
            dev("10:94:97:40:6F:95", Some("UE BOOM 4"), Some(-60), Audio::Sink),
            dev("AA:AA:AA:AA:AA:AA", Some("Boom"), Some(-70), Audio::Sink),
            dev("BB:BB:BB:BB:BB:BB", None, Some(-70), Audio::Unknown),
        ];
        assert_eq!(pick("f4-2b-7d-2e-46-6c", &devices).unwrap().address, "F4:2B:7D:2E:46:6C");
        assert_eq!(pick("soundcore", &devices).unwrap().address, "F4:2B:7D:2E:46:6C");
        assert_eq!(pick("BOOM", &devices).unwrap().address, "AA:AA:AA:AA:AA:AA", "an exact name beats substrings");
        let amb = pick("oom", &devices).unwrap_err();
        assert!(amb.contains("matches 3 devices") && amb.contains("10:94:97:40:6F:95"), "{amb}");
        assert!(pick("nothing", &devices).unwrap_err().contains("pairing mode"));
        assert!(pick("11:22:33:44:55:66", &devices).unwrap_err().contains("not found"));
        assert!(pick("  ", &devices).is_err());
    }

    #[test]
    fn failures_are_explained() {
        let e = explain_failure("pair", "org.bluez.Error.AuthenticationFailed: Authentication Failed");
        assert!(e.contains("pairing mode") && e.contains("authentication failed"), "{e}");
        let e = explain_failure("connect", "Page Timeout");
        assert!(e.contains("did not answer") && e.contains("out of range"), "{e}");
        assert!(explain_failure("connect", "timed out").contains("did not answer"));
        assert!(explain_failure("pair", "org.bluez.Error.InProgress").contains("service"));
        assert!(explain_failure("pair", "weird").contains("unexpected error [weird]"));
    }

    #[test]
    fn options_parse() {
        let a = |v: &[&str]| v.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        let o = parse_opts(&a(&["boom", "--secs", "20", "--adapter", "usb:2357:0604", "--all"])).unwrap();
        assert_eq!(o.secs, Some(20));
        assert_eq!(o.adapter.as_deref(), Some("usb:2357:0604"));
        assert!(o.all);
        assert_eq!(o.positional, ["boom"]);
        assert!(parse_opts(&a(&["--secs", "x"])).is_err());
        assert!(parse_opts(&a(&["--bogus"])).is_err());
        assert!(parse_opts(&a(&["--adapter"])).is_err());
    }

    #[tokio::test]
    async fn saving_writes_through_the_config_store_and_is_idempotent() {
        let db = DatabaseManager::new("sqlite::memory:").await.unwrap();
        let store = db.config();
        let changes = save_speaker(&store, "F4:2B:7D:2E:46:6C", Some("usb:2357:0604")).await.unwrap();
        assert_eq!(changes.len(), 2);
        assert_eq!(changes[0], Change { key: "speaker.address", old: None, new: "F4:2B:7D:2E:46:6C".into() });
        let cfg = store.load_config().await.unwrap().speaker;
        assert_eq!(cfg.address.as_deref(), Some("F4:2B:7D:2E:46:6C"));
        assert_eq!(cfg.adapter.as_deref(), Some("usb:2357:0604"));
        let h = store.history(10).await.unwrap();
        assert!(h.iter().all(|r| r.source == "cli-speaker"), "{h:?}");

        // Same speaker again: nothing written, and the unrelated adapter is left alone.
        assert!(save_speaker(&store, "F4:2B:7D:2E:46:6C", None).await.unwrap().is_empty());
        // Replacing the speaker reports the old value.
        let changes = save_speaker(&store, "10:94:97:40:6F:95", None).await.unwrap();
        assert_eq!(changes[0].old.as_deref(), Some("F4:2B:7D:2E:46:6C"));
        assert_eq!(store.load_config().await.unwrap().speaker.adapter.as_deref(), Some("usb:2357:0604"));
        let r = report_save(&changes, "10:94:97:40:6F:95");
        assert!(r.contains("F4:2B:7D:2E:46:6C -> 10:94:97:40:6F:95") && r.contains("systemctl start"), "{r}");
        assert!(report_save(&[], "X").contains("nothing to change"));
    }
}
