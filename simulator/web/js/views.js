// Page layout (Yarden 4.12: "the simulator's display is a mess"; "it should help me examine each
// area of the app separately"). One page, several views, so the music and the game keep running
// when you switch:
//  - The left column (scene, the buttons under it, LED columns) is the arena's output and stays in
//    every view. The scene and the LED columns fold away; each view remembers its own folds.
//  - The right column shows one view: Arena (the whole game), Plan (guided steps, plan.js), Music, Punch, Shout, Heartbeat,
//    Game flow, All controls.
//  - Shared panels (Controls, Arena status, Event log) are single DOM nodes that move into the
//    active view's matching [data-slot]. Area views show only their part of the Controls panel;
//    "All controls" shows all of it, with presets and search.
// The view comes from #<view> in the URL (?focus=music opens Music), else the last one used.
import { TUNABLES } from './config.js';

export const VIEWS = ['arena', 'plan', 'music', 'punch', 'shout', 'ambience', 'flow', 'controls'];
const VIEW_KEY = 'sw-sim-view-v1', FOLD_KEY = 'sw-sim-folds-v1';
// Folded by default (true = hidden); the user's own choice per view wins.
const FOLD_DEFAULTS = { music: { scene: true }, plan: { scene: true } };

// Which rows of the Controls panel each area view shows. A row is described by its group
// (closest .ctlGroup), its tag chips, and for tunables the config section.
const SECTION_OF = Object.fromEntries(TUNABLES.map((t) => [t.key, t.section]));
const FILTERS = {
  music: (r) => r.group === 'music',
  punch: (r) => r.tags.includes('punch'),
  shout: (r) => r.tags.includes('shout') || r.section === 'audio',
  ambience: (r) => r.group === 'ambience',
  flow: (r) => r.group === 'flow' || r.group === 'base' || (r.group === 'shoutmeter' && r.tags.includes('flow')) || (r.group === 'tuning' && r.section !== 'audio' && !r.tags.includes('shout')),
};

const load = (k, d) => { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } };
const store = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* no storage */ } };

export function initViews({ onChange } = {}) {
  const body = document.body;
  const tabs = [...document.querySelectorAll('#viewTabs button.viewTab')];
  const shared = { controls: document.getElementById('controlsPanel'), status: document.getElementById('statusPanel'), log: document.getElementById('logPanel'), pad: document.getElementById('shoutPad') };
  let folds = load(FOLD_KEY, {});
  let current = null;

  const foldOf = (view, part) => folds[view]?.[part] ?? FOLD_DEFAULTS[view]?.[part] ?? false;
  const renderFolds = () => {
    for (const btn of document.querySelectorAll('.foldBtn[data-fold]')) {
      const part = btn.dataset.fold, hidden = foldOf(current, part);
      const target = document.getElementById(part === 'scene' ? 'sceneBody' : 'ledBody');
      target.hidden = hidden;
      btn.setAttribute('aria-expanded', String(!hidden));
      btn.textContent = hidden ? (part === 'scene' ? 'Show arena' : 'Show') : (part === 'scene' ? 'Hide arena' : 'Hide');
      btn.closest('.stageCard, .panel')?.classList.toggle('folded', hidden);
    }
  };
  for (const btn of document.querySelectorAll('.foldBtn[data-fold]')) {
    btn.onclick = () => {
      const part = btn.dataset.fold;
      folds = { ...folds, [current]: { ...folds[current], [part]: !foldOf(current, part) } };
      store(FOLD_KEY, folds); renderFolds();
      window.dispatchEvent(new Event('resize')); // the scene canvas sizes itself on resize
    };
  }

  /** Mark the Controls rows outside this view (class viewOut); null = show all. */
  function filterControls(view) {
    const root = shared.controls; if (!root) return;
    const keep = FILTERS[view] || null;
    root.classList.toggle('areaView', !!keep);
    // a search or tag left in All controls would hide this view's rows, and its box is hidden here
    const clear = root.querySelector('.ctlSearchRow button');
    if (keep && clear && !clear.hidden) clear.click();
    for (const n of root.querySelectorAll('.viewOut')) n.classList.remove('viewOut');
    if (!keep) return;
    const rowOf = (node) => ({
      group: node.closest('.ctlGroup')?.dataset.group || '',
      tags: [...node.querySelectorAll('.ctlChip[data-tag]')].map((c) => c.dataset.tag).concat(node.dataset.id === 'tuning.drain' ? ['shout'] : []),
      section: node.dataset.tkey ? SECTION_OF[node.dataset.tkey] : null,
    });
    // rows: Controls items, featured rows, and loose tunables (not the slider inside an item)
    const rows = [...root.querySelectorAll('.ctlItem, .ctlFeature, .tun[data-tkey]')].filter((n) => !(n.matches('.tun') && n.closest('.ctlItem, .ctlFeature')));
    for (const n of rows) if (!keep(rowOf(n))) n.classList.add('viewOut');
    for (const d of root.querySelectorAll('details.group')) if (![...d.querySelectorAll('.tun[data-tkey]')].some((t) => !t.closest('.viewOut'))) d.classList.add('viewOut');
    for (const g of root.querySelectorAll('.ctlGroup')) if (![...g.querySelectorAll('.ctlItem, .ctlFeature, .tun[data-tkey]')].some((n) => !n.closest('.viewOut'))) g.classList.add('viewOut');
    // export, fidelity fixes: Game flow only
    for (const n of root.querySelectorAll('.ctlTunTools, .ctlFid, .yamlBox')) if (view !== 'flow') n.classList.add('viewOut');
  }

  function show(view, { push = true } = {}) {
    view = String(view || '').toLowerCase();
    if (!VIEWS.includes(view)) { view = 'arena'; push = true; } // an unknown #hash is replaced, not kept
    if (push && location.hash !== `#${view}`) history.replaceState(null, '', `${location.pathname}${location.search}#${view}`);
    if (view === current) return;
    const prev = current; current = view;
    body.dataset.view = view;
    for (const t of tabs) { const on = t.dataset.view === view; t.classList.toggle('on', on); if (on) t.setAttribute('aria-current', 'page'); else t.removeAttribute('aria-current'); }
    const pane = document.getElementById(`view-${view}`);
    for (const v of document.querySelectorAll('.view')) v.hidden = v !== pane;
    for (const [name, node] of Object.entries(shared)) {
      const slot = pane.querySelector(`[data-slot="${name}"]`);
      if (node && slot) slot.append(node);
    }
    filterControls(view);
    renderFolds();
    store(VIEW_KEY, view);
    window.dispatchEvent(new Event('resize'));
    onChange?.(view, prev);
  }
  for (const t of tabs) t.onclick = () => show(t.dataset.view);
  window.addEventListener('hashchange', () => show(location.hash.slice(1), { push: false }));

  const fromUrl = location.hash.slice(1).toLowerCase() || (new URLSearchParams(location.search).get('focus') === 'music' ? 'music' : '');
  show(VIEWS.includes(fromUrl) ? fromUrl : load(VIEW_KEY, 'arena'), { push: !!location.hash || VIEWS.includes(fromUrl) });
  return { show, get current() { return current; }, refilter: () => filterControls(current) };
}
