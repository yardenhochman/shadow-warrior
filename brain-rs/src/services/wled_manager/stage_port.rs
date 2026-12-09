//! The FIGHT stage as the brain drives it (the 5.12 port of the simulator's engine, docs/GAME.md "Fight"): bus events in,
//! the realtime loop's [`Scene`] (event drain, roles, beat layer and duck), LED frames out, sampled at the 35 fps of the
//! strip sampler. The renderer itself has its own checks (led/src/stage_tests.rs); these check what the brain adds and that
//! the brain's path still shows the spec's moments: flash, rise, fall, interruption, strong accents, bar-full explosion,
//! gallery roles, beat duck, a shout's ripple in FIGHT, the cooldown fade and the SHOUT fill.
use super::*;
use crate::core::events::AccelerationData;
use crate::core::EventBus;
use crate::led::beat::BeatGrid;
use crate::led::presets::PresetSelector;

const DT: f32 = 1.0 / 35.0;
const N: usize = 180;

type Frame = Vec<[f32; 3]>;

struct Rig {
    scene: Scene,
    bus: Arc<EventBus>,
    rx: Subscription,
    strips: Vec<ColumnLayout>,
    pos: Option<Arc<crate::services::music_manager::FixedPosition>>,
    t: f64,
}

fn punch_detected(power: f32) -> Event {
    Event::PunchDetected { power, acceleration: AccelerationData { x: 0.0, y: 0.0, z: 0.0, magnitude: 0.0, timestamp: chrono::Utc::now() } }
}

/// `PunchScored` as the arena publishes it for a punch of `power` (scoring.rs with the defaults, no timing bonus).
fn scored(power: f32) -> Event {
    scored_with(&crate::config::ArenaConfig::default(), power)
}

fn scored_with(cfg: &crate::config::ArenaConfig, power: f32) -> Event {
    let s = crate::services::scoring::score_punch(cfg, power, 1.0);
    Event::PunchScored { points: s.points, intensity: s.intensity, strong: s.strong, timing: s.timing, fall_sec: cfg.timing_fall_sec, festive: s.festive }
}

impl Rig {
    /// FIGHT (or `state`) with the classic look, one 180-LED column, roles from `led`, an optional beat on a 120 bpm grid.
    fn new(state: ArenaState, led: &LedConfig, beat: bool) -> Rig {
        let led = &super::led_golden::with_old_punch(led); // these tests measure the old punch; Punch v2 is the default since 8.12
        let bus = Arc::new(EventBus::new(256));
        let rx = bus.subscribe();
        let mut scene = Scene::with_presets(state, led, Arc::new(PresetSelector::classic()));
        scene.set_roles(PunchRoles::from_config(led));
        let mut pos = None;
        if beat {
            let (clock, p) = crate::services::music_manager::MusicClock::fixed("song.mp3", 0.0);
            let grid = BeatGrid { beats: (0..400).map(|i| i as f64 * 0.5).collect(), accent: vec![0.8; 400], ..Default::default() };
            let grids = std::collections::HashMap::from([("song.mp3".to_string(), Arc::new(grid))]);
            scene.set_beat(BeatSource { clock, grids: Arc::new(grids) }, led);
            pos = Some(p);
        }
        Rig { scene, bus, rx, strips: vec![ColumnLayout::new(0, 1, N, false)], pos, t: 1.0 }
    }

    fn fight(led: &LedConfig) -> Rig {
        let mut r = Rig::new(ArenaState::Fight, led, false);
        r.run(20); // past the scene's first frames
        r
    }

    /// Publish `events`, then one frame.
    fn frame(&mut self, events: &[Event]) -> Frame {
        for e in events {
            self.bus.publish(e.clone());
        }
        self.scene.drain_events(&mut self.rx);
        if let Some(p) = &self.pos {
            p.set(Some(self.t));
        }
        self.t += DT as f64;
        let inputs = self.scene.begin_frame(DT);
        self.scene.begin_beat(DT, || 1);
        let rgb = self.scene.render(0, &self.strips, &inputs, DT);
        rgb.chunks(3).map(|p| [p[0] as f32 / 255.0, p[1] as f32 / 255.0, p[2] as f32 / 255.0]).collect()
    }

    fn run(&mut self, n: usize) -> Vec<Frame> {
        (0..n).map(|_| self.frame(&[])).collect()
    }

    /// One punch of `power` (detected + scored, as the arena publishes them), then `n` frames (the first has the punch).
    fn punch(&mut self, power: f32, n: usize) -> Vec<Frame> {
        let mut out = vec![self.frame(&[punch_detected(power), scored(power)])];
        out.extend(self.run(n - 1));
        out
    }
}

fn mean(f: &[[f32; 3]]) -> f32 {
    f.iter().map(|p| p[0] + p[1] + p[2]).sum::<f32>() / (3.0 * f.len() as f32)
}

fn lum(p: [f32; 3]) -> f32 {
    p[0].max(p[1]).max(p[2])
}

/// Top of the longest lit run (the rise, not isolated sparks), or -1.
fn top_lit(f: &[[f32; 3]], thr: f32) -> i32 {
    let (mut best, mut best_top, mut start) = (0usize, -1i32, None::<usize>);
    for i in 0..=f.len() {
        match (i < f.len() && lum(f[i]) > thr, start) {
            (true, None) => start = Some(i),
            (false, Some(s)) => {
                if i - s > best {
                    best = i - s;
                    best_top = i as i32 - 1;
                }
                start = None;
            }
            _ => {}
        }
    }
    best_top
}

/// Lit LEDs whose neighbours are dark (sparks).
fn isolated(f: &[[f32; 3]]) -> usize {
    let on = |i: usize| lum(f[i]) > 0.3;
    (1..f.len() - 1).filter(|&i| on(i) && !on(i - 1) && !on(i + 1)).count()
}

fn lower(f: &[[f32; 3]]) -> f32 {
    mean(&f[..N * 3 / 10])
}

/// The brightness of a flash (the impact or an echo: the whole strip one colour), 0 on any other frame. The rise is a
/// column from LED 0 since 6.12 and lights the lower part too, but never the whole strip in one colour.
fn flash_level(f: &[[f32; 3]]) -> f32 {
    if f.iter().all(|p| p == &f[0]) { lum(f[0]) } else { 0.0 }
}

/// Defaults: dark between punches, no rounds of the timing segment in the way. Echoes as whole-strip blocks
/// (`led.echo_fade_ms` 0), so `flash_level` can count them: the default fading echoes are a layer over the rise, never a
/// one-colour frame (they are covered by led `stage_tests::echo_zone_and_fade_leave_the_rest_of_the_strip_alone`).
///
/// Yarden's lab values (6.12) changed the defaults of the punch look; these tests are about the shape of the base punch, so they
/// keep the game's older look (soft column, strong rise colour and sparks, near-white strong flash, old echo timing) through
/// `led.punch_fx`, which is also what keeps that look reachable. The new defaults have their own tests below.
fn led() -> LedConfig {
    LedConfig { echo_fade_ms: 0.0, punch_fx: older_punch_look(), fight_fx: heat_ring_off(), ..LedConfig::default() }
}

