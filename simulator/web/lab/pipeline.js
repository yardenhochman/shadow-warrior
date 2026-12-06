// The bridge's strip pipeline in JS (simulator/live/bridge.py Wled.dither), so the lab's preview looks like the real strip:
// screen byte -> LED duty (brightness 0.7, gamma 2.2) -> WLED bus brightness (37 at home: 256/38 = 6.7 output bytes per duty
// level) -> dither per channel -> LIT_FLOOR (an LED lit on the page keeps one level). The dither is the bridge's default since
// 6.12, `spatial` (Wled._dither_spatial: one fixed golden-ratio threshold per channel, no shimmer); `temporal` (Wled.dither,
// first-order sigma-delta over frames) stays for `--dither temporal`. Keep it in step with bridge.py: the lab's wire test
// compares the two.
export const LIT_FLOOR = 24;
export const SPATIAL_SNAP = 0.1; // bridge.py SPATIAL_SNAP: within this of a whole duty level, that level on every LED

export class StripPipe {
  constructor({ brightness = 0.7, gamma = 2.2, bri = 37, mode = 'spatial' } = {}) { this.set({ brightness, gamma, bri, mode }); }

  set({ brightness = this.brightness, gamma = this.gamma, bri = this.bri, mode = this.mode }) {
    this.brightness = brightness; this.gamma = gamma; this.bri = bri; this.mode = mode;
    this.duty = Array.from({ length: 256 }, (_, i) => 255 * brightness * (i / 255) ** gamma);
    this.step = 256 / (bri + 1);
    this.maxLevel = this.duty[255] / this.step; // duty levels at screen byte 255 (26.5 at bus 37)
    this.err = null;
  }

  /** Screen frame (Uint8Array RGB) -> the bytes the bridge puts on the wire (one pass of Wled.dither / _dither_spatial). */
  dither(rgb) {
    const { step, duty } = this, n = rgb.length, spatial = this.mode === 'spatial';
    if (!this.err || this.err.length !== n) this.err = Float64Array.from({ length: n }, (_, i) => (i * 0.6180339887) % 1);
    const err = this.err, out = new Uint8Array(n), one = Math.min(255, Math.ceil(step));
    for (let p = 0; p + 2 < n; p += 3) {
      let lit = false;
      for (let i = p; i < p + 3; i++) {
        const u = duty[rgb[i]] / step;
        let lv;
        if (u < 1) lv = Math.round(u);
        else if (spatial) lv = Math.abs(u - Math.round(u)) < SPATIAL_SNAP ? Math.round(u) : Math.floor(u + err[i]); // err = Wled.theta
        else { const a = err[i] + u; lv = Math.floor(a); err[i] = a - lv; }
        lit = lit || lv > 0;
        out[i] = Math.min(255, Math.ceil(lv * step));
      }
      if (!lit) {
        const m = Math.max(rgb[p], rgb[p + 1], rgb[p + 2]);
        if (m >= LIT_FLOOR) for (let i = p; i < p + 3; i++) if (2 * rgb[i] >= m) out[i] = one;
      }
    }
    return out;
  }

  /** Wire bytes -> duty level per channel (what WLED puts on the LED: (b * (bri + 1)) >> 8). */
  levels(wire) { const b1 = this.bri + 1; return Uint8Array.from(wire, (b) => (b * b1) >> 8); }

  /**
   * Wire bytes -> a screen colour that looks like the LED: linear light (duty level / the level at full) back through a
   * display gamma, so a strip at bus 37 shows its few steps and its dither noise. `gain` brightens the whole preview.
   */
  display(wire, out = new Uint8ClampedArray(wire.length), gain = 1) {
    const b1 = this.bri + 1, top = Math.max(1, this.maxLevel);
    for (let i = 0; i < wire.length; i++) {
      const lv = (wire[i] * b1) >> 8;
      out[i] = lv ? Math.round(255 * Math.min(1, (gain * lv / top) ** (1 / 2.2))) : 0;
    }
    return out;
  }

  /**
   * A colour 0..1 per channel that the dither keeps steady: each channel moved to the screen value whose duty is closest to a
   * whole number of levels (no +-1 level noise between neighbouring LEDs), channels under half a level dropped to 0. For
   * effects that must read as one solid line on the real strip (the rise, the SHOUT fill).
   */
  snap(c) {
    return c.map((v) => {
      const b = Math.round(Math.min(1, Math.max(0, v)) * 255);
      const u = this.duty[b] / this.step;
      const lv = Math.round(u);
      if (lv <= 0) return 0;
      let best = b, bestE = Infinity;
      for (let x = Math.max(1, b - 24); x <= Math.min(255, b + 24); x++) {
        const e = this.duty[x] / this.step - lv;
        if (Math.abs(e) < bestE) { bestE = Math.abs(e); best = x; } // both sides: the spatial dither snaps |e| < SPATIAL_SNAP
      }
      return best / 255;
    });
  }
}

/** Float RGB 0..1 (n LEDs) -> screen bytes. */
export function toBytes(f, out = new Uint8Array(f.length)) {
  for (let i = 0; i < f.length; i++) out[i] = Math.round(Math.min(1, Math.max(0, f[i])) * 255);
  return out;
}
