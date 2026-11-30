# 0001 Brain module layers and the event subscription

Date: 2026-11-30. Status: accepted. Enforced by `brain-rs/src/architecture_tests.rs` and `just check`.

## Layers

Lowest first. A module may use only the layers below it:

1. `core`: event bus and `Subscription`, the arena state machine, the hardware status registry.
2. `config` (settings and their defaults), `models` (API/status shapes), `led` (pure renderers).
3. `services`: one manager per device or concern. A service's request protocol lives with the
   service that answers it. For example, `ArenaCommand` is in `services/arena_manager.rs`.
4. `api`: axum handlers over services.
5. `main.rs`: wiring only.

One exception is approved. `config` takes its default preset lists from `led::presets::all_names()`.
The catalogue of preset names is the LED module's to own. Copying the names into `config` would
create a second source of truth, and the edge has no runtime coupling.

## One binary, one module tree

Amended by 0005: the LED renderer is a second workspace crate (`brain-rs/led`), shared with the
browser simulator as WebAssembly. It sits below every brain layer and depends on none of them.

There is no library target in the brain package. The library re-declared every module next to `main.rs`, compiled them
twice and carried `#![allow(dead_code)]`, which hid all dead code. Offline tools are subcommands of
the brain binary: `eval-wav`, `shout-replay` and `config`. A new tool follows the same pattern.

`just check` treats every warning as an error, dead code included.

## Event bus consumers

`EventBus::subscribe()` returns a `Subscription`. This is the only way to read events:

- When a consumer lags, it skips ahead, and the skip is logged with its source location.
- A `None` result means the bus has been dropped.

Before this decision, each consumer handled `RecvError` in its own way. The arena and WLED loops
exited for good on lag, which would freeze the game until a restart.
