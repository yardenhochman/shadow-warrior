//! What is running: crate version plus the git commit stamped by `build.rs`.

pub const PKG: &str = env!("CARGO_PKG_VERSION");
/// `abc123def`, `abc123def-dirty` (tracked files changed since the commit) or `unknown`.
pub const GIT: &str = env!("BRAIN_GIT_SHA");

/// `0.1.0 (abc123def)`
pub fn long() -> String {
    format!("{PKG} ({GIT})")
}

#[cfg(test)]
mod tests {
    #[test]
    fn long_names_the_commit() {
        assert!(super::long().starts_with(super::PKG));
        assert!(super::long().contains(super::GIT));
        assert!(!super::GIT.is_empty());
    }
}
