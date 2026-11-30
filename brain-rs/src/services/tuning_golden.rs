//! Golden regression test for the live-tuning HTTP contract (`/api/{audio,arena}/tuning*`).
//!
//! Drives both managers through the same sequence (default state, partial / clamped / rejected
//! updates, save into a seeded config section, reset) and compares every response body and the
//! stored section with `testdata/tuning_golden.json`. The descriptor list is recorded once per
//! endpoint (it never changes within a run). Regenerate deliberately with
//! `TUNING_GOLDEN_WRITE=1 cargo test tuning_golden`.

use crate::config::Config;
use crate::core::EventBus;
use crate::models::ApiResponse;
use crate::services::arena_manager::{ArenaManager, TuningOp};
use crate::services::database_manager::DatabaseManager;
use crate::services::{AudioManager, BleManager};
use crate::core::state_machine::StateMachine;
use serde_json::{json, Map, Value};
use std::sync::Arc;

fn obj(v: Value) -> Map<String, Value> {
    v.as_object().unwrap().clone()
}

/// The exact response text an HTTP handler would send (field order included).
fn raw<T: serde::Serialize>(r: Result<T, String>) -> Value {
    Value::String(match r {
        Ok(s) => serde_json::to_string(&ApiResponse::success(s)).unwrap(),
        Err(e) => serde_json::to_string(&ApiResponse::<()>::error(e)).unwrap(),
    })
}

/// The JSON body for a result without the (large, constant) descriptor list.
fn body<T: serde::Serialize>(r: Result<T, String>, _lean: bool) -> Value {
    let mut b: Value = serde_json::from_str(raw(r).as_str().unwrap()).unwrap();
    if let Some(d) = b.get_mut("data").and_then(Value::as_object_mut) {
        d.remove("params");
    }
    b
}

async fn temp_db(name: &str) -> (DatabaseManager, String) {
    let p = std::env::temp_dir().join(format!("tg-{name}-{}.db", std::process::id()));
    let _ = std::fs::remove_file(&p);
    let url = format!("sqlite:{}", p.display());
    (DatabaseManager::new(&url).await.unwrap(), p.display().to_string())
}

async fn audio_run() -> Value {
    let (db, path) = temp_db("audio").await;
    db.config().set_section("audio", json!({"sample_rate": 16000, "shout_sensitivity": 1.0}), "test").await.unwrap();
    let am = AudioManager::new(Config::default().audio, Arc::new(EventBus::new(10))).with_config_store(db.config());
    let mut o = Map::new();
    o.insert("get_default".into(), raw(Ok(am.tuning_state().await)));
    // The POST handler: apply, then state, or the error.
    let post = |u: Value| {
        let am = &am;
        async move {
            let r = match am.tuning_apply(&obj(u)).await {
                Ok(()) => Ok(am.tuning_state().await),
                Err(e) => Err(e),
            };
            body(r, true)
        }
    };
    o.insert("in_range".into(), post(json!({"shout_margin_db": 20.0, "vad_hangover_frames": 7.6, "shout_meter_gate": false})).await);
    o.insert("clamped".into(), post(json!({"shout_margin_db": 999, "vad_threshold": -3, "shout_min_features": 0, "shout_score_decay": 0.12345678})).await);
    o.insert("hi_above_lo".into(), post(json!({"shout_meter_lo_db": 60.0, "shout_meter_hi_db": 20.0, "shout_meter_shout_lo_db": 70.0, "shout_meter_shout_hi_db": 5.0, "shout_f0_min_hz": 500.0, "shout_f0_max_hz": 210.0})).await);
    o.insert("bool_from_number".into(), post(json!({"adaptive_enabled": 0, "shout_meter_gate": true})).await);
    o.insert("unknown_key".into(), post(json!({"shout_margin_db": 11.0, "nope": 1})).await);
    o.insert("wrong_type".into(), post(json!({"shout_margin_db": 12.0, "shout_meter_lo_db": "x"})).await);
    o.insert("null_value".into(), post(json!({"shout_margin_db": null})).await);
    o.insert("after_rejects".into(), body(Ok(am.tuning_state().await), true));
    am.tuning_reset().await;
    o.insert("reset".into(), body(Ok(am.tuning_state().await), true));
    post(json!({"shout_margin_db": 20.0, "shout_meter_lo_db": 33.0})).await;
    let saved = match am.tuning_save().await {
        Ok(()) => Ok(am.tuning_state().await),
        Err(e) => Err(e),
    };
    o.insert("save".into(), body(saved, true));
    o.insert("stored".into(), db.config().get_section("audio").await.unwrap().unwrap());
    post(json!({"shout_margin_db": 5.0, "vad_threshold": 0.5})).await;
    am.tuning_reset().await;
    o.insert("reset_to_saved".into(), body(Ok(am.tuning_state().await), true));
    let no_store = AudioManager::new(Config::default().audio, Arc::new(EventBus::new(10)));
    o.insert("save_without_store".into(), body(no_store.tuning_save().await.map(|_| 0), true));
    drop(am);
    drop(db);
    std::fs::remove_file(path).ok();
    Value::Object(o)
}

