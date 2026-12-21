// Pre-merge verification (21.12, land of spare/sw-lab-offline-20261221, board card 1260) of the persisted base (swlab_base) in the lab store,
// written without reading the author's reasoning, against a real SCRATCH bridge (picks_safety.mjs startScratchBridge: own state dir, never
// 8091 / 19400 / ~/.local/state/sw-bridge). No browser: store instances share a fake localStorage (= tabs / reopened pages of one browser)
// and a fetch wrapper that can be switched off (= offline). Complements store_offline_base_e2e.mjs.
// Covers:
//   1. offline start: cached value, page reopened offline, edit, another device changes another param, reopen online / reconnect by poll;
//      reopen with an unsent edit while online; two offline rounds across reopened pages; edit then revert to the base value offline
//   2. two tabs on one localStorage: one offline, one online, different params of one key; a tab closing with an unsent edit while the
//      other tab stays open and edits the same key; a tab's second edit after the other tab rewrote swlab_base
//   3. wiped server while a key is dirty: init seeding, poll reconnect, a page opened offline whose first contact is flush
//   4. the core property (no other device's param is ever reverted): stale base, a failed cache write (quota on one key), corrupt
//      swlab_base, a key another device deleted, __proto__ / constructor / toString params, nested swlab:sceneov objects
// Run:  node simulator/web/lab/test/store_offline_land_verify_e2e.mjs     (no PLAYWRIGHT_CORE / CHROMIUM needed)
// A FAIL line names the defect; a NOTE line is a documented limit (not counted); XFAIL = known defect on board card 1264 (2b, 2c, 2d, 4a), not counted.
// Exit 1 while any FAIL remains.
// A bug this still misses: real browser timing (the 2 s poll racing an in-flight PUT, pagehide keepalive, storage events between tabs);
// every poll / flush here is called explicitly, so an interleaving that only a live timer produces is not exercised.
import net from 'net';
import { createStore } from '../store.js';
import { startScratchBridge } from '../../test/picks_safety.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const problems = [];
const check = (ok, msg) => { if (!ok) problems.push(msg); console.log(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); return ok; };
// known defects (also on main b712659), left by the land of card 1260 for board card 1264: printed, not counted; a pass is flagged so it is turned back into a check
const xfail = (ok, msg) => { console.log(`${ok ? 'XPASS (now a check: card 1264)' : 'XFAIL'} ${msg}`); return ok; };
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
  await s.init();
  return Object.assign(s, { who, ls, nt });
}
const putParam = (st, key, k, v) => { const o = st.get(key) || {}; if (v === undefined) delete o[k]; else Object.defineProperty(o, k, { value: v, writable: true, enumerable: true, configurable: true }); st.set(key, o); };
const settle = (...stores) => until(async () => {
  for (const s of stores) { await s.flush(); await s.poll(); }
  const state = (await server()).state;
  return stores.every((s) => Object.keys(state).every((k) => same(s.get(k), state[k])));
}, 10000, 200);
const seed = (k, v) => put({ set: { [k]: v } });
const other = (k, patch) => put({ patch: { [k]: patch } });   // another device's write

