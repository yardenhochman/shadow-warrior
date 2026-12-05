//! SHOUT fill life that grows with the bar (Yarden 5.12: "the SHOUT effect's lighting is a bit boring"):
//! three layers drawn on the finished fill by `PresetLayer::shout_look_pass`, each behind its own 0..1
//! strength (`led.shout_alive`, `led.shout_sparks`, `led.shout_charge`; docs/LEDS.md "SHOUT look").
//!
//! * **alive**: the fill-emphasis gain follows a slow average of each LED (~0.6 s) instead of the LED itself, so a
//!   preset's own flicker survives the emphasis, plus a flicker whose depth grows from 0 at 35 % to 38 % at 100 %.
//!   It only dims (never below [`FLOOR`] of the steady level), so the bar has no black LED.
//! * **sparks**: sparks leave the fill line in the fill colour (rate and height rise with the fill, from 25 %); from 50 %
//!   the line itself crackles.
//! * **charge**: from 70 % jagged arcs flicker through the top of the bar; from 90 % the fill pulses, faster up to
//!   full, and a full bar ends in a brief strobe.
//!
//! Everything is a function of the inputs and the frame count: integer hash noise and a small LCG, so the simulator's
//! wasm build and the brain draw the same bytes.
use crate::math::DetMath;

/// Flicker and pulse never dim the fill below this share of its steady level (the strobe at 100 % excepted).
pub const FLOOR: f32 = 0.35;
/// Flicker depth at a full bar.
const FLICKER_MAX: f32 = 0.38;
/// The fill level the sparks start at / the crackle starts at / the arcs start at / the pulse starts at.
pub const SPARKS_FROM: f32 = 0.25;
pub const CRACKLE_FROM: f32 = 0.5;
pub const ARCS_FROM: f32 = 0.7;
pub const PULSE_FROM: f32 = 0.9;
/// The strobe of a full bar: how long, and the half period / dark share of it.
const STROBE_SEC: f32 = 0.6;
const STROBE_HALF: f32 = 0.05;
const STROBE_DARK: f32 = 0.12;
const MAX_SPARKS: usize = 24;
const MAX_ARCS: usize = 4;
const ARC_LIFE: f32 = 0.14;

struct Spark {
    x0: f32,
    v: f32,
    t0: f32,
    life: f32,
}

struct Arc {
    t0: f32,
    seed: u32,
    len: f32,
}

pub struct ShoutFx {
    t: f32,
    frame: u32,
    seed: u32,
    rng: u32,
    ma: Vec<f32>,
    primed: bool,
    sparks: Vec<Spark>,
    arcs: Vec<Arc>,
    next_arc: f32,
    pulse_phase: f32,
    full_since: f32,
}

fn smooth(x: f32) -> f32 {
    let x = x.clamp(0.0, 1.0);
    x * x * (3.0 - 2.0 * x)
}

/// Integer hash noise 0..1.
fn hash01(a: u32, b: u32) -> f32 {
    let mut x = a.wrapping_mul(0x9E37_79B1) ^ b.wrapping_mul(0x85EB_CA6B).wrapping_add(0x27D4_EB2F);
    x ^= x >> 15;
    x = x.wrapping_mul(0x2C1B_3C6D);
    x ^= x >> 12;
    x = x.wrapping_mul(0x297A_2D39);
    x ^= x >> 15;
    (x >> 8) as f32 / 16_777_216.0
}

impl ShoutFx {
    pub fn new(leds: usize, seed: u32) -> Self {
        ShoutFx {
            t: 0.0,
            frame: 0,
            seed,
            rng: seed.wrapping_mul(2654435761).wrapping_add(12345),
            ma: vec![0.0; leds],
            primed: false,
            sparks: Vec::new(),
            arcs: Vec::new(),
            next_arc: 0.0,
            pulse_phase: 0.0,
            full_since: -1.0,
        }
    }

    fn rnd(&mut self) -> f32 {
        self.rng = self.rng.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
        (self.rng >> 8) as f32 / 16_777_216.0
    }

    /// The slow average (~0.6 s) of each LED's brightest channel, taken before the fill emphasis.
    pub fn track(&mut self, frame: &[[f32; 3]], dt: f32) {
        if self.ma.len() != frame.len() {
            self.ma = vec![0.0; frame.len()];
            self.primed = false;
        }
        let k = 1.0 - (-dt / 0.6).exp_d();
        for (a, p) in self.ma.iter_mut().zip(frame) {
            let m = p[0].max(p[1]).max(p[2]);
            *a = if self.primed { *a + (m - *a) * k } else { m };
        }
        self.primed = true;
    }

    /// The slow average of LED `i`.
    pub fn avg(&self, i: usize) -> f32 {
        self.ma.get(i).copied().unwrap_or(0.0)
    }

