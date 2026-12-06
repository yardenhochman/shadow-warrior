// Parity of the sim's arena scoring (js/scoring.js + js/arena_manager.js) with the brain's
// (brain-rs/src/services/scoring.rs + arena_manager.rs). The expectations are the brain's own unit
// tests, cited per case (scoring.rs `mod tests`, arena_manager.rs `mod tests`), run through the JS port
// with the same inputs; plus the defaults: config.js tunables = config.yaml `arena:` = BRAIN_DEFAULTS
// (which a brain test checks against config.rs).
//   node simulator/web/test/scoring.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import { TUNABLES, defaults, exportYaml } from '../js/config.js';
import { energyCurveGain, Bars, shoutFillSecs, punchesPerRound, difficultyText, shoutModifier, shoutPoints, punchModifier, punchPoints, punchPulseIntensity } from '../js/scoring.js';
import { EventBus } from '../js/events.js';
import { StateMachine, ArenaState as S } from '../js/state_machine.js';
import { ArenaManager } from '../js/arena_manager.js';
import { FRAME_SECS } from '../js/audio_frontend.js';

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, '../../..');
let n = 0;
const t = (name, fn) => { fn(); n++; console.log(`ok  ${name}`); };
const near = (a, b, eps, msg) => assert.ok(Math.abs(a - b) <= eps, `${msg || ''} ${a} vs ${b}`);
const cfg = () => ({ ...defaults(), energy_curve: 0, energy_top_cost: 1 }); // linear SHOUT fill: the older checks count exact points (the curve is tested below)
const KEYS = ['shout_bar_size', 'fight_bar_size', 'energy_decay_per_sec', 'shout_drain_grace_sec', 'shout_points_per_sec', 'shout_strong_max_mult', 'shout_strong_ref_db', 'shout_strong_full_db', 'punch_points', 'punch_strong_max_mult', 'punch_ref_power', 'energy_curve', 'strong_punch_power', 'timing_fall_sec', 'timing_window_sec', 'timing_max_mult'];

