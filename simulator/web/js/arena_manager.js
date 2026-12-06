// Port of brain-rs/src/services/arena_manager.rs, scoring through js/scoring.js (services/scoring.rs).
// Tokio tasks become sim-clock timers driven by tick(now). Timer phases match tokio::time::interval
// started at process start (t = 0). The sim keeps its older state names: WARMING is the brain's SHOUT.
import { ArenaState } from './state_machine.js';
import { Bars, shoutPoints, talkPoints, timingMultiplier, scorePunch } from './scoring.js';

/** chrono Duration::num_seconds truncates toward zero */
const numSeconds = (s) => Math.trunc(s);

export class ArenaManager {
  /**
   * @param {object} config live tunables object (read on every use, like the RwLock<ArenaConfig>)
   * @param {object} fixes sim toggles for brain-rs bugs, see README
   */
  constructor(config, stateMachine, eventBus, now, fixes) {
    this.config = config;
    this.stateMachine = stateMachine;
    this.eventBus = eventBus;
    this.now = now;
    this.fixes = fixes;
    this.bars = new Bars(); // the SHOUT and FIGHT energy bars (scoring.rs)
    this.lastShoutPoints = 0; // points of the last ShoutDetected (sim log)
    this.fightStartedAt = null;
    this.lastActivityAt = now(); // Utc::now() at construction; only punches update it
    this.totalSessions = 0;
    this.currentSessionPunches = 0;
    this.currentSessionMaxPower = 0;
    this.scheduleGate = true;
    this.present = false; // sim-only: last PresenceDetected value (used by the re-arm fix)
    this.cooldownTimers = [];
    this.nextDecayTick = 0;
    this.nextMonitorTick = 0;
    this.lastEndReason = null;
    /** Seconds from a full SHOUT bar to FIGHT: the SHOUT look's end sequence (brain `LedConfig::shout_end_sec`). main.js
     *  sets it from the wasm renderer (BrainLeds.shoutEndSec); 0 = FIGHT at once. */
    this.endSec = () => 0;
    /** The SHOUT bar is full and the end sequence plays: { at, entered } (FIGHT at sim time `at` if still that WARMING). */
    this.finishing = null;
  }

  start() {
    this.stateMachine.registerHook(this.makeHook());
    this.eventBus.subscribe((e) => this.handleEvent(e));
  }

  handleEvent(event) {
    switch (event.type) {
      case 'PresenceDetected': this.handlePresence(event.detected); break;
      case 'ShoutDetected': this.handleShout(event.duration_sec, event.db_above_floor); break;
      case 'PunchDetected': this.handlePunch(event.power); break;
      case 'EnergyFull': this.handleEnergyFull(); break;
      default: break;
    }
  }

  handlePresence(detected) {
    if (detected && !this.scheduleGate) return;
    this.present = detected;
    const S = ArenaState;
    const current = this.stateMachine.currentState;
    if (detected) {
      if (current === S.Suspended) {
        this.stateMachine.transition(S.Idle);
        // brain-rs stops here: PresenceDetected only fires on change, so a player
        // arriving while SUSPENDED never reaches WARMING. Sim fix continues.
        if (this.fixes.rearmPresence) this.stateMachine.transition(S.Warming);
      } else if (current === S.Idle) {
        this.stateMachine.transition(S.Warming);
      }
    } else if (current !== S.Suspended) {
      this.stateMachine.transition(S.Suspended);
    }
  }

  /** EnergyChanged: the active bar (SHOUT bar in WARMING, FIGHT bar in FIGHT). */
  publishEnergy(value) { this.eventBus.publish({ type: 'EnergyChanged', energy: value, max: this.stateMachine.currentState === ArenaState.Fight ? this.config.fight_bar_size : this.config.shout_bar_size }); }

  /** handle_shout: WARMING fills the SHOUT bar; FIGHT adds the same points to the FIGHT bar and counts as activity. */
  handleShout(durationSec, dbAboveFloor) {
    const st = this.stateMachine.currentState;
    if (st !== ArenaState.Warming && st !== ArenaState.Fight) return;
    if (st === ArenaState.Warming && this.finishing) return; // the bar is full and the end sequence plays
    const points = shoutPoints(this.config, durationSec, dbAboveFloor);
    this.lastShoutPoints = points;
    if (st === ArenaState.Warming) {
      const u = this.bars.addShout(this.config, points);
      this.publishEnergy(u.value);
      if (u.filled) this.eventBus.publish({ type: 'EnergyFull' });
    } else {
      this.lastActivityAt = this.now();
      this.addFightPoints(points);
    }
  }

