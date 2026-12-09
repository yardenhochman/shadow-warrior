// The FIGHT activity meter in JS (Yarden 6.12: "the more the participant hits, the more effects, like in SHOUT"), a port of
// brain-rs/led/src/meter.rs (read its module doc): same constants, same update order, so the lab's tiers come and go at the
// game's times (checked against the Rust tests' numbers by simulator/web/lab/test/meter_check.mjs).
// Rust runs in f32, this in f64: the level can differ in the 6th digit, never by a frame of tier timing that matters.
//
// The lab's params (effects/fight.js) feed `style` (the game keys led.meter_* / led.fullstrip_*) and `consts` (what the Rust
// code holds as constants: the tier thresholds, the activity decay and target divisor, the heavy / hook / full power, the full
// strip's hold, the palette fade). Defaults are the game's current values.
// Per-effect settings (tierset.js: on / off, meter-level range, weakest punch, brightness, colours of each tier effect, the palette
// shifts and the dance's growth) ride in `consts.fx`; at their defaults the meter behaves exactly as meter.rs. Two lab-only parkings
// (Yarden 6.12): `consts.fillManual` parks the full-strip follower (`full`, how full the dance is) at `consts.fillLevel`, no drain; the level
// keeps coming from the punches and the max tier caps it as in the game, so the palette stays the scene's own. `consts.manual` (advanced)
// parks the activity level at `consts.manualLevel` to see a stage's palette and effects, which the game's max tier 1 never shows.
import { EFFECTS, FX_DEFAULTS, fxOf } from './tierset.js';

export const METER_DEFAULTS = {
  maxTier: 1, fillSec: 20, drainSec: 3, fullSec: 3, fullDrainSec: 4, fullMinLit: 0.6, // MeterStyle::default (config.yaml led.*)
};
/** meter.rs constants, the lab's defaults (each is a param of effects/fight.js). */
export const METER_CONSTS = {
  tierAt1: 0.2, tierAt2: 0.5, tierAt3: 0.8, // TIER_AT
  hyst: 0.05, // TIER_HYST
  activityTau: 1.5, // ACTIVITY_TAU
  activityFull: 2, // ACTIVITY_FULL
  fadeSec: 1, // FADE_SEC
  // HEAVY_POWER (75) and HOOK_POWER (45) are the per-effect defaults of tierset.js now (each effect has its own weakest punch)
  manual: false, manualLevel: 0, fillManual: false, fillLevel: 0, fx: FX_DEFAULTS,
  fullPower: 30, // FULL_POWER
  fullHoldSec: 1.25, // FULL_HOLD_SEC
};
/** The meter's tunables / constants from the FIGHT tab's params (effects/fight.js keys). */
export const meterStyleOf = (p) => ({ maxTier: p.maxTier, fillSec: p.fillSec, drainSec: p.drainSec, fullSec: p.fullSec, fullDrainSec: p.fullDrainSec, fullMinLit: p.fullMinLit });
/** `manual`: { fillOn, fill } parks the dance's fill; { on, level } parks the activity level (the advanced stage preview). */
export const meterConstsOf = (p, manual = null) => ({ tierAt1: p.tierAt1, tierAt2: p.tierAt2, tierAt3: p.tierAt3, hyst: p.hyst, activityTau: p.activityTau, activityFull: p.activityFull, fadeSec: p.fadeSec, fullPower: p.fullPower, fullHoldSec: p.fullHoldSec,
  fx: fxOf(p), manual: !!manual?.on, manualLevel: manual?.level ?? 0, fillManual: !!manual?.fillOn, fillLevel: manual?.fill ?? 0 });
/** The game's config keys (brain-rs config.yaml `led.*`, the sim's config.js keys) for the same tunables: what the A side (Rust) gets. */
export const meterCfgOf = (p) => ({ meter_max_tier: p.maxTier, meter_fill_sec: p.fillSec, meter_drain_sec: p.drainSec, fullstrip_sec: p.fullSec, fullstrip_drain_sec: p.fullDrainSec, fullstrip_min_lit: p.fullMinLit });
export const BEAT_LIFT_FULL = 0.6, DUCK_FULL = 0.85;
export const BEAT_FALLBACK = [1, 0.32, 0.06]; // beatlayer.js ember
/** Tier 2 / 3 punch colours (meter.rs ARCADE / STORM). */
export const ARCADE = { base: [0.25, 1, 0.15], strong: [1, 0.93, 0.1] };
export const STORM = { base: [0.2, 0.32, 1], strong: [0.5, 0.75, 1] };
export const TIER_NAMES = ['אש (בסיס)', 'אש + טבעת חום', 'ארקייד', 'סערה / ניאון'];
export const PALETTE_NAMES = ['אש', 'ארקייד', 'סערה'];

