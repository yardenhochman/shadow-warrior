//! [`ArenaScene`]: the SHOUT or FIGHT look of the whole arena, one compositor per strip.
//!
//! The brain's realtime loop (`wled_manager`) and the browser simulator (wasm) both draw through
//! this: events go into [`ArenaScene::inputs`], then once per frame [`ArenaScene::begin_frame`]
//! and [`ArenaScene::render`] per controller. Which preset shows is decided outside (the brain's
//! `PresetSelector`, the sim's picker) and handed in with [`ArenaScene::set_preset`].
use std::collections::HashMap;

use crate::layers::ShoutMeterStyle;
use crate::layout::append_strip;
use crate::presets::{Mode, PresetId};
use crate::scenes::{self, FightScene, FightStyle};
use crate::{ColumnLayout, Compositor, Inputs, LiveInputs};

/// The tunable look of the scenes: the brain's `led:` config section (`LedConfig`). The
/// defaults are the brain's config defaults (a brain test checks they agree).
#[derive(Clone, Debug, PartialEq)]
pub struct SceneStyle {
    /// Shout meter colour, RGB 0..255.
    pub shout_meter_color: [u8; 3],
    /// Meter intensity in the fight scene relative to shout (0 = no meter in the fight).
    pub shout_meter_fight_scale: f32,
    /// Meter intensity in the SHOUT scene, 0..1: below 1 the points bar shows through it.
    pub shout_meter_shout_scale: f32,
    /// Heavy punches draw the six heavy signatures (`presets::signatures`); off by default.
    pub heavy_signatures: bool,
}

impl Default for SceneStyle {
    fn default() -> Self {
        SceneStyle {
            shout_meter_color: [0, 200, 255],
            shout_meter_fight_scale: 0.5,
            shout_meter_shout_scale: 0.4,
            heavy_signatures: false,
        }
    }
}

enum Strips {
    /// Energy bar look, one compositor per strip, keyed by (controller, strip) index (strips
    /// may differ in LED count).
    Shout { comps: HashMap<(usize, usize), Compositor>, meter: ShoutMeterStyle },
    /// One fight scene per strip, keyed like shout.
    Fight { scenes: HashMap<(usize, usize), FightScene>, style: FightStyle },
}

/// One mode on every strip, with the event-fed inputs they share.
pub struct ArenaScene {
    mode: Mode,
    inputs: LiveInputs,
    /// Preset the strips are drawn with; `None` = the classic look.
    preset: Option<PresetId>,
    strips: Strips,
}

impl ArenaScene {
    pub fn new(mode: Mode, style: &SceneStyle, preset: Option<PresetId>) -> Self {
        let strips = match mode {
            Mode::Shout => Strips::Shout {
                comps: HashMap::new(),
                meter: ShoutMeterStyle::new(style.shout_meter_color, style.shout_meter_shout_scale),
            },
            Mode::Fight => Strips::Fight {
                scenes: HashMap::new(),
                style: FightStyle {
                    shout_meter: Some(ShoutMeterStyle::new(style.shout_meter_color, style.shout_meter_fight_scale)),
                    preset,
                    signatures: style.heavy_signatures,
                    ..FightStyle::default()
                },
            },
        };
        ArenaScene { mode, inputs: LiveInputs::default(), preset, strips }
    }

    pub fn mode(&self) -> Mode {
        self.mode
    }

    pub fn preset(&self) -> Option<PresetId> {
        self.preset
    }

    /// Show `p` from the next render on: a change is an instant cut (every strip is rebuilt).
    pub fn set_preset(&mut self, p: Option<PresetId>) {
        if p == self.preset {
            return;
        }
        self.preset = p;
        match &mut self.strips {
            Strips::Shout { comps, .. } => comps.clear(),
            Strips::Fight { scenes, style } => {
                style.preset = p;
                scenes.clear();
            }
        }
    }

    /// Turn the heavy signatures on or off; the fight strips are rebuilt (an instant cut).
    pub fn set_heavy_signatures(&mut self, on: bool) {
        if let Strips::Fight { scenes, style } = &mut self.strips {
            if style.signatures != on {
                style.signatures = on;
                scenes.clear();
            }
        }
    }

    /// `led.shout_meter_shout_scale`: the voice meter's intensity in SHOUT. A change rebuilds
    /// the shout strips (an instant cut); no effect in FIGHT.
    pub fn set_shout_meter_shout_scale(&mut self, scale: f32) {
        if let Strips::Shout { comps, meter } = &mut self.strips {
            let scale = scale.clamp(0.0, 1.0);
            if meter.intensity != scale {
                meter.intensity = scale;
                comps.clear();
            }
        }
    }

    /// The event-fed inputs: call `on_energy`, `on_shout`, `on_shout_level`, `on_punch` as events arrive.
    pub fn inputs(&mut self) -> &mut LiveInputs {
        &mut self.inputs
    }

    /// Strips built so far (0 right after a preset cut).
    pub fn strips_built(&self) -> usize {
        match &self.strips {
            Strips::Shout { comps, .. } => comps.len(),
            Strips::Fight { scenes, .. } => scenes.len(),
        }
    }

    /// Advance the shared inputs by `dt` seconds and return this frame's inputs.
    pub fn begin_frame(&mut self, dt: f32) -> Inputs {
        self.inputs.frame(dt)
    }

    /// RGB bytes of controller `idx`: each of its `strips` rendered on its own, then
    /// concatenated in LED order (flipped for `reverse` strips). A changed strip length (the
    /// device reported its real count) rebuilds that strip.
    pub fn render(&mut self, idx: usize, strips: &[ColumnLayout], inputs: &Inputs, dt: f32) -> Vec<u8> {
        let mut frame = Vec::with_capacity(strips.iter().map(|s| s.leds * 3).sum());
        for (j, strip) in strips.iter().enumerate() {
            let rgb = self.render_strip(idx, j, strip, inputs, dt);
            append_strip(&mut frame, rgb, strip.reverse);
        }
        frame
    }

    /// One strip, bottom LED first. `layout` says which column this is and how far from the bag.
    pub fn render_strip(&mut self, idx: usize, j: usize, layout: &ColumnLayout, inputs: &Inputs, dt: f32) -> &[u8] {
        let preset = self.preset;
        match &mut self.strips {
            Strips::Shout { comps, meter } => {
                let build = |meter: &ShoutMeterStyle| match preset {
                    Some(p) => scenes::warming_preset(*layout, meter.clone(), p),
                    None => scenes::warming_with(layout.leds, meter.clone()),
                };
                let comp = match comps.entry((idx, j)) {
                    std::collections::hash_map::Entry::Occupied(e) if e.get().len() == layout.leds => e.into_mut(),
                    std::collections::hash_map::Entry::Occupied(mut e) => {
                        e.insert(build(meter));
                        e.into_mut()
                    }
                    std::collections::hash_map::Entry::Vacant(e) => e.insert(build(meter)),
                };
                comp.render(dt, inputs)
            }
            Strips::Fight { scenes: fights, style } => {
                let stale = fights
                    .get(&(idx, j))
                    .is_none_or(|sc| sc.layout().leds != layout.leds || sc.layout().bag_distance != layout.bag_distance);
                if stale {
                    fights.insert((idx, j), scenes::fight_with(layout.leds, *layout, style.clone()));
                }
                fights.get_mut(&(idx, j)).expect("just inserted").render(dt, inputs)
            }
        }
    }
}

#[cfg(test)]
mod tests;
