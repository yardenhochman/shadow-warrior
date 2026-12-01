// Demo video of the beat dance (card 930): the brain's fight renderer (wasm) with the same punches,
// left as today, right with js/beatlayer.js on top, and the fight music section as sound, so the
// beat can be judged by ear and eye. Also checks that the layer never darkens a pixel.
//   node simulator/web/test/beat_video.mjs <out.mp4> [file.mp3:start:secs:preset ...]
// Needs ffmpeg and the MP3s in music/ (music/fetch.sh). Plain node, no browser.
import { readFileSync } from 'fs';
import { spawn } from 'child_process';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import * as wasm from '../js/led-wasm/shadow_warrior_led_wasm.js';
import { BeatLayer } from '../js/beatlayer.js';

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, '../../..');
wasm.initSync({ module: readFileSync(join(here, '../js/led-wasm/shadow_warrior_led_wasm_bg.wasm')) });
const beats = JSON.parse(readFileSync(join(repo, 'music/beats.json'), 'utf8'));
const segments = JSON.parse(readFileSync(join(repo, 'music/segments.json'), 'utf8'));

const out = process.argv[2] || 'beat-dance.mp4';
const clips = (process.argv.length > 3 ? process.argv.slice(3) : ['13-rob-zombie-dragula.mp3::24:classic', '06-carpenter-brut-turbo-killer.mp3::20:inferno'])
  .map((a) => { const [file, start, secs, preset] = a.split(':'); return { file, start: start === '' ? segments[file]?.start ?? 0 : Number(start), secs: Number(secs), preset }; });

const FPS = 30, COLS = 5, N = 180, PX = 3, CW = 10, GAP = 36, PAD = 18;
const PANEL = PAD * 2 + GAP * (COLS - 1) + CW, W = PANEL * 2 + 24, H = N * PX + PAD * 2;
// brain scoring (services/scoring.rs defaults, as in js/brainleds.js)
const pulse = (power) => { const pts = 33.333332 * Math.min(Math.max(power / 20, 1), 5); return Math.min(Math.max(pts / (33.333332 * 5) * 100, 0), 100); };
// the punch script per clip (seconds into the clip, power): dance alone first, then jab, hook, heavy, a flurry, heavies
const PUNCHES = [[7, 30], [9, 60], [11, 90], [13, 35], [13.4, 40], [13.8, 55], [14.2, 85], [17, 95], [18.5, 95], [20, 50]];

let darkened = 0;
async function renderClip(clip, write) {
  const grid = beats[clip.file];
  if (!grid) throw new Error(`no beat grid for ${clip.file} (run music/beats.py)`);
  const a = new wasm.LedRenderer(COLS, N, 'fight', clip.preset), b = new wasm.LedRenderer(COLS, N, 'fight', clip.preset);
  const layer = new BeatLayer(); layer.setTrack(grid);
  const cols = Array.from({ length: COLS }, () => new Float32Array(N * 3));
  const img = Buffer.alloc(W * H * 3);
  const punches = PUNCHES.filter(([t]) => t < clip.secs);
  let next = 0;
  const frames = Math.round(clip.secs * FPS), dt = 1 / FPS;
  for (let f = 0; f < frames; f++) {
    const t = f * dt;
    for (; next < punches.length && punches[next][0] <= t; next++) { const p = punches[next][1]; a.punch(pulse(p)); b.punch(pulse(p)); layer.punch(p); }
    a.energy(0, 1000); b.energy(0, 1000);
    const fa = a.render(dt), fb = b.render(dt);
    for (let c = 0; c < COLS; c++) for (let j = 0; j < N * 3; j++) cols[c][j] = fb[c * N * 3 + j] / 255;
    layer.apply(cols, N, clip.start + t, dt);
    img.fill(0);
    for (let c = 0; c < COLS; c++) for (let i = 0; i < N; i++) {
      const y0 = PAD + (N - 1 - i) * PX;
      const L = [fa[(c * N + i) * 3], fa[(c * N + i) * 3 + 1], fa[(c * N + i) * 3 + 2]];
      const R = [0, 1, 2].map((k) => Math.round(cols[c][i * 3 + k] * 255));
      for (let k = 0; k < 3; k++) if (R[k] < fb[(c * N + i) * 3 + k] - 1) darkened++;
      for (const [x0, px] of [[PAD + c * GAP, L], [PANEL + 24 + PAD + c * GAP, R]]) {
        for (let y = y0; y < y0 + PX - 1; y++) for (let x = x0; x < x0 + CW; x++) { const o = (y * W + x) * 3; img[o] = px[0]; img[o + 1] = px[1]; img[o + 2] = px[2]; }
      }
    }
    await write(Buffer.from(img));
  }
  a.free(); b.free();
}

const total = clips.reduce((s, c) => s + c.secs, 0);
const args = ['-y', '-loglevel', 'error', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', `${W}x${H}`, '-r', String(FPS), '-i', '-'];
for (const c of clips) args.push('-ss', String(c.start), '-t', String(c.secs), '-i', join(repo, 'music', c.file));
const conc = clips.map((_, i) => `[${i + 1}:a]`).join('') + `concat=n=${clips.length}:v=0:a=1[a]`;
args.push('-filter_complex', `[0:v]scale=${W * 2}:${H * 2}:flags=neighbor,format=gbrp,split[v][g];[g]gblur=sigma=10[gb];[v][gb]blend=all_mode=screen,format=yuv420p[vo];${conc}`,
  '-map', '[vo]', '-map', '[a]', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-crf', '20', '-c:a', 'aac', '-b:a', '160k', '-t', String(total), out);
const ff = spawn('ffmpeg', args, { stdio: ['pipe', 'inherit', 'inherit'] });
const write = (buf) => (ff.stdin.write(buf) ? null : new Promise((r) => ff.stdin.once('drain', r)));
for (const c of clips) await renderClip(c, write);
ff.stdin.end();
ff.on('close', (code) => {
  console.log(`${out}: ${clips.map((c) => `${c.file} from ${c.start}s (${c.preset})`).join(', ')}; left = today, right = beat dance`);
  if (darkened) { console.log(`FAIL: the beat layer darkened ${darkened} channel values`); process.exit(1); }
  console.log('ok: the beat layer only adds light');
  process.exit(code);
});
