//! Frame checks for the FIGHT stage effects, the WARMING fill look and the COOLDOWN fade (Yarden 5.12),
//! through the same `ArenaScene` the brain and the simulator draw with.
use crate::arena::{ArenaScene, SceneStyle};
use crate::presets::{fill_hue_for, Mode, PresetId};
use crate::math::DetMath;
use crate::ColumnLayout;

const DT: f32 = 1.0 / 30.0;
const N: usize = 180;
/// Frames the default impact flash covers (`led.punch_flash_ms` 130 at 30 fps: frames 0, 33, 67 and 100 ms).
const FLASH: usize = 4;

fn scene(mode: Mode, preset: Option<PresetId>) -> ArenaScene {
    // these tests are of the old punch (flash, rise, falling segment, echoes): Punch v2 has been the default since 8.12, so it is off here
    let mut style = SceneStyle::older_shout();
    style.punch_fx.push(("v2".into(), 0.0));
    ArenaScene::new(mode, &style, preset)
}

/// One frame of the single strip; `f(&mut scene)` feeds the inputs first.
fn frame(sc: &mut ArenaScene, layout: &ColumnLayout, f: impl FnOnce(&mut ArenaScene)) -> Vec<[f32; 3]> {
    f(sc);
    let inputs = sc.begin_frame(DT);
    sc.render_strip(0, 0, layout, &inputs, DT).chunks(3).map(|p| [p[0] as f32 / 255.0, p[1] as f32 / 255.0, p[2] as f32 / 255.0]).collect()
}

fn mean(f: &[[f32; 3]]) -> f32 {
    f.iter().map(|p| p[0] + p[1] + p[2]).sum::<f32>() / (3.0 * f.len() as f32)
}

fn layout() -> ColumnLayout {
    ColumnLayout::new(0, 1, N, false)
}

fn fight() -> ArenaScene {
    let mut sc = scene(Mode::Fight, None);
    let l = layout();
    for _ in 0..30 {
        frame(&mut sc, &l, |_| {}); // let the ember settle
    }
    sc
}

/// FIGHT with the timing segment off, so the rise is measured alone.
fn fight_rise() -> ArenaScene {
    let mut sc = fight();
    sc.inputs().set_fx_levels(crate::layer::FxLevels { timing: 0.0, ..crate::layer::FxLevels::ON });
    sc.set_fight_table("x_heat_on", 0.0); // the rise alone: no heat ring on top of it
    sc
}

#[test]
fn the_explosion_peaks_then_dies_and_the_bar_refill_changes_nothing() {
    let l = layout();
    let mut sc = fight();
    let calm = mean(&frame(&mut sc, &l, |_| {}));
    let peak = (0..30).map(|k| mean(&frame(&mut sc, &l, |s| if k == 0 { s.inputs().on_burst(1.0) })))
        .fold(0.0f32, f32::max);
    assert!(peak > 0.7 && peak > calm * 3.0, "explosion peak {peak} vs calm {calm}");
    for _ in 0..60 {
        frame(&mut sc, &l, |_| {});
    }
    let after = mean(&frame(&mut sc, &l, |_| {}));
    assert!((after - calm).abs() < 0.05, "back to the calm look after the explosion: {after} vs {calm}");
    // the bar refilling from 0 is only an energy value: it draws nothing on the strip
    let mut other = fight();
    let (a, b) = (frame(&mut sc, &l, |s| s.inputs().on_energy(0.0, 1000.0)), frame(&mut other, &l, |s| s.inputs().on_energy(900.0, 1000.0)));
    assert!((mean(&a) - mean(&b)).abs() < 0.05, "no progress fill in FIGHT");
}

/// Topmost LED lit above `thr` (max channel), or -1.
fn top_lit(f: &[[f32; 3]], thr: f32) -> i32 {
    // the top of the longest lit run: isolated sparks above it are accents, not the rise
    let on = |i: usize| f[i][0].max(f[i][1]).max(f[i][2]) > thr;
    let (mut best, mut best_top, mut start) = (0usize, -1i32, None::<usize>);
    for i in 0..=f.len() {
        match (i < f.len() && on(i), start) {
            (true, None) => start = Some(i),
            (false, Some(s)) => {
                if i - s > best {
                    best = i - s;
                    best_top = i as i32 - 1;
                }
                start = None;
            }
            _ => {}
        }
    }
    best_top
}

/// Lit LEDs with both neighbours dark: sparks, not a contiguous light.
fn isolated(f: &[[f32; 3]]) -> usize {
    let on = |i: usize| f[i][0].max(f[i][1]).max(f[i][2]) > 0.3;
    (1..f.len() - 1).filter(|&i| on(i) && !on(i - 1) && !on(i + 1)).count()
}

/// Frames after one punch (the punch is in frame 0).
fn after_punch(sc: &mut ArenaScene, l: &ColumnLayout, power: f32, strong: bool, frames: usize) -> Vec<Vec<[f32; 3]>> {
    (0..frames).map(|k| frame(sc, l, |s| if k == 0 { s.inputs().on_punch_scored(power, strong, false, 1.0) })).collect()
}

/// Frame index and LED of the top of the rise: where `top_lit` stops growing.
fn peak_of(tops: &[i32]) -> (usize, i32) {
    let m = *tops.iter().max().unwrap();
    (tops.iter().position(|&t| t == m).unwrap(), m)
}

#[test]
fn every_punch_is_a_flash_then_a_rise_then_a_fall() {
    let l = layout();
    for power in [20.0f32, 50.0, 80.0, 100.0] {
        let mut sc = fight_rise();
        let fr = after_punch(&mut sc, &l, power, false, 50);
        // the first frame after the hit is the flash: every LED lit, the whole strip one colour
        let low = fr[0].iter().map(|p| p[0]).sum::<f32>() / N as f32;
        assert!(low > 0.5, "power {power}: flash in the first frame, got {low}");
        assert!(fr[0].iter().all(|p| *p == fr[0][0]), "power {power}: the flash is one colour on every LED");
        // then (flash gone after 4 frames) the lit region climbs, peaks, and comes back: no punch starts by going down
        let tops: Vec<i32> = fr[4..].iter().map(|f| top_lit(f, 0.2)).collect();
        let (pk, hi) = peak_of(&tops);
        assert!(pk >= 2 && hi > tops[0] + 3, "power {power}: climbs first {tops:?}");
        assert!(tops[..pk].windows(2).all(|w| w[1] >= w[0] - 1), "power {power}: only up before the peak {tops:?}");
        assert!(tops[pk..].windows(2).all(|w| w[1] <= w[0] + 1), "power {power}: only down after it {tops:?}");
        assert!(*tops.last().unwrap() < hi - 10, "power {power}: and back down {tops:?}");
    }
}

/// Yarden 5.12 evening, on the real strip: "the flash itself, and only it, on the whole strip". For the flash's whole length
/// (130 ms by default since 6.12: frames 0, 33, 67 and 100 ms at 30 fps) every one of the 180 LEDs shows one colour, near-white for a strong punch and
/// the punch colour for a weak one, steady and bright, whatever the base (ember and the beat's under-layer, the rise,
/// echoes). The frame after it is back to normal: the rise starts, from the bottom.
/// A bug this still misses: a flash that is right in the renderer but cut by the bridge, WLED or the power limiter, or a
/// beat layer drawn over it outside this crate (the brain and the simulator keep it off while `flash_active`).
#[test]
fn the_flash_is_the_whole_strip_and_nothing_else_for_its_whole_length() {
    let l = layout();
    for (power, strong) in [(30.0f32, false), (55.0, false), (80.0, true), (95.0, true)] {
        let mut sc = fight_rise();
        let fr = after_punch(&mut sc, &l, power, strong, 30);
        for k in 0..FLASH {
            assert!(fr[k].iter().all(|p| *p == fr[k][0]), "power {power}: frame {k} ({} ms) is one colour on all {N} LEDs", k * 33);
            assert_eq!(fr[k][0], fr[0][0], "power {power}: the flash holds steady for {} ms", (FLASH - 1) * 33);
            let c = fr[k][0];
            assert!(c[0].max(c[1]).max(c[2]) > 0.85, "power {power}: frame {k} is bright: {c:?}");
            let white = c[0].min(c[1]).min(c[2]) / c[0].max(c[1]).max(c[2]);
            if strong {
                assert!(white > 0.7, "power {power}: a strong flash is near-white (min/max {white:.2})");
            }
        }
        // then the flash is gone: the base frame again, the rise climbing from the bottom
        assert!(fr[FLASH].iter().any(|p| *p != fr[FLASH][0]), "power {power}: the frame after the flash is the normal one");
        let tops: Vec<i32> = fr[FLASH..].iter().map(|f| top_lit(f, 0.2)).collect();
        let (_, hi) = peak_of(&tops);
        assert!(tops[0] < 100 && hi > tops[0] + 10, "power {power}: then the rise climbs {tops:?}");
    }
}

