//! Turns the arena's discrete events into the continuous [`Inputs`] a scene renders from.
use crate::math::DetMath;
use super::layer::{FxLevels, Inputs, Punch};
use crate::presets::accent::{Accent, AccentCall};

/// How long a single shout event keeps the live level up (exponential time constant, seconds).
const SHOUT_DECAY_TAU: f32 = 0.35;
/// A `ShoutLevel` is held this long, seconds (events come at ~30 Hz); if none arrives (audio
/// stalled, a lost packet burst) the level then fades with `SHOUT_LEVEL_STALE_TAU` instead of sticking.
const SHOUT_LEVEL_HOLD: f32 = 0.15;
const SHOUT_LEVEL_STALE_TAU: f32 = 0.1;
/// How fast punch activity ("rage") fades, seconds, and how much a full-power punch adds.
const RAGE_DECAY_TAU: f32 = 4.0;
const RAGE_PER_FULL_PUNCH: f32 = 0.35;
/// Punches queued in one frame beyond this are dropped (a stalled loop must not flood).
const MAX_PENDING_PUNCHES: usize = 16;

/// The scoring numbers that turn a shout's dB into its multiplier (`ArenaConfig.shout_strong_*`): 1x up to `ref_db` above
/// the noise floor, linear up to `max_mult` at `full_db`. The one formula behind the points (brain `scoring::shout_modifier`)
/// and the flying white head of the SHOUT look.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct ShoutScoring {
    pub ref_db: f32,
    pub full_db: f32,
    pub max_mult: f32,
}

impl Default for ShoutScoring {
    /// The arena defaults: 30 dB -> 1x, 65 dB -> 2x.
    fn default() -> Self {
        ShoutScoring { ref_db: 30.0, full_db: 65.0, max_mult: 2.0 }
    }
}

impl ShoutScoring {
    /// Multiplier 1..`max_mult` of a shout `db_above_floor` dB over the noise floor.
    pub fn modifier(&self, db_above_floor: f32) -> f32 {
        let span = (self.full_db - self.ref_db).max(0.01);
        let t = ((db_above_floor - self.ref_db) / span).clamp(0.0, 1.0);
        let t = if t.is_finite() { t } else { 0.0 };
        1.0 + t * (self.max_mult.max(1.0) - 1.0)
    }
}

/// Event-fed state behind [`Inputs`]. Not shared: the render loop owns one, drains the event
/// bus into it with `on_*` and calls [`LiveInputs::frame`] once per frame.
#[derive(Clone, Debug, Default)]
pub struct LiveInputs {
    energy: f32,
    shout: f32,
    shout_level: f32,
    /// Multiplier of the last `ShoutLevel`'s dB (1 when none is current).
    shout_mult: f32,
    shout_scoring: ShoutScoring,
    /// Seconds since the last `ShoutLevel` event.
    shout_level_age: f32,
    rage: f32,
    next_punch_id: u64,
    pending: Vec<Punch>,
    burst: u64,
    burst_k: f32,
    fx: Option<FxLevels>,
    next_accent_id: u64,
    accents: Vec<AccentCall>,
    /// Distance (ms) to the nearest beat the host measured for the punch it is about to report ([`Self::beat_for_next_punch`]).
    next_beat_ms: Option<f32>,
}

impl LiveInputs {
    /// `EnergyChanged { energy, max_energy }` (arena points, the dashboard shows 0..100).
    /// Normalised to 0..1 against the event's own max, so it follows tuned thresholds.
    pub fn on_energy(&mut self, energy: f32, max_energy: f32) {
        self.energy = if max_energy > 0.0 && energy.is_finite() {
            (energy / max_energy).clamp(0.0, 1.0)
        } else {
            0.0
        };
    }

    /// `ShoutDetected { intensity }` (0.25..1 from the detector). A shout is an event, not a
    /// level, so it sets a level that [`Self::frame`] then decays; a louder one wins, a quieter
    /// one does not cut a louder one short.
    pub fn on_shout(&mut self, intensity: f32) {
        if intensity.is_finite() {
            self.shout = self.shout.max(intensity.clamp(0.0, 1.0));
        }
    }

