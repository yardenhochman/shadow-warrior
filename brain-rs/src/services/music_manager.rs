use anyhow::{Context, Result};
use chrono::NaiveDate;
use rand::seq::SliceRandom;
use rand::{thread_rng, Rng};
use rodio::{Decoder, Player, Source};
use std::fs::{self, File};
use std::io::BufReader;
use std::collections::{HashMap, VecDeque};
use std::time::Duration;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tokio::sync::RwLock;
use tracing::{debug, error, info, warn};

use crate::config::MusicConfig;
use crate::core::{ArenaState, Event, SharedEventBus};

/// Whether the n-th (0-based) output stream error gets logged: the first three,
/// then only at powers of two, so a dead device can't flood the log.
fn should_log_stream_error(n: u64) -> bool {
    n < 3 || (n + 1).is_power_of_two()
}

static OUTPUT_STREAM_ERRORS: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

/// Music output stream errors since start (performance diagnostics).
pub fn output_stream_errors() -> u64 {
    OUTPUT_STREAM_ERRORS.load(std::sync::atomic::Ordering::Relaxed)
}

/// rodio's default callback eprintln!s every stream error; on a broken ALSA
/// device that is thousands per second (1.8M lines in a minute on the PC).
pub(crate) fn log_output_stream_error(err: rodio::cpal::StreamError) {
    let n = OUTPUT_STREAM_ERRORS.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    if should_log_stream_error(n) {
        error!("Music output stream error (#{}): {}", n + 1, err);
    }
}

/// Fade-in applied to a track that starts inside its file (a cut start would click).
/// There is no fade-out: rodio's `fade_out` ramps from "now", not toward a known end.
const SEGMENT_FADE_IN: Duration = Duration::from_millis(800);

/// A start this close to the top only trims the file's lead-in silence: it gets a click-proof
/// fade instead of `SEGMENT_FADE_IN`, so the opening hit keeps its attack (Sabre Dance).
const LEAD_IN_TRIM: Duration = Duration::from_secs(2);
const LEAD_IN_FADE: Duration = Duration::from_millis(20);

fn fade_for(start: Duration) -> Duration {
    if start <= LEAD_IN_TRIM { LEAD_IN_FADE } else { SEGMENT_FADE_IN }
}

/// A section shorter than this is treated as a mistake and the whole track plays.
const MIN_SEGMENT_SECS: f64 = 1.0;

/// One entry of `segments.json` (written by the music picker page, `music/README.md`):
/// seconds into the file; `end` null/absent = play to the end. Extra keys (`suggested`) are ignored.
#[derive(Debug, Clone, Copy, PartialEq, serde::Deserialize)]
pub struct Segment {
    #[serde(default)]
    pub start: f64,
    #[serde(default)]
    pub end: Option<f64>,
}

/// What to play of one file: skip `start`, then play `length` (None = to the end of the file),
/// scaled by `gain` (linear; the track's loudness gain from `loudness.json`, 1.0 = unchanged).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct PlayWindow {
    pub start: Duration,
    pub length: Option<Duration>,
    pub gain: f32,
}

impl Default for PlayWindow {
    fn default() -> Self {
        PlayWindow { start: Duration::ZERO, length: None, gain: 1.0 }
    }
}

impl PlayWindow {
    /// A segment becomes a window; no segment, or a nonsensical one (NaN, negative length,
    /// under `MIN_SEGMENT_SECS`), plays the whole track as before.
    pub fn from_segment(seg: Option<&Segment>) -> PlayWindow {
        let Some(seg) = seg else { return PlayWindow::default() };
        let start = if seg.start.is_finite() { seg.start.max(0.0) } else { return PlayWindow::default() };
        match seg.end {
            None => PlayWindow { start: Duration::from_secs_f64(start), ..PlayWindow::default() },
            Some(end) if end.is_finite() && end - start >= MIN_SEGMENT_SECS => PlayWindow {
                start: Duration::from_secs_f64(start),
                length: Some(Duration::from_secs_f64(end - start)),
                ..PlayWindow::default()
            },
            Some(_) => PlayWindow::default(),
        }
    }

    #[cfg(test)]
    pub fn is_whole(&self) -> bool {
        self.start.is_zero() && self.length.is_none()
    }
}

/// Parse `segments.json` text: `{"file.mp3": {"start": s, "end": s|null}}`. Bad entries are
/// skipped with a warning; bad JSON gives an empty map (everything plays whole).
pub fn parse_segments(json: &str) -> HashMap<String, Segment> {
    let raw: HashMap<String, serde_json::Value> = match serde_json::from_str(json) {
        Ok(m) => m,
        Err(e) => {
            warn!("segments.json is not a JSON object, playing whole tracks: {}", e);
            return HashMap::new();
        }
    };
    raw.into_iter()
        .filter_map(|(name, v)| match serde_json::from_value::<Segment>(v) {
            Ok(seg) => Some((name, seg)),
            Err(e) => {
                warn!("segments.json: skipping {}: {}", name, e);
                None
            }
        })
        .collect()
}

/// `segments.json` in the playlist directory; missing file = no segments.
pub fn load_segments(dir: &Path) -> HashMap<String, Segment> {
    match fs::read_to_string(dir.join("segments.json")) {
        Ok(text) => parse_segments(&text),
        Err(_) => HashMap::new(),
    }
}

/// The window for a track file, looked up by file name, with its loudness gain.
pub fn window_for(segments: &HashMap<String, Segment>, gains: &HashMap<String, f32>, path: &Path) -> PlayWindow {
    let name = track_name(path);
    PlayWindow { gain: gains.get(&name).copied().unwrap_or(1.0), ..PlayWindow::from_segment(segments.get(&name)) }
}

/// Loudest boost / deepest cut a `loudness.json` entry may ask for (dB); anything else is a bad entry.
const MAX_GAIN_DB: f64 = 12.0;
const MIN_GAIN_DB: f64 = -30.0;

/// Parse `loudness.json` text (`music/measure_loudness.py`): `{"file.mp3": {"gain_db": -4.2, ...}}`
/// into linear gains by file name, so every track plays at the same loudness. Bad entries are
/// skipped with a warning (that track plays unchanged); bad JSON gives an empty map.
pub fn parse_loudness(json: &str) -> HashMap<String, f32> {
    let raw: HashMap<String, serde_json::Value> = match serde_json::from_str(json) {
        Ok(m) => m,
        Err(e) => {
            warn!("loudness.json is not a JSON object, tracks play at their own level: {}", e);
            return HashMap::new();
        }
    };
    raw.into_iter()
        .filter_map(|(name, v)| match v.get("gain_db").and_then(|g| g.as_f64()) {
            Some(db) if db.is_finite() && (MIN_GAIN_DB..=MAX_GAIN_DB).contains(&db) => {
                Some((name, 10f64.powf(db / 20.0) as f32))
            }
            _ => {
                warn!("loudness.json: skipping {}: no usable gain_db", name);
                None
            }
        })
        .collect()
}

/// `loudness.json` in the playlist directory; missing file = every track plays unchanged.
pub fn load_loudness(dir: &Path) -> HashMap<String, f32> {
    match fs::read_to_string(dir.join("loudness.json")) {
        Ok(text) => parse_loudness(&text),
        Err(_) => {
            warn!("no loudness.json in {:?}: tracks play at their own level", dir);
            HashMap::new()
        }
    }
}

/// `schedule.json`: which event day(s) each track plays on (format in `music/README.md`).
/// `{"days": ["2026-12-09", "2026-12-11"], "tracks": {"file.mp3": ["2026-12-11"]}}`; a track not
/// listed plays every day. Same rules as the simulator (`simulator/web/js/schedule.js`) and the bridge
/// that writes it (`simulator/live/music_schedule.py`).
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct Schedule {
    /// The event days, sorted (plus any day a track names).
    pub days: Vec<NaiveDate>,
    /// Tracks that play on only some days, by file name.
    pub tracks: HashMap<String, Vec<NaiveDate>>,
}

impl Schedule {
    /// The event day `today` belongs to: the latest one on or before it, else the first one.
    pub fn event_day(&self, today: NaiveDate) -> Option<NaiveDate> {
        self.days.iter().rev().find(|d| **d <= today).or(self.days.first()).copied()
    }

    /// Does `name` play on `today`'s event day? (Every track does without days.)
    pub fn plays_on(&self, name: &str, today: NaiveDate) -> bool {
        match (self.event_day(today), self.tracks.get(name)) {
            (Some(day), Some(days)) => days.contains(&day),
            _ => true,
        }
    }
}

/// A day is exactly `YYYY-MM-DD` (ASCII digits, zero-padded, no sign, space or time) and a real calendar date (year
/// 1 or later); the same rule as `music_schedule.py` `_day` and `schedule.js` `isDay`. chrono's `%Y-%m-%d` alone
/// also reads `2026-12-9`, ` 2026-12-11` and `+2026-12-11`.
fn parse_day(v: &serde_json::Value) -> Option<NaiveDate> {
    let s = v.as_str()?;
    let b = s.as_bytes();
    let shape = b.len() == 10 && b[4] == b'-' && b[7] == b'-' && b.iter().enumerate().all(|(i, c)| i == 4 || i == 7 || c.is_ascii_digit());
    if !shape {
        return None;
    }
    let (y, m, d) = (s[..4].parse().ok()?, s[5..7].parse().ok()?, s[8..].parse().ok()?);
    if y < 1 {
        return None;
    }
    NaiveDate::from_ymd_opt(y, m, d)
}

