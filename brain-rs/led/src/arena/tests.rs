//! Parity: the shared input script (`testdata/script.json`) through [`ArenaScene`] gives the
//! frame hashes of `testdata/golden.txt`, the file the brain's realtime path
//! (`wled_manager::led_golden`) and the wasm build (`simulator/web/test/led_parity.mjs`) are
//! checked against too.
use super::*;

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

/// golden.txt is the punch of before 8.12 (Punch v2 became the default then): the golden styles switch it off explicitly.
fn old_punch(style: SceneStyle) -> SceneStyle {
    SceneStyle { punch_fx: vec![("v2".into(), 0.0)], ..style }
}

fn run(mode: Mode, preset: Option<PresetId>, controllers: &[Vec<ColumnLayout>]) -> String {
    run_script("script.json", &old_punch(SceneStyle::older_shout()), mode, preset, controllers)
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
                inp.on_shout_level(num("shout_level"), 0.0);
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
    let sig = old_punch(SceneStyle { heavy_signatures: true, ..SceneStyle::older_shout() });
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
        let mut scene = ArenaScene::new(mode, &SceneStyle::older_shout(), Some(PresetId::Storm));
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

/// Blue of LED 10 of a 60-LED strip in SHOUT, loud voice, 90% points bar (the voice stays on the bar).
fn shout_top_blue(scene: &mut ArenaScene) -> u8 {
    let strip = [ColumnLayout::new(0, 1, 60, false)];
    scene.inputs().on_energy(90.0, 100.0);
    let mut rgb = Vec::new();
    for _ in 0..40 {
        scene.inputs().on_shout_level(1.0, 0.0);
        let inputs = scene.begin_frame(0.033);
        rgb = scene.render(0, &strip, &inputs, 0.033);
    }
    rgb[10 * 3 + 2]
}

#[test]
fn the_shout_scale_scales_the_voice_meter_in_shout() {
    let full = SceneStyle { shout_meter_shout_scale: 1.0, ..SceneStyle::older_shout() };
    let b_full = shout_top_blue(&mut ArenaScene::new(Mode::Shout, &full, None));
    let b_def = shout_top_blue(&mut ArenaScene::new(Mode::Shout, &SceneStyle::older_shout(), None));
    assert!(b_full > 200, "full meter is bright cyan: {b_full}");
    let ratio = f32::from(b_def) / f32::from(b_full);
    assert!((ratio - 0.4).abs() < 0.05, "default 0.4 of full: {b_def} / {b_full}");

    // the live setter (the sim's slider) rebuilds the strips with the new strength
    let mut scene = ArenaScene::new(Mode::Shout, &full, None);
    shout_top_blue(&mut scene);
    scene.set_shout_meter_shout_scale(0.0);
    assert_eq!(scene.strips_built(), 0, "a change is a cut");
    assert!(shout_top_blue(&mut scene) < 8, "0 = no meter (only the bar's own blue)");
    scene.set_shout_meter_shout_scale(1.0);
    assert_eq!(shout_top_blue(&mut scene), b_full);
}

/// Mean of the three channels of LEDs `lo..hi` of a 180-LED column after `frames` frames at the given inputs.
fn shout_region(scene: &mut ArenaScene, energy: f32, level: f32, shout: f32, lo: usize, hi: usize) -> (f32, f32) {
    let strip = [ColumnLayout::new(0, 1, 180, false)];
    let mut rgb = Vec::new();
    for _ in 0..40 {
        scene.inputs().on_energy(energy * 1000.0, 1000.0);
        scene.inputs().on_shout_level(level, 0.0);
        if shout > 0.0 {
            scene.inputs().on_shout(shout);
        }
        let inputs = scene.begin_frame(0.033);
        rgb = scene.render(0, &strip, &inputs, 0.033);
    }
    let mean = |a: usize, b: usize| rgb[a * 3..b * 3].iter().map(|&v| f32::from(v)).sum::<f32>() / ((b - a) * 3) as f32;
    (mean(lo, hi), rgb[lo * 3..hi * 3].iter().map(|&v| f32::from(v)).fold(0.0, f32::max))
}

#[test]
fn the_fill_emphasis_makes_the_filled_part_dominant_in_every_preset() {
    for p in PresetId::ALL {
        // the build-up (flicker, electricity) off: this is about the emphasis alone (tests/shout_elec.rs has the build-up)
        let off = SceneStyle { shout_fill_boost: 0.0, shout_low_flame: 0.0, shout_meter_shout_scale: 0.0, shout_flicker: 0.0, shout_electric: 0.0, ..SceneStyle::older_shout() };
        let on = SceneStyle { shout_meter_shout_scale: 0.0, shout_low_flame: 0.0, shout_flicker: 0.0, shout_electric: 0.0, ..SceneStyle::older_shout() };
        let (m_off, _) = shout_region(&mut ArenaScene::new(Mode::Shout, &off, Some(p)), 0.5, 0.0, 0.0, 10, 86);
        let (m_on, peak) = shout_region(&mut ArenaScene::new(Mode::Shout, &on, Some(p)), 0.5, 0.0, 0.0, 10, 86);
        assert!(m_on > m_off * 1.15, "{}: filled part {m_off} -> {m_on}", p.name());
        assert!(peak >= 200.0, "{}: full brightness of the scene colour (a flicker trough may dim the last frame), peak {peak}", p.name());
        // the part above the fill stays far dimmer than the fill
        let (above, _) = shout_region(&mut ArenaScene::new(Mode::Shout, &on, Some(p)), 0.5, 0.0, 0.0, 120, 180);
        assert!(above < m_on * 0.35, "{}: above {above} vs fill {m_on}", p.name());
    }
}

#[test]
fn the_low_flame_follows_the_voice_level_and_rises_on_a_shout() {
    for p in PresetId::ALL {
        let style = SceneStyle { shout_meter_shout_scale: 0.0, ..SceneStyle::older_shout() };
        let none = SceneStyle { shout_low_flame: 0.0, ..style.clone() };
        // empty bar, so the flame is the only thing on the strip
        let (quiet, _) = shout_region(&mut ArenaScene::new(Mode::Shout, &style, Some(p)), 0.0, 0.0, 0.0, 0, 180);
        let (speech, _) = shout_region(&mut ArenaScene::new(Mode::Shout, &style, Some(p)), 0.0, 0.35, 0.0, 0, 180);
        let (shout, _) = shout_region(&mut ArenaScene::new(Mode::Shout, &style, Some(p)), 0.0, 0.9, 1.0, 0, 180);
        let (off, _) = shout_region(&mut ArenaScene::new(Mode::Shout, &none, Some(p)), 0.0, 0.9, 1.0, 0, 180);
        assert!(quiet > 1.0, "{}: the low flame is always there at rest: {quiet}", p.name());
        assert!(speech >= quiet && speech < quiet * 1.6, "{}: ordinary speech only nudges it {quiet} -> {speech}", p.name());
        assert!(shout > speech * 1.5, "{}: a shout rises strongly {speech} -> {shout}", p.name());
        assert!(off < shout, "{}: switched off {off} vs {shout}", p.name());
    }
}

#[test]
fn the_live_setter_cuts_the_shout_strips_and_ignores_the_fight() {
    let mut scene = ArenaScene::new(Mode::Shout, &SceneStyle::older_shout(), Some(PresetId::Storm));
    shout_region(&mut scene, 0.5, 0.0, 0.0, 0, 10);
    scene.set_shout_look(1.0, 1.0);
    assert_eq!(scene.strips_built(), 1, "same values: no cut");
    scene.set_shout_look(1.6, 0.5);
    assert_eq!(scene.strips_built(), 0, "a change is a cut");
    let mut fight = ArenaScene::new(Mode::Fight, &SceneStyle::older_shout(), Some(PresetId::Storm));
    shout_region(&mut fight, 0.5, 0.0, 0.0, 0, 10);
    fight.set_shout_look(0.0, 0.0);
    assert_eq!(fight.strips_built(), 1);
}

/// Strip-frame check (the sim's and the brain's renderer are the same code): while someone shouts in SHOUT the
/// lit part of the strip is the points bar (plus a low flame), not the whole strip. LEDs counted = brightest channel >= 128.
#[test]
fn a_loud_shout_in_shout_does_not_light_the_whole_strip() {
    let strip = [ColumnLayout::new(0, 1, 180, false)];
    for p in std::iter::once(None).chain(PresetId::ALL.into_iter().map(Some)) {
        for fill in [0.0f32, 0.1, 0.3, 0.6] {
            let mut scene = ArenaScene::new(Mode::Shout, &SceneStyle::older_shout(), p);
            let mut rgb = Vec::new();
            for f in 0..60 {
                scene.inputs().on_energy(fill * 1000.0, 1000.0);
                scene.inputs().on_shout_level(1.0, 0.0);
                if f % 6 == 0 {
                    scene.inputs().on_shout(1.0);
                }
                let inputs = scene.begin_frame(0.033);
                rgb = scene.render(0, &strip, &inputs, 0.033);
            }
            let lit = rgb.chunks(3).filter(|c| c.iter().copied().max().unwrap_or(0) >= 128).count() as f32;
            let top = rgb.chunks(3).skip((((fill + 0.4).min(1.0)) * 180.0) as usize).filter(|c| c.iter().copied().max().unwrap_or(0) >= 60).count();
            assert!(top <= 6, "{:?} fill {fill}: everything 40% above the bar stays (nearly) dark ({top} lit)", p.map(PresetId::name));
            assert!(lit <= fill * 180.0 + 0.25 * 180.0, "{:?} fill {fill}: {lit} LEDs lit", p.map(PresetId::name));
        }
    }
}

/// The SHOUT build-up (`led.shout_flicker`, `led.shout_electric`) off: every SHOUT frame is byte-identical to the frames before
/// it existed (the shout hashes of golden.txt at ffe20e7).
#[test]
fn the_shout_build_up_off_draws_the_frames_from_before_it() {
    let columns: Vec<Vec<ColumnLayout>> = (0..5).map(|c| vec![ColumnLayout::new(c, 5, 180, false)]).collect();
    let mixed = vec![
        vec![ColumnLayout::new(0, 4, 180, false), ColumnLayout::new(1, 4, 180, true)],
        vec![ColumnLayout::new(2, 4, 120, false)],
        vec![ColumnLayout::new(3, 4, 180, true)],
    ];
    let off = SceneStyle { shout_flicker: 0.0, shout_electric: 0.0, ..SceneStyle::older_shout() };
    let before = [
        (None, "f5fe0de4"),
        (Some(PresetId::NeonDojo), "8212eef0"),
        (Some(PresetId::Storm), "6144d717"),
        (Some(PresetId::RetroArcade), "ea83af37"),
        (Some(PresetId::IceGhost), "7148a1f0"),
        (Some(PresetId::Inferno), "bff0a4a2"),
    ];
    for (p, hash) in before {
        assert_eq!(run_script("script.json", &off, Mode::Shout, p, &columns), hash, "{p:?}");
    }
    assert_eq!(run_script("script.json", &off, Mode::Shout, Some(PresetId::Inferno), &mixed), "071c065d");
    // and the same through the live setter (the simulator's sliders)
    let mut sc = ArenaScene::new(Mode::Shout, &SceneStyle::older_shout(), Some(PresetId::Storm));
    sc.set_shout_elec(0.0, 1.0, 0.0);
    let mut sc_off = ArenaScene::new(Mode::Shout, &off, Some(PresetId::Storm));
    let lay = ColumnLayout::new(0, 1, 180, false);
    for f in 0..400 {
        let level = (f as f32 / 300.0).min(1.0);
        for s in [&mut sc, &mut sc_off] {
            s.inputs().on_energy(level * 1000.0, 1000.0);
        }
        let (a, b) = (sc.begin_frame(0.033), sc_off.begin_frame(0.033));
        assert_eq!(sc.render_strip(0, 0, &lay, &a, 0.033).to_vec(), sc_off.render_strip(0, 0, &lay, &b, 0.033).to_vec(), "frame {f}");
    }
}

/// Punch v2 is THE punch since 8.12 (Yarden: no light descends after a punch): on by default in a FIGHT scene, and `led.punch_fx.v2` 0
/// (the sim's "Punch v2" switch) brings the old punch back.
#[test]
fn punch_v2_is_the_default_and_can_be_switched_off() {
    let mut sc = ArenaScene::new(Mode::Fight, &SceneStyle::default(), None);
    assert!(sc.punch_v2_on(), "on by default");
    assert!(sc.set_punch_param("v2", 0.0));
    assert!(!sc.punch_v2_on(), "v2 0 = the old punch");
    assert!(sc.set_punch_param("v2", 1.0));
    assert!(sc.punch_v2_on());
    let off = ArenaScene::new(Mode::Fight, &SceneStyle { punch_fx: vec![("v2".into(), 0.0)], ..SceneStyle::default() }, None);
    assert!(!off.punch_v2_on(), "the style's v2 0 reaches the scene");
}
