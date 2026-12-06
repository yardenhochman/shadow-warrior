use async_trait::async_trait;
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use std::fmt;
use std::str::FromStr;
use std::sync::Arc;
use tokio::sync::RwLock;
use tracing::{info, warn};

use super::events::{Event, SharedEventBus};

/// Arena states for the Shadow Warrior system (see docs/GAME.md).
///
/// JSON uses the variant names (`"Off"`, `"Standby"`, ...). The pre-rework names
/// (`Suspended`, `Idle`, `Warming`) are still accepted on input.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum ArenaState {
    /// Disconnected, scheduled off, or in error: nothing reacts, strip off (or an error light)
    #[serde(alias = "Suspended", alias = "SUSPENDED", alias = "OFF")]
    Off,
    /// No user detected: minor ambient light, reacts to presence only
    #[serde(alias = "Idle", alias = "IDLE", alias = "STANDBY")]
    Standby,
    /// User detected: shouts charge the energy bar
    #[serde(alias = "Warming", alias = "WARMING", alias = "SHOUT")]
    Shout,
    /// Active fight session: punches and shouts score
    #[serde(alias = "FIGHT")]
    Fight,
    /// Cool down period after fight
    #[serde(alias = "COOLDOWN")]
    Cooldown,
}

impl fmt::Display for ArenaState {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            ArenaState::Off => write!(f, "OFF"),
            ArenaState::Standby => write!(f, "STANDBY"),
            ArenaState::Shout => write!(f, "SHOUT"),
            ArenaState::Fight => write!(f, "FIGHT"),
            ArenaState::Cooldown => write!(f, "COOLDOWN"),
        }
    }
}

/// Serde adapter (`#[serde(with = ...)]`) keeping the upper-case wire spelling of
/// [`ArenaState`] (`"OFF"`, `"STANDBY"`, ...) that the SSE stream and recorded sessions use;
/// the derived serde impl spells the variant names (`"Off"`). Reads accept either, plus the
/// legacy aliases, via `FromStr`.
pub mod wire_name {
    use super::ArenaState;
    use serde::{Deserialize, Deserializer, Serializer};

    pub fn serialize<S: Serializer>(state: &ArenaState, s: S) -> Result<S::Ok, S::Error> {
        s.collect_str(state)
    }

    pub fn deserialize<'de, D: Deserializer<'de>>(d: D) -> Result<ArenaState, D::Error> {
        let name = String::deserialize(d)?;
        name.parse().map_err(serde::de::Error::custom)
    }
}

impl FromStr for ArenaState {
    type Err = String;
    /// Case-insensitive. The old names ([`ArenaState::LEGACY_NAMES`]) are accepted as aliases
    /// so stored data and old clients keep working; output always uses the new names.
    fn from_str(s: &str) -> Result<Self, Self::Err> {
        let name = s.trim().to_ascii_lowercase();
        Self::ALL
            .into_iter()
            .find(|st| st.key() == name)
            .or_else(|| Self::LEGACY_NAMES.iter().find(|(old, _)| *old == name).map(|(_, st)| *st))
            .ok_or_else(|| format!("Unknown state: {}", s))
    }
}

impl ArenaState {
    pub const ALL: [ArenaState; 5] = [
        ArenaState::Off,
        ArenaState::Standby,
        ArenaState::Shout,
        ArenaState::Fight,
        ArenaState::Cooldown,
    ];

    /// Pre-rework state names (lower case) and the state each became. The single home of the
    /// aliases: `FromStr` and the `wled.effects` config keys read it; the `#[serde(alias)]`
    /// attributes on the variants cannot, so a test checks them against it; the dashboard's
    /// `legacy` map in `web/app.js` is checked by `dashboard_legacy_state_names_match_the_brain`.
    pub const LEGACY_NAMES: [(&'static str, ArenaState); 3] = [
        ("suspended", ArenaState::Off),
        ("idle", ArenaState::Standby),
        ("warming", ArenaState::Shout),
    ];

    /// Lower-case name used in config keys (`wled.effects.standby`, plug `states`).
    pub fn key(self) -> String {
        self.to_string().to_ascii_lowercase()
    }

    /// The pre-rework name of this state, if it had one.
    pub fn legacy_key(self) -> Option<&'static str> {
        Self::LEGACY_NAMES.iter().find(|(_, st)| *st == self).map(|(old, _)| *old)
    }

