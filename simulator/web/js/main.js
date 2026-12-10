// UI glue: wires the ported brain-rs logic to the scene, LEDs, mic and panels.
import { TUNABLES, PICK_TUNABLES, NO_PICK, SECTIONS, loadTunables, saveTunables, exportYaml, formatValue, defaults } from './config.js';
import { EventBus } from './events.js';
import { StateMachine, ArenaState, canTransitionTo } from './state_machine.js';
import { ArenaManager } from './arena_manager.js';
import { shoutPoints, shoutModifier } from './scoring.js';
import { PresenceService } from './presence.js';
import { ShoutDetector } from './shout_detector.js';
import { FeatureSource } from './feature_source.js';
import { FRAME_SECS } from './audio_frontend.js';
import { LedRig, COLUMNS, EFFECT_LABELS } from './wled.js';
import { BrainLeds, BRAIN_COLUMNS, PRESET_NAMES, presetLabel, momentName, brainLedError, PUNCH_FX, ACCENT_IDS } from './brainleds.js';
import { rolePrefDefaults } from './punch_fx.js';
import { initPunchFxGallery } from './punch_fx_ui.js';
import { initPresetSelect } from './preset_select.js';
import { Scene } from './scene.js';
import { HitPicker, tierOf, VICTORY } from './hitfx.js';
import { PRESETS, PRESET_IDS, STAGES, STAGE_BY_ID, FX_PARAMS, hitTable } from './presets.js';
import { LiveAmbience, warnLevel } from './ambience_live.js';
import { initMusicView } from './focus_music.js';
import { mountMusicDays } from './music_days.js';
import { initSide } from './side.js';
import { IMPACT_CHOICES, OPEN_CHOICES, cooldownGain, Sfx, MIX_CHANNELS, MIX_DEFAULT, MIX_MAX } from './sfx.js';
import { Playlist } from './music.js';
import { LiveLink, REMOTE_PROTO, LIVE_REQUESTED, BRAIN_REQUESTED, ENGINE_REQUESTED, unstripFrame, stripLayout, DEFAULT_STRIP_LAYOUT } from './live.js';
import { RemoteMode, same as sameValue } from './remote.js';
import { initEngine } from './engine.js';
import { PICKS } from './picks_load.js';
import { createPicks, postPicks } from './picks.js';
import { initPicksUi } from './picks_ui.js';
import { BrainClient } from './brain.js';
import { initConnect } from './connect.js';
import { initShoutPad } from './shout_pad_ui.js';
import { initShoutDrag } from './shout_drag.js';
import { SplCal, outputDeviceName } from './spl_cal.js';
import { initSplCalUi } from './spl_cal_ui.js';
import { beatStyle, BEAT_STYLE } from './beatlayer.js';
import { STORAGE_KEY as CTL_KEY, loadState as loadControls, ITEMS as CTL_ITEMS, ReactionMask, scaleColumns, loadStrengths, saveStrengths, saveState as saveControls, ITEM_IDS as CTL_IDS, allOn as ctlAllOn, STRENGTH_IDS, defaultStrengths, activePreset as ctlPresetOf, STRENGTH_MAX } from './controls.js';
import { loadSegments } from './segments.js';
import { initControls } from './controls_ui.js';
import { createForce, FORCE_RENEW_MS } from './force.js';

const $ = (id) => document.getElementById(id);
const S = ArenaState;
// Brain mode (bridge.py --brain): the real brain-rs runs the game; the JS engine stays idle.
const BRAIN = BRAIN_REQUESTED;
let brain = null;

// ------------------------------------------------------------------ model
const cfg = loadTunables();
const PREFS_KEY = 'sw-sim-prefs-v1';
// ledSandbox: the design sandbox (sim-only JS looks, not in the brain); off = the brain's own LED renderer.
const prefs = Object.assign({ fixInactivity: true, fixRearm: true, koEnds: false, musicPlayback: true, ledMode: 'proposal', ledSandbox: false, brainPreset: 'random', fightLook: '', overlays: 'minimal', sound: true, musicOnly: false, liveMirror: true, liveSerp: false, liveLayout: DEFAULT_STRIP_LAYOUT },
  PICKS.prefs, // Yarden's saved picks (picks.json) over the defaults, this browser's own saved prefs over both
  (() => { try { return JSON.parse(localStorage.getItem(PREFS_KEY) || '{}'); } catch { return {}; } })()); // no/blocked storage: defaults
let mixForSave = null; // set by the Music view: the mixer without its temporary "Music only" mutes
// Remote mode (remote.js) shows the PC engine's settings: this page's own are restored afterwards, never overwritten.
let remote = null, engine = null;
let force = null; // js/force.js: keep the game in one state (null in brain mode)
const LAB_HOLD_MS = 4000; // the LED lab hold lease (setLabHold below; the bridge renews it every second)
let labHoldUntil = 0, labWas = false, labSaid = -1e9;
const labHeld = () => performance.now() < labHoldUntil;
let ui = null; // js/side.js: the controls panel (engine header, Force, sections)
const savePrefs = () => { if (remote?.active) return; try { localStorage.setItem(PREFS_KEY, JSON.stringify(mixForSave && prefs.mix ? { ...prefs, mix: mixForSave() } : prefs)); } catch { /* not kept */ } };

const lightOn = (id) => ctlState[id] !== false; // Controls panel: is this light layer on
let ctlStr = loadStrengths(); // Controls: strength 0..2 per light layer (1 = today's output)
const strength = (id) => ctlStr[id] ?? 1;
let fxWin = null;    // { until, s }: a one-off sandbox effect (fight-start flash, victory) scaled by its strength while it plays
let lightPv = null;  // { state, until, sandbox }: a ▶ preview that shows a base look (idle glow, cooldown fire, sandbox effects)
let standbySince = null; // performance.now() / 1000 when the empty arena (IDLE / SUSPENDED, not stopped) began: the breath's clock
const reactMask = new ReactionMask(); // sandbox/idle frames when 'SHOUT bar and FIGHT look' is off
let simNow = 0;
const now = () => simNow;
const fixes = { resetInactivityOnFight: prefs.fixInactivity, rearmPresence: prefs.fixRearm };
const bus = new EventBus();
const sm = new StateMachine(bus, now);
const arena = new ArenaManager(cfg, sm, bus, now, fixes);
const presence = new PresenceService(cfg, bus, now);
const detector = new ShoutDetector();
const sfx = new Sfx(); sfx.enabled = prefs.sound;
// Stop installation (Yarden 5.12): kept in this browser profile (the engine's own state), not in prefs or the picks, so it survives an
// engine restart until Start is pressed. While it is set: every sound is cut at the output gate (sfx.js), the strip is dark, the game
// sits in OFF and ignores presence, punches and shouts. setStopped() below.
const STOP_KEY = 'sw-sim-stopped-v1';
// The PC engine process (live/engine.mjs) also keeps it in a file and hands it over as window.__swEngineStopped (true/false/null): Chromium
// a corrupt localStorage log in the profile made a restart drop every write after the corruption, a Stop included. The file wins.
let stopped = false; try { stopped = localStorage.getItem(STOP_KEY) === '1'; } catch { /* not kept */ }
if (typeof window.__swEngineStopped === 'boolean') stopped = window.__swEngineStopped;
sfx.stopped = stopped;
for (const [id, v] of Object.entries(PICKS.vol)) if (sfx.mix[id]) sfx.mix[id].vol = v;
for (const [id, m] of Object.entries(ENGINE_REQUESTED ? {} : prefs.mix || {})) if (sfx.mix[id] && m) sfx.mix[id] = { on: m.on !== false, vol: Number.isFinite(m.vol) ? m.vol : 1 };
const ambience = new LiveAmbience(sfx);
const playlist = new Playlist(sfx); sfx.playlist = playlist;
// The fight's song ends the fight (brain: MusicTrackEnded -> FightEnded SongFinished -> COOLDOWN; docs/GAME.md). Not for the Music
// view's jukebox (it owns the music, focus_music.js) nor on a remote (the engine decides). The song is stopped first, so the cooldown
// finds no music to fade and the next fight starts the next track.
playlist.fightOwned = () => sm.currentState === ArenaState.Fight && !remote?.active && !musicView?.jukebox;
playlist.onSongEnd = () => { playlist.stop(true); arena.endFightEarly('SongFinished'); };
const nowPlaying = document.getElementById('nowPlaying');
playlist.onchange = () => {
  const n = playlist.tracks.length;
  if (!n) { nowPlaying.textContent = 'Fight music: synth loop'; nowPlaying.classList.remove('on'); return; }
  const t = playlist.current;
  nowPlaying.textContent = `${playlist.playing ? 'Now playing' : 'Next fight'}: ${t.title} (${playlist.idx + 1}/${n})`;
  nowPlaying.classList.toggle('on', playlist.playing);
};
// Brain mode: the brain plays the fight music itself.
(BRAIN ? Promise.resolve(false) : playlist.loadDefault().then((ok) => ok || playlist.loadSaved())).then((ok) => { if (ok && playlist.source === 'saved') log(`Restored ${playlist.tracks.length} saved music tracks`, 'state'); });
document.getElementById('musicFiles').addEventListener('change', (e) => {
  const n = playlist.loadFiles(e.target.files);
  if (n) log(`Loaded ${n} music tracks`, 'state');
  if (n && sm.currentState === ArenaState.Fight && sfx.enabled) { if (sfx.music) { clearInterval(sfx.music); sfx.music = null; } playlist.play(); }
});
// a remote's ⏭ steps the engine's playlist (playlist.skip is a no-op there, remote.js; verifier 5.12)
document.getElementById('musicNext').addEventListener('click', () => { if (remote?.active) remote.cmd({ cmd: 'step', d: 1 }); else playlist.skip(); });
const rig = new LedRig(cfg.leds_per_column); rig.mode = prefs.ledMode;
// Default: SHOUT / FIGHT drawn by the brain's renderer (wasm), the rest as the brain asks WLED.
const brainLeds = new BrainLeds(cfg);
// FIGHT starts after the SHOUT end sequence (the brain's LedConfig::shout_end_sec); a brain-driven page has the brain's own arena
arena.endSec = () => (BRAIN ? 0 : brainLeds.shoutEndSec());
brainLeds.music = () => (playlist.playing && !playlist.audio.paused && playlist.current ? { file: playlist.current.file, t: playlist.audio.currentTime } : null);
if (brainLedError() && !prefs.ledSandbox) { prefs.ledSandbox = true; console.warn('brain LED renderer unavailable: design sandbox'); }
brainLeds.pin = prefs.brainPreset === 'random' ? null : prefs.brainPreset;
// the FIGHT look (Yarden 10.12: "the punch stage Neon dojo: let's save it"): a pick (prefs.fightLook, '' = as the preset), read at start like the global pin
try { brainLeds.setFightPin(prefs.fightLook); } catch (e) { console.warn(`picks: fight look ${prefs.fightLook} not applied (${e.message})`); }
brainLeds.fx.fromPrefs(prefs); // the punch effects gallery's roles (picks.json, then this browser's own)
brainLeds.onLog = (m) => log(`Punch effects: ${m}`, 'ignored');
const FX_PREF_DEFAULTS = rolePrefDefaults(ACCENT_IDS);
/** Set one gallery role here (local page or the engine): the fight follows from the next punch, the base look at once. */
function setFxRole(id, role) {
  if (!brainLeds.fx.set(String(id), String(role))) throw new Error(`bad punch effect role ${id}=${role}`);
  brainLeds.updateRoles();
  // this browser keeps only what differs from the defaults (so a later default change still arrives)
  for (const [k, v] of Object.entries(brainLeds.fx.toPrefs())) { if (v === FX_PREF_DEFAULTS[k]) delete prefs[k]; else prefs[k] = v; }
  savePrefs();
  log(`Punch effects: ${id} -> ${role} (base ${brainLeds.fx.base}; strong: ${brainLeds.fx.inRole('strong').join(', ') || 'none'}; bar full: ${brainLeds.fx.inRole('barfull').join(', ') || 'none'})`, 'ignored');
}
/** The gallery's ▶: one effect at `power` on the LEDs (and the strip), whatever the arena does. */
function fxTest(id, power) {
  lightPv = null;
  if (!brainLeds.previewEffect(String(id), Number(power), rig.n)) throw new Error(`cannot test punch effect ${id}`);
}
const sandbox = () => prefs.ledSandbox || BRAIN;
rig.setColumns(sandbox() ? COLUMNS : BRAIN_COLUMNS);
const scene = new Scene($('scene'), rig); scene.overlays = prefs.overlays === 'full' ? 'full' : 'minimal';
const hitPicker = new HitPicker();

const newRoundStats = () => ({ t0: simNow, punches: 0, maxCombo: 0, maxPower: 0 });
// round: 1.. (a KO plays the victory, then a tougher shadow rises); rs: this round's stats
const game = { hp: cfg.shadow_hp, maxHp: cfg.shadow_hp, kos: 0, combo: 0, lastHitAt: -9, respawnAt: null, summary: '', shouts: 0, lastShout: null, round: 1, rs: newRoundStats(), healing: false };
let lastFeat = null;
let sensorOn = false;
let errors = [];

if (!BRAIN) {
  arena.start();
  // main.rs: "Set initial state to IDLE" after the arena manager starts.
  sm.transition(S.Idle);
}

// ------------------------------------------------------------------ log
const logEl = $('log');
function log(text, cls = '') {
  const li = document.createElement('li');
  if (cls) li.className = cls;
  const tm = document.createElement('time'); tm.textContent = `${simNow.toFixed(1)}s`;
  li.append(tm, document.createTextNode(text));
  logEl.prepend(li);
  while (logEl.children.length > 200) logEl.lastChild.remove();
}
$('clearLog').onclick = () => { logEl.textContent = ''; };

// ------------------------------------------------------------------ events
bus.subscribe((e) => {
  switch (e.type) {
    case 'StateChanged':
      log(`${e.from} -> ${e.to}`, 'state');
      onStateEnter(e.to, e.from);
      break;
    case 'PresenceDetected': log(`PresenceDetected { detected: ${e.detected} }`, 'presence'); break;
    case 'ShoutDetected': {
      if (stopped) { log('ShoutDetected ignored: installation stopped', 'ignored'); break; }
      game.shouts++; game.lastShout = e;
      const st = sm.currentState;
      log(`ShoutDetected intensity=${e.intensity.toFixed(2)} dur=${e.duration_sec.toFixed(2)}s level=${e.level_db.toFixed(1)}dB${st === S.Warming ? ` (+${arena.lastShoutPoints.toFixed(1)} SHOUT bar, ${e.db_above_floor.toFixed(0)} dB over floor)` : st === S.Fight ? ` (+${arena.lastShoutPoints.toFixed(1)} FIGHT bar)` : ` (ignored: ${st})`}`, st === S.Warming ? 'shout' : 'ignored');
      if (lightOn('light.shout') && strength('light.shout') > 0) { rig.shout(e.intensity * strength('light.shout'), st); reactMask.poke(performance.now() / 1000); }
      brainLeds.shout(e); sfx.shout(e.intensity);
      if (st === S.Fight) scene.shoutWave(e.intensity);
      if (st !== S.Warming) { const fl = $('shoutFlash'); fl.classList.add('on'); setTimeout(() => fl.classList.remove('on'), 120); } // WARMING: the SHOUT bar fills, no whole-strip flash
      if (st === S.Warming) scene.floater(`+${arena.lastShoutPoints.toFixed(0)}`, scene.W / 2 + (Math.random() < 0.5 ? -1 : 1) * (40 + Math.random() * 50), scene.bagGeom().top + 30, '#d6a8ff');
      break;
    }
    case 'EnergyFull': log('EnergyFull', 'state'); break;
    case 'FightBarFull': log(`FightBarFull { n: ${e.n} }`, 'state'); brainLeds.fightBarFull(e.n); break;
    case 'FightEnded': log(`FightEnded { reason: ${e.reason} }`, 'state'); break;
    case 'FightStarted':
      if (prefs.musicPlayback && sfx.isOn('music')) { feats.setPlaybackActive(true); log('MusicStarted -> playback_active = true', 'ignored'); }
      sfx.startMusic();
      gameLog(`music: ${sfx.musicPlaying ? `start ${songName()}` : `not started (${musicHeld() || (!sfx.enabled ? 'sound off' : !sfx.isOn('music') ? 'music channel off' : 'no music')})`}`);
      break;
    case 'SessionEnded':
      if (feats.playbackActive) { feats.setPlaybackActive(false); log('MusicStopped -> playback_active = false', 'ignored'); }
      break; // the music fades over COOLDOWN (frame loop) and stops when it ends (onStateEnter)
    default: break;
  }
});

// The game's journal lines (the engine's console goes to the sw-sim-engine journal): one per state change and per music
// start / stop, with a run id (page boot + fight number), so a game can be followed afterwards (5.12: the cooldown music case
// could not be read back from the journal).
const BOOT_ID = Math.random().toString(36).slice(2, 6);
let fightNo = 0, fadeStopRun = null, openCue = null;
const runId = () => `${BOOT_ID}.${fightNo}`;
/** Why the game cannot start, fade or stop its music now: a jukebox song from the Music view (focus_music.js), else null. */
const musicHeld = () => { try { return musicView?.jukebox ? 'jukebox song' : null; } catch { return null; } };
const songName = () => (playlist.playing ? playlist.current?.file : sfx.music ? 'synth loop' : 'none');
function gameLog(msg) { console.log(`[game] run ${runId()} ${msg}`); }