/// The arena's time zone: the event day flips at Israeli midnight whatever the station's system clock zone is.
pub const ARENA_TZ: chrono_tz::Tz = chrono_tz::Asia::Jerusalem;

/// The arena's calendar date at `now` (Asia/Jerusalem), the "today" the schedule is read for.
pub fn arena_today(now: chrono::DateTime<chrono::Utc>) -> NaiveDate {
    now.with_timezone(&ARENA_TZ).date_naive()
}

/// Parse `schedule.json` text. Bad days are skipped and a track with no valid day plays every day
/// (with a warning); bad JSON gives an empty schedule (everything plays).
pub fn parse_schedule(json: &str) -> Schedule {
    let raw: serde_json::Value = match serde_json::from_str(json) {
        Ok(v @ serde_json::Value::Object(_)) => v,
        Ok(_) | Err(_) => {
            warn!("schedule.json is not a JSON object, every track plays every day");
            return Schedule::default();
        }
    };
    let mut days: Vec<NaiveDate> = raw["days"].as_array().map(|a| a.iter().filter_map(parse_day).collect()).unwrap_or_default();
    let mut tracks = HashMap::new();
    if let Some(map) = raw["tracks"].as_object() {
        for (name, v) in map {
            let mut ds: Vec<NaiveDate> = v.as_array().map(|a| a.iter().filter_map(parse_day).collect()).unwrap_or_default();
            ds.sort();
            ds.dedup();
            if ds.is_empty() {
                warn!("schedule.json: {} has no valid day ({}), it plays every day", name, v);
                continue;
            }
            days.extend(ds.iter().copied());
            tracks.insert(name.clone(), ds);
        }
    }
    days.sort();
    days.dedup();
    Schedule { days, tracks }
}

/// `schedule.json` in the playlist directory; missing file = every track plays every day.
pub fn load_schedule(dir: &Path) -> Schedule {
    match fs::read_to_string(dir.join("schedule.json")) {
        Ok(text) => parse_schedule(&text),
        Err(_) => Schedule::default(),
    }
}

/// The tracks that may play on `today` (in library order). If the schedule leaves out every
/// track, all of them play: a fight without music would be worse than the other day's song.
pub fn on_air(library: &[PathBuf], schedule: &Schedule, today: NaiveDate) -> Vec<PathBuf> {
    let open: Vec<PathBuf> = library.iter().filter(|p| schedule.plays_on(&track_name(p), today)).cloned().collect();
    if open.is_empty() && !library.is_empty() {
        warn!("schedule.json leaves out every track on {}, playing all of them", today);
        return library.to_vec();
    }
    open
}

/// Pure playlist cursor: decides which track follows the current one (wraps around).
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct PlaylistCursor {
    index: usize,
}

impl PlaylistCursor {
    #[cfg(test)]
    pub fn index(&self) -> usize {
        self.index
    }

    pub fn reset(&mut self) {
        self.index = 0;
    }

    /// Move to the next track, wrapping at the end. Returns None for an empty playlist.
    pub fn advance(&mut self, len: usize) -> Option<usize> {
        if len == 0 {
            return None;
        }
        self.index = (self.index + 1) % len;
        Some(self.index)
    }
}

/// Reshuffle the playlist for a new fight. Without this the order is fixed at start-up and every
/// fight begins with the same track. The new first track is never the one the previous fight began
/// with (when there is a choice), so back-to-back fights do not open with the same song.
pub fn reshuffle_for_session(tracks: &mut [PathBuf], previous_first: Option<&Path>, rng: &mut impl Rng) {
    tracks.shuffle(rng);
    if tracks.len() > 1 && previous_first.is_some_and(|p| tracks[0] == p) {
        let other = rng.gen_range(1..tracks.len());
        tracks.swap(0, other);
    }
}

/// How many tracks the player should hold (current + next) so the next one is
/// already queued when the current ends, giving a gapless transition.
pub const QUEUE_AHEAD: usize = 2;

/// Pure decision: should another track be queued? True while we believe we are
/// playing and the player holds fewer than `QUEUE_AHEAD` tracks.
pub fn should_queue_more(playing: bool, queued: usize) -> bool {
    playing && queued < QUEUE_AHEAD
}

/// Minimal audio player seam so the advance logic is testable without a device.
pub trait AudioPlayer: Send + Sync {
    /// Number of tracks queued, including the one currently playing.
    fn queued(&self) -> usize;
    /// Decode `path` and append it to the queue, playing only `window` of it.
    fn enqueue(&self, path: &Path, window: PlayWindow) -> Result<()>;
    fn stop(&self);
    /// Output volume (linear), applied now and to tracks queued later.
    fn set_volume(&self, volume: f32);
    /// Play position in the file now playing: where the player is in its sound plus the start
    /// of that sound's window (`segments.json`). Zero when nothing plays.
    fn position(&self) -> Duration;
}

/// Window starts of the sounds a player holds, front = the one playing. `current` pairs the
/// player's queue length with them, so a sound that just ended is dropped at once (the player
/// moves to the next sound before the 250 ms tick pops its name).
#[derive(Default)]
struct SegmentStarts(std::sync::Mutex<VecDeque<Duration>>);

impl SegmentStarts {
    fn push(&self, start: Duration) {
        self.0.lock().unwrap_or_else(|e| e.into_inner()).push_back(start);
    }

    /// Start of the sound playing when the player holds `queued` sounds.
    fn current(&self, queued: usize) -> Duration {
        let mut starts = self.0.lock().unwrap_or_else(|e| e.into_inner());
        while starts.len() > queued {
            starts.pop_front();
        }
        if queued == 0 { Duration::ZERO } else { starts.front().copied().unwrap_or_default() }
    }

    fn clear(&self) {
        self.0.lock().unwrap_or_else(|e| e.into_inner()).clear();
    }
}

/// What the music plays now, for the LED loop (beat layer, docs/MUSIC.md "Play position").
/// `MusicManager` publishes the tracks the player holds (file name, window start) and a handle to
/// the player; `now` reads it with a std mutex held for microseconds, no async lock, so the
/// frame path never waits on the music manager. Cleared on stop.
#[derive(Default)]
pub struct MusicClock(std::sync::Mutex<Option<ClockState>>);

struct ClockState {
    player: Arc<dyn AudioPlayer>,
    /// Name and window start of every sound the player holds, front = the one playing.
    queue: VecDeque<(Arc<str>, Duration)>,
}

impl MusicClock {
    /// The file playing and the position in it (seconds from the start of the file), or `None`
    /// when no music plays. The file is the one the player is on now, even in the moment between
    /// a gapless track change and the tick that reports it.
    pub fn now(&self) -> Option<(Arc<str>, f64)> {
        let guard = self.0.lock().unwrap_or_else(|e| e.into_inner());
        let st = guard.as_ref()?;
        let queued = st.player.queued();
        if queued == 0 {
            return None;
        }
        let (file, _) = st.queue.get(st.queue.len().saturating_sub(queued))?;
        Some((file.clone(), st.player.position().as_secs_f64()))
    }

    fn publish(&self, player: Arc<dyn AudioPlayer>, names: &VecDeque<(String, Duration)>) {
        let queue = names.iter().map(|(n, s)| (Arc::from(n.as_str()), *s)).collect();
        *self.0.lock().unwrap_or_else(|e| e.into_inner()) = Some(ClockState { player, queue });
    }

    fn clear(&self) {
        *self.0.lock().unwrap_or_else(|e| e.into_inner()) = None;
    }

    /// A clock playing `file` at `position` seconds, moved with `set` (LED tests).
    #[cfg(test)]
    pub fn fixed(file: &str, position: f64) -> (Arc<MusicClock>, Arc<FixedPosition>) {
        let pos = Arc::new(FixedPosition(std::sync::Mutex::new(Some(position))));
        let clock = Arc::new(MusicClock::default());
        clock.publish(pos.clone(), &VecDeque::from([(file.to_string(), Duration::ZERO)]));
        (clock, pos)
    }
}

/// Test player for [`MusicClock::fixed`]: one sound at a set position, `None` = nothing playing.
#[cfg(test)]
pub struct FixedPosition(pub std::sync::Mutex<Option<f64>>);

#[cfg(test)]
impl FixedPosition {
    pub fn set(&self, position: Option<f64>) {
        *self.0.lock().unwrap() = position;
    }
}

#[cfg(test)]
impl AudioPlayer for FixedPosition {
    fn queued(&self) -> usize {
        self.0.lock().unwrap().is_some() as usize
    }
    fn enqueue(&self, _: &Path, _: PlayWindow) -> Result<()> {
        Ok(())
    }
    fn stop(&self) {}
    fn set_volume(&self, _: f32) {}
    fn position(&self) -> Duration {
        Duration::from_secs_f64(self.0.lock().unwrap().unwrap_or(0.0))
    }
}

