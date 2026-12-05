// Force mode (Yarden 5.12, replaces the Plan tab's step pinning): "a force mode that forces the game to stay in a given
// state". Force STANDBY / SHOUT / FIGHT / COOLDOWN keeps the game in that state: no timeout, inactivity, presence or time-up
// transition happens while it is set; punches and shouts still play and draw normally, so the state can be tuned live.
// Nothing is isolated and nothing is saved: Force off is the normal game flow again.
// - On a local page the force lives as long as the page sets it.
// - On the PC engine (js/engine.js cmd 'force') it is a lease: the page that set it renews it every 2 s (FORCE_RENEW_MS) and
//   the engine drops it FORCE_LEASE_MS after the last renewal, so a closed or crashed phone never leaves the game forced.
//   Each force carries a token: another page's "Stop forcing" clears it, and the page that set it stops renewing.

export const FORCE_STATES = ['IDLE', 'WARMING', 'FIGHT', 'COOLDOWN'];
export const FORCE_LEASE_MS = 6000;
export const FORCE_RENEW_MS = 2000;

/**
 * One keep step (every 500 ms): keep the game in `target`. In FIGHT the fight never times out (time up or inactivity), in
 * COOLDOWN the cooldown does not end; a game that drifted elsewhere is jumped back (at most every 2.5 s). Returns the new lastRejump.
 */
export function keepState(target, { state, arena: a, cfg, jump }, lastRejump) {
  const now = a.now();
  if (state === target) {
    if (state === 'FIGHT') {
      // let the inactivity clock run to 0.5 s before the end, so the pre-timeout heartbeat still plays
      a.lastActivityAt = Math.max(a.lastActivityAt, now - Math.max(1, cfg.fight_inactivity_timeout_sec - 0.5));
      if (a.fightStartedAt != null && now - a.fightStartedAt > cfg.fight_duration_sec - 5) a.fightStartedAt = now;
    } else if (state === 'COOLDOWN') a.cooldownTimers = a.cooldownTimers.map((at) => Math.max(at, now + 5));
    return lastRejump;
  }
  if (performance.now() - lastRejump < 2500) return lastRejump;
  jump(target);
  return performance.now();
}

/**
 * The force on the page that runs the game (a local page or the engine).
 * api: { sm (StateMachine), arena, cfg, jump(state) (walks the allowed path), log(text, cls), now() -> ms (performance.now) }
 * The state machine's transitions are gated: while forced, only a transition to the target (or one inside a jump this module
 * makes) happens; the arena's own timers, presence and a full SHOUT bar change nothing.
 */
export function createForce(api) {
  let force = null; // { target, token, until }
  let jumping = false, lastRejump = 0;
  const sm = api.sm, transition = sm.transition.bind(sm);
  sm.transition = (to) => {
    if (force && !jumping && to !== force.target) return false;
    return transition(to);
  };
  // the jump's own steps pass the gate (an async jumpTo makes its steps before its first await)
  const jump = (s) => {
    jumping = true;
    let r;
    try { r = api.jump(s); } catch (e) { jumping = false; throw e; }
    if (r && typeof r.then === 'function') return r.finally(() => { jumping = false; });
    jumping = false; return r;
  };
  function set(target, { token = null, lease = false } = {}) {
    if (target == null || target === '' || target === 'off') { clear('switched off'); return; }
    const t = String(target);
    if (!FORCE_STATES.includes(t)) throw new Error(`bad force state ${target}`);
    const renew = force && force.target === t && force.token === token;
    force = { target: t, token, until: lease ? api.now() + FORCE_LEASE_MS : Infinity };
    if (!renew) {
      api.log(`Force ${t}: the game stays there (no timeouts, presence or time-up) until Force is off`, 'state');
      lastRejump = 0;
      if (sm.currentState !== t) { lastRejump = api.now(); jump(t); }
    }
  }
  function clear(why) {
    if (!force) return;
    const t = force.target; force = null;
    api.log(`Force ${t} released (${why}): the game runs on its own again`, 'state');
  }
  function tick() {
    if (!force) return;
    if (api.now() > force.until) { console.warn(`[force] ${force.target}: no renewal for ${FORCE_LEASE_MS / 1000} s, released (the page that set it went away)`); clear('lease ran out: the page that set it went away'); return; }
    lastRejump = keepState(force.target, { state: sm.currentState, arena: api.arena, cfg: api.cfg, jump }, lastRejump);
  }
  if (api.timer !== false) setInterval(tick, 500);
  return {
    set, clear, tick,
    /** {target, token, leftMs} or null, for engine_state and the header. */
    status: () => (force ? { target: force.target, token: force.token, leftMs: Number.isFinite(force.until) ? Math.max(0, Math.round(force.until - api.now())) : null } : null),
    get target() { return force?.target ?? null; },
  };
}

// Plan steps' item sets (the Plan tab, removed 5.12): a Controls state with only one of these on is a leftover of a stale Plan
// page (the music was silent for hours because one was saved in the engine profile).
const PLAN_STEP_ITEMS = [
  ['sound.music', 'light.beat', 'light.drums'],
  ['light.idle', 'sound.wind'],
  ['light.background', 'light.meter', 'light.shout', 'sound.shout'],
  ['light.punch', 'light.punchflash', 'light.strongpunch', 'light.timing', 'light.barfull', 'sound.punch', 'sound.heart', 'light.fightlook'],
  ['sound.music', 'light.beat', 'light.drums', 'light.punch', 'light.punchflash', 'light.strongpunch', 'light.timing', 'light.barfull', 'light.fightstart', 'sound.punch', 'sound.heart', 'light.fightlook'],
  ['light.cooldown'],
  ['sound.heartwarm'],
];
/**
 * Does this Controls state look like a Plan step's isolation? At least half the layers off, every layer that is on inside one
 * step's set, and not a Controls preset (Reactions only, Music dance only, ... are deliberate choices).
 */
export function looksLikePlanIsolation(state, ids, presetOf) {
  const on = ids.filter((id) => !!state[id]);
  if (on.length > ids.length / 2) return false;
  if (presetOf && presetOf(state) !== 'custom') return false;
  return PLAN_STEP_ITEMS.some((set) => on.every((id) => set.includes(id)));
}
