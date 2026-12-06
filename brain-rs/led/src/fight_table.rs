//! The FIGHT effects table (Yarden 6.12, ported from the lab's `fightfx.js`): nine effects, each a ROW with its own gates, so he decides
//! where every effect enters. There is no theme meter and no tier gating any more: the colours are the scene's own.
//!
//! A punch fires every row that is on, whose two ranges hold (bounds inclusive: punch power 0..100 and the dance fill 0..1 as the punch
//! lands) and whose own counter reached `every`, in TABLE ORDER, at most `max_extra` of them per punch. The table order is the
//! priority; a row cut by the limit keeps its turn for the next qualifying punch. Default: only the heat ring is on (power 75..100 at any
//! dance fill, every punch, brightness 1, the scene's colour), at most one extra effect per punch.
//!
//! Config: `led.fight_fx` is a JSON object with the lab's own keys: `maxExtra` and `x_<key>_<field>` (`on`, `pFrom`, `pTo`, `fFrom`,
//! `fTo`, `every`, `gain`, `colMode`); keys it does not know are logged and skipped. Only the heat ring has a "scene colour"
//! (colMode 0: the hue of the scene's base colour); the other rows always keep the game's own colours (not ported: colMode 2 hand-picked).
use crate::presets::accent::Accent;
use crate::presets::{rig::Tier, PresetId};

/// One effect of the table, with the game's own gain and the weakest punch it was made for.
struct Effect {
    key: &'static str,
    preset: PresetId,
    tier: Tier,
    kind: usize,
    base_gain: f32,
    power: f32,
}

/// The nine effects in table order (= the lab's `tierset.js` EFFECTS).
const EFFECTS: [Effect; 9] = [
    Effect { key: "heat", preset: PresetId::Inferno, tier: Tier::Hook, kind: 1, base_gain: 0.6, power: 75.0 },
    Effect { key: "ko", preset: PresetId::RetroArcade, tier: Tier::Heavy, kind: 0, base_gain: 1.0, power: 75.0 },
    Effect { key: "pix", preset: PresetId::RetroArcade, tier: Tier::Heavy, kind: 1, base_gain: 1.0, power: 75.0 },
    Effect { key: "fire", preset: PresetId::RetroArcade, tier: Tier::Heavy, kind: 2, base_gain: 1.0, power: 75.0 },
    Effect { key: "ltn", preset: PresetId::Storm, tier: Tier::Heavy, kind: 0, base_gain: 1.0, power: 75.0 },
    Effect { key: "thu", preset: PresetId::Storm, tier: Tier::Heavy, kind: 1, base_gain: 1.0, power: 75.0 },
    Effect { key: "hail", preset: PresetId::Storm, tier: Tier::Heavy, kind: 2, base_gain: 1.0, power: 75.0 },
    Effect { key: "gust", preset: PresetId::Storm, tier: Tier::Hook, kind: 0, base_gain: 0.8, power: 45.0 },
    Effect { key: "rum", preset: PresetId::Storm, tier: Tier::Hook, kind: 1, base_gain: 0.8, power: 45.0 },
];

/// The settings of one row.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Row {
    pub on: bool,
    pub p_from: f32,
    pub p_to: f32,
    pub f_from: f32,
    pub f_to: f32,
    /// Every Nth qualifying punch fires it (1 = every one).
    pub every: u32,
    pub gain: f32,
    /// 0 = the scene's colour (heat ring only), 1 = the game's own colours.
    pub col_mode: u32,
}

/// What a fired row asks the arena to play: the accent, its strength and the hue override (the scene's colour), if any.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Fired {
    pub accent: Accent,
    pub gain: f32,
    pub hue: Option<f32>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct FightTable {
    rows: [Row; 9],
    max_extra: usize,
    counts: [u32; 9],
}

/// The hue of the scene's base colour: the fight starts in Inferno (`meter::BASE_PRESET`), whose rise colour [1, .235, .15] is hue 6.
pub const SCENE_BASE_HUE: f32 = 6.0;

