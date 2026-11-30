//! Neon dojo: thin neon lines on black, chasing segments, slashes, outlines.
//! Port of `PRESETS.neon` (presets.js).
use crate::math::DetMath;
use super::rig::{fract, hash, hsv, lerp, smooth, Fx, Rig, Tier};
use super::{kd, kicks, warm_base, KindDef, Look};

pub struct Neon;

const JAB: [KindDef; 2] = [kd("Neon blip", 0.0, false, 0.3), kd("Dash up", 0.0, false, 0.35)];
const HOOK: [KindDef; 2] = [kd("Slash", 0.0, false, 0.55), kd("Bracket", 0.0, false, 0.5)];
const HEAVY: [KindDef; 3] =
    [kd("KATANA", 330.0, true, 1.1), kd("OVERDRIVE", 290.0, false, 1.0), kd("NEON BURST", 315.0, true, 1.2)];
const SHOUT: [KindDef; 1] = [kd("Sonic lines", 174.0, false, 1.0)];

impl Look for Neon {
    fn shout(&self, r: &mut Rig, t: f32, energy: f32) {
        let (e, stage) = warm_base(r, energy);
        let (c, sk) = (r.cf, r.stage_kick);
        let hue = lerp(285.0, 375.0, e);
        r.fill(|x, _| {
            let tick = (x * 10.0 - (x * 10.0).round()).abs() < 0.06;
            if x < e {
                let v = if tick {
                    if stage >= 3 && (t * 12.0 + c).floor() as i32 % 2 != 0 {
                        0.9
                    } else {
                        0.55
                    }
                } else {
                    0.06
                };
                return hsv(hue - 30.0 * (1.0 - x / e.max(0.01)), 0.9, v + 0.35 * sk);
            }
            if x < e + 0.014 {
                return hsv(hue + 15.0, 0.35, 1.0);
            }
            if tick {
                hsv(270.0, 0.8, 0.07)
            } else {
                [0.0; 3]
            }
        });
        if stage >= 2 {
            r.glow(e + 0.03, 0.006, hsv(hue + 40.0, 0.6, 1.0), 0.7);
        }
        for k in 0..[0, 1, 2, 4][stage] {
            let kf = k as f32;
            let x = fract(t * (0.6 + 0.3 * kf) + kf * 0.37 + c * 0.25) * e;
            r.glow_band_s(x - 0.02, x + 0.02, hsv(hue + 30.0, 0.6, 1.0), 0.85, 0.004);
        }
        kicks(r, e, hsv(hue + 20.0, 0.35, 1.0), 0.02);
    }

