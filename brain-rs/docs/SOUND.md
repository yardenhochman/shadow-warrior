# Sound cues

Event-triggered sound effects and voice lines, played from files next to the music
(`src/services/sound_manager.rs`, bead shadow-warrior-hqm). On by default (`sound.enabled`), with two
file cues built in: `shout_started` and `fight_started` ("Station setup" below). Two
sounds are built into the binary and play without it (and without any file on the station): the FIGHT inactivity heartbeat (`sound.heartbeat`, synthesized, `services/heartbeat.rs`) and the SHOUT bar's
explosion (`sound.explosion`, below).

## The explosion (full SHOUT bar)

`services/explosion.rs` (10.12; before it a full bar was silent on the station: the simulator synthesizes
the explosion in Web Audio and the brain only had the optional `energy_full` file cue). The sound is the
simulator's fight-start sound `blast`, rendered offline once by `simulator/web/tools/render_explosion.mjs`
into `brain-rs/assets/explosion.wav` (48 kHz mono, hit at the first sample) and embedded in the binary.

- **When:** `EnergyFull` in SHOUT schedules the hit on the end sequence's fireball, `ShoutFxParams::fire_at`
  seconds later (the blackouts; 0.74 s with the default look, 0 with `led.shout_lab_look` off). Leaving that
  SHOUT for anything but FIGHT before the hit cancels it. FIGHT entered before the hit, or without a full bar
  (forced), plays it at FIGHT entry. Two plays are at least 1.5 s apart. The FIGHT bar's fills are silent
  (LED explosion only), as in the simulator.
- **Keys:** `sound.explosion` (default true), `sound.explosion_volume` (linear, default 1 = the simulator's
  level). Independent of `sound.enabled` and `sound.volume`; music is not ducked (the fight music starts
  after the end sequence). A configured `energy_full` file cue plays as well, on the full bar itself.
- **Output:** the shared rodio stream (`shared_mixer`, same as the heartbeat) to the default PipeWire sink,
  so `speaker.volume` / the dashboard master volume and the speaker's own buttons apply.
- **Log lines** (`journalctl -u shadow-brain`): at start `Explosion: built-in sound (2.63 s) on a full SHOUT
  bar, hit N ms after it` or `Explosion: off (sound.explosion false)`; per game `Explosion: SHOUT bar full,
  the explosion's hit in N ms`, then `Explosion #K plays (Fireball, gain G)`, or `Explosion #K (...): cannot
  play (<reason>); the game goes on without it` when no output opens, or `Explosion: cancelled before its hit`.
- **Re-render** after changing the sim's blast: `PLAYWRIGHT_CORE=<playwright-core> CHROMIUM=<headless shell>
  node simulator/web/tools/render_explosion.mjs` (headless, offline: nothing is played).

## Config

```yaml
sound:
  enabled: true
  dir: "./sounds"          # cue files are looked up here
  volume: 1.0              # master gain (linear)
  music_duck_db: -9        # music level while a cue plays
  duck_ms: 300             # music stays ducked this long after the last cue ends
  max_concurrent: 4        # cues playing at once; extra triggers are dropped
  hook_from: 45            # punch power tiers: jab < 45 <= hook < 75 <= heavy
  heavy_from: 75
  cues:
    fight_started: { files: [fight1.wav, fight2.wav], gain: 1.0 }
    punch_heavy:   { files: [heavy1.wav, heavy2.wav], min_interval_ms: 150 }
