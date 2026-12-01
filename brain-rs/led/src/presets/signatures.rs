//! The six heavy-punch "signatures" of the simulator's proposal preset (`simulator/web/js/hitfx.js`
//! `SIGNATURES.heavy`, drawn by `wled.js` `fx_thunder` .. `fx_nova`): THUNDER, GOLD RUSH, SHATTER,
//! STROBE, SPLIT, SUPERNOVA. Behind `led.heavy_signatures` (off by default, docs/LEDS.md): on, every
//! heavy punch (power >= 75) draws one of them, picked like the sim (never the same twice in a row,
//! the big ones more often deep in a combo), in every preset ([`PresetLayer`](super::PresetLayer))
//! and in the classic fight ([`SignatureLayer`]).
//!
//! The sim draws four columns in one call; here each strip draws only its own column, so every
//! random choice is a pure function of the punch (its seed): which columns THUNDER strikes, the
//! GOLD RUSH sparks and the SHATTER shards of each column. Nothing is allocated per frame.
use super::layer::{pick_kind, safe_hue, Rng};
use super::rig::{hash, hsv, smooth, Fx, Rgb, Rig, Tier};
use super::{kd, KindDef};
use crate::layer::{Ctx, Layer};
use crate::math::DetMath;
use crate::px::Px;

/// The sim's table (hue, big) with `wled.js` `HEAVY_DUR` as the length.
pub const KINDS: [KindDef; 6] = [
    kd("THUNDER", 228.0, true, 0.95),
    kd("GOLD RUSH", 44.0, false, 1.5),
    kd("SHATTER", 350.0, true, 1.1),
    kd("STROBE", 300.0, false, 0.95),
    kd("SPLIT", 100.0, false, 1.0),
    kd("SUPERNOVA", 28.0, true, 1.35),
];
const THUNDER: usize = 0;
const GOLD: usize = 1;
const SHATTER: usize = 2;
const STROBE: usize = 3;
const SPLIT: usize = 4;

/// Times of THUNDER's strikes after the punch (seconds).
const STRIKE_AT: [f32; 5] = [0.0, 0.08, 0.19, 0.31, 0.46];
const STROBE_HUES: [f32; 5] = [300.0, 48.0, 355.0, 265.0, 20.0];

/// The middle column(s): one for an odd count, the two that tie for an even one.
fn centre(cols: usize) -> (usize, usize) {
    ((cols - 1) / 2, cols / 2)
}

/// THUNDER's strikes, (column, seed): 3 to 5 by escalation, the first on a middle column, never
/// the same column twice in a row.
fn strikes(f: &Fx, cols: usize) -> ([(usize, f32); 5], usize) {
    let mut rng = Rng::seeded(u64::from(f.seed.to_bits()), 0x7417);
    let k = 3 + (2.0 * f.esc).round() as usize;
    let (lo, hi) = centre(cols);
    let mut out = [(0, 0.0); 5];
    out[0].0 = if rng.next_f32() < 0.5 { lo } else { hi };
    let mut j = 1;
    while j < k {
        let c = ((rng.next_f32() * cols as f32) as usize).min(cols - 1);
        if cols < 2 || c != out[j - 1].0 {
            out[j].0 = c;
            j += 1;
        }
    }
    for s in out.iter_mut().take(k) {
        s.1 = rng.next_f32() * 1000.0;
    }
    (out, k)
}

/// Is this column the one a strike on column `c` spills its arc to (the outer neighbour)?
fn spills_to(c: usize, cols: usize, me: usize) -> bool {
    if c == 0 || c + 1 >= cols {
        return false;
    }
    let (two_c, n) = (2 * c + 1, cols);
    (two_c <= n && me + 1 == c) || (two_c >= n && me == c + 1)
}

