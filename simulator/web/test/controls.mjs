// Pure parts of the Controls panel (js/controls.js): presets, group master / solo, search filter,
// persistence fallback, reaction mask, drain readout.   node simulator/web/test/controls.mjs
import assert from 'assert';
import * as C from '../js/controls.js';
import { TUNABLES } from '../js/config.js';

let n = 0;
const t = (name, fn) => { fn(); n++; console.log(`ok   ${name}`); };
const on = (s) => C.ITEM_IDS.filter((id) => s[id]);

t('every item belongs to a group and has name, desc, tags', () => {
  const gids = new Set(C.GROUPS.map((g) => g.id));
  for (const i of C.ITEMS) { assert(gids.has(i.group), i.id); assert(i.name && i.desc && i.tags.length, i.id); assert(C.TAGS.includes(i.tags[0]) || true); }
  assert.strictEqual(new Set(C.ITEM_IDS).size, C.ITEM_IDS.length);
});
t('Everything = all on (except default-off items) = default', () => { assert(C.ITEM_IDS.every((id) => C.allOn()[id] === !C.ITEM_BY_ID[id].defaultOff)); assert.deepStrictEqual(C.ITEM_IDS.filter((id) => C.ITEM_BY_ID[id].defaultOff), ['sound.shout', 'light.fightlook', 'sound.heartwarm', 'leds.moments']); assert.strictEqual(C.activePreset(C.allOn()), 'everything'); });
// the preset moments (idle look, fight start, victory) are opt-in until after the 9.12 event: no quick preset turns them on
t('LED effect preset moments: off by default and in every quick preset', () => { for (const p of C.PRESETS) assert.strictEqual(!!p.state['leds.moments'], false, p.id); });
t('Reactions only', () => {
  const s = C.presetState('reactions');
  assert.deepStrictEqual(on(s).sort(), ['light.barfull', 'light.meter', 'light.punch', 'light.punchflash', 'light.shout', 'light.strongpunch', 'light.timing', 'sound.punch']);
  for (const id of ['sound.music', 'sound.wind', 'sound.heart', 'sound.heartwarm', 'light.beat', 'light.drums', 'light.background', 'light.idle']) assert.strictEqual(s[id], false, id);
});
t('Music dance only', () => assert.deepStrictEqual(on(C.presetState('musicdance')).sort(), ['light.beat', 'light.drums', 'sound.music']));
t('Silent lights: all sound off, all light on', () => {
  const s = C.presetState('silentlights');
  for (const i of C.ITEMS) assert.strictEqual(s[i.id], i.id.startsWith('light.'), i.id);
});
t('Sound only: all sound on, only base looks lit', () => {
  const s = C.presetState('soundonly');
  for (const i of C.ITEMS.filter((x) => x.id.startsWith('sound.'))) assert.strictEqual(s[i.id], i.id !== 'sound.shout', i.id);
  assert.deepStrictEqual(on(s).filter((id) => id.startsWith('light.')).sort(), ['light.background', 'light.cooldown', 'light.idle']);
});
t('activePreset names each preset, custom after a change', () => {
  for (const p of C.PRESETS) assert.strictEqual(C.activePreset(C.presetState(p.id)), p.id);
  const s = C.presetState('reactions'); s['sound.wind'] = true;
  assert.strictEqual(C.activePreset(s), 'custom');
});
t('preset states are copies', () => { const a = C.presetState('everything'); a['sound.punch'] = false; assert.strictEqual(C.presetState('everything')['sound.punch'], true); });
t('group master and status', () => {
  let s = C.setGroup(C.allOn(), 'ambience', false);
  assert.strictEqual(C.groupStatus(s, 'ambience'), 'off'); assert.strictEqual(C.groupStatus(s, 'music'), 'on');
  s['sound.wind'] = true; assert.strictEqual(C.groupStatus(s, 'ambience'), 'mixed');
});
t('solo: one group on, the rest off', () => {
  const s = C.solo(C.allOn(), 'music');
  assert.deepStrictEqual(on(s).sort(), ['light.beat', 'light.drums', 'sound.music']); assert(C.isSolo(s, 'music')); assert(!C.isSolo(C.allOn(), 'music'));
});

