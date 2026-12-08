use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use cpal::{Stream, StreamConfig, BufferSize};
use crate::services::diagnostics::counters::AudioInputStats;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::RwLock;
use tracing::{error, info, warn};
use anyhow::{Context, Result};

use earshot::Detector;

use super::audio_source;
use super::tuning::{TuningBase, TuningState};
use super::adaptive::{self, AmbientTracker};
use super::shout_detector::ShoutDetector;
use super::shout_meter::{MeterMode, ShoutLevelMeter};
use super::session_recorder::{disk_free_bytes, sanitize_label, RecordStatus, SessionParams, SessionRecorder};
use super::audio_frontend::{ClipOutput, ClipRecorder, FrameFeatures, FrontEnd, FrontEndConfig};

use crate::config::AudioConfig;
use crate::core::{ArenaState, Event, SharedEventBus};

pub struct AudioManager {
    config: Arc<RwLock<AudioConfig>>,
    /// Values the live tuning resets to: the config as loaded, or as last saved to disk.
    tuning_base: TuningBase<AudioConfig>,
    store: Option<Arc<super::config_store::ConfigStore>>,
    event_bus: SharedEventBus,
    _stream: Arc<RwLock<Option<Stream>>>,
    connected: Arc<AtomicBool>,
    current_level_db: Arc<RwLock<f32>>,
    frontend: Arc<std::sync::Mutex<Option<FrontEnd>>>,
    features_tx: tokio::sync::watch::Sender<Option<FrameFeatures>>,
    actual_sample_rate: Arc<RwLock<u32>>,
    actual_channels: Arc<RwLock<u16>>,
    recorder: SessionRecorder,
    /// Arena state as last announced on the bus (selects the meter range; none in STANDBY).
    arena_state: Arc<std::sync::Mutex<ArenaState>>,
    arena_follower: AtomicBool,
    /// The shout detector task runs once; it outlives capture restarts.
    detector_running: AtomicBool,
    /// The sensor station's feed replaces the local microphone (`attach_external`).
    external_feed: AtomicBool,
    /// Callback / sample / error counters (performance diagnostics).
    input_stats: Arc<AudioInputStats>,
}

impl AudioManager {
    pub fn new(config: AudioConfig, event_bus: SharedEventBus) -> Self {
        let tuning_base = TuningBase::new(config.clone());
        let config = Arc::new(RwLock::new(config));

        Self {
            config,
            tuning_base,
            store: None,
            event_bus,
            _stream: Arc::new(RwLock::new(None)),
            connected: Arc::new(AtomicBool::new(false)),
            current_level_db: Arc::new(RwLock::new(-100.0)),
            frontend: Arc::new(std::sync::Mutex::new(None)),
            features_tx: tokio::sync::watch::channel(None).0,
            actual_sample_rate: Arc::new(RwLock::new(16000)),
            actual_channels: Arc::new(RwLock::new(1)),
            recorder: SessionRecorder::default(),
            arena_state: Arc::new(std::sync::Mutex::new(ArenaState::Off)),
            arena_follower: AtomicBool::new(false),
            detector_running: AtomicBool::new(false),
            external_feed: AtomicBool::new(false),
            input_stats: Arc::default(),
        }
    }

    /// Callback / sample / error counters of the audio input (read by the diagnostics report).
    pub fn input_stats(&self) -> Arc<AudioInputStats> {
        self.input_stats.clone()
    }

    /// Where "Save to config" writes (the `audio` section). Without one, saving is refused.
    pub fn with_config_store(mut self, store: Arc<super::config_store::ConfigStore>) -> Self {
        self.store = Some(store);
        self
    }

    /// Start audio capture — negotiates best supported config with device
    pub async fn start(&self) -> Result<()> {
        info!("Starting audio manager");
        if !self.config.read().await.input {
            info!("Audio input disabled (audio.input: false): no microphone capture");
            return Ok(());
        }

        let host = cpal::default_host();
        if let Some(want) = self.config.read().await.device.clone().filter(|w| !w.trim().is_empty()) {
            let mut devs = Vec::new();
            let mut names = Vec::new();
            for d in host.input_devices().into_iter().flatten() {
                names.push(d.description().map(|x| x.to_string()).unwrap_or_default());
                devs.push(d);
            }
            let Some(i) = audio_source::pick_named(&names, &want) else {
                return Err(audio_source::NoMicrophone(format!(
                    "{}: audio.device \"{want}\" is not plugged in (inputs: {})",
                    audio_source::NO_MIC_PREFIX,
                    names.join(", ")
                ))
                .into());
            };
            return self.capture(devs.swap_remove(i)).await;
        }
        let Some(default_device) = host.default_input_device() else {
            return Err(audio_source::NoMicrophone(format!("{}: no input device available", audio_source::NO_MIC_PREFIX)).into());
        };
        let default_name = default_device.description().map(|d| d.to_string()).unwrap_or_else(|_| "Unknown".to_string());
        let reject_monitor = self.config.read().await.reject_monitor;
        // Null devices are rejected even with `reject_monitor: false`.
        let device = if reject_monitor || audio_source::classify_name(&default_name) == audio_source::SourceKind::Null {
            // Candidates: default first, then the other input devices.
            let mut names = vec![default_name.clone()];
            let mut devs = vec![default_device];
            if let Ok(all) = host.input_devices() {
                for d in all {
                    let n = d.description().map(|x| x.to_string()).unwrap_or_default();
                    if n != default_name {
                        names.push(n);
                        devs.push(d);
                    }
                }
            }
            let verdict = tokio::task::spawn_blocking(audio_source::pactl_default_source_is_monitor).await.ok().flatten();
            match audio_source::decide(&names, 0, verdict, reject_monitor) {
                audio_source::Decision::Use(i) => devs.swap_remove(i),
                // Not capturing, so no shout detection on our own playback or on silence.
                // `start_with_retry` publishes this: health shows audio down with this reason.
                audio_source::Decision::Reject(reason) => return Err(audio_source::NoMicrophone(reason).into()),
            }
        } else {
            default_device
        };
        self.capture(device).await
    }

