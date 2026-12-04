//! The FIGHT beat layer ([`layer`]) and its beat grids (docs/MUSIC.md "Play position"):
//! `<music.playlist_dir>/beats.json` from `music/beats.py`. Only `beats` and `accent` are read;
//! the drum and section fields are for the sim's other modes.
use std::collections::HashMap;
use std::path::Path;
use std::sync::Arc;

use serde::Deserialize;
use tracing::{info, warn};

mod layer;

pub use layer::{BeatGrid, BeatLayer, BeatStyle};

/// Beat grid per track file name.
pub type BeatGrids = HashMap<String, Arc<BeatGrid>>;

#[derive(Deserialize)]
struct Entry {
    #[serde(default)]
    beats: Vec<f64>,
    /// `null` entries count as missing (0.6 in the layer), as the sim's `??` does.
    #[serde(default)]
    accent: Vec<Option<f64>>,
}

/// Parse beats.json. Bad entries are skipped (logged), so one broken track does not drop the rest.
pub fn parse_beat_grids(json: &str) -> BeatGrids {
    let raw: HashMap<String, serde_json::Value> = match serde_json::from_str(json) {
        Ok(m) => m,
        Err(e) => {
            warn!("beats.json does not parse, the beat layer draws nothing: {e}");
            return HashMap::new();
        }
    };
    let mut out = HashMap::new();
    for (file, v) in raw {
        match serde_json::from_value::<Entry>(v) {
            Ok(e) if !e.beats.is_empty() => {
                // A missing accent reads as 0.6 in the layer; keep the list as long as the beats.
                let accent = e.accent.iter().map(|a| a.unwrap_or(0.6)).collect();
                out.insert(file, Arc::new(BeatGrid { beats: e.beats, accent }));
            }
            Ok(_) => {}
            Err(e) => warn!("beats.json: skipping {file}: {e}"),
        }
    }
    out
}

/// `<dir>/beats.json`, or no grids (logged) when it is missing or unreadable.
pub fn load_beat_grids(dir: &Path) -> BeatGrids {
    let path = dir.join("beats.json");
    match std::fs::read_to_string(&path) {
        Ok(s) => {
            let grids = parse_beat_grids(&s);
            info!("Beat layer: {} track grid(s) from {:?}", grids.len(), path);
            grids
        }
        Err(e) => {
            warn!("Beat layer on but {:?} is not readable ({e}): no music will get a beat", path);
            HashMap::new()
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_beats_and_accent_and_skips_bad_entries() {
        let g = parse_beat_grids(
            r#"{"a.mp3": {"bpm": 120, "beats": [0.5, 1.0, 1.5], "accent": [1, null], "kick": {"t": [0.5], "a": [1]}},
                "empty.mp3": {"beats": []}, "bad.mp3": {"beats": "x"}}"#,
        );
        assert_eq!(g.len(), 1);
        assert_eq!(g["a.mp3"].beats, vec![0.5, 1.0, 1.5]);
        assert_eq!(g["a.mp3"].accent, vec![1.0, 0.6]);
        assert!(parse_beat_grids("not json").is_empty());
    }

    /// The repo's beats.json parses, with a grid for every track that has beats.
    #[test]
    fn the_repo_file_parses() {
        let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../music");
        let Ok(s) = std::fs::read_to_string(dir.join("beats.json")) else { return };
        let g = parse_beat_grids(&s);
        let raw: HashMap<String, serde_json::Value> = serde_json::from_str(&s).unwrap();
        let with_beats = raw.values().filter(|v| v["beats"].as_array().is_some_and(|b| !b.is_empty())).count();
        assert_eq!(g.len(), with_beats);
        assert!(g.values().all(|x| x.beats.windows(2).all(|w| w[0] <= w[1])), "beat times ascend");
    }
}
