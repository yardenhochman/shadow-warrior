//! The FIGHT activity meter through the brain's realtime path (docs/GAME.md "Activity meter"): bus events in, the
//! realtime loop's [`Scene`] with presets (fights start in inferno) and the beat layer, LED frames out.
//!
//! * `meter_climbs_tiers_changes_palette_and_drains_back`: sustained strong punching climbs to tier 3, the rise colour
//!   moves from fire to arcade green to storm blue, and after the punching stops the tier falls to 0 and a probe punch is
//!   fire again; the max tier (default 1) keeps it all fire.
//! * `meter_background_is_calm_frame_to_frame`: with the meter up the background moves in eased envelopes on the real
//!   strip's frames (no hard per-LED cuts, no strip-wide blinks besides the punch flash).
//! * `render_meter_time_strips` (ignored, `METER_STRIP_OUT=<dir>`): time strips for the docs / review (x = time, y = the
//!   strip, LED 0 at the bottom; a band under it shows the meter level in the tier's colour).
use super::*;
use crate::core::events::AccelerationData;
use crate::core::EventBus;
use crate::led::beat::BeatGrid;
use crate::led::presets::{PresetId, PresetSelector};

const DT: f32 = 1.0 / 30.0;
const N: usize = 180;

struct Run {
    scene: Scene,
    bus: Arc<EventBus>,
    rx: Subscription,
    strips: Vec<ColumnLayout>,
    pos: Arc<crate::services::music_manager::FixedPosition>,
    t: f64,
}

fn punch_events(power: f32) -> [Event; 2] {
    let cfg = crate::config::ArenaConfig::default();
    let s = crate::services::scoring::score_punch(&cfg, power, 1.0);
    [
        Event::PunchDetected { power, acceleration: AccelerationData { x: 0.0, y: 0.0, z: 0.0, magnitude: 0.0, timestamp: chrono::Utc::now() } },
        Event::PunchScored { points: s.points, intensity: s.intensity, strong: s.strong, timing: s.timing, fall_sec: cfg.timing_fall_sec, festive: s.festive },
    ]
}

impl Run {
    /// FIGHT with every preset enabled (so it starts in inferno), a 120 bpm beat, one 180-LED column.
    fn new(led: &LedConfig) -> Run {
        let led = &super::led_golden::with_old_punch(led); // these tests measure the old punch; Punch v2 is the default since 8.12
        // and the picker's fire fight (inferno), not the FIGHT look (`led.fight_look`, neon_dojo by default since 10.12)
        let led = &LedConfig { fight_look: String::new(), ..led.clone() };
        let bus = Arc::new(EventBus::new(256));
        let rx = bus.subscribe();
        let sel = Arc::new(PresetSelector::from_config(led, None));
        let mut scene = Scene::with_presets(ArenaState::Fight, led, sel);
        let (clock, pos) = crate::services::music_manager::MusicClock::fixed("song.mp3", 0.0);
        let grid = BeatGrid { beats: (0..400).map(|i| i as f64 * 0.5).collect(), accent: vec![0.8; 400], ..Default::default() };
        let grids = std::collections::HashMap::from([("song.mp3".to_string(), Arc::new(grid))]);
        scene.set_beat(BeatSource { clock, grids: Arc::new(grids) }, led);
        Run { scene, bus, rx, strips: vec![ColumnLayout::new(0, 1, N, false)], pos, t: 1.0 }
    }

    fn frame(&mut self, punch: Option<f32>) -> Vec<u8> {
        if let Some(p) = punch {
            for e in punch_events(p) {
                self.bus.publish(e);
            }
        }
        self.scene.drain_events(&mut self.rx);
        self.pos.set(Some(self.t));
        self.t += DT as f64;
        let inputs = self.scene.begin_frame(DT);
        self.scene.begin_beat(DT, || 1);
        self.scene.render(0, &self.strips, &inputs, DT)
    }

    fn meter(&self) -> (f32, u32, [f32; 2]) {
        match &self.scene {
            Scene::Live { scene, .. } => scene.meter().map_or((0.0, 0, [0.0; 2]), |m| (m.level(), m.tier(), m.palette())),
            _ => (0.0, 0, [0.0; 2]),
        }
    }

