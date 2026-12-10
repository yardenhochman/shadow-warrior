#!/usr/bin/env python3
# /// script
# requires-python = ">=3.10"
# dependencies = []
# ///
"""Tests of picks.py: `python3 simulator/live/test_picks.py`. Uses throwaway git repos only."""
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import picks  # noqa: E402

YAML = """arena:
  # Timing
  fight_duration_sec: 180          # 3 minutes
  energy_bar_size: 1000            # points

ble:
  auto_connect: true
led:                               # brain scenes
  shout_fill_boost: 1.0
"""


def entry(sec, key, text, dflt, changed):
    return {"section": sec, "key": key, "text": text, "def_text": dflt, "changed": changed}


def git(repo, *a):
    return subprocess.run(["git", "-C", str(repo), *a], capture_output=True, text=True, check=True).stdout


class YamlEdit(unittest.TestCase):
    def test_set_add_and_restore_keep_comments(self):
        out, t = picks.edit_yaml(YAML, [entry("arena", "energy_bar_size", "1500.0", "1000.0", True),
                                        entry("arena", "punch_points", "40.0", "33.3333", True),
                                        entry("led", "heavy_signatures", "true", "false", True)])
        self.assertIn("  energy_bar_size: 1500.0            # my pick (default 1000); points", out)
        self.assertIn("  punch_points: 40.0  # my pick (default 33.3333; added)", out)
        self.assertIn("# Timing", out)
        self.assertEqual(len(t), 3)
        # the added key sits inside its section, before the blank line that ends it
        self.assertLess(out.index("punch_points"), out.index("ble:"))
        again, t2 = picks.edit_yaml(out, [entry("arena", "energy_bar_size", "1500.0", "1000.0", True)])
        self.assertEqual(again, out)
        self.assertEqual(t2, [])
        back, _ = picks.edit_yaml(out, [entry("arena", "energy_bar_size", "1000.0", "1000.0", False),
                                        entry("arena", "punch_points", "33.3333", "33.3333", False),
                                        entry("led", "heavy_signatures", "false", "false", False)])
        self.assertEqual(back, YAML)

    def test_unmarked_lines_and_unchanged_keys_are_left_alone(self):
        out, t = picks.edit_yaml(YAML, [entry("arena", "fight_duration_sec", "180", "180", False), entry("led", "x", "1", "1", False)])
        self.assertEqual((out, t), (YAML, []))

    def test_bad_keys_refused(self):
        with self.assertRaises(picks.PicksError):
            picks.edit_yaml(YAML, [entry("arena", "a: b\nc", "1", "1", True)])


class Normalize(unittest.TestCase):
    def test_validation(self):
        self.assertEqual(picks.normalize({"cfg": {"b": 1, "a": 2.5}, "ctl": {"x": False}, "junk": {"y": 1}}),
                         {"cfg": {"a": 2.5, "b": 1}, "ctl": {"x": False}})
        for bad in ([], {"cfg": []}, {"cfg": {"a": None}}, {"cfg": {"a": float("nan")}}, {"cfg": {"a": {"b": 1}}}):
            with self.assertRaises(picks.PicksError):
                picks.normalize(bad)

    def test_changes(self):
        c = picks.changes({"cfg": {"a": 1, "b": 2}}, {"cfg": {"a": 1, "c": 3}, "ctl": {"x": True}})
        self.assertEqual([(x["group"], x["key"], x["from"], x["to"]) for x in c], [("cfg", "b", 2, None), ("cfg", "c", None, 3), ("ctl", "x", None, True)])


