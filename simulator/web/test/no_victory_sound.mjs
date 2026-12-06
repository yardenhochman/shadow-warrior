// A K.O. plays no victory / success sound (Yarden 6.12): no fanfare builder, mixer channel, Sfx method or Controls item,
// and main.js's K.O. path never calls one. The fight music ends as at any fight end (cooldown fade).
//   node simulator/web/test/no_victory_sound.mjs
import assert from 'assert';
import { readFileSync } from 'fs';
import * as S from '../js/sfx.js';
import * as C from '../js/controls.js';

let n = 0;
const t = (name, fn) => { fn(); n++; console.log(`ok   ${name}`); };
const main = readFileSync(new URL('../js/main.js', import.meta.url), 'utf8');

t('sfx.js has no victory builder, method or mixer channel', () => {
  assert.strictEqual(S.buildVictory, undefined);
  assert.strictEqual(typeof S.Sfx.prototype.victory, 'undefined');
  assert(!S.MIX_CHANNELS.some((c) => c.id === 'victory'));
  assert(!('victory' in S.MIX_DEFAULT()));
});
t('Controls has no victory sound item (the LED victory finale stays)', () => {
  assert(!C.ITEMS.some((i) => i.id === 'sound.victory' || i.mixId === 'victory'));
  assert(C.ITEM_BY_ID['light.victory']);
});
t('main.js K.O. path and previews never call a victory sound', () => {
  assert(!/sfx\.victory/.test(main));
});
t('defeat stinger and punch/open/shout sounds are untouched', () => {
  for (const id of ['punch', 'open', 'shout', 'defeat', 'music']) assert(S.MIX_CHANNELS.some((c) => c.id === id), id);
  assert.strictEqual(typeof S.Sfx.prototype.defeat, 'function');
});
t('the K.O. branch of main.js plays no sound at all (no victory, death scream or voice line)', () => {
  const a = main.indexOf('if (game.hp <= 0 && game.respawnAt == null) {'), b = main.indexOf('/** After the victory finale');
  assert(a > 0 && b > a);
  const ko = main.slice(a, b);
  assert(!/\bsfx\.|voice|playClip|\.play\(|Audio\(|speak/i.test(ko), ko);
});
t('Sfx has no K.O. / death / scream method', () => {
  for (const k of Object.getOwnPropertyNames(S.Sfx.prototype)) assert(!/^(ko|death|die|dying|scream|victory|win|fanfare)/i.test(k), k);
});
console.log(`${n} passed`);
