// The punch flash and its echoes (brain-rs fight_fx.rs, Yarden 6.12). Every punch starts with an IMPACT FLASH: the whole strip in one colour for
// led.punch_flash_ms and nothing else (it takes the frame over). A strong punch (power >= strong_punch_power) flashes near-white, then 2-3 decaying ECHO
// flashes follow; a medium punch (festive_from_power..strong) gets some echoes in a colour moving toward the strong one. The echoes are a light added to
// the frame in the lower echo_zone % of the strip, fading out over echo_fade_ms (with zone 100 and fade 0 they take the whole strip over like the impact).
// The game plays a strong punch's echoes through the gallery's "strong" accent, whose brightness is 0.6 + 0.4 k (not the impact's 0.85 + 0.15 k): both
// are params. The punch's rise, sparks and timing segment are the "עמוד עלייה" tab. Checked frame by frame against the wasm build by test/flash_check.mjs.
import { clamp, mix3, fill, riseColour } from '../fxlib.js';
const hexRgb = (h) => [1, 3, 5].map((i) => parseInt(String(h).slice(i, i + 2), 16) / 255 || 0);
const G_IMP = 'הבזק פגיעה', G_STR = 'הבזק מכה חזקה', G_ECHO = 'הדהודים (מכה חזקה)', G_FEST = 'הדהודים חגיגיים (מכה בינונית)';
const FLASH_HEX = '#ffebc7', STRONG_HEX = '#ff26d9';   // the game's exact [1, .92, .78] and [1, .15, .85]
const col = (hex, exact, hexDef) => (hex === hexDef ? exact : hexRgb(hex));

export const meta = { title: 'הבזק פגיעה והדהודים', strips: 1, seqSec: 0.8,
  note: 'כל מכה פותחת בהבזק פגיעה: כל הפס בצבע אחד ל-punch_flash_ms (130 מילי-שניות במשחק) ושום דבר אחר. מכה חזקה (עוצמה 75+) מבזיקה כמעט בלבן ואחריה 2-3 הדהודים דועכים; מכה בינונית (40-75) מקבלת כמה הדהודים בצבע שנע לחזק. העלייה והניצוצות הם בשורות העלייה בלשונית "מכה" (הבזק והדהודים הם שורות שם גם כן).',
  buttons: '"מכה" נותנת מכה אחת בעוצמה שבסליידר (חזקה מ-75, חגיגית מ-40). "זמן מאז המכה" עובר על ההבזק וההדהודים פריים אחרי פריים; ↺ מהתחלה חוזר לרגע המכה.',
  axis: { max: 100, ticks: [0, 25, 50, 75, 100], fmt: (v) => String(Math.round(v)), label: 'עוצמת המכה (power)', at: (s) => s.punches[s.punches.length - 1]?.power ?? s.drivePower, pointText: '100' },
  timeline: [
    { label: 'הבזק פגיעה', from: 'fromPower', to: 'toPower', peak: 'peakPower', on: 'flashOn', color: '#ffebc7' },
    { label: 'הבזק חזק (כמעט לבן)', from: 'strongFrom', on: 'strongOn', color: '#ff7aa0' },
    { label: 'הדהודי מכה חזקה', from: 'strongFrom', on: 'echoOn', color: '#ff26d9' },
    { label: 'הדהודים חגיגיים', from: 'festiveFrom', to: 'strongFrom', on: 'festiveOn', color: '#ff9a5a' },
  ] };
