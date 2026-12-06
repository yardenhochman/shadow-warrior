// The lab's param controls and cards (Yarden 6.12: "easier to arrange each effect, fun, not only sliders"). DOM only; what a param looks like comes from
// paramui.js (declared per key), where its value lives from the caller (`acc`), so the same cards serve every tab, the punch layers and the effects table.
//
//   card({ id, title, tech?, items, acc, onChange?, summary?, extraTop?, extraBottom?, idPrefix?, open }) -> { el, refresh() }
//     items: [{ fx, d, label? }]  the param defs the card holds (fx = the effect file the stored value belongs to)
//     acc:   { get(fx) -> the file's current params, put(fx, key, v) -> store the value (the caller decides every file it is written to), say(msg) }
//   row(item, ctx) -> the labelled control of ONE param (used by card, and alone for the few params that sit outside a card)
//   filterCards(root, query) hides the cards / rows that do not match the search text.
// Every control has a >= 40px touch target, writes only through acc.put and repaints from acc.get, so a value changed on the other device (store.js) shows
// after the next refresh() without rebuilding anything the person is touching.
import { HEADINGS, HEADING_ORDER, uiOf, namesOf, toShown, fromShown, showText, differs, splitLabel } from './paramui.js';

export const PALETTE = [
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
const LRI = '⁦', PDI = '⁩';
const el = (tag, cls, parent, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; parent?.append(e); return e; };
const btn = (cls, text, parent, title) => { const b = el('button', cls, parent, text); b.type = 'button'; if (title) { b.title = title; b.setAttribute('aria-label', title); } return b; };
/** The open palettes survive a rebuild of the page (the other device changed a value) */
export const openCols = new Set();

/** An item's resolved look: the def, its paramui entry (throws when a param is not declared: the check catches that, the page must not hide a param silently) and its names. */
export function itemOf(fx, d, extra = {}) {
  const ui = uiOf(fx, d); if (!ui) throw new Error(`param ${fx}.${d.key} is not declared in paramui.js`);
  const l = splitLabel(extra.label ?? d.label);
  return { fx, d, ui, name: l.name, note: l.note, tech: l.tech, names: ui.names, ...extra };
}
const sceneNote = (it) => [it.d.help, it.note && `(${it.note})`].filter(Boolean);

// ---------------------------------------------------------------- the controls: each returns { el, sync(v) }
function switchCtl(it, c) {
  const b = btn('swt', '', null); b.setAttribute('role', 'switch'); b.setAttribute('aria-label', it.d.label); if (c.id) b.id = c.id;
  el('span', 'knob', b);
  b.onclick = () => c.commit(it, c.val(it) > 0 ? 0 : 1);
  const sync = (v) => { b.setAttribute('aria-checked', String(v > 0)); b.classList.toggle('on', v > 0); };
  if (!it.names || it.ui.on) return { el: b, sync };
  // a two-name choice (my own colour / the scene's ...) is a switch that names its state next to it
  const w = el('div', 'swn'), t = el('span', 'swstate'); w.append(b, t);
  return { el: w, sync: (v) => { sync(v); t.textContent = it.names[v > 0 ? 1 : 0] ?? ''; } };
}
/** Typed text of a number box: a plain number commits (clamped, snapped by `commit`), anything else puts the stored value back. Enter commits and keeps the focus in the box. */
function typed(n, it, c, commit, shown) {
  const apply = () => { const v = fromShown(n.value, it.ui, it.d); if (v == null) n.value = shown(); else commit(v); };
  n.onchange = apply;
  n.onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); apply(); n.value = shown(); n.select(); } };
}
function segCtl(it, c) {
  const w = el('div', 'segc'); w.setAttribute('role', 'radiogroup'); w.setAttribute('aria-label', it.d.label); if (c.id) w.id = c.id;
  const bs = it.names.map((n, i) => { const b = btn('segb', n, w); b.setAttribute('role', 'radio'); b.dataset.v = String(it.d.min + i * it.d.step); b.onclick = () => c.commit(it, it.d.min + i * it.d.step); return b; });
  // radiogroup pattern: only the chosen one is a tab stop, the arrows move and choose
  w.onkeydown = (e) => {
    const d = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key]; if (!d) return;
    e.preventDefault(); const i = bs.indexOf(document.activeElement); if (i < 0) return;
    const j = (i + d + bs.length) % bs.length; c.commit(it, it.d.min + j * it.d.step); bs[j].focus();
  };
  return { el: w, sync: (v) => { let any = false; bs.forEach((b) => { const on = Math.abs(Number(b.dataset.v) - v) < 1e-9; any ||= on; b.setAttribute('aria-checked', String(on)); b.classList.toggle('on', on); b.tabIndex = on ? 0 : -1; }); if (!any) bs[0].tabIndex = 0; } };
}
function selCtl(it, c) {
  const s = el('select', 'sel'); s.setAttribute('aria-label', it.d.label); if (c.id) s.id = c.id;
  it.names.forEach((n, i) => { const o = el('option', null, s, n); o.value = String(it.d.min + i * it.d.step); });
  s.onchange = () => c.commit(it, Number(s.value));
  return { el: s, sync: (v) => { s.value = String(v); } };
}
/** An editable number with the unit after it: typed text is parsed in the shown scale (% of a fraction ...), clamped and snapped to the def. */
function numBox(it, c, parent) {
  const w = el('span', 'numbox', parent), n = el('input', 'num', w); n.type = 'text'; n.inputMode = 'decimal'; n.setAttribute('aria-label', `${it.d.label}: ערך`);
  if (it.ui.unit) el('span', 'unit', w, it.ui.unit);
  typed(n, it, c, (v) => c.commit(it, v), () => toShown(c.val(it), it.ui, it.d));
  return { w, n, sync: (v) => { if (document.activeElement !== n) n.value = toShown(v, it.ui, it.d); } };
}
function sliderCtl(it, c) {
  const w = el('div', 'sldc'), r = el('input', it.ui.flags.includes('hue') ? 'rng hue' : 'rng', w);
  r.type = 'range'; r.min = it.d.min; r.max = it.d.max; r.step = it.d.step; r.setAttribute('aria-label', it.d.label); if (c.id) r.id = c.id;
  const nb = numBox(it, c, w);
  r.oninput = () => c.commit(it, Number(r.value));
  return { el: w, sync: (v) => { r.value = v; r.style.setProperty('--p', `${((v - it.d.min) / (it.d.max - it.d.min)) * 100}%`); nb.sync(v); } };
}
function stepCtl(it, c) {
  const w = el('div', 'stp'), m = btn('stpb', '−', w, 'פחות'), n = el('input', 'num', w), p = btn('stpb', '+', w, 'יותר');
  n.type = 'text'; n.inputMode = 'numeric'; n.setAttribute('aria-label', it.d.label); if (c.id) n.id = c.id;
  if (it.ui.unit) el('span', 'unit', w, it.ui.unit);
  const go = (v) => c.commit(it, Math.min(it.d.max, Math.max(it.d.min, v)));
  m.onclick = () => go(c.val(it) - it.d.step); p.onclick = () => go(c.val(it) + it.d.step);
  typed(n, it, c, go, () => String(c.val(it)));
  return { el: w, sync: (v) => { if (document.activeElement !== n) n.value = v; m.disabled = v <= it.d.min; p.disabled = v >= it.d.max; } };
}
/** ONE range control for a pair of keys (from .. to): two thumbs on one track; the thumb you push past the other one moves it along. */
function dualCtl(a, b, c) {
  const [lo, hi] = a.d.def <= b.d.def ? [a, b] : [b, a];
  const min = Math.min(lo.d.min, hi.d.min), max = Math.max(lo.d.max, hi.d.max), step = Math.min(lo.d.step, hi.d.step);
  const w = el('div', 'dualc'), tr = el('div', 'dtrack', w), fill = el('div', 'dfill', tr);
  const mkR = (it) => { const r = el('input', 'rng dr', tr); r.type = 'range'; r.min = min; r.max = max; r.step = step; r.setAttribute('aria-label', it.d.label); if (c.id(it)) r.id = c.id(it); return r; };
  const rl = mkR(lo), rh = mkR(hi);
  const nums = el('div', 'dnums', w), nl = numBox(lo, c, nums); el('span', 'dash', nums, '–'); const nh = numBox(hi, c, nums);
  const clamp = (it, v) => Math.min(it.d.max, Math.max(it.d.min, it.d.min + Math.round((v - it.d.min) / it.d.step) * it.d.step));
  const move = (it, v) => {   // `it` goes to v; the other one is pushed when v crosses it
    const mine = it === lo, other = mine ? hi : lo, ov = c.val(other);
    v = Number(clamp(it, v).toFixed(6));
    const cross = mine ? v > ov : v < ov;
    if (cross) { const nv = Number(clamp(other, v).toFixed(6)); c.commit(other, nv, true); v = mine ? Math.min(v, nv) : Math.max(v, nv); }
    c.commit(it, v);
  };
  rl.oninput = () => move(lo, Number(rl.value)); rh.oninput = () => move(hi, Number(rh.value));
  for (const [it, nb] of [[lo, nl], [hi, nh]]) typed(nb.n, it, c, (v) => move(it, v), () => toShown(c.val(it), it.ui, it.d));
  return { el: w, items: [lo, hi], sync: () => {
    const a1 = c.val(lo), b1 = c.val(hi);
    rl.value = a1; rh.value = b1; nl.sync(a1); nh.sync(b1);
    const pc = (v) => `${((v - min) / (max - min)) * 100}%`, l = Math.min(a1, b1), h = Math.max(a1, b1);
    fill.style.left = pc(l); fill.style.width = `${((h - l) / (max - min)) * 100}%`;
    rl.style.zIndex = a1 >= (min + max) / 2 ? 3 : 2; rh.style.zIndex = a1 >= (min + max) / 2 ? 2 : 3;   // the thumb that can still move away is on top
  } };
}
/** A swatch that opens the palette (collapsed by default). */
function colCtl(it, c) {
  const w = el('div', 'colc'), head = el('div', 'colhead', w), sw = btn('colsw', '', head); sw.setAttribute('aria-expanded', 'false'); sw.setAttribute('aria-label', `${it.d.label}: בחירת צבע`); if (c.id) sw.id = c.id;
  const chipEl = el('i', 'chip big', sw), hex = el('span', 'hex', sw), caret = el('span', 'caret', sw, '▾');
  const panel = el('div', 'palpanel', w); panel.hidden = true;
  const free = el('input', 'cfree', panel); free.type = 'color'; free.setAttribute('aria-label', `${it.d.label}: צבע חופשי`);
  const set = (col) => c.commit(it, col);
  free.oninput = () => set(free.value);
  const rows = [];
  for (const [title, list] of PALETTE) {
    el('div', 'cptitle', panel, title);
    const row = el('div', 'swrow', panel);
    for (const [col, n] of list) { const b = btn('sw', '', row, n); b.dataset.c = col; b.style.background = col; el('span', null, b, n); b.onclick = () => set(col); rows.push(b); }
  }
  const key = `${it.fx}.${it.d.key}`;
  const openIt = (o) => { panel.hidden = !o; sw.setAttribute('aria-expanded', String(o)); caret.textContent = o ? '▴' : '▾'; if (o) openCols.add(key); else openCols.delete(key); };
  sw.onclick = () => openIt(panel.hidden); openIt(openCols.has(key));
  return { el: w, sync: (v) => { chipEl.style.background = v; hex.textContent = v; free.value = v; for (const b of rows) b.classList.toggle('on', b.dataset.c === v); } };
}

