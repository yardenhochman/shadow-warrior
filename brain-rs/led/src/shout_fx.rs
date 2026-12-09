//! The SHOUT stage look (Yarden 6.12, approved in the LED lab): a port of `simulator/web/lab/effects/shout.js`.
//!
//! A solid fill from LED 0 to the bar level (`Inputs::energy`) in one colour, whitening as it rises, with a bright head,
//! and on top of it, each with its own range of the bar (start, peak, end) and rate:
//!
//! * **flicker** (`flick*`): dips of the head, the whole line, or a per-LED shimmer toward black or a colour (rotation);
//!   `flickOver` applies the dip after the sparks and bolts so it hides them too;
//! * **sparks** (`spark*`): short points or arcs at random places inside the fill (`sparkSync` 1 = one shared list on every
//!   column, 0 = random per column);
//! * **rising bolts** (`bolt*`): a bright head climbing from LED 0 with a fading tail (`boltSync` 1 = the same bolts on every
//!   column, 0 = per column);
//! * **colour cycle** (`cyc*`): the fill moving between 2-3 colours (whole line, a rising wave, or jumps of at most 3/s); its rate
//!   accelerates along `cycCurve`, but from `cycSlowAt` (0.9; 1 = off) it eases down to one colour per `cycSlowSec` (0.5 s) and stays there
//!   until `cycEnd` (Yarden 9.12: "toward the end slower, at least half a second per colour", [`cyc_rate`]);
//! * **end sequence** at a full bar (`blast` > 0): `blinkN` whole-strip blackouts at most 3/s that cover every effect, a
//!   red/orange fireball, a white mushroom (stem + swelling cap), fireworks. [`ShoutFxParams::end_sec`] is its length: the
//!   game starts FIGHT only after it.
//!
//! The parameters keep the lab's names ([`ShoutFxParams::set`]), so a lab export `{"effect":"shout","params":{...}}` applies
//! key by key ([`ShoutFxParams::set`]; the brain's `led.shout_fx` and the simulator's `led.shout_fx` hold that object). Randomness comes from a seeded generator, so the brain and the simulator agree in
//! colours, timing and phases, not in where each spark lands.
use crate::math::DetMath;
use crate::presets::PresetId;

macro_rules! shout_params {
    (nums { $($nf:ident $nk:literal $nd:expr,)* } cols { $($cf:ident $ck:literal $cd:literal,)* }) => {
        /// The SHOUT look's tunables, lab names in [`ShoutFxParams::KEYS`]. Colours are RGB 0..1.
        #[derive(Clone, Debug, PartialEq)]
        pub struct ShoutFxParams { $(pub $nf: f32,)* $(pub $cf: [f32; 3],)* }

        impl Default for ShoutFxParams {
            /// Yarden's tuned values from the lab (6.12): his saved SHOUT settings on top of the lab's defaults (whiten 0.42, head-only
            /// flicker, flicker ramp from 85 %, the flying white head).
            fn default() -> Self {
                ShoutFxParams { $($nf: $nd,)* $($cf: hex_rgb($cd).expect("default colour"),)* }
            }
        }

        impl ShoutFxParams {
            /// Every lab key (`shout.js` `params[].key`).
            pub const KEYS: &'static [&'static str] = &[$($nk,)* $($ck,)*];

            /// Set one parameter by its lab key: a number, or a colour as `#rrggbb`. Unknown keys and wrong types are
            /// refused (false); numbers are clamped by [`Self::clamped`] when the renderer takes them.
            pub fn set(&mut self, key: &str, value: ParamValue<'_>) -> bool {
                match (key, value) {
                    $(($nk, ParamValue::Num(v)) if v.is_finite() => { self.$nf = v; true },)*
                    $(($ck, ParamValue::Colour(h)) => match hex_rgb(h) { Some(c) => { self.$cf = c; true } None => false },)*
                    _ => false,
                }
            }

            /// Every parameter as (lab key, value), colours as `#rrggbb` (the lab's export, for the parity check and the sim).
            pub fn entries(&self) -> Vec<(&'static str, String)> {
                let mut v: Vec<(&'static str, String)> = Vec::new();
                $(v.push(($nk, format!("{}", self.$nf)));)*
                $(v.push(($ck, rgb_hex(self.$cf)));)*
                v
            }
        }
    };
}