function onStateEnter(to, from) {
  if (to === S.Fight) fightNo++;
  // the explosion cued on the end sequence's fireball (openCueFrame) belongs to this WARMING only; leaving it any other way
  // (reset, Stop, presence gone) silences it if it has not hit yet
  const cued = openCue; openCue = null;
  if (to !== S.Fight && cued && sfx.cancelOpen()) gameLog(`explosion sound cancelled before its hit (${from} -> ${to})`);
  // SHOUT / FIGHT belong to the arena: a jukebox song left on (Music view, 5.12: the fight then had no music) ends here
  if (to === S.Warming || to === S.Fight) { try { musicView?.release(`arena ${to}`); } catch { /* before the Music view exists */ } }
  const wasPlaying = sfx.musicPlaying;
  brainLeds.enter(to, rig.n);
  if (to === S.Fight) {
    game.punches = 0; game.maxPower = 0; game.endReason = null;
    game.maxHp = cfg.shadow_hp; game.hp = game.maxHp; game.kos = 0; game.combo = 0; game.respawnAt = null;
    game.round = 1; game.rs = newRoundStats(); scene.vic = null; scene.rise = null;
    scene.resetDamage();
    scene.showBanner('FIGHT!', 'punch the shadow');
    // Full bar -> FIGHT: one arena-opening moment (LED burst, screen ring, sound), synced on the impact.
    if (lightOn('light.fightstart') && strength('light.fightstart') > 0) { rig.fightStart(); brainLeds.open(rig.n); fxWin = { until: performance.now() / 1000 + 2.4, s: strength('light.fightstart') }; }
    scene.fightOpen();
    // the explosion already sounded with the end sequence's fireball: not again; FIGHT came before its hit (a jump): now
    // (also when the cue could not play then: sound off at the full bar, or an 'open' preview just before it)
    if (!cued || !cued.played || sfx.cancelOpen()) { const o = sfx.arenaOpen(); gameLog(`explosion sound '${sfx.openId}' at FIGHT entry${o ? `, hit in ${o.hitIn.toFixed(0)} ms` : ': not played (sound off or just played)'}`); }
    else gameLog(`explosion sound: played with the fireball ${(performance.now() - cued.hitPerf).toFixed(0)} ms ago, not again at FIGHT entry`);
  } else if (to === S.Cooldown) {
    const endReason = BRAIN ? game.endReason : arena.lastEndReason;
    const punches = BRAIN ? game.punches : arena.currentSessionPunches, maxPower = BRAIN ? game.maxPower : arena.currentSessionMaxPower;
    const reason = { TimeElapsed: 'time up', SongFinished: 'song over', InactivityTimeout: 'no punches', KnockOut: 'knock-out' }[endReason] || '';
    game.summary = `${punches} punches, max ${maxPower.toFixed(0)}, ${game.kos} KO${game.kos === 1 ? '' : 's'}${reason ? `, ended: ${reason}` : ''}`;
    const title = { KnockOut: 'VICTORY', TimeElapsed: 'TIME UP', SongFinished: 'SONG OVER', InactivityTimeout: 'TOO QUIET' }[endReason] || 'FIGHT OVER';
    scene.showBanner(title, game.summary, 3.5);
    if (!game.kos) { sfx.defeat(); log('Defeat stinger (no K.O. this game)', 'state'); } // Yarden 20.11
    const held = musicHeld();
    gameLog(`${from} -> COOLDOWN (${endReason || 'jump'}; ${game.summary}); music: ${held && wasPlaying ? `keeps playing (${held})` : !wasPlaying ? 'none playing' : !game.kos ? 'stop with the defeat stinger' : `fade out over ${cfg.cooldown_music_fade_sec} s`}`);
  } else if (to === S.Warming) {
    scene.showBanner('WAKE IT UP', 'shout!', 1.6);
  }
  if (to !== S.Fight) { game.respawnAt = null; if (to !== S.Cooldown) scene.vic = null; }
  if (to !== S.Fight && to !== S.Cooldown) sfx.stopMusic();
  if (to !== S.Cooldown) gameLog(`${from} -> ${to}${to === S.Fight ? '' : wasPlaying ? `; music: ${sfx.musicPlaying ? `keeps playing (${musicHeld() || 'not stopped'})` : 'stopped'}` : ''}`);
}

// ------------------------------------------------------------------ features / shouts
let padUi = null; // shout pad (after the SHOUT button below)
const feats = new FeatureSource((f) => {
  lastFeat = f;
  brainLeds.meterFrame(f, sm.currentState, feats.playbackActive);
  // talk fill: every front-end frame (synthetic, mic or the SHOUT button / pad drag) passes here, so the drag in 20-30 dB moves the bar too
  if (!BRAIN && !labHeld()) arena.handleTalk(brainLeds.meter, f.db_above_floor, FRAME_SECS); // the LED lab holds the game: the bar stays
  const d = detector.push(f, cfg);
  padUi?.onFrame(f, detector, d);
  presence.onFrame(f);
  if (d && labHeld()) { if (performance.now() - labSaid > 5000) { labSaid = performance.now(); log('ShoutDetected ignored: the LED lab holds the strip', 'ignored'); } }
  else if (d) bus.publish({ type: 'ShoutDetected', ...d });
});
feats.synthDb = cfg.synth_shout_db;

// A remote's microphone would feed only this page's own detector: the PC engine has no microphone (its shouts come
// from the SHOUT button and the Shout pad), so on a remote the mic controls are off (audit 5.12 item 9).
const MIC_REMOTE_NOTE = 'Remote: the PC engine has no microphone, and this phone\'s mic would reach only this page. Shout with the SHOUT button or the Shout pad; the engine hears those.';
function showMicAvail() {
  const r = !!remote?.active;
  if (r && feats.micActive) { feats.stopMic(); $('micBtn').textContent = 'Enable mic'; $('micStatus').textContent = 'synthetic frames'; log('Mic stopped: this page is a remote now', 'ignored'); }
  for (const id of ['micBtn', 'resetFloor']) { $(id).disabled = r || (BRAIN && id === 'micBtn'); }
  if (!feats.micActive) $('micStatus').textContent = r ? 'PC engine detector' : 'synthetic frames'; // a remote's detector panel shows the engine's
  $('micBtn').title = r ? MIC_REMOTE_NOTE : BRAIN ? 'Brain mode: the brain uses its own microphone' : 'Use the microphone for shout detection';
}
$('micBtn').onclick = async () => {
  const btn = $('micBtn');
  if (remote?.active) { log(MIC_REMOTE_NOTE, 'ignored'); return; }
  if (BRAIN) { log('Brain mode: the brain listens with its own microphone; SHOUT sends a shout to it', 'ignored'); return; }
  if (feats.micActive) { feats.stopMic(); btn.textContent = 'Enable mic'; $('micStatus').textContent = 'synthetic frames'; log('Mic stopped', 'ignored'); return; }
  try {
    btn.textContent = '...';
    await feats.startMic(sfx.ensure());
    btn.textContent = 'Mic on';
    $('micStatus').textContent = feats.status;
    log(`Mic started (${feats.status}); frames now come from the ported front-end`, 'presence');
  } catch (err) {
    btn.textContent = 'Enable mic';
    $('micStatus').textContent = 'mic unavailable';
    log(`Mic error: ${err.message || err}`, 'ignored');
  }
};
$('resetFloor').onclick = () => { feats.resetFloor(); log('Noise floor reset', 'ignored'); };

// Shout button: hold = shout; quick tap = 450 ms shout.
const shoutBtn = $('shoutBtn');
let shoutDownAt = 0;
let brainShoutTimer = null;
let remoteShoutTimer = null;
function shoutDown() {
  if (remote?.active) { // a held shout = 400 ms shouts on the engine every 350 ms
    if (remoteShoutTimer) return;
    shoutBtn.classList.add('down'); remote.cmd({ cmd: 'shout', ms: 450 }); remoteShoutTimer = setInterval(() => remote.cmd({ cmd: 'shout', ms: 400 }), 350);
    return;
  }
  sfx.ensure(); shoutDownAt = performance.now(); shoutBtn.classList.add('down');
  if (BRAIN) {
    // POST /api/arena/shout (intensity 1) now and every 350 ms while held.
    if (brainShoutTimer) return;
    brain.shout(1); brainShoutTimer = setInterval(() => brain.shout(1), 350);
    return;
  }
  feats.setHeld(true);
}
function shoutUp(noPulse = false) {
  if (remoteShoutTimer) { clearInterval(remoteShoutTimer); remoteShoutTimer = null; shoutBtn.classList.remove('down'); return; }
  if (BRAIN) { clearInterval(brainShoutTimer); brainShoutTimer = null; shoutBtn.classList.remove('down'); return; }
  if (!feats.synthHeld) return;
  feats.setHeld(false); shoutBtn.classList.remove('down');
  if (!noPulse && performance.now() - shoutDownAt < 300) feats.pulse(450 - (performance.now() - shoutDownAt));
}
// loudness calibration: what the speakers/headphones play follows a phone sound-meter reading (js/spl_cal.js)
const spl = new SplCal({ ensureCtx: () => sfx.ensure(), storage: (() => { try { return localStorage; } catch { return null; } })(), remote: () => remote, log, device: outputDeviceName });
initSplCalUi({ spl, cfg });
// hold + vertical drag = a recorded shout at the dragged loudness (js/shout_drag.js); a plain click is the shout above
initShoutDrag({ btn: shoutBtn, cfg, pad: () => padUi, enabled: () => !BRAIN,
  setLoud: (db) => tunEls.synth_shout_db.set(db), down: shoutDown, up: shoutUp });

// Shout pad: a synthesized voice to the speakers and, through the real front-end, into the detector
// (in brain mode: sound plus an approximate POST /api/arena/shout, the brain has its own mic).
padUi = initShoutPad({ $, ensureCtx: () => sfx.ensure(), feats, cfg, log, isBrain: BRAIN, brainClient: () => brain, prefs, savePrefs, remote: () => remote, spl,
  voiceLevel: () => sfx.level('shout'), // the held SHOUT button's voice is a Shout sound: silent while that channel is off (Yarden 6.12)
  onCfg: (key, v) => remote?.local('prefs', key, v), // Speaker volume / Detector level offset: the engine's on a remote
  // a loudness demo needs the SHOUT bar to listen: from IDLE / COOLDOWN go to WARMING first (the Plan's "stay" hold is unaffected)
  prepare: () => { if (!BRAIN && !remote?.active && sm.currentState !== S.Warming && sm.currentState !== S.Fight) jumpTo('WARMING'); } });

// ------------------------------------------------------------------ presence
const presenceToggle = $('presenceToggle');
let brainPresenceTimer = null;
let sensorSentAt = -1e9; // remote: when this page last changed the sensor (the engine's echo may lag)
function setSensor(on) {
  sensorOn = on; presenceToggle.checked = on;
  if (remote?.active) { sensorSentAt = performance.now(); remote.cmd({ cmd: 'sensor', on }); return; }
  if (BRAIN) {
    // The toggle forces the brain's presence fusion; re-asserted every 20 s so it outlasts leave_timeout_sec.
    clearInterval(brainPresenceTimer); brainPresenceTimer = null;
    brain.presence(on);
    if (on) brainPresenceTimer = setInterval(() => brain.presence(true), 20000);
    log(`Presence ${on ? 'ON' : 'OFF'} -> brain POST /api/arena/presence`, 'presence');
    return;
  }
  // Sensor off = nobody is there: the fusion goes absent at once (a sim proposal; the brain's fusion keeps its leave timeout),
  // so WARMING and later states go to SUSPENDED instead of waiting leave_timeout_sec.
  if (!on) presence.forcePresent(false);
  log(`Sim presence sensor ${on ? 'ON' : 'OFF'}${on ? '' : ' -> fusion absent at once'}`, 'presence');
}
/** A manual jump to IDLE / SUSPENDED: sensor off and the fusion cleared silently, so the arena stays there until the sensor goes on again. */
function releasePresence() {
  if (BRAIN) { setSensor(false); return; }
  sensorOn = false; presenceToggle.checked = false;
  presence.clearSilently(); arena.present = false;
  log('Manual jump to IDLE / SUSPENDED: sensor off, presence cleared silently', 'presence');
}
presenceToggle.onchange = () => { sfx.ensure(); setSensor(presenceToggle.checked); };
/** Force the presence fusion present / absent (absent also switches the sensor off). On a remote: the engine's fusion. */
function forcePresence(on) {
  if (remote?.active) { if (!on) { sensorOn = false; presenceToggle.checked = false; sensorSentAt = performance.now(); } remote.cmd({ cmd: 'presence', force: on }); log(`Manual override: force ${on ? 'present' : 'absent'} (PC engine)`, 'presence'); return; }
  if (!on && sensorOn) setSensor(false);
  if (BRAIN) brain.presence(on); else presence.forcePresent(on);
  log(`Manual override: force ${on ? 'present' : 'absent'}`, 'presence');
}
$('forceAbsent').onclick = () => forcePresence(false);
$('forcePresent').onclick = () => forcePresence(true);
document.querySelectorAll('#brainStates button').forEach((b) => { b.onclick = () => { log(`Set state ${b.dataset.s} -> brain POST /api/arena/state`, 'state'); brain?.setState(b.dataset.s); }; });

// ------------------------------------------------------------------ punches
let pendingHit = null;
// Pi kiosk (?kiosk): nobody clicks this page. The mic starts by itself when the Pi has one; with no mic,
// a punch while WARMING also counts as a 1 s shout, louder with power (100-200 points, so 5-10 punches wake the shadow).
const KIOSK = new URLSearchParams(location.search).has('kiosk');
function punch(power, info) {
  if (stopped && !remote?.active) { log('Punch ignored: installation stopped (press Start)', 'ignored'); return; }
  if (labHeld() && !remote?.active) { log('Punch ignored: the LED lab holds the strip', 'ignored'); return; }
  sfx.ensure();
  power = Math.max(1, Math.min(100, power));
  if (remote?.active) { remote.cmd({ cmd: 'punch', power: Math.round(power) }); return; } // the PC engine counts it
  if (BRAIN) {
    // The brain counts it; its PunchDetected event (SSE) animates the hit, like a bag punch.
    pendingHit = info || null;
    brain.punch(Math.round(power));
    return;
  }
  bus.publish({ type: 'PunchDetected', power });
  if (KIOSK && !feats.micActive && sm.currentState === S.Warming) {
    bus.publish({ type: 'ShoutDetected', intensity: 1, duration_sec: 1, level_db: 0, db_above_floor: cfg.shout_strong_ref_db + (cfg.shout_strong_full_db - cfg.shout_strong_ref_db) * power / 100 });
  }
  landPunch(power, info, sm.currentState);
}

/** Show a punch on the arena (and, in FIGHT, damage the shadow). */
function landPunch(power, info, state) {
  info = info || { dir: Math.random() < 0.5 ? 1 : -1, hx: scene.cx + (Math.random() - 0.5) * 20, hy: scene.H * (0.42 + Math.random() * 0.15) };
  const counted = state === S.Fight;
  const t = performance.now() / 1000;
  const combo = counted && t - game.lastHitAt < 1.0 ? game.combo + 1 : 1;
  // One signature per punch (hitfx.js), shared by the LEDs, the arena and the sound.
  // The kinds come from the preset drawing this tier (per-stage mixing); its Colour shift moves the hue.
  const tier = tierOf(power);
  // Brain mode: the LEDs pick their own effect (the brain's preset), so the arena and the sound get no named signature.
  const sig = hitPicker.pick(power, { combo, rage: rig.rage, dir: info.dir, variety: sandbox() && cfg.hit_fx_variety >= 1, table: hitTable(rig.presetFor(tier)), hueShift: rig.P(tier).hue });
  scene.hit(power, info, sig); if (lightOn('light.punch') && strength('light.punch') > 0) { rig.punch(power, sig); reactMask.poke(performance.now() / 1000); } sfx.punch(power, sig);
  if (counted) brainLeds.punch(power, arena.lastScored);
  else if (state === S.Warming) brainLeds.punch(power, null); // SHOUT: lights only (tunable shout_punch, Yarden 10.12); the arena counts nothing
  if (!counted) { log(`PunchDetected power=${power.toFixed(0)} (not counted: ${state})`, 'ignored'); return; }
  game.punches = (game.punches || 0) + 1; game.maxPower = Math.max(game.maxPower || 0, power);
  game.combo = combo;
  game.lastHitAt = t;
  const rs = game.rs; rs.punches++; rs.maxCombo = Math.max(rs.maxCombo, combo); rs.maxPower = Math.max(rs.maxPower, power);
  const mult = Math.min(1 + (game.combo - 1) * 0.1, cfg.combo_max ?? 2);
  let dmg = 0;
  if (game.respawnAt == null) {
    dmg = power * cfg.damage_per_power * mult;
    game.hp = Math.max(0, game.hp - dmg);
  }
  const col = power >= 75 ? '#ffdf6a' : power >= 45 ? '#ffae6a' : '#ffffff';
  scene.floater(dmg ? `-${dmg.toFixed(0)}` : `${power.toFixed(0)}`, info.hx + info.dir * -30, info.hy - 20, col, power >= 75);
  log(`PunchDetected power=${power.toFixed(0)} dmg=${dmg.toFixed(1)}${game.combo > 1 ? ` combo ${game.combo}` : ''}${sig.kind !== 'classic' ? ` [${sig.tier} ${sig.kind}]` : ''}`, 'punch');
  if (game.hp <= 0 && game.respawnAt == null) {
    game.kos++;
    const st = { round: game.round, time: simNow - rs.t0, punches: rs.punches, maxCombo: rs.maxCombo, hardest: rs.maxPower };
    game.lastVictory = st;
    // Victory: LED finale and arena finale on one clock (no sound: Yarden 6.12) (VICTORY in hitfx.js); the fight clock pauses.
    if (lightOn('light.victory') && strength('light.victory') > 0) { rig.victory(); brainLeds.victory(rig.n); fxWin = { until: performance.now() / 1000 + VICTORY.dur, s: strength('light.victory') }; }
    scene.victory(st);
    log(`Shadow defeated, round ${st.round}: ${st.time.toFixed(1)} s, ${st.punches} punches, max combo ${st.maxCombo}, hardest hit ${st.hardest.toFixed(0)}`, 'ko');
    game.respawnAt = t + VICTORY.dur;
  }
}

