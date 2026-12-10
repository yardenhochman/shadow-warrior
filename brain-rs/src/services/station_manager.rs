//! Sensor station link: consumes `station-proto` frames (UDP datagrams and/or USB serial) and
//! turns them into brain events. See docs/STATION.md.
//!
//! The station only reports; every threshold stays in the brain. Radar becomes the `radar`
//! presence source (via `Event::StationRadar`, see `presence.rs`), raw audio goes through the
//! normal front-end + shout detector (`AudioManager::attach_external`), levels and direction
//! are published for the dashboard and are not used for game decisions.
//!
//! [`StationState`] is the pure core (frames in, events and audio out, time passed in);
//! the transports below are thin readers that feed it.

use std::net::SocketAddr;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use station_proto::{
    encode_command, AudioChunk, Chunk, Command, CommandEnvelope, Envelope, Msg, RadarEvent,
    StreamSplitter, MAX_FRAME,
};
use tokio::net::UdpSocket;
use tokio::sync::mpsc::{self, error::TrySendError};
use tracing::{debug, info, warn};

use super::audio_manager::AudioManager;
use super::diagnostics::counters::AudioInputStats;
use crate::config::StationConfig;
use crate::core::{Event, SharedEventBus};

/// UDP port the station listens on for command frames.
pub const STATION_CMD_PORT: u16 = 4211;
/// Raw audio is always 16 kHz stereo i16.
pub const AUDIO_RATE: u32 = 16_000;
/// `StartAudio` must be re-sent well inside `AUDIO_KEEPALIVE_MS` (5 s).
const KEEPALIVE: Duration = Duration::from_secs(1);
/// A gap larger than this (5 s of audio) is a restart of the stream, not loss: no silence fill.
const MAX_FILL_FRAMES: u32 = 5 * AUDIO_RATE;
/// Minimum spacing of published sensor events (radar also publishes immediately on change).
const RADAR_EVERY: Duration = Duration::from_millis(500);
const LEVEL_EVERY: Duration = Duration::from_millis(500);
const DIRECTION_EVERY: Duration = Duration::from_millis(200);
/// Audio queue depth in chunks (10 ms each): 1.28 s. The consumer drains a chunk in well under a millisecond
/// (measured on the Pi: oldest chunk age 35 ms), so the queue only fills when Wi-Fi delivers a stalled burst in
/// one go (200-900 ms of audio at once). It must hold such a burst; 16 dropped 11-67 chunks per 30 s. Staleness
/// is bounded by `MAX_CHUNK_AGE`, not by depth. Beyond the depth the newest chunks are dropped, not waited for.
const AUDIO_QUEUE: usize = 128;
const CONTROL_QUEUE: usize = 256;
/// An audio chunk older than this when the consumer reaches it is not worth scoring: skipped, then silence-filled.
const MAX_CHUNK_AGE: Duration = Duration::from_millis(150);

/// What a transport hands to the state machine.
#[derive(Debug)]
pub enum Input {
    Frame(Box<Envelope>),
    /// Bytes that were neither a valid frame nor log text.
    Bad,
    /// Transport problem (open failed, read error), already de-duplicated by the transport.
    LinkError(String),
}

/// Transport side of the ingest queues. Audio chunks go to a short queue and everything else to a control
/// queue, both with `try_send`: a reader never waits, so a slow consumer costs dropped (counted) audio instead
/// of unbounded latency, and radar/hello/link events are never stuck behind audio.
#[derive(Clone)]
pub struct Ingest {
    audio: mpsc::Sender<(Input, Instant)>,
    control: mpsc::Sender<(Input, Instant)>,
    stats: Arc<AudioInputStats>,
}

pub struct IngestRx {
    audio: mpsc::Receiver<(Input, Instant)>,
    control: mpsc::Receiver<(Input, Instant)>,
}

pub fn ingest_channel(stats: Arc<AudioInputStats>) -> (Ingest, IngestRx) {
    let (audio, arx) = mpsc::channel(AUDIO_QUEUE);
    let (control, crx) = mpsc::channel(CONTROL_QUEUE);
    (Ingest { audio, control, stats }, IngestRx { audio: arx, control: crx })
}

impl Ingest {
    /// Queue `i`. Returns false only when the consumer is gone.
    pub fn send(&self, i: Input) -> bool {
        let is_audio = matches!(&i, Input::Frame(e) if matches!(e.msg, Msg::AudioChunk(_)));
        let q = if is_audio { &self.audio } else { &self.control };
        match q.try_send((i, Instant::now())) {
            Ok(()) => {
                if is_audio {
                    self.stats.ingest_depth(AUDIO_QUEUE - q.capacity());
                }
                true
            }
            Err(TrySendError::Full(_)) => {
                self.stats.ingest_queue_drop();
                true
            }
            Err(TrySendError::Closed(_)) => false,
        }
    }
}

/// What the state machine wants done.
#[derive(Debug)]
pub enum Out {
    Event(Event),
    /// Mono samples, -1..1, at [`AUDIO_RATE`].
    Audio(Vec<f32>),
}

/// Link counters, published as `StationLinkStats`.
#[derive(Debug, Default, Clone, Copy, PartialEq)]
pub struct LinkStats {
    pub frames: u64,
    /// Runs of consecutive missing frames.
    pub seq_gaps: u64,
    /// Frames missing (a frame arriving up to [`SEQ_WINDOW`] late is not missing, see [`SeqWindow`]).
    pub frames_lost: u64,
    pub bad_frames: u64,
    /// Audio frames (samples per channel) replaced by silence.
    pub audio_gap_frames: u64,
}

/// Frames may arrive up to this many sequence numbers late and still count as received.
pub const SEQ_WINDOW: u16 = 128;
/// A forward jump this large (or more) is a station restart, not loss.
const SEQ_RESYNC: u16 = 4096;

/// Loss accounting over the station's 16-bit frame sequence, tolerant of reordering.
///
/// Frames are not handled in arrival order: audio chunks and the other frames go through separate ingest
/// queues and the control queue is read first, so a batched datagram (chunk, direction, chunk, level...)
/// is handled as 101, 103, 100, 102. A forward jump counts its missing frames at once; a frame arriving
/// up to [`SEQ_WINDOW`] late takes its loss back (and closes or splits its run). A number already seen
/// (or far outside the window) means the station restarted: counting starts again at that number.
#[derive(Debug, Clone, Copy)]
struct SeqWindow {
    /// Highest sequence number seen.
    max: u16,
    /// Bit i: frame `max - i` arrived. Positions before the stream started read as arrived.
    seen: u128,
    /// Positions of the window that belong to the stream (the rest is before its first frame).
    history: u16,
}