shout_params! {
    nums {
        use_scene "useScene" 0.0,
        whiten "whiten" 0.42,
        whiten_from "whitenFrom" 0.0,
        whiten_to "whitenTo" 1.0,
        whiten_curve "whitenCurve" 1.5,
        full_white "fullWhite" 1.0,
        full_white_at "fullWhiteAt" 0.995,
        lo "lo" 1.0,
        hi "hi" 1.0,
        head_white "headWhite" 1.0,
        flick_style "flickStyle" 2.0,
        flicker_at "flickerAt" 0.7,
        ramp_at "rampAt" 0.85,
        flicker_end "flickerEnd" 1.0,
        hz_slow "hzSlow" 1.0,
        hz_mid "hzMid" 8.0,
        hz_fast "hzFast" 14.0,
        depth_slow "depthSlow" 1.0,
        flick_off_ms "flickOffMs" 0.0,
        flick_to "flickTo" 0.0,
        flick_over "flickOver" 0.0,
        flick_cols "flickCols" 0.0,
        depth_fast "depthFast" 0.7,
        spark_on "sparkOn" 1.0,
        spark_sync "sparkSync" 0.0,
        spark_at "sparkAt" 0.1,
        spark_peak_at "sparkPeakAt" 0.65,
        spark_end "sparkEnd" 0.65,
        spark_curve "sparkCurve" 1.5,
        spark_rate_min "sparkRateMin" 4.0,
        spark_rate "sparkRate" 30.0,
        spark_life "sparkLife" 0.35,
        spark_crackle "sparkCrackle" 0.0,
        bolt_sync "boltSync" 0.0,
        bolt_on "boltOn" 1.0,
        bolt_at "boltAt" 0.65,
        bolt_peak_at "boltPeakAt" 0.85,
        bolt_end "boltEnd" 0.95,
        bolt_curve "boltCurve" 2.0,
        bolt_rate_min "boltRateMin" 2.0,
        bolt_rate "boltRate" 10.0,
        bolt_random "boltRandom" 0.7,
        bolt_speed_var "boltSpeedVar" 0.3,
        bolt_speed "boltSpeed" 225.0,
        bolt_tail "boltTail" 19.0,
        cyc_mode "cycMode" 1.0,
        cyc_count "cycCount" 3.0,
        cyc_at "cycAt" 0.5,
        cyc_end "cycEnd" 0.99,
        cyc_mix "cycMix" 1.0,
        cyc_hz_min "cycHzMin" 0.3,
        cyc_hz "cycHz" 1.75,
        cyc_curve "cycCurve" 1.5,
        cyc_wave "cycWave" 60.0,
        cyc_slow_at "cycSlowAt" 0.9,
        cyc_slow_sec "cycSlowSec" 0.5,
        blast "blast" 2.2,
        blink_n "blinkN" 2.0,
        blink_hz "blinkHz" 2.7,
        blink_off_ms "blinkOffMs" 150.0,
        fire_sec "fireSec" 0.37,
        mush_sec "mushSec" 0.5,
        cap_len "capLen" 45.0,
        stem_bri "stemBri" 0.45,
        fw_sec "fwSec" 1.25,
        fw_bursts "fwBursts" 15.0,
        fw_parts "fwParts" 10.0,
        fw_speed "fwSpeed" 70.0,
        fw_gravity "fwGravity" 70.0,
        cap_on "capOn" 1.0,
        cap_max_lift "capMaxLift" 0.1,
        cap_base_lift "capBaseLift" 0.35,
        cap_rise_ms "capRiseMs" 80.0,
        cap_fall_ms "capFallMs" 350.0,
        cap_curve "capCurve" 1.0,
        cap_gap "capGap" 0.0,
        cap_trail_bri "capTrailBri" 0.3,
        cap_snap "capSnap" 1.0,
        cap_at "capAt" 0.0,
        cap_end "capEnd" 1.0,
    }
    cols {
        fill_color "fillColor" "#ffd500",
        flick_color "flickColor" "#ff00c8",
        flick_c1 "flickC1" "#ffffff",
        flick_c2 "flickC2" "#bfd9ff",
        flick_c3 "flickC3" "#000000",
        spark_color "sparkColor" "#bfd9ff",
        bolt_color "boltColor" "#bfd9ff",
        cyc_c1 "cycC1" "#ffd500",
        cyc_c2 "cycC2" "#ff3800",
        cyc_c3 "cycC3" "#40ff14",
        fire_c1 "fireC1" "#ff1e00",
        fire_c2 "fireC2" "#ff8a00",
        mush_color "mushColor" "#ffffff",
        fw_c1 "fwC1" "#ffd500",
        fw_c2 "fwC2" "#ffffff",
        fw_c3 "fwC3" "#ff5a00",
    }
}

/// A lab param value: a slider number or a colour (`#rrggbb`).
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum ParamValue<'a> {
    Num(f32),
    Colour(&'a str),
}

/// `#rrggbb` -> RGB 0..1.
pub fn hex_rgb(h: &str) -> Option<[f32; 3]> {
    let h = h.strip_prefix('#')?;
    if h.len() != 6 || !h.is_ascii() {
        return None;
    }
    let ch = |i: usize| u8::from_str_radix(&h[i..i + 2], 16).ok().map(|v| v as f32 / 255.0);
    Some([ch(0)?, ch(2)?, ch(4)?])
}

fn rgb_hex(c: [f32; 3]) -> String {
    let b = |v: f32| (v.clamp(0.0, 1.0) * 255.0).round() as u8;
    format!("#{:02x}{:02x}{:02x}", b(c[0]), b(c[1]), b(c[2]))
}

/// Whole-strip blackouts of the end sequence and whole-line flicker / colour jumps: at most this many a second
/// (photosensitivity; the lab's cap).
pub const MAX_STRIP_FLASH_HZ: f32 = 3.0;
/// Head-only flicker (one LED): at most this many dips a second.
pub const MAX_HEAD_FLICK_HZ: f32 = 8.0;
/// The fill band (a share of the bar) over which the colour cycle eases down to its slow end rate, ending at `cycSlowAt`.
pub const CYC_SLOW_BAND: f32 = 0.05;
/// A bar at least this full fires the end sequence (the lab's 0.999); it re-arms below [`REARM_BELOW`].
const FIRE_AT: f32 = 0.999;
const REARM_BELOW: f32 = 0.9;
/// The fireworks' physics is written for this phase length (Yarden's 2.5 s until 8.12); `fw_sec` plays it faster or slower.
const FW_REF_SEC: f32 = 2.5;
/// The share of the fireworks phase, at its end, over which what is left fades to black.
const FW_END_FADE: f32 = 0.2;

impl ShoutFxParams {
    /// Seconds the end sequence lasts (shout.js `endSec`): the game waits this long after a full bar before FIGHT.
    pub fn end_sec(&self) -> f32 {
        let p = self.clamped();
        if p.blast > 0.0 {
            p.blink_sec() + p.fire_sec + p.mush_sec + p.fw_sec
        } else {
            0.5
        }
    }

    /// Seconds from the start of the end sequence to its fireball's first frame (after the blackouts), `None` without
    /// an end sequence (`blast` 0): where the fight-start sound's hit belongs.
    pub fn fire_at(&self) -> Option<f32> {
        let p = self.clamped();
        (p.blast > 0.0).then(|| p.blink_sec())
    }

    fn blink_sec(&self) -> f32 {
        if self.blink_n > 0.0 {
            self.blink_n / self.blink_hz.min(MAX_STRIP_FLASH_HZ)
        } else {
            0.0
        }
    }

