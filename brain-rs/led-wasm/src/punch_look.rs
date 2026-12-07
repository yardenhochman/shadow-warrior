//! The FIGHT punch look and effects-table knobs of Yarden's lab values (6.12), for the simulator's `brainleds.js`:
//! `led.punch_fx` (one knob by name) and `led.fight_fx` (the lab's `maxExtra` / `x_<effect>_<field>` keys).
//! A second `impl` block of [`LedRenderer`] so the knobs sit apart from the older renderer API; wired with `mod punch_look;`
//! in `lib.rs`. The names are those of `shadow_warrior_led::layers::fight_fx::PUNCH_PARAMS` and `fight_table`.
use crate::LedRenderer;
use wasm_bindgen::prelude::*;

#[wasm_bindgen]
impl LedRenderer {
    /// `led.punch_fx`: one punch look knob (`amp0`, `strong_amp`, `strong_white`, `festive_exp`, `echo_gap`, `echo_decay`,
    /// `rise_strong`, `rise_look`, `rise_level`, `rise_by_power`, `rise_start_at`, `rise_snap`; the open choices for 7.12: `rise_shape`,
    /// `ring_*`, `flash_guard`, `flash_guard_amp`, `flash_guard_per_sec`; Punch v2: `v2` and the 25 `v2_*` knobs of
    /// `punch_v2::V2_KEYS`). False = unknown key or not finite.
    /// A change rebuilds the fight strips (an instant cut).
    pub fn set_punch_param(&mut self, key: &str, value: f32) -> bool {
        self.scene.set_punch_param(key, value)
    }

    /// `led.fight_fx`: one key of the FIGHT effects table (`maxExtra`, `x_<effect>_<field>`). False = unknown key or not finite.
    pub fn set_fight_table(&mut self, key: &str, value: f32) -> bool {
        self.scene.set_fight_table(key, value)
    }

    /// The effects table back to its defaults (the heat ring on for power 75+, the other rows off).
    pub fn reset_fight_table(&mut self) {
        self.scene.reset_fight_table();
    }
}
