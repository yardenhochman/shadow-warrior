use anyhow::Result;
use async_trait::async_trait;
use chrono::{DateTime, Utc};
use std::sync::Arc;
use tokio::sync::{oneshot, RwLock};
use tokio::time::{interval, sleep};
use tracing::{info, warn};

use crate::config::{ArenaConfig, Config};
use crate::core::{
    ArenaState, Event, FaultKind, FightEndReason, SharedEventBus, StateMachine, StateHook,
};
use crate::models::{ArenaStateInfo, GameTunables, OffReason, Statistics};
use crate::services::scoring::{self, Bars};
use crate::services::tuning::{TuningBase, TuningState};
use crate::services::{AudioManager, BleManager};

/// The fight monitor's period (fight length, inactivity, heartbeat warning).
const MONITOR_TICK_MS: u64 = 250;

/// The heartbeat warning window when `left_sec` of inactivity remain: `Some(window)` inside it, `None` before it or with
/// the warning off (window 0).
pub fn inactivity_warning(left_sec: f32, warn_sec: f32) -> Option<f32> {
    (warn_sec > 0.0 && left_sec > 0.0 && left_sec < warn_sec).then_some(warn_sec)
}

/// Live scoring / timing tuning operations (`/api/arena/tuning`).
pub enum TuningOp {
    Get,
    Apply(serde_json::Map<String, serde_json::Value>),
    Reset,
    Save,
}

/// Requests to the arena manager, the single owner of game state and statistics. The API (and the
/// BLE status snapshot) send these over a channel; `ArenaManager::start` answers them.
pub enum ArenaCommand {
    GetState(oneshot::Sender<ArenaStateInfo>),
    GetStatistics(oneshot::Sender<Statistics>),
    ResetStatistics,
    GetTunables(oneshot::Sender<GameTunables>),
    /// Scoring / timing tuning: one writer, the arena manager.
    Tuning {
        op: TuningOp,
        reply: oneshot::Sender<Result<TuningState<ArenaConfig>, String>>,
    },
    UpdateTunables(GameTunables),
}

pub struct ArenaManager {
    config: RwLock<ArenaConfig>,
    state_machine: Arc<StateMachine>,
    event_bus: SharedEventBus,
    audio_manager: Arc<AudioManager>,
    ble_manager: Arc<BleManager>,

    // State-specific data: the SHOUT and FIGHT energy bars (services/scoring.rs)
    bars: std::sync::Mutex<Bars>,
    /// The values `reset` returns to: the defaults, or what was last saved.
    tuning_base: TuningBase<ArenaConfig>,
    store: Option<Arc<super::config_store::ConfigStore>>,
    fight_started_at: RwLock<Option<DateTime<Utc>>>,
    last_activity_at: RwLock<DateTime<Utc>>,

    // Statistics
    total_sessions: RwLock<u64>,
    current_session_punches: RwLock<u32>,
    current_session_max_power: RwLock<f32>,
    started_at: DateTime<Utc>,

    // Set false by the schedule service while the game is scheduled off
    schedule_gate: Arc<std::sync::atomic::AtomicBool>,

    // Last fused presence. PresenceDetected fires only on change, so a player
    // who stays through COOLDOWN (or was there when the arena came back from OFF)
    // needs this to get on to SHOUT.
    present: Arc<std::sync::atomic::AtomicBool>,

    // When the previous punch of this fight landed (timing mechanic); cleared on entering FIGHT.
    last_punch_at: std::sync::Mutex<Option<std::time::Instant>>,
    /// When the last `ShoutLevel` arrived (talk fill integrates its dB over the time between events).
    last_level_at: std::sync::Mutex<Option<std::time::Instant>>,

    // The confirmed fault that keeps the arena OFF (services/fault_monitor.rs), if any.
    fault: RwLock<Option<(FaultKind, String)>>,

