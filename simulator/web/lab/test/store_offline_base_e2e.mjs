// Independent edge tests (21.12) of the persisted base (swlab_base, board card 1260) in the lab store, against a real SCRATCH bridge
// (picks_safety.mjs startScratchBridge: own state dir, never 8091 / 19400 / ~/.local/state/sw-bridge). No browser: store instances with a fake
// localStorage and a fetch wrapper (down / lost answer). Modelled on store_merge_verify_e2e.mjs. Run:
//   node simulator/web/lab/test/store_offline_base_e2e.mjs      (no PLAYWRIGHT_CORE / CHROMIUM needed)
// Every check states its expected behaviour. A FAIL names the defect; a NOTE line is a documented limit that is not counted as a failure.
//   1. two tabs of one browser sharing one localStorage (swlab_base / swlab_dirty / the cached value overwritten by the other tab)
//   2. the server's key deleted / the whole server wiped (seeding path) while the key is dirty
//   3. a dirty key deleted offline; a scalar / array / falsy top-level value edited offline
//   4. localStorage quota: the swlab_base write throws (the stale base must not be used)
//   5. swlab_base holding non-swlab keys, nulls, wrong shapes
//   6. the same param changed by both devices (later write wins), a lost answer of the reconnect PUT, a second offline round
//   7. __proto__ nested (sceneov style) offline edit; `swlab:__proto__` as a top-level key
// A bug this still misses: a real browser's storage events / tab timers (store_e2e.mjs) and a real quota limit (the throw is simulated).
import net from 'net';
import { createStore } from '../store.js';
import { startScratchBridge } from '../../test/picks_safety.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const problems = [];
const check = (ok, msg) => { if (!ok) problems.push(msg); console.log(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); return ok; };
const note = (msg) => console.log(`NOTE ${msg}`);
const until = async (fn, ms = 8000, step = 100) => { const t0 = Date.now(); let v; while (Date.now() - t0 < ms) { try { v = await fn(); if (v) return v; } catch { /* retry */ } await sleep(step); } return v; };
const canon = (v) => (Array.isArray(v) ? v.map(canon) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canon(v[k])])) : v);
const same = (a, b) => JSON.stringify(canon(a)) === JSON.stringify(canon(b));
const J = (v) => JSON.stringify(v);
const freePort = () => new Promise((res, rej) => {
  const tryPort = (p) => { if (p > 18999) return rej(new Error('no free port in 18911-18999')); const s = net.createServer(); s.once('error', () => tryPort(p + 1)); s.listen(p, '127.0.0.1', () => s.close(() => res(p))); };
  tryPort(18911 + Math.floor(Math.random() * 60));
});
globalThis.setInterval = () => 0;              // every poll / flush here is explicit
globalThis.addEventListener = () => {};

let bridge = null, URL = '';
const server = async () => (await fetch(URL)).json();
const sv = async (k) => (await server()).state[k];
const put = async (body) => (await fetch(URL, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })).json();
function fakeLs({ failKey = null } = {}) {   // failKey: a key whose setItem throws (quota), settable later via ls.failKey
  const m = new Map();
  const ls = { failKey, getItem: (k) => (m.has(k) ? m.get(k) : null), setItem(k, v) { if (ls.failKey === k) throw new Error('QuotaExceededError'); m.set(k, String(v)); }, removeItem: (k) => m.delete(k), key: (i) => [...m.keys()][i] ?? null, get length() { return m.size; }, raw: m };
  return ls;
}
async function device(who, { ls = fakeLs(), down = false } = {}) {
  const nt = { down, loseAnswer: false, log: [] };
  const fetchFn = async (u, o = {}) => {
    const method = o.method || 'GET';
    nt.log.push({ method, body: o.body });
    if (nt.down) throw new Error('network down');
    const r = await fetch(u, o);
    if (method === 'PUT' && nt.loseAnswer) { nt.loseAnswer = false; throw new Error('answer lost'); }
    return r;
  };
  const s = createStore({ url: URL, ls, who, fetchFn, log: (m) => console.log(`    ${who}: ${m}`) });
  const r = await s.init();
  return Object.assign(s, { who, ls, nt, initResult: r, puts: () => nt.log.filter((x) => x.method === 'PUT') });
}
const putParam = (st, key, k, v) => { const o = st.get(key) || {}; if (v === undefined) delete o[k]; else o[k] = v; st.set(key, o); };
const settle = (...stores) => until(async () => {
  for (const s of stores) { await s.flush(); await s.poll(); }
  const state = (await server()).state;
  return stores.every((s) => Object.keys(state).every((k) => same(s.get(k), state[k])));
}, 10000, 200);
const baseOf = (ls) => JSON.parse(ls.getItem('swlab_base') || 'null');