#[test]
fn a_weak_punch_peaks_lower_and_later_than_a_strong_one() {
    let l = layout();
    let peak = |power: f32| {
        let mut sc = fight_rise();
        let tops: Vec<i32> = after_punch(&mut sc, &l, power, power >= 75.0, 40).iter().skip(FLASH).map(|f| top_lit(f, 0.2)).collect();
        peak_of(&tops)
    };
    let (wf, wh) = peak(25.0);
    let (sf, sh) = peak(95.0);
    assert!(wh + 30 < sh, "weak rises {wh}, strong {sh}");
    assert!(wf > sf, "weak peaks later: frame {wf} vs {sf}");
}

#[test]
fn accents_follow_strong_punches_and_bar_full_only() {
    let l = layout();
    let sparks = |power: f32, strong: bool, burst: bool| {
        let mut sc = fight_rise();
        sc.set_punch_param("rise_strong", 1.0); // the game's strong rise (the default since 6.12: the rise keeps the scene's colour, no sparks)
        (0..40)
            .map(|k| frame(&mut sc, &l, |s| if k == 0 { s.inputs().on_punch_scored(power, strong, false, 1.0); if burst { s.inputs().on_burst(1.0) } }))
            .map(|f| isolated(&f))
            .max()
            .unwrap()
    };
    assert_eq!(sparks(30.0, false, false), 0, "weak punch: no accent");
    assert_eq!(sparks(70.0, false, false), 0, "hard but not strong: no accent");
    assert!(sparks(90.0, true, false) >= 3, "strong punch: the dissolve at the top");
    let mut sc = fight_rise();
    let none = (0..40).map(|k| isolated(&frame(&mut sc, &l, |s| if k == 0 { s.inputs().on_punch_scored(90.0, true, false, 1.0) }))).max().unwrap();
    assert_eq!(none, 0, "by default the strong rise has no sparks (Yarden 6.12)");
    // the bar-full explosion waits for the top of the rise
    let l2 = layout();
    let mut sc = fight_rise();
    let means: Vec<f32> = (0..40).map(|k| mean(&frame(&mut sc, &l2, |s| if k == 0 { s.inputs().on_punch_scored(30.0, false, false, 1.0); s.inputs().on_burst(1.0) }))).collect();
    let calm = fight_rise();
    drop(calm);
    let (first_big, _) = means.iter().enumerate().skip(FLASH).find(|(_, m)| **m > 0.5).expect("explosion"); // frames 0..FLASH are the flash
    assert!(first_big > FLASH, "the explosion starts after the flash and the climb, at frame {first_big}: {means:?}");
}

#[test]
fn festivity_grows_from_a_medium_punch_to_the_strong_look() {
    use crate::layers::fight_fx::{festive_echoes, festive_mix, festive_sparks};
    // the simulator's ramp (js/scoring.js punchFestivity, festive_from_power 40, strong 75)
    let fest = |power: f32| ((power - 40.0) / 35.0).clamp(0.0, 1.0);
    // the curve: echoes 0 / 1 from ~51 / 2 from ~63 / 3 at 75; sparks from ~55, more with power; colour mixes in
    assert_eq!([30.0, 50.0, 52.0, 62.0, 64.0, 74.0].map(|p| festive_echoes(fest(p), 3)), [0, 0, 1, 1, 2, 2]);
    assert_eq!(festive_echoes(1.0, 3), 3);
    assert!(festive_sparks(fest(54.0)).is_none() && festive_sparks(fest(30.0)).is_none());
    let (c55, s55, _) = festive_sparks(fest(55.0)).unwrap();
    let (c70, s70, _) = festive_sparks(fest(70.0)).unwrap();
    assert!(c55 >= 4 && c55 < c70 && c70 < 16 && s55 < s70 && s70 < 0.28, "sparks 55: {c55} {s55}, 70: {c70} {s70}");
    assert_eq!(festive_sparks(1.0).unwrap().0, 16);
    assert!(festive_mix(0.0, 1.5) == 0.0 && festive_mix(fest(55.0), 1.5) < 0.35 && festive_mix(1.0, 1.5) == 1.0 && festive_mix(fest(55.0), 4.0) < 0.05);

    // on the strip: sparks and flash peaks after one punch
    let l = layout();
    let run = |power: f32| {
        let mut sc = fight_rise();
        sc.set_punch_param("rise_strong", 1.0); // the strong / festive rise colour and sparks (off by default since 6.12)
        sc.set_punch_param("rise_look", 1.0); // the game's soft column: the lab's solid run replaces what a flash echo lights under it
        // block echoes (echo_fade_ms 0) so each echo is a whole-strip frame to count; the default fading echoes are a
        // layer over the rise, not a takeover
        sc.set_echo_style(1.0, 0.0);
        let frames: Vec<Vec<[f32; 3]>> = (0..60)
            .map(|k| frame(&mut sc, &l, |s| if k == 0 { s.inputs().on_punch_festive(power, fest(power), false, 1.0) }))
            .collect();
        let sparks = frames.iter().map(|f| isolated(f)).max().unwrap();
        // a flash (the impact and each echo) is a run of frames with the whole strip one bright colour; the rise (a column from
        // LED 0 since 6.12) lights the bottom too, but never the whole strip in one colour
        let one = |f: &Vec<[f32; 3]>| f.iter().all(|p| p == &f[0]) && f[0][0].max(f[0][1]).max(f[0][2]) > 0.1;
        let flashes = (0..frames.len()).filter(|&i| one(&frames[i]) && (i == 0 || !one(&frames[i - 1]))).count();
        (sparks, flashes, frames)
    };
    let (sp30, fl30, f30) = run(30.0);
    assert_eq!((sp30, fl30), (0, 1), "power 30: plain");
    // festivity 0 draws exactly what a plain scored punch draws
    let mut plain = fight_rise();
    plain.set_punch_param("rise_strong", 1.0);
    plain.set_punch_param("rise_look", 1.0);
    plain.set_echo_style(1.0, 0.0);
    let p30: Vec<Vec<[f32; 3]>> = (0..60).map(|k| frame(&mut plain, &l, |s| if k == 0 { s.inputs().on_punch_scored(30.0, false, false, 1.0) })).collect();
    assert_eq!(f30, p30, "power 30 = the plain punch, frame for frame");
    let (sp55, fl55, _) = run(55.0);
    assert!(sp55 >= 1 && fl55 == 2, "power 55: one echo and a few sparks, got {fl55} flashes, {sp55} sparks");
    let (sp70, fl70, _) = run(70.0);
    assert!(sp70 > sp55 && fl70 == 3, "power 70: two echoes and more sparks, got {fl70} flashes, {sp70} sparks");
    // the strong toggle off: no festivity either
    let mut off = fight();
    off.inputs().set_fx_levels(crate::layer::FxLevels { timing: 0.0, strong: 0.0, ..crate::layer::FxLevels::ON });
    let sp = (0..60).map(|k| isolated(&frame(&mut off, &l, |s| if k == 0 { s.inputs().on_punch_festive(70.0, fest(70.0), false, 1.0) }))).max().unwrap();
    assert_eq!(sp, 0, "strong level 0: no festive sparks");
}

