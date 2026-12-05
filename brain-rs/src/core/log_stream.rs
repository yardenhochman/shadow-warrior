//! The live log stream: everything tracing writes to stdout is also broadcast, ANSI colours
//! stripped, to `GET /api/logs` subscribers (the dashboard's Logs tab). One process-wide channel.
use std::io::Write;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{sync_channel, Receiver, SyncSender};
use std::sync::OnceLock;
use tokio::sync::broadcast;

static LINES: OnceLock<broadcast::Sender<String>> = OnceLock::new();

fn sender() -> &'static broadcast::Sender<String> {
    LINES.get_or_init(|| broadcast::channel(1000).0)
}

/// Receive log output written from now on.
pub fn subscribe() -> broadcast::Receiver<String> {
    sender().subscribe()
}

/// Lines queued for the stdout thread. Beyond this the policy is "drop the new line".
const QUEUE_LINES: usize = 10_000;

/// Bounded hand-off to the thread that owns stdout. Under systemd stdout is a socket to journald;
/// when journald stalls, only that thread blocks. Loggers never wait: a full queue drops the line
/// (it still reaches the `/api/logs` stream) and counts it.
struct Pipe {
    tx: SyncSender<Vec<u8>>,
    dropped: AtomicU64,
}

impl Pipe {
    fn new(cap: usize) -> (Self, Receiver<Vec<u8>>) {
        let (tx, rx) = sync_channel(cap);
        (Self { tx, dropped: AtomicU64::new(0) }, rx)
    }

    fn push(&self, buf: &[u8]) {
        if self.tx.try_send(buf.to_vec()).is_err() {
            self.dropped.fetch_add(1, Ordering::Relaxed);
        }
    }

    /// Write everything queued to `out`, then a notice if lines were dropped since the last one.
    fn drain(&self, rx: &Receiver<Vec<u8>>, first: Option<Vec<u8>>, out: &mut impl Write, reported: &mut u64) {
        for line in first.into_iter().chain(std::iter::from_fn(|| rx.try_recv().ok())) {
            let _ = out.write_all(&line);
        }
        let dropped = self.dropped.load(Ordering::Relaxed);
        if dropped > *reported {
            let _ = writeln!(out, "WARN log: {} lines dropped (stdout/journald too slow)", dropped - *reported);
            *reported = dropped;
        }
        let _ = out.flush();
    }
}

static PIPE: OnceLock<Pipe> = OnceLock::new();

fn pipe() -> &'static Pipe {
    if let Some(p) = PIPE.get() {
        return p;
    }
    let (p, rx) = Pipe::new(QUEUE_LINES);
    if PIPE.set(p).is_ok() {
        let spawned = std::thread::Builder::new().name("log-stdout".into()).spawn(move || {
            let pipe = PIPE.get().expect("set before the thread starts");
            let mut out = std::io::stdout();
            let mut reported = 0;
            while let Ok(first) = rx.recv() {
                pipe.drain(&rx, Some(first), &mut out, &mut reported);
            }
        });
        if let Err(e) = spawned {
            eprintln!("log: cannot start the stdout thread: {e}");
        }
    }
    PIPE.get().expect("just set")
}

/// Log lines dropped because stdout could not keep up.
pub fn dropped_total() -> u64 {
    PIPE.get().map_or(0, |p| p.dropped.load(Ordering::Relaxed))
}

/// Tracing writer (`.with_writer(|| log_stream::Writer)`): queues the line for stdout (never
/// blocks) and broadcasts it to the stream.
#[derive(Clone, Copy)]
pub struct Writer;

impl Write for Writer {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        pipe().push(buf);
        if let Ok(s) = std::str::from_utf8(buf) {
            let _ = sender().send(strip_ansi(s));
        }
        Ok(buf.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

/// Remove `ESC [ ... <letter>` colour / cursor sequences.
fn strip_ansi(s: &str) -> String {
    let mut result = String::with_capacity(s.len());
    let mut in_escape = false;
    let mut chars = s.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\x1b' && chars.peek() == Some(&'[') {
            chars.next();
            in_escape = true;
            continue;
        }
        if in_escape {
            if c.is_ascii_alphabetic() {
                in_escape = false;
            }
            continue;
        }
        result.push(c);
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strips_colour_codes_only() {
        assert_eq!(strip_ansi("\x1b[32m INFO\x1b[0m arena: ok [x]"), " INFO arena: ok [x]");
        assert_eq!(strip_ansi("plain"), "plain");
    }

    #[test]
    fn written_lines_reach_subscribers_without_colour() {
        let mut rx = subscribe();
        Writer.write_all(b"\x1b[1mhello\x1b[0m\n").unwrap();
        assert_eq!(rx.try_recv().unwrap(), "hello\n");
    }

    #[test]
    fn a_full_queue_drops_and_counts_without_blocking() {
        let (pipe, rx) = Pipe::new(2);
        for i in 0..5 {
            pipe.push(format!("line {i}\n").as_bytes());
        }
        assert_eq!(pipe.dropped.load(Ordering::Relaxed), 3);
        let mut out = Vec::new();
        let mut reported = 0;
        pipe.drain(&rx, None, &mut out, &mut reported);
        let text = String::from_utf8(out).unwrap();
        assert!(text.starts_with("line 0\nline 1\n"), "{text}");
        assert!(text.contains("3 lines dropped"), "{text}");
        let mut again = Vec::new();
        pipe.drain(&rx, None, &mut again, &mut reported);
        assert!(again.is_empty());
    }
}
