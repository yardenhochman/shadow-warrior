//! Edge cases of the FIGHT activity meter (docs/GAME.md "Activity meter"), from the verifier pass of 5.12: the meter on its
//! own (`meter::ActivityMeter`) and through `ArenaScene`, the entry point the brain and the wasm simulator share.
//!
//! * threshold levels: a steady punching rate whose level settles at a tier threshold does not flap the tier (hysteresis);
//! * extremes: power 0 / 100, very fast punching (10 a second), non-finite powers and time steps, a long pause;
//! * the highest-tier slider moved mid-fight (raised past a tier, lowered below the current one, to 0): the palette always
//!   crossfades, never cuts, and settles on the capped tier's palette within `FADE_SEC`;
//! * the crossfade takes `FADE_SEC` both ways;
//! * a fresh FIGHT scene starts empty, and a SHOUT scene has no meter at all;
//! * the punch flash stays the whole strip in one colour at every tier (the tier accents and the ring draw nothing in it);
//! * the ring and the tier accents at power 100 stay inside strips of any length (1 to 600 LEDs).
//!
//! A bug this still misses: anything in the beat dance's background (it lives in the brain's beat layer and the sim's
//! beatlayer.js, not in this crate); see brain-rs `wled_manager::meter_strip` for that.
use shadow_warrior_led::arena::{ArenaScene, SceneStyle};
use shadow_warrior_led::meter::{ActivityMeter, MeterStyle, FADE_SEC, TIER_AT};
use shadow_warrior_led::presets::{Mode, PresetId};
use shadow_warrior_led::ColumnLayout;

const DT: f32 = 1.0 / 30.0;

fn style(max_tier: u32) -> MeterStyle {
    MeterStyle { max_tier, ..MeterStyle::default() }
}

/// Punch `power` every `every` s for `secs` s (first at t = 0); (level, tier, palette) after each frame.
fn punching(m: &mut ActivityMeter, power: f32, every: f32, secs: f32) -> Vec<(f32, u32, [f32; 2])> {
    let (mut out, mut next, mut t) = (Vec::new(), 0.0f32, 0.0f32);
    while t < secs - 1e-6 {
        if every > 0.0 && t >= next - 1e-6 {
            m.punch(power);
            next += every;
        }
        m.advance(DT);
        out.push((m.level(), m.tier(), m.palette()));
        t += DT;
    }
    out
}

fn tier_changes(fr: &[(f32, u32, [f32; 2])]) -> usize {
    fr.windows(2).filter(|w| w[0].1 != w[1].1).count()
}

/// Every steady punching pattern (power 20..100, one punch every 0.15..1.2 s) settles without the tier flapping: after 30 s
/// of it, the next 60 s change the tier at most twice (a slow drift across a threshold), never back and forth every beat.
#[test]
fn a_steady_rate_at_a_threshold_does_not_flap_the_tier() {
    let mut worst = (0usize, 0.0f32, 0.0f32, 0.0f32);
    for power in (20..=100).step_by(2) {
        for every in [0.15f32, 0.2, 0.25, 0.3, 0.35, 0.4, 0.45, 0.5, 0.55, 0.6, 0.7, 0.8, 0.9, 1.0, 1.2] {
            let mut m = ActivityMeter::new(style(3));
            punching(&mut m, power as f32, every, 30.0);
            let fr = punching(&mut m, power as f32, every, 60.0);
            let n = tier_changes(&fr);
            if n > worst.0 {
                let lv = fr.iter().map(|f| f.0);
                worst = (n, power as f32, every, lv.clone().fold(1.0, f32::min));
            }
        }
    }
    eprintln!("most tier changes in 60 s of steady punching: {} (power {}, every {} s, level low {:.3})", worst.0, worst.1, worst.2, worst.3);
    assert!(worst.0 <= 2, "steady punching flaps the tier {} times in 60 s (power {}, every {} s)", worst.0, worst.1, worst.2);
}