/// Draw signature `f` (kind = index into [`KINDS`]) at age `a` on the rig's column.
pub(crate) fn draw(r: &mut Rig, f: &Fx, a: f32) {
    wave(r, f, a);
    match f.kind {
        THUNDER => thunder(r, f, a),
        GOLD => gold(r, f, a),
        SHATTER => shatter(r, f, a),
        STROBE => strobe(r, f, a),
        SPLIT => split(r, f, a),
        _ => nova(r, f, a),
    }
}

/// The sim's punch shockwave (`waveAt`) under a heavy signature: tinted with its hue, at 0.55 of a
/// plain wave, travelling up from the floor, inner columns first.
fn wave(r: &mut Rig, f: &Fx, a: f32) {
    let age = a - if r.inner { 0.0 } else { 0.07 };
    if age < 0.0 {
        return;
    }
    let p = f.k * f.k * 1.3 * 0.55;
    let front = age * (1.2 + p * 2.2);
    let width = 0.06 + p * 0.16;
    if front - 3.0 * width > 1.0 {
        return;
    }
    let tc = hsv(f.hue, 0.75, 1.0);
    let rgb = [0.5 + 0.5 * tc[0], 0.375 + 0.5 * tc[1], 0.225 + 0.5 * tc[2]];
    let fade = p * (-age * 1.6).exp_d();
    for i in 0..r.n {
        let d = front - i as f32 / r.n as f32;
        if (0.0..width * 3.0).contains(&d) {
            r.amb_add(i, rgb, fade * (-d / width).exp_d());
        }
    }
}

/// Escalation: deep in a combo the heavy leaves its colour hanging on the column tops.
fn crown(r: &mut Rig, f: &Fx, a: f32) {
    let e = f.esc;
    if e < 0.45 {
        return;
    }
    let k = (e - 0.35) * 0.55 * smooth(a / 0.15) * (1.0 - smooth((a - f.dur * 0.6) / (f.dur * 0.4)));
    r.band(0.84, 1.0, hsv(f.hue, 0.85, 1.0), k * (0.7 + 0.3 * (a * 22.0 + r.cf).sin_d()));
}

/// Lightning: bolts strike whole columns one after another; jagged segments, blue-white cores.
fn thunder(r: &mut Rig, f: &Fx, a: f32) {
    r.dim_all(0.3 + 0.7 * smooth(a / f.dur));
    r.band_s(0.0, 1.0, hsv(268.0, 0.9, 1.0), 0.1 * (-a / 0.45).exp_d(), 0.01);
    let (st, k) = strikes(f, r.cols);
    for (j, &(c, seed)) in st.iter().take(k).enumerate() {
        let s_age = a - STRIKE_AT[j];
        if s_age < 0.0 {
            continue;
        }
        let env = if s_age < 0.05 { 1.0 } else { (-(s_age - 0.05) / 0.06).exp_d() };
        if env < 0.01 {
            continue;
        }
        if c == r.col {
            // flicker: one re-strike 30 ms in
            let fl = if s_age > 0.025 && s_age < 0.04 { 0.35 } else { 1.0 };
            for i in 0..r.n {
                let blk = (r.x(i) * 14.0).floor();
                let h = hash(seed, blk);
                let gap = if hash(seed + 7.0, blk) < 0.18 { 0.15 } else { 1.0 };
                let sat = if h > 0.6 { 0.35 } else { 0.85 };
                r.add_px(i, hsv(214.0 + 50.0 * hash(seed, blk + 99.0), sat, 1.0), 0.95 * env * fl * gap * (0.4 + 0.6 * h));
            }
        }
        if s_age < 0.1 && spills_to(c, r.cols, r.col) {
            r.band(f.x0 - 0.1, f.x0 + 0.1, hsv(240.0, 0.6, 1.0), 0.35 * env); // the arc spills to the outer column
        }
    }
    crown(r, f, a);
}

