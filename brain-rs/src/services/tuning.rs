//! Live tuning of a config section from the dashboard: the one implementation behind
//! `/api/audio/tuning*` (audio_tuning.rs) and `/api/arena/tuning*` (arena_tuning.rs).
//!
//! A config type opts in by implementing [`Tunable`]: it names the stored section, hands over its
//! descriptor table (a `&'static [Param<Self>]` built with [`param!`]) and the invariants to
//! restore after an update. This module supplies everything else:
//!
//! * [`apply`] / [`values`] / [`reset`] / [`state`]: partial update with clamping, readout,
//!   defaults, modified keys;
//! * [`save_into_json`]: merges values into the stored section (services/config_store.rs);
//! * [`TuningBase`]: the reset target ("config as loaded, or as last saved") and the
//!   apply / reset / save / state bookkeeping the managers share. The HTTP API and the dashboard
//!   are generated from the tables: a new numeric key appears in the UI by adding one row.

use crate::services::config_store::ConfigStore;
use serde::Serialize;
use serde_json::{Map, Value};
use std::sync::{Arc, PoisonError, RwLock};
use tokio::sync::RwLock as AsyncRwLock;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ParamKind {
    Float,
    Int,
    Bool,
}

/// One tunable key of the config `C`.
#[derive(Serialize)]
#[serde(bound = "")]
pub struct Param<C: 'static> {
    pub key: &'static str,
    pub label: &'static str,
    /// UI group, e.g. "meter" or "timing".
    pub group: &'static str,
    pub kind: ParamKind,
    pub min: f64,
    pub max: f64,
    pub step: f64,
    pub unit: &'static str,
    pub help: &'static str,
    #[serde(skip)]
    pub get: fn(&C) -> f64,
    #[serde(skip)]
    pub set: fn(&mut C, f64),
}

/// A config section with live-tunable keys.
pub trait Tunable: Clone + Send + Sync + 'static {
    /// Name of the stored config section (`audio`, `arena`).
    const SECTION: &'static str;
    /// Whether a JSON boolean is accepted as a value (it reads as 0 / 1).
    const ACCEPTS_BOOL: bool;
    /// Save writes every key (true) or only keys already stored or differing from the built-in
    /// defaults (false), so untouched keys keep following the defaults.
    const SAVE_ALL: bool;
    /// Stored keys of older versions, removed on save so they cannot override a saved value.
    const LEGACY_KEYS: &'static [&'static str] = &[];

    /// All tunable keys, in UI order.
    fn params() -> &'static [Param<Self>];
    /// The built-in defaults (what `save` compares against when not `SAVE_ALL`).
    fn builtin_defaults() -> Self;
    /// Restore cross-key invariants (e.g. `hi >= lo + 1`) after an update.
    fn constrain(&mut self);
    /// Read-only figures derived from the values, keyed by param group (the dashboard shows each under its group).
    fn readouts(&self) -> Map<String, Value> {
        Map::new()
    }
}

/// Descriptor row. `param!(f32|u32|u64, field, group, label, min, max, step, unit, help)` or
/// `param!(bool, field, group, label, help)`.
macro_rules! param {
    (f32, $field:ident, $group:expr, $label:expr, $min:expr, $max:expr, $step:expr, $unit:expr, $help:expr) => {
        $crate::services::tuning::Param {
            key: stringify!($field), label: $label, group: $group, kind: $crate::services::tuning::ParamKind::Float,
            min: $min, max: $max, step: $step, unit: $unit, help: $help,
            get: |c| c.$field as f64,
            set: |c, v| c.$field = v as f32,
        }
    };
    (u32, $field:ident, $group:expr, $label:expr, $min:expr, $max:expr, $step:expr, $unit:expr, $help:expr) => {
        $crate::services::tuning::Param {
            key: stringify!($field), label: $label, group: $group, kind: $crate::services::tuning::ParamKind::Int,
            min: $min, max: $max, step: $step, unit: $unit, help: $help,
            get: |c| c.$field as f64,
            set: |c, v| c.$field = v as u32,
        }
    };
    (u64, $field:ident, $group:expr, $label:expr, $min:expr, $max:expr, $step:expr, $unit:expr, $help:expr) => {
        $crate::services::tuning::Param {
            key: stringify!($field), label: $label, group: $group, kind: $crate::services::tuning::ParamKind::Int,
            min: $min, max: $max, step: $step, unit: $unit, help: $help,
            get: |c| c.$field as f64,
            set: |c, v| c.$field = v as u64,
        }
    };
    (bool, $field:ident, $group:expr, $label:expr, $help:expr) => {
        $crate::services::tuning::Param {
            key: stringify!($field), label: $label, group: $group, kind: $crate::services::tuning::ParamKind::Bool,
            min: 0.0, max: 1.0, step: 1.0, unit: "", help: $help,
            get: |c| if c.$field { 1.0 } else { 0.0 },
            set: |c, v| c.$field = v >= 0.5,
        }
    };
}
pub(crate) use param;

fn param_for<C: Tunable>(key: &str) -> Option<&'static Param<C>> {
    C::params().iter().find(|p| p.key == key)
}

fn json_value<C>(p: &Param<C>, v: f64) -> Value {
    match p.kind {
        ParamKind::Bool => Value::Bool(v >= 0.5),
        ParamKind::Int => Value::from(v.round() as i64),
        // Round-trip through f32 so 0.12f32 shows as 0.12, not 0.11999999731779099.
        ParamKind::Float => Value::from(format!("{}", v as f32).parse::<f64>().unwrap_or(v)),
    }
}

