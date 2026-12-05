// Loudness calibration (js/spl_cal.js): A-weighting, the reference noise, the gain math, the cap, persistence, remote -> engine.
//   node simulator/web/test/spl_cal.mjs
import assert from 'node:assert/strict';
import { aWeighting, aWeightedRmsDb, levels, pinkNoise, targetDba, makeCal, parseCal, earPlan, predict, synthAOffsetDb, SplCal, REF_DBFS, MAX_DBA, SPL_KEY } from '../js/spl_cal.js';
import { tipText } from '../js/shout_drag.js';
import { defaults } from '../js/config.js';

let n = 0;
const t = async (name, fn) => { await fn(); n++; console.log(`ok  ${name}`); };
const near = (a, b, eps, msg = '') => assert.ok(Math.abs(a - b) <= eps, `${msg} ${a} vs ${b}`);
const lin = (db) => 10 ** (db / 20);
const cfg = defaults();

await t('A-weighting filter matches the IEC curve (1 kHz 0, 100 Hz -19.1, 10 kHz -2.5, 50 Hz -30.2)', () => {
  for (const fs of [44100, 48000]) {
    const f = aWeighting(fs);
    near(f.gainDb(1000), 0, 0.01); near(f.gainDb(100), -19.1, 0.5, `100 Hz @${fs}`); near(f.gainDb(50), -30.2, 0.8); near(f.gainDb(10000), -2.5, 0.8, `10k @${fs}`); near(f.gainDb(4000), 1.0, 0.4);
  }
});
await t('aWeightedRmsDb of sines: a 1 kHz sine at -20 dBFS RMS reads -20; 100 Hz reads about 19 dB lower', () => {
  const fs = 48000, mk = (hz) => Float32Array.from({ length: fs }, (_, i) => Math.SQRT2 * lin(-20) * Math.sin(2 * Math.PI * hz * i / fs));
  near(aWeightedRmsDb(mk(1000), fs), -20, 0.1); near(aWeightedRmsDb(mk(100), fs), -39.1, 0.6);
});
await t('the pink noise is exactly the reference level, pink (more A-weighted energy loss than white), and loops', () => {
  const x = pinkNoise(48000 * 4, REF_DBFS, 1, 48000);
  near(levels(x).rmsDb, REF_DBFS, 0.01);
  const a = aWeightedRmsDb(x, 48000); assert.ok(a < REF_DBFS - 1 && a > REF_DBFS - 8, `A-weighted pink: ${a - REF_DBFS} dB vs flat`);
  assert.ok(Math.abs(x[x.length - 1] - x[0]) < 0.05, 'no big jump at the loop point');
});
await t('target: floor + N, capped at 95 dBA with the cap flagged', () => {
  assert.deepEqual(targetDba(45, 30), { dba: 75, capped: false });
  assert.deepEqual(targetDba(45, 49), { dba: 94, capped: false });
  assert.deepEqual(targetDba(45, 60), { dba: 95, capped: true });
  assert.deepEqual(targetDba(45, 70), { dba: 95, capped: true });
  assert.equal(targetDba(60, 40).dba, 95);
});
await t('gain math: calibrated at 70 dBA, N=30, floor 45 -> 75 dBA = reference + 5 dB (ratio 1.778) for a source as loud as the reference', () => {
  const cal = makeCal({ refDbfsA: -32, refDba: 70 });
  const p = earPlan({ cal, floorDba: 45, n: 30, srcADb: -32, srcPeakDb: -40 });
  near(p.targetDba, 75, 1e-9); near(p.dba, 75, 1e-9); assert.equal(p.capped, null);
  near(p.totalDb, 5, 1e-9); near(p.ratio, 10 ** (5 / 20), 1e-9); near(p.ratio, 1.778, 0.001);
  // a source 10 dB louder than the reference at gain 0 needs 10 dB less gain
  near(earPlan({ cal, floorDba: 45, n: 30, srcADb: -22, srcPeakDb: -40 }).totalDb, -5, 1e-9);
  // the speaker node gain is the total minus the gain already applied before it
  near(earPlan({ cal, floorDba: 45, n: 30, srcADb: -32, srcPeakDb: -40, inGainDb: 8 }).spkDb, -3, 1e-9);
  // calibrated at 80 dBA instead: the same shout needs 10 dB less drive (the volume knob is higher)
  near(earPlan({ cal: makeCal({ refDbfsA: -32, refDba: 80 }), floorDba: 45, n: 30, srcADb: -32, srcPeakDb: -40 }).totalDb, -5, 1e-9);
});
await t('the safe cap: N=60 on floor 45 plays 95 dBA (not 105), flagged "safe"; a lower floor changes the level 1:1', () => {
  const cal = makeCal({ refDbfsA: -34, refDba: 70 });
  const p = earPlan({ cal, floorDba: 45, n: 60, srcADb: -34, srcPeakDb: -30 });
  near(p.dba, MAX_DBA, 1e-9); assert.equal(p.capped, 'safe'); near(p.totalDb, 25, 1e-9);
  near(earPlan({ cal, floorDba: 35, n: 30, srcADb: -34, srcPeakDb: -30 }).dba, 65, 1e-9);
});
await t('digital headroom: when the peak would pass full scale the level is limited and flagged "digital" (not silently wrong)', () => {
  const cal = makeCal({ refDbfsA: -34, refDba: 70 });
  const p = earPlan({ cal, floorDba: 45, n: 50, srcADb: -34, srcPeakDb: -12 }); // wants +20 dB, only +12 fits
  assert.equal(p.capped, 'digital'); near(p.totalDb, 12, 1e-9); near(p.dba, 90 - 8, 1e-9);
});
await t('predict and the drag readout text: calibrated, capped, uncalibrated', () => {
  const cal = makeCal({ refDbfsA: -34, refDba: 70 });
  assert.deepEqual(predict(cal, 45, 30), { calibrated: true, dba: 75, capped: null });
  assert.deepEqual(predict(null, 45, 30), { calibrated: false, dba: 75, capped: null });
  assert.match(tipText(cfg, 30, NaN, predict(cal, 45, 30)), /≈ 75 dBA in your ear \(calibrated\)/);
  assert.match(tipText(cfg, 65, NaN, predict(cal, 45, 65)), /≈ 95 dBA.*capped/);
  assert.match(tipText(cfg, 30, NaN, predict(null, 45, 30)), /uncalibrated/);
  assert.equal(tipText(cfg, 30, 31), tipText(cfg, 30, 31, undefined), 'without an ear argument the old text');
});
await t('the synth voice has a sane A-weighted offset (formant-dominated: within a few dB of flat, finite; a low f0 is not louder)', () => {
  const o300 = synthAOffsetDb('AH', 300), o100 = synthAOffsetDb('AH', 100);
  assert.ok(Number.isFinite(o300) && o300 < 3 && o300 > -6, `300 Hz: ${o300}`); assert.ok(Number.isFinite(o100) && o100 < o300, `100 Hz ${o100} vs 300 Hz ${o300}`);
});
await t('parseCal rejects garbage and keeps good records', () => {
  assert.equal(parseCal(null), null); assert.equal(parseCal({ ref_dbfs: 'x' }), null); assert.equal(parseCal({ ref_dbfs: -30, ref_dbfs_a: -33, ref_dba: 500 }), null);
  const c = makeCal({ refDbfsA: -33, device: 'Headphones', output: 'engine' });
  assert.deepEqual(parseCal(JSON.parse(JSON.stringify(c))), c);
});

