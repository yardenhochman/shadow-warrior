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
| Remote (phone) | `https://yarden-omarchy.tailca6b5d.ts.net:19400/simulator/web/index.html?live=1` |

`engine.mjs` starts Chromium (`/usr/bin/chromium`, through playwright-core in
`~/.local/opt/vikunja/shots/node_modules`) headless, with `DISPLAY` and `WAYLAND_DISPLAY` removed, so it
never shows a window. It opens `index.html?live=1&engine=1`. Audio goes to the default
PipeWire sink. `--autoplay-policy=no-user-gesture-required` lets the music start without a click, and
Playwright's default `--mute-audio` is dropped. `--mute` keeps it, which tests use. The browser profile
in `~/.local/state/sw-sim-engine/profile` keeps the engine's tunables, Controls and Music only
across restarts. At boot, and when the last remote disconnects, a Controls state that looks like an old Plan tab
isolation (a few layers of one Plan step on, the rest off) goes back to the picks or the defaults (5.12: a stale Plan
page left the engine muted for hours). On stop (SIGTERM; the unit uses `KillMode=mixed`, so only node gets it) the script waits until the page's
last settings write is 6 s old, at most 8 s, so a value set just before a restart is on disk. When the page crashes, closes or never loads, the script exits non-zero and systemd
restarts it after 5 s. The page reconnects to the bridge by itself. Every page (engine, game, lab) uses `web/js/reconnect.js`: retry forever (0.5, 1, 2, then every 4 s), a dead or silent socket is dropped (the bridge sends a status every second), a tab that is shown again retries at once; a page open before a bridge restart needs that code loaded once (one reload). `web/test/reconnect_e2e.mjs` restarts a scratch bridge under an open game and lab page.

The engine starts with nothing playing. A remote presses play.

While the engine is connected, the bag stays in fight mode (the bridge keeps the IMU on while any page
is connected).

## What a page does

