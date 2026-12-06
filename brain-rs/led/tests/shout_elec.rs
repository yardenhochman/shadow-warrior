//! The SHOUT build-up (Yarden 5.12: "while the bar fills there are flicker effects that gradually get slower, at some stage
//! electricity"): `led.shout_flicker` (a flicker whose rate follows the fill) and `led.shout_electric` (arcs and crackle
//! from 45 %). The other fill-life layers are off here, so only the build-up changes the frames. Everything goes through
//! `ArenaScene`, the entry point the brain and the wasm simulator share.
use shadow_warrior_led::arena::{ArenaScene, SceneStyle};
use shadow_warrior_led::presets::{Mode, PresetId};
use shadow_warrior_led::ColumnLayout;

const N: usize = 180;

fn scene(p: PresetId, flicker: f32, dir: f32, electric: f32) -> ArenaScene {
    let mut sc = ArenaScene::new(Mode::Shout, &SceneStyle::older_shout(), Some(p));
    sc.set_shout_look(1.0, 2.0);
    sc.set_shout_fill(-1.0, 1, 0.65, 1.0);
    sc.set_shout_fx(0.0, 0.0, 0.0);
    sc.set_shout_elec(flicker, dir, electric);
    sc
}

/// `secs` of frames at a steady bar `level`, after 1 s of settling.
fn hold(sc: &mut ArenaScene, level: f32, fps: f32, secs: f32) -> Vec<Vec<[f32; 3]>> {
    let (dt, lay) = (1.0 / fps, ColumnLayout::new(0, 1, N, false));
    let settle = fps as usize;
    (0..settle + (secs * fps) as usize)
        .map(|_| {
            sc.inputs().on_energy(level * 1000.0, 1000.0);
            let inputs = sc.begin_frame(dt);
            sc.render_strip(0, 0, &lay, &inputs, dt).chunks(3).map(|p| [p[0] as f32 / 255.0, p[1] as f32 / 255.0, p[2] as f32 / 255.0]).collect()
        })
        .skip(settle)
        .collect()
}

fn lum(p: &[f32; 3]) -> f32 {
    p[0].max(p[1]).max(p[2])
}

/// Mean brightness of the fill well below its top, per frame.
fn core_means(frames: &[Vec<[f32; 3]>], level: f32) -> Vec<f32> {
    let top = ((level * N as f32) as usize).saturating_sub(10).max(6);
    frames.iter().map(|f| f[2..top].iter().map(lum).sum::<f32>() / (top - 2) as f32).collect()
}

/// Dips per second: entries into "dimmer than 88 % of the steady level" (with hysteresis at 94 %).
fn dips_per_sec(means: &[f32], fps: f32) -> f32 {
    let top = means.iter().cloned().fold(0.0, f32::max);
    let (mut dim, mut count) = (false, 0);
    for &m in means {
        if !dim && m < top * 0.88 {
            dim = true;
            count += 1;
        } else if dim && m > top * 0.94 {
            dim = false;
        }
    }
    count as f32 / (means.len() as f32 / fps)
}

#[test]
fn the_flicker_slows_as_the_bar_fills_and_flips_with_the_direction() {
    for p in [PresetId::Storm, PresetId::Inferno, PresetId::NeonDojo] {
        let rate = |dir: f32, level: f32| dips_per_sec(&core_means(&hold(&mut scene(p, 1.0, dir, 0.0), level, 30.0, 8.0), level), 30.0);
        let (low, high) = (rate(1.0, 0.15), rate(1.0, 0.9));
        assert!(low >= 2.5, "{}: nervous flicker at 15 %: {low} dips/s", p.name());
        assert!(high >= 0.7 && high <= 1.6, "{}: heavy pulses at 90 %: {high} /s", p.name());
        assert!(low > high * 2.0, "{}: slows as it fills: {low} -> {high}", p.name());
        // flipped: slow at first, fast near the top
        let (low_r, high_r) = (rate(-1.0, 0.15), rate(-1.0, 0.9));
        assert!(high_r > low_r * 2.0, "{}: dir -1 speeds up: {low_r} -> {high_r}", p.name());
        // off: no dips
        let off = dips_per_sec(&core_means(&hold(&mut scene(p, 0.0, 1.0, 0.0), 0.15, 30.0, 8.0), 0.15), 30.0);
        assert!(off < 0.3, "{}: flicker 0 is steady: {off}", p.name());
    }
}