    /// `secs` seconds, a punch of `power` every `every` seconds from the first frame (`power` 0 = idle). Frames with
    /// the meter's (level, tier, palette) after each.
    fn play(&mut self, power: f32, every: f32, secs: f32) -> Vec<(Vec<u8>, (f32, u32, [f32; 2]))> {
        let frames = (secs / DT).round() as usize;
        let step = ((every / DT).round() as usize).max(1);
        (0..frames)
            .map(|i| {
                let f = self.frame((power > 0.0 && i % step == 0).then_some(power));
                (f, self.meter())
            })
            .collect()
    }
}

/// Mean colour (normalised to its brightest channel) of the lit LEDs of the frames, ignoring near-white ones (flashes).
fn rise_colour(frames: &[Vec<u8>]) -> [f32; 3] {
    let mut acc = [0.0f32; 3];
    for f in frames {
        for p in f.chunks(3) {
            let (r, g, b) = (p[0] as f32, p[1] as f32, p[2] as f32);
            let (mx, mn) = (r.max(g).max(b), r.min(g).min(b));
            if mx > 120.0 && mn < 0.6 * mx {
                acc[0] += r;
                acc[1] += g;
                acc[2] += b;
            }
        }
    }
    let m = acc[0].max(acc[1]).max(acc[2]).max(1.0);
    [acc[0] / m, acc[1] / m, acc[2] / m]
}