#[test]
fn a_new_punch_interrupts_the_last_and_the_rise_continues_from_the_lit_height() {
    let l = layout();
    let mut sc = fight_rise();
    let mut frames = Vec::new();
    for k in 0..30 {
        frames.push(frame(&mut sc, &l, |s| {
            if k == 0 || k == 5 {
                s.inputs().on_punch_scored(60.0, false, false, 1.0); // 150 ms apart at 30 fps
            }
        }));
    }
    // the second punch's frame has a flash again (lower part)
    let low = |f: &Vec<[f32; 3]>| f[..30].iter().map(|p| p[0]).sum::<f32>() / 30.0;
    assert!(low(&frames[5]) > low(&frames[4]) + 0.1, "flash at 150 ms: {} vs {}", low(&frames[5]), low(&frames[4]));
    // no snap to the bottom: the lit height right before the second punch and right after its flash stays about the same
    let (before, after) = (top_lit(&frames[4], 0.2), top_lit(&frames[5 + FLASH], 0.2));
    assert!(after >= before - 10, "continues from the lit height: {before} -> {after}");
    // exactly one rising front afterwards: one contiguous lit run, still climbing for a few frames
    let runs = |f: &[[f32; 3]]| {
        let on = |p: &[f32; 3]| p[0].max(p[1]).max(p[2]) > 0.2;
        (0..f.len()).filter(|&i| on(&f[i]) && (i == 0 || !on(&f[i - 1]))).count()
    };
    for k in 5 + FLASH..10 + FLASH {
        assert_eq!(runs(&frames[k]), 1, "one front at frame {k}");
    }
    let tops: Vec<i32> = (5 + FLASH..8 + FLASH).map(|k| top_lit(&frames[k], 0.2)).collect();
    assert!(tops[2] >= tops[0], "still rising: {tops:?}");
}

#[test]
fn the_segment_direction_flips_in_one_place_and_defaults_to_falling_to_led0() {
    let l = layout();
    let head = |from_start: bool| {
        let mut sc = fight();
        sc.set_fight_fx(3, from_start, 80.0);
        let mut track = Vec::new();
        for k in 0..30 {
            let f = frame(&mut sc, &l, |s| if k == 0 { s.inputs().on_punch_scored(90.0, false, false, 1.0) });
            if k < 15 { continue; } // the base punch (flash, rise, fall) plays first
            // the segment is blue-white: the brightest LED of the bluest ones
            let (i, _) = f.iter().enumerate().skip(4).take(N - 9).max_by(|a, b| a.1[2].partial_cmp(&b.1[2]).unwrap()).unwrap();
            track.push(i);
        }
        track
    };
    let down = head(true);
    assert!(down.first().unwrap() < &60 && down.last().unwrap() > &120, "falls from LED 0 toward the last LED: {down:?}");
    assert!(down.windows(2).all(|w| w[1] >= w[0]), "monotonic: {down:?}");
    let up = head(false);
    assert!(up.first().unwrap() > &120 && up.last().unwrap() < &60, "flipped by one setting: {up:?}");
}

#[test]
fn by_default_the_segment_starts_at_the_top_led_and_falls_to_led0() {
    let l = layout();
    let mut sc = fight(); // no set_fight_fx: the defaults
    let mut track = Vec::new();
    for k in 0..31 {
        let f = frame(&mut sc, &l, |s| if k == 0 { s.inputs().on_punch_scored(90.0, false, false, 1.0) });
        if k < 17 { continue; } // the base punch with the default 130 ms flash plays first
        let (i, _) = f.iter().enumerate().skip(4).take(N - 9).max_by(|a, b| a.1[2].partial_cmp(&b.1[2]).unwrap()).unwrap();
        track.push(i);
    }
    assert!(track.first().unwrap() > &(N - 60), "starts near LED {}: {track:?}", N - 1);
    assert!(track.last().unwrap() < &60, "ends near LED 0 (the bottom): {track:?}");
}

#[test]
fn a_timing_hit_shows_its_cue_at_the_far_end() {
    let l = layout();
    let cue = |timed: bool| {
        let mut sc = fight();
        let mut best = 0.0f32;
        for k in 0..12 {
            let f = frame(&mut sc, &l, |s| {
                if k == 0 { s.inputs().on_punch_scored(50.0, false, timed, 1.0) }
            });
            if k >= FLASH { best = best.max(f[0][1]); } // the flash (frames 0..FLASH) is white; the cue adds green at the far end: LED 0, the bottom (the default direction), over the rise column's red
        }
        best
    };
    assert!(cue(true) > cue(false) + 0.1, "cue {} vs {}", cue(true), cue(false));
}

// ---- WARMING fill

fn shout_scene(seed: u32, hue: f32) -> ArenaScene {
    let mut sc = scene(Mode::Shout, Some(PresetId::Inferno));
    sc.set_shout_fill(hue, seed, 0.65, 1.0);
    sc.set_shout_elec(0.0, 1.0, 0.0); // the fill's colour and whitening alone (the build-up's arcs are in the preset's accents)
    sc
}

fn fill_at(sc: &mut ArenaScene, level: f32) -> Vec<[f32; 3]> {
    let l = layout();
    let mut f = Vec::new();
    for _ in 0..40 {
        f = frame(sc, &l, |s| s.inputs().on_energy(level * 1000.0, 1000.0));
    }
    f.truncate((level * N as f32) as usize);
    f
}

fn hue(p: [f32; 3]) -> f32 {
    let (mx, mn) = (p[0].max(p[1]).max(p[2]), p[0].min(p[1]).min(p[2]));
    let d = mx - mn;
    if d < 1e-4 { return 0.0; }
    let h = if mx == p[0] { ((p[1] - p[2]) / d).rem_euclid(6.0) } else if mx == p[1] { (p[2] - p[0]) / d + 2.0 } else { (p[0] - p[1]) / d + 4.0 };
    h * 60.0
}

/// The most colourful fill pixel (the bar's body, not its bright leading edge).
fn body(f: &[[f32; 3]]) -> [f32; 3] {
    *f.iter().take(f.len().saturating_sub(6)).max_by(|a, b| sat(**a).partial_cmp(&sat(**b)).unwrap()).unwrap()
}

fn sat(p: [f32; 3]) -> f32 {
    let mx = p[0].max(p[1]).max(p[2]);
    if mx <= 0.0 { 0.0 } else { (mx - p[0].min(p[1]).min(p[2])) / mx }
}

fn hue_gap(a: f32, b: f32) -> f32 {
    ((a - b + 540.0).rem_euclid(360.0) - 180.0).abs()
}

#[test]
fn the_fill_hue_differs_between_warming_sessions_and_avoids_white_and_purple() {
    let seed = 1000;
    let (a, b) = (fill_hue_for(seed), fill_hue_for(seed + 3));
    assert!(hue_gap(a, b) > 20.0, "consecutive sessions: {a} then {b}");
    for k in 0..8 {
        let h = fill_hue_for(seed + 3 * k);
        assert!(!(245.0..=305.0).contains(&h) && !(150.0..=200.0).contains(&h) && !(h <= 15.0 || h >= 345.0), "{h} is not the idle red, the old purple or the teal");
    }
    let mut s1 = shout_scene(seed, -1.0);
    let mut s2 = shout_scene(seed + 3, -1.0);
    let (h1, h2) = (hue(body(&fill_at(&mut s1, 0.5))), hue(body(&fill_at(&mut s2, 0.5))));
    assert!(hue_gap(h1, h2) > 20.0, "the drawn fills differ: {h1} vs {h2}");
    assert!(hue_gap(h1, a) < 40.0, "the fill is in the session's hue: drawn {h1}, picked {a}");
    // a fixed hue wins over the session
    let mut fixed = shout_scene(seed, 215.0);
    assert!(hue_gap(hue(body(&fill_at(&mut fixed, 0.5))), 215.0) < 40.0);
}

