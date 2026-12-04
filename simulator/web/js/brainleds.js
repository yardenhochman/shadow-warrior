// The brain's own LED renderer in the page: SHOUT (WARMING) and FIGHT frames come from the
// brain-rs `led` crate compiled to WebAssembly (js/led-wasm, built by `just wasm` in brain-rs/),
// so a sim frame is the brain's frame for the same inputs (simulator/web/test/led_parity.mjs).
// This file only feeds it what the brain's realtime loop feeds it (wled_manager::Scene):
//   EnergyChanged -> energy (the SHOUT bar in SHOUT, the FIGHT bar in FIGHT)
//   ShoutDetected -> shout(intensity)
//   ShoutLevel    -> shout_level (the live meter, services/shout_meter.rs, ported below)
//   PunchScored   -> punch(intensity) (services/scoring.rs, ported below)
//   FightBarFull  -> the next preset (PresetPicker: random, never the same twice in a row)
//   config led.heavy_signatures -> set_heavy_signatures (tunable heavy_signatures, off by default)
// The sim's game logic is the older JS port (no FIGHT bar, no scoring), so the scoring numbers the
// LEDs need are mirrored here from the brain's config defaults (BRAIN_DEFAULTS; a brain test,
// architecture_tests::sim_led_defaults_match_the_brain, keeps them equal).
import init, { LedRenderer, PresetPicker, preset_names, preset_label } from './led-wasm/shadow_warrior_led_wasm.js';
import { ArenaState } from './state_machine.js';
import { FRAME_SECS } from './audio_frontend.js';
import { BeatLayer } from './beatlayer.js';
import { ReactionMask, scaleColumns } from './controls.js';

/** Brain config defaults the LED inputs depend on (brain-rs/src/config.rs). */
export const BRAIN_DEFAULTS = {
  'arena.energy_bar_size': 1000,
  'arena.shout_points_per_sec': 100,
  'arena.shout_strong_ref_db': 30,
  'arena.shout_strong_full_db': 65,
  'arena.shout_strong_max_mult': 2,
  'arena.punch_points': 33.333332,
  'arena.punch_ref_power': 20,
  'arena.punch_strong_max_mult': 5,
  'audio.shout_meter_lo_db': 45,
  'audio.shout_meter_hi_db': 65,
  'audio.shout_meter_attack_ms': 50,
  'audio.shout_meter_shout_lo_db': 13,
  'audio.shout_meter_shout_hi_db': 50,
  'audio.shout_meter_shout_attack_ms': 30,
  'audio.shout_meter_release_ms': 200,
  'audio.shout_playback_margin_db': 8,
};
const D = (k) => BRAIN_DEFAULTS[k];
/** The brain's test and filmstrip layout: 5 columns of one 180-LED strip (docs/LEDS.md: 4-5 columns). */
export const BRAIN_COLUMNS = 5;

let wasmError = null;
try { await init(); } catch (e) { wasmError = e; console.error('LED wasm renderer did not load', e); }
/** Why the brain renderer is unavailable (null when it loaded). */
export const brainLedError = () => wasmError;
export const PRESET_NAMES = wasmError ? [] : preset_names();
export const presetLabel = (p) => (p === 'classic' ? 'Classic (no preset)' : wasmError ? p : preset_label(p));

const clamp = (x, a, b) => Math.min(Math.max(x, a), b);
// services/scoring.rs
const shoutModifier = (db) => 1 + clamp((db - D('arena.shout_strong_ref_db')) / Math.max(0.01, D('arena.shout_strong_full_db') - D('arena.shout_strong_ref_db')), 0, 1) * (Math.max(1, D('arena.shout_strong_max_mult')) - 1);
const shoutPoints = (dur, db) => (dur > 0 ? D('arena.shout_points_per_sec') * dur * shoutModifier(db) : 0);
const punchPoints = (power) => D('arena.punch_points') * clamp(power / D('arena.punch_ref_power'), 1, Math.max(1, D('arena.punch_strong_max_mult')));
const pulseIntensity = (points) => clamp(points / (D('arena.punch_points') * Math.max(1, D('arena.punch_strong_max_mult'))) * 100, 0, 100);