/// Decode `path` and cut it to `window`: seek to the start (fade-in), stop after the length.
/// The returned source ends at the section end, so the player's queue empties then.
fn windowed_source(path: &Path, window: PlayWindow) -> Result<Box<dyn Source + Send>> {
    let open = || -> Result<Decoder<BufReader<File>>> { Ok(Decoder::new(BufReader::new(File::open(path)?))?) };
    let mut decoder = open()?;
    let mut source: Box<dyn Source + Send> = if window.start.is_zero() {
        Box::new(decoder)
    } else if decoder.try_seek(window.start).is_ok() {
        Box::new(decoder.fade_in(fade_for(window.start)))
    } else {
        // Not seekable: decode and drop the lead-in instead.
        warn!("{:?} is not seekable, skipping to {:?} by decoding", path, window.start);
        Box::new(open()?.skip_duration(window.start).fade_in(fade_for(window.start)))
    };
    if let Some(length) = window.length {
        source = Box::new(source.take_duration(length));
    }
    if (window.gain - 1.0).abs() > f32::EPSILON {
        source = Box::new(source.amplify(window.gain));
    }
    Ok(source)
}

struct RodioPlayer(Player, SegmentStarts);

impl AudioPlayer for RodioPlayer {
    fn queued(&self) -> usize {
        self.0.len()
    }

    fn enqueue(&self, path: &Path, window: PlayWindow) -> Result<()> {
        self.0.append(windowed_source(path, window)?);
        self.1.push(window.start);
        Ok(())
    }

    fn stop(&self) {
        self.0.stop();
        self.1.clear();
    }

    fn set_volume(&self, volume: f32) {
        self.0.set_volume(volume);
    }

    /// rodio's `get_pos` counts from where the sound was appended (after the seek to the window
    /// start) and resets when the next sound starts; `fade_in` / `take_duration` keep it.
    fn position(&self) -> Duration {
        self.1.current(self.0.len()) + self.0.get_pos()
    }
}

fn track_name(path: &Path) -> String {
    path.file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("Unknown")
        .to_string()
}

pub struct MusicManager {
    config: MusicConfig,
    event_bus: SharedEventBus,
    /// Every track file in `playlist_dir` (see `load_playlist`).
    library: Arc<RwLock<Vec<PathBuf>>>,
    /// Event day(s) per track, from `<playlist_dir>/schedule.json` (re-read at each session start).
    schedule: Arc<RwLock<Schedule>>,
    /// This session's tracks: the library minus tracks not on air today, (re)shuffled.
    playlist: Arc<RwLock<Vec<PathBuf>>>,
    current_track: Arc<RwLock<Option<String>>>,
    sink: Arc<RwLock<Option<Arc<dyn AudioPlayer>>>>,
    /// Names and window starts of tracks held by the player; front is the one currently playing.
    queued_names: Arc<RwLock<VecDeque<(String, Duration)>>>,
    /// The playing file and position for the LED loop (see `MusicClock`).
    clock: Arc<MusicClock>,
    playing: Arc<RwLock<bool>>,
    /// Sections from `<playlist_dir>/segments.json`, by file name (tracks without one play whole).
    segments: Arc<RwLock<HashMap<String, Segment>>>,
    /// Linear loudness gain per file name from `<playlist_dir>/loudness.json` (missing = 1.0).
    loudness: Arc<RwLock<HashMap<String, f32>>>,
    cursor: Arc<RwLock<PlaylistCursor>>,
    /// Ducking factor 0..1 from the sound manager, times `config.volume` (1.0 = not ducked).
    duck: Arc<RwLock<f32>>,
    /// The track the last session started with (see `reshuffle_for_session`).
    last_first: Arc<RwLock<Option<PathBuf>>>,
    /// Play only the track the session started with: nothing is queued behind it and its
    /// end is reported once as `MusicTrackEnded` (the arena ends the fight on it).
    single_track: std::sync::atomic::AtomicBool,
    /// `MusicTrackEnded` already published for the current session.
    track_end_reported: std::sync::atomic::AtomicBool,
    /// COOLDOWN fade-out length in seconds (f32 bits; 0 = stop at once). See `with_cooldown_fade_sec`.
    cooldown_fade_sec: std::sync::atomic::AtomicU32,
    /// The running COOLDOWN fade-out task, if any.
    fade: std::sync::Mutex<Option<tokio::task::JoinHandle<()>>>,
}

/// What an arena event does to the music.
#[derive(Debug, PartialEq, Eq)]
enum MusicCue {
    /// Fight ended into COOLDOWN: fade out over the cooldown.
    FadeOut,
    /// Stop for good: FIGHT left for anything but COOLDOWN, or COOLDOWN ended.
    Stop,
    None,
}

/// The fight ends into COOLDOWN (`SessionEnded`, `FIGHT -> COOLDOWN`): the music fades out
/// over the first `music.cooldown_fade_sec` of the cooldown. FIGHT -> any other state stops it at once, and leaving COOLDOWN stops it
/// for good.
fn music_cue(event: &Event) -> MusicCue {
    match event {
        Event::SessionEnded { .. } => MusicCue::FadeOut,
        Event::StateChanged { from, to, .. } if *from == ArenaState::Fight && *to == ArenaState::Cooldown => MusicCue::FadeOut,
        Event::StateChanged { from, .. } if *from == ArenaState::Fight || *from == ArenaState::Cooldown => MusicCue::Stop,
        _ => MusicCue::None,
    }
}

/// Fade gain 1..0 after `elapsed` of a `total` fade (linear).
fn fade_gain(elapsed: Duration, total: Duration) -> f32 {
    if total.is_zero() {
        return 0.0;
    }
    (1.0 - elapsed.as_secs_f32() / total.as_secs_f32()).clamp(0.0, 1.0)
}

impl MusicManager {
    /// Play on `FightStarted`, fade out at the start of COOLDOWN, stop when it ends (`music_cue`).
    pub fn start_event_loop(self: Arc<Self>) {
        let mut rx = self.event_bus.subscribe_named("music");
        tokio::spawn(async move {
            while let Some(event) = rx.recv().await {
                match event {
                    Event::FightStarted { .. } => {
                        self.cancel_fade(true).await;
                        if let Err(e) = self.play().await {
                            tracing::warn!("Failed to start music: {}", e);
                        }
                    }
                    ev => match music_cue(&ev) {
                        MusicCue::FadeOut => self.start_fade().await,
                        MusicCue::Stop => self.stop().await,
                        MusicCue::None => {}
                    },
                }
            }
        });
    }

    pub fn new(config: MusicConfig, event_bus: SharedEventBus) -> Self {
        Self {
            config,
            event_bus,
            library: Arc::new(RwLock::new(Vec::new())),
            schedule: Arc::new(RwLock::new(Schedule::default())),
            playlist: Arc::new(RwLock::new(Vec::new())),
            current_track: Arc::new(RwLock::new(None)),
            sink: Arc::new(RwLock::new(None)),
            queued_names: Arc::new(RwLock::new(VecDeque::new())),
            clock: Arc::default(),
            playing: Arc::new(RwLock::new(false)),
            segments: Arc::new(RwLock::new(HashMap::new())),
            loudness: Arc::new(RwLock::new(HashMap::new())),
            cursor: Arc::new(RwLock::new(PlaylistCursor::default())),
            duck: Arc::new(RwLock::new(1.0)),
            last_first: Arc::new(RwLock::new(None)),
            single_track: std::sync::atomic::AtomicBool::new(false),
            track_end_reported: std::sync::atomic::AtomicBool::new(false),
            cooldown_fade_sec: std::sync::atomic::AtomicU32::new(0f32.to_bits()),
            fade: std::sync::Mutex::new(None),
        }
    }

    /// Fade the music out over `sec` seconds on entering COOLDOWN (`music.cooldown_fade_sec`, at most the
    /// arena's `cooldown_duration_sec`); 0 stops it at once.
    pub fn with_cooldown_fade_sec(self, sec: f32) -> Self {
        self.cooldown_fade_sec.store(sec.max(0.0).to_bits(), std::sync::atomic::Ordering::SeqCst);
        self
    }

    /// Abort a running fade; `restore` puts the player back to the configured (ducked) volume.
    async fn cancel_fade(&self, restore: bool) {
        let handle = self.fade.lock().unwrap().take();
        let Some(handle) = handle else { return };
        let was_running = !handle.is_finished();
        handle.abort();
        if restore {
            if let Some(sink) = self.sink.read().await.as_ref() {
                sink.set_volume(self.config.volume * *self.duck.read().await);
            }
        }
        if was_running {
            debug!("Music fade cancelled (volume restored: {restore})");
        }
    }

