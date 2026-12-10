//! Punch v2 (Yarden 7.12): the lab's new punch (`simulator/web/lab/punchv2.js`, `effects/punch.js` `renderV2`, README "Punch v2")
//! in the game, behind `led.punch_fx.v2` (1 = on, the default since 8.12; 0 = off: nothing of this runs and every frame is the one of before).
//!
//! "The white flash is over the top and will dazzle players, and when the meter is full the beat dance is almost invisible."
//! A punch owns the WHOLE strip for at most about 90 ms (a short flash, 0.35..0.68 of white, never 1.0); after that it lives on
//! THROUGH the dance: a thin white ring climbs from LED 0 to the middle (the dance shows above and below it) and fades out THERE, the dance
//! is kicked (brighter and taller for 300 ms) instead of ducked, and a full meter dims the dance column a little so it shows through
//! the flash. Five kinds, decided by the punch and never at random: weak, medium, strong, on the beat (two rings from both ends that
//! meet in the middle) and combo (every 5th punch of a streak: a wave in the scene's colour, no white). Nothing descends after the
//! rise: no echo flashes, no falling column, no afterglow, no falling timing segment (the last one comes back with `v2_desc_seg`).
//!
//! Where it sits: [`PunchV2`] lives in each strip's `FightScene`. The punch layer (`FightFx`) draws none of the punch parts while v2
//! is on; the strip's base frame (preset ambient, voice meter, explosions) is rendered as before, the host draws the beat dance
//! on top of it as before, and [`PunchV2::compose`] then turns `base + dance` into the final frame in the lab's order: the dance
//! shaped (kick, full-meter dim), the flash crossfaded over it, the rings and the combo wave over that. The order matters: the
//! lab composes dance, flash, rings, and the old order (the dance drawn over the punch) would put the dance on the flash.
//! `ArenaScene::render` does the whole of it for a host with no beat layer; the brain and the simulator draw their own beat layer
//! between `render_strip` and `ArenaScene::v2_compose`.
//!
//! Tunables are the lab's sliders at the lab's defaults and ranges (`v2Hold` -> `v2_hold`, ...); the lab's four "descent" switches
//! (old column, old ring, table, timing segment): `v2_desc_seg` and `v2_desc_table` are ported, the old column and the old white
//! ring are not (they are the falling parts v2 exists to remove; `rise_shape` therefore does nothing while v2 is on, as in the lab,
//! where the old column and ring only come back through those two switches).
use crate::layer::Punch;
use crate::math::DetMath;

/// The keys [`PunchV2Look::set`] knows (`led.punch_fx`, the lab's `v2*` params).
pub const V2_KEYS: [&str; 29] = [
    "v2", "v2_hold", "v2_fade", "v2_low", "v2_high", "v2_weak_len", "v2_thick", "v2_level", "v2_trail", "v2_ring_fade", "v2_height",
    "v2_kick_size", "v2_kick_ms", "v2_full_from", "v2_full_dim", "v2_beat_ms", "v2_beat_win", "v2_combo_n", "v2_combo_gap", "v2_wave_ms", "v2_wave_width",
    "v2_wave_level", "v2_desc_seg", "v2_desc_table", "v2_ring_lo", "v2_ring_hi", "v2_dance_hold", "v2_dance_ease", "v2_dance_gap",
];

/// Power from which a punch below the strong tier counts as medium (the lab's `flash.js` `festiveFrom`), and where the strong tier
/// starts (`strongFrom`): the two thresholds the lab's flash brightness ramp runs between.
const MEDIUM_FROM: f32 = 40.0;
const STRONG_FROM: f32 = 75.0;

/// The look of Punch v2: the lab's sliders. Times in ms as in the lab.
#[derive(Clone, Debug, PartialEq)]
pub struct PunchV2Look {
    /// The switch (`v2`): off = nothing of v2 runs.
    pub on: bool,
    /// Flash: full-strip hold and fade (ms), brightness of the weakest / hardest punch (never 1.0), share of hold and fade a weak punch gets (%).
    pub hold_ms: f32,
    pub fade_ms: f32,
    pub low: f32,
    pub high: f32,
    pub weak_len: f32,
    /// Ring: width in LEDs, brightness, trail LEDs, ms the ring fades where it ends, factor on the height it reaches (1 = the height of its power,
    /// [`PunchV2Look::ring_top`]).
    pub thick: f32,
    pub level: f32,
    pub trail: f32,
    pub ring_fade_ms: f32,
    pub height: f32,
    /// Dance kick: size and length (ms); the meter counts as full from `full_from` and dims the dance by `full_dim` then.
    pub kick_size: f32,
    pub kick_ms: f32,
    pub full_from: f32,
    pub full_dim: f32,
    /// On the beat: ms until the two rings meet; how close (ms) to a beat of the playing song a punch counts as on it (0 = never, the default since 9.12: no ring travels down).
    pub beat_ms: f32,
    pub beat_win_ms: f32,
    /// Combo: every N-th punch of a streak, the longest gap inside a streak (s), the wave's time (ms), width (LEDs) and brightness.
    pub combo_n: f32,
    pub combo_gap: f32,
    pub wave_ms: f32,
    pub wave_width: f32,
    pub wave_level: f32,
    /// Bring a descent back: the falling timing segment (and its cue); the effects table's extra effects (the heat ring...).
    pub desc_seg: bool,
    pub desc_table: bool,
    /// The ring's end height by power (Yarden 9.12, third round: "stronger rises higher"): `ring_lo` of the strip for the weakest counted punch
    /// (intensity [`RING_POWER_LO`]), `ring_hi` for power 100, linear between.
    pub ring_lo: f32,
    pub ring_hi: f32,
    /// The dance level the ring leaves ([`DanceLevel`]): held `dance_hold` s from the ring's arrival, eased back over `dance_ease` s; the dance
    /// rests `dance_gap` of the strip below it between beats and reaches it on the beats ([`Self::dance_swing`], [`beat_pulse`]; 9.12 fourth round).
    pub dance_hold: f32,
    pub dance_ease: f32,
    pub dance_gap: f32,
}

/// The scored intensity of the weakest punch that counts (`max(power, punch_ref_power 20)` x the bonus): where the ring height starts.
pub const RING_POWER_LO: f32 = 20.0;
/// Seconds the dance level takes to rise to a new ring's height once the ring has arrived (a glide, not a jump).
pub const DANCE_RISE_SEC: f32 = 0.15;
/// The deepest the dance rests under a low level, as a share of the level ([`PunchV2Look::dance_swing`]): a 0.30 level rests at 0.15, not at the floor.
pub const DANCE_SWING_SHARE: f32 = 0.5;
/// The beat pulse's fall ([`beat_pulse`]), as a share of the beat period: the dance is at the level on the beat and back near its rest a beat later.
pub const DANCE_PULSE_FALL: f32 = 0.35;

