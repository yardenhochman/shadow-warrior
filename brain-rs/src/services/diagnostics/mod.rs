//! Performance diagnostics: is a stutter on the station the network, the Pi itself, the
//! realtime LED loop or the audio input? (`brain-rs/docs/DIAGNOSTICS.md`)
//!
//! Hot paths only bump counters ([`counters`], [`timing`]). A sampler task reads the host's
//! vitals ([`vitals`]) every [`SAMPLE_EVERY`], keeps the last [`WINDOW`] of counter totals so a
//! report can say what happened *recently*, and writes a one-line summary to the log every
//! [`LOG_EVERY`]. `GET /api/diagnostics` and the dashboard's Performance panel show the
//! report; [`assess`] turns it into the list of problems both of them lead with.
//!
//! Observation only: nothing here changes game behaviour, LED output or tunables.
pub mod counters;
pub mod timing;
pub mod vitals;

use chrono::{DateTime, Utc};
use serde::Serialize;
use std::collections::{BTreeMap, HashMap, VecDeque};
use std::net::IpAddr;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tracing::{info, warn};

use counters::{AudioInputStats, AudioTotals, WledStats};
use timing::{LagProbe, LagReport, LoopReport, LoopStats, Spread};
use vitals::{IfaceCounters, Reading, Throttled, UdpCounters};

/// Vitals and counter totals are sampled this often.
pub const SAMPLE_EVERY: Duration = Duration::from_secs(5);
/// "Recent" in every report: rates and deltas are over this window.
pub const WINDOW: Duration = Duration::from_secs(30);
/// The summary line goes to the log this often.
pub const LOG_EVERY: Duration = Duration::from_secs(30);
/// `vcgencmd get_throttled` (only when the sysfs file is missing) runs at most this often.
const VCGENCMD_EVERY: Duration = Duration::from_secs(30);

/// A problem that cleared and came back within this time is not logged again.
const RELOG_QUIET: Duration = Duration::from_secs(5 * 60);
/// The delivered audio rate needs this much time since the stream (re)started to be judged.
const AUDIO_RATE_MIN_SPAN: Duration = Duration::from_secs(5);

/// Linux `USER_HZ`: `/proc` CPU times are in 1/100 s on every architecture the brain runs on.
const CLOCK_TICKS: f32 = 100.0;

/// Cumulative counters at one moment; a report diffs the newest against the oldest kept.
#[derive(Debug, Clone, Default)]
struct Totals {
    /// Per controller: (frames, send errors, would-block drops, failed polls).
    wled: HashMap<String, (u64, u64, u64, u64)>,
    /// Frames the realtime loop produced (every scene).
    loop_frames: u64,
    audio: AudioTotals,
    music_errors: u64,
    bus_skipped: u64,
    bus_control_skipped: u64,
    ifaces: BTreeMap<String, IfaceCounters>,
    udp: Option<UdpCounters>,
}

struct Sample {
    at: Instant,
    totals: Totals,
    /// Longest audio callback gap during the period this sample closes.
    audio_gap: Duration,
}

/// Gauges derived from two consecutive vitals readings.
#[derive(Debug, Clone, Default)]
struct Derived {
    cpu_pct: Option<f32>,
    busiest_core_pct: Option<f32>,
    brain_cpu_pct: Option<f32>,
}

#[derive(Default)]
struct State {
    samples: VecDeque<Sample>,
    reading: Option<(Instant, Reading)>,
    derived: Derived,
    vcgencmd: Option<(Instant, Option<Throttled>)>,
    vcgencmd_missing: bool,
    last_issue_keys: Vec<String>,
    /// When each issue key was last written to the log.
    logged: HashMap<String, Instant>,
}

/// Every counter source plus the sampler's history.
pub struct Diagnostics {
    realtime: Arc<LoopStats>,
    wled: Arc<WledStats>,
    audio: Arc<AudioInputStats>,
    lag: Arc<LagProbe>,
    /// Root of `/proc` and `/sys` ("/" on a station, a fixture in tests).
    root: PathBuf,
    started: Instant,
    state: Mutex<State>,
}

// ---- Report shapes (GET /api/diagnostics) --------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Level {
    Ok,
    Warn,
    Bad,
}

/// Where a problem points: the network to the controllers, the Pi itself, the brain's own
/// LED loop, the audio input, or the brain's async runtime.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Area {
    Network,
    Pi,
    Render,
    Audio,
    Runtime,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Issue {
    pub level: Level,
    pub area: Area,
    /// Stable id of the check (and controller / interface), for de-duplicating log warnings.
    pub key: String,
    pub text: String,
}

#[derive(Debug, Clone, Default, Serialize, PartialEq)]
pub struct ControllerReport {
    pub ip: String,
    /// Interface the route to the controller leaves through, and the router in between
    /// (`None` = the controller is on the interface's own link).
    pub iface: Option<String>,
    pub gateway: Option<String>,
    pub source_ip: Option<String>,
    pub frames_total: u64,
    /// Realtime frames per second that left for this controller in the window (`None` when no
    /// frame was meant for it: no realtime socket, or removed).
    pub fps: Option<f32>,
    /// Share of the LED loop's frames in the window that left for this controller (`None` until
    /// the loop produced enough frames, or when no frame was meant for it).
    pub sent_share: Option<f32>,
    pub send_errors_total: u64,
    pub send_errors_window: Option<u64>,
    pub would_block_total: u64,
    pub would_block_window: Option<u64>,
    pub last_error: Option<String>,
    pub last_error_at: Option<DateTime<Utc>>,
    pub polls_ok: u64,
    pub polls_failed: u64,
    pub polls_failed_window: Option<u64>,
    /// Health poll (`GET /json/info`) round trip: last and worst of the last ~5 minutes.
    pub poll_ms: Option<f32>,
    pub poll_ms_max: Option<f32>,
    pub wifi_rssi: Option<i64>,
    pub wifi_signal: Option<i64>,
    pub wifi_channel: Option<i64>,
    /// Frame rate the controller itself reports (`leds.fps`) at its last poll.
    pub wled_fps: Option<i64>,
    pub uptime_sec: Option<u64>,
    pub reboots: u64,
}

