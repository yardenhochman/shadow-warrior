//! Effect presets for SHOUT and FIGHT, ported from the browser simulator
//! (`simulator/web/js/presets.js`): neon dojo, storm, retro arcade, ice / ghost, inferno.
//!
//! * [`Look`] is one preset: its SHOUT ambient (energy bar look), its FIGHT ambient (driven by
//!   punch "rage") and its effect tables (jab / hook / heavy punches, the fight shout ripple).
//! * [`PresetLayer`] renders a preset for one strip as a normal compositor [`Layer`](super::Layer).
//! * [`pick_from`] chooses a random preset for a mode, never the one that just ran; [`PresetPicker`]
//!   holds the enabled list and the current preset per mode and switches on request (SHOUT start,
//!   FIGHT start, fight bar full). A switch is an instant cut: the scenes are simply rebuilt with
//!   the new preset. The brain wraps the picker in its `PresetSelector` (shared, publishes
//!   `Event::PresetChanged`); the browser simulator drives the same picker through the wasm build.
//!
//! Not ported from the sim: the per-stage speed / size / intensity / colour-shift tunables. Each
//! preset's idle look, fight-start "open" effect and victory finale are in [`moments`] (opt-in, only
//! the simulator / PC engine draws them; standby stays a WLED effect). The six heavy "signatures" of
//! the sim's proposal preset are in [`signatures`], behind `led.heavy_signatures` (off by default).
use crate::math::DetMath;
pub mod accent;
mod ice;
mod inferno;
mod layer;
mod neon;
mod retro;
pub mod shoutelec;
mod shoutfx;
pub mod rig;
pub mod moments;
pub mod signatures;
mod storm;

use rand::rngs::StdRng;
use rand::Rng;

pub use layer::{fill_hue_for, PresetLayer, ShoutLook, FILL_HUES};
use rig::{Fx, Rgb, Rig, Tier};

/// The two game modes that render a preset.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Mode {
    Shout,
    Fight,
}

impl Mode {
    pub const ALL: [Mode; 2] = [Mode::Shout, Mode::Fight];
    pub fn as_str(self) -> &'static str {
        match self {
            Mode::Shout => "shout",
            Mode::Fight => "fight",
        }
    }
    pub fn parse(s: &str) -> Option<Mode> {
        match s.trim().to_ascii_lowercase().as_str() {
            "shout" => Some(Mode::Shout),
            "fight" => Some(Mode::Fight),
            _ => None,
        }
    }
    fn idx(self) -> usize {
        match self {
            Mode::Shout => 0,
            Mode::Fight => 1,
        }
    }
}

/// Registry key of a preset.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum PresetId {
    NeonDojo,
    Storm,
    RetroArcade,
    IceGhost,
    Inferno,
}

impl PresetId {
    pub const ALL: [PresetId; 5] =
        [PresetId::NeonDojo, PresetId::Storm, PresetId::RetroArcade, PresetId::IceGhost, PresetId::Inferno];

    /// Config / API name.
    pub fn name(self) -> &'static str {
        match self {
            PresetId::NeonDojo => "neon_dojo",
            PresetId::Storm => "storm",
            PresetId::RetroArcade => "retro_arcade",
            PresetId::IceGhost => "ice_ghost",
            PresetId::Inferno => "inferno",
        }
    }
    pub fn label(self) -> &'static str {
        match self {
            PresetId::NeonDojo => "Neon dojo",
            PresetId::Storm => "Storm",
            PresetId::RetroArcade => "Retro arcade",
            PresetId::IceGhost => "Ice / ghost",
            PresetId::Inferno => "Inferno",
        }
    }
    /// Parses the config name (also `neon`, `retro`, `ice`, and spaces / dashes for underscores).
    pub fn parse(s: &str) -> Option<PresetId> {
        let k = s.trim().to_ascii_lowercase().replace([' ', '-', '/'], "_");
        let k = k.split('_').filter(|w| !w.is_empty()).collect::<Vec<_>>().join("_");
        match k.as_str() {
            "neon_dojo" | "neon" => Some(PresetId::NeonDojo),
            "storm" => Some(PresetId::Storm),
            "retro_arcade" | "retro" => Some(PresetId::RetroArcade),
            "ice_ghost" | "ice" | "ghost" => Some(PresetId::IceGhost),
            "inferno" => Some(PresetId::Inferno),
            _ => None,
        }
    }
    pub fn look(self) -> &'static dyn Look {
        match self {
            PresetId::NeonDojo => &neon::Neon,
            PresetId::Storm => &storm::Storm,
            PresetId::RetroArcade => &retro::Retro,
            PresetId::IceGhost => &ice::Ice,
            PresetId::Inferno => &inferno::Inferno,
        }
    }
}

/// All preset names, for config defaults.
pub fn all_names() -> Vec<String> {
    PresetId::ALL.iter().map(|p| p.name().to_string()).collect()
}

#[cfg(test)]
/// The presets that can render `mode` (all of them render both today).
pub fn registry(_mode: Mode) -> &'static [PresetId] {
    &PresetId::ALL
}

#[cfg(test)]
/// Random preset for `mode` from the whole registry, never `exclude` (unless it is the only one).
pub fn pick(mode: Mode, rng: &mut impl Rng, exclude: Option<PresetId>) -> PresetId {
    pick_from(registry(mode), rng, exclude).expect("registry is not empty")
}

