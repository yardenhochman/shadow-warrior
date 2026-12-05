//! Drawing helpers for the effect presets: a port of the simulator's `LedRig`
//! (`simulator/web/js/wled.js`) reduced to ONE column, because the brain renders one
//! compositor per strip. The sim loops `for c in 0..4`; here a preset draws only
//! the column it is rendering (`Rig::col`) and the column number only varies phases.
//!
//! Two buffers like the sim: `buf` is the ambient frame (`set` / `glow`), `add` the light of
//! the one-shot effects (`blob` / `band` / `add_px`) and `dim` what effects dim the ambient
//! by (`dim_all`). Fight frame = `buf * dim + add`; the shout frame is `buf` alone.
use crate::math::DetMath;

pub type Rgb = [f32; 3];

pub fn clamp01(x: f32) -> f32 {
    x.clamp(0.0, 1.0)
}
pub fn smooth(x: f32) -> f32 {
    let x = clamp01(x);
    x * x * (3.0 - 2.0 * x)
}
pub fn lerp(a: f32, b: f32, t: f32) -> f32 {
    a + (b - a) * t
}
pub fn fract(x: f32) -> f32 {
    x - x.floor()
}
/// Deterministic noise 0..1 (the sim's `hash`), evaluated in f64 like JS.
pub fn hash(a: f32, b: f32) -> f32 {
    let x = (f64::from(a) * 127.1 + f64::from(b) * 311.7).sin_d() * 43758.5453;
    (x - x.floor()) as f32
}
/// Stateless particle: phase 0..1 of particle `k` of column `c` at time `t`.
pub fn phase(t: f32, c: f32, k: f32, rate: f32) -> f32 {
    fract(t * rate * (0.7 + 0.6 * hash(c + 3.0, k)) + hash(k, c))
}
pub fn scale(c: Rgb, k: f32) -> Rgb {
    [c[0] * k, c[1] * k, c[2] * k]
}
/// HSV (degrees, 0..1, 0..1) to RGB 0..1.
pub fn hsv(h: f32, s: f32, v: f32) -> Rgb {
    let h = h.rem_euclid(360.0);
    let f = |n: f32| {
        let k = (n + h / 60.0) % 6.0;
        v - v * s * k.min(4.0 - k).min(1.0).max(0.0)
    };
    [f(5.0), f(3.0), f(1.0)]
}
/// `0xRRGGBB` to RGB 0..1 (const, for palettes).
pub const fn hx(v: u32) -> Rgb {
    [((v >> 16) & 255) as f32 / 255.0, ((v >> 8) & 255) as f32 / 255.0, (v & 255) as f32 / 255.0]
}
/// Piecewise-linear palette lookup, `x` clamped to 0..1.
pub fn pal(stops: &[Rgb], x: f32) -> Rgb {
    let x = clamp01(x) * (stops.len() - 1) as f32;
    let i = (x.floor() as usize).min(stops.len() - 2);
    let t = x - i as f32;
    let (a, b) = (stops[i], stops[i + 1]);
    [lerp(a[0], b[0], t), lerp(a[1], b[1], t), lerp(a[2], b[2], t)]
}

/// Punch tiers, as the sim: jab < 45 <= hook < 75 <= heavy; `Shout` is the fight shout ripple.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Tier {
    Jab,
    Hook,
    Heavy,
    Shout,
}

/// One live effect instance (the sim's fx object).
#[derive(Clone, Debug)]
pub struct Fx {
    pub tier: Tier,
    /// Index into the preset's kind table for the tier (0 for shout).
    pub kind: usize,
    pub hue: f32,
    /// Impact height 0..1 of the column.
    pub x0: f32,
    pub seed: f32,
    /// Column a jab is drawn on.
    pub col: usize,
    /// +1 / -1: which way a hook travels across the columns.
    pub dir: f32,
    /// Shout strength 0..1.
    pub k: f32,
    pub t0: f32,
    pub dur: f32,
    /// Escalation 0..1 of a heavy (combo depth and rage); only the heavy signatures read it.
    pub esc: f32,
    /// A heavy signature (`signatures.rs`, `led.heavy_signatures`), drawn instead of the preset's own table.
    pub sig: bool,
}