- **Engine connected (remote mode):** the header shows **Remote: PC engine**, and the strip status
  says "driven by the PC engine". The page plays no audio (its AudioContext stays suspended) and never
  drives the strip. A click or a key does not take the strip either. These controls send commands to
  the engine:
  - the Music section (song list, play/pause, next/previous, seek bar and waveform, stop, Music only, Start
    here / End here, which also make the engine reload the sections) and the header mini player;
  - tunables, Controls toggles and strengths, mixer volumes, and the Mirror, Serpentine and Strip layout settings;
  - punches, the SHOUT button, the presence switch (it shows the engine's sensor), Force present / absent and the state chips;
  - Stop installation / Start (`installation {on}`, `engine_state.stopped`: all sound off, strip dark, presence and punches ignored; kept across an engine restart);
  - Force (Auto / STANDBY / SHOUT / FIGHT / COOL, `force {state, token}`): a 6 s lease the page renews every 2 s, so the
    engine drops it 6 s after the page closes; every page shows the banner and can stop it. A remote never saves the
    engine's values as its own settings;
  - Sound on/off, the punch and fight-start sounds, the Game flow fixes, the pad's Speaker volume and Detector
    offset and the design sandbox switch: the engine's own, shown and changed from the remote;
  - every ▶ (sound tests, light previews, Effects previews): played on the engine, so you hear it from the PC and
    see it on the strip. The Microphone controls are off on a remote (the engine has no mic). The Live panel's
    "PC engine:" line shows its sound, LED renderer, preset, a force and Music only.
  - the Shout pad: while held it streams its position (pitch, level, tone, recorded clip) to the engine
    about 25 times per second. The engine plays that voice or clip to the PC speakers and its own detector
    hears it, as when the pad is used on the engine. The pad's "detector hears" readout is the engine's
    number. The engine stops the voice by itself when updates stop for 0.5 s (a closed page or a lost
    connection) and says so in its log.

  The Music, Controls and arena sections show the engine's state. The arena and the LED columns draw
  the engine's strip frames, so you see what the real strip shows. Click the tag to use the page on its
  own (**Local (PC engine on)**). The engine keeps the strip either way.
- **Engine lost:** the page goes back to local mode and restores its own settings. The tag reads
  **Local: PC engine lost**, and a line in the event log says so. The newest page drives the strip, as
  before.
- **No engine:** nothing changes. The newest page, or the one you click in, drives the strip.

## My picks (values that stick)

The engine keeps its settings only in its Chromium profile (`~/.local/state/sw-sim-engine/profile`). To make
Yarden's choices survive a wiped profile, a new machine or the station sim, they are also kept in git:

- `simulator/web/picks.json`: tunables (`cfg`), Controls switches (`ctl`), strengths (`str`), volumes (`vol`) and a few
  engine prefs (`prefs`: LED preset pin, impact and fight-open sound, Music only), only values that differ from the code defaults.
  Load order everywhere: code defaults (config.js, controls.js, sfx.js) -> picks.json -> the browser's own saved values
  (for the engine: its live overrides). `?picks=0` ignores the file (tests; the engine honours `SW_ENGINE_PICKS=0`).
- **Save my picks** (Controls section, works from a remote): the remote sends `picks_save`, the engine POSTs its
  settings to `POST /live/picks`, and the bridge (`picks.py`) writes picks.json (pretty, sorted), edits the matching values
  in `brain-rs/config.yaml`, and commits exactly those paths locally (never `-a`, never other files, never pushes). If git
  is busy or config.yaml has other uncommitted changes, it says "saved, not yet committed" (config.yaml is then left out of the commit).
  `--no-picks-commit` turns committing off (tests). `GET /live/picks` answers `{commit, repo}` (will a save commit, and into which checkout); the picks tests read it and refuse to save unless commits are off and the checkout is a scratch copy.
- The panel header shows "N unsaved" while the live values differ from picks.json; the bar lists the unsaved changes and, after a
  save, what changed against the previous picks. **Revert to saved** (`picks_revert`) puts every value back to the picks (else its default).
- **Brain export:** config.yaml is edited in place, not an overlay file. The station only reads config.yaml through
  `deploy.py --config` (`config import`, which replaces whole sections), so an overlay would have needed a brain loader and a merge
  in the import; an in-place edit works with the existing deploy and the file stays readable. Each picked line ends with
  `# my pick (default X)` (the original comment follows after `; `); a pick that goes back to its default is restored exactly
  (lines the edit added are removed). Sim-section keys the brain also has are derived by picks.py itself
  (`brain_pick_entries`): the gallery roles, `beat_dance` and `drum_hits` into `led:`, `festive_from_power` into `arena:`;
  other sim-only keys are not exported.
- Seed or refresh from a running engine without sending it commands:
  `node simulator/web/tools/picks_from_engine.mjs [--set cfg.key=value] [--dry]`.
- Tests: `python3 simulator/live/test_picks.py` (YAML edit, commit safety) and `simulator/web/test/picks_e2e.mjs` (engine + remote + local page).

## Protocol (`/live/ws`)

| Direction | Message |
| --- | --- |
| engine → bridge | connects with `/live/ws?proto=2&role=engine`. From then on it is the strip owner; a second engine replaces the first. |
| engine → bridge | binary strip frame (`count` x RGB, as before) → WLED, and relayed to each remote as `[3, seq u32 BE, RGB...]`. A remote still receiving the previous frame skips one (no queue). |
| engine → bridge → remotes | `{"type": "engine_state", "at", "music": {idx, title, file, t, dur, playing, paused, jukebox, musicOnly, isolated}, "arena": {currentState, energy..., hp, kos, punches, ...}, "tracks": [...], "cfg": {...}, "ctl": {...}, "str": {...}, "mix": {...}, "strip": {count, serpentine, mirror, layout}, "prefs": {sound, impact, open, fixInactivity, fixRearm, koEnds, musicPlayback, padSpeaker, padOffsetDb, ledSandbox}, "force": {target, token, leftMs}|null, "det": {f: {band_db, noise_floor_db, db_above_floor, vad_prob, pitch_hz, ...}, d: {margin, gate, loud, checks, passed}, score, run}}` about 4 times per second (`det`: the engine's shout detector, drawn in a remote's Shout section detector panel). `music` and `arena` are always included; the other keys only when they change. The bridge merges the keys and sends the whole state, with `"full": true`, to a page that connects later. While a remote's pad shout is on, and 2 s after, `"pad": {on, id, clip, above, shouty, why, detections, out_db, f0}` (the engine detector's dB above the floor, its shout state) comes in its own messages up to 10 times per second; `null` when it ends. |
| engine → bridge | `{"type": "engine_log", "level": "info"|"warn"|"error", "msg"}` → bridge log (autoplay failures, failed commands). |
| remote → bridge → engine | `{"type": "cmd", "cmd": ...}`: `play {idx}`, `resume`, `pause`, `stop`, `step {d: ±1}`, `next`, `prev`, `seek {t}`, `musiconly {on}` (Music only, off by default), `installation {on}` (Stop installation / Start; `stopped` in engine_state), `force {state: IDLE|WARMING|FIGHT|COOLDOWN|null, token}`, `tunable {key, value}`, `tunables {values: {key: value}}` (Reset tunables: one command), `controls {state}`, `strength {id, value}`, `volume {id, value}`, `punch {power}`, `jump {state}`, `sensor {on}`, `presence {force: true|false}` (Force present / absent), `shout {ms}`, `segments`, `strip {serpentine?, mirror?, layout?: "one"|"four"}`, `prefs {set: {sound?, impact?, open?, fixInactivity?, fixRearm?, koEnds?, musicPlayback?, padSpeaker?, padOffsetDb?, ledSandbox?}, play?}` (the engine's own settings; `play`: the new punch / fight-start sound plays once), `preview {kind: "sound"|"light"|"stage", id, arg?}` (a remote's ▶ plays on the engine), `pad {id, on, f0, db, tone, clip, extra_db?}` (Shout pad; `extra_db` = extra detector-path gain for loud SHOUT-button drags; ~25 per second while held; `on: false` on release; logged at debug level by the bridge). |
| page → bridge | connects with `/live/ws?proto=N` (`REMOTE_PROTO` in `js/live.js`, 2 since 5.12). The bridge names each page (`p1`, `p2`, ...) and adds `from` to its commands. A page whose protocol differs from the engine's gets its commands refused with `reload: true`, and it reloads itself (at most once a minute): an old Plan page can no longer isolate the engine. |
| bridge → remote | `{"type": "cmd_result", "ok": false, "cmd", "error", "reload"?}` when no engine is connected, the relay failed, the page is an old version, a remote sent `take` while the engine owns the strip, or the engine refused the command (`cmd_reply` from the engine, routed to the page in `from`). |
| lab → bridge | LED lab (`simulator/web/lab`, Yarden 6.12): connects with `/live/ws?proto=2&role=lab` (never the strip owner by connecting). `{"type": "lab_take"}` takes the strip over: its binary frames then go to WLED through the same brightness, gamma and dither, the engine's are only relayed to the remotes, and the bridge sends the engine `cmd lab_hold {on: true}` every second (the engine ignores shouts, talk fill and punches and refuses FIGHT until 4 s after the last one; `engine_state.lab`). Refused in brain mode, during FIGHT / COOLDOWN, by a second lab tab, or by an engine without `engine_state.lab`. `{"type": "lab_release"}`, the lab socket closing, or 3 s without a lab frame give the strip back (`lab_hold {on: false}`). The answer is `{"type": "lab", "held", "error"?}`; `status.lab` = `{held, for_s, frames, tabs, mine}`, `status.wled` also has `bus_bri`, `brightness`, `gamma` (the lab's preview pipeline). |
| bridge → all | `status` (as before) plus `engine: {connected, for_s, owns_strip, remotes, cmds, cmd_errors}` and, per page, `you_engine`. |

