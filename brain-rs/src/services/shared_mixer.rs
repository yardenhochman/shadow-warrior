//! One rodio output stream for the whole process, shared by music, sound cues and the
//! heartbeat, and kept alive across stream errors (PipeWire restart, Bluetooth sink
//! reconnect, device unplug).
//!
//! A single supervisor thread owns the `DeviceSink` (cpal streams are not `Send`, so it never
//! leaves that thread). It opens the output, publishes the `Mixer`, and parks until the stream's
//! error callback reports a failure for the current generation. It then drops the dead sink
//! (which stops its cpal stream, so nothing is leaked per reopen), waits an exponential backoff
//! and opens again. Opens run only on that thread, never on an async worker, and the state lock
//! is never held across an open, so users never block each other or the game loop.
//!
//! Callers on async/real-time paths use [`try_mixer`], which returns immediately (an error while
//! the output is down; the cue or beat is dropped). [`mixer`] waits, bounded, for the next open
//! attempt and is for `spawn_blocking` callers (music start). Only one output exists at a time;
//! a reopen replaces it. What the audio backend forces: the supervisor thread lives for the
//! process, and a backend that hangs inside the stream drop delays the next open.
//!
//! Players already connected to a dead mixer stay silent; users call `try_mixer` per cue/beat,
//! so new sounds use the new mixer. A music track playing during the outage is not resumed.

use std::any::Any;
use std::sync::{Arc, Condvar, Mutex, MutexGuard, OnceLock};
use std::time::{Duration, Instant};

use anyhow::{anyhow, Context, Result};
use rodio::mixer::Mixer;
use tracing::{info, warn};

/// What a successful open yields: the shareable handle plus a guard that keeps the output alive
/// and is dropped (on the supervisor thread) when the output is replaced.
pub struct Opened<T> {
    pub value: T,
    pub guard: Box<dyn Any>,
}

type Opener<T> = dyn Fn(u64) -> Result<Opened<T>> + Send + Sync;

#[derive(Clone, Copy, Debug)]
pub struct Backoff {
    pub initial: Duration,
    pub max: Duration,
    /// An output that lived this long counts as healthy: the next failure restarts at `initial`.
    pub stable: Duration,
}

impl Backoff {
    const DEFAULT: Backoff =
        Backoff { initial: Duration::from_millis(500), max: Duration::from_secs(30), stable: Duration::from_secs(60) };

    fn delay(&self, failures: u32) -> Duration {
        self.initial.saturating_mul(1u32 << failures.min(16)).min(self.max)
    }
}

struct State<T> {
    value: Option<T>,
    generation: u64,
    /// The current output's stream reported an error.
    broken: bool,
    /// Finished open attempts (success or failure); lets a waiter see "one more attempt ran".
    attempts: u64,
    last_error: Option<String>,
}

struct Inner<T> {
    state: Mutex<State<T>>,
    cv: Condvar,
    opener: Box<Opener<T>>,
    backoff: Backoff,
    started: Mutex<bool>,
}

/// Handle to the supervised output. Cheap to clone.
pub struct Hub<T: Clone + Send + 'static>(Arc<Inner<T>>);

fn lock<S>(m: &Mutex<S>) -> MutexGuard<'_, S> {
    m.lock().unwrap_or_else(|p| p.into_inner())
}

impl<T: Clone + Send + 'static> Hub<T> {
    pub fn new(backoff: Backoff, opener: impl Fn(u64) -> Result<Opened<T>> + Send + Sync + 'static) -> Self {
        Self(Arc::new(Inner {
            state: Mutex::new(State { value: None, generation: 0, broken: false, attempts: 0, last_error: None }),
            cv: Condvar::new(),
            opener: Box::new(opener),
            backoff,
            started: Mutex::new(false),
        }))
    }

    fn ensure_started(&self) {
        let mut started = lock(&self.0.started);
        if !*started {
            let inner = self.0.clone();
            match std::thread::Builder::new().name("audio-output".into()).spawn(move || supervise(inner)) {
                Ok(_) => *started = true,
                Err(e) => warn!("cannot start the audio output thread: {e}"),
            }
        }
    }

    /// The current output without waiting; `None` while it is (re)opening.
    pub fn try_get(&self) -> Option<T> {
        self.ensure_started();
        lock(&self.0.state).value.clone()
    }

    /// The current output, waiting up to `timeout` for the next open attempt if there is none.
    pub fn get(&self, timeout: Duration) -> Result<T> {
        self.ensure_started();
        let deadline = Instant::now() + timeout;
        let mut st = lock(&self.0.state);
        let seen = st.attempts;
        loop {
            if let Some(v) = st.value.as_ref() {
                return Ok(v.clone());
            }
            if st.attempts != seen {
                return Err(anyhow!("{}", st.last_error.clone().unwrap_or_else(|| "audio output unavailable".into())));
            }
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                return Err(anyhow!("audio output not ready"));
            }
            st = self.0.cv.wait_timeout(st, left).unwrap_or_else(|p| p.into_inner()).0;
        }
    }

    /// Whether an output is open right now.
    pub fn is_open(&self) -> bool {
        lock(&self.0.state).value.is_some()
    }

    /// Treat the current output as failed (its audio server restarted without any stream error):
    /// the supervisor drops it and opens a new one. No-op while none is open.
    pub fn report_current_failure(&self) {
        let generation = lock(&self.0.state).generation;
        self.report_error(generation);
    }

    /// A stream error from generation `generation`. Stale generations and repeats are ignored,
    /// so an error flood costs one lock each and triggers exactly one reopen.
    pub fn report_error(&self, generation: u64) {
        let mut st = lock(&self.0.state);
        if st.generation == generation && st.value.is_some() && !st.broken {
            st.broken = true;
            self.0.cv.notify_all();
        }
    }
}

