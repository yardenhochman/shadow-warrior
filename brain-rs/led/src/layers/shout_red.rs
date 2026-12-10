//! FIGHT's red shout bar (Yarden 10.12: "a red light when shouting in fight mode"): a saturated red bar from the floor (LED 0), as high
//! as the shout is loud, at full brightness. It eases up in about 80 ms and falls back within about a second after the shout stops. It
//! replaces FIGHT's faint cyan voice bar (`led.shout_meter_fight_scale`) while `led.fight_shout_red` is above 0.
//!
//! Drive: the larger of the live voice level (`shout_level`, often near 0 in FIGHT: its range starts 45 dB above the floor, +8 dB
//! while music plays) and the fading glow of a detected shout (`shout`, 0.25..1 per `ShoutDetected`), so a confirmed shout always
//! shows. Height ([`height_for`]): a minimal confirmed shout (0.25) reaches 0.40 of the strip, a full one (1) 0.85, the highest punch
//! ring (`v2_ring_hi`); below 0.25 (voice only) it grows from 0 in proportion.
//!
//! Layering: with Punch v2 (the default) the bar is painted in `PunchV2::compose_with` over the base and the beat dance, under the
//! punch's flash and rings, so a shout reads red and a punch during it still flashes white and rings over it. With the old punch
//! (`v2` 0) it is a compositor layer in the cyan meter's slot (over the preset, under the old punch's flash and rise).
use crate::layer::{Ctx, Inputs, Layer};
use crate::px::{Px, Smoother};

/// The bar's colour: saturated red (display space), unlike the white punch and the dance's colours.
pub const SHOUT_RED: [f32; 3] = [1.0, 0.0, 0.0];
/// Drive at or below this is no shout (the glow's tail): the bar falls back instead of lingering on a fading glow.
const DRIVE_FLOOR: f32 = 0.12;
/// A detected shout is one event whose glow starts fading at once: its peak drives the bar this long (s) before the bar follows the glow
/// down, so a confirmed shout reaches its full height.
const SHOUT_HOLD: f32 = 0.3;
/// Below this share of the strip the falling bar is gone (its soft edge alone).
const HEIGHT_GONE: f32 = 0.02;
/// The drive of the weakest confirmed shout (`ShoutDetected` intensity 0.25) and the heights at it and at a full shout.
const DRIVE_CONFIRMED: f32 = 0.25;
const HEIGHT_CONFIRMED: f32 = 0.40;
const HEIGHT_FULL: f32 = 0.85;
/// Time constants (s) of the height: rises to 93 % in about 80 ms, falls with 0.12 s after the drive drops.
const ATTACK_TAU: f32 = 0.03;
const RELEASE_TAU: f32 = 0.12;
/// LEDs the top edge fades out over.
const SOFT_LEN: f32 = 2.5;

/// Share 0..1 of the strip the bar reaches for a drive 0..1 (`max(shout_level, shout)`).
pub fn height_for(drive: f32) -> f32 {
    let x = if drive.is_finite() { drive.clamp(0.0, 1.0) } else { 0.0 };
    if x <= DRIVE_FLOOR {
        0.0
    } else if x < DRIVE_CONFIRMED {
        x * HEIGHT_CONFIRMED / DRIVE_CONFIRMED
    } else {
        HEIGHT_CONFIRMED + (HEIGHT_FULL - HEIGHT_CONFIRMED) * (x - DRIVE_CONFIRMED) / (1.0 - DRIVE_CONFIRMED)
    }
}

/// One strip's red shout bar: advance once a frame ([`Self::advance`]), then paint it ([`Self::paint`] on RGB floats, or as a [`Layer`]).
#[derive(Clone, Debug)]
pub struct ShoutRed {
    /// `led.fight_shout_red` 0..1: the bar's opacity (1 = solid red over what is under it).
    strength: f32,
    height: Smoother,
    /// The last detected shout's glow at its event, held [`SHOUT_HOLD`] s (`held_age`), and the glow seen last frame (a rise = a new event).
    held: f32,
    held_age: f32,
    last_glow: f32,
}

impl ShoutRed {
    pub fn new(strength: f32) -> Self {
        let strength = if strength.is_finite() { strength.clamp(0.0, 1.0) } else { 0.0 };
        ShoutRed { strength, height: Smoother::new(ATTACK_TAU, RELEASE_TAU), held: 0.0, held_age: 0.0, last_glow: 0.0 }
    }

    /// The bar's height now, share 0..1 of the strip.
    pub fn height(&self) -> f32 {
        self.height.value
    }

