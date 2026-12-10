# Shadow Warrior Brain (Rust)

Modern Rust rewrite of the Shadow Warrior training system brain with improved architecture and new game mechanics.

## Features

### Architecture
- **Async/await** throughout using Tokio runtime
- **Event-driven** pub/sub architecture
- **State machine** with lifecycle hooks
- **Modular services** for each hardware component
- **Type-safe configuration** with serde

### Hardware Integration
- **BLE** - Punching bag via btleplug (Nordic UART Service)
- **BLE status service** - optional read-only GATT server (`ble_status` config, BlueZ via `bluer`, Linux only) so a phone can read state/health; no extra build deps beyond `libdbus-1-dev`, needs `bluetoothd` at runtime
- **WLED** - LED controllers via HTTP JSON API + UDP realtime (WARLS protocol)
- **Tasmota** - Smart plugs via HTTP
- **Audio** - Microphone capture via cpal with shout detection
- **Music** - Playlist playback via rodio

### Game Logic

Rules, modes and scoring: [../docs/GAME.md](../docs/GAME.md). In short:

**States:** `OFF` <-> `STANDBY` <-> `SHOUT` -> `FIGHT` -> `COOLDOWN` -> `SHOUT`; anything -> `OFF`.

- **OFF** - schedule closed, a fault, or switched off by hand. Strip dark, or a red (error) / yellow (network error)
  light in the middle of each strip when a fault caused it. Reacts to nothing.
- **STANDBY** - nobody there: dim ambient light. Only presence (radar, station, mic, punches, fused) matters; shouts
  and punches are ignored completely.
- **SHOUT** - a player is there: shouts fill the energy bar; full bar -> FIGHT. Back to STANDBY only when presence is
  lost (no silence timeout).
- **FIGHT** - music plays, punches and shouts count. Ends on the fight time, when the song is over (the song is never
  changed), or after `fight_inactivity_timeout_sec` (30 s) without a punch or shout.
- **COOLDOWN** - ignores everything for `cooldown_duration_sec`, then SHOUT (a player who left meanwhile goes on to
  STANDBY).

The state names in the API are `Off`, `Standby`, `Shout`, `Fight`, `Cooldown`; the old `Suspended`, `Idle`, `Warming`
are still accepted on input. The public BLE status keeps the word `suspended` for OFF.

**Faults** (`services/fault_monitor.rs`). The monitor reads the hardware health registry once a second and also takes
`Event::Fault { source, kind, reason }` from any code. A fault must last `arena.fault_grace_sec` (30 s) to count, then
`Event::FaultChanged` sends the arena OFF, and its end back to STANDBY. *Network* (yellow): every WLED controller that
ever reported is down, or the sensor station is enabled and not answering. *Error* (red): audio input lost, punching
bag lost after it was connected, or an explicit internal fault; an error outranks a network fault. Devices that were
never seen are not a fault. `GET /api/state` shows `arena.off_reason` (`error`, `network`, `schedule`, `manual`) and
`arena.fault_reason`.

Scoring and the two energy bars (bead `0da`, `services/scoring.rs`) are in; effect presets (`dgl`) and the SHOUT meter
threshold (`c67`) are still to come.

**Scoring** (`docs/GAME.md`): the SHOUT bar is `shout_bar_size` (1000) points, the round-1 FIGHT bar `fight_bar_size` (1000).
- SHOUT bar: every `ShoutDetected` adds `shout_points_per_sec` (100) x its seconds x a loudness modifier. The modifier
  is 1x up to `shout_strong_ref_db` (30 dB over the noise floor, the detector margin) and rises linearly to
  `shout_strong_max_mult` (2x) at `shout_strong_full_db` (65 dB); the loudness is the mean dB over the floor of the
  shouty frames of the detection (`ShoutDetected.db_above_floor`). It waits `shout_drain_grace_sec` (0.7 s) after the last shout, then loses `energy_decay_per_sec` (200) points/s (a full bar empties in 5 s, nothing drains while shouting); full
  starts the FIGHT. Nothing is carried into the FIGHT.
- FIGHT bar: starts at 0, filled by punches and shouts, never decays. A punch gives `punch_points` (33.33, so 30 fill
  the bar) x `clamp(power / punch_ref_power, 1, punch_strong_max_mult)` (`PunchDetected.power` 0..100, reference 20,
  max 5x). At full it resets to 0 and publishes `Event::FightBarFull { n }` (n = fills so far in this fight); the bar
  has no other effect (fight length and the end of the fight do not depend on it).
