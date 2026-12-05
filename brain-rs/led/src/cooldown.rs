//! The COOLDOWN look (Yarden 5.12): the strip's light fades slowly out over the cooldown, in the colour of the
//! scene the fight ran in (the accent colour of its preset; the classic fight is ember orange).
//!
//! Pure function of the progress 0..1 through the cooldown, so the brain (dt summed per frame) and the
//! simulator (the arena's `cooldownRemainingSec`) draw the same frame. The brightness only ever goes down:
//! `START_LEVEL * (1 - progress)`, a gentle gradient (a little brighter at LED 0 than at the end) and no flicker.
//!
//! Since 5.12 (evening, Yarden: "a full yellow light that slowly empties, to show how much time is left") the
//! default COOLDOWN is the **drain** ([`render_drain`], tunable `led.cooldown_light`): the strip starts full in a warm
//! amber-yellow and empties from the top (LED n-1) down to LED 0, with a soft edge a few LEDs wide, to dark exactly when
//! the cooldown ends. `cooldown_light` 0 keeps the ember fade above, byte for byte.
use crate::presets::rig::hsv;
use crate::presets::PresetId;

/// Brightness at progress 0, 0..1: a calm glow, below the fight's own peaks.
pub const START_LEVEL: f32 = 0.55;
/// Hue of the classic (no preset) fight: the ember.
const EMBER_HUE: f32 = 20.0;

/// The colour the cooldown fades in: the first accent of the fight's preset (classic: ember), display space.
pub fn scene_colour(preset: Option<PresetId>) -> [f32; 3] {
    let hue = preset.and_then(|p| p.look().accents().first().copied()).unwrap_or(EMBER_HUE);
    hsv(hue, 0.85, 1.0)
}

/// Mean-free brightness factor at `progress` (0 = cooldown just started, 1 = over); clamped.
pub fn level(progress: f32) -> f32 {
    START_LEVEL * (1.0 - if progress.is_finite() { progress.clamp(0.0, 1.0) } else { 1.0 })
}

/// Hue of the drain light: warm amber-yellow (not lemon: on the real strip the green channel at 70 % reads as amber).
const DRAIN_HUE: f32 = 42.0;
/// Peak brightness of the drain light at `cooldown_light` 1: moderate, so a full strip stays far below WLED's 1800 mA limit
/// (bridge brightness 0.7, WLED bus brightness 37; amber is red plus 70 % green, no blue).
pub const DRAIN_LEVEL: f32 = 0.6;
/// Width of the soft edge at the top of the light, in LEDs: the edge is a smooth ramp, never a one-LED step.
pub const DRAIN_EDGE_LEDS: f32 = 3.0;
/// The light eases in from dark over this many seconds after the cooldown starts, so the cut from the fight is not a jump.
pub const DRAIN_EASE_IN_SEC: f32 = 0.8;

/// The drain light's colour, display space.
pub fn drain_colour() -> [f32; 3] {
    hsv(DRAIN_HUE, 1.0, 1.0)
}

/// Brightness 0..1 of LED `i` of `len` at `progress` (0 = cooldown just started, 1 = over), before the colour and level.
/// The edge position runs linearly from `len + edge` (every LED full) to 0 (every LED dark), so the lit amount
/// (the sum over the LEDs) is `len * (1 - progress)`: half the strip at half the time, whatever the strip length.
pub fn drain_led(i: usize, len: usize, progress: f32) -> f32 {
    let p = if progress.is_finite() { progress.clamp(0.0, 1.0) } else { 1.0 };
    let edge = (1.0 - p) * (len as f32 + DRAIN_EDGE_LEDS);
    let x = ((edge - i as f32) / DRAIN_EDGE_LEDS).clamp(0.0, 1.0);
    x * x * (3.0 - 2.0 * x)
}

/// One strip of the drain light: `len * 3` RGB bytes (LED 0 first) into `out`. `elapsed_sec` is the time since the
/// cooldown began (the ease-in only; the level is a pure function of `progress`, so the frame rate does not matter);
/// `light` is `led.cooldown_light` 0..1, the brightness of the light.
pub fn render_drain(len: usize, progress: f32, elapsed_sec: f32, light: f32, out: &mut Vec<u8>) {
    out.clear();
    let e = if elapsed_sec.is_finite() { (elapsed_sec / DRAIN_EASE_IN_SEC).clamp(0.0, 1.0) } else { 1.0 };
    let ease = e * e * (3.0 - 2.0 * e);
    let k = DRAIN_LEVEL * light.clamp(0.0, 1.0) * ease;
    let colour = drain_colour();
    for i in 0..len {
        let b = drain_led(i, len, progress) * k;
        for c in colour {
            out.push((c * b * 255.0).round().clamp(0.0, 255.0) as u8);
        }
    }
}

/// The COOLDOWN strip: the drain light, or with `light` <= 0 the ember fade ([`render_strip`], byte-identical to before).
pub fn render(colour: [f32; 3], len: usize, progress: f32, elapsed_sec: f32, light: f32, out: &mut Vec<u8>) {
    if light > 0.0 {
        render_drain(len, progress, elapsed_sec, light, out);
    } else {
        render_strip(colour, len, progress, out);
    }
}

