// LED effects lab (Yarden 6.12): each stage of the strip on its own, A = today's look (the engine's Rust/wasm renderer, js/brainleds.js),
// B = a JS proto file (effects/<stage>.js) that hot-reloads on save. Both are previewed through the bridge's pipeline (pipeline.js);
// "Take over strip" sends the chosen side to the real strip through the bridge while the game is held (bridge.py Hub lab_*).
// README.md in this folder: how to run it, add an effect, and port a proto to brain-rs/led.
import { StripPipe, toBytes } from './pipeline.js';
import { Current } from './current.js';
import { SCENES } from './fxlib.js';
import { defaults } from '../js/config.js';
import { scorePunch, energyCurveGain } from '../js/scoring.js';

const $ = (id) => document.getElementById(id);
const N = 180;
const FPS = 30;
const STAGES = [
  { id: 'standby', label: 'STANDBY', kind: 'standby' },
  { id: 'shout', label: 'SHOUT', kind: 'shout', scene: true },
  { id: 'fight', label: 'FIGHT ביט', kind: 'punch', scene: true, song: true },
  { id: 'punch', label: 'מכה', kind: 'punch', scene: true, song: true },
  { id: 'rise', label: 'עלייה/ירידה', kind: 'punch', scene: true },
  { id: 'fullstrip', label: 'פס מלא', kind: 'punch', scene: true, song: true },
  { id: 'flash', label: 'הבזק', kind: 'punch' },
  { id: 'cooldown', label: 'COOLDOWN', kind: 'cooldown' },
  { id: 'ko', label: 'K.O.', kind: 'ko', scene: true, song: true },
];
// proto files each stage needs (punch composes three others)
const DEPS = { punch: ['punch', 'fight', 'rise', 'flash'] };
const store = { get(k) { try { return JSON.parse(localStorage.getItem(k)); } catch { return null; } }, set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* not kept */ } } };
const say = (m) => { $('msg').textContent = m; console.log(`[lab] ${m}`); };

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
function resetSim() {
  current?.free();
  current = new Current(stage.id, cfg, ctl, stage.scene ? scene : null);
  for (const k of Object.keys(states)) states[k] = {};
  sim = { t: 0, elapsed0: 0, punches: [], id: 0, shouts: [], energy: 0, level: 0, shoutUntil: -1, quiet: 9, fullAt: null, auto: false, autoPower: 55, nextAuto: 0, coolT0: 0, coolSpeed: 1, beatT0: 0, manual: false };
}
function punch(power) {
  const sc = scorePunch(cfg, power, 1);
  sim.punches.push({ id: ++sim.id, t: sim.t, power, intensity: sc.intensity, strong: sc.strong, festive: sc.festive });
  if (sim.punches.length > 16) sim.punches.shift();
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
      sim.energy = Math.min(1, sim.energy + (cfg.shout_points_per_sec ?? 100) * sim.mult * energyCurveGain(gcfg, sim.energy) * dt / (cfg.energy_bar_size ?? 1000));
      sim.level = 0.55 + 0.25 * Math.sin(sim.t * 9) ** 2;
      if (!sim.lastDet || sim.t - sim.lastDet > 0.3) { sim.lastDet = sim.t; sim.shouts.push({ id: ++sim.id, intensity: 0.7 + 0.3 * (sim.mult - 1) }); if (sim.shouts.length > 8) sim.shouts.shift(); }
      if (sim.energy >= 0.999) { sim.energy = 1; sim.fullAt = sim.t; }
    } else {
      sim.quiet += dt; sim.level = Math.max(0, sim.level - dt * 4);
      if (sim.quiet > (cfg.shout_drain_grace_sec ?? 0.7)) sim.energy = Math.max(0, sim.energy - (cfg.energy_decay_per_sec ?? 200) * dt / (cfg.energy_bar_size ?? 1000));
    }
    const el = $('in-energy'); if (el && document.activeElement !== el) { el.value = sim.energy; el.parentElement.querySelector('output').textContent = sim.energy.toFixed(2); }
  }
  if (sim.auto && sim.t >= sim.nextAuto) { sim.nextAuto = sim.t + 1; punch(sim.autoPower); }
}
function inputsNow(dt) {
  const coolDur = Math.max(1, cfg.cooldown_duration_sec ?? 30);
  const inp = {
    n: N, dt, t: sim.t, elapsed: sim.t - sim.elapsed0, energy: sim.energy, level: sim.level, shouts: sim.shouts, punches: sim.punches,
    beat: { grid: songFile ? grids[songFile] : null, t: sim.t - sim.beatT0 }, progress: Math.min(1, ((sim.t - sim.coolT0) * sim.coolSpeed) / coolDur),
    scene, pipe: snapPipe, cfg,
  };
  inp.sub = (name, t, out, opts = {}) => {
    const m = protos[name]?.mod; if (!m) return null;
    const si = { ...inp, p: paramsOf(name), state: (states[name] ??= {}) };
    if (opts.probe && m.colour) return m.colour(t, si);
    m.render(t, si, out || new Float32Array(N * 3));
    return null;
  };
  return inp;
}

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
    else if (m.type === 'engine_state' && m.cfg) { cfg = { ...defaults(), ...m.cfg }; if (m.ctl) ctl = m.ctl; }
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
function colorPick(parent, { label, def, value }, onInput) {
  const w = document.createElement('div'); w.className = 'cpick';
  const head = document.createElement('div'); head.className = 'cphead';
  const name = document.createElement('span'); name.textContent = label;
  const free = document.createElement('input'); free.type = 'color'; free.value = value ?? def;
  const hex = document.createElement('output'); hex.textContent = free.value;
  head.append(name, hex, free); w.append(head);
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
function slider(parent, { key, label, min, max, step, def, value }, onInput, id) {
  const w = document.createElement('label'); w.className = 'slider';
  const s = document.createElement('span'); s.textContent = label;
  const o = document.createElement('output'); o.textContent = String(value ?? def);
  const i = document.createElement('input'); i.type = 'range'; i.min = min; i.max = max; i.step = step; i.value = value ?? def; if (id) i.id = id;
  i.oninput = () => { o.textContent = i.value; onInput(Number(i.value)); };
  w.append(s, o, i); parent.append(w); return i;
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
  s.value = value; s.onchange = () => onChange(s.value); l.append(s); parent.append(l);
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
  if (o.auto) { sim.auto = true; sim.nextAuto = 0; }
  if (stage.kind === 'cooldown' && Number.isFinite(o.progress)) { const d = Math.max(1, cfg.cooldown_duration_sec ?? 30); sim.coolT0 = -o.progress * d; }
}
function buildInputs() {
  const box = $('inputs'); box.textContent = ''; const o = ins();
  if (stage.scene) select(box, 'סצנה', Object.entries(SCENES).map(([k, v]) => [k, v.label]), scene, (v) => { scene = v; store.set('swlab:scene', v); resetSim(); });
  if (stage.song) select(box, 'שיר (גריד ביט)', [['', '— ללא —'], ...Object.keys(grids).map((f) => [f, f.replace(/\.mp3$/, '')])], songFile || '', (v) => { songFile = v || null; store.set('swlab:song', songFile); sim.beatT0 = sim.t; });
  if (stage.kind === 'standby') buttons(box, [['התחל נשימה מחדש', () => { sim.elapsed0 = sim.t; }]]);
  if (stage.kind === 'shout') {
    slider(box, { label: 'מילוי הבר', min: 0, max: 1, step: 0.01, def: 0, value: o.energy ?? 0 }, (v) => { sim.manual = true; sim.energy = v; sim.fullAt = null; saveIn('energy', v); }, 'in-energy');
    const g = gameOf();
    slider(box, { label: 'משחקיות: הקטע העליון של הבר מתחיל ב- (energy_top_from)', min: 0.5, max: 1, step: 0.01, def: 0.9, value: g.energy_top_from }, (v) => saveGame('energy_top_from', v));
    slider(box, { label: 'משחקיות: כמה פעמים יותר צעקה בקטע העליון (energy_top_cost, 1 = כמו השאר)', min: 1, max: 10, step: 0.1, def: 3, value: g.energy_top_cost }, (v) => saveGame('energy_top_cost', v));
    slider(box, { label: 'עוצמת קול (meter)', min: 0, max: 1, step: 0.01, def: 0, value: o.level ?? 0 }, (v) => { sim.level = v; saveIn('level', v); });
    buttons(box, [
      ['צעקה 1 ש׳', () => shout(1, 1)], ['צעקה 3 ש׳', () => shout(3, 1)], ['צעקה חזקה עד הסוף', () => shout(30, 2)], ['איפוס', () => { sim.energy = 0; sim.shoutUntil = -1; sim.fullAt = null; sim.manual = false; saveIn('energy', 0); }],
    ]);
  }
  if (stage.kind === 'punch' || stage.kind === 'ko') {
    buttons(box, [[' 30', () => punch(30)], [' 55', () => punch(55)], [' 80', () => punch(80)], [' 95', () => punch(95)]]);
    const auto = buttons(box, [[`מכה כל שנייה: ${sim.auto ? 'פועל' : 'כבוי'}`, () => { sim.auto = !sim.auto; saveIn('auto', sim.auto); auto.firstChild.textContent = `מכה כל שנייה: ${sim.auto ? 'פועל' : 'כבוי'}`; auto.firstChild.classList.toggle('on', sim.auto); sim.nextAuto = sim.t; }]]);
    select(box, 'עוצמה אוטומטית', [['30', '30'], ['55', '55'], ['80', '80'], ['95', '95']], String(sim.autoPower), (v) => { sim.autoPower = Number(v); saveIn('autoPower', sim.autoPower); });
    auto.firstChild.classList.toggle('on', sim.auto);
  }
  if (stage.kind === 'ko') buttons(box, [['K.O.!', () => punch(95)]]);
  if (stage.kind === 'cooldown') {
    buttons(box, [['התחל מחדש', () => { sim.coolT0 = sim.t; sim.elapsed0 = sim.t; }], ['×1', () => { rebase(1); }], ['×5', () => { rebase(5); }]]);
    slider(box, { label: 'התקדמות', min: 0, max: 1, step: 0.01, def: 0, value: o.progress ?? 0 }, (v) => { const d = Math.max(1, cfg.cooldown_duration_sec ?? 30); sim.coolT0 = sim.t - (v * d) / sim.coolSpeed; saveIn('progress', v); });
  }
}
function rebase(sp) { const d = Math.max(1, cfg.cooldown_duration_sec ?? 30), p = Math.min(1, ((sim.t - sim.coolT0) * sim.coolSpeed) / d); sim.coolSpeed = sp; sim.coolT0 = sim.t - (p * d) / sp; }
function shout(sec, mult) { sim.manual = false; sim.fullAt = null; sim.mult = mult; sim.shoutUntil = sim.t + sec; }

const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
// ---------------------------------------------------------------- timing tab: every effect's range on one bar-fill axis
// meta.timeline rows: { label, from, to, peak?, on?, point? } name param keys; dragging a handle writes the same stored
// params the sliders use (so the effect tabs show the new values), snapping to other handles so one effect can end where
// another starts. The strip under the rows is the bar fill, with the current fill as a moving cursor.
let tlCursor = null;
function timeline(box, name, defs) {
  const rows = protos[name].mod.meta.timeline, def = Object.fromEntries(defs.map((d) => [d.key, d]));
  const get = () => paramsOf(name);
  const set = (k, v) => { const s = store.get(`swlab:p:${name}`) || {}; s[k] = v; store.set(`swlab:p:${name}`, s); };
  const wrap = document.createElement('div'); wrap.className = 'tl'; box.append(wrap);
  const help = document.createElement('p'); help.className = 'muted'; help.textContent = 'קו לבן = התחלה וסוף (תופסים מלמעלה). עיגול ● = שיא (תופסים מלמטה). ידית נצמדת לקצה של אפקט אחר כשהיא קרובה. שורה כתומה = פועלת עכשיו. הפס התחתון: מלאות הבר.';
  wrap.append(help);
  const guide = document.createElement('div'); guide.className = 'tl-guide'; guide.hidden = true;
  const area = document.createElement('div'); area.className = 'tl-area'; wrap.append(area); area.append(guide);
  const handles = [];
  const draw = () => {
    const p = get();
    for (const r of rows) {
      const on = r.on ? p[r.on] > 0 : true, a = r.point ? 1 : p[r.from], b = r.point || !r.to ? 1 : p[r.to];
      r.el.classList.toggle('off', !on);
      r.bar.style.left = `${a * 100}%`; r.bar.style.width = `${Math.max(0, b - a) * 100}%`; r.bar.style.transform = a > 0.98 ? 'translateX(-6px)' : '';
      r.val.textContent = r.point ? 'בבר מלא' : `${Math.round(a * 100)}–${Math.round(b * 100)}%${r.peak ? ` · שיא ${Math.round(p[r.peak] * 100)}%` : ''}`;
      for (const h of r.hs) h.el.style.left = `${p[h.key] * 100}%`;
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
    for (const [key, kind] of [[r.from, 'from'], ...(r.to ? [[r.to, 'to']] : []), ...(r.peak ? [[r.peak, 'peak']] : [])]) {
      const h = document.createElement('div'); h.className = `tl-h ${kind}`; track.append(h);
      const hd = { key, kind, el: h, row: r }; r.hs.push(hd); handles.push(hd);
      h.addEventListener('pointerdown', (e) => {
        e.preventDefault(); h.setPointerCapture(e.pointerId);
        const move = (ev) => {
          const rect = track.getBoundingClientRect(), d = def[key];
          let v = clamp((ev.clientX - rect.left) / rect.width, d.min, d.max);
          // snap to other rows' handles within 1.5 % of the bar
          let snap = null;
          for (const o of handles) if (o.row !== r) { const ov = get()[o.key]; if (Math.abs(ov - v) < 0.015) { v = ov; snap = ov; } }
          if (snap == null) v = Math.round(v / d.step) * d.step;
          const p = get();
          if (kind === 'from') v = Math.min(v, p[r.peak] ?? 1, p[r.to] ?? 1);
          if (kind === 'to') v = Math.max(v, p[r.peak] ?? 0, p[r.from]);
          if (kind === 'peak') v = clamp(v, p[r.from], p[r.to]);
          set(key, +v.toFixed(3));
          guide.hidden = false; guide.style.left = `calc((100% - var(--tl-lab)) * ${v})`; guide.classList.toggle('snap', snap != null);
          draw();
        };
        const up = () => { h.removeEventListener('pointermove', move); h.removeEventListener('pointerup', up); h.removeEventListener('pointercancel', up); guide.hidden = true; };
        h.addEventListener('pointermove', move); h.addEventListener('pointerup', up); h.addEventListener('pointercancel', up);
      });
    }
  }
  // the bar fill under the rows
  const row = document.createElement('div'); row.className = 'tl-row';
  const lab = document.createElement('div'); lab.className = 'tl-label'; lab.textContent = 'מלאות הבר';
  const track = document.createElement('div'); track.className = 'tl-track tl-fill';
  const cur = document.createElement('div'); cur.className = 'tl-cur'; track.append(cur);
  for (const t of [0, 25, 50, 75, 100]) { const m = document.createElement('span'); m.className = 'tl-tick'; m.style.left = `${t}%`; m.textContent = `${t}%`; track.append(m); }
  row.append(lab, track); area.append(row);
  tlCursor = (x) => {
    if (!cur.isConnected) { tlCursor = null; return; }
    cur.style.left = `${x * 100}%`;
    const p = get();   // light up the rows whose effect runs at the current fill
    for (const r of rows) { const a = r.point ? 0.999 : p[r.from], b = r.point || !r.to ? 1 : p[r.to]; r.el.classList.toggle('live', (r.on ? p[r.on] > 0 : true) && x >= a && x <= b); }
  };
  draw();
}

function buildParams() {
  const box = $('params'); box.textContent = '';
  const name = stage.id, defs = protos[name]?.mod.params || [], vals = paramsOf(name);
  $('fxFile').textContent = `effects/${name}.js`;
  $('stageTitle').textContent = protos[name]?.mod.meta?.title || stage.label;
  $('stageNote').textContent = protos[name]?.mod.meta?.note || '';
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
  for (const d of defs) { if (pick !== 'הכול' && d.group !== pick) continue; if (pick === 'הכול' && d.group && d.group !== group) { group = d.group; const h = document.createElement('h4'); h.className = 'pgroup'; h.textContent = group; box.append(h); } (d.type === 'color' ? colorPick : slider)(box, { ...d, value: vals[d.key] }, (v) => { const s = store.get(`swlab:p:${name}`) || {}; s[d.key] = v; const imp = d.onPick?.(paramsOf(name)); const changed = imp && Object.entries(imp).some(([k, x]) => paramsOf(name)[k] !== x); Object.assign(s, imp || {}); store.set(`swlab:p:${name}`, s); if (changed) { buildParams(); say(`${d.label.split(' (')[0]}: ${Object.entries(imp).map(([k, x]) => `${defs.find((q) => q.key === k)?.label.split(' (')[0] ?? k} → ${x}`).join(', ')}`); } }); }
  if (!defs.length) box.textContent = 'This effect declares no params.';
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
function drawMore(m, inp, b) {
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
  const p = paramsOf(stage.id);
  for (let i = 0; i < k; i++) {
    let bytes = b;
    if (p.stripVar !== 0) {
      const o = new Float32Array(N * 3);
      try { m.render(sim.t, { ...inp, col: i + 1, shared: (states[`${stage.id}@shared`] ??= {}), p, state: (states[`${stage.id}#${i + 2}`] ??= {}) }, o); } catch { /* shown for column 1 */ }
      bytes = toBytes(o);
    }
    draw(moreCv[i], bytes, pipes.proto);
  }
}

// ---------------------------------------------------------------- the loop
let last = performance.now(), acc = 0, frames = 0;
function loop(now) {
  requestAnimationFrame(loop);
  acc += now - last; last = now;
  if (acc < 1000 / FPS - 1 || !sim) return;
  const dt = Math.min(0.1, acc / 1000); acc = 0;
  try {
    stepModel(dt);
    tlCursor?.(sim.energy);
    const inp = inputsNow(dt);
    const a = current.render(sim.t, inp);
    const out = new Float32Array(N * 3), m = protos[stage.id]?.mod;
    if (m) { try { m.render(sim.t, { ...inp, col: 0, shared: (states[`${stage.id}@shared`] ??= {}), p: paramsOf(stage.id), state: (states[stage.id] ??= {}) }, out); } catch (e) { if (frames % 60 === 0) say(`proto error: ${e.message}`); } }
    const b = toBytes(out);
    draw(cv.current, a, pipes.current); draw(cv.proto, b, pipes.proto);
    drawMore(m, inp, b);
    if (held && ws?.readyState === 1 && ws.bufferedAmount < 8 * N * 3) ws.send(side === 'current' ? a : b);
    frames++;
  } catch (e) { if (frames++ % 60 === 0) { say(`render error: ${e.message}`); console.error(e); } }
}

window.lab = { punch: (p) => punch(p), select: (id) => selectStage(id), get held() { return held; }, get sim() { return sim; }, side: (s) => { side = s; markSide(); }, take: () => ws.send(JSON.stringify({ type: 'lab_take' })), release: () => ws.send(JSON.stringify({ type: 'lab_release' })), shout };

const src = await loadCfg();
try { const r = await fetch('/music/beats.json', { cache: 'no-store' }); if (r.ok) grids = await r.json(); } catch { /* no grids */ }
if (!songFile || !grids[songFile]) songFile = Object.keys(grids)[0] || null;
buildTabs(); markSide(); connect();
for (const id of ['asStrip', 'bagIn']) { const v = store.get(`swlab:${id}`); if (typeof v === 'boolean') $(id).checked = v; $(id).addEventListener('change', () => store.set(`swlab:${id}`, $(id).checked)); }
await selectStage(location.hash.slice(1) || store.get('swlab:stage') || '');
say(`tunables: ${src}${current.error ? ` · wasm failed: ${current.error}` : ''}`);
requestAnimationFrame(loop);
