// The lab's "current" side: today's look for each stage, rendered by the same code the PC engine runs (js/brainleds.js on the
// brain-rs/led wasm build, js/beatlayer.js) with the engine's live tunables, then cut to one strip the way the engine does
// (live.js stripFrame: SHOUT = column 0, FIGHT = brightest of the five columns, then the out_release_ms envelope in FIGHT only).
// What differs from the engine: the inputs are the lab's (sliders, punch buttons, a beat grid without audio), the Controls
// strengths are 1, and the K.O. tab's punch fills the FIGHT bar, so the game's bar-full explosion (Rust) plays after its rise.
import { BrainLeds, brainLedError } from '../js/brainleds.js';
import { ArenaState } from '../js/state_machine.js';
import { scorePunch } from '../js/scoring.js';
import { stripFrame } from '../js/live.js';
import { OutputSmoother } from '../js/led-wasm/shadow_warrior_led_wasm.js';
import { beatStyle, BEAT_STYLE } from '../js/beatlayer.js';
import { shoutDb } from './shoutdb.js';

const FIGHTISH = new Set(['fight', 'punch', 'rise', 'flash', 'fullstrip', 'ko']);

export class Current {
  /** stage: a lab stage id; cfg: live tunables (config.js keys); ctl: engine Controls state or null; scene: preset name. */
  constructor(stage, cfg, ctl, scene) {
    cfg = { ...cfg }; // ours: setMeter() writes the lab's meter tunables into it
    this.stage = stage; this.cfg = cfg; this.ctl = ctl || {}; this.scene = scene;
    this.n = 180;
    this.rig = { n: this.n, cols: Array.from({ length: 5 }, () => new Float32Array(this.n * 3)) };
    this.buf = new Uint8Array(this.n * 3);
    this.bl = new BrainLeds(cfg);
    this.bl.pin = scene || null;
    this.seen = -1; this.shoutSeen = -1; this.smoother = null;
    const c = cfg;
    if (FIGHTISH.has(stage)) {
      this.bl.enter(ArenaState.Fight, this.n);
      const on = (k) => this.ctl[k] !== false;
      this.bl.beatOn = on('light.beat') && c.beat_dance >= 1 && (stage === 'fight' || stage === 'punch' || stage === 'fullstrip' || stage === 'ko');
      this.bl.beat.s = { ...beatStyle(['', '', 'stronger', 'subtler', 'flash', 'mix', 'smooth'][c.beat_dance] || ''), mixFlash: c.beat_flash_mix, smoothness: c.beat_smooth, danceHat: BEAT_STYLE.danceHat * (c.hat_sparkle ?? 1) };
      this.bl.beat.drums = on('light.drums') ? (c.drum_hits ?? 0) : 0;
    } else if (stage === 'shout') this.bl.enter(ArenaState.Warming, this.n);
  }

  get error() { return brainLedError(); }

  /** The FIGHT meter's game keys (meter.js meterCfgOf: meter_max_tier, meter_fill_sec, ...) from the lab's params: the Rust meter runs with
   *  the same knobs as the JS port, so the two can be compared (the engine's constants stay Rust's). */
  setMeter(keys) {
    let changed = false;
    for (const [k, v] of Object.entries(keys)) if (this.cfg[k] !== v) { this.cfg[k] = v; changed = true; }
    if (changed && this.bl.r) this.bl.pushFx(this.bl.r);
  }
  /** The Rust meter's readout ({level, tier, palette, background}) or null. */
  meterStatus() { return this.bl.meterStatus?.() ?? null; }

  /** One frame at lab time t (inputs as the protos get them) -> screen bytes for the strip (LED 0 first). */
  render(t, inp) {
    const { bl, rig, cfg } = this;
    const dt = Math.min(0.25, Math.max(0, inp.dt));
    let column = 0, smooth = false;
    if (this.stage === 'standby') bl.standbyFrame(rig, inp.elapsed);
    else if (this.stage === 'cooldown') { bl.lastFightPreset = this.scene || 'classic'; bl.cooldownFrame(rig, inp.progress, inp.elapsed); }
    else if (this.stage === 'shout') {
      for (const s of inp.shouts) if (s.id > this.shoutSeen) { this.shoutSeen = s.id; bl.shout({ intensity: s.intensity }); }
      // the dB the game gives shout_level is what lifts the white head (the shout multiplier is the scoring's modifier of that dB):
      // the lab's input is the multiplier, so hand the renderer the dB that scoring maps back to it (the inverse of ShoutScoring::modifier)
      if (bl.r) bl.r.shout_level(Math.max(0, Math.min(1, inp.level)), shoutDb(cfg, inp.mult));
      bl.render(dt, rig, inp.energy, 1);
    } else {
      if (inp.beat?.grid && !bl.beatGrids.lab) { bl.beatGrids = { lab: inp.beat.grid }; bl.beatFile = undefined; }
      bl.music = () => (inp.beat?.grid ? { file: 'lab', t: inp.beat.t } : null);
      for (const p of inp.punches) if (p.id > this.seen) { this.seen = p.id; bl.punch(p.power, scorePunch(cfg, p.power, 1)); if (p.burst) bl.fightBarFull(1); } // the K.O. tab's punch fills the bar: the game's bar-full explosion
      bl.render(dt, rig, 0, 1);
      column = null; smooth = true;
    }
    stripFrame(rig, this.n, false, this.buf, 'one', column);
    if (smooth && ((cfg.out_release_ms ?? 0) > 0 || (cfg.out_floor ?? 0) > 0)) {
      if (!this.smoother) this.smoother = new OutputSmoother(cfg.out_release_ms ?? 0, Math.round(cfg.out_floor ?? 0));
      this.buf.set(this.smoother.apply(this.buf, Math.max(0.001, dt)));
    }
    return this.buf;
  }

  free() { try { this.bl.r?.free(); this.bl.sb?.r.free(); this.bl.cd?.r.free(); this.smoother?.free?.(); } catch { /* gone */ } }
}
