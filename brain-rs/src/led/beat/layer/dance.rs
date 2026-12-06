//! Dance mode (drum hits 3): whole columns on and off in phrase-long patterns, a port of the sim's
//! `BeatLayer.dance()` (`simulator/web/js/beatlayer.js`). The pattern is picked per 4-bar block of a section by
//! the music's energy (calm, mid, loud lists, a per-section hash), steps with the beat (or the guitar hits of a
//! riff lead), and a section that starts much louder than two bars before is a drop: every column, strobing for a
//! bar. Kicks brighten the lit columns, snares light the dark ones, hi-hats sparkle on the lit ones.
//!
//! FIGHT (`punch_reach`, sim commit c1b8df7): the lit columns pump with the beat (and kicks) between a low floor
//! and a modest peak, dimmer between beats; a punch raises floor, peak and brightness, settling with the boost.
//! Outside FIGHT (the sim's jukebox) they stand at the full height. The brain draws the layer in FIGHT only.
//!
//! Frame-wide state (pattern, step, pump, hits) advances in [`BeatLayer::dance_frame`]; each column's level,
//! snare and hat glow advance when [`BeatLayer::draw_dance`] draws it (once per column per frame, as in the sim).
use super::{seek, BeatLayer, Hit, Instrument};

/// The column patterns: `f(step, k, c)` -> 0..1 for column `c` of `k`.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) enum Pattern {
    /// Odd and even columns take turns.
    Swap,
    /// One column at a time, left to right.
    Chase,
    /// There and back.
    Bounce,
    /// Outer pair, inner pair.
    Mirror,
    /// Fill up over a bar, all on the downbeat.
    Build,
    Scatter,
    /// Everything, hard on the beat.
    Pulse,
}

/// JS `%` on integers (sign of the dividend), as Rust's `%`.
fn md(s: i64, m: i64) -> i64 {
    ((s % m) + m) % m
}

fn tri(s: i64, k: i64) -> i64 {
    let m = 1.max(2 * (k - 1));
    let x = md(s, m);
    if x < k {
        x
    } else {
        m - x
    }
}

/// The sim's integer hash (Math.imul), 0..1.
fn hash(x: i64) -> f64 {
    let mut x = x as u32; // ToInt32 / ToUint32 of an integer: its low 32 bits
    x = (x ^ (x >> 16)).wrapping_mul(0x45d9f3b);
    x = (x ^ (x >> 16)).wrapping_mul(0x45d9f3b);
    (x ^ (x >> 16)) as f64 / 4_294_967_296.0
}

impl Pattern {
    fn at(self, s: i64, k: usize, c: usize) -> f64 {
        let (k, c) = (k as i64, c as i64);
        let on = |b: bool| if b { 1.0 } else { 0.0 };
        match self {
            Pattern::Swap => on(c % 2 == md(s, 2)),
            Pattern::Chase => on(c == md(s, k)),
            Pattern::Bounce => on(c == tri(s, k)),
            Pattern::Mirror => on((c.min(k - 1 - c) == 0) == (md(s, 2) == 0)),
            Pattern::Build => {
                let j = md(s, 4);
                on(j == 0 || (c as f64) < (k as f64 * j as f64 / 4.0).ceil())
            }
            Pattern::Scatter => {
                let a = (hash(s * 7 + 1) * k as f64).floor() as i64;
                let b = (hash(s * 13 + 5) * k as f64).floor() as i64;
                on(c == a || (s % 2 != 0 && c == b))
            }
            Pattern::Pulse => {
                if md(s, 2) == 0 {
                    1.0
                } else {
                    0.25
                }
            }
        }
    }
}

/// [pattern, steps per beat]; picked by energy, then by a per-section hash.
const CALM: [(Pattern, f64); 3] = [(Pattern::Swap, 0.5), (Pattern::Bounce, 0.5), (Pattern::Mirror, 0.5)];
const MID: [(Pattern, f64); 5] =
    [(Pattern::Swap, 1.0), (Pattern::Chase, 1.0), (Pattern::Bounce, 1.0), (Pattern::Mirror, 1.0), (Pattern::Build, 1.0)];
const LOUD: [(Pattern, f64); 6] = [
    (Pattern::Chase, 2.0),
    (Pattern::Scatter, 2.0),
    (Pattern::Swap, 2.0),
    (Pattern::Bounce, 2.0),
    (Pattern::Build, 1.0),
    (Pattern::Pulse, 1.0),
];
/// Two colours per section, columns alternating: ember/gold, violet/ice, red/warm white, teal/magenta, orange/purple.
const PALETTES: [[[f64; 3]; 2]; 5] = [
    [[1.0, 0.25, 0.04], [1.0, 0.75, 0.2]],
    [[0.7, 0.25, 1.0], [0.3, 0.8, 1.0]],
    [[1.0, 0.1, 0.12], [1.0, 0.85, 0.75]],
    [[0.15, 0.9, 0.8], [1.0, 0.2, 0.7]],
    [[1.0, 0.45, 0.05], [0.45, 0.2, 1.0]],
];

