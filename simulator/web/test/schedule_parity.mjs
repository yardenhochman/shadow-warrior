// Music day schedule parity, the simulator's reader (verifier, 5.12): every case in schedule_parity.json (shared with
// simulator/live/test_music_schedule_edges.py and brain-rs src/schedule_parity_tests.rs) read the way the page reads it
// (fetch(...).json() -> parseSchedule) gives the same on-air list per date as the other two readers. A case's
// known_bug.js expects this reader to disagree and fails once it agrees (then remove the marker).
// Also: the local date at the 10.12/11.12 midnight in several time zones, and a fight song switched off while it plays.
// Run: node simulator/web/test/schedule_parity.mjs  (no browser). Exits 1 on any problem.
// A bug this still misses: the page's 15 s poll timing (covered end to end by music_days_e2e.mjs).
import { readFileSync } from 'fs';
import { spawnSync } from 'child_process';
import { parseSchedule, onAir, localToday } from '../js/schedule.js';
import { Playlist } from '../js/music.js';

const problems = [], expectedFails = [];
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const { cases } = JSON.parse(readFileSync(new URL('./schedule_parity.json', import.meta.url), 'utf8'));
const warn = console.warn; console.warn = () => {};
for (const c of cases) {
  let got;
  try {
    const data = await new Response(c.text).json().catch(() => null);   // the page: r.json() failing -> next source / null
    const s = parseSchedule(data);
    got = Object.fromEntries(Object.keys(c.expect).map((d) => [d, onAir(c.files, s, d)]));
  } catch (e) { got = `${e.name}: ${e.message}`; }
  const bug = c.known_bug?.js;
  if (bug) { if (same(got, c.expect)) problems.push(`known bug fixed? remove known_bug.js of "${c.name}" (${bug})`); else expectedFails.push(c.name); }
  else if (!same(got, c.expect)) problems.push(`${c.name}: got ${JSON.stringify(got)}, want ${JSON.stringify(c.expect)}`);
}
console.warn = warn;

// Local date at midnight: the engine page's clock, whatever the station's time zone.
for (const tz of ['Asia/Jerusalem', 'UTC', 'America/Los_Angeles', 'Pacific/Kiritimati']) {
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { localToday, eventDay } from ${JSON.stringify(new URL('../js/schedule.js', import.meta.url).href)};
    const days = ['2026-12-09', '2026-12-11'];
    const at = (y, m, d, h, mi, s) => eventDay(localToday(new Date(y, m - 1, d, h, mi, s)), days);
    console.log(JSON.stringify([at(2026, 12, 10, 23, 59, 59), at(2026, 12, 11, 0, 0, 0), at(2026, 12, 12, 23, 0, 0), at(2027, 1, 1, 0, 0, 0)]));`],
    { env: { ...process.env, TZ: tz }, encoding: 'utf8' });
  const got = r.stdout.trim();
  if (got !== JSON.stringify(['2026-12-09', '2026-12-11', '2026-12-11', '2026-12-11'])) problems.push(`midnight in ${tz}: ${got} ${r.stderr}`);
}

// A fight song switched off for today while it plays: it plays on (no cut), the next one is on air.
const D1 = '2026-12-09', D2 = '2026-12-11';
const pl = Object.create(Playlist.prototype);
Object.assign(pl, { tracks: ['a.mp3', 'b.mp3', 'c.mp3'].map((file) => ({ file })), idx: 1, schedule: parseSchedule({ days: [D1, D2] }), day: D2,
  playing: true, isJukebox: () => false, onchange: () => {}, starts: [] });
pl.play = function () { this.starts.push(this.current.file); };
pl.schedule = parseSchedule({ days: [D1, D2], tracks: { 'b.mp3': [D1] } });   // the poll brings the change mid-song
if (pl.current.file !== 'b.mp3' || pl.starts.length) problems.push('the playing song must not be cut by a schedule change');
pl.skip(); if (pl.starts.at(-1) !== 'c.mp3') problems.push(`after the switched-off song: ${pl.starts.at(-1)}, want c.mp3`);
pl.skip(); pl.skip(); if (pl.starts.at(-1) !== 'c.mp3' || pl.starts.includes('b.mp3')) problems.push(`b must not come round again on day 2: ${pl.starts}`);
// Every song switched off for today: the fallback keeps the fight playing.
pl.schedule = parseSchedule({ days: [D1, D2], tracks: { 'a.mp3': [D1], 'b.mp3': [D1], 'c.mp3': [D1] } });
pl.starts = []; pl.skip(); if (pl.starts.length !== 1) problems.push('nothing on air: the fight still gets a song');

if (expectedFails.length) console.log(`known bugs (expected to disagree):\n  ${expectedFails.join('\n  ')}`);
if (problems.length) { console.log('PROBLEMS:\n' + problems.join('\n')); process.exit(1); }
console.log(`OK schedule parity (${cases.length} cases)`);