const MODE = { [ArenaState.Warming]: 'shout', [ArenaState.Fight]: 'fight' };

export class BrainLeds {
  constructor() {
    this.columns = BRAIN_COLUMNS;
    this.picker = wasmError ? null : new PresetPicker(PRESET_NAMES, PRESET_NAMES, (Math.random() * 2 ** 32) >>> 0);
    this.signatures = false; // brain config led.heavy_signatures (tunable heavy_signatures): heavies draw the six signatures
    this.pin = null;       // sim convenience: show this preset (or 'classic') every time instead of the brain's random pick
    this.r = null;         // LedRenderer of the current mode
    this.mode = null;
    this.fightBar = 0; this.fills = 0;
    this.meter = 0; this.meterFrames = 0; this.meterIndex = null;
    this.history = [];     // preset changes, newest first
    this.lastLevel = 0;
    // Beat dance prototype (card 930): drawn over the brain frame in FIGHT while music plays.
    this.beat = new BeatLayer(); this.beatOn = true; this.beatGrids = {}; this.beatFile = null;
    // Controls panel layers (controls.js); all on = today's frames, byte for byte.
    this.gate = { shout: true, meter: true, punch: true, background: true };
    this.mask = new ReactionMask();
    this.music = () => null; // -> { file, t } of the playing track, or null (set by main.js)
    loadBeats().then((g) => { this.beatGrids = g; });
  }

  get preset() { return this.r ? this.r.preset() : null; }

  log(what) {
    this.history.unshift({ at: performance.now() / 1000, mode: this.mode, preset: this.preset, what });
    if (this.history.length > 8) this.history.length = 8;
  }

  /** The arena entered `state`: SHOUT / FIGHT pick a preset (brain rules) and start a fresh scene. */
  enter(state, leds) {
    this.r?.free(); this.r = null;
    this.mode = MODE[state] || null;
    if (!this.mode || !this.picker) return;
    let p = this.picker.change(this.mode);
    if (this.pin) { if (this.pin !== 'classic') this.picker.force(this.mode, this.pin); p = this.pin; }
    this.r = new LedRenderer(this.columns, leds, this.mode, p);
    if (this.signatures) this.r.set_heavy_signatures(true);
    this.fightBar = 0; this.fills = 0; this.meter = 0;
    this.log(this.pin ? 'pinned' : 'random pick on entry');
  }

  /** `led.heavy_signatures`: heavy punches draw the brain's six signatures (cuts in now in FIGHT). */
  setSignatures(on) {
    if (on === this.signatures) return;
    this.signatures = on; this.r?.set_heavy_signatures(on);
    if (this.r) this.log(`heavy signatures ${on ? 'on' : 'off'}`);
  }

  /** Pin a preset ('random' = the brain's rules); cuts to it now when SHOUT / FIGHT is showing. */
  setPin(p) {
    this.pin = p === 'random' ? null : p;
    if (!this.r || !this.pin) return;
    if (this.pin !== 'classic') this.picker.force(this.mode, this.pin);
    this.r.set_preset(this.pin); this.log('pinned');
  }

  /** The FIGHT bar filled (or "Next preset"): cut to another random preset, as the brain does. */
  next(why = 'next preset') {
    if (!this.r) return;
    this.r.set_preset(this.picker.change(this.mode)); this.log(why);
  }

  /** `ShoutDetected` (sim detector event). In FIGHT a shout also fills the FIGHT bar. */
  shout(d) {
    if (!this.r) return;
    if (this.gate.shout) { this.r.shout(d.intensity); this.mask.poke(performance.now() / 1000); }
    if (this.mode === 'fight') this.addFight(shoutPoints(d.duration_sec ?? 0, d.db_above_floor ?? 30));
  }

  /** A punch that counts (FIGHT): `PunchScored` to the LEDs and points to the FIGHT bar. */
  punch(power) {
    if (!this.r || this.mode !== 'fight') return;
    const pts = punchPoints(power);
    if (this.gate.punch) { this.r.punch(pulseIntensity(pts)); this.mask.poke(performance.now() / 1000); }
    this.beat.punch(power);
    this.addFight(pts);
  }