/// The dance's state (the sim's `this.dz`), reset with the track.
#[derive(Clone, Debug)]
pub(super) struct Dance {
    lvl: Vec<f64>,
    snare: Vec<f64>,
    hat: Vec<f64>,
    /// (section, block) of the current pattern.
    key: Option<(usize, i64)>,
    pat: Option<Pattern>,
    rate: f64,
    pal: usize,
    /// Beat index of the last drop (-1 = none).
    drop: i64,
    pump: f64,
    /// Music position of the last drawn frame.
    t: Option<f64>,
    /// This frame (set by `dance_frame`, `None` = draw nothing).
    frame: Option<Frame>,
}

impl Default for Dance {
    fn default() -> Self {
        Dance {
            lvl: Vec::new(),
            snare: Vec::new(),
            hat: Vec::new(),
            key: None,
            pat: None,
            rate: 1.0,
            pal: 0,
            drop: -1,
            pump: 0.0,
            t: None,
            frame: None,
        }
    }
}

/// What every column of this frame shares.
#[derive(Clone, Debug)]
struct Frame {
    pat: Pattern,
    step: i64,
    drop_on: bool,
    /// Energy of the current beat.
    e: f64,
    /// Per-frame fall of a column that turned off.
    fall: f64,
    kick: f64,
    /// Brightness factor (FIGHT: punch and beat; else 1).
    fv: f64,
    /// Lit height, share of the column.
    height: f64,
    frame_no: u64,
}

impl BeatLayer {
    /// The dance's frame-wide step (the first half of the sim's `dance()`): `t` already has the latency taken
    /// off, `hits` and `beats` are the drum hits and beats crossed this frame.
    pub(super) fn dance_frame(&mut self, t: Option<f64>, dt: f64, k: usize, hits: &[Hit], beats: &[(usize, f64, f64)]) {
        let s = self.s.clone();
        let d = &mut self.dz;
        d.frame = None;
        if d.lvl.len() != k {
            d.lvl = vec![0.0; k];
            d.snare = vec![0.0; k];
            d.hat = vec![0.0; k];
        }
        let (Some(g), Some(t)) = (self.grid.clone(), t) else {
            d.lvl.fill(0.0);
            d.pump = 0.0;
            return;
        };
        let b = &g.beats;
        let i = seek(b, t).saturating_sub(1);
        let b0 = b[i];
        let b1 = b.get(i + 1).copied().unwrap_or(b0 + 0.5);
        let period = (b1 - b0).max(0.15);
        let pos = i as f64 + ((t - b0) / period).clamp(0.0, 1.0); // fractional beat index
        let energy = |j: i64| -> f64 {
            if g.energy.is_empty() {
                0.6
            } else {
                g.energy[j.clamp(0, g.energy.len() as i64 - 1) as usize]
            }
        };
        let ii = i as i64;
        let e = energy(ii);
        // phrase: the section this beat is in, and which 8-bar block inside it
        let starts: Vec<i64> = if g.sections.is_empty() { vec![b[0]] } else { g.sections.clone() }
            .iter()
            .map(|&x| seek(b, x + 0.01) as i64 - 1)
            .map(|x| x.max(0))
            .collect();
        let mut sec = 0;
        for (j, &x) in starts.iter().enumerate() {
            if x <= ii {
                sec = j;
            }
        }
        let block = ((ii - starts[sec]) as f64 / s.dance_phrase).floor() as i64;
        let jumped = d.t.is_none_or(|dt0| t < dt0 || t - dt0 > 0.5); // start or seek: no drop flash
        d.t = Some(t);
        if d.key != Some((sec, block)) {
            d.key = Some((sec, block));
            let pe = energy(ii + 4);
            let list: &[(Pattern, f64)] = if pe < s.dance_calm {
                &CALM
            } else if pe > s.dance_loud {
                &LOUD
            } else {
                &MID
            };
            let blen = b.len() as i64;
            let mut at = (hash(sec as i64 * 101 + block * 17 + blen) * list.len() as f64).floor() as usize;
            if Some(list[at].0) == d.pat && list.len() > 1 {
                at = (at + 1) % list.len(); // never the same twice in a row
            }
            d.pat = Some(list[at].0);
            d.rate = list[at].1;
            if block == 0 || jumped {
                d.pal = (hash(sec as i64 * 31 + blen * 7) * PALETTES.len() as f64).floor() as usize;
            }
            // a drop: a section that starts much louder than two bars before -> every column hits, strobe for a bar
            d.drop = if !jumped && block == 0 && sec > 0 && e - energy(ii - 8) >= s.dance_drop { ii } else { -1 };
        }
        let drop_on = d.drop >= 0 && ii - d.drop < 4;
        let rate = if drop_on { 2.0 } else { d.rate };
        // riff lead: the pattern steps on every guitar hit (and the drop strobe stays on the grid)
        let riff = (self.lead && !drop_on).then_some(&g.riff.t);
        let (step, step_len) = match riff {
            Some(r) => {
                let ri = seek(r, t);
                let next = r.get(ri).copied().unwrap_or(t + 0.5);
                let prev = if ri > 0 { r[ri - 1] } else { t - 0.5 };
                (ri as i64, (next - prev).clamp(0.15, 1.0))
            }
            None => (((pos - g.bar) * rate).floor() as i64, period / rate),
        };
        let pat = if drop_on { Pattern::Pulse } else { d.pat.unwrap_or(Pattern::Swap) };
        let fall = (-dt / (s.dance_decay * step_len).max(0.03)).exp();
        let mut kick: f64 = 0.0;
        for h in hits {
            match h.kind {
                Instrument::Kick => kick = kick.max(h.a),
                Instrument::Snare => {
                    for c in 0..k {
                        if pat.at(step, k, c) < 0.5 {
                            d.snare[c] = d.snare[c].max(h.a);
                        }
                    }
                }
                Instrument::Hat => {
                    for x in &mut d.hat {
                        *x = x.max(h.a);
                    }
                }
                Instrument::Mel => {}
            }
        }
        let frame_no = self.frame_no;
        self.frame_no += 1;
        // FIGHT: the lit columns pump with the beat (and kicks) between a low floor and a modest peak; a punch
        // raises floor, peak and brightness, relaxing with the boost. Outside FIGHT: the full fixed height.
        d.pump *= (-dt / (s.dance_fight_fall * period).max(0.05)).exp();
        for &(_, accent, _) in beats {
            d.pump = d.pump.max(0.7 + 0.3 * accent);
        }
        d.pump = d.pump.max(kick);
        let pr = self.boost.min(1.0);
        let full = s.dance_low + (1.0 - s.dance_low) * e;
        let pump = d.pump.min(1.0);
        let (fv, height) = if self.punch_reach {
            let fv = (s.dance_fight_dim + (1.0 - s.dance_fight_dim) * pr) * (s.dance_fight_beat_dim + (1.0 - s.dance_fight_beat_dim) * pump);
            let lo = s.dance_fight_lo + (s.dance_fight_lo_punch - s.dance_fight_lo) * pr;
            let hi = s.dance_fight_hi + (full - s.dance_fight_hi) * pr;
            (fv, lo + (lo.max(hi) - lo) * pump)
        } else {
            (1.0, full)
        };
        d.frame = Some(Frame { pat, step, drop_on, e, fall, kick, fv, height, frame_no });
    }

