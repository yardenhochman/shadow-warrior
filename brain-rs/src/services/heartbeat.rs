//! The FIGHT inactivity heartbeat (docs/GAME.md "Fight", ported from the simulator's `ambience_live.js`): when the fight is
//! `arena.fight_inactivity_warn_sec` (5 s) from ending for lack of punches and shouts, a steady lub-dub at 60 bpm starts at
//! half level and fades to silence at the moment the fight ends. Any punch or shout resets the timer and so stops it.
//!
//! The arena's fight monitor publishes `FightInactivityWarning { left_sec, window_sec }` about 4 times a second while the
//! warning lasts; this service turns that into beats. The beat itself is synthesized here (two pitch-falling thumps and a
//! muffled knock each for the lub and the dub, as the sim's Web Audio graph), so it needs no sound file and works with
//! `sound.enabled` off. `sound.heartbeat` (default on) switches it, `sound.heartbeat_volume` scales it.
//!
//! [`HeartbeatClock`] decides when a beat plays and how loud (pure, explicit `Instant`s, unit-tested); [`BeatOutput`] is the
//! audio seam (rodio for real, a fake in tests).
use std::sync::Arc;
use std::time::{Duration, Instant};

use anyhow::{Context, Result};
use tracing::{debug, info, warn};

use crate::core::{Event, SharedEventBus};

/// Level of the first beat of the warning (the sim's `WARN_START_LEVEL`); it falls linearly to 0 at the timeout.
pub const WARN_START_LEVEL: f32 = 0.5;
/// Beats per minute of the warning heartbeat (the sim's `WARN_BPM`).
pub const WARN_BPM: f32 = 60.0;
/// A warning older than this means it ended (a punch, a shout, the fight is over).
const WARNING_STALE: Duration = Duration::from_millis(600);
/// Sample rate of the synthesized beat.
const RATE: u32 = 22_050;

/// The sim's `warnLevel(left, window)`: 0.5 at the start of the window, falling linearly to 0 at the timeout.
pub fn warn_level(left_sec: f32, window_sec: f32) -> f32 {
    if !(window_sec > 0.0) || !left_sec.is_finite() || left_sec >= window_sec {
        return 0.0;
    }
    WARN_START_LEVEL * left_sec.max(0.0) / window_sec
}

/// When to play the next beat. Feed it the warnings and anything that ends them, poll it with `due`.
#[derive(Debug, Default)]
pub struct HeartbeatClock {
    /// The last warning: (when it arrived, left_sec, window_sec).
    warning: Option<(Instant, f32, f32)>,
    next_beat: Option<Instant>,
}

impl HeartbeatClock {
    pub fn on_event(&mut self, event: &Event, now: Instant) {
        match event {
            Event::FightInactivityWarning { left_sec, window_sec } => self.warning = Some((now, *left_sec, *window_sec)),
            // a punch or a shout resets the inactivity timer; any state change ends the fight's warning
            Event::PunchDetected { .. } | Event::ShoutDetected { .. } | Event::StateChanged { .. } | Event::FightEnded { .. } => {
                self.stop()
            }
            _ => {}
        }
    }

    fn stop(&mut self) {
        self.warning = None;
        self.next_beat = None;
    }

    /// The level (0..0.5) of a beat to play now, if one is due.
    pub fn due(&mut self, now: Instant) -> Option<f32> {
        let (at, left, window) = self.warning?;
        if now.duration_since(at) > WARNING_STALE {
            self.stop();
            return None;
        }
        // the time left now, from the last warning
        let left_now = left - now.duration_since(at).as_secs_f32();
        let level = warn_level(left_now, window);
        if level <= 0.0 {
            return None;
        }
        let next = *self.next_beat.get_or_insert(now);
        if now < next {
            return None;
        }
        self.next_beat = Some(next.max(now - Duration::from_millis(100)) + Duration::from_secs_f32(60.0 / WARN_BPM));
        Some(level)
    }
}

