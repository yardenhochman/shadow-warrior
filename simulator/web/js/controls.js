// Controls panel model (pure: no DOM, no globals, so node can test it).
// Every audible or visible layer of the simulator is one "item" with an on/off state; items are
// grouped, tagged and searchable. Presets are just item->boolean maps ("which layers are on").
//
// Layers and what gates them (wired in main.js / brainleds.js / sfx.js):
//   sound.*           the Mixer channel's on flag (sfx.mix[id].on, gain 0 and no playback_active when music is off)
//   light.shout       BrainLeds.shout -> LedRenderer.shout (and rig.shout in the design sandbox)
//   light.meter       BrainLeds.meterFrame -> shout_level (the live voice meter), 0 when off; its sliders are the
//                     brain's led.shout_meter_shout_scale and audio.shout_meter_shout_lo_db / _hi_db / shout_meter_release_ms
//   light.punch       BrainLeds.punch -> LedRenderer.punch (and rig.punch in the design sandbox)
//   light.beat/drums  BrainLeds.beatOn / beat.drums (together with the beat_dance / drum_hits tunables)
//   light.background  masks the renderer frame (SHOUT bar / FIGHT look) except just after a shout or punch
//   light.idle/cooldown  the IDLE glow and COOLDOWN fire (renderBrainWled) are blanked
//   light.fightstart/victory  the design sandbox's fight-start flash and victory finale (and, with leds.moments, the preset's)
//   leds.moments      BrainLeds.moments: the preset's idle look, fight start and victory (MomentRenderer); off by default

import { PICKS } from './picks_load.js';

export const STORAGE_KEY = 'sw-sim-controls-v1';

/** Tag chips shown in the filter bar, in this order. */
export const TAGS = ['sound', 'lights', 'music', 'shout', 'punch', 'ambience', 'flow', 'input', 'tuning'];

export const GROUPS = [
  { id: 'preset', name: 'LED effect preset', desc: 'Which effect preset the LED columns use, and whether it also draws the idle, fight-start and victory looks. On a phone or the Mac it switches the PC engine\'s strip.' },
  { id: 'reactions', name: 'Reactions', desc: 'What shouting and punching trigger: the sounds and the lights.' },
  { id: 'shoutmeter', name: 'Shout meter', desc: 'SHOUT on the LEDs: the points bar that fills as people shout, and the live voice level over it.' },
  { id: 'music', name: 'Music', desc: 'The fight music and the lights that dance with it.' },
  { id: 'ambience', name: 'Ambience', desc: 'Background sound while nobody fights: night wind and the heartbeat.' },
  { id: 'flow', name: 'Game flow', desc: 'One-off moments: fight start, knock-out, victory and defeat.' },
  { id: 'base', name: 'Base LED looks', desc: 'The LEDs when nothing is reacting: idle glow and cooldown fire. The points bar and FIGHT look are under Shout meter.' },
  { id: 'input', name: 'Input', desc: 'How you give the game shouts and punches.', noMaster: true },
  { id: 'tuning', name: 'Game tuning', desc: 'How the game plays: timers, energy, health, shout detection.', noMaster: true },
];

/**
 * Toggleable layers. `kind`: sound (a Mixer channel) or light. `sandbox`: only visible in the design sandbox.
 * `mixId`: the Mixer channel. `slider`: an existing tunable shown under the item; `sliders`: several, each
 * { key, name, help } (name / help relabel the tunable). `strengthLabel`: the strength slider's label.
 * `preview2`: a second ▶ preview button { id, name, title } (main.js LIGHT_PREVIEWS[id]).
 */
