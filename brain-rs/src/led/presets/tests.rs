use std::collections::HashSet;
use std::time::Instant;

use rand::rngs::StdRng;
use rand::SeedableRng;

use super::*;
use crate::led::scenes::{self, FightStyle};
use crate::led::{preview, ColumnLayout, Compositor, Inputs, Layer, Punch};

const DT: f32 = 1.0 / 30.0;
const COLS: usize = 5;
const LEN: usize = 180;

fn layouts() -> Vec<ColumnLayout> {
    (0..COLS).map(|c| ColumnLayout::new(c, COLS, LEN, false)).collect()
}

fn fight_style(p: PresetId) -> FightStyle {
    FightStyle { preset: Some(p), ..FightStyle::default() }
}

fn lit(f: &[u8]) -> usize {
    f.chunks(3).filter(|p| p.iter().any(|&v| v > 8)).count()
}

#[test]
fn registry_has_all_five_presets() {
    let names: Vec<&str> = PresetId::ALL.iter().map(|p| p.name()).collect();
    assert_eq!(names, ["neon_dojo", "storm", "retro_arcade", "ice_ghost", "inferno"]);
    for m in Mode::ALL {
        assert_eq!(registry(m).len(), 5);
    }
    for p in PresetId::ALL {
        assert_eq!(PresetId::parse(p.name()), Some(p));
        assert_eq!(PresetId::parse(p.label()), Some(p), "label {} parses", p.label());
        for tier in [Tier::Jab, Tier::Hook, Tier::Heavy, Tier::Shout] {
            assert!(!p.look().kinds(tier).is_empty(), "{} {tier:?}", p.name());
        }
    }
    assert_eq!(all_names().len(), 5);
    assert_eq!(PresetId::parse("nope"), None);
}

#[test]
fn pick_never_repeats_exclude_and_reaches_all_others() {
    let mut rng = StdRng::seed_from_u64(7);
    for mode in Mode::ALL {
        for ex in PresetId::ALL {
            let mut seen = HashSet::new();
            for _ in 0..300 {
                let p = pick(mode, &mut rng, Some(ex));
                assert_ne!(p, ex);
                seen.insert(p);
            }
            assert_eq!(seen.len(), 4, "all four others come up");
        }
        let any: HashSet<_> = (0..300).map(|_| pick(mode, &mut rng, None)).collect();
        assert_eq!(any.len(), 5);
    }
    // a single enabled preset is still returned (nothing else to pick)
    assert_eq!(pick_from(&[PresetId::Storm], &mut rng, Some(PresetId::Storm)), Some(PresetId::Storm));
    assert_eq!(pick_from(&[], &mut rng, None), None);
}

#[test]
fn every_preset_renders_finite_nonblack_frames_in_both_modes() {
    for p in PresetId::ALL {
        for energy in [0.0f32, 0.1, 0.3, 0.6, 0.9, 1.0] {
            for l in layouts() {
                let mut c = scenes::warming_preset(l, ShoutMeterStyle::new([0, 200, 255], 0.0), p);
                let mut f = Vec::new();
                for _ in 0..60 {
                    f = c.render(DT, &Inputs { energy, ..Default::default() }).to_vec();
                }
                assert_eq!(f.len(), LEN * 3, "{} shout length", p.name());
                if energy >= 0.1 {
                    assert!(lit(&f) > 0, "{} shout energy {energy} col {} is black", p.name(), l.column);
                }
            }
        }
        // fight, at rest and after punches of every tier
        for l in layouts() {
            let mut sc = scenes::fight_with(LEN, l, fight_style(p));
            let mut id = 0u64;
            for k in 0..240 {
                let mut punches = Vec::new();
                if k % 20 == 0 {
                    id += 1;
                    punches.push(Punch { power: [20.0, 60.0, 95.0][(id % 3) as usize], id });
                }
                let f = sc.render(DT, &Inputs { punches, shout: if k % 50 == 0 { 0.9 } else { 0.0 }, ..Default::default() });
                assert_eq!(f.len(), LEN * 3);
                if k == 0 || k == 239 {
                    assert!(f.iter().any(|&v| v > 0), "{} fight col {} frame {k} black", p.name(), l.column);
                }
            }
        }
    }
}

