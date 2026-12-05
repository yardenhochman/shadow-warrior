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

/// How the base punch's rise is drawn (the gallery's base variants; the shape is always flash, rise, fall).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum BaseLook {
    /// A narrow bright ring (6 LEDs on 180) that goes up and comes back down, in the preset's accent colour (the default;
    /// until 5.12 evening a head with a tail).
    Comet,
    /// The whole column lit up to the head, in the preset's accent colour.
    Fill,
    /// The ring in hot white.
    White,
    /// The ring in the classic amber, whatever the preset.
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

/// Seconds from the hit until the base punch is over: the flash (`flash_sec`, the rise waits for it), the rise of
/// power `k` and the equally long fall. The brain's beat duck (services/wled_manager.rs) waits for it too.
pub fn base_punch_sec(k: f32, flash_sec: f32) -> f32 {
    flash_sec + 2.0 * rise_up_sec(k)
}

/// Seconds from the hit to the top of the base punch's rise (power `k` 0..1, flash length `flash_sec`): where accents start.
pub fn peak_after_hit(k: f32, flash_sec: f32) -> f32 {
    flash_sec + rise_up_sec(k.clamp(0.0, 1.0))
}

/// How far the impact flash of a strong punch is lifted from the strong colour toward white (Yarden 5.12, "I'm still
/// missing the flash before the upward wave"): in its own colour, the strong flash was the same magenta as the fight
/// scene and the beat dance under it and read as the dance brightening. Its echoes keep the pure strong colour.
/// 0.85: near-white, with a trace of the strong colour left.
pub const STRONG_IMPACT_WHITE: f32 = 0.85;

/// When echo `e` (1..) of a punch that hit at `hit` starts: `echo_gap` apart, after the impact flash's extra hold (it holds its
/// whole `flash_sec`, the echoes half of it), so the stutter keeps its dark gaps instead of merging into the flash.
fn echo_t0(st: &FightFxStyle, hit: f32, e: u32) -> f32 {
    hit + 0.5 * st.flash_sec + e as f32 * st.echo_gap
}

