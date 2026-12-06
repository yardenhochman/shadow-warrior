//! Adversarial checks of the SHOUT fill life (alive fill, sparks and crackle, charge-up; commit a5e09e5): irregular frame times,
//! the three switches, the edge levels, the strobe's start and end, and live changes of preset, hue and strengths mid-SHOUT.
//! Everything goes through `ArenaScene`, the entry point the brain and the wasm simulator share.
use shadow_warrior_led::arena::{ArenaScene, SceneStyle};
use shadow_warrior_led::presets::{Mode, PresetId};
use shadow_warrior_led::ColumnLayout;

const N: usize = 180;
/// Irregular frame times: 10 ms, 33 ms, a 500 ms gap, a 2 s gap.
const DTS: [f32; 8] = [0.033, 0.01, 0.033, 0.5, 0.033, 0.033, 2.0, 0.016];

fn layout() -> ColumnLayout {
    ColumnLayout::new(0, 1, N, false)
}

fn life(p: PresetId, alive: f32, sparks: f32, charge: f32) -> ArenaScene {
    let mut sc = ArenaScene::new(Mode::Shout, &SceneStyle::older_shout(), Some(p));
    sc.set_shout_look(1.0, 2.0);
    sc.set_shout_fill(-1.0, 1, 0.65, 1.0);
    sc.set_shout_fx(alive, sparks, charge);
    sc.set_shout_elec(0.0, 1.0, 0.0); // the build-up (flicker, electricity) has its own checks: tests/shout_elec.rs
    sc
}

fn step(sc: &mut ArenaScene, level: f32, dt: f32) -> Vec<[f32; 3]> {
    sc.inputs().on_energy(level * 1000.0, 1000.0);
    let inputs = sc.begin_frame(dt);
    sc.render_strip(0, 0, &layout(), &inputs, dt).chunks(3).map(|p| [p[0] as f32 / 255.0, p[1] as f32 / 255.0, p[2] as f32 / 255.0]).collect()
}

fn bytes(sc: &mut ArenaScene, level: f32, dt: f32) -> Vec<u8> {
    sc.inputs().on_energy(level * 1000.0, 1000.0);
    let inputs = sc.begin_frame(dt);
    sc.render_strip(0, 0, &layout(), &inputs, dt).to_vec()
}

fn lum(p: &[f32; 3]) -> f32 {
    p[0].max(p[1]).max(p[2])
}

/// Mean brightest channel of the LEDs well inside the fill (where only the fill's own life shows).
fn core_mean(f: &[[f32; 3]], level: f32) -> f32 {
    let top = ((level * N as f32) as usize).saturating_sub(10).max(5);
    f[2..top].iter().map(lum).sum::<f32>() / (top - 2) as f32
}

fn assert_no_black_inside(f: &[[f32; 3]], level: f32, what: &str) {
    let top = ((level * N as f32) as usize).saturating_sub(2);
    for (i, px) in f[..top.min(N)].iter().enumerate() {
        assert!(lum(px) > 0.05, "{what}: LED {i} inside the fill is dark ({px:?}), level {level}");
    }
}

#[test]
fn irregular_frame_times_never_blacken_or_jump_the_fill() {
    for p in PresetId::ALL {
        let mut sc = life(p, 1.0, 1.0, 1.0);
        let mut plain = life(p, 0.0, 0.0, 0.0);
        let (mut prev, mut prev_plain) = (0.0f32, 0.0f32);
        for k in 0..800usize {
            let level = (0.3 + k as f32 / 800.0 * 0.69).min(0.99);
            let dt = DTS[k % DTS.len()];
            let f = step(&mut sc, level, dt);
            let m = core_mean(&f, level);
            let mp = core_mean(&step(&mut plain, level, dt), level);
            assert!(m.is_finite());
            if k >= 30 {
                assert_no_black_inside(&f, level, &format!("{} frame {k} dt {dt}", p.name()));
                // no whole-bar jump from the layers or the gaps: storm's own lightning moves its bar by 0.17 in one regular frame
                // (the fill emphasis used to flatten that to nothing), a 0.5 s or 2 s gap a little more
                assert!((m - prev).abs() < 0.4f32.max((mp - prev_plain).abs() + 0.2), "{} frame {k} dt {dt}: core {prev} -> {m} (layers off {prev_plain} -> {mp})", p.name());
            }
            (prev, prev_plain) = (m, mp);
        }
    }
}

