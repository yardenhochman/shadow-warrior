//! The FIGHT stage effects (docs/GAME.md "Fight", Yarden 5.12), drawn over the preset / classic fight:
//!
//! * **explosion**: the peak effect. One per fight start (`light.fightstart`) and one each time the FIGHT
//!   bar fills (`Inputs::burst` counts them). A white flash, a shockwave from the bag height and an orange
//!   afterglow. The bar then refills from 0; filling has no other meaning.
//! * **punch** (the one base response, in every preset and the classic look; the presets' own random punch
//!   effects are off, see `FightStyle::legacy_punch_fx`): an instant **flash** of the lower part of the strip
//!   (`led.punch_flash_ms`, power-scaled), then a light **rises** from LED 0 and **falls** back. Power drives
//!   it: a harder punch rises higher, faster and brighter. A **strong** punch (decided by the scoring: power >=
//!   `arena.strong_punch_power`) rides on it with its own colour, 2-3 decaying **echo** flashes and a dissolve
//!   of sparks at the top of the rise. The explosion of a bar-full punch also waits for the top of the rise.
//!   Below the strong tier a punch can be **festive** ([`crate::Punch::festive`] 0..1, Yarden 5.12): from a medium punch the
//!   strong punch's accents grow in gradually ([`festive_echoes`], [`festive_sparks`], [`festive_mix`]); 0 = plain.
//! * **timing**: after each punch one short segment of light falls down the strip. The arena grants a
//!   multiplier to the punch that lands when it reaches the far end (`services/scoring.rs`,
//!   `timing_multiplier`); a punch that got it ([`crate::Punch::timed`]) shows a small cue at that end.
//!   `fall_from_start` says which end the segment starts from: true = LED 0, false (default) = the top, LED n-1
//!   (LED 0 is the bottom the SHOUT bar fills from; `led.timing_fall_from_led0`).
//!
//! There is no HP, progress or energy fill here: between punches the strip shows the preset's own
//! ambient and the music beat only.
use crate::layer::{Ctx, Layer};
use std::sync::{Arc, Mutex};
use crate::math::DetMath;
use crate::presets::accent::Accent;
use crate::px::Px;
use crate::punch_v2::PunchV2Look;
use crate::standby::{self, StripLevels};

/// How the base punch's rise is drawn (the gallery's base variants; the shape is always flash, rise, fall).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum BaseLook {
    /// A solid column from LED 0 that grows to the punch's height and shrinks back, brightest at the top, with a soft head, in
    /// the preset's accent colour (the default; Yarden 6.12 "a solid line, without segments"; until then a 6-LED ring, and
    /// until 5.12 evening a head with a tail).
    Comet,
    /// The whole column lit up to the head, in the preset's accent colour.
    Fill,
    /// The column in hot white.
    White,
    /// The column in the classic amber, whatever the preset.
    Amber,
}

impl BaseLook {
    pub const ALL: [BaseLook; 4] = [BaseLook::Comet, BaseLook::Fill, BaseLook::White, BaseLook::Amber];
    /// Gallery id: `base`, `base_fill`, `base_white`, `base_amber`.
    pub fn id(self) -> &'static str {
        match self {
            BaseLook::Comet => "base",
            BaseLook::Fill => "base_fill",
            BaseLook::White => "base_white",
            BaseLook::Amber => "base_amber",
        }
    }
    pub fn parse(id: &str) -> Option<BaseLook> {
        BaseLook::ALL.into_iter().find(|b| b.id() == id.trim())
    }
    /// Drawn in the preset's accent colour (else a fixed colour).
    pub fn preset_colour(self) -> bool {
        matches!(self, BaseLook::Comet | BaseLook::Fill)
    }
    /// The fixed rise colour, if it has one.
    pub fn colour(self) -> Option<[f32; 3]> {
        match self {
            BaseLook::White => Some([1.0, 0.9, 0.8]),
            BaseLook::Amber => Some([1.0, 0.55, 0.08]),
            _ => None,
        }
    }
}

/// `led.punch_flash_ms` clamped to its accepted 20..300 ms, in seconds ([`FightFxStyle::flash_sec`]).
pub fn punch_flash_sec(flash_ms: f32) -> f32 {
    flash_ms.clamp(20.0, 300.0) / 1000.0
}

/// `led.echo_zone` as a share of the strip, clamped to its accepted 0.05..1 ([`FightFxStyle::echo_zone`]).
pub fn echo_zone_share(zone: f32) -> f32 {
    zone.clamp(0.05, 1.0)
}

/// `led.echo_fade_ms` clamped to its accepted 0..300 ms, in seconds ([`FightFxStyle::echo_fade_sec`]).
pub fn echo_fade_sec(fade_ms: f32) -> f32 {
    fade_ms.clamp(0.0, 300.0) / 1000.0
}

/// Seconds from the hit until the base punch is over: the flash (`flash_sec`, the rise waits for it), the rise of
/// power `k` and the equally long fall. The brain's beat duck (services/wled_manager.rs) waits for it too.
pub fn base_punch_sec(k: f32, flash_sec: f32) -> f32 {
    flash_sec + 2.0 * rise_up_sec(k)
}

/// Seconds from the hit to the top of the base punch's rise (power `k` 0..1, flash length `flash_sec`): where accents start.
pub fn peak_after_hit(k: f32, flash_sec: f32) -> f32 {
    flash_sec + rise_up_sec(k.clamp(0.0, 1.0))
}

/// Default of [`FightFxStyle::strong_white`]: how far the impact flash of a strong punch is lifted from the strong colour toward
/// white (Yarden 5.12, "I'm still missing the flash before the upward wave": in its own colour the strong flash was the same
/// magenta as the fight scene and read as the dance brightening; its echoes keep the pure strong colour). 6.12, his lab value:
/// 1 = pure white (it was 0.85, near-white).
pub const STRONG_IMPACT_WHITE: f32 = 1.0;

/// When echo `e` (1..) of a punch that hit at `hit` starts: `echo_gap` apart, after the impact flash's extra hold (it holds its
/// whole `flash_sec`, the echoes half of it), so the stutter keeps its dark gaps instead of merging into the flash.
fn echo_t0(st: &FightFxStyle, hit: f32, e: u32) -> f32 {
    hit + 0.5 * st.flash_sec + e as f32 * st.echo_gap
}

/// The colour of a strong punch's impact flash: `strong` lifted `white` (0..1, [`FightFxStyle::strong_white`]) toward white.
pub fn strong_impact_color(strong: [f32; 3], white: f32) -> [f32; 3] {
    mix3(strong, [1.0, 1.0, 1.0], white.clamp(0.0, 1.0))
}

/// Echo flashes of a punch of festivity `f` (0..1; 1 = strong) with `echoes` for a strong punch: the count grows in steps,
/// the first at f 0.32, the second at 0.65, all at 0.98 (with the sim's 40..75 ramp: about power 51, 63 and 75).
pub fn festive_echoes(f: f32, echoes: u32) -> u32 {
    let f = if f.is_finite() { f.clamp(0.0, 1.0) } else { 0.0 };
    ((f * echoes as f32 + 0.05).floor() as u32).min(echoes)
}

/// Festivity from which the sparks at the top of the rise start (power 54.7 on the sim's 40..75 ramp).
pub const FESTIVE_SPARKS_FROM: f32 = 0.42;
/// Sparks of a strong punch and how far they spread (fraction of the strip).
const STRONG_SPARKS: u32 = 16;
const STRONG_SPREAD: f32 = 0.28;

/// The dissolve at the top of a punch of festivity `f`: (sparks, spread as a fraction of the strip, brightness 0..1), none
/// below [`FESTIVE_SPARKS_FROM`]. 4 small close sparks there, growing to the strong punch's 16 over 0.28 of the strip at 1.
pub fn festive_sparks(f: f32) -> Option<(u32, f32, f32)> {
    if !f.is_finite() || f < FESTIVE_SPARKS_FROM {
        return None;
    }
    if f >= 1.0 {
        return Some((STRONG_SPARKS, STRONG_SPREAD, 1.0));
    }
    let s = (f - FESTIVE_SPARKS_FROM) / (1.0 - FESTIVE_SPARKS_FROM);
    let count = 4 + (12.0 * s.powf_d(1.5)).round() as u32;
    Some((count.min(STRONG_SPARKS), STRONG_SPREAD * (0.4 + 0.6 * s), 0.6 + 0.4 * s))
}

