# >>> shadow-brain speaker helpers (managed by deploy.py) >>>
# The CLI takes the adapter from the stored `speaker.adapter` config when --adapter is not given.
_sw_speaker() { (cd @DIR@ && ./shadow-warrior-brain speaker "$@"); }
# Stop the brain (it owns the radio), then scan: speaker-scan [secs] [--all]
speaker-scan() { local s="${1:-15}"; [ $# -gt 0 ] && shift; sudo systemctl stop shadow-brain && _sw_speaker scan --secs "$s" "$@"; }
# speaker-pair <address|name>   (stops the brain if still running; run speaker-done afterwards)
speaker-pair() { sudo systemctl stop shadow-brain && _sw_speaker pair "$@"; }
# read-only, safe while the brain runs
speaker-status() { _sw_speaker status; }
# restart the brain after pairing so it reads the new speaker config
speaker-done() { sudo systemctl start shadow-brain && systemctl is-active shadow-brain; }
# <<< shadow-brain speaker helpers (managed by deploy.py) <<<