/// After a 2 s gap the slow average catches up: a scene that went through irregular frame times and one that ran steady look the
/// same on average once both have run steady frames for a few seconds.
#[test]
fn the_slow_average_recovers_after_gaps() {
    for p in PresetId::ALL {
        let tail = |irregular: bool| {
            let mut sc = life(p, 1.0, 0.0, 0.0);
            for k in 0..200usize {
                step(&mut sc, 0.8, if irregular { DTS[k % DTS.len()] } else { 0.033 });
            }
            let ms: Vec<f32> = (0..120).map(|_| core_mean(&step(&mut sc, 0.8, 0.033), 0.8)).collect();
            ms.iter().sum::<f32>() / ms.len() as f32
        };
        let (a, b) = (tail(true), tail(false));
        assert!((a - b).abs() < 0.12, "{}: after gaps {a}, steady {b}", p.name());
        assert!(a > 0.3, "{}: the recovered fill is lit ({a})", p.name());
    }
}

#[test]
fn edge_levels_stay_lit_and_finite() {
    for p in PresetId::ALL {
        for level in [0.001f32, 0.25, 0.35, 0.3501, 0.5, 0.7, 0.7001, 0.9, 0.9001, 0.97, 0.994, 0.996, 1.0, 1.5] {
            let mut sc = life(p, 1.0, 1.0, 1.0);
            let eff = level.min(1.0);
            for k in 0..150 {
                let f = step(&mut sc, level, DTS[k % DTS.len()].min(0.05));
                // from the strobe's end on (0.6 s) a full bar is lit; below full nothing is ever dark
                let strobing = eff >= 0.995 && k < 25;
                if k >= 30 || (!strobing && k >= 10) {
                    if eff >= 0.1 {
                        assert_no_black_inside(&f, eff.min(0.99), &format!("{} at {level} frame {k}", p.name()));
                    }
                }
            }
        }
    }
}

/// Just under their levels sparks (25 %) and charge (70 %) draw nothing, at any frame time: the layers' gates are exact on the low side.
/// (Exactly 90 % is not tested: from 70 % an arc's light can lift the frame mean over FRAME_CAP and the cap dims the whole bar by up to ~23 % on that frame.)
#[test]
fn the_layers_start_exactly_at_their_levels() {
    let off = |p: PresetId, level: f32| -> Vec<Vec<u8>> {
        let mut sc = life(p, 0.0, 0.0, 0.0);
        (0..90).map(|_| bytes(&mut sc, level, 0.033)).collect()
    };
    for p in PresetId::ALL {
        // sparks and charge below their levels draw nothing, at any frame time
        for (level, a, s, c) in [(0.2499f32, 0.0, 1.0, 0.0), (0.6999, 0.0, 0.0, 1.0), (0.2, 0.0, 1.0, 1.0)] {
            let mut sc = life(p, a, s, c);
            let want = off(p, level);
            for (k, w) in want.iter().enumerate() {
                assert!(&bytes(&mut sc, level, 0.033) == w, "{} at {level} ({a},{s},{c}) frame {k} differs from the layers-off fill", p.name());
            }
        }
    }
}

/// Count of frames whose whole-bar mean falls below half of the lit level: the strobe's dark frames.
fn dark_frames(means: &[f32]) -> Vec<usize> {
    let lit = means.iter().cloned().fold(0.0f32, f32::max);
    means.iter().enumerate().filter(|(_, &m)| m < 0.5 * lit).map(|(k, _)| k).collect()
}

fn full_mean(sc: &mut ArenaScene, level: f32, dt: f32) -> f32 {
    let f = step(sc, level, dt);
    f[..100].iter().map(lum).sum::<f32>() / 100.0
}

#[test]
fn the_strobe_lasts_at_most_0_6_seconds_and_cannot_latch_on() {
    for p in PresetId::ALL {
        let mut sc = life(p, 1.0, 1.0, 1.0);
        let means: Vec<f32> = (0..150).map(|_| full_mean(&mut sc, 1.0, 0.033)).collect();
        let dark = dark_frames(&means);
        assert!(!dark.is_empty(), "{}: a full bar strobes", p.name());
        assert!(dark.iter().all(|&k| k <= 19), "{}: dark frames after 0.6 s: {dark:?}", p.name());
        // a 2 s frame at full lands past the strobe: lit, and the frames after it too
        let mut sc = life(p, 1.0, 1.0, 1.0);
        let means: Vec<f32> = [0.5, 2.0, 0.033, 0.033, 0.033, 0.033].iter().map(|&dt| full_mean(&mut sc, 1.0, dt)).collect();
        assert!(means.iter().all(|&m| m > 0.2), "{}: lit after long frames {means:?}", p.name());
    }
}

