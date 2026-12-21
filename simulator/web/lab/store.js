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
  let version = null, online = false, polling = null, flushing = false, dirty = new Set();
  const baseTouched = new Set();   // keys whose base changed here since the last saveBase
  const cacheLost = new Set();     // keys whose cached value could not be written (quota): removed, and their stored base with it

  const api = { onRemote: () => {}, onStatus: () => {} };

  const lsGet = (k) => { try { const s = ls.getItem(k); return s == null ? undefined : JSON.parse(s); } catch { return undefined; } };
  /** A failed write (quota) removes the key's cached value and, through saveBase, its stored base: an older cached value under a newer
   *  base would send diff(newer base, older cache) and revert another device's param (card 1260). The key then has neither, like a new one. */
  const lsSet = (k, v) => {
    try {
      if (v === undefined || v === null) ls.removeItem(k); else ls.setItem(k, JSON.stringify(v));
      if (cacheLost.delete(k)) baseTouched.add(k);   // kept again: its base goes back to swlab_base with it
    } catch (e) {
      if (!cacheLost.has(k)) log(`keeping ${k} in this browser failed (${e.message}); its cached value and stored server value are dropped`);
      try { ls.removeItem(k); } catch { log(`the stale cached value of ${k} could not be removed either`); }
      cacheLost.add(k); baseTouched.add(k);
    }
  };
  const lsKeys = () => { const out = []; try { for (let i = 0; i < ls.length; i++) { const k = ls.key(i); if (k?.startsWith(PREFIX)) out.push(k); } } catch { /* none */ } return out; };
  /** The dirty keys in localStorage: every tab of this browser shares them, so a tab only adds its own and removes the ones it `cleared`
   *  (sent): a page closed with an unsent edit keeps it listed for the next page, even while another tab of the browser keeps running. */
  const lsDirty = () => { try { const d = JSON.parse(ls.getItem(DIRTY) || '[]'); return new Set(Array.isArray(d) ? d.filter((k) => typeof k === 'string') : []); } catch { return new Set(); } };
  const saveDirty = (cleared = []) => {
    const out = new Set([...lsDirty(), ...dirty]);
    for (const k of cleared) if (!dirty.has(k)) out.delete(k);
    try { if (out.size) ls.setItem(DIRTY, JSON.stringify([...out])); else ls.removeItem(DIRTY); } catch { /* not kept */ }
  };
  /** Writes the base of the keys changed here into `swlab_base`, leaving the other keys as stored (another tab's), and never the base of a
   *  key another tab left dirty: its cached value and base belong together for that tab's edit. A failed write (quota) removes swlab_base,
   *  so a stale base is never used: those keys then send whole values. */
  const saveBase = () => {
    if (!baseTouched.size) return;
    const foreign = lsDirty();
    let stored = {};
    try { const b = JSON.parse(ls.getItem(BASE) || '{}'); if (isObj(b)) for (const [k, v] of Object.entries(b)) if (k.startsWith(PREFIX) && v !== null) put(stored, k, v); } catch { /* unreadable: rewritten from this tab's */ }
    for (const k of baseTouched) { if (cacheLost.has(k)) { delete stored[k]; continue; } if (foreign.has(k) && !dirty.has(k)) continue; if (base.has(k)) put(stored, k, base.get(k)); else delete stored[k]; }
    baseTouched.clear();
    try { ls.setItem(BASE, JSON.stringify(stored)); } catch (e) { log(`keeping the server values in this browser failed (${e.message}); an offline edit will send whole values`); try { ls.removeItem(BASE); } catch { try { ls.setItem(BASE, '{}'); } catch { log('the stale server values could not be removed either'); } } }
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
    if (v === undefined || v === null) { if (base.delete(k)) baseTouched.add(k); } else if (!base.has(k) || !same(base.get(k), v)) { base.set(k, clone(v)); baseTouched.add(k); }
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
      // a page that never read the server (opened offline): read it first, so the edits are rebased on its current value (adopt), not
      // sent as a diff from a base the server may no longer hold (a wiped state)
      if (version === null) { const r = await call(''); version = r.version; const ch = adopt(r.state); if (ch.length) api.onRemote(ch); }
      const { patch, sent } = pending(keys);
      const res = Object.keys(patch).length ? await putPatch(patch) : null;
      for (const k of Object.keys(patch)) setBase(k, merge(base.get(k), patch[k]));   // what the server holds for it now, at least
      const cleared = keys.filter((k) => same(sent[k], mem.has(k) ? mem.get(k) : null));   // set again meanwhile: stays dirty
      for (const k of cleared) dirty.delete(k);
      saveDirty(cleared); saveBase(); setOnline(true);   // dirty first: saveBase skips keys still listed as dirty
      return res;
    } catch (e) {
      setOnline(false, e.message);
      log(`saving ${keys.join(', ')} to the server failed (${e.message}); kept in this browser and retried`);
    } finally { flushing = false; }
  }

  /** Apply the server's state to memory/cache; returns the keys whose value changed here. A key with a send pending keeps its local edits,
   *  merged over the server's new value (its other params follow the server). */
  function adopt(state) {
    const changed = [], foreign = lsDirty(), wiped = !Object.keys(state).length;
    for (const k of new Set([...mem.keys(), ...Object.keys(state), ...base.keys()])) {
      const v = state[k];
      if (dirty.has(k)) {   // not timers: a key flushed early (poll) whose debounce still runs has nothing unsent and follows the server
        const cur = mem.has(k) ? mem.get(k) : undefined;
        // a wiped server state: the whole local value, as when it seeds; a key another device deleted: only the edits made here
        const mine = base.has(k) && !wiped ? diff(base.get(k), cur) : cur === undefined ? null : cur;
        const next = merge(v, mine);
        setBase(k, v);
        if (!same(next, cur)) { if (next === undefined) mem.delete(k); else mem.set(k, next); lsSet(k, next); changed.push(k); }
        continue;
      }
      // another tab of this browser left an unsent edit of this key: memory follows the server, the cached value (and its base, saveBase)
      // stay that tab's, for the page that sends it
      const keepCache = foreign.has(k);
      setBase(k, v);
      if (v === undefined) { if (mem.has(k)) { mem.delete(k); if (!keepCache) lsSet(k, null); changed.push(k); } }
      else if (!mem.has(k) || !same(mem.get(k), v)) { mem.set(k, clone(v)); if (!keepCache) lsSet(k, v); changed.push(k); }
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
      try { const items = Object.fromEntries(mem); await putPatch(items); for (const [k, v] of mem) setBase(k, v); seeded = mem.size; log(`seeded the server with ${seeded} keys from this browser's localStorage (${who})`); const sent = [...dirty]; dirty.clear(); saveDirty(sent); saveBase(); }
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
  /** The unsent edit another tab of this browser left in the cached value of `k` (its cached value differs from this tab's `before`):
   *  the change from the base stored with it, or null (none, or no stored base to tell it by). */
  const foreignEdit = (k, before) => {
    const cached = lsGet(k);
    if (cached === undefined || before === undefined || same(cached, before)) return null;
    let sb;
    try { const b = JSON.parse(ls.getItem(BASE) || '{}'); if (isObj(b) && Object.hasOwn(b, k)) sb = b[k]; } catch { /* none */ }
    if (sb === undefined || sb === null) return null;
    const p = diff(sb, cached);
    return isObj(p) && !Object.keys(p).length ? null : p;
  };
  api.set = (k, v) => {
    const before = mem.has(k) ? mem.get(k) : undefined;
    let next = v === undefined || v === null ? undefined : clone(v);
    // another tab's unsent edit of this key (that tab closed, or is offline): merged under this edit, so this write of the shared cached
    // value keeps it and this tab's send carries it (card 1260); the same param changed here wins
    const theirs = foreignEdit(k, before);
    if (theirs) { next = merge(merge(before, theirs), diff(before, next)); setTimeout(() => api.onRemote([k]), 0); }
    if (next === undefined) mem.delete(k); else mem.set(k, next);
    lsSet(k, next);
    // every edit writes this tab's base with the cached value: the two belong together, so a later page (or this one reopened) diffs the
    // cached value from the server value it was made on, even if another tab wrote a newer base meanwhile (card 1260)
    baseTouched.add(k); dirty.add(k); saveBase();
    saveDirty();
    clearTimeout(timers.get(k));
    timers.set(k, setTimeout(() => { timers.delete(k); flush(); }, DEBOUNCE_MS));
  };
  api.poll = poll;          // tests, and an immediate refresh
  api.flush = flush;
  Object.defineProperties(api, { online: { get: () => online }, version: { get: () => version } });
  return api;
}
