use super::*;

const DT: f32 = 1.0 / 30.0;

fn run(fx: &mut ShoutFx, shared: &mut ShoutShared, p: &ShoutFxParams, energy: f32, secs: f32) -> Vec<Vec<u8>> {
    let mut frames = Vec::new();
    let steps = (secs / DT).round() as usize;
    for _ in 0..steps {
        shared.advance(p, energy, fx.len(), DT);
        frames.push(fx.render(p, None, energy, DT, shared, ShoutDrive::default()).to_vec());
    }
    frames
}

#[test]
fn defaults_are_yardens_tuned_values() {
    let p = ShoutFxParams::default();
    assert_eq!(ShoutFxParams::KEYS.len(), 96, "every lab key, the flying white head's too");
    assert_eq!((p.bolt_sync, p.spark_sync, p.cyc_mode, p.flick_style, p.blink_n), (0.0, 0.0, 1.0, 2.0, 2.0));
    // his saved values (6.12): whitening 42 %, flicker only the head and accelerating from 85 %, the white head flies up to 10 %
    assert_eq!((p.whiten, p.ramp_at, p.hz_mid, p.head_white), (0.42, 0.85, 8.0, 1.0));
    assert_eq!((p.cap_on, p.cap_max_lift, p.cap_base_lift, p.cap_rise_ms, p.cap_fall_ms), (1.0, 0.1, 0.35, 80.0, 350.0));
    assert_eq!(p.cyc_c3, hex_rgb("#40ff14").unwrap());
    // blinks 2 / 2.7 Hz + fireball + mushroom + fireworks
    assert!((p.end_sec() - (2.0 / 2.7 + 0.37 + 0.5 + 1.25)).abs() < 1e-5, "{}", p.end_sec());
}

#[test]
fn set_takes_lab_keys_and_refuses_the_rest() {
    let mut p = ShoutFxParams::default();
    assert!(p.set("boltSync", ParamValue::Num(1.0)));
    assert!(p.set("fireC1", ParamValue::Colour("#00ff00")));
    assert!(!p.set("fireC1", ParamValue::Num(1.0)));
    assert!(!p.set("nope", ParamValue::Num(1.0)));
    assert!(!p.set("blinkN", ParamValue::Num(f32::NAN)));
    assert_eq!((p.bolt_sync, p.fire_c1), (1.0, [0.0, 1.0, 0.0]));
    // every key round-trips through entries()
    let mut q = ShoutFxParams { lo: 0.3, ..ShoutFxParams::default() };
    for (k, v) in p.entries() {
        let ok = match v.strip_prefix('#') {
            Some(_) => q.set(k, ParamValue::Colour(&v)),
            None => q.set(k, ParamValue::Num(v.parse().unwrap())),
        };
        assert!(ok, "{k}");
    }
    assert_eq!(p, q);
}

#[test]
fn the_fill_is_solid_up_to_the_bar_with_a_head() {
    let p = ShoutFxParams { spark_on: 0.0, bolt_on: 0.0, cyc_mode: 0.0, ..ShoutFxParams::default() }.clamped();
    let mut fx = ShoutFx::new(180, 1);
    let mut sh = ShoutShared::new(9);
    let f = run(&mut fx, &mut sh, &p, 0.5, 0.2).pop().unwrap();
    let lit = (0..180).filter(|i| f[i * 3..i * 3 + 3] != [0, 0, 0]).count();
    assert_eq!(lit, 90);
    assert_eq!(&f[0..3], &[255, 219, 38], "fill colour #ffd500 whitened 42 % * 0.5^1.5 at half the bar");
    assert_eq!(&f[89 * 3..90 * 3], &[255, 255, 255], "headWhite 1: white head");
}

