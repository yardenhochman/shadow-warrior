#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.11"
# dependencies = ["pyyaml"]
# ///
"""Show which values tuned on a station differ from the built-in defaults.

Candidates for becoming the new defaults (edit config.rs + config.yaml; a test keeps them equal,
docs/architecture/decisions/0003-config-defaults.md).

    uv run deploy/config_drift.py shadow-brain.local
    uv run deploy/config_drift.py shadow-brain.local --history 30

Reads only: `config dump` on the station (its SQLite DB) against `config dump` of a fresh
throwaway DB built from this checkout. Run from brain-rs/.
"""
import argparse
import subprocess
import sys
import tempfile
from pathlib import Path

import yaml


def flatten(node, prefix=""):
    if isinstance(node, dict):
        for k, v in node.items():
            yield from flatten(v, f"{prefix}{k}.")
    else:
        yield prefix.rstrip("."), node


SECRET = ("pass", "key", "secret", "token")


def show(key, value):
    return "<redacted>" if any(w in key.rsplit(".", 1)[-1] for w in SECRET) else repr(value)


def same(a, b):
    if isinstance(a, (int, float)) and isinstance(b, (int, float)):
        return abs(a - b) <= 1e-4 * max(1.0, abs(a), abs(b))
    return a == b


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawTextHelpFormatter)
    ap.add_argument("host")
    ap.add_argument("--user", default="warrior")
    ap.add_argument("--dir", default="/opt/shadow-brain")
    ap.add_argument("--history", type=int, metavar="N", help="also print the last N config changes")
    a = ap.parse_args()

    ssh = ["ssh", "-o", "BatchMode=yes", f"{a.user}@{a.host}"]
    remote = f"cd {a.dir} && ./shadow-warrior-brain config"
    live = subprocess.run(ssh + [f"{remote} dump"], capture_output=True, text=True, check=True).stdout
    with tempfile.TemporaryDirectory() as tmp:
        db = Path(tmp) / "defaults.db"
        defaults = subprocess.run(
            ["cargo", "run", "-q", "--", "config", "--db", str(db), "--create", "dump"],
            capture_output=True, text=True, check=True,
        ).stdout

    # The CLI prints a "config: using ..." line on stderr only; stdout is pure YAML.
    live_flat = dict(flatten(yaml.safe_load(live)))
    default_flat = dict(flatten(yaml.safe_load(defaults)))

    rows = [(k, default_flat.get(k), v) for k, v in sorted(live_flat.items())
            if k not in default_flat or not same(default_flat[k], v)]
    if not rows:
        print("no drift: the station runs the defaults")
    for key, default, tuned in rows:
        old = "(no default: removed or station-specific key)" if default is None else f"default {show(key, default)}"
        print(f"{key}: {old} -> tuned {show(key, tuned)}")

    if a.history:
        print()
        # Only id/time/section/source: the old/new payload lines can carry Wi-Fi credentials.
        out = subprocess.run(ssh + [f"{remote} history {a.history}"], capture_output=True, text=True,
                             check=True).stdout
        print("\n".join(l for l in out.splitlines() if not l.lstrip().startswith(("old:", "new:"))))
    return 0


if __name__ == "__main__":
    sys.exit(main())
