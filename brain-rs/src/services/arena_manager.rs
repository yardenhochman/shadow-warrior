use anyhow::Result;
use async_trait::async_trait;
use chrono::{DateTime, Utc};
use std::sync::Arc;
use tokio::sync::RwLock;
use tokio::time::{interval, sleep};
use tracing::{info, warn};

use crate::config::{ArenaConfig, Config};
use crate::core::{
    ArenaState, Event, FaultKind, FightEndReason, SharedEventBus, StateMachine, StateHook,
};
use crate::models::{ArenaStateInfo, Statistics};
use crate::services::{AudioManager, BleManager, EnergyBar};

#[derive(Clone)]
pub struct ArenaManager {
    config: Arc<RwLock<ArenaConfig>>,
    state_machine: Arc<StateMachine>,
    event_bus: SharedEventBus,
    audio_manager: Arc<AudioManager>,
    ble_manager: Arc<BleManager>,

    // State-specific data
    energy_bar: Arc<RwLock<Option<EnergyBar>>>,
    fight_started_at: Arc<RwLock<Option<DateTime<Utc>>>>,
    last_activity_at: Arc<RwLock<DateTime<Utc>>>,

    // Statistics
    total_sessions: Arc<RwLock<u64>>,
    current_session_punches: Arc<RwLock<u32>>,
    current_session_max_power: Arc<RwLock<f32>>,
    started_at: DateTime<Utc>,

    // Set false by the schedule service while the game is scheduled off
    schedule_gate: Arc<std::sync::atomic::AtomicBool>,

    // Last fused presence. PresenceDetected fires only on change, so a player
    // who stays through COOLDOWN (or was there when the arena came back from OFF)
    // needs this to get on to SHOUT.
    present: Arc<std::sync::atomic::AtomicBool>,

    // The confirmed fault that keeps the arena OFF (services/fault_monitor.rs), if any.
    fault: Arc<RwLock<Option<(FaultKind, String)>>>,
}

impl ArenaManager {
    pub fn new(
        config: Config,
        state_machine: Arc<StateMachine>,
        event_bus: SharedEventBus,
        audio_manager: Arc<AudioManager>,
        ble_manager: Arc<BleManager>,
    ) -> Self {
        Self {
            config: Arc::new(RwLock::new(config.arena)),
            state_machine,
            event_bus,
            audio_manager,
            ble_manager,
            energy_bar: Arc::new(RwLock::new(None)),
            fight_started_at: Arc::new(RwLock::new(None)),
            last_activity_at: Arc::new(RwLock::new(Utc::now())),
            total_sessions: Arc::new(RwLock::new(0)),
            current_session_punches: Arc::new(RwLock::new(0)),
            current_session_max_power: Arc::new(RwLock::new(0.0)),
            started_at: Utc::now(),
            schedule_gate: Arc::new(std::sync::atomic::AtomicBool::new(true)),
            present: Arc::new(std::sync::atomic::AtomicBool::new(false)),
            fault: Arc::new(RwLock::new(None)),
        }
    }

    /// Share the schedule gate; presence is ignored while it reads false.
    pub fn with_schedule_gate(mut self, gate: Arc<std::sync::atomic::AtomicBool>) -> Self {
        self.schedule_gate = gate;
        self
    }

