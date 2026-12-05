// Plan tab (Yarden 4.12): tune the installation one step at a time, from the phone or the PC.
// "Turn effects on and off, check the shout reaction, the music reaction and the fight separately,
// then combine them and see how they fit in the real mode."
// Each step card: a goal, what to do and look at, what to tell the agent, a Start button (isolate the
// step's effects with the Controls state, force the game state, start the music) and inline controls.
// Nothing here is a copy: toggles commit the Controls panel's own state (controls_ui.js), sliders write
// the same strengths, mixer volumes and tunables as All controls (main.js passes the setters in).
import { ITEM_BY_ID, ITEM_IDS, allOn, STRENGTH_IDS, STRENGTH_MAX, drainText } from './controls.js';
import { TUNABLES, defaults, formatValue } from './config.js';

const TUN = Object.fromEntries(TUNABLES.map((t) => [t.key, t]));

/** Isolation for a step: exactly `ids` on, every other layer off. */
export const isolate = (ids) => Object.fromEntries(ITEM_IDS.map((id) => [id, ids.includes(id)]));

/**
 * Everything that differs from the defaults, compact: { off: [ids], on: [ids], strength: {id: x},
 * volume: {channel: x}, tunables: {key: v} } with empty parts left out. Brain tunables are named as in
 * brain-rs/config.yaml (`audio.shout_meter_shout_lo_db`, `led.shout_meter_shout_scale`); simulator-only ones by key.
 */
export function changesFrom({ state, strengths, mix, cfg }) {
  const out = {};
  const dflt = allOn(), off = ITEM_IDS.filter((id) => state[id] === false && dflt[id]), on = ITEM_IDS.filter((id) => state[id] === true && !dflt[id]);
  if (off.length) out.off = off;
  if (on.length) out.on = on;
  const str = {};
  for (const id of STRENGTH_IDS) { const v = strengths[id] ?? 1; if (Math.abs(v - 1) > 1e-6) str[id] = Math.round(v * 100) / 100; }
  if (Object.keys(str).length) out.strength = str;
  const vol = {};
  for (const [id, m] of Object.entries(mix || {})) if (Math.abs((m?.vol ?? 1) - 1) > 1e-6) vol[id] = Math.round(m.vol * 100) / 100;
  if (Object.keys(vol).length) out.volume = vol;
  const d = defaults(), tun = {};
  for (const t of TUNABLES) if (cfg[t.key] != null && formatValue(t, cfg[t.key]) !== formatValue(t, d[t.key])) tun[t.section === 'sim' ? t.key : `${t.section}.${t.key}`] = cfg[t.key];
  if (Object.keys(tun).length) out.tunables = tun;
  return out;
}

const SHOUT_TUN = ['energy_decay_per_sec', 'shout_drain_grace_sec', 'shout_points_per_sec', 'energy_bar_size', 'shout_strong_max_mult', 'shout_score_threshold', 'shout_min_duration_sec', 'synth_shout_db'];

/**
 * The steps. `items`: turned on by Start (everything else off). `extra`: also shown, left off.
 * `meter`: the items' own sliders and extra previews (the Shout meter: prominence, sensitivity, fall speed, Full bar moment).
 * `state`: the game state Start forces. `music`: Start plays the fight music. `modes`: sub-cards (step 4).
 */