let exitCode = 1;
try {
  bridge = await startScratchBridge({ port: await freePort() });
  URL = `${bridge.url}lab/state`;
  if ((await server()).version !== 0) throw new Error('the scratch bridge does not start with an empty lab state');

  // ---- 1. two tabs of one browser: one localStorage, two stores
  {
    const K = 'swlab:p:tabs';
    await put({ set: { [K]: { a: 1, b: 2 } } });
    const ls = fakeLs();
    const A = await device('tabA', { ls }), B = await device('tabB', { ls });
    A.nt.down = true; putParam(A, K, 'a', 10); await A.flush();           // tab A goes offline and edits a (unsent): swlab_dirty = [K]
    check(JSON.parse(ls.getItem('swlab_dirty')).includes(K) && same(JSON.parse(ls.getItem(K)), { a: 10, b: 2 }), 'tabs 1: A holds an unsent edit in the shared localStorage');
    await put({ patch: { [K]: { b: 20 } } });                              // another device changes b
    await B.poll();                                                        // tab B (online, clean) adopts the server value into the SAME localStorage
    const cached = JSON.parse(ls.getItem(K));
    // store.js keeps A's cached value AND its base (they belong together for A's diff); B's memory follows the server
    check(same(cached, { a: 10, b: 2 }) && same(baseOf(ls)?.[K], { a: 1, b: 2 }) && same(B.get(K), { a: 1, b: 20 }),
      `tabs 1: tab B's adopt must not overwrite tab A's unsent edit or its base in the shared storage (swlab_dirty still names the key); cache now ${J(cached)}, base ${J(baseOf(ls)?.[K])}, B ${J(B.get(K))}`);
    // A's tab closes; the browser reopens offline: the edit must still be there and, once online, reach the server without reverting b
    const A2 = await device('tabA-reopen', { ls, down: true });
    check(same(A2.get(K), { a: 10, b: 20 }) || same(A2.get(K), { a: 10, b: 2 }), `tabs 1: the reopened page still shows a=10 (${J(A2.get(K))})`);
    A2.nt.down = false; await settle(A2);
    check(same(await sv(K), { a: 10, b: 20 }), `tabs 1: after reconnect the server holds a=10 AND the other device's b=20 (${J(await sv(K))})`);
  }

  // ---- 1b. two tabs, both with edits on different params while offline; both reconnect: all three params survive
  {
    const K = 'swlab:p:tabs2';
    await put({ set: { [K]: { a: 1, b: 2, c: 3 } } });
    const ls = fakeLs();
    const A = await device('t2A', { ls, down: true }), B = await device('t2B', { ls, down: true });   // both start offline on the shared storage
    putParam(A, K, 'a', 10); putParam(B, K, 'b', 20);                       // B's cached copy has no a=10: whole-value last write in the cache
    A.nt.down = B.nt.down = false; await settle(A, B);
    const s = await sv(K);
    check(s && s.a === 10 && s.b === 20 && s.c === 3, `tabs 2: edits of two offline tabs of one browser both reach the server (${J(s)}; expected a=10 b=20 c=3)`);
  }

  // ---- 2. server key deleted / server wiped while the key is dirty
  {
    const K = 'swlab:p:gone', K2 = 'swlab:p:other';
    await put({ set: { [K]: { a: 1, b: 2 }, [K2]: { z: 1 } } });
    const ls = fakeLs();
    const x = await device('x2', { ls });
    x.nt.down = true; putParam(x, K, 'a', 5); await x.flush();
    await put({ key: K, value: null });                                    // another device deleted the key
    const x2 = await device('x2r', { ls, down: true }); x2.nt.down = false; await settle(x2);
    check(same(await sv(K), { a: 5 }) && same(x2.get(K), { a: 5 }), `server key deleted meanwhile: only the own edit is sent, nothing is resurrected (${J(await sv(K))}; expected {a:5})`);
    check(same(await sv(K2), { z: 1 }), 'the untouched key keeps its value');

    // the server wiped entirely (state file lost): the seeding path takes the whole cached state
    const K3 = 'swlab:p:wipe';
    await put({ set: { [K3]: { a: 1, b: 2 } } });
    const ls3 = fakeLs();
    const w = await device('w2', { ls: ls3 });
    w.nt.down = true; putParam(w, K3, 'a', 7); await w.flush();
    const wipe = await put({ set: Object.fromEntries(Object.keys((await server()).state).map(() => [])) }).catch(() => null);   // no-op body (refused), real wipe below
    for (const k of Object.keys((await server()).state)) await put({ key: k, value: null });
    check(Object.keys((await server()).state).length === 0, 'the server is empty now (wiped through null deletes)');
    const w2 = await device('w2r', { ls: ls3, down: true }); w2.nt.down = false; await settle(w2);
    check(same(await sv(K3), { a: 7, b: 2 }), `server wiped, page started OFFLINE with a dirty key, reconnect through poll: the whole cached value comes back (store.js adopt dirty branch sends only the edit when the server has no value) (${J(await sv(K3))}; expected {a:7,b:2})`);
    // the same wipe, but the page reopens ONLINE (init's seeding path): the whole cached value comes back
    const K4 = 'swlab:p:wipe2';
    await put({ set: { [K4]: { a: 1, b: 2 } } });
    const ls4 = fakeLs();
    const v = await device('v2', { ls: ls4 });
    v.nt.down = true; putParam(v, K4, 'a', 7); await v.flush();
    for (const k of Object.keys((await server()).state)) await put({ key: k, value: null });
    const v2 = await device('v2r', { ls: ls4 });
    check(same(await sv(K4), { a: 7, b: 2 }), `server wiped, page reopened ONLINE with a dirty key: seeding restores the whole cached value (${J(await sv(K4))}; expected {a:7,b:2})`);
    check(!ls3.getItem('swlab_dirty') || JSON.parse(ls3.getItem('swlab_dirty')).length === 0, `after seeding swlab_dirty is empty (${ls3.getItem('swlab_dirty')})`);
    const bb = baseOf(ls3);
    check(bb && same(bb[K3], { a: 7, b: 2 }), `after seeding the persisted base holds the seeded value (${J(bb?.[K3])})`);
  }

  // ---- 3. delete / scalar / array / falsy values edited offline
  {
    const KD = 'swlab:p:del', KS = 'swlab:v:sc', KA = 'swlab:v:ar', KF = 'swlab:v:zero', KE = 'swlab:v:empty', KO = 'swlab:v:fals';
    await put({ set: { [KD]: { a: 1 }, [KS]: 5, [KA]: [1, 2], [KF]: 3, [KE]: 'x', [KO]: true } });
    const ls = fakeLs();
    const x = await device('x3', { ls });
    x.nt.down = true;
    x.set(KD, null); x.set(KS, 7); x.set(KA, [1, 3]); x.set(KF, 0); x.set(KE, ''); x.set(KO, false);
    await x.flush();
    await put({ patch: { [KD]: { a: 2 } } });                              // another device changed the key this one deleted: later write (the delete) wins
    const y = await device('x3r', { ls, down: true });
    check(y.get(KD) === null && y.get(KS) === 7 && same(y.get(KA), [1, 3]) && y.get(KF) === 0 && y.get(KE) === '' && y.get(KO) === false,
      `offline-restart keeps scalars, falsy values and the delete (${J([y.get(KD), y.get(KS), y.get(KA), y.get(KF), y.get(KE), y.get(KO)])})`);
    y.nt.down = false; await settle(y);
    const st = (await server()).state;
    check(!(KD in st) && st[KS] === 7 && same(st[KA], [1, 3]) && st[KF] === 0 && st[KE] === '' && st[KO] === false,
      `reconnect: delete, scalar, array and falsy edits all reach the server (${J([st[KD], st[KS], st[KA], st[KF], st[KE], st[KO]])})`);
    // a key created and deleted again offline that never existed anywhere
    const z = await device('z3', { down: true }); z.set('swlab:p:ghost', { a: 1 }); z.set('swlab:p:ghost', null); z.nt.down = false; await settle(z);
    check(!('swlab:p:ghost' in (await server()).state), 'a key created and deleted offline never appears on the server');
  }

  // ---- 4. quota: the swlab_base write throws
  {
    const K = 'swlab:p:quota';
    await put({ set: { [K]: { a: 1, b: 2 } } });
    const ls = fakeLs();
    const x = await device('x4', { ls });
    check(same(baseOf(ls)?.[K], { a: 1, b: 2 }), 'quota: the base is persisted while storage works');
    ls.failKey = 'swlab_base';                                             // storage full for the base from now on
    await put({ patch: { [K]: { b: 20 } } });
    await x.poll();                                                        // adopts b=20: the base write throws
    check(baseOf(ls) === null, `quota: a failed base write leaves NO stale base behind (swlab_base is ${ls.getItem('swlab_base')})`);
    await put({ patch: { [K]: { b: 30 } } });                              // another device moves b on
    x.nt.down = true; putParam(x, K, 'a', 5); await x.flush();
    ls.failKey = null;
    const x2 = await device('x4r', { ls, down: true }); x2.nt.down = false; await settle(x2);
    const s = await sv(K);
    check(s && s.a === 5 && s.b !== 2, `quota: with no usable base the reconnect never reverts b to the stale 2 (${J(s)})`);
    if (s && s.b === 20) note(`quota: degraded mode sends the whole cached value, so b=30 (other device, never seen here) became ${s.b}; documented in store.js saveBase ("an offline edit will send whole values")`);
    // the quota error must not break normal operation: setItem for the base throws on every write, store still syncs
    ls.failKey = 'swlab_base';
    const k2 = 'swlab:p:quota2'; await put({ set: { [k2]: { p: 1 } } });
    const y = await device('y4', { ls }); putParam(y, k2, 'p', 2); await y.flush();
    check(same(await sv(k2), { p: 2 }), 'quota: with a failing base write online syncing still works');
    // saveBase's removeItem also failing: the stale base would stay -> must not be used for a wrong diff
    const ls5 = fakeLs(); const kq = 'swlab:p:quota3';
    await put({ set: { [kq]: { a: 1, b: 2 } } });
    const q = await device('q4', { ls: ls5 });
    ls5.failKey = 'swlab_base'; const origRemove = ls5.removeItem; ls5.removeItem = (k) => { if (k === 'swlab_base') throw new Error('remove failed'); return origRemove(k); };
    await put({ patch: { [kq]: { b: 20 } } }); await q.poll();             // cache now b=20, persisted base still {a:1,b:2} (stale, undeletable)
    await put({ patch: { [kq]: { b: 30 } } });
    q.nt.down = true; putParam(q, kq, 'a', 9); await q.flush();
    ls5.failKey = null; ls5.removeItem = origRemove;
    const q2 = await device('q4r', { ls: ls5, down: true }); q2.nt.down = false; await settle(q2);
    const sq = await sv(kq);
    // not fixable: storage that refuses every write AND the removal of swlab_base keeps the stale base for the next page (store.js logs it);
    // a real quota error lets the '{}' fallback through. Documented, not a check.
    check(sq && sq.a === 9, `quota: setItem AND removeItem failing: the edit still arrives (${J(sq)})`);
    if (sq && sq.b !== 30) note(`quota: storage refusing every write and the removal of swlab_base: the stale base sent a false b change (${J(sq)}); store.js logs it`);
  }

  // ---- 5. swlab_base with junk
  {
    const K = 'swlab:p:junk';
    await put({ set: { [K]: { a: 1, b: 2 } } });
    const ls = fakeLs();
    await device('x5', { ls });
    ls.setItem('swlab_base', J({ [K]: { a: 1, b: 2 }, evil: { x: 1 }, 'other:key': 5, 'swlab:nul': null, 'swlab:str': 'text', 'swlab:arr': [1] }));
    await put({ patch: { [K]: { b: 20 } } });
    const x = await device('x5r', { ls, down: true }); putParam(x, K, 'a', 9);
    x.nt.down = false; await settle(x);
    check(same(await sv(K), { a: 9, b: 20 }), `junk base: still a merge patch over the server value (${J(await sv(K))})`);
    const st = (await server()).state;
    check(!('evil' in st) && !('other:key' in st) && !('swlab:nul' in st) && !('swlab:str' in st) && !('swlab:arr' in st), `junk base: no foreign / null / phantom key reaches the server (${Object.keys(st).filter((k) => /evil|other|nul|str|arr/.test(k)).join(',') || 'none'})`);
    const bb = baseOf(ls);
    check(bb && !('evil' in bb) && !('other:key' in bb) && !('swlab:nul' in bb), `junk base: rewritten without the junk (${J(Object.keys(bb || {}))})`);
    for (const raw of ['[]', '"x"', '5', 'null', 'true', '{"swlab:p:junk": 7}']) {
      const l = fakeLs(); l.setItem('swlab_base', raw); l.setItem(K, J({ a: 9, b: 2 })); l.setItem('swlab_dirty', J([K]));
      let r; try { r = await device('j5', { ls: l, down: true }); r.nt.down = false; await settle(r); check(!!(await sv(K)) && (await sv(K)).a === 9, `junk base ${raw}: store starts and the edit a=9 is sent (${J(await sv(K))})`); await put({ patch: { [K]: { a: 1 } } }); } catch (e) { check(false, `junk base ${raw}: crashed ${e.message}`); }
    }
    // base for a key the server never had / a dirty key id that is not in swlab_base and not in the cache
    const l = fakeLs(); l.setItem('swlab_dirty', J(['swlab:p:nothere', 'notswlab'])); const r = await device('j5b', { ls: l, down: true });
    r.nt.down = false; await settle(r);
    check(!('notswlab' in (await server()).state), 'a dirty id that is not a swlab key never reaches the server (and does not wedge the store)');
  }

  // ---- 6. same-param conflict, lost answer, second offline round
  {
    const K = 'swlab:p:conf';
    await put({ set: { [K]: { a: 1, b: 2 } } });
    const ls = fakeLs();
    const x = await device('x6', { ls });
    x.nt.down = true; putParam(x, K, 'a', 100); await x.flush();
    await put({ patch: { [K]: { a: 50, b: 60 } } });                       // another device changes the same param a and also b
    const y = await device('x6r', { ls, down: true }); y.nt.down = false; await settle(y);
    check(same(await sv(K), { a: 100, b: 60 }), `same param on both devices: the offline edit (later write) wins, the other device's b stays (${J(await sv(K))})`);

    // lost answer of the reconnect PUT: the retried patch must not undo b that another device changes in between
    const K2 = 'swlab:p:lost';
    await put({ set: { [K2]: { a: 1, b: 2 } } });
    const ls2 = fakeLs();
    const p = await device('p6', { ls: ls2 }); p.nt.down = true; putParam(p, K2, 'a', 5); await p.flush();
    const p2 = await device('p6r', { ls: ls2, down: true });
    p2.nt.down = false; p2.nt.loseAnswer = true; await p2.flush();         // the PUT lands, the answer is lost: still dirty
    check(same(await sv(K2), { a: 5, b: 2 }), 'lost answer: the first PUT did land');
    await put({ patch: { [K2]: { b: 20 } } });                             // another device moves b
    const p3 = await device('p6r2', { ls: ls2, down: true });              // page closes and reopens offline, still dirty
    p3.nt.down = false; await settle(p3);
    check(same(await sv(K2), { a: 5, b: 20 }) && same(p3.get(K2), { a: 5, b: 20 }), `lost answer then reload: the retry keeps the other device's b (${J(await sv(K2))})`);

    // two offline rounds: edit, reconnect, edit again offline; the base must advance after the first reconnect
    const K3 = 'swlab:p:rounds';
    await put({ set: { [K3]: { a: 1, b: 2, c: 3 } } });
    const ls3 = fakeLs();
    const r1 = await device('r1', { ls: ls3, down: true }); putParam(r1, K3, 'a', 10);
    r1.nt.down = false; await settle(r1);                                  // round 1 reconnect (online start would also do)
    await put({ patch: { [K3]: { b: 20 } } });                             // other device moves b after round 1
    r1.nt.down = true; putParam(r1, K3, 'c', 30); await r1.flush();        // round 2 offline edit on this still-open page (b not yet polled)
    const r2 = await device('r2', { ls: ls3, down: true }); r2.nt.down = false; await settle(r2);
    check(same(await sv(K3), { a: 10, b: 20, c: 30 }), `second offline round: a, c are the edits, b is the other device's (${J(await sv(K3))})`);
  }

  // ---- 7. __proto__
  {
    const KS = 'swlab:sceneov';
    const raw = (s) => JSON.parse(s);
    await put({ set: { [KS]: raw('{"scene1":{"k":1,"__proto__":{"p":1}},"keep":{"z":9}}') } });
    const ls = fakeLs();
    const x = await device('x7', { ls });
    const cur = x.get(KS);
    check(Object.hasOwn(cur.scene1, '__proto__') && J(cur.scene1.__proto__) === '{"p":1}', `__proto__ nested: adopted as an own key, not as a prototype (${J(Object.keys(cur.scene1))})`);
    x.nt.down = true;
    const edit = raw(J(cur)); Object.defineProperty(edit.scene1, '__proto__', { value: { p: 2, q: 3 }, writable: true, enumerable: true, configurable: true });
    x.set(KS, edit); await x.flush();
    await put({ patch: { [KS]: { keep: { z: 10 } } } });                   // other device changes another scene
    const y = await device('x7r', { ls, down: true }); y.nt.down = false; await settle(y);
    const s = await sv(KS);
    check(s && Object.hasOwn(s.scene1, '__proto__') && same(s.scene1.__proto__, { p: 2, q: 3 }) && s.scene1.k === 1 && s.keep.z === 10,
      `__proto__ nested: the offline edit reaches the server, the other device's scene stays (${J(s)})`);
    // removing it again offline
    y.nt.down = true; const c2 = y.get(KS); delete c2.scene1.__proto__; y.set(KS, c2); await y.flush();
    const y2 = await device('x7r2', { ls, down: true }); y2.nt.down = false; await settle(y2);
    check(s && !Object.hasOwn((await sv(KS)).scene1, '__proto__'), `__proto__ nested: removing it offline deletes it on the server (${J((await sv(KS)).scene1)})`);
    // top-level
    const bad = await fetch(URL, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: '{"patch":{"__proto__":{"a":1}}}' });
    check(bad.status === 400, `top-level key __proto__ (no swlab: prefix) is refused by the bridge (HTTP ${bad.status})`);
    const good = await fetch(URL, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: '{"patch":{"swlab:__proto__":{"a":1}}}' });
    check(good.status === 200, `the key swlab:__proto__ is a legal swlab: key (HTTP ${good.status})`);
    const z = await device('z7'); putParam(z, 'swlab:__proto__', 'b', 2); await z.flush();
    check(same(await sv('swlab:__proto__'), { a: 1, b: 2 }), `swlab:__proto__ round-trips through the store (${J(await sv('swlab:__proto__'))})`);
    // a store whose cached key is the literal `__proto__` object at the top-level of ls
    const ls8 = fakeLs(); ls8.setItem('swlab_dirty', J(['__proto__'])); ls8.setItem('swlab_base', '{"__proto__":{"a":1}}');
    const w = await device('w7', { ls: ls8, down: true }); w.nt.down = false; await settle(w);
    check(Object.keys((await server()).state).every((k) => k.startsWith('swlab:')), 'a base / dirty named __proto__ is ignored');
  }

  exitCode = problems.length ? 1 : 0;
} catch (e) {
  console.log(`exception: ${e.stack || e}`);
} finally {
  if (bridge) await bridge.stop().catch(() => {});
}
console.log(problems.length ? `\n${problems.length} problem(s):\n- ${problems.join('\n- ')}` : '\nall ok');
process.exit(exitCode);