/// One lub-dub, mono f32 at [`RATE`], peak about 1 at level 1: the sim's `beat()` (gap = one beat at 60 bpm, the dub 0.3 s
/// after the lub), without its saturation and low-pass bus.
pub fn lub_dub() -> Vec<f32> {
    let len = (RATE as f32 * 0.65) as usize;
    let mut out = vec![0.0f32; len];
    // thump: a sine falling exponentially from f to f2 over 0.09 s, 4 ms attack, exponential decay to -80 dB at `dec`
    let mut thump = |t0: f32, f: f32, f2: f32, pk: f32, dec: f32| {
        let start = (t0 * RATE as f32) as usize;
        let mut phase = 0.0f32;
        for (i, o) in out.iter_mut().enumerate().skip(start) {
            let t = (i - start) as f32 / RATE as f32;
            if t > dec + 0.03 {
                break;
            }
            let freq = f * (f2 / f).powf((t / 0.09).min(1.0));
            phase += std::f32::consts::TAU * freq / RATE as f32;
            let env = if t < 0.004 { t / 0.004 } else { (1.0e-4f32).powf((t - 0.004) / (dec - 0.004)) };
            *o += pk * env * phase.sin();
        }
    };
    thump(0.0, 75.0, 42.0, 1.1, 0.16);
    thump(0.0, 130.0, 70.0, 0.45, 0.07);
    thump(0.3, 64.0, 38.0, 0.8, 0.14);
    thump(0.3, 115.0, 62.0, 0.3, 0.06);
    // knock: 50 ms of noise with a cubic fade, smoothed (a rough 220 Hz band) so it reads as a muffled knock
    let mut seed = 0x2545_f491u32;
    for (t0, pk) in [(0.0f32, 0.35f32), (0.3, 0.25)] {
        let start = (t0 * RATE as f32) as usize;
        let n = (0.05 * RATE as f32) as usize;
        let (mut lp, mut lp2) = (0.0f32, 0.0f32);
        for i in 0..n.min(len - start) {
            seed ^= seed << 13;
            seed ^= seed >> 17;
            seed ^= seed << 5;
            let x = (seed as f32 / u32::MAX as f32) * 2.0 - 1.0;
            lp += (x - lp) * 0.12;
            lp2 += (lp - lp2) * 0.12;
            out[start + i] += pk * 4.0 * (lp - lp2) * (1.0 - i as f32 / n as f32).powi(3);
        }
    }
    normalize(&mut out);
    warm(&mut out);
    normalize(&mut out);
    out
}

/// Scale to peak 1.
fn normalize(out: &mut [f32]) {
    let peak = out.iter().fold(0.0f32, |m, x| m.max(x.abs())).max(1e-6);
    out.iter_mut().for_each(|x| *x /= peak);
}

/// Drive of the tanh saturation (the sim's heartbeat bus curve, `tanh(2.5 x) / tanh(2.5)`).
const SAT_DRIVE: f32 = 2.5;
/// Corner of the low-pass after the saturation (the sim's 600 Hz biquad).
const WARM_LP_HZ: f32 = 600.0;

/// The sim's heartbeat bus, baked into the beat: tanh saturation then a 600 Hz low-pass. The thumps sit at 38-130 Hz, which
/// a small Bluetooth speaker barely plays; the saturation adds their odd harmonics (120-650 Hz) so the beat carries, and
/// it raises the average level against the peak. Applied at full level (the sim saturates after the fade gain), so every
/// beat has the same timbre and only its loudness fades.
fn warm(out: &mut [f32]) {
    let norm = SAT_DRIVE.tanh();
    out.iter_mut().for_each(|x| *x = (SAT_DRIVE * *x).tanh() / norm);
    // RBJ biquad low-pass, Q = 1/sqrt(2)
    let w0 = std::f32::consts::TAU * WARM_LP_HZ / RATE as f32;
    let alpha = w0.sin() / std::f32::consts::SQRT_2;
    let cw = w0.cos();
    let a0 = 1.0 + alpha;
    let (b0, b1, b2) = ((1.0 - cw) / 2.0 / a0, (1.0 - cw) / a0, (1.0 - cw) / 2.0 / a0);
    let (a1, a2) = (-2.0 * cw / a0, (1.0 - alpha) / a0);
    let (mut x1, mut x2, mut y1, mut y2) = (0.0f32, 0.0f32, 0.0f32, 0.0f32);
    for s in out.iter_mut() {
        let x = *s;
        let y = b0 * x + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
        (x2, x1, y2, y1) = (x1, x, y1, y);
        *s = y;
    }
}

/// Where the beats are played.
pub trait BeatOutput: Send {
    fn play(&mut self, samples: &Arc<[f32]>, gain: f32) -> Result<()>;
}

/// The real output: the process-wide rodio stream (see `shared_mixer`), opened on the first beat.
#[derive(Default)]
pub struct RodioBeatOutput;

impl BeatOutput for RodioBeatOutput {
    fn play(&mut self, samples: &Arc<[f32]>, gain: f32) -> Result<()> {
        let mixer = super::shared_mixer::try_mixer().context("no audio output for the heartbeat")?;
        let player = rodio::Player::connect_new(&mixer);
        player.set_volume(gain);
        let rate = std::num::NonZeroU32::new(RATE).expect("non-zero");
        let ch = std::num::NonZeroU16::new(1).expect("non-zero");
        player.append(rodio::buffer::SamplesBuffer::new(ch, rate, samples.to_vec()));
        player.detach();
        Ok(())
    }
}

/// Runs the clock on the event bus and plays the beats.
pub struct Heartbeat {
    clock: HeartbeatClock,
    output: Box<dyn BeatOutput>,
    samples: Arc<[f32]>,
    volume: f32,
    failed: bool,
}