#[test]
fn the_flicker_is_frame_rate_independent_and_never_a_single_dark_frame() {
    for level in [0.15, 0.5, 0.9] {
        let r30 = dips_per_sec(&core_means(&hold(&mut scene(PresetId::Storm, 1.0, 1.0, 0.0), level, 30.0, 10.0), level), 30.0);
        let r60 = dips_per_sec(&core_means(&hold(&mut scene(PresetId::Storm, 1.0, 1.0, 0.0), level, 60.0, 10.0), level), 60.0);
        assert!((r30 - r60).abs() <= 0.25 * r30.max(r60) + 0.2, "level {level}: {r30} dips/s at 30 fps, {r60} at 60 fps");
        // at 30 fps a dip's lowest frame always has a neighbour that is dimmed too (no one-frame strobe), and the fill
        // never drops below a fifth of its steady level
        let m = core_means(&hold(&mut scene(PresetId::Storm, 1.0, 1.0, 0.0), level, 30.0, 10.0), level);
        let top = m.iter().cloned().fold(0.0, f32::max);
        let depth: Vec<f32> = m.iter().map(|v| 1.0 - v / top).collect();
        for i in 1..depth.len() - 1 {
            if depth[i] > 0.12 && depth[i] >= depth[i - 1] && depth[i] >= depth[i + 1] {
                let nb = depth[i - 1].max(depth[i + 1]);
                assert!(nb >= 0.48 * depth[i], "level {level}: frame {i} is a lone dip ({} vs neighbours {} {})", depth[i], depth[i - 1], depth[i + 1]);
            }
        }
        let min = m.iter().cloned().fold(1.0, f32::min);
        assert!(min >= 0.2 * top, "level {level}: dips to {min} of {top}");
    }
}

#[test]
fn the_flicker_deepens_with_the_fill() {
    let swing = |level: f32| {
        let m = core_means(&hold(&mut scene(PresetId::Storm, 1.0, 1.0, 0.0), level, 30.0, 8.0), level);
        let top = m.iter().cloned().fold(0.0, f32::max);
        1.0 - m.iter().cloned().fold(1.0, f32::min) / top
    };
    let (a, b) = (swing(0.15), swing(0.9));
    assert!(a >= 0.15, "visible at 15 %: {a}");
    assert!(b > a + 0.15, "heavier near the top: {a} -> {b}");
}

/// Per frame: how many LEDs the electricity changed (brightest channel off by > 0.25), and the frames themselves.
fn electric_diff(p: PresetId, level: f32, fps: f32, secs: f32) -> (Vec<usize>, Vec<Vec<[f32; 3]>>, Vec<Vec<[f32; 3]>>) {
    let on = hold(&mut scene(p, 0.0, 1.0, 1.0), level, fps, secs);
    let off = hold(&mut scene(p, 0.0, 1.0, 0.0), level, fps, secs);
    let counts = on.iter().zip(&off).map(|(a, b)| a.iter().zip(b).filter(|(x, y)| (0..3).any(|c| (x[c] - y[c]).abs() > 0.25)).count()).collect();
    (counts, on, off)
}

