//! Fault aggregator: decides when the arena has to go OFF because something is broken, and
//! why (docs/GAME.md, Error indication).
//!
//! Two inputs, one output:
//!
//! * The hardware health registry (`core::status_registry`), polled once a second. A fault is
//!   derived from it (see [`derive`]):
//!   - **network** (yellow): every WLED controller that ever reported is down, or the sensor
//!     station streams the microphone and its link is down. A station that only gives the
//!     radar is not a fault: presence falls back to voice and punches (services/presence.rs,
//!     no-sensor mode).
//!   - **error** (red): the audio input is lost (microphone gone; ignored while the station
//!     stream is the audio source and the station itself is down, that is a network fault), or
//!     the punching bag disconnected.
//! * `Event::Fault { source, kind, reason }`: any other code (an internal failure) raises or
//!   clears its own named fault.
//!
//! A fault must persist for `arena.fault_grace_sec` before it counts, so a Wi-Fi blip or a
//! BLE reconnect does not darken the installation. The aggregate (error beats network, since a
//! local failure is the more actionable one) is published as `Event::FaultChanged` whenever it
//! changes. The arena manager turns that into OFF (and back to STANDBY on recovery), and the WLED
//! manager draws the red / yellow light while the arena is OFF.
//!
//! Only devices that were seen once are judged: a bag that never connected, or an installation
//! without a station, is not a fault here (the dashboard health cards still show it).

use crate::core::audio_health::FeatureFlags;
use crate::core::status_registry::{HardwareHealth, StatusRegistry};
use crate::core::{Event, FaultKind, SharedEventBus};
use chrono::{DateTime, Duration, Utc};
use std::collections::BTreeMap;
use std::sync::Arc;
use tracing::{info, warn};

/// One raised fault: stable source id, kind, human readable reason.
#[derive(Debug, Clone, PartialEq)]
pub struct Raised {
    pub source: String,
    pub kind: FaultKind,
    pub reason: String,
}

fn raised(source: &str, kind: FaultKind, reason: String) -> Raised {
    Raised { source: source.to_string(), kind, reason }
}

/// Faults implied by the current hardware health (pure).
pub fn derive(h: &HardwareHealth) -> Vec<Raised> {
    let mut out = Vec::new();
    let f: &FeatureFlags = &h.features;

    if !h.wled.is_empty() && h.wled.values().all(|d| !d.connected) {
        out.push(raised("wled", FaultKind::Network, "no WLED controller answers".into()));
    }

    let station_down = f.station_enabled
        && !h.station.link.connected
        && (h.station.link.disconnected_at.is_some() || h.station.link.last_error.is_some());
    // With the emergency switch on (punches start the fight) a dead microphone is no reason to stop the game.
    if station_down && f.station_stream_audio && !f.punch_starts_fight {
        out.push(raised("station", FaultKind::Network, "sensor station does not answer".into()));
    }

    // The mic is down when it went away or was never found (`AudioInputMissing` marks it down
    // too): fights start by shouting only, so no mic means no game. With the station stream as
    // the audio source its loss is already the station fault above.
    let audio_lost = f.audio_input
        && !f.punch_starts_fight
        && !h.audio.connected
        && h.audio.disconnected_at.is_some()
        && !(f.station_stream_audio && station_down);
    if audio_lost {
        let why = h.audio.disconnect_reason.clone().or(h.audio.last_error.clone()).unwrap_or_else(|| "lost".into());
        out.push(raised("audio", FaultKind::Error, format!("audio input lost: {why}")));
    }

    if !h.ble.connected && h.ble.disconnected_at.is_some() {
        let why = h.ble.disconnect_reason.clone().unwrap_or_else(|| "disconnected".into());
        out.push(raised("ble", FaultKind::Error, format!("punching bag lost: {why}")));
    }
    out
}

#[derive(Debug, Clone)]
struct Active {
    kind: FaultKind,
    reason: String,
    since: DateTime<Utc>,
}

