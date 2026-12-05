//! The punch effects gallery's roles on the brain (docs/GAME.md "Punch effects gallery"; the simulator's
//! `simulator/web/js/punch_fx.js` `PunchRoles`). Every punch gets the **base** look (flash, rise, fall); a strong punch
//! then gets the next effect of the **strong** role (several rotate); a full FIGHT bar plays every effect of the
//! **bar-full** role. Nothing in a role = no accent.
//!
//! The roles come from `led.punch_base`, `led.punch_strong` and `led.punch_barfull` (config.yaml / the config DB), which the
//! simulator's "Save my picks" writes from its picks `prefs.fxBase` / `prefs.fxrole:<id>` (simulator/live/picks.py). Every
//! effect of the renderer's catalogue (`presets::accent::Accent::all`: 4 base looks, 44 accents) can be named. An id the
//! renderer does not know is logged and skipped, never an error.
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;

use shadow_warrior_led::layers::BaseLook;
use shadow_warrior_led::presets::accent::Accent;
use tracing::{info, warn};

use crate::config::LedConfig;

/// Parsed roles plus the strong-accent rotation (shared by every scene of the process, as the sim keeps its turn).
#[derive(Debug, Clone)]
pub struct PunchRoles {
    pub base: BaseLook,
    pub strong: Vec<Accent>,
    pub barfull: Vec<Accent>,
    turn: Arc<AtomicUsize>,
}

impl Default for PunchRoles {
    /// The defaults (the sim's `DEFAULT_BASE` / `DEFAULT_ROLES`): the comet, the strong punch's echo and sparks, the explosion.
    fn default() -> Self {
        PunchRoles { base: BaseLook::Comet, strong: vec![Accent::Strong], barfull: vec![Accent::Explosion], turn: Arc::default() }
    }
}

/// Accent ids from a comma (or whitespace) separated list, in the catalogue's order (the sim's `inRole`, so the strong
/// rotation runs in the same order whatever order the list is written in); unknown ones are logged and skipped,
/// duplicates dropped.
fn accents(role: &str, list: &str) -> Vec<Accent> {
    let all = Accent::all();
    let mut out: Vec<Accent> = Vec::new();
    for id in list.split([',', ' ', '\t', '\n']).map(str::trim).filter(|s| !s.is_empty()) {
        match Accent::parse(id) {
            Some(a) if !out.contains(&a) => out.push(a),
            Some(_) => {}
            None => warn!("Punch roles: led.punch_{role} names '{id}', which the LED renderer does not have; skipped"),
        }
    }
    out.sort_by_key(|a| all.iter().position(|x| x == a));
    out
}

impl PunchRoles {
    pub fn from_config(led: &LedConfig) -> Self {
        let base = BaseLook::parse(&led.punch_base).unwrap_or_else(|| {
            warn!("Punch roles: led.punch_base '{}' is not a base look (base, base_fill, base_white, base_amber); using the comet", led.punch_base);
            BaseLook::Comet
        });
        let roles = PunchRoles { base, strong: accents("strong", &led.punch_strong), barfull: accents("barfull", &led.punch_barfull), turn: Arc::default() };
        info!(
            "Punch roles: base {}, strong [{}], bar full [{}]",
            roles.base.id(),
            roles.strong.iter().map(Accent::id).collect::<Vec<_>>().join(", "),
            roles.barfull.iter().map(Accent::id).collect::<Vec<_>>().join(", ")
        );
        roles
    }