#[test]
fn half_full_is_still_colour_and_full_is_a_strong_white() {
    let mut sc = shout_scene(7, -1.0);
    let half = fill_at(&mut sc, 0.5);
    let b = body(&half);
    assert!(sat(b) > 0.5, "50% fill is still saturated: {b:?}");
    let mut sc = shout_scene(7, -1.0);
    let full = fill_at(&mut sc, 1.0);
    let mid = &full[20..160];
    let white = mid.iter().filter(|p| sat(**p) < 0.12 && p[0].min(p[1]).min(p[2]) > 0.5).count();
    assert!(white as f32 > mid.len() as f32 * 0.9, "100% fill is near white: {white} of {}", mid.len());
    assert!(mean(mid) > mean(&half[20..half.len() - 5]) * 1.3, "and brighter than at 50%: {} vs {}", mean(mid), mean(&half));
    // mostly colour until the white point: 70% still saturated, 90% clearly whiter than 70%
    let mut sc = shout_scene(7, -1.0);
    let b70 = body(&fill_at(&mut sc, 0.7));
    let mut sc = shout_scene(7, -1.0);
    let f90 = fill_at(&mut sc, 0.9);
    let b90 = body(&f90);
    assert!(sat(b70) > 0.5 && sat(b90) < sat(b70) - 0.15, "ramps late: sat 70% {} 90% {}", sat(b70), sat(b90));
}

#[test]
fn the_fill_is_visibly_pale_from_70_percent_and_white_at_full() {
    // Yarden 5.12: "whitens near 70-80%+, ending bright white". min/max of a fill pixel away from the leading edge.
    let ratio = |level: f32| {
        let mut sc = shout_scene(7, -1.0);
        let p = fill_at(&mut sc, level)[10];
        p[0].min(p[1]).min(p[2]) / p[0].max(p[1]).max(p[2]).max(1e-3)
    };
    let (r50, r70, r80, r90, r100) = (ratio(0.5), ratio(0.7), ratio(0.8), ratio(0.9), ratio(1.0));
    assert!(r70 > r50 + 0.08, "paler already at 70%: {r50} -> {r70}");
    assert!(r80 >= 0.35, "80% is clearly paler: {r80}");
    assert!(r70 < r80 && r80 < r90 && r90 < r100, "monotone {r70} {r80} {r90} {r100}");
    assert!(r100 >= 0.9, "100% is bright white: {r100}");
}

#[test]
fn the_low_flame_is_always_there_and_speech_only_nudges_it() {
    let l = layout();
    let top = |level: f32, shout: f32| {
        let mut sc = scene(Mode::Shout, Some(PresetId::Inferno));
        sc.set_shout_fill(-1.0, 1, 1.0, 2.0);
        let mut m = 0.0;
        for _ in 0..40 {
            let f = frame(&mut sc, &l, |s| {
                s.inputs().on_energy(0.0, 1000.0);
                s.inputs().on_shout_level(level, 0.0);
                if shout > 0.0 { s.inputs().on_shout(shout) }
            });
            m = mean(&f[..60]);
        }
        m
    };
    let (rest, speech, shout) = (top(0.0, 0.0), top(0.3, 0.0), top(0.0, 1.0));
    assert!(rest > 0.01, "always visible at rest: {rest}");
    assert!(speech < rest * 1.8 + 0.02, "ordinary speech is subtle: {speech} vs {rest}");
    assert!(shout > speech * 1.5, "a detected shout is what lifts it: {shout} vs {speech}");
}

#[test]
fn between_punches_the_fight_strip_is_dark_unless_the_ambient_look_is_on() {
    let l = layout();
    for p in std::iter::once(None).chain(PresetId::ALL.into_iter().map(Some)) {
        let mut sc = scene(Mode::Fight, p);
        let mut lit = 0usize;
        for k in 0..240 {
            // a fight at rest: nobody punches or shouts (the energy bar may hold anything: it draws nothing)
            let f = frame(&mut sc, &l, |s| s.inputs().on_energy(if k > 100 { 700.0 } else { 0.0 }, 1000.0));
            lit += f.iter().filter(|p| p[0].max(p[1]).max(p[2]) > 0.0).count();
        }
        assert_eq!(lit, 0, "{p:?}: the strip must stay dark between punches");
        // the same fight with the ambient look switched on (led.fight_ambient) is not dark
        let on = SceneStyle { fight_ambient: 1.0, ..SceneStyle::older_shout() };
        let mut sc = ArenaScene::new(Mode::Fight, &on, p);
        let lit_on: usize = (0..240).map(|_| frame(&mut sc, &l, |_| {}).iter().filter(|p| p[0].max(p[1]).max(p[2]) > 0.02).count()).sum();
        assert!(lit_on > 0, "{p:?}: ambient on shows the preset's look");
    }
    // a punch lights it (flash and the falling segment), and it goes dark again
    let mut sc = scene(Mode::Fight, Some(PresetId::Inferno));
    let lit_after = |sc: &mut ArenaScene, k: usize| frame(sc, &l, |s| if k == 0 { s.inputs().on_punch_scored(40.0, false, false, 1.0) }).iter().filter(|p| p[0].max(p[1]).max(p[2]) > 0.01).count();
    assert!(lit_after(&mut sc, 0) > 50, "the punch flash lights the column");
    let tail: usize = (1..200).map(|k| lit_after(&mut sc, k)).sum::<usize>();
    assert!(tail > 0, "the falling segment is lit for a while");
    assert_eq!(lit_after(&mut sc, 1), 0, "and it is dark again afterwards");
}

#[test]
fn nothing_falls_between_the_hit_and_the_end_of_the_base_punch() {
    let l = layout();
    // a weak punch: its base effect is flash, a low rise, the fall. No light may appear in the upper part of the strip
    // (where the timing segment starts) until that is over.
    let mut sc = fight();
    for k in 0..16 {
        let f = frame(&mut sc, &l, |s| if k == 0 { s.inputs().on_punch_scored(25.0, false, false, 1.0) });
        if k < FLASH {
            continue; // the flash covers the whole strip
        }
        let top = f[(N * 3 / 4)..].iter().map(|p| p[0].max(p[1]).max(p[2])).fold(0.0f32, f32::max);
        assert!(top < 0.12, "frame {k}: light in the top quarter right after the hit ({top})");
    }
}