- Each scored punch publishes `Event::PunchScored { points, intensity }`; `intensity` (0..100) is the points as a
  share of the strongest punch and is what the LED punch pulse renders (a normal punch is 20).
- `EnergyChanged { energy, max_energy }` always carries the **active** bar (SHOUT bar in SHOUT, FIGHT bar in FIGHT, 0 on
  entering either), so the LED energy bar and the dashboard follow it. `GET /api/state` has `arena.energy` /
  `max_energy` (active bar) plus `shout_energy`, `fight_energy` and `fight_bar_fills`.
- `POST /api/arena/shout {intensity: 0..1}` simulates one second of shouting: 0 = a normal shout (1x), 1 = full
  strength (2x). The dashboard card "Game scoring & timing" and `/api/arena/tuning` (below) tune everything live.

### Web Dashboard
- Real-time state visualization
- Active energy bar with numbers (SHOUT bar in SHOUT, FIGHT bar in FIGHT), OFF reason (error / network / schedule)
- "Game scoring & timing" tuning card (bars, shout and punch points, fight and cooldown length; reset / save)
- Fight timer and statistics
- Hardware connection status
- Manual controls
- SSE (Server-Sent Events) for live updates

## Configuration

**The SQLite database (`DATABASE_URL`, default `sqlite:shadow_warrior.db` in the working directory) is the single
source of runtime configuration.** `settings` holds one JSON row per top-level section (`audio`, `wled`, `station`,
`schedule`, ...), `config_history` the last 500 changes. `config.yaml` is only a **seed**: on the first boot (empty
database) the brain imports it once and never reads or modifies it again; the repo `config.yaml` documents every key.
Sections or keys missing from the database fall back to the built-in defaults. `BRAIN_*` environment variables still
overlay everything (e.g. `BRAIN_AUDIO='{input=false}'`).

Everything that changes configuration at runtime (dashboard "Save to config", schedule edits) writes to the database.
Edit it offline (stop the service) with the `config` subcommands:

```bash
shadow-warrior-brain config get audio.shout_margin_db
shadow-warrior-brain config set audio.shout_margin_db 25      # JSON or YAML scalar; rejected if the config would not load
shadow-warrior-brain config dump > backup.yaml                # whole effective config as YAML
shadow-warrior-brain config import backup.yaml                # replaces the sections present in the file
shadow-warrior-brain config history 20
shadow-warrior-brain config restore <history-id>              # undo that one change
shadow-warrior-brain --reset-config                           # start with the stored sections wiped (history kept)
```

Bootstrap values that cannot live in the database: `DATABASE_URL`, and the HTTP address/port (`--bind ADDR`,
`--port N`, or `BRAIN_SERVER='{port=8080}'`). `--seed-config PATH` (or `SEED_CONFIG`) selects another seed file.
`config import` and `--reset-config` do not re-seed from `config.yaml` automatically after the first boot.

Example of the seed file (`config.yaml`):

```yaml
server:
  host: "0.0.0.0"
  port: 8000

arena:
  shout_bar_size: 1000
  fight_bar_size: 1000
  energy_decay_per_sec: 200
  shout_drain_grace_sec: 0.7
  shout_points_per_sec: 100
  shout_strong_max_mult: 2
  punch_points: 33.3333
  punch_strong_max_mult: 5
  punch_ref_power: 20
  fight_duration_sec: 180
  fight_inactivity_timeout_sec: 30
  cooldown_duration_sec: 60

ble:
  auto_connect: true
  device_name_patterns: ["shadow", "warrior", "punch", "bag"]
  alpha: 0.8
  threshold: 2.0

wled:
  controllers:
    - ip: "192.168.1.100"
      num_leds: 180   # one column: 3 m x 60 LEDs/m (one controller per column)
    # A controller hosting several columns lists them: strips: [{column: 1, leds: 180}, ...]
    # (see docs/LEDS.md, "Layout")

tasmota:
  plugs:
    - ip: "192.168.1.200"
      name: "main_lights"

music:
  playlist_dir: "./music"
  shuffle: true
  volume: 0.8
```

LED modes per arena state (standby breath, shout, fight and cooldown UDP realtime, OFF = dark or error light): see
[docs/LEDS.md](docs/LEDS.md).

Sensor station (radar presence, remote microphones, levels): see [docs/STATION.md](docs/STATION.md).

LEDs stutter or the station feels slow: [docs/DIAGNOSTICS.md](docs/DIAGNOSTICS.md) tells network, Pi and
LED-loop problems apart.

