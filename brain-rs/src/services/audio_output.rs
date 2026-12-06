//! Which output sink the brain's sound goes to. Music and cues are played through rodio on
//! the default output device, which on the Pi is the PipeWire/Pulse default sink: the
//! Bluetooth speaker (`bluez_output...`) when it is connected and default, otherwise the
//! built-in audio. This polls `pactl` every few seconds and publishes `AudioOutputSink`
//! when anything changed, for the dashboard (`hardware.health.audio_out`).
//! Parsing is pure; only `read_sink` runs `pactl`.

use std::time::Duration;

use super::audio_source::run_pactl;
use std::sync::Arc;

use crate::core::{Event, SharedEventBus};
use crate::services::config_store::ConfigStore;

const POLL: Duration = Duration::from_secs(5);

#[derive(Debug, Clone, PartialEq)]
pub struct SinkInfo {
    pub name: String,
    pub description: Option<String>,
    pub bluetooth: bool,
    pub volume_pct: Option<u32>,
    pub muted: Option<bool>,
}

/// Default sink from `pactl --format=json info` and `... list sinks`.
pub fn parse_sink(info_json: &str, sinks_json: &str) -> Option<SinkInfo> {
    let info: serde_json::Value = serde_json::from_str(info_json).ok()?;
    let name = info.get("default_sink_name")?.as_str()?.to_string();
    if name.is_empty() {
        return None;
    }
    let sinks: serde_json::Value = serde_json::from_str(sinks_json).unwrap_or(serde_json::Value::Null);
    let sink = sinks.as_array().and_then(|a| a.iter().find(|s| s.get("name").and_then(|n| n.as_str()) == Some(&name)));
    let description = sink.and_then(|s| s.get("description")).and_then(|d| d.as_str()).map(str::to_string);
    let muted = sink.and_then(|s| s.get("mute")).and_then(|m| m.as_bool());
    let volume_pct = sink
        .and_then(|s| s.get("volume"))
        .and_then(|v| v.as_object())
        .and_then(|channels| {
            channels
                .values()
                .filter_map(|c| c.get("value_percent").and_then(|p| p.as_str()))
                .filter_map(|p| p.trim_end_matches('%').trim().parse::<u32>().ok())
                .max()
        });
    let device_api = sink
        .and_then(|s| s.get("properties"))
        .and_then(|p| p.get("device.api"))
        .and_then(|a| a.as_str())
        .unwrap_or("");
    let bluetooth = device_api == "bluez" || name.starts_with("bluez_");
    Some(SinkInfo { name, description, bluetooth, volume_pct, muted })
}

/// How `pactl` is run: the real one is `run_pactl`; tests pass a fake. The only impure part.
pub type Pactl<'a> = &'a dyn Fn(&[&str], Duration) -> Option<String>;

const PACTL_TIMEOUT: Duration = Duration::from_secs(2);

/// Highest master volume the brain sets, in percent. `pactl` allows more (software
/// amplification above 100% distorts and can damage small speakers), so the API and the
/// dashboard slider stop here.
pub const MAX_VOLUME_PCT: u8 = 100;

fn read_sink_with(run: Pactl) -> Option<SinkInfo> {
    let info = run(&["--format=json", "info"], PACTL_TIMEOUT)?;
    let sinks = run(&["--format=json", "list", "sinks"], PACTL_TIMEOUT).unwrap_or_default();
    parse_sink(&info, &sinks)
}

/// A validated master-volume request.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct VolumeRequest {
    pub percent: u8,
    pub muted: Option<bool>,
}

/// Validate the JSON body of `POST /api/audio/volume`: `percent` must be a finite number
/// (clamped to 0..=100, rounded), `muted` a bool when present.
pub fn parse_volume_request(percent: Option<&serde_json::Value>, muted: Option<&serde_json::Value>) -> Result<VolumeRequest, String> {
    let p = percent.ok_or("percent is required")?.as_f64().ok_or("percent must be a number")?;
    if !p.is_finite() {
        return Err("percent must be a finite number".into());
    }
    let percent = p.round().clamp(0.0, f64::from(MAX_VOLUME_PCT)) as u8;
    let muted = match muted {
        None | Some(serde_json::Value::Null) => None,
        Some(serde_json::Value::Bool(b)) => Some(*b),
        Some(_) => return Err("muted must be true or false".into()),
    };
    Ok(VolumeRequest { percent, muted })
}

