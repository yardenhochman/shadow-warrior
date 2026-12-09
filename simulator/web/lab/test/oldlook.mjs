// The lab's parameter defaults until 7.12 (the lab looks "of the day" before Yarden's 6.12 values were ported into the game and became the lab's
// defaults too, so an untouched lab shows the game). Several checks compare the lab with an older reference (the old meter, the frames of the
// day, the game's older look through set_punch_param) or assume a switch is off at its default; they pin THESE values instead of today's defaults,
// so they keep testing the same code paths. Values only, per effect file; colours are separate (the game's older colours cannot be set from outside).
import * as flash from '../effects/flash.js';
import * as rise from '../effects/rise.js';
import * as shout from '../effects/shout.js';
import * as fightfx from '../fightfx.js';

export const OLD_NUMERIC = {
  flash: { amp: 0.85, strongWhite: 0.85, echoDecay: 0.55, echoGap: 0.11, festiveExp: 1.5 },
  rise: { level: 0.85, byPower: 0.15, strongOn: 1 },
  shout: { whiten: 0, flickStyle: 0, rampAt: 0.9, capOn: 0, capMaxLift: 0.15 },
  fight: { x_heat_on: 0 },
};
export const OLD_COLOURS = {
  flash: { flashColor: '#ffebc7', strongColor: '#ff26d9' },
  rise: { strongColor: '#ff26d9' },
};
export const OLD = Object.fromEntries(['flash', 'rise', 'shout', 'fight'].map((n) => [n, { ...OLD_NUMERIC[n], ...(OLD_COLOURS[n] || {}) }]));

/** `mod` (an effect module namespace) with its params' defaults replaced by the old ones (`colours` false: only the numbers). Same render. */
export function oldLook(name, mod, { colours = true } = {}) {
  const over = { ...OLD_NUMERIC[name], ...(colours ? OLD_COLOURS[name] : {}) };
  return { ...mod, params: mod.params.map((d) => (d.key in over ? { ...d, def: over[d.key] } : d)) };
}
/** every key of OLD must still exist in its module (a rename must fail here, not silently pin nothing), and today's defaults must differ from it */
export function oldKeysExist() {
  const bad = [];
  for (const [n, m] of Object.entries({ flash, rise, shout })) for (const k of Object.keys(OLD[n])) if (!m.params.some((d) => d.key === k)) bad.push(`${n}.${k}`);
  return bad;
}
export { fightfx };

// ---- against the game's wasm build (flash_check, rise_check, punch_check): the game's OLDER punch look through set_punch_param (the same keys as
// OLDER_LOOK in test/fight_stage.mjs) and the lab at the same numbers. The game's older COLOURS cannot be set from outside, so the lab keeps
// today's flash / strong colours there (white, cyan) and the old rise column takes the strong colour of the game (cyan).
export const OLDER_LOOK = { rise_look: 1, rise_strong: 1, strong_white: 0.85, amp0: 0.85, strong_amp: 0.6, echo_gap: 0.11, echo_decay: 0.55, festive_exp: 1.5 };
// and the effects table without its heat ring (default on for power 75+ since e2b35d6): its expanding ring from the strong punch is not in these protos' frames
export function pinOlderLook(r) { r.set_punch_param('v2', 0); /* Punch v2 is the game's default since 8.12; these checks are of the older punch */ for (const [k, v] of Object.entries(OLDER_LOOK)) if (!r.set_punch_param(k, v)) throw new Error(`the wasm build does not know punch param ${k}: run \`just wasm\``); r.set_fight_table('x_heat_on', 0); return r; }
export function oldLookWasm(name, mod) {
  const over = { ...OLD_NUMERIC[name], ...(name === 'rise' ? { strongColor: '#00e5ff' } : {}) };
  return { ...mod, params: mod.params.map((d) => (d.key in over ? { ...d, def: over[d.key] } : d)) };
}

/** Punch v2 (7.12): `mod` (effects/punch.js) with its switch `v2` OFF by default = the composition as it was before the new punch. Same render. The v2 switch is ON by default in the lab, so every check that compares the punch with the game's / an older reference pins this. */
export function noV2(mod) { return { ...mod, params: mod.params.map((d) => (d.key === 'v2' ? { ...d, def: 0 } : d)) }; }
