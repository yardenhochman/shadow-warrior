use super::*;
use serde_json::Value;
use std::collections::HashMap;

/// `base()` of testdata/beat_golden.mjs: the FIGHT frame both sides start from.
fn base(f: usize, c: usize, i: usize, n: usize) -> [u8; 3] {
    let y = i as f64 / n as f64;
    let w = (1.0 - y / 0.4).max(0.0);
    let tri = ((f * 3 + c * 37) % 200) as f64;
    let pulse = 0.3 + 0.7 * (tri - 100.0).abs() / 100.0;
    if c == 3 {
        return [0, 0, if f > 200 { (120.0 * w).round() as u8 } else { 0 }];
    }
    let rgb = if c == 1 { [10.0, 140.0, 220.0] } else { [230.0, 70.0 + 20.0 * c as f64, 10.0] };
    rgb.map(|x: f64| (x * w * pulse).round() as u8)
}

fn golden() -> Value {
    serde_json::from_str(include_str!("../../../../led/testdata/beat_golden.json")).unwrap()
}

fn floats(v: &Value) -> Vec<f64> {
    v.as_array().map(|a| a.iter().map(|x| x.as_f64().unwrap()).collect()).unwrap_or_default()
}

fn hits(v: &Value) -> HitList {
    HitList { t: floats(&v["t"]), a: floats(&v["a"]) }
}

/// A grid of the golden JSON (the shared `grid`, or a scenario's own window of a real track).
fn grid_of(v: &Value) -> BeatGrid {
    BeatGrid {
        beats: floats(&v["beats"]),
        accent: floats(&v["accent"]),
        kick: hits(&v["kick"]),
        snare: hits(&v["snare"]),
        hat: hits(&v["hat"]),
        mel: hits(&v["mel"]),
        riff: hits(&v["riff"]),
        gtr: floats(&v["gtr"]),
        lead: v["lead"].as_str().map(str::to_string),
        energy: floats(&v["energy"]),
        bar: v["bar"].as_f64().unwrap_or(0.0),
        sections: floats(&v["sections"]),
    }
}

/// Run the brain's layer over the golden script; returns the max |brain - sim| byte difference
/// and the number of compared frames.
fn run(g: &Value, scenario: &Value) -> (usize, usize) {
    let k = scenario.get("k").unwrap_or(&g["k"]).as_u64().unwrap() as usize;
    let n = g["n"].as_u64().unwrap() as usize;
    let dt = g["dt"].as_f64().unwrap();
    let grid = Arc::new(grid_of(scenario.get("grid").unwrap_or(&g["grid"])));
    let latency = scenario["latency"].as_f64().unwrap();
    let base_style = match scenario["style"].as_str() {
        Some("stronger") => BeatStyle::variant(2).unwrap(),
        _ => BeatStyle::default(),
    };
    let mut layer = BeatLayer::new(BeatStyle { latency, ..base_style });
    assert!(layer.set_drums(scenario["drums"].as_u64().unwrap_or(0) as u8));
    layer.set_track(Some(grid));
    let off = scenario["off"].as_f64().unwrap_or(0.0);
    let gains = scenario.get("gains");
    let want: Vec<(usize, Vec<u8>)> = scenario["frames"]
        .as_array()
        .unwrap()
        .iter()
        .map(|f| {
            let rgb = f["rgb"].as_array().unwrap().iter().map(|x| x.as_u64().unwrap() as u8).collect();
            (f["f"].as_u64().unwrap() as usize, rgb)
        })
        .collect();
    let (mut max_diff, mut compared, mut lit) = (0usize, 0usize, 0usize);
    let mut next = want.iter().peekable();
    for f in 0..g["frames"].as_u64().unwrap() as usize {
        if let Some(p) = g["punches"].get(f.to_string()) {
            layer.punch(p.as_f64().unwrap() as f32);
        }
        layer.set_gain(gains.and_then(|m| m.get(f.to_string())).and_then(Value::as_f64).unwrap_or(1.0));
        layer.begin_frame(g["positions"][f].as_f64().map(|t| t + off), dt, k);
        let mut frame = Vec::with_capacity(k * n * 3);
        for c in 0..k {
            let mut col: Vec<u8> = (0..n).flat_map(|i| base(f, c, i, n)).collect();
            let before = col.clone();
            layer.draw_column_bytes(&mut col, c);
            lit += (col != before) as usize;
            frame.extend(col);
        }
        if next.peek().is_some_and(|(wf, _)| *wf == f) {
            let (_, rgb) = next.next().unwrap();
            assert_eq!(rgb.len(), frame.len());
            for (j, (a, b)) in frame.iter().zip(rgb).enumerate() {
                let d = (*a as i32 - *b as i32).unsigned_abs() as usize;
                assert!(d <= 1, "{} frame {f} byte {j} (column {}, led {}): brain {a} sim {b}", scenario["name"], j / (n * 3), j % (n * 3) / 3);
                max_diff = max_diff.max(d);
            }
            compared += 1;
        }
    }
    assert_eq!(compared, want.len(), "every golden frame compared");
    assert!(lit > 100, "{}: the script must make the layer draw (lit columns {lit})", scenario["name"]);
    (max_diff, compared)
}

