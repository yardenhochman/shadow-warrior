//! Beat layer (card 930): the lower lights of every column pump with the music's beat, and
//! punches make that dance bigger. A port of the simulator's `BeatLayer.apply()`
//! (`simulator/web/js/beatlayer.js`) with `drums = 0` and `BEAT_STYLE` as is, the look Yarden
//! picked on 2026-12-04.
//!
//! Rules (same as the sim):
//! - Only ADDS light on top of the FIGHT frame, so it never dims or hides a punch effect.
//! - A glow in the lower part of each column pumps on every beat, inner and outer columns taking
//!   turns, plus a short band that runs up from the floor.
//! - A punch raises `boost`; the pump gets brighter and taller while it decays (~1.4 s).
//! - Beat times are an offline grid (`music/beats.json`, seconds in the file) matched against the
//!   music's play position. No music or no grid = the layer draws nothing.
//! - Colour: the hue of the column's own lower lights (slow average), so it fits every preset.
//!
//! Maths in f64 like the JS original. Brain-only (not in the `led` crate, so the sim's wasm build
//! is unchanged); the sim keeps its JS original, and `tests.rs` checks the two agree.
//! Frame-wide state (beats crossed, pump, bands, boost) advances once per frame in
//! [`BeatLayer::begin_frame`]; [`BeatLayer::draw_column`] then draws each column. The sim's
//! per-column pump array is two values here (inner and outer columns), which is the same thing:
//! every column of a class gets the same updates from the same start.
use std::sync::Arc;


/// `BEAT_STYLE` of the sim (only the keys the `drums = 0` path reads).
#[derive(Clone, Debug, PartialEq)]
pub struct BeatStyle {
    /// Share of the column the lower lights cover at rest.
    pub floor: f64,
    /// Extra height on a full beat.
    pub reach: f64,
    /// Extra height on a full beat at full boost.
    pub boost_reach: f64,
    /// Light between beats.
    pub rest: f64,
    /// Brightness of a full beat.
    pub pump: f64,
    /// Pump x (1 + boost_gain x boost).
    pub boost_gain: f64,
    /// Soft top edge (share of the column).
    pub edge: f64,
    /// Width of the rising band.
    pub band: f64,
    /// Seconds a band lives (scaled by boost up to x1.6).
    pub band_life: f64,
    /// The columns whose turn it is not get this share of the beat.
    pub other_side: f64,
    pub boost_max: f64,
    /// Seconds.
    pub boost_tau: f64,
    /// Seconds; the colour follows the lower lights this slowly.
    pub tint_tau: f64,
    /// Ember, when the lower lights are too dark to read a colour.
    pub fallback: [f64; 3],
    /// Seconds the speaker plays behind the music position (Bluetooth ~0.15-0.25).
    pub latency: f64,
}

impl Default for BeatStyle {
    fn default() -> Self {
        BeatStyle {
            floor: 0.16,
            reach: 0.12,
            boost_reach: 0.30,
            rest: 0.06,
            pump: 0.55,
            boost_gain: 0.9,
            edge: 0.05,
            band: 0.035,
            band_life: 0.45,
            other_side: 0.5,
            boost_max: 1.6,
            boost_tau: 1.4,
            tint_tau: 1.5,
            fallback: [1.0, 0.32, 0.06],
            latency: 0.0,
        }
    }
}

/// One track's beat grid: beat times (seconds in the file) and their accents (0..1).
#[derive(Clone, Debug, Default, PartialEq)]
pub struct BeatGrid {
    pub beats: Vec<f64>,
    /// Per beat; missing entries count as 0.6 (as in the sim).
    pub accent: Vec<f64>,
}

#[derive(Clone, Debug)]
struct Band {
    age: f64,
    amp: f64,
    life: f64,
    inner: bool,
}

/// Is column `c` of `k` one of the inner (nearest the bag) columns?
fn is_inner(c: usize, k: usize) -> bool {
    (c as f64 - (k as f64 - 1.0) / 2.0).abs() <= k as f64 / 4.0
}

