# Live bridge and PC engine

`bridge.py` serves the simulator and connects it to the real strip (WLED) and the bag (BLE). The modes,
the strip and the bag are described in [../web/README.md](../web/README.md#live-hardware-real-strip-and-bag).
This file covers the **PC engine**: the simulator page runs headless on the PC, and phones and desktop
pages control it remotely (card 930, Yarden 4.12).

## Why

A phone tab freezes when you switch apps, and the strip froze with it. Now the engine on the PC is the
source of truth. It plays the music to the PC speakers, runs the game and the LEDs, and always drives
the strip. Pages only control it, so a phone that sleeps, hides or closes changes nothing.

## Run

| What | Command |
| --- | --- |
| Bridge (live, port 8091) | `uv run simulator/live/bridge.py --wled 192.168.1.203 --port 8091` (a `systemd-run --user` unit) |
| Engine service | `systemctl --user start|stop|restart|status sw-sim-engine` |
| Engine log | `journalctl --user -u sw-sim-engine -f` (page console, autoplay and command failures); the bridge logs connects, disconnects and every command |
| Install the unit | `ln -sf ~/dev/shadow-warrior/simulator/live/sw-sim-engine.service ~/.config/systemd/user/ && systemctl --user daemon-reload && systemctl --user enable --now sw-sim-engine` |
| By hand | `node simulator/live/engine.mjs [--url http://127.0.0.1:8091] [--mute] [--profile DIR]` |
| Remote (phone) | `https://yarden-omarchy.tailca6b5d.ts.net:19400/simulator/web/index.html?live=1&focus=music` |

`engine.mjs` starts Chromium (`/usr/bin/chromium`, through playwright-core in
`~/.local/opt/vikunja/shots/node_modules`) headless, with `DISPLAY` and `WAYLAND_DISPLAY` removed, so it
never shows a window. It opens `index.html?live=1&engine=1&focus=music`. Audio goes to the default
PipeWire sink. `--autoplay-policy=no-user-gesture-required` lets the music start without a click, and
Playwright's default `--mute-audio` is dropped. `--mute` keeps it, which tests use. The browser profile
in `~/.local/state/sw-sim-engine/profile` keeps the engine's tunables, Controls, Music only and view
across restarts. When the page crashes, closes or never loads, the script exits non-zero and systemd
restarts it after 5 s. The page reconnects to the bridge by itself.

The engine starts with nothing playing. A remote presses play.

While the engine is connected, the bag stays in fight mode (the bridge keeps the IMU on while any page
is connected).

## What a page does

- **Engine connected (remote mode):** the header shows **Remote: PC engine**, and the strip status
  says "driven by the PC engine". The page plays no audio (its AudioContext stays suspended) and never
  drives the strip. A click or a key does not take the strip either. These controls send commands to
  the engine:
  - the Music view (song list, play/pause, next/previous, seek bar and waveform, stop, Music only, Start
    here / End here, which also make the engine reload the sections) and the header mini player;
  - tunables, Controls toggles and strengths, mixer volumes, and the Mirror, Serpentine and Strip layout settings;
  - punches, the SHOUT button, the presence switch and the state chips.
  - the Shout pad: while held it streams its position (pitch, level, tone, recorded clip) to the engine
    about 25 times per second. The engine plays that voice or clip to the PC speakers and its own detector
    hears it, as when the pad is used on the engine. The pad's "detector hears" readout is the engine's
    number. The engine stops the voice by itself when updates stop for 0.5 s (a closed page or a lost
    connection) and says so in its log.

  The Music view, Controls and arena panels show the engine's state. The arena and the LED columns draw
  the engine's strip frames, so you see what the real strip shows. Click the tag to use the page on its
  own (**Local (PC engine on)**). The engine keeps the strip either way.
- **Engine lost:** the page goes back to local mode and restores its own settings. The tag reads
  **Local: PC engine lost**, and a line in the event log says so. The newest page drives the strip, as
  before.
- **No engine:** nothing changes. The newest page, or the one you click in, drives the strip.

## Protocol (`/live/ws`)

| Direction | Message |
| --- | --- |
| engine → bridge | connects with `/live/ws?role=engine`. From then on it is the strip owner; a second engine replaces the first. |
| engine → bridge | binary strip frame (`count` x RGB, as before) → WLED, and relayed to each remote as `[3, seq u32 BE, RGB...]`. A remote still receiving the previous frame skips one (no queue). |
| engine → bridge → remotes | `{"type": "engine_state", "at", "music": {idx, title, file, t, dur, playing, paused, jukebox, musicOnly, isolated, view}, "arena": {currentState, energy..., hp, kos, punches, ...}, "tracks": [...], "cfg": {...}, "ctl": {...}, "str": {...}, "mix": {...}, "strip": {count, serpentine, mirror, layout}}` about 4 times per second. `music` and `arena` are always included; the other keys only when they change. The bridge merges the keys and sends the whole state, with `"full": true`, to a page that connects later. While a remote's pad shout is on, and 2 s after, `"pad": {on, id, clip, above, shouty, why, detections, out_db, f0}` (the engine detector's dB above the floor, its shout state) comes in its own messages up to 10 times per second; `null` when it ends. |
| engine → bridge | `{"type": "engine_log", "level": "info"|"warn"|"error", "msg"}` → bridge log (autoplay failures, failed commands). |
| remote → bridge → engine | `{"type": "cmd", "cmd": ...}`: `play {idx}`, `resume`, `pause`, `stop`, `step {d: ±1}`, `next`, `prev`, `seek {t}`, `musiconly {on}`, `view {view}`, `tunable {key, value}`, `controls {state}`, `strength {id, value}`, `volume {id, value}`, `punch {power}`, `jump {state}`, `sensor {on}`, `shout {ms}`, `segments`, `strip {serpentine?, mirror?, layout?: "one"|"four"}`, `pad {id, on, f0, db, tone, clip, extra_db?}` (Shout pad; `extra_db` = extra detector-path gain for loud SHOUT-button drags; ~25 per second while held; `on: false` on release; logged at debug level by the bridge). |
| bridge → remote | `{"type": "cmd_result", "ok": false, "cmd", "error"}` when no engine is connected, the relay failed, or a remote sent `take` while the engine owns the strip. |
| bridge → all | `status` (as before) plus `engine: {connected, for_s, owns_strip, remotes, cmds, cmd_errors}` and, per page, `you_engine`. |

`GET /live/engine` returns the merged engine state, or 404 without an engine. `GET /live/status` has the
`engine` block.

## Tests

`simulator/web/test/engine_remote.mjs` runs against a test bridge with a fake WLED on 127.0.0.3. It
starts a muted engine itself, with a temporary profile. It covers:

- without an engine, the old ownership;
- the engine plus two remotes: play, seek, next, pause, Controls and tunables reach the engine, both
  remotes show the same state, the remotes are silent and draw the engine frames, and clicks do not
  take the strip;
- WLED frames per second while remotes hide, close and connect;
- fallback when the engine stops.

```sh
WLED_HOST= uv run simulator/live/bridge.py --no-ble --port 8767 --host 127.0.0.1 --wled 127.0.0.3   # its own unit
LIVE_URL=http://127.0.0.1:8767/ PLAYWRIGHT_CORE=~/.local/opt/vikunja/shots/node_modules/playwright-core \
  CHROMIUM=/usr/bin/chromium node simulator/web/test/engine_remote.mjs
```
