// Keeps the picks tests out of the real repo (6.12: a verifier ran picks_e2e.mjs against a bridge serving the live checkout
// without --no-picks-commit; "Save my picks" made 4 real commits, undone by c7b03da).
//
// 1. assertPicksSafe(base, root): every test that saves picks calls this FIRST. It asks GET <base>/live/picks and exits 1
//    unless the bridge will not commit AND serves the same checkout the test writes to (root) AND that checkout is not the
//    live one (~/dev/shadow-warrior, or SW_LIVE_CHECKOUT). An old bridge without that route counts as unsafe.
// 2. startScratchBridge(opts): copies the tracked files of the checkout into a scratch dir (own git repo, so a committing bridge
//    could only commit there) and starts a bridge on it with --no-picks-commit. Returns { url, root, stop() }.
// 3. CLI: node simulator/web/test/picks_safety.mjs run <test.mjs> [--wled IP] [--commit]
//    starts a scratch bridge, runs the scratch copy of the test with LIVE_URL set, stops everything, exits with the test's code.
//    --commit starts the bridge WITHOUT --no-picks-commit (only to prove the guard refuses).
// A bug this still misses: a test that POSTs picks without calling assertPicksSafe (check by grep: test/picks_safety_check.mjs).
import { spawn, spawnSync } from 'child_process';
import { mkdtempSync, rmSync, mkdirSync, copyFileSync, existsSync, realpathSync, statSync, readdirSync, linkSync, writeFileSync } from 'fs';
import { tmpdir, homedir } from 'os';
import { join, dirname, resolve } from 'path';
import { fileURLToPath } from 'url';
import { createServer } from 'net';

const HERE = dirname(fileURLToPath(import.meta.url));
const real = (p) => { try { return realpathSync(p); } catch { return resolve(p); } };
export const LIVE_CHECKOUT = real(process.env.SW_LIVE_CHECKOUT || join(homedir(), 'dev/shadow-warrior'));

export async function picksSafety(base, root) {
  const url = `${String(base).replace(/\/?$/, '/')}live/picks`;
  let st;
  try {
    const r = await fetch(url);
    if (!r.ok) return { ok: false, why: `GET ${url} answered ${r.status}: the bridge cannot say whether it commits (old bridge?)` };
    st = await r.json();
  } catch (e) { return { ok: false, why: `GET ${url} failed (${e.message}): cannot check the bridge` }; }
  if (typeof st.commit !== 'boolean' || typeof st.repo !== 'string') return { ok: false, why: `${url} gave ${JSON.stringify(st)}, expected {commit, repo}` };
  if (st.commit) return { ok: false, why: `the bridge at ${base} COMMITS picks (started without --no-picks-commit); saving would make real git commits in ${st.repo}` };
  const repo = real(st.repo);
  if (repo === LIVE_CHECKOUT) return { ok: false, why: `the bridge serves the live checkout ${repo}; the test would overwrite its picks.json and config.yaml` };
  if (root && repo !== real(root)) return { ok: false, why: `the bridge serves ${repo} but this test writes ${real(root)}; run the test from the checkout the bridge serves` };
  if (root && real(root) === LIVE_CHECKOUT) return { ok: false, why: `this test runs from the live checkout ${real(root)}; run it from a scratch copy (picks_safety.mjs run <test>)` };
  return { ok: true, repo };
}

export async function assertPicksSafe(base, root) {
  const r = await picksSafety(base, root);
  if (!r.ok) {
    console.error(`REFUSED to save picks: ${r.why}\nStart a scratch bridge with: node simulator/web/test/picks_safety.mjs run <this test>   (see simulator/web/test/README.md)`);
    process.exit(1);
  }
  console.log(`picks guard ok: bridge serves scratch copy ${r.repo} with commits off`);
}

const freePort = () => new Promise((res, rej) => { const s = createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); s.on('error', rej); });

