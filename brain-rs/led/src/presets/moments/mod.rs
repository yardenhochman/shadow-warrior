//! The preset "moments" the arena shows outside SHOUT and FIGHT, ported from the simulator's design
//! sandbox (`simulator/web/js/presets.js`): each preset's **idle** look, its **fight start** ("open",
//! 1.6 to 1.8 s) and its **victory** finale after a knock-out ([`finale`], 6.5 s).
//!
//! Opt-in: nothing in the brain's realtime loop or in [`crate::arena::ArenaScene`] draws these, so the
//! SHOUT / FIGHT frames (and `golden.txt`) do not change. The simulator draws them through the wasm
//! `MomentRenderer` when "Preset moments" is on (docs/LEDS.md "Preset moments").
//!
//! The open and the victory play over the preset's own FIGHT ambient (the sim draws them as effects
//! over the fight), so a [`MomentLayer`] renders the whole strip by itself: the ambient
//! (`Look::fight`, with the open's rage kick) dimmed and lit by the moment, capped like every preset
//! frame. Like the presets, every strip draws only its own column; the column number varies phases.
mod finale;
mod ice;
mod inferno;
mod neon;
mod retro;
mod storm;
#[cfg(test)]
mod tests;

pub use finale::{Style, VICTORY_CLIMAX, VICTORY_DUR};

use super::rig::{clamp01, Rig};
use super::{Look, PresetId};
use crate::blend::Blend;
use crate::layer::{Ctx, Inputs, Layer};
use crate::layout::append_strip;
use crate::math::DetMath;
use crate::px::Px;
use crate::{ColumnLayout, Compositor};

/// Mean channel level cap, as every preset frame (`PresetLayer`).
const FRAME_CAP: f32 = 0.72;
/// Rage of the fight ambient under the victory (the fight was hot when the shadow fell).
const VICTORY_RAGE: f32 = 0.6;

/// Which moment.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Moment {
    /// The arena is empty / waiting (the sim's IDLE and SUSPENDED).
    Idle,
    /// FIGHT starts.
    Open,
    /// The shadow was knocked out.
    Victory,
}

impl Moment {
    pub const ALL: [Moment; 3] = [Moment::Idle, Moment::Open, Moment::Victory];
    pub fn as_str(self) -> &'static str {
        match self {
            Moment::Idle => "idle",
            Moment::Open => "open",
            Moment::Victory => "victory",
        }
    }
    pub fn parse(s: &str) -> Option<Moment> {
        match s.trim().to_ascii_lowercase().as_str() {
            "idle" => Some(Moment::Idle),
            "open" | "fight_start" | "fightstart" => Some(Moment::Open),
            "victory" | "ko" => Some(Moment::Victory),
            _ => None,
        }
    }
}

/// One preset's moments (the sim's `PRESETS[id].idle / .open / .victory`).
pub(crate) struct Moments {
    idle_name: &'static str,
    open_name: &'static str,
    /// Length of the open in seconds.
    open_dur: f32,
    /// (age s, rage): the open kicks the fight ambient's rage up to this level at this age.
    open_hit: (f32, f32),
    victory_name: &'static str,
    style: Style,
    /// The winner's colours (hues) of the victory, by column.
    win: &'static [f32],
    /// Ambient: write the whole frame (`Rig::fill`, `glow`).
    idle: fn(&mut Rig, f32),
    /// Effect at age `a`: dims the fight ambient and adds light (`dim_all`, `band`, `blob`).
    open: fn(&mut Rig, f32),
}

fn moments(id: PresetId) -> &'static Moments {
    match id {
        PresetId::NeonDojo => &neon::MOMENTS,
        PresetId::Storm => &storm::MOMENTS,
        PresetId::RetroArcade => &retro::MOMENTS,
        PresetId::IceGhost => &ice::MOMENTS,
        PresetId::Inferno => &inferno::MOMENTS,
    }
}

/// The moment's name in `id` (as in the sim's Effects panel).
pub fn name(id: PresetId, moment: Moment) -> &'static str {
    let m = moments(id);
    match moment {
        Moment::Idle => m.idle_name,
        Moment::Open => m.open_name,
        Moment::Victory => m.victory_name,
    }
}

/// Length in seconds of a one-shot moment; `None` for the idle look (it runs until replaced).
pub fn duration(id: PresetId, moment: Moment) -> Option<f32> {
    match moment {
        Moment::Idle => None,
        Moment::Open => Some(moments(id).open_dur),
        Moment::Victory => Some(VICTORY_DUR),
    }
}