    /// The states to pass through, in order and ending with `to`, to get from this state to `to` along valid transitions
    /// (empty when already there; `None` never happens for the five states). Off is only a stop when it is the target:
    /// it would blank the strip and broadcast "suspended" on the way. For a forced change (`POST /api/arena/state`): FIGHT ->
    /// STANDBY walks FIGHT -> COOLDOWN -> SHOUT -> STANDBY, so every state's hooks run and the fight's music stops.
    pub fn path_to(self, to: ArenaState) -> Option<Vec<ArenaState>> {
        let mut prev: Vec<(ArenaState, ArenaState)> = Vec::new(); // (state, came from)
        let mut queue = std::collections::VecDeque::from([self]);
        while let Some(at) = queue.pop_front() {
            if at == to {
                let mut path = vec![at];
                let mut cur = at;
                while let Some((_, from)) = prev.iter().find(|(s, _)| *s == cur) {
                    path.push(*from);
                    cur = *from;
                }
                path.reverse();
                return Some(path[1..].to_vec());
            }
            for next in Self::ALL {
                let seen = next == self || prev.iter().any(|(s, _)| *s == next);
                if !seen && at.can_transition_to(next) && (next != ArenaState::Off || to == ArenaState::Off) {
                    prev.push((next, at));
                    queue.push_back(next);
                }
            }
        }
        None
    }

    /// Check if a transition from this state to another is valid (docs/GAME.md, Transitions).
    pub fn can_transition_to(&self, to: ArenaState) -> bool {
        use ArenaState::*;
        matches!(
            (self, to),
            (Off, Standby) | (Standby, Shout) | (Shout, Standby) |
            (Shout, Fight) | (Fight, Cooldown) | (Cooldown, Shout) |
            // Anything can go to Off
            (_, Off)
        )
    }
}

/// State machine for managing arena states with lifecycle hooks
pub struct StateMachine {
    current_state: Arc<RwLock<ArenaState>>,
    state_entered_at: Arc<RwLock<DateTime<Utc>>>,
    event_bus: SharedEventBus,
    hooks: Arc<RwLock<Vec<Box<dyn StateHook>>>>,
    /// Held for a whole transition (validity check, hooks, state write, event): concurrent
    /// callers (fight monitor, schedule, faults, API, cooldown timer) are applied one at a time,
    /// each checked against the state the previous one left.
    transition_lock: Arc<tokio::sync::Mutex<()>>,
}

impl StateMachine {
    /// Create a new state machine starting in Off state
    pub fn new(event_bus: SharedEventBus) -> Self {
        Self {
            current_state: Arc::new(RwLock::new(ArenaState::Off)),
            state_entered_at: Arc::new(RwLock::new(Utc::now())),
            event_bus,
            hooks: Arc::new(RwLock::new(Vec::new())),
            transition_lock: Arc::new(tokio::sync::Mutex::new(())),
        }
    }

    /// Get the current state
    pub async fn current_state(&self) -> ArenaState {
        *self.current_state.read().await
    }

    /// Get the time when the current state was entered
    pub async fn state_entered_at(&self) -> DateTime<Utc> {
        *self.state_entered_at.read().await
    }

    /// Register a state hook
    pub async fn register_hook(&self, hook: Box<dyn StateHook>) {
        self.hooks.write().await.push(hook);
    }

    /// Transition to a new state. Hooks must not call `transition` themselves (they would wait
    /// on the lock): follow-up transitions go through a spawned task, like the cooldown timer.
    pub async fn transition(&self, to: ArenaState) -> Result<(), StateTransitionError> {
        self.transition_if(to, |_, _| true).await.map(|_| ())
    }

    /// Automatic transitions (timers, presence, faults) say which state they leave: applied only
    /// if the machine is still in `from`, so a reaction to an old event cannot act on a newer
    /// state. `Ok(false)` = the machine had moved on, nothing done.
    pub async fn transition_from(&self, from: ArenaState, to: ArenaState) -> Result<bool, StateTransitionError> {
        self.transition_if(to, |state, _| state == from).await
    }

