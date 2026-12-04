// Join the brain's and the JS port's per-frame CSVs for labelled events and print agreement tables.
//
//   node simulator/web/tools/compare_replay.mjs EVENTS.json BRAIN.csv JS.csv [--group f0,tone] [--json]
//   (several sets: repeat the three paths; groups are pooled)
//
// EVENTS.json: {events:[{t, dur, ...labels}]} (tools/shout_grid.mjs or tools/voice_bank.mjs). Per event,
// per side: detections in [t - 0.3, t + dur + 1.0] s, first detection delay, VAD pass rate (frames inside
// the event with vad_prob > 0.5), shouty-frame rate and peak dB above the floor. A detection in no event
// window is a false positive (counted per set).
import { readFileSync } from 'node:fs';
import { parseFramesCsv } from './js_replay.mjs';

export const PRE = 0.3, POST = 1.0, VAD_THRESHOLD = 0.5;

export function eventStats(ev, frames) {
  const lo = ev.t - PRE, hi = ev.t + ev.dur + POST;
  const inside = frames.filter((f) => f.time > ev.t + 0.032 && f.time <= ev.t + ev.dur);
  const dets = frames.filter((f) => f.detection && f.time >= lo && f.time <= hi);
  const n = Math.max(inside.length, 1);
  return {
    detected: dets.length > 0, dets: dets.length, delay: dets.length ? dets[0].time - ev.t : null,
    vad: inside.filter((f) => f.vad_prob > VAD_THRESHOLD).length / n,
    shouty: inside.filter((f) => f.shouty).length / n,
    peak: inside.reduce((m, f) => Math.max(m, f.db_above_floor), -Infinity),
  };
}

export function falsePositives(events, frames) {
  return frames.filter((f) => f.detection && !events.some((e) => f.time >= e.t - PRE && f.time <= e.t + e.dur + POST)).length;
}

/** Compare one set: [{ev, brain, js}] plus FP counts. */
export function compareSet(events, brainFrames, jsFrames) {
  return {
    rows: events.map((ev) => ({ ev, brain: eventStats(ev, brainFrames), js: eventStats(ev, jsFrames) })),
    fp: { brain: falsePositives(events, brainFrames), js: falsePositives(events, jsFrames) },
  };
}

const pct = (x) => `${Math.round(x * 100)}%`;
/** Markdown table of rows grouped by `keys` (event fields). */
export function groupTable(rows, keys) {
  const groups = new Map();
  for (const r of rows) { const k = keys.map((x) => r.ev[x]).join(' / '); if (!groups.has(k)) groups.set(k, []); groups.get(k).push(r); }
  const lines = [`| ${keys.join(' / ')} | n | brain hit | JS hit | agree | brain VAD | JS VAD | brain only | JS only |`, '|---|---|---|---|---|---|---|---|---|'];
  for (const [k, rs] of groups) {
    const n = rs.length, mean = (f) => rs.reduce((s, r) => s + f(r), 0) / n;
    lines.push(`| ${k} | ${n} | ${pct(mean((r) => r.brain.detected))} | ${pct(mean((r) => r.js.detected))} | ${pct(mean((r) => r.brain.detected === r.js.detected))} | ${pct(mean((r) => r.brain.vad))} | ${pct(mean((r) => r.js.vad))} | ${rs.filter((r) => r.brain.detected && !r.js.detected).length} | ${rs.filter((r) => !r.brain.detected && r.js.detected).length} |`);
  }
  return lines.join('\n');
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2); let groups = [['tone'], ['f0'], ['db'], ['dur']]; let json = false; const paths = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--group') groups = args[++i].split(';').map((g) => g.split(','));
    else if (args[i] === '--json') json = true;
    else paths.push(args[i]);
  }
  if (!paths.length || paths.length % 3) throw new Error('usage: compare_replay.mjs EVENTS.json BRAIN.csv JS.csv [...] [--group "tone,f0;db"] [--json]');
  const all = []; const fps = [];
  for (let i = 0; i < paths.length; i += 3) {
    const { events } = JSON.parse(readFileSync(paths[i], 'utf8'));
    const c = compareSet(events, parseFramesCsv(readFileSync(paths[i + 1], 'utf8')), parseFramesCsv(readFileSync(paths[i + 2], 'utf8')));
    all.push(...c.rows); fps.push(`${paths[i]}: FP brain ${c.fp.brain}, JS ${c.fp.js}`);
  }
  if (json) { console.log(JSON.stringify(all)); process.exit(0); }
  for (const g of groups) console.log(`${groupTable(all, g)}\n`);
  console.log(groupTable(all.map((r) => ({ ...r, ev: { ...r.ev, all: 'all' } })), ['all']));
  console.log(fps.join('\n'));
}
