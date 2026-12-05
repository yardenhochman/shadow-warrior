// "Calibrate loudness" panel (Yarden 5.12): a small dialog with the steps, opened from any [data-spl-open] button
// (Arena next to the Shout loudness slider, Shout tab). [data-spl-status] elements show the current state.
// Logic and storage: js/spl_cal.js (SplCal).
import { REF_DBFS, DEFAULT_REF_DBA, MAX_DBA } from './spl_cal.js';

export function initSplCalUi({ spl, cfg, doc = document }) {
  const el = (tag, cls, text) => { const e = doc.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
  const dlg = el('div', 'splDlg'); dlg.id = 'splPanel'; dlg.hidden = true; dlg.setAttribute('role', 'dialog'); dlg.setAttribute('aria-label', 'Calibrate loudness');
  const head = el('div', 'splHead'); const title = el('b', '', 'Calibrate loudness'); const x = el('button', 'btn small ghost', 'Close'); x.type = 'button'; x.id = 'splClose';
  head.append(title, x);
  const out = el('p', 'splOut'); out.id = 'splOutput';
  const why = el('p', 'splWhy');
  const steps = el('ol', 'splSteps');
  const li = (t) => { const l = el('li'); if (typeof t === 'string') l.textContent = t; else l.append(...t); steps.append(l); return l; };
  li("Open any free sound-meter (SPL) app on your phone, set it to A-weighting (dBA), and hold it where your ear is, or against the headphone cup.");
  const play = el('button', 'btn small', 'Play reference'); play.type = 'button'; play.id = 'splPlay';
  li(['Press ', play, ': a steady noise plays until you stop it.']);
  const target = el('input'); target.type = 'number'; target.id = 'splTarget'; target.min = 40; target.max = 100; target.step = 1; target.value = DEFAULT_REF_DBA;
  const tl = el('label', 'splInline'); tl.append(target, el('span', '', ' dBA'));
  li(['Turn the computer volume until the app reads ', tl, '.']);
  const dev = el('input'); dev.type = 'text'; dev.id = 'splDevice'; dev.placeholder = 'headphones / speakers name (optional)'; dev.maxLength = 120;
  const done = el('button', 'btn small primary', 'Done'); done.type = 'button'; done.id = 'splDone';
  const clr = el('button', 'btn small ghost', 'Forget calibration'); clr.type = 'button'; clr.id = 'splClear';
  li(['Press ', done, '. Leave the volume where it is: it is now the reference.']);
  const row = el('div', 'splRow'); row.append(dev, clr);
  const map = el('p', 'splMap'); map.id = 'splMap';
  const msg = el('p', 'splMsg'); msg.id = 'splMsg'; msg.setAttribute('aria-live', 'polite');
  dlg.append(head, out, why, steps, row, map, msg);
  doc.body.append(dlg);

  let played = false;
  const fmt = (c) => (c ? `calibrated: ${c.ref_dba} dBA${c.device ? ` on ${c.device}` : ''}` : 'uncalibrated');
  function render() {
    out.textContent = `This calibrates: ${spl.outputName}.`;
    why.textContent = 'The game always gets the exact dB; this only sets how loud you hear it, so a shout "N dB above the background" sounds like a real one would in front of the station, '
      + `assuming the hall's background is ${cfg.cal_room_floor_dba} dBA (tunable "Station background noise"). Real numbers depend on the station's mic distance and the hall's noise: the event-day check against the real mic is the final truth.`;
    const playing = spl.playing;
    play.textContent = playing ? 'Stop reference' : 'Play reference';
    done.disabled = !played && !playing;
    map.textContent = `Mapping: a shout N dB above the background plays at background (${cfg.cal_room_floor_dba} dBA) + N: N=30 is ${cfg.cal_room_floor_dba + 30} dBA, N=50 is ${Math.min(MAX_DBA, cfg.cal_room_floor_dba + 50)} dBA; never above ${MAX_DBA} dBA. Reference level: ${REF_DBFS} dBFS pink noise.`;
    for (const s of doc.querySelectorAll('[data-spl-status]')) s.textContent = `Ear level (${spl.outputName}): ${fmt(spl.effectiveCal)}`;
  }
  const open = () => { dlg.hidden = false; msg.textContent = ''; played = false; const c = spl.effectiveCal; if (c?.device) dev.value = c.device; render(); };
  const close = () => { spl.refStop(); dlg.hidden = true; render(); };
  play.onclick = async () => {
    try { if (spl.playing) spl.refStop(); else { await spl.refStart(); played = true; msg.textContent = `Playing. Set the volume so the app reads ${target.value || DEFAULT_REF_DBA} dBA.`; } } catch (e) { msg.textContent = `Could not play the reference: ${e?.message || e}`; }
    render();
  };
  done.onclick = async () => {
    const v = +target.value; if (!Number.isFinite(v) || v < 40 || v > 100) { msg.textContent = 'Enter the dBA your app shows (40 to 100).'; return; }
    try { spl.refStop(); const c = await spl.save(v, dev.value.trim()); msg.textContent = `Saved for ${spl.outputName}: the reference noise at ${c.ref_dbfs} dBFS = ${c.ref_dba} dBA.`; } catch (e) { msg.textContent = `Not saved: ${e?.message || e}`; }
    render();
  };
  clr.onclick = () => { spl.clear(); msg.textContent = 'Calibration forgotten: shouts play at the Speaker volume again.'; render(); };
  x.onclick = close;
  for (const b of doc.querySelectorAll('[data-spl-open]')) b.onclick = open;
  spl.onChange(render);
  setInterval(render, 1000); // the engine's state arrives by itself on a remote
  render();
  return { open, close, render, el: dlg };
}