/// The beat pulse under a dance level (Yarden 9.12, fourth round: "after a punch the lights must visibly bounce with the music under the ring's
/// height"): 1 on a beat, falling as `exp(-since / (DANCE_PULSE_FALL x period))` until the next one. `since` = seconds since the last beat of the
/// track's grid (latency applied), `period` = that beat's length; no grid, no beat yet or a bad number = 1 (no swing: the dance fills up to the level).
pub fn beat_pulse(since: f32, period: f32) -> f32 {
    if !(since.is_finite() && period.is_finite()) || since < 0.0 || period <= 0.0 {
        return 1.0;
    }
    (-since / (DANCE_PULSE_FALL * period.clamp(0.25, 2.0))).exp_d()
}

impl Default for PunchV2Look {
    /// The lab's defaults (7.12), switch ON (the default punch since 8.12; `v2` 0 = the old punch).
    fn default() -> Self {
        PunchV2Look {
            on: true,
            hold_ms: 60.0,
            fade_ms: 30.0,
            low: 0.35,
            high: 0.68,
            weak_len: 60.0,
            thick: 3.0,
            level: 0.9,
            trail: 8.0,
            ring_fade_ms: 140.0,
            height: 1.0,
            kick_size: 0.6,
            kick_ms: 300.0,
            full_from: 0.8,
            full_dim: 0.2,
            beat_ms: 300.0,
            beat_win_ms: 0.0,
            combo_n: 5.0,
            combo_gap: 1.2,
            wave_ms: 500.0,
            wave_width: 40.0,
            wave_level: 0.9,
            desc_seg: false,
            desc_table: false,
            ring_lo: 0.4,
            ring_hi: 0.85,
            dance_hold: 5.0,
            dance_ease: 1.0,
            dance_gap: 0.2,
        }
    }
}

impl PunchV2Look {
    /// One key (the table in [`V2_KEYS`]); the value is clamped to the lab slider's range. False = unknown key or a value that is not finite.
    pub fn set(&mut self, key: &str, v: f32) -> bool {
        if !v.is_finite() {
            return false;
        }
        match key {
            "v2" => self.on = v >= 0.5,
            "v2_hold" => self.hold_ms = v.clamp(20.0, 80.0),
            "v2_fade" => self.fade_ms = v.clamp(0.0, 40.0),
            "v2_low" => self.low = v.clamp(0.05, 0.9),
            "v2_high" => self.high = v.clamp(0.05, 0.9),
            "v2_weak_len" => self.weak_len = v.clamp(20.0, 100.0),
            "v2_thick" => self.thick = v.clamp(1.0, 10.0),
            "v2_level" => self.level = v.clamp(0.1, 1.0),
            "v2_trail" => self.trail = v.clamp(0.0, 40.0),
            "v2_ring_fade" => self.ring_fade_ms = v.clamp(20.0, 600.0),
            "v2_height" => self.height = v.clamp(0.3, 1.2),
            "v2_kick_size" => self.kick_size = v.clamp(0.0, 2.0),
            "v2_kick_ms" => self.kick_ms = v.clamp(50.0, 1000.0),
            "v2_full_from" => self.full_from = v.clamp(0.3, 1.0),
            "v2_full_dim" => self.full_dim = v.clamp(0.0, 0.8),
            "v2_beat_ms" => self.beat_ms = v.clamp(100.0, 800.0),
            "v2_beat_win" => self.beat_win_ms = v.clamp(0.0, 200.0),
            "v2_combo_n" => self.combo_n = v.round().clamp(2.0, 12.0),
            "v2_combo_gap" => self.combo_gap = v.clamp(0.3, 3.0),
            "v2_wave_ms" => self.wave_ms = v.clamp(150.0, 1500.0),
            "v2_wave_width" => self.wave_width = v.clamp(6.0, 90.0),
            "v2_wave_level" => self.wave_level = v.clamp(0.1, 1.0),
            "v2_desc_seg" => self.desc_seg = v >= 0.5,
            "v2_desc_table" => self.desc_table = v >= 0.5,
            "v2_ring_lo" => self.ring_lo = v.clamp(0.1, 1.0),
            "v2_ring_hi" => self.ring_hi = v.clamp(0.1, 1.0),
            "v2_dance_hold" => self.dance_hold = v.clamp(0.0, 30.0),
            "v2_dance_ease" => self.dance_ease = v.clamp(0.1, 5.0),
            "v2_dance_gap" => self.dance_gap = v.clamp(0.0, 0.5),
            _ => return false,
        }
        true
    }

    /// The brightest a flash goes: the lab's `hiOf` (a `low` set above `high` still ends at `low`).
    fn hi(&self) -> f32 {
        self.low.max(self.high)
    }

    /// The share of the strip (0..1, of LED `n - 1`) a punch of scored intensity `intensity` rings up to: `ring_lo` at [`RING_POWER_LO`] and below,
    /// `ring_hi` at 100, linear between, times `height`, at most 1. It is also the dance level the punch leaves.
    pub fn ring_top(&self, intensity: f32) -> f32 {
        let i = if intensity.is_finite() { intensity } else { 0.0 };
        let u = ((i - RING_POWER_LO) / (100.0 - RING_POWER_LO)).clamp(0.0, 1.0);
        ((self.ring_lo + (self.ring_hi - self.ring_lo) * u) * self.height).clamp(0.0, 1.0)
    }

    /// How far under the dance level the dance rests between beats: `dance_gap`, at most [`DANCE_SWING_SHARE`] of the level (so a low level still
    /// swings and never rests on the floor).
    pub fn dance_swing(&self, level: f32) -> f32 {
        let l = if level.is_finite() { level.clamp(0.0, 1.0) } else { 0.0 };
        self.dance_gap.max(0.0).min(DANCE_SWING_SHARE * l)
    }

    /// Seconds the whole strip is covered by a flash of a weak / any other punch: hold + fade, a weak one shortened to `weak_len` %.
    pub fn flash_sec(&self, weak: bool) -> f32 {
        (self.hold_ms + self.fade_ms) / 1000.0 * if weak { self.weak_len / 100.0 } else { 1.0 }
    }
}

/// The five kinds of punch (the lab's `KINDS`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    Weak,
    Medium,
    Strong,
    /// Landed within `v2_beat_win` ms of a beat of the song that is playing: two rings from both ends.
    Beat,
    /// Every `v2_combo_n`-th punch of a streak: a wave in the scene's colour, no white.
    Combo,
}

/// The power class of a punch (the lab's `powerKind`): which flash brightness and length it gets whatever its kind.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Power {
    Weak,
    Medium,
    Strong,
}

/// Flash guardrails of `FlashGuard` handed to v2 (`flash_guard`: cap on a flash's brightness, at most `per_sec` flash starts in any second).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Guard {
    pub on: bool,
    pub max_amp: f32,
    pub per_sec: u32,
}

#[derive(Clone, Debug)]
struct Hit {
    t: f32,
    /// The punch's power 0..1 (the awarded intensity / 100).
    k: f32,
    /// The awarded intensity 0..100 (the ring's height).
    i: f32,
    kind: Kind,
    power: Power,
    /// Where in its power class the punch sits, 0..1 (the lab's `s` of `flashAt`): 0 weak, .2-.5 medium, .6-1 strong.
    s: f32,
    /// This punch starts a flash (one landing inside an earlier flash's window does not; a combo never; the guard may drop it).
    owner: bool,
}

