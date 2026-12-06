//! The SHOUT **charging tank** (Yarden 6.12, docs/LEDS.md "SHOUT look"): the whole SHOUT look is this one layer.
//!
//! * A clean, solid fill in the scene's shout colour ([`crate::presets::shout_colour`]: storm blue, inferno orange, neon
//!   pink ...) rises from LED 0 with the SHOUT bar (`inputs.energy`). Every LED below the head has the same colour; the
//!   fill gets brighter and whiter as it rises (`whiten`).
//! * The head is one LED: the fill colour lifted toward white at full brightness, the brightest point of the strip.
//! * Final stretch: from `flicker_at` of the bar (0.88) until full, the whole fill (head included) switches between
//!   white, yellow and red at `flicker_hz` colour changes a second (8: each colour holds 125 ms, about 4 frames at the
//!   bridge's 30 fps, so the per-LED max fold of a skipped frame never hides a colour). It starts on white.
//! * Full bar: the whole strip blasts white and fades over `blast_sec` ([`Blast`]). In the game FIGHT starts at that
//!   moment, so the FIGHT scene plays the same blast over its first frames (`ArenaScene::blast`).
//!
//! No sparks, flames, arcs or per-LED noise: the frame is a pure function of the bar level and the time in the final
//! stretch, so the brain and the simulator (wasm) draw the same bytes.
use crate::layer::{Ctx, Layer};
use crate::px::Px;

/// The tunables (`led.shout_whiten`, `led.shout_flicker_at`, `led.shout_flicker_hz`, `led.shout_blast_sec`).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct ShoutTankStyle {
    /// How white the fill is on a full bar, 0..1 (0 = the pure shout colour all the way; it still gets brighter).
    pub whiten: f32,
    /// Bar level 0.5..1 from which the fill flickers white / yellow / red (1 = never).
    pub flicker_at: f32,
    /// Colour changes per second in that final stretch, 2..20.
    pub flicker_hz: f32,
    /// Seconds the full-bar blast takes to fade, 0..5 (0 = no blast).
    pub blast_sec: f32,
}

impl Default for ShoutTankStyle {
    fn default() -> Self {
        ShoutTankStyle { whiten: 0.6, flicker_at: 0.88, flicker_hz: 8.0, blast_sec: 1.2 }
    }
}

impl ShoutTankStyle {
    /// Accepted ranges (non-finite values fall back to the defaults).
    pub fn clamped(self) -> ShoutTankStyle {
        let d = ShoutTankStyle::default();
        let f = |x: f32, lo: f32, hi: f32, def: f32| if x.is_finite() { x.clamp(lo, hi) } else { def };
        ShoutTankStyle {
            whiten: f(self.whiten, 0.0, 1.0, d.whiten),
            flicker_at: f(self.flicker_at, 0.5, 1.0, d.flicker_at),
            flicker_hz: f(self.flicker_hz, 2.0, 20.0, d.flicker_hz),
            blast_sec: f(self.blast_sec, 0.0, 5.0, d.blast_sec),
        }
    }
}

/// The final stretch's colours, in order: white, yellow, red.
pub const FLICKER_COLOURS: [[f32; 3]; 3] = [[1.0, 1.0, 1.0], [1.0, 0.8, 0.0], [1.0, 0.0, 0.0]];
/// Brightness of the fill below the head on an empty / a full bar (the head is always 1). At the home strip's WLED bus
/// brightness 37 a channel at 0.8 has about 17 duty levels, so the bridge's dither (neighbours one level apart) moves an
/// LED by about 6 % and the fill reads as one continuous line (Yarden 6.12); at 0.6 (8-9 levels) it was 12-17 %.
const BODY_LO: f32 = 0.8;
const BODY_HI: f32 = 1.0;
/// White share of the head on top of the fill's own.
const HEAD_WHITE: f32 = 0.4;
/// Brightness of the fill below the head in the final stretch (the head is the colour at full).
const FLICKER_BODY: f32 = 0.9;
/// A bar at least this full is full (the arena's own `FULL_EPS` is in points).
const FULL_AT: f32 = 0.999;

/// The full-bar blast: white over the whole strip, held for a fifth of its length, then an eased fade.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Blast {
    /// Seconds since it started; `None` = not playing.
    age: Option<f32>,
    sec: f32,
}

impl Blast {
    /// Start (or restart) a blast of `sec` seconds; 0 = none.
    pub fn start(&mut self, sec: f32) {
        self.sec = sec;
        self.age = (sec > 0.0).then_some(0.0);
    }

    /// Advance by `dt` seconds.
    pub fn advance(&mut self, dt: f32) {
        if let Some(a) = self.age {
            let a = a + dt.max(0.0);
            self.age = (a < self.sec).then_some(a);
        }
    }

    pub fn active(&self) -> bool {
        self.age.is_some()
    }

    /// White share 0..1 of this frame.
    pub fn level(&self) -> f32 {
        let Some(a) = self.age else { return 0.0 };
        let hold = 0.2 * self.sec;
        if a <= hold {
            return 1.0;
        }
        let k = (1.0 - (a - hold) / (self.sec - hold).max(1e-3)).clamp(0.0, 1.0);
        k * k
    }
}

