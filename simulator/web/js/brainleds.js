// The brain's own LED renderer in the page: SHOUT (WARMING) and FIGHT frames come from the
// brain-rs `led` crate compiled to WebAssembly (js/led-wasm, built by `just wasm` in brain-rs/),
// so a sim frame is the brain's frame for the same inputs (simulator/web/test/led_parity.mjs).
// This file only feeds it what the brain's realtime loop feeds it (wled_manager::Scene):
//   EnergyChanged -> energy (the SHOUT bar in SHOUT, the FIGHT bar in FIGHT)
//   ShoutDetected -> shout(intensity)
//   ShoutLevel    -> shout_level (the live meter, services/shout_meter.rs, ported below)
//   PunchScored   -> punch(intensity) (services/scoring.rs via js/scoring.js, live tunables)
//   FightBarFull  -> the next preset (PresetPicker: random, never the same twice in a row), unless one is pinned
// Preset moments (Controls "Preset idle, fight start and victory" switch, leds.moments, off by default): the preset's idle look in
// IDLE / SUSPENDED, its fight start when FIGHT begins and its victory finale after a knock-out, drawn by the
// led crate's MomentRenderer (brain-rs/led/src/presets/moments). Off: those states keep today's looks.
//   config led.heavy_signatures -> set_heavy_signatures (tunable heavy_signatures, off by default)
//   config led.shout_meter_shout_scale -> set_shout_meter_shout_scale (tunable, 0.4: the voice level's strength over the points bar)
//   config audio.shout_meter_shout_lo_db / _hi_db / shout_meter_release_ms -> the meter port below (live tunables)
// The SHOUT and FIGHT bars and all scoring live in the sim's arena (js/arena_manager.js +
// js/scoring.js, tunables from config.js); render() gets the active bar from it.
// BRAIN_DEFAULTS mirrors the brain's config defaults the LED inputs depend on. A brain test
// (architecture_tests::sim_led_defaults_match_the_brain) keeps them equal to config.rs; the
// `arena.*` ones are not read here (the live tunables are) and test/scoring.mjs checks that the
// config.js tunable defaults equal them.
import init, { LedRenderer, MomentRenderer, PresetPicker, preset_names, preset_label, moment_name } from './led-wasm/shadow_warrior_led_wasm.js';
import { ArenaState } from './state_machine.js';
import { FRAME_SECS } from './audio_frontend.js';
import { BeatLayer } from './beatlayer.js';
import { ReactionMask, scaleColumns, scaleLayer } from './controls.js';
import { punchPoints, punchPulseIntensity } from './scoring.js';
import { defaults } from './config.js';

/** Brain config defaults the LED inputs depend on (brain-rs/src/config.rs). */
export const BRAIN_DEFAULTS = {
  'arena.energy_bar_size': 1000,
  'arena.shout_drain_grace_sec': 0.7,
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
  'led.shout_meter_shout_scale': 0.4,
  'led.shout_fill_boost': 1,
  'led.shout_low_flame': 1,
};
const D = (k) => BRAIN_DEFAULTS[k];
/** A brain key's live tunable (config.js key = the part after the section), else its brain default. */
const live = (cfg, k) => { const v = cfg?.[k.slice(k.indexOf('.') + 1)]; return Number.isFinite(v) ? v : D(k); };
/** The brain's test and filmstrip layout: 5 columns of one 180-LED strip (docs/LEDS.md: 4-5 columns). */
export const BRAIN_COLUMNS = 5;

let wasmError = null;
try { await init(); } catch (e) { wasmError = e; console.error('LED wasm renderer did not load', e); }
/** Why the brain renderer is unavailable (null when it loaded). */
export const brainLedError = () => wasmError;
export const PRESET_NAMES = wasmError ? [] : preset_names();
export const momentName = (p, m) => (wasmError ? '' : moment_name(p, m));
export const presetLabel = (p) => (p === 'classic' ? 'Classic (no preset)' : wasmError ? p : preset_label(p));

const clamp = (x, a, b) => Math.min(Math.max(x, a), b);

const MODE = { [ArenaState.Warming]: 'shout', [ArenaState.Fight]: 'fight' };
const IDLE_STATES = new Set([ArenaState.Idle, ArenaState.Suspended]);

