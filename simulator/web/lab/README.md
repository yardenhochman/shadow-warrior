# LED effects lab

Iterate on one strip stage at a time in plain JS, see it on the real strip, then port the result to `brain-rs/led` (Yarden 6.12:
"quick and dirty first, then implement properly").

## Run

- Live: `https://yarden-omarchy.tailca6b5d.ts.net:19400/simulator/web/lab/index.html` (served by the 8091 bridge, like the phone panel).
- Local: any bridge serves it at `/simulator/web/lab/index.html`; `#punch`, `#shout` etc. open a stage.

Tabs (`tabs.js`, Yarden 6.12: work on punches in one tab, without the effects that are not about punches): STANDBY breath, SHOUT fill,
**מכה** (everything that happens when the bag is hit, on a dark strip), **ריקוד** (only the beat dance), **FIGHT יחד** (all of it composed as in
the game, view only), COOLDOWN drain. Two strip previews sit side by side, LED 0 at the bottom:

- **A · current**: today's look from the engine's own code (`js/brainleds.js` on the wasm build of `brain-rs/led`,
  `js/beatlayer.js`), with the engine's live tunables (`GET /live/engine`, else `picks.json`). It is cut to one strip the
  way the engine does it: SHOUT uses column 0, FIGHT the brightest of five columns, and the `out_release_ms` envelope runs in FIGHT only.
- **B · proto**: `effects/<stage>.js`.

"As on the strip" runs both through the bridge's pipeline (`pipeline.js`: brightness 0.7, gamma 2.2, WLED bus brightness from
the bridge status (37 at home), sigma-delta dither, LIT_FLOOR), so the preview shows the strip's few duty levels and its
dither noise. Inputs per stage: SHOUT has a bar slider, a voice level and simulated shouts (the 1.7 → 0.65 fill-speed curve,
drain after the grace). The punch stages have the 30/55/80/95 buttons, a punch every second, a song's beat grid
(`music/beats.json`, no audio) and the real bag's punches. COOLDOWN has restart, ×1/×5 and a progress scrub.

## Layout: sticky header, pinned strips (Yarden 6.12)

- The header (take over, strip state, bridge badge, tabs) is sticky and also holds the tab's **call-to-action row** (`cta()` in `lab.js`, one
  scrollable row on the phone): SHOUT the shout buttons (1 s, 3 s, **צעקה בינונית** = 3 s at multiplier 1.5, strong to the end) and reset; the punch tabs (מכה, ריקוד, FIGHT יחד) the 30/55/80/95
  buttons and the auto-punch toggle; COOLDOWN play / restart; STANDBY restart. They call the same functions as the buttons
  lower in the page (a header button has id `cta-<id>`), and the same `paint()` repaints both, so a running auto-punch shows pressed in both places.
- The strips (A, B and, in the "all columns" view, the other columns) sit in a sticky left rail (`.rail`) as tall as the viewport below the header;
  the params scroll beside it. The header's height is written to `--hdr` (ResizeObserver) and drives the rail, the sticky param tabs and
  `scroll-padding-top`, so anchors and focus never land under the header. Each canvas's pixel buffer follows its CSS box at the device pixel ratio (`fitCanvas`).
- Test: `PLAYWRIGHT_CORE=~/dev/meat-watch/node_modules/playwright-core CHROMIUM=/usr/bin/chromium node simulator/web/lab/test/header_rail_e2e.mjs [shots-dir]`
  (own static server, no bridge; phone 400x850 at DPR 2 and desktop 1300x800: strips pinned and visible when scrolled to the bottom, header buttons visible
  and working, header <= 25 % of the height, no horizontal overflow, no page errors, anchors not under the header).

## The white ring (Yarden 6.12) and the "צורת העלייה" control

