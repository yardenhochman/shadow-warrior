# Shout pad synth and voice bank vs the real brain (2026-12-04)

Question: can SHOUT be tuned at home with the simulator's Shout pad (synthetic voice) or with recordings,
instead of shouting? Method: render the synth and the voice bank to labelled WAVs, run them through the brain's
live detector path (`shout-replay`, earshot VAD) and through the simulator's JS port (`tools/js_replay.mjs`,
VAD proxy), and compare per event. How to repeat it: `docs/SOUND.md`, "Voice bank". Tools, bank and
generator change: commit 610e994.

Setup for every number below: `brain-rs/config.yaml` audio tunables on both sides (margin 30 dB,
sensitivity 0.4, score 12, min duration 0.12 s), adaptive sensitivity off (the JS port has none; with it on,
the quiet -62 dBFS bed sits 15 dB above `adaptive_ref_db`, so the brain tightens by 5.5 dB and loses a few
quiet hits). Events sit on the pad's quiet room bed (-62 dBFS, band level about -70 dBFS). A hit = at least
one `ShoutDetected` from the onset - 0.3 s to the end + 1 s. "VAD" = share of frames inside the event with
`vad_prob > 0.5`.

## 1. Synth grid (480 events: f0 x tone x level x duration)

f0 {100,150,200,300,450,600} Hz x {AH, HA, EE, GROWL} x {-50,-40,-30,-20,-12} dBFS x {0.3,0.6,1.2,2.5} s.

| f0 | brain hit | sim hit | agree | brain VAD | sim VAD | detections brain / sim |
| --- | --- | --- | --- | --- | --- | --- |
| 100 Hz | 9 % | 11 % | 98 % | 54 % | 99 % | 26 / 32 |
| 150 Hz | 21 % | 21 % | 100 % | 63 % | 99 % | 20 / 20 |
| 200 Hz | 45 % | 45 % | 100 % | 88 % | 100 % | 161 / 161 |
| 300 Hz | 45 % | 45 % | 100 % | 73 % | 100 % | 165 / 166 |
| 450 Hz | 33 % | 50 % | 83 % | 40 % | 100 % | 63 / 169 |
| 600 Hz | 31 % | 60 % | 71 % | 29 % | 100 % | 67 / 206 |
| all | 31 % | 39 % | 92 % | 58 % | 100 % | 502 / 754 |

- **200-300 Hz, AH / HA / EE, -30 dB and louder: 72/72 events agree and the detection counts match
  (326 / 327).** Here the pad is a faithful stand-in for the brain, including how fast the SHOUT bar fills.
- The brain never fired where the sim did not ("brain only" = 0 everywhere); every disagreement is the sim
  being more permissive.
- **Above ~400 Hz the sim overstates.** earshot calls a steady synthetic tone voice for ~0.4 s, then drops to
  `vad_prob` ~0.3, so the brain fires once at the onset where the sim keeps firing (2.5-3x the detections).
  The pad now notes this in the record of every shout above 400 Hz.
- The sim's VAD proxy passes almost everything voiced (even -50 dB); level, not VAD, decides there. On the
  brain, earshot is level-dependent: at -40 dBFS (about 30 dB above the bed) `vad_prob` hovers at 0.5.
- -50 and -40 dBFS never reach the 30 dB margin on either side. GROWL fails both (centroid ~650 Hz < 900 Hz
  and the period doubling makes the pitch tracker read a sub-harmonic), 11-13 % hits. 100-150 Hz fail the
  150 Hz `shout_f0_min_hz` on both sides.
- Music bleed (track 01, looped under the grid at -45 / -35 / -25 dBFS RMS): agreement 97 / 99 / 100 %, hits
  23 / 11 / 3 % (the music raises the floor; the core region still agrees 72/72 with identical counts).

**Generator change** (`simulator/web/js/shout_voice.js`): 2.5 % vibrato, a slow pitch wander, a 6 %/s sag
while held and ~1 dB amplitude shimmer. On the same grid it doubles the brain's detections at 450 Hz (30 -> 63)
and raises them at 600 Hz (47 -> 67) with no change at 200-300 Hz; the sustained level stays within 1 dB.
earshot still decays on high steady tones, so the remaining gap is the sim's VAD proxy, not the voice.

