//! Punch **accents** (the effect gallery, Yarden 5.12): named one-shot effects layered after the base punch
//! (`layers::fight_fx`: flash, rise, fall), never replacing it. The sim assigns each effect a role (strong accent,
//! bar-full accent or off) and fires the chosen ones with `LiveInputs::on_accent`; the brain fires the defaults
//! (the strong punch's own echo and sparks, the explosion) through `Punch::strong` and `on_burst` as before.
//!
//! * [`Accent`] names every punch effect that can be an accent: the FIGHT stage's strong accent and explosion
//!   (drawn by `FightFx`), the classic shockwave pulse, the six heavy signatures and every jab / hook / heavy kind of
//!   the five presets (their tables in `presets::*`). [`Accent::all`] is the catalogue; [`Accent::id`] /
//!   [`Accent::parse`] the stable ids the sim stores (`strong`, `explosion`, `pulse`, `sig:thunder`,
//!   `neon_dojo:katana`...).
//! * [`AccentLayer`] draws the pulse, signature and preset-kind accents on one strip. An accent that follows a punch
//!   (within 0.3 s) waits for the top of its rise; a new punch drops accents that have not started yet, as it
//!   interrupts the base punch.
use super::layer::safe_hue;
use super::rig::{Fx, Rig, Tier};
use super::{signatures, PresetId};
use crate::layer::{Ctx, Inputs, Layer};
use crate::layers::{fight_fx, PunchPulse, PunchStyle};
use crate::px::Px;

/// One punch effect that can play as an accent.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Accent {
    /// The strong punch's own colour, echo flashes and dissolve of sparks (`FightFx`).
    Strong,
    /// White flash, shockwave from the bag height, orange afterglow (`FightFx`, the FIGHT bar's explosion).
    Explosion,
    /// The classic look's shockwave pulse from the bag (`layers::punch_pulse`), its tier from the power.
    Pulse,
    /// One of the six heavy signatures (`signatures::KINDS`).
    Signature(usize),
    /// A preset's own punch effect: its `tier` table, entry `kind`.
    Kind { preset: PresetId, tier: Tier, kind: usize },
}

const TIERS: [Tier; 3] = [Tier::Jab, Tier::Hook, Tier::Heavy];

fn slug(name: &str) -> String {
    let mut out = String::new();
    for c in name.chars() {
        if c.is_ascii_alphanumeric() {
            out.push(c.to_ascii_lowercase());
        } else if !out.ends_with('_') && !out.is_empty() {
            out.push('_');
        }
    }
    out.trim_end_matches('_').to_string()
}

fn tier_name(t: Tier) -> &'static str {
    match t {
        Tier::Jab => "jab",
        Tier::Hook => "hook",
        Tier::Heavy => "heavy",
        Tier::Shout => "shout",
    }
}

impl Accent {
    /// Every accent, in gallery order: the stage accents, the classic pulse, the signatures, then each preset's jabs, hooks, heavies.
    pub fn all() -> Vec<Accent> {
        let mut v = vec![Accent::Strong, Accent::Explosion, Accent::Pulse];
        v.extend((0..signatures::KINDS.len()).map(Accent::Signature));
        for preset in PresetId::ALL {
            for tier in TIERS {
                v.extend((0..preset.look().kinds(tier).len()).map(|kind| Accent::Kind { preset, tier, kind }));
            }
        }
        v
    }

    /// Stable id: `strong`, `explosion`, `pulse`, `sig:<name>`, `<preset>:<name>` (names slugged: `retro_arcade:k_o_flash`).
    pub fn id(&self) -> String {
        match *self {
            Accent::Strong => "strong".into(),
            Accent::Explosion => "explosion".into(),
            Accent::Pulse => "pulse".into(),
            Accent::Signature(k) => format!("sig:{}", slug(signatures::KINDS[k].name)),
            Accent::Kind { preset, tier, kind } => format!("{}:{}", preset.name(), slug(preset.look().kinds(tier)[kind].name)),
        }
    }

