// A fresh engine start equals the saved picks (bug 8.12: the live engine came up with picks.dirtyN = 3, shout_low_flame 2 / drum_hits 3 /
// wind volume 1 against saved 1 / 2 / 1.5, because values the engine's own browser profile had kept in localStorage won over picks.json).
// Starts three engines on scratch profiles against a scratch bridge and compares the whole state (cfg, ctl, str, mix) with the picks:
//   A  fresh profile: the reference (code defaults + picks.json);
//   B  a profile whose localStorage holds stale tunables, switches, strengths and mixer values (what a profile that was live-tuned and
//      never saved carries): must start equal to A, dirtyN 0;
//   C  the same profile again after B's own page had written its settings back: still equal to A.
// SW_STALE_PROFILE=<dir> adds D: a copy of that profile (e.g. of the live engine's, copied elsewhere first) must also start equal to A.
// Run: node simulator/web/test/picks_safety.mjs run simulator/web/test/engine_start_picks_e2e.mjs   (scratch bridge, commits off; refuses otherwise)
//   needs PLAYWRIGHT_CORE (default as live/engine.mjs). Exits 1 on any problem.
// A bug this still misses: a stale value the page keeps outside localStorage (IndexedDB, the bridge's lab-state.json) or a value in a group
// picks.json does not hold yet and the code defaults change under (only keys present in the state are compared).
import { createRequire } from 'module';
import { mkdtempSync, rmSync, readFileSync, writeFileSync, existsSync, cpSync } from 'fs';
import { spawn } from 'child_process';
import { tmpdir, homedir } from 'os';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { assertPicksSafe } from './picks_safety.mjs';
const require = createRequire(import.meta.url);
const PW = process.env.PLAYWRIGHT_CORE || `${homedir()}/.local/opt/vikunja/shots/node_modules/playwright-core`;
const { chromium } = require(PW);
const BASE = (process.env.LIVE_URL || 'http://127.0.0.1:8798/').replace(/\/?$/, '/');
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const PICKS = join(ROOT, 'simulator/web/picks.json'), YAML = join(ROOT, 'brain-rs/config.yaml');
await assertPicksSafe(BASE, ROOT);
const env = { ...process.env }; delete env.DISPLAY; delete env.WAYLAND_DISPLAY;
const problems = [], results = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const check = (ok, msg) => { if (!ok) problems.push(msg); results.push(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); return ok; };
const until = async (fn, ms = 10000, step = 100) => { const t0 = Date.now(); let v; while (Date.now() - t0 < ms) { try { v = await fn(); if (v) return v; } catch { /* retry */ } await sleep(step); } return v; };
const engineState = async () => { const r = await fetch(`${BASE}live/engine`); return r.ok ? r.json() : null; };
const backup = { picks: existsSync(PICKS) ? readFileSync(PICKS) : null, yaml: readFileSync(YAML) };
const dirs = [], engines = [];

