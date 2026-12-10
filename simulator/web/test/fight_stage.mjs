// Headless checks of the FIGHT stage + the WARMING/COOLDOWN looks (Yarden 5.12): the real wasm LED renderer
// (the brain's led crate) driven frame by frame, plus the sim's ArenaManager on a sim clock.
//   node simulator/web/test/fight_stage.mjs
// Every check prints the bug it would still miss ("misses:") so a pass is not read as more than it proves.
import assert from 'node:assert/strict';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import * as wasm from '../js/led-wasm/shadow_warrior_led_wasm.js';
import { defaults } from '../js/config.js';
import { Bars, shoutPoints, talkPoints, scorePunch, timingMultiplier, punchPoints } from '../js/scoring.js';
import { EventBus } from '../js/events.js';
import { StateMachine, ArenaState as S } from '../js/state_machine.js';
import { ArenaManager } from '../js/arena_manager.js';

const here = dirname(fileURLToPath(import.meta.url));
wasm.initSync({ module: readFileSync(join(here, '../js/led-wasm/shadow_warrior_led_wasm_bg.wasm')) });
const N = 180, DT = 1 / 60;
/** Frames the default 130 ms impact flash covers at 60 fps (0-7); the rise starts on the next one. */
const FLASH = 8;
const PRESETS = wasm.preset_names();
let passed = 0;
const t = (name, misses, fn) => { fn(); passed++; console.log(`ok  ${name}\n      misses: ${misses}`); };
const mean = (f) => { let s = 0; for (let i = 0; i < f.length; i++) s += f[i]; return s / f.length / 255; };
const led = (f, i) => [f[i * 3], f[i * 3 + 1], f[i * 3 + 2]];
const sat = ([r, g, b]) => { const m = Math.max(r, g, b); return m ? (m - Math.min(r, g, b)) / m : 0; };
const hue = ([r, g, b]) => { const m = Math.max(r, g, b), d = m - Math.min(r, g, b); if (!d) return 0; const h = m === r ? ((g - b) / d + 6) % 6 : m === g ? (b - r) / d + 2 : (r - g) / d + 4; return h * 60; };
const hdist = (a, b) => { const d = Math.abs(a - b) % 360; return Math.min(d, 360 - d); };

// Yarden's lab values (6.12) changed the punch look defaults (solid snapped run, scene-coloured rise without sparks, white flash, cyan
// echoes, heat ring from the effects table). These checks are about the shape and the counts of the base punch, so they run the game's
// older look through the led.punch_fx / led.fight_fx knobs (which is also what keeps that look reachable); the new defaults are checked in
// fight_lab_parity.mjs and led stage_tests.
const OLDER_LOOK = { rise_look: 1, rise_strong: 1, strong_white: 0.85, amp0: 0.85, strong_amp: 0.6, echo_gap: 0.11, echo_decay: 0.55, festive_exp: 1.5 };
function fight(preset = 'classic', fx = [1, 1, 1, 1, 0]) {
  const r = new wasm.LedRenderer(1, N, 'fight', preset);
  r.set_fx_levels(...fx);
  r.set_punch_param('v2', 0); // these tests are of the old punch; Punch v2 is the default since 8.12
  for (const [k, v] of Object.entries(OLDER_LOOK)) assert.ok(r.set_punch_param(k, v), `wasm knows punch param ${k} (run just wasm)`);
  r.set_fight_table('x_heat_on', 0);
  return r;
}
const run = (r, frames, each = () => {}) => { const out = []; for (let k = 0; k < frames; k++) { each(k, r); out.push(r.render(DT)); } return out; };
const peaks = (means, floor) => { let n = 0; for (let i = 1; i < means.length - 1; i++) if (means[i] > means[i - 1] + 0.01 && means[i] >= means[i + 1] && means[i] > floor) n++; return n; };

