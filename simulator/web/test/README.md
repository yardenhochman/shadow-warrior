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

* `node simulator/web/test/rise_shape_parity.mjs`: the lab's white ring (`lab/effects/ring.js`) against the renderer's
  `led.punch_fx.rise_shape` 1 and 2, byte for byte.
* `node simulator/web/test/open_choices.mjs`: the punch_fx tunables' defaults are the renderer's; Export YAML and the picks write
  one `led.punch_fx: {...}` line (checked through `simulator/live/picks.py` `edit_yaml` on a copy of the config.yaml text).
* `open_choices_e2e.mjs` (headless page, saves nothing): run it on a scratch bridge,
  `node simulator/web/test/picks_safety.mjs run simulator/web/test/open_choices_e2e.mjs` with `PLAYWRIGHT_CORE`, `CHROMIUM` and
  optionally `SHOT_DIR` for screenshots of the controls.
