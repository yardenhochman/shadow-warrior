// The punch flash: the instant impact flash, the whole strip in one colour for led.punch_flash_ms and nothing else (it takes
// the frame over). Seed = a port of brain-rs fight_fx.rs (FightFx: Flash hold, amp 0.85 + 0.15 k, strong = the strong colour
// lifted 0.85 toward white). Strong-punch echoes are left out (echo_fade_ms 120 draws them as a fading light, not a takeover).
import { clamp, mix3, fill } from '../fxlib.js';
import { mixPalette } from '../meter.js';

export const meta = { title: 'הבזק מכה', note: 'Port of the fight_fx.rs impact flash (no echoes).' };
export const params = [
  { key: 'ms', label: 'אורך ההבזק במילי-שניות (ms)', min: 20, max: 300, step: 5, def: 130,
    help: 'כמה זמן כל הפס מראה צבע אחד ושום דבר אחר ברגע המכה (punch_flash_ms במשחק: 130).' },
  { key: 'amp', label: 'בהירות במכה חלשה (amp)', min: 0, max: 1, step: 0.01, def: 0.85,
    help: 'בהירות ההבזק במכה הכי חלשה; במכה חזקה מאוד היא עולה ל-1.' },
  { key: 'strongWhite', label: 'כמה לבן בהבזק מכה חזקה (strongWhite)', min: 0, max: 1, step: 0.05, def: 0.85,
    help: 'במכה חזקה ההבזק הוא הצבע החזק מוסט ללבן: 0 = הצבע החזק עצמו, 1 = לבן מלא. 0.85 = כמעט לבן.' },
];
const FLASH = [1, 0.92, 0.78], STRONG = [1, 0.15, 0.85];

/** The flash colour now, or null (composite effects ask this to take the frame over). */
export function colour(t, inp) {
  const p = inp.p, last = inp.punches[inp.punches.length - 1];
  if (!last) return null;
  const a = t - last.t;
  if (a < 0 || a > p.ms / 1000) return null;
  const k = clamp(last.intensity / 100, 0, 1), amp = p.amp + (1 - p.amp) * k;
  const strong = mixPalette({ base: FLASH, strong: STRONG }, inp.meter?.palette ?? [0, 0]).strong; // the FIGHT meter's tier palette
  const c = last.strong ? mix3(strong, [1, 1, 1], p.strongWhite) : FLASH;
  return c.map((v) => Math.min(1, v * amp));
}

export function render(t, inp, out) { const c = colour(t, inp); if (c) fill(out, c); }