// ---- 1. FIGHT bar full: one explosion, then the bar refills from 0 ----
t('FIGHT bar full: one explosion on the strip, then the sim bar refills from 0', 'an explosion that is bright but the wrong colour or the wrong place (only total light is measured)', () => {
  const r = fight();
  const calm = mean(run(r, 30).at(-1));
  const boom = [calm, ...run(r, 40, (k, rr) => { if (k === 0) rr.burst(1); }).map(mean)];
  assert.ok(Math.max(...boom) > calm + 0.25, `explosion peak ${Math.max(...boom)} over calm ${calm}`);
  assert.equal(peaks(boom, 0.2), 1, 'one peak');
  assert.ok(boom.at(-1) < Math.max(...boom) * 0.5, 'and it dies away');
  // the sim: a full FIGHT bar announces FightBarFull once and the bar restarts at 0
  const { sm, arena, bus, events } = simRig();
  sm.transition(S.Fight);
  const full = () => events.filter((e) => e.type === 'FightBarFull').length;
  let n = 0; while (full() === 0 && n++ < 100) bus.publish({ type: 'PunchDetected', power: 20 });
  assert.equal(full(), 1);
  assert.equal(arena.bars.fight, 0, 'refills from 0');
  bus.publish({ type: 'PunchDetected', power: 20 });
  assert.ok(arena.bars.fight > 0 && arena.bars.fight < 100, 'and counts up again');
});

