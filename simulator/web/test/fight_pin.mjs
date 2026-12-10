// A separate preset pin for the FIGHT stage only (Yarden 9.12: "try putting the Neon dojo effect ... only on the punch stage"). BrainLeds.fightPin, set by the engine
// command {type:'cmd', cmd:'preset', fight:'neon_dojo'} (fight:'' or null clears it): FIGHT enters in that preset, every other stage keeps the global pin / the brain's
// rules, it is kept in prefs.fightLook (a pick since 10.12: main.js saves it with the picks; fight_look_picks_e2e.mjs), and it never cuts a fight that is running. Through the real BrainLeds + the wasm, the path the
// engine page takes (preset_select.js engineCmd -> BrainLeds), deterministic (seeded Math.random, 30 fps frames), compared byte for byte with the wasm / code of 1c2bb39
// (the commit before: its BrainLeds has no fightPin) wherever "nothing changes" is the claim:
//   * unset (the default) and cleared: every frame of IDLE -> WARMING -> FIGHT -> COOLDOWN -> IDLE equals 1c2bb39's, with a global pin and in random mode;
//   * set (neon_dojo): WARMING, IDLE and COOLDOWN frames equal the unset run's byte for byte (including the cooldown and the idle look AFTER a neon fight), FIGHT shows
//     neon_dojo (status().preset) and its frames differ from the unset run's;
//   * set during WARMING or IDLE: nothing changes on the strip until the next FIGHT entry; set DURING a fight: that fight's frames are untouched (no cut), the next one is neon;
//   * a global pin change in a fight with a fight pin does not cut it either;
//   * cleared: the next FIGHT is the global pin / random again; status() reports fightPin; an unknown name is refused and changes nothing;
//   * kept in prefs.fightLook (set and cleared), prefs.brainPreset and the pin status are unchanged (status().pin stays the global pin).
//   node simulator/web/test/fight_pin.mjs
// A bug this still misses: the Controls select (DOM only, checked by hand in engine_preset.mjs's e2e step), and Math.random-seeded randomness of the real engine page
// (the random pick is seeded here, so "random mode" is one fixed sequence, not every possible one).
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const web = path.join(here, '..');
const root = path.join(web, '../..');
const BASE = '1c2bb39';
let bad = 0;
const check = (ok, msg) => { if (!ok) { bad++; console.log(`FAIL  ${msg}`); } else console.log(`ok    ${msg}`); };

/** A copy of the sim's js/ + led-wasm of the base commit (git archive), so its BrainLeds can run next to the working tree's. */
const tmp = fs.mkdtempSync(path.join(process.env.TMPDIR || '/tmp', 'fight-pin-'));
try { fs.writeFileSync(`${tmp}/base.tar`, execFileSync('git', ['archive', BASE, 'simulator/web/js', 'simulator/web/picks.json'], { cwd: root, maxBuffer: 1 << 28 })); execFileSync('tar', ['-xf', `${tmp}/base.tar`, '-C', tmp]); fs.writeFileSync(`${tmp}/package.json`, '{"type":"module"}'); }
catch (e) { console.log(`SKIP: cannot read ${BASE} from git (${e.message.split('\n')[0]})`); process.exit(0); }

globalThis.fetch = async (u) => { const s = String(u); if (s.startsWith('file:')) return new Response(fs.readFileSync(new URL(s)), { headers: { 'content-type': 'application/wasm' } }); throw new Error('no network'); };
globalThis.location = { search: '', hash: '', href: 'http://x/', host: 'x', protocol: 'http:' };
async function load(jsDir) {
  const w = await import(pathToFileURL(path.join(jsDir, 'led-wasm/shadow_warrior_led_wasm.js')).href);
  w.initSync({ module: fs.readFileSync(path.join(jsDir, 'led-wasm/shadow_warrior_led_wasm_bg.wasm')) });
  const m = {};
  for (const f of ['brainleds', 'state_machine', 'scoring', 'config', 'preset_select']) m[f] = await import(pathToFileURL(path.join(jsDir, `${f}.js`)).href);
  return m;
}
const NEW = await load(path.join(web, 'js')), OLD = await load(`${tmp}/simulator/web/js`);

const N = 180, DT = 1 / 30;
const sleepless = (seed) => { let a = seed >>> 0; Math.random = () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; };
const S = NEW.state_machine.ArenaState;
let clock = 0;
globalThis.performance = { now: () => clock * 1000 };

