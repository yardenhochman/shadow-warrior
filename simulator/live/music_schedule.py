"""Which event day(s) each fight track plays on: `music/schedule.json` (tracked in git).

    {"days": ["2026-12-09", "2026-12-11"],
     "tracks": {"26-le-castle-vania-shots-fired.mp3": ["2026-12-11"]}}

`days` are the event days in order. `tracks` lists the tracks that play on only some of them; a track
that is not listed plays every day. A calendar date maps to the event day that has most recently
started (before the first day: the first day; Thursday between Wednesday and Friday: Wednesday;
after the last day: the last day), so a station whose clock is right always picks one of the lists.
If no track is on air that day, all of them play (silence would be worse than an early song).

The same rules are in brain-rs (services/music_manager.rs: parse_schedule, event_day, on_air) and the
simulator (simulator/web/js/schedule.js). The bridge's POST /live/music-schedule writes the file with
`set_track` (validated, atomic); the readers here are lenient, as brain-rs: bad entries play every day.
"""
from __future__ import annotations

import datetime as dt
import json
import logging
import re
from pathlib import Path

log = logging.getLogger("bridge")


class ScheduleError(ValueError):
    """A change the schedule refuses (unknown track, unknown day, no day left)."""


_DAY = re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2}")


def _day(s) -> str | None:
    """A day is exactly YYYY-MM-DD (ASCII digits, zero-padded, no sign, space or time) and a real calendar date; the
    same rule as schedule.js and brain-rs parse_day. Anything else (2026-12-9, 2026-W50-3, 2026-02-31) is not a day."""
    if not isinstance(s, str) or not _DAY.fullmatch(s):
        return None
    try:
        return dt.date(int(s[:4]), int(s[5:7]), int(s[8:])).isoformat()
    except ValueError:
        return None


def parse(data) -> dict:
    """Lenient read of the parsed JSON: {"days": [...sorted], "tracks": {file: [...sorted]}}.
    Days used by a track but missing from `days` are added; bad track entries are dropped (play every day)."""
    if not isinstance(data, dict):
        log.warning("schedule.json is not an object, every track plays every day")
        return {"days": [], "tracks": {}}
    raw_days, raw_tracks = data.get("days"), data.get("tracks")
    if raw_days is not None and not isinstance(raw_days, list):
        log.warning("schedule.json: days is not a list (%r), ignored", raw_days)
        raw_days = None
    if raw_tracks is not None and not isinstance(raw_tracks, dict):
        log.warning("schedule.json: tracks is not an object (%r), every track plays every day", raw_tracks)
        raw_tracks = None
    days = {d for d in map(_day, raw_days or []) if d}
    tracks = {}
    for name, v in (raw_tracks or {}).items():
        ds = sorted({d for d in map(_day, v)} - {None}) if isinstance(v, list) else []
        if not ds:
            log.warning("schedule.json: %s has no valid day (%r), it plays every day", name, v)
            continue
        tracks[str(name)] = ds
        days.update(ds)
    return {"days": sorted(days), "tracks": tracks}


def load(path: Path) -> dict:
    try:
        return parse(json.loads(Path(path).read_text()))
    except FileNotFoundError:
        return {"days": [], "tracks": {}}
    except ValueError as e:
        log.warning("schedule.json unreadable (%s), every track plays every day", e)
        return {"days": [], "tracks": {}}


def event_day(today: str, days: list[str]) -> str | None:
    """The event day `today` belongs to: the latest day on or before it, else the first day."""
    if not days:
        return None
    past = [d for d in days if d <= today]
    return past[-1] if past else days[0]


def days_of(sched: dict, file: str) -> list[str]:
    return sched["tracks"].get(file, list(sched["days"]))


def on_air(files: list[str], sched: dict, today: str) -> list[str]:
    """The files (in the given order) that play on `today`; all of them if none would."""
    day = event_day(today, sched["days"])
    if day is None:
        return list(files)
    keep = [f for f in files if day in days_of(sched, f)]
    return keep or list(files)


def dump(sched: dict) -> str:
    """One track per line, so a git diff shows each change on its own line."""
    rows = [f' {json.dumps(k)}: {json.dumps(v)}' for k, v in sorted(sched["tracks"].items())]
    body = ("{\n" + ",\n".join(" " + r for r in rows) + "\n }") if rows else "{}"
    return '{\n "days": ' + json.dumps(sched["days"]) + ',\n "tracks": ' + body + "\n}\n"


def set_track(path: Path, file: str, days, known: set[str]) -> tuple[dict, list[str], list[str]]:
    """Set the days `file` plays on and write the file atomically. Returns (schedule, old days, new days).
    Refuses (ScheduleError) an unknown file, a day that is not an event day, and an empty set."""
    sched = load(path)
    if not isinstance(file, str) or file not in known:
        raise ScheduleError(f"unknown track {file!r}")
    if not isinstance(days, list) or not all(isinstance(d, str) for d in days):
        raise ScheduleError("days must be a list of YYYY-MM-DD strings")
    want = sorted(set(days))
    bad = [d for d in want if d not in sched["days"]]
    if bad:
        raise ScheduleError(f"not an event day: {', '.join(bad)} (event days: {', '.join(sched['days'])})")
    if not want:
        raise ScheduleError("a track must stay on at least one day")
    # A malformed file (a hand edit with wrong types or bad days) reads leniently, as the brain and the simulator read
    # it, and this write replaces it with that reading: what played before the change still plays after it.
    try:
        raw = json.loads(Path(path).read_text())
    except (OSError, ValueError):
        raw = None
    if raw != json.loads(dump(sched)):
        log.warning("schedule.json: rewriting a hand-edited file in canonical form as read (%s); was %s",
                    json.dumps(sched), json.dumps(raw)[:300])
    old = days_of(sched, file)
    if want == sched["days"]:
        sched["tracks"].pop(file, None)   # every day: not listed
    else:
        sched["tracks"][file] = want
    tmp = Path(path).with_suffix(".tmp")
    tmp.write_text(dump(sched))
    tmp.replace(path)
    return sched, old, want


def playlist_files(music_dir: Path) -> list[tuple[str, str]]:
    """(file, title) of the game tracks in music/playlist.tsv, in order."""
    rows = []
    try:
        text = (Path(music_dir) / "playlist.tsv").read_text()
    except OSError:
        return rows
    for line in text.splitlines():
        if not line.strip() or line.startswith("#"):
            continue
        c = line.split("\t")
        if len(c) >= 3:
            rows.append((c[1].strip(), c[2].strip()))
    return rows