    /// Open `device`, start the front-end and the shout detector, and announce the input.
    async fn capture(&self, device: cpal::Device) -> Result<()> {
        let device_name = device.description().map(|d| d.to_string()).unwrap_or_else(|_| "Unknown".to_string());
        info!("Using audio device: {}", device_name);

        let stream_config = Self::negotiate_config(&device)?;
        let actual_rate = stream_config.sample_rate;
        let actual_ch = stream_config.channels;
        info!("Audio stream config: {}Hz, {} ch", actual_rate, actual_ch);

        *self.actual_sample_rate.write().await = actual_rate;
        *self.actual_channels.write().await = actual_ch;

        let frontend = self.frontend.clone();
        let features_tx = self.features_tx.clone();
        *frontend.lock().unwrap() = Some(FrontEnd::new(
            actual_rate,
            FrontEndConfig::default(),
            Box::new(Detector::default()),
        ));

        let err_bus = self.event_bus.clone();
        let err_connected = self.connected.clone();
        let stats = self.input_stats.clone();
        let err_stats = self.input_stats.clone();
        stats.stream_started(actual_rate);
        let stream = device.build_input_stream(
            &stream_config,
            move |data: &[f32], _: &cpal::InputCallbackInfo| {
                Self::process_audio_sync(data, actual_ch, &frontend, &features_tx, &stats);
            },
            move |err| {
                error!("Audio stream error: {}", err);
                err_stats.stream_error(err.to_string(), Self::is_xrun(&err));
                Self::report_stream_error(&err_bus, &err_connected, &err);
            },
            None,
        )?;

        stream.play()?;

        // A stream left over from before a lost server may block while it is dropped: never here.
        if let Some(old) = self._stream.write().await.replace(stream) {
            drop_in_background(old);
        }
        self.connected.store(true, Ordering::Relaxed);

        // An alias device ("default", "pipewire") is a PipeWire/Pulse node: say which one.
        let pulse_source = if audio_source::classify_name(&device_name) == audio_source::SourceKind::Generic {
            tokio::task::spawn_blocking(audio_source::pactl_default_source_info)
                .await
                .ok()
                .flatten()
                .map(|(name, desc)| desc.map(|d| format!("{d} ({name})")).unwrap_or(name))
        } else {
            None
        };
        self.event_bus.publish(Event::AudioInputInfo {
            device_name: device_name.clone(),
            sample_rate: actual_rate,
            pulse_source,
            external: false,
        });
        self.event_bus.publish(Event::AudioDeviceConnected { device_name });

        self.start_shout_detector();

        Ok(())
    }

    /// Keep the microphone capturing for the life of the brain: `start()` retried with backoff
    /// (5 s doubling to 60 s) until a microphone is opened, so a USB mic plugged in after boot is
    /// picked up, and again, from 5 s, after the stream is lost (`AudioDeviceDisconnected`: mic
    /// unplugged, PipeWire default source changed), so a replugged mic needs no service restart.
    /// Returns when input is disabled. A reason is published when it changes: "no microphone" as
    /// `AudioInputMissing`, other failures as `AudioError`.
    pub async fn start_with_retry(self: Arc<Self>) {
        let this = self.clone();
        supervise_capture(
            move || {
                let this = this.clone();
                async move { this.start().await }
            },
            || self.config.try_read().map_or(true, |c| c.input),
            &self.connected,
            &self.event_bus,
            CaptureTiming::default(),
        )
        .await;
    }

    /// The audio server (PipeWire) restarted: the capture stream is attached to the dead daemon
    /// and delivers nothing, with no error callback, so `connected` would stay true for ever. Treat
    /// it as the device loss it is: drop the stream and tell the health registry, and the capture
    /// supervisor reopens the microphone against the new daemon. False when there is no local
    /// stream (input disabled, or the sensor station's feed, which does not use the audio server).
    pub fn input_lost_with_server(&self) -> bool {
        let old = match self._stream.try_write() {
            Ok(mut g) => g.take(),
            Err(_) => return false,
        };
        let Some(old) = old else { return false };
        drop_in_background(old);
        self.event_bus.publish(Event::AudioError { error: "audio server restarted: microphone stream lost".into() });
        if self.connected.swap(false, Ordering::Relaxed) {
            self.event_bus.publish(Event::AudioDeviceDisconnected);
        }
        true
    }

    /// Callbacks delivered by the microphone since the brain started (stalls show as no growth).
    pub fn input_callbacks(&self) -> u64 {
        self.input_stats.totals().callbacks
    }

    /// Whether a local microphone stream is supposed to be running (not the station's feed).
    pub fn wants_local_input(&self) -> bool {
        self.config.try_read().map_or(true, |c| c.input) && !self.external_feed.load(Ordering::Relaxed)
    }