/**
 * One scripted run on `M` (NEW or OLD code): states [IDLE 1 s, WARMING 2 s, FIGHT 4 s with punches, COOLDOWN 2 s, IDLE 1 s, FIGHT 3 s, COOLDOWN 1 s]. `ops` are { at, do(b, sel) } run
 * before the frame at that second. Returns the frames (Float32Array of column 0..2), the statuses and the objects.
 */
function run(M, { pin = null, ops = [], moments = false, ember = false, seed = 4 } = {}) {
  sleepless(seed); clock = 0;
  const cfg = M.config.defaults();
  if (ember) cfg.cooldown_light = 0; // led.cooldown_light 0: the cooldown is the ember fade IN THE COLOUR OF THE FIGHT'S SCENE, the one place the cooldown reads the fight's preset
  const b = new M.brainleds.BrainLeds({ ...cfg });
  b.moments = moments; b.gate.fightstart = false; b.pin = pin;
  b.beatOn = false;
  const prefs = { brainPreset: pin ?? 'random' };
  const sel = M.preset_select.initPresetSelect({ $: () => null, brainLeds: b, PRESET_NAMES: M.brainleds.PRESET_NAMES, presetLabel: M.brainleds.presetLabel, momentName: () => '', prefs, savePrefs() {}, log() {}, remote: () => null });
  const plan = [[S.Idle, 1], [S.Warming, 2], [S.Fight, 4], [S.Cooldown, 2], [S.Idle, 1], [S.Fight, 3], [S.Cooldown, 1]];
  const rig = { n: N, cols: Array.from({ length: 3 }, () => new Float32Array(N * 3)) }, frames = [], marks = [], stat = [];
  let t = 0, k = 0;
  for (const [state, secs] of plan) {
    // 9.12 third round: a punch ring's end height follows its power; v2_ring_lo = v2_ring_hi = 0.5 keeps every ring at the middle as at 1c2bb39 (no song here, so the new
    // dance level has no dance to cut); 1c2bb39's renderer ignores the two keys
    b.enter(state, N); b.r?.set_punch_param?.('v2_ring_lo', 0.5); b.r?.set_punch_param?.('v2_ring_hi', 0.5); marks.push({ state, from: frames.length });
    for (let i = 0; i < Math.round(secs * 30); i++, k++) {
      t += DT; clock = t;
      for (const o of ops) if (!o.done && t >= o.at) { o.done = true; o.do(b, sel, state); }
      if (state === S.Fight && i % 12 === 3) b.punch(60 + (i % 3) * 15, M.scoring.scorePunch(cfg, 60 + (i % 3) * 15, 1));
      for (const c of rig.cols) c.fill(0);
      if (state === S.Warming) b.r?.energy(Math.min(1, i / 60) * 1000, 1000);
      if (state === S.Fight) b.r?.energy(500, 1000);
      b.syncMoment?.(N);
      const ok = b.render(DT, rig, 0, 1000);
      if (!ok && state !== S.Cooldown && state !== S.Idle) { /* no renderer: nothing drawn */ }
      if (state === S.Cooldown) b.cooldownFrame(rig, i / Math.round(secs * 30), i * DT);
      frames.push(rig.cols.map((c) => Float32Array.from(c)));
      if (i % 15 === 0) stat.push({ state, ...b.status() });
    }
  }
  for (const o of ops) o.done = false;
  return { frames, marks, stat, b, sel, prefs };
}
const same = (a, b, from = 0, to = Infinity) => { to = Math.min(to, a.length, b.length); for (let k = from; k < to; k++) for (let c = 0; c < a[k].length; c++) for (let i = 0; i < a[k][c].length; i++) if (a[k][c][i] !== b[k][c][i]) return false; return a.length === b.length; };
const span = (r, state, nth = 0) => { const ms = r.marks.filter((m) => m.state === state); const m = ms[nth]; const next = r.marks[r.marks.indexOf(m) + 1]; return [m.from, next ? next.from : r.frames.length]; };

