// One verifier for everything that can be checked without the rig (7.12): `just check` (brain-rs: warnings as errors, cargo test, wasm in sync), the python
// tests, every node parity / check test (simulator/web/test, simulator/web/lab/test) and every headless e2e test, ONE AT A TIME, with one table at the end.
//   node simulator/web/test/verify_all.mjs [--list] [--only RE] [--skip RE] [--no-cargo] [--no-e2e] [--timeout SEC] [--log-dir DIR] [--port N]
//   (PLAYWRIGHT_CORE defaults to ~/dev/meat-watch/node_modules/playwright-core, CHROMIUM to /usr/bin/chromium; headless, DISPLAY and WAYLAND_DISPLAY unset)
//
// Safety (it is the only runner that may be started without thinking about the rig):
//  * every e2e test gets its OWN bridge on a scratch COPY of the checkout (picks_safety.mjs startScratchBridge): --no-picks-commit, its own state dir (never
//    ~/.local/state/sw-bridge, the live lab store), a port in 18800-18999, WLED target 127.0.0.3 (loopback, no lights), then the copy is removed;
//  * it REFUSES (exit 2, nothing started) when --port is 8091, 19400 or outside 18800-18999, or when LIVE_URL / SIM_URL / MUSIC_URL in the environment point
//    at :8091 / :19400 or at a bridge serving the live checkout (an inherited variable would otherwise be handed to the tests); the tests always get the
//    scratch bridge's URLs instead;
//  * no desktop input: browsers are headless (the tests delete DISPLAY / WAYLAND_DISPLAY), nothing is focused or typed;
//  * the picks / config files of the checkout are compared before and after (md5 of simulator/web/picks.json, brain-rs/config.yaml, git status of tracked
//    files); a change is a failed row.
// Result per row: PASS (exit 0), FAIL (exit != 0), TIMEOUT (killed, only the process group this script started), SKIP (exit 0 but the test printed
// "SKIP:", e.g. no music/*.mp3). Exit 0 only when no row failed. Full logs per test in the log dir (default ~/.cache/sw-verify/<time>).
// A bug this still misses: the real rig (WLED strip, PipeWire speakers, the BLE bag), a browser that is not chromium, and what a person sees or hears.
import { spawn, spawnSync } from 'node:child_process';
import { readFileSync, readdirSync, mkdirSync, writeFileSync, existsSync, createWriteStream, mkdtempSync, rmSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { createServer } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startScratchBridge, picksSafety, LIVE_CHECKOUT } from './picks_safety.mjs';

// `just` and `cargo` are mise shims; they error with "No version is set" when no global default is set. Fall back to `mise x just@<installed> rust@<installed> -- just`.
function justCmd() {
  const ok = spawnSync('just', ['--version'], { encoding: 'utf8' });
  if (ok.status === 0 && spawnSync('cargo', ['--version'], { encoding: 'utf8' }).status === 0) return ['just'];
  const ver = (tool) => (spawnSync('mise', ['ls', '--installed', tool], { encoding: 'utf8' }).stdout.match(new RegExp(`${tool}\\s+(\\d+\\.\\d+\\.\\d+)`)) || [])[1];
  const [j, r] = [ver('just'), ver('rust')];
  console.log(`note: the just / cargo shims do not run without a mise default; using mise x just@${j} rust@${r}`);
  return j && r ? ['mise', 'x', `just@${j}`, `rust@${r}`, '--', 'just'] : ['just'];
}

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..', '..', '..');
const PORT_MIN = 18800, PORT_MAX = 18999, FORBIDDEN = [8091, 19400];
const argv = process.argv.slice(2);
const flag = (n) => argv.includes(n);
const opt = (n, d) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : d; };
const refuse = (why) => { console.error(`verify_all: REFUSED: ${why}`); process.exit(2); };