/// Set the default sink's volume (and mute when asked) and return the sink as it reads back.
/// Errors name what failed; "no default audio sink" when `pactl` is missing or reports none.
pub fn set_volume_with(run: Pactl, req: VolumeRequest) -> Result<SinkInfo, String> {
    let sink = read_sink_with(run).ok_or("no default audio sink (pactl missing or no sink)")?;
    set_volume_on(run, &sink.name, req)?;
    read_sink_with(run).ok_or_else(|| "audio sink vanished after setting the volume".to_string())
}

fn set_volume_on(run: Pactl, sink: &str, req: VolumeRequest) -> Result<(), String> {
    let pct = format!("{}%", req.percent.min(MAX_VOLUME_PCT));
    run(&["set-sink-volume", sink, &pct], PACTL_TIMEOUT).ok_or_else(|| format!("pactl set-sink-volume {sink} {pct} failed"))?;
    if let Some(m) = req.muted {
        run(&["set-sink-mute", sink, if m { "1" } else { "0" }], PACTL_TIMEOUT)
            .ok_or_else(|| format!("pactl set-sink-mute {sink} failed"))?;
    }
    Ok(())
}

/// Blocking: [`set_volume_with`] on the real `pactl`. Call from `spawn_blocking`.
pub fn set_volume(req: VolumeRequest) -> Result<SinkInfo, String> {
    set_volume_with(&run_pactl, req)
}

/// Whether the saved volume must be applied now: only when a sink shows up that is not the
/// one seen on the previous poll (first poll, speaker reconnected, default sink switched).
/// Never while the sink stays the same, so the speaker's own buttons are not fought.
pub fn volume_to_reapply(previous_sink: Option<&str>, now: &SinkInfo, wanted: Option<u8>) -> Option<u8> {
    let wanted = wanted?;
    (previous_sink != Some(now.name.as_str())).then_some(wanted.min(MAX_VOLUME_PCT))
}

/// One poll step: apply the saved volume if the sink is new, return the sink to publish.
/// Pure apart from `run`; `last_name` is the poller's memory of the previous sink.
pub fn poll_step(run: Pactl, last_name: &mut Option<String>, wanted: Option<u8>) -> Option<SinkInfo> {
    let mut now = read_sink_with(run);
    if let Some(s) = &now {
        if let Some(pct) = volume_to_reapply(last_name.as_deref(), s, wanted) {
            tracing::info!("audio: applying saved speaker.volume {pct}% to new sink {}", s.name);
            match set_volume_on(run, &s.name, VolumeRequest { percent: pct, muted: None }) {
                Ok(()) => now = read_sink_with(run).or(now),
                Err(e) => tracing::warn!("audio: could not apply speaker.volume: {e}"),
            }
        }
    }
    *last_name = now.as_ref().map(|s| s.name.clone());
    now
}

pub fn to_event(s: &SinkInfo) -> Event {
    Event::AudioOutputSink {
        sink: Some(s.name.clone()),
        description: s.description.clone(),
        bluetooth: s.bluetooth,
        volume_pct: s.volume_pct,
        muted: s.muted,
    }
}