pub struct BeatLayer {
    s: BeatStyle,
    grid: Option<Arc<BeatGrid>>,
    idx: usize,
    last_t: Option<f64>,
    /// Pump of the [outer, inner] columns.
    kick: [f64; 2],
    bands: Vec<Band>,
    boost: f64,
    tau: Option<f64>,
    tint: Vec<[f64; 3]>,
    /// This frame: music position (latency applied), dt and column count.
    t: Option<f64>,
    dt: f64,
    k: usize,
}

impl BeatLayer {
    pub fn new(style: BeatStyle) -> Self {
        BeatLayer {
            s: style,
            grid: None,
            idx: 0,
            last_t: None,
            kick: [0.0; 2],
            bands: Vec::new(),
            boost: 0.0,
            tau: None,
            tint: Vec::new(),
            t: None,
            dt: 0.0,
            k: 0,
        }
    }

    /// The playing track's grid (`None` or an empty grid = draw nothing). Resets the dance.
    pub fn set_track(&mut self, grid: Option<Arc<BeatGrid>>) {
        self.grid = grid.filter(|g| !g.beats.is_empty());
        self.idx = 0;
        self.last_t = None;
        self.bands.clear();
        self.kick = [0.0; 2];
    }

    /// A counted punch (power 0..100): the dance gets stronger for a while.
    pub fn punch(&mut self, power: f32) {
        let p = (power as f64).clamp(0.0, 100.0) / 100.0;
        self.boost = self.s.boost_max.min(self.boost + 0.35 + 0.65 * p);
    }

    /// Index of the first beat after `t`.
    fn seek(beats: &[f64], t: f64) -> usize {
        beats.partition_point(|&b| b <= t)
    }

    /// Beats crossed since the last call: (index, accent, period).
    fn advance(&mut self, t: Option<f64>) -> Vec<(usize, f64, f64)> {
        let mut out = Vec::new();
        let (Some(g), Some(t)) = (self.grid.clone(), t) else {
            self.last_t = None;
            return out;
        };
        let b = &g.beats;
        match self.last_t {
            Some(last) if t >= last && t - last <= 0.5 => {}
            // start or seek: no burst
            _ => {
                self.idx = Self::seek(b, t);
                self.last_t = Some(t);
                return out;
            }
        }
        while self.idx < b.len() && b[self.idx] <= t {
            let i = self.idx;
            let next = b.get(i + 1).copied().unwrap_or(b[i] + 0.5);
            out.push((i, g.accent.get(i).copied().unwrap_or(0.6), next - b[i]));
            self.idx += 1;
        }
        self.last_t = Some(t);
        out
    }

    /// Advance the layer by one frame: `t` = music position in the file (`None` = no music),
    /// `columns` = how many columns the arena has. Call once per frame, before `draw_column`.
    pub fn begin_frame(&mut self, t: Option<f64>, dt: f64, columns: usize) {
        let s = self.s.clone();
        if self.k != columns {
            self.k = columns;
            self.kick = [0.0; 2];
            self.tint = vec![s.fallback; columns];
        }
        self.boost *= (-dt / s.boost_tau).exp();
        let t = t.map(|t| t - s.latency);
        for (n, accent, period) in self.advance(t) {
            let amp = 0.45 + 0.55 * accent;
            let inner_turn = n % 2 == 0;
            for inner in [false, true] {
                let v = amp * if inner == inner_turn { 1.0 } else { s.other_side };
                self.kick[inner as usize] = self.kick[inner as usize].max(v);
            }
            self.bands.push(Band {
                age: 0.0,
                amp,
                life: s.band_life * (1.0 + 0.6 * self.boost.min(1.0)),
                inner: inner_turn,
            });
            self.tau = Some((0.4 * period).clamp(0.08, 0.25));
        }
        let tau = self.tau.unwrap_or(0.15);
        for k in &mut self.kick {
            *k *= (-dt / tau).exp();
        }
        for b in &mut self.bands {
            b.age += dt;
        }
        self.bands.retain(|b| b.age < b.life);
        self.t = t;
        self.dt = dt;
    }

