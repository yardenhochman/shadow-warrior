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
//   light.fightstart/victory  the fight-start explosion (brain renderer; the sandbox look keeps its own burst) and the victory finale:
//                     the preset's (leds.moments) or the design sandbox's; with neither it does nothing (gateNote says so)
//   light.punchflash/strongpunch/timing/barfull  the FIGHT stage effects of brain-rs led/layers/fight_fx.rs (BrainLeds.gate / strength -> set_fx_levels)
//   leds.moments      BrainLeds.moments: the preset's idle look, fight start and victory (MomentRenderer); off by default

import { PICKS, ENGINE_PAGE } from './picks_load.js';

export const STORAGE_KEY = 'sw-sim-controls-v1';

/** Tag chips shown in the filter bar, in this order. */
export const TAGS = ['sound', 'lights', 'music', 'shout', 'punch', 'ambience', 'flow', 'input', 'tuning'];

export const GROUPS = [
  { id: 'preset', name: 'LED effect preset', desc: 'Which effect preset the LED columns use, and whether it also draws the idle, fight-start and victory looks. On a phone or the Mac it switches the PC engine\'s strip.' },
  { id: 'reactions', name: 'Reactions', desc: 'What shouting and punching trigger: the sounds and the lights.' },
  { id: 'shoutmeter', name: 'Shout meter', desc: 'SHOUT on the LEDs: the points bar that fills as people shout, and the live voice level over it.' },
  { id: 'fightstage', name: 'Fight stage', desc: 'The FIGHT strip: punch flash, strong punches, the timing segment and the bar-full explosion (fight start has its own under Game flow).' },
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
  { id: 'sound.shout', group: 'reactions', name: 'Shout sounds', desc: 'The chime that plays on every detected shout, and the voice a held SHOUT button (or the Shout pad) plays through the PC speakers. Off by default (Yarden 5.12: nobody could tell what the chime was; 6.12: the held-shout voice is annoying); the shout still counts when off, and the loudness demos still play.', tags: ['sound', 'shout'], mixId: 'shout', defaultOff: true },
  { id: 'light.shout', group: 'reactions', name: 'Shout flash on the LEDs (SHOUT bar kick, FIGHT teal ripple)', desc: 'What the LED columns show when a shout is detected: a kick on the SHOUT bar, a teal ripple in the fight.', tags: ['lights', 'shout'] },
  { id: 'sound.punch', group: 'reactions', name: 'Punch sound', desc: 'The thump or crack of every punch.', tags: ['sound', 'punch'], mixId: 'punch', select: 'impactSel' },
  { id: 'light.punch', group: 'reactions', name: 'Punch response (FIGHT master)', desc: 'Master switch of every punch light in FIGHT: with it off a punch shows nothing, whatever the items below say. The presets\' own random punch effects (blip, slash, thunder...) are retired: each punch is the flash, rise and fall below. Strength slider = how bright punch lights and screen flashes are.', tags: ['lights', 'punch'], slider: 'hit_fx_intensity' },

  { id: 'light.background', group: 'shoutmeter', name: 'Points bar (SHOUT)', strengthLabel: 'Brightness',
    desc: 'The bar that fills with the points people earn by shouting (a new colour each session, brighter and whiter toward the top, strong white when full; then the fight starts). Off shows it only for a moment after a shout. Brightness dims the whole SHOUT frame, voice level included. The FIGHT background look has its own switch.',
    tags: ['lights', 'shout', 'flow'],
    sliders: [{ key: 'shout_fill_hue', name: 'Fill colour (hue)', help: '-1 = a new colour each WARMING session from a pleasant palette; 0-360 = one fixed hue.' },
      { key: 'shout_white_point', name: 'Whitens from (bar level)', help: 'Bar level from which the fill brightens and desaturates toward white, ending as a strong white at full. 1 = never.' },
      { key: 'shout_white_exp', name: 'Whitening exponent', help: 'Shape of the ramp above that level: 1 = even, 2 = slow then fast; 1 (default), higher = nearly all at the very top.' },
      { key: 'talk_fill_min_db', name: 'Talk fill from (dB over floor)', help: 'Ordinary talk this far above the room moves the SHOUT bar a little (first part only). Default 20.' },
      { key: 'talk_points_per_sec', name: 'Talk fill rate (pts/s at 30 dB)', help: 'Default 20 = 6% of the bar in 3 s of talk at 30 dB; linear down to 0 at the start level.' },
      { key: 'talk_fill_cap', name: 'Talk fill cap (share of bar)', help: 'Talk stops here and holds the bar against the drain; above it only shouts count. Default 0.15; 0 = off.' },
      { key: 'shout_fill_boost', name: 'Points bar fill brightness', help: 'How bright the filled part of the points bar is, with a bright leading edge: 1 (default) = full brightness of the effect\'s own colour, 0 = the effect\'s dimmer bar, up to 2 = whiter and brighter edge. The voice level stays secondary.' },
      { key: 'shout_low_flame', name: 'Low flame above the bar', help: 'The small flame above the points bar that follows any sound, speech included, and rises on a shout. 0 = off, 1 = default, 2 = stronger.' },
      { key: 'shout_alive', name: 'Alive fill (flicker)', help: 'The fill keeps the effect\'s own flicker and gets a flicker that grows from 35% to a full bar (dims only, never dark). 0 = flat bar, 1 = default.' },
      { key: 'shout_sparks', name: 'Sparks off the fill line', help: 'Sparks leave the top of the bar in its colour, more and higher as it fills; the line crackles from 50%. 0 = off.' },
      { key: 'shout_charge', name: 'Charge-up near the top', help: 'Arcs through the top of the bar from 70%, a faster pulse from 90%, a brief strobe at full. 0 = off.' },
      { key: 'shout_flicker', name: 'Build-up flicker', help: 'The bar flickers while it fills: fast and nervous at first, slowing into big heavy pulses near the top (see the direction). Dips never go dark. 0 = off, 1 = default.' },
      { key: 'shout_flicker_dir', name: 'Flicker direction', help: '1 (default) = gets slower as the bar fills; -1 = gets faster as it fills; 0 = one steady rate.' },
      { key: 'shout_electric', name: 'Electricity', help: 'From about half the bar: short bright arcs jump through the top of the bar and above it, with crackle, in the effect\'s colours; more often and longer as it fills. 0 = off, 1 = default.' },
      { key: 'energy_curve', name: 'SHOUT bar fill curve', help: 'The bar fills fast at first and slower toward the end: shout points count 1+curve on an empty bar, falling to 1-curve on a full one. 0.35 (default); 0 = linear. ' },
      { key: 'energy_top_from', name: 'SHOUT bar top segment from', help: 'From this point of the bar on (0.9 = the last 10 %), shouting counts less, so the last stretch has to be earned.' },
      { key: 'energy_top_cost', name: 'SHOUT bar top segment cost', help: 'How many times more shouting each percent of the top segment needs: 7.5 (default) = the last 10 % takes about 11 s instead of 1.5 s, a whole bar about 19.9 s of normal shouting. 1 = off.' }],
    preview2: { id: 'fullbar', name: 'Full bar moment', title: 'Play the moment the points bar is full: the whole bar flashes white for 3 s (in the game the fight starts right then)' } },
  { id: 'light.meter', group: 'shoutmeter', name: 'Voice level on the LEDs (SHOUT, and FIGHT at half strength)', strengthLabel: 'Height',
    desc: 'The cyan level that rises from the bottom of the column with how loud people shout right now, over the points bar. Height stretches it (100% = the brain\'s).',
    tags: ['lights', 'shout'],
    sliders: [
      { key: 'shout_meter_shout_scale', name: 'Prominence over the points bar', help: 'How strongly the cyan voice level shows over the points bar. 0.4 (default) lets the points bar lead; 1 = full brightness; 0 = hidden.' },
      { key: 'shout_meter_shout_lo_db', name: 'Sensitivity: starts at', help: 'Loudness above the room noise where the voice level starts to rise. Lower = quieter voices show.' },
      { key: 'shout_meter_shout_hi_db', name: 'Sensitivity: full at', help: 'Loudness above the room noise where it reaches the top of the column. Lower = it fills more easily.' },
      { key: 'shout_meter_release_ms', name: 'Fall speed', help: 'How quickly the level drops once the shouting stops, in ms. Lower = falls faster.' },
    ] },

  { id: 'light.fightlook', group: 'fightstage', name: 'FIGHT background look', strengthLabel: 'Brightness', defaultOff: true,
    desc: 'The effect preset\'s own ambient look between punches (fire, lava, rain, chasers; the classic ember). Off by default: between punches the strip shows only the music beat and the dance and drum lights. Brightness scales it.', tags: ['lights', 'flow'] },
  { id: 'light.punchflash', group: 'fightstage', name: 'Punch: flash, rise and fall', desc: 'Every counted punch: a short flash of the whole strip at the hit, then a solid column of light grows from the bottom (LED 0) and shrinks back, brightest at its top, over the background. A harder punch rises higher, faster and brighter; a weak jab is a short low rise. A new punch interrupts the last one and the new rise starts from the height already lit. Coloured in the preset\'s own palette. Between punches the strip shows only the music and the beat. The slider scales flash and rise.', tags: ['lights', 'punch'],
    sliders: [
      { key: 'punch_flash_ms', name: 'Flash length (ms)', help: 'How long the impact flash lasts before the rise begins. Default 130.' },
      { key: 'out_release_ms', name: 'Strip output: release (ms)', help: 'Real strip, FIGHT: each LED fades out over this time instead of cutting; rises and the flash still land at once, and the flash ends crisp. Default 60; 0 = off.' },
      { key: 'out_floor', name: 'Strip output: dim floor (0-255)', help: 'Real strip only: lights at or below this level go dark instead of shimmering between off and the dimmest step. Default 0 = off.' },
      { key: 'meter_max_tier', name: 'Activity meter: highest tier', help: 'Sustained hard punching fills a hidden meter; each tier adds effects over the flash and rise. 0 = off (fire, the base look); 1 (default) = the beat dance grows up the strip with the meter + a small accent on strong punches; 2 = arcade colours + arcade heavies at power 75+; 3 = storm colours + lightning and more at once. Fights start in fire.' },
      { key: 'meter_fill_sec', name: 'Activity meter: fill time (s)', help: 'Seconds of sustained hard punching (about two a second) that fill the meter. Default 20: tier 1 after ~4 s, tier 2 after ~10 s, tier 3 after ~16 s.' },
      { key: 'meter_drain_sec', name: 'Activity meter: drain time (s)', help: 'Seconds a full meter takes to empty once the punching stops; the colours crossfade back to fire over 1 s. Default 3.' },
      { key: 'fullstrip_sec', name: 'Full strip: time to full (s)', help: 'Seconds of punching (once a second or more, power 30+, anyone) until the beat dance reaches its full-strip look (it rests at 80 % of the strip, and beats and kicks lift it to the top for a moment). Default 3.' },
      { key: 'fullstrip_drain_sec', name: 'Full strip: drain time (s)', help: 'Seconds from the last punch until the dance is back to the lower part, shrinking smoothly. Default 4.' },
      { key: 'fullstrip_min_lit', name: 'Full strip: brightness between beats', help: 'At a full strip, how bright the dance stays between beats (share of the beat): it keeps pumping but never goes dark. Default 0.6; 0 = dark between beats.' },
    ] },
  { id: 'light.strongpunch', group: 'fightstage', name: 'Strong punch: colour and echo', desc: 'A strong punch flashes in its own colour, then echoes as 2-3 decaying flashes, like a stutter, with sparks at the top. From a medium punch ("Festive from punch power") a little of it grows in with power: echoes, then sparks, the rise colour moving toward the strong colour.', tags: ['lights', 'punch'],
    sliders: [
      { key: 'strong_punch_power', name: 'Strong from punch power', help: 'Punch power (0-100) from which a punch is strong. Default 75, the heavy tier. The timing bonus never lifts a weaker punch to it.' },
      { key: 'festive_from_power', name: 'Festive from punch power', help: 'Punch power from which a punch starts getting a little of the strong look, growing with power up to the strong power: 1 echo from about 51, sparks from about 55, 2 echoes from about 63, the rise colour moving toward the strong colour. Default 40; below it a punch is plain.' },
      { key: 'strong_echoes', name: 'Echo flashes', help: 'How many decaying echo flashes follow a strong punch. Default 3; 0 = none.' },
      { key: 'echo_zone', name: 'Echo flashes: zone (% of the strip)', help: 'How much of the strip the echoes cover, from the bottom. Default 100 = the whole strip.' },
      { key: 'echo_fade_ms', name: 'Echo flashes: fade (ms)', help: 'How long each echo fades out instead of cutting. Default 120; 0 (with zone 100) = the old hard blocks.' },
    ] },
  { id: 'light.timing', group: 'fightstage', name: 'Timing segment and bonus', desc: 'After each punch one short segment of light falls down the strip, from LED 0 (the end the SHOUT bar fills from) to the other end. A punch that lands as it reaches the end gets a bonus on its score and flash (never enough to make a weak punch look strong) and a small green cue shows there. The slider is the segment\'s brightness.', tags: ['lights', 'punch'],
    sliders: [
      { key: 'timing_fall_sec', name: 'Fall time', help: 'Seconds the segment takes to reach the end after a punch. Default 1.' },
      { key: 'timing_window_sec', name: 'Timing window (plus or minus)', help: 'How close to the moment it reaches the end a punch must land. Default 0.2 s; 0 turns the bonus off.' },
      { key: 'timing_max_mult', name: 'Best bonus', help: 'Multiplier for a perfectly timed punch. Default 1.5; 1 = no bonus.' },
      { key: 'timing_fall_from_led0', name: 'Starts at LED 0 (1) or at the top (0)', help: 'Which end the segment starts from. 0 = the top (LED 179), falling to the bottom LED 0 where the SHOUT bar fills from.' },
    ] },
  { id: 'light.barfull', group: 'fightstage', name: 'Bar-full explosion', desc: 'Each time the FIGHT bar fills, the strip plays one peak explosion; the bar refills from 0 and play goes on. Filling has no other meaning yet.', tags: ['lights', 'flow'] },

  { id: 'sound.music', group: 'music', name: 'Fight music', desc: 'The playlist (or synth loop) that plays during a fight. Off keeps it running silently so the lights can still dance.', tags: ['sound', 'music'], mixId: 'music' },
  { id: 'light.beat', group: 'music', name: 'Lights dance to the beat', desc: 'Lower lights pump with the music beat whenever a song plays: the fight music, and in any state a song started from the Music tab (card 930). Needs music playing, even muted.', tags: ['lights', 'music'], slider: 'beat_dance', gate: 'beat_dance',
    sliders: [{ key: 'beat_flash_mix', name: 'Mode 5 (mix): swell vs wave', help: 'Balance of the two layers of mode 5: 0 = only the pumping wave at the bottom, 0.5 = both at full strength, 1 = only the soft whole-strip swell.', showIf: 'beat_mix' },
      { key: 'beat_smooth', name: 'Smoothness (modes 5 and 6)', help: 'For modes 5 (mix) and 6 (smooth): 0 = livelier swells, 1 = calm, slow swells and colour changes.', showIf: 'beat_smooth' }] },
  { id: 'light.drums', group: 'music', name: 'Lights hit with the drums', desc: 'Kicks flash the lower lights and snares shoot a streak up the outer columns, whenever a song plays (like the beat dance). Needs "Lights dance to the beat" on and above 0.', tags: ['lights', 'music'], slider: 'drum_hits', gate: 'drum_hits',
    sliders: [{ key: 'hat_sparkle', name: 'Dance mode: hi-hat sparkle', help: 'The random hi-hat twinkle in the dance drum mode (3). 1 (default) = as designed, 0 = none.' }] },

  { id: 'sound.wind', group: 'ambience', name: 'Night wind', desc: 'Soft wind and crickets while the arena is idle and nobody is here.', tags: ['sound', 'ambience'], mixId: 'wind' },
  { id: 'sound.heart', group: 'ambience', name: 'Heartbeat before the fight times out', desc: 'A slow heartbeat when nobody has punched for a while and the fight is about to end. It starts at half volume and fades away by the moment the fight ends; a punch stops it.', tags: ['sound', 'ambience', 'punch'], mixId: 'heart' },
  { id: 'sound.heartwarm', group: 'ambience', name: 'Heartbeat while warming up', desc: 'A heartbeat while the shadow warms up; it speeds up and grows louder as the shout bar fills. Off by default. Its own volume and beat strength (the timeout heartbeat has its own).', tags: ['sound', 'ambience', 'shout'], mixId: 'heartwarm', defaultOff: true },

  { id: 'sound.open', group: 'flow', name: 'Fight start sound', desc: 'The opening sound when the shout bar fills and the fight begins.', tags: ['sound', 'flow'], mixId: 'open', select: 'openSel' },
  { id: 'sound.defeat', group: 'flow', name: 'Defeat stinger', desc: 'Three sinking notes when a game ends with no knock-out.', tags: ['sound', 'flow'], mixId: 'defeat' },
  { id: 'light.fightstart', group: 'flow', name: 'Fight start explosion', desc: 'The peak explosion the strip plays when the fight starts (the same one the FIGHT bar plays when it fills). In the design sandbox it is the sandbox look\'s burst.', tags: ['lights', 'flow'] },
  { id: 'light.victory', group: 'flow', name: 'Victory finale', desc: 'The LED finale after a knock-out: the effect preset\'s own victory when "Preset idle, fight start and victory" is on, or the design sandbox\'s. With neither, the strip has no victory finale and this switch does nothing.', tags: ['lights', 'flow'], needs: 'moments' },

  { id: 'leds.moments', group: 'preset', name: 'Preset idle, fight start and victory', select: 'presetCtl', defaultOff: true, tags: ['lights', 'flow'], desc: 'Which effect preset the LEDs use (Random = the brain\'s rules; Always X keeps X, also when the FIGHT bar fills). Switch on to also show the preset\'s own idle look, fight start and victory finale (off: idle glow and cooldown fire as today). Sim and PC engine only: the brain has no idle, fight-start or victory effects.' },
  { id: 'light.idle', group: 'base', name: 'Idle glow', desc: 'The slow breathing of the LEDs (green by default) while nobody is in the arena (suspended and idle). It rises from dark when the arena empties, then breathes between the lowest and highest level, never dark. Stop installation keeps the strip dark.', tags: ['lights', 'flow'],
    sliders: [
      { key: 'standby_hue', name: 'Colour (hue)', help: 'Hue of the breath. Default 138 (green); 0 red, 120 green, 240 blue.' },
      { key: 'standby_period_sec', name: 'Breath length (s)', help: 'Seconds per breath. Default 4.' },
      { key: 'standby_floor', name: 'Lowest level', help: 'Brightness at the bottom of the breath, 0-1. Default 0.45 (never dark).' },
      { key: 'standby_peak', name: 'Highest level', help: 'Brightness at the top of the breath, 0-1. Default 1.' },
      { key: 'standby_ease_sec', name: 'Ease-in (s)', help: 'Seconds from dark up to the lowest level when the arena empties. Default 4.2.' },
      { key: 'standby_snap', name: 'Whole levels', help: 'On (default): every LED shows the same level on the real strip, no crawling lines.' },
    ] },
  { id: 'light.cooldown', group: 'base', name: 'Cooldown light', desc: 'After a fight the strip starts full in warm yellow and slowly empties from the top over the cooldown, so it shows how much cooldown is left. The slider below is the yellow light\'s brightness (0 = the old slow fade in the colour of the scene the fight ran in).', tags: ['lights', 'flow'],
    sliders: [
      { key: 'cooldown_light', name: 'Yellow light brightness', help: 'Brightness of the draining yellow light. Default 1; 0 = off, the old fade in the fight\'s colour.' },
    ] },
];

