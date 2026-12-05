//! Rolling timing windows: the realtime LED loop's frame intervals and the async runtime's
//! wake-up lateness. Fixed-size rings, one uncontended lock per record; percentiles are only
//! computed when a report is built.
use serde::Serialize;
use std::sync::Mutex;
use std::time::{Duration, Instant};

/// Smallest ring (samples). The lag probe's ring holds ~200 s at its 5 Hz.
const RING: usize = 1024;
/// The realtime loop's ring holds at least this much time at the loop's own rate
/// (`wled.udp_fps` is a tunable; reports ask for the last 30 s).
const LOOP_KEEP: Duration = Duration::from_secs(40);

/// Interval longer than this many target periods counts as an overrun (a missed tick).
pub const OVERRUN_FACTOR: f32 = 1.5;
/// The realtime loop caps a frame's `dt` here so a stall does not make animations jump
/// (`wled_manager`, realtime task). A capped frame means the LEDs visibly froze.
pub const DT_CAP: Duration = Duration::from_millis(250);

/// p50 / p99 / max of one quantity over the window, in milliseconds.
#[derive(Debug, Clone, Copy, Default, Serialize, PartialEq)]
pub struct Spread {
    pub p50_ms: f32,
    pub p99_ms: f32,
    pub max_ms: f32,
}

fn spread(mut v: Vec<u32>) -> Option<Spread> {
    if v.is_empty() {
        return None;
    }
    v.sort_unstable();
    let at = |q: f32| v[(((v.len() - 1) as f32) * q).round() as usize] as f32 / 1000.0;
    Some(Spread { p50_ms: at(0.5), p99_ms: at(0.99), max_ms: *v.last().unwrap() as f32 / 1000.0 })
}

fn us(d: Duration) -> u32 {
    d.as_micros().min(u32::MAX as u128) as u32
}

/// One realtime frame: when it ran, the interval since the previous frame, the time spent
/// rendering every controller's pixels and the time spent in `send()`.
#[derive(Clone, Copy)]
struct Frame {
    at: Instant,
    interval_us: u32,
    render_us: u32,
    send_us: u32,
}

#[derive(Default)]
struct LoopInner {
    ring: Vec<Frame>,
    /// Ring size for the current loop rate (set by `start`).
    cap: usize,
    next: usize,
    target_us: u32,
    state: Option<String>,
    running_since: Option<Instant>,
    /// Time from the start of the current scene to its first frame.
    start_latency_us: Option<u64>,
    frames: u64,
    overruns: u64,
    dt_capped: u64,
}

/// Timing of the realtime UDP loop (SHOUT / FIGHT). Written once per frame by the loop.
#[derive(Default)]
pub struct LoopStats {
    inner: Mutex<LoopInner>,
}

/// The loop's timing over the last `window_sec` seconds (plus lifetime totals).
#[derive(Debug, Clone, Default, Serialize, PartialEq)]
pub struct LoopReport {
    /// A realtime scene (SHOUT / FIGHT) is being streamed right now.
    pub running: bool,
    pub state: Option<String>,
    pub target_fps: f32,
    pub target_interval_ms: f32,
    /// Frames per second actually produced in the window (0 when idle).
    pub fps: f32,
    pub window_sec: f32,
    pub interval: Option<Spread>,
    pub render: Option<Spread>,
    pub send: Option<Spread>,
    /// Frames whose interval exceeded 1.5 x target in the window / since start.
    pub overruns_window: u64,
    pub overruns_total: u64,
    /// Frames whose interval hit the 250 ms dt cap (a visible freeze) in the window / since start.
    pub dt_capped_window: u64,
    pub dt_capped_total: u64,
    pub frames_total: u64,
    /// Realtime start to the first frame of the current scene (`None` until it is out). The
    /// state-change-to-start delay is not in here: the event loop starts the scene synchronously.
    pub start_latency_ms: Option<f32>,
}

impl LoopStats {
    /// The loop (re)starts for `state`, ticking every `period`.
    pub fn start(&self, state: &str, period: Duration) {
        self.start_at(Instant::now(), state, period);
    }

    pub(super) fn start_at(&self, at: Instant, state: &str, period: Duration) {
        let mut g = self.inner.lock().unwrap();
        g.target_us = us(period);
        g.state = Some(state.to_string());
        g.running_since = Some(at);
        g.start_latency_us = None;
        // A new scene: the previous scene's frames must not count toward this one's rate.
        g.cap = (LOOP_KEEP.as_micros() / period.max(Duration::from_millis(1)).as_micros()) as usize + 1;
        g.cap = g.cap.max(RING);
        g.ring = Vec::with_capacity(g.cap);
        g.next = 0;
    }

    /// Frames produced since the brain started (every scene).
    pub fn frames_total(&self) -> u64 {
        self.inner.lock().unwrap().frames
    }

    /// The loop stopped (non-realtime state).
    pub fn stop(&self) {
        let mut g = self.inner.lock().unwrap();
        g.state = None;
        g.running_since = None;
    }