/// The brain draws what the sim's BeatLayer.apply() draws, within one byte: BEAT_STYLE and the
/// stronger style, drum hits 0, 1 and 2, real grids (kick, snare, hat, melody), the riff lead on
/// Pantera's "Walk" with its guitar stops, the punch duck, seek, a stretch without music,
/// punches, latency.
#[test]
fn matches_the_sim_golden_frames() {
    let g = golden();
    let names: Vec<&str> = g["scenarios"].as_array().unwrap().iter().map(|sc| sc["name"].as_str().unwrap()).collect();
    for want in ["stronger_drums0", "stronger_drums2_doom", "stronger_drums2_unison", "stronger_drums2_riff_walk", "stronger_drums2_riff_metallica", "default_drums1_doom", "stronger_drums2_gain"] {
        assert!(names.contains(&want), "scenario {want} is in the golden file");
    }
    for sc in g["scenarios"].as_array().unwrap() {
        let (max_diff, compared) = run(&g, sc);
        println!("beat golden {}: {compared} frames, max byte difference {max_diff}", sc["name"]);
    }
}

/// The golden script itself must exercise the layer: frames that differ from the base, frames
/// equal to it (no music), and latency must change the result.
#[test]
fn golden_script_covers_music_silence_and_latency() {
    let g = golden();
    let sc = g["scenarios"].as_array().unwrap();
    let (k, n) = (4, 40);
    let base_of = |f: usize| -> Vec<u8> { (0..k).flat_map(|c| (0..n).flat_map(move |i| base(f, c, i, n))).collect() };
    let frames = sc[0]["frames"].as_array().unwrap();
    let as_bytes = |v: &Value| -> Vec<u8> { v.as_array().unwrap().iter().map(|x| x.as_u64().unwrap() as u8).collect() };
    let silent = frames.iter().filter(|fr| (240..260).contains(&(fr["f"].as_u64().unwrap() as usize))).collect::<Vec<_>>();
    assert!(!silent.is_empty());
    for fr in silent {
        assert_eq!(as_bytes(&fr["rgb"]), base_of(fr["f"].as_u64().unwrap() as usize), "no music = nothing drawn");
    }
    let drawn = frames.iter().filter(|fr| as_bytes(&fr["rgb"]) != base_of(fr["f"].as_u64().unwrap() as usize)).count();
    assert!(drawn > frames.len() / 2);
    assert_ne!(sc[0]["frames"], sc[1]["frames"], "latency shifts the beats");
}