fn older_punch_look() -> serde_json::Map<String, serde_json::Value> {
    serde_json::json!({ "rise_look": 1, "rise_strong": 1, "strong_white": 0.85, "amp0": 0.85, "strong_amp": 0.85, "echo_gap": 0.11, "echo_decay": 0.55, "festive_exp": 1.5 })
        .as_object().unwrap().clone()
}

/// The table without its heat ring (the older tests measure the base punch alone).
fn heat_ring_off() -> serde_json::Map<String, serde_json::Value> {
    serde_json::json!({ "x_heat_on": 0 }).as_object().unwrap().clone()
}

/// Sampled frames the default impact flash covers (`led.punch_flash_ms` 130 at 35 fps: frames 0-4, 0..114 ms); the rise
/// starts on the next one.
const FLASH: usize = 5;

/// Flash at the hit (in the first sampled frame, brightness by power, lower part only), then a rise from LED 0 whose top
/// scales with power (weak 15-45 %, power 100 about 95 %), then the fall back to dark. Between punches: dark.
#[test]
fn every_punch_is_a_flash_then_a_rise_from_led0_then_a_fall() {
    let mut peaks = Vec::new();
    // plain punches (below festive_from_power 40: no echoes over the shape); 74 and 100 are checked for their height below
    for power in [25.0, 38.0] {
        let mut r = Rig::fight(&led());
        assert!(r.run(3).iter().all(|f| mean(f) < 0.002), "dark between punches (led.fight_ambient off)");
        let fr = r.punch(power, 40);
        // the 130 ms flash: full strength for all of it, so the first FLASH samples have it, one colour on every LED
        assert!(lower(&fr[0]) > 0.5, "power {power}: flash in the first frame ({})", lower(&fr[0]));
        assert!(fr[..FLASH].iter().all(|f| f.iter().all(|p| *p == fr[0][0])), "power {power}: the whole strip is the flash, nothing else");
        assert!(fr[FLASH].iter().any(|p| *p != fr[FLASH][0]), "power {power}: the flash is over after {FLASH} frames");
        // after the flash the column grows from LED 0; the timing segment enters at the top once the base punch is over
        // (from frame ~22), so measure before it
        let tops: Vec<i32> = fr[FLASH + 1..22].iter().map(|f| top_lit(f, 0.2)).collect();
        let first = fr[FLASH..FLASH + 3].iter().map(|f| top_lit(f, 0.2)).min().unwrap();
        assert!(first < (N as i32) * 3 / 10, "power {power}: the head starts low, from LED 0 (the bottom): {first}");
        let (pk, hi) = (tops.iter().position(|t| t == tops.iter().max().unwrap()).unwrap(), *tops.iter().max().unwrap());
        assert!(pk >= 2, "power {power}: climbs over a few frames {tops:?}");
        assert!(tops[..pk].windows(2).all(|w| w[1] >= w[0] - 2), "power {power}: only rises before the peak {tops:?}");
        assert!(tops[pk..].windows(2).all(|w| w[1] <= w[0] + 2), "power {power}: only falls after the peak {tops:?}");
        assert!(*tops.last().unwrap() < hi / 3, "power {power}: back down {tops:?}");
        peaks.push(hi);
    }
    for power in [74.0, 100.0] {
        // the impact flash is one colour on the whole strip: not the rise; the echoes of a festive or strong punch fade over the
        // whole strip (led.echo_fade_ms), so the height is measured without them
        let no_echoes = LedConfig { strong_echoes: 0, ..led() };
        peaks.push(Rig::fight(&no_echoes).punch(power, 26).iter().filter(|f| f.iter().any(|p| *p != f[0])).map(|f| top_lit(f, 0.2)).max().unwrap());
    }
    let share = |p: i32| p as f32 / (N - 1) as f32;
    assert!((0.15..=0.5).contains(&share(peaks[0])), "weak jab: 15-45 % of the strip, got {:.2}", share(peaks[0]));
    assert!(share(peaks[3]) >= 0.85, "power 100: about 95 %, got {:.2}", share(peaks[3]));
    assert!(peaks.windows(2).all(|w| w[0] < w[1]), "harder rises higher {peaks:?}");
    // the flash is bright at every power (0.85-1.0 of its colour) on the whole strip
    let flash = |p: f32| mean(&Rig::fight(&led()).punch(p, 1)[0]);
    assert!(flash(25.0) > 0.7 && flash(74.0) >= flash(25.0), "{} vs {}", flash(74.0), flash(25.0));
}

/// A new punch interrupts the last: its own flash at once, and its rise starts from the height already lit.
#[test]
fn a_new_punch_interrupts_and_rises_from_the_lit_height() {
    let mut r = Rig::fight(&led());
    let first = r.punch(60.0, FLASH + 2); // frames 0..FLASH the flash, then 2 of the rise (its echo comes at 175 ms, frame 7)
    let lit = top_lit(first.last().unwrap(), 0.2);
    assert!(lit > 20, "the first punch is rising: {lit}");
    let second = r.punch(60.0, 8);
    assert!(lower(&second[0]) > lower(first.last().unwrap()) + 0.1, "the new flash shows at once");
    let low = second.iter().skip(FLASH).take(2).map(|f| top_lit(f, 0.2)).min().unwrap();
    assert!(low >= lit - 12, "the rise continues from the lit height {lit}, not from LED 0 (lowest {low})");
}

/// Strong punch (>= 75): its own colour, the flash echoes 3 times and sparks dissolve at the top; a weak one has none of it.
#[test]
fn a_strong_punch_has_its_colour_echoes_and_sparks() {
    let echo_peaks = |fr: &[Frame]| {
        let m: Vec<f32> = fr.iter().map(|f| flash_level(f)).collect();
        (1..m.len() - 1).filter(|&i| m[i] > m[i - 1] + 0.01 && m[i] >= m[i + 1]).count()
    };
    let strong = Rig::fight(&led()).punch(90.0, 45);
    let weak = Rig::fight(&led()).punch(35.0, 45); // plain: below festive_from_power
    assert!(echo_peaks(&strong[..20]) >= 2, "echo flashes after the hit");
    assert_eq!(echo_peaks(&weak[..20]), 0, "a weak punch does not echo");
    assert!(strong.iter().map(|f| isolated(f)).max().unwrap() >= 3, "sparks at the top");
    assert_eq!(weak.iter().map(|f| isolated(f)).max().unwrap(), 0, "no sparks after a weak punch");
    // the rise colour: the strong colour (cyan, no red) for the strong one
    let rise = |fr: &[Frame]| fr[FLASH + 3][..60].iter().fold([0.0f32; 3], |a, p| [a[0] + p[0], a[1] + p[1], a[2] + p[2]]);
    let (s, w) = (rise(&strong), rise(&weak));
    // (the strong colour is the lab's cyan since 6.12: no red, blue over the weak rise's warm colour)
    assert!(s[2] > s[1] && s[0] < 0.2 * w[0] && s[2] > w[2] * 3.0, "strong rise is its own colour: {s:?} vs {w:?}");
}