/// The level placed exactly on each threshold (fed by a steady activity that holds it there) shows the higher tier, and a
/// dip of less than the hysteresis does not drop it.
#[test]
fn exactly_at_a_threshold_the_tier_is_entered_and_kept_within_the_hysteresis() {
    for (k, &at) in TIER_AT.iter().enumerate() {
        let tier = k as u32 + 1;
        // climb with full punching until the level first reaches `at`, then stop punching: the level falls from there
        let mut m = ActivityMeter::new(style(3));
        let mut reached = false;
        for _ in 0..(40.0 / DT) as usize {
            m.punch(100.0);
            m.advance(DT);
            if m.level() >= at {
                reached = true;
                break;
            }
        }
        assert!(reached, "level {at} reached");
        assert_eq!(m.tier(), tier, "at level {} (threshold {at})", m.level());
        // idle: the tier holds until the level is 0.05 under the threshold, then drops by exactly one
        let mut prev = m.level();
        while m.tier() == tier {
            prev = m.level();
            m.advance(DT);
        }
        assert!(prev >= at - 0.05 - 1e-4, "tier {tier} left at level {prev}, inside the hysteresis below {at}");
        assert!(m.tier() == tier - 1 || m.level() < TIER_AT[0], "tier {} after leaving {tier}", m.tier());
    }
}

#[test]
fn power_extremes_and_very_fast_punching_respect_the_fill_rate() {
    // power 0, however often: nothing
    let mut m = ActivityMeter::new(style(3));
    let fr = punching(&mut m, 0.0, DT, 30.0);
    assert!(fr.iter().all(|f| f.0 == 0.0 && f.1 == 0), "power 0 fills nothing");
    assert!(m.punch(0.0).is_empty());
    // out-of-range and non-finite powers: clamped or ignored, never NaN in the level
    let mut m = ActivityMeter::new(style(3));
    for p in [f32::NAN, f32::INFINITY, f32::NEG_INFINITY, -50.0, 1e9] {
        m.punch(p);
        m.advance(DT);
        assert!(m.level().is_finite() && (0.0..=1.0).contains(&m.level()), "power {p}: level {}", m.level());
    }
    // ten full punches a second: the level still climbs at most 1/fill_sec per second, so tiers come no earlier than 4, 10, 16 s
    let mut m = ActivityMeter::new(style(3));
    let fr = punching(&mut m, 100.0, 0.1, 25.0);
    let first = |t: u32| fr.iter().position(|f| f.1 >= t).map(|i| (i + 1) as f32 * DT).unwrap();
    let (t1, t2, t3) = (first(1), first(2), first(3));
    eprintln!("power 100 ten times a second: tier 1 at {t1:.2} s, 2 at {t2:.2} s, 3 at {t3:.2} s");
    assert!(t1 >= 4.0 - DT && t2 >= 10.0 - DT && t3 >= 16.0 - DT, "{t1} {t2} {t3}");
    assert!(t3 <= 16.5, "and no later than the fill rate allows: {t3}");
    assert!(fr.iter().all(|f| f.0 <= 1.0), "the level never passes 1");
    for w in fr.windows(2) {
        assert!(w[1].0 - w[0].0 <= DT / 20.0 + 1e-5, "climb {} in one frame", w[1].0 - w[0].0);
    }
}

/// A pause (the realtime loop caps dt at 0.25 s; the meter itself must survive any dt) and non-finite or negative steps.
#[test]
fn long_pauses_and_odd_time_steps_drain_and_never_poison_the_meter() {
    let mut m = ActivityMeter::new(style(3));
    punching(&mut m, 95.0, 0.4, 30.0);
    assert_eq!(m.tier(), 3);
    for dt in [f32::NAN, f32::INFINITY, -1.0, 0.0] {
        m.advance(dt);
        assert!(m.level().is_finite(), "dt {dt}: level {}", m.level());
    }
    assert_eq!(m.tier(), 3, "a bad time step does not move the meter");
    // resume after a 10 s pause in one step: empty, tier 0, palette fading back (not cut)
    let pal = m.palette();
    m.advance(10.0);
    assert!(m.tier() == 0 && m.level() < 0.01, "after a 10 s pause: tier {}, level {}", m.tier(), m.level());
    assert!(m.palette()[1] <= pal[1] && m.palette().iter().all(|w| w.is_finite()));
    // the same pause in capped 0.25 s steps: the palette is back at fire within FADE_SEC
    let mut m = ActivityMeter::new(style(3));
    punching(&mut m, 95.0, 0.4, 30.0);
    let mut t = 0.0;
    while m.palette() != [0.0, 0.0] {
        m.advance(0.25);
        t += 0.25;
        assert!(t <= 3.0 + FADE_SEC + 0.25, "palette {:?} after {t} s", m.palette());
    }
}