    /// Use an external audio feed (the sensor station's 16 kHz stream) instead of a
    /// local microphone: same front-end and shout detector, fed through
    /// [`push_external`](Self::push_external). Replaces `start()`.
    pub async fn attach_external(&self, source_name: &str, sample_rate: u32) {
        self.external_feed.store(true, Ordering::Relaxed);
        *self.actual_sample_rate.write().await = sample_rate;
        *self.actual_channels.write().await = 1;
        self.input_stats.stream_started(sample_rate);
        *self.frontend.lock().unwrap() =
            Some(FrontEnd::new(sample_rate, FrontEndConfig::default(), Box::new(Detector::default())));
        self.connected.store(true, Ordering::Relaxed);
        self.event_bus.publish(Event::AudioInputInfo {
            device_name: source_name.to_string(),
            sample_rate,
            pulse_source: None,
            external: true,
        });
        self.event_bus.publish(Event::AudioDeviceConnected { device_name: source_name.to_string() });
        self.start_shout_detector();
    }

    /// Feed mono samples (-1..1, at the rate given to `attach_external`).
    pub fn push_external(&self, mono: &[f32]) {
        Self::process_audio_sync(mono, 1, &self.frontend, &self.features_tx, &self.input_stats);
    }

    /// Translate a cpal stream error into health events. Device loss / invalidated
    /// streams also publish `AudioDeviceDisconnected`; glitches only publish `AudioError`.
    /// A buffer over/underrun (diagnostics `xruns`). cpal's ALSA backend reports one found by
    /// `snd_pcm_avail` as `BufferUnderrun`, but one hit by the read itself as a backend error
    /// with EPIPE ("Broken pipe"). Other backends may report xruns only as plain errors.
    fn is_xrun(err: &cpal::StreamError) -> bool {
        match err {
            cpal::StreamError::BufferUnderrun => true,
            cpal::StreamError::BackendSpecific { err } => err.description.contains("Broken pipe"),
            _ => false,
        }
    }

    fn report_stream_error(bus: &SharedEventBus, connected: &AtomicBool, err: &cpal::StreamError) {
        bus.publish(Event::AudioError { error: err.to_string() });
        if matches!(
            err,
            cpal::StreamError::DeviceNotAvailable | cpal::StreamError::StreamInvalidated
        ) {
            connected.store(false, Ordering::Relaxed);
            bus.publish(Event::AudioDeviceDisconnected);
        }
    }

    /// Negotiate best supported input config — prefers 16kHz mono, falls back to device default.
    fn negotiate_config(device: &cpal::Device) -> Result<StreamConfig> {
        const PREFERRED_RATES: &[u32] = &[16000, 48000, 44100, 22050, 8000];

        if let Ok(supported) = device.supported_input_configs() {
            let supported: Vec<_> = supported.collect();
            for &rate in PREFERRED_RATES {
                for range in &supported {
                    if range.channels() == 1
                        && range.min_sample_rate() <= rate
                        && range.max_sample_rate() >= rate
                    {
                        let cfg = StreamConfig {
                            channels: 1,
                            sample_rate: rate,
                            buffer_size: BufferSize::Default,
                        };
                        info!("Selected audio config: {}Hz mono", rate);
                        return Ok(cfg);
                    }
                }
            }
            // Try any supported config at preferred rates (stereo fallback)
            for &rate in PREFERRED_RATES {
                for range in &supported {
                    if range.min_sample_rate() <= rate
                        && range.max_sample_rate() >= rate
                    {
                        let cfg = StreamConfig {
                            channels: range.channels(),
                            sample_rate: rate,
                            buffer_size: BufferSize::Default,
                        };
                        warn!("Selected audio config: {}Hz {} ch (stereo fallback)", rate, range.channels());
                        return Ok(cfg);
                    }
                }
            }
        }

        // Last resort: device default
        let default = device.default_input_config().context("No supported input config")?;
        warn!("Using device default audio config: {}Hz {} ch", default.sample_rate(), default.channels());
        Ok(StreamConfig {
            channels: default.channels(),
            sample_rate: default.sample_rate(),
            buffer_size: BufferSize::Default,
        })
    }

    /// Mix interleaved stereo (or N-ch) to mono
    pub fn mix_to_mono(data: &[f32], channels: u16) -> Vec<f32> {
        if channels == 1 {
            return data.to_vec();
        }
        let ch = channels as usize;
        (0..data.len() / ch)
            .map(|i| data[i * ch..i * ch + ch].iter().sum::<f32>() / ch as f32)
            .collect()
    }

    /// Run the shared front-end (band-pass, resample, features) and publish per-frame
    /// features. Shout detection consumes them via `start_shout_detector`.
    fn process_audio_sync(
        data: &[f32],
        channels: u16,
        frontend: &Arc<std::sync::Mutex<Option<FrontEnd>>>,
        features_tx: &tokio::sync::watch::Sender<Option<FrameFeatures>>,
        stats: &AudioInputStats,
    ) {
        stats.callback(data.len() / channels.max(1) as usize);
        let mono = Self::mix_to_mono(data, channels);
        let frames = match frontend.try_lock() {
            Ok(mut g) => match g.as_mut() {
                Some(fe) => fe.process(&mono),
                None => return,
            },
            Err(_) => {
                stats.busy_drop();
                return;
            }
        };
        for (_frame, feat) in frames {
            features_tx.send_replace(Some(feat));
        }
    }

