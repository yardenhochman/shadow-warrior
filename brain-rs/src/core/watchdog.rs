//! systemd watchdog: a last-resort net for a brain that is alive but wedged.
//!
//! `panic_exit` covers a dead task; this covers a process that stopped making progress at all
//! (both async runtimes blocked, a deadlock in the runtime itself). While the unit has
//! `WatchdogSec=`, a task on the main runtime pings systemd every few seconds, and only if a task
//! on the realtime runtime (LED loop and audio DSP live there) has ticked recently too. If
//! either stops, the pings stop and systemd kills and restarts the service.
//!
//! Deliberately NOT tied to anything the game does: not the arena state, not the LED frame rate
//! (a closed schedule or OFF stops the LEDs legitimately), not BLE, audio or the network. A
//! legitimate long operation cannot silence it, because the pings come from tasks that do
//! nothing else; only a stuck runtime can. Without `NOTIFY_SOCKET` (not under systemd, tests)
//! nothing runs.

use std::os::unix::net::UnixDatagram;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};

use tracing::{info, warn};

/// How stale the realtime runtime's tick may be before pings are withheld.
const REALTIME_STALE: Duration = Duration::from_secs(20);
const REALTIME_TICK: Duration = Duration::from_secs(1);

/// Milliseconds since process start of the realtime runtime's last tick (0 = never).
static RT_TICK_MS: AtomicU64 = AtomicU64::new(0);

/// Interval between pings: a sixth of the watchdog period, between 1 and 10 s.
pub(crate) fn ping_interval(watchdog_usec: u64) -> Duration {
    Duration::from_micros(watchdog_usec / 6).clamp(Duration::from_secs(1), Duration::from_secs(10))
}

/// Whether the realtime tick at `tick_ms` is fresh at `now_ms`.
pub(crate) fn realtime_fresh(tick_ms: u64, now_ms: u64) -> bool {
    tick_ms > 0 && now_ms.saturating_sub(tick_ms) <= REALTIME_STALE.as_millis() as u64
}

/// Send one notification datagram to `socket` (a path, or `@name` for an abstract socket).
pub(crate) fn notify(socket: &str, msg: &str) -> std::io::Result<()> {
    let sock = UnixDatagram::unbound()?;
    match socket.strip_prefix('@') {
        #[cfg(target_os = "linux")]
        Some(name) => {
            use std::os::linux::net::SocketAddrExt;
            let addr = std::os::unix::net::SocketAddr::from_abstract_name(name)?;
            sock.send_to_addr(msg.as_bytes(), &addr)?;
        }
        #[cfg(not(target_os = "linux"))]
        Some(_) => return Err(std::io::Error::other("abstract notify sockets need Linux")),
        None => {
            sock.send_to(msg.as_bytes(), socket)?;
        }
    }
    Ok(())
}

/// Start the watchdog pings if systemd asked for them (`WATCHDOG_USEC` and `NOTIFY_SOCKET` set).
/// Call from inside the main runtime, as early as possible: the first ping goes out at once.
pub fn spawn() {
    let (Ok(socket), Some(usec)) = (
        std::env::var("NOTIFY_SOCKET"),
        std::env::var("WATCHDOG_USEC").ok().and_then(|v| v.parse::<u64>().ok()).filter(|v| *v > 0),
    ) else {
        return;
    };
    let start = Instant::now();
    let every = ping_interval(usec);
    info!("watchdog: pinging systemd every {every:?} (WatchdogSec {} s)", usec / 1_000_000);
    // The realtime runtime proves itself by ticking; the main task below checks the tick.
    super::rt::spawn_realtime(async move {
        loop {
            RT_TICK_MS.store((start.elapsed().as_millis() as u64).max(1), Ordering::Relaxed);
            tokio::time::sleep(REALTIME_TICK).await;
        }
    });
    tokio::spawn(async move {
        let mut withheld = 0u32;
        loop {
            let now_ms = start.elapsed().as_millis() as u64;
            // Give the realtime task its first tick before judging it.
            let fresh = now_ms < 3000 || realtime_fresh(RT_TICK_MS.load(Ordering::Relaxed), now_ms);
            if fresh {
                withheld = 0;
                if let Err(e) = notify(&socket, "WATCHDOG=1") {
                    warn!("watchdog: cannot ping systemd: {e}");
                }
            } else {
                withheld += 1;
                if withheld == 1 || withheld % 6 == 0 {
                    warn!("watchdog: the realtime runtime has not ticked for {} s; withholding the ping", REALTIME_STALE.as_secs());
                }
            }
            tokio::time::sleep(every).await;
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ping_interval_is_a_sixth_clamped() {
        assert_eq!(ping_interval(60_000_000), Duration::from_secs(10));
        assert_eq!(ping_interval(30_000_000), Duration::from_secs(5));
        assert_eq!(ping_interval(2_000_000), Duration::from_secs(1));
        assert_eq!(ping_interval(600_000_000), Duration::from_secs(10));
    }

    #[test]
    fn realtime_freshness() {
        assert!(!realtime_fresh(0, 5_000), "never ticked");
        assert!(realtime_fresh(4_000, 5_000));
        assert!(realtime_fresh(1_000, 21_000));
        assert!(!realtime_fresh(1_000, 21_001), "stale after 20 s");
    }

    #[test]
    fn notify_reaches_a_path_socket_and_an_abstract_one() {
        let dir = std::env::temp_dir().join(format!("sw-wd-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("notify.sock");
        let rx = UnixDatagram::bind(&path).unwrap();
        notify(path.to_str().unwrap(), "WATCHDOG=1").unwrap();
        let mut buf = [0u8; 32];
        let n = rx.recv(&mut buf).unwrap();
        assert_eq!(&buf[..n], b"WATCHDOG=1");
        std::fs::remove_dir_all(&dir).ok();

        #[cfg(target_os = "linux")]
        {
        use std::os::linux::net::SocketAddrExt;
        let name = format!("sw-wd-abstract-{}", std::process::id());
        let addr = std::os::unix::net::SocketAddr::from_abstract_name(&name).unwrap();
        let rx = UnixDatagram::bind_addr(&addr).unwrap();
        notify(&format!("@{name}"), "WATCHDOG=1").unwrap();
        let n = rx.recv(&mut buf).unwrap();
        assert_eq!(&buf[..n], b"WATCHDOG=1");
        }
    }

    #[test]
    fn notify_to_a_missing_socket_is_an_error_not_a_panic() {
        assert!(notify("/nonexistent/notify.sock", "WATCHDOG=1").is_err());
    }
}