export const STEPS = [
  {
    id: 'music', n: '1', title: 'מוזיקה לבד', state: 'FIGHT', music: true,
    items: ['sound.music', 'light.beat', 'light.drums'], tunables: ['beat_dance', 'beat_flash_mix', 'beat_smooth', 'drum_hits'], song: true,
    goal: 'לראות איך האורות רוקדים עם השיר, בלי שום אפקט אחר.',
    todo: ['לחיצה על Start this step מעבירה את המשחק ל-FIGHT ומתחילה את השיר; כל השאר כבוי.',
      'הסתכל על הלדים: הפעימה למטה עם הקצב, והבזקים עם התופים.',
      'החלף שיר כדי לבדוק סגנון אחר; כבה את התופים כדי לראות רק את הקצב.'],
    tell: 'איפה הריקוד חלש או חזק מדי, באיזה שיר הוא לא מסתדר, ומה היית רוצה לראות במקום.',
  },
  {
    id: 'idle', n: '2א', title: 'נשימה במנוחה', state: 'IDLE',
    items: ['light.idle'], extra: ['sound.wind'],
    goal: 'לבדוק את הנשימה האדומה האיטית כשאין אף אחד בזירה.',
    todo: ['לחיצה על Start this step מעבירה ל-IDLE, בלי אף אחד בזירה; רק הנשימה דולקת.',
      'הסתכל על הקצב והבהירות; שנה את Strength ותראה מיד.',
      'אפשר להדליק את רוח הלילה כדי לשמוע את האווירה יחד.'],
    tell: 'מהירה או איטית מדי, בהירה או חלשה מדי, הצבע.',
  },
  {
    id: 'shout', n: '2ב', title: 'צעקה לבד', state: 'WARMING',
    items: ['light.background', 'light.meter', 'light.shout'], extra: ['sound.shout'], tunables: SHOUT_TUN, pad: true, meter: true,
    goal: 'לבדוק איך הלדים מגיבים לצעקה, ואיך פס ה-SHOUT מתמלא ומתרוקן.',
    todo: ['לחיצה על Start this step מעבירה ל-WARMING. החזק את משטח הצעקה למטה (או את SHOUT ליד הזירה).',
      'הסתכל: הלדים מתנפחים עם עוצמת הקול, הבזק על כל צעקה שנספרת, והפס מתמלא.',
      'Shout meter: פס הנקודות (אדום-ענבר) מוביל ועוצמת הקול (טורקיז) מעליו. Prominence קובע כמה הקול בולט מעל הפס, Sensitivity מאיזו עוצמה הוא עולה ומתי הוא מלא, Fall speed כמה מהר הוא יורד. ▶ Full bar moment מראה את ההבזק הלבן של פס מלא.',
      'תפסיק לצעוק ותראה כמה מהר הפס מתרוקן. פס מלא עובר לקרב, ו-Stay in this state מחזיר ל-WARMING אחריו.'],
    tell: 'האם ההבזק מורגש, האם הפס מתמלא מהר או לאט מדי, מתרוקן מהר מדי, צעקות שלא נספרו.',
  },
  {
    id: 'punch', n: '3', title: 'אגרוף לבד', state: 'FIGHT',
    items: ['light.punch', 'light.punchflash', 'light.strongpunch', 'light.timing', 'light.barfull', 'sound.punch', 'sound.heart'], extra: ['light.fightlook'], tunables: ['hit_fx_intensity', 'hit_fx_variety', 'fight_inactivity_warn_sec'], punch: true,
    goal: 'לבדוק את האור והצליל של האגרוף, בלי מוזיקה.',
    todo: ['לחיצה על Start this step מעבירה ל-FIGHT בלי מוזיקה; רק האגרוף דולק.',
      'הכה בשק, או לחץ על Weak punch או Strong punch.',
      'השווה חלש מול חזק: ההבדל צריך להיות ברור גם מרחוק.',
      'תפסיק להכות: כשהקרב קרוב לסיום בגלל חוסר פעילות נשמע דופק שמתחיל ב-50% ודועך עד הסוף. אגרוף עוצר אותו.'],
    tell: 'האם רואים כל מכה, האם חלש וחזק שונים מספיק, האם הצליל מתאים.',
  },
  {
    id: 'combine', n: '4', title: 'שילוב במצבים האמיתיים',
    goal: 'להדליק את כל מה ששייך למצב, ולראות אם זה עובד יחד.',
    todo: ['בחר מצב ולחץ Start: כל האפקטים של המצב נדלקים והמשחק עובר אליו.',
      'כבה אפקט אחד בכל פעם כדי לראות מה הוא מוסיף ומה מפריע.'],
    tell: 'מה מתנגש, מה עמוס מדי, מה חסר, ובאיזה מצב.',
    modes: [
      { id: 'mode-idle', title: 'מנוחה', state: 'IDLE', items: ['light.idle', 'sound.wind'], look: 'נשימה ורוח, אף אחד בזירה.' },
      { id: 'mode-warming', title: 'חימום', state: 'WARMING', items: ['light.background', 'light.meter', 'light.shout'], extra: ['sound.shout'], pad: true, look: 'פס SHOUT, עוצמת הקול, הבזק. צעק כדי למלא.' },
      { id: 'mode-fight', title: 'קרב', state: 'FIGHT', music: true, items: ['sound.music', 'light.beat', 'light.drums', 'light.punch', 'light.punchflash', 'light.strongpunch', 'light.timing', 'light.barfull', 'light.fightstart', 'sound.punch', 'sound.heart'], extra: ['light.fightlook'], punch: true, look: 'מוזיקה, ריקוד ותופים, אגרופים ומראה הקרב. אחרי כמה שניות בלי אגרופים נשמע דופק שדועך עד סוף הקרב.' },
      { id: 'mode-cooldown', title: 'צינון', state: 'COOLDOWN', items: ['light.cooldown'], look: 'גחלים אחרי הקרב.' },
    ],
  },
  {
    id: 'heart', n: '5', title: 'דופק (בונוס)', state: 'WARMING',
    items: ['sound.heartwarm'],
    goal: 'לשמוע את הדופק בזמן החימום (כבוי כברירת מחדל). זה צליל בלבד: בלדים אין דופק. הדופק של סוף הקרב נמצא בשלב 3 ובמצב קרב.',
    todo: ['לחיצה על Start this step מעבירה ל-WARMING; רק דופק החימום פועל.',
      'צעק כדי למלא את הפס: הדופק מאיץ ומתחזק ככל שהפס מתמלא.',
      'Beat strength קובע כמה חזק כל פעימה (גם בדופק של סוף הקרב).'],
    tell: 'חזק או חלש מדי, מהיר או איטי מדי, מתי הוא מפריע.',
  },
];
/** Every startable unit by id: the steps with a state and step 4's modes. */
export const UNITS = Object.fromEntries([...STEPS.filter((s) => s.state), ...STEPS.flatMap((s) => s.modes || [])].map((u) => [u.id, u]));

