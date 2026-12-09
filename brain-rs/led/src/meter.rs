//! The FIGHT **activity meter** (Yarden 5.12, docs/GAME.md "Activity meter"): a hidden meter like the SHOUT bar that fills
//! with sustained punching (power and rate, not one lucky hit) and drains within a few seconds when the player stops.
//! Yarden 6.12 (his lab tuning): the tiers no longer decide which effects play. The extra effects come from the effects TABLE
//! ([`crate::fight_table`]: nine rows, each with a punch-power range, a dance-fill range, "every Nth", brightness; default only
//! the heat ring for power 75+ at any fill), the colours are always the scene's own, and `led.meter_max_tier` (default 1) only
//! says whether the meter is on: 0 = the meter and the table change nothing, 1 or more = the dance grows into the background
//! and the table plays. Tiers 2 and 3 still shift the punch palette (arcade, storm), which the lab removed: keep the cap at 1.
//!
//! **Fill:** every punch adds `(intensity / 100)^2` to an activity value that fades with a 1.5 s time constant, so it
//! measures punches per second times intensity squared (the punch's scored intensity, `max(power, 20)` x the timing
//! bonus, at most 100; [`ActivityMeter::punch`] gets it as `power`). Its target is `activity / 2` (two power-85 punches a second hold it
//! near 1). The level climbs toward the target by at most `1 / fill_sec` per second (`led.meter_fill_sec`, 20) and falls
//! toward it by at most `1 / drain_sec` per second (`led.meter_drain_sec`, 3). So the level never passes what the
//! current punching sustains (medium punches stay in tier 1), one hit is gone before it adds much, and a stop drains it.
//! Sustained strong punching (power 85, two a second) reaches tier 1 after about 4 s, tier 2 after 10 s and tier 3 after
//! 16 s; tier 0 is back about 2.5 s after the last punch (tests below).
//!
//! **Full strip (Yarden 6.12, "when players are hitting and active, the dancing lights fill the WHOLE strip"; 9.12: they now REST at
//! [`REST_HEIGHT`] (80 %) and only the beats and kicks lift them to the whole strip for a moment):** the beat
//! dance's growth into the background ([`ActivityMeter::background`]) has its own fast follower, not the slow level above.
//! Any punch of power [`FULL_POWER`] (30) or more, from anyone, keeps it "active" for [`FULL_HOLD_SEC`] (a gap that still
//! counts as punching once a second). While active it climbs linearly to full over `led.fullstrip_sec` (3); once the punches
//! stop it falls back so it is empty `led.fullstrip_drain_sec` (4) after the last punch. The strip shows it through a
//! smoothstep, so the growth and the drain start and end eased, never jump. At full the dance rests at 80 % of the strip, reaches the whole strip on the beats and never
//! goes dark between beats: it pumps between `led.fullstrip_min_lit` (0.6) of its beat brightness and full ([`beat_targets`]).
//! The dance fill [`ActivityMeter::full`] is the table's second gate (the follower when the punch lands).
//!
//! **Palette:** a tier change crossfades the punch colours (the rise and the strong punch's colour, echoes and sparks)
//! over [`FADE_SEC`]: [`ActivityMeter::palette`] gives the weights of the arcade and storm palettes, the rest is the
//! scene's own colours (`layers::fight_fx` mixes them). Tier changes have a small hysteresis so the effects do not flap.
//!
//! The meter lives in the shared renderer (`arena::ArenaScene`), so the brain and the simulator (wasm) fill it, pick
//! its effects and fade its palette identically.
use crate::math::DetMath;
use crate::fight_table::{FightTable, Fired};
use crate::presets::PresetId;
use crate::presets::rig::Rgb;

/// The tunables (`led.meter_max_tier`, `led.meter_fill_sec`, `led.meter_drain_sec`, `led.fullstrip_sec`,
/// `led.fullstrip_drain_sec`, `led.fullstrip_min_lit`).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct MeterStyle {
    /// Highest tier that may show, 0..3 (0 = the meter changes nothing).
    pub max_tier: u32,
    /// Seconds of sustained full-intensity punching that fill the meter from empty.
    pub fill_sec: f32,
    /// Seconds a full meter takes to empty once the punching stops.
    pub drain_sec: f32,
    /// Seconds of punching (once a second or more, power [`FULL_POWER`]+) until the beat dance fills the whole strip.
    pub full_sec: f32,
    /// Seconds from the last punch until the background is back to the low dance.
    pub full_drain_sec: f32,
    /// At a full strip, the dance's brightness between beats as a share of its beat brightness (0 = dark between beats).
    pub full_min_lit: f32,
}

impl Default for MeterStyle {
    fn default() -> Self {
        MeterStyle { max_tier: 1, fill_sec: 20.0, drain_sec: 3.0, full_sec: 3.0, full_drain_sec: 4.0, full_min_lit: 0.6 }
    }
}