/** After the victory finale: a new shadow with more health (round_hp_growth) and healing (round_regen_per_sec). */
function nextRound() {
  game.round++; game.maxHp = Math.round(game.maxHp * (1 + cfg.round_hp_growth)); game.hp = game.maxHp;
  game.rs = newRoundStats(); game.combo = 0; scene.resetDamage();
  const regen = cfg.round_regen_per_sec * (game.round - 1);
  scene.newRound(game.round, `${game.maxHp} HP${regen > 0 ? `, heals ${regen} HP/s when you pause` : ''}`);
  log(`Round ${game.round}: the shadow rises with ${game.maxHp} HP${regen > 0 ? `, heals ${regen} HP/s after 1 s without punches` : ''}`, 'ko');
}

const powerFromHold = (ms) => 30 + 70 * Math.min(1, ms / 600);
const sceneEl = $('scene');
let pdown = null;
sceneEl.addEventListener('pointerdown', (e) => {
  e.preventDefault(); sceneEl.setPointerCapture?.(e.pointerId);
  const r = sceneEl.getBoundingClientRect();
  pdown = { t: performance.now(), x: e.clientX - r.left, y: e.clientY - r.top };
});
sceneEl.addEventListener('pointerup', (e) => {
  if (!pdown) return;
  const held = performance.now() - pdown.t;
  punch(powerFromHold(held) + (Math.random() - 0.5) * 6, scene.hitInfo(pdown.x, pdown.y));
  pdown = null; scene.charge = null;
});
sceneEl.addEventListener('pointercancel', () => { pdown = null; scene.charge = null; });

document.querySelectorAll('.btn.punch').forEach((b) => {
  b.addEventListener('pointerdown', (e) => { e.preventDefault(); punch(Number(b.dataset.power) + (Math.random() - 0.5) * 14); });
});

let spaceDown = null;
const isTyping = (el) => !!el?.closest?.('textarea, select, input[type=number], input[type=range], input[type=text]');
const keyPower = { j: 25, k: 55, l: 90 };
window.addEventListener('keydown', (e) => {
  if (isTyping(e.target)) return;
  const k = e.key.toLowerCase();
  if (keyPower[k] && !e.repeat) { punch(keyPower[k] + (Math.random() - 0.5) * 14); e.preventDefault(); }
  else if (k === ' ') { if (!spaceDown) spaceDown = performance.now(); e.preventDefault(); }
  else if (k === 's' && !e.repeat) shoutDown();
  else if (k === 'p' && !e.repeat) setSensor(!sensorOn);
});
window.addEventListener('keyup', (e) => {
  const k = e.key.toLowerCase();
  if (k === ' ' && spaceDown) { punch(powerFromHold(performance.now() - spaceDown)); spaceDown = null; scene.charge = null; }
  else if (k === 's') shoutUp();
});

// ------------------------------------------------------------------ sound / lights
const impactSel = $('impactSel');
for (const o of IMPACT_CHOICES) { const op = document.createElement('option'); op.value = o.id; op.textContent = o.name; impactSel.append(op); }
if (IMPACT_CHOICES.some((o) => o.id === prefs.impact)) sfx.impactId = prefs.impact;
impactSel.value = sfx.impactId;
impactSel.onchange = () => setPrefUi('impact', impactSel.value, true); // plays it once (on the engine when a remote)
const openSel = $('openSel');
for (const o of OPEN_CHOICES) { const op = document.createElement('option'); op.value = o.id; op.textContent = o.name; openSel.append(op); }
if (OPEN_CHOICES.some((o) => o.id === prefs.fightOpen)) sfx.openId = prefs.fightOpen;
openSel.value = sfx.openId;
openSel.onchange = () => setPrefUi('open', openSel.value, true);
const soundBtn = $('soundBtn');
const renderSound = () => { soundBtn.textContent = sfx.enabled ? 'Sound on' : 'Sound off'; soundBtn.title = `All sound on/off${remote?.active ? ' on the PC engine' : ''} (each sound has its own switch in Controls)`; };
soundBtn.onclick = () => setPrefUi('sound', !sfx.enabled);
renderSound();
const ledMode = $('ledMode');
for (const id of PRESET_IDS) if (!ledMode.querySelector(`option[value="${id}"]`)) ledMode.add(new Option(PRESETS[id].name, id));
ledMode.value = rig.mode;
ledMode.onchange = () => { setPrefUi('ledMode', ledMode.value); log(`LED effects: ${PRESETS[rig.mode].name}`, 'ignored'); };
// Brain mode (default): the preset rules of the brain, or one preset pinned (sim convenience, like the dashboard's
// force). The LED panel and Controls pickers; on a remote they command the PC engine (js/preset_select.js).
const presetSel = initPresetSelect({ $, brainLeds, PRESET_NAMES, presetLabel, momentName, prefs, savePrefs, log, remote: () => remote });
/** Design sandbox on / off: the sim-only JS looks (4 columns) or the brain's renderer (5 columns). */
function setSandbox(on) {
  prefs.ledSandbox = !!on; savePrefs();
  $('ledSandbox').checked = prefs.ledSandbox;
  document.body.classList.toggle('ledSandbox', sandbox());
  if (!remote?.active) { // a remote draws the engine's strip frames: its columns follow those
    rig.setColumns(sandbox() ? COLUMNS : BRAIN_COLUMNS);
    if (!BRAIN) brainLeds.enter(sm.currentState, rig.n);
  }
  buildFxStages();
  ctlUi?.refresh(); // the victory finale's "does nothing now" note
}
$('ledSandbox').onchange = () => { setPrefUi('ledSandbox', $('ledSandbox').checked); log(prefs.ledSandbox ? 'LEDs: design sandbox (sim-only looks, not in the brain)' : 'LEDs: the brain\'s renderer (wasm)', 'ignored'); };
$('ledSandbox').checked = prefs.ledSandbox;
document.body.classList.toggle('ledSandbox', sandbox());
if (BRAIN) $('ledSandboxRow').hidden = true;

// ------------------------------------------------------------------ effect presets: mixing, preview, fine-tuning
// Saved like the tunables: only per-stage overrides and parameters changed from the defaults.
const FX_KEY = 'sw-sim-effects-v1';
const clampP = (P, v) => Math.min(P.max, Math.max(P.min, v));
try {
  const o = JSON.parse(localStorage.getItem(FX_KEY) || '{}');
  for (const [st, id] of Object.entries(o.overrides || {})) if (STAGE_BY_ID[st] && PRESETS[id]) rig.overrides[st] = id;
  for (const [st, ps] of Object.entries(o.params || {})) {
    if (!STAGE_BY_ID[st]) continue;
    const d = {}; for (const P of FX_PARAMS) if (typeof ps?.[P.key] === 'number') d[P.key] = clampP(P, ps[P.key]);
    rig.params[st] = d;
  }
} catch { /* ignore */ }
function saveFx() {
  const params = {};
  for (const [st, ps] of Object.entries(rig.params)) {
    const d = {}; for (const P of FX_PARAMS) if (ps[P.key] !== undefined && ps[P.key] !== P.def) d[P.key] = ps[P.key];
    if (Object.keys(d).length) params[st] = d;
  }
  try { localStorage.setItem(FX_KEY, JSON.stringify({ overrides: rig.overrides, params })); } catch { /* ignore */ }
}
// The sandbox effect choices (preset, per-stage presets, fine-tuning) are settings like the others (PREF_KEYS): on a remote
// they go to the PC engine, which draws the strip (verifier 5.12: before, they changed only the remote's hidden rig).
function setOverride(stage, id) {
  const o = { ...rig.overrides };
  if (id && PRESETS[id]) o[stage] = id; else delete o[stage];
  setPrefUi('fxOverrides', o);
  log(`Effects: ${STAGE_BY_ID[stage].name} from ${PRESETS[rig.presetFor(stage)].name}${id ? '' : ' (base preset)'}`, 'ignored');
}
function setFxParam(stage, key, v) {
  const P = FX_PARAMS.find((x) => x.key === key);
  const p = JSON.parse(JSON.stringify(rig.params));
  (p[stage] ||= {})[key] = clampP(P, v);
  rig.params = p; if (!remote?.active) saveFx(); // set here first: no rebuild under a dragged slider
  setPrefUi('fxParams', p);
}
/** A per-stage preset map from a command or the engine: {stage: presetId}, every name known. */
function cleanOverrides(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error(`stage presets must be an object, got ${JSON.stringify(v)}`);
  const o = {};
  for (const [st, id] of Object.entries(v)) { if (!STAGE_BY_ID[st]) throw new Error(`unknown stage ${st}`); if (!PRESETS[id]) throw new Error(`unknown preset ${id}`); o[st] = id; }
  return o;
}
/** Fine-tuning from a command or the engine: {stage: {param: number}}, clamped to each parameter's range. */
function cleanParams(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error(`fine-tuning must be an object, got ${JSON.stringify(v)}`);
  const o = {};
  for (const [st, ps] of Object.entries(v)) {
    if (!STAGE_BY_ID[st]) throw new Error(`unknown stage ${st}`);
    if (!ps || typeof ps !== 'object') throw new Error(`bad fine-tuning for ${st}`);
    const d = {};
    for (const [k, x] of Object.entries(ps)) { const P = FX_PARAMS.find((q) => q.key === k); if (!P) throw new Error(`unknown parameter ${st}.${k}`); if (!Number.isFinite(x)) throw new Error(`${st}.${k} must be a number`); d[k] = clampP(P, x); }
    o[st] = d;
  }
  return o;
}

const PREVIEW_ENERGY = [0.12, 0.37, 0.62, 0.9];
const PREVIEW_POWER = { jab: 25, hook: 55, heavy: 90 };
const PREVIEW_G = { fightRemaining: 99 };
/** Fire a stage's effect now, whatever the arena is doing (the LEDs show that stage for a moment). */
function previewStage(stage, arg) {
  if (remotePreview('stage', stage, arg)) return;
  sfx.ensure();
  const t = performance.now() / 1000;
  switch (stage) {
    case 'idle': rig.previewFor(4, S.Idle); break;
    case 'warming': rig.wStage = arg - 1; rig.previewFor(3.5, S.Warming, { energyPct: PREVIEW_ENERGY[arg] }); rig.shoutWaves.push({ t0: t, k: 1 }); break;
    case 'open': rig.previewFor(2.4, S.Fight, PREVIEW_G); rig.fightStart(); scene.fightOpen(); sfx.arenaOpen(); break;
    case 'fight': rig.previewFor(4, S.Fight, PREVIEW_G); rig.rage = Math.max(rig.rage, 0.8); break;
    case 'shout': rig.previewFor(1.8, S.Fight, PREVIEW_G); rig.shout(1, S.Fight); scene.shoutWave(1); sfx.shout(1); break;
    case 'victory':
      rig.previewFor(VICTORY.dur + 0.3, S.Fight, PREVIEW_G); rig.victory();
      scene.victory({ round: game.round || 1, time: 42, punches: 57, maxCombo: 9, hardest: 98 });
      break;
    default: { // jab / hook / heavy: one signature of the chosen kind
      const sig = hitPicker.make(stage, arg, { table: hitTable(rig.presetFor(stage)), hueShift: rig.P(stage).hue, dir: Math.random() < 0.5 ? 1 : -1 });
      const power = PREVIEW_POWER[stage], g = scene.bagGeom(), info = { dir: sig.dir, hx: scene.cx, hy: (g.top + g.bot) / 2 };
      rig.previewFor(1.9, S.Fight, PREVIEW_G);
      const v = rig.variety; rig.variety = true; rig.punch(power, sig); rig.variety = v;
      scene.hit(power, info, sig); sfx.punch(power, sig);
    }
  }
  log(`Preview: ${STAGE_BY_ID[stage].name}${arg != null ? ` ${arg}` : ''} (${PRESETS[rig.presetFor(stage)].name})`, 'ignored');
}

const fxOpen = new Set(); // fine-tune sections kept open across rebuilds
function buildFxStages() {
  const root = $('fxStages'); root.textContent = '';
  for (const st of STAGES) {
    const pid = rig.presetFor(st.id), def = PRESETS[pid][st.id];
    const box = document.createElement('div'); box.className = 'fxStage'; box.dataset.stage = st.id;
    const row = document.createElement('div'); row.className = 'fxRow';
    const nm = document.createElement('label'); nm.className = 'fxName'; nm.textContent = st.name; nm.htmlFor = `fxsel_${st.id}`;
    const sel = document.createElement('select'); sel.id = `fxsel_${st.id}`; sel.setAttribute('aria-label', `${st.name}: preset`);
    sel.add(new Option(`Base (${PRESETS[rig.preset].name})`, ''));
    for (const id of PRESET_IDS) sel.add(new Option(PRESETS[id].name, id));
    sel.value = rig.overrides[st.id] || '';
    sel.onchange = () => setOverride(st.id, sel.value);
    row.append(nm, sel);
    const eff = document.createElement('div'); eff.className = 'fxEff';
    eff.textContent = def.kinds ? Object.values(def.kinds).map((k) => k.name).join(' / ') : def.name;
    box.append(row, eff);
    // preview buttons
    const prev = document.createElement('div'); prev.className = 'fxPrev';
    const btn = (label, arg, title) => { const b = document.createElement('button'); b.type = 'button'; b.className = 'btn small'; b.textContent = label; b.dataset.preview = `${st.id}${arg != null ? `:${arg}` : ''}`; b.title = title || `Preview ${st.name}`; b.onclick = () => previewStage(st.id, arg); prev.append(b); };
    if (def.none) { const n = document.createElement('span'); n.className = 'fxNone'; n.textContent = 'nothing to preview'; prev.append(n); }
    else if (st.id === 'warming') ['25%', '50%', '75%', '100%'].forEach((l, i) => btn(`Stage ${i + 1}`, i, `Preview the bar at stage ${i + 1} (${l} full)`));
    else if (def.kinds) for (const [k, kd] of Object.entries(def.kinds)) btn(kd.label || kd.name, k, `Preview ${st.name}: ${kd.name}`);
    else btn('Preview', null);
    box.append(prev);
    // fine-tuning
    const det = document.createElement('details'); det.className = 'fxTune'; det.open = fxOpen.has(st.id);
    det.ontoggle = () => { if (det.open) fxOpen.add(st.id); else fxOpen.delete(st.id); };
    const sum = document.createElement('summary'); sum.textContent = 'Fine-tune'; det.append(sum);
    const cur = rig.P(st.id);
    for (const P of FX_PARAMS) det.append(paramRow(st.id, P, cur[P.key]));
    if (Object.keys(rig.params[st.id] || {}).some((k) => rig.params[st.id][k] !== FX_PARAMS.find((x) => x.key === k).def)) sum.classList.add('changed');
    box.append(det);
    root.append(box);
  }
}
function paramRow(stage, P, value) {
  const id = `fx_${stage}_${P.key}`;
  const row = document.createElement('div'); row.className = 'tun';
  const lab = document.createElement('label'); lab.htmlFor = id; lab.className = 'tunName';
  const nm = document.createElement('span'); nm.className = 'nm'; nm.textContent = P.name;
  const kc = document.createElement('code'); kc.className = 'key'; kc.textContent = `${stage}.${P.key}`; lab.append(nm, kc);
  const num = document.createElement('input'); num.type = 'number'; num.step = P.step; num.min = P.min; num.max = P.max; num.setAttribute('aria-label', `${STAGE_BY_ID[stage].name}: ${P.name}`);
  const unit = document.createElement('span'); unit.className = 'unit'; unit.textContent = P.unit;
  const val = document.createElement('div'); val.className = 'val'; val.append(num, unit);
  const rng = document.createElement('input'); rng.type = 'range'; rng.id = id; rng.min = P.min; rng.max = P.max; rng.step = P.step;
  const help = document.createElement('div'); help.className = 'help'; help.textContent = P.help;
  const more = document.createElement('button'); more.type = 'button'; more.className = 'moreBtn'; more.textContent = 'More…';
  const moreBox = document.createElement('div'); moreBox.className = 'more'; moreBox.hidden = true; moreBox.id = `more_${id}`; moreBox.textContent = P.more;
  more.setAttribute('aria-expanded', 'false'); more.setAttribute('aria-controls', moreBox.id);
  more.onclick = () => { moreBox.hidden = !moreBox.hidden; more.setAttribute('aria-expanded', String(!moreBox.hidden)); more.textContent = moreBox.hidden ? 'More…' : 'Less'; };
  const set = (v, src) => {
    v = Number(v); if (!Number.isFinite(v)) return;
    setFxParam(stage, P.key, v); v = rig.P(stage)[P.key];
    if (src !== rng) rng.value = v;
    if (src !== num) num.value = String(v);
    lab.classList.toggle('changed', v !== P.def);
  };
  rng.oninput = () => set(rng.value, rng);
  num.onchange = () => set(num.value, num);
  rng.value = value; num.value = String(value); lab.classList.toggle('changed', value !== P.def);
  row.append(lab, val, rng, help, more, moreBox);
  return row;
}
buildFxStages();
const overlayMode = $('overlayMode');
overlayMode.value = scene.overlays;
overlayMode.onchange = () => { scene.overlays = prefs.overlays = overlayMode.value; savePrefs(); log(`Screen overlays: ${overlayMode.value}`, 'ignored'); };
$('fxReset').onclick = () => { setPrefUi('fxOverrides', {}); setPrefUi('fxParams', {}); buildFxStages(); log('Effects: per-stage choices and fine-tuning reset', 'ignored'); };

