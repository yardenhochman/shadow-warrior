#!/bin/bash
# Copy the game to the installation Pi and (re)install it. Run on the PC/Mac:
#   simulator/live/pi/deploy.sh [host]        (default shadow-warrior.local)
#   simulator/live/pi/deploy.sh --wait [host] waits until the Pi answers SSH, then deploys
#   simulator/live/pi/deploy.sh --stage DIR   no ssh: refresh loudness.json and copy what would be sent into DIR (test)
# music/loudness.json is re-measured first for every track whose section changed; a failure stops the deploy.
# Needs the Pi's SSH key (the SD card was written with ~/.ssh/pi_agent_ed25519.pub).
set -euo pipefail
WAIT=0; [ "${1:-}" = --wait ] && { WAIT=1; shift; }
STAGE=""; [ "${1:-}" = --stage ] && { STAGE="${2:?--stage needs a directory}"; shift 2; }
HOST="${1:-shadow-warrior.local}"
KEY="${SW_PI_KEY:-$HOME/.ssh/pi_agent_ed25519}"
SSH=(ssh -i "$KEY" -o StrictHostKeyChecking=accept-new -o ConnectTimeout=5 -o BatchMode=yes)
REPO="$(cd "$(dirname "$0")/../../.." && pwd)"
RSYNC_INCLUDES=(--include='/simulator/***' --include='/music/***' --include='/brain-rs/' --include='/brain-rs/config.yaml' --exclude='__pycache__' --exclude='*')
# Fresh loudness.json before anything is sent (stale entries are re-measured; failure aborts the deploy).
"$REPO/music/measure_loudness.py" --refresh --strict --dir "$REPO/music"
if [ -n "$STAGE" ]; then
  mkdir -p "$STAGE"
  rsync -a --delete "${RSYNC_INCLUDES[@]}" "$REPO/" "$STAGE/"
  echo "staged into $STAGE (no host contacted)"; exit 0
fi
if [ "$WAIT" = 1 ]; then
  echo "waiting for $HOST ..."
  until "${SSH[@]}" "yarden@$HOST" true 2>/dev/null; do sleep 20; done
fi
echo "copying the game to $HOST"
rsync -a --delete -e "${SSH[*]}" \
  "${RSYNC_INCLUDES[@]}" "$REPO/" "yarden@$HOST:shadow-warrior/"
"${SSH[@]}" "yarden@$HOST" 'bash ~/shadow-warrior/simulator/live/pi/install.sh'
