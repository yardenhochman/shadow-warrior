// The brain's own LED renderer in the page: SHOUT (WARMING) and FIGHT frames come from the
// brain-rs `led` crate compiled to WebAssembly (js/led-wasm, built by `just wasm` in brain-rs/),
// so a sim frame is the brain's frame for the same inputs (simulator/web/test/led_parity.mjs).
// This file only feeds it what the brain's realtime loop feeds it (wled_manager::Scene):
//   EnergyChanged -> energy (the SHOUT bar in SHOUT, the FIGHT bar in FIGHT)
//   ShoutDetected -> shout(intensity)
//   ShoutLevel    -> shout_level (the live meter, services/shout_meter.rs, ported below)
//   PunchScored   -> punch(power, scored) (services/scoring.rs via js/scoring.js, live tunables: strong flag, timing hit, intensity)
//   FightBarFull  -> the explosion (no preset cut any more; Yarden 5.12), and the fight start plays it too
// Preset moments (Controls "Preset idle, fight start and victory" switch, leds.moments, off by default): the preset's idle look in
// IDLE / SUSPENDED, its fight start when FIGHT begins and its victory finale after a knock-out, drawn by the
// led crate's MomentRenderer (brain-rs/led/src/presets/moments). Off: those states keep today's looks.
//   config led.heavy_signatures -> set_heavy_signatures (tunable heavy_signatures, off by default)
//   config led.shout_meter_shout_scale -> set_shout_meter_shout_scale (tunable, 0.4: the voice level's strength over the points bar)
//   config led.fight_shout_red -> set_fight_shout_red (tunable, 1: FIGHT's red shout bar; 0 = the faint cyan voice meter as before)
//   config audio.shout_meter_shout_lo_db / _hi_db / shout_meter_release_ms -> the meter port below (live tunables)
// The SHOUT and FIGHT bars and all scoring live in the sim's arena (js/arena_manager.js +
// js/scoring.js, tunables from config.js); render() gets the active bar from it.
// BRAIN_DEFAULTS mirrors the brain's config defaults the LED inputs depend on. A brain test
// (architecture_tests::sim_led_defaults_match_the_brain) keeps them equal to config.rs; the
// `arena.*` ones are not read here (the live tunables are) and test/scoring.mjs checks that the
// config.js tunable defaults equal them.
import init, { shout_fx_defaults, shout_end_sec, shout_fire_sec, LedRenderer, MomentRenderer, CooldownRenderer, StandbyRenderer, PresetPicker, preset_names, preset_label, moment_name, accent_ids, accent_info, base_looks, meter_beat_targets, BackgroundEnvelope } from './led-wasm/shadow_warrior_led_wasm.js';
import { PunchRoles, catalogue, DEFAULT_BASE } from './punch_fx.js';
import { ArenaState } from './state_machine.js';
import { FRAME_SECS } from './audio_frontend.js';
import { BeatLayer } from './beatlayer.js';
import { ReactionMask, scaleColumns, scaleLayer } from './controls.js';
import { scorePunch, punchFestivity } from './scoring.js';
import { defaults, TUNABLES } from './config.js';

/** Brain config defaults the LED inputs depend on (brain-rs/src/config.rs). */
export const BRAIN_DEFAULTS = {
  'arena.shout_bar_size': 1000,
  'arena.fight_bar_size': 1000,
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
  'led.fight_shout_red': 1,
  'led.shout_fill_boost': 1,
  'led.shout_low_flame': 1,
  'led.shout_fill_hue': -1,
  'led.shout_white_point': 0.65,
  'led.shout_white_exp': 1,
  'led.shout_alive': 1,
  'led.shout_sparks': 1,
  'led.shout_charge': 1,
  'led.shout_flicker': 1,
  'led.shout_flicker_dir': 1,
  'led.shout_electric': 1,
  'led.strong_echoes': 3,
  'led.punch_flash_ms': 130,
  'led.echo_zone': 100,
  'led.echo_fade_ms': 120,
  'led.out_release_ms': 60,
  'led.cooldown_light': 1,
  'led.standby_hue': 138,
  'led.standby_period_sec': 4,
  'led.standby_floor': 0.45,
  'led.standby_peak': 1,
  'led.standby_ease_sec': 4.2,
  'led.meter_max_tier': 1,
  'led.meter_fill_sec': 20,
  'led.meter_drain_sec': 3,
  'led.fullstrip_sec': 3,
  'led.fullstrip_drain_sec': 4,
  'led.fullstrip_min_lit': 0.6,
};
const D = (k) => BRAIN_DEFAULTS[k];
/** config.js tunables that are keys of the brain's `led.punch_fx` (`punchFx`). */
export const PUNCH_FX_TUNABLES = TUNABLES.filter((t) => t.punchFx);
const LIFE_KEYS = ['led.shout_alive', 'led.shout_sparks', 'led.shout_charge'];
const ELEC_KEYS = ['led.shout_flicker', 'led.shout_flicker_dir', 'led.shout_electric'];
/** A brain key's live tunable (config.js key = the part after the section), else its brain default. */
const live = (cfg, k) => { const v = cfg?.[k.slice(k.indexOf('.') + 1)]; return Number.isFinite(v) ? v : D(k); };
/** The brain's test and filmstrip layout: 5 columns of one 180-LED strip (docs/LEDS.md: 4-5 columns). */
export const BRAIN_COLUMNS = 5;

let wasmError = null;
try { await init(); } catch (e) { wasmError = e; console.error('LED wasm renderer did not load', e); }
/** Why the brain renderer is unavailable (null when it loaded). */
export const brainLedError = () => wasmError;
export const PRESET_NAMES = wasmError ? [] : preset_names();
/** The SHOUT lab look's default params (Yarden's tuned values) as `key=value`, the lab's keys. */
export const SHOUT_FX_DEFAULTS = wasmError ? [] : shout_fx_defaults();
export const momentName = (p, m) => (wasmError ? '' : moment_name(p, m));
/** The beat style fields the activity meter moves and their targets at a full strip (led crate `meter::beat_targets(min_lit)`), cached per min_lit. */
const beatTargetCache = new Map();
const meterBeatTargets = (minLit) => {
  let t = beatTargetCache.get(minLit);
  if (!t) { t = wasmError ? [] : meter_beat_targets(minLit).map((x) => { const [k, v] = x.split('='); return [k, Math.fround(Number(v))]; }); beatTargetCache.set(minLit, t); }
  return t;
};
/** The punch effects gallery (js/punch_fx.js): the renderer's base looks and accents. */
export const BASE_LOOKS = wasmError ? [] : base_looks();
export const ACCENT_IDS = wasmError ? [] : accent_ids();
export const PUNCH_FX = catalogue(BASE_LOOKS, ACCENT_IDS, (id) => (wasmError ? '' : accent_info(id)));
export const presetLabel = (p) => (p === 'classic' ? 'Classic (no preset)' : wasmError ? p : preset_label(p));

