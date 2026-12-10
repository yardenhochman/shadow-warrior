# Shadow Warrior: browser arena simulator

Play and tune the installation with no hardware: shout into your mic to wake the
shadow, fight it on screen, and watch the LED columns react. The LEDs are the brain's own
renderer compiled to WebAssembly (see "LED columns" below), so SHOUT and FIGHT look here exactly
as the brain draws them. Game logic is a JavaScript port of `brain-rs`, so tuning here carries
over to `brain-rs/config.yaml`.

## Run

Static files only (no build step, no CDN, no dependencies).

```sh
cd simulator/web
python3 -m http.server 8000
# open http://localhost:8000
```

The mic needs a secure context: `localhost` or https (GitHub Pages works as-is).
Without a mic, the SHOUT button feeds synthetic frames through the same detector.

## Live hardware (real strip and bag)

The bridge (`simulator/live/bridge.py`, run by `live.py`) serves this page and connects it to
real hardware. It has two modes:

| Mode | Who runs the game | Strip | Bag (BLE) |
| --- | --- | --- | --- |
| **sim** (`live.py start`) | this page's JS port | page frames -> WLED | the bridge |
| **brain** (`live.py brain`) | the real `brain-rs` | brain frames -> WLED, shown in the page | the brain |

Needs [uv](https://docs.astral.sh/uv/) (`curl -LsSf https://astral.sh/uv/install.sh | sh`);
`uv` fetches `aiohttp` and `bleak` itself. Brain mode also needs Rust (`cargo`) the first time,
to build `brain-rs`. Linux (BlueZ) or macOS. `live.py stop | status | log`; PIDs and logs are in
`~/.local/state/shadow-warrior-live/`.

### Sim mode

```sh
simulator/live/live.py start --wled <WLED IP>   # from the repo root; open http://localhost:8090/
```

Stop the brain first: BLE allows one central, and two writers fight over the strip.

- **Strip**: each rendered frame (the same colours as the LED columns panel) goes over a
  WebSocket at ~30 fps. **Strip layout** (Live panel, saved per browser; the engine's setting when a PC engine runs,
  `strip {layout}` from a remote): **One column (whole strip)**, the default, is the home setup (one 180-LED strip =
  one venue column): every strip LED is the brightest of that height across all the columns (`live.js stripFrame`),
  so a punch on any column still shows; Serpentine does not apply. In SHOUT the strip is the brain renderer's column 0
  alone, as the brain drives a home strip: the five columns have their own seeded flicker, arcs and sparks, and their
  per-LED maximum hid every dip (Yarden 6.12, `test/shout_wire_e2e.mjs`). Remotes show
  that one column on each of their four columns. **4 columns**: the columns (the brain's 5 minus the 5th, or 4 in the
  design sandbox) are laid end to end on the strip (column 1 first,
  each base first; the sim draws 180 LEDs per column by default, like a real column: one 3 m strip at
  60 LEDs/m. A resampler area-averages when the strip length differs; the LED count comes from WLED
  at startup). The real installation is one WLED controller per column (4-5 columns), or controllers
  hosting several strips: see "Layout" below and brain-rs/docs/LEDS.md. Tick **Serpentine** when every other column runs top-down.
  The bridge applies `--brightness 0.7` and `--gamma 2.2` (screen colours to LED duty), dithers at the strip's
  real resolution (WLED's master brightness on the bus: the home WLED's bri 128 with "gamma correct brightness" on is 37,
  so only ~26 duty levels remain) and keeps every LED lit on the page (brightest channel >= 24) at one level at least, so a
  dim flame or a fading SHOUT bar has no black holes on the strip (5.12). It
  sends WLED UDP realtime DNRGB to port 21324 with a 2 s timeout. When the page closes,
  mirroring is switched off or the bridge stops, WLED goes back to its own effect.
  The newest tab drives the strip; other tabs show "another tab is driving it" and a
  **Use this tab** button. Browsers pause hidden tabs, so keep the simulator tab visible, or run
  the **PC engine** ([../live/README.md](../live/README.md)): the page runs headless on the PC, owns
  the strip and plays the music there, and every open page becomes a remote control for it.
- **Bag**: the bridge connects to `ShadowWarriorPunchingBag` over BLE (bleak), writes
  `bags.alpha`/`bags.threshold` from `brain-rs/config.yaml` (0.8, 2.0 m/s^2), and keeps fight
  mode (IMU on) while a page is connected. As `ble_manager.rs` does, it folds each burst of
  acceleration notifications into one punch (power = min(100, 10 x m/s^2), 350 ms refractory)
  and the page feeds it to the same `punch()` a click on the arena uses. A punch counts only in FIGHT, as in brain-rs. Without
  Bluetooth or with `--no-ble` the strip still works.
- **Endpoints**: `GET /live/status`; `POST /live/punch?power=60` (same message as a bag punch);
  `GET`/`POST /live/threshold?value=2` reads/sets the bag threshold (RAM only, reset on bag reboot).

### Brain mode

```sh
simulator/live/live.py brain --wled <WLED IP>   # builds/starts brain-rs + bridge; open http://localhost:8090/
```

The bridge stands in for WLED. `live.py brain` starts `brain-rs/target/release/shadow-warrior-brain`
(built with `cargo build --release` if missing) in `brain-rs/` with its own `config.yaml`, except
that `wled.controllers` point at the bridge (`BRAIN_WLED` env override; nothing in the file changes).

- **Strip**: the brain's UDP realtime (FIGHT) arrives at the bridge on 21324, goes on
  **unchanged** to the real WLED and is split back into the four columns on the page (the inverse
  of the sim layout, Serpentine included). The brain's HTTP effects (IDLE, WARMING, COOLDOWN) are
  proxied to WLED, which renders them; the page then shows WLED's own live view. So the LED
  columns show what the strip shows. `--wled none`: no strip, the bridge answers `/json` itself.
- **Game**: state comes from the brain (`/api/state`, polled; `/api/events`, SSE), proxied under
  `/brain/` on the same origin. Presence toggle, SHOUT (one `intensity 1` shout every 350 ms while
  held), Jab/Hook/Heavy, Force absent/present and the **Set state** buttons call
  `/api/arena/{presence,shout,punch,state}`. The JS engine, its shout detector and tunables are
  hidden; the brain uses its own mic, music and config.
- **Bag**: the brain connects it (the bridge holds no BLE in this mode).
- No microphone: `BRAIN_AUDIO='{input=false}' live.py brain ...`. Other `BRAIN_*` overrides pass
  through, e.g. `BRAIN_BLE='{auto_connect=false}'`, `BRAIN_PORT=8001` (brain API port).
- Endpoints: `GET /live/frame?seq=N` (a frame sent to the pages, for tests), `/json/*` (stand-in WLED).

#### Layout: several controllers and strips

The real install is 4-5 columns, each one 3 m strip of 180 LEDs, normally one WLED controller per
column; some controllers host 2-4 strips (their pixel array is the strips concatenated, one UDP
frame covers all). Without `--layout` the bridge keeps the old behaviour (one controller split
into 4 equal columns, Serpentine checkbox). With `--layout` it emulates WLED's LED **output
mapping** (strip order, length, reverse), not WLED segments (realtime UDP ignores segments).

`--layout FILE|JSON` takes the brain-rs `wled:` shape (`brain-rs/docs/LEDS.md`): a YAML/JSON file
(a brain `config.yaml` works, its `wled:` section is used) or inline JSON:

```yaml
columns: 4                          # optional; default = highest column + 1
controllers:
  - {ip: "127.0.0.1", num_leds: 180}   # one strip = column 0 (column = list index)
  - {ip: "127.0.0.2", num_leds: 180}   # column 1
  - ip: "127.0.0.3"                    # two strips on one controller: columns 2 and 3
    strips:                            # consecutive in LED order, num_leds optional (sum)
      - {column: 2, leds: 180}
      - {column: 3, leds: 180, reverse: true}   # LED 0 at the top
```

```sh
simulator/live/live.py brain --wled none --layout simulator/live/layouts/four-columns.yaml
```

`live.py brain --layout` starts the bridge with the layout **and** the brain with matching
`wled.controllers` (`BRAIN_WLED` is generated from the same file). To run against a brain that is
already up, use `live.py start --brain http://127.0.0.1:8000 --wled none --layout FILE`.
`layouts/four-columns.yaml` is one simulated controller hosting four strips: no loopback aliases
needed, so it is the easy macOS setup.

- One UDP listener per controller on `<ip host>:21324` (the brain sends to each controller's ip,
  port 21324, even if the ip has `:httpport`). DRGB, DNRGB (start offsets), DRGBW and WARLS are
  decoded into the controller's global pixel array, cut into its strips, `reverse` flipped, and
  written into the strip's column. The page gets the canonical frame (columns in order, each
  bottom-first, serpentine off); leave **Serpentine** unticked. A column with no data yet, or
  whose controller's realtime timeout has passed (at the next frame from any controller), is dark.
