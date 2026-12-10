# LED design

Two ways to drive a WLED strip, one per arena state (states and rules: [../../docs/GAME.md](../../docs/GAME.md)).

| State | Mode | Who animates | Look |
|-------|------|--------------|------|
| Off | HTTP | - | strip off; when the cause is a fault, a **red** (error) or **yellow** (network error) light in the middle of every strip, rest dark (see below) |
| Standby | **UDP realtime** (default since 2026-12-06) | the brain, 30 fps (`led::standby`) | the breath: a raised cosine between `led.standby_floor` 0.45 and `led.standby_peak` 1, `led.standby_period_sec` 4 s, hue `led.standby_hue` 138 (green); rises from dark over `led.standby_ease_sec` 4.2 s when STANDBY begins; the HTTP side only sends `{"on": true, "bri": standby_brightness}`. The old built-in WLED overlay below can still be configured |
| Shout | **UDP realtime** | the brain, 30 fps | energy bar (persistent) + shout meter (live, cyan) + shout glow (live) |
| Fight | **UDP realtime** | the brain, 30 fps | punch pulses, shout effects, music-driven effects, optional energy bar |
| Cooldown | **built-in WLED effect** (HTTP) | the controller | "Fire 2012", Lava palette |

**Rule:** shout and fight are always realtime; standby and cooldown are realtime by default and can still name a built-in effect. Standby does not react to
shouts or punches at all (the arena manager drops them, and the HTTP effect has no inputs anyway).

## Why

- **Standby and cooldown** are slow ambient looks that do not react to anything. One HTTP POST on
  the state change and the controller animates by itself, so the brain sends nothing and the
  look survives a brain restart or Wi-Fi hiccup. Effects, palettes and presets can be changed
  without reflashing WLED.
- **Shout and fight** react to live data (shout level, energy, punches, music). They need
  several things drawn on top of each other and changed every frame. WLED segments cannot blend,
  fade a glow around a moving edge, or overlay one-shot punch pulses, and changing segment sizes
  by HTTP many times a second is too much for an ESP32-C3 (one rebooted under 4 Hz GET polling).
  UDP realtime costs the controller almost nothing.

## Standby: the breathing look

**Realtime breath (default, 2026-12-06).** Yarden 6.12: "the light in standby should be the breaths we talked about".
The WLED overlay below, and the simulator's copy of it, peaked at ~33 wire bytes on the home strip (bridge brightness 0.7,
gamma 2.2), ~5/255 duty at WLED bus brightness 37: it read as black. Now `wled.effects.standby.effect: realtime` and the
brain streams `led::standby` (brain-rs/led/src/standby.rs), the same bytes the simulator draws through the wasm build
(`StandbyRenderer`; `led/testdata/standby_golden.txt`, checked by the crate, the brain's `stage_port` test and
`simulator/web/test/led_parity.mjs`). One colour on every LED, level `floor + (peak - floor) * (1 - cos)/2` per
`standby_period_sec`, starting at the floor after a `standby_ease_sec` smoothstep from dark (a cooldown ends dark, OFF is dark:
never a jump). Tunables `led.standby_hue`, `led.standby_period_sec`, `led.standby_floor`, `led.standby_peak`,
`led.standby_ease_sec`, `led.standby_snap` (sliders under Controls > Idle glow); they are the lab's STANDBY keys `hue`,
`period`, `floor`, `peak`, `ease`, `snap` one to one. Defaults since 6.12 are Yarden's lab values (hue 138, period 4, floor
0.45, peak 1, ease 4.2, snap on; the lab's `simulator/web/lab/effects/standby.js`).

**Snap (`led.standby_snap`).** Through the PC bridge an in-between level is dithered per LED, which showed as lines crawling
along the breath (Yarden 6.12). With snap on each channel byte moves to the byte whose duty is nearest a whole number of
duty levels (searched 24 bytes each side, under half a level = 0; `led::standby::snap`, a port of the lab's
`StripPipe.snap`), so the bridge's spatial dither (SPATIAL_SNAP 0.1) holds every LED on that level. The levels depend on the
bridge's pipeline: the simulator engine takes `brightness`, `gamma` and the WLED `bus_bri` from the bridge status
(`live.status.wled`, main.js `brainLeds.stripPipe`), and the home strip's 0.7 / 2.2 / 37 until the first status arrives.
The brain streams to WLED itself, with no bridge and no dither, so it never snaps (`standby_style` sets `snap: None`). On entering STANDBY the brain also sends `{"on": true, "bri": standby_brightness}` (after OFF the strip is
switched off; SHOUT / FIGHT run at that master brightness, as before). At the event the controller's ABL may flatten the
peak of a full red strip at master 110: lower `standby_peak` or `standby_brightness` if the top looks flat. OFF (Stop
installation, schedule closed) streams nothing and switches the strip off.

**Built-in WLED look (before 2026-12-06, still configurable)**, `legacy_standby_effect` in config.rs, commented out in config.yaml:


**WLED 16+ (two overlaid segments, 2026-11-25).** `wled.effects.standby.segments`, over the strip's
whole LED range (each strip of a multi-strip controller gets its own pair, ids `strip*2`, `strip*2+1`):

| Segment | Effect | Colours | `bri` | Blend (`bm`) |
|---------|--------|---------|-------|--------------|
| 0 | Solid (fx 0) | `[255,0,0]` red | 160 | normal (0) |
| 1 | Fade (fx 12), speed 45, intensity 128 | `[255,255,255]`, `[90,90,90]` | 255 | **multiply (6)** |

Fade is a triangle between white and a grey floor (speed 0 was the slowest, ~6 s; Avishai set the breath to speed 45, 2026-12-05, so it is faster; the home sim engine's period was matched to speed 0 and is not retuned) (90/255, 35 %); multiplied into
the red it breathes between full and 35 % and never reaches black (2026-12-05: the true-black
breath looked dim and off). Verified on the strip. Config accepts a blend
name (`normal`, `add`, `multiply`, `screen`, ..., see `BLEND_MODES` in `config.rs`) or the number.
The numbering is WLED 16's `blendMode` order (FX.h: top, bottom, add, subtract, difference,
average, multiply, divide, lighten, darken, screen, overlay, hardlight, softlight, dodge, burn,
stencil); `case 6` of the blend switch in `FX_fcn.cpp` is multiply.

**Why an overlay.** One built-in effect cannot do "slow sine-like breath of one colour to black":
Breathe never reaches black, Sine freezes at low speed (below), Fade/Tri Fade are triangles in the
colour itself. Multiplying a brightness wave over a constant colour keeps the hue and lets the
wave dip to its floor.

**Gamma 1.8**, not WLED's default 2.8: 2.8 crushes the dark end so the fade looks steppy; at night
outdoors the dark end is what people see. It is a controller setting (`light.gc`), not a brain
setting: `uv run deploy/wled_set_gamma.py <ip>` (sends the whole `gc` object, `{"bri":1,"col":1.8,
"val":1.8}`; sending only `col` did not take) and reads it back.

**Traps.**
- `Sine` (fx 108): the step is `sx / 16` as an integer, so **speed below 16 freezes the animation**.
- `Breathe` (fx 2) **never reaches black** (it keeps a floor), so it cannot be a clean breath.

**Brightness.** `wled.effects.standby_brightness` (0..255, default 110) is the master brightness the brain sends with the
standby effect (and with its `fallback`, or with the realtime breath); it replaces any `brightness` set on the effect itself. It is the "minor
light so the installation can be found": about a sixth of the old idle level. The fallback's Tri Fade is also slower
(speed 48, a ~9 s cycle).

**Old names.** Stored configs with `wled.effects.idle` / `warming` still load (read as `standby` / `shout`); the
new names win when both are present.

**Leaving standby.** Shout and fight are UDP realtime. For cooldown (a single effect) the brain
sends segment 0 with `bm` 0 plus `{"id":n,"stop":0}` for ids 1..15 (WLED deletes those), otherwise
segment 1 would multiply into the fire. On a multi-strip controller segment 0 is widened back
over the whole controller.

**Version detection and fallback.** The brain reads `ver` from `GET /json/info` (every 30 s health
poll; once on demand if standby is applied before the first poll). A `0.x` version has no blend
modes, so standby uses `wled.effects.standby.fallback`: the old single-segment **Tri Fade** (id 56 on
0.15.4), speed 48 (was 96), brightness 44 (replaced by `standby_brightness`), colours `[[255,25,0],[0,0,0],[0,0,0]]`. Cycle
`65.536 s / ((speed >> 3) + 1)` (0.15.4 `mode_tricolor_fade`): 5.04 s at speed 96 to 103, 9.4 s at 48 to 55. An unknown
or unparsable version counts as new. A configured `standby` (with or without `segments`) replaces the
default as a whole, so list a `fallback` yourself if you keep `segments`.

**Brightness and the power limit.** The controller's power limit (ABL, `maxpwr` 1000 mA) scales
the whole frame down when the estimate is higher. Full ember on 180 LEDs at brightness 180 would
be about 2.8 A, so the top of the wave was clipped flat for ~75% of the cycle (measured through
`/json/info` `leds.pwr`). The fallback's brightness 44 and the overlay's ember `bri` 90 stay under
the limit. A bigger standby needs a bigger PSU and a higher `maxpwr` (the PSU rating is unknown).
Shout and fight frames are clipped the same way.

The original Tri Fade was chosen on the real strip on 2026-11-19, after comparing Fade (a
triangle) and Sine. Earlier versions of this doc said Fade was an 11 s cycle (wrong: pre-0.15
formula); on 0.15.4 Fade is `65.536 s / ((speed >> 3) + 10)`.

Preview without hardware:

```
uv run deploy/render_idle.py out.mp4 --sx 24 --bri 180     # simulates Fade (not Tri Fade); not realtime
```

The effect ids and palette ids differ between WLED builds. The brain resolves names against the
controller (`GET /json/eff`, `/json/pal`) and falls back to a table pinned to WLED 0.15.4
(`wled_manager/protocol.rs`). Prefer exact device names in the config.

## Layout: columns, strips, controllers

The arena has 4-5 columns around the punching bag, which hangs in the **centre**. Each column
is one 3 m strip, 60 LEDs/m = 180 LEDs. Normally one WLED controller drives one column.
A controller may host 2-4 strips; its LED range is then the strips concatenated in order
(`num_leds` = 180 x strips) and ONE UDP DRGB/DNRGB frame covers all of them.

```yaml
wled:
  columns: 4                      # optional; default = highest column + 1
  controllers:
    - {ip: "10.0.0.35", num_leds: 180}          # one strip, column = list index (0)
    - ip: "10.0.0.56"                           # two strips, columns 1 and 2
      strips:                                   # consecutive in LED order; num_leds optional (sum)
        - {column: 1, leds: 180}
        - {column: 2, leds: 180, reverse: true} # wired top-down (LED 0 at the top)
```

**IP changes (new router, DHCP).** A controller may carry a stable identity next to (or instead of)
`ip`: `name` (mDNS instance or host name, e.g. `wled-ab12cd`) and/or `mac` (as in `/json/info`).
An entry with only `name`/`mac` is resolved by mDNS at startup. After 3 consecutive failed contacts
the brain browses `_wled._tcp.local.` (at most once per 10 s), matches by name, then by MAC, and
re-points that controller (HTTP address, realtime UDP socket, status registry; one INFO line
`WLED <name> moved <old> -> <new>`, event `WledMoved`). The stored configuration is never rewritten. An entry
with only `ip` learns its MAC at first contact, so existing configs get this without editing.

**MAC is the identity.** Give each real controller its `mac` (and `name`) in `wled.controllers`
with its settings (`strips`/column, `dead_leds`, ...); `ip` is only a hint. Whenever the brain reads
`/json/info` at an address it checks the MAC there: a controller added by discovery (the device table
or mDNS) whose MAC is a configured one is merged into that entry (it moves to the address and keeps
the configured column and dead prefix; the duplicate is dropped). A configured entry whose address now
answers with another MAC is not drawn on that device; it is looked for again by mDNS. At startup a
device-table entry whose mDNS name is a configured `name` is not added at all.

```yaml
wled:
  controllers:
    - {mac: "fc012c615044", name: shadowled2, ip: 192.168.2.104, num_leds: 180, dead_leds: 20, strips: [{column: 2, leds: 180}]}
```

`/json/cfg` outputs of on/off or PWM type (WLED types 40-47) are not strips and are ignored by the
layout probe (some boards ship with a 1-LED PWM output overlapping the strip).

Validation at load: the strips' LEDs must sum to `num_leds` if given, no column twice, no
column >= `columns`. The brain renders **one compositor per strip** and concatenates the
strips (flipping `reverse` ones) into the controller's frame. Scenes get the strip's
`led::ColumnLayout` (`column`, `columns_total`, `bag_distance`, `leds` (visible), `reverse`, `dead`).
`bag_distance` is 0 at the bag and 1 at the outermost column (5 columns: 1, .5, 0, .5, 1;
4 columns: 1, 1/3, 1/3, 1), so punch shockwaves can travel inner columns first. Shout is the
same on every column for now.