/// The effect gallery (Yarden 5.12): every base variant keeps the flash at the hit, then the rise; the strong accent and the
/// explosion fired as accents light the strip like their built-in triggers; an accent alone (no punch) still plays.
#[test]
fn gallery_base_variants_keep_the_flash_and_accents_play_on_their_own() {
    use crate::layers::BaseLook;
    use crate::presets::accent::Accent;
    let l = layout();
    for base in BaseLook::ALL {
        for preset in [None, Some(PresetId::Storm)] {
            let mut sc = scene(Mode::Fight, preset);
            sc.inputs().set_fx_levels(crate::layer::FxLevels { timing: 0.0, ambient: 0.0, ..crate::layer::FxLevels::ON });
            sc.set_base_look(base);
            for _ in 0..10 {
                frame(&mut sc, &l, |_| {});
            }
            let calm = frame(&mut sc, &l, |_| {});
            let hit = frame(&mut sc, &l, |s| s.inputs().on_punch_scored(30.0, false, false, 1.0));
            let low = |f: &[[f32; 3]]| mean(&f[..N / 4]);
            assert!(low(&hit) > low(&calm) + 0.2, "{base:?} {preset:?}: flash at the hit ({} vs {})", low(&hit), low(&calm));
            let tops: Vec<i32> = (0..14).map(|_| top_lit(&frame(&mut sc, &l, |_| {}), 0.15)).collect();
            let peak = *tops.iter().max().unwrap();
            assert!(peak > 30, "{base:?} {preset:?}: the light rises ({tops:?})");
            assert!(tops.last().unwrap() < &(peak - 10), "{base:?} {preset:?}: then falls ({tops:?})");
        }
    }
    // the fill and (since 6.12, Yarden "a solid line, without segments") the default comet both light the whole column under
    // the head
    let lit_at_top = |base: BaseLook| {
        let mut sc = scene(Mode::Fight, None);
        sc.inputs().set_fx_levels(crate::layer::FxLevels { timing: 0.0, ambient: 0.0, ..crate::layer::FxLevels::ON });
        sc.set_base_look(base);
        frame(&mut sc, &l, |s| s.inputs().on_punch_scored(100.0, false, false, 1.0));
        (0..6).map(|_| frame(&mut sc, &l, |_| {})).last().unwrap()[N / 10..N / 2].iter().filter(|p| p[0].max(p[1]).max(p[2]) > 0.1).count()
    };
    for base in [BaseLook::Fill, BaseLook::Comet] {
        assert_eq!(lit_at_top(base), N / 2 - N / 10, "{base:?}: the column under the head is lit");
    }
    // accents alone, the arena empty of punches
    for a in [Accent::Strong, Accent::Explosion] {
        let mut sc = scene(Mode::Fight, Some(PresetId::NeonDojo));
        sc.inputs().set_fx_levels(crate::layer::FxLevels { timing: 0.0, ambient: 0.0, ..crate::layer::FxLevels::ON });
        let calm = mean(&frame(&mut sc, &l, |_| {}));
        let best = (0..30).map(|k| mean(&frame(&mut sc, &l, |s| if k == 0 { s.inputs().on_accent(a, 90.0, 1.0) }))).fold(0.0f32, f32::max);
        assert!(best > calm + 0.1, "{a:?} alone lights the strip ({best} vs {calm})");
        // gain 0: nothing
        let mut sc = scene(Mode::Fight, Some(PresetId::NeonDojo));
        sc.inputs().set_fx_levels(crate::layer::FxLevels { timing: 0.0, ambient: 0.0, ..crate::layer::FxLevels::ON });
        let none = (0..30).map(|k| mean(&frame(&mut sc, &l, |s| if k == 0 { s.inputs().on_accent(a, 90.0, 0.0) }))).fold(0.0f32, f32::max);
        assert!(none < 0.01, "{a:?} at gain 0 draws nothing ({none})");
    }
    // a preset kind accent through the scene of another preset
    let mut sc = scene(Mode::Fight, Some(PresetId::IceGhost));
    sc.inputs().set_fx_levels(crate::layer::FxLevels { timing: 0.0, ambient: 0.0, ..crate::layer::FxLevels::ON });
    let a = Accent::parse("inferno:eruption").expect("inferno eruption");
    let best = (0..40).map(|k| mean(&frame(&mut sc, &l, |s| if k == 0 { s.inputs().on_accent(a, 90.0, 1.0) }))).fold(0.0f32, f32::max);
    assert!(best > 0.05, "inferno:eruption over ice / ghost ({best})");
}

/// LED duty (0..255) the home strip shows for a screen value `v` (0..1): the bridge's transfer (`--brightness 0.7`,
/// `--gamma 2.2`, simulator/live/bridge.py) and WLED's realtime scaling `(byte * (bri + 1)) >> 8` with master brightness
/// 128 gamma-corrected (`light.gc.bri` on, 2.8: WS2812FX::setBrightness) to 37. Dither left out: it only spreads levels.
fn strip_duty(v: f32) -> u32 {
    let byte = (255.0 * 0.7 * v.clamp(0.0, 1.0).powf_d(2.2)).round() as u32;
    let bri = (255.0 * (128.0f32 / 255.0).powf_d(2.8) + 0.5) as u32;
    (byte * (bri + 1)) >> 8
}

/// Yarden 5.12 ("empty parts" on the strip, retro_arcade): the SHOUT fill is one continuous bar on the real strip. Every LED
/// inside it (bar edge excluded) is lit after the bridge and WLED, and none falls to a seam far below the bar's typical level
/// (neon_dojo's ruler body sits at about 1/9 of its tick marks by design: 3 vs 26 duty levels).
#[test]
fn the_shout_fill_has_no_dark_holes_on_the_strip() {
    let l = layout();
    for p in PresetId::ALL {
        for &e in &[0.1f32, 0.2, 0.35, 0.5, 0.64, 0.8] {
            let mut sc = scene(Mode::Shout, Some(p));
            sc.set_shout_look(1.0, 2.0); // the live picks: fill emphasis 1, low flame 2
            sc.set_shout_fill(-1.0, 1, 0.65, 1.0);
            for k in 0..90 {
                let f = frame(&mut sc, &l, |s| s.inputs().on_energy(e * 1000.0, 1000.0));
                if k < 45 {
                    continue; // the bar settles
                }
                let top = (e * N as f32) as usize - 2;
                let duty: Vec<u32> = f[..top].iter().map(|px| strip_duty(px[0].max(px[1]).max(px[2]))).collect();
                let mut sorted = duty.clone();
                sorted.sort_unstable();
                let median = sorted[sorted.len() / 2];
                for (i, &d) in duty.iter().enumerate() {
                    assert!(d >= 1, "{} at {e}: LED {i} inside the fill is black on the strip ({:?})", p.name(), f[i]);
                    assert!(d * 10 >= median, "{} at {e}: LED {i} is a dark seam: duty {d} vs the bar's {median}", p.name());
                }
            }
        }
    }
}

/// The hole filling leaves the preset's own bar alone when the fill emphasis is off (`led.shout_fill_boost` 0).
#[test]
fn without_the_fill_emphasis_retro_keeps_its_block_gaps() {
    let l = layout();
    let mut sc = scene(Mode::Shout, Some(PresetId::RetroArcade));
    sc.set_shout_look(0.0, 0.0);
    let mut f = Vec::new();
    for _ in 0..30 {
        f = frame(&mut sc, &l, |s| s.inputs().on_energy(500.0, 1000.0));
    }
    assert!(f[..80].iter().any(|px| px[0].max(px[1]).max(px[2]) == 0.0), "retro's gaps between blocks");
}

// ---- SHOUT fill life (alive fill, sparks and crackle, charge-up; Yarden 5.12 "the SHOUT lighting is a bit boring")

/// A SHOUT scene with the three life layers at the given strengths, the live picks otherwise (emphasis 1, low flame 2).
fn life_scene(p: PresetId, alive: f32, sparks: f32, charge: f32) -> ArenaScene {
    let mut sc = scene(Mode::Shout, Some(p));
    sc.set_shout_look(1.0, 2.0);
    sc.set_shout_fill(-1.0, 1, 0.65, 1.0);
    sc.set_shout_fx(alive, sparks, charge);
    sc.set_shout_elec(0.0, 1.0, 0.0); // the build-up (flicker, electricity) has its own tests: tests/shout_elec.rs
    sc
}

/// `frames` frames at a steady bar level, after 45 settling frames.
fn hold(sc: &mut ArenaScene, level: f32, frames: usize) -> Vec<Vec<[f32; 3]>> {
    let l = layout();
    (0..45 + frames).map(|_| frame(sc, &l, |s| s.inputs().on_energy(level * 1000.0, 1000.0))).skip(45).collect()
}

fn lum(p: &[f32; 3]) -> f32 {
    p[0].max(p[1]).max(p[2])
}

/// Mean frame-to-frame change of the brightest channel of the LEDs well inside the fill.
fn in_fill_change(frames: &[Vec<[f32; 3]>], level: f32) -> f32 {
    let top = (level * N as f32) as usize - 8;
    let (mut sum, mut cnt) = (0.0, 0);
    for w in frames.windows(2) {
        for i in 4..top {
            sum += (lum(&w[1][i]) - lum(&w[0][i])).abs();
            cnt += 1;
        }
    }
    sum / cnt as f32
}

