//! Beat layer (card 930): the lower lights of every column pump with the music's beat, and
//! punches make that dance bigger. A port of the simulator's `BeatLayer.apply()`
//! (`simulator/web/js/beatlayer.js`), `applyWave` path: beat dances 1 (as is), 2 (stronger) and
//! 3 (subtler), drum hits 0 (off), 1 (kick and snare on every column) and 2 (instruments: one per
//! column), and the riff lead (guitar hits pulse instead of the beat grid, the guitar's stops dim
//! the layer), and drums 3 (dance: whole columns on and off in phrase-long patterns, [`dance`]; in FIGHT
//! they pump with the beat and the punches, `punchReach` in the sim). Not ported: beat dances 4-6 (flash, mix, smooth).
//!
//! Rules (same as the sim):
//! - Only ADDS light on top of the FIGHT frame, so it never dims or hides a punch effect.
//! - A glow in the lower part of each column pumps on every beat, inner and outer columns taking
//!   turns, plus a short band that runs up from the floor.
//! - A punch raises `boost`; the pump gets brighter and taller while it decays (~1.4 s).
//! - Beat times are an offline grid (`music/beats.json`, seconds in the file) matched against the
//!   music's play position. No music or no grid = the layer draws nothing.
//! - Colour: the hue of the column's own lower lights (slow average), so it fits every preset.
//!
//! Maths in f64 like the JS original. Brain-only (not in the `led` crate, so the sim's wasm build
//! is unchanged); the sim keeps its JS original, and `tests.rs` checks the two agree.
//! Frame-wide state (beats and drum hits crossed, pump, bands, boost, riff gate, frame number)
//! advances once per frame in [`BeatLayer::begin_frame`]; [`BeatLayer::draw_column`] then draws
//! each column. [`BeatLayer::set_gain`] scales the light the layer adds (the sim's `scaleLayer`).
use std::sync::Arc;

/// The sim's style keys the wave path (beat dances 1-3, drums 0-2) and the riff gate read.
#[derive(Clone, Debug, PartialEq)]
pub struct BeatStyle {
    /// Share of the column the lower lights cover at rest.
    pub floor: f64,
    /// Extra height on a full beat.
    pub reach: f64,
    /// Extra height on a full beat at full boost.
    pub boost_reach: f64,
    /// The glow's height only follows a hit's strength above this (0 = all of it; the activity meter raises it).
    pub lift_knee: f64,
    /// Light between beats.
    pub rest: f64,
    /// Brightness of a full beat.
    pub pump: f64,
    /// Pump x (1 + boost_gain x boost).
    pub boost_gain: f64,
    /// Soft top edge (share of the column).
    pub edge: f64,
    /// Width of the rising band.
    pub band: f64,
    /// Seconds a band lives (scaled by boost up to x1.6).
    pub band_life: f64,
    /// The columns whose turn it is not get this share of the beat.
    pub other_side: f64,
    pub boost_max: f64,
    /// Seconds.
    pub boost_tau: f64,
    /// Seconds; the colour follows the lower lights this slowly.
    pub tint_tau: f64,
    /// Ember, when the lower lights are too dark to read a colour.
    pub fallback: [f64; 3],
    /// Seconds the speaker plays behind the music position (Bluetooth ~0.15-0.25).
    pub latency: f64,
    /// Weaker drum hits (0..1 per track) are skipped.
    pub drum_min: f64,
    /// Brightness of a full kick flash.
    pub kick: f64,
    /// Height of a full kick flash (share of the column), +50% at full boost.
    pub kick_h: f64,
    /// Seconds.
    pub kick_tau: f64,
    /// Brightness of a full snare streak.
    pub snare: f64,
    /// Streak speed, columns per second.
    pub snare_rise: f64,
    /// Seconds.
    pub snare_life: f64,
    /// Drum hits mix this much white into the colour.
    pub white: f64,
    /// Instruments mode: the shared beat pump x this.
    pub zone_beat: f64,
    /// Instruments mode: share of the frame's own colour in an instrument's colour.
    pub zone_tint: f64,
    /// A kick at least this strong on an accented beat lights every column.
    pub unison: f64,
    /// Seconds, at most one all-together moment per this.
    pub unison_gap: f64,
    /// ... on a beat with at least this accent.
    pub unison_accent: f64,
    pub hat: f64,
    pub hat_tau: f64,
    pub mel: f64,
    pub mel_tau: f64,
    pub zone_kick_tau: f64,
    pub zone_snare_tau: f64,
    /// Riff lead: share of the layer's light left while the guitar is silent.
    pub riff_gate: f64,
    /// Guitar loudness at or under this = the gate at `riff_gate`.
    pub riff_off: f64,
    /// Guitar loudness from this = the gate fully open.
    pub riff_on: f64,
    /// Seconds.
    pub riff_attack: f64,
    /// Seconds.
    pub riff_release: f64,
    /// A riff hit at least this strong is the riff coming back: every column lights.
    pub riff_back: f64,
    /// Seconds, at most one all-columns riff return per this.
    pub riff_back_gap: f64,
    /// Seconds: drum hits further than this from a riff hit are dropped.
    pub riff_near: f64,
    /// Dance mode (drums = 3): brightness of a lit column.
    pub dance_level: f64,
    /// A column fades over this share of a step after it turns off.
    pub dance_decay: f64,
    /// Energy below = calm patterns, above `dance_loud` = loud ones.
    pub dance_calm: f64,
    pub dance_loud: f64,
    /// Beats: the pattern also changes every 4 bars inside a section.
    pub dance_phrase: f64,
    /// Energy rise over two bars that counts as a drop.
    pub dance_drop: f64,
    /// A snare lights the dark columns this much.
    pub dance_snare: f64,
    /// Hi-hat sparkle on lit columns.
    pub dance_hat: f64,
    /// A kick adds this to the lit columns.
    pub dance_kick: f64,
    /// Column height at zero energy (share), full height at energy 1.
    pub dance_low: f64,
    /// FIGHT: strip share the lit columns fall back to between beats (no punch) ...
    pub dance_fight_lo: f64,
    /// ... and jump to on a full beat (no punch); at boost 1 the floor is `dance_fight_lo_punch` and the peak the full
    /// dance height.
    pub dance_fight_hi: f64,
    pub dance_fight_lo_punch: f64,
    /// The beat pump falls with this share of the beat period (time constant).
    pub dance_fight_fall: f64,
    /// Brightness between punches, full at boost 1.
    pub dance_fight_dim: f64,
    /// Brightness between beats, x this (full on the beat).
    pub dance_fight_beat_dim: f64,
    /// FIGHT: the lowest level a column has, also where the pattern leaves it dark (0 = the pattern's own; the activity
    /// meter raises it toward `led.fullstrip_min_lit` so a full strip has no dark columns).
    pub dance_fight_bed: f64,
}

