This project is the code for Shadow Warrior - a physical art project and game. The point of the game is to help people express anger and frustration in a safe and constructive way. 

# The Game Arena

The game arena is a physical space where people can play the game. It is a space with microphones, speakers, led strips, UV lights and a punching bag with IMU sensors.

# The Game

**Rules, modes and scoring: see `docs/GAME.md` (agreed 2026-11-28). The brain runs the OFF / STANDBY / SHOUT / FIGHT / COOLDOWN machine (bead `11x`); scoring and tunables (`0da`), effect presets (`dgl`) and the SHOUT meter threshold (`c67`) are implemented.** The paragraphs below are the original description.

When there is no one in the arena the arena is in _idle_ mode, and the leds have a slow breathing effect to attract people.

When a player enters the arena, the game starts. The led strips respond to voice and the user fills the led strip based energy bar by shouting. Once the energy bar is full, music starts, led strips show fire and energy pulses effects, uv lights turn on and the user can punch the punching bag. 

The punching bag has IMU sensors that detect punches and send them to the game. The arena gives visual and auditory feedback to punches and shouts. The game ends after several minutes or when the user stops interacting with the game for a few minutes.

# Hardware setup

Brain runs on a Raspberry Pi 3 or an Orange Pi Zero 3W (both aarch64). The Pi Zero W is no longer a target.

# The Code

The code is split into several components:

## The Brain

The brain is the central component of the game. It is responsible for managing the game state and coordinating the different components of the game. The brain is written in Rust and uses the Tokio runtime for async operations. The brain is split into several services that communicate with each other using events.

Brain code is in @./brain-rs directory. @./brain is the legacy python code

Brain conventions (layers, event subscriptions, state transitions, config defaults) are in
`docs/architecture/decisions/`; `just check` in `brain-rs/` enforces them (warnings are errors,
architecture tests). Run it before merging brain changes.

## The Web Dashboard

The web dashboard is a web interface that allows users to interact with the game. It is plain JavaScript (`brain-rs/src/web/app.js`, no build step) talking to the brain over REST and SSE, served by the brain-rs server. Every action goes through `runAction` (pending state, failure toast, revert) and `api()`; `brain-rs/src/web/test/dashboard.mjs` checks this headlessly.

## The Punching Bag

The punching bag is a physical object that is used to play the game. It is equipped with IMU sensors that detect punches and send them to the brain. The punching bag is connected to the brain via Bluetooth Low Energy.

## The LED Strips

Standard WLED controllers are used for the LED strips. They are connected to the brain via Wi-Fi and are used to display visual feedback to the user. Brain communicates with WLED controllers via HTTP API and UDP realtime API. Every state is UDP realtime by default, rendered by the brain's `led` module (STANDBY is the red breath `led::standby`; standby and cooldown can still name a built-in WLED effect); OFF is dark, or a red / yellow middle light on a fault. The arena has 4-5 columns, each a 180-LED strip (3 m, 60/m), usually one controller per column, some controllers host several strips. See `brain-rs/docs/LEDS.md`.

## The Smart Plugs

Standard Tasmota smart plugs are used for the smart plugs. They are connected to the brain via Wi-Fi and are used to control the power to the LED strips and UV lights. Brain communicates with smart plugs via HTTP API.

## The Microphone

Standard USB microphone is used for the microphone. It is connected to the brain via USB and is used to detect shouts from the user. Brain communicates with the microphone via ALSA API.

## The Speakers

Standard Bluetooth speakers are used for the speakers. They are connected to the brain via Bluetooth and are used to play music and sound effects to the user. Brain communicates with the speakers via Bluetooth API.

## Running the brain on a dev machine

- Never let a test brain capture a real microphone: its default input may be someone's headset
  (opening it switches Bluetooth headphones to call mode). Run test brains with
  `BRAIN_AUDIO='{input=false}'` and send shouts through `POST /api/arena/shout`.
- When another process owns the bag or the strip (e.g. a sim-mode bridge), add
  `BRAIN_BLE='{auto_connect=false}'` and point `wled.controllers` at a stand-in
  (`simulator/live/live.py brain --wled none --layout simulator/live/layouts/four-columns.yaml`, or `bridge.py --brain ... --wled none`), not at the real WLED.