```

**Station setup.** Built-in default (and config.yaml): `shout_started: shout-shout.mp3` (STANDBY or COOLDOWN -> SHOUT),
`fight_started: fight.mp3` (SHOUT -> FIGHT). Both files are committed in `music/`; `deploy/deploy.py`
copies them to `/opt/shadow-brain/sounds/` on every deploy (added or replaced, never deleted). An installed
station whose database already stores a `sound` section (`config get sound`) keeps `enabled: false`, so turn
it on there once, service stopped:

```bash
cd /opt/shadow-brain && sudo systemctl stop shadow-brain
sudo -u warrior ./shadow-warrior-brain config set sound.enabled true
sudo -u warrior ./shadow-warrior-brain config set sound.cues '{"shout_started": {"files": ["shout-shout.mp3"]}, "fight_started": {"files": ["fight.mp3"]}}'
sudo systemctl start shadow-brain
```

Per cue: `files` (any format rodio decodes: wav, flac, mp3, ...), `gain` (linear, default 1),
`min_interval_ms` (drop triggers closer than this to the cue's last play, default 0).

## Cues

| Cue | Event |
| --- | --- |
| `session_started` | `SessionStarted` (arena enters STANDBY) |
| `shout_started` | `StateChanged` STANDBY -> SHOUT (presence: a player walked in) or COOLDOWN -> SHOUT (back after a fight) |
| `energy_full` | `EnergyFull` (the SHOUT bar is full, the fight starts; `FightBarFull` has no cue). The built-in explosion plays here anyway (above) |
| `fight_started` | `FightStarted` |
| `fight_ended_time_elapsed`, `fight_ended_song`, `fight_ended_inactivity`, `fight_ended_manual` | `FightEnded` by reason (`fight_ended_song`: the fight's song ended); each falls back to `fight_ended` when not configured |
| `punch_jab`, `punch_hook`, `punch_heavy` | `PunchDetected`, tier by power (0..100) |

A cue with several files picks one at random and never the same file twice in a row.
Unconfigured cues are silent.

## Behaviour

- **Mixing**: cues use their own output stream, opened on the first cue, beside the music
  stream; the OS mixes them. Music is ducked (`MusicManager::set_duck`) while any cue plays.
- **Failures never block the game**: a missing or undecodable file, or no audio device, is
  logged once per file and the cue is skipped. Files can be added while the brain runs.
- **Dev machines**: this plays through the default output. Unit tests use a fake output and
  never open a device.

## Choosing the microphone

Fights start by shouting only (docs/GAME.md), so the brain must capture the arena's USB microphone, not
whatever the system default input is.

- **Pick the mic:** set `audio.device` to part of the mic's name, as the Microphone card or `arecord -l`
  shows it. For example, `shadow-warrior-brain config set audio.device '"U202"'` (case-insensitive;
  monitors and null devices never match). Unset means the system default input.
- **If the mic is missing:** a configured device that is not plugged in counts as "no microphone".
  - Capture keeps retrying (5 s doubling to 60 s), so plugging the mic in later is picked up.
  - The arena goes OFF with the red error light after `arena.fault_grace_sec` and comes back by itself.
- **Calibrate on site:** use the Shout tuning card ("Live tuning" below), mainly the margin and the
  sensitivity, while watching the meter. For an offline pass, record with `just record` and check with
  `just replay` ("Tuning on recordings"). Adaptive sensitivity follows the room's noise floor.

## Audio health (dashboard cards)

`/api/state` -> `hardware.health` carries two blocks, shown as the Microphone and Speakers cards.

**`audio_in`** (microphone, or the station stream when `station.stream_audio`):
`source` (`microphone` | `station`), `device` (name as cpal reports it), `pulse_source` (PipeWire/Pulse
source node and description behind an alias device such as `default`, via `pactl`), `sample_rate`,
`level_db` / `peak_db` (band level of the shout front-end, peak held 3 s), `reason` and a derived
`status`: `disabled` (`audio.input: false`) | `no_microphone` | `no_data` (no level for 3 s) | `silent`
(below -60 dB) | `signal`.

`no_microphone`: the brain never captures from a sink monitor or from an ALSA **null device** ("Discard
all samples (playback) or generate zero samples (capture)", also `null`); a null device is rejected
even with `audio.reject_monitor: false`. It reports `audio.connected: false` with `last_error`
"no microphone: only null/monitor devices present (<device>)" and retries `AudioManager::start`
every 5 s (doubling to 60 s), so a USB mic plugged in later is picked up without a restart. A capture
that is lost after it started (unplug while running) is still not restarted (shadow-warrior-8ev).

**`audio_out`**: `sink` / `sink_description` / `sink_bluetooth` / `volume_pct` / `muted` of the default
PipeWire/Pulse sink (polled with `pactl` every 5 s by `services/audio_output.rs`; rodio plays to this
default sink; absent without `pactl`), `route` (`bluetooth` | `builtin` | `unknown`), and the Bluetooth
speaker supervisor: `speaker_state` (`not_configured` | `connected` | `connecting` | `failed`),
`speaker_attempts`, `speaker_retry_in_sec`; link details and `last_error` stay in `health.speaker`. Music
playing is `health.music.powered`. The card says "Playing via <speaker>" or "Falling back to built-in
audio".

**Master volume** (`shadow-warrior-2o7`): `POST /api/audio/volume` `{"percent": 0..100, "muted": bool?}` sets the
default sink's volume with `pactl set-sink-volume` (and `set-sink-mute`) for everything the brain plays; it
applies to whatever the default sink is, Bluetooth or built-in. Percent is clamped to 0..100 (pactl allows
more; above 100% distorts), a non-number is rejected with the usual error response. The value is stored as
`speaker.volume` and reapplied once whenever a new default sink appears (first poll, speaker reconnect, sink
switch), never on later polls, so the speaker's own buttons are not fought. `speaker.volume` unset (default) =
the brain never touches the sink volume. The response is the sink as read back; with no sink the value is
still saved and the error says so. It stacks with `music.volume`, `sound.volume` and the speaker's buttons.
There is no output test endpoint: nothing in the API plays a sound on demand. To hear the explosion: from STANDBY,
`curl -X POST localhost:8000/api/arena/state -H 'content-type: application/json' -d '{"state":"Fight"}'` (FIGHT without a full
bar plays it at FIGHT entry; this starts a real fight), or `{"state":"Shout"}` and then `POST /api/arena/shout` `{"intensity":1}`
until the bar is full (the whole end sequence with the hit on the fireball).

## ShoutLevel: the live shout meter signal

`ShoutDetected` fires ~300-500 ms after onset (sustained, scored): right for counting shouts, far too
late for a live LED meter. `Event::ShoutLevel { level, db_above_floor }` is the continuous companion
(`services/shout_meter.rs`, run next to the detector on the same 16 ms front-end features for both the
local mic and the station stream; it does not touch `ShoutDetected`).

```
raw   = clamp((db_above_floor - lo) / (hi - lo), 0, 1)    lo/hi = audio.shout_meter_shout_lo_db / _hi_db in SHOUT,
                                                           audio.shout_meter_lo_db / _hi_db in FIGHT
        (lo and hi are raised by shout_playback_margin_db while our speakers play)