/// Festive punch (docs/GAME.md, Yarden 5.12): from `festive_from_power` (40) to the strong tier a punch gets more echoes,
/// sparks and the strong colour as its power grows; below 40 it is plain; the tunable moves the ramp.
#[test]
fn festivity_grows_from_a_medium_punch_to_the_strong_look() {
    let echo_peaks = |fr: &[Frame]| {
        let m: Vec<f32> = fr.iter().map(|f| flash_level(f)).collect();
        (1..m.len() - 1).filter(|&i| m[i] > m[i - 1] + 0.01 && m[i] >= m[i + 1]).count()
    };
    let sparks = |fr: &[Frame]| fr.iter().map(|f| isolated(f)).max().unwrap();
    let blue = |fr: &[Frame]| {
        let s = fr[FLASH + 3][..60].iter().fold([0.0f32; 3], |a, p| [a[0] + p[0], a[1] + p[1], a[2] + p[2]]);
        s[2] / (s[0] + s[1]).max(1e-3)
    };
    let at = |led: &LedConfig, p: f32| Rig::fight(led).punch(p, 45);
    let d = led();
    let (p35, p52, p70, p90) = (at(&d, 35.0), at(&d, 52.0), at(&d, 70.0), at(&d, 90.0));
    // frames 0-12: the timing piece reaching the bottom (~frame 14) would read as an echo
    let e: Vec<usize> = [&p35, &p52, &p70, &p90].iter().map(|f| echo_peaks(&f[..13])).collect();
    assert_eq!(e[0], 0, "below 40: no echo {e:?}");
    assert!(e[1] >= 1 && e[2] >= e[1] && e[3] >= e[2], "echoes grow with power {e:?}");
    assert_eq!(sparks(&p35), 0, "below 40: no sparks");
    assert!(sparks(&p70) >= 1, "power 70: sparks at the top");
    let b: Vec<f32> = [&p35, &p52, &p70, &p90].iter().map(|f| blue(f)).collect();
    assert!(b[0] < b[2] && b[2] < b[3] * 1.05, "the rise colour moves toward the strong one {b:?}");
    // the tunable: festive_from_power 75 (= strong) turns the ramp off, power 70 is plain again
    let cfg = crate::config::ArenaConfig { festive_from_power: 75.0, ..Default::default() };
    let mut r = Rig::fight(&d);
    let mut plain70 = vec![r.frame(&[punch_detected(70.0), scored_with(&cfg, 70.0)])];
    plain70.extend(r.run(44));
    assert_eq!(echo_peaks(&plain70[..13]), 0, "no ramp: power 70 is plain");
    assert_eq!(sparks(&plain70), 0);
}

/// A full FIGHT bar right after a punch: the explosion waits for the top of the rise (no preset cut).
#[test]
fn the_bar_full_explosion_waits_for_the_top_of_the_rise() {
    let mut r = Rig::fight(&led());
    let mut fr = vec![r.frame(&[punch_detected(80.0), scored(80.0), Event::FightBarFull { n: 1 }])];
    fr.extend(r.run(40));
    let means: Vec<f32> = fr.iter().map(|f| mean(f)).collect();
    // frames 0..FLASH are the punch flash (the whole strip)
    let big = FLASH + means[FLASH..].iter().position(|&m| m > 0.45).expect("an explosion");
    assert!(big > FLASH, "the explosion starts after the flash and the climb, frame {big}: {means:?}");
    assert!(means[big..].iter().copied().fold(0.0, f32::max) > 0.6, "and is a big white moment");
}

/// Gallery roles: a named strong accent plays instead of the default, a bar-full role without the explosion draws no
/// explosion, an unknown id is skipped (frames as if it were not there), the base look changes the rise.
#[test]
fn the_brain_plays_the_gallery_roles() {
    let frames = |led: &LedConfig, bar: bool| {
        let mut r = Rig::fight(led);
        let mut ev = vec![punch_detected(90.0), scored(90.0)];
        if bar {
            ev.push(Event::FightBarFull { n: 1 });
        }
        let mut out = vec![r.frame(&ev)];
        out.extend(r.run(50));
        out
    };
    let d = led();
    let thunder = LedConfig { punch_strong: "sig:thunder".into(), ..d.clone() };
    let none = LedConfig { punch_strong: "".into(), ..d.clone() };
    let bogus = LedConfig { punch_strong: "no_such_effect".into(), ..d.clone() };
    let (fd, ft, fnone, fb) = (frames(&d, false), frames(&thunder, false), frames(&none, false), frames(&bogus, false));
    assert_ne!(ft, fd, "sig:thunder replaces the default strong accent");
    assert_ne!(ft, fnone, "and draws something");
    assert_eq!(fb, fnone, "an unknown id is skipped: same as an empty role, no crash");
    assert!(fnone.iter().map(|f| isolated(f)).max().unwrap() == 0, "empty strong role: no sparks");
    // bar full: the default explosion vs the pulse only vs none
    let pulse = LedConfig { punch_barfull: "pulse".into(), ..d.clone() };
    let nobar = LedConfig { punch_barfull: "".into(), ..d.clone() };
    let peak = |fr: &[Frame]| fr[FLASH..].iter().map(|f| mean(f)).fold(0.0, f32::max); // after the flash (frames 0..FLASH)
    let (pe, pp, pn) = (peak(&frames(&d, true)), peak(&frames(&pulse, true)), peak(&frames(&nobar, true)));
    assert!(pe > pp + 0.1 && pe > pn + 0.2, "the explosion is the big one: {pe} vs pulse {pp} vs none {pn}");
    assert_ne!(frames(&pulse, true), frames(&nobar, true), "the pulse plays on a full bar");
    // the rotation: two strong accents alternate
    let two = LedConfig { punch_strong: "sig:thunder,sig:gold_rush".into(), ..d.clone() };
    let mut r = Rig::fight(&two);
    let a = r.punch(90.0, 60);
    let b = r.punch(90.0, 60);
    let c = r.punch(90.0, 60);
    assert_ne!(a[20..40], b[20..40], "the second strong punch plays the second accent");
    let hue = |fr: &[Frame]| fr[10..40].iter().flatten().fold([0.0f32; 3], |s, p| [s[0] + p[0], s[1] + p[1], s[2] + p[2]]);
    let (ha, hb, hc) = (hue(&a), hue(&b), hue(&c));
    let ratio = |h: [f32; 3]| h[2] / (h[0] + h[1]).max(1e-3);
    assert!((ratio(ha) - ratio(hc)).abs() < (ratio(ha) - ratio(hb)).abs(), "the third is the first again: {ha:?} {hb:?} {hc:?}");
    // base look: the white comet rises white
    let white = LedConfig { punch_base: "base_white".into(), ..d.clone() };
    let fr = Rig::fight(&white).punch(38.0, 12); // plain (a festive one mixes toward the strong colour)
    let p = fr[8].iter().copied().max_by(|a, b| lum(*a).total_cmp(&lum(*b))).unwrap();
    assert!(p[0].min(p[1]).min(p[2]) > 0.6 * lum(p), "white rise: {p:?}");
}