/// A grid with every kind of hit, a riff lead and a guitar that stops.
fn full_grid() -> Arc<BeatGrid> {
    let t = |step: f64, n: usize| (1..=n).map(|i| i as f64 * step).collect::<Vec<f64>>();
    Arc::new(BeatGrid {
        beats: t(0.5, 40),
        accent: vec![1.0; 40],
        kick: HitList { t: t(0.5, 40), a: vec![1.0; 40] },
        snare: HitList { t: t(1.0, 20), a: vec![0.9; 20] },
        hat: HitList { t: t(0.25, 80), a: vec![0.8; 80] },
        mel: HitList { t: t(2.0, 10), a: vec![0.9; 10] },
        riff: HitList { t: t(0.5, 40), a: vec![1.0; 40] },
        gtr: (0..600).map(|i| if (i / 50) % 2 == 0 { 0.8 } else { 0.0 }).collect(),
        lead: Some("riff".into()),
        ..Default::default()
    })
}

fn no_riff(g: &BeatGrid) -> Arc<BeatGrid> {
    Arc::new(BeatGrid { lead: None, ..g.clone() })
}

/// Only adds light: no byte goes below the base frame, in every dance, drum mode, with and without
/// the riff lead and a punch duck.
#[test]
fn never_dims_the_frame() {
    let full = full_grid();
    for dance in 1..=3 {
        for drums in 0..=3 {
            for grid in [full.clone(), no_riff(&full)] {
                let mut layer = BeatLayer::new(BeatStyle::variant(dance).unwrap());
                assert!(layer.set_drums(drums));
                layer.set_track(Some(grid));
                for f in 0..400 {
                    if f % 37 == 0 {
                        layer.punch(100.0);
                    }
                    layer.set_gain(if f % 90 < 20 { 0.1 } else { 1.0 });
                    layer.begin_frame(Some(f as f64 / 40.0), 1.0 / 40.0, 5);
                    for c in 0..5 {
                        let mut col: Vec<u8> = (0..60).flat_map(|i| base(f, c % 4, i, 60)).collect();
                        let before = col.clone();
                        layer.draw_column_bytes(&mut col, c);
                        assert!(col.iter().zip(&before).all(|(a, b)| a >= b), "dance {dance} drums {drums} frame {f} column {c}");
                    }
                }
            }
        }
    }
}

/// No grid, an empty grid or no music position: the frame is left exactly as it was, in every drum mode.
#[test]
fn no_grid_or_no_music_draws_nothing() {
    let col: Vec<u8> = (0..60).flat_map(|i| base(5, 0, i, 60)).collect();
    for drums in 0..=3 {
        for (grid, t) in [
            (None, Some(1.0)),
            (Some(BeatGrid::default()), Some(1.0)),
            (Some(BeatGrid { beats: vec![0.5, 1.0], ..Default::default() }), None),
            (Some((*full_grid()).clone()), None),
        ] {
            let mut layer = BeatLayer::new(BeatStyle::variant(2).unwrap());
            layer.set_drums(drums);
            layer.set_track(grid.map(Arc::new));
            for _ in 0..10 {
                layer.punch(100.0);
                layer.begin_frame(t, 0.025, 4);
                for c in 0..4 {
                    let mut x = col.clone();
                    layer.draw_column_bytes(&mut x, c);
                    assert_eq!(x, col, "drums {drums}");
                }
            }
        }
    }
}

/// Dark column, beats far apart so the layer rests between them: (lit LEDs, total light).
fn rest_look(style: BeatStyle) -> (usize, u32) {
    let mut layer = BeatLayer::new(style);
    layer.set_track(Some(Arc::new(BeatGrid { beats: vec![100.0], accent: vec![1.0], ..Default::default() })));
    let mut col = vec![0u8; 120];
    for f in 0..20 {
        layer.begin_frame(Some(f as f64 * 0.025), 0.025, 4);
        col = vec![0u8; 120];
        layer.draw_column_bytes(&mut col, 0);
    }
    (col.chunks(3).filter(|p| p.iter().any(|&x| x > 0)).count(), col.iter().map(|&x| x as u32).sum())
}