gate  = 0.25 + 0.75 * passed/4     passed = voiced, centroid, tilt, flatness checks of the detector
level = attack: exponential, tau = audio.shout_meter_shout_attack_ms (SHOUT) / audio.shout_meter_attack_ms (FIGHT), 0 = immediate; release: exponential, tau = audio.shout_meter_release_ms
```

- `db_above_floor` is the band-passed level over the adaptive noise floor (the detector's distance
  rejection applies: a far or steady sound hugs the floor and reads 0).
- The gate makes a loud non-shout (talking, music, a clap) read dim, not zero: all four checks failed
  = 25 %, all passed = 100 %. `audio.shout_meter_gate: false` = level only.
- The meter runs in **SHOUT and FIGHT only** (it picks the pair by arena state, tracked from `StateChanged`).
  STANDBY, OFF and COOLDOWN publish no `ShoutLevel` (a final 0 goes out on leaving SHOUT/FIGHT). SHOUT has its own,
  much lower range so ordinary talking shows; room noise and typing (up to ~37 dB) show there too, accepted.
  Detection (`ShoutDetected`, energy points) is unchanged. Adaptive sensitivity offsets apply to both pairs.
- Published at most every 2nd frame (~31 Hz) while the level is above zero, plus one final 0; nothing
  while silent. Frames dropped by the watch channel are credited, so the decay stays in real time.
- Consumers: the LED `ShoutMeter` layer (docs/LEDS.md) and a small live bar on the dashboard audio card.

| Key | Default | Meaning |
| --- | --- | --- |
| `audio.shout_meter_shout_lo_db` | 13 | SHOUT mode: dB above the floor where the meter starts; low so talking (~28 dB) shows |
| `audio.shout_meter_shout_hi_db` | 50 | SHOUT mode: full (shouts peak ~70 dB, so they saturate) |
| `audio.shout_meter_shout_attack_ms` | 30 | SHOUT mode attack time constant (talking looks responsive) |
| `audio.shout_meter_lo_db` | 45 | FIGHT: dB above the floor where the meter starts (reads 0 below) |
| `audio.shout_meter_hi_db` | 65 | FIGHT: dB above the floor where it is full |
| `audio.shout_meter_gate` | false | dim frames that do not look like a shout |
| `audio.shout_meter_release_ms` | 200 | release time constant |
| `audio.shout_meter_attack_ms` | 50 | FIGHT: attack time constant; filters key clicks and claps (a 30 ms click reaches ~45 %) |

Tuned on the station mic (tune1 recording, 35 shouts): shouts peak ~70 dB above the floor, loud talking ~28 dB, claps ~65 dB.
With lo 45 / hi 65 / attack 50 ms (first pass was 35/60; room noise and typing still reached 37 dB) talking reads 0, claps ~0.6, shouts 1.0, and a shout crosses 50 % in ~90 ms. The spectral
gate did not separate the classes on this mic (all pass ~3 of 4 checks), so it is off. Retune these per mic gain.

Not tuned on recordings yet: use `shout-replay --features-csv` output to pick lo/hi for the I2S mics.

## Live tuning

The dashboard Config tab has a "Shout tuning" card: sliders for the meter (`shout_meter_*`, SHOUT-mode pair labelled "(SHOUT mode)", the older pair "(FIGHT)") and the detector
(`shout_margin_db`, `shout_score_threshold`, `shout_min_duration_sec`, `shout_playback_margin_db`,
`vad_hangover_frames`, sensitivity, VAD, pitch/centroid/tilt/flatness gates), with the live `ShoutLevel`
(dB above floor on an axis with the lo/hi marks of the active state's pair, labelled SHOUT or FIGHT), the noise floor and a "detected" flash per `ShoutDetected`.
Sliders apply within one audio frame (the meter and detector re-read the shared `AudioConfig` every frame); nothing
restarts. Values not saved are lost on restart. Save writes to the database, which is the source of truth (config.yaml is only the first-boot seed).

| Endpoint | Effect |
| --- | --- |
| `GET /api/audio/tuning` | `{values, defaults, params[key,label,group,kind,min,max,step,unit,help], modified}` |
| `POST /api/audio/tuning` | partial `{key: value}`; clamped to the descriptor range, unknown key or non-number rejects the whole request; returns the new state |
| `POST /api/audio/tuning/reset` | back to the last loaded/saved values |
| `POST /api/audio/tuning/save` | writes the values into the `audio` section stored in the SQLite database (keys already stored or differing from the built-in defaults; recorded in `config_history` with source `tuning`; `config.yaml` is never touched). Undo with `shadow-warrior-brain config restore <id>` while the service is stopped |

To expose another numeric `audio.*` key, add one `param!` row to `PARAMS` in `services/audio_tuning.rs`;
the API and the card pick it up. If a `ShoutLevel` event carries `ambient_db` / `adaptive_offset_db` the card shows them.

## Adaptive sensitivity (`services/adaptive.rs`)

Idea: when everything is quiet relax the gates, when the environment is noisy raise them. The front-end
floor is relative (it follows the recent minimum), so in a noisy hall a shout is a smaller step above
it, and in a very quiet room small sounds look huge. An `AmbientTracker` runs in the same task as the
detector and meter (`audio_manager::start_shout_detector`) and turns the slow absolute ambient level
into one `offset_db`, added to `shout_margin_db` and to the meter `lo`/`hi` (`adaptive::apply` builds the effective config; the detector and meter code is unchanged).

```
ambient  EMA of band_db, tau = adaptive_window_sec, over frames that are not transients
         (db_above_floor > 8 dB, playback_active, and 1 s after them are skipped: shouts, claps
         and talking never drag it up; steady noise that the floor follows still counts).
         Running mean until one window has been seen.