export function makeScratchCopy(srcRoot) {
  // uncommitted work comes along (cached + untracked); media over 20 MB does not
  // on the same disk as the checkout (SW_SCRATCH_BASE, default ~/.cache/sw-scratch) so the audio can be hard-linked, not on tmpfs
  const base = process.env.SW_SCRATCH_BASE || join(homedir(), '.cache', 'sw-scratch'); mkdirSync(base, { recursive: true });
  const dir = mkdtempSync(join(base, 'run-'));
  const files = spawnSync('git', ['-C', srcRoot, 'ls-files', '-z', '--cached', '--others', '--exclude-standard'], { encoding: 'utf8', maxBuffer: 64 << 20 }).stdout.split('\0').filter(Boolean);
  for (const f of files) { const s = join(srcRoot, f); if (!existsSync(s) || statSync(s).size > 20e6) continue; mkdirSync(dirname(join(dir, f)), { recursive: true }); copyFileSync(s, join(dir, f)); }
  const g = (...a) => spawnSync('git', ['-C', dir, ...a], { encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 'scratch', GIT_AUTHOR_EMAIL: 's@s', GIT_COMMITTER_NAME: 'scratch', GIT_COMMITTER_EMAIL: 's@s' } });
  g('init', '-q');
  // the source's history, read only (git alternates): tests that compare with an older build read it (`git archive <sha>`, `git show <sha>:...`:
  // dance_ring_level, punch_v2_off_identical, verify_9dec_* ...); without it they failed in every scratch copy. Commits here still go to the copy's own objects.
  // The alternates are set AFTER the copy's own commit (card 1260): git does not write an object it already finds through alternates, so
  // a file whose blob the source held only as an unreachable object was borrowed, and `git prune --expire=now` there broke the copy.
  g('add', '-A'); g('commit', '-q', '-m', 'scratch copy');
  const objs = spawnSync('git', ['-C', srcRoot, 'rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf8' }).stdout.trim();
  if (objs && existsSync(join(objs, 'objects'))) writeFileSync(join(dir, '.git', 'objects', 'info', 'alternates'), `${join(objs, 'objects')}\n`);
  else console.log(`scratch copy: no git history of ${srcRoot} (${objs || 'not a git checkout'}); tests that read older commits will fail`);
  // the audio is gitignored (music/*.mp3, untracked), so the copy above lacks it and the music tests (fight_beat_reach_e2e,
  // rehearsal_e2e) skip: hard-link the files in after the commit (a symlink is not served: the bridge's static route has
  // follow_symlinks=False). Read only for the tests; nothing writes into music/. Not linkable (other disk): the test skips, as before.
  // the same for the other untracked media the e2e tests read: the music candidates (music_candidates, music_review) and the voice bank's clips
  let warned = false;
  for (const [sub, re] of [['music', /\.mp3$/i], ['music/candidates', /\.mp3$/i], ['sounds/voice-bank/clips', /./]]) {
    let names = []; try { names = readdirSync(join(srcRoot, sub)); } catch { continue; }
    for (const f of names) {
      const t = join(dir, sub, f); if (!re.test(f) || existsSync(t) || !statSync(join(srcRoot, sub, f)).isFile()) continue;
      mkdirSync(join(dir, sub), { recursive: true });
      try { linkSync(join(srcRoot, sub, f), t); } catch (e) { if (!warned) console.log(`scratch copy: cannot link ${sub}/${f} (${e.code}); the tests that need the media will skip`); warned = true; break; }
    }
  }
  return dir;
}

// opts: { port (default free, never 8091/19400), wled (default 127.0.0.3), busBri (bridge --bus-bri), commit (false), srcRoot }
export async function startScratchBridge(opts = {}) {
  const srcRoot = opts.srcRoot || join(HERE, '..', '..', '..');
  const root = makeScratchCopy(srcRoot);
  const port = opts.port || await freePort();
  if ([8091, 19400].includes(port)) throw new Error(`port ${port} is the live rig's`);
  const env = { ...process.env, WLED_HOST: '' }; delete env.DISPLAY; delete env.WAYLAND_DISPLAY;
  const args = ['run', '-q', join(root, 'simulator/live/bridge.py'), '--no-ble', '--port', String(port), '--host', '127.0.0.1', '--wled', opts.wled || '127.0.0.3',
    // the bridge's own state (lab-state.json: the LED lab's shared settings, Yarden's tuned values) lives in the scratch copy, never in
    // ~/.local/state/sw-bridge, which is the live bridge's (a lab test on a scratch bridge could overwrite his saved store there)
    '--state-dir', join(root, '.bridge-state')];
  if (!opts.commit) args.push('--no-picks-commit');
  if (opts.busBri) args.push('--bus-bri', String(opts.busBri));
  const proc = spawn('uv', args, { env, cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
  const log = []; proc.stdout.on('data', (d) => log.push(String(d))); proc.stderr.on('data', (d) => log.push(String(d)));
  const url = `http://127.0.0.1:${port}/`;
  const t0 = Date.now();
  while (Date.now() - t0 < 30000) { try { if ((await fetch(`${url}live/status`)).ok) break; } catch { /* retry */ } await new Promise((r) => setTimeout(r, 200)); }
  const stop = async () => { proc.kill('SIGTERM'); await new Promise((r) => { proc.once('exit', r); setTimeout(r, 4000); }); rmSync(root, { recursive: true, force: true }); };
  if (!(await fetch(`${url}live/status`).then((r) => r.ok).catch(() => false))) { await stop(); throw new Error(`scratch bridge did not start:\n${log.join('')}`); }
  console.log(`scratch bridge ${url} on ${root} (commits ${opts.commit ? 'ON' : 'off'})`);
  return { url, root, stop, log };
}

if (process.argv[1] && real(process.argv[1]) === real(fileURLToPath(import.meta.url)) && process.argv[2] === 'run') {
  const test = process.argv[3]; if (!test) { console.error('usage: picks_safety.mjs run <test.mjs> [--wled IP] [--commit]'); process.exit(2); }
  const i = process.argv.indexOf('--wled');
  const b = await startScratchBridge({ wled: i > 0 ? process.argv[i + 1] : undefined, commit: process.argv.includes('--commit') });
  let code = 1;
  try {
    const abs = resolve(test); const rel = abs.startsWith(real(join(HERE, '..', '..', '..'))) ? abs.slice(real(join(HERE, '..', '..', '..')).length + 1) : test;
    const r = spawnSync(process.execPath, [join(b.root, rel)], { stdio: 'inherit', env: { ...process.env, LIVE_URL: b.url }, cwd: b.root });
    code = r.status ?? 1;
  } finally { await b.stop(); }
  process.exit(code);
}
