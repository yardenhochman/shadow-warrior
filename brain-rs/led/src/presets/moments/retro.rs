//! Retro arcade moments (presets.js `PRESETS.retro`): idle = insert coin, blinking blocks and a
//! scanline sweep, open = READY? 3-2-1 blinks, then FIGHT! blocks fill, victory = crimson shatter,
//! block power-up, golden high score.
use crate::math::DetMath;
use super::super::rig::{fract, hsv, smooth, Rig};
use super::finale::Style;
use super::Moments;

pub(super) const MOMENTS: Moments = Moments {
    idle_name: "Insert coin: blinking blocks, scanline sweep",
    open_name: "READY? 3-2-1 blinks, then FIGHT! blocks fill",
    open_dur: 1.8,
    open_hit: (0.35, 0.45),
    victory_name: "Crimson shatter, block power-up, golden high score",
    style: Style::Pixels,
    win: &[0.0, 52.0, 112.0, 232.0, 300.0],
    idle,
    open,
};

const NB: i32 = Rig::NB;

fn idle(r: &mut Rig, t: f32) {
    let ci = r.col as i32;
    let scan = fract(t * 0.25) * NB as f32;
    let blink = ((t * 1.2).floor() as i32) % 2;
    let hue = [232.0, 300.0, 52.0, 112.0][r.col % 4];
    r.fill_blocks(|b, _| {
        let s = (1.0 - (b as f32 - scan).abs() / 1.2).max(0.0);
        let coin = if (b == 5 || b == 6) && (ci + b + blink) % 2 != 0 { 0.22 } else { 0.0 };
        hsv(hue, 0.9, 0.05 + 0.35 * s + coin)
    });
}

fn open(r: &mut Rig, a: f32) {
    r.dim_all(if a < 1.0 { 0.08 } else { 0.08 + 0.92 * smooth((a - 1.0) / 0.8) });
    if a < 0.35 {
        let on = ((a / 0.117).floor() as i32) % 2 == 0;
        for b in [5, 6] {
            r.block(b, hsv(52.0, 0.9, 1.0), if on { 0.8 } else { 0.0 });
        }
        return;
    }
    let ab = a - 0.35;
    let nb = ((ab * 30.0).floor() as i32).min(NB);
    let env = (-ab / 0.6).exp_d();
    let ci = r.col as i32;
    for b in NB - nb..NB {
        let hue = [0.0, 52.0, 112.0, 232.0, 300.0][((b + ci) % 5) as usize];
        r.block(b, hsv(hue, 0.9, 1.0), 0.7 * env);
    }
}