    /// Spawn the shout detector: consumes `subscribe_features()` and publishes
    /// `AudioLevelChanged` (throttled), `ShoutLevel` (~30 Hz, shout_meter.rs) and `ShoutDetected`.
    fn start_shout_detector(&self) {
        self.follow_arena_state();
        // A restarted capture feeds the same watch channel: a second task would double every event.
        if self.detector_running.swap(true, Ordering::AcqRel) {
            return;
        }
        let arena_state = self.arena_state.clone();
        let mut rx = self.subscribe_features();
        let config = self.config.clone();
        let event_bus = self.event_bus.clone();
        let level = self.current_level_db.clone();
        tokio::spawn(async move {
            let mut det = ShoutDetector::new();
            let mut meter = ShoutLevelMeter::new();
            let mut ambient = AmbientTracker::new();
            let mut last_level_event = Instant::now();
            let mut last_adaptive_event = Instant::now();
            while rx.changed().await.is_ok() {
                let Some(feat) = rx.borrow_and_update().clone() else { continue };
                let base_cfg = config.read().await.clone();
                // Slow ambient estimate -> offset on margin and meter range (adaptive.rs).
                let st = ambient.push(&feat, &base_cfg);
                let cfg = adaptive::apply(&base_cfg, st.offset_db);
                if last_adaptive_event.elapsed() >= Duration::from_secs(1) && st.ambient_db.is_finite() {
                    event_bus.publish(Event::AdaptiveSensitivity { ambient_db: st.ambient_db, adaptive_offset_db: st.offset_db });
                    last_adaptive_event = Instant::now();
                }
                *level.write().await = feat.band_db;
                if last_level_event.elapsed() >= Duration::from_millis(100) {
                    event_bus.publish(Event::AudioLevelChanged { level_db: feat.band_db });
                    last_level_event = Instant::now();
                }
                // Fast meter signal, independent of the detector's score/duration logic.
                let mode = MeterMode::for_state(arena_state.lock().map(|g| *g).unwrap_or(ArenaState::Off));
                if let Some(m) = meter.push(&feat, &cfg, mode) {
                    event_bus.publish(Event::ShoutLevel { level: m.level, db_above_floor: m.db_above_floor });
                }
                if let Some(d) = det.push(&feat, &cfg) {
                    event_bus.publish(Event::shout_detected_at(d.intensity, d.duration_sec, d.level_db, d.db_above_floor));
                }
            }
        });
    }

    /// Track `StateChanged` events once (the task outlives audio restarts) so the meter knows
    /// whether it runs in SHOUT, FIGHT or not at all, and `MusicStarted` / `MusicStopped` so the
    /// detector adds `shout_playback_margin_db` while our own speakers play.
    fn follow_arena_state(&self) {
        if self.arena_follower.swap(true, Ordering::AcqRel) {
            return;
        }
        let mut rx = self.event_bus.subscribe_named("audio.events");
        let cell = self.arena_state.clone();
        let frontend = self.frontend.clone();
        let playback = move |active: bool| set_playback(&frontend, active);
        tokio::spawn(async move {
            loop {
                match rx.recv().await {
                    Some(Event::StateChanged { to, .. }) => {
                        if let Ok(mut g) = cell.lock() {
                            *g = to;
                        }
                    }
                    Some(Event::MusicStarted { .. }) => playback(true),
                    Some(Event::MusicStopped) => playback(false),
                    Some(_) => {}
                    None => break,
                }
            }
        });
    }

    /// Subscribe to per-frame (16ms) features.
    pub fn subscribe_features(&self) -> tokio::sync::watch::Receiver<Option<FrameFeatures>> {
        self.features_tx.subscribe()
    }

    /// Dump the last `seconds` of audio + features to `dir` (detector triggers / on demand).
    /// With `raw`, also writes the pre-filter device-rate audio as `<clip>_raw.wav`.
    pub fn record_clip(&self, dir: &std::path::Path, reason: &str, seconds: f32, raw: bool) -> Result<ClipOutput> {
        let (audio, feats, raw_audio) = {
            let g = self.frontend.lock().map_err(|_| anyhow::anyhow!("frontend poisoned"))?;
            let fe = g.as_ref().context("audio not started")?;
            let (a, f) = fe.snapshot_clip(seconds);
            (a, f, raw.then(|| fe.snapshot_raw(seconds)))
        };
        let stamp = chrono::Utc::now().format("%Y%m%dT%H%M%S%.3f").to_string();
        Ok(ClipRecorder::new(dir).record(
            reason,
            &stamp,
            &audio,
            &feats,
            raw_audio.as_ref().map(|(a, r)| (a.as_slice(), *r)),
        )?)
    }

    /// Record a clip using the configured directory, length and raw default.
    pub async fn record_clip_default(&self, reason: &str, raw: Option<bool>) -> Result<ClipOutput> {
        let (dir, seconds, cfg_raw) = {
            let c = self.config.read().await;
            (c.clip_dir.clone(), c.clip_seconds, c.clip_raw)
        };
        self.record_clip(&dir, reason, seconds, raw.unwrap_or(cfg_raw))
    }

    /// Blocking: record a clip with the configured defaults, then prune old clips.
    fn record_clip_blocking(&self, dir: &std::path::Path, reason: &str, seconds: f32, raw: bool, max_files: usize, max_bytes: u64) -> Result<ClipOutput> {
        let out = self.record_clip(dir, reason, seconds, raw)?;
        if let Err(e) = super::audio_frontend::prune_clips(dir, max_files, max_bytes) {
            warn!("Clip prune failed: {}", e);
        }
        Ok(out)
    }