// ---------------------------------------------------------------- one param row
/** The labelled control of one param. ctx = { acc, commit(item, v, quiet), val(item), id(item), row registry }. Returns { el, sync(), items }. */
function paramRow(it, ctx, pairItem) {
  const c = { commit: ctx.commit, val: ctx.val, id: pairItem ? ctx.id : ctx.id(it) };
  const ctl = pairItem ? dualCtl(it, pairItem, c) : { sw: switchCtl, seg: segCtl, sel: selCtl, step: stepCtl, col: colCtl }[it.ui.type]?.(it, c) || sliderCtl(it, c);
  const items = pairItem ? ctl.items : [it];
  const row = el('div', `prm t-${pairItem ? 'dual' : it.ui.type}`); row.dataset.key = it.d.key; if (pairItem) row.dataset.keys = `${ctl.items[0].d.key} ${ctl.items[1].d.key}`;
  row.dataset.s = `${items.map((x) => `${x.name} ${x.d.key} ${x.tech}`).join(' ')} ${pairItem ? pairItem.name : ''}`.toLowerCase();
  const head = el('div', 'plabel', row), tt = el('span', 'ptitle', head);
  const nameOf = pairItem ? (ctl.items[0].name === ctl.items[1].name ? ctl.items[0].name : `${ctl.items[0].name} · ${ctl.items[1].name}`) : it.name;
  el('span', 'pname', tt, nameOf);
  el('small', 'tech', tt, pairItem ? `${ctl.items[0].d.key} · ${ctl.items[1].d.key}` : it.d.key);
  const help = items.flatMap((x) => sceneNote(x)), more = items.flatMap((x) => (x.d.moreList ? x.d.moreList : x.d.more ? [x.d.more] : []));
  let helpEl = null;
  if (help.length || more.length) {
    const ib = btn('pinfo', 'ⓘ', head, 'הסבר'); ib.setAttribute('aria-expanded', 'false');
    helpEl = el('div', 'phelp', row); helpEl.hidden = true;
    for (const t of help) el('p', null, helpEl, t);
    if (more.length) { const ul = el('ul', null, helpEl); for (const t of more) el('li', null, ul, t); }
    ib.onclick = () => { helpEl.hidden = !helpEl.hidden; ib.setAttribute('aria-expanded', String(!helpEl.hidden)); ib.classList.toggle('on', !helpEl.hidden); };
  }
  const defTxt = !pairItem && it.ui.type !== 'col' ? ` (${it.ui.type === 'seg' || it.ui.type === 'sel' || (it.ui.type === 'sw' && it.names) ? it.names?.[Math.round((it.d.def - it.d.min) / it.d.step)] ?? it.d.def : it.ui.type === 'sw' ? (it.d.def > 0 ? 'דולק' : 'כבוי') : showText(it.d.def, it.ui, it.d)})` : '';
  const rs = btn('prst', '↺', head, `חזרה לברירת המחדל${defTxt}`); rs.hidden = true;
  rs.onclick = () => { for (const x of items) ctx.commit(x, x.d.def, true); ctx.after(); };
  const body = el('div', 'pctl', row); body.append(ctl.el);
  const sync = () => {
    if (pairItem) ctl.sync(); else ctl.sync(ctx.val(it));
    const ch = items.some((x) => differs(ctx.val(x), x.d)); row.classList.toggle('chg', ch); rs.hidden = !ch;
    const p = ctx.acc.get(it.fx);
    row.hidden = !items.every((x) => (!x.d.when || x.d.when(p)) && (!x.show || x.show(ctx.acc)));
  };
  return { el: row, sync, items, ctl };
}

