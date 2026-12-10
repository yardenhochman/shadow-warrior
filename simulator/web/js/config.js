// Tunables: defaults mirror brain-rs/config.yaml (and brain-rs/src/config.rs defaults).
// `section` + `key` are the config.yaml location; `int` keys are integers in Rust.
// Keys with section "sim" exist only in the simulator and are never exported.

import { PICKS, ENGINE_PAGE } from './picks_load.js';

export const SECTIONS = {
  arena: 'Game flow',
  audio: 'Shout detection',
  presence: 'Presence',
  led: 'LED look',
  sim: 'Simulator only (not exported)',
};

// `bool` keys are 0 / 1 sliders here and true / false in config.yaml.
// Per tunable: `name` (plain-English label), `unit` (shown next to the value), `help` (one line),
// `more` (2-4 sentences: what it does, game feel, interactions). `key` stays the exported config.yaml key.
export const TUNABLES = [
  // arena (brain-rs/src/config.rs ArenaConfig)
  // Scoring (brain-rs/src/services/scoring.rs, docs/GAME.md): same keys, units and defaults as config.yaml `arena:`.
  { section: 'arena', key: 'shout_bar_size', def: 1000.0, min: 100, max: 10000, step: 50, name: 'SHOUT bar size', unit: 'pts',
    help: 'SHOUT difficulty: points the SHOUT bar needs before the fight starts. Bigger = longer shouting. The readout under "SHOUT bar drain" shows the seconds it takes.',
    more: 'The brain config key arena.shout_bar_size (until 6.12 one energy_bar_size for both bars; a stored energy_bar_size still fills both sizes). With the defaults about 19.9 s of continuous normal shouting fill it: ~9 s to 90 %, then the top 10 % costs 7.5x (energy_top_from / energy_top_cost). The other SHOUT difficulty knobs: points per shout-second, fill curve, top segment, drain grace, drain, talk fill.' },
  { section: 'arena', key: 'fight_bar_size', def: 1000.0, min: 100, max: 10000, step: 50, name: 'FIGHT bar size', unit: 'pts',
    help: 'FIGHT difficulty: points of the FIGHT bar (round 1 on the brain). When it is full it resets to 0 and the LEDs cut to another effect preset. 30 normal punches fill 1000.',
    more: 'The brain config key arena.fight_bar_size. In the fight, punches and shouts fill the FIGHT bar from 0; on the brain each full bar is a knock-out and the next round\'s bar grows by round_hp_growth. The simulator\'s shadow health (shadow_hp) is its own knock-out.' },
  { section: 'arena', key: 'energy_decay_per_sec', def: 200.0, min: 0, max: 1000, step: 5, name: 'SHOUT bar drain', unit: 'pts/s',
    help: 'Points the SHOUT bar loses every second once it has been quiet for the drain grace. 200 = a full bar empties in 5 s. The FIGHT bar never drains.',
    more: 'The SHOUT bar leaks (checked every 0.1 s), never below zero, but only in silence: nothing drains while people are shouting and for "SHOUT drain grace" seconds after the last detected shout. After that it empties fast: at the default 200 pts/s a full bar (1000) is gone in 5 s, so players must keep shouting rather than shout once and wait. 0 = the bar never leaks.' },
  { section: 'arena', key: 'shout_drain_grace_sec', def: 0.7, min: 0, max: 5, step: 0.1, name: 'SHOUT drain grace', unit: 's',
    help: 'Quiet seconds after the last detected shout before the SHOUT bar starts to drain. No drain while shouting.',
    more: 'Continuous shouting fires a detection every 0.2-0.5 s, so 0.7 s bridges the gaps between detections and a breath, and the bar only starts to empty once the shouting has really stopped. Raise it to forgive longer pauses; 0 drains right away (between detections too).' },
  { section: 'arena', key: 'shout_points_per_sec', def: 100.0, min: 10, max: 500, step: 5, name: 'Points per second of shouting', unit: 'pts/s',
    help: 'Points one second of shouting at normal loudness adds to the bar (louder shouting adds up to "Loud shout bonus" times this).',
    more: 'Each detected shout carries how long it lasted (the shouty frames of its run) and adds that many seconds x this value, so the bar fills with shouting time, not with the number of shouts. Continuous shouting fires a detection about every 0.2 s. With the defaults 10 s of normal shouting fill the 1000-point bar (a little more against the drain). In the fight the same points go to the FIGHT bar.' },
  { section: 'arena', key: 'shout_strong_ref_db', def: 30.0, min: 0, max: 80, step: 1, name: 'Normal shout loudness', unit: 'dB over background',
    help: 'Loudness above the room noise that counts as a normal shout (1x points). Quieter shouts still count 1x.',
    more: 'Measured as the mean level above the noise floor over the shout. At or below this the shout scores the plain "Points per second of shouting"; above it the points grow linearly up to "Loud shout bonus" at "Full-bonus shout loudness". The detector\'s own limit ("Loudness above background needed", 30 dB) decides whether a sound is a shout at all.' },
  { section: 'arena', key: 'shout_strong_full_db', def: 65.0, min: 0, max: 100, step: 1, name: 'Full-bonus shout loudness', unit: 'dB over background',
    help: 'Loudness above the room noise at which a shout gets the full "Loud shout bonus".',
    more: 'Between "Normal shout loudness" and this the bonus grows linearly (defaults: 30 dB = 1x, 47.5 dB = 1.5x, 65 dB and louder = 2x). Lower it so ordinary loud shouting already earns the bonus; raise it to reserve the bonus for the very loudest.' },
  { section: 'arena', key: 'shout_strong_max_mult', def: 2.0, min: 1, max: 5, step: 0.1, name: 'Loud shout bonus', unit: 'x',
    help: 'How many times more points the loudest shouts earn per second. 1 = loudness does not matter.',
    more: 'The multiplier at "Full-bonus shout loudness" and above. At the default 2 a very loud group fills the SHOUT bar in about 5 s instead of 10 s.' },
  { section: 'arena', key: 'punch_points', def: 33.3333, min: 1, max: 200, step: 0.1, name: 'Points per normal punch', unit: 'pts',
    help: 'Points a normal punch adds to the FIGHT bar (harder punches add up to "Hard punch bonus" times this).',
    more: 'Punches count only in the fight. At the default 33.33 thirty normal punches fill the 1000-point FIGHT bar, which then resets and changes the light show. The punch light pulse is drawn from the same points.' },
  { section: 'arena', key: 'punch_strong_max_mult', def: 5.0, min: 1, max: 10, step: 0.5, name: 'Hard punch bonus', unit: 'x',
    help: 'How many times more points the hardest punches earn. 1 = every punch scores the same.',
    more: 'A punch scores "Points per normal punch" x (punch power / "Normal punch power"), at least 1x and at most this. Defaults: power 20 = 1x, 50 = 2.5x, 100 and harder = 5x, so 6 maximum punches fill the FIGHT bar.' },
  { section: 'arena', key: 'punch_ref_power', def: 20.0, min: 1, max: 100, step: 1, name: 'Normal punch power', unit: 'power (0-100)',
    help: 'The bag\'s punch power reading that counts as a normal punch (1x points).',
    more: 'Weaker punches still score 1x; stronger ones scale linearly up to "Hard punch bonus". Raise it if the bag reads every hit as strong.' },
  { section: 'arena', key: 'energy_curve', def: 0.35, min: 0, max: 0.8, step: 0.05, name: 'SHOUT bar fill curve', unit: '',
    help: 'The SHOUT bar fills fast at first and slower toward the end. 0 = every shout counts the same.',
    more: 'The brain config key arena.energy_curve (Yarden 5.12). Shout points are multiplied by (1 + curve) on an empty bar, falling evenly to (1 - curve) on a full one, after the loudness bonus. At 0.35 the first quarter fills in about 2 s and the last quarter in about 3.7 s of continuous normal shouting; a whole bar takes about 10.4 s instead of 10. The drain stays linear.' },
  { section: 'arena', key: 'energy_top_from', def: 0.9, min: 0.5, max: 1, step: 0.01, name: 'SHOUT bar top segment from', unit: 'of bar',
    help: 'From this point of the SHOUT bar on, shouting counts less: the last stretch has to be earned.',
    more: 'The brain config key arena.energy_top_from (Yarden 6.12). Above it shout points are divided by "SHOUT bar top segment cost", on top of the fill curve. Talk fill is not affected.' },
  { section: 'arena', key: 'energy_top_cost', def: 7.5, min: 1, max: 10, step: 0.1, name: 'SHOUT bar top segment cost', unit: 'x',
    help: 'How many times more shouting each percent of the bar\'s top segment needs. 1 = off.',
    more: 'The brain config key arena.energy_top_cost (Yarden 6.12). With the defaults (from 0.9, cost 7.5; 3 until 6.12 evening) the last 10 % takes about 11 s of normal shouting (about 4 s at the cost 3 of earlier on 6.12), a whole bar about 19.9 s. FIGHT then starts after the SHOUT end sequence (led.shout_fx).',
    // the two values to compare on 7.12 (docs/LEDS.md "Open choices for 7.12"): one click each
    quick: [{ v: 3, label: '3 (until 6.12 evening, bar ~13.4 s)' }, { v: 7.5, label: '7.5 (now, bar ~19.9 s)' }] },
  { section: 'arena', key: 'talk_fill_min_db', def: 20, min: 0, max: 60, step: 1, name: 'Talk fill from', unit: 'dB',
    help: 'Ordinary talk this many dB above the room moves the SHOUT bar a little. Below it nothing happens.',
    more: 'The brain config key arena.talk_fill_min_db (Yarden 5.12). Between this level and the shout margin the bar gains talk points, 0 at this level rising linearly to "Talk fill rate" at 30 dB, so people see the installation react to normal speech.' },
  { section: 'arena', key: 'talk_points_per_sec', def: 20, min: 0, max: 200, step: 1, name: 'Talk fill rate', unit: 'pts/s',
    help: 'Points per second of talk at 30 dB above the floor (20 = 6% of the bar in 3 s).',
    more: 'The brain config key arena.talk_points_per_sec. Talk points are not shaped by the fill curve. Real shouts keep scoring as before.' },
  { section: 'arena', key: 'talk_fill_cap', def: 0.15, min: 0, max: 1, step: 0.01, name: 'Talk fill cap', unit: 'of bar',
    help: 'Talk stops filling at this part of the SHOUT bar and holds it there against the drain; above it only shouts count. 0 = talk does nothing.',
    more: 'The brain config key arena.talk_fill_cap. Continuous talk resets the drain grace like shouting, so the bar sits at the cap instead of draining; it does not keep a bar that shouts raised higher.' },
  { section: 'arena', key: 'strong_punch_power', def: 75.0, min: 1, max: 100, step: 1, name: 'Strong punch from power', unit: 'power (0-100)',
    help: 'From this punch power the strip flashes in the strong colour with echo flashes. The timing bonus never lifts a weaker punch to it.',
    more: 'The brain config key arena.strong_punch_power (default 75 = the existing heavy tier). Judged on the raw punch power: a weak punch with the timing bonus stays weak in look and in score (its points stop at those of a punch just under this power).' },
  { section: 'arena', key: 'timing_fall_sec', def: 1.0, min: 0.2, max: 5, step: 0.05, name: 'Timing: fall time', unit: 's',
    help: 'After each punch a short segment of light falls down the strip in this time. A punch that lands as it reaches the end earns a bonus.',
    more: 'The brain config key arena.timing_fall_sec. The segment starts at the top (LED 179 of 180) and ends at the bottom (LED 0, where the SHOUT bar fills from); a small cue shows there when the timing hits.' },
  { section: 'arena', key: 'timing_window_sec', def: 0.2, min: 0, max: 1, step: 0.05, name: 'Timing: window', unit: 's',
    help: 'How close to the moment the segment reaches the end a punch must land (plus or minus this) to get the bonus.',
    more: 'The brain config key arena.timing_window_sec. Full bonus at the exact moment, falling evenly to none at the edge of the window. 0 turns the mechanic off.' },
  { section: 'arena', key: 'timing_max_mult', def: 1.5, min: 1, max: 3, step: 0.05, name: 'Timing: best bonus', unit: 'x',
    help: 'Score and flash multiplier of a perfectly timed punch. 1 = no bonus.',
    more: 'The brain config key arena.timing_max_mult. Strengthens that punch\'s score and flash. A weak punch stays weak: its points are capped at those of a punch just under the strong threshold.' },
  { section: 'arena', key: 'fight_duration_sec', def: 180, min: 10, max: 600, step: 5, int: true, name: 'Fight length', unit: 's',
    help: 'Maximum time a fight lasts before it ends and the cooldown starts.',
    more: 'The fight is checked once per second and ends as soon as this many whole seconds have passed since it started, even if punches are still landing. It is a hard cap; the fight can also end sooner through "End fight after no punches for" (or a knockout, if that simulator option is on). After it ends the cooldown begins.' },
  { section: 'arena', key: 'fight_inactivity_timeout_sec', def: 30, min: 3, max: 180, step: 1, int: true, name: 'End fight after no punches for', unit: 's',
    help: 'If nobody punches the bag for this long, the fight ends early and the cooldown starts (default 30 s, Yarden 10.12). The heartbeat warning comes before it.',
    more: 'Measured from the last counted punch and checked once per second. Lower values end fights quickly when players stop; higher values are more forgiving. It should be shorter than "Fight length" to matter. Note: brain-rs does not restart this timer when a fight begins, so a long gap before the first punch can end the fight at once (the "reset inactivity timer" fidelity fix changes that).' },
  { section: 'arena', key: 'cooldown_duration_sec', def: 30, min: 3, max: 300, step: 1, int: true, name: 'Cooldown length', unit: 's',
    help: 'Pause after a fight before the arena goes back to idle and can start again. The strip fades out in the fight\'s colour and the music fades out over it (default 30 s, Yarden 5.12).',
    more: 'During the cooldown shouts and new fights are ignored. When it runs out the arena returns to idle, and a new round needs people present again before it warms up. Lower means quicker repeat rounds; higher gives the station a longer rest between groups.' },

  // audio (brain-rs/src/config.rs AudioConfig, used by shout_detector.rs)
  { section: 'audio', key: 'vad_threshold', def: 0.5, min: 0, max: 1, step: 0.05, name: 'Voice detector confidence needed', unit: '0-1',
    help: 'How sure the voice detector must be that it hears a voice before shouts are considered.',
    more: 'The voice detector (VAD) gives each 16 ms frame a probability of containing speech. Above this value the gate opens and the frame can count as a shout; below it the frame is ignored, however loud. Raise it to ignore bangs and music, lower it to accept more sounds. In this simulator the detector is an approximation (the real brain uses a neural model), so exact values will not match the device.' },
  { section: 'audio', key: 'vad_hangover_frames', def: 6, min: 0, max: 30, step: 1, int: true, name: 'Voice gate hold time', unit: 'frames (16 ms)',
    help: 'How long the voice gate stays open after the voice detector stops hearing a voice.',
    more: 'Voice detectors flicker on and off within a single shout; holding the gate open for a few frames bridges those drops. The default 6 frames is about 0.1 s. Too high lets the tail of a shout or an echo count as voice; 0 closes the gate the instant the detector drops.' },
  { section: 'audio', key: 'shout_margin_db', def: 30.0, min: 0, max: 60, step: 0.5, name: 'Loudness above background needed', unit: 'dB',
    help: 'How much louder than the room noise a sound must be to count as a shout.',
    more: 'The detector tracks the background level (falls quickly, rises slowly), and a frame must exceed it by this many dB. It is the main sensitivity control: lower and quieter or more distant people trigger shouts, higher and only close, loud shouts do. Shout strength grows with every dB above this limit, up to 10 dB over it. While music plays, "Extra loudness needed while music plays" is added.' },
  { section: 'audio', key: 'shout_playback_margin_db', def: 8.0, min: 0, max: 30, step: 0.5, name: 'Extra loudness needed while music plays', unit: 'dB',
    help: 'Extra loudness required while the station speakers are playing fight music.',
    more: 'Added on top of "Loudness above background needed" whenever the speakers are playing, so the music itself is not heard as a shout. At the defaults a shout needs 30 dB over background, or 38 dB during music. Raise it if the music leaks into the microphone; lower it if players are hard to hear over the music.' },
  { section: 'audio', key: 'shout_f0_min_hz', def: 150.0, min: 50, max: 500, step: 10, name: 'Lowest voice pitch accepted', unit: 'Hz',
    help: 'Sounds with a pitch below this are not treated as a shout voice.',
    more: 'One of four voice checks ("Voice checks that must pass"): the "voiced" check needs a clear pitch (see "Pitch clarity needed") between this and "Highest voice pitch accepted". Raising it filters out low rumble and bass, but can reject deep voices; the default 150 Hz is a shouting voice, not a speaking one.' },
  { section: 'audio', key: 'shout_f0_max_hz', def: 700.0, min: 200, max: 1000, step: 10, name: 'Highest voice pitch accepted', unit: 'Hz',
    help: 'Sounds with a pitch above this are not treated as a shout voice.',
    more: 'Upper end of the pitch range of the "voiced" check. The pitch analysis in the audio front-end only searches 70 to 500 Hz, so values above 500 make no difference in practice. Lower it to exclude screams and whistles.' },
  { section: 'audio', key: 'shout_pitch_conf_min', def: 0.4, min: 0, max: 1, step: 0.05, name: 'Pitch clarity needed', unit: '0-1',
    help: 'How clear and steady the pitch must be to count as a voice rather than noise.',
    more: 'The pitch measurement comes with a confidence from 0 (noise) to 1 (a clean tone). A frame passes the "voiced" check only if its confidence is at least this and its pitch is inside the accepted range. Higher is stricter against noise but can reject rough, strained shouts.' },
  { section: 'audio', key: 'shout_centroid_min_hz', def: 900.0, min: 200, max: 3000, step: 50, name: 'Minimum sound brightness', unit: 'Hz',
    help: 'How bright (rich in high frequencies) the sound must be. Shouts are brighter than normal speech.',
    more: 'The spectral centroid is the "centre of gravity" of the sound; it is higher for sharp, strained sounds. It is one of the four voice checks. Raise it to demand brighter shouts and filter out dull rumble and music bass; lower it to accept duller voices.' },
  { section: 'audio', key: 'shout_tilt_min_db_per_khz', def: -25.0, min: -60, max: 0, step: 1, name: 'Minimum treble strength', unit: 'dB/kHz',
    help: 'How much high-frequency energy must remain. Closer to 0 is stricter; more negative is looser.',
    more: 'Spectral tilt is how steeply the sound fades towards high frequencies, in dB per kHz; a shout fades less than a muffled voice or room rumble. A frame passes this check when its tilt is above this value. Moving it toward 0 requires crisper sound, moving it toward -60 accepts almost anything. It is one of the four voice checks.' },
  { section: 'audio', key: 'shout_flatness_max', def: 0.5, min: 0, max: 1, step: 0.05, name: 'Maximum noisiness', unit: '0-1',
    help: 'Rejects hiss-like sounds. Lower values are stricter, 1 accepts any noisiness.',
    more: 'Spectral flatness is 0 for a pure tone and near 1 for white noise, so hissing, clapping or wind score high. A frame passes this check when its flatness is at or below this limit. It is one of the four voice checks, alongside pitch, brightness and treble strength.' },
  { section: 'audio', key: 'shout_min_features', def: 3, min: 0, max: 4, step: 1, int: true, name: 'Voice checks that must pass', unit: 'of 4',
    help: 'How many of the four sound-shape checks (pitch, brightness, treble strength, noisiness) must pass.',
    more: 'A frame must be loud enough, pass the voice gate, and pass at least this many of the four checks. 4 is strictest and may miss real shouts; 0 skips the checks so any loud voiced sound counts. Individual check limits are set by the pitch, brightness, treble and noisiness tunables.' },
  { section: 'audio', key: 'shout_min_duration_sec', def: 0.12, min: 0, max: 1.5, step: 0.016, name: 'Minimum shout length', unit: 's',
    help: 'How long the shouting must go on before it counts. Shorter sounds are ignored.',
    more: 'The length is the number of qualifying 16 ms frames in the current run, so short gaps (see "Pause allowed inside a shout") do not restart it. Both this and "Score needed to count a shout" must be met. Raise it to ignore claps and short yelps; lower it for a snappier response.' },
  { section: 'audio', key: 'shout_gap_frames', def: 3, min: 0, max: 20, step: 1, int: true, name: 'Pause allowed inside a shout', unit: 'frames (16 ms)',
    help: 'How many quiet or non-shouty frames in a row are tolerated before the shout is considered over.',
    more: 'Real shouts waver, so a few failed frames do not cancel the run. When more than this many frames fail in a row, the run (its length and strength) restarts; the score keeps fading by "Score kept per quiet frame". The default 3 frames is about 50 ms.' },
  { section: 'audio', key: 'shout_sensitivity', def: 0.4, min: 0.1, max: 5, step: 0.1, name: 'Score gain per shout frame', unit: 'x',
    help: 'How fast the shout score builds up while someone is shouting.',
    more: 'Every qualifying frame adds its strength (1 to 2) times this to the score. With defaults (0.4 x, threshold 12, as in brain-rs/config.yaml), a quiet shout needs 30 frames (about 0.48 s) and a loud one 15 frames (about 0.24 s) to reach the score threshold. Raise it to trigger faster and with less effort; lower it to need longer shouting. Together with the threshold and fade it sets how much sustained shouting is needed.' },
  { section: 'audio', key: 'shout_score_threshold', def: 12.0, min: 1, max: 40, step: 0.5, name: 'Score needed to count a shout', unit: 'pts',
    help: 'Once the shout score reaches this, the shout is counted and adds energy.',
    more: 'The score rises with qualifying frames (see "Score gain per shout frame") and fades when frames fail. After a shout fires the score resets to zero. Raise it to need longer or louder shouting per counted shout, which also means fewer shouts per second of noise.' },
  { section: 'audio', key: 'shout_score_decay', def: 0.9, min: 0.5, max: 1, step: 0.01, name: 'Score kept per quiet frame', unit: 'x per frame',
    help: 'How much of the shout score survives each quiet frame. Lower fades faster; 1 never fades.',
    more: 'On every non-qualifying frame the score is multiplied by this. At 0.9 about half is gone after 6 frames (0.1 s). Values near 1 let on-and-off noise add up to a shout, while lower values need a continuous shout. Scores below 0.1 are reset to zero.' },

  // the live voice meter in SHOUT (brain-rs services/shout_meter.rs; the sim port is BrainLeds.meterFrame)
  { section: 'audio', key: 'shout_meter_shout_lo_db', def: 13.0, min: 0, max: 60, step: 1, name: 'Voice level starts at', unit: 'dB over background',
    help: 'How loud above the room noise a voice must be before the voice level (cyan) starts to rise on the LEDs in SHOUT.',
    more: 'The voice level on the LEDs is 0 at this loudness and reaches the top of the column at "Voice level full at". The default 13 dB is low on purpose: ordinary talking already shows a little, so people see that the column listens. Raise it so only real shouting lights the column; lower it to show even quiet voices. While music plays the start moves up by the music margin, like shout detection. SHOUT only; the fight uses its own range.' },
  { section: 'audio', key: 'shout_meter_shout_hi_db', def: 50.0, min: 10, max: 90, step: 1, name: 'Voice level full at', unit: 'dB over background',
    help: 'How loud above the room noise a voice must be for the voice level to reach the top of the column in SHOUT.',
    more: 'Between "Voice level starts at" and this, the cyan level grows in a straight line with loudness. At the default 50 dB a real shout (about 70 dB on the station mic) fills the column. Raise it so only the loudest shouts reach the top; lower it so the column fills easily.' },
  { section: 'audio', key: 'shout_meter_release_ms', def: 200, min: 20, max: 1000, step: 10, int: true, name: 'Voice level fall speed', unit: 'ms',
    help: 'How quickly the voice level drops back once the shouting stops. Lower falls faster.',
    more: 'The time constant of the fall: after this long about two thirds of the height is gone. The rise is always quick. At the default 200 ms the column follows each word; longer values make it hang in the air like a VU meter. The fight\'s small voice glow uses the same fall speed.' },

  // presence (brain-rs/src/config.rs PresenceConfig, used by presence.rs)
  { section: 'presence', key: 'mic_margin_db', def: 10.0, min: 0, max: 40, step: 0.5, name: 'Loudness above background to notice someone', unit: 'dB',
    help: 'How much louder than the room a voice must be for the microphone to count as evidence that someone is there.',
    more: 'Presence is an accumulator fed by microphone sound and punches. Frames at least this far above the background level (and passing the voice check) add presence time; louder frames add slightly more, up to 1.33x. Lower it to notice quiet speech, raise it to need louder noise.' },
  { section: 'presence', key: 'mic_playback_margin_db', def: 8.0, min: 0, max: 30, step: 0.5, name: 'Extra loudness needed while music plays (presence)', unit: 'dB',
    help: 'Extra loudness required while the station speakers are playing, so its own music does not count as a person.',
    more: 'Added to "Loudness above background to notice someone" while the speakers are playing, the same idea as the shout equivalent. Raise it if the music alone keeps the arena marked as occupied.' },
  { section: 'presence', key: 'mic_vad_threshold', def: 0.5, min: 0, max: 1, step: 0.05, name: 'Voice confidence to notice someone', unit: '0-1',
    help: 'How sure the voice detector must be before microphone sound counts as a person being there.',
    more: 'Same voice detector as for shouts, but with its own limit, so presence can be more or less picky than shout detection. Raise it to ignore non-voice noise; lower it to count more sounds.' },
  { section: 'presence', key: 'punch_units', def: 1.0, min: 0, max: 5, step: 0.1, name: 'Presence credit per punch', unit: 's',
    help: 'How much "someone is here" evidence one punch on the bag gives.',
    more: 'Evidence is measured in seconds of voice. At the default 1.0, one punch equals "Presence needed to count someone as here" on its own, so a single punch marks the arena occupied. Set it to 0 to ignore punches for presence.' },
  { section: 'presence', key: 'enter_threshold', def: 1.0, min: 0.1, max: 10, step: 0.1, name: 'Presence needed to count someone as here', unit: 's',
    help: 'How much evidence must build up before the arena treats someone as present and wakes up.',
    more: 'The presence score collects evidence from voice (up to one second of evidence per second of loud voice) and punches. When it reaches this, the arena wakes and moves toward warming up. Higher needs sustained noise or several punches; lower reacts to a short sound. It also acts as a floor for "Presence cap".' },
  { section: 'presence', key: 'decay_per_sec', def: 0.2, min: 0, max: 2, step: 0.05, name: 'Presence fade rate', unit: 'per s',
    help: 'How fast collected presence evidence drains away while it is quiet.',
    more: 'Prevents scattered noises from adding up over a long time into a false detection: the score loses this much per second, down to zero. Higher requires the noise to be closer together; 0 never fades. It only changes how easily presence is entered, not how long it lasts once entered (see "Leave after no sign of life for").' },
  { section: 'presence', key: 'max_score', def: 2.0, min: 0.1, max: 10, step: 0.1, name: 'Presence cap', unit: 's',
    help: 'The most presence evidence that can be stored.',
    more: 'Limits how much evidence can pile up, so that after a burst of noise the score returns below the entry level quickly rather than staying high. The cap is never lower than "Presence needed to count someone as here".' },
  { section: 'presence', key: 'leave_timeout_sec', def: 60.0, min: 2, max: 300, step: 1, name: 'Leave after no sign of life for', unit: 's',
    help: 'How long without any voice or punch before the arena decides everyone has left.',
    more: 'Counted from the last evidence (a loud voice frame or a punch). When it runs out the arena is marked empty and goes to suspended from any state, even mid-fight. Raise it so quiet or fighting players are not dropped; lower it to sleep sooner.' },

  // led (brain-rs/src/config.rs LedConfig)
  { section: 'led', key: 'shout_lab_look', def: 1, min: 0, max: 1, step: 1, int: true, bool: true, name: 'SHOUT lab look', unit: '0 off / 1 on',
    help: 'The SHOUT look approved in the LED lab (6.12): solid fill, sparks, rising bolts, colour cycle and the end sequence before FIGHT. 0 = the older preset look.',
    more: 'The brain config key led.shout_lab_look. Its params are led.shout_fx (the params of a lab export; absent = Yarden\'s tuned values). With it on, FIGHT starts after the end sequence (about 4.7 s); off, at once. Takes effect at the next SHOUT.' },
  { section: 'led', key: 'heavy_signatures', def: 0, min: 0, max: 1, step: 1, int: true, bool: true, name: 'Heavy punch signatures', unit: '0 off / 1 on',
    help: 'Every heavy punch draws one of six big signatures on the LEDs, drawn by the brain\'s own renderer. Off (the default) = the preset\'s own heavy effect.',
    more: 'The brain config key led.heavy_signatures (off until after the 9 Dec 2026 event; brain-rs/docs/LEDS.md "Heavy signatures"). On: a heavy punch (power 75 or more) is THUNDER, GOLD RUSH, SHATTER, STROBE, SPLIT or SUPERNOVA in every preset and in the classic look, never the same one twice in a row, the big ones more often deep in a combo. Jabs and hooks do not change. This drives the brain renderer (wasm) the simulator shows; the design sandbox has its own JS signatures.' },

  { section: 'led', key: 'shout_meter_shout_scale', def: 0.4, min: 0, max: 1, step: 0.05, name: 'Voice level prominence over the points bar', unit: '0-1',
    help: 'How strongly the cyan voice level shows over the red-to-amber points bar in SHOUT. 0.4 (the default) lets the points bar lead; 1 = the voice level at full brightness.',
    more: 'The brain config key led.shout_meter_shout_scale (Yarden 4.12: 40% so the points bar leads). It is the strength of the live voice layer the brain draws over the points bar: lower values leave a light cyan wash over the bar, 1 covers it with bright cyan while someone shouts. 0 hides the voice level in SHOUT. It does not change how fast the bar fills. The fight has its own setting (led.shout_meter_fight_scale).' },
  { section: 'led', key: 'fight_shout_red', def: 1, min: 0, max: 1, step: 0.05, name: 'Red shout bar in FIGHT', unit: '0-1',
    help: 'While someone shouts in FIGHT a saturated red bar rises from the floor, as high as the shout is loud (about 40% of the strip for the weakest detected shout, 85% for a full one), and falls back within about a second. 1 (default) = solid red; 0 = off (the faint cyan voice level as before).',
    more: 'The brain config key led.fight_shout_red (Yarden 10.12: "a red light when shouting in fight mode"). It replaces the cyan FIGHT voice level (led.shout_meter_fight_scale) while above 0. Driven by the larger of the live voice level and a detected shout\'s glow, so a detected shout always shows. Drawn over the beat dance and under the punch: a punch during a shout still flashes white and its ring rises over the red. SHOUT, STANDBY and COOLDOWN do not change.' },
  { section: 'led', key: 'shout_fill_boost', def: 1.0, min: 0, max: 2, step: 0.05, name: 'Points bar fill brightness', unit: '0-2',
    help: 'How much the filled part of the SHOUT points bar is lifted to the full brightness of its own colours, with a bright leading edge. 1 (default) = full; 0 = the effect\'s own dimmer bar; above 1 = whiter, brighter edge.',
    more: 'The brain config key led.shout_fill_boost (Yarden 4.12: the bar fill must be the dominant thing in SHOUT, the cyan voice level secondary). Every effect draws its bar fairly dim; this lifts everything below the bar edge so its brightest colour channel reaches full brightness, and lights the last few LEDs under the edge towards white. It does not change how fast the bar fills.' },
  { section: 'led', key: 'shout_low_flame', def: 1.0, min: 0, max: 2, step: 0.05, name: 'Low flame above the bar', unit: '0-2',
    help: 'A small flame above the points bar that moves with any sound (speech included) and rises strongly on a shout. 0 = off.',
    more: 'The brain config key led.shout_low_flame. When someone arrives the strip shows a low flame in the effect\'s accent colour in the part of the column the bar has not reached. It follows the live voice level (the same level the cyan meter uses, so ordinary talking moves it a little) and jumps up with every detected shout. It sits under the bar fill. 0 turns it off.' },
  { section: 'led', key: 'shout_alive', def: 1.0, min: 0, max: 1, step: 0.05, name: 'Alive fill (flicker)', unit: '0-1',
    help: 'The filled part of the SHOUT bar keeps its effect\'s own flicker and adds a flicker that grows from 35% to a full bar. 0 = the flat, evenly bright bar.',
    more: 'The brain config key led.shout_alive. The fill emphasis used to lift every LED to full on its own, which flattened the effect\'s animation; now the lift follows a slow average (about 0.6 s) so the effect\'s own flicker shows. On top, 3-LED cells dim at random 14 times a second, 0% deep at 35% of the bar up to about 38% at full. It only dims, never below 35% of the steady level, so no LED goes dark inside the bar. 0 turns both off.' },
  { section: 'led', key: 'shout_sparks', def: 1.0, min: 0, max: 1, step: 0.05, name: 'Sparks off the fill line', unit: '0-1',
    help: 'Sparks leave the top of the bar in its colour, more and higher as it fills; from 50% the line crackles. 0 = off.',
    more: 'The brain config key led.shout_sparks. From 25% of the bar sparks lift off the fill line (about 4 a second at 60% and 16 at 85%, up to 70 LEDs high near the top), in the session\'s fill colour; from 50% the first few LEDs above the line also crackle. The strength scales the rate and the brightness. 0 turns it off.' },
  { section: 'led', key: 'shout_charge', def: 1.0, min: 0, max: 1, step: 0.05, name: 'Charge-up near the top', unit: '0-1',
    help: 'From 70% jagged arcs flicker through the top of the bar; from 90% the fill pulses faster up to full, ending in a brief strobe. 0 = off.',
    more: 'The brain config key led.shout_charge. Arcs (4-frame white-ish flashes through the top part of the bar) from 70%; from 90% the whole fill pulses 4 to 10 times a second, and a full bar opens with a 0.6 s strobe. The timing of the SHOUT stage is not changed. 0 turns it off.' },
  { section: 'led', key: 'shout_flicker', def: 1.0, min: 0, max: 1, step: 0.05, name: 'Build-up flicker', unit: '0-1',
    help: 'While the bar fills it flickers: fast and nervous at first, slowing into big heavy pulses near the top (Flicker direction flips it). Never dark. 0 = off.',
    more: 'The brain config key led.shout_flicker (brain-rs/led presets/shoutelec.rs). The whole filled part dips in brightness. The rate glides on a log scale from about 6.5 dips a second on an empty bar to about 1.1 at full (about 4.9 at 15%, 1.3 at 90%); the shape follows the rate: irregular quick dips (a quarter of the beats skip) at the fast end, a white slam, a long sag and a quick rise at the slow end. Depth grows from 30% to about 78% of the level; every dip lasts at least 0.13 s and never goes below 22% of the steady level. Time-based, so the same at any frame rate. 0 turns it off.' },
  { section: 'led', key: 'shout_flicker_dir', def: 1.0, min: -1, max: 1, step: 0.1, name: 'Flicker direction', unit: '-1..1',
    help: '1 = the flicker gets slower as the bar fills (default); -1 = it gets faster as it fills; 0 = one steady rate.',
    more: 'The brain config key led.shout_flicker_dir. In between blends the start and end rates (0 = about 3.8 dips a second all the way).' },
  { section: 'led', key: 'shout_electric', def: 1.0, min: 0, max: 1, step: 0.05, name: 'Electricity', unit: '0-1',
    help: 'From about half the bar, short bright arcs jump through the top of the bar and above it with crackle, in the effect\'s colours; more often as it fills. 0 = off.',
    more: 'The brain config key led.shout_electric (after the 17.11 simulator\'s WARMING lightning arcs, commit 5719228). From 45% of the bar: jagged arcs in the effect preset\'s accent colours strike about 1.5 times a second at 45% up to about 10 at full, reaching from up to a third of the strip inside the bar to well above the fill line; each re-strikes and jumps a few LEDs every 70 ms (at least 2 frames on or off at 30 fps), lasting 0.14 to 0.35 s. Single-LED crackle pops (3 to 21 a second) around the fill line. Inside the white bar the gaps of an arc go dark so it reads. 0 turns it off.' },
  { section: 'led', key: 'shout_fill_hue', def: -1, min: -1, max: 360, step: 5, int: true, name: 'SHOUT fill colour (hue)', unit: 'deg, -1 = new each session',
    help: '-1 (default) = every WARMING session fills in a new colour from a pleasant palette (never white, never the idle purple). 0-360 = one fixed hue.',
    more: 'The brain config key led.shout_fill_hue. The effect\'s own bar colours are rotated so their mean hue becomes this one, keeping the gradient. The palette steps so two sessions in a row never repeat a hue.' },
  { section: 'led', key: 'shout_white_point', def: 0.65, min: 0.3, max: 1, step: 0.05, name: 'Fill whitens from', unit: 'bar 0-1',
    help: 'Bar level from which the fill brightens and desaturates toward white, ending as a strong white at full. 1 = never.',
    more: 'The brain config key led.shout_white_point. Below it the fill keeps its colour as it is; from here the whitening ramps up to full white at a full bar (the shape is set by "Whitening exponent").' },
  { section: 'led', key: 'shout_white_exp', def: 1, min: 0.5, max: 6, step: 0.1, name: 'Whitening exponent', unit: 'x',
    help: 'Shape of the whitening ramp above the point: 1 = even, 2 (default) = slow then fast, higher = nearly all of it at the very top.',
    more: 'The brain config key led.shout_white_exp. The white share is ((level - point) / (1 - point)) ^ exponent.' },
  { section: 'led', key: 'strong_echoes', def: 3, min: 0, max: 6, step: 1, int: true, name: 'Strong punch: echo flashes', unit: 'count',
    help: 'How many decaying echo flashes follow a strong punch (2-3 reads as a stutter). 0 = none.',
    more: 'The brain config key led.strong_echoes. A strong punch (see "Strong punch from power") flashes in its own colour, then this many weaker flashes 0.11 s apart, each 55% of the one before.' },
  { section: 'led', key: 'punch_flash_ms', def: 130, min: 20, max: 300, step: 5, int: true, name: 'Punch: flash length', unit: 'ms',
    help: 'Every punch starts with a short flash of the whole strip at the hit, then the light rises from the bottom. How long the flash lasts at full strength; the rise begins when it is over. Default 130 (6.12: at 80 ms it read as a flicker on the real strip).',
    more: 'The brain config key led.punch_flash_ms. The flash is one colour on every LED and nothing else for its length. Its brightness follows the punch power and the "Punch flash and rise" strength.' },
  // The open choices for 7.12 (docs/LEDS.md): keys of the brain's led.punch_fx object (`punchFx` = the key there), all off / at
  // Yarden's look by default. BrainLeds.pushFightLook pushes them to every fight renderer; exportYaml and the picks write them as one
  // `punch_fx: {...}` line with only the changed keys.
  { section: 'led', key: 'punch_fx_rise_shape', punchFx: 'rise_shape', def: 0, min: 0, max: 2, step: 1, int: true, name: 'Punch rise: shape', unit: '0 column / 1 ring / 2 both',
    help: 'How the light that rises after a punch is shown: 0 = the solid column (default, as tuned), 1 = the white ring of the LED lab instead, 2 = the column with the ring over it.',
    more: 'The brain config key led.punch_fx.rise_shape (the lab\'s "shape: column / ring / both", lab/effects/ring.js). The ring follows the column\'s head (same height, timing, continuation of a quick follow-up punch), a short white band with a fading trail, added over the dance so the dance stays visible. The sparks and the timing segment are the same in every shape. A change cuts the running fight strips over at once.',
    quick: [{ v: 0, label: 'column' }, { v: 1, label: 'ring' }, { v: 2, label: 'both' }] },
  { section: 'led', key: 'punch_fx_flash_guard', punchFx: 'flash_guard', def: 0, min: 0, max: 1, step: 1, int: true, name: 'Punch flash: guard', unit: '0 off / 1 on',
    help: 'Flash limits for photosensitivity and current. 0 (default) = the flash as tuned. 1 = at most "guard: flashes per second" flashes start in any second (the rest are skipped) and none is brighter than "guard: brightness cap".',
    more: 'The brain config key led.punch_fx.flash_guard. Counts the impact flash and the strong / medium punches\' echo flashes. The default 3 a second is the general photosensitive-epilepsy limit (WCAG 2.3.1 "three flashes", the same in Ofcom\'s and ITU-R BT.1702\'s broadcast guidance). Not covered: the explosion\'s white flash at fight start and bar full, and the SHOUT head flicker (its own fixed 8 Hz cap).',
    quick: [{ v: 0, label: 'off' }, { v: 1, label: 'on' }] },
  { section: 'led', key: 'punch_fx_flash_guard_amp', punchFx: 'flash_guard_amp', def: 0.6, min: 0.05, max: 1, step: 0.05, name: 'Punch flash guard: brightness cap', unit: '0-1',
    help: 'With the guard on: the brightest a punch flash or echo may be. 0.6 (default) is about 40 % of the full-white current at the station (WLED colour gamma 1.8). No effect with the guard off.',
    more: 'The brain config key led.punch_fx.flash_guard_amp. A flash of amplitude a lights every LED at a x its colour; docs/POWER_FLASH_CURRENT.md has the current per column at full white.' },
  { section: 'led', key: 'punch_fx_flash_guard_per_sec', punchFx: 'flash_guard_per_sec', def: 3, min: 1, max: 10, step: 1, int: true, name: 'Punch flash guard: flashes per second', unit: 'max',
    help: 'With the guard on: at most this many flashes may start in any one second; a flash over the count is skipped (the rise still plays). 3 (default) = the photosensitivity limit. No effect with the guard off.',
    more: 'The brain config key led.punch_fx.flash_guard_per_sec. A strong punch is a flash and 3 echoes within 0.7 s: at 3 the third echo is skipped. Two punches a second with no echoes are not touched.' },
  // Punch v2 (Yarden 7.12, docs/LEDS.md "Punch v2"): the lab's new punch behind a switch, ON by default since 8.12 (Yarden: no descending light after a punch; the switch brings the old punch back). `led.punch_fx.v2`; the lab's other sliders are
  // keys of the same brain object (`v2_hold`, `v2_kick_size`, ... `punch_fx` in config.yaml, `cfg.punch_fx` here), at the lab's defaults.
  { section: 'led', key: 'punch_fx_v2', punchFx: 'v2', def: 1, min: 0, max: 1, step: 1, int: true, name: 'Punch v2: the new punch', unit: '0 off / 1 on',
    help: 'On (default since 8.12) = Punch v2 from the LED lab: a short dim white flash (about 90 ms), a thin white ring that climbs through the dance and fades out at the top, the dance kicked instead of ducked, a wave in the scene colour on every 5th punch of a streak, two rings meeting in the middle on the beat. Nothing falls back down. Off = the punch of before 8.12 (flash, rise column, echoes, falling timing segment).',
    more: 'The brain config key led.punch_fx.v2 (the lab\'s "Punch v2" switch, lab/punchv2.js). While it is on, "Punch rise: shape" does nothing (as in the lab: the old column and ring only come back through descent switches, which are off) and the echo flashes, the falling timing segment and the effects table\'s extra effects (the heat ring) are not drawn; the flash guard below still caps the new flash. The lab\'s tunables are keys of the same object (v2_hold, v2_fade, v2_low, v2_high, v2_kick_size, ...: docs/LEDS.md "Punch v2"). A change cuts the running fight strips over at once.',
    quick: [{ v: 0, label: 'off' }, { v: 1, label: 'on' }] },
  { section: 'led', key: 'echo_zone', def: 100, min: 5, max: 100, step: 5, int: true, name: 'Echo flashes: zone', unit: '% of the strip',
    help: 'How much of the strip a strong punch\'s echo flashes cover, from the bottom. 100 (default) = the whole strip; less = only the lower part.',
    more: 'The brain config key led.echo_zone. Needs "Strong punch: echo flashes" above 0. Below 100, or with a fade, an echo is a light drawn over the frame (the rise and the beat stay under it) instead of a block that replaces the whole frame for its hold.' },
  { section: 'led', key: 'echo_fade_ms', def: 120, min: 0, max: 300, step: 10, int: true, name: 'Echo flashes: fade', unit: 'ms',
    help: 'How long an echo flash fades out after its hold instead of cutting. Default 120; 0 with zone 100 = the old hard whole-strip blocks.',
    more: 'The brain config key led.echo_fade_ms (6.12: the hard echo blocks flickered on the real strip). Exponential fade with this time constant.' },
  { section: 'led', key: 'out_release_ms', def: 60, min: 0, max: 300, step: 10, int: true, name: 'Strip output: release', unit: 'ms',
    help: 'Real strip only, FIGHT: every LED fades out over this time instead of cutting (instant attack, exponential release), so pulses fade and the flash itself stays crisp. Default 60 (Yarden 6.12); 0 = off.',
    more: 'The brain config key led.out_release_ms (the led crate\'s smooth.rs). The brain applies it to every FIGHT frame it sends WLED, the simulator to the FIGHT frame it sends the bridge (js/live.js); the simulator page keeps drawing the raw frame. SHOUT and WARMING go out as drawn, and so do the punch flash and the frame after it. It never dims a frame and never delays a rise, so the flash lands on its own frame; above about 100 ms the flash on the wire gets longer.' },
  { section: 'led', key: 'cooldown_light', def: 1, min: 0, max: 1, step: 0.05, name: 'Cooldown: yellow light', unit: '0-1',
    help: 'In the cooldown the strip starts full in warm yellow and slowly empties from the top, so it shows how much of the cooldown is left; it is empty exactly when the cooldown ends. The slider is its brightness; 0 = off, the old fade in the fight\'s colour.',
    more: 'The brain config key led.cooldown_light. The light eases in over under a second, the edge at the top is soft (about 3 LEDs wide), and the level follows the cooldown length ("Cooldown length"), so a changed length still empties exactly at the end.' },
  { section: 'led', key: 'standby_hue', def: 138, min: 0, max: 360, step: 5, int: true, name: 'Idle breath: colour', unit: 'hue deg',
    help: 'Colour of the slow breath while nobody is in the arena (idle and suspended): a hue, 0 = red, 120 = green, 240 = blue; default 138 (green, Yarden’s lab values).',
    more: 'The brain config key led.standby_hue. Full saturation; the brightness comes from the floor and peak sliders.' },
  { section: 'led', key: 'standby_period_sec', def: 4, min: 2, max: 20, step: 0.1, name: 'Idle breath: length', unit: 's',
    help: 'Seconds for one breath, bottom to top and back. Default 4.',
    more: 'The brain config key led.standby_period_sec. A raised cosine, so the turns at the top and bottom are smooth. When the arena empties the light first rises from dark to the floor ("Idle breath: ease-in"), then breathes.' },
  { section: 'led', key: 'standby_floor', def: 0.45, min: 0, max: 1, step: 0.05, name: 'Idle breath: lowest level', unit: '0-1',
    help: 'Brightness at the bottom of each breath. Default 0.45: the strip never goes dark while it breathes.',
    more: 'The brain config key led.standby_floor, a level like the screen colour (the bridge applies its gamma; the strip\'s own brightness scales it).' },
  { section: 'led', key: 'standby_peak', def: 1, min: 0, max: 1, step: 0.05, name: 'Idle breath: highest level', unit: '0-1',
    help: 'Brightness at the top of each breath. Default 1.',
    more: 'The brain config key led.standby_peak. At the event the brain sends wled.effects.standby_brightness as the strip\'s master brightness with it.' },
  { section: 'led', key: 'standby_ease_sec', def: 4.2, min: 0, max: 10, step: 0.1, name: 'Idle breath: ease-in', unit: 's',
    help: 'When the arena empties, the light rises from dark to the lowest level over this long, then breathes. Default 4.2.',
    more: 'The brain config key led.standby_ease_sec (the lab\'s STANDBY "ease").' },
  { section: 'led', key: 'standby_snap', def: 1, min: 0, max: 1, step: 1, int: true, bool: true, name: 'Idle breath: whole levels', unit: '0 off / 1 on',
    help: 'On (default): the breath steps through whole brightness levels of the real strip, so every LED shows the same level (no lines crawling along the strip).',
    more: 'The brain config key led.standby_snap (the lab\'s STANDBY "snap"). The simulator engine snaps each frame to the PC bridge\'s pipeline from its status (brightness, gamma, WLED bus brightness; the home strip\'s 0.7 / 2.2 / 37 until the status arrives). The brain streams to WLED with no bridge and no dither, so it does not snap.' },
  { section: 'led', key: 'timing_fall_from_led0', def: 0, min: 0, max: 1, step: 1, int: true, name: 'Timing segment starts at LED 0', unit: '0 / 1',
    help: '0 (default) = the segment starts at the top (LED 179 of 180) and falls to LED 0, the bottom the SHOUT bar fills from. 1 = it starts at LED 0 and rises.',
    more: 'The brain config key led.timing_fall_from_led0, the one place that decides the direction. In the simulator column LED 0 is drawn at the bottom, like the SHOUT bar.' },
  { section: 'led', key: 'meter_max_tier', def: 1, min: 0, max: 3, step: 1, int: true, name: 'Activity meter: highest tier', unit: '0-3',
    help: 'Sustained hard punching fills a hidden activity meter. 0 = off (no dance growth, no extra effects), 1 = on: the dance grows from the lower part to the whole strip as the meter fills, and the extra effects come from the effects table (led.fight_fx; by default the heat ring on punches of power 75+). 2 and 3 only shift the punch colours to arcade / storm and are not rolled out: keep 1.',
    more: 'The brain config key led.meter_max_tier (Yarden 5.12, docs/GAME.md "Activity meter"). Fights start in fire (inferno) instead of a random preset. The meter fills with punch power x rate (one lucky hit does not move it) and drains in a few seconds without punches; tier 1 from 20 %, tier 2 from 50 %, tier 3 from 80 % full. Colours crossfade over 1 s when the tier changes. Since 6.12 the tier no longer picks the extra effects (the effects table does); the tier 2 and 3 colours are the older scheme (docs/GAME.md).' },
  { section: 'led', key: 'meter_fill_sec', def: 20, min: 2, max: 120, step: 1, name: 'Activity meter: fill time', unit: 's',
    help: 'Seconds of sustained full-power punching (about two hard punches a second) that fill the meter from empty. Higher = harder to reach the top tiers.',
    more: 'The brain config key led.meter_fill_sec. With 20 s, punching at power 85 twice a second reaches tier 1 after about 4 s, tier 2 after 10 s and tier 3 after 16 s. The meter never climbs past what the current punching sustains, so medium punches stay in tier 1 however long they go on.' },
  { section: 'led', key: 'meter_drain_sec', def: 3, min: 0.5, max: 30, step: 0.5, name: 'Activity meter: drain time', unit: 's',
    help: 'Seconds a full meter takes to empty once the punching stops. Tier 0 (fire) comes back about this long after the last punch.',
    more: 'The brain config key led.meter_drain_sec. The meter falls toward what the punching sustains at most this fast; a short pause between punches costs little, a stop drains it.' },
  { section: 'led', key: 'fullstrip_sec', def: 3, min: 0.5, max: 30, step: 0.5, name: 'Full strip: time to full', unit: 's',
    help: 'Seconds of punching (once a second or more, power 30+, from anyone) until the beat dance reaches its full-strip look: it rests at 80 % of the strip and the beats and kicks lift it to the top for a moment (9.12). Lower = it gets there faster.',
    more: 'The brain config key led.fullstrip_sec (Yarden 6.12, "when players are hitting and active, the dancing lights fill the WHOLE strip"). Its own fast follower, not the activity meter level: a punch of power 30+ keeps it climbing for 1.25 s, so punching once a second climbs without a pause; the growth is eased (smoothstep), no jumps. Needs "Activity meter: highest tier" 1 or more (0 = off). The tiers and colours keep their own timing.' },
  { section: 'led', key: 'fullstrip_drain_sec', def: 4, min: 1.5, max: 30, step: 0.5, name: 'Full strip: drain time', unit: 's',
    help: 'Seconds from the last punch until the beat dance is back to the lower part of the strip. It holds for 1.25 s (the gap that still counts as punching), then shrinks smoothly.',
    more: 'The brain config key led.fullstrip_drain_sec. A full strip is empty this long after the last punch; a strip that was only part way up empties sooner.' },
  { section: 'led', key: 'fullstrip_min_lit', def: 0.6, min: 0, max: 1, step: 0.05, name: 'Full strip: brightness between beats', unit: '0-1',
    help: 'At a full strip, how bright the dance stays between beats, as a share of the beat. 0 = dark between beats (the old look); 1 = no pump at all. Default 0.6: it keeps pumping, the whole strip stays lit.',
    more: 'The brain config key led.fullstrip_min_lit. Dance mode (drum hits 3): the brightness between beats (danceFightBeatDim) and the columns the pattern leaves dark (danceFightBed) go to this at a full strip. Wave modes: the glow between beats (rest) goes to half of it, added to the pump.' },
  // simulator-only (not in config.yaml)
  { section: 'sim', key: 'shout_punch', def: 1, min: 0, max: 1, step: 1, int: true, bool: true, noPick: true, name: 'Punches react in SHOUT', unit: '0 off / 1 on',
    help: 'A punch while the SHOUT bar fills (WARMING) shows the same white flash and rising ring as in FIGHT, over the bar, and plays the punch sound. It fills nothing: no points, no music, no FIGHT. 0 = punches show nothing in SHOUT (as before 10.12).',
    more: 'Yarden 10.12 ("both games run in parallel"): a simulator trial before any brain change. The punch is Punch v2 exactly as FIGHT draws it (same flash, ring timing and height by power, v2_ring_lo .. v2_ring_hi), from a second FIGHT renderer whose punch layer is put over the SHOUT frame; no accents, no beat-dance kick, no red shout bar. The SHOUT bar, its end sequence, the score, the music and every timer stay as they are; frames without a punch are the same bytes as with this off. Gated by the "Punch" light switch and strength; the sound by the punch-sound switch. Not one of the picks (never saved or reverted by them).' },
  { section: 'sim', key: 'festive_from_power', def: 40, min: 0, max: 100, step: 1, name: 'Festive punch from power', unit: 'power (0-100)',
    help: 'Below this a punch is plain (flash, rise, fall). From here up to "Strong punch from power" it gets more festive with power: 1 echo flash from about 51, sparks from about 55, 2 echoes from about 63, the rise colour moving toward the strong colour. At or above the strong power nothing changes.',
    more: 'Yarden 5.12: festivity grows gradually from a medium punch instead of jumping at 75. Festivity = (power - this) / (strong - this), 0..1, on the raw power (js/scoring.js punchFestivity); the led crate maps it to echo flashes (round down of festivity x "Echo flashes" + 0.05), sparks from 0.42 (4 close ones, growing to the strong 16) and a rise colour mixed festivity^1.5 toward the strong colour. Gated and scaled by the "Strong punch" toggle and strength. The brain ramps the same way from arena.festive_from_power; "Save my picks" writes this value there (simulator/live/picks.py).' },
  { section: 'sim', key: 'beat_dance', def: 2, min: 0, max: 6, step: 1, int: true, name: 'Lights dance to the beat', unit: '0 off / 1 wave / 2 strong / 4 flash / 5 mix / 6 smooth',
    help: 'Prototype (card 930): in FIGHT, and in every state while a song plays from the Music view, the lower lights pump with the music\'s beat, inner and outer columns taking turns; a punch makes the dance brighter and taller for a moment. Default 2, the stronger pump (Yarden 5.12: "I like mode 2 best"); 1, 2 and 3 are options A (as is), B (stronger) and C (subtler) on the card; 4 (Yarden 4.12) is a fast flash of the whole strip on every beat instead of the pump, brighter on downbeats. 5 (Yarden 4.12) is a mix: the pump stays underneath and the whole strip swells softly with the beat on top, never dark between beats (Yarden 5.12: it was a flash per beat, too flickery); "Mix: swell vs wave" sets the balance, "Smoothness" how calm. 6 (Yarden 5.12, "too flickery") is smooth: the lower lights stay on and swell softly on each beat while their colour glides between two shades of the scene\'s colour every bar, never switching on and off; a kick pushes the swell and the drum hits draw on top as usual; "Smoothness" sets how calm. It only adds light, so punch effects stay as they are.',
    more: 'Beat times come from music/beats.json (music/beats.py, offline, per track) and follow the play position of the fight music. No music or no grid for the track: nothing is drawn. Drawn over the brain renderer\'s frame (js/beatlayer.js); not in brain-rs yet.' },
  { section: 'sim', key: 'beat_flash_mix', def: 0.5, min: 0, max: 1, step: 0.05, name: 'Mix: swell vs wave', unit: '0 wave / 0.5 both / 1 swell',
    help: 'Only for "Lights dance to the beat" = 5 (mix): how much of the whole-strip swell vs the pumping wave. 0 = only the wave, 0.5 = both at full strength, 1 = only the swell.',
    more: 'Yarden 4.12 ("maybe best a mix"); since 5.12 the top layer is a smooth swell (brightness and colour change with the beat, never dark) instead of a flash per beat, which was too flickery. The wave is drawn at min(1, 2 x (1 - this)) of its light and the swell at min(1, 2 x this). Sim prototype (js/beatlayer.js), not in brain-rs.' },
  { section: 'sim', key: 'beat_smooth', def: 0.6, min: 0, max: 1, step: 0.05, name: 'Smoothness', unit: '0 lively / 1 calm',
    help: 'For "Lights dance to the beat" = 5 (mix) and 6 (smooth): 0 = deeper swells that fall within a beat, 1 = shallow swells that fall over two beats and a slower colour glide.',
    more: 'Yarden 5.12 ("too flickery; change with the song\'s rhythm instead of on and off"). Sets the fall time (0.35-1.55 beats), the rise (60-160 ms), the swell depth (100-40 %) and the colour glide. Sim prototype (js/beatlayer.js), not in brain-rs.' },
  { section: 'sim', key: 'drum_hits', def: 0, min: 0, max: 3, step: 1, int: true, name: 'Lights hit with the drums', unit: '0 off / 1 all together / 2 instruments / 3 dance',
    help: 'Prototype (card 930). Default 0 (Yarden 4.12: the first effect, low lights that pump on the beat, reads better than the full-strip dance). 1: every strong kick flashes the lower lights of all columns and every snare shoots a streak up the outer columns. 2 (Yarden 4.12): each column is one instrument in its own colour (kick ember flash, snare ice streak, melody violet rising band, hi-hats gold shimmer); only a strong kick on an accented beat lights every column together. 3 (Yarden 4.12, dancing lights): whole columns turn on and off in a pattern (swap, chase, bounce, mirror, build, scatter) that changes with each song section and every 4 bars; calm parts swap slowly, loud parts chase on eighths, a drop hits every column; snares light the dark columns, hi-hats sparkle.',
    more: 'Kick and snare times come from music/beats.py (offline, per track: band-limited onsets, weak hits dropped so hi-hats and bass notes do not flicker). Short white-mixed flashes, so they read as hits rather than glow; a punch makes them taller and brighter too. Needs "Lights dance to the beat" on.' },
  { section: 'sim', key: 'time_scale', def: 1, min: 1, max: 20, step: 1, int: true, name: 'Game speed-up', unit: 'x',
    help: 'Runs the game clock faster so you can test long timers quickly. The microphone stays real time.',
    more: 'Multiplies the simulated clock: timers like fight length, cooldown and energy drain all run this much faster, while the microphone and shout timing do not. Handy for waiting out a 3 minute fight; keep it at 1 when judging how shouting feels.' },
  { section: 'sim', key: 'shadow_hp', def: 900, min: 20, max: 2000, step: 10, int: true, name: 'Shadow health', unit: 'HP',
    help: 'How much damage the shadow takes before it is knocked out. Applies from the next fight: a running fight keeps its health.',
    more: 'A proposal for the game, not part of the brain. Each punch removes power x "Damage per punch power" (more with a combo), so with the defaults a medium punch of 50 does 15 damage: about 60 punches, or 30 to 45 s of steady punching with combos (real bag hits may read stronger until the sensor is calibrated). A knockout plays the victory finale; then a tougher shadow rises for the next round (see "Health growth per round"), or the fight ends if "knocking out the shadow ends the fight" is ticked.' },
  { section: 'sim', key: 'round_hp_growth', def: 0.3, min: 0, max: 1.5, step: 0.05, name: 'Health growth per round', unit: 'x per round',
    help: 'How much more health each new shadow has than the one before. 0.3 = round 2 has 30% more, round 3 69% more. Applies from the next round.',
    more: 'After a knockout and the victory finale a new shadow rises for the next round with the previous round\'s health x (1 + this), so it compounds: with the default 900 HP and 0.3, rounds 2, 3 and 4 have 1170, 1521 and 1977 HP. The fight clock pauses during the finale. 0 keeps every round the same. Sim proposal, not exported.' },
  { section: 'sim', key: 'round_regen_per_sec', def: 4, min: 0, max: 30, step: 0.5, name: 'Shadow healing from round 2', unit: 'HP/s per round',
    help: 'From round 2 the shadow heals while nobody punches it (after a 1 s pause). Rises by this much every round.',
    more: 'The pressure that grows with the rounds: the shadow heals (round - 1) x this many HP per second whenever no punch has landed for more than 1 s, up to its full health. Round 1 never heals. With the default 4, a 3 s pause in round 2 gives back about 8 HP, about half a medium punch, so steady punching still wins but resting costs. The HP bar shows "(healing)" while it heals. Sim proposal, not exported.' },
  { section: 'sim', key: 'combo_max', def: 1.5, min: 1, max: 3, step: 0.1, name: 'Maximum combo bonus', unit: 'x',
    help: 'The most a fast run of punches can multiply damage by.',
    more: 'Each punch within a second of the previous one adds +10% damage, up to this cap. At 1.5 a run of 6 quick punches reaches the cap; at 1 combos do nothing. A high cap rewards fast flurries and shortens fights a lot.' },
  { section: 'sim', key: 'damage_per_power', def: 0.3, min: 0.05, max: 2, step: 0.05, name: 'Damage per punch power', unit: 'HP/pt',
    help: 'How much health a punch takes off per point of punch power (1 to 100).',
    more: 'Damage is punch power x this, multiplied by a combo bonus of +10% per punch landed within a second of the previous one (capped by "Maximum combo bonus"). Together with "Shadow health" it sets how many punches a KO takes. Simulator only.' },
  { section: 'sim', key: 'synth_shout_db', def: 45, min: 0, max: 70, step: 1, int: true, name: 'Shout button loudness', unit: 'dB',
    help: 'How loud the on-screen SHOUT button pretends to be, compared to the background.',
    more: 'The button feeds fake audio frames through the real detector, so this must clear "Loudness above background needed" (30 dB, or 38 dB during music) for it to count. At 45 dB it passes in both cases; lower it to test how the detector reacts to weaker shouts.' },
  { section: 'sim', key: 'cal_room_floor_dba', def: 45, min: 30, max: 70, step: 1, int: true, name: 'Station background noise (for ear calibration)', unit: 'dBA',
    help: 'How loud the hall around the station is. With a calibrated volume, a shout N dB above the background plays at this + N dBA in your ear.',
    more: 'Used only by "Calibrate loudness" (what you hear from the SHOUT button, the Shout pad and the demos); the detector and the game still get exactly N dB. 45 dBA is an event hall near the microphone. At most 95 dBA is ever played. Simulator only.' },
  { section: 'sim', key: 'fight_inactivity_warn_sec', def: 5, min: 0, max: 30, step: 1, int: true, name: 'Heartbeat warning before the fight times out', unit: 's',
    help: 'When the fight is this close to ending for lack of punches, a heartbeat starts and fades out. 0 = no warning.',
    more: 'Counts down the last seconds of "End fight after no punches for". The heartbeat begins at half its normal level and fades to silence at the moment the fight ends; the next punch stops it at once. Needs the "Heartbeat before the fight times out" switch on. Simulator only: the brain has no heartbeat cue.' },
  { section: 'sim', key: 'cooldown_music_fade_sec', def: 4, min: 0, max: 30, step: 0.5, name: 'Music fade-out after the fight', unit: 's',
    help: 'At the start of the cooldown the fight music fades out over this time, then stops (default 4 s, Yarden 5.12). 0 = it stops at once.',
    more: 'Whatever ended the fight with a K.O. in it (time up, song over, no punches, knock-out). A game with no K.O. stops the music at once with the defeat stinger. Simulator / PC engine only.' },
  { section: 'sim', key: 'wind_return_sec', def: 8, min: 0.5, max: 30, step: 0.5, name: 'Wind comes back over', unit: 's',
    help: 'In the cooldown the empty-arena night wind (wind and crickets) fades back in over this time (default 8 s). Its volume is the mixer\'s "wind".',
    more: 'The wind is off from SHOUT on and comes back in COOLDOWN, so it is there when the arena is empty again. Simulator / PC engine only.' },
  { section: 'sim', key: 'hit_fx_variety', def: 1, min: 0, max: 1, step: 1, int: true, name: 'Varied punch effects', unit: '0 off / 1 on',
    help: 'Gives every punch its own named light-and-screen effect. Off = the original white flash for every heavy punch.',
    more: 'On: jabs get a small coloured spark on one column, hooks a mid-size sweep, ring or double pop, and heavies one of six big signatures (THUNDER, GOLD RUSH, SHATTER, STROBE, SPLIT, SUPERNOVA). The same one never comes twice in a row, and deep in a combo the biggest ones come up more often and leave their colour on the column tops. Off brings back the plain white flash on heavies. Sim proposal, not exported.' },
  { section: 'sim', key: 'hit_fx_intensity', def: 1, min: 0.3, max: 1.5, step: 0.05, name: 'Punch effect strength', unit: 'x',
    help: 'How bright the punch effects are on the LED columns and how strong the screen flashes and shake are.',
    more: 'Scales the punch signatures on the LEDs and the matching screen moments. The whole LED frame stays under the strip brightness cap (mean level 0.72) whatever this is set to, so above 1 the effects get bolder but never a white wall. Screen shake is off for anyone with "reduce motion" set in their system. Sim proposal, not exported.' },
  // flicker options (5.12, Yarden: "the lights flicker a bit too much; in the simulator it looks good, the problem is the real LEDs"); simulator-only; their defaults change nothing
  { section: 'sim', key: 'out_floor', def: 0, min: 0, max: 60, step: 1, int: true, name: 'Strip output: dim floor', unit: '0-255',
    help: 'Real strip only: a light at or below this level (and not fading from a brighter one) goes dark, so the dither does not shimmer it between 0 and one duty level. 0 = off.',
    more: 'The led crate\'s smooth.rs, with "Strip output: release". The bridge keeps an LED the page shows at 24 or more lit at one level at least; this removes the dimmer ones first.' },
  // 8.12 (Yarden, real strip: "the explosion sound comes a little before the red light"): sounds cued to a strip frame wait for the light's trip
  { section: 'sim', key: 'light_delay_ms', def: 40, min: 0, max: 300, step: 5, int: true, name: 'Light delay on the real strip', unit: 'ms',
    help: 'How long the real strip lags the picture, so the explosion sound can wait for it. The SHOUT-end explosion sound is delayed by this much after the fireball is drawn. Raise it if you hear the boom before the red light, lower it if the light comes first. 0 = no delay (the sound lands on the drawn frame).',
    more: 'Measured on the PC (test/shout_blast_light_delay_e2e.mjs): the fireball\'s first UDP packet leaves the bridge a median 30 ms after the moment the sound is scheduled for (the page\'s 35 fps strip sampler, 2 to 40 ms, plus the bridge, about 1 ms), and WLED shows it about 10 ms later (an estimate: WLED draws a DNRGB packet as it arrives, 180 LEDs take 5 ms to clock out, plus Wi-Fi). Only sounds cued to a strip frame use it (today the explosion at the SHOUT end sequence\'s fireball); punch sounds and the FIGHT-entry sound play when they happen. Applies at once, also on the PC engine. Sim only, not exported.' },
  { section: 'sim', key: 'hat_sparkle', def: 1, min: 0, max: 1, step: 0.05, name: 'Dance hi-hat sparkle', unit: '0-1',
    help: 'Strength of the random hi-hat twinkle on lit columns in the dance drum mode (3). 0 = none.',
    more: 'The twinkle redraws about 14 % of the LEDs at random every frame. Sim only, not exported.' },
  { section: 'sim', key: 'leds_per_column', def: 180, min: 10, max: 300, step: 5, int: true, name: 'LEDs per column', unit: 'LEDs',
    help: 'How many LEDs the simulator draws in each column (the brain renderer draws 5 columns, the design sandbox 4). Default 180: each real column is one 3 m strip at 60 LEDs/m = 180 LEDs.',
    more: 'Only changes the on-screen LED preview. When the bridge drives a real strip it resamples the picture to the strip length, so this does not change the hardware.' },
];

