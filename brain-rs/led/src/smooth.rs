//! Output smoothing for the real strip (Yarden 5.12: "the lights flicker a bit too much; in the simulator it looks good, the
//! problem is the real LEDs"; 6.12 he picked a 60 ms release, `led.out_release_ms`). The brain applies it per controller to
//! the bytes it sends WLED (services/wled_manager.rs), the simulator to the frame it sends the bridge (js/live.js, via
//! led-wasm), so both strips get the same envelope. Both run it in FIGHT only: SHOUT and WARMING frames go out as drawn.
//!
//! A per-LED temporal envelope on the final frame: **instant attack** (a flash, a punch head or a kick lands on the very frame it
//! is drawn, so the flash stays crisp) and an **exponential release** (a light that the next frame drops fades over `release_sec`
//! instead of cutting, so a pulse reads as a pulse on LEDs that show every frame). The envelope is `max(frame, held x decay)`
//! per channel, so it never dims a frame and never lights anything the frame does not.
//!
//! **Takeover frames pass through.** A frame that is one lit colour on every LED (the punch flash, `FlashTakeover`) and the
//! frame right after one are sent as drawn and reset the envelope: a background channel brighter than the flash colour would
//! otherwise stay in the flash's first frame (it would not be one colour), and the release would leave a dim one-colour tail
//! after it (a 130 ms flash read as ~170 ms on the wire). Seen 6.12 once the full-strip background lit the whole strip.
//!
//! `floor` (0..255, 0 = off) is the dim-floor snap: a channel whose frame value and envelope are both at or below it is 0.
//! Under about one duty level of the home strip (bus brightness 37, `simulator/live/bridge.py`) the bridge's dither can only
//! flicker such a light between 0 and 1, so a snap to dark trades a barely visible glow for a steady one.
//!
//! Like the rest of the crate: no allocation per frame, pure function of the frames and `dt`.

use crate::math::DetMath;

/// The smoother of one strip.
#[derive(Clone, Debug)]
pub struct OutputSmoother {
    release_sec: f32,
    floor: u8,
    held: Vec<f32>,
    /// The previous frame was a takeover (one lit colour on every LED).
    after_takeover: bool,
}

/// One lit colour on every LED (a takeover flash): RGB bytes, at least two LEDs, not black.
fn is_takeover(frame: &[u8]) -> bool {
    frame.len() >= 6 && frame[..3].iter().any(|&c| c > 0) && frame.chunks_exact(3).all(|p| p == &frame[..3])
}

impl OutputSmoother {
    /// `release_ms` 0 = no smoothing (frames pass through, bar the floor snap); `floor` 0 = no snap.
    pub fn new(release_ms: f32, floor: u8) -> Self {
        OutputSmoother { release_sec: (release_ms.max(0.0)) / 1000.0, floor, held: Vec::new(), after_takeover: false }
    }

    pub fn set(&mut self, release_ms: f32, floor: u8) {
        self.release_sec = release_ms.max(0.0) / 1000.0;
        self.floor = floor;
    }

    pub fn release_ms(&self) -> f32 {
        self.release_sec * 1000.0
    }

