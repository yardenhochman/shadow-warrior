//! Stamps the build with the git commit (`BRAIN_GIT_SHA`): `abc123def` or `abc123def-dirty` when
//! tracked files differ from HEAD. `BRAIN_GIT_SHA` in the environment wins (deploy.py sets it
//! because the podman build does not have a usable git); `unknown` when there is no git at all.
use std::process::Command;

fn git(args: &[&str]) -> Option<String> {
    let out = Command::new("git").args(args).output().ok()?;
    out.status.success().then(|| String::from_utf8_lossy(&out.stdout).trim().to_string())
}

fn main() {
    println!("cargo:rerun-if-env-changed=BRAIN_GIT_SHA");
    println!("cargo:rerun-if-changed=../.git/HEAD");
    println!("cargo:rerun-if-changed=../.git/index");
    println!("cargo:rerun-if-changed=src");
    let sha = std::env::var("BRAIN_GIT_SHA").ok().filter(|s| !s.is_empty()).unwrap_or_else(|| {
        match git(&["rev-parse", "--short=9", "HEAD"]) {
            Some(h) if git(&["diff", "--quiet", "HEAD"]).is_none() => format!("{h}-dirty"),
            Some(h) => h,
            None => "unknown".into(),
        }
    });
    println!("cargo:rustc-env=BRAIN_GIT_SHA={sha}");
}
