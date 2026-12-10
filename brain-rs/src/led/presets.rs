//! Effect presets: the registry, looks and the [`PresetPicker`] rules are the renderer's
//! (`shadow-warrior-led`, re-exported here). [`PresetSelector`] is the brain side: one picker
//! shared by the realtime loop, the API and the dashboard, configured from `led:` in the config
//! and publishing `Event::PresetChanged` on every change.
use std::sync::Mutex;

use rand::rngs::StdRng;
use rand::SeedableRng;

use crate::core::{Event, SharedEventBus};
pub use shadow_warrior_led::presets::*;

/// Current preset per mode, shared between the realtime loop, the API and the dashboard.
/// An empty enabled list for a mode means "classic look" (no preset; `current` stays `None`).
pub struct PresetSelector {
    inner: Mutex<PresetPicker>,
    bus: Option<SharedEventBus>,
    /// `led.fight_look`: the preset FIGHT is drawn in (`Some(None)` = classic), whatever the picker says; `None` = the picker's.
    fight_look: Option<Option<PresetId>>,
}

impl PresetSelector {
    pub fn new(shout: Vec<PresetId>, fight: Vec<PresetId>, bus: Option<SharedEventBus>) -> Self {
        Self::with_rng(shout, fight, bus, StdRng::from_entropy())
    }

    pub fn with_rng(shout: Vec<PresetId>, fight: Vec<PresetId>, bus: Option<SharedEventBus>, rng: StdRng) -> Self {
        PresetSelector { inner: Mutex::new(PresetPicker::new(shout, fight, rng)), bus, fight_look: None }
    }

    /// With a FIGHT look (`led.fight_look`): FIGHT is drawn in `look` (`None` = classic); the picker goes on as without it.
    pub fn with_fight_look(mut self, look: Option<Option<PresetId>>) -> Self {
        self.fight_look = look;
        self
    }

    /// The FIGHT look: `Some(preset or None = classic)` when `led.fight_look` names one, `None` = FIGHT shows the picker's preset.
    pub fn fight_look(&self) -> Option<Option<PresetId>> {
        self.fight_look
    }

    /// The preset `mode` is drawn in: the FIGHT look in FIGHT when one is set, else the picker's current preset.
    pub fn showing(&self, mode: Mode) -> Option<PresetId> {
        match (mode, self.fight_look) {
            (Mode::Fight, Some(look)) => look,
            _ => self.current(mode),
        }
    }

    /// No presets at all: both modes keep the classic scenes.
    pub fn classic() -> Self {
        Self::new(Vec::new(), Vec::new(), None)
    }

    /// From the config lists (unknown names are skipped; an empty list = classic look).
    pub fn from_config(led: &crate::config::LedConfig, bus: Option<SharedEventBus>) -> Self {
        let parse = |names: &[String]| -> Vec<PresetId> {
            let mut out: Vec<PresetId> = Vec::new();
            for n in names {
                match PresetId::parse(n) {
                    Some(p) if !out.contains(&p) => out.push(p),
                    Some(_) => {}
                    None => tracing::warn!("led: unknown preset '{n}' ignored"),
                }
            }
            out
        };
        Self::new(parse(&led.shout_presets), parse(&led.fight_presets), bus).with_fight_look(parse_fight_look(&led.fight_look))
    }

    #[cfg(test)]
    pub fn enabled(&self, mode: Mode) -> Vec<PresetId> {
        self.inner.lock().unwrap().enabled(mode).to_vec()
    }

    /// The preset of `mode` (the last one that ran, or was forced); `None` = classic look.
    pub fn current(&self, mode: Mode) -> Option<PresetId> {
        self.inner.lock().unwrap().current(mode)
    }

    fn publish(&self, mode: Mode, p: Option<PresetId>) {
        if let (Some(bus), Some(p)) = (&self.bus, p) {
            bus.publish(Event::PresetChanged { mode: mode.as_str().to_string(), preset: p.name().to_string() });
        }
    }

    /// A mode starts: SHOUT picks a random enabled preset (not the one that ran last time, when there is a choice);
    /// FIGHT starts in the activity meter's fire base (inferno) when it is enabled (`PresetPicker::enter`).
    pub fn enter(&self, mode: Mode) -> Option<PresetId> {
        let p = self.inner.lock().unwrap().enter(mode);
        self.publish(mode, p);
        p
    }

