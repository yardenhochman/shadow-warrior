//! Storm: rain and lightning, a dark sky that gets wilder the harder you hit.
//! Port of `PRESETS.storm` (presets.js).
use crate::math::DetMath;
use super::rig::{fract, hash, hsv, hx, pal, phase, scale, smooth, Fx, Rgb, Rig, Tier};
use super::{kd, kicks, warm_base, KindDef, Look};

pub struct Storm;

const CLOUD_STOPS: [Rgb; 5] = [hx(0x000000), hx(0x05060f), hx(0x0e1430), hx(0x1c2450), hx(0x34407a)];
pub(super) fn cloud(x: f32) -> Rgb {
    pal(&CLOUD_STOPS, x)
}

const JAB: [KindDef; 2] = [kd("Raindrop streak", 0.0, false, 0.4), kd("Static spark", 0.0, false, 0.3)];
const HOOK: [KindDef; 2] = [kd("Gust", 0.0, false, 0.55), kd("Rumble", 0.0, false, 0.6)];
const HEAVY: [KindDef; 3] =
    [kd("LIGHTNING", 52.0, true, 1.0), kd("THUNDERCLAP", 240.0, false, 1.2), kd("HAIL", 210.0, false, 1.4)];
const SHOUT: [KindDef; 1] = [kd("Wind call", 170.0, false, 1.1)];
/// Order the columns are struck by a LIGHTNING heavy (the sim: 1, 3, 0, 2 at 0 / .09 / .18 / .3 s).
const STRIKE_ORDER: [usize; 5] = [1, 3, 0, 2, 4];
const STRIKE_AT: [f32; 5] = [0.0, 0.09, 0.18, 0.3, 0.4];

impl Look for Storm {
    fn shout(&self, r: &mut Rig, t: f32, energy: f32) {
        let (e, stage) = warm_base(r, energy);
        let (c, sk) = (r.cf, r.stage_kick);
        let fl = if stage >= 2 && hash((t * 5.0).floor(), 3.0) > 0.75 { 1.0 - fract(t * 5.0) } else { 0.0 };
        r.fill(|x, _| {
            if x < e {
                let rel = x / e.max(0.01);
                let churn = 0.5 + 0.5 * (x * 14.0 - t * (1.0 + 2.0 * e) + c * 2.0).sin_d() * (x * 5.0 + t * 0.7).sin_d();
                let col = cloud(0.45 + 0.4 * rel + 0.15 * churn + 0.3 * sk);
                return [col[0] + 0.5 * fl * rel, col[1] + 0.5 * fl * rel, col[2] + 0.6 * fl * rel];
            }
            if x < e + 0.012 {
                return hsv(235.0, 0.45, 0.8 + 0.2 * (t * 12.0).sin_d());
            }
            scale(cloud(0.4), 0.25 * (1.0 - (x - e) * 3.0).max(0.0))
        });
        for k in 0..[2, 4, 7, 10][stage] {
            let ph = phase(t, c, k as f32, 0.6 + 0.5 * e);
            r.glow(1.0 - ph * (1.0 - e), 0.011, hsv(222.0, 0.3, 1.0), 0.4 + 0.3 * e);
        }
        if stage >= 3 && hash(c, (t * 9.0).floor()) > 0.7 {
            for i in 0..r.n {
                let x = r.x(i);
                if (x - e).abs() < 0.08 && hash(c + i as f32, (t * 30.0).floor()) > 0.4 {
                    r.glow(x, 0.006, hsv(50.0, 0.25, 1.0), 0.8);
                }
            }
        }
        kicks(r, e, hsv(230.0, 0.3, 1.0), 0.035);
    }