class SaveAndCommit(unittest.TestCase):
    def repo(self):
        d = Path(tempfile.mkdtemp(prefix="sw-picks-test-"))
        for p, txt in (("simulator/web/picks.json", "{}\n"), ("brain-rs/config.yaml", YAML), ("music/segments.json", "{}\n"), ("other.txt", "x\n")):
            (d / p).parent.mkdir(parents=True, exist_ok=True)
            (d / p).write_text(txt)
        git(d, "init", "-q"); git(d, "config", "user.email", "t@t"); git(d, "config", "user.name", "t")
        git(d, "add", "."); git(d, "commit", "-qm", "init")
        return d

    def payload(self):
        return {"picks": {"cfg": {"energy_bar_size": 1500}}, "brain": [entry("arena", "energy_bar_size", "1500.0", "1000.0", True)]}

    def test_roles_and_beat_mode_reach_the_brain_led_section(self):
        y = "led:\n  beat_dance: 2\n  drum_hits: 2\n  punch_base: \"base\"\n  punch_strong: \"strong\"\n  punch_barfull: \"explosion\"\nsound:\n"
        # Yarden's current picks (drum_hits 2) and the default roles: nothing to write
        out, touched = picks.edit_yaml(y, picks.brain_pick_entries({"cfg": {"beat_dance": 2, "drum_hits": 2}, "prefs": {"fightLook": "neon_dojo"}}))
        self.assertEqual(out, y)
        self.assertEqual(touched, [])
        # roles picked in the gallery, drums back to the sim default (0)
        p = {"prefs": {"fightLook": "neon_dojo", "fxBase": "base_white", "fxrole:sig:thunder": "strong", "fxrole:strong": "off", "fxrole:pulse": "barfull", "fxrole:bad id": "strong"}}
        out, touched = picks.edit_yaml(y, picks.brain_pick_entries(p))
        self.assertIn('punch_base: "base_white"  # my pick (default "base")', out)
        self.assertIn('punch_strong: "sig:thunder"', out)
        self.assertIn('punch_barfull: "explosion,pulse"', out)
        self.assertIn("drum_hits: 0  # my pick (default 2)", out)
        self.assertNotIn("bad id", out)
        self.assertEqual(sorted(touched), ["led.drum_hits", "led.punch_barfull", "led.punch_base", "led.punch_strong"])
        # every strong accent off: an empty role
        out, _ = picks.edit_yaml(y, picks.brain_pick_entries({"prefs": {"fightLook": "neon_dojo", "fxrole:strong": "off"}}))
        self.assertIn('punch_strong: ""', out)

    def test_fight_look_reaches_the_brain_led_section(self):
        # Yarden 10.12: the Fight look is a pick (prefs.fightLook); the brain's led.fight_look default is "neon_dojo"
        y = 'led:\n  fight_look: "neon_dojo"          # FIGHT only\n  drum_hits: 2\n'
        same = {"cfg": {"drum_hits": 2}, "prefs": {"fightLook": "neon_dojo"}}
        self.assertEqual(picks.edit_yaml(y, picks.brain_pick_entries(same)), (y, []), "neon_dojo picked = the brain default: nothing to write")
        out, touched = picks.edit_yaml(y, picks.brain_pick_entries({"cfg": {"drum_hits": 2}, "prefs": {"fightLook": "storm"}}))
        self.assertIn('  fight_look: "storm"          # my pick (default "neon_dojo"); FIGHT only', out)
        self.assertEqual(touched, ["led.fight_look"])
        # cleared in the sim ('' = as the preset, the sim default: no key in the picks): the station draws the picker's fight too
        cleared, _ = picks.edit_yaml(out, picks.brain_pick_entries({"cfg": {"drum_hits": 2}}))
        self.assertIn('  fight_look: ""          # my pick (default "neon_dojo"); FIGHT only', cleared)
        # a bad value never reaches the YAML as is
        bad, _ = picks.edit_yaml(y, picks.brain_pick_entries({"cfg": {"drum_hits": 2}, "prefs": {"fightLook": 'x" : y'}}))
        self.assertIn('  fight_look: ""', bad)
        back, _ = picks.edit_yaml(out, picks.brain_pick_entries(same))
        self.assertEqual(back, y, "back at neon_dojo: the original line returns")

    def test_festive_from_power_reaches_the_brain_arena_section(self):
        y = "arena:\n  festive_from_power: 40           # from this power\n  timing_fall_sec: 1\nled:\n  drum_hits: 2\n"
        out, touched = picks.edit_yaml(y, picks.brain_pick_entries({"cfg": {"festive_from_power": 40, "drum_hits": 2}, "prefs": {"fightLook": "neon_dojo"}}))
        self.assertEqual((out, touched), (y, []), "the default: nothing to write")
        out, touched = picks.edit_yaml(y, picks.brain_pick_entries({"cfg": {"festive_from_power": 35, "drum_hits": 2}, "prefs": {"fightLook": "neon_dojo"}}))
        self.assertIn("  festive_from_power: 35           # my pick (default 40); from this power", out)
        self.assertEqual(touched, ["arena.festive_from_power"])
        out, _ = picks.edit_yaml(out, picks.brain_pick_entries({"cfg": {"festive_from_power": 37.5, "drum_hits": 2}, "prefs": {"fightLook": "neon_dojo"}}))
        self.assertIn("festive_from_power: 37.5", out)
        back, _ = picks.edit_yaml(out, picks.brain_pick_entries({"cfg": {"drum_hits": 2}, "prefs": {"fightLook": "neon_dojo"}}))
        self.assertEqual(back, y, "back at the default: the original line returns")

    def test_commits_only_its_files(self):
        d = self.repo()
        (d / "music/segments.json").write_text('{"dirty": 1}\n')       # someone's unstaged work
        (d / "other.txt").write_text("staged\n"); git(d, "add", "other.txt")  # someone's staged work
        r = picks.save(self.payload(), d)
        self.assertTrue(r["committed"], r)
        self.assertEqual(sorted(git(d, "show", "--name-only", "--format=", "HEAD").split()), ["brain-rs/config.yaml", "simulator/web/picks.json"])
        self.assertIn("picks: Yarden's tuned values (1 changed)", git(d, "log", "-1", "--format=%s"))
        self.assertIn("M music/segments.json", git(d, "status", "--short"))
        self.assertIn("M  other.txt", git(d, "status", "--short"))  # still staged, not committed
        self.assertEqual(json.loads((d / "simulator/web/picks.json").read_text()), {"cfg": {"energy_bar_size": 1500}})
        self.assertEqual(r["changes"][0]["key"], "energy_bar_size")

    def test_dirty_config_yaml_is_written_but_not_committed(self):
        d = self.repo()
        (d / "brain-rs/config.yaml").write_text(YAML + "# someone else\n")
        r = picks.save(self.payload(), d)
        self.assertTrue(r["committed"])
        self.assertEqual(git(d, "show", "--name-only", "--format=", "HEAD").split(), ["simulator/web/picks.json"])
        self.assertIn("my pick", (d / "brain-rs/config.yaml").read_text())
        self.assertIn("other uncommitted", r["note"])

    def test_no_commit_mode_and_unchanged_resave(self):
        d = self.repo()
        r = picks.save(self.payload(), d, do_commit=False)
        self.assertFalse(r["committed"]); self.assertIn("not yet committed", r["note"])
        self.assertEqual(git(d, "log", "--oneline").count("\n"), 1)
        picks.save(self.payload(), d)
        r = picks.save(self.payload(), d)
        self.assertFalse(r["committed"]); self.assertIn("nothing new", r["note"])

    def test_busy_git_means_saved_not_committed(self):
        d = self.repo()
        (d / ".git/index.lock").write_text("")
        r = picks.save(self.payload(), d)
        self.assertFalse(r["committed"]); self.assertIn("saved, not yet committed", r["note"])
        self.assertTrue((d / "simulator/web/picks.json").read_text().strip() != "{}")


if __name__ == "__main__":
    unittest.main()