    /// Start the linear COOLDOWN fade-out (~100 ms steps from the configured, ducked volume to 0).
    async fn start_fade(self: &Arc<Self>) {
        if !*self.playing.read().await {
            return;
        }
        let total = Duration::from_secs_f32(f32::from_bits(self.cooldown_fade_sec.load(std::sync::atomic::Ordering::SeqCst)));
        if total.is_zero() {
            self.stop().await;
            return;
        }
        {
            let guard = self.fade.lock().unwrap();
            if guard.as_ref().is_some_and(|h| !h.is_finished()) {
                return; // SessionEnded and FIGHT->COOLDOWN both arrive: one fade
            }
        }
        info!("Music fade-out started ({:.1} s)", total.as_secs_f32());
        let me = self.clone();
        let handle = tokio::spawn(async move {
            let start = tokio::time::Instant::now();
            let mut tick = tokio::time::interval(Duration::from_millis(100));
            loop {
                tick.tick().await;
                let gain = fade_gain(start.elapsed(), total);
                if let Some(sink) = me.sink.read().await.as_ref() {
                    sink.set_volume(me.config.volume * *me.duck.read().await * gain);
                }
                if gain <= 0.0 {
                    break;
                }
            }
            info!("Music fade-out finished (silent until COOLDOWN ends)");
        });
        *self.fade.lock().unwrap() = Some(handle);
    }

    /// The play position handle for the LED loop (the beat layer).
    pub fn clock(&self) -> Arc<MusicClock> {
        self.clock.clone()
    }

    /// Single-track mode (see the field). The brain enables it: a fight never changes songs.
    pub fn set_single_track(&self, on: bool) {
        self.single_track.store(on, std::sync::atomic::Ordering::SeqCst);
    }

    /// Duck the music under a sound cue: `factor` 1.0 restores the configured volume.
    pub async fn set_duck(&self, factor: f32) {
        let factor = factor.clamp(0.0, 1.0);
        *self.duck.write().await = factor;
        // During a fade the ramp applies the duck itself on its next step.
        let fading = self.fade.lock().unwrap().as_ref().is_some_and(|h| !h.is_finished());
        if fading {
            return;
        }
        if let Some(sink) = self.sink.read().await.as_ref() {
            sink.set_volume(self.config.volume * factor);
        }
    }

    /// Load playlist from configured directory
    pub async fn load_playlist(&self) -> Result<()> {
        info!("Loading playlist from {:?}", self.config.playlist_dir);

        if !self.config.playlist_dir.exists() {
            warn!(
                "Playlist directory does not exist: {:?}",
                self.config.playlist_dir
            );
            return Ok(());
        }

        let mut tracks = Vec::new();

        for entry in fs::read_dir(&self.config.playlist_dir)? {
            let entry = entry?;
            let path = entry.path();

            if path.is_file() {
                if let Some(ext) = path.extension() {
                    let ext_str = ext.to_string_lossy().to_lowercase();
                    if self.config.formats.contains(&ext_str) {
                        tracks.push(path);
                    }
                }
            }
        }

        if self.config.shuffle {
            let mut rng = thread_rng();
            tracks.shuffle(&mut rng);
        }

        let count = tracks.len();
        *self.library.write().await = tracks.clone();
        *self.playlist.write().await = tracks;

        let segments = load_segments(&self.config.playlist_dir);
        let schedule = load_schedule(&self.config.playlist_dir);
        let loudness = load_loudness(&self.config.playlist_dir);
        info!(
            "Loaded {} tracks to playlist, {} with a section, {} with a loudness gain, {} on only some event days ({:?})",
            count,
            segments.len(),
            loudness.len(),
            schedule.tracks.len(),
            schedule.tracks
        );
        *self.segments.write().await = segments;
        *self.loudness.write().await = loudness;
        *self.schedule.write().await = schedule;
        Ok(())
    }

    /// Build this session's playlist: the tracks on air `today`, reshuffled when shuffle is on.
    pub async fn prepare_session(&self, today: NaiveDate) {
        // A schedule edited since start-up (the simulator's Music days tab, a copy) applies from this fight.
        let fresh = load_schedule(&self.config.playlist_dir);
        if fresh != *self.schedule.read().await {
            info!("schedule.json changed: {} track(s) on only some event days", fresh.tracks.len());
            *self.schedule.write().await = fresh;
        }
        let mut tracks = on_air(&*self.library.read().await, &*self.schedule.read().await, today);
        let held = self.library.read().await.len() - tracks.len();
        if held > 0 {
            info!("{} track(s) not on today's event day ({})", held, today);
        }
        if self.config.shuffle {
            let previous = self.last_first.read().await.clone();
            reshuffle_for_session(&mut tracks, previous.as_deref(), &mut thread_rng());
        }
        *self.playlist.write().await = tracks;
    }

    /// Start playing music from playlist
    pub async fn play(&self) -> Result<()> {
        if *self.playing.read().await {
            info!("Music already playing");
            return Ok(());
        }

        self.prepare_session(arena_today(chrono::Utc::now())).await;

        let playlist = self.playlist.read().await;
        if playlist.is_empty() {
            warn!("Playlist is empty, cannot play");
            return Ok(());
        }

        self.track_end_reported.store(false, std::sync::atomic::Ordering::SeqCst);
        // Start from the beginning of the (re)shuffled playlist
        self.cursor.write().await.reset();
        let track_path = playlist[0].clone();
        drop(playlist); // Release lock
        *self.last_first.write().await = Some(track_path.clone());

        let track_name = track_name(&track_path);

        // The process-wide output stream (opened once; the open can block for seconds while a
        // Bluetooth sink reconnects, so it runs off the async workers).
        let mixer = tokio::task::spawn_blocking(crate::services::shared_mixer::mixer)
            .await
            .context("audio output open task")??;
        let player = Player::connect_new(&mixer);
        player.set_volume(self.config.volume * *self.duck.read().await);
        let player: Arc<dyn AudioPlayer> = Arc::new(RodioPlayer(player, SegmentStarts::default()));

        // Load and play track
        let window = window_for(&*self.segments.read().await, &*self.loudness.read().await, &track_path);
        let enqueued = {
            let (p, path) = (player.clone(), track_path.clone());
            tokio::task::spawn_blocking(move || p.enqueue(&path, window))
                .await
                .map_err(anyhow::Error::from)
                .and_then(|r| r)
        };
        match enqueued {
            Ok(()) => {
                info!("Playing: {}", track_name);

                let names = VecDeque::from([(track_name.clone(), window.start)]);
                self.clock.publish(player.clone(), &names);
                *self.sink.write().await = Some(player);
                *self.queued_names.write().await = names;
                *self.current_track.write().await = Some(track_name.clone());
                *self.playing.write().await = true;

                self.event_bus
                    .publish(Event::MusicStarted { track_name });

                // Queue the following track right away so the transition is gapless.
                self.tick().await;
                Ok(())
            }
            Err(e) => {
                error!("Failed to load track {}: {}", track_name, e);
                self.event_bus.publish(Event::MusicError {
                    error: e.to_string(),
                });
                Err(e)
            }
        }
    }

    /// Keep the next track queued on the player before the current one ends
    /// (wrapping around the playlist) and report track changes. Call periodically;
    /// see `start_advance_loop`.
    pub async fn tick(&self) {
        let sink_guard = self.sink.read().await;
        let Some(player) = sink_guard.as_ref() else {
            return;
        };
        let playing = *self.playing.read().await;
        if !playing {
            return;
        }

        if self.single_track.load(std::sync::atomic::Ordering::SeqCst) {
            if player.queued() == 0
                && !self.track_end_reported.swap(true, std::sync::atomic::Ordering::SeqCst)
            {
                let track_name = self.current_track.read().await.clone().unwrap_or_default();
                info!("Track finished: {}", track_name);
                self.event_bus.publish(Event::MusicTrackEnded { track_name });
            }
            return;
        }

        // Tracks that finished since the last tick drop off the front of the name queue.
        let mut names = self.queued_names.write().await;
        let mut changed = false;
        while names.len() > player.queued() {
            names.pop_front();
            changed = true;
        }
        if changed {
            self.clock.publish(player.clone(), &names);
            if let Some((current, _)) = names.front().cloned() {
                info!("Advancing to: {}", current);
                *self.current_track.write().await = Some(current.clone());
                self.event_bus.publish(Event::MusicStarted { track_name: current });
            }
        }

        let playlist = self.playlist.read().await.clone();
        let segments = self.segments.read().await.clone();
        let loudness = self.loudness.read().await.clone();
        let len = playlist.len();
        // Try each track at most once per tick so a run of broken files cannot spin forever.
        let mut attempts = 0;
        while should_queue_more(playing, names.len()) && attempts < len {
            attempts += 1;
            let Some(idx) = self.cursor.write().await.advance(len) else {
                return;
            };
            let path = &playlist[idx];
            let name = track_name(path);
            let window = window_for(&segments, &loudness, path);
            let enqueued = {
                let (p, path) = (player.clone(), path.clone());
                tokio::task::spawn_blocking(move || p.enqueue(&path, window))
                    .await
                    .map_err(anyhow::Error::from)
                    .and_then(|r| r)
            };
            match enqueued {
                Ok(()) => {
                    names.push_back((name.clone(), window.start));
                    self.clock.publish(player.clone(), &names);
                    if names.len() == 1 {
                        // Queue had fully drained: this track starts immediately.
                        info!("Advancing to: {}", name);
                        *self.current_track.write().await = Some(name.clone());
                        self.event_bus.publish(Event::MusicStarted { track_name: name });
                    }
                }
                Err(e) => {
                    error!("Failed to load track {}: {}", name, e);
                    self.event_bus.publish(Event::MusicError {
                        error: e.to_string(),
                    });
                }
            }
        }
    }