const clamp = (x, a, b) => Math.min(Math.max(x, a), b);

const MODE = { [ArenaState.Warming]: 'shout', [ArenaState.Fight]: 'fight' };
/** The bridge's strip pipeline before its first status arrives: the home strip (lab pipeline.js defaults, bus 37). */
const HOME_PIPE = { brightness: 0.7, gamma: 2.2, bus_bri: 37 };
/** The finite numbers of a bridge status `wled` block ({bus_bri, brightness, gamma}); a missing one keeps the home value. */
const pickPipe = (w) => Object.fromEntries(['brightness', 'gamma', 'bus_bri'].filter((k) => Number.isFinite(w?.[k])).map((k) => [k, w[k]]));
const IDLE_STATES = new Set([ArenaState.Idle, ArenaState.Suspended]);

export class BrainLeds {
  /** @param {object} cfg the live tunables (config.js); scoring keys are read on every punch */
  constructor(cfg = defaults()) {
    this.cfg = cfg;
    this.columns = BRAIN_COLUMNS;
    this.picker = wasmError ? null : new PresetPicker(PRESET_NAMES, PRESET_NAMES, (Math.random() * 2 ** 32) >>> 0);
    this.signatures = false; // brain config led.heavy_signatures (tunable heavy_signatures): heavies draw the six signatures
    this.pin = null;       // sim convenience: show this preset (or 'classic') every time instead of the brain's random pick
    this.fightPin = null;  // the FIGHT look: FIGHT enters in this preset instead (Yarden 9.12: Neon dojo on the punch stage only; a pick since 10.12, prefs.fightLook, the brain's led.fight_look); null = the pin / the brain's rules
    this.fightBase = null; // the preset this FIGHT would have shown without fightPin: the COOLDOWN and idle looks go on from it, as they do without a fight pin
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
    this.gate = { shout: true, meter: true, punch: true, background: true, fightlook: false, flash: true, strong: true, timing: true, barfull: true, fightstart: true };
    this.mask = new ReactionMask();
    // Strength sliders (0..2, 1 = today's frames exactly): shout / punch / meter scale the input the renderer gets,
    // background scales the whole SHOUT / FIGHT frame, beat / drums scale what that layer adds.
    this.strength = { shout: 1, meter: 1, punch: 1, background: 1, fightlook: 1, beat: 1, drums: 1, flash: 1, strong: 1, timing: 1, barfull: 1, fightstart: 1 };
    this.fillSession = (Math.random() * 8 | 0); this.lastFightPreset = null; this.cd = null; // the COOLDOWN fade renderer (cooldownFrame)
    this.drumLayer = new BeatLayer(); // only used when beat and drums have different strengths
    this.pv = null;        // a one-off preview of one layer (the ▶ buttons): { kind, mode, r, t0, until, ... }
    this.fx = new PunchRoles(BASE_LOOKS, ACCENT_IDS); // the gallery's roles: the base look, strong and bar-full accents
    this.onLog = null;     // (msg) => void: accent failures (main.js log)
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
    if (this.mode === 'fight' && this.r) this.lastFightPreset = this.fightBase ?? this.r.preset();
    this.fightBase = null;
    this.r?.free(); this.r = null;
    this.dropShoutPunch(); // a SHOUT punch's ring never runs on into another stage
    this.endMoment();
    this.state = state;
    this.mode = MODE[state] || null;
    // Punch v2's dance lift and every punch boost of the beat layers start from none in every stage, as the brain, which builds its beat state per
    // FIGHT: a punched FIGHT's boost (the hold's lift 0.6, a punch up to 1.6) leaked into COOLDOWN, WARMING and the next FIGHT (verifier 9.12)
    this.v2Lift = 0;
    for (const x of [this.beat, this.drumLayer, this.beat?.fx, this.beat?.dl, this.drumLayer?.fx, this.drumLayer?.dl]) if (x) x.boost = 0;
    if (!this.mode || !this.picker) return;
    let p = this.picker.enter(this.mode); // FIGHT: the activity meter's fire base (inferno), SHOUT: random
    if (this.pin) { if (this.pin !== 'classic') this.picker.force(this.mode, this.pin); p = this.pin; }
    // the FIGHT look pin: this stage only, drawn in its own preset; the picker and everything the other stages read (the idle look, the cooldown) stay as they would be without it
    const fp = this.mode === 'fight' ? this.fightPin : null, shown0 = this.lastShown;
    this.r = this.renderer(leds, this.mode, fp ?? p);
    if (fp) this.fightBase = p;
    // the fight opens with the explosion, the same one the FIGHT bar plays when it fills
    if (this.mode === 'fight' && this.level('fightstart') > 0) this.r.burst(this.level('fightstart'));
    this.meter = 0;
    this.log(fp ? `fight look ${fp}` : this.pin ? 'pinned' : 'random pick on entry');
    if (fp) this.lastShown = p !== 'classic' ? p : shown0;
  }

