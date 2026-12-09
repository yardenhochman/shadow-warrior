// LED effects lab (Yarden 6.12): each stage of the strip on its own, A = today's look (the engine's Rust/wasm renderer, js/brainleds.js),
// B = a JS proto file (effects/<stage>.js) that hot-reloads on save. Both are previewed through the bridge's pipeline (pipeline.js);
// "Take over strip" sends the chosen side to the real strip through the bridge while the game is held (bridge.py Hub lab_*).
// README.md in this folder: how to run it, add an effect, and port a proto to brain-rs/led.
import { keepConnected } from '../js/reconnect.js';
import { StripPipe, toBytes } from './pipeline.js';
import { Current } from './current.js';
import { SCENES, hsv, riseColour } from './fxlib.js';
import { BEAT_MODES, CFG_INFO, CFG_BY_STAGE, SCENE_INFO, SHARED_COLOURS } from './info.js';
import { defaults } from '../js/config.js';
import { scorePunch, energyCurveGain, shoutFillSecs } from '../js/scoring.js';
import { createStore } from './store.js';
import { FightState, rustMeterCfgOf, fxRowsOf, maxExtraOf, colsOf, COL_MODES } from './fightfx.js';
import { EFFECTS } from './tierset.js';
import { LAYERS, layerDefs, layerWrites, summaryOf, STRONG_KEYS, SHAPES, shapeOf, shapeWrites } from './punchlayers.js';
import { card, row, itemOf, filterCards } from './paramctl.js';
import { streakOf, onBeatAt, CoverMeter, coverCount, COVER_FRAC, foldTrace, TRACE } from './punchv2.js';
import { STAGES, DEPS, STAGE_OVERRIDES, SECTIONS, FILES_OF, itemDefs, resolveStage, detailedOn } from './tabs.js';

const $ = (id) => document.getElementById(id);
const N = 180;
const FPS = 30;
// the tabs, what each one loads and shows: tabs.js
// Settings (swlab:* keys) live on the PC (the bridge's /lab/state) so the phone and the PC agree; this browser's localStorage is the cache (store.js).
const store = createStore({ who: /Mobi|Android/.test(navigator.userAgent) ? 'phone' : 'pc' });
const say = (m) => { $('msg').textContent = m; console.log(`[lab] ${m}`); };
// the sticky header's height drives the rail's top / height and the sticky param tabs (lab.css --hdr)
const syncPad = () => {   // --ptabs: the sticky param tabs' height (0 when the tab has none), so scrolled-to content clears both bars
  const st = document.documentElement.style, bar = document.querySelector('#params > .ptabs:not(.tl-axes)');
  st.setProperty('--hdr', `${$('top').offsetHeight}px`); st.setProperty('--ptabs', `${bar ? bar.offsetHeight : 0}px`);
};
const padObs = new ResizeObserver(syncPad);
padObs.observe($('top'));
const storeInit = await store.init();   // before anything reads a setting

// ---------------------------------------------------------------- config: the engine's live tunables, else picks.json over the defaults
let cfg = defaults(), ctl = null;
async function loadCfg() {
  try { const r = await fetch('/live/engine', { cache: 'no-store' }); if (r.ok) { const s = await r.json(); if (s.cfg) { cfg = { ...defaults(), ...s.cfg }; ctl = s.ctl || null; return 'engine'; } } } catch { /* no engine */ }
  try { const r = await fetch('../picks.json', { cache: 'no-store' }); if (r.ok) { const p = await r.json(); cfg = { ...defaults(), ...(p.cfg || {}) }; ctl = p.ctl || null; return 'picks.json'; } } catch { /* none */ }
  return 'defaults';
}