/// The beat and drum lights duck to 10 % while a punch plays and come back over 0.25 s after it.
#[test]
fn the_beat_ducks_under_a_punch() {
    let d = led();
    let mut with = Rig::new(ArenaState::Fight, &d, true);
    let mut without = Rig::new(ArenaState::Fight, &d, false);
    let beat = |a: &Frame, b: &Frame| a.iter().zip(b).map(|(x, y)| (x[0] - y[0]).max(0.0) + (x[1] - y[1]).max(0.0) + (x[2] - y[2]).max(0.0)).sum::<f32>();
    let mut calm = Vec::new();
    for _ in 0..70 {
        calm.push(beat(&with.frame(&[]), &without.frame(&[])));
    }
    let calm = calm[35..].iter().sum::<f32>() / 35.0;
    assert!(calm > 1.0, "the beat layer draws between punches: {calm}");
    let ev = [punch_detected(50.0), scored(50.0)];
    let mut during = Vec::new();
    for k in 0..40 {
        let e: &[Event] = if k == 0 { &ev } else { &[] };
        during.push(beat(&with.frame(e), &without.frame(e)));
    }
    // the punch (flash, rise, fall) of intensity ~33 lasts 80 ms + 2 x 0.25 s + 0.08 s = 0.66 s = 23 frames
    let ducked = during[3..18].iter().sum::<f32>() / 15.0;
    let back = during[32..].iter().sum::<f32>() / 8.0;
    assert!(ducked < calm * 0.25, "ducked to about 10 % while the punch plays: {ducked} vs {calm}");
    assert!(back > calm * 0.6, "back after it: {back} vs {calm}");
}

/// The punch flash is the whole strip and nothing else: with the beat layer on, frames 0-2 after a punch are exactly the
/// frames without it (one colour on every LED), and the beat is back on the frames after (ducked, but drawn).
/// A bug this still misses: the beat layer drawn over the flash outside this scene (the simulator's JS layer: punch_flash_e2e).
#[test]
fn the_flash_keeps_the_beat_layer_off_the_strip() {
    let d = led();
    let mut with = Rig::new(ArenaState::Fight, &d, true);
    let mut without = Rig::new(ArenaState::Fight, &d, false);
    for _ in 0..70 {
        with.frame(&[]);
        without.frame(&[]);
    }
    let ev = [punch_detected(80.0), scored(80.0)];
    for k in 0..3 {
        let e: &[Event] = if k == 0 { &ev } else { &[] };
        let (a, b) = (with.frame(e), without.frame(e));
        assert_eq!(a, b, "frame {k}: the flash alone, the beat layer is off");
        assert!(a.iter().all(|p| *p == a[0]), "frame {k}: one colour on every LED");
    }
}

/// FIGHT: a detected shout shows its short ripple (`light.shout`, Yarden: keep it); without one the strip stays dark.
#[test]
fn a_shout_in_fight_shows_its_ripple() {
    let mut quiet = Rig::fight(&led());
    let mut shout = Rig::fight(&led());
    let q = quiet.run(20);
    let mut s = vec![shout.frame(&[Event::shout_detected(0.8, 0.6, -20.0)])];
    s.extend(shout.run(19));
    assert!(q.iter().all(|f| mean(f) < 0.002), "dark without a shout");
    let lit = s.iter().map(|f| mean(f)).fold(0.0, f32::max);
    assert!(lit > 0.02, "the ripple lights the strip: {lit}");
    assert!(mean(s.last().unwrap()) < lit * 0.5, "and it is short");
}

/// COOLDOWN: 30 s fade from the fight's colour to dark (the strip then goes to the red breath of STANDBY, which rises from dark).
#[test]
fn cooldown_fades_out_over_30_seconds() {
    let mut r = Rig::new(ArenaState::Cooldown, &led(), false);
    r.scene.set_cooldown_fade_sec(30.0);
    let mut start = 0.0;
    let mut mid = 0.0;
    for k in 0..(30.0 / DT) as usize {
        let m = mean(&r.frame(&[]));
        if k == (1.0 / DT) as usize {
            start = m; // after the short ease-in (led::cooldown::DRAIN_EASE_IN_SEC)
        }
        if k == (15.0 / DT) as usize {
            mid = m;
        }
    }
    let end = mean(&r.frame(&[]));
    assert!(start > 0.05, "starts lit: {start}");
    assert!(mid < start && mid > 0.0, "fading: {start} -> {mid}");
    assert!(end < 0.002, "dark at 30 s: {end}");
}

/// COOLDOWN light (Yarden 5.12: "a full yellow light that slowly empties, to show how much time is left"): the strip is
/// full yellow at the start, half lit at half the cooldown, empty exactly at its end, in any cooldown length, draining from
/// the top, never rising and never a black or jumping frame on the way. `cooldown_light` 0 is the old ember fade.
/// A bug this still misses: the sim drawing it differently (the parity test and `cooldown.rs` pin the wasm renderer).
#[test]
fn cooldown_is_a_yellow_light_that_drains_in_step_with_the_cooldown() {
    for fade in [30.0f32, 12.0, 90.0] {
        let mut r = Rig::new(ArenaState::Cooldown, &led(), false);
        r.scene.set_cooldown_fade_sec(fade);
        let peak = shadow_warrior_led::cooldown::DRAIN_LEVEL;
        let frames = (fade / DT).round() as usize;
        let mut level = Vec::new(); // lit fraction of the strip per frame
        let mut first = None;
        for k in 0..=frames {
            let f = r.frame(&[]);
            level.push(f.iter().map(|p| p[0]).sum::<f32>() / (N as f32 * peak));
            if k == frames / 2 {
                // yellow: red full, green about 70 %, no blue, on every lit LED
                let top_lit = f.iter().rposition(|p| p[0] > 0.0).expect("lit");
                assert!(f[0][1] > 0.5 * f[0][0] && f[0][1] < 0.9 * f[0][0] && f[0][2] == 0.0, "amber-yellow: {:?}", f[0]);
                assert!(f[..top_lit].iter().all(|p| p[0] > 0.0), "no hole below the light");
                assert!(f[top_lit + 1..].iter().all(|p| p[0] == 0.0), "dark above it");
                assert!((top_lit as f32 / N as f32 - 0.5).abs() < 0.04, "{fade} s: half the strip at half the time, top at LED {top_lit}");
            }
            first.get_or_insert(f);
        }
        let at = |t: f32| level[((t * 35.0).round() as usize).min(level.len() - 1)];
        assert!((at(1.0) - (1.0 - 1.0 / fade)).abs() < 0.03, "{fade} s: starts full (less the first second drained): {}", at(1.0));
        assert!((at(fade / 2.0) - 0.5).abs() < 0.03, "{fade} s: half at half time: {}", at(fade / 2.0));
        assert!((at(fade * 0.25) - 0.75).abs() < 0.03 && (at(fade * 0.75) - 0.25).abs() < 0.03);
        assert_eq!(*level.last().unwrap(), 0.0, "{fade} s: empty exactly at its end");
        assert!(level[35..].windows(2).all(|w| w[1] <= w[0] + 1e-4), "{fade} s: only ever drains");
        assert!(level.windows(2).all(|w| w[1] - w[0] < 0.1) , "{fade} s: no jump");
        assert!(level[0] > 0.0 || fade > 0.0);
    }
    // off: the old ember fade, orange-red, brightest at LED 0
    let mut r = Rig::new(ArenaState::Cooldown, &LedConfig { cooldown_light: 0.0, ..led() }, false);
    r.scene.set_cooldown_fade_sec(30.0);
    let f = (0..70).map(|_| r.frame(&[])).last().unwrap();
    assert!(f[0][0] > 2.0 * f[0][1] && f[0][1] > f[0][2] && f[0][2] > 0.0 && f[N - 1][0] > 0.0, "the ember fade lights the whole strip: {:?}", f[0]);
}

