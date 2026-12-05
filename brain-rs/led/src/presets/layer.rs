//! [`PresetLayer`]: renders one preset on one strip, as the bottom layer of a compositor.
//!
//! Every strip builds its own layer, but the choices that must agree across strips (which
//! effect a punch is, on which column a jab lands, where a shout ripple starts) are pure
//! functions of the punch id / shout counter, and the "not the same twice in a row" chains are
//! advanced by every strip over the same shared inputs. So all columns draw the same event.
use crate::math::DetMath;
use super::rig::{clamp01, hsv, Fx, Rig, Tier};
use super::{signatures, KindDef, Look, Mode, PresetId};
use crate::layer::{Ctx, Layer};
use crate::px::Px;

/// Mean channel level cap (the sim's FRAME_CAP): a frame never becomes a white wall.
const FRAME_CAP: f32 = 0.72;
const MAX_FX: usize = 16;
/// Punch tiers (power 0..100).
const HEAVY_AT: f32 = 75.0;
const HOOK_AT: f32 = 45.0;
/// A rising `inputs.shout` by more than this is a new shout.
const SHOUT_EDGE: f32 = 0.05;

/// Small deterministic generator (splitmix64) so every strip draws the same random choices.
pub(crate) struct Rng(u64);
impl Rng {
    pub(crate) fn seeded(a: u64, salt: u64) -> Self {
        Rng(a.wrapping_mul(0x9E37_79B9_7F4A_7C15) ^ salt.wrapping_mul(0xD1B5_4A32_D192_ED03) ^ 0x1234_5678)
    }
    pub(crate) fn next_f32(&mut self) -> f32 {
        self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^= z >> 31;
        (z >> 40) as f32 / (1u64 << 24) as f32
    }
}

/// Teal / aqua (150..200 deg) is reserved for shouts, so punches never use it.
pub(crate) fn safe_hue(h: f32) -> f32 {
    let h = h.rem_euclid(360.0);
    if (150.0..=200.0).contains(&h) {
        if h < 175.0 {
            145.0
        } else {
            205.0
        }
    } else {
        h
    }
}

/// The sim's `HitPicker.pick`: a kind of `kinds`, never `last` when there is a choice; big kinds
/// weigh `1 + 2 esc` (deep in a combo they come up more often).
pub(crate) fn pick_kind(kinds: &[KindDef], last: Option<usize>, esc: f32, rng: &mut Rng) -> usize {
    let cand: Vec<usize> = (0..kinds.len()).filter(|&k| kinds.len() < 2 || Some(k) != last).collect();
    let w: Vec<f32> = cand.iter().map(|&k| if kinds[k].big { 1.0 + 2.0 * esc } else { 1.0 }).collect();
    let mut x = rng.next_f32() * w.iter().sum::<f32>();
    let mut kind = *cand.last().unwrap();
    for (i, &k) in cand.iter().enumerate() {
        x -= w[i];
        if x < 0.0 {
            kind = k;
            break;
        }
    }
    kind
}

fn tier_idx(t: Tier) -> usize {
    match t {
        Tier::Jab => 0,
        Tier::Hook => 1,
        _ => 2,
    }
}

