// Pure helpers for "my picks" (no DOM, no network): build the picks from a page's settings, diff, plan a revert.
// A settings object is { cfg: {key: number}, ctl: {id: bool}, str: {id: number}, vol: {mixId: number}, prefs: {name: value} }.
// The picks hold only what differs from the code defaults, so later default changes still reach everything he did not pick.
import { PICK_GROUPS } from './picks_load.js';

const same = (a, b) => a === b || (typeof a === 'number' && typeof b === 'number' && Math.abs(a - b) < 1e-9);

/** Settings -> picks: per group, only values that differ from `defaults` (same shape), keys sorted. */
export function buildPicks(cur, defaults) {
  const out = {};
  for (const g of PICK_GROUPS) {
    const c = cur[g] || {}, d = defaults[g] || {}, o = {};
    for (const k of Object.keys(c).sort()) if (k in d && !same(c[k], d[k])) o[k] = c[k];
    if (Object.keys(o).length) out[g] = o;
  }
  return out;
}

/** Differences between two picks objects, as effective values: [{group, key, from, to}] (a missing key = the default). */
export function diffPicks(saved, now, defaults) {
  const out = [];
  for (const g of PICK_GROUPS) {
    const a = saved[g] || {}, b = now[g] || {}, d = defaults[g] || {};
    for (const k of [...new Set([...Object.keys(a), ...Object.keys(b)])].sort()) {
      const from = k in a ? a[k] : d[k], to = k in b ? b[k] : d[k];
      if (!same(from, to)) out.push({ group: g, key: k, from, to });
    }
  }
  return out;
}

/** Full target settings for "Revert to saved": every known key = its pick, else its default. */
export function targetSettings(picks, defaults) {
  const out = {};
  for (const g of PICK_GROUPS) {
    out[g] = { ...(defaults[g] || {}) };
    for (const [k, v] of Object.entries(picks[g] || {})) if (k in out[g]) out[g][k] = v;
  }
  return out;
}

/** What the bridge needs to write the brain's config.yaml: every non-sim tunable with its YAML text. */
export function brainEntries(cfg, TUNABLES, fmt) {
  const out = TUNABLES.filter((t) => t.section !== 'sim' && !t.punchFx && cfg[t.key] != null).map((t) => ({
    section: t.section, key: t.key, text: fmt(t, cfg[t.key]), def_text: fmt(t, t.def), changed: fmt(t, cfg[t.key]) !== fmt(t, t.def),
  }));
  // the led.punch_fx tunables (config.js `punchFx`: the open choices for 7.12) are one brain key, a YAML map of the changed ones
  const pfx = TUNABLES.filter((t) => t.punchFx && cfg[t.key] != null && fmt(t, cfg[t.key]) !== fmt(t, t.def)).map((t) => `${t.punchFx}: ${fmt(t, cfg[t.key])}`);
  if (TUNABLES.some((t) => t.punchFx)) out.push({ section: 'led', key: 'punch_fx', text: `{${pfx.join(', ')}}`, def_text: '{}', changed: pfx.length > 0 });
  return out;
}

const GROUP_NAME = { cfg: 'setting', ctl: 'switch', str: 'strength', vol: 'volume', prefs: 'pref' };
export const groupName = (g) => GROUP_NAME[g] || g;
/** One line for a change list: "setting beat_dance: 5 -> 2". */
export function changeLine(c) {
  const f = (v) => (typeof v === 'boolean' ? (v ? 'on' : 'off') : v == null ? 'default' : v === '' ? 'none' : typeof v === 'number' ? String(Math.round(v * 1000) / 1000) : v);
  return `${groupName(c.group)} ${c.key}: ${f(c.from)} → ${f(c.to)}`;
}
