//! [`ArenaScene`]: the SHOUT or FIGHT look of the whole arena, one compositor per strip.
//!
//! The brain's realtime loop (`wled_manager`) and the browser simulator (wasm) both draw through
//! this: events go into [`ArenaScene::inputs`], then once per frame [`ArenaScene::begin_frame`]
//! and [`ArenaScene::render`] per controller. Which preset shows is decided outside (the brain's
//! `PresetSelector`, the sim's picker) and handed in with [`ArenaScene::set_preset`].
use std::collections::HashMap;

use crate::layers::{
    fight_fx::{echo_fade_sec, echo_zone_share, punch_flash_sec, RiseShape},
    FightFxStyle, RiseLook, ShoutMeterStyle,
};
use crate::layout::append_strip;
use crate::presets::{fill_hue_for, Mode, PresetId, ShoutLook};
use crate::scenes::{self, FightScene, FightStyle};
use crate::meter::{ActivityMeter, MeterStyle};
use crate::shout_fx::{ShoutDrive, ShoutFx, ShoutFxParams, ShoutShared};
use crate::{ColumnLayout, Compositor, FxLevels, Inputs, LiveInputs};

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
    /// FIGHT: strength 0..1 of the red shout bar (`led.fight_shout_red`, default 1; Yarden 10.12, `layers::ShoutRed`); above 0 it replaces
    /// the cyan voice meter there. 0 = FIGHT exactly as before it.
    pub fight_shout_red: f32,
    /// SHOUT: strength 0..2 of the points-bar emphasis (filled part at the full brightness of its own colours,
    /// bright leading edge). 0 = the preset's own bar.
    pub shout_fill_boost: f32,
    /// SHOUT: strength 0..2 of the low flame that moves with the live voice level and rises on shouts. 0 = off.
    pub shout_low_flame: f32,
    /// Heavy punches draw the six heavy signatures (`presets::signatures`); off by default.
    pub heavy_signatures: bool,
    /// Echo flashes after a strong punch, 0..6 (`led.strong_echoes`, default 3).
    /// SHOUT: fill hue in degrees (0..360), or negative = a new one per WARMING session from the fill palette
    /// (`led.shout_fill_hue`, default -1).
    pub shout_fill_hue: f32,
    /// Session seed for the random fill hue: advance by 3 per session so consecutive ones differ ([`crate::presets::fill_hue_for`]).
    pub shout_fill_seed: u32,
    /// SHOUT: bar level 0..1 from which the fill whitens (`led.shout_white_point`, 0.65; 1 = never).
    pub shout_white_point: f32,
    /// SHOUT: exponent of the whitening ramp (`led.shout_white_exp`, 1).
    pub shout_white_exp: f32,
    /// SHOUT: strength 0..1 of the alive fill (`led.shout_alive`, 1): the preset's own flicker shows through the fill emphasis and a flicker grows with the bar.
    pub shout_alive: f32,
    /// SHOUT: strength 0..1 of the sparks off the fill line and the crackling line (`led.shout_sparks`, 1).
    pub shout_sparks: f32,
    /// SHOUT: strength 0..1 of the charge-up near the top: arcs from 70 %, the pulse from 90 %, a strobe at full (`led.shout_charge`, 1).
    pub shout_charge: f32,
    /// SHOUT: strength 0..1 of the fill flicker whose rate follows the fill (`led.shout_flicker`, 1).
    pub shout_flicker: f32,
    /// SHOUT: direction of that rate, 1 = slows as the bar fills (fast nervous -> heavy pulses), -1 = speeds up, 0 = steady (`led.shout_flicker_dir`, 1).
    pub shout_flicker_dir: f32,
    /// SHOUT: strength 0..1 of the electricity (arcs and crackle in the preset's accents) from 45 % of the fill (`led.shout_electric`, 1).
    pub shout_electric: f32,
    /// FIGHT: brightness of the preset's ambient look between punches, 0 = dark (`led.fight_ambient`, default off: between
    /// punches the strip shows only music and beat), 1 = as the preset draws it.
    pub fight_ambient: f32,
    /// Echo flashes after a strong punch, 0..6 (`led.strong_echoes`, default 3).
    pub strong_echoes: u32,
    /// Length of the impact flash of every punch in ms (`led.punch_flash_ms`, default 130).
    pub punch_flash_ms: f32,
    /// Share 0.05..1 of the strip from LED 0 that a strong punch's echo flashes cover (`led.echo_zone` / 100, default 1).
    pub echo_zone: f32,
    /// Ms an echo flash fades out after its hold instead of cutting (`led.echo_fade_ms`, default 120; 0 with zone 1 = the
    /// old whole-strip blocks that take the frame over).
    pub echo_fade_ms: f32,
    /// Which end the timing segment starts from (`led.timing_fall_from_led0`, default false: it starts at the top, LED n-1, and falls to LED 0, the bottom the SHOUT bar fills from).
    pub timing_fall_from_led0: bool,
    /// FIGHT activity meter (`led.meter_max_tier`, `led.meter_fill_sec`, `led.meter_drain_sec`; `meter`).
    pub meter: MeterStyle,
    /// SHOUT: the lab look (`shout_fx`, Yarden 6.12; `led.shout_fx` over Yarden's tuned defaults). `None` = the older preset
    /// look drawn with the `shout_*` knobs above (`led.shout_lab_look` false, the fallback).
    pub shout_fx: Option<ShoutFxParams>,
    /// FIGHT punch look knobs over Yarden's lab values (`led.punch_fx`, 6.12): `(key, value)` pairs for [`ArenaScene::set_punch_param`].
    pub punch_fx: Vec<(String, f32)>,
    /// FIGHT effects table over its defaults (`led.fight_fx`, 6.12): `(key, value)` pairs for [`ArenaScene::set_fight_table`].
    pub fight_fx: Vec<(String, f32)>,
}