    /// The scoring numbers behind the shout multiplier (`arena.shout_strong_*`); the arena defaults until set.
    pub fn set_shout_scoring(&mut self, s: ShoutScoring) {
        self.shout_scoring = s;
    }

    /// `ShoutLevel { level, db_above_floor }` (level 0..1): the live meter level and its dB. Replaces the previous value (the
    /// producer already smooths it) and is handed to the next frame as is: no extra buffering. The dB becomes the scoring's
    /// shout multiplier (the same formula as the points), which lifts the SHOUT look's white head.
    pub fn on_shout_level(&mut self, level: f32, db_above_floor: f32) {
        if level.is_finite() {
            self.shout_level = level.clamp(0.0, 1.0);
            self.shout_level_age = 0.0;
            self.shout_mult = self.shout_scoring.modifier(db_above_floor);
        }
    }

    /// `PunchDetected { power }` (0..100). Delivered once, in the next [`Self::frame`].
    pub fn on_punch(&mut self, power: f32) {
        let beat_ms = self.next_beat_ms.take(); // used up by this punch, dropped or not
        if !power.is_finite() {
            return;
        }
        let power = power.clamp(0.0, 100.0);
        self.next_punch_id += 1;
        if self.pending.len() < MAX_PENDING_PUNCHES {
            self.pending.push(Punch { beat_ms, ..Punch::new(power, self.next_punch_id) });
        }
        self.rage = (self.rage + power / 100.0 * RAGE_PER_FULL_PUNCH).min(1.0);
    }

    /// The distance in ms from now to the nearest beat of the song that is playing, for the NEXT punch reported (Punch v2's "on the
    /// beat", `led.punch_fx.v2_beat_win`). Used up by that punch; a negative or non-finite value, or never calling it, means no song /
    /// unknown (the punch is never "on the beat").
    pub fn beat_for_next_punch(&mut self, ms: f32) {
        self.next_beat_ms = (ms.is_finite() && ms >= 0.0).then_some(ms);
    }

    /// `PunchScored { intensity, strong, timing, fall_sec }`: the scoring has decided whether the punch is strong
    /// and whether it hit the timing window; the intensity is its awarded share 0..100.
    pub fn on_punch_scored(&mut self, intensity: f32, strong: bool, timed: bool, fall_sec: f32) {
        if !intensity.is_finite() {
            return;
        }
        self.on_punch(intensity);
        if let Some(p) = self.pending.last_mut().filter(|p| p.id == self.next_punch_id) {
            p.strong = strong;
            p.timed = timed;
            p.fall_sec = if fall_sec.is_finite() { fall_sec.max(0.0) } else { 0.0 };
        }
    }

    /// A scored punch below the strong tier with its festivity 0..1 (`Punch::festive`; the simulator's `festive_from_power` ramp).
    pub fn on_punch_festive(&mut self, intensity: f32, festive: f32, timed: bool, fall_sec: f32) {
        if !intensity.is_finite() {
            return;
        }
        self.on_punch_scored(intensity, false, timed, fall_sec);
        if let Some(p) = self.pending.last_mut().filter(|p| p.id == self.next_punch_id) {
            p.festive = if festive.is_finite() { festive.clamp(0.0, 1.0) } else { 0.0 };
        }
    }

    /// An explosion: the fight starts, or the FIGHT bar filled. `strength` 0..2.
    pub fn on_burst(&mut self, strength: f32) {
        self.burst += 1;
        self.burst_k = if strength.is_finite() { strength.clamp(0.0, 2.0) } else { 1.0 };
    }

    /// An accent (`presets::accent`): `power` 0..100 sizes it, `gain` 0..2 is its strength. Drawn once, from the next
    /// frame; right after a punch it waits for the top of that punch's rise.
    pub fn on_accent(&mut self, fx: Accent, power: f32, gain: f32) {
        self.on_accent_hue(fx, power, gain, None);
    }