While the engine is in Music only (`music.musicOnly`), every page shows a banner in the panel header with **Turn Music only off** (`musiconly {on: false}`). Closing a remote's Music section, or the page, stops a song it started (`stop`), so the game gets its music back.

`GET /lab/state[?since=N]` and `PUT|POST /lab/state {key, value}` / `{set: {...}}` (replace) / `{patch: {...}}` (a JSON merge patch per key, what the lab sends: two devices' different params of one effect both survive) are the LED lab's shared settings (`lab_state.py`, 6.12): every `swlab:*` value the lab used to keep in each browser's localStorage, so the phone and the PC show the same ones. The file is `<state dir>/lab-state.json` (`--state-dir` / `$SW_BRIDGE_STATE_DIR`, default `~/.local/state/sw-bridge`, outside the repo), written atomically; `version` grows only when a value changes, and `?since=<version>` answers `{unchanged: true}` when nothing is newer (the lab polls it every 2 s). Keys must be `swlab:<name>`, values at most 64 KiB, the file 1 MiB. Test: `uv run simulator/live/test_lab_state.py`.

`POST /live/picks` is the picks save (above); `engine_state.picks` carries `{n, dirtyN, dirty, saved}`. `GET /live/engine` returns the merged engine state, or 404 without an engine. `GET /live/status` has the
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
