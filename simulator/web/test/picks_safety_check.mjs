// Fails when a test that can save picks does not call assertPicksSafe (picks_safety.mjs) before saving, and proves the guard
// itself with fake bridges: refuses a committing bridge, the live checkout, a repo that is not the test's, and an old bridge
// (no GET /live/picks); accepts a scratch bridge with commits off. Plain node, no browser. Exits 1 on any problem.
import { readdirSync, readFileSync, mkdtempSync } from 'fs';
import { createServer } from 'http';
import { tmpdir } from 'os';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { picksSafety, LIVE_CHECKOUT } from './picks_safety.mjs';
const HERE = dirname(fileURLToPath(import.meta.url));
const problems = [];
const check = (ok, msg) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); if (!ok) problems.push(msg); };

// 1. every test under web/test and web/lab/test that triggers a picks save calls the guard
const SAVES = /picksSave|picks_save|\/live\/picks/;
for (const dir of [HERE, join(HERE, '..', 'lab', 'test')]) for (const f of readdirSync(dir).filter((x) => x.endsWith('.mjs') && x !== 'picks_safety.mjs' && x !== 'picks_safety_check.mjs')) {
  const src = readFileSync(join(dir, f), 'utf8');
  if (!SAVES.test(src.replace(/^\s*\/\/.*$/gm, ''))) continue;
  check(/await assertPicksSafe\(/.test(src), `${f} saves picks and calls assertPicksSafe`);
}

// 2. the guard against fake bridges
const fake = (body, status = 200) => new Promise((res) => { const s = createServer((q, r) => { r.writeHead(status, { 'content-type': 'application/json' }); r.end(JSON.stringify(body)); }); s.listen(0, '127.0.0.1', () => res({ s, url: `http://127.0.0.1:${s.address().port}/` })); });
const scratch = mkdtempSync(join(tmpdir(), 'sw-guard-check-'));
const cases = [
  ['committing bridge refused', { commit: true, repo: scratch }, 200, scratch, false],
  ['live checkout refused', { commit: false, repo: LIVE_CHECKOUT }, 200, scratch, false],
  ['test running from the live checkout refused', { commit: false, repo: LIVE_CHECKOUT }, 200, LIVE_CHECKOUT, false],
  ['bridge serving another checkout refused', { commit: false, repo: tmpdir() }, 200, scratch, false],
  ['old bridge (405) refused', { error: 'POST only' }, 405, scratch, false],
  ['garbled answer refused', { hello: 1 }, 200, scratch, false],
  ['scratch bridge with commits off accepted', { commit: false, repo: scratch }, 200, scratch, true],
];
for (const [name, body, status, root, want] of cases) {
  const f = await fake(body, status);
  const r = await picksSafety(f.url, root);
  check(r.ok === want, `${name}${r.ok ? '' : ` (${r.why.slice(0, 70)})`}`);
  f.s.close();
}
check(!(await picksSafety('http://127.0.0.1:1/', scratch)).ok, 'unreachable bridge refused');
if (problems.length) { console.error(`${problems.length} problem(s)`); process.exit(1); }
