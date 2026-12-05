// Yarden's saved picks (simulator/web/picks.json, written by "Save my picks" through the bridge, simulator/live/picks.py).
// Load order everywhere: code defaults (config.js / controls.js / sfx.js) -> picks.json -> this browser's own saved values
// (localStorage; for the PC engine these are the live overrides). A fresh browser profile, a new machine or the station
// sim therefore starts from his picks. `?picks=0` ignores the file (tests of the plain defaults).
// No file, no network (node tools, GitHub Pages) or bad JSON: empty picks, the page works as before.
export const PICK_GROUPS = ['cfg', 'ctl', 'str', 'vol', 'prefs'];

/** A clean copy: only known groups and plain values. */
export function cleanPicks(o) {
  const out = { cfg: {}, ctl: {}, str: {}, vol: {}, prefs: {} };
  if (!o || typeof o !== 'object') return out;
  for (const g of PICK_GROUPS) {
    const d = o[g];
    if (!d || typeof d !== 'object') continue;
    for (const [k, v] of Object.entries(d)) {
      if (typeof v === 'boolean' || typeof v === 'string' || (typeof v === 'number' && Number.isFinite(v))) out[g][k] = v;
    }
  }
  return out;
}

async function load() {
  try {
    if (typeof location === 'undefined' || typeof fetch !== 'function') return cleanPicks(null);
    if (new URLSearchParams(location.search).get('picks') === '0') return cleanPicks(null);
    const r = await fetch(new URL('../picks.json', import.meta.url), { cache: 'no-store' });
    if (!r.ok) return cleanPicks(null);
    return cleanPicks(await r.json());
  } catch (e) {
    console.warn('picks.json not loaded:', e?.message || e);
    return cleanPicks(null);
  }
}

/** The picks as they were in the file when this page loaded. */
export const PICKS = await load();
