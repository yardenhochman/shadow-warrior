//! The victory finale (the sim's `finale()` in presets.js), one column at a time.
//!
//! [`VICTORY_DUR`] s: the shadow's crimson floods the column and shatters (0.25-0.9 s), the
//! winner's colours rise from the floor and build to the climax ([`VICTORY_CLIMAX`]), the climax
//! burst, then a calm golden afterglow that fades out. [`Style`] changes the build.
use crate::math::DetMath;
use super::super::rig::{fract, hash, hsv, phase, smooth, Rig};

/// Length of the finale in seconds (the sim's `VICTORY.dur`).
pub const VICTORY_DUR: f32 = 6.5;
/// Climax moment in seconds (the sim's `VICTORY.climax`).
pub const VICTORY_CLIMAX: f32 = 2.4;
/// The shadow's colour.
const SHADOW_HUE: f32 = 352.0;

/// How the winner's colours build towards the climax.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Style {
    /// Spark fountains (inferno).
    Fountain,
    /// Ice crystals and a cold crest (ice / ghost).
    Crystal,
    /// A storm of bolts (storm).
    Bolts,
    /// Racing chasers (neon dojo).
    Chase,
    /// Block power-up (retro arcade).
    Pixels,
}

fn w(win: &[f32], i: usize) -> f32 {
    win[i % win.len()]
}

/// Draw the finale at age `a` (of `dur` seconds) into the effect buffers of `r`.
pub fn draw(r: &mut Rig, a: f32, dur: f32, style: Style, win: &[f32]) {
    let c = r.cf;
    let ci = r.col;
    let nb = Rig::NB;
    if a < 0.25 {
        // freeze: everything goes the shadow's colour
        r.dim_all(0.04);
        r.band_s(0.0, 1.0, hsv(SHADOW_HUE, 0.95, 1.0), 0.7 * smooth(a / 0.08), 0.01);
        return;
    }
    if a < 0.9 {
        // shatter: crimson shards break apart and fall, hot white cracks; the winner's glow wakes at the floor
        let a_s = a - 0.25;
        r.dim_all(0.04);
        r.band_s(
            0.0,
            0.04 + 0.12 * smooth((a_s - 0.25) / 0.4),
            hsv(w(win, ci), 0.9, 1.0),
            0.3 * smooth((a_s - 0.2) / 0.4),
            0.04,
        );
        for s in 0..8 {
            let sf = s as f32;
            let (a0, b0) = (sf / 8.0, (sf + 1.0) / 8.0);
            let h = hash(c * 9.0 + sf, 3.0);
            let dx = -(0.05 + 0.35 * h) * a_s - 0.8 * a_s * a_s * (0.3 + h);
            let gap = 0.008 + 0.035 * (a_s * 3.0).min(1.0);
            let env = 1.0 - smooth(a_s / 0.62);
            r.band_s(a0 + gap + dx, b0 - gap + dx, hsv(SHADOW_HUE + 14.0 * h, 0.95, 1.0), 0.65 * env, 0.006);
            if a_s < 0.35 {
                r.blob(b0 + dx, 0.008, [1.0, 0.9, 0.85], 0.7 * (1.0 - a_s / 0.35));
            }
        }
        return;
    }
    if a < VICTORY_CLIMAX {
        // build: the winner's colours rise, taller and faster towards the climax
        let q = (a - 0.9) / (VICTORY_CLIMAX - 0.9);
        r.dim_all(0.05);
        let hue = w(win, ci);
        let top = 0.15 + 0.85 * smooth(q);
        match style {
            Style::Pixels => {
                let nbt = (top * nb as f32).floor() as i32;
                for b in 0..=nbt {
                    r.block(b, hsv(w(win, b as usize + ci), 0.95, 1.0), 0.3 + 0.35 * q);
                }
                if ((a * 10.0).floor() as i64) % 2 != 0 {
                    r.block(nbt + 1, [1.0, 1.0, 1.0], 0.6);
                }
                return;
            }
            _ => r.band_s(0.0, top, hsv(hue, 0.9, 1.0), 0.1 + 0.22 * q, 0.04),
        }
        match style {
            Style::Crystal => {
                for k in 0..6 {
                    let x = top * hash(c, k as f32 + (a * 6.0).floor());
                    r.blob(x, 0.012, [0.85, 0.92, 1.0], 0.6 * q);
                }
                r.band_s(top - 0.04, top, hsv(w(win, ci + 1), 0.4, 1.0), 0.7, 0.01);
            }
            Style::Bolts => {
                if hash(c, (a * (6.0 + 18.0 * q)).floor()) > 0.72 - 0.25 * q {
                    for i in 0..r.n {
                        let x = r.x(i);
                        if x < top && hash(c + a, (x * 12.0).floor()) > 0.3 {
                            r.add_px(i, hsv(hue, 0.35, 1.0), 0.8);
                        }
                    }
                }
            }
            Style::Chase => {
                for k in 0..3 {
                    let x = fract(a * (0.8 + 2.5 * q) + k as f32 / 3.0 + c * 0.25) * top;
                    r.band_s(x - 0.025, x + 0.025, hsv(w(win, k + ci), 0.85, 1.0), 0.85, 0.005);
                }
            }
            Style::Fountain | Style::Pixels => {
                for k in 0..5 {
                    let ph = phase(a, c, k as f32, 1.0 + 2.5 * q);
                    r.blob(ph * top * 1.05, 0.02, hsv(w(win, k + ci), 0.6, 1.0), 0.8 * (1.0 - ph * 0.5));
                }
            }
        }
        r.blob(top, 0.03, hsv(hue, 0.3, 1.0), 0.6 + 0.3 * q);
        return;
    }
    let ac = a - VICTORY_CLIMAX;
    let end_fade = 1.0 - smooth((a - (dur - 1.4)) / 1.4);
    if ac < 0.6 {
        // climax: the column erupts in the winner's colours with a white-gold flash
        r.dim_all(0.15);
        r.band_s(0.0, 1.0, hsv(45.0, 0.25, 1.0), 0.9 * (-ac / 0.1).exp_d(), 0.01);
        let len = win.len() as f32;
        for (k, &h) in win.iter().enumerate() {
            let x = fract(k as f32 / len + ac * 1.6 + c * 0.11);
            if style == Style::Pixels {
                r.block((x * nb as f32).floor() as i32, hsv(h, 0.9, 1.0), 0.7 * (-ac / 0.4).exp_d());
            } else {
                r.band_s(x - 0.07, x + 0.07, hsv(h, 0.85, 1.0), 0.65 * (-ac / 0.4).exp_d(), 0.03);
            }
        }
    }
    // afterglow: calm golden breathing, brightest at the floor, slow sparkles, fading to the end
    let k = 0.32 * smooth((ac - 0.15) / 0.5) * end_fade * (0.8 + 0.2 * (ac * 2.2).sin_d());
    if ac > 0.15 {
        r.dim_all((1.0 - 4.0 * k).max(0.15));
    }
    for s in 0..4 {
        let sf = s as f32;
        r.band_s(sf / 4.0, (sf + 1.0) / 4.0, hsv(40.0 + 4.0 * sf, 0.8 - 0.1 * sf, 1.0), k * (1.0 - 0.18 * sf), 0.12);
    }
    for j in 0..3 {
        let ph = phase(ac, c, j as f32, 0.35);
        r.blob(ph, 0.012, hsv(48.0, 0.35, 1.0), 1.6 * k * (std::f32::consts::PI * ph).sin_d());
    }
}
