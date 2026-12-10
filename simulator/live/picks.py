"""Yarden's saved picks: simulator/web/picks.json (and the brain's config.yaml values).

The simulator's "Save my picks" button (simulator/web/js/picks*.js) makes the PC engine POST its settings
to the bridge (POST /live/picks); the bridge calls save() here:
  1. validates the payload and writes simulator/web/picks.json (pretty, sorted keys, only values that differ
     from the code defaults: the page already filtered them),
  2. edits the values of brain-rs/config.yaml in place, keeping every comment (see edit_yaml),
  3. commits picks.json (and config.yaml when it had no other uncommitted changes) locally; never pushes.
Every failure is logged with what failed and what happened next; the result tells the page "saved, not yet committed".
"""
import json
import logging
import re
import subprocess
from pathlib import Path

log = logging.getLogger("bridge.picks")

GROUPS = ("cfg", "ctl", "str", "vol", "prefs")  # tunables, Controls switches, strengths, volumes, other engine prefs
MARK = re.compile(r"#\s*my pick \(default ([^;)]*)(; added)?\)(?:;\s*(.*))?$")
SECTION_KEY = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")


class PicksError(ValueError):
    pass


def normalize(picks):
    """Validate a picks object ({group: {key: value}}); returns a clean copy with sorted keys."""
    if not isinstance(picks, dict):
        raise PicksError("picks must be an object")
    out = {}
    for g in GROUPS:
        d = picks.get(g, {})
        if not isinstance(d, dict):
            raise PicksError(f"picks.{g} must be an object")
        clean = {}
        for k, v in d.items():
            if not isinstance(k, str) or not k or len(k) > 80:
                raise PicksError(f"bad key in picks.{g}")
            if isinstance(v, bool) or isinstance(v, str):
                pass
            elif isinstance(v, (int, float)):
                if v != v or v in (float("inf"), float("-inf")):
                    raise PicksError(f"picks.{g}.{k} is not a finite number")
            else:
                raise PicksError(f"picks.{g}.{k} has an unsupported value")
            if isinstance(v, str) and len(v) > 200:
                raise PicksError(f"picks.{g}.{k} is too long")
            clean[k] = v
        if clean:
            out[g] = dict(sorted(clean.items()))
    return out


def render(picks):
    return json.dumps(picks, indent=2, sort_keys=True) + "\n"


def load(path):
    try:
        return normalize(json.loads(Path(path).read_text()))
    except FileNotFoundError:
        return {}
    except (OSError, ValueError) as e:
        log.warning("picks: cannot read %s (%s); treating it as empty", path, e)
        return {}


def changes(old, new):
    """What differs between two picks objects: [{group, key, from, to}], None meaning 'the code default'."""
    out = []
    for g in GROUPS:
        a, b = old.get(g, {}), new.get(g, {})
        for k in sorted(set(a) | set(b)):
            if a.get(k) != b.get(k) or type(a.get(k)) is not type(b.get(k)):
                out.append({"group": g, "key": k, "from": a.get(k), "to": b.get(k)})
    return out


# ---------------------------------------------------------------- config.yaml (comment-preserving line edit)
def _section_range(lines, name):
    """(first line after `name:`, index after the section's last indented line) or None."""
    start = None
    for i, ln in enumerate(lines):
        if start is None:
            if re.match(rf"^{re.escape(name)}:(\s|$)", ln):
                start = i + 1
        elif ln.strip() and not ln.startswith((" ", "\t", "#")):
            end = i
            break
    else:
        end = len(lines)
    if start is None:
        return None
    last = start
    for j in range(start, end):
        if lines[j].strip() and lines[j].startswith((" ", "\t")):
            last = j + 1
    return start, last


def _split_value(rest):
    """`  5   # note` (after the colon) -> (value text, spacing before the comment, comment or '')."""
    m = re.match(r"^\s*(.*?)(\s*)(#.*)?$", rest)
    return m.group(1), m.group(2) or "  ", m.group(3) or ""


