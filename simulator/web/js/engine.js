// Engine side of remote mode (card 930, Yarden 4.12). The page opened with ?engine=1 runs headless on
// the PC as the sw-sim-engine service (simulator/live/engine.mjs). It plays the music to the PC's
// speakers, runs the game and the LEDs, and always drives the strip. Other pages are remotes
// (js/remote.js):
// - about 4 times per second it sends {type: 'engine_state', ...} through the bridge: music (track,
//   position, play state, Music only, view) and arena every time; tracks, tunables (cfg), Controls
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
 * api: { live, log, musicView, views, playlist, sfx, cfg, TUNABLES, tunable(key, v), controls() -> state,
 *        setControls(state), preset({pin}|{next}), leds() -> BrainLeds.status(), strengths, setStrength(id, v), setVolume(id, v), arena() -> snapshot,
 *        fx() -> gallery roles, fxTest(id, power), fxRole(id, role),
 *        punch(p), jump(state), hold(state|null), sensor(on), forcePresence(on), song({idx}|{next}) (Plan song pick), shout(ms), reloadSegments(), setStrip({serpentine, mirror, layout}),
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
  const pad = api.pad?.attachEngine((level, msg) => elog(level, msg)) ?? null;

  // ---- commands from remotes
  const n = () => playlist.tracks.length;
  // A non-Arena view (Music isolation, Plan) lives only while a remote refreshes it; a closed or crashed remote must not leave the engine pinned.
  let viewUntil = 0;
  setInterval(() => {
    if (!viewUntil || performance.now() < viewUntil) return;
    viewUntil = 0;
    elog('warn', `no remote refreshed the ${api.views.current} view for 6 s: back to the Arena view (isolation released)`);
    try { api.views.show('arena'); } catch (e) { elog('error', `view release failed: ${e?.message || e}`); }
  }, 500);
  const CMDS = {
    play: (m) => { const i = Number(m.idx); if (!Number.isInteger(i) || i < 0 || i >= n()) throw new Error(`no track ${m.idx}`); userPaused = false; mv.control.play(i); checkSound(); },
    resume: () => { userPaused = false; mv.control.play(); checkSound(); },
    pause: () => { userPaused = true; mv.control.pause(); },
    stop: () => { mv.control.stop(); },
    step: (m) => { userPaused = false; mv.control.step(Number(m.d) < 0 ? -1 : 1); checkSound(); },
    next: () => CMDS.step({ d: 1 }),
    prev: () => CMDS.step({ d: -1 }),
    seek: (m) => { const t = Number(m.t); if (!Number.isFinite(t)) throw new Error(`bad position ${m.t}`); mv.control.seek(t); },
    musiconly: (m) => mv.control.setMusicOnly(!!m.on),
    // a remote's tab is the engine's tab, but only while that remote keeps saying so (refreshed every 2 s): see viewLease below
    view: (m) => { const v = String(m.view || ''); api.views.show(v); viewUntil = api.views.current === 'arena' ? 0 : performance.now() + 6000; },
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
    // a remote's Plan "Stay in this state": keep this state (null = stop); refreshed every 2 s, dropped after 6 s
    hold: (m) => { const s = m.state == null ? null : String(m.state); if (s && !['IDLE', 'WARMING', 'FIGHT', 'COOLDOWN'].includes(s)) throw new Error(`bad hold state ${m.state}`); api.hold(s); },
    // a remote's Plan tab pins the engine (Controls isolation, state, sensor): on = take/refresh the 6 s pin, off = release everything
    planpin: (m) => api.pin(!!m.on),
    sensor: (m) => api.sensor(!!m.on),
    // Force present / absent from a remote: the engine's presence fusion
    presence: (m) => { if (typeof m.force !== 'boolean') throw new Error(`bad presence ${m.force}`); api.forcePresence(m.force); },
    // the Plan tab's song pick: {idx} = the next fight's song (switches now if the fight music plays), {next: true}
    song: (m) => { if (m.next) { api.song({ next: true }); checkSound(); return; } const i = Number(m.idx); if (!Number.isInteger(i) || i < 0 || i >= n()) throw new Error(`no track ${m.idx}`); api.song({ idx: i }); checkSound(); },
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
    padDemo: (m) => { if (!pad) throw new Error('no shout pad on the engine'); if (!['counts', 'average', 'strong'].includes(m.kind)) throw new Error(`bad demo ${m.kind}`); pad.demo(m.kind); },
  };
  // pad: streamed ~25 per second, engine_state.pad reports the result (below); splCal: the reference keep-alive comes every second, its state goes out with the next regular publish
  const QUIET = new Set(['pad', 'splCal']);
  function onMessage(m) {
    if (m.type !== 'cmd') return;
    const fn = CMDS[m.cmd];
    if (!fn) { elog('warn', `unknown command ${JSON.stringify(m).slice(0, 120)}`); return; }
    try { fn(m); } catch (e) { elog('error', `command ${m.cmd} failed: ${e?.message || e}`); }
    if (!QUIET.has(m.cmd)) publish(); // remotes see the result at once
  }

  // ---- state to remotes
  function snapshot() {
    const t = playlist.current, d = audio.duration;
    return {
      music: { idx: playlist.idx, title: t?.title ?? null, file: t?.file ?? null, t: audio.currentTime || 0, dur: Number.isFinite(d) ? d : null,
        playing: !!playlist.playing, paused: audio.paused, jukebox: !!mv.jukebox, musicOnly: mv.musicOnly, isolated: mv.isolated, view: api.views.current },
      arena: api.arena(),
      tracks: playlist.tracks.map((x) => ({ title: x.title, file: x.file, url: x.url, candidate: !!x.candidate })),
      cfg: { ...api.cfg }, ctl: api.controls(), str: { ...api.strengths },
      mix: Object.fromEntries(Object.entries(sfx.mix).map(([id, x]) => [id, { on: x.on, vol: x.vol }])),
      leds: api.leds?.() ?? null,
      prefs: api.prefs?.() ?? null,
      plan: api.plan?.() ?? null,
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