    /// Start the arena manager
    pub async fn start(
        self: Arc<Self>,
        mut command_rx: tokio::sync::mpsc::UnboundedReceiver<crate::api::status::ArenaCommand>,
    ) -> Result<()> {
        info!("Starting arena manager");

        // Handle API commands via channel
        let manager_for_commands = self.clone();
        tokio::spawn(async move {
            while let Some(cmd) = command_rx.recv().await {
                use crate::api::status::ArenaCommand;
                match cmd {
                    ArenaCommand::GetState(tx) => {
                        let state = manager_for_commands.get_state_info().await;
                        let _ = tx.send(state);
                    }
                    ArenaCommand::GetStatistics(tx) => {
                        let stats = manager_for_commands.get_statistics().await;
                        let _ = tx.send(stats);
                    }
                    ArenaCommand::ResetStatistics => {
                        manager_for_commands.reset_statistics().await;
                    }
                    ArenaCommand::GetTunables(tx) => {
                        let tunables = manager_for_commands.get_tunables().await;
                        let _ = tx.send(tunables);
                    }
                    ArenaCommand::UpdateTunables(tunables) => {
                        manager_for_commands.update_tunables(tunables).await;
                    }
                }
            }
        });

        // Register state hooks for bookkeeping and event publishing only.
        // Hardware effects are now handled by each manager's own event loop.
        let hook = ArenaStateHook {
            config: self.config.clone(),
            event_bus: self.event_bus.clone(),
            state_machine: self.state_machine.clone(),
            energy_bar: self.energy_bar.clone(),
            fight_started_at: self.fight_started_at.clone(),
            last_activity_at: self.last_activity_at.clone(),
            total_sessions: self.total_sessions.clone(),
            current_session_punches: self.current_session_punches.clone(),
            current_session_max_power: self.current_session_max_power.clone(),
            present: self.present.clone(),
        };
        self.state_machine
            .register_hook(Box::new(hook))
            .await;

        // Music playback is now handled in main.rs via event subscription
        // (moved out to avoid holding non-Send MusicManager reference)

        // Subscribe to events
        let mut event_rx = self.event_bus.subscribe();
        let manager = self.clone();

        tokio::spawn(async move {
            loop {
                match event_rx.recv().await {
                    Ok(event) => {
                        manager.handle_event(event).await;
                    }
                    Err(e) => {
                        warn!("Event receive error: {}", e);
                        break;
                    }
                }
            }
        });

        // Start background tasks
        self.clone().start_energy_decay_task();
        self.clone().start_fight_monitor_task();

        Ok(())
    }

    /// Handle incoming events
    async fn handle_event(&self, event: Event) {
        match event {
            Event::PresenceDetected { detected } => {
                self.handle_presence(detected).await;
            }
            Event::ShoutDetected {
                intensity,
                duration_sec: _,
                level_db: _,
            } => {
                self.handle_shout(intensity).await;
            }
            Event::PunchDetected { power, .. } => {
                self.handle_punch(power).await;
            }
            Event::EnergyFull => {
                self.handle_energy_full().await;
            }
            Event::FaultChanged { kind, reason } => {
                self.handle_fault(kind, reason).await;
            }
            Event::MusicTrackEnded { .. } => {
                // The fight's song is over: the fight is too (it never switches songs).
                self.end_fight(FightEndReason::SongFinished).await;
            }
            Event::StateChanged { to, .. } => {
                if to.parse::<ArenaState>() == Ok(ArenaState::Standby) {
                    self.handle_standby_entered().await;
                }
            }
            _ => {}
        }
    }

    /// A confirmed fault (red / yellow light) sends the arena OFF; its end brings it back to
    /// STANDBY unless the schedule is closed.
    async fn handle_fault(&self, kind: Option<FaultKind>, reason: String) {
        *self.fault.write().await = kind.map(|k| (k, reason.clone()));
        let current = self.state_machine.current_state().await;
        match kind {
            Some(k) => {
                if current != ArenaState::Off {
                    warn!("Fault ({}): {}; arena goes OFF", k.as_str(), reason);
                    let _ = self.state_machine.transition(ArenaState::Off).await;
                }
            }
            None => {
                if current == ArenaState::Off && self.schedule_gate.load(std::sync::atomic::Ordering::SeqCst) {
                    info!("Fault cleared, arena back to STANDBY");
                    let _ = self.state_machine.transition(ArenaState::Standby).await;
                }
            }
        }
    }

    /// STANDBY was entered (startup, recovery from OFF, presence loss): keep OFF while a
    /// fault is active (the schedule opening must not light a broken arena), and send a
    /// player who is already there on to SHOUT.
    async fn handle_standby_entered(&self) {
        if self.fault.read().await.is_some() {
            let _ = self.state_machine.transition(ArenaState::Off).await;
            return;
        }
        if self.present.load(std::sync::atomic::Ordering::SeqCst)
            && self.schedule_gate.load(std::sync::atomic::Ordering::SeqCst)
        {
            info!("Player already present, STANDBY -> SHOUT");
            let _ = self.state_machine.transition(ArenaState::Shout).await;
        }
    }

    /// End a running fight: publish why and go to COOLDOWN. Nothing happens outside FIGHT.
    async fn end_fight(&self, reason: FightEndReason) {
        if self.state_machine.current_state().await != ArenaState::Fight {
            return;
        }
        info!("Fight ended: {:?}", reason);
        self.event_bus.publish(Event::FightEnded { reason, timestamp: Utc::now() });
        let _ = self.state_machine.transition(ArenaState::Cooldown).await;
    }

