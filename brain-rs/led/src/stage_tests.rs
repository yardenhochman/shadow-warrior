//! Frame checks for the FIGHT stage effects, the WARMING fill look and the COOLDOWN fade (Yarden 5.12),
//! through the same `ArenaScene` the brain and the simulator draw with.
use crate::arena::{ArenaScene, SceneStyle};
use crate::presets::{Mode, PresetId};
use crate::math::DetMath;
use crate::ColumnLayout;

const DT: f32 = 1.0 / 30.0;
const N: usize = 180;

fn scene(mode: Mode, preset: Option<PresetId>) -> ArenaScene {
    ArenaScene::new(mode, &SceneStyle::default(), preset)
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
/// (80 ms: frames 0, 33 and 67 ms at 30 fps) every one of the 180 LEDs shows one colour, near-white for a strong punch and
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
        for k in 0..3 {
            assert!(fr[k].iter().all(|p| *p == fr[k][0]), "power {power}: frame {k} ({} ms) is one colour on all {N} LEDs", k * 33);
            assert_eq!(fr[k][0], fr[0][0], "power {power}: the flash holds steady for 67 ms");
            let c = fr[k][0];
            assert!(c[0].max(c[1]).max(c[2]) > 0.85, "power {power}: frame {k} is bright: {c:?}");
            let white = c[0].min(c[1]).min(c[2]) / c[0].max(c[1]).max(c[2]);
            if strong {
                assert!(white > 0.7, "power {power}: a strong flash is near-white (min/max {white:.2})");
            }
        }
        // then the flash is gone: the base frame again, the rise climbing from the bottom
        assert!(fr[3].iter().any(|p| *p != fr[3][0]), "power {power}: the frame after the flash is the normal one");
        let tops: Vec<i32> = fr[3..].iter().map(|f| top_lit(f, 0.2)).collect();
        let (_, hi) = peak_of(&tops);
        assert!(tops[0] < 100 && hi > tops[0] + 10, "power {power}: then the rise climbs {tops:?}");
    }
}