// ---------------------------------------------------------------- the refusals (before anything is started)
const portsIn = (s) => [...String(s ?? '').matchAll(/:(\d{2,5})(?=[\/\s]|$)/g)].map((m) => Number(m[1]));
const startPort = opt('--port') != null ? Number(opt('--port')) : PORT_MIN;
if (!Number.isInteger(startPort) || startPort < PORT_MIN || startPort > PORT_MAX) refuse(`--port ${opt('--port')} is outside ${PORT_MIN}-${PORT_MAX} (the rig's ports ${FORBIDDEN.join(' / ')} are never used)`);
for (const v of ['LIVE_URL', 'SIM_URL', 'MUSIC_URL', 'SW_LIVE_URL']) {
  const val = process.env[v]; if (!val) continue;
  const bad = portsIn(val).find((p) => FORBIDDEN.includes(p));
  if (bad) refuse(`${v}=${val} points at port ${bad}, the live rig's; unset it (the tests get their own scratch bridge)`);
  const base = (() => { try { return new URL(val).origin + '/'; } catch { return null; } })();
  if (base) { const s = await picksSafety(base, null).catch(() => null); if (s && s.ok === false && /live checkout/.test(s.why || '')) refuse(`${v}=${val} is a bridge serving the live checkout`); }
}

// ---------------------------------------------------------------- the list
const test = (name, kind, cmd, extra = {}) => ({ name, kind, cmd, ...extra });
const web = (f, extra) => test(f.replace(/\.mjs$/, ''), 'e2e', ['node', `simulator/web/test/${f}`], extra);
const NODE = ['beatlayer', 'controls', 'cooldown_fade', 'fight_lab_parity', 'fight_stage', 'force_unit', 'heartbeat', 'led_parity', 'no_victory_sound', 'open_choices', 'open_choices_edges', 'picks_safety_check',
  'rise_shape_parity', 'schedule', 'schedule_parity', 'scoring', 'shout_cap_parity', 'shout_demo', 'shout_end_timing', 'shout_fx_parity', 'shout_pad', 'spl_cal', 'standby_parity', 'verify_all_check', 'voice_bank'];
const labDir = join(ROOT, 'simulator/web/lab/test');
const LAB_NODE = readdirSync(labDir).filter((f) => /_check\.mjs$/.test(f)).map((f) => f.replace(/\.mjs$/, ''));
const LAB_E2E = readdirSync(labDir).filter((f) => /_e2e\.mjs$/.test(f)).map((f) => f.replace(/\.mjs$/, ''));
// e2e tests that need a running brain-rs or the real hardware bridge, or that are tools, not tests: listed so the table says why they are not run
const NOT_RUN = {
  brain: 'needs a running brain-rs at :8090 (brain-rs/src/web/test/dashboard.mjs covers the dashboard; `just dashboard-test`)',
  live: 'needs the hardware bridge at :8090 and a WLED strip',
  beat_video: 'tool (renders an mp4), takes arguments',
  music_candidates: 'a review-round tool: needs open candidate tracks (music/candidates.tsv has none since the rounds ended 5.12) and a bridge on a copy of the music dir',
  music_review: 'a review-round tool: needs the pre-review segments.json with 10 flagged rows (git show c3ae41c:music/segments.json) on a bridge started with SW_MUSIC_DIR',
  lab_vs_game_verify: 'report tool: run below against an EMPTY scratch store, see the row "lab_vs_game_verify (empty store)"',
  verify_9dec_wire: 'takes the dump dir that verify_9dec_frames.mjs writes with VERIFY_DUMP=<dir> (README "Independent verification of the 9.12 changes")',
};
const SLOW = { rehearsal_e2e: 900, rehearsal_edge_e2e: 900, cooldown_music_e2e: 900, cooldown_light_e2e: 600, music_loudness: 900, songend_e2e: 600 };
const E2E = readdirSync(HERE).filter((f) => /\.mjs$/.test(f)).map((f) => f.replace(/\.mjs$/, ''))
  .filter((n) => !NODE.includes(n) && !NOT_RUN[n] && !['verify_all', 'picks_safety'].includes(n));