/// Default of [`FightFxStyle::festive_exp`] (Yarden 6.12; it was 1.5): the colour of a medium punch's echoes stays the scene's
/// until the punch is nearly strong, then turns to the strong colour.
pub const FESTIVE_EXP: f32 = 4.0;

/// How far a punch of festivity `f` moves the rise (and its echoes and sparks) from the base colour toward the strong
/// colour: f^`exp`, so a medium punch is tinted little and only a near-strong one looks almost strong.
pub fn festive_mix(f: f32, exp: f32) -> f32 {
    if f.is_finite() { f.clamp(0.0, 1.0).powf_d(exp.max(0.01)) } else { 0.0 }
}

fn mix3(a: [f32; 3], b: [f32; 3], m: f32) -> [f32; 3] {
    [a[0] + (b[0] - a[0]) * m, a[1] + (b[1] - a[1]) * m, a[2] + (b[2] - a[2]) * m]
}

/// Look and timing of the FIGHT stage effects. The levels (0 = off .. 2) come per frame with the inputs.
#[derive(Clone, Debug)]
pub struct FightFxStyle {
    /// true: the segment starts at LED 0 and rises; false (default): it starts at the top (LED n-1) and falls to LED 0.
    /// `false` = the other way. The one place that decides the direction.
    pub fall_from_start: bool,
    /// Seconds the segment takes when the punch does not say (the punch carries the arena's `timing_fall_sec`).
    pub fall_sec: f32,
    /// Echo flashes after a strong punch (`led.strong_echoes`, 2-3; 0 = none).
    pub echoes: u32,
    pub echo_gap: f32,
    pub echo_decay: f32,
    pub flash_color: [f32; 3],
    pub strong_color: [f32; 3],
    pub segment_color: [f32; 3],
    pub cue_color: [f32; 3],
    /// Colour of the rise (the preset's accent; the classic look's amber).
    pub base_color: [f32; 3],
    /// Length of the impact flash in seconds (`led.punch_flash_ms`).
    pub flash_sec: f32,
    pub burst_sec: f32,
    /// Height of the shockwave source, fraction of the strip (the bag).
    pub bag_height: f32,
    /// 0 at the bag, 1 at the outermost column: the rise and the accents start `bag_distance * 80 ms` late, like the punch pulses (inner columns first); the flash itself is the same for all columns.
    pub bag_distance: f32,
    /// How the rise is drawn (`BaseLook::Comet` = as always).
    pub base: BaseLook,
    /// Share of the strip from LED 0 that a strong punch's echoes cover (`led.echo_zone` / 100, default 1). 1 with
    /// `echo_fade_sec` 0 = the old whole-strip blocks that take the frame over; below 1 they are drawn over the frame in the
    /// lower zone only.
    pub echo_zone: f32,
    /// Seconds an echo fades out after its hold instead of cutting (`led.echo_fade_ms`, default 0.12; 0 = cut). Above 0 (or a
    /// zone below 1) an echo is a light added to the frame, not a takeover of it (Yarden 5.12: the real strip flickered on the
    /// whole-strip echo blocks).
    pub echo_fade_sec: f32,
    /// Impact flash brightness at power 0 (`amp0`), rising linearly to 1 at power 100: `amp0 + (1 - amp0) k` (Yarden 6.12: 1, no dim weak punches; it was 0.85).
    pub amp0: f32,
    /// Brightness of a strong punch's first echo at power 0, rising to 1 at power 100 (the lab's `strongAmp`, 0.6).
    pub strong_amp: f32,
    /// How far a strong punch's impact flash is lifted toward white, 0..1 ([`STRONG_IMPACT_WHITE`]).
    pub strong_white: f32,
    /// Exponent of the festive colour mix ([`FESTIVE_EXP`]).
    pub festive_exp: f32,
    /// The rise takes the strong colour and sparks for strong and festive punches (the game's old look; Yarden 6.12: off, the rise is
    /// always the scene's colour, no sparks). The flash and its echoes keep their strong class either way.
    pub rise_strong: bool,
    /// The look of the rise column: [`RiseLook::Lab`] (Yarden's solid run, 6.12) or [`RiseLook::Game`] (the old soft column).
    pub rise_look: RiseLook,
    /// Lab look: brightness of the run at full power and how much of it the power adds: `level * (1 - by_power + by_power k)`.
    pub rise_level: f32,
    pub rise_by_power: f32,
    /// Lab look: share of the climb already done in the first frame (no black frame between the flash and the rise).
    pub rise_start_at: f32,
    /// Lab look: move the run (and the timing segment) to whole duty levels of the strip pipeline, so the bridge's dither cannot
    /// break the line. `None` = the plain colour (the default: a station whose pipeline is not known; the wasm renderer of the PC
    /// simulator sets the home levels).
    pub rise_snap: Option<StripLevels>,
    /// How the rise is shown: the column (the default, Yarden's look), the white ring of the lab's `ring.js`, or both (`rise_shape`
    /// 0 / 1 / 2, an open choice for 7.12). The rise itself (height, timing, sparks, the timing segment) runs the same in every shape.
    pub rise_shape: RiseShape,
    /// The white ring's look (the lab's `ring.js` defaults); drawn only when `rise_shape` is `Ring` or `Both`.
    pub ring: RingLook,
    /// Flash guardrails (`flash_guard`, default off = Yarden's flash as tuned): cap the punch flashes for photosensitivity and current.
    pub flash_guard: FlashGuard,
    /// Punch v2 (`led.punch_fx.v2`, on by default since 8.12, Yarden 7.12; [`crate::punch_v2`]). While it is on this layer draws none of the
    /// punch's own parts (flash, echoes, rise, ring, sparks); the strip scene composes v2 over the dance. The explosion stays; the
    /// timing segment only with `v2_desc_seg`.
    pub v2: PunchV2Look,
}

/// How the rise after a punch is shown (`led.punch_fx.rise_shape`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RiseShape {
    /// The rise column only (0, the default).
    Column,
    /// The white ring only (1): the column is not drawn, the ring follows its head.
    Ring,
    /// The column and the ring over it (2).
    Both,
}

impl RiseShape {
    fn column(self) -> bool {
        self != RiseShape::Ring
    }
    fn ring(self) -> bool {
        self != RiseShape::Column
    }
}

/// The white ring after a punch (Yarden 6.12, the lab's `simulator/web/lab/effects/ring.js`): a short band centred on the rise
/// column's own head (the same height, easing, timing and interrupted-rise continuation), ADDED over the frame so the dance stays
/// visible under and above it, with a soft edge and a fading trail behind it. The fields are the lab's params of the same names;
/// the lab's own range (`fromPower` / `toPower`), height factor and rise / fall seconds stay at their defaults (follow the column).
#[derive(Clone, Debug, PartialEq)]
pub struct RingLook {
    /// Brightness 0.1..1 (`level`).
    pub level: f32,
    /// Width in LEDs of a weak punch's ring (`thick`), grown by `thick_by_power` x k.
    pub thick: f32,
    /// 0 = a hard edge, 1 = a soft fall over the whole band (`soft`).
    pub soft: f32,
    /// Length in LEDs of the fading trail behind the ring (`trail`, 0 = none) and its brightness where it meets the ring (`trail_level`).
    pub trail: f32,
    pub trail_level: f32,
    pub thick_by_power: f32,
    /// How much the punch power brightens the ring: `level * (1 - bright_by_power + bright_by_power k)`.
    pub bright_by_power: f32,
    /// 0 = white, 1 = the rise colour of the scene (`tint`).
    pub tint: f32,
}

impl Default for RingLook {
    fn default() -> Self {
        RingLook { level: 1.0, thick: 3.0, soft: 0.5, trail: 8.0, trail_level: 0.5, thick_by_power: 0.5, bright_by_power: 0.3, tint: 0.0 }
    }
}