    /// Transition only if `expect(current state, time it was entered)` holds, checked under the
    /// transition lock. `Ok(false)` = precondition failed, nothing done. `expect` runs before the
    /// hooks and `StateChanged`, so an event published from it (only when it returns true) is
    /// published by the winner alone and precedes the state change.
    pub async fn transition_if(
        &self,
        to: ArenaState,
        expect: impl FnOnce(ArenaState, DateTime<Utc>) -> bool,
    ) -> Result<bool, StateTransitionError> {
        let _serial = self.transition_lock.lock().await;
        let from = self.current_state().await;
        if !expect(from, self.state_entered_at().await) {
            return Ok(false);
        }

        if from == to {
            return Ok(true); // Already in target state
        }

        if !from.can_transition_to(to) {
            return Err(StateTransitionError::InvalidTransition { from, to });
        }

        info!("State transition: {} -> {}", from, to);

        // Call on_exit hooks
        let hooks = self.hooks.read().await;
        for hook in hooks.iter() {
            if let Err(e) = hook.on_exit(from).await {
                warn!("Hook on_exit error during {} -> {}: {}", from, to, e);
            }
        }

        // Update state
        {
            let mut current = self.current_state.write().await;
            let mut entered_at = self.state_entered_at.write().await;
            *current = to;
            *entered_at = Utc::now();
        }

        // Publish state change event
        self.event_bus.publish(Event::state_changed(from, to));

        // Call on_enter hooks
        for hook in hooks.iter() {
            if let Err(e) = hook.on_enter(to).await {
                warn!("Hook on_enter error during {} -> {}: {}", from, to, e);
            }
        }

        // Call on_transition hooks
        for hook in hooks.iter() {
            if let Err(e) = hook.on_transition(from, to).await {
                warn!("Hook on_transition error during {} -> {}: {}", from, to, e);
            }
        }

        Ok(true)
    }

}

/// Hook interface for state machine lifecycle events
#[async_trait]
pub trait StateHook: Send + Sync {
    /// Called when exiting a state
    async fn on_exit(&self, _state: ArenaState) -> Result<(), Box<dyn std::error::Error>> {
        Ok(())
    }

    /// Called when entering a state
    async fn on_enter(&self, _state: ArenaState) -> Result<(), Box<dyn std::error::Error>> {
        Ok(())
    }

    /// Called after a state transition completes
    async fn on_transition(
        &self,
        _from: ArenaState,
        _to: ArenaState,
    ) -> Result<(), Box<dyn std::error::Error>> {
        Ok(())
    }
}

/// State transition errors
#[derive(Debug, thiserror::Error)]
pub enum StateTransitionError {
    #[error("Invalid transition from {from} to {to}")]
    InvalidTransition { from: ArenaState, to: ArenaState },
}

#[cfg(test)]
mod tests {
    /// Two transitions racing from the same state: exactly one wins, and the published
    /// StateChanged events always chain (each `from` is the previous `to`).
    #[tokio::test]
    async fn concurrent_transitions_are_serialised() {
        struct SlowExit;
        #[async_trait]
        impl StateHook for SlowExit {
            async fn on_exit(&self, _s: ArenaState) -> Result<(), Box<dyn std::error::Error>> {
                tokio::time::sleep(std::time::Duration::from_millis(20)).await;
                Ok(())
            }
        }
        let bus = Arc::new(crate::core::EventBus::new(64));
        let sm = Arc::new(StateMachine::new(bus.clone()));
        sm.register_hook(Box::new(SlowExit)).await;
        let mut rx = bus.subscribe();
        for s in [ArenaState::Standby, ArenaState::Shout, ArenaState::Fight] {
            sm.transition(s).await.unwrap();
        }
        let (a, b) = (sm.clone(), sm.clone());
        let (ra, rb) = tokio::join!(a.transition(ArenaState::Cooldown), b.transition(ArenaState::Off));
        // FIGHT -> COOLDOWN and FIGHT -> OFF both valid; afterwards COOLDOWN -> OFF is valid too,
        // OFF -> COOLDOWN is not: so either both succeed in order, or OFF first and COOLDOWN fails.
        assert!(rb.is_ok());
        let mut prev = ArenaState::Off;
        let mut chain = Vec::new();
        while let Some(crate::core::Event::StateChanged { from, to, .. }) = rx.try_recv() {
            assert_eq!(from, prev, "events chain: {chain:?} then {from}->{to}");
            chain.push(format!("{from}->{to}"));
            prev = to;
        }
        assert_eq!(prev, sm.current_state().await, "last event is the current state");
        if ra.is_ok() {
            assert_eq!(chain.last().unwrap(), "COOLDOWN->OFF");
        }
    }

    use super::*;
    use crate::core::EventBus;

    const ALL: [ArenaState; 5] = ArenaState::ALL;

    #[tokio::test]
    async fn test_state_machine_transitions() {
        let event_bus = Arc::new(EventBus::new(10));
        let sm = StateMachine::new(event_bus);
        assert_eq!(sm.current_state().await, ArenaState::Off);
        for next in [
            ArenaState::Standby,
            ArenaState::Shout,
            ArenaState::Fight,
            ArenaState::Cooldown,
            ArenaState::Shout,
            ArenaState::Standby,
            ArenaState::Off,
        ] {
            sm.transition(next).await.unwrap();
            assert_eq!(sm.current_state().await, next);
        }
    }