// ---- 2. every punch: flash, rise, fall; strong = colour + echoes + dissolve; accents only after strong or bar-full ----
const lum = (p) => Math.max(p[0], p[1], p[2]) / 255;
const lit = (f, thr = 0.2) => Array.from({ length: N }, (_, i) => lum(led(f, i)) > thr);
/** Top of the longest lit run (sparks above it do not count). */
function topRun(f, thr = 0.2) {
  const on = lit(f, thr); let best = 0, top = -1, start = -1;
  for (let i = 0; i <= N; i++) {
    if (i < N && on[i]) { if (start < 0) start = i; } else if (start >= 0) { if (i - start > best) { best = i - start; top = i - 1; } start = -1; }
  }
  return top;
}
const isolated = (f) => { const on = lit(f, 0.3); let n = 0; for (let i = 1; i < N - 1; i++) if (on[i] && !on[i - 1] && !on[i + 1]) n++; return n; };
const lowMean = (f) => { let s = 0; for (let i = 0; i < 54; i++) s += lum(led(f, i)); return s / 54; };
const wholeStrip = (f) => { for (let i = 1; i < N; i++) for (let c = 0; c < 3; c++) if (f[i * 3 + c] !== f[c]) return false; return true; };
const punchFrames = (preset, power, strong, frames, extra = () => {}) => {
  const r = fight(preset, [1, 1, 0, 1, 0]); run(r, 20);
  return run(r, frames, (k, rr) => { if (k === 0) { rr.punch_scored(power, strong, false, 1); extra(rr); } });
};
t('punch: a flash first, then the light climbs from the bottom and falls back (every preset, every power)', 'a rise that is the right shape but the wrong colour for its preset (shape only)', () => {
  for (const preset of ['classic', ...PRESETS]) for (const power of [20, 50, 80, 100]) {
    const fr = punchFrames(preset, power, false, 70);
    assert.ok(lowMean(fr[0]) > 0.5, `${preset} ${power}: first frame is a flash (${lowMean(fr[0])})`);
    assert.ok(wholeStrip(fr[0]), `${preset} ${power}: the flash is one colour on the whole strip`);
    const tops = fr.slice(FLASH).map((f) => topRun(f));
    const hi = Math.max(...tops), pk = tops.indexOf(hi);
    assert.ok(tops[0] < hi - 3 && pk >= 2, `${preset} ${power}: climbs first ${tops.slice(0, 12)}`);
    for (let i = 1; i < pk; i++) assert.ok(tops[i] >= tops[i - 1] - 1, `${preset} ${power}: only up before the peak`);
    for (let i = pk + 1; i < tops.length; i++) assert.ok(tops[i] <= tops[i - 1] + 1, `${preset} ${power}: only down after it`);
    assert.ok(tops.at(-1) < hi - 10, `${preset} ${power}: back down`);
  }
});
t('punch: a weak jab peaks lower and later than a strong one', 'the power curve being unpleasant in between (two points only)', () => {
  // after the 130 ms flash (frames 0..FLASH at 60 fps)
  const peak = (power) => { const tops = punchFrames('classic', power, false, 60).slice(FLASH + 1).map((f) => topRun(f)); const hi = Math.max(...tops); return [tops.indexOf(hi), hi]; };
  const [wf, wh] = peak(25), [sf, sh] = peak(95);
  assert.ok(wh + 30 < sh && wf > sf, `weak ${wf}@${wh} vs strong ${sf}@${sh}`);
});
t('punch accents: strong punches (colour, echoes, dissolve) and bar-full only; never after a weak punch', 'an accent that fires but lands on the wrong LED (counts sparks, not their place)', () => {
  const sparks = (power, strong) => Math.max(...punchFrames('classic', power, strong, 50).map(isolated));
  assert.equal(sparks(30, false), 0); assert.equal(sparks(70, false), 0);
  assert.ok(sparks(90, true) >= 3, 'strong: the dissolve');
  // a flash (impact or echo) takes over the whole strip in one colour: count those runs (the rise, a column from LED 0, also
  // lifts the lower part, so lower-part peaks do not count flashes)
  // block echoes (led.echo_fade_ms 0): the default fading echoes are a layer over the rise, not whole-strip frames
  const flashes = (strong) => { let n = 0, was = false; for (const f of punchFrames('classic', strong ? 95 : 40, strong, 100, (rr) => rr.set_echo_style(1, 0))) { const on = wholeStrip(f) && mean(f) > 0.05; n += on && !was; was = on; } return n; };
  assert.equal(flashes(false), 1); const e = flashes(true); assert.ok(e >= 3 && e <= 5, `strong flash + echoes: ${e}`);
  const fr = punchFrames('classic', 30, false, 40, (rr) => rr.burst(1)).map(mean);
  const first = FLASH + fr.slice(FLASH).findIndex((m) => m > 0.5); assert.ok(first >= FLASH, // frames 0..FLASH-1: the 130 ms flash, the whole strip
     `bar-full explosion after the rise started: frame ${first}`);
});
t('festive ramp (Yarden 5.12): power 30 plain, 55 one echo and a few sparks, 70 two echoes and more, 80+ the strong look exactly as before', 'a ramp whose counts are right but whose colour blend reads ugly on the real strip (counts and hue distance only, no camera)', () => {
  const c = defaults();
  assert.equal(c.festive_from_power, 40, 'default');
  // the sim's dispatch (brainleds.js punch): festive below the strong tier, the strong accent from it
  const sim = (preset, power, frames = 60) => {
    const sc = scorePunch(c, power, 1);
    const r = fight(preset, [1, 1, 0, 1, 0]); run(r, 20);
    r.set_echo_style(1, 0); // block echoes, so each echo is a whole-strip frame to count (the default fades as a layer)
    return run(r, frames, (k, rr) => {
      if (k) return;
      if (!sc.strong && sc.festive > 0) rr.punch_festive(sc.intensity, sc.festive, false, 1); else rr.punch_scored(sc.intensity, false, false, 1);
      if (sc.strong) rr.accent('strong', sc.intensity, 1);
    });
  };
  const sparks = (fr) => Math.max(...fr.map(isolated));
  // a flash (impact or echo) is a run of whole-strip one-colour frames; the rise is a column from LED 0 since 6.12 and lifts the
  // low part too, so low-part peaks no longer count flashes
  const flashes = (fr) => { let n = 0, was = false; for (const f of fr.slice(0, 26)) { const on = wholeStrip(f) && mean(f) > 0.05; n += on && !was; was = on; } return n; };
  for (const preset of ['classic', ...PRESETS]) {
    const [f30, f55, f70, f80] = [30, 55, 70, 80].map((p) => sim(preset, p));
    assert.equal(sparks(f30), 0, `${preset} 30: no sparks`); assert.equal(flashes(f30), 1, `${preset} 30: one flash, no echo`);
    assert.equal(flashes(f55), 2, `${preset} 55: the flash and one echo`);
    assert.ok(sparks(f55) >= 1 && sparks(f55) <= 4, `${preset} 55: a few sparks (${sparks(f55)})`);
    assert.equal(flashes(f70), 3, `${preset} 70: two echoes`);
    assert.ok(sparks(f70) > sparks(f55), `${preset} 70: more sparks than 55 (${sparks(f70)} vs ${sparks(f55)})`);
    assert.ok(flashes(f80) >= 4 && sparks(f80) >= sparks(f70), `${preset} 80: the strong look (${flashes(f80)} flashes, ${sparks(f80)} sparks)`);
  }
  // power 30 = the plain punch, byte for byte; the timing bonus never makes a punch more festive
  const plain = (() => { const r = fight('classic', [1, 1, 0, 1, 0]); run(r, 20); return run(r, 60, (k, rr) => { if (!k) rr.punch_scored(scorePunch(c, 30, 1).intensity, false, false, 1); }); })();
  assert.deepEqual(sim('classic', 30).map((f) => Array.from(f)), plain.map((f) => Array.from(f)));
  assert.equal(scorePunch(c, 55, 1.5).festive, scorePunch(c, 55, 1).festive);
  // the rise colour moves toward the strong colour with power (classic: amber base, magenta strong)
  const riseHue = (fr) => { const f = fr[12]; const top = topRun(f); return hue(led(f, Math.max(0, top - 2))); };
  const [h30, h55, h70, h80] = [30, 55, 70, 80].map((p) => riseHue(sim('classic', p)));
  assert.ok(hdist(h55, h30) > 2 && hdist(h70, h80) < hdist(h55, h80) && hdist(h55, h80) < hdist(h30, h80), `hues 30 ${h30} 55 ${h55} 70 ${h70} 80 ${h80}`);
  // the start is a tunable: from 60, a 55 punch is plain again
  assert.equal(scorePunch({ ...c, festive_from_power: 60 }, 55, 1).festive, 0);
  assert.equal(scorePunch({ ...c, festive_from_power: 90 }, 70, 1).festive, 0, 'a start above the strong power: no ramp');
});
t('punch: a second punch 150 ms later interrupts the first: one front, a fresh flash, no snap to the bottom', 'interrupts across strips of a multi-strip layout (one strip here)', () => {
  const r = fight('classic', [1, 1, 0, 1, 0]); run(r, 20);
  const fr = run(r, 30, (k, rr) => { if (k === 0 || k === 9) rr.punch_scored(60, false, false, 1); }); // 9 frames at 60 fps = 150 ms
  assert.ok(lowMean(fr[9]) > lowMean(fr[8]) + 0.1, 'flash at 150 ms');
  assert.ok(topRun(fr[11]) >= topRun(fr[8]) - 10, 'continues from the lit height');
  for (let k = 16; k < 22; k++) assert.equal(lit(fr[k]).filter((on, i, a) => on && !a[i - 1]).length, 1, `one front at frame ${k}`);
});

