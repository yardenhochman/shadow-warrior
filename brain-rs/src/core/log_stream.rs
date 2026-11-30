//! The live log stream: everything tracing writes to stdout is also broadcast, ANSI colours
//! stripped, to `GET /api/logs` subscribers (the dashboard's Logs tab). One process-wide channel.
use std::io::Write;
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

/// Tracing writer (`.with_writer(|| log_stream::Writer)`): writes to stdout and the stream.
#[derive(Clone, Copy)]
pub struct Writer;

impl Write for Writer {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        let n = std::io::stdout().lock().write(buf)?;
        if let Ok(s) = std::str::from_utf8(&buf[..n]) {
            let _ = sender().send(strip_ansi(s));
        }
        Ok(n)
    }

    fn flush(&mut self) -> std::io::Result<()> {
        std::io::stdout().flush()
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
}