impl Default for BeatStyle {
    fn default() -> Self {
        BeatStyle {
            floor: 0.16,
            reach: 0.12,
            boost_reach: 0.30,
            lift_knee: 0.0,
            rest: 0.06,
            pump: 0.55,
            boost_gain: 0.9,
            edge: 0.05,
            band: 0.035,
            band_life: 0.45,
            other_side: 0.5,
            boost_max: 1.6,
            boost_tau: 1.4,
            tint_tau: 1.5,
            fallback: [1.0, 0.32, 0.06],
            latency: 0.0,
            drum_min: 0.45,
            kick: 0.9,
            kick_h: 0.24,
            kick_tau: 0.085,
            snare: 0.8,
            snare_rise: 2.4,
            snare_life: 0.2,
            white: 0.35,
            zone_beat: 0.3,
            zone_tint: 0.25,
            unison: 0.7,
            unison_gap: 1.5,
            unison_accent: 0.4,
            hat: 0.75,
            hat_tau: 0.06,
            mel: 0.7,
            mel_tau: 0.22,
            zone_kick_tau: 0.11,
            zone_snare_tau: 0.14,
            riff_gate: 0.2,
            riff_off: 0.1,
            riff_on: 0.3,
            riff_attack: 0.015,
            riff_release: 0.05,
            riff_back: 0.97,
            riff_back_gap: 0.8,
            riff_near: 0.07,
            dance_level: 0.85,
            dance_decay: 0.45,
            dance_calm: 0.35,
            dance_loud: 0.7,
            dance_phrase: 16.0,
            dance_drop: 0.35,
            dance_snare: 0.45,
            dance_hat: 0.5,
            dance_kick: 0.25,
            dance_low: 0.55,
            dance_fight_lo: 0.12,
            dance_fight_hi: 0.42,
            dance_fight_lo_punch: 0.3,
            dance_fight_fall: 0.33,
            dance_fight_dim: 0.7,
            dance_fight_beat_dim: 0.5,
            dance_fight_bed: 0.0,
        }
    }
}

impl BeatStyle {
    /// The sim's `beat_dance` tunable: 1 = as is, 2 = stronger, 3 = subtler. Others (flash, mix,
    /// smooth, off) are not ported: `None`, the caller logs and falls back to 2.
    pub fn variant(beat_dance: u8) -> Option<BeatStyle> {
        let d = BeatStyle::default();
        match beat_dance {
            1 => Some(d),
            2 => Some(BeatStyle { floor: 0.22, reach: 0.18, boost_reach: 0.45, rest: 0.08, pump: 0.85, boost_gain: 1.2, ..d }),
            3 => Some(BeatStyle { floor: 0.12, reach: 0.07, boost_reach: 0.18, rest: 0.04, pump: 0.32, boost_gain: 0.6, ..d }),
            _ => None,
        }
    }
}

/// Hit times (seconds in the file) with strengths 0..1.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct HitList {
    pub t: Vec<f64>,
    /// Per hit; a missing entry counts as 0.6 (as in the sim).
    pub a: Vec<f64>,
}

