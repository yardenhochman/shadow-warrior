// Hebrew names and one-line explanations for the lab UI (Yarden 6.12: "it's unclear what the numbers mean").
// Everything here was read from the code it describes, not guessed: beatlayer.js (the dance), brain-rs/led/src/layers/fight_fx.rs
// (flash, rise, timing segment, explosion), scoring.js (punch power, festivity), meter.rs (full strip), presets/*.rs (scenes).

/** beat_dance modes (js/beatlayer.js BEAT_VARIANTS, config.js beat_dance). `short` goes next to the value, `help` is the explanation. */
export const BEAT_MODES = [
  { name: 'כבוי', help: 'אין ריקוד ביט. (בפרוטו של המעבדה בלבד: שום דבר לא מצויר.)' },
  { name: 'גל', help: 'הגל הרגיל (אפשרות A בכרטיס 930): האורות התחתונים פועמים בכל ביט, עמודות פנימיות וחיצוניות לסירוגין, פס קצר עולה מהרצפה.' },
  { name: 'גל חזק', help: 'ברירת המחדל במשחק (Yarden 5.12: "אהבתי הכי את 2"): אותו גל, בהיר וגבוה יותר.' },
  { name: 'גל עדין', help: 'אותו גל, עמום ונמוך יותר.' },
  { name: 'הבזק', help: 'הבזק מהיר של כל הפס בכל ביט (~70 ms), חזק יותר בביט הראשון בתיבה. בלי גל ובלי פסים עולים.' },
  { name: 'מיקס', help: 'הגל מתחת, ומעליו נשימה רכה של כל הפס עם הביט (אף פעם לא חשוך בין ביטים). "מיקס" ו"רכות" קובעים את האיזון.' },
  { name: 'חלק', help: 'האורות התחתונים תמיד דולקים ותופחים ברכות עם כל ביט; הצבע גולש בין שני גוונים של הסצנה כל תיבה. אין דלוק/כבוי.' },
];

/** What the engine's tunables (the A side) mean, shown read-only on the punch stages. `fmt` formats the value. */
const pct = (v) => `${Math.round(v * 100)}%`;
export const CFG_INFO = {
  beat_dance: { he: 'סגנון ריקוד הביט', help: 'איזה ריקוד ביט צד A מצייר (המספר והשם כמו בלשונית "ריקוד").', fmt: (v) => `${v} · ${BEAT_MODES[v]?.name ?? '?'}` },
  beat_flash_mix: { he: 'מיקס: גל מול נשימה', help: 'רק במצב 5 (מיקס): 0 = גל בלבד, 0.5 = שניהם, 1 = נשימה בלבד.', fmt: (v) => String(v) },
  beat_smooth: { he: 'רכות', help: 'מצבים 5 ו-6: 0 = נשימות עמוקות שנופלות בתוך ביט, 1 = רדודות ואיטיות.', fmt: (v) => String(v) },
  drum_hits: { he: 'אורות עם התופים', help: 'מה הריקוד עושה עם הקיק והסנר: 0 כבוי, 1 הכול יחד, 2 כל עמודה כלי אחר, 3 ריקוד עמודות.', fmt: (v) => `${v} · ${['כבוי', 'הכול יחד', 'כלים', 'ריקוד עמודות'][v] ?? '?'}` },
  hat_sparkle: { he: 'נצנוץ הי-האט', help: 'כמה נצנוץ הי-האט על העמודות הדולקות בריקוד העמודות (תופים = 3).', fmt: (v) => String(v) },
  strong_punch_power: { he: 'מכה חזקה מעוצמה', help: 'מעוצמה זו ומעלה המכה "חזקה": צבע חזק, הבזק כמעט לבן, הדהודים וניצוצות.', fmt: (v) => String(v) },
  festive_from_power: { he: 'מכה חגיגית מעוצמה', help: 'בין ערך זה ל"מכה חזקה" המכה נעשית חגיגית בהדרגה (הדהוד ראשון, ניצוצות, צבע שנע לחזק).', fmt: (v) => String(v) },
  timing_fall_sec: { he: 'זמן נפילת פס התזמון', help: 'כמה שניות לוקח לפס הכחלחל לרדת מהראש ל-LED 0 אחרי מכה.', fmt: (v) => `${v} ש׳` },
  out_release_ms: { he: 'שחרור פלט הפס', help: 'ב-FIGHT האור על הפס יורד בהדרגה (לא נחתך) ב-ms האלה; לא מעמעם ולא מאחר עלייה.', fmt: (v) => `${v} ms` },
  out_floor: { he: 'רצפת עמעום בפלט', help: 'אור חלש מאוד נשאר דלוק לפחות בערך הזה (0–255); 0 = כבוי.', fmt: (v) => String(v) },
  fullstrip_sec: { he: 'שניות עד פס מלא', help: 'כמה שניות של מכות (פעם בשנייה, עוצמה 30+) עד שהריקוד ממלא את כל הפס.', fmt: (v) => `${v} ש׳` },
  fullstrip_drain_sec: { he: 'שניות להתרוקנות הפס המלא', help: 'כמה שניות אחרי המכה האחרונה עד שהפס חוזר לחלק התחתון.', fmt: (v) => `${v} ש׳` },
  fullstrip_min_lit: { he: 'בהירות בין ביטים בפס מלא', help: 'בפס מלא: כמה אור נשאר בין ביטים (0 = חשוך בין ביטים, 1 = בלי פעימה).', fmt: pct },
};
/** Which engine tunables each punch stage's A side reads. */
export const CFG_BY_STAGE = {
  fight: ['beat_dance', 'beat_flash_mix', 'beat_smooth', 'drum_hits', 'hat_sparkle', 'out_release_ms'],
  punch: ['beat_dance', 'drum_hits', 'strong_punch_power', 'festive_from_power', 'timing_fall_sec', 'out_release_ms'],
  rise: ['strong_punch_power', 'festive_from_power', 'timing_fall_sec', 'out_release_ms'],
  fullstrip: ['fullstrip_sec', 'fullstrip_drain_sec', 'fullstrip_min_lit', 'beat_dance', 'drum_hits'],
  ko: ['strong_punch_power', 'out_release_ms'],
};

