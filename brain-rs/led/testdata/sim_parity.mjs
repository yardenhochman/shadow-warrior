// Frame-level parity between the simulator's FIGHT engine and the brain (the 5.12 port, docs/GAME.md "Fight").
// Runs one event script the way the simulator's BrainLeds feeds the wasm renderer (simulator/web/js/brainleds.js punch(),
// fightBarFull(), shout(), cooldownFrame(); scoring from simulator/web/js/scoring.js) and records the frames of the key
// moments. src/services/wled_manager/sim_parity.rs runs the same script through the brain's realtime Scene (bus events,
// roles, scoring.rs) and compares: flash brightness, rise peak, echoes, explosion timing, cooldown colour, SHOUT fill at 10 s.
//
//   node brain-rs/led/testdata/sim_parity.mjs > brain-rs/led/testdata/sim_parity.json
//
// Reads the simulator's committed wasm build (simulator/web/js/led-wasm), so a renderer change needs `just wasm` first.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import * as wasm from '../../../simulator/web/js/led-wasm/shadow_warrior_led_wasm.js';
import { scorePunch, shoutPoints, Bars } from '../../../simulator/web/js/scoring.js';

const here = fileURLToPath(new URL('.', import.meta.url));
wasm.initSync({ module: readFileSync(here + '../../../simulator/web/js/led-wasm/shadow_warrior_led_wasm_bg.wasm') });

// the brain's `arena:` defaults (brain-rs/src/config.rs), the keys scoring.js reads
const cfg = {
  energy_bar_size: 1000, energy_decay_per_sec: 200, shout_drain_grace_sec: 0.7, energy_curve: 0.35, talk_fill_min_db: 20,
  talk_points_per_sec: 20, talk_fill_cap: 0.15, shout_points_per_sec: 100, shout_strong_max_mult: 2, shout_strong_ref_db: 30,
  shout_strong_full_db: 65, punch_points: 1000 / 30, punch_strong_max_mult: 5, punch_ref_power: 20, strong_punch_power: 75,
  timing_fall_sec: 1, timing_window_sec: 0.2, timing_max_mult: 1.5, festive_from_power: 40,
};
const DT = 1 / 35, N = 180, FRAMES = 300;
// frame -> events: punch power, bar full, shout intensity
const SCRIPT = {
  20: { punch: 25 },
  70: { punch: 60 }, 76: { punch: 60 }, // a festive combo (power 60, festivity 0.57): the second interrupts the first
  140: { punch: 90, barfull: true },    // a strong punch that fills the bar
  230: { shout: 0.8 },
};

function fight() {
  const r = new wasm.LedRenderer(1, N, 'fight', 'classic');
  // BrainLeds.pushFx with the Controls defaults: flash, strong, timing on, FIGHT background look off; led.strong_echoes 3,
  // led.punch_flash_ms 130, led.echo_zone 100, led.echo_fade_ms 120
  r.set_fx_levels(1, 1, 1, 1, 0);
  r.set_fight_fx(3, false, 130);
  r.set_echo_style(1, 120);
  const frames = [];
  for (let f = 0; f < FRAMES; f++) {
    const e = SCRIPT[f];
    if (e?.punch != null) { // BrainLeds.punch(power, scored)
      const sc = scorePunch(cfg, e.punch, 1);
      // below the strong tier a medium punch is festive (BrainLeds.punch, Yarden 5.12)
      if (!sc.strong && sc.festive > 0) r.punch_festive(sc.intensity, sc.festive, sc.timing > 1, cfg.timing_fall_sec);
      else r.punch_scored(sc.intensity, false, sc.timing > 1, cfg.timing_fall_sec);
      if (sc.strong) r.accent('strong', sc.intensity, 1); // the strong role's default accent
    }
    if (e?.barfull) r.accent('explosion', 90, 1); // BrainLeds.fightBarFull: the bar-full role's default accent
    if (e?.shout != null) r.shout(e.shout);
    frames.push(Array.from(r.render(DT)));
  }
  r.free();
  return frames;
}

// COOLDOWN: CooldownRenderer (led.cooldown_light 1: the yellow drain) at the brain's frames 0, 525 and 1050 of a 30 s cooldown
// (the brain draws frame k after (k + 1) * DT seconds; the sim gets the same progress and elapsed time)
function cooldown() {
  const c = new wasm.CooldownRenderer(1, N, 'classic');
  const out = [0, 525, 1050].map((k) => { const t = (k + 1) * DT; return Array.from(c.render(Math.min(1, t / 30), t)); });
  c.free();
  return out;
}

// SHOUT: the bar after 10 s of normal shouting (30 dB over the floor, 0.1 s detections), and the strip at that fill
function shout() {
  const bars = new Bars();
  let fullAt = null, at10 = 0;
  for (let i = 1; i <= 120; i++) {
    const u = bars.addShout(cfg, shoutPoints(cfg, 0.1, 30));
    if (u.filled && fullAt == null) fullAt = i / 10;
    if (i === 100) at10 = u.value;
  }
  const r = new wasm.LedRenderer(1, N, 'shout', 'classic');
  r.set_shout_fill(-1, 0, 0.65, 1); // led.shout_fill_hue -1, session seed 0 (the brain's test seed), white point 0.65, exp 1
  r.energy(at10, 1000);
  let frame;
  for (let k = 0; k < 10; k++) frame = Array.from(r.render(DT));
  r.free();
  return { full_at: fullAt, at10, frame };
}

const fr = fight();
const keep = {};
for (let f = 0; f < FRAMES; f++) keep[f] = fr[f];
process.stdout.write(JSON.stringify({ dt: DT, n: N, frames: FRAMES, script: SCRIPT, fight: keep, cooldown: cooldown(), shout: shout() }) + '\n');