    /// Draw column `c` of the dance (the per-column half of the sim's `dance()`). Only adds light.
    pub(super) fn draw_dance(&mut self, a: &mut [f64], c: usize) {
        let s = &self.s;
        let d = &mut self.dz;
        let (Some(f), true) = (d.frame.as_ref(), c < d.lvl.len()) else {
            return;
        };
        let k = d.lvl.len();
        let n = a.len() / 3;
        let top = n.min(1usize.max((n as f64 * f.height).round() as usize));
        let want = f.pat.at(f.step, k, c) * if f.drop_on { 1.0 } else { 0.55 + 0.45 * f.e.max(0.3) };
        d.lvl[c] = if want >= d.lvl[c] { want } else { want.max(d.lvl[c] * f.fall) };
        d.snare[c] *= (-self.dt / 0.09).exp();
        d.hat[c] *= (-self.dt / 0.07).exp();
        let lit = d.lvl[c] > 0.3;
        // FIGHT with the meter up: no column below the bed (the sim's danceFightBed; 0 = the pattern's own level)
        let lv = if self.punch_reach { d.lvl[c].max(s.dance_fight_bed) } else { d.lvl[c] };
        let v = s.dance_level * (lv + if lit { s.dance_kick * f.kick } else { 0.0 }) * if f.drop_on { 1.15 } else { 1.0 } * f.fv;
        let pal = PALETTES[d.pal];
        let (col, other) = (pal[c % 2], pal[(c + 1) % 2]);
        let w = if f.drop_on { 0.45 } else { 0.1 };
        let sv = s.dance_snare * d.snare[c];
        let hat = d.hat[c];
        for j in 0..top {
            let y = j as f64 / top as f64;
            let shade = 1.0 - 0.35 * y;
            let mut px = [0, 1, 2].map(|q| (col[q] * (1.0 - w) + w) * v * shade);
            if sv > 0.02 {
                for q in 0..3 {
                    px[q] += (other[q] * 0.5 + 0.5) * sv * (1.0 - y);
                }
            }
            if lit && hat > 0.05 {
                let h = (j as u64).wrapping_mul(2_654_435_761).wrapping_add(f.frame_no.wrapping_mul(40_503)).wrapping_add(c as u64 * 977) as u32;
                let r = (h % 1000) as f64 / 1000.0;
                if r > 0.86 {
                    let hv = s.dance_hat * hat * (r - 0.86) / 0.14;
                    for p in &mut px {
                        *p += hv;
                    }
                }
            }
            for q in 0..3 {
                a[j * 3 + q] = (a[j * 3 + q] + px[q]).min(1.0);
            }
        }
    }
}