fn default_row(e: &Effect) -> Row {
    Row { on: e.key == "heat", p_from: e.power, p_to: 100.0, f_from: 0.0, f_to: 1.0, every: 1, gain: 1.0, col_mode: 0 }
}

impl Default for FightTable {
    fn default() -> Self {
        FightTable { rows: std::array::from_fn(|i| default_row(&EFFECTS[i])), max_extra: 1, counts: [0; 9] }
    }
}

impl FightTable {
    pub fn rows(&self) -> &[Row; 9] {
        &self.rows
    }

    pub fn max_extra(&self) -> usize {
        self.max_extra
    }

    /// Back to the defaults (heat ring only).
    pub fn reset(&mut self) {
        *self = FightTable::default();
    }

    /// One lab key (`maxExtra`, `x_<key>_<field>`): false when the key is unknown or `x` is not finite (the caller logs it and skips it).
    /// A row switched off, or whose `every` changed, starts counting afresh.
    pub fn set(&mut self, key: &str, x: f32) -> bool {
        if !x.is_finite() {
            return false;
        }
        if key == "maxExtra" {
            self.max_extra = x.round().clamp(0.0, 9.0) as usize;
            return true;
        }
        let parts: Vec<&str> = key.splitn(3, '_').collect();
        let [pre, name, field] = parts.as_slice() else { return false };
        let Some(i) = EFFECTS.iter().position(|e| e.key == *name).filter(|_| *pre == "x") else { return false };
        let r = &mut self.rows[i];
        let every = r.every;
        match *field {
            "on" => r.on = x > 0.0,
            "pFrom" => r.p_from = x,
            "pTo" => r.p_to = x,
            "fFrom" => r.f_from = x,
            "fTo" => r.f_to = x,
            "every" => r.every = x.round().max(1.0) as u32,
            "gain" => r.gain = x,
            "colMode" => r.col_mode = if x.round() == 0.0 { 0 } else { 1 },
            _ => return false,
        }
        if !r.on || r.every != every {
            self.counts[i] = 0;
        }
        true
    }

    /// Which rows a punch of `power` 0..100 fires when the dance fill is `full` 0..1 (indexes into the table). `commit` moves the counters.
    pub fn plan(&mut self, power: f32, full: f32, commit: bool) -> Vec<usize> {
        let mut counts = self.counts;
        for (i, r) in self.rows.iter().enumerate() {
            if !r.on {
                counts[i] = 0;
            }
        }
        let mut eligible = Vec::new();
        if power.is_finite() {
            let p = power.clamp(0.0, 100.0);
            for (i, r) in self.rows.iter().enumerate() {
                if !r.on || p < r.p_from || p > r.p_to || full < r.f_from || full > r.f_to {
                    continue;
                }
                counts[i] += 1;
                if counts[i] >= r.every {
                    eligible.push(i);
                }
            }
        }
        eligible.truncate(self.max_extra);
        for &i in &eligible {
            counts[i] = 0;
        }
        if commit {
            self.counts = counts;
        }
        eligible
    }

