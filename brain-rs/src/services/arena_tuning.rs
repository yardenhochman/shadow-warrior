//! Live tuning of the game scoring and timing (the `arena` config section) from the dashboard.
//!
//! Same shape as `audio_tuning.rs`: [`PARAMS`] is the single descriptor table, the HTTP API
//! (`/api/arena/tuning`) and the dashboard card are generated from it, and [`apply`] / [`reset`] /
//! [`state`] / [`save_into_json`] work on an [`ArenaConfig`]. The arena manager keeps the live
//! config in one `Arc<RwLock<ArenaConfig>>` that every scoring step re-reads, so a change applies
//! to the next shout, punch or tick. The only writer of the stored section is the ConfigStore,
//! through [`save_into_json`].

use crate::config::ArenaConfig;
use crate::services::audio_tuning::Kind;
use serde::Serialize;
use serde_json::{Map, Value};

/// One tunable `arena.*` key.
#[derive(Serialize)]
pub struct Param {
    pub key: &'static str,
    pub label: &'static str,
    /// UI group: "bars", "shout", "punch" or "timing".
    pub group: &'static str,
    pub kind: Kind,
    pub min: f64,
    pub max: f64,
    pub step: f64,
    pub unit: &'static str,
    pub help: &'static str,
    #[serde(skip)]
    get: fn(&ArenaConfig) -> f64,
    #[serde(skip)]
    set: fn(&mut ArenaConfig, f64),
}

macro_rules! param {
    (f32, $field:ident, $group:expr, $label:expr, $min:expr, $max:expr, $step:expr, $unit:expr, $help:expr) => {
        Param {
            key: stringify!($field), label: $label, group: $group, kind: Kind::Float,
            min: $min, max: $max, step: $step, unit: $unit, help: $help,
            get: |c| c.$field as f64,
            set: |c, v| c.$field = v as f32,
        }
    };
    (u64, $field:ident, $group:expr, $label:expr, $min:expr, $max:expr, $step:expr, $unit:expr, $help:expr) => {
        Param {
            key: stringify!($field), label: $label, group: $group, kind: Kind::Int,
            min: $min, max: $max, step: $step, unit: $unit, help: $help,
            get: |c| c.$field as f64,
            set: |c, v| c.$field = v as u64,
        }
    };
}

/// All live-tunable keys, in UI order.
pub static PARAMS: &[Param] = &[
    param!(f32, energy_bar_size, "bars", "Energy bar size", 100.0, 10000.0, 50.0, "pts",
        "size of both bars: the SHOUT bar starts the fight when full, the FIGHT bar cuts to another effect preset"),
    param!(f32, energy_decay_per_sec, "bars", "SHOUT bar decay", 0.0, 100.0, 0.5, "pts/s",
        "the SHOUT bar loses this many points per second (the FIGHT bar never decays)"),
    param!(f32, shout_points_per_sec, "shout", "Points per shout-second", 0.0, 1000.0, 5.0, "pts/s",
        "points for each second of detected shouting at normal loudness (100 = 10 s fills the bar)"),
    param!(f32, shout_strong_max_mult, "shout", "Strong-shout max", 1.0, 10.0, 0.1, "x",
        "points multiplier for the loudest shouts; scales linearly with loudness (1 = off)"),
    param!(f32, shout_strong_ref_db, "shout", "Normal shout loudness", 0.0, 80.0, 0.5, "dB",
        "dB above the noise floor of a normal shout: 1x at and below this (the detector margin)"),
    param!(f32, shout_strong_full_db, "shout", "Full-strength loudness", 1.0, 100.0, 0.5, "dB",
        "dB above the noise floor at which the strong-shout max applies"),
    param!(f32, punch_points, "punch", "Points per normal punch", 0.0, 500.0, 0.5, "pts",
        "points of a normal punch (33.3 = 30 punches fill 1000); also what the LED pulse is scaled from"),
    param!(f32, punch_strong_max_mult, "punch", "Strong-punch max", 1.0, 20.0, 0.1, "x",
        "points multiplier for the hardest punches; scales linearly with punch power (1 = off)"),
    param!(f32, punch_ref_power, "punch", "Normal punch power", 1.0, 100.0, 1.0, "",
        "PunchDetected power (0..100) of a normal punch: 1x here and below, up to the max at ref x max (capped at 100)"),
    param!(u64, fight_duration_sec, "timing", "Fight length", 10.0, 3600.0, 5.0, "s",
        "the fight also ends when the song is over, whichever is first"),
    param!(u64, fight_inactivity_timeout_sec, "timing", "Fight inactivity", 5.0, 600.0, 5.0, "s",
        "no punch or shout for this long ends the fight"),
    param!(u64, cooldown_duration_sec, "timing", "Cooldown length", 0.0, 600.0, 5.0, "s",
        "COOLDOWN lasts this long, then SHOUT (or STANDBY if the player left)"),
];