async fn arena_run() -> Value {
    let (db, path) = temp_db("arena").await;
    db.config()
        .set_section("arena", json!({"fault_grace_sec": 12, "warming_energy_threshold": 500.0, "energy_decay_rate": 2.0, "punch_points": 77.0}), "test")
        .await
        .unwrap();
    let config = Config::default();
    let bus = Arc::new(EventBus::new(256));
    let sm = Arc::new(StateMachine::new(bus.clone()));
    let audio = Arc::new(AudioManager::new(config.audio.clone(), bus.clone()));
    let ble = Arc::new(BleManager::new(config.ble.clone(), bus.clone()));
    let arena = ArenaManager::new(config, sm, bus, audio, ble).with_config_store(db.config());
    let mut o = Map::new();
    o.insert("get_default".into(), raw(arena.tuning(TuningOp::Get).await));
    let post = |u: Value| arena.tuning(TuningOp::Apply(obj(u)));
    o.insert("in_range".into(), body(post(json!({"punch_points": 40.0, "fight_duration_sec": 99.6, "energy_decay_per_sec": 3.25})).await, true));
    o.insert("clamped".into(), body(post(json!({"shout_strong_max_mult": 99, "cooldown_duration_sec": -4, "energy_bar_size": 1.0, "punch_points": 0.123456789})).await, true));
    o.insert("full_above_ref".into(), body(post(json!({"shout_strong_ref_db": 70.0, "shout_strong_full_db": 20.0})).await, true));
    o.insert("unknown_key".into(), body(post(json!({"punch_points": 41.0, "nope": 1})).await, true));
    o.insert("wrong_type".into(), body(post(json!({"punch_points": 41.0, "energy_bar_size": "x"})).await, true));
    o.insert("bool_rejected".into(), body(post(json!({"punch_points": 41.0, "energy_bar_size": true})).await, true));
    o.insert("null_value".into(), body(post(json!({"punch_points": null})).await, true));
    o.insert("after_rejects".into(), body(arena.tuning(TuningOp::Get).await, true));
    o.insert("reset".into(), body(arena.tuning(TuningOp::Reset).await, true));
    let _ = post(json!({"energy_bar_size": 500.0, "fight_duration_sec": 90})).await;
    o.insert("save".into(), body(arena.tuning(TuningOp::Save).await, true));
    o.insert("stored".into(), db.config().get_section("arena").await.unwrap().unwrap());
    let _ = post(json!({"punch_points": 5.0})).await;
    o.insert("reset_to_saved".into(), body(arena.tuning(TuningOp::Reset).await, true));
    let no_store = {
        let config = Config::default();
        let bus = Arc::new(EventBus::new(256));
        let sm = Arc::new(StateMachine::new(bus.clone()));
        let audio = Arc::new(AudioManager::new(config.audio.clone(), bus.clone()));
        let ble = Arc::new(BleManager::new(config.ble.clone(), bus.clone()));
        ArenaManager::new(config, sm, bus, audio, ble)
    };
    o.insert("save_without_store".into(), body(no_store.tuning(TuningOp::Save).await, true));
    drop(arena);
    drop(db);
    std::fs::remove_file(path).ok();
    Value::Object(o)
}

#[tokio::test]
async fn tuning_golden() {
    let got = json!({"audio": audio_run().await, "arena": arena_run().await});
    let path = concat!(env!("CARGO_MANIFEST_DIR"), "/src/services/testdata/tuning_golden.json");
    if std::env::var("TUNING_GOLDEN_WRITE").is_ok() {
        std::fs::write(path, serde_json::to_string_pretty(&got).unwrap() + "\n").unwrap();
        return;
    }
    let want: Value = serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
    // Compare section by section for a readable failure; ordering of object keys is part of the
    // contract, so also compare the serialised text.
    for (ep, w) in want.as_object().unwrap() {
        for (step, wv) in w.as_object().unwrap() {
            assert_eq!(&got[ep][step], wv, "{ep}/{step}");
        }
    }
    assert_eq!(serde_json::to_string(&got).unwrap(), serde_json::to_string(&want).unwrap());
}
