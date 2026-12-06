//! Parity: the shared input script (`testdata/script.json`) through [`ArenaScene`] gives the
//! frame hashes of `testdata/golden.txt`, the file the brain's realtime path
//! (`wled_manager::led_golden`) and the wasm build (`simulator/web/test/led_parity.mjs`) are
//! checked against too.
use super::*;
use crate::layers::ShoutTankStyle;

fn testdata(name: &str) -> String {
    std::fs::read_to_string(std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("testdata").join(name)).unwrap()
}

/// FNV-1a 32, as the brain test and the JS test compute it.
fn fnv(h: &mut u32, bytes: &[u8]) {
    for &b in bytes {
        *h ^= u32::from(b);
        *h = h.wrapping_mul(0x0100_0193);
    }
}

fn run(mode: Mode, preset: Option<PresetId>, controllers: &[Vec<ColumnLayout>]) -> String {
    run_script("script.json", &SceneStyle::default(), mode, preset, controllers)
}

fn run_script(script: &str, style: &SceneStyle, mode: Mode, preset: Option<PresetId>, controllers: &[Vec<ColumnLayout>]) -> String {
    let s: serde_json::Value = serde_json::from_str(&testdata(script)).unwrap();
    let mut scene = ArenaScene::new(mode, style, preset);
    let dts: Vec<f32> = s["dt"].as_array().unwrap().iter().map(|v| v.as_f64().unwrap() as f32).collect();
    let events = s["events"].as_array().unwrap();
    let (mut h, mut next) = (0x811c_9dc5u32, 0);
    for f in 0..s["frames"].as_u64().unwrap() as usize {
        while next < events.len() && events[next]["f"].as_u64().unwrap() as usize == f {
            let e = &events[next];
            let num = |k: &str| e[k].as_f64().unwrap() as f32;
            let inp = scene.inputs();
            if let Some(v) = e.get("energy") {
                inp.on_energy(v[0].as_f64().unwrap() as f32, v[1].as_f64().unwrap() as f32);
            } else if e.get("shout_level").is_some() {
                inp.on_shout_level(num("shout_level"));
            } else if e.get("shout").is_some() {
                inp.on_shout(num("shout"));
            } else {
                inp.on_punch(num("punch"));
            }
            next += 1;
        }
        let dt = dts[f % dts.len()];
        let inputs = scene.begin_frame(dt);
        for (idx, strips) in controllers.iter().enumerate() {
            fnv(&mut h, &scene.render(idx, strips, &inputs, dt));
        }
    }
    format!("{h:08x}")
}

#[test]
fn script_frames_match_the_golden_hashes() {
    let columns: Vec<Vec<ColumnLayout>> = (0..5).map(|c| vec![ColumnLayout::new(c, 5, 180, false)]).collect();
    let mixed = vec![
        vec![ColumnLayout::new(0, 4, 180, false), ColumnLayout::new(1, 4, 180, true)],
        vec![ColumnLayout::new(2, 4, 120, false)],
        vec![ColumnLayout::new(3, 4, 180, true)],
    ];
    let mut got = String::new();
    for mode in Mode::ALL {
        for p in std::iter::once(None).chain(PresetId::ALL.into_iter().map(Some)) {
            got += &format!("{} {} {}\n", mode.as_str(), p.map_or("classic", PresetId::name), run(mode, p, &columns));
        }
        got += &format!("{} inferno mixed-layout {}\n", mode.as_str(), run(mode, Some(PresetId::Inferno), &mixed));
        got += &format!("{} classic mixed-layout {}\n", mode.as_str(), run(mode, None, &mixed));
    }
    // led.heavy_signatures on: testdata/signatures.json (14 heavies) in the fight, every look
    let sig = SceneStyle { heavy_signatures: true, ..SceneStyle::default() };
    let run_sig = |p, lay: &[Vec<ColumnLayout>]| run_script("signatures.json", &sig, Mode::Fight, p, lay);
    for p in std::iter::once(None).chain(PresetId::ALL.into_iter().map(Some)) {
        got += &format!("fight {} heavy-signatures {}\n", p.map_or("classic", PresetId::name), run_sig(p, &columns));
    }
    got += &format!("fight inferno mixed-layout heavy-signatures {}\n", run_sig(Some(PresetId::Inferno), &mixed));
    got += &format!("fight classic mixed-layout heavy-signatures {}\n", run_sig(None, &mixed));
    assert_eq!(got, testdata("golden.txt"));
}

#[test]
fn a_preset_cut_rebuilds_every_strip() {
    let strips = [ColumnLayout::new(0, 2, 30, false), ColumnLayout::new(1, 2, 30, false)];
    for mode in Mode::ALL {
        let mut scene = ArenaScene::new(mode, &SceneStyle::default(), Some(PresetId::Storm));
        let inputs = scene.begin_frame(0.033);
        assert_eq!(scene.render(0, &strips, &inputs, 0.033).len(), 180);
        assert_eq!(scene.strips_built(), 2);
        scene.set_preset(Some(PresetId::Storm));
        assert_eq!(scene.strips_built(), 2, "same preset: no cut");
        scene.set_preset(Some(PresetId::Inferno));
        assert_eq!((scene.strips_built(), scene.preset()), (0, Some(PresetId::Inferno)));
        scene.set_preset(None);
        assert_eq!(scene.render(0, &strips, &inputs, 0.033).len(), 180, "classic look");
    }
}

/// `set_shout_tank` (the simulator's sliders): a change cuts the SHOUT strips, the same values do not; in FIGHT it only
/// sets the next blast's length.
#[test]
fn the_tank_setter_cuts_the_shout_strips_and_sets_the_fight_blast() {
    let strips = [ColumnLayout::new(0, 1, 60, false)];
    let mut sc = ArenaScene::new(Mode::Shout, &SceneStyle::default(), Some(PresetId::Storm));
    let inputs = sc.begin_frame(0.033);
    sc.render(0, &strips, &inputs, 0.033);
    sc.set_shout_tank(ShoutTankStyle::default());
    assert_eq!(sc.strips_built(), 1, "same style: no cut");
    sc.set_shout_tank(ShoutTankStyle { flicker_hz: 6.0, ..ShoutTankStyle::default() });
    assert_eq!(sc.strips_built(), 0);
    let mut f = ArenaScene::new(Mode::Fight, &SceneStyle::default(), Some(PresetId::Inferno));
    f.set_shout_tank(ShoutTankStyle { blast_sec: 0.0, ..ShoutTankStyle::default() });
    f.blast();
    assert!(!f.flash_active(0, 0), "blast length 0: no blast");
}
