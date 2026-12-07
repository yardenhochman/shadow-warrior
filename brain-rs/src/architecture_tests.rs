//! Architecture guards: the module dependency direction (docs/architecture/decisions/0001) and
//! the pure LED renderer crate (0005).
//!
//! Layers, lowest first: `core` (events, state machine, health registry) -> `config`, `models`,
//! `led` -> `services` -> `api` -> `main.rs` (wiring). A module may use lower layers only. One
//! approved exception: `config` takes its default preset lists from `led::presets`. Below all of
//! them sits the `shadow-warrior-led` crate (`brain-rs/led`): the renderer, shared with the
//! browser simulator as wasm, which depends on nothing of the brain.
use std::fs;
use std::path::{Path, PathBuf};

fn rust_files(dir: &Path, out: &mut Vec<PathBuf>) {
    for entry in fs::read_dir(dir).unwrap() {
        let path = entry.unwrap().path();
        if path.is_dir() {
            rust_files(&path, out);
        } else if path.extension().is_some_and(|e| e == "rs") {
            out.push(path);
        }
    }
}

/// `file:line` of every non-comment line under `src/<area>` that names `crate::<forbidden>`.
fn violations(area: &str, forbidden: &[&str], allowed: &[&str]) -> Vec<String> {
    let src = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
    let root = src.join(area);
    let mut files = Vec::new();
    if root.is_dir() {
        rust_files(&root, &mut files);
    } else {
        files.push(root.with_extension("rs"));
    }
    let mut found = Vec::new();
    for f in files {
        for (i, line) in fs::read_to_string(&f).unwrap().lines().enumerate() {
            let code = line.split("//").next().unwrap_or("");
            for m in forbidden {
                let needle = format!("crate::{m}");
                if code.contains(&needle) && !allowed.iter().any(|a| code.contains(a)) {
                    found.push(format!("{}:{}: {}", f.strip_prefix(&src).unwrap().display(), i + 1, line.trim()));
                }
            }
        }
    }
    found
}

#[test]
fn core_depends_on_nothing_above_it() {
    let v = violations("core", &["config", "models", "led", "services", "api"], &[]);
    assert!(v.is_empty(), "core must not use higher layers:\n{}", v.join("\n"));
}

#[test]
fn config_models_and_led_do_not_use_services_or_api() {
    for area in ["config", "models", "led"] {
        let v = violations(area, &["services", "api"], &[]);
        assert!(v.is_empty(), "{area} must not use services / api:\n{}", v.join("\n"));
    }
    let v = violations("config", &["led"], &["crate::led::presets::all_names"]);
    assert!(v.is_empty(), "config may only take preset names from led:\n{}", v.join("\n"));
}

/// The renderer crate builds for wasm32 and runs in the browser simulator (ADR 0005): its only
/// dependencies are `rand` and `libm` without default features (no OS entropy), its code names
/// nothing of the brain (async runtime, web server, config store, event bus, logging), and its
/// float maths goes through `math::DetMath` (std `exp` / `sin` / `cos` / `powf` round differently
/// per platform, so wasm frames would drift from brain frames).
#[test]
fn led_crate_is_a_pure_renderer() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("led");
    let manifest = fs::read_to_string(root.join("Cargo.toml")).unwrap();
    let deps: Vec<&str> = manifest
        .split("[dependencies]")
        .nth(1)
        .unwrap()
        .split("\n[")
        .next()
        .unwrap()
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty() && !l.starts_with('#'))
        .collect();
    assert_eq!(deps.len(), 2, "led crate dependencies: {deps:?}");
    assert!(deps[0].starts_with("rand ") && deps[0].contains("default-features = false"), "{deps:?}");
    assert!(deps[1].starts_with("libm ") && deps[1].contains("default-features = false"), "{deps:?}");
    let mut files = Vec::new();
    rust_files(&root.join("src"), &mut files);
    let mut bad = Vec::new();
    for f in files {
        let std_maths: &[&str] = if f.ends_with("math.rs") { &[] } else { &[".exp()", ".sin()", ".cos()", ".powf("] };
        for (i, line) in fs::read_to_string(&f).unwrap().lines().enumerate() {
            let code = line.split("//").next().unwrap_or("");
            let brain = ["tokio", "axum", "tracing", "shadow_warrior_brain", "crate::config", "crate::core", "crate::services", "EventBus"];
            for m in brain.iter().chain(std_maths) {
                if code.contains(m) {
                    bad.push(format!("{}:{}: {}", f.display(), i + 1, line.trim()));
                }
            }
        }
    }
    assert!(bad.is_empty(), "the led crate must stay a pure renderer:\n{}", bad.join("\n"));
}