    /// The values the renderer uses: each clamped to the lab slider's range (non-finite ones back to the default), the
    /// discrete ones rounded.
    pub fn clamped(&self) -> ShoutFxParams {
        let d = ShoutFxParams::default();
        let mut p = self.clone();
        macro_rules! c {
            ($($f:ident $lo:literal $hi:literal),* $(,)?) => { $( p.$f = if p.$f.is_finite() { p.$f.clamp($lo, $hi) } else { d.$f }; )* };
        }
        c!(use_scene 0.0 1.0, whiten 0.0 1.0, whiten_from 0.0 1.0, whiten_to 0.0 1.0, whiten_curve 0.3 4.0, full_white 0.0 1.0,
            full_white_at 0.5 1.0, lo 0.0 1.0, hi 0.0 1.0, head_white 0.0 1.0, flick_style 0.0 3.0, flicker_at 0.0 1.0, ramp_at 0.0 1.0,
            flicker_end 0.0 1.0, hz_slow 0.0 25.0, hz_mid 0.0 25.0, hz_fast 0.0 25.0, depth_slow 0.0 1.0, flick_off_ms 0.0 400.0,
            flick_to 0.0 3.0, flick_over 0.0 1.0, flick_cols 0.0 1.0, depth_fast 0.0 1.0, spark_on 0.0 2.0, spark_sync 0.0 1.0,
            spark_at 0.0 1.0, spark_peak_at 0.0 1.0, spark_end 0.0 1.0, spark_curve 0.3 4.0, spark_rate_min 0.0 60.0, spark_rate 0.0 60.0,
            spark_life 0.05 1.5, spark_crackle 0.0 20.0, bolt_sync 0.0 1.0, bolt_on 0.0 1.0, bolt_at 0.0 1.0, bolt_peak_at 0.0 1.0,
            bolt_end 0.0 1.0, bolt_curve 0.3 4.0, bolt_rate_min 0.0 10.0, bolt_rate 0.0 10.0, bolt_random 0.0 1.0, bolt_speed_var 0.0 0.8,
            bolt_speed 10.0 400.0, bolt_tail 2.0 60.0, cyc_mode 0.0 3.0, cyc_count 2.0 3.0, cyc_at 0.0 1.0, cyc_end 0.0 1.0, cyc_mix 0.0 1.0,
            cyc_hz_min 0.0 6.0, cyc_hz 0.0 6.0, cyc_curve 0.3 4.0, cyc_wave 10.0 180.0, cyc_slow_at 0.0 1.0, cyc_slow_sec 0.1 3.0, blast 0.0 10.0, blink_n 0.0 6.0, blink_hz 0.5 3.0,
            blink_off_ms 0.0 300.0, fire_sec 0.0 2.0, mush_sec 0.0 3.0, cap_len 1.0 180.0, stem_bri 0.0 1.0, fw_sec 0.0 6.0,
            fw_bursts 0.0 40.0, fw_parts 0.0 30.0, fw_speed 0.0 200.0, fw_gravity 0.0 200.0, cap_on 0.0 1.0, cap_max_lift 0.0 0.5,
            cap_base_lift 0.0 1.0, cap_rise_ms 0.0 1000.0, cap_fall_ms 0.0 2000.0, cap_curve 0.3 4.0, cap_gap 0.0 1.0, cap_trail_bri 0.0 1.0,
            cap_snap 0.0 1.0, cap_at 0.0 1.0, cap_end 0.0 1.0);
        for f in [&mut p.flick_style, &mut p.flick_to, &mut p.spark_on, &mut p.cyc_mode, &mut p.cyc_count, &mut p.blink_n, &mut p.fw_bursts, &mut p.fw_parts] {
            *f = f.round();
        }
        for f in [&mut p.use_scene, &mut p.cap_on, &mut p.cap_gap, &mut p.cap_snap, &mut p.full_white, &mut p.flick_over, &mut p.flick_cols, &mut p.spark_sync, &mut p.bolt_sync, &mut p.bolt_on] {
            *f = if *f >= 0.5 { 1.0 } else { 0.0 };
        }
        p
    }
}

/// The scene colour of the fill when `useScene` is 1 (lab `fxlib.js` SCENES `shout`; no preset = classic).
pub fn scene_shout_colour(preset: Option<PresetId>) -> [f32; 3] {
    match preset {
        Some(PresetId::Inferno) => [1.0, 0.42, 0.0],
        Some(PresetId::Storm) => [0.12, 0.30, 1.0],
        Some(PresetId::NeonDojo) => [1.0, 0.08, 0.62],
        Some(PresetId::IceGhost) => [0.5, 0.68, 1.0],
        Some(PresetId::RetroArcade) => [0.25, 1.0, 0.08],
        None => [1.0, 0.22, 0.0],
    }
}

/// xorshift64*: a small seeded generator, the same sequence on every target.
#[derive(Clone, Debug)]
pub struct Rng(u64);

impl Rng {
    pub fn new(seed: u64) -> Rng {
        Rng(seed.wrapping_mul(0x9E37_79B9_7F4A_7C15) | 1)
    }
    /// Uniform in [0, 1), like `Math.random()`.
    pub fn next(&mut self) -> f32 {
        let mut x = self.0;
        x ^= x >> 12;
        x ^= x << 25;
        x ^= x >> 27;
        self.0 = x;
        ((x.wrapping_mul(0x2545_F491_4F6C_DD1D) >> 40) as f32) / (1u64 << 24) as f32
    }
}

fn lerp(a: f32, b: f32, k: f32) -> f32 {
    a + (b - a) * k
}
fn lerp3(a: [f32; 3], b: [f32; 3], k: f32) -> [f32; 3] {
    [lerp(a[0], b[0], k), lerp(a[1], b[1], k), lerp(a[2], b[2], k)]
}
fn smooth(x: f32) -> f32 {
    let x = x.clamp(0.0, 1.0);
    x * x * (3.0 - 2.0 * x)
}