  /** A renderer with the sim's live look settings (heavy signatures, the voice level's prominence). */
  renderer(leds, mode, preset) {
    const r = LedRenderer.with_look(this.columns, leds, mode, preset, this.labLook());
    this.pushShoutFx(r);
    this.pushShoutScoring(r);
    if (this.signatures) r.set_heavy_signatures(true);
    this.meterScale = this.meterScaleNow();
    if (this.meterScale !== D('led.shout_meter_shout_scale')) r.set_shout_meter_shout_scale(this.meterScale);
    this.shoutRed = this.shoutRedNow();
    if (this.shoutRed !== D('led.fight_shout_red')) r.set_fight_shout_red(this.shoutRed);
    this.look = this.lookNow();
    if (this.look[0] !== D('led.shout_fill_boost') || this.look[1] !== D('led.shout_low_flame')) r.set_shout_look(this.look[0], this.look[1]);
    this.fxLife = this.lifeNow();
    if (this.fxLife.some((v, i) => v !== D(LIFE_KEYS[i]))) r.set_shout_fx(...this.fxLife);
    this.elec = this.elecNow();
    if (this.elec.some((v, i) => v !== D(ELEC_KEYS[i]))) r.set_shout_elec(...this.elec);
    // a new fill hue per WARMING session: the next entry of the palette (brain-rs FILL_HUES is ordered so that list neighbours
    // differ by 72 deg or more; the old step of 3 gave pairs only 17-40 deg apart, e.g. amber 48 -> orange 28; rehearsal_e2e.mjs 5.12)
    if (mode === 'shout') { this.fillSession = (this.fillSession + 1) >>> 0; this.pushFill(r); }
    this.pushFx(r);
    this.pushFightLook(r);
    if (this.fx.base !== DEFAULT_BASE) r.set_base_look(this.fx.base);
    return r;
  }

  /** The scoring numbers behind the shout multiplier (`arena.shout_strong_ref_db` / `_full_db` / `_max_mult`, the same ones that give the bar its points, scoring.js shoutModifier): the SHOUT look's flying white head reads it. */
  pushShoutScoring(r) {
    const c = this.cfg || {}, num = (v, d) => (Number.isFinite(v) ? v : d);
    r.set_shout_scoring(num(c.shout_strong_ref_db, 30), num(c.shout_strong_full_db, 65), num(c.shout_strong_max_mult, 2));
  }

  /** `led.shout_lab_look` (tunable shout_lab_look, default 1): SHOUT draws the lab look (led::shout_fx); 0 = the older preset look. */
  labLook() { return (this.cfg?.shout_lab_look ?? 1) >= 1; }

  /**
   * `led.shout_fx`: the SHOUT lab look's params as the lab exports them (`{"effect":"shout","params":{...}}` or the bare params,
   * lab keys, numbers and `#rrggbb`), over Yarden's tuned defaults compiled into the renderer. The sim reads it from
   * `cfg.shout_fx` (an object); absent = the defaults. Returns [keys, values] as text.
   */
  shoutFxPairs() {
    const raw = this.cfg?.shout_fx, o = raw && typeof raw === 'object' ? (raw.params && typeof raw.params === 'object' ? raw.params : raw) : null;
    if (!o) return [[], []];
    const ks = Object.keys(o).filter((k) => typeof o[k] === 'number' || typeof o[k] === 'string');
    return [ks, ks.map((k) => String(o[k]))];
  }

  /** Those params onto a renderer; keys that do not apply are logged once per renderer. */
  pushShoutFx(r) {
    const [ks, vs] = this.shoutFxPairs(), bad = ks.filter((k, i) => !r.shout_fx_set(k, vs[i]));
    if (bad.length) { const m = `led.shout_fx: skipped ${bad.join(', ')} (not SHOUT lab params or a bad value)`; console.warn(m); this.onLog?.(m); }
  }

  /**
   * `led.punch_fx` (one punch look knob by name: led::layers::fight_fx PUNCH_PARAMS) and `led.fight_fx` (the effects table: `maxExtra`,
   * `x_<effect>_<field>`) onto a renderer, as the brain pushes its config. Objects of numbers in `cfg.punch_fx` / `cfg.fight_fx`;
   * absent = Yarden's lab values compiled into the renderer, with the rise snapped to the bridge's duty levels. Keys that do not apply are logged once per renderer.
   * The open choices for 7.12 (config.js tunables with `punchFx`: rise shape, flash guard) go first, at their defaults Yarden's look; `cfg.punch_fx` overrides them.
   */
  pushFightLook(r) {
    r.set_punch_param('rise_snap', 1); // the PC bridge's duty levels (the renderer's and the brain's default is the plain colour); cfg.punch_fx.rise_snap overrides
    for (const t of PUNCH_FX_TUNABLES) {
      const v = this.cfg?.[t.key];
      if (Number.isFinite(v) && !r.set_punch_param(t.punchFx, v)) { const m = `led.punch_fx.${t.punchFx}: not applied (the led-wasm build is older than the key: run \`just wasm\`)`; console.warn(m); this.onLog?.(m); }
    }
    for (const [name, set] of [['punch_fx', (k, v) => r.set_punch_param(k, v)], ['fight_fx', (k, v) => r.set_fight_table(k, v)]]) {
      const o = this.cfg?.[name];
      if (!o || typeof o !== 'object') continue;
      const bad = Object.keys(o).filter((k) => !(typeof o[k] === 'number' && Number.isFinite(o[k]) && set(k, o[k])));
      if (bad.length) { const m = `led.${name}: skipped ${bad.join(', ')} (unknown key or not a finite number)`; console.warn(m); this.onLog?.(m); }
    }
  }

  /** A `led.punch_fx` tunable changed (rise shape, flash guard): the running fight renderers follow now (an instant cut). */
  updateFightLook() { for (const r of [this.r, this.pv?.r, this.sp?.r]) if (r) this.pushFightLook(r); }

  /** `cfg.shout_fx` changed: the running SHOUT follows from the next frame (running effects keep going). */
  updateShoutFx() { for (const r of [this.r, this.pv?.r]) if (r) { r.shout_fx_reset(); this.pushShoutFx(r); } }

  /** Seconds from a full SHOUT bar to FIGHT: the lab look's end sequence (the brain's LedConfig::shout_end_sec), 0 with the older look. */
  shoutEndSec() { if (wasmError) return 0; const [ks, vs] = this.shoutFxPairs(); return shout_end_sec(ks, vs, this.labLook()); }
  /** Seconds from the start of the end sequence to the fireball's first frame (after the blackouts): where the fight-start
   *  sound's hit belongs; negative without an end sequence (older look, `blast` 0). */
  shoutFireSec() { if (wasmError) return -1; const [ks, vs] = this.shoutFxPairs(); return shout_fire_sec(ks, vs, this.labLook()); }
  /** Seconds into the SHOUT end sequence on the strip (column 0, the one the strip shows); negative while it does not play. */
  shoutEndAge() { return this.r && this.mode === 'shout' ? this.r.shout_end_age(0) : -1; }

