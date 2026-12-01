use std::collections::HashSet;

use super::*;
use crate::layer::{Inputs, Punch};
use crate::presets::{PresetId, PresetLayer};
use crate::scenes::{FightScene, FightStyle};
use crate::{preview, ColumnLayout};

const DT: f32 = 1.0 / 30.0;

/// (frame, power) of the punches in `testdata/signatures.json`, and its frame count.
fn script_punches() -> (Vec<(usize, f32)>, usize) {
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("testdata/signatures.json");
    let s: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
    let p = s["events"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|e| Some((e["f"].as_u64()? as usize, e.get("punch")?.as_f64()? as f32)))
        .collect();
    (p, s["frames"].as_u64().unwrap() as usize)
}

fn punch_inputs(punches: &[(usize, f32)], f: usize) -> Inputs {
    let mut inp = Inputs::default();
    for (k, &(pf, power)) in punches.iter().enumerate() {
        if pf == f {
            inp.punches.push(Punch { power, id: k as u64 + 1 });
        }
    }
    inp
}

fn sig_fx(r: &Rig, kind: usize, esc: f32, x0: f32) -> Fx {
    let _ = r;
    Fx { tier: Tier::Heavy, kind, hue: safe_hue(KINDS[kind].hue), x0, seed: 123.4, col: 0, dir: 1.0, k: 0.9, t0: 0.0, dur: KINDS[kind].dur * (1.0 + 0.3 * esc), esc, sig: true }
}

/// Frame of one column (buf * dim + add) for signature `kind` at age `a`, over a flat grey ambient.
fn column_frame(col: usize, cols: usize, kind: usize, esc: f32, a: f32) -> Vec<Rgb> {
    let lay = ColumnLayout::new(col, cols, 180, false);
    let mut r = Rig::new(180, col, cols, lay.bag_distance);
    r.fill(|_, _| [0.2; 3]);
    r.clear_fx();
    let f = sig_fx(&r, kind, esc, 0.45);
    draw(&mut r, &f, a);
    let mut out = vec![[0.0; 3]; 180];
    r.compose(&mut out, true);
    out
}

fn mean(f: &[Rgb]) -> f32 {
    f.iter().map(|p| p[0] + p[1] + p[2]).sum::<f32>() / (3.0 * f.len() as f32)
}

#[test]
fn table_is_the_sims_six_heavies_and_stays_out_of_the_shout_band() {
    let names: Vec<_> = KINDS.iter().map(|k| k.name).collect();
    assert_eq!(names, ["THUNDER", "GOLD RUSH", "SHATTER", "STROBE", "SPLIT", "SUPERNOVA"]);
    let big: Vec<_> = KINDS.iter().map(|k| k.big).collect();
    assert_eq!(big, [true, false, true, false, false, true]);
    for k in &KINDS {
        assert!(!(150.0..=200.0).contains(&safe_hue(k.hue)), "{}", k.name);
    }
}

#[test]
fn every_signature_draws_finite_light_on_every_column_and_ends() {
    for cols in [4, 5] {
        for kind in 0..KINDS.len() {
            for esc in [0.0, 1.0] {
                let mut lit_any = false;
                for col in 0..cols {
                    for step in 0..=40 {
                        let a = KINDS[kind].dur * (1.0 + 0.3 * esc) * step as f32 / 40.0;
                        let f = column_frame(col, cols, kind, esc, a);
                        assert!(f.iter().flatten().all(|v| v.is_finite() && *v >= 0.0), "{kind} {col} {a}");
                        lit_any |= f.iter().any(|p| p.iter().any(|&v| v > 0.5));
                    }
                }
                assert!(lit_any, "{} lights something ({cols} columns, esc {esc})", KINDS[kind].name);
            }
        }
    }
}

