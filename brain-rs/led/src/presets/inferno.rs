//! Inferno: lava, embers and heat shimmer, everything burns up from the floor.
//! Port of `PRESETS.inferno` (presets.js): warming = heat gauge, fight = rising lava,
//! jab ember / cinder, hook flame lick / heat ring, heavy eruption / meltdown / firestorm,
//! shout = steam ripple.
use crate::math::DetMath;
use super::rig::{hash, hsv, hx, pal, phase, scale, smooth, Fx, Rgb, Rig, Tier};
use super::{kd, kicks, warm_base, KindDef, Look};

pub struct Inferno;

const HEAT_STOPS: [Rgb; 7] =
    [hx(0x000000), hx(0x2a0000), hx(0x7a0500), hx(0xd42000), hx(0xff6a00), hx(0xffb020), hx(0xfff0b0)];
fn heat(x: f32) -> Rgb {
    pal(&HEAT_STOPS, x)
}

const JAB: [KindDef; 2] = [kd("Ember", 0.0, false, 0.45), kd("Cinder burst", 0.0, false, 0.35)];
const HOOK: [KindDef; 2] = [kd("Flame lick", 0.0, false, 0.6), kd("Heat ring", 0.0, false, 0.6)];
const HEAVY: [KindDef; 3] =
    [kd("ERUPTION", 18.0, true, 1.4), kd("MELTDOWN", 40.0, false, 1.3), kd("FIRESTORM", 5.0, true, 1.2)];
const SHOUT: [KindDef; 1] = [kd("Steam ripple", 176.0, false, 1.1)];

impl Look for Inferno {
    fn shout(&self, r: &mut Rig, t: f32, energy: f32) {
        let (e, stage) = warm_base(r, energy);
        let (c, sk) = (r.cf, r.stage_kick);
        r.fill(|x, i| {
            let i = i as f32;
            if x < e - 0.01 {
                let rel = x / e.max(0.01);
                let fl = 0.8 + 0.2 * (t * (5.0 + 9.0 * e) + i * 0.9 + c * 2.0).sin_d();
                let mut h = (0.28 + 0.5 * rel) * (0.5 + 0.5 * e) * fl + 0.3 * sk;
                if stage >= 3 {
                    h += 0.12 * (x * 46.0 - t * 26.0 + c).sin_d() + 0.1 * hash(i + c * 99.0, (t * 24.0).floor());
                }
                return heat(h.min(0.97));
            }
            if x < e + 0.012 {
                return heat(0.85 + 0.1 * (t * 13.0).sin_d());
            }
            let ab = x - e;
            if stage >= 2 && ab < 0.12 && hash(c * 31.0 + i, (t * 14.0).floor()) > 0.45 {
                return scale(heat(0.6), 0.9 * (1.0 - ab / 0.12));
            }
            [0.05 * (1.0 - ab * 4.0).max(0.0), 0.008, 0.0]
        });
        for k in 0..[0, 4, 7, 11][stage] {
            let ph = phase(t, c, k as f32, 0.9);
            r.glow(e + ph * 0.5, 0.012, hsv(28.0, 0.85, 1.0), 0.65 * (1.0 - ph));
        }
        kicks(r, e, hsv(42.0, 0.5, 1.0), 0.035);
    }

    fn fight(&self, r: &mut Rig, t: f32) {
        let rg = r.rage;
        let c = r.cf;
        let lv = (0.08 + 0.72 * rg.powf_d(0.8)).min(0.95);
        let br = 0.3 + 0.7 * rg;
        r.fill(|x, _| {
            let surf = lv + 0.025 * (t * 3.0 + c * 1.7).sin_d() + 0.02 * (t * 7.1 + c + x * 3.0).sin_d();
            if x < surf {
                let d = surf - x;
                scale(heat(0.3 + 0.45 * (-d * 7.0).exp_d() + 0.12 * (x * 28.0 - t * 4.0 + c).sin_d() * rg), br)
            } else {
                [0.03 * (1.0 - (x - surf) * 6.0).max(0.0), 0.004, 0.0]
            }
        });
        for k in 0..(2 + (8.0 * rg).round() as i32) {
            let ph = phase(t, c, k as f32, 0.3);
            r.glow(lv + ph * (1.0 - lv), 0.012, hsv(28.0, 0.9, 1.0), 0.55 * (1.0 - ph));
        }
    }

