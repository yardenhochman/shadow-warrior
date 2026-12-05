// Heartbeat before the fight times out (ambience_live.js) and the WARMING heartbeat switch: node test, no browser.
import assert from 'node:assert';
import { LiveAmbience, warnLevel } from '../js/ambience_live.js';
import * as C from '../js/controls.js';
import { ArenaManager } from '../js/arena_manager.js';
import { EventBus } from '../js/events.js';
import { StateMachine, ArenaState as S } from '../js/state_machine.js';
import { LedRig } from '../js/wled.js';
import { TUNABLES, defaults } from '../js/config.js';

let fail = 0;
const t = (name, fn) => { try { fn(); console.log('ok  ', name); } catch (e) { fail++; console.log('FAIL', name, '-', e.message); } };

/** Ambience with a fake audio clock: beats are recorded instead of played. */
function rig() {
  const ctx = { state: 'running', currentTime: 0 };
  const g = { gain: { value: 1, cancelScheduledValues() {}, setValueAtTime() {}, exponentialRampToValueAtTime() {} } };
  const sfx = { ctx, enabled: true, isOn: () => true, bus: () => g };
  const a = new LiveAmbience(sfx); a.beatBus = {}; a.windGain = g;
  const beats = []; a.beat = (at, level, gap) => beats.push({ at, level, gap });
  /** Run the audio clock forward `sec` s in 50 ms frames; `left(now)` gives the remaining inactivity time. */
  const run = (sec, state, left, e = 0) => { const end = ctx.currentTime + sec; while (ctx.currentTime < end - 1e-9) { ctx.currentTime += 0.05; a.update(state, e, left(ctx.currentTime)); } };
  return { a, beats, run, ctx };
}

t('warnLevel: 0 outside the window, 0.5 at its start, linear down to 0', () => {
  assert.strictEqual(warnLevel(null, 5), 0); assert.strictEqual(warnLevel(5, 5), 0); assert.strictEqual(warnLevel(20, 5), 0);
  assert.ok(Math.abs(warnLevel(4.999, 5) - 0.5) < 1e-3); assert.ok(Math.abs(warnLevel(2.5, 5) - 0.25) < 1e-9);
  assert.strictEqual(warnLevel(0, 5), 0); assert.strictEqual(warnLevel(3, 0), 0);
});
t('no heartbeat in FIGHT while active (plenty of time left)', () => {
  const { a, beats, run } = rig(); run(10, 'FIGHT', () => 25);
  assert.strictEqual(beats.length, 0);
});
t('starts when remaining < window, 50 % at the start, ~0 at the timeout', () => {
  const { a, beats, run } = rig(); const end = 20;
  run(end, 'FIGHT', (now) => Math.max(0, end - now)); // 30 s timeout, silent for 15 s, then the 5 s window
  assert.ok(beats.length >= 4 && beats.length <= 6, `beats ${beats.length}`);
  assert.ok(beats[0].at >= 15 - 0.1 && beats[0].at < 15.3, `first at ${beats[0].at}`);
  assert.ok(Math.abs(beats[0].level - 0.5) < 0.03, `first level ${beats[0].level}`);
  const last = beats[beats.length - 1]; assert.ok(last.level < 0.12 && last.level >= 0, `last level ${last.level}`);
  for (let i = 1; i < beats.length; i++) assert.ok(beats[i].level < beats[i - 1].level, 'fading');
  assert.ok(Math.abs(beats[1].at - beats[0].at - 1) < 1e-6, '~1 beat/s');
});
t('a punch resets it: no more beats once the time left jumps back', () => {
  const { a, beats, run } = rig(); let left = 3;
  run(1.5, 'FIGHT', () => left); const n = beats.length; assert.ok(n >= 1);
  left = 30; run(5, 'FIGHT', () => left); assert.ok(beats.length <= n + 1, 'at most one beat already scheduled'); // schedules <=0.12 s ahead
  assert.strictEqual(a.nextBeat, 0);
});
t('no warning heartbeat in other states, with the switch off, or with window 0', () => {
  let r = rig(); r.run(3, 'COOLDOWN', () => 2); assert.strictEqual(r.beats.length, 0);
  r = rig(); r.a.warnOn = false; r.run(3, 'FIGHT', () => 2); assert.strictEqual(r.beats.length, 0);
  r = rig(); r.a.warnSec = 0; r.run(3, 'FIGHT', () => 2); assert.strictEqual(r.beats.length, 0);
});
t('WARMING heartbeat is off by default and plays only when switched on', () => {
  let r = rig(); r.run(3, 'WARMING', () => null, 0.8); assert.strictEqual(r.beats.length, 0);
  r = rig(); r.a.warmOn = true; r.run(3, 'WARMING', () => null, 0.8); assert.ok(r.beats.length >= 2);
  const s = C.allOn(); assert.strictEqual(s['sound.heartwarm'], false); assert.strictEqual(s['sound.heart'], true);
  const l = C.loadState({ getItem: () => JSON.stringify({ 'sound.heart': true }) }); assert.strictEqual(l['sound.heartwarm'], false);
});
t('arena: inactivityRemainingSec counts down, a punch resets it', () => {
  assert.ok(TUNABLES.find((x) => x.key === 'fight_inactivity_warn_sec' && x.def === 5));
  let now = 0; const c = defaults(), bus = new EventBus(), sm = new StateMachine(bus, () => now);
  const arena = new ArenaManager(c, sm, bus, () => now, { resetInactivityOnFight: true, rearmPresence: true });
  arena.start(); sm.transition(S.Idle); sm.transition(S.Warming); sm.transition(S.Fight);
  assert.strictEqual(arena.getStateInfo().currentState, S.Fight);
  const left = () => arena.getStateInfo().inactivityRemainingSec;
  assert.ok(Math.abs(left() - c.fight_inactivity_timeout_sec) < 1e-9);
  now += 10; assert.ok(Math.abs(left() - (c.fight_inactivity_timeout_sec - 10)) < 1e-9);
  bus.publish({ type: 'PunchDetected', power: 50 }); assert.ok(Math.abs(left() - c.fight_inactivity_timeout_sec) < 1e-9);
  now += 1000; assert.strictEqual(left(), 0);
});

