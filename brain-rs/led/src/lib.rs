//! Layered LED renderer for the arena strips (WLED realtime scenes).
//!
//! A scene is a stack of [`Layer`]s composited at a fixed frame rate into one RGB frame:
//!
//! * **persistent layers** (`Compositor::push`) live as long as the scene: a base texture,
//!   the energy bar, a live-shout glow...
//! * **one-shot layers** (`Compositor::spawn`) are created by an event (a punch) and removed
//!   when they report `done()`. Their number is capped, so memory and CPU stay bounded.
//!
//! Layers are pure functions of `(dt, Inputs)` and draw into one reused buffer, so rendering
//! does no per-frame allocation and tests are exact. Colours are display-space `f32` (what the
//! eye should see); WLED applies its own gamma. Standby ([`standby`]) and cooldown ([`cooldown`]) are realtime too;
//! the layered scenes are for the states that react live (shout, fight).
//!
//! This crate is the renderer only: no async runtime, no config store, no event bus. The brain
//! (`brain-rs/src/led`, `wled_manager`) feeds it from its events and config; the browser simulator
//! runs the same code as WebAssembly (`brain-rs/led-wasm`), so a sim frame is a brain frame
//! (docs/architecture/decisions/0005). [`arena::ArenaScene`] is the whole SHOUT / FIGHT look on
//! every strip, the entry point both use.

pub mod arena;
mod blend;
pub mod cooldown;
pub mod fight_table;
mod compositor;
mod input;
mod layer;
mod math;
pub mod layout;
pub mod layers;
pub mod meter;
mod px;
pub mod presets;
pub mod punch_v2;
pub mod smooth;
pub mod scenes;
pub mod shout_fx;
pub mod standby;

#[cfg(test)]
mod preview;
#[cfg(test)]
mod stage_tests;

pub use blend::Blend;
pub use compositor::Compositor;
pub use input::{LiveInputs, ShoutScoring};
pub use layer::{FxLevels, Inputs, Punch, STRONG_PUNCH_POWER};
pub use layout::ColumnLayout;