    /// Handle presence detection. STANDBY <-> SHOUT is driven by presence alone: a player
    /// arriving wakes STANDBY into SHOUT, losing presence in SHOUT drops back to STANDBY
    /// (there is no timeout for silence). FIGHT and COOLDOWN run their course; OFF reacts to
    /// nothing, the flag is only remembered for when the arena comes back.
    async fn handle_presence(&self, detected: bool) {
        if detected && !self.schedule_gate.load(std::sync::atomic::Ordering::SeqCst) {
            info!("Presence ignored: game is scheduled off");
            return;
        }
        self.present.store(detected, std::sync::atomic::Ordering::SeqCst);
        let current_state = self.state_machine.current_state().await;

        match (detected, current_state) {
            (true, ArenaState::Standby) => {
                info!("Presence detected, STANDBY -> SHOUT");
                let _ = self.state_machine.transition(ArenaState::Shout).await;
            }
            (false, ArenaState::Shout) => {
                info!("Presence lost, SHOUT -> STANDBY");
                let _ = self.state_machine.transition(ArenaState::Standby).await;
            }
            _ => {}
        }
    }

    /// Handle shout detection. Only SHOUT (fills the energy bar) and FIGHT (activity) react;
    /// STANDBY, COOLDOWN and OFF ignore shouts completely.
    async fn handle_shout(&self, intensity: f32) {
        match self.state_machine.current_state().await {
            ArenaState::Shout => {
                if let Some(energy_bar) = self.energy_bar.read().await.as_ref() {
                    energy_bar.add_energy(intensity).await;
                }
            }
            ArenaState::Fight => {
                // A shout is activity: restart the inactivity clock.
                *self.last_activity_at.write().await = Utc::now();
            }
            _ => {}
        }
    }

    /// Handle punch detection
    async fn handle_punch(&self, power: f32) {
        let current_state = self.state_machine.current_state().await;

        if current_state == ArenaState::Fight {
            // Update statistics
            *self.current_session_punches.write().await += 1;

            let mut max_power = self.current_session_max_power.write().await;
            if power > *max_power {
                *max_power = power;
            }

            // Update last activity time
            *self.last_activity_at.write().await = Utc::now();

            info!("Punch detected: power={:.1}, total punches={}", power, *self.current_session_punches.read().await);
        }
    }

    /// Handle energy bar full
    async fn handle_energy_full(&self) {
        let current_state = self.state_machine.current_state().await;

        if current_state == ArenaState::Shout {
            info!("Energy bar full, transitioning to FIGHT");
            let _ = self.state_machine.transition(ArenaState::Fight).await;
        }
    }

    /// Start energy decay task (for SHOUT state)
    fn start_energy_decay_task(self: Arc<Self>) {
        tokio::spawn(async move {
            let mut ticker = interval(std::time::Duration::from_millis(100)); // 10Hz update

            loop {
                ticker.tick().await;

                let current_state = self.state_machine.current_state().await;
                if current_state == ArenaState::Shout {
                    if let Some(energy_bar) = self.energy_bar.read().await.as_ref() {
                        energy_bar.decay(0.1).await; // 0.1 seconds
                    }
                }
            }
        });
    }

    /// Start fight monitor task (fight length and inactivity; the song end arrives as an event)
    fn start_fight_monitor_task(self: Arc<Self>) {
        tokio::spawn(async move {
            let mut ticker = interval(std::time::Duration::from_secs(1)); // Check every second

            loop {
                ticker.tick().await;

                let current_state = self.state_machine.current_state().await;
                if current_state == ArenaState::Fight {
                    let fight_started = self.fight_started_at.read().await;

                    if let Some(started_at) = *fight_started {
                        let elapsed = Utc::now() - started_at;

                        let config = self.config.read().await;
                        // Check if fight duration exceeded
                        if elapsed.num_seconds() >= config.fight_duration_sec as i64 {
                            info!("Fight duration elapsed, ending fight");
                            drop(config); // Release lock
                            drop(fight_started); // Release lock
                            self.event_bus.publish(Event::FightEnded {
                                reason: FightEndReason::TimeElapsed,
                                timestamp: Utc::now(),
                            });
                            let _ = self.state_machine.transition(ArenaState::Cooldown).await;
                            continue;
                        }

                        // Check for inactivity
                        let last_activity = *self.last_activity_at.read().await;
                        let inactive_duration = Utc::now() - last_activity;

                        if inactive_duration.num_seconds()
                            >= config.fight_inactivity_timeout_sec as i64
                        {
                            info!("Fight inactivity timeout, ending fight");
                            drop(config); // Release lock
                            drop(fight_started); // Release lock
                            self.event_bus.publish(Event::FightEnded {
                                reason: FightEndReason::InactivityTimeout,
                                timestamp: Utc::now(),
                            });
                            let _ = self.state_machine.transition(ArenaState::Cooldown).await;
                        }
                    }
                }
            }
        });
    }