/// Poll the default sink and publish changes. Without `pactl` nothing is published and
/// the dashboard shows the output as unknown.
/// `store` is read for `speaker.volume` on every poll (the API changes it live); without a
/// store `initial_volume` stays.
pub fn spawn(bus: SharedEventBus, store: Option<Arc<ConfigStore>>, initial_volume: Option<u8>) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        let mut last: Option<SinkInfo> = None;
        let mut last_name: Option<String> = None;
        loop {
            let wanted = match &store {
                Some(st) => saved_volume(st).await.or(initial_volume),
                None => initial_volume,
            };
            let name = last_name.take();
            let (now, name) = tokio::task::spawn_blocking(move || {
                let mut name = name;
                let now = if cfg!(target_os = "linux") { poll_step(&run_pactl, &mut name, wanted) } else { None };
                (now, name)
            })
            .await
            .unwrap_or((None, None));
            last_name = name;
            if now != last {
                if let Some(s) = &now {
                    bus.publish(to_event(s));
                }
                last = now;
            }
            tokio::time::sleep(POLL).await;
        }
    })
}

/// `speaker.volume` as stored (None when unset or not a number 0..=255).
pub async fn saved_volume(store: &ConfigStore) -> Option<u8> {
    let v = store.get_path("speaker.volume").await.ok().flatten()?;
    v.as_u64().and_then(|n| u8::try_from(n).ok())
}

#[cfg(test)]
mod tests {
    use super::*;