/// Current values of all params, keyed by name.
pub fn values<C: Tunable>(cfg: &C) -> Map<String, Value> {
    C::params().iter().map(|p| (p.key.to_string(), json_value(p, (p.get)(cfg)))).collect()
}

/// Full state for the API: values, defaults and descriptors.
#[derive(Serialize)]
#[serde(bound = "")]
pub struct TuningState<C: Tunable> {
    pub values: Map<String, Value>,
    /// The reset target: the config as loaded, or as last saved.
    pub defaults: Map<String, Value>,
    /// The built-in defaults ([`Tunable::builtin_defaults`]), shown as a hint next to each control.
    pub builtin: Map<String, Value>,
    pub params: &'static [Param<C>],
    /// Keys whose current value differs from the default (the reset target).
    pub modified: Vec<&'static str>,
    /// [`Tunable::readouts`] of the current values (absent when the section has none).
    #[serde(skip_serializing_if = "Map::is_empty")]
    pub readouts: Map<String, Value>,
}

pub fn state<C: Tunable>(cfg: &C, defaults: &C) -> TuningState<C> {
    let modified = C::params().iter().filter(|p| (p.get)(cfg) != (p.get)(defaults)).map(|p| p.key).collect();
    TuningState {
        values: values(cfg),
        defaults: values(defaults),
        builtin: values(&C::builtin_defaults()),
        params: C::params(),
        modified,
        readouts: cfg.readouts(),
    }
}

fn as_number<C: Tunable>(key: &str, v: &Value) -> Result<f64, String> {
    match v {
        Value::Number(n) => n.as_f64().filter(|x| x.is_finite()).ok_or_else(|| format!("{key}: not a finite number")),
        Value::Bool(b) if C::ACCEPTS_BOOL => Ok(if *b { 1.0 } else { 0.0 }),
        _ if C::ACCEPTS_BOOL => Err(format!("{key}: expected a number or boolean")),
        _ => Err(format!("{key}: expected a number")),
    }
}

/// Apply a partial update, clamping every value to its range. Unknown keys or non-numeric values
/// reject the whole request (nothing is applied). Then [`Tunable::constrain`] runs.
pub fn apply<C: Tunable>(cfg: &mut C, updates: &Map<String, Value>) -> Result<(), String> {
    let mut staged = Vec::with_capacity(updates.len());
    for (k, v) in updates {
        let p = param_for::<C>(k).ok_or_else(|| format!("unknown tuning key '{k}'"))?;
        let n = as_number::<C>(k, v)?;
        let n = match p.kind {
            ParamKind::Bool => if n >= 0.5 { 1.0 } else { 0.0 },
            ParamKind::Int => n.round().clamp(p.min, p.max),
            ParamKind::Float => n.clamp(p.min, p.max),
        };
        staged.push((p, n));
    }
    for (p, n) in staged {
        (p.set)(cfg, n);
    }
    cfg.constrain();
    Ok(())
}

/// Copy every tunable from `defaults` into `cfg`.
pub fn reset<C: Tunable>(cfg: &mut C, defaults: &C) {
    for p in C::params() {
        (p.set)(cfg, (p.get)(defaults));
    }
}

/// Write the tunables into the stored section (a JSON object), foreign keys untouched, legacy keys
/// dropped. Unless `SAVE_ALL`, a key is written only when already stored or different from
/// `defaults`.
pub fn save_into_json<C: Tunable>(section: &mut Value, cfg: &C, defaults: &C) -> Result<(), String> {
    if section.is_null() {
        *section = Value::Object(Map::new());
    }
    let name = C::SECTION;
    let obj = section
        .as_object_mut()
        .ok_or_else(|| format!("stored '{name}' section is not an object; fix it with `config set {name} '{{}}'`"))?;
    for p in C::params() {
        if C::SAVE_ALL || obj.contains_key(p.key) || (p.get)(cfg) != (p.get)(defaults) {
            obj.insert(p.key.to_string(), json_value(p, (p.get)(cfg)));
        }
    }
    for legacy in C::LEGACY_KEYS {
        obj.remove(*legacy);
    }
    Ok(())
}

/// The reset target of one manager's live config: the config as loaded, or as last saved.
#[derive(Clone)]
pub struct TuningBase<C>(Arc<RwLock<C>>);

impl<C: Tunable> TuningBase<C> {
    pub fn new(loaded: C) -> Self {
        Self(Arc::new(RwLock::new(loaded)))
    }

    fn get(&self) -> C {
        self.0.read().unwrap_or_else(PoisonError::into_inner).clone()
    }

    pub async fn state(&self, live: &AsyncRwLock<C>) -> TuningState<C> {
        let cur = live.read().await;
        state(&*cur, &self.0.read().unwrap_or_else(PoisonError::into_inner))
    }

    pub async fn apply(&self, live: &AsyncRwLock<C>, updates: &Map<String, Value>) -> Result<(), String> {
        apply(&mut *live.write().await, updates)
    }

    pub async fn reset(&self, live: &AsyncRwLock<C>) {
        let base = self.get();
        reset(&mut *live.write().await, &base);
    }

    /// Persist the live values into the stored section; they become the new reset target.
    pub async fn save(&self, live: &AsyncRwLock<C>, store: Option<&Arc<ConfigStore>>) -> Result<(), String> {
        let store = store.ok_or("no config database attached")?;
        let cur = live.read().await.clone();
        let defaults = C::builtin_defaults();
        store
            .update_section(C::SECTION, "tuning", |v| save_into_json(v, &cur, &defaults))
            .await
            .map_err(|e| format!("{e:#}"))?;
        *self.0.write().unwrap_or_else(PoisonError::into_inner) = cur;
        Ok(())
    }
}