/// Flash guardrails (`led.punch_fx.flash_guard`, default off). With `on`, every punch flash (the impact flash and the echoes) is
/// capped at `max_amp`, and at most `per_sec` flashes may start within any one second: a flash over that count is dropped (the
/// strip keeps the frame under it). The default 3 per second is the general photosensitive-epilepsy limit for general flashes
/// (WCAG 2.x SC 2.3.1 "Three Flashes or Below Threshold"; Ofcom's broadcast guidance and ITU-R BT.1702 use the same three per
/// second); `max_amp` 0.6 lowers the duty of a white flash frame to about 0.6^1.8 = 40 % at the station's WLED colour gamma 1.8
/// (docs/POWER_FLASH_CURRENT.md). Not covered: the explosion's own white flash (fight start, bar full) and the SHOUT head flicker,
/// which has its own fixed cap (`shout_fx::MAX_HEAD_FLICK_HZ`, 8 Hz).
#[derive(Clone, Debug, PartialEq)]
pub struct FlashGuard {
    pub on: bool,
    pub max_amp: f32,
    pub per_sec: u32,
}

impl Default for FlashGuard {
    fn default() -> Self {
        FlashGuard { on: false, max_amp: 0.6, per_sec: 3 }
    }
}

/// The keys [`crate::arena::ArenaScene::set_punch_param`] knows (`led.punch_fx`).
pub const PUNCH_PARAMS: [&str; 53] = [
    "amp0", "strong_amp", "strong_white", "festive_exp", "echo_gap", "echo_decay", "rise_strong", "rise_look", "rise_level", "rise_by_power", "rise_start_at", "rise_snap",
    // the open choices for 7.12 (docs/LEDS.md), all off / at Yarden's look by default
    "rise_shape", "ring_level", "ring_thick", "ring_soft", "ring_trail", "ring_trail_level", "ring_thick_by_power", "ring_bright_by_power", "ring_tint",
    "flash_guard", "flash_guard_amp", "flash_guard_per_sec",
    // Punch v2 (docs/LEDS.md "Punch v2"; `crate::punch_v2::V2_KEYS`), `v2` 1 = on by default (8.12)
    "v2", "v2_hold", "v2_fade", "v2_low", "v2_high", "v2_weak_len", "v2_thick", "v2_level", "v2_trail", "v2_ring_fade", "v2_height",
    "v2_kick_size", "v2_kick_ms", "v2_full_from", "v2_full_dim", "v2_beat_ms", "v2_beat_win", "v2_combo_n", "v2_combo_gap", "v2_wave_ms", "v2_wave_width",
    "v2_wave_level", "v2_desc_seg", "v2_desc_table", "v2_ring_lo", "v2_ring_hi", "v2_dance_hold", "v2_dance_ease", "v2_dance_gap",
];

/// How the rise column is drawn.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RiseLook {
    /// One solid run, every LED the same colour, drawn over the frame; the timing segment is a solid run too (Yarden 6.12).
    Lab,
    /// The column of the game until 6.12: brightness 0.5 at LED 0 growing to 1 at the top, a soft head, a fade-in, an afterglow, added to the frame.
    Game,
}

impl FightFxStyle {
    /// Echoes are drawn over the frame (lower zone and/or fading) instead of taking the whole strip over for their hold.
    fn echo_layer(&self) -> bool {
        self.echo_zone < 0.999 || self.echo_fade_sec > 0.0
    }
}

impl Default for FightFxStyle {
    fn default() -> Self {
        FightFxStyle {
            fall_from_start: false,
            fall_sec: 1.0,
            echoes: 3,
            echo_gap: 0.2,
            echo_decay: 0.62,
            flash_color: [1.0, 1.0, 1.0],
            strong_color: [0.0, 0.898, 1.0],
            segment_color: [0.55, 0.85, 1.0],
            cue_color: [0.45, 1.0, 0.55],
            base_color: [1.0, 0.55, 0.08],
            flash_sec: 0.13,
            burst_sec: 1.1,
            bag_height: 0.45,
            bag_distance: 0.0,
            base: BaseLook::Comet,
            echo_zone: 1.0,
            echo_fade_sec: 0.12,
            amp0: 1.0,
            strong_amp: 0.6,
            strong_white: STRONG_IMPACT_WHITE,
            festive_exp: FESTIVE_EXP,
            rise_strong: false,
            rise_look: RiseLook::Lab,
            rise_level: 1.0,
            rise_by_power: 0.5,
            rise_start_at: 0.3,
            rise_snap: None, // the PC simulator turns it on (`LedRenderer::new`); a station's pipeline is unknown, snapping would zero dim channels
            rise_shape: RiseShape::Column,
            ring: RingLook::default(),
            flash_guard: FlashGuard::default(),
            v2: PunchV2Look::default(),
        }
    }
}

/// A colour 0..1 moved to whole duty levels of `pipe` per channel (the lab's `StripPipe.snap`); unchanged without a pipeline.
fn snap_colour(c: [f32; 3], pipe: Option<&StripLevels>) -> [f32; 3] {
    let Some(p) = pipe else { return c };
    std::array::from_fn(|i| {
        let b = (c[i].clamp(0.0, 1.0) * 255.0).round() as u8;
        standby::snap(b, p) as f32 / 255.0
    })
}

/// One rise-then-fall of light from LED 0.
struct Rise {
    t0: f32,
    k: f32,
    strong: bool,
    /// Festivity of a punch below the strong tier, 0..1 (its colour moves toward the strong colour).
    festive: f32,
    /// Height (LEDs) the rise starts from: 0, or the lit height of the rise a quick follow-up punch interrupted.
    h0: f32,
    /// Height (LEDs) at the top.
    hmax: f32,
}

/// The sparks of a strong punch at the top of its rise.
struct Dissolve {
    t0: f32,
    hmax: f32,
    k: f32,
    seed: u32,
    /// Strength 0..2 (the strong level, or the accent's gain).
    gain: f32,
    /// How many sparks, how far they spread (fraction of the strip) and their colour.
    count: u32,
    spread: f32,
    color: [f32; 3],
}

impl Rise {
    /// Lit height (LEDs) at time `t`, and whether it is still climbing. `lead` (the lab look's `start_at`): the share of the climb
    /// already done in the first frame; a rise that continues a lit one has none.
    fn head(&self, t: f32, lead: f32) -> (f32, bool) {
        let lead = if self.h0 > 0.0 { 0.0 } else { lead.clamp(0.0, 0.95) };
        let a = t - self.t0 + lead * rise_up_sec(self.k);
        let (tu, td) = (rise_up_sec(self.k), rise_down_sec(self.k));
        if a < tu {
            let u = (a / tu).max(0.0);
            (self.h0 + (self.hmax - self.h0) * (1.0 - (1.0 - u) * (1.0 - u)), true)
        } else {
            let v = ((a - tu) / td).min(1.0);
            (self.hmax * (1.0 - v * v * (3.0 - 2.0 * v)), false)
        }
    }
}

/// The punch column (the default rise): its brightness at LED 0 (share of its brightness at the top of the rise) and the soft
/// edge of its head in LEDs (anti-aliased: a head between two LEDs lights the upper one partly).
const COLUMN_BODY: f32 = 0.5;
const COLUMN_EDGE: f32 = 1.5;
/// Seconds the rise fades in over once the flash is over: the sim engine folds a frame it does not send into the next one
/// (per-LED max, live.js), and a rise at full strength in the first frame after the flash broke the flash's one-colour frame
/// on the wire (punch_flash_e2e); a soft start also suits the real strip. A rise that continues an interrupted one (`h0` > 0)
/// is lit already and does not fade in.
const RISE_IN_SEC: f32 = 0.05;

/// Seconds a rise of power `k` (0..1) takes to climb, the height it reaches (fraction of the strip) and the fall time.
fn rise_up_sec(k: f32) -> f32 {
    0.30 - 0.14 * k
}
fn rise_height(k: f32) -> f32 {
    0.15 + 0.80 * k
}
fn rise_down_sec(k: f32) -> f32 {
    rise_up_sec(k)
}

fn smoothstep01(x: f32) -> f32 {
    let x = x.clamp(0.0, 1.0);
    x * x * (3.0 - 2.0 * x)
}

