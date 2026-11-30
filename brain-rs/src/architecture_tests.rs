//! Architecture guards: the module dependency direction (docs/architecture/decisions/0001).
//!
//! Layers, lowest first: `core` (events, state machine, health registry) -> `config`, `models`,
//! `led` -> `services` -> `api` -> `main.rs` (wiring). A module may use lower layers only. One
//! approved exception: `config` takes its default preset lists from `led::presets`.
use std::fs;
use std::path::{Path, PathBuf};

fn rust_files(dir: &Path, out: &mut Vec<PathBuf>) {
    for entry in fs::read_dir(dir).unwrap() {
        let path = entry.unwrap().path();
        if path.is_dir() {
            rust_files(&path, out);
        } else if path.extension().is_some_and(|e| e == "rs") {
            out.push(path);
        }
    }
}

/// `file:line` of every non-comment line under `src/<area>` that names `crate::<forbidden>`.
fn violations(area: &str, forbidden: &[&str], allowed: &[&str]) -> Vec<String> {
    let src = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
    let root = src.join(area);
    let mut files = Vec::new();
    if root.is_dir() {
        rust_files(&root, &mut files);
    } else {
        files.push(root.with_extension("rs"));
    }
    let mut found = Vec::new();
    for f in files {
        for (i, line) in fs::read_to_string(&f).unwrap().lines().enumerate() {
            let code = line.split("//").next().unwrap_or("");
            for m in forbidden {
                let needle = format!("crate::{m}");
                if code.contains(&needle) && !allowed.iter().any(|a| code.contains(a)) {
                    found.push(format!("{}:{}: {}", f.strip_prefix(&src).unwrap().display(), i + 1, line.trim()));
                }
            }
        }
    }
    found
}

#[test]
fn core_depends_on_nothing_above_it() {
    let v = violations("core", &["config", "models", "led", "services", "api"], &[]);
    assert!(v.is_empty(), "core must not use higher layers:\n{}", v.join("\n"));
}

#[test]
fn config_models_and_led_do_not_use_services_or_api() {
    for area in ["config", "models", "led"] {
        let v = violations(area, &["services", "api"], &[]);
        assert!(v.is_empty(), "{area} must not use services / api:\n{}", v.join("\n"));
    }
    let v = violations("config", &["led"], &["crate::led::presets::all_names"]);
    assert!(v.is_empty(), "config may only take preset names from led:\n{}", v.join("\n"));
}

#[test]
fn services_do_not_use_the_api_layer() {
    let v = violations("services", &["api"], &[]);
    assert!(v.is_empty(), "services must not use api (move shared types down):\n{}", v.join("\n"));
}

