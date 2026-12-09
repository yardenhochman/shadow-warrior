// Independent verifier, second round of 9.12: b440faa (the `liftKnee` dance fix) against f0b514b (the commit before it), frame level, through the child mode of verify_9dec_frames.mjs
// (own wasm per build, seeded Math.random, fake clock, BrainLeds + live.js stripFrame, layout 'one'). The fix touches only the beat layer's wave-mode glow, so everything the dance layer is not part of must be byte-identical:
//   - games WITHOUT a song (no dance layer at all): the WHOLE game byte-identical: IDLE, WARMING (SHOUT bar fills + colour cycle), FIGHT (look pin, punch rings, fight-start explosion, moments/victory), COOLDOWN (ember too).
//   - games WITH a song: IDLE / WARMING / COOLDOWN segments byte-identical (reported per segment), FIGHT without punches byte-identical (the knee is 0 at meter level 0), and FIGHT with punches differs only where the dance
//     layer is involved (frames before the first punch identical; the differing frames are listed).
//   - the SHOUT fill schedules of verify_9dec_frames.mjs (slow / fast / stalled / jumping / dropping fills, hostile colour-cycle params) byte-identical.
//   node simulator/web/test/verify_9dec_prevdiff.mjs [PREV commit, default f0b514b]
// 9.12 third round (the punch ring's height follows its power): the no-song games with punches run with v2_ring_lo = v2_ring_hi = 0.5 (every ring ends at the middle, as before).
// A bug this still misses: a difference that only shows with a long song position the scenarios do not visit (the sweep in verify_9dec_sweep.mjs covers the dance itself).
import fs from 'node:fs'; import path from 'node:path'; import os from 'node:os';
import { execFileSync } from 'node:child_process'; import { fileURLToPath } from 'node:url';
const HERE = path.dirname(fileURLToPath(import.meta.url)), ROOT = path.join(HERE, '../../..');
const PREV = process.argv[2] || 'f0b514b';
const scratch = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'v9prev-'));
const oldWeb = path.join(scratch, 'old'); fs.mkdirSync(oldWeb, { recursive: true });
execFileSync('sh', ['-c', `git archive ${PREV} simulator/web/js | tar -x -C ${oldWeb} --strip-components=2`], { cwd: ROOT });
fs.copyFileSync(path.join(ROOT, 'simulator/web/picks.json'), path.join(oldWeb, 'picks.json')); fs.writeFileSync(path.join(oldWeb, 'package.json'), '{"type":"module"}');
let bad = 0; const check = (ok, m) => { if (!ok) bad++; console.log((ok ? 'ok   ' : 'FAIL ') + m); }; const info = (m) => console.log('info ' + m);
const PLAN = [['Idle', 1], ['Warming', 3], ['Fight', 5], ['Cooldown', 2], ['Idle', 1], ['Warming', 3], ['Fight', 4], ['Cooldown', 2], ['Idle', 1]];
const VARIANTS = [['random', {}], ['pin storm', { pin: 'storm' }], ['moments', { moments: true, open: true, victoryAt: 80 }], ['ember', { ember: true }], ['fightstart', { fightstart: true }], ['pin neon_dojo', { pin: 'neon_dojo' }],
  ['pin ice_ghost moments', { pin: 'ice_ghost', moments: true, open: true, victoryAt: 80 }], ['pin inferno fight-pin', { pin: 'inferno' }]];
const spec = {};
for (const seed of [4, 9, 23]) for (const [label, extra] of VARIANTS) for (const [sn, song] of [['nosong', false], ['song', true]]) for (const [pn, punches] of [['punch', 12], ['nopunch', 0]]) {
  // ringMid (9.12 third round): the punch ring now ends at a height set by its power; v2_ring_lo = v2_ring_hi = 0.5 puts every ring back at the middle, where it ended
  // before, so the no-song games (no dance, so the new dance level has nothing to cut) stay a byte-for-byte check of everything else. An old build ignores the two keys.
  const sc = { kind: 'game', seed, plan: PLAN, punches, rampFrames: 70, song, ringMid: !song && !!punches, ...extra };
  spec[`game ${label} s${seed} ${sn} ${pn}`] = sc;
  if (label === 'pin inferno fight-pin') spec[`game ${label} s${seed} ${sn} ${pn}`] = { ...sc, needsFightPin: true, ops: [{ at: 0.2, k: 'fight', v: 'neon_dojo' }] };
  if (label === 'fightstart') spec[`game ${label} s${seed} ${sn} ${pn} fast`] = { ...sc, punches: punches ? 5 : 0 };
}
const iso = { iso: true };
const sched = { slow: [[0, 0], [16, 0.99], [16.2, 1], [30, 1]], fast: [[0, 0], [2, 0.99], [2.1, 1], [30, 1]], 'stalled 0.93': [[0, 0], [3, 0.93], [9, 0.93], [9.2, 1], [30, 1]], 'stalled 0.87': [[0, 0], [3, 0.87], [9, 0.87], [9.2, 1], [30, 1]],
  'jump 0.85->1': [[0, 0], [3, 0.85], [3.5, 0.85], [3.5001, 1], [30, 1]], 'drop and rise': [[0, 0], [4, 0.95], [4.3, 0.8], [6.3, 0.95], [9, 0.99], [9.2, 1], [30, 1]], '3s window': [[0, 0], [3, 0.9], [6, 0.99], [6.2, 1], [30, 1]] };