A WLED controller `ip` may carry an HTTP port (`"192.168.1.5:8090"`); realtime UDP still goes
to that host's port 21324. The browser simulator's bridge uses this to stand in for WLED
(see `simulator/web/README.md`, "Brain mode"). Any key can be overridden from the environment
with a `BRAIN_` prefix, e.g. `BRAIN_WLED='{controllers=[{ip="127.0.0.1:8090",num_leds=180}]}'`.
`audio.input: false` (`BRAIN_AUDIO='{input=false}'`) runs without microphone capture.

### BLE status service: threat model

The optional `ble_status` GATT server (off by default) is reachable by any BLE
device within tens of meters, through walls. Two flags control exposure:

- `require_encryption` (default `true`): BlueZ requires an encrypted (bonded)
  link to read the characteristics. Pair the owner's phone out of band
  (`bluetoothctl`, pairable on, then pair/trust from the phone) and keep the
  brain non-pairable otherwise. Just-Works pairing is encrypted but not
  authenticated (no MITM protection); authenticated pairing would need a BlueZ
  agent with IO capabilities. `false` is a debug opt-out (e.g. nRF Connect
  without pairing): anyone in range can then read, and a warning is logged.
  Note bluer has no security flag on notifications; verify on hardware that an
  unpaired client cannot subscribe.
- `expose_activity` (default `false`): with `false` only `on` or `suspended`
  (`suspended` = OFF; the exact arena state is hidden, since shout/fight/cooldown reveal that
  someone is in the arena), the schedule-active flag and per-device
  connected/stale are published. With `true` the exact state is published and
  the summary also carries presence, uptime, energy %, remaining fight
  time, punches, max power and total sessions, which reveal occupancy and
  activity patterns.

Devices are identified only by opaque ids (`ble`, `audio`, `music`, `wled0`,
`tasmota1`, ... by sorted order); IPs and user labels are never sent over BLE.

## Networking and offline operation

The arena must work with no internet and with the venue WiFi absent. The brain
only needs a local network to reach the WLED controllers, Tasmota plugs and
dashboard clients; BLE (punching bag, speakers) and the microphone do not use it.

**Provisioning (OS configuration, not part of the brain):**

- Run a dedicated 2.4 GHz access point for the arena (WLED/Tasmota ESPs are
  2.4 GHz only). Pin it to channel 1, 6 or 11 (no auto channel) to avoid
  channel hopping that drops the ESPs.
- Connect the brain over ethernet, and have the AP bridge/route to it (a router
  with DHCP reservations is simplest). Give WLED controllers and plugs fixed
  addresses or DHCP reservations, since `config.yaml` refers to them by IP.
- The server listens on `0.0.0.0:<server.port>`, so the dashboard is reachable
  from any client on the arena network.

**Behaviour when the network is missing or flaky:**

- Startup never waits on the network. An unreachable or unresolvable WLED
  controller is skipped with a warning (`wled_manager::start`); the BLE manager
  retries every `ble.retry_interval_sec`; Tasmota calls use short timeouts and
  one retry and never block the state machine.
- A 30 s `GET /json/info` poll keeps WLED health current while standing by: three
  consecutive failures mark a controller disconnected (`WledDisconnected`),
  and the next success reconnects it. A controller skipped at boot gets its
  UDP realtime socket created once the poll sees it alive.
- The punching bag link is probed every `ble.retry_interval_sec`; a dropped
  bag is detected, reconnected and has fight mode restored.
- Device health, including `stale`, is exposed under `hardware` in
  `GET /api/state`.

**Installing a station:** see [docs/STATION_INSTALL.md](docs/STATION_INSTALL.md) for the full checklist
(OS, network, Bluetooth dongle, deploy as a systemd service, verification).

## Development

### System dependencies

Several crates link against system C libraries, which need their development headers plus `pkg-config` and a C compiler at build time:

| Library | Pulled in by | Fedora | Debian / Raspberry Pi OS |
|---------|--------------|--------|--------------------------|
| D-Bus | `btleplug` (BLE central) and `bluer` (BLE status GATT server, Linux only), both via `libdbus-sys` | `dbus-devel` | `libdbus-1-dev` |
| ALSA | `cpal` / `rodio` (audio, via `alsa-sys`) | `alsa-lib-devel` | `libasound2-dev` |
| OpenSSL | `reqwest` (native-tls, via `openssl-sys`) | `openssl-devel` | `libssl-dev` |
| pkg-config | build scripts of the above | `pkgconf-pkg-config` | `pkg-config` |
| C compiler | bundled SQLite (`sqlx` → `libsqlite3-sys`) | `gcc` | `build-essential` |