#[derive(Debug, Clone, Default, Serialize, PartialEq)]
pub struct IfaceReport {
    pub name: String,
    pub totals: IfaceCounters,
    /// Change over the window (`None` until two samples exist).
    pub window: Option<IfaceCounters>,
}

#[derive(Debug, Clone, Default, Serialize, PartialEq)]
pub struct SystemReport {
    pub load: Option<[f32; 3]>,
    pub cpus: usize,
    pub cpu_pct: Option<f32>,
    pub busiest_core_pct: Option<f32>,
    /// The brain process, in % of one core.
    pub brain_cpu_pct: Option<f32>,
    pub brain_threads: Option<u64>,
    pub brain_rss_mb: Option<f32>,
    pub temp_c: Option<f32>,
    pub cpu_mhz: Option<f32>,
    pub mem_available_mb: Option<f32>,
    /// Raspberry Pi firmware flags; `None` on other boards.
    pub throttled: Option<Throttled>,
    pub udp: Option<UdpCounters>,
    pub udp_sndbuf_errors_window: Option<u64>,
    /// Interface of the default route (its errors count, like those of a controller's route).
    pub default_iface: Option<String>,
    pub interfaces: Vec<IfaceReport>,
    pub sampled_sec_ago: f32,
}

#[derive(Debug, Clone, Default, Serialize, PartialEq)]
pub struct AudioReport {
    /// Callbacks arrived in the window.
    pub active: bool,
    pub nominal_rate: u32,
    /// Frames per second actually delivered in the window.
    pub capture_rate: Option<f32>,
    pub max_gap_ms: Option<f32>,
    pub callbacks_total: u64,
    pub stream_errors_total: u64,
    pub stream_errors_window: Option<u64>,
    pub xruns_total: u64,
    pub busy_drops_total: u64,
    pub busy_drops_window: Option<u64>,
    pub last_error: Option<String>,
    pub music_output_errors_total: u64,
    pub music_output_errors_window: Option<u64>,
    /// Sensor station ingest: datagrams dropped on a full queue, stale audio chunks discarded.
    pub ingest_queue_drops_total: u64,
    pub ingest_queue_drops_window: Option<u64>,
    pub ingest_stale_drops_total: u64,
    pub ingest_stale_drops_window: Option<u64>,
    /// Deepest ingest queue and oldest audio chunk age at the consumer since start.
    pub ingest_queue_depth_max: u64,
    pub ingest_chunk_age_max_ms: u64,
}

#[derive(Debug, Clone, Default, Serialize, PartialEq)]
pub struct RuntimeReport {
    /// How late the async runtime wakes a 200 ms sleep.
    pub lateness: Option<Spread>,
    pub bus_skipped_total: u64,
    pub bus_skipped_window: Option<u64>,
    /// Control (game) events skipped in the window: a subscriber desynced. Telemetry skips are harmless.
    pub bus_control_skipped_window: Option<u64>,
    /// Which subscribers lagged, worst first (top 10).
    pub bus_lag_by_subscriber: Vec<crate::core::events::SubscriberLag>,
    /// Log lines dropped since start because stdout/journald could not keep up (the log writer
    /// never blocks the game threads, it drops).
    pub log_dropped_total: u64,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Report {
    pub generated_at: DateTime<Utc>,
    pub uptime_sec: u64,
    /// Span the `*_window` deltas cover (0 until the second sample).
    pub window_sec: f32,
    pub level: Level,
    pub issues: Vec<Issue>,
    pub realtime: LoopReport,
    pub controllers: Vec<ControllerReport>,
    pub system: Option<SystemReport>,
    pub audio: AudioReport,
    pub runtime: RuntimeReport,
}

// ---- Collection ------------------------------------------------------------------------------

impl Diagnostics {
    pub fn new(realtime: Arc<LoopStats>, wled: Arc<WledStats>, audio: Arc<AudioInputStats>) -> Self {
        Self {
            realtime,
            wled,
            audio,
            lag: Arc::new(LagProbe::default()),
            root: PathBuf::from("/"),
            started: Instant::now(),
            state: Mutex::new(State::default()),
        }
    }

    /// Read `/proc` and `/sys` under `root` instead of "/" (tests use a fixture directory).
    #[cfg(test)]
    pub fn with_root(mut self, root: PathBuf) -> Self {
        self.root = root;
        // A fixture never needs vcgencmd.
        self.state.get_mut().unwrap().vcgencmd_missing = true;
        self
    }

