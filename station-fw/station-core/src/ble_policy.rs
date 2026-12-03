//! Boot modes of the station.
//!
//! The classic ESP32 does not have the RAM to run Wi-Fi and the BLE stack at the same time next to the
//! DSP buffers, so a boot is either `Normal` (Wi-Fi only, Bluetooth memory returned to the heap) or
//! `Provision` (BLE only, waiting for the brain to write the Wi-Fi settings, then reboot into `Normal`).

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Mode {
    Normal,
    Provision,
}

/// `configured`: Wi-Fi settings are stored. `button`: BOOT held at power-up. `flag`: one-shot flag left by the
/// previous boot (Wi-Fi kept failing, or a BLE command asked for provisioning).
pub fn boot_mode(configured: bool, button: bool, flag: bool) -> Mode {
    if !configured || button || flag {
        Mode::Provision
    } else {
        Mode::Normal
    }
}

/// How long the Wi-Fi link may stay failed before the station reboots into provisioning (wrong password or
/// a moved access point), and how long a provisioning boot with stored settings waits for the brain.
pub const FAILED_BEFORE_PROVISION_MS: u32 = 5 * 60_000;
pub const PROVISION_WINDOW_MS: u32 = 10 * 60_000;

/// In provisioning mode with settings already stored (button or flag), give up and retry Wi-Fi after the window.
pub fn provision_expired(configured: bool, uptime_ms: u32) -> bool {
    configured && uptime_ms >= PROVISION_WINDOW_MS
}

/// Power-cycle this many times in a row, each run shorter than [`CYCLE_STABLE_MS`], to force a provisioning boot
/// without a button (the station is mounted in an enclosure, BOOT is not reachable).
pub const POWER_CYCLES_TO_PROVISION: u8 = 3;
/// A boot that has run this long is stable: the stored power-cycle count is cleared. Cycles further apart than
/// this (power on, wait, power off) never add up. Runs between about 10 s (the intended "quick flick") and this
/// limit still count, so the practical window is "off/on three times without waiting for the station to settle".
pub const CYCLE_STABLE_MS: u32 = 15_000;

/// Result of the boot-time power-cycle check.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct CycleDecision {
    /// Count to store in flash now (0 = clear it).
    pub store: u8,
    /// Force a provisioning boot.
    pub provision: bool,
}

/// `power_on`: the reset reason is a cold power-on (not a software restart, panic, watchdog, brownout or the EN
/// pin). `stored`: count left in flash by earlier boots that did not reach [`CYCLE_STABLE_MS`].
/// Only cold power-ons count, so the station's own reboots (config saved, Wi-Fi fallback, panic loops) neither
/// trigger provisioning nor reset a count in progress.
pub fn power_cycle_decision(power_on: bool, stored: u8) -> CycleDecision {
    if !power_on {
        return CycleDecision { store: stored, provision: false };
    }
    let n = stored.saturating_add(1);
    if n >= POWER_CYCLES_TO_PROVISION {
        CycleDecision { store: 0, provision: true }
    } else {
        CycleDecision { store: n, provision: false }
    }
}

/// True once the boot has been up long enough to clear the stored count.
pub fn cycle_count_stable(uptime_ms: u32) -> bool {
    uptime_ms >= CYCLE_STABLE_MS
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn three_quick_power_cycles_force_provisioning() {
        let d1 = power_cycle_decision(true, 0);
        assert_eq!(d1, CycleDecision { store: 1, provision: false });
        let d2 = power_cycle_decision(true, d1.store);
        assert_eq!(d2, CycleDecision { store: 2, provision: false });
        let d3 = power_cycle_decision(true, d2.store);
        assert_eq!(d3, CycleDecision { store: 0, provision: true });
        // After provisioning triggered, the next cold boot starts counting again.
        assert_eq!(power_cycle_decision(true, d3.store), CycleDecision { store: 1, provision: false });
    }

    #[test]
    fn software_resets_neither_count_nor_clear() {
        assert_eq!(power_cycle_decision(false, 0), CycleDecision { store: 0, provision: false });
        assert_eq!(power_cycle_decision(false, 2), CycleDecision { store: 2, provision: false });
        // Even with a count at the limit a restart must not trigger it (panic loops, config reboot).
        assert!(!power_cycle_decision(false, 9).provision);
    }

    #[test]
    fn corrupt_large_count_still_provisions_and_clears() {
        assert_eq!(power_cycle_decision(true, 255), CycleDecision { store: 0, provision: true });
    }

    #[test]
    fn stable_after_15_seconds() {
        assert!(!cycle_count_stable(CYCLE_STABLE_MS - 1));
        assert!(cycle_count_stable(CYCLE_STABLE_MS));
    }

    #[test]
    fn modes() {
        assert_eq!(boot_mode(true, false, false), Mode::Normal);
        assert_eq!(boot_mode(false, false, false), Mode::Provision);
        assert_eq!(boot_mode(true, true, false), Mode::Provision);
        assert_eq!(boot_mode(true, false, true), Mode::Provision);
    }

    #[test]
    fn expiry_only_with_stored_settings() {
        assert!(!provision_expired(false, u32::MAX));
        assert!(!provision_expired(true, PROVISION_WINDOW_MS - 1));
        assert!(provision_expired(true, PROVISION_WINDOW_MS));
    }
}