    /// One frame went out. `interval` is the real time since the previous frame (`None` for
    /// the first frame after a start).
    pub fn record(&self, interval: Option<Duration>, render: Duration, send: Duration) {
        self.record_at(Instant::now(), interval, render, send);
    }

    pub(super) fn record_at(&self, at: Instant, interval: Option<Duration>, render: Duration, send: Duration) {
        let mut g = self.inner.lock().unwrap();
        g.frames += 1;
        if g.start_latency_us.is_none() {
            if let Some(since) = g.running_since {
                g.start_latency_us = Some(at.saturating_duration_since(since).as_micros() as u64);
            }
        }
        let Some(interval) = interval else { return };
        let f = Frame { at, interval_us: us(interval), render_us: us(render), send_us: us(send) };
        if f.interval_us as f32 > g.target_us as f32 * OVERRUN_FACTOR {
            g.overruns += 1;
        }
        if interval >= DT_CAP {
            g.dt_capped += 1;
        }
        let cap = g.cap.max(RING);
        if g.ring.len() < cap {
            g.ring.push(f);
        } else {
            let i = g.next;
            g.ring[i] = f;
        }
        g.next = (g.next + 1) % cap;
    }

    /// Timing over the last `window`.
    pub fn report(&self, window: Duration) -> LoopReport {
        self.report_at(Instant::now(), window)
    }

    pub(super) fn report_at(&self, now: Instant, window: Duration) -> LoopReport {
        let g = self.inner.lock().unwrap();
        let target_interval_ms = g.target_us as f32 / 1000.0;
        let recent: Vec<Frame> = match g.running_since {
            Some(_) => g.ring.iter().filter(|f| now.saturating_duration_since(f.at) <= window).copied().collect(),
            None => Vec::new(),
        };
        // The window is shorter right after a start.
        let span = g
            .running_since
            .map(|s| now.saturating_duration_since(s).min(window))
            .unwrap_or_default()
            .as_secs_f32();
        let over = g.target_us as f32 * OVERRUN_FACTOR;
        LoopReport {
            running: g.running_since.is_some(),
            state: g.state.clone(),
            target_fps: if g.target_us > 0 { 1e6 / g.target_us as f32 } else { 0.0 },
            target_interval_ms,
            fps: if span >= 1.0 { recent.len() as f32 / span } else { 0.0 },
            window_sec: span,
            interval: spread(recent.iter().map(|f| f.interval_us).collect()),
            render: spread(recent.iter().map(|f| f.render_us).collect()),
            send: spread(recent.iter().map(|f| f.send_us).collect()),
            overruns_window: recent.iter().filter(|f| f.interval_us as f32 > over).count() as u64,
            overruns_total: g.overruns,
            dt_capped_window: recent.iter().filter(|f| f.interval_us >= us(DT_CAP)).count() as u64,
            dt_capped_total: g.dt_capped,
            frames_total: g.frames,
            start_latency_ms: g.start_latency_us.map(|u| u as f32 / 1000.0),
        }
    }
}

/// How late the async runtime wakes a task that asked to sleep a fixed time. A blocked worker
/// thread (a blocking call inside async code, CPU starvation) shows up here first.
pub struct LagProbe {
    ring: Mutex<(Vec<(Instant, u32)>, usize)>,
}

/// Period of the lag probe's sleep.
pub const LAG_PROBE_PERIOD: Duration = Duration::from_millis(200);

#[derive(Debug, Clone, Copy, Default, Serialize, PartialEq)]
pub struct LagReport {
    /// Wake-up lateness over the window (`None` until the probe ran).
    pub lateness: Option<Spread>,
}

impl Default for LagProbe {
    fn default() -> Self {
        Self { ring: Mutex::new((Vec::new(), 0)) }
    }
}

impl LagProbe {
    pub fn record(&self, late: Duration) {
        self.record_at(Instant::now(), late);
    }

    fn record_at(&self, at: Instant, late: Duration) {
        let mut g = self.ring.lock().unwrap();
        let (ring, next) = &mut *g;
        if ring.len() < RING {
            ring.push((at, us(late)));
        } else {
            ring[*next] = (at, us(late));
        }
        *next = (*next + 1) % RING;
    }

    pub fn report(&self, window: Duration) -> LagReport {
        let now = Instant::now();
        let g = self.ring.lock().unwrap();
        LagReport { lateness: spread(g.0.iter().filter(|(at, _)| now.saturating_duration_since(*at) <= window).map(|(_, v)| *v).collect()) }
    }