    fn fight(&self, r: &mut Rig, t: f32) {
        let rg = r.rage;
        let c = r.cf;
        r.glow(0.01, 0.012, hsv(300.0, 0.8, 1.0), 0.35 + 0.4 * rg);
        r.glow(0.99, 0.012, hsv(275.0, 0.8, 1.0), 0.35 + 0.4 * rg);
        let nch = 1 + (5.0 * rg).round() as i32;
        for k in 0..nch {
            let dir = if (k + r.col as i32) % 2 != 0 { 1.0 } else { -1.0 };
            let kf = k as f32;
            let x = fract(dir * t * (0.25 + 0.9 * rg) * (1.0 + 0.2 * kf) + hash(c, kf));
            let len = 0.025 + 0.03 * rg;
            let hue = [300.0, 325.0, 275.0, 40.0][(k % 4) as usize];
            r.glow_band_s(x - len, x + len, hsv(hue, 0.85, 1.0), 0.35 + 0.5 * rg, 0.004);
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
        &[300.0, 325.0, 275.0, 40.0, 350.0]
    }

    fn fx(&self, r: &mut Rig, f: &Fx, a: f32) {
        let c = r.cf;
        let inner = r.inner;
        let inner_delay = |slow: f32| if inner { 0.0 } else { slow };
        match (f.tier, f.kind) {
            (Tier::Jab, 0) => {
                r.band_s(f.x0 - 0.02, f.x0 + 0.02, hsv(f.hue, 0.85, 1.0), 0.95 * (-a / 0.09).exp_d(), 0.003);
            }
            (Tier::Jab, _) => {
                let x = f.x0 + 0.9 * a;
                r.band_s(x - 0.03, x + 0.01, hsv(f.hue, 0.85, 1.0), 0.9 * (1.0 - a / f.dur), 0.003);
            }
            (Tier::Hook, 0) => {
                let j = r.order(f.dir) as f32;
                let ac = a - j * 0.04;
                if ac < 0.0 {
                    return;
                }
                let x = f.x0 + 0.08 * (j - 1.5);
                let env = if ac < 0.015 { 1.0 } else { (-(ac - 0.015) / 0.12).exp_d() };
                r.band_s(x - 0.012, x + 0.012, [1.0, 0.9, 1.0], env, 0.003);
                r.band_s(x - 0.05, x + 0.05, hsv(f.hue, 0.9, 1.0), 0.3 * env, 0.004);
            }
            (Tier::Hook, _) => {
                let rr = 0.25 * (-a / 0.08).exp_d();
                let env = if a < 0.25 { 1.0 } else { (-(a - 0.25) / 0.08).exp_d() };
                r.band_s(f.x0 + rr, f.x0 + rr + 0.02, hsv(f.hue, 0.85, 1.0), 0.8 * env, 0.003);
                r.band_s(f.x0 - rr - 0.02, f.x0 - rr, hsv(f.hue, 0.85, 1.0), 0.8 * env, 0.003);
            }
            (Tier::Heavy, 0) => {
                r.dim_all(0.15 + 0.85 * smooth((a - 0.3) / 0.8));
                let at = a - c * 0.03;
                if at < 0.0 {
                    return;
                }
                let env = (-at / 0.5).exp_d();
                let gap = (at * 0.5).min(0.12);
                if at < 0.12 {
                    r.band_s(f.x0 - 0.008, f.x0 + 0.008, [1.0; 3], 1.0, 0.002);
                }
                r.band_s(0.0, f.x0 - gap, hsv(f.hue, 0.85, 1.0), 0.3 * env, 0.004);
                r.band_s(f.x0 + gap, 1.0, hsv(f.hue - 30.0, 0.85, 1.0), 0.3 * env, 0.004);
                r.band_s(f.x0 - gap - 0.015, f.x0 - gap, [1.0, 0.8, 1.0], 0.9 * env, 0.003);
                r.band_s(f.x0 + gap, f.x0 + gap + 0.015, [1.0, 0.8, 1.0], 0.9 * env, 0.003);
            }
            (Tier::Heavy, 1) => {
                r.dim_all(0.1 + 0.9 * smooth((a - 0.6) / 0.4));
                for k in 0..6 {
                    let kf = k as f32;
                    let x = fract((if k % 2 != 0 { 1.0 } else { -1.0 }) * a * 2.4 + kf / 6.0 + c * 0.13);
                    r.band_s(
                        x - 0.03,
                        x + 0.03,
                        hsv(f.hue + 60.0 * (a * 8.0 + kf).floor(), 0.8, 1.0),
                        0.85 * (1.0 - a / f.dur),
                        0.004,
                    );
                }
            }
            (Tier::Heavy, _) => {
                let b = 0.18;
                if a < b {
                    r.dim_all(0.0);
                    r.blob(0.01, 0.01, hsv(f.hue, 0.8, 1.0), 0.6);
                    r.blob(0.99, 0.01, hsv(f.hue, 0.8, 1.0), 0.6);
                    return;
                }
                let ab = a - b;
                r.dim_all(0.2 + 0.8 * smooth(ab / 0.9));
                for k in 0..4 {
                    let kf = k as f32;
                    let rr = (1.2 + 0.5 * kf) * ab;
                    let env = (-ab / 0.45).exp_d();
                    for s in [1.0f32, -1.0] {
                        r.band_s(f.x0 + s * rr - 0.015, f.x0 + s * rr + 0.015, hsv(f.hue - 25.0 * kf, 0.75, 1.0), 0.85 * env, 0.003);
                    }
                }
            }
            (Tier::Shout, _) => {
                let k = f.k;
                for j in 0..3 {
                    let jf = j as f32;
                    let ac = a - inner_delay(0.05) - jf * 0.1;
                    if ac < 0.0 {
                        continue;
                    }
                    let rr = (0.55 + 0.6 * k) * ac;
                    let env = (0.75 - 0.2 * jf) * k * (-ac / 0.3).exp_d();
                    for s in [1.0f32, -1.0] {
                        r.band_s(f.x0 + s * rr - 0.008, f.x0 + s * rr + 0.008, hsv(174.0 + 8.0 * jf, 0.6, 1.0), env, 0.003);
                    }
                }
            }
        }
    }
}
