//! The FIGHT beat layer ([`layer`]) and its beat grids (docs/MUSIC.md "Play position"):
//! `<music.playlist_dir>/beats.json` from `music/beats.py`. Read: `beats`, `accent`, the drum hit
//! lists (`kick`, `snare`, `hat`, `mel`), the riff lead (`lead`, `riff`, `gtr`) and, for the dance
//! mode (drums = 3), `energy`, `bar` and `sections`.
use std::collections::HashMap;
use std::path::Path;
use std::sync::Arc;

use serde::Deserialize;
use tracing::{info, warn};

mod layer;

pub use layer::{BeatGrid, BeatLayer, BeatStyle, HitList};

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

/// `{t, a}` as in beats.json; a `null` or missing strength counts as 0.6.
#[derive(Deserialize, Default)]
struct RawHits {
    #[serde(default)]
    t: Vec<f64>,
    #[serde(default)]
    a: Vec<Option<f64>>,
}

/// One optional field of a track entry. A field that does not parse is skipped (logged) and the
/// track keeps the rest, so one bad list does not drop the beat dance.
fn field<T: serde::de::DeserializeOwned + Default>(file: &str, v: &serde_json::Value, key: &str) -> T {
    match v.get(key) {
        None | Some(serde_json::Value::Null) => T::default(),
        Some(x) => serde_json::from_value(x.clone()).unwrap_or_else(|e| {
            warn!("beats.json: {file}: skipping `{key}`: {e}");
            T::default()
        }),
    }
}

fn hits(file: &str, v: &serde_json::Value, key: &str) -> HitList {
    let raw: RawHits = field(file, v, key);
    HitList { a: raw.a.iter().map(|a| a.unwrap_or(0.6)).collect(), t: raw.t }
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
        match serde_json::from_value::<Entry>(v.clone()) {
            Ok(e) if !e.beats.is_empty() => {
                // A missing accent reads as 0.6 in the layer; keep the list as long as the beats.
                let accent = e.accent.iter().map(|a| a.unwrap_or(0.6)).collect();
                let grid = BeatGrid {
                    beats: e.beats,
                    accent,
                    kick: hits(&file, &v, "kick"),
                    snare: hits(&file, &v, "snare"),
                    hat: hits(&file, &v, "hat"),
                    mel: hits(&file, &v, "mel"),
                    riff: hits(&file, &v, "riff"),
                    gtr: field(&file, &v, "gtr"),
                    lead: field(&file, &v, "lead"),
                    energy: field(&file, &v, "energy"),
                    bar: field::<Option<f64>>(&file, &v, "bar").unwrap_or(0.0),
                    sections: field(&file, &v, "sections"),
                };
                out.insert(file, Arc::new(grid));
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
        assert_eq!(g["a.mp3"].kick, HitList { t: vec![0.5], a: vec![1.0] });
        assert!(g["a.mp3"].gtr.is_empty() && g["a.mp3"].lead.is_none());
        assert!(g["a.mp3"].energy.is_empty() && g["a.mp3"].sections.is_empty() && g["a.mp3"].bar == 0.0);
    }

    /// Dance mode fields: energy per beat, the bar phase and section starts.
    #[test]
    fn reads_dance_fields() {
        let g = parse_beat_grids(r#"{"a.mp3": {"beats": [1.0, 2.0], "energy": [0.2, 0.9], "bar": 3, "sections": [1.0, 2.0]},
                "b.mp3": {"beats": [1.0], "bar": null, "energy": "bad"}}"#);
        assert_eq!(g["a.mp3"].energy, vec![0.2, 0.9]);
        assert_eq!(g["a.mp3"].bar, 3.0);
        assert_eq!(g["a.mp3"].sections, vec![1.0, 2.0]);
        assert!(g["b.mp3"].energy.is_empty() && g["b.mp3"].bar == 0.0);
    }

    /// Drum, riff and guitar fields: null strengths read 0.6, a bad field is dropped but the
    /// track (and its beats) stays.
    #[test]
    fn reads_drums_riff_and_gtr_and_survives_a_bad_field() {
        let g = parse_beat_grids(
            r#"{"a.mp3": {"beats": [1.0, 2.0], "lead": "riff",
                  "kick": {"t": [0.5, 1.5], "a": [0.9, null]}, "snare": {"t": [1.0]},
                  "hat": {"t": "bad"}, "mel": {"t": [2.0], "a": [0.4]},
                  "riff": {"t": [1.1, 1.9], "a": [1, 0.5]}, "gtr": [0, 0.5, 1]}}"#,
        );
        let a = &g["a.mp3"];
        assert_eq!(a.kick, HitList { t: vec![0.5, 1.5], a: vec![0.9, 0.6] });
        assert_eq!(a.snare, HitList { t: vec![1.0], a: vec![] });
        assert_eq!(a.hat, HitList::default());
        assert_eq!(a.mel.a, vec![0.4]);
        assert_eq!(a.riff.t, vec![1.1, 1.9]);
        assert_eq!(a.gtr, vec![0.0, 0.5, 1.0]);
        assert_eq!(a.lead.as_deref(), Some("riff"));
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
        let walk = &g["07-pantera-walk.mp3"];
        assert_eq!(walk.lead.as_deref(), Some("riff"));
        assert!(!walk.riff.t.is_empty() && !walk.gtr.is_empty() && !walk.kick.t.is_empty());
        for x in g.values() {
            for h in [&x.kick, &x.snare, &x.hat, &x.mel, &x.riff] {
                assert!(h.t.windows(2).all(|w| w[0] <= w[1]) && h.a.len() <= h.t.len(), "hit lists ascend");
            }
        }
    }
}
