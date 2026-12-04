// Voice bank: openly licensed recordings of shouts, speech, crowds and cheering (sounds/voice-bank/,
// fetched by sounds/voice-bank/fetch.sh, audio not in git). Pure: no DOM, no WebAudio, so the Shout pad
// (shout_pad_ui.js) and node tools/tests share it.

export const BANK_BASE = '../../sounds/voice-bank/';   // relative to simulator/web/ when the repo root is served
/** fetch.sh normalises every clip to this RMS (dBFS), so a gain of (padDb - BANK_RMS_DB) plays it at padDb. */
export const BANK_RMS_DB = -20;
export const CLASSES = ['shout', 'speech', 'crowd', 'cheer'];
export const CLASS_LABELS = { shout: 'Shout', speech: 'Speech', crowd: 'Crowd', cheer: 'Cheer' };
export const FETCH_HINT = 'run sounds/voice-bank/fetch.sh in the repo (needs curl and ffmpeg) and serve the repo root';

/** manifest.tsv text -> [{id, class, voice, start, dur, url, page, license, author, note}]; skips the header and comments. */
export function parseManifest(text) {
  const out = [];
  for (const line of String(text).split('\n')) {
    if (!line.trim() || line.startsWith('#') || line.startsWith('id\t')) continue;
    const [id, cls, voice, start, dur, url, page, license, author, note] = line.split('\t');
    if (!id || !CLASSES.includes(cls)) continue;
    out.push({ id, class: cls, voice, start: +start || 0, dur: dur === '-' ? null : +dur, url, page, license, author, note: note || '' });
  }
  return out;
}

export const clipPath = (id, base = BANK_BASE) => `${base}clips/${id}.wav`;

/**
 * Load the manifest and probe which clips are present. `fetchFn(url, init)` is window.fetch (or a stub).
 * Returns {clips: [...entries with present:bool], missing: n, error: string|null, hint}. Never throws:
 * no manifest or no clips is a state the UI explains, not a crash.
 */
export async function loadBank(fetchFn, base = BANK_BASE) {
  let entries;
  try {
    const r = await fetchFn(`${base}manifest.tsv`);
    if (!r.ok) return { clips: [], missing: 0, error: `manifest not found (${r.status}): serve the repo root`, hint: FETCH_HINT };
    entries = parseManifest(await r.text());
  } catch (e) {
    return { clips: [], missing: 0, error: `manifest not reachable: ${e.message || e}`, hint: FETCH_HINT };
  }
  const clips = await Promise.all(entries.map(async (c) => {
    try { const r = await fetchFn(clipPath(c.id, base), { method: 'HEAD' }); return { ...c, present: !!r.ok }; } catch { return { ...c, present: false }; }
  }));
  const missing = clips.filter((c) => !c.present).length;
  const error = !clips.length ? 'manifest is empty' : missing === clips.length ? 'no clips downloaded yet' : null;
  return { clips, missing, error, hint: missing ? FETCH_HINT : '' };
}

/** Clips of one class that are present. */
export const byClass = (clips, cls) => clips.filter((c) => c.class === cls && c.present);

/** One-line attribution for a clip (licences need it). */
export const attribution = (c) => `"${c.note || c.id}" by ${c.author || 'unknown'}, ${c.license} (${c.page})`;

/**
 * Pad level (dBFS RMS wanted) -> clip gain in dB, capped so the clip peak (linear, 0..1) stays at or below
 * full scale. Returns {gainDb, capped}.
 */
export function clipGain(padDb, peak = 0.89) {
  const want = padDb - BANK_RMS_DB;
  const max = peak > 0 ? -20 * Math.log10(peak) : Infinity;
  return want > max ? { gainDb: max, capped: true } : { gainDb: want, capped: false };
}

/**
 * A seamless loop of one channel: the last `fadeS` seconds are blended (equal power) into the first `fadeS`, and the
 * tail is dropped, so the wrap-around from the end to the start continues the audio instead of jumping. Returns a
 * new Float32Array, `fade` samples shorter (the fade is capped at a third of the clip).
 */
export function crossfadeLoop(x, sampleRate, fadeS = 0.15) {
  const f = Math.min(Math.round(fadeS * sampleRate), Math.floor(x.length / 3));
  if (f < 2) return Float32Array.from(x);
  const m = x.length - f, y = new Float32Array(m);
  y.set(x.subarray(0, m));
  for (let i = 0; i < f; i++) { const t = (i / f) * Math.PI / 2; y[i] = x[i] * Math.sin(t) + x[m + i] * Math.cos(t); }
  return y;
}