    /// Spawn a background loop that keeps the next track queued.
    pub fn start_advance_loop(self: Arc<Self>) {
        tokio::spawn(async move {
            let mut interval = tokio::time::interval(std::time::Duration::from_millis(250));
            loop {
                interval.tick().await;
                self.tick().await;
            }
        });
    }

    #[cfg(test)]
    pub async fn current_track(&self) -> Option<String> {
        self.current_track.read().await.clone()
    }

    /// Stop music playback
    pub async fn stop(&self) {
        if !*self.playing.read().await {
            return;
        }

        info!("Stopping music");
        self.cancel_fade(false).await;

        if let Some(sink) = self.sink.write().await.take() {
            sink.stop();
        }

        *self.current_track.write().await = None;
        self.queued_names.write().await.clear();
        self.clock.clear();
        *self.playing.write().await = false;

        self.event_bus.publish(Event::MusicStopped);
    }

}

#[cfg(test)]
mod tests {
    use super::{fade_gain, music_cue, MusicCue};
    use crate::core::{ArenaState, Event};
    use chrono::Utc;
    use rand::rngs::StdRng;
    use rand::SeedableRng;

    fn changed(from: ArenaState, to: ArenaState) -> Event {
        Event::StateChanged { from, to, timestamp: Utc::now() }
    }

    #[test]
    fn cooldown_fades_and_every_other_exit_from_fight_stops() {
        assert_eq!(music_cue(&Event::SessionEnded { timestamp: Utc::now() }), MusicCue::FadeOut);
        assert_eq!(music_cue(&changed(ArenaState::Fight, ArenaState::Cooldown)), MusicCue::FadeOut);
        for to in [ArenaState::Standby, ArenaState::Off] {
            assert_eq!(music_cue(&changed(ArenaState::Fight, to)), MusicCue::Stop, "FIGHT -> {to}");
        }
        for to in [ArenaState::Standby, ArenaState::Off, ArenaState::Shout, ArenaState::Fight] {
            assert_eq!(music_cue(&changed(ArenaState::Cooldown, to)), MusicCue::Stop, "COOLDOWN -> {to}");
        }
        assert_eq!(music_cue(&changed(ArenaState::Shout, ArenaState::Fight)), MusicCue::None);
        assert_eq!(music_cue(&changed(ArenaState::Standby, ArenaState::Shout)), MusicCue::None);
        assert_eq!(music_cue(&Event::EnergyFull), MusicCue::None);
    }

    #[test]
    fn fade_gain_is_linear_and_clamped() {
        let total = Duration::from_secs(30);
        assert_eq!(fade_gain(Duration::ZERO, total), 1.0);
        assert!((fade_gain(Duration::from_secs(15), total) - 0.5).abs() < 1e-6);
        assert_eq!(fade_gain(Duration::from_secs(99), total), 0.0);
        assert_eq!(fade_gain(Duration::ZERO, Duration::ZERO), 0.0);
    }

    fn tracks(n: usize) -> Vec<PathBuf> {
        (0..n).map(|i| PathBuf::from(format!("t{i}.m4a"))).collect()
    }

    #[test]
    fn a_new_session_never_starts_with_the_previous_first_track() {
        let mut rng = StdRng::seed_from_u64(7);
        let prev = PathBuf::from("t0.m4a");
        for _ in 0..200 {
            let mut t = tracks(5);
            reshuffle_for_session(&mut t, Some(&prev), &mut rng);
            assert_ne!(t[0], prev);
            assert_eq!(t.len(), 5);
        }
    }

    #[test]
    fn reshuffling_varies_the_first_track_and_keeps_every_track() {
        let mut rng = StdRng::seed_from_u64(1);
        let mut firsts = std::collections::HashSet::new();
        for _ in 0..100 {
            let mut t = tracks(8);
            reshuffle_for_session(&mut t, None, &mut rng);
            firsts.insert(t[0].clone());
            let mut sorted = t.clone();
            sorted.sort();
            assert_eq!(sorted, tracks(8));
        }
        assert!(firsts.len() >= 6, "first track should vary, got {}", firsts.len());
    }

    #[test]
    fn a_single_track_playlist_is_left_alone() {
        let mut rng = StdRng::seed_from_u64(3);
        let mut t = tracks(1);
        reshuffle_for_session(&mut t, Some(Path::new("t0.m4a")), &mut rng);
        assert_eq!(t, tracks(1));
        let mut empty: Vec<PathBuf> = vec![];
        reshuffle_for_session(&mut empty, None, &mut rng);
        assert!(empty.is_empty());
    }

    use super::*;

    #[test]
    fn stream_errors_are_rate_limited() {
        let logged = (0..1_000_000u64).filter(|&n| should_log_stream_error(n)).count();
        assert!(should_log_stream_error(0) && should_log_stream_error(2));
        assert!(logged <= 3 + 20, "logged {logged} of a million errors");
    }

    #[test]
    fn cursor_advances_and_wraps() {
        let mut c = PlaylistCursor::default();
        assert_eq!(c.advance(3), Some(1));
        assert_eq!(c.advance(3), Some(2));
        assert_eq!(c.advance(3), Some(0));
    }

    #[test]
    fn cursor_single_track_loops() {
        let mut c = PlaylistCursor::default();
        assert_eq!(c.advance(1), Some(0));
        assert_eq!(c.advance(1), Some(0));
    }

    #[test]
    fn cursor_empty_playlist() {
        let mut c = PlaylistCursor::default();
        assert_eq!(c.advance(0), None);
    }

    #[test]
    fn cursor_reset() {
        let mut c = PlaylistCursor::default();
        c.advance(4);
        c.reset();
        assert_eq!(c.index(), 0);
    }

    #[test]
    fn queue_more_decision() {
        assert!(should_queue_more(true, 0));
        assert!(should_queue_more(true, 1));
        assert!(!should_queue_more(true, 2));
        assert!(!should_queue_more(false, 0));
    }

    use std::sync::Mutex;

    /// Fake player: `queue` mirrors the rodio queue; tests pop to simulate a track ending.
    #[derive(Default)]
    struct FakePlayer {
        queue: Mutex<Vec<PathBuf>>,
        windows: Mutex<Vec<PlayWindow>>,
        fail: Mutex<Vec<PathBuf>>,
        volume: Mutex<f32>,
        /// Position in the sound playing (rodio's `get_pos`); the window start is added on top.
        pos: Mutex<Duration>,
        starts: SegmentStarts,
    }

    impl AudioPlayer for Arc<FakePlayer> {
        fn queued(&self) -> usize {
            self.queue.lock().unwrap().len()
        }
        fn enqueue(&self, path: &Path, window: PlayWindow) -> Result<()> {
            if self.fail.lock().unwrap().iter().any(|p| p == path) {
                anyhow::bail!("bad file");
            }
            self.queue.lock().unwrap().push(path.to_path_buf());
            self.windows.lock().unwrap().push(window);
            self.starts.push(window.start);
            Ok(())
        }
        fn stop(&self) {
            self.queue.lock().unwrap().clear();
            self.starts.clear();
        }
        fn set_volume(&self, volume: f32) {
            *self.volume.lock().unwrap() = volume;
        }
        fn position(&self) -> Duration {
            self.starts.current(self.queued()) + *self.pos.lock().unwrap()
        }
    }

    impl FakePlayer {
        fn finish_current(&self) {
            self.queue.lock().unwrap().remove(0);
        }
        fn names(&self) -> Vec<String> {
            self.queue.lock().unwrap().iter().map(|p| track_name(p)).collect()
        }
    }

    async fn manager(tracks: &[&str]) -> (MusicManager, Arc<FakePlayer>) {
        let cfg = MusicConfig {
            playlist_dir: PathBuf::from("."),
            formats: vec![],
            shuffle: false,
            volume: 1.0,
            ..Default::default()
        };
        let m = MusicManager::new(cfg, Arc::new(crate::core::EventBus::new(16)));
        *m.playlist.write().await = tracks.iter().map(PathBuf::from).collect();
        let fake = Arc::new(FakePlayer::default());
        // Simulate play(): first track queued, cursor at 0.
        fake.enqueue(Path::new(tracks[0]), PlayWindow::default()).unwrap();
        let player: Arc<dyn AudioPlayer> = Arc::new(fake.clone());
        let names = VecDeque::from([(track_name(Path::new(tracks[0])), Duration::ZERO)]);
        m.clock.publish(player.clone(), &names);
        *m.sink.write().await = Some(player);
        *m.queued_names.write().await = names;
        *m.current_track.write().await = Some(track_name(Path::new(tracks[0])));
        *m.playing.write().await = true;
        (m, fake)
    }

    #[tokio::test]
    async fn set_duck_scales_configured_volume_and_restores() {
        let (m, fake) = manager(&["a.mp3"]).await;
        m.set_duck(0.25).await;
        assert_eq!(*fake.volume.lock().unwrap(), 0.25);
        m.set_duck(1.0).await;
        assert_eq!(*fake.volume.lock().unwrap(), 1.0);
        m.set_duck(7.0).await; // clamped
        assert_eq!(*fake.volume.lock().unwrap(), 1.0);
    }