const LS_KEY = 'sw-sim-tunables-v1';

export function defaults() {
  const o = {};
  for (const t of TUNABLES) o[t.key] = t.def;
  return o;
}

/** Code defaults with Yarden's saved picks (picks.json) on top: what a browser with no saved values of its own starts from. */
export function base() {
  const o = defaults();
  for (const [k, v] of Object.entries(PICKS.cfg)) if (k in o && typeof v === 'number' && !NO_PICK.has(k)) o[k] = v;
  return o;
}

/** Tunables the picks never hold (`noPick`: a simulator trial switch such as shout_punch): never saved, reverted or read from picks.json. */
export const NO_PICK = new Set(TUNABLES.filter((t) => t.noPick).map((t) => t.key));
/** The tunables "my picks" save, compare and revert. */
export const PICK_TUNABLES = TUNABLES.filter((t) => !t.noPick);

// Defaults that changed: a saved value equal to its old default is dropped so the new default applies.
const OLD_DEFAULTS = { shadow_hp: [250] };
export function loadTunables() {
  const o = base();
  if (ENGINE_PAGE) return o; // the engine starts from the picks (picks_load.js ENGINE_PAGE)
  try {
    const saved = JSON.parse(localStorage.getItem(LS_KEY) || '{}');
    for (const [k, olds] of Object.entries(OLD_DEFAULTS)) if (olds.includes(saved[k])) delete saved[k];
    for (const t of TUNABLES) if (typeof saved[t.key] === 'number') o[t.key] = saved[t.key];
  } catch { /* ignore */ }
  return o;
}