#[test]
fn a_weak_punch_peaks_lower_and_later_than_a_strong_one() {
    let l = layout();
    let peak = |power: f32| {
        let mut sc = fight_rise();
        let tops: Vec<i32> = after_punch(&mut sc, &l, power, power >= 75.0, 40).iter().skip(3).map(|f| top_lit(f, 0.2)).collect();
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
        (0..40)
            .map(|k| frame(&mut sc, &l, |s| if k == 0 { s.inputs().on_punch_scored(power, strong, false, 1.0); if burst { s.inputs().on_burst(1.0) } }))
            .map(|f| isolated(&f))
            .max()
            .unwrap()
    };
    assert_eq!(sparks(30.0, false, false), 0, "weak punch: no accent");
    assert_eq!(sparks(70.0, false, false), 0, "hard but not strong: no accent");
    assert!(sparks(90.0, true, false) >= 3, "strong punch: the dissolve at the top");
    // the bar-full explosion waits for the top of the rise
    let l2 = layout();
    let mut sc = fight_rise();
    let means: Vec<f32> = (0..40).map(|k| mean(&frame(&mut sc, &l2, |s| if k == 0 { s.inputs().on_punch_scored(30.0, false, false, 1.0); s.inputs().on_burst(1.0) }))).collect();
    let calm = fight_rise();
    drop(calm);
    let (first_big, _) = means.iter().enumerate().skip(3).find(|(_, m)| **m > 0.5).expect("explosion"); // frames 0-2 are the flash
    assert!(first_big >= 4, "the explosion starts after the flash and the climb, at frame {first_big}: {means:?}");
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
    assert!(festive_mix(0.0) == 0.0 && festive_mix(fest(55.0)) < 0.35 && festive_mix(1.0) == 1.0);

    // on the strip: sparks and flash peaks after one punch
    let l = layout();
    let run = |power: f32| {
        let mut sc = fight_rise();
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
    // no snap to the bottom: the lit height right before and after the second punch stays about the same
    let (before, after) = (top_lit(&frames[4], 0.2), top_lit(&frames[6], 0.2));
    assert!(after >= before - 10, "continues from the lit height: {before} -> {after}");
    // exactly one rising front afterwards: one contiguous lit run, still climbing for a few frames
    let runs = |f: &[[f32; 3]]| {
        let on = |p: &[f32; 3]| p[0].max(p[1]).max(p[2]) > 0.2;
        (0..f.len()).filter(|&i| on(&f[i]) && (i == 0 || !on(&f[i - 1]))).count()
    };
    for k in 9..14 {
        assert_eq!(runs(&frames[k]), 1, "one front at frame {k}");
    }
    let tops: Vec<i32> = (8..11).map(|k| top_lit(&frames[k], 0.2)).collect();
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
    for k in 0..30 {
        let f = frame(&mut sc, &l, |s| if k == 0 { s.inputs().on_punch_scored(90.0, false, false, 1.0) });
        if k < 15 { continue; }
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
            best = best.max(f[0][1] - f[0][0]); // green-ish at the far end: LED 0, the bottom (the default direction)
        }
        best
    };
    assert!(cue(true) > cue(false) + 0.1, "cue {} vs {}", cue(true), cue(false));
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
        let on = SceneStyle { fight_ambient: 1.0, ..SceneStyle::default() };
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
        if k < 3 {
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

// ---- SHOUT: the charging tank (Yarden 6.12) ----

/// One SHOUT strip frame at bar `level`, with a loud voice and a shout every 6th frame (they must change nothing).
fn tank_frame(sc: &mut ArenaScene, level: f32, k: usize) -> Vec<[f32; 3]> {
    frame(sc, &layout(), |s| {
        s.inputs().on_energy(level * 1000.0, 1000.0);
        s.inputs().on_shout_level(1.0);
        if k % 6 == 0 {
            s.inputs().on_shout(1.0);
        }
    })
}

/// Lit LEDs: everything above them is black.
fn lit_count(f: &[[f32; 3]]) -> usize {
    f.iter().rposition(|p| p.iter().any(|&c| c > 0.0)).map_or(0, |i| i + 1)
}

fn hue_deg(p: [f32; 3]) -> f32 {
    let (mx, mn) = (p[0].max(p[1]).max(p[2]), p[0].min(p[1]).min(p[2]));
    let d = (mx - mn).max(1e-6);
    60.0 * if mx == p[0] { ((p[1] - p[2]) / d).rem_euclid(6.0) } else if mx == p[1] { (p[2] - p[0]) / d + 2.0 } else { (p[0] - p[1]) / d + 4.0 }
}

/// Below the final stretch the fill is one solid colour (every LED under the head the same bytes), it only grows and
/// brightens as the bar rises, the head is the single brightest LED, and above it the strip is black, however loud the
/// voice and however many shouts arrive (no flame, sparks, arcs, flicker or voice meter).
#[test]
fn below_the_final_stretch_the_fill_is_one_solid_colour_that_grows_and_brightens() {
    for p in std::iter::once(None).chain(PresetId::ALL.into_iter().map(Some)) {
        let mut sc = scene(Mode::Shout, p);
        let (mut last_lit, mut last_body) = (0usize, 0.0f32);
        for k in 0..=260 {
            let level = 0.87 * k as f32 / 260.0;
            let f = tank_frame(&mut sc, level, k);
            let lit = lit_count(&f);
            assert!(lit >= last_lit, "{p:?} {level:.3}: the fill shrank {last_lit} -> {lit}");
            assert_eq!(lit, (level * N as f32).ceil() as usize, "{p:?} {level:.3}: lit LEDs follow the bar");
            last_lit = lit;
            if lit < 2 {
                continue;
            }
            let (body, head) = (f[0], f[lit - 1]);
            assert!(f[..lit - 1].iter().all(|q| *q == body), "{p:?} {level:.3}: the body is one colour");
            assert!(head.iter().zip(&body).all(|(h, b)| h >= b) && head.iter().sum::<f32>() > body.iter().sum::<f32>() + 0.1, "{p:?} {level:.3}: head {head:?} is the brightest point over {body:?}");
            let b = body.iter().sum::<f32>();
            assert!(b + 2.0 / 255.0 >= last_body, "{p:?} {level:.3}: the body got darker ({last_body} -> {b})");
            last_body = b;
        }
        // a steady bar is a still frame: nothing moves
        let a = tank_frame(&mut sc, 0.6, 1);
        for k in 2..60 {
            assert_eq!(tank_frame(&mut sc, 0.6, k), a, "{p:?}: a steady 60 % bar changed on frame {k}");
        }
    }
}

/// The scene colours Yarden named (storm blue, inferno orange, neon pink), and it whitens as it fills.
#[test]
fn each_scene_fills_in_its_own_colour_and_whitens_toward_the_top() {
    let body = |p: PresetId, level: f32| {
        let mut sc = scene(Mode::Shout, Some(p));
        tank_frame(&mut sc, level, 1)[0]
    };
    for (p, lo, hi) in [(PresetId::Storm, 210.0, 235.0), (PresetId::Inferno, 15.0, 35.0), (PresetId::NeonDojo, 315.0, 340.0)] {
        let h = hue_deg(body(p, 0.3));
        assert!((lo..=hi).contains(&h), "{}: hue {h}", p.name());
        let sat = |c: [f32; 3]| 1.0 - c[0].min(c[1]).min(c[2]) / c[0].max(c[1]).max(c[2]);
        let (s_lo, s_hi) = (sat(body(p, 0.2)), sat(body(p, 0.85)));
        assert!(s_hi < s_lo - 0.25, "{}: whiter near the top ({s_lo} -> {s_hi})", p.name());
        // on the real strip the body keeps its colour: the second channel survives the bus brightness
        let c = body(p, 0.05);
        assert!(strip_duty(c[0].max(c[1]).max(c[2])) >= 8, "{}: a nearly empty bar is clearly lit on the strip", p.name());
    }
}

/// From `flicker_at` (0.88) the whole fill is white, yellow or red, one colour at a time, in that order, changing 8 times a
/// second (3-4 frames each at 30 fps), starting on white; below it again, the solid fill is back.
#[test]
fn the_final_stretch_cycles_white_yellow_red_over_the_whole_fill() {
    use crate::layers::shout_tank::FLICKER_COLOURS;
    for p in [PresetId::Storm, PresetId::Inferno, PresetId::NeonDojo] {
        let mut sc = scene(Mode::Shout, Some(p));
        let mut seq = Vec::new();
        for k in 0..60 {
            let level = 0.88 + 0.1 * k as f32 / 60.0;
            let f = tank_frame(&mut sc, level, k);
            let lit = lit_count(&f);
            let head = f[lit - 1];
            let idx = FLICKER_COLOURS.iter().position(|c| c.iter().zip(&head).all(|(a, b)| (a - b).abs() < 0.01)).unwrap_or_else(|| panic!("{p:?} frame {k}: head {head:?} is not white / yellow / red"));
            assert!(f[..lit - 1].iter().all(|q| q.iter().zip(&FLICKER_COLOURS[idx]).all(|(a, b)| (a - 0.9 * b).abs() < 0.01)), "{p:?} frame {k}: the whole fill is that colour");
            seq.push(idx);
        }
        assert_eq!(seq[0], 0, "starts on white");
        let mut runs = vec![(seq[0], 1)];
        for &c in &seq[1..] {
            if c == runs.last().unwrap().0 { runs.last_mut().unwrap().1 += 1 } else { runs.push((c, 1)) }
        }
        for w in runs.windows(2) {
            assert_eq!(w[1].0, (w[0].0 + 1) % 3, "{p:?}: white -> yellow -> red -> white: {runs:?}");
        }
        assert!(runs[1..runs.len() - 1].iter().all(|r| (3..=5).contains(&r.1)), "{p:?}: 3-5 frames per colour at 8 Hz: {runs:?}");
        // and it reads on the strip: red has no green, yellow has plenty
        let g = |c: [f32; 3]| strip_duty(0.9 * c[1]);
        assert!(g(FLICKER_COLOURS[2]) == 0 && g(FLICKER_COLOURS[1]) >= 10 && g(FLICKER_COLOURS[0]) >= 20);
        // drained below the stretch: solid again
        let f = tank_frame(&mut sc, 0.8, 1);
        let lit = lit_count(&f);
        assert!(f[..lit - 1].iter().all(|q| *q == f[0]) && hue_deg(f[0]) != hue_deg(FLICKER_COLOURS[2]));
    }
}

/// A full bar: the whole strip white at once, a fade to the full tank over `blast_sec`; FIGHT (which starts on that frame)
/// draws the same blast over its first frames and keeps the beat layer off it.
#[test]
fn a_full_bar_blasts_the_whole_strip_white_then_fades() {
    let mut sc = scene(Mode::Shout, Some(PresetId::Storm));
    tank_frame(&mut sc, 0.95, 1);
    let f = tank_frame(&mut sc, 1.0, 1);
    assert!(f.iter().all(|p| *p == [1.0; 3]), "full bar: every LED white");
    let mut whites = Vec::new();
    for k in 0..50 {
        let f = tank_frame(&mut sc, 1.0, k);
        whites.push(f.iter().map(|p| p[0].min(p[1]).min(p[2])).sum::<f32>() / N as f32);
    }
    // under the blast the full tank cycles white / yellow / red: on its yellow and red frames the least channel is the blast
    let tinted: Vec<f32> = whites.iter().copied().filter(|&w| w < 0.89).collect(); // (its white frames are 0.9 and more)
    assert!(whites[..6].iter().all(|&w| w > 0.999), "held white first: {:?}", &whites[..8]);
    assert!(tinted.windows(2).all(|w| w[1] <= w[0] + 1e-6), "the white only fades: {tinted:?}");
    assert!(tinted.last().is_some_and(|&w| w < 0.01), "gone after 1.2 s: {whites:?}");

    // FIGHT entered on the full bar
    let l = layout();
    let mut plain = scene(Mode::Fight, Some(PresetId::Inferno));
    let mut blasted = scene(Mode::Fight, Some(PresetId::Inferno));
    blasted.blast();
    let first = frame(&mut blasted, &l, |_| {});
    frame(&mut plain, &l, |_| {});
    assert!(first.iter().all(|p| *p == [1.0; 3]) && blasted.flash_active(0, 0), "FIGHT opens on the white blast");
    let mut prev = 1.0f32;
    for k in 1..40 {
        let (a, b) = (frame(&mut blasted, &l, |_| {}), frame(&mut plain, &l, |_| {}));
        let m = mean(&a);
        assert!(m <= prev + 1e-6, "frame {k}: the blast only fades");
        prev = m;
        if k >= 37 {
            assert!(!blasted.flash_active(0, 0));
            assert_eq!(a, b, "frame {k}: after the blast FIGHT is exactly as without it");
        }
    }
}