export const ITEM_BY_ID = Object.fromEntries(ITEMS.map((i) => [i.id, i]));
/** The SHOUT meter's tunables (inside the Voice level item): brain config names for "Copy my changes". */
export const SHOUT_METER_TUNABLES = ITEM_BY_ID['light.meter'].sliders.map((x) => x.key);

/** Sliders that matter only in some modes (`showIf` on a slider spec): hidden otherwise, here and in the Plan tab. */
export const SHOW_IF = { beat_mix: (cfg) => cfg.beat_dance === 5, beat_smooth: (cfg) => cfg.beat_dance === 5 || cfg.beat_dance === 6 };
const SHOW_BY_KEY = Object.fromEntries(ITEMS.flatMap((i) => (i.sliders || []).filter((x) => x.showIf).map((x) => [x.key, SHOW_IF[x.showIf]])));
/** Is tunable `key` worth showing with these values (false: its mode is off)? */
export const tunableShown = (key, cfg) => !SHOW_BY_KEY[key] || SHOW_BY_KEY[key](cfg);

/**
 * Why a switched-on item does nothing right now ('' = it works): the beat dance and drum hits also need their tunable
 * above 0 (and drums need the beat dance), the victory finale needs the preset moments or the design sandbox.
 */
export function gateNote(id, state, cfg, { sandbox = false } = {}) {
  if (!state[id]) return '';
  if (id === 'light.beat' && !(cfg.beat_dance >= 1)) return 'On, but "Lights dance to the beat" below is 0 (off): set 1-6 to see it.';
  if (id === 'light.drums') {
    if (!state['light.beat'] || !(cfg.beat_dance >= 1)) return 'On, but it needs "Lights dance to the beat" on and above 0.';
    if (!(cfg.drum_hits >= 1)) return 'On, but "Lights hit with the drums" below is 0 (off): set 1-3 to see drum hits.';
  }
  if (ITEM_BY_ID[id]?.needs === 'moments' && !state['leds.moments'] && !sandbox) return 'Does nothing now: switch on "Preset idle, fight start and victory" (LED effect preset) or the design sandbox.';
  return '';
}
export const ITEM_IDS = ITEMS.map((i) => i.id);

