// FIGHT base / beat dance between punches. Seed = the live dance itself: js/beatlayer.js (the engine's BeatLayer, style from
// the engine's beat_dance / beat_flash_mix / beat_smooth / hat_sparkle tunables) on a dark frame, as the strip shows it with
// the preset's fight look off (Controls light.fightlook off), on a real song's beat grid (music/beats.json). One column of the
// strip; the engine shows the brightest of its five columns, so the current side can look busier. To prototype a new dance,
// replace render() with your own code (inputs.beat: {t, grid}, inputs.punches).
import { BeatLayer, beatStyle, BEAT_STYLE } from '../../js/beatlayer.js';
import { riseColour } from '../fxlib.js';

export const meta = { title: 'FIGHT ריקוד ביט', note: 'beatlayer.js on one column (engine: max over 5).' };
export const params = [
  { key: 'mode', label: 'beat_dance (0..6)', min: 0, max: 6, step: 1, def: 2 },
  { key: 'mix', label: 'beat_flash_mix', min: 0, max: 1, step: 0.05, def: 0.5 },
  { key: 'smoothness', label: 'beat_smooth', min: 0, max: 1, step: 0.05, def: 0.5 },
  { key: 'gain', label: 'Gain', min: 0, max: 2, step: 0.05, def: 1 },
];

export function render(t, inp, out) {
  const p = inp.p, s = inp.state, n = inp.n;
  const key = `${p.mode}|${p.mix}|${p.smoothness}`;
  if (!s.beat) { s.beat = new BeatLayer(); s.seen = -1; }
  if (s.key !== key) {
    s.key = key;
    s.beat.s = { ...beatStyle(['', '', 'stronger', 'subtler', 'flash', 'mix', 'smooth'][p.mode] || ''), mixFlash: p.mix, smoothness: p.smoothness, danceHat: BEAT_STYLE.danceHat, fallback: riseColour(inp.scene) };
  }
  if (s.grid !== inp.beat?.grid) { s.grid = inp.beat?.grid; s.beat.setTrack(s.grid || null); }
  for (const pu of inp.punches) if (pu.id > s.seen) { s.seen = pu.id; s.beat.punch(pu.power); }
  s.beat.punchReach = true;
  const col = new Float32Array(n * 3);
  s.beat.apply([col], n, inp.beat?.t ?? t, Math.min(0.25, Math.max(0, inp.dt)));
  for (let i = 0; i < out.length; i++) out[i] += col[i] * p.gain;
}