// Now playing: the ambient of the shown state and every live effect, plus the last 8 fired.
const npEl = $('fxNow'), histEl = $('fxHistory');
const STAGE_TAG = Object.fromEntries(STAGES.map((s) => [s.id, s.id.toUpperCase()]));
function npRow(tag, preset, effect, detail, extra, cls) {
  const r = document.createElement('div'); r.className = `npRow${cls ? ` ${cls}` : ''}`;
  const b = document.createElement('b'); b.textContent = tag;
  const e = document.createElement('span'); e.className = 'npEff'; e.textContent = `${PRESETS[preset]?.name ?? preset} · ${effect}`;
  r.append(b, e);
  if (detail) { const d = document.createElement('span'); d.className = 'npDet'; d.textContent = detail; r.append(d); }
  if (extra) { const x = document.createElement('em'); x.textContent = extra; r.append(x); }
  return r;
}
function updateNowPlaying(st) {
  if (!sandbox()) { updateBrainNowPlaying(st); return; }
  const np = rig.nowPlaying(st), rows = [];
  rows.push(npRow(STAGE_TAG[np.ambient.stage] || np.ambient.stage.toUpperCase(), np.ambient.preset, np.ambient.effect, np.ambient.detail, np.preview ? 'preview' : '', 'amb'));
  for (const f of np.fx) rows.push(npRow(STAGE_TAG[f.stage], f.preset, f.effect, f.detail, `${f.left.toFixed(1)} s left`, 'fx'));
  const lv = document.createElement('div'); lv.className = 'npLevel'; lv.textContent = `frame level ${np.level.toFixed(2)} (cap 0.72)`;
  rows.push(lv);
  npEl.replaceChildren(...rows);
  const now = performance.now() / 1000;
  histEl.replaceChildren(...rig.history.map((h) => {
    const li = document.createElement('li');
    const tm = document.createElement('time'); tm.textContent = `${(now - h.at).toFixed(1)} s`;
    li.append(tm, document.createTextNode(` ${STAGE_TAG[h.stage] || h.stage} · ${PRESETS[h.preset]?.name ?? h.preset} · ${h.effect}${h.detail ? ` (${h.detail})` : ''}`));
    return li;
  }));
}

function updateBrainNowPlaying(st) {
  const b = brainLeds, rows = [];
  const err = brainLedError();
  if (err) rows.push(npRow('LEDS', 'brain', 'renderer did not load', String(err.message || err), '', 'amb'));
  else if (b.mo) rows.push(npRow(st, 'brain', b.momentLabel(), `preset moment${b.pin ? ' (pinned)' : ''}: sim and PC engine only, the brain shows its WLED look here`, 'brain renderer (wasm)', 'amb'));
  else if (b.mode) {
    const ai = arena.getStateInfo(), bar = b.mode === 'fight' ? `FIGHT bar ${(ai.fightEnergy ?? 0).toFixed(0)} / ${cfg.fight_bar_size} (full: next preset), fills ${ai.fightBarFills ?? 0}` : 'energy = the SHOUT bar';
    rows.push(npRow(b.mode.toUpperCase(), 'brain', `${presetLabel(b.preset)}${b.pin ? ' (pinned)' : ''}`, `${bar}, shout meter ${b.meter.toFixed(2)}`, 'brain renderer (wasm)', 'amb'));
  } else rows.push(npRow(st, 'brain', EFFECT_LABELS.brain[st] || 'dark', 'what the brain asks WLED for (approximated)', '', 'amb'));
  const lv = document.createElement('div'); lv.className = 'npLevel';
  lv.textContent = `frame level ${(b.mode || b.mo ? b.lastLevel : rig.level()).toFixed(2)} (the brain caps each strip's preset frame at 0.72)`;
  rows.push(lv);
  npEl.replaceChildren(...rows);
  const now = performance.now() / 1000;
  histEl.replaceChildren(...b.history.map((h) => {
    const li = document.createElement('li');
    const tm = document.createElement('time'); tm.textContent = `${(now - h.at).toFixed(1)} s`;
    li.append(tm, document.createTextNode(` ${h.mode?.toUpperCase()} · ${presetLabel(h.preset)} (${h.what})`));
    return li;
  }));
}

// ------------------------------------------------------------------ live hardware
// Served by simulator/live/bridge.py with ?live=1: frames go to the real WLED strip and
// real bag punches enter through punch(), the same path as a click on the arena.
let live = null;
// STANDBY snap: the bridge's strip pipeline (brightness, gamma, WLED bus brightness) from its status
brainLeds.stripPipe = () => live?.status?.wled;
/** The Serpentine switch applies to the 4-column layout only. */
function showLayout() { const four = $('liveLayout').value === 'four'; $('liveSerp').disabled = !four; $('serpToggle').classList.toggle('unavail', !four); }
// Brain mode: the newest frame from the bridge (brain UDP realtime or WLED's live view).
const brainFrame = { seq: 0, source: null, at: -1e9, count: 0 };
if (LIVE_REQUESTED) {
  $('livePanel').hidden = false; $('liveTag').hidden = false;
  const dot = (id, cls) => { $(id).className = `dot ${cls}`; };
  const renderBrainLive = (l) => {
    const st = l.status, w = st?.wled, br = st?.brain, hw = brain?.state?.hardware;
    $('liveTag').classList.toggle('on', l.connected && brain?.ok === true);
    if (!l.connected) { dot('wledDot', 'bad'); $('wledStatus').textContent = 'Strip: bridge not connected (retrying)'; return; }
    const fresh = performance.now() - brainFrame.at < 1500;
    const strip = w?.host ? `WLED ${w.host}` : 'no WLED (--wled none)';
    if (br?.realtime) { dot('wledDot', 'ok'); $('wledStatus').textContent = `Strip: brain realtime ${br.udp_fps} fps from ${br.udp_from}, forwarded to ${strip}`; }
    else if (fresh && brainFrame.source === 'wled') { dot('wledDot', 'ok'); $('wledStatus').textContent = `Strip: WLED effect${br?.effect ? ` "${br.effect}"` : ''}, live view from ${strip}`; }
    else { dot('wledDot', 'warn'); $('wledStatus').textContent = `Strip: ${br?.effect ? `WLED effect "${br.effect}", ` : ''}${w?.host ? `no live view (${br?.live_view})` : 'no strip to show'}; brain ${br?.udp_packets ? 'not streaming' : 'has not sent realtime yet'}`; }
    const ble = hw?.ble;
    if (brain?.ok === false) { dot('bagDot', 'bad'); $('bagStatus').textContent = `Brain: unreachable at ${br?.url ?? '?'} (${brain.lastError})`; }
    else if (ble) { dot('bagDot', ble.connected ? 'ok' : 'warn'); $('bagStatus').textContent = `Brain ${br?.url ?? ''}: bag ${ble.connected ? `connected${ble.device_name ? ` (${ble.device_name})` : ''}` : `not connected${ble.last_error ? ` (${ble.last_error})` : ''}`}`; }
    else { dot('bagDot', 'warn'); $('bagStatus').textContent = 'Brain: connecting...'; }
  };
  const renderLive = (l) => {
    if (BRAIN) { renderBrainLive(l); return; }
    remote?.onStatus(l.status);
    const st = l.status, w = st?.wled, b = st?.bag;
    $('liveTag').classList.toggle('on', l.connected && !!w?.streaming);
    if (!l.connected) { dot('wledDot', 'bad'); $('wledStatus').textContent = 'Strip: bridge not connected (retrying)'; dot('bagDot', 'bad'); $('bagStatus').textContent = 'Bag: -'; return; }
    $('liveTake').hidden = st?.owner !== false || !!st?.engine?.connected;
    if (st?.owner === false && st?.engine?.connected) { dot('wledDot', w?.streaming ? 'ok' : 'warn'); $('wledStatus').textContent = `Strip: driven by the PC engine${w?.streaming ? `, ${w.fps} fps to WLED ${w.host}` : ' (no frames yet)'}`; }
    else if (st?.owner === false) { dot('wledDot', 'warn'); $('wledStatus').textContent = 'Strip: another tab is driving it'; }
    else if (!l.enabled) { dot('wledDot', 'warn'); $('wledStatus').textContent = `Strip: mirroring off (WLED ${w?.host ?? ''} back on its own effect)`; }
    else if (w?.streaming) { dot('wledDot', 'ok'); $('wledStatus').textContent = `Strip: live, ${w.fps} fps to WLED ${w.host} (${w.leds} LEDs, ${l.layout === 'one' ? 'one column' : `${l.count / 4 | 0} per column`})`; }
    else { dot('wledDot', 'warn'); $('wledStatus').textContent = `Strip: waiting for frames (WLED ${w?.host ?? '?'})`; }
    if (!b) return;
    const ok = b.state === 'connected';
    dot('bagDot', ok ? 'ok' : (b.state === 'disabled' || b.state === 'unavailable' || b.state === 'error') ? 'bad' : 'warn');
    $('bagStatus').textContent = ok ? `Bag: connected, fight mode ${b.fight ? 'on' : 'off'}, ${b.punches} punches` : `Bag: ${b.state}${b.detail ? ` (${b.detail})` : ''}`;
  };
  live = new LiveLink({
    log,
    onStatus: renderLive,
    onFrame: (f) => {
      if (!BRAIN) { remote?.onFrame(f); return; }
      unstripFrame(f.rgb, f.rgb.length / 3, live.serpentine, rig);
      Object.assign(brainFrame, { seq: f.seq, source: f.source, at: performance.now(), count: f.rgb.length / 3 });
    },
    onMessage: (m) => { remote?.onMessage(m); engine?.onMessage(m); },
    onPunch: (m) => { if (live.status?.owner === false) return; log(`Bag punch: ${m.accel} m/s^2 -> power ${m.power.toFixed(0)}`, 'punch'); punch(m.power); },
  });
  live.setSmoothing(cfg.out_release_ms, cfg.out_floor);
  const mirror = $('liveMirror'), serp = $('liveSerp'), lay = $('liveLayout');
  mirror.checked = live.enabled = prefs.liveMirror; serp.checked = live.serpentine = prefs.liveSerp;
  lay.value = live.layout = stripLayout(prefs.liveLayout); showLayout();
  // Strip layout (one column over the whole strip, or 4 columns): the engine writes the strip, so a remote sends it there.
  lay.onchange = () => { const v = stripLayout(lay.value); if (remote?.active) { remote.cmd({ cmd: 'strip', layout: v }); return; } live.layout = prefs.liveLayout = v; savePrefs(); showLayout(); renderLive(live); };
  mirror.onchange = () => { if (remote?.active) { remote.cmd({ cmd: 'strip', mirror: mirror.checked }); return; } live.enabled = prefs.liveMirror = mirror.checked; savePrefs(); renderLive(live); };
  $('liveTake').onclick = () => live.take();
  serp.onchange = () => { if (remote?.active) { remote.cmd({ cmd: 'strip', serpentine: serp.checked }); return; } live.serpentine = prefs.liveSerp = serp.checked; savePrefs(); };
  if (BRAIN) $('liveLayoutWrap').hidden = $('liveLayoutNote').hidden = true; // the brain's frames are laid out by the bridge
  if (ENGINE_REQUESTED) live.enabled = mirror.checked = true; // the engine always drives the strip
  else if (!BRAIN) remote = new RemoteMode({ live, log, playlist, sfx, rig, ...remoteHooks() });
}

if (BRAIN) {
  // The brain owns the game, the mic, the music and the tunables: hide the JS engine's panels.
  document.body.classList.add('brainMode');
  $('liveTag').textContent = 'BRAIN'; $('liveTag').title = 'Real brain-rs via the bridge';
  for (const id of ['detectorPanel', 'musicBar', 'ledMode', 'mirrorToggle', 'fxPanel', 'fxNowWrap']) $(id).hidden = true;
  $('brainStates').hidden = false; $('presRow').hidden = true;
  $('micBtn').disabled = true; $('micBtn').title = 'Brain mode: the brain uses its own microphone';
  document.querySelector('.brand small').textContent = 'live brain';
  brain = new BrainClient({
    log,
    onEvent: (type, d) => onBrainEvent(type, d),
  });
  brain.start();
}

function onBrainEvent(type, d) {
  switch (type) {
    case 'StateChanged': log(`${d.from} -> ${d.to}`, 'state'); onStateEnter(d.to, d.from); break;
    case 'PresenceDetected': log(`PresenceDetected { detected: ${d.detected} }`, 'presence'); break;
    case 'ShoutDetected': {
      const st = brain.info().currentState, pts = shoutPoints({ ...cfg, ...brain.tunables }, d.duration_sec, d.db_above_floor ?? 0);
      log(`ShoutDetected intensity=${(d.intensity ?? 0).toFixed(2)}${st === S.Warming ? ` (+${pts.toFixed(1)} SHOUT bar)` : st === S.Fight ? ` (+${pts.toFixed(1)} FIGHT bar)` : ` (ignored: ${st})`}`, st === S.Warming ? 'shout' : 'ignored');
      sfx.shout(d.intensity ?? 1); if (lightOn('light.shout') && strength('light.shout') > 0) rig.shout((d.intensity ?? 1) * strength('light.shout'), st);
      if (st === S.Fight) scene.shoutWave(d.intensity ?? 1);
      if (st !== S.Warming) { const fl = $('shoutFlash'); fl.classList.add('on'); setTimeout(() => fl.classList.remove('on'), 120); } // WARMING: the SHOUT bar fills, no whole-strip flash
      if (st === S.Warming) scene.floater(`+${pts.toFixed(0)}`, scene.W / 2 + (Math.random() < 0.5 ? -1 : 1) * (40 + Math.random() * 50), scene.bagGeom().top + 30, '#d6a8ff');
      break;
    }
    case 'PunchDetected': {
      const info = pendingHit; pendingHit = null;
      landPunch(d.power ?? 0, info, brain.info().currentState);
      break;
    }
    case 'FightEnded': game.endReason = d.reason; log(`FightEnded { reason: ${d.reason} }`, 'state'); break;
    case 'EnergyFull': case 'FightStarted': case 'SessionEnded': case 'MusicStarted': case 'MusicStopped': log(type, type === 'EnergyFull' ? 'state' : 'ignored'); break;
    default: log(`${type} ${JSON.stringify(d)}`, 'ignored');
  }
}

// ------------------------------------------------------------------ fidelity toggles (game rules: on a remote, the engine's)
for (const key of ['fixInactivity', 'fixRearm', 'koEnds', 'musicPlayback']) { const el = $(key); el.checked = !!prefs[key]; el.onchange = () => setPrefUi(key, el.checked); }

// ------------------------------------------------------------------ settings kept in prefs, mirrored with the PC engine
// The engine's own values of these go out in engine_state.prefs and a remote changes them with {cmd: 'prefs', set, play}
// (audit 5.12: before, they changed only the remote page). setPref applies one here: on a local page or the engine for real,
// on a remote for display only (the engine plays and runs it).
const PREF_KEYS = ['sound', 'impact', 'open', 'fixInactivity', 'fixRearm', 'koEnds', 'musicPlayback', 'padSpeaker', 'padOffsetDb', 'ledSandbox', 'ledMode', 'fxOverrides', 'fxParams'];
const prefValues = () => ({ sound: !!sfx.enabled, impact: sfx.impactId, open: sfx.openId, fixInactivity: !!prefs.fixInactivity, fixRearm: !!prefs.fixRearm, koEnds: !!prefs.koEnds,
  musicPlayback: !!prefs.musicPlayback, padSpeaker: padUi.state.speaker, padOffsetDb: padUi.state.offsetDb, ledSandbox: !!prefs.ledSandbox,
  ledMode: rig.mode, fxOverrides: { ...rig.overrides }, fxParams: JSON.parse(JSON.stringify(rig.params)) });
