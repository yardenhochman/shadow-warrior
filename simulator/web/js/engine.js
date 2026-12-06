// Engine side of remote mode (card 930, Yarden 4.12). The page opened with ?engine=1 runs headless on
// the PC as the sw-sim-engine service (simulator/live/engine.mjs). It plays the music to the PC's
// speakers, runs the game and the LEDs, and always drives the strip. Other pages are remotes
// (js/remote.js):
// - about 4 times per second it sends {type: 'engine_state', ...} through the bridge: music (track,
//   position, play state, Music only) and arena every time; tracks, tunables (cfg), Controls
//   (ctl), strengths (str), mixer (mix), the LED preset (leds: pin and what the strip shows) and strip settings only when they change (the bridge merges
//   them, so a remote that connects later gets everything);
// - it runs the commands remotes send ({type: 'cmd', cmd, ...}, list in CMDS below);
// - failures (unknown or failing commands, audio that does not start) go to the bridge log as
//   {type: 'engine_log'} and to the console (the service journal);
// - the Shout pad (cmd 'pad', js/shout_pad_ui.js): a remote streams its held pad ~25 times per second, the
//   engine plays that voice to the speakers and its detector hears it; while a pad shout is on (and 2 s after)
//   engine_state.pad carries the detector's reading, sent up to 10 times per second.
const ALWAYS = new Set(['music', 'arena']);

/**
 * api: { live, log, musicView, playlist, sfx, cfg, TUNABLES, tunable(key, v), controls() -> state,
 *        setControls(state), preset({pin}|{next}), leds() -> BrainLeds.status(), strengths, setStrength(id, v), setVolume(id, v), arena() -> snapshot,
 *        fx() -> gallery roles, fxTest(id, power), fxRole(id, role),
 *        stopped() -> bool, stop(on) (Stop installation, main.js setStopped),
 *        punch(p), jump(state), force() -> status, setForce({state, token}) (js/force.js lease), sensor(on), forcePresence(on), shout(ms), reloadSegments(), setStrip({serpentine, mirror, layout}),
 *        prefs() -> mirrored settings, setPref(key, v, {play}),
 *        picks: the picks manager (js/picks.js), spl: SplCal (js/spl_cal.js),
 *        pad: the Shout pad UI (attachEngine(warn) -> {cmd(m), state()}) }
 */