    /// One punch: the accents to play (see [`FightTable::plan`]; the counters move on).
    pub fn punch(&mut self, power: f32, full: f32) -> Vec<Fired> {
        self.plan(power, full, true)
            .into_iter()
            .map(|i| {
                let (e, r) = (&EFFECTS[i], &self.rows[i]);
                Fired {
                    accent: Accent::Kind { preset: e.preset, tier: e.tier, kind: e.kind },
                    gain: e.base_gain * r.gain,
                    hue: (i == 0 && r.col_mode == 0).then_some(SCENE_BASE_HUE),
                }
            })
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn table(kv: &[(&str, f32)]) -> FightTable {
        let mut t = FightTable::default();
        for (k, v) in kv {
            assert!(t.set(k, *v), "{k}");
        }
        t
    }

    #[test]
    fn the_default_is_the_heat_ring_for_power_75_up_at_any_fill() {
        let mut t = FightTable::default();
        for full in [0.0, 0.5, 1.0] {
            assert_eq!(t.plan(74.9, full, false), Vec::<usize>::new(), "below 75");
            assert_eq!(t.plan(75.0, full, false), vec![0], "75 included");
            assert_eq!(t.plan(100.0, full, false), vec![0]);
        }
        let f = t.punch(90.0, 0.0);
        assert_eq!(f.len(), 1);
        assert_eq!((f[0].gain, f[0].hue), (0.6, Some(SCENE_BASE_HUE)));
        assert!(matches!(f[0].accent, Accent::Kind { preset: PresetId::Inferno, tier: Tier::Hook, kind: 1 }));
    }

    #[test]
    fn ranges_every_nth_and_the_limit_follow_the_lab() {
        let mut t = table(&[("x_heat_on", 1.0), ("x_ko_on", 1.0), ("x_ko_pFrom", 80.0), ("x_ko_every", 2.0), ("maxExtra", 1.0), ("x_gust_on", 1.0)]);
        // 80: heat and ko (first of 2: not yet) and gust (45..100) qualify; the limit is one, in table order
        assert_eq!(t.plan(80.0, 0.5, true), vec![0]);
        // ko counted once; its second qualifying punch fires it, but heat has the priority and the limit is 1
        assert_eq!(t.plan(80.0, 0.5, true), vec![0], "heat first");
        let mut t = table(&[("x_heat_on", 0.0), ("x_ko_on", 1.0), ("x_ko_pFrom", 80.0), ("x_ko_every", 2.0), ("maxExtra", 1.0)]);
        assert_eq!(t.plan(79.0, 0.5, true), Vec::<usize>::new(), "below ko's range: no count");
        assert_eq!(t.plan(80.0, 0.5, true), Vec::<usize>::new(), "1st of 2");
        assert_eq!(t.plan(80.0, 0.5, false), vec![1], "2nd of 2 (preview)");
        assert_eq!(t.plan(80.0, 0.5, true), vec![1], "2nd of 2");
        assert_eq!(t.plan(80.0, 0.5, true), Vec::<usize>::new(), "the counter restarted");
        // the dance fill gate, bounds inclusive
        let mut t = table(&[("x_heat_fFrom", 0.3), ("x_heat_fTo", 0.6)]);
        assert_eq!([0.29, 0.3, 0.6, 0.61].map(|f| t.plan(90.0, f, false).len()), [0, 1, 1, 0]);
    }

    #[test]
    fn a_row_cut_by_the_limit_keeps_its_turn() {
        let mut t = table(&[("x_heat_on", 1.0), ("x_gust_on", 1.0), ("maxExtra", 1.0)]);
        // power 80: heat and gust both qualify; heat wins, gust is cut but its counter is not reset
        assert_eq!(t.plan(80.0, 0.0, true), vec![0]);
        // power 60: only gust qualifies and fires at once
        assert_eq!(t.plan(60.0, 0.0, true), vec![7]);
        let mut t = table(&[("x_heat_on", 1.0), ("x_gust_on", 1.0), ("maxExtra", 2.0)]);
        assert_eq!(t.plan(80.0, 0.0, true), vec![0, 7]);
        let mut t = table(&[("maxExtra", 0.0)]);
        assert!(t.plan(95.0, 0.0, true).is_empty());
    }

    #[test]
    fn bad_input_is_refused_not_fatal() {
        let mut t = FightTable::default();
        assert!(!t.set("x_heat_pFrom", f32::NAN) && !t.set("x_nope_on", 1.0) && !t.set("bogus", 1.0) && !t.set("x_heat_zzz", 1.0));
        assert_eq!(t, FightTable::default());
        assert!(t.set("x_heat_pTo", 90.0));
        assert_eq!((t.rows()[0].p_from, t.rows()[0].p_to), (75.0, 90.0));
        assert!(t.plan(f32::NAN, 0.0, true).is_empty());
        t.reset();
        assert_eq!(t, FightTable::default());
    }
}