/**
 * One hold step (every 500 ms): keep the game in `target`. In FIGHT the fight never times out, in
 * COOLDOWN the cooldown does not end; a game that drifted elsewhere is jumped back (at most every 2.5 s).
 * A fight that a full SHOUT bar started while holding WARMING is left to run. Returns the new lastRejump.
 */
export function keepState(target, { state, arena: a, cfg, jump }, lastRejump) {
  const now = a.now();
  if (state === target) {
    if (state === 'FIGHT') {
      // let the inactivity clock run to 0.5 s before the end, so the pre-timeout heartbeat still plays
      a.lastActivityAt = Math.max(a.lastActivityAt, now - Math.max(1, cfg.fight_inactivity_timeout_sec - 0.5));
      if (a.fightStartedAt != null && now - a.fightStartedAt > cfg.fight_duration_sec - 5) a.fightStartedAt = now;
    } else if (state === 'COOLDOWN') a.cooldownTimers = a.cooldownTimers.map((at) => Math.max(at, now + 5));
    return lastRejump;
  }
  if (target === 'WARMING' && state === 'FIGHT') return lastRejump;
  if (performance.now() - lastRejump < 2500) return lastRejump;
  jump(target);
  return performance.now();
}

const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
const pct = (v) => `${Math.round(v * 100)}%`;

/**
 * api: { root, brain, live()->LiveLink|null, getState(), commit(state), strength(id), setStrength(id, v),
 *        sfx, MIX_MAX, setVolume(mixId, v), tests{mixId->fn}, previews{id->fn}, cfg, setTunable(key, v),
 *        jump(state), state()->string, presence(on), arena, playlist, punch(power), soundOn(), log(text, cls) }
 * Returns { setActive(open), refresh(), start(unitId), restore(), copy(), get active() }.
 */