export const params = [
  { group: G_IMP, key: 'flashOn', label: 'פעיל (0 כבוי, 1 פעיל)', min: 0, max: 1, step: 1, def: 1 },
  { group: G_IMP, key: 'ms', label: 'אורך ההבזק במילי-שניות (punch_flash_ms)', min: 20, max: 300, step: 5, def: 130,
    help: 'כמה זמן כל הפס מראה צבע אחד ושום דבר אחר ברגע המכה. במשחק: 130 (טווח 20-300). העלייה מחכה לסוף ההבזק.' },
  { group: G_IMP, key: 'flashColor', type: 'color', label: 'צבע ההבזק (מכה רגילה)', def: '#ffffff', help: 'במשחק (מ-6.12): לבן. עד אז לבן חם: אדום מלא, ירוק 92%, כחול 78%. אפשר גם שחור.' },
  { group: G_IMP, key: 'amp', label: 'בהירות במכה חלשה (amp)', min: 0, max: 1, step: 0.01, def: 1,
    help: 'בהירות ההבזק בעוצמה הכי נמוכה; היא עולה ליניארית עד 1 בעוצמת השיא למטה. במשחק (מ-6.12): 1, כלומר לבן מלא בכל עוצמה (עד אז 0.85 + 0.15 × עוצמה/100).' },
  { group: G_IMP, key: 'fromPower', label: 'מופיע מעוצמה', min: 0, max: 100, step: 1, def: 0, help: 'מתחת לעוצמה הזאת אין הבזק. במשחק לכל מכה יש הבזק (0).' },
  { group: G_IMP, key: 'peakPower', label: 'בהירות מלאה בעוצמה', min: 1, max: 100, step: 1, def: 100, help: 'בעוצמה הזאת ומעלה ההבזק בבהירות 1. במשחק: 100.' },
  { group: G_IMP, key: 'toPower', label: 'נפסק מעוצמה (100 = בלי גבול)', min: 0, max: 100, step: 1, def: 100, help: 'מעל העוצמה הזאת אין הבזק. במשחק: אין גבול.' },
  { group: G_STR, key: 'strongOn', label: 'פעיל (0 כבוי, 1 פעיל)', min: 0, max: 1, step: 1, def: 1, help: 'כבוי = אין מכה חזקה בכלל: גם בלי הבזק לבן, בלי הדהודים ובלי הדהודים חגיגיים (כמו שהמשחק מכבה את רמת ה"חזק").' },
  { group: G_STR, key: 'strongFrom', label: 'מכה חזקה מעוצמה (strong_punch_power)', min: 1, max: 100, step: 1, def: 75,
    help: 'מהעוצמה הזאת מכה היא "חזקה". במשחק הערך נקרא מהמנוע (arena.strong_punch_power, 75), וצד A משתמש בו; כאן אפשר לנסות ערך אחר לצד B.' },
  { group: G_STR, key: 'strongColor', type: 'color', label: 'הצבע החזק (ציאן)', def: '#00e5ff', help: 'צבע המכה החזקה: ההדהודים בצבע הזה, וההבזק הוא הצבע הזה מוסט ללבן. במשחק (מ-6.12): ציאן #00e5ff (עד אז מג׳נטה [1, .15, .85]).' },
  { group: G_STR, key: 'strongWhite', label: 'כמה לבן בהבזק מכה חזקה (STRONG_IMPACT_WHITE)', min: 0, max: 1, step: 0.05, def: 1,
    help: '0 = הצבע החזק עצמו, 1 = לבן מלא. במשחק (מ-6.12): 1, לבן מלא (עד אז 0.85).' },
  { group: G_ECHO, key: 'echoOn', label: 'פעיל (0 כבוי, 1 פעיל)', min: 0, max: 1, step: 1, def: 1 },
  { group: G_ECHO, key: 'echoes', label: 'כמה הדהודים (strong_echoes)', min: 0, max: 6, step: 1, def: 3, help: 'מספר ההדהודים אחרי מכה חזקה. במשחק: 3 (tunable led.strong_echoes).' },
  { group: G_ECHO, key: 'strongAmp', label: 'בהירות ההדהוד הראשון בעוצמה נמוכה', min: 0, max: 1, step: 0.01, def: 0.6,
    help: 'בהירות הדהוד של מכה חזקה: 0.6 + 0.4 × עוצמה/100 (כמו האפקט "strong" בגלריה), לפני הדעיכה בין הדהוד להדהוד. הבזק הפגיעה עצמו משתמש ב"בהירות במכה חלשה" למעלה.' },
  { group: G_ECHO, key: 'echoDecay', label: 'דעיכה בין הדהודים (echo_decay)', min: 0.1, max: 1, step: 0.01, def: 0.62, help: 'כל הדהוד בהיר רק בחלק הזה מהקודם. במשחק (מ-6.12): 0.62 (עד אז 0.55).' },
  { group: G_ECHO, key: 'echoGap', label: 'שניות בין הדהודים (echo_gap)', min: 0.03, max: 0.4, step: 0.01, def: 0.2, help: 'הרווח בין תחילת הדהוד אחד לבא. במשחק (מ-6.12): 0.2 (עד אז 0.11).' },
  { group: G_ECHO, key: 'echoHold', label: 'אורך כל הדהוד: חלק מהבזק הפגיעה', min: 0.1, max: 1, step: 0.05, def: 0.5, help: 'כל הדהוד מחזיק חצי מאורך הבזק הפגיעה לפני הדעיכה. קבוע בקוד: 0.5.' },
  { group: G_ECHO, key: 'echoZone', label: 'כמה מהפס מכסים ההדהודים באחוזים (echo_zone)', min: 5, max: 100, step: 5, def: 100, help: 'מ-LED 0 ועד האחוז הזה מהפס. במשחק: 100. מתחת ל-100 ההדהודים הם אור שמתווסף לפריים ולא משתלט עליו.' },
  { group: G_ECHO, key: 'echoFadeMs', label: 'דעיכת הדהוד במילי-שניות (echo_fade_ms)', min: 0, max: 300, step: 10, def: 120, help: 'אחרי ההחזקה כל הדהוד דועך בזמן הזה. 0 עם אזור 100 = ההדהוד משתלט על כל הפס (הבלוקים הישנים). במשחק: 120.' },
  { group: G_FEST, key: 'festiveOn', label: 'פעיל (0 כבוי, 1 פעיל)', min: 0, max: 1, step: 1, def: 1 },
  { group: G_FEST, key: 'festiveFrom', label: 'מכה חגיגית מעוצמה (festive_from_power)', min: 0, max: 100, step: 1, def: 40,
    help: 'מכה בינונית מקבלת הדהודים בהדרגה בין העוצמה הזאת ל"מכה חזקה": ההדהוד הראשון מ-32% בדרך, השני מ-65%, וכולם ב-98%. במשחק: 40.' },
  { group: G_FEST, key: 'festiveExp', label: 'עקומת הצבע (festive_mix, חזקה)', min: 0.3, max: 4, step: 0.1, def: 4, help: 'הצבע של הדהוד חגיגי נע מצבע הסצנה לצבע החזק לפי החגיגיות בחזקה הזאת. במשחק (מ-6.12): 4 (עד אז 1.5).' },
];

