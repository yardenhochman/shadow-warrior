// Live ambience under the game (Yarden 20.11):
//  - IDLE: the sound lab's "Dojo night wind" as a long seamless loop (still night: soft wind, crickets).
//  - COOLDOWN (Yarden 5.12): the same wind comes back in slowly (COOL_IN_SEC) while the fight music fades out, so the
//    empty-arena ambience is there by the end of the cooldown even when a present player goes straight on to WARMING.
//  - Fight about to time out (FIGHT, nobody punching): a steady heartbeat that starts at 50 % when the remaining
//    inactivity time drops below `warnSec` and fades to silence by the moment the fight ends (Yarden 4.12).
//    Any punch resets the timer and so stops it. Sim only: the brain has no heartbeat cue.
//  - Someone present (WARMING): a heartbeat that starts barely audible and slow, and grows louder
//    and faster as the shout meter fills. Behind its own switch (`warmOn`, default off).
// Everything fades in/out with the state (music takes over in FIGHT).
import { dojoWind } from '../sound-lab/js/ambience.js';

export const WARN_START_LEVEL = 0.5, WARN_BPM = 60;
/** Heartbeat level before the fight times out: 0 while active (or no data), 0.5 when `left` first drops below
 *  `window`, falling linearly to 0 at `left` = 0. */
export function warnLevel(left, window) {
  if (!(window > 0) || !Number.isFinite(left) || left >= window) return 0;
  return WARN_START_LEVEL * Math.max(0, left) / window;
}

const LOOP_SEC = 60, XFADE_SEC = 4, WIND_LEVEL = 0.55, FADE = 1.5, COOL_IN_SEC = 8; // COOL_IN_SEC: the wind's slow way back in COOLDOWN (default of `coolInSec`, the wind_return_sec tunable)

/** Render the wind once and make it loop seamlessly (the tail is crossfaded into the head). */
async function renderWindLoop(sampleRate) {
  const pre = 2, total = pre + LOOP_SEC + XFADE_SEC + 2;
  const oc = new OfflineAudioContext(1, Math.ceil(total * sampleRate), sampleRate);
  dojoWind(oc, oc.destination, 0, total, 0.12, 0.18, 11);
  const x = (await oc.startRendering()).getChannelData(0);
  const n = Math.round(LOOP_SEC * sampleRate), xf = Math.round(XFADE_SEC * sampleRate), s0 = Math.round(pre * sampleRate);
  const out = new AudioBuffer({ length: n, sampleRate, numberOfChannels: 1 }), y = out.getChannelData(0);
  for (let i = 0; i < n; i++) y[i] = x[s0 + i];
  for (let i = 0; i < xf; i++) { const a = i / xf; y[i] = Math.sqrt(a) * x[s0 + i] + Math.sqrt(1 - a) * x[s0 + n + i]; }
  return out;
}

export class LiveAmbience {
  constructor(sfx) { this.sfx = sfx; this.wind = null; this.windGain = null; this.loading = false; this.beatBus = null; this.nextBeat = 0; this.strength = 1; this.windUntil = 0;
    this.warmOn = false; this.warnOn = true; this.warnSec = 5; this.coolInSec = COOL_IN_SEC; this.strengthWarm = 1; this.warmBus = null; } // warmOn / warnOn: the two heartbeat switches (Controls), each with its own mixer channel and strength

  setup() {
    const c = this.sfx.ctx;
    if (this.beatBus || !c) return;
    this.windGain = c.createGain(); this.windGain.gain.value = 0.0001; this.windGain.connect(this.sfx.bus('wind'));
    // heartbeat bus: warm saturation + lowpass, so the thump carries on small speakers too (Yarden 20.11: louder, more pronounced)
    const lp = c.createBiquadFilter(); lp.type = 'lowpass'; lp.frequency.value = 600;
    const sat = c.createWaveShaper(), n = 1024, cv = new Float32Array(n); for (let i = 0; i < n; i++) { const x = (i / (n - 1)) * 2 - 1; cv[i] = Math.tanh(2.5 * x) / Math.tanh(2.5); } sat.curve = cv;
    const out = c.createGain(); out.gain.value = 0.45; // balanced 20.11 (0.8 was too strong): full meter peaks ~0.5
    // one tone chain, two mixer channels: 'heart' (timeout heartbeat) and 'heartwarm' (warm-up heartbeat), each with its own volume
    const sat2 = c.createWaveShaper(); sat2.curve = cv; const lp2 = c.createBiquadFilter(); lp2.type = 'lowpass'; lp2.frequency.value = 600; const out2 = c.createGain(); out2.gain.value = 0.45;
    this.warmBus = c.createGain(); this.warmBus.connect(sat2).connect(lp2).connect(out2).connect(this.sfx.bus('heartwarm', true));
    this.beatBus = c.createGain(); this.beatBus.connect(sat).connect(lp).connect(out).connect(this.sfx.bus('heart', true)); // mixer channel, past the master
    this.loading = true;
    renderWindLoop(c.sampleRate).then((buf) => {
      const src = c.createBufferSource(); src.buffer = buf; src.loop = true; src.connect(this.windGain); src.start(); this.wind = src;
    }).catch(() => {}).finally(() => { this.loading = false; });
  }

