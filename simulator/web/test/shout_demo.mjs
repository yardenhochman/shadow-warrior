// Shout loudness demo (js/shout_demo.js): targets, level mapping, fill statistics, and an offline run of each demo
// through the real FrontEnd + ShoutDetector + Bars (the same path the engine's pad uses).
//   node simulator/web/test/shout_demo.mjs
import assert from 'node:assert/strict';
import { ShoutVoice, Bed, BED_DB } from '../js/shout_voice.js';
import { FrontEnd } from '../js/audio_frontend.js';
import { ShoutDetector } from '../js/shout_detector.js';
import { defaults } from '../js/config.js';
import { Bars, shoutPoints } from '../js/scoring.js';
import { PAD_DB_MIN, PAD_DB_MAX } from '../js/shout_pad.js';
import { DEMOS, DEMO_HOLD_S, DEMO_PAD_MAX_DB, demoTargetDb, padDbFor, fillStats, resultText } from '../js/shout_demo.js';

let n = 0;
const t = (name, fn) => { fn(); n++; console.log(`ok  ${name}`); };
const near = (a, b, eps, msg) => assert.ok(Math.abs(a - b) <= eps, `${msg || ''} ${a} vs ${b}`);
const cfg = defaults();

t('targets: just counts = threshold + 2, average = normal-shout level + 3, strong = full-strength loudness', () => {
  assert.equal(demoTargetDb('counts', cfg), cfg.shout_margin_db + 2);
  assert.equal(demoTargetDb('average', cfg), cfg.shout_strong_ref_db + 3);
  assert.equal(demoTargetDb('strong', cfg), cfg.shout_strong_full_db);
  assert.throws(() => demoTargetDb('nope', cfg));
  assert.equal(demoTargetDb('counts', cfg, 8), cfg.shout_margin_db + 10, 'music playing: the margin is higher');
  const c = { ...cfg, shout_margin_db: 40, shout_strong_ref_db: 30 };
  assert.equal(demoTargetDb('average', c), 43, 'never below the detector threshold');
});
t('padDbFor stays on the pad, the rest goes to the detector path; the offset slider is compensated', () => {
  const a = padDbFor(32, 0); assert.ok(a.db >= PAD_DB_MIN && a.db <= PAD_DB_MAX); near(a.extraDb, 0, 1e-9);
  const s = padDbFor(65, 0); assert.equal(s.db, DEMO_PAD_MAX_DB); assert.ok(s.extraDb > 10 && s.extraDb < 20, `strong needs the detector boost: ${s.extraDb}`);
  const o = padDbFor(40, 10); near(o.db, padDbFor(30, 0).db, 1e-9, 'offset +10 dB: the pad plays as for a 10 dB lower target');
  const low = padDbFor(5, 0); assert.equal(low.db, PAD_DB_MIN); assert.ok(low.extraDb < 0);
});
const cfg0 = { ...cfg, energy_curve: 0, energy_top_cost: 1 }; // the linear numbers
t('fillStats: duration-weighted dB, the scoring modifier, fill seconds and points', () => {
  const dets = [{ duration_sec: 1, db_above_floor: 30 }, { duration_sec: 1, db_above_floor: 30 }];
  const s = fillStats(cfg0, dets, 3);
  assert.equal(s.counted, true); near(s.db, 30, 1e-9); near(s.mod, 1, 1e-9); near(s.pts_per_sec, 100, 1e-6); near(s.secs_to_fill, 10, 1e-6);
  near(s.points, 200, 1e-6);
  const loud = fillStats(cfg0, [{ duration_sec: 2, db_above_floor: 65 }], 3);
  near(loud.mod, 2, 1e-9); near(loud.secs_to_fill, 5, 1e-6); near(loud.points, shoutPoints(cfg0, 2, 65), 1e-9);
  const mid = fillStats(cfg0, [{ duration_sec: 1, db_above_floor: 47.5 }], 3); near(mid.secs_to_fill, 1000 / 150, 1e-6);
  const none = fillStats(cfg0, [], 3); assert.equal(none.counted, false); assert.equal(none.secs_to_fill, null);
  assert.match(resultText({ kind: 'counts', target: 32, stats: none, why: 'x' }), /did not count/);
  assert.match(resultText({ kind: 'average', target: 33, stats: s }), /Fill rate 100 pts\/s .*10\.0 s/);
});

// ---- the whole path offline: pad voice (as the engine plays it) -> detector -> bars
function demo(kind, c = cfg, offsetDb = 0) {
  const fs = 48000, target = demoTargetDb(kind, c), { db, extraDb } = padDbFor(target, offsetDb);
  const voice = new ShoutVoice(fs); voice.set({ f0: 300, db, tone: 'AH', gate: false });
  const bed = new Bed(), fe = new FrontEnd(fs); fe.floor.floorDb = BED_DB - 8; fe.floor.initialised = true;
  const det = new ShoutDetector(), dets = [], bars = new Bars();
  const block = 1024, gain = Math.pow(10, (offsetDb + extraDb) / 20);
  const total = Math.ceil((0.3 + DEMO_HOLD_S + 1.2) * fs / block) * block;
  const v = new Float32Array(block), b = new Float32Array(block), mix = new Float32Array(block);
  let idx = 0;
  for (let s = 0; s < total; s += block) {
    voice.set({ gate: s / fs >= 0.3 && s / fs < 0.3 + DEMO_HOLD_S });
    voice.render(v); bed.render(b);
    for (let i = 0; i < block; i++) mix[i] = v[i] * gain + b[i];
    for (const f of fe.process(mix)) { f.index = idx++; const d = det.push(f, c); if (d) { dets.push(d); bars.addShout(c, shoutPoints(c, d.duration_sec, d.db_above_floor)); } }
  }
  return { target, stats: fillStats(c, dets, DEMO_HOLD_S), bar: bars.shout };
}
t('each demo counts, measures near its target and moves the bar by the points the stats say', () => {
  const r = {};
  for (const d of DEMOS) {
    r[d.id] = demo(d.id);
    const { target, stats, bar } = r[d.id];
    assert.ok(stats.counted, `${d.id} did not count: ${JSON.stringify(stats)}`);
    near(stats.db, target, 1.5, `${d.id} measured vs target`);
    near(bar, Math.min(stats.points, cfg.energy_bar_size), 1, `${d.id} bar`);
  }
  assert.ok(r.counts.stats.db < r.average.stats.db && r.average.stats.db < r.strong.stats.db, 'levels increase');
  assert.ok(r.counts.stats.db >= cfg.shout_margin_db, 'just counts is above the detector threshold');
  assert.ok(r.average.stats.secs_to_fill > 11 && r.average.stats.secs_to_fill < 13.5, `average fills in ~12.5 s (the top 10 % costs 3x, 6.12): ${r.average.stats.secs_to_fill}`);
  near(r.strong.stats.mod, 2, 0.15, 'strong: max bonus'); assert.ok(r.strong.stats.secs_to_fill < 7.2, `strong ${r.strong.stats.secs_to_fill}`);
  console.log('   ', Object.entries(r).map(([k, x]) => `${k}: ${x.stats.db.toFixed(1)} dB, x${x.stats.mod.toFixed(2)}, ${x.stats.secs_to_fill.toFixed(1)} s to fill`).join(' | '));
});
t('the detector offset slider does not change what a demo measures', () => {
  for (const off of [-10, 10]) near(demo('average', cfg, off).stats.db, demo('average').stats.db, 1.5, `offset ${off}`);
});
console.log(`${n} passed`);