const festiveOf = (p, power) => (power >= p.strongFrom ? 1 : power <= p.festiveFrom || p.festiveFrom >= p.strongFrom ? 0 : (power - p.festiveFrom) / (p.strongFrom - p.festiveFrom));
const festiveEchoes = (f, n) => Math.min(Math.floor(f * n + 0.05), n);

/** The punch's look: { strong, festive, k, amp, flashCol, echoes: [{ t0, amp, color, hold }] , hold } or null when no flash. */
export function look(inp, pu = inp.punches[inp.punches.length - 1]) {
  const p = inp.p; if (!pu) return null;
  const power = pu.power ?? pu.intensity;
  if (p.flashOn <= 0 || power < p.fromPower || power > p.toPower) return null;
  const k = clamp(pu.intensity / Math.max(1, p.peakPower), 0, 1), amp = p.amp + (1 - p.amp) * k;
  const strong = p.strongOn > 0 && power >= p.strongFrom, festive = p.strongOn > 0 && p.festiveOn > 0 && !strong ? festiveOf(p, power) : 0;
  const own = { base: riseColour(inp.scene), strong: col(p.strongColor, [1, 0.15, 0.85], STRONG_HEX) };
  const pal = own;
  const hold = p.ms / 1000, eh = p.echoHold * hold, echoes = [];
  const base = col(p.flashColor, [1, 0.92, 0.78], FLASH_HEX);
  const flashCol = strong ? mix3(pal.strong, [1, 1, 1], p.strongWhite) : base;
  const t0 = (e) => pu.t + 0.5 * hold + e * p.echoGap;
  if (p.echoOn > 0) {
    if (strong) for (let e = 1; e <= Math.min(p.echoes, 6); e++) echoes.push({ t0: t0(e), amp: (p.strongAmp + (1 - p.strongAmp) * k) * p.echoDecay ** e, color: pal.strong, hold: eh });
    else if (festive > 0) {
      const fc = mix3(pal.base, pal.strong, festive ** p.festiveExp);
      for (let e = 1; e <= festiveEchoes(festive, Math.min(p.echoes, 6)); e++) echoes.push({ t0: t0(e), amp: amp * p.echoDecay ** e, color: fc, hold: eh });
    }
  }
  return { strong, festive, k, amp, flashCol, echoes, hold, t0: pu.t };
}
const layer = (p) => p.echoZone < 99.9 || p.echoFadeMs > 0;   // echoes drawn over the frame, not taking it over

/** The colour the strip is taken over by now, or null (composite effects ask this): the impact flash, and the echoes when they are not a layer. */
export function colour(t, inp) {
  const p = inp.p, L = look(inp); if (!L) return null;
  const a = t - L.t0;
  if (a >= 0 && a <= L.hold) return L.flashCol.map((v) => Math.min(1, v * L.amp));
  if (!layer(p)) for (const f of L.echoes) { const b = t - f.t0; if (b >= 0 && b <= f.hold) return f.color.map((v) => Math.min(1, v * f.amp)); }
  return null;
}

/** Adds the echo layer (when it is one) to `out`. */
export function echoLayer(t, inp, out) {
  const p = inp.p, L = look(inp); if (!L || !layer(p)) return;
  const n = inp.n, zone = Math.max(1, Math.round(clamp(p.echoZone / 100, 0.05, 1) * n)), fade = p.echoFadeMs / 1000;
  for (const f of L.echoes) {
    const a = t - f.t0; if (a < 0) continue;
    const k = a <= f.hold ? 1 : fade > 0 ? Math.exp(-(a - f.hold) / fade) : 0;
    if (k < 0.01) continue;
    for (let i = 0; i < n; i++) { const edge = clamp((zone - i) / 3, 0, 1); if (edge > 0) for (let c = 0; c < 3; c++) out[i * 3 + c] += Math.min(1, f.color[c] * f.amp) * k * edge; }
  }
}

export function render(t, inp, out) { const c = colour(t, inp); if (c) fill(out, c); else echoLayer(t, inp, out); }