#[test]
fn bolt_sync_columns_identical_spark_sync_0_columns_differ() {
    // bolts only, synced: five columns, different seeds, same bytes
    let p = ShoutFxParams { bolt_sync: 1.0, spark_on: 0.0, cyc_mode: 0.0, ..ShoutFxParams::default() }.clamped();
    let mut sh = ShoutShared::new(3);
    let mut cols: Vec<ShoutFx> = (0..5).map(|c| ShoutFx::new(180, 100 + c)).collect();
    let mut any_bolt = false;
    for _ in 0..90 {
        sh.advance(&p, 0.9, 180, DT);
        let frames: Vec<Vec<u8>> = cols.iter_mut().map(|fx| fx.render(&p, None, 0.9, DT, &sh, ShoutDrive::default()).to_vec()).collect();
        any_bolt |= !sh.bolts.is_empty();
        for f in &frames[1..] {
            assert_eq!(f, &frames[0]);
        }
    }
    assert!(any_bolt, "bolts fired at 0.9");
    // sparks per column (sparkSync 0, Yarden's default): the columns differ
    let p = ShoutFxParams { bolt_on: 0.0, cyc_mode: 0.0, ..ShoutFxParams::default() }.clamped();
    let mut cols: Vec<ShoutFx> = (0..5).map(|c| ShoutFx::new(180, 100 + c)).collect();
    let mut differ = 0;
    for _ in 0..60 {
        sh.advance(&p, 0.5, 180, DT);
        let frames: Vec<Vec<u8>> = cols.iter_mut().map(|fx| fx.render(&p, None, 0.5, DT, &sh, ShoutDrive::default()).to_vec()).collect();
        differ += frames[1..].iter().filter(|f| **f != frames[0]).count();
    }
    assert!(differ > 100, "per-column sparks differ: {differ} of 240");
    // boltSync 0 (Yarden's): per-column bolts differ too
    let p = ShoutFxParams { spark_on: 0.0, cyc_mode: 0.0, ..ShoutFxParams::default() }.clamped();
    let mut cols: Vec<ShoutFx> = (0..2).map(|c| ShoutFx::new(180, 100 + c)).collect();
    let mut differ = 0;
    for _ in 0..90 {
        sh.advance(&p, 0.85, 180, DT);
        let a = cols[0].render(&p, None, 0.85, DT, &sh, ShoutDrive::default()).to_vec();
        differ += (a != cols[1].render(&p, None, 0.85, DT, &sh, ShoutDrive::default())) as u32;
    }
    assert!(differ > 30, "unsynced bolts differ: {differ}");
}

/// The end sequence's phases come in order with the lab's timings, and the blackouts are whole-strip and at most 3/s.
#[test]
fn end_sequence_phases_timings_and_blackout_rate() {
    for blink_hz in [2.7f32, 3.0, 10.0] {
        let p = ShoutFxParams { blink_hz, blink_n: 3.0, ..ShoutFxParams::default() };
        let pc = p.clamped();
        let mut fx = ShoutFx::new(180, 5);
        let mut sh = ShoutShared::new(5);
        run(&mut fx, &mut sh, &pc, 0.95, 1.0);
        let mut t = 0.0f32;
        let mut phases: Vec<EndPhase> = Vec::new();
        let (mut blackouts, mut was_dark, mut last_black) = (0, false, None::<f32>);
        let end = pc.end_sec();
        while t < end + 0.3 {
            let f = fx.render(&pc, None, 1.0, DT, &sh, ShoutDrive::default()).to_vec();
            sh.advance(&pc, 1.0, 180, DT);
            t += DT;
            let age = fx.blast_age();
            if let Some(ph) = age.and_then(|a| end_phase(&pc, a)) {
                if phases.last() != Some(&ph) {
                    phases.push(ph);
                }
                let dark = f.iter().all(|b| *b == 0);
                if ph == EndPhase::Blink && dark && !was_dark {
                    blackouts += 1;
                    if let Some(l) = last_black {
                        assert!(t - l >= 1.0 / 3.0 - DT - 1e-4, "blackouts {} s apart at {blink_hz} Hz", t - l);
                    }
                    last_black = Some(t);
                }
                was_dark = dark;
            }
        }
        assert_eq!(phases, [EndPhase::Blink, EndPhase::Fireball, EndPhase::Mushroom, EndPhase::Fireworks], "{blink_hz}");
        assert_eq!(blackouts, 3, "{blink_hz} Hz");
        assert!(fx.blast_age().is_none(), "the sequence ends after end_sec");
        assert!((end - (3.0 / blink_hz.min(3.0) + 0.37 + 0.5 + 1.25)).abs() < 1e-4);
    }
}