#[test]
fn signature_moments_match_the_sim() {
    // SUPERNOVA: blackout beat, the ambient goes dark and only the middle column holds an ember
    let side = column_frame(0, 5, 5, 0.0, 0.1);
    let mid = column_frame(2, 5, 5, 0.0, 0.1);
    assert!(mean(&side) < 0.001, "blackout {}", mean(&side));
    assert!(mid.iter().any(|p| p[0] > 0.05) && mean(&mid) < 0.02);
    // ...then the explosion, brighter than the ambient everywhere it has reached
    assert!(mean(&column_frame(0, 5, 5, 0.0, 0.25)) > 0.4);
    // SHATTER opens with a crimson flash over the whole column
    let flash = column_frame(1, 4, 2, 0.0, 0.03);
    assert!(flash[5..175].iter().all(|p| p[0] > 0.7 && p[0] > 4.0 * p[2]), "{:?}", flash[90]);
    // STROBE: the first pop lights the inner columns, the outer ones stay dark; the second swaps
    let (inner, outer) = (column_frame(1, 4, 3, 0.0, 0.03), column_frame(0, 4, 3, 0.0, 0.03));
    assert!(mean(&inner) > 0.4 && mean(&outer) < 0.05);
    let (inner, outer) = (column_frame(1, 4, 3, 0.0, 0.16), column_frame(0, 4, 3, 0.0, 0.16));
    assert!(mean(&outer) > 0.4 && mean(&inner) < 0.05);
    // SPLIT: the outer columns start 0.1 s after the inner ones
    let lit = |f: &[Rgb]| f.iter().filter(|p| p[1] > 0.6).count();
    assert!(lit(&column_frame(1, 4, 4, 0.0, 0.05)) > 0 && lit(&column_frame(0, 4, 4, 0.0, 0.05)) == 0);
    // escalation hangs the signature colour on the column tops (crown)
    let top = |f: &[Rgb]| f[175];
    let (calm, deep) = (top(&column_frame(2, 5, 1, 0.0, 0.5)), top(&column_frame(2, 5, 1, 1.0, 0.5)));
    assert!(deep[0] > calm[0] + 0.1, "{calm:?} {deep:?}");
}

#[test]
fn thunder_strikes_a_middle_column_first_then_several_columns() {
    for cols in [4, 5] {
        let lay = ColumnLayout::new(0, cols, 180, false);
        let r = Rig::new(180, 0, cols, lay.bag_distance);
        for seed in 0..50 {
            let mut f = sig_fx(&r, 0, 0.0, 0.45);
            f.seed = seed as f32 * 17.3;
            let (st, k) = strikes(&f, cols);
            assert_eq!(k, 3);
            let (lo, hi) = centre(cols);
            assert!(st[0].0 == lo || st[0].0 == hi);
            assert!(st[..k].windows(2).all(|w| w[0].0 != w[1].0), "{st:?}");
        }
        let mut f = sig_fx(&r, 0, 1.0, 0.45);
        f.esc = 1.0;
        assert_eq!(strikes(&f, cols).1, 5, "deep in a combo: five strikes");
    }
}

/// Kinds picked over the signature script, in order, on every strip of 5 x 180.
fn kinds_over_script(preset: Option<PresetId>) -> Vec<Vec<usize>> {
    let (punches, frames) = script_punches();
    (0..5)
        .map(|c| {
            let lay = ColumnLayout::new(c, 5, 180, false);
            let mut seen = Vec::new();
            let mut last: Option<(f32, usize)> = None;
            let mut note = |kinds: &mut dyn Iterator<Item = (f32, usize)>| {
                for (t0, k) in kinds {
                    if last.is_none_or(|(lt, _)| t0 > lt) {
                        seen.push(k);
                        last = Some((t0, k));
                    }
                }
            };
            match preset {
                Some(p) => {
                    let mut l = PresetLayer::new(p, crate::presets::Mode::Fight, 180, c, 5, lay.bag_distance).with_signatures(true);
                    let mut out = vec![Px::CLEAR; 180];
                    for f in 0..frames {
                        let inp = punch_inputs(&punches, f);
                        l.render(&Ctx { dt: DT, inputs: &inp }, &mut out);
                        note(&mut l.fx().iter().filter(|f| f.sig).map(|f| (f.t0, f.kind)));
                    }
                }
                None => {
                    let mut l = SignatureLayer::new(180, c, 5, lay.bag_distance, 75.0);
                    let mut out = vec![Px::CLEAR; 180];
                    for f in 0..frames {
                        let inp = punch_inputs(&punches, f);
                        l.render(&Ctx { dt: DT, inputs: &inp }, &mut out);
                        let t0s: Vec<(f32, usize)> = l.rig.fx.iter().map(|f| (f.t0, f.kind)).collect();
                        note(&mut t0s.into_iter());
                    }
                }
            }
            seen
        })
        .collect()
}