impl Default for SceneStyle {
    fn default() -> Self {
        SceneStyle {
            shout_meter_color: [0, 200, 255],
            shout_meter_fight_scale: 0.5,
            shout_meter_shout_scale: 0.4,
            fight_shout_red: 1.0,
            shout_fill_boost: 1.0,
            shout_low_flame: 1.0,
            heavy_signatures: false,
            shout_fill_hue: -1.0,
            shout_fill_seed: 0,
            shout_white_point: 0.65,
            shout_white_exp: 1.0,
            shout_alive: 1.0,
            shout_sparks: 1.0,
            shout_charge: 1.0,
            shout_flicker: 1.0,
            shout_flicker_dir: 1.0,
            shout_electric: 1.0,
            fight_ambient: 0.0,
            strong_echoes: 3,
            punch_flash_ms: 130.0,
            echo_zone: 1.0,
            echo_fade_ms: 120.0,
            timing_fall_from_led0: false,
            meter: MeterStyle::default(),
            shout_fx: Some(ShoutFxParams::default()),
            punch_fx: Vec::new(),
            fight_fx: Vec::new(),
        }
    }
}

impl SceneStyle {
    /// The defaults with the older SHOUT look (`led.shout_lab_look` false): the preset's warming scene and the `shout_*` knobs.
    pub fn older_shout() -> SceneStyle {
        SceneStyle { shout_fx: None, ..SceneStyle::default() }
    }
}

/// The SHOUT look of a style: the fill hue is the fixed one or this session's pick from the palette.
fn shout_look_of(style: &SceneStyle) -> ShoutLook {
    ShoutLook {
        fill_boost: style.shout_fill_boost,
        low_flame: style.shout_low_flame,
        fill_hue: Some(if style.shout_fill_hue >= 0.0 { style.shout_fill_hue.rem_euclid(360.0) } else { fill_hue_for(style.shout_fill_seed) }),
        white_point: style.shout_white_point.clamp(0.0, 1.0),
        white_exp: style.shout_white_exp.clamp(0.1, 8.0),
        alive: style.shout_alive.clamp(0.0, 1.0),
        sparks: style.shout_sparks.clamp(0.0, 1.0),
        charge: style.shout_charge.clamp(0.0, 1.0),
        flicker: style.shout_flicker.clamp(0.0, 1.0),
        flicker_dir: style.shout_flicker_dir.clamp(-1.0, 1.0),
        electric: style.shout_electric.clamp(0.0, 1.0),
    }
}