def edit_yaml(text, entries):
    """Set the picked brain values in config.yaml text; returns (new_text, [touched 'section.key']).

    entries: [{section, key, text, def_text, changed}]: text = the YAML scalar for the current value, def_text = the
    code default's. A changed value gets `  key: text   # my pick (default D)` (the original comment follows after `; `);
    a key added at the end of its section says `; added`. A key marked as a pick that is back at its default is
    restored (its original comment back, or the line removed when this edit had added it). Lines without the
    marker and every other line stay as they are.
    """
    lines = text.split("\n")
    touched = []
    for e in entries:
        sec, key = e["section"], e["key"]
        if not SECTION_KEY.match(sec) or not SECTION_KEY.match(key):
            raise PicksError(f"bad config key {sec}.{key}")
        rng = _section_range(lines, sec)
        if rng is None:
            if e["changed"]:
                log.warning("picks: brain config.yaml has no `%s:` section; %s not written", sec, key)
            continue
        start, last = rng
        idx = next((i for i in range(start, last) if re.match(rf"^  {re.escape(key)}:(\s|$)", lines[i])), None)
        if idx is None:
            if e["changed"]:
                lines.insert(last, f"  {key}: {e['text']}  # my pick (default {e['def_text']}; added)")
                touched.append(f"{sec}.{key}")
            continue
        val, pad, comment = _split_value(lines[idx][len(f"  {key}:"):])
        m = MARK.match(comment)
        orig = (m.group(3) or "") if m else comment.lstrip("#").strip()
        if e["changed"]:
            if m and val == e["text"]:
                continue  # already written
            added = bool(m and m.group(2))
            dflt = m.group(1) if m else (val or e["def_text"])
            mark = f"# my pick (default {dflt}{'; added' if added else ''})" + (f"; {orig}" if orig else "")
            lines[idx] = f"  {key}: {e['text']}{pad}{mark}"
            touched.append(f"{sec}.{key}")
        elif m:
            if m.group(2):
                del lines[idx]
            else:
                lines[idx] = f"  {key}: {m.group(1)}" + (f"{pad}# {orig}" if orig else "")
            touched.append(f"{sec}.{key}")
    return "\n".join(lines), touched


# ---------------------------------------------------------------- picks the page does not export (brain led: section)
# The brain plays the gallery roles and the beat dance from these led: keys (brain-rs/src/led/roles.rs, docs/GAME.md
# "Punch effects gallery"). The page's brainEntries() only sends non-sim tunables, so the roles (prefs fxBase /
# fxrole:<id>), the sim's beat_dance / drum_hits and festive_from_power (arena:, brain-rs ArenaConfig) are derived
# here from the picks themselves.
SIM_BEAT_DEFAULTS = {"beat_dance": 2, "drum_hits": 0}      # simulator/web/js/config.js
BRAIN_LED_DEFAULTS = {"beat_dance": "2", "drum_hits": "2", "punch_base": '"base"', "punch_strong": '"strong"', "punch_barfull": '"explosion"', "fight_look": '"neon_dojo"'}
SIM_ARENA_DEFAULTS = {"festive_from_power": 40}               # simulator/web/js/config.js
BRAIN_ARENA_DEFAULTS = {"festive_from_power": "40"}           # brain-rs/src/config.rs ArenaConfig
DEFAULT_ROLES = {"strong": "strong", "explosion": "barfull"}  # simulator/web/js/punch_fx.js DEFAULT_ROLES
ROLE_ID = re.compile(r"^[a-z0-9_]+(:[a-z0-9_]+)?$")


def _number(v):
    """YAML scalar of a number: 40 -> "40", 37.5 -> "37.5"."""
    return str(int(v)) if float(v).is_integer() else repr(float(v))


def brain_pick_entries(picks):
    """edit_yaml entries for the brain keys the page does not send, from a picks object: led: the base look, the strong /
    bar-full roles (comma lists; the brain sorts them into the catalogue order and skips ids it does not know), the beat
    dance mode and the FIGHT look (fight_look); arena: festive_from_power."""
    prefs, cfg = picks.get("prefs", {}), picks.get("cfg", {})
    roles = dict(DEFAULT_ROLES)
    for k, v in prefs.items():
        if k.startswith("fxrole:") and ROLE_ID.match(k[7:]) and v in ("strong", "barfull", "off"):
            roles[k[7:]] = v
    base = prefs.get("fxBase", "base")
    if not (isinstance(base, str) and ROLE_ID.match(base)):
        base = "base"
    vals = {
        "punch_base": f'"{base}"',
        "punch_strong": '"' + ",".join(sorted(i for i, r in roles.items() if r == "strong")) + '"',
        "punch_barfull": '"' + ",".join(sorted(i for i, r in roles.items() if r == "barfull")) + '"',
    }
    # the FIGHT look (prefs.fightLook, the sim's default '' = as the preset; brain led.fight_look, default "neon_dojo", Yarden 10.12)
    look = prefs.get("fightLook", "")
    vals["fight_look"] = f'"{look}"' if isinstance(look, str) and (look == "" or ROLE_ID.match(look)) else '""'
    for k, d in SIM_BEAT_DEFAULTS.items():
        v = cfg.get(k, d)
        vals[k] = str(int(v)) if isinstance(v, (int, float)) and not isinstance(v, bool) else str(d)
    out = [{"section": "led", "key": k, "text": t, "def_text": BRAIN_LED_DEFAULTS[k], "changed": t != BRAIN_LED_DEFAULTS[k]} for k, t in vals.items()]
    for k, d in SIM_ARENA_DEFAULTS.items():
        v = cfg.get(k, d)
        t = _number(v) if isinstance(v, (int, float)) and not isinstance(v, bool) else _number(d)
        out.append({"section": "arena", "key": k, "text": t, "def_text": BRAIN_ARENA_DEFAULTS[k], "changed": t != BRAIN_ARENA_DEFAULTS[k]})
    return out