/// The simulator feeds the brain's LED renderer (wasm) the brain's inputs, so the scoring and
/// shout-meter numbers it mirrors (`BRAIN_DEFAULTS` in `simulator/web/js/brainleds.js`) are the
/// brain's config defaults.
#[test]
fn sim_led_defaults_match_the_brain() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR"));
    let js = fs::read_to_string(root.join("../simulator/web/js/brainleds.js")).unwrap();
    let block = js.split("export const BRAIN_DEFAULTS = {").nth(1).and_then(|r| r.split("};").next()).unwrap();
    let defaults = serde_json::to_value(crate::config::Config::default()).unwrap();
    let mut checked = 0;
    for line in block.lines().map(str::trim).filter(|l| l.starts_with('\'')) {
        let (key, value) = line.trim_end_matches(',').split_once(':').unwrap();
        let (section, name) = key.trim_matches('\'').split_once('.').unwrap();
        let sim: f64 = value.trim().parse().unwrap();
        let brain = defaults[section][name].as_f64().unwrap_or_else(|| panic!("{section}.{name} is not a brain config default"));
        assert!((sim - brain).abs() <= 1e-4 * brain.abs().max(1.0), "{section}.{name}: sim {sim}, brain {brain}");
        checked += 1;
    }
    assert!(checked >= 10, "parsed {checked} defaults");
}

#[test]
fn services_do_not_use_the_api_layer() {
    let v = violations("services", &["api"], &[]);
    assert!(v.is_empty(), "services must not use api (move shared types down):\n{}", v.join("\n"));
}


/// Services move the arena only with `transition_from` / `transition_if` (compare-and-set under
/// the transition lock), so a late reaction to an old event cannot act on a newer state. Plain
/// `transition` is for OFF (valid from anywhere) and for the API / tests.
#[test]
fn services_use_compare_and_set_transitions() {
    let src = Path::new(env!("CARGO_MANIFEST_DIR")).join("src/services");
    let mut files = Vec::new();
    rust_files(&src, &mut files);
    let mut bad = Vec::new();
    for f in files {
        let text = fs::read_to_string(&f).unwrap();
        let prod = text.split("#[cfg(test)]").next().unwrap_or("");
        for (i, line) in prod.lines().enumerate() {
            if line.contains(".transition(ArenaState::") && !line.contains(".transition(ArenaState::Off)") {
                bad.push(format!("{}:{}: {}", f.display(), i + 1, line.trim()));
            }
        }
    }
    assert!(bad.is_empty(), "use transition_from(from, to):\n{}", bad.join("\n"));
}

/// Every SSE event name a client listens for (the dashboard's `on('X', ...)`, the simulator's
/// `EVENT_TYPES`) is one the brain publishes (`Event::event_type` in core/events.rs). A renamed
/// or removed event would otherwise go silent in the client.
#[test]
fn sse_clients_listen_only_to_published_events() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR"));
    let events = fs::read_to_string(root.join("src/core/events.rs")).unwrap();
    let published: Vec<&str> = events
        .lines()
        .filter_map(|l| l.split("=> \"").nth(1).and_then(|r| r.split('"').next()))
        .collect();
    assert!(published.len() > 30, "parsed event_type names: {published:?}");
    let quoted_after = |text: &str, marker: &str| -> Vec<String> {
        text.split(marker).skip(1).filter_map(|r| r.split('\'').next().map(str::to_string)).collect()
    };
    let dashboard = fs::read_to_string(root.join("src/web/app.js")).unwrap();
    let mut listened = quoted_after(&dashboard, "on('");
    let sim = fs::read_to_string(root.join("../simulator/web/js/brain.js")).unwrap();
    let list = sim.split("const EVENT_TYPES = [").nth(1).and_then(|r| r.split("];").next()).unwrap();
    listened.extend(list.split('\'').skip(1).step_by(2).map(str::to_string));
    assert!(listened.len() > 20, "parsed listeners: {listened:?}");
    let unknown: Vec<&String> = listened.iter().filter(|n| !published.contains(&n.as_str())).collect();
    assert!(unknown.is_empty(), "clients listen for events the brain never publishes: {unknown:?}");
}