/// How SHOUT draws the points bar and the background around it (`led.shout_fill_boost`,
/// `led.shout_low_flame`; docs/LEDS.md "SHOUT look"). Applies to every preset in `Mode::Shout`.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct ShoutLook {
    /// Strength 0..2 of the fill emphasis. 0 = the preset's own bar. 1 = the filled part is lifted to
    /// the full brightness of its own colours and the leading edge goes bright. Above 1 the edge gets
    /// whiter and brighter still.
    pub fill_boost: f32,
    /// Strength 0..2 of the low flame in the unfilled part: a small flame in the preset's accent
    /// colour that moves with the live voice level and rises with every detected shout. 0 = off.
    pub low_flame: f32,
    /// Hue (degrees) the fill is turned to: the preset's own colours are rotated so their mean hue becomes this one,
    /// keeping their gradient. `None` = the preset's own hue. Picked per WARMING session (see [`fill_hue_for`]).
    pub fill_hue: Option<f32>,
    /// Bar level 0..1 from which the fill brightens and desaturates toward white (ending at full white at 1).
    /// 1 or more = never.
    pub white_point: f32,
    /// Exponent of the whitening ramp above `white_point` (1 = linear; higher = later and steeper).
    pub white_exp: f32,
    /// Strength 0..1 of the alive fill (`led.shout_alive`): the emphasis gain follows a slow average so the preset's own
    /// flicker shows, plus a flicker that grows with the fill. See [`super::shoutfx`].
    pub alive: f32,
    /// Strength 0..1 of the sparks off the fill line and the crackling line (`led.shout_sparks`).
    pub sparks: f32,
    /// Strength 0..1 of the charge-up near the top: arcs, the faster pulse, the strobe at full (`led.shout_charge`).
    pub charge: f32,
    /// Strength 0..1 of the fill flicker whose rate follows the fill (`led.shout_flicker`). See [`super::shoutelec`].
    pub flicker: f32,
    /// Direction of that rate: 1 = fast and nervous at first, slow heavy pulses near the top; -1 = the opposite; 0 = steady
    /// (`led.shout_flicker_dir`).
    pub flicker_dir: f32,
    /// Strength 0..1 of the electricity from about half the fill: arcs and crackle in the preset's accents (`led.shout_electric`).
    pub electric: f32,
}

impl ShoutLook {
    /// Neither: the preset exactly as it draws itself.
    pub const OFF: ShoutLook = ShoutLook { fill_boost: 0.0, low_flame: 0.0, fill_hue: None, white_point: 1.0, white_exp: 1.0, alive: 0.0, sparks: 0.0, charge: 0.0, flicker: 0.0, flicker_dir: 1.0, electric: 0.0 };
}

impl Default for ShoutLook {
    fn default() -> Self {
        ShoutLook { fill_boost: 1.0, low_flame: 1.0, fill_hue: None, white_point: 0.65, white_exp: 1.0, alive: 1.0, sparks: 1.0, charge: 1.0, flicker: 1.0, flicker_dir: 1.0, electric: 1.0 }
    }
}

/// Pleasant fill hues (degrees): no white, nothing near the idle breath (red, 0; the old purple 250..300 stays out too) and nothing in the teal band
/// (150..200) that belongs to shouts and the cyan voice meter. Ordered so that stepping by 1 visits all and
/// list neighbours (wrapping) differ by 72 deg or more, like the simulator's palette.
pub const FILL_HUES: [f32; 8] = [68.0, 215.0, 48.0, 330.0, 105.0, 28.0, 232.0, 140.0];

/// The fill hue of WARMING session `seed`: callers advance `seed` by 1 per session (and start at a random value), so
/// two consecutive sessions differ by 72 deg or more (see `FILL_HUES`).
pub fn fill_hue_for(seed: u32) -> f32 {
    FILL_HUES[seed as usize % FILL_HUES.len()]
}

/// Rotate the hue of an RGB colour by `deg` degrees (the CSS `hue-rotate` matrix: keeps luminance).
fn rotate_hue(c: [f32; 3], deg: f32) -> [f32; 3] {
    let (a, b) = (deg.to_radians().cos_d(), deg.to_radians().sin_d());
    [
        c[0] * (0.213 + a * 0.787 - b * 0.213) + c[1] * (0.715 - a * 0.715 - b * 0.715) + c[2] * (0.072 - a * 0.072 + b * 0.928),
        c[0] * (0.213 - a * 0.213 + b * 0.143) + c[1] * (0.715 + a * 0.285 + b * 0.140) + c[2] * (0.072 - a * 0.072 - b * 0.283),
        c[0] * (0.213 - a * 0.213 - b * 0.787) + c[1] * (0.715 - a * 0.715 + b * 0.715) + c[2] * (0.072 + a * 0.928 + b * 0.072),
    ]
}