pub struct Rig {
    pub n: usize,
    pub col: usize,
    pub cols: usize,
    /// Column nearer the bag than the outer ones (sim: columns 1 and 2 of 4).
    pub inner: bool,
    /// Column number as a float (hash variation).
    pub cf: f32,
    pub buf: Vec<Rgb>,
    add: Vec<Rgb>,
    dim: Vec<f32>,
    pub now: f32,
    pub rage: f32,
    pub stage_kick: f32,
    pub w_stage: i32,
    /// (time, strength) of shouts in SHOUT mode.
    pub shout_waves: Vec<(f32, f32)>,
    pub fx: Vec<Fx>,
}

impl Rig {
    pub fn new(n: usize, col: usize, cols: usize, bag_distance: f32) -> Self {
        Rig {
            n,
            col,
            cols: cols.max(1),
            inner: bag_distance <= 0.5,
            cf: col as f32,
            buf: vec![[0.0; 3]; n],
            add: vec![[0.0; 3]; n],
            dim: vec![1.0; n],
            now: 0.0,
            rage: 0.0,
            stage_kick: 0.0,
            w_stage: 0,
            shout_waves: Vec::new(),
            fx: Vec::new(),
        }
    }

    pub fn clear_all(&mut self) {
        self.buf.iter_mut().for_each(|p| *p = [0.0; 3]);
    }
    pub fn clear_fx(&mut self) {
        self.add.iter_mut().for_each(|p| *p = [0.0; 3]);
        self.dim.iter_mut().for_each(|d| *d = 1.0);
    }
    /// Position of this column when sweeping in direction `dir` (the sim's `order[j]`).
    pub fn order(&self, dir: f32) -> usize {
        if dir > 0.0 {
            self.col
        } else {
            self.cols - 1 - self.col
        }
    }
    pub fn x(&self, i: usize) -> f32 {
        (i as f32 + 0.5) / self.n as f32
    }

    /// Replace the whole ambient frame; `f(x, i)` with x = (i+0.5)/n.
    pub fn fill(&mut self, mut f: impl FnMut(f32, usize) -> Rgb) {
        let n = self.n as f32;
        for i in 0..self.n {
            self.buf[i] = f((i as f32 + 0.5) / n, i);
        }
    }

    fn range(&self, lo: f32, hi: f32) -> (usize, usize) {
        let n = self.n as f32;
        let a = (lo * n).floor().max(0.0);
        let b = (hi * n).ceil().min(n - 1.0);
        if b < a {
            (1, 0)
        } else {
            (a as usize, b as usize)
        }
    }

    /// Soft dot added to the ambient frame.
    pub fn glow(&mut self, xc: f32, w: f32, rgb: Rgb, k: f32) {
        if k <= 0.002 {
            return;
        }
        let (lo, hi) = self.range(xc - 2.2 * w, xc + 2.2 * w);
        for i in lo..=hi {
            let d = (self.x(i) - xc) / w;
            let e = k * (-d * d).exp_d();
            let p = &mut self.buf[i];
            p[0] += rgb[0] * e;
            p[1] += rgb[1] * e;
            p[2] += rgb[2] * e;
        }
    }
    pub fn glow_band(&mut self, x0: f32, x1: f32, rgb: Rgb, k: f32) {
        self.glow_band_s(x0, x1, rgb, k, 0.02);
    }
    pub fn glow_band_s(&mut self, x0: f32, x1: f32, rgb: Rgb, k: f32, soft: f32) {
        let (lo, hi) = self.range(x0 - soft, x1 + soft);
        for i in lo..=hi {
            let x = self.x(i);
            let e = k * smooth((x - x0 + soft) / (2.0 * soft)).min(smooth((x1 + soft - x) / (2.0 * soft)));
            let p = &mut self.buf[i];
            p[0] += rgb[0] * e;
            p[1] += rgb[1] * e;
            p[2] += rgb[2] * e;
        }
    }