/// Strength 0..1 of an effect with its own range: none outside [from, end], growing from `from` to `peak` along `curve`.
fn strength(x: f32, from: f32, peak: f32, end: f32, curve: f32) -> Option<f32> {
    if x < from || x > end {
        return None;
    }
    Some(((x - from) / (peak - from).max(1e-3)).clamp(0.0, 1.0).powf_d(curve))
}

/// Flicker rate (Hz, before the caps) and depth at bar level `x`.
fn flick(p: &ShoutFxParams, x: f32) -> Option<(f32, f32)> {
    if x < p.flicker_at || x > p.flicker_end {
        return None;
    }
    let mid = (p.depth_slow + p.depth_fast) / 2.0;
    if x < p.ramp_at {
        let k = (x - p.flicker_at) / (p.ramp_at - p.flicker_at).max(1e-3);
        return Some((lerp(p.hz_slow, p.hz_mid, k), lerp(p.depth_slow, mid, k)));
    }
    let k = ((x - p.ramp_at) / (1.0 - p.ramp_at).max(1e-3)).clamp(0.0, 1.0);
    let k = k * k;
    Some((lerp(p.hz_mid, p.hz_fast, k), lerp(mid, p.depth_fast, k)))
}

/// The colour cycle's rate (cycles of the whole palette per second) at bar level `x` once the slow end is applied (Yarden 9.12: "toward the
/// end slower, at least half a second per colour"): `hz` (the rate of the old curve) eases, smoothstep over the [`CYC_SLOW_BAND`] below `cycSlowAt`,
/// to one palette colour per `cycSlowSec` (`1 / (cycCount x cycSlowSec)`) and stays there up to `cycEnd`. The phase integrates this rate, so the
/// colour never jumps. `cycSlowAt` 1 or more is off; below `cycSlowAt - CYC_SLOW_BAND` the rate is `hz` exactly.
fn cyc_rate(p: &ShoutFxParams, x: f32, hz: f32) -> f32 {
    if p.cyc_slow_at >= 1.0 {
        return hz;
    }
    let s = ((x - (p.cyc_slow_at - CYC_SLOW_BAND)) / CYC_SLOW_BAND).clamp(0.0, 1.0);
    if s <= 0.0 {
        return hz;
    }
    let slow = 1.0 / (p.cyc_count.max(1.0) * p.cyc_slow_sec.max(0.05));
    lerp(hz, slow, s * s * (3.0 - 2.0 * s))
}

fn cyc_colour(cols: &[[f32; 3]], u: f32, hard: bool) -> [f32; 3] {
    let m = cols.len();
    let q = u.rem_euclid(1.0) * m as f32;
    let i = (q.floor() as usize) % m;
    if hard {
        return cols[i];
    }
    let (a, b, k) = (cols[i], cols[(i + 1) % m], q - q.floor());
    lerp3(a, b, k * k * (3.0 - 2.0 * k))
}

#[derive(Clone, Copy, Debug)]
struct Arc {
    at: f32,
    len: f32,
    life: f32,
    age: f32,
}

#[derive(Clone, Copy, Debug)]
struct Bolt {
    pos: f32,
    speed: f32,
}

/// Sparks in flight and the spawn accumulator (one per column, or one shared by all with `sparkSync`).
#[derive(Clone, Debug, Default)]
pub struct Sparks {
    arcs: Vec<Arc>,
    acc: f32,
}

/// Rising bolts in flight and the time to the next (one per column, or shared with `boltSync`).
#[derive(Clone, Debug, Default)]
pub struct Bolts {
    bolts: Vec<Bolt>,
    next: Option<f32>,
}

impl Sparks {
    /// Spawn and age the sparks for one frame at bar level `x` with `lit` LEDs lit (shout.js order).
    fn advance(&mut self, p: &ShoutFxParams, x: f32, lit: usize, dt: f32, rng: &mut Rng) {
        let sk = if p.spark_on > 0.0 && lit > 4 { strength(x, p.spark_at, p.spark_peak_at, p.spark_end, p.spark_curve) } else { None };
        match sk {
            Some(k) => {
                self.acc += dt * lerp(p.spark_rate_min, p.spark_rate, k);
                while self.acc >= 1.0 {
                    self.acc -= rng.next() * 1.2 + 0.4; // irregular spacing
                    let life = p.spark_life * (0.7 + 0.6 * rng.next());
                    let len = if p.spark_on >= 2.0 { 3.0 + (rng.next() * 6.0).floor() } else { 1.0 };
                    let at = (rng.next() * (lit as f32 - len).max(1.0)).floor();
                    self.arcs.push(Arc { at, len, life, age: 0.0 });
                }
            }
            None => self.acc = 0.0,
        }
    }

    fn age(&mut self, dt: f32) {
        self.arcs.retain_mut(|a| {
            a.age += dt;
            a.age < a.life
        });
    }

    pub fn len(&self) -> usize {
        self.arcs.len()
    }

    pub fn is_empty(&self) -> bool {
        self.arcs.is_empty()
    }
}

impl Bolts {
    fn advance(&mut self, p: &ShoutFxParams, x: f32, lit: usize, dt: f32, rng: &mut Rng) {
        let bk = if p.bolt_on > 0.0 && lit > 4 { strength(x, p.bolt_at, p.bolt_peak_at, p.bolt_end, p.bolt_curve) } else { None };
        match bk {
            Some(k) => {
                let rate = lerp(p.bolt_rate_min, p.bolt_rate, k);
                // a random first gap, so separate columns do not fire together
                let next = self.next.unwrap_or_else(|| rng.next() / rate.max(0.05)) - dt;
                self.next = Some(next);
                if rate > 0.01 && next <= 0.0 {
                    let jitter = lerp(1.0, -libm::logf(1.0 - rng.next() * 0.999), p.bolt_random);
                    self.next = Some(jitter.clamp(0.12, 5.0) / rate);
                    let speed = p.bolt_speed * (1.0 + p.bolt_speed_var * (rng.next() * 2.0 - 1.0));
                    self.bolts.push(Bolt { pos: 0.0, speed });
                }
            }
            None => self.next = None,
        }
        for b in &mut self.bolts {
            b.pos += b.speed * dt;
        }
        let tail = p.bolt_tail;
        self.bolts.retain(|b| b.pos - tail < lit as f32);
    }

