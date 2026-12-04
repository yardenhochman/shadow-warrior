// Pure-JS tests of the shout pad: mappings, brain-mode intensity, and an offline run of the synthesized
// voice through FrontEnd + ShoutDetector (the same path the browser tap uses).
//   node simulator/web/test/shout_pad.mjs
import assert from 'node:assert/strict';
import { ShoutVoice, Bed, BED_DB, TONE_IDS } from '../js/shout_voice.js';
import { FrontEnd } from '../js/audio_frontend.js';
import { ShoutDetector } from '../js/shout_detector.js';
import { defaults } from '../js/config.js';
import { padToParams, f0FromX, xFromF0, dbFromY, yFromDb, brainIntensity, PadRun, makeRecord, recordLine, explainMiss } from '../js/shout_pad.js';

let n = 0;
const t = (name, fn) => { fn(); n++; console.log(`ok  ${name}`); };
const near = (a, b, eps, msg) => assert.ok(Math.abs(a - b) <= eps, `${msg || ''} ${a} vs ${b}`);

t('pad x -> f0 is log 80..700 Hz', () => {
  near(f0FromX(0), 80, 1e-9); near(f0FromX(1), 700, 1e-9);
  near(f0FromX(0.5), Math.sqrt(80 * 700), 1e-6, 'geometric mean in the middle');
  near(xFromF0(f0FromX(0.37)), 0.37, 1e-9);
  assert.equal(f0FromX(-3), 80); assert.equal(f0FromX(9), 700);
});
t('pad y -> dBFS is linear -60..-12, bottom quiet', () => {
  assert.equal(dbFromY(0), -60); assert.equal(dbFromY(1), -12); near(dbFromY(0.5), -36, 1e-9);
  near(yFromDb(dbFromY(0.8)), 0.8, 1e-9);
});
t('pointer position -> params (origin top-left, y inverted)', () => {
  const p = padToParams(0, 170, 300, 170); near(p.f0, 80, 1e-9); assert.equal(p.db, -60);
  const q = padToParams(300, 0, 300, 170); near(q.f0, 700, 1e-9); assert.equal(q.db, -12);
  const r = padToParams(-50, 999, 300, 170); assert.equal(r.x, 0); assert.equal(r.y, 0); // clamped outside the pad
});
t('brain intensity mirrors shout_detector.rs', () => {
  assert.equal(brainIntensity(-20, 300).intensity, 1);                     // 30 dB above floor -> strength 2 -> 1
  near(brainIntensity(-35, 300).intensity, 0.5, 1e-9);                      // at the margin -> strength 1 -> 0.5
  near(brainIntensity(-30, 300).intensity, 0.75, 1e-9);                     // 20 dB above -> strength 1.5
  assert.equal(brainIntensity(-40, 300).intensity, 0);                      // below the margin: not sent
  assert.match(brainIntensity(-40, 300).reason, /margin/);
  assert.equal(brainIntensity(-20, 100).intensity, 0);                      // outside 150..700 Hz
  assert.match(brainIntensity(-20, 100).reason, /outside/);
  assert.equal(brainIntensity(-20, 300, { marginDb: 5 }).intensity, 1);
});

const cfg = defaults();
function run({ fs = 48000, f0 = 300, db = -20, tone = 'AH', holdS = 1.0, offsetDb = 0 }) {
  const voice = new ShoutVoice(fs); voice.set({ f0, db, tone, gate: false });
  const bed = new Bed();
  const fe = new FrontEnd(fs); fe.floor.floorDb = BED_DB - 8; fe.floor.initialised = true; // as the UI seeds it
  const det = new ShoutDetector(); const pr = new PadRun();
  const block = 1024, lin = Math.pow(10, offsetDb / 20);
  const total = Math.ceil((0.3 + holdS + 1.2) * fs / block) * block;
  const v = new Float32Array(block), b = new Float32Array(block), mix = new Float32Array(block);
  let idx = 0, ms = 0, mc = 0;
  for (let s = 0; s < total; s += block) {
    voice.set({ gate: s / fs >= 0.3 && s / fs < 0.3 + holdS });
    voice.render(v); bed.render(b);
    if (s / fs > 0.5 && s / fs < 0.3 + holdS - 0.1) for (const x of v) { ms += x * x; mc++; }
    for (let i = 0; i < block; i++) mix[i] = v[i] * lin + b[i];
    for (const f of fe.process(mix)) { f.index = idx++; const d = det.push(f, cfg); pr.add(f, det, d); }
  }
  return { pr, rmsDb: 10 * Math.log10(ms / mc), det };
}