export class BrainLeds {
  /** @param {object} cfg the live tunables (config.js); scoring keys are read on every punch */
  constructor(cfg = defaults()) {
    this.cfg = cfg;
    this.columns = BRAIN_COLUMNS;
    this.picker = wasmError ? null : new PresetPicker(PRESET_NAMES, PRESET_NAMES, (Math.random() * 2 ** 32) >>> 0);
    this.signatures = false; // brain config led.heavy_signatures (tunable heavy_signatures): heavies draw the six signatures
    this.pin = null;       // sim convenience: show this preset (or 'classic') every time instead of the brain's random pick
    this.r = null;         // LedRenderer of the current mode
    this.mode = null;
    this.meter = 0; this.meterFrames = 0; this.meterIndex = null;
    this.history = [];     // preset changes, newest first
    this.state = ArenaState.Idle; // the arena state of the last enter()
    this.moments = false;  // Controls leds.moments: draw the preset's idle / fight start / victory (MomentRenderer)
    this.mo = null;        // the MomentRenderer showing (idle look, or a one-shot open / victory over FIGHT)
    this.moKey = '';       // `${moment}:${preset}` of this.mo
    this.lastShown = null; // the last preset SHOUT / FIGHT showed (the idle look in random mode)
    this.lastLevel = 0;
    // Beat dance prototype (card 930): drawn over the brain frame in FIGHT while music plays.
    this.beat = new BeatLayer(); this.beatOn = true; this.beatGrids = {}; this.beatFile = null;
    // Controls panel layers (controls.js); all on = today's frames, byte for byte.
    this.gate = { shout: true, meter: true, punch: true, background: true };
    this.mask = new ReactionMask();
    // Strength sliders (0..2, 1 = today's frames exactly): shout / punch / meter scale the input the renderer gets,
    // background scales the whole SHOUT / FIGHT frame, beat / drums scale what that layer adds.
    this.strength = { shout: 1, meter: 1, punch: 1, background: 1, beat: 1, drums: 1 };
    this.drumLayer = new BeatLayer(); // only used when beat and drums have different strengths
    this.pv = null;        // a one-off preview of one layer (the ▶ buttons): { kind, mode, r, t0, until, ... }
    this.music = () => null; // -> { file, t } of the playing track, or null (set by main.js)
    // grids that arrive after a song started (engine restart, slow load): every place that sets the
    // track compares the file with beatFile, so forgetting it makes the next frame pick the grid up
    loadBeats().then((g) => { this.beatGrids = g; this.beatFile = undefined; });
  }

  get preset() { return this.r ? this.r.preset() : null; }

  log(what) {
    const p = this.preset; if (p && p !== 'classic') this.lastShown = p;
    this.history.unshift({ at: performance.now() / 1000, mode: this.mode, preset: this.preset, what });
    if (this.history.length > 8) this.history.length = 8;
  }

  /** The arena entered `state`: SHOUT / FIGHT pick a preset (brain rules) and start a fresh scene. */
  enter(state, leds) {
    this.r?.free(); this.r = null;
    this.endMoment();
    this.state = state;
    this.mode = MODE[state] || null;
    if (!this.mode || !this.picker) return;
    let p = this.picker.change(this.mode);
    if (this.pin) { if (this.pin !== 'classic') this.picker.force(this.mode, this.pin); p = this.pin; }
    this.r = this.renderer(leds, this.mode, p);
    this.meter = 0;
    this.log(this.pin ? 'pinned' : 'random pick on entry');
  }

  /** A renderer with the sim's live look settings (heavy signatures, the voice level's prominence). */
  renderer(leds, mode, preset) {
    const r = new LedRenderer(this.columns, leds, mode, preset);
    if (this.signatures) r.set_heavy_signatures(true);
    this.meterScale = this.meterScaleNow();
    if (this.meterScale !== D('led.shout_meter_shout_scale')) r.set_shout_meter_shout_scale(this.meterScale);
    this.look = this.lookNow();
    if (this.look[0] !== D('led.shout_fill_boost') || this.look[1] !== D('led.shout_low_flame')) r.set_shout_look(this.look[0], this.look[1]);
    return r;
  }

