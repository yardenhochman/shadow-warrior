// The simulator's side of `shout-replay`: run a WAV through the JS port (js/audio_frontend.js FrontEnd with
// its VAD proxy + js/shout_detector.js) and write the same per-frame CSV columns as the brain's
// `shout-replay --features-csv`, so the two can be compared frame by frame (tools/compare_replay.mjs).
//
//   node simulator/web/tools/js_replay.mjs FILE.wav [--csv out.csv] [--brain-config brain-rs/config.yaml]
//        [--set key=value ...] [--gain-db G]
//
// Config: the simulator's defaults (js/config.js), then the `audio:` numbers of --brain-config (so both
// sides run the same tunables), then --set. The JS port has no adaptive sensitivity: compare against the
// brain with `--set adaptive_enabled=false`.
import { readFileSync, writeFileSync } from 'node:fs';
import { FrontEnd, FRAME_SECS } from '../js/audio_frontend.js';
import { ShoutDetector } from '../js/shout_detector.js';
import { defaults } from '../js/config.js';
import { decodeWav } from './wav.mjs';

/** Numeric `key: value` lines of the top-level `audio:` section of a brain YAML config. */
export function brainAudioConfig(yamlText) {
  const out = {}; let inAudio = false;
  for (const line of yamlText.split('\n')) {
    if (/^\S/.test(line)) { inAudio = /^audio:\s*(#.*)?$/.test(line); continue; }
    if (!inAudio) continue;
    const m = line.match(/^ {2}([a-z0-9_]+):\s*(-?[0-9.]+|true|false)\s*(#.*)?$/);
    if (m) out[m[1]] = m[2] === 'true' ? true : m[2] === 'false' ? false : Number(m[2]);
  }
  return out;
}

export function makeConfig({ brainYaml = null, set = {} } = {}) {
  return { ...defaults(), ...(brainYaml ? brainAudioConfig(brainYaml) : {}), ...set };
}

/** mono Float32 at `rate` -> {frames (with det verdict/score), dets [{t, intensity, duration_sec, level_db}]}. */
export function replayJs(samples, rate, cfg, { chunk = 1024, gainDb = 0 } = {}) {
  const fe = new FrontEnd(rate), det = new ShoutDetector();
  const g = Math.pow(10, gainDb / 20);
  const frames = [], dets = [];
  for (let s = 0; s < samples.length; s += chunk) {
    const c = samples.subarray(s, Math.min(s + chunk, samples.length));
    const block = g === 1 ? c : Float32Array.from(c, (x) => Math.max(-1, Math.min(1, x * g)));
    for (const f of fe.process(block)) {
      const d = det.push(f, cfg);
      const t = (f.index + 1) * FRAME_SECS;
      const l = det.last;
      frames.push({ ...f, t, gate_open: l.gate, features_passed: l.passed, shouty: l.shouty, score: det.score, detection: !!d });
      if (d) dets.push({ t, ...d });
    }
  }
  return { frames, dets };
}

const HEADER = 'time,band_db,noise_floor_db,db_above_floor,vad_prob,gate_open,f0_hz,pitch_conf,centroid_hz,tilt_db_per_khz,flatness,features_passed,shouty,score,detection,ambient_db,adaptive_offset_db';
export function framesCsv(frames) {
  const rows = frames.map((f) => [f.t.toFixed(3), f.band_db.toFixed(2), f.noise_floor_db.toFixed(2), f.db_above_floor.toFixed(2), f.vad_prob.toFixed(3),
    +f.gate_open, f.pitch_hz.toFixed(1), f.pitch_conf.toFixed(3), f.spectral_centroid_hz.toFixed(0), f.spectral_tilt_db_per_khz.toFixed(2),
    f.spectral_flatness.toFixed(4), f.features_passed, +f.shouty, f.score.toFixed(3), +f.detection, '', ''].join(','));
  return `${HEADER}\n${rows.join('\n')}\n`;
}

/** Parse a per-frame CSV (brain's --features-csv or framesCsv) into objects with numeric fields. */
export function parseFramesCsv(text) {
  const [head, ...lines] = text.trim().split('\n');
  const keys = head.split(',');
  return lines.map((l) => { const v = l.split(','); const o = {}; keys.forEach((k, i) => { o[k] = v[i] === '' ? null : Number(v[i]); }); return o; });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2);
  let file = null, csv = null, brainYaml = null, gainDb = 0; const set = {};
  for (let i = 0; i < args.length; i++) {
    const a = args[i], v = () => args[++i];
    if (a === '--csv') csv = v();
    else if (a === '--brain-config') brainYaml = readFileSync(v(), 'utf8');
    else if (a === '--set') { const [k, x] = v().split('='); set[k] = x === 'true' ? true : x === 'false' ? false : Number(x); }
    else if (a === '--gain-db') gainDb = +v();
    else if (a.startsWith('--')) throw new Error(`unknown option ${a}`);
    else file = a;
  }
  if (!file) throw new Error('usage: js_replay.mjs FILE.wav [--csv out.csv] [--brain-config config.yaml] [--set k=v] [--gain-db G]');
  const w = decodeWav(readFileSync(file));
  const cfg = makeConfig({ brainYaml, set });
  const r = replayJs(w.samples, w.rate, cfg, { gainDb });
  for (const d of r.dets) console.log(`  SHOUT t=${d.t.toFixed(2)}s intensity=${d.intensity.toFixed(2)} duration=${d.duration_sec.toFixed(2)}s level=${d.level_db.toFixed(1)} dB`);
  console.log(`${r.dets.length} detections (JS port, ${r.frames.length} frames)`);
  if (csv) writeFileSync(csv, framesCsv(r.frames));
}
