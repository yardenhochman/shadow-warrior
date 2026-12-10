//! The explosion when the SHOUT bar fills (docs/GAME.md, the simulator's fight-start sound `blast`, `sfx.arenaOpen`): its
//! hit lands on the SHOUT end sequence's fireball (after the blackouts), and FIGHT follows when the sequence is over.
//!
//! Until 10.12 the station had no explosion at all: the simulator synthesizes it in Web Audio, and the brain only had the
//! optional `energy_full` file cue of the sound manager (`sound.enabled` off by default, no file in the repo or on the
//! station), so a full bar was silent. The sound is now the simulator's own blast, rendered offline once
//! (`simulator/web/tools/render_explosion.mjs`) into `assets/explosion.wav` and embedded in the binary: no file to deploy,
//! nothing to go missing on the station. `sound.explosion` (default on) switches it, `sound.explosion_volume` scales it;
//! like the heartbeat it is independent of `sound.enabled` and of `sound.volume`.
//!
//! Timing (the sim's `openCueFrame` / `onStateEnter`): `EnergyFull` in SHOUT schedules the hit `fire_at` seconds later
//! (`ShoutFxParams::fire_at`, the blackouts; 0 without the lab look's end sequence). Leaving that SHOUT for anything but
//! FIGHT before the hit cancels it. FIGHT entered before the hit (a forced FIGHT, a jump) plays it at once, and FIGHT
//! entered without a full bar at all (forced from STANDBY) plays it at FIGHT entry too. The FIGHT bar's fills have no sound
//! (as in the sim: `FightBarFull` is the LED explosion only).
//!
//! [`ExplosionCue`] decides when (pure, explicit `Instant`s, unit-tested); [`ExplosionOutput`] is the audio seam (rodio for
//! real, a fake in tests).
use std::sync::Arc;
use std::time::{Duration, Instant};

use anyhow::{bail, Context, Result};
use tracing::{error, info, warn};

use crate::core::{ArenaState, Event, SharedEventBus};

/// The simulator's blast, rendered at 48 kHz mono 16-bit, hit at the first sample.
const WAV: &[u8] = include_bytes!("../../assets/explosion.wav");
/// Two triggers closer than this play once (the sim's `lastOpen` guard).
const MIN_GAP: Duration = Duration::from_millis(1500);

/// Mono samples and their rate, from a 16-bit PCM WAV (mono or the first channel of several).
pub fn decode_wav(b: &[u8]) -> Result<(Vec<f32>, u32)> {
    if b.len() < 12 || &b[0..4] != b"RIFF" || &b[8..12] != b"WAVE" {
        bail!("not a RIFF/WAVE file");
    }
    let (mut off, mut fmt, mut data) = (12usize, None, None);
    while off + 8 <= b.len() {
        let size = u32::from_le_bytes(b[off + 4..off + 8].try_into()?) as usize;
        let body = off + 8;
        let end = (body + size).min(b.len());
        match &b[off..off + 4] {
            b"fmt " if size >= 16 => {
                let u16_at = |p: usize| u16::from_le_bytes([b[body + p], b[body + p + 1]]);
                let rate = u32::from_le_bytes(b[body + 4..body + 8].try_into()?);
                fmt = Some((u16_at(0), u16_at(2), rate, u16_at(14)));
            }
            b"data" => data = Some(&b[body..end]),
            _ => {}
        }
        off = body + size + (size & 1);
    }
    let (format, channels, rate, bits) = fmt.context("WAV without a fmt chunk")?;
    let data = data.context("WAV without a data chunk")?;
    if format != 1 || bits != 16 || channels == 0 || rate == 0 {
        bail!("unsupported WAV (format {format}, {bits} bit, {channels} channels, {rate} Hz): 16-bit PCM only");
    }
    let frame = 2 * channels as usize;
    let samples = data.chunks_exact(frame).map(|f| i16::from_le_bytes([f[0], f[1]]) as f32 / 32768.0).collect();
    Ok((samples, rate))
}

/// The embedded explosion.
pub fn explosion_sound() -> Result<(Arc<[f32]>, u32)> {
    let (s, rate) = decode_wav(WAV).context("embedded assets/explosion.wav")?;
    Ok((s.into(), rate))
}

/// When the explosion plays. Feed it every event, poll it with `due`.
#[derive(Debug)]
pub struct ExplosionCue {
    /// Seconds from `EnergyFull` to the fireball (the hit).
    fire_at: Duration,
    state: Option<ArenaState>,
    /// The hit scheduled for this SHOUT's full bar, not played yet.
    pending: Option<Instant>,
    /// This SHOUT's full bar already exploded (FIGHT entry does not play it again).
    played: bool,
    last_play: Option<Instant>,
}

/// Why the explosion plays now (for the log).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Why {
    /// On the fireball of the SHOUT end sequence.
    Fireball,
    /// FIGHT began before the fireball, or without a full SHOUT bar (forced).
    FightEntry,
}

impl ExplosionCue {
    pub fn new(fire_at_sec: f32) -> Self {
        let fire_at = Duration::from_secs_f32(if fire_at_sec.is_finite() { fire_at_sec.clamp(0.0, 10.0) } else { 0.0 });
        Self { fire_at, state: None, pending: None, played: false, last_play: None }
    }