#[test]
fn meter_climbs_tiers_changes_palette_and_drains_back() {
    // the full strip slowed to 30 s (its slowest): the rise colours below are read on the wire, and the whole-strip dance at
    // its default 3 s (tinted by the frame under it) would be counted as rise light; the full strip has its own tests
    // the rise colours are read on the wire: the game's older soft column (`led.punch_fx`, Yarden's lab values 6.12 are a solid snapped run)
    // and no heat ring (the effects table) or cyan echoes on top of it; the tier palettes themselves are what this test is about
    let obj = |v: serde_json::Value| v.as_object().unwrap().clone();
    let led = LedConfig { meter_max_tier: 3, fullstrip_sec: 30.0, strong_echoes: 0, punch_fx: obj(serde_json::json!({ "rise_look": 1 })), fight_fx: obj(serde_json::json!({ "x_heat_on": 0 })), ..LedConfig::default() };
    let mut r = Run::new(&led);
    assert!(matches!(&r.scene, Scene::Live { scene, .. } if scene.preset() == Some(PresetId::Inferno)), "fights start in fire");
    let idle = r.play(0.0, 1.0, 1.0);
    assert_eq!(idle.last().unwrap().1 .1, 0);
    // the first punches: fire (power 88 is strong: the strong punch's magenta over inferno's red; red leads)
    let first = r.play(88.0, 0.5, 2.0);
    let fire = rise_colour(&first.iter().map(|f| f.0.clone()).collect::<Vec<_>>());
    eprintln!("fire {fire:?}");
    assert!(fire[0] >= 0.99 && fire[1] < 0.6, "fire rise colour {fire:?}");
    let more = r.play(88.0, 0.5, 26.0);
    let tier_at = |t: u32| more.iter().position(|f| f.1 .1 >= t).map(|i| 2.0 + (i + 1) as f32 * DT);
    let (t1, t2, t3) = (tier_at(1).unwrap(), tier_at(2).unwrap(), tier_at(3).unwrap());
    eprintln!("brain path, power 88 twice a second: tier 1 at {t1:.1} s, tier 2 at {t2:.1} s, tier 3 at {t3:.1} s");
    assert!(t1 < t2 && t2 < t3 && t3 < 24.0);
    // 1.2 s into tier 2 the strong punches are arcade yellow over a green rise; into tier 3 storm violet over blue
    let window = |from: f32| -> Vec<Vec<u8>> {
        let i = ((from - 2.0) / DT) as usize;
        more[i..(i + 30).min(more.len())].iter().map(|f| f.0.clone()).collect()
    };
    let arcade = rise_colour(&window(t2 + 1.2));
    eprintln!("arcade {arcade:?}");
    assert!(arcade[1] >= 0.85 && arcade[2] < 0.45, "arcade rise colour {arcade:?}");
    let storm = rise_colour(&window(t3 + 1.2));
    eprintln!("storm {storm:?}");
    assert!(storm[2] >= 0.99 && storm[0] < 0.85 && storm[1] > fire[1], "storm rise colour {storm:?}");
    // crossfade: the palette weight never jumps by more than one frame's share of FADE_SEC
    let mut prev = [0.0f32; 2];
    for (_, (_, _, p)) in &more {
        assert!((p[0] - prev[0]).abs() <= DT / shadow_warrior_led::meter::FADE_SEC + 1e-4, "{prev:?} -> {p:?}");
        assert!((p[1] - prev[1]).abs() <= DT / shadow_warrior_led::meter::FADE_SEC + 1e-4, "{prev:?} -> {p:?}");
        prev = *p;
    }
    // the background: the beat dance fills a growing part of the strip (Yarden 5.12 evening): the lower part when idle,
    // nearly the whole strip under sustained heavy punching
    let lit = |fr: &[(Vec<u8>, (f32, u32, [f32; 2]))]| -> f32 {
        let n: usize = fr.iter().map(|f| f.0.chunks(3).filter(|p| p[0].max(p[1]).max(p[2]) > 40).count()).sum();
        n as f32 / (fr.len() * N) as f32
    };
    let (quiet, busy) = (lit(&idle), lit(&more[more.len() - 60..]));
    eprintln!("lit share of the strip: idle {quiet:.2}, heavy punching {busy:.2}");
    assert!(quiet < 0.35 && busy > 0.75, "background: idle {quiet}, heavy {busy}");
    // stop: tier 0 within a few seconds, the palette back to fire a second later; a probe punch is fire again
    let rest = r.play(0.0, 1.0, 5.0);
    let calm = lit(&rest[rest.len() - 30..]);
    assert!(calm < 0.4, "the background drains back to the lower part: {calm}");
    let back = rest.iter().position(|f| f.1 .1 == 0).map(|i| (i + 1) as f32 * DT).expect("tier 0 within 5 s");
    eprintln!("brain path: tier 0 {back:.1} s after the last punch");
    assert!(back < 4.0);
    assert_eq!(rest.last().unwrap().1 .2, [0.0, 0.0], "palette back to fire");
    let probe = r.play(88.0, 10.0, 0.6);
    let again = rise_colour(&probe.iter().map(|f| f.0.clone()).collect::<Vec<_>>());
    assert!((again[0] - fire[0]).abs() < 0.05 && (again[1] - fire[1]).abs() < 0.1 && (again[2] - fire[2]).abs() < 0.1, "fire again {again:?} vs {fire:?}");

    // the default max tier (1): the same punching stays fire
    let mut d = Run::new(&LedConfig { meter_max_tier: 1, ..led.clone() });
    let all = d.play(88.0, 0.5, 28.0);
    assert_eq!(all.iter().map(|f| f.1 .1).max(), Some(1));
    assert!(all.iter().all(|f| f.1 .2 == [0.0, 0.0]));
    let late = rise_colour(&all[all.len() - 60..].iter().map(|f| f.0.clone()).collect::<Vec<_>>());
    assert!(late[0] >= 0.99 && late[1] < 0.6, "still fire at max tier 1: {late:?}");
}

/// Largest per-LED channel step between two consecutive frames (0..255) and the largest share of the strip that steps by more
/// than a quarter in one frame (a "blink").
fn steps(frames: &[(Vec<u8>, (f32, u32, [f32; 2]))]) -> (u8, f32) {
    let (mut big, mut blink) = (0u8, 0.0f32);
    for w in frames.windows(2) {
        let (a, b) = (&w[0].0, &w[1].0);
        let mut n = 0;
        for (p, q) in a.chunks(3).zip(b.chunks(3)) {
            let d = (0..3).map(|j| p[j].abs_diff(q[j])).max().unwrap();
            big = big.max(d);
            n += (d > 64) as usize;
        }
        blink = blink.max(n as f32 / N as f32);
    }
    (big, blink)
}