export function saveTunables(cfg) {
  // Only values changed from the defaults + picks, so later default changes still reach this browser.
  const d = base(), diff = {};
  for (const t of TUNABLES) if (cfg[t.key] !== d[t.key]) diff[t.key] = cfg[t.key];
  try { localStorage.setItem(LS_KEY, JSON.stringify(diff)); } catch { /* ignore */ }
}

function fmt(t, v) {
  if (t.bool) return v >= 1 ? 'true' : 'false';
  if (t.int) return String(Math.round(v));
  const s = String(Math.round(v * 1000) / 1000);
  return s.includes('.') ? s : s + '.0';
}

export function formatValue(t, v) { return fmt(t, v); }

/** The `led.punch_fx` tunables (config.js `punchFx`) that differ from their defaults, as the brain's one-line YAML map `{key: value, ...}` ('{}' = none). */
export function punchFxYaml(cfg) {
  const kv = TUNABLES.filter((t) => t.punchFx && fmt(t, cfg[t.key] ?? t.def) !== fmt(t, t.def)).map((t) => `${t.punchFx}: ${fmt(t, cfg[t.key])}`);
  return `{${kv.join(', ')}}`;
}

/** Changed (non-sim) keys as config.yaml fragments, grouped by section. */
export function exportYaml(cfg) {
  const bySection = new Map();
  const pfx = punchFxYaml(cfg);
  if (pfx !== '{}') bySection.set('led', [`  punch_fx: ${pfx}  # default {} (the open choices for 7.12, docs/LEDS.md)`]);
  for (const t of TUNABLES) {
    if (t.section === 'sim' || t.punchFx) continue;
    const v = cfg[t.key];
    if (fmt(t, v) === fmt(t, t.def)) continue;
    if (!bySection.has(t.section)) bySection.set(t.section, []);
    bySection.get(t.section).push(`  ${t.key}: ${fmt(t, v)}  # default ${fmt(t, t.def)}`);
  }
  if (!bySection.size) return '# No changes from brain-rs/config.yaml defaults.';
  const out = ['# Paste/merge into brain-rs/config.yaml (changed keys only)'];
  for (const [s, lines] of bySection) out.push(`${s}:`, ...lines);
  return out.join('\n');
}