/** Scenes: what each one holds (presets/*.rs: palettes, accents, effect tables; fight_fx.rs: the colours every scene shares). */
const hx = (n) => `#${n.toString(16).padStart(6, '0')}`;
export const SHARED_COLOURS = [
  { c: '#ffebc7', name: 'הבזק מכה', help: 'צבע ההבזק של כל הפס ברגע המכה (flash_color 1, .92, .78). אותו דבר בכל הסצנות.' },
  { c: '#ff26d9', name: 'צבע מכה חזקה', help: 'צבע העלייה, ההדהודים והניצוצות של מכה חזקה (strong_color 1, .15, .85). בהבזק עצמו הוא מוסט 85% ללבן.' },
  { c: '#8cd9ff', name: 'פס תזמון', help: 'הפס הכחלחל שיורד מהראש אחרי מכה (segment_color); מכה שנוחתת כשהוא בתחתית מקבלת בונוס.' },
  { c: '#73ff8c', name: 'סימן תזמון', help: 'הניצנוץ הירוק בתחתית כשהתזמון פוגע (cue_color).' },
];
export const SCENE_INFO = {
  inferno: {
    he: 'לבה, גחלים וחום שעולים מהרצפה.',
    palette: [hx(0x000000), hx(0x2a0000), hx(0x7a0500), hx(0xd42000), hx(0xff6a00), hx(0xffb020), hx(0xfff0b0)], paletteName: 'פלטת חום (heat)',
    accents: [6, 20, 34, 48, 352],
    effects: { jab: ['Ember גחלת', 'Cinder burst פרץ אפר'], hook: ['Flame lick לשון להבה', 'Heat ring טבעת חום'], heavy: ['ERUPTION התפרצות', 'MELTDOWN התמוטטות', 'FIRESTORM סופת אש'], shout: 'Steam ripple אדים' },
  },
  storm: {
    he: 'גשם וברקים: שמיים כהים שהולכים ונהיים פראיים ככל שמכים חזק.',
    palette: [hx(0x000000), hx(0x05060f), hx(0x0e1430), hx(0x1c2450), hx(0x34407a)], paletteName: 'ענני סערה (cloud)',
    accents: [48, 232, 262, 290, 40],
    effects: { jab: ['Raindrop streak טיפה', 'Static spark ניצוץ סטטי'], hook: ['Gust משב', 'Rumble רעם רחוק'], heavy: ['LIGHTNING ברק', 'THUNDERCLAP רעם', 'HAIL ברד'], shout: 'Wind call רוח' },
  },
  neon_dojo: {
    he: 'קווי ניאון דקים על שחור: קטעים רצים, חיתוכים, מסגרות.',
    palette: null, paletteName: null,
    accents: [300, 325, 275, 40, 350],
    effects: { jab: ['Neon blip', 'Dash up'], hook: ['Slash חיתוך', 'Bracket סוגריים'], heavy: ['KATANA', 'OVERDRIVE', 'NEON BURST'], shout: 'Sonic lines קווי קול' },
  },
  ice_ghost: {
    he: 'פלטה קרה: כפור שזוחל במעלה העמודות ופוצץ קרח.',
    palette: [hx(0x000006), hx(0x020a30), hx(0x0a2a80), hx(0x3a6ad0), hx(0x8ab4ff), hx(0xe8f0ff)], paletteName: 'כפור (frost)',
    accents: [212, 228, 252, 276, 296],
    effects: { jab: ['Ice chip שבב קרח', 'Snowflake twinkle פתית'], hook: ['Frost sweep', 'Cold ring'], heavy: ['AVALANCHE מפולת', 'GLACIER קרחון', 'SPECTRE רוח רפאים'], shout: 'Frost breath נשימת כפור' },
  },
  retro_arcade: {
    he: 'בלוקים עבים של 8 ביט (12 בעמודה), סריקות ומד כוח.',
    palette: null, paletteName: null,
    accents: [0, 52, 112, 232, 300],
    effects: { jab: ['Pixel פיקסל', 'Coin hop קפיצת מטבע'], hook: ['Block runner', 'Combo stack'], heavy: ['Colour flash הבזק צבעוני', 'PIXEL BLAST', 'FIREBALL'], shout: '8-bit ping' },
  },
  classic: {
    he: 'המראה הקלאסי בלי סצנה: גחלת כתומה, עלייה ענבר קבועה.',
    palette: null, paletteName: null,
    accents: [],
    effects: null,
  },
};