const TESTS = [
  test('just check (brain-rs)', 'cargo', ['build-run', ...justCmd(), 'check'], { cwd: join(ROOT, 'brain-rs'), timeout: 2400 }),
  ...readdirSync(join(ROOT, 'simulator/live')).filter((f) => /^test_.*\.py$/.test(f)).map((f) => test(`live/${f}`, 'python', ['uv', 'run', '--quiet', `simulator/live/${f}`], { timeout: 300 })),
  ...NODE.map((n) => test(n, 'node', ['node', `simulator/web/test/${n}.mjs`])),
  test('lab_vs_game_verify (empty store)', 'node', ['node', 'simulator/web/test/lab_vs_game_verify.mjs', '--store', '@EMPTY_STORE@'], { report: true }),
  ...LAB_NODE.map((n) => test(`lab/${n}`, 'node', ['node', `simulator/web/lab/test/${n}.mjs`])),
  ...LAB_E2E.map((n) => test(`lab/${n}`, 'e2e', ['node', `simulator/web/lab/test/${n}.mjs`], { selfContained: true })),
  ...E2E.map((n) => web(`${n}.mjs`, { timeout: SLOW[n] })),
];
if (flag('--list')) {
  for (const t of TESTS) console.log(`${t.kind.padEnd(6)} ${t.name}`);
  for (const [n, why] of Object.entries(NOT_RUN)) console.log(`not run  ${n}: ${why}`);
  process.exit(0);
}

// ---------------------------------------------------------------- run
const only = opt('--only') ? new RegExp(opt('--only')) : null, skip = opt('--skip') ? new RegExp(opt('--skip')) : null;
const wantCargo = !flag('--no-cargo'), wantE2e = !flag('--no-e2e');
const defTimeout = Number(opt('--timeout', 420));
const stamp = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19);
const logDir = opt('--log-dir') || join(homedir(), '.cache', 'sw-verify', stamp); mkdirSync(logDir, { recursive: true });
const env0 = { ...process.env, PLAYWRIGHT_CORE: process.env.PLAYWRIGHT_CORE || join(homedir(), 'dev/meat-watch/node_modules/playwright-core'), CHROMIUM: process.env.CHROMIUM || '/usr/bin/chromium' };
delete env0.DISPLAY; delete env0.WAYLAND_DISPLAY; delete env0.LIVE_URL; delete env0.SIM_URL; delete env0.MUSIC_URL; delete env0.SW_LIVE_URL;
const md5 = (p) => { try { return createHash('md5').update(readFileSync(join(ROOT, p))).digest('hex'); } catch { return '-'; } };
const guarded = () => ({ picks: md5('simulator/web/picks.json'), config: md5('brain-rs/config.yaml'), tracked: spawnSync('git', ['-C', ROOT, 'diff', '--stat', 'HEAD', '--', 'simulator/web/picks.json', 'brain-rs/config.yaml'], { encoding: 'utf8' }).stdout });
const before = guarded();
const portFree = (p) => new Promise((res) => { const s = createServer(); s.once('error', () => res(false)); s.listen(p, '127.0.0.1', () => s.close(() => res(true))); });
let nextPort = startPort;
const takePort = async () => { while (nextPort <= PORT_MAX) { const p = nextPort++; if (await portFree(p)) return p; } throw new Error('no free port in 18800-18999'); };

const rows = [];
function runCmd(t, env, cwd, log) {
  return new Promise((resolve) => {
    const t0 = Date.now(), out = createWriteStream(log);
    const p = spawn(t.cmd[0], t.cmd.slice(1), { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });   // own process group: only this is ever killed
    let text = '', timedOut = false;
    const grab = (d) => { out.write(d); text += d; if (text.length > 400000) text = text.slice(-200000); };
    p.stdout.on('data', grab); p.stderr.on('data', grab);
    const limit = (t.timeout ?? defTimeout) * 1000;
    const timer = setTimeout(() => { timedOut = true; try { process.kill(-p.pid, 'SIGTERM'); } catch { /* gone */ } setTimeout(() => { try { process.kill(-p.pid, 'SIGKILL'); } catch { /* gone */ } }, 5000); }, limit);
    p.on('close', (code) => { clearTimeout(timer); out.end(); resolve({ code, timedOut, text, secs: (Date.now() - t0) / 1000 }); });
    p.on('error', (e) => { clearTimeout(timer); out.end(); resolve({ code: 127, timedOut: false, text: `cannot start ${t.cmd[0]}: ${e.message}`, secs: (Date.now() - t0) / 1000 }); });
  });
}
const lastLine = (s) => s.split('\n').map((l) => l.trim()).filter(Boolean).slice(-1)[0] ?? '';
const firstFail = (s) => s.split('\n').find((l) => /^(FAIL|not ok|AssertionError|Error|FAILED|✗)|\bFAIL\b/.test(l.trim()))?.trim() ?? '';
const cut = (s, n = 110) => (s.length > n ? `${s.slice(0, n - 1)}~` : s);

