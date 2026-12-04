// Voice bank + offline voice tools (no browser, no downloads needed):
//   bank loader (js/voice_bank.js: manifest, missing files, gain), pad records for clips,
//   WAV I/O (tools/wav.mjs), the synth grid renderer (tools/shout_grid.mjs), the bank scene
//   (tools/bank_scene.mjs), the JS replay (tools/js_replay.mjs, CSV parity with shout-replay) and
//   the brain/JS comparison (tools/compare_replay.mjs).
//   node simulator/web/test/voice_bank.mjs
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseManifest, loadBank, clipGain, byClass, attribution, CLASSES, BANK_RMS_DB, FETCH_HINT, clipPath } from '../js/voice_bank.js';
import { makeRecord, recordLine, PadRun, HIGH_F0_NOTE } from '../js/shout_pad.js';
import { encodeWav, decodeWav } from '../tools/wav.mjs';
import { GRID, gridEvents, renderEvents, writeSet, rmsDbOf, LEAD_S } from '../tools/shout_grid.mjs';
import { bankScene } from '../tools/bank_scene.mjs';
import { brainAudioConfig, makeConfig, replayJs, framesCsv, parseFramesCsv } from '../tools/js_replay.mjs';
import { eventStats, compareSet, falsePositives } from '../tools/compare_replay.mjs';
import { defaults } from '../js/config.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../../..');
let n = 0;
const tests = [];
const t = (name, fn) => tests.push([name, fn]);
const near = (a, b, eps, msg) => assert.ok(Math.abs(a - b) <= eps, `${msg || ''} ${a} vs ${b}`);

// ---------------------------------------------------------------- manifest + loader
const manifestText = readFileSync(join(ROOT, 'sounds/voice-bank/manifest.tsv'), 'utf8');
const ALLOWED = /^(CC0|Public domain|CC BY [0-9.]+)$/;

