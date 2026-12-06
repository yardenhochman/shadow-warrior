//! The STANDBY breath (docs/GAME.md "Red breath", Yarden 6.12: "the light in standby should be the breaths we talked
//! about"): the whole strip breathes slowly in one colour (red by default) between a floor and a peak, a raised cosine,
//! never dark and never a corner at the turn. It starts at dark and eases in over [`EASE_IN_SEC`], so the cut from the
//! cooldown's empty strip (or from OFF) is never a black-to-bright jump.
//!
//! Before 6.12 STANDBY was a built-in WLED effect (a red Solid multiplied by a white-to-grey Fade at master brightness
//! `standby_brightness`); on the home strip (bus brightness 37) its sim twin peaked at ~5/255 duty and read as black.
//! Now the brain streams this look as UDP realtime like SHOUT / FIGHT / COOLDOWN, and the simulator draws the same bytes
//! through the wasm build. Pure function of the time since STANDBY began, so the frame rate does not matter.
use crate::math::DetMath;
use crate::presets::rig::hsv;

/// The look's tunables (`led.standby_*`), all display-space levels 0..1.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct BreathStyle {
    /// Hue of the colour, degrees (0 = red), full saturation.
    pub hue: f32,
    /// One breath (trough to trough), seconds.
    pub period_sec: f32,
    /// Level at the bottom of the breath (never dark: above 0).
    pub floor: f32,
    /// Level at the top of the breath.
    pub peak: f32,
}

/// Red, 6.6 s (the spec's breath: WLED Fade at speed 0, 6.55 s), from 0.35 to 0.8: at the home strip's bridge
/// (brightness 0.7, gamma 2.2) and WLED bus brightness 37 the peak is ~16/255 duty, the trough ~2/255, a readable glow.
impl Default for BreathStyle {
    fn default() -> Self {
        BreathStyle { hue: 0.0, period_sec: 6.6, floor: 0.35, peak: 0.8 }
    }
}

/// Seconds the light takes to ease in from dark when STANDBY begins.
pub const EASE_IN_SEC: f32 = 2.5;
/// Shortest breath accepted, seconds (a smaller period is clamped: no strobe from a typo).
pub const MIN_PERIOD_SEC: f32 = 1.0;

impl BreathStyle {
    /// The period actually used (clamped, finite).
    pub fn period(&self) -> f32 {
        if self.period_sec.is_finite() { self.period_sec.max(MIN_PERIOD_SEC) } else { BreathStyle::default().period_sec }
    }

    /// The colour at full level, display space.
    pub fn colour(&self) -> [f32; 3] {
        hsv(if self.hue.is_finite() { self.hue } else { 0.0 }, 1.0, 1.0)
    }

    /// Level 0..1 at `elapsed_sec` since STANDBY began: dark at 0, eased up to the floor over [`EASE_IN_SEC`], then a
    /// raised cosine from the floor to the peak and back, one period per breath.
    pub fn level(&self, elapsed_sec: f32) -> f32 {
        let t = if elapsed_sec.is_finite() { elapsed_sec.max(0.0) } else { 0.0 };
        let c = |x: f32| if x.is_finite() { x.clamp(0.0, 1.0) } else { 0.0 };
        let (lo, hi) = (c(self.floor).min(c(self.peak)), c(self.floor).max(c(self.peak)));
        if t < EASE_IN_SEC {
            // from dark up to the floor; the breath then starts at its bottom, where its slope is zero
            let e = t / EASE_IN_SEC;
            return lo * e * e * (3.0 - 2.0 * e);
        }
        let wave = 0.5 - 0.5 * (core::f32::consts::TAU * (t - EASE_IN_SEC) / self.period()).cos_d();
        lo + (hi - lo) * wave
    }

    /// `elapsed_sec` wrapped to the same frame (after the ease-in, whole periods are dropped), so a scene that runs for
    /// days keeps a precise f32 clock.
    pub fn wrap(&self, elapsed_sec: f32) -> f32 {
        let p = self.period();
        if elapsed_sec.is_finite() && elapsed_sec > EASE_IN_SEC + 2.0 * p {
            EASE_IN_SEC + p + (elapsed_sec - EASE_IN_SEC).rem_euclid(p)
        } else {
            elapsed_sec
        }
    }
}

