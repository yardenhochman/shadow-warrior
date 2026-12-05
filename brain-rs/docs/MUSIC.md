# Arena music

The brain plays a shuffled playlist from `music.playlist_dir` (default `./music`, i.e.
`/opt/shadow-brain/music` on a station) while a fight is running. It loads the folder at
startup, so restart the service after changing it. Formats are limited by `music.formats`
(`mp3`, `flac`, `wav`, `m4a` by default).

## The playlist

YouTube playlist "Shadow Warrior" (18 tracks, about 1 h 20 min):
<https://www.youtube.com/playlist?list=PLDwQ9Bbo4Ol8>

The video IDs pin the exact tracks, in case the playlist is edited later.

| # | Track | Length | Video ID |
|--:|-------|-------:|----------|
| 01 | Doom OST - Rip & Tear | 4:18 | `vyA1z2A-lhU` |
| 02 | Heavy Violence - Naruto OST 3 | 3:13 | `-qtqXYrit54` |
| 03 | Naruto Soundtrack - The Raising Fighting Spirit | 1:39 | `sNjtroPFQ1s` |
| 04 | Need to Be Strong | 3:07 | `_KMBjIjbqvA` |
| 05 | Hamrer Hippyer | 14:17 | `gGVH0qY-JGw` |
| 06 | Carpenter Brut - Turbo Killer | 3:29 | `wy9r2qeouiQ` |
| 07 | Walk (2010 Remaster) | 5:16 | `XNjKN0_wx3s` |
| 08 | Limp Bizkit - Break Stuff (Official Music Video) | 2:48 | `ZpUYjpKg9KY` |
| 09 | Godsmack - I Stand Alone | 4:42 | `OYjZK_6i37M` |
| 10 | Daft Punk - Derezzed (Tron soundtrack) | 4:11 | `F4eccPBFEjE` |
| 11 | Bjorth - Drums of Midgard | 3:05 | `GClPj0RmU6s` |
| 12 | At Doom's Gate | 1:11 | `Lp-TdtDYGAA` |
| 13 | Cyberpunk 2077 OST - The Rebel Path (Cello Version) | 4:21 | `AGsjA1pXajk` |
| 14 | Rob Zombie - Dragula | 3:48 | `EqQuihD0hoI` |
| 15 | Rage Against The Machine - Killing In The Name | 5:14 | `bWXazVhlyxQ` |
| 16 | Master of Puppets (Remastered) | 8:36 | `E0ozmU9cJDg` |
| 17 | Techno Syndrome (Mortal Kombat) - The Immortals | 4:46 | `EAwWPadFsOA` |
| 18 | Massive Stunner | 1:58 | `2W2sDBrwxW4` |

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
