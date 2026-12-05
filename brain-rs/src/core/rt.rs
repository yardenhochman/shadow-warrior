//! The realtime runtime: LED render/send loops and the station DSP run on their own worker
//! threads, so blocking calls on the main runtime (device opens, decoder probes, HTTP, SSE) cannot
//! delay a 33 ms LED tick or a 10 ms audio chunk. `main` installs it; without one (tests) the
//! work falls back to the ambient runtime.
use std::future::Future;
use std::sync::OnceLock;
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

#[cfg(test)]
mod tests {
    use super::*;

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
