// Synthetic shout voice. Pure sample generator: no WebAudio, no DOM, so node tests and the browser
// (shout-voice-worklet.js) run the very same code.
//
// Source: Rosenberg glottal pulse (differentiated = flow derivative) at f0 with vibrato + jitter,
// plus breath noise, through three cascaded formant resonators (vowel), with attack/release
// envelope and an onset/release pitch contour (a yell starts a little flat and falls at the end).
// Natural movement (2026-12-04, brain-rs/docs/VOICE_BANK.md): 2.5 % vibrato, a slow pitch wander (~4 %),
// a sag of 6 %/s while held (up to 1.5 s) and amplitude shimmer (~1 dB). A perfectly steady tone above
// ~400 Hz makes the brain's neural VAD (earshot) stop calling it voice after ~0.4 s; this movement keeps
// high-pitched pad shouts closer to what the brain accepts.
// Output level: while sustained, the RMS of the signal is `db` dBFS (before the tanh safety limiter).

export const TONES = {
  // f: formants (Hz), bw: bandwidths, tn: glottal closing time (smaller = brighter), pre: pre-emphasis,
  // breath: steady breath noise, onset: extra breath burst at the start (HA), growl: 0..1 roughness
  AH: { label: 'AH', f: [800, 1250, 2800], bw: [110, 120, 190], tn: 0.12, pre: 0.97, breath: 0.1, onset: 0.0, growl: 0 },
  HA: { label: 'HA', f: [750, 1200, 2700], bw: [130, 140, 200], tn: 0.14, pre: 0.97, breath: 0.12, onset: 0.9, growl: 0 },
  EE: { label: 'EE', f: [330, 2200, 3000], bw: [90, 150, 220], tn: 0.12, pre: 0.99, breath: 0.1, onset: 0.0, growl: 0 },
  GROWL: { label: 'GROWL', f: [650, 1100, 2400], bw: [140, 160, 240], tn: 0.18, pre: 0.9, breath: 0.3, onset: 0.2, growl: 1 },
};
export const TONE_IDS = Object.keys(TONES);

const TWO_PI = 2 * Math.PI;
const clamp = (x, a, b) => Math.min(Math.max(x, a), b);

class Resonator {
  constructor() { this.a1 = 0; this.a2 = 0; this.g = 1; this.y1 = 0; this.y2 = 0; }
  tune(fs, f, bw) {
    const r = Math.exp(-Math.PI * bw / fs);
    this.a1 = 2 * r * Math.cos(TWO_PI * f / fs); this.a2 = -r * r; this.g = 1 - this.a1 - this.a2; // unity gain at DC
  }
  process(x) { const y = this.g * x + this.a1 * this.y1 + this.a2 * this.y2; this.y2 = this.y1; this.y1 = y; return y; }
}

/** Deterministic white noise in -1..1 (xorshift32) so offline renders are reproducible. */
export class Noise {
  constructor(seed = 1) { this.s = (seed >>> 0) || 1; }
  next() { let s = this.s; s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; this.s = s; return s / 2147483648 - 1; }
}

export class ShoutVoice {
  constructor(sampleRate, seed = 7) {
    this.fs = sampleRate;
    this.noise = new Noise(seed);
    this.res = [new Resonator(), new Resonator(), new Resonator()];
    this.params = { gate: false, f0: 300, db: -30, tone: 'AH' };
    this.f0Cur = 300; this.dbCur = -30; this.env = 0; this.tOn = 0;
    this.phase = 0; this.gPrev = 0; this.vibPhase = 0; this.drift = 0; this.alt = 0; this.growlPhase = 0;
    this.xPrev = 0; this.powEma = 1; this.tick = 0; this.wander = 0; this.shim = 0;
    this.warm();
  }

  set(p) { Object.assign(this.params, p); }

  /** Run 0.25 s with the gate forced open so the level normaliser starts converged (output discarded). */
  warm() {
    const keep = { ...this.params };
    const n = Math.round(this.fs * 0.25);
    this.forceOn = true; for (let i = 0; i < n; i++) this.sample(); this.forceOn = false;
    this.env = 0; this.tOn = 0; this.f0Cur = keep.f0; this.dbCur = keep.db; this.gPrev = 0;
  }

  /** Fill `out` with `n` samples (default all). */
  render(out, n = out.length) { for (let i = 0; i < n; i++) out[i] = this.sample(); return out; }

