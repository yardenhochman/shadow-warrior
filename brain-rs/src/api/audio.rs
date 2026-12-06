use axum::{extract::State, Json};
use serde::{Deserialize, Serialize};

use crate::api::status::AppState;
use crate::models::ApiResponse;
use crate::services::session_recorder::RecordStatus;
use crate::config::AudioConfig;
use crate::services::tuning::TuningState;
use crate::services::AudioManager;

#[derive(Debug, Default, Deserialize)]
pub struct ClipRequest {
    /// Free-form label embedded in the file name (default "manual").
    pub reason: Option<String>,
    /// Clip length in seconds (default: `audio.clip_seconds`).
    pub seconds: Option<f32>,
    /// Also write the raw (pre-filter) WAV (default: `audio.clip_raw`).
    pub raw: Option<bool>,
}

#[derive(Debug, Serialize)]
pub struct ClipResponse {
    pub path: String,
    pub raw_path: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
pub struct RecordStartRequest {
    pub label: Option<String>,
}

/// POST /api/audio/record/start - begin a long recording session
pub async fn record_start(
    State(state): State<AppState>,
    body: Option<Json<RecordStartRequest>>,
) -> Json<ApiResponse<RecordStatus>> {
    let label = body.and_then(|Json(r)| r.label).unwrap_or_default();
    Json(match state.audio.start_recording(&label).await {
        Ok(s) => ApiResponse::success(s),
        Err(e) => ApiResponse::error(format!("{e:#}")),
    })
}

/// POST /api/audio/record/stop - end the session and flush files
pub async fn record_stop(State(state): State<AppState>) -> Json<ApiResponse<RecordStatus>> {
    Json(ApiResponse::success(state.audio.stop_recording().await))
}

/// GET /api/audio/record/status
pub async fn record_status(State(state): State<AppState>) -> Json<ApiResponse<RecordStatus>> {
    Json(ApiResponse::success(state.audio.recording_status()))
}

#[derive(Debug, Default, Deserialize)]
pub struct VolumeRequestBody {
    /// 0..=100 (clamped); anything that is not a finite number is rejected.
    pub percent: Option<serde_json::Value>,
    pub muted: Option<serde_json::Value>,
}

/// POST /api/audio/volume `{"percent": 0..100, "muted": bool?}` - master volume: sets the default
/// sink's volume now and stores it as `speaker.volume` (reapplied when the sink reappears).
pub async fn volume_set(State(state): State<AppState>, Json(body): Json<VolumeRequestBody>) -> Json<ApiResponse<AudioOutputStatus>> {
    use crate::services::audio_output as out;
    let req = match out::parse_volume_request(body.percent.as_ref(), body.muted.as_ref()) {
        Ok(r) => r,
        Err(e) => return Json(ApiResponse::error(e)),
    };
    let store = state.db.config();
    Json(match set_master_volume(&store, req, |r| out::set_volume(r)).await {
        Ok(sink) => {
            state.event_bus.publish(out::to_event(&sink));
            ApiResponse::success(AudioOutputStatus::from(&sink))
        }
        Err(e) => ApiResponse::error(e),
    })
}

/// Result of a volume change: the sink as read back.
#[derive(Debug, Serialize, PartialEq)]
pub struct AudioOutputStatus {
    pub sink: String,
    pub description: Option<String>,
    pub bluetooth: bool,
    pub volume_pct: Option<u32>,
    pub muted: Option<bool>,
}

impl From<&crate::services::audio_output::SinkInfo> for AudioOutputStatus {
    fn from(s: &crate::services::audio_output::SinkInfo) -> Self {
        Self { sink: s.name.clone(), description: s.description.clone(), bluetooth: s.bluetooth, volume_pct: s.volume_pct, muted: s.muted }
    }
}

/// Store `speaker.volume`, then apply it on a blocking thread. The value is stored even when
/// there is no sink right now (speaker away): it is applied when the sink appears.
async fn set_master_volume<F>(
    store: &crate::services::config_store::ConfigStore,
    req: crate::services::audio_output::VolumeRequest,
    apply: F,
) -> Result<crate::services::audio_output::SinkInfo, String>
where
    F: FnOnce(crate::services::audio_output::VolumeRequest) -> Result<crate::services::audio_output::SinkInfo, String> + Send + 'static,
{
    store.set_path("speaker.volume", serde_json::json!(req.percent), "api-volume").await.map_err(|e| format!("could not save speaker.volume: {e:#}"))?;
    match tokio::task::spawn_blocking(move || apply(req)).await {
        Ok(Ok(sink)) => Ok(sink),
        Ok(Err(e)) => Err(format!("{e}; speaker.volume={}% saved and applied when a sink appears", req.percent)),
        Err(e) => Err(format!("volume task failed: {e}")),
    }
}

/// POST /api/audio/clip - Save the last few seconds of mic audio + features to the clip dir
pub async fn record_clip(
    State(state): State<AppState>,
    body: Option<Json<ClipRequest>>,
) -> Json<ApiResponse<ClipResponse>> {
    Json(record(&state.audio, body.map(|Json(r)| r).unwrap_or_default()).await)
}

async fn record(audio: &AudioManager, req: ClipRequest) -> ApiResponse<ClipResponse> {
    let reason = req.reason.as_deref().unwrap_or("manual");
    let result = match req.seconds {
        Some(s) if !(s.is_finite() && s > 0.0) => {
            return ApiResponse::error("seconds must be positive");
        }
        Some(s) => {
            let dir = audio.config().read().await.clip_dir.clone();
            let raw = match req.raw {
                Some(r) => r,
                None => audio.config().read().await.clip_raw,
            };
            audio.record_clip(&dir, reason, s, raw)
        }
        None => audio.record_clip_default(reason, req.raw).await,
    };
    match result {
        Ok(o) => ApiResponse::success(ClipResponse {
            path: o.wav.display().to_string(),
            raw_path: o.raw.map(|p| p.display().to_string()),
        }),
        Err(e) => ApiResponse::error(e.to_string()),
    }
}

/// GET /api/audio/tuning - live values, defaults and descriptors of the tunable audio keys
pub async fn tuning_get(State(state): State<AppState>) -> Json<ApiResponse<TuningState<AudioConfig>>> {
    Json(ApiResponse::success(state.audio.tuning_state().await))
}

/// POST /api/audio/tuning - partial update `{key: value, ...}`; validated and clamped, returns the new state
pub async fn tuning_set(
    State(state): State<AppState>,
    Json(body): Json<serde_json::Map<String, serde_json::Value>>,
) -> Json<ApiResponse<TuningState<AudioConfig>>> {
    if let Err(e) = state.audio.tuning_apply(&body).await {
        return Json(ApiResponse::error(e));
    }
    Json(ApiResponse::success(state.audio.tuning_state().await))
}

/// POST /api/audio/tuning/reset - back to the config defaults
pub async fn tuning_reset(State(state): State<AppState>) -> Json<ApiResponse<TuningState<AudioConfig>>> {
    state.audio.tuning_reset().await;
    Json(ApiResponse::success(state.audio.tuning_state().await))
}

/// POST /api/audio/tuning/save - persist the live values into the `audio` config section in the database
pub async fn tuning_save(State(state): State<AppState>) -> Json<ApiResponse<TuningState<AudioConfig>>> {
    match state.audio.tuning_save().await {
        Ok(()) => Json(ApiResponse::success(state.audio.tuning_state().await)),
        Err(e) => Json(ApiResponse::error(e)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::Config;
    use crate::core::EventBus;
    use std::sync::Arc;

    fn audio() -> AudioManager {
        AudioManager::new(Config::default().audio, Arc::new(EventBus::new(10)))
    }

    #[tokio::test]
    async fn tuning_applies_live_and_resets() {
        let am = audio();
        let mut m = serde_json::Map::new();
        m.insert("shout_meter_lo_db".into(), serde_json::json!(12.0));
        am.tuning_apply(&m).await.unwrap();
        assert_eq!(am.config().read().await.shout_meter_lo_db, 12.0);
        assert_eq!(am.tuning_state().await.modified, vec!["shout_meter_lo_db"]);
        am.tuning_reset().await;
        assert!(am.tuning_state().await.modified.is_empty());
    }

    #[tokio::test]
    async fn tuning_save_persists_in_the_database_across_restarts() {
        use crate::services::database_manager::DatabaseManager;
        let p = std::env::temp_dir().join(format!("tuning-save-{}.db", std::process::id()));
        let _ = std::fs::remove_file(&p);
        let url = format!("sqlite:{}", p.display());
        let db = DatabaseManager::new(&url).await.unwrap();
        let am = AudioManager::new(Config::default().audio, Arc::new(EventBus::new(10)))
            .with_config_store(db.config());
        let mut m = serde_json::Map::new();
        m.insert("shout_margin_db".into(), serde_json::json!(21.0));
        am.tuning_apply(&m).await.unwrap();
        assert_eq!(am.tuning_state().await.modified, vec!["shout_margin_db"]);
        am.tuning_save().await.unwrap();
        // saved: no longer "unsaved changes", and reset now returns to the saved value
        assert!(am.tuning_state().await.modified.is_empty());
        drop(am);
        drop(db);
        // new store on the same database file
        let db2 = DatabaseManager::new(&url).await.unwrap();
        let cfg = db2.config().load_config().await.unwrap();
        assert_eq!(cfg.audio.shout_margin_db, 21.0);
        let h = db2.config().history(5).await.unwrap();
        assert_eq!((h[0].key.as_str(), h[0].source.as_str()), ("audio", "tuning"));
        std::fs::remove_file(&p).ok();
    }

    #[tokio::test]
    async fn tuning_save_without_store_is_an_error() {
        assert!(audio().tuning_save().await.is_err());
    }

    async fn temp_store(tag: &str) -> (Arc<crate::services::config_store::ConfigStore>, std::path::PathBuf) {
        use crate::services::database_manager::DatabaseManager;
        let p = std::env::temp_dir().join(format!("volume-{tag}-{}.db", std::process::id()));
        let _ = std::fs::remove_file(&p);
        let db = DatabaseManager::new(&format!("sqlite:{}", p.display())).await.unwrap();
        (db.config(), p)
    }

    fn sink(pct: u32) -> crate::services::audio_output::SinkInfo {
        crate::services::audio_output::SinkInfo { name: "bluez_output.x".into(), description: None, bluetooth: true, volume_pct: Some(pct), muted: Some(false) }
    }

    #[tokio::test]
    async fn volume_is_applied_and_persisted() {
        use crate::services::audio_output::{parse_volume_request, VolumeRequest};
        let (store, p) = temp_store("ok").await;
        let req = parse_volume_request(Some(&serde_json::json!(140)), None).unwrap();
        assert_eq!(req, VolumeRequest { percent: 100, muted: None });
        let s = set_master_volume(&store, req, |r| Ok(sink(r.percent.into()))).await.unwrap();
        assert_eq!(s.volume_pct, Some(100));
        assert_eq!(store.load_config().await.unwrap().speaker.volume, Some(100));
        std::fs::remove_file(&p).ok();
    }

    #[tokio::test]
    async fn no_sink_still_saves_the_volume_but_reports_the_error() {
        use crate::services::audio_output::VolumeRequest;
        let (store, p) = temp_store("nosink").await;
        let e = set_master_volume(&store, VolumeRequest { percent: 30, muted: None }, |_| Err("no default audio sink".into())).await.unwrap_err();
        assert!(e.contains("no default audio sink") && e.contains("saved"));
        assert_eq!(store.load_config().await.unwrap().speaker.volume, Some(30));
        std::fs::remove_file(&p).ok();
    }

    #[tokio::test]
    async fn rejects_bad_seconds() {
        let r = record(&audio(), ClipRequest { reason: None, seconds: Some(-1.0), raw: None }).await;
        assert!(!r.success);
    }

    #[tokio::test]
    async fn errors_when_audio_not_started() {
        let r = record(&audio(), ClipRequest::default()).await;
        assert!(!r.success);
        assert!(r.error.unwrap().contains("not started"));
    }
}