    /// [`Self::on_accent`] in a given hue (degrees) instead of the preset's own.
    pub fn on_accent_hue(&mut self, fx: Accent, power: f32, gain: f32, hue: Option<f32>) {
        if !power.is_finite() || !gain.is_finite() {
            return;
        }
        self.next_accent_id += 1;
        if self.accents.len() < MAX_PENDING_PUNCHES {
            self.accents.push(AccentCall { id: self.next_accent_id, fx, power: power.clamp(0.0, 100.0), gain: gain.clamp(0.0, 2.0), hue: hue.filter(|h| h.is_finite()) });
        }
    }

    /// Punches waiting for the next [`Self::frame`] (the activity meter reads them before they go out).
    pub fn pending_punches(&self) -> &[Punch] {
        &self.pending
    }

    /// How strongly each FIGHT stage effect shows (default all 1).
    pub fn set_fx_levels(&mut self, fx: FxLevels) {
        self.fx = Some(fx);
    }

    /// Inputs for the next frame, `dt` seconds after the previous one.
    pub fn frame(&mut self, dt: f32) -> Inputs {
        let out = Inputs {
            energy: self.energy,
            shout: self.shout,
            shout_level: self.shout_level,
            shout_mult: self.shout_mult.max(1.0),
            shout_max_mult: self.shout_scoring.max_mult.max(1.0),
            rage: self.rage,
            punches: std::mem::take(&mut self.pending),
            burst: self.burst,
            burst_k: self.burst_k,
            fx: self.fx.unwrap_or(FxLevels::ON),
            accents: std::mem::take(&mut self.accents),
            palette: [0.0; 2],
        };
        self.rage *= (-dt.max(0.0) / RAGE_DECAY_TAU).exp_d();
        if self.rage < 0.003 {
            self.rage = 0.0;
        }
        self.shout_level_age += dt.max(0.0);
        if self.shout_level_age > SHOUT_LEVEL_HOLD {
            self.shout_mult = 1.0; // no current event: not a shout any more (the level itself fades below)
            self.shout_level *= (-dt.max(0.0) / SHOUT_LEVEL_STALE_TAU).exp_d();
            if self.shout_level < 0.003 {
                self.shout_level = 0.0;
            }
        }
        self.shout *= (-dt.max(0.0) / SHOUT_DECAY_TAU).exp_d();
        if self.shout < 0.003 {
            self.shout = 0.0;
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn energy_is_normalised_by_the_events_max_and_clamped() {
        let mut i = LiveInputs::default();
        i.on_energy(50.0, 100.0);
        assert_eq!(i.frame(0.033).energy, 0.5);
        i.on_energy(30.0, 60.0);
        assert_eq!(i.frame(0.033).energy, 0.5, "follows a tuned threshold");
        i.on_energy(150.0, 100.0);
        assert_eq!(i.frame(0.033).energy, 1.0);
        i.on_energy(-5.0, 100.0);
        assert_eq!(i.frame(0.033).energy, 0.0);
        i.on_energy(10.0, 0.0);
        assert_eq!(
            i.frame(0.033).energy,
            0.0,
            "zero max does not divide by zero"
        );
        i.on_energy(f32::NAN, 100.0);
        assert_eq!(i.frame(0.033).energy, 0.0);
    }

    #[test]
    fn one_shout_gives_a_short_decaying_glow() {
        let mut i = LiveInputs::default();
        i.on_shout(0.8);
        let first = i.frame(1.0 / 30.0).shout;
        assert_eq!(first, 0.8, "attack is immediate");
        let mut prev = first;
        let mut t = 0.0;
        while t < 2.0 {
            let s = i.frame(1.0 / 30.0).shout;
            assert!(s <= prev);
            prev = s;
            t += 1.0 / 30.0;
        }
        assert_eq!(prev, 0.0, "gone after 2 s");
    }

    #[test]
    fn quieter_shout_does_not_cut_a_louder_one_and_dt_is_real_time() {
        let mut i = LiveInputs::default();
        i.on_shout(0.9);
        i.on_shout(0.3);
        assert_eq!(i.frame(0.35).shout, 0.9);
        // after one time constant the level is 1/e of the original
        let s = i.frame(0.0).shout;
        assert!((s - 0.9 / std::f32::consts::E).abs() < 1e-4, "{s}");
        // a long frame decays more than a short one
        let (mut a, mut b) = (LiveInputs::default(), LiveInputs::default());
        a.on_shout(1.0);
        b.on_shout(1.0);
        a.frame(0.5);
        b.frame(0.01);
        assert!(a.frame(0.0).shout < b.frame(0.0).shout);
    }

    #[test]
    fn shout_level_passes_through_unbuffered_and_fades_when_events_stop() {
        let mut i = LiveInputs::default();
        i.on_shout_level(0.7, 0.0);
        assert_eq!(i.frame(1.0 / 30.0).shout_level, 0.7, "next frame sees it, undelayed");
        i.on_shout_level(0.2, 0.0);
        assert_eq!(i.frame(1.0 / 30.0).shout_level, 0.2, "drops at once, no input-side release");
        // 30 Hz events keep it alive indefinitely
        for _ in 0..90 {
            i.on_shout_level(0.5, 0.0);
            assert_eq!(i.frame(1.0 / 30.0).shout_level, 0.5);
        }
        // events stop: held ~150 ms, then gone within a second
        let mut last = 1.0;
        for _ in 0..40 {
            last = i.frame(1.0 / 30.0).shout_level;
        }
        assert_eq!(last, 0.0);
        i.on_shout_level(f32::NAN, 0.0);
        i.on_shout_level(4.0, 0.0);
        assert_eq!(i.frame(0.0).shout_level, 1.0, "clamped");
    }

    #[test]
    fn punches_are_delivered_once_with_increasing_ids_and_raise_rage() {
        let mut i = LiveInputs::default();
        i.on_punch(30.0);
        i.on_punch(90.0);
        let f = i.frame(1.0 / 30.0);
        assert_eq!(f.punches.len(), 2);
        assert!(f.punches[1].id > f.punches[0].id);
        assert_eq!(f.punches[1].power, 90.0);
        assert!(f.rage > 0.3);
        assert!(i.frame(1.0 / 30.0).punches.is_empty(), "not repeated");
        i.on_punch(120.0);
        assert_eq!(i.frame(0.0).punches[0].power, 100.0, "clamped");
        for _ in 0..1200 {
            i.frame(1.0 / 30.0);
        }
        assert_eq!(i.frame(0.0).rage, 0.0, "rage decays away");
        i.on_punch(f32::NAN);
        assert!(i.frame(0.0).punches.is_empty());
    }

    #[test]
    fn shout_scoring_maps_db_to_the_points_multiplier() {
        let s = ShoutScoring::default();
        for (db, m) in [(-5.0, 1.0), (0.0, 1.0), (30.0, 1.0), (47.5, 1.5), (65.0, 2.0), (90.0, 2.0)] {
            assert!((s.modifier(db) - m).abs() < 1e-6, "{db} dB -> {}", s.modifier(db));
        }
        assert_eq!(s.modifier(f32::NAN), 1.0);
        assert_eq!(ShoutScoring { max_mult: 3.0, ..s }.modifier(65.0), 3.0);
        assert_eq!(ShoutScoring { max_mult: 0.5, ..s }.modifier(65.0), 1.0, "a max below 1 is no bonus");
    }

    #[test]
    fn shout_level_db_gives_a_multiplier_that_ends_with_the_events() {
        let mut i = LiveInputs::default();
        assert_eq!((i.frame(0.033).shout_mult, i.frame(0.033).shout_max_mult), (1.0, 2.0));
        i.on_shout_level(0.9, 65.0);
        assert_eq!(i.frame(0.033).shout_mult, 2.0);
        i.on_shout_level(0.5, 47.5);
        assert_eq!(i.frame(0.033).shout_mult, 1.5);
        i.set_shout_scoring(ShoutScoring { ref_db: 20.0, full_db: 40.0, max_mult: 4.0 });
        i.on_shout_level(0.5, 30.0);
        let f = i.frame(0.033);
        assert_eq!((f.shout_mult, f.shout_max_mult), (2.5, 4.0));
        for _ in 0..10 {
            i.frame(0.033);
        }
        assert_eq!(i.frame(0.033).shout_mult, 1.0, "no current ShoutLevel: a normal shout, not a stuck loud one");
    }
}