/// Hue in degrees of an RGB colour, and its saturation x value (0 for greys).
fn hue_of(c: [f32; 3]) -> (f32, f32) {
    let (mx, mn) = (c[0].max(c[1]).max(c[2]), c[0].min(c[1]).min(c[2]));
    let d = mx - mn;
    if d <= 1e-4 {
        return (0.0, 0.0);
    }
    let h = if mx == c[0] { ((c[1] - c[2]) / d).rem_euclid(6.0) } else if mx == c[1] { (c[2] - c[0]) / d + 2.0 } else { (c[0] - c[1]) / d + 4.0 };
    (h * 60.0, d)
}

/// Largest gain the fill emphasis applies to a dim pixel (so a nearly black one is not turned into noise).
const FILL_MAX_GAIN: f32 = 8.0;
/// An LED inside the SHOUT fill darker than this (brightest channel) is a hole that [`PresetLayer::close_fill_holes`] fills.
const FILL_HOLE: f32 = 0.02;
/// LEDs under the bar edge that the bright leading edge covers.
const EDGE_LEN: f32 = 4.0;
/// How much of the live voice level the low flame follows (a detected shout drives it fully).
const SPEECH_FLAME_SHARE: f32 = 0.35;
/// Brightness of the low flame at rest: always visible during WARMING.
const FLAME_BASE: f32 = 0.14;

pub struct PresetLayer {
    look: &'static dyn Look,
    id: PresetId,
    mode: Mode,
    rig: Rig,
    t: f32,
    last_punch: u64,
    prev_shout: f32,
    shouts: u64,
    // "never the same twice" chains (advanced identically by every strip)
    last_kind: [Option<usize>; 3],
    accent: usize,
    jab_col: usize,
    combo: u32,
    last_punch_t: f32,
    /// `led.heavy_signatures`: heavies draw the six signatures (off by default).
    signatures: bool,
    /// The preset's own punch effects (jab / hook / heavy kinds, picked at random). Off in the FIGHT stage: the base punch
    /// (`layers::fight_fx`) is the one response; on only for the effect gallery (`FightStyle::legacy_punch_fx`).
    punch_fx: bool,
    frame: Vec<[f32; 3]>,
    /// SHOUT bar emphasis and low flame (only in `Mode::Shout`).
    shout_look: ShoutLook,
    /// Smoothed voice level / shout glow driving the low flame, 0..1.
    flame: f32,
    flame_phase: f32,
    /// The SHOUT fill's alive / sparks / charge-up state.
    fx: super::shoutfx::ShoutFx,
    /// The SHOUT build-up's flicker and electricity state.
    elec: super::shoutelec::ShoutElec,
}

impl PresetLayer {
    pub fn new(id: PresetId, mode: Mode, leds: usize, column: usize, columns: usize, bag_distance: f32) -> Self {
        PresetLayer {
            look: id.look(),
            id,
            mode,
            rig: Rig::new(leds, column, columns, bag_distance),
            t: 0.0,
            last_punch: 0,
            prev_shout: 0.0,
            shouts: 0,
            last_kind: [None; 3],
            accent: 0,
            jab_col: 1,
            combo: 0,
            last_punch_t: -10.0,
            signatures: false,
            punch_fx: true,
            frame: vec![[0.0; 3]; leds],
            shout_look: ShoutLook::OFF,
            flame: 0.0,
            flame_phase: 0.0,
            fx: super::shoutfx::ShoutFx::new(leds, column as u32 * 31 + id as u32),
            elec: super::shoutelec::ShoutElec::new(column as u32 * 37 + id as u32 * 7 + 1),
        }
    }

    /// SHOUT bar emphasis and low flame (no effect in FIGHT).
    pub fn with_shout_look(mut self, look: ShoutLook) -> Self {
        self.shout_look = look;
        self
    }