#[test]
fn meter_background_is_calm_frame_to_frame() {
    // Yarden 5.12: on the real strip the fight already flickers; the lit background must move in eased envelopes (fast
    // attack, ~80-150 ms release), no hard on/off cuts and no full-strip blinks besides the punch flash. Measured on the
    // background alone: the window from 1.1 s after the last punch (ring, echoes, sparks and the falling timing segment over)
    // while the meter is still up.
    for drums in [2u8, 3] {
        let mut r = Run::new(&LedConfig { meter_max_tier: 3, drum_hits: drums, ..LedConfig::default() });
        r.play(90.0, 0.45, 20.0);
        let after = r.play(0.0, 1.0, 2.1);
        let bg = &after[(1.1 / DT) as usize..];
        assert!(bg.iter().all(|f| f.1 .0 > 0.4), "drums {drums}: the meter is still up in the window");
        let (big, blink) = steps(bg);
        eprintln!("drums {drums}: background frame-to-frame step max {big}/255, blink share {blink:.2}");
        assert!(big <= 90, "drums {drums}: a per-LED step of {big}/255 in one frame (hard cut)");
        assert!(blink <= 0.1, "drums {drums}: {:.0} % of the strip stepped by > 1/4 in one frame", blink * 100.0);
    }
}

/// Share of the strip's LEDs whose brightest channel is above 10 % (25.5/255) in one frame.
fn lit_share(f: &[u8]) -> f32 {
    f.chunks(3).filter(|p| p[0].max(p[1]).max(p[2]) > 25).count() as f32 / (f.len() / 3) as f32
}

#[test]
fn moderate_punching_fills_the_whole_strip_between_beats_too_and_drains_in_about_four_seconds() {
    // Yarden 6.12: "when players are hitting and active, the dancing lights fill the WHOLE strip"; 9.12: "never fill the bar
    // all the way with them, because then you can't see them: at most 80% or so; momentarily full is fine, just not for
    // seconds". Power 50 once a second (the default config: highest tier 1): from ~3 s on every frame still has the
    // background lit (>= 75 % of the LEDs, the frames between beats included) but no stretch of frames has >= 95 % lit for
    // longer than the punch's own flash plus a beat (0.4 s); after the last punch it is back to the lower part within about 4 s.
    for drums in [0u8, 1, 2, 3] {
        let mut r = Run::new(&LedConfig { drum_hits: drums, ..LedConfig::default() });
        let idle = r.play(0.0, 1.0, 2.0);
        let quiet = idle.iter().map(|f| lit_share(&f.0)).fold(0.0, f32::max);
        let fr = r.play(50.0, 1.0, 7.0); // punches at 0..6 s, the last one at 6 s
        let after = &fr[(3.4 / DT) as usize..];
        let worst = after.iter().map(|f| lit_share(&f.0)).fold(1.0, f32::min);
        let (mut run, mut longest) = (0usize, 0usize);
        for f in after {
            run = if lit_share(&f.0) >= 0.95 { run + 1 } else { 0 };
            longest = longest.max(run);
        }
        let longest_sec = longest as f32 * DT;
        eprintln!("drums {drums}: idle max lit {quiet:.2}, after 3.4 s of power 50 once a second: min lit {worst:.3}, longest stretch >= 95 % lit {longest_sec:.2} s");
        assert!(quiet < 0.5, "drums {drums}: idle the dance is the lower part ({quiet})");
        assert!(worst >= 0.75, "drums {drums}: a frame with only {:.1} % lit while punching", worst * 100.0);
        assert!(longest_sec <= 0.4, "drums {drums}: the strip stays >= 95 % lit for {longest_sec:.2} s while punching (the dancing lights are not seen)");
        // stop (the last punch was 1 s before the end of `fr`): lower part again ~4 s after it
        let rest = r.play(0.0, 1.0, 5.0);
        let shares: Vec<f32> = rest.iter().map(|f| lit_share(&f.0)).collect();
        let back = shares.iter().position(|&x| x < 0.5).map(|i| 1.0 + (i + 1) as f32 * DT).expect("drains");
        eprintln!("drums {drums}: under half lit {back:.2} s after the last punch");
        assert!((2.5..=4.3).contains(&back), "drums {drums}: under half lit {back} s after the last punch");
        assert!(shares[shares.len() - 30..].iter().all(|&x| x < 0.5), "drums {drums}: and it stays down");
    }
}

