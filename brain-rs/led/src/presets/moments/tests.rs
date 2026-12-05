use super::*;
use crate::ColumnLayout;

const DT: f32 = 1.0 / 30.0;
const COLS: usize = 5;
const LEN: usize = 180;

fn layouts() -> Vec<ColumnLayout> {
    (0..COLS).map(|c| ColumnLayout::new(c, COLS, LEN, false)).collect()
}

/// Frames of `moment` at the given ages (seconds), rendered at 30 fps from the start.
fn frames_at(id: PresetId, moment: Moment, ages: &[f32]) -> Vec<Vec<u8>> {
    let mut a = MomentArena::new(id, moment, &layouts());
    let mut out = Vec::new();
    let mut t = 0.0;
    for &age in ages {
        let mut f = a.render(0.0);
        while t + DT / 2.0 < age {
            f = a.render(DT);
            t += DT;
        }
        out.push(f);
    }
    out
}

fn lit_cols(f: &[u8]) -> usize {
    f.chunks(LEN * 3).filter(|col| col.chunks(3).any(|p| p.iter().any(|&v| v > 8))).count()
}

fn sum(f: &[u8]) -> [u64; 3] {
    let mut s = [0u64; 3];
    for p in f.chunks(3) {
        for k in 0..3 {
            s[k] += u64::from(p[k]);
        }
    }
    s
}

#[test]
fn every_preset_draws_every_moment_on_every_column() {
    // idle at a few times, open before and after its hit, victory in each phase
    let ages = [
        (Moment::Idle, vec![0.5, 3.0, 11.0]),
        (Moment::Open, vec![0.1, 0.5, 1.0, 1.5]),
        (Moment::Victory, vec![0.1, 0.5, 1.5, 2.6, 4.0, 6.0]),
    ];
    for id in PresetId::ALL {
        for (m, at) in &ages {
            for (f, a) in frames_at(id, *m, at).iter().zip(at) {
                assert_eq!(f.len(), COLS * LEN * 3);
                // storm's open is black for its first 0.35 s on purpose (the breath before the strike; no rain there since 5.12)
                let want = if *m == Moment::Open && *a < 0.35 && id == PresetId::Storm { 0 } else { COLS };
                assert!(lit_cols(f) >= want, "{} {} at {a} s: {} of {want} columns lit", id.name(), m.as_str(), lit_cols(f));
            }
        }
    }
}

#[test]
fn moments_stay_under_the_frame_cap() {
    for id in PresetId::ALL {
        for m in Moment::ALL {
            for f in frames_at(id, m, &[0.05, 0.3, 0.6, 1.0, 2.5, 3.0]) {
                for col in f.chunks(LEN * 3) {
                    let mean = col.iter().map(|&v| f32::from(v)).sum::<f32>() / (LEN * 3) as f32 / 255.0;
                    assert!(mean <= FRAME_CAP + 0.01, "{} {}: mean {mean}", id.name(), m.as_str());
                }
            }
        }
    }
}

#[test]
fn one_shots_end_and_idle_runs_on() {
    for id in PresetId::ALL {
        assert_eq!(duration(id, Moment::Idle), None);
        let open = duration(id, Moment::Open).unwrap();
        assert!((1.5..=1.9).contains(&open), "{} open {open}", id.name());
        assert_eq!(duration(id, Moment::Victory), Some(VICTORY_DUR));
        for m in Moment::ALL {
            let mut a = MomentArena::new(id, m, &layouts());
            for _ in 0..(8.0 / DT) as usize {
                a.render(DT);
            }
            assert_eq!(a.done(), m != Moment::Idle, "{} {}", id.name(), m.as_str());
            assert!(!name(id, m).is_empty());
        }
    }
}

#[test]
fn same_inputs_same_bytes() {
    for id in PresetId::ALL {
        for m in Moment::ALL {
            assert_eq!(frames_at(id, m, &[0.4, 2.7]), frames_at(id, m, &[0.4, 2.7]), "{} {}", id.name(), m.as_str());
        }
    }
}

#[test]
fn victory_opens_in_the_shadows_crimson_then_turns_gold() {
    for id in PresetId::ALL {
        let f = frames_at(id, Moment::Victory, &[0.15, 5.0]);
        let [r, g, b] = sum(&f[0]);
        assert!(r > 3 * g && r > 3 * b, "{} freeze is crimson: {r} {g} {b}", id.name());
        let [r, g, b] = sum(&f[1]);
        assert!(r > b && g > b, "{} afterglow is golden: {r} {g} {b}", id.name());
    }
}

#[test]
fn open_starts_dark_and_the_fight_comes_back() {
    for id in PresetId::ALL {
        let d = duration(id, Moment::Open).unwrap();
        let f = frames_at(id, Moment::Open, &[0.05, d + 0.5]);
        // the end is the preset's fight ambient with the open's rage kick: lit, not the dim start
        let (s0, s1) = (sum(&f[0]).iter().sum::<u64>(), sum(&f[1]).iter().sum::<u64>());
        assert!(s1 > 0, "{} fight ambient after the open", id.name());
        if id != PresetId::RetroArcade && id != PresetId::IceGhost && id != PresetId::Inferno {
            assert!(s0 < s1, "{} open starts darker than the fight it opens: {s0} vs {s1}", id.name());
        }
    }
}

#[test]
fn neon_idle_chaser_walks_across_the_columns() {
    // fract(t * 0.18) * 5 columns: the chaser is on column 0 at t = 0.5 s and on column 3 at t = 3.6 s
    let f = frames_at(PresetId::NeonDojo, Moment::Idle, &[0.5, 3.6]);
    let col_sum = |f: &[u8], c: usize| f[c * LEN * 3..(c + 1) * LEN * 3].iter().map(|&v| u64::from(v)).sum::<u64>();
    assert!(col_sum(&f[0], 0) > 2 * col_sum(&f[0], 3));
    assert!(col_sum(&f[1], 3) > 2 * col_sum(&f[1], 0));
}

#[test]
fn reversed_strip_is_flipped() {
    let fwd = ColumnLayout::new(0, 1, LEN, false);
    let rev = ColumnLayout::new(0, 1, LEN, true);
    let mut a = MomentArena::new(PresetId::Inferno, Moment::Idle, &[fwd]);
    let mut b = MomentArena::new(PresetId::Inferno, Moment::Idle, &[rev]);
    let (fa, fb) = (a.render(1.0), b.render(1.0));
    let flipped: Vec<u8> = fa.chunks(3).rev().flatten().copied().collect();
    assert_eq!(fb, flipped);
}

#[test]
fn moment_names_parse() {
    for m in Moment::ALL {
        assert_eq!(Moment::parse(m.as_str()), Some(m));
    }
    assert_eq!(Moment::parse("nope"), None);
}