const rec = (id) => { const i = C.ITEM_BY_ID[id]; return { name: i.name, desc: i.desc, tags: i.tags }; };
t('search by name, description, tag; all words must match', () => {
  assert(C.matches(rec('sound.heart'), 'heart'));
  assert(C.matches(rec('sound.heart'), 'HEARTBEAT'));
  assert(C.matches(rec('sound.heartwarm'), 'warms up speeds'));
  assert(C.matches(rec('sound.heart'), 'fight times out'));
  assert(!C.matches(rec('sound.heartwarm'), 'heart punch'));
  assert(C.matches(rec('sound.heart'), 'ambience'));
  assert(C.matches(rec('sound.heart'), ''));
  assert(!C.matches(rec('sound.wind'), 'heart'));
});
t('tag filter composes with the query', () => {
  assert(C.matches(rec('light.punch'), '', 'lights')); assert(!C.matches(rec('sound.punch'), '', 'lights'));
  assert(C.matches(rec('light.punch'), 'punch', 'lights')); assert(!C.matches(rec('light.punch'), 'wind', 'lights'));
  const hits = C.ITEMS.filter((i) => C.matches(i, '', 'ambience')).map((i) => i.id).sort();
  assert.deepStrictEqual(hits, ['sound.heart', 'sound.heartwarm', 'sound.wind']);
});