#[test]
fn electricity_starts_at_45_percent_and_strikes_more_the_fuller_the_bar() {
    for p in PresetId::ALL {
        let (c40, ..) = electric_diff(p, 0.4, 30.0, 6.0);
        assert!(c40.iter().all(|&c| c == 0), "{}: no electricity at 40 %", p.name());
        // lit frames, and changed LEDs per frame
        let measure = |level: f32| {
            let (c, ..) = electric_diff(p, level, 30.0, 10.0);
            (c.iter().filter(|&&x| x > 0).count() as f32 / c.len() as f32, c.iter().sum::<usize>() as f32 / c.len() as f32)
        };
        let ((s55, l55), (s90, l90)) = (measure(0.55), measure(0.9));
        assert!(s55 > 0.08, "{}: some arcs at 55 %: {s55} of frames", p.name());
        assert!(s90 > s55 && s90 > 0.5, "{}: more often at 90 %: {s55} -> {s90} of frames", p.name());
        assert!(l90 > l55 * 2.0, "{}: more and longer arcs at 90 %: {l55} -> {l90} LEDs per frame", p.name());
    }
}

#[test]
fn arcs_jump_above_the_fill_line_in_the_presets_colours() {
    fn hue(p: &[f32; 3]) -> Option<f32> {
        let (mx, mn) = (p[0].max(p[1]).max(p[2]), p[0].min(p[1]).min(p[2]));
        if mx - mn < 0.08 {
            return None;
        }
        let d = mx - mn;
        let h = if mx == p[0] { ((p[1] - p[2]) / d).rem_euclid(6.0) } else if mx == p[1] { (p[2] - p[0]) / d + 2.0 } else { (p[0] - p[1]) / d + 4.0 };
        Some(h * 60.0)
    }
    let accents: [(PresetId, &[f32]); 3] = [
        (PresetId::Inferno, &[6.0, 20.0, 34.0, 48.0, 352.0]),
        (PresetId::IceGhost, &[212.0, 228.0, 252.0, 276.0, 296.0]),
        (PresetId::NeonDojo, &[300.0, 325.0, 275.0, 40.0, 350.0]),
    ];
    let level = 0.7;
    let edge = (level * N as f32) as usize;
    for (p, acc) in accents {
        let (_, on, off) = electric_diff(p, level, 30.0, 10.0);
        let (mut above, mut hues, mut near) = (0, 0, 0);
        for (a, b) in on.iter().zip(&off) {
            for i in edge + 3..N {
                if lum(&a[i]) > lum(&b[i]) + 0.4 {
                    above += 1;
                    if let Some(h) = hue(&a[i]) {
                        hues += 1;
                        if acc.iter().any(|&x| ((h - x + 540.0).rem_euclid(360.0) - 180.0).abs() < 25.0) {
                            near += 1;
                        }
                    }
                }
            }
        }
        assert!(above > 100, "{}: bright arc LEDs above the fill line: {above}", p.name());
        assert!(hues > 20 && near as f32 >= 0.9 * hues as f32, "{}: arc colours from its accents: {near} of {hues}", p.name());
    }
}

#[test]
fn arcs_hold_each_strike_for_two_frames_or_more_at_any_frame_rate() {
    for fps in [30.0, 60.0] {
        let (_, on, off) = electric_diff(PresetId::Storm, 0.8, fps, 10.0);
        let min_run = if fps < 40.0 { 2 } else { 4 };
        let mut lone = 0;
        let mut runs = 0;
        // above the fill line; "drawn" = the arc layer changed the LED at all (a brightness threshold would be crossed by
        // the preset's own animation under a steady arc)
        for i in (0.8 * N as f32) as usize + 2..N {
            let lit: Vec<bool> = on.iter().zip(&off).map(|(a, b)| (0..3).any(|c| (a[i][c] - b[i][c]).abs() > 0.08)).collect();
            let mut run = 0;
            for (k, &l) in lit.iter().enumerate() {
                if l {
                    run += 1;
                }
                if (!l || k == lit.len() - 1) && run > 0 {
                    runs += 1;
                    if run < min_run && k != lit.len() - 1 {
                        lone += 1;
                    }
                    run = 0;
                }
            }
        }
        assert!(runs > 60, "{fps} fps: arcs drawn: {runs} runs");
        // an LED may join a strike for one frame where two arcs overlap and the older ends; keep that rare
        assert!(lone as f32 <= 0.05 * runs as f32, "{fps} fps: {lone} of {runs} arc LED runs shorter than {min_run} frames");
    }
    // strikes per second do not depend on the frame rate
    let share = |fps: f32| {
        let (c, ..) = electric_diff(PresetId::Storm, 0.7, fps, 10.0);
        c.iter().filter(|&&x| x > 0).count() as f32 / c.len() as f32
    };
    let (a, b) = (share(30.0), share(60.0));
    assert!((a - b).abs() < 0.15, "lit-frame share {a} at 30 fps, {b} at 60 fps");
}

