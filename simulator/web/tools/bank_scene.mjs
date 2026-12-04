// Lay the voice bank clips (sounds/voice-bank/clips, see fetch.sh) end to end over the quiet room bed, one
// labelled WAV per playback gain, for the brain's `shout-replay` and tools/js_replay.mjs.
//
//   node simulator/web/tools/bank_scene.mjs OUT_DIR [--bank sounds/voice-bank] [--gains -30,-20,-10,0]
//
// Clips are normalised to -20 dBFS RMS by fetch.sh, so gain G plays them at about (G - 20) dBFS RMS.
// Cue kinds: SHOUT for the shout class, SPEECH / CROWD / CHEER for the rest (shout-replay counts a
// detection in their window as a false positive of that kind).
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { Bed } from '../js/shout_voice.js';
import { parseManifest } from '../js/voice_bank.js';
import { decodeWav } from './wav.mjs';
import { writeSet } from './shout_grid.mjs';

export const LEAD_S = 2.0, GAP_S = 3.0;

/** clips: [{id, class, voice, samples}] (mono, `rate`) -> {samples, cues, events}. */
export function bankScene(clips, { gainDb = 0, rate = 48000 } = {}) {
  const g = Math.pow(10, gainDb / 20);
  const total = Math.ceil((LEAD_S + clips.reduce((s, c) => s + c.samples.length / rate + GAP_S, 0)) * rate);
  const out = new Float32Array(total);
  new Bed().render(out);
  let pos = Math.round(LEAD_S * rate);
  const events = [];
  for (const c of clips) {
    for (let i = 0; i < c.samples.length; i++) out[pos + i] += c.samples[i] * g;
    events.push({ id: c.id, class: c.class, voice: c.voice, gain_db: gainDb, t: +(pos / rate).toFixed(4), dur: +(c.samples.length / rate).toFixed(3) });
    pos += c.samples.length + Math.round(GAP_S * rate);
  }
  for (let i = 0; i < total; i++) out[i] = Math.max(-1, Math.min(1, out[i]));
  return { samples: out, events, cues: events.map((e) => ({ kind: e.class === 'shout' ? 'SHOUT' : e.class.toUpperCase(), t: e.t, prompt: `${e.id} ${e.voice}` })) };
}

/** Read the manifest and the clips that exist; returns {clips, missing: [ids]}. */
export function readBank(bankDir, rate = 48000) {
  const entries = parseManifest(readFileSync(join(bankDir, 'manifest.tsv'), 'utf8'));
  const clips = [], missing = [];
  for (const e of entries) {
    const p = join(bankDir, 'clips', `${e.id}.wav`);
    if (!existsSync(p)) { missing.push(e.id); continue; }
    const w = decodeWav(readFileSync(p));
    if (w.rate !== rate) throw new Error(`${p}: ${w.rate} Hz, expected ${rate} (re-run fetch.sh)`);
    clips.push({ ...e, samples: w.samples });
  }
  return { clips, missing };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2);
  let out = null, bank = 'sounds/voice-bank', gains = [-30, -20, -10, 0];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--bank') bank = args[++i];
    else if (args[i] === '--gains') gains = args[++i].split(',').map(Number);
    else out = args[i];
  }
  if (!out) throw new Error('usage: bank_scene.mjs OUT_DIR [--bank sounds/voice-bank] [--gains -30,-20,-10,0]');
  const { clips, missing } = readBank(bank);
  if (missing.length) console.warn(`${missing.length} clips missing (run ${bank}/fetch.sh): ${missing.join(' ')}`);
  if (!clips.length) { console.error('no clips: run sounds/voice-bank/fetch.sh first'); process.exit(1); }
  for (const g of gains) {
    const r = bankScene(clips, { gainDb: g });
    const p = writeSet(out, `bank_gain${g}`, r, 48000, { bank, gain_db: g });
    console.log(`${p}: ${clips.length} clips, ${(r.samples.length / 48000).toFixed(1)} s`);
  }
}