    /// The SHOUT post-pass on the composed frame: lift the filled part to full brightness of its own colours
    /// with a bright leading edge, and add a low flame (voice level + shouts) above the fill.
    fn shout_look_pass(&mut self, inp: &crate::layer::Inputs, dt: f32) {
        let n = self.frame.len();
        let look = self.shout_look;
        let whitening = look.white_point < 1.0;
        let fx_on = look.alive > 0.0 || look.sparks > 0.0 || look.charge > 0.0;
        let elec_on = look.flicker > 0.0 || look.electric > 0.0;
        if n == 0 || (look.fill_boost <= 0.0 && look.low_flame <= 0.0 && look.fill_hue.is_none() && !whitening && !fx_on && !elec_on) {
            return;
        }
        let level = inp.energy.clamp(0.0, 1.0);
        let edge = level * n as f32;
        // ---- fill colour: rotate the preset's colours so their mean hue (weighted by colourfulness) is this session's hue
        if let Some(target) = look.fill_hue {
            let (mut sx, mut sy) = (0.0f32, 0.0f32);
            for (i, p) in self.frame.iter().enumerate() {
                let cover = (edge - i as f32).clamp(0.0, 1.0);
                if cover <= 0.0 {
                    break;
                }
                let (h, w) = hue_of(*p);
                sx += h.to_radians().cos_d() * w * cover;
                sy += h.to_radians().sin_d() * w * cover;
            }
            if sx.abs() + sy.abs() > 1e-4 {
                // the circular mean hue of the fill this frame
                let mean = libm::atan2f(sy, sx).to_degrees();
                let delta = (target - mean + 540.0).rem_euclid(360.0) - 180.0;
                for (i, p) in self.frame.iter_mut().enumerate() {
                    let cover = (edge - i as f32).clamp(0.0, 1.0);
                    if cover <= 0.0 {
                        break;
                    }
                    let r = rotate_hue(*p, delta * cover);
                    *p = [r[0].max(0.0), r[1].max(0.0), r[2].max(0.0)];
                }
            }
        }
        // ---- low flame: follows the live voice level (any sound that reaches the meter, speech
        // included) and the decaying shout glow (a detected shout)
        // ordinary speech (the voice level) moves it only a little; a detected shout (`shout`) is what lifts it
        let target = (inp.shout_level * SPEECH_FLAME_SHARE).max(inp.shout).clamp(0.0, 1.0);
        let tau = if target > self.flame { 0.12 } else { 0.7 };
        self.flame += (target - self.flame) * (1.0 - (-dt / tau).exp_d());
        if look.low_flame > 0.0 {
            self.flame_phase += dt * (1.2 + 5.0 * self.flame);
            let k = look.low_flame.clamp(0.0, 2.0);
            let hue = look.fill_hue.or_else(|| self.look.accents().first().copied()).unwrap_or(20.0);
            let hot = hsv(hue, 0.9, 1.0);
            let reach = (0.08 + 0.27 * self.flame) * n as f32;
            let level = (FLAME_BASE + 0.75 * self.flame) * k.min(1.5);
            for i in 0..n {
                let cover = 1.0 - (edge - i as f32).clamp(0.0, 1.0);
                let h = i as f32 / reach.max(1.0);
                if cover <= 0.0 || h >= 1.0 {
                    continue;
                }
                let fl = 0.55 + 0.45 * (self.flame_phase * 3.0 - i as f32 * 0.55 + self.rig.cf * 2.0).sin_d();
                let fl = fl * (0.8 + 0.2 * (self.flame_phase * 7.3 + i as f32 * 1.7).sin_d());
                let w = (1.0 - h).powf_d(1.5) * fl * level * cover;
                for c in 0..3 {
                    self.frame[i][c] += hot[c] * w;
                }
            }
        }
        // ---- fill emphasis
        self.fx.track(&self.frame, dt);
        let alive = look.alive.clamp(0.0, 1.0);
        let boost = look.fill_boost.clamp(0.0, 2.0);
        if boost > 0.0 && edge > 0.0 {
            self.close_fill_holes(edge);
            let lift = boost.min(1.0);
            for (i, p) in self.frame.iter_mut().enumerate() {
                let cover = (edge - i as f32).clamp(0.0, 1.0);
                if cover <= 0.0 {
                    break;
                }
                let m = p[0].max(p[1]).max(p[2]);
                if m > 0.02 {
                    // alive: the gain comes from the LED's slow average, so its own flicker is kept; a dip never goes
                    // below FLOOR of that average
                    let avg = self.fx.avg(i);
                    let reference = m + (avg - m) * alive;
                    let gain = (1.0 / reference.max(0.02)).clamp(1.0, FILL_MAX_GAIN);
                    let mut g = 1.0 + (gain - 1.0) * lift * cover;
                    if alive > 0.0 {
                        g = g.min(1.0 / m);
                        // the emphasised fill is at full level: a dip of the preset's own animation stays above FLOOR of that
                        let floor = super::shoutfx::FLOOR * alive * lift * cover;
                        if m * g < floor {
                            g = floor / m;
                        }
                    }
                    for c in p.iter_mut() {
                        *c *= g;
                    }
                }
                // leading edge: whiter and brighter the closer it is to the edge
                let behind = edge - i as f32 - 0.5;
                if behind < EDGE_LEN {
                    let e = (1.0 - behind.max(0.0) / EDGE_LEN).powi(2) * cover * (0.35 * boost).min(0.7);
                    for c in p.iter_mut() {
                        *c += (1.0 - *c) * e;
                    }
                }
            }
        }
        // ---- brightening: from `white_point` the fill desaturates toward white and ends as a strong white at full
        if whitening {
            let t = ((level - look.white_point) / (1.0 - look.white_point).max(1e-3)).clamp(0.0, 1.0);
            let w = t.powf_d(look.white_exp.max(0.1));
            if w > 0.0 {
                for (i, p) in self.frame.iter_mut().enumerate() {
                    let cover = (edge - i as f32).clamp(0.0, 1.0);
                    if cover <= 0.0 {
                        break;
                    }
                    for c in p.iter_mut() {
                        *c += (1.0 - *c) * w * cover;
                    }
                }
            }
        }
        // ---- build-up: the fill flickers at a rate that follows the fill (before the sparks and arcs, which stay bright)
        if look.flicker > 0.0 {
            self.elec.flicker(&mut self.frame, level, dt, look.flicker, look.flicker_dir);
        }
        // ---- life that grows with the bar: flicker, sparks and crackle, arcs, pulse and strobe
        if fx_on {
            self.fx.finish(&mut self.frame, level, dt, look.alive, look.sparks, look.charge);
        }
        // ---- build-up: electricity from about half the fill, on top of everything
        if look.electric > 0.0 {
            self.elec.electric(&mut self.frame, level, dt, look.electric, self.look.accents());
        }
    }