impl SeqWindow {
    fn new(seq: u16) -> Self {
        Self { max: seq, seen: u128::MAX, history: 1 }
    }

    fn bit(&self, back: u16) -> bool {
        back >= SEQ_WINDOW || self.seen >> back & 1 == 1
    }

    fn on_seq(&mut self, seq: u16, stats: &mut LinkStats) {
        let ahead = seq.wrapping_sub(self.max);
        let back = self.max.wrapping_sub(seq);
        if ahead == 0 {
            // duplicate of the newest frame
        } else if ahead < SEQ_RESYNC {
            if ahead > 1 {
                stats.seq_gaps += 1;
                stats.frames_lost += u64::from(ahead - 1);
            }
            self.seen = if ahead >= SEQ_WINDOW { 0 } else { self.seen << ahead };
            self.seen |= 1;
            self.max = seq;
            self.history = self.history.saturating_add(ahead).min(SEQ_WINDOW);
        } else if back < SEQ_WINDOW && back >= self.history {
            // from before the first frame we saw: the stream started out of order
            self.history = back + 1;
        } else if back < SEQ_WINDOW && !self.bit(back) {
            // a late frame fills its hole
            self.seen |= 1 << back;
            stats.frames_lost = stats.frames_lost.saturating_sub(1);
            match (self.bit(back + 1), self.bit(back - 1)) {
                (true, true) => stats.seq_gaps = stats.seq_gaps.saturating_sub(1), // closed a run
                (false, false) => stats.seq_gaps += 1,                              // split one
                _ => {}
            }
        } else {
            *self = Self::new(seq);
        }
    }
}

/// Pure station link state.
#[derive(Debug, Default)]
pub struct StationState {
    pub stats: LinkStats,
    seq: Option<SeqWindow>,
    next_audio_frame: Option<u32>,
    connected: bool,
    last_frame: Option<Instant>,
    station_id: Option<u32>,
    fw_version: Option<String>,
    /// The station's own name (`Msg::Name`), once it has sent one.
    name: Option<String>,
    last_radar: Option<(Instant, bool)>,
    last_level: Option<Instant>,
    last_direction: Option<Instant>,
    /// Last `NetStats` counters, to log what was dropped since.
    last_net: Option<station_proto::NetStats>,
}

fn due(last: &mut Option<Instant>, now: Instant, every: Duration) -> bool {
    if last.is_none_or(|t| now.duration_since(t) >= every) {
        *last = Some(now);
        true
    } else {
        false
    }
}

/// Radar event as the brain sees it: presence only for target states 1..=3 (4..=6 are
/// background-correction progress on newer firmware), distance of the nearest reported target.
fn radar_event(r: &RadarEvent) -> Event {
    let present = r.present && (1..=3).contains(&r.state);
    let distance_cm = match (r.state & 1 != 0, r.state & 2 != 0) {
        _ if !present => None,
        (true, _) => Some(r.moving_dist_cm),
        (false, true) => Some(r.static_dist_cm),
        _ => None,
    };
    Event::StationRadar {
        present,
        distance_cm,
        moving_energy: r.moving_energy,
        static_energy: r.static_energy,
    }
}

impl StationState {
    pub fn on_bad(&mut self) {
        self.stats.bad_frames += 1;
    }

    /// Like [`Self::on_frame`] for a frame that waited `age` in the ingest queue: an audio chunk older than
    /// [`MAX_CHUNK_AGE`] keeps the link bookkeeping but is not pushed, so the next fresh chunk fills the
    /// skipped span with silence. Returns the outputs and whether a stale chunk was skipped.
    pub fn on_frame_aged(&mut self, env: Envelope, now: Instant, age: Duration) -> (Vec<Out>, bool) {
        if age <= MAX_CHUNK_AGE || !matches!(env.msg, Msg::AudioChunk(_)) {
            return (self.on_frame(env, now), false);
        }
        let (next, gap) = (self.next_audio_frame, self.stats.audio_gap_frames);
        let mut out = self.on_frame(env, now);
        self.next_audio_frame = next;
        self.stats.audio_gap_frames = gap;
        out.retain(|o| !matches!(o, Out::Audio(_)));
        (out, true)
    }

    /// Process one decoded frame received at `now`.
    pub fn on_frame(&mut self, env: Envelope, now: Instant) -> Vec<Out> {
        let mut out = Vec::new();
        self.stats.frames += 1;
        self.last_frame = Some(now);
        match &mut self.seq {
            Some(w) => w.on_seq(env.seq, &mut self.stats),
            None => self.seq = Some(SeqWindow::new(env.seq)),
        }
        let first = !self.connected;
        self.connected = true;
        if first {
            out.push(self.connected_event());
        }
        match env.msg {
            Msg::Hello(h) => {
                self.station_id = Some(h.station_id);
                self.fw_version = Some(h.fw_version.as_str().to_string());
                // Re-published on every (periodic) Hello: cheap, and fills in the name.
                if !first {
                    out.push(self.connected_event());
                }
            }
            Msg::Name(n) => {
                if self.name.as_deref() != Some(n.as_str()) {
                    self.name = Some(n.as_str().to_string());
                    if !first {
                        out.push(self.connected_event());
                    }
                }
            }
            Msg::Radar(r) => {
                let ev = radar_event(&r);
                let present = matches!(ev, Event::StationRadar { present: true, .. });
                let changed = self.last_radar.is_none_or(|(_, p)| p != present);
                if changed {
                    self.last_radar = Some((now, present));
                    out.push(Out::Event(ev));
                } else if let Some((t, _)) = &mut self.last_radar {
                    if now.duration_since(*t) >= RADAR_EVERY {
                        *t = now;
                        out.push(Out::Event(ev));
                    }
                }
            }
            Msg::Audio(l) => {
                if due(&mut self.last_level, now, LEVEL_EVERY) {
                    out.push(Out::Event(Event::StationLevel {
                        rms_dbfs_l: l.rms_dbfs_l,
                        rms_dbfs_r: l.rms_dbfs_r,
                        peak_dbfs: l.peak_dbfs,
                    }));
                }
            }
            Msg::Direction(d) => {
                if due(&mut self.last_direction, now, DIRECTION_EVERY) {
                    out.push(Out::Event(Event::StationDirection {
                        angle_deg: d.angle_deg,
                        confidence: d.confidence,
                        rms_dbfs: d.rms_dbfs,
                    }));
                }
            }
            Msg::AudioChunk(c) => {
                if let Some(a) = self.on_chunk(&c) {
                    out.push(Out::Audio(a));
                }
            }
            Msg::NetStats(n) => {
                // counters are since the station's boot: a smaller value means it rebooted
                let prev = self.last_net.filter(|p| p.udp_dropped <= n.udp_dropped && p.udp_datagrams <= n.udp_datagrams);
                let (dropped, dropped_frames, datagrams, frames) = match prev {
                    Some(p) => (
                        n.udp_dropped - p.udp_dropped,
                        n.udp_dropped_frames.saturating_sub(p.udp_dropped_frames),
                        n.udp_datagrams - p.udp_datagrams,
                        n.udp_frames.saturating_sub(p.udp_frames),
                    ),
                    None => (n.udp_dropped, n.udp_dropped_frames, n.udp_datagrams, n.udp_frames),
                };
                if dropped > 0 {
                    warn!(
                        "Station Wi-Fi: {dropped} of {} datagrams ({dropped_frames} frames) failed to send at the station \
                         (errno {}), rssi {} dBm, power save {}, heap free {} (min {})",
                        datagrams + dropped,
                        n.udp_last_errno,
                        n.rssi_dbm,
                        n.ps_mode,
                        n.heap_free,
                        n.heap_min
                    );
                } else {
                    debug!("Station Wi-Fi: {datagrams} datagrams ({frames} frames), rssi {} dBm, power save {}", n.rssi_dbm, n.ps_mode);
                }
                self.last_net = Some(n);
                out.push(Out::Event(Event::StationNetStats {
                    wifi: crate::core::events::StationWifi {
                        rssi_dbm: n.rssi_dbm,
                        power_save: n.ps_mode,
                        datagrams: n.udp_datagrams,
                        frames: n.udp_frames,
                        dropped: n.udp_dropped,
                        dropped_frames: n.udp_dropped_frames,
                        last_errno: n.udp_last_errno,
                        chunks_dropped: n.chunks_dropped,
                        retries: n.udp_retries,
                        heap_free: n.heap_free,
                        heap_min: n.heap_min,
                    },
                }));
            }
        }
        out
    }