/// SHOUT ends mid-strobe (the bar is gone: energy 0) and starts again right away at full: the new strobe runs its own 0.6 s and ends;
/// a fall to 90 % and back to full does not strobe again, a fall to 50 % and back does, once.
#[test]
fn the_strobe_restarts_cleanly_and_ends_after_a_drop_and_restart() {
    let p = PresetId::Inferno;
    let mut sc = life(p, 1.0, 1.0, 1.0);
    for _ in 0..8 {
        full_mean(&mut sc, 1.0, 0.033); // 0.26 s into the strobe
    }
    for _ in 0..3 {
        step(&mut sc, 0.0, 0.033); // SHOUT over: the bar is gone
    }
    let again: Vec<f32> = (0..100).map(|_| full_mean(&mut sc, 1.0, 0.033)).collect();
    let dark = dark_frames(&again);
    assert!(!dark.is_empty() && dark.iter().all(|&k| k <= 19), "restart strobes once and ends: {dark:?}");

    // 100 % -> 98 % -> 100 %: the strobe is not re-armed (it re-arms below 97 %)
    for _ in 0..10 {
        full_mean(&mut sc, 0.98, 0.033);
    }
    let back: Vec<f32> = (0..60).map(|_| full_mean(&mut sc, 1.0, 0.033)).collect();
    assert!(dark_frames(&back).is_empty(), "no new strobe after dipping to 98 %: {:?}", dark_frames(&back));
    // 100 % -> 50 % -> 100 %: it is (and 90 % -> 100 % too, see the drop test)
    for _ in 0..10 {
        full_mean(&mut sc, 0.5, 0.033);
    }
    let back: Vec<f32> = (0..100).map(|_| full_mean(&mut sc, 1.0, 0.033)).collect();
    let dark = dark_frames(&back);
    assert!(!dark.is_empty() && dark.iter().all(|&k| k <= 19), "a new full bar strobes once more: {dark:?}");
}

/// The bar drops from 100 % to every lower level: nothing stays dark or strobing.
#[test]
fn the_fill_dropping_back_from_full_is_lit_at_once() {
    for p in PresetId::ALL {
        for to in [0.99f32, 0.95, 0.9, 0.7, 0.5, 0.35] {
            let mut sc = life(p, 1.0, 1.0, 1.0);
            for _ in 0..60 {
                step(&mut sc, 1.0, 0.033);
            }
            for k in 0..60 {
                let f = step(&mut sc, to, 0.033);
                assert_no_black_inside(&f, to, &format!("{} dropped to {to} frame {k}", p.name()));
            }
        }
    }
}

/// Preset, session hue and the strengths change mid-SHOUT (every strip is rebuilt, an instant cut): the fill stays lit at every level,
/// and at full the rebuilt strips' strobe ends within 0.6 s.
#[test]
fn live_changes_mid_shout_keep_the_fill_lit() {
    let all = PresetId::ALL;
    for level in [0.5f32, 0.8, 0.95, 1.0] {
        for (a, &p) in all.iter().enumerate() {
            let mut sc = life(p, 1.0, 1.0, 1.0);
            for _ in 0..40 {
                step(&mut sc, level, 0.033);
            }
            let q = all[(a + 1) % all.len()];
            for change in 0..4 {
                match change {
                    0 => sc.set_preset(Some(q)),
                    1 => sc.set_shout_fill(120.0 + 40.0 * a as f32, 7, 0.65, 1.0),
                    2 => sc.set_shout_fill(-1.0, 4 + a as u32, 0.5, 2.0),
                    _ => sc.set_shout_fx(0.5, 0.3, 0.8),
                }
                let means: Vec<f32> = (0..45)
                    .map(|k| {
                        let f = step(&mut sc, level, 0.033);
                        if level < 0.995 && k >= 2 {
                            assert_no_black_inside(&f, level.min(0.99), &format!("{} -> change {change} at {level} frame {k}", q.name()));
                        }
                        f[..100].iter().map(lum).sum::<f32>() / 100.0
                    })
                    .collect();
                if level >= 0.995 {
                    let dark = dark_frames(&means);
                    assert!(dark.iter().all(|&k| k <= 20), "{} change {change} at full: strobe past 0.6 s {dark:?}", q.name());
                }
            }
        }
    }
}

/// Every combination of the three switches is finite, lit and replays byte for byte through a climb with irregular frame times.
#[test]
fn every_switch_combination_replays_and_stays_lit() {
    for p in PresetId::ALL {
        for bits in 0..8u32 {
            let (a, s, c) = ((bits & 1) as f32, ((bits >> 1) & 1) as f32, ((bits >> 2) & 1) as f32);
            let run = || {
                let mut sc = life(p, a, s, c);
                let mut out = Vec::new();
                for k in 0..300usize {
                    let level = (k as f32 / 280.0).min(1.0);
                    out.extend(bytes(&mut sc, level, DTS[k % DTS.len()]));
                }
                out
            };
            let (x, y) = (run(), run());
            assert!(x == y, "{} ({a},{s},{c}): replays differ", p.name());
            assert!(x.iter().any(|&b| b > 100), "{} ({a},{s},{c}) draws something bright", p.name());
        }
    }
}