  /** The gallery roles changed (Controls gallery, picks Revert, an engine command): the base look follows now. */
  updateRoles() { if (this.r) this.r.set_base_look(this.fx.base); }

  /** Play one accent on renderer `r`; an unknown id is logged, never thrown into the fight. */
  fireAccent(r, id, power, gain) {
    try { r.accent(id, power, gain); return true; } catch (e) { const m = `accent ${id} failed: ${e?.message || e}`; console.error(`[punch fx] ${m}`); this.onLog?.(m); return false; }
  }

  /** `led.shout_fill_hue` (-1 = a new hue per session), `led.shout_white_point` and `led.shout_white_exp` onto a SHOUT renderer. */
  pushFill(r) {
    r.set_shout_fill(clamp(live(this.cfg, 'led.shout_fill_hue'), -1, 360), this.fillSession, clamp(live(this.cfg, 'led.shout_white_point'), 0, 1), clamp(live(this.cfg, 'led.shout_white_exp'), 0.1, 8));
  }

  /** One of those three changed (Controls): the SHOUT strip follows now. */
  updateFill() { if (this.r && this.mode === 'shout') this.pushFill(this.r); if (this.pv && this.pv.mode === 'shout') this.pushFill(this.pv.r); }

  /** Controls level of a FIGHT stage effect: its strength slider (0..2), 0 when its toggle is off. */
  level(k) { return this.gate[k] ? this.strength[k] : 0; }

  /** The FIGHT stage effects' levels and the two brain settings (`led.strong_echoes`, `led.timing_fall_from_led0`) onto a renderer. */
  pushFx(r, force = false) {
    r.set_fx_levels(this.level('flash'), this.level('strong'), this.level('timing'), 1, force ? Math.max(1, this.strength.fightlook) : this.level('fightlook'));
    r.set_fight_fx(Math.round(clamp(live(this.cfg, 'led.strong_echoes'), 0, 6)), (this.cfg.timing_fall_from_led0 ?? 0) >= 1, clamp(live(this.cfg, 'led.punch_flash_ms'), 20, 300));
    r.set_meter(Math.round(clamp(live(this.cfg, 'led.meter_max_tier'), 0, 3)), clamp(live(this.cfg, 'led.meter_fill_sec'), 2, 120), clamp(live(this.cfg, 'led.meter_drain_sec'), 0.5, 30),
      clamp(live(this.cfg, 'led.fullstrip_sec'), 0.5, 30), clamp(live(this.cfg, 'led.fullstrip_drain_sec'), 1.5, 30), clamp(live(this.cfg, 'led.fullstrip_min_lit'), 0, 1));
    r.set_echo_style(clamp(live(this.cfg, 'led.echo_zone'), 5, 100) / 100, clamp(live(this.cfg, 'led.echo_fade_ms'), 0, 300));
  }

  /** The FIGHT activity meter (docs/GAME.md "Activity meter"): level 0..1, tier 0..3, palette weights [arcade, storm]; null outside FIGHT. */
  meterStatus() {
    if (!this.r || this.mode !== 'fight') return null;
    const pal = this.r.meter_palette();
    return { level: Math.round(this.r.meter_level() * 1000) / 1000, tier: this.r.meter_tier(), palette: [pal[0], pal[1]], background: this.r.meter_background() };
  }

  /** A Controls toggle / strength or one of those settings changed: the running renderers follow now. */
  updateFx() { if (this.r) this.pushFx(this.r); if (this.pv) this.pushFx(this.pv.r, this.pv.kind === 'fightlook'); if (this.sp?.r) this.pushFx(this.sp.r); }

  /**
   * COOLDOWN: the yellow light drains from the top down (led.cooldown_light; 0 = the strip fades slowly out in the colour of the
   * scene the fight ran in; brain-rs led::cooldown), `progress` 0..1 through the cooldown, `elapsedSec` since it began. Fills `rig.cols`; the caller applies the light.cooldown gate.
   */
  cooldownFrame(rig, progress, elapsedSec = 0) {
    if (wasmError) return false;
    const k = Math.min(this.columns, rig.cols.length), p = this.lastFightPreset || 'classic';
    if (!this.cd || this.cd.p !== p || this.cd.n !== rig.n || this.cd.k !== k) { this.cd?.r.free(); this.cd = { r: new CooldownRenderer(k, rig.n, p), p, n: rig.n, k }; }
    this.cd.r.set_light(clamp(live(this.cfg, 'led.cooldown_light'), 0, 1)); // led.cooldown_light: 0 = the ember fade
    const frame = this.cd.r.render(progress, elapsedSec), n = rig.n;
    for (let c = 0; c < k; c++) { const a = rig.cols[c], off = c * n * 3; for (let j = 0; j < n * 3; j++) a[j] = frame[off + j] / 255; }
    return true;
  }

  /**
   * STANDBY / OFF with nobody there: the breath (brain-rs led::standby, led.standby_hue / _period_sec / _floor / _peak /
   * _ease_sec / _snap), `elapsedSec` since it began (dark at 0, eased up to the floor over standbyEase(), then the breath).
   * With snap on, the colour sits on whole duty levels of the bridge's pipeline: `this.stripPipe()` gives the bridge status's
   * `wled` ({bus_bri, brightness, gamma}); until it arrives, the home strip (bus 37). Fills `rig.cols`; the caller applies the
   * light.idle gate. False when the wasm renderer is not there (main.js then draws the old JS look).
   */
  standbyFrame(rig, elapsedSec) {
    if (wasmError) return false;
    const k = Math.min(this.columns, rig.cols.length);
    if (!this.sb || this.sb.n !== rig.n || this.sb.k !== k) { this.sb?.r.free(); this.sb = { r: new StandbyRenderer(k, rig.n), n: rig.n, k }; }
    const p = Math.max(1, live(this.cfg, 'led.standby_period_sec'));
    this.sb.r.set_style(live(this.cfg, 'led.standby_hue'), p, clamp(live(this.cfg, 'led.standby_floor'), 0, 1), clamp(live(this.cfg, 'led.standby_peak'), 0, 1));
    this.sb.r.set_ease(live(this.cfg, 'led.standby_ease_sec'));
    const pipe = (this.cfg?.standby_snap ?? 1) >= 1 ? { ...HOME_PIPE, ...pickPipe(this.stripPipe?.()) } : null;
    this.sb.r.set_snap(pipe?.brightness ?? 0, pipe?.gamma ?? 0, pipe?.bus_bri ?? 0);
    const E = this.sb.r.ease();
    let e = Math.max(0, elapsedSec);
    if (e > E + 2 * p) e = E + p + ((e - E) % p); // whole breaths dropped (the brain's BreathStyle::wrap)
    const frame = this.sb.r.render(e), n = rig.n;
    for (let c = 0; c < k; c++) { const a = rig.cols[c], off = c * n * 3; for (let j = 0; j < n * 3; j++) a[j] = frame[off + j] / 255; }
    return true;
  }

