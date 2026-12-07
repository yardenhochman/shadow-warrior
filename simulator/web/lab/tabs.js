// The lab's tabs and what each one shows (Yarden 6.12: "I'd expect to work on punches in one specific tab, and not see there the effects unrelated to
// punches, like the dance"). Pure data, no DOM: lab.js builds the page from it, test/tab_regroup_check.mjs compares the frames with the previous layout.
//   מכה     = everything that happens when the bag is hit, on a dark strip with NO dance behind it (effects/punch.js with its dance layer off):
//             the 8 punch layers (flash.js / rise.js params), the 9 extra effects table (fight.js table params) and how the layers are composed.
//   ריקוד   = only the beat dance (effects/dance.js): its style, its growth into the whole strip and the ducking while a punch plays. Punch buttons
//             here only feed the growth and the ducking; the punch's flash / rise / effects are not drawn.
//   FIGHT יחד = view only: dance + punch + effects composed as in the game (effects/fight.js -> punch.js). No param controls.
// Every stored param keeps its file (swlab:p:<file>) and its key: what was tuned in the old tabs is still there.

import { GROUPS as V2_GROUPS } from './punchv2.js';

export const STAGES = [
  { id: 'standby', label: 'STANDBY', kind: 'standby' },
  { id: 'shout', label: 'SHOUT', kind: 'shout', scene: true },
  // cur: the stage id the A side (Rust) renders for this tab (current.js); tl: the file whose meta.axes / meta.timeline the timing sub-tab shows
  { id: 'punch', label: 'מכה', kind: 'punch', scene: true, meter: true, drive: true, effects: true, cur: 'rise', tl: 'fight' },
  { id: 'dance', label: 'ריקוד', kind: 'punch', scene: true, song: true, meter: true, cur: 'fullstrip', tl: 'dance' },
  { id: 'fight', label: 'FIGHT יחד', kind: 'punch', scene: true, song: true, meter: true, effects: true, cur: 'fight', view: true },
  { id: 'cooldown', label: 'COOLDOWN ריקון', kind: 'cooldown' },
];
/** Tabs of earlier layouts (a stored selection, an old #hash) and the tab that now holds what they showed. */
export const LEGACY = { rise: 'punch', flash: 'punch', fullstrip: 'dance', ko: 'fight' };
export const resolveStage = (id) => STAGES.find((s) => s.id === id) || STAGES.find((s) => s.id === LEGACY[id]) || STAGES[0];

/** The proto files each tab loads (the first one is the tab's own render). */
export const DEPS = {
  punch: ['punch', 'fight', 'rise', 'ring', 'flash', 'tierfx'],
  dance: ['dance', 'fight', 'punch', 'rise', 'ring', 'flash', 'fullstrip'],
  fight: ['fight', 'tierfx', 'punch', 'rise', 'ring', 'flash'],
};
/** Params a tab forces while it renders ({ file: { key: value } }), over the stored ones: the tab's own view of the shared effect files. */
export const STAGE_OVERRIDES = {
  punch: { punch: { dance: 0 } },                                          // the punch on a dark strip: no dance layer
  dance: { punch: { dance: 1, flash: 0, rise: 0, ring: 0, tier: 0 } },              // the dance ducked under the punch, the punch itself not drawn
  fight: { fight: { showPunch: 1 }, punch: { dance: 1 } },                 // as in the game: dance + punch + effects
};

const G_DANCE = 'ריקוד', G_FULL = 'מילוי הריקוד', G_DUCK = 'עמעום הריקוד בזמן המכה', G_FOLLOW = 'מילוי הרקע (מאיפה הרמה באה)';
/** The param tabs of the tabs that gather params of several files. An item: { fx, groups?, keys?, skip?, skipGroups?, heading? } = that file's params (filtered),
 *  or { custom: 'punchLayers' | 'fxTable' } = a block lab.js draws. A tab without a section list shows its own file's params by group (STANDBY, SHOUT, COOLDOWN). */
/** Items marked `detailed` matter only while the dance grows with the detailed model (dance.js growth = 1): at 0 the game's growth ignores them. */
export const detailedOn = (acc) => (acc.get('dance').growth ?? 0) >= 1;
export const SECTIONS = {
  punch: [
    { name: 'המכה והאפקטים', items: [{ custom: 'punchLayers' }, { custom: 'fxTable' }] },
    { name: 'הרכבה', note: 'אילו שכבות מנגנות ועבור אילו עוצמות, כשהן מורכבות יחד. כל שכבה עצמה מוגדרת בשורה שלה למעלה.',
      items: [{ fx: 'punch', keys: ['flash', 'flashFrom', 'flashTo', 'rise', 'riseFrom', 'riseTo', 'ring', 'tier'] }, { fx: 'fight', keys: ['accents'] }] },
    { name: 'Punch v2', note: 'המכה החדשה (מעבדה בלבד, עדיין לא במשחק): הבזק קצר ועמום שנשאר על כל הפס פחות מ-100 מ״ש, טבעת לבנה שעולה דרך הריקוד, בעיטה לריקוד ובלי ירידה. המתג הראשון מחזיר את המראה הקודם בדיוק. את הסוגים (חלשה, בינונית, חזקה, על הביט, קומבו) מפעילים בכפתורי המכה למעלה.',
      items: [{ fx: 'punch', groups: V2_GROUPS }] },
  ],
  dance: [
    { name: 'סגנון הריקוד', items: [{ fx: 'fight', groups: [G_DANCE], skip: ['showPunch', 'accents'] }, { fx: 'dance' }] },
    { name: 'גדילה לפס מלא', items: [{ fx: 'fight', groups: [G_FULL] }, { fx: 'fullstrip', skipGroups: [G_FOLLOW], heading: true, detailed: true }] },
    { name: 'עמעום בזמן מכה', items: [{ fx: 'punch', groups: [G_DUCK] }] },
  ],
  fight: [],
};
export const FILES_OF = { punch: ['flash', 'rise', 'ring', 'fight', 'punch'], dance: ['fight', 'dance', 'fullstrip', 'punch'], fight: [] };

/** The defs an item selects from a file's param list. */
export const itemDefs = (item, params) => params.filter((d) => !d.table && (!item.keys || item.keys.includes(d.key)) && (!item.groups || item.groups.includes(d.group)) && !(item.skip || []).includes(d.key) && !(item.skipGroups || []).includes(d.group));