    /// Mid-mode change (fight bar full): a different random preset, an instant cut.
    pub fn advance(&self, mode: Mode) -> Option<PresetId> {
        self.change(mode)
    }

    fn change(&self, mode: Mode) -> Option<PresetId> {
        let p = self.inner.lock().unwrap().change(mode);
        self.publish(mode, p);
        p
    }

    /// Debug / dashboard hook: make `p` the preset of `mode` now (even if it is not enabled).
    pub fn force(&self, mode: Mode, p: PresetId) {
        self.inner.lock().unwrap().force(mode, p);
        self.publish(mode, Some(p));
    }
}

/// `led.fight_look`: `""` = none, `classic` = the ember fight, a preset name (matched loosely, as the lists); an unknown name is
/// logged and treated as none.
pub fn parse_fight_look(name: &str) -> Option<Option<PresetId>> {
    let n = name.trim();
    if n.is_empty() {
        return None;
    }
    if n.eq_ignore_ascii_case("classic") {
        return Some(None);
    }
    match PresetId::parse(n) {
        Some(p) => Some(Some(p)),
        None => {
            tracing::warn!("led.fight_look: unknown preset '{n}' ignored (FIGHT shows the picker's preset)");
            None
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

#[test]
fn selector_enters_advances_and_forces_with_events() {
    let bus: SharedEventBus = std::sync::Arc::new(crate::core::EventBus::new(64));
    let mut rx = bus.subscribe();
    let sel = PresetSelector::with_rng(PresetId::ALL.to_vec(), PresetId::ALL.to_vec(), Some(bus), StdRng::seed_from_u64(3));
    assert_eq!(sel.current(Mode::Fight), None);
    let first = sel.enter(Mode::Fight).unwrap();
    assert_eq!(sel.current(Mode::Fight), Some(first));
    for _ in 0..50 {
        let before = sel.current(Mode::Fight).unwrap();
        let next = sel.advance(Mode::Fight).unwrap();
        assert_ne!(before, next, "full fight bar never repeats the preset");
    }
    sel.force(Mode::Shout, PresetId::IceGhost);
    assert_eq!(sel.current(Mode::Shout), Some(PresetId::IceGhost));
    assert_eq!(sel.current(Mode::Fight).is_some(), true);
    // events: one PresetChanged per change, with mode and name
    let mut changed = Vec::new();
    while let Some(e) = rx.try_recv() {
        if let Event::PresetChanged { mode, preset } = e {
            changed.push((mode, preset));
        }
    }
    assert_eq!(changed.len(), 52);
    assert_eq!(changed[0], ("fight".to_string(), first.name().to_string()));
    assert_eq!(changed.last().unwrap(), &("shout".to_string(), "ice_ghost".to_string()));
}

#[test]
fn per_mode_lists_limit_the_picks_and_empty_means_classic() {
    let led = crate::config::LedConfig {
        shout_presets: vec!["inferno".into(), "bogus".into()],
        fight_presets: vec!["storm".into(), "ice".into()],
        ..Default::default()
    };
    let sel = PresetSelector::from_config(&led, None);
    assert_eq!(sel.enabled(Mode::Shout), vec![PresetId::Inferno]);
    assert_eq!(sel.enabled(Mode::Fight), vec![PresetId::Storm, PresetId::IceGhost]);
    for _ in 0..40 {
        assert_eq!(sel.enter(Mode::Shout), Some(PresetId::Inferno));
        assert!(matches!(sel.enter(Mode::Fight), Some(PresetId::Storm | PresetId::IceGhost)));
    }
    let none = PresetSelector::from_config(&crate::config::LedConfig { shout_presets: vec![], fight_presets: vec![], ..Default::default() }, None);
    assert_eq!(none.enter(Mode::Shout), None);
    assert_eq!(none.enter(Mode::Fight), None);
    // the default config enables everything
    let all = PresetSelector::from_config(&crate::config::LedConfig::default(), None);
    assert_eq!(all.enabled(Mode::Shout).len(), 5);
    assert_eq!(all.enabled(Mode::Fight).len(), 5);
}
}
