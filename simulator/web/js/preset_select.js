// LED effect preset pickers (brain renderer): the LED panel's select + "Next preset" and the same pair in
// Controls (item "LED effect preset", leds.moments), each with a "Strip now" line.
//
// - Local page: a pick pins the preset in this page's BrainLeds at once (SHOUT / FIGHT cut to it on the next
//   frame; with Preset moments on the idle look rebuilds too) and is kept in prefs.brainPreset.
// - Remote (the PC engine drives the strip, js/remote.js): a pick or Next is the engine command
//   {cmd: 'preset', pin} / {cmd: 'preset', next: true}; the engine pins it in its own BrainLeds, keeps it in its
//   prefs and reports engine_state.leds = BrainLeds.status(). The pickers show the engine's pin and what its strip
//   shows, never this page's own pref (Yarden 5.12: a remote pick did nothing until the next random cut).
// - Pinned holds: a full FIGHT bar or a new SHOUT / FIGHT keeps the pin; "Next" moves the pin to the next preset
//   in the list. Random (the brain's rules): a random preset on every SHOUT / FIGHT start and full FIGHT bar.
import { ArenaState as S } from './state_machine.js';

const HOLD_MS = 1500; // after a remote pick, the engine's older echo does not move the pickers back

/**
 * opts: { $, brainLeds, PRESET_NAMES, presetLabel, momentName, prefs, savePrefs, log, remote: () => RemoteMode|null }
 * Returns { engineCmd(m) (the engine's 'preset' command), apply(leds) (remote: engine_state.leds), refresh() }.
 */
