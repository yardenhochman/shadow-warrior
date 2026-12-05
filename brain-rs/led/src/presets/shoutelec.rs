//! SHOUT build-up driven by the fill (Yarden 5.12: "while the bar fills there are flicker effects that gradually get
//! slower, at some stage electricity"): two layers drawn by `PresetLayer::shout_look_pass` on the finished fill, each
//! behind its own 0..1 strength (`led.shout_flicker`, `led.shout_electric`; docs/LEDS.md "SHOUT build-up").
//!
//! * **flicker**: the filled bar dips in brightness at a rate that follows the fill. With `led.shout_flicker_dir` 1
//!   (default) it starts as a fast, nervous, irregular flicker (~6.5 dips a second, shallow) and slows into big heavy
//!   pulses near the top (~1.1 a second: a white slam, a long sag, a quick rise back); -1 flips it (slow at first, fast
//!   at the top), 0 keeps a steady middle rate. The rate is interpolated on a log scale and the shape follows the rate.
//!   Every dip is a smooth curve over at least [`DIP_MIN`] (0.13 s, 4 frames at 30 fps), never below [`FLOOR`] of the steady level.
//! * **electric**: from [`ELEC_FROM`] of the fill, short jagged arcs strike in the preset's accent colours: they reach
//!   from up to a third of the strip inside the bar to well above the fill line, re-strike and jump a few LEDs every
//!   [`SLOT`] (70 ms, so 2+ frames on or off at 30 fps), plus single-LED crackle pops near the line. More often, longer
//!   and higher the fuller the bar. After the 17.11 simulator's WARMING tension stage (commit 5719228, `renderWarming`:
//!   hash-jagged arcs from `e - 0.35` to `e + 0.06` that flickered at 60 Hz), with readable on/off timing for real LEDs.
//!
//! Time-based only (phase and spawn accumulators driven by `dt`), integer hash noise and its own LCG, so the wasm build
//! and the brain draw the same bytes and the look does not depend on the frame rate. Both strengths 0 = untouched frame.
use super::rig::hsv;
use crate::math::DetMath;

/// The flicker never dims the fill below this share of its steady level.
pub const FLOOR: f32 = 0.3;
/// Nor an LED below this brightest channel (unless it was dimmer already): about the lowest level the real strip still
/// shows lit after the bridge's gamma and bus brightness (`stage_tests::strip_duty`).
pub const ABS_FLOOR: f32 = 0.3;
/// Flicker rates (dips per second) at the nervous and the heavy end.
pub const FAST_HZ: f32 = 6.5;
pub const SLOW_HZ: f32 = 1.1;
/// The shortest nervous dip (seconds): 4 frames at 30 fps, so a dip is never one dark frame.
pub const DIP_MIN: f32 = 0.13;
/// The fill level the electricity starts at.
pub const ELEC_FROM: f32 = 0.45;
/// Arcs re-strike and jump in slots of this length (seconds): 2+ frames at 30 fps, so no strike is a single frame.
pub const SLOT: f32 = 0.07;
const MAX_ZAPS: usize = 6;
const MAX_POPS: usize = 12;

struct Zap {
    t0: f32,
    life: f32,
    /// Lowest LED and length at the strike (LEDs, relative to the fill line at the strike).
    lo: f32,
    len: f32,
    seed: u32,
    hue: f32,
}

struct Pop {
    t0: f32,
    life: f32,
    at: f32,
    hue: f32,
}

pub struct ShoutElec {
    t: f32,
    seed: u32,
    rng: u32,
    /// Flicker cycles so far (integer part = cycle index).
    phase: f32,
    zap_acc: f32,
    pop_acc: f32,
    zaps: Vec<Zap>,
    pops: Vec<Pop>,
}

fn smooth(x: f32) -> f32 {
    let x = x.clamp(0.0, 1.0);
    x * x * (3.0 - 2.0 * x)
}

/// Integer hash noise 0..1.
fn hash01(a: u32, b: u32) -> f32 {
    let mut x = a.wrapping_mul(0x9E37_79B1) ^ b.wrapping_mul(0x85EB_CA6B).wrapping_add(0x165_667B1);
    x ^= x >> 15;
    x = x.wrapping_mul(0x2C1B_3C6D);
    x ^= x >> 12;
    x = x.wrapping_mul(0x297A_2D39);
    x ^= x >> 15;
    (x >> 8) as f32 / 16_777_216.0
}

/// Flicker rate (dips per second) at fill `level` for direction `dir` (1 = slows as it fills, -1 = speeds up).
pub fn flicker_hz(level: f32, dir: f32) -> f32 {
    let u = (dir.clamp(-1.0, 1.0) + 1.0) * 0.5;
    let (start, end) = (SLOW_HZ + (FAST_HZ - SLOW_HZ) * u, FAST_HZ + (SLOW_HZ - FAST_HZ) * u);
    start * (end / start).powf_d(level.clamp(0.0, 1.0))
}