const emptyStore = join(logDir, 'empty-lab-store.json'); writeFileSync(emptyStore, '{"version":0,"state":{}}');
// What a test needs of its bridge, read from the test's own header (the Run lines and the fake WLED it listens on): the fake WLED address (the bridge's
// --wled must be it: the test counts the UDP packets the bridge sends there), --bus-bri, and an engine process ("Needs an engine on a test bridge").
function bridgeNeeds(t) {
  const file = t.cmd.find((a) => /\.mjs$/.test(a)); if (!file) return {};
  let src = ''; try { src = readFileSync(join(ROOT, file), 'utf8'); } catch { return {}; }
  const head = src.split('\n').slice(0, 40).join('\n');
  const wled = (src.match(/FAKE_WLED \|\| '(\d+\.\d+\.\d+\.\d+)'/) || src.match(/udp\.bind\(21324, '(\d+\.\d+\.\d+\.\d+)'/) || head.match(/--wled (\d+\.\d+\.\d+\.\d+)/) || [])[1];
  const busBri = (head.match(/--bus-bri (\d+)/) || [])[1];
  return { wled: wled && wled.startsWith('127.') ? wled : undefined, busBri, engine: /Needs an engine on a test bridge/.test(head) };
}
// the PC engine (simulator/live/engine.mjs, muted, picks off, its own profile) on the scratch bridge, for tests that expect one to be running
async function startEngine(b) {
  const profile = mkdtempSync(join(tmpdir(), 'sw-verify-engine-'));
  const env = { ...process.env, SW_ENGINE_PICKS: '0' }; delete env.DISPLAY; delete env.WAYLAND_DISPLAY;
  const proc = spawn(process.execPath, [join(b.root, 'simulator/live/engine.mjs'), '--url', b.url.replace(/\/$/, ''), '--mute', '--profile', profile], { env, cwd: b.root, stdio: ['ignore', 'pipe', 'pipe'] });
  const out = []; proc.stdout.on('data', (d) => out.push(String(d))); proc.stderr.on('data', (d) => out.push(String(d)));
  const t0 = Date.now(); let up = false;
  while (Date.now() - t0 < 60000 && !up) { up = await fetch(`${b.url}live/engine`).then((r) => (r.ok ? r.json() : null)).then((j) => !!j?.cfg?.fight_duration_sec && !!j?.arena).catch(() => false); if (!up) await new Promise((r) => setTimeout(r, 500)); }
  console.log(up ? 'engine up' : `engine did not come up in 60 s:\n${out.join('').slice(-400)}`);
  return { stop: async () => { proc.kill('SIGTERM'); await new Promise((r) => { proc.once('exit', r); setTimeout(r, 6000); }); rmSync(profile, { recursive: true, force: true }); } };
}

const todo = TESTS.filter((t) => (!only || only.test(t.name)) && (!skip || !skip.test(t.name)) && (wantCargo || t.kind !== 'cargo') && (wantE2e || t.kind !== 'e2e'));
console.log(`verify_all: ${todo.length} of ${TESTS.length} tests, one at a time; logs in ${logDir}; scratch bridges on ${startPort}+ (never 8091 / 19400)`);
let bridge = null, engine = null;
const cleanup = async () => { if (engine) { try { await engine.stop(); } catch { /* gone */ } engine = null; } if (bridge) { try { await bridge.stop(); } catch { /* gone */ } bridge = null; } };
process.on('SIGINT', async () => { await cleanup(); process.exit(130); });
process.on('SIGTERM', async () => { await cleanup(); process.exit(143); });
try {
  for (const [i, t] of todo.entries()) {
    const log = join(logDir, `${String(i + 1).padStart(2, '0')}-${t.name.replace(/[^A-Za-z0-9_.-]+/g, '_')}.log`);
    let env = { ...env0 }, cwd = t.cwd || ROOT, cmd = t.cmd, label = '';
    if (t.kind === 'e2e' && !t.selfContained) {
      // a fresh bridge on a scratch copy for each test: its engine, lab store and picks start clean and cannot leak into the next test
      const need = bridgeNeeds(t);
      try { bridge = await startScratchBridge({ port: await takePort(), srcRoot: ROOT, wled: need.wled, busBri: need.busBri }); } catch (e) { rows.push({ name: t.name, kind: t.kind, res: 'FAIL', secs: 0, note: cut(`scratch bridge did not start: ${e.message}`.replace(/\n/g, ' ')), log }); console.log(`FAIL ${t.name}: scratch bridge did not start`); continue; }
      env = { ...env, ...(need.wled ? { FAKE_WLED: need.wled, SW_TEST_WLED: need.wled } : {}), LIVE_URL: bridge.url, SIM_URL: `${bridge.url}simulator/web/index.html`, MUSIC_URL: bridge.url.replace(/\/$/, '') };
      cwd = bridge.root;   // the scratch copy of the test runs (picks tests refuse to run from the live checkout)
      label = bridge.url;
      if (need.engine) { engine = await startEngine(bridge); env = { ...env, SW_ENGINE_PICKS: '0' }; }
    }
    if (t.kind === 'e2e' && t.selfContained) cwd = ROOT;
    cmd = cmd.map((a) => (a === '@EMPTY_STORE@' ? emptyStore : a));
    process.stdout.write(`[${i + 1}/${todo.length}] ${t.name} ${label}... `);
    const r = await runCmd({ ...t, cmd }, env, cwd, log);
    await cleanup();
    let res = r.timedOut ? 'TIMEOUT' : r.code === 0 ? 'PASS' : 'FAIL';
    if (res === 'PASS' && /^SKIP\b/m.test(r.text)) res = 'SKIP';
    const note = res === 'PASS' ? cut(lastLine(r.text)) : res === 'TIMEOUT' ? `killed after ${t.timeout ?? defTimeout}s` : cut(firstFail(r.text) || lastLine(r.text));
    rows.push({ name: t.name, kind: t.kind, res, secs: r.secs, note, log, report: !!t.report });
    console.log(`${res} (${r.secs.toFixed(0)} s)`);
  }
} finally { await cleanup(); }

const after = guarded();
const untouched = before.picks === after.picks && before.config === after.config && before.tracked === after.tracked;
rows.push({ name: 'picks.json / config.yaml / tracked files untouched by the run', kind: 'guard', res: untouched ? 'PASS' : 'FAIL', secs: 0, note: untouched ? `picks.json md5 ${after.picks.slice(0, 8)}` : `CHANGED: picks ${before.picks.slice(0, 8)} -> ${after.picks.slice(0, 8)}, config ${before.config.slice(0, 8)} -> ${after.config.slice(0, 8)}`, log: '' });

// ---------------------------------------------------------------- the table
const W = Math.max(...rows.map((r) => r.name.length), 10);
console.log(`\n${'test'.padEnd(W)}  kind    result   secs  note`);
for (const r of rows) console.log(`${r.name.padEnd(W)}  ${r.kind.padEnd(6)}  ${r.res.padEnd(7)} ${r.secs.toFixed(0).padStart(5)}  ${r.note}`);
const count = (s) => rows.filter((r) => r.res === s).length;
console.log(`\n${rows.length} rows: ${count('PASS')} PASS, ${count('FAIL')} FAIL, ${count('TIMEOUT')} TIMEOUT, ${count('SKIP')} SKIP; logs ${logDir}`);
for (const [n, why] of Object.entries(NOT_RUN)) console.log(`not run: ${n}: ${why}`);
const bad = rows.filter((r) => r.res === 'FAIL' || r.res === 'TIMEOUT');
for (const r of bad) console.log(`  ${r.res} ${r.name}: ${r.log}`);
writeFileSync(join(logDir, 'table.json'), JSON.stringify(rows, null, 1));
process.exit(bad.length ? 1 : 0);