impl Heartbeat {
    pub fn new(volume: f32, output: Box<dyn BeatOutput>) -> Self {
        Self { clock: HeartbeatClock::default(), output, samples: lub_dub().into(), volume: volume.max(0.0), failed: false }
    }

    /// One event and/or a poll at `now`; returns the level of a beat it played.
    pub fn step(&mut self, event: Option<&Event>, now: Instant) -> Option<f32> {
        if let Some(e) = event {
            self.clock.on_event(e, now);
        }
        let level = self.clock.due(now)?;
        let gain = level * self.volume;
        match self.output.play(&self.samples, gain) {
            Ok(()) => {
                debug!("Heartbeat at {level:.2}");
                self.failed = false;
            }
            Err(e) if !self.failed => {
                // logged once per failure streak; the fight goes on without it
                warn!("Heartbeat: cannot play ({e:#}); the inactivity warning stays silent");
                self.failed = true;
            }
            Err(_) => {}
        }
        Some(level)
    }

    /// Listen on the bus and poll every 50 ms.
    pub fn spawn(mut self, bus: SharedEventBus) {
        let mut rx = bus.subscribe_named("heartbeat");
        info!("Heartbeat: plays when a fight is about to end for inactivity");
        tokio::spawn(async move {
            let mut tick = tokio::time::interval(Duration::from_millis(50));
            loop {
                tokio::select! {
                    ev = rx.recv() => match ev {
                        Some(e) => { self.step(Some(&e), Instant::now()); }
                        None => break,
                    },
                    _ = tick.tick() => { self.step(None, Instant::now()); }
                }
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    #[derive(Clone, Default)]
    struct Fake(Arc<Mutex<Vec<f32>>>);
    impl BeatOutput for Fake {
        fn play(&mut self, _s: &Arc<[f32]>, gain: f32) -> Result<()> {
            self.0.lock().unwrap().push(gain);
            Ok(())
        }
    }

    fn warn(left: f32) -> Event {
        Event::FightInactivityWarning { left_sec: left, window_sec: 5.0 }
    }

    #[test]
    fn warn_level_is_the_sims() {
        assert_eq!(warn_level(5.0, 5.0), 0.0, "not yet in the window");
        assert!((warn_level(4.99, 5.0) - 0.499).abs() < 1e-3, "starts at half level");
        assert!((warn_level(2.5, 5.0) - 0.25).abs() < 1e-6);
        assert_eq!(warn_level(0.0, 5.0), 0.0, "silent at the timeout");
        assert_eq!(warn_level(2.0, 0.0), 0.0, "window 0 = off");
    }

    /// 30 s inactivity, 5 s window: the monitor warns from 25 s of quiet; beats play once a second, fading from 0.5,
    /// and stop at once on a punch.
    #[test]
    fn beats_once_a_second_fading_and_a_punch_stops_them() {
        let fake = Fake::default();
        let mut hb = Heartbeat::new(1.0, Box::new(fake.clone()));
        let t0 = Instant::now();
        let at = |s: f32| t0 + Duration::from_secs_f32(s);
        // the monitor's 250 ms ticks from 25.0 s of quiet (5.0 s left) to the timeout
        let mut i = 0;
        while i * 250 < 5000 {
            let s = 25.0 + i as f32 * 0.25;
            hb.step(Some(&warn(30.0 - s)), at(s));
            for k in 1..5 {
                hb.step(None, at(s + k as f32 * 0.05));
            }
            i += 1;
        }
        let beats = fake.0.lock().unwrap().clone();
        assert_eq!(beats.len(), 5, "one beat per second over the 5 s window: {beats:?}");
        assert!(beats[0] > 0.45 && beats[0] <= 0.5, "starts at half level: {beats:?}");
        assert!(beats.windows(2).all(|w| w[1] < w[0]), "fades: {beats:?}");
        assert!(beats[4] < 0.12, "nearly silent at the end: {beats:?}");
        // a punch ends it
        let fake = Fake::default();
        let mut hb = Heartbeat::new(1.0, Box::new(fake.clone()));
        hb.step(Some(&warn(4.0)), at(0.0));
        hb.step(Some(&Event::PunchDetected { power: 40.0, acceleration: crate::core::events::AccelerationData { x: 0.0, y: 0.0, z: 0.0, magnitude: 0.0, timestamp: chrono::Utc::now() } }), at(0.1));
        for k in 1..40 {
            hb.step(None, at(0.1 + k as f32 * 0.05));
        }
        assert_eq!(fake.0.lock().unwrap().len(), 1, "only the beat before the punch");
    }

    /// No warning for a while (the fight ended, the monitor stopped): silent.
    #[test]
    fn a_stale_warning_plays_nothing() {
        let fake = Fake::default();
        let mut hb = Heartbeat::new(1.0, Box::new(fake.clone()));
        let t0 = Instant::now();
        hb.step(Some(&warn(3.0)), t0);
        assert_eq!(hb.step(None, t0 + Duration::from_secs(2)), None);
        assert_eq!(fake.0.lock().unwrap().len(), 1);
    }

    #[test]
    fn the_beat_is_a_lub_dub_with_a_quiet_tail() {
        let s = lub_dub();
        let rms = |a: f32, b: f32| {
            let w = &s[(a * RATE as f32) as usize..(b * RATE as f32) as usize];
            (w.iter().map(|x| x * x).sum::<f32>() / w.len() as f32).sqrt()
        };
        assert!(rms(0.0, 0.1) > 0.1 && rms(0.3, 0.4) > 0.08, "lub and dub");
        assert!(rms(0.2, 0.28) < 0.02 && rms(0.55, 0.65) < 0.01, "silence between and after");
        assert!(s.iter().all(|x| x.abs() <= 1.0));
    }

    // ------------------------------------------------------------ edge cases (independent verification, 5.12)

    fn punch() -> Event {
        Event::PunchDetected { power: 40.0, acceleration: crate::core::events::AccelerationData { x: 0.0, y: 0.0, z: 0.0, magnitude: 0.0, timestamp: chrono::Utc::now() } }
    }

    /// Everything that ends the warning stops the beat at once (a shout, a state change, the fight's end, a punch), and the
    /// next warning starts it again right away.
    #[test]
    fn every_end_of_the_warning_stops_the_beat_and_a_new_warning_restarts_it() {
        let enders = [
            punch(),
            Event::shout_detected(0.8, 0.5, -20.0),
            Event::StateChanged { from: crate::core::ArenaState::Fight, to: crate::core::ArenaState::Cooldown, timestamp: chrono::Utc::now() },
            Event::FightEnded { reason: crate::core::events::FightEndReason::InactivityTimeout, timestamp: chrono::Utc::now() },
        ];
        for end in enders {
            let fake = Fake::default();
            let mut hb = Heartbeat::new(1.0, Box::new(fake.clone()));
            let t0 = Instant::now();
            let at = |s: f32| t0 + Duration::from_secs_f32(s);
            assert!(hb.step(Some(&warn(4.0)), at(0.0)).is_some(), "first beat at once");
            hb.step(Some(&end), at(0.2));
            for k in 1..30 {
                hb.step(None, at(0.2 + k as f32 * 0.05));
            }
            assert_eq!(fake.0.lock().unwrap().len(), 1, "{}: stops it", end.event_type());
            // a fresh warning (the clock ran out again) beats at once, not a second after the stopped beat
            assert!(hb.step(Some(&warn(3.0)), at(2.0)).is_some(), "{}: a new warning beats again", end.event_type());
            assert_eq!(fake.0.lock().unwrap().len(), 2);
        }
    }

    /// Malformed warnings (NaN, infinite or negative time left, a zero, negative or NaN window, time left beyond the window)
    /// play nothing and never panic.
    #[test]
    fn malformed_warnings_play_nothing() {
        let bad = [
            (f32::NAN, 5.0),
            (f32::INFINITY, 5.0),
            (-1.0, 5.0),
            (0.0, 5.0),
            (6.0, 5.0),
            (2.0, 0.0),
            (2.0, -5.0),
            (2.0, f32::NAN),
            (f32::NEG_INFINITY, f32::INFINITY),
        ];
        for (left, window) in bad {
            let fake = Fake::default();
            let mut hb = Heartbeat::new(1.0, Box::new(fake.clone()));
            let t0 = Instant::now();
            let ev = Event::FightInactivityWarning { left_sec: left, window_sec: window };
            for k in 0..20 {
                hb.step(if k % 5 == 0 { Some(&ev) } else { None }, t0 + Duration::from_millis(k * 50));
            }
            assert!(fake.0.lock().unwrap().is_empty(), "left {left} window {window}: silent");
        }
        // a NaN or negative volume plays at gain 0, an output error is survived
        let fake = Fake::default();
        let mut hb = Heartbeat::new(f32::NAN, Box::new(fake.clone()));
        hb.step(Some(&warn(4.0)), Instant::now());
        assert_eq!(fake.0.lock().unwrap().clone(), vec![0.0]);
        struct Broken;
        impl BeatOutput for Broken {
            fn play(&mut self, _s: &Arc<[f32]>, _g: f32) -> Result<()> {
                anyhow::bail!("no device")
            }
        }
        let mut hb = Heartbeat::new(1.0, Box::new(Broken));
        let t0 = Instant::now();
        for k in 0..60 {
            hb.step(Some(&warn(4.5 - k as f32 * 0.05)), t0 + Duration::from_millis(k * 50));
        }
    }
}