export const ITEMS = [
  { id: 'sound.shout', group: 'reactions', name: 'Shout chime', desc: 'The chime that plays on every detected shout.', tags: ['sound', 'shout'], mixId: 'shout' },
  { id: 'light.shout', group: 'reactions', name: 'Shout flash on the LEDs', desc: 'The burst the LED columns show when a shout is detected.', tags: ['lights', 'shout'] },
  { id: 'sound.punch', group: 'reactions', name: 'Punch sound', desc: 'The thump or crack of every punch.', tags: ['sound', 'punch'], mixId: 'punch', select: 'impactSel' },
  { id: 'light.punch', group: 'reactions', name: 'Punch lights', desc: 'The effect the LED columns draw for each punch. Strength slider = how bright punch lights and screen flashes are.', tags: ['lights', 'punch'], slider: 'hit_fx_intensity' },

  { id: 'light.background', group: 'shoutmeter', name: 'Points bar (and FIGHT look)', strengthLabel: 'Brightness',
    desc: 'The red-to-amber bar that fills with the points people earn by shouting, and flashes white when full (then the fight starts). The same switch covers the FIGHT look. Off shows it only for a moment after a shout or punch. Brightness dims the whole SHOUT frame, voice level included.',
    tags: ['lights', 'shout', 'flow'],
    preview2: { id: 'fullbar', name: 'Full bar moment', title: 'Play the moment the points bar is full: the whole bar flashes white for 3 s (in the game the fight starts right then)' } },
  { id: 'light.meter', group: 'shoutmeter', name: 'Voice level on the LEDs', strengthLabel: 'Height',
    desc: 'The cyan level that rises from the bottom of the column with how loud people shout right now, over the points bar. Height stretches it (100% = the brain\'s).',
    tags: ['lights', 'shout'],
    sliders: [
      { key: 'shout_fill_boost', name: 'Points bar fill brightness', help: 'How bright the filled part of the points bar is, with a bright leading edge: 1 (default) = full brightness of the effect\'s own colour, 0 = the effect\'s dimmer bar, up to 2 = whiter and brighter edge. The voice level stays secondary.' },
      { key: 'shout_low_flame', name: 'Low flame above the bar', help: 'The small flame above the points bar that follows any sound, speech included, and rises on a shout. 0 = off, 1 = default, 2 = stronger.' },
      { key: 'shout_meter_shout_scale', name: 'Prominence over the points bar', help: 'How strongly the cyan voice level shows over the points bar. 0.4 (default) lets the points bar lead; 1 = full brightness; 0 = hidden.' },
      { key: 'shout_meter_shout_lo_db', name: 'Sensitivity: starts at', help: 'Loudness above the room noise where the voice level starts to rise. Lower = quieter voices show.' },
      { key: 'shout_meter_shout_hi_db', name: 'Sensitivity: full at', help: 'Loudness above the room noise where it reaches the top of the column. Lower = it fills more easily.' },
      { key: 'shout_meter_release_ms', name: 'Fall speed', help: 'How quickly the level drops once the shouting stops, in ms. Lower = falls faster.' },
    ] },

  { id: 'sound.music', group: 'music', name: 'Fight music', desc: 'The playlist (or synth loop) that plays during a fight. Off keeps it running silently so the lights can still dance.', tags: ['sound', 'music'], mixId: 'music' },
  { id: 'light.beat', group: 'music', name: 'Lights dance to the beat', desc: 'Lower lights pump with the music beat during a fight (card 930). Needs music playing, even muted.', tags: ['lights', 'music'], slider: 'beat_dance',
    sliders: [{ key: 'beat_flash_mix', name: 'Mix: swell vs wave', help: 'For mode 5 (mix): 0 = only the pumping wave, 0.5 = both full, 1 = only the whole-strip swell.' },
      { key: 'beat_smooth', name: 'Smoothness', help: 'For modes 5 (mix) and 6 (smooth): 0 = livelier swells, 1 = calm, slow swells and colour changes.' }] },
  { id: 'light.drums', group: 'music', name: 'Lights hit with the drums', desc: 'Kicks flash the lower lights and snares shoot a streak up the outer columns. Needs the beat dance on.', tags: ['lights', 'music'], slider: 'drum_hits' },

  { id: 'sound.wind', group: 'ambience', name: 'Night wind', desc: 'Soft wind and crickets while the arena is idle and nobody is here.', tags: ['sound', 'ambience'], mixId: 'wind' },
  { id: 'sound.heart', group: 'ambience', name: 'Heartbeat before the fight times out', desc: 'A slow heartbeat when nobody has punched for a while and the fight is about to end. It starts at half volume and fades away by the moment the fight ends; a punch stops it.', tags: ['sound', 'ambience', 'punch'], mixId: 'heart' },
  { id: 'sound.heartwarm', group: 'ambience', name: 'Heartbeat while warming up', desc: 'A heartbeat while the shadow warms up; it speeds up and grows louder as the shout bar fills. Off by default.', tags: ['sound', 'ambience', 'shout'], defaultOff: true },

  { id: 'sound.open', group: 'flow', name: 'Fight start sound', desc: 'The opening sound when the shout bar fills and the fight begins.', tags: ['sound', 'flow'], mixId: 'open', select: 'openSel' },
  { id: 'sound.ko', group: 'flow', name: 'Knock-out sound', desc: 'The sting when the shadow is knocked out.', tags: ['sound', 'flow'], mixId: 'ko' },
  { id: 'sound.victory', group: 'flow', name: 'Victory fanfare', desc: 'The fanfare after a knock-out.', tags: ['sound', 'flow'], mixId: 'victory' },
  { id: 'sound.defeat', group: 'flow', name: 'Defeat stinger', desc: 'Three sinking notes when a game ends with no knock-out.', tags: ['sound', 'flow'], mixId: 'defeat' },
  { id: 'light.fightstart', group: 'flow', name: 'Fight start flash (sandbox)', desc: 'The sandbox look\'s burst at fight start. Only in the design sandbox; the brain renderer has none.', tags: ['lights', 'flow'], sandbox: true },
  { id: 'light.victory', group: 'flow', name: 'Victory finale (sandbox)', desc: 'The sandbox look\'s LED finale after a knock-out. Only in the design sandbox.', tags: ['lights', 'flow'], sandbox: true },

  { id: 'leds.moments', group: 'preset', name: 'Preset idle, fight start and victory', select: 'presetCtl', defaultOff: true, tags: ['lights', 'flow'], desc: 'Which effect preset the LEDs use (Random = the brain\'s rules; Always X keeps X, also when the FIGHT bar fills). Switch on to also show the preset\'s own idle look, fight start and victory finale (off: idle glow and cooldown fire as today). Sim and PC engine only: the brain has no idle, fight-start or victory effects.' },
  { id: 'light.idle', group: 'base', name: 'Idle glow', desc: 'The slow purple breathing of the LEDs while nobody is in the arena (suspended and idle).', tags: ['lights', 'flow'] },
  { id: 'light.cooldown', group: 'base', name: 'Cooldown fire', desc: 'The embers on the LEDs after a fight.', tags: ['lights', 'flow'] },
];