/// The white ring (the lab's `ring.js` `render`) around the rise head `head` (LEDs) of a punch of power `k`, climbing (`up`) or
/// falling, in `rise_col` mixed by `tint` toward it from white, scaled by `gain` (the punch-flash strength, 1 in the lab). Returns
/// the light per LED and the highest LED it reaches.
fn draw_ring(rl: &RingLook, head: f32, up: bool, k: f32, rise_col: [f32; 3], gain: f32, n: usize) -> (Vec<[f32; 3]>, f32) {
    let mut out = vec![[0.0f32; 3]; n];
    let half = rl.thick * (1.0 + rl.thick_by_power * k) / 2.0;
    // fades out as it lands on LED 0
    let amp = rl.level * (1.0 - rl.bright_by_power + rl.bright_by_power * k) * smoothstep01(head / (half + 1.0)) * gain;
    let col = mix3([1.0, 1.0, 1.0], rise_col, rl.tint);
    let dir = if up { 1.0 } else { -1.0 };
    let (inner, outer) = (half * (1.0 - rl.soft), half + 0.5 + rl.soft * 1.5);
    let tr = rl.trail;
    let lo = (head - outer - if up { tr } else { 0.0 }).floor().max(0.0) as usize;
    let hi = ((head + outer + if up { 0.0 } else { tr }).ceil().max(0.0) as usize).min(n - 1);
    let mut top = 0.0f32;
    for i in lo..=hi {
        let d = i as f32 - head;
        let ad = d.abs();
        let mut w = if ad <= inner { 1.0 } else if ad >= outer { 0.0 } else { 1.0 - smoothstep01((ad - inner) / (outer - inner)) };
        let back = -d * dir; // > 0 behind the ring (below it while it climbs)
        if tr > 0.0 && back > 0.0 {
            w = w.max(rl.trail_level * (1.0 - ((back - half) / tr).clamp(0.0, 1.0)).powi(2));
        }
        if w <= 0.0 {
            continue;
        }
        for c in 0..3 {
            out[i][c] += col[c] * w * amp;
        }
        top = i as f32;
    }
    (out, top)
}

fn hash01(a: u32, b: u32) -> f32 {
    let mut h = a.wrapping_mul(0x9E37_79B1) ^ b.wrapping_mul(0x85EB_CA6B).wrapping_add(0x27D4_EB2F);
    h ^= h >> 15;
    h = h.wrapping_mul(0x2C1B_3C6D);
    h ^= h >> 12;
    (h & 0xFFFF) as f32 / 65535.0
}

/// Where a [`FightFx`] says that a flash is on: `Some(colour)` while one holds (the whole strip shows that colour and nothing
/// else, Yarden 5.12 "the flash itself, and only it, on the whole strip"), else `None`. The scene reads it after the frame is
/// composed and replaces the frame; the simulator and the brain also keep the beat layer off the strip while it is `Some`.
pub type FlashTakeover = Arc<Mutex<Option<[f32; 3]>>>;

/// Where a [`FightFx`] says how high its punch column reaches this frame (LEDs from LED 0, its soft head included), `None`
/// while no rise is drawn. Tests read it to tell the column from the background (`ArenaScene::rise_top`).
pub type RiseTop = Arc<Mutex<Option<f32>>>;

struct Flash {
    t0: f32,
    amp: f32,
    color: [f32; 3],
    /// Seconds at full strength before the quick fade: the impact flash holds its whole `flash_sec`, an echo half of it.
    hold: f32,
    /// A strong punch's echo (drawn over the frame when `FightFxStyle::echo_layer`).
    echo: bool,
}

pub struct FightFx {
    style: FightFxStyle,
    t: f32,
    last_punch: u64,
    last_burst: u64,
    flashes: Vec<Flash>,
    /// The one live rise: a new punch interrupts it (no stacking).
    rise: Option<Rise>,
    dissolve: Option<Dissolve>,
    /// When the latest punch landed and when its rise tops out (an explosion that follows it waits for the top).
    last_hit: f32,
    last_peak: f32,
    burst: Option<(f32, f32)>,
    /// Start time of the falling segment (the latest punch).
    /// (hit time, fall seconds, time the segment becomes visible): it only shows once the punch's own flash, rise and fall are over.
    segment: Option<(f32, f32, f32)>,
    cue: Option<f32>,
    /// The lab look's segment: the head LED of the previous frame (the run covers what it swept since).
    seg_prev: Option<i32>,
    takeover: Option<FlashTakeover>,
    rise_top: Option<RiseTop>,
    /// Start times of the flashes the guard let through (`FlashGuard::on` only; empty otherwise).
    guard_starts: Vec<f32>,
}

const MAX_FLASHES: usize = 24;

impl FightFx {
    pub fn new(style: FightFxStyle) -> Self {
        FightFx { style, t: 0.0, last_punch: 0, last_burst: 0, flashes: Vec::new(), rise: None, dissolve: None, last_hit: -10.0, last_peak: 0.0, burst: None, segment: None, cue: None, seg_prev: None, takeover: None, rise_top: None, guard_starts: Vec::new() }
    }

    /// Report the flash that holds (if any) to `handle` each frame, for the scene to draw it over the whole strip.
    pub fn with_takeover(mut self, handle: FlashTakeover) -> Self {
        self.takeover = Some(handle);
        self
    }

    /// Report the top of the punch column (if one is drawn) to `handle` each frame.
    pub fn with_rise_top(mut self, handle: RiseTop) -> Self {
        self.rise_top = Some(handle);
        self
    }

    fn push(&mut self, mut f: Flash) {
        let g = &self.style.flash_guard;
        if g.on {
            // at most `per_sec` flash starts in any one-second window that holds this one (the windows that start at a flash
            // within the second before it); over that the flash is dropped, the strip keeps its frame
            let starts = &mut self.guard_starts;
            starts.retain(|s| *s > f.t0 - 2.0);
            let fits = starts.iter().copied().chain(std::iter::once(f.t0)).filter(|w| *w <= f.t0 && *w > f.t0 - 1.0).all(|w| {
                starts.iter().filter(|s| **s >= w && **s < w + 1.0).count() < g.per_sec as usize
            });
            if !fits {
                return;
            }
            starts.push(f.t0);
            f.amp = f.amp.min(g.max_amp);
        }
        if self.flashes.len() >= MAX_FLASHES {
            self.flashes.remove(0);
        }
        self.flashes.push(f);
    }

    /// Flashes that start after `after` were dropped (a new punch interrupts the last one): the guard forgets them too.
    fn guard_forget_after(&mut self, after: f32) {
        self.guard_starts.retain(|s| *s <= after);
    }

    /// Position along the strip, 0 = the end the segment starts from.
    fn led_of(&self, along: f32, n: usize) -> f32 {
        if self.style.fall_from_start { along } else { (n as f32 - 1.0) - along }
    }
}

