//! The COOLDOWN look (Yarden 5.12): the strip's light fades slowly out over the cooldown, in the colour of the
//! scene the fight ran in (the accent colour of its preset; the classic fight is ember orange).
//!
//! Pure function of the progress 0..1 through the cooldown, so the brain (dt summed per frame) and the
//! simulator (the arena's `cooldownRemainingSec`) draw the same frame. The brightness only ever goes down:
//! `START_LEVEL * (1 - progress)`, a gentle gradient (a little brighter at LED 0 than at the end) and no flicker.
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
}