export function initPlan(api) {
  const { root, cfg } = api;
  root.textContent = '';
  const refreshers = []; // functions that bring a control in line with the shared state
  let active = null;     // the unit last started
  let hold = !api.brain; // keep the game in the unit's state (sim only)
  let lastRejump = 0;
  let pinned = false, pinAt = 0; // the main.js pin (Controls snapshot, 6 s lease) is held while a step is active

  // ---- global bar: status, hold, restore, copy
  const bar = el('div', 'panel planBar');
  const status = el('div', 'planStatus'); status.id = 'planStatus';
  const holdLab = el('label', 'toggle planHold'); holdLab.title = 'Keep the game in the step\'s state: the fight does not time out, the cooldown does not end, and a game that drifts away is brought back';
  const holdCb = document.createElement('input'); holdCb.type = 'checkbox'; holdCb.id = 'planHold'; holdCb.checked = hold;
  holdCb.onchange = () => { hold = holdCb.checked; render(); };
  holdLab.append(holdCb, el('span', 'sw'), el('span', '', 'Stay in this state'));
  if (api.brain) holdLab.hidden = true;
  const restoreBtn = el('button', 'btn planBig ghost', 'Restore everything'); restoreBtn.type = 'button'; restoreBtn.id = 'planRestore';
  restoreBtn.title = 'Every sound and light layer back on (preset Everything); strengths, volumes and tunables stay as they are';
  restoreBtn.onclick = () => restore();
  const copyBtn = el('button', 'btn planBig', 'Copy my changes'); copyBtn.type = 'button'; copyBtn.id = 'planCopy';
  copyBtn.title = 'Copy every switch, strength, volume and tunable that differs from the defaults, to paste to the agent';
  copyBtn.onclick = () => copy();
  const copyOut = el('textarea', 'planCopyOut'); copyOut.id = 'planCopyOut'; copyOut.readOnly = true; copyOut.rows = 3; copyOut.hidden = true;
  copyOut.setAttribute('aria-label', 'Your changes from the defaults');
  const exitBtn = el('button', 'btn planBig ghost', 'Exit plan'); exitBtn.type = 'button'; exitBtn.id = 'planExit';
  exitBtn.title = 'Release everything a step pinned: the Controls switches go back as they were before the first step and the arena runs on its own';
  exitBtn.onclick = () => exit();
  const btns = el('div', 'planBtns'); btns.append(restoreBtn, exitBtn, copyBtn);
  bar.append(status, holdLab, btns, copyOut);
  root.append(bar);

  // ---- controls (each registers a refresher)
  function itemRow(id, unit = {}) {
    const it = ITEM_BY_ID[id];
    const row = el('div', 'planItem'); row.dataset.id = id;
    const lab = el('label', 'toggle planToggle'); lab.title = it.desc;
    const cb = document.createElement('input'); cb.type = 'checkbox'; cb.setAttribute('aria-label', `${it.name} on`);
    lab.append(cb, el('span', 'sw'), el('span', 'planName', it.name));
    const lightBrain = api.brain && id.startsWith('light.');
    if (lightBrain) cb.disabled = true;
    cb.onchange = () => { api.commit({ ...api.getState(), [id]: cb.checked }); render(); };
    row.append(lab);
    if (it.mixId) row.append(slider({ label: 'Volume', max: api.MIX_MAX, aria: `${it.name} volume`, get: () => api.sfx.mix[it.mixId].vol, set: (v) => api.setVolume(it.mixId, v), play: api.tests[it.mixId] && (() => { api.sfx.ensure(); api.tests[it.mixId](); }), playTitle: `Play ${it.name}` }));
    if (STRENGTH_IDS.includes(id)) {
      row.append(slider({ label: id === 'sound.heart' ? 'Beat strength' : it.strengthLabel || 'Strength', max: STRENGTH_MAX, aria: `${it.name} strength`, disabled: lightBrain,
        get: () => api.strength(id), set: (v) => api.setStrength(id, v),
        play: id.startsWith('light.') && api.previews[id] && !lightBrain ? () => api.previews[id]() : null, playTitle: `Play ${it.name} once on the LEDs`, preview: id }));
    }
    if (unit.meter && it.preview2) {
      const pv = el('div', 'planPv2');
      const b = el('button', 'btn ghost planPv2Btn', `▶ ${it.preview2.name}`); b.type = 'button'; b.title = it.preview2.title; b.dataset.preview = it.preview2.id;
      b.disabled = !!lightBrain; b.onclick = () => api.previews[it.preview2.id]?.();
      pv.append(b); row.append(pv);
    }
    if (unit.meter) for (const sl of it.sliders || []) row.append(tunRow(sl.key, sl));
    refreshers.push(() => { const on = !!api.getState()[id]; cb.checked = on; row.classList.toggle('off', !on); });
    return row;
  }

  function slider({ label, max, aria, get, set, play, playTitle, disabled, preview }) {
    const r = el('div', 'planSlider');
    const rng = document.createElement('input'); rng.type = 'range'; rng.min = 0; rng.max = max; rng.step = 0.05; rng.setAttribute('aria-label', aria); rng.disabled = !!disabled;
    const val = el('span', 'planVal');
    const show = () => { const v = get(); rng.value = v; val.textContent = pct(v); val.classList.toggle('changed', Math.abs(v - 1) > 1e-6); };
    rng.oninput = () => { set(Number(rng.value)); show(); };
    r.append(el('span', 'planSLabel', label), rng, val);
    if (play) { const b = el('button', 'btn ghost planPlay', '▶'); b.type = 'button'; b.title = playTitle; b.setAttribute('aria-label', playTitle); if (preview) b.dataset.preview = preview; b.onclick = play; r.append(b); } else r.append(el('span'));
    refreshers.push(show);
    return r;
  }

  function tunRow(key, over = {}) {
    const t = TUN[key]; if (!t) return el('span');
    const r = el('div', 'planTun'); r.dataset.tkey = key;
    const head = el('div', 'planTunHead');
    const nm = el('label', 'planTunName', over.name || t.name); nm.htmlFor = `plan_t_${key}`;
    const val = el('span', 'planVal');
    head.append(nm, val);
    const rng = document.createElement('input'); rng.type = 'range'; rng.id = `plan_t_${key}`; rng.min = t.min; rng.max = t.max; rng.step = t.step;
    const show = () => { const v = cfg[key]; rng.value = v; val.textContent = `${formatValue(t, v)}${t.unit && !/\//.test(t.unit) ? ` ${t.unit}` : ''}`; val.classList.toggle('changed', formatValue(t, v) !== formatValue(t, t.def)); };
    rng.oninput = () => { api.setTunable(key, Number(rng.value)); show(); render(); };
    r.append(head, rng);
    if (t.unit && /\//.test(t.unit)) r.append(el('small', 'planUnit', t.unit));
    else r.append(el('small', 'planUnit', over.help || t.help));
    refreshers.push(show);
    return r;
  }

  function startBtn(unit, text) {
    const b = el('button', 'btn planStart', text); b.type = 'button'; b.dataset.unit = unit.id;
    b.onclick = () => start(unit.id);
    return b;
  }

  function extras(unit, box) {
    if (unit.song && api.playlist) {
      const wrap = el('div', 'planSong');
      const sel = el('select', 'planSongSel'); sel.setAttribute('aria-label', 'Song'); sel.id = `planSong-${unit.id}`;
      const next = el('button', 'btn ghost planNext', 'Next song'); next.type = 'button';
      const fill = () => {
        const tr = api.playlist.tracks;
        const want = tr.map((t, i) => (t.candidate ? null : [i, t.title])).filter(Boolean);
        if (sel.options.length !== want.length) { sel.textContent = ''; for (const [i, title] of want) { const o = el('option', '', title); o.value = String(i); sel.append(o); } }
        wrap.hidden = !want.length;
        if (!api.playlist.current?.candidate && document.activeElement !== sel) sel.value = String(api.playlist.idx);
      };
      sel.onchange = () => { api.playlist.idx = Number(sel.value); if (api.playlist.playing) api.playlist.play(); api.log(`Plan: song ${api.playlist.current?.title}`, 'ignored'); };
      next.onclick = () => { if (api.playlist.playing) api.playlist.skip(); else { api.playlist.idx = (Number(sel.value) + 1) % Math.max(1, api.playlist.tracks.length); while (api.playlist.current?.candidate) api.playlist.idx = (api.playlist.idx + 1) % api.playlist.tracks.length; } fill(); };
      wrap.append(el('span', 'planSLabel', 'Song'), sel, next);
      refreshers.push(fill); fill();
      box.append(wrap);
    }
    if (unit.pad) {
      const p = el('div', 'planPad');
      const slot = el('div'); slot.dataset.slot = 'pad';
      const jump = el('button', 'btn ghost planJump', 'Open the Shout tab'); jump.type = 'button'; jump.onclick = () => api.showView('shout');
      jump.title = 'The detector meters and the whole shout pad table';
      p.append(slot, jump);
      if (unit.id === 'shout') {
        const dr = el('div', 'planDrain'); dr.id = 'planDrain';
        refreshers.push(() => { dr.textContent = `SHOUT bar: ${drainText(cfg.energy_bar_size, cfg.energy_decay_per_sec, cfg.time_scale)}`; });
        p.prepend(dr);
      }
      box.append(p);
    }
    if (unit.punch) {
      const p = el('div', 'planPunch');
      const row = el('div', 'planBtns');
      const hit = (power) => async () => {
        const l = api.live();
        if (l?.connected) {
          try { const r = await fetch(`/live/punch?power=${power}`, { method: 'POST' }); if (!r.ok) throw new Error(`HTTP ${r.status}`); return; } catch (e) { api.log(`Plan: test punch through the bridge failed (${e.message}); punching in the page`, 'ignored'); }
        }
        api.punch(power);
      };
      const weak = el('button', 'btn punch planBig', 'Weak punch (30)'); weak.type = 'button'; weak.dataset.power = '30'; weak.onclick = hit(30);
      const strong = el('button', 'btn punch heavy planBig', 'Strong punch (90)'); strong.type = 'button'; strong.dataset.power = '90'; strong.onclick = hit(90);
      row.append(weak, strong);
      const bag = el('div', 'planBag');
      refreshers.push(() => {
        const l = api.live(), b = l?.status?.bag;
        if (!l) { bag.textContent = 'Bag: not on the live bridge here, so the buttons punch in the simulator.'; bag.dataset.state = 'none'; return; }
        if (!l.connected) { bag.textContent = 'Bag: bridge not connected (retrying); buttons punch in the simulator.'; bag.dataset.state = 'bad'; return; }
        bag.dataset.state = b?.state === 'connected' ? 'ok' : 'warn';
        bag.textContent = b ? `Bag: ${b.state}${b.detail ? ` (${b.detail})` : ''}${b.state === 'connected' ? `, ${b.punches} punches` : ''}. Buttons send a test punch through the bridge.` : 'Bag: -';
      });
      p.append(row, bag);
      const l = api.live();
      if (l && unit.id === 'punch') {
        // the bag's punch threshold (bridge GET/POST /live/threshold; RAM only, lost on bag reboot)
        const th = el('div', 'planThresh'); th.hidden = true;
        const inp = document.createElement('input'); inp.type = 'number'; inp.min = 0.5; inp.max = 50; inp.step = 0.5; inp.setAttribute('aria-label', 'Bag punch threshold (m/s²)');
        const set = el('button', 'btn ghost', 'Set'); set.type = 'button';
        const note = el('small', 'planUnit', 'Bag threshold in m/s²: lower = lighter hits count. Lost when the bag reboots.');
        set.onclick = async () => {
          try { const r = await fetch(`/live/threshold?value=${Number(inp.value)}`, { method: 'POST' }); const j = await r.json(); if (!r.ok) throw new Error(j.error || r.status); inp.value = j.threshold; api.log(`Plan: bag threshold ${j.threshold} m/s^2`, 'presence'); } catch (e) { api.log(`Plan: bag threshold not set (${e.message})`, 'ignored'); }
        };
        th.append(el('span', 'planSLabel', 'Threshold'), inp, set, note);
        fetch('/live/threshold').then((r) => (r.ok ? r.json() : null)).then((j) => { if (j && Number.isFinite(j.threshold)) { inp.value = j.threshold; th.hidden = false; } }).catch(() => {});
        p.append(th);
      }
      box.append(p);
    }
  }

  function controlsFor(unit, box) {
    const items = el('div', 'planItems');
    for (const id of [...unit.items, ...(unit.extra || [])]) items.append(itemRow(id, unit));
    box.append(items);
    extras(unit, box);
    if (unit.tunables?.length) {
      const det = el('details', 'planTuns'); det.open = unit.id === 'music';
      det.append(el('summary', '', 'Tuning'));
      for (const k of unit.tunables) det.append(tunRow(k));
      box.append(det);
    }
  }

  // ---- step cards
  const cards = {};
  for (const s of STEPS) {
    const card = el('section', 'panel planStep'); card.dataset.step = s.id;
    const txt = el('div', 'planText'); txt.dir = 'rtl'; txt.lang = 'he';
    const h = el('h2', 'planTitle'); h.append(el('span', 'planN', s.n), document.createTextNode(` ${s.title}`));
    if (s.state) h.append(el('span', 'planState', s.state));
    txt.append(h, el('p', 'planGoal', s.goal));
    const ul = el('ul', 'planTodo'); for (const t of s.todo) ul.append(el('li', '', t)); txt.append(ul);
    const tell = el('p', 'planTell'); tell.append(el('b', '', 'מה לספר לסוכן: '), document.createTextNode(s.tell)); txt.append(tell);
    card.append(txt);
    if (s.state) { card.append(startBtn(s, 'Start this step')); controlsFor(s, card); }
    for (const m of s.modes || []) {
      const sub = el('div', 'planMode'); sub.dataset.unit = m.id;
      const mh = el('div', 'planModeHead');
      const mt = el('div', 'planText'); mt.dir = 'rtl'; mt.lang = 'he';
      const t = el('b', '', `${m.title} `); mt.append(t, el('span', 'planState', m.state), el('div', 'planLook', m.look));
      mh.append(mt, startBtn(m, `Start ${m.state}`));
      sub.append(mh); controlsFor(m, sub);
      card.append(sub);
      cards[m.id] = sub;
    }
    if (s.state) cards[s.id] = card;
    root.append(card);
  }

  // ---- actions
  async function start(id) {
    const u = UNITS[id]; if (!u) return;
    api.soundOn();
    pinned = true; pinAt = Date.now(); api.pin?.(true); // snapshot first, then the overrides
    api.commit(isolate(u.items));
    active = id;
    // nobody in the arena for IDLE (else presence walks it on to WARMING); someone there for the rest
    api.presence(u.state !== 'IDLE');
    await api.jump(u.state);
    if (u.music && u.song !== false && api.playlist?.available) {
      const sel = root.querySelector(`#planSong-${id}`);
      if (sel && sel.value !== '') api.playlist.idx = Number(sel.value);
      if (!api.playlist.playing) api.playlist.play(); else if (sel) api.playlist.play();
    }
    api.log(`Plan: ${u.title} (${u.state}), only ${u.items.join(', ')} on`, 'state');
    render();
  }

  function restore() {
    api.commit(allOn()); active = null;
    api.log('Plan: everything back on', 'ignored');
    render();
  }

  /** Leave Plan: release the pin (Controls switches, sensor back as before; the state machine runs on). */
  function exit() {
    if (!pinned && !active) return;
    pinned = false; active = null; sentHold = null;
    api.pin?.(false);
    api.log('Plan: left, everything Plan pinned is released', 'ignored');
    render();
  }

  async function copy() {
    const text = JSON.stringify(changesFrom({ state: api.getState(), strengths: Object.fromEntries(STRENGTH_IDS.map((id) => [id, api.strength(id)])), mix: api.sfx.mix, cfg }));
    copyOut.value = text === '{}' ? '{} (nothing differs from the defaults)' : text;
    copyOut.hidden = false;
    let ok = false;
    try { await navigator.clipboard.writeText(text); ok = true; } catch { copyOut.focus(); copyOut.select(); }
    copyBtn.textContent = ok ? 'Copied' : 'Select and copy below';
    setTimeout(() => { copyBtn.textContent = 'Copy my changes'; }, 1600);
    return text;
  }

  // ---- hold: keep the game in the unit's state (sim only). On a remote the engine owns the game, so the
  // remote only tells it which state to keep (cmd 'hold', refreshed every 2 s; the engine drops a hold
  // nobody refreshes): a remote comparing its own idle state machine re-jumped the engine's fight every
  // 2.5 s and so picked a new random preset each time (Yarden 4.12).
  let sentHold;
  setInterval(() => {
    if (pinned && Date.now() - pinAt > 2000) { pinAt = Date.now(); api.pin?.(true); }
    if (api.brain) return;
    const target = hold && active ? UNITS[active].state : null;
    if (api.remote?.()) {
      if (target || sentHold) api.hold(target);
      sentHold = target;
      return;
    }
    if (!target) return;
    lastRejump = keepState(target, { state: api.state(), arena: api.arena, cfg, jump: api.jump }, lastRejump);
  }, 500);

  // ---- render
  function render() {
    for (const f of refreshers) f();
    for (const [id, c] of Object.entries(cards)) c.classList.toggle('active', id === active);
    const st = api.state();
    const u = active && UNITS[active];
    status.textContent = u ? `Now ${st} · step: ${u.title}${hold && !api.brain ? ' · staying in ' + u.state : ''}` : `Now ${st} · no step started`;
    status.dir = 'auto';
  }
  let timer = null;
  addEventListener('pagehide', () => exit()); // best effort on a closed remote; the engine's 6 s lease covers the rest
  render();
  return {
    setActive(open) { clearInterval(timer); timer = null; if (open) { render(); timer = setInterval(render, 500); } else exit(); },
    refresh: render,
    start, restore, copy, exit,
    get active() { return active; },
  };
}