/// The colour of a strong punch's impact flash: `strong` lifted [`STRONG_IMPACT_WHITE`] toward white.
pub fn strong_impact_color(strong: [f32; 3]) -> [f32; 3] {
    mix3(strong, [1.0, 1.0, 1.0], STRONG_IMPACT_WHITE)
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

/// How far a punch of festivity `f` moves the rise (and its echoes and sparks) from the base colour toward the strong
/// colour: f^1.5, so a medium punch is tinted and only a near-strong one looks almost strong.
pub fn festive_mix(f: f32) -> f32 {
    if f.is_finite() { f.clamp(0.0, 1.0).powf_d(1.5) } else { 0.0 }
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
}

impl Default for FightFxStyle {
    fn default() -> Self {
        FightFxStyle {
            fall_from_start: false,
            fall_sec: 1.0,
            echoes: 3,
            echo_gap: 0.11,
            echo_decay: 0.55,
            flash_color: [1.0, 0.92, 0.78],
            strong_color: [1.0, 0.15, 0.85],
            segment_color: [0.55, 0.85, 1.0],
            cue_color: [0.45, 1.0, 0.55],
            base_color: [1.0, 0.55, 0.08],
            flash_sec: 0.08,
            burst_sec: 1.1,
            bag_height: 0.45,
            bag_distance: 0.0,
            base: BaseLook::Comet,
        }
    }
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
    /// Lit height (LEDs) at time `t`, and whether it is still climbing.
    fn head(&self, t: f32) -> (f32, bool) {
        let a = t - self.t0;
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

/// Half the height of the punch ring (share of the strip; at least 2 LEDs) and its soft edge in LEDs: 180 LEDs = a 6-LED band.
const RING_HALF: f32 = 0.016;
const RING_EDGE: f32 = 1.5;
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

struct Flash {
    t0: f32,
    amp: f32,
    color: [f32; 3],
    /// Seconds at full strength before the quick fade: the impact flash holds its whole `flash_sec`, an echo half of it.
    hold: f32,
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
    takeover: Option<FlashTakeover>,
}

const MAX_FLASHES: usize = 24;

impl FightFx {
    pub fn new(style: FightFxStyle) -> Self {
        FightFx { style, t: 0.0, last_punch: 0, last_burst: 0, flashes: Vec::new(), rise: None, dissolve: None, last_hit: -10.0, last_peak: 0.0, burst: None, segment: None, cue: None, takeover: None }
    }

    /// Report the flash that holds (if any) to `handle` each frame, for the scene to draw it over the whole strip.
    pub fn with_takeover(mut self, handle: FlashTakeover) -> Self {
        self.takeover = Some(handle);
        self
    }

    fn push(&mut self, f: Flash) {
        if self.flashes.len() >= MAX_FLASHES {
            self.flashes.remove(0);
        }
        self.flashes.push(f);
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
            let fcol = mix3(st.base.colour().unwrap_or(st.base_color), st.strong_color, festive_mix(festive));
            if lv.flash > 0.0 {
                // a new punch interrupts the last one: its flashes, rise and not yet started accents stop; the strip shows this punch
                self.flashes.clear();
                if self.burst.is_some_and(|(t0, _)| t0 > t) {
                    self.burst = None;
                }
                let lit = match &self.rise {
                    Some(r) if t >= r.t0 => r.head(t).0,
                    _ => 0.0,
                };
                if self.dissolve.as_ref().is_some_and(|d| d.t0 > t) {
                    self.dissolve = None;
                }
                let amp = (0.85 + 0.15 * k) * lv.flash;
                // the impact flash holds full strength for its whole length (`led.punch_flash_ms`), so even one column at
                // 30 fps shows it for 2-3 frames; the echoes are the short stutter after it
                let (hold, echo_hold) = (st.flash_sec, 0.5 * st.flash_sec);
                self.push(Flash { t0: t, amp, color: if strong { strong_impact_color(st.strong_color) } else { st.flash_color }, hold });
                if strong {
                    for e in 1..=st.echoes.min(6) {
                        self.push(Flash { t0: echo_t0(&st, t, e), amp: amp * st.echo_decay.powi(e as i32), color: st.strong_color, hold: echo_hold });
                    }
                } else if festive > 0.0 {
                    for e in 1..=festive_echoes(festive, st.echoes.min(6)) {
                        self.push(Flash { t0: echo_t0(&st, t, e), amp: amp * st.echo_decay.powi(e as i32) * lv.strong.min(1.0), color: fcol, hold: echo_hold });
                    }
                }
                // the rise begins once the flash is over (Yarden 5.12: flash, then the upward wave; it began at 60 % of the
                // flash and ate it); from the height already lit (a combo reads as one motion)
                let start = t + st.flash_sec;
                let hmax = (rise_height(k) * (n as f32 - 1.0)).max(lit);
                self.rise = Some(Rise { t0: start, k, strong, festive, h0: lit, hmax });
                if strong {
                    self.dissolve = Some(Dissolve { t0: start + rise_up_sec(k), hmax, k, seed: (start * 1000.0) as u32, gain: lv.strong, count: STRONG_SPARKS, spread: STRONG_SPREAD, color: st.strong_color });
                } else if let Some((count, spread, b)) = festive_sparks(festive) {
                    self.dissolve = Some(Dissolve { t0: start + rise_up_sec(k), hmax, k, seed: (start * 1000.0) as u32, gain: lv.strong * b, count, spread, color: fcol });
                }
                self.last_hit = t;
                self.last_peak = start + rise_up_sec(k);
            }
            if lv.timing > 0.0 {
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
                Accent::Strong if c.gain > 0.0 => {
                    let after = t - self.last_hit < 0.3;
                    let hit = if after { self.last_hit } else { t };
                    let amp = (0.6 + 0.4 * k) * c.gain.min(2.0);
                    if after {
                        // the punch's own flash and rise take the strong colour (the flash its white-lifted impact colour)
                        for f in self.flashes.iter_mut().filter(|f| (f.t0 - hit).abs() < 1e-4) {
                            f.color = strong_impact_color(st.strong_color);
                        }
                        if let Some(r) = self.rise.as_mut() {
                            r.strong = true;
                        }
                        // the accent replaces a festive punch's own echoes (its fresh flash and rise just took the strong colour)
                        self.flashes.retain(|f| f.t0 <= hit + 1e-4);
                    } else {
                        self.push(Flash { t0: t, amp, color: strong_impact_color(st.strong_color), hold: st.flash_sec });
                    }
                    for e in 1..=st.echoes.min(6) {
                        self.push(Flash { t0: echo_t0(&st, hit, e), amp: amp * st.echo_decay.powi(e as i32), color: st.strong_color, hold: 0.5 * st.flash_sec });
                    }
                    let (t0, hmax) = match &self.rise {
                        Some(r) if after => (self.last_peak, r.hmax),
                        _ => (t + st.flash_sec, rise_height(k) * (n as f32 - 1.0)),
                    };
                    self.dissolve = Some(Dissolve { t0, hmax, k, seed: (t0 * 1000.0) as u32 ^ c.id as u32, gain: c.gain.min(2.0), count: STRONG_SPARKS, spread: STRONG_SPREAD, color: st.strong_color });
                }
                Accent::Explosion if c.gain > 0.0 => {
                    let t0 = if t - self.last_hit < 0.3 { self.last_peak.max(t) } else { t };
                    self.burst = Some((t0, c.gain.min(2.0)));
                }
                _ => {}
            }
        }
        self.flashes.retain(|f| t - f.t0 < f.hold + st.flash_sec * 1.5);
        if self.rise.as_ref().is_some_and(|r| t - r.t0 > rise_up_sec(r.k) + rise_down_sec(r.k) + 0.7) {
            self.rise = None;
        }

        let mut acc = vec![[0.0f32; 3]; n];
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
        for f in &self.flashes {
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
        // ---- the rise and fall of the latest punch
        if let Some(r) = &self.rise {
            let a = t - r.t0;
            if a >= 0.0 {
                let (tu, td) = (rise_up_sec(r.k), rise_down_sec(r.k));
                let (head, _) = r.head(t);
                let fade = if a > tu + td { (1.0 - (a - tu - td) / 0.7).clamp(0.0, 1.0) } else if r.h0 > 0.0 { 1.0 } else { (a / RISE_IN_SEC).min(1.0) };
                let col = if r.strong { st.strong_color } else { mix3(st.base.colour().unwrap_or(st.base_color), st.strong_color, festive_mix(r.festive)) };
                let fill = st.base == BaseLook::Fill;
                for (i, px) in acc.iter_mut().enumerate() {
                    let w = if fill {
                        // the whole column up to the head, brighter towards it
                        let d = head - i as f32;
                        if d < -1.0 {
                            continue;
                        }
                        (if d < 0.0 { 1.0 + d } else { 0.45 + 0.55 * (i as f32 / head.max(1.0)) }) * (0.5 + 0.5 * r.k) * lv.flash * fade
                    } else {
                        // the ring (Yarden 5.12 evening, "a specific ring that goes up and comes down"): a narrow band of
                        // RING_HALF x 2 LEDs with soft edges at the head, no tail, over whatever the background shows
                        let half = (RING_HALF * nf).max(2.0);
                        let d = (i as f32 - head).abs();
                        if d > half + RING_EDGE {
                            continue;
                        }
                        (if d <= half { 1.0 } else { 1.0 - (d - half) / RING_EDGE }) * (0.7 + 0.3 * r.k) * lv.flash * fade
                    };
                    for c in 0..3 {
                        px[c] += col[c] * w;
                    }
                }
            }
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
                        for c in 0..3 {
                            acc[i as usize][c] += (0.6 * d.color[c] + 0.4) * life * d.gain * (0.5 + 0.5 * d.k);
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
                for (i, px) in acc.iter_mut().enumerate() {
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
                                acc[i][c] += st.cue_color[c] * w;
                            }
                        }
                    }
                }
            }
        }
        for (o, a) in out.iter_mut().zip(&acc) {
            *o = Px::rgba(a[0], a[1], a[2], 1.0);
        }
    }
}