impl HitList {
    fn strength(&self, i: usize) -> f64 {
        self.a.get(i).copied().unwrap_or(0.6)
    }
}

/// One track's beat grid: beat times (seconds in the file), their accents (0..1), the drum hits
/// and the riff lead.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct BeatGrid {
    pub beats: Vec<f64>,
    /// Per beat; missing entries count as 0.6 (as in the sim).
    pub accent: Vec<f64>,
    pub kick: HitList,
    pub snare: HitList,
    pub hat: HitList,
    pub mel: HitList,
    /// Guitar hits (riff lead tracks).
    pub riff: HitList,
    /// Guitar loudness 0..1, one entry per 40 ms from the file start.
    pub gtr: Vec<f64>,
    /// `Some("riff")`: the guitar hits are the pulse.
    pub lead: Option<String>,
    /// Dance mode: loudness 0..1 per beat (missing = 0.6 everywhere).
    pub energy: Vec<f64>,
    /// Dance mode: index of the first downbeat (the bar grid's phase).
    pub bar: f64,
    /// Dance mode: section start times, seconds (none = one section from the first beat).
    pub sections: Vec<f64>,
}

/// The instruments of instruments mode (drums = 2); column `c` plays `ZONES[c % 4]`.
#[derive(Clone, Copy, Debug, PartialEq)]
enum Instrument {
    Kick,
    Snare,
    Mel,
    Hat,
}

const ZONES: [Instrument; 4] = [Instrument::Kick, Instrument::Snare, Instrument::Mel, Instrument::Hat];

fn zone_color(k: Instrument) -> [f64; 3] {
    match k {
        Instrument::Kick => [1.0, 0.3, 0.05],
        Instrument::Snare => [0.35, 0.8, 1.0],
        Instrument::Mel => [0.75, 0.3, 1.0],
        Instrument::Hat => [1.0, 0.82, 0.3],
    }
}

fn zone_of(c: usize) -> Instrument {
    ZONES[c % ZONES.len()]
}

/// Who a band is for.
#[derive(Clone, Copy, Debug)]
enum Share {
    /// A beat band: the inner (or outer) columns lead.
    Side(bool),
    /// Every column.
    All,
    /// Only the columns of one instrument.
    Zone(Instrument),
}

#[derive(Clone, Debug)]
struct Band {
    age: f64,
    amp: f64,
    life: f64,
    share: Share,
}

#[derive(Clone, Debug)]
struct Streak {
    age: f64,
    a: f64,
    side: i32,
    zone: bool,
}

/// A drum hit crossed this frame.
struct Hit {
    kind: Instrument,
    a: f64,
    raw: f64,
    n: usize,
    t: f64,
}

/// Is column `c` of `k` one of the inner (nearest the bag) columns?
fn is_inner(c: usize, k: usize) -> bool {
    (c as f64 - (k as f64 - 1.0) / 2.0).abs() <= k as f64 / 4.0
}

/// Index of the first time in `list` after `t`.
fn seek(list: &[f64], t: f64) -> usize {
    list.partition_point(|&b| b <= t)
}

pub struct BeatLayer {
    s: BeatStyle,
    grid: Option<Arc<BeatGrid>>,
    /// The grid has `lead == "riff"` with riff hits.
    lead: bool,
    drums: u8,
    gain: f64,
    idx: usize,
    last_t: Option<f64>,
    /// Pump per column.
    kick: Vec<f64>,
    bands: Vec<Band>,
    boost: f64,
    tau: Option<f64>,
    tint: Vec<[f64; 3]>,
    /// Drum hits: next hit per instrument (`ZONES` order), own clock, strongest recent.
    cur: [usize; 4],
    hit_t: Option<f64>,
    thump: f64,
    zthump: f64,
    streaks: Vec<Streak>,
    ze: Vec<f64>,
    last_unison: f64,
    frame_no: u64,
    /// Riff gate (1 = open) and whether this frame applies it.
    gate: f64,
    gated: bool,
    /// This frame: music position (latency applied), dt and column count.
    t: Option<f64>,
    dt: f64,
    k: usize,
    /// Dance mode (drums = 3): FIGHT (punches drive its reach) and its state.
    punch_reach: bool,
    dz: dance::Dance,
    /// Punch v2's dance lift last frame ([`BeatLayer::set_v2_dance`]).
    v2_lift: f64,
}

impl BeatLayer {
    pub fn new(style: BeatStyle) -> Self {
        BeatLayer {
            s: style,
            grid: None,
            lead: false,
            drums: 0,
            gain: 1.0,
            idx: 0,
            last_t: None,
            kick: Vec::new(),
            bands: Vec::new(),
            boost: 0.0,
            tau: None,
            tint: Vec::new(),
            cur: [0; 4],
            hit_t: None,
            thump: 0.0,
            zthump: 0.0,
            streaks: Vec::new(),
            ze: Vec::new(),
            last_unison: -1e9,
            frame_no: 0,
            gate: 1.0,
            gated: false,
            t: None,
            dt: 0.0,
            k: 0,
            punch_reach: false,
            dz: dance::Dance::default(),
            v2_lift: 0.0,
        }
    }

