# Game rules and modes

Status: **target design, agreed 2026-11-28, not implemented yet.** The brain still runs the old machine
(`SUSPENDED / IDLE / WARMING / FIGHT / COOLDOWN`, see `brain-rs/README.md`). Work is tracked in beads:
`11x` (states), `0da` (scoring and tunables), `dgl` (effect presets), `c67` (shout meter in SHOUT), `1cz` / `un7`
(station UI and mDNS), `civ` (bag power). This file is the spec to review; once code matches it, the README
sections that describe the old states are replaced by a pointer here.

Items marked **(proposed)** are my suggestions, not decisions. They are collected under *Open questions*.

## Modes

| # | Mode | Meaning | Lights | Reacts to |
|---|------|---------|--------|-----------|
| 0 | **OFF** | Disconnected, turned off (schedule), or error | off (or an error indication **(proposed)**) | nothing |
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
- **SHOUT to STANDBY** when presence is lost. **(proposed)** also after N seconds without any shout; today's
  `warming_timeout_sec` is 120.
- **SHOUT to FIGHT** when the energy bar reaches 1000 points.
- **FIGHT to COOLDOWN** when the fight time is up, **or** the song is over, **or** the user neither punched nor
  shouted for X seconds (today `fight_inactivity_timeout_sec` = 30).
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
- Today the bar drives only the dashboard during a fight. In the new design it must affect the fight (see below).

## Fight

- **Length:** tunable, default **3 minutes**. The fight also ends when the **song is over**, whichever is first.
- **Cooldown length:** tunable, default **60 seconds**.
- **Inactivity:** X seconds without a punch or shout ends the fight.
- **Energy bar in a fight:** it must influence the fight length and the effects. How is an open question.
- **Effects:** when SHOUT starts and when FIGHT starts, the brain picks a **random effect** from the list for that
  mode. Presets come from the simulator: **neon dojo, storm, retro arcade, ice / ghost, inferno**.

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
| energy bar size | 1000 | |
| energy decay | 5 pts/s **(proposed)** | |
| shout points per shout-second | 100 **(proposed)** | |
| shout strong modifier (max) | 2x | scales with amplitude |
| punch points | about 33 | so 30 normal punches fill the bar |
| punch strong modifier (max) | 5x | scales with punch power |
| fight length | 180 s | |
| fight inactivity | 30 s | today's value |
| cooldown length | 60 s | |
| shout meter start, SHOUT mode | about 12 to 15 dB | new |
| shout meter start, FIGHT mode | 45 dB | existing |

## Old to new

| Old | New |
|-----|-----|
| SUSPENDED | OFF (schedule closed, error, disconnected) |
| IDLE | STANDBY (plus a minor ambient light; today's idle is a full breathing effect) |
| WARMING | SHOUT |
| FIGHT | FIGHT |
| COOLDOWN, then IDLE | COOLDOWN, then SHOUT |

## Open questions

1. **Bar at the start of FIGHT.** Does it reset to 0, or start full and drain? Is it the same bar that SHOUT filled?
2. **How the bar affects the fight.** Candidates: (a) it drains, and an empty bar ends the fight early;
   (b) a full bar triggers a finale effect and extends the fight; (c) the bar level scales the intensity of
   the effects. Pick one or more.
3. **Inactivity X** in FIGHT: keep 30 s?
4. **SHOUT timeout:** should SHOUT go back to STANDBY after N seconds with no shout even while presence remains
   (today 120 s), or only on presence loss?
5. **Does a fight need to restart the song?** If the song is shorter than 3 minutes, the fight ends with it.
6. **OFF indication:** fully dark, or a visible error light when the cause is an error rather than the schedule?
7. **Scoring defaults** marked proposed above.