**Dead prefix (`dead_leds`).** When the first LEDs of a strip (in wiring order, from LED 0) are
not part of the column, e.g. the bit of strip before it enters its tube, set `dead_leds` on the
controller (all its strips) or on one strip (wins over the controller's). Realtime frames send
those LEDs dark and scenes draw on the rest, so the SHOUT bar starts at the bottom of the tube.
`leds` / `num_leds` still count every LED on the wire. WLED's own effects (a built-in standby
effect, the fault light) ignore it and may light the prefix. For a `reverse` strip LED 0 is at
the top, so its prefix is above the column. Example: `{ip: "10.0.0.35", num_leds: 180, dead_leds: 6}`.

Controllers found at runtime by discovery (mDNS) are added with `auto_layout`: one 180-LED strip
(until the probe says otherwise) on the lowest
column no strip drives yet (never a column already assigned). A discovered address that is already
configured is ignored; when `columns` is set and all of them are taken it is logged and not added.
Without `columns` the arena grows by one column. Configure controllers explicitly in
`config.yaml` for a real install; discovery is a convenience.

The browser simulator's live bridge can show this layout (one UDP listener per controller, strips
cut into columns): see `simulator/web/README.md`, "Layout: several controllers and strips".

### Layout probe (`GET /json/cfg`)

Once per connect (the first successful health poll, and again after the controller was
declared disconnected and came back) the brain reads `GET /json/cfg` -> `hw.led.ins[]`, one
entry per LED output. Never polled: an ESP32-C3 rebooted under 4 Hz GET polling. A refused or
timed-out probe is retried on the next health poll (30 s); an answer that cannot be used
(404, not JSON, no `ins`, outputs that do not follow each other from LED 0) is logged and the
`/json/info` `leds.count` path below applies until the next reconnect.

Real WLED 0.15.4 (ESP32-C3), `hw.led` with everything but the layout trimmed (fixture:
`src/services/wled_manager/fixtures/cfg_0_15_4_one_strip.json`):

```json
{"total":180, "maxpwr":1000, "ins":[{"start":0,"len":180,"pin":[10],"order":0,"rev":false,
  "skip":0,"type":22,"ref":false,"rgbwm":0,"freq":0,"maxpwr":1000,"ledma":55}]}
```

What the probe does with it:

- `auto_layout: true` controllers (all found by discovery or the database; opt-in in config
  with just `{ip: ..., auto_layout: true}`, `num_leds` optional): **one strip per output**,
  lengths from `len`. The first keeps the controller's column, further outputs take the lowest
  free columns (limited by `columns`; an output with no free column is logged and not drawn).
  `reverse` per position stays what the config says (false for new ones).
- Controllers with an explicit layout: the **config wins**. If the probe disagrees (different
  number of outputs or lengths) a warning names both and nothing changes; a multi-strip config is
  never silently overridden. One exception: one configured strip on one output takes the
  output's length (like the `/json/info` count does).
- Column is not probeable. It comes from `strips[].column` / the list order (pinned at load, see
  below) / the next free column for discovered ones. A naming convention (WLED name `col2`) is
  not implemented.
- the system status API (`wled[].outputs`: `start`, `len`, `rev`, `order`) and the log show what was
  probed. Outputs carrying `rev: true` are logged as "(WLED rev)".

Columns of controllers without `strips` are resolved once at load (the list index becomes an
explicit one-strip layout), so `remove_controller` cannot shift the later ones.

LED-count adoption (`/json/info` `leds.count`, every 30 s poll) resizes a single-strip
controller; for a multi-strip controller a different count only logs a warning and the
configured layout stays.

### HTTP control path: one controller never holds up another

State pushes (effect, power, fault light, segment setup) are `POST /json/state` through a
per-controller latest-wins slot (`wled_manager/push.rs`): every controller has its own drain
task, all controllers are pushed concurrently, and while a push to one is in flight a newer
one replaces the pending older one (the older caller gets "superseded"; nothing queues up and
a stale effect is never sent after a newer state). Control requests time out after 1 s, the
health poll and layout probe after 3 s; the health poll runs all controllers concurrently.
`apply_effect` still returns the number of controllers that accepted, so it takes at most
about one control timeout (plus one in-flight older push) however many controllers are dead.
The UDP realtime frame loop is separate and never waits on HTTP. Tests: a local listener that
accepts and never answers stands in for a hung controller (`blackhole_addr`).

### OPEN: does WLED's per-output `rev` apply to realtime UDP frames?

Unverified, deliberately not guessed in code. WLED's per-output "Reverse" (LED preferences)
flips the output in the bus layer, so it may or may not touch DRGB/DNRGB realtime data. The
brain's own `reverse` (strip config) is the only flip it applies. Until this is checked on a
real controller **leave WLED's Reverse off** on every output and use `reverse: true` in
`config.yaml`; if the probe reports `rev: true` the brain only reports it. To settle it: set
Reverse on one output, send a DRGB frame with only LED 0 lit and look which end lights (bd
issue filed for this).

## Off: dark, or the error light

OFF has three causes (`off_reason` in `GET /api/state`): the schedule is closed, a **fault**, or a manual switch-off
(`POST /api/arena/suspend`). Schedule and manual: `set_power(false)`, the strip is off. A fault (docs/GAME.md, Error
indication) shows a light in the **middle tenth of every strip** (at least one LED, centred), the rest dark:

| Fault kind | Colour | Meaning |
|------------|--------|---------|
| `error` | red `[255,0,0]` | anything but the network: audio input lost, punching bag lost, internal failure |
| `network` | yellow `[255,160,0]` | no WLED controller answers, or the sensor station does not answer |

It is plain WLED segments, no realtime: per strip a dark segment, a lit Solid (fx 0) segment, a dark segment (ids
`3*strip .. 3*strip+2`, non-overlapping so it works on every WLED version), segments up to id 15 otherwise removed.
It is solid on purpose: the error light is not a simulator look or an effect (docs/GAME.md). It must always run in WLED
itself, never realtime; where the three-segment layout is not supported, the fallback is the whole strip solid red or
yellow (docs/GAME.md; fallback not implemented yet). If WLED itself is unreachable nothing
can be shown (the failure is logged). The wled manager follows `Event::FaultChanged` and `StateChanged`; a fault
that changes kind while OFF swaps red and yellow in place. Where faults come from and how long they must last:
`services/fault_monitor.rs` (summary in `README.md`, "Game logic").

## Shout and fight: the `led` crate (`brain-rs/led/`)

The renderer is the `shadow-warrior-led` crate in the brain's workspace (ADR 0005); the brain's
`src/led/` module re-exports it and adds the preset selector (event bus) and the controller layouts.
The browser simulator runs the same crate as WebAssembly (`brain-rs/led-wasm`), so its SHOUT and
FIGHT columns are brain frames. `arena::ArenaScene` (one mode on every strip, shared `LiveInputs`) is
what `wled_manager`'s realtime loop and the wasm wrapper both draw through.

The wasm build is committed (`simulator/web/js/led-wasm/`, no build step on the Pi). After any
change under `led/` or `led-wasm/`, run `just wasm` and commit the result; `just wasm-check` (part of
`just check` and CI) fails on a stale build. Parity: `led/testdata/script.json` through the brain's
realtime path, the crate and the wasm build gives the hashes in `led/testdata/golden.txt`
(`node simulator/web/test/led_parity.mjs`). The renderer's float maths is `libm` on every target
(`led/src/math.rs`), so the bytes are the same on the PC, the Pi and in the browser.

### SHOUT look: the lab port (`led/src/shout_fx.rs`, Yarden 6.12)

SHOUT is the look Yarden approved in the LED lab (`simulator/web/lab/effects/shout.js`), ported layer by layer:
a solid fill from LED 0 to the bar (whitening, full white from `fullWhiteAt`, a white head), the flicker (head, whole line
or shimmer, toward black or colours; `flickOver`), sparks (`sparkSync` 0 = random per column), rising bolts (`boltSync`
1 = the same bolts on every column, shared state advanced once a frame in `ArenaScene::begin_frame`), the colour cycle, and
at a full bar the end sequence (`blinkN` whole-strip blackouts at most 3 a second, fireball, white mushroom, fireworks).
The arena starts FIGHT only after it (`LedConfig::shout_end_sec`, docs/GAME.md). Fireball (8.12): `fireSec` 0.37 s = one blink beat at `blinkHz` 2.7 (was 0.225 s, which was gone faster than the blinks before it); same shape and colours, played over the longer time. Fireworks (8.12): `fwSec` 1.25 s; the particles' physics (speed, drag, gravity, life) is written for `FW_REF_SEC` 2.5 s and runs `2.5 / fwSec` times faster, so the phase length scales the same fireworks, and the last fifth of it fades to black (no cut-off before FIGHT). `ShoutFxParams::fire_at` (wasm `shout_fire_sec`) is when its fireball starts (after the blackouts): the simulator times the fight-start sound's hit on it (simulator/web/README.md). Flash caps: whole-line flicker and colour
jumps at most 3/s, head-only flicker at most 8/s (the lab proto itself does not cap the flicker rate).
- **Colour cycle slows near a full bar (9.12, `cycSlowAt` 0.9, `cycSlowSec` 0.5):** the cycle runs from `cycAt` 0.5 to `cycEnd` 0.99 and
  its rate rose along `cycCurve` from `cycHzMin` 0.3 to `cycHz` 1.75 cycles/s, i.e. one colour per 0.19 s at 99 % (Yarden: "toward the
  end slower, at least half a second per colour, but only toward the transition to the white blink, about 2 seconds"). From `cycSlowAt`
  up to `cycEnd` the rate is now `1 / (cycCount x cycSlowSec)` (one colour per 0.5 s with 3 colours), reached with a smoothstep over the
  5 % of the bar below `cycSlowAt` (`CYC_SLOW_BAND`; the phase integrates the rate, so no colour jumps). `cycSlowAt` 1 = off. Below
  `cycSlowAt - 0.05` every frame is byte for byte what it was; the end sequence (white at 0.995, blinks, fireball, fireworks, `end_sec`
  2.861) does not move. His saved look has neither key, so the defaults apply. Test: `simulator/web/test/shout_cycle_slow.mjs`.

- **Params:** the lab's keys and units, no renaming. Defaults = Yarden's tuned values of 6.12 (`ShoutFxParams::default`): the
  lab defaults with the keys he saved on top: `whiten` 0.42 (the fill whitens up to 42 % by the end of the range; full
  white from 99.5 % as before), `flickStyle` 2 (only the head dips) with `rampAt` 0.85 (and `hzMid` 8, `headWhite` 1,
  which equal the old defaults), and the flying white head below. The orphan `elec*` keys of his lab store belong to an
  older iteration and are ignored. The fixture `simulator/web/test/fixtures/yarden_lab_shout_6_12.json` pins the 94 values of 6.12
  (the two cycle keys of 9.12 are not in it: the defaults apply), so a later default change cannot silently move his look.
  Live: brain `led.shout_fx` (an object of lab keys over the defaults: `shadow-warrior-brain config set led.shout_fx
  '<the export's params object>'`, read at the next SHOUT; unknown keys are logged), sim `cfg.shout_fx` (same object;
  `BrainLeds.pushShoutFx`). To make a lab export the new default instead, put its values into `shout_params!` in
  `shout_fx.rs` and run `just wasm`.
- **The flying white head** (`capOn` 1, `capMaxLift` 0.1, `capBaseLift` 0.35, `capRiseMs` 80, `capFallMs` 350, `capCurve` 1,
  `capGap` 0, `capTrailBri` 0.3, `capSnap` 1, `capAt` 0, `capEnd` 1; `ShoutFx::cap_step`, `cap_lift`): the head LED the
  fill already has (same colour, size and flicker, no second line) floats above the fill top with how loud the shout is.
  The drive is the scoring's multiplier, 1 = a normal shout up to `shout_strong_max_mult` (2) at 65 dB: the target lift
  is 0 in silence, `capBaseLift` (35 %) at a normal shout and 100 % at the loudest, then smoothed (an exponential
  approach, rise / fall = the time to cover 90 %). At 180 LEDs the head sits 0 LEDs above the fill in silence, 6 at a
  normal shout, 18 at the loudest, never past the strip end; the gap stays dark (`capGap` 0; 1 = a dim trail of the
  fill, `capTrailBri`; the `capSnap` strip-level snap needs the PC bridge pipeline, which the brain does not have, so it
  is a no-op here). Off during the end sequence and outside `capAt`..`capEnd` of the bar. Everything is drawn first and
  the head pixel is then copied up, so a flicker dip follows the lifted LED and its resting LED is plain fill. Silence
  and `capOn` 0 draw exactly what the renderer drew before.
  - *Input:* `Inputs::shout_mult` / `shout_max_mult`, set by `LiveInputs::on_shout_level(level, db_above_floor)` from the
    `ShoutLevel` event's dB through `input::ShoutScoring` (`arena.shout_strong_ref_db` / `_full_db` / `_max_mult`; the one
    formula behind `scoring::shout_modifier` too, so the lift and the points use the same number); a shout is
    "sounding" while the level is above 0.05 or the multiplier above 1, and the multiplier returns to 1 when the
    events stop (`SHOUT_LEVEL_HOLD`). Brain: `WledManager::with_shout_scoring`; wasm: `LedRenderer.shout_level(level, db)`
    and `set_shout_scoring(ref, full, max)`; the simulator: `brainleds.js` passes the meter frame's
    `db_above_floor` (0 with the meter gate off).