/// Punch v2 of one strip: the punches that still show something, and the streak.
#[derive(Clone, Debug)]
pub struct PunchV2 {
    look: PunchV2Look,
    guard: Guard,
    t: f32,
    seen: u64,
    hits: Vec<Hit>,
    /// Time and streak position of the latest punch.
    last: Option<(f32, u32)>,
    /// When the latest flash's window ends.
    flash_end: f32,
    /// Starts of the flashes the guard let through.
    starts: Vec<f32>,
    /// The punch-flash strength of the Controls (`Inputs::fx.flash`, 0 = flash, rings and wave off), capped at 1.
    gain: f32,
}

/// Punches kept (older ones show nothing: the ring is gone after 2 s, the wave after 1.5 s).
const MAX_HITS: usize = 32;
const KEEP_SEC: f32 = 2.5;

impl PunchV2 {
    pub fn new(look: PunchV2Look, guard: Guard) -> Self {
        PunchV2 { look, guard, t: 0.0, seen: 0, hits: Vec::new(), last: None, flash_end: f32::NEG_INFINITY, starts: Vec::new(), gain: 1.0 }
    }

    pub fn look(&self) -> &PunchV2Look {
        &self.look
    }

    /// One frame: time moves on by `dt`, the punches not seen yet start their parts. `flash_level` is `Inputs::fx.flash`.
    pub fn advance(&mut self, dt: f32, punches: &[Punch], flash_level: f32) {
        self.t += if dt.is_finite() { dt.max(0.0) } else { 0.0 };
        self.gain = if flash_level.is_finite() { flash_level.clamp(0.0, 1.0) } else { 1.0 };
        let seen = self.seen;
        for p in punches.iter().filter(|p| p.id > seen) {
            self.seen = self.seen.max(p.id);
            self.on_punch(p);
        }
        let t = self.t;
        self.hits.retain(|h| t - h.t <= KEEP_SEC);
        if self.hits.len() > MAX_HITS {
            let extra = self.hits.len() - MAX_HITS;
            self.hits.drain(..extra);
        }
    }

    fn on_punch(&mut self, p: &Punch) {
        let t = self.t;
        let (intensity, power, s) = power_class(p);
        // the streak: a punch within `combo_gap` of the previous one is the next of its streak
        let streak = match self.last {
            Some((lt, n)) if t - lt <= self.look.combo_gap && t >= lt => n + 1,
            _ => 1,
        };
        self.last = Some((t, streak));
        let n = self.look.combo_n.round().max(2.0) as u32;
        let win = self.look.beat_win_ms;
        let on_beat = win > 0.0 && p.beat_ms.is_some_and(|d| d.is_finite() && d >= 0.0 && d <= win);
        let flash_sec = self.look.flash_sec(power == Power::Weak);
        let kind = if streak % n == 0 {
            Kind::Combo
        } else if on_beat {
            Kind::Beat
        } else {
            match power {
                Power::Strong => Kind::Strong,
                Power::Medium => Kind::Medium,
                Power::Weak => Kind::Weak,
            }
        };
        // one flash at a time: a punch landing inside an earlier flash's window starts none (its ring, kick and kind still happen)
        let mut owner = kind != Kind::Combo && t >= self.flash_end;
        if owner && self.guard.on {
            owner = self.guard_lets(t);
        }
        if owner {
            self.flash_end = t + flash_sec;
        }
        self.hits.push(Hit { t, k: (intensity / 100.0).clamp(0.0, 1.0), i: intensity, kind, power, s, owner });
    }

    /// The flash guard (same rule as `FightFx::push`): at most `per_sec` flash starts in any one-second window that holds this one.
    fn guard_lets(&mut self, t: f32) -> bool {
        let per = self.guard.per_sec as usize;
        self.starts.retain(|s| *s > t - 2.0);
        let starts = &self.starts;
        let fits = starts.iter().copied().chain(std::iter::once(t)).filter(|w| *w <= t && *w > t - 1.0).all(|w| starts.iter().filter(|s| **s >= w && **s < w + 1.0).count() < per);
        if fits {
            self.starts.push(t);
        }
        fits
    }

    /// How full the meter's dance is, 0..1 (the lab's `fullAmt`): `background` is `ActivityMeter::background`.
    fn full_amt(&self, background: f32) -> f32 {
        let bg = if background.is_finite() { background } else { 0.0 };
        ((bg - self.look.full_from) / (1.0 - self.look.full_from).max(1e-6)).clamp(0.0, 1.0)
    }

    /// The size of the dance kick now (0 = none): the biggest of the recent punches, size x kind x power, decaying quadratically.
    fn kick(&self) -> f32 {
        let l = &self.look;
        let len = l.kick_ms / 1000.0;
        let mut best = 0.0f32;
        for h in &self.hits {
            let a = self.t - h.t;
            if a < 0.0 || a >= len {
                continue;
            }
            let scale = match h.kind {
                Kind::Weak => 0.4,
                Kind::Medium => 0.7,
                Kind::Strong | Kind::Combo => 1.0,
                Kind::Beat => 0.85,
            };
            let u = 1.0 - a / len;
            best = best.max(l.kick_size * scale * (0.6 + 0.4 * h.k) * u * u);
        }
        best
    }

    /// `(alpha, level)` of this punch's flash now, or `None`: white at `level` fully over the strip for the hold, then crossfaded away
    /// (quadratically) over the fade; `full` = how full the meter is (the flash drops to the low level).
    fn flash_of(&self, h: &Hit, full: f32) -> Option<(f32, f32)> {
        let l = &self.look;
        if !h.owner || h.kind == Kind::Combo {
            return None;
        }
        let mut level = l.low + (l.hi() - l.low) * h.s;
        level += (l.low - level) * full;
        let wk = if h.power == Power::Weak { l.weak_len / 100.0 } else { 1.0 };
        let (hold, fade) = (l.hold_ms / 1000.0 * wk, l.fade_ms / 1000.0 * wk);
        let a = self.t - h.t;
        if a < 0.0 || a >= hold + fade {
            return None;
        }
        let alpha = if a < hold || fade <= 0.0 {
            1.0
        } else {
            let u = 1.0 - (a - hold) / fade;
            u * u
        };
        let mut level = level * self.gain;
        if self.guard.on {
            level = level.min(self.guard.max_amp);
        }
        Some((alpha, level))
    }

    /// The final frame of one strip: `frame` holds the base frame plus the dance drawn over it (RGB 0..1, LED 0 first, as the host
    /// drew it), `base` the base frame alone; on return `frame` is the frame to show. `background` is `ActivityMeter::background`,
    /// `colour` the scene's rise colour (the combo wave's). False (and `frame` untouched) when the two buffers differ in length or
    /// are not whole LEDs.
    pub fn compose(&self, base: &[f32], frame: &mut [f32], background: f32, colour: [f32; 3], dance: DanceNow) -> bool {
        self.compose_with(base, frame, background, colour, dance, |_| {})
    }

