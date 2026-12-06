use super::*;

const DT: f32 = 1.0 / 30.0;

fn run(fx: &mut ShoutFx, shared: &mut ShoutShared, p: &ShoutFxParams, energy: f32, secs: f32) -> Vec<Vec<u8>> {
    let mut frames = Vec::new();
    let steps = (secs / DT).round() as usize;
    for _ in 0..steps {
        shared.advance(p, energy, fx.len(), DT);
        frames.push(fx.render(p, None, energy, DT, shared).to_vec());
    }
    frames
}

#[test]
fn defaults_are_yardens_tuned_values() {
    let p = ShoutFxParams::default();
    assert_eq!(ShoutFxParams::KEYS.len(), 83);
    assert_eq!((p.bolt_sync, p.spark_sync, p.cyc_mode, p.flick_style, p.blink_n), (0.0, 0.0, 1.0, 0.0, 2.0));
    assert_eq!(p.cyc_c3, hex_rgb("#40ff14").unwrap());
    // blinks 2 / 2.7 Hz + fireball + mushroom + fireworks
    assert!((p.end_sec() - (2.0 / 2.7 + 0.45 + 1.0 + 2.5)).abs() < 1e-5, "{}", p.end_sec());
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
    assert_eq!(&f[0..3], &[255, 213, 0], "fill colour #ffd500 at lo = hi = 1, no whitening");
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
        let frames: Vec<Vec<u8>> = cols.iter_mut().map(|fx| fx.render(&p, None, 0.9, DT, &sh).to_vec()).collect();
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
        let frames: Vec<Vec<u8>> = cols.iter_mut().map(|fx| fx.render(&p, None, 0.5, DT, &sh).to_vec()).collect();
        differ += frames[1..].iter().filter(|f| **f != frames[0]).count();
    }
    assert!(differ > 100, "per-column sparks differ: {differ} of 240");
    // boltSync 0 (Yarden's): per-column bolts differ too
    let p = ShoutFxParams { spark_on: 0.0, cyc_mode: 0.0, ..ShoutFxParams::default() }.clamped();
    let mut cols: Vec<ShoutFx> = (0..2).map(|c| ShoutFx::new(180, 100 + c)).collect();
    let mut differ = 0;
    for _ in 0..90 {
        sh.advance(&p, 0.85, 180, DT);
        let a = cols[0].render(&p, None, 0.85, DT, &sh).to_vec();
        differ += (a != cols[1].render(&p, None, 0.85, DT, &sh)) as u32;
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
            let f = fx.render(&pc, None, 1.0, DT, &sh).to_vec();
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
        assert!((end - (3.0 / blink_hz.min(3.0) + 0.45 + 1.0 + 2.5)).abs() < 1e-4);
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
            let f = fx.render_f32(&pc, None, e, DT, &sh);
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