    /// Seconds from a full SHOUT bar to FIGHT: the SHOUT look's end sequence plays meanwhile (`LedConfig::shout_end_sec`).
    shout_end_sec: f32,
    /// The SHOUT bar is full and the end sequence plays: the bar is frozen (no points, no drain) until FIGHT.
    finishing: Arc<std::sync::atomic::AtomicBool>,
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
            tuning_base: TuningBase::new(config.arena.clone()),
            store: None,
            config: RwLock::new(config.arena),
            state_machine,
            event_bus,
            audio_manager,
            ble_manager,
            bars: std::sync::Mutex::new(Bars::default()),
            fight_started_at: RwLock::new(None),
            last_activity_at: RwLock::new(Utc::now()),
            total_sessions: RwLock::new(0),
            current_session_punches: RwLock::new(0),
            current_session_max_power: RwLock::new(0.0),
            started_at: Utc::now(),
            schedule_gate: Arc::new(std::sync::atomic::AtomicBool::new(true)),
            present: Arc::new(std::sync::atomic::AtomicBool::new(false)),
            last_punch_at: std::sync::Mutex::new(None),
            last_level_at: std::sync::Mutex::new(None),
            fault: RwLock::new(None),
            shout_end_sec: config.led.shout_end_sec(),
            finishing: Arc::new(std::sync::atomic::AtomicBool::new(false)),
        }
    }

    /// Attach the config database: `tuning_save` persists the `arena` section through it.
    pub fn with_config_store(mut self, store: Arc<super::config_store::ConfigStore>) -> Self {
        self.store = Some(store);
        self
    }

    /// Share the schedule gate; presence is ignored while it reads false.
    pub fn with_schedule_gate(mut self, gate: Arc<std::sync::atomic::AtomicBool>) -> Self {
        self.schedule_gate = gate;
        self
    }

    /// Start the arena manager
    pub async fn start(
        self: Arc<Self>,
        mut command_rx: tokio::sync::mpsc::UnboundedReceiver<ArenaCommand>,
    ) -> Result<()> {
        info!("Starting arena manager");

        // Handle API commands via channel
        let manager_for_commands = self.clone();
        tokio::spawn(async move {
            while let Some(cmd) = command_rx.recv().await {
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
                    ArenaCommand::Tuning { op, reply } => {
                        let _ = reply.send(manager_for_commands.tuning(op).await);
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
        self.state_machine.register_hook(Box::new(ArenaStateHook(Arc::downgrade(&self)))).await;

        // Subscribe to events
        let mut event_rx = self.event_bus.subscribe_named("arena");
        let manager = self.clone();

        tokio::spawn(async move {
            loop {
                let Some(event) = event_rx.recv().await else { break };
                manager.handle_event(event).await;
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
            Event::ShoutDetected { duration_sec, db_above_floor, .. } => {
                self.handle_shout(duration_sec, db_above_floor).await;
            }
            Event::ShoutLevel { level, db_above_floor } => {
                self.handle_talk(level, db_above_floor).await;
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
                if to == ArenaState::Standby {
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
                    let _ = self.state_machine.transition(ArenaState::Off).await; // from anywhere
                }
            }
            None => {
                if current == ArenaState::Off && self.schedule_gate.load(std::sync::atomic::Ordering::SeqCst) {
                    info!("Fault cleared, arena back to STANDBY");
                    let _ = self.state_machine.transition_from(ArenaState::Off, ArenaState::Standby).await;
                }
            }
        }
    }

    /// STANDBY was entered (startup, recovery from OFF, presence loss): keep OFF while a
    /// fault is active (the schedule opening must not light a broken arena), and send a
    /// player who is already there on to SHOUT.
    async fn handle_standby_entered(&self) {
        if self.fault.read().await.is_some() {
            // From wherever the machine is by now (a queued presence event may already have
            // moved STANDBY on to SHOUT): a fault always wins.
            let _ = self.state_machine.transition(ArenaState::Off).await;
            return;
        }
        if self.present.load(std::sync::atomic::Ordering::SeqCst)
            && self.schedule_gate.load(std::sync::atomic::Ordering::SeqCst)
        {
            info!("Player already present, STANDBY -> SHOUT");
            let _ = self.state_machine.transition_from(ArenaState::Standby, ArenaState::Shout).await;
        }
    }

    /// End a running fight: publish why and go to COOLDOWN. Nothing happens outside FIGHT. The
    /// only fight-end path (song end, fight length, inactivity): when two race, only the one that
    /// wins the transition publishes `FightEnded`, before `StateChanged`.
    async fn end_fight(&self, reason: FightEndReason) {
        let bus = &self.event_bus;
        let _ = self
            .state_machine
            .transition_if(ArenaState::Cooldown, |state, _| {
                if state != ArenaState::Fight {
                    return false;
                }
                info!("Fight ended: {:?}", reason);
                bus.publish(Event::FightEnded { reason, timestamp: Utc::now() });
                true
            })
            .await;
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
                let _ = self.state_machine.transition_from(ArenaState::Standby, ArenaState::Shout).await;
            }
            (false, ArenaState::Shout) => {
                info!("Presence lost, SHOUT -> STANDBY");
                let _ = self.state_machine.transition_from(ArenaState::Shout, ArenaState::Standby).await;
            }
            _ => {}
        }
    }

    /// Publish the active bar's value for the LED energy bar and the dashboard.
    fn publish_energy(&self, value: f32, size: f32) {
        self.event_bus.publish(Event::energy_changed(value, size));
    }

    /// Handle shout detection. SHOUT fills the SHOUT bar (points per shout-second x strong-shout
    /// modifier); FIGHT adds the same points to the FIGHT bar and counts as activity; STANDBY,
    /// COOLDOWN and OFF ignore shouts completely.
    async fn handle_shout(&self, duration_sec: f32, db_above_floor: f32) {
        let state = self.state_machine.current_state().await;
        if state != ArenaState::Shout && state != ArenaState::Fight {
            return;
        }
        if state == ArenaState::Shout && self.is_finishing() {
            return; // the bar is full and the end sequence plays
        }
        let cfg = self.config.read().await.clone();
        let points = scoring::shout_points(&cfg, duration_sec, db_above_floor);
        match state {
            ArenaState::Shout => {
                let u = self.bars.lock().unwrap().add_shout(&cfg, points);
                self.publish_energy(u.value, cfg.shout_bar_size);
                if u.filled {
                    self.event_bus.publish(Event::EnergyFull);
                }
            }
            _ => {
                *self.last_activity_at.write().await = Utc::now();
                self.add_fight_points(&cfg, points);
            }
        }
    }

    /// Talk fill (SHOUT only): the shout meter's `ShoutLevel` (~31 Hz, `level` > 0 = the meter hears voice, with its
    /// voice gate when `shout_meter_gate` is on) at or above `talk_fill_min_db` moves the SHOUT bar a little, up to
    /// `talk_fill_cap`. Louder levels count as shouts through `ShoutDetected` as before; this path adds nothing beyond the cap.
    async fn handle_talk(&self, level: f32, db_above_floor: f32) {
        let now = std::time::Instant::now();
        let prev = self.last_level_at.lock().unwrap().replace(now);
        if self.state_machine.current_state().await != ArenaState::Shout || !(level > 0.0) || self.is_finishing() {
            return;
        }
        // seconds since the previous event; a long gap (events pause in silence) counts as one nominal 2-frame step
        let dt = prev.map(|p| now.duration_since(p).as_secs_f32()).filter(|d| *d <= 0.2).unwrap_or(0.032);
        let cfg = self.config.read().await.clone();
        if db_above_floor < cfg.talk_fill_min_db {
            return;
        }
        let points = scoring::talk_points(&cfg, dt, db_above_floor);
        let (before, u) = {
            let mut bars = self.bars.lock().unwrap();
            (bars.shout(), bars.add_talk(&cfg, points))
        };
        if u.value != before {
            self.publish_energy(u.value, cfg.shout_bar_size);
        }
        if u.filled {
            self.event_bus.publish(Event::EnergyFull);
        }
    }

    /// Add points to the FIGHT bar; a full bar resets to 0 and announces `FightBarFull { n }`.
    /// Each fill is a knock-out: the next round's bar is bigger (`round_hp_growth`) and heals from round 2.
    fn add_fight_points(&self, cfg: &ArenaConfig, points: f32) {
        let (u, size, round) = {
            let mut bars = self.bars.lock().unwrap();
            let u = bars.add_fight(cfg, points);
            (u, bars.fight_size(cfg), bars.round())
        };
        if u.filled {
            info!("FIGHT bar full (#{}), reset to 0; round {} needs {:.0} points", u.fills, round, size);
            self.event_bus.publish(Event::FightBarFull { n: u.fills });
        }
        self.publish_energy(u.value, size);
    }

    /// Handle punch detection: in FIGHT the punch scores points (normal punch x strong-punch
    /// modifier) that go to the FIGHT bar and to the LED pulse (`PunchScored`).
    async fn handle_punch(&self, power: f32) {
        let current_state = self.state_machine.current_state().await;

        // EMERGENCY switch (`arena.punch_starts_fight`, off by default, manual only): with a dead microphone a punch in
        // SHOUT starts the fight. Off, punches in SHOUT add nothing (shouts only; docs/GAME.md).
        if current_state == ArenaState::Shout {
            let cfg = self.config.read().await.clone();
            if cfg.punch_starts_fight {
                warn!("Punch (power {:.0}) in SHOUT starts the fight: emergency switch arena.punch_starts_fight is on", power);
                self.publish_energy(cfg.shout_bar_size, cfg.shout_bar_size);
                self.event_bus.publish(Event::EnergyFull);
            }
            return;
        }

        if current_state == ArenaState::Fight {
            // Update statistics
            *self.current_session_punches.write().await += 1;

            let mut max_power = self.current_session_max_power.write().await;
            if power > *max_power {
                *max_power = power;
            }
            drop(max_power);

            // Update last activity time
            *self.last_activity_at.write().await = Utc::now();

            let cfg = self.config.read().await.clone();
            // Timing mechanic: a light segment falls after each punch; landing as it reaches the end pays more.
            let since = {
                let mut last = self.last_punch_at.lock().unwrap();
                let now = std::time::Instant::now();
                last.replace(now).map(|t| now.duration_since(t).as_secs_f32())
            };
            let timing = scoring::timing_multiplier(&cfg, since);
            let scored = scoring::score_punch(&cfg, power, timing);
            self.event_bus.publish(Event::PunchScored {
                points: scored.points,
                intensity: scored.intensity,
                strong: scored.strong,
                timing: scored.timing,
                fall_sec: cfg.timing_fall_sec,
                festive: scored.festive,
            });
            self.add_fight_points(&cfg, scored.points);

            info!(
                "Punch detected: power={:.1}, +{:.1} points{}{}, total punches={}",
                power,
                scored.points,
                if scored.timing > 1.0 { format!(" (timing x{:.2}, {:.2} s after the last punch)", scored.timing, since.unwrap_or(0.0)) } else { String::new() },
                if scored.strong { " (strong)" } else { "" },
                *self.current_session_punches.read().await
            );
        }
    }

    /// Handle energy bar full
    async fn handle_energy_full(&self) {
        let current_state = self.state_machine.current_state().await;

        if current_state != ArenaState::Shout {
            return;
        }
        let wait = self.shout_end_sec;
        if !(wait > 0.0) {
            info!("Energy bar full, transitioning to FIGHT");
            let _ = self.state_machine.transition_from(ArenaState::Shout, ArenaState::Fight).await;
            return;
        }
        if self.finishing.swap(true, std::sync::atomic::Ordering::SeqCst) {
            return; // already waiting for this bar's end sequence
        }
        info!("Energy bar full: the SHOUT end sequence plays {:.2} s, then FIGHT", wait);
        let sm = self.state_machine.clone();
        // FIGHT starts only from the SHOUT this full bar belongs to (a reset or OFF meanwhile cancels it)
        let entered = sm.state_entered_at().await;
        tokio::spawn(async move {
            sleep(std::time::Duration::from_secs_f32(wait)).await;
            let r = sm.transition_if(ArenaState::Fight, |s, at| s == ArenaState::Shout && at == entered).await;
            // `finishing` stays set: it is only read in SHOUT, and entering SHOUT clears it
            match r {
                Ok(true) => info!("SHOUT end sequence over, SHOUT -> FIGHT"),
                Ok(false) => info!("SHOUT end sequence over, but the arena left that SHOUT meanwhile: no FIGHT"),
                Err(e) => warn!("SHOUT end sequence over, SHOUT -> FIGHT failed: {e}"),
            }
        });
    }

    /// The SHOUT bar is full and its end sequence plays (the bar is frozen until FIGHT).
    fn is_finishing(&self) -> bool {
        self.finishing.load(std::sync::atomic::Ordering::SeqCst)
    }

    /// Start energy decay task: the SHOUT bar loses `energy_decay_per_sec` (the FIGHT bar never
    /// decays).
    fn start_energy_decay_task(self: Arc<Self>) {
        tokio::spawn(async move {
            const TICK: f32 = 0.1;
            let mut ticker = interval(std::time::Duration::from_millis(100)); // 10Hz update

            loop {
                ticker.tick().await;

                let state = self.state_machine.current_state().await;
                if state == ArenaState::Shout && !self.is_finishing() {
                    let cfg = self.config.read().await.clone();
                    let (before, after) = {
                        let mut bars = self.bars.lock().unwrap();
                        let before = bars.shout();
                        (before, bars.decay_shout(&cfg, TICK))
                    };
                    if after != before {
                        self.publish_energy(after, cfg.shout_bar_size);
                    }
                } else if state == ArenaState::Fight {
                    // rounds: from round 2 the shadow heals (the FIGHT bar drains) after 1 s without a punch
                    let cfg = self.config.read().await.clone();
                    let since = self.last_punch_at.lock().unwrap().map(|t| t.elapsed().as_secs_f32());
                    let (before, after, size) = {
                        let mut bars = self.bars.lock().unwrap();
                        let before = bars.fight();
                        (before, bars.regen_fight(&cfg, TICK, since), bars.fight_size(&cfg))
                    };
                    if after != before {
                        self.publish_energy(after, size);
                    }
                }
            }
        });
    }

    /// Start fight monitor task (fight length, inactivity and its heartbeat warning; the song end arrives as an event).
    /// Checks 4 times a second, so the 12 s inactivity ends the fight within 0.25 s of 12 s.
    fn start_fight_monitor_task(self: Arc<Self>) {
        tokio::spawn(async move {
            let mut ticker = interval(std::time::Duration::from_millis(MONITOR_TICK_MS));
            loop {
                ticker.tick().await;
                if self.state_machine.current_state().await != ArenaState::Fight {
                    continue;
                }
                let Some(started_at) = *self.fight_started_at.read().await else { continue };
                let config = self.config.read().await.clone();
                let now = Utc::now();
                if (now - started_at).num_milliseconds() >= config.fight_duration_sec as i64 * 1000 {
                    self.end_fight(FightEndReason::TimeElapsed).await;
                    continue;
                }
                let inactive = (now - *self.last_activity_at.read().await).num_milliseconds() as f32 / 1000.0;
                let left = config.fight_inactivity_timeout_sec as f32 - inactive;
                if left <= 0.0 {
                    self.end_fight(FightEndReason::InactivityTimeout).await;
                } else if let Some(w) = inactivity_warning(left, config.fight_inactivity_warn_sec) {
                    self.event_bus.publish(Event::FightInactivityWarning { left_sec: left, window_sec: w });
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
            shout_energy: None,
            fight_energy: None,
            fight_bar_fills: None,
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
                Some((kind, _)) => OffReason::from(*kind),
                None if !self.schedule_gate.load(std::sync::atomic::Ordering::SeqCst) => OffReason::Schedule,
                None => OffReason::Manual,
            });
            info.fault_reason = fault.map(|(_, reason)| reason);
        } else if current_state == ArenaState::Shout || current_state == ArenaState::Fight {
            // Both bars, and the active one (SHOUT bar in SHOUT, FIGHT bar in FIGHT) as `energy`.
            let (shout, fight, fills, fight_size) = {
                let bars = self.bars.lock().unwrap();
                (bars.shout(), bars.fight(), bars.fills(), bars.fight_size(&config))
            };
            // the FIGHT bar grows each round (rounds get harder)
            let max = if current_state == ArenaState::Fight { fight_size } else { config.shout_bar_size };
            let active = if current_state == ArenaState::Shout { shout } else { fight };
            info.energy = Some(active);
            info.max_energy = Some(max);
            info.energy_percentage = Some(if max > 0.0 { active / max } else { 0.0 });
            info.shout_energy = Some(shout);
            info.fight_energy = Some(fight);
            info.fight_bar_fills = Some(fills);
        }
        if current_state == ArenaState::Fight {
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

    /// Live tuning of the scoring and timing (services/tuning.rs). Values are validated and
    /// clamped, applied to the running config at once and persisted only by `Save`.
    pub async fn tuning(&self, op: TuningOp) -> Result<TuningState<ArenaConfig>, String> {
        match op {
            TuningOp::Get => {}
            TuningOp::Apply(updates) => self.tuning_base.apply(&self.config, &updates).await?,
            TuningOp::Reset => self.tuning_base.reset(&self.config).await,
            TuningOp::Save => self.tuning_base.save(&self.config, self.store.as_ref()).await?,
        }
        Ok(self.tuning_base.state(&self.config).await)
    }

    /// Get current game tunables
    pub async fn get_tunables(&self) -> GameTunables {
        let audio_config_lock = self.audio_manager.config();
        let audio_config = audio_config_lock.read().await;
        let ble_config_lock = self.ble_manager.config();
        let ble_config = ble_config_lock.read().await;
        GameTunables::from_config(&audio_config, &ble_config)
    }

    /// Update the shout detector and punch tunables (the arena scoring / timing tunables are
    /// `tuning`).
    pub async fn update_tunables(&self, tunables: GameTunables) {
        info!("Updating game tunables");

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
// Weak: the state machine owns its hooks, and the manager owns the state machine.
struct ArenaStateHook(std::sync::Weak<ArenaManager>);

#[async_trait]
impl StateHook for ArenaStateHook {
    async fn on_enter(&self, state: ArenaState) -> Result<(), Box<dyn std::error::Error>> {
        let Some(m) = self.0.upgrade() else { return Ok(()) };
        info!("Entering state: {}", state);

        // Hardware effects (WLED, Tasmota) are applied by each manager's
        // own event loop reacting to the StateChanged event published by
        // StateMachine after this hook returns.
        match state {
            ArenaState::Off => {}
            ArenaState::Standby => {
                m.event_bus.publish(Event::SessionStarted {
                    timestamp: Utc::now(),
                });
            }
            ArenaState::Shout => {
                // The SHOUT bar starts empty (and the LED energy bar with it).
                m.bars.lock().unwrap().enter_shout();
                m.finishing.store(false, std::sync::atomic::Ordering::SeqCst);
                let size = m.config.read().await.shout_bar_size;
                m.event_bus.publish(Event::energy_changed(0.0, size));
                *m.last_activity_at.write().await = Utc::now();
            }
            ArenaState::Fight => {
                let now = Utc::now();
                // The FIGHT bar is separate and starts at 0: nothing is carried over.
                m.bars.lock().unwrap().enter_fight();
                let size = m.config.read().await.fight_bar_size;
                m.event_bus.publish(Event::energy_changed(0.0, size));
                *m.fight_started_at.write().await = Some(now);
                *m.last_punch_at.lock().unwrap() = None;
                // Inactivity clock starts with the fight, not at the last punch of
                // a previous fight (or process start), or the fight ends in 1s.
                *m.last_activity_at.write().await = now;
                *m.current_session_punches.write().await = 0;
                *m.current_session_max_power.write().await = 0.0;
                *m.total_sessions.write().await += 1;
                m.event_bus.publish(Event::FightStarted {
                    timestamp: Utc::now(),
                });
            }
            ArenaState::Cooldown => {
                m.event_bus.publish(Event::SessionEnded {
                    timestamp: Utc::now(),
                });
                let state_machine = m.state_machine.clone();
                let cooldown_duration = m.config.read().await.cooldown_duration_sec;
                let present = m.present.clone();
                // This timer ends only the COOLDOWN it was started in (not a later one).
                let entered = state_machine.state_entered_at().await;
                tokio::spawn(async move {
                    sleep(std::time::Duration::from_secs(cooldown_duration)).await;
                    let ended = state_machine
                        .transition_if(ArenaState::Shout, |s, at| s == ArenaState::Cooldown && at == entered)
                        .await;
                    if matches!(ended, Ok(true)) {
                        info!("Cooldown complete, COOLDOWN -> SHOUT");
                        // Presence loss fired once, during the fight or the cooldown; a player
                        // who left meanwhile takes SHOUT on to STANDBY here.
                        if !present.load(std::sync::atomic::Ordering::SeqCst) {
                            info!("Player left during the fight, SHOUT -> STANDBY");
                            let _ = state_machine.transition_from(ArenaState::Shout, ArenaState::Standby).await;
                        }
                    }
                });
            }
        }

        Ok(())
    }

    async fn on_exit(&self, state: ArenaState) -> Result<(), Box<dyn std::error::Error>> {
        let Some(m) = self.0.upgrade() else { return Ok(()) };
        info!("Exiting state: {}", state);

        match state {
            ArenaState::Shout => {
                // Clear energy bar
                m.bars.lock().unwrap().clear();
            }
            ArenaState::Fight => {
                // Clear fight start time and the FIGHT bar
                *m.fight_started_at.write().await = None;
                m.bars.lock().unwrap().clear();
            }
            _ => {}
        }

        Ok(())
    }
}

/// A 0.3 s SHOUT end sequence for tests elsewhere in the crate that fill the bar (`tests::short_end_sequence`).
#[cfg(test)]
pub(crate) fn short_end_sequence_for_tests() -> serde_json::Map<String, serde_json::Value> {
    tests::short_end_sequence()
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
        config.arena.energy_curve = 0.0; // these tests count linear shout points; the curve has its own tests (scoring.rs)
        config.arena.energy_top_cost = 1.0; // and the top segment too
        config.led.shout_fx = short_end_sequence(); // a full bar starts FIGHT 0.3 s later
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

    /// A 0.3 s SHOUT end sequence (no blackouts, 0.1 s each of fireball, mushroom, fireworks), so tests that fill the bar
    /// see FIGHT soon; `a_full_bar_starts_the_fight_after_the_end_sequence` checks the real wait.
    pub(crate) fn short_end_sequence() -> serde_json::Map<String, serde_json::Value> {
        serde_json::json!({ "blinkN": 0, "fireSec": 0.1, "mushSec": 0.1, "fwSec": 0.1 }).as_object().unwrap().clone()
    }

    /// Yarden 6.12: FIGHT starts only once the SHOUT end sequence has played (`LedConfig::shout_end_sec`); meanwhile the bar
    /// stays full (no drain, shouts add nothing), and a SHOUT left meanwhile gets no FIGHT.
    #[tokio::test]
    async fn a_full_bar_starts_the_fight_after_the_end_sequence() {
        let r = rig(|c| {
            c.arena.shout_bar_size = 100.0;
            c.arena.fight_bar_size = 100.0;
            c.arena.energy_decay_per_sec = 1000.0;
            c.arena.shout_drain_grace_sec = 0.0;
            c.led.shout_fx = serde_json::json!({ "blinkN": 2, "blinkHz": 2.5, "fireSec": 0.2, "mushSec": 0.2, "fwSec": 0.2 })
                .as_object().unwrap().clone();
        })
        .await;
        let end = r.arena.shout_end_sec;
        assert!((end - 1.4).abs() < 1e-4, "2 blinks at 2.5/s + 0.6 s: {end}");
        let mut rx = r.bus.subscribe();
        present(&r.bus, true);
        assert!(wait_state(&r.sm, ArenaState::Shout).await);
        let t0 = std::time::Instant::now();
        r.bus.publish(Event::shout_detected(1.0, 1.0, 80.0));
        assert!(wait_state_for(&r.sm, ArenaState::Fight, 3000).await);
        let waited = t0.elapsed().as_secs_f32();
        assert!((1.35..1.9).contains(&waited), "FIGHT {waited:.2} s after the full bar, the end sequence is {end} s");
        // the bar stayed full all along (the drain is 1000 pts/s with no grace): SHOUT entry 0, full 100, FIGHT entry 0
        let mut seen = Vec::new();
        while let Some(e) = rx.try_recv() {
            if let Event::EnergyChanged { energy, .. } = e {
                seen.push(energy);
            }
        }
        assert_eq!(seen, [0.0, 100.0, 0.0], "no drain during the end sequence");

        // a SHOUT that ends during the end sequence gets no FIGHT
        let r = rig(|c| { c.arena.shout_bar_size = 100.0; c.arena.fight_bar_size = 100.0; }).await;
        present(&r.bus, true);
        assert!(wait_state(&r.sm, ArenaState::Shout).await);
        r.bus.publish(Event::shout_detected(1.0, 1.0, 80.0));
        tokio::time::sleep(Duration::from_millis(100)).await;
        r.sm.transition(ArenaState::Standby).await.unwrap();
        tokio::time::sleep(Duration::from_millis(500)).await;
        // (the present player is taken straight into a new SHOUT; that one is not the full bar's)
        assert_ne!(r.sm.current_state().await, ArenaState::Fight, "the timer only ends the SHOUT it was started in");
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

    /// A fault wins over a presence event that was queued ahead of StateChanged(STANDBY): the
    /// arena ends OFF even though presence moved STANDBY on to SHOUT first.
    #[tokio::test]
    async fn a_fault_wins_over_presence_queued_before_standby() {
        let r = rig(|_| {}).await;
        r.bus.publish(Event::FaultChanged { kind: Some(FaultKind::Error), reason: "test".into() });
        assert!(wait_state(&r.sm, ArenaState::Off).await, "fault -> OFF");
        present(&r.bus, true); // queued in the arena loop ahead of the StateChanged below
        r.sm.transition(ArenaState::Standby).await.unwrap();
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert_eq!(r.sm.current_state().await, ArenaState::Off, "fault still active: OFF");
    }

    /// Two fight-end causes at once (song end and fight length): one FightEnded, one COOLDOWN.
    #[tokio::test]
    async fn racing_fight_ends_publish_one_fight_ended() {
        let r = rig(|c| c.arena.cooldown_duration_sec = 60).await;
        present(&r.bus, true);
        assert!(wait_state(&r.sm, ArenaState::Shout).await);
        r.sm.transition(ArenaState::Fight).await.unwrap();
        // A slow exit hook yields mid-transition, so the second caller runs while the first holds it.
        struct SlowExit;
        #[async_trait]
        impl StateHook for SlowExit {
            async fn on_exit(&self, _s: ArenaState) -> Result<(), Box<dyn std::error::Error>> {
                tokio::time::sleep(Duration::from_millis(20)).await;
                Ok(())
            }
        }
        r.sm.register_hook(Box::new(SlowExit)).await;
        let mut rx = r.bus.subscribe();
        let (a, b) = (r.arena.clone(), r.arena.clone());
        tokio::join!(a.end_fight(FightEndReason::SongFinished), b.end_fight(FightEndReason::TimeElapsed));
        let mut ended = 0;
        let mut order = Vec::new();
        while let Some(e) = rx.try_recv() {
            match e {
                Event::FightEnded { .. } => { ended += 1; order.push("FightEnded".to_string()) }
                Event::StateChanged { to, .. } => order.push(to.to_string()),
                _ => {}
            }
        }
        assert_eq!(ended, 1, "{order:?}");
        assert_eq!(order, ["FightEnded", "COOLDOWN"]);
    }

    /// A cooldown timer belongs to the COOLDOWN it was started in: one left over from an
    /// earlier cooldown must not cut a later one short.
    #[tokio::test]
    async fn a_stale_cooldown_timer_does_not_end_a_later_cooldown() {
        let r = rig(|c| c.arena.cooldown_duration_sec = 3).await;
        let mut ev = r.bus.subscribe();
        present(&r.bus, true);
        assert!(wait_state(&r.sm, ArenaState::Shout).await);
        r.sm.transition(ArenaState::Fight).await.unwrap();
        r.sm.transition(ArenaState::Cooldown).await.unwrap(); // timer A: fires at ~3.0 s
        tokio::time::sleep(Duration::from_millis(1500)).await;
        r.sm.transition(ArenaState::Off).await.unwrap();
        for s in [ArenaState::Standby, ArenaState::Shout, ArenaState::Fight, ArenaState::Cooldown] {
            r.sm.transition(s).await.unwrap(); // timer B: fires at ~4.5 s
        }
        tokio::time::sleep(Duration::from_millis(2250)).await; // ~3.75 s: A has fired, B not yet
        let mut chain = Vec::new();
        while let Some(e) = ev.try_recv() {
            if let Event::StateChanged { from, to, timestamp } = e { chain.push(format!("{from}->{to}@{}", timestamp.format("%S%.3f"))); }
        }
        assert_eq!(r.sm.current_state().await, ArenaState::Cooldown, "the second cooldown runs its full length: {chain:?}");
        assert!(wait_state_for(&r.sm, ArenaState::Shout, 2500).await, "and then ends normally");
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

    /// Shouting is the only way into a fight (card 853, Yarden 30.11): any number of punches
    /// in SHOUT adds nothing to the bar and never starts the FIGHT.
    #[tokio::test]
    async fn punches_never_start_a_fight() {
        let r = rig(|c| { c.arena.shout_bar_size = 200.0; c.arena.fight_bar_size = 200.0; }).await;
        present(&r.bus, true);
        assert!(wait_state(&r.sm, ArenaState::Shout).await);
        for _ in 0..50 {
            r.bus.publish(Event::punch_detected(100.0, 0.0, 0.0, 100.0));
        }
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert_eq!(r.sm.current_state().await, ArenaState::Shout);
        assert_eq!(r.arena.get_state_info().await.energy, Some(0.0), "punches add nothing in SHOUT");
    }

    /// Shouts fill the SHOUT bar; a full bar starts the FIGHT.
    #[tokio::test]
    async fn shouts_fill_the_bar_and_start_the_fight() {
        let r = rig(|c| { c.arena.shout_bar_size = 200.0; c.arena.fight_bar_size = 200.0; }).await;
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
        while let Some(e) = rx.try_recv() {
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
        while let Some(e) = rx.try_recv() {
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
        while let Some(e) = rx.try_recv() {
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
        assert_eq!(info.off_reason, Some(OffReason::Network));
        assert_eq!(info.fault_reason.as_deref(), Some("no WLED"));

        // Escalates to an error while OFF; presence does nothing while OFF.
        r.bus.publish(Event::FaultChanged { kind: Some(FaultKind::Error), reason: "mic lost".into() });
        present(&r.bus, false);
        present(&r.bus, true);
        tokio::time::sleep(Duration::from_millis(150)).await;
        assert_eq!(r.sm.current_state().await, ArenaState::Off);
        assert_eq!(r.arena.get_state_info().await.off_reason, Some(OffReason::Error));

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
        assert_eq!(r.arena.get_state_info().await.off_reason, Some(OffReason::Error), "the fault is reported first");
        r.bus.publish(Event::FaultChanged { kind: None, reason: String::new() });
        tokio::time::sleep(Duration::from_millis(150)).await;
        assert_eq!(r.sm.current_state().await, ArenaState::Off, "schedule still closed");
        assert_eq!(r.arena.get_state_info().await.off_reason, Some(OffReason::Schedule));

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

    // ---- scoring (bead 0da) ----

    /// Events published since `rx` was created.
    fn drain(rx: &mut crate::core::Subscription) -> Vec<Event> {
        let mut v = Vec::new();
        while let Some(e) = rx.try_recv() {
            v.push(e);
        }
        v
    }

    fn fills(evs: &[Event]) -> Vec<u32> {
        evs.iter().filter_map(|e| if let Event::FightBarFull { n } = e { Some(*n) } else { None }).collect()
    }

    async fn settle() {
        tokio::time::sleep(Duration::from_millis(80)).await;
    }

    async fn into_shout(r: &Rig) {
        present(&r.bus, true);
        assert!(wait_state(&r.sm, ArenaState::Shout).await);
    }

    async fn into_fight(r: &Rig) {
        into_shout(r).await;
        r.sm.transition(ArenaState::Fight).await.unwrap();
        settle().await;
    }

    /// Shout seconds x amplitude modifier go to the SHOUT bar; the dashboard sees the active bar.
    #[tokio::test]
    async fn shout_points_are_seconds_times_amplitude() {
        let r = rig(|c| c.arena.energy_decay_per_sec = 0.0).await;
        into_shout(&r).await;
        r.bus.publish(Event::shout_detected_at(0.5, 1.0, -20.0, 30.0)); // 1 s normal: 100
        settle().await;
        let i = r.arena.get_state_info().await;
        assert_eq!((i.energy, i.max_energy, i.shout_energy, i.fight_energy), (Some(100.0), Some(1000.0), Some(100.0), Some(0.0)));
        r.bus.publish(Event::shout_detected_at(1.0, 0.5, -20.0, 65.0)); // 0.5 s loud: 0.5 * 100 * 2
        settle().await;
        assert_eq!(r.arena.get_state_info().await.energy, Some(200.0));
        assert_eq!(r.sm.current_state().await, ArenaState::Shout);
    }

    /// `secs` of the shout meter's `ShoutLevel` stream at `db` (31 Hz like the real meter), with the bar's drain off.
    async fn talk(r: &Rig, db: f32, secs: f32) {
        let n = (secs * 31.0) as u32;
        for _ in 0..n {
            r.bus.publish(Event::ShoutLevel { level: 0.4, db_above_floor: db });
            tokio::time::sleep(Duration::from_millis(32)).await;
        }
        settle().await;
    }

    /// Talk fill: 28 dB of talk raises the bar above 5 % and never past the 15 % cap; 15 dB does nothing; a loud
    /// shout after the cap keeps filling as before.
    #[tokio::test]
    async fn talk_fills_the_first_part_of_the_shout_bar_only() {
        let r = rig(|c| c.arena.energy_decay_per_sec = 0.0).await;
        into_shout(&r).await;
        talk(&r, 15.0, 1.0).await;
        assert_eq!(r.arena.get_state_info().await.energy, Some(0.0), "15 dB: nothing");
        talk(&r, 28.0, 6.0).await;
        let e = r.arena.get_state_info().await.energy.unwrap();
        assert!(e > 50.0 && e <= 150.0, "28 dB for 6 s: above 5 %, below the cap, got {e}");
        talk(&r, 28.0, 8.0).await;
        let e = r.arena.get_state_info().await.energy.unwrap();
        assert!(e > 140.0 && e <= 150.0, "held at the 15 % cap: {e}");
        r.bus.publish(Event::shout_detected_at(0.5, 1.0, -20.0, 40.0));
        settle().await;
        let after = r.arena.get_state_info().await.energy.unwrap();
        assert!(after > e + 90.0, "a shout past the cap still counts: {e} -> {after}");
    }

    /// Talk does nothing outside SHOUT, and without the meter hearing voice (level 0).
    #[tokio::test]
    async fn talk_needs_shout_state_and_a_live_meter() {
        let r = rig(|c| c.arena.energy_decay_per_sec = 0.0).await;
        talk(&r, 30.0, 0.5).await; // STANDBY
        into_shout(&r).await;
        for _ in 0..20 {
            r.bus.publish(Event::ShoutLevel { level: 0.0, db_above_floor: 30.0 });
        }
        settle().await;
        assert_eq!(r.arena.get_state_info().await.energy, Some(0.0));
    }

    /// Ten seconds of normal shouting fills the bar and starts the fight.
    #[tokio::test]
    async fn ten_shout_seconds_start_the_fight() {
        let r = rig(|c| c.arena.energy_decay_per_sec = 0.0).await;
        into_shout(&r).await;
        for _ in 0..9 {
            r.bus.publish(Event::shout_detected_at(0.5, 1.0, -20.0, 30.0));
        }
        settle().await;
        assert_eq!(r.sm.current_state().await, ArenaState::Shout, "9 s is not enough");
        r.bus.publish(Event::shout_detected_at(0.5, 1.0, -20.0, 30.0));
        assert!(wait_state(&r.sm, ArenaState::Fight).await);
    }

    /// The SHOUT bar decays; the rate is the tunable.
    #[tokio::test]
    async fn the_shout_bar_decays() {
        let r = rig(|c| {
            c.arena.energy_decay_per_sec = 100.0;
            c.arena.shout_drain_grace_sec = 0.0;
        })
        .await;
        into_shout(&r).await;
        r.bus.publish(Event::shout_detected_at(0.5, 3.0, -20.0, 30.0)); // 300
        settle().await;
        let e1 = r.arena.get_state_info().await.energy.unwrap();
        tokio::time::sleep(Duration::from_millis(600)).await;
        let e2 = r.arena.get_state_info().await.energy.unwrap();
        assert!(e1 <= 300.0 && e2 < e1 - 40.0, "decays: {e1} -> {e2}");
    }

    /// Default drain: nothing during the quiet grace after a shout, then it empties fast.
    #[tokio::test]
    async fn the_shout_bar_drains_only_after_the_grace() {
        let r = rig(|c| {
            c.arena.energy_decay_per_sec = 1000.0;
            c.arena.shout_drain_grace_sec = 0.8;
        })
        .await;
        into_shout(&r).await;
        r.bus.publish(Event::shout_detected_at(0.5, 3.0, -20.0, 30.0)); // 300
        settle().await;
        tokio::time::sleep(Duration::from_millis(400)).await;
        let held = r.arena.get_state_info().await.energy.unwrap();
        assert!(held >= 299.0, "no drain inside the grace: {held}");
        tokio::time::sleep(Duration::from_millis(900)).await;
        let after = r.arena.get_state_info().await.energy.unwrap();
        assert!(after < 150.0, "drains once quiet: {after}");
    }

    /// FIGHT: starts at 0 (not the full SHOUT bar), punches fill it, no decay, and 30 normal
    /// punches fill it once: FightBarFull { n: 1 }, bar back at 0; then n counts up.
    #[tokio::test]
    async fn fight_bar_starts_empty_has_no_decay_and_fills_with_30_punches() {
        let r = rig(|c| {
            c.arena.energy_decay_per_sec = 500.0;
            c.arena.round_hp_growth = 0.0; // rounds have their own test
        })
        .await;
        into_shout(&r).await;
        r.bus.publish(Event::shout_detected_at(1.0, 20.0, -20.0, 65.0));
        assert!(wait_state(&r.sm, ArenaState::Fight).await);
        settle().await;
        let i = r.arena.get_state_info().await;
        assert_eq!((i.energy, i.shout_energy, i.fight_energy, i.fight_bar_fills), (Some(0.0), Some(0.0), Some(0.0), Some(0)), "nothing carried over");

        let mut rx = r.bus.subscribe();
        for _ in 0..29 {
            r.bus.publish(Event::punch_detected(20.0, 0.0, 0.0, 2.0));
        }
        tokio::time::sleep(Duration::from_millis(900)).await; // 0.9 s at 500 pts/s decay would empty a decaying bar
        let i = r.arena.get_state_info().await;
        assert!((i.fight_energy.unwrap() - 29.0 * 1000.0 / 30.0).abs() < 0.5, "no decay: {:?}", i.fight_energy);
        assert_eq!(i.energy, i.fight_energy, "the active bar is the FIGHT bar");
        assert!(fills(&drain(&mut rx)).is_empty());

        r.bus.publish(Event::punch_detected(20.0, 0.0, 0.0, 2.0));
        settle().await;
        assert_eq!(fills(&drain(&mut rx)), vec![1]);
        let i = r.arena.get_state_info().await;
        assert_eq!((i.fight_energy, i.fight_bar_fills), (Some(0.0), Some(1)));
        assert_eq!(r.sm.current_state().await, ArenaState::Fight, "bar full does not end the fight");

        // Strong punches: power 100 = 5x, so 6 of them fill it again.
        for _ in 0..6 {
            r.bus.publish(Event::punch_detected(100.0, 0.0, 0.0, 10.0));
        }
        settle().await;
        assert_eq!(fills(&drain(&mut rx)), vec![2]);
    }

    /// Rounds get harder (ported from the sim, 5.12): each full FIGHT bar is a knock-out; round 2's bar is 1.3x as big (the
    /// LED bar's `max_energy` says so), and from round 2 the bar drains (the shadow heals) after 1 s without a punch.
    #[tokio::test]
    async fn rounds_grow_the_fight_bar_and_heal_from_round_2() {
        let r = rig(|c| c.arena.round_regen_per_sec = 100.0).await;
        into_fight(&r).await;
        let mut rx = r.bus.subscribe();
        for _ in 0..30 {
            r.bus.publish(Event::punch_detected(20.0, 0.0, 0.0, 2.0));
        }
        settle().await;
        assert_eq!(fills(&drain(&mut rx)), vec![1], "round 1: 30 normal punches");
        for _ in 0..36 {
            r.bus.publish(Event::punch_detected(20.0, 0.0, 0.0, 2.0));
        }
        settle().await;
        let evs = drain(&mut rx);
        assert!(fills(&evs).is_empty(), "36 punches (1200 points) do not fill round 2");
        let maxes: Vec<f32> = evs.iter().filter_map(|e| if let Event::EnergyChanged { max_energy, .. } = e { Some(*max_energy) } else { None }).collect();
        assert!(!maxes.is_empty() && maxes.iter().all(|m| (m - 1300.0).abs() < 0.01), "the LED bar is the round's size: {maxes:?}");
        let i = r.arena.get_state_info().await;
        assert_eq!(i.max_energy, Some(1300.0));
        let before = i.fight_energy.unwrap();
        tokio::time::sleep(Duration::from_millis(700)).await;
        assert_eq!(r.arena.get_state_info().await.fight_energy.unwrap(), before, "no healing within 1 s of a punch");
        tokio::time::sleep(Duration::from_millis(900)).await;
        let after = r.arena.get_state_info().await.fight_energy.unwrap();
        assert!(after < before - 30.0 && after > before - 120.0, "round 2 heals 100 pts/s after 1 s: {before} -> {after}");
        for _ in 0..6 {
            r.bus.publish(Event::punch_detected(20.0, 0.0, 0.0, 2.0));
        }
        settle().await;
        assert_eq!(fills(&drain(&mut rx)), vec![2], "then the knock-out of round 2");
    }

    /// The EMERGENCY switch (`arena.punch_starts_fight`, Yarden Q4): with it on, one punch in SHOUT starts the fight.
    #[tokio::test]
    async fn the_emergency_switch_lets_a_punch_start_the_fight() {
        let r = rig(|c| c.arena.punch_starts_fight = true).await;
        into_shout(&r).await;
        r.bus.publish(Event::punch_detected(30.0, 0.0, 0.0, 3.0));
        assert!(wait_state(&r.sm, ArenaState::Fight).await, "a punch starts the fight");
        assert_eq!(r.arena.get_state_info().await.fight_energy, Some(0.0), "and scores nothing itself");
        assert!(!ArenaConfig::default().punch_starts_fight, "off by default");
    }

    /// Inactivity: the heartbeat warning is published inside the last `fight_inactivity_warn_sec` with the time left, and the
    /// fight ends within a monitor tick of the timeout (not a whole second late).
    #[tokio::test]
    async fn inactivity_warns_in_its_window_and_ends_on_time() {
        let r = rig(|c| {
            c.arena.fight_inactivity_timeout_sec = 2;
            c.arena.fight_inactivity_warn_sec = 1.0;
            c.arena.cooldown_duration_sec = 60;
        })
        .await;
        into_shout(&r).await;
        let mut rx = r.bus.subscribe();
        let t0 = std::time::Instant::now();
        r.sm.transition(ArenaState::Fight).await.unwrap();
        assert!(wait_state_for(&r.sm, ArenaState::Cooldown, 4000).await);
        let took = t0.elapsed().as_secs_f32();
        assert!((2.0..2.45).contains(&took), "ends 2 s after the last activity, within a tick: {took}");
        let warns: Vec<f32> = drain(&mut rx)
            .iter()
            .filter_map(|e| if let Event::FightInactivityWarning { left_sec, window_sec } = e { assert_eq!(*window_sec, 1.0); Some(*left_sec) } else { None })
            .collect();
        assert!(warns.len() >= 3, "about 4 a second in the last second: {warns:?}");
        assert!(warns.iter().all(|l| *l > 0.0 && *l < 1.0), "{warns:?}");
        assert!(warns.windows(2).all(|w| w[1] < w[0]), "counting down: {warns:?}");
    }

    #[test]
    fn the_warning_window() {
        assert_eq!(inactivity_warning(6.0, 5.0), None);
        assert_eq!(inactivity_warning(4.0, 5.0), Some(5.0));
        assert_eq!(inactivity_warning(4.0, 0.0), None, "0 = off");
        assert_eq!(inactivity_warning(0.0, 5.0), None);
    }

    /// Punch scoring: the pulse intensity reflects the awarded points and shouts fill the FIGHT bar too.
    #[tokio::test]
    async fn punches_publish_their_points_and_shouts_count_in_the_fight() {
        let r = rig(|_| {}).await;
        into_fight(&r).await;
        let mut rx = r.bus.subscribe();
        r.bus.publish(Event::punch_detected(20.0, 0.0, 0.0, 2.0));
        r.bus.publish(Event::punch_detected(60.0, 0.0, 0.0, 6.0));
        settle().await;
        let scored: Vec<(f32, f32)> = drain(&mut rx)
            .iter()
            .filter_map(|e| if let Event::PunchScored { points, intensity, .. } = e { Some((*points, *intensity)) } else { None })
            .collect();
        assert_eq!(scored.len(), 2);
        assert!((scored[0].0 - 33.333).abs() < 0.01 && (scored[0].1 - 20.0).abs() < 0.01, "{scored:?}");
        assert!((scored[1].0 - 100.0).abs() < 0.01 && (scored[1].1 - 60.0).abs() < 0.01, "3x: {scored:?}");
        r.bus.publish(Event::shout_detected_at(0.5, 1.0, -20.0, 30.0));
        settle().await;
        let e = r.arena.get_state_info().await.fight_energy.unwrap();
        assert!((e - (33.333 + 100.0 + 100.0)).abs() < 0.05, "{e}");
    }

    /// The LED energy input follows the active bar: SHOUT bar, then 0 on FIGHT, then the FIGHT bar.
    #[tokio::test]
    async fn energy_events_carry_the_active_bar() {
        let r = rig(|c| c.arena.energy_decay_per_sec = 0.0).await;
        into_shout(&r).await;
        let mut rx = r.bus.subscribe();
        r.bus.publish(Event::shout_detected_at(0.5, 5.0, -20.0, 30.0));
        settle().await;
        r.sm.transition(ArenaState::Fight).await.unwrap();
        settle().await;
        r.bus.publish(Event::punch_detected(20.0, 0.0, 0.0, 2.0));
        settle().await;
        let energy: Vec<f32> = drain(&mut rx)
            .iter()
            .filter_map(|e| {
                if let Event::EnergyChanged { energy, max_energy } = e {
                    assert_eq!(*max_energy, 1000.0);
                    Some(*energy)
                } else {
                    None
                }
            })
            .collect();
        assert_eq!(energy.first(), Some(&500.0), "SHOUT bar");
        assert!(energy.contains(&0.0), "reset when the FIGHT starts: {energy:?}");
        assert!((energy.last().unwrap() - 33.333).abs() < 0.01, "FIGHT bar: {energy:?}");
    }

    /// Next round: the bars do not survive COOLDOWN.
    #[tokio::test]
    async fn bars_do_not_carry_over_to_the_next_round() {
        let r = rig(|c| c.arena.energy_decay_per_sec = 0.0).await;
        into_fight(&r).await;
        r.bus.publish(Event::punch_detected(20.0, 0.0, 0.0, 2.0));
        settle().await;
        r.sm.transition(ArenaState::Cooldown).await.unwrap();
        assert!(wait_state(&r.sm, ArenaState::Shout).await, "cooldown is 0 s in the rig");
        let i = r.arena.get_state_info().await;
        assert_eq!((i.shout_energy, i.fight_energy), (Some(0.0), Some(0.0)));
        r.sm.transition(ArenaState::Fight).await.unwrap();
        settle().await;
        let i = r.arena.get_state_info().await;
        assert_eq!((i.fight_energy, i.fight_bar_fills), (Some(0.0), Some(0)));
    }

    /// Live tuning applies to the very next punch, resets, and saves into the database (the
    /// next boot loads the saved values).
    #[tokio::test]
    async fn tuning_applies_live_resets_and_saves() {
        use crate::services::database_manager::DatabaseManager;
        let p = std::env::temp_dir().join(format!("arena-tuning-{}.db", std::process::id()));
        let _ = std::fs::remove_file(&p);
        let url = format!("sqlite:{}", p.display());
        let db = DatabaseManager::new(&url).await.unwrap();

        let mut config = Config::default();
        config.arena.cooldown_duration_sec = 0;
        let bus: SharedEventBus = Arc::new(EventBus::new(256));
        let sm = Arc::new(StateMachine::new(bus.clone()));
        let audio = Arc::new(AudioManager::new(config.audio.clone(), bus.clone()));
        let ble = Arc::new(BleManager::new(config.ble.clone(), bus.clone()));
        let arena = Arc::new(ArenaManager::new(config, sm.clone(), bus.clone(), audio, ble).with_config_store(db.config()));
        let (_tx, rx) = tokio::sync::mpsc::unbounded_channel();
        arena.clone().start(rx).await.unwrap();
        sm.transition(ArenaState::Standby).await.unwrap();
        sm.transition(ArenaState::Shout).await.unwrap();
        sm.transition(ArenaState::Fight).await.unwrap();
        settle().await;

        let upd = |v: serde_json::Value| TuningOp::Apply(v.as_object().unwrap().clone());
        let st = arena.tuning(upd(serde_json::json!({"punch_points": 100.0, "punch_ref_power": 10.0}))).await.unwrap();
        assert_eq!(st.modified, vec!["punch_points", "punch_ref_power"]);
        bus.publish(Event::punch_detected(10.0, 0.0, 0.0, 1.0));
        settle().await;
        assert_eq!(arena.get_state_info().await.fight_energy, Some(100.0), "applied to the next punch");
        assert!(arena.tuning(upd(serde_json::json!({"bogus": 1}))).await.is_err());

        let st = arena.tuning(TuningOp::Reset).await.unwrap();
        assert!(st.modified.is_empty());
        assert_eq!(st.values["punch_points"], serde_json::json!(33.333332));

        arena.tuning(upd(serde_json::json!({"fight_duration_sec": 90, "shout_bar_size": 500.0}))).await.unwrap();
        let st = arena.tuning(TuningOp::Save).await.unwrap();
        assert!(st.modified.is_empty(), "saved values are the new reset target");
        drop(arena);
        drop(db);
        let db2 = DatabaseManager::new(&url).await.unwrap();
        let cfg = db2.config().load_config().await.unwrap();
        assert_eq!((cfg.arena.fight_duration_sec, cfg.arena.shout_bar_size), (90, 500.0));
        let h = db2.config().history(3).await.unwrap();
        assert_eq!((h[0].key.as_str(), h[0].source.as_str()), ("arena", "tuning"));
        std::fs::remove_file(&p).ok();
    }

    #[tokio::test]
    async fn tuning_save_without_a_database_is_an_error() {
        let r = rig(|_| {}).await;
        assert!(r.arena.tuning(TuningOp::Save).await.is_err());
    }

    // ------------------------------------------------------------ edge cases (independent verification, 5.12)

    fn warnings(evs: &[Event]) -> Vec<(f32, f32)> {
        evs.iter()
            .filter_map(|e| if let Event::FightInactivityWarning { left_sec, window_sec } = e { Some((*left_sec, *window_sec)) } else { None })
            .collect()
    }

    /// A heartbeat window longer than the inactivity timeout (warn 5 s, timeout 2 s): the warning runs from the start of the
    /// fight with the true time left (never more than the timeout), and the fight still ends on time.
    #[tokio::test]
    async fn a_warning_window_longer_than_the_timeout_warns_at_once_and_ends_on_time() {
        let r = rig(|c| {
            c.arena.fight_inactivity_timeout_sec = 2;
            c.arena.fight_inactivity_warn_sec = 5.0;
            c.arena.cooldown_duration_sec = 60;
        })
        .await;
        into_shout(&r).await;
        let mut rx = r.bus.subscribe();
        let t0 = std::time::Instant::now();
        r.sm.transition(ArenaState::Fight).await.unwrap();
        assert!(wait_state_for(&r.sm, ArenaState::Cooldown, 4000).await);
        let took = t0.elapsed().as_secs_f32();
        assert!((2.0..2.45).contains(&took), "ends 2 s after the last activity: {took}");
        let w = warnings(&drain(&mut rx));
        assert!(w.len() >= 6, "warns from the first ticks: {w:?}");
        assert!(w[0].0 > 1.5, "the first warning comes right at the start: {w:?}");
        assert!(w.iter().all(|(l, win)| *l > 0.0 && *l <= 2.0 && *win == 5.0), "{w:?}");
        assert!(crate::services::heartbeat::warn_level(w[0].0, w[0].1) <= 0.2 + 1e-3, "so the beat starts below half level");
    }

    /// A punch inside the warning ends it at once (no warning until the window comes round again) and restarts the
    /// inactivity clock: the fight outlives the old deadline and ends a full timeout after the punch.
    #[tokio::test]
    async fn a_punch_stops_the_warning_and_restarts_the_clock() {
        let r = rig(|c| {
            c.arena.fight_inactivity_timeout_sec = 2;
            c.arena.fight_inactivity_warn_sec = 1.0;
            c.arena.cooldown_duration_sec = 60;
        })
        .await;
        into_shout(&r).await;
        let mut rx = r.bus.subscribe();
        r.sm.transition(ArenaState::Fight).await.unwrap();
        tokio::time::sleep(Duration::from_millis(1500)).await;
        assert!(!warnings(&drain(&mut rx)).is_empty(), "in the window: warnings");
        let punched = std::time::Instant::now();
        r.bus.publish(Event::punch_detected(30.0, 0.0, 0.0, 3.0));
        tokio::time::sleep(Duration::from_millis(850)).await;
        let w = warnings(&drain(&mut rx));
        assert!(w.is_empty(), "no warning within 0.85 s of the punch (the window opens 1 s after it): {w:?}");
        assert_eq!(r.sm.current_state().await, ArenaState::Fight, "past the old deadline: still FIGHT");
        assert!(wait_state_for(&r.sm, ArenaState::Cooldown, 3000).await);
        let took = punched.elapsed().as_secs_f32();
        assert!((1.95..2.5).contains(&took), "ends a timeout after the punch: {took}");
    }

    /// After the fight ends (COOLDOWN, then SHOUT/STANDBY) punches score nothing: no PunchScored, no bar, no count; with the
    /// emergency switch on a punch in COOLDOWN or STANDBY does not start a fight either.
    #[tokio::test]
    async fn punches_after_the_fight_score_nothing() {
        for switch in [false, true] {
            let r = rig(|c| {
                c.arena.cooldown_duration_sec = 60;
                c.arena.punch_starts_fight = switch;
            })
            .await;
            into_fight(&r).await;
            r.bus.publish(Event::punch_detected(50.0, 0.0, 0.0, 3.0));
            settle().await;
            let counted = r.arena.get_statistics().await.current_session_punches;
            assert_eq!(counted, 1);
            r.arena.end_fight(FightEndReason::ManualStop).await;
            assert!(wait_state(&r.sm, ArenaState::Cooldown).await);
            let mut rx = r.bus.subscribe();
            for p in [10.0, 60.0, 100.0] {
                r.bus.publish(Event::punch_detected(p, 0.0, 0.0, 3.0));
            }
            settle().await;
            let evs = drain(&mut rx);
            assert!(
                !evs.iter().any(|e| matches!(e, Event::PunchScored { .. } | Event::FightBarFull { .. } | Event::EnergyFull | Event::EnergyChanged { .. })),
                "switch {switch}: COOLDOWN ignores punches: {:?}",
                evs.iter().map(|e| e.event_type()).collect::<Vec<_>>()
            );
            assert_eq!(r.arena.get_statistics().await.current_session_punches, counted, "not counted");
            assert_eq!(r.sm.current_state().await, ArenaState::Cooldown);
            // STANDBY (presence gone)
            present(&r.bus, false);
            r.sm.transition(ArenaState::Off).await.unwrap();
            r.sm.transition(ArenaState::Standby).await.unwrap();
            settle().await;
            let mut rx = r.bus.subscribe();
            r.bus.publish(Event::punch_detected(90.0, 0.0, 0.0, 3.0));
            settle().await;
            let evs = drain(&mut rx);
            assert!(!evs.iter().any(|e| matches!(e, Event::PunchScored { .. } | Event::EnergyFull)), "switch {switch}: STANDBY ignores punches");
            assert_eq!(r.sm.current_state().await, ArenaState::Standby);
        }
    }

    /// 50 punches at once (every power 0..100): each is scored once, the bar fills exactly as the scoring rules say (no
    /// timing bonus: they land together), the FIGHT bar stays inside its round's size and the statistics count all 50.
    #[tokio::test]
    async fn punch_spam_is_counted_once_each_and_the_bar_stays_bounded() {
        let r = rig(|c| c.arena.cooldown_duration_sec = 60).await;
        into_fight(&r).await;
        let cfg = r.arena.config.read().await.clone();
        let mut rx = r.bus.subscribe();
        let powers: Vec<f32> = (0..50).map(|k| (k * 37 % 101) as f32).collect();
        for p in &powers {
            r.bus.publish(Event::punch_detected(*p, 0.0, 0.0, 3.0));
        }
        tokio::time::sleep(Duration::from_millis(300)).await;
        let evs = drain(&mut rx);
        let scored = evs.iter().filter(|e| matches!(e, Event::PunchScored { .. })).count();
        assert_eq!(scored, 50, "one PunchScored per punch");
        // the same punches through the scoring rules (timing 1: < 0.8 s apart is outside the 1 +- 0.2 s window)
        let mut bars = scoring::Bars::default();
        bars.enter_fight();
        let mut want = Vec::new();
        for p in &powers {
            if bars.add_fight(&cfg, scoring::score_punch(&cfg, *p, 1.0).points).filled {
                want.push(bars.fills());
            }
        }
        assert_eq!(fills(&evs), want, "knock-outs as the rules say");
        let i = r.arena.get_state_info().await;
        let (v, max) = (i.fight_energy.unwrap(), i.max_energy.unwrap());
        assert!(v >= 0.0 && v < max && (v - bars.fight()).abs() < 1.0, "bar {v} of {max} (rules: {})", bars.fight());
        assert_eq!(r.arena.get_statistics().await.current_session_punches, 50);
        assert_eq!(r.sm.current_state().await, ArenaState::Fight);
    }
}