#[test]
fn the_script_reaches_all_six_in_every_look_and_all_strips_agree() {
    let (punches, _) = script_punches();
    let heavies = punches.iter().filter(|p| p.1 >= 75.0).count();
    for preset in std::iter::once(None).chain(PresetId::ALL.into_iter().map(Some)) {
        let per_strip = kinds_over_script(preset);
        assert!(per_strip.iter().all(|s| *s == per_strip[0]), "{preset:?}: strips disagree {per_strip:?}");
        let kinds = &per_strip[0];
        assert_eq!(kinds.len(), heavies, "{preset:?}: one signature per heavy");
        assert!(kinds.windows(2).all(|w| w[0] != w[1]), "{preset:?}: never twice in a row {kinds:?}");
        assert_eq!(kinds.iter().collect::<HashSet<_>>().len(), 6, "{preset:?}: all six reached {kinds:?}");
    }
}

#[test]
fn flag_on_replaces_the_heavy_pulse_but_keeps_jabs_and_hooks() {
    let style = |signatures| FightStyle { signatures, ..FightStyle::default() };
    let render = |signatures: bool, power: f32| {
        let mut sc = FightScene::new(ColumnLayout::new(2, 5, 180, false), style(signatures));
        let mut frames = Vec::new();
        for k in 0..30 {
            let inp = if k == 0 { Inputs { punches: vec![Punch { power, id: 1 }], ..Default::default() } } else { Inputs::default() };
            frames.push(sc.render(DT, &inp).to_vec());
        }
        frames
    };
    assert_eq!(render(true, 40.0), render(false, 40.0), "a jab looks the same");
    assert_eq!(render(true, 60.0), render(false, 60.0), "a hook looks the same");
    assert_ne!(render(true, 90.0), render(false, 90.0), "a heavy is a signature");
}

#[test]
fn signature_layer_reuses_its_buffers() {
    let mut l = SignatureLayer::new(180, 1, 5, 0.5, 75.0);
    let mut out = vec![Px::CLEAR; 180];
    let caps = (l.rig.fx.capacity(), l.rig.buf.capacity());
    for f in 0..3000u64 {
        let inp = Inputs { punches: if f % 7 == 0 { vec![Punch { power: 90.0, id: f + 1 }] } else { vec![] }, ..Default::default() };
        l.render(&Ctx { dt: DT, inputs: &inp }, &mut out);
        assert!(out.iter().all(|p| p.r.is_finite() && (0.0..=1.0).contains(&p.a)));
    }
    assert_eq!((l.rig.fx.capacity(), l.rig.buf.capacity()), caps);
    assert!(l.kinds_live().count() <= MAX_SIGS);
}

/// `LED_PREVIEW_OUT=<dir> cargo test -p shadow-warrior-led signatures::tests::render_signature_strips -- --ignored`:
/// one filmstrip per signature (`sig_<kind>.ppm`: time down, 5 columns of 180 side by side, 30 fps)
/// over the classic fight, at escalation 0 and (right half) 1.
#[test]
#[ignore]
fn render_signature_strips() {
    let dir = std::env::var("LED_PREVIEW_OUT").expect("set LED_PREVIEW_OUT to an output directory");
    for (kind, k) in KINDS.iter().enumerate() {
        let mut rows = Vec::new();
        for step in 0..48 {
            let mut row = Vec::new();
            for esc in [0.0, 1.0] {
                for c in 0..5 {
                    let a = step as f32 * DT;
                    let lay = ColumnLayout::new(c, 5, 180, false);
                    let mut r = Rig::new(180, c, 5, lay.bag_distance);
                    r.fill(|x, _| [0.12 * (1.0 - x), 0.03 * (1.0 - x), 0.0]);
                    r.clear_fx();
                    let mut f = sig_fx(&r, kind, esc, 0.45);
                    f.seed = 321.0;
                    if a <= f.dur {
                        draw(&mut r, &f, a);
                    }
                    let mut out = vec![[0.0; 3]; 180];
                    r.compose(&mut out, true);
                    row.extend(out.iter().flat_map(|p| p.map(|v| (v.clamp(0.0, 1.0) * 255.0).round() as u8)));
                    row.extend_from_slice(&[40, 40, 40]);
                }
                row.extend_from_slice(&[90; 9]);
            }
            rows.push(row);
        }
        let name = k.name.to_ascii_lowercase().replace(' ', "_");
        preview::write_ppm(&std::path::Path::new(&dir).join(format!("sig_{name}.ppm")), &rows, 1, 4).unwrap();
    }
}