t('manifest: every row parses, has a class, a Commons source, a page and a free licence', () => {
  const m = parseManifest(manifestText);
  assert.ok(m.length >= 30, `${m.length} clips`);
  assert.equal(new Set(m.map((c) => c.id)).size, m.length, 'ids unique');
  for (const cls of CLASSES) assert.ok(m.some((c) => c.class === cls), `has ${cls}`);
  for (const c of m) {
    assert.match(c.url, /^https:\/\/upload\.wikimedia\.org\//, c.id);
    assert.match(c.page, /^https:\/\/commons\.wikimedia\.org\/wiki\/File:/, c.id);
    assert.match(c.license, ALLOWED, `${c.id}: ${c.license} (no SA/NC/ND)`);
    assert.ok(c.author, `${c.id} author`);
    assert.ok(c.dur === null || (c.dur >= 0.5 && c.dur <= 6), `${c.id} dur ${c.dur}`);
    assert.match(c.id, new RegExp(`^${c.class}_`), `${c.id} prefixed by its class`);
  }
  assert.ok(attribution(m[0]).includes(m[0].license));
});
t('manifest parser: header, comments, blank lines and unknown classes are skipped; "-" = whole file', () => {
  const m = parseManifest('id\tclass\n# comment\n\nx\tbogus\tm\t0\t1\tu\tp\tCC0\ta\tn\ny\tshout\tmale\t1.5\t-\tu\tp\tCC0\ta\tn\n');
  assert.equal(m.length, 1); assert.equal(m[0].id, 'y'); assert.equal(m[0].dur, null); assert.equal(m[0].start, 1.5);
});

const res = (ok, body = '', status = ok ? 200 : 404) => ({ ok, status, text: async () => body });
t('loader: no manifest -> error + fetch hint, never throws', async () => {
  const b = await loadBank(async () => res(false));
  assert.equal(b.clips.length, 0); assert.match(b.error, /manifest not found/); assert.equal(b.hint, FETCH_HINT);
  const c = await loadBank(async () => { throw new Error('offline'); });
  assert.match(c.error, /not reachable: offline/);
});
t('loader: manifest present, no clips downloaded -> all missing, says to run fetch.sh', async () => {
  const b = await loadBank(async (url) => (url.endsWith('manifest.tsv') ? res(true, manifestText) : res(false)));
  assert.ok(b.clips.length > 0); assert.equal(b.missing, b.clips.length); assert.equal(b.error, 'no clips downloaded yet');
  assert.match(b.hint, /fetch\.sh/);
  assert.equal(byClass(b.clips, 'shout').length, 0);
});
t('loader: some clips present -> only those playable, the rest counted missing; HEAD probes, a throw = missing', async () => {
  const methods = new Set();
  const b = await loadBank(async (url, init) => {
    if (url.endsWith('manifest.tsv')) return res(true, manifestText);
    methods.add(init?.method);
    if (url.includes('shout_wilhelm')) throw new Error('reset');
    return res(url.includes('/shout_'));
  });
  assert.deepEqual([...methods], ['HEAD']);
  const shouts = parseManifest(manifestText).filter((c) => c.class === 'shout').length;
  assert.equal(byClass(b.clips, 'shout').length, shouts - 1);
  assert.equal(byClass(b.clips, 'speech').length, 0);
  assert.equal(b.missing, b.clips.length - (shouts - 1)); assert.equal(b.error, null);
  assert.equal(clipPath('x'), '../../sounds/voice-bank/clips/x.wav');
});
t('clip gain: pad level minus the bank RMS, capped at full scale', () => {
  assert.deepEqual(clipGain(BANK_RMS_DB, 0.5), { gainDb: 0, capped: false });
  assert.deepEqual(clipGain(-40, 0.5), { gainDb: -20, capped: false });
  const c = clipGain(-12, 0.89); near(c.gainDb, -20 * Math.log10(0.89), 1e-9); assert.equal(c.capped, true);
});

// ---------------------------------------------------------------- pad records
const cfg = defaults();
t('pad record for a clip: no f0, clip id/class, log line names the clip', () => {
  const run = new PadRun();
  const r = makeRecord({ db: -20, held: 1.5, run, cfg, clip: { id: 'shout_ahhh', class: 'shout' } });
  assert.equal(r.f0_hz, null); assert.equal(r.clip, 'shout_ahhh'); assert.equal(r.clip_class, 'shout'); assert.equal(r.detected, false);
  assert.match(recordLine(r), /^Pad clip: shout_ahhh \(shout\), pad -20 dB, held 1.5 s -> not detected: /);
  const b = makeRecord({ db: -20, held: 1, brain: {}, clip: { id: 'crowd_unfa', class: 'crowd' } });
  assert.equal(b.mode, 'brain'); assert.equal(b.approx_intensity, 0); assert.match(recordLine(b), /own mic/);
});
t('pad record: synth above 400 Hz carries the brain-VAD note, below it does not', () => {
  const run = new PadRun();
  assert.equal(makeRecord({ f0: 450, tone: 'AH', db: -20, held: 1, run, cfg }).note, HIGH_F0_NOTE);
  assert.ok(recordLine(makeRecord({ f0: 450, tone: 'AH', db: -20, held: 1, run, cfg })).includes('400 Hz'));
  assert.equal(makeRecord({ f0: 300, tone: 'AH', db: -20, held: 1, run, cfg }).note, undefined);
});

// ---------------------------------------------------------------- WAV I/O
function wavBytes({ rate = 48000, channels = 1, bits = 16, format = 1, frames }) {
  const bps = bits / 8, size = frames.length * bps;
  const b = Buffer.alloc(44 + size);
  b.write('RIFF', 0); b.writeUInt32LE(36 + size, 4); b.write('WAVE', 8); b.write('fmt ', 12); b.writeUInt32LE(16, 16);
  b.writeUInt16LE(format, 20); b.writeUInt16LE(channels, 22); b.writeUInt32LE(rate, 24); b.writeUInt32LE(rate * channels * bps, 28);
  b.writeUInt16LE(channels * bps, 32); b.writeUInt16LE(bits, 34); b.write('data', 36); b.writeUInt32LE(size, 40);
  frames.forEach((v, i) => { const o = 44 + i * bps; if (format === 3) b.writeFloatLE(v, o); else if (bits === 16) b.writeInt16LE(v, o); else b.writeIntLE(v, o, 3); });
  return b;
}
t('wav: 16-bit mono round trip, clipping, rate kept', () => {
  const x = Float32Array.from([0, 0.5, -0.5, 1.5, -2, 0.25]);
  const w = decodeWav(encodeWav(x, 44100));
  assert.equal(w.rate, 44100); assert.equal(w.channels, 1); assert.equal(w.samples.length, 6);
  [0, 0.5, -0.5, 1, -1, 0.25].forEach((v, i) => near(w.samples[i], v, 1e-4));
});
t('wav: stereo is mixed (l+r)/2; float32 and 24-bit decode; garbage throws', () => {
  near(decodeWav(wavBytes({ channels: 2, frames: [16384, 0, -32768, -32768] })).samples[0], 0.25, 1e-6);
  near(decodeWav(wavBytes({ format: 3, bits: 32, frames: [0.75] })).samples[0], 0.75, 1e-6);
  near(decodeWav(wavBytes({ bits: 24, frames: [4194304] })).samples[0], 0.5, 1e-6);
  assert.throws(() => decodeWav(Buffer.from('not a wav at all, sorry')), /RIFF/);
});

// ---------------------------------------------------------------- synth grid renderer
t('grid: all combinations once, deterministic order', () => {
  const a = gridEvents(), b = gridEvents();
  assert.equal(a.length, GRID.f0.length * GRID.db.length * GRID.dur.length);
  assert.deepEqual(a, b);
  assert.equal(new Set(a.map((e) => `${e.f0}/${e.db}/${e.dur}`)).size, a.length);
});
t('grid render: cues at the onsets, each event at its level, silence (bed) between', () => {
  const ev = [{ f0: 300, db: -20, dur: 0.6 }, { f0: 150, db: -40, dur: 1.2 }];
  const r = renderEvents(ev, { tone: 'EE', rate: 16000 });
  assert.equal(r.cues.length, 2); assert.equal(r.cues[0].kind, 'SHOUT'); assert.equal(r.cues[0].t, LEAD_S);
  assert.ok(r.cues[1].t > r.cues[0].t + 0.6 + 3); assert.match(r.cues[1].prompt, /EE 150Hz -40dB 1.2s/);
  const seg = (t0, t1) => r.samples.subarray(Math.round(t0 * 16000), Math.round(t1 * 16000));
  near(rmsDbOf(seg(r.events[0].t + 0.2, r.events[0].t + 0.5)), -20, 1.5, 'event 1 level');
  near(rmsDbOf(seg(r.events[1].t + 0.3, r.events[1].t + 1.0)), -40, 1.5, 'event 2 level');
  assert.ok(rmsDbOf(seg(0.2, 1.5)) < -55, 'lead is only the bed');
  const dir = mkdtempSync(join(tmpdir(), 'grid-'));
  try {
    const p = writeSet(dir, 'EE', r, 16000, { tone: 'EE' });
    const cues = JSON.parse(readFileSync(join(dir, 'EE.cues.json'), 'utf8'));
    assert.equal(cues.start_offset_sec, 0); assert.equal(cues.cues.length, 2);
    assert.equal(JSON.parse(readFileSync(join(dir, 'EE.events.json'), 'utf8')).events[1].f0, 150);
    assert.equal(decodeWav(readFileSync(p)).samples.length, r.samples.length);
  } finally { rmSync(dir, { recursive: true }); }
});
t('grid render: music bleed is looped and scaled to its dBFS', () => {
  const bleed = Float32Array.from({ length: 1600 }, (_, i) => Math.sin(i / 3));
  const quiet = renderEvents([{ f0: 300, db: -20, dur: 0.3 }], { rate: 16000 });
  const loud = renderEvents([{ f0: 300, db: -20, dur: 0.3 }], { rate: 16000, bleed, bleedDb: -30 });
  near(rmsDbOf(loud.samples.subarray(0, 16000)), -30, 1, 'lead = bleed level');
  assert.ok(rmsDbOf(quiet.samples.subarray(0, 16000)) < -55);
});

// ---------------------------------------------------------------- bank scene
t('bank scene: clips in order over the bed, gain applied, kinds SHOUT/SPEECH/CROWD/CHEER', () => {
  const tone = (amp) => Float32Array.from({ length: 8000 }, (_, i) => amp * Math.sin(i / 5));
  const clips = [{ id: 'shout_a', class: 'shout', voice: 'male', samples: tone(0.1) }, { id: 'crowd_b', class: 'crowd', voice: 'group', samples: tone(0.1) }];
  const r = bankScene(clips, { gainDb: -6, rate: 16000 });
  assert.deepEqual(r.cues.map((c) => c.kind), ['SHOUT', 'CROWD']);
  assert.equal(r.events[0].t, 2); near(r.events[1].t, 2 + 0.5 + 3, 1e-3); assert.equal(r.events[0].dur, 0.5);
  near(rmsDbOf(r.samples.subarray(2 * 16000, 2 * 16000 + 8000)), 20 * Math.log10(0.1 / Math.SQRT2) - 6, 0.5);
});

// ---------------------------------------------------------------- JS replay + compare
t('js replay: reads the audio section of brain config.yaml (and only it)', () => {
  const y = brainAudioConfig(readFileSync(join(ROOT, 'brain-rs/config.yaml'), 'utf8'));
  assert.equal(typeof y.shout_margin_db, 'number'); assert.equal(typeof y.shout_score_threshold, 'number');
  assert.equal(y.adaptive_enabled, true);
  assert.equal(brainAudioConfig('audio:\n  a: 1 # c\nled:\n  b: 2\n').b, undefined);
  assert.equal(makeConfig({ brainYaml: 'audio:\n  shout_margin_db: 3\n', set: { shout_sensitivity: 2 } }).shout_margin_db, 3);
});
t('js replay: CSV header is the brain shout-replay header, a loud synth event is detected and scored', () => {
  const rust = readFileSync(join(ROOT, 'brain-rs/src/services/shout_replay.rs'), 'utf8');
  const m = rust.match(/const CSV_HEADER: &str = "([^"]+)\\\n([^"]+)\\n";/);
  assert.ok(m, 'CSV_HEADER found in shout_replay.rs');
  const brainHeader = m[1] + m[2];
  const r = renderEvents([{ f0: 300, db: -20, dur: 1.0 }], { rate: 48000 });
  const out = replayJs(r.samples, 48000, makeConfig());
  const csv = framesCsv(out.frames);
  assert.equal(csv.split('\n')[0], brainHeader);
  assert.ok(out.dets.length >= 1);
  const frames = parseFramesCsv(csv);
  assert.equal(frames.length, out.frames.length);
  const s = eventStats(r.events[0], frames);
  assert.equal(s.detected, true); assert.ok(s.vad > 0.5 && s.shouty > 0.5 && s.peak > 20);
  assert.equal(falsePositives(r.events, frames), 0);
});
t('compare: detection outside every window is a false positive; agreement per side', () => {
  const mk = (times, det) => times.map((time) => ({ time, vad_prob: 0.9, shouty: 1, db_above_floor: 30, detection: det.includes(time) ? 1 : 0 }));
  const ev = [{ t: 1, dur: 0.5 }];
  const times = Array.from({ length: 300 }, (_, i) => +(i * 0.016).toFixed(3));
  const c = compareSet(ev, mk(times, [1.2]), mk(times, [4.0]));
  assert.equal(c.rows[0].brain.detected, true); assert.equal(c.rows[0].js.detected, false);
  assert.equal(c.fp.brain, 0); assert.equal(c.fp.js, 1);
});

for (const [name, fn] of tests) { await fn(); n++; console.log(`ok  ${name}`); }
assert.ok(existsSync(join(ROOT, 'sounds/voice-bank/fetch.sh')));
console.log(`${n} tests passed`);