function setPref(key, v, { play = false } = {}) {
  const R = !!remote?.active;
  const bool = () => { if (typeof v !== 'boolean') throw new Error(`${key} must be true or false, got ${JSON.stringify(v)}`); return v; };
  const num = () => { if (!Number.isFinite(v)) throw new Error(`${key} must be a number, got ${JSON.stringify(v)}`); return v; };
  switch (key) {
    case 'sound':
      sfx.enabled = prefs.sound = bool(); renderSound();
      if (!R) { if (!sfx.enabled) sfx.stopMusic(); else { sfx.ensure(); if (sm.currentState === S.Fight) sfx.startMusic(); } }
      break;
    case 'impact':
      if (!IMPACT_CHOICES.some((o) => o.id === v)) throw new Error(`unknown punch sound ${v}`);
      sfx.impactId = prefs.impact = impactSel.value = v;
      if (play && !R) { sfx.ensure(); sfx.punch(60, null); }
      break;
    case 'open':
      if (!OPEN_CHOICES.some((o) => o.id === v)) throw new Error(`unknown fight start sound ${v}`);
      sfx.openId = prefs.fightOpen = openSel.value = v;
      if (play && !R) { sfx.ensure(); sfx.lastOpen = 0; sfx.arenaOpen(); }
      break;
    case 'fixInactivity': prefs.fixInactivity = $('fixInactivity').checked = fixes.resetInactivityOnFight = bool(); break;
    case 'fixRearm': prefs.fixRearm = $('fixRearm').checked = fixes.rearmPresence = bool(); break;
    case 'koEnds': prefs.koEnds = $('koEnds').checked = bool(); break;
    case 'musicPlayback':
      prefs.musicPlayback = $('musicPlayback').checked = bool();
      if (!R && !BRAIN) { if (!v) feats.setPlaybackActive(false); else if (sm.currentState === S.Fight) feats.setPlaybackActive(true); }
      break;
    case 'padSpeaker': padUi.setCfg({ speaker: num() }); break;
    case 'padOffsetDb': padUi.setCfg({ offsetDb: num() }); break;
    case 'ledSandbox': setSandbox(bool()); break;
    // the sandbox look (rebuilt only on a real change: an echo of this page's own slider must not rebuild under the drag)
    case 'ledMode':
      if (!PRESETS[v]) throw new Error(`unknown LED preset ${JSON.stringify(v)}`);
      if (rig.mode !== v) { rig.mode = prefs.ledMode = ledMode.value = v; buildFxStages(); }
      break;
    case 'fxOverrides': { const o = cleanOverrides(v); if (!sameValue(o, rig.overrides)) { rig.overrides = o; if (!R) saveFx(); buildFxStages(); } break; }
    case 'fxParams': { const p = cleanParams(v); if (!sameValue(p, rig.params)) { rig.params = p; if (!R) saveFx(); buildFxStages(); } break; }
    default: throw new Error(`unknown setting ${key}`);
  }
  savePrefs();
}
/** A setting changed on this page: applied here, and on a remote sent to the engine (play: the engine plays the new sound once). */
function setPrefUi(key, v, play = false) {
  try { setPref(key, v, { play }); } catch (e) { log(`Setting ${key} not changed: ${e.message}`, 'ignored'); return; }
  remote?.local('prefs', key, v, { play });
}

// ------------------------------------------------------------------ tunables UI
const tunEls = {};
/** One tunable's row (label, number, slider, help, More...): registers tunEls[key]. `over` = { name, help } to relabel. */
function tunRow(t, over = {}) {
  if (typeof t === 'string') t = TUNABLES.find((x) => x.key === t);
  const row = document.createElement('div'); row.className = 'tun'; row.dataset.tkey = t.key;
  const lab = document.createElement('label'); lab.htmlFor = `t_${t.key}`; lab.className = 'tunName';
  const nm = document.createElement('span'); nm.className = 'nm'; nm.textContent = over.name || t.name;
  const kc = document.createElement('code'); kc.className = 'key'; kc.textContent = t.key; lab.append(nm, kc);
  const num = document.createElement('input'); num.type = 'number'; num.step = t.step; num.min = t.min; num.max = t.max; num.setAttribute('aria-label', t.name);
  const unit = document.createElement('span'); unit.className = 'unit'; unit.textContent = t.unit || '';
  const val = document.createElement('div'); val.className = 'val'; val.append(num, unit);
  const rng = document.createElement('input'); rng.type = 'range'; rng.id = `t_${t.key}`; rng.min = t.min; rng.max = t.max; rng.step = t.step;
  const help = document.createElement('div'); help.className = 'help'; help.textContent = over.help || t.help;
  const more = document.createElement('button'); more.type = 'button'; more.className = 'moreBtn'; more.textContent = 'More…';
  const moreBox = document.createElement('div'); moreBox.className = 'more'; moreBox.hidden = true; moreBox.id = `more_${t.key}`; moreBox.textContent = t.more;
  more.setAttribute('aria-expanded', 'false'); more.setAttribute('aria-controls', moreBox.id);
  more.onclick = () => { moreBox.hidden = !moreBox.hidden; more.setAttribute('aria-expanded', String(!moreBox.hidden)); more.textContent = moreBox.hidden ? 'More…' : 'Less'; };
  const set = (v, src) => {
    v = Number(v); if (!Number.isFinite(v)) return;
    if (t.int) v = Math.round(v);
    cfg[t.key] = v;
    if (src !== rng) rng.value = v;
    if (src !== num) num.value = t.bool ? String(v) : formatValue(t, v);
    lab.classList.toggle('changed', formatValue(t, v) !== formatValue(t, t.def));
    row.querySelectorAll('.quickBtn').forEach((b) => b.setAttribute('aria-pressed', String(Number(b.dataset.v) === v)));
    onTunable(t.key);
    if (src !== 'engine' && src !== 'batch') remote?.local('cfg', t.key, v); // remote: the change goes to the PC engine ('batch': the caller sends one command)
    if (!remote?.active) saveTunables(cfg);
  };
  rng.oninput = () => set(rng.value, rng);
  num.onchange = () => set(num.value, num);
  tunEls[t.key] = { set };
  row.append(lab, val, rng);
  if (t.quick) { // one click per value to compare (config.js `quick`): applied like the slider, sent to the engine on a remote
    const q = document.createElement('div'); q.className = 'quick';
    for (const { v, label } of t.quick) {
      const b = document.createElement('button'); b.type = 'button'; b.className = 'quickBtn'; b.textContent = label; b.dataset.v = String(v);
      b.onclick = () => set(v, b); q.append(b);
    }
    row.append(q);
  }
  row.append(help, more, moreBox);
  set(cfg[t.key]);
  return row;
}
// Tunables shown inside a Controls item instead of the Game tuning list.
const TUN_EMBEDDED = new Set(['energy_decay_per_sec', 'beat_dance', 'drum_hits', 'hit_fx_intensity', ...CTL_ITEMS.flatMap((i) => (i.sliders || []).map((x) => x.key))]);
function buildTunables() {
  const root = $('tunables'); root.textContent = '';
  for (const [sec, title] of Object.entries(SECTIONS)) {
    const det = document.createElement('details'); det.className = 'group'; det.open = sec === 'arena' || sec === 'sim';
    const sum = document.createElement('summary'); sum.textContent = title; det.append(sum);
    for (const t of TUNABLES.filter((x) => x.section === sec && !TUN_EMBEDDED.has(x.key))) det.append(tunRow(t));
    root.append(det);
  }
}
function onTunable(key) {
  ctlUi?.onTunable(key);
  updateShoutLoud();
  if (key === 'leds_per_column' && rig.n !== cfg.leds_per_column) { rig.resize(cfg.leds_per_column); brainLeds.enter(sm.currentState, rig.n); }
  if (key === 'synth_shout_db') feats.synthDb = cfg.synth_shout_db;
  if (key === 'heavy_signatures') brainLeds.setSignatures(cfg.heavy_signatures >= 1);
  if (key === 'shout_meter_shout_scale') brainLeds.updateMeterScale();
  if (key === 'fight_shout_red') brainLeds.updateShoutRed();
  if (key === 'shout_fill_boost' || key === 'shout_low_flame') brainLeds.updateLook();
  if (key === 'shout_alive' || key === 'shout_sparks' || key === 'shout_charge') brainLeds.updateLife();
  if (key === 'shout_flicker' || key === 'shout_flicker_dir' || key === 'shout_electric') brainLeds.updateElec();
  if (key === 'shout_fill_hue' || key === 'shout_white_point' || key === 'shout_white_exp') brainLeds.updateFill();
  if (key === 'strong_echoes' || key === 'timing_fall_from_led0' || key === 'punch_flash_ms' || key === 'echo_zone' || key === 'echo_fade_ms' || key.startsWith('meter_')) brainLeds.updateFx();
  if (key.startsWith('punch_fx_')) brainLeds.updateFightLook(); // led.punch_fx: the open choices for 7.12 (config.js `punchFx`)
  if (key === 'out_release_ms' || key === 'out_floor') live?.setSmoothing(cfg.out_release_ms, cfg.out_floor);
  if (key === 'hat_sparkle') applyBeatGates();
  if (key === 'beat_dance' || key === 'drum_hits' || key === 'beat_flash_mix' || key === 'beat_smooth') applyBeatGates();
  if (key === 'hit_fx_variety') rig.variety = cfg.hit_fx_variety >= 1;
  if (key === 'hit_fx_intensity') { rig.intensity = cfg.hit_fx_intensity * strength('light.punch'); scene.intensity = cfg.hit_fx_intensity; }
}
// Controls panel state (controls.js): every sound and light layer on/off. All on = today's behaviour.
let ctlState = loadControls();
try { if (ENGINE_REQUESTED || localStorage.getItem(CTL_KEY) == null) for (const it of CTL_ITEMS) if (it.mixId && !it.defaultOff) ctlState[it.id] = sfx.mix[it.mixId].on; } catch { /* no storage: defaults */ } // default-off items (the shout chime, 5.12) stay off: a fresh mixer has every channel on
for (const [id, v] of Object.entries(PICKS.ctl)) if (id in ctlState && typeof v === 'boolean') ctlState[id] = v; // a fresh profile starts from the picks
let ctlUi = null;
/** Beat dance / drum hits: the layer switch AND the tunable (0 = off, 1 as is, 2 stronger, 3 subtler). */
function applyBeatGates() {
  brainLeds.beatOn = !!ctlState['light.beat'] && cfg.beat_dance >= 1;
  brainLeds.beat.s = { ...beatStyle(['', '', 'stronger', 'subtler', 'flash', 'mix', 'smooth'][cfg.beat_dance] || ''), mixFlash: cfg.beat_flash_mix, smoothness: cfg.beat_smooth, danceHat: BEAT_STYLE.danceHat * (cfg.hat_sparkle ?? 1) };
  brainLeds.beat.drums = ctlState['light.drums'] ? cfg.drum_hits : 0; // 0 off, 1 all together, 2 instruments
}
buildTunables();

// ---- Mixer (Yarden 21.11): one place for every effect: on/off, volume, a test button ----
const MIX_TESTS = {
  punch: () => sfx.punch(60, null),
  open: () => { sfx.lastOpen = 0; sfx.arenaOpen(); },
  shout: () => sfx.shout(1),
  defeat: () => sfx.defeat(),
  music: () => { if (sfx.music || playlist.playing) { sfx.stopMusic(); return; } sfx.ensure(); sfx.startMusic(); setTimeout(() => sfx.stopMusic(), 8000); },
  wind: () => { ambience.setup(); ambience.windUntil = sfx.ctx.currentTime + 5; },
  heartwarm: () => { ambience.setup(); const t = sfx.ctx.currentTime + 0.05; for (let i = 0; i < 5; i++) ambience.beat(t + i * 0.6, 0.3 + 0.15 * i, 0.6, true); }, // ▶: a warm-up heartbeat speeding up as the bar fills
  heart: () => { ambience.setup(); const t = sfx.ctx.currentTime + 0.05; for (let i = 0; i < 5; i++) ambience.beat(t + i, warnLevel(5 - i, 5), 1); }, // ▶: the 5 s fade of the pre-timeout heartbeat (50 % -> 0)
};
// ▶ on a light item: play that layer once on the LED columns (and so the real strip), whatever the arena is doing.
// Layers the brain renderer draws play on a scratch renderer (brainleds.js preview); the idle glow, cooldown fire and
// the sandbox's fight-start / victory show their look for a few seconds.
const lightPreviewState = (state, sec, sb = false) => { brainLeds.pv?.r.free(); brainLeds.pv = null; const from = performance.now() / 1000, until = from + sec; lightPv = { state, until, from, sec, sandbox: sb }; rig.previewFor(sec, state, PREVIEW_G); return until; };
const brainPreview = (kind) => { lightPv = null; return brainLeds.preview(kind, rig.n); };
const LIGHT_PREVIEWS = {
  'light.shout': () => brainPreview('shout'),
  'light.meter': () => brainPreview('meter'),
  'light.punch': () => brainPreview('punch'),
  'light.background': () => brainPreview('background'),
  fullbar: () => brainPreview('fullbar'),
  'light.beat': () => brainPreview('beat'),
  'light.drums': () => brainPreview('drums'),
  'light.idle': () => { lightPreviewState(S.Idle, 8); }, // a whole breath from its floor
  'light.cooldown': () => { lightPreviewState(S.Cooldown, 5); },
  'light.fightlook': () => brainPreview('fightlook'),
  'light.punchflash': () => brainPreview('flash'),
  'light.strongpunch': () => brainPreview('strong'),
  'light.timing': () => brainPreview('timing'),
  'light.barfull': () => brainPreview('explosion'),
  'light.fightstart': () => { if (!sandbox()) { brainPreview('explosion'); return; } lightPreviewState(S.Fight, 2.4, true); rig.fightStart(); fxWin = { until: performance.now() / 1000 + 2.4, s: strength('light.fightstart') }; },
  'light.victory': () => { lightPreviewState(S.Fight, VICTORY.dur + 0.3, true); rig.victory(); fxWin = { until: performance.now() / 1000 + VICTORY.dur, s: strength('light.victory') }; },
};
// On a remote every ▶ (sound tests, light previews, Effects previews) plays on the PC engine: this page is silent and draws
// the engine's frames, so a local preview was neither heard nor seen (audit 5.12 item 6).
function remotePreview(kind, id, arg) {
  if (!remote?.active) return false;
  remote.cmd({ cmd: 'preview', kind, id, ...(arg != null ? { arg } : {}) });
  log(`Preview on the PC engine: ${kind} ${id}${arg != null ? ` ${arg}` : ''}`, 'ignored');
  return true;
}
const TESTS_UI = Object.fromEntries(Object.entries(MIX_TESTS).map(([id, fn]) => [id, () => remotePreview('sound', id) || fn()]));
const PREVIEWS_UI = Object.fromEntries(Object.entries(LIGHT_PREVIEWS).map(([id, fn]) => [id, () => remotePreview('light', id) || fn()]));
/** The engine's 'preview' command: run one ▶ here. */
function runPreview({ kind, id, arg }) {
  const fn = kind === 'sound' ? MIX_TESTS[id] : kind === 'light' ? LIGHT_PREVIEWS[id] : kind === 'stage' && STAGE_BY_ID[id] ? () => previewStage(id, arg) : null;
  if (!fn) throw new Error(`no ${kind} preview ${id}`);
  sfx.ensure(); fn();
}
const saveMix = () => { prefs.mix = sfx.mix; savePrefs(); };
// A volume or strength slider moved on this page (Controls or Plan tab): applied here and, on a remote, sent to the
// PC engine; a remote never writes the engine's values into its own saved settings (they are restored on disengage).
function setVolumeUi(id, v) { sfx.setMix(id, { vol: v }); saveMix(); remote?.local('mix', id, v); }
function setStrengthUi(id, v) { ctlStr[id] = v; if (!remote?.active) saveStrengths(ctlStr); applyControls(ctlState, true); remote?.local('str', id, v); }

/** Push the Controls state onto the layers. Sounds: the Mixer channel's on flag; lights: the gates. */
function applyControls(st, init = false) {
  ctlState = st;
  for (const it of CTL_ITEMS) {
    const want = !!st[it.id];
    if (it.mixId && sfx.mix[it.mixId].on !== want) sfx.setMix(it.mixId, { on: want });
  }
  saveMix();
  brainLeds.gate.shout = !!st['light.shout']; brainLeds.gate.meter = !!st['light.meter']; brainLeds.gate.punch = !!st['light.punch']; brainLeds.gate.background = !!st['light.background'];
  brainLeds.moments = !!st['leds.moments']; // the preset's idle look, fight start and victory (off by default)
  applyBeatGates();
  const S2 = brainLeds.strength; S2.shout = strength('light.shout'); S2.meter = strength('light.meter'); S2.punch = strength('light.punch'); S2.background = strength('light.background');
  S2.beat = strength('light.beat'); S2.drums = strength('light.drums');
  const G2 = brainLeds.gate; G2.flash = !!st['light.punchflash']; G2.strong = !!st['light.strongpunch']; G2.timing = !!st['light.timing']; G2.barfull = !!st['light.barfull']; G2.fightstart = !!st['light.fightstart']; G2.fightlook = !!st['light.fightlook'];
  S2.flash = strength('light.punchflash'); S2.strong = strength('light.strongpunch'); S2.timing = strength('light.timing'); S2.barfull = strength('light.barfull'); S2.fightstart = strength('light.fightstart'); S2.fightlook = strength('light.fightlook');
  brainLeds.updateFx();
  rig.intensity = cfg.hit_fx_intensity * strength('light.punch'); ambience.strength = strength('sound.heart'); ambience.strengthWarm = strength('sound.heartwarm'); ambience.warnOn = !!st['sound.heart']; ambience.warmOn = !!st['sound.heartwarm'];
  // music muted: the speakers are not playing it, so the mic gets no extra margin for it
  if (!BRAIN && sm.currentState === S.Fight && prefs.musicPlayback) feats.setPlaybackActive(sfx.isOn('music'));
  if (!init) { const off = CTL_ITEMS.filter((i) => !st[i.id]).map((i) => i.name); log(off.length ? `Controls off: ${off.join(', ')}` : 'Controls: everything on', 'ignored'); }
}
// Saved Controls state wins over the Mixer's own saved on/off (one source of truth from here on).
applyControls(ctlState, true);
ctlUi = initControls({
  $, sfx, cfg, TUNABLES, SECTIONS, brain: BRAIN, state: ctlState, MIX_MAX, tests: TESTS_UI,
  tunRow: (key, over) => tunRow(key, over),
  apply: (st) => { applyControls(st); musicView?.reapply(); remote?.controls(st); }, // the Music only isolation stays on top
  onVolume: (id, v) => setVolumeUi(id, v),
  strengths: ctlStr,
  onStrength: (id, v) => setStrengthUi(id, v),
  previews: PREVIEWS_UI,
  demoRow: () => padUi.demoRow('controls'),
  canSave: () => !remote?.active,
  sandbox: () => sandbox(),
  mic: { on: () => !!feats.micActive, toggle: () => $('micBtn').onclick(), remoteNote: () => (remote?.active ? MIC_REMOTE_NOTE : '') },
});
initPunchFxGallery({
  root: $('controlsRoot'), effects: PUNCH_FX, roles: brainLeds.fx, brain: !!BRAIN, remote: () => remote,
  test: (id, p) => { try { fxTest(id, p); } catch (e) { log(e.message, 'ignored'); } },
  setRole: (id, r) => { try { setFxRole(id, r); } catch (e) { log(e.message, 'ignored'); } },
});
$('mixReset').onclick = () => {
  for (const [id, m] of Object.entries(MIX_DEFAULT())) setVolumeUi(id, m.vol); // on a remote each volume goes to the engine
  const d = defaults(); tunEls.hit_fx_intensity.set(d.hit_fx_intensity);
  ctlUi.refresh(); log('Volumes reset to the approved levels', 'ignored');
};
$('exportBtn').onclick = () => { const box = $('yamlBox'); box.hidden = false; $('yamlOut').value = exportYaml(cfg); };
$('copyYaml').onclick = async () => { try { await navigator.clipboard.writeText($('yamlOut').value); $('copyYaml').textContent = 'Copied'; } catch { $('yamlOut').select(); } setTimeout(() => { $('copyYaml').textContent = 'Copy'; }, 1200); };
// Arena screen: how loud the SHOUT button shouts (synth_shout_db, a tunable the engine applies too) and what that fills
function updateShoutLoud() {
  const rng = $('shoutLoud'); if (!rng) return;
  const db = cfg.synth_shout_db, mod = shoutModifier(cfg, db), pps = cfg.shout_points_per_sec * mod;
  if (document.activeElement !== rng) rng.value = db;
  $('shoutLoudVal').textContent = `${db} dB`;
  $('shoutLoudRate').textContent = db < cfg.shout_margin_db
    ? `below ${cfg.shout_margin_db} dB: does not count as a shout`
    : `x${mod.toFixed(2)}: ${Math.round(pps)} pts/s, bar full in ${(cfg.shout_bar_size / Math.max(pps, 1e-6)).toFixed(1)} s of shouting`;
}
$('shoutLoud').oninput = () => tunEls.synth_shout_db.set($('shoutLoud').value, $('shoutLoud'));
updateShoutLoud();
/** Set many tunables at once: on a remote one 'tunables' command carries them all (one engine publish, not one per key). */
function setTunables(values) {
  for (const [k, v] of Object.entries(values)) tunEls[k]?.set(v, 'batch');
  if (remote?.active) remote.localMany('cfg', Object.fromEntries(Object.keys(values).filter((k) => tunEls[k]).map((k) => [k, cfg[k]])));
}
$('resetBtn').onclick = () => { setTunables(defaults()); log('Tunables reset to config.yaml defaults', 'ignored'); };

