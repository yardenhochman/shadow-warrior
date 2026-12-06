// Small helpers shared by the lab's proto effects (effects/*.js). Ports of brain-rs/led/src/presets/rig.rs and friends.
/** HSV (degrees, 0..1, 0..1) -> RGB 0..1 (rig.rs hsv). */
export function hsv(h, s, v) {
  h = ((h % 360) + 360) % 360;
  const f = (n) => { const k = (n + h / 60) % 6; return v - v * s * Math.max(0, Math.min(k, 4 - k, 1)); };
  return [f(5), f(3), f(1)];
}
export const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
export const smooth = (x) => { x = clamp(x, 0, 1); return x * x * (3 - 2 * x); };
export const mix3 = (a, b, m) => [a[0] + (b[0] - a[0]) * m, a[1] + (b[1] - a[1]) * m, a[2] + (b[2] - a[2]) * m];

/** The scenes (presets) and their colours. `shout`: the SHOUT tank colour (shoutfill-rust presets::shout_colour);
 *  `accent`: the preset's first accent hue, the FIGHT rise colour hsv(h, 0.85, 1) (scenes.rs FightScene::new). */
export const SCENES = {
  inferno: { label: 'Inferno', shout: [1, 0.42, 0], accent: 6 },
  storm: { label: 'Storm', shout: [0.12, 0.30, 1], accent: 48 },
  neon_dojo: { label: 'Neon dojo', shout: [1, 0.08, 0.62], accent: 300 },
  ice_ghost: { label: 'Ice ghost', shout: [0.5, 0.68, 1], accent: 212 },
  retro_arcade: { label: 'Retro arcade', shout: [0.25, 1, 0.08], accent: 0 },
  classic: { label: 'Classic', shout: [1, 0.22, 0], accent: null },
};
/** The FIGHT rise / base colour of a scene (classic: the amber [1, .55, .08]). */
export const riseColour = (scene) => { const sc = SCENES[scene]; if (sc?.rise) return sc.rise; /* the lab's colour override */ const a = sc?.accent; return a == null ? [1, 0.55, 0.08] : hsv(a, 0.85, 1); };
/** 0 = the column nearest the bag, 1 = the furthest (brain-rs/led layout.rs ColumnLayout: |c - (N-1)/2| / ((N-1)/2); 5 columns: 1, .5, 0, .5, 1). */
export const bagDistance = (col, cols) => { const half = (Math.max(1, cols) - 1) / 2; return half > 0 ? Math.min(1, Math.abs(col - half) / half) : 0; };

/** Set LED i of `out` (Float32Array RGB) to colour c (adds when `add`). */
export function put(out, i, c, k = 1, add = false) {
  const o = i * 3;
  if (add) { out[o] += c[0] * k; out[o + 1] += c[1] * k; out[o + 2] += c[2] * k; } else { out[o] = c[0] * k; out[o + 1] = c[1] * k; out[o + 2] = c[2] * k; }
}
export function fill(out, c, k = 1) { for (let i = 0; i < out.length / 3; i++) put(out, i, c, k); }

/** fight_fx.rs timing of the base punch: climb seconds, top height (share of the strip), flash seconds. */
export const riseUpSec = (k) => 0.30 - 0.14 * k;
export const riseHeight = (k) => 0.15 + 0.80 * k;