/// x = frame, y = LED (0 at the bottom, 2 px each), then a 3 px gap and a 16 px band with the meter level.
fn write_strip(path: &std::path::Path, frames: &[(Vec<u8>, (f32, u32, [f32; 2]))], px: usize) {
    use std::io::Write;
    let (w, band, gap) = (frames.len() * px, 16, 3);
    let h = N * 2 + gap + band;
    let mut img = vec![0u8; w * h * 3];
    let tier_rgb = [[200u8, 70, 20], [255, 140, 30], [60, 230, 40], [70, 90, 255]];
    for (x, (f, (level, tier, _))) in frames.iter().enumerate() {
        for dx in 0..px {
            let col = x * px + dx;
            for led in 0..N {
                for dy in 0..2 {
                    let y = (N - 1 - led) * 2 + dy;
                    let o = (y * w + col) * 3;
                    img[o..o + 3].copy_from_slice(&f[led * 3..led * 3 + 3]);
                }
            }
            let filled = (level * band as f32).round() as usize;
            for b in 0..band {
                let y = h - 1 - b;
                let o = (y * w + col) * 3;
                let c = if b < filled { tier_rgb[*tier as usize] } else { [25, 25, 25] };
                img[o..o + 3].copy_from_slice(&c);
            }
        }
    }
    let mut out = std::fs::File::create(path).unwrap();
    write!(out, "P6\n{w} {h}\n255\n").unwrap();
    out.write_all(&img).unwrap();
}

#[test]
#[ignore = "writes pictures: METER_STRIP_OUT=<dir> cargo test render_meter_time_strips -- --ignored"]
fn render_meter_time_strips() {
    let dir = std::path::PathBuf::from(std::env::var("METER_STRIP_OUT").expect("set METER_STRIP_OUT"));
    // the story Yarden asked for: idle (the dance in the lower part), light activity (power 50 every 0.7 s), heavy
    // activity (power 90 every 0.45 s), then the drain; at the default max tier (1) and with every tier (3)
    // (drum_hits 3 = the dance mode the live engine runs; its colours are the song sections' palettes)
    for (name, cap, drums) in [("meter_story_max_tier_1", 1u32, 2u8), ("meter_story_max_tier_3", 3, 2), ("meter_story_dance_mode_max_tier_1", 1, 3)] {
        let mut r = Run::new(&LedConfig { meter_max_tier: cap, drum_hits: drums, ..LedConfig::default() });
        let mut all = r.play(0.0, 1.0, 3.0);
        all.extend(r.play(50.0, 0.7, 10.0));
        all.extend(r.play(90.0, 0.45, 22.0));
        all.extend(r.play(0.0, 1.0, 6.0));
        write_strip(&dir.join(format!("{name}.ppm")), &all, 1);
        // a 1.2 s close-up of one heavy-activity punch: ring over the background, 8 px per frame
        let mut r = Run::new(&LedConfig { meter_max_tier: cap, drum_hits: drums, ..LedConfig::default() });
        r.play(90.0, 0.45, 24.0);
        r.play(0.0, 1.0, 0.3);
        let close = r.play(90.0, 10.0, 1.2);
        write_strip(&dir.join(format!("{name}_one_punch_closeup.ppm")), &close, 8);
    }
    // one strip per tier: max tier k, 25 s of strong punching to settle, then 4 s of it
    for k in 0..=3u32 {
        let mut r = Run::new(&LedConfig { meter_max_tier: k, ..LedConfig::default() });
        r.play(88.0, 0.5, 25.0);
        let frames = r.play(88.0, 0.5, 4.0);
        assert_eq!(frames.last().unwrap().1 .1, k);
        write_strip(&dir.join(format!("meter_tier_{k}.ppm")), &frames, 4);
    }
}