  /** Called every frame with the arena state and the shout meter (0..1). */
  update(state, energyPct, inactivityLeft = null) {
    const c = this.sfx.ctx;
    if (!c || c.state !== 'running') return;
    this.setup();
    const on = this.sfx.enabled && !this.sfx.stopped, t = c.currentTime; // Stop installation: no wind, no heartbeat
    // wind: while nobody is there (SUSPENDED = presence false, IDLE = present-less standby) and back in during COOLDOWN; off from WARMING on
    const wantWind = on && (state === 'IDLE' || state === 'SUSPENDED' || state === 'COOLDOWN' || t < this.windUntil) ? WIND_LEVEL : 0.0001; // windUntil: the Controls ▶ preview
    if (this.windTarget !== wantWind) {
      this.windTarget = wantWind; const g = this.windGain.gain; g.cancelScheduledValues(t); g.setValueAtTime(Math.max(g.value, 0.0001), t);
      g.exponentialRampToValueAtTime(wantWind, t + (state === 'COOLDOWN' && wantWind > 0.001 ? Math.max(0.1, this.coolInSec || COOL_IN_SEC) : FADE));
      console.log(`[ambience] wind ${wantWind > 0.001 ? 'in' : 'out'} (${state})`);
    }
    // heartbeat: someone is here and the meter is filling
    const warming = state === 'WARMING' && this.warmOn && this.sfx.isOn('heartwarm'), warn = state === 'FIGHT' && this.warnOn && this.sfx.isOn('heart') ? warnLevel(inactivityLeft, this.warnSec) : 0;
    if (!on || !(warming || warn > 0)) { this.nextBeat = 0; return; }
    const e = Math.max(0, Math.min(1, energyPct || 0));
    if (this.nextBeat < t) this.nextBeat = t + 0.05;
    if (this.nextBeat - t > 0.12) return; // schedule just ahead, so speed/volume follow the meter / the countdown
    const bpm = warming ? 58 + 92 * e : WARN_BPM, gap = 60 / bpm, level = warming ? 0.14 + 0.86 * e ** 1.3 : warn;
    this.beat(this.nextBeat, level, gap, warming);
    this.nextBeat += gap;
  }

  /** One lub-dub at `t`; `warm`: the warm-up heartbeat (its own channel and strength), else the timeout one. */
  beat(t, level, gap, warm = false) {
    const c = this.sfx.ctx, bus = warm ? this.warmBus : this.beatBus;
    const thump = (at, f, f2, pk, dec) => {
      const o = c.createOscillator(), g = c.createGain();
      o.frequency.setValueAtTime(f, at); o.frequency.exponentialRampToValueAtTime(f2, at + 0.09);
      g.gain.setValueAtTime(0.0001, at); g.gain.exponentialRampToValueAtTime(pk, at + 0.004); g.gain.exponentialRampToValueAtTime(0.0001, at + dec);
      o.connect(g).connect(bus); o.start(at); o.stop(at + dec + 0.03);
    };
    const knock = (at, pk) => { // the "skin" of the beat: a short muffled knock you hear even where the sub is lost
      const len = Math.ceil(0.05 * c.sampleRate), b = c.createBuffer(1, len, c.sampleRate), d = b.getChannelData(0);
      for (let i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * (1 - i / len) ** 3;
      const src = c.createBufferSource(), bp = c.createBiquadFilter(), g = c.createGain(); src.buffer = b; bp.type = 'bandpass'; bp.frequency.value = 220; bp.Q.value = 1.2; g.gain.value = pk;
      src.connect(bp).connect(g).connect(bus); src.start(at);
    };
    level *= warm ? this.strengthWarm : this.strength; // Controls: each heartbeat's strength (1 = as approved)
    if (!(level > 0)) return; // strength 0: no heartbeat (a gain ramp to 0 would throw)
    const dub = t + gap * 0.3;
    thump(t, 75, 42, 1.1 * level, 0.16); thump(t, 130, 70, 0.45 * level, 0.07); knock(t, 1.4 * level);       // lub
    thump(dub, 64, 38, 0.8 * level, 0.14); thump(dub, 115, 62, 0.3 * level, 0.06); knock(dub, 1.0 * level); // dub
  }
}