/// `led.fight_shout_red` as the fight scene takes it: 0..1, not finite = 0.
fn fight_shout_red(v: f32) -> f32 {
    if v.is_finite() { v.clamp(0.0, 1.0) } else { 0.0 }
}

/// Seed of the shared SHOUT bolts / sparks.
const SHOUT_SHARED_SEED: u64 = 0x5107;

/// Seed of strip `j` of controller `idx`: every column its own sparks and bolts (sparkSync / boltSync 0).
fn strip_seed(idx: usize, j: usize) -> u64 {
    1 + idx as u64 * 64 + j as u64
}

enum Strips {
    /// Energy bar look, one compositor per strip, keyed by (controller, strip) index (strips
    /// may differ in LED count).
    Shout { comps: HashMap<(usize, usize), Compositor>, meter: ShoutMeterStyle, look: ShoutLook },
    /// The lab SHOUT look: one [`ShoutFx`] per strip, keyed like shout, and the bolts / sparks all columns share.
    ShoutFx { fx: HashMap<(usize, usize), ShoutFx>, params: ShoutFxParams, shared: ShoutShared, first_leds: usize },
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
    /// FIGHT only: the activity meter (tier effects and palette over the base punch).
    meter: Option<ActivityMeter>,
    /// FIGHT with Punch v2: the dance level the punch rings leave (the host's beat style and `v2_compose` read it).
    dance: crate::punch_v2::DanceLevel,
    /// This frame's beat pulse under the dance level ([`Self::set_v2_beat`], [`crate::punch_v2::beat_pulse`]; 1 = no beat known, no swing).
    v2_pulse: f32,
}