for (const [k, s] of Object.entries(sched)) { const secs = k === 'slow' ? 20 : k === 'fast' ? 8 : 14; spec[`fill ${k}`] = { kind: 'shout', secs, sched: s }; spec[`fill ${k} iso`] = { kind: 'shout', secs, sched: s, ...iso }; }
for (const set of [{ cycSlowAt: 1 }, { cycSlowAt: 0 }, { cycSlowAt: 7 }, { cycSlowSec: 2 }, { cycCount: 2 }, { cycMode: 2 }, { cycMode: 3 }]) spec[`fill 3s window set ${JSON.stringify(set)}`] = { kind: 'shout', secs: 10, sched: sched['3s window'], set };
fs.writeFileSync(path.join(scratch, 'spec.json'), JSON.stringify(spec));
const frames = path.join(HERE, 'verify_9dec_frames.mjs');
const runBuild = (web, name) => { const o = path.join(scratch, name + '.json'); execFileSync(process.execPath, [frames, '--child', web, o, path.join(scratch, 'spec.json')], { cwd: scratch, stdio: ['ignore', 'inherit', 'inherit'], maxBuffer: 1 << 28 }); return JSON.parse(fs.readFileSync(o, 'utf8')); };
const OLD = runBuild(oldWeb, 'old'), NEW = runBuild(path.join(ROOT, 'simulator/web'), 'new');
const DT = 1 / 30;
const segs = (R) => { const m = R.marks, out = []; for (let i = 0; i < m.length; i++) out.push({ state: m[i].state, from: m[i].from, to: i + 1 < m.length ? m[i + 1].from : R.hash.length }); return out; };
const diffIn = (a, b, from, to) => { let n = 0, first = -1; for (let k = from; k < to; k++) if (a[k] !== b[k]) { n++; if (first < 0) first = k; } return { n, first }; };
console.log(`---- ${PREV} -> this checkout: ${Object.keys(spec).length} scenarios`);
let nsFrames = 0, nsDiff = 0, nsCases = 0, nopunchCases = 0, nopunchBad = 0, songCases = 0, songOutside = 0, songFightDiff = 0, songFightFrames = 0, preFirstBad = 0, skipped = 0;
for (const [name, sc] of Object.entries(spec)) {
  const o = OLD[name], n = NEW[name];
  if (sc.kind === 'game') {
    if (!o || !n) { skipped++; continue; }
    if (o.hash.length !== n.hash.length) check(false, `${name}: frame count ${o.hash.length} vs ${n.hash.length}`);
    if (!sc.song) { nsCases++; nsFrames += n.hash.length; const d = diffIn(o.hash, n.hash, 0, n.hash.length); nsDiff += d.n; if (d.n) check(false, `${name}: no song (no dance layer): ${d.n} frames differ from ${PREV}, first at ${(d.first * DT).toFixed(2)} s`); continue; }
    songCases++;
    const S = segs(n); let outside = 0, fightDiff = 0, fightFrames = 0;
    for (const s of S) { const d = diffIn(o.hash, n.hash, s.from, s.to); if (s.state === 'Fight') { fightDiff += d.n; fightFrames += s.to - s.from; if (!sc.punches) { nopunchCases++; if (d.n) { nopunchBad++; check(false, `${name}: FIGHT without punches (song): ${d.n} frames differ from ${PREV}`); } } } else if (d.n) { outside += d.n; info(`${name}: ${s.state} segment at ${(s.from * DT).toFixed(1)} s: ${d.n} of ${s.to - s.from} frames differ (first at ${(d.first * DT).toFixed(2)} s)`); } }
    songOutside += outside; songFightDiff += fightDiff; songFightFrames += fightFrames;
    // frames before the first punch of each fight are identical (the fight-start explosion, the fight look, the dance at meter level 0)
    for (const s of S.filter((x) => x.state === 'Fight')) { const firstPunch = s.from + 3; const d = diffIn(o.hash, n.hash, s.from, Math.min(s.to, firstPunch)); if (d.n) { preFirstBad++; check(false, `${name}: FIGHT at ${(s.from * DT).toFixed(1)} s: ${d.n} frames before the first punch differ`); } }
  } else if (sc.kind === 'shout') {
    const d = diffIn(o.hash, n.hash, 0, n.hash.length); check(d.n === 0 && o.hash.length === n.hash.length, `${name}: ${n.hash.length} SHOUT frames byte-identical to ${PREV}${d.n ? ` (${d.n} differ, first at ${(d.first * DT).toFixed(2)} s)` : ''}`);
  }
}
check(nsDiff === 0, `games without a song (${nsCases} games, ${nsFrames} frames: IDLE, WARMING/SHOUT, FIGHT with look pin, punch rings, fight-start explosion, moments, victory, COOLDOWN, ember): all byte-identical to ${PREV} (${nsDiff} differ)`);
check(nopunchBad === 0, `games with a song, FIGHT without punches (${nopunchCases} fights): byte-identical to ${PREV}`);
check(preFirstBad === 0, `games with a song: the frames of every FIGHT before its first punch are identical to ${PREV}`);
check(songOutside === 0, `games with a song: IDLE / WARMING / COOLDOWN segments byte-identical to ${PREV} (${songOutside} differing frames outside FIGHT in ${songCases} games)`);
info(`games with a song and punches: ${songFightDiff} of ${songFightFrames} FIGHT frames differ from ${PREV} (the dance layer: expected)`);
console.log(bad ? `${bad} PROBLEMS` : 'NO PROBLEMS'); fs.rmSync(scratch, { recursive: true, force: true }); process.exit(bad ? 1 : 0);