    pub fn len(&self) -> usize {
        self.bolts.len()
    }

    pub fn is_empty(&self) -> bool {
        self.bolts.is_empty()
    }

    /// Head positions (LEDs from LED 0).
    pub fn positions(&self) -> Vec<f32> {
        self.bolts.iter().map(|b| b.pos).collect()
    }
}

/// The bolts and sparks every column shares (`boltSync` / `sparkSync`), advanced once a frame by [`ShoutShared::advance`].
#[derive(Clone, Debug)]
pub struct ShoutShared {
    pub sparks: Sparks,
    pub bolts: Bolts,
    rng: Rng,
}

impl ShoutShared {
    pub fn new(seed: u64) -> Self {
        ShoutShared { sparks: Sparks::default(), bolts: Bolts::default(), rng: Rng::new(seed) }
    }

    /// One frame for the shared lists at bar level `energy` on a strip of `n` LEDs (the first column's length): what column
    /// 0 does in the lab before the others draw.
    pub fn advance(&mut self, p: &ShoutFxParams, energy: f32, n: usize, dt: f32) {
        let x = if energy.is_finite() { energy.clamp(0.0, 1.0) } else { 0.0 };
        let lit = lit_of(x, n);
        let dt = dt.max(0.0);
        if p.spark_sync > 0.0 {
            self.sparks.advance(p, x, lit, dt, &mut self.rng);
        }
        if p.bolt_sync > 0.0 {
            self.bolts.advance(p, x, lit, dt, &mut self.rng);
        }
        if p.spark_sync > 0.0 {
            self.sparks.age(dt);
        }
    }
}

fn lit_of(x: f32, n: usize) -> usize {
    if x > 0.0 && n > 0 {
        ((x * n as f32).ceil() as usize).clamp(1, n)
    } else {
        0
    }
}

#[derive(Clone, Copy, Debug)]
struct Firework {
    x: f32,
    v: f32,
    age: f32,
    life: f32,
    c: [f32; 3],
}

/// Which part of the end sequence plays (for tests and the parity check).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum EndPhase {
    Blink,
    Fireball,
    Mushroom,
    Fireworks,
}

/// The phase at `age` seconds into the end sequence, `None` after it.
pub fn end_phase(p: &ShoutFxParams, age: f32) -> Option<EndPhase> {
    let p = p.clamped();
    if p.blast <= 0.0 || age < 0.0 {
        return None;
    }
    let mut t = age;
    for (len, ph) in [(p.blink_sec(), EndPhase::Blink), (p.fire_sec, EndPhase::Fireball), (p.mush_sec, EndPhase::Mushroom), (p.fw_sec, EndPhase::Fireworks)] {
        if t < len {
            return Some(ph);
        }
        t -= len;
    }
    None
}

/// What drives the flying white head each frame (shout.js `inp.level` / `inp.mult` / `inp.cfg.shout_strong_max_mult`).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct ShoutDrive {
    /// The live voice level 0..1 (`Inputs::shout_level`).
    pub level: f32,
    /// The shout multiplier of the game's scoring, 1 = a normal shout, up to `max_mult` (`Inputs::shout_mult`).
    pub mult: f32,
    /// `shout_strong_max_mult`; not finite or not above 0 = the game's 2.
    pub max_mult: f32,
}

impl Default for ShoutDrive {
    /// Silence.
    fn default() -> Self {
        ShoutDrive { level: 0.0, mult: 1.0, max_mult: 2.0 }
    }
}

impl ShoutDrive {
    /// A shout is sounding now: the voice level is up (above 0.05), or the multiplier is above 1 (shout.js `capSounding`).
    pub fn sounding(&self) -> bool {
        (self.level.is_finite() && self.level > 0.05) || (self.mult.is_finite() && self.mult > 1.0)
    }

    /// Loudness 0..1 = (mult - 1) / (max - 1); a missing or NaN multiplier counts as 1 (shout.js `capLoud`).
    pub fn loud(&self) -> f32 {
        let mx = if self.max_mult.is_finite() && self.max_mult > 0.0 { self.max_mult } else { 2.0 }.max(1.0);
        let m = if self.mult.is_nan() { 1.0 } else { self.mult.min(mx) };
        if mx > 1.0 { ((m - 1.0) / (mx - 1.0)).clamp(0.0, 1.0) } else { 0.0 }
    }
}

/// How many LEDs the white head floats above its resting LED (lit - 1) at smoothed loudness `loud` (0..1), never past the
/// strip end (shout.js `capLift`).
pub fn cap_lift(p: &ShoutFxParams, n: usize, lit: usize, loud: f32) -> usize {
    let room = n.saturating_sub(lit);
    let want = (p.cap_max_lift * n as f32 * loud.clamp(0.0, 1.0)).round();
    (want.max(0.0) as usize).min(room)
}

/// The SHOUT look of one strip: its own flicker, colour cycle, end sequence and (unsynced) sparks and bolts.
pub struct ShoutFx {
    n: usize,
    rng: Rng,
    ph: f32,
    fi: usize,
    cph: f32,
    sparks: Sparks,
    bolts: Bolts,
    blast_age: Option<f32>,
    /// Smoothed loudness 0..1 behind the flying white head.
    cap_l: f32,
    fired: bool,
    fw: Vec<Firework>,
    fw_done: u32,
    buf: Vec<f32>,
    bytes: Vec<u8>,
}