# ---------------------------------------------------------------- git
def _git(repo, *args, timeout=20):
    return subprocess.run(["git", "-C", str(repo), *args], capture_output=True, text=True, timeout=timeout)


def commit(repo, paths, message):
    """Commit exactly `paths` (never -a, never other staged or modified files). Returns (hash or None, note)."""
    try:
        gd = _git(repo, "rev-parse", "--git-dir")
        if gd.returncode != 0:
            return None, f"not a git checkout ({gd.stderr.strip()[:120]})"
        gitdir = Path(repo, gd.stdout.strip()) if not Path(gd.stdout.strip()).is_absolute() else Path(gd.stdout.strip())
        for busy in ("MERGE_HEAD", "rebase-merge", "rebase-apply", "CHERRY_PICK_HEAD", "index.lock"):
            if (gitdir / busy).exists():
                return None, f"git is busy ({busy})"
        r = _git(repo, "add", "--", *paths)
        if r.returncode != 0:
            return None, f"git add failed: {r.stderr.strip()[:160]}"
        st = _git(repo, "diff", "--cached", "--quiet", "--", *paths)
        if st.returncode == 0:
            return None, "nothing to commit (the file already matches HEAD)"
        r = _git(repo, "commit", "-q", "-m", message, "--only", "--", *paths)
        if r.returncode != 0:
            return None, f"git commit failed: {(r.stderr or r.stdout).strip()[:160]}"
        return _git(repo, "rev-parse", "--short", "HEAD").stdout.strip(), "committed"
    except (OSError, subprocess.SubprocessError) as e:
        return None, f"git failed: {e}"


def save(payload, repo, do_commit=True, who="engine"):
    """Write picks.json (+ config.yaml values) and commit them. Returns the result dict for the page; raises PicksError on a bad payload."""
    repo = Path(repo)
    picks_path = repo / "simulator/web/picks.json"
    yaml_path = repo / "brain-rs/config.yaml"
    new = normalize(payload.get("picks"))
    old = load(picks_path)
    diff = changes(old, new)
    n = sum(len(v) for v in new.values())
    res = {"ok": True, "n": n, "changes": diff, "committed": False, "commit": None, "note": "", "config_written": False}

    tmp = picks_path.with_suffix(".json.tmp")
    tmp.write_text(render(new))
    tmp.replace(picks_path)
    log.info("picks: wrote %s (%d values, %d changed vs before, from %s)", picks_path.name, n, len(diff), who)

    paths = [str(picks_path.relative_to(repo))]
    entries = (payload.get("brain") or []) + brain_pick_entries(new)
    if entries and yaml_path.exists():
        try:
            dirty_before = _git(repo, "status", "--porcelain", "--", str(yaml_path.relative_to(repo))).stdout.strip() != ""
            src = yaml_path.read_text()
            out, touched = edit_yaml(src, entries)
            if out != src:
                tmp = yaml_path.with_suffix(".yaml.tmp")
                tmp.write_text(out)
                tmp.replace(yaml_path)
                res["config_written"] = True
                log.info("picks: edited %s: %s", yaml_path.name, ", ".join(touched))
                if dirty_before:
                    res["note"] = "brain-rs/config.yaml had other uncommitted changes: written, not committed. "
                else:
                    paths.append(str(yaml_path.relative_to(repo)))
        except (OSError, PicksError, subprocess.SubprocessError) as e:
            log.error("picks: config.yaml edit failed (%s); picks.json is saved, the brain values were not exported", e)
            res["note"] += f"config.yaml not updated ({e}). "
    elif entries:
        log.error("picks: %s is missing; picks.json saved, brain values not exported", yaml_path)
        res["note"] += "brain-rs/config.yaml not found. "

    if not do_commit:
        res["note"] += "saved, not yet committed (commits are off on this bridge)"
        return res
    msg = f"picks: Yarden's tuned values ({len(diff)} changed)"
    h, note = commit(repo, paths, msg)
    if h:
        res.update(committed=True, commit=h, note=(res["note"] + f"committed {h}").strip())
        log.info("picks: %s %s (%s)", note, h, ", ".join(paths))
    elif note.startswith("nothing to commit"):
        res["note"] = (res["note"] + "nothing new to commit").strip()
        log.info("picks: %s", note)
    else:
        res["note"] = (res["note"] + f"saved, not yet committed ({note})").strip()
        log.error("picks: saved but not committed: %s; the files stay modified in the working tree for a manual commit", note)
    return res