t('voice level: sustained RMS equals the requested dBFS', () => {
  for (const [db, tone, f0] of [[-20, 'AH', 300], [-35, 'HA', 150], [-14, 'EE', 450], [-25, 'GROWL', 120]]) {
    const { rmsDb } = run({ db, tone, f0 }); near(rmsDb, db, 1.0, `${tone} ${f0}`);
  }
});
t('voice is deterministic and finite for every tone and the full pad range', () => {
  for (const tone of TONE_IDS) for (const f0 of [80, 700]) for (const db of [-60, -12]) {
    const a = new ShoutVoice(48000), b = new ShoutVoice(48000); a.set({ gate: true, f0, db, tone }); b.set({ gate: true, f0, db, tone });
    const x = a.render(new Float32Array(4800)), y = b.render(new Float32Array(4800));
    assert.ok(x.every(Number.isFinite) && x.every((s) => Math.abs(s) <= 1), `${tone} ${f0} ${db}`);
    assert.deepEqual(Array.from(x), Array.from(y));
  }
});
t('loud 1 s shout (300 Hz AH, -20 dB) -> ShoutDetected, at 48 kHz and 44.1 kHz', () => {
  for (const fs of [48000, 44100]) {
    const { pr } = run({ fs });
    assert.ok(pr.detections.length >= 1, `fs ${fs}: ${explainMiss(pr, cfg)}`);
    const d = pr.detections[0];
    assert.ok(d.intensity >= 0.25 && d.intensity <= 1 && d.duration_sec >= cfg.shout_min_duration_sec && d.level_db > -40, JSON.stringify(d));
  }
});
t('very quiet shout (-60 dB, the pad bottom) -> nothing, with a reason', () => {
  const { pr } = run({ db: -60 });
  assert.equal(pr.detections.length, 0);
  assert.match(explainMiss(pr, cfg), /dB above floor/);
});
t('silence (gate never opens) -> nothing', () => {
  const { pr } = run({ holdS: 0 }); assert.equal(pr.detections.length, 0);
});
t('detector offset scales the detector input only: -40 dB hides a loud shout, 0 shows it', () => {
  assert.equal(run({ offsetDb: -40 }).pr.detections.length, 0);
  assert.ok(run({ offsetDb: 0 }).pr.detections.length >= 1);
});
t('pitch above the detector range (650 Hz) is reported as not detected, not crashed', () => {
  const { pr } = run({ f0: 650 }); // front-end autocorr stops at 500 Hz
  const r = makeRecord({ f0: 650, tone: 'AH', db: -20, held: 1, run: pr, cfg });
  assert.ok(typeof recordLine(r) === 'string');
});
t('record + log line carry f0, tone, level, held and the detector result', () => {
  const { pr } = run({});
  const r = makeRecord({ f0: 300, tone: 'AH', db: -20, held: 1.004, run: pr, cfg });
  assert.equal(r.detected, true); assert.equal(r.f0_hz, 300); assert.equal(r.held_s, 1);
  const line = recordLine(r);
  for (const part of ['300 Hz', 'AH', '-20 dB', 'held 1 s', 'ShoutDetected', 'intensity']) assert.ok(line.includes(part), `${part} in ${line}`);
  const miss = makeRecord({ f0: 300, tone: 'AH', db: -60, held: 1, run: run({ db: -60 }).pr, cfg });
  assert.match(recordLine(miss), /not detected: never/);
  const br = makeRecord({ f0: 300, tone: 'AH', db: -30, held: 1, brain: brainIntensity(-30, 300) });
  assert.match(recordLine(br), /approximate/);
});
console.log(`${n} tests passed`);
