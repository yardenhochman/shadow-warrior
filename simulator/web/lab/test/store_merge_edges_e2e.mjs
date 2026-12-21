// Edge cases of the lab store's merge-patch sync (store.js + the bridge's /lab/state), complementing store_merge_e2e.mjs. No browser.
// Own bridge on a free port with a temp state dir and no strip (never 8091, never WLED, never ~/.local/state/sw-bridge); the bridge is
// stopped and restarted on the same port and state dir for the failed-send cases. Only the PID this script started is ever killed.
// Cases marked "KNOWN LIMIT" document behaviour that is a deliberate limitation of RFC 7386 / the base design, not a regression.
// Run: node simulator/web/lab/test/store_merge_edges_e2e.mjs
import { spawn } from 'child_process';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import net from 'net';
import { createStore } from '../store.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const problems = [];
const check = (ok, msg) => { if (!ok) problems.push(msg); console.log(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); return ok; };
const until = async (fn, ms = 8000, step = 100) => { const t0 = Date.now(); let v; while (Date.now() - t0 < ms) { try { v = await fn(); if (v) return v; } catch { /* retry */ } await sleep(step); } return v; };
const freePort = () => new Promise((res) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); });
const canon = (v) => (Array.isArray(v) ? v.map(canon) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canon(v[k])])) : v);
const same = (a, b) => JSON.stringify(canon(a)) === JSON.stringify(canon(b));
const J = (v) => JSON.stringify(v);

// the stores' own 2 s pollers are off: every poll/flush here is explicit, so earlier cases' stores cannot act during later ones
globalThis.setInterval = () => 0;

const port = await freePort();
if ([8091, 19400].includes(port)) throw new Error(`port ${port} is the live rig's`);
const stateDir = mkdtempSync(join(tmpdir(), 'sw-labedges-'));
const URL = `http://127.0.0.1:${port}/lab/state`;
const env = { ...process.env, SW_BRIDGE_STATE_DIR: stateDir }; delete env.DISPLAY; delete env.WAYLAND_DISPLAY; delete env.WLED_HOST;
let bridge = null, blog = '';
function startBridge() {
  bridge = spawn('uv', ['run', '-q', join(ROOT, 'simulator/live/bridge.py'), '--no-ble', '--no-picks-commit', '--port', String(port), '--host', '127.0.0.1', '--state-dir', stateDir],
    { env, cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
  bridge.stdout.on('data', (d) => { blog += d; }); bridge.stderr.on('data', (d) => { blog += d; });
  return until(async () => (await fetch(URL)).ok, 40000, 200);
}
async function stopBridge() {
  const b = bridge; bridge = null; if (!b) return;
  const gone = new Promise((r) => b.once('exit', r));
  try { process.kill(-b.pid, 'SIGTERM'); } catch { /* gone */ }
  await Promise.race([gone, sleep(8000)]);
  await until(async () => { try { await fetch(URL); return false; } catch { return true; } }, 8000, 100);
}
const server = async () => (await fetch(URL)).json();
const sv = async (k) => (await server()).state[k];
const put = async (body) => (await fetch(URL, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })).json();

function fakeLs() {
  const m = new Map();
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k), key: (i) => [...m.keys()][i] ?? null, get length() { return m.size; } };
}
const device = async (who, ls = fakeLs(), fetchFn) => {
  const s = createStore({ url: URL, ls, who, fetchFn, log: (m) => console.log(`    ${who}: ${m}`) });
  const r = await s.init(); return Object.assign(s, { who, ls, initResult: r });
};
const putParam = (st, key, k, v) => { const o = st.get(key) || {}; if (v === undefined) delete o[k]; else o[k] = v; st.set(key, o); };
const settle = (...stores) => until(async () => {
  for (const s of stores) { await s.flush(); await s.poll(); }
  const state = (await server()).state;
  return stores.every((s) => Object.keys(state).every((k) => same(s.get(k), state[k])) && Object.keys(state).length >= 0);
}, 10000, 200);
const converged = (stores, k) => stores.every((s) => same(s.get(k), stores[0].get(k)));