export const ITEM_BY_ID = Object.fromEntries(ITEMS.map((i) => [i.id, i]));
/** The SHOUT meter's tunables (inside the Voice level item): brain config names for "Copy my changes". */
export const SHOUT_METER_TUNABLES = ITEM_BY_ID['light.meter'].sliders.map((x) => x.key);
export const ITEM_IDS = ITEMS.map((i) => i.id);

/** Everything on, except the items that are off by default: today's behaviour. */
export const allOn = () => Object.fromEntries(ITEMS.map((i) => [i.id, !i.defaultOff]));
const only = (ids) => { const s = Object.fromEntries(ITEM_IDS.map((id) => [id, false])); for (const id of ids) s[id] = true; return s; };
const ofKind = (k) => ITEMS.filter((i) => i.id.startsWith(`${k}.`)).map((i) => i.id);

export const PRESETS = [
  { id: 'everything', name: 'Everything', desc: 'Today\'s behaviour: every sound and light layer on (the warm-up heartbeat stays off by default).', state: allOn() },
  { id: 'reactions', name: 'Reactions only', desc: 'Only what shouts and punches trigger, as sound and lights. No music, beat dance, drums, ambience or base looks.',
    state: only(['sound.shout', 'sound.punch', 'light.shout', 'light.meter', 'light.punch']) },
  { id: 'musicdance', name: 'Music dance only', desc: 'Fight music with the lights dancing to its beat and drums. No reactions, ambience or base looks.',
    state: only(['sound.music', 'light.beat', 'light.drums']) },
  { id: 'silentlights', name: 'Silent lights', desc: 'All sound off, every light layer on.', state: only(ofKind('light')) },
  { id: 'soundonly', name: 'Sound only', desc: 'All sound on; the LEDs keep only their base looks (idle glow, cooldown fire, SHOUT bar and FIGHT look).',
    state: only([...ofKind('sound'), 'light.idle', 'light.cooldown', 'light.background']) },
];