/// Electric strength at fill `level`: 0 below [`ELEC_FROM`], 1 at full.
pub fn electric_k(level: f32) -> f32 {
    ((level - ELEC_FROM) / (1.0 - ELEC_FROM)).clamp(0.0, 1.0)
}

impl ShoutElec {
    pub fn new(seed: u32) -> Self {
        ShoutElec {
            t: 0.0,
            seed,
            rng: seed.wrapping_mul(747_796_405).wrapping_add(2_891_336_453),
            phase: 0.0,
            zap_acc: 0.0,
            pop_acc: 0.0,
            zaps: Vec::new(),
            pops: Vec::new(),
        }
    }

    fn rnd(&mut self) -> f32 {
        self.rng = self.rng.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
        (self.rng >> 8) as f32 / 16_777_216.0
    }

    /// The flicker's brightness multiplier (FLOOR..1) and white slam (0..) this frame, for `level` and strength `k`.
    fn flicker_mul(&self, level: f32, dir: f32, k: f32) -> (f32, f32) {
        let hz = flicker_hz(level, dir);
        // heaviness follows the rate: 0 at the fast end, 1 at the slow end
        let h = (libm::logf(FAST_HZ / hz) / libm::logf(FAST_HZ / SLOW_HZ)).clamp(0.0, 1.0);
        let cycle = self.phase as u32;
        let u = self.phase - cycle as f32;
        let r = hash01(cycle.wrapping_add(self.seed.wrapping_mul(193)), 7);
        let depth_r = hash01(cycle.wrapping_add(self.seed.wrapping_mul(193)), 11);
        // nervous: an irregular dip (a quarter of the cycles skip) over the first part of the cycle, at least DIP_MIN long
        let duty = (DIP_MIN * hz).clamp(0.55, 0.92);
        let nervous = if r < 0.25 || u >= duty { 0.0 } else { (0.6 + 0.4 * depth_r) * (0.5 - 0.5 * (u / duty * core::f32::consts::TAU).cos_d()) };
        // heavy: full at the slam, a long sag to the bottom, a quick rise back over the last 15 %
        let heavy = if u < 0.85 { smooth(u / 0.7) } else { smooth((1.0 - u) / 0.15) };
        let dip = nervous + (heavy - nervous) * h;
        // deeper the fuller the bar, then gone over the last 4 %: a full bar is the steady strong white
        let depth = (0.3 + 0.35 * level.clamp(0.0, 1.0)) * k * (1.0 - smooth((level - 0.96) / 0.04));
        let mul = (1.0 - depth * dip).max(FLOOR);
        let slam = 0.3 * h * k * (-u / 0.06).exp_d();
        (mul, slam)
    }

    /// Flicker the fill (before the sparks and arcs of `shoutfx`). `level` is the bar 0..1.
    pub fn flicker(&mut self, frame: &mut [[f32; 3]], level: f32, dt: f32, strength: f32, dir: f32) {
        let k = strength.clamp(0.0, 1.0);
        if k <= 0.0 {
            return;
        }
        self.phase += dt.max(0.0) * flicker_hz(level, dir);
        if self.phase > 1.0e6 {
            self.phase -= 1.0e6;
        }
        let edge = level.clamp(0.0, 1.0) * frame.len() as f32;
        if edge <= 0.0 {
            return;
        }
        let (mul, slam) = self.flicker_mul(level, dir, k);
        for (i, p) in frame.iter_mut().enumerate() {
            let cover = (edge - i as f32).clamp(0.0, 1.0);
            if cover <= 0.0 {
                break;
            }
            let lum = p[0].max(p[1]).max(p[2]);
            let mut g = 1.0 - (1.0 - mul) * cover;
            if lum > 0.0 {
                g = g.max((ABS_FLOOR / lum).min(1.0));
            }
            for c in p.iter_mut() {
                *c *= g;
                *c += (1.0 - *c) * slam * cover;
            }
        }
    }