#[test]
fn the_build_up_never_blackens_the_fill_and_survives_gaps() {
    for p in PresetId::ALL {
        let mut sc = scene(p, 1.0, 1.0, 1.0);
        let lay = ColumnLayout::new(0, 1, N, false);
        for (f, dt) in [0.033f32, 0.01, 0.033, 0.5, 0.033, 2.0, 0.016].iter().cycle().take(600).enumerate() {
            let level = (f as f32 / 400.0).min(1.0);
            sc.inputs().on_energy(level * 1000.0, 1000.0);
            let inputs = sc.begin_frame(*dt);
            let fr = sc.render_strip(0, 0, &lay, &inputs, *dt).to_vec();
            // the fill well below the electric zone (which darkens the gaps between its strikes) stays lit
            let safe = ((level - 0.4).max(0.0) * N as f32 * 0.9) as usize;
            for i in 0..safe.min((level * N as f32) as usize) {
                let m = fr[i * 3].max(fr[i * 3 + 1]).max(fr[i * 3 + 2]);
                assert!(m > 12, "{}: LED {i} dark at level {level} (frame {f})", p.name());
            }
        }
    }
}

/// A full bar is the steady strong white the fight starts from: the flicker fades out over the last 4 % and no new arcs
/// strike (every layer at its default).
#[test]
fn a_full_bar_is_steady_white_with_the_build_up_on() {
    for p in PresetId::ALL {
        let mut sc = ArenaScene::new(Mode::Shout, &SceneStyle::older_shout(), Some(p));
        sc.set_shout_look(1.0, 2.0);
        sc.set_shout_fill(-1.0, 1, 0.65, 1.0);
        sc.set_shout_fx(0.0, 0.0, 0.0);
        let frames = hold(&mut sc, 1.0, 30.0, 3.0);
        let m = core_means(&frames, 1.0);
        let (lo, hi) = (m.iter().cloned().fold(1.0, f32::min), m.iter().cloned().fold(0.0, f32::max));
        assert!(lo > 0.6 && hi - lo < 0.03, "{}: full bar steady and bright: {lo}..{hi}", p.name());
    }
}

/// With every layer at its default, no LED inside the fill goes dark on the real strip at any level (the electric zone
/// included): the flicker and the arcs' dimmed gaps stay above about 0.3, the lowest level the strip still shows lit.
#[test]
fn no_led_inside_the_fill_goes_dark_with_every_layer_on() {
    for p in PresetId::ALL {
        let mut sc = ArenaScene::new(Mode::Shout, &SceneStyle::older_shout(), Some(p));
        sc.set_shout_look(1.0, 2.0);
        sc.set_shout_fill(-1.0, 1, 0.65, 1.0);
        let lay = ColumnLayout::new(0, 1, N, false);
        for k in 0..450 {
            let level = (k as f32 / 400.0).min(0.99);
            sc.inputs().on_energy(level * 1000.0, 1000.0);
            let inputs = sc.begin_frame(1.0 / 30.0);
            let f = sc.render_strip(0, 0, &lay, &inputs, 1.0 / 30.0).to_vec();
            if k < 30 {
                continue;
            }
            for i in 0..((level * N as f32) as usize).saturating_sub(2) {
                let m = f[i * 3].max(f[i * 3 + 1]).max(f[i * 3 + 2]);
                assert!(m >= 60, "{} at {level:.2}: LED {i} inside the fill at {m}/255", p.name());
            }
        }
    }
}