    /// Start the lag probe and the sampler (vitals every 5 s, summary log line every 30 s).
    pub fn spawn(self: Arc<Self>) {
        tokio::spawn(self.lag.clone().run());
        // Same ring: `rt lag` is the worse of the main and the realtime runtime.
        if crate::core::rt::is_dedicated() {
            crate::core::rt::spawn_realtime(self.lag.clone().run());
        }
        tokio::spawn(async move {
            let mut tick = tokio::time::interval(SAMPLE_EVERY);
            tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            let mut last_log = Instant::now();
            loop {
                tick.tick().await;
                self.sample().await;
                let report = self.report();
                self.warn_on_new_issues(&report);
                if last_log.elapsed() + Duration::from_millis(500) >= LOG_EVERY {
                    last_log = Instant::now();
                    info!("{}", summary_line(&report));
                }
            }
        });
    }

    /// Take one sample now: vitals (off the async threads) and counter totals.
    pub async fn sample(&self) {
        let throttled = self.vcgencmd_throttled().await;
        let root = self.root.clone();
        let reading = tokio::task::spawn_blocking(move || vitals::read_all(&root, throttled)).await.unwrap_or_default();
        self.add_sample(Instant::now(), reading);
    }

    fn add_sample(&self, at: Instant, reading: Reading) {
        let mut st = self.state.lock().unwrap();
        if let Some((prev_at, prev)) = &st.reading {
            let dt = at.saturating_duration_since(*prev_at).as_secs_f32();
            let (cpu_pct, busiest_core_pct) = match (&prev.cpu, &reading.cpu) {
                (Some(a), Some(b)) => vitals::cpu_usage(a, b),
                _ => (None, None),
            };
            let brain_cpu_pct = match (prev.brain, reading.brain) {
                (Some(a), Some(b)) if dt > 0.0 => Some(b.0.saturating_sub(a.0) as f32 / CLOCK_TICKS / dt * 100.0),
                _ => None,
            };
            st.derived = Derived { cpu_pct, busiest_core_pct, brain_cpu_pct };
        }
        let totals = self.totals(Some(&reading));
        let audio_gap = self.audio.take_max_gap();
        st.reading = Some((at, reading));
        st.samples.push_back(Sample { at, totals, audio_gap });
        while st.samples.front().is_some_and(|s| at.saturating_duration_since(s.at) > WINDOW) {
            st.samples.pop_front();
        }
    }

    /// `vcgencmd get_throttled`, for Pis whose kernel lacks the sysfs file. Cached; given up for
    /// good once the command is missing (non-Raspberry boards).
    async fn vcgencmd_throttled(&self) -> Option<Throttled> {
        {
            let st = self.state.lock().unwrap();
            if st.vcgencmd_missing || self.root.join(vitals::THROTTLED_SYSFS).exists() {
                return None;
            }
            if let Some((at, v)) = st.vcgencmd {
                if at.elapsed() < VCGENCMD_EVERY {
                    return v;
                }
            }
        }
        let out = tokio::time::timeout(
            Duration::from_secs(2),
            tokio::process::Command::new("vcgencmd").arg("get_throttled").kill_on_drop(true).output(),
        )
        .await;
        let mut st = self.state.lock().unwrap();
        let v = match out {
            Ok(Ok(o)) => vitals::parse_throttled(&String::from_utf8_lossy(&o.stdout)),
            Ok(Err(e)) if e.kind() == std::io::ErrorKind::NotFound => {
                st.vcgencmd_missing = true;
                None
            }
            _ => None,
        };
        st.vcgencmd = Some((Instant::now(), v));
        v
    }

    fn totals(&self, reading: Option<&Reading>) -> Totals {
        Totals {
            wled: self
                .wled
                .snapshot()
                .into_iter()
                .map(|(ip, c)| (ip, (c.frames, c.send_errors, c.would_block, c.polls_failed)))
                .collect(),
            loop_frames: self.realtime.frames_total(),
            audio: self.audio.totals(),
            music_errors: crate::services::music_manager::output_stream_errors(),
            bus_skipped: crate::core::events::skipped_events_total(),
            bus_control_skipped: crate::core::events::skipped_control_events_total(),
            ifaces: reading.map(|r| r.ifaces.clone()).unwrap_or_default(),
            udp: reading.and_then(|r| r.udp),
        }
    }

    fn warn_on_new_issues(&self, report: &Report) {
        let text = self.new_issues(report, Instant::now());
        if !text.is_empty() {
            warn!("diag: new problem(s): {}", text.join("; "));
        }
    }

    /// The issues of `report` worth a log warning: new since the previous report.
    /// A problem that flaps (clears and comes back) is logged again only after [`RELOG_QUIET`].
    fn new_issues(&self, report: &Report, now: Instant) -> Vec<String> {
        let keys: Vec<String> = report.issues.iter().map(|i| i.key.clone()).collect();
        let st = &mut *self.state.lock().unwrap();
        let mut fresh = Vec::new();
        for i in &report.issues {
            if st.last_issue_keys.contains(&i.key) {
                continue;
            }
            if st.logged.get(&i.key).is_some_and(|t| now.saturating_duration_since(*t) < RELOG_QUIET) {
                continue;
            }
            st.logged.insert(i.key.clone(), now);
            fresh.push(format!("[{}] {}", area_name(i.area), i.text));
        }
        // Keys still present stay "recently logged" so a later flap is quiet too.
        for k in &keys {
            if let Some(t) = st.logged.get_mut(k) {
                *t = (*t).max(now);
            }
        }
        st.logged.retain(|_, t| now.saturating_duration_since(*t) < RELOG_QUIET);
        st.last_issue_keys = keys;
        fresh
    }

