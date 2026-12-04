//! Ice / ghost moments (presets.js `PRESETS.ice`): idle = ghost wisps and frost twinkle, open =
//! the columns freeze, then the ice shatters, victory = crimson shatter, ice crystals, cold-gold afterglow.
use crate::math::DetMath;
use super::super::ice::frost;
use super::super::rig::{hash, hsv, phase, scale, smooth, Rig};
use super::finale::Style;
use super::Moments;

pub(super) const MOMENTS: Moments = Moments {
    idle_name: "Ghost wisps and frost twinkle",
    open_name: "Columns freeze, then the ice shatters",
    open_dur: 1.8,
    open_hit: (0.35, 0.45),
    victory_name: "Crimson shatter, ice crystals, cold-gold afterglow",
    style: Style::Crystal,
    win: &[212.0, 240.0, 272.0, 46.0],
    idle,
    open,
};

fn idle(r: &mut Rig, t: f32) {
    let c = r.cf;
    r.fill(|_, i| {
        let tw = if hash(i as f32 + c * 97.0, (t * 1.5).floor()) > 0.97 { 0.25 } else { 0.0 };
        scale(frost(0.28 + 0.05 * (t * 0.5 + c).sin_d()), 0.35 + tw * 2.0)
    });
    for j in 0..2 {
        let jf = j as f32;
        let ph = phase(t, c, jf, 0.07);
        r.glow(ph * 1.1, 0.07, hsv(220.0 + 40.0 * hash(c, jf), 0.35, 1.0), 0.28 * (std::f32::consts::PI * ph).sin_d());
    }
}

fn open(r: &mut Rig, a: f32) {
    const A: f32 = 0.35;
    if a < A {
        let q = a / A;
        r.dim_all(0.15);
        r.band(0.0, 0.5 * q, hsv(215.0, 0.55, 1.0), 0.4);
        r.band(1.0 - 0.5 * q, 1.0, hsv(215.0, 0.55, 1.0), 0.4);
        return;
    }
    let ab = a - A;
    r.dim_all(0.2 + 0.8 * smooth(ab / 1.2));
    let c = r.cf;
    let env = (-ab / 0.5).exp_d();
    for s in 0..7 {
        let sf = s as f32;
        let h = hash(c, sf);
        let dx = -1.4 * ab * ab * (0.4 + h);
        r.band_s(sf / 7.0 + 0.01 + dx, (sf + 1.0) / 7.0 - 0.01 + dx, hsv(210.0 + 30.0 * h, 0.4, 1.0), 0.7 * env, 0.006);
    }
}