  /** led.standby_ease_sec as the renderer clamps it: a STANDBY preview starts this far in, at the floor. */
  standbyEase() { return clamp(Number.isFinite(live(this.cfg, 'led.standby_ease_sec')) ? live(this.cfg, 'led.standby_ease_sec') : 4.2, 0, 10); }

  lookNow() { return [clamp(live(this.cfg, 'led.shout_fill_boost'), 0, 2), clamp(live(this.cfg, 'led.shout_low_flame'), 0, 2)]; }

  /** `led.shout_fill_boost` / `led.shout_low_flame` changed (Controls: points bar fill brightness, low flame): SHOUT cuts to it now. */
  updateLook() {
    const v = this.lookNow();
    if (this.look && v[0] === this.look[0] && v[1] === this.look[1]) return;
    this.look = v;
    this.r?.set_shout_look(v[0], v[1]); this.pv?.r.set_shout_look(v[0], v[1]);
  }

  /** The three SHOUT fill life layers (`led.shout_alive`, `led.shout_sparks`, `led.shout_charge`, 0..1). */
  lifeNow() { return LIFE_KEYS.map((k) => clamp(live(this.cfg, k), 0, 1)); }

  /** One of the three layers changed (Controls: alive fill, sparks and crackle, charge-up): SHOUT cuts to it now. */
  updateLife() {
    const v = this.lifeNow();
    if (this.fxLife && v.every((x, i) => x === this.fxLife[i])) return;
    this.fxLife = v;
    this.r?.set_shout_fx(...v); this.pv?.r.set_shout_fx(...v);
  }

  /** The SHOUT build-up (`led.shout_flicker` 0..1, `led.shout_flicker_dir` -1..1, `led.shout_electric` 0..1). */
  elecNow() { return ELEC_KEYS.map((k, i) => clamp(live(this.cfg, k), i === 1 ? -1 : 0, 1)); }

  /** Flicker, its direction or the electricity changed (Controls): SHOUT cuts to it now. */
  updateElec() {
    const v = this.elecNow();
    if (this.elec && v.every((x, i) => x === this.elec[i])) return;
    this.elec = v;
    this.r?.set_shout_elec(...v); this.pv?.r.set_shout_elec(...v);
  }

  meterScaleNow() { return clamp(live(this.cfg, 'led.shout_meter_shout_scale'), 0, 1); }

  /** `led.shout_meter_shout_scale` changed (the "Prominence over the points bar" slider): SHOUT cuts to it now. */
  updateMeterScale() {
    const v = this.meterScaleNow();
    if (v === this.meterScale) return;
    this.meterScale = v;
    this.r?.set_shout_meter_shout_scale(v); this.pv?.r.set_shout_meter_shout_scale(v);
  }

  shoutRedNow() { return clamp(live(this.cfg, 'led.fight_shout_red'), 0, 1); }

  /** `led.fight_shout_red` changed (the "Red shout bar in FIGHT" slider): FIGHT cuts to it now. */
  updateShoutRed() {
    const v = this.shoutRedNow();
    if (v === this.shoutRed) return;
    this.shoutRed = v;
    this.r?.set_fight_shout_red(v); this.pv?.r.set_fight_shout_red(v);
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
    if (this.mode === 'fight' && this.fightPin) return; // a fight in its own look is not cut by the global pin
    if (this.pin !== 'classic') this.picker.force(this.mode, this.pin);
    this.r.set_preset(this.pin); this.log('pinned');
  }

  /**
   * The FIGHT look (Yarden 9.12; saved with the picks as prefs.fightLook since 10.12, main.js / preset_select.js keep it): the preset FIGHT enters in, whatever the pin or the brain's rules say; '' / null / 'random' clears it. It is read when FIGHT starts:
   * set in any other state or during a fight it changes nothing on the strip until the next FIGHT entry (a running fight is never cut).
   */
  setFightPin(p) {
    const v = p == null || p === '' || p === 'random' ? null : String(p);
    if (v && v !== 'classic' && !PRESET_NAMES.includes(v)) throw new Error(`bad fight look ${p} (classic, ${PRESET_NAMES.join(', ')}, or '' for none)`);
    this.fightPin = v;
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
    return { pin: this.pinName, fightPin: this.fightPin, preset: showing, mode: this.mode, state: this.state, moment: this.mo ? this.mo.moment() : null, moments: this.moments, accent: this.lastAccent ?? null, barfull: this.lastBarFull ?? null, test: this.pv?.kind === 'effect' ? this.pv.id : null, meter: this.meterStatus() };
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

  /** 0.1 while a punch plays, coming back to 1 over 0.25 s after it: what the beat and drum lights are scaled by. */
  punchDuck() {
    const left = (this.punchUntil ?? 0) - performance.now() / 1000;
    return left > 0 ? 0.1 : Math.min(1, 0.1 + (0.9 * -left) / 0.25);
  }

  /** Milliseconds from now to the nearest beat of the song that is playing, -1 = no song / no grid (Punch v2's "on the beat": the brain's `BeatLayer::beat_distance_ms`). */
  beatDistanceMs() {
    const m = this.music?.(), b = m?.file ? this.beatGrids[m.file]?.beats : null;
    if (!b?.length || !Number.isFinite(m.t)) return -1;
    let lo = 0, hi = b.length - 1;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (b[mid] < m.t) lo = mid + 1; else hi = mid; }
    return Math.min(Math.abs(b[lo] - m.t), lo > 0 ? Math.abs(b[lo - 1] - m.t) : Infinity) * 1000;
  }