- The page shows exactly four columns: columns >= 4 are not shown, missing ones are dark; a
  layout with more than four columns makes the bridge log a warning at start and list it in
  `layout_warnings` of `/live/status`; a
  strip shorter than the longest is padded dark at the top. All strips are 180 LEDs normally.
- macOS only has `127.0.0.1`; add aliases (`sudo ifconfig lo0 alias 127.0.0.2 up`, same for
  .3 and .4; they vanish at reboot) and use them as controller ips, with the brain's
  `BRAIN_WLED='{controllers=[{ip="127.0.0.1"},...]}'` pointing at the same ips. Linux routes all of
  `127.0.0.0/8` already. Extras ignored by brain-rs, for local testing: `bind: "host:port"` (UDP
  listen address instead of `<ip host>:21324`; for senders you control, the brain always uses
  21324) and `forward: "<host>"`.
- Real strips: only a controller with `forward: "<real WLED host>"` gets its packets forwarded
  (unchanged, to that host's 21324). `--wled` cannot be combined with `--layout`. WLED's own live
  view is not mirrored (idle/cooldown effects are not shown; the page keeps the last frame).
- HTTP: the bridge also listens on each controller's ip host (same port as the bridge) and
  answers `/json/info` with that controller's `num_leds` (the first controller with that host
  when several share one), other hosts get the total. State/effects are the shared stand-in.
  `/live/status` lists controllers (packets, streaming, strips).
- Test: `uv run simulator/live/test_layout.py` (hardware-free: mapping unit tests plus UDP ->
  `/live/frame` for four single-strip controllers and one two-strip controller with `reverse`).

#### At home (Pi or laptop)

Same machine for brain and bridge (Pi or laptop): run the brain-mode command above there with
your WLED's IP, then open `http://<that machine>:8090/` from a laptop or phone (add `--host 0.0.0.0`).

Brain already running elsewhere (e.g. the Pi's systemd service):

1. Bridge, on any machine in the LAN: `simulator/live/live.py start --host 0.0.0.0 --wled <WLED IP> --brain http://<pi>:8000`.
2. Brain: point its WLED at the bridge, without editing `config.yaml`, with the environment
   variable `BRAIN_WLED='{controllers=[{ip="<bridge host>:8090",num_leds=180}]}'`
   (systemd: `systemctl edit shadow-brain`, `Environment=...`), or set
   `wled.controllers: [{ip: "<bridge host>:8090", num_leds: 180}]`. Restart the brain.
   It sends realtime to `<bridge host>:21324`, so UDP 21324 must reach the bridge.
3. Open `http://<bridge host>:8090/`.

Back to the real WLED: remove `BRAIN_WLED` (or restore `wled.controllers` to the WLED IP) and
restart the brain; stop the bridge with `live.py stop`.

### From GitHub Pages: Connect to device

An https page can't call a plain-http device on your LAN (browsers block mixed content and
private-network requests), so the Pages build doesn't try. **Connect to device** (top bar) opens
`http://<address>:<port>/`, the simulator served by the bridge on that machine, in its sim or
brain mode. Defaults: `shadow-warrior.local`, port 8090; the last address is remembered, and
`?device=<host[:port]>` pre-fills it (deep link).

## Layout: one view

One page, one view (Yarden 5.12: the Plan, Music, Punch, Shout, Heartbeat, Game flow and All controls tabs are gone):

- **The arena** (left; on a phone on top, 28% of the screen) stays on screen: the state chips (click to
  jump), the 3D arena and the Someone-in-arena / SHOUT / Jab / Hook / Heavy bar under it.
- **The panel** (right; on a phone below the arena) has its own scroll and holds every control
  (`js/side.js`, `side.css`):
  - **Header** (sticky): the game state (OFF / STANDBY / SHOUT / FIGHT / COOLDOWN) and its time, the
    connection, a chip for layers switched off (tap: everything on), unsaved picks, the song and the
    LED preset.
  - **Stop installation** (big red button; `main.js setStopped`, cmd `installation {on}`, `engine_state.stopped`): every
    sound is cut at one output gate (`sfx.gate`, also the Shout pad voice and the calibration noise), the strip
    is sent black frames (so WLED does not fall back to its own effect), the game sits in OFF and presence, punches,
    shouts, jumps, force and music commands change nothing, until **Start**. It is kept by the engine process in
    `<profile>/installation-stopped.json` (written the moment the page changes it, handed to the page as
    `window.__swEngineStopped`; localStorage `sw-sim-stopped-v1` is only the fallback, because the live profile's
    localStorage log was corrupt and every restart dropped the writes after the corruption, a 9-minute-old Stop among them, 5.12), not in prefs or the picks, so it survives an engine restart or kill. The button flips
    at once on the page; the engine catches up. Not on a brain page.
  - **Force** Auto / STANDBY / SHOUT / FIGHT / COOL (`js/force.js`): the game stays in that state, with no
    timeout, inactivity, presence or time-up transition; punches and shouts play and draw as usual. **Auto**
    is the game running by itself (it is not a power switch). A red banner with **Back to Auto** shows while a
    state is forced, on every page. Nothing is isolated or saved. Back to Auto ends a SHOUT that nobody is
    there for (OFF, as a presence loss would). On the PC engine the force is a 6 s lease the page renews
    every 2 s, so a closed phone never leaves the game forced; another page's Back to Auto ends it for good.
  - **Music only** banner with its exit while the switch is on (see "Music section").
  - Sections that fold and remember it: **Strip** (LED columns, preset), **Controls** (presets,
    search, every switch, strength, volume and tunable, Save my picks, the punch effects gallery),
    **Shout** (loudness and calibration, shout pad, detector), **Music** (songs, player, fight
    sections, Keep / Skip, the Music only switch), **Music days** (which event day each song plays on;
    `index.html#days` opens it), **Arena status**, **Event log**, and the Sound lab
    link (a new tab, so the music keeps playing).
- The header **mini player** shows the playing song (pause, next; the title opens the Music section).
- Old URLs with `#plan`, `#music` or `?focus=music` open this view.

## Controls

| Action | Mouse / touch | Keys |
| --- | --- | --- |
| Someone enters/leaves the arena | "Someone in arena" toggle | `P` |
| Shout | hold SHOUT (a tap = 0.45 s shout) | hold `S` |
| Punch | tap/click the arena; hold to charge (30 to 100 power over 0.6 s) | `J` 25, `K` 55, `L` 90, hold `Space` to charge |
| Real microphone | "Enable mic" | |
| Shout with a synthetic voice | hold the mouse (or a finger) on the **Shout pad**; drag to change pitch and loudness | |

Hits within 1 s chain into a combo (+10% damage per hit, up to x2). Knocking the
shadow out plays the victory finale, then a tougher shadow rises for the next round (see
"Victory and rounds" below); set "knocking out the shadow ends the fight" to end the fight
after the finale instead.