    /// Sleep `LAG_PROBE_PERIOD` forever, recording how late each wake-up is.
    pub async fn run(self: std::sync::Arc<Self>) {
        loop {
            let t = Instant::now();
            tokio::time::sleep(LAG_PROBE_PERIOD).await;
            self.record(t.elapsed().saturating_sub(LAG_PROBE_PERIOD));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const MS: fn(u64) -> Duration = Duration::from_millis;

    #[test]
    fn steady_loop_reports_target_rate_and_no_overruns() {
        let s = LoopStats::default();
        s.start("SHOUT", MS(33));
        let t0 = s.inner.lock().unwrap().running_since.unwrap();
        s.record_at(t0, None, MS(0), MS(0));
        for i in 1..=300u64 {
            s.record_at(t0 + MS(33 * i), Some(MS(33)), Duration::from_micros(80), Duration::from_micros(20));
        }
        let r = s.report_at(t0 + MS(33 * 300), Duration::from_secs(30));
        assert!(r.running);
        assert_eq!(r.state.as_deref(), Some("SHOUT"));
        assert!((r.fps - 30.3).abs() < 0.5, "fps {}", r.fps);
        assert_eq!(r.overruns_window, 0);
        assert_eq!(r.dt_capped_total, 0);
        assert_eq!(r.frames_total, 301);
        let i = r.interval.unwrap();
        assert_eq!((i.p50_ms, i.p99_ms, i.max_ms), (33.0, 33.0, 33.0));
        assert_eq!(r.render.unwrap().max_ms, 0.08);
    }

    #[test]
    fn stalls_count_as_overruns_and_dt_caps() {
        let s = LoopStats::default();
        s.start("FIGHT", MS(33));
        let t0 = s.inner.lock().unwrap().running_since.unwrap();
        let mut t = t0;
        for i in 0..100u64 {
            let gap = match i {
                50 => 70,  // one missed tick
                80 => 400, // a freeze past the dt cap
                _ => 33,
            };
            t += MS(gap);
            s.record_at(t, Some(MS(gap)), MS(0), MS(0));
        }
        let r = s.report_at(t, Duration::from_secs(30));
        assert_eq!(r.overruns_window, 2);
        assert_eq!(r.overruns_total, 2);
        assert_eq!(r.dt_capped_window, 1);
        let i = r.interval.unwrap();
        assert_eq!(i.max_ms, 400.0);
        assert_eq!(i.p50_ms, 33.0);
    }

    #[test]
    fn stopped_loop_reports_idle_but_keeps_totals() {
        let s = LoopStats::default();
        s.start("SHOUT", MS(33));
        s.record(None, MS(0), MS(0));
        s.record(Some(MS(33)), MS(0), MS(0));
        s.stop();
        let r = s.report(Duration::from_secs(30));
        assert!(!r.running);
        assert_eq!(r.fps, 0.0);
        assert!(r.interval.is_none());
        assert_eq!(r.frames_total, 2);
    }

    #[test]
    fn window_drops_old_samples() {
        let s = LoopStats::default();
        s.start("SHOUT", MS(33));
        let t0 = s.inner.lock().unwrap().running_since.unwrap();
        s.record_at(t0 + MS(10), Some(MS(500)), MS(0), MS(0));
        s.record_at(t0 + MS(40_000), Some(MS(33)), MS(0), MS(0));
        let r = s.report_at(t0 + MS(40_000), Duration::from_secs(30));
        assert_eq!(r.interval.unwrap().max_ms, 33.0, "the old stall left the window");
        assert_eq!(r.dt_capped_total, 1);
    }

    /// SHOUT then FIGHT within the window: SHOUT's frames must not count toward FIGHT's rate.
    #[test]
    fn restart_clears_the_previous_scenes_frames() {
        let s = LoopStats::default();
        let t0 = Instant::now();
        s.start_at(t0, "SHOUT", MS(33));
        for i in 1..=300u64 {
            s.record_at(t0 + MS(33 * i), Some(MS(33)), MS(0), MS(0));
        }
        let t1 = t0 + MS(33 * 300);
        s.start_at(t1, "FIGHT", MS(33));
        for i in 1..=300u64 {
            s.record_at(t1 + MS(33 * i), Some(MS(33)), MS(0), MS(0));
        }
        let r = s.report_at(t1 + MS(33 * 300), Duration::from_secs(30));
        assert!((r.fps - 30.3).abs() < 0.5, "fps {}", r.fps);
        assert_eq!(r.state.as_deref(), Some("FIGHT"));
        assert_eq!(r.frames_total, 600, "lifetime total keeps both scenes");
    }

    /// `wled.udp_fps` is a tunable: at 60 fps the whole 30 s window must still be in the ring.
    #[test]
    fn fast_loop_keeps_the_whole_window() {
        let s = LoopStats::default();
        let t0 = Instant::now();
        s.start_at(t0, "FIGHT", MS(16));
        for i in 1..=2400u64 {
            s.record_at(t0 + MS(16 * i), Some(MS(16)), MS(0), MS(0));
        }
        let r = s.report_at(t0 + MS(16 * 2400), Duration::from_secs(30));
        assert!((r.fps - r.target_fps).abs() < 0.5, "fps {} target {}", r.fps, r.target_fps);
    }

    #[test]
    fn lag_probe_spread() {
        let p = LagProbe::default();
        for ms in [1u64, 1, 2, 1, 120] {
            p.record(MS(ms));
        }
        let l = p.report(Duration::from_secs(30)).lateness.unwrap();
        assert_eq!(l.p50_ms, 1.0);
        assert_eq!(l.max_ms, 120.0);
    }
}
