# Entropy-reduction run (started 2026-11-30)

This is the log of an architecture cleanup. Before the 9.12 event it must not change game behaviour
or tunable values. Decisions are recorded in `decisions/`. Work items live in **beads**. The
"Proposed beads" section lists changes waiting for Yarden's OK before they are filed, because bead
writes need his OK.

## Constraints

- Game rules, tunable values and stored config keys stay as they are.
- External contracts stay compatible: `/api/*`, SSE event names and shapes, the station wire
  protocol and the BLE UUIDs.
- Hardware-facing changes that can only be verified on the rig are not merged. They go under "Pending".
- Each verified batch is merged into `main` directly, without a PR. gitleaks runs on the diff before
  each push, because the repo is public.

## Rounds (all merged to main)

| # | Change | Verified by |
|---|---|---|
| 1 | One module tree. The lib target, which compiled everything twice behind `#![allow(dead_code)]`, is gone. `shout-replay` is now a subcommand. 27 dead items removed. `just check` added (warnings are errors). | 497→496 tests (one test removed with `Blend::Max`), independent review |
| 2 | `core::Subscription`, the only way to read the event bus. It tolerates lag. Before this, the arena and WLED loops died on bus lag and froze the game until a restart. | 2 new tests, independent review |
| 3 | Cycles broken. `ArenaCommand`/`TuningOp` moved into `arena_manager`. The mDNS default moved into config. Architecture tests added (ADR 0001). | architecture tests |
| 4 | Config sections each own their defaults: 37 `d_*` functions and the 150-line `Config::default()` removed. `GameTunables` defaults now come from the config (they had disagreed: 0.2 vs 0.12 s, 8 vs 12). Dead `audio.sample_rate`, `channels` and `buffer_size` removed. A test keeps `config.yaml` and the defaults equal (ADR 0003). | byte-identical config snapshots before/after (defaults, empty DB, yaml, partial DB) |
| 5 | Dashboard: one `api()` and one `runAction()`. Every action shows pending state, a failure toast with the server text, and reverts on failure. One `Tuner` (ordered, locked during save/reset). Stale marker, endless SSE reconnect, escaped device text (ADR 0004). | `brain-rs/src/web/test/dashboard.mjs` (headless, 3×1280 + 1×390 px green), screenshots, two independent reviews |
| 6 | State machine: a transition lock plus `transition_from`/`transition_if` for every automatic transition. This fixes the race of two transitions at once, a stale cooldown timer cutting a later cooldown short, and late reactions to old events (ADR 0002). | 3 tests that fail before the fix, independent review (its finding is fixed with a regression test) |
| 7 | Provisioner: a skipped station gets its final state instead of staying at "found". `/api/state` reports a dead arena manager as an error instead of a made-up OFF. | new tests |
| 8 | `wled_manager.rs` tests moved to `wled_manager/tests.rs` (2321 → 1251 lines). Yarden's dead prototypes deleted. `AGENTS.md` stale claims fixed. CI workflow `.github/workflows/brain.yml`. | test count unchanged |
| 9 | `core::log_stream` owns the live log channel, which used to be a global in the API layer with a writer in `main.rs`. The music event loop moved into `music_manager`, and the audio manager follows the music events itself. | new tests, 512 green |
| 10 | One live-tuning implementation (`services/tuning.rs`): audio and arena are now just their parameter tables. The arena state hook holds a `Weak` handle to the manager instead of copying 10 shared fields. The flaky LED-timing test retries. | golden HTTP-contract test (byte-identical), independent review, 517 green |
| 11 | **Card 853 (Yarden: fight starts by shout only).** Guard tests: punches never start a fight, and a mic missing from boot is a red-light error. `audio.device` picks the USB mic by name. GAME.md and SOUND.md updated. | new tests. The real mic is a rig check. |
| 12 | **Card 854 (Yarden: accept the automatic sections).** The 10 sections picked automatically go in `music/segments.json`, which is now tracked and marks them `suggested`. The brain plays each track's section, with a fade-in, and the fight ends at the end of the section. `music.html?review=suggested` is the listening pass: play, nudge, save. | 526 green, the WAV cut test, a headless review-page round-trip on a copy |