/// The stronger dance (beat_dance 2) is brighter and taller than the default at rest; the subtler is dimmer.
#[test]
fn stronger_is_taller_and_brighter_than_default_at_rest() {
    let (h1, l1) = rest_look(BeatStyle::variant(1).unwrap());
    let (h2, l2) = rest_look(BeatStyle::variant(2).unwrap());
    let (h3, l3) = rest_look(BeatStyle::variant(3).unwrap());
    assert!(h2 > h1 && l2 > l1, "stronger {h2} LEDs / {l2} vs default {h1} / {l1}");
    assert!(h3 < h1 && l3 < l1, "subtler {h3} LEDs / {l3} vs default {h1} / {l1}");
}

#[test]
fn variants_are_1_to_3_only() {
    assert_eq!(BeatStyle::variant(1), Some(BeatStyle::default()));
    assert_eq!(BeatStyle::variant(2).unwrap().pump, 0.85);
    assert_eq!(BeatStyle::variant(3).unwrap().pump, 0.32);
    for d in [0, 4, 5, 6, 7, 255] {
        assert_eq!(BeatStyle::variant(d), None);
    }
}

/// Drum hits beyond 3 are not drawn: set_drums says so and the layer then draws as drums 0; 3 (dance) is its own look.
#[test]
fn drums_above_3_are_unsupported_and_act_as_off() {
    let draw = |drums: u8| {
        let mut layer = BeatLayer::new(BeatStyle::variant(2).unwrap());
        let ok = layer.set_drums(drums);
        layer.set_track(Some(full_grid()));
        let mut out = Vec::new();
        for f in 0..120 {
            layer.begin_frame(Some(0.2 + f as f64 * 0.025), 0.025, 4);
            let mut col = vec![0u8; 120];
            layer.draw_column_bytes(&mut col, 1);
            out.push(col);
        }
        (ok, out)
    };
    let (ok4, d4) = draw(4);
    let (ok0, d0) = draw(0);
    let (ok2, d2) = draw(2);
    let (ok3, d3) = draw(3);
    assert!(!ok4 && ok0 && ok2 && ok3);
    assert_eq!(d4, d0);
    assert_ne!(d2, d0, "instruments mode draws something else");
    assert_ne!(d3, d0, "dance mode draws");
    assert_ne!(d3, d2, "dance mode is not instruments mode");
}

/// Dark column through a layer with drums 2 and the full grid; `gain` = set_gain, `None` = never called.
fn gain_run(gain: Option<f64>) -> Vec<Vec<u8>> {
    let mut layer = BeatLayer::new(BeatStyle::variant(2).unwrap());
    layer.set_drums(2);
    layer.set_track(Some(no_riff(&full_grid())));
    let mut out = Vec::new();
    for f in 0..160 {
        if f % 30 == 0 {
            layer.punch(80.0);
        }
        if let Some(g) = gain {
            layer.set_gain(g);
        }
        layer.begin_frame(Some(0.2 + f as f64 * 0.025), 0.025, 4);
        for c in 0..4 {
            let mut col = vec![0u8; 120];
            layer.draw_column_bytes(&mut col, c);
            out.push(col);
        }
    }
    out
}

/// Gain 1 is exactly no gain; gain 0.1 adds a tenth of the light (bytes round, so about).
#[test]
fn gain_scales_the_added_light() {
    let plain = gain_run(None);
    assert_eq!(gain_run(Some(1.0)), plain, "gain 1 == no gain");
    let total = |v: &[Vec<u8>]| v.iter().flatten().map(|&x| x as f64).sum::<f64>();
    let (full, tenth) = (total(&plain), total(&gain_run(Some(0.1))));
    assert!(full > 5000.0, "the layer must add light ({full})");
    assert!((tenth / full - 0.1).abs() < 0.01, "gain 0.1 adds {:.3} of the light", tenth / full);
    assert_eq!(total(&gain_run(Some(0.0))), 0.0, "gain 0 adds nothing");
}