`effects/ring.js`: after a punch a short white band (not a filled column) climbs and falls, ADDED over whatever is underneath (the dance stays visible). It is
the rise column's own head: `ring.js` calls `rise.js head()` on the rise params, so the same punch power gives the same height (`riseHeight`), easing,
seconds, interrupted-rise continuation and per-column stagger; only the ring's range (`fromPower`/`toPower`), height factor and optional own `upMs`/`downMs`
(0 = the column's) differ. Looks borrowed from SHOUT's rising flashes: white core, soft edges, a trail behind (below while rising, above while falling).
Params (group "טבעת לבנה", row "טבעת לבנה" in the מכה tab): `ringOn` 0, `fromPower` 0, `toPower` 100, `thick` 3 LEDs, `soft` 0.5, `level` 1, `trail` 8 LEDs (0 = none),
`trailLevel` 0.5, `color` #ffffff, `tint` 0 (toward the scene colour), `height` 1, `upMs` 0, `downMs` 0, `thickByPower` 0.5, `brightByPower` 0.3.
`punch.js` adds it after the rise column (`ring` composition switch, default on, the ring itself defaults off: with it off frames are bit-identical to before).
**צורת העלייה: עמוד / טבעת / שניהם** (above the rise row, and in FIGHT יחד): one control that writes `rise.colOn` (the column is drawn; the rise state, sparks and
timing segment run either way) and `ring.ringOn` together. Default עמוד. Tests: `test/ring_check.mjs` (node), `test/ring_e2e.mjs [shots-dir]` (headless, phone + desktop).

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
bar 0..1), `level` (the voice meter), `mult` (the shout's multiplier now, the game's shout_modifier: 1 = normal .. `shout_strong_max_mult` = loudest; 1 without a shout), `shouts`, `punches` (`{id, t, power, intensity, strong, festive}`, newest last), `beat`
(`{grid, t}`), `progress` (COOLDOWN 0..1), `scene`, `cfg` (the engine tunables), and `pipe`. `pipe.snap(rgb)` moves a colour to whole
duty levels so the dither cannot break a solid line. `sub(name, t, out)` renders another proto (`punch.js` composes `fight`, `rise`, `flash`).
Shared helpers are in `fxlib.js` (hsv, scene colours, the rise timing).

