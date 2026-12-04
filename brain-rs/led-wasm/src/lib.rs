//! The arena LED renderer (`shadow-warrior-led`) for the browser simulator, through wasm-bindgen.
//!
//! [`LedRenderer`] is one SHOUT or FIGHT scene on `columns` strips of `leds` LEDs (the brain's
//! `ColumnLayout`, column 0 first, LED 0 at the bottom). Feed it the brain's events (`energy`,
//! `shout`, `shout_level`, `punch`) and call `render(dt)` once per frame: the bytes are what the
//! brain would send to the strips for the same inputs (tested against the brain's golden frames,
//! `simulator/web/test/led_parity.mjs`). [`PresetPicker`] is the brain's preset rules.
use rand::rngs::StdRng;
use rand::SeedableRng;
use shadow_warrior_led::arena::{ArenaScene, SceneStyle};
use shadow_warrior_led::presets::moments::{self, Moment};
use shadow_warrior_led::presets::{self, Mode, PresetId};
use shadow_warrior_led::ColumnLayout;
use wasm_bindgen::prelude::*;

fn mode(name: &str) -> Result<Mode, JsError> {
    Mode::parse(name).ok_or_else(|| JsError::new(&format!("unknown mode '{name}' (shout, fight)")))
}

/// A preset name, or "" / "classic" for the classic look (no preset).
fn preset(name: &str) -> Result<Option<PresetId>, JsError> {
    match name.trim() {
        "" | "classic" => Ok(None),
        n => PresetId::parse(n).map(Some).ok_or_else(|| JsError::new(&format!("unknown preset '{n}'"))),
    }
}

fn name(p: Option<PresetId>) -> String {
    p.map_or_else(|| "classic".to_string(), |p| p.name().to_string())
}

/// One mode on every column, as the brain's realtime loop draws it.
#[wasm_bindgen]
pub struct LedRenderer {
    scene: ArenaScene,
    strips: Vec<ColumnLayout>,
    frame: Vec<u8>,
}

#[wasm_bindgen]
impl LedRenderer {
    /// `columns` strips of `leds` LEDs; `mode` is `shout` or `fight`; `preset` a preset name
    /// (`neon_dojo`, `storm`, `retro_arcade`, `ice_ghost`, `inferno`) or "classic". The look
    /// (shout meter colour and fight scale) is the brain's config default.
    #[wasm_bindgen(constructor)]
    pub fn new(columns: u32, leds: u32, mode_name: &str, preset_name: &str) -> Result<LedRenderer, JsError> {
        let (columns, leds) = (columns.max(1) as usize, leds.max(1) as usize);
        let strips: Vec<ColumnLayout> = (0..columns).map(|c| ColumnLayout::new(c, columns, leds, false)).collect();
        Ok(LedRenderer {
            scene: ArenaScene::new(mode(mode_name)?, &SceneStyle::default(), preset(preset_name)?),
            frame: Vec::with_capacity(columns * leds * 3),
            strips,
        })
    }

    pub fn columns(&self) -> u32 {
        self.strips.len() as u32
    }

    pub fn leds(&self) -> u32 {
        self.strips[0].leds as u32
    }

    pub fn mode(&self) -> String {
        self.scene.mode().as_str().to_string()
    }

    /// The preset showing, "classic" for none.
    pub fn preset(&self) -> String {
        name(self.scene.preset())
    }

    /// Cut to another preset (or "classic") on the next frame, as the brain does.
    pub fn set_preset(&mut self, preset_name: &str) -> Result<(), JsError> {
        self.scene.set_preset(preset(preset_name)?);
        Ok(())
    }

    /// `led.heavy_signatures` (brain config, off by default): heavy punches draw one of the six
    /// heavy signatures. A change rebuilds the fight strips (an instant cut).
    pub fn set_heavy_signatures(&mut self, on: bool) {
        self.scene.set_heavy_signatures(on);
    }

    /// `led.shout_meter_shout_scale` (0..1, brain default 0.4): the voice meter's strength over
    /// the points bar in SHOUT. A change rebuilds the shout strips (an instant cut).
    pub fn set_shout_meter_shout_scale(&mut self, scale: f32) {
        self.scene.set_shout_meter_shout_scale(scale);
    }

    /// `led.shout_fill_boost` / `led.shout_low_flame` (0..2, brain defaults 1 and 1): the SHOUT points-bar
    /// emphasis and the low flame. A change rebuilds the shout strips (an instant cut).
    pub fn set_shout_look(&mut self, fill_boost: f32, low_flame: f32) {
        self.scene.set_shout_look(fill_boost, low_flame);
    }

    /// `EnergyChanged { energy, max_energy }`: the active bar (SHOUT bar in shout, FIGHT bar in fight).
    pub fn energy(&mut self, energy: f32, max_energy: f32) {
        self.scene.inputs().on_energy(energy, max_energy);
    }

    /// `ShoutDetected { intensity }`.
    pub fn shout(&mut self, intensity: f32) {
        self.scene.inputs().on_shout(intensity);
    }

    /// `ShoutLevel { level }` (0..1, ~30 Hz while audio flows).
    pub fn shout_level(&mut self, level: f32) {
        self.scene.inputs().on_shout_level(level);
    }

    /// `PunchScored { intensity }` (0..100). Punch ids and the punch "rage" are derived from
    /// these, as in the brain.
    pub fn punch(&mut self, intensity: f32) {
        self.scene.inputs().on_punch(intensity);
    }