// ------------------------------------------------------------------ strips canvas
const strips = $('strips'); const sctx = strips.getContext('2d');
function drawStrips() {
  const r = strips.getBoundingClientRect(); const dpr = Math.min(window.devicePixelRatio || 1, 2);
  if (strips.width !== Math.round(r.width * dpr)) { strips.width = Math.round(r.width * dpr); strips.height = Math.round(r.height * dpr); }
  sctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  const W = r.width, H = r.height; sctx.clearRect(0, 0, W, H);
  // The columns laid out horizontally (bottom LED on the left) so every LED is visible.
  const k = rig.cols.length, pad = 6, labelW = 26, rowH = (H - pad * 2) / k, n = rig.n;
  const ledW = (W - pad * 2 - labelW) / n;
  sctx.font = '10px ui-monospace, monospace'; sctx.textBaseline = 'middle';
  for (let c = 0; c < k; c++) {
    const y = pad + c * rowH;
    sctx.fillStyle = '#77768a'; sctx.fillText(`C${c + 1}`, pad, y + rowH / 2);
    const a = rig.cols[c];
    for (let i = 0; i < n; i++) {
      const R = a[i * 3] * 255 | 0, G = a[i * 3 + 1] * 255 | 0, B = a[i * 3 + 2] * 255 | 0;
      sctx.fillStyle = `rgb(${R},${G},${B})`;
      sctx.fillRect(pad + labelW + i * ledW + (ledW > 3 ? 0.5 : 0), y + rowH * 0.18, Math.max(1, ledW - (ledW > 3 ? 1 : 0)), rowH * 0.64);
    }
  }
}

// ------------------------------------------------------------------ panels
const chips = [...document.querySelectorAll('#stateChips span')];
// Click a state chip to jump there; clicking FIGHT during a fight restarts it. The state
// machine only allows certain steps, so walk the shortest allowed path (e.g. FIGHT ->
// COOLDOWN -> IDLE -> WARMING), running the normal enter/exit logic on every step.
const ALL_STATES = Object.values(S);
function statePath(from, to) {
  if (from === to) {
    if (to !== S.Fight) return [];
    return [...statePath(from, S.Idle), ...statePath(S.Idle, S.Fight)]; // restart the fight
  }
  const prev = new Map([[from, null]]), q = [from];
  while (q.length) {
    const a = q.shift();
    if (a === to) break;
    for (const b of ALL_STATES) if (!prev.has(b) && canTransitionTo(a, b)) { prev.set(b, a); q.push(b); }
  }
  const path = []; for (let x = to; x && x !== from; x = prev.get(x)) path.unshift(x);
  return path;
}
async function jumpTo(target, { force: byForce = false } = {}) {
  if (remote?.active) { remote.cmd({ cmd: 'jump', state: target }); return; }
  if (stopped) { log(`Jump to ${target} refused: installation stopped (press Start)`, 'ignored'); return; }
  if (force?.target && !byForce && target !== force.target) { log(`Jump to ${target} refused: the game is forced to ${force.target} (stop forcing first)`, 'ignored'); return; }
  const from = BRAIN ? (brain?.info().currentState || S.Idle) : sm.currentState;
  if (target === S.Idle || target === S.Suspended) releasePresence();
  const path = statePath(from, target);
  if (!path.length) return;
  log(`Jump ${from} -> ${path.join(' -> ')}`, 'state');
  for (const st of path) {
    if (BRAIN) await brain?.setState(st);
    else sm.transition(st);
  }
}
chips.forEach((c) => {
  c.setAttribute('role', 'button'); c.tabIndex = 0;
  c.title = c.dataset.s === 'FIGHT' ? 'Jump to FIGHT (click again to restart the fight)' : `Jump to ${c.dataset.s}`;
  c.onclick = () => jumpTo(c.dataset.s);
  c.onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); jumpTo(c.dataset.s); } };
});
const STATE_COLOR = { SUSPENDED: 'var(--s-SUSPENDED)', IDLE: 'var(--s-IDLE)', WARMING: 'var(--s-WARMING)', FIGHT: 'var(--s-FIGHT)', COOLDOWN: 'var(--s-COOLDOWN)' };
const pct = (x) => `${Math.max(0, Math.min(100, x * 100)).toFixed(1)}%`;
const DB_MIN = -90, DB_MAX = 0;
const dbPos = (db) => (Math.min(Math.max(db, DB_MIN), DB_MAX) - DB_MIN) / (DB_MAX - DB_MIN);

function updatePanels(info) {
  const st = info.currentState;
  ui?.tick(info);
  chips.forEach((c) => { const on = c.dataset.s === st; c.classList.toggle('on', on); c.style.setProperty('--c', STATE_COLOR[c.dataset.s]); });
  const tag = $('stateTag'); tag.textContent = st; tag.style.setProperty('--c', STATE_COLOR[st]);
  $('stState').textContent = st;
  $('stTime').textContent = `${info.timeInStateSec.toFixed(1)} s`;
  if (BRAIN) { updateBrainPanels(info); return; }
  if (remote?.active) { updateRemotePanels(info); return; }
  const fu = presence.fusion;
  $('stPresence').textContent = fu.present ? `present (${Math.max(0, cfg.leave_timeout_sec - presence.secondsSinceEvidence()).toFixed(0)}s)` : 'absent';
  $('stSessions').textContent = arena.totalSessions;
  const cap = Math.max(cfg.max_score, cfg.enter_threshold);
  $('presBar').style.width = pct(fu.score / cap); $('presThr').style.left = pct(cfg.enter_threshold / cap);
  $('presVal').textContent = `${fu.score.toFixed(2)} / ${cfg.enter_threshold}`;
  $('fightLeft').textContent = st === S.Fight ? `${info.fightRemainingSec.toFixed(0)} s` : '-';
  $('inactive').textContent = st === S.Fight ? `${info.timeSinceLastActivitySec.toFixed(0)} / ${cfg.fight_inactivity_timeout_sec} s` : '-';
  $('punches').textContent = arena.currentSessionPunches;
  $('maxPower').textContent = arena.currentSessionMaxPower.toFixed(0);
  $('coolLeft').textContent = st === S.Cooldown ? `${info.cooldownRemainingSec.toFixed(0)} s` : '-';
  $('kos').textContent = game.kos;
  if (sandbox()) { const np = rig.nowPlaying(st); $('effectLabel').textContent = `${np.preview ? `${np.ambient.stage.toUpperCase()} (preview)` : st}: ${np.ambient.effect}`; }
  else $('effectLabel').textContent = `${st}: ${brainLeds.momentLabel() ?? (brainLeds.preset ? `${presetLabel(brainLeds.preset)} (brain renderer)` : EFFECT_LABELS.brain[st])}`;
  updateNowPlaying(st);

  drawDetector({ f: lastFeat, d: detector.last, score: detector.score, run: detector.runFrames * FRAME_SECS });
}

/** The Shout tab's detector meters: this page's detector, or on a remote the engine's (engine_state.det). */
function drawDetector({ f, d, score, run }) {
  if (f) {
    $('lvlBar').style.width = pct(dbPos(f.band_db));
    $('floorMark').style.left = pct(dbPos(f.noise_floor_db));
    $('marginMark').style.left = pct(dbPos(f.noise_floor_db + (d ? d.margin : cfg.shout_margin_db)));
    $('lvlVal').textContent = `${f.band_db.toFixed(1)} dB (floor ${f.noise_floor_db.toFixed(1)}, +${f.db_above_floor.toFixed(1)})`;
    $('vadBar').style.width = pct(f.vad_prob); $('vadThr').style.left = pct(cfg.vad_threshold); $('vadVal').textContent = f.vad_prob.toFixed(2);
    $('featVals').textContent = `f0 ${f.pitch_hz.toFixed(0)}Hz conf ${f.pitch_conf.toFixed(2)} | centroid ${f.spectral_centroid_hz.toFixed(0)}Hz\ntilt ${f.spectral_tilt_db_per_khz.toFixed(1)}dB/kHz | flat ${f.spectral_flatness.toFixed(2)}${f.synthetic ? ' | synthetic' : ''}${f.playback_active ? ' | playback' : ''}`;
  }
  if (d) {
    for (const el of document.querySelectorAll('#checks span')) {
      const k = el.dataset.k; const v = k === 'gate' ? d.gate : k === 'loud' ? d.loud : d.checks[k];
      el.classList.toggle('pass', !!v); el.classList.toggle('fail', !v);
    }
    $('checks').title = `${d.passed}/4 checks pass (need ${cfg.shout_min_features})`;
  }
  const thr = cfg.shout_score_threshold, scap = thr * 1.25;
  $('scoreBar').style.width = pct(score / scap); $('scoreThr').style.left = pct(thr / scap);
  $('scoreVal').textContent = `${score.toFixed(1)} / ${thr}${d ? `  (${d.passed}/4, need ${cfg.shout_min_features})` : ''}`;
  const dur = run, dcap = Math.max(cfg.shout_min_duration_sec * 1.5, 0.05);
  $('runBar').style.width = pct(dur / dcap); $('runThr').style.left = pct(cfg.shout_min_duration_sec / dcap);
  $('runVal').textContent = `${dur.toFixed(2)} / ${cfg.shout_min_duration_sec} s`;
}

/** Remote mode: the PC engine's arena (engine.js arena snapshot) in the status panel. */
function updateRemotePanels(info) {
  const st = info.currentState, num = (x, d = 0) => (Number.isFinite(x) ? x.toFixed(d) : '-');
  // the sensor toggle (and so key P) shows the engine's sensor, changed by any remote or reset by an engine restart
  if (typeof info.sensor === 'boolean' && performance.now() - sensorSentAt > 1500 && info.sensor !== sensorOn) { sensorOn = info.sensor; presenceToggle.checked = sensorOn; }
  $('stPresence').textContent = info.present ? 'present (PC engine)' : 'absent (PC engine)';
  $('stSessions').textContent = info.sessions ?? '-';
  $('fightLeft').textContent = info.fightRemainingSec != null ? `${num(info.fightRemainingSec)} s` : '-';
  $('inactive').textContent = info.timeSinceLastActivitySec != null ? `${num(info.timeSinceLastActivitySec)} / ${cfg.fight_inactivity_timeout_sec} s` : '-';
  $('punches').textContent = info.punches ?? '-';
  $('maxPower').textContent = num(info.maxPower);
  $('coolLeft').textContent = info.cooldownRemainingSec != null ? `${num(info.cooldownRemainingSec)} s` : '-';
  $('kos').textContent = info.kos ?? '-';
  const fresh = performance.now() - remote.frameAt < 1500;
  $('effectLabel').textContent = `${st}: the PC engine's strip${fresh ? '' : ' (no frames)'}`;
  if (remote.state.det) drawDetector(remote.state.det); // the engine's detector (engine_state.det), not this page's
  const line = engineLine(remote.state);
  if ($('engineStatus').textContent !== line) $('engineStatus').textContent = line;
}

/** Remote: one line with the PC engine's own settings that no panel shows (audit 5.12 item 20). */
function engineLine(es) {
  const p = es.prefs, l = es.leds, fo = es.force, mu = es.music, parts = [];
  if (p) {
    parts.push(p.sound ? 'sound on' : 'SOUND OFF', p.ledSandbox ? 'design sandbox LEDs' : 'brain renderer');
    const off = ['fixInactivity', 'fixRearm', 'musicPlayback'].filter((k) => !p[k]);
    if (off.length) parts.push(`off: ${off.join(', ')}`);
    if (p.koEnds) parts.push('a KO ends the fight');
  }
  if (l) parts.push(`preset ${l.pin === 'random' ? `random${l.preset ? ` (now ${presetLabel(l.preset)})` : ''}` : `${presetLabel(l.pin)} (pinned)`}`);
  parts.push(fo ? `forced ${fo.target}` : 'not forced');
  if (mu?.isolated) parts.push('MUSIC ONLY');
  if (mu?.jukebox) parts.push('jukebox song');
  return parts.length ? `PC engine: ${parts.join(' · ')}` : 'PC engine: waiting for its state';
}

/** The engine's detector reading for remotes' Shout tab (engine_state.det, ~4 per second). */
function detSnapshot() {
  const f = lastFeat, d = detector.last, r1 = (x) => (Number.isFinite(x) ? Math.round(x * 10) / 10 : 0), r2 = (x) => (Number.isFinite(x) ? Math.round(x * 100) / 100 : 0);
  return {
    f: f ? { band_db: r1(f.band_db), noise_floor_db: r1(f.noise_floor_db), db_above_floor: r1(f.db_above_floor), vad_prob: r2(f.vad_prob), pitch_hz: Math.round(f.pitch_hz || 0), pitch_conf: r2(f.pitch_conf),
      spectral_centroid_hz: Math.round(f.spectral_centroid_hz || 0), spectral_tilt_db_per_khz: r1(f.spectral_tilt_db_per_khz), spectral_flatness: r2(f.spectral_flatness), synthetic: !!f.synthetic, playback_active: !!f.playback_active } : null,
    d: d ? { margin: r1(d.margin), gate: !!d.gate, loud: !!d.loud, checks: { ...d.checks }, passed: d.passed } : null,
    score: r1(detector.score), run: r2(detector.runFrames * FRAME_SECS),
  };
}

/** The engine's view of the arena for remotes (engine.js). */
function arenaSnapshot() {
  const i = arena.getStateInfo(), out = {};
  for (const [k, v] of Object.entries(i)) if (typeof v === 'string' || (typeof v === 'number' && Number.isFinite(v))) out[k] = typeof v === 'number' ? Math.round(v * 100) / 100 : v;
  return { ...out, hp: Math.round(game.hp), maxHp: game.maxHp, kos: game.kos, round: game.round, combo: game.combo, healing: game.healing, summary: game.summary,
    respawning: game.respawnAt != null, present: presence.fusion.present || sensorOn, sensor: sensorOn, punches: arena.currentSessionPunches,
    maxPower: Math.round(arena.currentSessionMaxPower), sessions: arena.totalSessions };
}

