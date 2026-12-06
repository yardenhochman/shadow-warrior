# Arena music

The brain plays a shuffled playlist from `music.playlist_dir` (default `./music`, i.e.
`/opt/shadow-brain/music` on a station) while a fight is running. It loads the folder at
startup, so restart the service after changing it. Formats are limited by `music.formats`
(`mp3`, `flac`, `wav`, `m4a` by default).

## The playlist

The list is `music/playlist.tsv` (tracked: YouTube id, file name, title); that file is the truth, this page
does not copy it. On 6.12.2026 it holds 28 tracks (`01` to `29`; `05` Heilung is out for the event, its
number stays empty and `music/loudness.json` has no entry for it; `08` is Limp Bizkit "Break Stuff").
`music/schedule.json` says which of them play on 9.12 and 11.12 (`20` to `29` only on 11.12, the rest both days).
`music/fetch.py` downloads the files (see `music/README.md`). The brain plays every `mp3`/`flac`/`wav`/`m4a` in
`playlist_dir`, so a leftover file of a dropped track (for example `05-heilung-*`) on the station must be deleted
there: deploying never removes MP3s.

**Licensing:** these are commercial recordings. Playing them in a public installation can
need a licence (performing-rights organisation); downloading from YouTube generally
breaches its terms. Treat this list as the working set for development and swap in music
you may play publicly before an event.

## Rebuilding the library

On a build machine, not on the station; the files are not in git.

1. Download YouTube's best audio stream (Opus, about 125 kbps / 48 kHz; there is no
   better YouTube stream):
   ```
   yt-dlp -f bestaudio --restrict-filenames --no-overwrites --ignore-errors \
     -o "%(playlist_index)02d_%(title).80s.%(ext)s" "https://www.youtube.com/playlist?list=PLDwQ9Bbo4Ol8"
   ```
2. Even out the loudness and store as 16-bit FLAC (the raw tracks span about -15 to -3 LUFS
   and some clip):
   ```
   uv run deploy/normalize_music.py ~/shadow-warrior-music
   ```
   Writes `normalized/*.flac` at -14 LUFS, true peak at most -1 dBTP: only a gain change,
   no second lossy encode (about 490 MB for the 18 tracks). FLAC decodes on every build and
   is in the default `music.formats`. `--format m4a` still writes AAC 192k instead, but
   needs macOS's `aac_at` encoder.
   The Bluetooth speakers (JBL Charge 4 / Flip 6) receive SBC only, so a lossless CD
   source would not sound better through them.
3. Copy to the station's music dir and restart:
   ```
   rsync -a --delete -e "ssh ..." ~/shadow-warrior-music/normalized/ <user>@<station>:<music dir>/
   ssh <user>@<station> sudo systemctl restart shadow-brain
   ```

At -14 LUFS the music is quieter than the raw tracks (most were -7 to -10), so raise
`music.volume` and the speaker's own volume as needed.

## Play position (beat layer, card 930; built)

Status: **built** (card 930), `led.beat_layer` (on by default since 5.12; docs/LEDS.md "Beat layer").
As built: `AudioPlayer::position()` (`RodioPlayer`: window start of the sound playing + `get_pos()`),
`queued_names` holds `(name, window start)`, and `MusicManager::clock()` hands `main.rs` a
`MusicClock` (a `std::sync::Mutex` held for microseconds) that the WLED loop reads with
`now() -> Option<(file, seconds)>`; it is cleared on stop. The gapless race below is guarded: the clock
and the player both pick the playing entry by the player's queue length, so the file and the window
start switch the moment the player does, not at the next tick. The original design note follows.

The sim's beat layer (`simulator/web/js/beatlayer.js`) needs the
playing file and the position in it, in seconds from the start of the file (the unit of
`music/beats.json`). Today the brain knows only the file: `MusicManager.current_track`
(`src/services/music_manager.rs`). Nothing reads a position.

Smallest way to get it:

1. **Source of the clock.** rodio 0.22 `Player::get_pos()` already tracks the position of the
   sound playing now (updated every 5 ms on the audio thread, reset to 0 when the queue moves to
   the next sound). It counts from where the source was appended, so for a windowed track
   (`segments.json` start) the file position is `window.start + get_pos()`; `fade_in` and
   `take_duration` do not change it.
2. **`AudioPlayer` seam.** Add `fn position(&self) -> Duration` (`RodioPlayer`: `self.0.get_pos()`;
   test fakes return a set value), and keep the front track's `PlayWindow` next to its name in
   `queued_names`.
3. **A lock-free clock for the LED loop.** The LED render loop is synchronous per frame, so it
   should not await the music manager's `RwLock`s. `MusicManager` publishes a small
   `MusicClock { file: Arc<str>, start: Duration }` (an `ArcSwap` or `std::sync::Mutex`) when a
   track starts and clears it on stop, plus a shared handle to the player's position. The LED
   loop reads `Some((file, start + pos))` or `None` (no music = the layer draws nothing, as in
   the sim).
4. **Wiring.** `main.rs` hands that handle to the WLED manager; the beat layer runs in
   `Scene::render` after the FIGHT frame, only when the config flag is on.

Caveats to settle while building it:

- `get_pos()` is where the decoder is, not what the speaker plays: the PipeWire buffer (and
  Bluetooth, ~0.15-0.25 s) come after it. The sim already has `BEAT_STYLE.latency` for this; the
  brain would need its own config value, measured on the station.
- Gapless queueing: `get_pos()` resets when the next sound starts, but `queued_names` only pops on
  the next 250 ms tick, so for up to 250 ms the new position would pair with the old file. The
  brain runs `single_track` (one song per fight), so this does not happen today; if it ever
  queues tracks, compare `player.queued()` with the name queue at read time.