    /// [`Self::compose`] with `under` drawn over the base and the dance, before (under) the flash and the rings: FIGHT's red shout bar
    /// (`layers::ShoutRed`), so a shout reads red over the dance and a punch during it still flashes and rings over it.
    pub fn compose_with(&self, base: &[f32], frame: &mut [f32], background: f32, colour: [f32; 3], dance: DanceNow, under: impl FnOnce(&mut [f32])) -> bool {
        let n = frame.len() / 3;
        if n == 0 || frame.len() % 3 != 0 || base.len() != frame.len() {
            return false;
        }
        let l = &self.look;
        let full = self.full_amt(background);
        // 1. the dance, kicked (brighter and taller) and dimmed a little at a full meter, cut above the dance level (the last rings' height);
        // the base light under it as it was
        let dance_now = dance;
        let dance: Vec<f32> = frame.iter().zip(base).map(|(f, b)| (f - b).max(0.0)).collect();
        let mut shaped = shape_dance(&dance, n, self.kick(), l.full_dim * full);
        cap_dance(&mut shaped, n, dance_now);
        for (i, o) in frame.iter_mut().enumerate() {
            *o = (base[i] + shaped[i]).min(1.0);
        }
        under(frame);
        if self.gain > 0.0 {
            // 2. the flash: the strongest one of the recent punches (only one at a time can hold), white at its level over the whole strip
            let mut best: Option<(f32, f32)> = None;
            for h in &self.hits {
                if let Some((a, lv)) = self.flash_of(h, full) {
                    if best.is_none_or(|(ba, bl)| a * lv > ba * bl) {
                        best = Some((a, lv));
                    }
                }
            }
            if let Some((a, lv)) = best {
                let w = lv * a;
                for o in frame.iter_mut() {
                    *o = *o * (1.0 - a) + w;
                }
            }
            // 3. the rings (medium, strong, on the beat) and the combo's wave, over the dance, punch by punch
            for h in &self.hits {
                if self.t - h.t > 2.0 {
                    continue;
                }
                self.add_rings(frame, n, h);
                self.add_wave(frame, n, h, colour);
            }
            for o in frame.iter_mut() {
                *o = o.min(1.0);
            }
        }
        true
    }

    /// Adds the punch's ring layer (white) to `out`: one ring (weak, medium, strong), two meeting in the middle (on the beat), none (combo).
    /// It starts when the flash is over (hold + fade), so the ring never sits on the flash.
    fn add_rings(&self, out: &mut [f32], n: usize, h: &Hit) {
        if !matches!(h.kind, Kind::Weak | Kind::Medium | Kind::Strong | Kind::Beat) {
            return;
        }
        let l = &self.look;
        let a = self.t - h.t - l.flash_sec(h.power == Power::Weak);
        if a < 0.0 {
            return;
        }
        let fade = l.ring_fade_ms / 1000.0;
        let lvl = l.level * (0.75 + 0.25 * h.k);
        let half = l.thick / 2.0;
        let tr = l.trail;
        // One ring look for every power (Yarden 9.12: the ring that came down from the top looked better than the one that rises): `beat_ms`
        // to its top, eased out; the power shows in how high it ends (9.12 third round, [`PunchV2Look::ring_top`]: 0.4 .. 0.85 of the strip since 10.12),
        // the brightness, the flash and the kick, not in the ring's speed or width.
        let tu = l.beat_ms / 1000.0;
        let u = (a / tu).clamp(0.0, 1.0);
        let alive = if a < tu { 1.0 } else { 1.0 - smooth((a - tu) / fade) };
        if alive <= 0.0 {
            return;
        }
        let mut g = vec![0.0f32; out.len()];
        if h.kind == Kind::Beat {
            let mid = (n as f32 - 1.0) / 2.0;
            let (lo, hi) = (mid * ease(u), (n as f32 - 1.0) - mid * ease(u));
            let amp = lvl * alive * smooth(lo / (half + 1.0));
            add_band(&mut g, n, lo, half, 1.0, amp, tr);
            add_band(&mut g, n, hi, half, -1.0, amp, tr);
        } else {
            let top = l.ring_top(h.i) * (n as f32 - 1.0);
            let pos = top * ease(u);
            add_band(&mut g, n, pos, half, 1.0, lvl * alive * smooth(pos / (half + 1.0)), tr);
        }
        for (o, g) in out.iter_mut().zip(&g) {
            if *g > 0.0 {
                *o = (*o + g).min(1.0);
            }
        }
    }

    /// The combo's wave: a soft band in the scene's colour that crosses the whole strip from LED 0 to the top in `wave_ms` (no white);
    /// it MIXES the dance toward the colour (adding would whiten a bright dance).
    fn add_wave(&self, out: &mut [f32], n: usize, h: &Hit, colour: [f32; 3]) {
        if h.kind != Kind::Combo {
            return;
        }
        let l = &self.look;
        let a = self.t - h.t;
        let len = l.wave_ms / 1000.0;
        if a < 0.0 || a >= len {
            return;
        }
        let wd = l.wave_width;
        let c = -wd / 2.0 + (n as f32 - 1.0 + wd) * (a / len);
        let lo = (c - wd / 2.0).floor().max(0.0) as usize;
        let hi = ((c + wd / 2.0).ceil().max(0.0) as usize).min(n - 1);
        for i in lo..=hi {
            let d = (i as f32 - c).abs() / (wd / 2.0);
            if d >= 1.0 {
                continue;
            }
            let k = (d * std::f32::consts::PI / 2.0).cos_d();
            let w = k * k * l.wave_level;
            for ch in 0..3 {
                out[i * 3 + ch] = out[i * 3 + ch] * (1.0 - w) + colour[ch] * w;
            }
        }
    }
}

/// The dance level now (Yarden 9.12, third round: "below where the ring reached is the threshold of the dance for X seconds"): `level` is the height
/// (share of the strip) the dance lives under, `weight` how far the dance has moved from the no-punch FIGHT dance toward living under it (0 = the
/// no-punch dance exactly, 1 = fully under `level`), `drop` how far under the level the dance is cut this frame (the beat swing:
/// [`PunchV2Look::dance_swing`] x (1 - [`beat_pulse`]), 0 on a beat). Hosts move the beat style toward [`crate::meter::dance_targets`] (the dance
/// filled up to the level) by `weight` and [`PunchV2::compose`] cuts the dance above [`DanceNow::cap`], so the strip's dance rests `drop` under the
/// level and bounces up to it on the beats (9.12 fourth round; before, it rested 0.05 under the level and read as a steady bar).
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct DanceNow {
    pub level: f32,
    pub weight: f32,
    pub drop: f32,
}

impl DanceNow {
    /// The height above which the dance is cut: the level less the beat's drop at full weight, the whole strip (no cut) at weight 0.
    pub fn cap(&self) -> f32 {
        let l = if self.level.is_finite() { self.level.clamp(0.0, 1.0) } else { 0.0 };
        let d = if self.drop.is_finite() { self.drop.clamp(0.0, l) } else { 0.0 };
        let c = l - d;
        (c + (1.0 - self.weight.clamp(0.0, 1.0)) * (1.0 - c)).clamp(0.0, 1.0)
    }
}

