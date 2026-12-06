# Fight music

The FIGHT state plays this playlist. `playlist.tsv` lists the tracks (28 on 6.12.2026: the first set Yarden
sent Avishai in November 2025, minus Heilung, plus the 5.12 promotions; YouTube id, file name, title). The audio is not
committed: the repo is public and the tracks are copyrighted. `music/*.mp3` is
gitignored.

## Get the files (once per machine, needs internet)

```sh
uv run music/fetch.py        # into music/ (about 115 MB of MP3)
uv run music/fetch.py /some/dir  # or into another folder
```

Needs `yt-dlp` and `ffmpeg`. Files already present are skipped, so re-running
only fetches what is missing.

## Play offline

After the download nothing needs the network.

- **brain-rs (the installation):** it plays every `mp3`/`flac`/`wav` in
  `music.playlist_dir` (`config.yaml`, default `./music`, relative to where
  brain-rs runs, which is gitignored). Copy the files there, by USB stick or
  `scp music/*.mp3 <brain>:<brain-rs dir>/music/`, or set `playlist_dir` to this
  folder. `config.yaml` has `shuffle: true`; with `shuffle: false` the order is
  whatever the file system lists (brain-rs does not sort), not the `01-` prefixes.
- **Simulator, local:** serve the repo root (`python3 -m http.server`) and open
  `http://localhost:8000/simulator/web/`. It reads `playlist.tsv` and plays these
  files.
- **Simulator, GitHub Pages or phone:** tap **Load music** and pick the MP3s.
  The browser keeps them, so later visits play them without loading again.

## Pick the part of each track that plays

Open `simulator/web/music.html` (with the live bridge: `http://<host>:<port>/simulator/web/music.html`).
Each track shows its waveform: click to listen, mark **Start here** / **End here** or drag the
orange edges, and **Play as in game** plays the section with the game's fades. The simulator then
starts each track at its section (fade in), and at the section's end fades out and goes to the
next track's section. A track without a section plays from the beginning.

Picks are saved in the browser and, through the bridge, in `music/segments.json`
(`{"file.mp3": {"start": s, "end": s|null}}`, seconds). **Download picks** saves the same file.

