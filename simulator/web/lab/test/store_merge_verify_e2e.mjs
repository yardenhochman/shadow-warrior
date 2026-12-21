// Independent verification (21.12) of the lab store's merge-patch sync (store.js, board card 1022) against a real bridge, complementing
// store_merge_e2e.mjs and store_merge_edges_e2e.mjs. No browser: store instances with a fake localStorage, a fake `pagehide` event and a
// fetch wrapper that can fail, lose the answer of a request, or hold requests back. The bridge is a SCRATCH COPY (picks_safety.mjs
// startScratchBridge: own state dir, loopback WLED, never 8091 / 19400 / ~/.local/state/sw-bridge) on a port in 18911-18999.
//
//   - first-run seeding by two devices at once, and a scalar replaced by {} (defects found 21.12, fixed in store.js the same day)
//   - an offline start, an unsent edit and another device's change meanwhile (the base is persisted in swlab_base, card 1260), also a page
//     reopened online with an edit left unsent, and a corrupt swlab_base
//   - the pagehide keepalive send: a patch of only what changed, repeated pagehide (bfcache), nothing dirty / offline sends nothing
//   - a lost answer: the retried patch must not undo what another device changed in between
//   - a send of the value already on the server sends nothing and keeps the version
//   - an old page's whole-value {set} while this store has a pending edit
//   - array values with nulls, type changes of the whole key, three devices x seeded random storms (own params must all survive)
//   - param names that are Object.prototype members (latent defect found 21.12, fixed the same day)
// A case marked XFAIL documents a defect: it passes while the defect exists and turns the run RED ("XPASS") when it is fixed, so the marker
// gets removed with the fix. Run:
//   node simulator/web/lab/test/store_merge_verify_e2e.mjs      (no PLAYWRIGHT_CORE / CHROMIUM needed)
// A bug this still misses: a real browser's timers and tab visibility (store_e2e.mjs drives those) and a bridge under packet loss.
import net from 'net';
import { createStore } from '../store.js';
import { startScratchBridge } from '../../test/picks_safety.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const problems = [], xfailed = [];
const check = (ok, msg) => { if (!ok) problems.push(msg); console.log(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); return ok; };
/** A case that documents a defect: it holds while the defect exists (prints XFAIL), and fails the run once it is fixed (XPASS). */
const xfail = (ok, defect, msg) => {
  if (ok) { problems.push(`XPASS: ${msg} (the defect "${defect}" is fixed: turn this into a plain check)`); console.log(`XPASS ${msg}`); }
  else { xfailed.push(defect); console.log(`XFAIL ${msg}\n      DEFECT: ${defect}`); }
};
const until = async (fn, ms = 8000, step = 100) => { const t0 = Date.now(); let v; while (Date.now() - t0 < ms) { try { v = await fn(); if (v) return v; } catch { /* retry */ } await sleep(step); } return v; };
const canon = (v) => (Array.isArray(v) ? v.map(canon) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canon(v[k])])) : v);
const same = (a, b) => JSON.stringify(canon(a)) === JSON.stringify(canon(b));
const J = (v) => JSON.stringify(v);
const freePort = () => new Promise((res, rej) => {
  const tryPort = (p) => { if (p > 18999) return rej(new Error('no free port in 18911-18999')); const s = net.createServer(); s.once('error', () => tryPort(p + 1)); s.listen(p, '127.0.0.1', () => s.close(() => res(p))); };
  tryPort(18911 + Math.floor(Math.random() * 60));
});

// the stores' own 2 s pollers are off: every poll / flush here is explicit. `pagehide` handlers are captured, not registered anywhere.
globalThis.setInterval = () => 0;
const pagehide = new Map();   // store -> handler
let capture = null;
globalThis.addEventListener = (ev, fn) => { if (ev === 'pagehide' && capture) capture.push(fn); };