pub fn param(key: &str) -> Option<&'static Param> {
    PARAMS.iter().find(|p| p.key == key)
}

fn json_value(p: &Param, v: f64) -> Value {
    match p.kind {
        Kind::Bool => Value::Bool(v >= 0.5),
        Kind::Int => Value::from(v.round() as i64),
        // Round-trip through f32 so 33.3f32 shows as 33.3, not 33.29999923706055.
        Kind::Float => Value::from(format!("{}", v as f32).parse::<f64>().unwrap_or(v)),
    }
}

/// Current values of all params, keyed by name.
pub fn values(cfg: &ArenaConfig) -> Map<String, Value> {
    PARAMS.iter().map(|p| (p.key.to_string(), json_value(p, (p.get)(cfg)))).collect()
}

/// Full state for the API: values, defaults and descriptors.
#[derive(Serialize)]
pub struct TuningState {
    pub values: Map<String, Value>,
    pub defaults: Map<String, Value>,
    pub params: &'static [Param],
    /// Keys whose current value differs from the saved / default value.
    pub modified: Vec<&'static str>,
}

pub fn state(cfg: &ArenaConfig, defaults: &ArenaConfig) -> TuningState {
    let modified = PARAMS.iter().filter(|p| (p.get)(cfg) != (p.get)(defaults)).map(|p| p.key).collect();
    TuningState { values: values(cfg), defaults: values(defaults), params: PARAMS, modified }
}

fn as_number(key: &str, v: &Value) -> Result<f64, String> {
    match v {
        Value::Number(n) => n.as_f64().filter(|x| x.is_finite()).ok_or_else(|| format!("{key}: not a finite number")),
        _ => Err(format!("{key}: expected a number")),
    }
}

/// Apply a partial update, clamping every value to its range. Unknown keys or non-numeric values
/// reject the whole request (nothing is applied). Keeps `full_db > ref_db`.
pub fn apply(cfg: &mut ArenaConfig, updates: &Map<String, Value>) -> Result<(), String> {
    let mut staged = Vec::with_capacity(updates.len());
    for (k, v) in updates {
        let p = param(k).ok_or_else(|| format!("unknown tuning key '{k}'"))?;
        let n = as_number(k, v)?;
        let n = match p.kind {
            Kind::Int => n.round().clamp(p.min, p.max),
            _ => n.clamp(p.min, p.max),
        };
        staged.push((p, n));
    }
    for (p, n) in staged {
        (p.set)(cfg, n);
    }
    if cfg.shout_strong_full_db < cfg.shout_strong_ref_db + 1.0 {
        cfg.shout_strong_full_db = cfg.shout_strong_ref_db + 1.0;
    }
    Ok(())
}

/// Copy every tunable from `defaults` into `cfg`.
pub fn reset(cfg: &mut ArenaConfig, defaults: &ArenaConfig) {
    for p in PARAMS {
        (p.set)(cfg, (p.get)(defaults));
    }
}