target   adaptive_gain * soft_deadband(ambient - adaptive_ref_db, adaptive_deadband_db)
         clamped to [-adaptive_max_down_db, +adaptive_max_up_db]
offset   follows target, slew-limited to adaptive_slew_db_per_sec; 0 for the first 20 s of ambient
         and whenever adaptive_enabled is false (identity)
```

Why these choices: the soft deadband (continuous, 0 within +-4 dB) plus a 2-minute window and a 1 dB/s
slew stop the thresholds from breathing with every passing noise; gain 0.5 means a 20 dB louder room
tightens by 10 dB, not 20 (the margin is not a pure SNR). Margin and meter move together so the LED
meter and the detector agree. Effective margin and meter lo never go below 3 dB.

| Key | Default | Meaning |
| --- | --- | --- |
| `audio.adaptive_enabled` | true | off: offset is always 0 |
| `audio.adaptive_ref_db` | -85 | ambient band level (dBFS) at which the configured values apply as is (station mic in a quiet room reads about -88) |
| `audio.adaptive_gain` | 0.5 | dB of threshold change per dB of ambient change |
| `audio.adaptive_max_up_db` | 15 | largest tightening (noisy) |
| `audio.adaptive_max_down_db` | 10 | largest relaxing (quiet) |
| `audio.adaptive_deadband_db` | 4 | ambient within +-this of the reference: no change |
| `audio.adaptive_window_sec` | 120 | ambient time constant |
| `audio.adaptive_slew_db_per_sec` | 1 | max rate of change of the offset |

Exposed as `Event::AdaptiveSensitivity { ambient_db, adaptive_offset_db }` (~1 Hz while audio flows) and
folded into the audio-in health record (`audio_in.ambient_db`, `audio_in.adaptive_offset_db`, null until the
first event). The values the detector uses are the configured ones plus `adaptive_offset_db`.

`adaptive_ref_db` is an absolute level, so it is per mic and per gain: re-measure `ambient_db` in the
quiet room after changing the mic or its gain and set the reference to it. Radar/presence is not used as an
extra input (skipped: it adds a second moving part for little, and the VAD/transient exclusion already
keeps people from raising the estimate).

Offline check on tune1 (station_1.wav, 35 shout cues, config.yaml; `shout-replay --gain-db G --set adaptive_enabled=B`, `--gain-db` scales the whole recording, clipped to full scale):

| gain | adaptive | hits | false positives | median latency | final ambient / offset |
| --- | --- | --- | --- | --- | --- |
| 0 dB | off | 35/35 | 51 | 160 ms | -89 dB / 0 |
| 0 dB | on | 35/35 | 51 | 160 ms | -89 dB / 0 (inside deadband: identical) |
| -20 dB | off | 34/35 | 6 | 504 ms | -100 dB / 0 |
| -20 dB | on | 34/35 | 7 | 504 ms | -100 dB / -5.5 |
| +20 dB | off | 35/35 | 44 | 160 ms | -69 dB / 0 |
| +20 dB | on | 35/35 | 7 | 416 ms | -69 dB / +6.0 |

(The recording is a quiet room, so on the original gain the reference sits inside the deadband and adaptive does nothing; the +-20 dB rows
simulate a hotter or less sensitive mic.) At +20 dB (noisy-looking) it removes most false positives at no
cost in hits but a later median detection; at -20 dB relaxing buys nothing on this recording (the one miss
is a quiet shout the digital floor of the scaled file also hides).

## Tuning on recordings

`shout-replay` (a subcommand of the brain binary, logic in `services/shout_replay.rs`; `just replay ...`) replays a WAV through
the same front-end and `ShoutDetector` the brain runs and scores the detections against a labels
file. Use it to tune the detector for the I2S microphones (ICS-43434 via a station; the detector was
first tuned on a USB mic). A debug build is fine; it runs far faster than real time and reports audio
time. (`eval-wav` is the older per-second report without labels.)

Recording workflow:

1. `uv run station-fw/tools/dual_record.py` records the station and the reference mic at once and writes
   `brain-rs/clips/dual/<label>_<time>/{station_1.wav, bomge.wav, cues.json}`. `cues.json` is
   `{"cues":[{"kind":"SHOUT|CLAP|SOFT|KNOCK|QUIET|MOVE","t":seconds,"prompt":"NEAR ..."}],"start_offset_sec":N}`.
2. The two files start at slightly different moments. Find the offset from the first 3 claps
   (cues of kind CLAP) and optionally write an aligned copy:
   `uv run station-fw/tools/align_dual.py brain-rs/clips/dual/<rec>/ [--write]`
   (prints `offset` = bomge time minus station time; `--write` creates `bomge_aligned.wav`).
3. Replay from `brain-rs/` (stereo is mixed `(l+r)/2` like `station_manager::on_chunk`):

```bash
cargo run -- shout-replay clips/dual/<rec>/station_1.wav --labels clips/dual/<rec>/cues.json \
    --features-csv /tmp/features.csv
