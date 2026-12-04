// Render Shout pad voices (js/shout_voice.js, the very generator the pad plays) to labelled WAVs for the
// brain's offline replay (brain-rs `shout-replay --labels`, docs/SOUND.md "Voice bank").
//
//   node simulator/web/tools/shout_grid.mjs OUT_DIR [--tones AH,HA,EE,GROWL] [--f0 100,150,...]
//        [--db -50,-40,...] [--dur 0.3,0.6,...] [--bleed music.wav --bleed-db -35] [--rate 48000]
//
// One file per tone: <OUT_DIR>/<tone>[_bleed<dB>].wav + .cues.json (SHOUT cues at each onset, the
// shout-replay label format) + .events.json (f0, level, duration and onset of every event). Each event
// sits over the quiet room bed (shout_voice.js Bed, -62 dBFS), optionally plus looped music bleed.
import { writeFileSync, readFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { ShoutVoice, Bed, Noise, TONE_IDS } from '../js/shout_voice.js';
import { encodeWav, decodeWav } from './wav.mjs';

export const GRID = {
  f0: [100, 150, 200, 300, 450, 600],
  db: [-50, -40, -30, -20, -12],
  dur: [0.3, 0.6, 1.2, 2.5],
};
export const LEAD_S = 2.0;  // bed only before the first event (the noise floor settles)
export const GAP_S = 3.5;   // after each event: release tail + the cue window (t + 2.5 s) stays clear

export const rmsDbOf = (x) => { let s = 0; for (const v of x) s += v * v; return 10 * Math.log10(s / Math.max(x.length, 1) + 1e-20); };

/** Deterministic order of all grid combinations (seeded shuffle, so level and pitch are not in sweeps). */
export function gridEvents({ f0s = GRID.f0, dbs = GRID.db, durs = GRID.dur, seed = 11 } = {}) {
  const ev = [];
  for (const f0 of f0s) for (const db of dbs) for (const dur of durs) ev.push({ f0, db, dur });
  const n = new Noise(seed);
  for (let i = ev.length - 1; i > 0; i--) { const j = Math.floor((n.next() + 1) / 2 * (i + 1)) % (i + 1); [ev[i], ev[j]] = [ev[j], ev[i]]; }
  return ev;
}

/**
 * Render `events` ({f0, db, dur}) with `tone`. bleed: optional mono Float32 at `rate`, looped and scaled to
 * `bleedDb` dBFS RMS. Returns {samples, cues, events (with onset t)}.
 */
export function renderEvents(events, { tone = 'AH', rate = 48000, bleed = null, bleedDb = -35, bedOn = true } = {}) {
  const total = Math.ceil((LEAD_S + events.reduce((s, e) => s + e.dur + GAP_S, 0)) * rate);
  const out = new Float32Array(total);
  const voice = new ShoutVoice(rate); voice.set({ gate: false, tone, f0: events[0]?.f0 ?? 300, db: events[0]?.db ?? -30 });
  let pos = 0;
  const run = (n, gate) => {
    voice.set({ gate });
    const seg = out.subarray(pos, Math.min(pos + n, total));
    voice.render(seg); pos += seg.length;
  };
  run(Math.round(LEAD_S * rate), false);
  const placed = [];
  for (const e of events) {
    voice.set({ f0: e.f0, db: e.db, tone });
    placed.push({ ...e, tone, t: +(pos / rate).toFixed(4) });
    run(Math.round(e.dur * rate), true);
    run(Math.round(GAP_S * rate), false);
  }
  if (bedOn) { const bed = new Bed(); const b = new Float32Array(total); bed.render(b); for (let i = 0; i < total; i++) out[i] += b[i]; }
  if (bleed && bleed.length) {
    const g = Math.pow(10, (bleedDb - rmsDbOf(bleed)) / 20);
    for (let i = 0; i < total; i++) out[i] += bleed[i % bleed.length] * g;
  }
  return { samples: out, cues: placed.map((e) => ({ kind: 'SHOUT', t: e.t, prompt: `${e.tone} ${e.f0}Hz ${e.db}dB ${e.dur}s` })), events: placed };
}

/** Write <dir>/<name>.wav, .cues.json (shout-replay labels) and .events.json; returns the WAV path. */
export function writeSet(dir, name, r, rate, meta = {}) {
  mkdirSync(dir, { recursive: true });
  const wav = join(dir, `${name}.wav`);
  writeFileSync(wav, encodeWav(r.samples, rate));
  writeFileSync(join(dir, `${name}.cues.json`), JSON.stringify({ cues: r.cues, start_offset_sec: 0 }, null, 1));
  writeFileSync(join(dir, `${name}.events.json`), JSON.stringify({ ...meta, rate, events: r.events }, null, 1));
  return wav;
}

function parseArgs(argv) {
  const o = { out: null, tones: TONE_IDS, f0s: GRID.f0, dbs: GRID.db, durs: GRID.dur, bleed: null, bleedDb: -35, rate: 48000 };
  const nums = (s) => s.split(',').map(Number);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i], v = () => argv[++i];
    if (a === '--tones') o.tones = v().split(',');
    else if (a === '--f0') o.f0s = nums(v());
    else if (a === '--db') o.dbs = nums(v());
    else if (a === '--dur') o.durs = nums(v());
    else if (a === '--bleed') o.bleed = v();
    else if (a === '--bleed-db') o.bleedDb = +v();
    else if (a === '--rate') o.rate = +v();
    else if (a.startsWith('--')) throw new Error(`unknown option ${a}`);
    else o.out = a;
  }
  if (!o.out) throw new Error('usage: shout_grid.mjs OUT_DIR [--tones ..] [--f0 ..] [--db ..] [--dur ..] [--bleed music.wav --bleed-db -35]');
  return o;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const o = parseArgs(process.argv.slice(2));
  let bleed = null;
  if (o.bleed) {
    const w = decodeWav(readFileSync(o.bleed));
    if (w.rate !== o.rate) throw new Error(`bleed WAV is ${w.rate} Hz, expected ${o.rate} (ffmpeg -i x.mp3 -ac 1 -ar ${o.rate} bleed.wav)`);
    bleed = w.samples;
  }
  const events = gridEvents({ f0s: o.f0s, dbs: o.dbs, durs: o.durs });
  for (const tone of o.tones) {
    const r = renderEvents(events, { tone, rate: o.rate, bleed, bleedDb: o.bleedDb });
    const name = bleed ? `${tone}_bleed${o.bleedDb}` : tone;
    const p = writeSet(o.out, name, r, o.rate, { tone, bleed: o.bleed, bleed_db: bleed ? o.bleedDb : null });
    console.log(`${p}: ${r.events.length} events, ${(r.samples.length / o.rate).toFixed(1)} s`);
  }
}
