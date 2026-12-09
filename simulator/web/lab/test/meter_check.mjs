// Numeric check of lab/meter.js against the scenarios of brain-rs/led/src/meter.rs's tests (same inputs, same bounds):
//   node simulator/web/lab/test/meter_check.mjs        (exit 1 on a failed check; prints the numbers it measured)
import { ActivityMeter, METER_DEFAULTS, mixPalette, ARCADE, STORM, beatFallback, beatTargets } from '../meter.js';

const DT = 1 / 30;
let bad = 0;
const check = (ok, msg) => { if (!ok) { bad++; console.log(`FAIL  ${msg}`); } else console.log(`ok    ${msg}`); };
const all = () => new ActivityMeter({ ...METER_DEFAULTS, maxTier: 3 });
/** punch `power` every `every` s for `secs` s (first at t = 0); the tier per frame (meter.rs `punching`). */
function punching(m, power, every, secs) {
  const tiers = []; let next = 0, t = 0;
  while (t < secs) { if (t >= next) { m.punch(power, power >= 75); next += every; } m.advance(DT); tiers.push(m.tier); t += DT; }
  return tiers;
}
const first = (tiers, tier) => { const i = tiers.findIndex((x) => x >= tier); return i < 0 ? null : (i + 1) * DT; };
const backgrounds = (m, power, every, secs) => { const out = []; let next = 0, t = 0; while (t < secs - 1e-6) { if (every > 0 && t >= next - 1e-6) { m.punch(power, power >= 75); next += every; } m.advance(DT); out.push(m.background); t += DT; } return out; };