impl MeterStyle {
    /// Accepted ranges: tier 0..3, fill 2..120 s, drain 0.5..30 s, full strip 0.5..30 s, its drain 1.5..30 s, min lit 0..1
    /// (non-finite values fall back to the defaults).
    pub fn clamped(self) -> MeterStyle {
        let d = MeterStyle::default();
        let f = |x: f32, lo: f32, hi: f32, def: f32| if x.is_finite() { x.clamp(lo, hi) } else { def };
        MeterStyle {
            max_tier: self.max_tier.min(3),
            fill_sec: f(self.fill_sec, 2.0, 120.0, d.fill_sec),
            drain_sec: f(self.drain_sec, 0.5, 30.0, d.drain_sec),
            full_sec: f(self.full_sec, 0.5, 30.0, d.full_sec),
            full_drain_sec: f(self.full_drain_sec, 1.5, 30.0, d.full_drain_sec),
            full_min_lit: f(self.full_min_lit, 0.0, 1.0, d.full_min_lit),
        }
    }
}

/// The fight's base preset: fire. Fights start in it instead of a random preset (`presets::PresetPicker::enter`).
pub const BASE_PRESET: PresetId = PresetId::Inferno;
/// Time constant (s) of the punch activity.
const ACTIVITY_TAU: f32 = 1.5;
/// Activity that sets the target to full: two punches a second of power 82 hold it there.
const ACTIVITY_FULL: f32 = 2.0;
/// Level at which tiers 1, 2 and 3 start ...
pub const TIER_AT: [f32; 3] = [0.2, 0.5, 0.8];
/// ... and how far below that a tier is left again.
const TIER_HYST: f32 = 0.05;
/// Seconds a palette crossfade takes.
pub const FADE_SEC: f32 = 1.0;
/// Punch power from which a punch keeps the full-strip background going (Yarden 6.12: "any power of 30 or above").
pub const FULL_POWER: f32 = 30.0;
/// Seconds after a punch that still count as punching (once a second, with some slack): the background climbs while the
/// last punch is this recent and falls after.
pub const FULL_HOLD_SEC: f32 = 1.25;
/// At a full meter the beat layer's punch boost never falls below this (a taller, brighter pump; scaled by the level).
const BEAT_LIFT_FULL: f32 = 0.6;
/// The height the beat dance rests at once the meter is full, as a share of the strip (Yarden 9.12: "never fill the bar all the
/// way with the dancing lights, then you can't see them; at most 80% or so; while dancing it's fine if they fill momentarily, just
/// not stay full for seconds"). The beats and kicks still lift it to the whole strip for a moment (`reach`, `boostReach`,
/// `danceFightHi` 1); between them it falls back to this.
pub const REST_HEIGHT: f32 = 0.8;
/// The wave dance's hit strength below which its glow stays at [`REST_HEIGHT`] at a full meter (beatlayer.js `liftKnee`; 9.12 second
/// round). The glow's height was `floor + hit x (reach + boostReach)`, and a hit's strength (`ze`, kick, melody) decays slowly, so on
/// a busy song some column was always a little above its floor: the strip is the per-LED MAX over the columns, and the melody column
/// (x1.6) kept the top LED dimly lit for seconds although each column's own rest was 80 %. Only the part of a hit above this knee lifts
/// the glow now, and [`REACH_FULL`] lifts a strong hit's top back to the whole strip for a moment.
pub const LIFT_KNEE: f32 = 0.4;
/// `reach` at a full meter (was 0.15, which only mattered once the rest height left the top): with the knee a strong hit
/// (strength 0.7..1) lifts the glow about 0.15..0.3 of the strip, to the top of it, for 0.1..0.25 s.
pub const REACH_FULL: f32 = 0.45;
/// The beat dance as the background of the fight (Yarden 5.12 evening, "around punches the whole strip is lit, by the
/// participation level"; 6.12 "the WHOLE strip"): each beat style field (the simulator's beatlayer.js name) moves from its
/// own value toward its target here by the background level ([`ActivityMeter::background`]). At 0 the dance is today's (the
/// lower part); at 1 it rests at [`REST_HEIGHT`] of the strip and peaks to the whole strip on the beats, pumps harder and never goes dark between beats: `min_lit`
/// (`led.fullstrip_min_lit`) is its brightness between beats as a share of the beat. Wave modes (`drum_hits` 0-2): `floor`
/// (1 = the glow reaches the top even between beats), `reach`, `boostReach`, `liftKnee` (only a hit's strength above it lifts the glow off
/// its rest height, [`LIFT_KNEE`]), `rest` (`min_lit / 2`: the light between beats,
/// added to the pump), `pump`, `kickH`, and `zoneTint` (instruments, `drum_hits` 2: the columns take the scene's colour
/// instead of their instrument's, so the background is the punches' palette); dance mode (`drum_hits` 3): the
/// `danceFight*` fields (the lit height rests at [`REST_HEIGHT`] and peaks at the whole strip, `danceFightBeatDim` = `min_lit` and `danceFightBed` lights
/// the columns the pattern leaves dark at `min_lit`; its colours are the song section's palettes in beatlayer.js / dance.rs
/// and do not follow the tier palette).
pub fn beat_targets(min_lit: f32) -> [(&'static str, f32); 14] {
    let m = if min_lit.is_finite() { min_lit.clamp(0.0, 1.0) } else { 0.0 };
    [
        ("floor", REST_HEIGHT),
        ("reach", REACH_FULL),
        ("boostReach", 0.15),
        ("liftKnee", LIFT_KNEE),
        ("rest", m * 0.5),
        ("pump", 1.0),
        ("kickH", 0.6),
        ("zoneTint", 0.85),
        ("danceFightLo", REST_HEIGHT),
        ("danceFightHi", 1.0),
        ("danceFightLoPunch", REST_HEIGHT),
        ("danceFightDim", 1.0),
        ("danceFightBeatDim", m),
        ("danceFightBed", m),
    ]
}
/// Punch v2's dance level on the beat style (Yarden 9.12, third round: "below where the ring reached is the threshold of the dance"): the
/// [`beat_targets`] fields with the heights set by the level instead of [`REST_HEIGHT`] and the whole strip: the wave modes' glow (`floor`) and
/// the dance mode's columns (`danceFightLo`, `danceFightLoPunch`, `danceFightHi`) fill up to `level`; everything else as at a full meter. The host
/// moves the style toward these by the level's weight (`punch_v2::DanceNow`) and Punch v2's compose cuts the dance at the level less the beat's
/// drop (`DanceNow::cap`), so its top bounces between `v2_dance_gap` under the level and the level with the beats (9.12 fourth round: the dance's
/// own heights could not do it: the instruments mode's kick flash and the punch boost's peak are absolute heights and kept it pinned at the cut).
pub fn dance_targets(min_lit: f32, level: f32) -> [(&'static str, f32); 14] {
    let l = if level.is_finite() { level.clamp(0.0, 1.0) } else { 0.0 };
    let mut t = beat_targets(min_lit);
    for (k, v) in t.iter_mut() {
        if matches!(*k, "floor" | "danceFightLo" | "danceFightLoPunch" | "danceFightHi") {
            *v = l;
        }
    }
    t
}
/// The beat dance's own fallback colour (beatlayer.js `fallback`, ember): what it shows when the frame under it is dark.
pub const BEAT_FALLBACK: Rgb = [1.0, 0.32, 0.06];
/// While a punch plays the beat ducks to `0.1` (docs/GAME.md); with the meter up it ducks less, so the scene stays lit
/// around punches (the ring reads over it): the duck level is at least `DUCK_FULL x level`.
pub const DUCK_FULL: f32 = 0.85;

/// Punch colours of a palette: the rise and the strong punch (its impact flash is this lifted toward white).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Palette {
    pub base: Rgb,
    pub strong: Rgb,
}

/// Tier 2: arcade green rise, coin-yellow strong punch.
pub const ARCADE: Palette = Palette { base: [0.25, 1.0, 0.15], strong: [1.0, 0.93, 0.1] };
/// Tier 3: storm blue rise, lightning ice-blue strong punch (hue 215; fire's strong punch is magenta, so it must not be violet).
pub const STORM: Palette = Palette { base: [0.2, 0.32, 1.0], strong: [0.5, 0.75, 1.0] };

/// The punch colours with the meter's palette weights (`[arcade, storm]`, the rest is `own`). Zero weights give `own`
/// exactly, so a fight that never leaves the fire tiers draws the same bytes as without the meter.
pub fn mix_palette(own: Palette, w: [f32; 2]) -> Palette {
    if w[0] <= 0.0 && w[1] <= 0.0 {
        return own;
    }
    let w0 = (1.0 - w[0] - w[1]).max(0.0);
    let m = |a: Rgb, b: Rgb, c: Rgb| [a[0] * w0 + b[0] * w[0] + c[0] * w[1], a[1] * w0 + b[1] * w[0] + c[1] * w[1], a[2] * w0 + b[2] * w[0] + c[2] * w[1]];
    Palette { base: m(own.base, ARCADE.base, STORM.base), strong: m(own.strong, ARCADE.strong, STORM.strong) }
}

/// The beat dance's minimum punch boost at meter `level` (0 = none): the brain's beat layer and the simulator's
/// beatlayer.js keep their boost at least this high, so the dance pumps taller and brighter while the meter is up.
pub fn beat_lift(level: f32) -> f32 {
    BEAT_LIFT_FULL * level.clamp(0.0, 1.0)
}

/// A beat style field moved toward its [`BEAT_TARGETS`] value by `level` (both the brain and the sim compute this in f64
/// from the same f32 numbers, so their dances stay equal).
pub fn beat_field(own: f64, target: f32, level: f32) -> f64 {
    let k = f64::from(level.clamp(0.0, 1.0));
    own + (f64::from(target) - own) * k
}

/// The beat dance's fallback colour in the meter's palette (`[arcade, storm]` weights): ember at fire, the palette's rise
/// colour toward the higher tiers, so the background between punches is the same palette as the punches. `None` at fire:
/// the dance keeps its own fallback (exactly today's numbers).
pub fn beat_fallback(palette: [f32; 2]) -> Option<Rgb> {
    (palette != [0.0, 0.0]).then(|| mix_palette(Palette { base: BEAT_FALLBACK, strong: BEAT_FALLBACK }, palette).base)
}

/// The beat duck while a punch plays at meter `level` (`duck` = the plain duck, 0.1 .. 1).
pub fn duck_with(duck: f32, level: f32) -> f32 {
    duck.max(DUCK_FULL * level.clamp(0.0, 1.0))
}

/// Attack time constant of the background envelope: a new beat light comes up within about one frame.
pub const ENV_ATTACK_SEC: f32 = 0.035;
/// Release time constant: a beat light that goes off fades over ~110 ms (Yarden 5.12: the real strip flickered on hard cuts).
pub const ENV_RELEASE_SEC: f32 = 0.11;
/// Meter level from which the envelope is fully on; below it the dance blends from its raw (today's) frames.
const ENV_FULL_AT: f32 = 0.2;
/// Fastest rise of the eased light, per second (0..1 per channel): 1/6 in a 30 fps frame (42 of 255). A normal beat (a
/// step under about 0.27) still lands within the 35 ms attack; the punch-boosted beat at a full meter (punches keep the
/// dance's boost at its 1.6 cap, so the whole-strip pump is up to 2.9x) rises over 2-4 frames instead of brightening three
/// quarters of the strip by more than a quarter in one frame (verifier 5.12; `drum_hits_two_beat_step_after_the_flash...`
/// in the brain's meter_strip tests).
pub const ENV_MAX_RISE_PER_SEC: f32 = 5.0;

/// The meter background calmed for the real strip (Yarden 5.12): the beat dance's light per LED and channel follows an
/// envelope with a fast attack and a ~110 ms release, so its pumps, blackouts and steps become eased swells instead of
/// on/off frame cuts. It works on the dance's contribution (the frame after the dance minus the frame before it), one
/// buffer per strip (controller, strip); at meter level 0 the frame is exactly the raw one. Brain (wled_manager) and sim (brainleds.js via
/// led-wasm) run this same code.
#[derive(Debug, Default)]
pub struct BackgroundEnvelope {
    env: std::collections::BTreeMap<(u32, u32), Vec<f32>>,
}

impl BackgroundEnvelope {
    /// `after` (RGB 0..1, the frame with the dance) is replaced by `before` + the eased dance light of `strip`
    /// (controller, strip on it).
    pub fn apply(&mut self, strip: (u32, u32), before: &[f32], after: &mut [f32], dt: f32, level: f32) {
        let env = self.env.entry(strip).or_default();
        if env.len() != after.len() {
            *env = after.iter().zip(before).map(|(a, b)| a - b).collect();
        }
        let w = (level / ENV_FULL_AT).clamp(0.0, 1.0);
        let (up, down) = (1.0 - (-dt / ENV_ATTACK_SEC).exp_d(), 1.0 - (-dt / ENV_RELEASE_SEC).exp_d());
        let max_rise = ENV_MAX_RISE_PER_SEC * dt;
        for ((e, a), b) in env.iter_mut().zip(after.iter_mut()).zip(before) {
            let raw = *a - *b;
            *e += if raw > *e { ((raw - *e) * up).min(max_rise) } else { (raw - *e) * down };
            if w > 0.0 {
                *a = (*b + raw + (*e - raw) * w).clamp(0.0, 1.0);
            }
        }
    }

    /// Forget the light (a new fight): the next frame starts from the raw dance.
    pub fn reset(&mut self) {
        self.env.clear();
    }
}

/// Which palette a tier shows: 0 = own (fire), 1 = arcade, 2 = storm.
fn palette_of(tier: u32) -> usize {
    match tier {
        0 | 1 => 0,
        2 => 1,
        _ => 2,
    }
}

/// The hidden meter of one fight (shared by every strip).
#[derive(Clone, Debug)]
pub struct ActivityMeter {
    style: MeterStyle,
    activity: f32,
    level: f32,
    /// The full-strip follower, linear 0..1 (the strip shows its smoothstep, [`ActivityMeter::background`]).
    full: f32,
    /// Seconds since the last punch of power [`FULL_POWER`]+ (infinite before the first).
    since: f32,
    /// Tier from the level (with hysteresis), before the `max_tier` cap.
    tier: u32,
    /// Weights of own / arcade / storm, summing to 1.
    weights: [f32; 3],
    /// The effects table: which extra effect a punch fires (all strips see the same accents, so one table).
    table: FightTable,
}

impl ActivityMeter {
    pub fn new(style: MeterStyle) -> Self {
        ActivityMeter { style: style.clamped(), activity: 0.0, level: 0.0, full: 0.0, since: f32::INFINITY, tier: 0, weights: [1.0, 0.0, 0.0], table: FightTable::default() }
    }

    pub fn style(&self) -> MeterStyle {
        self.style
    }

    /// New tunables from now on (the level is kept).
    pub fn set_style(&mut self, style: MeterStyle) {
        self.style = style.clamped();
    }

    /// Fill level 0..1.
    pub fn level(&self) -> f32 {
        self.level
    }

    /// How far the beat dance grows into the fight's background, 0..1: the full-strip follower eased (smoothstep), at every
    /// max tier but 0 (0 = the meter changes nothing). It is not the tier level: about 3 s of punching once a second fills
    /// the whole strip (Yarden 6.12).
    pub fn background(&self) -> f32 {
        if self.style.max_tier == 0 {
            return 0.0;
        }
        let x = self.full.clamp(0.0, 1.0);
        x * x * (3.0 - 2.0 * x)
    }

    /// The tier that shows: from the level, capped at `max_tier`.
    pub fn tier(&self) -> u32 {
        self.tier.min(self.style.max_tier)
    }

    /// Palette weights `[arcade, storm]` (the rest is the scene's own colours), crossfading over [`FADE_SEC`].
    pub fn palette(&self) -> [f32; 2] {
        [self.weights[1], self.weights[2]]
    }

    /// The effects table (settings and counters).
    pub fn table(&self) -> &FightTable {
        &self.table
    }

    pub fn table_mut(&mut self) -> &mut FightTable {
        &mut self.table
    }

    /// The dance fill 0..1, linear (the table's gate; [`ActivityMeter::background`] is its smoothstep).
    pub fn full(&self) -> f32 {
        self.full
    }

    /// A punch of `power` 0..100. Returns the accents the effects table adds to it, each with its gain and colour, in the order to
    /// play them (none with `max_tier` 0). The table sees the dance fill as the punch lands (before this punch feeds it).
    pub fn punch(&mut self, power: f32) -> Vec<Fired> {
        if !power.is_finite() {
            return Vec::new();
        }
        let p = power.clamp(0.0, 100.0);
        self.activity += (p / 100.0) * (p / 100.0);
        let out = if self.style.max_tier == 0 { Vec::new() } else { self.table.punch(p, self.full) };
        if p >= FULL_POWER {
            self.since = 0.0;
        }
        out
    }

    /// Advance by `dt` seconds: the activity fades, the level moves toward it, the tier and the palette follow.
    pub fn advance(&mut self, dt: f32) {
        let dt = if dt.is_finite() { dt.max(0.0) } else { 0.0 };
        self.activity *= (-dt / ACTIVITY_TAU).exp_d();
        if self.activity < 1e-4 {
            self.activity = 0.0;
        }
        // the full-strip follower: up while the last punch is recent, then down so it is empty full_drain_sec after it
        self.since += dt;
        self.full = if self.since <= FULL_HOLD_SEC {
            (self.full + dt / self.style.full_sec).min(1.0)
        } else {
            (self.full - dt / (self.style.full_drain_sec - FULL_HOLD_SEC).max(0.25)).max(0.0)
        };
        let target = (self.activity / ACTIVITY_FULL).clamp(0.0, 1.0);
        self.level = if target > self.level {
            (self.level + dt / self.style.fill_sec).min(target)
        } else {
            (self.level - dt / self.style.drain_sec).max(target)
        };
        while self.tier < 3 && self.level >= TIER_AT[self.tier as usize] {
            self.tier += 1;
        }
        while self.tier > 0 && self.level < TIER_AT[self.tier as usize - 1] - TIER_HYST {
            self.tier -= 1;
        }
        // crossfade toward the tier's palette: its weight grows linearly, the others shrink in proportion
        let want = palette_of(self.tier());
        if self.weights[want] < 1.0 {
            let w = (self.weights[want] + dt / FADE_SEC).min(1.0);
            let rest: f32 = (0..3).filter(|&i| i != want).map(|i| self.weights[i]).sum();
            for i in (0..3).filter(|&i| i != want) {
                self.weights[i] = if rest > 0.0 { self.weights[i] * (1.0 - w) / rest } else { 0.0 };
            }
            self.weights[want] = w;
            if w >= 1.0 {
                self.weights = [0.0; 3];
                self.weights[want] = 1.0;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn background_envelope_attacks_fast_and_releases_over_about_110_ms() {
        let dt = 1.0 / 30.0;
        let mut e = BackgroundEnvelope::default();
        let (before, mut out) = (vec![0.1f32; 3], vec![0.1f32; 3]);
        e.apply((0, 0), &before, &mut out, dt, 1.0);
        // a normal beat light comes on: most of it in the first frame, all of it in three
        let mut on = vec![0.4f32; 3];
        e.apply((0, 0), &before, &mut on, dt, 1.0);
        assert!(on[0] > 0.1 + 0.55 * 0.3 && on[0] < 0.4, "attack {}", on[0]);
        for _ in 0..3 {
            let mut x = vec![0.4f32; 3];
            e.apply((0, 0), &before, &mut x, dt, 1.0);
            on = x;
        }
        assert!((on[0] - 0.4).abs() < 0.01, "{}", on[0]);
        // a big step (the punch-boosted beat at a full meter): never more than ENV_MAX_RISE_PER_SEC x dt (42/255) in one
        // frame, all of it within 6 frames (200 ms)
        let mut prev = on[0];
        for k in 0..6 {
            let mut x = vec![0.9f32; 3];
            e.apply((0, 0), &before, &mut x, dt, 1.0);
            assert!(x[0] - prev <= ENV_MAX_RISE_PER_SEC * dt + 1e-5 && x[0] - prev < 43.0 / 255.0, "frame {k}: rise {}", x[0] - prev);
            prev = x[0];
            on = x;
        }
        assert!((on[0] - 0.9).abs() < 0.02, "{}", on[0]);
        // it goes off: no cut, a fade to 1/e of the light within 80-150 ms
        let mut t = 0.0;
        loop {
            let mut x = vec![0.1f32; 3];
            e.apply((0, 0), &before, &mut x, dt, 1.0);
            t += dt;
            if t <= dt + 1e-6 {
                assert!(x[0] > 0.1 + 0.6 * 0.8, "first frame after the cut keeps most of it: {}", x[0]);
            }
            if x[0] - 0.1 < 0.8 / std::f32::consts::E {
                break;
            }
        }
        assert!((0.08..=0.15).contains(&t), "release to 1/e in {t} s");
        // level 0: the raw frame, untouched
        let mut raw = vec![0.9f32; 3];
        e.apply((0, 0), &before, &mut raw, dt, 0.0);
        assert_eq!(raw, vec![0.9f32; 3]);
    }

    const DT: f32 = 1.0 / 30.0;

    fn all_tiers() -> MeterStyle {
        MeterStyle { max_tier: 3, ..MeterStyle::default() }
    }

    /// Punch `power` every `every` seconds for `secs` seconds (the first at t = 0); returns the tier per frame.
    fn punching(m: &mut ActivityMeter, power: f32, every: f32, secs: f32) -> Vec<u32> {
        let mut tiers = Vec::new();
        let mut next = 0.0;
        let mut t = 0.0;
        while t < secs {
            if t >= next {
                m.punch(power);
                next += every;
            }
            m.advance(DT);
            tiers.push(m.tier());
            t += DT;
        }
        tiers
    }

    /// Seconds until `tier` first shows.
    fn first(tiers: &[u32], tier: u32) -> Option<f32> {
        tiers.iter().position(|&t| t >= tier).map(|i| (i + 1) as f32 * DT)
    }

    #[test]
    fn the_level_climbs_at_most_one_over_fill_sec_per_second_and_drains_at_one_over_drain_sec() {
        let mut m = ActivityMeter::new(MeterStyle { max_tier: 3, fill_sec: 10.0, drain_sec: 2.0, ..MeterStyle::default() });
        let mut prev = 0.0;
        let mut climbs = Vec::new();
        for i in 0..(12.0 / DT) as usize {
            if i % 10 == 0 {
                m.punch(100.0); // 3 a second at full power: the target is pinned at 1
            }
            m.advance(DT);
            climbs.push(m.level() - prev);
            prev = m.level();
        }
        let max = climbs.iter().cloned().fold(0.0, f32::max);
        assert!((max - DT / 10.0).abs() < 1e-5, "climbs {max} per frame, expected {}", DT / 10.0);
        assert!(m.level() > 0.99, "full after 12 s of full punching at fill 10 s: {}", m.level());
        // stop: the activity fades; the level falls at most 1/2 per second and follows it down (after this extreme
        // punching, three full hits a second, the activity itself takes ~6 s to fade)
        let mut falls = Vec::new();
        for _ in 0..(6.0 / DT) as usize {
            m.advance(DT);
            falls.push(prev - m.level());
            prev = m.level();
        }
        let max = falls.iter().cloned().fold(0.0, f32::max);
        assert!(max <= DT / 2.0 + 1e-5, "falls {max} per frame, at most {}", DT / 2.0);
        assert!((max - DT / 2.0).abs() < 1e-4, "an idle meter drains at the full drain speed");
        assert!(m.level() < 0.05, "about empty 6 s later: {}", m.level());
    }

    #[test]
    fn one_strong_hit_does_not_reach_tier_two_or_even_one() {
        for power in [75.0, 90.0, 100.0] {
            let mut m = ActivityMeter::new(all_tiers());
            m.punch(power);
            let mut top = 0.0f32;
            for _ in 0..(6.0 / DT) as usize {
                m.advance(DT);
                top = top.max(m.level());
                assert!(m.tier() < 1, "power {power}: tier {} at level {}", m.tier(), m.level());
            }
            assert!(top < 0.15, "power {power}: one hit filled to {top}");
        }
        // even a burst of three full hits in a second stays below tier 2
        let mut m = ActivityMeter::new(all_tiers());
        let tiers = punching(&mut m, 100.0, 0.33, 1.0);
        let more = punching(&mut m, 0.0, 100.0, 0.0);
        assert!(tiers.iter().chain(&more).all(|&t| t < 2));
        for _ in 0..(5.0 / DT) as usize {
            m.advance(DT);
            assert!(m.tier() < 2);
        }
    }

    #[test]
    fn sustained_strong_punching_reaches_tier_three_in_about_sixteen_seconds() {
        let mut m = ActivityMeter::new(all_tiers());
        let tiers = punching(&mut m, 85.0, 0.5, 30.0);
        let (t1, t2, t3) = (first(&tiers, 1).unwrap(), first(&tiers, 2).unwrap(), first(&tiers, 3).unwrap());
        eprintln!("power 85 twice a second: tier 1 at {t1:.1} s, tier 2 at {t2:.1} s, tier 3 at {t3:.1} s");
        assert!((3.0..6.0).contains(&t1), "tier 1 at {t1}");
        assert!((8.0..13.0).contains(&t2), "tier 2 at {t2}");
        assert!((13.0..20.0).contains(&t3), "tier 3 at {t3}");
        assert_eq!(*tiers.last().unwrap(), 3, "and it stays there while the punching goes on");
        // medium punches as often stay in tier 1: the level never passes what the punching sustains
        let mut m = ActivityMeter::new(all_tiers());
        let tiers = punching(&mut m, 50.0, 0.5, 60.0);
        assert_eq!(tiers.iter().max(), Some(&1), "power 50 twice a second tops out at tier 1");
        // slow strong punches (one every 2 s) do not get far either
        let mut m = ActivityMeter::new(all_tiers());
        let tiers = punching(&mut m, 90.0, 2.0, 60.0);
        assert!(tiers.iter().all(|&t| t <= 1), "power 90 every 2 s: up to tier {:?}", tiers.iter().max());
    }

    #[test]
    fn idle_drains_to_tier_zero_within_a_few_seconds() {
        let mut m = ActivityMeter::new(all_tiers());
        punching(&mut m, 95.0, 0.4, 40.0);
        assert_eq!(m.tier(), 3);
        let mut t = 0.0;
        while m.tier() > 0 {
            m.advance(DT);
            t += DT;
            assert!(t < 4.0, "still tier {} after {t} s idle", m.tier());
        }
        eprintln!("idle: tier 0 after {t:.1} s");
        // the palette eases back to fire over FADE_SEC after the last tier change
        let mut back = 0.0;
        while m.palette() != [0.0, 0.0] {
            let before = m.palette();
            m.advance(DT);
            back += DT;
            let after = m.palette();
            assert!(before[0] + before[1] - (after[0] + after[1]) <= DT / FADE_SEC + 1e-5, "no hard cut");
            assert!(back <= FADE_SEC + DT, "palette still {:?} {back} s after tier 0", after);
        }
    }

    #[test]
    fn max_tier_caps_the_tier_and_its_effects() {
        for cap in 0..=3u32 {
            let mut m = ActivityMeter::new(MeterStyle { max_tier: cap, ..MeterStyle::default() });
            let tiers = punching(&mut m, 95.0, 0.4, 40.0);
            assert_eq!(tiers.iter().max(), Some(&cap), "max tier {cap}");
            assert!(m.level() > 0.9, "the level itself is not capped");
            let fx = m.punch(95.0);
            // the table, not the tier, picks the effects: the heat ring at any cap above 0
            assert_eq!(fx.len(), usize::from(cap > 0), "max tier {cap}");
            let p = m.palette();
            match cap {
                0 | 1 => assert_eq!(p, [0.0, 0.0], "fire"),
                2 => assert_eq!(p, [1.0, 0.0], "arcade"),
                _ => assert_eq!(p, [0.0, 1.0], "storm"),
            }
        }
        // lowering the cap live fades the palette back
        let mut m = ActivityMeter::new(all_tiers());
        punching(&mut m, 95.0, 0.4, 30.0);
        m.set_style(MeterStyle { max_tier: 1, ..m.style() });
        assert_eq!(m.tier(), 1);
        punching(&mut m, 95.0, 0.4, 1.2);
        assert_eq!(m.palette(), [0.0, 0.0]);
    }

    #[test]
    fn the_table_decides_the_effects_not_the_tier() {
        // the first strong punch of a fight, tier 0, adds the heat ring in the scene's colour (no 4 s of punching first)
        let mut m = ActivityMeter::new(MeterStyle::default());
        assert_eq!(m.tier(), 0);
        assert!(m.punch(30.0).is_empty(), "a jab adds nothing");
        assert!(m.punch(74.0).is_empty(), "below the ring's 75");
        let ring = m.punch(75.0);
        assert_eq!(ring.len(), 1);
        assert_eq!((ring[0].gain, ring[0].hue), (0.6, Some(crate::fight_table::SCENE_BASE_HUE)));
        // at tier 3 the storm and arcade rows stay off until the table switches them on
        let mut m = ActivityMeter::new(all_tiers());
        punching(&mut m, 95.0, 0.4, 30.0);
        assert_eq!(m.tier(), 3);
        assert_eq!(m.punch(95.0).len(), 1, "the one heat ring");
        assert!(m.table_mut().set("x_hail_on", 1.0) && m.table_mut().set("maxExtra", 2.0));
        assert_eq!(m.punch(95.0).len(), 2, "heat and hail");
        assert!(m.table_mut().set("x_heat_fTo", 0.5));
        assert!(m.full() > 0.5, "the dance is full after 30 s of punching ({})", m.full());
        assert_eq!(m.punch(95.0).len(), 1, "the ring is gated by the dance fill, hail is not");
    }

    /// Punch `power` every `every` s for `secs` s (first at t = 0); the background after each frame.
    fn backgrounds(m: &mut ActivityMeter, power: f32, every: f32, secs: f32) -> Vec<f32> {
        let (mut out, mut next, mut t) = (Vec::new(), 0.0f32, 0.0f32);
        while t < secs - 1e-6 {
            if every > 0.0 && t >= next - 1e-6 {
                m.punch(power);
                next += every;
            }
            m.advance(DT);
            out.push(m.background());
            t += DT;
        }
        out
    }

    #[test]
    fn moderate_punching_once_a_second_fills_the_whole_strip_in_about_three_seconds_and_keeps_it_full() {
        // Yarden 6.12: "when players are hitting and active, the dance fills the WHOLE strip"
        let mut m = ActivityMeter::new(MeterStyle::default());
        let bg = backgrounds(&mut m, 50.0, 1.0, 10.0);
        let full = bg.iter().position(|&b| b >= 0.999).map(|i| (i + 1) as f32 * DT).expect("never full");
        eprintln!("power 50 once a second: full strip at {full:.2} s");
        assert!((2.8..=3.3).contains(&full), "full at {full} s");
        assert!(bg[(full / DT) as usize..].iter().all(|&b| b >= 0.999), "stays full while the punching goes on");
        assert!(m.tier() <= 1 && m.level() < 0.3, "the tiers keep their own slow level ({}, tier {})", m.level(), m.tier());
        // eased: no frame moves it by more than 1.5 x the linear step (smoothstep's steepest slope)
        let step = bg.windows(2).map(|w| (w[1] - w[0]).abs()).fold(bg[0], f32::max);
        assert!(step <= 1.5 * DT / 3.0 + 1e-4, "largest frame step {step}");
        // slightly late punches (1.2 s apart, setTimeout jitter) still fill it
        let mut m = ActivityMeter::new(MeterStyle::default());
        assert!(*backgrounds(&mut m, 30.0, 1.2, 6.0).last().unwrap() >= 0.999, "power 30 every 1.2 s");
        // below power 30 it does not count
        let mut m = ActivityMeter::new(MeterStyle::default());
        assert!(backgrounds(&mut m, 29.0, 0.5, 6.0).iter().all(|&b| b == 0.0), "power 29 lights nothing");
        // max tier 0: nothing at all
        let mut m = ActivityMeter::new(MeterStyle { max_tier: 0, ..MeterStyle::default() });
        assert!(backgrounds(&mut m, 90.0, 0.5, 6.0).iter().all(|&b| b == 0.0), "max tier 0 = no background");
    }

    #[test]
    fn the_dance_rests_at_eighty_percent_at_a_full_meter_and_may_peak_to_the_whole_strip() {
        // Yarden 9.12: "never fill the bar all the way with the dancing lights ... at most 80% or so; momentarily full is fine"
        let t: std::collections::HashMap<&str, f32> = beat_targets(0.6).into_iter().collect();
        for k in ["floor", "danceFightLo", "danceFightLoPunch"] {
            assert_eq!(t[k], 0.8, "{k}: the resting height");
        }
        assert_eq!(t["danceFightHi"], 1.0, "the dance mode's beat peak is still the whole strip");
        assert!(t["floor"] + t["reach"] + t["boostReach"] >= 1.0, "the wave modes' beats and kicks still reach the top");
        assert_eq!(t["liftKnee"], LIFT_KNEE, "only the part of a hit above the knee lifts the wave glow off its rest height");
        assert!((1.0 - t["liftKnee"]) * (t["reach"] + t["boostReach"]) * 1.0 >= 1.0 - t["floor"], "a full-strength hit in an ordinary (x1) column still reaches the top");
        assert_eq!(t["danceFightDim"], 1.0);
        assert_eq!(t["pump"], 1.0);
    }

    #[test]
    fn the_full_strip_drains_smoothly_over_about_four_seconds_after_the_last_punch() {
        for (drain, want) in [(4.0f32, 4.0f32), (8.0, 8.0)] {
            let mut m = ActivityMeter::new(MeterStyle { full_drain_sec: drain, ..MeterStyle::default() });
            backgrounds(&mut m, 50.0, 1.0, 6.0); // last punch at t = 5
            // 1 s after the last punch (6.0): still full, it holds over the gap of punching once a second
            assert!(m.background() >= 0.999);
            let bg = backgrounds(&mut m, 0.0, 0.0, drain + 1.0);
            let empty = bg.iter().position(|&b| b == 0.0).map(|i| (i + 1) as f32 * DT + 1.0).expect("never empty");
            eprintln!("drain {drain}: empty {empty:.2} s after the last punch");
            assert!((empty - want).abs() <= 0.1, "empty {empty} s after the last punch, expected {want}");
            // monotone and eased: no rise, no step above smoothstep's 1.5 x the linear fall
            let fall = 1.0 / (drain - FULL_HOLD_SEC);
            for w in bg.windows(2) {
                assert!(w[1] <= w[0] && w[0] - w[1] <= 1.5 * fall * DT + 1e-4, "{} -> {}", w[0], w[1]);
            }
            // half way through the fall it is half (smoothstep is symmetric): not a cut at either end
            let mid = bg[((1.25 + (drain - 1.25) / 2.0 - 1.0) / DT) as usize];
            assert!((mid - 0.5).abs() < 0.05, "half way {mid}");
        }
    }

    #[test]
    fn palette_mix_is_exact_at_the_ends_and_continuous_between() {
        let own = Palette { base: [1.0, 0.2, 0.1], strong: [1.0, 0.15, 0.85] };
        assert_eq!(mix_palette(own, [0.0, 0.0]), own);
        assert_eq!(mix_palette(own, [1.0, 0.0]).base, ARCADE.base);
        assert_eq!(mix_palette(own, [0.0, 1.0]).strong, STORM.strong);
        let half = mix_palette(own, [0.5, 0.0]).base;
        for c in 0..3 {
            assert!((half[c] - (own.base[c] + ARCADE.base[c]) / 2.0).abs() < 1e-6);
        }
        // the palettes stay out of the teal band reserved for shouts
        for p in [ARCADE, STORM] {
            for c in [p.base, p.strong] {
                let (mx, mn) = (c[0].max(c[1]).max(c[2]), c[0].min(c[1]).min(c[2]));
                let d = mx - mn;
                let h = 60.0 * if mx == c[0] { ((c[1] - c[2]) / d).rem_euclid(6.0) } else if mx == c[1] { (c[2] - c[0]) / d + 2.0 } else { (c[0] - c[1]) / d + 4.0 };
                assert!(!(150.0..=200.0).contains(&h), "{c:?} has hue {h}");
            }
        }
    }
}
