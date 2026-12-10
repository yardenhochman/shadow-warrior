use super::*;
use crate::config::Config;
use crate::core::{EventBus, StateMachine};
use crate::services::{ArenaManager, AudioManager, BleManager};
use std::sync::Mutex;

/// Records (when, gain) per play; never opens a device.
#[derive(Clone, Default)]
struct Fake(Arc<Mutex<Vec<(Instant, f32, usize)>>>);
impl ExplosionOutput for Fake {
    fn play(&mut self, s: &Arc<[f32]>, _rate: u32, gain: f32) -> Result<()> {
        self.0.lock().unwrap().push((Instant::now(), gain, s.len()));
        Ok(())
    }
}

fn to(state: ArenaState) -> Event {
    Event::StateChanged { from: ArenaState::Standby, to: state, timestamp: chrono::Utc::now() }
}

/// 2 blackouts at 2.5/s (0.8 s to the fireball), then 0.2 s each of fireball, mushroom, fireworks: FIGHT 1.4 s after the bar.
fn end_sequence() -> serde_json::Map<String, serde_json::Value> {
    serde_json::json!({ "blinkN": 2, "blinkHz": 2.5, "fireSec": 0.2, "mushSec": 0.2, "fwSec": 0.2 }).as_object().unwrap().clone()
}

/// The station's case (Yarden 10.12: "we don't hear the explosion when the bar fills"): the real arena on a bus, the
/// station's sound config with `sound.enabled` off (no cue files), SHOUT -> a full bar -> FIGHT.
/// Exactly one explosion is sent to the output, at a non-zero gain, with the whole sound, on the fireball (0.8 s after
/// the full bar), before FIGHT starts.
#[tokio::test]
async fn a_full_shout_bar_plays_the_explosion_on_the_fireball_with_the_default_config() {
    let mut config = Config::default();
    config.arena.cooldown_duration_sec = 0;
    config.arena.energy_curve = 0.0;
    config.arena.energy_top_cost = 1.0;
    config.arena.shout_bar_size = 100.0;
    config.arena.fight_bar_size = 100.0;
    config.led.shout_fx = end_sequence();
    config.sound.enabled = false; // a station that stores `sound.enabled: false`: no file cues, the explosion still plays
    assert!((fire_at_sec(&config.led) - 0.8).abs() < 1e-4);

    let bus: SharedEventBus = Arc::new(EventBus::new(256));
    let sm = Arc::new(StateMachine::new(bus.clone()));
    let audio = Arc::new(AudioManager::new(config.audio.clone(), bus.clone()));
    let ble = Arc::new(BleManager::new(config.ble.clone(), bus.clone()));
    let arena = Arc::new(ArenaManager::new(config.clone(), sm.clone(), bus.clone(), audio, ble));
    let (_tx, rx) = tokio::sync::mpsc::unbounded_channel();
    arena.clone().start(rx).await.unwrap();
    let fake = Fake::default();
    start_with_output(&config, bus.clone(), Box::new(fake.clone()));
    sm.transition_from(ArenaState::Off, ArenaState::Standby).await.unwrap();

    bus.publish(Event::PresenceDetected { detected: true });
    assert!(wait(&sm, ArenaState::Shout, 2000).await, "presence -> SHOUT");
    let full = Instant::now();
    bus.publish(Event::shout_detected(1.0, 1.0, 80.0)); // fills the 100-point bar
    assert!(wait(&sm, ArenaState::Fight, 3000).await, "the end sequence ends in FIGHT");
    let fight = Instant::now();
    tokio::time::sleep(Duration::from_millis(300)).await;

    let plays = fake.0.lock().unwrap().clone();
    assert_eq!(plays.len(), 1, "one explosion per full bar: {plays:?}");
    let (at, gain, len) = plays[0];
    assert!(gain > 0.0, "audible: gain {gain}");
    assert!(len > 48_000 * 2, "the whole 2.6 s blast: {len} samples");
    let after = at.duration_since(full).as_secs_f32();
    assert!((0.75..1.1).contains(&after), "on the fireball 0.8 s after the full bar: {after:.3} s");
    assert!(at < fight, "before FIGHT starts");
}