/// SHOUT: about 19.9 s of normal shouting fills the bar (scoring.rs with the 0.35 curve and the top 10 % at 7.5x the cost), and
/// the strip at that fill is white (the lab look's `fullWhite`): lit bottom-up to the top.
#[test]
fn shout_fill_after_20_seconds_is_full_and_white() {
    let cfg = crate::config::ArenaConfig::default();
    let mut bars = crate::services::scoring::Bars::default();
    let (mut t, mut full_at) = (0.0f32, None);
    while t < 24.0 {
        let p = crate::services::scoring::shout_points(&cfg, 0.1, 30.0);
        if bars.add_shout(&cfg, p).filled && full_at.is_none() {
            full_at = Some(t + 0.1);
        }
        t += 0.1;
    }
    let full_at = full_at.expect("fills");
    assert!((19.0..=20.8).contains(&full_at), "a whole bar of normal shouting takes about 19.9 s: {full_at}");
    let mut r = Rig::new(ArenaState::Shout, &led(), false);
    let f = r.frame(&[Event::EnergyChanged { energy: 1000.0, max_energy: 1000.0 }]);
    let f = r.run(10).pop().unwrap_or(f);
    let body = &f[20..N - 10];
    let pale = body.iter().filter(|p| p[0].min(p[1]).min(p[2]) > 0.5).count();
    assert!(pale as f32 > body.len() as f32 * 0.8, "full bar: bright white ({pale} of {})", body.len());
}

// ---------------------------------------------------------------- frame-level parity with the simulator
/// The simulator's frames for one script (led/testdata/sim_parity.mjs: the wasm renderer fed the way BrainLeds feeds it).
fn sim_parity() -> serde_json::Value {
    serde_json::from_str(include_str!("../../../led/testdata/sim_parity.json")).unwrap()
}

fn rgb_frame(v: &serde_json::Value) -> Frame {
    let b: Vec<f32> = v.as_array().unwrap().iter().map(|x| x.as_u64().unwrap() as f32 / 255.0).collect();
    b.chunks(3).map(|p| [p[0], p[1], p[2]]).collect()
}

fn max_byte_diff(a: &Frame, b: &Frame) -> f32 {
    a.iter().zip(b).map(|(x, y)| (0..3).map(|j| (x[j] - y[j]).abs()).fold(0.0, f32::max)).fold(0.0, f32::max) * 255.0
}

/// Same script, both sides: the brain (bus events -> Scene with the default roles) and the simulator's engine path. Weak
/// punches, the combo and the shout ripple are the same frames (within 1/255); the strong punch with its bar-full
/// explosion matches in its key moments (the spark pattern is seeded differently: the brain draws the strong accent
/// through the renderer's own strong punch). Cooldown colour and the SHOUT fill at 10 s match too.
#[test]
fn the_brain_matches_the_simulator_frame_by_frame() {
    let g = sim_parity();
    let sim: Vec<Frame> = (0..g["frames"].as_u64().unwrap()).map(|f| rgb_frame(&g["fight"][f.to_string()])).collect();
    let mut r = Rig::new(ArenaState::Fight, &LedConfig::default(), false); // the sim runs the default (fading) echoes
    let mut brain = Vec::new();
    for f in 0..sim.len() {
        let mut ev = Vec::new();
        if let Some(e) = g["script"].get(f.to_string()) {
            if let Some(p) = e.get("punch").and_then(|v| v.as_f64()) {
                ev.push(punch_detected(p as f32));
                ev.push(scored(p as f32));
            }
            if e.get("barfull").is_some() {
                ev.push(Event::FightBarFull { n: 1 });
            }
            if let Some(s) = e.get("shout").and_then(|v| v.as_f64()) {
                ev.push(Event::shout_detected(s as f32, 0.5, -20.0));
            }
        }
        brain.push(r.frame(&ev));
    }
    // weak punch, the interrupting combo, the shout ripple: frame for frame
    let mut worst = 0.0f32;
    for f in (0..140).chain(230..sim.len()) {
        worst = worst.max(max_byte_diff(&brain[f], &sim[f]));
    }
    assert!(worst <= 1.0, "weak punch, combo and shout frames differ by {worst} / 255");
    // the strong punch + bar full (frames 140-229): key moments
    let flash = |fr: &[Frame]| lower(&fr[140]);
    assert!((flash(&brain) - flash(&sim)).abs() < 0.01, "flash brightness {} vs {}", flash(&brain), flash(&sim));
    let peak = |fr: &[Frame]| fr[142..170].iter().map(|f| top_lit(f, 0.2)).max().unwrap();
    assert!((peak(&brain) - peak(&sim)).abs() <= 2, "rise peak {} vs {}", peak(&brain), peak(&sim));
    let big = |fr: &[Frame]| fr[140..230].iter().position(|f| mean(f) > 0.45).unwrap();
    assert_eq!(big(&brain), big(&sim), "the explosion starts on the same frame (at the top of the rise)");
    let top = |fr: &[Frame]| fr[140..230].iter().map(|f| mean(f)).fold(0.0, f32::max);
    assert!((top(&brain) - top(&sim)).abs() < 0.02, "explosion peak {} vs {}", top(&brain), top(&sim));
    let low: Vec<(f32, f32)> = (140..160).map(|f| (lower(&brain[f]), lower(&sim[f]))).collect();
    assert!(low.iter().all(|(a, b)| (a - b).abs() < 0.03), "flash and echoes, lower part per frame: {low:?}");
    let sparks = |fr: &[Frame]| fr[140..230].iter().map(|f| isolated(f)).max().unwrap();
    // the default rise has no strong class (Yarden 6.12), so no sparks at the top; both agree
    assert!(sparks(&brain) == sparks(&sim) && sparks(&brain) <= 1, "no dissolve into sparks by default ({} / {})", sparks(&brain), sparks(&sim));
    println!(
        "sim parity: weak/combo/shout max diff {worst}/255; flash {:.3} vs {:.3}; rise peak LED {} vs {}; explosion frame +{} vs +{}, peak {:.3} vs {:.3}; sparks {} vs {}",
        flash(&brain), flash(&sim), peak(&brain), peak(&sim), big(&brain), big(&sim), top(&brain), top(&sim), sparks(&brain), sparks(&sim)
    );
    // after it all: the same dark strip again
    assert!(max_byte_diff(&brain[229], &sim[229]) <= 1.0);

    // COOLDOWN at 0, 15 and 30 s against CooldownRenderer at 0 / 50 / 100 %
    let mut c = Rig::new(ArenaState::Cooldown, &led(), false);
    c.scene.set_cooldown_fade_sec(30.0);
    // the brain's first cooldown frame is drawn after one dt; compare the sim at the same progress
    let mut cd = Vec::new();
    let total = (30.0 / DT).round() as usize;
    for k in 0..=total {
        let f = c.frame(&[]);
        if k == 0 || k == total / 2 || k == total {
            cd.push(f);
        }
    }
    for (i, want) in g["cooldown"].as_array().unwrap().iter().enumerate() {
        let d = max_byte_diff(&cd[i], &rgb_frame(want));
        assert!(d <= 3.0, "cooldown {}: {d} / 255 off", ["start", "half", "end"][i]);
    }
    assert!(mean(&cd[2]) < 0.002, "the cooldown ends dark");

    // SHOUT: fill after 10 s of normal shouting, and the strip at that fill
    let cfg = crate::config::ArenaConfig::default();
    let mut bars = crate::services::scoring::Bars::default();
    let (mut full_at, mut at10) = (None, 0.0);
    for i in 1..=240 {
        let u = bars.add_shout(&cfg, crate::services::scoring::shout_points(&cfg, 0.1, 30.0));
        if u.filled && full_at.is_none() {
            full_at = Some(i as f64 / 10.0);
        }
        if i == 100 {
            at10 = u.value;
        }
    }
    assert_eq!(full_at, g["shout"]["full_at"].as_f64(), "full after the same shouting time");
    assert!((at10 as f64 - g["shout"]["at10"].as_f64().unwrap()).abs() < 0.5, "fill at 10 s: {at10} vs {}", g["shout"]["at10"]);
    let mut s = Rig::new(ArenaState::Shout, &led(), false);
    let mut f = s.frame(&[Event::EnergyChanged { energy: at10, max_energy: 1000.0 }]);
    for _ in 0..9 {
        f = s.frame(&[]);
    }
    let d = max_byte_diff(&f, &rgb_frame(&g["shout"]["frame"]));
    println!("sim parity: cooldown max diff {:?}; SHOUT full at {full_at:?} s, {at10:.1} pts at 10 s (sim {}), strip diff {d}/255",
        (0..3).map(|i| max_byte_diff(&cd[i], &rgb_frame(&g["cooldown"][i]))).collect::<Vec<_>>(), g["shout"]["at10"]);
    assert!(d <= 1.0, "SHOUT strip at the 10 s fill: {d} / 255 off");
}