/// Random preset out of `list`, never `exclude` unless `list` has nothing else. `None` for an empty list.
pub fn pick_from(list: &[PresetId], rng: &mut impl Rng, exclude: Option<PresetId>) -> Option<PresetId> {
    let others: Vec<PresetId> = list.iter().copied().filter(|p| Some(*p) != exclude).collect();
    let from = if others.is_empty() { list } else { &others };
    if from.is_empty() {
        None
    } else {
        Some(from[rng.gen_range(0..from.len())])
    }
}

/// One entry of an effect table.
pub struct KindDef {
    /// The effect's name (same as the simulator's `PRESETS`); only for reading the tables.
    #[allow(dead_code)]
    pub name: &'static str,
    /// Colour of a heavy (jab / hook colours rotate through the preset's accents).
    pub hue: f32,
    /// Bigger heavies come up more often deep in a combo.
    pub big: bool,
    /// Effect length in seconds.
    pub dur: f32,
}

pub const fn kd(name: &'static str, hue: f32, big: bool, dur: f32) -> KindDef {
    KindDef { name, hue, big, dur }
}

/// One preset (the sim's `PRESETS[id]`).
pub trait Look: Sync {
    /// SHOUT ambient: the energy bar (0..1) in this preset's style, incl. stage kicks and shout waves.
    fn shout(&self, r: &mut Rig, t: f32, energy: f32);
    /// FIGHT ambient, driven by `r.rage`.
    fn fight(&self, r: &mut Rig, t: f32);
    /// Effect table for a punch tier (`Shout` = the fight shout ripple, one entry).
    fn kinds(&self, tier: Tier) -> &'static [KindDef];
    /// Rotating hues of jabs and hooks.
    fn accents(&self) -> &'static [f32];
    /// Draw effect `f` at age `a` seconds.
    fn fx(&self, r: &mut Rig, f: &Fx, a: f32);
}

// ---- shared pieces of the SHOUT ambients (the sim's warmBase / kicks) ----

/// Stage 0..3 from the bar; a new stage flares the bar and sends a shout wave up it.
pub(crate) fn warm_base(r: &mut Rig, energy: f32) -> (f32, usize) {
    let e = energy.clamp(0.0, 1.0);
    let stage = if e < 0.25 {
        0
    } else if e < 0.5 {
        1
    } else if e < 0.75 {
        2
    } else {
        3
    };
    if stage as i32 > r.w_stage {
        r.stage_kick = 1.0;
        r.shout_waves.push((r.now, 1.1));
    }
    r.w_stage = stage as i32;
    (e, stage)
}

/// Shout kicks in SHOUT: a pulse runs up the bar and bursts at the fill line.
pub(crate) fn kicks(r: &mut Rig, e: f32, rgb: Rgb, w: f32) {
    let waves = r.shout_waves.clone();
    for (t0, k) in waves {
        let a = r.now - t0;
        let xf = a * (2.2 + e);
        if xf < e + 0.04 {
            r.glow(xf, w + 0.02 * k, rgb, 0.6 * k);
        } else {
            r.glow(e, w + 0.01 + 0.06 * k, rgb, 0.7 * k * (-(a - (e + 0.04) / (2.2 + e)) / 0.12).exp_d());
        }
    }
}

// ---- selection state ----

/// The preset rules of both modes: which presets are enabled and which one is showing.
/// An empty enabled list for a mode means "classic look" (no preset; `current` stays `None`).
pub struct PresetPicker {
    enabled: [Vec<PresetId>; 2],
    current: [Option<PresetId>; 2],
    rng: StdRng,
}

impl PresetPicker {
    pub fn new(shout: Vec<PresetId>, fight: Vec<PresetId>, rng: StdRng) -> Self {
        PresetPicker { enabled: [shout, fight], current: [None, None], rng }
    }

    pub fn enabled(&self, mode: Mode) -> &[PresetId] {
        &self.enabled[mode.idx()]
    }

    /// The preset of `mode` (the last one that ran, or was forced); `None` = classic look.
    pub fn current(&self, mode: Mode) -> Option<PresetId> {
        self.current[mode.idx()]
    }

    /// A mode starts, or the fight bar filled: a random enabled preset, not the one that ran
    /// last in this mode when there is a choice. Returns the new current preset.
    pub fn change(&mut self, mode: Mode) -> Option<PresetId> {
        let i = mode.idx();
        let p = pick_from(&self.enabled[i], &mut self.rng, self.current[i]);
        self.current[i] = p;
        p
    }

    /// A mode starts. FIGHT starts in the activity meter's fire base ([`crate::meter::BASE_PRESET`]) when it is enabled
    /// (the meter replaces the random pick, Yarden 5.12); otherwise, and in SHOUT, as [`Self::change`].
    pub fn enter(&mut self, mode: Mode) -> Option<PresetId> {
        let base = crate::meter::BASE_PRESET;
        if mode == Mode::Fight && self.enabled[mode.idx()].contains(&base) {
            self.current[mode.idx()] = Some(base);
            return Some(base);
        }
        self.change(mode)
    }

    /// Make `p` the preset of `mode` now (even if it is not enabled).
    pub fn force(&mut self, mode: Mode, p: PresetId) {
        self.current[mode.idx()] = Some(p);
    }
}

#[cfg(test)]
mod tests;