    /// FIGHT: the dance mode's lit columns pump with the beat and the punches drive their reach and brightness
    /// (the sim's `punchReach`, set by brainleds in FIGHT). Off = the full fixed height (the sim's jukebox).
    pub fn set_punch_reach(&mut self, on: bool) {
        self.punch_reach = on;
    }

    /// The playing track's grid (`None` or an empty grid = draw nothing). Resets the dance.
    pub fn set_track(&mut self, grid: Option<Arc<BeatGrid>>) {
        self.grid = grid.filter(|g| !g.beats.is_empty());
        self.lead = self.grid.as_ref().is_some_and(|g| g.lead.as_deref() == Some("riff") && !g.riff.t.is_empty());
        self.gate = 1.0;
        self.idx = 0;
        self.last_t = None;
        self.bands.clear();
        self.kick.fill(0.0);
        self.thump = 0.0;
        self.zthump = 0.0;
        self.streaks.clear();
        self.ze.fill(0.0);
        self.last_unison = -1e9;
        self.hit_t = None;
        self.dz = dance::Dance::default();
    }

    /// Drum hits: 0 off, 1 kick and snare on every column, 2 instruments (one per column), 3 dance (whole columns
    /// on and off in patterns). Others: the layer behaves as 0 and this returns false so the caller logs it.
    pub fn set_drums(&mut self, drums: u8) -> bool {
        let (d, ok) = if drums <= 3 { (drums, true) } else { (0, false) };
        if d != self.drums {
            self.drums = d;
            self.hit_t = None;
            self.thump = 0.0;
            self.zthump = 0.0;
            self.streaks.clear();
            self.bands.clear();
            self.ze.fill(0.0);
        }
        ok
    }

    /// Scale the light the layer adds from now on (the sim's `scaleLayer`: `before + (after -
    /// before) x g`, clamped 0..1). 1 = as drawn; the brain ducks the layer while a punch plays.
    pub fn set_gain(&mut self, gain: f64) {
        self.gain = gain.max(0.0);
    }

    /// The FIGHT activity meter (docs/GAME.md "Activity meter"): the dance grows into the background by `level` 0..1 (its
    /// style fields move toward `targets`, `meter::beat_targets`, from `base`, the style it was built with), its fallback colour is
    /// `fallback` and the punch boost is at least `meter::beat_lift(level)`. Call before `begin_frame`; the sim does the
    /// same on beatlayer.js's style from brainleds.js. Level 0 with the ember fallback = the style as built.
    pub fn set_activity(&mut self, base: &BeatStyle, targets: &[(&str, f32)], level: f32, fallback: Option<[f32; 3]>) {
        use shadow_warrior_led::meter::{beat_field, beat_lift};
        let mut s = base.clone();
        for &(name, target) in targets {
            let f = match name {
                "floor" => &mut s.floor,
                "reach" => &mut s.reach,
                "boostReach" => &mut s.boost_reach,
                "liftKnee" => &mut s.lift_knee,
                "rest" => &mut s.rest,
                "pump" => &mut s.pump,
                "kickH" => &mut s.kick_h,
                "zoneTint" => &mut s.zone_tint,
                "danceFightLo" => &mut s.dance_fight_lo,
                "danceFightHi" => &mut s.dance_fight_hi,
                "danceFightLoPunch" => &mut s.dance_fight_lo_punch,
                "danceFightDim" => &mut s.dance_fight_dim,
                "danceFightBeatDim" => &mut s.dance_fight_beat_dim,
                "danceFightBed" => &mut s.dance_fight_bed,
                other => unreachable!("meter::beat_targets names an unported field {other}"),
            };
            *f = beat_field(*f, target, level);
        }
        if let Some(c) = fallback {
            s.fallback = c.map(f64::from);
        }
        self.s = s;
        let lift = f64::from(beat_lift(level));
        if lift > 0.0 {
            self.boost = self.boost.max(lift.min(self.s.boost_max));
        }
    }

    /// Punch v2's dance level (Yarden 9.12, third round; `led::punch_v2::DanceLevel`): the style moves from `base` toward `targets`
    /// (`meter::dance_targets`, the heights from the rings' level) by `weight`, the boost is at least `meter::beat_lift(weight)`, and the boost
    /// that lift held up is released as the lift falls (a hold easing out), so the dance is the no-punch dance when the ease ends rather than the
    /// boost's 1.4 s decay later. The sim does the same in brainleds.js `meterBeat`. Call before `begin_frame`, every FIGHT frame while v2 is on.
    pub fn set_v2_dance(&mut self, base: &BeatStyle, targets: &[(&str, f32)], weight: f32, fallback: Option<[f32; 3]>) {
        let lift = f64::from(shadow_warrior_led::meter::beat_lift(weight));
        let drop = self.v2_lift - lift;
        if drop > 0.0 {
            self.boost = (self.boost - drop).max(0.0);
        }
        self.v2_lift = lift;
        self.set_activity(base, targets, weight, fallback);
    }