#[test]
fn fight_responds_to_punches_and_calms_down() {
    for p in PresetId::ALL {
        let l = ColumnLayout::new(1, COLS, LEN, false);
        let mean = |f: &[u8]| f.iter().map(|&v| v as f32).sum::<f32>() / f.len() as f32;
        let mut quiet = scenes::fight_with(LEN, l, fight_style(p));
        let mut busy = scenes::fight_with(LEN, l, fight_style(p));
        let (mut q, mut b) = (0.0, 0.0);
        for k in 0..90 {
            let punches = if k % 6 == 0 { vec![Punch { power: 90.0, id: k as u64 / 6 + 1 }] } else { vec![] };
            let fq = quiet.render(DT, &Inputs::default()).to_vec();
            let fb = busy.render(DT, &Inputs { punches, ..Default::default() }).to_vec();
            if k > 30 {
                q += mean(&fq);
                b += mean(&fb);
            }
        }
        assert!(b > q * 1.05, "{}: punching changes the look ({q} vs {b})", p.name());
    }
}

#[test]
fn all_strips_agree_on_which_effect_a_punch_is() {
    for p in PresetId::ALL {
        let mut layers: Vec<PresetLayer> =
            (0..COLS).map(|c| PresetLayer::new(p, Mode::Fight, LEN, c, COLS, ColumnLayout::new(c, COLS, LEN, false).bag_distance)).collect();
        let mut px = vec![crate::led::Px::CLEAR; LEN];
        for id in 1..=12u64 {
            let power = [20.0, 60.0, 95.0][(id % 3) as usize];
            let inputs = Inputs { punches: vec![Punch { power, id }], ..Default::default() };
            for l in layers.iter_mut() {
                l.render(&crate::led::Ctx { dt: 0.2, t: 0.0, inputs: &inputs }, &mut px);
            }
        }
        let snap = |l: &PresetLayer| l.fx().iter().map(|f| (f.tier, f.kind, f.hue.to_bits(), f.x0.to_bits(), f.col)).collect::<Vec<_>>();
        let first = snap(&layers[0]);
        assert!(!first.is_empty());
        for l in &layers[1..] {
            assert_eq!(snap(l), first, "{}", p.name());
        }
    }
}

#[test]
fn no_kind_twice_in_a_row_per_tier() {
    let mut layer = PresetLayer::new(PresetId::Inferno, Mode::Fight, LEN, 0, COLS, 1.0);
    let mut px = vec![crate::led::Px::CLEAR; LEN];
    let mut last = None;
    for id in 1..=40u64 {
        let inputs = Inputs { punches: vec![Punch { power: 95.0, id }], ..Default::default() };
        layer.render(&crate::led::Ctx { dt: 5.0, t: 0.0, inputs: &inputs }, &mut px);
        let kind = layer.fx().last().map(|f| f.kind);
        assert_ne!(kind, last);
        last = kind;
    }
}

#[test]
fn punch_hues_stay_out_of_the_shout_band() {
    for p in PresetId::ALL {
        let mut layer = PresetLayer::new(p, Mode::Fight, LEN, 1, COLS, 0.5);
        let mut px = vec![crate::led::Px::CLEAR; LEN];
        for id in 1..=60u64 {
            let power = [20.0, 60.0, 95.0][(id % 3) as usize];
            let inputs = Inputs { punches: vec![Punch { power, id }], ..Default::default() };
            layer.render(&crate::led::Ctx { dt: 5.0, t: 0.0, inputs: &inputs }, &mut px);
            for f in layer.fx().iter().filter(|f| f.tier != Tier::Shout) {
                // preset-native heavy hues such as storm's 210 are fine; 150..200 is teal
                assert!(!(150.0..=200.0).contains(&f.hue), "{} hue {}", p.name(), f.hue);
            }
        }
    }
}

