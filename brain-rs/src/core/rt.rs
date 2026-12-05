//! The realtime runtime: LED render/send loops and the station DSP run on their own worker
//! threads, so blocking calls on the main runtime (device opens, decoder probes, HTTP, SSE) cannot
//! delay a 33 ms LED tick or a 10 ms audio chunk. `main` installs it; without one (tests) the
//! work falls back to the ambient runtime.
use std::future::Future;
use std::sync::OnceLock;
use std::time::Duration;
use tokio::runtime::{Builder, Handle, Runtime};
use tokio::task::JoinHandle;

static REALTIME: OnceLock<Handle> = OnceLock::new();

/// Worker threads of the main runtime (4-core Orange Pi: leaves room for the realtime threads).
pub const MAIN_WORKERS: usize = 3;
/// Cap for `spawn_blocking` on the main runtime (decoder probes, file reads, pactl).
pub const MAIN_MAX_BLOCKING: usize = 16;
/// Worker threads of the realtime runtime.
pub const REALTIME_WORKERS: usize = 2;

/// Build the main runtime with explicit sizes.
pub fn build_main() -> std::io::Result<Runtime> {
    Builder::new_multi_thread()
        .worker_threads(MAIN_WORKERS)
        .max_blocking_threads(MAIN_MAX_BLOCKING)
        .thread_name("brain-main")
        .enable_all()
        .build()
}

/// Build the realtime runtime and make `spawn_realtime` use it. The caller keeps the returned
/// runtime alive for the life of the process.
pub fn install_realtime() -> std::io::Result<Runtime> {
    let rt = build_realtime()?;
    let _ = REALTIME.set(rt.handle().clone());
    Ok(rt)
}

fn build_realtime() -> std::io::Result<Runtime> {
    Builder::new_multi_thread()
        .worker_threads(REALTIME_WORKERS)
        .max_blocking_threads(1)
        .thread_name("brain-rt")
        .enable_all()
        .build()
}

/// Whether a dedicated realtime runtime is installed.
pub fn is_dedicated() -> bool {
    REALTIME.get().is_some()
}

/// Spawn a realtime task: on the dedicated runtime when installed, else on the current one.
pub fn spawn_realtime<F>(fut: F) -> JoinHandle<F::Output>
where
    F: Future + Send + 'static,
    F::Output: Send + 'static,
{
    match REALTIME.get() {
        Some(h) => h.spawn(fut),
        None => tokio::spawn(fut),
    }
}

/// How long open connections (SSE log/event streams, dashboard sockets) get to finish after the
/// shutdown signal. They never end on their own, so without a bound `systemctl stop` waits out
/// its whole timeout and SIGKILLs the brain before the BLE/cleanup code runs.
pub const SHUTDOWN_DRAIN: Duration = Duration::from_secs(2);
/// How long a runtime may take to stop its tasks and blocking threads at exit.
pub const RUNTIME_EXIT: Duration = Duration::from_secs(2);

/// Drive `serve` (a server with graceful shutdown) until it ends. Once `signalled` resolves the
/// server gets `grace` to drain; after that it is abandoned (`None`) so the caller can run its
/// cleanup.
pub async fn serve_with_grace<S, T>(serve: S, signalled: impl Future<Output = ()>, grace: Duration) -> Option<T>
where
    S: Future<Output = T>,
{
    tokio::pin!(serve);
    tokio::select! {
        r = &mut serve => Some(r),
        _ = async { signalled.await; tokio::time::sleep(grace).await } => {
            tracing::warn!("shutdown: open connections did not drain in {:?}, closing them", grace);
            None
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Instant;

    #[tokio::test]
    async fn a_server_that_never_drains_is_abandoned_after_the_grace() {
        let t = Instant::now();
        // A stuck server: graceful shutdown waiting on a connection that never closes.
        let stuck = std::future::pending::<std::io::Result<()>>();
        let out = serve_with_grace(stuck, async {}, Duration::from_millis(80)).await;
        assert!(out.is_none(), "the stuck server must be abandoned");
        let waited = t.elapsed();
        assert!(waited >= Duration::from_millis(80), "gave up before the grace: {waited:?}");
        assert!(waited < Duration::from_millis(500), "took {waited:?}");
    }

    #[tokio::test]
    async fn a_server_that_drains_returns_its_own_result_at_once() {
        let t = Instant::now();
        let out = serve_with_grace(async { 7u32 }, std::future::pending::<()>(), Duration::from_secs(5)).await;
        assert_eq!(out, Some(7));
        assert!(t.elapsed() < Duration::from_millis(200));
    }

    #[tokio::test]
    async fn without_a_signal_the_server_runs_as_long_as_it_needs() {
        let slow = async { tokio::time::sleep(Duration::from_millis(150)).await; 1u32 };
        let out = serve_with_grace(slow, std::future::pending::<()>(), Duration::from_millis(10)).await;
        assert_eq!(out, Some(1));
    }

    // Never installs the global: other tests share this process.
    #[test]
    fn realtime_runtime_has_its_own_named_threads() {
        let rt = build_realtime().unwrap();
        let name = rt.block_on(async { rt_thread_name().await });
        assert_eq!(name.as_deref(), Some("brain-rt"));
    }

    async fn rt_thread_name() -> Option<String> {
        tokio::spawn(async { std::thread::current().name().map(str::to_owned) }).await.unwrap()
    }
}
