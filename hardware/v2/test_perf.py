#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.10"
# dependencies = ["pytest"]
# ///
"""The layout checker must pass both boards and catch the mistakes it exists for."""
import copy
import sys

import led_controller
import pytest
import station
from perf import Board


def rebuild(mod, parts=None, links=None):
    b = mod.board()
    return Board(b.title, 30, 24, 90, 70, mod.NETS, parts or mod.PARTS, links or mod.LINKS, b.keepouts, b.module_joins)


@pytest.mark.parametrize("mod", [station, led_controller])
def test_boards_are_clean(mod):
    assert rebuild(mod).check() == []


def test_bare_link_over_foreign_pad():
    assert any("bare" in e for e in rebuild(station, links=station.LINKS + [("5V", (8, 23), (13, 23))]).check())


def test_two_leads_in_one_hole_and_body_overlap():
    parts = copy.deepcopy(station.PARTS)
    c4 = next(p for p in parts if p.ref == "C4")
    c4.pins = {"1": (26, 21), "2": (26, 19)}
    c4.body = (25.5, 19, 26.5, 21)
    err = rebuild(station, parts).check()
    assert any("holds both" in e for e in err) and any("overlap" in e for e in err)


def test_connection_crossing_out_wire_is_noticed():
    b = rebuild(led_controller)
    w = next(c for c in b.conns if c.kind == "wire" and c.net == "LED0")
    w.pts[-1] = (20, 8)
    assert any("ends on" in e for e in b.check())


def test_station_header_is_the_mirrored_waveshare_pinout():
    """USB-C face down, RJ45 right: VBUS is bottom right and IO20 top right (Waveshare size drawing, flipped)."""
    u1 = station.PARTS[0]
    at = {u1.names[k]: h for k, h in u1.pins.items()}
    assert at["VBUS"] == (26, 16) and at["IO20"] == (26, 9) and at["IO33"] == (7, 9) and at["IO43"] == (7, 16)
    assert at["IO38"] == (13, 9) and at["3V3"] == (22, 16)


def test_mic_pairs_share_data_and_use_both_slots():
    j = {p.ref: p.nets for p in station.PARTS}
    assert (j["J1"]["5"], j["J2"]["5"], j["J3"]["5"], j["J4"]["5"]) == ("DIN0", "DIN0", "DIN1", "DIN1")
    assert (j["J1"]["6"], j["J2"]["6"], j["J3"]["6"], j["J4"]["6"]) == ("GND", "VMIC", "GND", "VMIC")


if __name__ == "__main__":
    sys.exit(pytest.main([__file__, "-q", "-p", "no:cacheprovider"]))