// ---- 3. timing multiplier: moderate, below the strong tier ----
t('timing: up to x1.5 for a punch landing as the segment ends, never lifting a weak punch to strong', 'the timing window drifting in real time (the clock is the sim clock)', () => {
  const c = defaults();
  assert.equal(c.timing_max_mult, 1.5);
  assert.ok(Math.abs(timingMultiplier(c, 1.0) - 1.5) < 1e-9, 'dead on the fall time');
  assert.equal(timingMultiplier(c, 0.5), 1, 'outside the window');
  assert.ok(timingMultiplier(c, 1.1) > 1 && timingMultiplier(c, 1.1) < 1.5, 'graded inside it');
  const weak = scorePunch(c, c.strong_punch_power - 1, 1.5), plain = scorePunch(c, c.strong_punch_power - 1, 1);
  assert.equal(weak.strong, false);
  assert.ok(weak.points <= punchPoints(c, c.strong_punch_power - 0.01) + 1e-6, 'capped at the points of the strongest non-strong punch');
  assert.ok(scorePunch(c, 50, 1.5).points > scorePunch(c, 50, 1).points, 'a mid punch does gain');
  assert.equal(scorePunch(c, c.strong_punch_power, 1).strong, true);
  // end to end in the sim: punches one fall time apart are flagged timed
  const { sm, bus, events, advance } = simRig(); sm.transition(S.Fight);
  bus.publish({ type: 'PunchDetected', power: 60 }); advance(1.0); bus.publish({ type: 'PunchDetected', power: 60 });
  const sc = events.filter((e) => e.type === 'PunchScored');
  assert.ok(Math.abs(sc[1].timing - 1.5) < 1e-9); assert.equal(sc[1].strong, false); assert.ok(sc[0].timing === 1);
});