    /// The filled part reads as one continuous bar: a dark LED inside it (retro_arcade's gaps between its
    /// pixel blocks) takes the colour of the nearest lit LEDs below and above, blended by distance (only the
    /// one below near the fill top). On the screen those gaps are thin lines under the column glow; on the
    /// 180-LED strip they were 4 black LEDs every 15 (Yarden 5.12: "empty parts").
    fn close_fill_holes(&mut self, edge: f32) {
        let top = (edge.ceil() as usize).min(self.frame.len());
        let lit = |p: &[f32; 3]| p[0].max(p[1]).max(p[2]) >= FILL_HOLE;
        let mut below: Option<usize> = None;
        let mut i = 0;
        while i < top {
            if lit(&self.frame[i]) {
                below = Some(i);
                i += 1;
                continue;
            }
            let end = (i..top).find(|&j| lit(&self.frame[j]));
            let (a, b) = (below.map(|k| self.frame[k]), end.map(|k| self.frame[k]));
            for j in i..end.unwrap_or(top) {
                let c = match (a, b, below, end) {
                    (Some(a), Some(b), Some(ka), Some(kb)) => {
                        let t = (j - ka) as f32 / (kb - ka) as f32;
                        [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t]
                    }
                    (Some(a), None, ..) => a,
                    (None, Some(b), ..) => b,
                    _ => continue,
                };
                self.frame[j] = c;
            }
            i = end.unwrap_or(top);
        }
    }

    /// The preset's own random punch effects on or off (default on here; the FIGHT scene turns them off).
    pub fn with_punch_fx(mut self, on: bool) -> Self {
        self.punch_fx = on;
        self
    }