/// The emphasis used to flatten every preset's own SHOUT animation (storm 0.04 -> 0.002 per frame in the fill). With the
/// alive fill the in-fill change is there again and grows with the bar.
#[test]
fn the_fill_is_alive_and_more_so_the_fuller_it_gets() {
    let change = |p: PresetId, alive: f32, level: f32| {
        let mut sc = life_scene(p, alive, 0.0, 0.0);
        in_fill_change(&hold(&mut sc, level, 90), level)
    };
    let (c30, c60, c90) = (change(PresetId::Storm, 1.0, 0.3), change(PresetId::Storm, 1.0, 0.6), change(PresetId::Storm, 1.0, 0.9));
    let flat = change(PresetId::Storm, 0.0, 0.6);
    assert!(c60 > 0.01, "storm at 60% changes {c60} per frame inside the fill");
    assert!(c60 > flat * 3.0, "alive {c60} vs flattened {flat}");
    assert!(c30 < c60 && c60 < c90, "rises with the fill: {c30} < {c60} < {c90}");
    for p in PresetId::ALL {
        assert!(change(p, 1.0, 0.6) > 0.004, "{} is alive at 60%: {}", p.name(), change(p, 1.0, 0.6));
    }
}

/// Differences between two renders of the same inputs, per frame: the LED indices where they differ by more than 0.03 (a bright
/// addition can move the whole frame's mean past `FRAME_CAP`, which rescales every LED by a hair).
fn differing(a: &[Vec<[f32; 3]>], b: &[Vec<[f32; 3]>]) -> Vec<Vec<usize>> {
    a.iter().zip(b).map(|(x, y)| (0..N).filter(|&i| x[i].iter().zip(&y[i]).any(|(p, q)| (p - q).abs() > 0.03)).collect()).collect()
}

/// LEDs where `a` is brighter than `b` by more than 0.06: what an added spark or arc looks like (not the hair-thin rescale a
/// frame-mean cap puts on everything else).
fn brighter(a: &[Vec<[f32; 3]>], b: &[Vec<[f32; 3]>]) -> Vec<Vec<usize>> {
    a.iter().zip(b).map(|(x, y)| (0..N).filter(|&i| x[i].iter().zip(&y[i]).any(|(p, q)| p - q > 0.06)).collect()).collect()
}

#[test]
fn sparks_leave_the_fill_line_only_at_the_higher_levels() {
    for p in PresetId::ALL {
        for (level, want) in [(0.15f32, false), (0.2, false), (0.6, true), (0.85, true)] {
            let on = hold(&mut life_scene(p, 0.0, 1.0, 0.0), level, 90);
            let off = hold(&mut life_scene(p, 0.0, 0.0, 0.0), level, 90);
            let line = (level * N as f32) as usize + 1;
            let above: usize = brighter(&on, &off).iter().map(|d| d.iter().filter(|&&i| i > line + 8).count()).sum();
            assert_eq!(above > 0, want, "{} at {level}: {above} LED-frames of sparks above the line", p.name());
            if !want {
                assert!(brighter(&on, &off).iter().all(|d| d.is_empty()), "{} at {level}: nothing differs", p.name());
            }
        }
    }
    // the line crackles from 50 % (sparks alone rise from 25 %)
    let (on, off) = (hold(&mut life_scene(PresetId::Storm, 0.0, 1.0, 0.0), 0.55, 60), hold(&mut life_scene(PresetId::Storm, 0.0, 0.0, 0.0), 0.55, 60));
    let line = (0.55 * N as f32) as usize;
    assert!(brighter(&on, &off).iter().any(|d| d.iter().any(|&i| (line..line + 7).contains(&i))), "the line crackles at 55%");
}

#[test]
fn arcs_flicker_through_the_top_of_the_bar_from_70_percent() {
    for p in PresetId::ALL {
        for (level, want) in [(0.5f32, false), (0.6, false), (0.69, false), (0.8, true), (0.88, true)] {
            let on = hold(&mut life_scene(p, 0.0, 0.0, 1.0), level, 120);
            let off = hold(&mut life_scene(p, 0.0, 0.0, 0.0), level, 120);
            let d = brighter(&on, &off);
            let hit: usize = d.iter().map(Vec::len).sum();
            assert_eq!(hit > 0, want, "{} at {level}: {hit} LED-frames of arcs", p.name());
            // the arcs stay in the bar's upper part: nothing in its bottom third, nothing far above the line
            let edge = (level * N as f32) as usize;
            let bad: Vec<usize> = d.iter().flatten().copied().filter(|&i| !(i + 70 > edge && i <= edge + 6)).collect();
            assert!(bad.is_empty(), "{} at {level}: arc outside the top of the bar {:?} edge {edge}", p.name(), &bad[..bad.len().min(6)]);
        }
    }
}

/// The pulse from 90 %: the fill dims and brightens in turn, faster the fuller it is; a full bar opens with a strobe.
#[test]
fn from_90_percent_the_fill_pulses_and_a_full_bar_strobes() {
    let l = layout();
    let series = |level: f32, frames: usize| -> Vec<f32> {
        let mut sc = life_scene(PresetId::Inferno, 0.0, 0.0, 1.0);
        (0..frames).map(|_| mean(&frame(&mut sc, &l, |s| s.inputs().on_energy(level * 1000.0, 1000.0))[..100])).collect()
    };
    let swing = |v: &[f32]| v[45..].iter().cloned().fold(0.0f32, f32::max) - v[45..].iter().cloned().fold(1.0f32, f32::min);
    assert!(swing(&series(0.8, 120)) < 0.02, "no pulse at 80%");
    assert!(swing(&series(0.97, 120)) > 0.03, "pulse at 97%");
    // full: the first 0.6 s alternate, with the dark frames well below the lit ones, then it settles
    let full = series(1.0, 60);
    let dark = full[..16].iter().filter(|&&m| m < 0.5 * full[..16].iter().cloned().fold(0.0f32, f32::max)).count();
    assert!(dark >= 4, "strobe at 100%: {dark} dark frames in the first 16 ({:?})", &full[..16]);
    assert!(full[30..].iter().all(|&m| m > 0.2), "after the strobe the bar stays lit");
    // charge 0 = no pulse, no strobe
    let mut sc = life_scene(PresetId::Inferno, 0.0, 0.0, 0.0);
    let calm: Vec<f32> = (0..60).map(|_| mean(&frame(&mut sc, &l, |s| s.inputs().on_energy(1000.0, 1000.0))[..100])).collect();
    assert!(swing(&calm) < 0.02, "charge 0 is steady at full");
}

/// Flicker only dims: no LED inside the fill goes black or far below its steady level (the strobe at a full bar excepted), at any
/// level the bar passes through, in every preset, with the real strip's scaling.
#[test]
fn the_living_fill_has_no_black_led_inside_it() {
    let l = layout();
    for p in PresetId::ALL {
        let mut sc = life_scene(p, 1.0, 1.0, 1.0);
        for k in 0..420 {
            let e = (k as f32 / 400.0).min(0.99); // a slow climb through every level, up to just under full
            let f = frame(&mut sc, &l, |s| s.inputs().on_energy(e * 1000.0, 1000.0));
            if k < 30 {
                continue;
            }
            let top = (e * N as f32) as usize;
            for (i, px) in f[..top.saturating_sub(2)].iter().enumerate() {
                assert!(strip_duty(lum(px)) >= 1, "{} at {e:.2}: LED {i} inside the fill is black on the strip ({px:?})", p.name());
                assert!(lum(px) > 0.05, "{} at {e:.2}: LED {i} dark inside the fill ({px:?})", p.name());
            }
        }
    }
}

