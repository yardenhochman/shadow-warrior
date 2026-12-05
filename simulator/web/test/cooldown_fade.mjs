// The fight music fades out over the first COOLDOWN_MUSIC_FADE_SEC (4 s) of COOLDOWN (sfx.js cooldownGain + Sfx.setMusicFade/stopMusic;
// Yarden 5.12: the music ends on entering the cooldown, the lights keep their 30 s fade), then stops for real and the music bus is
// restored for the next fight. No audio device: a fake AudioContext records the gain node's scheduled values.
// The engine page end to end (every way into COOLDOWN, the wind back by its end): test/cooldown_music_e2e.mjs.
//   node simulator/web/test/cooldown_fade.mjs
import assert from 'node:assert/strict';
import { cooldownGain, COOLDOWN_MUSIC_FADE_SEC, Sfx } from '../js/sfx.js';

let n = 0;
const ok = (name, fn) => { fn(); n++; console.log('ok', name); };

ok('cooldownGain fades linearly over the first 4 s of the cooldown, then 0, clamped', () => {
  assert.equal(COOLDOWN_MUSIC_FADE_SEC, 4);
  assert.equal(cooldownGain(30, 30), 1);
  assert.equal(cooldownGain(28, 30), 0.5);
  assert.equal(cooldownGain(26, 30), 0);
  assert.equal(cooldownGain(15, 30), 0, 'half-way through the cooldown the music is long gone (was 0.5 before 5.12)');
  assert.equal(cooldownGain(0, 30), 0);
  assert.equal(cooldownGain(-1, 30), 0);
  assert.equal(cooldownGain(40, 30), 1);
  assert.equal(cooldownGain(5, 0), 1, 'no cooldown length: no fade');
  assert.equal(cooldownGain(NaN, 30), 1);
  assert.equal(cooldownGain(2, 3), 1 - 1 / 3, 'a cooldown shorter than the fade: the fade takes the whole cooldown');
  let prev = 2; for (let r = 30; r >= 0; r -= 0.5) { const g = cooldownGain(r, 30); assert.ok(g <= prev); prev = g; }
});

function fakeSfx() {
  const calls = [];
  const gain = { value: 0, cancelScheduledValues: (t) => calls.push(['cancel', t]), setTargetAtTime: (v, t) => calls.push(['target', v, t]), setValueAtTime: (v, t) => calls.push(['set', v, t]) };
  const s = new Sfx();
  s.ctx = { currentTime: 10 }; s.buses.music = { gain };
  const pl = { stops: [], stop(now) { this.stops.push(now); } };
  s.playlist = pl;
  return { s, calls, pl };
}

ok('the music bus follows the fade and the mixer level, other channels are untouched', () => {
  const { s, calls } = fakeSfx();
  s.setMix('music', { vol: 0.8 }); calls.length = 0;
  s.setMusicFade(0.5);
  assert.deepEqual(calls.at(-1).slice(0, 2), ['target', 0.4]);
  assert.equal(s.level('music'), 0.8, 'mixer level itself is not faded (isOn stays true)');
  assert.equal(s.busGain('punch'), 1);
  const before = calls.length; s.setMusicFade(0.5); assert.equal(calls.length, before, 'unchanged fade does no work');
  s.setMusicFade(0); assert.equal(calls.at(-1)[1], 0);
});

ok('stopping after a fade cuts at once (silent) and restores the bus after the scheduled notes', () => {
  const { s, calls, pl } = fakeSfx();
  s.setMusicFade(0); calls.length = 0;
  s.stopMusic();
  assert.deepEqual(pl.stops, [true]);
  assert.equal(s.musicFade, 1);
  assert.deepEqual(calls.at(-1), ['set', 1, 10.3]);
});

ok('stopping a never-faded song keeps the gentle fade-out and schedules nothing', () => {
  const { s, calls, pl } = fakeSfx();
  s.stopMusic();
  assert.deepEqual(pl.stops, [false]);
  assert.equal(calls.length, 0);
});

ok('a new fight (fade back to 1) restores the bus', () => {
  const { s, calls } = fakeSfx();
  s.setMusicFade(0.2); s.setMusicFade(1);
  assert.deepEqual(calls.at(-1).slice(0, 2), ['target', 1]);
});

console.log(`${n} passed`);