Param fields (Yarden 6.12, the lab is used on a phone): `label` is "Hebrew name" (a trailing "(technical_name)" is drawn small; any other parenthesis goes into the
help); `help` and `more` / `moreList` open from a tap on ⓘ (never always visible); `names` (array) are the mode names; `when(params)` HIDES a param that does not matter
for the current values (it stays in the DOM). The same words for the engine tunables the A side reads, the beat_dance modes and the scenes' contents are in
`info.js` (read from beatlayer.js, fight_fx.rs, presets/*.rs, not guessed).

## Param cards (Yarden 6.12: "hard to read ... group params ... not only sliders")

Every tab's params are cards (`paramctl.js`): header = name, one-line summary (ranges, modes, colour swatches), how many params differ from the default, the on/off switch,
expand / collapse; inside, the params under the fixed headings מתי (when it enters: ranges, thresholds) / מראה / צבע / תזמון. A search field per tab filters cards and params
by Hebrew label or key; "פתח הכול / סגור הכול". Desktop: two columns of cards beside the pinned strips; phone: one column, touch targets >= 40px.

How a param is drawn is DECLARED, per key and effect file, in `paramui.js` (`UI`; the effects table's `x_<effect>_<field>` keys by `FX_FIELDS`); `test/param_ui_check.mjs` fails
when a param has no entry, a switch is not 0/1, the mode names do not match the range, or a pair of keys does not point at each other. An entry is `heading type unit`:

| type | control | stored |
|---|---|---|
| `sw` | switch (`!` = the card's own on/off switch in the header) | 0 / 1 |
| `seg` / `sel` | radio buttons (2-4 modes, names from the def's `names` or `NAMES`) / select (5+) | the mode index (`min + i * step`) |
| `dual=<key>` | ONE two-thumb range for a from / to pair (pushing past the other thumb moves it) | both keys |
| `step` | stepper - / n / + | an integer |
| `col` | swatch that opens the palette (collapsed) | `#rrggbb` |
| none | slider + an editable number with its unit (`%` shows a 0..1 fraction as 0..100) | a number |

Stored keys and values are unchanged by the cards (same `swlab:p:<file>`), the strong colour card still writes both files, a colour with `onPick` still sets its other params,
and a value changed on the other device (store.js poll) refreshes the controls in place. Tests: `test/param_ui_e2e.mjs` (every param reachable, each control kind, markers and
resets, search, live sync, overflow, touch targets, screenshots).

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
side and view are shared too but only take effect when a page opens. First run: an empty server is seeded from the browsers that open the lab (as merge patches, so two seeding at once keep both).
Server unreachable: the lab runs from localStorage, an orange line under the header says so, and edits made meanwhile are sent when it is back (only the
params edited here are sent, merged over the server's current value: the browser keeps the last server value it saw in `swlab_base`, so a param
another device changed meanwhile stays, also when the page opened offline or reopened with an unsent edit; a browser with no `swlab_base`, or a server whose
state was wiped, gets the whole cached value of each edited key, card 1260). Tabs of one browser share the cache: a tab's poll leaves another
tab's unsent edit and its base in place, and the next page that opens sends it. Known gaps (board card 1264, XFAIL in `store_offline_land_verify_e2e.mjs`):
a tab that edits the same key drops a closed tab's unsent edit of it, a tab's later edit after another tab rewrote the base can revert another device's
param, and a cached value the browser failed to store (quota) can leave an older value under a newer base. The bridge refuses NaN / Infinity and values nested over 32 deep (HTTP 400). Two devices editing different params of the same effect at once both keep their change (card 1022): a write
is a JSON merge patch (`{patch}`) of only the params changed on this device, a removed param sent as null, and a remote change that arrives while a
send is pending merges under the local edit. The same param changed on both: the later write wins.
Tests: `node simulator/web/lab/test/store_e2e.mjs [shots-dir]` (own bridge, two browser contexts), `node simulator/web/lab/test/store_merge_e2e.mjs`
(own bridge, two stores changing one effect concurrently; no browser), `store_merge_edges_e2e.mjs`, `store_merge_verify_e2e.mjs` and
`store_offline_base_e2e.mjs` (offline starts, tabs, quota, wiped server), `uv run simulator/live/test_lab_state.py` (and `_edges`, `_limits`) for the server.

Saving the file applies it within a second (polled, re-imported), with no wasm build or service restart. A new stage needs a row in `STAGES` (`lab.js`)
and, for its current side, a case in `current.js`.

Seeds (6.12): `standby.js` and `cooldown.js` are exact ports. `shout.js` is the SHOUT look Yarden approved on 6.12; it is ported to `brain-rs/led/src/shout_fx.rs` (A shows the port, with
Yarden's tuned values as its defaults; `simulator/web/test/shout_fx_parity.mjs` compares the two). The SHOUT tab's game sliders
are the game's points rule (`arena.energy_top_from` / `energy_top_cost`). `rise.js` keeps the current motion as one solid
snapped run (default `look` 0; `look` 1 is the exact Rust column). `fight.js` is `beatlayer.js` itself on one column.

Game-reproducing tabs (7.12): every one has the real Rust behind side A and a `test/*_check.mjs` that replays it frame by frame against the wasm
(`node simulator/web/lab/test/<name>_check.mjs`; wasm loader `test/wasm_node.mjs`): `cooldown_check` (COOLDOWN ריקון, four light levels), `ko_check`
(פיצוץ K.O.: boom, white flash, ring, glow; composes flash + rise under it), `flash_check` (הבזק והדהוד: impact flash, strong flash, plain/festive/strong echoes),
`fullstrip_check` (the full-strip targets and follower of `meter.rs`), `rise_check` (the rise, look 1 incl. festive sparks), `punch_check` (the whole punch:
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

### Defaults are the game's (7.12)

The lab's defaults are the values Yarden tuned on 6.12 and the game now has as ITS defaults (`test/fixtures/yarden_lab_6_12.json`, `yarden_lab_shout_6_12.json`):
flash white / amp 1 / strong cyan, strong white 1, echoes 0.2 s apart at 0.62, festive curve 4; rise level 1, by-power 0.5, no strong colour on the column;
SHOUT whiten 0.42, head flicker style 2 from 85 %, the flying white head on (max lift 0.1); the effects table with the heat ring on. An untouched lab (empty store)
therefore shows what the game shows (`test/lab_vs_game_verify.mjs --store <empty store>` reports the frame differences: the flash, echoes and rise are equal to within one byte, only the random layers differ).
His saved store (`swlab:p:*`, the bridge's lab-state.json) is not touched by this: every key whose default moved is stored there explicitly, so his lab looks as before.
The checks that compare the lab with an older reference or with the game's older look (`set_punch_param`, `OLDER_LOOK`) pin the pre-7.12 defaults through
`lab/test/oldlook.mjs`, which `tab_regroup_check.mjs` verifies against the old git tree (so a wrong pinned value fails there).
Whole-punch tab: the table's effects keep running through the flash takeover (`punch_tier_check.mjs`): the heat ring starts with the punch, not 130 ms later.
SHOUT side A (`current.js`) hands the renderer the dB that scoring maps to the lab's shout multiplier (`shoutdb.js`, `shoutdb_check.mjs`), so its white head lifts like the game's.

## Test

`simulator/web/test/lab_takeover_e2e.mjs` runs on its own bridge with a fake WLED. The command is in its header; add `--bus-bri 37` on the bridge
so it dithers like the home strip. It covers takeover, release, a closed tab, a silent tab, no fight while held, a take
refused in FIGHT and Stop installation unchanged. It also writes the wire bytes of the rise at 30 and 95 as PNGs: time down, LED 0 left.

## The three punch tabs (Yarden 6.12)

`tabs.js` is the data (stages, files each tab loads, param sections, what a tab forces); `lab.js` builds the page from it. Stored params keep their
files and keys (`swlab:p:<file>`), so what was tuned in the older tabs is still there. A tab never copies a value; it shows the shared file's param.

- **מכה** (`punch`, renders `effects/punch.js` with its dance layer forced off = no dance behind the punch). Param tabs: "המכה והאפקטים" = the 8 punch-layer rows
  (below, every flash.js / rise.js param, the rise's own colour and `look` in the rise row) and under them the 9 extra effects table (fight.js table params); "הרכבה"
  = punch.js's layer switches and power ranges (`flash`, `flashFrom/To`, `rise`, `riseFrom/To`, `tier`) and fight.js `accents`. Its effects gates that read the dance fill
  keep the manual dance-fill slider. Timing tab = the FIGHT rows (8 layers + 9 effects on power, 9 effects on fill). "ברירת מחדל" resets only the keys this tab shows.
- **ריקוד** (`dance`, `effects/dance.js`: punch.js's dance + duck with the punch's flash / rise / tier forced off, so a punch only drives growth and ducking). Param
  tabs: "סגנון הריקוד" (fight.js dance params and dance.js `growth`), "גדילה לפס מלא" (fight.js "מילוי הריקוד" = the game follower, and the detailed growth groups of
  fullstrip.js, live when `growth` = 1), "עמעום בזמן מכה" (punch.js duck params). The old fullstrip follower group (`fullSec`, `fullDrainSec`, `fullPower`, `fullHoldSec`, `ease`)
  is not shown: the level comes from the game follower (fight.js), the same one FIGHT יחד uses. Timing tab: the ducked powers and the detailed growth ranges.
- **FIGHT יחד** (`fight`, `effects/fight.js` -> punch.js with `showPunch` and the dance layer forced on): view only, the CTA buttons, scene, song and dance-fill driver, no param
  control, one note says where to tune. Frames are bit-identical to the old FIGHT tab with "show the punch" on; מכה to the old whole-punch tab with the dance off; ריקוד growth 0 to
  the old whole-punch tab with the punch layers off; growth 1 to the old full-strip tab (`test/tab_regroup_check.mjs`, against git `bb49b10`; DOM by `test/tab_regroup_e2e.mjs`).
- Removed tabs: "עמוד עלייה", "הבזק והדהוד", "מילוי הפס" (a stored `#rise` / `#flash` / `#fullstrip` opens מכה / מכה / ריקוד), "פיצוץ K.O." (`#ko` opens FIGHT יחד; `effects/ko.js`
  and `test/ko_check.mjs` stay, there is no tab). The knock-out is not a game element.
- Side A (Rust) per tab (`stage.cur`): מכה the punch without the dance (the old rise stage), ריקוד the old full-strip stage, FIGHT יחד the old FIGHT stage.

## FIGHT: the effects table and the punch layers (Yarden 6.12)

(Since 6.12 evening these live in the מכה tab; the text below describes the table and the layer rows.) The effects table is nine effects, each in its own row; the base punch (flash + rise) is the layer rows above it, and FIGHT יחד always shows it (formerly the switch "הצג גם את המכה עצמה", default on: punch.js layers the punch over the dance). **The theme meter is gone from side B** (Yarden: players will not understand a theme that keeps
changing): no tiers, no palette shift (fire > arcade > storm), no activity-level gating, no level parking; the colours are always the scene's own.
Side A (Rust / wasm) is unchanged and still shows today's game with its meter; the tab says so in one help line. `meter.js` / the old per-tier part of
`tierset.js` stay only as the port of `meter.rs` that `test/meter_check.mjs` checks against the Rust tests; the lab does not use them.

`fightfx.js` is the model (`FightState`), `effects/fight.js` holds the params, `lab.js` the UI (`fightBox`, `fxTable`).

- **The follower stays**: the dance grows into the whole strip by the full-strip follower (meter.rs `full` / `background`: rises with punches of power >= 30,
  drains ~4 s after the last), same maths as before (`FightState.advance` vs `ActivityMeter`, frame for frame in the test).
- **Manual driver** (default manual, stored in `swlab:in:<stage>`): "מילוי הריקוד" (`meterManual`, `meterFill`: the slider or a drag on the bar parks the
  follower); "מהמכות" lets the punches drive it. There is no K.O. progress (Yarden 6.12: the knock-out is not a game element right now; the FIGHT and
  whole-punch tabs do not mention it). Stale keys of the removed meter and of the removed progress (`meterParkLevel`, `meterLevel`, `maxTier`, `heatOn`,
  `koManual`, `koLevel`, `koBar`, `koDecay`, `x_<effect>_kFrom` / `kTo`, ...) are ignored. The separate "פיצוץ K.O." tab (stage `ko`) is untouched.
- **המכה עצמה (the punch's own layers, Yarden 6.12)**: above the effects table, one collapsed row per punch layer (`punchlayers.js` = the data, `lab.js` `punchLayers` = the
  rows, same row style as the table): הבזק פגיעה, הבזק מכה חזקה, הדהודים (מכה חזקה), הדהודים חגיגיים (מכה בינונית), עמוד העלייה, **הצבע החזק (מג׳נטה: the pink/purple
  after a strong punch)**, ניצוצות בראש העלייה, פס תזמון נופל. Collapsed: name, on/off, summary with a swatch; open: that layer's params (colour pickers collapsed) and a "נסה" button
  (a punch at the selected test power). **No params of their own**: the controls are the very defs of `effects/flash.js` / `rise.js` (filtered by their group there), read and
  written under `swlab:p:flash` / `swlab:p:rise`, which the FIGHT punch (punch.js -> `inp.sub` -> `paramsOf`) already read, so FIGHT, the whole-punch tab, the dedicated tabs and
  the phone/PC store always agree (checked, not assumed: `test/punch_layers_check.mjs`). Exception by nature: the strong colour lives in both files (`strongOn`, `strongColor`,
  `strongFrom`, `festiveFrom`, `festiveExp` each exist in flash.js and in rise.js as separate stored values); its row writes both, shows the rise value and flags a flash value that
  drifted apart (with a button to align it). The timing tab's power axis lists these 8 layers (rows of the flash / rise params, `of`) above the nine effects.
- **Status panel**: dance fill, how many rows are on, and which rows a punch at the selected power would fire now (the same `plan()` the
  punch uses, without moving counters); firing rows get a dot in the table. The FIGHT tab has its own power slider there; the whole-punch tab uses the drive box's.
- **Effects table** (params group "אפקטים", `x_<effect>_<field>` keys): a collapsed row per effect (name, on/off, one-line summary), opening to
  punch power from..to (0..100), dance fill from..to (0..1, the follower when the punch lands), "every Nth qualifying punch", brightness, colour source and a "נסה" button that fires it once ignoring every gate. **Off by default, except the heat ring (power 75+, as the game since 6.12).**
  Bounds are inclusive; the two ranges are ANDed. Power gates see the raw punch power (the follower keeps the scored intensity as before).
- **Priority**: a punch fires the qualifying rows whose own counter reached N, in table order, at most "מקסימום אפקטים נוספים למכה" (default 1). A row cut by
  the limit keeps its turn (its counter is not reset); there is no other rotation or turn-taking.
- **Colours**: default "צבע הסצנה": per effect, slot colours derived from the scene's hue and accents (`sceneCols`; scenes without accents fan out around
  the base hue), carried in the accent's `cols` (tierfx keeps each layer's own saturation, so this changes the hue). "צבעי המשחק" = the original colours.
  "בחירה ידנית" uses the pickers, which are collapsed under "בחירת צבעים ידנית" (a pick switches to manual; "חזרה לצבעי המשחק" restores the originals).
- **Timing tab**: the effect rows on a selectable axis (power / dance fill; `meta.axes`, choice kept in `swlab:ax:<effect>`), drag the ends.
  The whole-punch tab shows its layers plus the same rows (they edit the FIGHT params).
- `test/fight_fx_check.mjs`: defaults (nothing fires, defaults agree with the param defs, stale keys ignored), each gate at and around its bounds for all nine
  effects, every Nth, max-per-punch priority, preview = real punch (random mix), scene vs picked vs original colours (tierfx draws each), no K.O. progress left in the FIGHT / whole-punch params, help, labels, axes and wiring, the
  follower against the old `ActivityMeter`, and the "all effects off" identity: the whole B frames (FIGHT tab with and without the punch, parked and live fill,
  whole-punch tab, 5 columns) equal git `ce6ea84` at max tier 1 with the heat ring off, so the liked look is untouched. Not covered by node: the DOM wiring
  (checked by a headless 400 px browser run: expand, toggle, gates, "נסה", slider persistence, timing axes; the punch layer rows by `test/punch_layers_e2e.mjs`: collapsed/expanded at 400x850 and 1300x800, strong colour off / new colour changes the B strip, the rise and flash tabs show the same value).
- `effects/tierfx.js` plays the effects (a port of presets/rig.rs, accent.rs and the preset tables). Hail / gust / rumble etc. are the game's drawings.

## Punch v2 (lab proto, 7.12)

A redesign of the whole-punch look, JS only (`punchv2.js`, the `v2` branch of `effects/punch.js`, a kick branch in `effects/dance.js`). It is in the game since 7.12 behind `led.punch_fx.v2` (brain-rs/docs/LEDS.md "Punch v2"); the lab JS stays the spec:
no Rust, no wasm. One switch "Punch v2" (`v2`), ON by default for a store that never set it; stored values are not changed. `v2` 0 gives exactly the old frames
(`test/punch_v2_check.mjs` compares with git `4829c2f`, including Yarden's 6.12 fixture). Every value is a slider in the param tab "Punch v2" (groups below).

- **Flash**: white, `v2Hold` 60 ms + `v2Fade` 30 ms, brightness by power from `v2Low` 0.35 (weak) to `v2High` 0.68 (strong, max 0.9, never 1.0). `v2WeakLen` 60 % shortens the weak flash.
- **Ring** (no whole-strip echoes): a thin white ring climbs the strip with the dance visible above and below. `v2Thick` 3 at every power, `v2Level` 0.9, `v2Trail` 8, `v2RingFade` 140 ms, `v2Height` 1 scales the power height below; it rises in `v2BeatMs` 300 ms (the look of the old ring that came down from the top, mirrored, 9.12: one look at every power; since the third round of 9.12 its end height shows the power too).
- **Ring height and dance level** (Yarden 9.12, third round; group "גובה הריקוד אחרי הטבעת"): the ring ends at a height set by the punch's power, `v2RingLo` 0.40 of the strip at the weakest counted punch (intensity 20, weak punches too; 0.30 until 10.12, raised because the strip looked too dark after weak punches) to `v2RingHi` 0.85 at 100, linear between (`ringTop`). When it arrives its height becomes the dance level: the beat style fills up to it and the dance is cut at the level less the beat's drop (`danceOnBeat`, `capDance`; 9.12 fourth round: it rests `v2DanceGap` 0.2 below the level between beats, at most half the level, and bounces up to the level on each beat of the song's grid, `beatPulse` falling over 0.35 of the beat), for `v2DanceHold` 5 s, then it eases over `v2DanceEase` 1 s back to the no-punch dance. Each punch holds its own height; the level is the highest live hold (`danceAt`). This replaces the activity meter as what sets the dance height while v2 is on.
- **Dance kick** (replaces ducking): brightness and height jump and decay, scaled by power. `v2KickSize` 0.6, `v2KickMs` 300.
- **Full meter**: from `v2FullFrom` 0.8 the flash drops to the low level and the full column dims by `v2FullDim` 0.2.
- **Kind by the punch, never random**: weak = short dim flash + a low ring + small kick; medium = flash + one ring; strong = brighter flash + brighter ring + big kick (same ring look); on the beat (`v2BeatMs` 300, `v2BeatWin`, default 0 since 9.12 = off like the game; 60 ms brings it back, only against a playing song) = two rings from both ends meeting in the middle; combo (every `v2ComboN` 5th punch of a streak, gap `v2ComboGap` 1.2 s) = a wave in the scene colour, no white (`v2WaveMs` 500, `v2WaveWidth` 40, `v2WaveLevel` 0.9).
- **Four descents found, each off by default** (group "ירידה (כבויה)"): `v2DescCol` (old rise column falling back), `v2DescRing` (old white ring coming down), `v2DescSeg` (falling timing segment), `v2DescTable` (table effects such as the heat ring, whose lower half moves down). The rise afterglow and sparks are not drawn in v2.
- A punch landing inside the previous flash's window does not start a new flash (its ring / kick / kind still happen); hold slider max 80, fade max 40 (cover <= ~120 ms at the maximums, ~90 by default). The descent switches are numbered in order: 1 col, 2 ring, 3 table (the WHOLE effects table, not only downward motion), 4 seg. `v2Level` (ring) is a thin band brighter than the flash: lower it if needed. The readout shows a dash for the dance share where the dance is off (punch tab).
- Rule: a punch covers the whole strip for at most about 100 ms, and only one layer covers it at a time. Old layer cards do not act while v2 is on (a note says so).
- **Lab buttons** (punch box): weak/medium/strong (30/55/80/95 as before), on the beat, combo, and "hard combo, full meter" (meter full, strong punch every 0.35 s for 5 s).
- **Readout** `#v2read`: ms the last punch covered the whole strip, and the share of frames in the last 5 s that showed the dance. Cover = at least 90 % of LEDs differ from the dance layer by more than 0.05 in a channel; the page runs at 30 fps, so the ms are multiples of 33. No buttons in the sticky header.
- Tests: `test/punch_v2_check.mjs` (node: off = old frames, per-kind cover <= 100 ms and peak within the sliders, hard run dance visible in >= 70 % of frames, nothing moves down, determinism) and `test/punch_v2_e2e.mjs` (headless; `node test/punch_v2_e2e.mjs <dir>` also writes the screenshots). Older tests pin `v2` 0 (`noV2` in `test/oldlook.mjs`).
- Measured on a dark strip, old vs v2 cover: weak 133 vs 50 ms, medium 500 vs 83, strong 817 vs 83; hard combo dance visible 37 % vs 76-80 %.
