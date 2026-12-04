//! Ice / ghost: cold palette, frost that crawls up the columns, ice that shatters.
//! Port of `PRESETS.ice` (presets.js).
use crate::math::DetMath;
use super::rig::{hash, hsv, hx, pal, phase, scale, smooth, Fx, Rgb, Rig, Tier};
use super::{kd, kicks, warm_base, KindDef, Look};

pub struct Ice;

const FROST_STOPS: [Rgb; 6] = [hx(0x000006), hx(0x020a30), hx(0x0a2a80), hx(0x3a6ad0), hx(0x8ab4ff), hx(0xe8f0ff)];
pub(super) fn frost(x: f32) -> Rgb {
    pal(&FROST_STOPS, x)
}

const JAB: [KindDef; 2] = [kd("Ice chip", 0.0, false, 0.3), kd("Snowflake twinkle", 0.0, false, 0.4)];
const HOOK: [KindDef; 2] = [kd("Frost sweep", 0.0, false, 0.65), kd("Cold ring", 0.0, false, 0.6)];
const HEAVY: [KindDef; 3] =
    [kd("AVALANCHE", 215.0, true, 1.3), kd("GLACIER", 228.0, false, 1.2), kd("SPECTRE", 275.0, true, 1.35)];
const SHOUT: [KindDef; 1] = [kd("Frost breath", 178.0, false, 1.1)];

impl Look for Ice {
    fn shout(&self, r: &mut Rig, t: f32, energy: f32) {
        let (e, stage) = warm_base(r, energy);
        let (c, sk) = (r.cf, r.stage_kick);
        r.fill(|x, i| {
            let i = i as f32;
            let edge = e + if stage >= 1 { 0.04 * (hash(c, (x * 30.0).floor()) - 0.3) } else { 0.0 };
            if x < edge {
                let rel = x / e.max(0.01);
                let sp = if hash(i + c * 131.0, (t * (2.0 + 6.0 * e)).floor()) > 0.9 { 0.3 } else { 0.0 };
                let mut v = 0.24 + 0.36 * rel + sp + 0.3 * sk;
                if stage >= 2 {
                    v += 0.15 * (x * 22.0 - t * 6.0 + c).sin_d().max(0.0);
                }
                let col = frost((v * (0.6 + 0.4 * e)).min(0.98));
                return if stage >= 3 {
                    [col[0] + 0.12 * (t * 17.0 + c).sin_d().max(0.0), col[1], col[2] + 0.05]
                } else {
                    col
                };
            }
            let ab = x - edge;
            if stage >= 2 && ab < 0.1 && hash(c * 7.0 + (x * 40.0).floor(), (t * 3.0).floor()) > 0.82 {
                return frost(0.8);
            }
            scale(frost(0.3), 0.25 * (1.0 - ab * 3.0).max(0.0))
        });
        // crack flashes on one (shared, random) column
        if stage >= 3 && hash((t * 6.0).floor(), 1.0) > 0.7 {
            let pick = (hash((t * 6.0).floor(), 2.0) * r.cols as f32) as usize;
            if pick == r.col {
                r.glow_band((e - 0.25).max(0.0), e, [0.9, 0.95, 1.0], 0.5);
            }
        }
        kicks(r, e, hsv(220.0, 0.25, 1.0), 0.035);
    }