    /// The beat at music position `t` (latency applied here, as `begin_frame` does): (seconds since the last beat at or before it, that beat's
    /// length: the gap to the next beat, or the previous gap after the last one). `None` without a grid or music, before the first beat or with a
    /// one-beat grid. Punch v2's dance level bounces with it (`ArenaScene::set_v2_beat`, 9.12 fourth round); the sim's beatlayer.js `beatPhase`.
    pub fn beat_phase(&self, t: Option<f64>) -> Option<(f64, f64)> {
        let (g, t) = (self.grid.as_ref()?, t? - self.s.latency);
        let b = &g.beats;
        let i = seek(b, t);
        if i == 0 || !t.is_finite() {
            return None;
        }
        let period = if i < b.len() { b[i] - b[i - 1] } else if i >= 2 { b[i - 1] - b[i - 2] } else { return None };
        Some((t - b[i - 1], period))
    }

    /// A counted punch (power 0..100): the dance gets stronger for a while.
    pub fn punch(&mut self, power: f32) {
        let p = (power as f64).clamp(0.0, 100.0) / 100.0;
        self.boost = self.s.boost_max.min(self.boost + 0.35 + 0.65 * p);
    }

    /// Is there a guitar hit within `riff_near` of `t`?
    fn near_riff(&self, g: &BeatGrid, t: f64) -> bool {
        let r = &g.riff.t;
        let i = seek(r, t);
        (i < r.len() && r[i] - t <= self.s.riff_near) || (i > 0 && t - r[i - 1] <= self.s.riff_near)
    }

    /// Is `t` within 70 ms of a beat with accent >= `unison_accent`?
    fn on_accent(&self, g: &BeatGrid, t: f64) -> bool {
        let i = seek(&g.beats, t);
        [i.wrapping_sub(1), i].into_iter().any(|j| {
            j < g.beats.len() && (g.beats[j] - t).abs() < 0.07 && g.accent.get(j).copied().unwrap_or(0.0) >= self.s.unison_accent
        })
    }

    /// Drum hits crossed since the last call; call before `advance`.
    fn drum_hits(&mut self, t: Option<f64>) -> Vec<Hit> {
        let mut out = Vec::new();
        let (Some(g), Some(t)) = (self.grid.clone(), t) else {
            self.hit_t = None;
            return out;
        };
        // own clock: a seek must not burst the hits it skips
        let jump = self.hit_t.is_none_or(|h| t < h || t - h > 0.5);
        self.hit_t = Some(t);
        let kinds: &[Instrument] = if self.drums >= 2 { &ZONES } else { &ZONES[..2] };
        for &kind in kinds {
            let slot = ZONES.iter().position(|&z| z == kind).unwrap_or(0);
            let is_lead = kind == Instrument::Mel && self.lead;
            let d = match kind {
                _ if is_lead => &g.riff,
                Instrument::Kick => &g.kick,
                Instrument::Snare => &g.snare,
                Instrument::Mel => &g.mel,
                Instrument::Hat => &g.hat,
            };
            if d.t.is_empty() {
                continue;
            }
            if jump {
                self.cur[slot] = seek(&d.t, t);
                self.last_unison = -1e9;
                continue;
            }
            while self.cur[slot] < d.t.len() && d.t[self.cur[slot]] <= t {
                let n = self.cur[slot];
                self.cur[slot] += 1;
                let (a, ht) = (d.strength(n), d.t[n]);
                // riff lead: drums only on the riff
                if self.lead && !is_lead && !self.near_riff(&g, ht) {
                    continue;
                }
                if a >= self.s.drum_min {
                    let dm = self.s.drum_min;
                    out.push(Hit { kind, a: (a - dm) / (1.0 - dm) * 0.6 + 0.4, raw: a, n, t: ht });
                }
            }
        }
        out
    }

    /// Beats (or riff hits) crossed since the last call: (index, accent, period).
    fn advance(&mut self, t: Option<f64>) -> Vec<(usize, f64, f64)> {
        let mut out = Vec::new();
        let (Some(g), Some(t)) = (self.grid.clone(), t) else {
            self.last_t = None;
            return out;
        };
        // riff lead: the guitar hits are the pulse (period clamped, riffs are uneven)
        let (b, a) = if self.lead { (&g.riff.t, &g.riff.a) } else { (&g.beats, &g.accent) };
        match self.last_t {
            Some(last) if t >= last && t - last <= 0.5 => {}
            // start or seek: no burst
            _ => {
                self.idx = seek(b, t);
                self.last_t = Some(t);
                return out;
            }
        }
        while self.idx < b.len() && b[self.idx] <= t {
            let i = self.idx;
            let p = b.get(i + 1).copied().unwrap_or(b[i] + 0.5) - b[i];
            out.push((i, a.get(i).copied().unwrap_or(0.6), if self.lead { p.clamp(0.2, 1.0) } else { p }));
            self.idx += 1;
        }
        self.last_t = Some(t);
        out
    }