Panels: the LED columns with the effect preset, a **Now playing** readout and the
**Effects** section (below); arena state, timers and energy; the shout detector meter (band level, noise
floor, floor + margin, VAD, the four feature checks, score against threshold, sustained
time); the **Controls** panel (below), whose Game tuning group has the tunables with **Export YAML**; and an event log. `time_scale` fast-forwards
the game clock so long fights and cooldowns go by quicker. The mic always runs in real time.

## Controls panel

**Punch effects gallery** (end of the Controls panel, `js/punch_fx.js` model, `js/punch_fx_ui.js` rows): every punch effect of the
LED renderer (brain-rs `presets::accent`, 48: 4 base looks and 44 accents), each with a plain description, ▶ weak / ▶ medium / ▶ strong
(power 25 / 55 / 90) and a role: base (one; flash, rise, fall), strong accent (after a punch of 75 or more; several rotate), bar-full
accent (all play on a full FIGHT bar) or off. A test plays only that effect on a scratch renderer (`BrainLeds.previewEffect`) for about
2 s, whatever the arena does, then the strip is the current state's look again. On a remote both go to the engine
(`{cmd: 'fxtest', id, power}`, `{cmd: 'fxrole', id, role}`; the engine publishes `engine_state.fx` and, in `leds`, the last accent
and bar-full accents). The roles are picks (prefs `fxBase`, `fxrole:<id>`: in the unsaved dot, Save and Revert). The sandbox-only JS
signatures (Tick spark, Band sweep...) are not in the gallery: the brain cannot draw them. Test: `test/punch_gallery_e2e.mjs` (needs a
bridge with `--wled 127.0.0.3`: it listens as the fake WLED).

One panel for every audible or visible layer, to isolate effects one at a time (code gates in
`js/controls.js`, wiring in `main.js`, `brainleds.js`, `sfx.js`):

- **Presets** at the top: *Everything* (default, today's behaviour), *Reactions only* (shout and
  punch sounds and lights), *Music dance only* (fight music, beat dance, drum hits), *Silent lights*,
  *Sound only* (lights keep only idle glow, cooldown fire, SHOUT bar and FIGHT look). *Custom* shows
  after a manual change; **Reset to everything** goes back. **Reset volumes** restores the 100 % levels.
- **Groups** (collapsible): Reactions, Shout meter, Music, Ambience, Game flow, Base LED looks, Input, Game tuning.
- **Shout meter** (the SHOUT LEDs): *Points bar (and FIGHT look)*, the
  `light.background` switch with *Brightness* (its strength) and **▶ Full bar moment** (the SHOUT renderer at a full
  bar for 3 s: the white flash); *Voice level on the LEDs*, the `light.meter` switch with *Height* (its strength),
  *Prominence over the points bar* (brain `led.shout_meter_shout_scale`, 0.4, set live in the wasm renderer),
  *Points bar fill brightness* (`led.shout_fill_boost`) *Low flame above the bar* (`led.shout_low_flame`) the three fill-life layers (`led.shout_alive`, `led.shout_sparks`, `led.shout_charge`, 0-1) and the three build-up sliders (*Build-up flicker* `led.shout_flicker` 0-1, *Flicker direction* `led.shout_flicker_dir` 1 / -1 / 0, *Electricity* `led.shout_electric` 0-1; wasm `set_shout_elec`), then *Sensitivity: starts at / full at* (`audio.shout_meter_shout_lo_db` / `_hi_db`) and *Fall speed*
  (`audio.shout_meter_release_ms`). These are brain tunables: the My picks change list names them as in
  config.yaml (`led.…`, `audio.…`, `arena.…`; simulator-only keys stay bare).
  Each toggleable group has a master switch and **Solo** (only this group on; again = Everything).
  Every item has its own switch, a one-line description, tag chips and its existing slider (volume,
  punch strength, beat style).
- **Strength and ▶ on every light** (and the heartbeat): each light item has a *Strength* slider, 0-200 %, default
  100 % = today's output exactly, 0 % = that layer absent, 200 % = brighter (capped at full). It scales the input of
  the brain renderer's shout flash, voice level and punch light, what the beat dance and drum hits add on top of
  the frame, the whole frame of the SHOUT bar / FIGHT look (the wasm frame also holds the shout and punch light),
  and the idle glow, cooldown fire, fight-start flash and victory finale (sandbox) brightness. **▶** plays that
  layer once on the LED columns (and so the real strip), ignoring its on/off switch but not its strength; the beat
  and drum previews use a made-up 120 bpm track. Sound items have volume and ▶ (music plays 8 s, wind 5 s).
  Strengths are kept in this browser; in brain mode (`?brain`) the light sliders and ▶ are disabled.
  The *Music only* mode draws its own LEDs and ignores the strengths.
