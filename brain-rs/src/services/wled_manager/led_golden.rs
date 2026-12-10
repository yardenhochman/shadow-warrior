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
        Event::PunchScored { points: 0.0, intensity: f("punch"), strong: f("punch") >= 75.0, timing: 1.0, fall_sec: 0.0, festive: 0.0 }
    } else {
        panic!("unknown script event {e}")
    }
}

/// The default LED config with the punch of before 8.12 (`led.punch_fx.v2` 0): golden.txt pins that look; Punch v2 is the default now.
fn old_punch() -> LedConfig {
    with_old_punch(&LedConfig::default())
}

/// `led` with `led.punch_fx.v2` 0 unless the config sets it, and FIGHT without the red shout bar (`led.fight_shout_red` 0, 10.12): the tests
/// of the old punch (flash, rise, falling segment, echoes) and of the FIGHT look before the red bar (golden.txt, sim_parity.json) use it.
pub(super) fn with_old_punch(led: &LedConfig) -> LedConfig {
    let mut led = led.clone();
    led.punch_fx.entry("v2".to_string()).or_insert(serde_json::json!(0));
    led.fight_shout_red = 0.0;
    led
}

/// Hash of every frame of the script for one state / preset (`None` = classic look), each
/// controller's frame in turn.
fn run(state: ArenaState, preset: Option<PresetId>, controllers: &[Vec<ColumnLayout>]) -> String {
    // the older SHOUT look: led/testdata/golden.txt is shared with the led crate's own arena test (brain == renderer); the lab
    // look has its own golden there (`arena::tests::lab_shout_golden`)
    run_script(script(), &LedConfig { shout_lab_look: false, ..old_punch() }, state, preset, controllers)
}

/// The heavy-signature script (`led/testdata/signatures.json`) with `led.heavy_signatures` on.
fn run_signatures(preset: Option<PresetId>, controllers: &[Vec<ColumnLayout>]) -> String {
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("led/testdata/signatures.json");
    let s = serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
    let led = LedConfig { heavy_signatures: true, ..old_punch() };
    run_script(s, &led, ArenaState::Fight, preset, controllers)
}

fn run_script(s: serde_json::Value, led: &LedConfig, state: ArenaState, preset: Option<PresetId>, controllers: &[Vec<ColumnLayout>]) -> String {
    let mut h = 0x811c_9dc5u32;
    run_frames(s, led, state, preset, controllers, None, |_, _, rgb| fnv(&mut h, rgb));
    format!("{h:08x}")
}

/// The script through [`Scene`] as the realtime loop drives it (event drain, inputs, beat layer
/// when `beat` is on per [`beat_for`], render per controller); `each(frame, controller, rgb)`.
fn run_frames(
    s: serde_json::Value,
    led: &LedConfig,
    state: ArenaState,
    preset: Option<PresetId>,
    controllers: &[Vec<ColumnLayout>],
    beat: Option<&BeatSource>,
    each: impl FnMut(usize, usize, &[u8]),
) {
    let list: Vec<PresetId> = preset.into_iter().collect();
    let sel = Arc::new(PresetSelector::with_rng(list.clone(), list, None, rand::rngs::StdRng::seed_from_u64(1)));
    run_frames_sel(s, led, state, sel, controllers, beat, each);
}