    /// Advance the layer by one frame: `t` = music position in the file (`None` = no music),
    /// `columns` = how many columns the arena has. Call once per frame, before `draw_column`.
    pub fn begin_frame(&mut self, t: Option<f64>, dt: f64, columns: usize) {
        let s = self.s.clone();
        // riff lead: everything this layer adds dims while the guitar is silent (the riff's stops)
        self.gated = false;
        if let (true, Some(g), Some(t)) = (self.lead, self.grid.clone(), t) {
            if !g.gtr.is_empty() {
                self.gated = true;
                let x = (t - s.latency).max(0.0) / 0.04;
                let e = g.gtr[(x.floor() as usize).min(g.gtr.len() - 1)]; // held, not interpolated
                let want = s.riff_gate + (1.0 - s.riff_gate) * ((e - s.riff_off) / (s.riff_on - s.riff_off)).clamp(0.0, 1.0);
                let tc = if want > self.gate { s.riff_attack } else { s.riff_release };
                self.gate += (want - self.gate) * (1.0 - (-dt / tc).exp());
            }
        }
        if self.k != columns {
            self.k = columns;
            self.kick = vec![0.0; columns];
            self.tint = vec![s.fallback; columns];
        }
        self.boost *= (-dt / s.boost_tau).exp();
        let t = t.map(|t| t - s.latency);
        let hits = if self.drums > 0 { self.drum_hits(t) } else { Vec::new() };
        let beats = self.advance(t);
        if self.drums == 3 {
            self.dance_frame(t, dt, columns, &hits, &beats);
            self.t = t;
            self.dt = dt;
            return;
        }
        let zones = self.drums == 2;
        if self.ze.len() != columns {
            self.ze = vec![0.0; columns];
        }
        self.thump *= (-dt / s.kick_tau).exp();
        self.zthump *= (-dt / s.kick_tau).exp();
        for c in 0..columns {
            let tau = match zone_of(c) {
                Instrument::Kick => s.zone_kick_tau,
                Instrument::Snare => s.zone_snare_tau,
                Instrument::Hat => s.hat_tau,
                Instrument::Mel => s.mel_tau,
            };
            self.ze[c] *= (-dt / tau).exp();
        }
        for st in &mut self.streaks {
            st.age += dt;
        }
        self.streaks.retain(|st| st.age < s.snare_life);
        let grid = self.grid.clone();
        for h in hits {
            if !zones {
                if h.kind == Instrument::Kick {
                    self.thump = self.thump.max(h.a);
                } else {
                    self.streaks.push(Streak { age: 0.0, a: h.a, side: (h.n % 2) as i32, zone: false });
                }
                continue;
            }
            for c in 0..columns {
                if zone_of(c) == h.kind {
                    self.ze[c] = self.ze[c].max(h.a);
                }
            }
            let back = self.lead && h.kind == Instrument::Mel && h.raw >= s.riff_back && h.t - self.last_unison >= s.riff_back_gap;
            if back {
                // riff lead: the riff coming back after a stop lights every column
                self.last_unison = h.t;
                self.thump = self.thump.max(h.a);
                self.bands.push(Band { age: 0.0, amp: h.a, life: s.band_life * 1.3, share: Share::All });
            } else if h.kind == Instrument::Kick {
                let unison = !self.lead
                    && h.a >= s.unison
                    && h.t - self.last_unison >= s.unison_gap
                    && grid.as_ref().is_some_and(|g| self.on_accent(g, h.t));
                if unison {
                    self.last_unison = h.t;
                    self.thump = self.thump.max(h.a);
                    self.bands.push(Band { age: 0.0, amp: h.a, life: s.band_life * 1.3, share: Share::All });
                } else {
                    self.zthump = self.zthump.max(h.a);
                }
            } else if h.kind == Instrument::Snare {
                self.streaks.push(Streak { age: 0.0, a: h.a, side: (h.n % 2) as i32, zone: true });
            } else if h.kind == Instrument::Mel {
                self.bands.push(Band { age: 0.0, amp: h.a * s.mel, life: s.band_life * 1.4, share: Share::Zone(Instrument::Mel) });
            }
        }
        self.frame_no += 1;
        for (n, accent, period) in beats {
            let amp = 0.45 + 0.55 * accent;
            let inner_turn = n % 2 == 0;
            for c in 0..columns {
                let v = amp * if is_inner(c, columns) == inner_turn { 1.0 } else { s.other_side };
                self.kick[c] = self.kick[c].max(v);
            }
            if !zones {
                self.bands.push(Band {
                    age: 0.0,
                    amp,
                    life: s.band_life * (1.0 + 0.6 * self.boost.min(1.0)),
                    share: Share::Side(inner_turn),
                });
            }
            self.tau = Some((0.4 * period).clamp(0.08, 0.25));
        }
        let tau = self.tau.unwrap_or(0.15);
        for k in &mut self.kick {
            *k *= (-dt / tau).exp();
        }
        for b in &mut self.bands {
            b.age += dt;
        }
        self.bands.retain(|b| b.age < b.life);
        self.t = t;
        self.dt = dt;
    }