/** RemoteMode's hooks into this page's settings: snapshot / restore its own, apply the engine's. */
function remoteHooks() {
  const setTun = (k, v) => { if (tunEls[k] && cfg[k] !== v) tunEls[k].set(v, 'engine'); };
  const setCtl = (st, save) => { applyControls(st, true); ctlUi?.setState(st); musicView?.reapply(); if (save) saveControls(st); };
  const setStr = (o, save) => { Object.assign(ctlStr, o); if (save) saveStrengths(ctlStr); applyControls(ctlState, true); ctlUi?.refresh(); };
  const setMix = (o, save) => { for (const [id, m] of Object.entries(o)) if (sfx.mix[id] && Number.isFinite(m?.vol)) sfx.setMix(id, { vol: m.vol }); if (save) saveMix(); ctlUi?.refresh(); };
  return {
    snapshot: () => ({ cfg: { ...cfg }, ctl: { ...ctlState }, str: { ...ctlStr }, mix: Object.fromEntries(Object.entries(sfx.mix).map(([id, m]) => [id, { ...m }])), serp: live.serpentine, mirror: live.enabled, layout: live.layout, prefs: prefValues() }),
    restore: (s) => {
      for (const [k, v] of Object.entries(s.prefs || {})) { try { setPref(k, v); } catch (e) { log(`Own setting ${k} not restored: ${e.message}`, 'ignored'); } }
      for (const [k, v] of Object.entries(s.cfg)) setTun(k, v);
      setCtl(s.ctl, true); setStr(s.str, true); setMix(s.mix, true);
      live.serpentine = $('liveSerp').checked = s.serp; live.enabled = $('liveMirror').checked = s.mirror;
      live.layout = $('liveLayout').value = stripLayout(s.layout); showLayout();
    },
    apply: (kind, v) => {
      if (kind === 'cfg') for (const [k, x] of Object.entries(v)) setTun(k, x);
      else if (kind === 'ctl') setCtl({ ...ctlState, ...v }, false);
      else if (kind === 'str') setStr(v, false);
      else if (kind === 'mix') setMix(v, false);
      else if (kind === 'leds') presetSel.apply(v);
      else if (kind === 'prefs') {
        for (const [k, x] of Object.entries(v)) {
          if (!PREF_KEYS.includes(k) || sameValue(prefValues()[k], x)) continue;
          try { setPref(k, x); } catch (e) { console.warn(`remote: engine setting ${k}=${JSON.stringify(x)} not shown: ${e.message}`); }
        }
      }
      else if (kind === 'strip') { $('liveSerp').checked = !!v.serpentine; $('liveMirror').checked = v.mirror !== false; $('liveLayout').value = v.layout ? stripLayout(v.layout) : 'four'; showLayout(); }
    },
    onEngage: () => { showMicAvail(); $('musicFiles').closest('label').hidden = true; renderSound(); $('engineStat').hidden = false; $('fxRemoteNote').hidden = false; clearInterval(remoteShoutTimer); remoteShoutTimer = null; },
    onDisengage: () => { showMicAvail(); $('musicFiles').closest('label').hidden = false; renderSound(); $('engineStat').hidden = true; $('musicOnlyBanner').hidden = true; $('fxRemoteNote').hidden = true; presetSel.local(); rig.setColumns(sandbox() ? COLUMNS : BRAIN_COLUMNS); if (rig.n !== cfg.leds_per_column) rig.resize(cfg.leds_per_column); brainLeds.enter(sm.currentState, rig.n); },
  };
}

function updateBrainPanels(info) {
  const st = info.currentState, tu = brain.tunables || {};
  $('stPresence').textContent = brain.ok === false ? 'brain unreachable' : brain.present ? 'present' : 'absent';
  $('stSessions').textContent = info.sessions;
  $('fightLeft').textContent = info.fightRemainingSec != null ? `${info.fightRemainingSec.toFixed(0)} s` : '-';
  $('inactive').textContent = info.timeSinceLastActivitySec != null ? `${info.timeSinceLastActivitySec.toFixed(0)} / ${tu.fight_inactivity_timeout_sec ?? '?'} s` : '-';
  $('punches').textContent = info.punches;
  $('maxPower').textContent = Number(info.maxPower).toFixed(0);
  $('coolLeft').textContent = info.cooldownRemainingSec != null ? `${info.cooldownRemainingSec.toFixed(0)} s` : '-';
  $('kos').textContent = game.kos;
  const eff = live?.status?.brain?.effect;
  $('effectLabel').textContent = `${st}: ${live?.status?.brain?.realtime ? 'brain realtime (UDP)' : `WLED effect${eff ? ` "${eff}"` : ''}`} - ${brainFrame.source === 'brain' ? 'frames from the brain' : brainFrame.source === 'wled' ? 'frames from the WLED live view' : 'no frames (no live view)'}`;
}