    /// Flicker, pulse, strobe, then sparks, crackle and arcs on the finished (whitened) frame. `level` is the bar 0..1.
    pub fn finish(&mut self, frame: &mut [[f32; 3]], level: f32, dt: f32, alive: f32, sparks: f32, charge: f32) {
        self.t += dt;
        self.frame = self.frame.wrapping_add(1);
        let n = frame.len();
        if n == 0 || level <= 0.0 {
            self.sparks.clear();
            self.arcs.clear();
            self.full_since = -1.0;
            return;
        }
        let (t, edge) = (self.t, level * n as f32);
        let esc = smooth((level - 0.35) / 0.65);
        let (alive, sparks, charge) = (alive.clamp(0.0, 1.0), sparks.clamp(0.0, 1.0), charge.clamp(0.0, 1.0));
        // colour of the fill just under its edge (hue kept, brightest channel 1): what sparks and arcs are drawn in
        let ei = ((edge as usize).saturating_sub(3)).min(n - 1);
        let m = frame[ei][0].max(frame[ei][1]).max(frame[ei][2]).max(0.01);
        let col = [frame[ei][0] / m, frame[ei][1] / m, frame[ei][2] / m];
        let light = |w: f32| [col[0] + (1.0 - col[0]) * w, col[1] + (1.0 - col[1]) * w, col[2] + (1.0 - col[2]) * w];

        // ---- flicker and pulse (dim only, never below FLOOR), strobe of a full bar
        let amp = FLICKER_MAX * esc * alive;
        let mut pulse = 1.0;
        if charge > 0.0 && level > PULSE_FROM {
            let w = smooth((level - PULSE_FROM) / (1.0 - PULSE_FROM));
            self.pulse_phase = (self.pulse_phase + dt * (4.0 + 6.0 * w) * core::f32::consts::TAU) % core::f32::consts::TAU;
            pulse = 1.0 - 0.3 * w * charge * (0.5 - 0.5 * self.pulse_phase.sin_d());
        }
        let mut strobe = 1.0;
        if charge > 0.0 && level >= 0.995 {
            if self.full_since < 0.0 {
                self.full_since = t;
            }
            let a = t - self.full_since;
            if a < STROBE_SEC && ((a / STROBE_HALF) as u32) % 2 == 1 {
                strobe = 1.0 - (1.0 - STROBE_DARK) * charge;
            }
        } else if level < 0.97 {
            self.full_since = -1.0;
        }
        if amp > 0.0 || pulse < 1.0 || strobe < 1.0 {
            let tick = (t * 14.0) as u32;
            for (i, p) in frame.iter_mut().enumerate() {
                let cover = (edge - i as f32).clamp(0.0, 1.0);
                if cover <= 0.0 {
                    break;
                }
                let fl = 1.0 - amp * hash01((i / 3) as u32 + self.seed.wrapping_mul(977), tick);
                // never below FLOOR, and an LED already dimmer than that is left alone
                let lum = p[0].max(p[1]).max(p[2]);
                let mut mul = (fl * pulse).max(FLOOR);
                if lum > 0.0 {
                    mul = mul.max(FLOOR.min(lum) / lum);
                }
                let mul = mul * strobe;
                let g = 1.0 - (1.0 - mul) * cover;
                for c in p.iter_mut() {
                    *c *= g;
                }
            }
        }

        let add = |frame: &mut [[f32; 3]], i: i32, c: [f32; 3], a: f32| {
            if i >= 0 && (i as usize) < n {
                for j in 0..3 {
                    frame[i as usize][j] = (frame[i as usize][j] + c[j] * a).min(1.0);
                }
            }
        };

        // ---- sparks off the fill line, and the crackling line
        let drifting = level >= SPARKS_FROM && level < 0.995;
        if sparks > 0.0 && drifting {
            let s = smooth((level - SPARKS_FROM) / (1.0 - SPARKS_FROM));
            let rate = (2.0 * s + 18.0 * s * s) * sparks;
            let p = rate * dt;
            let spawns = p as u32 + u32::from(self.rnd() < p.fract());
            for _ in 0..spawns {
                if self.sparks.len() >= MAX_SPARKS {
                    break;
                }
                let v = 14.0 + 45.0 * self.rnd() * (0.6 + level);
                let life = 0.35 + 0.5 * self.rnd();
                self.sparks.push(Spark { x0: edge, v, t0: t, life });
            }
            if level > CRACKLE_FROM {
                let base = edge as usize;
                let pr = (0.12 + 0.3 * esc) * sparks;
                for i in base..(base + 7).min(n) {
                    let h = hash01(i as u32 + self.seed.wrapping_mul(131), self.frame);
                    if h < pr {
                        let a = 0.5 + 0.4 * hash01(i as u32, self.frame ^ 0x55);
                        add(frame, i as i32, light(0.5), a);
                    }
                }
            }
        }
        self.sparks.retain(|s| t - s.t0 < s.life && s.x0 + s.v * (t - s.t0) < n as f32);
        for s in &self.sparks {
            let a = t - s.t0;
            let y = (s.x0 + s.v * a).round() as i32;
            let l = (1.0 - a / s.life) * sparks;
            add(frame, y, light(0.45), 0.9 * l);
            add(frame, y - 1, light(0.45), 0.35 * l);
        }

        // ---- jagged arcs through the top of the bar
        if charge > 0.0 && level > ARCS_FROM && level < 0.995 && t >= self.next_arc {
            if self.arcs.len() < MAX_ARCS {
                let seed = (self.rnd() * 65536.0) as u32;
                self.arcs.push(Arc { t0: t, seed, len: 18.0 + 40.0 * esc });
            }
            self.next_arc = t + (0.15 + 0.55 * self.rnd()) * (1.4 - level);
        }
        self.arcs.retain(|a| t - a.t0 < ARC_LIFE);
        if charge > 0.0 {
            for a in &self.arcs {
                let age = t - a.t0;
                if (age * 60.0) as u32 % 2 == 1 && age > 0.05 {
                    continue;
                }
                let lo = ((edge - a.len).floor() as i32).max(0);
                let hi = (edge as i32 + 5).min(n as i32);
                for i in lo..hi {
                    let h = hash01(a.seed, (i / 2) as u32 + (age * 40.0) as u32 * 1000);
                    if h > 0.5 {
                        add(frame, i, light(0.7), 0.95 * h * charge);
                    }
                }
            }
        }
    }
}
