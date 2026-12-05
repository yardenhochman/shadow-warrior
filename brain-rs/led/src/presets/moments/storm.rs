//! Storm moments (presets.js `PRESETS.storm`): idle = distant sheet lightning, open =
//! first strike, one huge bolt, then the dark sky, victory = crimson shatter, a storm of bolts, golden clearing sky.
use crate::math::DetMath;
use super::super::rig::{fract, hash, hsv, scale, smooth, Rig};
use super::super::storm::cloud;
use super::finale::Style;
use super::Moments;

pub(super) const MOMENTS: Moments = Moments {
    idle_name: "Distant sheet lightning",
    open_name: "First strike: one huge bolt, then the dark sky",
    open_dur: 1.7,
    open_hit: (0.35, 0.5),
    victory_name: "Crimson shatter, a storm of bolts, golden clearing sky",
    style: Style::Bolts,
    win: &[50.0, 232.0, 268.0, 42.0],
    idle,
    open,
};

fn idle(r: &mut Rig, t: f32) {
    let flash = if hash((t * 2.0).floor(), 7.0) > 0.93 { 0.25 * (1.0 - fract(t * 2.0)) } else { 0.0 };
    r.fill(|x, _| scale(cloud(0.35 + 0.5 * x), 0.5 + flash * 3.0));
}

fn open(r: &mut Rig, a: f32) {
    const A: f32 = 0.35;
    if a < A {
        r.dim_all(0.05 + 0.1 * (a / A));
        return;
    }
    let ab = a - A;
    r.dim_all(0.15 + 0.85 * smooth(ab / 1.2));
    let fl = if ab < 0.06 {
        1.0
    } else if ab < 0.1 {
        0.2
    } else if ab < 0.16 {
        0.8
    } else {
        (-(ab - 0.16) / 0.2).exp_d()
    };
    let c = r.cf;
    for i in 0..r.n {
        let h = hash(c * 13.0, (r.x(i) * 16.0).floor());
        r.add_px(i, hsv(230.0 + 30.0 * h, if h > 0.6 { 0.2 } else { 0.6 }, 1.0), 0.9 * fl * (0.5 + 0.5 * h));
    }
}