  sample() {
    const { fs } = this;
    const P = this.params, tone = TONES[P.tone] || TONES.AH;
    const gate = this.forceOn || P.gate;
    // envelope: ~12 ms attack, ~140 ms release
    const target = gate ? 1 : 0;
    const k = target > this.env ? 1 / (0.012 * fs) : 1 / (0.14 * fs);
    this.env += (target - this.env) * Math.min(k * 2.2, 1);
    if (gate) this.tOn += 1 / fs; else if (this.env < 1e-3) this.tOn = 0;
    // smooth f0 (25 ms) and level (20 ms)
    this.f0Cur += (P.f0 - this.f0Cur) * (1 / (0.025 * fs));
    this.dbCur += (P.db - this.dbCur) * (1 / (0.02 * fs));
    // pitch: onset flat/release fall contour, vibrato 5.5 Hz, jitter (random walk)
    this.vibPhase += TWO_PI * 5.5 / fs;
    this.drift += (this.noise.next() * 0.0008 - this.drift * 0.002);
    this.wander += this.noise.next() * 0.0008 - this.wander / (0.3 * fs);  // slow pitch wander, ~4 % sd
    this.shim += this.noise.next() * 0.006 - this.shim / (0.08 * fs);      // amplitude shimmer, ~0.15 neper (~1.3 dB) sd
    const rough = tone.growl;
    let f0 = this.f0Cur * (1 - 0.09 * (1 - this.env)) * (1 + 0.025 * Math.sin(this.vibPhase) + this.drift * (1 + 6 * rough) + this.wander)
      * (1 - 0.06 * Math.min(this.tOn, 1.5));
    f0 = clamp(f0, 40, 1500);
    // formants follow the pitch upwards (screams open the jaw); retune every 48 samples
    if (this.tick++ % 48 === 0) {
      for (let i = 0; i < 3; i++) {
        let fr = tone.f[i];
        if (i === 0) fr = Math.max(fr, f0 * 1.25);
        this.res[i].tune(fs, Math.min(fr, fs * 0.42), tone.bw[i]);
      }
    }
    // glottal flow derivative
    const dph = f0 / fs;
    const prevPhase = this.phase;
    this.phase += dph;
    if (this.phase >= 1) { this.phase -= 1; this.alt ^= 1; }
    const p = this.phase, tp = 0.4, tn = tone.tn;
    let g = 0;
    if (p < tp) g = 0.5 * (1 - Math.cos(Math.PI * p / tp));
    else if (p < tp + tn) g = Math.cos(Math.PI * (p - tp) / (2 * tn));
    let dg = (g - this.gPrev) / dph;
    if (prevPhase > this.phase) dg = 0; // wrap: avoid a spurious jump
    this.gPrev = g;
    if (rough) { // growl: every other cycle weaker, 70 Hz amplitude wobble
      this.growlPhase += TWO_PI * 70 / fs;
      dg *= (this.alt ? 0.55 : 1) * (1 - 0.45 * (0.5 + 0.5 * Math.sin(this.growlPhase)));
    }
    const breath = tone.breath + tone.onset * Math.exp(-this.tOn / 0.09);
    let x = dg + breath * 6 * this.noise.next();
    // pre-emphasis (treble): y = x - pre * x[n-1]
    const xe = x - tone.pre * this.xPrev; this.xPrev = x;
    let y = xe;
    for (const r of this.res) y = r.process(y);
    // level normaliser: running power -> unit RMS (always runs, so the level does not pump)
    this.powEma += (y * y - this.powEma) * (1 / (0.04 * fs));
    const norm = 1 / Math.sqrt(Math.max(this.powEma, 1e-12));
    const lin = Math.pow(10, this.dbCur / 20);
    return Math.tanh(y * norm * lin * this.env * Math.exp(this.shim - 0.023)); // -0.023 = sd^2: unbiased power
  }
}

/** Faint steady background for the detector path (a quiet room), -62 dBFS RMS full band. */
export const BED_DB = -62;
export class Bed {
  constructor(seed = 3) { this.n = new Noise(seed); this.gain = Math.pow(10, BED_DB / 20) * Math.sqrt(3); }
  render(out, n = out.length) { for (let i = 0; i < n; i++) out[i] = this.n.next() * this.gain; return out; }
}