    /// Get current arena state info
    pub async fn get_state_info(&self) -> ArenaStateInfo {
        let current_state = self.state_machine.current_state().await;
        let state_entered_at = self.state_machine.state_entered_at().await;
        let time_in_state = Utc::now() - state_entered_at;

        let config = self.config.read().await;
        let mut info = ArenaStateInfo {
            current_state,
            state_entered_at,
            time_in_state_sec: time_in_state.num_milliseconds() as f64 / 1000.0,
            energy: None,
            max_energy: None,
            energy_percentage: None,
            fight_elapsed_sec: None,
            fight_remaining_sec: None,
            time_since_last_activity_sec: None,
            off_reason: None,
            fault_reason: None,
        };

        // Add state-specific data
        if current_state == ArenaState::Off {
            let fault = self.fault.read().await.clone();
            info.off_reason = Some(match &fault {
                Some((kind, _)) => kind.as_str(),
                None if !self.schedule_gate.load(std::sync::atomic::Ordering::SeqCst) => "schedule",
                None => "manual",
            }.to_string());
            info.fault_reason = fault.map(|(_, reason)| reason);
        } else if current_state == ArenaState::Shout {
            if let Some(energy_bar) = self.energy_bar.read().await.as_ref() {
                let current = energy_bar.current().await;
                let max = config.warming_energy_threshold;
                info.energy = Some(current);
                info.max_energy = Some(max);
                info.energy_percentage = Some(current / max);
            }
        } else if current_state == ArenaState::Fight {
            if let Some(started_at) = *self.fight_started_at.read().await {
                let elapsed = (Utc::now() - started_at).num_milliseconds() as f64 / 1000.0;
                let remaining = (config.fight_duration_sec as f64 - elapsed).max(0.0);
                info.fight_elapsed_sec = Some(elapsed);
                info.fight_remaining_sec = Some(remaining);

                let last_activity = *self.last_activity_at.read().await;
                let inactive = (Utc::now() - last_activity).num_milliseconds() as f64 / 1000.0;
                info.time_since_last_activity_sec = Some(inactive);
            }
        }

        info
    }

    /// Get statistics
    pub async fn get_statistics(&self) -> Statistics {
        Statistics {
            total_sessions: *self.total_sessions.read().await,
            current_session_punches: *self.current_session_punches.read().await,
            current_session_max_power: *self.current_session_max_power.read().await,
            latest_acceleration: None, // TODO: Get from BLE manager via events
            latest_audio_level_db: None, // TODO: Get from AudioManager via events
            uptime_sec: (Utc::now() - self.started_at).num_milliseconds() as f64 / 1000.0,
        }
    }

    /// Reset session statistics
    pub async fn reset_statistics(&self) {
        info!("Resetting arena statistics");
        *self.total_sessions.write().await = 0;
        *self.current_session_punches.write().await = 0;
        *self.current_session_max_power.write().await = 0.0;
    }

    /// Get current game tunables
    pub async fn get_tunables(&self) -> crate::models::GameTunables {
        let config = self.config.read().await;
        let audio_config_lock = self.audio_manager.config();
        let audio_config = audio_config_lock.read().await;
        let ble_config_lock = self.ble_manager.config();
        let ble_config = ble_config_lock.read().await;
        
        crate::models::GameTunables {
            warming_energy_threshold: config.warming_energy_threshold,
            shout_energy_multiplier: config.shout_energy_multiplier,
            energy_decay_rate: config.energy_decay_rate,
            fight_duration_sec: config.fight_duration_sec,
            fight_inactivity_timeout_sec: config.fight_inactivity_timeout_sec,
            cooldown_duration_sec: config.cooldown_duration_sec,
            shout_sensitivity: audio_config.shout_sensitivity,
            vad_threshold: audio_config.vad_threshold,
            shout_margin_db: audio_config.shout_margin_db,
            shout_playback_margin_db: audio_config.shout_playback_margin_db,
            shout_min_duration_sec: audio_config.shout_min_duration_sec,
            shout_min_features: audio_config.shout_min_features,
            shout_gap_frames: audio_config.shout_gap_frames,
            shout_score_threshold: audio_config.shout_score_threshold,
            punch_threshold: ble_config.threshold,
            punch_alpha: ble_config.alpha,
        }
    }

