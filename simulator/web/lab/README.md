# LED effects lab

Iterate on one strip stage at a time in plain JS, see it on the real strip, then port the result to `brain-rs/led` (Yarden 6.12:
"quick and dirty first, then implement properly").

## Run

- Live: `https://yarden-omarchy.tailca6b5d.ts.net:19400/simulator/web/lab/index.html` (served by the 8091 bridge, like the phone panel).
- Local: any bridge serves it at `/simulator/web/lab/index.html`; `#rise`, `#shout` etc. open a stage.

Each tab is one stage: STANDBY breath, SHOUT fill, FIGHT beat dance, the whole punch, rise/fall, full-strip fill, punch
flash, COOLDOWN drain, K.O. Two strip previews sit side by side, LED 0 at the bottom:

- **A · current**: today's look from the engine's own code (`js/brainleds.js` on the wasm build of `brain-rs/led`,
  `js/beatlayer.js`), with the engine's live tunables (`GET /live/engine`, else `picks.json`). It is cut to one strip the
  way the engine does it: SHOUT uses column 0, FIGHT the brightest of five columns, and the `out_release_ms` envelope runs in FIGHT only.
- **B · proto**: `effects/<stage>.js`.

"As on the strip" runs both through the bridge's pipeline (`pipeline.js`: brightness 0.7, gamma 2.2, WLED bus brightness from
the bridge status (37 at home), sigma-delta dither, LIT_FLOOR), so the preview shows the strip's few duty levels and its
dither noise. Inputs per stage: SHOUT has a bar slider, a voice level and simulated shouts (the 1.7 → 0.65 fill-speed curve,
drain after the grace). The punch stages have the 30/55/80/95 buttons, a punch every second, a song's beat grid
(`music/beats.json`, no audio) and the real bag's punches. COOLDOWN has restart, ×1/×5 and a progress scrub.

## Take over the strip

**השתלט על הפס** sends the chosen side (A or B) to the real strip through the bridge, with the same gamma and dither as the game.
The bridge then:

- drops the engine's frames from WLED (they still reach the remotes);
- tells the engine `lab_hold`, a lease renewed every second that the engine drops by itself 4 s after the last renewal. While held, the
  engine ignores shouts, talk fill and punches, and refuses FIGHT (transition, jump, force). Its state, timers, music and Stop
  installation keep running unchanged.
- refuses a take while the game is in FIGHT or COOLDOWN, or when the engine is too old to hold.

**שחרר** (Release), closing or hiding the tab, or 3 s without a lab frame (bridge watchdog) give the strip back. The engine's
next frame goes out at once because it never stops rendering. Protocol: `simulator/live/README.md` (`lab_take`, `lab_release`).

## Add or change an effect

`effects/<stage>.js` exports:

```js
export const meta = { title: 'Shown on the tab', note: 'one line' };
export const params = [{ key: 'level', label: 'Brightness', min: 0, max: 1, step: 0.01, def: 0.8 }]; // sliders, kept per phone
export function render(t, inp, out) { /* out: Float32Array(180 * 3), RGB 0..1, LED 0 first, zeroed */ }
```

`inp` has `n`, `dt`, `t`, `elapsed`, `p` (the param values), `state` (your object, reset on stage change or reload), `energy` (the SHOUT
bar 0..1), `level` (the voice meter), `shouts`, `punches` (`{id, t, power, intensity, strong, festive}`, newest last), `beat`
(`{grid, t}`), `progress` (COOLDOWN 0..1), `scene`, `cfg` (the engine tunables), and `pipe`. `pipe.snap(rgb)` moves a colour to whole
duty levels so the dither cannot break a solid line. `sub(name, t, out)` renders another proto (`punch.js` composes `fight`, `rise`, `flash`).
Shared helpers are in `fxlib.js` (hsv, scene colours, the rise timing).