    /// One frame `dt` seconds on with this frame's inputs.
    pub fn advance(&mut self, dt: f32, inputs: &Inputs) {
        let dt = dt.max(0.0);
        let glow = if inputs.shout.is_finite() { inputs.shout.clamp(0.0, 1.0) } else { 0.0 };
        if glow > self.last_glow + 1e-6 {
            (self.held, self.held_age) = (glow, 0.0);
        } else {
            self.held_age += dt;
        }
        self.last_glow = glow;
        let shout = if self.held_age < SHOUT_HOLD { self.held.max(glow) } else { glow };
        let level = if inputs.shout_level.is_finite() { inputs.shout_level } else { 0.0 };
        let target = height_for(level.max(shout));
        self.height.step(target, dt);
        if target == 0.0 && self.height.value < HEIGHT_GONE {
            self.height.value = 0.0;
        }
    }

    /// Opacity 0..1 of LED `i` of `n`: solid below the edge, fading out over [`SOFT_LEN`] LEDs above it.
    fn alpha(&self, i: usize, n: usize) -> f32 {
        let edge = self.height.value * n as f32;
        let a = ((edge - i as f32 + SOFT_LEN) / (SOFT_LEN + 1.0)).clamp(0.0, 1.0);
        a * a * (3.0 - 2.0 * a) * self.strength
    }

    /// Paint the bar over `frame` (RGB 0..1, LED 0 first, `n * 3` floats): normal blend, so where it is solid the LED is pure red.
    pub fn paint(&self, frame: &mut [f32]) {
        let n = frame.len() / 3;
        if n == 0 || self.height.value <= 0.0 || self.strength <= 0.0 {
            return;
        }
        for (i, px) in frame.chunks_exact_mut(3).enumerate() {
            let a = self.alpha(i, n);
            if a <= 0.0 {
                break; // the bar is one run from LED 0
            }
            for (o, c) in px.iter_mut().zip(SHOUT_RED) {
                *o = *o * (1.0 - a) + c * a;
            }
        }
    }
}

/// The old punch (`v2` 0): the bar as a compositor layer (`Blend::Normal`).
impl Layer for ShoutRed {
    fn render(&mut self, ctx: &Ctx, out: &mut [Px]) {
        self.advance(ctx.dt, ctx.inputs);
        let n = out.len();
        if n == 0 || self.height.value <= 0.0 || self.strength <= 0.0 {
            return;
        }
        for (i, px) in out.iter_mut().enumerate() {
            let a = self.alpha(i, n);
            if a <= 0.0 {
                break;
            }
            *px = Px::rgba(SHOUT_RED[0], SHOUT_RED[1], SHOUT_RED[2], a);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const DT: f32 = 1.0 / 30.0;

    fn inputs(level: f32, shout: f32) -> Inputs {
        Inputs { shout_level: level, shout, ..Default::default() }
    }

    #[test]
    fn the_height_runs_from_040_at_a_minimal_confirmed_shout_to_085_at_a_full_one() {
        assert_eq!(height_for(0.0), 0.0);
        assert_eq!(height_for(DRIVE_FLOOR), 0.0);
        assert!((height_for(0.25) - 0.40).abs() < 1e-6);
        assert!((height_for(1.0) - 0.85).abs() < 1e-6);
        assert!((height_for(0.2) - 0.32).abs() < 1e-6, "voice only: in proportion");
        assert_eq!(height_for(f32::NAN), 0.0);
        let mut prev = 0.0;
        for k in 0..=100 {
            let h = height_for(k as f32 / 100.0);
            assert!(h >= prev, "monotonic at {k}");
            prev = h;
        }
    }

    #[test]
    fn it_rises_in_about_80_ms_and_is_gone_within_a_second_after_the_shout() {
        let mut r = ShoutRed::new(1.0);
        for _ in 0..3 {
            r.advance(DT, &inputs(1.0, 0.0)); // 100 ms
        }
        assert!(r.height() > 0.85 * 0.9, "up in 100 ms: {}", r.height());
        let mut t = 0.0;
        while r.height() > 0.0 && t < 3.0 {
            r.advance(DT, &inputs(0.0, 0.0));
            t += DT;
        }
        assert!(t <= 1.6, "the voice alone: gone {t} s after it stops");
    }

    #[test]
    fn paint_is_solid_red_below_the_edge_and_leaves_the_rest() {
        let mut r = ShoutRed::new(1.0);
        for _ in 0..30 {
            r.advance(DT, &inputs(1.0, 0.0));
        }
        let mut f = vec![0.2f32; 180 * 3];
        r.paint(&mut f);
        assert_eq!(&f[0..3], &[1.0, 0.0, 0.0]);
        assert_eq!(&f[149 * 3..150 * 3], &[1.0, 0.0, 0.0], "LED 149 < 0.85 x 180");
        assert_eq!(&f[160 * 3..161 * 3], &[0.2, 0.2, 0.2], "above the edge untouched");
        let mut off = ShoutRed::new(0.0);
        off.advance(DT, &inputs(1.0, 1.0));
        let mut g = vec![0.2f32; 30];
        off.paint(&mut g);
        assert!(g.iter().all(|&v| v == 0.2), "strength 0 paints nothing");
    }
}