let bridge = null, URL = '';
const server = async () => (await fetch(URL)).json();
const sv = async (k) => (await server()).state[k];
const put = async (body) => (await fetch(URL, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })).json();
function fakeLs() {
  const m = new Map();
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k), key: (i) => [...m.keys()][i] ?? null, get length() { return m.size; }, raw: m };
}
/** A device: its own fake localStorage and a fetch wrapper `nt` (down: throw; loseAnswer: do the next PUT, then fail; log: every request;
 *  hold: a promise every PUT waits for first). */
async function device(who, { ls = fakeLs(), down = false } = {}) {
  const nt = { down, loseAnswer: false, hold: null, log: [], gets: 0 };
  const fetchFn = async (u, o = {}) => {
    const method = o.method || 'GET';
    nt.log.push({ method, body: o.body, keepalive: !!o.keepalive });
    if (nt.down) throw new Error('network down');
    if (method === 'PUT' && nt.hold) await nt.hold;
    const r = await fetch(u, o);
    if (method === 'GET') nt.gets++;
    if (method === 'PUT' && nt.loseAnswer) { nt.loseAnswer = false; throw new Error('answer lost'); }
    return r;
  };
  capture = [];
  const s = createStore({ url: URL, ls, who, fetchFn, log: (m) => console.log(`    ${who}: ${m}`) });
  const r = await s.init();
  pagehide.set(s, capture[0]); capture = null;
  return Object.assign(s, { who, ls, nt, initResult: r, puts: () => nt.log.filter((x) => x.method === 'PUT') });
}
const putParam = (st, key, k, v) => { const o = st.get(key) || {}; if (v === undefined) delete o[k]; else o[k] = v; st.set(key, o); };
const settle = (...stores) => until(async () => {
  for (const s of stores) { await s.flush(); await s.poll(); }
  const state = (await server()).state;
  return stores.every((s) => Object.keys(state).every((k) => same(s.get(k), state[k])));
}, 10000, 200);
const converged = (stores, k) => stores.every((s) => same(s.get(k), stores[0].get(k)));
const mulberry32 = (a) => () => { a |= 0; a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };

let exitCode = 1;
try {
  const port = await freePort();
  bridge = await startScratchBridge({ port });
  URL = `${bridge.url}lab/state`;
  if (!(await fetch(URL)).ok) throw new Error('lab state route not served');
  if ((await server()).version !== 0) throw new Error('the scratch bridge does not start with an empty lab state');

  // ---- 1. first-run seeding by two devices that both saw an EMPTY server: each seeds its own localStorage
  {
    const K = 'swlab:p:seedfx', KA = 'swlab:only:a';
    const lsA = fakeLs(), lsB = fakeLs();
    lsA.setItem(K, J({ a: 1, shared: 'A' })); lsA.setItem(KA, J({ z: 1 }));
    lsB.setItem(K, J({ b: 2, shared: 'B' }));
    // hold both PUTs until both GETs are in: both devices see the empty server, as when two pages open in the same second
    let gets = 0, release; const gate = new Promise((r) => { release = r; });
    const mk = (who, ls) => {
      const fetchFn = async (u, o = {}) => { const m = o.method || 'GET'; if (m === 'PUT') await gate; const r = await fetch(u, o); if (m === 'GET' && ++gets === 2) release(); return r; };
      return createStore({ url: URL, ls, who, fetchFn, log: (msg) => console.log(`    ${who}: ${msg}`) });
    };
    const a = mk('seedA', lsA), b = mk('seedB', lsB);
    await Promise.all([a.init(), b.init()]);
    await settle(a, b);
    const s = await sv(K);
    check(same(await sv(KA), { z: 1 }) && converged([a, b], KA), 'seeding: a key only one device had is kept');
    check(s && s.a === 1 && s.b === 2,   // was XFAIL: seeding sent {set} (whole value), the second PUT replaced the first's params
      `two devices seeding an empty server at the same moment keep both devices' params of one effect (server ${J(s)}, A ${J(a.get(K))}, B ${J(b.get(K))})`);
    check(converged([a, b], K) && same(a.get(K), s), 'seeding: both devices end on the same value (whatever it is)');
  }

  // ---- 2. a top-level value that is a scalar / array on the server replaced by {} on a device
  {
    const KS = 'swlab:v:scalar', KA = 'swlab:v:array', KO = 'swlab:v:nested';
    await put({ set: { [KS]: 5, [KA]: [1, 2], [KO]: { p: 5, q: [1] } } });
    const x = await device('x2'), y = await device('y2');
    x.set(KS, {}); x.set(KA, {}); putParam(x, KO, 'p', {}); putParam(x, KO, 'q', {});
    await x.flush(); await settle(x, y);
    check(same(await sv(KO), { p: {}, q: {} }), `a nested scalar / array replaced by {} reaches the server (${J(await sv(KO))})`);
    check(same(await sv(KS), {}) && same(await sv(KA), {}),   // was XFAIL: pending() skipped every empty diff, also scalar/array -> {}
      `a TOP-LEVEL scalar / array value replaced by {} reaches the server (scalar key ${J(await sv(KS))}, array key ${J(await sv(KA))}; x holds ${J(x.get(KS))} / ${J(x.get(KA))}, y ${J(y.get(KS))} / ${J(y.get(KA))})`);
    check(converged([x, y], KS) && converged([x, y], KA), 'both devices agree on those two keys (the revert is at least consistent)');
  }

  // ---- 3. the store never reached the server at load (offline start), edits a param; another device changed another param meanwhile
  {
    const K = 'swlab:p:offstart';
    await put({ set: { [K]: { a: 1, b: 2 } } });
    const ls = fakeLs();
    await device('x3-first', { ls });                                // fills the localStorage cache with {a:1, b:2}
    const x = await device('x3', { ls, down: true });                // page opened with no connection: init fails
    check(!x.initResult.online, 'offline start: init could not reach the server');
    const y = await device('y3');
    putParam(y, K, 'b', 20); await y.flush();
    check(same(JSON.parse(y.ls.getItem('swlab_base') || '{}')[K], { a: 1, b: 20 }) && !y.ls.getItem('swlab_dirty'),
      `after an online send the persisted base is the value just sent and nothing stays dirty (${y.ls.getItem('swlab_base')})`);
    putParam(x, K, 'a', 10);                                         // edit while offline
    x.nt.down = false;
    await settle(x, y);
    const s = await sv(K);
    check(s.a === 10 && converged([x, y], K), `offline start: the edit arrives and the devices converge (${J(s)})`);
    check(s.b === 20,   // was XFAIL (card 1260): no persisted base, the dirty key went out as the WHOLE cached object and reverted b
      `offline start + edit of a, other device changed b: b keeps the other device's value (${J(s)})`);
  }

  // ---- 3b. the page closed while offline with an unsent edit; it reopens ONLINE (init, not poll, sends it) after another device's change
  {
    const K = 'swlab:p:offreopen';
    await put({ set: { [K]: { a: 1, b: 2, c: 3 } } });
    const ls = fakeLs();
    const x1 = await device('x3b-first', { ls });                    // reached the server once: base {a:1, b:2, c:3}
    x1.nt.down = true; putParam(x1, K, 'a', 10); putParam(x1, K, 'c', undefined); await x1.flush();   // send failed: dirty in its localStorage
    const y = await device('y3b');
    putParam(y, K, 'b', 20); await y.flush();
    const x = await device('x3b', { ls });                           // the same browser, a new page, the server reachable again
    await settle(x, y);
    const s = await sv(K);
    check(same(s, { a: 10, b: 20 }) && converged([x, y], K),
      `reopened online with an offline edit (a 10, c removed): only the edit is sent, the other device's b stays (${J(s)}; x ${J(x.get(K))})`);
  }

  // ---- 3c. a stale or corrupt persisted base is not trusted blindly
  {
    const K = 'swlab:p:offcorrupt';
    await put({ set: { [K]: { a: 1, b: 2 } } });
    const ls = fakeLs();
    await device('x3c-first', { ls });
    ls.setItem('swlab_base', '{not json');                            // corrupt: a whole-value send, as before card 1260 (no crash)
    const x = await device('x3c', { ls, down: true });
    putParam(x, K, 'a', 5); x.nt.down = false;
    await settle(x);
    check(same(await sv(K), { a: 5, b: 2 }) && same(x.get(K), { a: 5, b: 2 }), `a corrupt swlab_base: the store still starts and syncs (${J(await sv(K))})`);
  }

  // ---- 4. pagehide: the keepalive send
  {
    const K = 'swlab:p:hide';
    await put({ set: { [K]: { a: 1, b: 2, c: { d: 1, e: 2 } } } });
    const x = await device('x4'), y = await device('y4');
    putParam(y, K, 'b', 20); await y.flush();                         // x has not polled: it does not know
    putParam(x, K, 'a', 10); const c = x.get(K); c.c.d = 5; x.set(K, c);   // two edits inside the debounce window
    const nPuts = x.puts().length;
    pagehide.get(x)();                                                // the page closes now
    const sent = x.puts().slice(nPuts);
    check(sent.length === 1 && sent[0].keepalive === true, `pagehide sends one keepalive PUT (${sent.length}, keepalive ${sent[0]?.keepalive})`);
    check(sent[0] && same(JSON.parse(sent[0].body).patch, { [K]: { a: 10, c: { d: 5 } } }) && !('set' in JSON.parse(sent[0].body)),
      `the pagehide body is a patch of only the changed params (${sent[0]?.body})`);
    check(await until(async () => same(await sv(K), { a: 10, b: 20, c: { d: 5, e: 2 } }), 5000), `the pagehide patch lands without undoing the other device's b (${J(await sv(K))})`);
    const v0 = (await server()).version;
    pagehide.get(x)(); await sleep(300);                              // pagehide twice (bfcache restore): the same patch again
    check((await server()).version === v0 && same(await sv(K), { a: 10, b: 20, c: { d: 5, e: 2 } }), 'a second pagehide with the same pending edit changes nothing on the server');
    await sleep(500);
    const z = await device('z4');                                      // nothing dirty
    const nz = z.puts().length; pagehide.get(z)();
    check(z.puts().length === nz, 'pagehide with nothing dirty sends nothing');
    const w = await device('w4'); putParam(w, K, 'a', 99); w.nt.down = true; await w.flush();   // offline: the send failed, it knows it is offline
    const nw = w.puts().length; pagehide.get(w)();
    check(w.puts().length === nw && (await sv(K)).a === 10, 'pagehide while offline sends nothing (the edit stays dirty in its localStorage)');
    check(w.ls.raw.get('swlab_dirty') === J([K]), `...and the key is still listed as dirty (${w.ls.raw.get('swlab_dirty')})`);
    await settle(x, y);
  }

  // ---- 5. a lost answer: the PUT was applied, the device never heard; the retry must be harmless
  {
    const K = 'swlab:p:lost';
    await put({ set: { [K]: { a: 1, b: 2 } } });
    const x = await device('x5'), y = await device('y5');
    x.nt.loseAnswer = true;
    putParam(x, K, 'a', 10); await x.flush();                         // applied on the server, the answer is lost
    check(!x.online && (await sv(K)).a === 10, 'the answer was lost: x thinks the send failed, the server has it');
    const v1 = (await server()).version;
    putParam(y, K, 'b', 20); await y.flush();                         // another device changes b meanwhile
    putParam(y, K, 'a', 11); await y.flush();                         // ...and a, later than x
    await x.flush(); await settle(x, y);                              // x retries its (identical) patch
    const s = await sv(K);
    check(s.b === 20, `the retried patch does not touch the param the other device changed (${J(s)})`);
    check(s.a === 10 || s.a === 11, `a: one of the two writes won, devices agree (${J(s)})`);
    check(converged([x, y], K) && same(x.get(K), s), 'and both devices show it');
    console.log(`    note: the retry re-sent a=10 over y's later a=11 -> server a=${s.a} (same param on both: last send wins; by design)`);
    void v1;
  }

  // ---- 6. a send of what the server already holds sends nothing and keeps the version
  {
    const K = 'swlab:p:noop';
    await put({ set: { [K]: { a: 1, nested: { n: [1, 2] } } } });
    const x = await device('x6');
    const v0 = (await server()).version, n0 = x.puts().length;
    x.set(K, { nested: { n: [1, 2] }, a: 1 });                        // same content, other key order
    await x.flush();
    putParam(x, K, 'a', 2); putParam(x, K, 'a', 1);                    // changed and changed back inside one debounce window
    await x.flush(); await sleep(500);
    check(x.puts().length === n0 && (await server()).version === v0, `no PUT for an edit that ends where it started (${x.puts().length - n0} PUTs, version ${v0} -> ${(await server()).version})`);
    check(x.ls.raw.get('swlab_dirty') === undefined, 'and the key is not left dirty');
  }

  // ---- 7. an old page's whole-value {set} lands while this store has a pending edit
  {
    const K = 'swlab:p:oldpage';
    await put({ set: { [K]: { a: 1, b: 2 } } });
    const x = await device('x7');
    putParam(x, K, 'a', 5);                                            // pending
    x.nt.down = true; await x.flush();                                 // the send fails: the key stays dirty
    await put({ set: { [K]: { b: 9, c: 3 } }, who: 'old page' });       // an old page replaces the whole value
    x.nt.down = false; await x.poll();                                 // adopts the server's value under the pending edit, then sends it
    check(same(x.get(K), { a: 5, b: 9, c: 3 }), `a pending local edit is laid over the old page's whole value (${J(x.get(K))})`);
    await settle(x);
    check(same(await sv(K), { a: 5, b: 9, c: 3 }), `...and the server ends with both (${J(await sv(K))})`);
  }

  // ---- 8. arrays with nulls, arrays of objects, whole-key type changes
  {
    const K = 'swlab:p:arrays';
    await put({ set: { [K]: { a: 1 } } });
    const x = await device('x8'), y = await device('y8');
    putParam(x, K, 'curve', [0, null, { n: null, m: [null] }, 1]); await x.flush(); await settle(x, y);
    check(same(await sv(K), { a: 1, curve: [0, null, { n: null, m: [null] }, 1] }) && same(y.get(K)?.curve, [0, null, { n: null, m: [null] }, 1]), `nulls inside an array are data (${J((await sv(K))?.curve)})`);
    putParam(y, K, 'curve', [0, null, { n: null, m: [null] }, 2]); putParam(x, K, 'a', 3); await Promise.all([x.flush(), y.flush()]); await settle(x, y);
    check(same(await sv(K), { a: 3, curve: [0, null, { n: null, m: [null] }, 2] }), `changing one array element replaces the array, another param survives (${J(await sv(K))})`);
    // the whole key: object -> string -> object -> array -> object, while the other device edits a param each time
    for (const to of ['inferno', { z: 1 }, [1, 2], { z: 2 }]) {
      x.set(K, to); await x.flush();
      putParam(y, K, 'yy', (y.get(K)?.yy || 0) + 1); await y.flush(); await settle(x, y);
      const s = await sv(K);
      check(converged([x, y], K) && same(x.get(K), s) && s !== undefined, `whole-key type change to ${J(to)} then the other device's patch: converged on ${J(s)}`);
    }
  }

  // ---- 9. three devices x seeded random storms: every device's OWN params must all survive, whatever the others do
  for (const seed of [1, 2, 3]) {
    const K = `swlab:p:storm${seed}`, KS = `swlab:sceneov${seed}`;
    await put({ set: { [K]: { base: 0 }, [KS]: { storm: { bg: '#000' } } } });
    const ds = [await device(`s${seed}a`), await device(`s${seed}b`), await device(`s${seed}c`)];
    const rnd = mulberry32(seed * 7919), model = ds.map(() => ({})), scene = ds.map(() => ({}));
    const val = () => { const r = rnd(); return r < 0.2 ? Math.round(rnd() * 100) / 100 : r < 0.3 ? rnd() < 0.5 : r < 0.45 ? `s${Math.floor(rnd() * 9)}` : r < 0.6 ? [Math.floor(rnd() * 5), null, Math.floor(rnd() * 5)] : r < 0.8 ? { m: { n: Math.floor(rnd() * 9) }, o: Math.floor(rnd() * 9) } : r < 0.9 ? {} : [] ; };
    for (let step = 0; step < 45; step++) {
      const i = Math.floor(rnd() * 3), d = ds[i], r = rnd();
      if (r < 0.62) { const p = `p${i}_${Math.floor(rnd() * 4)}`, v = val(); putParam(d, K, p, v); model[i][p] = v; }
      else if (r < 0.72) { const p = `p${i}_${Math.floor(rnd() * 4)}`; putParam(d, K, p, undefined); delete model[i][p]; }
      else if (r < 0.82) { const sc = ['storm', 'inferno', 'ice'][i], kk = `k${Math.floor(rnd() * 3)}`, v = `#${Math.floor(rnd() * 999)}`; const o = d.get(KS) || {}; o[sc] = { ...(o[sc] || {}), [kk]: v }; d.set(KS, o); scene[i][kk] = v; }
      else if (r < 0.9) await d.flush();
      else if (r < 0.97) await d.poll();
      else await sleep(350);
      await sleep(Math.floor(rnd() * 25));
    }
    await settle(...ds);
    const s = await sv(K), ss = await sv(KS);
    let bad = [];
    ds.forEach((d, i) => { for (const [p, v] of Object.entries(model[i])) if (!same(s?.[p], v)) bad.push(`${p}: want ${J(v)} got ${J(s?.[p])}`); for (const p of Object.keys(s || {})) if (p.startsWith(`p${i}_`) && !(p in model[i])) bad.push(`${p}: ghost ${J(s[p])}`); });
    check(!bad.length && converged(ds, K), `storm ${seed}: every device's own params survived 45 interleaved steps and all three agree (${bad.slice(0, 3).join('; ')})`);
    const wantScene = { storm: { bg: '#000', ...scene[0] }, inferno: scene[1], ice: scene[2] };
    for (const sc of ['inferno', 'ice']) if (!Object.keys(wantScene[sc] || {}).length) delete wantScene[sc];
    check(same(ss, wantScene) && converged(ds, KS), `storm ${seed}: nested scene overrides of the three devices all survived (${same(ss, wantScene) ? 'ok' : `want ${J(wantScene)} got ${J(ss)}`})`);
  }

  // ---- 10. params named like Object.prototype members (latent: the lab has no such param)
  {
    const K = 'swlab:p:protonames';
    await put({ set: { [K]: { keep: 1, constructor: 1, toString: 2, valueOf: 3, hasOwnProperty: 4 } } });
    const x = await device('x10'), y = await device('y10');
    for (const n of ['constructor', 'toString', 'valueOf', 'hasOwnProperty']) putParam(x, K, n, undefined);
    await x.flush(); await settle(x, y);
    const s = await sv(K);
    check(same(s, { keep: 1 }),   // was XFAIL: diff() tested membership with `in` (prototype chain included)
      `removing params named constructor / toString / valueOf / hasOwnProperty reaches the server (${J(s)})`);
    putParam(x, K, 'valueOf', 7); putParam(x, K, 'toString', { a: 1 }); await x.flush(); await settle(x, y);
    check(((await sv(K)) || {}).valueOf !== Object.prototype.valueOf, 'setting params with such names does not throw');
  }

  // ---- 10b. a param named __proto__ (card 1260: an assignment out['__proto__'] = v sets the prototype, the param was dropped)
  {
    const K = 'swlab:p:protokey';
    await put({ set: { [K]: { keep: 1 } } });
    const x = await device('x10b'), y = await device('y10b');
    const o = x.get(K); Object.defineProperty(o, '__proto__', { value: 5, enumerable: true, writable: true, configurable: true }); x.set(K, o);
    await x.flush(); await settle(x, y);
    const raw = await (await fetch(URL)).text();
    check(/"__proto__": ?5/.test(raw) && Object.hasOwn(y.get(K), '__proto__') && y.get(K).__proto__ === 5,
      `setting a param named __proto__ reaches the server and the other device (${raw.slice(0, 160)})`);
    const o2 = y.get(K); delete o2.__proto__; y.set(K, o2); await y.flush(); await settle(x, y);
    check(same(await sv(K), { keep: 1 }) && !Object.hasOwn(x.get(K), '__proto__'), `removing the __proto__ param reaches the server and the other device (${J(await sv(K))})`);
  }

  // ---- 11. seeding when the server already holds the key by the time the seeding patch lands, a cached value with nested nulls / arrays
  {
    // the server must be EMPTY for seeding: a second scratch bridge (own state dir), the URL swapped back afterwards
    const bridge2 = await startScratchBridge({ port: await freePort() }), url1 = URL;
    URL = `${bridge2.url}lab/state`;
    try {
    const K = 'swlab:p:seedlate', KN = 'swlab:p:seednull', KR = 'swlab:v:seedarr';
    const ls = fakeLs();
    ls.setItem(K, J({ a: 1, shared: 'A' })); ls.setItem(KN, J({ x: null, y: 2, deep: { n: null, m: 1 } })); ls.setItem(KR, J([1, null, 2]));
    let release; const gate = new Promise((r) => { release = r; }); let gotGet = null; const gotGetP = new Promise((r) => { gotGet = r; });
    const fetchFn = async (u, o = {}) => { const m = o.method || 'GET'; if (m === 'PUT') await gate; const r = await fetch(u, o); if (m === 'GET') gotGet(); return r; };
    const a = createStore({ url: URL, ls, who: 'seedlate', fetchFn, log: (msg) => console.log(`    seedlate: ${msg}`) });
    const initP = a.init(); await gotGetP;                    // A has seen the EMPTY server and holds its seeding PUT
    await put({ set: { [K]: { b: 2, shared: 'B' } } });       // another device wrote the same key meanwhile
    release(); await initP;
    check(same(await sv(K), { a: 1, b: 2, shared: 'A' }), `a late seeding patch merges into what the server already holds (${J(await sv(K))})`);
    check(same(await sv(KN), { y: 2, deep: { m: 1 } }) && same(await sv(KR), [1, null, 2]), `nested nulls are dropped by the patch, an array keeps its null (${J(await sv(KN))} / ${J(await sv(KR))})`);
    putParam(a, K, 'a', 3);                                   // edit before the first poll: base still holds the local seeded value
    await a.flush();
    check(same(await sv(K), { a: 3, b: 2, shared: 'A' }), `an edit right after seeding keeps the other device's param (${J(await sv(K))})`);
    await a.poll();
    check(same(a.get(K), { a: 3, b: 2, shared: 'A' }) && same(a.get(KN), await sv(KN)), `the next poll brings memory to the server's merged value (${J(a.get(K))} / ${J(a.get(KN))})`);
    putParam(a, KN, 'y', undefined); await a.flush();         // base after the poll is the server's value: this removal diffs from it
    check(same(await sv(KN), { deep: { m: 1 } }), `removing a param after seeding diffs from the server's value (${J(await sv(KN))})`);
    } finally { URL = url1; await bridge2.stop().catch(() => {}); }
  }

  exitCode = problems.length ? 1 : 0;
} catch (e) {
  console.log(`exception: ${e.stack || e}`);
} finally {
  if (bridge) await bridge.stop().catch(() => {});
}
console.log(`\n${xfailed.length} known defect(s) documented as XFAIL${xfailed.length ? ':\n- ' + xfailed.join('\n- ') : ''}`);
console.log(problems.length ? `\n${problems.length} problem(s):\n- ${problems.join('\n- ')}` : '\nall ok');
process.exit(exitCode);
