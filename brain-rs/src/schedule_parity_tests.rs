//! Music day schedule parity, the brain's reader (verifier, 5.12): every case in
//! `simulator/web/test/schedule_parity.json` (shared with `simulator/live/test_music_schedule_edges.py` and
//! `simulator/web/test/schedule_parity.mjs`) written to a playlist dir and read with `load_schedule` gives the
//! same on-air list per date as the bridge and the simulator. A case's `known_bug.rs` expects this reader to
//! disagree and fails once it agrees (then remove the marker).
//! A bug this still misses: `play()` passes `arena_today(Utc::now())` (Asia/Jerusalem, tested in music_manager.rs), but
//! the call itself is not exercised here.
use std::collections::BTreeMap;
use std::path::PathBuf;

use chrono::NaiveDate;
use serde_json::Value;

use crate::services::music_manager::{load_schedule, on_air};

const CASES: &str = include_str!("../../simulator/web/test/schedule_parity.json");

fn names(v: &[PathBuf]) -> Vec<String> {
    v.iter().map(|p| p.file_name().unwrap().to_string_lossy().into_owned()).collect()
}

#[test]
fn the_brain_agrees_with_the_shared_schedule_cases() {
    let cases: Value = serde_json::from_str(CASES).unwrap();
    let mut problems = Vec::new();
    let mut expected_fails = Vec::new();
    let dir = std::env::temp_dir().join(format!("sw-sched-parity-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    for c in cases["cases"].as_array().unwrap() {
        let name = c["name"].as_str().unwrap();
        std::fs::write(dir.join("schedule.json"), c["text"].as_str().unwrap()).unwrap();
        let sched = load_schedule(&dir);
        let library: Vec<PathBuf> = c["files"].as_array().unwrap().iter().map(|f| dir.join(f.as_str().unwrap())).collect();
        let mut got = BTreeMap::new();
        let mut want = BTreeMap::new();
        for (d, files) in c["expect"].as_object().unwrap() {
            let today = NaiveDate::parse_from_str(d, "%Y-%m-%d").unwrap();
            got.insert(d.clone(), names(&on_air(&library, &sched, today)));
            want.insert(d.clone(), files.as_array().unwrap().iter().map(|f| f.as_str().unwrap().to_string()).collect::<Vec<_>>());
        }
        match c.get("known_bug").and_then(|k| k.get("rs")) {
            Some(bug) if got == want => problems.push(format!("known bug fixed? remove known_bug.rs of {:?} ({})", name, bug)),
            Some(_) => expected_fails.push(name.to_string()),
            None if got != want => problems.push(format!("{}: got {:?}, want {:?}", name, got, want)),
            None => {}
        }
    }
    let _ = std::fs::remove_dir_all(&dir);
    eprintln!("known bugs (expected to disagree): {:?}", expected_fails);
    assert!(problems.is_empty(), "{}", problems.join("\n"));
}