  lookNow() { return [clamp(live(this.cfg, 'led.shout_fill_boost'), 0, 2), clamp(live(this.cfg, 'led.shout_low_flame'), 0, 2)]; }

  /** `led.shout_fill_boost` / `led.shout_low_flame` changed (Controls: points bar fill brightness, low flame): SHOUT cuts to it now. */
  updateLook() {
    const v = this.lookNow();
    if (this.look && v[0] === this.look[0] && v[1] === this.look[1]) return;
    this.look = v;
    this.r?.set_shout_look(v[0], v[1]); this.pv?.r.set_shout_look(v[0], v[1]);
  }

  meterScaleNow() { return clamp(live(this.cfg, 'led.shout_meter_shout_scale'), 0, 1); }

  /** `led.shout_meter_shout_scale` changed (the "Prominence over the points bar" slider): SHOUT cuts to it now. */
  updateMeterScale() {
    const v = this.meterScaleNow();
    if (v === this.meterScale) return;
    this.meterScale = v;
    this.r?.set_shout_meter_shout_scale(v); this.pv?.r.set_shout_meter_shout_scale(v);
  }

  /** `led.heavy_signatures`: heavy punches draw the brain's six signatures (cuts in now in FIGHT). */
  setSignatures(on) {
    if (on === this.signatures) return;
    this.signatures = on; this.r?.set_heavy_signatures(on);
    if (this.r) this.log(`heavy signatures ${on ? 'on' : 'off'}`);
  }

  /** Pin a preset ('random' = the brain's rules); cuts to it now when SHOUT / FIGHT is showing. */
  setPin(p) {
    this.pin = p === 'random' || p == null ? null : p;
    if (this.mo) this.endMoment(); // an idle look rebuilds with the new preset on the next frame; a one-shot stops
    if (!this.r || !this.pin) return;
    if (this.pin !== 'classic') this.picker.force(this.mode, this.pin);
    this.r.set_preset(this.pin); this.log('pinned');
  }

  /** The pin as the pickers show it: 'random', 'classic' or a preset name. */
  get pinName() { return this.pin || 'random'; }

  /**
   * "Next preset": pinned, the pin moves to the next preset in the list (so each effect can be looked at in
   * turn, and it stays); random, a cut to another random preset, as a full FIGHT bar does. Returns the pin.
   */
  nextPin(why = 'next preset') {
    if (this.pin) {
      const i = PRESET_NAMES.indexOf(this.pin);
      this.setPin(PRESET_NAMES[(i + 1) % PRESET_NAMES.length]);
      if (!this.r) this.log(`${why}: pinned ${this.pin}`);
    } else this.next(why);
    return this.pinName;
  }

  /** What the strip shows now, for the pickers' "Strip now" line and the engine's state (engine.js). */
  status() {
    const showing = this.mo ? this.mo.preset() : this.r ? this.r.preset() : null;
    return { pin: this.pinName, preset: showing, mode: this.mode, state: this.state, moment: this.mo ? this.mo.moment() : null, moments: this.moments };
  }

  // ---------------------------------------------------------------- preset moments (leds.moments)
  /** The preset for the idle look: the pin, else the last preset SHOUT / FIGHT showed, else the first. Null = classic. */
  momentPreset() {
    if (this.pin === 'classic') return null;
    return this.pin || this.lastShown || PRESET_NAMES[0] || null;
  }

  startMoment(moment, preset, leds) {
    this.endMoment();
    if (!preset || preset === 'classic' || wasmError) return false;
    this.mo = new MomentRenderer(this.columns, leds, preset, moment);
    this.moKey = `${moment}:${preset}`;
    this.history.unshift({ at: performance.now() / 1000, mode: this.mode, preset, what: `${moment}: ${momentName(preset, moment)}` });
    if (this.history.length > 8) this.history.length = 8;
    return true;
  }

  /** "Retro arcade fight start: READY? 3-2-1 ..." while a moment shows, else null. */
  momentLabel() {
    if (!this.mo) return null;
    const p = this.mo.preset(), m = this.mo.moment();
    return `${presetLabel(p)} ${m === 'idle' ? 'idle look' : m === 'open' ? 'fight start' : 'victory'}: ${momentName(p, m)}`;
  }