`music/segments.json` is **tracked in git** (unlike the MP3s: section times are not copyrighted,
and the brain needs them on the Pi). An entry with `"suggested": true` is an automatic pick that
nobody has listened to yet (the 10 tracks without a hand-picked section on 30.11.2026 got the
suggester's first candidate); saving it on the review page removes the flag.

**brain-rs reads it.** `music_manager` loads `<music.playlist_dir>/segments.json` when it loads
the playlist and plays each track from `start` to `end` (null = to the end; a fade-in of 0.8 s
when it starts inside the file). The section ends by cutting the source, so the song-end report
(`MusicTrackEnded`, which ends the fight) fires at the section end. A track with no entry plays
whole. There is no fade-out in the brain yet (rodio's `fade_out` cannot be aimed at a known end).
To get the times to the Pi, copy the file next to the MP3s (`scp music/segments.json
<brain>:<brain-rs dir>/music/`) or point `playlist_dir` at this folder. The brain reads it at
start-up only: restart it after changing the file.

## Loudness (every track at the same level)

The tracks are mastered at very different levels (-3 to -17 LUFS), so each gets a gain.
`music/loudness.json` (tracked) holds, per file, `lufs` and `peak_dbtp` measured with ffmpeg
`loudnorm` over the section that plays (`segments.json`; the whole track without one) and
`gain_db`: the gain that brings it to -14 LUFS, never above a true peak of -1 dBTP (those tracks end up
a little quieter than -14). The MP3s are not changed. Each entry also stores the `section` it was measured over; an entry is
**stale** when it is missing, has no `section` or differs from `segments.json`.

**Automatic:** the live bridge (`simulator/live/bridge.py`) re-measures stale tracks in the background
when it starts and after every save to `/live/music-segments` (the song page): ffmpeg under `nice`, one
track at a time (1-4 s each), repeated saves coalesce, the save returns at once. Each re-measure logs
`loudness: <file> re-measured in Ns, gain old -> new dB`; a failure is logged with the track and the
old gain stays until the next save. The song page and the game re-read `loudness.json` at each play, so
the new gain applies at the next play without a reload (brain-rs reads it at start-up only).

**Deploy:** `brain-rs/deploy/deploy.py` ships `segments.json`, `loudness.json` and `beats.json` into
`<dir>/music/` on every deploy (`--no-music-meta` skips it) after `music/package.py` has re-measured
stale entries, and aborts before touching the station if that fails; `simulator/live/pi/deploy.sh`
runs `measure_loudness.py --refresh --strict` before its rsync of `music/`. Test without a host:
`deploy.py --stage-music DIR`, `pi/deploy.sh --stage DIR`.

Manual full run (about 2 minutes, needs ffmpeg and the MP3s; covers `playlist.tsv` and `candidates.tsv`):

```sh
nice music/measure_loudness.py     # writes music/loudness.json
music/measure_loudness.py --check  # only verifies the file is level
music/measure_loudness.py --stale  # lists stale entries (exit 1 if any)
```
Test of the automatic part and the deploy packaging: `uv run simulator/live/test_music_loudness.py`.

The song page (`js/music_page.js`) and the simulator game (`js/music.js`) put a GainNode with the
track's gain after the audio; brain-rs (`music_manager`) loads `<playlist_dir>/loudness.json` at
start-up (copy it next to `segments.json`) and amplifies each track by its gain; a missing file or
entry plays the track unchanged. Tracks now play 0 to 11 dB quieter than before: raise
`music.volume` in the brain config if the whole mix is too quiet.
Test: `simulator/web/test/music_loudness.mjs` (header has the command).

## Review the automatic picks (listening pass)

`simulator/web/music.html?review=suggested` lists only the tracks still flagged `suggested`:
song, start - end, **Play segment** (with the game's fades), the Start and End fields (type `1:23.5` or `83.5`; Enter or blur saves) with nudges (-1, -0.1,
+0.1, +1 s; a start nudge replays from the new start; every card on every music page has them) and **Save** (writes
`music/segments.json` through the bridge and drops the flag). Serve it with saving on, from the
repo root on the PC:

```sh
uv run simulator/live/bridge.py --host 127.0.0.1 --port 8090 --no-ble
# phone: https://yarden-omarchy.tailca6b5d.ts.net:19453/simulator/web/music.html?review=suggested
```

On the PC the bridge runs on loopback (`--host 127.0.0.1`, unit `sw-music-review`) and the phone reaches it
through tailscale serve on the registered port 19453 (workstation-tools `tailnet-port`; claim a different
port with `tailnet-port next`/`claim`, never a raw `tailscale serve --https=N`: :19443 is the talk-to-meta receiver).

**Play all** (the bar under the title, on this page and on the plain `music.html`) plays every
listed section in order with the game's fades and moves to the next track when a section ends.
⏮ / ⏭ (or ← / →), ⏯ (space) and ↺ (R, restart the section) act on the current track, whose
card is scrolled into view so its nudges and **Save** apply to what is playing.
While paused, clicking the waveform only moves the cursor (no playback), so **Start here** marks
exactly the clicked point; while playing, a click jumps there and keeps playing.
Each card also has **Start** / **End** fields: type `m:ss.s` or seconds and press Enter (empty End
= to the end of the track). A typed time is saved at once, like **Save**.

(Stop it with Ctrl-C, or `simulator/live/live.py start --host 0.0.0.0 --no-ble` and `live.py stop`.)
The MP3s must be in `music/` of the served checkout.

## Beat grid (lights dance to the beat)

`music/beats.json` holds the beat times and drum hits of every track (`{"file.mp3": {"bpm",
"shift", "beats": [s, ...], "accent": [0..1, ...], "kick": {"t": [s, ...], "a": [0..1, ...]},
"snare", "hat", "mel": {"t", "a"}, "energy": [0..1, ...], "bar": 0..3, "sections": [s, ...]}}`, seconds from the start of the file). `music/beats.py` makes it offline with
librosa (`uv run music/beats.py`, or name files to add only those). Run it again after adding a
track. Like `segments.json` it is tracked: beat times are not copyrighted.

- **Drum hits**: spectral flux in the kick (30–150 Hz) and snare (1.5–6 kHz) bands gives the time;
  the strength also needs the percussive part (HPSS), so bass notes and strings don't count. At most
  one kick per beat and one snare per two beats are kept, strongest first. Hi-hats (6–11 kHz,
  percussive) and melody (200–1500 Hz, harmonic part) are picked the same way, at most two hats per
  beat and one melody note per beat; they feed only the instruments mode.
- **Grid shift**: librosa's beat grid trailed the drums by about 45 ms on most tracks. `shift` (s) is
  already added to `beats`: the grid is moved onto the most common kick/snare offset.
- Tempos under 80 bpm are doubled (half-time tracking).
- **Guitar riff** (Yarden 5.12: on guitar-led tracks the lights should sit on the riff, not the
  drums): `riff` (guitar attacks, `{"t", "a"}`) and `gtr` (guitar loudness 0..1, every 40 ms) for
  every track; `lead: "riff"` for the `RIFF_LEAD` tracks whose guitar shows a riff (≥ 20 hits a
  minute). The guitar comes from a Demucs stem: `uv run music/stems.py` (the `RIFF_LEAD` tracks, ~15 s
  each on the GPU) writes `~/.cache/sw-stems/<track>.other.flac` (regenerable, not tracked; `SW_STEMS`
  moves it), then run `beats.py` for the same tracks. Without a stem the riff comes from the full
  mix and the track gets no lead. Today Walk, Break Stuff, Dragula, RATM and Metallica lead with the
  riff; Godsmack's wall of guitar has no riff attacks (~11 a minute), so it keeps the beat. With lead
  the lights pulse on the riff, dim in its stops, and drop drum hits that miss it (`js/beatlayer.js`).
- `uv run music/test_beats.py` checks timing on a synthetic 120 bpm track with known kicks and
  snares (recall ≥ 95 %, every hit and the grid within 20 ms), and the riff on a synthetic distorted
  guitar with stops, from the mix and from the guitar alone.

The simulator's **Lights dance to the beat** tunable (prototype, card 930, `js/beatlayer.js`)
reads it: in FIGHT the lower lights pump on each beat and a punch makes the dance bigger (0 off,
1 as is, 2 stronger (the default since 5.12, Yarden's pick), 3 subtler). **Drum hits** (0 off, 1 all together, 2 instruments; 2 by default) adds a
separate drum layer. In mode 1 a kick flashes every column up from the floor and a snare sends a
streak up an outer column, alternating sides. In mode 2 (Yarden 4.12, "each column a different
instrument") every column is one instrument with its own colour: kick ember, snare ice blue, melody
violet, hi-hat gold shimmer; a strong kick on an accented beat (at most every 1.5 s) flashes all
columns together. In mode 3 (dance, the default; Yarden 4.12 "more like dancing lights") whole
columns turn on and off in a pattern (swap, chase, bounce, mirror, build, scatter, pulse) that changes
at each song section and every 4 bars; quiet parts swap slowly, loud parts chase on eighths, and a
section that starts much louder (a drop) hits every column and strobes for a bar. Snares light the
dark columns, hi-hats sparkle on the lit ones. It reads `energy` (per-beat loudness, 0..1),
`bar` (downbeat phase) and `sections` (section starts) from beats.json. Both only add light on top of the punch effects, and cost well under a millisecond per frame
even at 6x CPU throttling.

**brain-rs** draws the beat dance in FIGHT (since 5.12, the brain drives the strip at the event): `led.beat_dance`
2 (strong) and `led.drum_hits` 2 (instruments, with the riff lead), `led.beat_layer` on; `led.beat_latency`
(seconds, default 0) is `BEAT_STYLE.latency`: Bluetooth needs about 0.15-0.25 s, measured on the
station. The brain reads `<music.playlist_dir>/beats.json`, so copy this file next to the MP3s on the
station as for `segments.json`. How to turn it on: brain-rs/docs/LEDS.md "Beat layer".
`node simulator/web/test/beatlayer.mjs` checks the layer's timing (kicks and snares on the frame,
latency, no burst on a seek, never darker); `node simulator/web/test/beat_video.mjs out.mp4`
renders a side-by-side demo with the music (and fails if the layer darkens a pixel).

## Which day a track plays on

`schedule.json` (tracked) says which event day(s) each fight track plays on:

```json
{"days": ["2026-12-09", "2026-12-11"],
 "tracks": {"29-propellerheads-spybreak-matrix.mp3": ["2026-12-11"]}}
```

`days` are the event days (Wed 9.12 and Fri 11.12, Burnerot 2026). `tracks` lists only the tracks
that play on some of them; an unlisted track plays every day. A date counts as the event day that has
most recently started: before 9.12 and on Thursday 10.12 it is day 1, from 11.12 on it is day 2. If no
track would play that day, all of them play (the Music days card then says "All N songs"). A day is
exactly `YYYY-MM-DD`, zero-padded and a real calendar date; anything else (`2026-12-9`, `+2026-12-11`,
`2026-W50-3`, `2026-02-31`) is ignored, and wrong JSON types (`tracks` a list, `days` a number) read as no
schedule for that part. The rules are the same in brain-rs
(`music_manager.rs`: `parse_schedule`, `on_air`; today is the date in Asia/Jerusalem from the station's UTC
clock, whatever its system time zone, so the clock must be right; re-read at each fight start), the simulator (`simulator/web/js/schedule.js`; the PC engine re-reads it every 15 s)
and the bridge (`simulator/live/music_schedule.py`).

Edit it in the simulator's **Music days** section of the controls panel (under Music; `index.html#days` opens it, made for a phone): one row per song
with its length and a toggle per day. The bridge's `POST /live/music-schedule` (`{"file", "days", "who"}`)
writes the file atomically, refuses unknown files, days that are not event days and a song with no day
left, and logs each change in the bridge log. A save over a malformed hand edit rewrites the file in
canonical form as every reader saw it, plus the change (logged as a rewrite). It does not commit: an edit there is a change to commit.
`brain-rs/deploy/deploy.py` ships it with `segments.json` (`music/package.py`); `simulator/live/pi/deploy.sh`
copies the whole folder.

Now on day 2 only (Yarden 1.12: day 2 gets more varied music): `20-bleach-number-one.mp3`,
`21-khachaturian-sabre-dance.mp3`, `22-bizet-carmen-toreadors.mp3` (from 31.7 s),
`23-apashe-duel-of-the-fates.mp3`, `24-survivor-eye-of-the-tiger-hyperbits.mp3` (from 31.4 s),
`25-5678s-woo-hoo-kill-bill.mp3` (Yarden's Friday pick), `26-le-castle-vania-shots-fired.mp3` (from 12.1 s),
`27-le-castle-vania-led-spirals.mp3` (from 12.0 s), `28-health-blue-monday.mp3` (from 14.9 s) and
`29-propellerheads-spybreak-matrix.mp3`. Sabre Dance starts at 1.0 s, past its lead-in silence.

## Adding a track

Add a line to `playlist.tsv` (tab separated), run `uv run music/fetch.py`, and copy the new
file to the brain. Your own audio files without a YouTube source can go straight
into the brain's music folder. They play, but `fetch.py` will not know them.

Missing as of November 2026: one link (`HsLOxbLZMy8`) is gone from YouTube, and
five MP3s sent on WhatsApp in November 2025 could not be recovered.

Tracks with no section show a **suggested** one (blue dashes, plus triangles 1–3 at other likely
starts), from `simulator/web/js/suggest.js`: it finds section changes (drums or bass coming in,
a riff starting) near where your picks usually start, and ends before a long quiet break. It
learns from the picks already made, so it improves as more tracks are marked; **Use suggestion**
keeps it.

## New tracks (candidates)

`candidates.tsv` lists tracks proposed for the game but not in it yet (same columns as
`playlist.tsv`, files named `cNN-…`). Fetch them into their own folder, so brain-rs never plays them
by accident, and open the candidates page through the bridge:

```sh
uv run music/fetch.py music/candidates --list music/candidates.tsv
uv run simulator/live/bridge.py --host 127.0.0.1 --port 8090 --no-ble
# phone: https://yarden-omarchy.tailca6b5d.ts.net:19453/simulator/web/music.html?review=candidates
```

Each candidate starts on its first suggested section (flagged `suggested` in `segments.json`, as in
the listening pass) and has the same tools, plus **Keep** / **Skip**, saved to `music/candidates.json`
(`{"file.mp3": "keep"|"skip"}`, tracked). **Save** or a typed time also counts as Keep; Play all leaves
out skipped tracks. Afterwards an agent moves the kept files into `music/` and their rows into
`playlist.tsv` (renumbered), and drops the skipped rows and their `segments.json` entries.
