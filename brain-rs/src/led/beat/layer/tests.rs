use super::*;
use serde_json::Value;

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
    v.as_array().unwrap().iter().map(|x| x.as_f64().unwrap()).collect()
}

/// Run the brain's layer over the golden script; returns (frame, bytes) for the recorded frames
/// and the max |brain - sim| byte difference.
fn run(g: &Value, scenario: &Value) -> (usize, usize) {
    let k = scenario.get("k").unwrap_or(&g["k"]).as_u64().unwrap() as usize;
    let n = g["n"].as_u64().unwrap() as usize;
    let dt = g["dt"].as_f64().unwrap();
    let grid = Arc::new(BeatGrid { beats: floats(&g["grid"]["beats"]), accent: floats(&g["grid"]["accent"]) });
    let latency = scenario["latency"].as_f64().unwrap();
    let mut layer = BeatLayer::new(BeatStyle { latency, ..BeatStyle::default() });
    layer.set_track(Some(grid));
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
        layer.begin_frame(g["positions"][f].as_f64(), dt, k);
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
    assert!(lit > 100, "the script must make the layer draw (lit columns {lit})");
    (max_diff, compared)
}

/// The brain draws what the sim's BeatLayer.apply() draws (drums = 0, BEAT_STYLE), within one
/// byte: real grid, seek, a stretch without music, punches, latency.
#[test]
fn matches_the_sim_golden_frames() {
    let g = golden();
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

/// Only adds light: no byte goes below the base frame.
#[test]
fn never_dims_the_frame() {
    let mut layer = BeatLayer::new(BeatStyle::default());
    layer.set_track(Some(Arc::new(BeatGrid { beats: (0..40).map(|i| i as f64 * 0.5).collect(), accent: vec![1.0; 40] })));
    for f in 0..400 {
        if f % 37 == 0 {
            layer.punch(100.0);
        }
        layer.begin_frame(Some(f as f64 / 40.0), 1.0 / 40.0, 5);
        for c in 0..5 {
            let mut col: Vec<u8> = (0..60).flat_map(|i| base(f, c % 4, i, 60)).collect();
            let before = col.clone();
            layer.draw_column_bytes(&mut col, c);
            assert!(col.iter().zip(&before).all(|(a, b)| a >= b), "frame {f} column {c}");
        }
    }
}

/// No grid, an empty grid or no music position: the frame is left exactly as it was.
#[test]
fn no_grid_or_no_music_draws_nothing() {
    let col: Vec<u8> = (0..60).flat_map(|i| base(5, 0, i, 60)).collect();
    for (grid, t) in [
        (None, Some(1.0)),
        (Some(BeatGrid::default()), Some(1.0)),
        (Some(BeatGrid { beats: vec![0.5, 1.0], accent: vec![] }), None),
    ] {
        let mut layer = BeatLayer::new(BeatStyle::default());
        layer.set_track(grid.map(Arc::new));
        for _ in 0..10 {
            layer.punch(100.0);
            layer.begin_frame(t, 0.025, 4);
            let mut c = col.clone();
            layer.draw_column_bytes(&mut c, 0);
            assert_eq!(c, col);
        }
    }
}
