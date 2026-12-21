// The scratch copies of picks_safety.mjs (makeScratchCopy) read the source's git history through git alternates (21.12, verify_all tests that
// compare with older commits). Independent checks of that mechanism on throw-away source repos (plain node + git, no bridge, no browser):
//   - the alternates path is absolute and the copy reads old commits (git show / archive of a sha that is not in the copy's own refs)
//   - a commit made in the copy writes into the copy's objects, never into the source's object store (a new file, object lists compared)
//   - the source is a linked worktree (objects live in the main repo's common dir), has a space in its path, or itself borrows through alternates
//   - the source gc-ing / repacking after the copy was made keeps the copy readable (reachable objects only)
//   - the copy's own log is still the single "scratch copy" commit
//   - XFAIL (hazard, not a bug in a normal run): a file whose blob exists in the source only as an UNREACHABLE loose object is not written
//     into the copy (git skips objects it finds through alternates), so `git prune --expire=now` in the source breaks the copy
// Run: node simulator/web/test/picks_safety_alternates_check.mjs
// A bug this still misses: the real checkout's size and layout (tests run against throw-away repos, the checkout is not copied here).
import { spawnSync } from 'child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync } from 'fs';
import { tmpdir } from 'os';
import { join, isAbsolute } from 'path';
import { makeScratchCopy } from './picks_safety.mjs';

const problems = [], xfailed = [];
const check = (ok, msg) => { if (!ok) problems.push(msg); console.log(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); return ok; };
const xfail = (ok, defect, msg) => {
  if (ok) { problems.push(`XPASS: ${msg} (hazard gone: ${defect})`); console.log(`XPASS ${msg}`); }
  else { xfailed.push(defect); console.log(`XFAIL ${msg}\n      HAZARD: ${defect}`); }
};
const ID = ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', '-c', 'gc.auto=0'];
const git = (cwd, ...a) => spawnSync('git', [...ID, '-C', cwd, ...a], { encoding: 'utf8' });
const out = (r) => (r.stdout || '').trim();
const objects = (repoGit) => out(spawnSync('find', [join(repoGit, 'objects'), '-type', 'f', '-not', '-path', '*/info/*'], { encoding: 'utf8' })).split('\n').filter(Boolean).sort();

const work = mkdtempSync(join(tmpdir(), 'sw-alt-check-'));
const scratch = mkdtempSync(join(tmpdir(), 'sw-alt-scratch-'));
process.env.SW_SCRATCH_BASE = scratch;        // the copies go here, removed below
const copies = [];
const copyOf = (src) => { const c = makeScratchCopy(src); copies.push(c); return c; };

