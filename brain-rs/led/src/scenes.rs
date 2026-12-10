//! Scene constructors: which layers, in which order, for each arena state.
use super::layers::{
    Ember, EmberStyle, EnergyBar, EnergyBarStyle, FightFx, FightFxStyle, PunchPulse, PunchStyle, ShoutGlow,
    ShoutGlowStyle, ShoutMeter, ShoutMeterStyle, ShoutRed, ShoutRipple, ShoutRippleStyle,
};
use super::presets::signatures::SignatureLayer;
use super::presets::accent::AccentLayer;
use super::presets::{Mode, PresetId, PresetLayer, ShoutLook};
use super::layers::fight_fx::{FlashTakeover, RiseTop};
use super::punch_v2::{Guard as V2Guard, PunchV2};
use super::{Blend, ColumnLayout, Compositor, Inputs};

/// Most one-shot layers alive at once in warming (it spawns none today).
const MAX_ONESHOTS: usize = 32;
/// Most punch pulses alive at once per strip in a fight; the oldest is dropped beyond this.
pub const FIGHT_MAX_PULSES: usize = 8;

#[cfg(test)]
/// SHOUT (this function keeps its old name): the persistent energy bar with the live shout glow added around its head.
pub fn warming(len: usize) -> Compositor {
    warming_with(len, ShoutMeterStyle::default())
}

/// WARMING with an explicit shout meter look: bar, then the live shout meter (screened over the
/// bar, from the base up to `shout_level`), then the glow. Intensity 0 leaves the meter out.
pub fn warming_with(len: usize, meter: ShoutMeterStyle) -> Compositor {
    let mut c = Compositor::new(len, MAX_ONESHOTS);
    c.push(
        Box::new(EnergyBar::new(EnergyBarStyle::default())),
        Blend::Normal,
        1.0,
    );
    if meter.intensity > 0.0 {
        c.push(Box::new(ShoutMeter::new(meter)), Blend::Screen, 1.0);
    }
    c.push(
        Box::new(ShoutGlow::new(ShoutGlowStyle::default())),
        Blend::Add,
        1.0,
    );
    c
}

/// SHOUT drawn by an effect preset (docs/LEDS.md, presets): the preset's energy bar look, then the
/// live shout meter screened over it. Shout kicks are the preset's own (no `ShoutGlow`).
pub fn warming_preset(layout: ColumnLayout, meter: ShoutMeterStyle, preset: PresetId) -> Compositor {
    warming_preset_look(layout, meter, preset, ShoutLook::OFF)
}

/// [`warming_preset`] with the SHOUT bar emphasis and low flame (`led.shout_fill_boost`, `led.shout_low_flame`).
pub fn warming_preset_look(layout: ColumnLayout, meter: ShoutMeterStyle, preset: PresetId, look: ShoutLook) -> Compositor {
    let mut c = Compositor::new(layout.leds, 0);
    c.push(
        Box::new(
            PresetLayer::new(
                preset,
                Mode::Shout,
                layout.leds,
                layout.column,
                layout.columns_total,
                layout.bag_distance,
            )
            .with_shout_look(look),
        ),
        Blend::Normal,
        1.0,
    );
    if meter.intensity > 0.0 {
        c.push(Box::new(ShoutMeter::new(meter)), Blend::Screen, 1.0);
    }
    c
}