/// Punch flashes and background blinks at a full meter: `secs` of power-90 punching every 0.45 s after 20 s of it (the meter
/// full). Checks that every flash frame is one colour on the whole strip and that each punch flashes for >= 2 frames; returns
/// the largest share of the strip that stepped by more than a quarter between two frames that are both outside a flash.
/// The strong punches' echoes are the whole-strip blocks here (`echo_fade_ms` 0, as when the verifier wrote these tests):
/// blocks are flash frames, while the default fading echo is a whole-strip light drawn over the frame whose onset would count
/// as a background blink (the wire harness measures the default echoes; docs/LEDS.md "Flicker on the real strip").
fn full_meter_blinks(cap: u32, drums: u8, secs: f32) -> f32 {
    let mut r = Run::new(&LedConfig { meter_max_tier: cap, drum_hits: drums, echo_fade_ms: 0.0, ..LedConfig::default() });
    r.play(90.0, 0.45, 20.0);
    assert!(r.meter().0 > 0.95, "cap {cap}, drums {drums}: the meter is full");
    let step = (0.45 / DT).round() as usize;
    let mut fr: Vec<(Vec<u8>, bool)> = Vec::new();
    // the top of the punch column per frame: since 6.12 (Yarden, "a solid line") the rise is a column from LED 0 that grows
    // and shrinks by up to ~60 LEDs a frame; that is the punch, not the background, so its LEDs are left out of the blink
    let mut tops: Vec<Option<f32>> = Vec::new();
    for i in 0..(secs / DT) as usize {
        let f = r.frame((i % step == 0).then_some(90.0));
        let flash = matches!(&r.scene, Scene::Live { scene, .. } if scene.flash_active(0, 0));
        tops.push(match &r.scene { Scene::Live { scene, .. } => scene.rise_top(0, 0), _ => None });
        fr.push((f, flash));
    }
    // every punch's own flash holds >= 2 frames from the punch frame (a strong punch's echoes add short flashes later)
    for (k, (f, flash)) in fr.iter().enumerate() {
        if *flash {
            assert!(f.chunks(3).all(|p| p == &f[..3]), "cap {cap}, drums {drums}: flash frame {k} is not one colour on the whole strip");
        }
        if k % step == 0 && k + 2 < fr.len() {
            assert!(fr[k].1 && fr[k + 1].1, "cap {cap}, drums {drums}: the punch at frame {k} flashes for >= 2 frames");
        }
    }
    let mut worst = 0.0f32;
    for (k, w) in fr.windows(2).enumerate().filter(|(_, w)| !w[0].1 && !w[1].1) {
        let column = tops[k].into_iter().chain(tops[k + 1]).fold(-1.0f32, f32::max);
        let n = w[0].0.chunks(3).zip(w[1].0.chunks(3)).enumerate()
            .filter(|(i, (p, q))| *i as f32 > column + 1.0 && (0..3).any(|j| p[j].abs_diff(q[j]) > 64))
            .count();
        worst = worst.max(n as f32 / N as f32);
    }
    eprintln!("cap {cap}, drums {drums}, full meter while punching: largest blink outside the flash {:.0} % of the strip", worst * 100.0);
    worst
}

/// Verifier pass 5.12: at a full meter (the background lit over the whole strip, eased by the envelope) the punch flash is
/// still the whole strip and nothing else on the brain's realtime path at every tier and drum mode, and in the dance mode
/// (`drum_hits` 3, what the live engine runs) at the default highest tier nothing outside the flash blinks while punching
/// (the existing calm test looks only at the window after the punching).
#[test]
fn at_a_full_meter_the_flash_is_the_whole_strip_and_the_dance_does_not_blink_while_punching() {
    for (cap, drums) in [(1u32, 2u8), (3, 2), (3, 3)] {
        full_meter_blinks(cap, drums, 8.0);
    }
    let worst = full_meter_blinks(1, 3, 30.0);
    assert!(worst <= 0.25, "drums 3, cap 1: {:.0} % of the strip stepped by > 1/4 in one frame outside the flash", worst * 100.0);
}