/// The diagnostics panel looks issues up by key (`has('pi.temp')`), the tuners list the group ids
/// of their parameter tables, and two texts quote thresholds. All of these are Rust values that
/// the dashboard repeats as literals: a rename or a change on one side must fail here.
#[test]
fn dashboard_literals_match_their_rust_sources() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR"));
    let read = |rel: &str| fs::read_to_string(root.join(rel)).unwrap();
    let js = read("src/web/app.js");
    let quoted_after = |text: &str, marker: &str| -> Vec<String> {
        text.split(marker).skip(1).filter_map(|r| r.split('\'').next().map(str::to_string)).collect()
    };

    // Diagnostics issue keys: every key the dashboard asks for is emitted by diagnostics/mod.rs.
    let diagnostics = read("src/services/diagnostics/mod.rs");
    let mut keys = quoted_after(&js, "has('");
    keys.extend(quoted_after(&js, "i.key === '"));
    assert!(keys.len() > 15, "parsed dashboard issue keys: {keys:?}");
    for key in keys {
        assert!(diagnostics.contains(&format!("\"{key}\".into()")), "app.js uses issue key {key:?} that diagnostics never emits");
    }

    // Master volume: the slider posts to a registered route and stops at the Rust cap.
    assert!(js.contains("'/api/audio/volume'") && read("src/main.rs").contains("\"/api/audio/volume\""), "volume route vs dashboard");
    // Station clock: the dashboard posts to a registered route, and the unit grants the capability it needs.
    assert!(js.contains("'/api/system/time'") && read("src/main.rs").contains("\"/api/system/time\""), "clock route vs dashboard");
    assert!(read("deploy/shadow-brain.service").contains("AmbientCapabilities=CAP_SYS_TIME"), "unit must grant CAP_SYS_TIME");
    let cap = crate::services::audio_output::MAX_VOLUME_PCT;
    assert!(js.contains(&format!("const VOLUME_MAX = {cap};")), "app.js VOLUME_MAX vs audio_output::MAX_VOLUME_PCT");

    // Tuner groups: the ids a Tuner renders (in its own order) are exactly the groups of its param! table.
    for (base, table) in [("/api/audio/tuning", "src/services/audio_tuning.rs"), ("/api/arena/tuning", "src/services/arena_tuning.rs")] {
        let tuner = js.split(&format!("base: '{base}'")).nth(1).unwrap_or_else(|| panic!("tuner {base}"));
        let groups = tuner.split("groups: [").nth(1).and_then(|r| r.split("]],").next()).unwrap();
        let mut in_js: Vec<&str> = groups.split("['").skip(1).filter_map(|g| g.split('\'').next()).collect();
        let mut in_rust: Vec<&str> = Vec::new();
        let rust = read(table);
        for line in rust.lines().filter(|l| l.trim_start().starts_with("param!(")) {
            let group = line.split('"').nth(1).unwrap();
            if !in_rust.contains(&group) {
                in_rust.push(group);
            }
        }
        in_js.sort_unstable(); // the dashboard picks the display order
        in_rust.sort_unstable();
        assert_eq!(in_js, in_rust, "tuner groups of {base} (app.js) vs param! groups in {table}");
    }

    // Thresholds quoted in texts.
    let signal_min = crate::core::audio_health::SIGNAL_MIN_DB;
    assert!(js.contains(&format!("signal threshold ({signal_min:.0} dB)")), "app.js quotes audio_health::SIGNAL_MIN_DB");
    let dt_cap_ms = crate::services::diagnostics::timing::DT_CAP.as_millis();
    assert!(js.contains(&format!("Freezes ≥ {dt_cap_ms} ms")), "app.js quotes diagnostics::timing::DT_CAP");
}

/// The dashboard maps the pre-rework state names an old brain may still send; the map must be
/// the brain's `ArenaState::LEGACY_NAMES`.
#[test]
fn dashboard_legacy_state_names_match_the_brain() {
    use crate::core::ArenaState;
    let root = Path::new(env!("CARGO_MANIFEST_DIR"));
    let dashboard = fs::read_to_string(root.join("src/web/app.js")).unwrap();
    let entries: Vec<String> =
        ArenaState::LEGACY_NAMES.iter().map(|(old, new)| format!("{old}: '{}'", new.key())).collect();
    let expected = format!("const legacy = {{ {} }};", entries.join(", "));
    assert!(dashboard.contains(&expected), "src/web/app.js must contain: {expected}");
}

/// The punching bag's GATT UUIDs are defined by its firmware (`punching_bag/punching_bag.ino`);
/// the brain (`ble_manager.rs`) and the Python tools that talk to the bag (`simulator/live/bridge.py`,
/// `scan_ble.py`) copy them. Same characteristic, same UUID everywhere.
#[test]
fn bag_ble_uuids_match_the_firmware() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("..");
    let ino = fs::read_to_string(root.join("punching_bag/punching_bag.ino")).unwrap();
    let fw = |name: &str| -> String {
        let line = ino.lines().find(|l| l.contains(&format!("{name} ="))).unwrap_or_else(|| panic!("{name} in firmware"));
        line.split('"').nth(1).unwrap().to_lowercase()
    };
    let brain = fs::read_to_string(root.join("brain-rs/src/services/ble_manager.rs")).unwrap();
    let rust_uuid = |name: &str| -> String {
        let line = brain.lines().find(|l| l.contains(&format!("const {name}: Uuid"))).unwrap();
        let hex: String = line.split("0x").nth(1).unwrap().chars().filter(|c| c.is_ascii_hexdigit()).collect();
        let h = hex.to_lowercase();
        format!("{}-{}-{}-{}-{}", &h[0..8], &h[8..12], &h[12..16], &h[16..20], &h[20..32])
    };
    for (fw_name, rust_name) in [
        ("SW_ACCEL_CHAR_UUID", "ACCELERATION_UUID"),
        ("SW_ALPHA_CHAR_UUID", "ALPHA_UUID"),
        ("SW_THRESHOLD_CHAR_UUID", "THRESHOLD_UUID"),
        ("SW_FIGHT_MODE_CHAR_UUID", "FIGHT_MODE_UUID"),
    ] {
        let want = fw(fw_name);
        assert_eq!(rust_uuid(rust_name), want, "ble_manager {rust_name} vs firmware {fw_name}");
        for tool in ["simulator/live/bridge.py", "scan_ble.py"] {
            let text = fs::read_to_string(root.join(tool)).unwrap().to_lowercase();
            assert!(text.contains(&want), "{tool} lacks {fw_name} {want}");
        }
    }
}