const startEngine = async (profile) => {
  const proc = spawn(process.execPath, [join(ROOT, 'simulator/live/engine.mjs'), '--url', BASE.replace(/\/$/, ''), '--mute', '--profile', profile], { env: { ...env, PLAYWRIGHT_CORE: PW, SW_ENGINE_PICKS: '1' }, stdio: ['ignore', 'pipe', 'pipe'] });
  const log = []; proc.stdout.on('data', (d) => log.push(String(d))); proc.stderr.on('data', (d) => log.push(String(d)));
  engines.push(proc);
  await until(async () => { const s = await engineState(); return s?.picks && s.at > Date.now() - 3000 ? s : null; }, 30000);
  await sleep(1500); // a few state ticks: the picks apply and the first save of the page's own settings have happened
  return { proc, log, state: await engineState() };
};
const stopEngine = async (e) => { e.proc.kill('SIGTERM'); await new Promise((r) => { e.proc.once('exit', r); setTimeout(r, 6000); }); await sleep(500); };
const mkProfile = () => { const d = mkdtempSync(join(tmpdir(), 'sw-start-picks-')); dirs.push(d); return d; };
const close = (a, b) => a === b || (typeof a === 'number' && typeof b === 'number' && Math.abs(a - b) < 1e-9);
// every cfg / ctl / str / mix value of `s` against the reference `ref`
const diff = (ref, s) => {
  const out = [];
  for (const g of ['cfg', 'ctl', 'str']) for (const k of Object.keys(ref[g])) if (!close(ref[g][k], s[g]?.[k])) out.push(`${g}.${k} ${s[g]?.[k]} (want ${ref[g][k]})`);
  for (const id of Object.keys(ref.mix)) for (const f of ['on', 'vol']) if (!close(ref.mix[id][f], s.mix?.[id]?.[f])) out.push(`mix.${id}.${f} ${s.mix?.[id]?.[f]} (want ${ref.mix[id][f]})`);
  return out;
};
// seed a profile's localStorage with stale values, as an engine page that was live-tuned and never saved leaves them
const seed = async (profile) => {
  const ctx = await chromium.launchPersistentContext(profile, { executablePath: process.env.CHROMIUM || '/usr/bin/chromium', headless: true, env, args: ['--ozone-platform=headless', '--mute-audio'] });
  const p = ctx.pages()[0] || await ctx.newPage();
  await p.goto(`${BASE}simulator/web/index.html?picks=0`, { waitUntil: 'load' }); // same origin as the engine page; picks=0 only so this seeding page is inert
  await p.evaluate(() => {
    localStorage.setItem('sw-sim-tunables-v1', JSON.stringify({ shout_low_flame: 2, drum_hits: 3, beat_dance: 4, shout_bar_size: 1700 }));
    localStorage.setItem('sw-sim-prefs-v1', JSON.stringify({ mix: { wind: { on: true, vol: 1 }, music: { on: true, vol: 0.4 } } }));
    localStorage.setItem('sw-sim-controls-v1', JSON.stringify({ 'light.idle': false, 'sound.heart': false, 'light.beat': false }));
    localStorage.setItem('sw-sim-strengths-v1', JSON.stringify({ 'light.beat': 0.3, 'light.punch': 0.2 }));
  });
  await sleep(300);
  await ctx.close(); await sleep(500);
};

try {
  // picks.json as in the live case: a pick equal to nothing in the defaults, a volume, a switch and a strength
  writeFileSync(PICKS, JSON.stringify({ cfg: { beat_dance: 2, drum_hits: 2, synth_shout_db: 70 }, ctl: { 'sound.heart': true }, str: { 'light.beat': 0.8 }, vol: { wind: 1.5 } }, null, 2) + '\n');
  const A = mkProfile();
  let e = await startEngine(A);
  const ref = e.state;
  check(ref.picks.dirtyN === 0 && ref.cfg.drum_hits === 2 && ref.mix.wind.vol === 1.5 && ref.cfg.shout_low_flame === 1, `A fresh profile: dirtyN ${ref.picks.dirtyN}, drum_hits ${ref.cfg.drum_hits}, wind ${ref.mix.wind.vol}, shout_low_flame ${ref.cfg.shout_low_flame}`);
  await stopEngine(e);

  const B = mkProfile();
  await seed(B);
  e = await startEngine(B);
  let d = diff(ref, e.state);
  check(d.length === 0 && e.state.picks.dirtyN === 0, `B stale profile: dirtyN ${e.state.picks.dirtyN}, ${d.length} values differ from the picks${d.length ? `: ${d.join('; ')}` : ''}`);
  await stopEngine(e);
  e = await startEngine(B);
  d = diff(ref, e.state);
  check(d.length === 0 && e.state.picks.dirtyN === 0, `C same profile, second start: dirtyN ${e.state.picks.dirtyN}, ${d.length} differ${d.length ? `: ${d.join('; ')}` : ''}`);
  await stopEngine(e);

  if (process.env.SW_STALE_PROFILE) {
    const D = mkProfile(); cpSync(process.env.SW_STALE_PROFILE, D, { recursive: true });
    e = await startEngine(D); d = diff(ref, e.state);
    check(d.length === 0 && e.state.picks.dirtyN === 0, `D copy of ${process.env.SW_STALE_PROFILE}: dirtyN ${e.state.picks.dirtyN}${d.length ? `, differ: ${d.join('; ')}` : ''}`);
    await stopEngine(e);
  }
} catch (e) { problems.push(`test crashed: ${e.stack || e}`); }
finally {
  for (const p of engines) { try { p.kill('SIGTERM'); } catch { /* gone */ } }
  if (backup.picks) writeFileSync(PICKS, backup.picks); writeFileSync(YAML, backup.yaml);
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
}
console.log(results.join('\n'));
if (problems.length) { console.log(`\n${problems.length} problem(s):\n- ${problems.join('\n- ')}`); process.exit(1); }
console.log('\nall ok');