/// Gold spark fountain from the impact height: sparks rise, slow, fall back and fade on the floor.
fn gold(r: &mut Rig, f: &Fx, a: f32) {
    r.dim_all(0.55 + 0.45 * smooth(a / f.dur));
    if a < 0.16 {
        r.blob(f.x0, 0.12, hsv(44.0, 0.55, 1.0), 0.85 * (-a / 0.06).exp_d());
    }
    const G: f32 = 2.3;
    let base = f.seed + 17.0 * r.cf;
    for j in 0..6 + (4.0 * f.esc).round() as i32 {
        let q = j as f32 * 3.0;
        let (v, hue, life) = (0.55 + 1.25 * hash(base, q), 36.0 + 14.0 * hash(base, q + 1.0), 0.9 + 0.6 * hash(base, q + 2.0));
        if a > life {
            continue;
        }
        let x = f.x0 + v * a - 0.5 * G * a * a;
        let left = 1.0 - a / life;
        let hit = x <= 0.02;
        let xc = x.max(0.015);
        let vel = v - G * a;
        let k = if hit { 0.45 } else { 0.85 } * left;
        r.blob(xc, 0.022, hsv(hue, 0.45 + 0.45 * (1.0 - left), 1.0), k);
        if !hit {
            let back = if vel > 0.0 { 0.04 } else if vel < 0.0 { -0.04 } else { 0.0 };
            r.blob(xc - back, 0.03, hsv(hue - 12.0, 0.9, 1.0), 0.35 * k); // trail
        }
    }
    crown(r, f, a);
}

/// Crimson flash, then the column breaks into shards that fall away with dark cracks between.
fn shatter(r: &mut Rig, f: &Fx, a: f32) {
    r.dim_all(if a < 0.5 { 0.12 } else { 0.12 + 0.88 * smooth((a - 0.5) / 0.6) });
    if a < 0.09 {
        r.band_s(0.0, 1.0, hsv(352.0, 0.95, 1.0), 0.85, 0.01);
        return;
    }
    let age = a - 0.09;
    let gap = 0.012 + 0.03 * (age * 4.0).min(1.0);
    let base = f.seed + 29.0 * r.cf;
    let (mut lo, mut j) = (0.0f32, 0.0f32);
    while lo < 1.0 {
        let hi = (lo + 0.07 + 0.12 * hash(base, j)).min(1.0);
        let h = hash(base, j + 0.5);
        let v = if (lo + hi) / 2.0 > f.x0 { 0.25 + 0.5 * h } else { -(0.05 + 0.3 * h) };
        let hue = 340.0 + 25.0 * hash(base + 3.0, j);
        let fade = 0.25 + 0.3 * hash(base + 5.0, j);
        let env = (-age / (fade + 0.15 * f.esc)).exp_d();
        let dx = v * age - if v > 0.0 { 0.0 } else { 0.9 * age * age };
        let (x0, x1) = (lo + gap + dx, hi - gap + dx);
        if x1 > 0.0 && x0 < 1.0 && env >= 0.02 {
            r.band_s(x0, x1, hsv(hue, 0.95, 1.0), 0.8 * env, 0.006);
            r.blob(x1, 0.012, hsv(hue + 15.0, 0.4, 1.0), 0.5 * env); // hot edge
        }
        lo = hi;
        j += 1.0;
    }
    crown(r, f, a);
}

/// Colour strobe pops alternating inner columns / outer columns, black between pops.
fn strobe(r: &mut Rig, f: &Fx, a: f32) {
    const P: f32 = 0.13;
    let pops = 3 + (2.0 * f.esc).round() as usize;
    let k = (a / P).floor() as usize;
    if k < pops {
        r.dim_all(0.1);
        if a - k as f32 * P < 0.07 && (k % 2 == 1) != r.inner {
            r.band_s(0.0, 1.0, hsv(STROBE_HUES[k % 5], 0.7, 1.0), 0.92, 0.01);
        }
    } else {
        let ag = a - pops as f32 * P;
        r.dim_all(0.1 + 0.9 * smooth(ag / 0.4));
        r.band(0.0, 0.7, hsv(STROBE_HUES[(pops - 1) % 5], 0.9, 1.0), 0.28 * (-ag / 0.15).exp_d());
    }
}