    fn connected_event(&self) -> Out {
        Out::Event(Event::StationConnected {
            station_id: self.station_id,
            fw_version: self.fw_version.clone(),
            name: self.name.clone(),
        })
    }

    /// Chunk to mono samples, with silence in place of dropped chunks so the audio keeps
    /// real-time (the same thing `station_record.py` does).
    fn on_chunk(&mut self, c: &AudioChunk) -> Option<Vec<f32>> {
        if c.rate_hz as u32 != AUDIO_RATE || c.channels != 2 {
            self.stats.bad_frames += 1;
            return None;
        }
        let n = c.frames() as u32;
        let mut mono = Vec::with_capacity(n as usize);
        if let Some(next) = self.next_audio_frame {
            if c.frame > next && c.frame - next <= MAX_FILL_FRAMES {
                let gap = c.frame - next;
                self.stats.audio_gap_frames += gap as u64;
                mono.resize(gap as usize, 0.0);
            }
            // c.frame < next: stream restarted (or reordered); resync without fill.
        }
        self.next_audio_frame = Some(c.frame.wrapping_add(n));
        let mut it = c.iter_i16();
        while let (Some(l), Some(r)) = (it.next(), it.next()) {
            mono.push((l as f32 + r as f32) / (2.0 * 32768.0));
        }
        Some(mono)
    }

    /// Periodic check; returns a disconnect event when nothing arrived for `timeout`.
    pub fn tick(&mut self, now: Instant, timeout: Duration) -> Option<Event> {
        let silent = self
            .last_frame
            .is_some_and(|t| now.duration_since(t) > timeout);
        if self.connected && silent {
            self.connected = false;
            // A reconnect starts a new audio stream with a fresh frame counter.
            self.next_audio_frame = None;
            self.seq = None;
            self.last_radar = None;
            return Some(Event::StationDisconnected {
                reason: format!("no frames for {:.1}s", timeout.as_secs_f32()),
            });
        }
        None
    }

    pub fn stats_event(&self) -> Event {
        let s = self.stats;
        Event::StationLinkStats {
            frames: s.frames,
            seq_gaps: s.seq_gaps,
            frames_lost: s.frames_lost,
            bad_frames: s.bad_frames,
            audio_gap_frames: s.audio_gap_frames,
        }
    }
}

/// Printable text (a log line) as opposed to a damaged frame.
fn looks_like_text(b: &[u8]) -> bool {
    b.iter()
        .all(|&c| c == b'\n' || c == b'\r' || c == b'\t' || (0x20..0x7f).contains(&c))
}

/// Feed `bytes` through `splitter`, sending frames (and damaged-frame markers) to `tx`.
/// Returns false when the consumer is gone.
fn split_into(
    splitter: &mut StreamSplitter<MAX_FRAME>,
    bytes: &[u8],
    mut send: impl FnMut(Input) -> bool,
) -> bool {
    for &b in bytes {
        let item = match splitter.push(b) {
            Some(Chunk::Frame(env)) => Input::Frame(Box::new(env)),
            Some(Chunk::Other { bytes, .. }) if !looks_like_text(bytes) => Input::Bad,
            _ => continue,
        };
        if !send(item) {
            return false;
        }
    }
    true
}

fn command_frame(cmd: Command) -> Vec<u8> {
    let mut buf = [0u8; MAX_FRAME];
    let n = encode_command(&CommandEnvelope { seq: 0, cmd }, &mut buf).expect("command fits");
    buf[..n].to_vec()
}

/// Keeps transports running; dropping it stops the serial thread.
pub struct StationHandle {
    /// Local address of the bound UDP socket (useful with port 0).
    #[allow(dead_code)] // read by tests
    pub udp_local_addr: Option<SocketAddr>,
    stop: Arc<AtomicBool>,
}

impl Drop for StationHandle {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
    }
}

