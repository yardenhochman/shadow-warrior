// Two devices tuning one effect never overwrite each other (board card 1022). The lab's store (store.js) against a real bridge's /lab/state
// (simulator/live/lab_state.py), two store instances = the phone and the PC, each with its own fake localStorage, no browser:
//   - both change DIFFERENT params of swlab:p:shout within 2 s: both values end up on the server and in both stores;
//   - one removes a param (reset) while the other changes another: the removal stays (an explicit delete), the other change survives;
//   - nested objects (swlab:sceneov {scene: {key: value}}): different scenes and different keys of one scene, concurrently;
//   - a change that arrives while this store has its own pending: memory shows both at once, the pending one is still sent;
//   - deleting a whole key and the old whole-value protocol ({key, value} / {set}) still replace.
// Its own bridge on a free port with a temp state dir and no strip (never 8091, never WLED, never ~/.local/state/sw-bridge).
// Run: node simulator/web/lab/test/store_merge_e2e.mjs
import { spawn } from 'child_process';
import { mkdtempSync, rmSync, readFileSync } from 'fs';
import { tmpdir } from 'os';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import net from 'net';
import { createStore } from '../store.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const problems = [];
const check = (ok, msg) => { if (!ok) problems.push(msg); console.log(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); return ok; };
const until = async (fn, ms = 6000, step = 100) => { const t0 = Date.now(); let v; while (Date.now() - t0 < ms) { try { v = await fn(); if (v) return v; } catch { /* retry */ } await sleep(step); } return v; };
const freePort = () => new Promise((res) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); });
const canon = (v) => (Array.isArray(v) ? v.map(canon) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canon(v[k])])) : v);
const same = (a, b) => JSON.stringify(canon(a)) === JSON.stringify(canon(b));   // key order is not a difference (the file is written with sort_keys)

const port = await freePort();
if ([8091, 19400].includes(port)) throw new Error(`port ${port} is the live rig's`);
const stateDir = mkdtempSync(join(tmpdir(), 'sw-labmerge-'));
const URL = `http://127.0.0.1:${port}/lab/state`;
const env = { ...process.env, SW_BRIDGE_STATE_DIR: stateDir }; delete env.DISPLAY; delete env.WAYLAND_DISPLAY; delete env.WLED_HOST;
const bridge = spawn('uv', ['run', '-q', join(ROOT, 'simulator/live/bridge.py'), '--no-ble', '--no-picks-commit', '--port', String(port), '--host', '127.0.0.1', '--state-dir', stateDir],
  { env, cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
let blog = ''; bridge.stdout.on('data', (d) => { blog += d; }); bridge.stderr.on('data', (d) => { blog += d; });
const server = async () => (await fetch(URL)).json();
const put = async (body) => (await fetch(URL, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })).json();

/** A Storage stand-in (the browser's localStorage) for one device. */
function fakeLs() {
  const m = new Map();
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k), key: (i) => [...m.keys()][i] ?? null, get length() { return m.size; } };
}
const device = async (who) => { const s = createStore({ url: URL, ls: fakeLs(), who, log: (m) => console.log(`    ${who}: ${m}`) }); const r = await s.init(); return Object.assign(s, { who, initResult: r }); };
/** What the lab does on a slider (lab.js putParam): read the effect's object, change one param, write the whole object back. */
const putParam = (st, key, k, v) => { const o = st.get(key) || {}; if (v === undefined) delete o[k]; else o[k] = v; st.set(key, o); };
const settle = (...stores) => until(async () => { for (const s of stores) { await s.flush(); await s.poll(); } const sv = (await server()).state; return stores.every((s) => Object.keys(sv).every((k) => same(s.get(k), sv[k]))); }, 8000, 200);

