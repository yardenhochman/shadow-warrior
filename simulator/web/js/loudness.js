// Per-track loudness gain (music/loudness.json, written by music/measure_loudness.py): every
// fight track is brought to the same perceived loudness (about -14 LUFS) by a gain in dB.
// The audio files are not changed; the player puts a GainNode with this gain after the track.
// Keyed by file name: { "07-pantera-walk.mp3": { lufs, peak_dbtp, gain_db } }.
export async function loadLoudness(base = '../../music/') {
  try {
    const r = await fetch(base + 'loudness.json', { cache: 'no-store' });
    return r.ok ? await r.json() : {};
  } catch { return {}; }
}

// Linear gain for a track; 1 (no change) when it was never measured or the entry is bad.
export function gainFor(map, file) {
  const db = map && map[file] && map[file].gain_db;
  return typeof db === 'number' && isFinite(db) ? Math.pow(10, db / 20) : 1;
}