impl ArenaScene {
    pub fn new(mode: Mode, style: &SceneStyle, preset: Option<PresetId>) -> Self {
        let strips = match mode {
            Mode::Shout if style.shout_fx.is_some() => Strips::ShoutFx {
                fx: HashMap::new(),
                params: style.shout_fx.as_ref().map(ShoutFxParams::clamped).unwrap_or_default(),
                shared: ShoutShared::new(SHOUT_SHARED_SEED),
                first_leds: 180,
            },
            Mode::Shout => Strips::Shout {
                comps: HashMap::new(),
                meter: ShoutMeterStyle { cap_to_fill: true, ..ShoutMeterStyle::new(style.shout_meter_color, style.shout_meter_shout_scale) },
                look: shout_look_of(style),
            },
            Mode::Fight => Strips::Fight {
                scenes: HashMap::new(),
                style: FightStyle {
                    shout_meter: Some(ShoutMeterStyle::new(style.shout_meter_color, style.shout_meter_fight_scale)),
                    preset,
                    signatures: style.heavy_signatures,
                    fx: FightFxStyle { echoes: style.strong_echoes, fall_from_start: style.timing_fall_from_led0, flash_sec: punch_flash_sec(style.punch_flash_ms),
                        echo_zone: echo_zone_share(style.echo_zone),
                        echo_fade_sec: echo_fade_sec(style.echo_fade_ms),
                        ..FightFxStyle::default()
                    },
                    shout_red: fight_shout_red(style.fight_shout_red),
                    ..FightStyle::default()
                },
            },
        };
        let mut inputs = LiveInputs::default();
        inputs.set_fx_levels(FxLevels { ambient: style.fight_ambient.clamp(0.0, 2.0), ..FxLevels::ON });
        let meter = (mode == Mode::Fight).then(|| ActivityMeter::new(style.meter));
        let mut scene = ArenaScene { mode, inputs, preset, strips, meter, dance: Default::default(), v2_pulse: 1.0 };
        for (k, v) in &style.punch_fx {
            scene.set_punch_param(k, *v);
        }
        for (k, v) in &style.fight_fx {
            scene.set_fight_table(k, *v);
        }
        scene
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
            // useScene: the fill colour follows the preset from the next frame on (no state to rebuild)
            Strips::ShoutFx { .. } => {}
            Strips::Fight { scenes, style } => {
                style.preset = p;
                scenes.clear();
            }
        }
    }

    /// `led.strong_echoes`, `led.timing_fall_from_led0` and `led.punch_flash_ms`: the fight strips are rebuilt (an instant cut).
    pub fn set_fight_fx(&mut self, echoes: u32, fall_from_led0: bool, flash_ms: f32) {
        if let Strips::Fight { scenes, style } = &mut self.strips {
            let echoes = echoes.min(6);
            let flash_sec = flash_ms.clamp(20.0, 300.0) / 1000.0;
            if style.fx.echoes != echoes || style.fx.fall_from_start != fall_from_led0 || style.fx.flash_sec != flash_sec {
                style.fx.echoes = echoes;
                style.fx.fall_from_start = fall_from_led0;
                style.fx.flash_sec = flash_sec;
                scenes.clear();
            }
        }
    }

    /// `led.echo_zone` (as a share 0.05..1) and `led.echo_fade_ms`: a strong punch's echoes cover `zone` of the strip from LED 0
    /// and fade out over `fade_ms` after their hold (0 = cut). Zone 1 with fade 0 is the old whole-strip blocks. The fight
    /// strips are rebuilt (an instant cut).
    pub fn set_echo_style(&mut self, zone: f32, fade_ms: f32) {
        if let Strips::Fight { scenes, style } = &mut self.strips {
            let (zone, fade) = (echo_zone_share(zone), echo_fade_sec(fade_ms));
            if style.fx.echo_zone != zone || style.fx.echo_fade_sec != fade {
                style.fx.echo_zone = zone;
                style.fx.echo_fade_sec = fade;
                scenes.clear();
            }
        }
    }

    /// One look knob of the punch layer (`led.punch_*` / `led.rise_*`, Yarden's lab values 6.12), by name: `amp0`, `strong_amp`, `strong_white`,
    /// `festive_exp`, `echo_gap`, `echo_decay` (see [`FightFxStyle`]), `rise_strong` (0/1), `rise_look` (0 = lab solid run, 1 = the
    /// game's old column), `rise_level`, `rise_by_power`, `rise_start_at`, `rise_snap` (0/1: whole duty levels of the home strip);
    /// the open choices for 7.12: `rise_shape` (0 column, 1 white ring, 2 both), `ring_*` (the ring's look, [`crate::layers::fight_fx::RingLook`]),
    /// `flash_guard` (0/1), `flash_guard_amp`, `flash_guard_per_sec` ([`crate::layers::fight_fx::FlashGuard`]);
    /// Punch v2: `v2` (0/1, off by default) and the lab's tunables `v2_*` ([`crate::punch_v2::V2_KEYS`]).
    /// False for an unknown key or a value that is not finite; a change rebuilds the fight strips (an instant cut).
    pub fn set_punch_param(&mut self, key: &str, v: f32) -> bool {
        if !v.is_finite() {
            return false;
        }
        let Strips::Fight { scenes, style } = &mut self.strips else { return crate::layers::fight_fx::PUNCH_PARAMS.contains(&key) };
        let before = style.fx.clone();
        let fx = &mut style.fx;
        match key {
            "amp0" => fx.amp0 = v.clamp(0.0, 1.0),
            "strong_amp" => fx.strong_amp = v.clamp(0.0, 1.0),
            "strong_white" => fx.strong_white = v.clamp(0.0, 1.0),
            "festive_exp" => fx.festive_exp = v.clamp(0.3, 4.0),
            "echo_gap" => fx.echo_gap = v.clamp(0.03, 0.4),
            "echo_decay" => fx.echo_decay = v.clamp(0.1, 1.0),
            "rise_strong" => fx.rise_strong = v > 0.0,
            "rise_look" => fx.rise_look = if v < 0.5 { RiseLook::Lab } else { RiseLook::Game },
            "rise_level" => fx.rise_level = v.clamp(0.2, 1.0),
            "rise_by_power" => fx.rise_by_power = v.clamp(0.0, 1.0),
            "rise_start_at" => fx.rise_start_at = v.clamp(0.0, 0.8),
            "rise_snap" => fx.rise_snap = (v > 0.0).then_some(crate::standby::StripLevels::HOME),
            // the open choices for 7.12 (docs/LEDS.md "Open choices for 7.12"): off / Yarden's look by default
            "rise_shape" => fx.rise_shape = if v < 0.5 { RiseShape::Column } else if v < 1.5 { RiseShape::Ring } else { RiseShape::Both },
            "ring_level" => fx.ring.level = v.clamp(0.1, 1.0),
            "ring_thick" => fx.ring.thick = v.clamp(0.5, 16.0),
            "ring_soft" => fx.ring.soft = v.clamp(0.0, 1.0),
            "ring_trail" => fx.ring.trail = v.clamp(0.0, 60.0),
            "ring_trail_level" => fx.ring.trail_level = v.clamp(0.0, 1.0),
            "ring_thick_by_power" => fx.ring.thick_by_power = v.clamp(0.0, 2.0),
            "ring_bright_by_power" => fx.ring.bright_by_power = v.clamp(0.0, 1.0),
            "ring_tint" => fx.ring.tint = v.clamp(0.0, 1.0),
            "flash_guard" => fx.flash_guard.on = v > 0.0,
            "flash_guard_amp" => fx.flash_guard.max_amp = v.clamp(0.05, 1.0),
            "flash_guard_per_sec" => fx.flash_guard.per_sec = v.round().clamp(1.0, 10.0) as u32,
            // Punch v2 (docs/LEDS.md "Punch v2"; the lab's v2 sliders): `v2` 1 = on, the default since 8.12; 0 = the old punch
            k if k.starts_with("v2") => {
                if !fx.v2.set(k, v) {
                    return false;
                }
            }
            _ => return false,
        }
        let changed = format!("{before:?}") != format!("{:?}", style.fx);
        if changed {
            scenes.clear();
        }
        true
    }

    /// `led.fight_shout_red` (0..1): FIGHT's red shout bar, 0 = off (the cyan voice meter as before). A change rebuilds the fight strips (an instant cut).
    pub fn set_fight_shout_red(&mut self, v: f32) {
        if let Strips::Fight { scenes, style } = &mut self.strips {
            let v = fight_shout_red(v);
            if style.shout_red != v {
                style.shout_red = v;
                scenes.clear();
            }
        }
    }

    /// How the base punch's rise is drawn (the gallery's base variant); the fight strips are rebuilt (an instant cut).
    pub fn set_base_look(&mut self, base: crate::layers::BaseLook) {
        if let Strips::Fight { scenes, style } = &mut self.strips {
            if style.fx.base != base {
                style.fx.base = base;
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
        if let Strips::Shout { comps, meter, .. } = &mut self.strips {
            let scale = scale.clamp(0.0, 1.0);
            if meter.intensity != scale {
                meter.intensity = scale;
                comps.clear();
            }
        }
    }

    /// `led.shout_fill_boost` / `led.shout_low_flame` (0..2): the SHOUT bar emphasis and the low flame. A change
    /// rebuilds the shout strips (an instant cut); no effect in FIGHT.
    pub fn set_shout_look(&mut self, fill_boost: f32, low_flame: f32) {
        if let Strips::Shout { comps, look, .. } = &mut self.strips {
            let new = ShoutLook { fill_boost: fill_boost.clamp(0.0, 2.0), low_flame: low_flame.clamp(0.0, 2.0), ..*look };
            if *look != new {
                *look = new;
                comps.clear();
            }
        }
    }

    /// `led.shout_flicker` (0..1), `led.shout_flicker_dir` (-1..1) and `led.shout_electric` (0..1): the SHOUT build-up (a flicker
    /// whose rate follows the fill, electricity from 45 %). A change rebuilds the shout strips (an instant cut); no effect in FIGHT.
    pub fn set_shout_elec(&mut self, flicker: f32, flicker_dir: f32, electric: f32) {
        if let Strips::Shout { comps, look, .. } = &mut self.strips {
            let new = ShoutLook { flicker: flicker.clamp(0.0, 1.0), flicker_dir: flicker_dir.clamp(-1.0, 1.0), electric: electric.clamp(0.0, 1.0), ..*look };
            if *look != new {
                *look = new;
                comps.clear();
            }
        }
    }

    /// `led.shout_alive` / `led.shout_sparks` / `led.shout_charge` (0..1): the three SHOUT fill life layers. A change
    /// rebuilds the shout strips (an instant cut); no effect in FIGHT.
    pub fn set_shout_fx(&mut self, alive: f32, sparks: f32, charge: f32) {
        if let Strips::Shout { comps, look, .. } = &mut self.strips {
            let new = ShoutLook { alive: alive.clamp(0.0, 1.0), sparks: sparks.clamp(0.0, 1.0), charge: charge.clamp(0.0, 1.0), ..*look };
            if *look != new {
                *look = new;
                comps.clear();
            }
        }
    }

    /// `led.shout_fill_hue` (negative = random per session), the session seed, `led.shout_white_point`,
    /// `led.shout_white_exp`. A change rebuilds the shout strips (an instant cut); no effect in FIGHT.
    pub fn set_shout_fill(&mut self, hue: f32, seed: u32, white_point: f32, white_exp: f32) {
        if let Strips::Shout { comps, look, .. } = &mut self.strips {
            let style = SceneStyle { shout_fill_hue: hue, shout_fill_seed: seed, shout_white_point: white_point, shout_white_exp: white_exp, ..SceneStyle::default() };
            let new = ShoutLook { fill_boost: look.fill_boost, low_flame: look.low_flame, alive: look.alive, sparks: look.sparks, charge: look.charge, flicker: look.flicker, flicker_dir: look.flicker_dir, electric: look.electric, ..shout_look_of(&style) };
            if *look != new {
                *look = new;
                comps.clear();
            }
        }
    }

    /// The fill hue the SHOUT strips draw with (degrees); `None` in FIGHT and with the lab look.
    pub fn shout_fill_hue(&self) -> Option<f32> {
        match &self.strips {
            Strips::Shout { look, .. } => look.fill_hue,
            _ => None,
        }
    }

    /// `led.shout_fx`: new params for the lab SHOUT look from the next frame on (running effects keep going). No effect with
    /// the older look or in FIGHT.
    pub fn set_shout_fx_params(&mut self, p: &ShoutFxParams) {
        if let Strips::ShoutFx { params, .. } = &mut self.strips {
            *params = p.clamped();
        }
    }

    /// The lab SHOUT look's params in use (clamped); `None` with the older look and in FIGHT.
    pub fn shout_fx_params(&self) -> Option<&ShoutFxParams> {
        match &self.strips {
            Strips::ShoutFx { params, .. } => Some(params),
            _ => None,
        }
    }

    /// Seconds into the SHOUT end sequence on strip `j` of controller `idx`; `None` while it does not play.
    pub fn shout_end_age(&self, idx: usize, j: usize) -> Option<f32> {
        match &self.strips {
            Strips::ShoutFx { fx, .. } => fx.get(&(idx, j)).and_then(|f| f.blast_age()),
            _ => None,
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
            Strips::ShoutFx { fx, .. } => fx.len(),
            Strips::Fight { scenes, .. } => scenes.len(),
        }
    }

    /// `led.meter_max_tier` / `led.meter_fill_sec` / `led.meter_drain_sec` from now on (FIGHT; the level is kept).
    pub fn set_meter(&mut self, style: MeterStyle) {
        if let Some(m) = self.meter.as_mut() {
            m.set_style(style);
        }
    }

    /// `led.fight_fx`: one key of the FIGHT effects table (`maxExtra`, `x_<effect>_<field>`, see `fight_table`); false = unknown / not finite.
    pub fn set_fight_table(&mut self, key: &str, value: f32) -> bool {
        self.meter.as_mut().is_some_and(|m| m.table_mut().set(key, value))
    }

    /// The effects table back to its defaults (before a new `led.fight_fx` is applied).
    pub fn reset_fight_table(&mut self) {
        if let Some(m) = self.meter.as_mut() {
            m.table_mut().reset();
        }
    }

    /// The FIGHT activity meter (`None` in SHOUT).
    pub fn meter(&self) -> Option<&ActivityMeter> {
        self.meter.as_ref()
    }

    /// Advance the shared inputs by `dt` seconds and return this frame's inputs. In FIGHT the activity meter first
    /// takes this frame's punches (queuing its tier's accents after them), then advances and sets the palette.
    pub fn begin_frame(&mut self, dt: f32) -> Inputs {
        if let Some(m) = self.meter.as_mut() {
            let punches: Vec<f32> = self.inputs.pending_punches().iter().map(|p| p.power).collect();
            for power in punches {
                for f in m.punch(power) {
                    self.inputs.on_accent_hue(f.accent, power, f.gain, f.hue);
                }
            }
            m.advance(dt);
        }
        // Punch v2's dance level: this frame's punches start their holds (the strips' own Punch v2 sees the same punches at the same time)
        if let Strips::Fight { style, .. } = &self.strips {
            if style.fx.v2.on {
                self.dance.advance(dt, self.inputs.pending_punches(), &style.fx.v2);
            }
        }
        let mut inputs = self.inputs.frame(dt);
        if let Some(m) = &self.meter {
            inputs.palette = m.palette();
        }
        // the bolts / sparks every column shares (boltSync / sparkSync) move once a frame, before any strip draws (the lab's column 0)
        if let Strips::ShoutFx { params, shared, first_leds, .. } = &mut self.strips {
            shared.advance(params, inputs.energy, *first_leds, dt);
        }
        inputs
    }

    /// A punch flash holds on strip `j` of controller `idx` (its last frame is one colour on every LED): the beat layer is kept off it.
    pub fn flash_active(&self, idx: usize, j: usize) -> bool {
        match &self.strips {
            Strips::Fight { scenes, .. } => scenes.get(&(idx, j)).is_some_and(|s| s.flash_active()),
            _ => false,
        }
    }

    /// How high the punch column of strip `j` of controller `idx` reaches this frame (LEDs from its LED 0), `None` while none is
    /// drawn (or outside FIGHT).
    pub fn rise_top(&self, idx: usize, j: usize) -> Option<f32> {
        match &self.strips {
            Strips::Fight { scenes, .. } => scenes.get(&(idx, j)).and_then(|s| s.rise_top()),
            _ => None,
        }
    }

    /// RGB bytes of controller `idx`: each of its `strips` rendered on its own, then
    /// concatenated in LED order (flipped for `reverse` strips). A changed strip length (the
    /// device reported its real count) rebuilds that strip.
    pub fn render(&mut self, idx: usize, strips: &[ColumnLayout], inputs: &Inputs, dt: f32) -> Vec<u8> {
        let mut frame = Vec::with_capacity(strips.iter().map(|s| s.wired_leds() * 3).sum());
        let v2 = self.punch_v2_on();
        for (j, strip) in strips.iter().enumerate() {
            if v2 {
                // Punch v2 composes the punch over the strip (no beat layer here: a host that draws one calls `render_strip` and `v2_compose`)
                let mut rgb = self.render_strip(idx, j, strip, inputs, dt).to_vec();
                self.v2_compose_bytes(idx, j, &mut rgb);
                append_strip(&mut frame, &rgb, strip);
            } else {
                let rgb = self.render_strip(idx, j, strip, inputs, dt);
                append_strip(&mut frame, rgb, strip);
            }
        }
        frame
    }

    /// Punch v2 (`led.punch_fx.v2`) is on. Then `render_strip` returns the strip WITHOUT the punch (flash, rings, wave) and the dance
    /// kick: the host draws its beat layer over it and calls [`Self::v2_compose`]; [`Self::render`] does both without a beat layer.
    pub fn punch_v2_on(&self) -> bool {
        matches!(&self.strips, Strips::Fight { style, .. } if style.fx.v2.on)
    }

    /// Punch v2 on strip `j` of controller `idx`: `base` is what `render_strip` returned and `frame` that with the beat dance drawn
    /// over it (RGB 0..1, LED 0 first, `leds * 3` floats each); on return `frame` is the strip to show. False (and `frame` untouched):
    /// v2 is off, the strip is not built yet or the buffers do not fit.
    pub fn v2_compose(&mut self, idx: usize, j: usize, base: &[f32], frame: &mut [f32]) -> bool {
        let background = self.meter.as_ref().map_or(0.0, |m| m.background());
        let dance = self.v2_dance().unwrap_or_default();
        match &self.strips {
            Strips::Fight { scenes, .. } => scenes.get(&(idx, j)).is_some_and(|s| s.v2_compose(base, frame, background, dance)),
            _ => false,
        }
    }

    /// Punch v2's dance level now (`None` = v2 off or not FIGHT): the height the last punch rings reached, held 5 s and eased back
    /// ([`crate::punch_v2::DanceLevel`]). With v2 on it, not the activity meter's background, sets how high the dance lives: the host moves the
    /// beat style toward [`crate::meter::dance_targets`] by its weight before drawing the dance, and `v2_compose` cuts the dance above its cap.
    pub fn v2_dance(&self) -> Option<crate::punch_v2::DanceNow> {
        match &self.strips {
            Strips::Fight { style, .. } if style.fx.v2.on => Some(self.dance.now_on_beat(&style.fx.v2, self.v2_pulse)),
            _ => None,
        }
    }

    /// The beat style fields Punch v2's dance level moves and their targets now (`None` = v2 off or not FIGHT), the weight is
    /// [`Self::v2_dance`]'s: [`crate::meter::dance_targets`] at the meter's `full_min_lit` and the level.
    pub fn v2_dance_targets(&self) -> Option<[(&'static str, f32); 14]> {
        let d = self.v2_dance()?;
        let min_lit = self.meter.as_ref().map_or(0.0, |m| m.style().full_min_lit);
        Some(crate::meter::dance_targets(min_lit, d.level))
    }

    /// The beat under Punch v2's dance level this frame (Yarden 9.12, fourth round): `since` = seconds since the track's last beat (latency
    /// applied), `period` = its length, from the host's beat layer (brain `BeatLayer::beat_phase`, sim beatlayer.js `beatPhase`); NaN = no beat
    /// (no grid, no music, before the first beat): no swing. [`Self::v2_dance`]'s `drop` and so `v2_compose`'s cut follow it. Set it every frame before `v2_compose`.
    pub fn set_v2_beat(&mut self, since: f32, period: f32) {
        self.v2_pulse = crate::punch_v2::beat_pulse(since, period);
    }

    /// [`Self::v2_compose`] on RGB bytes with no dance (the strip as `render_strip` returned it).
    fn v2_compose_bytes(&mut self, idx: usize, j: usize, rgb: &mut [u8]) {
        let base: Vec<f32> = rgb.iter().map(|&x| x as f32 / 255.0).collect();
        let mut frame = base.clone();
        if self.v2_compose(idx, j, &base, &mut frame) {
            for (o, v) in rgb.iter_mut().zip(frame) {
                *o = (v.clamp(0.0, 1.0) * 255.0).round() as u8;
            }
        }
    }

    /// One strip, bottom LED first. `layout` says which column this is and how far from the bag.
    pub fn render_strip(&mut self, idx: usize, j: usize, layout: &ColumnLayout, inputs: &Inputs, dt: f32) -> &[u8] {
        let preset = self.preset;
        match &mut self.strips {
            Strips::ShoutFx { fx, params, shared, first_leds } => {
                if (idx, j) == (0, 0) {
                    *first_leds = layout.leds;
                }
                let strip = fx.entry((idx, j)).or_insert_with(|| ShoutFx::new(layout.leds, strip_seed(idx, j)));
                if strip.len() != layout.leds {
                    *strip = ShoutFx::new(layout.leds, strip_seed(idx, j));
                }
                let drive = ShoutDrive { level: inputs.shout_level, mult: inputs.shout_mult.max(1.0), max_mult: inputs.shout_max_mult };
                strip.render(params, preset, inputs.energy, dt, shared, drive)
            }
            Strips::Shout { comps, meter, look } => {
                let look = *look;
                let build = |meter: &ShoutMeterStyle| match preset {
                    Some(p) => scenes::warming_preset_look(*layout, meter.clone(), p, look),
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