// The SHOUT end sequence's explosion (Yarden 6.12: the sound came after the light): once the renderer starts the end sequence
// for a full bar, the fight-start sound is scheduled so its hit lands on the fireball's first frame (after the blackouts),
// from the renderer's own timing. openCue (declared with fightNo): { start, fireAt, shown } (performance.now() ms) until the
// state changes; null = none cued.
function openCueFrame() {
  const age = sm.currentState === S.Warming && arena.finishing ? brainLeds.shoutEndAge() : -1;
  if (age < 0) return;
  const t = performance.now();
  if (!openCue) {
    const fire = brainLeds.shoutFireSec();
    if (fire < 0) return;
    openCue = { start: t - age * 1000, fireAt: t + (fire - age) * 1000, shown: false, played: false, hitPerf: 0 };
    // light_delay_ms: the real strip lags the drawn frame (bridge + WLED), so the hit waits that long after the fireball frame; 0 = the frame itself
    const lightDelay = Math.max(0, Number(cfg.light_delay_ms) || 0);
    const o = sfx.arenaOpen(lightDelay ? openCue.fireAt + lightDelay : openCue.fireAt);
    if (o) { openCue.played = true; openCue.hitPerf = o.hitPerf; }
    gameLog(`SHOUT end sequence started (bar full); fireball in ${((fire - age) * 1000).toFixed(0)} ms; explosion sound '${sfx.openId}' ${o ? `heard in ${(o.hitPerf - t).toFixed(0)} ms (light delay on the strip ${lightDelay} ms, output latency ${o.latencyMs.toFixed(0)} ms, scheduled ${o.hitIn.toFixed(0)} ms ahead)` : 'not played now (sound off or just played): it plays at FIGHT entry'}`);
  } else if (!openCue.shown && age >= brainLeds.shoutFireSec()) {
    openCue.shown = true;
    gameLog(`fireball on the strip ${(t - openCue.start).toFixed(0)} ms into the end sequence${openCue.played ? ` (${(t - openCue.hitPerf).toFixed(0)} ms after the explosion's hit is heard)` : ''}`);
  }
}

// ------------------------------------------------------------------ main loop
let lastT = performance.now(), lastPanel = 0;
function frame(tms) {
  const dt = Math.min((tms - lastT) / 1000, 0.1); lastT = tms;
  try {
    simNow += dt * cfg.time_scale;
    // The fight clock (and the inactivity timer) pause while the victory finale plays.
    if (!BRAIN && game.respawnAt != null && sm.currentState === S.Fight && arena.fightStartedAt != null) { arena.fightStartedAt += dt * cfg.time_scale; arena.lastActivityAt = simNow; }
    if (!BRAIN) {
      feats.pump();
      presence.tick(simNow, sensorOn);
      arena.tick(simNow);
    }
    const R = remote?.active ? remote : null; // remote mode: the PC engine's arena and strip frames
    const info = BRAIN ? brain.info() : R ? R.info() : arena.getStateInfo();
    const st = info.currentState;
    // after the victory finale: the next round (or, with "knocking out ends the fight", the cooldown)
    const t = performance.now() / 1000;
    if (game.respawnAt != null && t >= game.respawnAt) {
      game.respawnAt = null;
      if (prefs.koEnds && !BRAIN && sm.currentState === S.Fight) arena.endFightEarly('KnockOut');
      else nextRound();
    }
    // from round 2 the shadow heals while nobody punches it
    game.healing = st === S.Fight && game.respawnAt == null && game.round > 1 && t - game.lastHitAt > 1 && game.hp < game.maxHp && cfg.round_regen_per_sec > 0;
    if (game.healing) game.hp = Math.min(game.maxHp, game.hp + cfg.round_regen_per_sec * (game.round - 1) * dt * cfg.time_scale);
    if (t - game.lastHitAt > 1.0) game.combo = 0;
    if (pdown) scene.charge = { x: pdown.x, y: pdown.y, p: Math.min(1, (performance.now() - pdown.t) / 600) };
    else if (spaceDown) { const g = scene.bagGeom(); scene.charge = { x: scene.cx, y: (g.top + g.bot) / 2, p: Math.min(1, (performance.now() - spaceDown) / 600) }; }
    const lf = R ? R.state.det?.f : lastFeat; // a remote's arena mic level is the engine's
    const level = lf ? Math.min(1, Math.max(0, lf.db_above_floor / 30)) : 0;
    scene.micLevel = level;
    const coolTotal = BRAIN ? brain.tunables?.cooldown_duration_sec ?? 30 : cfg.cooldown_duration_sec;
    const musicGain = st === S.Cooldown && info.cooldownRemainingSec != null ? cooldownGain(info.cooldownRemainingSec, coolTotal, cfg.cooldown_music_fade_sec) : 1;
    sfx.setMusicFade(musicGain);
    // faded out in COOLDOWN: stop the song for real (it would play on silently, and the next one after it)
    if (!R && musicGain === 0 && sfx.musicPlaying && !musicHeld() && fadeStopRun !== runId()) { // once per run: a stop that does not take must not log every frame
      fadeStopRun = runId(); sfx.stopMusic(); gameLog(`music: ${sfx.musicPlaying ? 'did NOT stop after' : 'stopped,'} the cooldown fade done`);
    }
    const cooldownProgress = st === S.Cooldown && info.cooldownRemainingSec != null ? 1 - info.cooldownRemainingSec / Math.max(1, coolTotal) : 0;
    const pvl = lightPv && t < lightPv.until ? lightPv : (lightPv = null); // a ▶ base-look preview in progress
    const bpv = brainLeds.hasPreview(); // a ▶ layer preview on the brain renderer replaces the base look
    const shown = pvl ? pvl.state : bpv ? 'PREVIEW' : st;
    // nobody there (and not stopped): the breath's clock starts when the empty arena does (it rises from dark, Yarden 6.12)
    if ((st === S.Idle || st === S.Suspended) && !stopped) { if (standbySince == null) standbySince = t; } else standbySince = null;
    if (R) { /* rig.cols hold the engine's last strip frame (remote.js) */ }
    else if (!BRAIN && (sandbox() || pvl?.sandbox) && !bpv) {
      rig.render(st, { energyPct: info.energyPercentage, fightRemaining: info.fightRemainingSec, cooldownProgress, cooldownLeft: info.cooldownRemainingSec, level });
      if (!lightOn('light.background') && st !== S.Idle && st !== S.Cooldown && !pvl) scaleColumns(rig.cols, reactMask.factor(t));
      if (!pvl && st !== S.Idle && st !== S.Cooldown) scaleColumns(rig.cols, strength('light.background'));
    } else if (!BRAIN) {
      if (pvl || !brainLeds.render(dt, rig, info.energy ?? 0, info.maxEnergy ?? 1)) {
        // COOLDOWN: the brain's slow fade in the fight's colour (a ▶ preview plays it over its few seconds)
        const cdP = shown === S.Cooldown && !bpv ? (pvl ? Math.min(1, (t - pvl.from) / pvl.sec) : cooldownProgress) : null;
        // STANDBY: the brain's red breath (led::standby; a ▶ preview starts at its floor)
        const sbE = (shown === S.Idle || shown === S.Suspended) && !bpv ? (pvl ? brainLeds.standbyEase() + t - pvl.from : standbySince == null ? 0 : t - standbySince) : null;
        if (sbE != null ? !brainLeds.standbyFrame(rig, sbE) : cdP == null || !brainLeds.cooldownFrame(rig, cdP, cdP * (pvl ? pvl.sec : coolTotal))) rig.renderBrainWled(shown, t, dt * 60);
      }
    }
    if (!BRAIN && !R && !pvl && !bpv) openCueFrame();
    if (fxWin) { if (t >= fxWin.until) fxWin = null; else if (!R) scaleColumns(rig.cols, fxWin.s); } // sandbox fight-start / victory strength
    // Controls: idle glow / cooldown fire blanked or scaled on request (the strip mirrors rig.cols, so it follows)
    const lampK = !pvl && !bpv && (((st === S.Idle || st === S.Suspended) && !lightOn('light.idle')) || (st === S.Cooldown && !lightOn('light.cooldown'))) ? 0
      : shown === S.Idle || shown === S.Suspended ? strength('light.idle') : shown === S.Cooldown ? strength('light.cooldown') : 1;
    if (!BRAIN && !R && lampK !== 1) scaleColumns(rig.cols, lampK);
    // No frames for 1.5 s and WLED not holding a realtime frame: the strip shows nothing we can see.
    else if (tms - brainFrame.at > 1500 && brainFrame.at > -1e9 && !live?.status?.brain?.realtime) { rig.cols.forEach((c) => c.fill(0)); brainFrame.at = -1e9; brainFrame.source = null; }
    if (!BRAIN && !R && !pvl && !bpv && (st === S.Idle || st === S.Cooldown)) brainLeds.beatOverBase(rig, dt); // jukebox song: the beat in every state
    const G = R ? { ...game, ...info, respawnAt: info.respawning ? 0 : null } : game;
    scene.draw({
      state: st, energyPct: info.energyPercentage, hp: G.hp, hpPct: G.hp / G.maxHp, kos: G.kos, round: G.round, healing: G.healing,
      combo: G.combo, comboMult: 1 + Math.min(G.combo - 1, 10) * 0.1, present: R ? !!info.present : (BRAIN ? brain.present : presence.fusion.present) || sensorOn,
      fightRemaining: info.fightRemainingSec, cooldownProgress, cooldownLeft: info.cooldownRemainingSec, summary: G.summary, respawning: G.respawnAt != null,
      inactiveFor: info.timeSinceLastActivitySec ?? 0, inactivityTimeout: BRAIN ? brain.tunables?.fight_inactivity_timeout_sec ?? 30 : cfg.fight_inactivity_timeout_sec,
    }, dt);
    ambience.warnSec = cfg.fight_inactivity_warn_sec; ambience.coolInSec = cfg.wind_return_sec;
    ambience.update(st, info.energyPercentage, st === S.Fight && info.timeSinceLastActivitySec != null ? (info.inactivityRemainingSec ?? Math.max(0, (BRAIN ? brain.tunables?.fight_inactivity_timeout_sec ?? 30 : cfg.fight_inactivity_timeout_sec) - info.timeSinceLastActivitySec)) : null);
    if (stopped && !BRAIN && !R) for (const c of rig.cols) c.fill(0); // Stop installation: the strip stays dark (black frames, so WLED does not fall back to its own effect)
    drawStrips();
    // SHOUT from the brain renderer: the strip is its column 0, as the brain drives a home strip (live.js LiveLink.column)
    if (live) live.column = !BRAIN && !R && !pvl && !bpv && !sandbox() && brainLeds.mode === 'shout' ? 0 : null;
    if (live) live.smoothHere = st === S.Fight; // the output envelope (out_release_ms) runs in FIGHT only, as in the brain
    if (!BRAIN && !R) live?.frame(rig, tms);
    if (tms - lastPanel > 66) { lastPanel = tms; updatePanels(info); }
  } catch (err) {
    errors.push(String(err && err.stack || err));
    console.error(err);
  }
  requestAnimationFrame(frame);
}
window.addEventListener('resize', () => scene.resize());
new ResizeObserver(() => scene.resize()).observe($('scene'));
requestAnimationFrame(frame);
log(BRAIN ? 'Brain mode: state, LEDs and controls are the real brain-rs (via the bridge)' : 'Simulator ready: brain-rs main.rs sets IDLE at startup', 'state');
if (!LIVE_REQUESTED) initConnect({ log });

// Test / console hook
window.sim = {
  playlist, ambience,
  get state() { return BRAIN ? brain.info().currentState : sm.currentState; }, get info() { return BRAIN ? brain.info() : arena.getStateInfo(); }, get game() { return game; },
  get cfg() { return cfg; }, get errors() { return errors; }, get lastFeat() { return lastFeat; }, get detector() { return detector; }, get pad() { return padUi; },
  rig, brainLeds, tunEls, get sandbox() { return sandbox(); }, setSandbox: (on) => setSandbox(on), scene, hitPicker, punch: (p) => punch(p), previewStage, setOverride, setFxParam, nextRound, setSensor, get live() { return live; }, get brain() { return brain; }, brainFrame, shoutDown, shoutUp, shoutFor: (ms) => feats.pulse(ms), skip: (sec) => { simNow += sec; presence.tick(simNow, sensorOn); arena.tick(simNow); }, arena, presence, sm, jump: (s) => jumpTo(s), sfx,
};

// Layout (Yarden 5.12): one view, the arena on the left (on top on a phone) and every control in the panel on the right with
// its own scroll (js/side.js). The Music section owns the shared player (card 930).
const musicView = BRAIN ? null : initMusicView({ brainLeds, rig, playlist, sfx, ambience, log, restoreMix: () => applyControls(ctlState, true), remote: () => (remote?.active ? remote : null) });
// Music days (index.html#days): which event day each song plays on (js/music_days.js), a panel section under Music; not on
// the kiosk, the headless engine or a brain page (it needs the bridge).
if (!KIOSK && !ENGINE_REQUESTED && !BRAIN) mountMusicDays($('sec-days'));
if (remote) remote.musicView = musicView;
if (musicView) mixForSave = () => musicView.mixForSave();
let musicOpen = false; // the Music section is open: focus_music.js draws its waveform only while its "view" is open
// Music only (Yarden 5.12): an explicit switch, off by default, kept in prefs (this browser / the engine profile) and in the
// picks. On, it isolates until switched off (the header shows it with its exit); opening the Music section never does.
// focus_music.js isolates while "its view is open" and its own flag is on, so both follow the switch here.
function setMusicOnly(on) {
  on = !!on;
  const was = !!prefs.musicOnly;
  prefs.musicOnly = on; savePrefs();
  if (musicView) { musicView.control.setMusicOnly(on); musicView.setActive(on || musicOpen); }
  if (on !== was) log(on ? 'Music only ON: only the music and its beat lights (switch it off in the header or the Music section)' : 'Music only off: the whole game is back', 'state');
}
if (musicView) {
  musicView.control.setMusicOnly(!!prefs.musicOnly); // whatever focus_music.js found in its own storage key
  musicView.setActive(!!prefs.musicOnly);
  const cb = $('musicOnly'), txt = cb?.closest('label')?.querySelector('small');
  if (txt) txt.textContent = 'Off by default. On: only the music and its beat lights, until you switch it off (also from the header).';
  cb?.addEventListener('change', () => { if (!remote?.active) setMusicOnly(cb.checked); }); // a remote's change goes to the engine (focus_music.js)
}
/** The Music section opened or closed. Closing it (or leaving the page) never leaves the music in jukebox: the song stops
 *  and the game plays its own fight music again. */
function musicSection(open) {
  musicOpen = open;
  musicView?.setActive(open || !!prefs.musicOnly);
  if (!open && (remote?.active ? remote.state.music?.jukebox : musicView?.jukebox)) { musicView.control.stop(); log('Music section closed: the song stops, the game plays its own fight music', 'state'); }
}
addEventListener('pagehide', () => { if (remote?.active && remote.state.music?.jukebox && musicOpen) remote.cmd({ cmd: 'stop' }); });

// Force (js/force.js): keep the game in one state. The page that runs the game owns it (a local page, or the engine with a
// lease); a remote sends cmd 'force' and renews it every 2 s while it holds it.
force = BRAIN ? null : createForce({ sm, arena, cfg, jump: (s) => jumpTo(s, { force: true }), log, now: () => performance.now(),
  // Force auto: a SHOUT left with nobody there would never end (only a presence change ends it), so it goes OFF like a presence loss
  settle: () => { if (sm.currentState === S.Warming && !presence.fusion.present && !sensorOn) { log('Force auto: nobody is here, SHOUT ends (OFF)', 'state'); sm.transition(S.Suspended); } } });
if (force) { // while stopped no state change but OFF happens: presence, punches, shouts and timers change nothing
  const forceTransition = sm.transition.bind(sm);
  sm.transition = (to) => (stopped && to !== S.Suspended ? false : forceTransition(to));
}
// LED lab hold (simulator/web/lab, Yarden 6.12): while the lab drives the real strip the bridge holds the engine's game (cmd lab_hold, a lease
// renewed every second, dropped LAB_HOLD_MS after the last renewal, so a lost bridge or lab never leaves it held). Held: shouts, talk fill and
// punches are ignored and nothing enters FIGHT; everything else (state, music, timers, Stop installation) runs on, and the engine keeps rendering.
if (!BRAIN) {
  const labTransition = sm.transition.bind(sm);
  sm.transition = (to) => {
    if (to === S.Fight && labHeld()) { log('FIGHT refused: the LED lab holds the strip', 'ignored'); console.log(`[game] run ${runId()} FIGHT refused: the LED lab holds the strip`); return false; }
    return labTransition(to);
  };
  setInterval(() => { if (labWas && !labHeld()) { labWas = false; console.log(`[game] run ${runId()} LED lab hold ended (lease lapsed): the game runs normally`); log('LED lab hold ended', 'state'); } }, 500);
}
function setLabHold(on) {
  const was = labHeld();
  labHoldUntil = on ? performance.now() + LAB_HOLD_MS : 0;
  if (on && !was) { labWas = true; console.log(`[game] run ${runId()} LED lab holds the strip in ${sm.currentState}: no shouts, punches or FIGHT until it lets go`); log('LED lab holds the strip: the game is held', 'state'); }
  if (!on && was) { labWas = false; console.log(`[game] run ${runId()} LED lab let go: the game runs normally`); log('LED lab let go: the game runs normally', 'state'); }
}
/** Stop installation / Start (Yarden 5.12). On a remote it commands the engine (the button already shows the new state). */
function setStopped(on) {
  on = !!on;
  if (BRAIN) return;
  // A live page always asks the PC engine, also while its socket is down (the wish is kept and re-sent: remote.js requestStop); only
  // then does this page stop itself too, so a dead connection never leaves a button that looks done while the PC keeps playing.
  if (remote) { remote.requestStop(on); if (remote.active) return; }
  if (on === stopped) return;
  stopped = on; try { localStorage.setItem(STOP_KEY, on ? '1' : '0'); } catch { /* not kept */ }
  try { window.__swPersistStopped?.(on); } catch { /* not the engine process */ }
  sfx.ensure(); sfx.setStopped(on);
  if (on) {
    force?.clear('installation stopped'); myForce = null; fxWin = null; lightPv = null;
    try { musicView?.release('installation stopped'); } catch { /* before the Music view exists */ }
    sfx.stopMusic(); try { musicView?.control.stop(); } catch { /* none */ } playlist.audio.pause(); feats.setHeld(false);
    releasePresence();
    sm.transition(S.Suspended);
    console.log(`[game] run ${runId()} installation STOPPED: sound cut, strip dark, presence and punches ignored`);
    log('Installation STOPPED: no sound, strip dark, presence and punches ignored until Start', 'state');
  } else {
    sm.transition(S.Idle); // OFF -> STANDBY; presence (a player already there) takes it on from there
    console.log(`[game] run ${runId()} installation STARTED`);
    log('Installation STARTED: the normal game flow', 'state');
  }
}
if (window.__swEngineStopped === null && stopped && !BRAIN) { try { window.__swPersistStopped?.(true); } catch { /* none */ } } // first start with the file: take over a Stop kept only in localStorage
if (stopped && !BRAIN) { sm.transition(S.Suspended); console.log('[game] installation is STOPPED (kept from before the restart): press Start'); }
let myForce = null; // { target, token, at }: the force this page asked the engine for (remote)
function setForceUi(target) {
  if (stopped && target && !remote?.active) { log('Force refused: installation stopped (press Start)', 'ignored'); return; }
  target = target || null;
  if (remote?.active) {
    if (!target) { myForce = null; remote.cmd({ cmd: 'force', state: null }); return; }
    myForce = { target, token: Math.random().toString(36).slice(2, 10), at: performance.now() };
    remote.cmd({ cmd: 'force', state: target, token: myForce.token });
    return;
  }
  try { force?.set(target); } catch (e) { log(e.message, 'ignored'); }
}
// a remote renews its force while the engine still has it (another page's Stop forcing ends it for this page too)
setInterval(() => {
  if (!myForce) return;
  if (!remote?.active) { myForce = null; return; }
  const f = remote.state.force;
  if (f?.token !== myForce.token && performance.now() - myForce.at > 3000) { myForce = null; return; }
  remote.cmd({ cmd: 'force', state: myForce.target, token: myForce.token });
}, FORCE_RENEW_MS);
const forceStatus = () => (remote?.active ? remote.state.force ?? null : force?.status() ?? null);
window.sim.setStopped = (on) => setStopped(on); window.sim.force = { set: (t) => setForceUi(t), get status() { return forceStatus(); }, get mine() { return myForce; } };

window.sim.remote = remote;

// "My picks" (js/picks.js, Yarden 5.12): the tuned values saved to picks.json through the bridge. This page's own settings
// are the picks' source when it is the engine or a local page; on a remote the bar shows the engine's state and sends commands.
// the game-flow checkboxes (knocking out ends the fight, re-arm WARMING, inactivity reset on FIGHT, music sets playback_active) are picks too (5.12)
const FLOW_PREFS = ['koEnds', 'fixRearm', 'fixInactivity', 'musicPlayback'];
const PICK_PREF_DEFAULTS = { brainPreset: 'random', fightLook: '', impact: 'current', fightOpen: 'blast', musicOnly: false, koEnds: false, fixRearm: true, fixInactivity: true, musicPlayback: true };
const picksApi = {
  who: ENGINE_REQUESTED ? 'engine' : 'page',
  TUNABLES: PICK_TUNABLES, fmt: formatValue, // noPick tunables (shout_punch) are never saved, compared or reverted by the picks
  current: () => ({
    cfg: Object.fromEntries(PICK_TUNABLES.map((t) => [t.key, cfg[t.key]])),
    ctl: Object.fromEntries(CTL_IDS.map((id) => [id, !!ctlState[id]])),
    str: Object.fromEntries(STRENGTH_IDS.map((id) => [id, ctlStr[id] ?? 1])),
    vol: Object.fromEntries(Object.entries(sfx.mix).map(([id, m]) => [id, m.vol])),
    prefs: { brainPreset: brainLeds.status().pin ?? 'random', fightLook: brainLeds.fightPin ?? '', impact: sfx.impactId, fightOpen: sfx.openId, musicOnly: !!prefs.musicOnly, ...Object.fromEntries(FLOW_PREFS.map((k) => [k, !!prefs[k]])), ...brainLeds.fx.toPrefs() },
  }),
  defaults: () => ({
    cfg: Object.fromEntries(Object.entries(defaults()).filter(([k]) => !NO_PICK.has(k))), ctl: ctlAllOn(), str: defaultStrengths(),
    vol: Object.fromEntries(Object.entries(MIX_DEFAULT()).map(([id, m]) => [id, m.vol])), prefs: { ...PICK_PREF_DEFAULTS, ...FX_PREF_DEFAULTS },
  }),
  apply: (t) => {
    for (const tn of PICK_TUNABLES) if (t.cfg[tn.key] !== cfg[tn.key]) tunEls[tn.key].set(t.cfg[tn.key]);
    for (const id of STRENGTH_IDS) ctlStr[id] = Math.max(0, Math.min(2, t.str[id]));
    saveStrengths(ctlStr);
    const st = { ...ctlState, ...t.ctl };
    saveControls(st); applyControls(st); ctlUi.setState(st); musicView?.reapply();
    for (const [id, v] of Object.entries(t.vol)) if (sfx.mix[id]) sfx.setMix(id, { vol: v });
    saveMix(); applyControls(ctlState, true); ctlUi.refresh();
    try { presetSel.engineCmd({ pin: t.prefs.brainPreset }); } catch (e) { log(`picks: preset ${t.prefs.brainPreset} not applied (${e.message})`, 'ignored'); }
    try { presetSel.engineCmd({ fight: t.prefs.fightLook }); } catch (e) { log(`picks: fight look ${t.prefs.fightLook} not applied (${e.message})`, 'ignored'); }
    if (IMPACT_CHOICES.some((o) => o.id === t.prefs.impact)) { sfx.impactId = prefs.impact = impactSel.value = t.prefs.impact; }
    if (OPEN_CHOICES.some((o) => o.id === t.prefs.fightOpen)) { sfx.openId = prefs.fightOpen = openSel.value = t.prefs.fightOpen; }
    if (typeof t.prefs.musicOnly === 'boolean' && t.prefs.musicOnly !== !!prefs.musicOnly) setMusicOnly(t.prefs.musicOnly);
    for (const k of FLOW_PREFS) if (typeof t.prefs[k] === 'boolean' && t.prefs[k] !== !!prefs[k]) { try { setPref(k, t.prefs[k]); } catch (e) { log(`picks: ${k} not applied (${e.message})`, 'ignored'); } }
    brainLeds.fx.fromPrefs(t.prefs); brainLeds.updateRoles(); // the punch effects gallery's roles
    for (const [k, v] of Object.entries(brainLeds.fx.toPrefs())) { if (v === FX_PREF_DEFAULTS[k]) delete prefs[k]; else prefs[k] = v; }
    savePrefs();
  },
  post: postPicks,
  log: (level, msg) => (level === 'error' ? console.error : console.log)(`[picks] ${msg}`),
};
const picks = BRAIN ? null : createPicks(picksApi);
if (picks) {
  window.sim.picks = picks;
  // The bar: Controls tab and Plan tab. A remote shows the engine's picks status and sends commands; a local page works directly.
  const rem = () => (remote?.active ? remote : null);
  initPicksUi({
    roots: [$('controlsRoot')], tab: null,
    status: () => (rem() ? rem().state.picks ?? null : ENGINE_REQUESTED ? null : picks.status()),
    save: () => { if (rem()) { rem().cmd({ cmd: 'picks_save' }); return null; } return picks.save(); },
    revert: () => { if (rem()) rem().cmd({ cmd: 'picks_revert' }); else picks.revert(); },
  });
}
if (ENGINE_REQUESTED && live) {
  engine = initEngine({
    live, log, musicView, playlist, sfx, cfg, TUNABLES, picks,
    tunable: (k, v) => tunEls[k].set(v),
    controls: () => ({ ...ctlState }),
    setControls: (st) => { saveControls(st); applyControls(st); ctlUi.setState(st); musicView.reapply(); },
    setMusicOnly: (on) => setMusicOnly(on),
    strengths: ctlStr,
    setStrength: (id, v) => { ctlStr[id] = Math.max(0, Math.min(2, v)); saveStrengths(ctlStr); applyControls(ctlState, true); ctlUi.refresh(); },
    setVolume: (id, v) => { sfx.setMix(id, { vol: Math.max(0, Math.min(MIX_MAX, v)) }); saveMix(); ctlUi.refresh(); },
    arena: arenaSnapshot,
    preview: (m) => runPreview(m), det: detSnapshot, force: () => force.status(), setForce: (m) => { if (stopped && m.state) throw new Error('the installation is stopped (press Start)'); if (labHeld() && m.state === S.Fight) throw new Error('the LED lab holds the strip'); force.set(m.state, { token: m.token ?? null, lease: true }); },
    stopped: () => stopped, stop: (on) => setStopped(on), labHold: (on) => setLabHold(on), labHeld,
    prefs: prefValues, setPref: (k, v, o) => { if (!PREF_KEYS.includes(k)) throw new Error(`unknown setting ${k}`); setPref(k, v, o); },
    preset: (m) => presetSel.engineCmd(m), leds: () => brainLeds.status(),
    fx: () => brainLeds.fx.status(), fxTest, fxRole: setFxRole,
    punch: (p) => punch(p), jump: (s) => jumpTo(s), sensor: (on) => setSensor(on), forcePresence: (on) => forcePresence(on), shout: (ms) => feats.pulse(ms),
    pad: padUi, spl,
    reloadSegments: () => loadSegments().then((s) => { playlist.segments = s; playlist.onchange(); }),
    setStrip: (m) => {
      if ('serpentine' in m) { live.serpentine = prefs.liveSerp = $('liveSerp').checked = !!m.serpentine; savePrefs(); }
      if ('mirror' in m) { live.enabled = prefs.liveMirror = $('liveMirror').checked = m.mirror !== false; savePrefs(); }
      if ('layout' in m) { live.layout = prefs.liveLayout = $('liveLayout').value = stripLayout(m.layout); savePrefs(); showLayout(); }
    },
  });
  window.sim.engine = engine;
  document.querySelector('.brand small').textContent = 'PC engine';
}
ui = initSide({
  $, brain: !!BRAIN,
  remote: () => (remote?.active ? remote : null),
  conn: () => {
    if (remote?.active) { const fresh = performance.now() - remote.frameAt < 1500; return { ok: fresh ? 'ok' : 'warn', text: fresh ? 'PC engine ✓' : 'PC engine: no strip frames' }; }
    if (BRAIN) return { ok: brain?.ok === false ? 'bad' : 'ok', text: brain?.ok === false ? 'brain unreachable' : 'brain' };
    if (!live) return { ok: 'warn', text: 'local simulator' };
    if (!live.connected) return { ok: 'bad', text: 'bridge lost' };
    return { ok: ENGINE_REQUESTED ? 'ok' : live.status?.engine?.connected ? 'warn' : 'ok', text: ENGINE_REQUESTED ? 'engine' : live.status?.engine?.connected ? 'local (engine on)' : 'local · strip' };
  },
  musicOnly: () => (remote?.active ? remote.musicOnly : !!prefs.musicOnly),
  setMusicOnly: (on) => { if (remote?.active) remote.cmd({ cmd: 'musiconly', on }); else setMusicOnly(on); },
  layersOff: () => { const d = ctlAllOn(); return CTL_ITEMS.filter((i) => d[i.id] && !ctlState[i.id]).map((i) => i.name); },
  everythingOn: () => { const st = { ...ctlState }; const d = ctlAllOn(); for (const id of CTL_IDS) if (d[id]) st[id] = true; ctlUi.commit(st); },
  picks: () => (remote?.active ? remote.state.picks ?? null : picks && !BRAIN && !ENGINE_REQUESTED ? picks.status() : ENGINE_REQUESTED ? picks?.status() ?? null : null),
  stopped: () => (remote?.active ? !!remote.state.stopped : stopped), stopWish: () => remote?.stopWish ?? null, setStopped: (on) => setStopped(on), force: () => forceStatus(), canForce: () => !BRAIN, setForce: (t) => setForceUi(t), forceMine: () => !!myForce,
  music: () => { const t = playlist.current; if (!t) return null; const c = remote?.active ? remote.clock() : { t: playlist.audio.currentTime }; return { title: t.title, t: c.t, playing: !!playlist.playing }; },
  preset: () => { const l = remote?.active ? remote.state.leds : brainLeds.status(); if (!l) return 'preset ?'; const pin = l.pin ?? 'random'; return pin === 'random' ? `preset random${l.preset ? ` (${presetLabel(l.preset)})` : ''}` : `preset ${presetLabel(pin)} (pinned)`; },
  onMusicSection: (open) => musicSection(open),
});
window.sim.section = (id) => ui.openSection(id); // open a panel section (tests, the console)
const hashSection = () => { if (location.hash === '#days' && !$('sec-days').hidden) ui.openSection('days'); };
hashSection(); addEventListener('hashchange', hashSection);

if (KIOSK && !BRAIN) {
  log('Kiosk mode: starting the mic; without one, punches in WARMING count as shouts', 'presence');
  $('micBtn').onclick();
}