/// [`run_frames`] with a given preset selector (its enabled lists and FIGHT look).
fn run_frames_sel(
    s: serde_json::Value,
    led: &LedConfig,
    state: ArenaState,
    sel: Arc<PresetSelector>,
    controllers: &[Vec<ColumnLayout>],
    beat: Option<&BeatSource>,
    mut each: impl FnMut(usize, usize, &[u8]),
) {
    let mut scene = Scene::with_presets(state, led, sel);
    if let Some(source) = beat_for(led, state, beat) {
        scene.set_beat(source, led);
    }
    let bus = EventBus::new(256);
    let mut rx = bus.subscribe();
    let dts: Vec<f32> = s["dt"].as_array().unwrap().iter().map(|v| v.as_f64().unwrap() as f32).collect();
    let events = s["events"].as_array().unwrap();
    let mut next = 0;
    for f in 0..s["frames"].as_u64().unwrap() as usize {
        while next < events.len() && events[next]["f"].as_u64().unwrap() as usize == f {
            bus.publish(event(&events[next]));
            if let Some(power) = events[next].get("detected").and_then(|v| v.as_f64()) {
                bus.publish(Event::PunchDetected { power: power as f32, acceleration: crate::core::events::AccelerationData { x: 0.0, y: 0.0, z: 0.0, magnitude: 0.0, timestamp: chrono::Utc::now() } });
            }
            next += 1;
        }
        scene.drain_events(&mut rx);
        let dt = dts[f % dts.len()];
        let inputs = scene.begin_frame(dt);
        scene.begin_beat(dt, || controllers.iter().flatten().map(|s| s.columns_total).max().unwrap_or(0));
        for (idx, strips) in controllers.iter().enumerate() {
            each(f, idx, &scene.render(idx, strips, &inputs, dt));
        }
    }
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

/// A beat source playing `file` from 0.3 s on a 120 bpm grid (and the handle to move the clock).
fn beat_source(file: &str) -> (BeatSource, Arc<crate::services::music_manager::FixedPosition>) {
    let (clock, pos) = crate::services::music_manager::MusicClock::fixed(file, 0.3);
    let grid = crate::led::beat::BeatGrid { beats: (0..200).map(|i| i as f64 * 0.5).collect(), accent: vec![0.8; 200], ..Default::default() };
    let grids = std::collections::HashMap::from([("song.mp3".to_string(), Arc::new(grid))]);
    (BeatSource { clock, grids: Arc::new(grids) }, pos)
}

/// Every frame of the script, per (frame, controller).
fn frames(led: &LedConfig, preset: Option<PresetId>, controllers: &[Vec<ColumnLayout>], beat: Option<&BeatSource>) -> Vec<Vec<u8>> {
    let mut out = Vec::new();
    run_frames(script(), led, ArenaState::Fight, preset, controllers, beat, |_, _, rgb| out.push(rgb.to_vec()));
    out
}

/// With `led.beat_layer` off the FIGHT frames are byte-identical to the golden frames, even with music playing and a grid
/// for it. (On by default since 5.12: the brain drives the strip with the sim's beat dance, mode 2, drums 2.)
#[test]
fn beat_layer_off_leaves_the_frames_byte_identical() {
    let d = LedConfig::default();
    assert!(d.beat_layer && d.beat_dance == 2 && d.drum_hits == 2, "on by default, the sim's mode 2 with Yarden's drum pick");
    assert_eq!(d.beat_latency, 0.0);
    let off = with_old_punch(&LedConfig { beat_layer: false, ..d });
    let (source, _) = beat_source("song.mp3");
    for (preset, controllers) in [(None, columns()), (Some(PresetId::Inferno), mixed())] {
        assert_eq!(
            frames(&off, preset, &controllers, Some(&source)),
            frames(&off, preset, &controllers, None),
        );
    }
    // and the hash of that path is the checked-in golden
    let golden = std::fs::read_to_string(Path::new(env!("CARGO_MANIFEST_DIR")).join("led/testdata/golden.txt")).unwrap();
    let mut h = 0x811c_9dc5u32;
    run_frames(script(), &off, ArenaState::Fight, None, &columns(), Some(&source), |_, _, rgb| fnv(&mut h, rgb));
    assert!(golden.contains(&format!("fight classic {h:08x}\n")), "fight classic {h:08x} not in golden.txt");
}

/// On: FIGHT gets brighter lower lights (never dimmer anywhere), drawn at the floor of reversed
/// strips too; SHOUT, no music, or a file without a grid stay byte-identical.
#[test]
fn beat_layer_on_adds_light_at_the_floor_only_in_fight_with_music() {
    // the activity meter off (max tier 0, the pre-meter look): with it the script's punches grow the dance to the whole strip
    // (Yarden 6.12; wled_manager::meter_strip checks that)
    let on = LedConfig { beat_layer: true, meter_max_tier: 0, ..LedConfig::default() };
    let layout = mixed();
    let (source, pos) = beat_source("song.mp3");
    let base = frames(&on, None, &layout, None);
    let lit = frames(&on, None, &layout, Some(&source));
    assert_eq!(base.len(), lit.len());
    let mut changed = 0;
    for (b, l) in base.iter().zip(&lit) {
        assert!(b.iter().zip(l).all(|(x, y)| y >= x), "the beat layer only adds light");
        changed += (b != l) as usize;
    }
    assert!(changed > base.len() / 2, "drawn in most frames ({changed}/{})", base.len());
    // controller 0: strip 0 (column 0, LED 0 first) then strip 1 (column 1, reversed: its floor
    // is the end of the frame); the top of each strip is untouched
    let n = 180 * 3;
    let (mut floor_fwd, mut floor_rev, mut top) = (0, 0, 0);
    for (b, l) in base.iter().zip(&lit).step_by(layout.len()) {
        let diff = |r: std::ops::Range<usize>| r.filter(|&i| b[i] != l[i]).count();
        floor_fwd += diff(0..30);
        floor_rev += diff(2 * n - 30..2 * n);
        top += diff(n - 30..n) + diff(n..n + 30);
    }
    assert!(floor_fwd > 0 && floor_rev > 0, "floor of both strips lit ({floor_fwd}, {floor_rev})");
    assert_eq!(top, 0, "the top of the strips stays as it was");

    pos.set(None);
    assert_eq!(frames(&on, None, &layout, Some(&source)), base, "no music: nothing drawn");
    let (other, _) = beat_source("no-grid.mp3");
    assert_eq!(frames(&on, None, &layout, Some(&other)), base, "no grid for the file: nothing drawn");
    let mut shout = Vec::new();
    run_frames(script(), &on, ArenaState::Shout, None, &layout, Some(&source), |_, _, rgb| shout.push(rgb.to_vec()));
    let mut shout_base = Vec::new();
    run_frames(script(), &on, ArenaState::Shout, None, &layout, None, |_, _, rgb| shout_base.push(rgb.to_vec()));
    assert_eq!(shout, shout_base, "SHOUT has no beat layer");
}

/// A punch makes the beat layer bigger: the same frames with the script's punches as
/// `PunchDetected` light more LEDs than without.
#[test]
fn punches_boost_the_beat_layer() {
    let on = LedConfig { beat_layer: true, ..LedConfig::default() };
    let layout = columns();
    let lit_sum = |punch: bool| -> u64 {
        let (source, _) = beat_source("song.mp3");
        let mut s = script();
        if punch {
            for e in s["events"].as_array_mut().unwrap() {
                if e.get("punch").is_some() {
                    e["detected"] = serde_json::json!(90.0);
                }
            }
        }
        let mut sum = 0u64;
        run_frames(s, &on, ArenaState::Fight, None, &layout, Some(&source), |_, _, rgb| sum += rgb.iter().map(|&x| x as u64).sum::<u64>());
        sum
    };
    assert!(lit_sum(true) > lit_sum(false));
}

/// The checked-in golden hash of one case ("fight neon_dojo", ...).
fn golden_line(key: &str) -> String {
    let golden = std::fs::read_to_string(Path::new(env!("CARGO_MANIFEST_DIR")).join("led/testdata/golden.txt")).unwrap();
    golden.lines().find_map(|l| l.strip_prefix(key).and_then(|r| r.strip_prefix(' ')).map(str::to_string)).unwrap_or_else(|| panic!("no golden line {key}"))
}

/// Hash of the script through a selector with these enabled lists and `led.fight_look` (the golden's look: older SHOUT, old punch).
fn run_look(state: ArenaState, shout: &[PresetId], fight: &[PresetId], look: &str, sig: bool) -> String {
    let base = LedConfig { shout_lab_look: false, heavy_signatures: sig, fight_look: look.to_string(), ..old_punch() };
    let sel = Arc::new(
        PresetSelector::with_rng(shout.to_vec(), fight.to_vec(), None, rand::rngs::StdRng::seed_from_u64(1))
            .with_fight_look(crate::led::presets::parse_fight_look(&base.fight_look)),
    );
    let s = if sig {
        serde_json::from_str(&std::fs::read_to_string(Path::new(env!("CARGO_MANIFEST_DIR")).join("led/testdata/signatures.json")).unwrap()).unwrap()
    } else {
        script()
    };
    let mut h = 0x811c_9dc5u32;
    run_frames_sel(s, &base, state, sel, &columns(), None, |_, _, rgb| fnv(&mut h, rgb));
    format!("{h:08x}")
}

/// `led.fight_look` (Yarden 10.12, the simulator's saved Fight look): FIGHT is drawn in that preset byte for byte as a fight the
/// picker gave that preset (the golden lines, which the simulator's wasm also checks: test/led_parity.mjs, and its fightPin draws
/// FIGHT with exactly that renderer preset: test/fight_pin.mjs), whatever the enabled list says; SHOUT never sees it.
#[test]
fn fight_look_draws_fight_in_its_preset_as_the_golden_frames() {
    let all = PresetId::ALL.to_vec();
    for p in PresetId::ALL {
        // every preset enabled: the picker enters inferno, the strip shows the look
        assert_eq!(run_look(ArenaState::Fight, &all, &all, p.name(), false), golden_line(&format!("fight {}", p.name())), "fight look {}", p.name());
        assert_eq!(run_look(ArenaState::Fight, &all, &all, p.name(), true), golden_line(&format!("fight {} heavy-signatures", p.name())), "fight look {} with heavy signatures", p.name());
        // an empty fight list (the classic ember fight) still shows the look, as the sim's fightPin over the classic pin
        assert_eq!(run_look(ArenaState::Fight, &all, &[], p.name(), false), golden_line(&format!("fight {}", p.name())), "fight look {} over the classic list", p.name());
        // SHOUT is the picker's, with or without a fight look
        assert_eq!(run_look(ArenaState::Shout, &[PresetId::Storm], &all, p.name(), false), golden_line("shout storm"), "SHOUT ignores fight look {}", p.name());
    }
    assert_eq!(run_look(ArenaState::Fight, &all, &all, "classic", false), golden_line("fight classic"), "classic = the ember fight");
    assert_eq!(run_look(ArenaState::Fight, &all, &all, " Neon ", false), golden_line("fight neon_dojo"), "names match loosely, as the lists");
    // none or an unknown name: the picker's fight, byte-identical to before the key existed
    for none in ["", "nope"] {
        assert_eq!(run_look(ArenaState::Fight, &all, &all, none, false), golden_line("fight inferno"), "fight look {none:?}: the picker's inferno");
        assert_eq!(run_look(ArenaState::Fight, &[PresetId::IceGhost], &[PresetId::IceGhost], none, false), golden_line("fight ice_ghost"));
        assert_eq!(run_look(ArenaState::Fight, &[], &[], none, false), golden_line("fight classic"));
    }
}

/// The station's real path: `PresetSelector::from_config` of the default config (and of config.yaml, the seed) draws FIGHT in neon_dojo.
#[test]
fn the_default_config_draws_fight_in_neon_dojo() {
    let d = LedConfig::default();
    assert_eq!(d.fight_look, "neon_dojo", "Yarden 10.12: the punch stage in Neon dojo by default");
    let yaml = crate::config::Config::load_with(&Path::new(env!("CARGO_MANIFEST_DIR")).join("config.yaml"), &[]).unwrap();
    assert_eq!(yaml.led.fight_look, "neon_dojo", "config.yaml says it too");
    for led in [d.clone(), yaml.led.clone()] {
        let sel = PresetSelector::from_config(&led, None);
        assert_eq!(sel.fight_look(), Some(Some(PresetId::NeonDojo)));
        let led = LedConfig { shout_lab_look: false, ..with_old_punch(&led) };
        let mut h = 0x811c_9dc5u32;
        run_frames_sel(script(), &led, ArenaState::Fight, Arc::new(PresetSelector::from_config(&led, None)), &columns(), None, |_, _, rgb| fnv(&mut h, rgb));
        assert_eq!(format!("{h:08x}"), golden_line("fight neon_dojo"));
    }
    // and with the key emptied the station's fight is the picker's inferno again, byte for byte
    let off = LedConfig { shout_lab_look: false, fight_look: String::new(), ..old_punch() };
    let mut h = 0x811c_9dc5u32;
    run_frames_sel(script(), &off, ArenaState::Fight, Arc::new(PresetSelector::from_config(&off, None)), &columns(), None, |_, _, rgb| fnv(&mut h, rgb));
    assert_eq!(format!("{h:08x}"), golden_line("fight inferno"));
}

/// Everything around the FIGHT stage goes on as without the look (the sim's fightBase): the picker's current preset and its event,
/// the COOLDOWN colour, the API's `fight`; a forced preset or a full bar does not cut a fight in its own look; the API reports it.
#[test]
fn fight_look_leaves_the_picker_cooldown_and_api_as_without_it() {
    let bus: SharedEventBus = Arc::new(EventBus::new(64));
    let mut rx = bus.subscribe();
    let led = LedConfig::default();
    let sel = Arc::new(PresetSelector::from_config(&led, Some(bus.clone())));
    let mut fight = Scene::with_presets(ArenaState::Fight, &led, sel.clone());
    assert_eq!(fight.active(), Some(PresetId::NeonDojo), "the strip shows the look");
    assert_eq!(sel.current(crate::led::presets::Mode::Fight), Some(PresetId::Inferno), "the picker entered inferno as always");
    let mut events = Vec::new();
    while let Some(e) = rx.try_recv() {
        if let Event::PresetChanged { mode, preset } = e {
            events.push((mode, preset));
        }
    }
    assert_eq!(events, vec![("fight".to_string(), "inferno".to_string())], "PresetChanged is the picker's, as without the look");
    // a forced preset (dashboard / API) and a full bar do not cut it
    sel.force(crate::led::presets::Mode::Fight, PresetId::Storm);
    fight.begin_frame(0.033);
    assert_eq!(fight.active(), Some(PresetId::NeonDojo), "a fight in its own look is never cut");
    assert_eq!((sel.current(crate::led::presets::Mode::Fight), sel.fight_look()), (Some(PresetId::Storm), Some(Some(PresetId::NeonDojo))));
    // COOLDOWN fades in the colour of the picker's fight preset, exactly as without the look
    let fresh = Arc::new(PresetSelector::from_config(&led, None));
    let _ = Scene::with_presets(ArenaState::Fight, &led, fresh.clone());
    let plain = Arc::new(PresetSelector::from_config(&LedConfig { fight_look: String::new(), ..led.clone() }, None));
    let _ = Scene::with_presets(ArenaState::Fight, &led, plain.clone());
    let colour = |sel: Arc<PresetSelector>| match Scene::with_presets(ArenaState::Cooldown, &led, sel) {
        Scene::Cooldown { colour, .. } => colour,
        _ => unreachable!(),
    };
    assert_eq!(colour(fresh), colour(plain.clone()));
    assert_eq!(colour(plain), shadow_warrior_led::cooldown::scene_colour(Some(PresetId::Inferno)));
    assert_ne!(shadow_warrior_led::cooldown::scene_colour(Some(PresetId::Inferno)), shadow_warrior_led::cooldown::scene_colour(Some(PresetId::NeonDojo)), "the check above can tell them apart");
    // SHOUT never shows it
    let mut shout = Scene::with_presets(ArenaState::Shout, &led, Arc::new(PresetSelector::with_rng(vec![PresetId::Storm], PresetId::ALL.to_vec(), None, rand::rngs::StdRng::seed_from_u64(2)).with_fight_look(Some(Some(PresetId::NeonDojo)))));
    shout.begin_frame(0.033);
    assert_eq!(shout.active(), Some(PresetId::Storm));
    assert_eq!(crate::led::presets::parse_fight_look("classic"), Some(None));
    assert_eq!(crate::led::presets::parse_fight_look("bogus"), None);
}
