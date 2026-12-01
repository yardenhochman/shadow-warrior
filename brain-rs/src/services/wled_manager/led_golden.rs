//! Golden frames of the realtime LED path: the shared input script (`led/testdata/script.json`)
//! as bus events through [`Scene`] (event drain, `LiveInputs`, one compositor per strip),
//! hashed per case and compared with `led/testdata/golden.txt`.
//!
//! The same file is checked by the `led` crate's parity test and by the wasm build in the browser
//! simulator (`simulator/web/test/led_parity.mjs`), so brain, crate and sim agree byte for byte.
//! Regenerate only on purpose (a deliberate look change): `LED_GOLDEN_WRITE=1 cargo test led_golden`.
use super::*;
use crate::core::EventBus;
use crate::led::presets::PresetId;
use rand::SeedableRng;
use std::path::Path;

fn script() -> serde_json::Value {
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("led/testdata/script.json");
    serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap()
}

/// FNV-1a 32 (cheap to compute in JS too).
fn fnv(h: &mut u32, bytes: &[u8]) {
    for &b in bytes {
        *h ^= u32::from(b);
        *h = h.wrapping_mul(0x0100_0193);
    }
}

fn event(e: &serde_json::Value) -> Event {
    let f = |k: &str| e[k].as_f64().unwrap() as f32;
    if let Some(v) = e.get("energy") {
        Event::EnergyChanged { energy: v[0].as_f64().unwrap() as f32, max_energy: v[1].as_f64().unwrap() as f32 }
    } else if e.get("shout_level").is_some() {
        Event::ShoutLevel { level: f("shout_level"), db_above_floor: 20.0 }
    } else if e.get("shout").is_some() {
        Event::shout_detected(f("shout"), 0.5, -20.0)
    } else if e.get("punch").is_some() {
        Event::PunchScored { points: 0.0, intensity: f("punch") }
    } else {
        panic!("unknown script event {e}")
    }
}

/// Hash of every frame of the script for one state / preset (`None` = classic look), each
/// controller's frame in turn.
fn run(state: ArenaState, preset: Option<PresetId>, controllers: &[Vec<ColumnLayout>]) -> String {
    run_script(script(), &LedConfig::default(), state, preset, controllers)
}

/// The heavy-signature script (`led/testdata/signatures.json`) with `led.heavy_signatures` on.
fn run_signatures(preset: Option<PresetId>, controllers: &[Vec<ColumnLayout>]) -> String {
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("led/testdata/signatures.json");
    let s = serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
    let led = LedConfig { heavy_signatures: true, ..LedConfig::default() };
    run_script(s, &led, ArenaState::Fight, preset, controllers)
}

fn run_script(s: serde_json::Value, led: &LedConfig, state: ArenaState, preset: Option<PresetId>, controllers: &[Vec<ColumnLayout>]) -> String {
    let list: Vec<PresetId> = preset.into_iter().collect();
    let sel = Arc::new(PresetSelector::with_rng(list.clone(), list, None, rand::rngs::StdRng::seed_from_u64(1)));
    let mut scene = Scene::with_presets(state, led, sel);
    let bus = EventBus::new(256);
    let mut rx = bus.subscribe();
    let dts: Vec<f32> = s["dt"].as_array().unwrap().iter().map(|v| v.as_f64().unwrap() as f32).collect();
    let events = s["events"].as_array().unwrap();
    let mut h = 0x811c_9dc5u32;
    let mut next = 0;
    for f in 0..s["frames"].as_u64().unwrap() as usize {
        while next < events.len() && events[next]["f"].as_u64().unwrap() as usize == f {
            bus.publish(event(&events[next]));
            next += 1;
        }
        scene.drain_events(&mut rx);
        let dt = dts[f % dts.len()];
        let inputs = scene.begin_frame(dt);
        for (idx, strips) in controllers.iter().enumerate() {
            fnv(&mut h, &scene.render(idx, strips, &inputs, dt));
        }
    }
    format!("{h:08x}")
}

/// The script's layout: one controller per column, 5 x 180, no reverse (frames = columns in order).
fn columns() -> Vec<Vec<ColumnLayout>> {
    (0..5).map(|c| vec![ColumnLayout::new(c, 5, 180, false)]).collect()
}

/// Multi-strip controllers with a reversed strip and an odd length (brain-only case).
fn mixed() -> Vec<Vec<ColumnLayout>> {
    vec![
        vec![ColumnLayout::new(0, 4, 180, false), ColumnLayout::new(1, 4, 180, true)],
        vec![ColumnLayout::new(2, 4, 120, false)],
        vec![ColumnLayout::new(3, 4, 180, true)],
    ]
}

fn cases() -> Vec<(String, String)> {
    let mut out = Vec::new();
    for (state, mode) in [(ArenaState::Shout, "shout"), (ArenaState::Fight, "fight")] {
        let presets = std::iter::once(None).chain(PresetId::ALL.into_iter().map(Some));
        for p in presets {
            let name = p.map_or("classic", PresetId::name);
            out.push((format!("{mode} {name}"), run(state, p, &columns())));
        }
        out.push((format!("{mode} inferno mixed-layout"), run(state, Some(PresetId::Inferno), &mixed())));
        out.push((format!("{mode} classic mixed-layout"), run(state, None, &mixed())));
    }
    for p in std::iter::once(None).chain(PresetId::ALL.into_iter().map(Some)) {
        let name = p.map_or("classic", PresetId::name);
        out.push((format!("fight {name} heavy-signatures"), run_signatures(p, &columns())));
    }
    out.push(("fight inferno mixed-layout heavy-signatures".into(), run_signatures(Some(PresetId::Inferno), &mixed())));
    out.push(("fight classic mixed-layout heavy-signatures".into(), run_signatures(None, &mixed())));
    out
}

#[test]
fn led_golden_frames_are_unchanged() {
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("led/testdata/golden.txt");
    let got: String = cases().into_iter().map(|(k, h)| format!("{k} {h}\n")).collect();
    if std::env::var_os("LED_GOLDEN_WRITE").is_some() {
        std::fs::write(&path, &got).unwrap();
        return;
    }
    let want = std::fs::read_to_string(&path).unwrap();
    assert_eq!(got, want, "LED frames changed (golden {})", path.display());
}

/// The renderer's default style is the brain's `led:` config default (the simulator uses it).
#[test]
fn renderer_style_defaults_are_the_config_defaults() {
    assert_eq!(scene_style(&LedConfig::default()), SceneStyle::default());
}