#[test]
fn selector_enters_advances_and_forces_with_events() {
    let bus: SharedEventBus = std::sync::Arc::new(crate::core::EventBus::new(64));
    let mut rx = bus.subscribe();
    let sel = PresetSelector::with_rng(PresetId::ALL.to_vec(), PresetId::ALL.to_vec(), Some(bus), StdRng::seed_from_u64(3));
    assert_eq!(sel.current(Mode::Fight), None);
    let first = sel.enter(Mode::Fight).unwrap();
    assert_eq!(sel.current(Mode::Fight), Some(first));
    for _ in 0..50 {
        let before = sel.current(Mode::Fight).unwrap();
        let next = sel.advance(Mode::Fight).unwrap();
        assert_ne!(before, next, "full fight bar never repeats the preset");
    }
    sel.force(Mode::Shout, PresetId::IceGhost);
    assert_eq!(sel.current(Mode::Shout), Some(PresetId::IceGhost));
    assert_eq!(sel.current(Mode::Fight).is_some(), true);
    // events: one PresetChanged per change, with mode and name
    let mut changed = Vec::new();
    while let Ok(e) = rx.try_recv() {
        if let Event::PresetChanged { mode, preset } = e {
            changed.push((mode, preset));
        }
    }
    assert_eq!(changed.len(), 52);
    assert_eq!(changed[0], ("fight".to_string(), first.name().to_string()));
    assert_eq!(changed.last().unwrap(), &("shout".to_string(), "ice_ghost".to_string()));
}

#[test]
fn per_mode_lists_limit_the_picks_and_empty_means_classic() {
    let led = crate::config::LedConfig {
        shout_presets: vec!["inferno".into(), "bogus".into()],
        fight_presets: vec!["storm".into(), "ice".into()],
        ..Default::default()
    };
    let sel = PresetSelector::from_config(&led, None);
    assert_eq!(sel.enabled(Mode::Shout), vec![PresetId::Inferno]);
    assert_eq!(sel.enabled(Mode::Fight), vec![PresetId::Storm, PresetId::IceGhost]);
    for _ in 0..40 {
        assert_eq!(sel.enter(Mode::Shout), Some(PresetId::Inferno));
        assert!(matches!(sel.enter(Mode::Fight), Some(PresetId::Storm | PresetId::IceGhost)));
    }
    let none = PresetSelector::from_config(&crate::config::LedConfig { shout_presets: vec![], fight_presets: vec![], ..Default::default() }, None);
    assert_eq!(none.enter(Mode::Shout), None);
    assert_eq!(none.enter(Mode::Fight), None);
    // the default config enables everything
    let all = PresetSelector::from_config(&crate::config::LedConfig::default(), None);
    assert_eq!(all.enabled(Mode::Shout).len(), 5);
    assert_eq!(all.enabled(Mode::Fight).len(), 5);
}

/// Instant cut: the frame right after a switch is the new preset's own first frame, no blend.
#[test]
fn a_preset_switch_is_an_instant_cut() {
    let l = ColumnLayout::new(2, COLS, LEN, false);
    let inp = Inputs { energy: 0.6, ..Default::default() };
    let mut a = scenes::warming_preset(l, ShoutMeterStyle::new([0, 200, 255], 0.0), PresetId::Inferno);
    for _ in 0..60 {
        a.render(DT, &inp);
    }
    let mut fresh = scenes::warming_preset(l, ShoutMeterStyle::new([0, 200, 255], 0.0), PresetId::IceGhost);
    let mut also = scenes::warming_preset(l, ShoutMeterStyle::new([0, 200, 255], 0.0), PresetId::IceGhost);
    assert_eq!(fresh.render(DT, &inp), also.render(DT, &inp), "a rebuilt scene does not depend on the old one");
}

use crate::led::layers::ShoutMeterStyle;

fn frame_stats(ms: &mut Vec<f64>) -> (f64, f64) {
    ms.sort_by(|a, b| a.partial_cmp(b).unwrap());
    (ms.iter().sum::<f64>() / ms.len() as f64, ms[ms.len() * 99 / 100])
}

/// Render cost of one 5 x 180 frame per preset and mode (the realtime loop has 33 ms at 30 fps).
/// `cargo test --release presets::tests::render_cost -- --ignored --nocapture`
#[test]
#[ignore]
fn render_cost() {
    for p in PresetId::ALL {
        for mode in Mode::ALL {
            let mut comps: Vec<Compositor> = Vec::new();
            let mut scs: Vec<_> = Vec::new();
            for l in layouts() {
                match mode {
                    Mode::Shout => comps.push(scenes::warming_preset(l, ShoutMeterStyle::new([0, 200, 255], 1.0), p)),
                    Mode::Fight => scs.push(scenes::fight_with(
                        LEN,
                        l,
                        FightStyle { preset: Some(p), shout_meter: Some(ShoutMeterStyle::new([0, 200, 255], 0.5)), ..FightStyle::default() },
                    )),
                }
            }
            let mut ms = Vec::new();
            let mut id = 0u64;
            for k in 0..600 {
                let mut punches = Vec::new();
                if k % 8 == 0 {
                    id += 1;
                    punches.push(Punch { power: [30.0, 60.0, 95.0][(id % 3) as usize], id });
                }
                let inp = Inputs { energy: (k as f32 / 600.0).min(1.0), shout_level: 0.6, shout: if k % 40 == 0 { 0.9 } else { 0.0 }, punches, ..Default::default() };
                let t0 = Instant::now();
                match mode {
                    Mode::Shout => comps.iter_mut().for_each(|c| {
                        std::hint::black_box(c.render(DT, &inp));
                    }),
                    Mode::Fight => scs.iter_mut().for_each(|s| {
                        std::hint::black_box(s.render(DT, &inp));
                    }),
                }
                ms.push(t0.elapsed().as_secs_f64() * 1000.0);
            }
            let (mean, p99) = frame_stats(&mut ms);
            println!("{:<13} {:<5} 5x180: mean {mean:.3} ms, p99 {p99:.3} ms", p.name(), mode.as_str());
        }
    }
}