    /// Heavies draw the six heavy signatures instead of this preset's own heavies.
    pub fn with_signatures(mut self, on: bool) -> Self {
        self.signatures = on;
        self
    }

    /// Live effects (tests).
    #[cfg(test)]
    pub fn fx(&self) -> &[Fx] {
        &self.rig.fx
    }

    fn punch(&mut self, power: f32, id: u64) {
        let p = power / 100.0;
        let tier = if power >= HEAVY_AT {
            Tier::Heavy
        } else if power >= HOOK_AT {
            Tier::Hook
        } else {
            Tier::Jab
        };
        let r = &mut self.rig;
        // combo: punches less than 2 s apart
        self.combo = if self.t - self.last_punch_t < 2.0 { self.combo + 1 } else { 1 };
        self.last_punch_t = self.t;
        let esc = clamp01(0.6 * ((self.combo as f32 - 1.0) / 5.0).min(1.0) + 0.4 * r.rage);
        r.rage = (r.rage + 0.08 + 0.4 * p * p).min(1.0);
        if !self.punch_fx && !(self.signatures && tier == Tier::Heavy) {
            return;
        }

        let mut rng = Rng::seeded(id, self.id as u64 + 1);
        // `led.heavy_signatures`: a heavy is one of the six signatures instead of the preset's own heavies
        let sig = self.signatures && tier == Tier::Heavy;
        let kinds = if sig { &signatures::KINDS[..] } else { self.look.kinds(tier) };
        let ti = tier_idx(tier);
        let kind = pick_kind(kinds, self.last_kind[ti], esc, &mut rng);
        self.last_kind[ti] = Some(kind);

        let accents = self.look.accents();
        let mut hue = kinds[kind].hue;
        if tier != Tier::Heavy {
            self.accent = (self.accent + 1 + (rng.next_f32() * (accents.len() - 1) as f32) as usize) % accents.len();
            hue = accents[self.accent];
        }
        let cols = r.cols;
        let mut col = 0;
        if tier == Tier::Jab {
            col = (self.jab_col + 1 + (rng.next_f32() * (cols.max(2) - 1) as f32) as usize) % cols;
            self.jab_col = col;
        }
        let dir = if rng.next_f32() < 0.5 { 1.0 } else { -1.0 };
        let x0 = 0.38 + 0.16 * rng.next_f32();
        let seed = rng.next_f32() * 1000.0;
        let dur = kinds[kind].dur * if tier == Tier::Heavy { 1.0 + 0.3 * esc } else { 1.0 };
        self.spawn(Fx { tier, kind, hue: safe_hue(hue), x0, seed, col, dir, k: p, t0: self.t, dur, esc, sig });
    }

    fn spawn(&mut self, f: Fx) {
        if self.rig.fx.len() >= MAX_FX {
            self.rig.fx.remove(0);
        }
        self.rig.fx.push(f);
    }

    fn shout_fx(&mut self, intensity: f32) {
        self.shouts += 1;
        let mut rng = Rng::seeded(self.shouts, 977 + self.id as u64);
        let kinds = self.look.kinds(Tier::Shout);
        let dur = kinds[0].dur * (0.8 + 0.4 * intensity);
        let x0 = 0.25 + 0.5 * rng.next_f32();
        self.spawn(Fx {
            tier: Tier::Shout,
            kind: 0,
            hue: 172.0,
            x0,
            seed: rng.next_f32() * 1000.0,
            col: 0,
            dir: 1.0,
            k: intensity,
            t0: self.t,
            dur,
            esc: 0.0,
            sig: false,
        });
    }
}

impl Layer for PresetLayer {