/// The riff gate dims the layer while the guitar is silent and opens again when it plays.
#[test]
fn riff_gate_dims_while_the_guitar_is_silent() {
    let g = Arc::new(BeatGrid {
        beats: vec![1.0],
        accent: vec![1.0],
        riff: HitList { t: (1..60).map(|i| i as f64 * 0.1).collect(), a: vec![0.8; 59] },
        gtr: (0..200).map(|i| if i < 100 { 0.8 } else { 0.0 }).collect(), // plays 0..4 s, then silent
        lead: Some("riff".into()),
        ..Default::default()
    });
    let light = |lead: Option<&str>, from: f64| {
        let mut layer = BeatLayer::new(BeatStyle::variant(2).unwrap());
        layer.set_track(Some(Arc::new(BeatGrid { lead: lead.map(str::to_string), ..(*g).clone() })));
        let mut sum = 0u32;
        for f in 0..40 {
            layer.begin_frame(Some(from + f as f64 * 0.025), 0.025, 4);
            let mut col = vec![0u8; 120];
            layer.draw_column_bytes(&mut col, 1);
            sum += col.iter().map(|&x| x as u32).sum::<u32>();
        }
        sum
    };
    let (playing, stopped) = (light(Some("riff"), 2.0), light(Some("riff"), 4.5));
    assert!(playing > 0 && stopped > 0);
    assert!((stopped as f64) < playing as f64 * 0.5, "guitar silent: {stopped} vs playing {playing}");
}

fn dance_golden() -> Value {
    serde_json::from_str(include_str!("../../../../led/testdata/beat_dance_golden.json")).unwrap()
}