  endMoment() { this.mo?.free(); this.mo = null; this.moKey = ''; }

  /** FIGHT just started (main.js, with the fight-start light on): the fight preset's opening, when moments are on. */
  open(leds) { if (this.moments && this.r && this.mode === 'fight') this.startMoment('open', this.r.preset(), leds); }

  /** The shadow was knocked out (main.js, with the victory light on): the fight preset's finale, when moments are on. */
  victory(leds) { if (this.moments && this.r && this.mode === 'fight') this.startMoment('victory', this.r.preset(), leds); }

  /** Once per frame: drop a finished one-shot; show / rebuild / drop the idle look as the state, pin and switch say. */
  syncMoment(leds) {
    if (this.mo && this.mo.done()) this.endMoment();
    if (this.mo && this.moKey.startsWith('idle:') === false) return; // a one-shot is playing
    const p = this.moments && IDLE_STATES.has(this.state) ? this.momentPreset() : null;
    if (!p) { if (this.mo) this.endMoment(); return; }
    if (this.moKey !== `idle:${p}`) this.startMoment('idle', p, leds);
  }

  /** `FightBarFull { n }` from the arena: cut to another preset unless one is pinned. */
  fightBarFull(n) { if (this.r && this.mode === 'fight' && !this.pin) this.next(`FIGHT bar full (#${n})`); }

  /** The FIGHT bar filled (or "Next preset"): cut to another random preset, as the brain does. */
  next(why = 'next preset') {
    if (!this.r) return;
    this.r.set_preset(this.picker.change(this.mode)); this.log(why);
  }

  /** `ShoutDetected` (sim detector event); its points go to the bars in the arena. */
  shout(d) {
    if (!this.r) return;
    if (this.gate.shout && this.strength.shout > 0) { this.r.shout(d.intensity * this.strength.shout); this.mask.poke(performance.now() / 1000); }
  }

  /** A punch that counts (FIGHT): `PunchScored` intensity to the LEDs (the arena adds the points to the FIGHT bar). */
  punch(power) {
    if (!this.r || this.mode !== 'fight') return;
    if (this.gate.punch && this.strength.punch > 0) { this.r.punch(clamp(punchPulseIntensity(this.cfg, punchPoints(this.cfg, power)) * this.strength.punch, 0, 100)); this.mask.poke(performance.now() / 1000); }
    this.beat.punch(power); this.drumLayer.punch(power);
  }

  /** One front-end frame (16 ms): the brain's shout meter (gate off by default) -> `ShoutLevel` every 2nd frame. */
  meterFrame(f, state, playbackActive) {
    const mode = MODE[state];
    const [lo0, hi, att] = mode === 'shout'
      ? [live(this.cfg, 'audio.shout_meter_shout_lo_db'), live(this.cfg, 'audio.shout_meter_shout_hi_db'), D('audio.shout_meter_shout_attack_ms')]
      : [D('audio.shout_meter_lo_db'), D('audio.shout_meter_hi_db'), D('audio.shout_meter_attack_ms')];
    const frames = this.meterIndex != null && f.index > this.meterIndex ? Math.min(f.index - this.meterIndex, 8) : 1;
    this.meterIndex = f.index;
    const lo = lo0 + (playbackActive ? D('audio.shout_playback_margin_db') : 0);
    const raw = mode ? clamp((f.db_above_floor - lo) / Math.max(1, hi - lo0), 0, 1) || 0 : 0;
    if (!mode) this.meter = 0;
    else if (raw >= this.meter) this.meter = att / 1000 <= FRAME_SECS * 0.5 ? raw : this.meter + (raw - this.meter) * (1 - Math.exp(-frames * FRAME_SECS / (att / 1000)));
    else this.meter = Math.max(this.meter * Math.exp(-frames * FRAME_SECS / Math.max(live(this.cfg, 'audio.shout_meter_release_ms') / 1000, FRAME_SECS)), raw);
    if (this.meter < 0.005) this.meter = 0;
    if (this.gate.meter && this.meter > 0.05) this.mask.poke(performance.now() / 1000);
    if (this.r && ++this.meterFrames % 2 === 0) this.r.shout_level(this.gate.meter ? clamp(this.meter * this.strength.meter, 0, 1) : 0);
  }