    fn render(&mut self, ctx: &Ctx, out: &mut [Px]) {
        let dt = ctx.dt.max(0.0);
        self.t += dt;
        let t = self.t;
        self.rig.now = t;
        let inp = ctx.inputs;

        // shouts: a rising edge of the decaying glow is a new shout
        if inp.shout > self.prev_shout + SHOUT_EDGE {
            match self.mode {
                Mode::Shout => {
                    self.rig.shout_waves.push((t, inp.shout));
                    if self.rig.shout_waves.len() > 12 {
                        self.rig.shout_waves.remove(0);
                    }
                }
                Mode::Fight => self.shout_fx(inp.shout),
            }
        }
        self.prev_shout = inp.shout;

        self.rig.clear_all();
        match self.mode {
            Mode::Shout => self.look.shout(&mut self.rig, t, inp.energy),
            Mode::Fight => {
                let seen = self.last_punch;
                for p in inp.punches.iter().filter(|p| p.id > seen) {
                    self.last_punch = self.last_punch.max(p.id);
                    self.punch(p.power, p.id);
                }
                self.look.fight(&mut self.rig, t);
                // the FIGHT ambient look is its own switch (`led.fight_ambient`, Controls "FIGHT background look"): 0 = dark between punches
                let k = inp.fx.ambient.clamp(0.0, 2.0);
                if k != 1.0 {
                    for px in self.rig.buf.iter_mut() {
                        *px = [px[0] * k, px[1] * k, px[2] * k];
                    }
                }
                self.rig.clear_fx();
                let fxs = std::mem::take(&mut self.rig.fx);
                for f in &fxs {
                    let a = t - f.t0;
                    if a < 0.0 || a > f.dur || (f.tier == Tier::Jab && f.col != self.rig.col) {
                        continue;
                    }
                    if f.sig {
                        signatures::draw(&mut self.rig, f, a);
                    } else {
                        self.look.fx(&mut self.rig, f, a);
                    }
                }
                self.rig.fx = fxs;
                self.rig.fx.retain(|f| t - f.t0 < f.dur);
            }
        }
        self.rig.shout_waves.retain(|(t0, _)| t - t0 < 1.2);
        self.rig.rage *= 0.72f32.powf_d(dt);
        self.rig.stage_kick *= 0.02f32.powf_d(dt);

        self.rig.compose(&mut self.frame, self.mode == Mode::Fight);
        if self.mode == Mode::Shout {
            self.shout_look_pass(inp, dt);
        }
        let n = self.frame.len().max(1) as f32;
        let mean = self.frame.iter().map(|p| p[0] + p[1] + p[2]).sum::<f32>() / (3.0 * n);
        let k = if mean > FRAME_CAP { FRAME_CAP / mean } else { 1.0 };
        for (o, p) in out.iter_mut().zip(&self.frame) {
            *o = Px::opaque([clamp01(p[0] * k), clamp01(p[1] * k), clamp01(p[2] * k)]);
            if !(o.r.is_finite() && o.g.is_finite() && o.b.is_finite()) {
                *o = Px::opaque([0.0; 3]);
            }
        }
    }
}

#[cfg(test)]
mod fill_hue_tests {
    use super::*;

    /// The brain steps the seed by 1 per session (wled_manager `next_fill_seed`), like the simulator's brainleds.js.
    #[test]
    fn consecutive_session_hues_differ_by_at_least_72_deg() {
        let mut prev = fill_hue_for(0);
        for seed in 1..=(2 * FILL_HUES.len() as u32 + 1) {
            let h = fill_hue_for(seed);
            let d = (h - prev).abs();
            let d = d.min(360.0 - d);
            assert!(d >= 72.0, "seed {seed}: {prev} -> {h} is only {d} deg apart");
            prev = h;
        }
        // across the u32 wrap too (8 divides 2^32, so the palette cycle stays aligned)
        let d = (fill_hue_for(u32::MAX) - fill_hue_for(0)).abs();
        assert!(d.min(360.0 - d) >= 72.0);
    }

    /// The simulator sequence from a fresh session counter of 0 (brainleds.js: +1 per session, FILL_HUES order).
    #[test]
    fn sequence_matches_simulator_palette_order() {
        let got: Vec<f32> = (0..8).map(fill_hue_for).collect();
        assert_eq!(got, vec![68.0, 215.0, 48.0, 330.0, 105.0, 28.0, 232.0, 140.0]);
    }
}
