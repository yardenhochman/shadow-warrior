# 0005 The LED renderer is a crate shared with the simulator

Date: 2026-11-30. Status: accepted. Amends 0001 ("One binary, one module tree"). Enforced by
`architecture_tests::led_crate_is_a_pure_renderer`, the golden frame tests and the wasm parity test.

## Decision

The SHOUT and FIGHT renderer (compositor, layers, scenes, the five effect presets, the preset-pick
rules) is a second crate in the brain's Cargo workspace: `brain-rs/led`, package
`shadow-warrior-led`. The brain depends on it. The browser simulator runs the same crate as
WebAssembly (`brain-rs/led-wasm`, built into `simulator/web/js/led-wasm/`).

## Why

The simulator had its own JavaScript copy of the LED looks. The presets were ported from it to Rust
by hand, and the two copies drifted. With one crate, a simulator frame is a brain frame for the same
inputs, so a look judged in the simulator is the look on the strip.

## Rules

- The crate is a pure renderer. Its only dependencies are `rand` and `libm` without default
  features, so it builds for `wasm32-unknown-unknown`. No tokio, axum, tracing, config store or
  event bus. Inputs arrive as plain values (`LiveInputs`, `SceneStyle`, `ColumnLayout`, `PresetId`).
- Float maths goes through `math::DetMath`: the pure-Rust `libm` on every target, never std's
  `exp`, `sin`, `cos` or `powf`. Those call the platform library (glibc with or without FMA on the PC
  and the Pi, a musl port in wasm), which rounds differently in rare cases. With std maths, the wasm
  build differed from the brain in 1 byte, by 1 level, over the whole parity script. Switching the
  brain to `libm` changed that same byte and nothing else. The PC and the Pi now render the same
  bytes too.
- What needs the brain stays in the brain's `led` module (`brain-rs/src/led`). That covers
  `PresetSelector` (a shared `PresetPicker` that publishes `Event::PresetChanged`), the config to
  style mapping, and controller layouts from `wled.controllers`. The brain's `led` module
  re-exports the crate, so brain code keeps one `crate::led` path.
- `arena::ArenaScene` is the entry point for both users. The brain's `wled_manager::Scene` and the
  wasm wrapper only feed it events and draw what it returns.
- `cargo test` in `brain-rs/` tests both crates (`default-members`). The brain binary is still the
  only binary, and offline tools stay subcommands (0001).
- Frame parity is tested. `led/testdata/script.json` is one input script. Its frame hashes in
  `led/testdata/golden.txt` are checked by three tests: the brain's realtime path
  (`wled_manager::led_golden`), the crate (`arena::tests`) and the wasm build
  (`simulator/web/test/led_parity.mjs`). A deliberate look change regenerates the file
  (`LED_GOLDEN_WRITE=1 cargo test led_golden`) and rebuilds the wasm (`just wasm`).

## Consequences

- The crate's public items are its API, so the brain's `-D warnings` no longer catches renderer code
  that only the brain could have used. The crate's own tests and the parity tests cover it.
- Changing the renderer means rebuilding the committed wasm. CI fails when the committed build is
  stale.