  /** `FightBarFull { n }` from the arena: the explosion (the bar refills from 0, play goes on; no preset cut). */
  fightBarFull(n) {
    if (!this.r || this.mode !== 'fight' || this.level('barfull') <= 0) return;
    // the effects in the gallery's bar-full role, all of them (none = no accent)
    const ids = this.fx.inRole('barfull');
    for (const id of ids) this.fireAccent(this.r, id, 90, this.level('barfull'));
    this.lastBarFull = ids;
    this.log(`FIGHT bar full (#${n}): ${ids.length ? ids.join(', ') : 'no accent'}`);
  }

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

  /**
   * A punch that counts (FIGHT): the `PunchScored` verdict (`scored` = the arena's scorePunch result: intensity, strong, timing)
   * to the LEDs; the arena adds the points to the FIGHT bar. Without one (brain mode) it is scored here without a timing bonus.
   */
  punch(power, scored) {
    if (this.r && this.mode === 'shout') { this.shoutPunch(power); return; }
    if (!this.r || this.mode !== 'fight') return;
    if (this.gate.punch && this.strength.punch > 0) {
      const sc = scored || scorePunch(this.cfg, power, 1);
      const pw = clamp(sc.intensity * this.strength.punch, 0, 100);
      this.r.set_beat_ms(this.beatDistanceMs()); // Punch v2's "on the beat" (led.punch_fx.v2); ignored while it is off
      // the base punch, always; a strong punch then gets the next effect in the gallery's strong role (none = no accent);
      // below it a medium punch is festive (Yarden 5.12): some echoes, sparks and the strong colour, growing with power
      if (!sc.strong && sc.festive > 0) this.r.punch_festive(pw, sc.festive, sc.timing > 1, this.cfg.timing_fall_sec ?? 1);
      else this.r.punch_scored(pw, false, sc.timing > 1, this.cfg.timing_fall_sec ?? 1);
      const acc = sc.strong && this.level('strong') > 0 ? this.fx.nextStrong() : null;
      if (acc) this.fireAccent(this.r, acc, pw, this.level('strong'));
      this.lastAccent = acc;
      this.mask.poke(performance.now() / 1000);
      // the beat and drum lights duck while the punch (flash, rise, fall) plays: the punch must read clean (Yarden 5.12)
      const k = clamp(sc.intensity * this.strength.punch, 0, 100) / 100, tu = 0.30 - 0.14 * k;
      this.punchUntil = performance.now() / 1000 + clamp(live(this.cfg, 'led.punch_flash_ms'), 20, 300) / 1000 + 2 * tu + 0.08; // fight_fx base_punch_sec
    }
    this.beat.punch(power); this.drumLayer.punch(power);
  }

  // ---------------------------------------------------------------- punches in SHOUT (tunable shout_punch, Yarden 10.12, simulator only)
  /** `shout_punch` (sim tunable, default on): a punch in SHOUT draws Punch v2 over the SHOUT frame. */
  shoutPunchOn() { return (this.cfg?.shout_punch ?? 1) >= 1; }

  /**
   * A punch in SHOUT (WARMING): the approved Punch v2 flash and ring, exactly as FIGHT draws them (same timing, ring height by power), over the
   * SHOUT bar. The SHOUT renderer has no punch layer, so a second renderer in FIGHT mode (`this.sp.r`) takes the punch; render() puts only its
   * Punch v2 layer over the finished SHOUT frame (`punch_v2_compose` with base = frame: no dance to shape, so nothing but the flash and the rings
   * is added). It is built at the first punch of a SHOUT and dropped ~2.5 s after the last one or when the stage changes, so SHOUT frames without
   * a punch are the same bytes as with the switch off. No points, no accents, no beat-dance kick: the arena counts nothing (main.js landPunch).
   */
  shoutPunch(power) {
    if (wasmError || !this.r || this.mode !== 'shout' || !this.shoutPunchOn()) return;
    if (!this.gate.punch || !(this.strength.punch > 0)) return;
    const sc = scorePunch(this.cfg, power, 1); // the punch's look only (intensity, festivity); its points go nowhere
    (this.sp ??= { r: null, q: [], idle: 0, n: 0 }).q.push(sc);
  }

  /** Drop the SHOUT punch renderer (stage change, switch off, its last ring done). */
  dropShoutPunch() { this.sp?.r?.free(); this.sp = null; }

