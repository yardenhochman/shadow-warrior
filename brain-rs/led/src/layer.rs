//! The layer interface and the inputs layers react to.
use super::px::Px;

/// A punch on the bag, normalised.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Punch {
    /// 0..100, as `PunchDetected.power` reports it (jab < 45, hook < 75, heavy above).
    pub power: f32,
    /// Monotonically increasing per `LiveInputs`; a scene remembers the last id it spawned for,
    /// so a punch is never drawn twice by the same strip.
    pub id: u64,
    /// The scoring calls it a strong punch (`arena.strong_punch_power`): its own colour and echo flashes.
    pub strong: bool,
    /// It landed in the timing window of the falling segment (multiplier > 1): shows the cue.
    pub timed: bool,
    /// Seconds the timing segment takes to fall after this punch (arena `timing_fall_sec`); 0 = the layer's default.
    pub fall_sec: f32,
    /// How festive a punch below the strong tier is, 0..1 (Yarden 5.12): 0 = plain flash, rise and fall; up to 1 its echoes,
    /// sparks and rise colour ramp toward the strong punch's (`layers::fight_fx::festive_*`). The simulator sets it from
    /// its `festive_from_power` tunable; the brain leaves it 0. A strong punch ignores it (always the full accents).
    pub festive: f32,
    /// How far (ms) the nearest beat of the song that is playing was when the punch landed (Punch v2's "on the beat",
    /// `punch_v2::PunchV2Look::beat_win_ms`); `None` = no song or the host does not know ([`crate::LiveInputs::beat_for_next_punch`]).
    pub beat_ms: Option<f32>,
}

/// Power from which a punch is strong when only the power is known (`arena.strong_punch_power`, the heavy tier).
pub const STRONG_PUNCH_POWER: f32 = 75.0;

impl Punch {
    /// A punch known only by its power: strong from [`STRONG_PUNCH_POWER`], no timing hit.
    pub fn new(power: f32, id: u64) -> Self {
        Punch { power, id, strong: power >= STRONG_PUNCH_POWER, timed: false, fall_sec: 0.0, festive: 0.0, beat_ms: None }
    }
}

/// How strongly each FIGHT stage effect shows (0 = off, 1 = as designed, 2 = double): the sim's Controls
/// sliders. `Default` is all off (so `Inputs::default()` draws no stage effects); `LiveInputs` starts at 1.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct FxLevels {
    /// Flash of a regular punch.
    pub flash: f32,
    /// Strong-punch colour and echo.
    pub strong: f32,
    /// Falling segment and its cue.
    pub timing: f32,
    /// The explosions (fight start, bar full).
    pub burst: f32,
    /// Brightness of the preset's FIGHT ambient look (fire, lava, rain...; the classic ember): 0 = dark between
    /// punches (`led.fight_ambient` off, the agreed default), 1 = as the preset draws it, up to 2.
    pub ambient: f32,
}

impl FxLevels {
    pub const ON: FxLevels = FxLevels { flash: 1.0, strong: 1.0, timing: 1.0, burst: 1.0, ambient: 1.0 };
}

impl Default for FxLevels {
    /// No stage effects, the ambient look as it always was: what `Inputs::default()` means.
    fn default() -> Self {
        FxLevels { flash: 0.0, strong: 0.0, timing: 0.0, burst: 0.0, ambient: 1.0 }
    }
}

/// Everything live that layers may react to, refreshed by the caller before each frame.
#[derive(Clone, Debug, Default)]
pub struct Inputs {
    /// Persistent energy bar level, 0..1 (the arena's SHOUT energy / threshold).
    pub energy: f32,
    /// Instantaneous shout level, 0..1 (layers smooth it themselves).
    pub shout: f32,
    /// Live shout loudness, 0..1, from the 30 Hz `ShoutLevel` events (fast: ~tens of ms),
    /// unlike `shout`, which is a decaying glow per detected shout.
    pub shout_level: f32,
    /// The scoring's strong-shout multiplier of the current shout (1 = a normal shout, up to `shout_max_mult`; from the
    /// `ShoutLevel` dB, `input::ShoutScoring`). Drives the SHOUT look's flying white head. 0 (unset) counts as 1.
    pub shout_mult: f32,
    /// `shout_strong_max_mult` of the scoring (0 = unset: 2).
    pub shout_max_mult: f32,
    /// Recent punch activity, 0..1: a decaying average of punch power (drives the fire base).
    pub rage: f32,
    /// Punches since the previous frame. The compositor owner spawns one-shot layers for these;
    /// layers may also read them directly.
    pub punches: Vec<Punch>,
    /// Explosions asked for so far (fight start, FIGHT bar full); a scene fires one for each increase.
    pub burst: u64,
    /// Strength of the latest explosion, 0..2.
    pub burst_k: f32,
    pub fx: FxLevels,
    /// Accents asked for since the previous frame (the effect gallery's roles, `presets::accent`).
    pub accents: Vec<crate::presets::accent::AccentCall>,
    /// FIGHT activity meter: weights of its arcade and storm palettes in the punch colours (`meter::mix_palette`);
    /// `[0, 0]` = the scene's own colours.
    pub palette: [f32; 2],
}

/// Per-frame context.
pub struct Ctx<'a> {
    /// Seconds since the previous frame.
    pub dt: f32,
    pub inputs: &'a Inputs,
}

/// One drawable thing. `out` is pre-cleared; write only the pixels you cover.
pub trait Layer: Send {
    fn render(&mut self, ctx: &Ctx, out: &mut [Px]);
    /// One-shot layers return true once they have drawn their last frame.
    fn done(&self) -> bool {
        false
    }
}