impl ShoutFx {
    /// A strip of `n` LEDs; `seed` should differ per column so unsynced sparks and bolts differ.
    pub fn new(n: usize, seed: u64) -> Self {
        ShoutFx {
            n,
            rng: Rng::new(seed),
            ph: 0.0,
            fi: 0,
            cph: 0.0,
            sparks: Sparks::default(),
            bolts: Bolts::default(),
            blast_age: None,
            cap_l: 0.0,
            fired: false,
            fw: Vec::new(),
            fw_done: 0,
            buf: vec![0.0; n * 3],
            bytes: vec![0; n * 3],
        }
    }

    pub fn len(&self) -> usize {
        self.n
    }

    pub fn is_empty(&self) -> bool {
        self.n == 0
    }

    /// Seconds into the end sequence, `None` while it does not play.
    pub fn blast_age(&self) -> Option<f32> {
        self.blast_age
    }

    /// The smoothed loudness 0..1 that lifts the white head (0 with `capOn` 0 or in silence).
    pub fn cap_loudness(&self) -> f32 {
        self.cap_l
    }

    /// This strip's own bolts (with `boltSync` 0).
    pub fn bolts(&self) -> &Bolts {
        &self.bolts
    }

    /// One frame as RGB 0..1 (LED 0 first). `p` must be [`ShoutFxParams::clamped`]; `shared` holds the synced lists.
    pub fn render_f32(&mut self, p: &ShoutFxParams, preset: Option<PresetId>, energy: f32, dt: f32, shared: &ShoutShared, drive: ShoutDrive) -> &[f32] {
        let n = self.n;
        let dt = dt.max(0.0);
        let x = if energy.is_finite() { energy.clamp(0.0, 1.0) } else { 0.0 };
        let c = if p.use_scene > 0.0 { scene_shout_colour(preset) } else { p.fill_color };

        // the end sequence: its clock runs on its own, so it plays out even when the bar resets meanwhile
        let blink_sec = p.blink_sec();
        let blast_sec = blink_sec + p.fire_sec + p.mush_sec + p.fw_sec;
        if let Some(a) = self.blast_age {
            let a = a + dt;
            if a >= blast_sec {
                self.blast_age = None;
                self.fw.clear();
            } else {
                self.blast_age = Some(a);
            }
        }
        if x >= FIRE_AT && !self.fired {
            self.fired = true;
            self.blast_age = (p.blast > 0.0).then_some(0.0);
            self.fw.clear();
            self.fw_done = 0;
        } else if x < REARM_BELOW {
            self.fired = false;
        }

        let wk = ((x - p.whiten_from) / (p.whiten_to - p.whiten_from).max(1e-3)).clamp(0.0, 1.0).powf_d(p.whiten_curve);
        let all_white = p.full_white > 0.0 && x >= p.full_white_at;
        let w = if all_white { 1.0 } else { p.whiten * wk };
        let v = if all_white { 1.0 } else { lerp(p.lo, p.hi, x) };
        let hw = (w + p.head_white).min(1.0);
        let body = c.map(|ch| v * (ch + (1.0 - ch) * w));
        let head = c.map(|ch| ch + (1.0 - ch) * hw);
        let lit = lit_of(x, n);

        // the flying white head (capOn): the smoothed loudness of the shout drives how far the head LED floats above the fill
        let lift = if self.cap_step(p, drive, dt, x, lit) { cap_lift(p, n, lit, self.cap_l) } else { 0 };

        // flicker: the phase integrates the rising rate, so speeding up never jumps
        let style = p.flick_style as u32;
        let f = if style > 0 { flick(p, x) } else { None };
        let (mut dip_body, mut dip_head, mut dip_col) = (0.0f32, 0.0f32, [0.0f32; 3]);
        let mut depth = 0.0;
        if let Some((hz, d)) = f {
            depth = d;
            let hz = match style {
                1 => hz.min(MAX_STRIP_FLASH_HZ),
                2 => hz.min(MAX_HEAD_FLICK_HZ),
                _ => hz,
            };
            let ph = self.ph + dt * hz;
            if ph >= 1.0 {
                self.fi = if p.flick_to as u32 == 3 { (self.rng.next() * 3.0).floor() as usize } else { self.fi + 1 };
            }
            self.ph = ph.rem_euclid(1.0);
            let duty = if p.flick_off_ms > 0.0 { (p.flick_off_ms / 1000.0 * hz).clamp(0.05, 0.9) } else { 0.35 };
            let off = self.ph < duty;
            match p.flick_to as u32 {
                1 => dip_col = p.flick_color,
                2 | 3 => {
                    let pal: Vec<[f32; 3]> = if p.flick_cols > 0.0 {
                        vec![p.flick_c1, p.flick_c2, p.flick_c3]
                    } else {
                        [p.cyc_c1, p.cyc_c2, p.cyc_c3][..p.cyc_count as usize].to_vec()
                    };
                    dip_col = pal[self.fi % pal.len()];
                }
                _ => {}
            }
            if style == 1 {
                dip_body = if off { d } else { 0.0 };
                dip_head = dip_body;
            } else if style == 2 {
                dip_head = if off { d } else { 0.0 };
            }
        } else {
            self.ph = 0.0;
        }

        // colour cycle: its own range; the rate grows from cycHzMin to cycHz along cycCurve
        let cyc = if p.cyc_mode > 0.0 { strength(x, p.cyc_at, p.cyc_end, p.cyc_end, p.cyc_curve) } else { None };
        let cyc_cols: Option<Vec<[f32; 3]>> = cyc.map(|k| {
            let mut hz = cyc_rate(p, x, lerp(p.cyc_hz_min, p.cyc_hz, k));
            if p.cyc_mode as u32 == 3 {
                hz = hz.min(MAX_STRIP_FLASH_HZ); // whole-strip colour jumps (photosensitivity)
            }
            self.cph = (self.cph + dt * hz).rem_euclid(1.0);
            [p.cyc_c1, p.cyc_c2, p.cyc_c3][..p.cyc_count as usize].to_vec()
        });

        // own sparks and bolts (synced ones come from `shared`, advanced before this frame)
        if p.spark_sync <= 0.0 {
            self.sparks.advance(p, x, lit, dt, &mut self.rng);
        }
        if p.bolt_sync <= 0.0 {
            self.bolts.advance(p, x, lit, dt, &mut self.rng);
        }
        if p.spark_sync <= 0.0 {
            self.sparks.age(dt);
        }
        let sparks = if p.spark_sync > 0.0 { &shared.sparks } else { &self.sparks };
        let bolts = if p.bolt_sync > 0.0 { &shared.bolts } else { &self.bolts };

        let (sc, bc) = (p.spark_color, p.bolt_color);
        let cph = self.cph;
        let rng = &mut self.rng;
        let out = &mut self.buf;
        if out.len() != n * 3 {
            out.resize(n * 3, 0.0);
        }
        // one LED's colour; `body_only` draws the fill's colour without the white head (the resting LED of a lifted head)
        let mut pix = |i: usize, body_only: bool| -> [f32; 3] {
            let is_head = i + 1 == lit && !body_only;
            let mut col = if i + 1 < lit || body_only { Some(body) } else if i + 1 == lit { Some(head) } else { None };
            if let (Some(_), Some(cols)) = (col, cyc_cols.as_ref()) {
                if !all_white {
                    let u = if p.cyc_mode as u32 == 2 { cph - i as f32 / p.cyc_wave } else { cph };
                    let cc = cyc_colour(cols, u, p.cyc_mode as u32 == 3);
                    let base = [lerp(c[0], cc[0], p.cyc_mix), lerp(c[1], cc[1], p.cyc_mix), lerp(c[2], cc[2], p.cyc_mix)];
                    let (ww, vv) = if is_head { (hw, 1.0) } else { (w, v) };
                    col = Some(base.map(|ch| vv * (ch + (1.0 - ch) * ww)));
                }
            }
            let mut k = if is_head { dip_head } else { dip_body };
            if col.is_some() && f.is_some() && style == 3 {
                let a = rng.next();
                k = depth * if a < 0.5 { rng.next() } else { 0.0 };
            }
            let k_in = if p.flick_over > 0.0 { 0.0 } else { k };
            let mut px = match col {
                Some(cl) => lerp3(cl, dip_col, k_in),
                None => [0.0; 3],
            };
            if col.is_some() {
                for b in &bolts.bolts {
                    let d = b.pos - i as f32; // LEDs behind the head (fractional, so it glides)
                    if i < lit && d > -1.0 && d < p.bolt_tail {
                        let e = if d < 0.0 { 1.0 + d } else { (1.0 - d / p.bolt_tail).powf_d(1.5) };
                        px = lerp3(px, bc, e);
                    }
                }
                for a in &sparks.arcs {
                    let fi = i as f32;
                    if fi >= a.at && fi < a.at + a.len && i < lit {
                        let u = a.age / a.life;
                        let env = (u / 0.15).min((1.0 - u) / 0.3).min(1.0); // soft in, slower out
                        let on = if p.spark_crackle > 0.0 {
                            if ((a.age * p.spark_crackle * 2.0).floor() as i64) % 2 == 0 { 1.0 } else { 0.45 }
                        } else {
                            1.0
                        };
                        px = lerp3(px, sc, env * on);
                    }
                }
                if p.flick_over > 0.0 && k > 0.0 {
                    px = lerp3(px, dip_col, k);
                }
            }
            px
        };
        for i in 0..n {
            let px = pix(i, false);
            out[i * 3..i * 3 + 3].copy_from_slice(&px);
        }
        if lift > 0 {
            // draw everything first, then lift: the head keeps the pixel it was drawn with (flicker dip, sparks), its resting
            // LED becomes plain fill, the gap is dark or a dim trail (no strip pipeline levels here, so no snap)
            let h = lit - 1;
            let b0 = h + lift;
            let hp = [out[h * 3], out[h * 3 + 1], out[h * 3 + 2]];
            out[h * 3..h * 3 + 3].copy_from_slice(&pix(h, true));
            if p.cap_gap > 0.0 {
                let tc = body.map(|ch| ch * p.cap_trail_bri);
                for i in lit..b0 {
                    out[i * 3..i * 3 + 3].copy_from_slice(&tc);
                }
            }
            out[b0 * 3..b0 * 3 + 3].copy_from_slice(&hp);
        }
        if self.blast_age.is_some() {
            self.blast_frame(p, dt, blink_sec);
        }
        &self.buf
    }