/// The flicker is visible on the real strip, not only on the screen: through the bridge's transfer and WLED's bus brightness
/// (37/255, about 26 steps per channel) the LEDs of a 85 % bar swing by several duty levels, where the flattened bar barely moved.
#[test]
fn the_flicker_is_visible_on_the_real_strip() {
    let swing = |alive: f32| {
        let mut sc = life_scene(PresetId::Inferno, alive, 0.0, 0.0);
        let frames = hold(&mut sc, 0.85, 90);
        let mut total = 0u32;
        for i in 10..120 {
            let d: Vec<u32> = frames.iter().map(|f| strip_duty(lum(&f[i]))).collect();
            total += d.iter().max().unwrap() - d.iter().min().unwrap();
        }
        total as f32 / 110.0
    };
    let (on, off) = (swing(1.0), swing(0.0));
    assert!(on >= 4.0, "mean duty swing per LED with the alive fill: {on} levels (of ~26)");
    assert!(on > off + 2.0, "alive {on} vs flattened {off}");
}

/// The climb is a pure function of the inputs: replaying it gives the same bytes (the wasm build and the brain run the same code;
/// `golden.txt` pins the bytes for every preset and `simulator/web/test/led_parity.mjs` checks the wasm against them).
#[test]
fn the_charge_up_climb_replays_byte_for_byte_in_every_preset() {
    let l = layout();
    for p in PresetId::ALL {
        let run = || {
            let mut sc = life_scene(p, 1.0, 1.0, 1.0);
            let mut bytes = Vec::new();
            for k in 0..360 {
                let e = (k as f32 / 330.0).min(1.0);
                f(&mut sc, &l, e, &mut bytes);
            }
            bytes
        };
        fn f(sc: &mut ArenaScene, l: &ColumnLayout, e: f32, out: &mut Vec<u8>) {
            sc.inputs().on_energy(e * 1000.0, 1000.0);
            let inputs = sc.begin_frame(DT);
            out.extend(sc.render_strip(0, 0, l, &inputs, DT));
        }
        assert!(run() == run(), "{}: two replays differ", p.name());
    }
}

/// Switching a layer off gives back what it added: with all three at 0 the fill is the plain emphasised bar.
#[test]
fn each_layer_has_its_own_switch() {
    let l = layout();
    let all_off = hold(&mut life_scene(PresetId::Storm, 0.0, 0.0, 0.0), 0.8, 30);
    let plain = {
        let mut sc = scene(Mode::Shout, Some(PresetId::Storm));
        sc.set_shout_look(1.0, 2.0);
        sc.set_shout_fill(-1.0, 1, 0.65, 1.0);
        sc.set_shout_fx(0.0, 0.0, 0.0);
        sc.set_shout_elec(0.0, 1.0, 0.0);
        hold(&mut sc, 0.8, 30)
    };
    assert!(all_off == plain);
    let _ = l;
    for (a, s, c) in [(1.0, 0.0, 0.0), (0.0, 1.0, 0.0), (0.0, 0.0, 1.0)] {
        let got = hold(&mut life_scene(PresetId::Storm, a, s, c), 0.8, 60);
        let base = hold(&mut life_scene(PresetId::Storm, 0.0, 0.0, 0.0), 0.8, 60);
        assert!(differing(&got, &base).iter().any(|d| !d.is_empty()), "layer ({a}, {s}, {c}) draws something at 80%");
    }
}

/// Yarden 5.12: "Storm's rain, remove it completely". The falling white-blue drops used to reach from the top of the strip
/// down to the bar even at an empty bar; above the bar edge Storm's SHOUT is now only its dim cloud (sparks off here).
#[test]
fn storm_shout_has_no_rain_above_the_bar() {
    for level in [0.0f32, 0.5] {
        let frames = hold(&mut life_scene(PresetId::Storm, 0.0, 0.0, 0.0), level, 240);
        let edge = (level * N as f32) as usize;
        let worst = frames.iter().flat_map(|f| f[edge + 12..].iter().map(lum)).fold(0.0f32, f32::max);
        assert!(worst < 0.12, "level {level}: a lit LED {worst} above the bar edge {edge}");
    }
}

/// Flicker option B (Yarden 5.12): a strong punch's echoes can be confined to the lower zone and/or fade out instead of taking
/// the whole strip over in blocks. The frames differ from the same punch without echoes only where the echoes are drawn.
/// A bug this still misses: whether the faded or lower-zone echo still reads as a stutter on the real strip.
#[test]
fn echo_zone_and_fade_leave_the_rest_of_the_strip_alone() {
    let l = layout();
    let run = |echoes: u32, zone: f32, fade_ms: f32| -> Vec<Vec<[f32; 3]>> {
        let mut sc = ArenaScene::new(Mode::Fight, &SceneStyle { strong_echoes: echoes, punch_fx: vec![("v2".into(), 0.0)], ..SceneStyle::older_shout() }, None);
        sc.set_echo_style(zone, fade_ms);
        sc.set_punch_param("rise_look", 1.0); // the lab's solid run replaces the echo light under it
        for _ in 0..30 {
            frame(&mut sc, &l, |_| {});
        }
        sc.inputs().set_fx_levels(crate::layer::FxLevels { timing: 0.0, ..crate::layer::FxLevels::ON });
        after_punch(&mut sc, &l, 95.0, true, 24)
    };
    let none = run(0, 1.0, 0.0);
    // blocks (as before): some frame after the impact flash is one colour on every LED
    let blocks = run(3, 1.0, 0.0);
    let uniform = |f: &Vec<[f32; 3]>| f.iter().all(|p| *p == f[0]);
    assert!(blocks.iter().skip(4).any(uniform), "whole-strip echo blocks take the strip over");
    // lower zone: never a takeover after the impact flash; above the zone the frame is exactly the no-echo frame
    let zone = run(3, 0.4, 0.0);
    assert!(!zone.iter().skip(4).any(uniform), "a lower-zone echo is not a takeover");
    let mut lit = 0;
    for (k, (a, b)) in zone.iter().zip(&none).enumerate().skip(4) {
        let diff: Vec<usize> = (0..N).filter(|&i| a[i] != b[i]).collect();
        if !diff.is_empty() {
            lit += 1;
        }
        assert!(diff.iter().all(|&i| i <= (0.4 * N as f32) as usize + 3), "frame {k}: echo light only in the lower zone, got LEDs {diff:?}");
    }
    assert!(lit >= 2, "the echoes still show ({lit} frames differ from no echoes)");
    // fade: the light after an echo's hold is not zero for a few frames (a cut would be)
    let fade = run(3, 1.0, 150.0);
    assert!(!fade.iter().skip(4).any(uniform), "a fading echo is not a takeover");
    let echo_level = |fr: &[Vec<[f32; 3]>]| -> Vec<f32> { fr.iter().zip(&none).map(|(a, b)| (0..N / 4).map(|i| (a[i].iter().sum::<f32>() - b[i].iter().sum::<f32>()).max(0.0)).sum::<f32>() / (N / 4) as f32).collect() };
    let lv = echo_level(&fade);
    let peak = lv.iter().cloned().fold(0.0f32, f32::max);
    assert!(peak > 0.1, "echo light {lv:?}");
    let p = lv.iter().position(|&x| x == peak).unwrap();
    assert!(lv[p + 1] > 0.3 * peak && lv[p + 1] < peak, "after its peak an echo decays, it does not cut: {lv:?}");
}

// ---- Yarden's lab values (6.12): the punch layer at its defaults

/// The strong impact flash is pure white, a plain punch's flash too (his `strongWhite` 1, `flashColor` #ffffff, `amp` 1).
/// A bug this still misses: the flash's brightness on the real strip after the bridge's gamma.
#[test]
fn the_default_flash_is_pure_white_at_every_power() {
    let l = layout();
    for power in [20.0f32, 55.0, 80.0, 100.0] {
        let mut sc = fight_rise();
        let fr = after_punch(&mut sc, &l, power, power >= 75.0, 4);
        for k in 0..2 {
            assert!(fr[k].iter().all(|p| *p == [1.0, 1.0, 1.0]), "power {power} frame {k}: {:?}", fr[k][0]);
        }
    }
}