// ---------------------------------------------------------------- proto effect files (hot reload)
const protos = {}; // name -> { mod, text, url }
async function loadProto(name, force = false) {
  const url = new URL(`effects/${name}.js`, location.href).href;
  const text = await (await fetch(url, { cache: 'no-store' })).text();
  if (!force && protos[name] && protos[name].text === text) return false;
  const mod = await import(`${url}?v=${Date.now()}`);
  const had = !!protos[name];
  protos[name] = { mod, text, url };
  states[name] = {}; for (const k of Object.keys(states)) if (k.startsWith(`${name}#`) || k === `${name}@shared`) delete states[k];
  if (had) say(`${name}.js reloaded ${new Date().toLocaleTimeString()}`);
  return true;
}
const states = {};
const paramsOf = (name) => {
  const defs = protos[name]?.mod.params || [], saved = store.get(`swlab:p:${name}`) || {}, out = {};
  for (const d of defs) out[d.key] = d.type === 'color' ? (/^#[0-9a-f]{6}$/i.test(saved[d.key] ?? '') ? saved[d.key] : d.def) : Number.isFinite(saved[d.key]) ? saved[d.key] : d.def;
  return Object.assign(out, STAGE_OVERRIDES[stage?.id]?.[name]);   // what this tab forces (tabs.js): the stored value stays untouched
};
let watchBusy = false;
setInterval(async () => {
  if (watchBusy) return; watchBusy = true;
  try {
    let changed = false;
    for (const n of DEPS[stage.id] || [stage.id]) changed = (await loadProto(n)) || changed;
    if (changed) { buildParams(); $('fileState').textContent = `effects/${stage.id}.js · ${new Date().toLocaleTimeString()}`; }
  } catch (e) { say(`effect file error: ${e.message}`); } finally { watchBusy = false; }
}, 1000);

// ---------------------------------------------------------------- the strip pipeline (bus brightness from the bridge's status)
const pipes = { current: new StripPipe(), proto: new StripPipe() }, snapPipe = new StripPipe();
function setBus(w) {
  if (!w) return;
  const o = { bri: w.bus_bri ?? 37, brightness: w.brightness ?? 0.7, gamma: w.gamma ?? 2.2 };
  if (o.bri === pipes.current.bri && o.brightness === pipes.current.brightness && o.gamma === pipes.current.gamma) return;
  for (const p of [pipes.current, pipes.proto, snapPipe]) p.set(o);
  $('busBri').textContent = o.bri;
}

// ---------------------------------------------------------------- simulation inputs
const HARD_SEC = 5, HARD_GAP = 0.35, HARD_POWER = 90;   // the Punch v2 "hard combo, full meter" run
const coverMeter = new CoverMeter(5);   // the Punch v2 readout: ms the last punch covered the strip, share of the last 5 s that showed the dance
let stage = STAGES[0], side = store.get('swlab:side') || 'proto', scene = store.get('swlab:scene') || 'inferno';
let current = null, sim = null, grids = {}, songFile = store.get('swlab:song') || null;
/** The manual driver (default manual, kept in the stage's inputs): the dance fill, parked by hand or from the punches. */
const fightPark = () => ({ fillOn: sim.meterManual, fill: sim.meterFill });
/** What the FIGHT state reads from the FIGHT tab's params every frame: follower style, constants, the effects table. */
function fightSet(fp) {
  sim.fight.setStyle({ fullSec: fp.fullSec, fullDrainSec: fp.fullDrainSec, fullMinLit: fp.fullMinLit }, { fullPower: fp.fullPower, fullHoldSec: fp.fullHoldSec }, { rows: fxRowsOf(fp), maxExtra: maxExtraOf(fp), park: fightPark() });
}
function resetSim() {
  current?.free();
  const fp = stage.meter ? paramsOf('fight') : null;
  current = new Current(stage.cur || stage.id, fp ? { ...cfg, ...rustMeterCfgOf(fp) } : cfg, ctl, stage.scene ? scene : null);
  for (const k of Object.keys(states)) states[k] = {};
  coverMeter.reset();
  // fight: the FIGHT state (fightfx.js: the full-strip follower, the effects table) on the FIGHT / whole-punch tabs, fed by every punch;
  // accents: the effects the table fires on a punch (tierfx.js plays them); autoRate / autoPower: the auto-punch (punches per second, power)
  sim = { t: 0, elapsed0: 0, punches: [], id: 0, shouts: [], energy: 0, level: 0, mult: 1, multHold: false, shoutUntil: -1, quiet: 9, fullAt: null, auto: false, autoPower: stage.meter ? 85 : 55, autoRate: stage.meter ? 2 : 1, nextAuto: 0, cool: { p: 0, el: 99, playing: false, speed: 1 }, beatT0: 0, manual: false, paused: false, drivePower: 80,
    fight: null, meterManual: true, meterFill: 0, accents: [], accId: 0 };
  // the fill is parked by hand (the slider under its bar, default) or fed by the punches; restoreInputs puts Yarden's choice back
  if (fp) { sim.fight = new FightState(); fightSet(fp); }
}
/** "Hard combo, full meter" (Punch v2): the dance column is parked FULL, then strong punches every 0.35 s for 5 s. The meter's own setting comes back after. */
function hardCombo() {
  if (!sim.fight) { say('הקומבו הקשה צריך את מילוי הריקוד: לשונית "מכה", "ריקוד" או FIGHT יחד'); return; }
  if (sim.hard) return;
  sim.hard = { t0: sim.t, next: sim.t, was: { manual: sim.meterManual, fill: sim.meterFill } };
  sim.meterManual = true; sim.meterFill = 1; sim.auto = false; sim.paused = false; coverMeter.reset();
  punchRefresh?.();
}
/** One punch. opt.kind forces a Punch v2 kind ('beat', 'combo'); otherwise the kind comes from the power, from the streak (every N-th punch of a streak is a combo) and from the song's beat grid. */
function punch(power, opt = {}) {
  const sc = scorePunch(cfg, power, 1);
  sim.paused = false;
  const pp = protos.punch ? paramsOf('punch') : {}, prev = sim.punches[sim.punches.length - 1];
  const streak = streakOf(prev, sim.t, pp.v2ComboGap ?? 1.2), onBeat = audioDriven && !au.paused && onBeatAt(songFile ? grids[songFile] : null, beatTime(), pp.v2BeatWin ?? 0);   // only against a song that is really playing: the free-running beat clock would call random punches "on the beat"
  sim.punches.push({ id: ++sim.id, t: sim.t, power, intensity: sc.intensity, strong: sc.strong, festive: sc.festive, streak, onBeat, ...(opt.kind ? { kind: opt.kind } : {}) });
  if (sim.punches.length > 64) sim.punches.shift();   // Punch v2's dance level needs each punch for its hold (5 s + 1 s ease)
  // the FIGHT state: the table's gates see the raw power (0..100); the follower the scored intensity (the game: arena.rs begin_frame reads the pending
  // punches)
  if (sim.fight) {
    for (const a of sim.fight.punch(power, { intensity: sc.intensity, scene })) sim.accents.push({ id: ++sim.accId, t: sim.t, power, ...a });
    if (sim.accents.length > 16) sim.accents.shift();
  }
}
function stepModel(dt) {
  sim.t += dt;
  if (stage.kind === 'shout' && !sim.manual) {
    const shouting = sim.t < sim.shoutUntil;
    // The game's points rule (js/scoring.js energyCurveGain = brain scoring.rs, Yarden 6.12): the fill curve, and from
    // energy_top_from of the bar the points count 1 / energy_top_cost, so the last stretch takes longer. A full bar plays the
    // end sequence (effect endSec) and the bar holds meanwhile; in the game FIGHT starts after it.
    const gcfg = { ...cfg, ...gameOf() }, endSec = protos[stage.id]?.mod.endSec?.(paramsOf(stage.id)) ?? 2.5;
    if (sim.fullAt != null) { if (sim.t - sim.fullAt > endSec) { sim.fullAt = null; sim.energy = 0; sim.shoutUntil = -1; } } // in the game FIGHT starts here
    else if (shouting) {
      sim.quiet = 0;
      sim.energy = Math.min(1, sim.energy + (cfg.shout_points_per_sec ?? 100) * sim.mult * energyCurveGain(gcfg, sim.energy) * dt / (cfg.shout_bar_size ?? 1000));
      sim.level = 0.55 + 0.25 * Math.sin(sim.t * 9) ** 2;
      if (!sim.lastDet || sim.t - sim.lastDet > 0.3) { sim.lastDet = sim.t; sim.shouts.push({ id: ++sim.id, intensity: 0.7 + 0.3 * (sim.mult - 1) }); if (sim.shouts.length > 8) sim.shouts.shift(); }
      if (sim.energy >= 0.999) { sim.energy = 1; sim.fullAt = sim.t; }
    } else {
      sim.quiet += dt; sim.level = Math.max(0, sim.level - dt * 4);
      if (sim.quiet > (cfg.shout_drain_grace_sec ?? 0.7)) sim.energy = Math.max(0, sim.energy - (cfg.energy_decay_per_sec ?? 200) * dt / (cfg.shout_bar_size ?? 1000));
    }
    const el = $('in-energy'); if (el && document.activeElement !== el) { el.value = sim.energy; el.parentElement.querySelector('output').textContent = sim.energy.toFixed(2); }
  }
  if (stage.kind === 'cooldown') {   // COOLDOWN: parked until Play (the progress slider is the clock); the ease-in only runs after a restart
    const c = sim.cool;
    if (c.playing) { c.p = Math.min(1, c.p + (dt * c.speed) / Math.max(1, cfg.cooldown_duration_sec ?? 30)); c.el += dt; if (c.p >= 1) c.playing = false; }
    const el = $('in-progress'); if (el && document.activeElement !== el) { el.value = c.p; el.parentElement.querySelector('output').textContent = c.p.toFixed(2); }
  }
  if (sim.fight) { const fp = paramsOf('fight'); fightSet(fp); current.setMeter(rustMeterCfgOf(fp)); }
  if (sim.hard) {   // "hard combo, full meter" (Punch v2): a strong punch every 0.35 s for 5 s; then the meter goes back to what it was
    const h = sim.hard;
    while (sim.t >= h.next && h.next < h.t0 + HARD_SEC) { punch(HARD_POWER); h.next += HARD_GAP; }
    if (sim.t >= h.t0 + HARD_SEC) { sim.meterManual = h.was.manual; sim.meterFill = h.was.fill; sim.hard = null; punchRefresh?.(); }
  }
  const gap = 1 / Math.max(0.1, sim.autoRate);
  while (sim.auto && sim.t >= sim.nextAuto) { punch(sim.autoPower); sim.nextAuto += gap; if (sim.nextAuto < sim.t - 1) sim.nextAuto = sim.t + gap; }
  sim.fight?.advance(dt); // after this frame's punches, as the game does
}
/** The shout's multiplier now (the game's shout_modifier, 1..shout_strong_max_mult): a parked one, or the running shout's, else 1. */
const shoutMult = () => (sim.multHold || sim.t < sim.shoutUntil ? sim.mult : 1);
function inputsNow(dt) {
  const inp = {
    n: N, dt, t: sim.t, elapsed: stage.kind === 'cooldown' ? sim.cool.el : sim.t - sim.elapsed0, energy: sim.energy, level: sim.level, mult: shoutMult(), shouts: sim.shouts, punches: sim.punches,
    beat: { grid: songFile ? grids[songFile] : null, t: beatTime() }, progress: sim.cool.p,
    scene, pipe: snapPipe, cfg, fight: sim.fight, accents: sim.accents, paramsOf,
  };
  inp.sub = makeSub(inp, 0);
  return inp;
}
// A sub-effect (punch.js composes fight, rise, flash) runs on the caller's column with that column's own state
// (`name#<col+1>`, as drawMore keys the stage's own columns) and the shared one (`name@shared`).
const makeSub = (inp, col) => (name, t, out, opts = {}) => {
  const m = protos[name]?.mod; if (!m) return null;
  const si = { ...inp, ...(opts.inp || {}), col, opts, sub: makeSub(inp, col), p: opts.pOver ? { ...paramsOf(name), ...opts.pOver } : paramsOf(name), shared: (states[`${name}@shared`] ??= {}), state: (states[col ? `${name}#${col + 1}` : name] ??= {}) };
  if (opts.probe && m.colour) return m.colour(t, si);
  m.render(t, si, out || new Float32Array(N * 3));
  return null;
};

// ---------------------------------------------------------------- drawing
const cv = { current: $('cvA'), proto: $('cvB') };
const disp = new Uint8ClampedArray(N * 3);
// the strips are pinned in the left rail and fill its height: each canvas's pixel buffer follows its CSS box at the device pixel ratio
function fitCanvas(c) {
  const d = window.devicePixelRatio || 1, w = Math.round(c.clientWidth * d), h = Math.round(c.clientHeight * d);
  if (w > 8 && h > 8 && (c.width !== w || c.height !== h)) { c.width = w; c.height = h; }
}
const fitObs = new ResizeObserver((es) => es.forEach((e) => fitCanvas(e.target)));
for (const c of Object.values(cv)) fitObs.observe(c);
window.addEventListener('resize', () => document.querySelectorAll('.rail canvas').forEach(fitCanvas));
function draw(canvas, bytes, pipe) {
  const ctx = canvas.getContext('2d'), W = canvas.width, H = canvas.height, h = H / N;
  ctx.fillStyle = '#000'; ctx.fillRect(0, 0, W, H);
  const px = $('asStrip').checked ? pipe.display(pipe.dither(bytes), disp) : bytes;
  for (let i = 0; i < N; i++) {
    const r = px[i * 3], g = px[i * 3 + 1], b = px[i * 3 + 2];
    if (!(r | g | b)) continue;
    ctx.fillStyle = `rgb(${r},${g},${b})`;
    ctx.fillRect(W * 0.18, H - (i + 1) * h + 0.5, W * 0.64, Math.max(1, h - 1)); // LED 0 at the bottom
  }
}

// ---------------------------------------------------------------- the bridge link: take over / release the real strip
let ws = null, held = false, status = null;
const connLabel = (up) => { $('conn').textContent = up ? 'bridge ✓' : 'bridge ✗'; $('conn').className = up ? 'pill ok' : 'pill bad'; };
function connect() {
  // js/reconnect.js: the same retry loop as the game page (capped backoff, silence watchdog, retry on tab shown); role=lab is in the URL
  keepConnected({
    url: () => `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/live/ws?proto=2&role=lab`,
    onSocket: (s) => { ws = s; },
    onOpen: () => connLabel(true),
    onClose: () => { connLabel(false); setHeld(false); },
    onMessage: (e) => onBridgeMessage(e),
  });
}
function onBridgeMessage(e) {
    if (typeof e.data !== 'string') return; // relayed engine frames
    let m; try { m = JSON.parse(e.data); } catch { return; }
    if (m.type === 'status') { status = m; setBus(m.wled); setHeld(!!m.lab?.mine); showStrip(); }
    else if (m.type === 'lab') { setHeld(!!m.held); if (m.error) say(`הפס: ${m.error}`); else say(m.held ? 'הפס אצל המעבדה (המשחק מושהה)' : 'הפס חזר למשחק'); }
    else if (m.type === 'punch' && $('bagIn').checked && stage.kind !== 'standby') punch(Number(m.power) || 50);
    else if (m.type === 'engine_state' && m.cfg) { cfg = { ...defaults(), ...m.cfg }; if (m.ctl) ctl = m.ctl; punchRefresh?.(); }
}
function setHeld(on) {
  held = on;
  $('take').textContent = on ? 'שחרר את הפס' : 'השתלט על הפס';
  $('take').classList.toggle('held', on);
  showStrip();
}
function showStrip() {
  const l = status?.lab, eng = status?.engine;
  $('stripState').textContent = held ? `הפס: המעבדה (${side === 'current' ? 'A' : 'B'})` : l?.held ? 'הפס: מעבדה אחרת' : `הפס: המשחק${eng?.connected ? '' : ' (אין מנוע)'}`;
  for (const [k, c] of Object.entries(cv)) c.parentElement.classList.toggle('live', held && side === k);
}
$('take').onclick = () => {
  if (!ws || ws.readyState !== 1) { say('אין חיבור לגשר'); return; }
  ws.send(JSON.stringify({ type: held ? 'lab_release' : 'lab_take' }));
};
const release = () => { if (held && ws?.readyState === 1) ws.send(JSON.stringify({ type: 'lab_release' })); };
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') release(); });
window.addEventListener('pagehide', release);

// ---------------------------------------------------------------- UI
// Colour param: swatches (colours already used in the game + recommended ones) plus a free picker.
// "שם בעברית (technical_name)": the Hebrew name big, the trailing parenthesis small (it is the key / English name the code uses)
function labelEl(label) {
  const s = document.createElement('span'); s.className = 'ptitle';
  const m = /^(.*?)\s*\(([^()]*)\)\s*$/.exec(label || '');
  if (!m) { s.textContent = label; return s; }
  s.append(m[1]); const t = document.createElement('small'); t.className = 'tech'; t.textContent = `(${m[2]})`; s.append(' ', t); return s;
}
// One line of explanation under a param (always visible: the lab is used on a phone, no hover), plus an optional ⓘ that opens `more` / `moreList`.
function helpBlock(w, d) {
  if (d.help) { const h = document.createElement('p'); h.className = 'hint'; h.textContent = d.help; w.append(h); }
  const more = d.moreList ? d.moreList : d.more ? [d.more] : null;
  if (!more) return;
  const b = document.createElement('button'); b.type = 'button'; b.className = 'info'; b.textContent = 'ⓘ'; b.title = 'עוד הסבר'; b.setAttribute('aria-expanded', 'false');
  const box = document.createElement('ul'); box.className = 'moreinfo'; box.hidden = true;
  for (const line of more) { const li = document.createElement('li'); li.textContent = line; box.append(li); }
  b.onclick = (e) => { e.preventDefault(); box.hidden = !box.hidden; b.setAttribute('aria-expanded', String(!box.hidden)); };
  w.querySelector('.ptitle')?.after(b); w.append(box);
}
function slider(parent, { key, label, min, max, step, def, value, names, help, more, moreList }, onInput, id) {
  const w = document.createElement('div'); w.className = 'slider';
  const s = labelEl(label);
  const o = document.createElement('output');
  const show = (v) => { const nm = Array.isArray(names) ? names[v] : names?.[v]; o.textContent = nm != null ? `${v} · ${nm}` : String(v); };
  show(value ?? def);
  const i = document.createElement('input'); i.type = 'range'; i.min = min; i.max = max; i.step = step; i.value = value ?? def; if (id) i.id = id; i.setAttribute('aria-label', label);
  i.oninput = () => { show(Number(i.value)); onInput(Number(i.value)); };
  w.append(s, o, i); helpBlock(w, { help, more, moreList }); parent.append(w); return i;
}
function buttons(parent, list) {
  const d = document.createElement('div'); d.className = 'btns';
  for (const [label, fn, id] of list) { const b = document.createElement('button'); b.textContent = label; b.onclick = fn; if (id) b.id = id; d.append(b); }
  parent.append(d); return d;
}
/** The header's call-to-action row (Yarden 6.12): the tab's main buttons stay reachable while the params scroll. Same handlers as the ones lower
 *  in the page, never a second implementation; a button's text / pressed state is repainted by the same paint() that repaints the original. */
function cta(label, fn, id, title) {
  const b = document.createElement('button'); b.type = 'button'; b.textContent = label; b.onclick = fn;
  if (id) b.id = `cta-${id}`; if (title) b.title = title;
  $('cta').append(b); return b;
}
const ctaAll = (list) => list.map(([label, fn, id]) => cta(label, fn, id));
function select(parent, label, options, value, onChange) {
  const l = document.createElement('label'); l.className = 'row'; l.textContent = label;
  const s = document.createElement('select');
  for (const [v, t] of options) { const o = document.createElement('option'); o.value = v; o.textContent = t; s.append(o); }
  s.value = value; s.onchange = () => onChange(s.value); l.append(s); parent.append(l); return s;
}

// What Yarden set per stage (bar fill, meter, auto punch, cooldown progress) survives a page refresh.
const insKey = () => `swlab:in:${stage.id}`, ins = () => store.get(insKey()) || {};
const saveIn = (k, v) => { const o = ins(); o[k] = v; store.set(insKey(), o); };
// The SHOUT bar's top segment (arena.energy_top_from / energy_top_cost): the engine's values unless set here (kept per phone).
const GAME_KEYS = ['energy_top_from', 'energy_top_cost'];
const gameOf = () => { const s = store.get('swlab:game') || {}; return Object.fromEntries(GAME_KEYS.map((k) => [k, Number.isFinite(s[k]) ? s[k] : cfg[k] ?? { energy_top_from: 0.9, energy_top_cost: 3 }[k]])); };
const saveGame = (k, v) => { const s = store.get('swlab:game') || {}; store.set('swlab:game', { ...Object.fromEntries(GAME_KEYS.filter((x) => Number.isFinite(s[x])).map((x) => [x, s[x]])), [k]: v }); };
function restoreInputs() {
  const o = ins();
  if (stage.kind === 'shout') { if (Number.isFinite(o.energy) && o.energy > 0) { sim.manual = true; sim.energy = o.energy; } if (Number.isFinite(o.level)) sim.level = o.level; if (o.mult > 1) { sim.mult = o.mult; sim.multHold = true; } }
  if (Number.isFinite(o.autoPower)) sim.autoPower = o.autoPower;
  if (stage.meter) { sim.meterManual = o.meterManual !== false; if (Number.isFinite(o.meterFill)) sim.meterFill = o.meterFill; }   // default: parked by hand (stale keys of earlier versions are ignored)
  if (Number.isFinite(o.autoRate)) sim.autoRate = o.autoRate;
  if (o.auto) { sim.auto = true; sim.nextAuto = 0; }
  if (stage.kind === 'cooldown' && Number.isFinite(o.progress)) sim.cool.p = o.progress;
  if (Number.isFinite(o.drivePower)) sim.drivePower = o.drivePower;
}
// ---------------------------------------------------------------- song playback (Yarden 6.12): see the dance against the music
// With the player used (audioDriven), the beat time the effects see is derived from the audio element's clock every frame
// (audio.currentTime minus the speaker delay), so the dance cannot drift from the sound; paused = the dance holds that moment.
// Never used = the old free-running beat time (sim.t - beatT0). The mp3 is the one the beat grid belongs to: /music/<file>,
// served by the bridge (repo root, with HTTP Range, so seeking works).
const au = new Audio(); au.preload = 'metadata';
let audioDriven = false, songStart = 0, playerUI = null;
const sp = () => ({ loopOn: false, loopSec: 12, lat: 0, ...(store.get('swlab:songplay') || {}) });
const saveSp = (k, v) => store.set('swlab:songplay', { ...sp(), [k]: v });
const fmtT = (x) => `${Math.floor(x / 60)}:${String(Math.floor(x % 60)).padStart(2, '0')}`;
const beatTime = () => (audioDriven && songFile ? Math.max(0, au.currentTime - sp().lat / 1000) : sim.t - sim.beatT0);
function loadSong() {
  if (!songFile) { au.pause(); au.removeAttribute('src'); return; }
  const u = new URL(`/music/${encodeURIComponent(songFile)}`, location.href).href;
  if (au.src !== u) { au.pause(); au.src = u; songStart = 0; }
}
au.addEventListener('error', () => say(`שיר: ${songFile} לא נטען (${au.error?.message || au.error?.code || 'שגיאה'})`));
au.addEventListener('ended', () => { au.currentTime = songStart; playerUI?.(); });
/** Per frame: the loop-N-seconds wrap and the player's slider / clock. */
function audioTick() {
  if (audioDriven && !au.paused && sp().loopOn && au.currentTime >= songStart + Math.max(1, sp().loopSec)) au.currentTime = songStart;
  playerUI?.();
}
function songPlayer(box) {
  const w = document.createElement('div'); w.className = 'player';
  const h = document.createElement('h5'); h.className = 'subhead'; h.textContent = 'ניגון השיר'; w.append(h);
  const grid = () => grids[songFile];
  const seekMax = () => (Number.isFinite(au.duration) && au.duration > 0 ? au.duration : (grid()?.beats?.at(-1) ?? 60) + 5);
  const row = buttons(w, [['▶ נגן', async () => {
    if (!songFile) { say('בחרו שיר קודם'); return; }
    loadSong();
    if (!au.paused) { au.pause(); audioDriven = true; return; }
    audioDriven = true; // the seek slider / play makes the audio the beat clock
    try { await au.play(); } catch (e) { say(`ניגון נחסם: ${e.message}`); }
  }, 'songPlay'], ['⏮ לנקודת ההתחלה', () => { if (!songFile) return; loadSong(); audioDriven = true; au.currentTime = songStart; }, 'songStart']]);
  const time = document.createElement('output'); time.className = 'ptime'; time.id = 'songTime'; w.append(time);
  const seek = document.createElement('input'); seek.type = 'range'; seek.min = 0; seek.step = 0.1; seek.id = 'songSeek'; seek.setAttribute('aria-label', 'מיקום בשיר'); seek.value = 0;
  let drag = false;
  const toSeek = () => { if (!songFile) return; loadSong(); audioDriven = true; songStart = Number(seek.value); au.currentTime = songStart; };
  seek.oninput = () => { drag = true; toSeek(); };
  seek.onchange = () => { drag = false; };
  w.append(seek);
  const secs = grid()?.sections || [];
  if (secs.length) select(w, 'קפיצה לחלק בשיר', [['', '— בחרו —'], ...secs.map((t, i) => [String(t), `חלק ${i + 1} · ${fmtT(t)}`])], '', (v) => { if (v === '') return; seek.value = v; toSeek(); });
  const lp = document.createElement('div'); lp.className = 'row gap';
  const cb = document.createElement('input'); cb.type = 'checkbox'; cb.id = 'songLoop'; cb.checked = sp().loopOn; cb.onchange = () => saveSp('loopOn', cb.checked);
  const lab = document.createElement('label'); lab.append(cb, ' לולאה של ');
  const num = document.createElement('input'); num.type = 'number'; num.id = 'songLoopSec'; num.min = 1; num.max = 300; num.step = 1; num.value = sp().loopSec; num.style.width = '4.5em';
  num.onchange = () => saveSp('loopSec', Math.max(1, Number(num.value) || 12));
  lab.append(num, ' שניות מנקודת ההתחלה'); lp.append(lab); w.append(lp);
  slider(w, { label: 'השהיית הרמקול (latency)', min: 0, max: 400, step: 10, def: 0, value: sp().lat, help: 'רמקול בלוטות׳ מנגן באיחור (בערך 150-250ms). הזיזו עד שהאורות יושבים על הצליל: האורות יתאחרו בהתאם.' }, (v) => saveSp('lat', v));
  const free = buttons(w, [['בלי מוזיקה (ריצה חופשית)', () => { au.pause(); audioDriven = false; sim.beatT0 = sim.t; }]]);
  const hint = document.createElement('p'); hint.className = 'hint';
  hint.textContent = 'הריקוד נגזר מהשעון של הנגן (לא מטיימר נפרד), לכן אין סחיפה. הסליידר הוא גם נקודת ההתחלה: משם הלולאה חוזרת, ו"לנקודת ההתחלה" קופץ אליה. בטלפון הניגון מתחיל רק בלחיצה.';
  w.append(hint); box.append(w);
  playerUI = () => {
    const play = row.querySelector('#songPlay'), on = !au.paused && audioDriven;
    play.textContent = on ? '⏸ השהה' : '▶ נגן'; play.classList.toggle('on', on);
    seek.max = seekMax();
    if (!drag) seek.value = audioDriven ? Math.min(au.currentTime, seek.max) : songStart;
    time.textContent = !songFile ? 'אין שיר' : audioDriven ? `${fmtT(au.currentTime)} / ${fmtT(seekMax())}${au.readyState < 3 && !au.paused ? ' · טוען…' : ''}` : `לא מנגן · ${fmtT(0)}`;
    free.firstChild.disabled = !audioDriven;
  };
  playerUI();
}

// ---------------------------------------------------------------- punch buttons (Yarden 6.12: "it's unclear what 30 55 80 95 mean")
// A punch has a power 0-100 (how hard the bag was hit); scorePunch turns it into the look: plain below festive_from_power,
// more festive step by step up to strong_punch_power, a "strong punch" from there. Both thresholds are live tunables (cfg).
const strongAt = () => cfg.strong_punch_power ?? 75, festiveAt = () => cfg.festive_from_power ?? 40;
const punchTag = (pw) => (pw >= strongAt() ? (pw >= 90 ? 'חזקה מאוד' : 'חזקה') : pw >= festiveAt() ? 'בינונית' : 'חלשה');
const punchHintText = () => `עוצמת המכה היא מספר מ-0 עד 100: כמה חזק פגעו בשק. מתחת ל-${festiveAt()} המכה רגילה (הבזק, עלייה, ירידה). מ-${festiveAt()} היא נעשית חגיגית בהדרגה (הדהוד, ניצוצות, צבע שנע לחזק). מ-${strongAt()} היא "מכה חזקה" (צבע חזק, הבזק כמעט לבן).`;
let punchRefresh = null;
function punchInputs(box) {
  const wrap = document.createElement('div'); wrap.className = 'punchbox'; box.append(wrap);
  if (stage.drive) driveBox(wrap);
  const h = document.createElement('h5'); h.className = 'subhead'; h.textContent = stage.drive ? 'מכות נוספות (כפתורים מהירים):' : 'מכה בעוצמה:'; wrap.append(h);
  const POW = [30, 55, 80, 95], label = (v) => `${v} ${punchTag(v)}`;
  const row = buttons(wrap, POW.map((v) => [label(v), () => punch(v)]));
  const pun = POW.map((v) => cta(label(v), () => punch(v), `punch${v}`));   // the header's copies
  // Punch v2 (Yarden 7.12): the kinds the 30 / 55 / 80 / 95 buttons cannot give (on the beat, combo), the hard run, and the readout
  const v2h = document.createElement('h5'); v2h.className = 'subhead'; v2h.textContent = 'Punch v2: סוגי מכה להשוואה'; wrap.append(v2h);
  const v2list = [['על הביט (שתי טבעות)', () => punch(80, { kind: 'beat' }), 'punchBeat'], ['קומבו (גל בצבע הסצנה)', () => punch(80, { kind: 'combo' }), 'punchCombo'], ['קומבו קשה, פס מלא (5 ש׳)', hardCombo, 'punchHard']];
  buttons(wrap, v2list);   // not in the sticky header: it keeps its 4 punch buttons + the auto toggle (header_rail_e2e)
  const v2n = document.createElement('p'); v2n.className = 'hint'; v2n.textContent = 'חלשה / בינונית / חזקה: הכפתורים למעלה (30 / 55 / 80 / 95). כל מכה חמישית ברצף היא קומבו. הקומבו הקשה מחזיק את מילוי הריקוד מלא וחוזר להגדרה שלך בסופו.'; wrap.append(v2n);
  const v2r = document.createElement('p'); v2r.className = 'hint mono'; v2r.id = 'v2read'; wrap.append(v2r);
  const hint = document.createElement('p'); hint.className = 'hint'; wrap.append(hint);
  const tabHint = { fight: 'תצוגה בלבד: הריקוד, המכה והאפקטים מורכבים כמו במשחק. לכוונון: "מכה" (ההבזק, העלייה, הצבע החזק והאפקטים) ו"ריקוד" (הסגנון, הגדילה והעמעום).',
    dance: 'כל מכה כאן רק מזינה את מילוי הריקוד ומעממת אותו; ההבזק, העלייה והאפקטים של המכה לא מצוירים (הם בלשונית "מכה").',
    punch: 'המכה על פס חשוך, בלי ריקוד מאחוריה. כל מכה גם מזינה את מילוי הריקוד, שחלק מתנאי האפקטים בודקים (הסליידר "מילוי ריקוד" למעלה).' }[stage.id];
  if (tabHint) { const fh = document.createElement('p'); fh.className = 'hint'; fh.textContent = tabHint; wrap.append(fh); }
  const more = document.createElement('p'); more.className = 'hint moretext'; more.hidden = true; const mb = document.createElement('button'); mb.type = 'button'; mb.className = 'info'; mb.textContent = 'ⓘ'; mb.title = 'מה זו עוצמה';
  mb.onclick = () => { more.hidden = !more.hidden; }; h.append(' ', mb); wrap.append(more);
  const toggleAuto = () => { sim.auto = !sim.auto; saveIn('auto', sim.auto); sim.nextAuto = sim.t; paint(); };
  const auto = buttons(wrap, [['', toggleAuto]]);
  const autoH = cta('', toggleAuto, 'auto');
  // the auto-punch (Yarden 6.12: test the FIGHT meter without hammering the buttons): N punches a second at power P, start / stop
  slider(wrap, { label: 'מכות אוטומטיות בשנייה', min: 0.5, max: 8, step: 0.5, def: stage.meter ? 2 : 1, value: sim.autoRate, help: 'כמה מכות בשנייה המכה האוטומטית נותנת (המכה האוטומטית פועלת כמו כל מכה: היא מזינה את מילוי הריקוד ומפעילה את שורות הטבלה שהיא עומדת בתנאים שלהן).' }, (v) => { sim.autoRate = v; saveIn('autoRate', v); paint(); }, 'in-autoRate');
  // the auto-punch's power is a detail (85 by default, as the game's heavies): out of the primary view
  const adv = document.createElement('details'); adv.className = 'shared'; const asum = document.createElement('summary'); asum.textContent = 'מתקדם: עוצמת המכה האוטומטית'; adv.append(asum); wrap.append(adv);
  slider(adv, { label: 'עוצמת המכה האוטומטית', min: 0, max: 100, step: 1, def: stage.meter ? 85 : 55, value: sim.autoPower, help: 'עוצמה 0–100, כמו כפתורי המכה. הכפתורים למעלה ממשיכים לתת מכה בודדת.' }, (v) => { sim.autoPower = v; saveIn('autoPower', v); paint(); }, 'in-autoPower');
  const paint = () => {
    hint.textContent = `עוצמה 0–100. מ-${festiveAt()} המכה חגיגית בהדרגה, מ-${strongAt()} היא "מכה חזקה".`; more.textContent = punchHintText();
    [...row.children].forEach((b, i) => { b.textContent = label(POW[i]); if (pun[i]) pun[i].textContent = label(POW[i]); });
    auto.firstChild.textContent = `${sim.auto ? '■ עצור' : '▶ התחל'} מכות אוטומטיות: ${sim.autoRate} בשנייה, עוצמה ${sim.autoPower} (${punchTag(sim.autoPower)})`;
    auto.firstChild.classList.toggle('on', sim.auto);
    if (autoH) { autoH.textContent = `${sim.auto ? '■ עצור' : '▶ אוטומטי'} ${sim.autoRate}/ש׳`; autoH.title = auto.firstChild.textContent; autoH.classList.toggle('on', sim.auto); }
  };
  punchRefresh = paint; paint();
}

// ---------------------------------------------------------------- the FIGHT drivers, status and effects table (Yarden 6.12)
// One input, parked by hand (the default; the slider or a drag on its bar) or fed by the punches as in the game: the DANCE FILL (the full-strip
// follower: rises with strong punches, drains ~4 s after them). A status panel shows it and
// which effect rows the next punch would fire at the selected power; the table below (fxTable, in the params) holds each effect's gates.
let fightEls = null, fxRows = [];
const fxOpen = new Set();   // effect rows left open across a rebuild
const setFx = (k, v) => { const s = store.get('swlab:p:fight') || {}; s[k] = v; store.set('swlab:p:fight', s); };
const mk = (tag, cls, parent, id) => { const e = document.createElement(tag); if (cls) e.className = cls; if (id) e.id = id; parent?.append(e); return e; };
/** A parked-or-from-punches driver: mode buttons, a slider and a draggable bar. d: { id, manualLabel, autoLabel, label, help, cap, manual(), val(), set(manual, v), live() }. */
function driverBox(w, d) {
  const modes = buttons(w, [[d.manualLabel, () => { const v = +d.live().toFixed(2); d.set(true, v); }, `${d.id}Manual`], [d.autoLabel, () => d.set(false, d.val()), `${d.id}Auto`]]);
  const park = (v) => d.set(true, Math.min(1, Math.max(0, +v.toFixed(2))));
  const sl = slider(w, { label: d.label, min: 0, max: 1, step: 0.01, def: 0, value: d.val(), help: d.help }, park, `in-${d.id}`);
  const bar = mk('div', 'mbar fillbar drag', w, `${d.id}Bar`), fill = mk('i', null, bar, `${d.id}Fill`);
  mk('div', 'mcap', w).textContent = d.cap;
  const drag = (e) => { if (!d.manual()) return; const r = bar.getBoundingClientRect(); park((e.clientX - r.left) / r.width); };
  bar.addEventListener('pointerdown', (e) => { if (!d.manual()) return; e.preventDefault(); bar.setPointerCapture(e.pointerId); drag(e); bar.onpointermove = drag; });
  const stop = () => { bar.onpointermove = null; }; bar.addEventListener('pointerup', stop); bar.addEventListener('pointercancel', stop);
  return { modes, sl, bar, fill, d };
}
function fightBox(box) {
  const w = mk('div', 'mbox', null, 'fightBox');
  mk('h5', 'subhead', w).textContent = stage.effects ? 'מה מפעיל את האפקטים' : 'מילוי הריקוד';
  const hint = mk('p', 'hint', w);
  hint.textContent = stage.effects ? 'מילוי הריקוד קובע, יחד עם עוצמת המכה, איפה כל אפקט נכנס, והוא ידני כברירת מחדל. אפשר לחנות אותו על ערך עם הסליידר או בגרירה על הפס, או לעבור ל"מהמכות" ולראות אותו זז כמו במשחק.'
    : 'כמה הריקוד מילא את הפס. ידני כברירת מחדל: אפשר לחנות אותו על ערך עם הסליידר או בגרירה על הפס, או לעבור ל"מהמכות" ולראות אותו עולה ויורד כמו במשחק.';
  const fill = driverBox(w, { id: 'fill', manualLabel: 'מילוי ידני', autoLabel: 'מהמכות (כמו במשחק)', label: 'מילוי הריקוד (ידני)',
    help: 'כמה מהפס הריקוד ממלא (0..1). במשחק הוא עולה ממכות חזקות ויורד אחרי כ-4 שניות בלי מכות; ב"מילוי ידני" הוא נשאר בדיוק במקום שבחרת. זה גם הערך שטווח "מילוי הריקוד" של כל אפקט בודק ברגע המכה.',
    cap: 'מילוי הריקוד (גוררים עליו)', manual: () => sim.meterManual, val: () => sim.meterFill, live: () => sim.fight.full,
    set: (m, v) => { sim.meterManual = m; sim.meterFill = v; saveIn('meterManual', m); saveIn('meterFill', v); } });
  const stat = stage.effects ? mk('div', 'mtier', w, 'fxStatus') : null, next = stage.effects ? mk('div', 'fxnext', w, 'fxNext') : null;
  let powSl = null;
  if (!stage.drive) {   // the punch tabs with a drive box have the power slider already
    powSl = slider(w, { label: 'עוצמת המכה שנבדקת (power)', min: 0, max: 100, step: 1, def: 80, value: sim.drivePower, help: 'העוצמה של "המכה הבאה" בסטטוס שלמעלה, ושל הכפתור: 0–100. הכפתורים המהירים למטה נותנים עוצמות קבועות.' }, (v) => { sim.drivePower = v; saveIn('drivePower', v); }, 'in-drivePower');
    buttons(w, [['▶ מכה בעוצמה שנבחרה', fireNow, 'fire']]);
  }
  const rust = mk('p', 'muted mono mnum', w, 'mRust');
  mk('p', 'hint', w).textContent = 'צד A (Rust) לא השתנה: הוא ממשיך להראות את המשחק של היום, עם המד וערכת הצבעים שלו. רק צד B עבר לאפקטים הנפרדים והצבעים של הסצנה.';
  buttons(w, [['איפוס המדדים והמכות', () => { const was = sim.auto; resetSim(); restoreInputs(); sim.auto = was; sim.nextAuto = sim.t; }, 'mReset']]);
  box.append(w);
  fightEls = { w, fill, stat, next, rust, powSl };
}
const names = (idx) => idx.map((i) => EFFECTS[i].name);
function fightUI() {
  const e = fightEls, f = sim?.fight;
  if (!e || !f || !e.w.isConnected) return;
  for (const dr of [e.fill]) {
    const d = dr.d, man = d.manual(), live = d.live();
    [...dr.modes.children].forEach((b, i) => b.classList.toggle('on', i === 0 ? man : !man));
    dr.sl.parentElement.classList.toggle('dim', !man); dr.bar.classList.toggle('drag', man);
    dr.fill.style.width = `${(live * 100).toFixed(1)}%`;
    if (document.activeElement !== dr.sl) { dr.sl.value = d.val(); dr.sl.parentElement.querySelector('output').textContent = String(d.val()); }
  }
  if (e.powSl && document.activeElement !== e.powSl) { e.powSl.value = sim.drivePower; e.powSl.parentElement.querySelector('output').textContent = String(sim.drivePower); }
  const fires = f.plan(sim.drivePower, false), on = f.rows.filter((r) => r.on).length;
  if (e.stat) e.stat.replaceChildren(...[`מילוי הריקוד \u2066${f.full.toFixed(2)}\u2069`, `אפקטים דולקים \u2066${on}/${f.rows.length}\u2069`].map((t) => { const d = document.createElement('div'); d.textContent = t; return d; }));
  if (e.next) e.next.textContent = `מכה בעוצמה \u2066${sim.drivePower}\u2069 עכשיו תפעיל: ${fires.length ? names(fires).join(' · ') : on ? 'אף אפקט (מחוץ לטווחים, או שזה לא התור שלהם)' : 'אף אפקט (כולם כבויים)'}`;
  for (const r of fxRows) { r.el.classList.toggle('fires', fires.includes(r.i)); }
  const r = current?.meterStatus();
  e.rust.textContent = r ? `Rust (המשחק, מהמכות) פס מלא ${r.background.toFixed(3)} · שלב ${r.tier}` : 'Rust: אין (wasm לא נטען)';
}
/** The punch itself in the מכה tab (Yarden 6.12): a card per punch layer (punchlayers.js), above the effects table. The controls ARE the flash / rise
 *  files' params (swlab:p:flash / swlab:p:rise, the keys the punch reads through paramsOf): nothing is copied, so a change here shows in every other tab and on the phone. */
function punchLayers(box) {
  mk('h5', 'subhead span', box).textContent = 'המכה עצמה';
  mk('p', 'hint span', box).textContent = 'כל שכבה של המכה בכרטיס: ההבזק, ההדהודים, העלייה, הצבע החזק, הניצוצות והפס הנופל. מדליקים ומכבים בכפתור שבראש הכרטיס, פותחים לכוונון. הערכים נשמרים כמו תמיד (הבזק והדהוד, עמוד עלייה). המכה מצוירת על פס חשוך, בלי הריקוד.';
  const v2note = mk('p', 'hint span v2note', box, 'v2layersNote'); v2note.textContent = 'Punch v2 דולק (ברירת המחדל): ההבזק, ההדהודים, העמוד והפס הנופל שבכרטיסים האלה שייכים למכה הישנה ולא משפיעים. את המכה החדשה מכוונים בלשונית "Punch v2" (למעלה), ואת הישנה מחזירים בכיבוי המתג שם.';
  layerHooks.push(() => { v2note.hidden = !(paramsOf('punch').v2 >= 1); });
  const modOf = (fx) => protos[fx]?.mod;
  const P = () => ({ flash: paramsOf('flash'), rise: paramsOf('rise'), ring: paramsOf('ring') });
  const sceneHex = () => toHex(riseColour(scene));
  for (const L of LAYERS) {
    const defs = layerDefs(L, modOf); if (!defs.length) continue;
    if (L.id === 'rise') shapeControl(box);
    const acc = { get: (fx) => paramsOf(fx), put: (fx, k, v) => { for (const w of layerWrites(L, k)) putParam(w, k, v); }, say: (m) => say(m) };   // the strong colour is written to both files
    let mism = null, mismTxt = null;
    const c = card({
      id: `pl-${L.id}`, onId: `plon-${L.id}`, idPrefix: `pls-${L.id}-`, cls: 'plrow', title: L.name, items: defs.map((d) => ({ fx: L.fx, d })), acc, open: fxOpen, onChange: cardsChanged,
      summary: () => summaryOf(L, P(), sceneHex()),
      extraTop: (body) => {
        if (L.note) mk('p', 'hint plnote', body).textContent = L.note;
        mk('p', 'hint', body).textContent = L.help;
        if (L.mirror) {
          mism = mk('div', 'plmism', body); mismTxt = mk('span', null, mism);
          buttons(mism, [['יישר את ההבזק לערכי העלייה', () => { const r = paramsOf('rise'); for (const k of STRONG_KEYS) putParam('flash', k, r[k]); buildParams(); }, `plsync-${L.id}`]]);
        }
      },
      extraBottom: (body) => { const tr = buttons(body, [['▶ נסה (מכה בעוצמה שנבחרה)', L.id === 'ring' ? () => { if (!(paramsOf('ring').ringOn > 0)) say('הטבעת כבויה: מדליקים אותה בבורר "צורת העלייה" או במתג של הכרטיס'); fireNow(); } : fireNow, `pltry-${L.id}`]]); tr.classList.add('fxtry'); },
    });
    if (L.mirror) layerHooks.push(() => { const pv = P(), diff = STRONG_KEYS.filter((k) => pv.flash[k] !== pv.rise[k]); mism.hidden = !diff.length; mismTxt.textContent = `בהגדרות ההבזק הערכים שונים (${diff.join(', ')}). השורה הזאת מראה את ערכי העלייה.`; });
    box.append(c.el); allCards.push(c);
  }
  layerHooks.forEach((f) => f());
}
/** "צורת העלייה": עמוד / טבעת / שניהם, one tap switches the rise column and the white ring together (A/B). Sits above the rise layers (מכה tab) and in the FIGHT view. */
function shapeControl(box) {
  const w = mk('div', 'pcard plain span shapebox', box, 'shapeBox');
  mk('h5', 'subhead', w).textContent = 'צורת העלייה';
  mk('p', 'hint', w).textContent = 'מה עולה אחרי מכה: עמוד אור, טבעת לבנה שעוצרת את העין בלי למלא, או שניהם יחד. מחליף את שתי השכבות בלחיצה אחת כדי להשוות. ברירת המחדל: עמוד.';
  const seg = mk('div', 'segc', w, 'shapeSeg'); seg.setAttribute('role', 'radiogroup'); seg.setAttribute('aria-label', 'צורת העלייה');
  const bs = SHAPES.map((sh) => { const b = mk('button', 'segb', seg, `shape-${sh.id}`); b.type = 'button'; b.textContent = sh.name; b.setAttribute('role', 'radio'); b.onclick = () => { for (const [fx, k, v] of shapeWrites(sh)) putParam(fx, k, v); say(`צורת העלייה: ${sh.name}`); cardsChanged(); }; return [sh, b]; });
  layerHooks.push(() => { const cur = shapeOf(P_shape()); for (const [sh, b] of bs) { b.classList.toggle('on', sh === cur); b.setAttribute('aria-checked', String(sh === cur)); } });
}
const P_shape = () => ({ rise: paramsOf('rise'), ring: paramsOf('ring') });
/** The effects table (in the מכה tab's params): a card per effect; opens to its gates, brightness and colours. */
function fxTable(box) {
  const defs = protos.fight.mod.params, by = Object.fromEntries(defs.map((d) => [d.key, d])), get = () => paramsOf('fight');
  fxRows = [];
  mk('h5', 'subhead span', box).textContent = 'האפקטים הנוספים';
  mk('p', 'hint span', box).textContent = 'כרטיס לכל אפקט, הכול כבוי בהתחלה: מדליקים אחד אחד וקובעים איפה הוא נכנס. מכה מפעילה כל אפקט דולק שעוצמתה ומילוי הריקוד שלה בתוך הטווחים (הגבולות כלולים), וכל N-ית כפי שנקבע בכרטיס. אין סבב נסתר אחר.';
  const mx = mk('div', 'pcard plain span', box); mx.append(row(itemOf('fight', by.maxExtra), paramAcc, cardsChanged, 'in-').el);
  const accF = { get: (fx) => paramsOf(fx), put: putParam };
  EFFECTS.forEach((e, i) => {
    const k = (f) => `x_${e.key}_${f}`, short = (d) => d.label.slice(e.name.length + 2), pre = `x_${e.key}_`;
    const items = defs.filter((d) => d.table && d.key.startsWith(pre)).map((d) => ({ fx: 'fight', d: d.type === 'color' ? { ...d, onPick: () => ({ [k('colMode')]: 2 }) } : d, label: short(d) }));   // picking a colour = "hand-picked"
    const c = card({
      id: `fx-${e.key}`, onId: `fxon-${e.key}`, idOf: (it) => `fxs-${e.key}-${it.d.key.slice(pre.length)}`, cls: 'fxrow', title: e.name, tech: e.en, items, acc: accF, open: fxOpen, onChange: cardsChanged,
      summary: () => {
        const p = get(), range = (a, b, lo, hi, fmt) => (p[k(a)] <= lo && p[k(b)] >= hi ? null : `⁦${fmt(p[k(a)])}–${fmt(p[k(b)])}⁩`), pc = (v) => `${Math.round(v * 100)}%`;
        const parts = [range('pFrom', 'pTo', 0, 100, String) && `עוצמה ${range('pFrom', 'pTo', 0, 100, String)}`, range('fFrom', 'fTo', 0, 1, pc) && `מילוי ${range('fFrom', 'fTo', 0, 1, pc)}`,
          p[k('every')] > 1 && `כל ⁦${p[k('every')]}⁩`, p[k('gain')] !== 1 && `בהירות ⁦${p[k('gain')]}⁩`, COL_MODES[p[k('colMode')]]].filter(Boolean);
        return { text: parts.join(' · '), chips: colsOf(fxRowsOf(p).find((r) => r.key === e.key), scene).map((x, j) => x ?? e.cols[j].def) };
      },
      extraTop: (body) => { mk('p', 'hint', body).textContent = e.help; },
      extraBottom: (body) => {
        buttons(body, [['חזרה לצבעי המשחק של האפקט', () => { putParam('fight', k('colMode'), 1); e.cols.forEach((col, j) => putParam('fight', k(`C${j + 1}`), col.def)); cardsChanged(); }]]);
        const tr = buttons(body, [['▶ נסה (מפעיל עכשיו, בלי קשר לטווחים)', () => { const a = sim.fight.fire(e.key, scene); if (a) { sim.paused = false; sim.accents.push({ id: ++sim.accId, t: sim.t, power: sim.drivePower, ...a }); if (sim.accents.length > 16) sim.accents.shift(); } }, `fxtry-${e.key}`]]);
        tr.classList.add('fxtry');
      },
    });
    box.append(c.el); allCards.push(c); fxRows.push({ el: c.el, i });
  });
}
const cardsChanged = () => { for (const c of allCards) c.refresh(); layerHooks.forEach((f) => f()); };

// ---------------------------------------------------------------- what the A (current) side reads from the engine, per stage
function aSideInfo(box) {
  const keys = CFG_BY_STAGE[stage.cur || stage.id]; if (!keys) return;
  const d = document.createElement('details'); d.className = 'aside';
  const sm = document.createElement('summary'); sm.textContent = 'צד A (המשחק): מה הוא קורא מהמנוע'; d.append(sm);
  const note = document.createElement('p'); note.className = 'hint'; note.textContent = 'לצד A אין פרמטרים במעבדה: הוא מצייר כמו המשחק עם הערכים האלה (נקראים מהמנוע החי, אחרת מ-picks.json). משנים אותם בלשונית Controls של הסימולטור.'; d.append(note);
  for (const k of keys) {
    const info = CFG_INFO[k]; if (!info) continue;
    const r = document.createElement('div'); r.className = 'arow';
    const t = document.createElement('span'); t.className = 'ptitle'; t.append(info.he, ' '); const tech = document.createElement('small'); tech.className = 'tech'; tech.textContent = `(${k})`; t.append(tech);
    const v = document.createElement('output'); v.textContent = cfg[k] == null ? '—' : info.fmt(cfg[k]);
    const h = document.createElement('p'); h.className = 'hint'; h.textContent = info.help;
    r.append(t, v, h); d.append(r);
  }
  box.append(d);
}

// ---------------------------------------------------------------- scenes: what a scene holds, read from presets/*.rs and fight_fx.rs (info.js)
const toHex = (c) => `#${c.map((v) => Math.round(Math.min(1, Math.max(0, v)) * 255).toString(16).padStart(2, '0')).join('')}`;
const fromHex = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16) / 255);
const SCENE_ORIG = Object.fromEntries(Object.entries(SCENES).map(([k, v]) => [k, v.shout]));
/** Per-scene colour overrides (shout, rise) kept in localStorage; they change the B (proto) side only: A draws the Rust preset. */
function applySceneOverrides() {
  const ov = store.get('swlab:sceneov') || {};
  for (const id of Object.keys(SCENES)) { SCENES[id].shout = /^#[0-9a-f]{6}$/i.test(ov[id]?.shout ?? '') ? fromHex(ov[id].shout) : SCENE_ORIG[id]; SCENES[id].rise = /^#[0-9a-f]{6}$/i.test(ov[id]?.rise ?? '') ? fromHex(ov[id].rise) : undefined; }
}
function swatchRow(parent, c, name, help, sub) {
  const r = document.createElement('div'); r.className = 'srow';
  const sw = document.createElement('span'); sw.className = 'sw2'; sw.style.background = c;
  const t = document.createElement('span'); t.className = 'ptitle'; t.append(name, ' '); const hx = document.createElement('small'); hx.className = 'tech'; hx.textContent = sub ?? c; t.append(hx);
  r.append(sw, t); if (help) { const h = document.createElement('p'); h.className = 'hint'; h.textContent = help; r.append(h); }
  parent.append(r); return r;
}
function sceneInfo(box) {
  const info = SCENE_INFO[scene], sc = SCENES[scene]; if (!info || !sc) return;
  const d = document.createElement('details'); d.className = 'scenebox'; d.open = store.get('swlab:sceneOpen') !== false;
  d.ontoggle = () => store.set('swlab:sceneOpen', d.open);
  const sm = document.createElement('summary'); sm.textContent = `מה יש בסצנה: ${sc.label}`; d.append(sm);
  const p0 = document.createElement('p'); p0.className = 'hint'; p0.textContent = `${info.he} סצנה = ערכת צבעים ואפקטים; במשחק היא נבחרת בתחילת כל שלב, וכאן מקבעים אחת. הצבעים כאן הם מה שמצד B משתמש בו.`; d.append(p0);
  const ov = store.get('swlab:sceneov') || {}, mine = ov[scene] || {};
  const colour = (title, cur, help, key) => {
    const r = swatchRow(d, toHex(cur), title, help);
    const inp = document.createElement('input'); inp.type = 'color'; inp.value = toHex(cur); inp.title = 'שנה (צד B בלבד)';
    const rs = document.createElement('button'); rs.type = 'button'; rs.textContent = 'איפוס'; rs.hidden = !mine[key];
    inp.onchange = () => { const o = store.get('swlab:sceneov') || {}; o[scene] = { ...(o[scene] || {}), [key]: inp.value }; store.set('swlab:sceneov', o); applySceneOverrides(); for (const k of Object.keys(states)) if (k.startsWith('fight')) states[k] = {}; buildInputs(); };
    rs.onclick = () => { const o = store.get('swlab:sceneov') || {}; if (o[scene]) { delete o[scene][key]; store.set('swlab:sceneov', o); } applySceneOverrides(); buildInputs(); };
    r.querySelector('.ptitle').after(inp, rs);
  };
  colour('צבע צעקה (SHOUT)', sc.shout, 'צבע המיכל/הבר בשלב SHOUT. אפשר לשנות כאן (צד B בלבד, נשמר).', 'shout');
  colour('צבע עלייה וריקוד (FIGHT)', riseColour(scene), sc.accent == null ? 'ענבר קבוע [1, .55, .08]: הסצנה הקלאסית בלי גוון משלה. הצבע של עמוד האור העולה אחרי מכה, ושל הריקוד כשאין לו צבע אחר. אפשר לשנות (צד B בלבד).' : `הגוון הראשון של הסצנה (${sc.accent}°, רוויה 85%, בהירות מלאה): הצבע של עמוד האור העולה אחרי מכה ושל הריקוד. אפשר לשנות (צד B בלבד).`, 'rise');
  if (info.accents.length) {
    const g = document.createElement('div'); g.className = 'srow';
    const t = document.createElement('span'); t.className = 'ptitle'; t.textContent = 'גוונים של הסצנה'; g.append(t);
    const sws = document.createElement('div'); sws.className = 'swstrip';
    for (const h of info.accents) { const b = document.createElement('span'); b.className = 'sw3'; b.style.background = toHex(hsv(h, 0.85, 1)); b.title = `${h}°`; const l = document.createElement('small'); l.textContent = `${h}°`; b.append(l); sws.append(b); }
    const h = document.createElement('p'); h.className = 'hint'; h.textContent = 'הגוונים (hsv) שהסצנה מסובבת ביניהם באפקטי המכה של הגלריה ובשאר המצבים; הראשון הוא צבע העלייה.'; g.append(sws, h); d.append(g);
  }
  if (info.palette) {
    const g = document.createElement('div'); g.className = 'srow';
    const t = document.createElement('span'); t.className = 'ptitle'; t.textContent = `פלטת האווירה: ${info.paletteName}`; g.append(t);
    const bar = document.createElement('div'); bar.className = 'palbar'; bar.style.background = `linear-gradient(to right, ${info.palette.join(', ')})`; g.append(bar);
    const h = document.createElement('p'); h.className = 'hint'; h.textContent = `מדרג ${info.palette.length} צבעים מחשוך עד בהיר שבו הסצנה מציירת את המיכל ואת האווירה (${info.palette.join(' ')}).`; g.append(h); d.append(g);
  }
  const sp = document.createElement('div'); sp.className = 'srow';
  const st = document.createElement('span'); st.className = 'ptitle'; st.textContent = 'מהירויות (זהות בכל הסצנות)'; sp.append(st);
  const ul = document.createElement('ul'); ul.className = 'moreinfo';
  for (const x of ['הבזק מכה: 0.13 שניות על כל הפס (punch_flash_ms)', 'עלייה: 0.30 שניות במכה חלשה עד 0.16 במכה חזקה מאוד; הירידה באותו זמן', 'גובה העלייה: 15% מהפס במכה חלשה עד 95% בחזקה מאוד', `פס התזמון יורד מהראש ל-LED 0 ב-${cfg.timing_fall_sec ?? 1} שניות (timing_fall_sec)`, 'עמודה רחוקה מהשק מתחילה עד 80ms אחרי הפנימית']) { const li = document.createElement('li'); li.textContent = x; ul.append(li); }
  sp.append(ul); d.append(sp);
  const sh = document.createElement('details'); sh.className = 'shared';
  const ss = document.createElement('summary'); ss.textContent = 'צבעים משותפים לכל הסצנות'; sh.append(ss);
  for (const c of SHARED_COLOURS) swatchRow(sh, c.c, c.name, c.help);
  d.append(sh);
  if (info.effects) {
    const ef = document.createElement('details'); ef.className = 'shared';
    const es = document.createElement('summary'); es.textContent = 'אפקטי המכה של הסצנה (גלריה)'; ef.append(es);
    const n = document.createElement('p'); n.className = 'hint'; n.textContent = 'במשחק כל מכה היא הבזק + עלייה + ירידה. האפקטים האלה רק בגלריית האפקטים: קלה (ג׳אב), בינונית (הוק), חזקה, וצעקה.'; ef.append(n);
    for (const [k, he] of [['jab', 'קלה'], ['hook', 'בינונית'], ['heavy', 'חזקה']]) { const li = document.createElement('p'); li.className = 'hint'; li.textContent = `${he}: ${info.effects[k].join(' · ')}`; ef.append(li); }
    const li = document.createElement('p'); li.className = 'hint'; li.textContent = `צעקה: ${info.effects.shout}`; ef.append(li);
    d.append(ef);
  }
  box.append(d);
}

function buildInputs() {
  const box = $('inputs'); box.textContent = ''; $('extras').textContent = ''; const o = ins(); // `extras`: the wide panels (player, scene) under the strips
  if (stage.scene) { select(box, 'סצנה', Object.entries(SCENES).map(([k, v]) => [k, v.label]), scene, (v) => { scene = v; store.set('swlab:scene', v); resetSim(); buildInputs(); }); }
  if (stage.song) {
    select(box, 'שיר (גריד ביט)', [['', '— ללא —'], ...Object.keys(grids).map((f) => [f, f.replace(/\.mp3$/, '')])], songFile || '', (v) => { songFile = v || null; store.set('swlab:song', songFile); sim.beatT0 = sim.t; au.pause(); audioDriven = false; loadSong(); buildInputs(); });
    songPlayer($('extras'));
  } else playerUI = null;
  if (stage.scene) sceneInfo($('extras'));
  $('cta').textContent = '';
  if (stage.kind === 'standby') { const list = [['התחל נשימה מחדש', () => { sim.elapsed0 = sim.t; }, 'restart']]; buttons(box, list); ctaAll(list); }
  if (stage.kind === 'shout') {
    slider(box, { label: 'מילוי הבר', min: 0, max: 1, step: 0.01, def: 0, value: o.energy ?? 0 }, (v) => { sim.manual = true; sim.energy = v; sim.fullAt = null; saveIn('energy', v); }, 'in-energy');
    const g = gameOf();
    // SHOUT difficulty readout: the game's closed form (js/scoring.js shoutFillSecs = brain scoring.rs shout_fill_secs, the
    // dashboard's "SHOUT difficulty"), at the engine's cfg with this phone's top-segment knobs
    const diff = document.createElement('div'); diff.className = 'muted'; diff.id = 'shout-difficulty';
    const showDiff = () => {
      const c = { ...cfg, ...gameOf() }, f = (m) => { const v = shoutFillSecs(c, m); return v == null ? '—' : v.toFixed(1); };
      diff.textContent = `קושי: ≈ ${f(1)} ש׳ של צעקה רגילה רצופה עד בר מלא (${f(Math.max(c.shout_strong_max_mult ?? 2, 1))} ש׳ בצעקה הכי חזקה)`;
    };
    slider(box, { label: 'משחקיות: הקטע העליון של הבר מתחיל ב- (energy_top_from)', min: 0.5, max: 1, step: 0.01, def: 0.9, value: g.energy_top_from }, (v) => { saveGame('energy_top_from', v); showDiff(); });
    slider(box, { label: 'משחקיות: כמה פעמים יותר צעקה בקטע העליון (energy_top_cost, 1 = כמו השאר)', min: 1, max: 10, step: 0.1, def: 3, value: g.energy_top_cost }, (v) => { saveGame('energy_top_cost', v); showDiff(); });
    box.append(diff); showDiff();
    slider(box, { label: 'עוצמת קול (meter)', min: 0, max: 1, step: 0.01, def: 0, value: o.level ?? 0 }, (v) => { sim.level = v; saveIn('level', v); });
    slider(box, { label: 'החזקת חוזק צעקה: מכפיל (shout multiplier, 1 = לא מוחזק)', min: 1, max: Math.max(2, cfg.shout_strong_max_mult ?? 2), step: 0.05, def: 1, value: sim.multHold ? sim.mult : 1,
      help: 'המכפיל שהמשחק מכפיל בו את התקדמות הבר: 1 = צעקה רגילה, הקצה הימני = הצעקה הכי חזקה. מנהל את הקצה הלבן העף. מעל 1 הוא נשאר מוחזק גם בלי צעקה, כדי לראות את הגובה; כפתורי הצעקה למטה משחררים אותו וצועקים במכפיל שלהם (1 או 2).' }, (v) => { sim.mult = v; sim.multHold = v > 1; saveIn('mult', v); }, 'in-mult');
    const shouts = [
      ['צעקה 1 ש׳', () => shout(1, 1), 'shout1'], ['צעקה 3 ש׳', () => shout(3, 1), 'shout3'], ['צעקה בינונית', () => shout(3, 1.5), 'shoutMid'], ['צעקה חזקה עד הסוף', () => shout(30, 2), 'shoutMax'], ['איפוס', () => { sim.energy = 0; sim.shoutUntil = -1; sim.fullAt = null; sim.manual = false; saveIn('energy', 0); }, 'shoutReset'],
    ];
    buttons(box, shouts); ctaAll(shouts);
  }
  fightEls = null;
  if (stage.meter) fightBox(box);
  if (stage.kind === 'punch') punchInputs(box);
  if (stage.kind === 'cooldown') cooldownBox(box, o);
}
// ---------------------------------------------------------------- manual drivers (Yarden 6.12: park the input, see the effect, no synthetic auto inputs by default)
// Punch stages: a power slider + a fire button (one punch of exactly that power), and a time scrubber over the sequence the punch starts
// (flash, rise, explosion): sliding replays the sequence from the punch to that moment and parks there (the A side too: it is re-run
// with the same frames), Play lets it run on. The auto-punch and the quick buttons stay below for the old ways of driving.
function fireNow() { sim.paused = false; punch(sim.drivePower); }
/** Replay the last punch's sequence up to `pos` seconds after it, then park there (both sides run the same frames). */
function seekTo(pos) {
  const keep = { drivePower: sim.drivePower };
  resetSim(); restoreInputs(); Object.assign(sim, keep); sim.auto = false;   // the saved inputs (meter level, ...) come back; the auto-punch does not run in a replay
  punch(sim.drivePower);
  for (let i = 0, n = Math.round(pos * FPS); i < n; i++) frame(1 / FPS, false);
  sim.paused = true;
}
const seqSec = () => protos[stage.id]?.mod.meta?.seqSec ?? 2;
function driveBox(wrap) {
  const h = document.createElement('h5'); h.className = 'subhead'; h.textContent = 'שליטה ידנית'; wrap.append(h);
  const fireBtn = buttons(wrap, [['', fireNow, 'fire']]);
  const paint = () => { const v = sim.drivePower; fireBtn.firstChild.textContent = `▶ מכה בעוצמה ${v} (${punchTag(v)})`; };
  slider(wrap, { label: 'עוצמת המכה (power)', min: 0, max: 100, step: 1, def: 80, value: sim.drivePower, help: 'העוצמה שהכפתור "מכה" נותן, 0–100. אפשר לשנות ולהכות שוב; הכפתורים המהירים למטה נותנים עוצמות קבועות.' }, (v) => { sim.drivePower = v; saveIn('drivePower', v); paint(); }, 'in-power');
  paint();
  const ctl = buttons(wrap, [['⏸ עצור', () => { sim.paused = !sim.paused; paintSeek(); }, 'seekPause'], ['↺ מהתחלה', () => { seekTo(0); seekEl.value = 0; paintSeek(); }, 'seekStart']]);
  const seekEl = slider(wrap, { label: 'זמן מאז המכה (שניות)', min: 0, max: seqSec(), step: 0.01, def: 0, value: 0, help: 'גוררים כדי לעבור על ההבזק / העלייה / הפיצוץ פריים אחרי פריים: הזמן עוצר במקום שבו עוזבים. "הפעל" ממשיך לרוץ. מכה חדשה מתחילה מחדש.' }, (v) => { seekTo(v); paintSeek(); }, 'in-seek');
  const out = seekEl.parentElement.querySelector('output');
  function paintSeek() { ctl.firstChild.textContent = sim.paused ? '▶ הפעל' : '⏸ עצור'; ctl.firstChild.classList.toggle('on', sim.paused); }
  paintSeek();
  seekTick = () => {
    if (!seekEl.isConnected) { seekTick = null; return; }
    const last = sim.punches[sim.punches.length - 1], a = last ? Math.max(0, sim.t - last.t) : 0;
    paintSeek();
    if (document.activeElement !== seekEl) { seekEl.value = Math.min(a, seqSec()); out.textContent = a.toFixed(2); }
  };
}
let seekTick = null;
/** COOLDOWN: the progress slider is the clock (parked), Play runs it, x1 / x5 set its speed, restart plays it from the start with the ease-in. */
function cooldownBox(box, o) {
  const c = sim.cool, dur = () => Math.max(1, cfg.cooldown_duration_sec ?? 30);
  const play = () => { if (c.p >= 1) { c.p = 0; c.el = 0; } c.playing = !c.playing; paint(); }, restart = () => { c.p = 0; c.el = 0; c.playing = true; paint(); };
  const playH = cta('', play, 'coolPlay'); cta('↺ מההתחלה', restart, 'coolRestart');
  const row = buttons(box, [
    ['', play, 'coolPlay'],
    ['↺ מההתחלה', restart, 'coolRestart'],
    ['×1', () => { c.speed = 1; paint(); }], ['×5', () => { c.speed = 5; paint(); }],
  ]);
  const paint = () => { row.children[0].textContent = playH.textContent = c.playing ? '⏸ עצור' : '▶ הפעל'; playH.classList.toggle('on', c.playing); row.children[2].classList.toggle('on', c.speed === 1); row.children[3].classList.toggle('on', c.speed === 5); };
  paint();
  slider(box, { label: 'התקדמות בקולדאון (progress)', min: 0, max: 1, step: 0.01, def: 0, value: c.p, help: 'איפה אנחנו בקולדאון: 0 = הרגע התחיל והפס מלא, 1 = נגמר. הזמן עומד במקום שבו עוזבים; "הפעל" מריץ אותו (cooldown_duration_sec במשחק: 30 שניות).' }, (v) => { c.p = v; if (!c.playing) c.el = 99; saveIn('progress', v); paint(); }, 'in-progress');
  const t = document.createElement('p'); t.className = 'hint'; t.textContent = `אורך הקולדאון במנוע: ${dur()} שניות (cooldown_duration_sec). הכניסה ההדרגתית מתנגנת רק בהפעלה מההתחלה.`; box.append(t);
}
function shout(sec, mult) {
  sim.manual = false; sim.fullAt = null; sim.mult = mult; sim.multHold = false; sim.shoutUntil = sim.t + sec; saveIn('mult', 1);
  const m = $('in-mult'); if (m) { m.value = 1; m.parentElement.querySelector('output').textContent = '1'; }
}

const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
// ---------------------------------------------------------------- timing tab: every effect's range on one bar-fill axis
// meta.timeline rows: { label, from, to, peak?, on?, point? } name param keys; dragging a handle writes the same stored
// params the sliders use (so the effect tabs show the new values), snapping to other handles so one effect can end where
// another starts. The strip under the rows is the bar fill, with the current fill as a moving cursor.
let tlCursor = null;
// meta.axis (Yarden 6.12: the timing tab of every stage): { max, ticks, fmt, at(sim, inp), help }. The default is the SHOUT bar fill, 0..1 in %.
// Punch effects use power 0..100, the flash uses seconds since the punch, COOLDOWN seconds since it began. Param values are in axis units.
const AXIS0 = { max: 1, ticks: [0, 0.25, 0.5, 0.75, 1], fmt: (v) => `${Math.round(v * 100)}%`, label: 'מלאות הבר', at: (s) => s.energy };
/** meta.axes (FIGHT / whole punch: effect rows on power or dance fill): the one picked in the timing tab (kept per effect). */
const curAxis = (name) => { const ax = protos[name]?.mod.meta?.axes; if (!ax) return null; const id = store.get(`swlab:ax:${name}`); return ax.find((a) => a.id === id) || ax[0]; };
const axisOf = (name) => {   // meta.axis: an object (above), or the older form: a string label (+ meta.axisValue(sim)) on the 0..1 axis
  const m = protos[name]?.mod.meta, a = curAxis(name) || m?.axis;
  return typeof a === 'string' ? { ...AXIS0, label: a, at: (s) => m.axisValue?.(s) ?? s.energy } : { ...AXIS0, ...(a || {}) };
};
const tlName = () => stage.tl || stage.id;   // the file whose timing rows / axes the tab's timing sub-tab shows (tabs.js)
const axisAt = (inp) => axisOf(tlName()).at(sim, inp) ?? 0;
function timeline(box, name, defs) {
  const rows = curAxis(name)?.rows || protos[name].mod.meta.timeline, AX = axisOf(name), AMAX = AX.max, F = AX.fmt;
  // a row may belong to another effect's params (r.of: the whole-punch tab shows the FIGHT tab's effect rows)
  const defsOf = (n) => Object.fromEntries((protos[n]?.mod.params || []).map((d) => [d.key, d]));
  const owner = (r) => r.of || name, def = (r, key) => defsOf(owner(r))[key];
  const P = (r) => paramsOf(owner(r));
  const set = (r, k, v) => { const s = store.get(`swlab:p:${owner(r)}`) || {}; s[k] = v; store.set(`swlab:p:${owner(r)}`, s); };
  const wrap = document.createElement('div'); wrap.className = 'tl'; box.append(wrap);
  if (protos[name].mod.meta.axes) {   // which axis the effect rows are drawn on
    const ab = document.createElement('div'); ab.className = 'ptabs tl-axes'; wrap.append(ab);
    for (const a of protos[name].mod.meta.axes) { const b = document.createElement('button'); b.textContent = a.label; b.id = `tlax-${a.id}`; b.classList.toggle('on', a === curAxis(name)); b.onclick = () => { store.set(`swlab:ax:${name}`, a.id); buildParams(); }; ab.append(b); }
  }
  const help = document.createElement('p'); help.className = 'muted'; help.textContent = `קו לבן = התחלה וסוף (תופסים מלמעלה). עיגול ● = שיא (תופסים מלמטה). ידית נצמדת לקצה של אפקט אחר כשהיא קרובה. שורה כתומה = פועלת עכשיו. הפס התחתון: ${AX.label}.${AX.help ? ` ${AX.help}` : ''}`;
  wrap.append(help);
  const guide = document.createElement('div'); guide.className = 'tl-guide'; guide.hidden = true;
  const area = document.createElement('div'); area.className = 'tl-area'; wrap.append(area); area.append(guide);
  const handles = [];
  const draw = () => {
    for (const r of rows) {
      const p = P(r), on = r.on ? p[r.on] > 0 : true, a = r.point ? AMAX : r.from ? p[r.from] : 0, b = r.point || !r.to ? AMAX : p[r.to];
      r.el.classList.toggle('off', !on);
      r.bar.style.left = `${(a / AMAX) * 100}%`; r.bar.style.width = `${(Math.max(0, b - a) / AMAX) * 100}%`; r.bar.style.transform = a / AMAX > 0.98 ? 'translateX(-6px)' : '';
      r.val.textContent = r.point ? (AX.pointText || 'בבר מלא') : `${F(a)}–${F(b)}${r.peak ? ` · שיא ${F(p[r.peak])}` : ''}`;
      for (const h of r.hs) h.el.style.left = `${(p[h.key] / AMAX) * 100}%`;
    }
  };
  for (const r of rows) {
    const row = document.createElement('div'); row.className = 'tl-row';
    const lab = document.createElement('div'); lab.className = 'tl-label'; lab.textContent = r.label;
    const val = document.createElement('span'); val.className = 'tl-val mono'; lab.append(val);
    const track = document.createElement('div'); track.className = 'tl-track';
    const bar = document.createElement('div'); bar.className = 'tl-bar'; bar.style.background = r.color || 'var(--acc)'; track.append(bar);
    row.append(lab, track); area.append(row);
    Object.assign(r, { el: row, bar, val, hs: [] });
    if (r.point) continue;
    for (const [key, kind] of [...(r.from ? [[r.from, 'from']] : []), ...(r.to ? [[r.to, 'to']] : []), ...(r.peak ? [[r.peak, 'peak']] : [])]) {
      const h = document.createElement('div'); h.className = `tl-h ${kind}`; track.append(h);
      const hd = { key, kind, el: h, row: r }; r.hs.push(hd); handles.push(hd);
      h.addEventListener('pointerdown', (e) => {
        e.preventDefault(); h.setPointerCapture(e.pointerId);
        const move = (ev) => {
          const rect = track.getBoundingClientRect(), d = def(r, key);
          let v = clamp(((ev.clientX - rect.left) / rect.width) * AMAX, d.min, d.max);
          // snap to other rows' handles within 1.5 % of the bar
          let snap = null;
          for (const o of handles) if (o.row !== r) { const ov = P(o.row)[o.key]; if (Math.abs(ov - v) < 0.015 * AMAX) { v = ov; snap = ov; } }
          if (snap == null) v = Math.round(v / d.step) * d.step;
          const p = P(r);
          if (kind === 'from') v = Math.min(v, p[r.peak] ?? AMAX, p[r.to] ?? AMAX);
          if (kind === 'to') v = Math.max(v, p[r.peak] ?? 0, p[r.from] ?? 0);
          if (kind === 'peak') v = clamp(v, p[r.from] ?? 0, p[r.to] ?? AMAX);
          set(r, key, +v.toFixed(AMAX > 5 ? 2 : 3));
          guide.hidden = false; guide.style.left = `calc((100% - var(--tl-lab)) * ${v / AMAX})`; guide.classList.toggle('snap', snap != null);
          draw();
        };
        const up = () => { h.removeEventListener('pointermove', move); h.removeEventListener('pointerup', up); h.removeEventListener('pointercancel', up); guide.hidden = true; };
        h.addEventListener('pointermove', move); h.addEventListener('pointerup', up); h.addEventListener('pointercancel', up);
      });
    }
  }
  // the bar fill under the rows
  const row = document.createElement('div'); row.className = 'tl-row';
  const lab = document.createElement('div'); lab.className = 'tl-label'; lab.textContent = AX.label;
  const track = document.createElement('div'); track.className = 'tl-track tl-fill';
  const cur = document.createElement('div'); cur.className = 'tl-cur'; track.append(cur);
  for (const t of AX.ticks) { const m = document.createElement('span'); m.className = 'tl-tick'; m.style.left = `${(t / AMAX) * 100}%`; m.textContent = F(t); track.append(m); }
  row.append(lab, track); area.append(row);
  tlCursor = (x) => {
    if (!cur.isConnected) { tlCursor = null; return; }
    cur.style.left = `${(clamp(x, 0, AMAX) / AMAX) * 100}%`;
    // light up the rows whose effect runs at the current value
    for (const r of rows) { const p = P(r), a = r.point ? AMAX * 0.999 : r.from ? p[r.from] : 0, b = r.point || !r.to ? AMAX : p[r.to]; r.el.classList.toggle('live', (r.on ? p[r.on] > 0 : true) && x >= a && x <= b); }
  };
  draw();
}

/** The params a tab with SECTIONS shows, as [{ fx, d }] (what "ברירת מחדל" resets and "העתק ערכים" copies). */
function shownDefs() {
  const out = [], modParams = (fx) => protos[fx]?.mod.params || [];
  for (const sec of SECTIONS[stage.id] || []) for (const it of sec.items) {
    if (it.custom === 'punchLayers') for (const L of LAYERS) for (const d of layerDefs(L, (fx) => protos[fx]?.mod)) { out.push({ fx: L.fx, d }); if (L.mirror && L.keys?.includes(d.key)) out.push({ fx: L.mirror, d: modParams(L.mirror).find((q) => q.key === d.key) || d }); }
    else if (it.custom === 'fxTable') for (const d of modParams('fight').filter((q) => q.table)) out.push({ fx: 'fight', d });
    else for (const d of itemDefs(it, modParams(it.fx))) out.push({ fx: it.fx, d });
  }
  return out;
}
function buildParams() {
  const box = $('params'); box.textContent = ''; syncPad();
  const name = stage.id, sections = SECTIONS[name], tl = tlName(), tlMeta = protos[tl]?.mod.meta;
  const defs = sections ? [] : protos[name]?.mod.params || [], vals = sections ? {} : paramsOf(name);
  $('fxFile').title = sections ? (FILES_OF[name] || []).map((f) => `${f}.js`).join(' · ') || `effects/${name}.js` : `effects/${name}.js`;   // the files stay a tooltip, not the heading
  $('stageTitle').textContent = protos[name]?.mod.meta?.title || stage.label;
  stageNote(protos[name]?.mod.meta?.note || '');
  let bn = $('stageBtns'); if (!bn) { bn = document.createElement('p'); bn.id = 'stageBtns'; bn.className = 'muted'; $('stageNote').after(bn); }
  bn.textContent = protos[name]?.mod.meta?.buttons || ''; bn.hidden = !bn.textContent;
  $('resetParams').hidden = $('copyParams').hidden = !!stage.view;   // FIGHT יחד has nothing to reset or copy
  const groups = sections ? sections.map((x) => x.name) : [...new Set(defs.map((d) => d.group).filter(Boolean))];
  const hasTl = !!tlMeta?.timeline && !stage.view;
  let pick = store.get(`swlab:pg:${name}`) || (sections ? sections[0]?.name : protos[name]?.mod.meta?.defaultGroup) || 'הכול';
  if (pick !== 'הכול' && pick !== 'תזמון' && !groups.includes(pick)) pick = sections ? sections[0]?.name || 'הכול' : 'הכול';
  if (pick === 'תזמון' && !hasTl) pick = sections ? sections[0]?.name || 'הכול' : 'הכול';
  if (groups.length > 1) {
    const bar = document.createElement('div'); bar.className = 'ptabs';
    for (const g of ['הכול', ...(hasTl ? ['תזמון'] : []), ...groups]) {
      const b = document.createElement('button'); b.textContent = g; b.classList.toggle('on', g === pick);
      b.onclick = () => { store.set(`swlab:pg:${name}`, g); buildParams(); };
      bar.append(b);
    }
    box.append(bar); padObs.observe(bar);
  }
  if (pick === 'תזמון') { timeline(box, tl, defs); return; }
  allCards = []; layerHooks = [];
  const bar = mk('div', 'psearchbar', box), q = mk('input', 'psearch', bar, 'psearch'); q.type = 'search'; q.placeholder = 'חיפוש פרמטר (שם בעברית או מפתח)'; q.setAttribute('aria-label', 'חיפוש פרמטר'); q.value = searchQ.get(name) || '';
  const bo = mk('button', 'pbtn', bar); bo.type = 'button'; bo.textContent = 'פתח הכול'; bo.onclick = () => { for (const c of allCards) c.setOpen(true); };
  const bc = mk('button', 'pbtn', bar); bc.type = 'button'; bc.textContent = 'סגור הכול'; bc.onclick = () => { for (const c of allCards) c.setOpen(false); };
  const grid = () => mk('div', 'pcards', box);
  const addCards = (g, entries) => {
    const order = new Map();
    for (const e of entries) { if (!order.has(e.card)) order.set(e.card, []); order.get(e.card).push(e); }
    for (const [title, list] of order) {
      const c = card({ id: `pc-${name}-${allCards.length}`, title, items: list, acc: paramAcc, open: fxOpen, onChange: cardsChanged });
      g.append(c.el); allCards.push(c);
    }
  };
  if (stage.view) {
    const p = document.createElement('p'); p.className = 'hint viewnote';
    p.textContent = 'כאן רק רואים: הריקוד, המכה והאפקטים מורכבים כמו במשחק, עם כל מה שכוונן. לכוונון של המכה, הצבע החזק והאפקטים: לשונית "מכה". לכוונון של סגנון הריקוד, הגדילה והעמעום: לשונית "ריקוד".';
    box.append(p); bar.hidden = true;
    const sg = grid(); shapeControl(sg); layerHooks.forEach((f) => f());
  } else if (sections) {
    for (const sec of sections) {
      if (pick !== 'הכול' && sec.name !== pick) continue;
      if (pick === 'הכול') { const h = document.createElement('h4'); h.className = 'pgroup'; h.textContent = sec.name; box.append(h); }
      if (sec.note) mk('p', 'hint', box).textContent = sec.note;
      const g = grid(), entries = [], flush = () => { if (entries.length) addCards(g, entries.splice(0)); };
      for (const it of sec.items) {
        if (it.custom === 'punchLayers') { flush(); punchLayers(g); continue; }
        if (it.custom === 'fxTable') { flush(); fxTable(g); continue; }
        for (const d of itemDefs(it, protos[it.fx]?.mod.params || [])) entries.push({ fx: it.fx, d, card: it.card || d.group || stageTitle(), ...(it.detailed ? { show: detailedOn } : {}) });
      }
      flush();
    }
  } else {
    const g = grid(), entries = [];
    for (const d of defs) if ((pick === 'הכול' || d.group === pick) && !d.table) entries.push({ fx: name, d, card: d.group || stageTitle() });
    if (!defs.length) box.textContent = 'לאפקט הזה אין פרמטרים.';
    addCards(g, entries);
  }
  const nCards = allCards.filter((c) => !c.el.classList.contains('plain')).length;
  if (nCards <= 2) for (const c of allCards) c.setOpen(true);
  cardsChanged();
  q.oninput = () => { searchQ.set(name, q.value); filterCards(box, q.value); };
  filterCards(box, q.value);
  aSideInfo(box);
}
/** The tab's note: the first sentence, the rest behind an ⓘ (the note used to be 5-9 lines before the first card). */
function stageNote(text) {
  const n = $('stageNote'), i = text.search(/[.!?](\s|$)/), cut = i > 0 && i < text.length - 2 ? i + 1 : text.length;
  n.textContent = text.slice(0, cut); const more = text.slice(cut).trim(); if (!more) return;
  const b = document.createElement('button'); b.type = 'button'; b.className = 'pinfo'; b.textContent = 'ⓘ'; b.title = 'עוד'; b.setAttribute('aria-expanded', 'false'); b.id = 'noteMore';
  const rest = document.createElement('span'); rest.id = 'noteRest'; rest.hidden = true; rest.textContent = ` ${more}`;
  b.onclick = () => { rest.hidden = !rest.hidden; b.setAttribute('aria-expanded', String(!rest.hidden)); b.classList.toggle('on', !rest.hidden); };
  n.append(' ', b, rest);
}
const stageTitle = () => protos[stage.id]?.mod.meta?.title || stage.label;
let allCards = [], layerHooks = [];
const searchQ = new Map();   // the search text per tab, kept across rebuilds
/** Where the cards read and write: the stored params of an effect file (swlab:p:<file>), through paramsOf. */
const putParam = (fx, k, v) => { const o = store.get(`swlab:p:${fx}`) || {}; o[k] = v; store.set(`swlab:p:${fx}`, o); };
const paramAcc = { get: (fx) => paramsOf(fx), put: putParam, say: (m) => say(m) };
$('resetParams').onclick = () => {
  if (!SECTIONS[stage.id]) { store.set(`swlab:p:${stage.id}`, {}); buildParams(); return; }
  for (const fx of new Set(shownDefs().map((x) => x.fx))) { const o = { ...(store.get(`swlab:p:${fx}`) || {}) }; for (const x of shownDefs()) if (x.fx === fx) delete o[x.d.key]; store.set(`swlab:p:${fx}`, o); }   // only what this tab shows: the other tabs' values stay
  buildParams();
};
$('copyParams').onclick = async () => { const j = JSON.stringify(SECTIONS[stage.id] ? { tab: stage.id, params: Object.fromEntries([...new Set(shownDefs().map((x) => x.fx))].map((fx) => [fx, Object.fromEntries(shownDefs().filter((x) => x.fx === fx).map((x) => [x.d.key, paramsOf(fx)[x.d.key]]))])) } : { effect: stage.id, params: paramsOf(stage.id) }); try { await navigator.clipboard.writeText(j); say('הועתק'); } catch { say(j); } };
$('reloadFx').onclick = async () => { for (const n of DEPS[stage.id] || [stage.id]) await loadProto(n, true); buildParams(); resetSim(); say('נטען מחדש'); };
for (const b of document.querySelectorAll('.seg')) b.onclick = () => { side = b.dataset.side; store.set('swlab:side', side); markSide(); };
function markSide() { for (const b of document.querySelectorAll('.seg')) b.classList.toggle('on', b.dataset.side === side); showStrip(); }

function buildTabs() {
  const nav = $('tabs'); nav.textContent = '';
  for (const s of STAGES) {
    const b = document.createElement('button'); b.textContent = s.label; b.dataset.id = s.id;
    b.onclick = () => selectStage(s.id); nav.append(b);
  }
}
async function selectStage(id) {
  stage = resolveStage(id);
  if (!stage.song) { au.pause(); audioDriven = false; }
  if (location.hash.slice(1) !== stage.id) history.replaceState(null, '', `#${stage.id}`);
  for (const b of $('tabs').children) b.classList.toggle('on', b.dataset.id === stage.id);
  const nav = $('tabs'), onB = nav.querySelector('.on');   // the active tab stays in view in the scrolling row
  if (onB) nav.scrollLeft += onB.getBoundingClientRect().left - nav.getBoundingClientRect().left - (nav.clientWidth - onB.offsetWidth) / 2;
  try { for (const n of DEPS[stage.id] || [stage.id]) await loadProto(n); } catch (e) { say(`effects/${stage.id}.js: ${e.message}`); }
  store.set('swlab:stage', stage.id);
  resetSim(); restoreInputs(); buildInputs(); buildParams();
}

// ---------------------------------------------------------------- the rig's other columns (meta.strips > 1)
// Each extra column runs the proto with its own state, so random events (bolts, sparks) differ between columns;
// the effect's `stripVar` param 0 copies column 1 instead.
const moreCv = [];
// View: 'ab' = A and B side by side; 'cols' = B on all the rig's columns (A hidden), for effects with meta.strips > 1.
let view = store.get('swlab:view') || 'ab';
for (const b of document.querySelectorAll('.vseg')) b.onclick = () => { view = b.dataset.view; store.set('swlab:view', view); };
// Column i (1..k-1) of an effect with meta.strips > 1, as bytes: its own render with its own state, or column 1's bytes when the
// effect's `stripVar` param is 0 (SHOUT: same picture on every column).
function renderCol(m, inp, i, b) {
  const p = paramsOf(stage.id);
  if (p.stripVar === 0) return b;
  const o = new Float32Array(N * 3);
  try { m.render(sim.t, { ...inp, col: i, sub: makeSub(inp, i), shared: (states[`${stage.id}@shared`] ??= {}), p, state: (states[`${stage.id}#${i + 1}`] ??= {}) }, o); } catch { /* shown for column 1 */ }
  return toBytes(o);
}
// Draw the extra columns (colBytes[1..k-1], rendered by the loop) under the main strip in the "all columns" view.
function drawMore(m, colBytes) {
  const box = $('moreStrips'), k = (m?.meta?.strips ?? 1) - 1, cols = k >= 1 && view === 'cols';
  $('viewRow').hidden = k < 1;
  for (const x of document.querySelectorAll('.vseg')) x.classList.toggle('on', x.dataset.view === (cols ? 'cols' : 'ab'));
  cv.current.parentElement.hidden = cols;
  if (cols && !box.classList.contains('inline')) { box.classList.add('inline'); cv.proto.parentElement.after(box); }
  if (!cols && box.classList.contains('inline')) { box.classList.remove('inline'); $('rail').querySelector('.strips').append(box); }
  box.hidden = !cols; if (!cols) return;
  const row = box.querySelector('.row');
  while (moreCv.length < k) { const f = document.createElement('figure'), c = document.createElement('canvas'); c.width = 60; c.height = 600; const cap = document.createElement('figcaption'); cap.textContent = `${moreCv.length + 2}`; f.append(c, cap); row.append(f); moreCv.push(c); fitObs.observe(c); }
  moreCv.forEach((c, i) => { c.parentElement.hidden = i >= k; });
  for (let i = 0; i < k; i++) if (colBytes[i + 1]) draw(moreCv[i], colBytes[i + 1], pipes.proto);
}

// ---------------------------------------------------------------- the loop
let last = performance.now(), acc = 0, frames = 0, lastInp = null; // lastInp: the newest frame's inputs (tests read inp.beat.t)
function loop(now) {
  requestAnimationFrame(loop);
  acc += now - last; last = now;
  if (acc < 1000 / FPS - 1 || !sim) return;
  const dt = Math.min(0.1, acc / 1000); acc = 0;
  frame(sim.paused ? 0 : dt, true);
}
/** The Punch v2 readout (punchv2.js): the composition left its columns' final frame and dance layer; fold them like the strip, and count. Only the punch tabs. */
function v2Tick(dt, cols) {
  if (stage.kind !== 'punch') return;
  const f = foldTrace(N); TRACE.cols.length = 0;
  if (!f || !(dt > 0)) return;
  const nowPunch = sim.punches[sim.punches.length - 1];
  const kc = coverCount(f.F, f.D, N);
  coverMeter.add(sim.t, dt, kc >= COVER_FRAC * N, nowPunch?.id);
  const el = $('v2read'); if (!el || !el.isConnected) return;
  const r = v2Read();
  el.textContent = `המכה האחרונה כיסתה את כל הפס ${r.lastMs.toFixed(0)} מ״ש (יעד: עד 100) · ב-5 השניות האחרונות ${r.danceOn ? `הריקוד נראה ב-${r.share == null ? '—' : `${Math.round(r.share * 100)}%`} מהפריימים` : 'הריקוד נראה: —'}${r.danceOn ? '' : ' (כאן הריקוד כבוי: לשונית FIGHT יחד)'}`;
}
const v2Read = () => ({ lastMs: coverMeter.lastMs, share: coverMeter.danceShare, danceOn: TRACE.danceOn });
/** One frame: the model, both sides, and (show) the canvases, the timeline cursor and the strip. `show` false = a replay step (seekTo). */
function frame(dt, show) {
  try {
    stepModel(dt);
    if (show) audioTick();
    if (show) fightUI();
    const inp = inputsNow(dt); lastInp = inp;
    if (show) { tlCursor?.(axisAt(inp)); seekTick?.(); }
    const m = protos[stage.id]?.mod, k = m?.meta?.strips ?? 1;
    inp.cols = k; // the rig's column count: effects with meta.strips know which column they draw (inp.col) and how far it is from the bag
    const a = current.render(sim.t, inp);
    const out = new Float32Array(N * 3);
    if (m) { try { m.render(sim.t, { ...inp, col: 0, shared: (states[`${stage.id}@shared`] ??= {}), p: paramsOf(stage.id), state: (states[stage.id] ??= {}) }, out); } catch (e) { if (frames % 60 === 0) say(`proto error: ${e.message}`); } }
    const b = toBytes(out);
    // The other columns: always for meta.fold 'max' (the strip the game drives is the brightest of its columns, live.js maxColumn),
    // else only in the "all columns" view.
    const fold = m?.meta?.fold === 'max' && k > 1, colBytes = [b];
    if (k > 1 && (fold || view === 'cols')) for (let i = 1; i < k; i++) colBytes[i] = renderCol(m, inp, i, b);
    v2Tick(dt, k);   // after every column has rendered: the readout folds their traces like the strip
    let strip = b;
    if (fold) { strip = new Uint8Array(b); for (let i = 1; i < k; i++) { const c = colBytes[i]; for (let j = 0; j < strip.length; j++) if (c[j] > strip[j]) strip[j] = c[j]; } }
    if (!show) return;
    draw(cv.current, a, pipes.current); draw(cv.proto, view === 'cols' && k > 1 ? b : strip, pipes.proto);
    drawMore(m, colBytes);
    if (held && ws?.readyState === 1 && ws.bufferedAmount < 8 * N * 3) ws.send(side === 'current' ? a : strip);
    frames++;
  } catch (e) { if (frames++ % 60 === 0) { say(`render error: ${e.message}`); console.error(e); } }
}

window.lab = { step: (dt, n) => { for (let i = 0; i < n; i++) frame(dt, true); }, v2: v2Read, v2Meter: coverMeter, hardCombo, punchKind: (power, kind) => punch(power, { kind }), store, applyRemote: (k) => applyRemote(k), meterA: () => current?.meterStatus(), fightOf: () => sim?.fight, audio: au, beatTime, get inp() { return lastInp; }, punch: (p) => punch(p), select: (id) => selectStage(id), get held() { return held; }, get sim() { return sim; }, side: (s) => { side = s; markSide(); }, take: () => ws.send(JSON.stringify({ type: 'lab_take' })), release: () => ws.send(JSON.stringify({ type: 'lab_release' })), shout };

const src = await loadCfg();
try { const r = await fetch('/music/beats.json', { cache: 'no-store' }); if (r.ok) grids = await r.json(); } catch { /* no grids */ }
if (!songFile || !grids[songFile]) songFile = Object.keys(grids)[0] || null;
loadSong();
applySceneOverrides(); buildTabs(); markSide(); connect();
for (const id of ['asStrip', 'bagIn']) { const v = store.get(`swlab:${id}`); if (typeof v === 'boolean') $(id).checked = v; $(id).addEventListener('change', () => store.set(`swlab:${id}`, $(id).checked)); }
await selectStage(location.hash.slice(1) || store.get('swlab:stage') || '');
say(`tunables: ${src}${current.error ? ` · wasm failed: ${current.error}` : ''}${storeInit.seeded ? ` · הגדרות הדפדפן הזה הועלו לשרת (${storeInit.seeded})` : ''}${storeInit.note ? ` · ${storeInit.note}` : ''}`);

// ---------------------------------------------------------------- the other device changed a setting (store.js polls the bridge every 2 s)
// Content settings are applied live (the sim reads params every frame, so only the panels are rebuilt, the running sim is not reset);
// navigation ones (stage, scene, song, side, view, param tab, open boxes) are shared too but only take effect the next time a page opens.
let touching = false;
document.addEventListener('pointerdown', () => { touching = true; }, true);
document.addEventListener('pointerup', () => { touching = false; }, true);
document.addEventListener('pointercancel', () => { touching = false; }, true);
function applyRemote(keys) {
  if (touching) { setTimeout(() => applyRemote(keys), 400); return; }   // never rebuild a panel under a finger
  const fx = new Set(DEPS[stage.id] || [stage.id]);
  let params = false, inputs = false;
  for (const k of keys) {
    const m = /^swlab:p:(.+)$/.exec(k);
    if (m && fx.has(m[1])) params = true;
    else if (k === `swlab:in:${stage.id}`) { restoreInputs(); sim.auto = !!ins().auto; inputs = true; }
    else if (k === 'swlab:game' || k === 'swlab:songplay') inputs = true;
    else if (k === 'swlab:sceneov') { applySceneOverrides(); for (const s of Object.keys(states)) if (s.startsWith('fight')) states[s] = {}; inputs = true; }
  }
  if (params) buildParams();
  if (inputs) buildInputs();
  if (params || inputs) say(`הגדרות עודכנו ממכשיר אחר (${keys.length})`);
}
store.onRemote = applyRemote;
const syncNote = (note) => { $('syncMsg').textContent = note; $('syncMsg').hidden = !note; };   // stays up while the settings are local only (the main line is overwritten often)
store.onStatus = (note) => { syncNote(note); say(note || 'שרת ההגדרות חזר: ההגדרות משותפות שוב'); };
syncNote(storeInit.note);

requestAnimationFrame(loop);