// ---------------------------------------------------------------- the card
/** A card: header (name, one-line summary, how many differ from the default, on/off switch, expand) and a body of the params under fixed headings. */
export function card(spec) {
  const { acc } = spec, byKey = new Map(), cache = new Map();
  const items = spec.items.map((x) => (x.ui ? x : itemOf(x.fx, x.d, x)));
  const read = (fx) => { if (!cache.has(fx)) cache.set(fx, acc.get(fx)); return cache.get(fx); };
  const ctx = {
    acc, id: (it) => (spec.idOf ? spec.idOf(it) : spec.idPrefix ? `${spec.idPrefix}${it.d.key}` : ''), val: (it) => read(it.fx)[it.d.key],
    commit: (it, v, quiet) => {
      const wasRaw = it.d.type === 'color' ? v : Number(v);
      acc.put(it.fx, it.d.key, wasRaw);
      if (!quiet) {   // a colour pick can set other params (picking the rise's own colour turns "my own colour" on)
        cache.clear();
        const imp = it.d.onPick?.(acc.get(it.fx)), diff = imp && Object.entries(imp).filter(([k, x]) => acc.get(it.fx)[k] !== x);
        if (diff?.length) { for (const [k, x] of diff) acc.put(it.fx, k, x); acc.say?.(`${it.name}: ${diff.map(([k, x]) => `${items.find((q) => q.fx === it.fx && q.d.key === k)?.name ?? k} → ${x}`).join(', ')}`); }
        ctx.after();
      }
    },
    after: () => { cache.clear(); refresh(); spec.onChange?.(); },
  };
  const root = el('section', 'pcard'); if (spec.id) root.id = spec.id; if (spec.cls) root.classList.add(spec.cls);
  const open = spec.open ?? { has: () => false, add() {}, delete() {} };
  const head = el('div', 'chead', root), tog = btn('ctog', '', head), tl = el('span', 'ctitle', tog);
  el('span', 'chev', tog, '▸');
  el('span', 'cname', tl, spec.title); if (spec.tech) el('small', 'tech', tl, spec.tech);
  const sum = el('span', 'csum', tog), badge = el('span', 'cbadge', head); badge.hidden = true;
  const onIt = items.find((x) => x.ui.on && x.ui.type === 'sw');
  let onCtl = null;
  if (onIt) { onCtl = switchCtl(onIt, { commit: ctx.commit, val: ctx.val, id: spec.onId || ctx.id(onIt) }); onCtl.el.classList.add('hdrsw'); onCtl.el.dataset.key = onIt.d.key; head.append(onCtl.el); onCtl.el.setAttribute('aria-label', `${spec.title}: דולק / כבוי`); }
  const body = el('div', 'cbody', root);
  const setOpen = (o) => { root.classList.toggle('open', o); tog.setAttribute('aria-expanded', String(o)); if (o) open.add(spec.id || spec.title); else open.delete(spec.id || spec.title); };
  tog.onclick = () => setOpen(!root.classList.contains('open'));
  const tools = el('div', 'ctools', body), resetAll = btn('creset', 'אפס את הכרטיס', tools); resetAll.hidden = true;
  resetAll.onclick = () => { for (const x of items) if (differs(ctx.val(x), x.d)) ctx.commit(x, x.d.def, true); ctx.after(); };
  spec.extraTop?.(body);
  // rows under their headings, in the heading order; a pair of keys is ONE row at the place of its first key
  const rest = items.filter((x) => x !== onIt), done = new Set(), rows = [];
  const groups = new Map(HEADING_ORDER.map((h) => [h, []]));
  for (const x of rest) {
    if (done.has(x)) continue; done.add(x);
    const pair = x.ui.type === 'dual' ? rest.find((q) => !done.has(q) && q.fx === x.fx && q.d.key === x.ui.pair) : null;
    if (pair) done.add(pair);
    const r = paramRow(x, ctx, pair || null);
    if (!pair && x.ui.type === 'dual') { const solo = paramRow({ ...x, ui: { ...x.ui, type: 'slider' } }, ctx, null); rows.push(solo); groups.get(x.ui.h).push(solo); continue; }   // the partner lives in another card
    rows.push(r); groups.get(x.ui.h).push(r);
  }
  const used = [...groups].filter(([, g]) => g.length), grpEls = [];
  for (const [h, g] of used) {
    const ge = el('div', 'pgrp', body); ge.dataset.h = h;
    if (used.length > 1) el('h6', 'pgh', ge, HEADINGS[h]);
    for (const r of g) ge.append(r.el);
    grpEls.push(ge);
  }
  spec.extraBottom?.(body);
  root.dataset.s = `${spec.title} ${spec.tech || ''}`.toLowerCase();
  const refresh = () => {
    cache.clear();
    if (onCtl) onCtl.sync(ctx.val(onIt));
    for (const r of rows) r.sync();
    for (const g of grpEls) g.hidden = ![...g.querySelectorAll('.prm')].some((r) => !r.hidden && !r.classList.contains('nomatch'));
    root.classList.toggle('allhid', !items.some((x) => !x.show || x.show(acc)));   // a card none of whose params matters now (the full-strip detail while the dance grows "like the game")
    const n = items.filter((x) => differs(ctx.val(x), x.d)).length;
    badge.hidden = !n; badge.textContent = `${n} שונו`; badge.title = `${n} פרמטרים שונים מברירת המחדל`; resetAll.hidden = !n;
    root.classList.toggle('isoff', !!onIt && !(ctx.val(onIt) > 0)); root.classList.toggle('hasdiff', n > 0);
    const S = (spec.summary || (() => autoSummary(items, ctx)))();
    sum.replaceChildren(...S.chips.map((c) => { const i = el('i', 'chip'); i.style.background = c; return i; }), document.createTextNode(S.text || ''));
  };
  for (const r of rows) for (const x of r.items) byKey.set(`${x.fx}.${x.d.key}`, r);
  setOpen(open.has(spec.id || spec.title) || !!spec.startOpen);
  refresh();
  return { el: root, refresh, items, setOpen, ctx };
}
/** The collapsed card's line: the ranges (from..to), the chosen modes and the colours, so the card reads without opening it. */
function autoSummary(items, ctx) {
  const ranges = [], modes = [], chips = [], seen = new Set();
  for (const x of items) {
    const v = ctx.val(x);
    if (x.ui.type === 'col') { if (chips.length < 4) chips.push(v); continue; }
    if (x.ui.on || seen.has(x)) continue;
    if (x.ui.type === 'dual') {
      const o = items.find((q) => q.fx === x.fx && q.d.key === x.ui.pair); if (!o || seen.has(o)) continue; seen.add(o);
      const [lo, hi] = x.d.def <= o.d.def ? [x, o] : [o, x];
      ranges.push(`${LRI}${toShown(ctx.val(lo), lo.ui, lo.d)}–${toShown(ctx.val(hi), hi.ui, hi.d)}${hi.ui.unit && hi.ui.unit !== '%' ? ` ${hi.ui.unit}` : hi.ui.unit}${PDI}`);
    } else if (x.ui.type === 'seg' || x.ui.type === 'sel') modes.push(x.names[Math.round((v - x.d.min) / x.d.step)] ?? '');
  }
  const parts = [...ranges.slice(0, 2), ...modes.slice(0, ranges.length ? 1 : 2)];
  if (!parts.length) for (const s of items.filter((x) => !x.ui.on && (x.ui.type === 'slider' || x.ui.type === 'step')).slice(0, 2)) parts.push(`${s.name} ${LRI}${showText(ctx.val(s), s.ui, s.d)}${PDI}`);
  return { text: parts.filter(Boolean).join(' · '), chips };
}

