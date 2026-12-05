//! The brain side of the arena LEDs. The renderer itself (compositor, layers, scenes, effect
//! presets) is the `shadow-warrior-led` crate (`brain-rs/led`), shared with the browser simulator
//! through WebAssembly (docs/architecture/decisions/0005); it is re-exported here so the brain
//! keeps one `led` path. This module adds what needs the brain: the shared [`presets::PresetSelector`]
//! (publishes on the event bus) and the controller layouts from the WLED config ([`layout`]).
pub mod beat;
pub mod layout;
pub mod presets;
pub mod roles;

pub use shadow_warrior_led::{arena, ColumnLayout, Inputs};