for (const [label, pin, moments, ember] of [['random mode', null, false], ['global pin inferno', 'inferno', false], ['global pin storm', 'storm', false], ['random mode, preset moments on (idle look, fight start, victory)', null, true], ['global pin ice_ghost, preset moments on', 'ice_ghost', true], ['random mode, ember cooldown (light 0)', null, false, true], ['random mode, ember cooldown, moments on', null, true, true], ['global pin storm, ember cooldown', 'storm', false, true]]) {
  const base = run(OLD, { pin, moments, ember }), plain = run(NEW, { pin, moments, ember });
  { const cd = span(plain, S.Cooldown, 0), cdl = plain.frames.slice(cd[0], cd[1]); check(cdl.some((f) => f[0].some((v) => v > 0.05)) && (!moments || span(plain, S.Idle, 1) && plain.frames.slice(...span(plain, S.Idle, 1)).some((f) => f[0].some((v) => v > 0.02))), `${label}: the script's COOLDOWN${moments ? ' and idle look' : ''} frames are not dark (the comparisons below are not vacuous)`); }
  check(same(plain.frames, base.frames), `${label}: no fight pin (the default) = every frame of the whole IDLE/WARMING/FIGHT/COOLDOWN script equals ${BASE}'s (${plain.frames.length} frames)`);
  check(plain.stat.every((s) => s.fightPin === null) && base.stat.every((s) => !('fightPin' in s)), `${label}: status() reports fightPin: null by default`);

  const set = run(NEW, { pin, moments, ember, ops: [{ at: 0.1, do: (b, sel) => sel.engineCmd({ fight: 'neon_dojo' }) }] });
  for (const st of [['IDLE', S.Idle, 0], ['WARMING', S.Warming, 0], ['COOLDOWN', S.Cooldown, 0], ['COOLDOWN 2', S.Cooldown, 1], ['IDLE 2', S.Idle, 1]]) {
    const [a, z] = span(plain, st[1], st[2]);
    check(same(set.frames, plain.frames, a, z), `${label}, fight pin neon_dojo: ${st[0]} frames (${z - a}) are byte-identical to the unpinned run${st[0].startsWith('COOLDOWN') || st[0] === 'IDLE 2' ? ' (the look after a neon fight is the one after the unpinned fight)' : ''}`);
  }
  const [fa, fz] = span(set, S.Fight, 0);
  check(set.stat.filter((s) => s.state === S.Fight && s.preset).every((s) => s.preset === 'neon_dojo' && s.fightPin === 'neon_dojo'), `${label}: FIGHT shows neon_dojo and status() says fightPin neon_dojo`);
  check(!same(set.frames, plain.frames, fa, fz), `${label}: FIGHT frames differ from the unpinned run's`);
  check(plain.stat.filter((s) => s.state === S.Fight && s.preset).every((s) => s.preset !== 'neon_dojo' || pin === null), `${label}: (the unpinned fight is not neon_dojo)`);
}

// kept in prefs.fightLook (the pick main.js saves, 10.12); the global pin is untouched
{
  const r = run(NEW, { pin: 'storm', ops: [{ at: 0.1, do: (b, sel) => sel.engineCmd({ fight: 'neon_dojo' }) }] });
  check(r.prefs.brainPreset === 'storm' && r.b.status().pin === 'storm' && r.b.pinName === 'storm', 'prefs.brainPreset and status().pin are still the global pin');
  check(r.prefs.fightLook === 'neon_dojo', `the fight look is kept in prefs.fightLook (${r.prefs.fightLook})`);
  const c = run(NEW, { pin: 'storm', ops: [{ at: 0.1, do: (b, sel) => sel.engineCmd({ fight: 'neon_dojo' }) }, { at: 0.2, do: (b, sel) => sel.engineCmd({ fight: null }) }] });
  check(c.prefs.fightLook === '', `cleared: prefs.fightLook '' (${JSON.stringify(c.prefs.fightLook)})`);
  const bad_ = run(NEW, { pin: 'storm', ops: [{ at: 0.1, do: (b, sel) => sel.engineCmd({ fight: 'neon_dojo' }) }, { at: 0.2, do: (b, sel) => { try { sel.engineCmd({ fight: 'nope' }); } catch { /* refused */ } } }] });
  check(bad_.prefs.fightLook === 'neon_dojo' && bad_.b.fightPin === 'neon_dojo', 'an unknown name changes neither the pin nor prefs.fightLook');
}