    /// The report: live counters diffed against the oldest sample of the window.
    pub fn report(&self) -> Report {
        let now = Instant::now();
        let st = self.state.lock().unwrap();
        let reading = st.reading.as_ref().map(|(at, r)| (*at, r));
        let live = self.totals(reading.map(|(_, r)| r));
        let base = st.samples.front().filter(|s| now.saturating_duration_since(s.at) >= SAMPLE_EVERY / 2);
        let window_sec = base.map_or(0.0, |b| now.saturating_duration_since(b.at).as_secs_f32());
        let per_sec = |d: u64| (window_sec > 0.0).then(|| d as f32 / window_sec);
        let delta = |f: &dyn Fn(&Totals) -> u64| base.map(|b| f(&live).saturating_sub(f(&b.totals)));

        let realtime = self.realtime.report(WINDOW);
        let loop_frames = delta(&|t| t.loop_frames).filter(|n| *n >= limits::SHARE_MIN_FRAMES);
        let routes = reading.map(|(_, r)| r.routes.as_slice()).unwrap_or(&[]);
        let mut controllers: Vec<ControllerReport> = self
            .wled
            .snapshot()
            .into_iter()
            .map(|(ip, c)| {
                let b = base.and_then(|b| b.totals.wled.get(&ip)).copied().unwrap_or_default();
                // Frames meant for this controller in the window (sent, dropped or failed).
                let attempted = (c.frames + c.send_errors + c.would_block).saturating_sub(b.0 + b.1 + b.2);
                let sent = c.frames.saturating_sub(b.0);
                let sent_share = loop_frames.filter(|_| attempted > 0).map(|n| (sent as f32 / n as f32).min(1.0));
                let fps = match (base, attempted) {
                    (None, _) | (_, 0) => None,
                    // Running: the loop's own rate (over the current scene only) times the share.
                    _ if realtime.running => sent_share.map(|s| s * realtime.fps),
                    _ => per_sec(sent),
                };
                let route = match c.dest {
                    Some(IpAddr::V4(v4)) => vitals::route_for(routes, v4),
                    _ => None,
                };
                ControllerReport {
                    iface: route.map(|r| r.iface.clone()),
                    gateway: route.and_then(|r| r.gateway).map(|g| g.to_string()),
                    source_ip: c.source.map(|s| s.to_string()),
                    frames_total: c.frames,
                    fps,
                    sent_share,
                    send_errors_total: c.send_errors,
                    send_errors_window: base.map(|_| c.send_errors.saturating_sub(b.1)),
                    would_block_total: c.would_block,
                    would_block_window: base.map(|_| c.would_block.saturating_sub(b.2)),
                    last_error: c.last_error,
                    last_error_at: c.last_error_at,
                    polls_ok: c.polls_ok,
                    polls_failed: c.polls_failed,
                    polls_failed_window: base.map(|_| c.polls_failed.saturating_sub(b.3)),
                    poll_ms: c.poll_ms.back().copied(),
                    poll_ms_max: c.poll_ms.iter().copied().reduce(f32::max),
                    wifi_rssi: c.wifi_rssi,
                    wifi_signal: c.wifi_signal,
                    wifi_channel: c.wifi_channel,
                    wled_fps: c.wled_fps,
                    uptime_sec: c.uptime_sec,
                    reboots: c.reboots,
                    ip,
                }
            })
            .collect();
        controllers.sort_by(|a, b| a.ip.cmp(&b.ip));

        let system = reading.map(|(at, r)| SystemReport {
            load: r.load,
            cpus: r.cpus,
            cpu_pct: st.derived.cpu_pct,
            busiest_core_pct: st.derived.busiest_core_pct,
            brain_cpu_pct: st.derived.brain_cpu_pct,
            brain_threads: r.brain.map(|b| b.1),
            brain_rss_mb: r.brain.map(|b| b.2 as f32 * page_size() as f32 / 1_048_576.0),
            temp_c: r.temp_c,
            cpu_mhz: r.cpu_mhz,
            mem_available_mb: r.mem_available_mb,
            throttled: r.throttled,
            udp: r.udp,
            udp_sndbuf_errors_window: match (r.udp, base.and_then(|b| b.totals.udp)) {
                (Some(a), Some(b)) => Some(a.sndbuf_errors.saturating_sub(b.sndbuf_errors)),
                _ => None,
            },
            default_iface: vitals::default_route(routes).map(|r| r.iface.clone()),
            interfaces: r
                .ifaces
                .iter()
                .map(|(name, c)| IfaceReport {
                    name: name.clone(),
                    totals: c.clone(),
                    window: base.and_then(|b| b.totals.ifaces.get(name)).map(|p| iface_delta(p, c)),
                })
                .collect(),
            sampled_sec_ago: now.saturating_duration_since(at).as_secs_f32(),
        });

        let audio_frames = delta(&|t| t.audio.frames);
        let audio_gap = st
            .samples
            .iter()
            .skip(1) // the first sample's gap covers the time before the window
            .map(|s| s.audio_gap)
            .chain([self.audio.peek_max_gap()])
            .max()
            .unwrap_or_default();
        let active = delta(&|t| t.audio.callbacks).is_some_and(|d| d > 0);
        let audio = AudioReport {
            active,
            nominal_rate: self.audio.nominal_rate(),
            capture_rate: active.then(|| match self.audio.since_stream_start() {
                // Started (or resumed) inside the window: count from there, not over the
                // part of the window before it.
                Some((age, n)) if age.as_secs_f32() < window_sec => {
                    (age >= AUDIO_RATE_MIN_SPAN).then(|| n as f32 / age.as_secs_f32())
                }
                _ => audio_frames.and_then(per_sec),
            })
            .flatten(),
            max_gap_ms: active.then(|| audio_gap.as_secs_f32() * 1000.0),
            callbacks_total: live.audio.callbacks,
            stream_errors_total: live.audio.stream_errors,
            stream_errors_window: delta(&|t| t.audio.stream_errors),
            xruns_total: live.audio.xruns,
            busy_drops_total: live.audio.busy_drops,
            busy_drops_window: delta(&|t| t.audio.busy_drops),
            last_error: self.audio.last_error(),
            music_output_errors_total: live.music_errors,
            music_output_errors_window: delta(&|t| t.music_errors),
            ingest_queue_drops_total: live.audio.ingest_queue_drops,
            ingest_queue_drops_window: delta(&|t| t.audio.ingest_queue_drops),
            ingest_stale_drops_total: live.audio.ingest_stale_drops,
            ingest_stale_drops_window: delta(&|t| t.audio.ingest_stale_drops),
            ingest_queue_depth_max: self.audio.ingest_depth_max(),
            ingest_chunk_age_max_ms: self.audio.ingest_age_max_ms(),
        };
        let LagReport { lateness } = self.lag.report(WINDOW);
        let runtime = RuntimeReport { lateness, bus_skipped_total: live.bus_skipped, bus_skipped_window: delta(&|t| t.bus_skipped),
            bus_control_skipped_window: delta(&|t| t.bus_control_skipped),
            bus_lag_by_subscriber: crate::core::events::lag_by_subscriber(),
            log_dropped_total: crate::core::log_stream::dropped_total(),
        };

        let mut report = Report {
            generated_at: Utc::now(),
            uptime_sec: self.started.elapsed().as_secs(),
            window_sec,
            level: Level::Ok,
            issues: Vec::new(),
            realtime,
            controllers,
            system,
            audio,
            runtime,
        };
        report.issues = assess(&report);
        report.level = report.issues.iter().map(|i| i.level).max().unwrap_or(Level::Ok);
        report
    }
}

fn iface_delta(a: &IfaceCounters, b: &IfaceCounters) -> IfaceCounters {
    let d = |x: u64, y: u64| y.saturating_sub(x);
    IfaceCounters {
        rx_packets: d(a.rx_packets, b.rx_packets),
        rx_errs: d(a.rx_errs, b.rx_errs),
        rx_drop: d(a.rx_drop, b.rx_drop),
        tx_packets: d(a.tx_packets, b.tx_packets),
        tx_errs: d(a.tx_errs, b.tx_errs),
        tx_drop: d(a.tx_drop, b.tx_drop),
        wifi_link: b.wifi_link,
        wifi_level_dbm: b.wifi_level_dbm,
        wifi_discarded: match (a.wifi_discarded, b.wifi_discarded) {
            (Some(x), Some(y)) => Some(y.saturating_sub(x)),
            _ => None,
        },
    }
}

fn page_size() -> u64 {
    // SAFETY: sysconf only reads a constant of the running system.
    let v = unsafe { libc::sysconf(libc::_SC_PAGESIZE) };
    if v > 0 { v as u64 } else { 4096 }
}

// ---- Verdict ---------------------------------------------------------------------------------

/// Thresholds of [`assess`] (documented in docs/DIAGNOSTICS.md).
pub mod limits {
    /// Realtime fps below this share of the target: warn; below `FPS_BAD`: bad.
    pub const FPS_WARN: f32 = 0.9;
    pub const FPS_BAD: f32 = 0.75;
    /// Late frames (interval > 1.5 x target) above this share of the window's frames: warn /
    /// bad. A single late frame now and then is normal on a busy Pi.
    pub const OVERRUN_WARN_SHARE: f32 = 0.01;
    pub const OVERRUN_BAD_SHARE: f32 = 0.05;
    /// A controller's share of the loop's frames is judged once the loop produced this many
    /// in the window.
    pub const SHARE_MIN_FRAMES: u64 = 50;
    /// Render time p99 above this share of the frame period: the renderer itself is too slow.
    pub const RENDER_SHARE_BAD: f32 = 0.5;
    /// `send()` p99 above this (ms): sends block.
    pub const SEND_MS_WARN: f32 = 5.0;
    /// WLED info poll round trip (ms).
    pub const POLL_MS_WARN: f32 = 200.0;
    pub const POLL_MS_BAD: f32 = 1000.0;
    /// Controller Wi-Fi signal (dBm) below this: weak.
    pub const RSSI_WARN: i64 = -75;
    /// SoC temperature (°C). Raspberry Pis throttle from 80 (85 hard).
    pub const TEMP_WARN: f32 = 70.0;
    pub const TEMP_BAD: f32 = 80.0;
    /// Busiest core (%): the realtime loop shares a core with everything else.
    pub const CORE_PCT_WARN: f32 = 90.0;
    pub const MEM_MB_WARN: f32 = 50.0;
    /// Delivered audio rate below this share of nominal: samples go missing.
    pub const AUDIO_RATE_WARN: f32 = 0.95;
    /// Longest gap between two audio callbacks (ms).
    pub const AUDIO_GAP_MS_WARN: f32 = 200.0;
    /// Async runtime wake-up lateness (ms): p99 above warn, max above bad.
    pub const LAG_P99_MS_WARN: f32 = 20.0;
    pub const LAG_MAX_MS_BAD: f32 = 250.0;
}

/// The problems a report shows, worst first.
pub fn assess(r: &Report) -> Vec<Issue> {
    use limits::*;
    let mut out = Vec::new();
    let mut add = |level, area, key: String, text: String| out.push(Issue { level, area, key, text });
    let rt = &r.realtime;

    // The realtime LED loop (only while SHOUT / FIGHT stream frames).
    if rt.running && rt.window_sec >= 5.0 && rt.target_fps > 0.0 {
        let share = rt.fps / rt.target_fps;
        if share < FPS_WARN {
            let level = if share < FPS_BAD { Level::Bad } else { Level::Warn };
            add(level, Area::Render, "loop.fps".into(), format!("LED loop runs at {:.1} fps (target {:.0})", rt.fps, rt.target_fps));
        }
        let late_share = rt.overruns_window as f32 / (rt.fps * rt.window_sec).max(1.0);
        if late_share > OVERRUN_WARN_SHARE {
            let level = if late_share > OVERRUN_BAD_SHARE { Level::Bad } else { Level::Warn };
            let max = rt.interval.map_or(0.0, |i| i.max_ms);
            add(level, Area::Render, "loop.overruns".into(), format!("{} late LED frames in {:.0} s (longest gap {:.0} ms)", rt.overruns_window, rt.window_sec, max));
        }
        if rt.dt_capped_window > 0 {
            add(Level::Bad, Area::Render, "loop.freeze".into(), format!("LEDs froze {} time(s) for {} ms or more", rt.dt_capped_window, timing::DT_CAP.as_millis()));
        }
        if let Some(render) = rt.render {
            if render.p99_ms > rt.target_interval_ms * RENDER_SHARE_BAD {
                add(Level::Bad, Area::Render, "loop.render".into(), format!("rendering takes {:.1} ms of the {:.0} ms frame (p99)", render.p99_ms, rt.target_interval_ms));
            }
        }
        if let Some(send) = rt.send {
            if send.p99_ms > SEND_MS_WARN {
                add(Level::Warn, Area::Network, "loop.send".into(), format!("UDP send() blocks {:.1} ms per frame (p99)", send.p99_ms));
            }
        }
    }

    for c in &r.controllers {
        let id = &c.ip;
        if let Some(n) = c.send_errors_window.filter(|n| *n > 0) {
            let last = c.last_error.as_deref().unwrap_or("?");
            add(Level::Bad, Area::Network, format!("wled.{id}.send_errors"), format!("WLED {id}: {n} UDP send errors ({last})"));
        }
        if let Some(n) = c.would_block_window.filter(|n| *n > 0) {
            add(Level::Warn, Area::Network, format!("wled.{id}.would_block"), format!("WLED {id}: {n} frames dropped, socket buffer full"));
        }
        // Judged against the loop's own frames in the same window, so a scene that started
        // inside the window or a fast `udp_fps` does not matter; controllers no frame was
        // meant for (no realtime socket) have no share.
        if let (true, Some(share)) = (rt.running && rt.window_sec >= 5.0, c.sent_share) {
            if share < FPS_WARN {
                add(Level::Warn, Area::Network, format!("wled.{id}.fps"), format!("WLED {id}: only {:.0} % of the LED frames go out", share * 100.0));
            }
        }
        if let Some(n) = c.polls_failed_window.filter(|n| *n > 0) {
            add(Level::Warn, Area::Network, format!("wled.{id}.polls"), format!("WLED {id}: {n} health poll(s) failed"));
        }
        if let Some(ms) = c.poll_ms_max.filter(|ms| *ms > POLL_MS_WARN) {
            let level = if ms > POLL_MS_BAD { Level::Bad } else { Level::Warn };
            add(level, Area::Network, format!("wled.{id}.latency"), format!("WLED {id}: HTTP round trip up to {ms:.0} ms"));
        }
        if let Some(rssi) = c.wifi_rssi.filter(|v| *v < RSSI_WARN) {
            add(Level::Warn, Area::Network, format!("wled.{id}.rssi"), format!("WLED {id}: weak Wi-Fi at the controller ({rssi} dBm)"));
        }
        if c.reboots > 0 {
            add(Level::Warn, Area::Network, format!("wled.{id}.reboots"), format!("WLED {id} restarted {} time(s) (power supply?)", c.reboots));
        }
    }

    if let Some(s) = &r.system {
        if let Some(t) = s.throttled {
            // "Since boot" flags are history (the Pi card and the log line show them), not a
            // standing problem: only "now" flags count.
            if t.under_voltage_now {
                add(Level::Bad, Area::Pi, "pi.undervoltage".into(), "Pi under-voltage now: the power supply sags".into());
            }
            if t.throttled_now || t.freq_capped_now || t.soft_temp_limit_now {
                add(Level::Bad, Area::Pi, "pi.throttled".into(), format!("Pi CPU throttled now (flags 0x{:x})", t.raw));
            }
        }
        if let Some(temp) = s.temp_c.filter(|t| *t >= TEMP_WARN) {
            let level = if temp >= TEMP_BAD { Level::Bad } else { Level::Warn };
            add(level, Area::Pi, "pi.temp".into(), format!("CPU at {temp:.0} °C"));
        }
        if let (Some(load), true) = (s.load, s.cpus > 0) {
            if load[0] > s.cpus as f32 {
                add(Level::Warn, Area::Pi, "pi.load".into(), format!("load {:.2} on {} cores", load[0], s.cpus));
            }
        }
        if let Some(p) = s.busiest_core_pct.filter(|p| *p > CORE_PCT_WARN) {
            add(Level::Warn, Area::Pi, "pi.core".into(), format!("one CPU core is {p:.0}% busy"));
        }
        if let Some(mb) = s.mem_available_mb.filter(|mb| *mb < MEM_MB_WARN) {
            add(Level::Warn, Area::Pi, "pi.mem".into(), format!("only {mb:.0} MB memory available"));
        }
        // `/proc/net/snmp` counts every program's UDP sockets. It points at the LEDs only when
        // their own sends also hit a full buffer.
        if let Some(n) = s.udp_sndbuf_errors_window.filter(|n| *n > 0) {
            if r.controllers.iter().any(|c| c.would_block_window.is_some_and(|b| b > 0)) {
                add(Level::Bad, Area::Network, "net.sndbuf".into(), format!("kernel dropped {n} UDP packets (send buffer full, LED sends too)"));
            } else {
                add(Level::Warn, Area::Network, "net.sndbuf".into(), format!("kernel dropped {n} UDP packets system-wide (send buffer full; not the LED sends)"));
            }
        }
        // Only interfaces the LED frames or the default route use: a VPN, container or loopback
        // interface's errors say nothing about the station.
        let used = |name: &str| {
            !ignored_iface(name) && (s.default_iface.as_deref() == Some(name) || r.controllers.iter().any(|c| c.iface.as_deref() == Some(name)))
        };
        for i in s.interfaces.iter().filter(|i| used(&i.name)) {
            let Some(w) = &i.window else { continue };
            let n = w.rx_errs + w.tx_errs + w.tx_drop;
            if n > 0 {
                add(
                    Level::Warn,
                    Area::Network,
                    format!("net.{}.errors", i.name),
                    format!("{}: {} rx errors, {} tx errors, {} tx drops in {:.0} s", i.name, w.rx_errs, w.tx_errs, w.tx_drop, r.window_sec),
                );
            }
        }
    }

    let a = &r.audio;
    if let Some(n) = a.stream_errors_window.filter(|n| *n > 0) {
        add(Level::Warn, Area::Audio, "audio.errors".into(), format!("{n} audio input errors ({})", a.last_error.as_deref().unwrap_or("?")));
    }
    if let (Some(rate), true) = (a.capture_rate, a.nominal_rate > 0) {
        if rate < a.nominal_rate as f32 * AUDIO_RATE_WARN {
            add(Level::Warn, Area::Audio, "audio.rate".into(), format!("microphone delivers {rate:.0} of {} samples/s", a.nominal_rate));
        }
    }
    if let Some(n) = a.busy_drops_window.filter(|n| *n > 0) {
        add(Level::Warn, Area::Audio, "audio.busy".into(), format!("{n} audio blocks skipped (front-end busy)"));
    }
    if let Some(gap) = a.max_gap_ms.filter(|g| *g > AUDIO_GAP_MS_WARN) {
        add(Level::Warn, Area::Audio, "audio.gap".into(), format!("audio callbacks stalled up to {gap:.0} ms"));
    }
    if let Some(n) = a.ingest_queue_drops_window.filter(|n| *n > 0) {
        add(Level::Warn, Area::Audio, "audio.ingest_drops".into(), format!("{n} station datagrams dropped (ingest queue full, consumer stalled)"));
    }
    if let Some(n) = a.ingest_stale_drops_window.filter(|n| *n > 0) {
        add(Level::Warn, Area::Audio, "audio.ingest_stale".into(), format!("{n} station audio chunks discarded as stale"));
    }
    if let Some(n) = a.music_output_errors_window.filter(|n| *n > 0) {
        add(Level::Warn, Area::Audio, "audio.music".into(), format!("{n} music output stream errors"));
    }

    if let Some(l) = r.runtime.lateness {
        if l.max_ms > LAG_MAX_MS_BAD {
            add(Level::Bad, Area::Runtime, "rt.lag".into(), format!("brain stalled: a {} ms timer fired {:.0} ms late", timing::LAG_PROBE_PERIOD.as_millis(), l.max_ms));
        } else if l.p99_ms > LAG_P99_MS_WARN {
            add(Level::Warn, Area::Runtime, "rt.lag".into(), format!("brain timers fire {:.0} ms late (p99)", l.p99_ms));
        }
    }
    if let Some(n) = r.runtime.bus_skipped_window.filter(|n| *n > 0) {
        let worst = r.runtime.bus_lag_by_subscriber.first().map(|l| l.name.as_str()).unwrap_or("?");
        let control = r.runtime.bus_control_skipped_window.unwrap_or(0);
        if control > 0 {
            add(Level::Warn, Area::Runtime, "rt.bus".into(), format!("event bus: {control} game events skipped by a slow consumer (worst: {worst}); it may be out of sync"));
        } else {
            add(Level::Warn, Area::Runtime, "rt.bus".into(), format!("event bus: {n} telemetry events skipped by slow consumers (worst: {worst})"));
        }
    }

    out.sort_by(|a, b| b.level.cmp(&a.level));
    out
}

/// Virtual interfaces whose errors never point at the station: loopback, Tailscale, container
/// links.
fn ignored_iface(name: &str) -> bool {
    name == "lo" || ["tailscale", "veth", "docker", "br-"].iter().any(|p| name.starts_with(p))
}

fn area_name(a: Area) -> &'static str {
    match a {
        Area::Network => "network",
        Area::Pi => "pi",
        Area::Render => "render",
        Area::Audio => "audio",
        Area::Runtime => "runtime",
    }
}