# other options: --config config.yaml  --set shout_margin_db=10 (repeatable)  --offset 0.2  --onset-db 10
# grid search, sorted by hit rate desc, false positives asc, median latency asc:
cargo run -- shout-replay clips/dual/<rec>/station_1.wav --labels clips/dual/<rec>/cues.json \
    --sweep shout_margin_db=8,10,12,15 --sweep shout_min_features=2,3 --sweep vad_hangover_frames=6,10 --top 10
```

Tunables are the `audio:` keys of a YAML config (`config dump > f.yaml` exports the live ones from the database) (`shout_margin_db`, `vad_hangover_frames`,
`shout_min_features`, `shout_min_duration_sec`, `shout_score_threshold`, `shout_sensitivity`,
`shout_f0_min_hz`, ...), read from `--config` (default `config.yaml`; missing means `Config::default`)
and then `--set`. A cue's audio time is `t + start_offset_sec + --offset`.

Scoring: cues are rough (people react 0.2-0.8 s after the cue; a shout lasts about 1 s). A SHOUT cue is
a HIT when a `ShoutDetected` fires within `[t-0.3, t+2.5]` s. A detection outside every SHOUT window is a
false positive, counted under the kind of the cue window it landed in (CLAP, KNOCK, SOFT, QUIET, MOVE) or
`none`. The per-cue table shows the detection delay from the cue and from the **acoustic onset**: the
first 16 ms frame whose band-passed level is at least `--onset-db` (default 10) above the detector's own
noise floor, searched from `t-0.3` to the detection. `latency = detection - onset` is the responsiveness
number (it includes the frame itself and the 0.2 s `shout_min_duration_sec`). The summary adds the hit
rate overall and per NEAR/MID/FAR block (when the cue `prompt` contains those words).

`--features-csv` writes one row per frame: `time` (frame end), `band_db`, `noise_floor_db`,
`db_above_floor`, `vad_prob`, `gate_open`, `f0_hz`, `pitch_conf`, `centroid_hz`, `tilt_db_per_khz`,
`flatness`, `features_passed`, `shouty`, `score`, `detection`, `ambient_db`, `adaptive_offset_db`, for plotting against the cues.

### Voice bank (tuning without shouting)

Real recordings and the simulator's synthetic voice, replayed through this same path (results:
`docs/VOICE_BANK.md`). Node only, no brain change; run from the repo root.

```bash
sounds/voice-bank/fetch.sh                      # 42 clips from Wikimedia Commons (CC0 / CC BY / PD) -> sounds/voice-bank/clips/
node simulator/web/tools/bank_scene.mjs /tmp/vb --gains -20,-10,0      # clips end to end over a quiet bed, one WAV per gain
node simulator/web/tools/shout_grid.mjs /tmp/grid [--bleed music.wav --bleed-db -35]  # Shout pad synth grid
cd brain-rs && cargo run --release -- shout-replay /tmp/vb/bank_gain0.wav --labels /tmp/vb/bank_gain0.cues.json \
    --set adaptive_enabled=false --features-csv /tmp/vb/bank_gain0.brain.csv && cd ..
