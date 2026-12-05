//! Always-on counters written by the hot paths: per-controller UDP sends and WLED info polls
//! (`wled_manager`), microphone callbacks (`audio_manager`). Plain integers behind one
//! uncontended lock or atomics; reports are built only when someone asks.
use chrono::{DateTime, Utc};
use std::collections::{HashMap, VecDeque};
use std::net::IpAddr;
use std::sync::atomic::{AtomicU32, AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

/// What one controller's `send()` calls did in one frame.
pub enum SendOutcome {
    /// Every packet of the frame was handed to the kernel.
    Sent,
    /// The socket buffer was full: the rest of the frame was dropped (non-blocking socket).
    WouldBlock,
    /// `send()` failed (no route, host unreachable, ...).
    Error(String),
}

/// Polls remembered for the latency maximum (30 s apart: ~5 minutes).
const POLL_HISTORY: usize = 10;

/// Counters of one WLED controller.
#[derive(Debug, Clone, Default)]
pub struct Controller {
    pub frames: u64,
    pub send_errors: u64,
    pub would_block: u64,
    pub last_error: Option<String>,
    pub last_error_at: Option<DateTime<Utc>>,
    /// Destination and the local source address the kernel picked for the realtime socket.
    pub dest: Option<IpAddr>,
    pub source: Option<IpAddr>,
    pub polls_ok: u64,
    pub polls_failed: u64,
    /// Round-trip time of the last few `GET /json/info` health polls.
    pub poll_ms: VecDeque<f32>,
    /// From the controller's own `/json/info`.
    pub wifi_rssi: Option<i64>,
    pub wifi_signal: Option<i64>,
    pub wifi_channel: Option<i64>,
    pub wled_fps: Option<i64>,
    pub uptime_sec: Option<u64>,
    /// Times its uptime went backwards between polls (it restarted: power, crash, watchdog).
    pub reboots: u64,
}

/// Counters of every WLED controller, keyed by the controller address as configured.
#[derive(Default)]
pub struct WledStats {
    inner: Mutex<HashMap<String, Controller>>,
}

impl WledStats {
    /// The outcome of one realtime frame for each controller (one lock per frame).
    pub fn record_frame(&self, outcomes: &[(&str, SendOutcome)]) {
        let mut m = self.inner.lock().unwrap();
        for (ip, o) in outcomes {
            // Look up before inserting: no String allocation per controller per frame.
            let c = match m.get_mut(*ip) {
                Some(c) => c,
                None => m.entry(ip.to_string()).or_default(),
            };
            match o {
                SendOutcome::Sent => c.frames += 1,
                SendOutcome::WouldBlock => c.would_block += 1,
                SendOutcome::Error(e) => {
                    c.send_errors += 1;
                    c.last_error = Some(e.clone());
                    c.last_error_at = Some(Utc::now());
                }
            }
        }
    }

    /// The realtime socket of `ip` connected to `dest`, sending from `source`.
    pub fn set_route(&self, ip: &str, dest: Option<IpAddr>, source: Option<IpAddr>) {
        let mut m = self.inner.lock().unwrap();
        let c = m.entry(ip.to_string()).or_default();
        c.dest = dest;
        c.source = source;
    }

    /// A health poll of `ip` answered after `rtt` with this `/json/info`.
    pub fn record_poll(&self, ip: &str, rtt: Duration, info: Option<&serde_json::Value>) {
        let mut m = self.inner.lock().unwrap();
        let c = m.entry(ip.to_string()).or_default();
        c.polls_ok += 1;
        if c.poll_ms.len() == POLL_HISTORY {
            c.poll_ms.pop_front();
        }
        c.poll_ms.push_back(rtt.as_secs_f32() * 1000.0);
        let Some(info) = info else { return };
        let wifi = &info["wifi"];
        c.wifi_rssi = wifi["rssi"].as_i64();
        c.wifi_signal = wifi["signal"].as_i64();
        c.wifi_channel = wifi["channel"].as_i64();
        c.wled_fps = info["leds"]["fps"].as_i64();
        if let Some(up) = info["uptime"].as_u64() {
            if c.uptime_sec.is_some_and(|prev| up < prev) {
                c.reboots += 1;
            }
            c.uptime_sec = Some(up);
        }
    }

    pub fn record_poll_failure(&self, ip: &str) {
        self.inner.lock().unwrap().entry(ip.to_string()).or_default().polls_failed += 1;
    }

    /// A controller changed address (`apply_move`): its counters follow it.
    pub fn rename(&self, old: &str, new: &str) {
        let mut m = self.inner.lock().unwrap();
        if let Some(c) = m.remove(old) {
            m.insert(new.to_string(), c);
        }
    }

    /// The controller was removed: forget its counters.
    pub fn remove(&self, ip: &str) {
        self.inner.lock().unwrap().remove(ip);
    }

    pub fn snapshot(&self) -> HashMap<String, Controller> {
        self.inner.lock().unwrap().clone()
    }
}

/// Microphone (or sensor station stream) delivery, written from the audio callback.
pub struct AudioInputStats {
    base: Instant,
    callbacks: AtomicU64,
    frames: AtomicU64,
    /// Blocks thrown away because the front-end was busy (`try_lock` failed).
    busy_drops: AtomicU64,
    stream_errors: AtomicU64,
    /// Stream errors that are buffer over/underruns.
    xruns: AtomicU64,
    nominal_rate: AtomicU32,
    /// Time of the last callback (µs since `base`, 0 = none since the stream started).
    last_callback_us: AtomicU64,
    /// When the current stream started or resumed after a long pause (µs since `base`, 0 =
    /// never), and the frame total at that moment: the delivered rate counts from there.
    stream_start_us: AtomicU64,
    frames_at_start: AtomicU64,
    /// Longest gap between two callbacks since the sampler last took it.
    max_gap_us: AtomicU64,
    last_error: Mutex<Option<String>>,
    /// Sensor station ingest: datagrams dropped because the queue was full (the reader never waits).
    ingest_queue_drops: AtomicU64,
    /// Audio chunks discarded at the consumer because they were too old to be worth scoring.
    ingest_stale_drops: AtomicU64,
    /// Deepest the ingest queue got, and the oldest audio chunk age seen at the consumer (ms).
    ingest_depth_max: AtomicU64,
    ingest_age_max_ms: AtomicU64,
}

impl Default for AudioInputStats {
    fn default() -> Self {
        Self {
            base: Instant::now(),
            callbacks: AtomicU64::new(0),
            frames: AtomicU64::new(0),
            busy_drops: AtomicU64::new(0),
            stream_errors: AtomicU64::new(0),
            xruns: AtomicU64::new(0),
            nominal_rate: AtomicU32::new(0),
            last_callback_us: AtomicU64::new(0),
            stream_start_us: AtomicU64::new(0),
            frames_at_start: AtomicU64::new(0),
            max_gap_us: AtomicU64::new(0),
            last_error: Mutex::new(None),
            ingest_queue_drops: AtomicU64::new(0),
            ingest_stale_drops: AtomicU64::new(0),
            ingest_depth_max: AtomicU64::new(0),
            ingest_age_max_ms: AtomicU64::new(0),
        }
    }
}

/// Callbacks resuming after a pause this long count as a new stream for the delivered rate
/// (a sensor station stream that dropped and came back); the pause itself is still a gap.
const RESUME_GAP_US: u64 = 1_000_000;

/// Cumulative audio counters at one moment.
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct AudioTotals {
    pub callbacks: u64,
    pub frames: u64,
    pub busy_drops: u64,
    pub stream_errors: u64,
    pub xruns: u64,
    pub ingest_queue_drops: u64,
    pub ingest_stale_drops: u64,
}

impl AudioInputStats {
    pub fn nominal_rate(&self) -> u32 {
        self.nominal_rate.load(Ordering::Relaxed)
    }

    #[cfg(test)]
    pub fn started_ago(d: Duration) -> Self {
        Self { base: Instant::now() - d, ..Self::default() }
    }

    /// µs since `base`, never 0 (0 means "none" in the timestamps).
    fn now_us(&self) -> u64 {
        (self.base.elapsed().as_micros() as u64).max(1)
    }

    /// A capture stream (re)started at `rate` frames per second.
    pub fn stream_started(&self, rate: u32) {
        self.stream_started_at(self.now_us(), rate);
    }

    pub(super) fn stream_started_at(&self, now_us: u64, rate: u32) {
        self.nominal_rate.store(rate, Ordering::Relaxed);
        // The pause while the old stream closed and this one opened is not a callback gap.
        self.last_callback_us.store(0, Ordering::Relaxed);
        self.frames_at_start.store(self.frames.load(Ordering::Relaxed), Ordering::Relaxed);
        self.stream_start_us.store(now_us.max(1), Ordering::Relaxed);
    }

    /// Time since the stream started (or resumed after a pause) and frames delivered since.
    pub fn since_stream_start(&self) -> Option<(Duration, u64)> {
        let start = self.stream_start_us.load(Ordering::Relaxed);
        (start > 0).then(|| {
            let frames = self.frames.load(Ordering::Relaxed).saturating_sub(self.frames_at_start.load(Ordering::Relaxed));
            (Duration::from_micros(self.now_us().saturating_sub(start)), frames)
        })
    }

    /// One callback delivered `frames` frames (samples per channel).
    pub fn callback(&self, frames: usize) {
        self.callback_at(self.now_us(), frames);
    }

    pub(super) fn callback_at(&self, now: u64, frames: usize) {
        self.callbacks.fetch_add(1, Ordering::Relaxed);
        let before = self.frames.fetch_add(frames as u64, Ordering::Relaxed);
        let prev = self.last_callback_us.swap(now, Ordering::Relaxed);
        if prev > 0 {
            let gap = now.saturating_sub(prev);
            self.max_gap_us.fetch_max(gap, Ordering::Relaxed);
            if gap > RESUME_GAP_US {
                self.frames_at_start.store(before, Ordering::Relaxed);
                self.stream_start_us.store(now, Ordering::Relaxed);
            }
        }
    }

    pub fn busy_drop(&self) {
        self.busy_drops.fetch_add(1, Ordering::Relaxed);
    }

    pub fn stream_error(&self, text: String, xrun: bool) {
        self.stream_errors.fetch_add(1, Ordering::Relaxed);
        if xrun {
            self.xruns.fetch_add(1, Ordering::Relaxed);
        }
        *self.last_error.lock().unwrap() = Some(text);
    }

    pub fn totals(&self) -> AudioTotals {
        AudioTotals {
            callbacks: self.callbacks.load(Ordering::Relaxed),
            frames: self.frames.load(Ordering::Relaxed),
            busy_drops: self.busy_drops.load(Ordering::Relaxed),
            stream_errors: self.stream_errors.load(Ordering::Relaxed),
            xruns: self.xruns.load(Ordering::Relaxed),
            ingest_queue_drops: self.ingest_queue_drops.load(Ordering::Relaxed),
            ingest_stale_drops: self.ingest_stale_drops.load(Ordering::Relaxed),
        }
    }

    /// A station datagram was dropped because the ingest queue was full.
    pub fn ingest_queue_drop(&self) {
        self.ingest_queue_drops.fetch_add(1, Ordering::Relaxed);
    }

    /// A station audio chunk was discarded at the consumer for being too old.
    pub fn ingest_stale_drop(&self) {
        self.ingest_stale_drops.fetch_add(1, Ordering::Relaxed);
    }

    /// The ingest queue held `depth` items right after a push.
    pub fn ingest_depth(&self, depth: usize) {
        self.ingest_depth_max.fetch_max(depth as u64, Ordering::Relaxed);
    }

    /// An audio chunk was `age` old when the consumer took it.
    pub fn ingest_age(&self, age: Duration) {
        self.ingest_age_max_ms.fetch_max(age.as_millis() as u64, Ordering::Relaxed);
    }

    pub fn ingest_depth_max(&self) -> u64 {
        self.ingest_depth_max.load(Ordering::Relaxed)
    }

    pub fn ingest_age_max_ms(&self) -> u64 {
        self.ingest_age_max_ms.load(Ordering::Relaxed)
    }

    /// The longest callback gap since the previous call (the sampler keeps the history).
    pub fn take_max_gap(&self) -> Duration {
        Duration::from_micros(self.max_gap_us.swap(0, Ordering::Relaxed))
    }

    pub fn peek_max_gap(&self) -> Duration {
        Duration::from_micros(self.max_gap_us.load(Ordering::Relaxed))
    }

    pub fn last_error(&self) -> Option<String> {
        self.last_error.lock().unwrap().clone()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn frames_errors_and_drops_are_counted_per_controller() {
        let s = WledStats::default();
        s.record_frame(&[("a", SendOutcome::Sent), ("b", SendOutcome::WouldBlock)]);
        s.record_frame(&[("a", SendOutcome::Sent), ("b", SendOutcome::Error("No route to host".into()))]);
        let m = s.snapshot();
        assert_eq!(m["a"].frames, 2);
        assert_eq!((m["b"].frames, m["b"].would_block, m["b"].send_errors), (0, 1, 1));
        assert_eq!(m["b"].last_error.as_deref(), Some("No route to host"));
    }

    #[test]
    fn polls_keep_wifi_figures_and_notice_reboots() {
        let s = WledStats::default();
        let info = |up: u64| json!({"uptime": up, "wifi": {"rssi": -71, "signal": 58, "channel": 6}, "leds": {"fps": 29}});
        s.record_poll("a", Duration::from_millis(12), Some(&info(500)));
        s.record_poll("a", Duration::from_millis(40), Some(&info(530)));
        s.record_poll("a", Duration::from_millis(15), Some(&info(4)));
        s.record_poll_failure("a");
        let c = &s.snapshot()["a"];
        assert_eq!(c.reboots, 1);
        assert_eq!((c.wifi_rssi, c.wifi_signal, c.wifi_channel, c.wled_fps), (Some(-71), Some(58), Some(6), Some(29)));
        assert_eq!((c.polls_ok, c.polls_failed), (3, 1));
        assert_eq!(c.poll_ms.len(), 3);
        s.rename("a", "b");
        assert!(s.snapshot().contains_key("b"));
    }

    #[test]
    fn removed_controller_is_forgotten() {
        let s = WledStats::default();
        s.record_frame(&[("a", SendOutcome::Sent), ("b", SendOutcome::Sent)]);
        s.remove("a");
        let m = s.snapshot();
        assert!(!m.contains_key("a"), "a removed controller would show 0 fps forever");
        assert_eq!(m["b"].frames, 1);
    }

    /// The pause while a stream is torn down and reopened is not a callback gap.
    #[test]
    fn stream_restart_does_not_measure_a_gap_across_streams() {
        let a = AudioInputStats::default();
        a.stream_started_at(1, 16000);
        a.callback_at(10_000, 160);
        a.callback_at(20_000, 160);
        a.stream_started_at(2_000_000, 16000);
        a.callback_at(2_010_000, 160);
        a.callback_at(2_020_000, 160);
        assert_eq!(a.take_max_gap(), Duration::from_millis(10));
    }

    #[test]
    fn ingest_counters_track_drops_depth_and_age() {
        let a = AudioInputStats::default();
        a.ingest_queue_drop();
        a.ingest_stale_drop();
        a.ingest_stale_drop();
        a.ingest_depth(3);
        a.ingest_depth(9);
        a.ingest_depth(4);
        a.ingest_age(Duration::from_millis(40));
        a.ingest_age(Duration::from_millis(700));
        a.ingest_age(Duration::from_millis(5));
        let t = a.totals();
        assert_eq!((t.ingest_queue_drops, t.ingest_stale_drops), (1, 2));
        assert_eq!((a.ingest_depth_max(), a.ingest_age_max_ms()), (9, 700));
    }

    #[test]
    fn audio_counts_callbacks_and_gaps() {
        let a = AudioInputStats::default();
        a.stream_started(16000);
        a.callback(160);
        std::thread::sleep(Duration::from_millis(15));
        a.callback(160);
        a.busy_drop();
        a.stream_error("buffer underrun".into(), true);
        let t = a.totals();
        assert_eq!((t.callbacks, t.frames, t.busy_drops, t.stream_errors, t.xruns), (2, 320, 1, 1, 1));
        assert!(a.take_max_gap() >= Duration::from_millis(15));
        assert_eq!(a.peek_max_gap(), Duration::ZERO);
    }
}