- **Heartbeat** (the brain plays the FIGHT one too: a synthesized lub-dub, `sound.heartbeat`, brain-rs/src/services/heartbeat.rs; it has no warming heartbeat): two switches on one *Heartbeat* channel. *Heartbeat before the fight
  times out* (default on): in FIGHT, when the no-punch countdown drops below `fight_inactivity_warn_sec` (5 s), a 1 beat/s
  heartbeat starts at 50 % and fades to silence as the fight ends; a punch stops it. *Heartbeat while warming up*
  (default off): the WARMING one that grows with the shout bar. Only a sound exists (the LEDs have no heartbeat, their pulses are the FIGHT red throb
  and the idle breathing). Ambience has its volume and a separate *Beat strength* (scales the thump before the
  heartbeat's saturation, so it also softens the character; 0 % = no heartbeat).
- **Search** filters by name, description and tag as you type; clicking a tag chip filters by it.
- Switches are remembered in this browser (`localStorage`; the page works without it).
- Lights off means off on the real strip too: the strip mirrors the LED columns after the gates.
  "SHOUT bar and FIGHT look" off shows that look only for ~2.5 s after a shout or punch, because the
  brain renderer draws it and the reactions in one frame. In brain mode (`?brain`) the brain draws the
  LEDs, so light switches are disabled; sound switches still work and Game tuning is hidden.
- **Game tuning** starts with *SHOUT bar drain* (`energy_decay_per_sec`: how fast the SHOUT
  bar empties after you stop shouting) with a live "full bar empties in N s" readout (default 1000 / 200 =
  5 s, after the `shout_drain_grace_sec` 0.7 s of silence; nothing drains while shouting). The scoring tunables are the brain's `arena:` keys with the same names, units and defaults
  (`shout_bar_size`, `fight_bar_size`, `energy_decay_per_sec`, `shout_points_per_sec`, `shout_strong_ref_db`,
  `shout_strong_full_db`, `shout_strong_max_mult`, `punch_points`, `punch_strong_max_mult`,
  `punch_ref_power`); **Export YAML** writes them under `arena:` for `brain-rs/config.yaml`. Defaults:
  about 10 s of continuous shouting at or below 30 dB over the floor, 6.7 s at 47.5 dB or 5 s at 65 dB fill the SHOUT bar
  (there is no drain while shouting).
- **Shout demo** (Shout meter group and the Shout pad): three one-tap buttons (just counts / average, fills in ~10 s /
  strong, max points) play a ~3 s shout through the engine at a target dB and show the measured dB, pts/s and seconds
  to fill. The microphone (detector) reading is what counts, so the speaker volume matters. The Arena screen has a
  *Shout loudness* slider (dB over the floor) beside SHOUT with a fill-rate readout; it works from a remote through the
  The SHOUT button itself: press and hold, then drag up/down (20-70 dB over 200 px, up = louder) to set the loudness live (`js/shout_drag.js`). While held, the sustained synth shout (one steady voice for the whole hold, no restarts; a recorded voice only when the Shout pad's *Recorded voices* tab picked one) plays at that many dB above the background through the Shout pad machinery (on the PC engine's speakers from a remote, via `pad` cmds) and the detector feeds the game continuously for the whole hold; a floating readout shows `NN dB above background · fills in X s · measured M dB`. The slider follows the drag. A click or a press under 300 ms without a drag is the plain shout at the slider's level. A hold is cut after 60 s, on window blur / tab hidden, and the engine stops a remote's voice when its updates stop. Test: `test/shout_drag_e2e.mjs`.
  engine. The strip filling is the energy meter (no separate gauge). Sensor off, or a jump to Idle/Suspended, makes the
  arena absent at once and clears the presence fusion.

Tests: `node test/controls.mjs` (presets, search, persistence), `test/controls_e2e.mjs` (headless
browser: gates reach the strip frame, screenshots).

- **Calibrate loudness** (Arena next to the Shout loudness slider, and the Shout tab; `js/spl_cal.js`, `js/spl_cal_ui.js`): the dB the game gets is digital and always exact, but what you hear depends on the computer volume and headphones. The panel plays a steady pink-noise reference (-30 dBFS RMS, looped) while you turn the volume until a phone SPL app (A-weighted) reads the target (default 70 dBA), then stores reference level <-> dBA plus the device name in the page's local prefs (`sw-sim-splcal-v1`). On a remote the sound comes from the PC engine, so the panel says "the PC engine speakers", the reference plays there (keep-alive every second; the engine stops it after 3 s of silence) and the calibration is stored in the engine page's own prefs too (published as `engine_state.spl`). Mapping: a shout N dB above the background plays at `cal_room_floor_dba` (tunable, default 45 dBA, an event hall near the mic) + N dBA at the listener, capped at 95 dBA (readout says "capped at the safe maximum"; "limited by the volume" when the clip's peak would pass full scale). The clip gain comes from the calibration and the clip's own A-weighted RMS, measured once per clip (synth voice: measured per tone/pitch). Only the speaker gain node changes; the detector path is untouched. Applies to the SHOUT drag button, the Shout pad and the demos; uncalibrated, the Speaker volume slider rules as before and the drag readout says "uncalibrated". Real numbers depend on the station's mic distance and the hall's noise: the event-day check against the real mic is the final truth. Tests: `test/spl_cal.mjs` (gain math, cap, persistence, remote -> engine, fake audio), `test/spl_cal_e2e.mjs` (panel, A-weighted level captured from the speaker node, detector path, cap, remote and engine page).

## Shout pad

A synthetic voice you play with the mouse. You hear it through the speakers, and the same signal goes
through the real front-end (the path the mic uses) into the shout detector, so the meter, the game and
the LEDs react as they would to a real shout. Use it to see what the detector measures; the plan is to
map real shouts (dB and pitch) to the same pad values later.

- **Pad**: hold to shout, release to stop. Left to right is pitch (f0), bottom to top is loudness.
  Dragging while held changes both live. The shout lasts as long as you hold. Touch works too.
  - f0 = 80 Hz * (700 / 80)^x, with x from 0 (left) to 1 (right): log scale, 80 to 700 Hz.
  - level = -60 + 48 * y dBFS, with y from 0 (bottom) to 1 (top): -60 to -12 dBFS. This is the RMS of the
    sustained voice, before the speaker volume and the detector offset.
- **Readout**: *detector hears* is the level the shout detector measures, in dB above the room's noise
  floor (the front-end's `db_above_floor`, the loudest frame of the last ~100 ms). It is the scale of the game's
  thresholds: a frame counts as a shout from `shout_margin_db` (sim default 30) above the floor when it also
  passes the voice checks, and the SHOUT light meter runs from `audio.shout_meter_shout_lo_db` (13) to `_hi_db`
  (50). The tag next to it is the detector's per-frame state: *counts as a shout*, *below the shout margin*,
  *no voice (VAD)* or *not shout-like*. *Pad out* is the pad's own output level (dBFS). The help text under
  the readout says the same with the live tunable values.
- **Remote mode** (a PC engine is connected, `simulator/live/README.md`): the pad plays nothing on this page.
  While held it streams its position to the engine (`cmd: 'pad'`, ~25 per second), the engine plays the synth
  or the chosen recorded clip to the PC speakers through its own detector tap, and the readout shows the
  engine's detector (`engine_state.pad`). Release stops it; the engine also stops it when updates stop for
  0.5 s. The speaker volume and detector offset sliders are the engine page's own (not sent from a remote).
- **Tone**: AH, HA (breathy attack), EE (bright) or GROWL (rough, low).
- **Source**: *Synth* (the voice above) or a **recorded voice** class: *Shout*, *Speech*, *Crowd* or *Cheer*
  from the voice bank (real recordings, `sounds/voice-bank/`). Pick one clip or "cycle through all" (each press
  plays the next). While held the clip loops through the speakers and the same detector path; the pad's Y axis
  is the playback level (same -60 to -12 dBFS scale, clips are normalised to -20 dBFS RMS; the gain is capped
  at the clip's full scale) and X is unused: pitch-shifting a recording also moves its formants and speed, so it
  would stop being a real voice. The record names the clip (`shout:shout_ahhh`) instead of f0 and tone. The
  choice is remembered. If the clips are missing the picker says so: run `sounds/voice-bank/fetch.sh` (curl,
  ffmpeg) and serve the repo root. In brain mode a recording is only played (nothing is POSTed): the brain
  hears it with its own mic, which tests the real speaker-to-mic path at a quiet volume.
- **Speaker volume** only changes what you hear. **Detector level offset** (default 0 dB) only scales
  the signal into the detector, to line it up with a real mic later. The detector also hears a quiet
  room bed (-62 dBFS) and its noise floor starts there.
- While the pad is in use it feeds the detector instead of the real mic (the mic is ignored, then
  restored); the pad releases the detector a few seconds after the last shout.
- **After each shout** the event log gets one line: pad f0, tone, level, held time and what the detector
  reported (`ShoutDetected` count, intensity, duration, level, dB above floor), or "not detected" with the
  reason. The last 10 shouts are in the table; **Copy as JSON** copies them as the calibration record
  (also the peak dB above floor and the top score).
- A very low pitch loses most of its energy below the front-end's 250 Hz high-pass, and the front-end's
  pitch tracker stops at 500 Hz, so the detector may reject such shouts: that is a real result, not a bug.
- **Brain mode** (`?brain=1`): the brain listens with its own mic, so the pad only plays the sound and
  sends `POST /api/arena/shout` every 350 ms while held. The intensity is approximate, mirroring
  `shout_detector.rs`: above = level - (-50 dB, an assumed background); strength = min((above - margin) / 10 + 1, 2);
  intensity = clamp(strength / 2, 0.25, 1), with the margin from the brain's tunables (default 15 dB).
  Nothing is sent if above < margin or f0 is outside 150 to 700 Hz. These shouts are labelled
  approximate in the table.
- **How far to trust it** (`brain-rs/docs/VOICE_BANK.md`, the synth and the bank replayed through the real
  brain): at 200-350 Hz with AH, HA or EE the brain and the sim agree on every shout and fire the same number of
  `ShoutDetected`, so level, margin, duration and fill/drain can be tuned here. Above ~400 Hz the brain's neural
  VAD drops a steady tone after ~0.4 s while the sim's VAD proxy does not (the record says so); GROWL fails both.
  With recordings the sim's VAD proxy passes screams, applause and crowds that the brain's VAD rejects, so for
  "does this count as voice" trust the brain. The sim's default tunables are not the brain's config.yaml values
  (margin 15 vs 30 dB, ...): load the brain's values in Game tuning first.

Code: `js/shout_voice.js` (the sample generator, pure, also used by `test/shout_pad.mjs`),
`js/shout-voice-worklet.js` (AudioWorklet host), `js/shout_pad.js` (mappings and records, pure),
`js/shout_pad_ui.js` (UI), `js/shout_pad_bank.js` (recorded voices picker and player), `js/voice_bank.js`
(manifest and loader, pure), `FeatureSource.startNode/stopNode`. Tests: `node simulator/web/test/shout_pad.mjs`,
`node simulator/web/test/voice_bank.mjs` (loader with missing files, records, offline tools),
`test/voice_bank_e2e.mjs` (headless picker; clips answered by the test, so no download needed).
Offline replay against the brain (`tools/shout_grid.mjs`, `tools/bank_scene.mjs`, `tools/js_replay.mjs`,
`tools/compare_replay.mjs`): `brain-rs/docs/SOUND.md`, "Voice bank".

## LED columns: the brain's renderer

By default the SHOUT (WARMING) and FIGHT columns are drawn by the brain's own LED code: the
`brain-rs/led` crate (`shadow-warrior-led`) compiled to WebAssembly in `js/led-wasm/` and driven by
`js/brainleds.js` (ADR `docs/architecture/decisions/0005`). For the same inputs a sim frame is the
brain's frame, byte for byte (`test/led_parity.mjs`). The build is committed, so the page still
needs no build step. After a change under `brain-rs/led/` or `brain-rs/led-wasm/`, run `just wasm`
in `brain-rs/` and commit `js/led-wasm/`; CI fails on a stale build.
The SHOUT look is the lab's port: `test/shout_fx_parity.mjs test/fixtures/yarden_lab_shout_6_12.json` (per phase, his saved values),
`test/shout_cap_parity.mjs` (the white head that flies with the shout's loudness, frame by frame against `lab/effects/shout.js`)
and `test/shout_cap_e2e.mjs` (the page: 30 dB shout lifts it ~6 LEDs, 65 dB ~18; needs `python3 -m http.server`). `brainleds.js`
passes each meter frame's `db_above_floor` (0 with the meter gate off) and the `shout_strong_*` numbers to the renderer
(`shout_level(level, db)`, `set_shout_scoring`): the multiplier behind the lift is the one the bar's points use.

- **Layout**: the brain's 5 columns of 180 LEDs (its tests and filmstrips; the arena has 4-5).
  `bag_distance` comes from that layout, so punches reach the middle column first.
- **Presets**: the brain's rules. A random preset when SHOUT starts and when FIGHT starts, never
  the one that ran last in that mode, and a cut to another one when the FIGHT bar fills. The menu
  above the columns, and the same one in **All controls > LED effect preset**, pins one preset (or the
  classic look) to study it, like the dashboard's force: it cuts in on the next frame and holds through
  new SHOUT / FIGHT starts and full FIGHT bars until you pick **Random** again. **Next preset** moves a
  pin to the next preset in the list (random: a cut, as a full FIGHT bar does). A **Strip now** line
  under each picker says what the strip shows and whether it is pinned (`js/preset_select.js`). On a
  remote (phone, Mac) the pickers are the PC engine's: a pick is the engine command
  `{cmd: 'preset', pin}` (or `next: true`), the engine keeps the pin in its profile and reports
  `engine_state.leds` (`pin`, `preset`, `mode`, `state`, `moment`, `moments`), which the pickers show.
  **Fight look** (a select beside Next preset, `#fightLook`; Yarden 9.12): a second pin that applies to the FIGHT
  (punch) stage only, e.g. `neon_dojo` for the punches while WARMING / SHOUT / IDLE / COOLDOWN and the finale keep the
  global pin or the random pick. It is set at the next FIGHT entry (never cutting a running fight; clearing it does not cut
  one either) and reported as `engine_state.leds.fightPin`. Since 10.12 it is a pick ("the punch stage Neon dojo: let's save
  it"): `prefs.fightLook` (code default `''` = none; picks.json: `neon_dojo`), read at start, kept in the engine profile,
  shown as unsaved when changed, written by "Save my picks" and exported to the brain's `led.fight_look` (picks.py). The picker, the idle look (`lastShown`) and the cooldown colour all go on as if it were not set (`fightBase`), so
  every frame outside FIGHT is byte-identical with and without it. Messages to the engine (websocket
  `ws://127.0.0.1:8091/live/ws?proto=2`): set `{"type":"cmd","cmd":"preset","fight":"neon_dojo"}`, clear
  `{"type":"cmd","cmd":"preset","fight":""}` (`null` too); it can ride along with `pin` in one message.
  Tests: `test/engine_preset.mjs` (engine + remote, incl. the fight look), `test/fight_look_picks_e2e.mjs` (the pick: load,
  unsaved, save to picks.json and config.yaml, revert, restart), `test/preset_moments.mjs` (frames per preset),
  `test/fight_pin.mjs` (frame level: unset / cleared = byte-identical to 1c2bb39, set = only FIGHT differs, with random and
  global pins, preset moments on and the ember cooldown).
- **Preset moments** (All controls > LED effect preset > **Preset idle, fight start and victory**,
  `leds.moments`, off by default): the preset's own idle look in IDLE / SUSPENDED, its fight start when
  FIGHT begins and its victory finale after a knock-out, from the led crate's `MomentRenderer`
  (brain-rs/docs/LEDS.md "Preset moments"). The idle look is the pinned preset (random: the last one
  shown). Off, those states keep the idle glow and cooldown fire. The brain itself has no such moments.
- **Inputs**, as the brain's realtime loop gets them: the SHOUT bar (the sim's energy) in SHOUT, the
  FIGHT bar in FIGHT, `ShoutDetected` intensity, the live shout meter (`services/shout_meter.rs`,
  ported, fed by the sim's front-end frames) and `PunchScored` intensity. Both bars and the points
  come from the sim's arena (`js/scoring.js`, live tunables); `FightBarFull` plays the explosion (5.12; it no longer cuts the preset). The
  `arena.*` entries of `BRAIN_DEFAULTS` are only a cross-check: the brain checks them against its
  config defaults (`architecture_tests::sim_led_defaults_match_the_brain`) and `test/scoring.mjs`
  checks the tunable defaults against them and against `config.yaml`.
- **Heavy signatures**: the tunable **Heavy punch signatures** (section "LED look", key
  `heavy_signatures`, off by default) is the brain's `led.heavy_signatures`. On, the wasm renderer draws
  the brain's port of the six heavy signatures (THUNDER, GOLD RUSH, SHATTER, STROBE, SPLIT, SUPERNOVA)
  for every heavy punch, in every preset and in the classic look (brain-rs/docs/LEDS.md "Heavy
  signatures"); `test/led_parity.mjs` checks those frames against the brain too. It is frozen off on
  the brain until after the 9 Dec 2026 event.
- **OFF / STANDBY / COOLDOWN** show what the brain asks WLED for, approximated in JS:
  OFF dark (the fault light is not simulated), STANDBY the dim ember breathing to black (Solid
  ember x Fade, brightness 40, gamma 1.8), COOLDOWN Fire 2012 / Lava / speed 150.
- **Brightness cap**: the brain limits each strip's *preset* frame to a mean channel level of 0.72;
  the live shout meter is screened on top afterwards, and the classic looks (empty preset list)
  have no cap, so a full classic bar flashes white. The design sandbox's `FRAME_CAP` 0.72 is
  the mean over all four columns together. Where they differ the brain wins: the default mode is
  the brain's cap.
- **Not shown in default mode**: named punch signatures on the arena and in the sound (the brain's
  LEDs pick their own effect), the fight-start burst, the victory finale and the 10 s warning on
  the LEDs. The **Punch lights** and **Varied effects** mixer rows only affect the design sandbox.
- Brain mode (`live.py brain`) is unchanged: the page shows the frames the running brain sends.

### Design sandbox (not in brain)

The switch under the LED columns (off by default) brings back the sim's own JavaScript looks on
four columns: the preset menu (`js/presets.js`, `js/hitfx.js`, `js/wled.js`), stage mixing,
previews and fine-tuning. None of it runs on the strip. Candidates to port to the brain (or to
delete; that is a product call):

- the **Sim proposal** preset: violet idle, the 4-stage energy bar with sparks and arcs, the fire
  fight with shockwaves from the bag and the white classic flash (its six heavy signatures,
  THUNDER, GOLD RUSH, SHATTER, STROBE, SPLIT and SUPERNOVA, are in the brain now, behind
  `led.heavy_signatures`: see "LED columns" above; the JS versions here stay for comparison);
- **idle / attract looks** per preset (the brain's STANDBY is a WLED effect);
- the **fight-start "open"** effect (columns suck in, then explode into the fight);
- the **victory finale** on the LEDs (crimson flood and shatter, the winner's colours, afterglow);
- the **heavy signature variety** and hit direction of the JS presets;
- **per-stage tunables**: Speed, Size, Intensity and Colour shift, and mixing stages from
  different presets;
- the **10 s red warning** at the top of the columns at the end of a FIGHT;
- the JS copies of the five brain presets (Neon dojo, Storm, Retro arcade, Ice / ghost,
  Inferno): the brain's ports are what the default mode shows. These copies can drift.
- the old **brain-rs effects** preset (Breathe/Ocean, Rainbow, the red pulse): superseded.

## How it maps to brain-rs

| Sim file | brain-rs source | Fidelity |
| --- | --- | --- |
| `js/state_machine.js` | `src/core/state_machine.rs` | Faithful: states, allowed transitions, hook order |
| `js/arena_manager.js` | `src/services/arena_manager.rs` | Scoring faithful: shout points per shout-second to the SHOUT bar in WARMING (= SHOUT), `EnergyFull` -> FIGHT, 100 ms decay tick, FIGHT bar from punches (`PunchScored`) and shouts with `FightBarFull { n }`, shouts count as fight activity, bars reset on every state change. 1 s fight monitor with `num_seconds()` truncation, cooldown sleep task. **State flow is the older one** (SUSPENDED/IDLE/WARMING, presence handling, no OFF/STANDBY, no song-end) |
| `js/scoring.js` | `src/services/scoring.rs` | **Port** of the scoring math and `Bars` (JS doubles vs f32). `test/scoring.mjs` runs the brain's scoring and arena unit-test cases against it |
| `js/audio_frontend.js` | `src/services/audio_frontend.rs` | Faithful: 4th-order band-pass 250 Hz-4 kHz, linear resampler to 16 kHz, 256-sample frames, asymmetric noise floor, FFT centroid/tilt/flatness, autocorrelation pitch. **VAD is a proxy** (see below) |
| `js/shout_detector.js` | `src/services/shout_detector.rs` | Faithful: VAD gate with hangover, margin (+ playback margin), 4 feature checks, score, gap tolerance, min duration, intensity |
| `js/presence.js` | `src/services/presence.rs` | Faithful: `MicSource`, `PunchSource`, `PresenceFusion` (leaky accumulator, enter threshold, leave timeout, force) |
| `js/led-wasm/` | `brain-rs/led` (via `brain-rs/led-wasm`) | **Identical**: the brain's renderer as WebAssembly, byte for byte (`test/led_parity.mjs`) |
| `js/brainleds.js` | `wled_manager::Scene`, `led::presets::PresetSelector`, `services/shout_meter.rs` | Faithful: the inputs the realtime loop feeds the renderer (bars and punch pulse from the arena's scoring), the preset rules (the crate's `PresetPicker`), the shout meter |
| `js/wled.js` | `config.yaml wled.effects` | Default mode: OFF / STANDBY / COOLDOWN as the brain asks WLED for them (approximated). Design sandbox: the sim-only looks, including the superseded "brain-rs" approximations (Breathe/Ocean, Rainbow, the red fight pulse) |
| `js/config.js` | `config.yaml`, `src/config.rs` defaults | Faithful defaults; export uses config.yaml key names and sections |
| `js/scene.js`, `js/sfx.js`, `js/hitfx.js`, `js/presets.js`, `js/feature_source.js`, `js/main.js` | - | Simulator only |

Music: as in `main.rs`, `FightStarted` starts music and sets `playback_active` (which
raises the shout and presence margins), and `SessionEnded` stops it. The sim plays a
synthesised drum loop in its place.

### Proposals (not in brain-rs)

- **Presence toggle**: a simulated presence sensor that adds 1 evidence-second per
  second (source `sim_sensor`, default weight). Mic and punches also count, as in
  brain-rs. After switching it off, the normal `leave_timeout_sec` applies. Force
  absent/present call `PresenceFusion::force` (the API override).
- **VAD proxy**: earshot is a neural VAD that can't run in the browser. The sim uses
  `vadProxy()` (pitch confidence x level above floor x low flatness). Expect a
  different VAD gate than on the Pi.
- **Opponent**: health, damage (`power x damage_per_power x combo`), KO and respawn.
  Punches are power 0-100 events, without the IMU path.
- **Sim proposal LED effects**: IDLE violet breathing with a rolling wave; WARMING an
  energy bar in four stages (0-25 % calm deep-blue bar with a breathing glow above it,
  25-50 % violet with sparks rising past the fill line, 50-75 % magenta-red with a
  crackling fill line and a band chasing round the columns, 75-100 % red to orange to a
  near-white top with flicker, strobe hints and lightning arcs between columns), each
  shout a kick up the bar sized by its intensity; FIGHT fire that grows with punching
  (candle when idle) and a red warning in the last 10 s; COOLDOWN embers that cool to
  calm blue. Every proposal frame is capped at a mean LED level of 0.72 (`FRAME_CAP`),
  so the real strip never gets a white wall.
- **Punch signatures** (`js/hitfx.js`): each punch gets a named effect for its tier,
  never the same one twice in a row, shared by the LEDs, the arena and the sound.
  Jabs (< 45): a small spark, flick or twin dot in a rotating colour on one column.
  Hooks (45-74): a band sweeping across the columns in the hook's direction, a coloured
  ring, or a two-beat pop. Heavies (75+): THUNDER (blue-violet bolts), GOLD RUSH (spark
  fountain), SHATTER (crimson flash breaking into falling shards), STROBE (colour pops),
  SPLIT (green fronts from the inner columns outward), SUPERNOVA (blackout beat, then a
  rainbow-fringed explosion), each with a hit-stop, rings, tint and its own sound layer.
  Deep in a combo the big ones come more often and leave their colour on the column tops.
  Tunables `hit_fx_variety` (0 = the old white flash) and `hit_fx_intensity`.
- **Shouts in FIGHT**: visual only (brain-rs ignores them): a teal sound-wave ring on
  the columns and on screen. Teal is kept out of the punch colours.
- **Effect presets** (`js/presets.js`, the dropdown above the LED columns): a preset gives every
  stage its look. Stages: idle/attract, WARMING bar (4 stages), fight start, FIGHT ambient
  (grows with rage), jab, hook and heavy hits, the FIGHT shout ripple and the victory. Presets:
  - *brain-rs effects*: what brain-rs used to ask WLED for (Breathe/Ocean, Rainbow, the red realtime
    pulse; superseded, see LEDS.md); no fight-start, hit, shout or victory effects, as on the device.
  - *Sim proposal effects*: the original proposal (violet idle, 4-stage bar, fire, the six heavy
    signatures) plus its victory.
  - *Inferno*: lava-lamp idle, a heat gauge that gets embers, flames over the line and a white-hot
    shimmer, lava that rises with rage; hits ERUPTION, MELTDOWN, FIRESTORM.
  - *Ice / ghost*: ghost wisps and frost twinkle, a jagged frost line that crawls up with crystal
    spikes, ice that shatters at the fight start; hits AVALANCHE, GLACIER, SPECTRE.
  - *Storm*: distant sheet lightning, a bar of churning cloud with bolts at the line, a dark sky
    with flashes that grows with rage (no rain, Yarden 5.12); hits LIGHTNING,
    THUNDERCLAP, HAIL.
  - *Neon dojo*: thin neon outlines on black, a tick-marked meter with chasers, more and faster
    chasers with rage; hits KATANA, OVERDRIVE, NEON BURST.
  - *Retro arcade*: chunky blocks (about 15 strip LEDs each) with gaps, a power-up meter whose colour
    steps green to red per stage with a level-up blink, equalizer bars; hits K.O. FLASH, PIXEL
    BLAST, FIREBALL.

  Under **Effects: mix stages, preview, fine-tune** each stage can take its preset from another one
  (e.g. WARMING from Inferno, hits from Storm), has **preview** buttons (each WARMING stage, every
  jab/hook/heavy kind, opening, ambient, shout ripple, victory) that fire the effect on the LEDs at
  once whatever the arena is doing, and a **Fine-tune** block: Speed, Size, Intensity and Colour
  shift per stage, with **More…** for details. Choices persist in localStorage
  (`sw-sim-effects-v1`, only overrides and changed values). **Now playing** under the columns names
  every effect on the LEDs (stage, preset, effect, power/hue/escalation, time left) and the frame
  level; **Last 8 effects** lists what fired. Every frame stays under the 0.72 cap, and punch
  colours never use teal/aqua (150-200 deg), also after a colour shift: that hue is for shouts.
- **Screen overlays** (Effects section, default *Minimal*): the LED columns are the main show, so
  the arena draws no rings, bolts, colour washes or blackouts over the bag and the columns. A shout
  in FIGHT shows as a teal pulse on the sound strip along the bottom edge (which also shows the mic
  level); heavy names sit on the floor under the bag, banners on the floor below the columns.
  *Full* brings back the rings and washes of the punch signatures.
- **Victory and rounds**: a knock-out plays a 6.5 s finale on one clock (`VICTORY` in `hitfx.js`).
  LEDs: the shadow's crimson floods the columns and shatters into falling shards, the winner's
  colours erupt from the floor and build to a climax at 2.4 s, then a calm golden afterglow fades
  out. Arena: the shadow crumbles into embers, SHADOW DEFEATED above the columns and the round's
  stats (time, punches, max combo, hardest hit) on the floor (one line above the title on phones).
  Sound: a synthesised shatter, a climbing arpeggio into a big major chord with timpani, cymbal
  and cheer, then chimes (peak about -4 dBFS). The fight clock pauses during the finale. Then a
  new shadow rises for round 2, 3, ... with `round_hp_growth` more health each round (default 0.3:
  900, 1170, 1521 HP) and, from round 2, heals `round_regen_per_sec` x (round - 1) HP/s whenever no
  punch landed for 1 s (default 4). The HP bar shows the round.
- **Fight start**: the full bar opens the arena: the columns suck in, then explode into
  the fire 0.35 s later, with a screen ring and a synthesised riser, sub boom, gong, war
  drums and crowd swell on the same beat.
- **Fight-start sound and the SHOUT end sequence** (Yarden 6.12: the explosion was heard ~4 s after the strip showed
  it): with the lab SHOUT look the full bar plays the end sequence (blackouts, fireball, mushroom, fireworks, ~2.9 s since 8.12 (2.865 s: fireball 0.225 -> 0.37 s = one blink beat, same shape; fireball start and sound cue unchanged): fireworks 2.5 -> 1.25 s, same particles on a compressed clock, faded out at the end; ~4.0 s after 7.12, 4.7 s before)
  before FIGHT. The moment the renderer starts it (`LedRenderer::shout_end_age`), main.js schedules the fight-start sound
  (header picker, default *Explosion* `blast`) on the AudioContext clock (`ctx.getOutputTimestamp`) so its hit lands on
  the fireball's first frame: the renderer's own `shout_fire_sec` (the blackouts' length) minus the sound's hit offset
  (`sfx.openHitSec`: 0 for `blast` and the bells, `ARENA_HIT` 0.35 s for the original arena opening). FIGHT entry then
  plays it no second time. Leaving SHOUT before the hit (reset, presence gone, Stop) silences the cued sound; a jump
  straight to FIGHT, a look without an end sequence (older look, `blast` 0) and brain mode play it at FIGHT entry as
  before. The blast's hit buffer is rendered when the AudioContext is made, so the first explosion after an engine start
  is not late. The engine journal logs per run id: `SHOUT end sequence started ... fireball in N ms; explosion sound
  'blast' heard in N ms (output latency N ms, ...)`, `fireball on the strip N ms into the end sequence (N ms after the
  explosion's hit is heard)` and what FIGHT entry did. A cue that could not play at the full bar (sound off then) plays at
  FIGHT entry. At FIGHT entry the strip still flashes the fight-start burst (Controls `light.fightstart`) after the
  fireworks. Test: `test/shout_blast_sound_e2e.mjs` (hit within 100 ms of the first fireball frame sent to the bridge,
  first and second explosion, once per bar-full, cut-short cases).
  **Light delay on the real strip** (tunable `light_delay_ms`, Controls, Simulator only, default 40 ms, 0..300, 8.12): on the real
  strip the explosion's sound was heard before the red light, because the hit was scheduled on the *drawn* fireball frame and the
  light needs time to reach the LEDs. Measured (headless engine, scratch bridge, local UDP sink, 17 bar-fulls): the fireball's first
  UDP packet leaves the bridge a median 30 ms after the moment the hit is scheduled for (hit minus packet: min -53 / max -9 ms, n=17; render frame to packet: min 5 / median 21.5 / max 41; the bridge itself about
  1 ms, the rest is the page's 35 fps strip sampler folding the frame into the next send plus the render quantisation); WLED's own
  packet-to-pixel time and Wi-Fi are an estimate of ~10 ms (WLED `udp.cpp` calls `strip.show()` as the DNRGB packet arrives; 180 LEDs
  clock out in ~5 ms). main.js adds the delay to the cue's hit time (`openCueFrame`); the sound's own hit has no audible lead-in (its
  first sample above -30 dB comes 10 ms after the nominal hit). Only frame-cued sounds use it (this one); punch sounds and the
  FIGHT-entry sound play when they happen. The `SHOUT end sequence started` log line shows the delay applied. 0 = the old timing.
  Test: `test/shout_blast_light_delay_e2e.mjs` (hit minus the first fireball UDP packet at a local sink = delay - path).

### brain-rs bugs found while porting (sim fixes are on by default)

Turn off the matching toggles under "brain-rs fidelity" to reproduce brain-rs as written.

1. *(fixed in brain-rs: FIGHT entry resets the activity clock)* **Fight ends within ~1 s (inactivity)**: `last_activity_at` is set only at construction
   and on punches (`arena_manager.rs:55`, `:224`). It is not reset on entering FIGHT
   (`on_enter` Fight, `arena_manager.rs:472-480`). If no punch landed in the last 30 s
   before the fight, the 1 s monitor (`:288-302`) ends the fight right away with
   `InactivityTimeout`. Fix toggle: "reset inactivity timer when FIGHT starts".
2. **WARMING is unreachable after the first presence loss**: `PresenceDetected` fires only
   when the fused state changes (`presence.rs:127-172`). `handle_presence` (`arena_manager.rs:180-188`)
   goes SUSPENDED→IDLE on one event and needs a second `true` event for IDLE→WARMING. That
   second event never arrives while the player stays. A player still present after
   COOLDOWN→IDLE is also stuck. Once a player leaves (→SUSPENDED), every later player
   reaches only IDLE. Fix toggle: "re-arm WARMING when presence persists".
3. *(fixed in brain-rs: ids read from the controller and pinned by tests to WLED 0.15.4; cooldown is "Fire 2012"/"Lava")* **The cooldown "fire" effect is the wrong effect**: WLED has no effect named "fire" ("Fire 2012"
   is id 66), so `resolve_effect_id` falls back to the static table, where `"fire" => 16`
   is "Saw" (`wled_manager/protocol.rs:20`). The same table has `"rainbow" => 8`
   (Colorloop, not Rainbow 9), `"scan" => 5` and `"twinkle" => 15`, and duplicates in
   `add_controller` (`wled_manager.rs:181-184`). The static palette ids
   (`protocol.rs:25-36`) don't match WLED's list either (Ocean is 9, Lava 8,
   Rainbow 11). The sim renders the intended fire/lava effect.
4. **Unreachable pitch range**: `pitch_autocorr` searches only 70-500 Hz
   (`audio_frontend.rs:303-304`), so `shout_f0_max_hz: 700` above 500 has no
   effect. High shouts (500-700 Hz, common for screaming) may count as unvoiced or as
   their sub-harmonic.
5. *(energy bar fixed: WARMING is now UDP realtime, `led::scenes::warming`, driven by energy and shout events; the missing timeout remains)* **WARMING has no timeout or feedback**: the config uses HTTP `rainbow` for WARMING
   (`config.yaml wled.effects.warming`), so the "energy bar" from AGENTS.md is never
   shown. `generate_warming_frame` (`wled_manager.rs:458`) says "speeds up with energy"
   but ignores energy and runs only in realtime mode. WARMING also has no timeout: it
   lasts until presence is lost.
6. **Music may keep playing**: music stops only on `SessionEnded` (COOLDOWN entry,
   `main.rs:234`). A fight that ends via FIGHT→SUSPENDED/IDLE leaves it playing and
   `playback_active` raised.
7. Known and not replicated: punch detection counting gravity, and the WARLS UDP frame
   format (`generate_*_frame` omit the per-LED index; protocol 1 is limited to 255 LEDs).
8. *(fixed: a key an effect leaves out no longer inherits the default's; `Config::default` idle is now Fade/ember too)* **IDLE runs on the Ocean palette** (found in brain mode): `config.yaml` sets `wled.effects.idle`
   to Fade with ember-red colours and no `palette`, but the YAML is merged over
   `Config::default()`, whose idle effect has `palette: "ocean"`, so the key survives and the brain
   posts `pal: 9`: the strip fades in blue/teal. Same for any effect that leaves out a key the
   default sets. Workaround: give every effect an explicit `palette` (e.g. `"Default"`).

## Tuning workflow

Move sliders (changed keys turn yellow; values persist in localStorage), play, then
**Export YAML** and merge the printed keys into `brain-rs/config.yaml`. Keys under
"simulator only" are never exported.

To keep your values for good (profile wipe, new machine, the station), press **Save my picks** (Controls section): it writes
`simulator/web/picks.json` and the brain keys in `brain-rs/config.yaml` and commits them locally. See
`simulator/live/README.md`, "My picks".

To work on one strip stage at a time (a new look in plain JS, A/B against today's look, live on the real strip), use the
**LED lab**: `simulator/web/lab/index.html` on the same bridge ([lab/README.md](lab/README.md)).

## Fight music

The FIGHT state plays the installation's playlist (`music/playlist.tsv`: Doom,
Naruto, Pantera, Metallica, RATM, Mortal Kombat…). Audio files are not committed.

- **Locally:** run `uv run music/fetch.py` once (needs `yt-dlp` and `ffmpeg`), then
  serve the **repo root** (`python3 -m http.server` in the repo) and open
  `http://localhost:8000/simulator/web/`. The sim finds `../../music/` by itself.
- **GitHub Pages / phone:** tap **Load music** and pick the MP3s (or any audio files).
  The browser keeps them (IndexedDB), so after one load the playlist is back on
  every visit, offline too. Loading a new set replaces the saved one.
- With no tracks it falls back to the synth drum loop. ⏭ skips a track; each
  fight starts the next track (a sim proposal; brain-rs restarts from track 1).
- The same folder works for brain-rs: see [music/README.md](../../music/README.md).

### Music section

- **Songs:** the playlist and the candidates (`music/candidates.tsv`, files in
  `music/candidates/`), with each song's fight section and the candidates' Keep / Skip.
  Click a song to play it.
- **Player:** play, pause, previous, next, and a waveform plus seek bar to jump anywhere. Once
  started here, the music plays nonstop, track after track, and fight start and end no longer
  stop it, so you can fight to it. **Stop** hands the music back to
  the game. The game's own fights skip the candidates.
- **Fight section:** *Start here* and *End here* set it at the play position; *Whole song* clears
  it; *As in a fight* plays it with the fight's fades. A seek past the section end plays on until
  the next song. Saves go to `music/segments.json` through the bridge: the page reloads the file
  and changes only that song, so picks made elsewhere stay. Without a bridge they stay in this
  browser. `music.html` remains the page with every waveform and suggested sections.
- **Music only** (off by default; a switch in the Music section, kept in the picks): every other sound is
  off and the LEDs show only the beat dance and drum hits on black, in every state, until you switch
  it off (the switch or the banner's exit). Opening the Music section never turns it on. A song
  started from the Music section plays nonstop; closing the section (or the page) hands the music
  back to the game.

### Music days section

Under Music (`js/music_days.js`, `music_days.css`; `index.html#days` opens it): one row per playlist song
with its fight length, a ▶ preview on this device only (30 s) and a toggle per event day (Wed 9.12, Fri
11.12). The day cards show each day's song count and minutes. A tap saves at once through the bridge to
`music/schedule.json` (format in `music/README.md`); a song keeps at least one day. The engine re-reads
the file every 15 s, so a change applies from the next fight. Hidden on the kiosk, the engine page and
brain pages; without a bridge it says it needs one. Test: `test/music_days_e2e.mjs`.


## Test

Tests that save picks (`picks_e2e.mjs`, `punch_gallery_e2e.mjs`) must never run against the live checkout: see [test/README.md](test/README.md) (`picks_safety.mjs run <test>` starts a scratch copy with a non-committing bridge; the tests refuse anything else).

`test/e2e.mjs` drives the whole loop headless (fake mic, shout to FIGHT, music,
punches, COOLDOWN, re-arm, YAML export) at desktop and phone sizes. Usage is in
the file header; it exits 1 on any problem. `test/live.mjs` checks live mode against a
running bridge: frame rate, sent frames equal to the rendered LEDs, the resampler, a bridge
punch counted in FIGHT and, with `WLED_HOST` set, WLED in realtime mode. `test/brain.mjs`
drives a running brain through the page in brain mode (presence and SHOUT to FIGHT, LED columns
equal to the brain's UDP frames, a page punch counted by the brain, state buttons).
`test/force_unit.mjs` (plain node) checks Force on the real state machine (each state held past its
timers, punches and shouts still count, the lease).
`test/stop_e2e.mjs` (own bridge + fake WLED, see its header) checks Stop installation during FIGHT, IDLE and SHOUT
(output analyser silent within 500 ms while every sound is still being generated, LED frames dark, presence and punches
ignored, Start resumes, one audio context and every destination connection through the gate), Force Auto, and Stop /
Start across a real engine restart.
`test/force_engine.mjs` checks Force on the PC engine from remotes (the banner on a second page, Stop
forcing, the lease after a closed page), that opening Music never isolates, that closing it stops a
jukebox song, that an old page is told to reload, and that a deliberate switch solo stays when the last
remote leaves and across an engine restart (no heuristic repair: old pages are refused by protocol). `test/views.mjs` checks the single view (the
panel and its sections, the header, Force, the Music section: music across sections, Music only on
and off, seeking past a section end, Start here through the bridge) and the phone width.
`test/connect.mjs` checks the static build offline and the Connect to device navigation.
`test/led_parity.mjs` (plain node, also in CI) runs `brain-rs/led/testdata/script.json` through
the wasm build and must hash exactly like `brain-rs/led/testdata/golden.txt`, which the brain's
realtime path and the led crate are tested against too; with the heavy signatures on it also runs
`brain-rs/led/testdata/signatures.json` against the `heavy-signatures` lines.
`e2e.mjs` also covers preset switching, a per-stage override (kept across a reload), preview
buttons, the now-playing readout and KO -> victory -> round 2. `test/effects.mjs` first checks the
default mode (wasm loads, 5 columns, every brain preset in SHOUT and FIGHT as filmstrips
`sheet-brain-shout.png` / `sheet-brain-fight.png`, the parity script in Chromium and its render
time), then turns on the design sandbox and fires every
preset x stage, measures the frame mean level (fails over 0.72), checks that no punch hue is teal
and that the victory sound peaks below 0 dBFS, and writes contact sheets (LEDs per preset and
stage, the victory on the LEDs and in the arena, overlays minimal vs full, the effects panel at
desktop and phone width) and `levels.md` to `SHOTS`.
