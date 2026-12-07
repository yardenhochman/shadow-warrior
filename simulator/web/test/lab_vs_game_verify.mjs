// Independent parity check, "Yarden's lab values are in the game" (6.12): lab side B (proto JS, at his LIVE saved values read from the bridge store,
// read only) against the Rust wasm at its game DEFAULTS, frame by frame, reporting every region where they differ.
//   node simulator/web/test/lab_vs_game_verify.mjs [--store http://127.0.0.1:8091/lab/state | file.json]
// SHOUT: silence / normal shout (30 dB) / loud shout (mult 2, 65 dB) at parked bar fills, and the bar-full end sequence start.
// FIGHT: punch power 30 / 60 / 95 at dance fill ~0 / ~0.5 / ~1, on the lab's "punch" tab (dance off) and "FIGHT together" tab (dance on).
// Side A of FIGHT is the lab's own Current (js/brainleds.js on the wasm), side B the lab modules composed as lab.js does. Random layers (sparks, bolts,
// dance noise) cannot be byte equal: the report says so per region. Never writes to the store, uses no port of its own.
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
const here = path.dirname(fileURLToPath(import.meta.url));
const of = globalThis.fetch;
globalThis.fetch = async (u, ...r) => { const s = String(u); if (s.startsWith('file:')) return new Response(fs.readFileSync(new URL(s)), { headers: { 'content-type': 'application/wasm' } }); return of(u, ...r); };
globalThis.location = { href: 'file:///x/index.html', hash: '' };
// BrainLeds' punch duck and mask run on performance.now(): drive it from the simulated clock or the dance is never ducked in a fast loop
let SIMCLOCK = 0; performance.now = () => SIMCLOCK * 1000;
const L = (p) => import(path.join(here, '../lab', p));
const J = (p) => import(path.join(here, '../js', p));
const SHOUT = await L('effects/shout.js'), FIGHT = await L('effects/fight.js'), PUNCHM = await L('effects/punch.js'), RISE = await L('effects/rise.js'),
  FLASH = await L('effects/flash.js'), RING = await L('effects/ring.js'), TIERFX = await L('effects/tierfx.js');
const { FightState, fxRowsOf, maxExtraOf, rustMeterCfgOf } = await L('fightfx.js');
const { STAGE_OVERRIDES } = await L('tabs.js');
const { toBytes, StripPipe } = await L('pipeline.js');
const { Current } = await L('current.js');
const { scorePunch, shoutModifier } = await J('scoring.js');
const { defaults } = await J('config.js');
const wasm = await import(path.join(here, '../js/led-wasm/shadow_warrior_led_wasm.js'));
wasm.initSync({ module: fs.readFileSync(path.join(here, '../js/led-wasm/shadow_warrior_led_wasm_bg.wasm')) });