export function initEngine(api) {
  const { live, musicView: mv, playlist, sfx } = api;
  const audio = playlist.audio;
  const elog = (level, msg) => {
    (level === 'error' ? console.error : level === 'warn' ? console.warn : console.log)(`[engine] ${msg}`);
    live.send({ type: 'engine_log', level, msg });
    api.log?.(`Engine: ${msg}`, level === 'info' ? 'state' : 'ignored');
  };
  live.enabled = true; // the engine always mirrors to the strip

  // ---- audio failures: play() rejections (autoplay policy, decode) and media errors
  const play = audio.play.bind(audio);
  audio.play = () => {
    const p = play();
    p?.catch?.((e) => { if (e?.name !== 'AbortError') elog('error', `audio did not start: ${e?.name}: ${e?.message} (${playlist.current?.file})`); });
    return p;
  };
  audio.addEventListener('error', () => elog('error', `audio error ${audio.error?.code} ${audio.error?.message || ''} on ${playlist.current?.file}`));
  let wantSound = 0;
  const checkSound = () => {
    clearTimeout(wantSound);
    wantSound = setTimeout(() => {
      if (playlist.playing && audio.paused && !userPaused) elog('error', `music should play but the audio element is paused (autoplay blocked?) at ${playlist.current?.file}`);
      if (sfx.ctx && sfx.ctx.state !== 'running') elog('error', `the AudioContext is ${sfx.ctx.state}, no sound (autoplay policy?)`);
    }, 2500);
  };
  let userPaused = false;
  // The engine is the arena's sound from boot: the empty arena's wind and crickets need the AudioContext, which a normal
  // page only makes on the first click, punch or shout. Without this a restarted engine was silent until the first fight
  // (rehearsal_e2e.mjs, 5.12). engine.mjs runs Chromium with --autoplay-policy=no-user-gesture-required, so it starts running.
  try {
    const c = sfx.ensure();
    setTimeout(() => { if (c.state !== 'running') elog('error', `the AudioContext is ${c.state} 3 s after boot: no wind, no sound (autoplay policy?)`); }, 3000);
  } catch (e) { elog('error', `no AudioContext at boot: ${e?.message || e}`); }
  const pad =api.pad?.attachEngine((level, msg) => elog(level, msg)) ?? null;

  // ---- commands from remotes
  const n = () => playlist.tracks.length;
  // Stop installation (5.12): no music starts while it is on (the sound gate is closed anyway), the pages are told why
  const notStopped = () => { if (api.stopped?.()) throw new Error('the installation is stopped (press Start)'); };
  const CMDS = {
    // Stop installation / Start: {on: bool}. Kept by the engine across restarts (main.js setStopped); engine_state.stopped is the result
    installation: (m) => { if (typeof m.on !== 'boolean') throw new Error(`bad stop ${m.on}`); api.stop(m.on); },
    play: (m) => { notStopped(); const i = Number(m.idx); if (!Number.isInteger(i) || i < 0 || i >= n()) throw new Error(`no track ${m.idx}`); userPaused = false; mv.control.play(i); checkSound(); },
    resume: () => { notStopped(); userPaused = false; mv.control.play(); checkSound(); },
    pause: () => { userPaused = true; mv.control.pause(); },
    stop: () => { mv.control.stop(); },
    step: (m) => { notStopped(); userPaused = false; mv.control.step(Number(m.d) < 0 ? -1 : 1); checkSound(); },
    next: () => CMDS.step({ d: 1 }),
    prev: () => CMDS.step({ d: -1 }),
    seek: (m) => { const t = Number(m.t); if (!Number.isFinite(t)) throw new Error(`bad position ${m.t}`); mv.control.seek(t); },
    // Music only is an explicit switch (5.12), off by default, on every tab until switched off; main.js setMusicOnly keeps it
    musiconly: (m) => { if (typeof m.on !== 'boolean') throw new Error(`bad musiconly ${m.on}`); api.setMusicOnly(m.on); },
    // several tunables in one command (a remote's Reset tunables): {values: {key: value}}
    tunables: (m) => {
      if (!m.values || typeof m.values !== 'object') throw new Error('no values');
      const bad = Object.entries(m.values).filter(([k, v]) => !api.TUNABLES.some((t) => t.key === k) || !Number.isFinite(Number(v))).map(([k]) => k);
      for (const [k, v] of Object.entries(m.values)) if (!bad.includes(k)) api.tunable(k, Number(v));
      if (bad.length) throw new Error(`bad tunables ${bad.join(', ')} (the others were set)`);
    },
    tunable: (m) => { if (!api.TUNABLES.some((t) => t.key === m.key) || !Number.isFinite(Number(m.value))) throw new Error(`bad tunable ${m.key}=${m.value}`); api.tunable(m.key, Number(m.value)); },
    controls: (m) => { if (!m.state || typeof m.state !== 'object') throw new Error('no state'); api.setControls({ ...api.controls(), ...m.state }); },
    strength: (m) => { if (!(m.id in api.strengths) || !Number.isFinite(Number(m.value))) throw new Error(`bad strength ${m.id}`); api.setStrength(m.id, Number(m.value)); },
    volume: (m) => { if (!sfx.mix[m.id] || !Number.isFinite(Number(m.value))) throw new Error(`bad volume ${m.id}`); api.setVolume(m.id, Number(m.value)); },
    punch: (m) => api.punch(Number(m.power) || 50),
    jump: (m) => api.jump(String(m.state)),
    // Force (js/force.js): {state: 'IDLE' | 'WARMING' | 'FIGHT' | 'COOLDOWN', token} keeps the game there; the page renews it every
    // 2 s and the engine drops it 6 s after the last renewal; {state: null} = back to the normal flow
    force: (m) => api.setForce(m),
    sensor: (m) => api.sensor(!!m.on),
    // Force present / absent from a remote: the engine's presence fusion
    presence: (m) => { if (typeof m.force !== 'boolean') throw new Error(`bad presence ${m.force}`); api.forcePresence(m.force); },
    shout: (m) => api.shout(Math.max(50, Math.min(2000, Number(m.ms) || 450))),
    segments: () => api.reloadSegments(),
    // "My picks" (js/picks.js): save the live settings to picks.json through the bridge / put them back to the saved picks
    picks_save: async () => { if (!api.picks) throw new Error('no picks on the engine'); await api.picks.save(); },
    picks_revert: () => { if (!api.picks) throw new Error('no picks on the engine'); api.picks.revert(); },
    strip: (m) => api.setStrip(m),
    // a remote's ▶: {kind: 'sound' (a Mixer test) | 'light' (a Controls light preview) | 'stage' (an Effects preview), id, arg?} plays here
    preview: (m) => api.preview(m),
    // the settings a remote mirrors (main.js PREF_KEYS: sound, impact, open, game-flow fixes, pad speaker / offset, sandbox):
    // {set: {key: value}, play?} (play: the new punch / fight-start sound plays once here); the result is engine_state.prefs
    prefs: (m) => {
      if (!m.set || typeof m.set !== 'object') throw new Error('no settings');
      const bad = [];
      for (const [k, v] of Object.entries(m.set)) { try { api.setPref(k, v, { play: !!m.play }); } catch (e) { bad.push(`${k}: ${e.message}`); } }
      if (bad.length) throw new Error(`settings not changed: ${bad.join('; ')}`);
    },
    // the LED effect preset (js/preset_select.js): {pin: 'random' | 'classic' | <name>} cuts to it now and stays; {next: true}
    preset: (m) => api.preset(m),
    // the punch effects gallery (js/punch_fx_ui.js): play one effect on the strip / set its role (base, strong, barfull, off)
    fxtest: (m) => { if (!api.fxTest) throw new Error('no punch effects gallery on the engine'); api.fxTest(String(m.id), Number(m.power) || 55); },
    fxrole: (m) => { if (!api.fxRole) throw new Error('no punch effects gallery on the engine'); api.fxRole(String(m.id), String(m.role)); },
    pad: (m) => { if (!pad) throw new Error('no shout pad on the engine'); pad.cmd(m); },
    // a remote's loudness demo button (js/shout_demo.js): the engine plays a ~3 s shout at the target level; the result is engine_state.pad.demo
    // loudness calibration from a remote (js/spl_cal.js): set / clear / reference noise (keep-alive every second)
    splCal: (m) => { if (!api.spl) throw new Error('no loudness calibration on the engine'); api.spl.engineCmd(m, elog); },
    // the LED lab (simulator/web/lab) holds the strip: {on} from the bridge (not a page), renewed every second; main.js drops it 4 s after the
    // last renewal by itself. While held no shout, punch or force starts a fight (main.js labHeld); engine_state.lab is the result
    lab_hold: (m) => { if (!api.labHold) throw new Error('no lab hold on the engine'); api.labHold(!!m.on); },
    padDemo: (m) => { if (!pad) throw new Error('no shout pad on the engine'); if (!['counts', 'average', 'strong'].includes(m.kind)) throw new Error(`bad demo ${m.kind}`); pad.demo(m.kind); },
  };
  // pad: streamed ~25 per second, engine_state.pad reports the result (below); splCal: the reference keep-alive comes every second, its state goes out with the next regular publish
  const QUIET = new Set(['pad', 'splCal', 'lab_hold']);
  const failSaid = new Map(); // command failure -> when it was last logged
  function onMessage(m) {
    if (m.type !== 'cmd') return;
    const fn = CMDS[m.cmd];
    if (!fn) { elog('warn', `unknown command ${JSON.stringify(m).slice(0, 120)}`); return; }
    try { fn(m); } catch (e) {
      // the page that sent it hears why (bridge cmd_reply -> cmd_result; reload: a stale page); the log says it once a minute
      const key = `${m.cmd}:${m.from}:${e?.message}`, t = performance.now();
      if (!(t - (failSaid.get(key) ?? -1e9) < 60000)) { failSaid.set(key, t); elog('error', `command ${m.cmd} from page ${m.from ?? '?'} failed: ${e?.message || e}${e?.reload ? ' (the page is told to reload; said once a minute)' : ''}`); }
      if (m.from) live.send({ type: 'cmd_reply', to: m.from, cmd: m.cmd, error: String(e?.message || e), reload: !!e?.reload });
    }
    if (!QUIET.has(m.cmd)) publish(); // remotes see the result at once
  }

  // ---- state to remotes
  function snapshot() {
    const t = playlist.current, d = audio.duration;
    return {
      music: { idx: playlist.idx, title: t?.title ?? null, file: t?.file ?? null, t: audio.currentTime || 0, dur: Number.isFinite(d) ? d : null,
        playing: !!playlist.playing, paused: audio.paused, jukebox: !!mv.jukebox, musicOnly: mv.musicOnly, isolated: mv.isolated },
      arena: api.arena(),
      tracks: playlist.tracks.map((x) => ({ title: x.title, file: x.file, url: x.url, candidate: !!x.candidate })),
      cfg: { ...api.cfg }, ctl: api.controls(), str: { ...api.strengths },
      mix: Object.fromEntries(Object.entries(sfx.mix).map(([id, x]) => [id, { on: x.on, vol: x.vol }])),
      leds: api.leds?.() ?? null,
      prefs: api.prefs?.() ?? null,
      force: api.force?.() ?? null,
      stopped: !!api.stopped?.(),
      lab: !!api.labHeld?.(),
      fx: api.fx?.() ?? null,
      det: api.det?.() ?? null,
      picks: api.picks?.status() ?? null,
      spl: api.spl ? api.spl.state() : null,
      strip: { count: live.count, serpentine: live.serpentine, mirror: live.enabled, layout: live.layout },
    };
  }
  let sent = {}, wasUp = false, wasReplaced = false;
  function publish(force = false) {
    if (!live.connected) return;
    const snap = snapshot(), out = { type: 'engine_state', at: Date.now() };
    for (const [k, v] of Object.entries(snap)) {
      const j = JSON.stringify(v);
      if (force || ALWAYS.has(k) || sent[k] !== j) { out[k] = v; sent[k] = j; }
    }
    live.send(out);
  }
  // the pad's detector reading: its own faster stream while a pad shout is on (null once when it ends)
  let sentPad = 'null';
  setInterval(() => {
    if (!pad || !live.connected) return;
    let st = null;
    try { st = pad.state(); } catch (e) { elog('error', `pad state failed: ${e?.message || e}`); }
    const j = JSON.stringify(st);
    if (j !== sentPad) { sentPad = j; live.send({ type: 'engine_state', at: Date.now(), pad: st }); }
  }, 100);
  setInterval(() => {
    const up = live.connected;
    if (up && !wasUp) { sent = {}; sentPad = ''; publish(true); elog('info', `connected to the bridge, ${n()} tracks`); } // the bridge forgets the state when the engine reconnects
    else if (up) publish();
    const replaced = up && live.status?.you_engine === false && !!live.status?.engine?.connected;
    if (replaced && !wasReplaced) elog('warn', 'another engine replaced this one');
    wasReplaced = replaced;
    wasUp = up;
  }, 250);
  return { onMessage, publish, snapshot };
}