/// Run the brain's dance mode over one scenario of beat_dance_golden.json; returns (max byte difference, frames).
fn run_dance(g: &Value, sc: &Value) -> (usize, usize) {
    let (n, dt, k) = (g["n"].as_u64().unwrap() as usize, g["dt"].as_f64().unwrap(), sc["k"].as_u64().unwrap() as usize);
    let style = if sc["style"] == "stronger" { BeatStyle::variant(2).unwrap() } else { BeatStyle::default() };
    let mut layer = BeatLayer::new(BeatStyle { latency: sc["latency"].as_f64().unwrap(), ..style });
    assert!(layer.set_drums(sc.get("drums").and_then(Value::as_u64).unwrap_or(3) as u8));
    layer.set_punch_reach(sc["punch_reach"].as_bool().unwrap());
    layer.set_track(Some(Arc::new(grid_of(&sc["grid"]))));
    // the activity meter's full strip (fight_doom_full_strip, fight_ratm_half_strip): the sim's targets are the led crate's
    let meter = sc.get("level").map(|l| {
        let min_lit = sc["min_lit"].as_f64().unwrap() as f32;
        let targets = shadow_warrior_led::meter::beat_targets(min_lit);
        let sim: Vec<(String, f32)> = sc["targets"].as_array().unwrap().iter().map(|t| (t[0].as_str().unwrap().to_string(), t[1].as_f64().unwrap() as f32)).collect();
        assert_eq!(sim, targets.iter().map(|(k, v)| (k.to_string(), *v)).collect::<Vec<_>>(), "beat_dance_golden.mjs FULL_TARGETS = meter::beat_targets");
        (l.as_f64().unwrap() as f32, targets)
    });
    // Punch v2's dance level (fight_doom_v2_*): the led crate's DanceLevel with the same punches at the same frames, through set_v2_dance
    let v2 = sc.get("v2").and_then(Value::as_bool).unwrap_or(false);
    let v2_look = shadow_warrior_led::punch_v2::PunchV2Look::default();
    let mut v2_dance = shadow_warrior_led::punch_v2::DanceLevel::default();
    let sim_weights: Vec<f64> = sc.get("weights").and_then(Value::as_array).map_or(Vec::new(), |w| w.iter().map(|x| x.as_f64().unwrap()).collect());
    let base_style = layer.s.clone();
    let want: HashMap<usize, Vec<u8>> = sc["frames"]
        .as_array()
        .unwrap()
        .iter()
        .map(|f| (f["f"].as_u64().unwrap() as usize, f["rgb"].as_array().unwrap().iter().map(|x| x.as_u64().unwrap() as u8).collect()))
        .collect();
    let (mut max_diff, mut compared, mut lit) = (0usize, 0usize, 0usize);
    for (f, p) in sc["positions"].as_array().unwrap().iter().enumerate() {
        if let Some(pw) = sc["punches"].get(f.to_string()) {
            layer.punch(pw.as_f64().unwrap() as f32);
        }
        // the beat phase (Punch v2's dance swing) equals the sim's BeatLayer.beatPhase, bit for bit
        let ph = layer.beat_phase(p.as_f64());
        let sim_ph = sc["phases"][f].as_array().map(|a| (a[0].as_f64().unwrap(), a[1].as_f64().unwrap()));
        assert_eq!(ph, sim_ph, "{} frame {f}: beat phase", sc["name"]);
        if let Some((level, targets)) = &meter {
            layer.set_activity(&base_style, targets, *level, None);
        }
        if v2 {
            let pw = sc["punches"].get(f.to_string()).map(|p| shadow_warrior_led::Punch::new(p.as_f64().unwrap() as f32, f as u64 + 1));
            v2_dance.advance(dt as f32, pw.as_slice(), &v2_look);
            let d = v2_dance.now(&v2_look);
            assert_eq!(f64::from(d.weight), sim_weights[f], "{} frame {f}: the dance weight equals the wasm's", sc["name"]);
            // the cut bounces with the beat (9.12 fourth round): the wasm's cap after set_v2_beat with the sim's phase = the led crate's with the brain's phase
            let (since, period) = layer.beat_phase(p.as_f64()).map_or((f32::NAN, f32::NAN), |(s, q)| (s as f32, q as f32));
            let cap = v2_dance.now_on_beat(&v2_look, shadow_warrior_led::punch_v2::beat_pulse(since, period)).cap();
            let cap = if d.weight > 0.0 { cap } else { 1.0 };
            assert_eq!(f64::from(cap), sc["caps"][f].as_f64().unwrap(), "{} frame {f}: the dance cut equals the wasm's", sc["name"]);
            let targets = shadow_warrior_led::meter::dance_targets(shadow_warrior_led::meter::MeterStyle::default().full_min_lit, d.level);
            layer.set_v2_dance(&base_style, &targets, d.weight, None);
        }
        layer.set_gain(sc["gains"].get(f.to_string()).and_then(Value::as_f64).unwrap_or(1.0));
        layer.begin_frame(p.as_f64(), dt, k);
        let mut frame = Vec::with_capacity(k * n * 3);
        for c in 0..k {
            let mut col: Vec<u8> = (0..n).flat_map(|i| base(f, c, i, n)).collect();
            let before = col.clone();
            layer.draw_column_bytes(&mut col, c);
            lit += (col != before) as usize;
            frame.extend(col);
        }
        if let Some(rgb) = want.get(&f) {
            for (j, (a, b)) in frame.iter().zip(rgb).enumerate() {
                let d = (*a as i32 - *b as i32).unsigned_abs() as usize;
                assert!(d == 0, "{} frame {f} byte {j} (column {}, led {}): brain {a} sim {b}", sc["name"], j / (n * 3), j % (n * 3) / 3);
                max_diff = max_diff.max(d);
            }
            compared += 1;
        }
    }
    assert_eq!(compared, want.len(), "every golden frame compared");
    assert!(lit > 300, "{}: the dance must draw (lit columns {lit})", sc["name"]);
    (max_diff, compared)
}

