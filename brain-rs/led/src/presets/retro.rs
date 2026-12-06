//! Retro arcade: chunky 8-bit pixel blocks (12 per column), scanline sweeps, a power-up meter.
//! Port of `PRESETS.retro` (presets.js).
use crate::math::DetMath;
use super::rig::{fract, hsv, smooth, Fx, Rig, Tier};
use super::{kd, KindDef, Look};

pub struct Retro;

const NB: f32 = Rig::NB as f32;
const JAB: [KindDef; 2] = [kd("Pixel", 0.0, false, 0.3), kd("Coin hop", 0.0, false, 0.4)];
const HOOK: [KindDef; 2] = [kd("Block runner", 0.0, false, 0.55), kd("Combo stack", 0.0, false, 0.55)];
const HEAVY: [KindDef; 3] =
    [kd("K.O. FLASH", 52.0, false, 1.0), kd("PIXEL BLAST", 0.0, true, 1.2), kd("FIREBALL", 22.0, true, 1.2)];
const SHOUT: [KindDef; 1] = [kd("8-bit ping", 174.0, false, 1.0)];

impl Look for Retro {

    fn fight(&self, r: &mut Rig, t: f32) {
        let rg = r.rage;
        let c = r.cf;
        let scan = fract(t * 0.8) * NB;
        r.fill_blocks(|b, _| {
            let bf = b as f32;
            let h = (0.12 + 0.75 * rg * (0.55 + 0.45 * (t * (3.0 + 3.0 * c) + c * 2.0).sin_d())) * NB;
            let s = (1.0 - (bf - scan).abs()).max(0.0) * 0.12;
            if bf < h {
                let hue = if bf > 0.75 * NB {
                    0.0
                } else if bf > 0.5 * NB {
                    52.0
                } else {
                    112.0
                };
                hsv(hue, 0.95, (0.25 + 0.45 * rg) * if bf + 1.0 > h { fract(h) + 0.3 } else { 1.0 } + s)
            } else {
                [s * 0.3, s * 0.3, s * 0.5]
            }
        });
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
        &[0.0, 52.0, 112.0, 232.0, 300.0]
    }

    fn fx(&self, r: &mut Rig, f: &Fx, a: f32) {
        let inner = r.inner;
        let inner_delay = |slow: f32| if inner { 0.0 } else { slow };
        let col = r.col as i32;
        let b0 = (f.x0 * NB).floor() as i32;
        match (f.tier, f.kind) {
            (Tier::Jab, 0) => r.block(b0, hsv(f.hue, 0.9, 1.0), if a < 0.2 { 0.9 } else { 0.0 }),
            (Tier::Jab, _) => r.block(b0 + ((a / 0.1).floor() as i32).min(2), hsv(52.0, 0.85, 1.0), 0.9),
            (Tier::Hook, 0) => {
                let pos = r.order(f.dir) as i32;
                let j = ((a / 0.1).floor() as i32).min(r.cols as i32 - 1);
                if j == pos {
                    r.block(b0, hsv(f.hue, 0.9, 1.0), 0.9);
                } else if j == pos + 1 {
                    r.block(b0, hsv(f.hue, 0.9, 1.0), 0.3);
                }
            }
            (Tier::Hook, _) => {
                if inner {
                    let n = (1 + (a / 0.08).floor() as i32).min(3);
                    for k in 0..n {
                        r.block(b0 + k - 1, hsv(f.hue + 30.0 * k as f32, 0.9, 1.0), if a < 0.4 { 0.85 } else { 0.0 });
                    }
                }
            }
            (Tier::Heavy, 0) => {
                let k = (a / 0.12).floor() as i32;
                r.dim_all(if k < 5 { 0.05 } else { 0.05 + 0.95 * smooth((a - 0.6) / 0.4) });
                if k < 5 && a - k as f32 * 0.12 < 0.07 {
                    let hue = [f.hue, 0.0, 300.0, 232.0, 112.0][k as usize];
                    for b in 0..Rig::NB {
                        if (b + col + k) % 2 == 1 {
                            r.block(b, hsv(hue, 0.85, 1.0), 0.85);
                        }
                    }
                }
            }
            (Tier::Heavy, 1) => {
                let bt = 0.15;
                if a < bt {
                    r.dim_all(0.0);
                    if inner {
                        r.block(b0, [1.0; 3], 0.6);
                    }
                    return;
                }
                let ab = a - bt;
                let rr = (ab * 16.0).floor() as i32;
                let env = (-ab / 0.5).exp_d();
                r.dim_all(0.2 + 0.8 * smooth(ab / 0.9));
                for s in [1i32, -1] {
                    r.block(b0 + s * rr, hsv(f.hue + 50.0 * rr as f32, 0.9, 1.0), 0.9 * env);
                    r.block(b0 + s * (rr - 1), hsv(f.hue + 50.0 * rr as f32 + 30.0, 0.9, 1.0), 0.35 * env);
                }
            }
            (Tier::Heavy, _) => {
                r.dim_all(0.3 + 0.7 * smooth(a / f.dur));
                let at = a - inner_delay(0.1);
                if at < 0.0 {
                    return;
                }
                let b = (f.x0 * NB + at * 14.0).floor() as i32;
                let env = (-at / 0.6).exp_d();
                r.block(b, hsv(f.hue + 25.0, 0.6, 1.0), 0.95 * env);
                r.block(b - 1, hsv(f.hue, 0.95, 1.0), 0.6 * env);
                r.block(b - 2, hsv(f.hue - 15.0, 1.0, 1.0), 0.25 * env);
            }
            (Tier::Shout, _) => {
                let k = f.k;
                let rr = (a * 12.0 * (0.6 + 0.5 * k)).floor() as i32;
                let env = 0.75 * k * (1.0 - a / f.dur);
                let sb = (f.x0 * NB).floor() as i32;
                r.block(sb + rr, hsv(174.0, 0.6, 1.0), env);
                r.block(sb - rr, hsv(174.0, 0.6, 1.0), env);
            }
        }
    }
}