// ---- persistence and the remote -> engine path, with fake audio and a fake link
const fakeCtx = () => ({ sampleRate: 48000, state: 'running', createBuffer: (c, l) => ({ copyToChannel() {}, length: l }), destination: {},
  createBufferSource() { return { loop: false, connect() {}, disconnect() {}, start() { this.on = true; fakeCtx.started++; }, stop() { this.on = false; fakeCtx.stopped++; } }; } });
fakeCtx.started = 0; fakeCtx.stopped = 0;
const memStore = (init = {}) => { const m = { ...init }; return { m, getItem: (k) => m[k] ?? null, setItem: (k, v) => { m[k] = String(v); } }; };

await t('persistence: Done stores the reference level <-> dBA and the device; a new page (new SplCal on the same storage) reads it back; clear forgets', async () => {
  const storage = memStore(), ctx = fakeCtx();
  const a = new SplCal({ ensureCtx: () => ctx, storage, device: async () => 'Sony WH-1000XM4' });
  assert.equal(a.cal, null);
  await a.refStart(); assert.ok(a.playing); a.refStop(); assert.ok(!a.playing);
  const rec = await a.save(72);
  assert.equal(rec.ref_dba, 72); assert.equal(rec.ref_dbfs, REF_DBFS); assert.equal(rec.device, 'Sony WH-1000XM4'); assert.equal(rec.output, 'this');
  const b = new SplCal({ ensureCtx: () => ctx, storage });
  assert.deepEqual(b.cal, a.cal); assert.equal(b.effectiveCal.ref_dba, 72);
  b.clear(); assert.equal(new SplCal({ ensureCtx: () => ctx, storage }).cal, null);
  assert.equal(new SplCal({ ensureCtx: () => ctx, storage: memStore({ [SPL_KEY]: '{not json' }) }).cal, null, 'a broken record is ignored');
  assert.equal(new SplCal({ ensureCtx: () => ctx, storage: null }).cal, null, 'no storage at all');
  const bad = { getItem: () => null, setItem: () => { throw new Error('quota'); } };
  const c = new SplCal({ ensureCtx: () => ctx, storage: bad, log: () => {} }); await c.save(70); assert.equal(c.cal.ref_dba, 70, 'kept in memory when the storage fails');
});
await t('remote -> engine: the remote stores its copy AND sends it; the engine stores it in its own storage, publishes it, and plays the reference on keep-alive only', async () => {
  const engineStore = memStore(), remoteStore = memStore(), ctx = fakeCtx(), logs = [];
  const engine = new SplCal({ ensureCtx: () => ctx, storage: engineStore });
  const sent = [];
  const remoteObj = { active: true, state: {}, cmd(m) { sent.push(m); try { engine.engineCmd(m, (l, msg) => logs.push(`${l}: ${msg}`)); } catch (e) { logs.push(`error: ${e.message}`); } remoteObj.state.spl = engine.state(); return true; } };
  const remote = new SplCal({ ensureCtx: () => { throw new Error('a remote page must not make sound'); }, storage: remoteStore, remote: () => remoteObj });
  assert.equal(remote.outputName, 'the PC engine speakers');
  await remote.refStart(); assert.ok(sent.some((m) => m.op === 'ref' && m.on), 'reference asked of the engine'); assert.ok(remote.playing);
  await new Promise((r) => setTimeout(r, 0)); assert.ok(engine.src, 'the engine plays the noise');
  remote.refStop(); assert.ok(!engine.src, 'stopped on the engine'); assert.ok(!remote.playing);
  const rec = await remote.save(68, 'LG CX');
  assert.equal(rec.output, 'engine'); assert.deepEqual(JSON.parse(engineStore.m[SPL_KEY]).this.ref_dba, 68, 'stored in the engine prefs');
  assert.equal(JSON.parse(remoteStore.m[SPL_KEY]).engine.ref_dba, 68, 'and in the remote local prefs');
  assert.equal(remote.effectiveCal.ref_dba, 68, 'the remote reads the engine state');
  assert.equal(engine.cal.device, 'LG CX'); assert.equal(engine.cal.output, 'engine');
  assert.ok(logs.some((l) => /calibrated for the engine speakers/.test(l)), 'the engine logs it');
  // a restarted engine reads it from its own storage
  assert.equal(new SplCal({ ensureCtx: () => ctx, storage: engineStore }).cal.ref_dba, 68);
  assert.throws(() => engine.engineCmd({ op: 'set', cal: { ref_dba: 'loud' } }), /bad calibration/);
  assert.throws(() => engine.engineCmd({ op: 'bogus' }), /bad op/);
  remote.clear(); assert.equal(engine.cal, null, 'clear reaches the engine');
});
await t('engine safety: a reference with no keep-alive for 3 s stops by itself (the TV must not hiss forever)', async () => {
  const ctx = fakeCtx(), engine = new SplCal({ ensureCtx: () => ctx, storage: memStore() }), logs = [];
  const real = globalThis.setTimeout; let fire = null;
  globalThis.setTimeout = (fn, ms) => { if (ms === 3000) { fire = fn; return 1; } return real(fn, ms); };
  try { engine.engineCmd({ op: 'ref', on: true }, (l, m) => logs.push(m)); await new Promise((r) => real(r, 5)); assert.ok(engine.src); fire(); assert.ok(!engine.src); assert.ok(logs.some((m) => /no keep-alive/.test(m))); }
  finally { globalThis.setTimeout = real; engine.refStop(); }
});
console.log(`${n} tests passed`);
process.exit(0);
