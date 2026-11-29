//! Effect presets for SHOUT and FIGHT, ported from the browser simulator
//! (`simulator/web/js/presets.js`): neon dojo, storm, retro arcade, ice / ghost, inferno.
//!
//! * [`Look`] is one preset: its SHOUT ambient (energy bar look), its FIGHT ambient (driven by
//!   punch "rage") and its effect tables (jab / hook / heavy punches, the fight shout ripple).
//! * [`PresetLayer`] renders a preset for one strip as a normal compositor [`Layer`](super::Layer).
//! * [`pick`] chooses a random preset for a mode, never the one that just ran; [`PresetSelector`]
//!   holds the current preset per mode, switches on request (SHOUT start, FIGHT start, fight bar
//!   full, API) and publishes `Event::PresetChanged`. A switch is an instant cut: the scenes are
//!   simply rebuilt with the new preset.
//!
//! Not ported from the sim (no brain equivalent yet): the idle / standby looks (standby is a WLED
//! effect), the fight-start "open" effect, the victory finale, per-stage speed / size /
//! intensity / colour-shift tunables, and the heavy "signature" variety of the plain proposal preset.
mod ice;
mod inferno;
mod layer;
mod neon;
mod retro;
pub mod rig;
mod storm;

use std::sync::Mutex;

use rand::rngs::StdRng;
use rand::{Rng, SeedableRng};

use crate::core::{Event, SharedEventBus};
pub use layer::PresetLayer;
use rig::{Fx, Rgb, Rig, Tier};

/// The two game modes that render a preset.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Mode {
    Shout,
    Fight,
}

impl Mode {
    #[cfg(test)]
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
            r.glow(e, w + 0.01 + 0.06 * k, rgb, 0.7 * k * (-(a - (e + 0.04) / (2.2 + e)) / 0.12).exp());
        }
    }
}

// ---- selection state ----

struct Sel {
    enabled: [Vec<PresetId>; 2],
    current: [Option<PresetId>; 2],
    rng: StdRng,
}

/// Current preset per mode, shared between the realtime loop, the API and the dashboard.
/// An empty enabled list for a mode means "classic look" (no preset; `current` stays `None`).
pub struct PresetSelector {
    inner: Mutex<Sel>,
    bus: Option<SharedEventBus>,
}

impl PresetSelector {
    pub fn new(shout: Vec<PresetId>, fight: Vec<PresetId>, bus: Option<SharedEventBus>) -> Self {
        Self::with_rng(shout, fight, bus, StdRng::from_entropy())
    }

    pub fn with_rng(shout: Vec<PresetId>, fight: Vec<PresetId>, bus: Option<SharedEventBus>, rng: StdRng) -> Self {
        PresetSelector { inner: Mutex::new(Sel { enabled: [shout, fight], current: [None, None], rng }), bus }
    }

    /// No presets at all: both modes keep the classic scenes.
    pub fn classic() -> Self {
        Self::new(Vec::new(), Vec::new(), None)
    }

    /// From the config lists (unknown names are skipped; an empty list = classic look).
    pub fn from_config(led: &crate::config::LedConfig, bus: Option<SharedEventBus>) -> Self {
        let parse = |names: &[String]| -> Vec<PresetId> {
            let mut out: Vec<PresetId> = Vec::new();
            for n in names {
                match PresetId::parse(n) {
                    Some(p) if !out.contains(&p) => out.push(p),
                    Some(_) => {}
                    None => tracing::warn!("led: unknown preset '{n}' ignored"),
                }
            }
            out
        };
        Self::new(parse(&led.shout_presets), parse(&led.fight_presets), bus)
    }

    #[cfg(test)]
    pub fn enabled(&self, mode: Mode) -> Vec<PresetId> {
        self.inner.lock().unwrap().enabled[mode.idx()].clone()
    }

    /// The preset of `mode` (the last one that ran, or was forced); `None` = classic look.
    pub fn current(&self, mode: Mode) -> Option<PresetId> {
        self.inner.lock().unwrap().current[mode.idx()]
    }

    fn publish(&self, mode: Mode, p: Option<PresetId>) {
        if let (Some(bus), Some(p)) = (&self.bus, p) {
            bus.publish(Event::PresetChanged { mode: mode.as_str().to_string(), preset: p.name().to_string() });
        }
    }

    /// A mode starts: pick a random enabled preset (not the one that ran last time, when there is a choice).
    pub fn enter(&self, mode: Mode) -> Option<PresetId> {
        self.change(mode)
    }

    /// Mid-mode change (fight bar full): a different random preset, an instant cut.
    pub fn advance(&self, mode: Mode) -> Option<PresetId> {
        self.change(mode)
    }

    fn change(&self, mode: Mode) -> Option<PresetId> {
        let p = {
            let mut s = self.inner.lock().unwrap();
            let i = mode.idx();
            let list = s.enabled[i].clone();
            let exclude = s.current[i];
            let p = pick_from(&list, &mut s.rng, exclude);
            s.current[i] = p;
            p
        };
        self.publish(mode, p);
        p
    }

    /// Debug / dashboard hook: make `p` the preset of `mode` now (even if it is not enabled).
    pub fn force(&self, mode: Mode, p: PresetId) {
        self.inner.lock().unwrap().current[mode.idx()] = Some(p);
        self.publish(mode, Some(p));
    }
}

#[cfg(test)]
mod tests;