/// Everything tunable about the fight look.
#[derive(Clone, Debug)]
pub struct FightStyle {
    pub ember: EmberStyle,
    pub punch: PunchStyle,
    pub shout: ShoutRippleStyle,
    /// Optional thin energy bar under the fire (off by default).
    pub energy_bar: bool,
    pub energy_bar_style: EnergyBarStyle,
    /// Opacity of the energy bar when enabled.
    pub energy_bar_opacity: f32,
    pub max_pulses: usize,
    /// Live shout meter at the base of the column, under the ripple and the punch pulses.
    /// `None` (the default here) = no meter; the arena config enables it at a reduced intensity.
    pub shout_meter: Option<ShoutMeterStyle>,
    /// Draw the fight with this effect preset instead of the classic ember + pulses + ripple.
    pub preset: Option<PresetId>,
    /// Heavy punches draw one of the six heavy signatures (`presets::signatures`) instead of the
    /// preset's own heavies or the classic heavy pulse (`led.heavy_signatures`, off by default).
    pub signatures: bool,
    /// The FIGHT stage effects over the look: punch flash, strong-punch colour and echo, timing segment,
    /// explosions (`layers::fight_fx`).
    pub fx: FightFxStyle,
    /// The presets' own random punch effects (and the classic punch pulses) instead of the one base punch: only for the
    /// effect gallery. Off: every punch is flash, rise, fall (`layers::fight_fx`).
    pub legacy_punch_fx: bool,
    /// The red shout bar (`led.fight_shout_red`, 0..1; `layers::ShoutRed`): above 0 it replaces `shout_meter`. 0 here (the arena
    /// style turns it on), so the scene tests keep their frames.
    pub shout_red: f32,
}

impl Default for FightStyle {
    fn default() -> Self {
        let mut shout = ShoutRippleStyle::default();
        let punch = PunchStyle::default();
        shout.bag_height = punch.bag_height;
        FightStyle {
            ember: EmberStyle::default(),
            punch,
            shout,
            energy_bar: false,
            energy_bar_style: EnergyBarStyle::default(),
            energy_bar_opacity: 0.5,
            max_pulses: FIGHT_MAX_PULSES,
            shout_meter: None,
            preset: None,
            signatures: false,
            fx: FightFxStyle::default(),
            legacy_punch_fx: false,
            shout_red: 0.0,
        }
    }
}

/// The accents (effect gallery roles) of one strip, over the base punch.
fn accent_layer(layout: &ColumnLayout, style: &FightStyle) -> AccentLayer {
    AccentLayer::new(layout.leds, layout.column, layout.columns_total, layout.bag_distance, style.fx.flash_sec)
}

/// One column's FIGHT scene: ember base + optional energy bar + shout ripple (persistent) and
/// a punch pulse spawned per punch. Remembers the last punch id it spawned for, so the shared
/// `Inputs` can be handed to every strip's scene (and to the same scene twice) without
/// drawing a punch more than once.
pub struct FightScene {
    comp: Compositor,
    layout: ColumnLayout,
    style: FightStyle,
    last_punch: u64,
    /// The punch flash that holds now (set by `FightFx` while the compositor renders) and the frame that replaces the strip.
    takeover: FlashTakeover,
    flash_frame: Vec<u8>,
    flashing: bool,
    /// The top of the punch column this frame (set by `FightFx`).
    rise_top: RiseTop,
    /// Punch v2 of this strip (`led.punch_fx.v2`; `None` = off, the default).
    v2: Option<PunchV2>,
    /// The red shout bar with Punch v2: advanced in `render_layers`, painted in `v2_compose` under the punch (with the old punch it is
    /// a compositor layer instead).
    red: Option<ShoutRed>,
}