    /// Will `draw_column` draw anything this frame?
    pub fn active(&self) -> bool {
        self.grid.is_some() && self.t.is_some()
    }

    /// Add this frame's light to column `c`: `a` is RGB 0..1, LED 0 at the floor (n = a.len() / 3).
    pub fn draw_column(&mut self, a: &mut [f64], c: usize) {
        if !self.active() || c >= self.k {
            return;
        }
        let s = &self.s;
        let n = a.len() / 3;
        if n == 0 {
            return;
        }
        let nf = n as f64;
        let boost = self.boost;
        let gain = 1.0 + s.boost_gain * boost;
        let kt = 1.0 - (-self.dt / s.tint_tau).exp();

        // colour of this column's own lower lights (slowly)
        let top = 1usize.max((nf * 0.3).round() as usize);
        let (mut r, mut g, mut bl) = (0.0, 0.0, 0.0);
        for i in 0..top.min(n) {
            r += a[i * 3];
            g += a[i * 3 + 1];
            bl += a[i * 3 + 2];
        }
        let m = r.max(g).max(bl);
        let want = if m > top as f64 * 0.02 { [r / m, g / m, bl / m] } else { s.fallback };
        let tc = &mut self.tint[c];
        for j in 0..3 {
            tc[j] += (want[j] - tc[j]) * kt;
        }
        let col = *tc;

        let inner = is_inner(c, self.k);
        let kc = self.kick[inner as usize];
        let h = s.floor + kc * (s.reach + s.boost_reach * boost.min(1.0));
        let lvl = (s.rest + s.pump * kc) * gain;
        let hi = n.min(((h + s.edge) * nf).ceil() as usize + 1);
        let add = |a: &mut [f64], i: usize, rgb: [f64; 3], v: f64| {
            for j in 0..3 {
                a[i * 3 + j] = (a[i * 3 + j] + rgb[j] * v).min(1.0);
            }
        };
        for i in 0..hi {
            let y = i as f64 / nf;
            // glow: full up to h, soft edge above, a little brighter near the floor
            let v = lvl * ((h + s.edge - y) / s.edge).clamp(0.0, 1.0) * (1.15 - 0.3 * y / h.max(0.01));
            if v > 0.0 {
                add(a, i, col, v);
            }
        }
        // rising bands: from the floor up to ~2x the glow, fading as they go
        let band_col = [
            (col[0] * 0.6 + 0.4).min(1.0),
            (col[1] * 0.6 + 0.4 * col[1]).min(1.0),
            (col[2] * 0.6 + 0.4 * col[2]).min(1.0),
        ];
        for b in &self.bands {
            let u = b.age / b.life;
            let y0 = u * (2.0 * s.floor + s.boost_reach * boost.min(1.0) * 1.5);
            let share = if inner == b.inner { 1.0 } else { s.other_side };
            let bv = b.amp * (1.0 - u) * 0.5 * gain * share;
            let lo = ((y0 - 2.0 * s.band) * nf).floor().max(0.0) as usize;
            let up = ((y0 + 2.0 * s.band) * nf).ceil().min(nf - 1.0);
            if up < 0.0 {
                continue;
            }
            for i in lo..=up as usize {
                let d = (i as f64 / nf - y0) / s.band;
                add(a, i, band_col, bv * (-d * d).exp());
            }
        }
    }

    /// `draw_column` on RGB bytes (LED 0 at the floor): only touched when the layer draws.
    pub fn draw_column_bytes(&mut self, rgb: &mut [u8], c: usize) {
        if !self.active() || c >= self.k {
            return;
        }
        let mut a: Vec<f64> = rgb.iter().map(|&x| x as f64 / 255.0).collect();
        self.draw_column(&mut a, c);
        for (o, v) in rgb.iter_mut().zip(a) {
            *o = (v.clamp(0.0, 1.0) * 255.0).round() as u8;
        }
    }
}

#[cfg(test)]
mod tests;
