//! Inferno moments (presets.js `PRESETS.inferno`): idle = lava lamp, open = eruption from the
//! floor, victory = crimson shatter, fire fountains, golden embers.
use crate::math::DetMath;
use super::super::rig::{hash, hsv, phase, smooth, Rig};
use super::finale::Style;
use super::Moments;

pub(super) const MOMENTS: Moments = Moments {
    idle_name: "Lava lamp",
    open_name: "Eruption from the floor",
    open_dur: 1.8,
    open_hit: (0.35, 0.5),
    victory_name: "Crimson shatter, fire fountains, golden embers",
    style: Style::Fountain,
    win: &[44.0, 26.0, 8.0, 52.0],
    idle,
    open,
};

fn idle(r: &mut Rig, t: f32) {
    let c = r.cf;
    r.fill(|x, _| {
        let v = 0.035 + 0.025 * (t * 0.7 + c * 1.3 + x * 5.0).sin_d();
        [v, v * 0.16, 0.0]
    });
    for j in 0..3 {
        let jf = j as f32;
        let ph = phase(t, c, jf, 0.045);
        let xc = -0.1 + 1.2 * ph;
        let w = 0.06 * (0.8 + 0.5 * hash(c, jf + 5.0));
        let k = 0.4 * (std::f32::consts::PI * ph).sin_d();
        r.glow(xc, w, hsv(10.0 + 14.0 * hash(c, jf + 9.0), 0.95, 1.0), k);
        r.glow(xc, w * 0.45, hsv(36.0, 0.75, 1.0), k * 0.6);
    }
}

fn open(r: &mut Rig, a: f32) {
    const A: f32 = 0.35;
    if a < A {
        r.dim_all(0.1);
        r.band_s(0.0, 0.1 + 0.15 * a / A, hsv(8.0, 1.0, 1.0), (0.3 + 0.4 * a / A) * (0.7 + 0.3 * (a * 90.0).sin_d()), 0.04);
        return;
    }
    let ab = a - A;
    r.dim_all(0.25 + 0.75 * smooth(ab / 1.2));
    let env = (-ab / 0.6).exp_d();
    let c = r.cf;
    let fr = ((ab - if r.inner { 0.0 } else { 0.06 }) * 2.8).max(0.0);
    r.band_s(0.0, fr.min(1.0), hsv(14.0, 1.0, 1.0), 0.55 * env, 0.03);
    if fr < 1.05 {
        r.blob(fr, 0.05, hsv(45.0, 0.4, 1.0), 0.9 * env);
    }
    if fr > 1.0 {
        for j in 0..4 {
            let jf = j as f32;
            let x = 1.0 - (fr - 1.0) * (0.5 + 0.4 * hash(c, jf)) - 0.2 * jf;
            r.blob(x, 0.02, hsv(30.0, 0.9, 1.0), 0.6 * env);
        }
    }
}