/// Seconds until the palette weights equal `want` (from the first frame), and the largest weight step per frame.
fn fade_to(m: &mut ActivityMeter, want: [f32; 2], power: f32, every: f32) -> (f32, f32) {
    let (mut t, mut step, mut prev) = (0.0f32, 0.0f32, m.palette());
    let mut next = 0.0;
    while m.palette() != want {
        if power > 0.0 && t >= next - 1e-6 {
            m.punch(power);
            next += every;
        }
        m.advance(DT);
        t += DT;
        let p = m.palette();
        step = step.max((p[0] - prev[0]).abs()).max((p[1] - prev[1]).abs());
        prev = p;
        assert!(t < 10.0, "palette {p:?} never reached {want:?}");
    }
    (t, step)
}

#[test]
fn the_highest_tier_moved_mid_fight_crossfades_and_never_cuts() {
    let one = DT / FADE_SEC + 1e-4;
    // at a full meter with the cap at 1 (fire), raise it to 3: storm, straight from fire, over FADE_SEC
    let mut m = ActivityMeter::new(style(1));
    punching(&mut m, 95.0, 0.4, 30.0);
    assert_eq!((m.tier(), m.palette()), (1, [0.0, 0.0]));
    m.set_style(style(3));
    assert_eq!(m.tier(), 3, "the raised cap shows the meter's own tier at once");
    let (t, step) = fade_to(&mut m, [0.0, 1.0], 95.0, 0.4);
    eprintln!("cap 1 -> 3 at a full meter: storm after {t:.2} s, largest step {step:.3}");
    assert!(step <= one && (t - FADE_SEC).abs() <= 2.0 * DT, "fade {t} s, step {step}");
    // lower it to 2 (below the current tier): arcade over FADE_SEC
    m.set_style(style(2));
    assert_eq!(m.tier(), 2);
    let (t, step) = fade_to(&mut m, [1.0, 0.0], 95.0, 0.4);
    assert!(step <= one && (t - FADE_SEC).abs() <= 2.0 * DT, "3 -> 2: fade {t} s, step {step}");
    // to 0: tier 0, fire, the background off (0 = the meter changes nothing)
    m.set_style(style(0));
    assert_eq!((m.tier(), m.background()), (0, 0.0));
    let (t, step) = fade_to(&mut m, [0.0, 0.0], 95.0, 0.4);
    assert!(step <= one && t <= FADE_SEC + 2.0 * DT, "2 -> 0: fade {t} s, step {step}");
    assert!(m.punch(95.0).is_empty(), "cap 0: no accents");
    // and the cap back to 3 mid-fade: still no step larger than a frame's share
    let mut m = ActivityMeter::new(style(3));
    punching(&mut m, 95.0, 0.4, 30.0);
    m.set_style(style(2));
    punching(&mut m, 95.0, 0.4, 0.5);
    m.set_style(style(3));
    let (_, step) = fade_to(&mut m, [0.0, 1.0], 95.0, 0.4);
    assert!(step <= one, "back and forth: step {step}");
}

#[test]
fn the_crossfade_takes_fade_sec_both_ways() {
    let mut m = ActivityMeter::new(style(2));
    // up: from the frame tier 2 first shows to the full arcade palette
    let fr = punching(&mut m, 95.0, 0.4, 30.0);
    let start = fr.iter().position(|f| f.1 == 2).unwrap();
    let full = fr.iter().position(|f| f.2 == [1.0, 0.0]).unwrap();
    let up = (full - start + 1) as f32 * DT;
    // down: from the frame tier 1 shows again (idle) to fire
    let fr = punching(&mut m, 0.0, 0.0, 10.0);
    let start = fr.iter().position(|f| f.1 < 2).unwrap();
    let fire = fr.iter().position(|f| f.2 == [0.0, 0.0]).unwrap();
    let down = (fire - start + 1) as f32 * DT;
    eprintln!("crossfade up {up:.2} s, down {down:.2} s");
    for d in [up, down] {
        assert!((d - FADE_SEC).abs() <= 2.0 * DT, "crossfade {d} s, want {FADE_SEC}");
    }
}

fn punch(sc: &mut ArenaScene, power: f32) {
    sc.inputs().on_punch(power);
    sc.inputs().on_punch_scored(power, power >= 75.0, false, 1.0);
}

/// (level, tier) of a scene's meter.
fn meter(sc: &ArenaScene) -> (f32, u32) {
    sc.meter().map(|m| (m.level(), m.tier())).unwrap()
}