// ---- 4. 30 s inactivity (Yarden 10.12; was 12 s) ----
t('inactivity: FIGHT ends at 30 s without a punch (not at 29), COOLDOWN follows', 'an end reason reported wrongly in the UI (the reason is checked, not the banner)', () => {
  const { sm, arena, advance } = simRig(); sm.transition(S.Fight);
  assert.equal(defaults().fight_inactivity_timeout_sec, 30);
  advance(29); assert.equal(sm.currentState, S.Fight, 'still fighting at 29 s');
  advance(1.1); assert.equal(sm.currentState, S.Cooldown, 'over at 30 s');
  assert.equal(arena.lastEndReason, 'InactivityTimeout');
});

// ---- 5. COOLDOWN: strip fades monotonically, arena at IDLE at 30 s ----
t('COOLDOWN: strip brightness only falls over 30 s; the arena is IDLE at 30 s and not before', 'the music fade (audio is not rendered in node: test/cooldown_fade.mjs checks its curve)', () => {
  const { sm, arena, advance } = simRig(); sm.transition(S.Fight); sm.transition(S.Cooldown);
  assert.equal(defaults().cooldown_duration_sec, 30);
  advance(29); assert.equal(sm.currentState, S.Cooldown); assert.ok(arena.getStateInfo().cooldownRemainingSec > 0.5);
  advance(1.01); assert.equal(sm.currentState, S.Idle);
  for (const p of ['classic', ...PRESETS]) {
    const cr = new wasm.CooldownRenderer(1, N, p);
    const b = Array.from({ length: 31 }, (_, i) => mean(cr.render(i / 30)));
    for (let i = 1; i < b.length; i++) assert.ok(b[i] <= b[i - 1] + 1e-9, `${p} brighter at ${i}s`);
    assert.ok(b[0] > 0.02 && b.at(-1) < b[0] * 0.05, `${p}: starts lit and ends dark (${b[0]} -> ${b.at(-1)})`);
  }
});

// ---- 6. energy curve ----
t('energy curve: the first quarter fills faster than the last; a normal shout fills in about 19.9 s', 'a curve that is right for shouts but applied to punches too (the FIGHT bar is not covered here)', () => {
  const c = defaults();
  const timeTo = (db, level) => { const b = new Bars(); let tt = 0; while (b.shout < level * c.shout_bar_size && tt < 60) { b.addShout(c, shoutPoints(c, 0.01, db)); tt += 0.01; } return tt; };
  const q1 = timeTo(30, 0.25), q4 = timeTo(30, 1) - timeTo(30, 0.75);
  assert.ok(q1 < q4, `first quarter ${q1.toFixed(2)} s vs last ${q4.toFixed(2)} s`);
  const full30 = timeTo(30, 1), full65 = timeTo(65, 1);
  assert.ok(full30 > 19.0 && full30 < 20.8, `average shout fills in ${full30.toFixed(2)} s (the top 10 % at 7.5x the cost, 6.12)`);
  const pct = (db, secs) => { const b = new Bars(); for (let tt = 0; tt < secs - 1e-9; tt += 0.01) b.addShout(c, shoutPoints(c, 0.01, db)); return Math.round(100 * b.shout / c.shout_bar_size); };
  console.log(`      fill: 30 dB ${full30.toFixed(2)} s, 65 dB ${full65.toFixed(2)} s; % at 2.5/5/7.5 s: 30 dB ${[2.5, 5, 7.5].map((s) => pct(30, s))}, 65 dB ${[2.5, 5, 7.5].map((s) => pct(65, s))}; quarter 1 ${q1.toFixed(2)} s, quarter 4 ${q4.toFixed(2)} s`);
  // drain stays linear
  const b = new Bars(); b.shout = 600; b.quietSec = 5; b.decayShout(c, 0.5); assert.equal(b.shout, 500);
});