node simulator/web/tools/js_replay.mjs /tmp/vb/bank_gain0.wav --brain-config brain-rs/config.yaml --csv /tmp/vb/bank_gain0.js.csv
node simulator/web/tools/compare_replay.mjs /tmp/vb/bank_gain0.events.json /tmp/vb/bank_gain0.brain.csv /tmp/vb/bank_gain0.js.csv --group "class;id"
```

Cue kinds are SHOUT for shouts and SPEECH / CROWD / CHEER for the rest, so `shout-replay` reports hits and
false positives per kind. `js_replay.mjs` writes the same CSV columns as `--features-csv` with the JS port
(VAD proxy instead of earshot, no adaptive sensitivity: compare with `--set adaptive_enabled=false`).
`compare_replay.mjs` joins both per event (hit, detections, VAD pass rate). Clips are normalised to
-20 dBFS RMS, so the gain sets the level; absolute levels still need the installation mic.

## Not done yet

- Combo cues (`combo3/5/10`): brain-rs has no combo notion yet (the simulator counts hits
  within 1 s).
- Round, KO and taunt cues: need the opponent/round logic from the simulator.
- Assets: rendered sfx (shadow-warrior-40f) and voice lines (shadow-warrior-cmp).

## Clip retention

Shout clips are written off the async runtime (`spawn_blocking`); if the previous clip is still being written, the new one is dropped with a warning. After each automatic clip, the oldest top-level `*.wav`/`*.json` files in `clip_dir` are deleted until at most `clip_max_files` (default 300) files and `clip_max_mb` (default 100) MB remain; 0 means unlimited. `session_*` and `dual/` subdirectories are never touched.