/// The brain's dance mode (drum hits 3) draws exactly what the sim's BeatLayer.dance() draws: FIGHT
/// (punchReach) and the jukebox, a drop, the riff lead, a seek back, no music, latency, five columns, the punch
/// duck and a grid without energy or sections.
#[test]
fn dance_matches_the_sim_golden_frames() {
    let g = dance_golden();
    let sc = g["scenarios"].as_array().unwrap();
    assert!(sc.len() >= 10);
    let mut worst = 0;
    for s in sc {
        let (d, compared) = run_dance(&g, s);
        println!("dance golden {}: {compared} frames, max byte difference {d}", s["name"]);
        worst = worst.max(d);
    }
    println!("dance golden: worst byte difference {worst}");
}

/// FIGHT dance on a real grid, dark base, one column of 60 LEDs per frame: the highest lit LED (share) per frame.
fn dance_heights(punch_reach: bool, punches: &[(usize, f32)]) -> (Vec<f64>, Vec<f64>, Arc<BeatGrid>) {
    let g = dance_golden();
    let grid = Arc::new(grid_of(&g["scenarios"][0]["grid"])); // Doom, whole track
    let mut layer = BeatLayer::new(BeatStyle::variant(2).unwrap());
    layer.set_drums(3);
    layer.set_punch_reach(punch_reach);
    layer.set_track(Some(grid.clone()));
    let (n, k, dt) = (60usize, 4usize, 1.0 / 40.0);
    let (mut heights, mut times) = (Vec::new(), Vec::new());
    for f in 0..1200 {
        if let Some((_, p)) = punches.iter().find(|(pf, _)| *pf == f) {
            layer.punch(*p);
        }
        let t = 40.0 + f as f64 * dt; // 40-70 s: verse into chorus
        layer.begin_frame(Some(t), dt, k);
        let mut top = 0usize;
        for c in 0..k {
            let mut col = vec![0u8; n * 3];
            layer.draw_column_bytes(&mut col, c);
            if let Some(i) = col.chunks(3).rposition(|p| p.iter().any(|&x| x > 8)) {
                top = top.max(i + 1);
            }
        }
        heights.push(top as f64 / n as f64);
        times.push(t);
    }
    (heights, times, grid)
}

/// FIGHT (sim c1b8df7): the lit columns swing with every beat (at least 0.12 of the strip between a beat and the
/// next), sit modestly low without punches, and punches raise their reach. The jukebox stands at the full height.
#[test]
fn fight_dance_swings_with_the_beat_and_punches_raise_it() {
    let (h, times, grid) = dance_heights(true, &[]);
    let mut swings = Vec::new();
    for w in grid.beats.windows(2).filter(|w| w[0] >= 41.0 && w[1] <= 69.0) {
        let span: Vec<f64> = times.iter().zip(&h).filter(|(t, _)| **t >= w[0] && **t < w[1]).map(|(_, x)| *x).collect();
        if span.len() > 2 {
            let (lo, hi) = span.iter().fold((1.0f64, 0.0f64), |(a, b), x| (a.min(*x), b.max(*x)));
            swings.push(hi - lo);
        }
    }
    let min_swing = swings.iter().cloned().fold(1.0, f64::min);
    let mean = h.iter().sum::<f64>() / h.len() as f64;
    let peak_idle = h.iter().cloned().fold(0.0, f64::max);
    println!("fight dance: {} beats, min swing {min_swing:.3}, mean height {mean:.3}, peak {peak_idle:.3}", swings.len());
    assert!(swings.len() > 40);
    assert!(min_swing >= 0.12, "every beat swings at least 0.12 of the strip (min {min_swing:.3})");
    assert!(mean < 0.3, "idle coverage modest: mean height {mean:.3}");
    assert!(peak_idle <= 0.45, "idle peak near danceFightHi: {peak_idle:.3}");
    let punches: Vec<(usize, f32)> = (0..1200).step_by(30).map(|f| (f, 100.0)).collect();
    let (hp, _, _) = dance_heights(true, &punches);
    let peak_punch = hp.iter().cloned().fold(0.0, f64::max);
    let mean_punch = hp.iter().sum::<f64>() / hp.len() as f64;
    println!("fight dance punched: mean height {mean_punch:.3}, peak {peak_punch:.3}");
    assert!(peak_punch > peak_idle + 0.15 && mean_punch > mean + 0.1, "punches raise the reach: {mean_punch:.3}/{peak_punch:.3} vs {mean:.3}/{peak_idle:.3}");
    let (hj, _, _) = dance_heights(false, &[]);
    let mean_j = hj.iter().sum::<f64>() / hj.len() as f64;
    assert!(mean_j > mean_punch, "the jukebox stands at the full height: {mean_j:.3}");
}

