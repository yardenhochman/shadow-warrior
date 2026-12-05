// Day schedule rules in the simulator (simulator/web/js/schedule.js) and the playlist's fight track choice (music.js
// toGameTrack, skip). No browser: `node simulator/web/test/schedule.mjs`. Exits 1 on any problem.
// Same cases as brain-rs music_manager.rs and simulator/live/test_music_schedule.py.
import { readFileSync } from 'fs';
import { parseSchedule, eventDay, onAir, playsOn, localToday } from '../js/schedule.js';
import { Playlist } from '../js/music.js';

const problems = [];
const eq = (a, b, msg) => { if (JSON.stringify(a) !== JSON.stringify(b)) problems.push(`${msg}: got ${JSON.stringify(a)}, want ${JSON.stringify(b)}`); };
const D1 = '2026-12-09', D2 = '2026-12-11';
const warn = console.warn; console.warn = () => {};
const TWO = parseSchedule({ days: [D1, D2], tracks: { 'b.mp3': [D2], 'c.mp3': [D1] } });

eq(parseSchedule({ days: [D1, 'x', 5], tracks: { 'b.mp3': [D2, D2], 'c.mp3': D2, 'd.mp3': [], 'e.mp3': ['11.12'] } }), { days: [D1, D2], tracks: { 'b.mp3': [D2] } }, 'lenient parse');
eq(parseSchedule(null), { days: [], tracks: {} }, 'null');
eq(parseSchedule({ 'b.mp3': D2 }).tracks, {}, 'old from-date format not read');
console.warn = warn;
for (const [today, ev] of [['2026-12-01', D1], [D1, D1], ['2026-12-10', D1], [D2, D2], ['2027-01-01', D2]]) eq(eventDay(today, TWO.days), ev, `event day of ${today}`);
eq(eventDay(D1, []), null, 'no days');
const files = ['a.mp3', 'b.mp3', 'c.mp3'];
eq(onAir(files, TWO, D1), ['a.mp3', 'c.mp3'], 'day 1');
eq(onAir(files, TWO, D2), ['a.mp3', 'b.mp3'], 'day 2');
eq(onAir(['b.mp3'], TWO, D1), ['b.mp3'], 'nothing on air: all');
eq(playsOn(parseSchedule({}), 'b.mp3', D1), true, 'no schedule');
eq(localToday(new Date(2026, 11, 9, 23, 59)), D1, 'local date');

const repo = parseSchedule(JSON.parse(readFileSync(new URL('../../../music/schedule.json', import.meta.url))));
eq(repo.days, [D1, D2], 'repo days');
eq(playsOn(repo, '29-propellerheads-spybreak-matrix.mp3', D1), false, 'repo: track 29 not on day 1');
eq(playsOn(repo, '29-propellerheads-spybreak-matrix.mp3', D2), true, 'repo: track 29 on day 2');

// The playlist: a fight passes over candidates and tracks not on today's day; the jukebox does not.
const pl = Object.create(Playlist.prototype);
Object.assign(pl, { tracks: [...files.map((f) => ({ file: f })), { file: 'x.mp3', candidate: true }], idx: 0, schedule: TWO, day: D1, playing: false,
  isJukebox: () => false, onchange: () => {} });
pl.play = function () { this.played = this.current.file; };
eq(pl.gameFiles(), ['a.mp3', 'c.mp3'], 'gameFiles today');
eq(pl.gameFiles(D2), ['a.mp3', 'b.mp3'], 'gameFiles day 2');
pl.idx = 1; pl.toGameTrack(); eq(pl.current.file, 'c.mp3', 'day 1: b passed over');
pl.idx = 3; pl.toGameTrack(); eq(pl.current.file, 'a.mp3', 'candidate passed over, wraps');
pl.day = D2; pl.idx = 2; pl.toGameTrack(); eq(pl.current.file, 'a.mp3', 'day 2: c and the candidate passed over');
pl.idx = 0; pl.playing = true; pl.skip(); eq(pl.played, 'b.mp3', 'a fight track ends: the next one on air');
pl.idx = 1; pl.skip(); eq(pl.played, 'a.mp3', 'skip passes over day-1-only c and the candidate');
pl.isJukebox = () => true; pl.idx = 1; pl.skip(); eq(pl.played, 'c.mp3', 'jukebox: the next track whatever the day');
pl.tracks = []; pl.idx = 0; pl.toGameTrack(); eq(pl.idx, 0, 'empty playlist');

if (problems.length) { console.log('PROBLEMS:\n' + problems.join('\n')); process.exit(1); }
console.log('OK schedule');