const clampN = (x, lo, hi, def) => (Number.isFinite(x) ? Math.min(hi, Math.max(lo, x)) : def);
/** MeterStyle::clamped: tier 0..3, fill 2..120 s, drain 0.5..30 s, full strip 0.5..30 s, its drain 1.5..30 s, min lit 0..1. */
export function clampedStyle(s) {
  const d = METER_DEFAULTS;
  return {
    maxTier: Math.min(3, Math.max(0, Math.round(Number.isFinite(s.maxTier) ? s.maxTier : d.maxTier))),
    fillSec: clampN(s.fillSec, 2, 120, d.fillSec), drainSec: clampN(s.drainSec, 0.5, 30, d.drainSec),
    fullSec: clampN(s.fullSec, 0.5, 30, d.fullSec), fullDrainSec: clampN(s.fullDrainSec, 1.5, 30, d.fullDrainSec), fullMinLit: clampN(s.fullMinLit, 0, 1, d.fullMinLit),
  };
}

/** consts.fx over the defaults (a partial `fx` is fine). */
const mergeFx = (fx) => Object.fromEntries(Object.entries(FX_DEFAULTS).map(([k, d]) => [k, { ...d, ...(fx?.[k] || {}) }]));

export class ActivityMeter {
  constructor(style = METER_DEFAULTS, consts = METER_CONSTS) {
    this.activity = 0; this.level = 0; this.full = 0; this.since = Infinity; this.rawTier = 0; this.weights = [1, 0, 0];
    this.heavies = 0; this.hooks = 0;
    this.flags = new Map(); this.gates = {}; this.growGate = 1; this.cut = false; // gates: which effect / palette / growth ranges the level is in now
    this.setStyle(style, consts);
  }
  setStyle(style, consts) {
    this.c = { ...METER_CONSTS, ...(consts || this.c) }; this.fx = mergeFx(this.c.fx); this.style = clampedStyle(style);
    if (this.c.manual) this.style.maxTier = 3; // a parked LEVEL (advanced) is the explicit choice: the max tier does not cut it. A parked fill leaves it alone.
  }
  /** The tier that shows: from the level (with hysteresis), capped at maxTier. */
  get tier() { return Math.min(this.rawTier, this.style.maxTier); }
  /** Palette weights [arcade, storm] (the rest is the scene's own colours). */
  get palette() { return [this.weights[1], this.weights[2]]; }
  /** How far the beat dance grows into the background 0..1: the full-strip follower through a smoothstep (0 at max tier 0). */
  get background() {
    if (this.style.maxTier === 0) return 0;
    const x = Math.min(1, Math.max(0, this.full));
    return x * x * (3 - 2 * x) * this.growGate;
  }

  /** A punch of scored intensity `power` 0..100 (`strong`: the scoring's strong tier). Returns the accents the tier adds, in the order to
   *  play them: [{ preset: 'inferno'|'retro'|'storm', tier: 'hook'|'heavy', kind, gain, fx, cols }]. Which ones: the effects whose range
   *  holds the level now (this.gates), that are on and whose weakest punch it reaches: the heat ring; ONE heavy, the kinds in turn (as
   *  meter.rs does, an effect that is off / out of range / too strong for this punch is skipped); and, when no heavy fired, ONE hook. */
  punch(power, strong) {
    if (!Number.isFinite(power)) return [];
    const c = this.c, p = Math.min(100, Math.max(0, power)), g = this.gates, fx = this.fx;
    this.activity += (p / 100) * (p / 100);
    if (p >= c.fullPower) this.since = 0;
    const out = [], mk = (e) => ({ preset: e.preset, tier: e.tier, kind: e.kind, gain: e.base * fx[e.key].gain, fx: e.key, cols: fx[e.key].cols });
    const can = (e) => g[e.key] && p >= fx[e.key].power;
    for (const e of EFFECTS) if (e.cat === 'heat' && g[e.key] && (p >= fx[e.key].power || (fx[e.key].strong > 0 && strong))) out.push(mk(e)); // "Heat ring"
    // a rotation over the kinds; two effects of one kind (arcade and storm ranges overlapping): the one of the higher stage
    const rotate = (cat, kinds, turn) => {
      for (let i = 0; i < kinds; i++) {
        const kind = (turn + i) % kinds, pick = EFFECTS.filter((e) => e.cat === cat && e.kind === kind && can(e)).sort((a, b) => fx[b.key].from - fx[a.key].from)[0];
        if (pick) return { e: pick, next: kind + 1 };
      }
      return null;
    };
    const heavy = rotate('heavy', 3, this.heavies);
    if (heavy) { out.push(mk(heavy.e)); this.heavies = heavy.next; } else {
      const hook = rotate('hook', 2, this.hooks);
      if (hook) { out.push(mk(hook.e)); this.hooks = hook.next; }
    }
    return out;
  }