// ---- Log line --------------------------------------------------------------------------------

fn opt<T>(v: Option<T>, f: impl Fn(T) -> String) -> String {
    v.map(f).unwrap_or_else(|| "-".into())
}

/// The periodic one-line summary: `diag OK | leds ... | wled ... | pi ... | net ... | audio ... | rt ...`.
/// Window counts are prefixed `+` (new in the last 30 s).
pub fn summary_line(r: &Report) -> String {
    let lvl = match r.level {
        Level::Ok => "OK",
        Level::Warn => "WARN",
        Level::Bad => "BAD",
    };
    let rt = &r.realtime;
    let leds = if rt.running {
        format!(
            "leds {} {:.1}/{:.0}fps int p50 {} p99 {} max {} ms render p99 {} ms late +{} frozen +{}",
            rt.state.as_deref().unwrap_or("?"),
            rt.fps,
            rt.target_fps,
            opt(rt.interval, |s| format!("{:.0}", s.p50_ms)),
            opt(rt.interval, |s| format!("{:.0}", s.p99_ms)),
            opt(rt.interval, |s| format!("{:.0}", s.max_ms)),
            opt(rt.render, |s| format!("{:.2}", s.p99_ms)),
            rt.overruns_window,
            rt.dt_capped_window,
        )
    } else {
        format!("leds idle (frames {} late {} frozen {})", rt.frames_total, rt.overruns_total, rt.dt_capped_total)
    };
    let wled: Vec<String> = r
        .controllers
        .iter()
        .map(|c| {
            format!(
                "{}[{}{}] {}fps err +{} blk +{} poll {}ms rssi {}{}",
                c.ip,
                c.iface.as_deref().unwrap_or("?"),
                c.gateway.as_deref().map(|g| format!(" via {g}")).unwrap_or_default(),
                opt(c.fps, |f| format!("{f:.0}")),
                opt(c.send_errors_window, |n| n.to_string()),
                opt(c.would_block_window, |n| n.to_string()),
                opt(c.poll_ms, |ms| format!("{ms:.0}")),
                opt(c.wifi_rssi, |v| v.to_string()),
                if c.reboots > 0 { format!(" reboots {}", c.reboots) } else { String::new() },
            )
        })
        .collect();
    let (pi, net) = match &r.system {
        Some(s) => {
            let pi = format!(
                "pi load {} cpu {}% core {}% brain {}% {}C thr {} mem {}MB",
                opt(s.load, |l| format!("{:.2}", l[0])),
                opt(s.cpu_pct, |v| format!("{v:.0}")),
                opt(s.busiest_core_pct, |v| format!("{v:.0}")),
                opt(s.brain_cpu_pct, |v| format!("{v:.0}")),
                opt(s.temp_c, |v| format!("{v:.1}")),
                opt(s.throttled, |t| format!("0x{:x}", t.raw)),
                opt(s.mem_available_mb, |v| format!("{v:.0}")),
            );
            let ifs: Vec<String> = s
                .interfaces
                .iter()
                .map(|i| match &i.window {
                    Some(w) => format!(
                        "{} rxerr +{} rxdrop +{} txerr +{} txdrop +{}{}",
                        i.name,
                        w.rx_errs,
                        w.rx_drop,
                        w.tx_errs,
                        w.tx_drop,
                        i.totals.wifi_level_dbm.map(|v| format!(" sig {v:.0}dBm")).unwrap_or_default()
                    ),
                    None => i.name.clone(),
                })
                .collect();
            let net = format!("net {} udp sndbuf +{}", if ifs.is_empty() { "-".into() } else { ifs.join(", ") }, opt(s.udp_sndbuf_errors_window, |n| n.to_string()));
            (pi, net)
        }
        None => ("pi -".into(), "net -".into()),
    };
    let a = &r.audio;
    let audio = if a.active {
        format!(
            "audio {}/{}Hz gap {}ms err +{} busy +{}",
            opt(a.capture_rate, |v| format!("{v:.0}")),
            a.nominal_rate,
            opt(a.max_gap_ms, |v| format!("{v:.0}")),
            opt(a.stream_errors_window, |n| n.to_string()),
            opt(a.busy_drops_window, |n| n.to_string()),
        )
    } else {
        format!("audio idle (err {})", a.stream_errors_total)
    };
    let rtl = format!(
        "rt lag p99 {} max {} ms bus skip +{}",
        opt(r.runtime.lateness, |l| format!("{:.0}", l.p99_ms)),
        opt(r.runtime.lateness, |l| format!("{:.0}", l.max_ms)),
        opt(r.runtime.bus_skipped_window, |n| n.to_string()),
    );
    let mut parts = vec![format!("diag {lvl}"), leds];
    parts.push(if wled.is_empty() { "wled none".into() } else { format!("wled {}", wled.join(", ")) });
    parts.extend([pi, net, audio, rtl]);
    if !r.issues.is_empty() {
        parts.push(format!("issues: {}", r.issues.iter().map(|i| i.text.as_str()).collect::<Vec<_>>().join("; ")));
    }
    parts.join(" | ")
}

#[cfg(test)]
mod tests;
