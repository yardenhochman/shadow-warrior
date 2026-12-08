#!/bin/bash
# Does the brain get its microphone and speaker output back when PipeWire restarts under it?
# Runs a throwaway brain against a PRIVATE PipeWire (own runtime dir, null sink and null mic, no
# real hardware, the machine's PipeWire is never touched), kills and restarts that PipeWire, then
# checks the new daemon sees the brain's capture stream and, after a new fight starts, its music.
#   deploy/pipewire_restart_check.sh /path/to/shadow-warrior-brain [workdir]
# Needs pipewire, wireplumber, pipewire-pulse, pactl, dbus-run-session, ffmpeg, curl. Exit 0 = recovered.
# Kills only the PIDs it started. Never opens a window.
set -u
BIN=$(readlink -f "${1:?brain binary}")
W=${2:-$(mktemp -d)}; mkdir -p "$W"; W=$(readlink -f "$W")
PORT=${PORT:-18672}
mkdir -p "$W/run" "$W/cfg/pipewire/pipewire.conf.d" "$W/cfg/wireplumber/wireplumber.conf.d" "$W/music"; chmod 700 "$W/run"
cat > "$W/cfg/pipewire/pipewire.conf.d/10-null.conf" <<'CONF'
context.objects = [
  { factory = adapter
    args = { factory.name = support.null-audio-sink node.name = test-sink media.class = Audio/Sink
             audio.position = [ FL FR ] object.linger = true } }
  { factory = adapter
    args = { factory.name = support.null-audio-sink node.name = test-mic media.class = Audio/Source/Virtual
             audio.position = [ FL FR ] object.linger = true } }
]
CONF
cat > "$W/cfg/wireplumber/wireplumber.conf.d/10-private.conf" <<'CONF'
wireplumber.profiles = { main = { monitor.alsa = disabled monitor.alsa-midi = disabled monitor.bluez = disabled
  monitor.bluez-midi = disabled monitor.libcamera = disabled monitor.v4l2 = disabled } }
CONF
[ -f "$W/music/tone.mp3" ] || ffmpeg -loglevel error -f lavfi -i "sine=frequency=330:duration=600" -ac 2 "$W/music/tone.mp3" || exit 2
export XDG_RUNTIME_DIR=$W/run XDG_CONFIG_HOME=$W/cfg PIPEWIRE_RUNTIME_DIR=$W/run PULSE_RUNTIME_PATH=$W/run/pulse
unset DISPLAY WAYLAND_DISPLAY DBUS_SESSION_BUS_ADDRESS
PIDS=(); BRAIN=
start_pw() {
  dbus-run-session -- bash -c "pipewire >$W/pw.log 2>&1 & echo \$! >$W/pw.pids; sleep 1; wireplumber >$W/wp.log 2>&1 & echo \$! >>$W/pw.pids; pipewire-pulse >$W/pp.log 2>&1 & echo \$! >>$W/pw.pids; wait" >/dev/null 2>&1 &
  SESSION=$!
  for _ in $(seq 40); do pactl info >/dev/null 2>&1 && return 0; sleep 0.5; done; return 1
}
stop_pw() { kill $(cat "$W/pw.pids") $SESSION 2>/dev/null; sleep 1; }
cleanup() { [ -n "$BRAIN" ] && kill $BRAIN 2>/dev/null; stop_pw; }
trap cleanup EXIT
start_pw || { echo "private PipeWire did not start"; exit 2; }
cd "$W" && rm -f t.db*
DATABASE_URL="sqlite:$W/t.db?mode=rwc" BRAIN_SERVER="{port=$PORT,host=\"127.0.0.1\"}" BRAIN_BLE='{auto_connect=false}' \
  BRAIN_MUSIC="{playlist_dir=\"$W/music\"}" BRAIN_STATION='{enabled=false}' BRAIN_SOUND='{enabled=false}' SEED_CONFIG="$W/none.yaml" \
  "$BIN" --port "$PORT" --bind 127.0.0.1 >"$W/brain.log" 2>&1 &
BRAIN=$!
api() { curl -s -X POST "localhost:$PORT/api/arena/state" -H 'content-type: application/json' -d "{\"state\":\"$1\"}" >/dev/null; }
fight() { for s in Standby Shout Fight; do api $s; sleep 1.5; done; sleep 4; }
fail=0
check() { if [ "$2" = ok ]; then echo "ok   $1"; else echo "FAIL $1"; fail=1; fi; }
for _ in $(seq 40); do curl -sf "localhost:$PORT/api/state" >/dev/null && break; sleep 0.5; done
sleep 3
[ -n "$(pactl list short source-outputs)" ] && r=ok || r=bad; check "microphone stream on the first daemon" $r
fight
[ -n "$(pactl list short sink-inputs)" ] && r=ok || r=bad; check "music stream on the first daemon" $r
echo "-- restarting the private PipeWire"
stop_pw; start_pw || { echo "private PipeWire did not restart"; exit 2; }
sleep 25
[ -n "$(pactl list short source-outputs)" ] && r=ok || r=bad; check "microphone stream on the NEW daemon (25 s)" $r
fight
[ -n "$(pactl list short sink-inputs)" ] && r=ok || r=bad; check "music stream on the NEW daemon after a new fight" $r
kill -0 $BRAIN 2>/dev/null && r=ok || r=bad; check "brain still running (or restarted by systemd in service use)" $r
echo "logs: $W/brain.log"
exit $fail