/// One strip of `len` LEDs, `len * 3` RGB bytes (LED 0 first) into `out` (cleared first).
pub fn render(style: &BreathStyle, len: usize, elapsed_sec: f32, out: &mut Vec<u8>) {
    out.clear();
    let k = style.level(elapsed_sec);
    let colour = style.colour();
    for _ in 0..len {
        for ch in colour {
            out.push((ch * k * 255.0).round().clamp(0.0, 255.0) as u8);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// FNV-1a over the frames of `testdata/standby_golden.txt` (the simulator's `led_parity.mjs` hashes the wasm the same way).
    pub(crate) fn golden_hash(style: &BreathStyle) -> u32 {
        let mut h: u32 = 0x811c_9dc5;
        let mut f = Vec::new();
        for k in 0..GOLDEN_FRAMES {
            render(style, 180, (k + 1) as f32 * GOLDEN_DT, &mut f);
            for b in &f {
                h = (h ^ *b as u32).wrapping_mul(0x0100_0193);
            }
        }
        h
    }
    const GOLDEN_FRAMES: usize = 600;
    const GOLDEN_DT: f32 = 1.0 / 30.0;

    fn mean(style: &BreathStyle, t: f32) -> f32 {
        let mut f = Vec::new();
        render(style, 180, t, &mut f);
        f.chunks(3).map(|p| p[0] as f32).sum::<f32>() / 180.0
    }

    #[test]
    fn starts_dark_and_eases_in_without_a_jump() {
        let s = BreathStyle::default();
        assert_eq!(s.level(0.0), 0.0);
        let mut last = 0.0;
        for k in 1..=(10.0 / GOLDEN_DT) as usize {
            let v = mean(&s, k as f32 * GOLDEN_DT);
            assert!((v - last).abs() <= 3.0, "frame {k}: {last} -> {v}");
            last = v;
        }
    }

    #[test]
    fn breathes_between_floor_and_peak_in_one_period() {
        let s = BreathStyle::default();
        let p = s.period_sec;
        let (mut lo, mut hi) = (f32::MAX, 0.0f32);
        for k in 0..2000 {
            let t = EASE_IN_SEC + k as f32 * 0.01;
            let v = s.level(t);
            lo = lo.min(v);
            hi = hi.max(v);
            assert!((v - s.level(t + p)).abs() < 1e-4, "periodic at {t}");
        }
        assert!((hi - s.peak).abs() < 1e-3 && (lo - s.floor).abs() < 0.01, "{lo}..{hi}");
        let e = EASE_IN_SEC;
        assert!((s.level(e + p / 2.0) - s.peak).abs() < 1e-4 && (s.level(e + 2.0 * p) - s.floor).abs() < 1e-4, "peak at half a breath, floor at a whole");
    }

    #[test]
    fn red_by_default_and_the_hue_moves_it() {
        let mut f = Vec::new();
        render(&BreathStyle::default(), 3, EASE_IN_SEC + 3.3, &mut f);
        assert!(f[0] > 150 && f[1] == 0 && f[2] == 0, "{f:?}");
        render(&BreathStyle { hue: 240.0, ..Default::default() }, 3, EASE_IN_SEC + 3.3, &mut f);
        assert!(f[2] > 150 && f[0] == 0 && f[1] == 0, "{f:?}");
    }

    #[test]
    fn bad_values_stay_safe() {
        let s = BreathStyle { hue: f32::NAN, period_sec: 0.0, floor: -1.0, peak: 7.0 };
        for k in 0..500 {
            let v = s.level(k as f32 * 0.05);
            assert!((0.0..=1.0).contains(&v), "{v}");
        }
        assert_eq!(s.period(), MIN_PERIOD_SEC);
        let swapped = BreathStyle { floor: 0.8, peak: 0.3, ..Default::default() };
        assert!((swapped.level(EASE_IN_SEC + 3.0) - 0.3).abs() < 0.6);
        assert_eq!(BreathStyle::default().level(f32::INFINITY), 0.0);
    }

    #[test]
    fn wrap_keeps_the_frame() {
        let s = BreathStyle::default();
        for t in [0.5f64, 10.0, 20.0, 3600.25, 86_400.5] {
            let w = s.wrap(t as f32);
            assert!(w <= EASE_IN_SEC + 2.0 * s.period_sec + 1e-3);
            // the exact level, in f64: the unwrapped f32 clock is what drifts after a day
            let p = s.period_sec as f64;
            let wave = 0.5 - 0.5 * (std::f64::consts::TAU * (t - EASE_IN_SEC as f64) / p).cos_d();
            let want = if t < EASE_IN_SEC as f64 { s.level(t as f32) as f64 } else { s.floor as f64 + (s.peak - s.floor) as f64 * wave };
            assert!((s.level(w) as f64 - want).abs() < 0.01, "{t}: {} vs {want}", s.level(w));
        }
    }

    /// The bytes the simulator draws through the wasm build (`simulator/web/test/led_parity.mjs`) and the brain streams.
    #[test]
    fn golden_frames() {
        let want = include_str!("../testdata/standby_golden.txt").trim();
        let got = format!("{:08x}", golden_hash(&BreathStyle::default()));
        assert_eq!(got, want, "standby frames changed: update testdata/standby_golden.txt if this is intended");
    }
}