    pub fn parse(id: &str) -> Option<Accent> {
        let id = id.trim();
        Accent::all().into_iter().find(|a| a.id() == id)
    }

    /// Display name (the effect table's name for kinds and signatures).
    pub fn name(&self) -> String {
        match *self {
            Accent::Strong => "Strong punch: echo and sparks".into(),
            Accent::Explosion => "Explosion".into(),
            Accent::Pulse => "Shockwave pulse".into(),
            Accent::Signature(k) => signatures::KINDS[k].name.into(),
            Accent::Kind { preset, tier, kind } => preset.look().kinds(tier)[kind].name.into(),
        }
    }

    /// The gallery group: `stage`, `classic`, `signature` or the preset name.
    pub fn group(&self) -> String {
        match *self {
            Accent::Strong | Accent::Explosion => "stage".into(),
            Accent::Pulse => "classic".into(),
            Accent::Signature(_) => "signature".into(),
            Accent::Kind { preset, .. } => preset.name().into(),
        }
    }

    /// The punch tier the effect was made for (`jab`, `hook`, `heavy`), or "" for the stage accents and the pulse.
    pub fn tier(&self) -> &'static str {
        match *self {
            Accent::Signature(_) => "heavy",
            Accent::Kind { tier, .. } => tier_name(tier),
            _ => "",
        }
    }
}

/// One accent asked for: drawn once by every strip (`id` increases, as punch ids do).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct AccentCall {
    pub id: u64,
    pub fx: Accent,
    /// 0..100: the punch power it accents (size and brightness).
    pub power: f32,
    /// Strength 0..2 (the Controls level of its role).
    pub gain: f32,
    /// The hue (degrees) to draw it in instead of the preset's own (the effects table's "scene colour"; the layers keep their offsets).
    pub hue: Option<f32>,
}

/// Accents running at most at once per strip.
const MAX_ACCENTS: usize = 8;

enum Running {
    /// A signature (`None`) or a kind of this preset.
    Fx(Fx, Option<PresetId>),
    Pulse(PunchPulse),
}

struct Live {
    start: f32,
    gain: f32,
    what: Running,
}

/// Draws the pulse, signature and preset-kind accents of one strip (`Blend::Add`, over the base punch).
pub struct AccentLayer {
    rig: Rig,
    bag_distance: f32,
    flash_sec: f32,
    pulse: PunchStyle,
    t: f32,
    last_accent: u64,
    last_punch: u64,
    /// Hit time and top of the rise of the latest punch: an accent right after it waits for the top.
    last_hit: f32,
    last_peak: f32,
    live: Vec<Live>,
    tmp: Vec<Px>,
}

impl AccentLayer {
    /// One strip (`column` of `columns`); `flash_sec` is the base punch's flash length (`led.punch_flash_ms`).
    pub fn new(leds: usize, column: usize, columns: usize, bag_distance: f32, flash_sec: f32) -> Self {
        AccentLayer {
            rig: Rig::new(leds, column, columns, bag_distance),
            bag_distance,
            flash_sec,
            pulse: PunchStyle::default(),
            t: 0.0,
            last_accent: 0,
            last_punch: 0,
            last_hit: -10.0,
            last_peak: 0.0,
            live: Vec::new(),
            tmp: Vec::new(),
        }
    }

