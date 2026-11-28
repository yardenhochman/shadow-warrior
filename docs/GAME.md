# Game rules and modes

Status: **target design, agreed 2026-11-28, not implemented yet.** The brain still runs the old machine
(`SUSPENDED / IDLE / WARMING / FIGHT / COOLDOWN`, see `brain-rs/README.md`). Work is tracked in beads:
`11x` (states), `0da` (scoring and tunables), `dgl` (effect presets), `c67` (shout meter in SHOUT), `1cz` / `un7`
(station UI and mDNS), `civ` (bag power). This file is the spec to review; once code matches it, the README
sections that describe the old states are replaced by a pointer here.

Items marked **(proposed)** are suggestions, not decisions. Decisions from the 2026-11-28 review are folded in below.

## Modes

| # | Mode | Meaning | Lights | Reacts to |
|---|------|---------|--------|-----------|
| 0 | **OFF** | Disconnected, turned off (schedule), or error | off, or an error light (see *Error indication*) | nothing |
| 1 | **STANDBY** | No user detected | minor light so the installation can be found | presence only. Shouts and punches are ignored. |
| 2 | **SHOUT** | User detected; the user shouts to charge the energy bar | shout meter, energy bar, shout glow | shouts (sound) |
| 3 | **FIGHT** | SHOUT succeeded; punches and shouts both score | random fight effect, punch effects, shout effects, music | punches and shouts |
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
- **SHOUT to FIGHT** when the energy bar reaches 1000 points.
- **FIGHT to COOLDOWN** when the fight time is up, **or** the song is over, **or** the user neither punched nor
  shouted for 30 seconds (`fight_inactivity_timeout_sec`).
- **COOLDOWN to SHOUT** after the cooldown time. If the user has left, presence loss then takes it on to STANDBY.
- Anything can go to OFF. OFF is not a game state: nothing is scored there.

## Scoring

One energy bar, **1000 points**.

| Source | Points | Strong-hit modifier |
|--------|--------|---------------------|
| Shout | points per shout-second | up to **2x** for loud (amplitude) |
| Punch | points per punch | up to **5x** for hard punches |
| Decay | energy bar loses points per second | |

- **Calibration:** about **30 normal punches fill the bar**, so a normal punch is about 33 points.
- **Shout (proposed default):** 100 points per shout-second, so about 10 s of normal shouting fills the bar
  and 5 s of loud shouting does. To be checked against how people actually shout.
- **Decay (proposed default):** 5 points per second, so an untouched full bar empties in 200 s.
- A punch's points are rendered as an LED effect (stronger punch, bigger effect) **and** added to the bar.
- **Two bars.** SHOUT fills its own bar to 1000 to start the fight. FIGHT has a **separate bar that starts at 0**
  and is filled by punches and shouts. Nothing is carried over.
- In FIGHT the bar does not change the fight length or the scoring. It drives the preset change below. It may get
  more roles later.

## Fight

- **Length:** tunable, default **3 minutes**. The fight also ends when the **song is over**, whichever is first.
  3 minutes is only a default: a 2-minute song ends the fight at 2 minutes. The brain never changes songs mid-fight.
- **Cooldown length:** tunable, default **60 seconds**.
- **Inactivity:** 30 seconds without a punch or shout ends the fight.
- **Bar full in FIGHT:** the effect preset switches to a different one (e.g. inferno to ice) and the bar resets to 0,
  so the user has to fill it again with punches and shouts. The new preset is random, never the one that just ran.
- **Effects:** when SHOUT starts and when FIGHT starts, the brain picks a **random effect** from the list for that
  mode. Presets come from the simulator: **neon dojo, storm, retro arcade, ice / ghost, inferno**.

## Error indication

- **Error:** a **red light in the middle of the strip only**, rest dark.
- **Network error:** the same, in **yellow**.
- Use the WLED effect that matches the simulator look if one exists. Otherwise a solid red or yellow segment.
- Which failures count as "error" and which as "network error" is decided in bead `11x` (see open question 1).

## Shout meter

- Runs in **SHOUT mode only**. In STANDBY the installation does not respond to shouts at all.
- SHOUT has its **own bottom threshold**, separate from the fight one, with a default low enough that ordinary
  talking shows (roughly 12 to 15 dB above the floor; loud talking measures about 28 dB).
- In FIGHT the existing `shout_meter_lo_db` (45) still applies, tuned to ignore clicks and typing.
- Adaptive sensitivity offsets apply to both.

## Tunables

All go in the SQLite config store and the dashboard tuning UI, like the shout tuning.

| Tunable | Default | Note |
|---------|---------|------|
| energy bar size | 1000 | both bars |
| energy decay | 5 pts/s **(proposed)** | both bars |
| shout points per shout-second | 100 **(proposed)** | |
| shout strong modifier (max) | 2x | scales with amplitude |
| punch points | about 33 | so 30 normal punches fill the bar |
| punch strong modifier (max) | 5x | scales with punch power |
| fight length | 180 s | |
| fight inactivity | 30 s | |
| cooldown length | 60 s | |
| shout meter start, SHOUT mode | about 12 to 15 dB | new |
| shout meter start, FIGHT mode | 45 dB | existing |

## Old to new

| Old | New |
|-----|-----|
| SUSPENDED | OFF (schedule closed, error, disconnected) |
| IDLE | STANDBY (minor ambient light; today's idle is a full breathing effect) |
| WARMING | SHOUT |
| FIGHT | FIGHT |
| COOLDOWN, then IDLE | COOLDOWN, then SHOUT |

## Open questions

1. **Which failures show as error (red) and which as network error (yellow).** Suggestion: network error = the
   brain has no network, or no WLED controller / station answers; error = anything else (audio device lost, BLE
   bag gone for good, panic). If WLED itself is unreachable the light cannot be shown at all.
2. **Does decay apply to the FIGHT bar?** Proposed: yes, same rate, so it takes sustained activity to fill it.
3. **Scoring defaults** marked proposed above (shout points, decay).
4. **Preset change in FIGHT:** immediate cut, or a short crossfade (about 1 s)? Proposed: crossfade.
