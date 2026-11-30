#!/bin/bash
# Prints the hash of the sources the simulator's wasm LED renderer is built from (`just wasm`
# writes it next to the build, `just wasm-check` compares). Run from brain-rs/.
set -euo pipefail
cd "$(dirname "$0")/.."
sum() { if command -v sha256sum >/dev/null; then sha256sum "$@"; else shasum -a 256 "$@"; fi; }
files=$(find led/Cargo.toml led/src led-wasm/Cargo.toml led-wasm/src -type f | LC_ALL=C sort)
# shellcheck disable=SC2086
sum $files | sum | cut -d' ' -f1