    fn fight(&self, r: &mut Rig, t: f32) {
        let rg = r.rage;
        let c = r.cf;
        let top = (0.15 + 0.7 * rg).min(1.0);
        r.fill(|x, i| {
            let base = if x < top { 0.22 + 0.5 * rg * (1.0 - x / top) } else { 0.12 * (1.0 - (x - top) * 5.0).max(0.0) };
            let tw = if hash(i as f32 + c * 211.0, (t * (3.0 + 10.0 * rg)).floor()) > 0.95 - 0.08 * rg { 0.35 } else { 0.0 };
            frost((base + tw + 0.05 * (t * 2.0 + c).sin_d()).min(0.97))
        });
        for j in 0..(1 + (3.0 * rg).round() as i32) {
            let ph = phase(t, c, j as f32, 0.15 + 0.4 * rg);
            r.glow(ph, 0.05, hsv(265.0, 0.3, 1.0), 0.22 * (std::f32::consts::PI * ph).sin_d());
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
        &[212.0, 228.0, 252.0, 276.0, 296.0]
    }

    fn fx(&self, r: &mut Rig, f: &Fx, a: f32) {
        let c = r.cf;
        let inner = r.inner;
        let inner_delay = |slow: f32| if inner { 0.0 } else { slow };
        match (f.tier, f.kind) {
            (Tier::Jab, 0) => {
                let k = (-a / 0.08).exp_d();
                r.blob(f.x0, 0.025, hsv(f.hue, 0.45, 1.0), 0.9 * k);
                r.blob(f.x0 + 0.04, 0.01, [1.0; 3], 0.7 * k * if a < 0.1 { 1.0 } else { 0.3 });
            }
            (Tier::Jab, _) => {
                let k = (1.0 - a / f.dur) * (0.7 + 0.3 * (a * 60.0).sin_d());
                for d in [-0.05f32, 0.0, 0.05] {
                    let side = d != 0.0;
                    r.blob(f.x0 + d, 0.012, hsv(f.hue, if side { 0.6 } else { 0.2 }, 1.0), if side { 0.6 } else { 0.95 } * k);
                }
            }
            (Tier::Hook, 0) => {
                let ac = a - r.order(f.dir) as f32 * 0.06;
                if ac < 0.0 {
                    return;
                }
                let env = if ac < 0.02 { ac / 0.02 } else { (-(ac - 0.02) / 0.15).exp_d() };
                r.band_s(f.x0 - 0.14, f.x0 + 0.14, hsv(f.hue, 0.55, 1.0), 0.5 * env, 0.05);
                for k in 0..4 {
                    let kf = k as f32;
                    r.blob(f.x0 + 0.3 * (hash(c, kf) - 0.5), 0.008, [1.0; 3], 0.8 * env * hash(kf, (ac * 30.0).floor()));
                }
            }
            (Tier::Hook, _) => {
                let ac = a - inner_delay(0.05);
                if ac < 0.0 {
                    return;
                }
                let rr = 1.2 * ac;
                let env = 0.6 * (-ac / 0.22).exp_d();
                for s in [1.0f32, -1.0] {
                    r.blob(f.x0 + s * rr, 0.025, hsv(f.hue, 0.4, 1.0), env);
                    r.blob(f.x0 + s * rr * 0.8, 0.03, hsv(f.hue + 40.0, 0.8, 1.0), 0.4 * env);
                }
            }
            (Tier::Heavy, 0) => {
                r.dim_all(0.15 + 0.85 * smooth((a - 0.3) / 0.9));
                let fr = 1.0 - ((a - inner_delay(0.06)) * 2.6).min(1.2);
                if fr > 1.0 {
                    return;
                }
                let env = (-a / 0.55).exp_d();
                r.band_s(fr.max(0.0), 1.0, hsv(f.hue, 0.3, 1.0), 0.45 * env, 0.02);
                r.blob(fr, 0.05, [1.0; 3], 0.9 * env);
                for j in 0..4 {
                    let jf = j as f32;
                    r.blob(fr - 0.05 - 0.15 * jf * hash(c, jf), 0.02, hsv(f.hue + 20.0, 0.5, 1.0), 0.6 * env);
                }
            }
            (Tier::Heavy, 1) => {
                r.dim_all(0.3 + 0.7 * smooth(a / f.dur));
                let ac = a - inner_delay(0.08);
                if ac < 0.0 {
                    return;
                }
                let rr = (1.6 * ac).min(0.5);
                let env = if ac < 0.5 { 1.0 } else { (-(ac - 0.5) / 0.2).exp_d() };
                r.band_s(f.x0 - rr, f.x0 + rr, hsv(f.hue, 0.6, 1.0), 0.55 * env, 0.006);
                for k in 0..5 {
                    let kf = k as f32;
                    r.blob(f.x0 + rr * (2.0 * hash(c, kf) - 1.0), 0.006, [1.0; 3], if ac > 0.4 { 0.9 * env } else { 0.0 });
                }
            }
            (Tier::Heavy, _) => {
                let b = 0.2;
                if a < b {
                    r.dim_all(0.0);
                    if inner {
                        r.blob(f.x0, 0.02, hsv(f.hue, 0.4, 1.0), 0.3);
                    }
                    return;
                }
                let ab = a - b;
                r.dim_all(0.25 + 0.75 * smooth(ab / 0.9));
                r.band_s(0.0, 1.0, hsv(f.hue, 0.15, 1.0), 0.65 * (-ab / 0.07).exp_d(), 0.01);
                for j in 0..3 {
                    let jf = j as f32;
                    let x = f.x0 + (jf - 1.0) * 0.2 + 0.25 * (ab * 5.0 + c + jf).sin_d();
                    let env = (-ab / 0.55).exp_d();
                    r.blob(x + ab * 0.5, 0.06, hsv(f.hue - 15.0 * jf, 0.55, 1.0), 0.6 * env);
                }
            }
            (Tier::Shout, _) => {
                let k = f.k;
                for j in 0..3 {
                    let jf = j as f32;
                    let ac = a - inner_delay(0.06) - jf * 0.1;
                    if ac < 0.0 {
                        continue;
                    }
                    let rr = (0.5 + 0.6 * k) * ac;
                    let env = (0.6 - 0.15 * jf) * k * (-ac / 0.3).exp_d();
                    r.blob(f.x0 + rr, 0.02, hsv(178.0 + 8.0 * jf, 0.45, 1.0), env);
                    r.blob(f.x0 - rr, 0.02, hsv(178.0 + 8.0 * jf, 0.45, 1.0), env);
                    if hash(c + jf, (a * 40.0).floor()) > 0.6 {
                        r.blob(f.x0 + rr * 0.6, 0.006, [1.0; 3], env);
                    }
                }
            }
        }
    }
}