/// Holds kept at most (one per punch; a hold lives `dance_hold + dance_ease` s, so 64 is 10 punches a second for 6 s).
const MAX_HOLDS: usize = 64;

/// The dance level the punch rings leave, shared by every strip (it lives in `ArenaScene`, so the host can set the beat style before it draws).
/// Each punch holds the height its ring reaches ([`PunchV2Look::ring_top`]) from the moment the ring arrives (punch + flash + `beat_ms`): it glides
/// up over [`DANCE_RISE_SEC`], holds until `dance_hold` s after the arrival and eases back over `dance_ease` s (smoothsteps). The level is the
/// highest of those curves (each is the height x its envelope) and the weight the highest envelope, so it moves smoothly: up when a higher ring
/// arrives, down to the next live hold or to the no-punch dance when a hold ends, and a weaker punch never lowers a stronger one's hold.
#[derive(Clone, Debug, Default)]
pub struct DanceLevel {
    t: f32,
    /// (arrival time, height) per punch.
    holds: Vec<(f32, f32)>,
}

impl DanceLevel {
    /// One frame: time moves on by `dt`, then `punches` (this frame's new ones) start their holds. `look` = the strip's Punch v2 look.
    pub fn advance(&mut self, dt: f32, punches: &[Punch], look: &PunchV2Look) {
        self.t += if dt.is_finite() { dt.max(0.0) } else { 0.0 };
        for p in punches {
            let (intensity, power, _) = power_class(p);
            let arrive = self.t + look.flash_sec(power == Power::Weak) + look.beat_ms / 1000.0;
            self.holds.push((arrive, look.ring_top(intensity)));
        }
        let life = look.dance_hold.max(DANCE_RISE_SEC) + look.dance_ease;
        let t = self.t;
        self.holds.retain(|(a, _)| t - a < life);
        if self.holds.len() > MAX_HOLDS {
            let extra = self.holds.len() - MAX_HOLDS;
            self.holds.drain(..extra);
        }
    }

    /// The level and weight now ([`DanceNow::default`] = no punch holds anything: the no-punch dance).
    pub fn now(&self, look: &PunchV2Look) -> DanceNow {
        let mut out = DanceNow::default();
        for &(arrive, h) in &self.holds {
            let e = hold_envelope(self.t - arrive, look.dance_hold, look.dance_ease);
            out.level = out.level.max(h * e);
            out.weight = out.weight.max(e);
        }
        out
    }

    /// [`Self::now`] with the beat's drop: `pulse` = [`beat_pulse`] of this frame (1 = on the beat, no drop).
    pub fn now_on_beat(&self, look: &PunchV2Look, pulse: f32) -> DanceNow {
        let mut out = self.now(look);
        let p = if pulse.is_finite() { pulse.clamp(0.0, 1.0) } else { 1.0 };
        out.drop = look.dance_swing(out.level) * (1.0 - p);
        out
    }
}

/// One hold's envelope `a` s after its ring arrived: 0 before, a smoothstep up over [`DANCE_RISE_SEC`], 1 until `hold` s, a smoothstep down over `ease` s.
fn hold_envelope(a: f32, hold: f32, ease: f32) -> f32 {
    let hold = hold.max(DANCE_RISE_SEC);
    if !a.is_finite() || a < 0.0 {
        0.0
    } else if a < DANCE_RISE_SEC {
        smooth(a / DANCE_RISE_SEC)
    } else if a < hold {
        1.0
    } else if a < hold + ease {
        1.0 - smooth((a - hold) / ease)
    } else {
        0.0
    }
}

/// The punch's scored intensity (0..100), power class and place in it (the lab's `powerKind` and `s` of `flashAt`). The tier comes from the punch's
/// own power, as the lab's `powerKind` does, not from the host's `strong` flag: the brain passes the flag only when the strong role's accent is the
/// strong punch and the sim's BrainLeds.punch never passes it, so a flag-driven tier made a strong punch medium on one host or the other. (The flag
/// still drives the old look: Punch v2 off is untouched.)
fn power_class(p: &Punch) -> (f32, Power, f32) {
    let intensity = if p.power.is_finite() { p.power.clamp(0.0, 100.0) } else { 0.0 };
    let (power, s) = if intensity >= STRONG_FROM {
        (Power::Strong, 0.6 + 0.4 * ((intensity - STRONG_FROM) / (100.0 - STRONG_FROM)).clamp(0.0, 1.0))
    } else if p.festive > 0.0 || intensity >= MEDIUM_FROM {
        (Power::Medium, 0.2 + 0.3 * ((intensity - MEDIUM_FROM) / (STRONG_FROM - MEDIUM_FROM)).clamp(0.0, 1.0))
    } else {
        (Power::Weak, 0.0)
    };
    (intensity, power, s)
}

fn smooth(x: f32) -> f32 {
    let x = if x.is_finite() { x.clamp(0.0, 1.0) } else { 0.0 };
    x * x * (3.0 - 2.0 * x)
}

fn ease(u: f32) -> f32 {
    1.0 - (1.0 - u) * (1.0 - u)
}

/// Ring weight at distance `d` LEDs from its centre: 1 inside, a soft fall to 0 (ring.js core, soft .5).
fn core(d: f32, half: f32) -> f32 {
    let soft = 0.5;
    let (inner, outer) = (half * (1.0 - soft), half + 0.5 + soft * 1.5);
    if d <= inner {
        1.0
    } else if d >= outer {
        0.0
    } else {
        1.0 - smooth((d - inner) / (outer - inner))
    }
}

/// One white band centred at LED `centre`, moving `dir` (+1 up, -1 down), with its trail behind it; two bands of one punch overlap by max, never double.
fn add_band(out: &mut [f32], n: usize, centre: f32, half: f32, dir: f32, amp: f32, tr: f32) {
    let reach = half + 0.5 + 0.75;
    let lo = (centre - reach - if dir > 0.0 { tr } else { 0.0 }).floor().max(0.0) as usize;
    let hi = ((centre + reach + if dir < 0.0 { tr } else { 0.0 }).ceil().max(0.0) as usize).min(n - 1);
    for i in lo..=hi {
        let d = i as f32 - centre;
        let mut w = core(d.abs(), half);
        let back = -d * dir; // > 0 behind the band
        if tr > 0.0 && back > 0.0 {
            let u = 1.0 - ((back - half) / tr).clamp(0.0, 1.0);
            w = w.max(0.5 * u * u);
        }
        if w > 0.0 {
            for c in 0..3 {
                out[i * 3 + c] = out[i * 3 + c].max(w * amp);
            }
        }
    }
}

/// Cuts the dance (RGB, LED 0 first) above the dance level's cap ([`DanceNow::cap`], a share of LED `n - 1`, where the ring's centre ends): full
/// light up to 1.5 LEDs under it, none from half a LED above it. Weight 0 or a cap at the top = untouched.
fn cap_dance(d: &mut [f32], n: usize, dance: DanceNow) {
    if dance.weight.is_nan() || dance.weight <= 0.0 || n == 0 {
        return;
    }
    let cap = dance.cap();
    if cap >= 1.0 {
        return;
    }
    let p = cap * (n as f32 - 1.0);
    for i in 0..n {
        let k = ((p + 0.5 - i as f32) / 2.0).clamp(0.0, 1.0);
        if k < 1.0 {
            for c in 0..3 {
                d[i * 3 + c] *= k;
            }
        }
    }
}