async fn wait(sm: &StateMachine, want: ArenaState, ms: u64) -> bool {
    for _ in 0..ms / 10 {
        if sm.current_state().await == want {
            return true;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    false
}

/// Nothing on the station has to set a key: the default config plays it at full level.
#[test]
fn on_by_default_at_full_level() {
    let s = crate::config::SoundConfig::default();
    assert!(s.explosion && s.explosion_volume == 1.0);
    // a stored `sound` section from before 10.12 (no explosion keys) gets the defaults
    let old: crate::config::SoundConfig = serde_json::from_value(serde_json::json!({ "enabled": false, "heartbeat": true })).unwrap();
    assert!(old.explosion && old.explosion_volume == 1.0);
}

#[test]
fn the_embedded_sound_is_the_blast_with_its_hit_first() {
    let (s, rate) = explosion_sound().unwrap();
    assert_eq!(rate, 48_000);
    let secs = s.len() as f32 / rate as f32;
    assert!((2.4..2.8).contains(&secs), "{secs} s");
    let rms = |a: f32, b: f32| {
        let w = &s[(a * rate as f32) as usize..(b * rate as f32) as usize];
        (w.iter().map(|x| x * x).sum::<f32>() / w.len() as f32).sqrt()
    };
    let peak = s.iter().fold(0.0f32, |m, x| m.max(x.abs()));
    assert!(peak > 0.5 && peak <= 1.0, "loud, not clipped past full scale: {peak}");
    assert!(rms(0.0, 0.15) > 0.2, "the hit is at the start: {}", rms(0.0, 0.15));
    assert!(rms(2.4, secs) < rms(0.0, 0.5) / 4.0, "the tail fades");
}

#[test]
fn decode_wav_rejects_what_it_cannot_read() {
    assert!(decode_wav(b"nope").is_err());
    let mut float = WAV.to_vec();
    float[20] = 3; // format tag: IEEE float
    assert!(decode_wav(&float).is_err());
}

/// Cue timing: hit after `fire_at`, once; a SHOUT left early cancels it; FIGHT before the hit or without a full bar plays
/// at FIGHT entry; FIGHT entry after the hit does not repeat it; EnergyFull outside SHOUT does nothing.
#[test]
fn cue_timing() {
    let t0 = Instant::now();
    let at = |ms: u64| t0 + Duration::from_millis(ms);

    let mut c = ExplosionCue::new(0.8);
    c.on_event(&to(ArenaState::Shout), at(0));
    assert_eq!(c.on_event(&Event::EnergyFull, at(100)), None);
    assert_eq!(c.on_event(&Event::EnergyFull, at(150)), None, "a second EnergyFull does not reschedule");
    assert_eq!(c.due(at(899)), None);
    assert_eq!(c.due(at(901)), Some(Why::Fireball)); // 0.8 s as f32 is a hair over 800 ms
    assert_eq!(c.due(at(950)), None, "once");
    assert_eq!(c.on_event(&to(ArenaState::Fight), at(1500)), None, "already played on the fireball");

    // next game: SHOUT left before the fireball
    c.on_event(&to(ArenaState::Cooldown), at(5000));
    c.on_event(&to(ArenaState::Shout), at(6000));
    c.on_event(&Event::EnergyFull, at(6100));
    assert_eq!(c.on_event(&to(ArenaState::Standby), at(6500)), None);
    assert_eq!(c.due(at(8000)), None, "cancelled");

    // FIGHT forced before the hit: plays at FIGHT entry, not again at the old hit time
    c.on_event(&to(ArenaState::Shout), at(9000));
    c.on_event(&Event::EnergyFull, at(9100));
    assert_eq!(c.on_event(&to(ArenaState::Fight), at(9300)), Some(Why::FightEntry));
    assert_eq!(c.due(at(10_000)), None);

    // FIGHT forced from STANDBY (no full bar): plays at FIGHT entry
    c.on_event(&to(ArenaState::Standby), at(20_000));
    assert_eq!(c.on_event(&to(ArenaState::Fight), at(21_000)), Some(Why::FightEntry));

    // EnergyFull outside SHOUT: nothing
    let mut c = ExplosionCue::new(0.0);
    c.on_event(&to(ArenaState::Fight), at(0));
    c.on_event(&Event::EnergyFull, at(5000));
    assert_eq!(c.due(at(6000)), None);

    // fire_at 0 (older SHOUT look): due at once; NaN fire_at is 0
    let mut c = ExplosionCue::new(f32::NAN);
    c.on_event(&to(ArenaState::Shout), at(0));
    c.on_event(&Event::EnergyFull, at(10));
    assert_eq!(c.due(at(10)), Some(Why::Fireball));
}

/// A failing output is logged and survived; a NaN or negative volume plays at 0, not a panic.
#[test]
fn output_errors_and_bad_volumes() {
    struct Broken;
    impl ExplosionOutput for Broken {
        fn play(&mut self, _s: &Arc<[f32]>, _r: u32, _g: f32) -> Result<()> {
            anyhow::bail!("no device")
        }
    }
    let (s, rate) = explosion_sound().unwrap();
    let t0 = Instant::now();
    let mut e = Explosion::new(0.0, 1.0, s.clone(), rate, Box::new(Broken));
    e.step(Some(&to(ArenaState::Shout)), t0);
    assert_eq!(e.step(Some(&Event::EnergyFull), t0), Some(1.0), "attempted");
    let fake = Fake::default();
    let mut e = Explosion::new(0.0, f32::NAN, s, rate, Box::new(fake.clone()));
    e.step(Some(&to(ArenaState::Shout)), t0);
    e.step(Some(&Event::EnergyFull), t0);
    assert_eq!(fake.0.lock().unwrap()[0].1, 0.0);
}