// Nobody there (empty-arena, 2026-12-04): night wind in SUSPENDED and IDLE, red breath on the strip.
/** Wind gain target as the ambience sets it: records each exponentialRamp target. */
function windRig() {
  const ramps = [], ctx = { state: 'running', currentTime: 0 };
  const g = { gain: { value: 0.0001, cancelScheduledValues() {}, setValueAtTime() {}, exponentialRampToValueAtTime(v) { ramps.push(v); this.value = v; } } };
  const sfx = { ctx, enabled: true, isOn: () => true, bus: () => g };
  const a = new LiveAmbience(sfx); a.beatBus = {}; a.windGain = g; a.beat = () => {};
  const to = (state) => { ctx.currentTime += 1; a.update(state, 0, null); return ramps[ramps.length - 1]; };
  return { to, a };
}
t('wind target is up in SUSPENDED, IDLE and COOLDOWN (back in slowly, 5.12), down in WARMING / FIGHT', () => {
  const { to } = windRig(); let v = null;
  assert.ok(to('SUSPENDED') > 0.001, 'SUSPENDED up'); v = to('IDLE'); assert.ok(v > 0.001, 'IDLE up');
  assert.ok(to('WARMING') <= 0.0001, 'WARMING down'); assert.ok(to('FIGHT') <= 0.0001, 'FIGHT down');
  assert.ok(to('COOLDOWN') > 0.001, 'COOLDOWN up'); assert.ok(to('WARMING') <= 0.0001, 'down again'); assert.ok(to('SUSPENDED') > 0.001, 'back up');
});
t('wind stays silent with the sound switch off', () => {
  const { to, a } = windRig(); a.sfx.enabled = false; assert.ok(to('SUSPENDED') <= 0.0001);
});
t('strip in SUSPENDED and IDLE: red, breathing but never dark, same look', () => {
  const rig = new LedRig(180), mean = (st, time) => { rig.renderBrainWled(st, time, 1); const c = rig.cols[0]; return [c[90 * 3], c[90 * 3 + 1], c[90 * 3 + 2]]; };
  for (const st of [S.Suspended, S.Idle]) {
    const peak = mean(st, 6.5536 / 2), dark = mean(st, 0);
    assert.ok(peak[0] > 0.02 && peak[1] === 0 && peak[2] === 0, `${st} peak red ${peak}`);
    assert.ok(dark[0] >= 0.3 * peak[0] && dark[0] > 0.05, `${st} never dark at the bottom of the breath ${dark} vs peak ${peak}`);
    const seen = new Set(); for (let time = 0; time < 7; time += 0.5) seen.add(mean(st, time)[0].toFixed(4));
    assert.ok(seen.size > 8, `${st} varies over time`);
  }
  assert.deepStrictEqual(mean(S.Suspended, 2), mean(S.Idle, 2));
  rig.renderBrainWled(S.Warming, 1, 1); assert.strictEqual(rig.cols[0][90 * 3 + 2], 0, 'WARMING is not drawn here');
});
if (fail) { console.log(`${fail} failed`); process.exit(1); } console.log('heartbeat: all passed');