  /** Is `level` inside the effect's range? The boundaries have the hysteresis (a boundary crossed upward counts until the level is `hyst`
   *  below it), as the game's tiers have; `to` >= 1 = no upper boundary, `from` <= 0 = no lower. */
  inRange(f) { return !!f.on && !this.cut && (f.from <= 0 || this.flags.get(f.from)) && (f.to >= 1 || !this.flags.get(f.to)); }

  /** Advance by dt seconds: the activity fades, the level moves toward it (or is parked, in manual mode), the tier, the effect ranges and
   *  the palette follow. */
  advance(dt) {
    dt = Number.isFinite(dt) ? Math.max(0, dt) : 0;
    const s = this.style, c = this.c, man = !!c.manual;
    this.activity *= Math.exp(-dt / c.activityTau);
    if (this.activity < 1e-4) this.activity = 0;
    // the full-strip follower: up while the last punch is recent, then down so it is empty fullDrainSec after it
    this.since += dt;
    this.full = this.since <= c.fullHoldSec ? Math.min(1, this.full + dt / s.fullSec) : Math.max(0, this.full - dt / Math.max(0.25, s.fullDrainSec - c.fullHoldSec));
    const target = Math.min(1, Math.max(0, this.activity / c.activityFull));
    if (man) this.level = Math.min(1, Math.max(0, Number.isFinite(c.manualLevel) ? c.manualLevel : 0));
    if (c.fillManual) this.full = Math.min(1, Math.max(0, Number.isFinite(c.fillLevel) ? c.fillLevel : 0)); // parked: no rise, no drain (Yarden 6.12)
    if (!man) this.level = target > this.level ? Math.min(target, this.level + dt / s.fillSec) : Math.max(target, this.level - dt / s.drainSec);
    const at = [c.tierAt1, c.tierAt2, c.tierAt3], hyst = man ? 0 : c.hyst;
    while (this.rawTier < 3 && this.level >= at[this.rawTier]) this.rawTier++;
    while (this.rawTier > 0 && this.level < at[this.rawTier - 1] - hyst) this.rawTier--;
    // the level the effects' ranges see: the game's max tier cuts it just below the next tier's threshold (max tier 0: nothing plays)
    this.cut = s.maxTier === 0;
    const eff = s.maxTier < 3 ? Math.min(this.level, at[s.maxTier] - 1e-6) : this.level, flags = new Map();
    for (const f of Object.values(this.fx)) for (const b of [f.from, f.to]) if (b > 0 && b < 1 && !flags.has(b)) flags.set(b, eff >= b ? true : eff < b - hyst ? false : !!this.flags.get(b));
    this.flags = flags;
    this.gates = Object.fromEntries(Object.entries(this.fx).map(([k, f]) => [k, this.inRange(f)]));
    // the dance grows into the strip only inside its range (eased over 0.4 s, so leaving the range is not a jump)
    const gw = this.gates.grow ? 1 : 0;
    this.growGate = gw > this.growGate ? Math.min(gw, this.growGate + dt / 0.4) : Math.max(gw, this.growGate - dt / 0.4);
    // crossfade toward the palette of the range the level is in: its weight grows linearly, the others shrink in proportion
    const want = this.gates.palStorm ? 2 : this.gates.palArcade ? 1 : 0;
    if (this.weights[want] < 1) {
      const w = Math.min(1, this.weights[want] + dt / Math.max(1e-3, c.fadeSec));
      const others = [0, 1, 2].filter((i) => i !== want), rest = others.reduce((a, i) => a + this.weights[i], 0);
      for (const i of others) this.weights[i] = rest > 0 ? (this.weights[i] * (1 - w)) / rest : 0;
      this.weights[want] = w;
      if (w >= 1) { this.weights = [0, 0, 0]; this.weights[want] = 1; }
    }
  }
}