  /** handle_talk (brain: the shout meter's ShoutLevel): in WARMING, voice at/above talk_fill_min_db moves the SHOUT bar a little, up to talk_fill_cap. */
  handleTalk(level, dbAboveFloor, dtSec) {
    if (this.stateMachine.currentState !== ArenaState.Warming || this.finishing || !(level > 0) || dbAboveFloor < this.config.talk_fill_min_db) return;
    const before = this.bars.shout;
    const u = this.bars.addTalk(this.config, talkPoints(this.config, dtSec, dbAboveFloor));
    if (u.value !== before) this.publishEnergy(u.value);
    if (u.filled) this.eventBus.publish({ type: 'EnergyFull' });
  }

  /** add_fight_points: a full FIGHT bar resets to 0 and announces FightBarFull { n }. */
  addFightPoints(points) {
    const u = this.bars.addFight(this.config, points);
    if (u.filled) this.eventBus.publish({ type: 'FightBarFull', n: u.fills });
    this.publishEnergy(u.value);
  }

  /** handle_punch: in FIGHT the punch scores points (PunchScored) for the FIGHT bar. Returns true if it counted. */
  handlePunch(power) {
    if (this.stateMachine.currentState !== ArenaState.Fight) return false;
    this.currentSessionPunches += 1;
    if (power > this.currentSessionMaxPower) this.currentSessionMaxPower = power;
    this.lastActivityAt = this.now();
    // timing mechanic: the segment that fell after the previous punch reaching the end pays more (brain-rs arena_manager::handle_punch)
    const t = this.now(), since = this.lastPunchAt == null ? null : t - this.lastPunchAt;
    this.lastPunchAt = t;
    const sc = this.lastScored = scorePunch(this.config, power, timingMultiplier(this.config, since));
    this.eventBus.publish({ type: 'PunchScored', points: sc.points, intensity: sc.intensity, strong: sc.strong, timing: sc.timing, fall_sec: this.config.timing_fall_sec });
    this.addFightPoints(sc.points);
    return true;
  }

  /** A full SHOUT bar: FIGHT once the end sequence has played (`endSec`), the bar frozen meanwhile (brain handle_energy_full). */
  handleEnergyFull() {
    if (this.stateMachine.currentState !== ArenaState.Warming || this.finishing) return;
    const wait = Number(this.endSec()) || 0;
    if (!(wait > 0)) { this.stateMachine.transition(ArenaState.Fight); return; }
    this.finishing = { at: this.now() + wait, entered: this.stateMachine.stateEnteredAt };
  }

  /** Drive the background tasks up to sim time `now`. */
  tick(now) {
    // start_energy_decay_task: 100 ms interval, the SHOUT bar loses energy_decay_per_sec x 0.1 s while WARMING
    while (now >= this.nextDecayTick) {
      this.nextDecayTick += 0.1;
      if (this.stateMachine.currentState === ArenaState.Warming && !this.finishing) {
        const before = this.bars.shout, after = this.bars.decayShout(this.config, 0.1);
        if (after !== before) this.publishEnergy(after);
      }
    }
    // the end-sequence timer spawned by handle_energy_full: FIGHT only from the WARMING the full bar belongs to
    const f = this.finishing;
    if (f && now >= f.at && f.at !== Infinity) {
      f.at = Infinity; // stays set (frozen bar) until WARMING is entered again, like the brain's flag
      if (this.stateMachine.currentState === ArenaState.Warming && this.stateMachine.stateEnteredAt === f.entered) this.stateMachine.transition(ArenaState.Fight);
    }
    // start_fight_monitor_task: 1 s interval
    while (now >= this.nextMonitorTick) {
      const t = this.nextMonitorTick;
      this.nextMonitorTick += 1;
      this.fightMonitor(t);
    }
    // Cooldown sleep tasks spawned in on_enter(Cooldown)
    const due = this.cooldownTimers.filter((at) => now >= at);
    this.cooldownTimers = this.cooldownTimers.filter((at) => now < at);
    for (const _ of due) {
      if (this.stateMachine.currentState === ArenaState.Cooldown) this.stateMachine.transition(ArenaState.Idle);
    }
  }