    /// Update game tunables
    pub async fn update_tunables(&self, tunables: crate::models::GameTunables) {
        info!("Updating game tunables");
        let mut config = self.config.write().await;
        
        config.warming_energy_threshold = tunables.warming_energy_threshold;
        config.shout_energy_multiplier = tunables.shout_energy_multiplier;
        config.energy_decay_rate = tunables.energy_decay_rate;
        config.fight_duration_sec = tunables.fight_duration_sec;
        config.fight_inactivity_timeout_sec = tunables.fight_inactivity_timeout_sec;
        config.cooldown_duration_sec = tunables.cooldown_duration_sec;

        // Update active energy bar if it exists
        if let Some(energy_bar) = self.energy_bar.read().await.as_ref() {
            energy_bar.update_parameters(
                tunables.warming_energy_threshold,
                tunables.shout_energy_multiplier,
                tunables.energy_decay_rate
            ).await;
        }

        // Update hardware managers
        self.audio_manager.update_shout_tunables(&tunables).await;

        let _ = self.ble_manager.update_parameters(
            tunables.punch_alpha,
            tunables.punch_threshold
        ).await;
    }
}

// State hook: bookkeeping and event publishing only.
// Hardware managers (WLED, Tasmota) react to StateChanged via their own event loops.
#[derive(Clone)]
struct ArenaStateHook {
    config: Arc<RwLock<ArenaConfig>>,
    event_bus: SharedEventBus,
    state_machine: Arc<StateMachine>,
    energy_bar: Arc<RwLock<Option<EnergyBar>>>,
    fight_started_at: Arc<RwLock<Option<DateTime<Utc>>>>,
    last_activity_at: Arc<RwLock<DateTime<Utc>>>,
    total_sessions: Arc<RwLock<u64>>,
    current_session_punches: Arc<RwLock<u32>>,
    current_session_max_power: Arc<RwLock<f32>>,
    present: Arc<std::sync::atomic::AtomicBool>,
}

// Implement StateHook for the lightweight wrapper
#[async_trait]
impl StateHook for ArenaStateHook {
    async fn on_enter(&self, state: ArenaState) -> Result<(), Box<dyn std::error::Error>> {
        info!("Entering state: {}", state);

        // Hardware effects (WLED, Tasmota) are applied by each manager's
        // own event loop reacting to the StateChanged event published by
        // StateMachine after this hook returns.
        match state {
            ArenaState::Off => {}
            ArenaState::Standby => {
                self.event_bus.publish(Event::SessionStarted {
                    timestamp: Utc::now(),
                });
            }
            ArenaState::Shout => {
                let config = self.config.read().await;
                let energy_bar = EnergyBar::new(
                    config.warming_energy_threshold,
                    config.shout_energy_multiplier,
                    config.energy_decay_rate,
                    self.event_bus.clone(),
                );
                *self.energy_bar.write().await = Some(energy_bar);
                *self.last_activity_at.write().await = Utc::now();
            }
            ArenaState::Fight => {
                let now = Utc::now();
                *self.fight_started_at.write().await = Some(now);
                // Inactivity clock starts with the fight, not at the last punch of
                // a previous fight (or process start), or the fight ends in 1s.
                *self.last_activity_at.write().await = now;
                *self.current_session_punches.write().await = 0;
                *self.current_session_max_power.write().await = 0.0;
                *self.total_sessions.write().await += 1;
                self.event_bus.publish(Event::FightStarted {
                    timestamp: Utc::now(),
                });
            }
            ArenaState::Cooldown => {
                self.event_bus.publish(Event::SessionEnded {
                    timestamp: Utc::now(),
                });
                let state_machine = self.state_machine.clone();
                let config_clone = self.config.clone();
                let present = self.present.clone();
                tokio::spawn(async move {
                    let cooldown_duration = config_clone.read().await.cooldown_duration_sec;
                    sleep(std::time::Duration::from_secs(cooldown_duration)).await;
                    let current = state_machine.current_state().await;
                    if current == ArenaState::Cooldown {
                        info!("Cooldown complete, transitioning to SHOUT");
                        let _ = state_machine.transition(ArenaState::Shout).await;
                        // Presence loss fired once, during the fight or the cooldown; a player
                        // who left meanwhile takes SHOUT on to STANDBY here.
                        if !present.load(std::sync::atomic::Ordering::SeqCst)
                            && state_machine.current_state().await == ArenaState::Shout
                        {
                            info!("Player left during the fight, SHOUT -> STANDBY");
                            let _ = state_machine.transition(ArenaState::Standby).await;
                        }
                    }
                });
            }
        }

        Ok(())
    }