## 2. Voice bank (42 clips, `sounds/voice-bank/`)

15 shouts/screams (male, high-pitched, group), 12 speech (words, conversation, oratory, humming), 7 crowds,
8 applause/cheer clips, every clip normalised to -20 dBFS RMS, played at gains -40..0 dB (clip level about
gain - 20 dBFS; the bed's band floor is about -70, so gain -20 = shout margin boundary).

Clips with at least one detection (number of detections):

| gain | side | shout (15) | speech (12) | crowd (7) | cheer (8) |
| --- | --- | --- | --- | --- | --- |
| -30 dB | brain | 0 | 0 | 0 | 0 |
| -20 dB | brain | 2 (2) | 1 (1) | 0 | 2 (4) |
| -20 dB | sim | 6 (7) | 1 (1) | 0 | 3 (6) |
| -10 dB | brain | 4 (25) | 6 (33) | 4 (13) | 6 (37) |
| -10 dB | sim | 11 (63) | 6 (33) | 5 (63) | 7 (110) |
| 0 dB | brain | 6 (36) | 6 (52) | 2 (3) | 5 (18) |
| 0 dB | sim | 12 (83) | 6 (53) | 5 (78) | 8 (152) |

(`shout-replay`'s own summary at gain 0: 5/15 shout cues hit, 88 false positives; with adaptive on 5/15, 72.)

- **earshot rejects most real screams too**, not only the synth: Wilhelm scream, "ahhh", the high alligator
  scream and the WAPP scream score `vad_prob` > 0.5 on 1-21 % of their frames, so they are never detected at
  any gain. Shouts with speech in them pass: "can you hear me now" (VAD 90 %, 12 detections), the
  "jin jiyan azadi" chant, "NOW screaming" (VAD 87 %).
- **earshot rejects applause, laughter and dense crowds** (VAD 1-13 %), where the sim's proxy passes them
  (VAD 80-94 %) and fires 20-25 times per clip. For crowd/cheer false positives, trust the brain, not the sim.
- **Speech at the same level as a shout is detected like a shout** on both sides (oratory, conversation,
  humming: 5-14 detections per clip at gain 0, identical counts). The spectral checks do not separate loud
  speech from shouts; only the 30 dB margin does, i.e. real shouts must be ~20 dB louder than talking at the mic.
- Where both sides hear voice (speech classes), brain and sim agree on every clip at every gain.

## 3. Is the Shout pad trustworthy for tuning?

- Yes for the synth at 200-350 Hz (AH, HA, EE) and for level, margin, duration and fill/drain tuning: same
  verdicts and the same number of detections as the brain.
- No above ~400 Hz (sim overstates repeats), for GROWL (fails both: tells you nothing), and for any VAD-related
  question with recordings: the sim's VAD proxy passes screams, applause and crowds that earshot rejects.
- The sim's built-in default tunables (`js/config.js`: margin 15, sensitivity 1, score 8, min 0.2 s) are not
  the brain's (config.yaml / `Config::default`: 30, 0.4, 12, 0.12). With the sim defaults the JS port fired
  2.3x as often on the grid (1 703 vs 754 detections for the same audio). Load the brain's
  values before tuning in the sim (Game tuning) or the bar fills too fast.

## 4. Still needs a real voice / the installation mic

- Whether real players' shouts pass earshot: recorded screams mostly do not (above). tune1 (35/35 station-mic
  shouts hit) says "HEY"-type shouts do; screams and wordless yells are the risk. Next step after the freeze:
  a few real screams on the installation mic with `shout-replay --features-csv`, and consider letting very
  loud frames through the VAD gate.
- Absolute levels: the bank is level-normalised and the bed is synthetic, so dB above floor, the margin and
  `adaptive_ref_db` must be measured with the installation mic, gain and room.
- Speaker-to-mic path: in brain mode (`?brain`) the pad's recordings play through the speakers and the real
  brain hears them with its own mic; at low volume this checks the room/speaker path without shouting.