/// Start the station link. Returns an error only for unusable configuration (UDP bind
/// failure); a missing serial port is retried forever and reported as `StationError`.
pub async fn spawn(
    cfg: StationConfig,
    bus: SharedEventBus,
    audio: Option<Arc<AudioManager>>,
) -> anyhow::Result<StationHandle> {
    let stop = Arc::new(AtomicBool::new(false));
    let ingest_stats = audio.as_ref().map(|a| a.input_stats()).unwrap_or_default();
    let (tx, rx) = ingest_channel(ingest_stats.clone());

    let mut udp_local_addr = None;
    if let Some(bind) = cfg.udp_bind.as_deref() {
        let sock = Arc::new(
            UdpSocket::bind(bind)
                .await
                .map_err(|e| anyhow::anyhow!("station udp_bind {bind}: {e}"))?,
        );
        udp_local_addr = Some(sock.local_addr()?);
        info!("Station UDP listening on {}", sock.local_addr()?);
        let fixed: Option<SocketAddr> = match cfg.station_cmd_addr.as_deref() {
            Some(a) => Some(
                a.parse()
                    .map_err(|e| anyhow::anyhow!("station_cmd_addr {a}: {e}"))?,
            ),
            None => None,
        };
        let peer: Arc<Mutex<Option<SocketAddr>>> = Arc::new(Mutex::new(None));
        if let Some(f) = fixed {
            bus.publish(Event::StationAddress { ip: f.ip().to_string() });
        }
        tokio::spawn(udp_reader(sock.clone(), tx.clone(), peer.clone(), bus.clone()));
        let key = super::station_provisioner::effective_key(&cfg.provision, std::env::var("SYSTEM_SECRET").ok());
        tokio::spawn(udp_reprovision(sock.clone(), fixed, peer.clone(), key, bus.clone()));
        // Always send the 1 Hz command: with audio off it is StopAudio, a no-op for the station, but it lets a
        // station whose stored brain address went stale find and adopt this host (station-fw discovery).
        tokio::spawn(udp_keepalive(sock, fixed, peer, cfg.stream_audio));
    }
    if let Some(port) = cfg.serial_port.clone() {
        let (tx, stop, baud, stream) =
            (tx.clone(), stop.clone(), cfg.serial_baud, cfg.stream_audio);
        std::thread::Builder::new()
            .name("station-serial".into())
            .spawn(move || serial_loop(&port, baud, stream, &tx, &stop))?;
    }
    drop(tx);
    crate::core::rt::spawn_realtime(consume(cfg, bus, audio, rx, ingest_stats));
    Ok(StationHandle {
        udp_local_addr,
        stop,
    })
}

async fn consume(
    cfg: StationConfig,
    bus: SharedEventBus,
    audio: Option<Arc<AudioManager>>,
    mut rx: IngestRx,
    ingest_stats: Arc<AudioInputStats>,
) {
    let mut st = StationState::default();
    let timeout = Duration::from_secs_f32(cfg.link_timeout_sec.max(0.2));
    let mut tick = tokio::time::interval(Duration::from_millis(250));
    let mut stats = tokio::time::interval(Duration::from_secs_f32(cfg.stats_interval_sec.max(0.5)));
    loop {
        tokio::select! {
            i = async {
                tokio::select! {
                    biased;
                    c = rx.control.recv() => c,
                    a = rx.audio.recv() => a,
                }
            } => {
                let Some((i, queued)) = i else { break };
                match i {
                    Input::Frame(env) => {
                        let now = Instant::now();
                        let age = now.saturating_duration_since(queued);
                        if matches!(env.msg, Msg::AudioChunk(_)) {
                            ingest_stats.ingest_age(age);
                        }
                        let (outs, stale) = st.on_frame_aged(*env, now, age);
                        if stale {
                            ingest_stats.ingest_stale_drop();
                        }
                        for o in outs {
                            match o {
                                Out::Event(e) => bus.publish(e),
                                Out::Audio(a) => if let Some(m) = &audio { m.push_external(&a) },
                            }
                        }
                    }
                    Input::Bad => st.on_bad(),
                    Input::LinkError(e) => bus.publish(Event::StationError { error: e }),
                }
            }
            _ = tick.tick() => {
                if let Some(e) = st.tick(Instant::now(), timeout) {
                    warn!("Station link down");
                    bus.publish(e);
                }
            }
            _ = stats.tick() => {
                if st.stats.frames > 0 || st.stats.bad_frames > 0 {
                    bus.publish(st.stats_event());
                }
            }
        }
    }
}

async fn udp_reader(
    sock: Arc<UdpSocket>,
    tx: Ingest,
    peer: Arc<Mutex<Option<SocketAddr>>>,
    bus: SharedEventBus,
) {
    let mut buf = vec![0u8; 2048];
    let mut splitter = StreamSplitter::<MAX_FRAME>::new();
    loop {
        match sock.recv_from(&mut buf).await {
            Ok((n, from)) => {
                let changed = peer.lock().unwrap().replace(from).is_none_or(|old| old.ip() != from.ip());
                if changed {
                    bus.publish(Event::StationAddress { ip: from.ip().to_string() });
                }
                // One or more frames per datagram (the station batches). Collect first so no borrow is held across await.
                let mut items = Vec::new();
                split_into(&mut splitter, &buf[..n], |i| {
                    items.push(i);
                    true
                });
                for i in items {
                    if !tx.send(i) {
                        return;
                    }
                }
            }
            Err(e) => {
                warn!("Station UDP recv: {e}");
                if !tx.send(Input::LinkError(format!("udp recv: {e}"))) {
                    return;
                }
                tokio::time::sleep(Duration::from_secs(1)).await;
            }
        }
    }
}

async fn udp_keepalive(
    sock: Arc<UdpSocket>,
    fixed: Option<SocketAddr>,
    peer: Arc<Mutex<Option<SocketAddr>>>,
    stream_audio: bool,
) {
    let frame = command_frame(if stream_audio { Command::StartAudio } else { Command::StopAudio });
    let mut t = tokio::time::interval(KEEPALIVE);
    loop {
        t.tick().await;
        let target = fixed.or_else(|| {
            peer.lock()
                .unwrap()
                .map(|p| SocketAddr::new(p.ip(), STATION_CMD_PORT))
        });
        if let Some(a) = target {
            if let Err(e) = sock.send_to(&frame, a).await {
                debug!("Station keepalive to {a}: {e}");
            }
        }
    }
}

/// Sequence number of a `Reprovision` command: unix seconds modulo 2^16. The station only accepts a number newer
/// than the last one it accepted (16-bit serial arithmetic), so a captured frame cannot be replayed.
fn reprovision_seq() -> u16 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_secs() as u16)
}

/// The authenticated `Reprovision` command frame.
fn reprovision_frame(key: &[u8; 32], seq: u16) -> Vec<u8> {
    let mut buf = [0u8; MAX_FRAME];
    let n = encode_command(&station_proto::reprovision_command(key, seq), &mut buf).expect("command fits");
    buf[..n].to_vec()
}

