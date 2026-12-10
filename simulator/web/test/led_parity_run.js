// Runs the LED input script (brain-rs/led/testdata/script.json) through the wasm renderer and
// returns one "mode preset hash" line per case: the same FNV-1a 32 hashes the brain's golden test
// (wled_manager::led_golden) and the led crate's parity test write to golden.txt. Plain ES module,
// no I/O: used by led_parity.mjs (node) and in headless Chromium (effects.mjs frame timing).

/** FNV-1a 32 over `bytes`, continuing from `h`. */
export function fnv(h, bytes) {
  for (let i = 0; i < bytes.length; i++) h = Math.imul(h ^ bytes[i], 0x01000193) >>> 0;
  return h;
}

/** Hash of every frame of `script` for one mode / preset; `timer()` (ms) adds render timings to `times`. */
export function runCase(wasm, script, mode, preset, times = null, timer = null, signatures = false) {
  const r = wasm.LedRenderer.with_look(script.columns, script.leds, mode, preset, false) /* golden.txt is the older SHOUT look */;
  r.set_punch_param('v2', 0); // golden.txt is the punch of before 8.12; Punch v2 is the default now
  r.set_fight_shout_red?.(0); // and FIGHT before the red shout bar (10.12, led.fight_shout_red 1 by default now)
  if (signatures) r.set_heavy_signatures(true);
  let h = 0x811c9dc5, next = 0;
  const ev = script.events;
  for (let f = 0; f < script.frames; f++) {
    for (; next < ev.length && ev[next].f === f; next++) {
      const e = ev[next];
      if (e.energy) r.energy(e.energy[0], e.energy[1]);
      else if (e.shout_level != null) r.shout_level(e.shout_level, 0);
      else if (e.shout != null) r.shout(e.shout);
      else r.punch(e.punch);
    }
    const t0 = timer?.();
    const frame = r.render(script.dt[f % script.dt.length]);
    if (times) times.push(timer() - t0);
    h = fnv(h, frame);
  }
  r.free();
  return h.toString(16).padStart(8, '0');
}

const parseGolden = (golden) => new Map(golden.trim().split('\n').map((l) => { const p = l.split(' '); return [p.slice(0, -1).join(' '), p.at(-1)]; }));

/** Every column-layout case of golden.txt: { line, want } with want parsed from `golden`. */
export function runAll(wasm, script, golden, times = null, timer = null) {
  const want = parseGolden(golden);
  const out = [];
  for (const mode of ['shout', 'fight']) {
    for (const preset of ['classic', ...wasm.preset_names()]) {
      const key = `${mode} ${preset}`;
      out.push({ key, got: runCase(wasm, script, mode, preset, times, timer), want: want.get(key) });
    }
  }
  return out;
}

/**
 * The heavy-signature cases of golden.txt (brain config `led.heavy_signatures` on): `sigScript`
 * (brain-rs/led/testdata/signatures.json) in the fight, classic and every preset.
 */
export function runSignatures(wasm, sigScript, golden) {
  const want = parseGolden(golden);
  return ['classic', ...wasm.preset_names()].map((preset) => {
    const key = `fight ${preset} heavy-signatures`;
    return { key, got: runCase(wasm, sigScript, 'fight', preset, null, null, true), want: want.get(key) };
  });
}
