#!/usr/bin/env node
// The PC engine (card 930, Yarden 4.12): the simulator page runs headless on the PC with
// ?engine=1, plays the music to the PC's default audio sink, runs the game and the LEDs and always
// drives the strip through the bridge. Phones and desktop pages are remotes (simulator/live/README.md).
//
//   node simulator/live/engine.mjs [--url http://127.0.0.1:8091] [--mute] [--profile DIR]
//
// Runs as the systemd user service sw-sim-engine (simulator/live/sw-sim-engine.service). Never opens a
// window: DISPLAY and WAYLAND_DISPLAY are removed and Chromium runs in headless mode. The browser
// profile (tunables, Controls, Music only, view) is kept in --profile across restarts. The page's
// console goes to stdout (the journal). Exits non-zero when the page crashes, closes or does not load,
// so systemd restarts it.
// Env: PLAYWRIGHT_CORE (path to playwright-core), CHROMIUM (default /usr/bin/chromium), SW_ENGINE_URL, SW_ENGINE_MUTE=1,
// SW_ENGINE_PICKS=0 (tests: start from the code defaults, ignore simulator/web/picks.json).
import { createRequire } from 'module';
import { mkdirSync, readFileSync, writeFileSync, renameSync } from 'fs';
import { homedir } from 'os';

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_CORE || `${homedir()}/.local/opt/vikunja/shots/node_modules/playwright-core`);

const argv = process.argv.slice(2);
const opt = (name, def) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : def; };
const BASE = (opt('--url', process.env.SW_ENGINE_URL || 'http://127.0.0.1:8091')).replace(/\/$/, '');
const MUTE = argv.includes('--mute') || process.env.SW_ENGINE_MUTE === '1';
const PROFILE = opt('--profile', `${process.env.XDG_STATE_HOME || `${homedir()}/.local/state`}/sw-sim-engine/profile`);
// Stop installation (cmd installation {on}) is kept in this file too, written by this process the moment the page changes it. The page's
// localStorage is not enough: the live profile's localStorage leveldb log had a corrupt record, and on every start leveldb drops it and the rest of
// its block ("dropping 3971 bytes; Corruption: checksum mismatch"), then reuses the log, so every write since (a Stop 9 minutes old, 5.12) was lost
// at each restart. Chromium also commits localStorage late. The file wins over localStorage when the page loads; without it the page uses localStorage.
const STATE_FILE = opt('--state-file', `${PROFILE}/installation-stopped.json`);
const readStopped = () => { try { const v = JSON.parse(readFileSync(STATE_FILE, 'utf8')).stopped; return typeof v === 'boolean' ? v : null; } catch { return null; } };
const writeStopped = (on) => { writeFileSync(`${STATE_FILE}.tmp`, JSON.stringify({ stopped: !!on, at: new Date().toISOString() })); renameSync(`${STATE_FILE}.tmp`, STATE_FILE); };
const URL = `${BASE}/simulator/web/index.html?live=1&engine=1${process.env.SW_ENGINE_PICKS === '0' ? '&picks=0' : ''}#arena`;
const stamp = () => new Date().toISOString().slice(11, 23);
const say = (...a) => console.log(stamp(), ...a);

mkdirSync(PROFILE, { recursive: true });
const env = { ...process.env }; delete env.DISPLAY; delete env.WAYLAND_DISPLAY;
const ctx = await chromium.launchPersistentContext(PROFILE, {
  executablePath: process.env.CHROMIUM || '/usr/bin/chromium',
  headless: true, env,
  // stop() below closes the browser itself, after the settings writes reached the disk; Playwright's own handlers
  // would close it at once on SIGTERM / SIGINT (the cause of engine_preset.mjs "restart keeps the pin" failing)
  handleSIGTERM: false, handleSIGINT: false,
  viewport: { width: 900, height: 700 },
  // Playwright mutes headless audio by default; the engine is the PC's sound unless --mute (tests).
  ignoreDefaultArgs: MUTE ? [] : ['--mute-audio'],
  args: ['--autoplay-policy=no-user-gesture-required', '--ozone-platform=headless', '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows', ...(MUTE ? ['--mute-audio'] : [])],
});
let stopping = false;
const fail = (why) => { if (stopping) return; say(`engine: ${why}; exiting so systemd restarts it`); ctx.close().catch(() => {}).finally(() => process.exit(1)); };
ctx.on('close', () => fail('browser closed'));
for (const p of ctx.pages().slice(1)) await p.close();
const page = ctx.pages()[0] || await ctx.newPage();
page.on('console', (m) => say(`page ${m.type()}: ${m.text()}`));
page.on('pageerror', (e) => say(`page error: ${e.message}`));
page.on('crash', () => fail('page crashed'));
page.on('close', () => fail('page closed'));
const savedStopped = readStopped();
await page.addInitScript((v) => { window.__swEngineStopped = v; }, savedStopped);
await page.exposeFunction('__swPersistStopped', (on) => { try { writeStopped(on); say(`engine: installation ${on ? 'STOPPED' : 'STARTED'} saved to ${STATE_FILE}`); } catch (e) { say(`engine: could NOT save the installation state to ${STATE_FILE}: ${e.message}`); } });
// the time of the page's last localStorage write (stop() waits for it to be committed)
await page.addInitScript(() => { const set = Storage.prototype.setItem; Storage.prototype.setItem = function (k, v) { window.__swLastStorageWrite = performance.now(); return set.call(this, k, v); }; });
say(`engine: installation state from ${STATE_FILE}: ${savedStopped === null ? 'none (the page falls back to localStorage)' : savedStopped ? 'STOPPED' : 'running'}`);
say(`engine: ${URL} (audio ${MUTE ? 'muted' : 'to the default sink'}, profile ${PROFILE})`);
// The bridge may start after us: retry the first load.
for (let i = 0; ; i++) {
  try { await page.goto(URL, { waitUntil: 'load', timeout: 15000 }); break; } catch (e) {
    say(`engine: load failed (${e.message.split('\n')[0]}), retry ${i + 1}`);
    if (i >= 30) fail('the page never loaded');
    await new Promise((r) => setTimeout(r, 2000));
  }
}
try {
  await page.waitForFunction(() => window.sim?.engine && window.sim.live?.connected, null, { timeout: 20000 });
  say('engine: running, connected to the bridge');
} catch { say('engine: not connected to the bridge yet (the page keeps retrying)'); }
// Chromium commits localStorage to disk a few seconds after a write, and closing the browser drops what is not
// committed yet: a remote's preset pick or slider just before a restart came back old (engine_preset.mjs "restart keeps
// the pin"). So on stop, wait until the page's last localStorage write is SETTLE_MS old (at most MAX_WAIT_MS).
const SETTLE_MS = 6000, MAX_WAIT_MS = 8000;
const stop = async () => {
  if (stopping) return; stopping = true;
  let age = Infinity;
  try { age = await page.evaluate(() => performance.now() - (window.__swLastStorageWrite ?? -1e9)); } catch (e) { say(`engine: could not read the last settings write (${e.message.split('\n')[0]}), stopping now`); }
  const wait = Math.min(MAX_WAIT_MS, Math.max(0, SETTLE_MS - age));
  say(`engine: stopping${wait ? ` in ${(wait / 1000).toFixed(1)} s (letting the last settings write reach the disk)` : ''}`);
  if (wait) await new Promise((r) => setTimeout(r, wait));
  ctx.close().catch(() => {}).finally(() => process.exit(0));
};
process.on('SIGTERM', stop); process.on('SIGINT', stop);