SQLite is compiled from source (the `bundled` feature), so no system SQLite package is needed.

Fedora:
```bash
sudo dnf install gcc pkgconf-pkg-config dbus-devel alsa-lib-devel openssl-devel
```

Debian / Raspberry Pi OS (building on the Pi itself):
```bash
sudo apt install build-essential pkg-config libdbus-1-dev libasound2-dev libssl-dev
```

At runtime the target machine needs the matching shared libraries (`libdbus-1`, `libasound2`, `libssl`) and a running BlueZ daemon for BLE.

### Build
```bash
cargo build --release
```

### Cross-compiling for Raspberry Pi

Targets:
- Raspberry Pi 3 / Orange Pi Zero 3W: `aarch64-unknown-linux-gnu`

The same three libraries are needed **for the target architecture** (e.g. `libdbus-1-dev:arm64`, `libasound2-dev:arm64`), along with a cross linker and `PKG_CONFIG_ALLOW_CROSS=1`. Rather than setting this up on the host, use the podman build image (`Dockerfile.build`), which installs them:

```bash
just image       # build the podman image once
just build-arm64   # aarch64
```

The container mounts the repository root (not just `brain-rs/`) because `station-proto` is a path dependency in `../station-fw`.

`Cross.toml` holds the equivalent package list for [`cross`](https://github.com/cross-rs/cross) (`cross build --target <triple>`).

When adding a dependency that links a new system library, add its `-dev` package to `Dockerfile.build`, `Cross.toml` and the table above.

### Run
```bash
cargo run
```

### Test
```bash
just check     # warnings are errors (dead code too), then cargo test incl. architecture tests; CI runs the same
just dashboard-test   # headless dashboard check (needs chromium + playwright-core, see below)
```
`just dashboard-test` starts a throwaway brain (fresh database, no seed, no microphone, BLE, station or
music) on port 18671 and drives the dashboard in headless Chromium: pending states, failure toasts and
reverts, tuning save, SSE drop and reconnect, the stale marker. Set `PLAYWRIGHT_CORE` to a
playwright-core directory and `CHROMIUM` to the browser binary; `WIDTH=390` checks phone width.

`uv run deploy/game_smoke.py --brain URL [--fake-wled 127.0.0.29:18732 | --bridge URL]` plays one whole game over the
API (OFF -> STANDBY -> SHOUT -> FIGHT -> COOLDOWN -> SHOUT -> STANDBY) with short live timers, restored afterwards.
`--fake-wled` serves a minimal WLED (HTTP on that address, UDP realtime on its port 21324) and checks which states
stream; point the brain's `wled.controllers` at `{ip: "127.0.0.29:18732"}`. Never against a brain people are playing on.

### Recording raw audio for detector tuning
Do not use Voice Memos or similar apps: they apply noise suppression/AGC and lossy compression,
which makes the clips useless for tuning the shout detector. Use the recorder (needs `ffmpeg`):
```bash
just record yael              # -> clips/yael_1.wav, next run yael_2.wav, ...
just record yael -d 0         # pick the input device (macOS avfoundation index; ALSA name on Linux)
uv run deploy/record_clip.py --list   # list input devices
```
Raw 48 kHz mono 16-bit WAV. Enter stops; it prints duration, peak and clipped-sample count (back
the mic off if it clips). ffmpeg needs ~1.5 s to open the mic: wait for the "recording" line.
To record on the station itself through the brain's own pipeline, use `POST /api/audio/record/start`.

### Evaluating WAV files offline (comparing microphones)
`just eval` runs the brain's own front-end and shout detector (`src/services/wav_eval.rs`, the
same `FrontEnd` + earshot VAD + `ShoutDetector` code the live brain runs) over WAV files, with
the `audio:` settings from a YAML file (`--config`, default `config.yaml`; plus `BRAIN_*` env; offline tools do not read the database, use `config dump > f.yaml` to evaluate the live values):
```bash
just eval clips/a.wav clips/b.wav                       # per-second table + every detection
just eval clips/a.wav --set shout_margin_db=12 --set vad_threshold=0.4   # try other tunables
just eval clips/a.wav --csv /tmp/frames.csv --json /tmp/report.json      # per-frame features
just eval clips/a.wav --playback                         # as if our speakers were playing
```
Input: 16/24/32-bit PCM or float WAV at any rate. Stereo is evaluated as `left`, `right` and `mix`
separately. Per file and channel it prints peak/clipping, then one row per second (max band level,
adaptive noise floor, max margin over the floor, mean VAD, VAD-gate %, frames above the margin,
centroid/tilt/flatness of the loudest quarter of frames, median voiced F0, % shouty frames,
detections), every `SHOUT` with its time, and a summary that counts, among frames loud enough,
which check failed (gate, voiced, centroid, tilt, flatness): that is what stopped a missed shout.
Time is the frame index, not the wall clock, so runs are deterministic.

