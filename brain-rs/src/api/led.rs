//! Effect preset status and the debug / dashboard hook (`POST /api/led/preset`).
use axum::{extract::State, Json};
use serde::Deserialize;

use crate::api::status::AppState;
use crate::led::presets::{Mode, PresetId, PresetSelector};
use crate::models::{ApiResponse, LedPresetInfo, LedPresetsStatus};

/// The current preset per mode and the registry, for `/api/state` and the dashboard.
pub fn status(sel: &PresetSelector) -> LedPresetsStatus {
    LedPresetsStatus {
        shout: sel.current(Mode::Shout).map(|p| p.name().to_string()),
        fight: sel.current(Mode::Fight).map(|p| p.name().to_string()),
        fight_look: sel.fight_look().map(|l| l.map_or("classic", PresetId::name).to_string()),
        available: PresetId::ALL
            .iter()
            .map(|p| LedPresetInfo { name: p.name().to_string(), label: p.label().to_string() })
            .collect(),
    }
}

/// GET /api/led/presets
pub async fn get_presets(State(state): State<AppState>) -> Json<ApiResponse<LedPresetsStatus>> {
    Json(ApiResponse::success(status(&state.wled.presets())))
}

#[derive(Debug, Deserialize)]
pub struct PresetRequest {
    /// `shout` or `fight`.
    pub mode: String,
    /// A preset name (`inferno`, `ice_ghost`, ...), or `next` / `random`: a different random
    /// enabled preset, like a full fight bar does.
    pub preset: String,
}

/// POST /api/led/preset - force the preset of a mode (testing, dashboard dropdown). It cuts in on
/// the next frame when that mode is on the strips. A mode that is not running picks a new random
/// preset when it next starts.
pub async fn set_preset(
    State(state): State<AppState>,
    Json(req): Json<PresetRequest>,
) -> Json<ApiResponse<LedPresetsStatus>> {
    let Some(mode) = Mode::parse(&req.mode) else {
        return Json(ApiResponse::error(format!("unknown mode '{}': use shout or fight", req.mode)));
    };
    let sel = state.wled.presets();
    match req.preset.trim().to_ascii_lowercase().as_str() {
        "next" | "random" | "advance" => {
            if sel.advance(mode).is_none() {
                return Json(ApiResponse::error(format!("no {} presets enabled", mode.as_str())));
            }
        }
        name => match PresetId::parse(name) {
            Some(p) => sel.force(mode, p),
            None => {
                let all: Vec<&str> = PresetId::ALL.iter().map(|p| p.name()).collect();
                return Json(ApiResponse::error(format!("unknown preset '{name}': {}", all.join(", "))));
            }
        },
    }
    Json(ApiResponse::success(status(&sel)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::LedConfig;

    /// `led_presets` says the FIGHT look next to the picker's fight preset (the COOLDOWN colour); no key without a look.
    #[test]
    fn status_reports_the_fight_look() {
        let sel = PresetSelector::from_config(&LedConfig::default(), None);
        sel.enter(Mode::Fight);
        let st = status(&sel);
        assert_eq!((st.fight.as_deref(), st.fight_look.as_deref()), (Some("inferno"), Some("neon_dojo")));
        let classic = PresetSelector::from_config(&LedConfig { fight_look: "classic".into(), ..LedConfig::default() }, None);
        assert_eq!(status(&classic).fight_look.as_deref(), Some("classic"));
        let none = PresetSelector::from_config(&LedConfig { fight_look: String::new(), ..LedConfig::default() }, None);
        let json = serde_json::to_value(status(&none)).unwrap();
        assert!(json.get("fight_look").is_none(), "no key without a look: {json}");
    }
}