/// One preset moment on one strip. A one-shot (open, victory) reports `done()` at its end; after
/// that it keeps drawing the bare fight ambient.
pub struct MomentLayer {
    look: &'static dyn Look,
    m: &'static Moments,
    moment: Moment,
    rig: Rig,
    t: f32,
    kicked: bool,
    frame: Vec<[f32; 3]>,
}

impl MomentLayer {
    pub fn new(id: PresetId, moment: Moment, leds: usize, column: usize, columns: usize, bag_distance: f32) -> Self {
        let mut rig = Rig::new(leds, column, columns, bag_distance);
        if moment == Moment::Victory {
            rig.rage = VICTORY_RAGE;
        }
        MomentLayer { look: id.look(), m: moments(id), moment, rig, t: 0.0, kicked: false, frame: vec![[0.0; 3]; leds] }
    }

    /// Seconds since the moment started.
    pub fn age(&self) -> f32 {
        self.t
    }
}

impl Layer for MomentLayer {
    fn render(&mut self, ctx: &Ctx, out: &mut [Px]) {
        let dt = ctx.dt.max(0.0);
        self.t += dt;
        let t = self.t;
        let r = &mut self.rig;
        r.now = t;
        r.clear_all();
        r.clear_fx();
        match self.moment {
            Moment::Idle => (self.m.idle)(r, t),
            Moment::Open => {
                if !self.kicked && t >= self.m.open_hit.0 {
                    self.kicked = true;
                    r.rage = r.rage.max(self.m.open_hit.1);
                }
                self.look.fight(r, t);
                if t < self.m.open_dur {
                    (self.m.open)(r, t);
                }
            }
            Moment::Victory => {
                self.look.fight(r, t);
                if t < VICTORY_DUR {
                    finale::draw(r, t, VICTORY_DUR, self.m.style, self.m.win);
                }
            }
        }
        r.rage *= 0.72f32.powf_d(dt);
        r.compose(&mut self.frame, self.moment != Moment::Idle);
        let n = self.frame.len().max(1) as f32;
        let mean = self.frame.iter().map(|p| p[0] + p[1] + p[2]).sum::<f32>() / (3.0 * n);
        let k = if mean > FRAME_CAP { FRAME_CAP / mean } else { 1.0 };
        for (o, p) in out.iter_mut().zip(&self.frame) {
            *o = Px::opaque([clamp01(p[0] * k), clamp01(p[1] * k), clamp01(p[2] * k)]);
            if !(o.r.is_finite() && o.g.is_finite() && o.b.is_finite()) {
                *o = Px::opaque([0.0; 3]);
            }
        }
    }

    fn done(&self) -> bool {
        match self.moment {
            Moment::Idle => false,
            Moment::Open => self.t >= self.m.open_dur,
            Moment::Victory => self.t >= VICTORY_DUR,
        }
    }
}

/// A compositor that draws `moment` of `id` on one strip.
pub fn scene(layout: ColumnLayout, id: PresetId, moment: Moment) -> Compositor {
    let mut c = Compositor::new(layout.leds, 0);
    c.push(
        Box::new(MomentLayer::new(id, moment, layout.leds, layout.column, layout.columns_total, layout.bag_distance)),
        Blend::Normal,
        1.0,
    );
    c
}

/// One moment on every strip of the arena (the counterpart of `ArenaScene` for the moments).
pub struct MomentArena {
    id: PresetId,
    moment: Moment,
    strips: Vec<(ColumnLayout, Compositor)>,
    t: f32,
    inputs: Inputs,
}

impl MomentArena {
    pub fn new(id: PresetId, moment: Moment, strips: &[ColumnLayout]) -> Self {
        MomentArena {
            id,
            moment,
            strips: strips.iter().map(|l| (*l, scene(*l, id, moment))).collect(),
            t: 0.0,
            inputs: Inputs::default(),
        }
    }
    pub fn preset(&self) -> PresetId {
        self.id
    }
    pub fn moment(&self) -> Moment {
        self.moment
    }
    /// Seconds since the moment started.
    pub fn age(&self) -> f32 {
        self.t
    }
    /// A one-shot moment has played to its end (never for idle).
    pub fn done(&self) -> bool {
        duration(self.id, self.moment).is_some_and(|d| self.t >= d)
    }
    /// The next frame, `dt` s after the previous one: every strip in order, flipped for `reverse` strips.
    pub fn render(&mut self, dt: f32) -> Vec<u8> {
        let dt = dt.max(0.0);
        self.t += dt;
        let mut frame = Vec::with_capacity(self.strips.iter().map(|(l, _)| l.wired_leds() * 3).sum());
        for (layout, comp) in &mut self.strips {
            let rgb = comp.render(dt, &self.inputs);
            append_strip(&mut frame, rgb, layout);
        }
        frame
    }
}