    /// Advance the smoothed loudness behind the white head (an exponential approach: the rise / fall time is the time to cover
    /// 90 % of the way); true when the lift applies this frame (shout.js `capStep`).
    fn cap_step(&mut self, p: &ShoutFxParams, drive: ShoutDrive, dt: f32, x: f32, lit: usize) -> bool {
        if p.cap_on <= 0.0 {
            self.cap_l = 0.0;
            return false;
        }
        let loud = drive.loud();
        let target = if drive.sounding() {
            p.cap_base_lift + (1.0 - p.cap_base_lift) * if loud > 0.0 { loud.powf_d(p.cap_curve) } else { 0.0 }
        } else {
            0.0
        };
        let cur = self.cap_l;
        let ms = if target > cur { p.cap_rise_ms } else { p.cap_fall_ms };
        self.cap_l = if ms > 0.0 { cur + (target - cur) * (1.0 - (-dt / ((ms / 1000.0) / core::f32::consts::LN_10)).exp_d()) } else { target };
        lit > 0 && self.blast_age.is_none() && x >= p.cap_at && x <= p.cap_end
    }

    /// One frame as RGB bytes (LED 0 first): [`Self::render_f32`] rounded like the lab's `toBytes`.
    pub fn render(&mut self, p: &ShoutFxParams, preset: Option<PresetId>, energy: f32, dt: f32, shared: &ShoutShared, drive: ShoutDrive) -> &[u8] {
        self.render_f32(p, preset, energy, dt, shared, drive);
        self.bytes.resize(self.buf.len(), 0);
        for (b, v) in self.bytes.iter_mut().zip(&self.buf) {
            *b = (v.clamp(0.0, 1.0) * 255.0).round() as u8;
        }
        &self.bytes
    }