/// Grace-period bookkeeping and aggregation (pure, driven by explicit timestamps).
#[derive(Debug)]
pub struct FaultTracker {
    grace: Duration,
    /// Faults derived from health: replaced wholesale each evaluation.
    derived: BTreeMap<String, Active>,
    /// Faults raised through `Event::Fault`.
    explicit: BTreeMap<String, Active>,
    published: Option<(FaultKind, String)>,
}

impl FaultTracker {
    pub fn new(grace_sec: u64) -> Self {
        Self {
            grace: Duration::seconds(grace_sec as i64),
            derived: BTreeMap::new(),
            explicit: BTreeMap::new(),
            published: None,
        }
    }

    fn merge(old: &BTreeMap<String, Active>, new: &[Raised], now: DateTime<Utc>) -> BTreeMap<String, Active> {
        new.iter()
            .map(|r| {
                // A fault whose kind did not change keeps its original start (the grace clock).
                let since = old.get(&r.source).filter(|o| o.kind == r.kind).map_or(now, |o| o.since);
                (r.source.clone(), Active { kind: r.kind, reason: r.reason.clone(), since })
            })
            .collect()
    }

    /// Replace the health-derived fault set.
    pub fn set_derived(&mut self, raised: &[Raised], now: DateTime<Utc>) {
        self.derived = Self::merge(&self.derived, raised, now);
    }

    /// Apply an `Event::Fault`.
    pub fn apply_explicit(&mut self, source: &str, kind: Option<FaultKind>, reason: &str, now: DateTime<Utc>) {
        match kind {
            Some(kind) => {
                let since = self.explicit.get(source).filter(|o| o.kind == kind).map_or(now, |o| o.since);
                self.explicit.insert(source.to_string(), Active { kind, reason: reason.to_string(), since });
            }
            None => {
                self.explicit.remove(source);
            }
        }
    }

    /// The aggregate of faults older than the grace period.
    pub fn confirmed(&self, now: DateTime<Utc>) -> Option<(FaultKind, String)> {
        let ripe: Vec<&Active> = self
            .derived
            .values()
            .chain(self.explicit.values())
            .filter(|a| now - a.since >= self.grace)
            .collect();
        let kind = if ripe.iter().any(|a| a.kind == FaultKind::Error) {
            FaultKind::Error
        } else if !ripe.is_empty() {
            FaultKind::Network
        } else {
            return None;
        };
        let reason = ripe.iter().filter(|a| a.kind == kind).map(|a| a.reason.as_str()).collect::<Vec<_>>().join("; ");
        Some((kind, reason))
    }

    /// Evaluate at `now`; returns the new aggregate if it changed since last time
    /// (`Some(None)` = recovered).
    pub fn poll(&mut self, now: DateTime<Utc>) -> Option<Option<(FaultKind, String)>> {
        let current = self.confirmed(now);
        // A changed reason text alone is not worth a state change, only the kind is.
        let changed = current.as_ref().map(|c| c.0) != self.published.as_ref().map(|p| p.0);
        if changed {
            self.published = current.clone();
            Some(current)
        } else {
            None
        }
    }
}