impl Layer for FightFx {
    fn render(&mut self, ctx: &Ctx, out: &mut [Px]) {
        let n = out.len();
        if n == 0 {
            return;
        }
        self.t += ctx.dt.max(0.0);
        let t = self.t;
        let inp = ctx.inputs;
        let lv = inp.fx;
        let mut st = self.style.clone();
        let v2 = st.v2.on;
        let lab = st.rise_look == RiseLook::Lab;
        let lead = if lab { st.rise_start_at } else { 0.0 };
        // the activity meter's palette (tiers 2 and 3) crossfades the punch colours; [0, 0] keeps the style's own
        let pal = crate::meter::mix_palette(crate::meter::Palette { base: st.base_color, strong: st.strong_color }, inp.palette);
        st.base_color = pal.base;
        st.strong_color = pal.strong;

        let seen = self.last_punch;
        for p in inp.punches.iter().filter(|p| p.id > seen) {
            self.last_punch = self.last_punch.max(p.id);
            let k = (p.power / 100.0).clamp(0.0, 1.0);
            let t = t + st.bag_distance.clamp(0.0, 1.0) * 0.08;
            let strong = p.strong && lv.strong > 0.0;
            // below the strong tier: how festive (0 = plain); the strong level gates and scales it like the strong accents
            let festive = if strong || lv.strong <= 0.0 { 0.0 } else { p.festive.clamp(0.0, 1.0) };
            let fcol = mix3(st.base.colour().unwrap_or(st.base_color), st.strong_color, festive_mix(festive, st.festive_exp));
            // the rise's own class: the flash and its echoes keep the strong class, the rise only with `rise_strong`
            let (r_strong, r_festive) = if st.rise_strong { (strong, festive) } else { (false, 0.0) };
            let rcol = mix3(st.base.colour().unwrap_or(st.base_color), st.strong_color, festive_mix(r_festive, st.festive_exp));
            if v2 {
                // Punch v2 draws the punch (`PunchV2`, over the dance): this layer keeps only the clock an explosion that follows waits for
                if lv.flash > 0.0 {
                    self.last_hit = t;
                    self.last_peak = t + st.v2.flash_sec(false) + rise_up_sec(k);
                }
            } else if lv.flash > 0.0 {
                // a new punch interrupts the last one: its flashes, rise and not yet started accents stop; the strip shows this punch
                self.flashes.clear();
                self.guard_forget_after(t);
                if self.burst.is_some_and(|(t0, _)| t0 > t) {
                    self.burst = None;
                }
                let lit = match &self.rise {
                    Some(r) if t >= r.t0 => r.head(t, lead).0,
                    _ => 0.0,
                };
                if self.dissolve.as_ref().is_some_and(|d| d.t0 > t) {
                    self.dissolve = None;
                }
                let amp = (st.amp0 + (1.0 - st.amp0) * k) * lv.flash;
                // a strong punch's echoes start at `strong_amp` (rising to 1 at power 100), the festive ones at the flash's amp
                let strong_amp = (st.strong_amp + (1.0 - st.strong_amp) * k) * lv.flash;
                // the impact flash holds full strength for its whole length (`led.punch_flash_ms`), so even one column at
                // 30 fps shows it for 2-3 frames; the echoes are the short stutter after it
                let (hold, echo_hold) = (st.flash_sec, 0.5 * st.flash_sec);
                self.push(Flash { t0: t, amp, color: if strong { strong_impact_color(st.strong_color, st.strong_white) } else { st.flash_color }, hold, echo: false });
                if strong {
                    for e in 1..=st.echoes.min(6) {
                        self.push(Flash { t0: echo_t0(&st, t, e), amp: strong_amp * st.echo_decay.powi(e as i32), color: st.strong_color, hold: echo_hold, echo: true });
                    }
                } else if festive > 0.0 {
                    for e in 1..=festive_echoes(festive, st.echoes.min(6)) {
                        self.push(Flash { t0: echo_t0(&st, t, e), amp: amp * st.echo_decay.powi(e as i32) * lv.strong.min(1.0), color: fcol, hold: echo_hold, echo: true });
                    }
                }
                // the rise begins once the flash is over (Yarden 5.12: flash, then the upward wave; it began at 60 % of the
                // flash and ate it); from the height already lit (a combo reads as one motion)
                let start = t + st.flash_sec;
                let hmax = (rise_height(k) * (n as f32 - 1.0)).max(lit);
                self.rise = Some(Rise { t0: start, k, strong: r_strong, festive: r_festive, h0: lit, hmax });
                self.dissolve = None;
                if r_strong {
                    self.dissolve = Some(Dissolve { t0: start + rise_up_sec(k), hmax, k, seed: (start * 1000.0) as u32, gain: lv.strong, count: STRONG_SPARKS, spread: STRONG_SPREAD, color: st.strong_color });
                } else if let Some((count, spread, b)) = festive_sparks(r_festive) {
                    self.dissolve = Some(Dissolve { t0: start + rise_up_sec(k), hmax, k, seed: (start * 1000.0) as u32, gain: lv.strong * b, count, spread, color: rcol });
                }
                self.last_hit = t;
                self.last_peak = start + rise_up_sec(k);
            }
            if lv.timing > 0.0 && (!v2 || st.v2.desc_seg) {
                let fall = if p.fall_sec > 0.0 { p.fall_sec } else { st.fall_sec };
                // nothing falls right after the hit: the segment enters at the top once the base punch is over (at the latest
                // 60 % into its fall time) and still reaches the far end exactly `fall` seconds after the hit
                let base_total = base_punch_sec(k, st.flash_sec) + 0.03;
                self.segment = Some((t, fall, t + base_total.min(0.6 * fall)));
                if p.timed {
                    self.cue = Some(t);
                }
            }
        }
        if inp.burst > self.last_burst {
            self.last_burst = inp.burst;
            if lv.burst > 0.0 {
                // a bar-full punch: the explosion follows the rise, at its top
                let t0 = if t - self.last_hit < 0.3 { self.last_peak.max(t) } else { t };
                self.burst = Some((t0, inp.burst_k.max(0.0) * lv.burst));
            }
        }
        // accents this layer draws (the gallery's roles): the strong accent and the explosion
        for c in inp.accents.iter() {
            let k = (c.power / 100.0).clamp(0.0, 1.0);
            match c.fx {
                Accent::Strong if c.gain > 0.0 && !v2 => {
                    let after = t - self.last_hit < 0.3;
                    let hit = if after { self.last_hit } else { t };
                    let amp = (st.strong_amp + (1.0 - st.strong_amp) * k) * c.gain.min(2.0);
                    if after {
                        // the punch's own flash and rise take the strong colour (the flash its white-lifted impact colour)
                        for f in self.flashes.iter_mut().filter(|f| (f.t0 - hit).abs() < 1e-4) {
                            f.color = strong_impact_color(st.strong_color, st.strong_white);
                        }
                        if let Some(r) = self.rise.as_mut() {
                            r.strong = st.rise_strong;
                        }
                        // the accent replaces a festive punch's own echoes (its fresh flash and rise just took the strong colour)
                        self.flashes.retain(|f| f.t0 <= hit + 1e-4);
                        self.guard_forget_after(hit + 1e-4);
                    } else {
                        self.push(Flash { t0: t, amp, color: strong_impact_color(st.strong_color, st.strong_white), hold: st.flash_sec, echo: false });
                    }
                    for e in 1..=st.echoes.min(6) {
                        self.push(Flash { t0: echo_t0(&st, hit, e), amp: amp * st.echo_decay.powi(e as i32), color: st.strong_color, hold: 0.5 * st.flash_sec, echo: true });
                    }
                    let (t0, hmax) = match &self.rise {
                        Some(r) if after => (self.last_peak, r.hmax),
                        _ => (t + st.flash_sec, rise_height(k) * (n as f32 - 1.0)),
                    };
                    if st.rise_strong {
                        self.dissolve = Some(Dissolve { t0, hmax, k, seed: (t0 * 1000.0) as u32 ^ c.id as u32, gain: c.gain.min(2.0), count: STRONG_SPARKS, spread: STRONG_SPREAD, color: st.strong_color });
                    }
                }
                Accent::Explosion if c.gain > 0.0 => {
                    let t0 = if t - self.last_hit < 0.3 { self.last_peak.max(t) } else { t };
                    self.burst = Some((t0, c.gain.min(2.0)));
                }
                _ => {}
            }
        }
        self.flashes.retain(|f| t - f.t0 < f.hold + (st.flash_sec * 1.5).max(if f.echo { 6.0 * st.echo_fade_sec } else { 0.0 }));
        if self.rise.as_ref().is_some_and(|r| t - r.t0 > rise_up_sec(r.k) + rise_down_sec(r.k) + 0.7) {
            self.rise = None;
        }

        let mut acc = vec![[0.0f32; 3]; n];
        // the lab look draws its solid runs (rise column, timing segment) OVER the frame: what they cover replaces it
        let mut rep: Vec<Option<[f32; 3]>> = vec![None; n];
        // the explosion is light added over everything, the lab runs included
        let mut ex = vec![[0.0f32; 3]; n];
        let nf = n as f32;
        let bag = st.bag_height * (nf - 1.0);
        // ---- flashes: while one holds, the whole strip shows its colour and nothing else (the scene replaces the frame with
        // it, `takeover`); the quick fall after the hold is not drawn, so the frame is back to normal at once. The brightest
        // channel of the flashes that hold wins (the impact flash and an echo never hold together: `echo_t0`).
        // The columns flash together: a column's `t0` is late by its bag-distance stagger (inner columns first), but the flash
        // covers the strip, and the one-column strip the simulator sends takes the brightest of its columns, so a staggered
        // flash would last 80 ms longer.
        let stagger = st.bag_distance.clamp(0.0, 1.0) * 0.08;
        let mut hold_col: Option<[f32; 3]> = None;
        let echo_layer = st.echo_layer();
        for f in self.flashes.iter().filter(|f| !(f.echo && echo_layer)) {
            let a = t - (f.t0 - stagger);
            if (0.0..=f.hold).contains(&a) {
                let c = hold_col.get_or_insert([0.0; 3]);
                for i in 0..3 {
                    c[i] = c[i].max((f.color[i] * f.amp).min(1.0));
                }
            }
        }
        if let Some(h) = &self.takeover {
            *h.lock().unwrap_or_else(|e| e.into_inner()) = hold_col;
        }
        // ---- echoes drawn over the frame (`led.echo_zone` below 100 and/or `led.echo_fade_ms` above 0)
        if echo_layer {
            let zone = (st.echo_zone.clamp(0.05, 1.0) * nf).round().max(1.0);
            for f in self.flashes.iter().filter(|f| f.echo) {
                let a = t - (f.t0 - stagger);
                if a < 0.0 {
                    continue;
                }
                let k = if a <= f.hold { 1.0 } else if st.echo_fade_sec > 0.0 { (-(a - f.hold) / st.echo_fade_sec).exp_d() } else { 0.0 };
                if k < 0.01 {
                    continue;
                }
                for (i, px) in acc.iter_mut().enumerate() {
                    let edge = ((zone - i as f32) / 3.0).clamp(0.0, 1.0);
                    if edge > 0.0 {
                        for c in 0..3 {
                            px[c] += (f.color[c] * f.amp).min(1.0) * k * edge;
                        }
                    }
                }
            }
        }
        // ---- the rise and fall of the latest punch
        let mut column_top = None;
        // the white ring (`rise_shape` 1 / 2): light added over everything below it, the lab runs included
        let mut ring: Option<Vec<[f32; 3]>> = None;
        if let Some(r) = &self.rise {
            let a = t - r.t0;
            if a >= 0.0 && lv.flash > 0.0 {
                let (tu, td) = (rise_up_sec(r.k), rise_down_sec(r.k));
                let (head, up) = r.head(t, lead);
                let col = if r.strong { st.strong_color } else { mix3(st.base.colour().unwrap_or(st.base_color), st.strong_color, festive_mix(r.festive, st.festive_exp)) };
                if st.rise_shape.ring() {
                    // the rise's own clock (with the lab look's lead): the ring is gone once the fall is over (no afterglow)
                    let lead_sec = if r.h0 > 0.0 { 0.0 } else { lead.clamp(0.0, 0.95) * tu };
                    if a + lead_sec < tu + td && head > 0.0 {
                        let g = draw_ring(&st.ring, head, up, r.k, col, lv.flash.min(1.0), n);
                        column_top = Some(g.1);
                        ring = Some(g.0);
                    }
                }
                if !st.rise_shape.column() {
                    // ring only: the column is not drawn (its height, sparks and the timing segment run as always)
                } else if lab {
                    // Yarden's lab look: ONE solid run from LED 0 to the head, every LED the same colour (base * level * (1 - byPower + byPower k)),
                    // moved to whole duty levels of the strip so the bridge's dither cannot break the line; no soft head, no afterglow.
                    if head > 0.0 {
                        let lit = st.rise_level * (1.0 - st.rise_by_power + st.rise_by_power * r.k) * lv.flash.min(1.0); // the punch-flash strength dims the run too (1 = the lab)
                        let c = snap_colour([col[0] * lit, col[1] * lit, col[2] * lit], st.rise_snap.as_ref());
                        let top = (head.round() as usize).min(n - 1);
                        for p in rep.iter_mut().take(top + 1) {
                            *p = Some(c);
                        }
                        column_top = Some(column_top.map_or(head, |c: f32| c.max(head)));
                    }
                } else {
                    let fade = if a > tu + td { (1.0 - (a - tu - td) / 0.7).clamp(0.0, 1.0) } else if r.h0 > 0.0 { 1.0 } else { (a / RISE_IN_SEC).min(1.0) };
                    let fill = st.base == BaseLook::Fill;
                    let top = head + if fill { 0.0 } else { COLUMN_EDGE };
                    column_top = Some(column_top.map_or(top, |c: f32| c.max(top)));
                    for (i, px) in acc.iter_mut().enumerate() {
                        let w = if fill {
                            // the whole column up to the head, brighter towards it
                            let d = head - i as f32;
                            if d < -1.0 {
                                continue;
                            }
                            (if d < 0.0 { 1.0 + d } else { 0.45 + 0.55 * (i as f32 / head.max(1.0)) }) * (0.5 + 0.5 * r.k) * lv.flash * fade
                        } else {
                            // one solid column from LED 0 to the head (Yarden 6.12: "a solid line, without segments"; until then a
                            // 6-LED ring, which jumped 20-40 LEDs a frame on the strip and came out as 2-3 rings per frame of the
                            // sim's 30 fps fold). Its brightness depends on the LED only, never on where the head is, so two
                            // frames folded by per-LED max are exactly the column of the higher head: no bumps, no gaps. Brighter
                            // towards the punch's top; the head's soft edge (COLUMN_EDGE LEDs) moves smoothly between LEDs.
                            let d = i as f32 - head;
                            if d >= COLUMN_EDGE {
                                continue;
                            }
                            let body = COLUMN_BODY + (1.0 - COLUMN_BODY) * (i as f32 / r.hmax.max(1.0)).min(1.0);
                            let edge = if d <= 0.0 { 1.0 } else { 1.0 - d / COLUMN_EDGE };
                            body * edge * (0.7 + 0.3 * r.k) * lv.flash * fade
                        };
                        for c in 0..3 {
                            px[c] += col[c] * w;
                        }
                    }
                }
            }
        }
        if let Some(h) = &self.rise_top {
            *h.lock().unwrap_or_else(|e| e.into_inner()) = column_top;
        }
        // ---- the dissolve at the top of a strong (or festive) punch's rise
        if let Some(d) = &self.dissolve {
            let at = t - d.t0;
            if at > 0.55 {
                self.dissolve = None;
            } else if at > 0.0 && d.gain > 0.0 {
                for j in 0..d.count.min(STRONG_SPARKS) {
                    let born = hash01(d.seed, j) * 0.18;
                    if at < born {
                        continue;
                    }
                    let life = (1.0 - (at - born) / 0.4).clamp(0.0, 1.0);
                    let pos = d.hmax + (hash01(j, d.seed ^ 7) - 0.5) * d.spread * nf + (at - born) * 0.1 * nf;
                    let i = pos.round();
                    if i >= 0.0 && (i as usize) < n {
                        let i = i as usize;
                        let v: [f32; 3] = std::array::from_fn(|c| (0.6 * d.color[c] + 0.4) * life * d.gain * (0.5 + 0.5 * d.k));
                        if lab {
                            // the lab's rise buffer: a spark is part of the run layer, which replaces the frame where it lit
                            let o = rep[i].get_or_insert([0.0; 3]);
                            for c in 0..3 {
                                o[c] += v[c];
                            }
                        } else {
                            for c in 0..3 {
                                acc[i][c] += v[c];
                            }
                        }
                    }
                }
            }
        }
        // ---- the explosion
        if let Some((t0, k)) = self.burst {
            let a = t - t0;
            if a < 0.0 {
                // waits for the top of the rise
            } else if a > st.burst_sec {
                self.burst = None;
            } else {
                let flash = (1.0 - a / 0.12).clamp(0.0, 1.0);
                let glow = (-a / 0.4).exp_d() * 0.55;
                let front = a * 2.4 * nf;
                let width = 0.12 * nf + 3.0;
                for (i, px) in ex.iter_mut().enumerate() {
                    let d = (i as f32 - bag).abs();
                    let ring = (1.0 - ((d - front).abs() / width)).clamp(0.0, 1.0) * (1.0 - a / st.burst_sec).clamp(0.0, 1.0);
                    let white = (flash + ring * 0.9).min(1.4);
                    px[0] += (white + glow) * k;
                    px[1] += (white * 0.95 + glow * 0.55) * k;
                    px[2] += (white * 0.85 + glow * 0.15) * k;
                }
            }
        }
        // ---- the falling timing segment and its target at the far end
        if lv.timing > 0.0 {
            if let Some((t0, fall, vis)) = self.segment {
                let span = (t0 + fall.max(0.05) - vis).max(0.1);
                let p = (t - vis) / span;
                if p > 1.3 {
                    self.segment = None;
                    self.seg_prev = None;
                } else if lab {
                    // the lab's segment: ONE solid run, every LED the same colour on whole duty levels, from the head
                    // toward the end it came from; at 30 fps it moves ~12 LEDs a frame, so the run also covers what it swept
                    // since the last frame and consecutive frames overlap on the strip (one moving line, not dashes)
                    if (0.0..=1.0).contains(&p) {
                        let head = ((1.0 - p) * (nf - 1.0)).round() as i32;
                        let prev = match self.seg_prev {
                            Some(q) if q > head => q,
                            _ => head,
                        };
                        self.seg_prev = Some(head);
                        let len = ((nf * 0.05).max(4.0) as i32).max(prev - head + 1);
                        let k = 0.8 * lv.timing;
                        let c = snap_colour([st.segment_color[0] * k, st.segment_color[1] * k, st.segment_color[2] * k], st.rise_snap.as_ref());
                        for i_top in head..(head + len).min(n as i32) {
                            let i = if self.style.fall_from_start { n as i32 - 1 - i_top } else { i_top };
                            if (0..n as i32).contains(&i) && rep[i as usize].is_none() {
                                rep[i as usize] = Some(c);
                            }
                        }
                        for e in 0..2usize {
                            let i = self.led_of((n - 1 - e) as f32, n).round() as usize;
                            if i < n && rep[i].is_none() {
                                rep[i] = Some(std::array::from_fn(|c| st.segment_color[c] * 0.18 * lv.timing));
                            }
                        }
                    } else {
                        self.seg_prev = None;
                    }
                } else if p >= 0.0 {
                    let len = (nf * 0.05).max(4.0);
                    let head = p * (nf - 1.0);
                    let fade_out = ((1.3 - p) / 0.3).clamp(0.0, 1.0);
                    for along in 0..n {
                        let d = head - along as f32;
                        if d < -0.5 || d > len {
                            continue;
                        }
                        let w = (1.0 - (d.max(0.0) / len)).powi(2) * fade_out * 0.8 * lv.timing;
                        let i = self.led_of(along as f32, n).round() as usize;
                        if i < n {
                            for c in 0..3 {
                                acc[i][c] += st.segment_color[c] * w;
                            }
                        }
                    }
                    // the target: two dim LEDs at the far end while the segment is on its way
                    for e in 0..2usize {
                        let i = self.led_of((n - 1 - e) as f32, n).round() as usize;
                        if i < n {
                            for c in 0..3 {
                                acc[i][c] += st.segment_color[c] * 0.18 * lv.timing;
                            }
                        }
                    }
                }
            }
            if let Some(t0) = self.cue {
                let a = t - t0;
                if a > 0.4 {
                    self.cue = None;
                } else {
                    let env = (1.0 - a / 0.4).clamp(0.0, 1.0);
                    let len = (nf * 0.07).max(5.0) as usize;
                    for e in 0..len.min(n) {
                        let i = self.led_of((n - 1 - e) as f32, n).round() as usize;
                        let w = env * (1.0 - e as f32 / len as f32) * lv.timing.min(1.5);
                        if i < n {
                            for c in 0..3 {
                                ex[i][c] += st.cue_color[c] * w;
                            }
                        }
                    }
                }
            }
        }
        // alpha 1 = this LED replaces the frame (the lab runs), alpha 0 = the light is added; the scene blends the layer with
        // `Blend::DimAdd`, which is an Add where the alpha is 0
        if let Some(g) = &ring {
            for (e, g) in ex.iter_mut().zip(g) {
                for c in 0..3 {
                    e[c] += g[c];
                }
            }
        }
        for (i, o) in out.iter_mut().enumerate() {
            *o = match rep[i] {
                Some(r) => Px::rgba(r[0] + ex[i][0], r[1] + ex[i][1], r[2] + ex[i][2], 1.0),
                None => Px::rgba(acc[i][0] + ex[i][0], acc[i][1] + ex[i][1], acc[i][2] + ex[i][2], 0.0),
            };
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The punch of before 8.12: these tests are of its flash, rise, ring and echoes; Punch v2 is the default now.
    fn old_style() -> FightFxStyle {
        FightFxStyle { v2: PunchV2Look { on: false, ..PunchV2Look::default() }, ..FightFxStyle::default() }
    }
    use crate::layer::{FxLevels, Inputs, Punch};

    const N: usize = 180;
    /// Below this (brightest channel) an LED counts as dark.
    const DARK: f32 = 0.05;

    /// The layer alone (no background) after one plain punch of `power`, rendered at `fps` for one second; the punch is in
    /// frame 0. The flash is the scene's takeover, not drawn here, so these frames hold the rise (and nothing else: the
    /// timing segment is off).
    fn rise_frames(base: BaseLook, power: f32, fps: f32) -> Vec<Vec<f32>> {
        column_frames(base, power, fps, 0.0)
    }

    /// The same for a column `bag_distance` (0..1) from the bag: its rise starts up to 80 ms later.
    fn column_frames(base: BaseLook, power: f32, fps: f32, bag_distance: f32) -> Vec<Vec<f32>> {
        let mut fx = FightFx::new(FightFxStyle { base, bag_distance, ..old_style() });
        let idle = Inputs { fx: FxLevels { timing: 0.0, ..FxLevels::ON }, ..Default::default() };
        let hit = Inputs { punches: vec![Punch { strong: false, ..Punch::new(power, 1) }], ..idle.clone() };
        (0..fps as usize)
            .map(|k| {
                let mut out = vec![Px::CLEAR; N];
                fx.render(&Ctx { dt: 1.0 / fps, inputs: if k == 0 { &hit } else { &idle } }, &mut out);
                out.iter().map(|p| p.r.max(p.g).max(p.b)).collect()
            })
            .collect()
    }

    /// What the simulator sends at 30 fps from a page rendering at 60: each sent frame is the per-LED max of the frame it
    /// skipped and its own (simulator/web/js/live.js `frame`).
    fn folded(f60: &[Vec<f32>]) -> Vec<Vec<f32>> {
        f60.chunks(2).map(|c| (0..N).map(|i| c.iter().map(|f| f[i]).fold(0.0, f32::max)).collect()).collect()
    }

    /// The simulator's one-column home strip: the per-LED max of its five columns (bag distances 1, 0.5, 0, 0.5, 1;
    /// simulator/web/js/live.js `maxColumn`), each rendered at 60 fps, folded to 30.
    fn home_strip(base: BaseLook, power: f32) -> Vec<Vec<f32>> {
        let cols: Vec<Vec<Vec<f32>>> = [0.0, 0.5, 1.0].iter().map(|&d| column_frames(base, power, 60.0, d)).collect();
        let merged: Vec<Vec<f32>> = (0..cols[0].len()).map(|k| (0..N).map(|i| cols.iter().map(|c| c[k][i]).fold(0.0, f32::max)).collect()).collect();
        folded(&merged)
    }

    fn top(f: &[f32]) -> Option<usize> {
        f.iter().rposition(|&v| v > DARK)
    }

    /// Yarden 6.12, on the real strip: "the ring that goes up and down after a punch isn't continuous; I want it to be a
    /// solid line, without segments". The 6-LED ring jumped 20-70 LEDs between frames, and the home strip is a per-LED max
    /// (of the sim's five columns, whose rises start up to 80 ms apart, and of the frames folded into each 30 fps send), so
    /// the wire showed two or three rings per frame (power 95: LEDs 51-56, 84-91 and 105-111 in one frame). On every frame,
    /// at 30 fps and folded from 60, the rise is one solid column: every LED from 0 to its top is lit, so the frames between
    /// two tops leave nothing dark (the column covers the whole way the head moved), and the top only goes up, then down.
    #[test]
    fn the_rise_is_one_solid_column_from_led_0_to_its_head_on_every_frame() {
        for base in [BaseLook::Comet, BaseLook::White, BaseLook::Amber, BaseLook::Fill] {
            for power in [20.0f32, 50.0, 80.0, 100.0] {
                for (how, frames) in [
                    ("30 fps", rise_frames(base, power, 30.0)),
                    ("60 fps folded to 30", folded(&rise_frames(base, power, 60.0))),
                    ("home strip (max of the columns, folded)", home_strip(base, power)),
                ] {
                    let tops: Vec<Option<usize>> = frames.iter().map(|f| top(f)).collect();
                    let peak = tops.iter().flatten().max().copied().unwrap_or(0);
                    assert!(peak as f32 > (rise_height(power / 100.0) * 179.0) - 3.0, "{base:?} {power} {how}: reaches its height ({peak})");
                    for (k, f) in frames.iter().enumerate() {
                        let Some(t) = tops[k] else { continue };
                        // dark: off, or under a fifth of the frame's brightest LED (the first faded-in frame is dim all over)
                        let hi = f.iter().copied().fold(0.0, f32::max);
                        let dark: Vec<usize> = (0..=t).filter(|&i| f[i] <= DARK.min(0.2 * hi)).collect();
                        assert!(dark.is_empty(), "{base:?} {power} {how} frame {k}: dark LEDs {dark:?} inside the rise 0..={t}");
                    }
                    // the head goes up, then down: never a jump back (a fold of two heads shows the higher one). One LED of
                    // slack: at the top the columns' heads (up to 80 ms apart) hover within the head's 1.5-LED soft edge,
                    // and with the 130 ms flash the home strip's top reads 142, 141, 142 (a sampling wobble, not a jump)
                    let lit: Vec<usize> = tops.iter().flatten().copied().collect();
                    let pk = lit.iter().position(|&t| t == peak).unwrap();
                    assert!(lit[..=pk].windows(2).all(|w| w[1] + 1 >= w[0]), "{base:?} {power} {how}: only up to the top {lit:?}");
                    assert!(lit[pk..].windows(2).all(|w| w[1] <= w[0] + 1), "{base:?} {power} {how}: only down after it {lit:?}");
                }
            }
        }
    }

    /// The layer alone (no timing segment) over `frames` frames at `fps`: punches `(frame, power, strong)`; per frame the pixels
    /// (r, g, b, alpha) and the flash takeover colour.
    fn script(style: FightFxStyle, punches: &[(usize, f32, bool)], frames: usize, fps: f32) -> Vec<(Vec<[f32; 4]>, Option<[f32; 3]>)> {
        let take: FlashTakeover = Default::default();
        let mut fx = FightFx::new(style).with_takeover(take.clone());
        let idle = Inputs { fx: FxLevels { timing: 0.0, ..FxLevels::ON }, ..Default::default() };
        let mut id = 0;
        (0..frames)
            .map(|k| {
                let mut inp = idle.clone();
                for &(_, power, strong) in punches.iter().filter(|p| p.0 == k) {
                    id += 1;
                    inp.punches.push(Punch { strong, ..Punch::new(power, id) });
                }
                let mut out = vec![Px::CLEAR; N];
                fx.render(&Ctx { dt: 1.0 / fps, inputs: &inp }, &mut out);
                (out.iter().map(|p| [p.r, p.g, p.b, p.a]).collect(), *take.lock().unwrap())
            })
            .collect()
    }

    /// The top of the rise run (alpha 1 from LED 0) in a frame, if any.
    fn run_top(f: &[[f32; 4]]) -> Option<usize> {
        let n = f.iter().take_while(|p| p[3] > 0.5).count();
        (n > 0).then(|| n - 1)
    }

    /// `rise_shape` 1: the column is not drawn; a white ring (equal channels) sits where the column's head is, the strip below its
    /// trail stays dark. 2: the column is drawn and the ring adds white light around its head.
    #[test]
    fn the_ring_follows_the_rise_head_instead_of_or_over_the_column() {
        let punch = [(0usize, 80.0f32, false)];
        let col = script(old_style(), &punch, 30, 30.0);
        let ring = script(FightFxStyle { rise_shape: RiseShape::Ring, ..old_style() }, &punch, 30, 30.0);
        let both = script(FightFxStyle { rise_shape: RiseShape::Both, ..old_style() }, &punch, 30, 30.0);
        let mut seen = 0;
        for k in 0..30 {
            let Some(top) = run_top(&col[k].0) else { continue };
            if top < 30 {
                continue; // near LED 0 the ring fades in / out and its trail reaches the bottom
            }
            seen += 1;
            let r = &ring[k].0;
            assert!(r.iter().all(|p| p[3] == 0.0), "frame {k}: ring only, nothing replaces the frame (no run)");
            assert!(r[..top - 20].iter().all(|p| p[0] + p[1] + p[2] == 0.0), "frame {k}: dark below the ring's trail (head {top})");
            let (hi, p) = r.iter().enumerate().max_by(|a, b| a.1[0].total_cmp(&b.1[0])).unwrap();
            assert!(hi.abs_diff(top) <= 2 && p[0] > 0.5, "frame {k}: the ring's brightest LED {hi} ({:?}) at the column head {top}", p);
            assert!(p[0] == p[1] && p[1] == p[2], "frame {k}: the ring is white {p:?}");
            let b = &both[k].0;
            assert_eq!(run_top(b), Some(top), "frame {k}: both: the column is drawn");
            assert!(b[top][0] + b[top][1] + b[top][2] > col[k].0[top][0] + col[k].0[top][1] + col[k].0[top][2] + 0.5, "frame {k}: both: the ring adds light at the head");
            assert_eq!(b[0], col[k].0[0], "frame {k}: both: the column's foot is the column's");
        }
        assert!(seen >= 4, "the rise was seen in {seen} frames");
        assert!(ring.iter().all(|f| run_top(&f.0).is_none()), "ring only: never a column");
    }

    /// Frame indices where a flash takeover starts or changes colour (a new flash).
    fn flash_onsets(fr: &[(Vec<[f32; 4]>, Option<[f32; 3]>)]) -> Vec<usize> {
        (0..fr.len()).filter(|&k| fr[k].1.is_some() && (k == 0 || fr[k - 1].1 != fr[k].1)).collect()
    }
    fn most_in_one_second(onsets: &[usize], fps: f32) -> usize {
        onsets.iter().map(|&a| onsets.iter().filter(|&&b| b >= a && ((b - a) as f32) < fps).count()).max().unwrap_or(0)
    }

    /// `flash_guard`: at most 3 flashes start in any second and none is brighter than `max_amp`; off, the same punches flash
    /// 4 times a second at full white (so the check fails when the guard does nothing). Echoes count as flashes (whole-strip
    /// takeovers here: `echo_fade_sec` 0).
    #[test]
    fn the_flash_guard_caps_the_rate_and_the_brightness() {
        const FPS: f32 = 120.0;
        let plain: Vec<(usize, f32, bool)> = (0..12).map(|i| (i * 30, 60.0, false)).collect(); // 4 punches a second for 3 s
        let style = |on: bool| FightFxStyle { flash_guard: FlashGuard { on, ..FlashGuard::default() }, echo_fade_sec: 0.0, ..old_style() };
        let brightest = |fr: &[(Vec<[f32; 4]>, Option<[f32; 3]>)]| fr.iter().filter_map(|f| f.1).map(|c| c[0].max(c[1]).max(c[2])).fold(0.0f32, f32::max);
        let off = script(style(false), &plain, 400, FPS);
        assert_eq!(most_in_one_second(&flash_onsets(&off), FPS), 4, "guard off: 4 flashes a second");
        assert!(brightest(&off) > 0.99, "guard off: full white");
        let on = script(style(true), &plain, 400, FPS);
        let n_on = flash_onsets(&on);
        assert_eq!(most_in_one_second(&n_on, FPS), 3, "guard on: at most 3 flashes start in any second ({n_on:?})");
        assert!(n_on.len() >= 8, "guard on: flashes still come ({n_on:?})");
        assert!((brightest(&on) - 0.6).abs() < 1e-6, "guard on: capped at max_amp 0.6 ({})", brightest(&on));
        // a strong punch: the impact flash and 3 echoes start within 0.7 s; the guard lets 3 through
        let strong = [(0usize, 95.0f32, true)];
        assert_eq!(flash_onsets(&script(style(false), &strong, 150, FPS)).len(), 4, "guard off: flash + 3 echoes");
        assert_eq!(flash_onsets(&script(style(true), &strong, 150, FPS)).len(), 3, "guard on: the third echo is dropped");
    }
}