    fn spawn(&mut self, c: &AccentCall, start: f32) {
        let k = (c.power / 100.0).clamp(0.0, 1.0);
        let what = match c.fx {
            Accent::Strong | Accent::Explosion => return, // FightFx draws these
            Accent::Pulse => Running::Pulse(PunchPulse::new(&self.pulse, c.power, self.bag_distance, self.rig.n)),
            Accent::Signature(kind) => {
                let d = &signatures::KINDS[kind];
                Running::Fx(Fx { tier: Tier::Heavy, kind, hue: safe_hue(d.hue), x0: 0.45, seed: (c.id as f32 * 37.0) % 1000.0, col: 0, dir: dir_of(c.id), k, t0: 0.0, dur: d.dur, esc: 0.3, sig: true }, None)
            }
            Accent::Kind { preset, tier, kind } => {
                let look = preset.look();
                let d = &look.kinds(tier)[kind];
                // jabs and hooks take the preset's accent colours in turn; a jab lights one column, the inner one first
                let hue = c.hue.unwrap_or(if tier == Tier::Heavy { d.hue } else { look.accents()[c.id as usize % look.accents().len()] });
                let col = if self.rig.cols > 1 { (1 + c.id as usize) % self.rig.cols } else { 0 };
                Running::Fx(Fx { tier, kind, hue: safe_hue(hue), x0: 0.45, seed: (c.id as f32 * 37.0) % 1000.0, col, dir: dir_of(c.id), k, t0: 0.0, dur: d.dur, esc: 0.3, sig: false }, Some(preset))
            }
        };
        if self.live.len() >= MAX_ACCENTS {
            self.live.remove(0);
        }
        self.live.push(Live { start, gain: c.gain.clamp(0.0, 2.0), what });
    }

    fn take_inputs(&mut self, inp: &Inputs) {
        let t = self.t;
        let seen = self.last_punch;
        for p in inp.punches.iter().filter(|p| p.id > seen) {
            self.last_punch = self.last_punch.max(p.id);
            // a new punch interrupts: accents that have not started yet stop
            self.live.retain(|l| l.start <= t);
            let k = (p.power / 100.0).clamp(0.0, 1.0);
            self.last_hit = t;
            self.last_peak = t + self.bag_distance.clamp(0.0, 1.0) * 0.08 + fight_fx::peak_after_hit(k, self.flash_sec);
        }
        let seen = self.last_accent;
        for c in inp.accents.iter().filter(|c| c.id > seen) {
            self.last_accent = self.last_accent.max(c.id);
            let start = if t - self.last_hit < 0.3 { self.last_peak.max(t) } else { t };
            self.spawn(c, start);
        }
    }
}

fn dir_of(id: u64) -> f32 {
    if id % 2 == 0 {
        1.0
    } else {
        -1.0
    }
}

