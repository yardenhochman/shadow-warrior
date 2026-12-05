// Unit check of Force mode (js/force.js) on the real state machine and arena manager, no browser:
//  - Force FIGHT: the fight outlives its time-up and the inactivity timeout, punches still score;
//  - Force SHOUT: a full SHOUT bar and losing presence change nothing; Force STANDBY: presence does not wake it;
//  - Force COOLDOWN: the cooldown never ends;
//  - a manual transition elsewhere is refused while forced; Force off lets the game run on (time-up ends the fight);
//  - a lease that is not renewed runs out (6 s) and the game runs on; a renewal with the same token keeps it;
//  - looksLikePlanIsolation: every old Plan step state is recognized, the defaults and the Controls presets never.
//   node simulator/web/test/force_unit.mjs
import { StateMachine, ArenaState as S } from '../js/state_machine.js';
import { ArenaManager } from '../js/arena_manager.js';
import { EventBus } from '../js/events.js';
import { defaults } from '../js/config.js';
import { createForce, looksLikePlanIsolation, FORCE_LEASE_MS } from '../js/force.js';
import { ITEM_IDS, allOn, PRESETS, activePreset } from '../js/controls.js';

const problems = [], results = [];
const check = (ok, msg) => { (ok ? results : problems).push(msg); return ok; };

function game() {
  let t = 0, ms = 0;
  const cfg = defaults(), bus = new EventBus(), sm = new StateMachine(bus, () => t);
  const arena = new ArenaManager(cfg, sm, bus, () => t, { resetInactivityOnFight: true, rearmPresence: true }); arena.start();
  const path = { SUSPENDED: [], IDLE: ['IDLE'], WARMING: ['IDLE', 'WARMING'], FIGHT: ['IDLE', 'WARMING', 'FIGHT'], COOLDOWN: ['IDLE', 'WARMING', 'FIGHT', 'COOLDOWN'] };
  const jump = (to) => { for (const s of path[to]) sm.transition(s); };
  const force = createForce({ sm, arena, cfg, jump, log: () => {}, now: () => ms, timer: false });
  // run the sim for `sec` seconds: arena ticks every 0.1 s, the force every 0.5 s (as in the page)
  const run = (sec) => { for (let i = 0; i < sec * 10; i++) { t += 0.1; ms += 100; arena.tick(t); if (i % 5 === 4) force.tick(); } };
  return { cfg, sm, arena, bus, force, run, jump, get t() { return t; } };
}

{ // FIGHT
  const g = game(); g.jump('IDLE');
  g.force.set('FIGHT');
  check(g.sm.currentState === S.Fight, `Force FIGHT jumps to FIGHT (${g.sm.currentState})`);
  g.run(g.cfg.fight_duration_sec + g.cfg.fight_inactivity_timeout_sec + 20);
  check(g.sm.currentState === S.Fight, `forced FIGHT outlives time-up and inactivity (${g.sm.currentState} after ${g.t.toFixed(0)} s)`);
  const before = g.arena.currentSessionPunches;
  g.bus.publish({ type: 'PunchDetected', power: 80 });
  check(g.arena.currentSessionPunches === before + 1, 'a punch still counts in a forced FIGHT');
  check(!g.sm.transition(S.Cooldown) && g.sm.currentState === S.Fight, 'a transition elsewhere is refused while forced');
  g.force.set(null);
  g.run(g.cfg.fight_duration_sec + 5);
  check(g.sm.currentState !== S.Fight, `Force off: the fight ends on its own (${g.sm.currentState})`);
}
{ // SHOUT
  const g = game(); g.jump('IDLE'); g.force.set('WARMING');
  check(g.sm.currentState === S.Warming, 'Force SHOUT jumps to WARMING');
  const e0 = g.arena.getStateInfo().energyPercentage;
  for (let i = 0; i < 400; i++) { g.bus.publish({ type: 'ShoutDetected', duration_sec: 1, db_above_floor: 30 }); }
  const e1 = g.arena.getStateInfo().energyPercentage;
  check(e1 >= 0.99, `the shouts filled the SHOUT bar (${e0} -> ${e1})`);
  g.bus.publish({ type: 'PresenceDetected', detected: false });
  g.run(30);
  check(g.sm.currentState === S.Warming, `forced SHOUT: a full bar and presence leaving change nothing (${g.sm.currentState})`);
}
{ // STANDBY
  const g = game(); g.jump('IDLE'); g.force.set('IDLE');
  g.bus.publish({ type: 'PresenceDetected', detected: true });
  g.run(10);
  check(g.sm.currentState === S.Idle, `forced STANDBY: someone walking in does not wake it (${g.sm.currentState})`);
}
{ // COOLDOWN
  const g = game(); g.jump('IDLE'); g.force.set('COOLDOWN');
  check(g.sm.currentState === S.Cooldown, 'Force COOLDOWN jumps to COOLDOWN');
  g.run(g.cfg.cooldown_duration_sec * 3);
  check(g.sm.currentState === S.Cooldown, `forced COOLDOWN never ends (${g.sm.currentState} after ${g.t.toFixed(0)} s)`);
  g.force.clear('test'); g.run(g.cfg.cooldown_duration_sec + 5);
  check(g.sm.currentState !== S.Cooldown, `Force off: the cooldown ends (${g.sm.currentState})`);
}
{ // lease
  const g = game(); g.jump('IDLE');
  g.force.set('FIGHT', { token: 'a', lease: true });
  g.run(4); g.force.set('FIGHT', { token: 'a', lease: true }); g.run(4);
  check(g.force.target === 'FIGHT', 'a renewed lease keeps the force');
  g.run(FORCE_LEASE_MS / 1000);
  check(g.force.target === null, 'a lease nobody renews runs out');
  g.run(g.cfg.fight_duration_sec + 5);
  check(g.sm.currentState !== S.Fight, `after the lease the game runs on (${g.sm.currentState})`);
  let bad = false; try { g.force.set('NOPE'); } catch { bad = true; }
  check(bad, 'an unknown force state is refused');
}
{ // stale Plan isolation detector
  const only = (ids) => Object.fromEntries(ITEM_IDS.map((id) => [id, ids.includes(id)]));
  const steps = [['light.idle'], ['light.idle', 'sound.wind'], ['light.background', 'light.meter', 'light.shout'], ['light.punch', 'light.punchflash', 'light.strongpunch', 'light.timing', 'light.barfull', 'sound.punch', 'sound.heart'], ['light.cooldown'], ['sound.heartwarm']];
  check(steps.every((s) => looksLikePlanIsolation(only(s), ITEM_IDS, activePreset)), 'every old Plan step isolation is recognized');
  check(!looksLikePlanIsolation(allOn(), ITEM_IDS, activePreset), 'the defaults are not an isolation');
  check(PRESETS.every((p) => !looksLikePlanIsolation(p.state, ITEM_IDS, activePreset)), 'no Controls preset counts as an isolation');
  check(!looksLikePlanIsolation({ ...allOn(), 'sound.music': false }, ITEM_IDS, activePreset), 'one switch off by hand is not an isolation');
}
console.log(results.map((r) => `ok   ${r}`).join('\n'));
if (problems.length) { console.log(`PROBLEMS (${problems.length}):\n${problems.join('\n')}`); process.exit(1); }
console.log('NO PROBLEMS');