try {
  // ---- a source repo with history
  const S = join(work, 'src repo with space');                   // a space in the path on purpose
  mkdirSync(S);
  git(S, 'init', '-q', '-b', 'main');
  writeFileSync(join(S, 'a.txt'), 'v1\n'); git(S, 'add', '-A'); git(S, 'commit', '-q', '-m', 'c1'); const c1 = out(git(S, 'rev-parse', 'HEAD'));
  writeFileSync(join(S, 'a.txt'), 'v2\n'); git(S, 'commit', '-q', '-am', 'c2'); const c2 = out(git(S, 'rev-parse', 'HEAD'));
  writeFileSync(join(S, 'untracked.txt'), 'u\n');                  // uncommitted work comes along
  const srcObjsBefore = objects(join(S, '.git'));

  const C = copyOf(S);
  const alt = existsSync(join(C, '.git/objects/info/alternates')) ? readFileSync(join(C, '.git/objects/info/alternates'), 'utf8').trim() : '';
  check(alt === join(S, '.git', 'objects') && isAbsolute(alt), `alternates points at the source's object store by absolute path (${alt})`);
  check(readFileSync(join(C, 'a.txt'), 'utf8') === 'v2\n' && existsSync(join(C, 'untracked.txt')), 'the copy has the working tree, untracked files too');
  check(out(git(C, 'cat-file', '-t', c1)) === 'commit' && out(git(C, 'show', `${c1}:a.txt`)) === 'v1', 'the copy reads an older commit of the source (git show <sha>:file)');
  const ar = spawnSync('git', ['-C', C, 'archive', c2], { maxBuffer: 1 << 20 });
  check(ar.status === 0 && ar.stdout.length > 0, 'git archive <older sha> works in the copy');
  check(out(git(C, 'log', '--oneline')).split('\n').length === 1 && /scratch copy/.test(out(git(C, 'log', '--oneline'))), 'the copy\'s own history is the one "scratch copy" commit');
  check(out(git(C, 'status', '--porcelain')) === '', 'the copy is clean after its scratch commit');

  // ---- a commit made in the copy never lands in the source
  writeFileSync(join(C, 'new-in-copy.txt'), `unique ${Date.now()} ${Math.random()}\n`);
  git(C, 'add', '-A'); git(C, 'commit', '-q', '-m', 'test commit in the copy');
  const newSha = out(git(C, 'rev-parse', 'HEAD')), newBlob = out(git(C, 'rev-parse', 'HEAD:new-in-copy.txt'));
  check(git(S, 'cat-file', '-e', newSha).status !== 0 && git(S, 'cat-file', '-e', newBlob).status !== 0, 'the commit and the blob made in the copy are NOT in the source (git cat-file -e fails there)');
  check(git(C, 'cat-file', '-e', newSha).status === 0 && existsSync(join(C, '.git/objects', newSha.slice(0, 2), newSha.slice(2))), 'they are in the copy\'s own objects');
  check(JSON.stringify(objects(join(S, '.git'))) === JSON.stringify(srcObjsBefore), `the source's object files are exactly the same after the copy and its commit (${srcObjsBefore.length} files)`);
  check(out(git(S, 'status', '--porcelain')).split('\n').filter(Boolean).join() === '?? untracked.txt' && out(git(S, 'rev-parse', 'HEAD')) === c2, 'the source repo state (HEAD, status) is unchanged');

  // ---- the source gc-ing / repacking later
  git(S, 'repack', '-a', '-d', '-q'); git(S, 'gc', '-q', '--prune=now');
  check(out(git(C, 'show', `${c1}:a.txt`)) === 'v1' && git(C, 'cat-file', '-p', 'HEAD^{tree}').status === 0, 'after `git gc --prune=now` in the source the copy still reads old commits and its own HEAD tree');
  check(git(C, 'fsck', '--connectivity-only', '--no-dangling').status === 0, 'git fsck --connectivity-only of the copy is clean after the source gc');

  // ---- the source is a linked worktree: the objects are in the main repo's common dir
  const W = join(work, 'linked-wt');
  git(S, 'worktree', 'add', '-q', '-b', 'wt', W);
  writeFileSync(join(W, 'only-in-wt.txt'), 'w\n'); git(W, 'add', '-A'); git(W, 'commit', '-q', '-m', 'wt commit'); const cw = out(git(W, 'rev-parse', 'HEAD'));
  const CW = copyOf(W);
  const altW = readFileSync(join(CW, '.git/objects/info/alternates'), 'utf8').trim();
  check(altW === join(S, '.git', 'objects'), `a linked worktree source: alternates = the main repo's objects, absolute (${altW})`);
  check(out(git(CW, 'show', `${cw}:only-in-wt.txt`)) === 'w' && out(git(CW, 'show', `${c1}:a.txt`)) === 'v1', 'the copy of a linked worktree reads the worktree\'s commit and the main repo\'s older ones');

  // ---- a relative source path (cwd elsewhere) and a source that itself borrows objects through alternates
  const rel = spawnSync(process.execPath, ['--input-type=module', '-e',
    `import { makeScratchCopy } from ${JSON.stringify(new URL('./picks_safety.mjs', import.meta.url).href)}; console.log(makeScratchCopy('src repo with space'))`],
    { cwd: work, encoding: 'utf8', env: { ...process.env, SW_SCRATCH_BASE: scratch } });
  const CR = out(rel).split('\n').pop(); if (CR) copies.push(CR);
  const altR = CR && existsSync(join(CR, '.git/objects/info/alternates')) ? readFileSync(join(CR, '.git/objects/info/alternates'), 'utf8').trim() : '';
  check(isAbsolute(altR) && out(git(CR, 'show', `${c1}:a.txt`)) === 'v1', `a relative srcRoot still gives an absolute alternates path (${altR || rel.stderr.slice(0, 200)})`);
  const S2 = join(work, 'shared-clone');
  git(work, 'clone', '-q', '--shared', S, S2);
  const C2 = copyOf(S2);
  check(out(git(C2, 'show', `${c1}:a.txt`)) === 'v1', 'a source that borrows from another repo through alternates: the copy still reads old commits (chained alternates)');

  // ---- HAZARD: a working-tree file whose blob is in the source only as an unreachable loose object
  const D = join(work, 'dangling-src');
  mkdirSync(D); git(D, 'init', '-q', '-b', 'main');
  writeFileSync(join(D, 'base.txt'), 'b\n'); git(D, 'add', '-A'); git(D, 'commit', '-q', '-m', 'base');
  writeFileSync(join(D, 'wip.txt'), 'work in progress, once staged\n'); git(D, 'add', 'wip.txt'); git(D, 'reset', '-q');   // loose blob, no ref, file untracked
  const CD = copyOf(D);
  git(D, 'prune', '--expire=now');
  const fsck = git(CD, 'fsck', '--connectivity-only');
  xfail(fsck.status === 0 && git(CD, 'show', 'HEAD:wip.txt').status === 0,
    'git does not write into the copy an object it finds through the alternates; if that object is unreachable in the source, `git prune --expire=now` (or `gc --prune=now`) there breaks the copy mid-run (default `gc --auto` keeps unreachable objects 2 weeks, so only an explicit prune does it)',
    `the copy survives a prune of the source's unreachable objects (fsck ${fsck.status}: ${(fsck.stderr || '').split('\n')[0]})`);
} catch (e) {
  problems.push(`exception: ${e.stack || e}`); console.log(`exception: ${e.stack || e}`);
} finally {
  for (const c of copies) rmSync(c, { recursive: true, force: true });
  rmSync(scratch, { recursive: true, force: true });
  rmSync(work, { recursive: true, force: true });
}
console.log(`\n${xfailed.length} hazard(s) documented as XFAIL`);
console.log(problems.length ? `\n${problems.length} problem(s):\n- ${problems.join('\n- ')}` : '\nall ok');
process.exit(problems.length ? 1 : 0);
