//! `/api/system/time`: read and set the station's system clock.
//!
//! The Orange Pi has no battery RTC and, on-site, no NTP, so its clock is stale after every power
//! loss. The dashboard sends the phone's time here and the brain sets `CLOCK_REALTIME`. That needs
//! `CAP_SYS_TIME`, granted by `deploy/shadow-brain.service`. The syscall sits behind [`ClockSetter`]
//! so tests never touch the real clock.

use axum::Json;
use serde::{Deserialize, Serialize};
use tracing::info;

use crate::models::ApiResponse;

/// 2024-01-01T00:00:00Z in ms: anything earlier is a bogus clock, not a real time.
pub const MIN_EPOCH_MS: i64 = 1_704_067_200_000;
/// 2100-01-01T00:00:00Z in ms.
pub const MAX_EPOCH_MS: i64 = 4_102_444_800_000;

/// Sets the system wall clock to `epoch_ms`; the error is the user-facing text.
pub type ClockSetter = fn(i64) -> Result<(), String>;

#[derive(Debug, Default, Deserialize)]
pub struct SetTimeBody {
    /// Integer milliseconds since the Unix epoch (a JSON number).
    pub epoch_ms: Option<serde_json::Value>,
}

#[derive(Debug, Serialize, PartialEq)]
pub struct TimeNow {
    pub epoch_ms: i64,
}

#[derive(Debug, Serialize, PartialEq)]
pub struct TimeChange {
    pub old_epoch_ms: i64,
    pub new_epoch_ms: i64,
}

fn now_epoch_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

/// Validate the `epoch_ms` field: a JSON number, integral, within [`MIN_EPOCH_MS`, `MAX_EPOCH_MS`].
pub fn parse_epoch_ms(v: Option<&serde_json::Value>) -> Result<i64, String> {
    let n = match v {
        Some(serde_json::Value::Number(n)) => n,
        Some(_) => return Err("epoch_ms must be a number (integer milliseconds since the Unix epoch)".into()),
        None => return Err("epoch_ms is required (integer milliseconds since the Unix epoch)".into()),
    };
    let ms = match n.as_i64() {
        Some(i) => i,
        None => match n.as_f64() {
            Some(f) if f.is_finite() && f.fract() == 0.0 && f.abs() < 9.0e15 => f as i64,
            _ => return Err("epoch_ms must be a whole number of milliseconds".into()),
        },
    };
    if !(MIN_EPOCH_MS..=MAX_EPOCH_MS).contains(&ms) {
        return Err(format!("epoch_ms {ms} is outside 2024-01-01 .. 2100-01-01 ({MIN_EPOCH_MS}..{MAX_EPOCH_MS})"));
    }
    Ok(ms)
}

/// Validate, set through `set`, log the step. `now_ms` is the clock before the change.
pub fn set_time_with(body: &SetTimeBody, now_ms: i64, set: ClockSetter) -> Result<TimeChange, String> {
    let new = parse_epoch_ms(body.epoch_ms.as_ref())?;
    set(new)?;
    info!("System clock set: {} -> {} (step {:+.1} s)", fmt_ms(now_ms), fmt_ms(new), (new - now_ms) as f64 / 1000.0);
    Ok(TimeChange { old_epoch_ms: now_ms, new_epoch_ms: new })
}

fn fmt_ms(ms: i64) -> String {
    chrono::DateTime::from_timestamp_millis(ms).map_or_else(|| ms.to_string(), |t| t.to_rfc3339())
}

/// The real setter: `clock_settime(CLOCK_REALTIME)`, Linux only.
#[cfg(target_os = "linux")]
pub fn set_system_clock(epoch_ms: i64) -> Result<(), String> {
    let ts = libc::timespec { tv_sec: (epoch_ms / 1000) as libc::time_t, tv_nsec: ((epoch_ms % 1000) * 1_000_000) as _ };
    // SAFETY: `ts` is a valid timespec for the duration of the call.
    if unsafe { libc::clock_settime(libc::CLOCK_REALTIME, &ts) } == 0 {
        return Ok(());
    }
    Err(settime_error(std::io::Error::last_os_error().raw_os_error()))
}

#[cfg(not(target_os = "linux"))]
pub fn set_system_clock(_epoch_ms: i64) -> Result<(), String> {
    Err("setting the clock is only supported on Linux".into())
}

/// User-facing text for a failed `clock_settime` (errno).
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
fn settime_error(errno: Option<i32>) -> String {
    match errno {
        Some(1) => "not permitted to set the clock: the brain service needs CAP_SYS_TIME (AmbientCapabilities in shadow-brain.service; run `just deploy` to install the updated unit)".into(),
        Some(e) => format!("clock_settime failed: {}", std::io::Error::from_raw_os_error(e)),
        None => "clock_settime failed".into(),
    }
}