/// Dance edge cases against the sim (testdata/beat_dance_edge_golden.mjs): one to five columns, 37 and 180 LEDs,
/// music before the first beat (negative steps), a track's end (ri = riff length, no next beat), a riff lead before
/// its first hit (ri = 0), a first section after beat 0 (negative block, negative hash input), a drop, a seek forward
/// into the drop's block 0, a seek back, and a track change mid-song with a stretch without music.
#[test]
fn dance_matches_the_sim_edge_golden_frames() {
    let g: Value = serde_json::from_str(include_str!("../../../../led/testdata/beat_dance_edge_golden.json")).unwrap();
    let dt = g["dt"].as_f64().unwrap();
    let scenarios = g["scenarios"].as_array().unwrap();
    assert!(scenarios.len() >= 8);
    for sc in scenarios {
        let name = sc["name"].as_str().unwrap();
        let (n, k) = (sc["n"].as_u64().unwrap() as usize, sc["k"].as_u64().unwrap() as usize);
        let grids: Vec<Arc<BeatGrid>> =
            sc["grids"].as_array().unwrap().iter().map(|x| Arc::new(grid_of(&g["grids"][x.as_str().unwrap()]))).collect();
        let mut layer = BeatLayer::new(BeatStyle::variant(2).unwrap());
        assert!(layer.set_drums(3));
        layer.set_punch_reach(sc["punch_reach"].as_bool().unwrap());
        layer.set_track(Some(grids[0].clone()));
        let want: HashMap<usize, Vec<u8>> = sc["frames"]
            .as_array()
            .unwrap()
            .iter()
            .map(|f| (f["f"].as_u64().unwrap() as usize, f["rgb"].as_array().unwrap().iter().map(|x| x.as_u64().unwrap() as u8).collect()))
            .collect();
        let (mut compared, mut lit) = (0usize, 0usize);
        for (f, p) in sc["positions"].as_array().unwrap().iter().enumerate() {
            if let Some(i) = sc["tracks"].get(f.to_string()).and_then(Value::as_u64) {
                layer.set_track(Some(grids[i as usize].clone()));
            }
            if let Some(pw) = sc["punches"].get(f.to_string()) {
                layer.punch(pw.as_f64().unwrap() as f32);
            }
            layer.begin_frame(p.as_f64(), dt, k);
            let mut frame = Vec::with_capacity(k * n * 3);
            for c in 0..k {
                let mut col: Vec<u8> = (0..n).flat_map(|i| base(f, c, i, n)).collect();
                let before = col.clone();
                layer.draw_column_bytes(&mut col, c);
                lit += (col != before) as usize;
                frame.extend(col);
            }
            if let Some(rgb) = want.get(&f) {
                assert_eq!(rgb.len(), frame.len(), "{name} frame {f}: size");
                if let Some(j) = frame.iter().zip(rgb).position(|(a, b)| a != b) {
                    panic!("{name} frame {f} byte {j} (column {}, led {}): brain {} sim {}", j / (n * 3), j % (n * 3) / 3, frame[j], rgb[j]);
                }
                compared += 1;
            }
        }
        assert_eq!(compared, want.len(), "{name}: every golden frame compared");
        assert!(lit > 100, "{name}: the dance must draw (lit columns {lit})");
        println!("dance edge golden {name}: {compared} frames match");
    }
}