/// Filmstrips for eyeballing (not a check): `FILMSTRIP_DIR=/tmp/x cargo test filmstrip -- --ignored`. One PPM per scene,
/// one row per 35 fps frame, LED 0 on the left, each LED 3 px wide; the sim's frames beside the brain's for the parity script.
#[test]
#[ignore]
fn filmstrip() {
    let dir = std::path::PathBuf::from(std::env::var("FILMSTRIP_DIR").expect("FILMSTRIP_DIR"));
    let write = |name: &str, rows: &[Frame]| {
        let w = N * 3;
        let mut out = format!("P6\n{w} {}\n255\n", rows.len()).into_bytes();
        for r in rows {
            for p in r {
                for _ in 0..3 {
                    out.extend(p.map(|x| (x.clamp(0.0, 1.0) * 255.0).round() as u8));
                }
            }
        }
        std::fs::write(dir.join(format!("{name}.ppm")), out).unwrap();
    };
    let g = sim_parity();
    let sim: Vec<Frame> = (0..300).map(|f| rgb_frame(&g["fight"][f.to_string()])).collect();
    let mut r = Rig::new(ArenaState::Fight, &LedConfig::default(), false); // the sim runs the default (fading) echoes
    let mut brain = Vec::new();
    for f in 0..300 {
        let mut ev = Vec::new();
        if let Some(e) = g["script"].get(f.to_string()) {
            if let Some(p) = e.get("punch").and_then(|v| v.as_f64()) {
                ev.extend([punch_detected(p as f32), scored(p as f32)]);
            }
            if e.get("barfull").is_some() {
                ev.push(Event::FightBarFull { n: 1 });
            }
            if let Some(s) = e.get("shout").and_then(|v| v.as_f64()) {
                ev.push(Event::shout_detected(s as f32, 0.5, -20.0));
            }
        }
        brain.push(r.frame(&ev));
    }
    write("fight_brain", &brain);
    write("fight_sim", &sim);
    // the beat dance (mode 2, drums 2 on a plain grid) with punches ducking it
    let mut b = Rig::new(ArenaState::Fight, &led(), true);
    let rows: Vec<Frame> = (0..210).map(|k| if k % 70 == 35 { b.punch(60.0, 1).pop().unwrap() } else { b.frame(&[]) }).collect();
    write("beat_duck", &rows);
    // roles: thunder and gold rush rotating on strong punches
    let two = LedConfig { punch_strong: "sig:thunder,sig:gold_rush".into(), ..led() };
    let mut t = Rig::fight(&two);
    let mut rows = t.punch(90.0, 70);
    rows.extend(t.punch(90.0, 70));
    write("roles_strong_rotation", &rows);
    // cooldown, one row per 0.25 s
    let mut c = Rig::new(ArenaState::Cooldown, &led(), false);
    c.scene.set_cooldown_fade_sec(30.0);
    let rows: Vec<Frame> = (0..(30.5 / DT) as usize).map(|_| c.frame(&[])).step_by(9).collect();
    write("cooldown", &rows);
    // SHOUT fill climbing to full over 10.5 s of shouting (the curve), one row per 0.1 s
    let cfg = crate::config::ArenaConfig::default();
    let mut bars = crate::services::scoring::Bars::default();
    let mut s = Rig::new(ArenaState::Shout, &led(), false);
    let mut rows = Vec::new();
    for _ in 0..120 {
        let u = bars.add_shout(&cfg, crate::services::scoring::shout_points(&cfg, 0.1, 30.0));
        let mut f = s.frame(&[Event::EnergyChanged { energy: u.value, max_energy: 1000.0 }]);
        for _ in 0..2 {
            f = s.frame(&[]);
        }
        rows.push(f);
    }
    write("shout_fill", &rows);
}

// ---------------------------------------------------------------- edge cases (independent verification, 5.12)

/// Re-flashes of the lower part in the first 13 frames (0.37 s: after that the falling timing piece reaches the bottom and
/// would count as a peak).
fn echo_peaks(fr: &[Frame]) -> usize {
    let m: Vec<f32> = fr[..fr.len().min(13)].iter().map(|f| flash_level(f)).collect();
    (1..m.len() - 1).filter(|&i| m[i] > m[i - 1] + 0.01 && m[i] >= m[i + 1]).count()
}