let exitCode = 1;
try {
  if (!await until(async () => (await fetch(URL)).ok, 30000, 200)) throw new Error(`bridge did not start:\n${blog.slice(-2000)}`);
  await put({ set: { 'swlab:p:shout': { whiten: 0.37, rampAt: 0.9, flickStyle: 1 }, 'swlab:sceneov': { storm: { bg: '#000010' } } }, who: 'seed' });
  const pc = await device('pc'), phone = await device('phone');
  check(pc.initResult.online && phone.initResult.online && same(pc.get('swlab:p:shout'), phone.get('swlab:p:shout')), 'both devices load the same swlab:p:shout from the server');

  // ---- 1. different params of one effect, 150 ms apart (inside one debounce + poll window)
  putParam(pc, 'swlab:p:shout', 'whiten', 0.5);
  await sleep(150);
  putParam(phone, 'swlab:p:shout', 'rampAt', 0.7);
  await sleep(2000);   // both debounced sends are out; no poll forced yet
  let sv = (await server()).state['swlab:p:shout'];
  check(sv?.whiten === 0.5 && sv?.rampAt === 0.7 && sv?.flickStyle === 1, `two devices, two params within 2 s: the server keeps both (${JSON.stringify(sv)})`);
  await settle(pc, phone);
  check(pc.get('swlab:p:shout')?.rampAt === 0.7 && phone.get('swlab:p:shout')?.whiten === 0.5, `each device shows the other's change (pc ${JSON.stringify(pc.get('swlab:p:shout'))}, phone ${JSON.stringify(phone.get('swlab:p:shout'))})`);

  // ---- 2. a param removed (reset to its default) on one device while the other changes another param
  putParam(phone, 'swlab:p:shout', 'flickStyle', undefined);
  putParam(pc, 'swlab:p:shout', 'whiten', 0.6);
  await sleep(1500);
  sv = (await server()).state['swlab:p:shout'];
  check(sv && !('flickStyle' in sv) && sv.whiten === 0.6 && sv.rampAt === 0.7, `a removed param stays removed and the other device's change survives (${JSON.stringify(sv)})`);
  await settle(pc, phone);
  check(!('flickStyle' in (pc.get('swlab:p:shout') || {})) && phone.get('swlab:p:shout')?.whiten === 0.6, 'both devices show the removal and the change');

  // ---- 3. nested: different scenes, and different keys of one scene, concurrently
  { const o = pc.get('swlab:sceneov'); o.storm = { ...o.storm, fg: '#ff0000' }; pc.set('swlab:sceneov', o); }
  { const o = phone.get('swlab:sceneov'); o.inferno = { bg: '#100000' }; o.storm = { ...o.storm, bg: '#000020' }; phone.set('swlab:sceneov', o); }
  await sleep(1500);
  sv = (await server()).state['swlab:sceneov'];
  check(same(sv, { storm: { bg: '#000020', fg: '#ff0000' }, inferno: { bg: '#100000' } }), `nested scene overrides from two devices merge (${JSON.stringify(sv)})`);

  // ---- 4. a remote change arrives while this device has its own send pending: memory shows both at once
  await settle(pc, phone);
  putParam(pc, 'swlab:p:shout', 'capOn', 1);
  await pc.flush();
  putParam(phone, 'swlab:p:shout', 'rampAt', 0.8);   // pending (debounce timer running)
  await phone.poll();
  const mine = phone.get('swlab:p:shout');
  check(mine?.capOn === 1 && mine?.rampAt === 0.8, `a remote change shows while a local send is pending, the local value kept (${JSON.stringify(mine)})`);
  await sleep(1000);
  sv = (await server()).state['swlab:p:shout'];
  check(sv?.capOn === 1 && sv?.rampAt === 0.8, `...and the pending change still reaches the server (${JSON.stringify(sv)})`);

  // ---- 5. a whole key deleted, and the old whole-value protocol, still replace
  pc.set('swlab:sceneov', null);
  await sleep(1000);
  check(!('swlab:sceneov' in (await server()).state), 'store.set(key, null) still deletes the whole key');
  await put({ key: 'swlab:p:rise', value: { a: 1, b: 2 } }); await put({ key: 'swlab:p:rise', value: { a: 3 } });
  check(same((await server()).state['swlab:p:rise'], { a: 3 }), '{key, value} still replaces the whole value');
  await put({ set: { 'swlab:p:rise': { c: 4 } } });
  check(same((await server()).state['swlab:p:rise'], { c: 4 }), '{set} still replaces the whole value');

  // ---- 6. the patch route refuses garbage, changes nothing
  const v0 = (await server()).version;
  const bad = await fetch(URL, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ patch: { 'nope:x': { a: 1 } } }) });
  check(bad.status === 400 && (await server()).version === v0, `a patch with a bad key is refused (HTTP ${bad.status}) and the version stays`);
  const file = JSON.parse(readFileSync(join(stateDir, 'lab-state.json'), 'utf8'));
  const served = (await server()).state; check(same(file.state, served), `the state file on disk matches what the bridge serves (${JSON.stringify(file.state).slice(0, 200)} vs ${JSON.stringify(served).slice(0, 200)})`);
  exitCode = problems.length ? 1 : 0;
} catch (e) {
  console.log(`exception: ${e.stack || e}`);
} finally {
  try { process.kill(-bridge.pid, 'SIGTERM'); } catch { /* gone */ }
  await sleep(300);
  rmSync(stateDir, { recursive: true, force: true });
}
console.log(problems.length ? `\n${problems.length} problem(s):\n- ${problems.join('\n- ')}` : '\nall ok');
process.exit(exitCode);