// ---- defaults: one key, one unit, one default on both sides
t('scoring tunables = brain-rs/config.yaml arena: (same keys and defaults, section arena)', () => {
  const yaml = readFileSync(join(repo, 'brain-rs/config.yaml'), 'utf8');
  const block = yaml.split(/^arena:\s*$/m)[1].split(/^\S/m)[0];
  for (const k of KEYS) {
    const m = block.match(new RegExp(`^\\s+${k}:\\s*([-0-9.]+)`, 'm'));
    assert.ok(m, `${k} in config.yaml arena:`);
    const tun = TUNABLES.find((x) => x.key === k);
    assert.ok(tun && tun.section === 'arena', `${k} is an arena tunable`);
    assert.equal(tun.def, Number(m[1]), k);
  }
  for (const old of ['energy_bar_size', 'warming_energy_threshold', 'shout_energy_multiplier', 'energy_decay_rate', 'energy_gain_start', 'energy_gain_end']) {
    assert.ok(!TUNABLES.some((x) => x.key === old), `old key ${old} is gone`);
  }
});
t('scoring tunables = BRAIN_DEFAULTS in brainleds.js (checked against config.rs by the brain)', () => {
  const js = readFileSync(join(here, '../js/brainleds.js'), 'utf8');
  const block = js.split('export const BRAIN_DEFAULTS = {')[1].split('};')[0];
  const d = defaults();
  let seen = 0;
  for (const m of block.matchAll(/'arena\.(\w+)':\s*([-0-9.]+)/g)) {
    assert.ok(m[1] in d, `${m[1]} is a tunable`);
    near(d[m[1]], Number(m[2]), 1e-4 * Math.max(1, Math.abs(d[m[1]])), m[1]);
    seen++;
  }
  assert.equal(seen, 10, 'all BRAIN_DEFAULTS arena keys');
});
t('shout meter tunables = BRAIN_DEFAULTS (the brain test checks those against config.rs); export under audio: / led:', () => {
  const js = readFileSync(join(here, '../js/brainleds.js'), 'utf8');
  const block = js.split('export const BRAIN_DEFAULTS = {')[1].split('};')[0];
  for (const [sec, k] of [['audio', 'shout_meter_shout_lo_db'], ['audio', 'shout_meter_shout_hi_db'], ['audio', 'shout_meter_release_ms'], ['led', 'shout_meter_shout_scale']]) {
    const tun = TUNABLES.find((x) => x.key === k);
    assert.ok(tun && tun.section === sec, `${k} is a ${sec} tunable`);
    const m = block.match(new RegExp(`'${sec}\\.${k}':\\s*([-0-9.]+)`));
    assert.ok(m, `${sec}.${k} in BRAIN_DEFAULTS`);
    assert.equal(tun.def, Number(m[1]), k);
  }
  const c = cfg(); c.shout_meter_shout_scale = 0.6; c.shout_meter_release_ms = 300;
  const y = exportYaml(c);
  assert.match(y, /^audio:\n {2}shout_meter_release_ms: 300  # default 200$/m);
  assert.match(y, /^led:\n {2}shout_meter_shout_scale: 0\.6  # default 0\.4$/m);
});
t('export YAML emits the brain keys under arena:', () => {
  const c = defaults(); c.energy_decay_per_sec = 8; c.shout_points_per_sec = 120;
  const y = exportYaml(c);
  assert.match(y, /^arena:\n {2}energy_decay_per_sec: 8\.0 {2}# default 200\.0\n {2}shout_points_per_sec: 120\.0 {2}# default 100\.0$/m);
  assert.equal(exportYaml(defaults()), '# No changes from brain-rs/config.yaml defaults.');
});

// ---- scoring.rs tests
t('scoring.rs shout_modifier_is_1x_at_the_reference_and_2x_at_full_loudness', () => {
  const c = cfg();
  assert.equal(shoutModifier(c, 10), 1); assert.equal(shoutModifier(c, 30), 1);
  near(shoutModifier(c, 47.5), 1.5, 1e-5); assert.equal(shoutModifier(c, 65), 2);
  assert.equal(shoutModifier(c, 120), 2); assert.equal(shoutModifier(c, NaN), 1);
});
t('scoring.rs shout_points_are_time_times_amplitude', () => {
  const c = cfg();
  assert.equal(shoutPoints(c, 1, 30), 100); assert.equal(shoutPoints(c, 1, 65), 200);
  near(shoutPoints(c, 0.3, 30), 30, 1e-4); assert.equal(shoutPoints(c, 0, 65), 0); assert.equal(shoutPoints(c, -1, 65), 0);
  assert.equal(shoutPoints({ ...c, shout_strong_max_mult: 3 }, 1, 65), 300);
});
t('scoring.rs about_10_s_of_normal_or_5_s_of_loud_shouting_fills_the_bar', () => {
  const c = cfg();
  let b = new Bars(), full = false;
  for (let i = 0; i < 100; i++) full = b.addShout(c, shoutPoints(c, 0.1, 30)).filled;
  assert.ok(full, '10 s normal');
  b = new Bars();
  for (let i = 0; i < 49; i++) assert.ok(!b.addShout(c, shoutPoints(c, 0.1, 65)).filled);
  assert.ok(b.addShout(c, shoutPoints(c, 0.1, 65)).filled, '5 s loud');
});
t('scoring.rs punch_modifier_clamps_between_1_and_the_max', () => {
  const c = cfg();
  assert.equal(punchModifier(c, 0), 1); assert.equal(punchModifier(c, 20), 1); assert.equal(punchModifier(c, 50), 2.5);
  assert.equal(punchModifier(c, 100), 5); assert.equal(punchModifier(c, 400), 5); assert.equal(punchModifier(c, NaN), 1);
  assert.equal(punchModifier({ ...c, punch_ref_power: 0 }, 50), 1);
});
t('scoring.rs thirty_normal_punches_fill_the_bar (+ 6 maximum punches)', () => {
  const c = cfg(), b = new Bars(); b.enterFight();
  for (let i = 1; i <= 29; i++) assert.ok(!b.addFight(c, punchPoints(c, 20)).filled, `punch ${i}`);
  const u = b.addFight(c, punchPoints(c, 20));
  assert.deepEqual(u, { value: 0, filled: true, fills: 1 });
  for (let i = 0; i < 5; i++) assert.ok(!b.addFight(c, punchPoints(c, 100)).filled);
  assert.ok(b.addFight(c, punchPoints(c, 100)).filled); assert.equal(b.fills, 2);
});
t('scoring.rs punch_pulse_intensity_reflects_the_awarded_points', () => {
  const c = cfg();
  near(punchPulseIntensity(c, punchPoints(c, 20)), 20, 1e-3); near(punchPulseIntensity(c, punchPoints(c, 60)), 60, 1e-3);
  assert.equal(punchPulseIntensity(c, punchPoints(c, 100)), 100); assert.equal(punchPulseIntensity(c, 1e9), 100);
});
t('scoring.rs decay_applies_to_the_shout_bar_only (5 pts/s, no grace: full bar empties in 200 s)', () => {
  const c = cfg(), b = new Bars(); c.energy_decay_per_sec = 5; c.shout_drain_grace_sec = 0;
  b.addShout(c, 100); assert.equal(b.decayShout(c, 10), 50); assert.equal(b.decayShout(c, 100), 0);
  b.addShout(c, 5000); assert.equal(b.shout, 1000); near(b.decayShout(c, 200), 0, 1e-3);
  b.enterFight(); b.addFight(c, 300); b.decayShout(c, 60); assert.equal(b.fight, 300);
});
t('scoring.rs fight_bar_resets_on_full_and_counts_fills', () => {
  const c = cfg(), b = new Bars(); b.enterFight();
  assert.equal(b.addFight(c, 600).fills, 0);
  const u = b.addFight(c, 600); assert.ok(u.filled); assert.deepEqual([u.fills, u.value, b.fight], [1, 0, 0]);
  assert.equal(b.addFight(c, 1000).fills, 2);
});
t('scoring.rs bars_are_not_carried_over', () => {
  const c = cfg(), b = new Bars();
  b.enterShout(); b.addShout(c, 1000); b.enterFight();
  assert.deepEqual([b.shout, b.fight, b.fills], [0, 0, 0]);
  b.addFight(c, 400); b.addFight(c, 1000); b.enterShout();
  assert.deepEqual([b.shout, b.fight, b.fills], [0, 0, 0]);
});
t('scoring.rs a_tuned_bar_size_applies_at_once', () => {
  const c = cfg(), b = new Bars(); b.addShout(c, 800); c.shout_bar_size = 500;
  const u = b.addShout(c, 0); assert.ok(u.filled && u.value === 500);
});

// ---- arena_manager.rs tests, through the sim's ArenaManager on a sim clock
function rig(tweak = () => {}) {
  let now = 0;
  const c = cfg(); tweak(c);
  const bus = new EventBus(), events = [];
  const sm = new StateMachine(bus, () => now);
  const arena = new ArenaManager(c, sm, bus, () => now, { resetInactivityOnFight: true, rearmPresence: true });
  arena.start(); bus.subscribe((e) => events.push(e));
  sm.transition(S.Idle); sm.transition(S.Warming);
  const shout = (dur, db) => bus.publish({ type: 'ShoutDetected', intensity: 1, duration_sec: dur, level_db: -20, db_above_floor: db });
  const punch = (power) => bus.publish({ type: 'PunchDetected', power });
  const advance = (sec) => { now += sec; arena.tick(now); };
  return { c, bus, sm, arena, events, shout, punch, advance, get now() { return now; } };
}
const fills = (evs) => evs.filter((e) => e.type === 'FightBarFull').map((e) => e.n);

t('arena_manager.rs shout_points_are_seconds_times_amplitude', () => {
  const r = rig((c) => { c.energy_decay_per_sec = 0; });
  r.shout(1, 30);
  const i = r.arena.getStateInfo();
  assert.deepEqual([i.energy, i.maxEnergy, i.shoutEnergy, i.fightEnergy], [100, 1000, 100, 0]);
  r.shout(0.5, 65); assert.equal(r.arena.getStateInfo().energy, 200); assert.equal(r.sm.currentState, S.Warming);
});
t('arena_manager.rs ten_shout_seconds_start_the_fight', () => {
  const r = rig((c) => { c.energy_decay_per_sec = 0; });
  for (let i = 0; i < 9; i++) r.shout(1, 30);
  assert.equal(r.sm.currentState, S.Warming, '9 s is not enough');
  r.shout(1, 30); assert.equal(r.sm.currentState, S.Fight);
  assert.ok(r.events.some((e) => e.type === 'EnergyFull'));
});
t('arena_manager.rs the_shout_bar_decays (100 pts/s, 0.6 s)', () => {
  const r = rig((c) => { c.energy_decay_per_sec = 100; c.shout_drain_grace_sec = 0; });
  r.shout(3, 30); const e1 = r.arena.getStateInfo().energy;
  r.advance(0.6); const e2 = r.arena.getStateInfo().energy;
  assert.ok(e1 <= 300 && e2 < e1 - 40, `decays: ${e1} -> ${e2}`);
});
t('drain only after the quiet grace, ~5 s from full, none while shouting', () => {
  const c = cfg(); const b = new Bars();
  assert.deepEqual([c.shout_drain_grace_sec, c.energy_decay_per_sec], [0.7, 200]);
  b.addShout(c, 1000);
  for (let i = 0; i < 7; i++) b.decayShout(c, 0.1);
  near(b.shout, 1000, 0.01, 'grace');
  b.decayShout(c, 0.1); near(b.shout, 980, 0.01, 'drains after the grace');
  let t = 0.1; while (b.shout > 0 && t < 10) { b.decayShout(c, 0.1); t += 0.1; }
  assert.ok(t > 4.7 && t < 5.2, `empty ${t} s after grace`);
  b.addShout(c, 500); b.decayShout(c, 0.5); near(b.shout, 500, 0.01); b.decayShout(c, 0.5); near(b.shout, 440, 0.01, 'tick crossing the grace');
  const s = new Bars(); s.addShout(c, 300);
  for (let k = 0; k < 50; k++) { for (let j = 0; j < 4; j++) s.decayShout(c, 0.1); s.addShout(c, 0.0001); }
  assert.ok(s.shout >= 300, 'no drain while shouting');
});
t('arena_manager.rs fight_bar_starts_empty_has_no_decay_and_fills_with_30_punches', () => {
  const r = rig((c) => { c.energy_decay_per_sec = 500; });
  r.shout(20, 65); assert.equal(r.sm.currentState, S.Fight);
  let i = r.arena.getStateInfo();
  assert.deepEqual([i.energy, i.shoutEnergy, i.fightEnergy, i.fightBarFills], [0, 0, 0, 0], 'nothing carried over');
  r.events.length = 0;
  for (let k = 0; k < 29; k++) r.punch(20);
  r.advance(0.9);
  i = r.arena.getStateInfo();
  near(i.fightEnergy, 29 * 1000 / 30, 0.5, 'no decay'); assert.equal(i.energy, i.fightEnergy);
  assert.deepEqual(fills(r.events), []);
  r.punch(20); assert.deepEqual(fills(r.events), [1]);
  i = r.arena.getStateInfo(); assert.deepEqual([i.fightEnergy, i.fightBarFills], [0, 1]);
  assert.equal(r.sm.currentState, S.Fight, 'bar full does not end the fight');
  r.events.length = 0;
  for (let k = 0; k < 6; k++) r.punch(100);
  assert.deepEqual(fills(r.events), [2]);
});
t('arena_manager.rs punches_publish_their_points_and_shouts_count_in_the_fight', () => {
  const r = rig(); r.shout(20, 65); r.events.length = 0;
  r.punch(20); r.punch(60);
  const scored = r.events.filter((e) => e.type === 'PunchScored');
  near(scored[0].points, 33.3333, 1e-3); near(scored[0].intensity, 20, 1e-3);
  near(scored[1].points, 100, 1e-3); near(scored[1].intensity, 60, 1e-3);
  const before = r.arena.getStateInfo().fightEnergy;
  r.shout(1, 30); near(r.arena.getStateInfo().fightEnergy, before + 100, 1e-6, 'a shout adds to the FIGHT bar');
});
t('arena_manager.rs energy_events_carry_the_active_bar', () => {
  const r = rig((c) => { c.energy_decay_per_sec = 0; });
  r.events.length = 0; r.shout(5, 30); r.sm.transition(S.Fight); r.punch(20);
  const en = r.events.filter((e) => e.type === 'EnergyChanged').map((e) => Math.round(e.energy * 1000) / 1000);
  assert.deepEqual(en, [500, 0, 33.333], 'SHOUT bar, 0 on FIGHT, FIGHT bar');
  assert.ok(r.events.filter((e) => e.type === 'EnergyChanged').every((e) => e.max === 1000));
});
t('arena_manager.rs: shouts and punches outside SHOUT / FIGHT score nothing', () => {
  const r = rig(); r.sm.transition(S.Idle); r.events.length = 0;
  r.shout(5, 65); r.punch(100);
  assert.ok(!r.events.some((e) => e.type === 'EnergyChanged' || e.type === 'PunchScored'));
});

// ---- the numbers Yarden tunes against (continuous shouting through the detector cadence)
// With the default detector a continuous shout fires every ceil(0.2 / FRAME_SECS) frames, each carrying
// that run's shouty time, so the bar gains shout_points_per_sec x modifier per second minus the drain.
function shoutToFight(db, tweak) {
  const r = rig(tweak), per = Math.ceil(defaults().shout_min_duration_sec / FRAME_SECS) * FRAME_SECS;
  let shouts = 0;
  while (r.sm.currentState === S.Warming && shouts < 1000) { r.advance(per); r.shout(per, db); shouts++; }
  return { shouts, sec: r.now, per };
}
t('continuous shouting to FIGHT at default and loud levels (no drain while shouting: 10 s and 5 s)', () => {
  const normal = shoutToFight(30), loud = shoutToFight(65), mid = shoutToFight(47.5);
  console.log(`    one detection = ${normal.per.toFixed(3)} s = ${shoutPoints(cfg(), normal.per, 30).toFixed(1)} pts at 30 dB`);
  console.log(`    to FIGHT: normal (<=30 dB) ${normal.shouts} detections / ${normal.sec.toFixed(2)} s; 47.5 dB ${mid.shouts} / ${mid.sec.toFixed(2)} s; loud (>=65 dB) ${loud.shouts} / ${loud.sec.toFixed(2)} s`);
  near(normal.sec, 10, 0.25, 'normal: 1000 / 100 s, no drain while shouting'); near(loud.sec, 5, 0.25, 'loud: 1000 / 200 s');
});

console.log(`\n${n} scoring tests passed`);

t('scoring.rs the_top_segment_costs_more_points_and_nothing_below_it_changes (Yarden 6.12)', () => {
  const d = defaults();
  assert.deepEqual([d.energy_top_from, d.energy_top_cost], [0.9, 7.5]);
  const secs = (c, lo, hi) => { const b = new Bars(); let t = 0, at = null; while (b.shout < hi * c.shout_bar_size) { if (at == null && b.shout >= lo * c.shout_bar_size) at = t; b.addShout(c, shoutPoints(c, 0.01, 30)); t += 0.01; } return t - (at ?? 0); };
  const off = { ...d, energy_top_cost: 1 };
  near(secs(d, 0, 0.89), secs(off, 0, 0.89), 0.02, 'below the top');
  near(secs(d, 0.9, 1 - 1e-4) / secs(off, 0.9, 1 - 1e-4), 7.5, 0.1, 'top 10 %: 7.5x');
  const total = secs(d, 0, 1 - 1e-4); assert.ok(total > 19.0 && total < 20.8, `whole bar ${total.toFixed(2)} s`);
  near(energyCurveGain(d, 0.95), (1.35 - 0.7 * 0.95) / 7.5, 1e-6);
  assert.equal(energyCurveGain({ ...d, energy_top_cost: Infinity }, 0.95), 1.35 - 0.7 * 0.95, 'not finite: off');
  assert.ok(energyCurveGain({ ...d, energy_curve: 0, energy_top_cost: 50 }, 0.99) >= 0.1, 'cost clamped to 10');
});
t('arena_manager.rs a_full_bar_starts_the_fight_after_the_end_sequence', () => {
  const r = rig((c) => { c.shout_bar_size = 100; c.fight_bar_size = 100; c.energy_decay_per_sec = 1000; c.shout_drain_grace_sec = 0; });
  r.arena.endSec = () => 1.4;
  r.shout(1, 80);
  assert.equal(r.sm.currentState, S.Warming, 'full, the end sequence plays');
  for (let i = 0; i < 13; i++) { r.advance(0.1); r.shout(0.1, 80); }
  assert.equal(r.sm.currentState, S.Warming, '1.3 s in');
  assert.equal(r.arena.getStateInfo().energy, 100, 'no drain, no extra points while it plays');
  r.advance(0.11); assert.equal(r.sm.currentState, S.Fight, 'FIGHT after 1.4 s');
  assert.equal(r.events.filter((e) => e.type === 'EnergyFull').length, 1);
  // a WARMING left meanwhile gets no FIGHT; the next WARMING starts unfrozen
  const q = rig((c) => { c.shout_bar_size = 100; c.fight_bar_size = 100; }); q.arena.endSec = () => 1;
  q.shout(1, 80); q.advance(0.2); q.sm.transition(S.Idle); q.sm.transition(S.Warming); q.advance(2);
  assert.equal(q.sm.currentState, S.Warming, 'the timer only ends the WARMING it was started in');
  q.shout(0.3, 30); assert.ok(q.arena.getStateInfo().energy > 0, 'the new WARMING counts shouts');
});
t('SHOUT bar fill curve (arena.energy_curve 0.35): early shouts count more, the whole bar still takes about 10 s', () => {
  const c = { ...cfg(), energy_curve: 0.35 };
  assert.equal(energyCurveGain(c, 0), 1.35); near(energyCurveGain(c, 1), 0.65, 1e-9); near(energyCurveGain(c, 0.5), 1, 1e-9);
  const timeTo = (lo, hi) => { const b = new Bars(); let t = 0, at = null; while (b.shout < hi * c.shout_bar_size - 1e-6) { if (at == null && b.shout >= lo * c.shout_bar_size) at = t; b.addShout(c, shoutPoints(c, 0.01, 30)); t += 0.01; } return t - (at ?? 0); };
  const first = timeTo(0, 0.25), last = timeTo(0.75, 1), total = timeTo(0, 1);
  assert.ok(first < last * 0.6, `first quarter ${first.toFixed(2)} s vs last ${last.toFixed(2)} s`);
  assert.ok(total > 9.5 && total < 11, `average shout: ${total.toFixed(2)} s`);
  const b = new Bars(); b.addShout({ ...c, energy_curve: 0 }, 100); assert.equal(b.shout, 100, '0 = linear');
  // the drain stays linear
  const d = new Bars(); d.shout = 500; d.decayShout({ ...c, energy_decay_per_sec: 100, shout_drain_grace_sec: 0 }, 1); assert.equal(d.shout, 400);
});

// ---- difficulty readouts (scoring.rs shout_fill_secs / punches_per_round / difficulty_readouts)
t('difficulty: shoutFillSecs = the bar\'s own fill step; punchesPerRound = addFight; texts = the brain dashboard\'s', () => {
  const d = defaults();
  const step = (c, mult) => { const b = new Bars(); let t = 0; while (!b.addShout(c, c.shout_points_per_sec * 0.01 * mult).filled) { t += 0.01; assert.ok(t < 1e4); } return t + 0.01; };
  for (const c of [d, { ...d, energy_top_cost: 1 }, { ...d, energy_top_cost: 2 }, { ...d, energy_curve: 0 },
    { ...d, shout_bar_size: 2500, energy_curve: 0.8, energy_top_from: 0.5, energy_top_cost: 10 }, { ...d, shout_points_per_sec: 37, energy_curve: 0.2, energy_top_from: 1 }]) {
    for (const mult of [1, c.shout_strong_max_mult]) { const want = step(c, mult), got = shoutFillSecs(c, mult); near(got, want, 0.02 + 0.002 * want, `fill ${mult}x ${JSON.stringify(c).length}`); }
  }
  assert.equal(shoutFillSecs({ ...d, shout_points_per_sec: 0 }), null);
  for (const c of [d, { ...d, fight_bar_size: 1700, punch_points: 41 }]) for (const mult of [1, c.punch_strong_max_mult]) {
    const b = new Bars(); let n = 1; while (!b.addFight(c, c.punch_points * mult).filled) n++;
    assert.equal(punchesPerRound(c, 1, mult), n, `round 1 at ${mult}x`);
  }
  // the brain's texts at the defaults (scoring.rs punches_per_round_matches_add_fight pins the same strings)
  const r = difficultyText(d);
  assert.equal(r.shout, '≈ 19.9 s of continuous normal shouting to fill (10.0 s at the loudest)');
  assert.equal(r.fight, '≈ 30 normal / 6 strong punches per round (round 2: 39 / 8, round 3: 51 / 11)');
  // the separate stage sizes: a bigger FIGHT bar leaves the SHOUT time alone
  near(shoutFillSecs({ ...d, fight_bar_size: 5000 }), shoutFillSecs(d), 1e-9);
  near(shoutFillSecs({ ...d, shout_bar_size: 500 }), shoutFillSecs(d) / 2, 1e-9);
});
