// verify_all.mjs must refuse, before it starts anything, to run against the rig: port 8091 / 19400 / outside 18800-18999, an inherited LIVE_URL / SIM_URL /
// MUSIC_URL on those ports, and one that is a bridge serving the live checkout. Plain node; fake bridge on :18990 for the last case.
//   node simulator/web/test/verify_all_check.mjs
// A bug this still misses: a refusal that works but a runner that then starts a bridge on the live state dir (startScratchBridge passes --state-dir; the
// scratch bridge test is in picks_safety_check.mjs / the e2e rows).
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { LIVE_CHECKOUT } from './picks_safety.mjs';
const here = dirname(fileURLToPath(import.meta.url)), script = join(here, 'verify_all.mjs');
let bad = 0;
const check = (ok, msg) => { if (!ok) { bad++; console.log(`FAIL  ${msg}`); } else console.log(`ok    ${msg}`); };
const run = (args, env = {}) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', env: { ...process.env, LIVE_URL: '', SIM_URL: '', MUSIC_URL: '', ...env }, timeout: 20000 });
const refused = (r) => r.status === 2 && /REFUSED/.test(r.stderr);
for (const p of [8091, 19400, 80, 18799, 19000]) check(refused(run(['--port', String(p), '--list'])), `--port ${p} is refused`);
check(run(['--port', '18850', '--list']).status === 0, '--port 18850 --list is accepted');
for (const v of ['LIVE_URL', 'SIM_URL', 'MUSIC_URL']) check(refused(run(['--list'], { [v]: 'http://127.0.0.1:8091/' })), `${v} on :8091 is refused`);
check(refused(run(['--list'], { LIVE_URL: 'http://127.0.0.1:19400' })), 'LIVE_URL on :19400 is refused');
// a bridge that says it serves the live checkout
const fake = createServer((q, r) => { r.setHeader('content-type', 'application/json'); r.end(JSON.stringify({ commit: false, repo: LIVE_CHECKOUT })); });
await new Promise((res) => fake.listen(18990, '127.0.0.1', res));
try {   // async spawn: the fake bridge lives in this process, spawnSync would block it
  const r = await new Promise((res) => { const c = spawn(process.execPath, [script, '--list'], { env: { ...process.env, LIVE_URL: 'http://127.0.0.1:18990/', SIM_URL: '', MUSIC_URL: '' } }); let err = ''; c.stderr.on('data', (d) => { err += d; }); c.on('close', (status) => res({ status, stderr: err })); });
  check(refused(r), 'LIVE_URL on a bridge that serves the live checkout is refused');
} finally { fake.close(); }
const l = run(['--list']);
check(l.status === 0 && /just check/.test(l.stdout) && /rehearsal_e2e/.test(l.stdout) && /lab\/flash_check/.test(l.stdout), '--list names just check, the e2e set and the lab checks');
console.log(bad ? `${bad} FAILED` : 'all ok'); process.exit(bad ? 1 : 0);