    /// The accent for the next strong punch: rotates through the strong role (`None` = none assigned).
    pub fn next_strong(&self) -> Option<Accent> {
        if self.strong.is_empty() {
            return None;
        }
        Some(self.strong[self.turn.fetch_add(1, Ordering::Relaxed) % self.strong.len()])
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn defaults_match_the_sims() {
        let r = PunchRoles::from_config(&LedConfig::default());
        assert_eq!(r.base, BaseLook::Comet);
        assert_eq!(r.strong, vec![Accent::Strong]);
        assert_eq!(r.barfull, vec![Accent::Explosion]);
    }

    /// Every id the catalogue lists can be named; unknown ids are skipped, the rest still play; strong rotates.
    #[test]
    fn every_catalogue_id_parses_unknown_ones_are_skipped_and_strong_rotates() {
        let all: Vec<String> = Accent::all().iter().map(Accent::id).collect();
        assert_eq!(all.len(), 44, "the gallery's 44 accents (with the 4 base looks: 48 effects)");
        let led = LedConfig { punch_strong: all.join(","), ..LedConfig::default() };
        assert_eq!(PunchRoles::from_config(&led).strong.len(), 44);
        for b in BaseLook::ALL {
            let led = LedConfig { punch_base: b.id().into(), ..LedConfig::default() };
            assert_eq!(PunchRoles::from_config(&led).base, b);
        }
        let led = LedConfig {
            punch_base: "nonsense".into(),
            punch_strong: "sig:thunder, no_such_fx ,pulse,sig:thunder".into(),
            punch_barfull: "".into(),
            ..LedConfig::default()
        };
        let r = PunchRoles::from_config(&led);
        assert_eq!(r.base, BaseLook::Comet, "a bad base falls back to the comet");
        assert_eq!(r.strong.iter().map(Accent::id).collect::<Vec<_>>(), ["pulse", "sig:thunder"], "catalogue order");
        assert!(r.barfull.is_empty(), "empty role = no accent");
        let seq: Vec<String> = (0..4).map(|_| r.next_strong().unwrap().id()).collect();
        assert_eq!(seq, ["pulse", "sig:thunder", "pulse", "sig:thunder"]);
        let none = PunchRoles { strong: vec![], ..r };
        assert_eq!(none.next_strong(), None);
    }

    // ------------------------------------------------------------ edge cases (independent verification, 5.12)

    /// Whitespace around ids and the separators (spaces, tabs, newlines, empty items), duplicates and case: ids are trimmed,
    /// duplicates dropped (catalogue order), ids are case sensitive (an upper-case id is unknown and skipped).
    #[test]
    fn whitespace_duplicates_and_case_in_role_lists() {
        let led = LedConfig {
            punch_base: "  base_white\t".into(),
            punch_strong: " pulse ,\t\tsig:thunder\n,pulse,, ,PULSE,sig:thunder ".into(),
            punch_barfull: "explosion,explosion, ,".into(),
            ..LedConfig::default()
        };
        let r = PunchRoles::from_config(&led);
        assert_eq!(r.base, BaseLook::White, "the base id is trimmed");
        assert_eq!(r.strong.iter().map(Accent::id).collect::<Vec<_>>(), ["pulse", "sig:thunder"]);
        assert_eq!(r.barfull, vec![Accent::Explosion]);
        for blank in ["", " ", ",,,", "\n\t"] {
            let r = PunchRoles::from_config(&LedConfig { punch_strong: blank.into(), punch_barfull: blank.into(), ..LedConfig::default() });
            assert!(r.strong.is_empty() && r.barfull.is_empty() && r.next_strong().is_none(), "{blank:?}: no accents");
        }
        let r = PunchRoles::from_config(&LedConfig { punch_base: "".into(), ..LedConfig::default() });
        assert_eq!(r.base, BaseLook::Comet, "an empty base is the comet");
    }

    /// The strong rotation is shared by the clones every scene gets (the sim keeps one turn), runs in the catalogue's order
    /// whatever the list's order, and survives many punches.
    #[test]
    fn the_strong_rotation_is_shared_across_scenes() {
        let r = PunchRoles::from_config(&LedConfig { punch_strong: "pulse,sig:thunder,explosion".into(), ..LedConfig::default() });
        let scene_a = r.clone();
        let scene_b = r.clone();
        let seq: Vec<String> = [&scene_a, &scene_b, &scene_a, &scene_b].iter().map(|s| s.next_strong().unwrap().id()).collect();
        assert_eq!(seq, ["explosion", "pulse", "sig:thunder", "explosion"], "catalogue order, one turn for all scenes");
        for _ in 0..10_000 {
            r.next_strong();
        }
        assert!(r.next_strong().is_some());
    }
}