fn supervise<T: Clone + Send + 'static>(inner: Arc<Inner<T>>) {
    let mut failures: u32 = 0;
    let mut generation: u64 = 0;
    loop {
        generation += 1;
        match (inner.opener)(generation) {
            Ok(opened) => {
                {
                    let mut st = lock(&inner.state);
                    st.value = Some(opened.value);
                    st.generation = generation;
                    st.broken = false;
                    st.attempts += 1;
                    st.last_error = None;
                    inner.cv.notify_all();
                }
                let up = Instant::now();
                {
                    let mut st = lock(&inner.state);
                    while !st.broken {
                        st = inner.cv.wait(st).unwrap_or_else(|p| p.into_inner());
                    }
                    st.value = None;
                }
                warn!("audio output stream failed; reopening");
                drop(opened.guard);
                failures = if up.elapsed() >= inner.backoff.stable { 0 } else { failures + 1 };
                // A healthy stream that died reopens after `initial`; a flapping one backs off.
                std::thread::sleep(inner.backoff.delay(failures.saturating_sub(1)));
            }
            Err(e) => {
                {
                    let mut st = lock(&inner.state);
                    st.attempts += 1;
                    st.last_error = Some(format!("{e:#}"));
                    inner.cv.notify_all();
                }
                if failures < 3 || failures.is_power_of_two() {
                    warn!("cannot open audio output (attempt {}): {e:#}", failures + 1);
                }
                std::thread::sleep(inner.backoff.delay(failures));
                failures += 1;
            }
        }
    }
}

static HUB: OnceLock<Hub<Mixer>> = OnceLock::new();

fn hub() -> &'static Hub<Mixer> {
    HUB.get_or_init(|| {
        Hub::new(Backoff::DEFAULT, |generation| {
            let mut sink = rodio::DeviceSinkBuilder::from_default_device()
                .and_then(|b| {
                    b.with_error_callback(move |err: rodio::cpal::StreamError| {
                        super::music_manager::log_output_stream_error(err);
                        hub().report_error(generation);
                    })
                    .open_sink_or_fallback()
                })
                .context("Failed to create audio output")?;
            sink.log_on_drop(false);
            let value = sink.mixer().clone();
            info!("audio output opened (generation {generation})");
            Ok(Opened { value, guard: Box::new(sink) })
        })
    })
}

/// The audio server restarted: reopen the output against the new daemon. The streams of the old
/// one deliver nothing and report no error. No-op if no output was ever opened.
pub fn reopen_output() {
    if let Some(h) = HUB.get() {
        h.report_current_failure();
    }
}

/// False only when an output was opened before and none is open now (reopen failing or pending).
pub fn output_is_open() -> bool {
    HUB.get().map_or(true, |h| h.is_open())
}

/// The process-wide mixer without waiting; an error while the output is (re)opening.
pub fn try_mixer() -> Result<Mixer> {
    hub().try_get().ok_or_else(|| anyhow!("audio output not available (opening or reopening)"))
}

