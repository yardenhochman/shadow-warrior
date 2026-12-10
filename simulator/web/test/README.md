# Tests under simulator/web/test

Most tests have their run line in the file header. The picks tests are special because "Save my picks" overwrites
`simulator/web/picks.json` and `brain-rs/config.yaml` and, on a bridge started without `--no-picks-commit`, makes real git
commits (6.12: four commits, undone by c7b03da).

## Picks tests: scratch copy only

`picks_e2e.mjs` and `punch_gallery_e2e.mjs` call `assertPicksSafe(BASE, ROOT)` from `picks_safety.mjs` before anything can
save. It reads `GET /live/picks` (`{commit, repo}`) and exits 1 unless the bridge does not commit, serves the checkout the test
itself runs from, and that checkout is not `~/dev/shadow-warrior` (override: `SW_LIVE_CHECKOUT`). An old bridge without the
route is refused too.

Run them through the helper, which copies the working tree (tracked + untracked files under 20 MB) to a scratch dir with its
own git repo, starts a bridge there on a free port with `--no-picks-commit`, runs the scratch copy of the test and cleans up:

    PLAYWRIGHT_CORE=<playwright-core> CHROMIUM=/usr/bin/chromium \
      node simulator/web/test/picks_safety.mjs run simulator/web/test/picks_e2e.mjs [--wled 127.0.0.3]

`--commit` starts that bridge WITH commits on, only to see the guard refuse. In your own test, `import { startScratchBridge }`
from the same module to get `{ url, root, stop() }`.

`node simulator/web/test/picks_safety_check.mjs` (plain node) fails when a test that saves picks lacks the guard, and checks the
guard against fake bridges. A new test that saves picks (clicks `.picksSave`, sends `picks_save`, POSTs `/live/picks`) must call
the guard; that check catches a missing call. It does not catch a save done by another route.

## Open choices for 7.12 (brain-rs/docs/LEDS.md)

