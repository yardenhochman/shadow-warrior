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
// success, so an edit made offline is not lost to the server's older value. Remote changes never overwrite a key with a send pending.
const PREFIX = 'swlab:';
const DIRTY = 'swlab_dirty';
const POLL_MS = 2000, DEBOUNCE_MS = 300, TIMEOUT_MS = 4000;
const NOTE_OFFLINE = 'שרת ההגדרות לא זמין: ההגדרות נשמרות רק בדפדפן הזה';

export function createStore({ url = '/lab/state', ls = globalThis.localStorage, fetchFn = (...a) => globalThis.fetch(...a), log = (m) => console.log(`[lab store] ${m}`), who = '?' } = {}) {
  const mem = new Map();
  const timers = new Map();   // key -> debounce timer
  let version = null, online = false, polling = null, flushing = false, dirty = new Set();
  const api = { onRemote: () => {}, onStatus: () => {} };

  const lsGet = (k) => { try { const s = ls.getItem(k); return s == null ? undefined : JSON.parse(s); } catch { return undefined; } };
  const lsSet = (k, v) => { try { if (v === undefined || v === null) ls.removeItem(k); else ls.setItem(k, JSON.stringify(v)); } catch { /* not kept */ } };
  const lsKeys = () => { const out = []; try { for (let i = 0; i < ls.length; i++) { const k = ls.key(i); if (k?.startsWith(PREFIX)) out.push(k); } } catch { /* none */ } return out; };
  const saveDirty = () => { try { if (dirty.size) ls.setItem(DIRTY, JSON.stringify([...dirty])); else ls.removeItem(DIRTY); } catch { /* not kept */ } };
  const clone = (v) => (v === undefined ? v : JSON.parse(JSON.stringify(v)));
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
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
  const put = (items) => call('', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ set: items, who }) });

  /** Send every dirty key (the whole current values). A failure keeps them dirty for the next try. */
  async function flush() {
    if (flushing || !dirty.size) return;
    const keys = [...dirty];
    flushing = true;
    try {
      const items = Object.fromEntries(keys.map((k) => [k, mem.has(k) ? mem.get(k) : null]));
      const res = await put(items);
      for (const k of keys) if (same(items[k], mem.has(k) ? mem.get(k) : null)) dirty.delete(k);  // set again meanwhile: stays dirty
      saveDirty(); setOnline(true);
      return res;
    } catch (e) {
      setOnline(false, e.message);
      log(`saving ${keys.join(', ')} to the server failed (${e.message}); kept in this browser and retried`);
    } finally { flushing = false; }
  }

  /** Apply the server's state to memory/cache; returns the keys whose value changed here. Keys with a send pending keep the local value. */
  function adopt(state) {
    const changed = [];
    for (const k of new Set([...mem.keys(), ...Object.keys(state)])) {
      if (dirty.has(k) || timers.has(k)) continue;
      const v = state[k];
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
      try { fetchFn(url, { method: 'PUT', keepalive: true, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ set: Object.fromEntries([...dirty].map((k) => [k, mem.has(k) ? mem.get(k) : null])), who }) }); } catch { /* stays dirty */ }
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
      try { const items = Object.fromEntries(mem); await put(items); seeded = mem.size; log(`seeded the server with ${seeded} keys from this browser's localStorage (${who})`); dirty.clear(); saveDirty(); }
      catch (e) { setOnline(false, e.message); log(`seeding the server failed (${e.message}); will retry`); for (const k of mem.keys()) dirty.add(k); saveDirty(); }
    } else {
      // keys edited here while the server was unreachable win over its older values; everything else follows the server
      const mine = Object.fromEntries([...dirty].map((k) => [k, mem.has(k) ? mem.get(k) : null]));
      const state = { ...server.state };
      for (const k of dirty) { if (mem.has(k)) state[k] = mem.get(k); else delete state[k]; }
      dirty.clear(); mem.clear();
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