    fn fight(&self, r: &mut Rig, t: f32) {
        let rg = r.rage;
        let c = r.cf;
        let rate = 1.0 + 6.0 * rg;
        let flash = if hash((t * rate).floor(), 11.0) > 0.9 - 0.1 * rg { (0.15 + 0.35 * rg) * (1.0 - fract(t * rate)) } else { 0.0 };
        r.fill(|x, _| {
            let cl = cloud((0.3 + (0.3 + 0.4 * rg) * x * x).min(1.0));
            let m = 0.6 + 0.6 * rg;
            [cl[0] * m + flash * x * 0.8, cl[1] * m + flash * x * 0.85, cl[2] * m + flash * x]
        });
        for k in 0..(3 + (9.0 * rg).round() as i32) {
            let ph = phase(t, c, k as f32, 0.7 + 0.8 * rg);
            r.glow(1.0 - ph, 0.01, hsv(222.0, 0.3, 1.0), 0.3 + 0.3 * rg);
            r.glow(1.0 - ph + 0.03, 0.02, hsv(228.0, 0.6, 1.0), 0.1);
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
        &[48.0, 232.0, 262.0, 290.0, 40.0]
    }

    fn fx(&self, r: &mut Rig, f: &Fx, a: f32) {
        let c = r.cf;
        let inner = r.inner;
        let inner_delay = |slow: f32| if inner { 0.0 } else { slow };
        match (f.tier, f.kind) {
            (Tier::Jab, 0) => {
                let x = f.x0 - 1.2 * a;
                let k = 1.0 - a / f.dur;
                r.blob(x, 0.018, hsv(f.hue, 0.5, 1.0), 0.9 * k);
                r.blob(x + 0.04, 0.03, hsv(f.hue, 0.8, 1.0), 0.3 * k);
            }
            (Tier::Jab, _) => {
                if (a * 50.0).floor() as i32 % 2 != 0 {
                    return;
                }
                r.blob(
                    f.x0 + 0.03 * (hash(f.seed, (a * 50.0).floor()) - 0.5),
                    0.02,
                    hsv(f.hue, 0.4, 1.0),
                    0.95 * (1.0 - a / f.dur),
                );
            }
            (Tier::Hook, 0) => {
                let j = r.order(f.dir) as f32;
                let ac = a - j * 0.045;
                if ac < 0.0 {
                    return;
                }
                let env = if ac < 0.02 { ac / 0.02 } else { (-(ac - 0.02) / 0.1).exp_d() };
                let x = f.x0 + 0.08 * j - 0.1;
                r.band_s(x - 0.1, x + 0.1, hsv(f.hue, 0.55, 1.0), 0.55 * env, 0.06);
            }
            (Tier::Hook, _) => {
                let env = (-a / 0.2).exp_d() * (0.6 + 0.4 * (a * 55.0 + c).sin_d());
                r.band_s(f.x0 - 0.2, f.x0 + 0.2, hsv(f.hue, 0.7, 1.0), 0.4 * env, 0.08);
            }
            (Tier::Heavy, 0) => {
                r.dim_all(0.2 + 0.8 * smooth(a / f.dur));
                let order: Vec<usize> = STRIKE_ORDER.iter().copied().filter(|&c| c < r.cols).collect();
                let Some(rank) = order.iter().position(|&c| c == r.col) else {
                    return;
                };
                let a_s = a - STRIKE_AT[rank];
                if a_s < 0.0 {
                    return;
                }
                let env = if a_s < 0.05 { 1.0 } else { (-(a_s - 0.05) / 0.07).exp_d() };
                let fl = if a_s > 0.025 && a_s < 0.04 { 0.3 } else { 1.0 };
                for i in 0..r.n {
                    let x = r.x(i);
                    let blk = (x * 18.0).floor();
                    let h = hash(f.seed + c, blk);
                    if h < 0.2 {
                        continue;
                    }
                    let hot = h > 0.75;
                    r.add_px(i, hsv(if hot { f.hue } else { 235.0 }, if hot { 0.4 } else { 0.55 }, 1.0), 0.95 * env * fl * (0.4 + 0.6 * h));
                }
            }
            (Tier::Heavy, 1) => {
                let b = 0.18;
                if a < b {
                    r.dim_all(0.0);
                    return;
                }
                let ab = a - b;
                r.dim_all(0.1 + 0.9 * smooth((ab - 0.15) / 0.9));
                r.band_s(0.0, 1.0, hsv(f.hue, 0.12, 1.0), 0.85 * (-ab / 0.06).exp_d(), 0.01);
                r.band_s(0.0, 1.0, hsv(f.hue + 25.0, 0.7, 1.0), 0.25 * (-ab / 0.4).exp_d() * (0.6 + 0.4 * (ab * 40.0 + c).sin_d()), 0.05);
            }
            (Tier::Heavy, _) => {
                r.dim_all(0.4 + 0.6 * smooth(a / f.dur));
                for k in 0..9 {
                    let kf = k as f32;
                    let t0 = 0.6 * hash(c, kf);
                    if a < t0 {
                        continue;
                    }
                    let at = a - t0;
                    let x0 = 0.6 + 0.4 * hash(kf, c);
                    let mut x = x0 - 2.4 * at * at;
                    if x < 0.02 {
                        let bounce = at - (x0 / 2.4).sqrt();
                        x = 0.02 + (0.35 * bounce - 1.5 * bounce * bounce).max(0.0);
                    }
                    r.blob(x, 0.012, [0.9, 0.95, 1.0], 0.9 * (1.0 - a / f.dur));
                }
            }
            (Tier::Shout, _) => {
                let k = f.k;
                for j in 0..2 {
                    let jf = j as f32;
                    let ac = a - inner_delay(0.06) - jf * 0.13;
                    if ac < 0.0 {
                        continue;
                    }
                    let rr = (0.55 + 0.6 * k) * ac;
                    let env = (0.6 - 0.2 * jf) * k * (-ac / 0.33).exp_d();
                    r.blob(f.x0 + rr, 0.022, hsv(170.0 + 10.0 * jf, 0.55, 1.0), env);
                    r.blob(f.x0 - rr, 0.022, hsv(170.0 + 10.0 * jf, 0.55, 1.0), env);
                }
                for q in 0..3 {
                    r.blob(fract(hash(c, q as f32) + a * 1.2), 0.01, hsv(185.0, 0.3, 1.0), 0.4 * k * (1.0 - a / f.dur));
                }
            }
        }
    }
}