  /**
   * Render one frame into `rig.cols` (the brain's frame, bytes / 255). `energy` / `maxEnergy` is
   * the arena's active bar (`EnergyChanged`): the SHOUT bar in SHOUT, the FIGHT bar in FIGHT.
   */
  render(dt, rig, energy, maxEnergy) {
    const pv = this.activePreview();
    if (!pv) this.syncMoment(rig.n);
    const mo = pv ? null : this.mo;
    const r = pv ? pv.r : this.r, mode = pv ? pv.mode : this.mode;
    if (!r && !mo) return false;
    const age = pv ? performance.now() / 1000 - pv.t0 : 0;
    if (pv) { energy = pv.energy(age); maxEnergy = 1; this.stepPreview(pv, age); }
    const dtc = Math.min(Math.max(dt, 0), 0.25); // the brain caps dt at 0.25 s
    let frame;
    if (r) { r.energy(energy, maxEnergy); frame = r.render(dtc); } // under a one-shot moment FIGHT keeps running (its punches, rage)
    if (mo) frame = mo.render(dtc);
    const n = rig.n, k = Math.min(this.columns, rig.cols.length);
    let sum = 0;
    for (let c = 0; c < k; c++) {
      const a = rig.cols[c], off = c * n * 3;
      for (let j = 0; j < n * 3; j++) { a[j] = frame[off + j] / 255; sum += frame[off + j]; }
    }
    const cols = rig.cols.slice(0, k);
    if (r) { // SHOUT / FIGHT (an idle look is scaled by Controls "Idle glow" in main.js, not by the background switch)
      if (!pv && !this.gate.background) scaleColumns(cols, this.mask.factor(performance.now() / 1000));
      scaleColumns(cols, pv ? (pv.kind === 'background' || pv.kind === 'fullbar' ? this.strength.background : 1) : this.strength.background);
    }
    this.lastLevel = sum / (255 * k * n * 3);
    // FIGHT, or any state while a song plays (the Music view's jukebox, Yarden 4.12)
    const song = pv ? null : this.music();
    if (pv ? (pv.kind === 'beat' || pv.kind === 'drums') : (this.beatOn && (mode === 'fight' || song))) {
      const m = pv ? { file: null, t: age } : song;
      const file = m ? m.file : null;
      const dtc = Math.min(Math.max(dt, 0), 0.25);
      if (pv) scaleLayer(cols, pv.kind === 'beat' ? this.strength.beat : this.strength.drums, () => pv.beat.apply(cols, n, m.t, dtc));
      else {
        if (file !== this.beatFile) { this.beatFile = file; const g = file ? this.beatGrids[file] : null; this.beat.setTrack(g); this.drumLayer.setTrack(g); }
        this.drawBeat(cols, n, m ? m.t : null, dtc, this.beat, this.drumLayer, this.strength.beat, this.strength.drums);
      }
    }
    return true;
  }

  /**
   * IDLE / COOLDOWN have no brain renderer (main.js draws the base look): the beat layer goes over
   * it while a song plays, so the lights dance to the jukebox in every state.
   */
  beatOverBase(rig, dt) {
    if (!this.beatOn || this.hasPreview() || this.mo) return; // a preset idle look went through render(), beat included
    const m = this.music(); if (!m) return;
    if (m.file !== this.beatFile) { this.beatFile = m.file; const g = m.file ? this.beatGrids[m.file] : null; this.beat.setTrack(g); this.drumLayer.setTrack(g); }
    const cols = rig.cols.slice(0, Math.min(this.columns, rig.cols.length));
    this.drawBeat(cols, rig.n, m.t, Math.min(Math.max(dt, 0), 0.25), this.beat, this.drumLayer, this.strength.beat, this.strength.drums);
  }

  /** The beat layer: one pass as today when both strengths are 100 %; else beat and drums as two layers, each scaled. */
  drawBeat(cols, n, t, dt, beat, drumLayer, sb, sd) {
    if (sb === 1 && sd === 1) { beat.part = 'all'; beat.apply(cols, n, t, dt); return; }
    beat.part = 'beat';
    scaleLayer(cols, sb, () => beat.apply(cols, n, t, dt));
    if (beat.drums) {
      // the hits only, same style and mode (1 all together, 2 instruments); the full grid stays, the
      // instruments mode needs the beats for its all-columns flash
      drumLayer.s = beat.s; drumLayer.drums = beat.drums; drumLayer.part = 'drums';
      scaleLayer(cols, sd, () => drumLayer.apply(cols, n, t, dt));
    }
  }