#[test]
fn phase_boundaries() {
    let p = ShoutFxParams::default();
    let b = 2.0 / 2.7;
    assert_eq!(end_phase(&p, 0.0), Some(EndPhase::Blink));
    assert_eq!(end_phase(&p, b + 0.01), Some(EndPhase::Fireball));
    assert_eq!(end_phase(&p, b + 0.46), Some(EndPhase::Mushroom));
    assert_eq!(end_phase(&p, b + 1.46), Some(EndPhase::Fireworks));
    assert_eq!(end_phase(&p, p.end_sec() + 0.01), None);
    assert_eq!(end_phase(&ShoutFxParams { blast: 0.0, ..p.clone() }, 0.1), None);
    assert_eq!(ShoutFxParams { blast: 0.0, ..p.clone() }.end_sec(), 0.5);
    // the fight-start sound's hit lands on the fireball's first frame: right after the blackouts
    let f = p.fire_at().unwrap();
    assert!((f - b).abs() < 1e-6, "{f}");
    assert_eq!(end_phase(&p, f - 0.001), Some(EndPhase::Blink));
    assert_eq!(end_phase(&p, f), Some(EndPhase::Fireball));
    assert_eq!(ShoutFxParams { blink_n: 0.0, ..p.clone() }.fire_at(), Some(0.0));
    assert_eq!(ShoutFxParams { blast: 0.0, ..p }.fire_at(), None);
}

/// Any slider combination, extremes included, gives bytes from a finite colour (no NaN through `as u8`) and never panics.
#[test]
fn extreme_params_stay_in_range() {
    let mut rng = Rng::new(77);
    for case in 0..60 {
        let mut p = ShoutFxParams::default();
        for k in ShoutFxParams::KEYS {
            let v = match rng.next() {
                r if r < 0.3 => -5.0,
                r if r < 0.6 => 1e6,
                r => r * 3.0,
            };
            p.set(k, ParamValue::Num(v));
        }
        let pc = p.clamped();
        let mut fx = ShoutFx::new(60 + case, case as u64);
        let mut sh = ShoutShared::new(case as u64);
        for i in 0..200 {
            let e = (i as f32 / 120.0).min(1.0);
            sh.advance(&pc, e, fx.len(), DT);
            let f = fx.render_f32(&pc, None, e, DT, &sh, ShoutDrive::default());
            assert!(f.iter().all(|v| v.is_finite() && *v >= 0.0 && *v <= 1.0 + 1e-5), "case {case} frame {i}");
        }
    }
}

#[test]
fn head_flicker_and_strip_flicker_are_capped() {
    for (style, cap) in [(1.0, MAX_STRIP_FLASH_HZ), (2.0, MAX_HEAD_FLICK_HZ)] {
        let p = ShoutFxParams { flick_style: style, flicker_at: 0.0, hz_slow: 25.0, hz_mid: 25.0, hz_fast: 25.0, depth_slow: 1.0, depth_fast: 1.0,
            spark_on: 0.0, bolt_on: 0.0, cyc_mode: 0.0, ..ShoutFxParams::default() }.clamped();
        let mut fx = ShoutFx::new(180, 1);
        let mut sh = ShoutShared::new(1);
        let frames = run(&mut fx, &mut sh, &p, 0.5, 10.0);
        let head = |f: &Vec<u8>| f[89 * 3] < 128;
        let dips = frames.windows(2).filter(|w| head(&w[1]) && !head(&w[0])).count();
        assert!(dips as f32 <= cap * 10.0 + 1.0, "style {style}: {dips} dips in 10 s");
        assert!(dips > 0);
    }
}

/// A parked bar with every random or time-varying layer off, so frames are deterministic.
fn quiet() -> ShoutFxParams {
    ShoutFxParams { spark_on: 0.0, bolt_on: 0.0, cyc_mode: 0.0, flick_style: 0.0, ..ShoutFxParams::default() }.clamped()
}

fn drive(level: f32, mult: f32) -> ShoutDrive {
    ShoutDrive { level, mult, max_mult: 2.0 }
}

/// The index of the white head (the last lit, or the lifted one): the only pure white LED below the strip end.
fn head_at(f: &[u8]) -> Option<usize> {
    (0..f.len() / 3).rev().find(|i| f[i * 3..i * 3 + 3] == [255, 255, 255])
}

fn settle(fx: &mut ShoutFx, sh: &ShoutShared, p: &ShoutFxParams, x: f32, d: ShoutDrive, secs: f32) -> Vec<u8> {
    let mut last = Vec::new();
    for _ in 0..(secs / DT) as usize {
        last = fx.render(p, None, x, DT, sh, d).to_vec();
    }
    last
}