/** meter.rs mix_palette: the punch colours with the palette weights [arcade, storm], the rest is `own` ({base, strong}). */
export function mixPalette(own, w) {
  if (w[0] <= 0 && w[1] <= 0) return own;
  const w0 = Math.max(0, 1 - w[0] - w[1]);
  const m = (a, b, c) => [0, 1, 2].map((i) => a[i] * w0 + b[i] * w[0] + c[i] * w[1]);
  return { base: m(own.base, ARCADE.base, STORM.base), strong: m(own.strong, ARCADE.strong, STORM.strong) };
}
/** meter.rs beat_lift: the dance's minimum punch boost at meter level. */
export const beatLift = (level) => BEAT_LIFT_FULL * Math.min(1, Math.max(0, level));
/** meter.rs beat_field: a style field moved from its own value toward its target by level. */
export const beatField = (own, target, level) => { const k = Math.min(1, Math.max(0, level)); return own + (target - own) * k; };
/** meter.rs beat_fallback: the dance's fallback colour in the palette (null at fire: the dance keeps its own). The game mixes from the
 *  ember; the lab passes the scene's colour as `own`, as its dance does. */
export const beatFallback = (w, own = BEAT_FALLBACK) => (w[0] === 0 && w[1] === 0 ? null : mixPalette({ base: own, strong: own }, w).base);
/** meter.rs duck_with: the beat duck while a punch plays (the plain duck 0.1 .. 1) at the background level. */
export const duckWith = (duck, level) => Math.max(duck, DUCK_FULL * Math.min(1, Math.max(0, level)));
/** meter.rs REST_HEIGHT: the dance rests at this share of the strip at a full meter and peaks to the whole strip on beats (Yarden 9.12). */
export const REST_HEIGHT = Math.fround(0.8); // f32, as the wasm hands it to brainleds.js
/** meter.rs beat_targets(min_lit): the beat style fields the background level moves, and where it moves them. */
export function beatTargets(minLit) {
  const m = Number.isFinite(minLit) ? Math.min(1, Math.max(0, minLit)) : 0;
  return [['floor', REST_HEIGHT], ['reach', Math.fround(0.45)], ['boostReach', 0.15], ['liftKnee', Math.fround(0.4)], ['rest', m * 0.5], ['pump', 1], ['kickH', 0.6], ['zoneTint', 0.85],
    ['danceFightLo', REST_HEIGHT], ['danceFightHi', 1], ['danceFightLoPunch', REST_HEIGHT], ['danceFightDim', 1], ['danceFightBeatDim', m], ['danceFightBed', m]];
}

/** meter.rs dance_targets(min_lit, level, gap): Punch v2's dance level on the beat style (the heights from the rings' level: rest `gap` below it, the dance mode's
 *  beat peak at it; everything else as beatTargets). */
export function danceTargets(minLit, level, gap) {
  const l = Math.fround(Number.isFinite(level) ? Math.min(1, Math.max(0, level)) : 0), rest = Math.fround(Math.max(0, l - (Number.isFinite(gap) ? Math.max(0, gap) : 0)));
  return beatTargets(minLit).map(([k, v]) => [k, k === 'floor' || k === 'danceFightLo' || k === 'danceFightLoPunch' ? rest : k === 'danceFightHi' ? l : v]);
}

/** meter.rs ENV_*: the background's eased light (fast attack, ~110 ms release), used while the meter background is up. */
const ENV_ATTACK = 0.035, ENV_RELEASE = 0.11, ENV_FULL_AT = 0.2, ENV_MAX_RISE = 5;
/** BackgroundEnvelope: per strip (column) buffer; apply(col, before, after, dt, level) replaces `after` by before + the eased dance light. */
export class BackgroundEnvelope {
  constructor() { this.env = new Map(); }
  reset() { this.env.clear(); }
  apply(col, before, after, dt, level) {
    let env = this.env.get(col);
    if (!env || env.length !== after.length) { env = Float32Array.from(after, (a, i) => a - before[i]); this.env.set(col, env); }
    const w = Math.min(1, Math.max(0, level / ENV_FULL_AT)), up = 1 - Math.exp(-dt / ENV_ATTACK), down = 1 - Math.exp(-dt / ENV_RELEASE), maxRise = ENV_MAX_RISE * dt;
    for (let i = 0; i < after.length; i++) {
      const raw = after[i] - before[i];
      env[i] += raw > env[i] ? Math.min((raw - env[i]) * up, maxRise) : (raw - env[i]) * down;
      if (w > 0) after[i] = Math.min(1, Math.max(0, before[i] + raw + (env[i] - raw) * w));
    }
  }
}