fn max_sparks(fr: &[Frame]) -> usize {
    fr.iter().map(|f| isolated(f)).max().unwrap_or(0)
}

/// The tier edges and nonsense powers through scoring -> PunchScored -> Scene: exactly 40 is still plain (festivity starts
/// above it), exactly 75 is strong (echoes and sparks), just under 75 is festive but never the strong accent; negative,
/// NaN and infinite powers draw a normal punch (the score of the weakest punch); anything past 100 draws as 100.
#[test]
fn edge_powers_draw_their_tier() {
    let at = |p: f32| Rig::fight(&led()).punch(p, 45);
    assert_eq!(at(55.0), at(55.0), "the scene is deterministic (the comparisons below rely on it)");
    let p40 = at(40.0);
    assert_eq!(echo_peaks(&p40[..20]), 0, "power 40: no echo (festivity is 0 at festive_from_power)");
    assert_eq!(max_sparks(&p40), 0, "power 40: no sparks");
    let p75 = at(75.0);
    assert!(echo_peaks(&p75[..20]) >= 2, "power 75 is strong: echoes");
    assert!(max_sparks(&p75) >= 3, "power 75 is strong: sparks");
    let p7499 = at(74.99);
    assert_ne!(p7499, p75, "74.99 is festive, not the strong punch");
    assert!(echo_peaks(&p7499[..20]) >= 1, "74.99: nearly full festivity echoes");
    let normal = at(20.0);
    for p in [-50.0, 0.0, f32::NAN, f32::INFINITY, f32::NEG_INFINITY] {
        assert_eq!(at(p), normal, "power {p} draws a normal punch");
    }
    assert_eq!(at(1000.0), at(100.0), "past 100 draws as 100");
}

/// PunchScored as a broken publisher could send it (the fields are plain f32s): NaN, negative and huge intensity, festivity
/// and fall time never panic, every frame stays a frame, and with a normal fall time the strip goes dark again.
#[test]
fn out_of_range_punch_scored_fields_never_panic_and_fade_out() {
    let weird = [f32::NAN, -10.0, 0.0, 0.5, 1.0, 5.0, 150.0, 1.0e9, f32::INFINITY];
    for &intensity in &weird {
        for &festive in &weird {
            for strong in [false, true] {
                let mut r = Rig::fight(&led());
                let ev = Event::PunchScored { points: 10.0, intensity, strong, timing: 1.0, fall_sec: 1.0, festive };
                let f0 = r.frame(&[punch_detected(intensity), ev]);
                assert_eq!(f0.len(), N);
                let tail = r.run(35 * 4).pop().unwrap();
                assert!(mean(&tail) < 0.01, "intensity {intensity} festive {festive} strong {strong}: dark after 4 s ({})", mean(&tail));
            }
        }
    }
    // odd timing and fall values: no panic
    for &timing in &[f32::NAN, 0.0, -1.0, 2.0, f32::INFINITY] {
        for &fall_sec in &[f32::NAN, 0.0, -1.0, 0.001, 1.0e6, f32::INFINITY] {
            let mut r = Rig::fight(&led());
            let ev = Event::PunchScored { points: 10.0, intensity: 50.0, strong: false, timing, fall_sec, festive: 0.3 };
            r.frame(&[punch_detected(50.0), ev]);
            r.run(70);
        }
    }
}

/// festive_from_power at or above strong_punch_power: no ramp (just under strong is plain), strong stays strong; a negative
/// festive_from_power makes even a power-0 punch slightly festive and still draws.
#[test]
fn festive_from_above_strong_disables_the_ramp_in_the_scene() {
    let cfg = crate::config::ArenaConfig { festive_from_power: 90.0, ..Default::default() };
    let draw = |cfg: &crate::config::ArenaConfig, p: f32| {
        let mut r = Rig::fight(&led());
        let mut fr = vec![r.frame(&[punch_detected(p), scored_with(cfg, p)])];
        fr.extend(r.run(44));
        fr
    };
    let p74 = draw(&cfg, 74.0);
    assert_eq!(echo_peaks(&p74[..20]), 0, "from 90 > strong 75: power 74 is plain");
    assert_eq!(max_sparks(&p74), 0);
    let p80 = draw(&cfg, 80.0);
    assert!(echo_peaks(&p80[..20]) >= 2 && max_sparks(&p80) >= 3, "power 80 is still strong");
    let neg = crate::config::ArenaConfig { festive_from_power: -10.0, ..Default::default() };
    assert!(crate::services::scoring::punch_festivity(&neg, 0.0) > 0.0);
    let f = draw(&neg, 0.0);
    assert!(lower(&f[0]) > 0.3, "still flashes");
}

/// COOLDOWN ignores punches: the fade is the same frame for frame with punches, bar-full and shouts thrown at it.
#[test]
fn punches_in_cooldown_draw_nothing() {
    let mut quiet = Rig::new(ArenaState::Cooldown, &led(), false);
    let mut noisy = Rig::new(ArenaState::Cooldown, &led(), false);
    for k in 0..70 {
        let ev: Vec<Event> = if k % 5 == 0 {
            vec![punch_detected(90.0), scored(90.0), Event::FightBarFull { n: 1 }, Event::shout_detected(0.9, 0.5, -20.0)]
        } else {
            vec![]
        };
        assert_eq!(noisy.frame(&ev), quiet.frame(&[]), "frame {k}");
    }
}

/// 50 punches in one second (every power 0..100, strong ones rotating through two accents, a bar full in the middle), with
/// the beat on: no panic, and once it stops the punches fade out (nothing piles up: dark again without the beat).
#[test]
fn punch_spam_fifty_in_a_second_stays_bounded() {
    let two = LedConfig { punch_strong: "sig:thunder,pulse".into(), ..led() };
    for beat in [false, true] {
        let mut r = Rig::new(ArenaState::Fight, &two, beat);
        r.run(20);
        let mut k = 0;
        for f in 0..35 {
            let mut ev = Vec::new();
            while k * 35 < (f + 1) * 50 {
                let p = (k * 37 % 101) as f32;
                ev.push(punch_detected(p));
                ev.push(scored(p));
                k += 1;
            }
            if f == 17 {
                ev.push(Event::FightBarFull { n: 1 });
            }
            assert_eq!(r.frame(&ev).len(), N);
        }
        assert_eq!(k, 50);
        let after = r.run(35 * 5);
        if !beat {
            assert!(mean(after.last().unwrap()) < 0.002, "dark 5 s after the spam: {}", mean(after.last().unwrap()));
        }
    }
}