/// The process-wide mixer, waiting (bounded) for an open attempt. Call from `spawn_blocking`.
pub fn mixer() -> Result<Mixer> {
    hub().get(Duration::from_secs(15))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    const B: Backoff =
        Backoff { initial: Duration::from_millis(40), max: Duration::from_millis(320), stable: Duration::from_secs(60) };

    /// Opener that records open times and drops of its guards; fails the first `fail` opens.
    struct Fake {
        opens: Mutex<Vec<Instant>>,
        drops: Arc<AtomicUsize>,
    }
    struct Guard(Arc<AtomicUsize>);
    impl Drop for Guard {
        fn drop(&mut self) {
            self.0.fetch_add(1, Ordering::SeqCst);
        }
    }
    fn fake(fail: usize) -> (Hub<u64>, Arc<Fake>) {
        let f = Arc::new(Fake { opens: Mutex::new(vec![]), drops: Arc::new(AtomicUsize::new(0)) });
        let f2 = f.clone();
        let hub = Hub::new(B, move |generation| {
            let n = {
                let mut o = f2.opens.lock().unwrap();
                o.push(Instant::now());
                o.len()
            };
            if n <= fail {
                anyhow::bail!("no device");
            }
            Ok(Opened { value: generation, guard: Box::new(Guard(f2.drops.clone())) })
        });
        (hub, f)
    }
    fn wait_for(mut cond: impl FnMut() -> bool) {
        let end = Instant::now() + Duration::from_secs(5);
        while !cond() {
            assert!(Instant::now() < end, "timed out");
            std::thread::sleep(Duration::from_millis(5));
        }
    }

    #[test]
    fn opens_once_across_calls() {
        let (hub, f) = fake(0);
        assert_eq!(hub.get(Duration::from_secs(5)).unwrap(), 1);
        for _ in 0..5 {
            assert_eq!(hub.try_get(), Some(1));
        }
        assert_eq!(f.opens.lock().unwrap().len(), 1);
    }

    #[test]
    fn failed_open_is_retried_in_background() {
        let (hub, f) = fake(2);
        assert!(hub.get(Duration::from_secs(5)).is_err());
        wait_for(|| hub.try_get().is_some());
        assert_eq!(f.opens.lock().unwrap().len(), 3);
    }

    #[test]
    fn stream_error_triggers_one_reopen_and_drops_the_old_output() {
        let (hub, f) = fake(0);
        assert_eq!(hub.get(Duration::from_secs(5)).unwrap(), 1);
        // A flood of errors, plus a stale generation: one reopen only.
        for _ in 0..1000 {
            hub.report_error(1);
        }
        hub.report_error(99);
        wait_for(|| hub.try_get() == Some(2));
        hub.report_error(1); // stale now
        std::thread::sleep(Duration::from_millis(150));
        assert_eq!(hub.try_get(), Some(2));
        assert_eq!(f.opens.lock().unwrap().len(), 2);
        assert_eq!(f.drops.load(Ordering::SeqCst), 1);
    }

    /// An audio server restart raises no stream error: `report_current_failure` stands in for it.
    #[test]
    fn a_server_restart_reopens_the_current_output_once() {
        let (hub, f) = fake(0);
        assert_eq!(hub.get(Duration::from_secs(5)).unwrap(), 1);
        assert!(hub.is_open());
        hub.report_current_failure();
        hub.report_current_failure();
        wait_for(|| hub.try_get() == Some(2));
        assert_eq!(f.drops.load(Ordering::SeqCst), 1, "the old output is dropped");
        std::thread::sleep(Duration::from_millis(100));
        assert_eq!(f.opens.lock().unwrap().len(), 2, "one reopen for two reports");
        // Nothing open (down or still opening): no-op, no panic.
        let (idle, _) = fake(0);
        idle.report_current_failure();
    }

    #[test]
    fn repeated_errors_back_off() {
        let (hub, f) = fake(0);
        hub.get(Duration::from_secs(5)).unwrap();
        for g in 1..=3u64 {
            wait_for(|| hub.try_get() == Some(g));
            hub.report_error(g);
        }
        wait_for(|| hub.try_get() == Some(4));
        let t = f.opens.lock().unwrap().clone();
        let gap = |i: usize| t[i + 1] - t[i];
        assert!(gap(0) >= B.initial, "{:?}", gap(0));
        assert!(gap(1) >= B.initial * 2 - Duration::from_millis(5), "{:?}", gap(1));
        assert!(gap(2) >= B.initial * 4 - Duration::from_millis(5), "{:?}", gap(2));
    }

    #[test]
    fn users_never_block_while_the_device_is_opening() {
        let gate = Arc::new((Mutex::new(false), Condvar::new()));
        let g2 = gate.clone();
        let hub = Hub::new(B, move |generation| {
            let (m, cv) = &*g2;
            let mut open = m.lock().unwrap();
            while !*open {
                open = cv.wait(open).unwrap();
            }
            Ok(Opened { value: generation, guard: Box::new(()) })
        });
        let start = Instant::now();
        for _ in 0..100 {
            assert_eq!(hub.try_get(), None);
            hub.report_error(1);
        }
        assert!(start.elapsed() < Duration::from_millis(500));
        assert!(hub.get(Duration::from_millis(50)).is_err());
        *gate.0.lock().unwrap() = true;
        gate.1.notify_all();
        assert_eq!(hub.get(Duration::from_secs(5)).unwrap(), 1);
    }
}
