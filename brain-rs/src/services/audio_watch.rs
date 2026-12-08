//! Notices that the audio server (PipeWire) restarted and gets the brain's audio back.
//!
//! The brain's microphone and speaker streams talk to PipeWire through ALSA's pipewire plugin.
//! When the daemon dies and returns (crash, `systemctl --user restart pipewire`), those streams
//! stay attached to the dead one: no callbacks, no error callback, no log line, the health says
//! "connected" and the music "plays" into nothing (measured on a private PipeWire, see
//! docs/EVENT_CHECKLIST.md "Recovery"). Neither the capture supervisor nor the output hub can see
//! it, because both wait for an error that never comes.
//!
//! The daemon announces its identity as a random `cookie` (`pactl --format=json info`), new on
//! every start. This task polls it every few seconds; a changed cookie means a new daemon, and
//! then the microphone and the output are reopened by the machinery that already exists for a
//! lost device. If, a minute later, the microphone still delivers nothing or no output is open
//! although the daemon answers, in-process recovery has failed and the brain exits for systemd.
//!
//! What it deliberately does not do: restart on a mere stall (a pulled USB microphone, a speaker
//! that is off) - those are handled elsewhere and must not flap the game; and exit while the
//! daemon is unreachable (a new brain cannot fix that). A new process starts with no baseline, so
//! this can never loop.

use std::sync::Arc;
use std::time::Duration;

use tracing::{error, info, warn};

use super::audio_manager::AudioManager;
use super::audio_source::run_pactl;
use super::shared_mixer;

const POLL: Duration = Duration::from_secs(5);
const PACTL_TIMEOUT: Duration = Duration::from_secs(2);
/// After a restart was handled, how long the microphone and the output get to come back.
const RECOVERY_DEADLINE: Duration = Duration::from_secs(60);

/// The `cookie` of `pactl --format=json info`.
pub(crate) fn parse_cookie(info_json: &str) -> Option<String> {
    let v: serde_json::Value = serde_json::from_str(info_json).ok()?;
    let c = v.get("cookie")?.as_str()?.trim();
    (!c.is_empty()).then(|| c.to_string())
}

/// Remembers the daemon identity seen first; reports a change once.
#[derive(Default)]
pub(crate) struct DaemonWatch {
    cookie: Option<String>,
}

impl DaemonWatch {
    /// Feed one poll (`None` = the daemon did not answer). True when a daemon with a different
    /// identity than before answers now. An unreachable daemon changes nothing: a glitch of a few
    /// polls with the same daemon behind it is no restart.
    pub(crate) fn observe(&mut self, cookie: Option<String>) -> bool {
        let Some(now) = cookie else { return false };
        match self.cookie.replace(now.clone()) {
            Some(before) => before != now,
            None => false,
        }
    }
}

/// What the recovery check found a minute after a restart.
#[derive(Debug, PartialEq)]
pub(crate) enum Recovery {
    Ok,
    /// Give up in-process recovery; the reason goes in the log line.
    Failed(String),
}

/// Judge recovery. `mic_callbacks_before/after` are the microphone callback counts when the
/// restart was handled and now; `wants_mic` false when there is no local microphone to judge.
pub(crate) fn judge_recovery(wants_mic: bool, mic_callbacks_before: u64, mic_callbacks_after: u64, output_open: bool) -> Recovery {
    let mut why = Vec::new();
    if wants_mic && mic_callbacks_after == mic_callbacks_before {
        why.push("the microphone delivers nothing");
    }
    if !output_open {
        why.push("no audio output is open");
    }
    if why.is_empty() {
        Recovery::Ok
    } else {
        Recovery::Failed(why.join(" and "))
    }
}

fn read_cookie() -> Option<String> {
    if !cfg!(target_os = "linux") {
        return None;
    }
    run_pactl(&["--format=json", "info"], PACTL_TIMEOUT).and_then(|j| parse_cookie(&j))
}

/// Start the watch. Without `pactl` (or off Linux) it never sees a daemon and does nothing.
pub fn spawn(audio: Arc<AudioManager>) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        let mut watch = DaemonWatch::default();
        let mut pending: Option<(tokio::time::Instant, u64, bool)> = None;
        loop {
            let cookie = tokio::task::spawn_blocking(read_cookie).await.ok().flatten();
            if watch.observe(cookie.clone()) {
                warn!("audio: the audio server restarted (new cookie {}); reopening the microphone and the output", cookie.as_deref().unwrap_or("?"));
                let before = audio.input_callbacks();
                // Only a microphone that was capturing is judged later: with none plugged, none is expected.
                let had_mic = audio.input_lost_with_server();
                shared_mixer::reopen_output();
                pending = Some((tokio::time::Instant::now() + RECOVERY_DEADLINE, before, had_mic));
            }
            if let Some((due, before, had_mic)) = pending {
                // Judge only while the daemon answers: with it down, a new brain would not help.
                if tokio::time::Instant::now() >= due && cookie.is_some() {
                    pending = None;
                    match judge_recovery(had_mic && audio.wants_local_input(), before, audio.input_callbacks(), shared_mixer::output_is_open()) {
                        Recovery::Ok => info!("audio: back after the audio server restart"),
                        Recovery::Failed(why) => {
                            error!("audio: {why} {}s after the audio server restarted; exiting so systemd restarts the brain", RECOVERY_DEADLINE.as_secs());
                            std::process::exit(1);
                        }
                    }
                }
            }
            tokio::time::sleep(POLL).await;
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cookie_is_read_from_pactl_json() {
        assert_eq!(parse_cookie(r#"{"server_name":"x","cookie":"a28c:538e"}"#).as_deref(), Some("a28c:538e"));
        assert_eq!(parse_cookie(r#"{"cookie":""}"#), None);
        assert_eq!(parse_cookie(r#"{"server_name":"x"}"#), None);
        assert_eq!(parse_cookie("not json"), None);
    }

    #[test]
    fn a_new_daemon_is_reported_once_and_glitches_are_not() {
        let c = |s: &str| Some(s.to_string());
        let mut w = DaemonWatch::default();
        assert!(!w.observe(None), "no daemon at start");
        assert!(!w.observe(c("aaaa:1111")), "first sight is the baseline");
        assert!(!w.observe(c("aaaa:1111")));
        assert!(!w.observe(None), "pactl glitch or daemon down");
        assert!(!w.observe(None));
        assert!(!w.observe(c("aaaa:1111")), "same daemon back after a glitch");
        assert!(!w.observe(None), "daemon down");
        assert!(w.observe(c("bbbb:2222")), "a different daemon answers");
        assert!(!w.observe(c("bbbb:2222")), "reported once");
    }

    #[test]
    fn recovery_is_judged_on_mic_and_output() {
        assert_eq!(judge_recovery(true, 100, 6100, true), Recovery::Ok);
        assert_eq!(judge_recovery(false, 100, 100, true), Recovery::Ok, "no local mic to judge");
        assert!(matches!(judge_recovery(true, 100, 100, true), Recovery::Failed(w) if w.contains("microphone")));
        assert!(matches!(judge_recovery(true, 100, 6100, false), Recovery::Failed(w) if w.contains("output")));
        assert!(matches!(judge_recovery(true, 1, 1, false), Recovery::Failed(w) if w.contains("microphone") && w.contains("output")));
    }
}
