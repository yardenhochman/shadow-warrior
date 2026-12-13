# Event checklist: build day 8.12, setup day 9.12 (Burners, 9 to 11.12.2026)

Status as of the 7.12 freeze (written 6.12 night). Tick on site. Where a line says "Yarden decides" the choice is his on 7.12
and the value goes into `config.yaml` before the freeze commit; everything else is already the game's default.
Background: [GAME.md](GAME.md), [../brain-rs/docs/LEDS.md](../brain-rs/docs/LEDS.md), [../brain-rs/docs/STATION_INSTALL.md](../brain-rs/docs/STATION_INSTALL.md),
[POWER_FLASH_CURRENT.md](POWER_FLASH_CURRENT.md). The site order (pegs, columns, power, speakers) is in [clickup/4-setup-day.md](clickup/4-setup-day.md).

## Before 8.12 (at home, on the PC)

- [ ] Freeze commit chosen (7.12 evening); `git log -1` noted here: ______
- [ ] `simulator/web/picks.json` and `brain-rs/config.yaml` in that commit are the ones Yarden saved (nothing from a test bridge)
- [ ] Open choices decided and written to `config.yaml` (LEDS.md "Open choices for 7.12"); each is off / at today's value unless he says so:
  - [ ] White ring (`led.punch_fx.rise_shape` 0 column, 1 ring, 2 both)
  - [ ] Flash guard (`led.punch_fx.flash_guard` 0 off, 1 on: 3 flashes a second, cap .6)
  - [ ] SHOUT top-segment cost (`arena.energy_top_cost`: 7.5 now, 3 is the older value)
  - [ ] Rise snap stays 0 on the station (1 only on the PC strip through the bridge)
- [ ] ABL question answered ([POWER_FLASH_CURRENT.md](POWER_FLASH_CURRENT.md)): per column PSU and fuse limit, and the station WLED "Maximum current" (ABL, `maxpwr`). Known: 1000 mA on the home controller; the station's value is unknown; "1800 mA" in older notes is set in no file and is not used. Avishai: ______
- [ ] If the limit is tight: flash cap or `flash_guard` decided; nothing else changes without Yarden
- [ ] Brain built from the freeze commit and deployed: `uv run deploy/deploy.py <station>` from `brain-rs/` (needs the `brain-build` podman image; the station on the Pi is not rebuilt anywhere else). No `--config` on an installed station: it replaces every section of `brain-rs/config.yaml` in the station's DB (`wled.controllers` becomes `[]`, BLE adapter, speaker, on-site tuning, schedule and volume reset); only for a first install or a deliberate reset. Full install steps: [issue 14](https://github.com/yardenhochman/shadow-warrior/issues/14)
- [ ] `systemctl is-active shadow-brain` says active; journal has no errors and no panic
- [ ] Station brain commit equals the freeze commit (`journalctl -u shadow-brain` start line)
- [ ] No K.O. in the game: nothing to build or test for it (a full FIGHT bar is the round end with the explosion, not a knock-out)

## Music (28 tracks, Heilung out)

