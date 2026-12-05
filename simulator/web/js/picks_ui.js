// The "my picks" bar: a saved/unsaved line, "Save my picks", "Revert to saved" and the change list; plus a dot on the
// Controls tab when the live settings differ from picks.json. Works on a remote (reads engine_state.picks, sends the
// picks_save / picks_revert commands) and on a local page (calls the manager directly).
import { changeLine } from './picks_core.js';

const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };

/**
 * opts: { roots: [element], tab: tab button | null,
 *         status() -> picks status or null (no engine support), save() -> Promise|void, revert() -> void, sentCmd: boolean (remote: results arrive via status) }
 */
export function initPicksUi(opts) {
  const bars = opts.roots.filter(Boolean).map((root) => {
    const box = el('div', 'picksBar');
    const line = el('span', 'picksLine');
    const save = el('button', 'btn small picksSave', 'Save my picks'); save.type = 'button';
    save.title = 'Keep the values you tuned (settings, switches, strengths, volumes, preset): saved to picks.json in the repo and committed, so a new profile or machine starts from them';
    const revert = el('button', 'btn small ghost picksRevert', 'Revert to saved'); revert.type = 'button';
    revert.title = 'Put every value back to what picks.json says';
    const more = el('details', 'picksMore'); const sum = el('summary', null, 'What changed'); const list = el('ul', 'picksList'); more.append(sum, list);
    box.append(line, save, revert, more);
    root.prepend(box);
    return { box, line, save, revert, more, list, sum };
  });
  const dot = opts.tab ? el('span', 'picksDot') : null;
  if (dot) { dot.hidden = true; dot.title = 'Unsaved changes: the live values differ from your saved picks'; opts.tab.append(dot); }

  let pending = null; // { since, savedAt }: a save sent to the engine, waiting for its result
  const doSave = async () => {
    const st = opts.status();
    pending = { since: performance.now(), savedAt: st?.saved?.at || 0 };
    const r = await opts.save();
    if (r) pending = null; // local page: the result is in hand
    render();
  };
  const doRevert = () => { opts.revert(); render(); };
  for (const b of bars) { b.save.onclick = doSave; b.revert.onclick = doRevert; }

  function render() {
    const st = opts.status();
    for (const b of bars) b.box.hidden = !st;
    if (dot) dot.hidden = !st || !st.dirtyN;
    if (!st) return;
    if (pending && (st.saved?.at || 0) !== pending.savedAt) pending = null;
    const waiting = pending && performance.now() - pending.since < 10000;
    if (pending && !waiting) pending = null;
    const s = st.saved;
    let text;
    if (waiting || st.busy) text = 'Saving...';
    else if (s && !s.ok) text = `Save failed: ${s.error}`;
    else if (st.dirtyN) text = `${st.dirtyN} unsaved change${st.dirtyN === 1 ? '' : 's'}`;
    else text = `All saved (${st.n} picked value${st.n === 1 ? '' : 's'})`;
    if (!waiting && !st.busy && s?.ok && !st.dirtyN) text += s.committed ? `, committed ${s.commit}` : s.note ? `: ${s.note}` : '';
    const lines = st.dirty.map((c) => `unsaved: ${changeLine(c)}`);
    if (s?.ok) for (const c of s.changes) lines.push(`saved: ${changeLine(c)}`);
    for (const b of bars) {
      b.line.textContent = text; b.line.classList.toggle('dirty', !!st.dirtyN); b.line.classList.toggle('bad', !!(s && !s.ok && !st.busy));
      b.save.disabled = !!(waiting || st.busy);
      b.revert.disabled = !st.dirtyN;
      b.more.hidden = !lines.length;
      b.list.replaceChildren(...lines.map((l) => el('li', null, l)));
    }
  }
  setInterval(render, 400);
  render();
  return { render };
}