/** A fresh copy of a preset's state. */
export function presetState(id) {
  const p = PRESETS.find((x) => x.id === id);
  return p ? { ...p.state } : allOn();
}

/** The id of the preset a state equals, else 'custom'. */
export function activePreset(state) {
  for (const p of PRESETS) if (ITEM_IDS.every((id) => !!state[id] === p.state[id])) return p.id;
  return 'custom';
}

export const groupItems = (gid) => ITEMS.filter((i) => i.group === gid);

/** 'on' | 'off' | 'mixed' for a group's toggleable items. */
export function groupStatus(state, gid) {
  const its = groupItems(gid);
  if (!its.length) return 'on';
  const n = its.filter((i) => state[i.id]).length;
  return n === its.length ? 'on' : n === 0 ? 'off' : 'mixed';
}

/** Master toggle: every item of the group on or off (new state). */
export function setGroup(state, gid, on) {
  const s = { ...state };
  for (const i of groupItems(gid)) s[i.id] = !!on;
  return s;
}

/** Solo: this group fully on, every other toggleable group fully off. */
export function solo(state, gid) {
  const s = { ...state };
  for (const i of ITEMS) s[i.id] = i.group === gid;
  return s;
}

/** True when `gid` is the solo group (it is on, all the rest off). */
export function isSolo(state, gid) {
  return ITEMS.every((i) => !!state[i.id] === (i.group === gid)) && groupItems(gid).length > 0;
}

// ---------------------------------------------------------------- search
const norm = (s) => String(s ?? '').toLowerCase();

/**
 * Does a record { name, desc, tags[], extra } match the search `query` (all words, anywhere in name,
 * description, tags or extra text) and, when set, carry the tag `tag`?
 */
export function matches(rec, query = '', tag = '') {
  if (tag && !(rec.tags || []).map(norm).includes(norm(tag))) return false;
  const words = norm(query).split(/\s+/).filter(Boolean);
  if (!words.length) return true;
  const hay = `${norm(rec.name)} ${norm(rec.desc)} ${(rec.tags || []).map(norm).join(' ')} ${norm(rec.extra)}`;
  return words.every((w) => hay.includes(w));
}

// ---------------------------------------------------------------- persistence
/** Saved state (missing or broken storage -> everything on); unknown ids dropped, missing ids take their default (on, except the default-off items). */
export function loadState(storage) {
  const s = allOn();
  for (const id of ITEM_IDS) if (typeof PICKS.ctl[id] === 'boolean') s[id] = PICKS.ctl[id]; // Yarden's saved picks, then this browser's own
  try {
    const raw = (storage ?? globalThis.localStorage)?.getItem(STORAGE_KEY);
    const o = raw ? JSON.parse(raw) : null;
    if (o && typeof o === 'object') for (const id of ITEM_IDS) if (typeof o[id] === 'boolean') s[id] = o[id];
  } catch { /* no storage, or bad JSON: everything on */ }
  return s;
}

/** Save; returns false when storage is unavailable (the page still works, state just is not kept). */
export function saveState(state, storage) {
  try { (storage ?? globalThis.localStorage).setItem(STORAGE_KEY, JSON.stringify(state)); return true; } catch { return false; }
}

