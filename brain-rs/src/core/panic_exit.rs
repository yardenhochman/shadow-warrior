//! A panic anywhere ends the process.
//!
//! Tokio catches a panic in a spawned task and std in a joined thread, so without this the
//! process stays alive with that loop dead (LED loop, arena manager, audio supervisor...) and
//! systemd's `Restart=` never fires: the game is dead and nothing notices. The hook logs the
//! panic synchronously (the tracing writer hands lines to another thread, which would not get to
//! flush before exit) and exits non-zero, so systemd starts a fresh brain 5 s later.
//!
//! Installed by `main` only: tests keep their normal `#[should_panic]` / `catch` behaviour.

/// Exit status of a process ended by a panic (the status Rust gives a panicking main thread).
pub const EXIT_CODE: i32 = 101;

/// Install the hook. It runs the previous hook first (message, location, backtrace if enabled),
/// then writes one clear line and exits.
pub fn install() {
    install_with(|code| std::process::exit(code));
}

fn install_with(exit: impl Fn(i32) + Send + Sync + 'static) {
    let previous = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        previous(info);
        let thread = std::thread::current();
        eprintln!(
            "FATAL panic in thread '{}': exiting with status {EXIT_CODE} so systemd restarts the brain",
            thread.name().unwrap_or("unnamed")
        );
        exit(EXIT_CODE);
    }));
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Command;

    /// Child side of the tests below: only runs when the parent asks for it through the env.
    /// `SW_PANIC_CHILD=hook|nohook`. Panics inside a spawned task, as a dead game loop would.
    #[test]
    fn child_panics_in_a_spawned_task() {
        let Ok(mode) = std::env::var("SW_PANIC_CHILD") else { return };
        if mode == "hook" {
            install();
        }
        let rt = tokio::runtime::Builder::new_multi_thread().worker_threads(2).build().unwrap();
        rt.block_on(async {
            let task = tokio::spawn(async {
                panic!("test panic in a spawned task");
            });
            // Without the hook tokio hands the panic back as an Err and the process lives on.
            let joined = task.await;
            println!("CHILD-SURVIVED join_is_err={}", joined.is_err());
            // A thread panic must end the process too.
            let t = std::thread::spawn(|| panic!("test panic in a thread"));
            let _ = t.join();
            println!("CHILD-SURVIVED-THREAD");
        });
    }

    fn run_child(mode: &str) -> (Option<i32>, String, String) {
        let out = Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "core::panic_exit::tests::child_panics_in_a_spawned_task", "--nocapture", "--test-threads=1"])
            .env("SW_PANIC_CHILD", mode)
            .env("RUST_BACKTRACE", "0")
            .output()
            .unwrap();
        (out.status.code(), String::from_utf8_lossy(&out.stdout).into(), String::from_utf8_lossy(&out.stderr).into())
    }

    /// The failure this module exists for: with no hook a task panic leaves the process running.
    #[test]
    fn without_the_hook_a_task_panic_leaves_the_process_alive() {
        let (code, stdout, _) = run_child("nohook");
        assert!(stdout.contains("CHILD-SURVIVED join_is_err=true"), "{stdout}");
        assert!(stdout.contains("CHILD-SURVIVED-THREAD"), "{stdout}");
        assert_eq!(code, Some(0), "child lived on after the panic");
    }

    #[test]
    fn with_the_hook_a_task_panic_ends_the_process_non_zero_and_says_why() {
        let (code, stdout, stderr) = run_child("hook");
        assert_eq!(code, Some(EXIT_CODE), "stdout={stdout} stderr={stderr}");
        assert!(!stdout.contains("CHILD-SURVIVED"), "the child must not get past the panic: {stdout}");
        assert!(stderr.contains("test panic in a spawned task"), "{stderr}");
        assert!(stderr.contains("FATAL panic in thread"), "{stderr}");
    }
}