    /// Arcs and crackle on top of everything, in the preset's `accents` (hues in degrees).
    pub fn electric(&mut self, frame: &mut [[f32; 3]], level: f32, dt: f32, strength: f32, accents: &[f32]) {
        let k = strength.clamp(0.0, 1.0);
        self.t += dt.max(0.0);
        let t = self.t;
        let n = frame.len();
        let e = electric_k(level);
        if k <= 0.0 || n == 0 || level <= 0.0 {
            self.zaps.clear();
            self.pops.clear();
            return;
        }
        let edge = level.clamp(0.0, 1.0) * n as f32;
        let hue_of = |x: f32| if accents.is_empty() { 220.0 } else { accents[((x * accents.len() as f32) as usize).min(accents.len() - 1)] };
        if e > 0.0 && level < 0.995 {
            // ---- spawn (not on a full bar: that is the steady strong white): accumulators, so the count per second is the same at any frame rate
            self.zap_acc += (1.5 + 9.0 * e.powf_d(1.3)) * k * dt.min(0.25);
            while self.zap_acc >= 1.0 {
                self.zap_acc -= 0.6 + 0.8 * self.rnd();
                if self.zaps.len() >= MAX_ZAPS {
                    continue;
                }
                let below = (0.06 + 0.27 * e) * n as f32; // reaches down to a third of the strip into the bar
                let above = (0.05 + 0.15 * e) * n as f32;
                let len = 6.0 + (10.0 + 30.0 * e) * self.rnd();
                let lo = -below + (below + above) * self.rnd() - len * 0.5;
                let life = SLOT * (2.0 + (self.rnd() * (1.0 + 3.0 * e)).floor()); // whole slots: the last strike is not cut to one frame
                let seed = (self.rnd() * 65536.0) as u32;
                let hue = hue_of(self.rnd());
                self.zaps.push(Zap { t0: t, life, lo, len, seed, hue });
            }
            self.pop_acc += (3.0 + 18.0 * e) * k * dt.min(0.25);
            while self.pop_acc >= 1.0 {
                self.pop_acc -= 0.6 + 0.8 * self.rnd();
                if self.pops.len() >= MAX_POPS {
                    continue;
                }
                let at = -(0.04 + 0.12 * e) * n as f32 * self.rnd() + (0.03 + 0.05 * e) * n as f32 * self.rnd();
                let life = SLOT * (1.0 + self.rnd());
                let hue = hue_of(self.rnd());
                self.pops.push(Pop { t0: t, life, at, hue });
            }
        }
        self.zaps.retain(|z| t - z.t0 < z.life);
        self.pops.retain(|p| t - p.t0 < p.life);

        // ---- draw: a lit LED takes the arc's colour (over, not added, so it reads inside a white bar too)
        let over = |frame: &mut [[f32; 3]], i: i32, c: [f32; 3], a: f32| {
            if i >= 0 && (i as usize) < n {
                let p = &mut frame[i as usize];
                for j in 0..3 {
                    p[j] += (c[j] - p[j]) * a.clamp(0.0, 1.0);
                }
            }
        };
        for z in &self.zaps {
            let age = t - z.t0;
            let slot = (age / SLOT) as u32;
            // re-strikes: the first slot always lit, later ones mostly, the whole arc fades over its life
            if slot > 0 && hash01(z.seed, slot.wrapping_mul(31)) < 0.3 {
                continue;
            }
            // one brightness per slot (a step down each re-strike, no fade inside a slot)
            let env = (1.0 - slot as f32 * SLOT / z.life).max(0.0).sqrt() * k;
            // each slot the arc jumps a few LEDs along the strip
            let jump = (hash01(z.seed ^ 0x5bd1, slot) - 0.5) * z.len * 0.6 * (slot.min(1) as f32);
            let lo = (edge + z.lo + jump).floor() as i32;
            let hi = lo + z.len as i32;
            let core = hsv(z.hue, 0.22, 1.0);
            let halo = hsv(z.hue, 0.85, 1.0);
            for i in lo..hi {
                // jagged: pairs of LEDs on or off by hash, a new pattern each slot
                let h = hash01(z.seed.wrapping_add(slot.wrapping_mul(1013)), ((i - lo) / 2) as u32);
                if h > 0.42 {
                    over(frame, i, core, 0.95 * env);
                } else if h > 0.25 {
                    over(frame, i, halo, 0.7 * env);
                } else if (i as f32) < edge && (i as usize) < n {
                    // gaps inside a bright bar dim, so the arc reads against a white fill (never below ABS_FLOOR: lit on the strip)
                    let p = &mut frame[i as usize];
                    let lum = p[0].max(p[1]).max(p[2]);
                    if lum > 0.6 {
                        let g = (1.0 - 0.45 * env).max(ABS_FLOOR / lum);
                        for c in p.iter_mut() {
                            *c *= g;
                        }
                    }
                }
            }
        }
        for p in &self.pops {
            let a = 1.0; // steady for its whole life: a pop is a held point, not a one-frame blink
            let i = (edge + p.at).round() as i32;
            over(frame, i, hsv(p.hue, 0.2, 1.0), a * k);
            over(frame, i + 1, hsv(p.hue, 0.8, 1.0), 0.5 * a * k);
        }
    }
}