#[test]
fn the_white_head_lifts_by_loudness_table() {
    let p = quiet();
    let sh = ShoutShared::new(1);
    for (name, d, lift) in [
        ("silence", drive(0.0, 1.0), 0usize),
        ("a voice level alone is a normal shout", drive(0.8, 1.0), 6),   // round(0.1 * 180 * 0.35)
        ("loudest", drive(0.9, 2.0), 18),
        ("louder than the max clamps", drive(0.9, 5.0), 18),
        ("infinity clamps", drive(0.9, f32::INFINITY), 18),
        ("NaN multiplier counts as 1", drive(0.0, f32::NAN), 0),
        ("NaN multiplier with a voice", drive(0.8, f32::NAN), 6),
    ] {
        let mut fx = ShoutFx::new(180, 1);
        let f = settle(&mut fx, &sh, &p, 0.5, d, 2.0);
        assert_eq!(head_at(&f), Some(89 + lift), "{name}");
        if lift > 0 {
            assert_eq!(&f[89 * 3..90 * 3], &f[88 * 3..89 * 3], "{name}: the resting LED is plain fill");
            assert!((90..89 + lift).all(|i| f[i * 3..i * 3 + 3] == [0, 0, 0]), "{name}: the gap is dark");
        }
    }
}

#[test]
fn silence_is_identical_to_cap_off_and_cap_off_to_the_old_renderer() {
    let on = quiet();
    let off = ShoutFxParams { cap_on: 0.0, ..on.clone() }.clamped();
    let sh = ShoutShared::new(1);
    let (mut a, mut b) = (ShoutFx::new(180, 1), ShoutFx::new(180, 1));
    for x in [0.2, 0.5, 0.8, 0.95] {
        let fa = settle(&mut a, &sh, &on, x, drive(0.0, 1.0), 0.5);
        let fb = settle(&mut b, &sh, &off, x, drive(0.9, 2.0), 0.5);
        assert_eq!(fa, fb, "x {x}");
    }
    assert_eq!(b.cap_loudness(), 0.0, "capOn 0 keeps no loudness");
}

#[test]
fn the_lift_is_clamped_at_the_strip_end_and_hidden_in_the_end_sequence() {
    let p = quiet();
    let sh = ShoutShared::new(1);
    let mut fx = ShoutFx::new(180, 1);
    let f = settle(&mut fx, &sh, &p, 0.97, drive(0.9, 2.0), 2.0); // lit 175: 5 LEDs of room
    assert_eq!(head_at(&f), Some(179));
    // a full bar fires the end sequence: no lift, the blast frames are not the filled bar
    let mut fx = ShoutFx::new(180, 1);
    let f = fx.render(&p, None, 1.0, DT, &sh, drive(0.9, 2.0)).to_vec();
    assert!(fx.blast_age().is_some());
    let mut plain = ShoutFx::new(180, 1);
    let g = plain.render(&p, None, 1.0, DT, &sh, drive(0.0, 1.0)).to_vec();
    assert_eq!(f, g, "the end sequence ignores the shout");
}

#[test]
fn smoothing_takes_the_rise_and_fall_times_to_cover_90_percent() {
    let p = quiet();
    let sh = ShoutShared::new(1);
    let mut fx = ShoutFx::new(180, 1);
    let mut t = 0.0f32;
    while fx.cap_loudness() < 0.9 && t < 2.0 {
        fx.render(&p, None, 0.5, 0.001, &sh, drive(0.9, 2.0));
        t += 0.001;
    }
    assert!((t - 0.080).abs() < 0.004, "rise to 90 % took {t} s");
    let mut t = 0.0f32;
    while fx.cap_loudness() > 0.1 && t < 3.0 {
        fx.render(&p, None, 0.5, 0.001, &sh, drive(0.0, 1.0));
        t += 0.001;
    }
    // from 0.9 down to 0.1 is a ratio of 9, not 10: 350 ms * ln 9 / ln 10
    assert!((t - 0.350 * 9f32.ln() / 10f32.ln()).abs() < 0.005, "fall to 10 % took {t} s");
}