#[derive(Debug, Serialize, PartialEq)]
pub struct VersionInfo {
    pub version: &'static str,
    pub git: &'static str,
}

/// GET /api/version - crate version and the git commit this binary was built from
pub async fn version_get() -> Json<ApiResponse<VersionInfo>> {
    Json(ApiResponse::success(VersionInfo { version: crate::version::PKG, git: crate::version::GIT }))
}

/// GET /api/system/time - the system clock as the brain sees it
pub async fn time_get() -> Json<ApiResponse<TimeNow>> {
    Json(ApiResponse::success(TimeNow { epoch_ms: now_epoch_ms() }))
}

/// POST /api/system/time `{"epoch_ms": <integer ms>}` - set the system clock (needs CAP_SYS_TIME)
pub async fn time_set(Json(body): Json<SetTimeBody>) -> Json<ApiResponse<TimeChange>> {
    Json(match set_time_with(&body, now_epoch_ms(), set_system_clock) {
        Ok(c) => ApiResponse::success(c),
        Err(e) => ApiResponse::error(e),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn body(v: serde_json::Value) -> SetTimeBody {
        serde_json::from_value(json!({ "epoch_ms": v })).unwrap()
    }
    fn ok_clock(_: i64) -> Result<(), String> { Ok(()) }
    fn denied_clock(_: i64) -> Result<(), String> { Err(settime_error(Some(1))) }

    #[test]
    fn rejects_non_numbers_and_missing() {
        for v in [json!("1800000000000"), json!(null), json!(true), json!([1])] {
            let e = set_time_with(&body(v), 0, ok_clock).unwrap_err();
            assert!(e.contains("must be a number") || e.contains("required"), "{e}");
        }
        assert!(set_time_with(&body(json!("x")), 0, ok_clock).unwrap_err().contains("must be a number"));
        let e = set_time_with(&SetTimeBody::default(), 0, ok_clock).unwrap_err();
        assert!(e.contains("required"), "{e}");
    }

    #[test]
    fn rejects_fractions_and_out_of_range() {
        assert!(set_time_with(&body(json!(1_800_000_000_000.5)), 0, ok_clock).unwrap_err().contains("whole number"));
        assert!(set_time_with(&body(json!(MIN_EPOCH_MS - 1)), 0, ok_clock).unwrap_err().contains("outside"));
        assert!(set_time_with(&body(json!(MAX_EPOCH_MS + 1)), 0, ok_clock).unwrap_err().contains("outside"));
        assert!(set_time_with(&body(json!(0)), 0, ok_clock).unwrap_err().contains("outside"));
        assert!(set_time_with(&body(json!(-5)), 0, ok_clock).unwrap_err().contains("outside"));
    }

    #[test]
    fn bounds_are_inclusive_and_integral_floats_pass() {
        assert!(set_time_with(&body(json!(MIN_EPOCH_MS)), 0, ok_clock).is_ok());
        assert!(set_time_with(&body(json!(MAX_EPOCH_MS)), 0, ok_clock).is_ok());
        assert_eq!(parse_epoch_ms(Some(&json!(1_800_000_000_000.0))), Ok(1_800_000_000_000));
    }

    #[test]
    fn valid_time_goes_to_the_setter_and_reports_old_and_new() {
        use std::sync::atomic::{AtomicI64, Ordering};
        static SEEN: AtomicI64 = AtomicI64::new(0);
        fn fake(ms: i64) -> Result<(), String> { SEEN.store(ms, Ordering::SeqCst); Ok(()) }
        let c = set_time_with(&body(json!(1_800_000_000_123_i64)), 1_700_000_000_000, fake).unwrap();
        assert_eq!(c, TimeChange { old_epoch_ms: 1_700_000_000_000, new_epoch_ms: 1_800_000_000_123 });
        assert_eq!(SEEN.load(Ordering::SeqCst), 1_800_000_000_123);
    }

    #[test]
    fn invalid_input_never_reaches_the_setter() {
        fn boom(_: i64) -> Result<(), String> { panic!("setter must not run") }
        assert!(set_time_with(&body(json!(12)), 0, boom).is_err());
    }

    #[test]
    fn eperm_says_cap_sys_time() {
        let e = set_time_with(&body(json!(1_800_000_000_000_i64)), 0, denied_clock).unwrap_err();
        assert!(e.contains("CAP_SYS_TIME"), "{e}");
        assert!(settime_error(Some(22)).starts_with("clock_settime failed"));
    }

    #[tokio::test]
    async fn get_reports_a_plausible_clock() {
        let Json(r) = time_get().await;
        assert!(r.success && r.data.unwrap().epoch_ms > MIN_EPOCH_MS);
    }
}