/// Fronts split up and down from the impact height: inner columns first, outer ones 0.1 s later,
/// then a dimmer echo.
fn split(r: &mut Rig, f: &Fx, a: f32) {
    r.dim_all(0.45 + 0.55 * smooth(a / f.dur));
    let sp = 1.5 * (1.0 + 0.4 * f.esc);
    let d0 = if r.inner { 0.0 } else { 0.1 };
    for (d, k) in [(d0, 1.0), (d0 + 0.28, 0.45)] {
        let ac = a - d;
        if ac < 0.0 {
            continue;
        }
        let (up, dn, env) = (f.x0 + sp * ac, f.x0 - sp * ac, (-ac / 0.4).exp_d() * k);
        if up < 1.05 {
            r.blob(up, 0.045, hsv(f.hue, 0.3, 1.0), env);
        }
        if dn > -0.05 {
            r.blob(dn, 0.045, hsv(f.hue, 0.3, 1.0), env);
        }
        r.band(dn.max(0.0), up.min(1.0), hsv(f.hue + 15.0, 1.0, 1.0), 0.5 * env * (-ac / 0.3).exp_d());
    }
    crown(r, f, a);
}

/// Blackout beat (everything off, one ember holds its breath), then a rainbow-fringed explosion.
fn nova(r: &mut Rig, f: &Fx, a: f32) {
    let b = 0.2 + 0.06 * f.esc;
    if a < b {
        r.dim_all(0.0);
        let (lo, hi) = centre(r.cols);
        if (lo..=hi).contains(&r.col) {
            r.blob(f.x0, 0.025, hsv(20.0, 0.8, 1.0), 0.25 * (0.5 + 0.5 * (a * 60.0).sin_d()));
        }
        return;
    }
    let ab = a - b;
    r.dim_all(0.25 + 0.75 * smooth(ab / 0.9));
    r.band_s(0.0, 1.0, hsv(30.0, 0.45, 1.0), 0.75 * (-ab / 0.07).exp_d(), 0.01);
    let (rad, env) = (2.1 * ab, (-ab / 0.5).exp_d());
    for i in 0..r.n {
        let dist = rad - (r.x(i) - f.x0).abs(); // > 0 inside the blast
        if dist < -0.04 {
            continue;
        }
        if dist < 0.04 {
            r.add_px(i, hsv(45.0, 0.25, 1.0), 0.95 * env * (1.0 - dist.abs() / 0.04));
            continue;
        }
        let hue = 30.0 - 160.0 * (dist / 0.55).min(1.0); // orange -> red -> magenta -> violet behind the front
        r.add_px(i, hsv(hue, 0.95, 1.0), 0.55 * env * (1.0 - dist * 1.1).max(0.0));
    }
    crown(r, f, a);
}

/// Combo and rage of the sim (`hitfx.js` escalation), for the classic fight.
pub(crate) fn escalation(combo: u32, rage: f32) -> f32 {
    (0.6 * ((combo as f32 - 1.0) / 5.0).min(1.0) + 0.4 * rage).clamp(0.0, 1.0)
}

/// Most signatures alive at once on a strip.
const MAX_SIGS: usize = 8;
/// Mean channel level cap of the signature light (the sim's FRAME_CAP).
const FRAME_CAP: f32 = 0.72;
/// Salt of the classic fight's choices (the presets salt with their id).
const CLASSIC_SALT: u64 = 0x5167;

/// The heavy signatures over the classic fight (ember + pulses), for `Blend::DimAdd`: each pixel is
/// the signature light, its alpha how much of the scene below it darkens (blackouts, strobe gaps).
/// Persistent: it reads the punches itself (heavies only; jabs and hooks stay punch pulses) and
/// keeps the sim's rage and combo for the escalation.
pub struct SignatureLayer {
    rig: Rig,
    t: f32,
    heavy_at: f32,
    last_punch: u64,
    last_kind: Option<usize>,
    combo: u32,
    last_punch_t: f32,
}