    const SINKS: &str = r#"[
      {"name":"alsa_output.platform-bcm2835_audio.stereo-fallback","description":"Built-in Audio Stereo","mute":false,
       "volume":{"front-left":{"value_percent":"100%"},"front-right":{"value_percent":"100%"}},
       "properties":{"device.api":"alsa"}},
      {"name":"bluez_output.10_94_97_40_6F_95.1","description":"UE BOOM 4","mute":false,
       "volume":{"front-left":{"value_percent":"65%"},"front-right":{"value_percent":"60%"}},
       "properties":{"device.api":"bluez5"}}]"#;

    #[test]
    fn builtin_default_sink() {
        let info = r#"{"default_sink_name":"alsa_output.platform-bcm2835_audio.stereo-fallback"}"#;
        let s = parse_sink(info, SINKS).unwrap();
        assert_eq!(s.description.as_deref(), Some("Built-in Audio Stereo"));
        assert!(!s.bluetooth);
        assert_eq!(s.volume_pct, Some(100));
        assert_eq!(s.muted, Some(false));
    }

    #[test]
    fn bluetooth_default_sink_is_detected_by_name() {
        let info = r#"{"default_sink_name":"bluez_output.10_94_97_40_6F_95.1"}"#;
        let s = parse_sink(info, SINKS).unwrap();
        assert!(s.bluetooth);
        assert_eq!(s.description.as_deref(), Some("UE BOOM 4"));
        assert_eq!(s.volume_pct, Some(65), "loudest channel");
    }

    use std::cell::RefCell;

    /// Fake pactl: serves `info`/`list sinks` for a mutable default sink and records set-* calls.
    struct Fake {
        default: RefCell<Option<&'static str>>,
        calls: RefCell<Vec<String>>,
        fail_set: bool,
    }
    impl Fake {
        fn new(default: Option<&'static str>) -> Self {
            Self { default: RefCell::new(default), calls: RefCell::new(vec![]), fail_set: false }
        }
        fn run(&self, args: &[&str], _t: Duration) -> Option<String> {
            match args {
                ["--format=json", "info"] => {
                    let d = (*self.default.borrow())?;
                    Some(format!(r#"{{"default_sink_name":"{d}"}}"#))
                }
                ["--format=json", "list", "sinks"] => Some(SINKS.to_string()),
                _ => {
                    self.calls.borrow_mut().push(args.join(" "));
                    (!self.fail_set).then(String::new)
                }
            }
        }
    }

    const BT: &str = "bluez_output.10_94_97_40_6F_95.1";
    const BUILTIN: &str = "alsa_output.platform-bcm2835_audio.stereo-fallback";

    #[test]
    fn request_validation() {
        use serde_json::json;
        let ok = |p: serde_json::Value, m: Option<serde_json::Value>| parse_volume_request(Some(&p), m.as_ref());
        assert_eq!(ok(json!(40), None).unwrap(), VolumeRequest { percent: 40, muted: None });
        assert_eq!(ok(json!(40.6), Some(json!(true))).unwrap(), VolumeRequest { percent: 41, muted: Some(true) });
        assert_eq!(ok(json!(250), None).unwrap().percent, 100, "clamped to the cap");
        assert_eq!(ok(json!(-5), None).unwrap().percent, 0);
        assert_eq!(ok(json!(10), Some(json!(null))).unwrap().muted, None);
        assert!(ok(json!("50"), None).is_err());
        assert!(ok(json!(null), None).is_err());
        assert!(ok(json!(10), Some(json!("yes"))).is_err());
        assert!(parse_volume_request(None, None).is_err());
    }

    #[test]
    fn set_volume_targets_the_default_sink() {
        let f = Fake::new(Some(BUILTIN));
        let run = |a: &[&str], t| f.run(a, t);
        let s = set_volume_with(&run, VolumeRequest { percent: 55, muted: Some(false) }).unwrap();
        assert!(!s.bluetooth, "built-in sinks are controlled too");
        assert_eq!(*f.calls.borrow(), vec![format!("set-sink-volume {BUILTIN} 55%"), format!("set-sink-mute {BUILTIN} 0")]);
    }

    #[test]
    fn set_volume_errors_without_sink_or_on_pactl_failure() {
        let f = Fake::new(None);
        let run = |a: &[&str], t| f.run(a, t);
        let e = set_volume_with(&run, VolumeRequest { percent: 10, muted: None }).unwrap_err();
        assert!(e.contains("no default audio sink"));
        assert!(f.calls.borrow().is_empty());
        let mut g = Fake::new(Some(BT));
        g.fail_set = true;
        let run = |a: &[&str], t| g.run(a, t);
        assert!(set_volume_with(&run, VolumeRequest { percent: 10, muted: None }).unwrap_err().contains("failed"));
    }

    #[test]
    fn reapply_only_on_a_new_sink() {
        let f = Fake::new(Some(BT));
        let run = |a: &[&str], t| f.run(a, t);
        let mut last = None;
        // first sight of the sink: apply
        assert!(poll_step(&run, &mut last, Some(70)).is_some());
        assert_eq!(*f.calls.borrow(), vec![format!("set-sink-volume {BT} 70%")]);
        // same sink on later polls (user turns the speaker's buttons): hands off
        poll_step(&run, &mut last, Some(70));
        poll_step(&run, &mut last, Some(70));
        assert_eq!(f.calls.borrow().len(), 1);
        // speaker drops, then reconnects: apply again
        *f.default.borrow_mut() = None;
        assert!(poll_step(&run, &mut last, Some(70)).is_none());
        *f.default.borrow_mut() = Some(BT);
        poll_step(&run, &mut last, Some(70));
        assert_eq!(f.calls.borrow().len(), 2);
        // default switches to another sink: apply there
        *f.default.borrow_mut() = Some(BUILTIN);
        poll_step(&run, &mut last, Some(70));
        assert_eq!(f.calls.borrow().last().unwrap(), &format!("set-sink-volume {BUILTIN} 70%"));
    }

    #[test]
    fn unset_volume_never_touches_the_sink() {
        let f = Fake::new(Some(BT));
        let run = |a: &[&str], t| f.run(a, t);
        let mut last = None;
        poll_step(&run, &mut last, None);
        assert!(f.calls.borrow().is_empty());
        let s = parse_sink(&format!(r#"{{"default_sink_name":"{BT}"}}"#), SINKS).unwrap();
        assert_eq!(volume_to_reapply(None, &s, Some(200)), Some(100));
        assert_eq!(volume_to_reapply(Some(BT), &s, Some(50)), None);
    }

    #[test]
    fn unknown_sink_list_still_reports_the_name() {
        let s = parse_sink(r#"{"default_sink_name":"bluez_output.x"}"#, "garbage").unwrap();
        assert!(s.bluetooth);
        assert_eq!(s.description, None);
        assert_eq!(s.volume_pct, None);
        assert!(parse_sink(r#"{"default_sink_name":""}"#, "[]").is_none());
        assert!(parse_sink("garbage", "[]").is_none());
    }
}