  addFight(points) {
    const size = Math.max(1, D('arena.energy_bar_size'));
    if (points > 0) this.fightBar += points;
    if (this.fightBar + 0.01 >= size) {
      this.fightBar = 0; this.fills++;
      if (!this.pin) this.next(`FIGHT bar full (#${this.fills})`);
    }
  }

  /** One front-end frame (16 ms): the brain's shout meter (gate off by default) -> `ShoutLevel` every 2nd frame. */
  meterFrame(f, state, playbackActive) {
    const mode = MODE[state];
    const [lo0, hi, att] = mode === 'shout'
      ? [D('audio.shout_meter_shout_lo_db'), D('audio.shout_meter_shout_hi_db'), D('audio.shout_meter_shout_attack_ms')]
      : [D('audio.shout_meter_lo_db'), D('audio.shout_meter_hi_db'), D('audio.shout_meter_attack_ms')];
    const frames = this.meterIndex != null && f.index > this.meterIndex ? Math.min(f.index - this.meterIndex, 8) : 1;
    this.meterIndex = f.index;
    const lo = lo0 + (playbackActive ? D('audio.shout_playback_margin_db') : 0);
    const raw = mode ? clamp((f.db_above_floor - lo) / Math.max(1, hi - lo0), 0, 1) || 0 : 0;
    if (!mode) this.meter = 0;
    else if (raw >= this.meter) this.meter = att / 1000 <= FRAME_SECS * 0.5 ? raw : this.meter + (raw - this.meter) * (1 - Math.exp(-frames * FRAME_SECS / (att / 1000)));
    else this.meter = Math.max(this.meter * Math.exp(-frames * FRAME_SECS / Math.max(D('audio.shout_meter_release_ms') / 1000, FRAME_SECS)), raw);
    if (this.meter < 0.005) this.meter = 0;
    if (this.gate.meter && this.meter > 0.05) this.mask.poke(performance.now() / 1000);
    if (this.r && ++this.meterFrames % 2 === 0) this.r.shout_level(this.gate.meter ? this.meter : 0);
  }

  /**
   * Render one frame into `rig.cols` (the brain's frame, bytes / 255). `energy` / `maxEnergy` is
   * the sim's SHOUT bar; in FIGHT the brain shows its FIGHT bar instead.
   */
  render(dt, rig, energy, maxEnergy) {
    if (!this.r) return false;
    if (this.mode === 'fight') this.r.energy(this.fightBar, D('arena.energy_bar_size'));
    else this.r.energy(energy, maxEnergy);
    const frame = this.r.render(Math.min(Math.max(dt, 0), 0.25)); // the brain caps dt at 0.25 s
    const n = rig.n, k = Math.min(this.columns, rig.cols.length);
    let sum = 0;
    for (let c = 0; c < k; c++) {
      const a = rig.cols[c], off = c * n * 3;
      for (let j = 0; j < n * 3; j++) { a[j] = frame[off + j] / 255; sum += frame[off + j]; }
    }
    if (!this.gate.background) scaleColumns(rig.cols.slice(0, k), this.mask.factor(performance.now() / 1000));
    this.lastLevel = sum / (255 * k * n * 3);
    if (this.mode === 'fight' && this.beatOn) {
      const m = this.music();
      const file = m ? m.file : null;
      if (file !== this.beatFile) { this.beatFile = file; this.beat.setTrack(file ? this.beatGrids[file] : null); }
      this.beat.apply(rig.cols.slice(0, k), n, m ? m.t : null, Math.min(Math.max(dt, 0), 0.25));
    }
    return true;
  }
}

/** music/beats.json (beat times per track, music/beats.py); {} when the repo folder is not served. */
async function loadBeats(base = '../../music/') {
  try { const r = await fetch(base + 'beats.json', { cache: 'no-store' }); return r.ok ? await r.json() : {}; } catch { return {}; }
}