let exitCode = 1;
try {
  bridge = await startScratchBridge({ port: await freePort() });
  URL = `${bridge.url}lab/state`;
  if ((await server()).version !== 0) throw new Error('the scratch bridge does not start with an empty lab state');

  // ======== 1. offline start
  {
    const K = 'swlab:p:o1';
    await seed(K, { p1: 1, p2: 2, p3: 3 });
    const ls = fakeLs();
    await device('o1a', { ls });                                           // device A caches the value, page closes
    const a2 = await device('o1a-off', { ls, down: true });                // reopens offline
    check(same(a2.get(K), { p1: 1, p2: 2, p3: 3 }), `1a offline start shows the cached value (${J(a2.get(K))})`);
    putParam(a2, K, 'p1', 10); await a2.flush();                           // unsent
    await other(K, { p2: 20 });                                            // device B changes p2 on the server
    const a3 = await device('o1a-on', { ls });                             // reopens ONLINE (init path sends it)
    check(same(await sv(K), { p1: 10, p2: 20, p3: 3 }) && same(a3.get(K), { p1: 10, p2: 20, p3: 3 }), `1a reopen online: server holds A's p1 AND B's p2 (${J(await sv(K))}, page ${J(a3.get(K))})`);

    // same, reconnect through poll on a page that started offline
    const K2 = 'swlab:p:o1b';
    await seed(K2, { p1: 1, p2: 2 });
    const lsb = fakeLs(); await device('o1b', { ls: lsb });
    const b2 = await device('o1b-off', { ls: lsb, down: true }); putParam(b2, K2, 'p1', 10); await b2.flush();
    await other(K2, { p2: 20 });
    b2.nt.down = false; await b2.poll();
    check(same(await sv(K2), { p1: 10, p2: 20 }), `1b offline start, reconnect by poll: p1 and p2 both kept (${J(await sv(K2))})`);
    // flush first (a debounce firing before any poll): flush reads the server first
    const K3 = 'swlab:p:o1c';
    await seed(K3, { p1: 1, p2: 2 });
    const lsc = fakeLs(); await device('o1c', { ls: lsc });
    const c2 = await device('o1c-off', { ls: lsc, down: true }); putParam(c2, K3, 'p1', 10);
    await other(K3, { p2: 20 });
    c2.nt.down = false; await c2.flush();
    check(same(await sv(K3), { p1: 10, p2: 20 }) && same(c2.get(K3), { p1: 10, p2: 20 }), `1c offline start, reconnect by flush (no poll before): p1 and p2 kept, page shows both (${J(await sv(K3))}, page ${J(c2.get(K3))})`);

    // reopen with an unsent edit while online (the page went offline, edited, closed; the next one opens online)
    const K4 = 'swlab:p:o1d';
    await seed(K4, { p1: 1, p2: 2 });
    const lsd = fakeLs(); const d1 = await device('o1d', { ls: lsd });
    d1.nt.down = true; putParam(d1, K4, 'p1', 10); await d1.flush();
    await other(K4, { p2: 20 });
    await device('o1d-re', { ls: lsd });
    check(same(await sv(K4), { p1: 10, p2: 20 }), `1d reopen online with an unsent edit: p1 sent, p2 kept (${J(await sv(K4))})`);

    // two offline rounds, each on a new page, other device changing a param before each reconnect
    const K5 = 'swlab:p:o1e';
    await seed(K5, { a: 1, b: 2, c: 3, d: 4 });
    const lse = fakeLs(); await device('o1e', { ls: lse });
    const e1 = await device('o1e-off1', { ls: lse, down: true }); putParam(e1, K5, 'a', 10);
    await other(K5, { b: 20 });
    const e2 = await device('o1e-on1', { ls: lse });                       // round 1 reconnect
    e2.nt.down = true; putParam(e2, K5, 'c', 30); await e2.flush();        // round 2 edit on the reconnected page, offline again
    await other(K5, { d: 40 });
    const e3 = await device('o1e-off2', { ls: lse, down: true }); putParam(e3, K5, 'a', 11);   // reopened offline, another edit
    await other(K5, { b: 21 });
    e3.nt.down = false; await settle(e3);
    check(same(await sv(K5), { a: 11, b: 21, c: 30, d: 40 }), `1e two offline rounds over reopened pages: own a, c and the other device's b, d (${J(await sv(K5))}; expected a11 b21 c30 d40)`);

    // edit then revert to the base value offline
    const K6 = 'swlab:p:o1f';
    await seed(K6, { a: 1, b: 2 });
    const lsf = fakeLs(); await device('o1f', { ls: lsf });
    const f1 = await device('o1f-off', { ls: lsf, down: true }); putParam(f1, K6, 'a', 10); putParam(f1, K6, 'a', 1);
    await other(K6, { b: 20 });
    const v0 = (await server()).version;
    f1.nt.down = false; await settle(f1);
    check(same(await sv(K6), { a: 1, b: 20 }) && (await server()).version === v0, `1f edit reverted to the base offline: nothing sent, b=20 kept (${J(await sv(K6))}, version ${v0} -> ${(await server()).version})`);
    // the other device changed the very param this page reverted: the net-zero local edit does not override it
    const K7 = 'swlab:p:o1g';
    await seed(K7, { a: 1 });
    const lsg = fakeLs(); await device('o1g', { ls: lsg });
    const g1 = await device('o1g-off', { ls: lsg, down: true }); putParam(g1, K7, 'a', 10); putParam(g1, K7, 'a', 1);
    await other(K7, { a: 50 });
    g1.nt.down = false; await settle(g1);
    const g = await sv(K7);
    check(g && (g.a === 50 || g.a === 1), `1g edit reverted offline while the other device changed the same param: a valid outcome (${J(g)})`);
    if (g && g.a === 50) note('1g a param edited and put back offline is no change: the other device\'s later value of that same param stays (by design: only net edits are sent)');
  }

  // ======== 2. two tabs, one localStorage
  {
    // 2a: tab A offline edits p1, tab B online edits p2 of the same key; A's base and edit must survive B's writes
    const K = 'swlab:p:t2a';
    await seed(K, { p1: 1, p2: 2, p3: 3 });
    const ls = fakeLs();
    const A = await device('t2a-A', { ls }), B = await device('t2a-B', { ls });
    A.nt.down = true; putParam(A, K, 'p1', 10); await A.flush();
    putParam(B, K, 'p2', 20); await B.flush();
    await other(K, { p3: 30 });
    await B.poll();
    A.nt.down = false; await settle(A, B);
    check(same(await sv(K), { p1: 10, p2: 20, p3: 30 }), `2a tab A offline p1, tab B online p2, device p3: all three kept (${J(await sv(K))})`);

    // 2b: A closes with an unsent offline edit; B (open the whole time, offline too) then edits another param of the same key and reconnects
    const K2 = 'swlab:p:t2b';
    await seed(K2, { a: 1, b: 2, c: 3 });
    const ls2 = fakeLs();
    const A2 = await device('t2b-A', { ls: ls2 }), B2 = await device('t2b-B', { ls: ls2 });
    A2.nt.down = B2.nt.down = true;
    putParam(A2, K2, 'a', 10); await A2.flush();                           // A closes now, unsent
    putParam(B2, K2, 'c', 30); await B2.flush();
    B2.nt.down = false; await settle(B2);
    await device('t2b-C', { ls: ls2 });                                    // the next page of the browser would send what is listed
    const s2 = await sv(K2);
    xfail(s2 && s2.a === 10 && s2.c === 30, `2b DEFECT tab-unsent-edit-overwritten: a tab closed with an unsent edit (a=10) while another tab of the browser stays open; that tab's own edit of the same key (c=30) rewrites the cached value from its memory, which never held a=10, and its send clears the key from swlab_dirty: a=10 must still reach the server (${J(s2)})`);

    // 2c: same with B online and clean the whole time (keepCache on its poll), then B edits another param
    const K3 = 'swlab:p:t2c';
    await seed(K3, { a: 1, b: 2, c: 3 });
    const ls3 = fakeLs();
    const A3 = await device('t2c-A', { ls: ls3 }), B3 = await device('t2c-B', { ls: ls3 });
    A3.nt.down = true; putParam(A3, K3, 'a', 10); await A3.flush();        // A closes, unsent
    await other(K3, { b: 20 }); await B3.poll();                            // B adopts with A's cache kept
    check(same(JSON.parse(ls3.getItem(K3)), { a: 10, b: 2, c: 3 }), `2c B's adopt keeps A's cached value while A's key is listed dirty (${ls3.getItem(K3)})`);
    putParam(B3, K3, 'c', 30); await B3.flush();
    await device('t2c-C', { ls: ls3 });
    const s3 = await sv(K3);
    xfail(s3 && s3.a === 10 && s3.b === 20 && s3.c === 30, `2c DEFECT tab-unsent-edit-overwritten (online tab): B's edit of the key overwrites A's unsent a=10 in the shared cache and drops it from swlab_dirty (${J(s3)}; expected a10 b20 c30)`);

    // 2d: core property across tabs: A's SECOND edit after another page rewrote swlab_base must not revert another device's param
    const K4 = 'swlab:p:t2d';
    await seed(K4, { a: 1, b: 2, x: 0 });
    const ls4 = fakeLs();
    const A4 = await device('t2d-A', { ls: ls4 });
    A4.nt.down = true; putParam(A4, K4, 'a', 10); await A4.flush();        // A's send fails (bridge restarting): dirty
    await other(K4, { x: 5 });                                             // another device: x=5
    await device('t2d-B', { ls: ls4 });                                    // a new tab opens online: sends a=10, swlab_base[K] = {a10 b2 x5}
    check(same(await sv(K4), { a: 10, b: 2, x: 5 }), `2d the new tab sent A's listed edit (${J(await sv(K4))})`);
    putParam(A4, K4, 'b', 20); await A4.flush();                           // A, still offline, edits again: cache {a10 b20 x0}; base not rewritten (2nd edit)
    const cache4 = JSON.parse(ls4.getItem(K4)), base4 = JSON.parse(ls4.getItem('swlab_base') || '{}')[K4];
    console.log(`    t2d: shared cache ${J(cache4)}, shared base ${J(base4)} after A's second edit`);
    await device('t2d-C', { ls: ls4 });                                    // A closes; the next page opens online and sends diff(base, cache)
    const s4 = await sv(K4);
    xfail(s4 && s4.x === 5 && s4.b === 20 && s4.a === 10, `2d DEFECT stale-cache-vs-newer-base: A's second offline edit writes a cache made on its old base while another tab already rewrote swlab_base to the newer server value; the next page sends diff(newer base, old cache) and reverts the other device's x=5 (${J(s4)}; expected a10 b20 x5)`);
  }

  // ======== 3. wiped server while a key is dirty
  {
    const wipe = async () => { for (const k of Object.keys((await server()).state)) await put({ key: k, value: null }); };
    for (const mode of ['init', 'poll', 'flush']) {
      const K = `swlab:p:w3${mode}`;
      await seed(K, { a: 1, b: 2 });
      const ls = fakeLs(); await device(`w3-${mode}`, { ls });
      const x = await device(`w3-${mode}-off`, { ls, down: true }); putParam(x, K, 'a', 7); await x.flush();
      await wipe();
      let crashed = null;
      try {
        if (mode === 'init') await device(`w3-${mode}-on`, { ls });
        else { x.nt.down = false; if (mode === 'poll') await x.poll(); else await x.flush(); await settle(x); }
      } catch (e) { crashed = e; }
      check(!crashed && same(await sv(K), { a: 7, b: 2 }), `3 ${mode}: server wiped while the key is dirty: the whole local value is restored, no crash (${crashed ? crashed.message : J(await sv(K))}; expected {a7 b2})`);
    }
    // wiped AND another device writes a different key before this page reconnects: the server is not "wiped" any more for adopt
    const K = 'swlab:p:w3x';
    await seed(K, { a: 1, b: 2 });
    const ls = fakeLs(); await device('w3x', { ls });
    const x = await device('w3x-off', { ls, down: true }); putParam(x, K, 'a', 7); await x.flush();
    await wipe(); await seed('swlab:p:w3other', { z: 1 });
    x.nt.down = false; await settle(x);
    const s = await sv(K);
    check(s && s.a === 7, `3x wiped then another key written: the own edit arrives (${J(s)})`);
    if (s && !same(s, { a: 7, b: 2 })) note(`3x after a wipe followed by another device's write of another key, only the edited params of this key come back (${J(s)}): the store cannot tell a wipe from a delete of this key`);
  }

  // ======== 4. core property: never revert another device's param
  {
    // 4a: the cache write of one key fails (quota) while swlab_base still saves: cache and base disagree
    const K = 'swlab:p:q4a';
    await seed(K, { a: 1, b: 2 });
    const ls = fakeLs(); const x = await device('q4a', { ls });
    ls.failKeys.add(K);
    await other(K, { b: 20 }); await x.poll();                             // cache write of {a1 b20} throws (swallowed), base saves {a1 b20}
    console.log(`    q4a: cache ${ls.getItem(K)}, base ${J(JSON.parse(ls.getItem('swlab_base') || '{}')[K])}`);
    ls.failKeys.clear();
    const y = await device('q4a-off', { ls, down: true }); putParam(y, K, 'a', 5);   // page reopens offline on the stale cache
    await other(K, { b: 30 });
    y.nt.down = false; await settle(y);
    const s = await sv(K);
    xfail(s && s.a === 5 && s.b === 30, `4a DEFECT cache-write-failure-desyncs-base: a failed cache write of one key (store.js lsSet swallows it) leaves an older cached value under a newer swlab_base; an offline edit then sends diff(newer base, older cache) and reverts the other device's b (${J(s)}; expected a5 b30)`);

    // 4b: corrupt swlab_base: whole values are sent (documented degrade)
    const K2 = 'swlab:p:q4b';
    await seed(K2, { a: 1, b: 2 });
    const ls2 = fakeLs(); await device('q4b', { ls: ls2 });
    ls2.setItem('swlab_base', '{"swlab:p:q4b": {"a": 1, "b": 2}');         // truncated JSON
    const z = await device('q4b-off', { ls: ls2, down: true }); putParam(z, K2, 'a', 5);
    await other(K2, { b: 20 });
    z.nt.down = false; await settle(z);
    const s2 = await sv(K2);
    check(s2 && s2.a === 5, `4b corrupt swlab_base: the store starts and the edit arrives (${J(s2)})`);
    if (s2 && s2.b !== 20) note(`4b corrupt swlab_base: whole cached value sent, the other device's b=20 became ${s2.b} (documented: no usable base = whole values)`);

    // 4c: key deleted on the server by another device while this page is offline and edits a DIFFERENT key
    const K3 = 'swlab:p:q4c', K3b = 'swlab:p:q4c2';
    await seed(K3, { a: 1 }); await seed(K3b, { m: 1 });
    const ls3 = fakeLs(); await device('q4c', { ls: ls3 });
    const w = await device('q4c-off', { ls: ls3, down: true }); putParam(w, K3b, 'm', 2);
    await put({ key: K3, value: null });
    w.nt.down = false; await settle(w);
    const st = (await server()).state;
    check(!(K3 in st) && same(st[K3b], { m: 2 }) && w.get(K3) === null && ls3.getItem(K3) === null, `4c another device deleted a key this page only cached: not resurrected, cache dropped (${J(st[K3])}, cache ${ls3.getItem(K3)})`);

    // 4d: params named __proto__ / constructor / toString / hasOwnProperty at the top of a value
    const K4 = 'swlab:p:q4d';
    await fetch(URL, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: `{"set":{"${K4}":{"__proto__":1,"constructor":2,"toString":3,"hasOwnProperty":4,"a":0}}}` });
    const ls4 = fakeLs(); await device('q4d', { ls: ls4 });
    const p = await device('q4d-off', { ls: ls4, down: true });
    putParam(p, K4, '__proto__', 10); putParam(p, K4, 'constructor', 20);
    await fetch(URL, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: `{"patch":{"${K4}":{"toString":30,"a":40}}}` });
    p.nt.down = false; await settle(p);
    const s4 = await sv(K4);
    check(s4 && s4.__proto__ === 10 && s4.constructor === 20 && s4.toString === 30 && s4.hasOwnProperty === 4 && s4.a === 40,
      `4d Object.prototype-named params: own edits of __proto__/constructor arrive, the other device's toString/a stay (${J(s4)})`);
    // the other device changes __proto__ while this page edits constructor offline
    const p2 = await device('q4d-off2', { ls: ls4, down: true }); putParam(p2, K4, 'constructor', 21);
    await fetch(URL, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: `{"patch":{"${K4}":{"__proto__":11}}}` });
    p2.nt.down = false; await settle(p2);
    const s4b = await sv(K4);
    check(s4b && s4b.__proto__ === 11 && s4b.constructor === 21, `4d the other device's __proto__=11 is not reverted by this page's offline constructor edit (${J(s4b)})`);

    // 4e: nested swlab:sceneov: this page edits one field of scene1 offline; the other device edits another field of scene1, scene2, deletes scene3
    const KS = 'swlab:sceneov';
    await seed(KS, { scene1: { shout: '#ff0000', rise: '#00ff00' }, scene2: { shout: '#0000ff' }, scene3: { rise: '#111111' } });
    const ls5 = fakeLs(); await device('q4e', { ls: ls5 });
    const n = await device('q4e-off', { ls: ls5, down: true });
    const o = n.get(KS); o.scene1.shout = '#ffffff'; o.scene4 = { rise: '#222222' }; n.set(KS, o);
    await other(KS, { scene1: { rise: '#abcdef' }, scene2: { shout: '#123456' }, scene3: null });
    const n2 = await device('q4e-re', { ls: ls5 });                        // reopened online
    const s5 = await sv(KS);
    check(same(s5, { scene1: { shout: '#ffffff', rise: '#abcdef' }, scene2: { shout: '#123456' }, scene4: { rise: '#222222' } }) && same(n2.get(KS), s5),
      `4e nested sceneov: own scene1.shout + new scene4 arrive; the other device's scene1.rise, scene2 and deleted scene3 stay (${J(s5)})`);
    // the other device removes a nested field this page did not touch
    const n3 = await device('q4e-off2', { ls: ls5, down: true }); const o3 = n3.get(KS); o3.scene2.rise = '#333333'; n3.set(KS, o3);
    await other(KS, { scene1: { rise: null } });
    n3.nt.down = false; await settle(n3);
    const s6 = await sv(KS);
    check(s6 && !('rise' in s6.scene1) && s6.scene2.rise === '#333333', `4e the other device's removal of scene1.rise is not undone by an offline edit of scene2 (${J(s6)})`);

    // 4f: a dirty key with no base (created offline) while the other device created the same key: whole-value merge (documented)
    const K6 = 'swlab:p:q4f';
    const ls6 = fakeLs(); const c = await device('q4f-off', { ls: ls6, down: true }); c.set(K6, { a: 1, b: 1 });
    await seed(K6, { b: 2, c: 3 });
    c.nt.down = false; await settle(c);
    const s7 = await sv(K6);
    check(s7 && s7.a === 1 && s7.c === 3, `4f key created offline here and on the other device: own params arrive, the other device's c stays (${J(s7)})`);
    if (s7 && s7.b !== 2) note(`4f key created offline with no server value known: its whole value is merged, so the other device's b=2 became ${s7.b} (documented)`);
  }

  exitCode = problems.length ? 1 : 0;
} catch (e) {
  console.log(`exception: ${e.stack || e}`);
} finally {
  if (bridge) await bridge.stop().catch(() => {});
}
console.log(problems.length ? `\n${problems.length} problem(s):\n- ${problems.join('\n- ')}` : '\nall ok');
process.exit(exitCode);