/// Sends `Reprovision` to the station when `Event::StationReprovision` arrives (POST /api/station/reprovision).
async fn udp_reprovision(
    sock: Arc<UdpSocket>,
    fixed: Option<SocketAddr>,
    peer: Arc<Mutex<Option<SocketAddr>>>,
    passphrase: Option<String>,
    bus: SharedEventBus,
) {
    let mut sub = bus.subscribe_named("station_manager");
    let fail = |why: &str| {
        warn!("Station reprovision: {why}");
        bus.publish(Event::StationProvision { station: "reprovision".into(), state: "failed".into(), detail: Some(why.into()) });
    };
    while let Some(ev) = sub.recv().await {
        if !matches!(ev, Event::StationReprovision) {
            continue;
        }
        let Some(pass) = passphrase.as_deref() else {
            fail("no provision key (set SYSTEM_SECRET or station.provision.provision_key)");
            continue;
        };
        let Some(target) = fixed.or_else(|| peer.lock().unwrap().map(|p| SocketAddr::new(p.ip(), STATION_CMD_PORT))) else {
            fail("station address unknown: no datagram received from it yet");
            continue;
        };
        let frame = reprovision_frame(&station_proto::provision::derive_key(pass), reprovision_seq());
        // UDP: send a few copies; the station accepts the first and rejects the rest as replays.
        let mut sent = false;
        for _ in 0..3 {
            match sock.send_to(&frame, target).await {
                Ok(_) => sent = true,
                Err(e) => warn!("Station reprovision to {target}: {e}"),
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        if sent {
            info!("Station reprovision sent to {target}");
            bus.publish(Event::StationProvision { station: "reprovision".into(), state: "requested".into(), detail: Some(target.ip().to_string()) });
        } else {
            fail("could not send the command");
        }
    }
}

/// Blocking serial reader/writer. Reopens the port after errors, so unplug and replug works.
fn serial_loop(
    port: &str,
    baud: u32,
    stream_audio: bool,
    tx: &Ingest,
    stop: &AtomicBool,
) {
    let mut last_err = String::new();
    let start = command_frame(Command::StartAudio);
    while !stop.load(Ordering::Relaxed) {
        let opened = serialport::new(port, baud)
            .timeout(Duration::from_millis(50))
            .open();
        let mut p = match opened {
            Ok(p) => p,
            Err(e) => {
                let msg = format!("serial {port}: {e}");
                if msg != last_err {
                    warn!("Station {msg}");
                    if !tx.send(Input::LinkError(msg.clone())) {
                        return;
                    }
                    last_err = msg;
                }
                std::thread::sleep(Duration::from_secs(2));
                continue;
            }
        };
        // Opening must not reset the board (DTR/RTS wired to EN/IO0 on dev kits).
        let _ = p.write_data_terminal_ready(false);
        let _ = p.write_request_to_send(false);
        info!("Station serial {port} open at {baud} baud");
        last_err.clear();
        let mut splitter = StreamSplitter::<MAX_FRAME>::new();
        let mut buf = [0u8; 4096];
        let mut last_ka: Option<Instant> = None;
        let err = loop {
            if stop.load(Ordering::Relaxed) {
                return;
            }
            if stream_audio && last_ka.is_none_or(|t| t.elapsed() >= KEEPALIVE) {
                last_ka = Some(Instant::now());
                if let Err(e) = p.write_all(&start) {
                    break format!("serial write: {e}");
                }
            }
            match p.read(&mut buf) {
                Ok(n) => {
                    if !split_into(&mut splitter, &buf[..n], |i| tx.send(i)) {
                        return;
                    }
                }
                Err(e) if e.kind() == std::io::ErrorKind::TimedOut => {}
                Err(e) => break format!("serial read: {e}"),
            }
        };
        warn!("Station {err}; reopening");
        last_err = err.clone();
        if !tx.send(Input::LinkError(err)) {
            return;
        }
        std::thread::sleep(Duration::from_secs(2));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::core::EventBus;
    use station_proto::{encode_frame, AudioLevel, Direction, Hello, PROTO_VERSION};

    fn env(seq: u16, msg: Msg) -> Envelope {
        Envelope { seq, msg }
    }

    fn wire(e: &Envelope) -> Vec<u8> {
        let mut b = [0u8; MAX_FRAME];
        let n = encode_frame(e, &mut b).unwrap();
        b[..n].to_vec()
    }

    fn radar(present: bool, state: u8) -> Msg {
        Msg::Radar(RadarEvent {
            present,
            moving_dist_cm: 150,
            static_dist_cm: 310,
            moving_energy: 55,
            static_energy: 9,
            state,
        })
    }

    fn chunk(frame: u32, frames: usize, v: i16) -> Msg {
        Msg::AudioChunk(AudioChunk {
            rate_hz: 16000,
            channels: 2,
            frame,
            clipped: 0,
            samples: (0..frames)
                .flat_map(|_| [v, v])
                .flat_map(|s| s.to_le_bytes())
                .collect(),
        })
    }

    fn events(o: &[Out]) -> Vec<&Event> {
        o.iter()
            .filter_map(|o| if let Out::Event(e) = o { Some(e) } else { None })
            .collect()
    }

    fn audio_len(o: &[Out]) -> usize {
        o.iter()
            .map(|o| if let Out::Audio(a) = o { a.len() } else { 0 })
            .sum()
    }

    #[test]
    fn hello_names_the_station_and_connects_once() {
        let mut st = StationState::default();
        let t = Instant::now();
        let o = st.on_frame(env(0, radar(true, 1)), t);
        assert!(matches!(
            events(&o)[0],
            Event::StationConnected {
                station_id: None,
                ..
            }
        ));
        let hello = Msg::Hello(Hello {
            proto_version: PROTO_VERSION,
            station_id: 0x1234_abcd,
            fw_version: "0.1.0".try_into().unwrap(),
            radar_fw: None,
        });
        let o = st.on_frame(env(1, hello), t);
        assert!(matches!(
            events(&o)[0],
            Event::StationConnected { station_id: Some(0x1234_abcd), fw_version: Some(v), name: None } if v == "0.1.0"
        ));
    }

    #[test]
    fn station_name_is_published_once_and_kept_across_hellos() {
        let mut st = StationState::default();
        let t = Instant::now();
        st.on_frame(env(0, radar(true, 1)), t);
        let hello = || {
            Msg::Hello(Hello {
                proto_version: PROTO_VERSION,
                station_id: 0x1234_abcd,
                fw_version: "0.1.0".try_into().unwrap(),
                radar_fw: None,
            })
        };
        let named = |o: &[Out]| matches!(&events(o)[..], [Event::StationConnected { name: Some(n), .. }] if n == "shadow-radar-1");
        let o = st.on_frame(env(1, hello()), t);
        assert!(matches!(&events(&o)[..], [Event::StationConnected { name: None, .. }]));
        let o = st.on_frame(env(2, Msg::Name("shadow-radar-1".try_into().unwrap())), t);
        assert!(named(&o), "name arrives: connected event carries it");
        // same name again: nothing new to say
        let o = st.on_frame(env(3, Msg::Name("shadow-radar-1".try_into().unwrap())), t);
        assert!(events(&o).is_empty());
        // the periodic Hello keeps republishing the stored name
        let o = st.on_frame(env(4, hello()), t);
        assert!(named(&o));
    }

    #[test]
    fn net_stats_are_published_and_survive_a_station_reboot() {
        let mut st = StationState::default();
        let t = Instant::now();
        let ns = |datagrams, dropped| {
            Msg::NetStats(station_proto::NetStats {
                rssi_dbm: -60,
                ps_mode: 0,
                udp_datagrams: datagrams,
                udp_frames: datagrams * 3,
                udp_dropped: dropped,
                udp_dropped_frames: dropped * 3,
                udp_last_errno: 12,
                chunks_dropped: 0,
                connects: 1,
                udp_retries: 7,
                heap_free: 60_000,
                heap_min: 50_000,
            })
        };
        let wifi = |o: &[Out]| match &events(o)[..] {
            [.., Event::StationNetStats { wifi }] => *wifi,
            other => panic!("{other:?}"),
        };
        let w = wifi(&st.on_frame(env(1, ns(100, 0)), t));
        assert_eq!((w.datagrams, w.dropped, w.rssi_dbm, w.last_errno), (100, 0, -60, 12));
        assert_eq!((w.retries, w.heap_free, w.heap_min), (7, 60_000, 50_000));
        let w = wifi(&st.on_frame(env(2, ns(150, 4)), t));
        assert_eq!((w.dropped, w.dropped_frames), (4, 12));
        // the station rebooted: counters start again, no underflow
        let w = wifi(&st.on_frame(env(3, ns(10, 1)), t));
        assert_eq!((w.datagrams, w.dropped), (10, 1));
    }

    #[test]
    fn radar_uses_presence_bool_and_nearest_distance() {
        let r = |p, s| match radar_event(&RadarEvent {
            present: p,
            moving_dist_cm: 150,
            static_dist_cm: 310,
            moving_energy: 0,
            static_energy: 0,
            state: s,
        }) {
            Event::StationRadar {
                present,
                distance_cm,
                ..
            } => (present, distance_cm),
            _ => unreachable!(),
        };
        assert_eq!(r(true, 1), (true, Some(150)));
        assert_eq!(r(true, 2), (true, Some(310)));
        assert_eq!(r(true, 3), (true, Some(150)));
        assert_eq!(r(false, 0), (false, None));
        // background correction in progress is not a person
        assert_eq!(r(true, 5), (false, None));
    }

    #[test]
    fn radar_events_are_throttled_but_changes_pass() {
        let mut st = StationState::default();
        let t0 = Instant::now();
        let mut n = 0;
        for i in 0..20u16 {
            let o = st.on_frame(
                env(i, radar(true, 1)),
                t0 + Duration::from_millis(100 * i as u64),
            );
            n += events(&o)
                .iter()
                .filter(|e| matches!(e, Event::StationRadar { .. }))
                .count();
        }
        assert_eq!(n, 4, "first + one per 500 ms over 2 s");
        let o = st.on_frame(env(20, radar(false, 0)), t0 + Duration::from_millis(2001));
        assert!(events(&o)
            .iter()
            .any(|e| matches!(e, Event::StationRadar { present: false, .. })));
    }

    #[test]
    fn level_and_direction_pass_through_throttled() {
        let mut st = StationState::default();
        let t = Instant::now();
        let lvl = Msg::Audio(AudioLevel {
            rms_dbfs_l: -42.5,
            rms_dbfs_r: -60.25,
            peak_dbfs: -12.0,
            frames: 4800,
        });
        let dir = Msg::Direction(Direction {
            frame: 1,
            lag_samples: 1.0,
            angle_deg: 30.0,
            confidence: 9.0,
            rms_dbfs: -30.0,
        });
        let o = st.on_frame(env(0, lvl.clone()), t);
        assert!(events(&o).iter().any(|e| matches!(e, Event::StationLevel { rms_dbfs_l, rms_dbfs_r, peak_dbfs } if (*rms_dbfs_l, *rms_dbfs_r, *peak_dbfs) == (-42.5, -60.25, -12.0))));
        let o = st.on_frame(env(1, lvl), t + Duration::from_millis(100));
        assert!(!events(&o)
            .iter()
            .any(|e| matches!(e, Event::StationLevel { .. })));
        let o = st.on_frame(env(2, dir), t);
        assert!(events(&o).iter().any(|e| matches!(e, Event::StationDirection { angle_deg, confidence, rms_dbfs } if (*angle_deg, *confidence, *rms_dbfs) == (30.0, 9.0, -30.0))));
    }

    #[test]
    fn sequence_gaps_and_wraparound() {
        let mut st = StationState::default();
        let t = Instant::now();
        for s in [65534u16, 65535, 0, 1] {
            st.on_frame(env(s, radar(true, 1)), t);
        }
        assert_eq!(st.stats.seq_gaps, 0, "wrap is not a gap");
        st.on_frame(env(5, radar(true, 1)), t); // 2,3,4 lost
        assert_eq!((st.stats.seq_gaps, st.stats.frames_lost), (1, 3));
        st.on_frame(env(3, radar(true, 1)), t); // 3 was late: the run splits
        assert_eq!((st.stats.seq_gaps, st.stats.frames_lost), (2, 2));
        st.on_frame(env(0, radar(true, 1)), t); // 0 was seen: a reboot, not loss
        st.on_frame(env(1, radar(true, 1)), t);
        assert_eq!((st.stats.seq_gaps, st.stats.frames_lost), (2, 2));
    }

    #[test]
    fn frames_handled_out_of_order_are_not_lost() {
        // A batched datagram's control frames are handled before its audio chunks.
        let mut st = StationState::default();
        let t = Instant::now();
        let mut order = std::vec![];
        for base in (0u16..1000).step_by(4) {
            order.extend([base + 1, base + 3, base, base + 2]);
        }
        for s in order {
            st.on_frame(env(s, radar(true, 1)), t);
        }
        assert_eq!((st.stats.seq_gaps, st.stats.frames_lost), (0, 0));
    }

    #[test]
    fn a_hole_counts_once_the_window_has_passed_it() {
        let mut st = StationState::default();
        let t = Instant::now();
        for s in (0u16..10).chain(12..12 + SEQ_WINDOW + 20) {
            st.on_frame(env(s, radar(true, 1)), t);
        }
        assert_eq!((st.stats.seq_gaps, st.stats.frames_lost), (1, 2));
    }

    #[test]
    fn a_reboot_past_half_the_sequence_space_is_not_loss() {
        let mut st = StationState::default();
        let t = Instant::now();
        for s in 40_000u16..40_010 {
            st.on_frame(env(s, radar(true, 1)), t);
        }
        for s in 0u16..300 {
            st.on_frame(env(s, radar(true, 1)), t);
        }
        assert_eq!((st.stats.seq_gaps, st.stats.frames_lost), (0, 0));
    }

    #[test]
    fn audio_mixes_to_mono_and_fills_gaps_with_silence() {
        let mut st = StationState::default();
        let t = Instant::now();
        let o = st.on_frame(env(0, chunk(0, 160, 16384)), t);
        let Out::Audio(a) = o.last().unwrap() else {
            panic!()
        };
        assert_eq!(a.len(), 160);
        assert!((a[0] - 0.5).abs() < 1e-4);
        // contiguous: no fill
        let o = st.on_frame(env(1, chunk(160, 160, 0)), t);
        assert_eq!(audio_len(&o), 160);
        // two chunks dropped (320 frames): silence + the chunk
        let o = st.on_frame(env(4, chunk(640, 160, 16384)), t);
        let Out::Audio(a) = o.last().unwrap() else {
            panic!()
        };
        assert_eq!(a.len(), 320 + 160);
        assert!(a[..320].iter().all(|&s| s == 0.0));
        assert!(a[320] > 0.4);
        assert_eq!(st.stats.audio_gap_frames, 320);
        // stream restart (frame counter back to 0): no fill
        let o = st.on_frame(env(5, chunk(0, 160, 1)), t);
        assert_eq!(audio_len(&o), 160);
        assert_eq!(st.stats.audio_gap_frames, 320);
        // absurd jump is a restart too
        let o = st.on_frame(env(6, chunk(1_000_000, 160, 1)), t);
        assert_eq!(audio_len(&o), 160);
    }

    #[test]
    fn full_audio_queue_drops_chunks_but_not_radar() {
        let stats = Arc::new(AudioInputStats::default());
        let (tx, mut rx) = ingest_channel(stats.clone());
        for i in 0..(AUDIO_QUEUE as u32 + 5) {
            assert!(tx.send(Input::Frame(Box::new(env(i as u16, chunk(i * 160, 160, 1))))));
        }
        assert_eq!(stats.totals().ingest_queue_drops, 5);
        assert_eq!(stats.ingest_depth_max(), AUDIO_QUEUE as u64);
        assert!(tx.send(Input::Frame(Box::new(env(99, radar(true, 1))))));
        let (i, _) = rx.control.try_recv().unwrap();
        assert!(matches!(i, Input::Frame(e) if matches!(e.msg, Msg::Radar(_))));
        let mut n = 0;
        while rx.audio.try_recv().is_ok() {
            n += 1;
        }
        assert_eq!(n, AUDIO_QUEUE);
    }

    #[test]
    fn stale_chunks_are_skipped_then_silence_filled() {
        let mut st = StationState::default();
        let t = Instant::now();
        let (o, stale) = st.on_frame_aged(env(0, chunk(0, 160, 16384)), t, Duration::from_millis(5));
        assert!(!stale);
        assert_eq!(audio_len(&o), 160);
        let (o, stale) = st.on_frame_aged(env(1, chunk(160, 160, 16384)), t, MAX_CHUNK_AGE * 2);
        assert!(stale);
        assert_eq!(audio_len(&o), 0);
        let (o, stale) = st.on_frame_aged(env(2, chunk(320, 160, 16384)), t, Duration::from_millis(5));
        assert!(!stale);
        assert_eq!(audio_len(&o), 320);
        let Out::Audio(a) = o.last().unwrap() else { panic!() };
        assert!(a[..160].iter().all(|&s| s == 0.0));
        assert!(a[160] > 0.4);
        assert_eq!(st.stats.audio_gap_frames, 160);
    }

    #[test]
    fn wrong_audio_format_is_rejected() {
        let mut st = StationState::default();
        let Msg::AudioChunk(mut c) = chunk(0, 10, 1) else {
            unreachable!()
        };
        c.rate_hz = 48000;
        let o = st.on_frame(env(0, Msg::AudioChunk(c)), Instant::now());
        assert_eq!(audio_len(&o), 0);
        assert_eq!(st.stats.bad_frames, 1);
    }

    #[test]
    fn link_times_out_and_reconnects() {
        let mut st = StationState::default();
        let t = Instant::now();
        let to = Duration::from_secs(3);
        assert!(
            st.tick(t, to).is_none(),
            "never connected, nothing to report"
        );
        st.on_frame(env(0, radar(true, 1)), t);
        assert!(st.tick(t + Duration::from_secs(2), to).is_none());
        assert!(matches!(
            st.tick(t + Duration::from_secs(4), to),
            Some(Event::StationDisconnected { .. })
        ));
        assert!(
            st.tick(t + Duration::from_secs(5), to).is_none(),
            "reported once"
        );
        let o = st.on_frame(env(0, radar(true, 1)), t + Duration::from_secs(6));
        assert!(matches!(events(&o)[0], Event::StationConnected { .. }));
    }

    /// The station batches frames: one datagram with two audio chunks and a direction frame
    /// (what the firmware sends, up to 1440 bytes) gives all three, in order.
    #[test]
    fn a_batched_datagram_yields_every_frame() {
        let mut datagram = wire(&env(7, chunk(0, station_proto::AUDIO_CHUNK_FRAMES, 1)));
        datagram.extend(wire(&env(8, radar(true, 1))));
        datagram.extend(wire(&env(9, chunk(station_proto::AUDIO_CHUNK_FRAMES as u32, station_proto::AUDIO_CHUNK_FRAMES, 1))));
        assert!(datagram.len() <= 1440, "fits the station's batch: {}", datagram.len());
        let mut sp = StreamSplitter::<MAX_FRAME>::new();
        let mut seqs = Vec::new();
        split_into(&mut sp, &datagram, |i| {
            if let Input::Frame(e) = i {
                seqs.push(e.seq);
            }
            true
        });
        assert_eq!(seqs, [7, 8, 9]);
    }

    #[test]
    fn splitter_separates_text_frames_and_damage() {
        let mut sp = StreamSplitter::<MAX_FRAME>::new();
        let mut got = Vec::new();
        let mut stream = b"I (100) station: boot\n".to_vec();
        stream.extend(wire(&env(3, radar(true, 1))));
        stream.extend(b"I (200) a log line\n");
        let mut bad = wire(&env(4, radar(true, 1)));
        let k = bad.len() / 2;
        bad[k] ^= 0x55; // CRC fails
        stream.extend(bad);
        stream.extend(wire(&env(5, radar(false, 0))));
        split_into(&mut sp, &stream, |i| {
            got.push(i);
            true
        });
        let kinds: Vec<_> = got
            .iter()
            .map(|i| match i {
                Input::Frame(e) => format!("frame{}", e.seq),
                Input::Bad => "bad".into(),
                Input::LinkError(_) => "err".into(),
            })
            .collect();
        assert_eq!(kinds, ["frame3", "bad", "frame5"]);
    }

    async fn next_matching(
        rx: &mut crate::core::Subscription,
        f: impl Fn(&Event) -> bool,
    ) -> Event {
        tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                let e = rx.recv().await.unwrap();
                if f(&e) {
                    return e;
                }
            }
        })
        .await
        .expect("event not seen")
    }

    #[test]
    fn reprovision_frame_is_authenticated_and_decodes() {
        let key = station_proto::provision::derive_key("pw");
        let f = reprovision_frame(&key, 1234);
        let env = station_proto::decode_command(&f[1..f.len() - 1]).unwrap();
        assert_eq!(env.seq, 1234);
        assert!(station_proto::reprovision_valid(&key, &env));
        assert!(!station_proto::reprovision_valid(&station_proto::provision::derive_key("other"), &env));
    }

    #[tokio::test]
    async fn reprovision_request_reaches_the_station_and_address_is_published() {
        let bus = Arc::new(crate::core::EventBus::new(64));
        let station = UdpSocket::bind("127.0.0.1:0").await.unwrap();
        let cfg = StationConfig {
            enabled: true,
            udp_bind: Some("127.0.0.1:0".into()),
            station_cmd_addr: Some(station.local_addr().unwrap().to_string()),
            provision: crate::config::ProvisionConfig { provision_key: "pw".into(), ..Default::default() },
            ..Default::default()
        };
        let mut sub = bus.subscribe();
        let h = spawn(cfg, bus.clone(), None).await.unwrap();
        let _ = h.udp_local_addr;
        tokio::time::sleep(Duration::from_millis(100)).await; // let the reprovision task subscribe
        bus.publish(Event::StationReprovision);
        let mut buf = [0u8; 256];
        let key = station_proto::provision::derive_key("pw");
        // Skip the 1 Hz keepalive frames until the Reprovision arrives.
        let mut got = false;
        for _ in 0..8 {
            let (n, _) = tokio::time::timeout(Duration::from_secs(3), station.recv_from(&mut buf)).await.unwrap().unwrap();
            let env = station_proto::decode_command(&buf[1..n - 1]).unwrap();
            if matches!(env.cmd, Command::Reprovision { .. }) {
                assert!(station_proto::reprovision_valid(&key, &env));
                got = true;
                break;
            }
        }
        assert!(got);
        let mut saw_ip = false;
        while let Some(ev) = tokio::time::timeout(Duration::from_millis(200), sub.recv()).await.ok().flatten() {
            saw_ip |= matches!(ev, Event::StationAddress { ref ip } if ip == "127.0.0.1");
        }
        assert!(saw_ip);
    }

    #[tokio::test]
    async fn udp_loopback_publishes_events_and_sends_keepalive() {
        let bus: SharedEventBus = Arc::new(EventBus::new(100));
        let mut rx = bus.subscribe();
        let cfg = StationConfig {
            udp_bind: Some("127.0.0.1:0".into()),
            stream_audio: true,
            stats_interval_sec: 0.5,
            ..Default::default()
        };
        // Station-side socket: sends frames, and listens for commands on `cmd`.
        let station = UdpSocket::bind("127.0.0.1:0").await.unwrap();
        let cmd = UdpSocket::bind("127.0.0.1:0").await.unwrap();
        let cfg = StationConfig {
            station_cmd_addr: Some(cmd.local_addr().unwrap().to_string()),
            ..cfg
        };
        let h = spawn(cfg, bus.clone(), None).await.unwrap();
        let brain = h.udp_local_addr.unwrap();

        station
            .send_to(&wire(&env(0, radar(true, 2))), brain)
            .await
            .unwrap();
        let e = next_matching(&mut rx, |e| matches!(e, Event::StationRadar { .. })).await;
        assert!(matches!(
            e,
            Event::StationRadar {
                present: true,
                distance_cm: Some(310),
                moving_energy: 55,
                static_energy: 9
            }
        ));
        // garbage datagram, then a frame with a seq gap
        station
            .send_to(&[1, 2, 3, 4, 0xff, 0x00], brain)
            .await
            .unwrap();
        station
            .send_to(&wire(&env(3, radar(false, 0))), brain)
            .await
            .unwrap();
        let e = next_matching(&mut rx, |e| {
            matches!(
                e,
                Event::StationLinkStats {
                    seq_gaps: 1,
                    bad_frames: 1,
                    ..
                }
            )
        })
        .await;
        assert!(
            matches!(
                e,
                Event::StationLinkStats {
                    frames: 2,
                    frames_lost: 2,
                    ..
                }
            ),
            "{e:?}"
        );

        // StartAudio keepalive arrives as a decodable command frame
        let mut b = [0u8; 256];
        let (n, _) = tokio::time::timeout(Duration::from_secs(3), cmd.recv_from(&mut b))
            .await
            .unwrap()
            .unwrap();
        let body = &b[1..n - 1];
        assert_eq!(
            station_proto::decode_command(body).unwrap().cmd,
            Command::StartAudio
        );
    }

    #[tokio::test]
    async fn udp_audio_reaches_the_audio_pipeline() {
        let bus: SharedEventBus = Arc::new(EventBus::new(100));
        let audio = Arc::new(AudioManager::new(
            crate::config::Config::default().audio,
            bus.clone(),
        ));
        audio.attach_external("station", AUDIO_RATE).await;
        let mut feats = audio.subscribe_features();
        let cfg = StationConfig {
            udp_bind: Some("127.0.0.1:0".into()),
            ..Default::default()
        };
        let h = spawn(cfg, bus, Some(audio)).await.unwrap();
        let station = UdpSocket::bind("127.0.0.1:0").await.unwrap();
        // 1 s of audio, 10 ms chunks, every 10th chunk dropped.
        for i in 0..100u16 {
            if i % 10 == 5 {
                continue;
            }
            let m = chunk(i as u32 * 160, 160, ((i as i32 * 37) % 2000 - 1000) as i16);
            station
                .send_to(&wire(&env(i, m)), h.udp_local_addr.unwrap())
                .await
                .unwrap();
        }
        tokio::time::timeout(Duration::from_secs(3), feats.changed())
            .await
            .unwrap()
            .unwrap();
        let f = feats.borrow().clone().unwrap();
        assert!(f.index < 1000);
    }
}