  /** render() in SHOUT: queued punches into the FIGHT-mode renderer, then its Punch v2 layer over `cols` (the SHOUT frame as finished). */
  shoutPunchFrame(cols, n, dtc) {
    const sp = this.sp;
    if (!this.shoutPunchOn()) { this.dropShoutPunch(); return; }
    if (!sp.r || sp.n !== n) {
      sp.r?.free();
      // the FIGHT look's preset (its wave colour), the punch tunables (pushFightLook / pushFx), no red shout bar: it would paint over the SHOUT bar
      sp.r = this.renderer(n, 'fight', this.fightPin ?? this.r.preset()); sp.n = n;
      sp.r.set_fight_shout_red(0);
    }
    for (const sc of sp.q.splice(0)) { // as FIGHT feeds a punch (punch() below), without the timing bonus or an accent
      const pw = clamp(sc.intensity * this.strength.punch, 0, 100);
      sp.r.set_beat_ms(this.beatDistanceMs());
      if (!sc.strong && sc.festive > 0) sp.r.punch_festive(pw, sc.festive, false, this.cfg.timing_fall_sec ?? 1);
      else sp.r.punch_scored(pw, false, false, this.cfg.timing_fall_sec ?? 1);
      sp.idle = 0;
    }
    sp.r.energy(0, 1);
    sp.r.render_base(dtc); // advances the punch's clock; its own frame is not shown
    sp.r.set_v2_beat(NaN, NaN);
    for (let c = 0; c < cols.length; c++) sp.r.punch_v2_compose(c, Float32Array.from(cols[c]), cols[c]);
    if ((sp.idle += dtc) > 2.5) this.dropShoutPunch(); // Punch v2 draws a hit for 2 s at most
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
    if (this.r && ++this.meterFrames % 2 === 0) {
      this.pushShoutScoring(this.r);   // tuned thresholds follow live
      this.r.shout_level(this.gate.meter ? clamp(this.meter * this.strength.meter, 0, 1) : 0, this.gate.meter && Number.isFinite(f.db_above_floor) ? f.db_above_floor : 0);   // meter gate off = no voice for the LEDs, not even its dB
    }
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
    let frame, flash = false;
    // Punch v2 (led.punch_fx.v2, on by default since 8.12): the renderer gives the strip WITHOUT the punch, the dance is drawn over it below, then `punch_v2_compose` puts the punch over both
    const v2 = !!r && r.punch_v2_on();
    if (r) { r.energy(energy, maxEnergy); frame = v2 ? r.render_base(dtc) : r.render(dtc); flash = r.flash_active(); } // under a one-shot moment FIGHT keeps running (its punches, rage)
    // a punch flash is the whole strip and nothing else (Yarden 5.12): it wins over a moment and the beat layer too
    if (mo) { const m = mo.render(dtc); if (!flash) frame = m; }
    const n = rig.n, k = Math.min(this.columns, rig.cols.length);
    let sum = 0;
    for (let c = 0; c < k; c++) {
      const a = rig.cols[c], off = c * n * 3;
      for (let j = 0; j < n * 3; j++) { a[j] = frame[off + j] / 255; sum += frame[off + j]; }
    }
    const cols = rig.cols.slice(0, k);
    if (r) { // SHOUT / FIGHT (an idle look is scaled by Controls "Idle glow" in main.js, not by the background switch)
      // light.background is the SHOUT points bar only; the FIGHT ambient look is light.fightlook (BrainLeds.level('fightlook') -> the renderer)
      if (!pv && mode === 'shout' && !this.gate.background) scaleColumns(cols, this.mask.factor(performance.now() / 1000));
      scaleColumns(cols, pv ? (pv.kind === 'background' || pv.kind === 'fullbar' ? this.strength.background : 1) : (mode === 'shout' ? this.strength.background : 1));
    }
    this.lastLevel = sum / (255 * k * n * 3);
    const v2base = v2 ? cols.map((a) => Float32Array.from(a)) : null; // the strip before the dance
    // FIGHT, or any state while a song plays (the Music view's jukebox, Yarden 4.12)
    const song = pv ? null : this.music();
    if (!flash && (pv ? (pv.kind === 'beat' || pv.kind === 'drums') : (this.beatOn && (mode === 'fight' || song)))) {
      const m = pv ? { file: null, t: age } : song;
      const file = m ? m.file : null;
      const dtc = Math.min(Math.max(dt, 0), 0.25);
      if (pv) scaleLayer(cols, pv.kind === 'beat' ? this.strength.beat : this.strength.drums, () => pv.beat.apply(cols, n, m.t, dtc));
      else {
        if (file !== this.beatFile) { this.beatFile = file; const g = file ? this.beatGrids[file] : null; this.beat.setTrack(g); this.drumLayer.setTrack(g); }
        this.beat.punchReach = this.drumLayer.punchReach = mode === 'fight'; // FIGHT: punches drive the dance mode's reach
        // the activity meter (docs/GAME.md): the dance grows into the background with its level, in its palette, and ducks
        // less around punches while it is up (the brain: BeatLayer::set_activity before the frame; beatlayer.js is untouched,
        // only its style object and boost are set here)
        // Punch v2 (Yarden 9.12, third round): the height the last punch rings reached sets the dance (held 5 s, eased back), not the punch-rate
        // meter: `v2_dance()` = [level, weight, lift], the weight moves the style toward `v2_dance_targets()` (the brain: BeatLayer::set_activity)
        const vd = mode === 'fight' && v2 ? r.v2_dance() : null, dance = vd && vd.length === 3 ? vd : null;
        const level = mode === 'fight' && r ? (dance ? dance[1] : r.meter_background()) : 0;
        this.meterBeat(mode === 'fight' && r ? r : null, level, dance);
        const duck = v2 ? 1 : level > 0 ? r.meter_duck(this.punchDuck()) : this.punchDuck(); // Punch v2 kicks the dance instead of ducking it
        // with the meter up the dance's light moves in eased envelopes (fast attack, ~110 ms release), as in the brain:
        // the real strip flickered on its frame cuts (Yarden 5.12)
        const before = level > 0 ? cols.map((a) => Float32Array.from(a)) : null;
        this.drawBeat(cols, n, m ? m.t : null, dtc, this.beat, this.drumLayer, this.strength.beat * duck, this.strength.drums * duck);
        this.calm ??= new BackgroundEnvelope();
        if (before) cols.forEach((a, c) => this.calm.apply(c, before[c], a, dtc, level));
        else this.calm.reset();
      }
    }
    if (!pv && mode === 'shout' && this.sp) this.shoutPunchFrame(cols, n, dtc);
    if (v2) {
      // the dance level bounces with the beat (9.12 fourth round): the cut follows this frame's beat pulse (no song / no grid = none, no swing)
      const ph = !pv && this.beatOn && song ? this.beat.beatPhase(song.t) : null;
      r.set_v2_beat(ph ? ph[0] : NaN, ph ? ph[1] : NaN);
      cols.forEach((a, c) => {
        if (r.punch_v2_compose(c, v2base[c], a) || this.v2Warned?.has(c)) return;
        (this.v2Warned ??= new Set()).add(c);
        const m = `Punch v2: column ${c} not composed (the buffers do not fit or the strip is not built); shown without the punch`; console.warn(m); this.onLog?.(m);
      });
    }
    return true;
  }