  // ---------------------------------------------------------------- one-off layer previews (the ▶ buttons)
  activePreview() {
    const pv = this.pv; if (!pv) return null;
    if (performance.now() / 1000 >= pv.until) { pv.r.free(); this.pv = null; return null; }
    return pv;
  }
  hasPreview() { return !!this.activePreview(); }

  /**
   * Play one layer on a scratch renderer for a few seconds, whatever the arena does, ignoring the on/off switch
   * but not the strength: kind = shout | meter | punch | background | fullbar | beat | drums. Returns false when it cannot.
   */
  preview(kind, leds) {
    const spec = PREVIEWS[kind];
    if (!spec || !this.picker) return false;
    this.pv?.r.free();
    let p = this.picker.change(spec.mode);
    if (this.pin) p = this.pin;
    const t0 = performance.now() / 1000;
    const pv = { kind, mode: spec.mode, r: this.renderer(leds, spec.mode, p), t0, until: t0 + spec.dur, fired: false, energy: spec.energy, beat: null, frames: 0 };
    if (kind === 'beat' || kind === 'drums') {
      const beats = [], kick = { t: [], a: [] }, snare = { t: [], a: [] };
      for (let i = 1; i < 14; i++) {
        beats.push(i * 0.5);
        if (i % 2) { kick.t.push(i * 0.5); kick.a.push(0.9); } else { snare.t.push(i * 0.5); snare.a.push(0.9); }
      }
      pv.beat = new BeatLayer(this.beat.s);
      const hat = { t: beats.map((x) => x + 0.25), a: beats.map(() => 0.8) }, mel = { t: beats.filter((_, i) => i % 4 === 1), a: beats.filter((_, i) => i % 4 === 1).map(() => 0.9) };
      pv.beat.drums = kind === 'drums' ? (this.beat.drums || 1) : 0; // the drum mode set now (1 all together, 2 instruments)
      pv.beat.part = kind === 'drums' ? 'drums' : 'beat';
      pv.beat.setTrack({ beats, accent: beats.map((_, i) => (i % 4 ? 0.6 : 1)), kick, snare, hat, mel });
    }
    this.pv = pv;
    return true;
  }

  /** The scripted inputs of a preview at `age` seconds. */
  stepPreview(pv, age) {
    const s = this.strength;
    if (pv.kind === 'shout' && !pv.fired) { pv.fired = true; if (s.shout > 0) pv.r.shout(s.shout); }
    else if (pv.kind === 'punch' && !pv.fired) { pv.fired = true; if (s.punch > 0) pv.r.punch(clamp(70 * s.punch, 0, 100)); }
    else if (pv.kind === 'meter' && ++pv.frames % 2 === 0) pv.r.shout_level(clamp(Math.sin(Math.min(1, age / 2.4) * Math.PI) * s.meter, 0, 1));
  }
}

// ▶ previews: the renderer mode, how long (s) and the SHOUT bar fill over time.
const PREVIEWS = {
  shout: { mode: 'fight', dur: 1.8, energy: () => 0 },
  meter: { mode: 'shout', dur: 2.6, energy: () => 0.4 },
  punch: { mode: 'fight', dur: 1.8, energy: () => 0 },
  background: { mode: 'shout', dur: 3.5, energy: (a) => Math.min(1, a / 3) },
  // the moment the points bar is full: the whole bar flashing white (in the game FIGHT starts right then)
  fullbar: { mode: 'shout', dur: 3, energy: () => 1 },
  beat: { mode: 'fight', dur: 6, energy: () => 0 },
  drums: { mode: 'fight', dur: 6, energy: () => 0 },
};

/** music/beats.json (beat times per track, music/beats.py); {} when the repo folder is not served. */
async function loadBeats(base = '../../music/') {
  try { const r = await fetch(base + 'beats.json', { cache: 'no-store' }); return r.ok ? await r.json() : {}; } catch { return {}; }
}
