# FIGHT punch flash: current estimate and the one question for Avishai

Written 2026-12-06 from the code and docs only. Nothing here was measured on a strip, and nothing was run on the rig.
Trigger: Yarden's tuned punch flash (commit e2b35d6, `brain-rs/docs/LEDS.md` "FIGHT punch look from the lab") is pure white at
full amplitude on every punch, about 1.8x the old warm weak-punch flash by the duty sum (about 1.2x against the old flash of a hard punch).

## What the repo says (facts)

| Fact | Value | Source |
|------|-------|--------|
| LED type | WS281x-class, 5 V (WLED bus type 22), per-LED estimate `ledma` 55 mA | `LEDS.md` (probe JSON), `clickup/2-power.md` (5 V supply per column) |
| LEDs per column | 180 (3 m, 60/m) | `config.yaml` wled section, `STATION_INSTALL.md` 3d |
| Columns at the station | 5 (one WLED controller + one 5 V supply each); the home test rig is 1 strip of 180 | `clickup/2-power.md`, `config.yaml` |
| Supply planned per column | "about 14 W at full white, supply 4 A at least" (at 5 V that is 2.8 A, far below the 9.9 A of raw full white) | `clickup/2-power.md` |
| WLED ABL (`maxpwr`) | 1000 mA on the one verified (home) controller; station value unknown. `GAME.md`, `LEDS.md`, `EVENT_CHECKLIST.md` and the e2e test now say the same (1000 mA home, station unknown); two comments in `brain-rs/led/src/cooldown.rs` (lines 33 and 171) still say "1800 mA", which no file in the repo sets: treat it as unverified (not edited: a comment change there changes the hash `just wasm-check` guards) | `LEDS.md` 107 and 185, test fixtures |
| Flash | whole strip, all columns together, pure white, amp 1 for every punch, 130 ms hold (`led.punch_flash_ms`), then the output envelope fades it out over `led.out_release_ms` 60 ms | `config.yaml`, `GAME.md` |
| Echoes (strong punch, power 75+; 3 echoes) | cyan [0,.9,1], whole strip (`echo_zone` 100), hold 65 ms + fade 120 ms, gap .2 s, each x .62 of the last | `config.yaml`, `LEDS.md` table |
| Lit at other times in FIGHT | beat dance (full-strip background at a full meter, `danceFightHi` .42 cap, ducked to 10 % during a punch), the solid rise run (scene colour, level .5..1, up to about 95 % of the strip, only after the flash), heat ring (power 75+, small) | `GAME.md`, `LEDS.md` |
| Brain to WLED | the brain streams raw bytes (no bridge, no brightness scale, no dither); FIGHT runs at the controller's master brightness, which STANDBY sets to `standby_brightness` 110 | `LEDS.md` 46-50, `config.yaml` |
| Home pipeline (PC bridge) | bridge brightness 0.7, gamma 2.2, WLED bus brightness 37/255: white reaches 0.7 x 37/255 = 0.102 of full duty | `bridge.py`, `LEDS.md` |

## Assumptions (not from the repo)

* A: WLED's own estimate: current = `ledma` x (sum of channel duty / 3) per LED, 55 mA at full white. Real WS2812B full white is 50 to 60 mA, so +-10 %.
* B: the station WLED's master brightness and "gamma correct brightness" are not recorded. Three cases are shown. Case 1 is the likeliest (master 110 from STANDBY, brightness gamma on, bus value (110/255)^2.8 x 255 = 24, so 0.094 of full). Case 2 has brightness gamma off (110/255 = 0.43). Case 3 has master 255.
* C: the old flash is [1,.92,.78] x (.85 + .15 k), k = punch strength; WLED colour gamma 1.8 (what `wled_set_gamma.py` sets), so the old weak flash has a channel sum of 1.87 of 3 (62 %), the old hard flash 2.50 (83 %), the new white flash 3.0 (100 %). At home (gamma 2.2) the sums are 1.7 and 3.0.
* D: all five columns flash at once (as coded) and carry the same load.
* E: a hard combo: a punch every 0.3 to 0.45 s. The flash is then lit about 130 + 30 ms of every interval, 35 to 55 % of the time. Echoes and the rise add roughly another 10 to 20 % of a flash on average; the dance background adds at most about 15 % of a flash (0.42^2.2 of its colour). These three are rough, not computed.