  fightMonitor(t) {
    if (this.stateMachine.currentState !== ArenaState.Fight || this.fightStartedAt == null) return;
    const elapsed = t - this.fightStartedAt;
    if (numSeconds(elapsed) >= this.config.fight_duration_sec) {
      this.lastEndReason = 'TimeElapsed';
      this.eventBus.publish({ type: 'FightEnded', reason: 'TimeElapsed' });
      this.stateMachine.transition(ArenaState.Cooldown);
      return;
    }
    const inactive = t - this.lastActivityAt;
    if (numSeconds(inactive) >= this.config.fight_inactivity_timeout_sec) {
      this.lastEndReason = 'InactivityTimeout';
      this.eventBus.publish({ type: 'FightEnded', reason: 'InactivityTimeout' });
      this.stateMachine.transition(ArenaState.Cooldown);
    }
  }

  /** Ends the running fight with `reason` (sim-only 'KnockOut'; 'SongFinished' when the fight's song ends, as the brain's MusicTrackEnded). */
  endFightEarly(reason) {
    if (this.stateMachine.currentState !== ArenaState.Fight) return;
    this.lastEndReason = reason;
    this.eventBus.publish({ type: 'FightEnded', reason });
    this.stateMachine.transition(ArenaState.Cooldown);
  }

  /** get_state_info */
  getStateInfo() {
    const now = this.now();
    const s = this.stateMachine.currentState;
    const info = { currentState: s, timeInStateSec: now - this.stateMachine.stateEnteredAt };
    // Both bars, and the active one (SHOUT bar in WARMING, FIGHT bar in FIGHT) as `energy`.
    if (s === ArenaState.Warming || s === ArenaState.Fight) {
      info.energy = s === ArenaState.Fight ? this.bars.fight : this.bars.shout;
      info.maxEnergy = s === ArenaState.Fight ? this.config.fight_bar_size : this.config.shout_bar_size;
      info.energyPercentage = info.energy / info.maxEnergy;
      info.shoutEnergy = this.bars.shout; info.fightEnergy = this.bars.fight; info.fightBarFills = this.bars.fills;
    }
    if (s === ArenaState.Fight && this.fightStartedAt != null) {
      const elapsed = now - this.fightStartedAt;
      info.fightElapsedSec = elapsed;
      info.fightRemainingSec = Math.max(this.config.fight_duration_sec - elapsed, 0);
      info.timeSinceLastActivitySec = now - this.lastActivityAt;
      info.inactivityRemainingSec = Math.max(this.config.fight_inactivity_timeout_sec - info.timeSinceLastActivitySec, 0); // until the no-punch timeout ends the fight
    } else if (s === ArenaState.Cooldown) {
      const at = this.cooldownTimers.length ? Math.max(...this.cooldownTimers) : now;
      info.cooldownRemainingSec = Math.max(at - now, 0); // sim-only convenience
    }
    return info;
  }

  makeHook() {
    const self = this;
    return {
      onEnter(state) {
        const S = ArenaState;
        switch (state) {
          case S.Idle:
            self.eventBus.publish({ type: 'SessionStarted' });
            // Sim fix: brain-rs never re-checks presence on entering IDLE, so a player
            // still present after COOLDOWN is stuck in IDLE until they leave.
            if (self.fixes.rearmPresence && self.present) {
              queueMicrotask(() => { if (self.stateMachine.currentState === S.Idle && self.present) self.stateMachine.transition(S.Warming); });
            }
            break;
          case S.Warming:
            // The SHOUT bar starts empty (and the LED energy bar with it).
            self.bars.enterShout();
            self.finishing = null;
            self.publishEnergy(0);
            break;
          case S.Fight:
            // The FIGHT bar is separate and starts at 0: nothing is carried over.
            self.bars.enterFight(); self.lastPunchAt = null;
            self.publishEnergy(0);
            self.fightStartedAt = self.now();
            self.currentSessionPunches = 0;
            self.currentSessionMaxPower = 0;
            self.totalSessions += 1;
            // brain-rs bug: last_activity_at is not reset here (see README).
            if (self.fixes.resetInactivityOnFight) self.lastActivityAt = self.now();
            self.eventBus.publish({ type: 'FightStarted' });
            break;
          case S.Cooldown:
            self.eventBus.publish({ type: 'SessionEnded' });
            // tokio::spawn(sleep(cooldown_duration_sec)) -> Idle if still Cooldown
            self.cooldownTimers.push(self.now() + self.config.cooldown_duration_sec);
            break;
          default: break;
        }
      },
      onExit(state) {
        if (state === ArenaState.Warming) self.bars.clear();
        if (state === ArenaState.Fight) { self.fightStartedAt = null; self.bars.clear(); }
      },
    };
  }
}