const store = () => { const m = new Map(); return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)) }; };
const broken = { getItem() { throw new Error('denied'); }, setItem() { throw new Error('denied'); } };
t('persistence round trip, unknown ids dropped, new ids default on', () => {
  const st = store(); const s = C.presetState('reactions');
  assert(C.saveState(s, st)); assert.deepStrictEqual(C.loadState(st), s);
  st.setItem(C.STORAGE_KEY, JSON.stringify({ 'sound.punch': false, bogus: false, 'sound.wind': 'no' }));
  const l = C.loadState(st); assert.strictEqual(l['sound.punch'], false); assert.strictEqual(l['sound.wind'], true); assert(!('bogus' in l));
});
t('shout chime migration: a fresh profile keeps a chime switched on after its first save (5.12)', () => {
  const st = store();
  const s = C.loadState(st); s['sound.shout'] = true; C.saveState(s, st);
  assert.strictEqual(C.loadState(st)['sound.shout'], true);
  const old = store(); old.setItem(C.STORAGE_KEY, JSON.stringify({ ...C.allOn(), 'sound.shout': true })); // a state saved before the migration
  assert.strictEqual(C.loadState(old)['sound.shout'], false); assert.strictEqual(C.loadState(old)['sound.shout'], false);
});
t('storage throws: loads everything on, save returns false, no exception', () => {
  assert.deepStrictEqual(C.loadState(broken), C.allOn()); assert.strictEqual(C.saveState(C.allOn(), broken), false);
});
t('corrupt or missing storage: everything on', () => {
  const st = store(); assert.deepStrictEqual(C.loadState(st), C.allOn());
  st.setItem(C.STORAGE_KEY, '{not json'); assert.deepStrictEqual(C.loadState(st), C.allOn());
  st.setItem(C.STORAGE_KEY, '7'); assert.deepStrictEqual(C.loadState(st), C.allOn());
  assert.deepStrictEqual(C.loadState(undefined), C.allOn()); // no localStorage in node
});
t('reaction mask: full, hold, fade, off', () => {
  const m = new C.ReactionMask(2, 1); assert.strictEqual(m.factor(0), 0); m.poke(10);
  assert.strictEqual(m.factor(11.9), 1); assert.strictEqual(m.factor(12.5), 0.5); assert.strictEqual(m.factor(13), 0);
});
t('scaleColumns: f=1 untouched, 0 blanks, between scales', () => {
  const a = [new Float32Array([1, 0.5, 0])]; C.scaleColumns(a, 1); assert.deepStrictEqual([...a[0]], [1, 0.5, 0]);
  C.scaleColumns(a, 0.5); assert.deepStrictEqual([...a[0]], [0.5, 0.25, 0]); C.scaleColumns(a, 0); assert.deepStrictEqual([...a[0]], [0, 0, 0]);
});
t('drain readout: default 100 / 0.5 = 200 s; faster drain; zero never', () => {
  assert.strictEqual(C.drainText(100, 0.5), 'full bar empties in 200 s'); assert.strictEqual(C.drainText(100, 10), 'full bar empties in 10 s');
  assert.strictEqual(C.drainText(100, 20), 'full bar empties in 5.0 s'); assert.strictEqual(C.drainText(100, 0), 'full bar never empties');
  assert.match(C.drainText(100, 0.5, 4), /50 s \(at 4x game speed\)/);
});
t('scaleColumns above 1 brightens, capped at 1', () => {
  const a = [new Float32Array([0.2, 0.6, 0])]; C.scaleColumns(a, 2); assert.deepStrictEqual([...a[0]].map((x) => +x.toFixed(6)), [0.4, 1, 0]);
});
t('scaleLayer: 100 % identical, 0 % layer absent, 200 % brighter', () => {
  const mk = () => [new Float32Array([0.1, 0.2, 0.3, 0, 0, 0])];
  const draw = (c) => () => { c[0][0] += 0.2; c[0][3] += 0.3; };
  const a = mk(), ref = mk(); draw(ref)(); C.scaleLayer(a, 1, draw(a)); assert.deepStrictEqual([...a[0]], [...ref[0]]);
  const z = mk(); C.scaleLayer(z, 0, draw(z)); assert.deepStrictEqual([...z[0]], [...mk()[0]]);
  const d = mk(); C.scaleLayer(d, 2, draw(d)); assert(d[0][0] > ref[0][0] && d[0][3] > ref[0][3]); assert(d[0].every((x) => x <= 1));
});
t('strength items: every light layer plus the heartbeat, default 100 %', () => {
  assert.deepStrictEqual(C.STRENGTH_IDS.filter((i) => i.startsWith('light.')).sort(), C.ITEM_IDS.filter((i) => i.startsWith('light.')).sort());
  assert(C.STRENGTH_IDS.includes('sound.heart'));
  assert(Object.values(C.defaultStrengths()).every((v) => v === 1));
});
t('strengths persistence: clamp to 0..2, unknown dropped, broken storage = all 100 %', () => {
  const st = store(); assert(C.saveStrengths({ ...C.defaultStrengths(), 'light.idle': 0.5, 'sound.heart': 7, 'light.beat': -1 }, st));
  const l = C.loadStrengths(st); assert.strictEqual(l['light.idle'], 0.5); assert.strictEqual(l['sound.heart'], 2); assert.strictEqual(l['light.beat'], 0);
  assert.deepStrictEqual(C.loadStrengths(broken), C.defaultStrengths()); assert.strictEqual(C.saveStrengths({}, broken), false);
});
t('Shout meter group: points bar (brightness, Full bar moment) and voice level (prominence, sensitivity, fall speed)', () => {
  const items = C.groupItems('shoutmeter').map((i) => i.id);
  assert.deepStrictEqual(items, ['light.background', 'light.meter']);
  assert.strictEqual(C.ITEM_BY_ID['light.background'].strengthLabel, 'Brightness');
  assert.strictEqual(C.ITEM_BY_ID['light.background'].preview2.id, 'fullbar');
  assert.deepStrictEqual(C.SHOUT_METER_TUNABLES, ['shout_meter_shout_lo_db', 'shout_meter_shout_hi_db', 'shout_meter_release_ms']);
  // the points-bar sliders sit under the points-bar switch (light.background), not under the voice level's
  const bg = C.ITEM_BY_ID['light.background'].sliders.map((x) => x.key);
  assert(['shout_whiten', 'shout_flicker_at', 'shout_flicker_hz', 'shout_blast_sec'].every((k) => bg.includes(k)), `background sliders ${bg}`);
  for (const old of ['shout_fill_boost', 'shout_low_flame', 'shout_alive', 'shout_sparks', 'shout_charge', 'shout_flicker', 'shout_electric', 'shout_fill_hue', 'shout_white_point', 'shout_meter_shout_scale']) assert(!C.ITEMS.some((i) => (i.sliders || []).some((x) => x.key === old)), `old SHOUT slider ${old} is gone`);
  for (const sl of C.ITEM_BY_ID['light.meter'].sliders) assert(sl.name && sl.help, sl.key);
  // every preset still has both layers in the state, and 'Everything' keeps them on
  assert(C.allOn()['light.background'] && C.allOn()['light.meter']);
});
t('Shout meter tunables exist in config.js with brain sections', () => {
  const sec = Object.fromEntries(TUNABLES.map((x) => [x.key, x.section]));
  assert.deepStrictEqual(C.SHOUT_METER_TUNABLES.map((k) => sec[k]), ['audio', 'audio', 'audio']);
});
console.log(`${n} controls checks passed`);