impl Layer for AccentLayer {
    fn render(&mut self, ctx: &Ctx, out: &mut [Px]) {
        let dt = ctx.dt.max(0.0);
        self.t += dt;
        self.take_inputs(ctx.inputs);
        let t = self.t;
        self.rig.now = t;
        if self.live.is_empty() {
            return;
        }
        let n = out.len().min(self.rig.n);
        let mut acc = vec![[0.0f32; 3]; n];
        for l in self.live.iter_mut() {
            let a = t - l.start;
            if a < 0.0 {
                continue;
            }
            match &mut l.what {
                Running::Fx(f, preset) => {
                    if a > f.dur || (f.tier == Tier::Jab && f.col != self.rig.col) {
                        continue;
                    }
                    f.t0 = l.start;
                    self.rig.clear_all();
                    self.rig.clear_fx();
                    match preset {
                        Some(p) => p.look().fx(&mut self.rig, f, a),
                        None => signatures::draw(&mut self.rig, f, a),
                    }
                    // what the effect lit: its own glow (some kinds draw into the ambient buffer) and its added light
                    for (i, px) in acc.iter_mut().enumerate() {
                        let (b, d, ad) = (self.rig.buf[i], self.rig.dim(i), self.rig.added(i));
                        for c in 0..3 {
                            px[c] += (b[c] * d + ad[c]) * l.gain;
                        }
                    }
                }
                Running::Pulse(p) => {
                    if self.tmp.len() != n {
                        self.tmp = vec![Px::CLEAR; n];
                    }
                    self.tmp.iter_mut().for_each(|x| *x = Px::CLEAR);
                    // the pulse ages by dt once it has started
                    p.render(&Ctx { dt: dt.min(a), inputs: ctx.inputs }, &mut self.tmp);
                    for (px, q) in acc.iter_mut().zip(&self.tmp) {
                        px[0] += q.r * q.a * l.gain;
                        px[1] += q.g * q.a * l.gain;
                        px[2] += q.b * q.a * l.gain;
                    }
                }
            }
        }
        self.live.retain(|l| match &l.what {
            Running::Fx(f, _) => t - l.start <= f.dur,
            Running::Pulse(p) => !p.done(),
        });
        for (o, a) in out.iter_mut().zip(&acc) {
            *o = Px::rgba(a[0].min(1.0), a[1].min(1.0), a[2].min(1.0), 1.0);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::layer::FxLevels;

    #[test]
    fn every_accent_has_a_unique_id_that_parses_back() {
        let all = Accent::all();
        assert_eq!(all.len(), 3 + 6 + 5 * 7, "stage 2 + pulse + 6 signatures + 5 presets x (2 jab + 2 hook + 3 heavy)");
        let mut ids: Vec<String> = all.iter().map(Accent::id).collect();
        for (a, id) in all.iter().zip(&ids) {
            assert_eq!(Accent::parse(id), Some(*a), "{id}");
            assert!(id.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == ':'), "{id}");
        }
        ids.sort();
        ids.dedup();
        assert_eq!(ids.len(), all.len(), "ids are unique");
        assert_eq!(Accent::parse("retro_arcade:k_o_flash").map(|a| a.name()), Some("K.O. FLASH".to_string()));
        assert_eq!(Accent::parse("nope"), None);
    }

    fn inputs(accents: Vec<AccentCall>) -> Inputs {
        Inputs { accents, fx: FxLevels::ON, ..Default::default() }
    }

    fn lit(out: &[Px]) -> f32 {
        out.iter().map(|p| p.r + p.g + p.b).sum()
    }

    #[test]
    fn every_pulse_signature_and_kind_accent_lights_the_strip_on_its_own() {
        for a in Accent::all().into_iter().filter(|a| !matches!(a, Accent::Strong | Accent::Explosion)) {
            for power in [25.0, 55.0, 90.0] {
                // every column: a jab lights only one of them
                let mut best = 0.0f32;
                for col in 0..5 {
                    let mut l = AccentLayer::new(180, col, 5, if col == 2 { 0.0 } else { 0.5 }, 0.08);
                    let mut out = vec![Px::CLEAR; 180];
                    l.render(&Ctx { dt: 1.0 / 30.0, inputs: &inputs(vec![AccentCall { id: 1, fx: a, power, gain: 1.0, hue: None }]) }, &mut out);
                    let empty = inputs(vec![]);
                    for _ in 0..12 {
                        out.iter_mut().for_each(|x| *x = Px::CLEAR);
                        l.render(&Ctx { dt: 1.0 / 30.0, inputs: &empty }, &mut out);
                        best = best.max(lit(&out));
                    }
                }
                assert!(best > 1.0, "{} at power {power}: nothing lit ({best})", a.id());
            }
        }
    }

    #[test]
    fn an_accent_right_after_a_punch_waits_for_the_top_of_the_rise_and_a_new_punch_drops_it() {
        let a = Accent::Kind { preset: PresetId::Storm, tier: Tier::Heavy, kind: 0 };
        let mut l = AccentLayer::new(180, 0, 1, 0.0, 0.08);
        let mut out = vec![Px::CLEAR; 180];
        let first = Inputs { punches: vec![crate::layer::Punch::new(90.0, 1)], accents: vec![AccentCall { id: 1, fx: a, power: 90.0, gain: 1.0, hue: None }], fx: FxLevels::ON, ..Default::default() };
        l.render(&Ctx { dt: 1.0 / 60.0, inputs: &first }, &mut out);
        assert_eq!(lit(&out), 0.0, "waits for the top of the rise");
        // a second punch before that top: the accent never shows
        let second = Inputs { punches: vec![crate::layer::Punch::new(30.0, 2)], fx: FxLevels::ON, ..Default::default() };
        l.render(&Ctx { dt: 1.0 / 60.0, inputs: &second }, &mut out);
        let empty = inputs(vec![]);
        let mut total = 0.0;
        for _ in 0..60 {
            l.render(&Ctx { dt: 1.0 / 60.0, inputs: &empty }, &mut out);
            total += lit(&out);
        }
        assert_eq!(total, 0.0, "interrupted before it started");
    }
}
