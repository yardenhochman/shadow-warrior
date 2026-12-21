// The lab's settings store (Yarden 6.12): every `swlab:*` value lives on the PC (the bridge's /lab/state, simulator/live/lab_state.py), so the
// phone and the PC show the same settings; localStorage is only this browser's cache for when the bridge cannot be reached.
//
//   await store.init()      once, before the UI is built: loads the server's state (first run: uploads this browser's localStorage when the
//                           server holds nothing), or falls back to localStorage alone. Returns {online, seeded, note}.
//   store.get(k) / set(k, v)  synchronous, from memory (get returns a copy: callers mutate what they get). set(k, null) deletes.
//                           A set goes to localStorage at once and to the server ~300 ms after the last set of that key.
//   store.onRemote = (keys) => ...   another device changed these keys; memory and cache already hold the new values.
//   store.onStatus = (note) => ...   connection changes ('' = fine), for the lab's status line.
//
// Keys written while the server was unreachable (or whose write failed) stay in `swlab_dirty` (localStorage) and are sent on the next
// success, so an edit made offline is not lost to the server's older value.
//
// Two devices on one effect (board card 1022): the lab writes a whole object per effect (swlab:p:<effect>), so sending that object would
// drop a param another device changed meanwhile. A send is therefore a JSON merge patch (RFC 7386, {patch} on /lab/state) from the value
// this store last had from the server (`base`) to its own: only the params changed here, a removed param as an explicit null. A remote
// change that arrives while a key has a send pending is merged under the local edits (rebase), so memory shows both at once.
const PREFIX = 'swlab:';
const DIRTY = 'swlab_dirty';
const POLL_MS = 2000, DEBOUNCE_MS = 300, TIMEOUT_MS = 4000;
const NOTE_OFFLINE = 'שרת ההגדרות לא זמין: ההגדרות נשמרות רק בדפדפן הזה';

