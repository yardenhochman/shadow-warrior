//! The arena LED renderer (`shadow-warrior-led`) for the browser simulator, through wasm-bindgen.
//!
//! [`LedRenderer`] is one SHOUT or FIGHT scene on `columns` strips of `leds` LEDs (the brain's
//! `ColumnLayout`, column 0 first, LED 0 at the bottom). Feed it the brain's events (`energy`,
//! `shout`, `shout_level`, `punch`) and call `render(dt)` once per frame: the bytes are what the
//! brain would send to the strips for the same inputs (tested against the brain's golden frames,
//! `simulator/web/test/led_parity.mjs`). [`PresetPicker`] is the brain's preset rules.
mod punch_look;

use rand::rngs::StdRng;
use rand::SeedableRng;
use shadow_warrior_led::arena::{ArenaScene, SceneStyle};
use shadow_warrior_led::presets::moments::{self, Moment};
use shadow_warrior_led::layers::BaseLook;
use shadow_warrior_led::presets::accent::Accent;
use shadow_warrior_led::presets::{self, Mode, PresetId};
use shadow_warrior_led::meter::{self, MeterStyle};
use shadow_warrior_led::shout_fx::{ParamValue, ShoutFxParams};
use shadow_warrior_led::{ColumnLayout, FxLevels, ShoutScoring};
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
    /// The SHOUT lab look's params (`led.shout_fx` over Yarden's defaults).
    fx: ShoutFxParams,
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
        Self::with_look(columns, leds, mode_name, preset_name, true)
    }

    /// Like `new`; `lab_look` false = SHOUT draws the older preset look (`led.shout_lab_look` false).
    pub fn with_look(columns: u32, leds: u32, mode_name: &str, preset_name: &str, lab_look: bool) -> Result<LedRenderer, JsError> {
        let (columns, leds) = (columns.max(1) as usize, leds.max(1) as usize);
        let strips: Vec<ColumnLayout> = (0..columns).map(|c| ColumnLayout::new(c, columns, leds, false)).collect();
        let style = if lab_look { SceneStyle::default() } else { SceneStyle::older_shout() };
        Ok(LedRenderer {
            scene: ArenaScene::new(mode(mode_name)?, &style, preset(preset_name)?),
            fx: ShoutFxParams::default(),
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

    /// `led.fight_shout_red` (0..1, brain default 1; Yarden 10.12): FIGHT's red shout bar from the floor, as high as the shout is loud,
    /// under the punch's flash and ring; 0 = the faint cyan voice meter as before. A change rebuilds the fight strips (an instant cut).
    pub fn set_fight_shout_red(&mut self, v: f32) {
        self.scene.set_fight_shout_red(v);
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

    /// `led.shout_alive` / `led.shout_sparks` / `led.shout_charge` (0..1, brain defaults 1, 1, 1): the alive fill, the sparks
    /// and crackle, the charge-up near the top. A change rebuilds the shout strips (an instant cut).
    pub fn set_shout_fx(&mut self, alive: f32, sparks: f32, charge: f32) {
        self.scene.set_shout_fx(alive, sparks, charge);
    }

    /// `led.shout_flicker` (0..1, 1), `led.shout_flicker_dir` (-1..1, 1 = slows as the bar fills) and `led.shout_electric`
    /// (0..1, 1): the SHOUT build-up. A change rebuilds the shout strips (an instant cut).
    pub fn set_shout_elec(&mut self, flicker: f32, flicker_dir: f32, electric: f32) {
        self.scene.set_shout_elec(flicker, flicker_dir, electric);
    }

    /// `led.shout_fill_hue` (degrees 0..360, negative = a new hue per WARMING session), the session `seed` (the sim advances it by
    /// 3 per session so two sessions never repeat a hue), `led.shout_white_point` (0.65: the fill whitens from this bar level,
    /// 1 = never) and `led.shout_white_exp` (1). A change rebuilds the shout strips (an instant cut).
    pub fn set_shout_fill(&mut self, hue: f32, seed: u32, white_point: f32, white_exp: f32) {
        self.scene.set_shout_fill(hue, seed, white_point, white_exp);
    }

    /// The hue the SHOUT fill is drawn in (degrees), or -1 outside SHOUT.
    pub fn shout_fill_hue(&self) -> f32 {
        self.scene.shout_fill_hue().unwrap_or(-1.0)
    }

    /// `led.shout_fx`: one SHOUT lab param by its lab key (`simulator/web/lab/effects/shout.js`), `value` a number or a
    /// `#rrggbb` colour as text. False for an unknown key or a bad value (nothing changes). Applies from the next frame.
    pub fn shout_fx_set(&mut self, key: &str, value: &str) -> bool {
        if !set_param(&mut self.fx, key, value) {
            return false;
        }
        self.scene.set_shout_fx_params(&self.fx);
        true
    }

    /// Back to Yarden's tuned defaults.
    pub fn shout_fx_reset(&mut self) {
        self.fx = ShoutFxParams::default();
        self.scene.set_shout_fx_params(&self.fx);
    }

    /// Seconds into the SHOUT end sequence on column `c`; negative while it does not play.
    pub fn shout_end_age(&self, c: u32) -> f32 {
        self.scene.shout_end_age(c as usize, 0).unwrap_or(-1.0)
    }

    /// `EnergyChanged { energy, max_energy }`: the active bar (SHOUT bar in shout, FIGHT bar in fight).
    pub fn energy(&mut self, energy: f32, max_energy: f32) {
        self.scene.inputs().on_energy(energy, max_energy);
    }

    /// `ShoutDetected { intensity }`.
    pub fn shout(&mut self, intensity: f32) {
        self.scene.inputs().on_shout(intensity);
    }

    /// `ShoutLevel { level, db_above_floor }` (level 0..1, ~30 Hz while audio flows); the dB gives the scoring's shout
    /// multiplier that lifts the SHOUT look's white head.
    pub fn shout_level(&mut self, level: f32, db_above_floor: f32) {
        self.scene.inputs().on_shout_level(level, db_above_floor);
    }

    /// The scoring numbers behind the shout multiplier: `arena.shout_strong_ref_db` / `_full_db` / `_max_mult`.
    pub fn set_shout_scoring(&mut self, ref_db: f32, full_db: f32, max_mult: f32) {
        self.scene.inputs().set_shout_scoring(ShoutScoring { ref_db, full_db, max_mult });
    }

    /// `PunchScored { intensity }` (0..100). Punch ids and the punch "rage" are derived from
    /// these, as in the brain.
    pub fn punch(&mut self, intensity: f32) {
        self.scene.inputs().on_punch(intensity);
    }

    /// `PunchScored { intensity, strong, timing > 1, fall_sec }`: a punch with the scoring's verdict (strong tier,
    /// timing hit) and the fall time of the timing segment that follows it.
    pub fn punch_scored(&mut self, intensity: f32, strong: bool, timed: bool, fall_sec: f32) {
        self.scene.inputs().on_punch_scored(intensity, strong, timed, fall_sec);
    }

    /// A scored punch below the strong tier with its festivity 0..1 (Yarden 5.12): from a medium punch its echoes, sparks and
    /// rise colour ramp toward the strong punch's look (0 = the plain base, as `punch_scored` with `strong` false).
    pub fn punch_festive(&mut self, intensity: f32, festive: f32, timed: bool, fall_sec: f32) {
        self.scene.inputs().on_punch_festive(intensity, festive, timed, fall_sec);
    }

    /// An explosion: the fight starts, or the FIGHT bar filled. `strength` 0..2.
    pub fn burst(&mut self, strength: f32) {
        self.scene.inputs().on_burst(strength);
    }

    /// An accent of the effect gallery (`presets::accent`): `id` from [`accent_ids`], `power` 0..100, `gain` 0..2. Right after a
    /// punch it waits for the top of that punch's rise; alone it plays at once.
    pub fn accent(&mut self, id: &str, power: f32, gain: f32) -> Result<(), JsError> {
        let a = Accent::parse(id).ok_or_else(|| JsError::new(&format!("unknown accent '{id}'")))?;
        self.scene.inputs().on_accent(a, power, gain);
        Ok(())
    }

    /// The base punch's rise look (`base`, `base_fill`, `base_white`, `base_amber`); rebuilds the fight strips (an instant cut).
    pub fn set_base_look(&mut self, id: &str) -> Result<(), JsError> {
        let b = BaseLook::parse(id).ok_or_else(|| JsError::new(&format!("unknown base look '{id}'")))?;
        self.scene.set_base_look(b);
        Ok(())
    }

    /// How strongly each FIGHT stage effect shows, 0 = off .. 2 (Controls sliders): punch flash, strong-punch
    /// colour and echo, timing segment, explosions, the preset's FIGHT ambient look (brightness; 0 = dark between punches).
    pub fn set_fx_levels(&mut self, flash: f32, strong: f32, timing: f32, burst: f32, ambient: f32) {
        let c = |x: f32| if x.is_finite() { x.clamp(0.0, 2.0) } else { 1.0 };
        self.scene.inputs().set_fx_levels(FxLevels { flash: c(flash), strong: c(strong), timing: c(timing), burst: c(burst), ambient: c(ambient) });
    }

    /// `led.punch_flash_ms` (20..300, default 130: the impact flash of every punch). `led.strong_echoes` (0..6, default 3) and `led.timing_fall_from_led0` (default false: the segment starts at the top, LED n-1,
    /// and falls to LED 0, the bottom the SHOUT bar fills from). A change rebuilds the fight strips (an instant cut).
    pub fn set_fight_fx(&mut self, echoes: u32, fall_from_led0: bool, flash_ms: f32) {
        self.scene.set_fight_fx(echoes, fall_from_led0, flash_ms);
    }

    /// `led.echo_zone` / 100 and `led.echo_fade_ms` (defaults 1 and 120): the strong punch's echoes cover `zone` (0.05..1) of the
    /// strip from LED 0 and fade out over `fade_ms` after their hold (0 = cut). 1 and 0 = the old whole-strip blocks. A change
    /// rebuilds the fight strips.
    pub fn set_echo_style(&mut self, zone: f32, fade_ms: f32) {
        self.scene.set_echo_style(zone, fade_ms);
    }

    /// A punch flash holds on any column in the last `render`: the frame is one colour on every LED and the beat layer stays off it.
    pub fn flash_active(&self) -> bool {
        (0..self.strips.len()).any(|c| self.scene.flash_active(c, 0))
    }

    /// FIGHT activity meter tunables (`led.meter_max_tier` 0..3, `led.meter_fill_sec`, `led.meter_drain_sec`, and the full
    /// strip's `led.fullstrip_sec`, `led.fullstrip_drain_sec`, `led.fullstrip_min_lit`); the level is kept.
    pub fn set_meter(&mut self, max_tier: u32, fill_sec: f32, drain_sec: f32, full_sec: f32, full_drain_sec: f32, full_min_lit: f32) {
        self.scene.set_meter(MeterStyle { max_tier, fill_sec, drain_sec, full_sec, full_drain_sec, full_min_lit });
    }

    /// The full strip's brightness between beats now (`led.fullstrip_min_lit` as the renderer clamped it; the argument of
    /// [`meter_beat_targets`]).
    pub fn meter_min_lit(&self) -> f32 {
        self.scene.meter().map_or(MeterStyle::default().full_min_lit, |m| m.style().full_min_lit)
    }

    /// The activity meter's fill level 0..1 (0 outside FIGHT).
    pub fn meter_level(&self) -> f32 {
        self.scene.meter().map_or(0.0, |m| m.level())
    }

    /// The tier showing, 0..3 (capped at the max tier; 0 outside FIGHT).
    pub fn meter_tier(&self) -> u32 {
        self.scene.meter().map_or(0, |m| m.tier())
    }

    /// Palette weights `[arcade, storm]` of the punch colours (the rest is fire, the scene's own).
    pub fn meter_palette(&self) -> Vec<f32> {
        self.scene.meter().map_or(vec![0.0, 0.0], |m| m.palette().to_vec())
    }

    /// How far the beat dance grows into the background, 0..1 (the level; 0 at max tier 0 or outside FIGHT).
    pub fn meter_background(&self) -> f32 {
        self.scene.meter().map_or(0.0, |m| m.background())
    }

    /// The beat dance's minimum punch boost now (the brain's `BeatLayer::set_activity`).
    pub fn meter_beat_lift(&self) -> f32 {
        meter::beat_lift(self.meter_background())
    }

    /// The beat dance's fallback colour now (RGB 0..1) in the tier palette; empty at fire (the dance keeps its own).
    pub fn meter_beat_fallback(&self) -> Vec<f32> {
        meter::beat_fallback(self.scene.meter().map_or([0.0; 2], |m| m.palette())).map_or(Vec::new(), |c| c.to_vec())
    }

    /// Punch v2's dance level now (`led::punch_v2::DanceLevel`, Yarden 9.12 third round: the dance lives under the height the last rings reached):
    /// `[level, weight, lift]` (the height as a share of the strip, how far the beat style moves toward [`Self::v2_dance_targets`], the dance's
    /// minimum punch boost); empty with Punch v2 off or outside FIGHT (the host then uses the activity meter, `meter_*`, as before).
    pub fn v2_dance(&self) -> Vec<f32> {
        self.scene.v2_dance().map_or(Vec::new(), |d| vec![d.level, d.weight, meter::beat_lift(d.weight)])
    }

    /// The beat under Punch v2's dance level this frame (9.12 fourth round): seconds since the track's last beat and that beat's length (beatlayer.js
    /// `beatPhase`; NaN = no beat: no swing). Call every FIGHT frame before `punch_v2_compose`, which then cuts the dance at [`Self::v2_dance_cap`].
    pub fn set_v2_beat(&mut self, since: f32, period: f32) {
        self.scene.set_v2_beat(since, period);
    }

    /// The height (share of the strip) above which `punch_v2_compose` cuts the dance this frame: the level less the beat's drop, 1 = no cut
    /// (no hold, Punch v2 off or not FIGHT).
    pub fn v2_dance_cap(&self) -> f32 {
        self.scene.v2_dance().map_or(1.0, |d| if d.weight > 0.0 { d.cap() } else { 1.0 })
    }

    /// The beat style fields Punch v2's dance level moves and their targets now, as `name=value` (`meter::dance_targets`); empty with
    /// Punch v2 off or outside FIGHT.
    pub fn v2_dance_targets(&self) -> Vec<String> {
        self.scene.v2_dance_targets().map_or(Vec::new(), |t| t.iter().map(|(k, v)| format!("{k}={v}")).collect())
    }

    /// The beat duck while a punch plays, given the plain one (0.1 .. 1): less deep while the meter is up.
    pub fn meter_duck(&self, duck: f32) -> f32 {
        meter::duck_with(duck, self.meter_background())
    }

    /// The next frame, `dt` seconds after the previous one: every column in order, each
    /// `leds * 3` RGB bytes from the bottom LED up.
    ///
    /// With Punch v2 on (`led.punch_fx.v2`, on by default since 8.12) the punch (short flash, ring, combo wave) is composed over the strip here,
    /// with no beat dance under it; a host that draws its own beat layer uses [`Self::render_base`], draws the dance over it and
    /// calls [`Self::punch_v2_compose`] per column.
    pub fn render(&mut self, dt: f32) -> Vec<u8> {
        self.render_base(dt);
        if self.scene.punch_v2_on() {
            for c in 0..self.strips.len() {
                let off: usize = self.strips[..c].iter().map(|s| s.leds * 3).sum();
                let n = self.strips[c].leds * 3;
                let base: Vec<f32> = self.frame[off..off + n].iter().map(|&x| x as f32 / 255.0).collect();
                let mut f = base.clone();
                if self.scene.v2_compose(c, 0, &base, &mut f) {
                    for (o, v) in self.frame[off..off + n].iter_mut().zip(f) {
                        *o = (v.clamp(0.0, 1.0) * 255.0).round() as u8;
                    }
                }
            }
        }
        self.frame.clone()
    }

    /// Like `render`, but with Punch v2 on the strip WITHOUT the punch (flash, rings, wave) and the dance kick: draw the beat dance over
    /// it, then call `punch_v2_compose` on each column. Without Punch v2 the same bytes as `render`.
    pub fn render_base(&mut self, dt: f32) -> Vec<u8> {
        let inputs = self.scene.begin_frame(dt);
        self.frame.clear();
        for (c, strip) in self.strips.iter().enumerate() {
            let rgb = self.scene.render_strip(c, 0, strip, &inputs, dt);
            self.frame.extend_from_slice(rgb);
        }
        self.frame.clone()
    }

    /// Punch v2 (`led.punch_fx.v2`) is on: the host composes it with `punch_v2_compose`.
    pub fn punch_v2_on(&self) -> bool {
        self.scene.punch_v2_on()
    }

    /// Punch v2 on column `col`: `base` is the column as `render_base` gave it (RGB 0..1, LED 0 first), `frame` that with the beat dance
    /// drawn over it; `frame` becomes the column to show. False (and `frame` untouched): v2 is off, `col` is not a column or the
    /// buffers differ in length.
    pub fn punch_v2_compose(&mut self, col: u32, base: &[f32], frame: &mut [f32]) -> bool {
        self.scene.v2_compose(col as usize, 0, base, frame)
    }

    /// The distance in ms to the nearest beat of the song that is playing, for the next punch reported (Punch v2's "on the beat"; a
    /// negative or non-finite value = no song). Call it right before `punch`, `punch_scored` or `punch_festive`; the punch uses it up.
    pub fn set_beat_ms(&mut self, ms: f32) {
        self.scene.inputs().beat_for_next_punch(ms);
    }
}

/// The COOLDOWN look (`led::cooldown`): the strip fades out in the colour of the preset the fight ran in.
#[wasm_bindgen]
pub struct CooldownRenderer {
    colour: [f32; 3],
    columns: usize,
    leds: usize,
    light: f32,
    one: Vec<u8>,
    frame: Vec<u8>,
}

#[wasm_bindgen]
impl CooldownRenderer {
    /// `columns` strips of `leds` LEDs in the colour of `preset_name` (a fight preset or "classic").
    #[wasm_bindgen(constructor)]
    pub fn new(columns: u32, leds: u32, preset_name: &str) -> Result<CooldownRenderer, JsError> {
        Ok(CooldownRenderer {
            colour: shadow_warrior_led::cooldown::scene_colour(preset(preset_name)?),
            columns: columns.max(1) as usize,
            leds: leds.max(1) as usize,
            light: 1.0,
            one: Vec::new(),
            frame: Vec::new(),
        })
    }

    /// `led.cooldown_light` 0..1: the yellow drain light's brightness; 0 = the ember fade in the preset's colour.
    pub fn set_light(&mut self, light: f32) {
        self.light = light;
    }

    /// Every column at `progress` 0..1 through the cooldown, `elapsed_sec` after it began, each `leds * 3` RGB bytes from LED 0.
    pub fn render(&mut self, progress: f32, elapsed_sec: f32) -> Vec<u8> {
        shadow_warrior_led::cooldown::render(self.colour, self.leds, progress, elapsed_sec, self.light, &mut self.one);
        self.frame.clear();
        for _ in 0..self.columns {
            self.frame.extend_from_slice(&self.one);
        }
        self.frame.clone()
    }
}

/// The STANDBY breath (`led::standby`): every column breathes in one colour between a floor and a peak.
#[wasm_bindgen]
pub struct StandbyRenderer {
    style: shadow_warrior_led::standby::BreathStyle,
    columns: usize,
    leds: usize,
    one: Vec<u8>,
    frame: Vec<u8>,
}

#[wasm_bindgen]
impl StandbyRenderer {
    /// `columns` strips of `leds` LEDs, the default look (Yarden's 6.12 values: green, 4 s, 0.45..1, 4.2 s ease-in, no snap).
    #[wasm_bindgen(constructor)]
    pub fn new(columns: u32, leds: u32) -> StandbyRenderer {
        StandbyRenderer {
            style: Default::default(),
            columns: columns.max(1) as usize,
            leds: leds.max(1) as usize,
            one: Vec::new(),
            frame: Vec::new(),
        }
    }

    /// `led.standby_hue`, `led.standby_period_sec`, `led.standby_floor`, `led.standby_peak`.
    pub fn set_style(&mut self, hue: f32, period_sec: f32, floor: f32, peak: f32) {
        self.style = shadow_warrior_led::standby::BreathStyle { hue, period_sec, floor, peak, ..self.style };
    }

    /// `led.standby_ease_sec`: seconds from dark up to the floor when STANDBY begins.
    pub fn set_ease(&mut self, ease_sec: f32) {
        self.style.ease_sec = ease_sec;
    }

    /// `led.standby_snap`: move the colour to whole duty levels of the strip pipeline (the bridge's `brightness`, `gamma` and
    /// WLED `bus_bri`, from its status) so every LED shows one level through the dither. `bus_bri` 0 = no snap.
    pub fn set_snap(&mut self, brightness: f32, gamma: f32, bus_bri: u32) {
        self.style.snap = (bus_bri > 0 && brightness.is_finite() && gamma.is_finite() && brightness > 0.0 && gamma > 0.0)
            .then(|| shadow_warrior_led::standby::StripLevels { brightness, gamma, bus_bri: bus_bri.min(255) as u8 });
    }

    /// The ease-in actually used (the brain's clamp), for the caller's whole-breath wrap.
    pub fn ease(&self) -> f32 {
        self.style.ease()
    }

    /// Every column `elapsed_sec` after STANDBY began, each `leds * 3` RGB bytes from LED 0.
    pub fn render(&mut self, elapsed_sec: f32) -> Vec<u8> {
        shadow_warrior_led::standby::render(&self.style, self.leds, elapsed_sec, &mut self.one);
        self.frame.clear();
        for _ in 0..self.columns {
            self.frame.extend_from_slice(&self.one);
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

    /// A mode starts: FIGHT starts in the activity meter's fire base (inferno) when it is enabled, SHOUT picks at random.
    pub fn enter(&mut self, mode_name: &str) -> Result<String, JsError> {
        Ok(name(self.0.enter(mode(mode_name)?)))
    }

    /// Show `preset` in `mode` now (the dashboard's force).
    pub fn force(&mut self, mode_name: &str, preset_name: &str) -> Result<(), JsError> {
        if let Some(p) = preset(preset_name)? {
            self.0.force(mode(mode_name)?, p);
        }
        Ok(())
    }
}

/// The beat style fields the activity meter moves and their targets at a full strip (`meter::beat_targets(min_lit)`), as
/// `name=value` strings (beatlayer.js names); the sim moves `s[name]` toward value by the background level (`meter::beat_field`).
#[wasm_bindgen]
pub fn meter_beat_targets(min_lit: f32) -> Vec<String> {
    meter::beat_targets(min_lit).iter().map(|(k, v)| format!("{k}={v}")).collect()
}

/// The meter background eased for the real strip (`meter::BackgroundEnvelope`): the sim runs the brain's envelope on the
/// beat dance's light, column by column.
#[wasm_bindgen]
#[derive(Default)]
pub struct BackgroundEnvelope(meter::BackgroundEnvelope);

#[wasm_bindgen]
impl BackgroundEnvelope {
    #[wasm_bindgen(constructor)]
    pub fn new() -> BackgroundEnvelope {
        BackgroundEnvelope::default()
    }

    /// Column `column`: `after` (RGB 0..1 with the dance drawn) becomes `before` + the eased dance light.
    pub fn apply(&mut self, column: u32, before: &[f32], after: &mut [f32], dt: f32, level: f32) {
        self.0.apply((0, column), before, after, dt, level);
    }

    pub fn reset(&mut self) {
        self.0.reset();
    }
}

/// Every accent id of the effect gallery, in catalogue order (`strong`, `explosion`, `pulse`, `sig:*`, `<preset>:*`).
#[wasm_bindgen]
pub fn accent_ids() -> Vec<String> {
    Accent::all().iter().map(Accent::id).collect()
}

/// An accent's display name, group (`stage`, `classic`, `signature`, a preset) and tier (`jab`, `hook`, `heavy` or ""), joined by '|'.
#[wasm_bindgen]
pub fn accent_info(id: &str) -> String {
    Accent::parse(id).map_or_else(String::new, |a| format!("{}|{}|{}", a.name(), a.group(), a.tier()))
}

/// The base looks' ids (`base` first: the default).
#[wasm_bindgen]
pub fn base_looks() -> Vec<String> {
    BaseLook::ALL.iter().map(|b| b.id().to_string()).collect()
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

/// Output smoothing of the final strip frame (`shadow_warrior_led::smooth`, `led.out_release_ms`; js/live.js): instant attack,
/// exponential release of `release_ms` per LED, and a dim-floor snap `floor` (0..255, 0 = off; the sim's `out_floor`).
#[wasm_bindgen]
pub struct OutputSmoother(shadow_warrior_led::smooth::OutputSmoother);

#[wasm_bindgen]
impl OutputSmoother {
    #[wasm_bindgen(constructor)]
    pub fn new(release_ms: f32, floor: u32) -> OutputSmoother {
        OutputSmoother(shadow_warrior_led::smooth::OutputSmoother::new(release_ms, floor.min(255) as u8))
    }

    pub fn set(&mut self, release_ms: f32, floor: u32) {
        self.0.set(release_ms, floor.min(255) as u8);
    }

    /// Smooth one RGB frame in place (`dt` seconds since the previous one) and return it.
    pub fn apply(&mut self, mut frame: Vec<u8>, dt: f32) -> Vec<u8> {
        self.0.apply(&mut frame, dt);
        frame
    }
}

fn set_param(p: &mut ShoutFxParams, key: &str, value: &str) -> bool {
    let v = value.trim();
    if v.starts_with('#') {
        p.set(key, ParamValue::Colour(v))
    } else {
        v.parse::<f32>().is_ok_and(|x| p.set(key, ParamValue::Num(x)))
    }
}

/// The SHOUT lab look's params as `key=value` (Yarden's tuned defaults; colours `#rrggbb`), in the lab's order.
#[wasm_bindgen]
pub fn shout_fx_defaults() -> Vec<String> {
    ShoutFxParams::default().entries().into_iter().map(|(k, v)| format!("{k}={v}")).collect()
}

/// Seconds from a full SHOUT bar to FIGHT (the brain's `LedConfig::shout_end_sec`): the lab look's end sequence with
/// `keys[i] = values[i]` over the defaults (keys that do not apply are skipped), 0 with the older look.
#[wasm_bindgen]
pub fn shout_end_sec(keys: Vec<String>, values: Vec<String>, lab_look: bool) -> f32 {
    if !lab_look {
        return 0.0;
    }
    let mut p = ShoutFxParams::default();
    for (k, v) in keys.iter().zip(values.iter()) {
        set_param(&mut p, k, v);
    }
    p.end_sec()
}

/// Seconds from the start of the end sequence to its fireball's first frame (after the blackouts), for the same params as
/// [`shout_end_sec`]; negative with the older look or without an end sequence (`blast` 0).
#[wasm_bindgen]
pub fn shout_fire_sec(keys: Vec<String>, values: Vec<String>, lab_look: bool) -> f32 {
    if !lab_look {
        return -1.0;
    }
    let mut p = ShoutFxParams::default();
    for (k, v) in keys.iter().zip(values.iter()) {
        set_param(&mut p, k, v);
    }
    p.fire_at().unwrap_or(-1.0)
}
