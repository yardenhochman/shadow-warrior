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
//
// `base` is kept in localStorage too (`swlab_base`, board card 1260): a page that opens while the bridge is unreachable, or that closed
// with an unsent edit, still knows the server value its edits were made on, so the reconnect sends only those edits (merged over the
// server's current value) instead of the whole cached object, which would revert a param another device changed meanwhile.
const PREFIX = 'swlab:';
const DIRTY = 'swlab_dirty', BASE = 'swlab_base';
const POLL_MS = 2000, DEBOUNCE_MS = 300, TIMEOUT_MS = 4000;
const NOTE_OFFLINE = 'שרת ההגדרות לא זמין: ההגדרות נשמרות רק בדפדפן הזה';

export function createStore({ url = '/lab/state', ls = globalThis.localStorage, fetchFn = (...a) => globalThis.fetch(...a), log = (m) => console.log(`[lab store] ${m}`), who = '?' } = {}) {
  const mem = new Map();
  const base = new Map();     // key -> the server's value as this store last knew it (what its patches are computed from)
  const timers = new Map();   // key -> debounce timer
  let version = null, online = false, polling = null, flushing = false, dirty = new Set(), baseChanged = false;
  const api = { onRemote: () => {}, onStatus: () => {} };

  const lsGet = (k) => { try { const s = ls.getItem(k); return s == null ? undefined : JSON.parse(s); } catch { return undefined; } };
  const lsSet = (k, v) => { try { if (v === undefined || v === null) ls.removeItem(k); else ls.setItem(k, JSON.stringify(v)); } catch { /* not kept */ } };
  const lsKeys = () => { const out = []; try { for (let i = 0; i < ls.length; i++) { const k = ls.key(i); if (k?.startsWith(PREFIX)) out.push(k); } } catch { /* none */ } return out; };
  const saveDirty = () => { try { if (dirty.size) ls.setItem(DIRTY, JSON.stringify([...dirty])); else ls.removeItem(DIRTY); } catch { /* not kept */ } };
  /** The persisted base; a write that fails (quota) removes the old one, so a stale base is never used: those keys send whole values. */
  const saveBase = () => {
    if (!baseChanged) return;
    baseChanged = false;
    try { ls.setItem(BASE, JSON.stringify(Object.fromEntries(base))); } catch (e) { log(`keeping the server values in this browser failed (${e.message}); an offline edit will send whole values`); try { ls.removeItem(BASE); } catch { /* none */ } }
  };
  const clone = (v) => (v === undefined ? v : JSON.parse(JSON.stringify(v)));
  /** o[k] = v as an own data property: a plain assignment of `__proto__` sets the prototype and the param was dropped (card 1260). */
  const put = (o, k, v) => { Object.defineProperty(o, k, { value: v, writable: true, enumerable: true, configurable: true }); };
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
  /** The merge patch that turns `a` into `b` (undefined/null b = delete); {} when they are the same. */
  const diff = (a, b) => {
    if (b === undefined || b === null) return null;
    if (!isObj(a) || !isObj(b)) return clone(b);
    const out = {};
    for (const k of Object.keys(a)) if (!Object.hasOwn(b, k)) put(out, k, null);   // own keys only: a param named `constructor` is a param
    for (const [k, v] of Object.entries(b)) if (!Object.hasOwn(a, k)) put(out, k, clone(v)); else if (!same(a[k], v)) put(out, k, diff(a[k], v));
    return out;
  };
  /** `patch` applied to `t` (RFC 7386, the bridge's lab_state.merge_patch); undefined = deleted. Neither argument is changed. */
  const merge = (t, patch) => {
    if (patch === null) return undefined;
    if (!isObj(patch)) return clone(patch);
    const out = isObj(t) ? clone(t) : {};
    for (const [k, v] of Object.entries(patch)) { if (v === null) delete out[k]; else put(out, k, merge(Object.hasOwn(out, k) ? out[k] : undefined, v)); }
    return out;
  };
  const setBase = (k, v) => {
    if (v === undefined || v === null) { if (base.delete(k)) baseChanged = true; } else if (!base.has(k) || !same(base.get(k), v)) { base.set(k, clone(v)); baseChanged = true; }
  };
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
      saveBase(); saveDirty(); setOnline(true);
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
    saveBase();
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
    try {   // the server values this browser's edits were made on (card 1260); unreadable: none, the dirty keys then send whole values
      const b = JSON.parse(ls.getItem(BASE) || '{}');
      if (isObj(b)) for (const [k, v] of Object.entries(b)) if (k.startsWith(PREFIX) && v !== null) base.set(k, v);
    } catch (e) { log(`the stored server values (${BASE}) are unreadable (${e.message}); offline edits send whole values`); }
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
      try { const items = Object.fromEntries(mem); await putPatch(items); for (const [k, v] of mem) setBase(k, v); saveBase(); seeded = mem.size; log(`seeded the server with ${seeded} keys from this browser's localStorage (${who})`); dirty.clear(); saveDirty(); }
      catch (e) { setOnline(false, e.message); log(`seeding the server failed (${e.message}); will retry`); for (const k of mem.keys()) dirty.add(k); saveDirty(); }
    } else {
      // keys edited here while the server was unreachable: their changes since the server value they were made on (base) are merged over
      // the server's current value and sent; a key with no known base merges its whole cached value. Everything else follows the server.
      const offline = dirty.size;
      adopt(server.state);
      for (const k of lsKeys()) if (!mem.has(k)) lsSet(k, null);
      saveDirty();
      if (offline) { await flush(); log(`sent ${offline} keys edited while offline`); }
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
