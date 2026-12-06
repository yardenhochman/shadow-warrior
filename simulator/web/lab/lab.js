// LED effects lab (Yarden 6.12): each stage of the strip on its own, A = today's look (the engine's Rust/wasm renderer, js/brainleds.js),
// B = a JS proto file (effects/<stage>.js) that hot-reloads on save. Both are previewed through the bridge's pipeline (pipeline.js);
// "Take over strip" sends the chosen side to the real strip through the bridge while the game is held (bridge.py Hub lab_*).
// README.md in this folder: how to run it, add an effect, and port a proto to brain-rs/led.
import { StripPipe, toBytes } from './pipeline.js';
import { Current } from './current.js';
import { SCENES, hsv, riseColour } from './fxlib.js';
import { BEAT_MODES, CFG_INFO, CFG_BY_STAGE, SCENE_INFO, SHARED_COLOURS } from './info.js';
import { defaults } from '../js/config.js';
import { scorePunch, energyCurveGain, shoutFillSecs } from '../js/scoring.js';
import { createStore } from './store.js';
import { ActivityMeter, meterStyleOf, meterConstsOf, meterCfgOf, mixPalette, TIER_NAMES, PALETTE_NAMES } from './meter.js';

const $ = (id) => document.getElementById(id);
const N = 180;
const FPS = 30;
const STAGES = [
  { id: 'standby', label: 'STANDBY', kind: 'standby' },
  { id: 'shout', label: 'SHOUT', kind: 'shout', scene: true },
  { id: 'fight', label: 'FIGHT ריקוד+מד', kind: 'punch', scene: true, song: true, meter: true },
  { id: 'punch', label: 'מכה מלאה', kind: 'punch', scene: true, song: true, meter: true, drive: true },
  { id: 'rise', label: 'עמוד עלייה', kind: 'punch', scene: true, drive: true },
  { id: 'fullstrip', label: 'מילוי הפס', kind: 'punch', scene: true, song: true, drive: true, bg: true },
  { id: 'flash', label: 'הבזק והדהוד', kind: 'punch', scene: true, drive: true },
  { id: 'cooldown', label: 'COOLDOWN ריקון', kind: 'cooldown' },
  { id: 'ko', label: 'פיצוץ K.O.', kind: 'ko', scene: true, song: true, drive: true },
];
// proto files each stage needs (punch composes three others)
const DEPS = { ko: ['ko', 'flash', 'rise'], fullstrip: ['fullstrip', 'fight'], punch: ['punch', 'fight', 'rise', 'flash', 'tierfx'], fight: ['fight', 'tierfx', 'punch', 'rise', 'flash'] };
// Settings (swlab:* keys) live on the PC (the bridge's /lab/state) so the phone and the PC agree; this browser's localStorage is the cache (store.js).
const store = createStore({ who: /Mobi|Android/.test(navigator.userAgent) ? 'phone' : 'pc' });
const say = (m) => { $('msg').textContent = m; console.log(`[lab] ${m}`); };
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
  return out;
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
let stage = STAGES[0], side = store.get('swlab:side') || 'proto', scene = store.get('swlab:scene') || 'inferno';
let current = null, sim = null, grids = {}, songFile = store.get('swlab:song') || null;
/** The meter's lab-only parkings: the dance fill (main, "מילוי ידני") and the activity level (advanced). */
const meterPark = () => ({ fillOn: sim.meterManual, fill: sim.meterFill, on: sim.meterParkLevel, level: sim.meterLevel });
function resetSim() {
  current?.free();
  const fp = stage.meter ? paramsOf('fight') : null;
  current = new Current(stage.id, fp ? { ...cfg, ...meterCfgOf(fp) } : cfg, ctl, stage.scene ? scene : null);
  for (const k of Object.keys(states)) states[k] = {};
  // meter: the FIGHT activity meter (meter.js, a port of brain-rs meter.rs) on the FIGHT / whole-punch tabs, fed by every punch;
  // accents: what its tier adds to a punch (tierfx.js plays them); autoRate / autoPower: the auto-punch (punches per second, power)
  sim = { t: 0, elapsed0: 0, punches: [], id: 0, shouts: [], energy: 0, level: 0, shoutUntil: -1, quiet: 9, fullAt: null, auto: false, autoPower: stage.meter ? 85 : 55, autoRate: stage.meter ? 2 : 1, nextAuto: 0, cool: { p: 0, el: 99, playing: false, speed: 1 }, beatT0: 0, manual: false, paused: false, drivePower: stage.id === 'ko' ? 95 : 80, bgManual: stage.bg ? 0.5 : null,
    meter: null, meterManual: true, meterFill: 0, meterParkLevel: false, meterLevel: 0, accents: [], accId: 0 };
  // the meter is parked by hand (the slider under its bar, default) or fed by the punches; restoreInputs puts Yarden's choice back
  if (fp) sim.meter = new ActivityMeter(meterStyleOf(fp), meterConstsOf(fp, meterPark()));
}
function punch(power) {
  const sc = scorePunch(cfg, power, 1);
  sim.paused = false;
  sim.punches.push({ id: ++sim.id, t: sim.t, power, intensity: sc.intensity, strong: sc.strong, festive: sc.festive, burst: stage.kind === 'ko' });
  if (sim.punches.length > 16) sim.punches.shift();
  // the activity meter takes the scored intensity (the game: arena.rs begin_frame reads the pending punches) and queues the tier's accents
  if (sim.meter) {
    for (const a of sim.meter.punch(sc.intensity, sc.strong)) sim.accents.push({ id: ++sim.accId, t: sim.t, power: sc.intensity, ...a });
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
  if (sim.meter) { const fp = paramsOf('fight'); sim.meter.setStyle(meterStyleOf(fp), meterConstsOf(fp, meterPark())); current.setMeter(meterCfgOf(fp)); }
  const gap = 1 / Math.max(0.1, sim.autoRate);
  while (sim.auto && sim.t >= sim.nextAuto) { punch(sim.autoPower); sim.nextAuto += gap; if (sim.nextAuto < sim.t - 1) sim.nextAuto = sim.t + gap; }
  sim.meter?.advance(dt); // after this frame's punches, as the game does
}
function inputsNow(dt) {
  const inp = {
    n: N, dt, t: sim.t, elapsed: stage.kind === 'cooldown' ? sim.cool.el : sim.t - sim.elapsed0, energy: sim.energy, level: sim.level, shouts: sim.shouts, punches: sim.punches,
    beat: { grid: songFile ? grids[songFile] : null, t: beatTime() }, progress: sim.cool.p, bgManual: sim.bgManual,
    scene, pipe: snapPipe, cfg, meter: sim.meter, accents: sim.accents, paramsOf,
  };
  inp.sub = makeSub(inp, 0);
  return inp;
}
// A sub-effect (punch.js composes fight, rise, flash) runs on the caller's column with that column's own state
// (`name#<col+1>`, as drawMore keys the stage's own columns) and the shared one (`name@shared`).
const makeSub = (inp, col) => (name, t, out, opts = {}) => {
  const m = protos[name]?.mod; if (!m) return null;
  const si = { ...inp, ...(opts.inp || {}), col, opts, sub: makeSub(inp, col), p: paramsOf(name), shared: (states[`${name}@shared`] ??= {}), state: (states[col ? `${name}#${col + 1}` : name] ??= {}) };
  if (opts.probe && m.colour) return m.colour(t, si);
  m.render(t, si, out || new Float32Array(N * 3));
  return null;
};

// ---------------------------------------------------------------- drawing
const cv = { current: $('cvA'), proto: $('cvB') };
const disp = new Uint8ClampedArray(N * 3);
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
function connect() {
  ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/live/ws?proto=2&role=lab`);
  ws.binaryType = 'arraybuffer';
  ws.onopen = () => { $('conn').textContent = 'bridge ✓'; $('conn').className = 'pill ok'; };
  ws.onclose = () => { $('conn').textContent = 'bridge ✗'; $('conn').className = 'pill bad'; setHeld(false); setTimeout(connect, 2000); };
  ws.onmessage = (e) => {
    if (typeof e.data !== 'string') return; // relayed engine frames
    let m; try { m = JSON.parse(e.data); } catch { return; }
    if (m.type === 'status') { status = m; setBus(m.wled); setHeld(!!m.lab?.mine); showStrip(); }
    else if (m.type === 'lab') { setHeld(!!m.held); if (m.error) say(`הפס: ${m.error}`); else say(m.held ? 'הפס אצל המעבדה (המשחק מושהה)' : 'הפס חזר למשחק'); }
    else if (m.type === 'punch' && $('bagIn').checked && stage.kind !== 'standby') punch(Number(m.power) || 50);
    else if (m.type === 'engine_state' && m.cfg) { cfg = { ...defaults(), ...m.cfg }; if (m.ctl) ctl = m.ctl; punchRefresh?.(); }
  };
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
function colorPick(parent, { label, def, value, help, more, moreList }, onInput) {
  const w = document.createElement('div'); w.className = 'cpick';
  const head = document.createElement('div'); head.className = 'cphead';
  const name = labelEl(label);
  const free = document.createElement('input'); free.type = 'color'; free.value = value ?? def;
  const hex = document.createElement('output'); hex.textContent = free.value;
  head.append(name, hex, free); w.append(head); helpBlock(w, { help, more, moreList });
  const set = (c) => { free.value = c; hex.textContent = c; for (const b of w.querySelectorAll('.sw')) b.classList.toggle('on', b.dataset.c === c); onInput(c); };
  free.oninput = () => set(free.value);
  for (const [title, list] of PALETTE) {
    const t = document.createElement('div'); t.className = 'cptitle'; t.textContent = title; w.append(t);
    const row = document.createElement('div'); row.className = 'swrow';
    for (const [c, n] of list) {
      const b = document.createElement('button'); b.className = 'sw'; b.dataset.c = c; b.title = n; b.style.background = c;
      b.classList.toggle('on', c === free.value);
      const l = document.createElement('span'); l.textContent = n; b.append(l);
      b.onclick = () => set(c); row.append(b);
    }
    w.append(row);
  }
  parent.append(w);
}
const PALETTE = [
  ['בשימוש במשחק', [
    ['#ff6b00', 'Inferno צעקה'], ['#1f4dff', 'Storm צעקה'], ['#ff149e', 'Neon צעקה'], ['#80adff', 'Ice צעקה'],
    ['#40ff14', 'Retro צעקה'], ['#ff3800', 'Classic צעקה'], ['#ff0000', 'נשימת המתנה'], ['#ffcc00', 'צהוב צינון'],
    ['#ffd500', 'צהוב מילוי (50)'], ['#bfd9ff', 'חשמל כחלחל'], ['#ff8c14', 'ענבר מכה'], ['#ffffff', 'לבן פיצוץ'],
  ]],
  ['מומלצים לחשמל ואנרגיה', [
    ['#fff200', 'צהוב לימון'], ['#ffb000', 'ענבר חם'], ['#fff1c1', 'לבן חם'], ['#e0f4ff', 'לבן קר'],
    ['#00e5ff', 'ציאן חשמלי'], ['#3d7bff', 'כחול ברק'], ['#8a3dff', 'סגול פלזמה'], ['#ff00c8', 'מג׳נטה'],
    ['#ff3000', 'אדום-כתום לוהט'], ['#7dff00', 'ירוק רעלי'], ['#000000', 'שחור (כבוי)'],
  ]],
];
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
  if (stage.kind === 'shout') { if (Number.isFinite(o.energy) && o.energy > 0) { sim.manual = true; sim.energy = o.energy; } if (Number.isFinite(o.level)) sim.level = o.level; }
  if (Number.isFinite(o.autoPower)) sim.autoPower = o.autoPower;
  if (stage.meter) { sim.meterManual = o.meterManual !== false; if (Number.isFinite(o.meterFill)) sim.meterFill = o.meterFill; sim.meterParkLevel = o.meterParkLevel === true; if (Number.isFinite(o.meterLevel)) sim.meterLevel = o.meterLevel; }   // default: the dance fill parked by hand, the level from the punches
  if (Number.isFinite(o.autoRate)) sim.autoRate = o.autoRate;
  if (o.auto) { sim.auto = true; sim.nextAuto = 0; }
  if (stage.kind === 'cooldown' && Number.isFinite(o.progress)) sim.cool.p = o.progress;
  if (Number.isFinite(o.drivePower)) sim.drivePower = o.drivePower;
  if (stage.bg) sim.bgManual = o.bgAuto ? null : Number.isFinite(o.bg) ? o.bg : 0.5;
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
  const hint = document.createElement('p'); hint.className = 'hint'; wrap.append(hint);
  if (stage.id === 'fight') { const fh = document.createElement('p'); fh.className = 'hint'; fh.textContent = 'כל מכה מזינה את מד הפעילות ומפעילה את אפקטי השלב. המכה עצמה (הבזק/עלייה) היא בטאב "מכה"; כאן היא מוצגת רק כשמסומן "הצג גם את המכה עצמה" בפרמטרים.'; wrap.append(fh); }
  const more = document.createElement('p'); more.className = 'hint moretext'; more.hidden = true; const mb = document.createElement('button'); mb.type = 'button'; mb.className = 'info'; mb.textContent = 'ⓘ'; mb.title = 'מה זו עוצמה';
  mb.onclick = () => { more.hidden = !more.hidden; }; h.append(' ', mb); wrap.append(more);
  const auto = buttons(wrap, [['', () => { sim.auto = !sim.auto; saveIn('auto', sim.auto); sim.nextAuto = sim.t; paint(); }]]);
  // the auto-punch (Yarden 6.12: test the FIGHT meter without hammering the buttons): N punches a second at power P, start / stop
  slider(wrap, { label: 'מכות אוטומטיות בשנייה', min: 0.5, max: 8, step: 0.5, def: stage.meter ? 2 : 1, value: sim.autoRate, help: 'כמה מכות בשנייה המכה האוטומטית נותנת (במצב "מד מהמכות": פעמיים בשנייה בעוצמה 85 מביאות את המד לשלב 3 תוך ~16 שניות; במצב ידני הן מפעילות את האפקטים ברמה שהמד חונה בה).' }, (v) => { sim.autoRate = v; saveIn('autoRate', v); paint(); }, 'in-autoRate');
  // the auto-punch's power is a detail (85 by default, as the game's heavies): out of the primary view
  const adv = document.createElement('details'); adv.className = 'shared'; const asum = document.createElement('summary'); asum.textContent = 'מתקדם: עוצמת המכה האוטומטית'; adv.append(asum); wrap.append(adv);
  slider(adv, { label: 'עוצמת המכה האוטומטית', min: 0, max: 100, step: 1, def: stage.meter ? 85 : 55, value: sim.autoPower, help: 'עוצמה 0–100, כמו כפתורי המכה. הכפתורים למעלה ממשיכים לתת מכה בודדת.' }, (v) => { sim.autoPower = v; saveIn('autoPower', v); paint(); }, 'in-autoPower');
  const paint = () => {
    hint.textContent = `עוצמה 0–100. מ-${festiveAt()} המכה חגיגית בהדרגה, מ-${strongAt()} היא "מכה חזקה".`; more.textContent = punchHintText();
    [...row.children].forEach((b, i) => { b.textContent = label(POW[i]); });
    auto.firstChild.textContent = `${sim.auto ? '■ עצור' : '▶ התחל'} מכות אוטומטיות: ${sim.autoRate} בשנייה, עוצמה ${sim.autoPower} (${punchTag(sim.autoPower)})`;
    auto.firstChild.classList.toggle('on', sim.auto);
  };
  punchRefresh = paint; paint();
  if (stage.kind === 'ko') buttons(wrap, [['K.O.! (מכה בעוצמה 95)', () => punch(95)]]);
}

// ---------------------------------------------------------------- the FIGHT activity meter, shown like SHOUT's bar (Yarden 6.12)
// Two separate things in the game, shown separately: the FILL (meter.rs `full`, exposed as `background`: how much of the strip the beat dance
// fills; rises with strong punches, drains ~4 s after them) is the main manual control; the LEVEL (activity, tiers 0.2 / 0.5 / 0.8 =
// palette and the nine tier effects) always comes from the punches, capped by max tier like the A side. Parking the level is an advanced
// preview of stages the live game (max tier 1) never reaches. Then the Rust meter's own readout, so a drift of the JS port shows at once.
let meterEls = null;
function meterBox(box) {
  const w = document.createElement('div'); w.className = 'mbox';
  const el = (tag, cls, parent, id) => { const e = document.createElement(tag); if (cls) e.className = cls; if (id) e.id = id; parent?.append(e); return e; };
  el('h5', 'subhead', w).textContent = 'מד הפעילות (meter.rs)';
  const persist = () => { saveIn('meterManual', sim.meterManual); saveIn('meterFill', sim.meterFill); };
  const setManual = (on) => { sim.meterManual = on; if (on) sim.meterFill = +sim.meter.full.toFixed(2); persist(); };
  const modes = buttons(w, [['מילוי ידני', () => setManual(true), 'mManual'], ['מהמכות (כמו במשחק)', () => setManual(false), 'mAuto']]);
  const park = (v) => { sim.meterManual = true; sim.meterFill = Math.min(1, Math.max(0, +v.toFixed(2))); persist(); };
  const fillSl = slider(w, { label: 'מילוי הריקוד (ידני)', min: 0, max: 1, step: 0.01, def: 0, value: sim.meterFill, help: 'כמה מהפס הריקוד ממלא (הפס "פס מלא" הוא המד הזה, והוא גם נגרר). במשחק המילוי עולה ממכות חזקות ויורד אחרי כ-4 שניות בלי מכות; כאן במצב "מילוי ידני" הוא נשאר בדיוק במקום שבחרת, בלי התרוקנות. הצבעים והאפקטים של השלבים לא משתנים מזה: הם תלויים ברמת המד, שמגיעה מהמכות כמו במשחק. "מהמכות" = הכול כמו במשחק.' }, park, 'in-meterFill');
  const fbar = el('div', 'mbar fillbar drag', w, 'mFullBar'), ffill = el('i', null, fbar, 'mFullFill');
  el('div', 'mcap', w).textContent = 'פס מלא: כמה הריקוד ממלא את הפס (גוררים עליו)';
  const dragF = (e) => { if (!sim.meterManual) return; const r = fbar.getBoundingClientRect(); park((e.clientX - r.left) / r.width); };
  fbar.addEventListener('pointerdown', (e) => { if (!sim.meterManual) return; e.preventDefault(); fbar.setPointerCapture(e.pointerId); dragF(e); fbar.onpointermove = dragF; });
  const stopF = () => { fbar.onpointermove = null; }; fbar.addEventListener('pointerup', stopF); fbar.addEventListener('pointercancel', stopF);
  const tier = el('div', 'mtier', w, 'mTier');
  const bar = el('div', 'mbar', w, 'mBar'), fill = el('i', null, bar, 'mFill'), marks = [1, 2, 3].map((k) => { const u = el('u', 'mark', bar); u.dataset.k = k; el('b', null, u).textContent = k; return u; });
  el('div', 'mcap', w).textContent = 'רמת המד (מהמכות): קובעת שלב, צבעים ואפקטים (שלבים 1 · 2 · 3 בסימונים)';
  const pal = el('div', 'mpal', w, 'mPal'), chips = PALETTE_NAMES.map((n) => { const c = el('span', null, pal); const sw = el('i', null, c); const t = el('em', null, c); t.textContent = n; return { c, sw, t }; });
  const info = el('p', 'muted mono mnum', w, 'mInfo'), rust = el('p', 'muted mono mnum', w, 'mRust');
  const hint = el('p', 'hint', w); hint.textContent = 'רמת המד נטענת ממכות חזקות ורצופות (עוצמה² × קצב) ומתרוקנת כשהן נפסקות; כל כפתור מכה והמכה האוטומטית מזינים אותה. מילוי הריקוד הוא דבר נפרד: הוא עולה ממכות חזקות ויורד אחרי כ-4 שניות בלעדיהן. צד A מריץ את meter.rs האמיתי עם אותם מפתחות משחק (לא עם הקבועים).';
  // advanced: park the LEVEL (the old manual meter); the live game's max tier is 1, so this previews stages the game never reaches
  const adv = el('details', 'shared', w, 'mAdv'); el('summary', null, adv).textContent = 'מתקדם: שלב אפקטים וצבעים';
  const setPL = (on) => { sim.meterParkLevel = on; if (on) sim.meterLevel = +sim.meter.level.toFixed(2); saveIn('meterParkLevel', on); saveIn('meterLevel', sim.meterLevel); };
  const plb = buttons(adv, [['שלב אפקטים וצבעים (לא בשימוש במשחק החי: max tier 1)', () => setPL(!sim.meterParkLevel), 'mParkLevel']]);
  const lvl = slider(adv, { label: 'רמת המד (שלב אפקטים וצבעים). סימוני השלבים על הפס: 0.2 · 0.5 · 0.8', min: 0, max: 1, step: 0.01, def: 0, value: sim.meterLevel, help: 'כשהכפתור למעלה דלוק, רמת המד נשארת בדיוק במקום הזה (בלי התרוקנות ובלי היסטרזיס), ה-max tier לא חותך אותה, והפלטה והאפקטים של הרמה מוצגים: ארקייד וסערה, שהמשחק החי (meter_max_tier = 1) לא מגיע אליהם. אפשר גם לגרור על פס הרמה. כבוי = הרמה מהמכות, כמו במשחק.' }, (v) => { sim.meterParkLevel = true; sim.meterLevel = +v.toFixed(2); saveIn('meterParkLevel', true); saveIn('meterLevel', sim.meterLevel); }, 'in-meterLevel');
  const dragL = (e) => { if (!sim.meterParkLevel) return; const r = bar.getBoundingClientRect(); sim.meterLevel = Math.min(1, Math.max(0, +((e.clientX - r.left) / r.width).toFixed(2))); saveIn('meterLevel', sim.meterLevel); };
  bar.addEventListener('pointerdown', (e) => { if (!sim.meterParkLevel) return; e.preventDefault(); bar.setPointerCapture(e.pointerId); dragL(e); bar.onpointermove = dragL; });
  const stopL = () => { bar.onpointermove = null; }; bar.addEventListener('pointerup', stopL); bar.addEventListener('pointercancel', stopL);
  buttons(w, [['איפוס המד', () => { const was = sim.auto; resetSim(); restoreInputs(); sim.auto = was; sim.nextAuto = sim.t; }, 'mReset']]);
  box.append(w);
  meterEls = { tier, fill, marks, ffill, chips, info, rust, w, modes, fillSl, lvl, plb, bar };
}
function meterUI() {
  const e = meterEls, m = sim?.meter;
  if (!e || !m || !e.w.isConnected) return;
  const lv = m.level, at = [m.c.tierAt1, m.c.tierAt2, m.c.tierAt3];
  e.fill.style.width = `${(lv * 100).toFixed(1)}%`;
  [...e.modes.children].forEach((b, i) => b.classList.toggle('on', i === 0 ? sim.meterManual : !sim.meterManual));
  e.fillSl.parentElement.classList.toggle('dim', !sim.meterManual);
  if (document.activeElement !== e.fillSl) { e.fillSl.value = sim.meterFill; e.fillSl.parentElement.querySelector('output').textContent = String(sim.meterFill); }
  e.plb.firstChild.classList.toggle('on', sim.meterParkLevel); e.bar.classList.toggle('drag', sim.meterParkLevel); e.lvl.parentElement.classList.toggle('dim', !sim.meterParkLevel);
  if (document.activeElement !== e.lvl) { e.lvl.value = sim.meterLevel; e.lvl.parentElement.querySelector('output').textContent = String(sim.meterLevel); }
  const own = [1, 0.45, 0.08], col = mixPalette({ base: own, strong: own }, m.palette).base;
  e.fill.style.background = `rgb(${col.map((v) => Math.round(v * 255)).join(',')})`;
  e.marks.forEach((u, i) => { u.style.left = `${at[i] * 100}%`; u.classList.toggle('on', m.rawTier > i); u.classList.toggle('cap', i + 1 > m.style.maxTier); });
  e.ffill.style.width = `${(m.full * 100).toFixed(1)}%`;
  const cap = m.style.maxTier < m.rawTier ? ` · המד בשלב ${m.rawTier} אבל השלב המקסימלי מוגבל ל-${m.style.maxTier} (meter_max_tier)` : '';
  e.tier.textContent = `שלב ${m.tier} · ${TIER_NAMES[m.tier]}${cap}`;
  const w3 = [m.weights[0], m.weights[1], m.weights[2]], pc = [[1, 0.35, 0.08], [0.25, 1, 0.15], [0.2, 0.32, 1]];
  e.chips.forEach((c, i) => { c.sw.style.background = `rgb(${pc[i].map((v) => Math.round(v * 255)).join(',')})`; c.sw.style.opacity = String(0.25 + 0.75 * w3[i]); c.t.textContent = `${PALETTE_NAMES[i]} ${Math.round(w3[i] * 100)}%`; c.c.classList.toggle('on', w3[i] > 0.5); });
  e.info.textContent = `JS · מילוי ${sim.meterManual ? 'ידני (נעול)' : 'מהמכות'} ${m.full.toFixed(3)} (ריקוד ${m.background.toFixed(3)}) · רמה ${sim.meterParkLevel ? 'נעולה' : 'מהמכות'} ${lv.toFixed(3)} · שלב ${m.tier} · פעילות ${m.activity.toFixed(2)}`;
  const r = current?.meterStatus();
  e.rust.textContent = r ? `Rust (מהמכות) רמה ${r.level.toFixed(3)} · שלב ${r.tier} · פס מלא ${r.background.toFixed(3)}${sim.meterManual || sim.meterParkLevel ? '' : ` · Δרמה ${(lv - r.level).toFixed(3)}`}` : 'Rust: אין (wasm לא נטען)';
}

// ---------------------------------------------------------------- what the A (current) side reads from the engine, per stage
function aSideInfo(box) {
  const keys = CFG_BY_STAGE[stage.id]; if (!keys) return;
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
  if (stage.kind === 'standby') buttons(box, [['התחל נשימה מחדש', () => { sim.elapsed0 = sim.t; }]]);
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
    buttons(box, [
      ['צעקה 1 ש׳', () => shout(1, 1)], ['צעקה 3 ש׳', () => shout(3, 1)], ['צעקה חזקה עד הסוף', () => shout(30, 2)], ['איפוס', () => { sim.energy = 0; sim.shoutUntil = -1; sim.fullAt = null; sim.manual = false; saveIn('energy', 0); }],
    ]);
  }
  meterEls = null;
  if (stage.meter) meterBox(box);
  if (stage.kind === 'punch' || stage.kind === 'ko') punchInputs(box);
  if (stage.kind === 'cooldown') cooldownBox(box, o);
  if (stage.bg) bgBox(box, o);
}
// ---------------------------------------------------------------- manual drivers (Yarden 6.12: park the input, see the effect, no synthetic auto inputs by default)
// Punch stages: a power slider + a fire button (one punch of exactly that power), and a time scrubber over the sequence the punch starts
// (flash, rise, explosion): sliding replays the sequence from the punch to that moment and parks there (the A side too: it is re-run
// with the same frames), Play lets it run on. The auto-punch and the quick buttons stay below for the old ways of driving.
function fireNow() { sim.paused = false; punch(sim.drivePower); }
/** Replay the last punch's sequence up to `pos` seconds after it, then park there (both sides run the same frames). */
function seekTo(pos) {
  const keep = { drivePower: sim.drivePower, bgManual: sim.bgManual };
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
  const row = buttons(box, [
    ['', () => { if (c.p >= 1) { c.p = 0; c.el = 0; } c.playing = !c.playing; paint(); }, 'coolPlay'],
    ['↺ מההתחלה', () => { c.p = 0; c.el = 0; c.playing = true; paint(); }, 'coolRestart'],
    ['×1', () => { c.speed = 1; paint(); }], ['×5', () => { c.speed = 5; paint(); }],
  ]);
  const paint = () => { row.children[0].textContent = c.playing ? '⏸ עצור' : '▶ הפעל'; row.children[2].classList.toggle('on', c.speed === 1); row.children[3].classList.toggle('on', c.speed === 5); };
  paint();
  slider(box, { label: 'התקדמות בקולדאון (progress)', min: 0, max: 1, step: 0.01, def: 0, value: c.p, help: 'איפה אנחנו בקולדאון: 0 = הרגע התחיל והפס מלא, 1 = נגמר. הזמן עומד במקום שבו עוזבים; "הפעל" מריץ אותו (cooldown_duration_sec במשחק: 30 שניות).' }, (v) => { c.p = v; if (!c.playing) c.el = 99; saveIn('progress', v); paint(); }, 'in-progress');
  const t = document.createElement('p'); t.className = 'hint'; t.textContent = `אורך הקולדאון במנוע: ${dur()} שניות (cooldown_duration_sec). הכניסה ההדרגתית מתנגנת רק בהפעלה מההתחלה.`; box.append(t);
}
/** Full strip: the background level (0..1) the dance has grown to, parked by the slider, or the follower driven by the punches. */
function bgBox(box, o) {
  const wrap = document.createElement('div'); wrap.className = 'punchbox'; box.append(wrap);
  const h = document.createElement('h5'); h.className = 'subhead'; h.textContent = 'רמת מילוי הפס'; wrap.append(h);
  const sl = slider(wrap, { label: 'כמה הריקוד מילא את הפס (background)', min: 0, max: 1, step: 0.01, def: 0.5, value: sim.bgManual ?? 0.5, help: '0 = הריקוד בחלק התחתון, 1 = כל הפס. כאן בצד B הרמה נתונה ביד. צד A (המשחק) מתמלא רק ממכות אמיתיות: לחצו "מכה" כמה פעמים בשנייה.' }, (v) => { sim.bgManual = v; saveIn('bg', v); saveIn('bgAuto', false); paintBg(); }, 'in-bg');
  const b = buttons(wrap, [['', () => { const was = sim.bgManual == null; sim.bgManual = was ? Number(sl.value) : null; saveIn('bgAuto', !was); paintBg(); }, 'bgAuto']]);
  const paintBg = () => { b.firstChild.textContent = sim.bgManual == null ? 'כרגע: אוטומטי מהמכות. לחצו לקבוע ביד' : 'כרגע: ביד. לחצו לאוטומטי מהמכות'; b.firstChild.classList.toggle('on', sim.bgManual == null); };
  paintBg();
}
function shout(sec, mult) { sim.manual = false; sim.fullAt = null; sim.mult = mult; sim.shoutUntil = sim.t + sec; }

const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
// ---------------------------------------------------------------- timing tab: every effect's range on one bar-fill axis
// meta.timeline rows: { label, from, to, peak?, on?, point? } name param keys; dragging a handle writes the same stored
// params the sliders use (so the effect tabs show the new values), snapping to other handles so one effect can end where
// another starts. The strip under the rows is the bar fill, with the current fill as a moving cursor.
let tlCursor = null;
// meta.axis (Yarden 6.12: the timing tab of every stage): { max, ticks, fmt, at(sim, inp), help }. The default is the SHOUT bar fill, 0..1 in %.
// Punch effects use power 0..100, the K.O. / flash use seconds since the punch, COOLDOWN seconds since it began. Param values are in axis units.
const AXIS0 = { max: 1, ticks: [0, 0.25, 0.5, 0.75, 1], fmt: (v) => `${Math.round(v * 100)}%`, label: 'מלאות הבר', at: (s) => s.energy };
const axisOf = (name) => {   // meta.axis: an object (above), or the older form: a string label (+ meta.axisValue(sim)) on the 0..1 axis
  const m = protos[name]?.mod.meta, a = m?.axis;
  return typeof a === 'string' ? { ...AXIS0, label: a, at: (s) => m.axisValue?.(s) ?? s.energy } : { ...AXIS0, ...(a || {}) };
};
const axisAt = (inp) => axisOf(stage.id).at(sim, inp) ?? 0;
function timeline(box, name, defs) {
  const rows = protos[name].mod.meta.timeline, def = Object.fromEntries(defs.map((d) => [d.key, d])), AX = axisOf(name), AMAX = AX.max, F = AX.fmt;
  const get = () => paramsOf(name);
  const set = (k, v) => { const s = store.get(`swlab:p:${name}`) || {}; s[k] = v; store.set(`swlab:p:${name}`, s); };
  const wrap = document.createElement('div'); wrap.className = 'tl'; box.append(wrap);
  const help = document.createElement('p'); help.className = 'muted'; help.textContent = `קו לבן = התחלה וסוף (תופסים מלמעלה). עיגול ● = שיא (תופסים מלמטה). ידית נצמדת לקצה של אפקט אחר כשהיא קרובה. שורה כתומה = פועלת עכשיו. הפס התחתון: ${AX.label}.${AX.help ? ` ${AX.help}` : ''}`;
  wrap.append(help);
  const guide = document.createElement('div'); guide.className = 'tl-guide'; guide.hidden = true;
  const area = document.createElement('div'); area.className = 'tl-area'; wrap.append(area); area.append(guide);
  const handles = [];
  const draw = () => {
    const p = get();
    for (const r of rows) {
      const on = r.on ? p[r.on] > 0 : true, a = r.point ? AMAX : r.from ? p[r.from] : 0, b = r.point || !r.to ? AMAX : p[r.to];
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
          const rect = track.getBoundingClientRect(), d = def[key];
          let v = clamp(((ev.clientX - rect.left) / rect.width) * AMAX, d.min, d.max);
          // snap to other rows' handles within 1.5 % of the bar
          let snap = null;
          for (const o of handles) if (o.row !== r) { const ov = get()[o.key]; if (Math.abs(ov - v) < 0.015 * AMAX) { v = ov; snap = ov; } }
          if (snap == null) v = Math.round(v / d.step) * d.step;
          const p = get();
          if (kind === 'from') v = Math.min(v, p[r.peak] ?? AMAX, p[r.to] ?? AMAX);
          if (kind === 'to') v = Math.max(v, p[r.peak] ?? 0, p[r.from] ?? 0);
          if (kind === 'peak') v = clamp(v, p[r.from] ?? 0, p[r.to] ?? AMAX);
          set(key, +v.toFixed(AMAX > 5 ? 2 : 3));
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
    const p = get();   // light up the rows whose effect runs at the current fill
    for (const r of rows) { const a = r.point ? AMAX * 0.999 : r.from ? p[r.from] : 0, b = r.point || !r.to ? AMAX : p[r.to]; r.el.classList.toggle('live', (r.on ? p[r.on] > 0 : true) && x >= a && x <= b); }
  };
  draw();
}

function buildParams() {
  const box = $('params'); box.textContent = '';
  const name = stage.id, defs = protos[name]?.mod.params || [], vals = paramsOf(name);
  $('fxFile').textContent = `effects/${name}.js`;
  $('stageTitle').textContent = protos[name]?.mod.meta?.title || stage.label;
  $('stageNote').textContent = protos[name]?.mod.meta?.note || '';
  let bn = $('stageBtns'); if (!bn) { bn = document.createElement('p'); bn.id = 'stageBtns'; bn.className = 'muted'; $('stageNote').after(bn); }
  bn.textContent = protos[name]?.mod.meta?.buttons || ''; bn.hidden = !bn.textContent;
  const groups = [...new Set(defs.map((d) => d.group).filter(Boolean))];
  let pick = store.get(`swlab:pg:${name}`) || 'הכול';
  if (pick !== 'הכול' && pick !== 'תזמון' && !groups.includes(pick)) pick = 'הכול';
  if (pick === 'תזמון' && !protos[name]?.mod.meta?.timeline) pick = 'הכול';
  if (groups.length > 1) {
    const bar = document.createElement('div'); bar.className = 'ptabs';
    for (const g of ['הכול', ...(protos[name]?.mod.meta?.timeline ? ['תזמון'] : []), ...groups]) {
      const b = document.createElement('button'); b.textContent = g; b.classList.toggle('on', g === pick);
      b.onclick = () => { store.set(`swlab:pg:${name}`, g); buildParams(); };
      bar.append(b);
    }
    box.append(bar);
  }
  if (pick === 'תזמון') { timeline(box, name, defs); return; }
  let group = null;
  const dimmable = []; // params that only matter for some values of another one (d.when(params)): dimmed, not hidden
  const refreshWhen = () => { const pv = paramsOf(name); for (const [el, d] of dimmable) { el.classList.toggle('dim', !d.when(pv)); el.title = d.when(pv) ? '' : 'לא פעיל בהגדרה הנוכחית'; } };
  for (const d of defs) { if (pick !== 'הכול' && d.group !== pick) continue; if (pick === 'הכול' && d.group && d.group !== group) { group = d.group; const h = document.createElement('h4'); h.className = 'pgroup'; h.textContent = group; box.append(h); } (d.type === 'color' ? colorPick : slider)(box, { ...d, value: vals[d.key] }, (v) => { const s = store.get(`swlab:p:${name}`) || {}; s[d.key] = v; const imp = d.onPick?.(paramsOf(name)); const changed = imp && Object.entries(imp).some(([k, x]) => paramsOf(name)[k] !== x); Object.assign(s, imp || {}); store.set(`swlab:p:${name}`, s); refreshWhen(); if (changed) { buildParams(); say(`${d.label.split(' (')[0]}: ${Object.entries(imp).map(([k, x]) => `${defs.find((q) => q.key === k)?.label.split(' (')[0] ?? k} → ${x}`).join(', ')}`); } }); if (d.when) dimmable.push([box.lastElementChild, d]); }
  refreshWhen();
  if (!defs.length) box.textContent = 'לאפקט הזה אין פרמטרים.';
  aSideInfo(box);
}
$('resetParams').onclick = () => { store.set(`swlab:p:${stage.id}`, {}); buildParams(); };
$('copyParams').onclick = async () => { const j = JSON.stringify({ effect: stage.id, params: paramsOf(stage.id) }); try { await navigator.clipboard.writeText(j); say('הועתק'); } catch { say(j); } };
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
  stage = STAGES.find((s) => s.id === id) || STAGES[0];
  if (!stage.song) { au.pause(); audioDriven = false; }
  if (location.hash.slice(1) !== stage.id) history.replaceState(null, '', `#${stage.id}`);
  for (const b of $('tabs').children) b.classList.toggle('on', b.dataset.id === stage.id);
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
  if (!cols && box.classList.contains('inline')) { box.classList.remove('inline'); document.querySelector('.strips').after(box); }
  box.hidden = !cols; if (!cols) return;
  const row = box.querySelector('.row');
  while (moreCv.length < k) { const f = document.createElement('figure'), c = document.createElement('canvas'); c.width = 60; c.height = 600; const cap = document.createElement('figcaption'); cap.textContent = `${moreCv.length + 2}`; f.append(c, cap); row.append(f); moreCv.push(c); }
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
/** One frame: the model, both sides, and (show) the canvases, the timeline cursor and the strip. `show` false = a replay step (seekTo). */
function frame(dt, show) {
  try {
    stepModel(dt);
    if (show) audioTick();
    if (show) meterUI();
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
    let strip = b;
    if (fold) { strip = new Uint8Array(b); for (let i = 1; i < k; i++) { const c = colBytes[i]; for (let j = 0; j < strip.length; j++) if (c[j] > strip[j]) strip[j] = c[j]; } }
    if (!show) return;
    draw(cv.current, a, pipes.current); draw(cv.proto, view === 'cols' && k > 1 ? b : strip, pipes.proto);
    drawMore(m, colBytes);
    if (held && ws?.readyState === 1 && ws.bufferedAmount < 8 * N * 3) ws.send(side === 'current' ? a : strip);
    frames++;
  } catch (e) { if (frames++ % 60 === 0) { say(`render error: ${e.message}`); console.error(e); } }
}

window.lab = { meterA: () => current?.meterStatus(), meterOf: () => sim?.meter, audio: au, beatTime, get inp() { return lastInp; }, punch: (p) => punch(p), select: (id) => selectStage(id), get held() { return held; }, get sim() { return sim; }, side: (s) => { side = s; markSide(); }, take: () => ws.send(JSON.stringify({ type: 'lab_take' })), release: () => ws.send(JSON.stringify({ type: 'lab_release' })), shout };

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