/** Everything on, except the items that are off by default: today's behaviour. */
export const allOn = () => Object.fromEntries(ITEMS.map((i) => [i.id, !i.defaultOff]));
const only = (ids) => { const s = Object.fromEntries(ITEM_IDS.map((id) => [id, false])); for (const id of ids) s[id] = true; return s; };
const ofKind = (k) => ITEMS.filter((i) => i.id.startsWith(`${k}.`)).map((i) => i.id);

export const PRESETS = [
  { id: 'everything', name: 'Everything', desc: 'Today\'s behaviour: every sound and light layer on (the warm-up heartbeat stays off by default).', state: allOn() },
  { id: 'reactions', name: 'Reactions only', desc: 'Only what shouts and punches trigger, as sound and lights. No music, beat dance, drums, ambience or base looks.',
    state: only(['sound.punch', 'light.shout', 'light.meter', 'light.punch', 'light.punchflash', 'light.strongpunch', 'light.timing', 'light.barfull']) },
  { id: 'musicdance', name: 'Music dance only', desc: 'Fight music with the lights dancing to its beat and drums. No reactions, ambience or base looks.',
    state: only(['sound.music', 'light.beat', 'light.drums']) },
  { id: 'silentlights', name: 'Silent lights', desc: 'All sound off, every light layer on.', state: only(ofKind('light')) },
  { id: 'soundonly', name: 'Sound only', desc: 'All sound on (but the shout chime, off by default); the LEDs keep only their base looks (idle glow, cooldown fire, SHOUT bar and FIGHT look).',
    state: only([...ofKind('sound').filter((id) => id !== 'sound.shout'), 'light.idle', 'light.cooldown', 'light.background']) },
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
  if (ENGINE_PAGE && !storage) return s; // the engine starts from the picks (picks_load.js ENGINE_PAGE)
  try {
    const raw = (storage ?? globalThis.localStorage)?.getItem(STORAGE_KEY);
    const o = raw ? JSON.parse(raw) : null;
    if (o && typeof o === 'object') for (const id of ITEM_IDS) if (typeof o[id] === 'boolean') s[id] = o[id];
    // One-off (Yarden 5.12): the shout chime became default-off, but saved states hold the old default (on): reset it once per browser profile.
    const store = storage ?? globalThis.localStorage;
    // A profile without a saved state starts from the new default already: mark it done, or the next load would turn a
    // shout chime switched on since then off again (5.12: a fresh engine profile lost it at its first restart).
    if (store && !store.getItem('sw.migrate.shoutchime-off')) {
      if (o) { s['sound.shout'] = false; saveState(s, store); }
      store.setItem('sw.migrate.shoutchime-off', '1');
    }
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
export const STRENGTH_ITEMS = ITEMS.filter((i) => i.id.startsWith('light.') || i.id === 'sound.heart' || i.id === 'sound.heartwarm');
export const STRENGTH_IDS = STRENGTH_ITEMS.map((i) => i.id);
export const defaultStrengths = () => Object.fromEntries(STRENGTH_IDS.map((id) => [id, 1]));
export function loadStrengths(storage) {
  const s = defaultStrengths();
  for (const id of STRENGTH_IDS) if (Number.isFinite(PICKS.str[id])) s[id] = Math.min(STRENGTH_MAX, Math.max(0, PICKS.str[id]));
  if (ENGINE_PAGE && !storage) return s; // the engine starts from the picks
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