/// The dance frame (RGB, LED 0 first) after the full column's dimming and the kick: brighter (x1 + kick) and taller (the pattern
/// stretched upward by 1 + kick / 2). A pixel over 1 is scaled back as a whole, keeping its colour. New buffer.
fn shape_dance(d: &[f32], n: usize, kick: f32, dim: f32) -> Vec<f32> {
    let mut stretched: Vec<f32>;
    let src: &[f32] = if kick > 1e-4 {
        let hs = 1.0 + 0.5 * kick;
        stretched = vec![0.0; d.len()];
        for i in 0..n {
            let s = i as f32 / hs;
            let i0 = s.floor() as usize;
            let f = s - i0 as f32;
            let i1 = (i0 + 1).min(n - 1);
            for c in 0..3 {
                stretched[i * 3 + c] = d[i0 * 3 + c] * (1.0 - f) + d[i1 * 3 + c] * f;
            }
        }
        &stretched
    } else {
        d
    };
    let g = (1.0 - dim) * (1.0 + kick);
    let mut out = vec![0.0f32; d.len()];
    for i in 0..n {
        let (r, gg, b) = (src[i * 3] * g, src[i * 3 + 1] * g, src[i * 3 + 2] * g);
        let m = r.max(gg).max(b);
        let k = if m > 1.0 { 1.0 / m } else { 1.0 };
        out[i * 3] = r * k;
        out[i * 3 + 1] = gg * k;
        out[i * 3 + 2] = b * k;
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    const N: usize = 180;
    const DT: f32 = 1.0 / 60.0;

    fn punch(power: f32, id: u64, strong: bool) -> Punch {
        Punch { strong, ..Punch::new(power, id) }
    }

    fn v2() -> PunchV2 {
        PunchV2::new(PunchV2Look { on: true, ..PunchV2Look::default() }, Guard { on: false, max_amp: 0.6, per_sec: 3 })
    }

    fn dark(p: &PunchV2) -> Vec<f32> {
        let base = vec![0.0f32; N * 3];
        let mut f = base.clone();
        assert!(p.compose(&base, &mut f, 0.0, [1.0, 0.5, 0.1], DanceNow::default()));
        f
    }

    #[test]
    fn every_key_is_known_and_clamped_and_nan_is_refused() {
        let mut l = PunchV2Look::default();
        for k in V2_KEYS {
            assert!(l.set(k, 1.0), "{k}");
            assert!(l.set(k, -5.0) && l.set(k, 1e30) && l.set(k, 0.0), "{k} clamps");
            assert!(!l.set(k, f32::NAN) && !l.set(k, f32::INFINITY) && !l.set(k, f32::NEG_INFINITY), "{k} refuses non-finite");
        }
        assert!(!l.set("v3", 1.0) && !l.set("", 1.0));
        let mut l = PunchV2Look::default();
        l.set("v2_hold", 1e9);
        l.set("v2_fade", 1e9);
        assert!(l.hold_ms + l.fade_ms <= 120.0, "the longest cover is 120 ms");
    }

    #[test]
    fn the_defaults_are_the_labs() {
        let l = PunchV2Look::default();
        assert!(l.on, "on by default (Yarden 8.12)");
        assert_eq!((l.hold_ms, l.fade_ms, l.low, l.high, l.thick, l.level, l.kick_size, l.kick_ms, l.full_from, l.full_dim, l.combo_n, l.wave_ms), (60.0, 30.0, 0.35, 0.68, 3.0, 0.9, 0.6, 300.0, 0.8, 0.2, 5.0, 500.0));
    }

    #[test]
    fn an_on_beat_punch_is_the_same_picture_as_off_the_beat_by_default_and_has_the_top_ring_with_a_window() {
        assert_eq!(PunchV2Look::default().beat_win_ms, 0.0, "the beat kind is off by default (Yarden 8.12: no descending light)");
        let picture = |look: PunchV2Look, beat: Option<f32>| {
            let mut p = PunchV2::new(look, Guard { on: false, max_amp: 0.6, per_sec: 3 });
            let mut hit = punch(55.0, 1, false);
            hit.beat_ms = beat;
            p.advance(DT, &[hit], 1.0);
            let mut frames = Vec::new();
            for _ in 0..40 {
                p.advance(DT, &[], 1.0);
                frames.push(dark(&p));
            }
            (p.hits[0].kind, frames)
        };
        let (k_on, on) = picture(PunchV2Look::default(), Some(10.0));
        let (k_off, off) = picture(PunchV2Look::default(), Some(400.0));
        assert_eq!((k_on, k_off), (Kind::Medium, Kind::Medium));
        assert_eq!(on, off, "same frames on and off the beat");
        let mut look = PunchV2Look::default();
        assert!(look.set("v2_beat_win", 60.0));
        let (k, with_win) = picture(look, Some(10.0));
        assert_eq!(k, Kind::Beat, "a window brings the beat kind back");
        assert_ne!(with_win, off);
    }

    #[test]
    fn the_rising_ring_is_the_old_descending_ring_mirrored_at_every_power() {
        // Yarden 9.12: the ring that came down from the top (the beat kind's upper ring) looked better than the rising one; the rising ring is now that ring from LED 0.
        let run = |power: f32, beat: Option<f32>| {
            let mut look = PunchV2Look::default();
            assert!(look.set("v2_beat_win", 60.0) && look.set("v2_ring_lo", 0.5) && look.set("v2_ring_hi", 0.5));
            let mut p = PunchV2::new(look, Guard { on: false, max_amp: 0.6, per_sec: 3 });
            let mut hit = punch(power, 1, power >= 70.0);
            hit.beat_ms = beat;
            p.advance(DT, &[hit], 1.0);
            let mut frames = Vec::new();
            for _ in 0..60 {
                p.advance(DT, &[], 1.0);
                frames.push(dark(&p));
            }
            frames
        };
        // 9.12 third round: the ring's END height follows the power (0.3 .. 0.85); its look (width, ease, trail, `beat_ms`) is the mirrored ring's,
        // so with both ends of the height range at the middle it is that ring again, at every power
        for power in [45.0, 55.0, 90.0] {
            let (normal, beat) = (run(power, Some(400.0)), run(power, Some(10.0)));
            let mut head_prev = -1.0f32;
            let mut ring_frames = 0;
            for (a, b) in normal.iter().zip(&beat) {
                if a.iter().all(|v| (v - a[0]).abs() < 1e-6) {
                    continue; // the whole-strip flash (the beat kind's differs only in the dance kick, not in the flash)
                }
                for i in 0..85 {
                    let (up, down) = (a[i * 3], b[(N - 1 - i) * 3]);
                    assert!((up - down).abs() < 1e-4, "power {power} LED {i}: the rising ring {up} vs the old descending ring mirrored {down}");
                }
                let top = (0..N).rev().find(|&i| a[i * 3] > 0.3);
                if let Some(t) = top {
                    ring_frames += 1;
                    assert!(t as f32 >= head_prev - 3.0, "power {power}: the ring's top moved down ({head_prev} -> {t})"); // the fade at the middle dims the soft edge a LED or two
                    head_prev = head_prev.max(t as f32);
                    assert!(t <= 92, "power {power}: the ring ends at the middle, top {t}");
                }
            }
            assert!(ring_frames >= 15, "power {power}: {ring_frames} frames show the ring (60 fps: about 0.3 s up + fade)");
        }
    }

    /// The highest LED the ring of one punch of `power` lights (>= 0.3) after the flash, over 1 s.
    fn ring_top_led(look: PunchV2Look, power: f32) -> usize {
        let mut p = PunchV2::new(look, Guard { on: false, max_amp: 0.6, per_sec: 3 });
        p.advance(DT, &[punch(power, 1, power >= 75.0)], 1.0);
        let mut top = 0;
        for _ in 0..60 {
            p.advance(DT, &[], 1.0);
            let f = dark(&p);
            if f.iter().all(|v| (v - f[0]).abs() < 1e-6) {
                continue; // the flash
            }
            if let Some(t) = (0..N).rev().find(|&i| f[i * 3] >= 0.3) {
                top = top.max(t);
            }
        }
        top
    }

    #[test]
    fn the_ring_ends_higher_the_stronger_the_punch_from_040_to_085_of_the_strip() {
        // Yarden 9.12, third round: "a ring rising up according to the punch power (stronger rises higher)"; the low end 0.30 -> 0.40 on
        // 10.12 ("low ring height a bit higher": the strip looked too dark after weak punches)
        let look = PunchV2Look::default();
        assert_eq!((look.ring_lo, look.ring_hi, look.dance_hold, look.dance_ease, look.dance_gap), (0.4, 0.85, 5.0, 1.0, 0.2));
        let mut prev = 0;
        for power in [20.0f32, 25.0, 30.0, 39.0, 40.0, 55.0, 74.0, 75.0, 90.0, 100.0] {
            let top = ring_top_led(look.clone(), power) as f32 / (N - 1) as f32;
            let want = 0.4 + 0.45 * ((power - 20.0) / 80.0);
            assert!((top - want).abs() <= 0.02, "power {power}: the ring ends at {top}, wanted {want}");
            let led = ring_top_led(look.clone(), power);
            assert!(led >= prev, "power {power}: lower than a weaker punch ({led} < {prev})");
            prev = led;
        }
        assert!(ring_top_led(look.clone(), 20.0) > 0, "a weak punch has a ring now (it sets the dance level)");
        assert_eq!(look.ring_top(5.0), look.ring_top(20.0), "below the weakest counted punch: the low end");
        assert_eq!(look.ring_top(f32::NAN), 0.4);
        let mut l = look;
        assert!(l.set("v2_ring_lo", 0.2) && l.set("v2_ring_hi", 1.0));
        assert!((l.ring_top(100.0) - 1.0).abs() < 1e-6 && (l.ring_top(20.0) - 0.2).abs() < 1e-6, "the two ends are the params");
    }

    /// The dance level per frame for `punches` ((seconds, power)) over `secs` seconds at 60 fps: (time, level, weight).
    fn dance_run(look: &PunchV2Look, punches: &[(f32, f32)], secs: f32) -> Vec<(f32, DanceNow)> {
        let mut d = DanceLevel::default();
        let (mut t, mut out, mut id) = (0.0f32, Vec::new(), 0u64);
        let mut todo: Vec<(f32, f32)> = punches.to_vec();
        while t < secs {
            t += DT;
            let now: Vec<Punch> = todo.iter().filter(|(at, _)| *at <= t).map(|(_, p)| {
                id += 1;
                punch(*p, id, false)
            }).collect();
            todo.retain(|(at, _)| *at > t);
            d.advance(DT, &now, look);
            out.push((t, d.now(look)));
        }
        out
    }

    #[test]
    fn the_dance_level_is_the_ring_height_for_five_seconds_then_eases_back_over_one() {
        let look = PunchV2Look::default();
        let r = dance_run(&look, &[(1.0, 100.0)], 9.0);
        let arrive = 1.0 + 0.09 + 0.3;
        let at = |s: f32| r.iter().find(|(t, _)| *t >= s).map(|x| x.1).unwrap();
        assert_eq!(at(arrive - 0.05), DanceNow::default(), "nothing before the ring arrives");
        let held = r.iter().filter(|(t, _)| *t >= arrive + 0.2 && *t <= arrive + 4.95);
        assert!(held.clone().count() > 250 && held.clone().all(|(_, d)| (d.level - 0.85).abs() < 1e-5 && d.weight == 1.0), "held at 0.85 for 5 s");
        assert!(at(arrive + 5.5).level < 0.85 && at(arrive + 5.5).level > 0.0, "easing at 5.5 s");
        assert_eq!(at(arrive + 6.1), DanceNow::default(), "back to no level 6 s after the ring");
        for w in r.windows(2) {
            assert!((w[1].1.level - w[0].1.level).abs() <= 0.85 * 1.5 / 0.15 * DT + 1e-4, "no jump: {:?} -> {:?}", w[0], w[1]);
            assert!(w[1].1.level <= 0.85 + 1e-6 && w[1].1.cap() <= 1.0);
        }
        // the cap opens to the whole strip as the weight falls
        assert_eq!(DanceNow::default().cap(), 1.0);
        assert!((DanceNow { level: 0.85, weight: 1.0, drop: 0.0 }.cap() - 0.85).abs() < 1e-6);
    }

    #[test]
    fn a_weak_punch_after_a_strong_one_does_not_lower_the_level_until_the_strong_hold_ends() {
        let look = PunchV2Look::default();
        let r = dance_run(&look, &[(1.0, 100.0), (3.0, 30.0)], 11.0);
        let (strong_end, weak) = (1.0 + 0.09 + 0.3 + 5.0, look.ring_top(30.0));
        for (t, d) in &r {
            if *t > 1.6 && *t < strong_end {
                assert!((d.level - 0.85).abs() < 1e-5, "t {t}: level {} under the strong hold", d.level);
            }
            if *t > strong_end + 1.05 && *t < 3.0 + 0.054 + 0.3 + 5.0 {
                assert!((d.level - weak).abs() < 1e-5 && d.weight == 1.0, "t {t}: the weak hold {} after the strong one ({})", weak, d.level);
            }
        }
        // and a stronger punch arriving under a weaker hold lifts the level, gliding over DANCE_RISE_SEC
        let r = dance_run(&look, &[(1.0, 30.0), (2.0, 100.0)], 4.0);
        let up: Vec<f32> = r.iter().filter(|(t, _)| *t > 2.39 && *t < 2.39 + DANCE_RISE_SEC + 0.05).map(|x| x.1.level).collect();
        assert!(up.windows(2).all(|w| w[1] >= w[0]) && up[0] < 0.5 && *up.last().unwrap() > 0.849, "{up:?}");
    }

    #[test]
    fn continuous_punching_keeps_the_highest_live_level_and_the_holds_stay_bounded() {
        let look = PunchV2Look::default();
        let punches: Vec<(f32, f32)> = (0..200).map(|k| (0.5 + k as f32 * 0.05, if k % 2 == 0 { 100.0 } else { 25.0 })).collect();
        let mut d = DanceLevel::default();
        let mut id = 0;
        for k in 0..800 {
            let t = (k + 1) as f32 * DT;
            let now: Vec<Punch> = punches.iter().filter(|(at, _)| *at > t - DT && *at <= t).map(|(_, p)| { id += 1; punch(*p, id, false) }).collect();
            d.advance(DT, &now, &look);
            assert!(d.holds.len() <= MAX_HOLDS);
            if t > 2.0 && t < 10.0 {
                assert!((d.now(&look).level - 0.85).abs() < 1e-5, "t {t}");
            }
        }
        // hostile values: no panic, nothing outside 0..1
        let mut d = DanceLevel::default();
        let bad = [f32::NAN, f32::INFINITY, -5.0, 1e30];
        for (i, v) in bad.iter().enumerate() {
            d.advance(*v, &[Punch { power: *v, festive: *v, ..Punch::new(50.0, i as u64 + 1) }], &look);
            let n = d.now(&look);
            assert!(n.level.is_finite() && (0.0..=1.0).contains(&n.level) && (0.0..=1.0).contains(&n.weight));
        }
    }

    #[test]
    fn compose_cuts_the_dance_above_the_level_and_leaves_it_alone_at_weight_zero() {
        let p = v2();
        let base = vec![0.0f32; N * 3];
        let dance = vec![0.5f32; N * 3];
        let mut f = dance.clone();
        assert!(p.compose(&base, &mut f, 0.0, [1.0; 3], DanceNow { level: 0.5, weight: 1.0, drop: 0.0 }));
        let edge = 0.5 * (N - 1) as f32;
        for i in 0..N {
            if (i as f32) <= edge - 1.5 {
                assert_eq!(f[i * 3], 0.5, "LED {i} under the level keeps its light");
            }
            if (i as f32) >= edge + 0.5 {
                assert_eq!(f[i * 3], 0.0, "LED {i} above the level is dark");
            }
        }
        let mut g = dance.clone();
        assert!(p.compose(&base, &mut g, 0.0, [1.0; 3], DanceNow::default()));
        assert_eq!(g, dance, "weight 0: the dance as drawn");
        // the base frame (the fight look) is never cut, only the dance on it
        let base2 = vec![0.25f32; N * 3];
        let mut h: Vec<f32> = base2.iter().map(|b| b + 0.5).collect();
        assert!(p.compose(&base2, &mut h, 0.0, [1.0; 3], DanceNow { level: 0.3, weight: 1.0, drop: 0.0 }));
        assert!((h[(N - 1) * 3] - 0.25).abs() < 1e-6 && (h[0] - 0.75).abs() < 1e-6);
    }

    #[test]
    fn a_strong_punch_flashes_for_90_ms_and_a_second_one_inside_it_starts_no_flash() {
        let mut p = v2();
        p.advance(DT, &[punch(90.0, 1, true)], 1.0);
        p.advance(0.05, &[punch(95.0, 2, true)], 1.0);
        assert_eq!(p.hits.iter().filter(|h| h.owner).count(), 1, "the second strong punch 50 ms later has no flash of its own");
        let mut covered = 0.0;
        for _ in 0..90 {
            p.advance(DT, &[], 1.0);
            let f = dark(&p);
            if f.iter().all(|v| (v - f[0]).abs() < 1e-6) && f[0] > 0.3 {
                covered += DT;
            }
        }
        assert!(covered <= 0.1, "covered {covered}");
    }

    #[test]
    fn a_non_finite_or_out_of_range_punch_does_not_panic() {
        let mut p = v2();
        let bad = [f32::NAN, f32::INFINITY, -50.0, 1e30];
        for (i, v) in bad.iter().enumerate() {
            let q = Punch { power: *v, festive: *v, beat_ms: Some(*v), strong: i % 2 == 0, ..Punch::new(50.0, i as u64 + 1) };
            p.advance(DT, &[q], *v);
            for _ in 0..40 {
                p.advance(DT, &[], 1.0);
                let f = dark(&p);
                assert!(f.iter().all(|x| x.is_finite() && *x >= 0.0 && *x <= 1.0));
            }
        }
        let mut f = vec![0.0; 7];
        assert!(!p.compose(&vec![0.0; 6], &mut f, 0.0, [1.0; 3], DanceNow::default()), "a buffer that is not whole LEDs is refused, not a panic");
        assert!(!p.compose(&[], &mut [], 0.0, [1.0; 3], DanceNow::default()));
        for n in 1..4 {
            let base = vec![0.0f32; n * 3];
            let mut f = base.clone();
            assert!(p.compose(&base, &mut f, f32::NAN, [1.0; 3], DanceNow { level: f32::NAN, weight: 0.5, drop: f32::NAN }));
        }
    }

    #[test]
    fn the_dance_rests_under_the_level_between_beats_and_reaches_it_on_the_beat() {
        // Yarden 9.12, fourth round: the dance under the ring's height must visibly bounce with the music, not sit there as a bar
        let look = PunchV2Look::default();
        assert_eq!(look.dance_gap, 0.2);
        assert_eq!(beat_pulse(0.0, 0.5), 1.0, "on the beat");
        assert!(beat_pulse(0.49, 0.5) < 0.07, "a beat later nearly at rest");
        for bad in [(f32::NAN, 0.5), (-0.1, 0.5), (0.1, 0.0), (0.1, f32::INFINITY)] {
            assert_eq!(beat_pulse(bad.0, bad.1), 1.0, "{bad:?}: no beat = no swing");
        }
        // the swing: the gap at a high level, half the level at a low one
        assert!((look.dance_swing(0.85) - 0.2).abs() < 1e-6 && (look.dance_swing(0.3) - 0.15).abs() < 1e-6 && look.dance_swing(f32::NAN) == 0.0);
        let mut d = DanceLevel::default();
        d.advance(0.0, &[Punch::new(100.0, 1)], &look);
        d.advance(2.0, &[], &look);
        let on = d.now_on_beat(&look, 1.0);
        let rest = d.now_on_beat(&look, 0.0);
        assert!((on.cap() - 0.85).abs() < 1e-6, "on the beat the cap is the level ({})", on.cap());
        assert!((rest.cap() - 0.65).abs() < 1e-6, "between beats 0.2 under it ({})", rest.cap());
        assert_eq!(d.now(&look), DanceNow { drop: 0.0, ..on });
        // weight 0 opens the cap whatever the drop
        assert_eq!(DanceNow { level: 0.5, weight: 0.0, drop: 0.25 }.cap(), 1.0);
        assert_eq!(DanceNow { level: 0.3, weight: 1.0, drop: 9.0 }.cap(), 0.0);
    }
}