/// Verifier 5.12, fixed 6.12: with `drum_hits` 2 (the brain's default) and a full meter, a beat that landed on the second
/// frame after a punch (or echo) flash brightened about three quarters of the strip by more than a quarter in one frame
/// (mean 41 -> 79 of 255; 77 %). Cause: punches every 0.45 s hold the dance's punch boost at its cap (1.6, pump x2.9) and the
/// meter has grown the dance to the whole strip, so a beat is a strip-wide step; the background envelope's 35 ms attack let
/// 61 % of it through in one 33 ms frame. The envelope now also limits its rise (`meter::ENV_MAX_RISE_PER_SEC`); the flashes
/// only made the step visible where the beat missed them. Red -> green: 77 % -> 9 % on 9a2c74d (the 6-LED ring), 32 % -> 0 %
/// on the solid-column rise. Since the full-strip background (lit floor `led.fullstrip_min_lit` 0.6, never dark between
/// beats) the step stays at 0 % even without the limit (7 % with floor 0), so this test now guards the symptom and
/// `meter::tests` guards the limit itself (a 0.8 step rises at most 42/255 a frame). The beat must still pump: the strip's mean brightness swings by at
/// least 12/255 within each beat while the meter is full.
/// A bug this still misses: tier 3's accents step ~30-40 % of the strip in a frame (not the dance), and a slower beat pump
/// that still swings 12/255 can read as flat on the 26-level strip.
#[test]
fn drum_hits_two_beat_step_after_the_flash_at_a_full_meter() {
    let base = full_meter_blinks(0, 2, 30.0);
    let worst = full_meter_blinks(1, 2, 30.0);
    assert!(worst <= 0.25, "drums 2, cap 1: {:.0} % of the strip stepped by > 1/4 in one frame (cap 0: {:.0} %)", worst * 100.0, base * 100.0);
    // the beat still pumps: right after the punching stops (the meter full, the boost decaying) each beat (15 frames) swings
    // the strip's mean brightness
    let mut r = Run::new(&LedConfig { meter_max_tier: 1, drum_hits: 2, ..LedConfig::default() });
    r.play(90.0, 0.45, 20.0);
    let after = r.play(0.0, 1.0, 2.6);
    let mean: Vec<f32> = after[(1.1 / DT) as usize..].iter().map(|f| f.0.iter().map(|&x| x as f32).sum::<f32>() / f.0.len() as f32).collect();
    let swing = mean.chunks(15).filter(|c| c.len() == 15).map(|c| c.iter().cloned().fold(0.0f32, f32::max) - c.iter().cloned().fold(255.0f32, f32::min)).fold(255.0f32, f32::min);
    eprintln!("drums 2, cap 1, full meter: smallest beat swing of the strip mean {swing:.1}/255");
    assert!(swing >= 12.0, "the beat still pumps the strip: swing {swing:.1}/255");
}

/// Verifier pass 5.12: `led.meter_max_tier` 0 = the meter changes nothing on the brain's path, not even the background: the
/// same fight with and without punching history gives the background at level 0 and no palette, and with every cap the
/// background drains to level 0 (the raw dance, envelope reset) after the punching stops.
#[test]
fn max_tier_zero_keeps_the_background_at_rest_and_every_cap_drains_to_raw() {
    let mut r = Run::new(&LedConfig { meter_max_tier: 0, ..LedConfig::default() });
    let fr = r.play(95.0, 0.3, 25.0);
    assert!(fr.iter().all(|f| f.1 .1 == 0 && f.1 .2 == [0.0, 0.0]), "cap 0: tier 0 and fire throughout");
    let bg = match &r.scene {
        Scene::Live { scene, .. } => scene.meter().unwrap().background(),
        _ => unreachable!(),
    };
    assert_eq!(bg, 0.0, "cap 0: no background growth (the level itself {})", r.meter().0);
    for cap in 1..=3u32 {
        let mut r = Run::new(&LedConfig { meter_max_tier: cap, ..LedConfig::default() });
        r.play(95.0, 0.3, 25.0);
        // the level follows the activity's 1.5 s tail: tier 0 within 4 s, about empty by 8 s, exactly 0 (the raw dance and the
        // envelope reset) once the activity is under 1e-4, about 16 s after punching this hard
        let rest = r.play(0.0, 1.0, 20.0);
        let at = |s: f32| rest[(s / DT) as usize - 1].1;
        // (punching this fast fills the activity past what holds the meter full, so tier 0 comes later than the 2.8 s after
        // power 85-90 twice a second)
        assert_eq!(at(6.0).1, 0, "cap {cap}: tier 0 6 s after the last punch");
        assert!(at(8.0).0 < 0.02, "cap {cap}: level {} 8 s after the last punch", at(8.0).0);
        let zero = rest.iter().position(|f| f.1 .0 == 0.0).map(|i| (i + 1) as f32 * DT);
        eprintln!("cap {cap}: level exactly 0 {zero:?} s after the last punch");
        assert!(zero.is_some_and(|z| z <= 20.0), "cap {cap}: the level never returns to exactly 0");
    }
}
