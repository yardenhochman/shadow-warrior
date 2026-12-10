//! Strips of a configured WLED controller as renderer layouts. [`ColumnLayout`] and
//! [`append_strip`] are the renderer's (the `shadow-warrior-led` crate); this adds the brain's
//! controller config on top.
pub use shadow_warrior_led::layout::*;

use crate::config::WledController;

/// The strips of controller number `index`, in the order they sit in its LED range.
pub fn controller_strips(
    c: &WledController,
    index: usize,
    columns_total: usize,
) -> Vec<ColumnLayout> {
    c.strip_specs(index)
        .into_iter()
        .map(|s| {
            // a dead prefix that would leave no column (the device reported fewer LEDs than
            // configured) is ignored: the whole strip is drawn
            let dead = if s.dead_leds < s.leds { s.dead_leds } else { 0 };
            ColumnLayout::new(s.column, columns_total, s.leds - dead, s.reverse).with_dead(dead)
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::StripConfig;

    #[test]
    fn controller_strips_follow_config_order() {
        let c = WledController {
            ip: "x".into(),
            num_leds: 120,
            strips: vec![
                StripConfig {
                    column: 3,
                    leds: 60,
                    reverse: false,
                    dead_leds: 0,
                },
                StripConfig {
                    column: 2,
                    leds: 60,
                    reverse: true,
                    dead_leds: 0,
                },
            ],
            auto_layout: false,
            ..Default::default()
        };
        let s = controller_strips(&c, 0, 4);
        assert_eq!((s[0].column, s[0].reverse), (3, false));
        assert_eq!((s[1].column, s[1].reverse), (2, true));
        let single = WledController {
            ip: "y".into(),
            num_leds: 180,
            strips: vec![],
            auto_layout: false,
            ..Default::default()
        };
        let s = controller_strips(&single, 2, 4);
        assert_eq!((s.len(), s[0].column, s[0].leds), (1, 2, 180));
    }
}
