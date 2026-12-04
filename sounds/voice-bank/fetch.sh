#!/usr/bin/env bash
# Fetch the voice bank (manifest.tsv) from Wikimedia Commons and cut it into short clips:
# WAV, 16-bit, mono, 48 kHz, each normalised to -20 dBFS RMS (peaks kept below -1 dBFS).
# Audio is not committed: run this on each machine (needs curl and ffmpeg). Downloads are cached in raw/.
#   sounds/voice-bank/fetch.sh [OUT_DIR]      (default: this folder; clips land in OUT_DIR/clips/)
# Licences, authors and source pages: manifest.tsv (CC0, CC BY or public domain only). See README.md.
set -euo pipefail
dir="$(cd "$(dirname "$0")" && pwd)"
out="${1:-$dir}"
raw="$out/raw"; clips="$out/clips"
mkdir -p "$raw" "$clips"
ua="shadow-warrior-voice-bank/1.0 (+https://github.com/yardenhochman/shadow-warrior)"
target_db=-20
ok=0; failed=0
while IFS=$'\t' read -r id class voice start dur url page license author note; do
  [ -z "$id" ] || [ "${id:0:1}" = "#" ] || [ "$id" = "id" ] && continue
  ext="${url##*.}"
  src="$raw/$(printf '%s' "$url" | sha1sum | cut -c1-12).$ext"
  if ! ffprobe -v error "$src" >/dev/null 2>&1; then
    echo "fetch $id  <- $url"
    rm -f "$src"
    if ! curl -fsSL --retry 6 --retry-delay 15 -A "$ua" -o "$src.part" "$url" || ! ffprobe -v error "$src.part" >/dev/null 2>&1; then
      echo "  failed: $id ($url)" >&2; rm -f "$src.part"; failed=$((failed + 1)); continue
    fi
    mv "$src.part" "$src"; sleep 2   # be gentle with upload.wikimedia.org (it answers 429 to bursts)
  fi
  dst="$clips/$id.wav"
  if [ -s "$dst" ]; then ok=$((ok + 1)); continue; fi
  trim=(-ss "$start"); [ "$dur" != "-" ] && trim+=(-t "$dur")
  tmp="$clips/.$id.tmp.wav"
  ffmpeg -nostdin -loglevel error -y "${trim[@]}" -i "$src" -ac 1 -ar 48000 -c:a pcm_s16le "$tmp"
  stats="$(ffmpeg -nostdin -hide_banner -nostats -i "$tmp" -af volumedetect -f null - 2>&1)"
  mean="$(sed -n 's/.*mean_volume: \(-\?[0-9.]*\) dB/\1/p' <<<"$stats")"
  peak="$(sed -n 's/.*max_volume: \(-\?[0-9.]*\) dB/\1/p' <<<"$stats")"
  gain="$(awk -v m="$mean" -v p="$peak" -v t="$target_db" 'BEGIN { g = t - m; if (p + g > -1) g = -1 - p; printf "%.2f", g }')"
  ffmpeg -nostdin -loglevel error -y -i "$tmp" -af "volume=${gain}dB" -c:a pcm_s16le "$dst"
  rm -f "$tmp"
  echo "clip  $id  ($class, $dur s, gain ${gain} dB)"
  ok=$((ok + 1))
done < "$dir/manifest.tsv"
echo "$ok clips in $clips, $failed failed"
[ "$failed" -eq 0 ]