// ---- 7. WARMING look ----
t('WARMING fill: a new hue per session, saturated at 50 %, near-white and brighter at 100 %', 'a hue that is distinct but ugly (no human judgement of the palette)', () => {
  const frame = (seed, pct, preset) => {
    const r = wasm.LedRenderer.with_look(1, N, 'shout', preset, false); r.set_shout_fill(-1, seed, 0.65, 1); r.energy(pct * 10, 1000);
    let f; for (let k = 0; k < 120; k++) f = r.render(DT); return { f, hue: r.shout_fill_hue() };
  };
  for (const p of PRESETS) {
    const a = frame(0, 50, p), b = frame(3, 50, p);
    assert.ok(hdist(a.hue, b.hue) > 25, `${p}: two sessions, hues ${a.hue} and ${b.hue}`);
    const fill = led(a.f, 10), full = frame(0, 100, p);
    assert.ok(sat(fill) > 0.4, `${p}: saturated at 50 % (${fill})`);
    const top = led(full.f, 10);
    assert.ok(mean(full.f) > mean(a.f) && sat(top) < sat(fill) * 0.6, `${p}: brighter and whiter at 100 % (${top} vs ${fill})`);
  }
  // the idle breath (red, hue 0) and the old purple are never a fill hue
  for (let seed = 0; seed < 24; seed += 1) {
    const q = wasm.LedRenderer.with_look(1, N, 'shout', PRESETS[0], false); q.set_shout_fill(-1, seed, 0.65, 1); q.energy(500, 1000); q.render(DT);
    assert.ok(hdist(q.shout_fill_hue(), 0) > 25 && hdist(q.shout_fill_hue(), 285) > 30, `seed ${seed}: hue ${q.shout_fill_hue()}`);
  }
  // fixed hue honoured
  const r = wasm.LedRenderer.with_look(1, N, 'shout', PRESETS[0], false); r.set_shout_fill(140, 5, 0.65, 1); r.energy(500, 1000); r.render(DT);
  assert.ok(hdist(r.shout_fill_hue(), 140) < 1);
});

// ---- 7b. the whitening curve (Yarden 5.12: "whitens near 70-80%+, ending bright white") ----
t('WARMING whitening with the shipped defaults: visibly paler from 70 %, min/max >= 0.35 at 80 %, >= 0.9 at 100 %', 'a ramp that is right for the default hue/preset but not another (every preset and several sessions are checked, but not every fixed hue)', () => {
  const c = defaults();
  const whiteness = (preset, seed, pct) => {
    const r = wasm.LedRenderer.with_look(1, N, 'shout', preset, false); r.set_shout_fill(-1, seed, c.shout_white_point, c.shout_white_exp); r.energy(pct * 10, 1000);
    let f; for (let k = 0; k < 120; k++) f = r.render(DT);
    const [R, G, B] = led(f, 10); return Math.min(R, G, B) / Math.max(R, G, B, 1);
  };
  const rows = [];
  for (const p of PRESETS) for (const seed of [0, 1, 2, 3, 4]) {
    const w = [50, 70, 80, 90, 100].map((pct) => whiteness(p, seed, pct));
    rows.push(w.map((x) => x.toFixed(2)).join(' '));
    // 0.32, was 0.30: Yarden's SHOUT look (whiten 0.42, 32d92fb) gives retro_arcade/3 0.301 at 50 %, still plainly colour
    // next to 0.9 at 100 %; the bound only has to tell 'colour' from 'whitening already'
    assert.ok(w[0] < 0.32, `${p}/${seed}: 50 % is still colour (${w[0]})`);
    assert.ok(w[1] > w[0] + 0.08, `${p}/${seed}: visibly paler already at 70 % (${w[0]} -> ${w[1]})`);
    assert.ok(w[2] >= 0.35, `${p}/${seed}: 80 % ratio ${w[2]} >= 0.35`);
    assert.ok(w[1] < w[2] && w[2] < w[3] && w[3] < w[4], `${p}/${seed}: monotone ${w}`);
    assert.ok(w[4] >= 0.9, `${p}/${seed}: 100 % ratio ${w[4]} >= 0.9`);
  }
  console.log('      min/max at 50/70/80/90/100 % (preset x seed):\n        ' + rows.join('\n        '));
});

