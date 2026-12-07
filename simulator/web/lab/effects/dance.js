// The ריקוד tab (Yarden 6.12): ONLY the beat dance, as the game shows it between and under punches: the dance itself (fight.js: style, drums, hat sparkle,
// gain), its growth into the whole strip with punches (the full-strip follower: fight.js "מילוי הריקוד", and the detailed growth of fullstrip.js), and
// the ducking while a punch plays (punch.js "עמעום הריקוד בזמן המכה"). A punch here only feeds the growth and the ducking: its flash, rise and effects are not
// drawn (the tab forces punch.js flash / rise / tier off, tabs.js STAGE_OVERRIDES). The punch's own look is the מכה tab; everything together is FIGHT יחד.
// This file owns one param, `growth`, which of the two growth models draws the dance; the rest are the other files' params, shown by lab.js (tabs.js SECTIONS).
import { duckAt } from './punch.js';
import { duckWith } from '../meter.js';
import { fullAmt, kickAt, shapeDance } from '../punchv2.js';

export const meta = { title: 'ריקוד: הסגנון, הגדילה והעמעום', strips: 5, fold: 'max', seqSec: 2.2,
  note: 'רק ריקוד הביט: הסגנון שלו, איך הוא גדל לכל הפס כשמכים, וכמה הוא מתעמעם בזמן שמכה מתנגנת. כפתורי המכה כאן רק מזינים את הגדילה והעמעום: ההבזק, העלייה והאפקטים של המכה לא מצוירים (הם בלשונית "מכה"). הכול יחד כמו במשחק: "FIGHT יחד".',
  buttons: '"מכה" נותנת מכה אחת (עוצמה 30+ מזינה את מילוי הריקוד); "מילוי ידני" קובע כמה הריקוד מילא את הפס, "מהמכות" נותן לו לעלות ולרדת כמו במשחק.',
  axes: null, timeline: null };
// the timing tab: the ducked punch powers, and the growth ranges of the detailed model on the dance fill
meta.axes = [
  { id: 'p', max: 100, ticks: [0, 25, 50, 75, 100], fmt: (v) => String(Math.round(v)), label: 'עוצמת המכה (power)', at: (s) => s.punches[s.punches.length - 1]?.power ?? s.drivePower, pointText: '100',
    rows: [{ label: 'ריקוד מעומעם', of: 'punch', from: 'duckFrom', to: 'duckTo', color: '#ffb000' }] },
  { id: 'f', max: 1, ticks: [0, 0.25, 0.5, 0.75, 1], fmt: (v) => `${Math.round(v * 100)}%`, label: 'מילוי הריקוד', at: (s) => s.fight?.full ?? 0,
    help: 'שורות הגדילה המפורטת פועלות רק כש"סוג הגדילה" הוא "מפורטת".',
    rows: [
      { label: 'גובה הריקוד', of: 'fullstrip', from: 'hFrom', to: 'hTo', on: 'hOn', color: '#ffb000' },
      { label: 'פעימה', of: 'fullstrip', from: 'pumpFrom', to: 'pumpTo', on: 'pumpOn', color: '#ff6a00' },
      { label: 'אור בין ביטים', of: 'fullstrip', from: 'restFrom', to: 'restTo', on: 'restOn', color: '#ffd9a0' },
      { label: 'צבע הסצנה', of: 'fullstrip', from: 'colFrom', to: 'colTo', on: 'colOn', color: '#ff2a55' },
      { label: 'ריקוד עמודות', of: 'fullstrip', from: 'danceFrom', to: 'danceTo', on: 'danceOn', color: '#8a3dff' },
    ] },
];
meta.timeline = meta.axes[0].rows;
export const params = [
  { group: 'סוג הגדילה', key: 'growth', label: 'סוג גדילת הריקוד לפס מלא (growth)', min: 0, max: 1, step: 1, def: 0, names: ['כמו במשחק', 'מפורטת'],
    help: '0 = הגדילה שהמשחק (ו"FIGHT יחד") מציג, עם הפרמטרים של "מילוי הריקוד". 1 = הגדילה המפורטת: כל קבוצה (גובה, פעימה, אור בין ביטים, צבע, ריקוד עמודות) גדלה בטווח משלה (הקבוצות שמתחת ל"גדילה לפס מלא"); במצב הזה הרכות של "עוצמה כללית" ו"בהירות בין ביטים בפס מלא" לא פועלות.' },
];

export function render(t, inp, out) {
  if (inp.p.growth < 1) { inp.sub('punch', t, out); return; }   // punch.js composes the dance (fight.js) under the duck; its flash / rise / tier are forced off by the tab
  const pp = inp.paramsOf?.('punch') ?? {}, fl = inp.paramsOf?.('flash') ?? {}, last = inp.punches[inp.punches.length - 1];
  const tmp = new Float32Array(out.length);
  inp.sub('fullstrip', t, tmp, { inp: { bgManual: inp.fight ? inp.fight.background : null } });   // the follower is the game's (fight.js "מילוי הריקוד"); fullstrip.js shapes the growth
  if (pp.v2 >= 1) {   // Punch v2: the dance is kicked by a punch (and dimmed at a full meter) instead of ducked
    const D = shapeDance(tmp, inp.n, kickAt(t, inp.punches, pp, fl), pp.v2FullDim * fullAmt(pp, inp.fight?.background ?? 0));
    for (let i = 0; i < out.length; i++) out[i] += D[i];
    return;
  }
  const duck = duckWith(duckAt(t, last, pp, fl), inp.fight?.background ?? 0);
  for (let i = 0; i < out.length; i++) out[i] += tmp[i] * duck;
}