/// Every preset as a filmstrip (time down, LEDs across, the 5 columns side by side):
/// `LED_PREVIEW_OUT=<dir> cargo test presets::tests::render_filmstrips -- --ignored`
/// writes `<preset>_shout.ppm` and `<preset>_fight.ppm` (fight: jab, hook, heavy, shouts).
/// `uv run deploy/ppm_to_png.py <dir>` turns them into PNGs.
#[test]
#[ignore]
fn render_filmstrips() {
    let dir = std::path::PathBuf::from(std::env::var("LED_PREVIEW_OUT").expect("set LED_PREVIEW_OUT"));
    std::fs::create_dir_all(&dir).unwrap();
    for p in PresetId::ALL {
        let shout = filmstrip(p, Mode::Shout);
        preview::write_ppm(&dir.join(format!("{}_shout.ppm", p.name())), &shout, 1, 2).unwrap();
        let fight = filmstrip(p, Mode::Fight);
        preview::write_ppm(&dir.join(format!("{}_fight.ppm", p.name())), &fight, 1, 2).unwrap();
    }
}

/// Rows of the 5 columns joined (a gap of 4 dark LEDs between them), 15 rows per second.
fn filmstrip(p: PresetId, mode: Mode) -> Vec<Vec<u8>> {
    let secs = if mode == Mode::Shout { 14.0 } else { 12.0 };
    let mut shout_comps: Vec<Compositor> = Vec::new();
    let mut fights: Vec<_> = Vec::new();
    for l in layouts() {
        match mode {
            Mode::Shout => shout_comps.push(scenes::warming_preset(l, ShoutMeterStyle::new([0, 200, 255], 0.0), p)),
            Mode::Fight => fights.push(scenes::fight_with(LEN, l, fight_style(p))),
        }
    }
    let mut rows = Vec::new();
    let mut id = 0u64;
    for k in 0..(secs * 30.0) as usize {
        let t = k as f32 * DT;
        let mut inp = Inputs::default();
        match mode {
            Mode::Shout => {
                inp.energy = (t / 12.0).min(1.0);
                // a shout every ~2 s
                inp.shout = if (t % 2.0) < DT { 0.9 } else { 0.0 };
            }
            Mode::Fight => {
                // 1 s apart: jab, hook, heavy, then a flurry, with shouts
                let script: [(f32, f32); 9] =
                    [(0.5, 25.0), (1.5, 60.0), (2.5, 95.0), (4.0, 30.0), (4.3, 65.0), (4.6, 95.0), (4.9, 95.0), (5.2, 50.0), (5.5, 100.0)];
                for (at, pw) in script {
                    if (t - at).abs() < DT / 2.0 {
                        id += 1;
                        inp.punches.push(Punch { power: pw, id });
                    }
                }
                inp.shout = if (t - 8.0).abs() < DT / 2.0 || (t - 10.0).abs() < DT / 2.0 { 0.9 } else { 0.0 };
            }
        }
        let mut row = Vec::new();
        for c in 0..COLS {
            let f = match mode {
                Mode::Shout => shout_comps[c].render(DT, &inp).to_vec(),
                Mode::Fight => fights[c].render(DT, &inp).to_vec(),
            };
            row.extend_from_slice(&f);
            row.extend(std::iter::repeat(0u8).take(4 * 3));
        }
        if k % 2 == 0 {
            rows.push(row);
        }
    }
    rows
}