    fn kinds(&self, tier: Tier) -> &'static [KindDef] {
        match tier {
            Tier::Jab => &JAB,
            Tier::Hook => &HOOK,
            Tier::Heavy => &HEAVY,
            Tier::Shout => &SHOUT,
        }
    }

    fn accents(&self) -> &'static [f32] {
        &[6.0, 20.0, 34.0, 48.0, 352.0]
    }

    fn fx(&self, r: &mut Rig, f: &Fx, a: f32) {
        let c = r.cf;
        let inner = r.inner;
        let inner_delay = |slow: f32| if inner { 0.0 } else { slow };
        match (f.tier, f.kind) {
            (Tier::Jab, 0) => {
                let x = f.x0 + 0.15 * (1.0 - (-a / 0.15).exp_d());
                let k = 1.0 - a / f.dur;
                r.blob(x, 0.03, hsv(f.hue, 0.85, 1.0), 0.85 * k);
                r.blob(x - 0.035, 0.035, hsv(f.hue - 8.0, 1.0, 1.0), 0.3 * k);
            }
            (Tier::Jab, _) => {
                for j in [-1.0f32, 0.0, 1.0] {
                    r.blob(
                        f.x0 + j * 0.09 * (a / 0.15).min(1.0),
                        0.015,
                        hsv(f.hue + 10.0 * j, 0.8, 1.0),
                        0.85 * (-a / 0.1).exp_d(),
                    );
                }
            }
            (Tier::Hook, 0) => {
                let ac = a - r.order(f.dir) as f32 * 0.05;
                if ac < 0.0 {
                    return;
                }
                let env = if ac < 0.03 { ac / 0.03 } else { (-(ac - 0.03) / 0.13).exp_d() };
                let top = f.x0 + 0.25 * smooth(ac / 0.15);
                r.band_s(f.x0 - 0.06, top, hsv(f.hue, 0.95, 1.0), 0.55 * env, 0.04);
                r.blob(top, 0.03, hsv(f.hue + 18.0, 0.5, 1.0), 0.6 * env);
            }
            (Tier::Hook, _) => {
                let ac = a - inner_delay(0.05);
                if ac < 0.0 {
                    return;
                }
                let rr = 1.1 * ac;
                let env = 0.65 * (-ac / 0.2).exp_d();
                for s in [1.0f32, -1.0] {
                    r.blob(f.x0 + s * rr, 0.035, hsv(f.hue + 12.0, 0.75, 1.0), env);
                    r.band(f.x0.min(f.x0 + s * rr), f.x0.max(f.x0 + s * rr), hsv(f.hue - 10.0, 1.0, 1.0), 0.15 * env);
                }
            }
            (Tier::Heavy, 0) => {
                if a < 0.14 {
                    r.dim_all(0.05);
                    r.band_s(0.0, 0.08, hsv(8.0, 1.0, 1.0), 0.6, 0.03);
                    return;
                }
                let ab = a - 0.14;
                r.dim_all(0.2 + 0.8 * smooth(ab / 1.1));
                let fr = ((ab - inner_delay(0.05)) * 3.5).min(1.1);
                if fr < 0.0 {
                    return;
                }
                let env = (-ab / 0.45).exp_d();
                r.band_s(0.0, fr.min(1.0), hsv(f.hue, 1.0, 1.0), 0.6 * env, 0.03);
                r.blob(fr.min(1.0), 0.06, hsv(48.0, 0.35, 1.0), 0.95 * env);
                for j in 0..5 {
                    let t2 = ab - 0.28 - 0.05 * j as f32;
                    if t2 > 0.0 {
                        r.blob(
                            1.0 - 2.2 * t2 * t2 - 0.25 * t2 * hash(c, j as f32),
                            0.02,
                            hsv(30.0, 0.9, 1.0),
                            0.7 * (-t2 / 0.6).exp_d(),
                        );
                    }
                }
            }
            (Tier::Heavy, 1) => {
                r.dim_all(if a < 0.4 { 0.15 } else { 0.15 + 0.85 * smooth((a - 0.4) / 0.8) });
                if a < 0.08 {
                    r.band_s(0.0, 1.0, hsv(46.0, 0.35, 1.0), 0.85, 0.01);
                    return;
                }
                let ad = a - 0.08;
                let lvl = (1.0 - 0.9 * ad * ad * 2.2).max(0.0);
                let env = (-ad / 0.7).exp_d();
                r.band_s(0.0, lvl, hsv(f.hue - 15.0, 1.0, 1.0), 0.4 * env, 0.06);
                for j in 0..4 {
                    let jf = j as f32;
                    let x0 = 0.3 + 0.6 * hash(c, jf);
                    let x = x0 - 1.6 * ad * ad * (0.6 + 0.8 * hash(jf, c));
                    if x > 0.0 {
                        r.blob(x, 0.02, hsv(f.hue, 0.6, 1.0), 0.9 * env);
                    }
                }
            }
            (Tier::Heavy, _) => {
                r.dim_all(0.35 + 0.65 * smooth(a / f.dur));
                for j in 0..10usize {
                    let tj = a - j as f32 * 0.055;
                    if tj < 0.0 || j % r.cols != r.col {
                        continue;
                    }
                    let x = f.x0 - 0.3 + 0.12 * j as f32 * 0.6 + tj * 0.4;
                    let env = (-tj / 0.3).exp_d();
                    r.band_s(x - 0.09, x + 0.09, hsv(f.hue + 6.0 * j as f32, 1.0, 1.0), 0.7 * env, 0.04);
                    r.blob(x + 0.09, 0.025, hsv(45.0, 0.4, 1.0), 0.8 * env);
                }
            }
            (Tier::Shout, _) => {
                let k = f.k;
                r.dim_all(1.0 - 0.35 * k * (-a / 0.3).exp_d());
                for j in 0..2 {
                    let ac = a - inner_delay(0.06) - j as f32 * 0.12;
                    if ac < 0.0 {
                        continue;
                    }
                    let rr = (0.5 + 0.6 * k) * ac;
                    let env = (0.65 - 0.2 * j as f32) * k * (-ac / 0.35).exp_d();
                    r.blob(f.x0 + rr, 0.025, hsv(176.0, 0.5, 1.0), env);
                    r.blob(f.x0 - rr, 0.025, hsv(176.0, 0.5, 1.0), env);
                    r.blob(f.x0 + 0.4 * ac, 0.05, hsv(185.0, 0.12, 1.0), 0.25 * env);
                }
            }
        }
    }
}
