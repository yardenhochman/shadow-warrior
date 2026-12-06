//! Raw SHOUT frames for a time-strip picture: one 180-LED strip, the bar ramping 0 -> 100 % over `secs`, then held
//! full for 1 s, at `fps`. Writes `frames * 180 * 3` bytes (LED 0 first) to stdout; brain-rs/led/tools/strip_png.py
//! turns them into a PNG. Usage: `cargo run -p shadow-warrior-led --example shout_strip -- <preset> [secs] [fps] [k=v ...]`
//! with k in alive, sparks, charge, flicker, electric, flicker_dir (live picks otherwise: emphasis 1, low flame 2).
use shadow_warrior_led::arena::{ArenaScene, SceneStyle};
use shadow_warrior_led::presets::{Mode, PresetId};
use shadow_warrior_led::ColumnLayout;
use std::io::Write;

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let name = args.first().map(String::as_str).unwrap_or("storm");
    let p = PresetId::ALL.into_iter().find(|p| p.name() == name).expect("preset name");
    let secs: f32 = args.get(1).and_then(|s| s.parse().ok()).unwrap_or(10.0);
    let fps: f32 = args.get(2).and_then(|s| s.parse().ok()).unwrap_or(30.0);
    let mut style = SceneStyle::older_shout();
    for kv in args.iter().skip(3) {
        let (k, v) = kv.split_once('=').expect("k=v");
        let v: f32 = v.parse().expect("number");
        match k {
            "alive" => style.shout_alive = v,
            "sparks" => style.shout_sparks = v,
            "charge" => style.shout_charge = v,
            "flicker" => style.shout_flicker = v,
            "electric" => style.shout_electric = v,
            "flicker_dir" => style.shout_flicker_dir = v,
            _ => panic!("unknown key {k}"),
        }
    }
    let mut sc = ArenaScene::new(Mode::Shout, &style, Some(p));
    sc.set_shout_look(1.0, 2.0);
    sc.set_shout_fill(-1.0, 1, 0.65, 1.0);
    let lay = ColumnLayout::new(0, 1, 180, false);
    let dt = 1.0 / fps;
    let frames = ((secs + 1.0) * fps) as usize;
    let mut out = std::io::stdout().lock();
    for f in 0..frames {
        let level = (f as f32 * dt / secs).min(1.0);
        sc.inputs().on_energy(level * 1000.0, 1000.0);
        let inputs = sc.begin_frame(dt);
        out.write_all(sc.render_strip(0, 0, &lay, &inputs, dt)).unwrap();
    }
}