Caveats: the noise floor and the VAD start fresh at the start of each file, so the first seconds
differ from a long-running brain (give each file a few seconds of room tone before the first
shout). A file that starts with digital silence makes the floor start at -100 dB and noise then
reads as shouting (bead shadow-warrior-aei).

To compare two microphones (e.g. station I2S ICS-43434 vs BOMGE U202 + cardioid):
1. Record both at the same time from the same shouts, at the same spot and distance: either one
   stereo file with one mic per channel (macOS: an Aggregate Device in Audio MIDI Setup, or
   `ffmpeg -f avfoundation -i ":1" -f avfoundation -i ":2" -filter_complex amerge=inputs=2 both.wav`),
   or one raw file per mic from the same session (`just record`, `POST /api/audio/record/start`).
   Start with 5 s of room tone, then shouts at the distances that matter (player spot, arena edge),
   plus talking, music at game volume and bag punches as negatives.
2. `just eval both.wav` (or `just eval stationmic.wav bomge.wav`).
3. Compare per mic: detections on the shouts (hit rate) and on the negatives (false alarms), the
   margin over the floor on the same shout (higher = more headroom, better distance rejection),
   the floor level (self-noise), clipping on the loudest shouts, and the blocker counts.

## API Endpoints

### Status API
- `GET /api/state` - Complete brain state snapshot
- `GET /api/events` - SSE stream for real-time updates
- `GET /api/stats` - Detailed statistics
- `GET /api/diagnostics` - Performance report: LED loop timing, per-controller sends, Pi vitals, audio input,
  runtime lag, and the problems they show. Also the dashboard's Hardware → Performance panel and a `diag ...`
  log line every 30 s. How to read it: [docs/DIAGNOSTICS.md](docs/DIAGNOSTICS.md)

### Control API
- `GET /api/arena/tuning` - live values, defaults and descriptors of the scoring / timing keys of the `arena` section
  (`shout_bar_size`, `fight_bar_size`, `energy_decay_per_sec`, `shout_points_per_sec`, `shout_strong_max_mult`, `shout_strong_ref_db`,
  `shout_strong_full_db`, `punch_points`, `punch_strong_max_mult`, `punch_ref_power`, `fight_duration_sec`,
  `fight_inactivity_timeout_sec`, `cooldown_duration_sec`); `POST` a partial `{key: value}` (validated, clamped, applied
  to the next shout / punch); `POST /api/arena/tuning/reset` (back to the saved values), `POST /api/arena/tuning/save`
  (writes the `arena` section through the ConfigStore, same as `/api/audio/tuning/save`). Old config keys
  `energy_bar_size` (until 6.12) fills `shout_bar_size` / `fight_bar_size` where those are at their default;
  `warming_energy_threshold` / `energy_decay_rate` are read as `energy_bar_size` / `energy_decay_per_sec` only when they
  differ from the old defaults (100 / 0.5); `shout_energy_multiplier` is ignored; saving drops them.
  `GET/POST /api/arena/config` now only carries the shout detector and punch detector tunables. In a POST the shout
  keys are optional (absent = unchanged) and are clamped by the `/api/audio/tuning` table, so both APIs share one
  range per key (e.g. `shout_min_duration_sec` 0.02–1.0). The dashboard edits shout keys only on the Shout tuning
  sliders; its Config tab posts `punch_threshold` / `punch_alpha`.
- `POST /api/arena/presence` - Trigger presence detection
- `POST /api/presence/sensor` - `{"no_sensor": true}` ignores the station radar (voice and punches only,
  30 s to leave); saved as `presence.no_sensor`. A station that does not answer gives the same mode
  automatically and is not a fault unless it is the microphone (docs/GAME.md)
  ```json
  {"detected": true}
  ```
- `POST /api/arena/suspend` - Switch the arena OFF (reason `manual`); `POST /api/arena/state` brings it back

## Project Structure

Layers, lowest first: `core` (event bus, state machine, health registry) -> `config`, `models`, `led`
(pure renderers) -> `services` (one manager per device or concern) -> `api` (axum handlers) ->
`main.rs` (wiring). The rules and why are in `docs/architecture/decisions/` at the repo root; the
architecture tests enforce them. The dashboard is `src/web/` (plain JavaScript, no build step).

## License

MIT
