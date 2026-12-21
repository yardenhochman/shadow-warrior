"""Shared settings of the LED lab (simulator/web/lab): one JSON file on the PC, so the phone and the PC show the same values.

The lab keeps its settings under `swlab:*` keys (per-effect params `swlab:p:<effect>`, stage, scene, song, view, inputs ...). They used to live
in each browser's localStorage and drifted apart (6.12: Yarden's SHOUT values were gone from one browser). The bridge now holds them:

    GET  /lab/state              -> {"version": N, "state": {key: value}}
    GET  /lab/state?since=N      -> {"version": N, "unchanged": true} when nothing changed since N, else the same as the full read
    PUT|POST /lab/state          {"key": "swlab:p:shout", "value": {...}}   (value null deletes the key)
                                 or {"set": {key: value-or-null, ...}} for several keys at once (the first-run upload from localStorage)
                                 or {"patch": {key: merge-patch-or-null, ...}}: each value is a JSON merge patch (RFC 7386) on the stored one
                                 -> {"ok": true, "version": N, "changed": [keys]}; a write that changes nothing keeps the version

`set` and `{key, value}` replace a key's whole value. `patch` is what the lab's store sends (store.js, board card 1022): only the params
this device changed, a param removed as null, so two devices tuning different params of one effect (swlab:p:<effect>) both keep their
change instead of the later whole-object write dropping the other's. Objects merge per key, recursively (swlab:sceneov {scene: {key}});
a non-object patch value (number, string, array) replaces; null deletes (the key itself at the top level).

The version only grows when a value really changes, so a page that polls ?since= never sees its own echo as news. Writes are validated
(key `swlab:` + <= 120 chars of [A-Za-z0-9:_.-], value <= 64 KiB of JSON nested <= 32 deep with finite numbers only, <= 400 keys,
file <= 1 MiB), applied to a copy, written atomically
(tmp + rename) and only then become the live state; a failed write is logged and refused, nothing changes.
"""
import json
import logging
import math
import os
import re
import threading
from pathlib import Path

log = logging.getLogger("bridge.lab_state")

PREFIX = "swlab:"
KEY_RE = re.compile(r"^swlab:[A-Za-z0-9:_.\-]{1,120}$")
MAX_VALUE = 64 * 1024
MAX_KEYS = 400
MAX_TOTAL = 1024 * 1024
MAX_DEPTH = 32  # objects / arrays nested in one value; the lab's deepest is swlab:sceneov {scene: {key: value}}


class LabStateError(ValueError):
    pass


def _canon(v):
    return json.dumps(v, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def _check(k, v):
    """Refuse what a browser's JSON.parse cannot read back (NaN, Infinity: Python's json writes them as bare words) and nesting deeper than
    MAX_DEPTH (json.dumps / merge_patch would hit RecursionError, an HTTP 500). Iterative, so a 50000-deep value is refused, not a crash."""
    stack = [(v, 0)]
    while stack:
        x, d = stack.pop()
        if isinstance(x, float) and not math.isfinite(x):
            raise LabStateError(f"value of {k} holds {x}, which is not JSON")
        if isinstance(x, (dict, list)):
            if d >= MAX_DEPTH:
                raise LabStateError(f"value of {k} is nested deeper than {MAX_DEPTH}")
            stack.extend((y, d + 1) for y in (x.values() if isinstance(x, dict) else x))


def _size(v):
    return len(json.dumps(v, separators=(",", ":"), ensure_ascii=False).encode())


class LabState:
    def __init__(self, path):
        self.path = Path(path)
        self.lock = threading.Lock()
        self.version = 0
        self.state = {}
        try:
            d = json.loads(self.path.read_text())
            st = d["state"]
            if not isinstance(st, dict):
                raise ValueError("state is not an object")
            self.state = {k: v for k, v in st.items() if KEY_RE.match(k)}
            self.version = int(d.get("version", 0))
            log.info("lab state: %d keys, version %d from %s", len(self.state), self.version, self.path)
        except FileNotFoundError:
            log.info("lab state: %s does not exist yet; starting empty", self.path)
        except (OSError, ValueError, KeyError, TypeError) as e:
            # keep the unreadable file for a person to look at, never overwrite it silently
            bad = self.path.with_name(self.path.name + ".corrupt")
            log.error("lab state: cannot read %s (%s); moving it to %s and starting empty", self.path, e, bad)
            try:
                os.replace(self.path, bad)
            except OSError as e2:
                log.error("lab state: could not move the unreadable file aside either (%s)", e2)

    def read(self, since=None):
        with self.lock:
            if since is not None and since == self.version:
                return {"version": self.version, "unchanged": True}
            return {"version": self.version, "state": dict(self.state)}

    def apply(self, items, who="?", merge=False):
        """items: {key: value-or-None}, or with merge {key: merge-patch-or-None}. Returns (version, changed keys).
        Raises LabStateError (bad input) or OSError (not written)."""
        if not isinstance(items, dict) or not items:
            raise LabStateError("nothing to set")
        for k, v in items.items():
            if not isinstance(k, str) or not KEY_RE.match(k):
                raise LabStateError(f"bad key {str(k)[:60]!r}: keys are swlab:<name> (letters, digits, : _ . -)")
            if v is not None:
                _check(k, v)
                if _size(v) > MAX_VALUE:
                    raise LabStateError(f"value of {k} is over {MAX_VALUE} bytes")
        with self.lock:
            new = dict(self.state)
            changed = []
            for k, v in items.items():
                if merge and v is not None:
                    v = merge_patch(new.get(k), v)
                    _check(k, v)
                    if _size(v) > MAX_VALUE:
                        raise LabStateError(f"value of {k} is over {MAX_VALUE} bytes")
                if v is None:
                    if k in new:
                        del new[k]
                        changed.append(k)
                elif k not in new or _canon(new[k]) != _canon(v):  # type-aware at every depth: {'v': 1} -> {'v': True} is a change
                    new[k] = v
                    changed.append(k)
            if not changed:
                return self.version, []
            if len(new) > MAX_KEYS:
                raise LabStateError(f"over {MAX_KEYS} keys")
            if _size(new) > MAX_TOTAL:
                raise LabStateError(f"state would be over {MAX_TOTAL} bytes")
            version = self.version + 1
            self._write(version, new)  # OSError: nothing changed
            self.version, self.state = version, new
        log.info("lab state: %s set %s -> version %d", who, ",".join(changed)[:200], version)
        return version, changed

    def _write(self, version, state):
        tmp = self.path.with_name(self.path.name + ".tmp")
        try:
            self.path.parent.mkdir(parents=True, exist_ok=True)
            with open(tmp, "w") as f:
                json.dump({"version": version, "state": state}, f, indent=1, sort_keys=True, ensure_ascii=False)
                f.write("\n")
                f.flush()
                os.fsync(f.fileno())
            os.replace(tmp, self.path)
        except OSError as e:
            log.error("lab state: writing %s failed (%s); the change is refused and the state stays at version %d", self.path, e, self.version)
            raise


def merge_patch(target, patch):
    """RFC 7386 JSON merge patch: an object patch merges into an object target key by key (null deletes, recursively); anything else
    replaces. Returns a new value; neither argument is changed."""
    if not isinstance(patch, dict):
        return patch
    out = dict(target) if isinstance(target, dict) else {}
    for k, v in patch.items():
        if v is None:
            out.pop(k, None)
        else:
            out[k] = merge_patch(out.get(k), v)
    return out
