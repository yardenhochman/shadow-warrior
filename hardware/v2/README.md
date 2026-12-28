# Hardware v2

Design and decisions: [`docs/superpowers/specs/2026-12-27-hardware-v2-boards-design.md`](../../docs/superpowers/specs/2026-12-27-hardware-v2-boards-design.md).

| Script | Makes (in `out/`) |
|---|---|
| `station.py` | station schematic, perfboard drawing, build sheet `station-build.md` |
| `led_controller.py` | LED controller schematic, power wiring, perfboard drawing, build sheet `led-build.md` |
| `bom.py` | shopping list `bom.md` and merged `bom.csv` (`just bom --stations N --premade N --leds N`) |
| `boxes.py` | printable STLs and drawings of both boxes |

`just check` regenerates and validates everything, `just view` opens the drawings. Edit the scripts, never `out/`.
Nothing here has been built or printed yet: measure the parts marked MEASURE in `boxes.py` first.

LED controllers are pre-made Gledopto GL-C-616WL units (5 ordered 2026-12-28). The WT32-ETH01 board and box here are the fallback.
