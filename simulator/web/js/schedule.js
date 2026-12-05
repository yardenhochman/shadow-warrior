// Which event day(s) each fight track plays on: music/schedule.json (simulator/live/music_schedule.py has the format).
//   {"days": ["2026-12-09", "2026-12-11"], "tracks": {"file.mp3": ["2026-12-11"]}}
// Unlisted tracks play every day. A date maps to the event day that has most recently started (before the first
// day: the first). If no track is on air that day, all of them play. Same rules as brain-rs music_manager.rs.
const DAY = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/;
/** A day is exactly YYYY-MM-DD (zero-padded, no sign, space or time) and a real calendar date (no 31 Feb, no month 13,
 *  no year 0); the same rule as music_schedule.py _day and brain-rs parse_day. */
export function isDay(d) {
  if (typeof d !== 'string' || !DAY.test(d)) return false;
  const [y, m, day] = d.split('-').map(Number);
  if (y < 1) return false;
  const t = new Date(0); t.setUTCFullYear(y, m - 1, day);   // setUTCFullYear: years below 100 stay as written
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === day;
}

/** Lenient read of the parsed JSON: bad entries play every day; days a track uses are added to `days`. */
export function parseSchedule(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return { days: [], tracks: {} };
  const days = new Set((Array.isArray(data.days) ? data.days : []).filter(isDay));
  const tracks = {};
  for (const [file, v] of Object.entries(data.tracks && typeof data.tracks === 'object' ? data.tracks : {})) {
    const ds = [...new Set(Array.isArray(v) ? v.filter(isDay) : [])].sort();
    if (!ds.length) { console.warn(`[music] schedule.json: ${file} has no valid day, it plays every day`); continue; }
    tracks[file] = ds; ds.forEach((d) => days.add(d));
  }
  return { days: [...days].sort(), tracks };
}

/** The event day `today` (YYYY-MM-DD) belongs to, or null without days. */
export function eventDay(today, days) {
  if (!days.length) return null;
  const past = days.filter((d) => d <= today);
  return past.length ? past[past.length - 1] : days[0];
}

export const daysOf = (sched, file) => sched.tracks[file] || sched.days;

/** Does `file` play on `today`? (The all-held-back fallback is in onAir.) */
export function playsOn(sched, file, today) {
  const d = eventDay(today, sched.days);
  return d === null || daysOf(sched, file).includes(d);
}

/** The files (in order) that play on `today`; all of them if none would. */
export function onAir(files, sched, today) {
  const keep = files.filter((f) => playsOn(sched, f, today));
  return keep.length ? keep : [...files];
}

/** Today's local date as YYYY-MM-DD. */
export function localToday(now = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}`;
}

/** From the bridge (the file it writes, SW_MUSIC_DIR aware), else the static music/schedule.json (GitHub Pages). */
export async function loadSchedule(base = '../../music/') {
  for (const url of ['/live/music-schedule?raw=1', base + 'schedule.json']) {
    try {
      const r = await fetch(url, { cache: 'no-store' });
      if (r.ok) return parseSchedule(await r.json());
    } catch { /* next source */ }
  }
  console.warn('[music] schedule.json not loaded, every track plays every day');
  return parseSchedule(null);
}
