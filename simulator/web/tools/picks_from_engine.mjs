// Seed or refresh simulator/web/picks.json from a running PC engine, without sending it any command:
//   node simulator/web/tools/picks_from_engine.mjs [--engine http://127.0.0.1:8091] [--post http://127.0.0.1:8767] [--set cfg.beat_dance=2 ...] [--skip ctl] [--dry]
// Reads GET <engine>/live/engine (cfg, ctl, str, mix, leds), builds the picks (only values that differ from the code
// defaults) and POSTs them to <post>/live/picks (default: the same bridge), which writes picks.json, edits brain-rs/config.yaml
// and commits unless that bridge runs with --no-picks-commit. --dry prints the picks only.
import { TUNABLES, defaults, formatValue } from '../js/config.js';
import { ITEM_IDS, allOn, STRENGTH_IDS, defaultStrengths } from '../js/controls.js';
import { MIX_DEFAULT } from '../js/sfx.js';
import { buildPicks, brainEntries } from '../js/picks_core.js';

const argv = process.argv.slice(2);
const opt = (n, d) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : d; };
const engine = opt('--engine', 'http://127.0.0.1:8091').replace(/\/$/, '');
const post = opt('--post', engine).replace(/\/$/, '');
const st = await (await fetch(`${engine}/live/engine`)).json();
if (!st.cfg || !st.ctl) throw new Error('the engine has not published its settings yet');

const cur = {
  cfg: Object.fromEntries(TUNABLES.map((t) => [t.key, st.cfg[t.key] ?? t.def])),
  ctl: Object.fromEntries(ITEM_IDS.map((id) => [id, st.ctl[id] ?? allOn()[id]])),
  str: Object.fromEntries(STRENGTH_IDS.map((id) => [id, st.str?.[id] ?? 1])),
  vol: Object.fromEntries(Object.entries(MIX_DEFAULT()).map(([id, m]) => [id, st.mix?.[id]?.vol ?? m.vol])),
  prefs: st.leds?.pin ? { brainPreset: st.leds.pin } : {},
};
for (let i = 0; i < argv.length; i++) if (argv[i] === '--set') { // --set cfg.beat_dance=2
  const [path, raw] = argv[i + 1].split('='), [g, k] = path.split('.');
  cur[g][k] = raw === 'true' ? true : raw === 'false' ? false : Number.isNaN(Number(raw)) ? raw : Number(raw);
}
const def = {
  cfg: defaults(), ctl: allOn(), str: defaultStrengths(),
  vol: Object.fromEntries(Object.entries(MIX_DEFAULT()).map(([id, m]) => [id, m.vol])), prefs: { brainPreset: 'random', impact: 'current', fightOpen: 'blast' },
};
const picks = buildPicks(cur, def);
for (let i = 0; i < argv.length; i++) if (argv[i] === '--skip') delete picks[argv[i + 1]]; // e.g. ctl while a Plan step has the Controls switched
console.log(JSON.stringify(picks, null, 2));
if (argv.includes('--dry')) process.exit(0);
const r = await fetch(`${post}/live/picks`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ picks, brain: brainEntries(cur.cfg, TUNABLES, formatValue), who: 'seed' }) });
const res = await r.json();
console.log(r.status, JSON.stringify({ ...res, changes: `${res.changes?.length ?? 0} changes` }));
process.exit(r.ok && res.ok ? 0 : 1);