  /**
   * The activity meter on the beat layer's style: each `meter_beat_targets` field moves from the style main.js set (kept in
   * `beatBase`) toward its target by `level`, the fallback colour follows the tier palette, the boost stays at least the lift.
   * Level 0 at fire leaves the style object exactly as main.js set it.
   */
  meterBeat(r, level, dance = null) {
    const b = this.beat;
    if (b.s !== this.beatLifted) this.beatBase = b.s; // main.js (applyBeatGates) set a new style
    const base = this.beatBase;
    const fb = r ? r.meter_beat_fallback() : [];
    if (dance) { // the boost the level's lift held up goes when the lift goes (a hold easing out), as the brain's BeatLayer::set_v2_dance
      const drop = (this.v2Lift ?? 0) - dance[2]; this.v2Lift = dance[2];
      if (drop > 0) for (const x of [this.beat, this.drumLayer]) x.boost = Math.max(0, x.boost - drop);
    } else this.v2Lift = 0;
    if (!r || (level <= 0 && fb.length === 0)) { b.s = base; this.beatLifted = base; return; }
    const s = { ...base };
    // Punch v2's dance level (`dance` = [level, weight, lift]): its own targets (the heights from the rings' level), else the meter's
    const targets = dance ? r.v2_dance_targets().map((x) => { const [k, v] = x.split('='); return [k, Math.fround(Number(v))]; }) : meterBeatTargets(r.meter_min_lit());
    for (const [k, v] of targets) if (typeof s[k] === 'number') s[k] = s[k] + (v - s[k]) * Math.min(1, Math.max(0, level));
    if (fb.length === 3) s.fallback = [fb[0], fb[1], fb[2]];
    b.s = s; this.beatLifted = s;
    const lift = dance ? dance[2] : r.meter_beat_lift();
    if (lift > 0) for (const x of [this.beat, this.drumLayer]) x.boost = Math.max(x.boost, Math.min(lift, s.boostMax ?? 1.6));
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
    this.meterBeat(null, 0); // the fight's activity meter no longer moves the dance
    this.beat.punchReach = this.drumLayer.punchReach = false; // the jukebox outside FIGHT: the full dance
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
    if (kind === 'fightlook') this.pushFx(pv.r, true); // the ▶ shows the look even while its switch is off
    this.pv = pv;
    return true;
  }

  /**
   * The gallery's test button: effect `id` once at punch `power`, on a scratch renderer, whatever the arena does (empty arena
   * included); the strip goes back to the current state's look after it. A base look plays a plain punch drawn in that look,
   * an accent plays alone. Only this effect: no timing segment, no ambient, no beat. Returns false when it cannot.
   */
  previewEffect(id, power, leds) {
    const base = BASE_LOOKS.includes(id);
    if (!this.picker || (!base && !ACCENT_IDS.includes(id))) return false;
    this.pv?.r.free();
    const p = this.pin || this.picker.current('fight');
    const t0 = performance.now() / 1000;
    const r = this.renderer(leds, 'fight', p);
    r.set_fx_levels(1, 1, 0, 1, 0);
    r.set_base_look(base ? id : this.fx.base);
    this.pv = { kind: 'effect', id, power: clamp(Number(power) || 55, 0, 100), base, mode: 'fight', r, t0, until: t0 + (id === 'explosion' || id.startsWith('sig:') ? 2.2 : 1.8), fired: false, energy: () => 0, beat: null, frames: 0 };
    this.history.unshift({ at: t0, mode: 'fight', preset: r.preset(), what: `gallery test: ${id} at ${this.pv.power}` });
    if (this.history.length > 8) this.history.length = 8;
    return true;
  }

  /** A base-look test: the punch as the fight draws it at that power, festive between `festive_from_power` and the strong tier. */
  previewBase(pv) {
    const f = punchFestivity(this.cfg, pv.power);
    if (f > 0 && f < 1) pv.r.punch_festive(pv.power, f, false, 1); else pv.r.punch_scored(pv.power, false, false, 1);
  }

  /** The scripted inputs of a preview at `age` seconds. */
  stepPreview(pv, age) {
    const s = this.strength;
    if (pv.kind === 'shout' && !pv.fired) { pv.fired = true; if (s.shout > 0) pv.r.shout(s.shout); }
    else if (pv.kind === 'punch' && !pv.fired) { pv.fired = true; if (s.punch > 0) pv.r.punch(clamp(70 * s.punch, 0, 100)); }
    else if (pv.kind === 'flash' && !pv.fired) { pv.fired = true; pv.r.punch_scored(50, false, false, this.cfg.timing_fall_sec ?? 1); }
    else if (pv.kind === 'strong' && !pv.fired) { pv.fired = true; pv.r.punch_scored(90, true, false, this.cfg.timing_fall_sec ?? 1); }
    else if (pv.kind === 'explosion' && !pv.fired) { pv.fired = true; pv.r.burst(1); }
    else if (pv.kind === 'effect' && !pv.fired) { pv.fired = true; if (pv.base) this.previewBase(pv); else this.fireAccent(pv.r, pv.id, pv.power, 1); }
    else if (pv.kind === 'timing') { // a punch, then a second one exactly as its segment reaches the end: the cue
      const fall = this.cfg.timing_fall_sec ?? 1;
      if (!pv.fired) { pv.fired = true; pv.r.punch_scored(40, false, false, fall); }
      else if (!pv.second && age >= fall) { pv.second = true; pv.r.punch_scored(50, false, true, fall); }
    }
    else if (pv.kind === 'meter' && ++pv.frames % 2 === 0) pv.r.shout_level(clamp(Math.sin(Math.min(1, age / 2.4) * Math.PI) * s.meter, 0, 1), 0);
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
  fightlook: { mode: 'fight', dur: 4, energy: () => 0 },
  flash: { mode: 'fight', dur: 1.5, energy: () => 0 },
  strong: { mode: 'fight', dur: 1.8, energy: () => 0 },
  explosion: { mode: 'fight', dur: 2, energy: () => 0 },
  timing: { mode: 'fight', dur: 3, energy: () => 0 },
  beat: { mode: 'fight', dur: 6, energy: () => 0 },
  drums: { mode: 'fight', dur: 6, energy: () => 0 },
};

/** music/beats.json (beat times per track, music/beats.py); {} when the repo folder is not served. */
async function loadBeats(base = '../../music/') {
  try { const r = await fetch(base + 'beats.json', { cache: 'no-store' }); return r.ok ? await r.json() : {}; } catch { return {}; }
}