// ---- 8. FIGHT strip is dark between punches ----
t('FIGHT with beat, drums and the background look off: every LED dark until a punch', 'a dim glow below the threshold (the cut-off is 4/255)', () => {
  for (const p of ['classic', ...PRESETS]) {
    const r = fight(p, [1, 1, 1, 1, 0]);
    const fr = run(r, 120);
    assert.ok(fr.every((f) => Math.max(...f) <= 4), `${p}: not dark`);
    const lit = run(r, 20, (k, rr) => { if (k === 0) rr.punch_scored(50, false, false, 1); });
    assert.ok(Math.max(...lit.map((f) => Math.max(...f))) > 100, `${p}: a punch lights it`);
  }
});

// ---- 9. talk fill ----
function talkRig(db, secs, tweak = () => {}) {
  const c = defaults(); tweak(c);
  const bus = new EventBus(); let now = 0;
  const sm = new StateMachine(bus, () => now);
  const arena = new ArenaManager(c, sm, bus, () => now, { resetInactivityOnFight: true, rearmPresence: true });
  arena.start(); sm.transition(S.Idle); sm.transition(S.Warming);
  const step = (db2, dt = 1 / 62) => { now += dt; arena.handleTalk(0.4, db2, dt); arena.tick(now); };
  for (let k = 0; k < Math.round(secs * 62); k++) step(db);
  return { arena, bus, sm, step, c, get now() { return now; } };
}
t('talk fill: 28 dB for 6 s lands above 5 % and never past 15 %; 15 dB does nothing; shouts go on past the cap', 'ShoutLevel dropping out in real hardware (the stream is ideal here; the brain test sends it at 31 Hz)', () => {
  const pct = (r) => 100 * r.arena.bars.shout / r.c.shout_bar_size;
  const r = talkRig(28, 6); assert.ok(pct(r) > 5 && pct(r) <= 15, `after 6 s ${pct(r)}`);
  let hi = 0; for (let k = 0; k < 10 * 62; k++) { r.step(28); hi = Math.max(hi, pct(r)); }
  assert.ok(hi <= 15.0001 && pct(r) > 13, `held at the cap: max ${hi}, now ${pct(r)}`);
  assert.equal(pct(talkRig(15, 6)), 0, '15 dB');
  r.bus.publish({ type: 'ShoutDetected', intensity: 1, duration_sec: 1, level_db: -20, db_above_floor: 40 });
  assert.ok(pct(r) > 20, `a 40 dB shout past the cap: ${pct(r)}`);
  console.log(`      fill % after 3 s: ${[25, 30, 34].map((d) => `${d} dB ${pct(talkRig(d, 3)).toFixed(1)}`).join(', ')}`);
  // talk resets the drain grace: quiet after talk waits 0.7 s, then drains
  const q = talkRig(28, 3); const v = pct(q); for (let k = 0; k < 20; k++) q.step(0); assert.ok(pct(q) >= v - 0.1, 'grace holds right after talk');
  assert.equal(talkPoints(defaults(), 1, 19.9), 0);
});