impl FightScene {
    pub fn new(layout: ColumnLayout, mut style: FightStyle) -> Self {
        style.fx.bag_distance = layout.bag_distance;
        if let Some(preset) = style.preset.filter(|_| style.fx.base.preset_colour()) {
            // the base punch is drawn in the preset's own accent colour
            if let Some(h) = preset.look().accents().first() {
                style.fx.base_color = crate::presets::rig::hsv(*h, 0.85, 1.0);
            }
        }
        let takeover: FlashTakeover = Default::default();
        let rise_top: RiseTop = Default::default();
        let v2 = style.fx.v2.on.then(|| PunchV2::new(style.fx.v2.clone(), V2Guard { on: style.fx.flash_guard.on, max_amp: style.fx.flash_guard.max_amp, per_sec: style.fx.flash_guard.per_sec }));
        // Punch v2 leaves out the effects table's extra effects (the heat ring's lower half moves down) unless `v2_desc_table`
        let accents = !style.fx.v2.on || style.fx.v2.desc_table;
        // FIGHT's red shout bar (Yarden 10.12) replaces the cyan voice meter: with Punch v2 painted under the punch in `v2_compose`,
        // with the old punch a layer in the meter's slot
        let red_on = style.shout_red > 0.0;
        let red = (red_on && v2.is_some()).then(|| ShoutRed::new(style.shout_red));
        let red_layer = (red_on && v2.is_none()).then(|| ShoutRed::new(style.shout_red));
        let meter = style.shout_meter.clone().filter(|m| m.intensity > 0.0 && !red_on);
        let mut comp = Compositor::new(layout.leds, style.max_pulses);
        if let Some(preset) = style.preset {
            // The preset draws ambient, punches and shout ripples itself.
            comp.push(
                Box::new(PresetLayer::new(
                    preset,
                    Mode::Fight,
                    layout.leds,
                    layout.column,
                    layout.columns_total,
                    layout.bag_distance,
                ).with_signatures(style.signatures)
                .with_punch_fx(style.legacy_punch_fx)),
                Blend::Normal,
                1.0,
            );
            if let Some(m) = meter.clone() {
                comp.push(Box::new(ShoutMeter::new(m)), Blend::Screen, 1.0);
            }
            if let Some(r) = red_layer.clone() {
                // over the preset (and its own shout look), under the old punch's flash and rise
                comp.push(Box::new(r), Blend::Normal, 1.0);
            }
            comp.push(Box::new(FightFx::new(style.fx.clone()).with_takeover(takeover.clone()).with_rise_top(rise_top.clone())), Blend::DimAdd, 1.0);
            if accents {
                comp.push(Box::new(accent_layer(&layout, &style)), Blend::Add, 1.0);
            }
            return FightScene { comp, layout, style, last_punch: 0, takeover, flash_frame: Vec::new(), flashing: false, rise_top, v2, red };
        }
        comp.push(
            Box::new(Ember::new(style.ember.clone())),
            Blend::Normal,
            1.0,
        );
        if style.energy_bar {
            comp.push(
                Box::new(EnergyBar::new(style.energy_bar_style.clone())),
                Blend::Normal,
                style.energy_bar_opacity,
            );
        }
        if let Some(m) = meter.clone() {
            comp.push(Box::new(ShoutMeter::new(m)), Blend::Screen, 1.0);
        }
        comp.push(
            Box::new(ShoutRipple::new(style.shout.clone())),
            Blend::Add,
            1.0,
        );
        if let Some(r) = red_layer {
            // over the teal ripple too: under the bar a shout reads red
            comp.push(Box::new(r), Blend::Normal, 1.0);
        }
        if style.signatures {
            let sig = SignatureLayer::new(
                layout.leds,
                layout.column,
                layout.columns_total,
                layout.bag_distance,
                style.punch.hook_max,
            );
            comp.push(Box::new(sig), Blend::DimAdd, 1.0);
        }
        comp.push(Box::new(FightFx::new(style.fx.clone()).with_takeover(takeover.clone()).with_rise_top(rise_top.clone())), Blend::DimAdd, 1.0);
        if accents {
            comp.push(Box::new(accent_layer(&layout, &style)), Blend::Add, 1.0);
        }
        FightScene {
            comp,
            layout,
            style,
            last_punch: 0,
            takeover,
            flash_frame: Vec::new(),
            flashing: false,
            rise_top,
            v2,
            red,
        }
    }

    /// A punch flash holds now: the frame is that colour on every LED and the beat layer stays off it.
    pub fn flash_active(&self) -> bool {
        self.flashing
    }