    /// Start a long recording session (raw WAV chunks + per-frame feature log).
    pub async fn start_recording(&self, label: &str) -> Result<RecordStatus> {
        let c = self.config.read().await.clone();
        let rate = *self.actual_sample_rate.read().await;
        let label = sanitize_label(label);
        let dir = c.clip_dir.join(format!(
            "session_{}_{}",
            chrono::Utc::now().format("%Y%m%dT%H%M%S"),
            label
        ));
        let params = SessionParams {
            dir,
            label,
            sample_rate: rate,
            chunk_sec: c.record_chunk_sec.max(1.0),
            min_free_bytes: c.record_min_free_mb.saturating_mul(1 << 20),
            max_duration_sec: c.record_max_session_sec,
        };
        let mut g = self.frontend.lock().map_err(|_| anyhow::anyhow!("frontend poisoned"))?;
        let fe = g.as_mut().context("audio not started")?;
        let tap = self.recorder.start(
            params,
            Arc::new(disk_free_bytes),
            self.event_bus.subscribe_named("audio.recorder"),
            c.record_queue_len,
        )?;
        fe.set_tap(Some(tap));
        drop(g);
        Ok(self.recorder.status())
    }

    /// Stop the session, flush files and return the final status.
    pub async fn stop_recording(&self) -> RecordStatus {
        if let Ok(mut g) = self.frontend.lock() {
            if let Some(fe) = g.as_mut() {
                fe.set_tap(None); // drops the sender; writer drains and finishes
            }
        }
        if let Some(h) = self.recorder.take_thread() {
            let _ = tokio::task::spawn_blocking(move || h.join()).await;
        }
        self.recorder.status()
    }

    pub fn recording_status(&self) -> RecordStatus {
        self.recorder.status()
    }

    /// Record a clip on every shout (rate limited by `clip_cooldown_sec`).
    pub fn start_shout_clip_trigger(self: Arc<Self>) {
        let mut rx = self.event_bus.subscribe_named("audio.events2");
        tokio::spawn(async move {
            let mut last: Option<Instant> = None;
            let busy = Arc::new(std::sync::atomic::AtomicBool::new(false));
            loop {
                match rx.recv().await {
                    Some(Event::ShoutDetected { intensity, .. }) => {
                        let (enabled, cooldown, dir, seconds, raw, max_files, max_mb) = {
                            let c = self.config.read().await;
                            (c.clip_on_shout, c.clip_cooldown_sec, c.clip_dir.clone(), c.clip_seconds, c.clip_raw, c.clip_max_files, c.clip_max_mb)
                        };
                        if !clip_due(enabled, last, Instant::now(), cooldown) {
                            continue;
                        }
                        if !try_claim(&busy) {
                            warn!("Shout clip dropped: previous clip still being written");
                            continue;
                        }
                        last = Some(Instant::now());
                        let me = self.clone();
                        let busy = busy.clone();
                        tokio::task::spawn_blocking(move || {
                            let r = me.record_clip_blocking(&dir, "shout", seconds, raw, max_files, max_mb.saturating_mul(1_000_000));
                            busy.store(false, std::sync::atomic::Ordering::Release);
                            match r {
                                Ok(p) => info!("Shout clip saved ({:.2}): {}", intensity, p.wav.display()),
                                Err(e) => warn!("Shout clip failed: {}", e),
                            }
                        });
                    }
                    None => break,
                    _ => {}
                }
            }
        });
    }

    /// Apply the shout keys of a `/api/arena/config` POST live, through the same clamp table as the
    /// Shout tuning sliders (`audio_tuning`), so both paths share one range per key. Absent keys are
    /// left alone. The detector re-reads the shared config every frame, so no restart is needed.
    pub async fn update_shout_tunables(&self, t: &crate::models::GameTunables) {
        let updates = t.shout_updates();
        if updates.is_empty() {
            return;
        }
        match self.tuning_apply(&updates).await {
            Ok(()) => {
                let c = self.config.read().await;
                info!(
                    "Shout tunables updated: margin={:.1}dB playback+={:.1}dB min_dur={:.2}s features>={} gap={} score>={:.1} sens={:.2} vad={:.2}",
                    c.shout_margin_db, c.shout_playback_margin_db, c.shout_min_duration_sec,
                    c.shout_min_features, c.shout_gap_frames, c.shout_score_threshold,
                    c.shout_sensitivity, c.vad_threshold
                );
            }
            Err(e) => warn!("Shout tunables rejected: {e}"),
        }
    }

    /// Live tuning (services/tuning.rs): current values, defaults and descriptors.
    pub async fn tuning_state(&self) -> TuningState<AudioConfig> {
        self.tuning_base.state(&self.config).await
    }

    /// Apply a partial update to the live config (next frame picks it up).
    pub async fn tuning_apply(&self, updates: &serde_json::Map<String, serde_json::Value>) -> Result<(), String> {
        self.tuning_base.apply(&self.config, updates).await
    }

    pub async fn tuning_reset(&self) {
        self.tuning_base.reset(&self.config).await
    }

    /// Write the live values into the stored `audio` config section; they become the new reset target.
    pub async fn tuning_save(&self) -> Result<(), String> {
        self.tuning_base.save(&self.config, self.store.as_ref()).await
    }

    /// Get current config
    pub fn config(&self) -> Arc<RwLock<AudioConfig>> {
        self.config.clone()
    }

}

/// Claim the single clip-writer slot; false if a clip is still being written.
/// Drop a capture stream on its own thread: closing a stream whose audio server is gone can block.
fn drop_in_background(stream: Stream) {
    if let Err(e) = std::thread::Builder::new().name("audio-in-drop".into()).spawn(move || drop(stream)) {
        warn!("cannot start the thread that closes the old microphone stream: {e}");
    }
}