    /// Smooth `frame` (RGB bytes) in place; `dt` = seconds since the previous call.
    pub fn apply(&mut self, frame: &mut [u8], dt: f32) {
        if self.held.len() != frame.len() {
            self.held = frame.iter().map(|&b| b as f32).collect();
        }
        let takeover = is_takeover(frame);
        if takeover || self.after_takeover {
            // the flash and the frame after it: exactly as drawn (bar the floor snap), and the envelope starts from them
            self.after_takeover = takeover;
            for (h, b) in self.held.iter_mut().zip(frame.iter_mut()) {
                *h = *b as f32;
                if self.floor > 0 && *b <= self.floor {
                    *b = 0;
                }
            }
            return;
        }
        let k = if self.release_sec > 0.0 { (-dt.max(0.0) / self.release_sec).exp_d() } else { 0.0 };
        for (h, b) in self.held.iter_mut().zip(frame.iter_mut()) {
            let v = *b as f32;
            *h = if v >= *h * k { v } else { *h * k };
            if *h < 0.5 {
                *h = 0.0;
            }
            let o = h.round() as u8;
            *b = if self.floor > 0 && o <= self.floor && v <= self.floor as f32 { 0 } else { o };
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn run(s: &mut OutputSmoother, v: &[u8], dt: f32) -> Vec<u8> {
        let mut f = v.to_vec();
        s.apply(&mut f, dt);
        f
    }

    #[test]
    fn off_passes_frames_through() {
        let mut s = OutputSmoother::new(0.0, 0);
        assert_eq!(run(&mut s, &[200, 100, 5], 0.033), [200, 100, 5]);
        assert_eq!(run(&mut s, &[0, 0, 0], 0.033), [0, 0, 0]);
    }

    #[test]
    fn attack_is_instant_and_release_is_exponential() {
        let mut s = OutputSmoother::new(100.0, 0);
        assert_eq!(run(&mut s, &[0, 0, 0], 0.033), [0, 0, 0]);
        assert_eq!(run(&mut s, &[255, 255, 255], 0.033), [255, 255, 255], "the flash lands on its own frame");
        let a = run(&mut s, &[0, 0, 0], 0.1)[0] as f32; // one time constant later
        assert!((a - 255.0 * (-1.0f32).exp_d()).abs() <= 1.0, "{a}");
        let b = run(&mut s, &[0, 0, 0], 0.1)[0] as f32;
        assert!(b < a && b > 0.0);
        // a brighter frame wins again at once
        assert_eq!(run(&mut s, &[250, 0, 0], 0.033)[0], 250);
    }

    #[test]
    fn never_dims_a_frame_and_never_lights_a_dark_one_for_ever() {
        let mut s = OutputSmoother::new(90.0, 0);
        let mut f = vec![255u8; 3];
        s.apply(&mut f, 0.033);
        for _ in 0..60 {
            let o = run(&mut s, &[10, 0, 0], 0.033);
            assert!(o[0] >= 10);
        }
        let mut last = vec![0u8; 3];
        for _ in 0..40 {
            last = run(&mut s, &[0, 0, 0], 0.033);
        }
        assert_eq!(last, [0, 0, 0], "decayed below half a level: dark");
    }

    /// The punch flash over a bright background: its first frame is one colour (no brighter background channel held into it),
    /// and the frame after it is the drawn frame (no dim one-colour tail), then the release works again.
    /// A bug this still misses: a flash that is not one colour on the whole controller (a partial-strip takeover) is smoothed.
    #[test]
    fn a_takeover_flash_and_the_frame_after_it_pass_through() {
        let mut s = OutputSmoother::new(60.0, 0);
        let bg = [250u8, 40, 10].repeat(4);
        run(&mut s, &bg, 0.033);
        let flash = [230u8, 220, 200].repeat(4);
        assert_eq!(run(&mut s, &flash, 0.033), flash, "the flash's first frame is exactly the flash");
        assert_eq!(run(&mut s, &flash, 0.033), flash);
        let after = [0u8, 0, 0, 5, 5, 5, 100, 0, 0, 0, 0, 0];
        assert_eq!(run(&mut s, &after, 0.033), after, "no tail after the flash");
        let next = run(&mut s, &[0u8; 12], 0.033);
        assert!(next[6] > 0 && next[6] < 100, "the release is back after it: {next:?}");
        // black is not a takeover: a fade to dark still releases
        let mut s = OutputSmoother::new(60.0, 0);
        run(&mut s, &[200u8, 0, 0, 100, 0, 0], 0.033);
        assert!(run(&mut s, &[0u8; 6], 0.033)[0] > 0);
    }

    #[test]
    fn floor_snaps_dim_light_to_dark_but_not_a_fade_from_bright() {
        let mut s = OutputSmoother::new(0.0, 12);
        assert_eq!(run(&mut s, &[12, 7, 30], 0.033), [0, 0, 30]);
        let mut s = OutputSmoother::new(100.0, 12);
        run(&mut s, &[200, 200, 200], 0.033);
        // the envelope is still far above the floor: the dim frame value does not snap it
        assert!(run(&mut s, &[5, 5, 5], 0.033)[0] > 100);
    }
}