* `node simulator/web/test/punch_v2_parity.mjs`, `punch_v2_off_identical.mjs`, `punch_v2_behaviour.mjs`, `punch_v2_e2e.mjs`: Punch v2 (brain-rs/docs/LEDS.md "Punch v2"): lab vs wasm frames, switch off byte-identical to the commit before the port, cover and ring behaviour, and the engine page on a scratch bridge (e2e takes `SIM_URL`, `CHROMIUM`).
* Independent verification of Punch v2 (7.12): `punch_v2_off_fuzz.mjs` (seeded random fights + SHOUT / STANDBY / COOLDOWN / moments, v2 off, byte-identical to a6e75de), `punch_v2_edges.mjs` (every option's clamp against the lab's slider ranges, hostile values, 1..180-LED strips, host compose buffers) and `punch_v2_measure.mjs` (cover / peak / descent / echoes per kind, game vs lab, through the sim's real `BrainLeds.punch`; red while a strong-tier punch reaches the renderer with `strong = false`).
* Punch v2 is the default punch since 8.12: tests of the old look set `v2` 0 explicitly. `punch_no_descent.mjs` (BrainLeds with the defaults, the punch's overlay = frame with the punch minus frame without it: after the flash the leading edge and the centroid never move down, no echo; the old look fails the same measure; the beat kind's top ring is reported) and `punch_no_descent_e2e.mjs` (engine page + scratch bridge + fake WLED UDP sink on 127.0.0.1:21324: the same on the page's frames and on the bytes the sink receives). `punch_no_descent_wire.mjs` (deterministic BrainLeds frames sent over a scratch bridge's websocket to the fake WLED, each run's bytes against the same run without the punch: light/medium/strong, two punches 150 ms apart, with a song; the beat kind is only reported: its second ring travels down). `shout_firesec_only_change.mjs` (the shipped wasm with fireSec 0.225 draws every end-sequence frame like d33a0a5's wasm, and the old wasm with 0.37 like the new default: the fireball length is the only change; the fireworks after it are another draw of the seeded RNG, not shifted copies).
* `node simulator/web/test/rise_shape_parity.mjs`: the lab's white ring (`lab/effects/ring.js`) against the renderer's
  `led.punch_fx.rise_shape` 1 and 2, byte for byte.
* `node simulator/web/test/open_choices.mjs`: the punch_fx tunables' defaults are the renderer's; Export YAML and the picks write
  one `led.punch_fx: {...}` line (checked through `simulator/live/picks.py` `edit_yaml` on a copy of the config.yaml text).
* `open_choices_e2e.mjs` (headless page, saves nothing): run it on a scratch bridge,
  `node simulator/web/test/picks_safety.mjs run simulator/web/test/open_choices_e2e.mjs` with `PLAYWRIGHT_CORE`, `CHROMIUM` and
  optionally `SHOT_DIR` for screenshots of the controls.

## One verifier for all of it (7.12)

    node simulator/web/test/verify_all.mjs [--list] [--only RE] [--skip RE] [--no-cargo] [--no-e2e] [--timeout SEC] [--log-dir DIR] [--port N]

Runs `just check` (brain-rs), the python tests, every node parity / check test (here and in `lab/test`) and every headless e2e test, one at a time, each e2e
test on its OWN bridge on a scratch copy of the checkout (`--no-picks-commit`, own state dir, port 18800-18999, loopback WLED, music hard-linked), and prints one
table. It refuses (exit 2) for port 8091 / 19400 / outside 18800-18999, an inherited `LIVE_URL` / `SIM_URL` / `MUSIC_URL` on those ports or on a bridge serving the
live checkout (`verify_all_check.mjs` proves the refusals), and its last row fails when `picks.json`, `config.yaml` or tracked files changed during the run.
A bug it still misses: the real strip, the speakers and the bag. Tests that need a running brain-rs or hardware (`brain.mjs`, `live.mjs`) are listed as "not run" with the reason.
Any test that starts its own bridge sets `SW_BRIDGE_STATE_DIR` to a scratch directory: a bridge without it would read and write `~/.local/state/sw-bridge/lab-state.json`,
Yarden's saved lab values.

## Independent verification of the 9.12 changes (dance rest 80 %, SHOUT colour cycle, FIGHT look pin)

* `node simulator/web/test/dance_ring_level.mjs [--wire [port 18871]] [--no-prev] [--quick]`: the punch ring sets the dance level (9.12, third round), on the strip (max over the five columns): ring top vs power (0.40 at the weakest counted punch since 10.12, was 0.30, to 0.85 at 100), one punch holds the dance under its ring height for 5 s then eases back, a weak punch after a strong one does not lower it, continuous power-100 punching rests <= 0.84 and the final strip is above 0.87 for <= 300 ms, no-punch states byte-identical to d8d14b8 (`PREV=`); `--wire` plays the same through a scratch bridge into a fake WLED sink on 127.0.0.1:21324. Red at d8d14b8.
* `node simulator/web/test/verify_9dec_frames.mjs`: BrainLeds frames (what the strip gets: layout 'one' = the per-LED max over the five columns) of 1c2bb39 vs this checkout in two child processes: dance height on the strip for punches every 0.15-0.6 s at power 30/60/100, drum_hits 2 and 3 (red for drums 2 at 9469b86 and fixed by `liftKnee`, see its header; also the top LED must be dark between beats; `dance_rest80.mjs` is the same on the 60 fps Doom run, strip max); SHOUT colour cycle (slow / fast / stalled / jumping / dropping fills, cycSlowAt 1 byte-identical, end sequence and end_sec unchanged, hostile param values); FIGHT look pin (every non-FIGHT state byte-identical with and without it, FIGHT byte-identical to a global neon_dojo pin, mid-fight set / clear, unknown name). `VERIFY_DUMP=<dir>` keeps wire frames for `verify_9dec_wire.mjs <dir> [port]` (scratch bridge + fake WLED sink, the dance on the bytes the sink receives).
* `verify_9dec_sweep.mjs [--wire] [--quick]`: the wide sweep of b440faa's dance fix (strip = per-LED max over the columns): 10 songs x (loudest 8 s, quietest 8 s, the 25 % mark) = 30 song positions x drum_hits 2 and 3 x punches every 0.15/0.2/0.3/0.6 s at power 30/60/100 = 720 punching runs, measured over 3..8 s of continuous punching, against 1c2bb39 (`SWEEP_BASE=<commit>` for another base): rest height, longest run above 0.85 / 0.90, the dance light on the top LED and the final strip's top LED (lit share, longest lit run), peak and swing (peak - rest), plus a no-dance reference (beat_dance 0) showing that the full-strip stretches of heavy punching come from the fight look and punch effects, not the dance. Known limit reported, not failed: the quietest stretches and weak-hit songs (Dragula) stay a steady bar at 0.8 (same as f0b514b). `--wire` sends the new frames of 20 positions through a scratch bridge (port 18863, UDP sink 21324) and measures the bytes the sink gets.
* `verify_9dec_prevdiff.mjs [PREV]`: b440faa against the commit before it (default f0b514b), frame level through the child mode of `verify_9dec_frames.mjs`: games without a song (no dance layer; IDLE, SHOUT/WARMING, FIGHT with look pin, punch rings, fight-start explosion, moments, victory, COOLDOWN, ember) and the SHOUT fill schedules byte-identical; with a song everything outside FIGHT byte-identical, FIGHT without punches and every FIGHT before its first punch identical, only punched FIGHT frames (the dance layer) may differ.
* `node simulator/web/test/dance_ring_edges.mjs [--quick] [--wire [port 18872]]`: independent edge cases for the ring-height / dance-level change (dcf7306): single punches over song positions x drums 2/3 x powers (the dance never above the ring's height, back at the no-punch dance after the ease), rhythms every 0.15-1.5 s and random powers against the lab's `danceAt` oracle (level/weight equal, no jump, nothing above the cap or 0.87), punch during another ring, punch at a hold's end +-2 frames, raw powers 0/5/19 (scored 20 -> 0.40 since 10.12), FIGHT left and re-entered mid-hold (beat boost zeroed: the sim carries it across states, d8d14b8 too, with a different value), `--wire` through a scratch bridge into a fake WLED sink on 127.0.0.1:21324; `WEBDIR=<old git archive>` runs the same on another build.
* `verify_9dec_pin_e2e.mjs [port]`: the engine page + scratch bridge: the fight look through the engine's command handler, two rounds, mid-fight set / clear polled every 50 ms, unknown name logged; since 10.12 it starts from the saved pick and the save-picks payload and localStorage hold it (the POST is intercepted).
* `fight_look_picks_e2e.mjs [port]`: the Fight look as a pick (10.12): read from picks.json at start, unsaved when changed, "Save my picks" writes `prefs.fightLook` and config.yaml `led.fight_look` in a scratch copy (`assertPicksSafe`), revert, a fresh profile, cleared and saved.

## Punches react in SHOUT (10.12, sim tunable `shout_punch`)

* `node simulator/web/test/shout_punch.mjs` (plain node, `PREV=<commit>` default 93cc417, `WEB=<dir>` tests another build): BrainLeds frames against the build before it: switch off = every frame of every state byte-identical with punches everywhere; on = IDLE / FIGHT / COOLDOWN identical, SHOUT identical before the first punch and 2.5 s after the last, without SHOUT punches every frame identical; a lone punch in SHOUT flashes and rings like the same punch in FIGHT (top LED frame by frame, end height by power). Red at 93cc417.
* `shout_punch_e2e.mjs` (`PLAYWRIGHT_CORE`, `CHROMIUM`; serves the checkout on its own loopback port, no bridge, muted): the tuning row, flashes after punches in WARMING (the 5th of a streak is the combo wave), bar energy, session punches, game punches, state, fight timer, music and the end sequence unchanged, the punch sound once per punch; switch off = no flash; a shout still fills the bar and starts FIGHT.
* Independent verification (10.12): `PREV_WEB=<93cc417's simulator/web> node simulator/web/test/shout_punch_verify.mjs` (plain node, picks.json loaded as the page loads it, 60 fps, strip = stripFrame 'one'): power 20 / 60 / 100 x bar 0 / 0.5 / 0.9 in SHOUT vs FIGHT (flash frames, ring top, time back to the no-punch bytes), byte identity vs PREV (switch off every stage incl. the end sequence; on: SHOUT without punches, STANDBY / FIGHT / COOLDOWN), edges (punches every 100 ms, a punch on the bar-full frame and through the end sequence, STANDBY / COOLDOWN, switch toggled mid-ring, Punch light off / strength 0). `shout_punch_verify_e2e.mjs [port 18800-18999]` (`PLAYWRIGHT_CORE`, `CHROMIUM`): the engine page (`?live=1&engine=1`) on a scratch bridge into a fake WLED sink on 127.0.0.1:21324, muted: 20 WARMING punches change no arena value and flash on the wire, switch off = no flash on the wire, a full bar with punches every 100 ms and a punch in the bar-full call still reaches a clean FIGHT after the end sequence's length.