// ---- his values: the live store
const arg = process.argv.indexOf('--store') > 0 ? process.argv[process.argv.indexOf('--store') + 1] : 'http://127.0.0.1:8091/lab/state';
const ST = (arg.startsWith('http') ? await (await fetch(arg)).json() : JSON.parse(fs.readFileSync(arg, 'utf8'))).state;
const MODS = { shout: SHOUT, fight: FIGHT, punch: PUNCHM, rise: RISE, flash: FLASH, ring: RING, tierfx: TIERFX };
const stageId = { v: 'fight' };
const paramsOf = (name) => {   // lab.js paramsOf, verbatim logic
  const defs = MODS[name]?.params || [], saved = ST[`swlab:p:${name}`] || {}, out = {};
  for (const d of defs) out[d.key] = d.type === 'color' ? (/^#[0-9a-f]{6}$/i.test(saved[d.key] ?? '') ? saved[d.key] : d.def) : Number.isFinite(saved[d.key]) ? saved[d.key] : d.def;
  if (name === 'punch') out.v2 = 0;   // Punch v2 (7.12) is lab-only: the game is compared with the old composition
  return Object.assign(out, STAGE_OVERRIDES[stageId.v]?.[name]);
};
console.log('his live store (non-default keys per effect):');
for (const n of Object.keys(MODS)) {
  const s = ST[`swlab:p:${n}`] || {}, P = paramsOf(n), defs = Object.fromEntries((MODS[n].params || []).map((d) => [d.key, d.def]));
  const diff = Object.keys(s).filter((k) => k in defs && String(P[k]).toLowerCase() !== String(defs[k]).toLowerCase()), orphan = Object.keys(s).filter((k) => !(k in defs));
  console.log(`  ${n}: differ from lab default ${JSON.stringify(Object.fromEntries(diff.map((k) => [k, P[k]])))}${orphan.length ? ` | orphan keys ignored by the lab: ${orphan.join(',')}` : ''}`);
}
console.log(`  game energy_top_cost ${ST['swlab:game']?.energy_top_cost}, scene ${ST['swlab:scene']}\n`);

const N = 180, DT = 1 / 30;
const fmt = (x) => (x * 100).toFixed(1) + '%';

// =====================================================================================  SHOUT
{
  console.log('==== SHOUT: lab B (his values) vs wasm (game defaults) ====');
  const P = paramsOf('shout');
  const dbOf = (m) => (m <= 1 ? 30 : 30 + (m - 1) * 35);
  const cfgS = defaults();
  const run = (label, x0, script, variant) => {
    const Pv = variant === 'det' ? { ...P, sparkOn: 0, boltOn: 0, cycMode: 0 } : P;
    const r = new wasm.LedRenderer(1, N, 'shout', 'classic');
    if (variant === 'det') for (const [k, v] of [['sparkOn', 0], ['boltOn', 0], ['cycMode', 0]]) r.shout_fx_set(k, String(v));
    r.set_shout_scoring(30, 65, 2);
    const st = {}, shared = {}, out = new Float32Array(N * 3);
    let t = 0, frames = 0; const reg = { fill: [0, 0], head: [0, 0], above: [0, 0] }, lumA = { fill: 0, head: 0, above: 0 }, lumB = { fill: 0, head: 0, above: 0 }, cnt = { fill: 0, head: 0, above: 0 };
    const perFrame = []; let maxd = { fill: 0, head: 0, above: 0 }, firstDiff = null, lightAbove = [0, 0];
    for (const [secs, x, level, mult] of script) {
      for (let i = 0; i < Math.round(secs / DT); i++) {
        t += DT; out.fill(0);
        SHOUT.render(t, { n: N, dt: DT, t, p: Pv, state: st, energy: x, scene: 'classic', col: 0, shared, level, mult: mult || 1, cfg: { ...cfgS, shout_strong_max_mult: 2 } }, out);
        r.energy(x * 1000, 1000); r.shout_level(level, mult ? dbOf(mult) : 0);
        const A = Uint8Array.from(r.render(DT)), B = toBytes(out);
        const lit = Math.ceil(Math.min(1, x) * N); frames++; let fd = 0;
        for (let l = 0; l < N; l++) {
          const zone = l < lit - 2 ? 'fill' : l <= lit + 1 ? 'head' : 'above';
          let d = 0; for (let c = 0; c < 3; c++) { d = Math.max(d, Math.abs(A[l * 3 + c] - B[l * 3 + c])); lumA[zone] += A[l * 3 + c]; lumB[zone] += B[l * 3 + c]; }
          cnt[zone]++; reg[zone][1]++; if (d > 2) { fd++; reg[zone][0]++; if (!firstDiff) firstDiff = `frame ${frames} led ${l} zone ${zone}`; } maxd[zone] = Math.max(maxd[zone], d);
          if (zone === 'above') { lightAbove[1]++; }
        }
        perFrame.push(fd);
        if (process.env.DUMPEND && variant === 'det' && label === 'end sequence start (bar 0.9 -> full, 3.5 s)' && frames >= 30 && (frames - 30) % 4 === 0) console.log('     f' + (frames - 30), [0, 60, 120, 179].map((l) => `led${l} A(${A.slice(l * 3, l * 3 + 3)}) B(${B.slice(l * 3, l * 3 + 3)})`).join(' | '));
        for (let l = lit + 2; l < N; l++) { if (A[l * 3] + A[l * 3 + 1] + A[l * 3 + 2] > 30) lightAbove[0]++; }
      }
    }
    const z = (k) => `${k}: ${reg[k][0]}/${reg[k][1]} LED-frames differ>2 (max ${maxd[k]}), mean lum A ${(lumA[k] / Math.max(1, cnt[k]) / 3).toFixed(1)} B ${(lumB[k] / Math.max(1, cnt[k]) / 3).toFixed(1)}`;
    console.log(`  [${variant}] ${label}: ${frames} frames | ${z('fill')} | ${z('head')} | ${z('above')}${firstDiff ? ` | first diff ${firstDiff}` : ' | IDENTICAL'}`);
    if (label.startsWith('end sequence')) { const w = []; for (let i = 30; i < perFrame.length; i += 15) w.push(perFrame.slice(i, i + 15).reduce((a, b) => a + b, 0)); console.log(`     differing LEDs per 0.5 s after the bar fills: ${w.join(' ')}`); }
    r.free();
    return reg;
  };
  for (const variant of ['det', 'full']) {
    console.log(`  -- variant ${variant === 'det' ? '(sparks, bolts, colour cycle off both sides: deterministic layers only)' : '(everything on; sparks/bolts are random so differences above the fill are expected)'}`);
    for (const x of [0.31, 0.62, 0.81, 0.93]) {
      run(`bar ${x} silence`, x, [[3, x, 0, 0]], variant);
      run(`bar ${x} normal shout (30 dB)`, x, [[1, x, 0, 0], [3, x, 0.8, 1]], variant);
      run(`bar ${x} loud shout (mult 2, 65 dB)`, x, [[1, x, 0, 0], [3, x, 0.9, 2]], variant);
    }
    run('end sequence start (bar 0.9 -> full, 3.5 s)', 1, [[1, 0.9, 0.8, 1], [3.5, 1, 0.8, 1]], variant);
    run('end sequence start, loud shout', 1, [[1, 0.9, 0.9, 2], [3.5, 1, 0.9, 2]], variant);
  }
}

// head flicker rate above his rampAt: dips per second of the head LED, lab vs game (the game caps the head-only flicker, MAX_HEAD_FLICK_HZ)
{
  const P = { ...paramsOf('shout'), sparkOn: 0, boltOn: 0, cycMode: 0 };
  console.log('  -- head flicker (flickStyle ' + P.flickStyle + ', hzMid ' + P.hzMid + ', hzFast ' + P.hzFast + ', rampAt ' + P.rampAt + '): dips per second on the head LED, 4 s silent');
  for (const x of [0.75, 0.86, 0.9, 0.95, 0.99]) {
    const r = new wasm.LedRenderer(1, N, 'shout', 'classic'); r.set_shout_scoring(30, 65, 2);
    for (const [k, v] of [['sparkOn', 0], ['boltOn', 0], ['cycMode', 0]]) r.shout_fx_set(k, String(v));
    const st = {}, shared = {}, out = new Float32Array(N * 3), lit = Math.ceil(x * N);
    let t = 0, dA = 0, dB = 0, pA = false, pB = false;
    const lum = (f, i) => f[i * 3] + f[i * 3 + 1] + f[i * 3 + 2];
    for (let i = 0; i < 120; i++) {
      t += DT; out.fill(0);
      SHOUT.render(t, { n: N, dt: DT, t, p: P, state: st, energy: x, scene: 'classic', col: 0, shared, level: 0, mult: 1, cfg: defaults() }, out);
      r.energy(x * 1000, 1000); r.shout_level(0, 0);
      const A = r.render(DT), B = toBytes(out);
      const a = lum(A, lit - 1) < 380, b = lum(B, lit - 1) < 380;   // a dip takes the white head (765) toward black
      if (a && !pA) dA++; if (b && !pB) dB++; pA = a; pB = b;
    }
    console.log(`     bar ${x}: game ${(dA / 4).toFixed(1)} dips/s, lab ${(dB / 4).toFixed(1)} dips/s`); r.free();
  }
}

// =====================================================================================  FIGHT
{
  console.log('\n==== FIGHT: Current (wasm, brainleds.js) vs lab modules at his live values ====');
  const cfg = defaults();
  const SMOOTH = !!process.env.SMOOTH;   // 1 = keep the engine's out_release_ms output smoother on side A (a post-process the lab's B never has)
  const BANDS = 6, BW = N / BANDS, WIN = [['flash 0-4f', 0, 4], ['echo/rise 4-25f', 4, 25], ['tail 25-70f', 25, 70]];
  function runCase(stage, scene, power, preHits) {
    stageId.v = stage;
    const states = {}, pipe = new StripPipe();
    const sim = { t: 0, punches: [], id: 0, accents: [], accId: 0, fight: new FightState() };
    const fp0 = () => paramsOf('fight');
    const fightSet = () => { const fp = fp0(); sim.fight.setStyle({ fullSec: fp.fullSec, fullDrainSec: fp.fullDrainSec, fullMinLit: fp.fullMinLit }, { fullPower: fp.fullPower, fullHoldSec: fp.fullHoldSec }, { rows: fxRowsOf(fp), maxExtra: maxExtraOf(fp), park: { fillOn: false } }); return fp; };
    fightSet();
    const cur = new Current(stage, { ...cfg, ...rustMeterCfgOf(fp0()), ...(SMOOTH ? {} : { out_release_ms: 0, out_floor: 0 }) }, null, scene);
    const makeSub = (inp, col) => (name, t, out, opts = {}) => {
      const m = MODS[name]; if (!m) return null;
      const si = { ...inp, ...(opts.inp || {}), col, opts, sub: makeSub(inp, col), p: paramsOf(name), shared: (states[`${name}@shared`] ??= {}), state: (states[col ? `${name}#${col + 1}` : name] ??= {}) };
      if (opts.probe && m.colour) return m.colour(t, si);
      m.render(t, si, out || new Float32Array(N * 3)); return null;
    };
    const punch = (pw) => {
      const sc = scorePunch(cfg, pw, 1);
      sim.punches.push({ id: ++sim.id, t: sim.t, power: pw, intensity: sc.intensity, strong: sc.strong, festive: sc.festive }); if (sim.punches.length > 16) sim.punches.shift();
      for (const a of sim.fight.punch(pw, { intensity: sc.intensity, scene })) sim.accents.push({ id: ++sim.accId, t: sim.t, power: pw, ...a }); if (sim.accents.length > 16) sim.accents.shift();
    };
    const mainMod = MODS[stage === 'punch' ? 'punch' : 'fight'];
    let fillA = 0, fillB = 0;
    const frame = () => {
      sim.t += DT; SIMCLOCK = sim.t; const fp = fightSet(); cur.setMeter(rustMeterCfgOf(fp));
      return { fire: (pw) => punch(pw), end: () => {
        sim.fight.advance(DT);
        const inp = { n: N, dt: DT, t: sim.t, elapsed: sim.t, energy: 0, level: 0, mult: 1, shouts: [], punches: sim.punches, beat: { grid: null, t: 0 }, progress: 0, scene, pipe, cfg, fight: sim.fight, accents: sim.accents, paramsOf, cols: 5 };
        inp.sub = makeSub(inp, 0);
        const a = Uint8Array.from(cur.render(sim.t, inp));
        const cols = []; for (let c = 0; c < 5; c++) { const o = new Float32Array(N * 3); mainMod.render(sim.t, { ...inp, col: c, sub: makeSub(inp, c), shared: (states[`${stage}@shared`] ??= {}), p: paramsOf(stage === 'punch' ? 'punch' : 'fight'), state: (states[c ? `${stage}#${c + 1}` : stage] ??= {}) }, o); cols.push(toBytes(o)); }
        const b = new Uint8Array(cols[0]); for (let c = 1; c < 5; c++) for (let j = 0; j < b.length; j++) if (cols[c][j] > b[j]) b[j] = cols[c][j];
        fillA = cur.meterStatus?.()?.background ?? NaN; fillB = sim.fight.full;
        return [a, b]; } };
    };
    // warm-up (dark strip, then the dance fill driven by punches the way the game fills it)
    for (let i = 0; i < 150; i++) frame().end();   // past the fight-start explosion BrainLeds.enter plays (the game opens FIGHT with it)
    for (let s = 0; s < preHits; s++) { const f = frame(); if (s % 8 === 0) f.fire(35); f.end(); }
    // let the pre-roll punches' light die but keep the fill: not possible exactly, so the test punch follows at once (fill read below)
    const fills = { A: fillA, B: fillB };
    const rows = [];
    for (let k = 0; k < 70; k++) { const f = frame(); if (k === 0) f.fire(power); rows.push(f.end()); }
    cur.free();
    return { rows, fills };
  }
  function report(label, { rows, fills }) {
    const out = [];
    if (process.env.DUMP) for (const k of (process.env.DUMP.split(',').map(Number))) { const [A, B] = rows[k]; console.log(`   frame ${k}:`, [0, 10, 40, 100, 170].map((l) => `led${l} A(${A.slice(l * 3, l * 3 + 3)}) B(${B.slice(l * 3, l * 3 + 3)})`).join(' | ')); }
    for (const [wn, a, b] of WIN) {
      let tot = 0, off = 0, worst = 0, litA = 0, litB = 0; const band = Array(BANDS).fill(0), bandWorst = Array(BANDS).fill(0);
      for (let k = a; k < Math.min(b, rows.length); k++) { const [A, B] = rows[k];
        for (let l = 0; l < N; l++) for (let c = 0; c < 3; c++) { const d = Math.abs(A[l * 3 + c] - B[l * 3 + c]); tot++; if (A[l * 3 + c] > 20) litA++; if (B[l * 3 + c] > 20) litB++; if (d > 2) { off++; band[Math.floor(l / BW)]++; bandWorst[Math.floor(l / BW)] = Math.max(bandWorst[Math.floor(l / BW)], d); } worst = Math.max(worst, d); } }
      out.push(`${wn}: ${fmt(off / tot)} bytes differ>2 (worst ${worst}) lit A/B ${litA}/${litB} bands[${band.map((n, i) => `${i * BW}-${i * BW + BW - 1}:${bandWorst[i]}`).join(' ')}]`);
    }
    console.log(`  ${label} (fill A ${fills.A?.toFixed?.(2)} B ${fills.B.toFixed(2)})\n      ${out.join('\n      ')}`);
  }
  const scenes = [...new Set([ST['swlab:scene'] || 'inferno', 'inferno'])];
  for (const stage of ['punch', 'fight']) for (const scene of scenes) {
    console.log(`  -- tab ${stage}${stage === 'punch' ? ' (dance off)' : ' (dance on, no beat grid)'}, scene ${scene}`);
    for (const power of [30, 60, 95]) for (const pre of stage === 'punch' ? [0] : [0, 45, 120]) report(`power ${power}, dance pre-roll ${pre} frames`, runCase(stage, scene, power, pre));
  }
}