// ---------------------------------------------------------------- reaction mask
/**
 * "SHOUT bar and FIGHT look off": the LED frame is shown only while a reaction is fresh (full for
 * `hold` s after a shout / punch, then a fade of `fade` s). The renderer keeps running underneath.
 */
export class ReactionMask {
  constructor(hold = 2.0, fade = 0.8) { this.hold = hold; this.fade = fade; this.at = -1e9; }
  poke(t) { this.at = t; }
  factor(t) {
    const age = t - this.at;
    if (age <= this.hold) return 1;
    if (age >= this.hold + this.fade) return 0;
    return 1 - (age - this.hold) / this.fade;
  }
}

/** Scale every column (Float32Array RGB) by f in place; f=1 leaves it untouched, f=0 blanks, f>1 brightens (capped at 1). */
export function scaleColumns(cols, f) {
  if (f === 1) return;
  for (const a of cols) {
    if (f <= 0) a.fill(0);
    else if (f < 1) for (let i = 0; i < a.length; i++) a[i] *= f;
    else for (let i = 0; i < a.length; i++) a[i] = Math.min(1, a[i] * f);
  }
}

/**
 * Run `draw()` (which adds a layer onto `cols`) and keep only `s` times what it added: before + (after - before) * s,
 * capped to 0..1. s=1 just draws (identical frames), s=0 leaves the layer out (its state still advances).
 */
export function scaleLayer(cols, s, draw) {
  if (s === 1) { draw(); return; }
  const before = cols.map((a) => Float32Array.from(a));
  draw();
  cols.forEach((a, c) => { const b = before[c]; for (let i = 0; i < a.length; i++) a[i] = Math.min(1, Math.max(0, b[i] + (a[i] - b[i]) * s)); });
}

// ---------------------------------------------------------------- strength sliders
export const STRENGTH_KEY = 'sw-sim-strengths-v1';
export const STRENGTH_MAX = 2;
/** Items with a strength slider (0..200 %, default 100 % = today's output): every light layer and the heartbeat sound. */
export const STRENGTH_ITEMS = ITEMS.filter((i) => i.id.startsWith('light.') || i.id === 'sound.heart');
export const STRENGTH_IDS = STRENGTH_ITEMS.map((i) => i.id);
export const defaultStrengths = () => Object.fromEntries(STRENGTH_IDS.map((id) => [id, 1]));
export function loadStrengths(storage) {
  const s = defaultStrengths();
  for (const id of STRENGTH_IDS) if (Number.isFinite(PICKS.str[id])) s[id] = Math.min(STRENGTH_MAX, Math.max(0, PICKS.str[id]));
  try {
    const o = JSON.parse((storage ?? globalThis.localStorage)?.getItem(STRENGTH_KEY) || 'null');
    if (o && typeof o === 'object') for (const id of STRENGTH_IDS) if (Number.isFinite(o[id])) s[id] = Math.min(STRENGTH_MAX, Math.max(0, o[id]));
  } catch { /* no storage or bad JSON: all 100 % */ }
  return s;
}
export function saveStrengths(s, storage) {
  try { (storage ?? globalThis.localStorage).setItem(STRENGTH_KEY, JSON.stringify(s)); return true; } catch { return false; }
}

// ---------------------------------------------------------------- shout bar drain readout
/** Seconds a full SHOUT bar takes to empty with nobody shouting; null when it never drains. `speed` = time_scale. */
export function drainSeconds(threshold, rate, speed = 1) {
  if (!(rate > 0)) return null;
  return threshold / rate / Math.max(1, speed);
}

export function drainText(threshold, rate, speed = 1) {
  const s = drainSeconds(threshold, rate, speed);
  if (s == null) return 'full bar never empties';
  return `full bar empties in ${s >= 10 ? Math.round(s) : s.toFixed(1)} s${speed > 1 ? ` (at ${speed}x game speed)` : ''}`;
}