- [ ] `/opt/shadow-brain/music/` holds the raw MP3s from `music/` (`01` to `29`, no `05`); no `05-heilung-*` file there (deploy never deletes MP3s)
- [ ] `08-limp-bizkit-break-stuff.mp3` is there and plays
- [ ] Not the normalised copies of the old STATION_INSTALL step (loudness.json already carries each track's gain; both would double it)
- [ ] `segments.json`, `loudness.json`, `beats.json`, `schedule.json` next to the MP3s (deploy copies them; `--no-music-meta` was not used)
- [ ] Brain log at start: `Loaded 28 tracks ... 10 on only some event days` (18 play on 9.12; `20` to `29` join on 11.12)
- [ ] Station clock is right (`date`, zone Asia/Jerusalem): the 11.12 tracks switch on by date
- [ ] One full fight: music starts with the fight, the beat dance follows it, one song per fight, fade-out in COOLDOWN
- [ ] Music level and speaker volume set once with a person standing at the bag
- [ ] Sound cues: `/opt/shadow-brain/sounds/` holds `shout-shout.mp3` and `fight.mp3` (deploy copies them from `music/`); `config get sound` shows `enabled: true` and both cues (else the two `config set` lines in brain-rs/docs/SOUND.md "Station setup", service stopped)
- [ ] Walk in (STANDBY -> SHOUT): `shout-shout.mp3` plays (journal `Cue shout_started`); SHOUT -> FIGHT: `fight.mp3` plays over the music start (`Cue fight_started`); back to SHOUT after COOLDOWN: `shout-shout.mp3` plays again (`Cue shout_started`)

## Game states (look at each, in order)

- [ ] OFF: not the normal state; red middle light = error, yellow = network (see Recovery)
- [ ] STANDBY: green breath, 4 s period, never fully dark; ignores shouts and punches
- [ ] SHOUT (the simulator calls it WARMING): someone present; fill rises from LED 0, whitening toward the top
- [ ] SHOUT flying white head: the head LED floats above the fill with loudness (0 LEDs in silence, about 6 normal, about 18 loudest)
- [ ] SHOUT fill time at `energy_top_cost` 7.5: about 20 s of normal shouting, about 10 s at the loudest; the bar drains after 0.7 s of quiet
- [ ] SHOUT end sequence (blackouts, fireball, mushroom) plays, then FIGHT starts
- [ ] The explosion is heard on the fireball (built into the brain since 10.12; journal `Explosion #N plays (Fireball, ...)`)
- [ ] SHOUT: only shouts fill the bar; punches in SHOUT add nothing
- [ ] FIGHT punch: whole strip white flash, then a white ring rises to a height set by the punch power (weakest about 40% of the strip, strongest about 85%)
- [ ] FIGHT shout: a red bar rises from the bottom while shouting (louder = higher, up to about 85%) and is gone about a second after; a punch during the shout still flashes white with its ring over the red. Off if it bothers: service stopped, `./shadow-warrior-brain config set led.fight_shout_red 0`, start
- [ ] FIGHT after a punch: the dancing lights bounce with the beat under the ring's height for 5 s, then ease back over 1 s to the normal FIGHT dance; a weaker punch after a stronger one does not lower it
- [ ] FIGHT rise run on the station is one even colour, no broken patches (rise snap stays off here)
- [ ] FIGHT: heartbeat in the last 5 s before the 30 s inactivity end (it starts after 25 s without a punch or shout)
- [ ] FIGHT ends on song end, 180 s, or 30 s without a punch or shout
- [ ] FIGHT is drawn in Neon dojo (`led.fight_look`, Yarden 10.12; `GET /api/led/presets` says `fight_look: neon_dojo`); SHOUT keeps its random preset, COOLDOWN its yellow light
- [ ] COOLDOWN 30 s: yellow light drains from the top; music fades out; then SHOUT again (STANDBY if nobody is there)

## Power and current

- [ ] Setup day (Wed 9.12) has no site power for us: power points serve only the community café and the gate (Burnerot letter #8, 7.12). Every test in this list on 9.12 needs our own power source. Who brings it: ______
- Plan (Yarden 8.12): on Wed 9.12 only the pegs go in; no installation test that day. Power and every test in this list happen Thursday 10.12 in the morning. Where and when the installation gets power on Thursday: ______
- [ ] Gate on 9.12 is open 12:00 to 23:00, physical ID required. Forecast for 9.12: 7 to 11 °C, gusts about 43 km/h, 48% chance of rain: rain cover for the station, PSUs and connectors; columns secured for wind
- [ ] First white flash and a hard combo on all 5 columns: no dimming of the whole strip, no PSU or fuse trouble
- [ ] If anything dims or trips: read `/json/info` `leds.pwr` on the WLED controller during a combo and write it here: ______
- [ ] Every PSU, injection point and fuse as on the power map (clickup/2-power.md); touch check of connectors after 10 minutes of fighting

## Transport and bag base (open, from Yarden 8.12)

- [ ] Car: a Citroën Berlingo that Avishai rents (Shlomo Sixt). Does the 2.5 m Perspex ride inside or on the roof (straps)? ______
- [ ] The bag base is filled with water on site. Base volume in litres: ______. Water carried in containers or by hose, plus the orange funnel; distance to the nearest water point (Burnerot letter #6 mentions water points): ______

## Recovery (do each once on site)

- [ ] Microphone pulled while in SHOUT: arena goes OFF with the red middle light after the grace time and says why on the dashboard
- [ ] Microphone plugged back: shouts count again (the brain reopens it by itself; if it still does not come back after a minute, `sudo systemctl restart shadow-brain`)
- [ ] Emergency only if the mic is dead for the event: `arena.punch_starts_fight true` (service stopped, set, start; off again the same way)
- [ ] Power pulled on the whole rig and restored: brain, WLED and speaker come back by themselves; STANDBY within a few minutes, no hands on the station
- [ ] Brain process killed (`sudo pkill -9 shadow-warrior-brain` on the station): back in about 10 s on its own (`Restart=always`, no start limit). Any panic ends the process the same way (exit 101, line `FATAL panic` in the journal)
- [ ] PipeWire restarted (`systemctl --user restart pipewire` as the service user): the journal says `the audio server restarted`, then the microphone and the music return (a track already playing stays silent until the next fight). If the mic delivers nothing or no output opens a minute later, the brain exits and systemd restarts it
- [ ] Bag adapter unusable for 10 minutes after it worked (BlueZ wedged, adapter unplugged): the brain exits and systemd restarts it; the bag reconnects after
- [ ] A frozen brain (not crashed) is killed by the systemd watchdog 60 s after it stops running tasks, and restarted
- [ ] Known gap: a corrupt `shadow_warrior.db` after a hard power cut makes the brain exit at start and restart every 5 s with the game dead; nothing recreates the file. By hand: move the file aside and start the brain again. Keep a copy of the good DB on the station
- [ ] Power pulled on one column only: that column dark, the rest play; returns on its own
- [ ] Router or network lost: yellow middle light (WLED shows it itself), game resumes when the network is back
- [ ] Bluetooth speaker off and on: music returns without a restart (`speaker-status`, `speaker-pair` if not)
- [ ] Bag station (BLE) power cycled: punches count again
- [ ] After every recovery test one normal fight runs start to end

## Before leaving the site each night

- [ ] Schedule closes the arena (OFF) outside the event hours, or the whole rig is switched off
- [ ] `systemctl is-enabled shadow-brain` says enabled (it starts on boot, restarts on failure)
- [ ] Nothing in the dashboard is still set from a test (`punch_starts_fight` false, volumes as agreed)

## Lessons from the event (Yeruham, 9-11.12)

Source: Yarden's voice note, 10.12. All items open.

His words: "we did not connect the installation fully beforehand, with the boxes and everything, and leave it running
continuously for a full day, and we did not really try the game many times, certainly not in any environment similar to here."

Before the next event (open, 10.12):

- [ ] Full assembly at home or a rehearsal site with the boxes and everything, as it will stand at the venue
- [ ] 24 h soak: the assembled installation runs continuously for a full day; note every fault and restart
- [ ] Many full game runs (STANDBY, SHOUT, FIGHT, COOLDOWN) in the dark, in a setting like the venue

Open product items (open, 10.12, Yarden's voice note):

- [ ] Telling players and strips apart: at the event "we could not tell which child is which"
- [ ] LED prefix outside the plexiglass: part of the strip sits outside it, so the glow must start at the bottom, where the
  plexiglass starts. The brain's `dead_leds` setting (per controller or per strip in `wled.controllers`, brain-rs/docs/LEDS.md
  "Dead prefix") keeps the first LEDs in wiring order dark and starts the SHOUT bar and other realtime effects after them.
  `brain-rs/tools/led_ruler.py` (brain stopped first) lights each strip as a ruler, with LED number `dead_leds` in magenta,
  to count the prefix: it is right when the magenta LED is the first one inside the tube. WLED's own effects ignore `dead_leds`
- [ ] Light levels too low to read in the dark: "it is somewhat unclear to the user what is happening, even with the
  best-calibrated lights, because they are a bit low". In the dark the lights are the main sign that the installation exists
  and what state it is in

### Closing lessons (Yarden, 13.12, after the event)

All items open; none is decided or scheduled.

- [ ] A fixed place where the installation stays built, so it is easy to experience and try at any time
- [ ] A drive on the station that keeps logs and recordings: the base for a self-learning loop, and for content
  (a recording of the visit as a gift to the player)
- [ ] No Wi-Fi between the station's parts: wired links only
- [ ] Consult experienced people more; better effects are possible
- [ ] Game direction: every action gets a reaction, with no stages. Think of it as an interactive place, not a game,
  with several elements beyond the punching bag (for example objects thrown at a wall)
- [ ] Debugging the installation as easy as possible, preferably over the internet (remote access to the station's
  state, logs and controls)
- [ ] Find more participants (people to join building and running the installation)