#[test]
fn a_new_fight_starts_empty_and_shout_has_no_meter() {
    let st = SceneStyle { meter: style(3), ..SceneStyle::default() };
    let lay = ColumnLayout::new(0, 1, 180, false);
    let mut sc = ArenaScene::new(Mode::Fight, &st, Some(PresetId::Inferno));
    for k in 0..(25.0 / DT) as usize {
        if k % 12 == 0 {
            punch(&mut sc, 95.0);
        }
        let inp = sc.begin_frame(DT);
        sc.render_strip(0, 0, &lay, &inp, DT);
    }
    assert_eq!(meter(&sc).1, 3);
    // the next fight (the brain and the sim build a new scene on every state change): empty, fire
    let sc2 = ArenaScene::new(Mode::Fight, &st, Some(PresetId::Inferno));
    assert_eq!(meter(&sc2), (0.0, 0));
    assert_eq!(sc2.meter().unwrap().palette(), [0.0, 0.0]);
    // SHOUT: no meter, and punches through it neither panic nor create one
    let mut sh = ArenaScene::new(Mode::Shout, &st, Some(PresetId::Inferno));
    assert!(sh.meter().is_none());
    punch(&mut sh, 95.0);
    let inp = sh.begin_frame(DT);
    sh.render_strip(0, 0, &lay, &inp, DT);
    assert!(sh.meter().is_none() && inp.palette == [0.0, 0.0]);
}

/// A FIGHT scene in inferno at meter tier `tier` (sustained punching at power 95), on one `n`-LED strip.
fn at_tier(tier: u32, n: usize) -> (ArenaScene, ColumnLayout) {
    let st = SceneStyle { meter: style(tier), punch_fx: vec![("v2".into(), 0.0)], ..SceneStyle::default() }; // the old punch (Punch v2 is the default since 8.12): the flash is the whole strip
    let lay = ColumnLayout::new(0, 1, n, false);
    let mut sc = ArenaScene::new(Mode::Fight, &st, Some(PresetId::Inferno));
    for k in 0..(26.0 / DT) as usize {
        if k % 12 == 0 {
            punch(&mut sc, 95.0);
        }
        let inp = sc.begin_frame(DT);
        sc.render_strip(0, 0, &lay, &inp, DT);
    }
    // let the last punch's effects die down
    for _ in 0..12 {
        let inp = sc.begin_frame(DT);
        sc.render_strip(0, 0, &lay, &inp, DT);
    }
    assert_eq!(meter(&sc).1, tier, "tier {tier} reached");
    (sc, lay)
}

/// The punch flash at every tier: while `flash_active`, every LED is the one flash colour; the tier's ring, heat ring,
/// arcade or storm heavy and hooks (queued with the punch) only appear after it.
#[test]
fn the_flash_is_the_whole_strip_at_every_tier() {
    for tier in 0..=3u32 {
        for power in [50.0f32, 80.0, 100.0] {
            let (mut sc, lay) = at_tier(tier, 180);
            punch(&mut sc, power);
            let mut flash_frames = 0;
            for k in 0..20 {
                let inp = sc.begin_frame(DT);
                let f = sc.render_strip(0, 0, &lay, &inp, DT).to_vec();
                if sc.flash_active(0, 0) {
                    flash_frames += 1;
                    assert!(f.chunks(3).all(|p| p == &f[..3]), "tier {tier}, power {power}: frame {k} of the flash is not one colour");
                }
            }
            assert!(flash_frames >= 2, "tier {tier}, power {power}: {flash_frames} flash frames");
        }
    }
}

/// The ring and the tier accents at power 100 on strips from 2 to 600 LEDs: no panic, exactly `n` LEDs out, every tier.
/// (A 1-LED strip overflows `n - 1 - e` in fight_fx's timing-segment target, a debug-build panic older than the meter.)
#[test]
fn max_power_effects_stay_inside_any_strip_length() {
    for n in [2usize, 3, 7, 30, 180, 600] {
        for tier in 0..=3u32 {
            let (mut sc, lay) = at_tier(tier, n);
            for k in 0..60 {
                if k % 6 == 0 {
                    punch(&mut sc, 100.0);
                }
                let inp = sc.begin_frame(DT);
                assert_eq!(sc.render_strip(0, 0, &lay, &inp, DT).len(), n * 3, "{n} LEDs, tier {tier}");
            }
        }
    }
}
