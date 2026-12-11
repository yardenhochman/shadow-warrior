# Game rules and modes

Status: **agreed 2026-11-28. The modes, transitions and error indication are implemented** (bead `11x`, brain-rs
`ArenaState` Off / Standby / Shout / Fight / Cooldown). **Scoring is implemented** (bead `0da`): the two bars, shout and
punch points with their strong-hit modifiers, the decay, `Event::FightBarFull`, and every number in the Tunables table
(config section `arena`, dashboard card "Game scoring & timing", `/api/arena/tuning`). **Still pending:** `dgl` (effect
presets, random preset; `FightBarFull` plays the explosion since 5.12), `c67` (SHOUT meter threshold).
**Since 5.12 the brain drives the strip at the event** (not the PC simulator): brain-rs plays the FIGHT stage as the
simulator does (punch base effect and accents from the gallery roles, rounds, the inactivity heartbeat, the beat dance mode 2
with the punch duck, the SHOUT look, the cooldown fade); `brain-rs/src/services/wled_manager/stage_port.rs` checks it frame by
frame against the simulator's engine path. Other beads: `1cz` / `un7` (station
UI and mDNS), `civ` (bag power). `brain-rs/README.md` has a short summary.

Decisions from the 2026-11-28 review are folded in below. Numbers marked **(initial)** are agreed starting values to calibrate on the real installation.

## Modes

| # | Mode | Meaning | Lights | Reacts to |
|---|------|---------|--------|-----------|
| 0 | **OFF** | Disconnected, turned off (schedule), or error | off, or an error light (see *Error indication*) | nothing |
| 1 | **STANDBY** | No user detected | minor light so the installation can be found | presence only. Shouts and punches are ignored. |
| 2 | **SHOUT** | User detected; the user shouts to charge the energy bar | shout meter, energy bar, shout glow | shouts (sound) |
| 3 | **FIGHT** | SHOUT succeeded; punches and shouts both score | fire fight look with the activity meter's tiers, punch effects, shout effects, music | punches and shouts |
| 4 | **COOLDOWN** | Fight is over | cooldown look | nothing, for the cooldown time |

## Transitions

```
            presence                     energy bar full
 STANDBY ───────────▶ SHOUT ──────────────────────────────▶ FIGHT
    ▲                  │  ▲                                  │
    │  presence lost   │  │ cooldown time over               │ time out, song over,
    └──────────────────┘  └───────── COOLDOWN ◀──────────────┘ or no punch/shout for X s

 any mode ── error / disconnected / schedule closed ──▶ OFF  (OFF ── recovered ──▶ STANDBY)
```

- **OFF to STANDBY** when the problem clears or the schedule opens.
- **STANDBY to SHOUT** when presence is detected (radar, station, microphone, punches: the fused presence service).
- **SHOUT to STANDBY** only when presence is lost. There is no timeout for silence (today's
  `warming_timeout_sec` goes away).
- **Without the presence sensor** (Yarden, 30.11, answer A): when the station does not answer, or the dashboard
  "No sensor" box is ticked (for a radar that answers but is wrong), the radar is ignored. Voice or a punch then
  wakes SHOUT, and **30 s without voice or a punch** goes back to STANDBY (`presence.no_sensor_leave_timeout_sec`;
  60 s with the radar). The fight is unchanged. A station that only gives the radar is not a fault: the arena
  keeps running instead of going OFF yellow.
- **Party noise** (11.12): while the radar reports, voice does not count for presence; the radar and punches
  decide (`presence.mic_with_radar: false`). A radar that sends nothing for `presence.radar_stale_sec` (5 s) counts
  as no sensor, so voice wakes the arena again. Voice must also be 8 dB over the room baseline, the 30th
  percentile of the last 30 s (`presence.mic_baseline_*`), so steady music or crowd noise is not taken for a player.
- **SHOUT to FIGHT** when the energy bar reaches 1000 points. **Only shouts fill it** (Yarden, 30.11,
  board card 853: "shout only, with a USB microphone"; no punch fallback). Punches in SHOUT add nothing. So the
  game depends on the microphone: with none (or not the configured `audio.device`), the arena is OFF with the red
  error light after the fault grace period, and the Microphone card says why.
- **FIGHT to COOLDOWN** when the fight time is up, **or** the song is over, **or** the user neither punched nor
  shouted for 30 seconds (`fight_inactivity_timeout_sec`, Yarden 10.12, was 12 s; checked 4 times a second). In the last
  `fight_inactivity_warn_sec` (5 s, so from 25 s of silence) a heartbeat plays at 60 bpm, starting at half level and fading to silence at the
  timeout; a punch or shout stops it (brain: `services/heartbeat.rs`, synthesized, `sound.heartbeat` on).
- **COOLDOWN to SHOUT** after the cooldown time (30 s). If the user has left, presence loss then takes it on to STANDBY. In the
  simulator the same step is COOLDOWN to IDLE (the standby breath and wind), then WARMING again as soon as someone is present:
  a present player can shout to start the next round.
