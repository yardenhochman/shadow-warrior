// Re-check (21.12, board card 1260) of the fix 52d4b89 in the lab store: api.set folds another tab's unsent edit (foreignEdit) under its own,
// every set writes this tab's base with the cache, and a failed cache write (quota) drops the cached value and its stored base (cacheLost).
// Against a real SCRATCH bridge (picks_safety.mjs startScratchBridge: own state dir, never 8091 / 19400 / ~/.local/state/sw-bridge). No
// browser: store instances share a fake localStorage (= tabs / reopened pages of one browser) and a fetch wrapper that can be switched off.
// Covers:
//   A. what the fold must NOT take: a newer server value another tab adopted, the same param changed in both tabs (the later edit wins),
//      scalar / array keys, a scalar key another tab deleted, __proto__ / constructor params
//   B. no other device's param reverted and no tab's unsent edit lost when the tab that set FIRST sends or rebases later (the reverse order
//      of the fixed 2b/2c), including a later fold of the pair (newer swlab_base, older cache) that the first tab's send leaves behind
//   C. onRemote: one call per fold, none for an edit with nothing foreign, no repeat on later edits
//   D. cacheLost: recovery after the quota clears; a dirty key whose cache write failed and whose page closed; a tab holding cacheLost
//      while another tab keeps an unsent edit of the key
// Run:  node simulator/web/lab/test/store_offline_land_recheck_e2e.mjs     (no PLAYWRIGHT_CORE / CHROMIUM needed)
// A FAIL line names the defect; a NOTE line is a documented limit (not counted). Exit 1 while any FAIL remains.
// Against the pre-fix store.js (1b0b82b): B2, D2 and D3 pass there (the fix brought them); B1 fails there too (older).
// A bug this still misses: real browser timing and quota (the 2 s poll and 300 ms debounce racing between tabs, pagehide keepalive,
// a quota that fails every write of the origin rather than one key); every poll / flush here is called explicitly.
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
  tryPort(18911 + Math.floor(Math.random() * 80));
});
globalThis.setInterval = () => 0;              // every poll / flush here is explicit
globalThis.addEventListener = () => {};

let bridge = null, URL = '';
const server = async () => (await fetch(URL)).json();
const sv = async (k) => (await server()).state[k];
const put = async (body) => (await fetch(URL, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })).json();
function fakeLs() {   // failKeys: keys whose setItem throws (quota)
  const m = new Map();
  const ls = { failKeys: new Set(), getItem: (k) => (m.has(k) ? m.get(k) : null), setItem(k, v) { if (ls.failKeys.has(k)) throw new Error('QuotaExceededError'); m.set(k, String(v)); }, removeItem: (k) => m.delete(k), key: (i) => [...m.keys()][i] ?? null, get length() { return m.size; }, raw: m };
  return ls;
}
async function device(who, { ls = fakeLs(), down = false } = {}) {
  const nt = { down };
  const fetchFn = async (u, o = {}) => { if (nt.down) throw new Error('network down'); return fetch(u, o); };
  const s = createStore({ url: URL, ls, who, fetchFn, log: (m) => console.log(`    ${who}: ${m}`) });
  const remote = [];
  s.onRemote = (keys) => remote.push(...keys);
  await s.init();
  return Object.assign(s, { who, ls, nt, remote });
}
const putParam = (st, key, k, v) => { const o = st.get(key) || {}; if (v === undefined) delete o[k]; else Object.defineProperty(o, k, { value: v, writable: true, enumerable: true, configurable: true }); st.set(key, o); };
const settle = (...stores) => until(async () => {
  for (const s of stores) { await s.flush(); await s.poll(); }
  const state = (await server()).state;
  return stores.every((s) => Object.keys(state).every((k) => same(s.get(k), state[k])));
}, 10000, 200);
const seed = (k, v) => put({ set: { [k]: v } });
const other = (k, patch) => put({ patch: { [k]: patch } });   // another device's write
const cacheOf = (ls, k) => JSON.parse(ls.getItem(k) ?? 'null');
const baseOf = (ls, k) => JSON.parse(ls.getItem('swlab_base') || '{}')[k];