export function initPresetSelect(opts) {
  const { $, brainLeds, PRESET_NAMES, presetLabel, momentName, prefs, savePrefs, log } = opts;
  const remote = () => { const r = opts.remote(); return r?.active ? r : null; };
  const selects = [$('brainPreset'), $('presetPinCtl')].filter(Boolean);
  const fightSel = $('fightLook');
  const nows = [$('brainNow'), $('presetNowCtl')].filter(Boolean);
  const valid = new Set(['random', 'classic', ...PRESET_NAMES]);
  for (const sel of selects) {
    sel.add(new Option('Random preset (brain rules)', 'random'));
    for (const p of PRESET_NAMES) sel.add(new Option(`Always ${presetLabel(p)}`, p));
    sel.add(new Option('Always classic (empty preset list)', 'classic'));
  }
  if (fightSel) {
    fightSel.add(new Option('Fight look: as the preset', ''));
    for (const p of PRESET_NAMES) fightSel.add(new Option(`Fight look: ${presetLabel(p)}`, p));
  }
  let engineLeds = null, sentAt = -1e9, sentPin = null;
  const showPin = (v) => { for (const sel of selects) sel.value = v; };
  const showFight = (v) => { if (fightSel) fightSel.value = v; };

  /** "Strip now: Retro arcade (pinned)" from a BrainLeds.status() (local or the engine's). */
  function text(st) {
    const t = text0(st);
    return st?.fightPin ? `${t}. FIGHT look: ${presetLabel(st.fightPin)} (from the next FIGHT)` : t;
  }
  function text0(st) {
    if (!st) return 'Strip now: waiting for the PC engine';
    const how = st.pin === 'random' ? 'random' : 'pinned';
    if (st.moment) return `Strip now: ${presetLabel(st.preset)} ${st.moment === 'idle' ? 'idle look' : st.moment === 'open' ? 'fight start' : 'victory'} "${momentName(st.preset, st.moment)}" (${how})`;
    if (st.preset) return `Strip now: ${presetLabel(st.preset)} (${how})`;
    const want = st.pin === 'random' ? 'a random preset' : presetLabel(st.pin);
    const st0 = st.state || '';
    if (st0 === S.Cooldown) return `Strip now: cooldown fire. ${want} shows in SHOUT / FIGHT`;
    return `Strip now: idle glow. ${want} shows in SHOUT / FIGHT${st.moments ? '' : ' (Controls > LED effect preset: switch on "Preset idle, fight start and victory" for its idle look too)'}`;
  }
  function refresh() {
    const r = remote();
    const st = r ? engineLeds : brainLeds.status();
    const pending = r && sentPin && performance.now() - sentAt < HOLD_MS && st?.pin !== sentPin;
    const t = pending ? `Switching the strip to ${presetLabel(sentPin)}...` : text(st);
    for (const el of nows) { if (el.textContent !== t) el.textContent = t; el.classList.toggle('pending', !!pending); }
  }

  /** Pin `v` here (local page, or the engine running this page). */
  function pinLocal(v, why) {
    if (!valid.has(v)) throw new Error(`unknown preset ${v}`);
    prefs.brainPreset = v; savePrefs(); brainLeds.setPin(v); showPin(v);
    log(`LED preset${why ? ` (${why})` : ''}: ${v === 'random' ? 'random on every SHOUT / FIGHT start and full FIGHT bar (brain rules)' : `${presetLabel(v)}, pinned`}`, 'ignored');
    refresh();
  }
  function nextLocal(why) {
    const v = brainLeds.nextPin(why);
    if (v !== 'random') { prefs.brainPreset = v; savePrefs(); showPin(v); }
    log(`LED preset: next (${brainLeds.preset ? presetLabel(brainLeds.preset) : v === 'random' ? 'only in SHOUT / FIGHT' : presetLabel(v)})`, 'ignored');
    refresh();
  }

  for (const sel of selects) {
    sel.onchange = () => {
      const v = sel.value, r = remote();
      if (r) { sentPin = v; sentAt = performance.now(); showPin(v); r.cmd({ cmd: 'preset', pin: v }); refresh(); return; }
      pinLocal(v);
    };
  }
  /** The FIGHT look here (local page, or the engine running this page): BrainLeds reads it at the next FIGHT entry; kept in prefs.fightLook (a pick since 10.12). */
  function fightLocal(v) {
    brainLeds.setFightPin(v);
    prefs.fightLook = brainLeds.fightPin ?? ''; savePrefs(); showFight(prefs.fightLook);
  }
  if (fightSel) fightSel.onchange = () => {
    const v = fightSel.value, r = remote();
    if (r) { r.cmd({ cmd: 'preset', fight: v }); return; }
    fightLocal(v); log(`LED fight look: ${v ? `${presetLabel(v)} from the next FIGHT` : 'as the preset'}`, 'ignored'); refresh();
  };
  for (const id of ['brainNext', 'presetNextCtl']) {
    const b = $(id); if (!b) continue;
    b.onclick = () => {
      const r = remote();
      if (r) { sentPin = null; r.cmd({ cmd: 'preset', next: true }); return; }
      nextLocal('next preset (button)');
    };
  }
  showPin(valid.has(prefs.brainPreset) ? prefs.brainPreset : 'random');
  showFight(brainLeds.fightPin ?? '');
  setInterval(refresh, 250);
  refresh();

  return {
    refresh,
    /**
     * The engine's 'preset' command: {pin: 'random' | 'classic' | <name>} or {next: true}, and {fight: <name> | 'classic' | '' | null} for the FIGHT look only
     * (read at the next FIGHT entry, kept in prefs.fightLook and saved with the picks; '' / null clears it). `fight` may come alone or with a pin.
     */
    engineCmd(m) {
      if ('fight' in m) {
        fightLocal(m.fight);
        log(`LED fight look${' (remote)'}: ${brainLeds.fightPin ? `${presetLabel(brainLeds.fightPin)} from the next FIGHT` : 'as the preset'}`, 'ignored');
        refresh();
        if (!('pin' in m) && !m.next) return;
      }
      if (m.next) { nextLocal('next preset (remote)'); return; }
      const v = String(m.pin ?? '');
      if (!valid.has(v)) throw new Error(`bad preset pin ${m.pin} (random, classic, ${PRESET_NAMES.join(', ')})`);
      pinLocal(v, 'remote');
    },
    /** Remote: the engine's engine_state.leds. */
    apply(leds) {
      engineLeds = leds;
      if (!(sentPin && performance.now() - sentAt < HOLD_MS && leds.pin !== sentPin)) { showPin(leds.pin); sentPin = null; }
      showFight(leds.fightPin ?? '');
      refresh();
    },
    /** Remote mode ended: the pickers show this page's own pin again. */
    local() { engineLeds = null; sentPin = null; showPin(brainLeds.pinName); showFight(brainLeds.fightPin ?? ''); refresh(); },
  };
}