let exitCode = 1;
try {
  if (!await startBridge()) throw new Error(`bridge did not start:\n${blog.slice(-2000)}`);

  // ---- 1. a failed send (bridge down) kept dirty, then sent after the restart; meanwhile the other device changed another param
  {
    const K = 'swlab:p:edge1';
    await put({ set: { [K]: { a: 1, b: 2, c: 3 } }, who: 'seed' });
    const pc = await device('pc1'), phone = await device('phone1');
    await stopBridge();
    putParam(pc, K, 'a', 10);
    await pc.flush();                                   // fails: bridge is down
    check(!pc.online, 'edge1: pc notices the bridge is down');
    check(await startBridge(), 'edge1: bridge restarted on the same port and state dir');
    // a is 1, or already 10 when pc's own 2 s poller reconnected first (a race with this read, not a defect): b and c show the restart kept the file
    const r1 = await sv(K);
    check(r1 && r1.b === 2 && r1.c === 3 && [1, 10].includes(r1.a), `edge1: the restart kept the stored state (${J(r1)})`);
    putParam(phone, K, 'b', 20);                         // phone talks to the restarted bridge first
    await phone.flush();
    await settle(pc, phone);
    const s = await sv(K);
    check(same(s, { a: 10, b: 20, c: 3 }), `edge1: failed pc send + phone's other param both land (${J(s)})`);
    check(converged([pc, phone], K) && same(pc.get(K), s), `edge1: both devices show the server value (pc ${J(pc.get(K))})`);
  }

  // ---- 2. three devices, one param each plus one removal, all inside a single poll window
  {
    const K = 'swlab:p:edge2';
    await put({ set: { [K]: { a: 1, b: 2, c: 3, d: 4 } }, who: 'seed' });
    const ds = [await device('d1'), await device('d2'), await device('d3')];
    putParam(ds[0], K, 'a', 11); putParam(ds[1], K, 'b', 22); putParam(ds[2], K, 'c', undefined);
    await sleep(1200);
    await settle(...ds);
    const s = await sv(K);
    check(same(s, { a: 11, b: 22, d: 4 }), `three devices: a, b changed, c removed, d kept (${J(s)})`);
    check(converged(ds, K) && same(ds[0].get(K), s), 'three devices: all converge on the server value');
  }

  // ---- 3. the same param on both devices: later write wins, every copy equal, other params intact
  {
    const K = 'swlab:p:edge3';
    await put({ set: { [K]: { a: 1, b: 2 } }, who: 'seed' });
    const x = await device('x3'), y = await device('y3');
    putParam(x, K, 'a', 100); await x.flush();
    await sleep(50);
    putParam(y, K, 'a', 200); await y.flush();
    await settle(x, y);
    const s = await sv(K);
    check(s.a === 200 && s.b === 2 && converged([x, y], K) && same(x.get(K), s), `same param on both: later write wins, converged (${J(s)})`);
    // simultaneous (both pending, flushed concurrently): either may win but never a mix or a loss of b
    putParam(x, K, 'a', 7); putParam(y, K, 'a', 8);
    await Promise.all([x.flush(), y.flush()]);
    await settle(x, y);
    const s2 = await sv(K);
    check((s2.a === 7 || s2.a === 8) && s2.b === 2 && converged([x, y], K) && same(x.get(K), s2), `same param, concurrent flush: one wins, converged (${J(s2)})`);
  }

  // ---- 4. a param that goes number -> array -> nested object -> number; other device's param untouched
  {
    const K = 'swlab:p:edge4';
    await put({ set: { [K]: { a: 1, other: 5 } }, who: 'seed' });
    const x = await device('x4'), y = await device('y4');
    const steps = [[1, [1, 2, 3]], [[1, 2, 3], [1, 2, 4]], [[1, 2, 4], { m: { n: 1 }, o: 2 }], [{ m: { n: 1 }, o: 2 }, { m: { n: 3 } }], [{ m: { n: 3 } }, 0.5], [0.5, [] ], [[], 7]];
    let ok = true; const trail = [];
    for (const [, to] of steps) {
      putParam(x, K, 'a', to); await x.flush();
      putParam(y, K, 'other', (y.get(K)?.other || 0) + 1); await y.flush();
      await settle(x, y);
      const s = await sv(K);
      trail.push(J(s.a));
      if (!same(s.a, to) || !converged([x, y], K) || !same(x.get(K), s)) ok = false;
    }
    check(ok && (await sv(K)).a === 7, `param type changes (number/array/object/empty array/number) all replicate exactly (${trail.join(' -> ')})`);
    check((await sv(K)).other === 5 + steps.length, `the other device's counter param survived every type change (${(await sv(K)).other})`);
  }

  // ---- 5. nested object replaced by a scalar by one device while the other edits inside it (type conflict)
  {
    const K = 'swlab:p:edge5';
    await put({ set: { [K]: { a: { m: 1, n: 2 }, z: 0 } }, who: 'seed' });
    const x = await device('x5'), y = await device('y5');
    putParam(x, K, 'a', 9); await x.flush();            // a is now a scalar on the server
    putParam(y, K, 'a', { m: 1, n: 5 });                 // y still thinks a is an object, edits n
    await y.flush(); await settle(x, y);
    const s = await sv(K);
    check(converged([x, y], K) && same(x.get(K), s) && s.z === 0 && (same(s.a, 9) || same(s.a, { n: 5 })), `scalar vs nested edit: converged; either the scalar or the patched object, never a mix with a stale m (RFC 7386: a patch object replaces a scalar, y's unchanged m is not re-sent) (${J(s)})`);
  }

  // ---- 6. whole-object reset: set(key, {}) after base had params
  {
    const K = 'swlab:p:edge6';
    await put({ set: { [K]: { a: 1, b: 2, n: { q: 1 } } }, who: 'seed' });
    const x = await device('x6'), y = await device('y6');
    x.set(K, {}); await x.flush(); await settle(x, y);
    const s = (await server()).state;
    check(K in s && same(s[K], {}), `set(key, {}) deletes every param on the server and keeps the key as {} (${J(s[K])})`);
    check(same(y.get(K), {}) && same(x.get(K), {}), `set(key, {}) reaches the other device (y: ${J(y.get(K))})`);
    putParam(y, K, 'a', 5); await y.flush(); await settle(x, y);
    check(same(await sv(K), { a: 5 }) && same(x.get(K), { a: 5 }), `after a reset a new param starts clean, no resurrected old params (${J(await sv(K))})`);
  }

  // ---- 7. set(key, {}) on a key the server never had: KNOWN LIMIT? the empty object has no patch
  {
    const K = 'swlab:p:edge7';
    const x = await device('x7'), y = await device('y7');
    x.set(K, {}); await x.flush(); await settle(x, y);
    const s = (await server()).state;
    check(K in s, `an empty object set on a brand-new key reaches the server (server has key: ${K in s}; x holds ${J(x.get(K))}, y ${J(y.get(K))})`);
  }

  // ---- 8. a whole key deleted on one device while the other edits a param of it
  {
    const K = 'swlab:p:edge8';
    await put({ set: { [K]: { a: 1, b: 2 } }, who: 'seed' });
    const x = await device('x8'), y = await device('y8');
    x.set(K, null); await x.flush();                     // delete first
    putParam(y, K, 'b', 3); await y.flush();             // then y patches the deleted key
    await sleep(700);                                     // let both 300 ms debounce timers run out
    await settle(x, y);
    const s = await sv(K);
    check(converged([x, y], K) && same(x.get(K), s ?? null), `delete vs edit: both devices converge on the server (server ${J(s)}, x ${J(x.get(K))}, y ${J(y.get(K))})`);
    check(s === undefined || same(s, { b: 3 }), `delete vs edit: the edit re-creates the key with only the edited param, no ghost of a (${J(s)})`);
    // opposite order: edit arrives first, then the delete
    await put({ set: { [K]: { a: 1, b: 2 } }, who: 'seed' }); await settle(x, y);
    putParam(y, K, 'b', 4); await y.flush();
    x.set(K, null); await x.flush();
    await sleep(700);
    await settle(x, y);
    const s2 = await sv(K);
    check(s2 === undefined && converged([x, y], K) && x.get(K) === null, `edit then delete: the key ends deleted everywhere (${J(s2)})`);
  }

  // ---- 8b. the same two conflicts, but the poll adopting the other device's change lands inside the 300 ms debounce window that is
  //          still open after a send already went out (flush() called by a poll; the key is clean but its timer has not fired yet)
  {
    const K = 'swlab:p:edge8b';
    await put({ set: { [K]: { a: 1, b: 2 } }, who: 'seed' });
    const x = await device('x8b'), y = await device('y8b');
    putParam(y, K, 'b', 4); await y.flush();              // y's timer is still running; its key is already clean
    await put({ key: K, value: null, who: 'other' });     // a third device deletes the key
    await y.poll();
    await sleep(700); await y.poll(); await x.poll();
    check((await sv(K)) === undefined && x.get(K) === null && y.get(K) === null, `remote delete adopted inside the debounce window of an already-sent edit (server ${J(await sv(K))}, x ${J(x.get(K))}, y ${J(y.get(K))}; a stuck {} on y is a ghost key)`);
    const K2 = 'swlab:p:edge8c';
    await put({ set: { [K2]: { a: 1, b: 2 } }, who: 'seed' });
    const p = await device('p8c'), q = await device('q8c');
    p.set(K2, null); await p.flush();                     // p deleted it, send done, timer still running
    await put({ patch: { [K2]: { b: 3 } }, who: 'other' }); // another device re-creates it with a patch
    await p.poll(); await sleep(700); await p.poll(); await q.poll();
    check(same(p.get(K2), await sv(K2)) && same(q.get(K2), await sv(K2)), `remote re-creation adopted inside the debounce window of an already-sent delete (server ${J(await sv(K2))}, p ${J(p.get(K2))}, q ${J(q.get(K2))})`);
  }

  // ---- 9. flush racing with poll, and an edit made while a send is in flight
  {
    const K = 'swlab:p:edge9';
    await put({ set: { [K]: { a: 1, b: 2 } }, who: 'seed' });
    let delay = 0;
    const slow = async (u, o) => { if (delay && o?.method === 'PUT') await sleep(delay); return fetch(u, o); };
    const x = await device('x9', fakeLs(), slow), y = await device('y9');
    putParam(y, K, 'b', 20); await y.flush();
    putParam(x, K, 'a', 10);
    await Promise.all([x.flush(), x.poll(), x.flush(), x.poll()]);
    await settle(x, y);
    check(same(await sv(K), { a: 10, b: 20 }) && same(x.get(K), { a: 10, b: 20 }), `flush and poll concurrently: both changes land (${J(await sv(K))})`);
    delay = 800;
    putParam(x, K, 'a', 11);
    const inflight = x.flush();
    await sleep(200);
    putParam(x, K, 'a', 12);                              // edited while the first send is on the wire
    putParam(x, K, 'c', 3);
    await inflight;
    delay = 0;
    await settle(x, y);
    const s = await sv(K);
    check(s.a === 12 && s.c === 3 && s.b === 20 && same(x.get(K), s) && same(y.get(K), s), `an edit made while a send is in flight is not lost (${J(s)})`);
    // a poll that adopts the server's state between the send and the next edit
    delay = 500;
    putParam(x, K, 'b', 21); const f2 = x.flush(); const p2 = x.poll();
    putParam(x, K, 'b', 22);
    await Promise.all([f2, p2]); delay = 0; await settle(x, y);
    check((await sv(K)).b === 22 && same(x.get(K), await sv(K)), `edit during concurrent flush+poll ends at the last value (${J(await sv(K))})`);
  }

  // ---- 10. value types 1 vs true vs 1.0 vs "1" vs 0 vs false vs ""
  {
    const K = 'swlab:p:edge10';
    await put({ set: { [K]: { v: 1, keep: 'k' } }, who: 'seed' });
    const x = await device('x10'), y = await device('y10');
    let ok = true; const seen = [];
    for (const v of [true, 1, 1.0, '1', 0, false, '', 1.5, true, 1]) {
      putParam(x, K, 'v', v); await x.flush(); await settle(x, y);
      const s = (await sv(K)).v;
      seen.push(J(s));
      if (s !== v || y.get(K).v !== v) ok = false;
    }
    check(ok && (await sv(K)).keep === 'k', `1 / true / 1.0 / "1" / 0 / false / "" keep their JSON type on server and other device (${seen.join(' ')})`);
  }

  // ---- 11. KNOWN LIMIT: a param set to null is indistinguishable from a removed one (RFC 7386 has no null value)
  {
    const K = 'swlab:p:edge11';
    await put({ set: { [K]: { a: 1, b: 2 } }, who: 'seed' });
    const x = await device('x11'), y = await device('y11');
    putParam(x, K, 'a', null); await x.flush(); await settle(x, y);
    const s = await sv(K);
    check(same(s, { b: 2 }) && same(x.get(K), s) && same(y.get(K), s), `KNOWN LIMIT: a param set to null is stored as removed, all three agree (${J(s)}, x ${J(x.get(K))})`);
  }

  // ---- 12. keys that exist on one device only, and a key created on one device appears on the other
  {
    const A = 'swlab:p:edge12a', B = 'swlab:p:edge12b';
    const x = await device('x12'), y = await device('y12');
    x.set(A, { a: 1 }); y.set(B, { b: 2 });
    await sleep(800); await settle(x, y);
    check(same(x.get(B), { b: 2 }) && same(y.get(A), { a: 1 }), `each device gets the key only the other had (x:B ${J(x.get(B))}, y:A ${J(y.get(A))})`);
    putParam(x, A, 'z', 9); putParam(y, B, 'z', 8); await sleep(800); await settle(x, y);
    check(same(await sv(A), { a: 1, z: 9 }) && same(await sv(B), { b: 2, z: 8 }), 'one-device keys keep merging after they exist everywhere');
  }

  // ---- 13. a key created concurrently on two devices (neither has a base): params merge, no loss
  {
    const K = 'swlab:p:edge13';
    const x = await device('x13'), y = await device('y13');
    putParam(x, K, 'a', 1); putParam(y, K, 'b', 2);
    await Promise.all([x.flush(), y.flush()]); await settle(x, y);
    const s = await sv(K);
    check(same(s, { a: 1, b: 2 }) && converged([x, y], K) && same(x.get(K), s), `new key made on two devices at once keeps both params (${J(s)})`);
  }

  // ---- 14. repeated failed sends: many edits while the bridge is down, one send after it returns
  {
    const K = 'swlab:p:edge14';
    await put({ set: { [K]: { a: 1, b: 2 } }, who: 'seed' });
    const x = await device('x14'), y = await device('y14');
    await stopBridge();
    for (let i = 0; i < 4; i++) { putParam(x, K, 'a', 100 + i); await x.flush(); await x.poll(); }
    putParam(x, K, 'b', undefined); await x.flush();
    await startBridge();
    putParam(y, K, 'c', 3); await y.flush();
    await settle(x, y);
    const s = await sv(K);
    check(same(s, { a: 103, c: 3 }) && same(x.get(K), s) && same(y.get(K), s), `edits made across several failed sends arrive once, with a remote param kept (${J(s)})`);
  }

  // ---- 15. KNOWN LIMIT: a reload (new store, same localStorage) with an unsent offline edit: the whole cached object is the patch source,
  //          so a param another device changed meanwhile is reverted to the cached value (base is not persisted across reloads).
  {
    const K = 'swlab:p:edge15';
    await put({ set: { [K]: { a: 1, b: 2 } }, who: 'seed' });
    const ls = fakeLs();
    const x = await device('x15', ls), y = await device('y15');
    await stopBridge();
    putParam(x, K, 'a', 10); await x.flush();            // dirty in ls, send failed
    await startBridge();
    putParam(y, K, 'b', 20); await y.flush();            // another device changes b meanwhile
    const x2 = await device('x15-reload', ls);            // page reload: new store over the same localStorage
    await settle(x2, y);
    const s = await sv(K);
    check(s.a === 10 && converged([x2, y], K), `KNOWN LIMIT: offline edit + reload: the edit is sent and all converge; the other device's b=20 ${s.b === 20 ? 'survived' : 'was reverted to the stale cached 2 (base is not persisted across reloads)'} (${J(s)})`);
  }

  // ---- 16. the unsent edit survives a reload when nobody else changed anything
  {
    const K = 'swlab:p:edge16';
    await put({ set: { [K]: { a: 1, b: 2 } }, who: 'seed' });
    const ls = fakeLs();
    const x = await device('x16', ls);
    await stopBridge();
    putParam(x, K, 'a', 10); await x.flush();
    await startBridge();
    const x2 = await device('x16-reload', ls);
    await settle(x2);
    check(same(await sv(K), { a: 10, b: 2 }) && same(x2.get(K), { a: 10, b: 2 }), `offline edit sent after a reload (${J(await sv(K))})`);
  }

  // ---- 17. the state file on disk survives a bridge restart and matches what is served
  {
    const before = (await server()).state;
    await stopBridge(); await startBridge();
    const after = (await server()).state;
    check(same(before, after), 'bridge restart keeps every key written by patches (file round trip)');
  }

  exitCode = problems.length ? 1 : 0;
} catch (e) {
  console.log(`exception: ${e.stack || e}`);
} finally {
  await stopBridge();
  rmSync(stateDir, { recursive: true, force: true });
}
console.log(problems.length ? `\n${problems.length} problem(s):\n- ${problems.join('\n- ')}` : '\nall ok');
process.exit(exitCode);