let exitCode = 1;
try {
  bridge = await startScratchBridge({ port: await freePort() });
  URL = `${bridge.url}lab/state`;
  if ((await server()).version !== 0) throw new Error('the scratch bridge does not start with an empty lab state');

  // ======== A. what the fold must not take
  {
    // A1: tab B (online, clean) adopts the other device's x=5 into the shared cache; tab A (offline, clean, memory still x=0) then edits a:
    // the cache differs from A's memory but is a newer server value, not an edit: nothing folded, no onRemote, x=5 not reverted
    const K = 'swlab:p:ra1';
    await seed(K, { a: 1, x: 0 });
    const ls = fakeLs();
    const A = await device('ra1-A', { ls }), B = await device('ra1-B', { ls });
    A.nt.down = true;
    await other(K, { x: 5 }); await B.poll();
    putParam(A, K, 'a', 10); await A.flush(); await sleep(20);
    check(same(A.get(K), { a: 10, x: 0 }) && A.remote.length === 0, `A1 a newer server value another tab adopted is not folded as an edit (A ${J(A.get(K))}, onRemote ${J(A.remote)})`);
    A.nt.down = false; await settle(A, B);
    check(same(await sv(K), { a: 10, x: 5 }), `A1 A's a arrives, the other device's x=5 stays (${J(await sv(K))})`);

    // A2: the same param in both tabs: A (offline) p=10, q=7 and closes; B (offline) then p=20: B's later p wins, A's q is kept
    const K2 = 'swlab:p:ra2';
    await seed(K2, { p: 1, q: 1, r: 1 });
    const ls2 = fakeLs();
    const A2 = await device('ra2-A', { ls: ls2 }), B2 = await device('ra2-B', { ls: ls2 });
    A2.nt.down = B2.nt.down = true;
    putParam(A2, K2, 'p', 10); putParam(A2, K2, 'q', 7); await A2.flush();   // A closes, unsent
    putParam(B2, K2, 'p', 20); await B2.flush(); await sleep(20);
    check(same(B2.get(K2), { p: 20, q: 7, r: 1 }) && same(B2.remote, [K2]), `A2 same param in both tabs: B's later p=20 wins over A's p=10, A's q=7 folded, one onRemote (B ${J(B2.get(K2))}, onRemote ${J(B2.remote)})`);
    await other(K2, { r: 30 });
    B2.nt.down = false; await settle(B2);
    check(same(await sv(K2), { p: 20, q: 7, r: 30 }), `A2 server p20 q7 and the other device's r30 (${J(await sv(K2))})`);

    // A3: scalar key: A (offline) sets 'a.mp3' and closes; B (offline) sets 'b.mp3': B's value whole, no mix
    const KS = 'swlab:song';
    await seed(KS, 'x.mp3');
    const ls3 = fakeLs();
    const A3 = await device('ra3-A', { ls: ls3 }), B3 = await device('ra3-B', { ls: ls3 });
    A3.nt.down = B3.nt.down = true;
    A3.set(KS, 'a.mp3'); await A3.flush();
    B3.set(KS, 'b.mp3'); await B3.flush(); await sleep(20);
    B3.nt.down = false; await settle(B3);
    check((await sv(KS)) === 'b.mp3' && B3.get(KS) === 'b.mp3', `A3 scalar key set in both tabs: the later tab's value wins (${J(await sv(KS))}, B ${J(B3.get(KS))})`);
    if (B3.remote.length) note(`A3 a scalar fold changes nothing (this tab's whole value wins) yet onRemote fires (${J(B3.remote)}): a needless panel rebuild, harmless`);

    // A3b: scalar deleted in tab A (offline, closes); B then sets it: B's later value wins
    const ls3b = fakeLs();
    const A3b = await device('ra3b-A', { ls: ls3b }), B3b = await device('ra3b-B', { ls: ls3b });
    A3b.nt.down = B3b.nt.down = true;
    A3b.set(KS, null); await A3b.flush();
    B3b.set(KS, 'c.mp3'); await B3b.flush();
    B3b.nt.down = false; await settle(B3b);
    check((await sv(KS)) === 'c.mp3', `A3b scalar deleted in one tab, then set in the other: the later set wins (${J(await sv(KS))})`);
    // A3c: scalar deleted in tab A (offline, closes); B edits only another key: the delete still reaches the server
    const KO = 'swlab:p:ra3c';
    await seed(KO, { a: 1 });
    const ls3c = fakeLs();
    const A3c = await device('ra3c-A', { ls: ls3c }), B3c = await device('ra3c-B', { ls: ls3c });
    A3c.nt.down = B3c.nt.down = true;
    A3c.set(KS, null); await A3c.flush();
    putParam(B3c, KO, 'a', 2); await B3c.flush();
    B3c.nt.down = false; await settle(B3c);
    await device('ra3c-C', { ls: ls3c });
    check(!(KS in (await server()).state) && same(await sv(KO), { a: 2 }), `A3c a tab's unsent delete survives another tab's send of another key (song ${J(await sv(KS))}, ${J(await sv(KO))})`);

    // A4: array key: A (offline) [1,2], closes; B (offline) [3]: B's whole array
    const KA = 'swlab:arr';
    await seed(KA, [0]);
    const ls4 = fakeLs();
    const A4 = await device('ra4-A', { ls: ls4 }), B4 = await device('ra4-B', { ls: ls4 });
    A4.nt.down = B4.nt.down = true;
    A4.set(KA, [1, 2]); await A4.flush();
    B4.set(KA, [3]); await B4.flush();
    B4.nt.down = false; await settle(B4);
    check(same(await sv(KA), [3]) && same(B4.get(KA), [3]), `A4 array key set in both tabs: the later array whole (${J(await sv(KA))})`);

    // A5: __proto__ / constructor: A (offline) __proto__=10, closes; B (offline) constructor=20; the other device toString=30
    const KP = 'swlab:p:ra5';
    await fetch(URL, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: `{"set":{"${KP}":{"__proto__":1,"constructor":2,"toString":3,"a":0}}}` });
    const ls5 = fakeLs();
    const A5 = await device('ra5-A', { ls: ls5 }), B5 = await device('ra5-B', { ls: ls5 });
    A5.nt.down = B5.nt.down = true;
    putParam(A5, KP, '__proto__', 10); await A5.flush();
    putParam(B5, KP, 'constructor', 20); await B5.flush();
    await fetch(URL, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: `{"patch":{"${KP}":{"toString":30}}}` });
    B5.nt.down = false; await settle(B5);
    const s5 = await sv(KP);
    check(s5 && s5.__proto__ === 10 && s5.constructor === 20 && s5.toString === 30 && s5.a === 0, `A5 fold of a __proto__ param: A's __proto__=10 and B's constructor=20 arrive, the other device's toString=30 stays (${J(s5)})`);
  }

  // ======== B. the tab that set FIRST sends or rebases later
  {
    // B1: A and B offline; A edits p1, B then edits p2 (folds p1) and closes; A reconnects by poll: its rebase rewrites the shared cache from
    // its own memory (no p2) and its send clears the key from swlab_dirty, so B's p2 never reaches the server
    const K = 'swlab:p:rb1';
    await seed(K, { p1: 1, p2: 2 });
    const ls = fakeLs();
    const A = await device('rb1-A', { ls }), B = await device('rb1-B', { ls });
    A.nt.down = B.nt.down = true;
    putParam(A, K, 'p1', 10); await A.flush();
    putParam(B, K, 'p2', 20); await B.flush();                              // B closes, unsent
    await other(K, { p3: 3 });
    A.nt.down = false; await A.poll();
    await device('rb1-C', { ls });                                         // the next page sends whatever is still listed
    const s = await sv(K);
    check(s && s.p1 === 10 && s.p2 === 20 && s.p3 === 3, `B1 DEFECT first-setter-drops-later-tab-edit: tab A edits p1, tab B then edits p2 and closes unsent; A's reconnect (adopt rebase lsSet, store.js:159; flush saveDirty(cleared), store.js:137-139) rewrites the cache without p2 and drops the key from swlab_dirty: B's p2=20 is lost (${J(s)}; expected p1 10 p2 20 p3 3)`);

    // B2: A online edits a (send pending), B (offline, memory stale on x) edits b and folds a; A's send then writes swlab_base = server value
    // next to B's cached value (x still 0) and drops the key from swlab_dirty; A's next edit folds diff(newer base, B's cache) = {b, x: 0}
    // and sends x=0: the other device's x=5 is reverted
    const K2 = 'swlab:p:rb2';
    await seed(K2, { a: 1, b: 2, x: 0 });
    const ls2 = fakeLs();
    const A2 = await device('rb2-A', { ls: ls2 }), B2 = await device('rb2-B', { ls: ls2 });
    B2.nt.down = true;
    await other(K2, { x: 5 }); await A2.poll();                            // A has x=5, B still x=0
    putParam(A2, K2, 'a', 10);
    putParam(B2, K2, 'b', 20);                                              // B folds a=10 over its stale x=0
    await A2.flush();                                                       // A sends a=10 only
    console.log(`    rb2: after A's send cache ${ls2.getItem(K2)}, base ${J(baseOf(ls2, K2))}, dirty ${ls2.getItem('swlab_dirty')}`);
    putParam(A2, K2, 'c', 3); await A2.flush(); await sleep(20);
    const s2 = await sv(K2);
    check(s2 && s2.x === 5, `B2 DEFECT flush-base-beside-foreign-cache: A's send writes swlab_base (store.js:139 saveBase after saveDirty(cleared) removed the key B still has unsent) beside B's cached value made on x=0; A's next edit folds diff(newer base, B's cache) (store.js:236-251) and sends x=0, reverting the other device's x=5 (${J(s2)}; expected x 5)`);
    B2.nt.down = false; await settle(A2, B2);
    const s2b = await sv(K2);
    check(s2b && s2b.b === 20 && s2b.a === 10, `B2 B's b=20 and A's a=10 both end on the server (${J(s2b)})`);

    // B3: control for B2 without A's second edit: B reconnects itself (its own base): no revert
    const K3 = 'swlab:p:rb3';
    await seed(K3, { a: 1, b: 2, x: 0 });
    const ls3 = fakeLs();
    const A3 = await device('rb3-A', { ls: ls3 }), B3 = await device('rb3-B', { ls: ls3 });
    B3.nt.down = true;
    await other(K3, { x: 5 }); await A3.poll();
    putParam(A3, K3, 'a', 10); putParam(B3, K3, 'b', 20); await A3.flush();
    B3.nt.down = false; await settle(A3, B3);
    check(same(await sv(K3), { a: 10, b: 20, x: 5 }), `B3 B still open sends its own edit from its own base: a10 b20 x5 (${J(await sv(K3))})`);
  }

  // ======== C. onRemote
  {
    const K = 'swlab:p:rc1';
    await seed(K, { a: 1, b: 1 });
    const ls = fakeLs();
    const A = await device('rc1-A', { ls }), B = await device('rc1-B', { ls });
    A.nt.down = B.nt.down = true;
    putParam(B, K, 'b', 5); await sleep(20);
    check(B.remote.length === 0, `C1 an edit with nothing foreign fires no onRemote (${J(B.remote)})`);
    putParam(A, K, 'a', 2);
    for (let i = 3; i < 8; i++) putParam(B, K, 'b', i);                    // B edits again and again after one fold
    await sleep(30);
    check(same(B.remote, [K]) && same(B.get(K), { a: 2, b: 7 }), `C1 one onRemote for one foreign edit, none on B's later edits (${J(B.remote)}, B ${J(B.get(K))})`);
    // ping-pong between two open tabs: each fold once per foreign edit (1 from C1 + 4 here per tab), no loop
    for (let i = 0; i < 4; i++) { putParam(A, K, 'a', 10 + i); putParam(B, K, 'b', 20 + i); }
    await sleep(30);
    check(A.remote.length <= 5 && B.remote.length <= 5 && same(A.get(K), { a: 13, b: 22 }) && same(B.get(K), { a: 13, b: 23 }), `C2 alternating edits: at most one onRemote per foreign edit, both tabs' params kept (A ${J(A.get(K))} ${A.remote.length}x, B ${J(B.get(K))} ${B.remote.length}x)`);
    A.nt.down = B.nt.down = false; await settle(A, B);
    check(same(await sv(K), { a: 13, b: 23 }), `C2 server a13 b23 (${J(await sv(K))})`);
  }

  // ======== D. cacheLost
  {
    // D1: recovery: a failed cache write online, then a successful one: base back in swlab_base with the cache; a later offline edit plus
    // another device's change keeps both
    const K = 'swlab:p:rd1';
    await seed(K, { a: 1, b: 2 });
    const ls = fakeLs(); const x = await device('rd1', { ls });
    ls.failKeys.add(K);
    putParam(x, K, 'a', 3); await x.flush();
    check(ls.getItem(K) === null && baseOf(ls, K) === undefined, `D1 a failed cache write drops the cached value and its stored base (cache ${ls.getItem(K)}, base ${J(baseOf(ls, K))})`);
    ls.failKeys.clear();
    putParam(x, K, 'a', 4); await x.flush();
    check(same(cacheOf(ls, K), { a: 4, b: 2 }) && same(baseOf(ls, K), { a: 4, b: 2 }), `D1 the next successful write restores cache and base together (cache ${ls.getItem(K)}, base ${J(baseOf(ls, K))})`);
    const y = await device('rd1-off', { ls, down: true }); putParam(y, K, 'a', 5);
    await other(K, { b: 30 });
    y.nt.down = false; await settle(y);
    check(same(await sv(K), { a: 5, b: 30 }), `D1 after recovery an offline edit keeps the other device's b=30 (${J(await sv(K))})`);

    // D2: an offline edit whose cache write fails, page closes; the key stays listed dirty with neither cached value nor base; the next page
    // must not delete the whole key on the server
    const K2 = 'swlab:p:rd2';
    await seed(K2, { a: 1, b: 2 });
    const ls2 = fakeLs(); await device('rd2', { ls: ls2 });
    const z = await device('rd2-off', { ls: ls2, down: true });
    ls2.failKeys.add(K2); putParam(z, K2, 'a', 5); await z.flush(); ls2.failKeys.clear();   // closes
    console.log(`    rd2: cache ${ls2.getItem(K2)}, base ${J(baseOf(ls2, K2))}, dirty ${ls2.getItem('swlab_dirty')}`);
    await other(K2, { b: 20 });
    await device('rd2-re', { ls: ls2 });
    const s2 = await sv(K2);
    check(s2 && s2.b === 20, `D2 DEFECT cache-lost-key-deleted: a dirty key whose cache write failed (store.js:44-47 removes the cache, saveBase store.js:67 its base) stays in swlab_dirty with no value; the next page reads that as a local delete (adopt store.js:156, pending store.js:102) and deletes the whole key on the server, the other device's b=20 with it (${J(s2)}; expected the key kept, b 20)`);

    // D3: tab A holds cacheLost for the key (its write failed); the quota frees, tab B edits the key offline (cache + base stored); A's next
    // adopt (keepCache: B's key is listed) deletes B's stored base because A's cacheLost is checked before the foreign key in saveBase; the
    // next page then sends B's whole cached value and reverts the other device's b
    const K3 = 'swlab:p:rd3';
    await seed(K3, { a: 1, b: 2 });
    const ls3 = fakeLs();
    const A = await device('rd3-A', { ls: ls3 }), B = await device('rd3-B', { ls: ls3 });
    ls3.failKeys.add(K3); await other(K3, { b: 20 }); await A.poll(); ls3.failKeys.clear();   // A: cacheLost
    B.nt.down = true; await B.poll(); putParam(B, K3, 'a', 5); await B.flush();
    check(same(baseOf(ls3, K3), { a: 1, b: 20 }) || same(baseOf(ls3, K3), { a: 1, b: 2 }), `D3 B's offline edit stored its base (${J(baseOf(ls3, K3))})`);
    await other(K3, { b: 30 }); await A.poll();
    console.log(`    rd3: after A's adopt cache ${ls3.getItem(K3)}, base ${J(baseOf(ls3, K3))}`);
    await device('rd3-C', { ls: ls3 });                                    // B closed; the next page sends B's listed edit
    const s3 = await sv(K3);
    check(s3 && s3.a === 5 && s3.b === 30, `D3 DEFECT cache-lost-drops-foreign-base: A's stale cacheLost (store.js:67, checked before the foreign-dirty skip) deletes the base B stored with its unsent edit; the next page sends B's whole cached value and reverts the other device's b=30 (${J(s3)}; expected a 5 b 30)`);
  }

  // ======== notes
  {
    // a key created in tab A offline (no server value, so no base) and closed; tab B creates the same key: foreignEdit has no base to tell
    // A's edit by
    const K = 'swlab:p:rn1';
    const ls = fakeLs();
    const A = await device('rn1-A', { ls, down: true }), B = await device('rn1-B', { ls, down: true });
    putParam(A, K, 'a', 1); putParam(B, K, 'b', 2);
    B.nt.down = false; await settle(B); await device('rn1-C', { ls });
    const s = await sv(K);
    if (!(s && s.a === 1 && s.b === 2)) note(`N1 a key new to the server created in two tabs offline: the closed tab's params are lost (${J(s)}); foreignEdit needs a stored base (documented: "no stored base to tell it by")`);
  }

  exitCode = problems.length ? 1 : 0;
} catch (e) {
  console.log(`exception: ${e.stack || e}`);
} finally {
  if (bridge) await bridge.stop().catch(() => {});
}
console.log(problems.length ? `\n${problems.length} problem(s):\n- ${problems.join('\n- ')}` : '\nall ok');
process.exit(exitCode);