    /// Milliseconds from music position `t` (seconds, the song that is playing) to its nearest beat; `None` without a grid. Punch v2's
    /// "on the beat" asks it when a punch lands (`led.punch_fx.v2_beat_win`).
    pub fn beat_distance_ms(&self, t: f64) -> Option<f64> {
        let beats = &self.grid.as_ref()?.beats;
        if !t.is_finite() {
            return None;
        }
        let i = beats.partition_point(|b| *b < t);
        let after = beats.get(i).map(|b| (b - t).abs());
        let before = i.checked_sub(1).and_then(|j| beats.get(j)).map(|b| (t - b).abs());
        match (before, after) {
            (Some(a), Some(b)) => Some(a.min(b) * 1000.0),
            (Some(a), None) | (None, Some(a)) => Some(a * 1000.0),
            (None, None) => None,
        }
    }

    /// Will `draw_column` draw anything this frame?
    pub fn active(&self) -> bool {
        self.grid.is_some() && self.t.is_some()
    }

    /// Add this frame's light to column `c`: `a` is RGB 0..1, LED 0 at the floor (n = a.len() / 3).
    pub fn draw_column(&mut self, a: &mut [f64], c: usize) {
        if !self.active() || c >= self.k || a.len() < 3 {
            return;
        }
        let scaled = self.gated || self.gain != 1.0;
        let before = if scaled { a.to_vec() } else { Vec::new() };
        if self.drums == 3 {
            self.draw_dance(a, c);
        } else {
            self.draw_wave(a, c);
        }
        if !scaled {
            return;
        }
        let gate = if self.gated { self.gate } else { 1.0 };
        for (v, b) in a.iter_mut().zip(&before) {
            let mut x = *b + (*v - *b) * gate;
            if self.gain != 1.0 {
                x = (*b + (x - *b) * self.gain).clamp(0.0, 1.0);
            }
            *v = x;
        }
    }