/** A single param outside any card (a labelled control with the same look). */
export function row(it, acc, onChange, idPrefix = '') {
  const ctx = { acc, id: (x) => (idPrefix ? `${idPrefix}${x.d.key}` : ''), val: (x) => acc.get(x.fx)[x.d.key], commit: (x, v) => { acc.put(x.fx, x.d.key, Number(v)); r.sync(); onChange?.(); }, after: () => { r.sync(); onChange?.(); } };
  const r = paramRow(it, ctx, null); r.sync(); return r;
}

// ---------------------------------------------------------------- search
/** Hide the cards and rows that do not match `q` (Hebrew label or key); an active search opens the matching cards. Returns how many cards match. */
export function filterCards(root, q) {
  q = (q || '').trim().toLowerCase(); let shown = 0;
  for (const c of root.querySelectorAll('.pcard')) {
    const tm = !q || (c.dataset.s || '').includes(q); let any = false;
    for (const r of c.querySelectorAll('.prm')) { const m = !q || tm || r.dataset.s.includes(q); r.classList.toggle('nomatch', !m); if (m) any = true; }
    for (const g of c.querySelectorAll('.pgrp')) g.hidden = ![...g.querySelectorAll('.prm')].some((r) => !r.hidden && !r.classList.contains('nomatch'));
    const vis = tm || any; c.hidden = !vis; c.classList.toggle('qopen', !!q && vis); if (vis && !c.classList.contains('allhid')) shown++;
  }
  let m = root.querySelector('.pnomatch');
  if (!m) { m = el('p', 'pnomatch'); m.setAttribute('role', 'status'); root.append(m); }
  root.classList.toggle('nomatchall', !!q && !shown);
  m.hidden = !(q && !shown); m.textContent = q ? `לא נמצא פרמטר ל-"${q}"` : '';
  return shown;
}