/// One strip of `len` LEDs at `progress`, `len * 3` RGB bytes (LED 0 first), appended to `out` after clearing it.
pub fn render_strip(colour: [f32; 3], len: usize, progress: f32, out: &mut Vec<u8>) {
    out.clear();
    let k = level(progress);
    for i in 0..len {
        let g = if len > 1 { 1.0 - 0.35 * i as f32 / (len - 1) as f32 } else { 1.0 };
        for c in colour {
            out.push((c * k * g * 255.0).round().clamp(0.0, 255.0) as u8);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn total(colour: [f32; 3], p: f32) -> u64 {
        let mut v = Vec::new();
        render_strip(colour, 180, p, &mut v);
        v.iter().map(|&b| b as u64).sum()
    }

    #[test]
    fn brightness_only_goes_down_and_ends_dark() {
        for p in PresetId::ALL.iter().map(|&p| Some(p)).chain([None]) {
            let c = scene_colour(p);
            let mut last = u64::MAX;
            for k in 0..=300 {
                let t = total(c, k as f32 / 300.0);
                assert!(t <= last, "{p:?} progress {k}/300: {t} > {last}");
                last = t;
            }
            assert!(total(c, 0.0) > 5000, "starts lit");
            assert_eq!(total(c, 1.0), 0, "ends dark");
        }
    }

    #[test]
    fn colour_is_the_scenes_not_white() {
        let c = scene_colour(None);
        assert!(c[0] > c[2] + 0.3, "ember is orange-red: {c:?}");
        assert_ne!(scene_colour(PresetId::ALL.first().copied()), scene_colour(PresetId::ALL.last().copied()), "presets differ");
    }

    /// Lit amount of the drain strip in LEDs (sum of LED brightness, full = `len`) at `progress`, long after the ease-in.
    fn lit(progress: f32, len: usize) -> f32 {
        (0..len).map(|i| drain_led(i, len, progress)).sum()
    }

    #[test]
    fn drain_starts_full_is_half_at_half_and_empty_at_the_end() {
        for len in [30, 180, 300] {
            let l = len as f32;
            assert!((lit(0.0, len) - l).abs() < 0.01, "start: every LED full ({len})");
            assert!((lit(0.5, len) - l / 2.0).abs() < 0.6, "half time, half the strip ({len}): {}", lit(0.5, len));
            assert!((lit(0.25, len) - 0.75 * l).abs() <= 1.5 && (lit(0.75, len) - 0.25 * l).abs() <= 1.5, "{len}: {} {}", lit(0.25, len), lit(0.75, len) /* off by at most w(0.5 - p) LEDs */);
            assert_eq!(lit(1.0, len), 0.0, "ends empty ({len})");
            let mut last = f32::MAX;
            for k in 0..=1000 {
                let v = lit(k as f32 / 1000.0, len);
                assert!(v <= last + 1e-4, "monotonic at {k}/1000: {v} > {last}");
                last = v;
            }
        }
    }

    #[test]
    fn drain_goes_from_the_top_down_with_a_soft_edge() {
        let len = 180;
        for k in 1..100 {
            let p = k as f32 / 100.0;
            let b: Vec<f32> = (0..len).map(|i| drain_led(i, len, p)).collect();
            assert!(b.windows(2).all(|w| w[0] >= w[1]), "bright at the bottom, dark at the top, p={p}");
            let soft = b.iter().filter(|&&v| v > 0.0 && v < 1.0).count();
            if b[0] >= 1.0 && b[len - 1] <= 0.0 {
                assert!((2..=4).contains(&soft), "the edge spans a few LEDs, not a step: {soft} at p={p}");
            }
            // no neighbouring LEDs differ by more than 60 %
            assert!(b.windows(2).all(|w| w[0] - w[1] < 0.6), "p={p}");
        }
    }

    #[test]
    fn drain_light_is_amber_yellow_and_moderate() {
        let mut v = Vec::new();
        render_drain(180, 0.0, 10.0, 1.0, &mut v);
        let (r, g, b) = (v[0] as f32, v[1] as f32, v[2] as f32);
        assert!(r > 100.0 && g > 0.5 * r && g < 0.9 * r && b == 0.0, "amber-yellow: {r} {g} {b}");
        assert!(r <= 0.6 * 255.0 + 1.0, "moderate peak");
        // estimated draw of a full strip at the bridge's 0.7 and WLED bus brightness 37/255: far below 1800 mA
        let ma: f32 = v.chunks(3).map(|c| c.iter().map(|&x| x as f32 / 255.0 * 20.0).sum::<f32>()).sum::<f32>() * 0.7 * 37.0 / 255.0;
        assert!(ma < 900.0, "{ma} mA est.");
        let mut half = Vec::new();
        render_drain(180, 0.0, 10.0, 0.5, &mut half);
        assert!(half[0] < v[0] && half[0] > 0, "cooldown_light scales the brightness");
    }

    #[test]
    fn drain_eases_in_without_a_black_or_jumping_frame() {
        let mut v = Vec::new();
        let mut last = 0u8;
        for k in 0..=60 {
            render_drain(180, 0.0, k as f32 / 60.0 * DRAIN_EASE_IN_SEC, 1.0, &mut v);
            assert!(v[0] >= last && v[0] - last <= 20, "smooth rise: {last} -> {}", v[0]);
            last = v[0];
        }
        render_drain(180, 0.0, 99.0, 1.0, &mut v);
        assert_eq!(v[0], last, "the ease ends at the full level");
        // a NaN or negative time never gives a black or broken strip mid-cooldown
        render_drain(180, 0.3, f32::NAN, 1.0, &mut v);
        assert!(v[0] > 0);
    }

    #[test]
    fn light_zero_is_the_old_ember_fade_byte_for_byte() {
        let (mut a, mut b) = (Vec::new(), Vec::new());
        for k in 0..=20 {
            let p = k as f32 / 20.0;
            render(scene_colour(None), 180, p, p * 30.0, 0.0, &mut a);
            render_strip(scene_colour(None), 180, p, &mut b);
            assert_eq!(a, b);
        }
        render(scene_colour(None), 180, 0.5, 15.0, 1.0, &mut a);
        render_strip(scene_colour(None), 180, 0.5, &mut b);
        assert_ne!(a, b, "on, it is the drain light");
    }
}