/// Spawn the monitor. `grace_sec` is `arena.fault_grace_sec`.
pub fn spawn(bus: SharedEventBus, registry: Arc<StatusRegistry>, grace_sec: u64) {
    let mut rx = bus.subscribe_named("fault_monitor");
    tokio::spawn(async move {
        let mut tracker = FaultTracker::new(grace_sec);
        let mut tick = tokio::time::interval(std::time::Duration::from_secs(1));
        loop {
            tokio::select! {
                ev = rx.recv() => match ev {
                    Some(Event::Fault { source, kind, reason }) => {
                        tracker.apply_explicit(&source, kind, &reason, Utc::now());
                    }
                    Some(_) => continue,
                    None => break,
                },
                _ = tick.tick() => {}
            }
            let now = Utc::now();
            tracker.set_derived(&derive(&registry.snapshot_at(now)), now);
            if let Some(change) = tracker.poll(now) {
                match &change {
                    Some((kind, reason)) => warn!("Fault ({}): {}", kind.as_str(), reason),
                    None => info!("Fault cleared"),
                }
                let (kind, reason) = change.map_or((None, String::new()), |(k, r)| (Some(k), r));
                bus.publish(Event::FaultChanged { kind, reason });
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn t(s: i64) -> DateTime<Utc> {
        DateTime::from_timestamp(1_800_000_000 + s, 0).unwrap()
    }

    fn health() -> HardwareHealth {
        let reg = StatusRegistry::new();
        reg.snapshot()
    }

    #[test]
    fn healthy_or_unseen_devices_raise_nothing() {
        let h = health();
        assert!(derive(&h).is_empty(), "nothing known yet is not a fault");
    }

    #[test]
    fn all_wled_down_is_network_one_up_is_not() {
        let reg = StatusRegistry::new();
        reg.apply(&Event::WledConnected { ip: "a".into() }, t(0));
        reg.apply(&Event::WledConnected { ip: "b".into() }, t(0));
        reg.apply(&Event::WledDisconnected { ip: "a".into() }, t(1));
        assert!(derive(&reg.snapshot()).is_empty());
        reg.apply(&Event::WledDisconnected { ip: "b".into() }, t(2));
        let d = derive(&reg.snapshot());
        assert_eq!(d.len(), 1);
        assert_eq!(d[0].kind, FaultKind::Network);
    }

    /// The game runs without the presence sensor (Yarden 30.11, no-sensor mode A): a dead
    /// station is a fault only when it is also the microphone.
    #[test]
    fn dead_station_is_a_fault_only_when_it_is_the_microphone() {
        let reg = StatusRegistry::new();
        reg.apply(&Event::StationConnected { station_id: None, fw_version: None, name: None }, t(0));
        reg.apply(&Event::StationDisconnected { reason: "timeout".into() }, t(1));
        assert!(derive(&reg.snapshot()).is_empty(), "no station configured");
        reg.set_features(FeatureFlags { station_enabled: true, ..Default::default() });
        assert!(derive(&reg.snapshot()).is_empty(), "radar only: the arena keeps running");
        reg.set_features(FeatureFlags { station_enabled: true, station_stream_audio: true, ..Default::default() });
        let d = derive(&reg.snapshot());
        assert_eq!(d.len(), 1);
        assert_eq!((d[0].source.as_str(), d[0].kind), ("station", FaultKind::Network));
    }

    #[test]
    fn the_punch_switch_keeps_a_dead_microphone_from_turning_the_arena_off() {
        let reg = StatusRegistry::new();
        reg.set_features(FeatureFlags { audio_input: true, punch_starts_fight: true, ..Default::default() });
        reg.apply(&Event::AudioInputMissing { reason: "no microphone".into() }, t(0));
        assert!(derive(&reg.snapshot()).is_empty(), "switch on: no fault");
        reg.set_features(FeatureFlags { audio_input: true, punch_starts_fight: false, ..Default::default() });
        assert_eq!(derive(&reg.snapshot()).len(), 1, "switch off: the red light as before");
        let reg = StatusRegistry::new();
        reg.apply(&Event::StationConnected { station_id: None, fw_version: None, name: None }, t(0));
        reg.apply(&Event::StationDisconnected { reason: "timeout".into() }, t(1));
        reg.set_features(FeatureFlags { station_enabled: true, station_stream_audio: true, punch_starts_fight: true, ..Default::default() });
        assert!(derive(&reg.snapshot()).is_empty(), "the station as the mic is no fault either");
    }

    #[test]
    fn lost_audio_and_bag_are_errors() {
        let reg = StatusRegistry::new();
        reg.set_features(FeatureFlags { audio_input: true, ..Default::default() });
        reg.apply(&Event::AudioDeviceConnected { device_name: "usb".into() }, t(0));
        reg.apply(&Event::BleDeviceConnected { device_name: "bag".into(), address: "A".into() }, t(0));
        assert!(derive(&reg.snapshot()).is_empty());
        reg.apply(&Event::AudioDeviceDisconnected, t(1));
        reg.apply(&Event::BleDeviceDisconnected { reason: "gone".into() }, t(1));
        let d = derive(&reg.snapshot());
        let mut srcs: Vec<_> = d.iter().map(|r| (r.source.as_str(), r.kind)).collect();
        srcs.sort_by_key(|x| x.0);
        assert_eq!(srcs, [("audio", FaultKind::Error), ("ble", FaultKind::Error)]);
    }

    /// Fights start by shouting only (card 853): no microphone at boot is a red-light error, not
    /// a game that waits in SHOUT forever.
    #[test]
    fn a_microphone_missing_from_boot_is_an_error() {
        let reg = StatusRegistry::new();
        reg.set_features(FeatureFlags { audio_input: true, ..Default::default() });
        reg.apply(&Event::AudioInputMissing { reason: "no microphone: no input device available".into() }, t(0));
        let d = derive(&reg.snapshot());
        assert_eq!(d.len(), 1, "{d:?}");
        assert_eq!((d[0].source.as_str(), d[0].kind), ("audio", FaultKind::Error));
        assert!(d[0].reason.contains("no microphone"), "{}", d[0].reason);
    }

    #[test]
    fn no_fault_when_capture_is_switched_off() {
        let reg = StatusRegistry::new();
        reg.set_features(FeatureFlags { audio_input: false, ..Default::default() });
        reg.apply(&Event::AudioInputMissing { reason: "no microphone".into() }, t(0));
        assert!(derive(&reg.snapshot()).is_empty());
    }

    #[test]
    fn dead_station_stream_is_not_also_an_audio_error() {
        let reg = StatusRegistry::new();
        reg.set_features(FeatureFlags {
            audio_input: true,
            station_enabled: true,
            station_stream_audio: true,
            ..Default::default()
        });
        reg.apply(&Event::AudioDeviceConnected { device_name: "station".into() }, t(0));
        reg.apply(&Event::StationConnected { station_id: None, fw_version: None, name: None }, t(0));
        reg.apply(&Event::AudioDeviceDisconnected, t(1));
        reg.apply(&Event::StationDisconnected { reason: "x".into() }, t(1));
        let d = derive(&reg.snapshot());
        assert_eq!(d.len(), 1);
        assert_eq!(d[0].kind, FaultKind::Network);
    }

    #[test]
    fn grace_period_and_recovery() {
        let mut tr = FaultTracker::new(30);
        let net = [raised("wled", FaultKind::Network, "no WLED".into())];
        tr.set_derived(&net, t(0));
        assert_eq!(tr.poll(t(0)), None);
        assert_eq!(tr.poll(t(29)), None, "still within the grace period");
        tr.set_derived(&net, t(29));
        assert_eq!(tr.poll(t(30)), Some(Some((FaultKind::Network, "no WLED".into()))));
        assert_eq!(tr.poll(t(31)), None, "published once");
        tr.set_derived(&[], t(40));
        assert_eq!(tr.poll(t(40)), Some(None), "recovery is immediate");
        // A blip shorter than the grace period never shows.
        tr.set_derived(&net, t(50));
        tr.set_derived(&[], t(60));
        assert_eq!(tr.poll(t(90)), None);
    }

    #[test]
    fn error_beats_network_and_explicit_faults_count() {
        let mut tr = FaultTracker::new(0);
        tr.set_derived(&[raised("wled", FaultKind::Network, "n".into())], t(0));
        assert_eq!(tr.poll(t(0)), Some(Some((FaultKind::Network, "n".into()))));
        tr.apply_explicit("internal", Some(FaultKind::Error), "boom", t(1));
        assert_eq!(tr.poll(t(1)), Some(Some((FaultKind::Error, "boom".into()))));
        tr.apply_explicit("internal", None, "", t(2));
        assert_eq!(tr.poll(t(2)), Some(Some((FaultKind::Network, "n".into()))));
        tr.set_derived(&[], t(3));
        assert_eq!(tr.poll(t(3)), Some(None));
    }

    /// The microphone pulled and plugged back, through the real registry and the monitor service
    /// (the tracker tests above skip the events and the one-second poll): a pull shorter than the
    /// grace period never darkens the arena, a longer one publishes the red error with the
    /// microphone as the reason, and plugging it back clears the fault at once.
    /// The next `FaultChanged` within `within`, or None.
    async fn next_fault(rx: &mut crate::core::Subscription, within: std::time::Duration) -> Option<(Option<FaultKind>, String)> {
        let end = tokio::time::Instant::now() + within;
        loop {
            let left = end.saturating_duration_since(tokio::time::Instant::now());
            match tokio::time::timeout(left, rx.recv()).await {
                Ok(Some(Event::FaultChanged { kind, reason })) => return Some((kind, reason)),
                Ok(Some(_)) => continue,
                _ => return None,
            }
        }
    }

    #[tokio::test]
    async fn microphone_pulled_and_replugged_raises_then_clears_the_error() {
        use std::time::Duration as Wait;
        let bus: SharedEventBus = Arc::new(crate::core::EventBus::new(100));
        let reg = Arc::new(StatusRegistry::new());
        reg.set_features(FeatureFlags { audio_input: true, ..Default::default() });
        reg.spawn(&bus);
        let mut rx = bus.subscribe();
        spawn(bus.clone(), reg, 2);
        let usb = || Event::AudioDeviceConnected { device_name: "usb mic".into() };

        bus.publish(usb());
        // A blip: pulled and back well inside the 2 s grace period.
        bus.publish(Event::AudioDeviceDisconnected);
        tokio::time::sleep(Wait::from_millis(400)).await;
        bus.publish(usb());
        assert_eq!(next_fault(&mut rx, Wait::from_millis(3500)).await, None, "a short pull is no fault");

        // Pulled for good: the error is published once the grace period is over.
        bus.publish(Event::AudioDeviceDisconnected);
        let raised = next_fault(&mut rx, Wait::from_secs(5)).await.expect("a pulled microphone raises a fault");
        assert_eq!(raised.0, Some(FaultKind::Error), "{raised:?}");
        assert!(raised.1.starts_with("audio input lost"), "{raised:?}");

        // Plugged back: the capture supervisor reopens it and publishes AudioDeviceConnected.
        bus.publish(usb());
        let cleared = next_fault(&mut rx, Wait::from_secs(3)).await.expect("a replugged microphone clears the fault");
        assert_eq!(cleared.0, None, "{cleared:?}");
    }

    #[tokio::test]
    async fn service_publishes_fault_changed_from_events() {
        let bus: SharedEventBus = Arc::new(crate::core::EventBus::new(100));
        let reg = Arc::new(StatusRegistry::new());
        reg.spawn(&bus);
        let mut rx = bus.subscribe();
        spawn(bus.clone(), reg, 0);
        bus.publish(Event::Fault { source: "internal".into(), kind: Some(FaultKind::Error), reason: "boom".into() });
        let got = tokio::time::timeout(std::time::Duration::from_secs(3), async {
            loop {
                if let Some(Event::FaultChanged { kind, reason }) = rx.recv().await {
                    return (kind, reason);
                }
            }
        })
        .await
        .unwrap();
        assert_eq!(got, (Some(FaultKind::Error), "boom".to_string()));
    }
}