/// The fill colour below the head at bar level `x` (0..1, below the final stretch).
pub fn body_colour(colour: [f32; 3], whiten: f32, x: f32) -> [f32; 3] {
    let x = x.clamp(0.0, 1.0);
    let w = whiten.clamp(0.0, 1.0) * x * x.sqrt();
    let v = BODY_LO + (BODY_HI - BODY_LO) * x;
    colour.map(|c| v * (c + (1.0 - c) * w))
}

/// The head colour at bar level `x`: the fill colour, whiter, at full brightness (never darker than the body in any channel).
pub fn head_colour(colour: [f32; 3], whiten: f32, x: f32) -> [f32; 3] {
    let x = x.clamp(0.0, 1.0);
    let w = (whiten.clamp(0.0, 1.0) * x * x.sqrt() + HEAD_WHITE).min(1.0);
    colour.map(|c| c + (1.0 - c) * w)
}

/// The tank layer of one strip.
pub struct ShoutTank {
    colour: [f32; 3],
    style: ShoutTankStyle,
    /// Seconds in the final stretch (`None` = below it).
    stretch: Option<f32>,
    blast: Blast,
    /// The blast fired for this full bar (re-armed once the bar is below the final stretch again).
    fired: bool,
}

impl ShoutTank {
    pub fn new(colour: [f32; 3], style: ShoutTankStyle) -> Self {
        ShoutTank { colour, style: style.clamped(), stretch: None, blast: Blast::default(), fired: false }
    }

    /// Index 0..3 into [`FLICKER_COLOURS`] after `secs` seconds in the final stretch at `hz` changes a second.
    pub fn flicker_index(secs: f32, hz: f32) -> usize {
        ((secs.max(0.0) * hz) as u64 % 3) as usize
    }
}

impl Layer for ShoutTank {
    fn render(&mut self, ctx: &Ctx, out: &mut [Px]) {
        let n = out.len();
        let dt = ctx.dt.max(0.0);
        let x = if ctx.inputs.energy.is_finite() { ctx.inputs.energy.clamp(0.0, 1.0) } else { 0.0 };
        let s = self.style;
        // the final stretch's clock: starts at 0 (white) on entering it, forgotten below it
        self.stretch = if x >= s.flicker_at && s.flicker_at < 1.0 { Some(self.stretch.map_or(0.0, |t| t + dt)) } else { None };
        // the blast: once per full bar
        self.blast.advance(dt);
        if x >= FULL_AT && !self.fired {
            self.fired = true;
            self.blast.start(s.blast_sec);
        } else if x < s.flicker_at.min(FULL_AT) {
            self.fired = false;
        }
        if n == 0 {
            return;
        }
        let (body, head) = match self.stretch {
            Some(t) => {
                let c = FLICKER_COLOURS[Self::flicker_index(t, s.flicker_hz)];
                (c.map(|v| v * FLICKER_BODY), c)
            }
            None => (body_colour(self.colour, s.whiten, x), head_colour(self.colour, s.whiten, x)),
        };
        let lit = if x > 0.0 { ((x * n as f32).ceil() as usize).clamp(1, n) } else { 0 };
        let a = self.blast.level();
        for (i, px) in out.iter_mut().enumerate() {
            let c = if i + 1 < lit {
                body
            } else if i + 1 == lit {
                head
            } else {
                [0.0; 3]
            };
            *px = Px::opaque(c.map(|v| v + (1.0 - v) * a));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::layer::Inputs;

    fn frame(t: &mut ShoutTank, x: f32, dt: f32, n: usize) -> Vec<[f32; 3]> {
        let inputs = Inputs { energy: x, ..Default::default() };
        let mut out = vec![Px::CLEAR; n];
        t.render(&Ctx { dt, inputs: &inputs }, &mut out);
        out.iter().map(|p| [p.r, p.g, p.b]).collect()
    }

    #[test]
    fn the_blast_holds_then_fades_and_ends() {
        let mut b = Blast::default();
        b.start(1.0);
        assert_eq!(b.level(), 1.0);
        b.advance(0.19);
        assert_eq!(b.level(), 1.0, "held for a fifth");
        b.advance(0.41);
        let mid = b.level();
        assert!(mid > 0.1 && mid < 0.5, "fading: {mid}");
        b.advance(0.5);
        assert!(!b.active() && b.level() == 0.0);
        b.start(0.0);
        assert!(!b.active(), "0 s = no blast");
    }

    #[test]
    fn empty_bar_is_dark_and_a_sliver_lights_one_led() {
        let mut t = ShoutTank::new([1.0, 0.4, 0.0], ShoutTankStyle::default());
        assert!(frame(&mut t, 0.0, 0.033, 180).iter().all(|p| *p == [0.0; 3]));
        let f = frame(&mut t, 0.001, 0.033, 180);
        assert!(f[0] != [0.0; 3] && f[1..].iter().all(|p| *p == [0.0; 3]));
    }

    #[test]
    fn style_clamps_and_rejects_nan() {
        let s = ShoutTankStyle { whiten: 3.0, flicker_at: 0.1, flicker_hz: f32::NAN, blast_sec: -1.0 }.clamped();
        assert_eq!(s, ShoutTankStyle { whiten: 1.0, flicker_at: 0.5, flicker_hz: 8.0, blast_sec: 0.0 });
    }
}
