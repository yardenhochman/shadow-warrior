//! Neon dojo moments (presets.js `PRESETS.neon`): idle = neon outline with a slow chaser that
//! walks from column to column, open = lines zip up column by column, then all flash, victory =
//! crimson shatter, racing neon chasers, golden outline glow.
use crate::math::DetMath;
use super::super::rig::{fract, hsv, smooth, Rig};
use super::finale::Style;
use super::Moments;

pub(super) const MOMENTS: Moments = Moments {
    idle_name: "Neon outline with a slow chaser",
    open_name: "Lines zip up column by column, then all flash",
    open_dur: 1.6,
    open_hit: (0.62, 0.45),
    victory_name: "Crimson shatter, racing neon chasers, golden outline glow",
    style: Style::Chase,
    win: &[305.0, 330.0, 275.0, 45.0],
    idle,
    open,
};

fn idle(r: &mut Rig, t: f32) {
    r.fill(|_, _| [0.0; 3]);
    r.glow(0.01, 0.01, hsv(300.0, 0.8, 1.0), 0.5);
    r.glow(0.99, 0.01, hsv(275.0, 0.8, 1.0), 0.5);
    let p = fract(t * 0.18) * r.cols as f32;
    if p.floor() as usize == r.col {
        let x = fract(p);
        r.glow_band_s(x - 0.03, x + 0.03, hsv(320.0, 0.85, 1.0), 0.7, 0.005);
        r.glow_band_s(x - 0.12, x - 0.03, hsv(300.0, 0.9, 1.0), 0.15, 0.01);
    }
}

fn open(r: &mut Rig, a: f32) {
    let c = r.cf;
    r.dim_all(if a < 1.0 { 0.1 } else { 0.1 + 0.9 * smooth((a - 1.0) / 0.5) });
    let ac = a - c * 0.08;
    if ac >= 0.0 {
        let x = (ac * 4.0).min(1.0);
        r.band_s(0.0, x, hsv(305.0 - 10.0 * c, 0.85, 1.0), 0.12, 0.005);
        r.blob(x, 0.015, [1.0, 0.85, 1.0], 0.9 * if x < 1.0 { 1.0 } else { (-(ac - 0.25) / 0.1).exp_d() });
    }
    if a > 0.6 && a < 1.1 {
        let k = (-(a - 0.6) / 0.12).exp_d();
        r.band_s(0.0, 0.04, hsv(320.0, 0.7, 1.0), k, 0.005);
        r.band_s(0.96, 1.0, hsv(280.0, 0.7, 1.0), k, 0.005);
        r.band_s(0.0, 1.0, hsv(300.0, 0.5, 1.0), 0.3 * k, 0.01);
    }
}
