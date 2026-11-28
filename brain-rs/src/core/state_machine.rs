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

impl FromStr for ArenaState {
    type Err = String;
    /// Case-insensitive. The old names SUSPENDED / IDLE / WARMING are accepted as aliases
    /// so stored data and old clients keep working; output always uses the new names.
    fn from_str(s: &str) -> Result<Self, Self::Err> {
        match s.trim().to_ascii_uppercase().as_str() {
            "OFF" | "SUSPENDED" => Ok(ArenaState::Off),
            "STANDBY" | "IDLE" => Ok(ArenaState::Standby),
            "SHOUT" | "WARMING" => Ok(ArenaState::Shout),
            "FIGHT" => Ok(ArenaState::Fight),
            "COOLDOWN" => Ok(ArenaState::Cooldown),
            _ => Err(format!("Unknown state: {}", s)),
        }
    }
}

impl ArenaState {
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
}

impl StateMachine {
    /// Create a new state machine starting in Off state
    pub fn new(event_bus: SharedEventBus) -> Self {
        Self {
            current_state: Arc::new(RwLock::new(ArenaState::Off)),
            state_entered_at: Arc::new(RwLock::new(Utc::now())),
            event_bus,
            hooks: Arc::new(RwLock::new(Vec::new())),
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

    /// Transition to a new state
    pub async fn transition(&self, to: ArenaState) -> Result<(), StateTransitionError> {
        let from = self.current_state().await;

        if from == to {
            return Ok(()); // Already in target state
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
        self.event_bus.publish(Event::state_changed(
            from.to_string(),
            to.to_string(),
        ));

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

        Ok(())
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
    use super::*;
    use crate::core::EventBus;

    const ALL: [ArenaState; 5] = [
        ArenaState::Off,
        ArenaState::Standby,
        ArenaState::Shout,
        ArenaState::Fight,
        ArenaState::Cooldown,
    ];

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
        for s in ALL {
            assert_eq!(s.to_string().parse::<ArenaState>(), Ok(s));
        }
    }
}