    async fn faded(tracks: &[&str], sec: f32) -> (Arc<MusicManager>, Arc<FakePlayer>) {
        let (m, fake) = manager(tracks).await;
        (Arc::new(m.with_cooldown_fade_sec(sec)), fake)
    }

    fn vol(f: &FakePlayer) -> f32 {
        *f.volume.lock().unwrap()
    }

    #[tokio::test(start_paused = true)]
    async fn cooldown_ramp_is_monotonic_from_full_to_silent_and_respects_the_duck() {
        let (m, fake) = faded(&["a.mp3"], 10.0).await;
        m.set_duck(0.5).await;
        assert_eq!(vol(&fake), 0.5);
        m.start_fade().await;
        let mut last = f32::MAX;
        let mut seen_mid = false;
        for _ in 0..110 {
            tokio::time::sleep(Duration::from_millis(100)).await;
            let v = vol(&fake);
            assert!(v <= last + 1e-6, "volume rose: {last} -> {v}");
            assert!(v <= 0.5 + 1e-6, "above the ducked volume: {v}");
            seen_mid |= v > 0.2 && v < 0.3;
            last = v;
        }
        assert!(seen_mid, "ramp passed the middle");
        assert_eq!(vol(&fake), 0.0);
        assert!(*m.playing.read().await, "silent but still playing until COOLDOWN ends");
        // a second trigger (SessionEnded + StateChanged) does not restart it
        m.start_fade().await;
        assert_eq!(vol(&fake), 0.0);
    }

    #[tokio::test(start_paused = true)]
    async fn leaving_cooldown_stops_for_good_and_a_new_fight_restores_the_volume() {
        let (m, fake) = faded(&["a.mp3"], 10.0).await;
        m.start_fade().await;
        tokio::time::sleep(Duration::from_secs(4)).await;
        assert!(vol(&fake) < 1.0);
        // state leaves COOLDOWN
        m.stop().await;
        let frozen = vol(&fake);
        tokio::time::sleep(Duration::from_secs(20)).await;
        assert_eq!(vol(&fake), frozen, "the ramp is dead after stop");
        assert!(fake.queue.lock().unwrap().is_empty(), "nothing audible");
        assert!(!*m.playing.read().await);

        // a new fight arriving mid-fade restores the volume (play() sets it on a fresh player)
        let (m, fake) = faded(&["a.mp3"], 10.0).await;
        m.start_fade().await;
        tokio::time::sleep(Duration::from_secs(4)).await;
        m.cancel_fade(true).await;
        assert_eq!(vol(&fake), 1.0);
        tokio::time::sleep(Duration::from_secs(20)).await;
        assert_eq!(vol(&fake), 1.0, "no ramp left running");
    }

    #[tokio::test(start_paused = true)]
    async fn fight_to_standby_stops_at_once_and_zero_fade_stops_on_cooldown() {
        let (m, fake) = faded(&["a.mp3"], 10.0).await;
        assert_eq!(music_cue(&changed(ArenaState::Fight, ArenaState::Standby)), MusicCue::Stop);
        m.stop().await;
        assert!(fake.queue.lock().unwrap().is_empty());
        assert!(!*m.playing.read().await);

        let (m, fake) = faded(&["a.mp3"], 0.0).await;
        m.start_fade().await;
        assert!(fake.queue.lock().unwrap().is_empty());
        assert!(!*m.playing.read().await);
    }

    #[tokio::test]
    async fn tick_queues_next_before_current_ends() {
        let (m, fake) = manager(&["a.mp3", "b.mp3", "c.mp3"]).await;
        m.tick().await;
        assert_eq!(fake.names(), ["a.mp3", "b.mp3"]);
        // Idempotent while both are queued.
        m.tick().await;
        assert_eq!(fake.names(), ["a.mp3", "b.mp3"]);
        assert_eq!(m.current_track().await.as_deref(), Some("a.mp3"));
    }

    #[tokio::test]
    async fn tick_reports_track_change_and_refills() {
        let (m, fake) = manager(&["a.mp3", "b.mp3", "c.mp3"]).await;
        m.tick().await;
        let mut rx = m.event_bus.subscribe();
        fake.finish_current();
        m.tick().await;
        assert_eq!(m.current_track().await.as_deref(), Some("b.mp3"));
        assert_eq!(fake.names(), ["b.mp3", "c.mp3"]);
        assert!(matches!(rx.try_recv(), Some(Event::MusicStarted { track_name }) if track_name == "b.mp3"));
    }

    #[tokio::test]
    async fn tick_wraps_and_single_track_loops() {
        let (m, fake) = manager(&["a.mp3"]).await;
        m.tick().await;
        assert_eq!(fake.names(), ["a.mp3", "a.mp3"]);
        fake.finish_current();
        m.tick().await;
        assert_eq!(fake.names(), ["a.mp3", "a.mp3"]);
    }

    #[tokio::test]
    async fn tick_recovers_from_fully_drained_queue() {
        let (m, fake) = manager(&["a.mp3", "b.mp3"]).await;
        fake.finish_current(); // late tick: queue ran dry
        m.tick().await;
        assert_eq!(fake.names(), ["b.mp3", "a.mp3"]);
        assert_eq!(m.current_track().await.as_deref(), Some("b.mp3"));
    }

    #[tokio::test]
    async fn tick_skips_broken_tracks_and_does_not_spin() {
        let (m, fake) = manager(&["a.mp3", "bad.mp3", "c.mp3"]).await;
        fake.fail.lock().unwrap().push(PathBuf::from("bad.mp3"));
        m.tick().await;
        assert_eq!(fake.names(), ["a.mp3", "c.mp3"]);
        // All broken: terminates.
        let (m, fake) = manager(&["a.mp3", "bad.mp3"]).await;
        fake.fail.lock().unwrap().push(PathBuf::from("a.mp3"));
        fake.fail.lock().unwrap().push(PathBuf::from("bad.mp3"));
        m.tick().await;
    }

    #[tokio::test]
    async fn tick_noop_when_not_playing() {
        let (m, fake) = manager(&["a.mp3", "b.mp3"]).await;
        *m.playing.write().await = false;
        m.tick().await;
        assert_eq!(fake.names(), ["a.mp3"]);
    }

    #[tokio::test]
    async fn single_track_reports_the_end_once_and_never_queues_more() {
        let (m, fake) = manager(&["a.mp3", "b.mp3"]).await;
        m.set_single_track(true);
        let mut rx = m.event_bus.subscribe();
        m.tick().await;
        assert_eq!(fake.names(), ["a.mp3"], "no following track is queued");
        assert!(rx.try_recv().is_none(), "still playing");
        fake.finish_current();
        m.tick().await;
        m.tick().await;
        assert!(matches!(rx.try_recv(), Some(Event::MusicTrackEnded { track_name }) if track_name == "a.mp3"));
        assert!(rx.try_recv().is_none(), "reported once");
        assert!(fake.names().is_empty(), "the song is never replaced");
    }

    fn seg(start: f64, end: Option<f64>) -> Segment {
        Segment { start, end }
    }

    #[test]
    fn no_segment_plays_the_whole_track() {
        assert_eq!(PlayWindow::from_segment(None), PlayWindow::default());
        assert!(PlayWindow::default().is_whole());
    }

    #[test]
    fn a_segment_becomes_start_and_length() {
        let w = PlayWindow::from_segment(Some(&seg(62.5, Some(180.0))));
        assert_eq!(w.start, Duration::from_secs_f64(62.5));
        assert_eq!(w.length, Some(Duration::from_secs_f64(117.5)));
        let open = PlayWindow::from_segment(Some(&seg(38.74, None)));
        assert_eq!(open.start, Duration::from_secs_f64(38.74));
        assert_eq!(open.length, None, "null end plays to the end of the file");
        assert!(!open.is_whole());
    }

    #[test]
    fn a_nonsense_segment_plays_the_whole_track() {
        for s in [seg(f64::NAN, None), seg(10.0, Some(10.5)), seg(10.0, Some(5.0)), seg(1.0, Some(f64::NAN))] {
            assert!(PlayWindow::from_segment(Some(&s)).is_whole(), "{s:?}");
        }
        assert_eq!(PlayWindow::from_segment(Some(&seg(-3.0, None))), PlayWindow::default());
    }

