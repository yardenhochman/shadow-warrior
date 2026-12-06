// Every param of every effect file the lab shows is declared in paramui.js (heading, control type, unit), declared types fit the def's range,
// pairs point at each other, names cover the modes. Run: node simulator/web/lab/test/param_ui_check.mjs
import { uiOf, namesOf, HEADINGS, toShown, fromShown, parseTyped } from '../paramui.js';
const base = new URL('../effects/', import.meta.url).href;
const bad = [], seen = { sw: 0, seg: 0, sel: 0, dual: 0, step: 0, col: 0, slider: 0 };
for (const f of ['standby', 'shout', 'fight', 'dance', 'punch', 'rise', 'ring', 'flash', 'fullstrip', 'cooldown', 'ko']) {
  const m = await import(base + f + '.js'), by = Object.fromEntries(m.params.map((d) => [d.key, d]));
  for (const d of m.params) {
    const ui = uiOf(f, d), id = `${f}.${d.key}`;
    if (!ui) { bad.push(`${id}: not declared`); continue; }
    if (!HEADINGS[ui.h]) bad.push(`${id}: heading ${ui.h}`);
    seen[ui.type]++;
    if (ui.type === 'col' !== (d.type === 'color')) bad.push(`${id}: col type vs def.type`);
    if (d.type === 'color') continue;
    if (!(d.min < d.max)) bad.push(`${id}: no range`);
    if (d.def < d.min - 1e-9 || d.def > d.max + 1e-9) bad.push(`${id}: default ${d.def} outside ${d.min}..${d.max}`);
    if (ui.type === 'sw' && !ui.on && namesOf(f, d)?.length !== undefined && namesOf(f, d).length !== 2) bad.push(`${id}: switch with ${namesOf(f, d).length} names`);
    if (ui.type === 'sw' && !(d.min === 0 && d.max === 1 && d.step === 1)) bad.push(`${id}: switch on a non 0/1 param`);
    if (ui.type === 'seg' || ui.type === 'sel') {
      const n = namesOf(f, d), cnt = Math.round((d.max - d.min) / d.step) + 1;
      if (!n || n.length !== cnt) bad.push(`${id}: ${cnt} modes but names ${JSON.stringify(n)}`);
      if (ui.type === 'seg' && cnt > 4) bad.push(`${id}: ${cnt} modes as radio`);
    }
    if (ui.type === 'dual') {
      const o = by[ui.pair], uo = o && uiOf(f, o);
      if (!o || uo?.type !== 'dual' || uo.pair !== d.key) bad.push(`${id}: pair ${ui.pair} does not point back`);
      else if (uo.scale !== ui.scale || uo.unit !== ui.unit || uo.h !== ui.h) bad.push(`${id}: pair differs in unit / heading`);
    }
    if (ui.type === 'step' && !(d.step === 1)) bad.push(`${id}: stepper needs step 1`);
    const v = d.def, r = fromShown(toShown(v, ui, d), ui, d);
    if (Math.abs(r - v) > Math.max(1e-6, d.step * 0.51)) bad.push(`${id}: default ${v} does not survive the shown number (${r})`);
  }
}
// typed text: only a plain number may commit (the old code turned 'abc' / '' / '-' into 0 and wiped a tuned value)
{
  const ui = { scale: 100, unit: '%' }, d = { min: 0, max: 1, step: 0.01 };
  for (const t of ['abc', '', '  ', '-', '.', 'NaN', 'Infinity', '12abc', '1e', '--5', '5.5.5']) if (fromShown(t, ui, d) !== null) bad.push(`typed "${t}" must be rejected (got ${fromShown(t, ui, d)})`);
  for (const [t, v] of [['60', 0.6], [' 60 ', 0.6], ['60%', 0.6], ['5000', 1], ['-7', 0], ['.5', 0.01], ['12.5', 0.13]]) if (Math.abs(fromShown(t, ui, d) - v) > 1e-9) bad.push(`typed "${t}" should give ${v} (got ${fromShown(t, ui, d)})`);
  if (parseTyped(null) !== null) bad.push('parseTyped(null)');
}
console.log(JSON.stringify(seen));
if (bad.length) { console.log(bad.join('\n')); process.exit(1); }
console.log('ok   param_ui_check: every param is declared');