Param fields (Yarden 6.12, the lab is used on a phone): `label` is "Hebrew name (technical_name)" (the parenthesis is drawn small);
`help` is one visible line under the slider; `more` / `moreList` open from a tap on ⓘ; `names` (array or object) prints a name next to
the value (FIGHT beat_dance 0..6); `when(params)` dims a param that does not matter for the current values. The same words for the
engine tunables the A side reads, the beat_dance modes and the scenes' contents are in `info.js` (read from beatlayer.js, fight_fx.rs,
presets/*.rs, not guessed).

Columns: `meta.strips = 5` makes the "all columns" view available; each column renders with its own `inp.col`, `inp.cols`, `inp.state`
(`name#<col+1>`) and the common `inp.shared`. `meta.fold = 'max'` (the FIGHT stages) makes the A/B view and the strip the lab sends
the brightest of the columns, as the engine does (live.js maxColumn). Per column as in brain-rs: the rise, its timing segment and the
explosion start `bagDistance(col, cols) x 80 ms` late (`fxlib.js`, layout.rs: 1, .5, 0, .5, 1); the flash is the same on all columns;
the beat dance draws all columns in one `BeatLayer` that column 0 advances.

Song player (stages with a song): play/pause, a seek slider that is also the start point, jump to a song section, a loop of N seconds
from the start point and a speaker-delay slider. Once used, the beat time the effects get is `audio.currentTime` minus the delay,
read every frame (no separate timer); the mp3 is `/music/<file>` from the bridge (needs HTTP Range for seeking). Scenes: the panel
under the strips lists a scene's colours, palette and speeds; its shout / rise colours can be overridden for the B side (kept in
the settings store, `swlab:sceneov`; A is the Rust preset and does not change).

Settings are shared between devices (Yarden 6.12): every `swlab:*` value (per-effect params `swlab:p:<effect>`, inputs, stage, scene, song,
view, game, scene overrides, player) is kept by the bridge in `~/.local/state/sw-bridge/lab-state.json` (`/lab/state`, `simulator/live/lab_state.py`),
so the phone and the PC show the same ones. `store.js` loads them before the UI is built, writes a change to the bridge ~300 ms after the last edit of
that key (and to localStorage, which is only this browser's cache), and polls `?since=<version>` every 2 s: a param, input, game, player or scene
override changed on the other device is applied live (panels rebuilt, the running sim is not reset; never while a finger is down); stage, scene, song,
side and view are shared too but only take effect when a page opens. First run: an empty server is seeded from the first browser that opens the lab.
Server unreachable: the lab runs from localStorage, an orange line under the header says so, and edits made meanwhile are sent when it is back (they win
over the server's older value). Two devices editing different params of the same effect within 2 s: the later write wins that effect's whole param set.
Test: `node simulator/web/lab/test/store_e2e.mjs [shots-dir]` (own bridge, two browser contexts; `uv run simulator/live/test_lab_state.py` for the server).

Saving the file applies it within a second (polled, re-imported), with no wasm build or service restart. A new stage needs a row in `STAGES` (`lab.js`)
and, for its current side, a case in `current.js`.

Seeds (6.12): `standby.js` and `cooldown.js` are exact ports. `shout.js` is the SHOUT look Yarden approved on 6.12; it is ported to `brain-rs/led/src/shout_fx.rs` (A shows the port, with
Yarden's tuned values as its defaults; `simulator/web/test/shout_fx_parity.mjs` compares the two). The SHOUT tab's game sliders
are the game's points rule (`arena.energy_top_from` / `energy_top_cost`). `rise.js` keeps the current motion as one solid
snapped run (default `look` 0; `look` 1 is the exact Rust column). `fight.js` is `beatlayer.js` itself on one column.

Game-reproducing tabs (7.12): every one has the real Rust behind side A and a `test/*_check.mjs` that replays it frame by frame against the wasm
(`node simulator/web/lab/test/<name>_check.mjs`; wasm loader `test/wasm_node.mjs`): `cooldown_check` (COOLDOWN ריקון, four light levels), `ko_check`
(פיצוץ K.O.: boom, white flash, ring, glow; composes flash + rise under it), `flash_check` (הבזק והדהוד: impact flash, strong flash, plain/festive/strong echoes),
`fullstrip_check` (מילוי הפס: targets and follower of `meter.rs`'s Full strip), `rise_check` (עמוד עלייה, look 1 incl. festive sparks), `punch_check` (מכה מלאה:
all layers together, dance off). Each tab has the manual driver of its input (power slider + fire, time scrubber, fill level slider; default manual) and
`meta.timeline` rows over `meta.axis` (power, seconds or fill level). Known limits: A cannot be parked at a manual fullstrip level (the Rust level needs real
punches); strong-punch sparks use a random accent-id seed, so the checks leave their zone out; the strong/festive thresholds are B params (75/40) while A reads the
engine cfg.

## Port a proto to brain-rs/led

1. **Renderer**: write the look in `brain-rs/led/src` (a layer in `layers/` or a function like `standby.rs`) as a pure function of
   its inputs and time. Turn each param that stays tunable into a `led.*` config key (brain `config.rs` default, `BRAIN_DEFAULTS` in
   `js/brainleds.js`, a tunable in `js/config.js`).
2. **Parity**: give `led-wasm/src/lib.rs` what the sim needs, and feed it from `js/brainleds.js` the way the brain's
   `wled_manager` does. Then check the lab's A side against B at the same params: the strips should match.
3. **Goldens**: add or update the golden test in the crate (e.g. `standby.rs` `golden_hash`, `testdata/*_golden.txt`) and
   `simulator/web/test/led_parity.mjs`. Run `just check` in `brain-rs/`.
4. **wasm**: `just wasm` in `brain-rs/` rebuilds `simulator/web/js/led-wasm/`.
5. **SOURCES.sha256**: `simulator/web/js/led-wasm/SOURCES.sha256` records the crate sources the wasm was built from; the wasm
   build updates it, and `led_parity.mjs` fails on a stale build. Commit the wasm, the JS glue and SOURCES.sha256 together.
6. Restart `sw-sim-engine` only while the arena is IDLE (or a quiet WARMING), never in SHOUT, FIGHT or COOLDOWN.

## Test

`simulator/web/test/lab_takeover_e2e.mjs` runs on its own bridge with a fake WLED. The command is in its header; add `--bus-bri 37` on the bridge
so it dithers like the home strip. It covers takeover, release, a closed tab, a silent tab, no fight while held, a take
refused in FIGHT and Stop installation unchanged. It also writes the wire bytes of the rise at 30 and 95 as PNGs: time down, LED 0 left.

## FIGHT: ריקוד + מד פעילות (Yarden 6.12)

The FIGHT tab is the dance plus the game's activity meter, not the punch itself (the base flash / rise is the "מכה" tab); "הצג גם את המכה עצמה"
(default on) layers that punch (punch.js, with its own params) over the dance so the tab matches the game. `meter.js` is a port of
`brain-rs/led/src/meter.rs` (same constants and update order; `node simulator/web/lab/test/meter_check.mjs` re-runs the Rust tests' scenarios).
The meter panel shows the level with the tier marks, the tier and palette, the full-strip follower and the Rust meter's readout from the A side.

- **Dance fill (manual) / from punches**: the game has two separate things and the panel shows them apart. The *fill* (`meter.rs` `full`, exposed as
  `background`) is how much of the strip the beat dance fills: it rises with strong punches (power >= 30) and drains ~4 s after the last one. The
  *level* (activity) switches the tiers (0.2 / 0.5 / 0.8): palette fire > arcade > storm and the nine tier effects; live `meter_max_tier` is 1, so
  the game never reaches arcade / storm. "מילוי ידני" (default) is "מילוי הריקוד (ידני)": the slider, or a drag on the "פס מלא" bar, parks `full`
  (no rise, no drain, punches do not move it) and nothing else: the level still comes from the punches, capped by max tier as in the game, so the
  palette stays the scene's own at the defaults. "מהמכות (כמו במשחק)" lets the punches drive both. Mode and fill are stored per stage
  (`swlab:in:fight`: `meterManual`, `meterFill`). Under "מתקדם: שלב אפקטים וצבעים" (default off, key `meterParkLevel` + `meterLevel`) the old level
  parking remains for previewing stages the live game never reaches: it parks the level (no drain, no hysteresis) and lifts the max tier cap to 3.
  Punches (buttons, bag, auto-punch) fire the tier effects of whatever level is shown. The auto-punch's power (85) is under "מתקדם".
- **Per effect** (`tierset.js`, one param group each): the nine tier effects (heat ring; K.O. FLASH, PIXEL BLAST, FIREBALL; LIGHTNING, THUNDERCLAP, HAIL;
  GUST, RUMBLE), the two palette shifts and the dance's growth to the full strip each have on/off and a meter-level range (from/to, defaults = the
  game's tier thresholds 0.2 / 0.5 / 0.8); the effects also the weakest punch (75 heavy / 45 hook), brightness and colours (the game's colour until one
  is picked). Heavies keep the game's rotation but skip an effect that is off, out of range or too strong for the punch. The "תזמון" tab shows every
  range on the meter-level axis (`meta.axis` / `meta.axisValue` name the axis and its cursor) and the rows light up while the level is inside.
- `test/fight_fx_check.mjs` replays a fixed punch script through the version before the per-effect settings (git `ffbc5c4`) and the current one: level,
  tier, palette, background, accents and the tier effects' pixels must be identical at the defaults (max tier 1 and 3); it also checks the new settings.
- `effects/tierfx.js` plays the tier effects (a port of presets/rig.rs, accent.rs and the preset tables); `rise.js`, `flash.js` and `punch.js` take the
  tier palette and the meter's beat duck. `meter_max_tier` is 1 in the game: raise it to 3 (or use the advanced level parking, which ignores it) to see everything. A parked fill never changes the max tier.