#[test]
fn the_dip_follows_the_lifted_head() {
    let p = ShoutFxParams { flick_style: 2.0, flicker_at: 0.0, hz_slow: 8.0, hz_mid: 8.0, hz_fast: 8.0, depth_slow: 1.0, depth_fast: 1.0, ..quiet() }.clamped();
    let sh = ShoutShared::new(1);
    let mut fx = ShoutFx::new(180, 1);
    let (mut dark, mut white) = (0, 0);
    for _ in 0..120 {
        let f = fx.render(&p, None, 0.5, DT, &sh, drive(0.9, 2.0)).to_vec();
        if f[107 * 3..108 * 3] == [0, 0, 0] { dark += 1 } else if f[107 * 3..108 * 3] == [255, 255, 255] { white += 1 }
        assert!(f[89 * 3..90 * 3] != [255, 255, 255] && f[89 * 3..90 * 3] != [0, 0, 0], "the resting LED is fill, never the head or a dip");
    }
    assert!(dark > 10 && white > 10, "the lifted LED dips: {dark} dark, {white} white");
}

#[test]
fn cap_keys_are_clamped_and_listed() {
    for k in ["capOn", "capMaxLift", "capBaseLift", "capRiseMs", "capFallMs", "capCurve", "capGap", "capTrailBri", "capSnap", "capAt", "capEnd"] {
        assert!(ShoutFxParams::KEYS.contains(&k), "{k}");
        assert!(ShoutFxParams::default().entries().iter().any(|(e, _)| *e == k), "{k}");
    }
    let mut p = ShoutFxParams::default();
    for (k, v) in [("capMaxLift", 9.0), ("capRiseMs", -5.0), ("capFallMs", 99999.0), ("capCurve", 0.0), ("capOn", 0.4), ("capGap", 0.6)] {
        assert!(p.set(k, ParamValue::Num(v)));
    }
    let c = p.clamped();
    assert_eq!((c.cap_max_lift, c.cap_rise_ms, c.cap_fall_ms, c.cap_curve, c.cap_on, c.cap_gap), (0.5, 0.0, 2000.0, 0.3, 0.0, 1.0));
    assert!(!p.set("capOn", ParamValue::Colour("#ffffff")));
}

#[test]
fn the_trail_fills_the_gap_dimly_when_asked() {
    let p = ShoutFxParams { cap_gap: 1.0, cap_trail_bri: 0.5, ..quiet() }.clamped();
    let sh = ShoutShared::new(1);
    let mut fx = ShoutFx::new(180, 1);
    let f = settle(&mut fx, &sh, &p, 0.5, drive(0.9, 2.0), 2.0);
    let (fill, trail) = (&f[0..3], &f[100 * 3..101 * 3]);
    for j in 0..3 {
        assert!((trail[j] as f32 - fill[j] as f32 * 0.5).abs() <= 1.0, "channel {j}: {trail:?} vs {fill:?}");
    }
}

/// Yarden 8.12: the fireworks play 1.25 s (were 2.5 s), the same fireworks twice as fast, and fade out at the end: the
/// sequence's last frame is not a cut-off and no dark gap is left before FIGHT.
#[test]
fn fireworks_last_half_their_old_length_and_end_faded() {
    let pc = ShoutFxParams::default().clamped();
    assert!((pc.fw_sec - 1.25).abs() < 1e-6, "fireworks {} s, not the new 1.25 s", pc.fw_sec);
    let mut fx = ShoutFx::new(180, 5);
    let mut sh = ShoutShared::new(5);
    run(&mut fx, &mut sh, &pc, 0.95, 1.0);
    let end = pc.end_sec();
    let mut fw: Vec<(f32, u8)> = Vec::new(); // (age, brightest byte) of every fireworks frame
    let mut t = 0.0f32;
    while t < end + 0.3 {
        let f = fx.render(&pc, None, 1.0, DT, &sh, ShoutDrive::default()).to_vec();
        sh.advance(&pc, 1.0, 180, DT);
        t += DT;
        if let Some(a) = fx.blast_age() {
            if end_phase(&pc, a) == Some(EndPhase::Fireworks) {
                fw.push((a, f.iter().copied().max().unwrap()));
            }
        }
    }
    let span = fw.last().unwrap().0 - fw[0].0;
    assert!((span - 1.25).abs() <= 2.0 * DT, "fireworks span {span} s, not about 1.25 s");
    // no dark gap: the fireworks are lit throughout except the last two frames (the fade's tail)
    let dark: Vec<f32> = fw[..fw.len() - 2].iter().filter(|(_, m)| *m == 0).map(|(a, _)| *a).collect();
    assert!(dark.is_empty(), "all-black fireworks frames before the end: {dark:?}");
    // clean end: the last frame is dim next to the first 60 % of the phase
    let early = fw.iter().filter(|(a, _)| *a < fw[0].0 + 0.75).map(|(_, m)| *m).max().unwrap();
    let last = fw.last().unwrap().1;
    assert!(early > 100 && last < early / 4, "fireworks end at {last} after a peak of {early}: cut off, not faded");
    assert!(fx.blast_age().is_none(), "the sequence is over after end_sec");
}