    /// Light added to the ambient frame on LED `i` (dimmed by the effects like the ambient).
    pub fn amb_add(&mut self, i: usize, rgb: Rgb, k: f32) {
        let p = &mut self.buf[i];
        p[0] += rgb[0] * k;
        p[1] += rgb[1] * k;
        p[2] += rgb[2] * k;
    }

    /// Effect light on LED `i`.
    pub fn add_px(&mut self, i: usize, rgb: Rgb, k: f32) {
        if k <= 0.002 {
            return;
        }
        let a = &mut self.add[i];
        a[0] += rgb[0].max(0.0) * k;
        a[1] += rgb[1].max(0.0) * k;
        a[2] += rgb[2].max(0.0) * k;
    }
    /// Soft dot of effect light.
    pub fn blob(&mut self, xc: f32, w: f32, rgb: Rgb, k: f32) {
        let (lo, hi) = self.range(xc - 2.2 * w, xc + 2.2 * w);
        for i in lo..=hi {
            let d = (self.x(i) - xc) / w;
            self.add_px(i, rgb, k * (-d * d).exp_d());
        }
    }
    pub fn band(&mut self, x0: f32, x1: f32, rgb: Rgb, k: f32) {
        self.band_s(x0, x1, rgb, k, 0.02);
    }
    /// Flat band x0..x1 with soft edges.
    pub fn band_s(&mut self, x0: f32, x1: f32, rgb: Rgb, k: f32, soft: f32) {
        let (lo, hi) = self.range(x0 - soft, x1 + soft);
        for i in lo..=hi {
            let x = self.x(i);
            let e = smooth((x - x0 + soft) / (2.0 * soft)).min(smooth((x1 + soft - x) / (2.0 * soft)));
            self.add_px(i, rgb, k * e);
        }
    }
    /// Effect light on LED `i` so far.
    pub fn added(&self, i: usize) -> Rgb {
        self.add[i]
    }
    /// How much of the ambient LED `i` keeps (1 = all).
    pub fn dim(&self, i: usize) -> f32 {
        self.dim[i]
    }
    pub fn dim_all(&mut self, k: f32) {
        self.dim.iter_mut().for_each(|d| *d = d.min(k));
    }

    // ---- retro blocks: NB chunky blocks with a dark gap ----
    pub const NB: i32 = 12;
    pub fn block(&mut self, b: i32, rgb: Rgb, k: f32) {
        if !(0..Self::NB).contains(&b) {
            return;
        }
        let nb = Self::NB as f32;
        self.band_s(b as f32 / nb + 0.012, (b + 1) as f32 / nb - 0.012, rgb, k, 0.002);
    }
    pub fn fill_blocks(&mut self, mut f: impl FnMut(i32, f32) -> Rgb) {
        let nb = Self::NB as f32;
        let n = self.n as f32;
        for i in 0..self.n {
            let x = (i as f32 + 0.5) / n;
            let b = (x * nb).floor() as i32;
            let in_gap = (x * nb - (x * nb).round()).abs() < 0.13;
            self.buf[i] = if in_gap { [0.0; 3] } else { f(b, x) };
        }
    }

    /// Compose the frame: `buf * dim + add`, not clamped. `with_fx = false` returns `buf` alone.
    pub fn compose(&self, out: &mut [[f32; 3]], with_fx: bool) {
        for (i, o) in out.iter_mut().enumerate() {
            let (b, a, d) = (self.buf[i], self.add[i], self.dim[i]);
            *o = if with_fx {
                [b[0] * d + a[0], b[1] * d + a[1], b[2] * d + a[2]]
            } else {
                b
            };
        }
    }
}