## Numbers

Current is per column unless stated; "limited" is what WLED's ABL would pass.

| Case | Flash peak, new (old weak / old hard) | Average in a hard combo, new | 5 columns, new peak | ABL 1000 mA: flash shows at | ABL 1800 mA: flash shows at |
|------|----------------------------------------|------------------------------|---------------------|------------------------------|------------------------------|
| Home strip, bridge pipeline (1 x 180) | 1.0 A (0.54 / 0.83 A) | 0.5 to 0.7 A | n/a | about 100 % (new 1.0 A is at the limit; with 60 mA/LED 1.1 A, 91 %) | 100 % |
| Station case 1 (master 110, gamma bri on) | 0.93 A (0.58 / 0.77 A) | 0.5 to 0.7 A | 4.6 A (23 W) | 100 % (just under the limit) | 100 % |
| Station case 2 (master 110, gamma bri off) | 4.3 A (2.7 / 3.6 A) | 2.3 to 3.0 A before limiting | 21 A raw | about 23 % of intended (visible dimming, old hard flash also limited to 28 %) | about 42 % |
| Station case 3 (master 255) | 9.9 A (6.2 / 8.2 A) | 5 to 7 A before limiting | 50 A raw | about 10 % | about 18 % |

What the limiter does: WLED scales the whole frame by `maxpwr / estimate` when the estimate is over. A flash frame is the whole strip, so the
flash itself is dimmed by that ratio, and so is anything lit in the same frame (rise, dance). It recovers on the next frame, so a flash that is
limited reads as a weaker flash, not as a flicker. With ABL 1000 the supply side is safe by construction: at most 1 A per column (5 W), 5 A for five
columns, well under the planned 4 A per column. The risk at ABL 1000 is brightness, not the PSU: only case 1 shows the flash at full strength,
and there it is on the limit (any extra lit LED, or 60 mA/LED, trims it by under 10 %, not visible). If the station ABL was raised to match the 4 A
supplies, the current numbers in cases 2 and 3 become real: up to 4 A per column on the flash frame, and the 14 W / 2.8 A per column budget in
`clickup/2-power.md` is exceeded by the flash in case 2 (4.3 A) even before the dance.

The change against the old flash (same case): 1.6x a weak punch, 1.2x a hard punch (colour gamma 1.8); 1.8x and 1.25x at home.
The "1.8x" of the reviewer holds for weak punches only. The old "near 1 A" estimate in `GAME.md` does not match the arithmetic here
(0.54 A for the old weak flash at home); it is stale and was not measured.

## Open before the event (decisions for Yarden, nothing changed)

* If Avishai's answer shows the supplies or fuse are tight, the switch to add is a flash level cap (new `led` key, default 1 = today's look). Not built; no value changes without his word.
* Measuring is the real answer: `/json/info` `leds.pwr` on the controller during a combo (the e2e test already notes the limiter is not covered).

## The one question for Avishai

**עברית:** אבישי, לכל עמוד (180 לדים, ספק 5V): איזה זרם רציף ואיזה זרם שיא (כמה מאות מילי-שניות) הספק, ההזנה והנתיך תומכים בו, ומהו ערך "Maximum current" (ABL) שמוגדר בבקר ה-WLED של התחנה? הפלאש הלבן החדש יכול למשוך עד כ-1 A לעמוד אם ה-ABL הוא 1000 mA, ועד 4 A לעמוד אם הוא מורחב לספק.

**English:** Avishai, per column (180 LEDs, 5 V supply): what continuous current and what peak current (a few hundred ms) do the PSU, injection and fuse support, and what "Maximum current" (ABL) value is set in the station's WLED controller? The new white flash draws about 1 A per column if the ABL is 1000 mA, and up to about 4 A per column if the ABL was raised to match the supply.