/// The same fireworks, played faster: a particle flies as far in a 1.25 s phase as in the old 2.5 s one (same physics,
/// time compressed), so the shorter phase is not a truncated one.
#[test]
fn shorter_fireworks_reach_as_far_as_the_old_length() {
    let reach = |fw_sec: f32| {
        let pc = ShoutFxParams { fw_sec, blink_n: 0.0, fire_sec: 0.0, mush_sec: 0.0, fw_bursts: 1.0, fw_parts: 30.0, ..ShoutFxParams::default() }.clamped();
        let mut fx = ShoutFx::new(180, 1);
        let mut sh = ShoutShared::new(1);
        run(&mut fx, &mut sh, &pc, 0.95, 0.5);
        let mut lit_at_half = 0usize;
        let mut t = 0.0f32;
        while t < fw_sec * 0.5 {
            let f = fx.render(&pc, None, 1.0, 1.0 / 120.0, &sh, ShoutDrive::default()).to_vec();
            t += 1.0 / 120.0;
            lit_at_half = f.chunks(3).filter(|p| p.iter().any(|b| *b > 0)).count();
        }
        lit_at_half
    };
    let (old, new) = (reach(2.5) as f32, reach(1.25) as f32);
    assert!(old > 3.0 && (new - old).abs() <= 0.5 * old, "lit LEDs halfway through: old length {old}, new length {new}");
}

// ---- the colour cycle slows down near a full bar (Yarden 9.12: "toward the end slower, at least half a second per colour")

#[test]
fn cyc_slow_keys_default_to_0_9_and_half_a_second_and_are_clamped() {
    let p = ShoutFxParams::default();
    assert_eq!((p.cyc_slow_at, p.cyc_slow_sec), (0.9, 0.5));
    assert!(ShoutFxParams::KEYS.contains(&"cycSlowAt") && ShoutFxParams::KEYS.contains(&"cycSlowSec"));
    let c = |at: f32, sec: f32| ShoutFxParams { cyc_slow_at: at, cyc_slow_sec: sec, ..ShoutFxParams::default() }.clamped();
    assert_eq!((c(5.0, 9.0).cyc_slow_at, c(5.0, 9.0).cyc_slow_sec), (1.0, 3.0));
    assert_eq!((c(-1.0, 0.0).cyc_slow_at, c(-1.0, 0.0).cyc_slow_sec), (0.0, 0.1));
    assert_eq!((c(f32::NAN, f32::NAN).cyc_slow_at, c(f32::NAN, f32::NAN).cyc_slow_sec), (0.9, 0.5), "non-finite: the defaults");
    let mut q = ShoutFxParams::default();
    assert!(q.set("cycSlowAt", ParamValue::Num(1.0)) && q.set("cycSlowSec", ParamValue::Num(0.8)));
    assert_eq!((q.cyc_slow_at, q.cyc_slow_sec), (1.0, 0.8));
}