- **Emergency: punches start the fight** (`arena.punch_starts_fight`, **off** by default; Yarden 5.12, Q4: "the mic shouldn't
  die, avoid it"). Only for a dead microphone at the event, switched on by hand on the station
  (`./shadow-warrior-brain config set arena.punch_starts_fight true`, service stopped, then start it; off again the same way),
  never automatically. On: a punch in SHOUT starts the fight at once, and a lost microphone (or the station when it is
  the microphone) no longer turns the arena OFF with the red light. The brain logs a warning at start while it is on.
- Anything can go to OFF. OFF is not a game state: nothing is scored there.

## Scoring

One energy bar, **1000 points**.

| Source | Points | Strong-hit modifier |
|--------|--------|---------------------|
| Shout | points per shout-second | up to **2x** for loud (amplitude) |
| Punch | points per punch | up to **5x** for hard punches |
| Decay | energy bar loses points per second | |

- **Calibration:** about **30 normal punches fill the bar**, so a normal punch is about 33 points.
- **Strong-shout modifier (implemented):** 1x up to 30 dB over the noise floor (`shout_strong_ref_db`, the detector
  margin), rising linearly to 2x at 65 dB (`shout_strong_full_db`). The loudness is the mean dB over the floor of the
  shouty frames of one detection. Points of a detection = `shout_points_per_sec` x its seconds x modifier.
- **Strong-punch modifier (implemented):** `clamp(power / punch_ref_power, 1, 5)` with `PunchDetected.power` 0..100 and
  `punch_ref_power` 20: a normal punch (power up to 20) is 1x, power 100 is 5x, linear in between.
- **Shout (initial):** 100 points per shout-second, so about 10 s of normal shouting fills the bar
  and 5 s of loud shouting does. To be checked against how people actually shout.
- **Fill curve (5.12, `energy_curve` k = 0.35):** after the loudness modifier a shout's points are multiplied by a gain that
  falls linearly from 1+k on an empty bar to 1-k on a full one, so the bar fills fast at first and slower at the end. A whole
  bar of average shouting takes about 10.4 s (10 s linear); at 30 dB the first quarter fills in 2.0 s, the last in 3.4 s; at
  65 dB the whole bar takes 5.2 s. At 30 dB the bar is 31 / 57 / 79 % full after 2.5 / 5 / 7.5 s, at 65 dB 57 / 97 / 100 %.
  The drain stays linear. Punches (FIGHT bar) have no curve.
- **Top segment (6.12, Yarden: the last stretch has to be earned):** from `arena.energy_top_from` (0.9) of the bar on, shout
  points count `1 / arena.energy_top_cost` (7.5; 3 until 6.12 evening, Yarden's lab tuning) on top of the fill curve (`scoring.rs energy_curve_gain`, the sim's
  `scoring.js energyCurveGain`). The last 10 % takes about 11 s of normal shouting instead of 1.5 s; a whole bar about 19.9 s
  (loud: about 10.0 s). Cost 1 = off. Talk fill (capped far below) is not affected. Both are live tunables (dashboard arena
  tuning, the sim's Controls / config.js) and `arena:` keys in `brain-rs/config.yaml`.
- **Full bar -> FIGHT after the end sequence (6.12):** a full SHOUT bar plays the SHOUT look's end sequence (blackouts,
  fireball, white mushroom, fireworks; `led.shout_fx`, `LedConfig::shout_end_sec`, about 2.9 s with Yarden's values: 2.865 s since 8.12 = blackouts 0.74 + fireball 0.37 (one blink beat, 1 / 2.7 Hz; was 0.225) + mushroom 0.5 + fireworks 1.25; was 4.7 s, 3.97 s after 7.12, 2.72 s earlier on 8.12) and FIGHT
  starts when it is over. Meanwhile the bar stays full: no drain and no new points. A SHOUT left meanwhile (presence lost,
  OFF) gets no FIGHT. With `led.shout_lab_look` off there is no end sequence and FIGHT starts at once.
- **Talk fill (5.12):** so that people see the installation react to ordinary talk, voice between `talk_fill_min_db`
  (20 dB over the floor) and the shout margin moves the SHOUT bar a little, in its first part only. The signal is the shout
  meter's `ShoutLevel` (the same one that drives the low flame; with the meter's voice gate when `shout_meter_gate` is on).
  Points per second rise linearly from 0 at 20 dB to `talk_points_per_sec` (20, i.e. 6 % of the bar in 3 s) at 30 dB. Talk stops
  at `talk_fill_cap` (0.15 of the bar); above it only `ShoutDetected` points count, exactly as before. Talk points are **not**
  reduced by the energy curve (plain, so the early part is easy). Talk resets the drain grace like a shout, so continuous talk
  holds the bar at the cap instead of pumping; it never holds a bar that shouts raised above the cap. After 3 s of talk the bar
  is 3 % full at 25 dB, 6 % at 30 dB.
- **Decay (4.12):** the **SHOUT bar only**, and only in silence: nothing drains while shouting or in the
  `shout_drain_grace_sec` (0.7 s) after the last detected shout; then it loses `energy_decay_per_sec` = 200 points
  per second, so a full bar empties in 5 s. The FIGHT bar does **not** decay.
- **Fill time:** with a linear bar (no curve, no top segment) at 30 dB over the floor or quieter (modifier 1x) a continuous
  shout fills it in 10 s; at 47.5 dB (1.5x) in 6.7 s; at 65 dB and louder (2x) in 5 s. With the defaults (curve 0.35, top
  segment 0.9 x7.5) about 19.9 s, 13.3 s and 10.0 s. The sim has three demo buttons for this (shout meter controls and the pad).
- **SHOUT look (5.12):** the strip is the meter and fills bottom-up (LED 0 at the bottom). A low flame is always on
  (`led.shout_low_flame`). The fill colour is a new hue each session (`led.shout_fill_hue` -1; never the red idle breath or the old
  purple) and turns towards white from `led.shout_white_point` (0.65 of the bar, linear `led.shout_white_exp` 1): visibly paler at 70 %, about 45 % of the way to white at 80 %, ending bright white on a full bar (fight_stage.mjs measures min/max of the fill at 70/80/90/100 %). The shout chime
  (`sound.shout` in the simulator) is **off** by default.
- **SHOUT life (5.12):** the bar gets livelier as it fills, in the session's colour, behind three 0-1 picks (default 1): *Alive fill*
  (`led.shout_alive`: the effect's own flicker shows and a flicker grows from 35 % to about 38 % at a full bar; it only dims, never dark), *Sparks off the fill line*
  (`led.shout_sparks`: sparks from 25 %, more and higher towards the top, the line crackles from 50 %) and *Charge-up near the top* (`led.shout_charge`: arcs
  through the top of the bar from 70 %, a faster pulse from 90 %, a brief strobe at full). They are in the Controls panel under the points bar. The fill speed and
  the fight start are unchanged. Detail: brain-rs/docs/LEDS.md "SHOUT fill life".
- **SHOUT build-up (5.12):** three more picks under the points bar: *Build-up flicker* (`led.shout_flicker`, 0-1, default 1: the fill flickers at a rate that
  follows the fill, fast and nervous at first, slowing into big heavy pulses near the top; never dark), *Flicker direction* (`led.shout_flicker_dir`, default 1;
  -1 = faster as it fills, 0 = one steady rate) and *Electricity* (`led.shout_electric`, 0-1, default 1: from 45 % of the bar, jagged arcs and crackle in the
  preset's colours, more and longer as it fills). 0 on both strengths = the frame is untouched. Detail: brain-rs/docs/LEDS.md "SHOUT build-up".
- A punch's points are rendered as an LED effect (stronger punch, bigger effect) **and** added to the bar.
- **Two bars.** SHOUT fills its own bar to 1000 to start the fight. FIGHT has a **separate bar that starts at 0**
  and is filled by punches and shouts. Nothing is carried over.
- In FIGHT the bar does not change the fight length or the scoring. Each fill plays the bar-full accents (the explosion,
  below) and the bar refills from 0. Each fill is also a round (below): the next bar is bigger.

## Fight

- **Length:** tunable, default **3 minutes**. The fight also ends when the **song is over**, whichever is first.
  3 minutes is only a default: a 2-minute song ends the fight at 2 minutes. The brain never changes songs mid-fight.
  The simulator does the same (5.12): when the fight's song (or its picked section) ends, the fight ends as `SongFinished`
  (banner "SONG OVER", cooldown, the song stopped so the next fight starts the next track); a manual next on the music bar
  in FIGHT still steps to another song (the brain has no manual skip), and that song's end ends the fight. The Music tab's
  jukebox, outside a fight, still steps on by itself. Test: `simulator/web/test/songend_e2e.mjs`.
- **Cooldown length:** tunable, default **30 seconds** (5.12). The strip is a **yellow light that drains** (Yarden 5.12:
  "a full yellow light that slowly empties, to show how much time is left"): it starts full in warm amber-yellow (peak
  brightness 0.6, a full strip is far under WLED's power limit at the bridge's 0.7 and bus brightness 37; the limit is 1000 mA on the home controller, see the ABL note under the flash below), eases in over 0.8 s from
  the fight's last frame, and empties from the top (LED n-1) down to LED 0 with a soft edge about 3 LEDs wide, so it is
  half lit at half the cooldown and dark exactly when the cooldown ends, whatever the cooldown length (the level is a pure
  function of the progress through the cooldown: the brain sums frame time against `arena.cooldown_duration_sec`, the
  simulator reads the arena's `cooldownRemainingSec`, so a changed length empties exactly at the end and the frame rate does not
  matter; no flicker and no breathing). Tunable `led.cooldown_light` (0..1, default 1, a slider on the phone panel and in
  Controls): its brightness; **0 = off, the earlier slow fade in the colour of the scene that ran**, byte for byte
  (`light.cooldown` in the simulator, brain scene `led::cooldown`). The fight music fades out in the
  first **4 seconds** of the cooldown and stops, whatever ended the fight (time up, song over, win, game over, no punches); the
  empty-arena night wind (wind and crickets) comes back in during the cooldown, so it is there by its end (5.12). In the
  simulator the arena owns the music: SHOUT and FIGHT end a song left playing (or paused) from the Music tab, and FIGHT plays its own track.
- **Inactivity:** 30 seconds without a punch or shout ends the fight (Yarden 10.12; 12 s from 5.12).
- **The FIGHT bar (5.12):** full means one peak: an **explosion** (white flash, a shockwave from the bag height, an orange afterglow;
  `light.barfull`), and the bar restarts at 0. It has no other meaning (it no longer cuts to another preset). The same explosion
  plays when WARMING hands over to FIGHT (`light.fightstart`).
- **Between punches** the strip shows only the music and the beat: no HP or progress bar, and the preset's own ambient look is **off**
  by default (`led.fight_ambient`; the simulator's "FIGHT background look" toggle). A detected shout still shows its own short
  ripple (`light.shout`) and a loud voice the voice level at half strength (`light.meter`, FIGHT threshold 45 dB; with `led.fight_shout_red` 0 only, see the next point).
- **Shouting in FIGHT shows red (Yarden 10.12: "a red light when shouting in fight mode"):** while someone shouts, a saturated red bar
  rises from the floor of the strip, as high as the shout is loud (the weakest detected shout about 40 % of the strip, a full one about
  85 %, the highest punch ring), up in about 80 ms, gone about a second after the shout. It replaces the faint cyan voice level above. It is
  drawn over the beat dance and under the punch: a punch during a shout still flashes white and its ring climbs over the red. Key
  `led.fight_shout_red` (0..1, default 1; 0 = off, FIGHT as before); details in brain-rs/docs/LEDS.md "Fight red shout bar".
- **Beat dance in FIGHT (5.12, simulator / PC engine):** between punches the lit part of the strip rises and falls on every
  beat within a modest range; punches raise the range and brightness, and it relaxes over ~1.5 s (the beat layer's `boost`,
  `boostTau` 1.4 s). The wave (`drum_hits` 0-2, `beat_dance` 2 "strong" = Yarden's "mode 2") always pumped like this (about
  0.25-0.45 of the strip, ~0.15 per beat). Dance mode (`drum_hits` 3, whole columns on and off; it replaces the wave, so
  `beat_dance` 1-3 do not change it) used to draw every lit column at one fixed height per frame, and with the one-column layout
  (brightest of the five columns) that stood still: first 55-100 % of the strip ("full even when I'm not punching"), then after
  2f20fbb a still ~0.35 bar ("they're supposed to really go up and down", Yarden 5.12). In FIGHT it now pumps: on each beat (or
  kick) the lit columns jump to `danceFightHi` (0.42) and fall back towards `danceFightLo` (0.12) within the beat
  (`danceFightFall` 0.33 of the period), dimmer between beats (`danceFightBeatDim` 0.5) and between punches (`danceFightDim`
  0.7); at boost 1 the floor is `danceFightLoPunch` (0.3) and the peak the full energy height. Per-beat swing on DOOM at 40 s:
  0.00 -> 0.23 of the strip, idle p90 0.37. Outside FIGHT (the Music view's jukebox) the dance keeps its full fixed height.
  Code: js/beatlayer.js `dance()` with `punchReach` (set by js/brainleds.js in FIGHT); tests: test/beatlayer.mjs 7b, 7c and
  test/fight_beat_reach_e2e.mjs. brain-rs ports dance mode with this FIGHT pump (`led.drum_hits` 3; src/led/beat/layer/dance.rs,
  byte-exact against the sim in `led::beat::layer::tests`).
- **Punch v2 is THE punch since 8.12** (Yarden: "remove the descending light after a punch; only a rising light: a flash, then the ring that rises"): `led.punch_fx.v2` is 1 by default, so the next bullet (flash, rise column, echoes, falling segment) describes the old punch, which `led.punch_fx: {v2: 0}` (Controls: "Punch v2: the new punch" off) brings back. v2: a short dim flash, one white ring rising through the dance, nothing falling; details in brain-rs/docs/LEDS.md "Punch v2". **Since 9.12 (third round) the ring's height is the punch's power and the dance lives under it:** the ring ends at 0.40 of the strip for the weakest counted punch (0.30 until 10.12: the strip looked too dark after weak punches) up to 0.85 at power 100, and from the moment it arrives the dance on the strip lives under that height for 5 s and bounces with the music (since the fourth round: between beats it rests 0.2 below it, at most half the height, and jumps up to it on each beat, never above it), then eases back over about 1 s to the no-punch FIGHT dance; each punch holds its own height for its own 5 s and the highest one shows, so a weak punch after a strong one does not lower it. This, not the activity meter below, sets the dance height while Punch v2 is on (tunables `v2_ring_lo`, `v2_ring_hi`, `v2_dance_hold`, `v2_dance_ease`, `v2_dance_gap`).
- **Every punch, in every preset (5.12):** exactly one base effect: a short **flash** at the hit (`led.punch_flash_ms`, 130 ms
  since 6.12, when 80 ms read as a flicker on the real strip; one column at 30 fps shows it in 4 frames) that is **the whole strip and nothing else** (Yarden 5.12 evening: "the flash
  itself, and only it, on the whole strip"): for its length every LED shows one colour, with no preset base, beat dance, drum hit or
  rise under or over it (the led crate replaces the frame, `FightScene::flash_active`; the simulator's JS beat layer and the brain's
  beat layer are kept off the strip meanwhile, and the flash also wins over a fight-start / victory moment). Pure white at full
  brightness for every punch, weak or strong (6.12, Yarden's lab values; the section "The punch as Yarden tuned it" below); all
  columns flash together. **WLED power limit (ABL, `maxpwr`): 1000 mA on the home controller (probe JSON in `brain-rs/docs/LEDS.md`); the station's value is unknown
  (the question to Avishai is in [POWER_FLASH_CURRENT.md](POWER_FLASH_CURRENT.md) and `EVENT_CHECKLIST.md`). "1800 mA", which older notes used, is set in no file of
  this repo and is not used.** Against that limit the old warm weak flash was estimated near 1 A (the bridge's brightness 0.7 and WLED's bus brightness 37); the pure white is about 1.8x that
  by the duty sum and has not been measured on the strip, so the limiter may dim the whole strip on a rapid combo (open: measure it; POWER_FLASH_CURRENT.md has the estimate per column). A strong or festive punch's **echoes** follow it in the strong colour, each dimmer than the last: since 6.12 a light
  over the frame (`led.echo_zone`, 100 % of the strip from LED 0) that holds 65 ms (half the flash) and then fades out over
  `led.echo_fade_ms` (120 ms) instead of cutting; `echo_fade_ms` 0 with zone 100 brings back the old hard whole-strip blocks. Then a light **rises** from the bottom (LED 0) and **falls** back (since 6.12 a solid **column** from LED 0 that grows to the punch's height and shrinks back, brightest at the top, with a soft head, over the background; Yarden 6.12: "a solid line, without segments". The 5.12-evening 6-LED ring jumped 20-70 LEDs a frame and the home strip, the per-LED max of the sim's five columns whose rises start up to 80 ms apart, showed it as 2-3 separate rings per frame); the rise
  begins when the flash is over (until 5.12 evening it began at 60 % of the flash, inside it, and the flash read as part of the
  wave: "I'm still missing the flash before the upward wave"). Nothing falls between the hit and the end of that (the timing segment below enters only after it). The
  beat and drum lights duck to 10 % while a punch plays and come back over 0.25 s after it. A harder punch rises higher, faster and brighter (weak jab: about 15-45 % of the strip in 0.27 s;
  power 100: 95 % in 0.16 s). It is drawn in the preset's accent colour. A new punch **interrupts** the last one: its flash, rise and
  not-yet-started accents stop, the new punch shows its own flash, and the new rise **starts from the height already lit** so a fast
  combo reads as one motion. The presets' own random per-punch effects are retired (they stay in the code for the effect gallery).
- **Calm on the real strip (Yarden 5.12 "the lights flicker a bit too much; in the simulator it looks good", 6.12 picks):**
  besides the 130 ms flash and the fading echoes, every FIGHT frame on its way to WLED goes through an output envelope,
  `led.out_release_ms` (60 ms, Yarden's pick): an LED that the next frame dims fades out exponentially instead of cutting,
  while a rise, a flash or a kick lands on its own frame (instant attack); the flash and the frame after it go out exactly as
  drawn (no background light held into the flash, no dim tail after it), and SHOUT and WARMING are not smoothed. The brain applies it to the bytes it sends WLED,
  the simulator to the frame it sends the bridge (the page keeps drawing the raw frame); 0 = off. The PC bridge dithers dim
  colours spatially (fixed per-LED thresholds: a steady colour shows the same levels on every frame, no 30-60 Hz shimmer;
  `bridge.py --dither temporal` for the old sigma-delta). Sim-only extras that change nothing at their defaults: `out_floor`
  (0; dim lights go dark instead of shimmering at the lowest level) and `hat_sparkle` (1; the dance mode's hi-hat twinkle).
  Mechanics and measurements: brain-rs/docs/LEDS.md "Flicker on the real strip".
- **Strong punch** (`strong_punch_power`, default 75): the rise is in a colour of its own, the flash echoes as `strong_echoes`
  (3) decaying flashes, and a dissolve of sparks follows at the top of the rise. A bar-full punch's explosion also waits for the top
  of the rise. Accents never follow a weak punch.
- **Festive punch (5.12, simulator / PC engine):** festivity grows gradually from a medium punch instead of jumping at 75. Below
  `festive_from_power` (40, Controls next to the strong-punch power) a punch is plain: flash, rise, fall. From there to
  `strong_punch_power` its festivity f = (power - 40) / (75 - 40) (raw power; the timing bonus does not count) adds a little of the
  strong look: echo flashes floor(f x `strong_echoes` + 0.05) (1 from about power 51, 2 from about 63, 3 at 75); sparks at the top
  from f 0.42 (about power 55: 4 close ones, growing to 16 over 0.28 of the strip at 75, brighter too); the rise, echoes and sparks
  in a colour mixed f^1.5 from the accent colour toward the strong colour (power 55 is a tint, 70 nearly the strong colour).
  At 75 and above nothing changes, the gallery's strong-accent roles included. The "Strong punch" toggle and strength gate and
  scale it. Curve: brain-rs `led` fight_fx `festive_echoes` / `festive_sparks` / `festive_mix`, festivity: js/scoring.js
  `punchFestivity`. The brain ramps the same way (5.12): `arena.festive_from_power` (40, tunable in the arena tuning UI), festivity
  in brain-rs `scoring::punch_festivity`, sent with `PunchScored` to the strip; the simulator's Controls value is not saved to the
  brain config, set it there.
- **Punch effects gallery (5.12, simulator / PC engine):** Controls > "Punch effects gallery" lists every punch effect the renderer
  has (4 base looks, the strong accent, the explosion, the classic shockwave pulse, the six heavy signatures and the 35 preset jab /
  hook / heavy effects), each with weak / medium / strong test buttons (they play on the strip, even with nobody there) and a role:
  **base** (exactly one; always flash, rise, fall, the variants only change the rise: comet, filling column, white, amber), **strong
  accent** (after a strong punch; several rotate), **bar-full accent** (all play when the FIGHT bar fills) or **off**. Nothing in a
  role = no accent. The defaults are the rules above (comet; strong = the strong punch's colour, echo and sparks; bar full = the
  explosion). Roles are picks (`prefs.fxBase`, `prefs.fxrole:<id>`). **The brain uses the roles** (5.12): `led.punch_base`,
  `led.punch_strong` and `led.punch_barfull` (comma-separated ids, played in the catalogue's order; the simulator's "Save my
  picks" writes them into brain-rs/config.yaml, `simulator/live/picks.py`). Every effect of the gallery can be named
  (`strong`, `explosion`, `pulse`, `sig:thunder`, `neon_dojo:katana`...); an id the renderer does not know is logged and
  skipped, never an error.
- **Timing (5.12):** after each punch one short segment falls down the strip, reaching the end `timing_fall_sec` (1 s) after the hit;
  it only becomes visible once the punch's own flash, rise and fall are over (at the latest 0.6 s into the fall) and then travels
  faster to still arrive on time. A punch landing as it
  reaches the end, within `timing_window_sec` (0.2 s), gets up to `timing_max_mult` (x1.5) on its points and flash, graded to x1 at
  the edge of the window; it never lifts a weak punch to the strong tier (the points are capped at those of power 74.99). A small
  green cue shows at the end. **Direction:** LED 0 is the bottom of the strip, the end the SHOUT bar fills from. The segment starts at
  the top (LED 179 on the 180-LED strip) and falls to LED 0 (`led.timing_fall_from_led0: false`, the one place that decides it).
- **Rounds get harder:** in the simulator knocking out the shadow plays the victory finale (lights and screen only, no sound) and a tougher one rises: each round
  has `round_hp_growth` (0.3) more health than the last, and from round 2 it heals `round_regen_per_sec` x (round - 1) HP/s
  while nobody punches. **The brain** (5.12) plays the rounds on the FIGHT bar: each fill is a knock-out, the next bar is
  `arena.round_hp_growth` (0.3) bigger (1000, 1300, 1690... points; the LED bar's size follows), and from round 2 the bar
  drains `arena.round_regen_per_sec` (4.4 points/s, the sim's 4 HP/s on its 900 HP) x (round - 1) after 1 s without a punch.
  Brain only: `arena.fight_decay_per_sec` (default 0 = off) drains the FIGHT bar from round 1 as well, after the same 1 s
  without a punch, and adds to the round healing, so the player has to keep hitting.
- **Effects:** when SHOUT starts, the brain picks a **random effect** from the list for that mode. Presets come from the
  simulator: **neon dojo, storm, retro arcade, ice / ghost, inferno**. FIGHT starts in **inferno** (fire), the activity meter's
  base, instead of a random preset (Yarden 5.12; random only when the fight list leaves inferno out).
- **Activity meter (Yarden 5.12, brain and simulator, `led/src/meter.rs`):** a hidden meter like the SHOUT bar, big and hard to
  fill. It counts each punch's **scored intensity**, the 0-100 the LEDs flash with: `max(power, 20)` x the timing bonus (a punch
  below the strong tier stays just under it whatever the bonus; at most 100). Intensity squared times the rate fills it: one
  lucky hit does not move it, medium punches stay around a third however long they go on. It drains within a few seconds
  without punches. It drives two things:
  - **The background** (with Punch v2 on, the default, the dance height comes from the punch rings instead, see "Punch v2" above; the rest of this bullet is the v2-off behaviour and what the meter still drives: the flash and dim at a full meter, the effects table) (5.12 evening: "around punches the whole strip is lit, by the participation level"; 6.12: "when players
    are hitting and active, the dancing lights fill the WHOLE strip"): the beat dance is the fight's background. Idle it is the
    lower part dancing to the music. It has its own fast follower, not the slow tier level: any punch of power 30+, from anyone,
    keeps it climbing for 1.25 s, so about 3 s of punching once a second (`led.fullstrip_sec`, 3) brings the dance to its full-strip
    look, and it stays there while the punching goes on. **It rests at 80 % of the strip, not 100 %** (Yarden 9.12: "never fill the bar
    all the way with the dancing lights, because then you can't see them; at most 80% or so; while dancing it's fine if they fill
    momentarily, just not stay full for seconds"): between beats the glow sits at 0.8 (`meter::REST_HEIGHT`: `floor`, `danceFightLo`
    and `danceFightLoPunch`), and the beats and kicks still lift it to the top for a moment. Measured on the strip the rig shows (the
    per-LED max over the five columns) in the instruments mode (`drum_hits` 2, the default): resting height 0.83, above 0.85 for at most
    0.1-0.2 s at a time, the top LED lit in about a third of the frames and never for more than 0.27 s in a row, peaks 0.95 (the first
    round left the melody column, scaled x1.6, at 0.96-1.0 and the strip above 0.85 for 1-5 s: the glow followed a hit's whole slowly
    fading strength; now only the part above `liftKnee` 0.4 lifts it, `meter::LIFT_KNEE`, `REACH_FULL`). At full it keeps pumping on the beat but never goes dark: between beats it stays at
    `led.fullstrip_min_lit` (0.6) of the beat's brightness, and in dance mode the columns the pattern leaves dark glow at that
    level too. After the last punch it holds 1.25 s, then shrinks smoothly; it is back to the lower part
    `led.fullstrip_drain_sec` (4 s) after the last punch. Growth and drain are eased (smoothstep), no jumps; it ducks less around
    punches while up. Off at `meter_max_tier` 0. Controls: "Punch: flash, rise and fall" → the three "Full strip" sliders. Calm on the real
    strip (Yarden 5.12: the fight flickered on hardware while the sim looked fine): with the meter up, every LED of the dance
    follows an envelope (35 ms attack, 110 ms release; since 6.12 it also rises by at most 1/6 of full per 30 fps frame, so
    the punch-boosted beat at a full meter swells over 2-4 frames instead of brightening most of the strip in one), so beat
    pumps, dips and pattern steps swell and fade instead of cutting on/off between frames; the only full-strip blinks are the
    punch flash and a strong punch's echoes. In the
    wave and instruments modes (`drum_hits` 0-2) its colour follows the tier palette (one scene with the punches); in dance mode
    (`drum_hits` 3, the live pick) the columns keep the song sections' own colours (beatlayer.js has no palette hook yet).
  - **Tiers** (capped by `meter_max_tier`; **since 6.12 the extra effects come from the effects table, see "The punch as Yarden
    tuned it" below, and `meter_max_tier` stays 1**; the table below is the older tier scheme, still what tiers 2 and 3 do if raised),
    added one at a time over the normal flash and rise; the punch colours (rise,
    strong punch, its echoes and sparks) change per tier, crossfading over 1 s both ways (no hard cuts; draining eases back
    to fire):

  | Tier | From | Colours | Adds |
  |------|------|---------|------|
  | 0 | start | fire (inferno red rise, magenta strong punch) | flash, rise and the background as above |
  | 1 | 20 % | fire | a small heat ring on strong punches |
  | 2 | 50 % | arcade (green rise, yellow strong) | a retro arcade heavy (K.O. FLASH, PIXEL BLAST, FIREBALL in turn) on punches of power 75+ |
  | 3 | 80 % | storm (blue rise, ice-blue strong) | a storm heavy (LIGHTNING, THUNDERCLAP, HAIL) on 75+, a storm hook (GUST, RUMBLE) on 45+ |

  Accents start at the top of the punch's rise and the flash replaces the whole frame (beat layer included), so nothing of
  the meter draws during the punch flash; the background's envelope keeps its state through the flash and resumes after it. Tunables (`led:` config,
  simulator Controls > "Punch: flash, rise and fall", saved with "Save my picks"): `meter_max_tier` (**1**; 0 = the meter
  changes nothing, not even the background), `meter_fill_sec` (20: seconds of sustained full-intensity punching to fill it),
  `meter_drain_sec` (3: seconds a full meter takes to empty). With the defaults, punching at power 85-90 twice a second
  reaches tier 1 after 4 s, tier 2 after 10 s, tier 3 (and a full background) after 16-20 s; tier 0 is back about 2.8 s after
  the last punch of that. `meter_drain_sec` is only the fastest fall: the level never drops below what the punching that
  just stopped still sustains (its activity fades with a 1.5 s time constant), so harder or faster punching drains slower.
  It holds full for a moment and tier 0 comes later: power 90 every 0.45 s holds full 0.5 s and reaches tier 0 after about
  3.4 s, power 100 every 0.3 s holds 1.2 s and reaches tier 0 after about 4.1 s; the level is under 2 % about 6-7 s after the
  last punch and exactly 0 (the raw dance) up to ~16 s after it. Mechanics: brain-rs/docs/LEDS.md "Activity meter".
- **The punch as Yarden tuned it in the LED lab (6.12, "take the values I set in the lab and implement them in the game"):** these
  are the code defaults now (`led/src/layers/fight_fx.rs` `FightFxStyle::default`, `led/src/fight_table.rs`), so the game at its
  defaults looks like the lab's side B at his saved values. Parity test: `simulator/web/test/fight_lab_parity.mjs` (the lab's
  flash / rise / segment JS at his values against the wasm renderer, byte for byte). What changed:
  - **Flash:** every punch's impact flash is **pure white** (it was warm white) at full brightness for every power (it was
    0.85 + 0.15 x power); a strong punch's flash is pure white too (it was near-white with a trace of magenta). The strong colour
    is **cyan** `#00e5ff` (it was magenta): it colours the echoes (3 echoes, 0.2 s apart, each 0.62 of the one before; it was 0.11 s
    and 0.55) and, for a medium punch (40-75), the echo colour moves from the scene's to cyan by festivity^4 (it was ^1.5), so
    it stays red-orange until the punch is nearly strong.
  - **Rise:** one **solid run** in the scene's own colour, the same colour on every LED (brightness 0.5-1 by power), moved to whole
    duty levels of the strip so the bridge's dither cannot break the line, 30 % of the climb already in the first frame, no soft
    head, no afterglow, drawn **over** the dance and the echoes (not added). The timing segment is a solid snapped run too. The rise
    has **no strong class**: no cyan or magenta column and no sparks for strong or festive punches
    (`led.punch_fx.rise_strong` 1 and `rise_look` 1 bring the old column back).
  - **Effects table (replaces the tiers' effects):** the extra effects are rows of a table (punch-power range, dance-fill range,
    every Nth, brightness; at most `maxExtra` per punch, table order = priority), all off except the **heat ring** for power 75-100
    at any dance fill, in the scene's colour. So the first strong punch of a fight adds the ring (until 6.12 it needed about 4 s of
    sustained hard punching: tier 1). `led.fight_fx` sets the rows; `led.meter_max_tier` 0 switches the whole table off. The gates
    see the punch's scored intensity (equal to the power when the timing bonus is 1), not the raw power the lab sees.
  - **Difficulty:** `energy_top_cost` 7.5 (a whole SHOUT bar about 19.9 s of normal shouting).
  Not ported: the table's colour source "hand-picked" (rows other than the heat ring keep the game's own colours, and the heat ring has
  scene colour or the game's), and `swlab:scene` (he tuned in inferno, which is the FIGHT base preset already).

## Error indication

- **Error:** a **red light in the middle of the strip only**, rest dark.
- **Network error:** the same, in **yellow**.
- It is a plain **solid** yellow or red area in the middle of the strip, with every other LED turned off. No
  simulator look and no WLED effect.
- The error light **always runs in WLED itself** (stored segments on the controller), never as frames streamed from
  the brain, so it stays lit when the brain or the network is the thing that failed. If a controller cannot do the
  mid-strip area, use something simpler that WLED does support, e.g. the **whole strip solid red or yellow**.
- **Network error** = the brain has no network, or no WLED controller answers, or the station does not answer
  while it is the microphone (a radar-only station is not a fault, see "Without the presence sensor"). **Error** = anything else
  (audio device lost, bag gone for good, internal failure). If WLED itself is unreachable no light can be shown.

## Shout meter

- Runs in **SHOUT and FIGHT** (each with its own threshold, below). In STANDBY the installation does not respond to shouts at all.
- SHOUT has its **own bottom threshold** `shout_meter_shout_lo_db` (default 13 dB above the floor; loud talking
  measures about 28 dB, room noise and typing up to ~37 also show), its own full level `shout_meter_shout_hi_db`
  (50) and attack `shout_meter_shout_attack_ms` (30 ms).
- In FIGHT the existing `shout_meter_lo_db` (45) still applies, tuned to ignore clicks and typing.
- Adaptive sensitivity offsets apply to both.

## Tunables

All go in the SQLite config store (`arena` section: `shout_bar_size`, `fight_bar_size`, `energy_decay_per_sec`, `shout_drain_grace_sec`, `shout_points_per_sec`,
`shout_strong_max_mult`, `shout_strong_ref_db`, `shout_strong_full_db`, `punch_points`, `punch_strong_max_mult`,
`punch_ref_power`, `energy_curve`, `talk_fill_min_db`, `talk_points_per_sec`, `talk_fill_cap`, `strong_punch_power`, `timing_fall_sec`, `timing_window_sec`, `timing_max_mult`, `fight_duration_sec`, `fight_inactivity_timeout_sec`, `fight_inactivity_warn_sec`, `round_hp_growth`, `round_regen_per_sec`, `fight_decay_per_sec`, `cooldown_duration_sec`; `punch_starts_fight` is config only) and the dashboard
tuning UI, like the shout tuning. Changes apply to the next shout or punch; Save writes them to the database.

### Difficulty

The dashboard's "Game scoring & timing" starts with two groups, each with a live readout under it computed by the engine's
own formulas (`scoring.rs` `difficulty_readouts`; the simulator's `scoring.js` `difficultyText`, same text; both tested
against the bars' fill step):

- **SHOUT difficulty**: `shout_bar_size`, `shout_points_per_sec`, `energy_curve`, `energy_top_from`, `energy_top_cost`,
  `shout_drain_grace_sec`, `energy_decay_per_sec`, `talk_fill_min_db`, `talk_points_per_sec`, `talk_fill_cap`. Readout:
  "≈ N s of continuous normal shouting to fill (M s at the loudest)", i.e. `shout_bar_size / (shout_points_per_sec x mult) x`
  the integral of 1 / fill gain over the bar, no pauses, no talk fill. Loudness itself (`shout_strong_*`) is the
  "Shout loudness" group.
- **FIGHT difficulty**: `fight_bar_size`, `punch_points`, `punch_strong_max_mult`, `punch_ref_power`, `round_hp_growth`,
  `round_regen_per_sec`, `fight_decay_per_sec`. Readout: "≈ N normal / M strong punches per round" for rounds 1-3 (no
  timing bonus, no healing).

| Settings | SHOUT, continuous normal shouting (loudest) |
|----------|---------------------------------------------|
| defaults (curve 0.35, top 10 % at cost 7.5) | 19.9 s (10.0 s): ~9.0 s to 90 %, ~11 s for the top 10 % |
| `energy_top_cost` 3 (until 6.12) | 13.4 s (6.7 s) |
| `energy_top_cost` 2 | 11.9 s (6.0 s) |
| `energy_top_cost` 1 (no top segment) | 10.4 s (5.2 s) |
| `energy_curve` 0 | 12.0 s (6.0 s) |
| `energy_curve` 0 and `energy_top_cost` 1 | 10.0 s (5.0 s) |

FIGHT at the defaults: 30 normal / 6 strong punches in round 1, 39 / 8 in round 2, 51 / 11 in round 3. Real shouters pause
to breathe and the bar drains after `shout_drain_grace_sec` (0.7 s), so a real fill takes longer than the readout.

Until 6.12 one `energy_bar_size` sized both bars; a stored `energy_bar_size` still fills `shout_bar_size` and
`fight_bar_size` where those are at their default, and the dashboard's Save drops it.

| Tunable | Default | Note |
|---------|---------|------|
| SHOUT bar size | 1000 | points to start the fight (≈ 19.9 s of continuous normal shouting) |
| FIGHT bar size | 1000 | round-1 FIGHT bar (30 normal punches); grows by `round_hp_growth` per round |
| energy decay | 200 pts/s | SHOUT bar only, only in silence; FIGHT bar has none |
| shout drain grace | 0.7 s | quiet time after the last detected shout before the drain starts |
| shout points per shout-second | 100 **(initial)** | |
| shout strong modifier (max) | 2x | scales with amplitude |
| punch points | about 33 | so 30 normal punches fill the bar |
| punch reference power | 20 **(initial)** | `PunchDetected.power` of a normal punch; 1x here and below |
| shout loudness range | 30 to 65 dB **(initial)** | dB over the floor: 1x at the first, the strong max at the second |
| punch strong modifier (max) | 5x | scales with punch power |
| fight length | 180 s | |
| fight inactivity | 30 s (Yarden 10.12) | heartbeat in the last 5 s (`fight_inactivity_warn_sec`), from 25 s of silence |
| rounds | x1.3 per round, heals 4.4 pts/s x (round - 1) | `round_hp_growth`, `round_regen_per_sec`, `fight_decay_per_sec` (0) |
| punches start the fight | off | `punch_starts_fight`: EMERGENCY switch for a dead microphone, manual only |
| cooldown length | 30 s | the yellow light drains over it; the music fades in its first 4 s |
| SHOUT fill curve | 0.35 | gain 1.35 on an empty bar down to 0.65 on a full one |
| talk fill | from 20 dB, 20 pts/s at 30 dB, cap 0.15 | `talk_fill_min_db`, `talk_points_per_sec`, `talk_fill_cap` |
| strong punch | power 75 | `strong_punch_power` |
| festive punch | from power 40 | `festive_from_power` |
| timing | 1.0 s fall, +/-0.2 s window, x1.5 | `timing_fall_sec`, `timing_window_sec`, `timing_max_mult` |
| shout meter start, SHOUT mode | about 12 to 15 dB | new |
| shout meter start, FIGHT mode | 45 dB | existing |

## Flow map (simulator / PC engine, 5.12)

Where each part of the flow is set, for swapping it from the phone panel without code. **Control** = the Controls item
(switch / strength / slider) or a mixer channel; tunables also have a row in the tuning list by the same name. **Pick** =
the key "Save my picks" writes to `simulator/web/picks.json` (`cfg.*` tunables, `ctl.*` switches, `str.*` strengths, `vol.*`
mixer, `prefs.*`). Code paths are under `simulator/web/js/`. The whole flow is rehearsed by `test/rehearsal_e2e.mjs`.

**1. Empty arena (SUSPENDED / IDLE)**

| Part | Control | Pick | Code | Default |
|---|---|---|---|---|
| Standby breath | Idle glow (switch, strength; sliders colour, breath length, lowest and highest level, ease-in, whole levels) | `ctl/str.light.idle`, `cfg.standby_hue` / `standby_period_sec` / `standby_floor` / `standby_peak` / `standby_ease_sec` / `standby_snap` | brain-rs `led::standby` (wasm `StandbyRenderer`, brainleds.js `standbyFrame`), main.js `lampK` | on, Yarden's lab values 6.12: hue 138 (green), 4 s breath, 0.45..1, rises from dark over 4.2 s, snapped to whole duty levels of the bridge (sim engine; the brain streams the same bytes unsnapped) |
| Preset idle look instead | Preset idle, fight start and victory | `ctl.leds.moments` | brainleds.js `syncMoment` | **off** |
| Wind and crickets | Night wind; mixer `wind` | `ctl.sound.wind`, `vol.wind` | ambience_live.js `update` | on |
| Leaving without a presence sensor | Leave after no sign of life for | `cfg.leave_timeout_sec` | presence.js | 60 s |

**2. Someone there: SHOUT (WARMING)**

| Part | Control | Pick | Code | Default |
|---|---|---|---|---|
| Points bar, brightness | Points bar (SHOUT); Points bar fill brightness | `ctl/str.light.background`, `cfg.shout_fill_boost` | brainleds.js `lookNow` | on, 1 |
| Low flame | Low flame above the bar | `cfg.shout_low_flame` | brainleds.js `lookNow` | 1 |
| Fill life | Alive fill; Sparks off the fill line; Charge-up near the top | `cfg.shout_alive`, `cfg.shout_sparks`, `cfg.shout_charge` | brainleds.js `lifeNow` | 1, 1, 1 |
| SHOUT build-up | Build-up flicker; Flicker direction; Electricity | `cfg.shout_flicker`, `cfg.shout_flicker_dir`, `cfg.shout_electric` | brainleds.js (wasm `set_shout_elec`) | 1, 1, 1 |
| Fill colour | SHOUT fill colour (hue) | `cfg.shout_fill_hue` | brainleds.js `pushFill`; palette brain-rs `FILL_HUES` | -1 = next palette hue each session |
| Whitening | Fill whitens from; its exponent | `cfg.shout_white_point`, `cfg.shout_white_exp` | brainleds.js `pushFill` | 0.65, 1 |
| Fill speed and curve | SHOUT bar fill curve; shout points; loudness bonus | `cfg.energy_curve`, `cfg.shout_points_per_sec`, `cfg.shout_strong_*` | scoring.js | 0.35, 100/s, 30-65 dB x1-2 |
| Drain | SHOUT drain grace; SHOUT bar drain | `cfg.shout_drain_grace_sec`, `cfg.energy_decay_per_sec` | scoring.js `decayShout` | 0.7 s, 200/s |
| Talk fill | Talk fill from / rate / cap | `cfg.talk_fill_*` | arena_manager.js `handleTalk` | 20 dB, 20/s, 0.15 |
| Voice level on the LEDs | Voice level on the LEDs; its sliders | `ctl/str.light.meter`, `cfg.shout_meter_shout_*` | brainleds.js `meterFrame` | on |
| Shout chime / warm-up heartbeat | Shout chime; Heartbeat while warming up | `ctl.sound.shout`, `ctl.sound.heartwarm` | sfx.js, ambience_live.js | off, off |
| Punches in SHOUT (simulator trial, 10.12; no brain port yet) | Punches react in SHOUT (tunable `shout_punch`, tuning list > Simulator only); gated by Punch light / Punch sound | none (`noPick`: never saved or reverted) | brainleds.js `shoutPunch` / `shoutPunchFrame` (FIGHT's Punch v2 flash and ring over the SHOUT frame), main.js `landPunch`; no points, music, state or timer change | on |

**3. Full bar: FIGHT starts**

| Part | Control | Pick | Code | Default |
|---|---|---|---|---|
| Explosion | Fight start explosion | `ctl/str.light.fightstart` | brainleds.js `enter` | on |
| Opening sound | Fight start sound (+ its choice); mixer `open` | `ctl.sound.open`, `prefs.fightOpen`, `vol.open` | sfx.js `arenaOpen` (in the SHOUT end sequence its hit waits `light_delay_ms`, default 40 ms, after the drawn fireball: the real strip lags the picture) | on, blast |
| Music | Fight music; mixer `music` | `ctl.sound.music`, `vol.music` | music.js (next track each fight) | on, 1 |
| Track section | Music page sections | `music/segments.json` (not picks) | segments.js | whole track |
| Preset | LED effect preset | `prefs.brainPreset` | brainleds.js `enter` | random |
| Fight look | LED look of the punch stage only (select beside Next preset; websocket `{cmd:'preset', fight:'neon_dojo'}`, `''` clears); the station: `led.fight_look` | `prefs.fightLook` (saved 10.12: neon_dojo; exported to `led.fight_look`), `engine_state.leds.fightPin` | brainleds.js `enter` / `setFightPin`; brain `PresetSelector::showing` | sim code: unset (the global pin or random); picks and brain: neon_dojo |

**4. FIGHT**

| Part | Control | Pick | Code | Default |
|---|---|---|---|---|
| Length, inactivity end | Fight length; End fight after no punches for | `cfg.fight_duration_sec`, `cfg.fight_inactivity_timeout_sec` | arena_manager.js `fightMonitor` | 180 s, 30 s |
| Timeout heartbeat | Heartbeat before the fight times out (+ strength); Heartbeat warning before...; mixer `heart` | `ctl/str.sound.heart`, `cfg.fight_inactivity_warn_sec`, `vol.heart` | ambience_live.js `warnLevel` | on, 5 s |
| Punch base look | Punch effects gallery (base role); Punch: flash, rise and fall; its flash length | `prefs.fxBase`, `ctl/str.light.punchflash`, `cfg.punch_flash_ms` | brainleds.js `punch` | comet, 130 ms |
| Strong / festive punch | Strong punch: colour and echo (+ Strong punch from power, echoes, echo zone and fade); Festive punch from power; gallery strong role | `ctl/str.light.strongpunch`, `cfg.strong_punch_power`, `cfg.strong_echoes`, `cfg.echo_zone`, `cfg.echo_fade_ms`, `cfg.festive_from_power`, `prefs.fxrole:*` | brainleds.js `punch`, scoring.js `punchFestivity` | 75, 3, 100 %, 120 ms, 40 |
| Strip output | Punch: flash, rise and fall > Strip output: release, dim floor; Lights hit with the drums > hi-hat sparkle | `cfg.out_release_ms`, `cfg.out_floor`, `cfg.hat_sparkle` | live.js `frame` (led crate smooth.rs), main.js `applyBeatGates` | 60 ms, 0, 1 |
| Bar-full accent | Bar-full explosion; gallery bar-full role | `ctl/str.light.barfull`, `prefs.fxrole:*` | brainleds.js `fightBarFull` | explosion |
| Timing segment | Timing segment and bonus (+ its sliders) | `ctl/str.light.timing`, `cfg.timing_*` | scoring.js `timingMultiplier` | 1 s, 0.2 s, x1.5 |
| Beat dance | Lights dance to the beat; Lights hit with the drums | `ctl/str.light.beat`, `ctl/str.light.drums`, `cfg.beat_dance`, `cfg.drum_hits` | beatlayer.js | 2; drums 0 (picks: 2) |
| Shout ripple | Shout flash on the LEDs | `ctl/str.light.shout` | brainleds.js `shout` | on |
| Punch sound | Punch sound (+ choice); mixer `punch` | `ctl.sound.punch`, `prefs.impact`, `vol.punch` | sfx.js `punch` | on, original |
| Rounds, K.O. | Shadow health; Health growth per round; Shadow healing from round 2; "knocking out the shadow ends the fight" | `cfg.shadow_hp`, `cfg.round_*`, `prefs.koEnds` | main.js `landPunch`, `nextRound` | 900 HP, x1.3, off |
| Defeat | Defeat stinger (a K.O. plays no sound, only the LED finale); mixers | `ctl.sound.defeat`, `vol.*` | main.js `onStateEnter` | on, on |

**5. COOLDOWN, then back**

| Part | Control | Pick | Code | Default |
|---|---|---|---|---|
| Length | Cooldown length | `cfg.cooldown_duration_sec` | arena_manager.js | 30 s |
| Strip light | Cooldown light (+ strength), `cooldown_light` brightness slider (0 = old ember fade) | `ctl/str.light.cooldown`, `cfg.cooldown_light` | brainleds.js `cooldownFrame` | on, 1 |
| Music out | Music fade-out after the fight | `cfg.cooldown_music_fade_sec` | sfx.js `cooldownGain`; no K.O.: stopped at once with the defeat stinger | 4 s |
| Wind back in | Wind comes back over; mixer `wind` | `cfg.wind_return_sec`, `vol.wind` | ambience_live.js `coolInSec` | 8 s |
| Then | Fix: re-arm WARMING when presence persists | `prefs.fixRearm` | arena_manager.js `onEnter(Idle)` | on: IDLE -> WARMING at once |

**Switches outside the flow:** Music only (explicit switch, off by default, `prefs.musicOnly`),
the brain's `arena.punch_starts_fight` (mic-dead fallback, brain config only, off; the simulator has no such switch, only `?kiosk`).
Not changeable without code: the end banners, the track order (next track each fight).

## Old to new

| Old | New |
|-----|-----|
| SUSPENDED | OFF (schedule closed, error, disconnected) |
| IDLE | STANDBY (minor ambient light; today's idle is a full breathing effect) |
| WARMING | SHOUT |
| FIGHT | FIGHT |
| COOLDOWN, then IDLE | COOLDOWN, then SHOUT (the sim: IDLE, then WARMING when someone is present) |

## Open questions

None. Calibrate the **(initial)** scoring numbers on the installation.
