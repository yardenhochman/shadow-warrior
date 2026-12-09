// v2_beat_win defaults to 0 (9.12): a punch on / near a beat of the playing song is frame-for-frame the same punch as off the beat, for every power, with and without a song, one punch or two 150 ms apart,
// whatever the distance to the beat (0, 10, 30, 59 ms; the old window was 60). With the tunable back at 60 the on-beat punch differs (the top ring comes back). Frame level (BrainLeds, 30 fps), no bridge, no network.
//   node simulator/web/test/punch_beat_win_default.mjs
// A bug this still misses: anything at the wire (see punch_no_descent_wire.mjs) and a beat distance the host reports differently from the mocked one.
import fs from 'node:fs'; import path from 'node:path'; import { fileURLToPath } from 'node:url';
const web = path.join(path.dirname(fileURLToPath(import.meta.url)), '..'), dir = path.join(web, 'js/led-wasm');
const w = await import(path.join(dir, 'shadow_warrior_led_wasm.js')); w.initSync({ module: fs.readFileSync(path.join(dir, 'shadow_warrior_led_wasm_bg.wasm')) });
globalThis.fetch = async (u) => { const s = String(u); if (s.startsWith('file:')) return new Response(fs.readFileSync(new URL(s)), { headers: { 'content-type': 'application/wasm' } }); throw new Error('no network'); };
const { BrainLeds } = await import(path.join(web, 'js/brainleds.js')); const { ArenaState } = await import(path.join(web, 'js/state_machine.js'));
const { scorePunch } = await import(path.join(web, 'js/scoring.js')); const { defaults } = await import(path.join(web, 'js/config.js'));
globalThis.location = { search: '', hash: '', href: 'http://x/', host: 'x', protocol: 'http:' }; const { stripFrame } = await import(path.join(web, 'js/live.js'));
const N = 180, DT = 1 / 30, cfg0 = defaults();
const beats = JSON.parse(fs.readFileSync(path.join(web, '../../music/beats.json'), 'utf8')), file = Object.keys(beats)[0];
function run(script, { song, win }) {
  const b = new BrainLeds({ ...cfg0 }); b.pin = 'inferno'; b.gate.fightstart = false; b.enter(ArenaState.Fight, N);
  if (!song) b.beatOn = false; else { b.beatGrids = beats; b.music = () => ({ file, t: 20 + b.__t }); }
  if (win != null) b.r.set_punch_param('v2_beat_win', win);
  const rig = { n: N, cols: Array.from({ length: 5 }, () => new Float32Array(N * 3)) }, out = []; b.__t = 0;
  for (let k = 1; k <= 84; k++) { b.__t += DT; for (const [ms, power, d] of script) if (Math.round(ms / 1000 / DT) + 1 === k) { b.beatDistanceMs = () => d; b.punch(power, scorePunch(cfg0, power, 1)); }
    b.render(DT, rig, 0, 1000); const f = new Uint8Array(N * 3); stripFrame(rig, N, false, f, 'one', null); out.push(Buffer.from(f)); }
  return Buffer.concat(out);
}
let bad = 0; const check = (ok, m) => { if (!ok) bad++; console.log((ok ? 'ok   ' : 'FAIL ') + m); };
const cases = [];
for (const pw of [30, 55, 90]) cases.push([`power ${pw}`, (d) => [[300, pw, d]], pw]);
cases.push(['55 + 90 150 ms apart', (d) => [[300, 55, d], [450, 90, d]], 55], ['90 + 90 150 ms apart', (d) => [[300, 90, d], [450, 90, d]], 90]);
for (const song of [false, true]) for (const [name, mk, pw] of cases) {
  const off = run(mk(400), { song }); let all = true; const bad_d = [];
  for (const d of [0, 10, 30, 59]) if (!run(mk(d), { song }).equals(off)) { all = false; bad_d.push(d); }
  check(all, `${name}, ${song ? 'song' : 'no song'}: on the beat (0, 10, 30, 59 ms) == off the beat (400 ms), byte for byte${bad_d.length ? ' (differs at ' + bad_d.join(', ') + ')' : ''}`);
  const on60 = run(mk(10), { song, win: 60 });
  check(pw < 30 || on60.equals(off) === false, `${name}, ${song ? 'song' : 'no song'}: window 60 still gives the beat kind (frames differ from off the beat)`);
  check(run(mk(400), { song, win: 60 }).equals(off), `${name}, ${song ? 'song' : 'no song'}: window 60 leaves an off-beat punch (400 ms) unchanged`);
}
console.log(bad ? `${bad} FAILED` : 'all ok'); process.exit(bad ? 1 : 0);