- Runtime configuration lives in the SQLite DB (`DATABASE_URL`, default `shadow_warrior.db` in the working dir); `brain-rs/config.yaml` is only imported once on the first boot of an empty DB. For a dev brain use `BRAIN_*` env overrides, `--seed-config`, or `shadow-warrior-brain config set/import` (a fresh `DATABASE_URL` re-seeds). Offline tools (`eval-wav`, `shout-replay`) still read YAML.

## Task tracking and status docs

- Work items, status and planning live in **beads** (`bd ready`, `bd list`, `bd show <id>`). It is the only source of truth for what is open, in progress or done.
- `brain-rs/IMPLEMENTATION_STATUS.md` is a periodic snapshot **for humans** (what exists, what is unverified on hardware). Agents must not use it for task tracking or planning, must not add TODO lists to it, and should file or update `bd` issues instead.

## Landing the Plane (Session Completion)

**When ending a work session**, you MUST complete ALL steps below. Work is NOT complete until `git push` succeeds.

**MANDATORY WORKFLOW:**

1. **File issues for remaining work** - Create issues for anything that needs follow-up
2. **Run quality gates** (if code changed) - Tests, linters, builds
3. **Update issue status** - Close finished work, update in-progress items
4. **PUSH TO REMOTE** - This is MANDATORY:
   ```bash
   git pull --rebase
   bd sync
   git push
   git status  # MUST show "up to date with origin"
   ```
5. **Clean up** - Clear stashes, prune remote branches
6. **Verify** - All changes committed AND pushed
7. **Hand off** - Provide context for next session

**CRITICAL RULES:**
- Work is NOT complete until `git push` succeeds
- NEVER stop before pushing - that leaves work stranded locally
- NEVER say "ready to push when you are" - YOU must push
- If push fails, resolve and retry until it succeeds

**Before every push, check that the tuned values did not change** (Yarden's picks and config values stay as he set them):
`git diff origin/main HEAD -- simulator/web/picks.json brain-rs/config.yaml` must show only changes you intended (picks.json: none; `md5sum simulator/web/picks.json` = 98d33f71bc7d4f2725e53921b9d07b7e, Yarden's picks as of 7f97c7d, 10.12). Anything else: do not push. Tests that save picks run only on a scratch copy: `node simulator/web/test/picks_safety.mjs run simulator/web/test/picks_e2e.mjs` (see `simulator/web/test/README.md`); they refuse a bridge that commits or serves this checkout.

<!-- BEGIN BEADS INTEGRATION v:1 profile:minimal hash:7510c1e2 -->
## Beads Issue Tracker

This project uses **bd (beads)** for issue tracking. Run `bd prime` to see full workflow context and commands.

### Quick Reference

```bash
bd ready              # Find available work
bd show <id>          # View issue details
bd update <id> --claim  # Claim work
bd close <id>         # Complete work
```

### Rules

- Use `bd` for ALL task tracking — do NOT use TodoWrite, TaskCreate, or markdown TODO lists
- Run `bd prime` for detailed command reference and session close protocol
- Use `bd remember` for persistent knowledge — do NOT use MEMORY.md files

**Architecture in one line:** issues live in a local Dolt DB; sync uses `refs/dolt/data` on your git remote; `.beads/issues.jsonl` is a passive export. See https://github.com/gastownhall/beads/blob/main/docs/SYNC_CONCEPTS.md for details and anti-patterns.

## Session Completion

**When ending a work session**, you MUST complete ALL steps below. Work is NOT complete until `git push` succeeds.

**MANDATORY WORKFLOW:**

1. **File issues for remaining work** - Create issues for anything that needs follow-up
2. **Run quality gates** (if code changed) - Tests, linters, builds
3. **Update issue status** - Close finished work, update in-progress items
4. **PUSH TO REMOTE** - This is MANDATORY:
   ```bash
   git pull --rebase
   git push
   git status  # MUST show "up to date with origin"
   ```
5. **Clean up** - Clear stashes, prune remote branches
6. **Verify** - All changes committed AND pushed
7. **Hand off** - Provide context for next session

**CRITICAL RULES:**
- Work is NOT complete until `git push` succeeds
- NEVER stop before pushing - that leaves work stranded locally
- NEVER say "ready to push when you are" - YOU must push
- If push fails, resolve and retry until it succeeds
<!-- END BEADS INTEGRATION -->
