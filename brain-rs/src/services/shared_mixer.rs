//! One rodio output stream for the whole process, shared by music, sound cues and the
//! heartbeat. Opening a `DeviceSink` starts a cpal thread and a PipeWire stream that are
//! never torn down (the sink is leaked to keep it alive), so it must happen once, not per
//! fight. A failed open is not cached: the next caller retries.
//!
//! `get` can block for seconds while a Bluetooth sink reconnects; call it from
//! `spawn_blocking` on async paths.

use std::sync::Mutex;

use anyhow::{Context, Result};
use rodio::mixer::Mixer;

/// Opens at most one value, retrying after failures.
pub struct OnceOpened<T: Clone> {
    slot: Mutex<Option<T>>,
}

impl<T: Clone> OnceOpened<T> {
    pub const fn new() -> Self {
        Self { slot: Mutex::new(None) }
    }

    /// The cached value, or the result of `open` (cached on success only). The lock is held
    /// during `open`, so concurrent callers wait instead of opening a second stream.
    pub fn get(&self, open: impl FnOnce() -> Result<T>) -> Result<T> {
        let mut slot = self.slot.lock().unwrap_or_else(|p| p.into_inner());
        if let Some(v) = slot.as_ref() {
            return Ok(v.clone());
        }
        let v = open()?;
        *slot = Some(v.clone());
        Ok(v)
    }
}

static MIXER: OnceOpened<Mixer> = OnceOpened::new();

/// The process-wide mixer, opening the default device on first use.
pub fn mixer() -> Result<Mixer> {
    MIXER.get(|| {
        let sink = rodio::DeviceSinkBuilder::from_default_device()
            .and_then(|b| {
                b.with_error_callback(super::music_manager::log_output_stream_error as fn(rodio::cpal::StreamError))
                    .open_sink_or_fallback()
            })
            .context("Failed to create audio output")?;
        let mixer = sink.mixer().clone();
        // Keep the stream alive for the process; this runs once.
        Box::leak(Box::new(sink));
        Ok(mixer)
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[test]
    fn opens_once_across_calls() {
        let cell = OnceOpened::<u32>::new();
        let opens = AtomicUsize::new(0);
        for _ in 0..5 {
            let v = cell.get(|| { opens.fetch_add(1, Ordering::SeqCst); Ok(7) }).unwrap();
            assert_eq!(v, 7);
        }
        assert_eq!(opens.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn failed_open_is_retried_not_cached() {
        let cell = OnceOpened::<u32>::new();
        assert!(cell.get(|| anyhow::bail!("no device")).is_err());
        assert_eq!(cell.get(|| Ok(3)).unwrap(), 3);
        assert_eq!(cell.get(|| anyhow::bail!("not called")).unwrap(), 3);
    }
}