    // 1. blackouts of the whole strip (effects included), at most 3 a second; between them the normal frame shows.
    // 2. fireball: red/orange rising from LED 0 to the top in a flickering gradient.
    // 3. white mushroom: a stem climbing from the bottom and a bright cap at the top growing down, then fading.
    // 4. fireworks: bursts at random heights throwing particles up and down, slowed by drag, pulled down, fading.
    fn blast_frame(&mut self, p: &ShoutFxParams, dt: f32, blink_sec: f32) {
        let n = self.n;
        let Some(mut t) = self.blast_age else { return };
        let out = &mut self.buf;
        fn put(out: &mut [f32], n: usize, i: i64, c: [f32; 3], k: f32) {
            if i < 0 || i >= n as i64 || k <= 0.0 {
                return;
            }
            let o = i as usize * 3;
            for j in 0..3 {
                out[o + j] = (out[o + j] + c[j] * k).min(1.0);
            }
        }
        if t < blink_sec {
            let per = 1.0 / p.blink_hz.min(MAX_STRIP_FLASH_HZ);
            let ph = t.rem_euclid(per);
            if ph < (per * 0.8).min(p.blink_off_ms / 1000.0) {
                out.fill(0.0);
            }
            return;
        }
        t -= blink_sec;
        out.fill(0.0);
        if t < p.fire_sec {
            let u = t / p.fire_sec.max(1e-3);
            let h = (n as f32 * (u * 1.6).powf_d(0.7).min(1.0)).ceil() as usize;
            for i in 0..h.min(n) {
                let m = (i as f32 / h.max(1) as f32 + 0.25 * (self.rng.next() - 0.5)).clamp(0.0, 1.0); // red low, orange high
                let k = 0.75 + 0.25 * self.rng.next();
                put(out, n, i as i64, lerp3(p.fire_c1, p.fire_c2, m), k);
            }
            return;
        }
        t -= p.fire_sec;
        if t < p.mush_sec {
            let u = t / p.mush_sec.max(1e-3);
            let fade = if u < 0.6 { 1.0 } else { (1.0 - (u - 0.6) / 0.4).max(0.0).powf_d(1.5) };
            let stem_top = (n as f32 * (u / 0.3).min(1.0)).ceil() as usize; // the stem climbs in the first 30 %
            let cap = (p.cap_len * smooth((u - 0.15) / 0.4)).ceil() as usize; // then the cap swells down from the top
            for i in 0..stem_top.min(n) {
                put(out, n, i as i64, p.mush_color, p.stem_bri * fade);
            }
            for j in 0..cap {
                let i = n as i64 - 1 - j as i64;
                let edge = j as f32 / cap.max(1) as f32; // the lower rim of the cap glows warm
                let c = if edge > 0.8 { lerp3(p.mush_color, p.fire_c2, (edge - 0.8) / 0.2) } else { p.mush_color };
                put(out, n, i, c, fade);
            }
            return;
        }
        t -= p.mush_sec;
        // fireworks: bursts spread over the first 70 % of the phase
        let bursts = p.fw_bursts as u32;
        let due = bursts.min(((t / (p.fw_sec * 0.7).max(1e-3)) * bursts as f32).floor() as u32 + 1);
        let cols = [p.fw_c1, p.fw_c2, p.fw_c3];
        while self.fw_done < due {
            self.fw_done += 1;
            let at = n as f32 * (0.25 + 0.7 * self.rng.next());
            let c = cols[((self.rng.next() * 3.0) as usize).min(2)];
            for _ in 0..p.fw_parts as u32 {
                let v = (self.rng.next() * 2.0 - 1.0) * p.fw_speed;
                let life = 0.6 + self.rng.next() * 0.9;
                self.fw.push(Firework { x: at, v, age: 0.0, life, c });
            }
        }
        // Yarden 8.12: fwSec 2.5 -> 1.25 s. The particles' physics (life, drag, gravity, speed) is written for the
        // reference length FW_REF_SEC; the phase runs it `FW_REF_SEC / fw_sec` times faster, so a shorter phase is the same
        // fireworks in less time, not a truncated one.
        let dt = dt * FW_REF_SEC / p.fw_sec.max(1e-3);
        let drag = (-2.5 * dt).exp_d();
        for f in &mut self.fw {
            f.age += dt;
            f.v = f.v * drag - p.fw_gravity * dt;
            f.x += f.v * dt;
        }
        self.fw.retain(|f| f.age < f.life && f.x > -2.0);
        for f in &self.fw {
            let tw = if f.age < 0.05 { 1.0 } else { 0.7 + 0.3 * self.rng.next() };
            let k = (1.0 - f.age / f.life).powf_d(1.3) * tw; // fading, twinkling
            let i = f.x.floor();
            let fr = f.x - i;
            put(out, n, i as i64, f.c, k * (1.0 - fr));
            put(out, n, i as i64 + 1, f.c, k * fr);
        }
        // the last FW_END_FADE of the phase fades what is still flying to black, so FIGHT does not start on a cut-off
        let left = ((p.fw_sec - t) / (p.fw_sec * FW_END_FADE).max(1e-3)).clamp(0.0, 1.0);
        if left < 1.0 {
            let g = smooth(left);
            for v in out.iter_mut() {
                *v *= g;
            }
        }
    }
}

#[cfg(test)]
mod tests;