- **Fallback:** `led.shout_lab_look: false` (sim tunable `shout_lab_look` 0) draws the older preset SHOUT look with the
  `led.shout_*` knobs below, and FIGHT starts at once. The older-look tests and `golden.txt` use it.
- **Randomness:** a seeded xorshift per column (and one shared), not `Math.random`, so the brain and the simulator draw the
  same bytes; the lab and the renderer agree in phases, timing and colours, not in where each spark lands
  (`node simulator/web/test/shout_fx_parity.mjs [export.json]` compares them per phase; with the fixture above it checks his
  values. `shout_cap_parity.mjs` compares the flying head frame by frame on parked bars (byte-equal at 30 fps through
  silence, a normal shout, the loudest and back, the strip-end clamp, the end sequence, `capOn` 0, the dip timing) and
  `shout_cap_e2e.mjs` drives it through the simulator page.)

A small compositor renders into one RGB buffer per controller and the realtime loop sends it
as UDP DRGB (port 21324). No dependency on a rendering crate; ideas come from
`smart-led-effects-rs`, but long-lived effect iterators do not suit stacking several dynamic
overlays.

- `Layer` trait: `render(ctx, out)` draws into a buffer; `done()` lets one-shots end.
- `Compositor`: stacks layers with blend modes (`Normal`, `Add`, `Screen`, `DimAdd`), a master
  brightness, and a capped list of one-shot layers (punch flashes). The buffers are reused, so
  memory and CPU stay bounded however many punches land.
- `Inputs` (filled every frame from the event bus): `energy` (0..1, the **active** energy bar: the SHOUT bar in
  SHOUT, the FIGHT bar in FIGHT, see README Scoring), `shout` (decaying glow per
  `ShoutDetected`), `shout_level` (0..1, live loudness from `ShoutLevel`; held 150 ms, then fades
  if events stop), `punches` (power each).
- Time is real `dt`, not frame count.

Scenes:

- **Shout:** `EnergyBar` (persistent: rises fast, falls slowly, anti-aliased edge, bright head,
  white flash while full) + `ShoutMeter` + `ShoutGlow` (added around the bar head, wider and
  brighter with a louder shout, nothing in silence).
  - **Bar + meter:** the bar (red to amber) fills slowly as shouts are counted. Over it the
    **shout meter** (cyan, `[0,200,255]`) grows from the base of every strip to
    `shout_level * strip_length` with a soft ~2.5 LED top edge and a lighter head, and falls
    back in ~150 ms. It is blended with `Screen` after the bar (never exceeds its own colour
    at `intensity` 1; where it overlaps the bar the result is pale, above the bar it is pure
    cyan). `shout_level` comes from `Event::ShoutLevel` (docs/SOUND.md), ~30 Hz, not from the
    delayed `ShoutDetected`. Each strip renders its own compositor, so a controller with several
    strips (different lengths, `reverse`) gets a meter per strip, flipped like the bar.
    `led.shout_meter_shout_scale` (0.4) is the meter's intensity in SHOUT, so the points bar
    leads and the voice meter reads as a lighter cyan wash over it (the sim's "Prominence over
    the points bar" slider sets it live through the wasm `set_shout_meter_shout_scale`).
    In SHOUT the meter is capped to the bar (`cap_to_fill`: it never lights the strip above the fill), and the
    preset layer's `ShoutLook` (`led.shout_fill_boost`, 1: the filled part is brightest, with a bright leading edge;
    `led.shout_low_flame`, 1: a low flame above the bar that follows the voice level and rises on a shout; both set
    live through the wasm `set_shout_look`) makes the bar the dominant element. SHOUT has no full-strip burst: a
    shout reads as the bar filling; the burst stays in FIGHT. LED 0 is the base end, the bar fills 0 toward n-1.
  - **Fight:** while `led.fight_shout_red` is 0, the same layer sits under the shout ripple and the punch pulses at
    `led.shout_meter_fight_scale` (0.5): subtle, base-only, cyan is the shout colour of the
    fight scene anyway. `0` turns it off in the fight. Since 10.12 the red shout bar below replaces it (default).
  - **Fight red shout bar (Yarden 10.12: "a red light when shouting in fight mode"; `layers/shout_red.rs`, `led.fight_shout_red`
    0..1, default 1, 0 = FIGHT byte-identical to before):** a saturated red bar (255, 0, 0) from LED 0 (the first visible LED after a
    `dead_leds` prefix), solid up to its edge, fading over 2.5 LEDs above it. Drive = the larger of the live `shout_level` and the
    detected-shout glow (`shout`, 0.25..1 per `ShoutDetected`, its event value held 0.3 s before the bar follows the glow's 0.35 s
    fade), so a confirmed shout always shows even when the FIGHT voice level (45..65 dB above the floor, +8 dB with music) stays near 0.
    Height: 0 at or below a drive of 0.12, `drive x 1.6` up to 0.25, then 0.40 (the weakest confirmed shout) to 0.85 (a full shout,
    the highest punch ring), linear. It rises with a 30 ms time constant (93 % in 80 ms) and falls with 120 ms after the drive drops;
    a full detected shout is gone about 1 s after it, the voice alone 0.5-0.8 s after it stops. **Layering:** with Punch v2 (the
    default) it is painted in `PunchV2::compose_with` after the base and the beat dance (normal blend at `fight_shout_red`), before the
    punch's flash and rings: under the bar a shout reads pure red instead of the dance, the flash still whitens the whole strip and
    the white ring climbs over the red (red + white = pale), and above the bar the dance goes on. With the old punch (`v2` 0) it is a
    compositor layer after the preset (classic: after the teal ripple), under the old flash takeover and rise. The cyan FIGHT meter is
    not built while it is on. SHOUT, STANDBY and COOLDOWN do not read it. The simulator: Controls tunable "Red shout bar in FIGHT"
    (`fight_shout_red`, wasm `set_fight_shout_red`); the shout button and a detected mic shout show it in FIGHT. Station off switch
    (service stopped, then start it): `./shadow-warrior-brain config set led.fight_shout_red 0`. Tests: `arena::tests::a_shout_in_fight_*`,
    `the_red_bar_*`, `a_punch_during_a_shout_still_flashes_and_rings_over_the_red`, `fight_shout_red_0_is_fight_as_before_and_shout_is_untouched`,
    `layers::shout_red::tests`, sim `test/fight_shout_red.mjs`. golden.txt pins FIGHT with it off (like `v2` 0).
- **Fight** (`scenes::fight(len, layout)` -> `FightScene`, one per strip; all numbers in
  `FightStyle` = `EmberStyle` + `PunchStyle` + `ShoutRippleStyle` + `EnergyBarStyle`):
  - `Ember` (persistent): dark-red/orange flicker scrolling up from the bottom of the column,
    peak brightness 0.30 at rest, 0.48 at full `rage` (decaying average of punch power), reaching
    38% / 62% of the strip. Kept dim on purpose so punches pop.
  - `PunchPulse` (one-shot per punch, `Blend::Add`, max 8 alive per strip, oldest dropped): a
    shockwave from the bag height (`bag_height` 0.45 of the column) up and down, plus a short
    bright core at the bag. Starts `bag_distance x 80 ms` late (inner columns first) and is up to
    35% dimmer on the outermost column. Tiers by power (0..100): jab < 45 small amber; hook < 75
    larger orange-white; heavy >= 75 large white-hot with a ~90 ms whole-strip flash.
  - `ShoutRipple` (persistent, `Blend::Add`): teal (hue ~175) glow around the bag height with
    ripples running outwards, wider and brighter with the live shout level. Teal is reserved for
    shouts; every punch colour stays out of 150-200 degrees (tested).
  - Optional thin `EnergyBar` under the fire: `FightStyle.energy_bar` (default off).
  - Later: a music layer (needs a level/beat tap on playback).
  - Punches reach every strip once: `LiveInputs::on_punch` gives each `Punch` a monotonically
    increasing `id`; each `FightScene` spawns only ids above its own cursor, so the shared
    `Inputs` can feed all strips. A strip whose LED count (or bag distance) changes gets a new
    scene (in-flight pulses are dropped).

Preview a scene as a filmstrip image (time down, LEDs across):

```
LED_PREVIEW_OUT=<dir> cargo test -p shadow-warrior-led scenes -- --ignored
# -> warming.ppm, fight_columns.ppm (5 columns side by side), fight_strip.ppm (centre column)
```

Config (`config.yaml`, all optional):

```yaml
led:
  shout_meter_color: [0, 200, 255]   # RGB 0..255; keep it unlike the energy bar (red to amber)
  shout_meter_fight_scale: 0.5       # fight-scene intensity, 0 = no meter in the fight (only while fight_shout_red is 0)
  fight_shout_red: 1                 # FIGHT: red shout bar from the floor (0..1), 0 = the cyan meter above as before
  shout_meter_shout_scale: 0.4       # SHOUT-scene intensity: below 1 the points bar shows through
audio:                               # the signal itself: docs/SOUND.md
  shout_meter_shout_lo_db: 13    # SHOUT mode range (the meter is silent in STANDBY)
  shout_meter_shout_hi_db: 50
  shout_meter_shout_attack_ms: 30
  shout_meter_lo_db: 45          # FIGHT range
  shout_meter_hi_db: 65
  shout_meter_gate: false
  shout_meter_attack_ms: 50
  shout_meter_release_ms: 200
```

### Effect presets (`led/src/presets/`, bead dgl)

SHOUT and FIGHT are drawn by one of five **presets** ported from the browser simulator
(`simulator/web/js/presets.js`). In the simulator and on the strip the PC engine drives, **All controls > LED effect
preset** (or the menu above the LED columns, on the phone too) pins one; the brain's own dashboard has its force
(below). When SHOUT starts the brain picks a **random** enabled preset (never the one that ran last in that mode). Since
5.12 (evening) FIGHT starts in **inferno**, the fire base of the activity meter (below), when inferno is enabled; a fight list
without inferno still picks at random (`PresetPicker::enter`). Since 5.12 a full FIGHT bar no longer cuts to another preset: it
plays the explosion (below). Every change is published as `Event::PresetChanged { mode, preset }` (SSE) and is in
`GET /api/state` under `led_presets`.