/// Write the tunables into the stored `arena` section (a JSON object): every key is written and
/// the pre-0da aliases are dropped, so a stale legacy value can never override a saved one
/// (see `ArenaConfig`). Foreign keys (`fault_grace_sec`, ...) are left alone.
pub fn save_into_json(section: &mut Value, cfg: &ArenaConfig) -> Result<(), String> {
    if section.is_null() {
        *section = Value::Object(Map::new());
    }
    let obj = section
        .as_object_mut()
        .ok_or("stored 'arena' section is not an object; fix it with `config set arena '{}'`")?;
    for p in PARAMS {
        obj.insert(p.key.to_string(), json_value(p, (p.get)(cfg)));
    }
    for legacy in ["warming_energy_threshold", "energy_decay_rate", "shout_energy_multiplier", "warming_timeout_sec"] {
        obj.remove(legacy);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn upd(v: Value) -> Map<String, Value> {
        v.as_object().unwrap().clone()
    }

    #[test]
    fn partial_update_clamps_and_rounds() {
        let mut c = ArenaConfig::default();
        apply(&mut c, &upd(json!({"punch_points": 40.0, "fight_duration_sec": 99.6, "shout_strong_max_mult": 99}))).unwrap();
        assert_eq!(c.punch_points, 40.0);
        assert_eq!(c.fight_duration_sec, 100);
        assert_eq!(c.shout_strong_max_mult, 10.0, "clamped to the range");
        assert_eq!(c.energy_bar_size, 1000.0, "untouched");
    }

    #[test]
    fn invalid_request_applies_nothing() {
        let mut c = ArenaConfig::default();
        let before = values(&c);
        assert!(apply(&mut c, &upd(json!({"punch_points": 40.0, "nope": 1}))).is_err());
        assert!(apply(&mut c, &upd(json!({"punch_points": 40.0, "energy_bar_size": "x"}))).is_err());
        assert_eq!(values(&c), before);
    }

    #[test]
    fn full_db_stays_above_ref_db() {
        let mut c = ArenaConfig::default();
        apply(&mut c, &upd(json!({"shout_strong_ref_db": 70.0, "shout_strong_full_db": 20.0}))).unwrap();
        assert!(c.shout_strong_full_db >= c.shout_strong_ref_db + 1.0);
    }

    #[test]
    fn descriptors_are_consistent_and_cover_every_tunable() {
        let c = ArenaConfig::default();
        for p in PARAMS {
            let v = (p.get)(&c);
            assert!(v >= p.min && v <= p.max, "{} default {} outside {}..{}", p.key, v, p.min, p.max);
            assert!(p.step > 0.0 && p.min < p.max);
        }
        let keys: std::collections::HashSet<_> = PARAMS.iter().map(|p| p.key).collect();
        assert_eq!(keys.len(), PARAMS.len());
        // Every key of the section except fault_grace_sec is tunable.
        let ser = serde_json::to_value(&c).unwrap();
        for k in ser.as_object().unwrap().keys().filter(|k| *k != "fault_grace_sec") {
            assert!(keys.contains(k.as_str()), "{k} has no tuning descriptor");
        }
    }

    #[test]
    fn reset_restores_defaults_and_state_reports_modified() {
        let defaults = ArenaConfig::default();
        let mut c = defaults.clone();
        apply(&mut c, &upd(json!({"energy_decay_per_sec": 9.0, "cooldown_duration_sec": 5}))).unwrap();
        let st = state(&c, &defaults);
        assert_eq!(st.modified, vec!["energy_decay_per_sec", "cooldown_duration_sec"]);
        reset(&mut c, &defaults);
        assert!(state(&c, &defaults).modified.is_empty());
    }

    /// Save writes the section; loading it back (as the next boot does) yields the same values,
    /// and a stored legacy alias cannot override a saved key.
    #[test]
    fn save_roundtrips_through_the_stored_section_and_drops_legacy_keys() {
        let mut c = ArenaConfig::default();
        apply(&mut c, &upd(json!({"energy_bar_size": 1000.0, "punch_points": 40.0, "fight_duration_sec": 90}))).unwrap();
        let mut stored = json!({
            "fault_grace_sec": 12, "warming_energy_threshold": 500.0, "energy_decay_rate": 2.0,
            "shout_energy_multiplier": 10.0
        });
        save_into_json(&mut stored, &c).unwrap();
        assert_eq!(stored["fault_grace_sec"], json!(12), "foreign keys untouched");
        assert!(stored.get("warming_energy_threshold").is_none() && stored.get("energy_decay_rate").is_none());
        let back: ArenaConfig = serde_json::from_value(stored.clone()).unwrap();
        assert_eq!(values(&back), values(&c));
        assert_eq!(back.energy_bar_size, 1000.0, "the legacy 500 does not come back");
        assert_eq!(back.fault_grace_sec, 12);
        // idempotent, and a null section becomes an object
        let again = stored.clone();
        save_into_json(&mut stored, &c).unwrap();
        assert_eq!(stored, again);
        let mut n = Value::Null;
        save_into_json(&mut n, &c).unwrap();
        assert_eq!(n["punch_points"], json!(40.0));
        assert!(save_into_json(&mut json!(5), &c).is_err());
    }
}