// set during WARMING: nothing on the strip until the fight; set during the fight: that fight is untouched
{
  const plain = run(NEW, { pin: 'inferno' });
  const [wa, wz] = span(plain, S.Warming, 0), [fa, fz] = span(plain, S.Fight, 0);
  const duringWarming = run(NEW, { pin: 'inferno', ops: [{ at: 1.5, do: (b, sel) => sel.engineCmd({ fight: 'neon_dojo' }) }] });
  check(same(duringWarming.frames, plain.frames, 0, fa), 'set during WARMING: every frame up to the fight is byte-identical (nothing changes until the next FIGHT)');
  check(duringWarming.stat.filter((s) => s.state === S.Fight && s.preset).every((s) => s.preset === 'neon_dojo'), 'set during WARMING: the fight that follows is neon_dojo');
  const duringFight = run(NEW, { pin: 'inferno', ops: [{ at: 4.0, do: (b, sel) => sel.engineCmd({ fight: 'neon_dojo' }) }] });
  check(fa < 4.0 * 30 && 4.0 * 30 < fz && same(duringFight.frames, plain.frames, 0, span(plain, S.Cooldown, 0)[0]), 'set during the fight: not one frame of that fight changes (no cut), nor anything before the next entry');
  check(duringFight.stat.filter((s) => s.state === S.Fight && s.preset).slice(0, 2).every((s) => s.preset === 'inferno'), 'set during the fight: it still shows the preset it started with');
  // the second fight (after IDLE) is neon
  const second = span(duringFight, S.Fight, 1);
  check(duringFight.stat.filter((s) => s.state === S.Fight && s.preset).slice(-1)[0]?.preset === 'neon_dojo' && !same(duringFight.frames, plain.frames, second[0], second[1]), 'set during the fight: the NEXT fight enters in neon_dojo');
  // a global pin change while a pinned fight runs does not cut it either
  const cut = run(NEW, { pin: 'inferno', ops: [{ at: 0.1, do: (b, sel) => sel.engineCmd({ fight: 'neon_dojo' }) }, { at: 5.0, do: (b, sel) => sel.engineCmd({ pin: 'storm' }) }] });
  const ref = run(NEW, { pin: 'inferno', ops: [{ at: 0.1, do: (b, sel) => sel.engineCmd({ fight: 'neon_dojo' }) }] });
  check(same(cut.frames, ref.frames, fa, 5.0 * 30), 'a global pin change before the fight is nothing to the fight (frames equal)');
  check(cut.stat.filter((s) => s.state === S.Fight && s.preset).slice(0, 2).every((s) => s.preset === 'neon_dojo'), 'a global pin change (storm) during a pinned fight does not cut it away from neon_dojo');
}

// clear: '' and null, the next fight is the global pin / random again; bad names refused
for (const clear of ['', null]) {
  const plain = run(NEW, { pin: 'inferno' });
  const r = run(NEW, { pin: 'inferno', ops: [{ at: 0.1, do: (b, sel) => sel.engineCmd({ fight: 'neon_dojo' }) }, { at: 0.5, do: (b, sel) => sel.engineCmd({ fight: clear }) }] });
  check(same(r.frames, plain.frames) && r.b.fightPin === null && r.b.status().fightPin === null, `fight: ${JSON.stringify(clear)} clears the pin: the whole run equals the never-set run`);
}
{
  const b = new NEW.brainleds.BrainLeds({ ...NEW.config.defaults() });
  const sel = NEW.preset_select.initPresetSelect({ $: () => null, brainLeds: b, PRESET_NAMES: NEW.brainleds.PRESET_NAMES, presetLabel: NEW.brainleds.presetLabel, momentName: () => '', prefs: {}, savePrefs() {}, log() {}, remote: () => null });
  let msg = null; try { sel.engineCmd({ fight: 'nope' }); } catch (e) { msg = e.message; }
  check(msg && b.fightPin === null, `an unknown fight look is refused (${msg}) and nothing changes`);
  sel.engineCmd({ fight: 'neon_dojo' }); sel.engineCmd({ pin: 'storm' });
  check(b.fightPin === 'neon_dojo' && b.pinName === 'storm', 'a pin command without fight leaves the fight pin alone, and the other way round');
  let no = null; try { sel.engineCmd({}); } catch (e) { no = e.message; }
  check(!!no, `a preset command with neither pin, next nor fight is still refused (${no})`);
}
console.log(bad ? `${bad} PROBLEMS` : 'NO PROBLEMS');
process.exit(bad ? 1 : 0);
