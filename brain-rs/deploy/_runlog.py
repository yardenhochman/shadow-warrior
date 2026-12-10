"""Tee a script's whole console output (children included) to station-logs/console.log.

    from _runlog import tee_to_log; tee_to_log()   # first thing in main()

The script re-runs itself with its output piped, echoes every byte to the terminal and appends it to
brain-rs/station-logs/console.log under a header (time, command) and a footer (exit code). Claude reads that file.
"""
import os
import subprocess
import sys
import time
from pathlib import Path

LOG = Path(__file__).resolve().parent.parent / "station-logs" / "console.log"
FLAG = "SW_RUNLOG_ACTIVE"


def tee_to_log():
    if os.environ.get(FLAG):
        return  # we are the child: just run
    LOG.parent.mkdir(exist_ok=True)
    env = dict(os.environ, **{FLAG: "1", "PYTHONUNBUFFERED": "1"})
    cmd = " ".join([Path(sys.argv[0]).name, *sys.argv[1:]])
    with open(LOG, "ab") as log:
        log.write(f"\n=== {time.strftime('%Y-%m-%d %H:%M:%S')}  {cmd}\n".encode())
        p = subprocess.Popen([sys.executable, *sys.argv], env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
        while True:
            try:
                chunk = p.stdout.read1(4096)
            except KeyboardInterrupt:  # Ctrl-C also reaches the child (same process group): let it wind down
                continue
            if not chunk:
                break
            sys.stdout.buffer.write(chunk)
            sys.stdout.buffer.flush()
            log.write(chunk)
            log.flush()
        code = p.wait()
        log.write(f"=== exit {code}\n".encode())
    sys.exit(code)
