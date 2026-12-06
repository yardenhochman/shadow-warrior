// Controls panel DOM: presets, search + tag chips, collapsible groups with master toggle and Solo,
// one row per layer (toggle, description, tags, its existing slider). The model is controls.js.
import {
  GROUPS, ITEMS, TAGS, PRESETS, presetState, activePreset, groupItems, groupStatus, setGroup, solo, isSolo,
  matches, saveState, allOn, drainText, STRENGTH_IDS, STRENGTH_MAX, gateNote, tunableShown,
} from './controls.js';
import { difficultyText } from './scoring.js';

const OPEN_KEY = 'sw-sim-controls-open-v1';
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };

/**
 * opts: { $, state, apply(state), sfx, MIX_MAX, tests{mixId->fn}, tunRow(key)->row, cfg, tunEls, TUNABLES, SECTIONS,
 *         brain, saveMix(), mic{on(), toggle()}, onVolume(mixId, v), canSave() -> false while a remote (no saving) }
 * Returns { setState(s), refresh() }.
 */
export function initControls(opts) {
  const { $, sfx, cfg, TUNABLES, SECTIONS, brain } = opts;
  let state = { ...opts.state };
  const root = $('controlsRoot');
  root.textContent = '';
  let query = '', tag = '';
  let open = { preset: true, reactions: true, music: true, ambience: false, flow: false, base: false, input: false, tuning: false };
  try { Object.assign(open, JSON.parse(localStorage.getItem(OPEN_KEY) || '{}')); } catch { /* no storage */ }
  const saveOpen = () => { try { localStorage.setItem(OPEN_KEY, JSON.stringify(open)); } catch { /* no storage */ } };

  // ---- presets
  const presetBar = el('div', 'ctlPresets');
  presetBar.setAttribute('role', 'group'); presetBar.setAttribute('aria-label', 'Quick presets');
  const presetBtns = {};
  for (const p of PRESETS) {
    const b = el('button', 'btn small ctlPreset', p.name); b.type = 'button'; b.title = p.desc; b.dataset.preset = p.id;
    b.onclick = () => commit(presetState(p.id));
    presetBtns[p.id] = b; presetBar.append(b);
  }
  const custom = el('span', 'ctlCustom', 'Custom'); custom.dataset.preset = 'custom';
  presetBar.append(custom);
  const resetBtn = el('button', 'btn small ghost', 'Reset to everything'); resetBtn.type = 'button'; resetBtn.id = 'ctlReset'; resetBtn.onclick = () => commit(allOn());
  const presetNote = el('div', 'ctlPresetNote');
  const head = el('div', 'ctlHead'); head.append(presetBar, resetBtn);

  // ---- search + tags
  const search = el('input', 'ctlSearch'); search.type = 'search'; search.id = 'ctlSearch'; search.placeholder = 'Search: heart, punch, drain, lights...';
  search.setAttribute('aria-label', 'Search controls');
  const tagBar = el('div', 'ctlTagBar'); tagBar.setAttribute('role', 'group'); tagBar.setAttribute('aria-label', 'Filter by tag');
  const tagBtns = {};
  const makeChip = (t, clickable = true) => {
    const b = el(clickable ? 'button' : 'span', 'ctlChip', t); b.dataset.tag = t;
    if (clickable) { b.type = 'button'; b.onclick = () => setTag(tag === t ? '' : t); }
    return b;
  };
  for (const t of TAGS) { const b = makeChip(t); tagBtns[t] = b; tagBar.append(b); }
  const noMatch = el('div', 'ctlNone', 'Nothing matches. Clear the search or the tag.'); noMatch.hidden = true;
  const clearBtn = el('button', 'btn small ghost', 'Clear'); clearBtn.type = 'button'; clearBtn.hidden = true;
  clearBtn.onclick = () => { search.value = ''; query = ''; setTag(''); };
  const searchRow = el('div', 'ctlSearchRow'); searchRow.append(search, clearBtn);

  root.append(head, presetNote, searchRow, tagBar);

  // ---- groups
  const groupEls = {}; // gid -> { box, body, master, soloBtn, count }
  const itemEls = {};  // item id -> { row, cb }
  const records = [];  // { node, gid, rec, section? }
  const groupsWrap = el('div', 'ctlGroups'); root.append(groupsWrap, noMatch);

  for (const g of GROUPS) {
    const box = el('section', 'ctlGroup'); box.dataset.group = g.id;
    const bar = el('div', 'ctlBar');
    const fold = el('button', 'ctlFold'); fold.type = 'button';
    const title = el('span', 'ctlTitle', g.name); const gd = el('span', 'ctlGroupDesc', g.desc);
    const tw = el('span', 'ctlTitleWrap'); tw.append(title, gd); fold.append(el('span', 'ctlChev', '▸'), tw);
    const count = el('span', 'ctlCount');
    bar.append(fold, count);
    let master = null, soloBtn = null;
    if (!g.noMaster) {
      const lab = el('label', 'toggle ctlMaster'); lab.title = `${g.name}: all on / all off`;
      master = document.createElement('input'); master.type = 'checkbox'; master.setAttribute('aria-label', `${g.name}: all on or off`);
      lab.append(master, el('span', 'sw'));
      master.onchange = () => commit(setGroup(state, g.id, master.checked));
      soloBtn = el('button', 'btn small ghost ctlSolo', 'Solo'); soloBtn.type = 'button'; soloBtn.title = `Only ${g.name} on, everything else off`;
      soloBtn.onclick = () => commit(isSolo(state, g.id) ? allOn() : solo(state, g.id));
      bar.append(soloBtn, lab);
    }
    const body = el('div', 'ctlBody');
    fold.onclick = () => { open[g.id] = !open[g.id]; saveOpen(); render(); };
    box.append(bar, body);
    groupEls[g.id] = { box, body, master, soloBtn, count, fold };
    groupsWrap.append(box);
  }

  // ---- item rows
  for (const it of ITEMS) {
    const row = el('div', 'ctlItem'); row.dataset.id = it.id;
    const lab = el('label', 'toggle'); lab.title = `${it.name} on/off`;
    const cb = document.createElement('input'); cb.type = 'checkbox'; cb.setAttribute('aria-label', `${it.name} on`);
    lab.append(cb, el('span', 'sw'));
    cb.onchange = () => commit({ ...state, [it.id]: cb.checked });
    const txt = el('div', 'ctlTxt');
    const tags = el('span', 'ctlTags'); for (const t of it.tags) tags.append(makeChip(t));
    const nm = el('div', 'ctlName'); nm.append(el('b', '', it.name), tags);
    const lightBrain = brain && it.id.startsWith('light.');
    const desc = el('small', '', lightBrain ? `${it.desc} (Brain mode: the brain draws the LEDs, this page cannot gate them.)` : it.desc);
    const gate = el('small', 'ctlGate'); gate.hidden = true; gate.style.cssText = 'display:block;color:var(--gold);margin-top:2px';
    txt.append(nm, desc, gate);
    row.append(lab, txt);
    const extra = el('div', 'ctlExtra');
    if (it.mixId) {
      const rng = document.createElement('input'); rng.type = 'range'; rng.min = 0; rng.max = opts.MIX_MAX; rng.step = 0.05; rng.setAttribute('aria-label', `${it.name} volume`);
      const val = el('span', 'mixVal');
      const show = () => { const v = sfx.mix[it.mixId].vol; rng.value = v; val.textContent = `${Math.round(v * 100)}%`; val.classList.toggle('changed', Math.abs(v - 1) > 1e-6); };
      rng.oninput = () => { opts.onVolume(it.mixId, Number(rng.value)); show(); };
      it.show = show; show();
      extra.append(rng, val);
      if (opts.tests[it.mixId]) { const bt = el('button', 'btn small ghost mixTest', '▶'); bt.type = 'button'; bt.title = `Play ${it.name}`; bt.onclick = () => { sfx.ensure(); opts.tests[it.mixId](); }; extra.append(bt); }
    }
    let strRow = null;
    if (STRENGTH_IDS.includes(it.id)) { // strength 0-200 % (100 % = today's output) and, for lights, a one-off preview
      const sr = el('div', 'ctlStr'); sr.style.cssText = 'display:grid;grid-template-columns:auto minmax(0,1fr) 42px 30px;gap:4px 8px;align-items:center;margin-top:2px';
      const rng = document.createElement('input'); rng.type = 'range'; rng.min = 0; rng.max = STRENGTH_MAX; rng.step = 0.05; rng.setAttribute('aria-label', `${it.name} strength`);
      rng.style.cssText = 'width:100%;accent-color:var(--accent)';
      const val = el('span', 'mixVal');
      const lab = el('span', '', (it.id === 'sound.heart' || it.id === 'sound.heartwarm') ? 'Beat strength' : it.strengthLabel || 'Strength'); lab.style.cssText = 'font-size:11.5px;color:var(--dim)';
      lab.title = (it.id === 'sound.heart' || it.id === 'sound.heartwarm') ? 'How hard the heartbeat thumps (volume is above). 100% = as approved' : 'How strong this light layer is. 100% = today\'s output, 0% = absent';
      const show = () => { const v = opts.strengths[it.id]; rng.value = v; val.textContent = `${Math.round(v * 100)}%`; val.classList.toggle('changed', Math.abs(v - 1) > 1e-6); };
      rng.oninput = () => { opts.onStrength(it.id, Number(rng.value)); show(); };
      sr.append(lab, rng, val);
      if (it.id.startsWith('light.')) {
        const bt = el('button', 'btn small ghost mixTest', '▶'); bt.type = 'button'; bt.title = `Play ${it.name} once on the LEDs`; bt.dataset.preview = it.id;
        bt.onclick = () => opts.previews[it.id]?.();
        if (brain) bt.disabled = true;
        sr.append(bt);
      }
      if (brain && it.id.startsWith('light.')) rng.disabled = true;
      it.showStr = show; show();
      strRow = sr; sr.style.gridColumn = '2';
    }
    if (it.select) { const s = $(it.select); if (s) { s.classList.add('ctlSelect'); extra.append(s); } }
    if (extra.childNodes.length) row.append(extra);
    if (strRow) row.append(strRow);
    if (it.preview2) { // a second one-off preview (the points bar's "Full bar moment")
      const pr = el('div', 'ctlPv2'); pr.style.cssText = 'grid-column:2;margin-top:4px';
      const bt = el('button', 'btn small ghost', `▶ ${it.preview2.name}`); bt.type = 'button'; bt.title = it.preview2.title; bt.dataset.preview = it.preview2.id;
      bt.onclick = () => opts.previews[it.preview2.id]?.();
      if (brain) bt.disabled = true;
      pr.append(bt); row.append(pr);
    }
    if (it.slider) { const tr = opts.tunRow(it.slider); tr.classList.add('ctlTun'); row.append(tr); }
    const modeRows = [];
    for (const sl of it.sliders || []) { const tr = opts.tunRow(sl.key, { name: sl.name, help: sl.help }); tr.classList.add('ctlTunNamed'); row.append(tr); if (sl.showIf) modeRows.push([sl.key, tr]); } // own name and help: several per item
    if (it.id === 'light.meter' && opts.demoRow) { const dr = opts.demoRow(); dr.classList.add('ctlDemo'); row.append(dr); } // the loudness demo buttons (shout_demo.js)
    itemEls[it.id] = { row, cb, lightBrain, gate, modeRows };
    if (lightBrain) { cb.disabled = true; row.classList.add('unavail'); }
    groupEls[it.group].body.append(row);
    records.push({ node: row, gid: it.group, rec: { name: it.name, desc: it.desc, tags: it.tags, extra: `${it.id} ${GROUPS.find((g) => g.id === it.group).name}` } });
  }

  // ---- input group (live actions, not part of presets)
  const inputG = groupEls.input.body;
  const inputRow = (id, name, desc, tagsArr, on, toggle, disabled) => {
    const row = el('div', 'ctlItem'); row.dataset.id = id;
    const lab = el('label', 'toggle'); const cb = document.createElement('input'); cb.type = 'checkbox'; cb.setAttribute('aria-label', name); cb.checked = on(); cb.disabled = !!disabled;
    lab.append(cb, el('span', 'sw'));
    cb.onchange = () => { toggle(cb.checked); cb.checked = on(); };
    const txt = el('div', 'ctlTxt'); const nm = el('div', 'ctlName'); const tg = el('span', 'ctlTags'); for (const t of tagsArr) tg.append(makeChip(t));
    nm.append(el('b', '', name), tg); txt.append(nm, el('small', '', desc)); row.append(lab, txt);
    if (disabled) row.classList.add('unavail');
    inputG.append(row);
    records.push({ node: row, gid: 'input', rec: { name, desc, tags: tagsArr, extra: id } });
    return { cb, on, row, small: txt.querySelector('small'), desc, disabled: !!disabled };
  };
  const inputs = [
    inputRow('input.mic', 'Microphone', brain ? 'Brain mode: the brain listens with its own microphone.' : 'Use the real microphone for shout detection (off = the SHOUT button and pad feed synthetic frames).', ['input', 'shout'], () => opts.mic.on(), () => opts.mic.toggle(), brain),
    inputRow('input.pad', 'Shout pad', 'Show the shout pad: hold to shout with a chosen pitch and loudness.', ['input', 'shout'], () => !$('shoutPad').hidden, (v) => { $('shoutPad').hidden = !v; }, false),
  ];

  // ---- game tuning group: featured drain row, then the existing tunables UI
  const tuneBody = groupEls.tuning.body;
  if (!brain) {
    const drainT = TUNABLES.find((t) => t.key === 'energy_decay_per_sec');
    const feat = el('div', 'ctlFeature'); feat.dataset.id = 'tuning.drain';
    feat.append(el('div', 'ctlFeatTitle', 'SHOUT bar drain'));
    const tr = opts.tunRow('energy_decay_per_sec', { name: 'Energy drain while waiting: how fast the SHOUT bar empties once you stop shouting', help: 'The SHOUT bar leaks this many points every second during warming up. Higher = it empties faster, so people must keep shouting.' });
    const read = el('div', 'ctlDrain'); read.id = 'drainReadout';
    // SHOUT difficulty: the same readout as the brain dashboard (scoring.js difficultyText = scoring.rs difficulty_readouts)
    const diff = el('div', 'ctlDrain'); diff.id = 'shoutDifficulty';
    feat.append(tr, read, diff);
    tuneBody.append(feat);
    records.push({ node: feat, gid: 'tuning', rec: { name: 'Energy drain while waiting SHOUT bar empties', desc: drainT.help, tags: ['tuning', 'shout'], extra: 'energy_decay_per_sec drain slow fast leak' } });
    const upd = () => { read.textContent = drainText(cfg.shout_bar_size, cfg.energy_decay_per_sec, cfg.time_scale); diff.textContent = `SHOUT difficulty: ${difficultyText(cfg).shout}`; };
    opts.onTunable = (k) => { if (['shout_bar_size', 'energy_decay_per_sec', 'time_scale', 'shout_points_per_sec', 'energy_curve', 'energy_top_from', 'energy_top_cost', 'shout_strong_max_mult'].includes(k)) upd(); };
    upd();
  }
  const hold = $('tunHold');
  if (hold && !brain) { while (hold.firstChild) tuneBody.append(hold.firstChild); }
  const secTag = { arena: 'flow', audio: 'shout', presence: 'input', led: 'lights', sim: '' };
  const tunRecs = [];
  if (!brain) {
    for (const row of tuneBody.querySelectorAll('.tun')) {
      if (row.closest('.ctlItem') || row.closest('.ctlFeature')) continue;
      const t = TUNABLES.find((x) => x.key === row.dataset.tkey); if (!t) continue;
      const extraTags = ['tuning', ...(secTag[t.section] ? [secTag[t.section]] : [])];
      tunRecs.push({ node: row, gid: 'tuning', rec: { name: t.name, desc: t.help, tags: extraTags, extra: `${t.key} ${SECTIONS[t.section] || ''}` } });
    }
  }
  if (brain) groupEls.tuning.box.hidden = true;

  // ---- behaviour
  function setTag(t) { tag = t; render(); }
  search.oninput = () => { query = search.value; render(); };

  function commit(next) {
    state = next; if (opts.canSave?.() !== false) saveState(state); opts.apply(state); render(); // a remote shows the engine's state: never saved as this page's own
  }

  function render() {
    for (const p of PRESETS) presetBtns[p.id].classList.toggle('on', activePreset(state) === p.id);
    const ap = activePreset(state);
    custom.classList.toggle('on', ap === 'custom');
    presetNote.textContent = ap === 'custom' ? 'Custom: you changed individual switches.' : PRESETS.find((p) => p.id === ap).desc;
    for (const t of TAGS) tagBtns[t].classList.toggle('on', tag === t);
    for (const c of root.querySelectorAll('.ctlTags .ctlChip')) c.classList.toggle('on', c.dataset.tag === tag);
    clearBtn.hidden = !(query || tag);
    const filtering = !!(query.trim() || tag);
    let anyVisible = false;
    const vis = new Map();
    for (const r of [...records, ...tunRecs]) {
      const m = matches(r.rec, query, tag);
      r.node.hidden = !m;
      if (m) vis.set(r.gid, (vis.get(r.gid) || 0) + 1);
    }
    // tunable section folds with nothing visible disappear
    for (const d of tuneBody.querySelectorAll('details.group')) d.hidden = filtering && ![...d.querySelectorAll('.tun')].some((r) => !r.hidden);
    for (const g of GROUPS) {
      const ge = groupEls[g.id]; if (brain && g.id === 'tuning') continue;
      const n = vis.get(g.id) || 0;
      const total = groupItems(g.id).length;
      ge.box.hidden = filtering && n === 0;
      if (!ge.box.hidden) anyVisible = true;
      const isOpen = filtering ? n > 0 : !!open[g.id];
      ge.body.hidden = !isOpen; ge.box.classList.toggle('collapsed', !isOpen);
      ge.fold.setAttribute('aria-expanded', String(isOpen));
      if (ge.master) {
        const st = groupStatus(state, g.id);
        ge.master.checked = st !== 'off'; ge.master.indeterminate = st === 'mixed';
        const on = groupItems(g.id).filter((i) => state[i.id]).length;
        ge.count.textContent = `${on}/${total} on`;
        ge.box.classList.toggle('allOff', st === 'off');
        ge.soloBtn.classList.toggle('on', isSolo(state, g.id));
      } else ge.count.textContent = '';
    }
    noMatch.hidden = !filtering || anyVisible;
    for (const it of ITEMS) {
      const e = itemEls[it.id]; e.cb.checked = !!state[it.id]; e.row.classList.toggle('off', !state[it.id]);
      const why = brain ? '' : gateNote(it.id, state, cfg, { sandbox: !!opts.sandbox?.() }); // switched on but doing nothing: say why
      if (e.gate.textContent !== why) e.gate.textContent = why; e.gate.hidden = !why;
      for (const [k, tr] of e.modeRows) tr.hidden = !tunableShown(k, cfg); // e.g. the mix balance only in beat mode 5
      it.show?.(); it.showStr?.();
    }
    for (const i of inputs) i.cb.checked = i.on();
    const micNote = opts.mic.remoteNote?.() || '', mic = inputs[0]; // a remote: the engine has no mic (main.js)
    mic.cb.disabled = mic.disabled || !!micNote; mic.row.classList.toggle('unavail', mic.disabled || !!micNote);
    if (mic.small.textContent !== (micNote || mic.desc)) mic.small.textContent = micNote || mic.desc;
  }

  render();
  return {
    setState(s) { state = { ...s }; render(); },
    getState: () => ({ ...state }),
    commit: (s) => commit({ ...s }), // the header's "Everything on" (js/side.js) toggles through here: one state, one save
    refresh: render,
    onTunable: (k) => { opts.onTunable?.(k); if (k === 'beat_dance' || k === 'drum_hits') render(); }, // gate notes and mode-only sliders
  };
}