/// beat_dance / drum_hits values the brain does not port fall back as documented (dance 2; drums off) and draw exactly
/// like the fallback; drum_hits 3 (dance) is ported and draws its own look.
#[test]
fn unported_beat_modes_fall_back() {
    let frames = |led: &LedConfig| {
        let mut r = Rig::new(ArenaState::Fight, led, true);
        let mut v = r.run(60);
        v.extend(r.punch(60.0, 30));
        v
    };
    let base = frames(&led());
    for dance in [0u8, 4, 9, 255] {
        assert_eq!(frames(&LedConfig { beat_dance: dance, ..led() }), base, "beat_dance {dance} draws as 2");
    }
    let off = frames(&LedConfig { drum_hits: 0, ..led() });
    for drums in [4u8, 9] {
        assert_eq!(frames(&LedConfig { drum_hits: drums, ..led() }), off, "drum_hits {drums} draws as 0");
    }
    let dance = frames(&LedConfig { drum_hits: 3, ..led() });
    assert!(dance != off && dance != base, "drum_hits 3 is the dance mode");
    let wave = frames(&LedConfig { beat_dance: 1, ..led() });
    assert_ne!(wave, base, "mode 1 is its own dance");
}

/// Dance mode (drum_hits 3) on the brain's path: the FIGHT layer pumps (punch reach on: between punches the dance stays
/// low, near danceFightHi 0.42 of the strip, not the jukebox's full 0.82 at energy 0.6), it ducks under a punch as the
/// other modes do, and SHOUT and COOLDOWN get no beat layer.
#[test]
fn dance_mode_pumps_low_in_fight_and_ducks_under_a_punch() {
    let d = LedConfig { drum_hits: 3, ..led() };
    let mut with = Rig::new(ArenaState::Fight, &d, true);
    let mut without = Rig::new(ArenaState::Fight, &d, false);
    // the light the beat layer adds (FIGHT is dark between punches, so the layer's own LEDs)
    let added = |a: &Frame, b: &Frame| -> Frame {
        a.iter().zip(b).map(|(x, y)| [(x[0] - y[0]).max(0.0), (x[1] - y[1]).max(0.0), (x[2] - y[2]).max(0.0)]).collect()
    };
    let mut tops = Vec::new();
    let mut calm = Vec::new();
    for _ in 0..140 {
        let f = added(&with.frame(&[]), &without.frame(&[]));
        tops.push(f.iter().rposition(|p| lum(*p) > 0.03).map_or(0, |i| i + 1));
        calm.push(f.iter().map(|p| p[0] + p[1] + p[2]).sum::<f32>());
    }
    let (lo, hi) = (*tops[35..].iter().min().unwrap(), *tops[35..].iter().max().unwrap());
    println!("dance in FIGHT, no punch: lit top {lo}..{hi} of {N}");
    assert!(hi > 0, "the dance draws in FIGHT");
    assert!(hi <= N * 45 / 100, "punch reach on: the idle dance peaks near 0.42 of the strip, not the full height ({hi})");
    assert!(hi - lo >= N * 12 / 100, "it swings with the beat ({lo}..{hi})");
    let calm = calm[35..].iter().sum::<f32>() / 105.0;
    let ev = [punch_detected(50.0), scored(50.0)];
    let mut during = Vec::new();
    for k in 0..40 {
        let e: &[Event] = if k == 0 { &ev } else { &[] };
        let f = added(&with.frame(e), &without.frame(e));
        during.push(f.iter().map(|p| p[0] + p[1] + p[2]).sum::<f32>());
    }
    let ducked = during[3..18].iter().sum::<f32>() / 15.0;
    let back = during[32..].iter().sum::<f32>() / 8.0;
    println!("dance duck: calm {calm:.1}, ducked {ducked:.1}, back {back:.1}");
    assert!(ducked < calm * 0.25, "the dance ducks while the punch plays: {ducked} vs {calm}");
    assert!(back > calm * 0.6, "and comes back (raised by the punch's boost): {back} vs {calm}");
    for state in [ArenaState::Shout, ArenaState::Cooldown] {
        let mut a = Rig::new(state, &d, true);
        let mut b = Rig::new(state, &d, false);
        assert_eq!(a.run(80), b.run(80), "{state}: no beat layer outside FIGHT");
    }
}


/// STANDBY (Yarden 6.12: "the light in standby should be the breaths we talked about"): the realtime breath in one colour
/// (Yarden's lab values: hue 138, green), from dark into a raised cosine between `led.standby_floor` and `led.standby_peak` with `led.standby_period_sec`, never a jump,
/// and byte for byte the led crate's frames (`led::standby`, which `led_parity.mjs` pins for the simulator's wasm).
/// A bug this still misses: the real strip's look at the event (the controller's ABL and master brightness scale it).
#[test]
fn standby_is_the_breath_byte_for_byte_the_renderers() {
    let led = led();
    let style = standby_style(&led);
    let mut scene = Scene::new(ArenaState::Standby, &led);
    let strips = vec![ColumnLayout::new(0, 1, N, false)];
    let (mut levels, mut one, mut t) = (Vec::new(), Vec::new(), 0.0f32);
    for k in 0..(20.0 / DT) as usize {
        let inputs = scene.begin_frame(DT);
        let rgb = scene.render(0, &strips, &inputs, DT);
        t = style.wrap(t + DT); // the scene's clock: dt summed, whole breaths dropped
        shadow_warrior_led::standby::render(&style, N, t, &mut one);
        assert_eq!(rgb, one, "frame {k}: the brain draws the renderer's bytes");
        assert!(rgb.chunks(3).all(|p| p == &rgb[0..3] && p[0] == 0 && p[2] <= p[1]), "frame {k}: one green on every LED");
        levels.push(rgb[1] as f32 / 255.0);
    }
    assert!(levels[0] < 0.01, "starts from dark: {}", levels[0]);
    assert!(levels.windows(2).all(|w| (w[1] - w[0]).abs() <= 4.0 / 255.0), "smooth: no step over 4/255");
    let settled = &levels[(led.standby_ease_sec / DT) as usize..];
    let (lo, hi) = settled.iter().fold((f32::MAX, 0.0f32), |(a, b), &v| (a.min(v), b.max(v)));
    assert!((hi - led.standby_peak).abs() < 0.01 && (lo - led.standby_floor).abs() < 0.01, "breathes {lo}..{hi}");
    let mid = (lo + hi) / 2.0; // upward crossings of the middle level, one per breath
    let ups: Vec<usize> = (1..settled.len()).filter(|&i| settled[i - 1] < mid && settled[i] >= mid).collect();
    let period = (ups[1] - ups[0]) as f32 * DT;
    assert!((period - led.standby_period_sec).abs() < 0.1, "one breath every {period} s");
    // the colour and levels follow the config
    let blue = LedConfig { standby_hue: 240.0, standby_peak: 0.5, ..led };
    let mut s = Scene::new(ArenaState::Standby, &blue);
    let mut top = 0u8;
    for _ in 0..(12.0 / DT) as usize {
        let inputs = s.begin_frame(DT);
        let rgb = s.render(0, &strips, &inputs, DT);
        assert!(rgb[0] == 0 && rgb[1] == 0, "blue only");
        top = top.max(rgb[2]);
    }
    assert_eq!(top, (0.5f32 * 255.0).round() as u8);
}
