#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.11"
# dependencies = ["pyserial"]
# ///
"""Show or set a station's name over USB.

    uv run tools/station_name.py                       # print the name the station reports
    uv run tools/station_name.py shadow-radar-1        # store a new name in the station's flash

A name is 1-24 characters: letters, digits, '-' and '_'. It is kept in flash (it survives re-provisioning and
reflashing without STATION_NAME) and the station sends it to the brain after every Hello. The station accepts
SetName only on the USB serial link, never over Wi-Fi. Flashing with `STATION_NAME=... just flash` sets it too.
"""

from __future__ import annotations

import argparse
import re
import sys
import time

import station_monitor as sm

WAIT_S = 15.0  # the station repeats Hello + Name every 5 s
BOOT_S = 3.0  # opening the port can reset the board; a command sent while it boots is lost
RESEND_S = 2.0


LOG_SET = re.compile(rb"station_fw: name: set to (\S+) \(cmd seq")
LOG_BOOT = re.compile(rb"station_fw: name: (none set|[A-Za-z0-9_-]+)(?: \(|\r|\n|$)")


def read_name(ser, want: str | None, deadline: float, resend=None) -> str | None:
    """Wait until the station reports its name, or `want` once set; returns it, or None on timeout.

    Frames only reach the serial port while Wi-Fi is down, so the log lines are the main source: the boot line
    `name: <name>` (opening the port usually resets the board) and `name: set to <name>` after a SetName. A Name
    frame counts too. `resend` (SetName) is called every RESEND_S until then: the command is idempotent."""
    buf = bytearray()
    last = None
    next_send = time.monotonic() + BOOT_S
    while time.monotonic() < deadline:
        if resend and time.monotonic() >= next_send:
            resend()
            next_send = time.monotonic() + RESEND_S
        buf += ser.read(4096)
        if want is not None:
            if m := LOG_SET.search(buf):
                if m.group(1).decode() == want:
                    return want
        elif m := LOG_BOOT.search(buf):
            n = m.group(1).decode()
            return None if n == "none set" else n
        while (i := buf.find(0)) >= 0:
            chunk = bytes(buf[:i])
            del buf[: i + 1]
            if not chunk:
                continue
            try:
                _, msg = sm.decode_frame(chunk)
            except ValueError:
                continue
            if isinstance(msg, sm.Name):
                last = msg.name
                if want is None or last == want:
                    return last
    return last if want is None else None


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("name", nargs="*", help="new name; omit to show the current one")
    ap.add_argument("-p", "--port", help="serial port (default: first USB serial)")
    ap.add_argument("-b", "--baud", type=int, default=115200)
    a = ap.parse_args()
    a.name = " ".join(a.name) if a.name else None
    if a.name is not None and not sm.valid_name(a.name):
        sys.exit(f"invalid name {a.name!r}: 1-{sm.NAME_MAX} characters from A-Z a-z 0-9 - _")

    ser = sm.open_serial(a.port or sm.pick_port(), a.baud, timeout=0.2)
    with ser:
        send = None
        if a.name is not None:
            frame = sm.encode_command(1, sm.CMD_SET_NAME, sm.encode_varint(len(a.name)) + a.name.encode())

            def send() -> None:
                ser.write(frame)
                ser.flush()

        got = read_name(ser, a.name, time.monotonic() + WAIT_S, send)
    if a.name is None:
        print(got if got else "no name set")
    elif got == a.name:
        print(f"station name is now {got} (saved in flash)")
    else:
        sys.exit(f"no confirmation within {WAIT_S:.0f} s: is this firmware new enough, and is the right port open?")


if __name__ == "__main__":
    main()