## Pending: Yarden decisions

Each item says what is waiting and why. None of them blocks the event.

1. **Simulator tunables drifted from the brain.** `simulator/web/js/config.js` still uses
   `shout_margin_db` 15 (brain 30), `shout_min_duration_sec` 0.2 (0.12), `shout_sensitivity` 1.0 (0.4),
   `shout_score_threshold` 8 (12). It also keeps the old energy keys (`warming_energy_threshold`,
   `energy_decay_rate`, `shout_energy_multiplier`), which the brain ignores. Its header claims it
   mirrors config.yaml.
   - **Options:** (a) sync the sim to the brain, which changes the sim's feel; (b) keep the sim's values
     as a "proposal" set and label them as such.
2. **Two APIs for the same shout tunables, with different clamp ranges.**
   - The Config tab posts `/api/arena/config`, clamped in `audio_manager::update_shout_tunables`: min
     duration 0.05–0.28, gap ≤ 20.
   - The Shout tuning sliders post `/api/audio/tuning`, clamped in `audio_tuning`: 0.02–1.0, gap 0–30.
   - **Proposal:** drop the shout fields from the Config tab (keep the punch fields) and route
     `/api/arena/config` through `audio_tuning`, which gives one clamp table. This changes which UI
     owns the controls.
3. **Avishai's leftovers (his call).**
   - Root: `read_punching_bag.py`, `wled_udp_test.ipynb`, the orphan `uv.lock` + `.python-version`,
     `opencode.json` / `.mcp.json` / `config/mcporter.json` (three copies of one MCP config with
     `/Users/avishai` paths), `NOTES.md`.
   - Tracked log `brain/shadow_warrior_brain.log`, `punching_bag/code.py` / `main.py`, the legacy
     Python `brain/` and `legacy/`.
   - `legacy/wpa_supplicant.conf` holds real Wi-Fi passphrases in a **public** repo's history. Deleting
     the file does not remove them, so rotate those passwords.
4. **Live-show protection.** Dashboard "Apply effect" (WLED) and "Force state" can cut a running
   SHOUT/FIGHT show; `api/wled.rs` `apply_effect` stops realtime mode.
   - **Options:** refuse outside OFF/STANDBY/COOLDOWN, or confirm first. This is a product call.
5. **Which deploy path is canonical for 9.12:** `brain-rs/deploy/deploy.py` (station brain) or
   `simulator/live/pi/deploy.sh` (sim bridge + Chromium). The docs should name one and mark the other
   dev-only.

6. **The control API has no authentication.**
   - Anyone on the arena network can switch the game off, force states or change tuning.
   - Bodyless POSTs such as `/api/arena/suspend` need no CORS preflight, so a web page open on a
     phone that is on that network could trigger them.
   - This is fine if the dedicated arena AP has a password and is not shared with guests.
   - **Decision needed:** is the AP closed, or should the brain require a token or a same-origin
     check on POSTs?

## Pending: hardware-facing (verify on the rig, not merged)

- **Card 853:** the real USB mic (BOMGE U202 + cardioid, bead `abr`) is picked by `audio.device`,
  shouts fill the bar, and unplugging it gives the red light after the fault grace period. Calibrate
  the margin and sensitivity on site.
- **Card 854:** listen to the sections on the speaker. Check the fade-in. There is no fade-out at the end of a section, so the fight cuts off there. Copy `segments.json` next to the MP3s on the Pi.

These are state-machine gaps found by the audit. Each is a proposed bead.

- **BLE bag shows "connected" with notifications never started.** `connected=true` is set before
  `set_alpha`/`set_threshold`, and a `start_notifications` failure is only logged
  (`ble_manager.rs` ~285/189). Punches would never arrive while the dashboard says healthy.
  **Fix:** `mark_disconnected` on any post-connect failure.
- **Bag fight-mode write failure is swallowed.** It is never re-applied while connected
  (`ble_manager.rs` ~559). **Fix:** retry in the link-probe loop while desired ≠ acknowledged.
- **Tasmota plug never re-applied after a failed command.** `powered` starts at `false`, so unknown
  reads as off, and non-2xx answers publish no error (`tasmota_manager.rs` 80–132). **Fix:** a 5–10 s
  reconcile loop toward the current state's desired power, plus `powered: Option<bool>`.