    #[test]
    fn segments_json_parses_and_ignores_the_suggested_flag_and_bad_entries() {
        let m = parse_segments(
            r#"{"a.mp3": {"start": 12.5, "end": 99, "suggested": true},
                "b.mp3": {"start": 3, "end": null},
                "c.mp3": {"start": "x"},
                "d.mp3": {"end": 40}}"#,
        );
        assert_eq!(m["a.mp3"], seg(12.5, Some(99.0)));
        assert_eq!(m["b.mp3"], seg(3.0, None));
        assert!(!m.contains_key("c.mp3"), "a bad entry is skipped");
        assert_eq!(m["d.mp3"], seg(0.0, Some(40.0)));
        assert!(parse_segments("not json").is_empty());
        assert!(parse_segments("[1]").is_empty());
    }

    #[test]
    fn loudness_gain_parses_applies_and_the_repo_file_is_level() {
        let g = parse_loudness(r#"{"a.mp3": {"gain_db": -6.0206, "lufs": -8}, "b.mp3": {"gain_db": null}, "c.mp3": {"gain_db": 99}, "d.mp3": {}}"#);
        assert!((g["a.mp3"] - 0.5).abs() < 1e-3, "-6.02 dB is half amplitude: {}", g["a.mp3"]);
        assert_eq!(g.len(), 1, "bad entries are skipped: {g:?}");
        assert!(parse_loudness("nope").is_empty());
        let w = window_for(&HashMap::new(), &g, Path::new("/x/a.mp3"));
        assert!((w.gain - 0.5).abs() < 1e-3);
        assert_eq!(window_for(&HashMap::new(), &g, Path::new("/x/zzz.mp3")).gain, 1.0);
        // The shipped file: every entry parses and, after gain, is within 1 LU of -14 or at its peak cap.
        let raw = include_str!("../../../music/loudness.json");
        let all: HashMap<String, serde_json::Value> = serde_json::from_str(raw).unwrap();
        assert_eq!(parse_loudness(raw).len(), all.len());
        for (name, e) in &all {
            let (lufs, peak, gain) = (e["lufs"].as_f64().unwrap(), e["peak_dbtp"].as_f64().unwrap(), e["gain_db"].as_f64().unwrap());
            let at_cap = (peak + gain + 1.0).abs() < 0.05;
            assert!((lufs + gain + 14.0).abs() <= 1.0 || at_cap, "{name} not level: {}", lufs + gain);
            assert!(peak + gain <= -0.95, "{name} peaks over -1 dBTP after gain");
        }
    }

    #[test]
    fn gain_scales_the_decoded_samples() {
        let rate = 8000u32;
        let samples: Vec<i16> = (0..rate).map(|i| ((i % 100) as i16 - 50) * 100).collect();
        let mut wav = Vec::new();
        wav.extend_from_slice(b"RIFF");
        wav.extend_from_slice(&(36 + samples.len() as u32 * 2).to_le_bytes());
        wav.extend_from_slice(b"WAVEfmt ");
        wav.extend_from_slice(&16u32.to_le_bytes());
        wav.extend_from_slice(&1u16.to_le_bytes());
        wav.extend_from_slice(&1u16.to_le_bytes());
        wav.extend_from_slice(&rate.to_le_bytes());
        wav.extend_from_slice(&(rate * 2).to_le_bytes());
        wav.extend_from_slice(&2u16.to_le_bytes());
        wav.extend_from_slice(&16u16.to_le_bytes());
        wav.extend_from_slice(b"data");
        wav.extend_from_slice(&(samples.len() as u32 * 2).to_le_bytes());
        for s in &samples {
            wav.extend_from_slice(&s.to_le_bytes());
        }
        let path = std::env::temp_dir().join(format!("sw-gain-{}.wav", std::process::id()));
        fs::write(&path, &wav).unwrap();
        let plain: Vec<f32> = windowed_source(&path, PlayWindow::default()).unwrap().collect();
        let half: Vec<f32> = windowed_source(&path, PlayWindow { gain: 0.5, ..PlayWindow::default() }).unwrap().collect();
        assert_eq!(plain.len(), half.len());
        let (a, b): (f32, f32) = (plain.iter().map(|x| x.abs()).fold(0.0, f32::max), half.iter().map(|x| x.abs()).fold(0.0, f32::max));
        assert!(a > 0.1 && (b / a - 0.5).abs() < 0.01, "peak {a} -> {b}");
        fs::remove_file(&path).ok();
    }

    #[test]
    fn window_lookup_is_by_file_name_and_the_repo_file_parses() {
        let m = parse_segments(r#"{"a.mp3": {"start": 5, "end": 20}}"#);
        assert_eq!(window_for(&m, &HashMap::new(), Path::new("/some/dir/a.mp3")).length, Some(Duration::from_secs(15)));
        assert!(window_for(&m, &HashMap::new(), Path::new("/some/dir/z.mp3")).is_whole());
        // Every entry of the shipped file parses (a track without an entry plays whole, e.g.
        // Naruto Heavy Violence since Yarden's listening pass 5da125c).
        let raw = include_str!("../../../music/segments.json");
        let entries = serde_json::from_str::<serde_json::Map<String, serde_json::Value>>(raw).unwrap().len();
        let shipped = parse_segments(raw);
        assert!(shipped.len() >= 15, "the repo file has its sections");
        assert_eq!(shipped.len(), entries, "every entry parses");
        // Yarden 5.12: fight songs play to their real end; only a start he chose is trimmed.
        for (name, seg) in &shipped {
            assert_eq!(seg.end, None, "{name}: no end cuts");
            assert!(seg.start > 0.0, "{name}: an entry without a start trim is not needed");
            let w = PlayWindow::from_segment(Some(seg));
            assert_eq!((w.start, w.length), (Duration::from_secs_f64(seg.start), None), "{name} plays from its start to the end");
        }
    }

    #[tokio::test]
    async fn queued_tracks_get_their_own_window() {
        let (m, fake) = manager(&["a.mp3", "b.mp3", "c.mp3"]).await;
        *m.segments.write().await = parse_segments(r#"{"b.mp3": {"start": 30, "end": 90}}"#);
        m.tick().await;
        let w = fake.windows.lock().unwrap().clone();
        assert!(w[0].is_whole(), "a.mp3 was queued by the test helper");
        assert_eq!(w[1].start, Duration::from_secs(30));
        assert_eq!(w[1].length, Some(Duration::from_secs(60)));
    }

    /// The clock reports the file playing and its position in the file: the player's position
    /// plus the window start; it follows a gapless change before the tick reports it, and is
    /// cleared on stop.
    #[tokio::test]
    async fn clock_adds_the_window_start_and_clears_on_stop() {
        let (m, fake) = manager(&["a.mp3", "b.mp3"]).await;
        let clock = m.clock();
        *m.segments.write().await = parse_segments(r#"{"b.mp3": {"start": 62.5, "end": 180}}"#);
        *fake.pos.lock().unwrap() = Duration::from_millis(3_250);
        assert_eq!(clock.now(), Some((Arc::from("a.mp3"), 3.25)), "whole track: no offset");

        m.tick().await; // queues b.mp3 behind a.mp3
        assert_eq!(clock.now().unwrap().0.as_ref(), "a.mp3", "a queued track is not the playing one");

        // a.mp3 ends; the player moves on and restarts its position before the tick pops the name
        fake.finish_current();
        *fake.pos.lock().unwrap() = Duration::from_millis(100);
        assert_eq!(clock.now(), Some((Arc::from("b.mp3"), 62.6)), "the window start is added at once");
        m.tick().await;
        assert_eq!(clock.now(), Some((Arc::from("b.mp3"), 62.6)));

        m.stop().await;
        assert_eq!(clock.now(), None, "stop clears the clock");
        assert_eq!(fake.position(), Duration::ZERO + *fake.pos.lock().unwrap(), "stop drops the window starts");
    }

    /// The player's queue drained (the song ended, not yet reported): no position.
    #[tokio::test]
    async fn clock_is_empty_when_the_player_holds_nothing() {
        let (m, fake) = manager(&["a.mp3"]).await;
        m.set_single_track(true);
        assert!(m.clock().now().is_some());
        fake.finish_current();
        assert_eq!(m.clock().now(), None);
    }

    #[tokio::test]
    async fn load_playlist_reads_segments_json_next_to_the_tracks() {
        let dir = std::env::temp_dir().join(format!("sw-music-seg-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("a.mp3"), b"x").unwrap();
        fs::write(dir.join("segments.json"), r#"{"a.mp3": {"start": 7, "end": null}}"#).unwrap();
        let cfg = MusicConfig { playlist_dir: dir.clone(), formats: vec!["mp3".into()], shuffle: false, volume: 1.0, ..Default::default() };
        let m = MusicManager::new(cfg, Arc::new(crate::core::EventBus::new(16)));
        m.load_playlist().await.unwrap();
        assert_eq!(m.segments.read().await["a.mp3"], seg(7.0, None));
        fs::remove_dir_all(&dir).ok();
    }

    fn day(s: &str) -> NaiveDate {
        NaiveDate::parse_from_str(s, "%Y-%m-%d").unwrap()
    }

    const TWO_DAYS: &str = r#"{"days": ["2026-12-09", "2026-12-11"], "tracks": {"b.mp3": ["2026-12-11"], "c.mp3": ["2026-12-09"]}}"#;

    #[test]
    fn schedule_parses_days_and_skips_bad_entries() {
        let s = parse_schedule(
            r#"{"days": ["2026-12-09", "x"], "tracks": {"b.mp3": ["2026-12-11", "2026-12-11"], "c.mp3": "2026-12-11", "d.mp3": [], "e.mp3": ["11.12"]}}"#,
        );
        assert_eq!(s.days, vec![day("2026-12-09"), day("2026-12-11")], "a track's day joins the event days");
        assert_eq!(s.tracks.len(), 1, "c, d, e have no valid day list: they play every day");
        assert_eq!(s.tracks["b.mp3"], vec![day("2026-12-11")]);
        assert_eq!(parse_schedule("not json"), Schedule::default());
        assert_eq!(parse_schedule(r#"{"b.mp3": "2026-12-11"}"#).tracks.len(), 0, "the old from-date format is not read");
    }

    #[test]
    fn strict_days_only() {
        let d = |s: &str| parse_day(&serde_json::Value::String(s.into()));
        assert_eq!(d("2026-12-09"), Some(day("2026-12-09")));
        assert_eq!(d("2028-02-29"), Some(day("2028-02-29")), "a leap day is a day");
        for bad in ["2026-12-9", " 2026-12-11", "2026-12-11 ", "+2026-12-11", "-2026-12-11", "2026-02-31", "2026-13-01", "2027-02-29",
                    "0000-01-01", "2026-W50-3", "2026-12-11T00:00", "20261211", "2026/12/11", "２０２６-12-11", "2026-12-11\n"] {
            assert_eq!(d(bad), None, "{:?} is not a day", bad);
        }
        assert_eq!(parse_day(&serde_json::json!(20261211)), None);
    }

    /// The event day flips at Israeli midnight (UTC+2 in winter, UTC+3 in summer), not at the station's zone's midnight.
    #[test]
    fn today_is_the_date_in_jerusalem() {
        use chrono::TimeZone;
        let at = |y, mo, d, h, mi, s| arena_today(chrono::Utc.with_ymd_and_hms(y, mo, d, h, mi, s).unwrap());
        assert_eq!(at(2026, 12, 10, 21, 59, 59), day("2026-12-10"), "Thursday 23:59:59 in Jerusalem is still 10.12");
        assert_eq!(at(2026, 12, 10, 22, 0, 0), day("2026-12-11"), "00:00 in Jerusalem (22:00 UTC) is 11.12");
        assert_eq!(at(2026, 12, 11, 1, 0, 0), day("2026-12-11"));
        assert_eq!(at(2026, 7, 1, 20, 59, 59), day("2026-07-01"), "summer time: UTC+3");
        assert_eq!(at(2026, 7, 1, 21, 0, 0), day("2026-07-02"));
        let s = parse_schedule(TWO_DAYS);
        assert_eq!(s.event_day(at(2026, 12, 10, 21, 59, 59)), Some(day("2026-12-09")));
        assert_eq!(s.event_day(at(2026, 12, 10, 22, 0, 0)), Some(day("2026-12-11")));
    }

    #[test]
    fn a_date_maps_to_the_event_day_that_has_started() {
        let s = parse_schedule(TWO_DAYS);
        for (today, ev) in [("2026-12-01", "2026-12-09"), ("2026-12-09", "2026-12-09"), ("2026-12-10", "2026-12-09"), ("2026-12-11", "2026-12-11"), ("2027-01-01", "2026-12-11")] {
            assert_eq!(s.event_day(day(today)), Some(day(ev)), "{}", today);
        }
        assert_eq!(Schedule::default().event_day(day("2026-12-09")), None);
    }

    #[test]
    fn a_track_plays_only_on_its_days() {
        let all: Vec<PathBuf> = ["a.mp3", "b.mp3", "c.mp3"].iter().map(PathBuf::from).collect();
        let s = parse_schedule(TWO_DAYS);
        let p = |v: &[&str]| v.iter().map(PathBuf::from).collect::<Vec<_>>();
        assert_eq!(on_air(&all, &s, day("2026-12-09")), p(&["a.mp3", "c.mp3"]), "day 1: c is day-1 only, b waits for day 2");
        assert_eq!(on_air(&all, &s, day("2026-12-10")), p(&["a.mp3", "c.mp3"]), "Thursday is still day 1");
        assert_eq!(on_air(&all, &s, day("2026-12-11")), p(&["a.mp3", "b.mp3"]), "day 2: c is gone");
        assert_eq!(on_air(&all, &s, day("2026-12-12")), p(&["a.mp3", "b.mp3"]));
        assert_eq!(on_air(&all, &Schedule::default(), day("2026-12-11")), all, "no schedule: everything");
    }

    #[test]
    fn when_no_track_is_on_air_all_of_them_play() {
        let all: Vec<PathBuf> = ["b.mp3"].iter().map(PathBuf::from).collect();
        let s = parse_schedule(TWO_DAYS);
        assert_eq!(on_air(&all, &s, day("2026-12-09")), all, "silence would be worse");
    }

    #[test]
    fn the_repo_schedule_parses_and_keeps_days_2_tracks_off_day_1() {
        let s = parse_schedule(include_str!("../../../music/schedule.json"));
        assert_eq!(s.days, vec![day("2026-12-09"), day("2026-12-11")]);
        assert!(!s.tracks.is_empty());
        assert!(!s.plays_on("29-propellerheads-spybreak-matrix.mp3", day("2026-12-09")));
        assert!(s.plays_on("29-propellerheads-spybreak-matrix.mp3", day("2026-12-11")));
        assert!(s.plays_on("01-doom-rip-and-tear.mp3", day("2026-12-09")));
    }

    #[tokio::test]
    async fn a_session_plays_only_tracks_on_air_that_day() {
        let dir = std::env::temp_dir().join(format!("sw-music-sched-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        for f in ["a.mp3", "b.mp3", "c.mp3"] {
            fs::write(dir.join(f), b"x").unwrap();
        }
        fs::write(dir.join("schedule.json"), TWO_DAYS).unwrap();
        let cfg = MusicConfig { playlist_dir: dir.clone(), formats: vec!["mp3".into()], shuffle: true, volume: 1.0, ..Default::default() };
        let m = MusicManager::new(cfg, Arc::new(crate::core::EventBus::new(16)));
        m.load_playlist().await.unwrap();
        let names = |v: &Vec<PathBuf>| { let mut n: Vec<String> = v.iter().map(|p| track_name(p)).collect(); n.sort(); n };
        for _ in 0..20 {
            m.prepare_session(day("2026-12-09")).await;
            assert_eq!(names(&*m.playlist.read().await), vec!["a.mp3", "c.mp3"]);
        }
        m.prepare_session(day("2026-12-11")).await;
        assert_eq!(names(&*m.playlist.read().await), vec!["a.mp3", "b.mp3"]);
        // An edit after start-up (c moved to both days) applies from the next session, no restart.
        fs::write(dir.join("schedule.json"), r#"{"days": ["2026-12-09", "2026-12-11"], "tracks": {"b.mp3": ["2026-12-11"]}}"#).unwrap();
        m.prepare_session(day("2026-12-11")).await;
        assert_eq!(names(&*m.playlist.read().await), vec!["a.mp3", "b.mp3", "c.mp3"]);
        m.prepare_session(day("2026-12-09")).await;
        assert_eq!(names(&*m.playlist.read().await), vec!["a.mp3", "c.mp3"]);
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn windowed_source_cuts_a_wav_to_the_section() {
        // 4 s of mono 8 kHz 16-bit PCM, a rising ramp so the first sample shows where it started.
        let rate = 8000u32;
        let samples: Vec<i16> = (0..rate as i32 * 4).map(|i| (i / 8) as i16).collect();
        let mut wav = Vec::new();
        wav.extend_from_slice(b"RIFF");
        wav.extend_from_slice(&(36 + samples.len() as u32 * 2).to_le_bytes());
        wav.extend_from_slice(b"WAVEfmt ");
        for v in [16u32, 0x0001_0001, rate, rate * 2, 0x0010_0002] {
            wav.extend_from_slice(&v.to_le_bytes());
        }
        wav.extend_from_slice(b"data");
        wav.extend_from_slice(&(samples.len() as u32 * 2).to_le_bytes());
        for s in &samples {
            wav.extend_from_slice(&s.to_le_bytes());
        }
        let path = std::env::temp_dir().join(format!("sw-window-{}.wav", std::process::id()));
        fs::write(&path, &wav).unwrap();

        let whole = windowed_source(&path, PlayWindow::default()).unwrap().count();
        assert_eq!(whole, rate as usize * 4);
        let w = PlayWindow { start: Duration::from_secs(1), length: Some(Duration::from_secs(2)), ..PlayWindow::default() };
        let n = windowed_source(&path, w).unwrap().count();
        assert!((n as i64 - rate as i64 * 2).abs() <= 8, "section is 2 s long, got {n} samples");
        let open_end = PlayWindow { start: Duration::from_secs(3), ..PlayWindow::default() };
        let n = windowed_source(&path, open_end).unwrap().count();
        assert!((n as i64 - rate as i64).abs() <= 8, "from 3 s to the end of 4 s, got {n}");
        // A lead-in trim (start <= 2 s) is at full level 0.1 s in; a later start is still fading in.
        let level_at = |start: u64| {
            let w = PlayWindow { start: Duration::from_secs(start), ..PlayWindow::default() };
            let s: Vec<f32> = windowed_source(&path, w).unwrap().take(rate as usize / 10 + 1).collect();
            let full: Vec<f32> = windowed_source(&path, PlayWindow::default()).unwrap()
                .skip((start * rate as u64) as usize + rate as usize / 10).take(1).collect();
            s[rate as usize / 10] / full[0]
        };
        assert!(level_at(1) > 0.95, "lead-in trim faded: {}", level_at(1));
        assert!(level_at(3) < 0.3, "a cut inside the music must fade in: {}", level_at(3));
        fs::remove_file(&path).ok();
    }
}