    #[tokio::test]
    async fn test_invalid_transitions() {
        let event_bus = Arc::new(EventBus::new(10));
        let sm = StateMachine::new(event_bus);
        sm.transition(ArenaState::Standby).await.unwrap();
        // Standby -> Fight must go through Shout
        assert!(sm.transition(ArenaState::Fight).await.is_err());
        assert_eq!(sm.current_state().await, ArenaState::Standby);
    }

    #[test]
    fn transition_table() {
        use ArenaState::*;
        let valid = [
            (Off, Standby),
            (Standby, Shout),
            (Shout, Standby),
            (Shout, Fight),
            (Fight, Cooldown),
            (Cooldown, Shout),
            (Standby, Off),
            (Shout, Off),
            (Fight, Off),
            (Cooldown, Off),
        ];
        for from in ALL {
            for to in ALL {
                if from == to {
                    continue;
                }
                assert_eq!(
                    from.can_transition_to(to),
                    valid.contains(&(from, to)),
                    "{from} -> {to}"
                );
            }
        }
        // Off only leads to Standby; a fight never skips COOLDOWN.
        assert!(!Off.can_transition_to(Shout));
        assert!(!Fight.can_transition_to(Standby));
        assert!(!Fight.can_transition_to(Shout));
        assert!(!Cooldown.can_transition_to(Standby));
    }

    #[test]
    fn old_names_parse_as_aliases() {
        for (old, new) in [
            ("SUSPENDED", ArenaState::Off),
            ("suspended", ArenaState::Off),
            ("IDLE", ArenaState::Standby),
            ("Idle", ArenaState::Standby),
            ("WARMING", ArenaState::Shout),
            ("warming", ArenaState::Shout),
            ("Fight", ArenaState::Fight),
        ] {
            assert_eq!(old.parse::<ArenaState>(), Ok(new), "{old}");
        }
        assert!("nonsense".parse::<ArenaState>().is_err());
        // JSON: old PascalCase and upper-case names deserialize, new names are emitted
        for (j, new) in [
            ("\"Suspended\"", ArenaState::Off),
            ("\"Idle\"", ArenaState::Standby),
            ("\"Warming\"", ArenaState::Shout),
            ("\"WARMING\"", ArenaState::Shout),
        ] {
            assert_eq!(serde_json::from_str::<ArenaState>(j).unwrap(), new, "{j}");
        }
        assert_eq!(serde_json::to_string(&ArenaState::Standby).unwrap(), "\"Standby\"");
        // the serde aliases (literals, cannot read the const) agree with LEGACY_NAMES
        for (old, new) in ArenaState::LEGACY_NAMES {
            let (upper, mut pascal) = (old.to_uppercase(), old.to_string());
            pascal[..1].make_ascii_uppercase();
            for spelling in [upper, pascal] {
                let json = format!("\"{spelling}\"");
                assert_eq!(serde_json::from_str::<ArenaState>(&json).unwrap(), new, "{json}");
            }
        }
        for s in ALL {
            assert_eq!(s.to_string().parse::<ArenaState>(), Ok(s));
        }
    }
}

#[cfg(test)]
mod path_tests {
    use super::ArenaState::{self, *};

    #[test]
    fn forced_changes_walk_the_valid_transitions_and_avoid_off_on_the_way() {
        let path = |a: ArenaState, b: ArenaState| a.path_to(b).unwrap();
        assert_eq!(path(Fight, Standby), vec![Cooldown, Shout, Standby], "a forced STANDBY ends the fight through COOLDOWN");
        assert_eq!(path(Cooldown, Standby), vec![Shout, Standby]);
        assert_eq!(path(Standby, Fight), vec![Shout, Fight]);
        assert_eq!(path(Off, Fight), vec![Standby, Shout, Fight]);
        assert_eq!(path(Shout, Standby), vec![Standby]);
        assert_eq!(path(Fight, Off), vec![Off]);
        assert!(path(Shout, Shout).is_empty());
        for a in ArenaState::ALL {
            for b in ArenaState::ALL {
                let steps = a.path_to(b).unwrap_or_else(|| panic!("{a} -> {b}"));
                let mut at = a;
                for s in &steps {
                    assert!(at.can_transition_to(*s), "{a} -> {b}: {at} -> {s}");
                    at = *s;
                }
                assert_eq!(at, b);
                assert!(!steps.iter().take(steps.len().saturating_sub(1)).any(|s| *s == Off), "{a} -> {b} passes through OFF");
            }
        }
    }
}