fn try_claim(busy: &std::sync::atomic::AtomicBool) -> bool {
    use std::sync::atomic::Ordering::*;
    busy.compare_exchange(false, true, AcqRel, Acquire).is_ok()
}

/// Whether an automatic clip should be recorded now.
fn clip_due(enabled: bool, last: Option<Instant>, now: Instant, cooldown_sec: f32) -> bool {
    enabled
        && last.is_none_or(|l| now.duration_since(l) >= Duration::from_secs_f32(cooldown_sec.max(0.0)))
}

// SAFETY: AudioManager is always wrapped in Arc and stream access is synchronized
unsafe impl Send for AudioManager {}
unsafe impl Sync for AudioManager {}

/// Tell the front-end (if capture is running) whether our speakers are playing.
fn set_playback(frontend: &std::sync::Mutex<Option<FrontEnd>>, active: bool) {
    if let Ok(mut g) = frontend.lock() {
        if let Some(fe) = g.as_mut() {
            fe.set_playback_active(active);
        }
    }
}

/// Retry and poll intervals of [`supervise_capture`].
#[derive(Clone, Copy)]
struct CaptureTiming {
    first_wait: Duration,
    max_wait: Duration,
    poll: Duration,
}

impl Default for CaptureTiming {
    fn default() -> Self {
        Self { first_wait: Duration::from_secs(5), max_wait: Duration::from_secs(60), poll: Duration::from_secs(1) }
    }
}