// sustained strong punching: tier 1 ~4 s, tier 2 ~10 s, tier 3 ~16 s (the module doc)
{
  const m = all(), tiers = punching(m, 85, 0.5, 30), [t1, t2, t3] = [1, 2, 3].map((k) => first(tiers, k));
  console.log(`power 85 twice a second: tier 1 at ${t1.toFixed(1)} s, tier 2 at ${t2.toFixed(1)} s, tier 3 at ${t3.toFixed(1)} s`);
  check(t1 >= 3 && t1 < 6, `tier 1 at ${t1.toFixed(2)} s (Rust test: 3..6)`);
  check(t2 >= 8 && t2 < 13, `tier 2 at ${t2.toFixed(2)} s (8..13)`);
  check(t3 >= 13 && t3 < 20, `tier 3 at ${t3.toFixed(2)} s (13..20)`);
  check(tiers.at(-1) === 3, 'and it stays at tier 3 while the punching goes on');
  check(Math.max(...punching(all(), 50, 0.5, 60)) === 1, 'power 50 twice a second tops out at tier 1');
  check(Math.max(...punching(all(), 90, 2, 60)) <= 1, 'power 90 every 2 s reaches tier 1 at most');
}
// idle: tier 0 within a few seconds
{
  const m = all(); punching(m, 95, 0.4, 40);
  check(m.tier === 3, 'after 40 s of power 95 every 0.4 s: tier 3');
  let t = 0; while (m.tier > 0 && t < 10) { m.advance(DT); t += DT; }
  console.log(`idle: tier 0 after ${t.toFixed(1)} s`);
  check(t < 4, `tier 0 ${t.toFixed(2)} s after the last punch (< 4 s)`);
  let back = 0; while ((m.palette[0] || m.palette[1]) && back < 5) { m.advance(DT); back += DT; }
  check(back <= 1 + DT, `palette back to fire ${back.toFixed(2)} s after tier 0 (<= FADE_SEC)`);
}
// one hit does not even reach tier 1
for (const power of [75, 90, 100]) {
  const m = all(); m.punch(power, true); let top = 0, tier = 0;
  for (let i = 0; i < 6 / DT; i++) { m.advance(DT); top = Math.max(top, m.level); tier = Math.max(tier, m.tier); }
  check(tier < 1 && top < 0.15, `power ${power}: one hit fills to ${top.toFixed(3)}, tier ${tier}`);
}
// climbs at most 1/fill_sec per second, drains at 1/drain_sec
{
  const m = new ActivityMeter({ ...METER_DEFAULTS, maxTier: 3, fillSec: 10, drainSec: 2 }); let prev = 0, maxUp = 0;
  for (let i = 0; i < 12 / DT; i++) { if (i % 10 === 0) m.punch(100, true); m.advance(DT); maxUp = Math.max(maxUp, m.level - prev); prev = m.level; }
  check(Math.abs(maxUp - DT / 10) < 1e-5, `max climb ${maxUp.toFixed(5)} per frame = ${(DT / 10).toFixed(5)}`);
  check(m.level > 0.99, `full after 12 s of full punching at fill 10 s (${m.level.toFixed(3)})`);
  let maxDown = 0; for (let i = 0; i < 6 / DT; i++) { m.advance(DT); maxDown = Math.max(maxDown, prev - m.level); prev = m.level; }
  check(Math.abs(maxDown - DT / 2) < 1e-4, `idle drains at 1/drain_sec: ${maxDown.toFixed(5)} per frame = ${(DT / 2).toFixed(5)}`);
  check(m.level < 0.05, `about empty 6 s later (${m.level.toFixed(3)})`);
}
// max tier caps tier, effects, palette
for (const cap of [0, 1, 2, 3]) {
  const m = new ActivityMeter({ ...METER_DEFAULTS, maxTier: cap }), tiers = punching(m, 95, 0.4, 40), fx = m.punch(95, true), p = m.palette;
  const want = [[], [{ preset: 'inferno' }], [{ preset: 'retro' }], [{ preset: 'storm' }]][cap];
  check(Math.max(...tiers) === cap && m.level > 0.9, `max tier ${cap}: tiers top out at ${Math.max(...tiers)}, level ${m.level.toFixed(2)} (not capped)`);
  check(fx.length === want.length && (!want.length || fx[0].preset === want[0].preset), `max tier ${cap}: accent ${fx.map((a) => `${a.preset}:${a.tier}:${a.kind}`).join(',') || 'none'}`);
  check(JSON.stringify(p) === JSON.stringify([[0, 0], [0, 0], [1, 0], [0, 1]][cap]), `max tier ${cap}: palette ${JSON.stringify(p)}`);
}
// tier effects by power at tier 3, and the three heavies rotate
{
  const m = all(); punching(m, 95, 0.4, 30);
  check(m.tier === 3 && m.punch(30, false).length === 0, 'a jab adds nothing even at tier 3');
  const hook = m.punch(55, false); check(hook.length === 1 && hook[0].preset === 'storm' && hook[0].tier === 'hook', 'power 55: a storm hook');
  const heavy = m.punch(80, true); check(heavy.length === 1 && heavy[0].tier === 'heavy', 'power 80: one storm heavy');
  const ids = [0, 1, 2].map(() => m.punch(90, true)[0].kind); check(new Set(ids).size === 3, `three heavies rotate: kinds ${ids}`);
  const m1 = new ActivityMeter({ ...METER_DEFAULTS, maxTier: 1 }); punching(m1, 95, 0.4, 20);
  check(m1.punch(80, true).length === 1 && m1.punch(40, false).length === 0 && m1.punch(60, true).length === 1, 'tier 1: heat ring on strong / heavy punches only');
}
// full strip
{
  const m = new ActivityMeter(), bg = backgrounds(m, 50, 1, 10), idx = bg.findIndex((b) => b >= 0.999), full = (idx + 1) * DT;
  console.log(`power 50 once a second: full strip at ${full.toFixed(2)} s`);
  check(full >= 2.8 && full <= 3.3, `full strip at ${full.toFixed(2)} s (2.8..3.3)`);
  check(bg.slice(idx).every((b) => b >= 0.999), 'stays full while the punching goes on');
  check(m.tier <= 1 && m.level < 0.3, `tiers keep their own slow level (${m.level.toFixed(3)}, tier ${m.tier})`);
  const step = bg.slice(1).reduce((a, b, i) => Math.max(a, Math.abs(b - bg[i])), bg[0]);
  check(step <= 1.5 * DT / 3 + 1e-4, `largest frame step ${step.toFixed(4)} <= smoothstep bound ${(1.5 * DT / 3).toFixed(4)}`);
  check(backgrounds(new ActivityMeter(), 30, 1.2, 6).at(-1) >= 0.999, 'power 30 every 1.2 s still fills it');
  check(backgrounds(new ActivityMeter(), 29, 0.5, 6).every((b) => b === 0), 'power 29 lights nothing');
  check(backgrounds(new ActivityMeter({ ...METER_DEFAULTS, maxTier: 0 }), 90, 0.5, 6).every((b) => b === 0), 'max tier 0: no background');
}
for (const [drain, want] of [[4, 4], [8, 8]]) {
  const m = new ActivityMeter({ ...METER_DEFAULTS, fullDrainSec: drain }); backgrounds(m, 50, 1, 6);
  check(m.background >= 0.999, 'still full 1 s after the last punch');
  const bg = backgrounds(m, 0, 0, drain + 1), empty = (bg.findIndex((b) => b === 0) + 1) * DT + 1;
  console.log(`drain ${drain}: empty ${empty.toFixed(2)} s after the last punch`);
  check(Math.abs(empty - want) <= 0.1, `drain ${drain}: empty ${empty.toFixed(2)} s after the last punch (want ${want} +-0.1)`);
  const fall = 1 / (drain - 1.25); let ok = true; for (let i = 1; i < bg.length; i++) if (bg[i] > bg[i - 1] || bg[i - 1] - bg[i] > 1.5 * fall * DT + 1e-4) ok = false;
  check(ok, 'monotone and eased');
  const mid = bg[Math.floor((1.25 + (drain - 1.25) / 2 - 1) / DT)]; check(Math.abs(mid - 0.5) < 0.05, `half way through the fall it is ${mid.toFixed(3)}`);
}
// palette mix and the dance's fields
{
  const own = { base: [1, 0.2, 0.1], strong: [1, 0.15, 0.85] };
  check(mixPalette(own, [0, 0]) === own && JSON.stringify(mixPalette(own, [1, 0]).base) === JSON.stringify(ARCADE.base) && JSON.stringify(mixPalette(own, [0, 1]).strong) === JSON.stringify(STORM.strong), 'palette mix exact at the ends');
  check(beatFallback([0, 0]) === null && beatFallback([1, 0]).every((v, i) => v === ARCADE.base[i]), 'beat fallback: null at fire, the arcade rise colour at arcade');
  check(beatTargets(0.6).length === 14 && beatTargets(0.6).find((x) => x[0] === 'rest')[1] === 0.3, 'beat targets: 14 fields, rest = min_lit / 2');
}
console.log(bad ? `\n${bad} check(s) FAILED` : '\nall checks passed');
process.exit(bad ? 1 : 0);