**FIGHT look (`led.fight_look`, default `neon_dojo`, Yarden 10.12).** The FIGHT stage is drawn in this preset whatever `fight_presets`
gives (`classic` = the ember fight, `""` = none: the picker's preset, inferno with the default list). The picker still enters as before
(`PresetSelector::enter`), so `led_presets.fight`, the `PresetChanged` event, the COOLDOWN colour (inferno's) and every SHOUT frame are
what they are without the key; `PresetSelector::showing` is what the FIGHT scene draws, and neither a full bar nor `POST /api/led/preset`
cuts a fight in its own look. `GET /api/led/presets` (and `/api/state`) report it as `fight_look` (absent when none). An unknown name is
logged and treated as `""`. The simulator's **Fight look** select (`BrainLeds.fightPin`, `{cmd:'preset', fight:'<preset>'}`) is the
same look; since 10.12 it is a pick (`prefs.fightLook`) and "Save my picks" writes `led.fight_look` (picks.py). Tests:
`led_golden.rs` `fight_look_*` (FIGHT with the look hashes exactly as the golden line of that preset, which `simulator/web/test/led_parity.mjs`
checks in the wasm; empty or unknown = the picker's golden fight; SHOUT, COOLDOWN colour, events unchanged), `the_default_config_draws_fight_in_neon_dojo`.

**The FIGHT stage (5.12, `layers/fight_fx.rs`, docs/GAME.md "Fight").** One layer, last in the compositor (`Blend::DimAdd` since 6.12: an LED with alpha 1 replaces the frame under it, alpha 0 adds), draws
the response to every punch in every preset and in the classic look, so the presets' own random jab / hook / heavy effects
(the tables below) no longer play on a punch (`FightStyle::legacy_punch_fx`, false; the effect gallery turns them back on with
`ArenaScene`/`FightScene` style). Per punch: an instant flash of the whole strip and nothing else (`led.punch_flash_ms`, 130 ms since 6.12; `FightFx` reports it through `FlashTakeover`, `FightScene` replaces the frame with one colour on every LED, `flash_active` keeps the beat layer off it), then a
light (a solid column since 6.12, see "Activity meter") rises from LED 0 and falls back (power drives height, speed and brightness; the preset's first accent hue colours it),
a new punch interrupting the old and starting from the lit height. A strong punch (`Punch::strong`, decided by the scoring)
adds its own colour, `led.strong_echoes` echo flashes and a dissolve of sparks at the top. Below it `Punch::festive` (0..1, set
only by the simulator, `LiveInputs::on_punch_festive`) ramps those in: `festive_echoes`, `festive_sparks`, `festive_mix` in
`layers/fight_fx.rs` (docs/GAME.md "Festive punch"). The bar-full explosion
(`Inputs::burst`, also at the start of FIGHT) waits for the top of the rise. The timing segment falls from the top (LED n-1)
to LED 0 (`led.timing_fall_from_led0`, false) with a green cue at the end on a timed punch. The preset's FIGHT ambient look is
off unless `led.fight_ambient` (the Controls "FIGHT background look"). The levels per effect come from the simulator's
Controls through `Inputs::fx` (`FxLevels`). Wasm setters: `punch_scored`, `burst`, `set_fx_levels`, `set_fight_fx(echoes,
from_led0, flash_ms)`.

**Accents and base looks (the effect gallery, 5.12, `presets/accent.rs`).** `Accent` names every punch effect that can follow the
base punch: `strong` and `explosion` (drawn by `FightFx`), `pulse` (the classic shockwave), `sig:<name>` (the six heavy signatures)
and `<preset>:<name>` (every jab / hook / heavy kind of the five presets); `Accent::all()` is the catalogue. `LiveInputs::on_accent(fx,
power, gain)` fires one (`Inputs::accents`); `AccentLayer` (after `FightFx` in every fight scene, `Blend::Add`) draws the pulse,
signature and kind accents. An accent within 0.3 s of a punch waits for the top of its rise; a new punch drops accents not yet
started. `FightFxStyle::base` (`BaseLook`: comet, fill, white, amber; `ArenaScene::set_base_look`) changes only how the rise is
drawn; the flash and the rise-and-fall stay. The brain fires nothing new: its strong punch (`Punch::strong`) and bar-full burst
are the default roles. Wasm: `accent(id, power, gain)`, `set_base_look(id)`, `accent_ids()`, `accent_info(id)`, `base_looks()`.

**COOLDOWN** is a realtime scene since 5.12 (`led/src/cooldown.rs`, `Scene::Cooldown` in `wled_manager`): a **yellow light that drains**
(Yarden 5.12): full warm amber-yellow (hue 42, peak value 0.6 x `led.cooldown_light`) that empties from the top (LED n-1) down to
LED 0 over `cooldown_duration_sec`, exactly dark at its end. `cooldown::render_drain` is a pure function of the progress (brain:
frame dt summed over the fade length; sim: `cooldownRemainingSec`): the edge position runs linearly from `len + 3` to 0 LEDs, the
top edge is a 3-LED smoothstep (fractional last LED, no one-LED step), so the lit amount is `len * (1 - progress)` (half at half
time). The first 0.8 s ease the brightness in from dark (the only use of elapsed time). No breathing, no flicker. `led.cooldown_light`
(0..1, default 1; sim: the slider in Tunables / Controls "Cooldown light") scales it; **0 = the earlier uniform fade in the colour of the
fight scene that ran** (first accent hue of the preset, ember for the classic look), byte-identical (`cooldown::render` falls back to
`render_strip`). Checks: `led/src/cooldown.rs` tests, `stage_port::cooldown_is_a_yellow_light_that_drains_in_step_with_the_cooldown`,
the parity frames in `sim_parity.json`, and `simulator/web/test/cooldown_light_e2e.mjs` on an own bridge.
`arena.cooldown_effect` defaults to `realtime`; the built-in Fire 2012 / Lava stay selectable.

**SHOUT fill look.** A new hue per WARMING session from a palette that excludes white and the idle red breath (`led.shout_fill_hue`
-1 = random, or a fixed hue), mostly colour until `led.shout_white_point` (0.65, visibly paler from 70 %, min/max about 0.45 at 80 %) then ramping linearly to a strong white at a full bar
(`led.shout_white_exp`, 1 = linear), and an always-on low flame that nudges with speech.
With the fill emphasis on, the filled part is one continuous bar: a dark LED inside it (retro_arcade's gaps between its
pixel blocks, 4 black LEDs every 15 on a 180-LED strip) takes the colour of the lit LEDs around it (`close_fill_holes`, 5.12).

**SHOUT fill life** (`presets/shoutfx.rs`, drawn by `shout_look_pass` on the finished fill; Yarden 5.12: "the SHOUT lighting is a bit boring"). The
fill emphasis alone flattened every preset's own SHOUT animation (storm's in-fill frame-to-frame change fell from about 0.04 to 0.002), so three layers
bring life back, each with a 0..1 strength (`led.shout_alive`, `led.shout_sparks`, `led.shout_charge`, default 1, live through the wasm
`set_shout_fx`; 0 = the layer's code does not run) and all in the session's fill colour. *Alive*: the emphasis gain comes from a slow (about 0.6 s)
average of each LED instead of the LED itself, so the preset's own flicker shows, plus a flicker of 3-LED cells re-rolled 14 times a second, 0 deep at 35 %
of the bar and about 38 % at full. It only dims: never below 35 % of the full level (the strobe excepted), so no LED inside the bar is black, on the screen or
on the strip (WLED runs at an effective 37/255, about 26 duty steps per channel: a 38 % dip is 26 -> 9 steps, `stage_tests` checks the swing through the bridge's scaling).
*Sparks*: from 25 % sparks leave the fill line (rate about 4 per second at 60 %, 16 at 85 %, rising speed and height; up to 70 LEDs high near the top), from 50 % the 7 LEDs above the line
crackle. *Charge*: from 70 % short jagged arcs run through the top 18-58 LEDs of the bar; from 90 % the fill pulses 4 to 10 times a second (up to
30 % dips), and at a full bar the first 0.6 s strobe (50 ms halves, dark phase 12 %). At 30 % only the alive fill is on (the preset's own movement, no flicker yet); at 50 % light
flicker, a few sparks and the crackling line; at 70 % arcs start and the flicker is at about 22 %; at 90 % arcs and sparks are dense and the pulse starts; at 100 % the strobe. All the noise is integer-hash noise
and a small LCG over the input sequence, so the wasm build and the brain draw the same bytes (`golden.txt`, `led_parity.mjs`). Only the SHOUT path changed: timing and the detector are as before.

**SHOUT build-up** (`presets/shoutelec.rs`, drawn by `shout_look_pass` on the finished fill; Yarden 5.12: flicker that slows as the bar fills, electricity at some stage). Two layers, each behind its own strength (0 = not run; both 0 = byte-identical to the frame without them; live through the wasm `set_shout_elec`). `led.shout_flicker` (0..1, default 1): the filled bar dips in brightness at a rate that follows the fill. `led.shout_flicker_dir` 1 (default) starts as a fast shallow irregular flicker (about 6.5 dips a second) and slows into big heavy pulses near the top (about 1.1 a second: a white slam, a long sag, a quick rise); -1 flips it; 0 keeps one steady rate. A dip is a smooth curve of at least 0.13 s (4 frames at 30 fps) and never goes below 30 % of the steady level. `led.shout_electric` (0..1, default 1): from 45 % of the fill, short jagged arcs strike in the preset's accent colours, from inside the bar to well above the fill line, re-striking every 70 ms slot, plus single-LED crackle pops near the line; more often, longer and higher the fuller the bar. Time-based with integer hashing, so the brain and the wasm simulator draw the same bytes at any frame rate. Tests: `led/tests/shout_elec.rs`. Pictures: `cargo run -p shadow-warrior-led --example shout_strip -- <preset> [secs] [fps] [k=v ...]` writes raw frames and `led/tools/strip_png.py` turns them into a time-strip PNG (x = time, LED 0 at the bottom).

| Preset (`name`) | SHOUT (energy bar look) | FIGHT (ambient driven by punch rage) | Punches (jab / hook / heavy) | Fight shout ripple |
|---|---|---|---|---|
| Neon dojo (`neon_dojo`) | tick meter, colour shift, chasers, double line | chasers, more and faster with rage | blip, dash / slash, bracket / katana, overdrive, neon burst | thin teal lines |
| Storm (`storm`) | clouds fill, inner flashes, crawling bolts | flashes grow with rage | drop, spark / gust, rumble / lightning, thunderclap, hail | wind call |
| Retro arcade (`retro_arcade`) | 12 chunky blocks per column, level-up blink | equalizer bars + scanline | pixel, coin / block runner, combo stack / K.O. flash, pixel blast, fireball | 8-bit ping |
| Ice / ghost (`ice_ghost`) | frost crawl, crystal spikes, cold-white shimmer | frostbite glow and crystals grow with rage | chip, flake / frost sweep, cold ring / avalanche, glacier, spectre | frost breath |
| Inferno (`inferno`) | heat gauge: embers, flames, white-hot shimmer | rising lava, embers above | ember, cinder / flame lick, heat ring / eruption, meltdown, firestorm | steam ripple |

All colours are display-space, the same as the sim; punch colours rotate through the preset's accents and stay out of
the teal band (150 to 200 degrees), which belongs to shouts. The live **shout meter** (cyan) is still screened over
every preset (SHOUT: `led.shout_meter_shout_scale`, FIGHT: `led.shout_meter_fight_scale`). A frame is limited to a mean channel level of 0.72
like the sim.

How the sim maps onto the brain:

- The sim renders four columns in one call; the brain renders **one strip at a time**, so a preset draws only its own
  column (`Rig::col`, `inner` = nearer the bag) and the column number only varies phases. Hooks sweep across the columns
  in order, jabs land on one column, LIGHTNING strikes columns in the sim's order 1, 3, 0, 2 (then 4), all by the
  column's position, so 4 or 5 columns both work.
- Choices that must agree across strips (which effect a punch is, its hue, height and column, where a shout ripple
  starts) are pure functions of the punch id / shout counter; the "not the same kind twice in a row" chains advance
  identically on every strip.
- `rage` is the sim's (adds `0.08 + 0.4 p^2` per punch, x0.72 per second), `esc` (escalation of heavies) uses a combo
  counter (punches under 2 s apart) and rage. Shouts come from the rising edge of `Inputs.shout`.
- Not ported: the per-stage Speed / Size / Intensity / Colour-shift tunables, the hit direction (a random side per
  punch) and shout ripples in SHOUT mode beyond the bar kicks (`ShoutGlow` is not used with presets). The idle look,
  the fight-start "open" effect and the victory finale are ported as opt-in **preset moments** (below); the brain's
  realtime loop does not draw them.

Configuration (`led` section of the config store; `shadow-warrior-brain config set led.fight_presets '["inferno","ice_ghost"]'`):

```yaml
led:
  shout_presets: [neon_dojo, storm, retro_arcade, ice_ghost, inferno]   # default: all
  fight_presets: [neon_dojo, storm, retro_arcade, ice_ghost, inferno]
  fight_look: "neon_dojo"   # FIGHT drawn in this preset ("" = the picker's, "classic" = ember); see "FIGHT look" above
```

An **empty list** for a mode keeps the classic look (energy bar / ember fight) for that mode. Names are matched
loosely (`neon`, `retro`, `ice`, `Ice / ghost`); unknown ones are ignored with a warning.

Debug and dashboard: `GET /api/led/presets`, and `POST /api/led/preset {"mode":"fight","preset":"inferno"}` (or
`"preset":"next"`, which does what a full fight bar does) forces the preset of a mode; it cuts in on the next frame
when that mode is showing. The dashboard shows the current preset next to the state badge with a dropdown and a
`next` button.

Cost: one 5 x 180 frame takes 13 to 33 microseconds on a dev Mac in release
(`CARGO_PROFILE_RELEASE_STRIP=none cargo test --release presets::tests::render_cost -- --ignored --nocapture`);
a Pi 3 is roughly 10 to 30 times slower, still far under the 33 ms frame budget.

Preview every preset without hardware (filmstrips: time down, the 5 columns side by side, shout and fight with a
script of jab, hook, heavy, a flurry and shouts):

```
LED_PREVIEW_OUT=/tmp/led cargo test presets::tests::render_filmstrips -- --ignored
uv run deploy/ppm_to_png.py /tmp/led --sheet     # PNGs + sheet_shout.png / sheet_fight.png, all presets in a row
```

### FIGHT punch look from the lab (Yarden 6.12)

The code defaults of the FIGHT punch are Yarden's saved LED lab values (the lab's side B at his saved settings), so the game at its
defaults renders what the lab shows. Check: `simulator/web/test/fight_lab_parity.mjs` (byte-identical frames, tolerance 1/255; it sets
`rise_snap` 1 as the simulator does) and the led `stage_tests` (`the_default_*`).

| What | Where | Default (6.12) | Before |
|------|-------|----------------|--------|
| flash colour | `FightFxStyle::flash_color` | `[1, 1, 1]` | `[1, .92, .78]` |
| flash brightness at power 0 | `amp0` | 1 (flash `amp0 + (1-amp0) k`) | .85 |
| strong colour | `strong_color` | cyan `[0, .898, 1]` (echoes, medium-punch tint) | magenta |
| strong impact flash toward white | `strong_white` | 1 (pure white) | .85 |
| strong echo first level | `strong_amp` | .6 (+ .4 k) | .85 (+ .15 k) |
| echo gap / decay | `echo_gap`, `echo_decay` | .2 s, .62 | .11 s, .55 |
| medium-punch colour mix | `festive_exp` | 4 | 1.5 |
| rise look | `rise_look` (`RiseLook`) | `Lab`: one solid snapped run drawn over the frame | `Game`: soft column, added |
| run brightness | `rise_level`, `rise_by_power`, `rise_start_at` | 1, .5, .3 | n/a |
| snap to strip duty levels | `rise_snap` | off (`None`, the plain colour); the simulator's `BrainLeds.pushFightLook` turns it on (`StripLevels::HOME`: brightness .7, gamma 2.2, bus 37) | n/a |
| strong class on the rise (colour, sparks) | `rise_strong` | off | on |
| extra effects | `fight_table::FightTable` | heat ring, power 75..100, any dance fill | tier 1 (about 4 s of hard punching), then tiers 2/3 |
| `energy_top_cost` | `ArenaConfig`, `config.yaml`, `config.js` | 7.5 | 3 |

* **Config.** `led.punch_fx` (JSON object, the names in the first column of `PUNCH_PARAMS`) and `led.fight_fx` (the lab's `maxExtra`
  and `x_<effect>_<field>` keys: `on pFrom pTo fFrom fTo every gain colMode`; effects `heat ko pix fire ltn thu hail gust rum`).
  Both ride in `SceneStyle` (`punch_fx`, `fight_fx`: `(key, number)` pairs applied by `ArenaScene::new`); unknown keys are logged by the
  brain (`wled_manager::look_pairs`) and skipped. The wasm renderer exposes the same through `set_punch_param`, `set_fight_table`,
  `reset_fight_table` (`led-wasm/src/punch_look.rs`).
* **Replace vs add.** `FightFx` is blended with `Blend::DimAdd`: an LED with alpha 1 (the lab's solid rise run, timing segment, sparks of
  the run layer) replaces the frame under it, alpha 0 adds light as before. The explosion and the timing cue are added over the run.
* **Effects table.** `ActivityMeter::punch(power)` asks the table (`FightTable::punch(power, full)`), `full` being the dance follower
  as the punch lands (`ActivityMeter::full`, linear). `led.meter_max_tier` 0 turns the meter and the table off; the tier still moves the
  palette at 2/3 (keep 1: the lab removed the theme). The heat ring takes the scene's base hue (`SCENE_BASE_HUE` 6, inferno, the FIGHT
  base preset) through `AccentCall::hue`; the other rows keep the game's own colours.
* **Snap and the station.** The run is snapped to the home strip's pipeline only where that pipeline is known: the simulator's engine
  (the PC bridge) pushes `rise_snap` 1 for every fight renderer (`brainleds.js` `pushFightLook`; `led.punch_fx.rise_snap` 0 turns it
  off). The renderer's and the brain's default is the plain colour: `standby::snap` sends any channel under about half a duty level to 0,
  so a dim or weak rise (colour [1, .235, .15] at level 0.5: blue about 19) would lose its blue and go off-colour on a strip with
  another pipeline. `led.punch_fx: {rise_snap: 1}` turns it on in the brain if a station ever has that pipeline.
* **Tunable in the simulator.** `cfg.punch_fx` and `cfg.fight_fx` (objects of numbers, the brain's `led.punch_fx` / `led.fight_fx`) are
  pushed to every fight renderer by `BrainLeds.pushFightLook` (`set_punch_param`, `set_fight_table`); keys that do not apply are logged.
  Only the open choices below have sliders (config.js tunables with `punchFx`); the rest are set in picks / the engine config.
* **Flash strength.** The Controls "Punch flash" strength (`FxLevels::flash`, capped at 1) multiplies the rise run's brightness as well
  as the white flash, as it did for the old column. The lab has no such level (parity at strength 1).
* **Gates use the scored intensity.** The table's punch-power gate (`FightTable::punch(power, full)`) is fed `Punch::power`, the scored
  intensity (`max(power, 20)` x the timing bonus, at most 100), not the raw power; the lab's gate (the heat ring from 75) reads raw power.
  A perfect-timing punch (bonus up to x1.5) of raw power about 50 therefore draws the ring, so it shows slightly more often than in the
  lab. The game's own strong-punch test uses the same scored value; carrying the raw power through the events was not worth it.
* **Brightness on the strip.** Every punch flashes the whole strip pure white at full amp for 130 ms: by the duty sum about 3.0 against
  about 1.7 for the old warm weak-punch flash, and SHOUT's `whiten` 0.42 lifts the fill toward white. Neither has been measured as
  current on the real strip: if WLED's power limiter trips (ABL `maxpwr` 1000 mA on the home controller, the station's value is unknown; "1800 mA" in older notes is set nowhere,
  see [`docs/POWER_FLASH_CURRENT.md`](../../docs/POWER_FLASH_CURRENT.md)), it dims the whole strip, rise and SHOUT fill included. Measure before
  relying on the old "near 1 A" estimate (docs/GAME.md).
* **The heat ring's hue.** It takes `SCENE_BASE_HUE` (6, inferno), a constant: with a pinned non-inferno FIGHT scene it keeps inferno's
  hue where the lab's "scene colour" row follows the scene.
* **Lab differences kept on purpose.** The lab's `punch.js` runs `tierfx` only after its flash takeover, so inside the lab's whole-punch
  tab the ring starts 130 ms later than in the game (the game's accent layer runs every frame and waits for the top of the rise);
  the parity test feeds `tierfx` every frame.

### Open choices for 7.12

Five choices Yarden makes on the home strip on 7.12. Each is a switch that is off (or at his current value) by default: at the
defaults every frame is byte-identical to before (`led_parity.mjs`, `fight_lab_parity.mjs`, `shout_cap_parity.mjs` and the led goldens
unchanged; `stage_tests::the_open_choices_change_nothing_until_switched_on`, `open_choices.mjs`).

**In the simulator** they are in Controls (search `punch_fx` or `top segment`): the punch ones in Game tuning > LED look, each with
one-click buttons. A change applies at once to the running FIGHT (`main.js` `onTunable` -> `BrainLeds.updateFightLook`; on a remote it
goes to the PC engine like any tunable; the fight strips are rebuilt, an instant cut). Nothing is saved until "Save my picks": then
picks.json holds the changed tunables and config.yaml gets one line `led.punch_fx: {key: value, ...}` of the changed punch keys
(`picks_core.js` `brainEntries`), removed again when they are back at their defaults. **In the brain** they are keys of the
`led.punch_fx` object (`shadow-warrior-brain config set led.punch_fx '{"rise_shape": 1}'`, or a `punch_fx: {...}` line in the
`led:` section of config.yaml; one object holds all keys, so set them together).

| Choice | Brain key | Default | Simulator control |
|--------|-----------|---------|-------------------|
| White ring instead of / with the rise column | `led.punch_fx.rise_shape`: 0 column, 1 ring, 2 both; the ring's look `ring_level` 1, `ring_thick` 3, `ring_soft` .5, `ring_trail` 8, `ring_trail_level` .5, `ring_thick_by_power` .5, `ring_bright_by_power` .3, `ring_tint` 0 | 0 (column) | "Punch rise: shape" (`punch_fx_rise_shape`): column / ring / both |
| SHOUT bar top-segment cost | `arena.energy_top_cost` | 7.5 (whole bar about 19.9 s of normal shouting, about 10 s at the loudest) | "SHOUT bar top segment cost" in the SHOUT bar's Controls item: buttons 3 (the value until 6.12 evening, commit e2b35d6 changed it; bar about 13.4 s) and 7.5 |
| Flash limits | `led.punch_fx.flash_guard` 0/1, `flash_guard_amp`, `flash_guard_per_sec` | 0 (off); guard values .6 and 3 | "Punch flash: guard" off / on, "brightness cap", "flashes per second" |
| Punch v2 (the lab's new punch, THE punch since 8.12) | `led.punch_fx.v2` 0/1 and 28 `v2_*` tunables (below) | 1 (on; 0 = the old punch) | "Punch v2: the new punch" (`punch_fx_v2`) |
| Rise colour snap (station side) | `led.punch_fx.rise_snap` 0/1 | brain 0; the simulator pushes 1 | none (see below) |

* **The ring** (`fight_fx.rs` `RingLook`, `draw_ring`): the port of the lab's `lab/effects/ring.js` at its defaults, which follow the
  column (same height from the punch power, easing, timing, interrupted-rise continuation, per-column stagger). A short white band with
  a soft edge and a fading trail behind it, ADDED over the frame (the dance stays visible under and above it, and over the column in
  shape 2); it fades out as it lands on LED 0 and has no afterglow. In shape 1 the column is not drawn; the sparks and the timing
  segment play as in every shape. The punch-flash strength dims it like the column. The lab's own range, height factor and rise /
  fall seconds are not ported (they stay "as the column"). Checks: `simulator/web/test/rise_shape_parity.mjs` (lab vs wasm, shapes 1
  and 2, plain / festive / strong / a quick second punch, plus one set of other ring knobs: byte-identical, tolerance 1/255) and
  `fight_fx::tests::the_ring_follows_the_rise_head_instead_of_or_over_the_column`.
* **The flash guard** (`FlashGuard`): with it on, every punch flash (the impact flash and the strong / medium echoes) is capped at
  `flash_guard_amp`, and at most `flash_guard_per_sec` flashes may start within any one second; a flash over that count is skipped
  (the frame under it shows; the rise still plays). Where the values come from: 3 flashes a second is the general photosensitive-epilepsy
  limit for general flashes (WCAG 2.x success criterion 2.3.1 "Three Flashes or Below Threshold"; Ofcom's broadcast guidance and ITU-R
  BT.1702 use the same 3 per second); the cap .6 lowers a white flash frame's duty to about .6^1.8 = 40 % at the station's WLED
  colour gamma 1.8 (`docs/POWER_FLASH_CURRENT.md` has the current per column; .6 is a judgement, not a measured limit). Today a strong
  punch is a flash and 3 echoes within 0.7 s (4 flashes), and punching faster than 3 a second flashes faster than that: the guard is
  what makes both stay at 3. Not covered: the explosion's own white flash (fight start, bar full). SHOUT has fixed caps of its own,
  left as they are: `shout_fx::MAX_STRIP_FLASH_HZ` 3 (whole-strip flicker) and `MAX_HEAD_FLICK_HZ` 8 (a one-LED head flicker, not a
  general flash). Checks: `fight_fx::tests::the_flash_guard_caps_the_rate_and_the_brightness` (on: at most 3 onsets in any second and
  the cap; off: 4 a second at full white), `open_choices_e2e.mjs` (live in the page: flash peak 255 off, 153 on).
* **Rise snap, recommendation.** Home strip through the PC bridge: **on** (what the simulator does). The bridge scales by its
  brightness .7, gamma 2.2 and WLED bus 37 and dithers; a run colour between two duty levels is dithered in time and the solid line
  breaks into patches on the strip (the 6.12 wire diagnosis). Snapping to whole levels of that pipeline (`StripLevels::HOME`) keeps
  it one line. Pi station (the brain streams raw bytes to WLED, no bridge, no dither): **off**, the default. Every LED of the run gets
  the same byte triple, so there is nothing to break; the HOME levels describe the home pipeline, not the station's, and snapping to
  them would zero channels under about half a level (a dim scene colour loses its blue and goes off-colour). If the station strip
  shows a broken run on 9.12, the fix is that station's own levels, not this switch.

Tests for all four: `simulator/web/test/open_choices.mjs` (defaults equal the renderer's, export and the config.yaml line through
`picks.py edit_yaml` on a copy of the text), `open_choices_e2e.mjs` (headless page on a scratch bridge: the controls render, a click
applies live, nothing is saved), brain `config::load_tests::the_picked_punch_fx_line_reaches_the_punch_look`. What none of them shows:
how the ring and a capped flash look on the real strip, which is the decision for 7.12.

### Punch v2 (`led/src/punch_v2.rs`, Yarden 7.12; the default punch since 8.12)

The port of the lab prototype `simulator/web/lab/punchv2.js` (lab commits 4172952, 40a55df). **Since 8.12 it is THE punch** (Yarden: "remove the
descending light after a punch; only a rising light: a flash, then the ring that rises"): `led.punch_fx.v2` defaults to 1 in the Rust
(`PunchV2Look::default`), the sim (`punch_fx_v2` def 1) and the lab. `led.punch_fx: {v2: 0}` (Controls: "Punch v2: the new punch" off) brings the
old punch back (flash, rise column, echoes, falling timing segment); with it off every wire frame is byte-identical to before the port, and the tests
of the old look (`golden.txt`, the stage tests) set it off explicitly. `rise_shape` does nothing while v2 is on. On: a punch is a short flash
(hold 60 ms + fade 30 ms, level `v2_low` .35 to `v2_high` .68 by power), a white ring climbs from LED 0 through the dance to a height set by the punch's power (9.12 third round: 0.40 of the strip for the weakest counted punch (0.30 until 10.12) up to 0.85 at power 100; the look of the ring that used to come down from the top, mirrored: 300 ms = `v2_beat_ms`, eased out, 3 LED wide, 8 LED trail, the same at every power; weak punches have it too since the third round), the dance then lives under that height for 5 s ("Ring height and dance level" below), the
dance is kicked on the punch (`v2_kick_size` .6, `v2_kick_ms` 300) and dimmed toward `v2_full_dim` .2 as the meter fills past
`v2_full_from` .8, every 5th punch in a streak (`v2_combo_n`) starts a 500 ms scene-colour wave with no white. Five kinds: weak, medium,
strong, beat, combo. The tier is the punch's own power (>= 75 strong, >= 40 medium, the lab's `powerKind`), never the host's `strong` flag: the brain passes the flag only with the strong accent and the sim's `BrainLeds.punch` never does (test `punch_v2_tier_does_not_depend_on_the_hosts_strong_flag`). A punch inside an earlier flash window starts no new flash. No echoes, nothing descends after the rise.

**Ring height and dance level (Yarden 9.12, third round: "right after a punch there is the light flash, then a ring rising according to the punch power,
stronger rises higher, and below where the ring reached is the threshold of the dance for X seconds, maybe five").** The flash is unchanged. The ring
ends at `ring_top(intensity)` = `v2_ring_lo` (0.40 since 10.12, Yarden: "low ring height a bit higher", the strip looked too dark after weak punches; 0.30 before) of the strip at the weakest counted punch (scored intensity 20, `punch_v2::RING_POWER_LO`) up to
`v2_ring_hi` (0.85) at 100, linear between, times `v2_height` (1); its centre ends on LED `ring_top x 179`. When it arrives (punch + flash 90 ms, 54 ms
weak, + `v2_beat_ms` 300 ms) that height becomes a **hold** in `punch_v2::DanceLevel`, which lives in `ArenaScene` (one for all strips, fed with the
frame's punches in `begin_frame` like the activity meter): each hold glides in over 0.15 s (`DANCE_RISE_SEC`), holds until `v2_dance_hold` (5 s) after
the arrival and eases out over `v2_dance_ease` (1 s), both smoothsteps. The **level** is the highest of height x envelope over the live holds, the
**weight** the highest envelope, so with several punches each holds its own height for its own 5 s, the level is the highest live one, it glides up
when a higher ring arrives and down to the next live hold (or to the no-punch dance) when one ends, and a weak punch never lowers a strong one's
hold. With v2 on, this replaces the activity meter's background as what sets the dance height: the host (brain `begin_beat`, sim
`BrainLeds.meterBeat`) moves the beat style toward `meter::dance_targets(min_lit, level)` by the weight (wasm `v2_dance()` =
`[level, weight, lift]`, `v2_dance_targets()`): the `beat_targets` of a full meter with the dance's heights (`floor`, `danceFightLo`,
`danceFightLoPunch`, `danceFightHi`) all at the level, so the dance's light fills up to it. The boost floor is
`beat_lift(weight)` and, as the weight falls, the boost that lift held up is released with it (`BeatLayer::set_v2_dance`), so the dance is the
no-punch dance when the ease ends. **The bounce (Yarden 9.12, fourth round: with the dance filling its area under the level he could not see it dance).** `v2_compose`
cuts the dance at `cap = c + (1 - weight) x (1 - c)` with `c = level - drop`: the dance's light is full up to 1.5 LEDs under `cap x 179` and gone from
half a LED above it (the whole strip at weight 0). `drop = dance_swing(level) x (1 - pulse)`: `dance_swing` = `v2_dance_gap` (0.2), at most half the
level (`DANCE_SWING_SHARE`; a 0.30 level rests at 0.15), and `pulse = punch_v2::beat_pulse(since, period)` = 1 on a beat of the song's grid,
`exp(-since / (0.35 x period))` after it (`DANCE_PULSE_FALL`). The host hands the beat in every FIGHT frame before the compose: brain
`BeatLayer::beat_phase` -> `ArenaScene::set_v2_beat` in `begin_beat`, sim beatlayer.js `beatPhase` -> wasm `set_v2_beat` in `BrainLeds.render`
(seconds since the last beat at or before the music position less the latency, and that beat's length; no grid / no music / before the first beat =
NaN = pulse 1, no swing; the golden `beat_dance_golden.json` checks both phases and the cut bit for bit; wasm `v2_dance_cap()` reads the cut). So the
strip's top rests `v2_dance_gap` under the level between beats and jumps up to the level on each beat. Why a cut and not the dance's own heights:
with only a larger gap (0.3) the strip stayed pinned at the level at low levels and in the dance mode, because the instruments mode's kick flash
(`kickH` 0.6 of the strip), its hi-hat shimmer and bands are absolute heights, and the punch boost (the hold's lift 0.6) moves the dance mode's
beat peak toward the whole strip, all cut at the level; at power 100 the wave glow's own lift did not reach the level. The base frame (fight look,
explosions), the flash, the rings and the combo wave are not cut. The activity meter still runs: its background still
dims the dance and lowers the flash at a full meter (`v2_full_from`, `v2_full_dim`) and gates the effects table. Without punches the weight is 0
and every frame is byte-identical to before (d8d14b8); v2 off uses the meter as before. Numbers (sim BrainLeds, strip = per-LED max over the five
columns, `dance_ring_level.mjs` F, Doom at 40 s and RATM at 30 s, during the hold, drums 2 and 3 alike): power 100 (level 0.85) rests at 0.66-0.67
(10th percentile), median 0.69, peaks 0.84-0.85; power 75 (0.68): 0.49 / 0.52 / 0.68; power 50 (0.51): 0.32 / 0.36 / 0.51; power 30 (0.37):
0.20 / 0.23 / 0.37; per beat the top moves 0.16-0.18 of the strip (median over the beats), at the level on 92-100 % of the beats. Before (fc462ea,
gap 0.05): 0.006-0.04 per beat, the strip a steady bar at 0.84-0.85 (power 100) and 0.50 (power 50). Power 100 every 0.2 s: the cut rests at
0.665, the final strip above 0.87 only in flash frames (117 ms at most). Keys: `v2_ring_lo` 0.1..1, `v2_ring_hi` 0.1..1, `v2_dance_hold` 0..30 s,
`v2_dance_ease` 0.1..5 s, `v2_dance_gap` 0..0.5 (default 0.2, was 0.05 with a range to 0.3); lab: Punch v2
tab, groups "טבעת" and "גובה הריקוד אחרי הטבעת" (`v2RingLo` ...). Note: the weakest punch's level (0.40) is below the no-punch dance's beat peaks
(about 0.5 in the instruments mode), so a weak punch makes the dance smaller for 5 s, as asked ("below where the ring reached"). Every stage
starts with no beat boost in the sim (`BrainLeds.enter` zeroes the beat layers' boost and the lift, 9.12 fourth round; the brain builds its beat
state per FIGHT): a punched FIGHT's boost used to leak into COOLDOWN, WARMING and the next FIGHT (`dance_ring_edges.mjs` S3: 301 of 359 frames,
up to 225/255 apart at fc462ea; byte-identical to the no-punch run now).

**How it is composed.** The dance is drawn outside the led crate (brain `BeatLayer`, sim `beatlayer.js`), so with v2 the host takes the
base frame (`render_strip` / wasm `render_base`), draws the dance over it, then calls `v2_compose` (wasm `punch_v2_compose`; brain
`wled_manager.rs`, sim `brainleds.js`). The old duck of the dance is off. `FightFx` then draws no flash, echoes, rise or sparks; the
bar-full explosion stays. Every other `v2_*` key is clamped to the lab slider's range; an unknown key or non-finite value is refused
like any punch_fx key.

**Turn it on / off.** It is on by default (8.12). Simulator: Controls, "Punch v2: the new punch" (`punch_fx_v2`), plus "Punch rise: shape" `punch_fx_rise_shape` 2 for his
look. The PC engine takes the same as a command on `/live/ws`: `{"type":"cmd","cmd":"tunables","values":{"punch_fx_v2":1,"punch_fx_rise_shape":2}}`
(a remote page's Controls send it); "Save my picks" then writes the `led.punch_fx` line. Station: `shadow-warrior-brain config set led.punch_fx '{"v2":1,"rise_shape":2}'`
or a `punch_fx: {v2: 1, rise_shape: 2}` line in the `led:` section of config.yaml.

**rise_shape under v2.** In the lab v2 draws the old rise column and ring only through `v2DescCol` / `v2DescRing` (not ported), so "both"
equals 0 and 1 there; the game does the same: `rise_shape` is accepted and has no visible effect while v2 is on. `rise_snap` does not
apply either. `flash_guard` still applies to v2 flashes (a game addition: cap `flash_guard_amp`, at most `flash_guard_per_sec` starts).

**Differences from the lab, on purpose.**
* The game's punch has the scored intensity, not the raw power: they are equal at timing 1, with a timing bonus the flash is slightly brighter.
* The beat kind needs a beat distance: the game has no beat detector, so the host gives the distance to the nearest beat of the beat grid
  (brain `BeatLayer::beat_distance_ms`, sim `BrainLeds.beatDistanceMs`, `inputs.beat_for_next_punch`), one-shot per punch, compared with `v2_beat_win`, which defaults to 0 since 9.12 (no punch counts as on the beat: no ring ever travels down; set 60 to bring the beat kind back). `v2_beat_win` only chooses the punch's kind (one more ring from the top, and the kick's size, 0.85 of a strong one); scoring, the timing bonus, sounds and the beat dance do not read it.
* Not ported: the lab's forced kinds (no input for them), the old column and ring under v2 (`v2DescCol`, `v2DescRing`), echoes. Ported
  but off: `v2_desc_seg` (timing segment) and `v2_desc_table` (effects-table accents).
* Fast bursts: with the flash window v2 starts about 10 flashes a second at 50 ms punches; `flash_guard` caps this at 3.

**Checks.** `simulator/web/test/punch_v2_parity.mjs` (lab `renderV2` vs the wasm per kind, two strong punches 50 ms apart, every slider,
a hard combo at full meter; tolerance 2e-3, measured worst 1.3e-5), `punch_v2_off_identical.mjs` (v2 off, every `v2_*` knob set: 68 cases
byte-identical to the commit before the port), `punch_v2_behaviour.mjs` (whole-strip cover per kind at 240 fps: 50 / 83 / 83 / 83 ms,
two strong punches 50 ms apart 83 ms, no echoes, ring monotone, dance visible in a hard combo at full meter, edge inputs without panic),
`punch_v2_e2e.mjs` (engine page on a scratch bridge with a real song), Rust `punch_v2::tests`, `stage_tests::the_open_choices_change_nothing_until_switched_on`,
`config::load_tests::the_punch_v2_line_reaches_the_punch_look`, `arena::tests::punch_v2_is_the_default_and_can_be_switched_off`; the "no descending light" measurement of 8.12: `punch_no_descent.mjs` (pre-bridge frames, punch overlay by difference with a run without the punch) and `punch_no_descent_e2e.mjs` (page frames and the bytes at a fake WLED behind a scratch bridge). **Beat kind (7.12), off by default since 9.12 (Yarden 8.12, no descending light):** a punch within `v2_beat_win` of a beat sends a second ring DOWN from the top to meet the rising one in `v2_beat_ms` 300 ms; `v2_beat_win` now defaults to 0, so an on-beat punch is rendered exactly like the same punch off the beat (about 3 of 10 punches with music were that kind). The tests `punch_no_descent*.mjs` assert zero downward travel on and off the beat and check that `v2_beat_win` 60 brings the kind back. The dance's kick (300 ms, taller and brighter) and the activity boost relax back to the normal dance, which is the dance returning to its size, not a travelling light. **Ring look (9.12, Yarden: "the ring that went down before looked better than the ring that rises now"):** the medium and strong ring is the old beat kind's descending ring mirrored, so the rising ring and the beat kind's lower ring are one picture: `v2_beat_ms` (300 ms, was 223 ms medium / 116 ms strong) to `0.5 x v2_height` of the strip (was 59 % / 87 % of it; since the third round of 9.12 to its power's height, 0.30..0.85, and with `v2_ring_lo` = `v2_ring_hi` = 0.5 it is exactly the mirrored ring again, which is what the mirror tests now set), width `v2_thick` at every power (was 1.6 x wider when strong), eased out. The keys `v2_strong_thick` and `v2_fast` are gone. Test: `punch_ring_mirror_wire.mjs` (the bytes at a fake WLED: head position and width per frame equal the old descending ring mirrored) and `punch_v2::tests::the_rising_ring_is_the_old_descending_ring_mirrored_at_every_power`. What none shows: the look on the real strip and the brain's own
`wled_manager` composition on the station (only its compile and the shared `v2_compose` are tested).

### Activity meter (`led/src/meter.rs`, FIGHT, Yarden 5.12)

A hidden meter in `ArenaScene` (so brain and sim fill it identically) that fills with sustained punching and drains when it
stops. Its level grows the background (the beat dance) up the strip. Since 6.12 the extra effects over the base punch come from the
effects table ("FIGHT punch look from the lab" above), not from the tier; the tier only moves the punch palette at tiers 2 and 3
(`led.meter_max_tier` must stay 1). Rules and tiers: docs/GAME.md "Activity meter". Mechanics:

- `ArenaScene::begin_frame` gives the frame's pending punches to `ActivityMeter::punch` (activity += (intensity/100)^2, a
  1.5 s time constant; `Punch::power` there is the scored intensity, `max(power, 20)` x the timing bonus, at most 100), queues the accents the effects table adds (`LiveInputs::on_accent`, after the punch's own role accents; the
  `AccentLayer` starts them at the top of the ring, after the flash), then `advance(dt)`: the level climbs toward
  activity / 2 by at most `1 / led.meter_fill_sec` per second and falls by at most `1 / led.meter_drain_sec`; tiers at
  0.2 / 0.5 / 0.8 with 0.05 hysteresis, capped at `led.meter_max_tier` (default 1). Activity has no cap, so after very
  hard punching the target stays above the level for a while and the drain starts late: power 90 every 0.45 s holds a full
  level about 0.5 s after the last punch (tier 0 at about 3.4 s), power 100 every 0.3 s about 1.2 s (tier 0 at about 4.1 s).
- Palette: `Inputs::palette` (`[arcade, storm]` weights, 1 s linear crossfade) makes `FightFx` mix its ring and strong
  colours with `meter::ARCADE` (green ring, yellow strong) or `meter::STORM` (blue ring, ice-blue strong). `[0, 0]` leaves
  the style's own colours.
- Background: `ActivityMeter::background()` (0 at max tier 0) is its own follower, not the level (Yarden 6.12): a punch of
  power `meter::FULL_POWER` (30)+ restarts a `FULL_HOLD_SEC` (1.25 s) window; inside it a linear value climbs by
  `1 / led.fullstrip_sec` per second, after it falls so it is empty `led.fullstrip_drain_sec` after the last punch;
  `background()` is its smoothstep. It moves the beat style fields in `meter::beat_targets(led.fullstrip_min_lit)` toward their
  full-strip values (`floor` `meter::REST_HEIGHT` 0.8, `pump` 1, `rest` min_lit/2, `kickH`, `zoneTint` 0.85, `danceFightLo` and
  `danceFightLoPunch` 0.8, `danceFightHi` 1, `danceFightDim` 1, `danceFightBeatDim` and `danceFightBed` min_lit: the dance rests at
  80 % of the strip and peaks to the whole height on beats and kicks (Yarden 9.12: "never fill the bar all the way with the dancing
  lights, you can't see them"), no dark column between beats; in the wave modes (`drum_hits` 0-2) the glow is `floor + max(0, hit - liftKnee) x
  (reach + boostReach x boost) x column factor` (`liftKnee` `meter::LIFT_KNEE` 0.4, `reach` `meter::REACH_FULL` 0.45, `boostReach` 0.15; the knee is 0 and
  `reach` the style's own below a full strip, so a strip without punches is the old frames byte for byte): only a hit's strength above the knee
  lifts it, so a strong beat or kick still takes the strip to the top for ~0.1-0.25 s and the glow is back at 80 % after it. Before (9.12 first round)
  the glow followed the hit's whole slowly decaying strength: the strip is the per-LED MAX over the five columns, so on a busy song some column
  (most of all the melody column, x1.6) was always a little above 80 % and its soft edge kept the top LED dimly lit for seconds;
  in dance mode the beat peak is the song's energy height `0.55 + 0.45 x energy`, so a calm section peaks below 1), sets
  the dance's fallback colour to the tier palette (`meter::beat_fallback`), keeps its punch boost at least `0.6 x level` and
  lifts the punch duck to `0.85 x level` (`meter::duck_with`). Brain: `BeatLayer::set_activity` from wled_manager
  `begin_beat`; sim: `BrainLeds.meterBeat` sets beatlayer.js's style object and boost (beatlayer.js untouched; the targets
  come from the wasm `meter_beat_targets(min_lit)`; the brain/sim parity at a full and a half strip is in beat_dance_golden.json). At level 0 and fire the style is exactly the one it was built with. Dance mode
  (`drum_hits` 3) grows and bounces through the `danceFight*` fields, but its colours are beatlayer.js's `DANCE_PALETTES`
  (no hook), so they do not follow the tier palette.
- Calm on hardware: `meter::BackgroundEnvelope` eases the dance's light (the frame after the beat layer minus the frame
  before it) per LED and channel, attack `ENV_ATTACK_SEC` 35 ms, release `ENV_RELEASE_SEC` 110 ms, a rise of at most `ENV_MAX_RISE_PER_SEC` (5/s, 42/255 per 30 fps frame), blended in by level
  (full from 0.2; level 0 = the raw frame, today's look). Brain: wled_manager `render` around `draw_column_bytes`, one buffer
  per (controller, strip), skipped while the flash holds; sim: `BrainLeds` around `drawBeat` through the wasm
  `BackgroundEnvelope`. `danceFightBeatDim` goes to 0.45 at a full meter (a dip, not a blackout). Without it a full meter
  stepped 81 % of the strip by more than a quarter in one frame in dance mode; with it none. The rise limit (6.12) fixes the
  beat jump after a flash at a full meter (`drum_hits` 2): steady punching holds the beat layer's punch boost at its cap
  (pump about x2.9), the full meter has spread the dance over the whole strip, and the 35 ms attack passed 61 % of that
  strip-wide beat step in one frame, so 77 % of the strip jumped by a quarter right after the flash; with the limit 9 % (0 % on the
  solid-column rise, 32 % there without it; since the full-strip background's lit floor it stays at 0 % either way, and
  `meter::tests` checks the limit itself)
  (`meter_strip::drum_hits_two_beat_step_after_the_flash_at_a_full_meter`, which also checks the beat still swings the strip
  mean by at least 12/255).
- The rise (the older soft column, `led.punch_fx.rise_look` 1; the 6.12 default is the lab's solid snapped run, "FIGHT punch look from the lab"): `BaseLook::Comet` ("base", also `base_white` / `base_amber`) draws one solid column from LED 0 to the head
  (Yarden 6.12, "a solid line, without segments"): brightness `COLUMN_BODY` (0.5) at LED 0 up to full at the punch's top height,
  set by the LED alone, never by where the head is, so frames merged by per-LED max (the home strip is the max of the sim's
  five columns, whose rises start up to 80 ms apart, and of the frames the sim folds into each <= 35 fps send) are exactly
  the column of the highest head; the head has a `COLUMN_EDGE` (1.5 LED) soft edge, so it moves between LEDs smoothly. Until
  6.12 it was a 6-LED ring that jumped 20-70 LEDs a frame and came out on the wire as 2-3 rings per frame (power 95: LEDs
  51-56, 84-91 and 105-111 in one frame). `FightFx` reports the column's top (`RiseTop`, `ArenaScene::rise_top`) so tests can
  tell it from the background. Test: `fight_fx::tests::the_rise_is_one_solid_column_from_led_0_to_its_head_on_every_frame`
  (30 fps and 60 fps folded to 30). It fades in over its first 50 ms after the flash (`RISE_IN_SEC`; at full strength at once it broke the flash's one-colour frame on the wire,
  where the sim engine folds an unsent frame into the next by per-LED max; a continued combo rise does not fade in); it goes up
  to the power's height and comes back down, an overlay over the background (the beat is added on top, ducked while it plays).
- Readouts: wasm `LedRenderer.meter_level/meter_tier/meter_palette/meter_background`, sim `BrainLeds.status().meter`.
- Tests: `meter::tests` (fill / drain curve, one hit, tier times, idle drain, max tier), brain
  `wled_manager::meter_strip` (the realtime path's colours, tiers, background growth, and `meter_background_is_calm_frame_to_frame`: at most a 90/255 step per LED and 10 % of the strip stepping by a quarter between two background frames), `simulator/web/test/meter_e2e.mjs`
  (bridge frames). Time strips (x = time, LED 0 at the bottom, meter level under it in the tier's colour):
  `METER_STRIP_OUT=<dir> cargo test render_meter_time_strips -- --ignored`, then `ffmpeg -i x.ppm x.png`.

### Flicker on the real strip (6.12)

The sim looked calm while the strip flickered: the strip has about 26 levels per channel (bus brightness 37), so small
per-frame changes and the bridge's temporal dither read as blinking. Four parts, each measured on the wire (bridge UDP to a
fake WLED, punches every 0.45-1 s over music, 20 s windows; blinks and shimmer per LED per second, flickRMS the frame-to-frame
level change):

- **Flash 130 ms** (`led.punch_flash_ms`, was 80): one longer flash instead of a flash plus bright echoes. On the wire the
  one-colour run from each hit is 134 ms (median; 10-90 % 101-168: the sim's 60 Hz frames fold into about 30 sends).
- **Echoes** (`led.echo_zone` %, 100; `led.echo_fade_ms`, 120): a strong punch's echoes cover that share of the strip from
  LED 0 and fade over `echo_fade_ms` as a layer instead of flashing the whole strip on and off (0 = the old block echoes,
  which are takeover frames). `layers/fight_fx.rs` `echo_zone_share` / `echo_fade_sec`.
- **Output smoothing** (`led.out_release_ms`, 60; `smooth.rs` `OutputSmoother`), FIGHT only: per LED and channel the
  output rises at once and falls with a 60 ms release (a duty time constant of about 27 ms on the strip). Brain:
  wled_manager's realtime loop, one per controller after `Scene::render`, release 0 outside FIGHT; sim: live.js on the frame
  it sends (`smoothHere`, set by main.js in FIGHT). A one-colour lit frame (the takeover flash) and the frame after it pass
  through and reset the envelope: with the full-strip background a beat channel brighter than the flash colour otherwise
  stayed in the flash's first frame, and the release left a dim one-colour tail after it (punch_flash_e2e caught both).
  SHOUT and WARMING go out as drawn (shout_wire_e2e checks them byte for byte), so the white/yellow/red flicker is untouched;
  measured through the envelope before that choice, a white/red toggle at 6-10 Hz kept 78-85 % of its swing at 60 ms and
  54-64 % at 120 ms. The meter's `BackgroundEnvelope` runs before it on the dance only.
- **Spatial dither** (bridge.py `--dither spatial`, the default since 6.12): a level between two strip steps is spread over
  neighbouring LEDs that hold still, instead of each LED toggling between the steps every frame (temporal, the old default:
  14-17 toggles per LED per second over the full-strip dance; spatial: 0). The bridge logs "WLED <host>: spatial dither, ..." at start.

Before/after on the wire, origin/main c969bb2 (full-strip background, column rise) -> this change (drums 3 = dance,
drums 2; mixed = 28 punches of power 23-100 over 30 s, heavy = power 90+ every 0.45 s; flash = median per hit):

| scenario | blinks | shimmer | pulses | flickRMS | dither toggles | flash ms |
|---|---|---|---|---|---|---|
| mixed, drums 3 | 6.17 -> 4.17 | 12.53 -> 6.30 | 4.87 -> 3.13 | 0.164 -> 0.123 | 15.3 -> 0 | 100 -> 134 |
| mixed, drums 2 | 6.37 -> 4.25 | 9.30 -> 7.06 | 5.49 -> 3.54 | 0.148 -> 0.092 | 16.5 -> 0 | 100 -> 134 |
| heavy, drums 3 | 8.32 -> 3.61 | 10.44 -> 4.85 | 8.51 -> 3.08 | 0.205 -> 0.117 | 14.0 -> 0 | 101 -> 135 |

Simulator-only tunables from the same work (defaults change nothing): `sim.out_floor` (dim floor before the send) and
`sim.hat_sparkle`.

### Preset moments (`led/src/presets/moments/`, sim and PC engine only, off by default)

Each preset's idle look, fight start ("open") and victory finale from the simulator's design sandbox
(`presets.js` `idle` / `open` / `victory`), ported 5.12 so Yarden can try them on the live strip through the sim
engine. `moments::MomentArena` (wasm: `MomentRenderer`) draws one on every strip; the open and the victory play
over the preset's own FIGHT ambient (the open kicks its rage like the sim), with the same 0.72 frame cap.

| Preset | Idle | Fight start (s) | Victory (6.5 s: crimson freeze and shatter, build, climax 2.4 s, golden afterglow) |
|---|---|---|---|
| Neon dojo | neon outline, a slow chaser walks column to column | lines zip up column by column, then all flash (1.6) | racing neon chasers |
| Storm | distant sheet lightning | darkness, one huge bolt, then the dark sky (1.7) | a storm of bolts |
| Retro arcade | insert coin: blinking blocks, scanline sweep | READY? blinks, then FIGHT! blocks fill (1.8) | block power-up |
| Ice / ghost | ghost wisps and frost twinkle | the columns freeze, then the ice shatters (1.8) | ice crystals, cold crest |
| Inferno | lava lamp | eruption from the floor (1.8) | fire fountains |

Nothing in `ArenaScene` or `wled_manager` uses them: STANDBY stays the red breath (`led::standby`), the brain has no
knock-out, and the SHOUT / FIGHT frames and `golden.txt` are unchanged. In the simulator (and so on the strip the
PC engine drives) they are behind **All controls > LED effect preset > Preset idle, fight start and victory**
(`leds.moments`, off by default; the Fight start / Victory light switches gate theirs). The idle look uses the
pinned preset, or in random mode the last preset SHOUT / FIGHT showed; the classic pin has none.

Differences from the sim: the brain draws one column per strip, so the neon idle chaser walks across
`columns_total` columns (5) instead of 4, retro's idle colours repeat every 4 columns, and the Size / Speed /
Intensity / Colour-shift tunables are not ported. The sim's `proposal` preset (violet breathing, suck-in burst,
fountain finale) is not a brain preset, so it has no moments here.

Tests: `presets::moments::tests` (every preset and moment lights every column, frame cap, lengths, determinism,
the victory's crimson start and golden end, reversed strips); `simulator/web/test/preset_moments.mjs` renders each
one in the page (IDLE, WARMING, open, FIGHT, victory) and checks every column is lit.

### Heavy signatures (`led/src/presets/signatures.rs`, off by default)

The six heavy-punch signatures of the simulator's proposal preset (`simulator/web/js/hitfx.js`, drawn by
`wled.js` `fx_thunder` .. `fx_nova`), ported to the brain behind one config flag, **`led.heavy_signatures`
(default `false`)**. Off, a heavy punch draws the preset's own heavies (or the classic white-hot pulse); the
frames are byte-identical to the build before the port (golden lines 1-16 unchanged). On, every heavy punch
(power >= 75, the tier the presets and `PunchStyle::hook_max` already use) draws one of:

| Signature | Look |
|---|---|
| THUNDER | blue-violet bolts strike whole columns one after another (3 to 5 by escalation, the first on a middle column), jagged segments with white cores, an arc spilling to the outer neighbour |
| GOLD RUSH | gold flash at the impact height, then a spark fountain per column that rises, falls back and fades on the floor |
| SHATTER | crimson flash over every column, then each column breaks into shards that fall away with dark cracks and hot edges |
| STROBE | 3 to 5 colour pops alternating the inner columns and the outer ones, black between pops, a fading afterglow |
| SPLIT | acid-green fronts split up and down from the impact height, inner columns first, outer 0.1 s later, then an echo |
| SUPERNOVA | blackout beat (only the middle column holds an ember), then an explosion with a white front and a rainbow fringe |

Each also sends the sim's tinted shockwave up from the floor, and deep in a combo leaves its colour on the
column tops (the crown). The pick follows the sim: never the same one twice in a row, THUNDER, SHATTER and
SUPERNOVA weigh `1 + 2 esc` (escalation from the combo and rage), the length grows `x (1 + 0.3 esc)`. Jabs and
hooks do not change. It works in every preset (the preset's ambient and jab/hook effects stay;
`PresetLayer::with_signatures`) and in the classic fight (`SignatureLayer`, blended `DimAdd` over the ember,
pulses and ripple: its alpha darkens the scene for the blackouts and strobe gaps, then it adds its light).

Differences from the sim (5 x 180 per strip instead of 4 columns drawn together): every random choice is a
pure function of the punch's seed, so all strips agree (which columns THUNDER strikes, each column's sparks
and shards); "inner" is `bag_distance <= 0.5` (columns 1-3 of 5), the middle column(s) are the centre one of
5 or the two of 4; the 0.72 brightness cap is per strip (classic: on the signature light only). Not ported:
the arena moments (hit-stop, rings, labels) and the per-signature sounds, which are sim-only.

Cost: no allocation per frame (fixed fx list, stateless hashes; `signature_layer_reuses_its_buffers`); a
signature frame costs about what a preset heavy costs (`presets::tests::render_cost`).

**Enable after the event (from 2026-12-10).** The flag is frozen off until the 9 Dec 2026 event. Then, on the
station (service stopped, as for any `config set`):

```
cd /opt/shadow-brain && ./shadow-warrior-brain config set led.heavy_signatures true
```

and start the service again (the LED config is read at start). `false` turns it off. In the simulator the
**Heavy punch signatures** tunable (section "LED look", key `heavy_signatures`) drives the same flag in the
wasm renderer, so the sim shows the brain's signatures 1:1 (and exports `led: heavy_signatures: true`).

Tests: `led/testdata/signatures.json` (20 heavies, some after quick combos) with the flag on gives the
`fight <look> heavy-signatures` lines of `golden.txt` through the brain's realtime path, the crate and the wasm
build (`led_parity.mjs`); `presets::signatures::tests` check that the script reaches all six in every look,
the strips agree, and each signature's key moments. Filmstrips:
`LED_PREVIEW_OUT=<dir> cargo test -p shadow-warrior-led render_signature_strips -- --ignored`.

### Beat layer (`src/led/beat/`, on by default since 5.12)

Card 930: in FIGHT the lower lights dance to the music's beat and punches make that dance bigger. A port of the
sim's `BeatLayer` (`simulator/web/js/beatlayer.js`, wave path and riff lead): since 5.12 the brain drives the strip at
the event, so it runs the sim's default **beat dance 2 (strong)** with Yarden's saved **drum hits 2 (instruments)**. It
only adds light on top of the FIGHT frame, after the preset and the punch effects: a glow at the floor of every column
that pumps on each beat (inner and outer columns take turns) and a band that runs up from the floor; in instruments mode
each column is one instrument in its own colour (kick ember flash, snare ice streak, melody violet band, hi-hat gold
shimmer) over a faint shared pump, and a strong kick on an accented beat lights every column. Tracks whose grid has
`lead: riff` (Walk, Break Stuff, Dragula, RATM, Metallica) pulse on the guitar riff and dim while the guitar stops. A
`PunchDetected` raises `boost`, which makes the pump brighter and taller for ~1.5 s. While a punch's flash, rise and fall
play, the whole layer **ducks to 10 %** and comes back over 0.25 s (the sim's `punchDuck`). The colour is the slow
average of the column's own lower lights (ember when they are dark).

| Key (`led:`) | Default | Meaning |
|---|---|---|
| `beat_layer` | `true` | Draw the layer in FIGHT. Off = the FIGHT frames are byte-identical to `golden.txt`. |
| `beat_dance` | `2` | The sim's "Lights dance to the beat": 1 wave, 2 strong, 3 subtle. 4 flash, 5 mix, 6 smooth are not ported: drawn as 2, logged. |
| `drum_hits` | `2` | The sim's "Lights hit with the drums": 0 off, 1 all together, 2 instruments, 3 dance (whole columns in patterns; in FIGHT they pump with the beat, punches raise them, as sim c1b8df7). Others: no drum hits, logged. |
| `beat_latency` | `0.0` | Seconds the speaker plays behind the player's position (the sim's `BEAT_STYLE.latency`). A wired output needs ~0; **Bluetooth needs about 0.15-0.25 s, to be measured on the station** (raise it until the pump lands on the kick you hear). |

The simulator's "Save my picks" writes `beat_dance` and `drum_hits` here (simulator/live/picks.py). The beat times and
drum / riff hits come from `<music.playlist_dir>/beats.json` (`music/beats.py`), copied next to the MP3s like
`segments.json`; it is read at start. The play position comes from the music manager's lock-free clock (docs/MUSIC.md
"Play position"). No music, or a file without a grid = the layer draws nothing. On the station, after changing a key
(service stopped): `./shadow-warrior-brain config set led.beat_latency 0.2`, then start it again.

Differences from the sim: the brain draws strip by strip (`draw_column` per `ColumnLayout.column`), with the frame-wide
part (beats and hits crossed, pump, bands, boost, riff gate) advanced once per frame; a new FIGHT starts a fresh layer
(the sim keeps its boost and colour across fights); the duck scales beat and drum hits together (the sim scales them as
two layers by the same factor). The layer lives in the brain, not in the `led` crate, so the sim's wasm build is
unchanged; the sim keeps its JS original. The beat does not draw over COOLDOWN (the sim's jukebox beat over IDLE /
COOLDOWN is not ported).

Tests: `led/testdata/beat_golden.json` is made by the sim's own layer (`node brain-rs/led/testdata/beat_golden.mjs >
brain-rs/led/testdata/beat_golden.json`: 11 scenarios, modes 1 and 2, drums 0 / 1 / 2 on Doom, the riff lead on Walk and
Metallica, a seek, silence, punches, latency, 5 columns, gain 0.1); `led::beat::layer::tests` match it within one byte
per channel (today: exact). Dance mode (drums 3) has its own `led/testdata/beat_dance_golden.json` (`node
brain-rs/led/testdata/beat_dance_golden.mjs > ...`: 7 scenarios on whole tracks, FIGHT and jukebox, drops, the riff lead,
a seek back, silence, latency, 5 columns, the duck, a grid without energy); the brain matches it byte for byte, and
`fight_dance_swings_with_the_beat_and_punches_raise_it` checks the FIGHT pump (Doom 40-70 s: every beat swings >= 0.12 of
the strip, today 0.18 minimum; mean height 0.24 without punches, 0.56 with; the jukebox stands taller). `wled_manager::led_golden` checks that the flag off leaves the frames byte-identical to
`golden.txt`, that on it only adds light at the floor, only in FIGHT with music and a grid; `stage_port::
the_beat_ducks_under_a_punch` checks the duck.

### Shout meter latency budget (event to strip)

`ShoutLevel` -> bus -> realtime loop is not buffered: the loop drains the bus with `try_recv`
at the top of every tick and `LiveInputs::on_shout_level` hands the value to that same frame.
The loop runs at `wled.udp_fps` (30 default, 33 ms/tick, `Skip` on overrun), so the added
wait is uniform 0..33 ms (mean ~17 ms), then one render (<1 ms) and one UDP send.
Onset to strip: front-end frame 16 ms + audio callback/stream chunk (device buffer; the
station sends its own chunks) + event publish (every 2nd frame, 0..16 ms) + tick wait 0..33 ms
+ Wi-Fi/WLED (a few ms, WLED applies realtime frames on arrival). Roughly 35-70 ms plus the
audio buffer. Raising `udp_fps` to 60 would cut the tick wait to ~8 ms (not tried; Wi-Fi
packet rate doubles). The loop is **30 fps, not slower**.

All colours and timings live in style structs (`EnergyBarStyle`, `ShoutGlowStyle`, `ShoutMeterStyle`, `EmberStyle`,
`PunchStyle`/`TierStyle`, `ShoutRippleStyle`, `FightStyle`).

## Status

- Built and tested: compositor, `EnergyBar`, `ShoutGlow`, `LiveInputs` (event smoothing).
- **Shout is wired**: `wled_manager`'s realtime loop renders `led::scenes::warming(len)` (the scene function keeps its old name) per
  strip (rebuilt when the device reports a different LED count) at `udp_fps`, using real
  `dt`. Inputs come from the event bus: `EnergyChanged` -> `energy / max_energy` clamped to 0..1 (it carries the active
  bar: SHOUT bar, then the FIGHT bar from 0 once the fight starts);
  `ShoutDetected` -> `shout = max(shout, intensity)`, decaying with tau 0.35 s per frame.
  Frames are sent every tick even when nothing changes (WLED realtime timeout is 2 s).
  Verified by tests, the filmstrip and the browser simulator (brain mode); not yet seen on a strip.
- **Fight is wired**: `Scene::Fight` in `wled_manager` renders one `FightScene` per strip,
  fed by the same event drain as shout plus `PunchScored { intensity }` (0..100, the awarded points as a share of the
  strongest punch, published by the arena manager; a normal punch is 20, a power-100 punch 100). `Event::FightBarFull
  { n }` (FIGHT bar filled and reset) is the cue for the explosion (`Inputs::burst`, 5.12; it used to cut the preset). Leaving
  FIGHT: the next state's effect is an HTTP effect, which stops the realtime task (cooldown's
  built-in Fire takes over). Verified by unit tests, a UDP integration test
  (`fight_punch_pulse_reaches_the_inner_strip_first`), the filmstrip, and by eye in the browser
  simulator (brain mode, 4 columns x 180 LEDs, `simulator/live/live.py brain --layout ...`);
  not yet seen on a strip. Not done: music layer.
- Controller power limit (`maxpwr` 1000 mA) is unchanged until the strip's PSU rating is known.
