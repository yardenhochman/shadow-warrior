// "My picks": save the tuned values to simulator/web/picks.json (through the bridge) and show what is not saved yet.
// One manager per page that owns the settings: the PC engine (js/engine.js runs its picks_save / picks_revert commands and
// publishes status() as engine_state.picks) or a local page (its own buttons call save() / revert() directly).
// Model in picks_core.js, file loading in picks_load.js, bridge side in simulator/live/picks.py.
import { PICKS, cleanPicks } from './picks_load.js';
import { buildPicks, diffPicks, targetSettings, brainEntries } from './picks_core.js';

/**
 * api: { current() -> settings, defaults() -> settings (code defaults), apply(target settings), TUNABLES, fmt(t, v),
 *        post(payload) -> Promise<result> (POST /live/picks), log(level, msg), who }
 * status(): { n (values in the picks), dirty: [changes not saved, max 60], dirtyN, saved: last save result | null }
 */
export function createPicks(api) {
  let saved = cleanPicks(PICKS);
  let last = null, busy = false;
  const cur = () => buildPicks(api.current(), api.defaults());
  const dirty = () => diffPicks(saved, cur(), api.defaults());
  return {
    get saved() { return saved; },
    status() {
      const d = dirty();
      return { n: Object.values(saved).reduce((a, g) => a + Object.keys(g).length, 0), dirtyN: d.length, dirty: d.slice(0, 60), busy, saved: last };
    },
    async save() {
      if (busy) return last;
      busy = true;
      const picks = cur();
      try {
        const res = await api.post({ picks, brain: brainEntries(api.current().cfg, api.TUNABLES, api.fmt), who: api.who || 'page' });
        if (!res?.ok) throw new Error(res?.error || 'the bridge refused the picks');
        saved = cleanPicks(picks);
        last = { ok: true, at: Date.now(), n: res.n, changes: (res.changes || []).slice(0, 60), committed: !!res.committed, commit: res.commit || null, note: res.note || '', config: !!res.config_written };
        api.log('info', `picks saved: ${res.n} values, ${(res.changes || []).length} changed, ${res.note || ''}`);
      } catch (e) {
        last = { ok: false, at: Date.now(), error: String(e?.message || e) };
        api.log('error', `saving picks failed: ${last.error}; nothing changed, the live settings stay as they are`);
      } finally { busy = false; }
      return last;
    },
    revert() {
      const n = dirty().length;
      api.apply(targetSettings(saved, api.defaults()));
      api.log('info', `picks: reverted ${n} value(s) to the saved picks`);
      return n;
    },
  };
}

/** Browser side of the save: POST to the bridge that serves this page. */
export async function postPicks(payload) {
  const r = await fetch('/live/picks', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) return { ok: false, error: j.error || `HTTP ${r.status}` };
  return j;
}