    /// How high the punch column reaches this frame (LEDs from LED 0), `None` while no rise is drawn.
    pub fn rise_top(&self) -> Option<f32> {
        *self.rise_top.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub fn layout(&self) -> &ColumnLayout {
        &self.layout
    }

    #[cfg(test)]
    pub fn active_pulses(&self) -> usize {
        self.comp.active_oneshots()
    }

    /// Spawn pulses for punches not seen yet, then render; `len * 3` RGB bytes, LED 0 = bottom.
    pub fn render(&mut self, dt: f32, inputs: &Inputs) -> &[u8] {
        self.render_layers(dt, inputs);
        let hold = *self.takeover.lock().unwrap_or_else(|e| e.into_inner());
        self.flashing = hold.is_some();
        match hold {
            Some(c) => {
                let px = c.map(|v| (v.clamp(0.0, 1.0) * 255.0).round() as u8);
                self.flash_frame.clear();
                for _ in 0..self.layout.leds {
                    self.flash_frame.extend_from_slice(&px);
                }
                &self.flash_frame
            }
            None => self.comp.output(),
        }
    }

    /// Punch v2 over `base` + the beat dance drawn on it: see [`PunchV2::compose`]. `background` is the activity meter's. False = v2 is off
    /// on this strip or the buffers do not fit (`frame` untouched).
    pub fn v2_compose(&self, base: &[f32], frame: &mut [f32], background: f32, dance: super::punch_v2::DanceNow) -> bool {
        let colour = self.style.fx.base.colour().unwrap_or(self.style.fx.base_color);
        let red = self.red.as_ref();
        self.v2.as_ref().is_some_and(|v| {
            v.compose_with(base, frame, background, colour, dance, |f| {
                if let Some(r) = red {
                    r.paint(f);
                }
            })
        })
    }

    /// Punch v2 is on for this strip.
    pub fn v2_on(&self) -> bool {
        self.v2.is_some()
    }

    fn render_layers(&mut self, dt: f32, inputs: &Inputs) {
        if let Some(v2) = self.v2.as_mut() {
            v2.advance(dt, &inputs.punches, inputs.fx.flash);
        }
        if let Some(r) = self.red.as_mut() {
            r.advance(dt, inputs);
        }
        let seen = self.last_punch;
        if self.style.preset.is_some() {
            // the preset layer reads the punches itself
            self.last_punch = inputs.punches.iter().map(|p| p.id).fold(seen, u64::max);
            self.comp.render(dt, inputs);
            return;
        }
        for p in inputs.punches.iter().filter(|p| p.id > seen) {
            self.last_punch = self.last_punch.max(p.id);
            if self.style.signatures && p.power >= self.style.punch.hook_max {
                continue; // the signature layer draws heavies
            }
            if !self.style.legacy_punch_fx {
                continue; // the base punch (fight_fx) is the response
            }
            let pulse = PunchPulse::new(
                &self.style.punch,
                p.power,
                self.layout.bag_distance,
                self.layout.leds,
            );
            self.comp.spawn(Box::new(pulse), Blend::Add, 1.0);
        }
        self.comp.render(dt, inputs);
    }
}

#[cfg(test)]
/// FIGHT with the default look for one column; the legacy punch pulses on (these tests cover the pulse machinery;
/// the base punch of the FIGHT stage is in `stage_tests`).
pub fn fight(len: usize, layout: ColumnLayout) -> FightScene {
    fight_with(len, layout, FightStyle { legacy_punch_fx: true, ..FightStyle::default() })
}

/// FIGHT with an explicit style (e.g. the shout meter on).
pub fn fight_with(len: usize, layout: ColumnLayout, style: FightStyle) -> FightScene {
    FightScene::new(
        ColumnLayout {
            leds: len,
            ..layout
        },
        style,
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::math::DetMath;
    use crate::layer::Punch;
    use crate::preview;

    /// WARMING as the arena plays it: shouts raise the energy in steps (it drains very slowly,
    /// 0.5 of 100 points per second) and each shout is a short loud burst on the live level.
    fn warming_frames(seconds: f32, fps: f32) -> Vec<Vec<u8>> {
        // (time, energy gained 0..1)
        let shouts = [
            (1.0, 0.18),
            (3.0, 0.20),
            (4.6, 0.25),
            (7.0, 0.17),
            (9.5, 0.45),
        ];
        let mut c = warming(180);
        let (dt, mut energy, mut frames) = (1.0 / fps, 0.0f32, Vec::new());
        for f in 0..(seconds * fps) as usize {
            let t = f as f32 * dt;
            let mut shout = 0.0f32;
            for (t0, gain) in shouts {
                if t >= t0 {
                    let age = t - t0;
                    // a 0.9 s burst: fast attack, then a flutter, then decay
                    shout = shout.max(
                        (1.0 - (-age * 40.0).exp_d())
                            * (-age / 0.35).exp_d()
                            * (0.8 + 0.2 * (age * 25.0).sin_d()),
                    );
                    if age < dt {
                        energy = (energy + gain).min(1.0);
                    }
                }
            }
            energy = (energy - 0.005 * dt).max(0.0);
            frames.push(
                c.render(
                    dt,
                    &Inputs {
                        energy,
                        shout,
                        ..Default::default()
                    },
                )
                .to_vec(),
            );
        }
        frames
    }

    /// `LED_PREVIEW_OUT=/some/dir cargo test led::scenes -- --ignored`, then
    /// `ffmpeg -i warming.ppm warming.png` and open the image.
    #[test]
    #[ignore]
    fn render_warming_filmstrip() {
        let dir =
            std::env::var("LED_PREVIEW_OUT").expect("set LED_PREVIEW_OUT to an output directory");
        let frames = warming_frames(13.0, 30.0);
        // one row per 2 frames (15 rows/s), 5 px per LED
        let rows: Vec<Vec<u8>> = frames.iter().step_by(2).cloned().collect();
        preview::write_ppm(&std::path::Path::new(&dir).join("warming.ppm"), &rows, 5, 3).unwrap();
    }

    #[test]
    fn warming_scene_runs_and_ends_on_a_full_bar() {
        let frames = warming_frames(13.0, 30.0);
        assert_eq!(frames.len(), 390);
        assert!(frames[0].iter().all(|&b| b == 0), "starts dark");
        let lit = |f: &[u8]| f.chunks(3).filter(|p| p[0] > 20).count();
        let mid = lit(&frames[(2.5 * 30.0) as usize]);
        let late = lit(&frames[(8.5 * 30.0) as usize]);
        assert!(
            mid > 20 && late > mid,
            "bar grows with the shouts: {mid} -> {late}"
        );
        // the last shout fills the bar at 9.5 s; it flashes while the energy is still at 100%
        let flash = frames[(9.5 * 30.0) as usize..(10.5 * 30.0) as usize]
            .iter()
            .any(|f| f.iter().all(|&b| b == 255));
        assert!(flash, "full bar flashes white");
    }

    // ---- shout meter ----

    fn meter_inputs(energy: f32, shout_level: f32) -> Inputs {
        Inputs { energy, shout_level, ..Default::default() }
    }

    /// Render `frames` frames of warming and return the last one as RGB triples.
    fn warming_frame(len: usize, energy: f32, level: f32) -> Vec<[u8; 3]> {
        let mut c = warming(len);
        let mut out = Vec::new();
        for _ in 0..4 {
            out = c.render(DT, &meter_inputs(energy, level)).to_vec();
        }
        out.chunks(3).map(|p| [p[0], p[1], p[2]]).collect()
    }

    /// Meter pixels are the ones with real blue: the bar is red to amber (blue ~0).
    fn meter_lit(f: &[[u8; 3]]) -> usize {
        f.iter().filter(|p| p[2] > 128).count()
    }

    #[test]
    fn meter_lights_the_expected_number_of_leds_per_strip_over_the_bar() {
        for len in [180, 60] {
            for (level, want) in [(0.0, 0), (0.5, len / 2), (1.0, len)] {
                let f = warming_frame(len, 0.4, level);
                let n = meter_lit(&f);
                assert!(
                    (n as i32 - want as i32).abs() <= 3,
                    "len {len} level {level}: {n} lit, want ~{want}"
                );
                if want > 0 {
                    assert!(f[0][2] > 128, "grows from the base");
                    assert!(level == 1.0 || f[len - 1][2] < 20, "top stays dark");
                }
            }
        }
    }

    #[test]
    fn meter_colour_differs_from_the_bar_and_adds_no_more_than_its_own_colour() {
        let on = warming_frame(180, 0.1, 0.6); // bar 0..18, meter 0..108
        let wide = |p: [u8; 3]| p.map(i32::from);
        let (bar_only, meter_only) = (wide(warming_frame(180, 0.1, 0.0)[10]), wide(on[80]));
        assert!(on[10][2] > 128, "where they overlap the screened meter reads as light, not as bar");
        assert!(bar_only[0] > bar_only[2] + 100, "bar is red-ish {bar_only:?}");
        assert!(meter_only[2] > meter_only[0] + 100 && meter_only[1] > meter_only[0] + 50, "{meter_only:?}");
        // alone, deep inside the body, it is exactly its configured colour
        let alone = warming_frame(180, 0.0, 1.0);
        assert_eq!(alone[20], [0, 200, 255]);
        // over a full white-ish bar nothing exceeds the byte range or turns darker
        let over = warming_frame(180, 0.9, 1.0);
        let under = warming_frame(180, 0.9, 0.0);
        for (o, u) in over.iter().zip(&under) {
            assert!(o.iter().zip(u).all(|(a, b)| a >= b), "screen never darkens: {o:?} {u:?}");
        }
    }

    #[test]
    fn a_zero_intensity_meter_is_left_out_of_warming() {
        let mut c = warming_with(60, ShoutMeterStyle::new([0, 200, 255], 0.0));
        let f = c.render(DT, &meter_inputs(0.0, 1.0)).to_vec();
        assert!(f.iter().all(|&b| b == 0));
    }

    #[test]
    fn meter_on_a_multi_strip_controller_follows_each_strips_length_and_direction() {
        use crate::layout::append_strip;
        let strips = [ColumnLayout::new(0, 4, 60, false), ColumnLayout::new(1, 4, 180, true)];
        let mut comps: Vec<Compositor> = strips.iter().map(|s| warming(s.leds)).collect();
        let mut frame = Vec::new();
        for _ in 0..4 {
            frame.clear();
            for (c, s) in comps.iter_mut().zip(&strips) {
                append_strip(&mut frame, c.render(DT, &meter_inputs(0.0, 0.5)), s);
            }
        }
        let px: Vec<[u8; 3]> = frame.chunks(3).map(|p| [p[0], p[1], p[2]]).collect();
        let (a, b) = px.split_at(60);
        assert!((meter_lit(a) as i32 - 30).abs() <= 3 && a[0][2] > 128 && a[59][2] < 20, "forward strip: base = first LED");
        assert!((meter_lit(b) as i32 - 90).abs() <= 3 && b[179][2] > 128 && b[0][2] < 20, "reversed strip: base = last LED");
    }

    #[test]
    fn fight_meter_is_scaled_down_and_off_without_a_style() {
        let style = FightStyle {
            shout_meter: Some(ShoutMeterStyle::new([0, 200, 255], 0.5)),
            ..FightStyle::default()
        };
        let mut with = fight_with(180, ColumnLayout::single(180), style);
        let mut without = fight(180, ColumnLayout::single(180));
        let inp = meter_inputs(0.0, 1.0);
        let (mut w, mut wo) = (Vec::new(), Vec::new());
        for _ in 0..4 {
            w = with.render(DT, &inp).to_vec();
            wo = without.render(DT, &inp).to_vec();
        }
        assert_eq!(w[20 * 3 + 2], 128, "half-strength cyan (blue 255 * 0.5) over the dark base");
        assert!(wo.chunks(3).all(|p| p[2] < 60), "no meter without the style");
        assert!(w.chunks(3).map(|p| p[2]).max().unwrap() <= 128 + 40, "stays subtle");
    }

    // ---- fight ----

    const DT: f32 = 1.0 / 30.0;

    fn punch(power: f32, id: u64) -> Inputs {
        Inputs {
            punches: vec![Punch::new(power, id)],
            ..Default::default()
        }
    }

    fn brightest(f: &[u8]) -> u8 {
        *f.iter().max().unwrap()
    }

    fn first_bright_frame(layout: ColumnLayout, power: f32) -> usize {
        let mut sc = fight(180, layout);
        for k in 0..40 {
            let inp = if k == 0 {
                punch(power, 1)
            } else {
                Inputs::default()
            };
            if brightest(sc.render(DT, &inp)) > 150 {
                return k;
            }
        }
        panic!("never bright");
    }

    #[test]
    fn with_no_punch_only_the_dim_ember_shows() {
        let mut sc = fight(180, ColumnLayout::new(0, 5, 180, false));
        let mut peak = 0;
        for _ in 0..600 {
            peak = peak.max(brightest(sc.render(
                DT,
                &Inputs {
                    rage: 1.0,
                    ..Default::default()
                },
            )));
        }
        assert!(peak > 20, "ember is visible: {peak}");
        assert!(
            peak <= (0.5 * 255.0) as u8,
            "base stays under the cap: {peak}"
        );
        assert_eq!(sc.active_pulses(), 0);
    }

    #[test]
    fn a_punch_spawns_one_pulse_once_even_if_the_inputs_repeat() {
        let mut sc = fight(180, ColumnLayout::single(180));
        let inp = punch(60.0, 7);
        sc.render(DT, &inp);
        assert_eq!(sc.active_pulses(), 1);
        sc.render(DT, &inp);
        sc.render(DT, &inp);
        assert_eq!(sc.active_pulses(), 1, "same id is not spawned again");
        sc.render(DT, &punch(60.0, 8));
        assert_eq!(sc.active_pulses(), 2);
    }

    #[test]
    fn every_strip_gets_each_punch_exactly_once() {
        let layouts: Vec<_> = (0..5)
            .map(|c| ColumnLayout::new(c, 5, 180, false))
            .collect();
        let mut scenes: Vec<_> = layouts.iter().map(|l| fight(180, *l)).collect();
        for (k, power) in [30.0, 80.0, 55.0].into_iter().enumerate() {
            let inp = punch(power, k as u64 + 1);
            for s in scenes.iter_mut() {
                s.render(DT, &inp);
            }
            for s in scenes.iter_mut() {
                s.render(DT, &Inputs::default());
            }
        }
        assert!(scenes.iter().all(|s| s.active_pulses() == 3));
    }

    #[test]
    fn inner_column_lights_before_the_outer_one() {
        let inner = first_bright_frame(ColumnLayout::new(2, 5, 180, false), 70.0);
        let mid = first_bright_frame(ColumnLayout::new(1, 5, 180, false), 70.0);
        let outer = first_bright_frame(ColumnLayout::new(0, 5, 180, false), 70.0);
        assert!(inner < mid && mid < outer, "{inner} {mid} {outer}");
    }

    #[test]
    fn heavy_is_brighter_than_a_jab_and_pulses_end() {
        let layout = ColumnLayout::single(180);
        let energy = |power: f32| {
            let mut sc = fight(180, layout);
            let mut sum = 0u64;
            for k in 0..60 {
                let inp = if k == 0 {
                    punch(power, 1)
                } else {
                    Inputs::default()
                };
                sum += sc.render(DT, &inp).iter().map(|&b| b as u64).sum::<u64>();
            }
            assert_eq!(sc.active_pulses(), 0, "pulse ended within 2 s");
            sum
        };
        let (jab, heavy) = (energy(30.0), energy(95.0));
        assert!(heavy > jab * 2, "{jab} vs {heavy}");
        let mut sc = fight(180, layout);
        let jab_peak = brightest(sc.render(DT, &punch(30.0, 1)));
        let mut sc = fight(180, layout);
        assert!(brightest(sc.render(DT, &punch(95.0, 1))) > jab_peak);
    }

    #[test]
    fn pulse_cap_is_respected() {
        let mut sc = fight(180, ColumnLayout::single(180));
        for id in 1..=30 {
            sc.render(DT, &punch(60.0, id));
        }
        assert_eq!(sc.active_pulses(), FIGHT_MAX_PULSES);
    }

    #[test]
    fn shout_overlay_is_teal_and_punches_are_not() {
        let mut sc = fight(180, ColumnLayout::single(180));
        let mut f = Vec::new();
        for _ in 0..10 {
            f = sc
                .render(
                    DT,
                    &Inputs {
                        shout: 1.0,
                        ..Default::default()
                    },
                )
                .to_vec();
        }
        let bag = (0.45 * 179.0) as usize;
        let (r, g, b) = (
            f[bag * 3] as i32,
            f[bag * 3 + 1] as i32,
            f[bag * 3 + 2] as i32,
        );
        assert!(g > 60 && b > 50 && b > r + 30, "teal at the bag: {r} {g} {b}");
    }

    #[test]
    fn energy_bar_is_optional() {
        let inp = Inputs {
            energy: 1.0,
            ..Default::default()
        };
        let run = |bar: bool| {
            let style = FightStyle {
                energy_bar: bar,
                ..Default::default()
            };
            let mut sc = FightScene::new(ColumnLayout::single(180), style);
            let mut f = Vec::new();
            for _ in 0..40 {
                f = sc.render(DT, &inp).to_vec();
            }
            f[170 * 3..170 * 3 + 3]
                .iter()
                .map(|&b| b as u32)
                .sum::<u32>()
        };
        assert!(
            run(true) > run(false) + 40,
            "top of the strip lit only with the bar"
        );
    }

    fn fight_frames(layouts: &[ColumnLayout], seconds: f32) -> Vec<Vec<u8>> {
        // (time, power) and a shout at 5.2 s
        let punches = [
            (0.5, 30.0),
            (1.5, 60.0),
            (2.5, 95.0),
            (3.1, 40.0),
            (3.4, 50.0),
            (3.7, 85.0),
        ];
        let mut scenes: Vec<_> = layouts.iter().map(|l| fight(l.leds, *l)).collect();
        let mut frames = Vec::new();
        let (mut rage, mut id) = (0.0f32, 0u64);
        for f in 0..(seconds * 30.0) as usize {
            let t = f as f32 * DT;
            let mut inp = Inputs::default();
            for (t0, power) in punches {
                if t >= t0 && t - DT < t0 {
                    id += 1;
                    inp.punches.push(Punch::new(power, id));
                    rage = (rage + power / 100.0 * 0.35).min(1.0);
                }
            }
            rage *= (-DT / 4.0f32).exp_d();
            inp.rage = rage;
            if (5.2..6.4).contains(&t) {
                let age = t - 5.2;
                inp.shout = (1.0 - (-age * 40.0).exp_d()) * (-age / 0.5).exp_d();
            }
            // one row: all columns side by side with a dark gap
            let mut row = Vec::new();
            for s in scenes.iter_mut() {
                row.extend_from_slice(s.render(DT, &inp));
                row.extend_from_slice(&[40, 40, 40]);
            }
            frames.push(row);
        }
        frames
    }

    /// `LED_PREVIEW_OUT=/some/dir cargo test led::scenes::tests::render_fight -- --ignored`.
    /// Writes fight_columns.ppm (5 columns side by side, time down) and fight_strip.ppm
    /// (the centre column only, time across: rotate so LED 0 is at the bottom).
    #[test]
    #[ignore]
    fn render_fight_filmstrip() {
        let dir =
            std::env::var("LED_PREVIEW_OUT").expect("set LED_PREVIEW_OUT to an output directory");
        let layouts: Vec<_> = (0..5)
            .map(|c| ColumnLayout::new(c, 5, 180, false))
            .collect();
        let frames = fight_frames(&layouts, 7.0);
        let rows: Vec<Vec<u8>> = frames.iter().step_by(1).cloned().collect();
        preview::write_ppm(
            &std::path::Path::new(&dir).join("fight_columns.ppm"),
            &rows,
            1,
            2,
        )
        .unwrap();
        let rows: Vec<Vec<u8>> = frames
            .iter()
            .step_by(2)
            .map(|f| f[2 * 181 * 3..2 * 181 * 3 + 180 * 3].to_vec())
            .collect();
        preview::write_ppm(
            &std::path::Path::new(&dir).join("fight_strip.ppm"),
            &rows,
            5,
            3,
        )
        .unwrap();
    }

    #[test]
    fn fight_filmstrip_frames_are_sane() {
        let layouts: Vec<_> = (0..5)
            .map(|c| ColumnLayout::new(c, 5, 180, false))
            .collect();
        let frames = fight_frames(&layouts, 7.0);
        assert_eq!(frames.len(), 210);
        assert!(frames.iter().all(|f| f.len() == 5 * 181 * 3));
    }
}
