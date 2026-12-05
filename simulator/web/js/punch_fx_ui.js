// The punch effects gallery in Controls (Yarden 5.12): one row per effect with a short description, three test buttons
// (weak / medium / strong punch) and its role. Model and roles: js/punch_fx.js; drawing: BrainLeds.previewEffect.
// - Local page: a test plays on this page's LEDs (and the strip it mirrors to); a role change applies at once.
// - Remote (the PC engine drives the strip, js/remote.js): a test is the engine command {cmd: 'fxtest', id, power}, a role
//   change {cmd: 'fxrole', id, role}; the pickers show the engine's roles (engine_state.fx), a fresh pick held for 1.5 s.
import { ROLE_NAMES, ACCENT_ROLES, TEST_POWERS, GROUP_NAMES } from './punch_fx.js';

const HOLD_MS = 1500;
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };

/**
 * opts: { root, effects: PUNCH_FX catalogue, roles: PunchRoles (this page's), test(id, power) (local), setRole(id, role) (local),
 *         remote: () => RemoteMode|null, brain: bool }
 */
export function initPunchFxGallery(opts) {
  const { root, effects } = opts;
  const box = el('details', 'fxGallery'); box.id = 'fxGallery';
  const sum = el('summary', null); sum.append(el('b', null, 'Punch effects gallery'), el('small', 'fxGalNote', ` ${effects.length} effects`));
  const intro = el('p', 'fxGalIntro', 'Every punch gets the base: a flash at the hit, a rise from the bottom, the fall. From a medium punch (40) it grows festive with power: echoes, sparks and the strong colour come in gradually. Accents come after it: a strong accent after a punch of 75 or more (several rotate), a bar-full accent when the FIGHT bar fills. ▶ plays one effect on the strip, even with nobody there.');
  box.append(sum, intro);
  if (opts.brain) intro.textContent += ' Brain mode: the brain draws the LEDs, the gallery cannot play or assign here.';
  const rows = {};
  const recent = new Map(); // id -> { role, at }: a remote pick not echoed by the engine yet
  let group = null;
  for (const fx of effects) {
    if (fx.group !== group) { group = fx.group; box.append(el('h4', 'fxGalGroup', GROUP_NAMES[group] || group)); }
    const row = el('div', 'fxGalRow'); row.dataset.fx = fx.id;
    const txt = el('div', 'fxGalTxt');
    const nm = el('div', 'fxGalName'); nm.append(el('b', null, fx.name));
    if (fx.tier) nm.append(el('span', 'ctlChip', fx.tier));
    txt.append(nm, el('small', null, fx.desc));
    const btns = el('div', 'fxGalTests'); btns.setAttribute('role', 'group'); btns.setAttribute('aria-label', `Test ${fx.name}`);
    for (const [k, power] of Object.entries(TEST_POWERS)) {
      const b = el('button', 'btn small ghost fxGalTest', `▶ ${k}`); b.type = 'button'; b.dataset.power = String(power);
      b.title = `Play ${fx.name} once on the LEDs, as a ${k} punch (power ${power})`;
      b.disabled = !!opts.brain;
      b.onclick = () => test(fx.id, power);
      btns.append(b);
    }
    const sel = el('select', 'fxGalRole'); sel.setAttribute('aria-label', `${fx.name} role`);
    for (const r of fx.kind === 'base' ? ['base', 'off'] : ACCENT_ROLES) sel.add(new Option(ROLE_NAMES[r], r));
    sel.disabled = !!opts.brain;
    sel.onchange = () => setRole(fx.id, sel.value);
    row.append(txt, btns, sel);
    box.append(row);
    rows[fx.id] = { row, sel, fx };
  }
  root.append(box);

  const remote = () => { const r = opts.remote(); return r?.active ? r : null; };
  function test(id, power) {
    const r = remote();
    if (r) { r.cmd({ cmd: 'fxtest', id, power }); return; }
    opts.test(id, power);
  }
  function setRole(id, role) {
    const r = remote();
    if (r) { recent.set(id, { role, at: performance.now() }); r.cmd({ cmd: 'fxrole', id, role }); render(); return; }
    opts.setRole(id, role);
    render();
  }
  /** The roles shown: the engine's on a remote (with fresh local picks on top), else this page's. */
  function roleOf(id) {
    const r = remote();
    if (!r) return opts.roles.roleOf(id);
    const pend = recent.get(id);
    if (pend && performance.now() - pend.at < HOLD_MS) return pend.role;
    recent.delete(id);
    const st = r.state.fx;
    if (!st) return opts.roles.roleOf(id);
    if (rows[id]?.fx.kind === 'base') return st.base === id ? 'base' : 'off';
    return st.roles?.[id] || 'off';
  }
  function render() {
    let base = null;
    for (const { row, sel, fx } of Object.values(rows)) {
      const v = roleOf(fx.id);
      if (document.activeElement !== sel && sel.value !== v) sel.value = v;
      row.dataset.role = v;
      if (fx.kind === 'base' && v === 'base') base = fx.id;
    }
    // the base cannot be switched off: pick another base instead
    for (const { sel, fx } of Object.values(rows)) if (fx.kind === 'base') sel.options[1].disabled = fx.id === base;
    const n = Object.values(rows).filter((x) => x.fx.kind === 'accent' && x.row.dataset.role !== 'off').length;
    sum.querySelector('.fxGalNote').textContent = ` ${effects.length} effects, ${n} accent${n === 1 ? '' : 's'} assigned`;
  }
  setInterval(render, 400);
  render();
  return { render };
}