export function createStore({ url = '/lab/state', ls = globalThis.localStorage, fetchFn = (...a) => globalThis.fetch(...a), log = (m) => console.log(`[lab store] ${m}`), who = '?' } = {}) {
  const mem = new Map();
  const base = new Map();     // key -> the server's value as this store last knew it (what its patches are computed from)
  const timers = new Map();   // key -> debounce timer
  let version = null, online = false, polling = null, flushing = false, dirty = new Set();
  const api = { onRemote: () => {}, onStatus: () => {} };

  const lsGet = (k) => { try { const s = ls.getItem(k); return s == null ? undefined : JSON.parse(s); } catch { return undefined; } };
  const lsSet = (k, v) => { try { if (v === undefined || v === null) ls.removeItem(k); else ls.setItem(k, JSON.stringify(v)); } catch { /* not kept */ } };
  const lsKeys = () => { const out = []; try { for (let i = 0; i < ls.length; i++) { const k = ls.key(i); if (k?.startsWith(PREFIX)) out.push(k); } } catch { /* none */ } return out; };
  const saveDirty = () => { try { if (dirty.size) ls.setItem(DIRTY, JSON.stringify([...dirty])); else ls.removeItem(DIRTY); } catch { /* not kept */ } };
  const clone = (v) => (v === undefined ? v : JSON.parse(JSON.stringify(v)));
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
  /** The merge patch that turns `a` into `b` (undefined/null b = delete); {} when they are the same. */
  const diff = (a, b) => {
    if (b === undefined || b === null) return null;
    if (!isObj(a) || !isObj(b)) return clone(b);
    const out = {};
    for (const k of Object.keys(a)) if (!Object.hasOwn(b, k)) out[k] = null;   // own keys only: a param named `constructor` is a param
    for (const [k, v] of Object.entries(b)) if (!Object.hasOwn(a, k)) out[k] = clone(v); else if (!same(a[k], v)) out[k] = diff(a[k], v);
    return out;
  };
  /** `patch` applied to `t` (RFC 7386, the bridge's lab_state.merge_patch); undefined = deleted. Neither argument is changed. */
  const merge = (t, patch) => {
    if (patch === null) return undefined;
    if (!isObj(patch)) return clone(patch);
    const out = isObj(t) ? clone(t) : {};
    for (const [k, v] of Object.entries(patch)) { if (v === null) delete out[k]; else out[k] = merge(out[k], v); }
    return out;
  };
  const setBase = (k, v) => { if (v === undefined || v === null) base.delete(k); else base.set(k, clone(v)); };
  /** What a send of `keys` carries: the patch per key (keys with nothing to change left out) and the values it was made from. */
  const pending = (keys) => {
    const patch = {}, sent = {};
    for (const k of keys) {
      const cur = mem.has(k) ? mem.get(k) : null;
      sent[k] = cur;
      const p = base.has(k) ? diff(base.get(k), cur) : cur;   // no known server value (edited offline since load): the whole value, merged
      // nothing to send only when an object stays the same object; a new key's {} or a scalar / array turned into {} is a change
      if (!(base.has(k) && isObj(base.get(k)) && isObj(p) && !Object.keys(p).length)) patch[k] = p;
    }
    return { patch, sent };
  };
  const setOnline = (on, why) => {
    if (on === online) return;
    online = on;
    log(on ? 'server store reachable' : `server store unreachable (${why})`);
    api.onStatus(on ? '' : NOTE_OFFLINE);
  };

  async function call(path, opt = {}) {
    const ctl = new AbortController(), t = setTimeout(() => ctl.abort(), TIMEOUT_MS);
    try {
      const r = await fetchFn(url + path, { cache: 'no-store', signal: ctl.signal, ...opt });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return await r.json();
    } finally { clearTimeout(t); }
  }
  const putPatch = (patch) => call('', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ patch, who }) });

  /** Send every dirty key as a merge patch from `base`. A failure keeps them dirty for the next try. */
  async function flush() {
    if (flushing || !dirty.size) return;
    const keys = [...dirty];
    flushing = true;
    try {
      const { patch, sent } = pending(keys);
      const res = Object.keys(patch).length ? await putPatch(patch) : null;
      for (const k of Object.keys(patch)) setBase(k, merge(base.get(k), patch[k]));   // what the server holds for it now, at least
      for (const k of keys) if (same(sent[k], mem.has(k) ? mem.get(k) : null)) dirty.delete(k);  // set again meanwhile: stays dirty
      saveDirty(); setOnline(true);
      return res;
    } catch (e) {
      setOnline(false, e.message);
      log(`saving ${keys.join(', ')} to the server failed (${e.message}); kept in this browser and retried`);
    } finally { flushing = false; }
  }

  /** Apply the server's state to memory/cache; returns the keys whose value changed here. A key with a send pending keeps its local edits,
   *  merged over the server's new value (its other params follow the server). */
  function adopt(state) {
    const changed = [];
    for (const k of new Set([...mem.keys(), ...Object.keys(state), ...base.keys()])) {
      const v = state[k];
      if (dirty.has(k)) {   // not timers: a key flushed early (poll) whose debounce still runs has nothing unsent and follows the server
        const cur = mem.has(k) ? mem.get(k) : undefined;
        const mine = base.has(k) ? diff(base.get(k), cur) : cur === undefined ? null : cur;
        const next = merge(v, mine);
        setBase(k, v);
        if (!same(next, cur)) { if (next === undefined) mem.delete(k); else mem.set(k, next); lsSet(k, next); changed.push(k); }
        continue;
      }
      setBase(k, v);
      if (v === undefined) { if (mem.has(k)) { mem.delete(k); lsSet(k, null); changed.push(k); } }
      else if (!mem.has(k) || !same(mem.get(k), v)) { mem.set(k, clone(v)); lsSet(k, v); changed.push(k); }
    }
    return changed;
  }

  async function poll() {
    if (!online) { try { const r = await call(''); setOnline(true); version = r.version; const ch = adopt(r.state); await flush(); if (ch.length) api.onRemote(ch); } catch (e) { setOnline(false, e.message); } return; }
    try {
      await flush();
      const r = await call(`?since=${version}`);
      if (r.unchanged) return;
      version = r.version;
      const ch = adopt(r.state);
      if (ch.length) { log(`remote change: ${ch.join(', ')}`); api.onRemote(ch); }
    } catch (e) { setOnline(false, e.message); }
  }
  const startPolling = () => {
    if (polling) return;
    polling = setInterval(() => { if (!globalThis.document?.hidden) poll(); }, POLL_MS);
    globalThis.document?.addEventListener('visibilitychange', () => { if (!document.hidden) poll(); });
    // a page closing inside the debounce window: send what is pending now (keepalive lets the request outlive the page)
    globalThis.addEventListener?.('pagehide', () => {
      for (const [k, t] of timers) { clearTimeout(t); timers.delete(k); }
      if (!dirty.size || !online) return;
      const { patch } = pending([...dirty]);
      if (!Object.keys(patch).length) return;
      try { fetchFn(url, { method: 'PUT', keepalive: true, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ patch, who }) }); } catch { /* stays dirty */ }
    });
  };

  api.init = async () => {
    try { dirty = new Set(JSON.parse(ls.getItem(DIRTY) || '[]')); } catch { dirty = new Set(); }
    for (const k of lsKeys()) { const v = lsGet(k); if (v !== undefined) mem.set(k, v); }
    let server;
    try { server = await call(''); } catch (e) {
      online = false;
      log(`server store unreachable (${e.message}); using this browser's own settings (${mem.size} keys)`);
      startPolling();
      return { online: false, seeded: 0, note: NOTE_OFFLINE };
    }
    online = true; version = server.version;
    const have = Object.keys(server.state);
    let seeded = 0;
    if (!have.length && mem.size) {
      // first run: the server holds nothing, so whichever device opens first seeds it
      // as a merge patch, not {set}: two devices seeding at the same moment keep both devices' params of one effect
      try { const items = Object.fromEntries(mem); await putPatch(items); for (const [k, v] of mem) setBase(k, v); seeded = mem.size; log(`seeded the server with ${seeded} keys from this browser's localStorage (${who})`); dirty.clear(); saveDirty(); }
      catch (e) { setOnline(false, e.message); log(`seeding the server failed (${e.message}); will retry`); for (const k of mem.keys()) dirty.add(k); saveDirty(); }
    } else {
      // keys edited here while the server was unreachable win over its older values; everything else follows the server
      const mine = Object.fromEntries([...dirty].map((k) => [k, mem.has(k) ? mem.get(k) : null]));
      const state = { ...server.state };
      for (const k of dirty) { if (mem.has(k)) state[k] = mem.get(k); else delete state[k]; }
      dirty.clear(); mem.clear(); base.clear();
      for (const [k, v] of Object.entries(server.state)) setBase(k, v);   // an offline edit's patch is from the server's value: it wins as a whole
      for (const [k, v] of Object.entries(state)) mem.set(k, clone(v));
      for (const k of lsKeys()) if (!mem.has(k)) lsSet(k, null);
      for (const [k, v] of mem) lsSet(k, v);
      if (Object.keys(mine).length) { for (const k of Object.keys(mine)) dirty.add(k); saveDirty(); await flush(); log(`sent ${Object.keys(mine).length} keys edited while offline`); }
      else saveDirty();
    }
    startPolling();
    return { online, seeded, note: online ? '' : NOTE_OFFLINE };
  };

  api.get = (k) => { const v = mem.get(k); return v === undefined ? null : clone(v); };
  api.set = (k, v) => {
    if (v === undefined || v === null) mem.delete(k); else mem.set(k, clone(v));
    lsSet(k, v);
    dirty.add(k); saveDirty();
    clearTimeout(timers.get(k));
    timers.set(k, setTimeout(() => { timers.delete(k); flush(); }, DEBOUNCE_MS));
  };
  api.poll = poll;          // tests, and an immediate refresh
  api.flush = flush;
  Object.defineProperties(api, { online: { get: () => online }, version: { get: () => version } });
  return api;
}
