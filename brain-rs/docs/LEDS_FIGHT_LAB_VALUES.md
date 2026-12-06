# FIGHT punch look from the lab (Yarden 6.12)

Section for `LEDS.md` (kept here because `LEDS.md` carried the sound-fix thread's uncommitted changes when this landed; fold it into
"FIGHT" there). The code defaults of the FIGHT punch are Yarden's saved LED lab values, so the game at its defaults renders what the
lab's side B shows at his values. Check: `simulator/web/test/fight_lab_parity.mjs` (byte-identical frames, tolerance 1/255) and the led
`stage_tests` (`the_default_*`).

| What | Where | Default (6.12) | Before |
|------|-------|----------------|--------|
| flash colour | `FightFxStyle::flash_color` | `[1, 1, 1]` | `[1, .92, .78]` |
| flash brightness at power 0 | `amp0` | 1 (flash `amp0 + (1-amp0) k`) | .85 |
| strong colour | `strong_color` | cyan `[0, .898, 1]` (echoes, medium-punch tint) | magenta |
| strong impact flash toward white | `strong_white` | 1 (pure white) | .85 |
| strong echo first level | `strong_amp` | .6 (+ .4 k) | .85 (+ .15 k) |
| echo gap / decay | `echo_gap`, `echo_decay` | .2 s, .62 | .11 s, .55 |
| medium-punch colour mix | `festive_exp` | 4 | 1.5 |
| rise look | `rise_look` (`RiseLook`) | `Lab`: one solid snapped run drawn over the frame | `Game`: soft column, added |
| run brightness | `rise_level`, `rise_by_power`, `rise_start_at` | 1, .5, .3 | n/a |
| snap to strip duty levels | `rise_snap` | `StripLevels::HOME` (brightness .7, gamma 2.2, bus 37) | n/a |
| strong class on the rise (colour, sparks) | `rise_strong` | off | on |
| extra effects | `fight_table::FightTable` | heat ring, power 75..100, any dance fill | tier 1 (about 4 s of hard punching), then tiers 2/3 |
| `energy_top_cost` | `ArenaConfig`, `config.yaml`, `config.js` | 7.5 | 3 |

* **Config.** `led.punch_fx` (JSON object, the names in the first column of `PUNCH_PARAMS`) and `led.fight_fx` (the lab's `maxExtra`
  and `x_<effect>_<field>` keys: `on pFrom pTo fFrom fTo every gain colMode`; effects `heat ko pix fire ltn thu hail gust rum`).
  Both ride in `SceneStyle` (`punch_fx`, `fight_fx`: `(key, number)` pairs applied by `ArenaScene::new`); unknown keys are logged by the
  brain (`wled_manager::look_pairs`) and skipped. The wasm renderer exposes the same through `set_punch_param`, `set_fight_table`,
  `reset_fight_table` (`led-wasm/src/punch_look.rs`).
* **Replace vs add.** `FightFx` is blended with `Blend::DimAdd`: an LED with alpha 1 (the lab's solid rise run, timing segment, sparks of
  the run layer) replaces the frame under it, alpha 0 adds light as before. The explosion and the timing cue are added over the run.
* **Effects table.** `ActivityMeter::punch(power)` asks the table (`FightTable::punch(power, full)`), `full` being the dance follower
  as the punch lands (`ActivityMeter::full`, linear). `led.meter_max_tier` 0 turns the meter and the table off; the tier still moves the
  palette at 2/3 (keep 1: the lab removed the theme). The heat ring takes the scene's base hue (`SCENE_BASE_HUE` 6, inferno, the FIGHT
  base preset) through `AccentCall::hue`; the other rows keep the game's own colours.
* **Snap and the station.** The run is snapped to the home strip's pipeline (PC bridge). The Pi station has no such pipeline wired:
  there `led.punch_fx: {rise_snap: 0}` keeps the plain colour.
* **Lab differences kept on purpose.** The lab's `punch.js` runs `tierfx` only after its flash takeover, so inside the lab's whole-punch
  tab the ring starts 130 ms later than in the game (the game's accent layer runs every frame and waits for the top of the rise);
  the parity test feeds `tierfx` every frame.