    fn draw_wave(&mut self, a: &mut [f64], c: usize) {
        let s = &self.s;
        let n = a.len() / 3;
        let nf = n as f64;
        let boost = self.boost;
        let gain = 1.0 + s.boost_gain * boost;
        let kt = 1.0 - (-self.dt / s.tint_tau).exp();

        // colour of this column's own lower lights (slowly)
        let top = 1usize.max((nf * 0.3).round() as usize);
        let (mut r, mut g, mut bl) = (0.0, 0.0, 0.0);
        for i in 0..top.min(n) {
            r += a[i * 3];
            g += a[i * 3 + 1];
            bl += a[i * 3 + 2];
        }
        let m = r.max(g).max(bl);
        let want = if m > top as f64 * 0.02 { [r / m, g / m, bl / m] } else { s.fallback };
        let tc = &mut self.tint[c];
        for j in 0..3 {
            tc[j] += (want[j] - tc[j]) * kt;
        }
        let tint = *tc;

        // instruments mode: this column's instrument sets its colour, height and pulse
        let zone = (self.drums == 2).then(|| zone_of(c));
        let col = match zone {
            Some(z) => {
                let zc = zone_color(z);
                [0, 1, 2].map(|j| zc[j] * (1.0 - s.zone_tint) + tint[j] * s.zone_tint)
            }
            None => tint,
        };
        let zr = match zone {
            Some(Instrument::Mel) => 1.6,
            Some(Instrument::Hat) => 0.6,
            _ => 1.0,
        };
        let kc = match zone {
            Some(z) => {
                let w = match z {
                    Instrument::Hat => s.hat,
                    Instrument::Mel => s.mel,
                    _ => 0.85,
                };
                (s.zone_beat * self.kick[c]).max(self.ze[c] * w)
            }
            None => self.kick[c],
        };
        let inner = is_inner(c, self.k);
        let h = s.floor + (kc - s.lift_knee).max(0.0) * (s.reach + s.boost_reach * boost.min(1.0)) * zr;
        let lvl = (s.rest + s.pump * kc) * gain;
        let hi = n.min(((h + s.edge) * nf).ceil() as usize + 1);
        let add = |a: &mut [f64], i: usize, rgb: [f64; 3], v: f64| {
            for j in 0..3 {
                a[i * 3 + j] = (a[i * 3 + j] + rgb[j] * v).min(1.0);
            }
        };
        for i in 0..hi {
            let y = i as f64 / nf;
            // glow: full up to h, soft edge above, a little brighter near the floor
            let v = lvl * ((h + s.edge - y) / s.edge).clamp(0.0, 1.0) * (1.15 - 0.3 * y / h.max(0.01));
            if v > 0.0 {
                add(a, i, col, v);
            }
        }
        // hi-hats: a shimmer, a few LEDs above the floor glow twinkling while the hats play
        if zone == Some(Instrument::Hat) && self.ze[c] > 0.05 {
            let lo = (s.floor * 0.5 * nf).floor() as usize;
            let span = 1usize.max((0.3 * nf).ceil() as usize);
            for i in lo..n.min(lo + span) {
                let hash = (i as u64).wrapping_mul(2_654_435_761).wrapping_add(self.frame_no.wrapping_mul(40_503)) as u32;
                let r = (hash % 1000) as f64 / 1000.0;
                if r > 0.82 {
                    let v = self.ze[c] * s.hat * (r - 0.82) / 0.18 * gain;
                    add(a, i, [col[0] * 0.6 + 0.4, col[1] * 0.6 + 0.4, col[2] * 0.6 + 0.4], v);
                }
            }
        }
        // rising bands: from the floor up to ~2x the glow, fading as they go
        let band_col = [
            (col[0] * 0.6 + 0.4).min(1.0),
            (col[1] * 0.6 + 0.4 * col[1]).min(1.0),
            (col[2] * 0.6 + 0.4 * col[2]).min(1.0),
        ];
        for b in &self.bands {
            let share = match b.share {
                Share::All => 1.0,
                Share::Zone(z) => (zone == Some(z)) as u8 as f64,
                Share::Side(side) => {
                    if inner == side {
                        1.0
                    } else {
                        s.other_side
                    }
                }
            };
            if share == 0.0 {
                continue;
            }
            let u = b.age / b.life;
            let y0 = u * (2.0 * s.floor + s.boost_reach * boost.min(1.0) * 1.5);
            let bv = b.amp * (1.0 - u) * 0.5 * gain * share;
            let lo = ((y0 - 2.0 * s.band) * nf).floor().max(0.0) as usize;
            let up = ((y0 + 2.0 * s.band) * nf).ceil().min(nf - 1.0);
            if up < 0.0 {
                continue;
            }
            for i in lo..=up as usize {
                let d = (i as f64 / nf - y0) / s.band;
                add(a, i, band_col, bv * (-d * d).exp());
            }
        }
        // drums: a kick flashes every column from the floor, a snare shoots a streak up the outer
        // columns (left and right take turns); white-mixed so they stand out of the beat glow
        let w = s.white;
        let hc = col.map(|x| x * (1.0 - w) + w);
        let th = self.thump.max(if zone == Some(Instrument::Kick) { self.zthump } else { 0.0 });
        if th > 0.02 {
            let kh = s.kick_h * (0.6 + 0.4 * th) * (1.0 + 0.5 * boost.min(1.0));
            let top = n.min((kh * nf).ceil() as usize);
            let kv = s.kick * th * (1.0 + 0.4 * boost);
            for i in 0..top {
                add(a, i, hc, kv * (1.0 - 0.7 * i as f64 / top as f64));
            }
        }
        let mid = (self.k as f64 - 1.0) / 2.0;
        let side = if (c as f64) < mid {
            0
        } else if (c as f64) > mid {
            1
        } else {
            -1
        };
        for st in &self.streaks {
            let share = if st.zone {
                (zone == Some(Instrument::Snare)) as u8 as f64
            } else if inner {
                0.35
            } else if side == st.side {
                1.0
            } else {
                0.6
            };
            if share == 0.0 {
                continue;
            }
            let u = st.age / s.snare_life;
            let y0 = s.floor * 0.5 + u * s.snare_life * s.snare_rise * (1.0 + 0.4 * boost.min(1.0));
            let sv = s.snare * st.a * (1.0 - u) * share * (1.0 + 0.3 * boost);
            let tail = 0.12;
            let lo = ((y0 - tail) * nf).floor().max(0.0) as usize;
            let up = ((y0 + 0.02) * nf).ceil().min(nf - 1.0);
            if up < 0.0 {
                continue;
            }
            for i in lo..=up as usize {
                let y = i as f64 / nf;
                let f = if y > y0 { 1.0 - (y - y0) / 0.02 } else { 1.0 - (y0 - y) / tail };
                add(a, i, hc, sv * f.max(0.0));
            }
        }
    }

    /// `draw_column` on RGB bytes (LED 0 at the floor): only touched when the layer draws.
    pub fn draw_column_bytes(&mut self, rgb: &mut [u8], c: usize) {
        if !self.active() || c >= self.k {
            return;
        }
        let mut a: Vec<f64> = rgb.iter().map(|&x| x as f64 / 255.0).collect();
        self.draw_column(&mut a, c);
        for (o, v) in rgb.iter_mut().zip(a) {
            *o = (v.clamp(0.0, 1.0) * 255.0).round() as u8;
        }
    }
}

mod dance;

#[cfg(test)]
mod tests;