#[test]
fn the_cycle_rate_eases_to_one_colour_per_slow_sec_and_is_untouched_below_the_band() {
    let p = ShoutFxParams::default().clamped();
    let old = |x: f32| lerp(p.cyc_hz_min, p.cyc_hz, ((x - p.cyc_at) / (p.cyc_end - p.cyc_at)).clamp(0.0, 1.0).powf_d(p.cyc_curve));
    // today's curve accelerates to 1.75 Hz = 0.19 s per colour at the end of the cycle
    assert!(1.0 / (3.0 * old(0.989)) < 0.2);
    // below cycSlowAt - band: bit for bit today's rate
    for i in 0..=850 {
        let x = i as f32 / 1000.0;
        assert_eq!(cyc_rate(&p, x, old(x)).to_bits(), old(x).to_bits(), "x {x}");
    }
    // from cycSlowAt on: one colour per 0.5 s (3 colours -> 1 / 1.5 Hz), up to cycEnd
    for x in [0.9, 0.93, 0.96, 0.989] {
        let sec = 1.0 / (3.0 * cyc_rate(&p, x, old(x)));
        assert!((sec - 0.5).abs() < 1e-4, "x {x}: {sec} s per colour");
    }
    // in between: never above today's rate, never below the slow one, and falling once the ease is under way (the curve itself still rises a little at the band's start)
    let slow = 1.0 / 1.5;
    let band: Vec<(f32, f32)> = (850..=900).map(|i| (i as f32 / 1000.0, cyc_rate(&p, i as f32 / 1000.0, old(i as f32 / 1000.0)))).collect();
    assert!(band.iter().all(|&(x, r)| r <= old(x) + 1e-6 && r >= slow - 1e-6), "{band:?}");
    assert!(band.iter().filter(|b| b.0 >= 0.87).collect::<Vec<_>>().windows(2).all(|w| w[1].1 <= w[0].1 + 1e-6), "{band:?}");
    assert!(band.windows(2).all(|w| (w[0].1 - w[1].1).abs() < 0.1), "no step above 0.1 Hz per 0.001 of the bar");
    // two colours: 1 / (2 x 0.5) = 1 Hz; off: untouched all the way
    let two = ShoutFxParams { cyc_count: 2.0, ..ShoutFxParams::default() }.clamped();
    assert!((cyc_rate(&two, 0.95, old(0.95)) - 1.0).abs() < 1e-5);
    let off = ShoutFxParams { cyc_slow_at: 1.0, ..ShoutFxParams::default() }.clamped();
    for i in 0..=1000 {
        let x = i as f32 / 1000.0;
        assert_eq!(cyc_rate(&off, x, old(x)).to_bits(), old(x).to_bits());
    }
}

/// Seconds between the palette's colour boundaries (the phase crossing a multiple of 1/3) while the bar goes from `a` to `b` in `secs`.
fn colour_gaps(p: &ShoutFxParams, a: f32, b: f32, secs: f32) -> Vec<f32> {
    let mut fx = ShoutFx::new(60, 5);
    let sh = ShoutShared::new(5);
    // fill to `a` first (at the same colour-cycle history as a real shout: from 0.5 up), then the measured stretch
    let (pre, steps) = (3.0, (secs / DT).round() as usize);
    for i in 0..(pre / DT) as usize {
        let e = a * (i as f32 * DT / pre);
        fx.render_f32(p, None, e, DT, &sh, ShoutDrive::default());
    }
    let (mut last, mut t, mut out) = (fx.cph * 3.0, 0.0f32, Vec::new());
    let mut since = None::<f32>;
    for i in 0..steps {
        let e = a + (b - a) * (i as f32 / steps as f32);
        fx.render_f32(p, None, e, DT, &sh, ShoutDrive::default());
        t += DT;
        let now = fx.cph * 3.0;
        if now.floor() != last.floor() {
            if let Some(s) = since {
                out.push(t - s);
            }
            since = Some(t);
        }
        last = now;
    }
    out
}

#[test]
fn colour_changes_from_0_9_to_0_99_are_at_least_half_a_second_apart_and_off_means_today() {
    let p = ShoutFxParams::default().clamped();
    let g = colour_gaps(&p, 0.9, 0.99, 3.0);
    assert!(g.len() >= 4, "{g:?}");
    assert!(g.iter().all(|x| (x - 0.5).abs() < 2.0 * DT), "0.5 s per colour: {g:?}");
    let off = ShoutFxParams { cyc_slow_at: 1.0, ..ShoutFxParams::default() }.clamped();
    let g = colour_gaps(&off, 0.9, 0.99, 3.0);
    assert!(g.iter().all(|x| *x < 0.3), "off: today's fast cycle {g:?}");
    // the phase never jumps: per frame it moves by at most today's per-frame step
    let (mut a, mut b) = (ShoutFx::new(60, 5), ShoutFx::new(60, 5));
    let sh = ShoutShared::new(5);
    for i in 0..(6.0 / DT) as usize {
        let e = 0.5 + 0.49 * (i as f32 * DT / 6.0);
        let (pa, pb) = (a.cph, b.cph);
        a.render_f32(&p, None, e, DT, &sh, ShoutDrive::default());
        b.render_f32(&off, None, e, DT, &sh, ShoutDrive::default());
        let step = |x: f32, y: f32| (x - y).rem_euclid(1.0);
        assert!(step(a.cph, pa) <= step(b.cph, pb) + 1e-6, "frame {i}: the slow run's phase step must not exceed the old one");
    }
}