/// The capture supervisor behind [`AudioManager::start_with_retry`]: `start` until it succeeds
/// (backing off between failures, publishing a changed failure reason), then watch `connected`
/// (cleared by the stream error callback on device loss) and start again once it drops.
/// Returns when `input_enabled` is false after a successful start (nothing to supervise).
async fn supervise_capture<F, Fut>(
    mut start: F,
    input_enabled: impl Fn() -> bool,
    connected: &AtomicBool,
    bus: &SharedEventBus,
    t: CaptureTiming,
) where
    F: FnMut() -> Fut,
    Fut: std::future::Future<Output = Result<()>>,
{
    let mut wait = t.first_wait;
    let mut last: Option<String> = None;
    loop {
        match start().await {
            Ok(()) => {
                if !input_enabled() {
                    return;
                }
                wait = t.first_wait;
                last = None;
                while connected.load(Ordering::Relaxed) {
                    tokio::time::sleep(t.poll).await;
                }
                warn!("Audio input lost; trying to reopen it in {:?}", t.first_wait);
                tokio::time::sleep(t.first_wait).await;
                continue;
            }
            Err(e) => {
                let reason = format!("{e:#}");
                if last.as_deref() != Some(reason.as_str()) {
                    if e.downcast_ref::<audio_source::NoMicrophone>().is_some() {
                        warn!("{reason} (retrying)");
                        bus.publish(Event::AudioInputMissing { reason: reason.clone() });
                    } else {
                        error!("Audio manager failed to start (retrying): {reason}");
                        bus.publish(Event::AudioError { error: format!("start: {reason}") });
                    }
                    last = Some(reason);
                }
            }
        }
        tokio::time::sleep(wait).await;
        wait = (wait * 2).min(t.max_wait);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::core::EventBus;

    /// `audio.input: false` never opens a device and is not an error.
    #[tokio::test]
    async fn input_disabled_opens_no_device() {
        let mut cfg = crate::config::Config::default().audio;
        cfg.input = false;
        let am = AudioManager::new(cfg, Arc::new(EventBus::new(16)));
        am.start().await.expect("disabled input is not an error");
        assert!(!am.connected.load(std::sync::atomic::Ordering::Relaxed));
    }

    /// A start that fails is retried with backoff; once capturing, a lost stream (`connected`
    /// cleared) is started again, so a replugged mic needs no service restart.
    #[tokio::test(start_paused = true)]
    async fn capture_is_retried_after_start_failures_and_after_device_loss() {
        use std::sync::atomic::AtomicUsize;
        let bus: SharedEventBus = Arc::new(EventBus::new(16));
        let mut rx = bus.subscribe();
        let connected = Arc::new(AtomicBool::new(false));
        let calls = Arc::new(AtomicUsize::new(0));
        let (c, k) = (connected.clone(), calls.clone());
        let start = move || {
            let (c, k) = (c.clone(), k.clone());
            async move {
                // 1st and 2nd call: no microphone; later calls open it.
                if k.fetch_add(1, Ordering::SeqCst) < 2 {
                    return Err(audio_source::NoMicrophone("no input device available".into()).into());
                }
                c.store(true, Ordering::Relaxed);
                Ok(())
            }
        };
        let (bus2, conn2) = (bus.clone(), connected.clone());
        let task = tokio::spawn(async move {
            supervise_capture(start, || true, &conn2, &bus2, CaptureTiming::default()).await;
        });
        tokio::time::sleep(Duration::from_secs(16)).await; // 0 s fail, 5 s fail, 15 s open
        assert_eq!(calls.load(Ordering::SeqCst), 3);
        assert!(connected.load(Ordering::Relaxed));
        assert!(matches!(rx.try_recv(), Some(Event::AudioInputMissing { .. })), "same reason published once");
        assert!(rx.try_recv().is_none());
        // device lost: the stream error callback clears `connected`
        connected.store(false, Ordering::Relaxed);
        tokio::time::sleep(Duration::from_secs(8)).await;
        assert_eq!(calls.load(Ordering::SeqCst), 4, "reopened after the loss");
        assert!(connected.load(Ordering::Relaxed));
        task.abort();
    }

    /// With no capture stream (input disabled, microphone never found, station feed) a restarted
    /// audio server changes nothing: no event, no state change.
    #[tokio::test]
    async fn server_restart_without_a_local_stream_is_a_no_op() {
        let bus: SharedEventBus = Arc::new(EventBus::new(16));
        let mut rx = bus.subscribe();
        let am = AudioManager::new(crate::config::Config::default().audio, bus);
        assert!(!am.input_lost_with_server());
        assert!(rx.try_recv().is_none());
        assert!(am.wants_local_input());
        am.attach_external("station", 16000).await;
        assert!(!am.wants_local_input(), "the station feed is not judged by the local microphone");
    }

    /// cpal's ALSA backend reports an overrun found by `avail()` as `BufferUnderrun`, but one
    /// found by the read itself as a backend error carrying EPIPE.
    #[test]
    fn capture_overrun_reported_by_a_read_counts_as_xrun() {
        let read_overrun = cpal::StreamError::BackendSpecific {
            err: cpal::BackendSpecificError {
                description: "ALSA function 'snd_pcm_readi' failed with error 'Broken pipe (32)'".into(),
            },
        };
        assert!(AudioManager::is_xrun(&read_overrun));
        assert!(AudioManager::is_xrun(&cpal::StreamError::BufferUnderrun));
        assert!(!AudioManager::is_xrun(&cpal::StreamError::DeviceNotAvailable));
        let other = cpal::StreamError::BackendSpecific {
            err: cpal::BackendSpecificError { description: "`alsa::poll()` returned POLLERR".into() },
        };
        assert!(!AudioManager::is_xrun(&other));
    }

    #[test]
    fn stream_errors_publish_health_events() {
        let bus: SharedEventBus = Arc::new(EventBus::new(16));
        let mut rx = bus.subscribe();
        let connected = AtomicBool::new(true);

        // glitch: error only, still connected
        AudioManager::report_stream_error(&bus, &connected, &cpal::StreamError::BufferUnderrun);
        assert!(matches!(rx.try_recv(), Some(Event::AudioError { .. })));
        assert!(rx.try_recv().is_none());
        assert!(connected.load(Ordering::Relaxed));

        // device loss: error then disconnect
        AudioManager::report_stream_error(&bus, &connected, &cpal::StreamError::DeviceNotAvailable);
        assert!(matches!(rx.try_recv(), Some(Event::AudioError { .. })));
        assert!(matches!(rx.try_recv(), Some(Event::AudioDeviceDisconnected)));
        assert!(!connected.load(Ordering::Relaxed));
    }

    fn tunables(am_cfg: &AudioConfig) -> crate::models::GameTunables {
        crate::models::GameTunables::from_config(am_cfg, &crate::config::BleConfig::default())
    }

    fn shout_frame(i: u64) -> crate::services::audio_frontend::FrameFeatures {
        crate::services::audio_frontend::FrameFeatures {
            index: i,
            band_db: -22.0,
            noise_floor_db: -50.0,
            db_above_floor: 28.0,
            vad_prob: 0.9,
            pitch_hz: 380.0,
            pitch_conf: 0.8,
            spectral_centroid_hz: 1800.0,
            spectral_tilt_db_per_khz: -8.0,
            spectral_flatness: 0.15,
            playback_active: false,
        }
    }

    #[tokio::test]
    async fn shout_tunables_apply_live_and_reach_detector() {
        let mut c0 = crate::config::Config::default().audio;
        c0.shout_margin_db = 15.0;
        c0.shout_sensitivity = 1.0;
        let am = AudioManager::new(c0, Arc::new(EventBus::new(10)));
        let fires = |cfg: &AudioConfig| {
            let mut det = ShoutDetector::new();
            (0..100).filter_map(|i| det.push(&shout_frame(i), cfg)).count()
        };
        let base = am.config().read().await.clone();
        assert!(fires(&base) > 0, "28 dB above floor fires at default margin");

        let mut t = tunables(&base);
        t.shout_margin_db = Some(35.0);
        t.shout_min_duration_sec = Some(5.0); // clamped
        t.shout_min_features = Some(9); // clamped
        t.vad_threshold = Some(2.0); // clamped
        am.update_shout_tunables(&t).await;
        let c = am.config().read().await.clone();
        assert_eq!(c.shout_margin_db, 35.0);
        // One range for both screens: the Shout tuning sliders' table (0.02-1.0 s, card 915).
        assert_eq!(c.shout_min_duration_sec, 1.0);
        assert_eq!(c.shout_min_features, 4);
        assert_eq!(c.vad_threshold, 1.0);
        assert_eq!(fires(&c), 0, "raised margin silences the same input");
    }

    /// The /api/arena/config path clamps with the sliders' table: 0.03 s (below the old 0.05 floor)
    /// is kept, and a body without shout keys (the Config tab now saves punch only) changes none.
    #[tokio::test]
    async fn arena_config_uses_slider_ranges_and_skips_absent_keys() {
        let am = AudioManager::new(crate::config::Config::default().audio, Arc::new(EventBus::new(10)));
        let mut t = tunables(&am.config().read().await.clone());
        t.shout_min_duration_sec = Some(0.03);
        t.shout_gap_frames = Some(25);
        am.update_shout_tunables(&t).await;
        let c = am.config().read().await.clone();
        assert_eq!(c.shout_min_duration_sec, 0.03);
        assert_eq!(c.shout_gap_frames, 25);

        let punch_only: crate::models::GameTunables =
            serde_json::from_str(r#"{"punch_threshold":2.0,"punch_alpha":0.4}"#).unwrap();
        am.update_shout_tunables(&punch_only).await;
        let after = am.config().read().await.clone();
        assert_eq!(after.shout_min_duration_sec, 0.03, "absent key left as it was");
        assert_eq!(after.shout_gap_frames, 25);
        assert_eq!(after.shout_sensitivity, c.shout_sensitivity);
    }

    #[test]
    fn tunables_json_roundtrip_and_legacy_key() {
        let am_cfg = crate::config::Config::default().audio;
        let t = tunables(&am_cfg);
        let back: crate::models::GameTunables =
            serde_json::from_str(&serde_json::to_string(&t).unwrap()).unwrap();
        assert_eq!(back.shout_margin_db, t.shout_margin_db);
        assert_eq!(back.shout_gap_frames, t.shout_gap_frames);
        // Old dashboard payload: legacy key present, new keys absent.
        let old = r#"{"warming_energy_threshold":100,"shout_energy_multiplier":10,"energy_decay_rate":0.5,
            "warming_timeout_sec":120,"fight_duration_sec":180,"fight_inactivity_timeout_sec":30,"cooldown_duration_sec":60,
            "shout_threshold_db":-15.0,"shout_sensitivity":1.0,"vad_threshold":0.5,
            "punch_threshold":1.0,"punch_alpha":0.5}"#;
        let o: crate::models::GameTunables = serde_json::from_str(old).unwrap();
        assert_eq!(o.shout_sensitivity, Some(1.0), "posted keys are kept");
        // Missing keys stay unset, so the live value is left alone (the sliders own them).
        assert_eq!(o.shout_margin_db, None);
        assert_eq!(o.shout_min_features, None);
        assert_eq!(o.shout_min_duration_sec, None);
        assert_eq!(o.shout_score_threshold, None);
    }

    #[test]
    fn clip_writer_drops_when_busy() {
        let b = std::sync::atomic::AtomicBool::new(false);
        assert!(try_claim(&b));
        assert!(!try_claim(&b));
        b.store(false, std::sync::atomic::Ordering::Release);
        assert!(try_claim(&b));
    }

    #[test]
    fn clip_throttle() {
        let t0 = Instant::now();
        assert!(clip_due(true, None, t0, 10.0));
        assert!(!clip_due(false, None, t0, 10.0));
        assert!(!clip_due(true, Some(t0), t0 + Duration::from_secs(5), 10.0));
        assert!(clip_due(true, Some(t0), t0 + Duration::from_secs(10), 10.0));
    }

    #[tokio::test]
    async fn record_clip_writes_files_from_synthetic_frames() {
        use crate::services::audio_frontend::ConstVad;
        let bus = Arc::new(EventBus::new(10));
        let am = AudioManager::new(crate::config::Config::default().audio, bus);
        let mut fe = FrontEnd::new(16000, FrontEndConfig::default(), Box::new(ConstVad(0.9)));
        let tone: Vec<f32> = (0..16000).map(|i| (i as f32 * 0.05).sin() * 0.3).collect();
        fe.process(&tone);
        *am.frontend.lock().unwrap() = Some(fe);
        set_playback(&am.frontend, true);
        let dir = std::env::temp_dir().join(format!("sw_clip_am_test_{}", std::process::id()));
        let out = am.record_clip(&dir, "unit", 0.5, true).unwrap();
        assert!(out.wav.exists());
        assert!(out.wav.with_extension("json").exists());
        let raw = out.raw.unwrap();
        assert!(raw.exists());
        assert!(am.record_clip(&dir, "unit2", 0.5, false).unwrap().raw.is_none());
        std::fs::remove_dir_all(&dir).ok();
    }

    #[tokio::test]
    async fn recording_start_stop_via_manager() {
        use crate::services::audio_frontend::ConstVad;
        let bus = Arc::new(EventBus::new(10));
        let dir = std::env::temp_dir().join(format!("sw_rec_am_test_{}", std::process::id()));
        let mut cfg = crate::config::Config::default().audio;
        cfg.clip_dir = dir.clone();
        cfg.record_min_free_mb = 0;
        let am = AudioManager::new(cfg, bus);
        assert!(am.start_recording("x").await.is_err(), "needs started audio");
        *am.frontend.lock().unwrap() =
            Some(FrontEnd::new(16000, FrontEndConfig::default(), Box::new(ConstVad(0.9))));
        let st = am.start_recording("my label/1").await.unwrap();
        assert!(st.active && st.session_dir.contains("my_label_1"));
        assert!(am.start_recording("again").await.is_err());
        let tone: Vec<f32> = (0..16000).map(|i| (i as f32 * 0.05).sin() * 0.3).collect();
        for c in tone.chunks(1024) {
            am.frontend.lock().unwrap().as_mut().unwrap().process(c);
        }
        let st = am.stop_recording().await;
        assert!(!st.active && st.error.is_none(), "{st:?}");
        assert_eq!(st.frames, 62);
        assert!((st.elapsed_sec - 1.0).abs() < 1e-3);
        let d = std::path::PathBuf::from(&st.session_dir);
        assert!(d.join("raw_0000.wav").exists() && d.join("features.jsonl").exists());
        assert!(!am.recording_status().active);
        std::fs::remove_dir_all(&dir).ok();
    }
}