impl SignatureLayer {
    /// One strip; `heavy_at` is the classic heavy tier (power).
    pub fn new(leds: usize, column: usize, columns: usize, bag_distance: f32, heavy_at: f32) -> Self {
        let mut rig = Rig::new(leds, column, columns, bag_distance);
        rig.fx.reserve(MAX_SIGS);
        SignatureLayer { rig, t: 0.0, heavy_at, last_punch: 0, last_kind: None, combo: 0, last_punch_t: -10.0 }
    }

    fn punch(&mut self, power: f32, id: u64) {
        let p = power / 100.0;
        self.combo = if self.t - self.last_punch_t < 2.0 { self.combo + 1 } else { 1 };
        self.last_punch_t = self.t;
        let esc = escalation(self.combo, self.rig.rage);
        self.rig.rage = (self.rig.rage + 0.08 + 0.4 * p * p).min(1.0);
        if power < self.heavy_at {
            return;
        }
        let mut rng = Rng::seeded(id, CLASSIC_SALT);
        let kind = pick_kind(&KINDS, self.last_kind, esc, &mut rng);
        self.last_kind = Some(kind);
        let dir = if rng.next_f32() < 0.5 { 1.0 } else { -1.0 };
        let x0 = 0.38 + 0.16 * rng.next_f32();
        let seed = rng.next_f32() * 1000.0;
        if self.rig.fx.len() >= MAX_SIGS {
            self.rig.fx.remove(0);
        }
        let k = &KINDS[kind];
        self.rig.fx.push(Fx {
            tier: Tier::Heavy,
            kind,
            hue: safe_hue(k.hue),
            x0,
            seed,
            col: 0,
            dir,
            k: p,
            t0: self.t,
            dur: k.dur * (1.0 + 0.3 * esc),
            esc,
            sig: true,
        });
    }

    #[cfg(test)]
    pub fn kinds_live(&self) -> impl Iterator<Item = usize> + '_ {
        self.rig.fx.iter().map(|f| f.kind)
    }
}

impl Layer for SignatureLayer {
    fn render(&mut self, ctx: &Ctx, out: &mut [Px]) {
        let dt = ctx.dt.max(0.0);
        self.t += dt;
        let t = self.t;
        self.rig.now = t;
        let seen = self.last_punch;
        for p in ctx.inputs.punches.iter().filter(|p| p.id > seen) {
            self.last_punch = self.last_punch.max(p.id);
            self.punch(p.power, p.id);
        }
        self.rig.rage *= 0.72f32.powf_d(dt);
        if self.rig.fx.is_empty() {
            return; // CLEAR: alpha 0 leaves the scene below as it is
        }
        self.rig.clear_all();
        self.rig.clear_fx();
        let fxs = std::mem::take(&mut self.rig.fx);
        for f in &fxs {
            let a = t - f.t0;
            if (0.0..=f.dur).contains(&a) {
                draw(&mut self.rig, f, a);
            }
        }
        self.rig.fx = fxs;
        self.rig.fx.retain(|f| t - f.t0 < f.dur);
        // light = wave * dim + effect light; alpha = 1 - dim (what the scene below loses)
        let n = self.rig.n.min(out.len());
        let mut sum = 0.0;
        for (i, o) in out.iter_mut().enumerate().take(n) {
            let (b, d) = (self.rig.buf[i], self.rig.dim(i));
            let ad = self.rig.added(i);
            let c: Rgb = [b[0] * d + ad[0], b[1] * d + ad[1], b[2] * d + ad[2]];
            sum += c[0] + c[1] + c[2];
            *o = Px::rgba(c[0], c[1], c[2], 1.0 - d);
        }
        let mean = sum / (3.0 * n.max(1) as f32);
        if mean > FRAME_CAP {
            let k = FRAME_CAP / mean;
            for o in out.iter_mut().take(n) {
                o.r *= k;
                o.g *= k;
                o.b *= k;
            }
        }
    }
}

#[cfg(test)]
mod tests;