- **WLED controller that reboots in STANDBY/COOLDOWN/fault light keeps its default look** until the
  next state change, because `WledConnected` for a known IP returns early. HTTP effect POSTs are also
  serial with a 5 s timeout each, so several dead controllers delay the next state's look by seconds.
- **Lost microphone needs a restart** (bead `8ev`). A radar that sees a static object keeps presence
  forever.
- **Speaker supervisor never re-opens a stale BlueZ link** (`speaker_manager.rs` ~165).
- **`BleManager::connect` has no overall timeout** while holding `ADAPTER_LOCK`.
- **`music_manager` leaks one audio device handle per fight** (`Box::leak`, ~252).
- **Retry loops:** reviewed. One shared `Backoff` was rejected; see "Convergence check".

## Proposed beads (not filed; need Yarden's OK)

- One bead per "hardware-facing" item above (P2 for BLE notifications and the Tasmota reconcile; P3
  for the rest).
- Close nothing. No existing bead was finished by this run.

## Backlog (software-only)

- **Tuning machinery duplicated:** done, round 10. The golden test also covers number-to-bool (expected output generated on the pre-refactor code). Was: `arena_tuning` and `audio_tuning` each have a `param!` table,
  `apply`/`reset`/`state`/`save_into_json` and a `tuning_base` in their manager. Extract one generic
  tuner.
- **`ArenaManager` shared fields:** done, round 10. The fields are plain locks, and `ArenaStateHook` holds a
  `Weak<ArenaManager>`.
- **API errors:** done. Every handler already uses `ApiResponse::error`. Rejected: a new error type,
  which would only forward to it. The one outlier is `/api/devices` (`{status}`/`{error}`, HTTP 500).
  Unifying it changes a client contract (the dashboard handles both shapes), so it is pending.
- **`FightEnded` published twice:** done, round 6. Only the transition's winner publishes it (933700d).
- **Empty `audio_manager::start_energy_decay_task`:** deleted with the fight-end path (933700d). The
  arena's decay task is the real one.
- **Sim ↔ brain contracts:** done. Architecture tests pin the SSE names and BLE UUIDs, and
  `api_state_has_the_fields_the_simulator_reads` pins the `/api/state` fields that the sim reads.
- **Flaky under load:** `wled_manager::tests::fight_punch_pulse_reaches_the_inner_strip_first`, a real-time UDP frame test (40-frame window). It failed once while another build ran and passed 4 of 4 runs alone.
- **Rejected:** a shared HTTP-client helper. Three call sites with different timeouts, so a helper
  would only forward to the builder.

## Convergence check (2026-11-30, end of run)

- **One implementation per concept:** config defaults, live tuning, arena transitions, event
  subscription, the log stream, the fight-end path and the dashboard's API calls each have one.
- **Layers:** the module layers are acyclic and enforced by `architecture_tests.rs` (ADR 0001).
  The one exception (`config` takes preset names from `led`) is approved.
- **Machine-checked conventions:** warnings are errors, layer rules, compare-and-set transitions,
  config.yaml equals the defaults, golden tuning contract, SSE names, BLE UUIDs, `/api/state` fields
  and CI.
- **Left, by reason:**
  - **Rejected: one shared `Backoff`.** The retry loops are different concepts:
    - `audio_manager` sleeps asynchronously, doubling from 5 s to 60 s.
    - `speaker_manager` counts ticks with a cap, publishes `SpeakerBackoff` events and keeps a
      passive reconnect check running during the wait.
    - `station_provisioner` keeps one backoff per station in a map.

    All they share is the one-line `(base * 2^n).min(cap)`. A common type would only forward to it,
    so it fails the deletion test. Changing their timing could also only be checked on the rig.
  - The `/api/devices` envelope, the duplicate shout APIs and the sim tunables are product calls,
    listed under "Pending: Yarden decisions".
- **Shout-tuning duplicate (pending decision 2)** is the one known duplicate of the same meaning.
  Merging it decides which dashboard screen owns the shout controls, which is a product call.
- **Result:** no further software-only cleanup is safe and high-value before the 9.12 event.
