//! Journal line per detected shout saying where it came from (for tuning shouts from inside the arena).
//!
//! The sensor station has two mics 130 mm apart and an LD2410 radar. What that can and cannot say:
//! - **angle**: GCC-PHAT between the two mics (`StationDirection`, about 5 Hz): a bearing in degrees off the
//!   panel's front (0 = straight out), mirrored front/back, rough (tens of degrees) for far sources.
//! - **distance**: not from the mics. Only the radar (`StationRadar`, about 2 Hz) knows one: the nearest
//!   moving/static target within its ~6 m. A loud shout with no radar target near is therefore from farther out.
//! The line also carries the shout's own numbers, so later analysis can join them with `diag` and clip lines.
//! Observation only: nothing here changes game behaviour.
use std::collections::VecDeque;
use std::time::{Duration, Instant};
use tracing::info;

use crate::core::{Event, SharedEventBus};

/// Direction samples older than this are dropped.
const KEEP: Duration = Duration::from_secs(10);
/// A shout is reported when the event arrives; direction samples from this long before its start still count.
const LEAD: Duration = Duration::from_millis(500);
/// A radar reading older than this is reported as stale.
const RADAR_FRESH: Duration = Duration::from_secs(3);

struct Dir {
    at: Instant,
    angle_deg: f32,
    confidence: f32,
}

struct Radar {
    at: Instant,
    present: bool,
    distance_cm: Option<u16>,
    moving_energy: u8,
    static_energy: u8,
}

#[derive(Default)]
pub struct ShoutOrigin {
    dirs: VecDeque<Dir>,
    radar: Option<Radar>,
}

impl ShoutOrigin {
    /// Feed one event; returns the log line for a `ShoutDetected`.
    pub fn step(&mut self, ev: &Event, now: Instant) -> Option<String> {
        match ev {
            Event::StationDirection { angle_deg, confidence, .. } => {
                self.dirs.push_back(Dir { at: now, angle_deg: *angle_deg, confidence: *confidence });
                while self.dirs.front().is_some_and(|d| now.duration_since(d.at) > KEEP) {
                    self.dirs.pop_front();
                }
                None
            }
            Event::StationRadar { present, distance_cm, moving_energy, static_energy } => {
                self.radar = Some(Radar {
                    at: now,
                    present: *present,
                    distance_cm: *distance_cm,
                    moving_energy: *moving_energy,
                    static_energy: *static_energy,
                });
                None
            }
            Event::ShoutDetected { intensity, duration_sec, db_above_floor, .. } => {
                let window = Duration::from_secs_f32(duration_sec.max(0.0).min(10.0)) + LEAD;
                Some(format!(
                    "Shout origin: {} | {} | shout {:.2} s, {:.0} dB over floor, intensity {:.2}",
                    self.direction_text(now, window),
                    self.radar_text(now),
                    duration_sec,
                    db_above_floor,
                    intensity
                ))
            }
            _ => None,
        }
    }

    /// Confidence-weighted mean angle of the samples inside the shout, with their spread.
    fn direction_text(&self, now: Instant, window: Duration) -> String {
        let inside: Vec<&Dir> = self.dirs.iter().filter(|d| now.duration_since(d.at) <= window).collect();
        let wsum: f32 = inside.iter().map(|d| d.confidence.max(0.0)).sum();
        if inside.is_empty() || wsum <= 0.0 {
            return "angle: none (no station direction in the window)".into();
        }
        let mean = inside.iter().map(|d| d.angle_deg * d.confidence.max(0.0)).sum::<f32>() / wsum;
        let lo = inside.iter().map(|d| d.angle_deg).fold(f32::MAX, f32::min);
        let hi = inside.iter().map(|d| d.angle_deg).fold(f32::MIN, f32::max);
        let conf = wsum / inside.len() as f32;
        format!("angle {mean:.0} deg (range {lo:.0}..{hi:.0}, {} samples, confidence {conf:.2})", inside.len())
    }

    fn radar_text(&self, now: Instant) -> String {
        match &self.radar {
            None => "radar: no reading".into(),
            Some(r) if now.duration_since(r.at) > RADAR_FRESH => {
                format!("radar: stale ({:.0} s old)", now.duration_since(r.at).as_secs_f32())
            }
            Some(r) if !r.present => "radar: nobody in range".into(),
            Some(r) => match r.distance_cm {
                Some(d) => format!("radar: target at {d} cm (moving energy {}, static {})", r.moving_energy, r.static_energy),
                None => format!("radar: present, no distance (moving energy {}, static {})", r.moving_energy, r.static_energy),
            },
        }
    }

    pub fn spawn(mut self, bus: SharedEventBus) {
        let mut rx = bus.subscribe_named("shout_origin");
        info!("Shout origin: one journal line per detected shout with station angle and radar distance");
        tokio::spawn(async move {
            while let Some(e) = rx.recv().await {
                if let Some(line) = self.step(&e, Instant::now()) {
                    info!("{line}");
                }
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn dir(a: f32, c: f32) -> Event {
        Event::StationDirection { angle_deg: a, confidence: c, rms_dbfs: -30.0 }
    }
    fn shout(dur: f32) -> Event {
        Event::shout_detected_at(0.9, dur, -20.0, 40.0)
    }

    #[test]
    fn a_shout_gets_the_confidence_weighted_angle_and_the_radar_distance() {
        let mut o = ShoutOrigin::default();
        let t0 = Instant::now();
        assert!(o.step(&Event::StationRadar { present: true, distance_cm: Some(250), moving_energy: 60, static_energy: 10 }, t0).is_none());
        o.step(&dir(40.0, 0.9), t0);
        o.step(&dir(50.0, 0.9), t0);
        o.step(&dir(-80.0, 0.0), t0); // zero confidence: ignored in the mean
        let line = o.step(&shout(0.5), t0 + Duration::from_millis(100)).unwrap();
        assert!(line.contains("angle 45 deg"), "{line}");
        assert!(line.contains("range -80..50"), "{line}");
        assert!(line.contains("target at 250 cm"), "{line}");
        assert!(line.contains("40 dB over floor"), "{line}");
    }

    #[test]
    fn samples_from_before_the_shout_window_are_left_out() {
        let mut o = ShoutOrigin::default();
        let t0 = Instant::now();
        o.step(&dir(80.0, 1.0), t0);
        let line = o.step(&shout(0.3), t0 + Duration::from_secs(5)).unwrap();
        assert!(line.contains("angle: none"), "{line}");
    }

    #[test]
    fn missing_or_stale_radar_is_said_plainly() {
        let mut o = ShoutOrigin::default();
        let t0 = Instant::now();
        assert!(o.step(&shout(0.3), t0).unwrap().contains("radar: no reading"));
        o.step(&Event::StationRadar { present: false, distance_cm: None, moving_energy: 0, static_energy: 0 }, t0);
        assert!(o.step(&shout(0.3), t0 + Duration::from_secs(1)).unwrap().contains("nobody in range"));
        assert!(o.step(&shout(0.3), t0 + Duration::from_secs(9)).unwrap().contains("radar: stale"));
    }

    #[test]
    fn other_events_log_nothing() {
        let mut o = ShoutOrigin::default();
        assert!(o.step(&Event::AudioLevelChanged { level_db: -20.0 }, Instant::now()).is_none());
    }
}