    /// Feeds one event; returns a reason when the explosion must play right now (FIGHT entry), else `None`.
    pub fn on_event(&mut self, event: &Event, now: Instant) -> Option<Why> {
        match event {
            Event::EnergyFull => {
                if self.state != Some(ArenaState::Shout) {
                    info!("Explosion: EnergyFull in {:?}, not SHOUT: no sound (the arena ignores it too)", self.state);
                } else if self.pending.is_none() && !self.played {
                    self.pending = Some(now + self.fire_at);
                    info!("Explosion: SHOUT bar full, the explosion's hit in {} ms (the end sequence's fireball)", self.fire_at.as_millis());
                }
                None
            }
            Event::StateChanged { to, .. } => {
                let to = *to;
                self.state = Some(to);
                let had_pending = self.pending.take().is_some();
                let played = std::mem::take(&mut self.played);
                match to {
                    ArenaState::Fight if had_pending || !played => self.fire(now, Why::FightEntry),
                    ArenaState::Fight => None,
                    _ => {
                        if had_pending {
                            info!("Explosion: cancelled before its hit, the arena went to {to:?} instead of FIGHT");
                        }
                        None
                    }
                }
            }
            _ => None,
        }
    }

    /// The scheduled hit, once it is due.
    pub fn due(&mut self, now: Instant) -> Option<Why> {
        let at = self.pending?;
        if now < at {
            return None;
        }
        self.pending = None;
        self.played = true;
        self.fire(now, Why::Fireball)
    }

    fn fire(&mut self, now: Instant, why: Why) -> Option<Why> {
        if self.last_play.is_some_and(|t| now.duration_since(t) < MIN_GAP) {
            return None;
        }
        self.last_play = Some(now);
        Some(why)
    }
}

/// Where the explosion is played.
pub trait ExplosionOutput: Send {
    fn play(&mut self, samples: &Arc<[f32]>, rate: u32, gain: f32) -> Result<()>;
}

/// The real output: the process-wide rodio stream (see `shared_mixer`), the one the heartbeat uses.
#[derive(Default)]
pub struct RodioExplosionOutput;

impl ExplosionOutput for RodioExplosionOutput {
    fn play(&mut self, samples: &Arc<[f32]>, rate: u32, gain: f32) -> Result<()> {
        let mixer = super::shared_mixer::try_mixer().context("no audio output for the explosion")?;
        let player = rodio::Player::connect_new(&mixer);
        player.set_volume(gain);
        let rate = std::num::NonZeroU32::new(rate).context("sample rate 0")?;
        let ch = std::num::NonZeroU16::new(1).expect("non-zero");
        player.append(rodio::buffer::SamplesBuffer::new(ch, rate, samples.to_vec()));
        player.detach();
        Ok(())
    }
}

/// Runs the cue on the event bus and plays the sound.
pub struct Explosion {
    cue: ExplosionCue,
    output: Box<dyn ExplosionOutput>,
    samples: Arc<[f32]>,
    rate: u32,
    volume: f32,
    fights: u64,
}

impl Explosion {
    pub fn new(fire_at_sec: f32, volume: f32, samples: Arc<[f32]>, rate: u32, output: Box<dyn ExplosionOutput>) -> Self {
        let volume = if volume.is_finite() { volume.max(0.0) } else { 0.0 };
        Self { cue: ExplosionCue::new(fire_at_sec), output, samples, rate, volume, fights: 0 }
    }

    /// One event and/or a poll at `now`; returns the gain of an explosion it sent to the output.
    pub fn step(&mut self, event: Option<&Event>, now: Instant) -> Option<f32> {
        let why = match event {
            Some(e) => self.cue.on_event(e, now).or_else(|| self.cue.due(now)),
            None => self.cue.due(now),
        }?;
        self.fights += 1;
        let n = self.fights;
        match self.output.play(&self.samples, self.rate, self.volume) {
            Ok(()) => info!("Explosion #{n} plays ({why:?}, gain {:.2})", self.volume),
            Err(e) => warn!("Explosion #{n} ({why:?}): cannot play ({e:#}); the game goes on without it, the next full bar tries again"),
        }
        Some(self.volume)
    }

    /// Listen on the bus and poll every 10 ms.
    pub fn spawn(mut self, bus: SharedEventBus) {
        let mut rx = bus.subscribe_named("explosion");
        info!(
            "Explosion: built-in sound ({:.2} s) on a full SHOUT bar, hit {} ms after it (the fireball), gain {:.2}",
            self.samples.len() as f32 / self.rate as f32,
            self.cue.fire_at.as_millis(),
            self.volume
        );
        tokio::spawn(async move {
            let mut tick = tokio::time::interval(Duration::from_millis(10));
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

/// Starts the explosion from the config (main): off with `sound.explosion: false`, logged either way.
pub fn start(config: &crate::config::Config, bus: SharedEventBus) {
    start_with_output(config, bus, Box::new(RodioExplosionOutput));
}

/// [`start`] with any output (tests: a fake).
pub fn start_with_output(config: &crate::config::Config, bus: SharedEventBus, output: Box<dyn ExplosionOutput>) {
    if !config.sound.explosion {
        info!("Explosion: off (sound.explosion false): a full SHOUT bar is silent");
        return;
    }
    let (samples, rate) = match explosion_sound() {
        Ok(s) => s,
        Err(e) => {
            error!("Explosion: the embedded sound does not decode ({e:#}); a full SHOUT bar is silent");
            return;
        }
    };
    Explosion::new(fire_at_sec(&config.led), config.sound.explosion_volume, samples, rate, output).spawn(bus);
}

/// Seconds from a full SHOUT bar to the fireball: the lab look's blackouts, 0 with the older look (FIGHT starts at once).
pub fn fire_at_sec(led: &crate::config::LedConfig) -> f32 {
    if led.shout_lab_look { led.shout_fx_params().0.fire_at().unwrap_or(0.0) } else { 0.0 }
}

#[cfg(test)]
mod tests;