// ---- 10. drain: only in silence, 0.7 s grace, then full to empty in 5 s (verifier, 5.12) ----
t('drain: a full SHOUT bar holds 0.7 s after the last shout, then empties in 5 s (WARMING, 100 ms decay ticks)', 'a drain that also runs during a long shout detection (only the time after the last ShoutDetected is simulated)', () => {
  const { sm, arena, bus, advance, c } = (() => { const r = simRig(); return { ...r, c: defaults() }; })();
  assert.equal(sm.currentState, S.Warming);
  arena.bars.shout = c.shout_bar_size - 1; // one point short of FIGHT
  bus.publish({ type: 'ShoutDetected', intensity: 0.01, duration_sec: 0.0001, level_db: -30, db_above_floor: 30 }); // resets the grace, adds ~0
  const full = arena.bars.shout; let tStart = null, tEmpty = null;
  for (let k = 1; k <= 80; k++) { advance(0.1); if (tStart == null && arena.bars.shout < full - 1e-6) tStart = k / 10; if (tEmpty == null && arena.bars.shout <= 0) tEmpty = k / 10; }
  console.log(`      drain: starts ${tStart?.toFixed(1)} s after the last shout, empty at ${tEmpty?.toFixed(1)} s (spec 0.7 + 5.0)`);
  assert.ok(tStart >= 0.7 && tStart <= 0.85, `drain starts at ${tStart}`);
  assert.ok(tEmpty >= 5.6 && tEmpty <= 5.85, `empty at ${tEmpty}`);
  // a shout during the drain stops it again for the grace
  arena.bars.shout = 500; bus.publish({ type: 'ShoutDetected', intensity: 0.01, duration_sec: 0.0001, level_db: -30, db_above_floor: 30 });
  const v = arena.bars.shout; advance(0.6); assert.ok(arena.bars.shout >= v - 1e-6, 'no drain inside the grace after a shout');
});

// ---- 11. talk at 25/30/34 dB never passes 15 % however long it lasts (verifier, 5.12) ----
t('talk fill: 25, 30 and 34 dB of talk for 30 s all stop at 15 % (35 dB measured too)', 'talk loud enough to be detected as a shout (that goes through ShoutDetected, not handleTalk)', () => {
  const rows = [25, 30, 34, 35].map((db) => {
    const r = talkRig(db, 0); let hi = 0, tCap = null;
    for (let k = 1; k <= 30 * 62; k++) { r.step(db); const p = 100 * r.arena.bars.shout / r.c.shout_bar_size; hi = Math.max(hi, p); if (tCap == null && p >= 14.99) tCap = k / 62; }
    assert.ok(hi <= 15 + 1e-6, `${db} dB: max ${hi}`);
    return `${db} dB cap ${hi.toFixed(1)} % at ${tCap?.toFixed(1)} s`;
  });
  console.log(`      talk: ${rows.join(', ')}`);
});

// ---- 12. the fight lasts 180 s when the player keeps punching (verifier, 5.12) ----
t('fight length: a FIGHT with a punch every 5 s ends at 180 s (TimeElapsed), not before', 'the song ending first (the music is not simulated here; the brain ends at the earlier of the two)', () => {
  const { sm, arena, bus, advance } = simRig(); sm.transition(S.Fight);
  for (let s = 0; s < 179; s += 5) { bus.publish({ type: 'PunchDetected', power: 30 }); advance(Math.min(5, 179 - s)); }
  assert.equal(sm.currentState, S.Fight, 'still fighting at 179 s');
  bus.publish({ type: 'PunchDetected', power: 30 }); advance(1.1);
  assert.equal(sm.currentState, S.Cooldown); assert.equal(arena.lastEndReason, 'TimeElapsed');
});

function simRig() {
  let now = 0; const c = defaults();
  const bus = new EventBus(), events = [];
  const sm = new StateMachine(bus, () => now);
  const arena = new ArenaManager(c, sm, bus, () => now, { resetInactivityOnFight: true, rearmPresence: true });
  arena.start(); bus.subscribe((e) => events.push(e)); sm.transition(S.Idle); sm.transition(S.Warming);
  return { bus, sm, arena, events, advance: (s) => { const end = now + s; while (now < end - 1e-9) { now = Math.min(now + 0.1, end); arena.tick(now); } } };
}
console.log(`\n${passed} fight-stage checks passed`);