    async fn on_exit(&self, state: ArenaState) -> Result<(), Box<dyn std::error::Error>> {
        info!("Exiting state: {}", state);

        match state {
            ArenaState::Shout => {
                // Clear energy bar
                *self.energy_bar.write().await = None;
            }
            ArenaState::Fight => {
                // Clear fight start time
                *self.fight_started_at.write().await = None;
            }
            _ => {}
        }

        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::core::EventBus;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::time::Duration;

    struct Rig {
        bus: SharedEventBus,
        sm: Arc<StateMachine>,
        arena: Arc<ArenaManager>,
        gate: Arc<AtomicBool>,
    }

    /// Arena manager on a fresh bus, started and moved OFF -> STANDBY like `main` does.
    async fn rig(tweak: impl FnOnce(&mut Config)) -> Rig {
        let mut config = Config::default();
        config.arena.cooldown_duration_sec = 0;
        tweak(&mut config);
        let bus: SharedEventBus = Arc::new(EventBus::new(256));
        let sm = Arc::new(StateMachine::new(bus.clone()));
        let audio = Arc::new(AudioManager::new(config.audio.clone(), bus.clone()));
        let ble = Arc::new(BleManager::new(config.ble.clone(), bus.clone()));
        let gate = Arc::new(AtomicBool::new(true));
        let arena = Arc::new(
            ArenaManager::new(config, sm.clone(), bus.clone(), audio, ble).with_schedule_gate(gate.clone()),
        );
        let (_tx, rx) = tokio::sync::mpsc::unbounded_channel();
        arena.clone().start(rx).await.unwrap();
        assert_eq!(sm.current_state().await, ArenaState::Off, "the machine starts OFF");
        sm.transition(ArenaState::Standby).await.unwrap();
        Rig { bus, sm, arena, gate }
    }

    async fn wait_state(sm: &StateMachine, want: ArenaState) -> bool {
        wait_state_for(sm, want, 2000).await
    }

    async fn wait_state_for(sm: &StateMachine, want: ArenaState, ms: u64) -> bool {
        for _ in 0..ms / 20 {
            if sm.current_state().await == want {
                return true;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        false
    }

    fn present(bus: &SharedEventBus, detected: bool) {
        bus.publish(Event::PresenceDetected { detected });
    }

    /// Presence fires only on change: one "present" reaches SHOUT, a player who stays gets
    /// another round after COOLDOWN, and leaving takes SHOUT back to STANDBY.
    #[tokio::test]
    async fn presence_drives_standby_shout_and_the_next_round() {
        let r = rig(|_| {}).await;
        present(&r.bus, true);
        assert!(wait_state(&r.sm, ArenaState::Shout).await, "STANDBY -> SHOUT on presence");

        r.sm.transition(ArenaState::Fight).await.unwrap();
        r.sm.transition(ArenaState::Cooldown).await.unwrap();
        assert!(wait_state(&r.sm, ArenaState::Shout).await, "COOLDOWN -> SHOUT after the cooldown");
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert_eq!(r.sm.current_state().await, ArenaState::Shout, "player still there");

        present(&r.bus, false);
        assert!(wait_state(&r.sm, ArenaState::Standby).await, "presence lost: SHOUT -> STANDBY");
    }

    /// A player who left during the fight takes SHOUT on to STANDBY after the cooldown.
    #[tokio::test]
    async fn player_who_left_during_the_fight_ends_in_standby() {
        let r = rig(|_| {}).await;
        present(&r.bus, true);
        assert!(wait_state(&r.sm, ArenaState::Shout).await);
        r.sm.transition(ArenaState::Fight).await.unwrap();
        present(&r.bus, false);
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert_eq!(r.sm.current_state().await, ArenaState::Fight, "presence loss does not stop a fight");
        r.sm.transition(ArenaState::Cooldown).await.unwrap();
        assert!(wait_state(&r.sm, ArenaState::Standby).await);
    }

    /// No timeout in SHOUT: silence alone never sends the player back to STANDBY.
    #[tokio::test]
    async fn shout_has_no_silence_timeout() {
        let r = rig(|_| {}).await;
        present(&r.bus, true);
        assert!(wait_state(&r.sm, ArenaState::Shout).await);
        tokio::time::sleep(Duration::from_millis(2500)).await;
        assert_eq!(r.sm.current_state().await, ArenaState::Shout);
    }

    /// STANDBY ignores shouts and punches completely: no energy, no state change.
    #[tokio::test]
    async fn standby_ignores_shouts_and_punches() {
        let r = rig(|_| {}).await;
        for _ in 0..30 {
            r.bus.publish(Event::shout_detected(1.0, 1.0, 80.0));
            r.bus.publish(Event::punch_detected(5.0, 0.0, 0.0, 5.0));
        }
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert_eq!(r.sm.current_state().await, ArenaState::Standby);
        let info = r.arena.get_state_info().await;
        assert!(info.energy.is_none(), "no energy bar in STANDBY");
        assert_eq!(r.arena.get_statistics().await.current_session_punches, 0);

        // SHOUT starts from an empty bar: the earlier shouts left nothing behind.
        present(&r.bus, true);
        assert!(wait_state(&r.sm, ArenaState::Shout).await);
        assert_eq!(r.arena.get_state_info().await.energy, Some(0.0));
    }

    /// Shouts fill the SHOUT bar; a full bar starts the FIGHT.
    #[tokio::test]
    async fn shouts_fill_the_bar_and_start_the_fight() {
        let r = rig(|c| c.arena.warming_energy_threshold = 20.0).await;
        present(&r.bus, true);
        assert!(wait_state(&r.sm, ArenaState::Shout).await);
        for _ in 0..10 {
            r.bus.publish(Event::shout_detected(1.0, 1.0, 80.0));
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert!(wait_state(&r.sm, ArenaState::Fight).await);
    }

    #[tokio::test]
    async fn fight_ends_after_the_inactivity_timeout() {
        let r = rig(|c| {
            c.arena.fight_inactivity_timeout_sec = 1;
            c.arena.cooldown_duration_sec = 60;
        })
        .await;
        let mut rx = r.bus.subscribe();
        present(&r.bus, true);
        assert!(wait_state(&r.sm, ArenaState::Shout).await);
        r.sm.transition(ArenaState::Fight).await.unwrap();
        assert!(wait_state_for(&r.sm, ArenaState::Cooldown, 4000).await);
        let mut reason = None;
        while let Ok(e) = rx.try_recv() {
            if let Event::FightEnded { reason: why, .. } = e {
                reason = Some(why);
            }
        }
        assert!(matches!(reason, Some(FightEndReason::InactivityTimeout)));
    }

    /// Punches and shouts both count as activity in FIGHT.
    #[tokio::test]
    async fn punches_and_shouts_keep_a_fight_alive() {
        let r = rig(|c| {
            c.arena.fight_inactivity_timeout_sec = 2;
            c.arena.cooldown_duration_sec = 60;
        })
        .await;
        present(&r.bus, true);
        assert!(wait_state(&r.sm, ArenaState::Shout).await);
        r.sm.transition(ArenaState::Fight).await.unwrap();
        for i in 0..8 {
            if i % 2 == 0 {
                r.bus.publish(Event::shout_detected(0.5, 0.5, 70.0));
            } else {
                r.bus.publish(Event::punch_detected(2.0, 0.0, 0.0, 2.0));
            }
            tokio::time::sleep(Duration::from_millis(500)).await;
        }
        assert_eq!(r.sm.current_state().await, ArenaState::Fight, "4 s of activity, 2 s timeout");
        assert!(wait_state_for(&r.sm, ArenaState::Cooldown, 4000).await, "then silence ends it");
    }

    #[tokio::test]
    async fn fight_ends_when_its_time_is_up() {
        let r = rig(|c| {
            c.arena.fight_duration_sec = 1;
            c.arena.cooldown_duration_sec = 60;
        })
        .await;
        let mut rx = r.bus.subscribe();
        present(&r.bus, true);
        assert!(wait_state(&r.sm, ArenaState::Shout).await);
        r.sm.transition(ArenaState::Fight).await.unwrap();
        assert!(wait_state_for(&r.sm, ArenaState::Cooldown, 4000).await);
        let mut reason = None;
        while let Ok(e) = rx.try_recv() {
            if let Event::FightEnded { reason: why, .. } = e {
                reason = Some(why);
            }
        }
        assert!(matches!(reason, Some(FightEndReason::TimeElapsed)));
    }

    /// The song ending ends the fight, long before the fight time; outside FIGHT it is ignored.
    #[tokio::test]
    async fn fight_ends_when_the_song_ends() {
        let r = rig(|c| c.arena.cooldown_duration_sec = 60).await;
        let mut rx = r.bus.subscribe();
        present(&r.bus, true);
        assert!(wait_state(&r.sm, ArenaState::Shout).await);
        r.bus.publish(Event::MusicTrackEnded { track_name: "x.mp3".into() });
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert_eq!(r.sm.current_state().await, ArenaState::Shout, "no fight, nothing to end");

        r.sm.transition(ArenaState::Fight).await.unwrap();
        r.bus.publish(Event::MusicTrackEnded { track_name: "x.mp3".into() });
        assert!(wait_state(&r.sm, ArenaState::Cooldown).await);
        let mut reason = None;
        while let Ok(e) = rx.try_recv() {
            if let Event::FightEnded { reason: why, .. } = e {
                reason = Some(why);
            }
        }
        assert!(matches!(reason, Some(FightEndReason::SongFinished)));
    }

    /// A confirmed fault sends the arena OFF with its kind; recovery goes back to STANDBY
    /// (and on to SHOUT for a player who is there).
    #[tokio::test]
    async fn fault_goes_off_with_the_right_kind_and_recovery_returns_to_standby() {
        let r = rig(|_| {}).await;
        present(&r.bus, true);
        assert!(wait_state(&r.sm, ArenaState::Shout).await);

        r.bus.publish(Event::FaultChanged { kind: Some(FaultKind::Network), reason: "no WLED".into() });
        assert!(wait_state(&r.sm, ArenaState::Off).await, "fault in SHOUT: OFF");
        let info = r.arena.get_state_info().await;
        assert_eq!(info.off_reason.as_deref(), Some("network"));
        assert_eq!(info.fault_reason.as_deref(), Some("no WLED"));

        // Escalates to an error while OFF; presence does nothing while OFF.
        r.bus.publish(Event::FaultChanged { kind: Some(FaultKind::Error), reason: "mic lost".into() });
        present(&r.bus, false);
        present(&r.bus, true);
        tokio::time::sleep(Duration::from_millis(150)).await;
        assert_eq!(r.sm.current_state().await, ArenaState::Off);
        assert_eq!(r.arena.get_state_info().await.off_reason.as_deref(), Some("error"));

        r.bus.publish(Event::FaultChanged { kind: None, reason: String::new() });
        assert!(wait_state(&r.sm, ArenaState::Shout).await, "recovered: STANDBY, and the waiting player on to SHOUT");
        assert!(r.arena.get_state_info().await.off_reason.is_none());
    }

    #[tokio::test]
    async fn recovery_waits_for_the_schedule_and_a_fault_outranks_it() {
        let r = rig(|_| {}).await;
        // Schedule closes (the schedule service does this part), then the fault clears: still OFF.
        r.gate.store(false, Ordering::SeqCst);
        r.sm.transition(ArenaState::Off).await.unwrap();
        r.bus.publish(Event::FaultChanged { kind: Some(FaultKind::Error), reason: "bag".into() });
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert_eq!(r.arena.get_state_info().await.off_reason.as_deref(), Some("error"), "the fault is reported first");
        r.bus.publish(Event::FaultChanged { kind: None, reason: String::new() });
        tokio::time::sleep(Duration::from_millis(150)).await;
        assert_eq!(r.sm.current_state().await, ArenaState::Off, "schedule still closed");
        assert_eq!(r.arena.get_state_info().await.off_reason.as_deref(), Some("schedule"));

        // Schedule opens while a fault is active: the arena does not light up.
        r.bus.publish(Event::FaultChanged { kind: Some(FaultKind::Network), reason: "wled".into() });
        r.gate.store(true, Ordering::SeqCst);
        r.sm.transition(ArenaState::Standby).await.unwrap();
        assert!(wait_state(&r.sm, ArenaState::Off).await, "fault still active");
    }

    #[tokio::test]
    async fn presence_is_ignored_while_scheduled_off() {
        let r = rig(|_| {}).await;
        r.gate.store(false, Ordering::SeqCst);
        r.sm.transition(ArenaState::Off).await.unwrap();
        present(&r.bus, true);
        tokio::time::sleep(Duration::from_millis(150)).await;
        assert_eq!(r.sm.current_state().await, ArenaState::Off);
    }
}