/// The lab's rise: one solid run, every lit LED the same colour, the scene's own (inferno [1, .235, .15] scaled by
/// `level * (1 - byPower + byPower k)` and snapped), no magenta and no sparks for a strong punch.
#[test]
fn the_default_rise_is_one_solid_scene_coloured_run_without_sparks() {
    let l = layout();
    let mut sc = fight_rise();
    let fr = after_punch(&mut sc, &l, 95.0, true, 40);
    let mut seen = 0;
    for (k, f) in fr.iter().enumerate().skip(FLASH + 1) {
        let c = f[0];
        let run = f.iter().take_while(|p| **p == c).count();
        if run < 5 {
            continue;
        }
        seen += 1;
        assert!(c[0] > c[2] + 0.3 && c[0] > 0.5, "frame {k}: the scene's own warm colour, not the strong cyan: {c:?}");
    }
    assert!(seen >= 5, "the run was seen in {seen} frames");
}

/// Turning the old look back on: `rise_look` 1 and `rise_strong` 1 give the soft magenta column with sparks of before.
#[test]
fn the_old_rise_look_is_still_available() {
    let l = layout();
    let mut sc = fight_rise();
    assert!(sc.set_punch_param("rise_look", 1.0) && sc.set_punch_param("rise_strong", 1.0) && !sc.set_punch_param("nope", 1.0));
    sc.set_punch_param("strong_white", 0.85);
    let fr = after_punch(&mut sc, &l, 95.0, true, 30);
    assert!(fr.iter().skip(FLASH + 1).any(|f| f[0][0] < 0.3 && f[0][2] > f[0][0] + 0.2), "the strong colour (cyan, no red at LED 0) on the soft column");
    assert!(fr.iter().skip(FLASH).map(|f| isolated(f)).max().unwrap() >= 3, "sparks");
}

/// The lab table: at the defaults a strong punch adds the heat ring on its first hit, not after seconds of punching.
#[test]
fn the_heat_ring_comes_with_the_first_strong_punch() {
    let l = layout();
    let ring = |power: f32| {
        let mut sc = fight_rise();
        sc.set_punch_param("rise_look", 1.0);
        sc.set_fight_table("x_heat_on", 1.0);
        let with: Vec<_> = after_punch(&mut sc, &l, power, power >= 75.0, 30);
        let mut off = fight_rise();
        off.set_punch_param("rise_look", 1.0);
        let without = after_punch(&mut off, &l, power, power >= 75.0, 30);
        with.iter().zip(&without).filter(|(a, b)| a != b).count()
    };
    assert_eq!(ring(74.0), 0, "below 75: no ring");
    assert!(ring(80.0) >= 5, "a ring after the rise's peak");
}

/// The punch-flash strength (`light.punchflash`) dims the rise's solid run too, not only the white flash (the lab has no such level).
#[test]
fn the_punch_flash_strength_dims_the_rise_run() {
    let l = layout();
    let run_at = |strength: f32| {
        let mut sc = fight_rise();
        sc.inputs().set_fx_levels(crate::layer::FxLevels { timing: 0.0, flash: strength, ..crate::layer::FxLevels::ON });
        sc.set_fight_fx(0, false, 130.0); // no echoes: they scale with the strength too
        frame(&mut sc, &l, |s| s.inputs().on_punch(60.0));
        for _ in 0..12 {
            frame(&mut sc, &l, |_| {}); // past the white flash (0.13 s)
        }
        // the brightest LED 0 while the run climbs and holds
        (0..40).map(|_| frame(&mut sc, &l, |_| {})[0].iter().cloned().fold(0.0f32, f32::max)).fold(0.0f32, f32::max)
    };
    let (full, third) = (run_at(1.0), run_at(0.3));
    assert!(full > 0.3, "the run is lit at full strength: {full}");
    assert!(third < full * 0.6 && third > 0.0, "strength 0.3 dims the run: {third} vs {full}");
}

/// The open choices for 7.12 (docs/LEDS.md): every new `led.punch_fx` key is known; at its default (and every ring knob and guard
/// value while its switch is off) the frames are those of before, byte for byte; flipping a switch does change them.
#[test]
fn the_open_choices_change_nothing_until_switched_on() {
    let l = layout();
    let run = |keys: &[(&str, f32)]| {
        let mut sc = fight_rise();
        for (k, v) in keys {
            assert!(sc.set_punch_param(k, *v), "{k} is a punch_fx key");
        }
        let mut fr = after_punch(&mut sc, &l, 95.0, true, 30);
        fr.extend(after_punch(&mut sc, &l, 60.0, false, 10)); // a quick second punch (interrupts, the rise continues)
        fr.extend(after_punch(&mut sc, &l, 85.0, true, 30));
        fr
    };
    let base = run(&[]);
    let inert = [
        ("rise_shape", 0.0), ("ring_level", 0.4), ("ring_thick", 9.0), ("ring_soft", 0.0), ("ring_trail", 30.0), ("ring_trail_level", 1.0),
        ("ring_thick_by_power", 2.0), ("ring_bright_by_power", 1.0), ("ring_tint", 1.0),
        ("flash_guard", 0.0), ("flash_guard_amp", 0.1), ("flash_guard_per_sec", 1.0),
    ];
    assert!(inert.iter().all(|(k, _)| crate::layers::fight_fx::PUNCH_PARAMS.contains(k)), "every new key is listed in PUNCH_PARAMS");
    assert_eq!(run(&inert), base, "rise_shape 0 and flash_guard 0: the ring and guard values change nothing");
    // Punch v2: every v2_* tunable with `v2` 0 changes nothing, and `v2` 1 is a different look
    let v2_keys: Vec<(&str, f32)> = crate::punch_v2::V2_KEYS.iter().filter(|k| **k != "v2").map(|k| (*k, 0.5)).collect();
    assert!(v2_keys.iter().all(|(k, _)| crate::layers::fight_fx::PUNCH_PARAMS.contains(k)), "every v2 key is listed in PUNCH_PARAMS");
    assert_eq!(run(&v2_keys), base, "v2 0: the v2 tunables change nothing");
    for (k, v) in [("rise_shape", 1.0), ("rise_shape", 2.0), ("flash_guard", 1.0), ("v2", 1.0)] {
        let on = run(&[(k, v)]);
        assert!(on.iter().zip(&base).any(|(a, b)| a != b), "{k} {v} changes the frames");
    }
}

/// Punch v2's tier comes from the punch's power, not from the host's `strong` flag. The brain's wled_manager passes the flag only when the strong role's accent is the
/// strong punch (and the sim never does), so a strong-tier punch must look the same with the flag true or false: the lab's `powerKind` (>= 75).
/// Drawn through `ArenaScene::render`, which composes v2 over the strip (`render_strip` alone leaves the v2 punch out).
#[test]
fn punch_v2_tier_does_not_depend_on_the_hosts_strong_flag() {
    let l = layout();
    let run = |power: f32, strong: bool| {
        let mut sc = fight_rise();
        assert!(sc.set_punch_param("v2", 1.0));
        (0..40)
            .map(|k| {
                if k == 0 {
                    sc.inputs().on_punch_scored(power, strong, false, 1.0);
                }
                let inputs = sc.begin_frame(DT);
                sc.render(0, std::slice::from_ref(&l), &inputs, DT)
            })
            .collect::<Vec<_>>()
    };
    let peak = |fr: &[Vec<u8>]| fr.iter().flatten().copied().max().unwrap_or(0) as u32;
    for power in [75.0, 90.0, 100.0] {
        assert_eq!(run(power, false), run(power, true), "power {power}: the strong flag changes nothing under v2");
    }
    // the medium tier stays medium whatever the host says
    assert_eq!(run(55.0, false), run(55.0, true), "power 55: a stray strong flag does not make a medium punch strong");
    assert_eq!(run(74.0, false), run(74.0, true), "power 74 (just under the tier): still no influence of the flag");
    let (m, s) = (run(55.0, false), run(90.0, false));
    assert!(peak(&s[..4]) > peak(&m[..4]), "the strong punch is brighter than the medium one ({} vs {} of 255)", peak(&s[..4]), peak(&m[..4]));
}