    /// The next frame, `dt` seconds after the previous one: every column in order, each
    /// `leds * 3` RGB bytes from the bottom LED up.
    pub fn render(&mut self, dt: f32) -> Vec<u8> {
        let inputs = self.scene.begin_frame(dt);
        self.frame.clear();
        for (c, strip) in self.strips.iter().enumerate() {
            let rgb = self.scene.render_strip(c, 0, strip, &inputs, dt);
            self.frame.extend_from_slice(rgb);
        }
        self.frame.clone()
    }
}

/// The brain's preset rules (`PresetPicker`): a random enabled preset when a mode starts and
/// when the fight bar fills, never the one that ran last in that mode.
#[wasm_bindgen]
pub struct PresetPicker(presets::PresetPicker);

#[wasm_bindgen]
impl PresetPicker {
    /// Enabled presets per mode (names; an empty list = the classic look), random `seed`.
    #[wasm_bindgen(constructor)]
    pub fn new(shout: Vec<String>, fight: Vec<String>, seed: u32) -> PresetPicker {
        let parse = |names: &[String]| -> Vec<PresetId> {
            let mut out = Vec::new();
            for p in names.iter().filter_map(|n| PresetId::parse(n)) {
                if !out.contains(&p) {
                    out.push(p);
                }
            }
            out
        };
        PresetPicker(presets::PresetPicker::new(parse(&shout), parse(&fight), StdRng::seed_from_u64(u64::from(seed))))
    }

    /// The preset of `mode` now ("classic" for none).
    pub fn current(&self, mode_name: &str) -> Result<String, JsError> {
        Ok(name(self.0.current(mode(mode_name)?)))
    }

    /// A mode starts, or the fight bar filled: the next preset.
    pub fn change(&mut self, mode_name: &str) -> Result<String, JsError> {
        Ok(name(self.0.change(mode(mode_name)?)))
    }

    /// Show `preset` in `mode` now (the dashboard's force).
    pub fn force(&mut self, mode_name: &str, preset_name: &str) -> Result<(), JsError> {
        if let Some(p) = preset(preset_name)? {
            self.0.force(mode(mode_name)?, p);
        }
        Ok(())
    }
}

/// Every preset name, in registry order (the brain's default enabled list).
#[wasm_bindgen]
pub fn preset_names() -> Vec<String> {
    presets::all_names()
}

/// Display label of a preset name ("Neon dojo"); the name itself if unknown.
#[wasm_bindgen]
pub fn preset_label(preset_name: &str) -> String {
    PresetId::parse(preset_name).map_or_else(|| preset_name.to_string(), |p| p.label().to_string())
}

/// A preset moment (`presets::moments`): the preset's idle look, its fight start ("open") or its
/// victory finale on `columns` strips of `leds` LEDs. Opt-in in the sim ("Preset moments"); the brain's
/// SHOUT / FIGHT frames do not use it.
#[wasm_bindgen]
pub struct MomentRenderer {
    arena: moments::MomentArena,
}

#[wasm_bindgen]
impl MomentRenderer {
    /// `preset` a preset name, `moment` `idle`, `open` or `victory`.
    #[wasm_bindgen(constructor)]
    pub fn new(columns: u32, leds: u32, preset_name: &str, moment_name: &str) -> Result<MomentRenderer, JsError> {
        let p = preset(preset_name)?.ok_or_else(|| JsError::new("the classic look has no preset moments"))?;
        let m = Moment::parse(moment_name)
            .ok_or_else(|| JsError::new(&format!("unknown moment '{moment_name}' (idle, open, victory)")))?;
        let (columns, leds) = (columns.max(1) as usize, leds.max(1) as usize);
        let strips: Vec<ColumnLayout> = (0..columns).map(|c| ColumnLayout::new(c, columns, leds, false)).collect();
        Ok(MomentRenderer { arena: moments::MomentArena::new(p, m, &strips) })
    }

    pub fn preset(&self) -> String {
        self.arena.preset().name().to_string()
    }

    pub fn moment(&self) -> String {
        self.arena.moment().as_str().to_string()
    }

    /// Seconds since the moment started.
    pub fn age(&self) -> f32 {
        self.arena.age()
    }

    /// The open / victory has played to its end (never for idle).
    pub fn done(&self) -> bool {
        self.arena.done()
    }

    /// The next frame, `dt` s after the previous one: every column in order, `leds * 3` RGB bytes each.
    pub fn render(&mut self, dt: f32) -> Vec<u8> {
        self.arena.render(dt)
    }
}

/// Length in seconds of a preset's `moment` (0 for idle, which runs until replaced; -1 if unknown).
#[wasm_bindgen]
pub fn moment_duration(preset_name: &str, moment_name: &str) -> f32 {
    match (PresetId::parse(preset_name), Moment::parse(moment_name)) {
        (Some(p), Some(m)) => moments::duration(p, m).unwrap_or(0.0),
        _ => -1.0,
    }
}

/// Display name of a preset's `moment` ("Lava lamp"); "" if unknown.
#[wasm_bindgen]
pub fn moment_name(preset_name: &str, moment_name: &str) -> String {
    match (PresetId::parse(preset_name), Moment::parse(moment_name)) {
        (Some(p), Some(m)) => moments::name(p, m).to_string(),
        _ => String::new(),
    }
}
