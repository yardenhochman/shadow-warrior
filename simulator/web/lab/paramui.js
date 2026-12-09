// How each param of the lab is shown (Yarden 6.12: "hard to read the detail of every param ... group params ... a radio or another kind of input, not only sliders").
// Pure data + pure helpers, no DOM: paramctl.js draws it, test/param_ui_check.mjs checks it covers every param of every file.
//
// One entry per param key, per effect file, declared here (never guessed from labels): a string of space-separated tokens.
//   heading   W = מתי (when it enters: ranges, thresholds, switches)   L = מראה (size, brightness, shape, mode)
//             C = צבע (colours and where they come from)              T = תזמון (durations, speeds, curves)
//   type      sw   on / off switch (value 0 / 1)           seg  radio buttons with the mode names (2-4 modes)
//             sel  a select (5 or more modes)              step stepper - / n / +         col  a colour swatch that opens the palette
//             dual=<key>  ONE range control for this key and its partner key (the lower one is the one with the smaller default)
//             (none) slider with an editable number
//   unit      %  a 0..1 fraction shown 0..100%   s  שניות   ms  מ״ש   deg  °   x  ×   pow  עוצמה (0..100)   led  נורות   u:<text>  any other (_ = space)
//   extras    !  this is the card's on/off switch (shown in the card header)   hue  a hue-gradient track   curve  a unitless exponent
// A def's own `names` (fight.js, rise.js ...) are the mode names; for the others NAMES below holds them (value = min + index * step).
export const HEADINGS = { W: 'מתי', L: 'מראה', C: 'צבע', T: 'תזמון' };
export const HEADING_ORDER = ['W', 'L', 'C', 'T'];
export const UNITS = { s: 'שניות', ms: 'מ״ש', deg: '°', x: '×', pow: 'עוצמה', led: 'נורות', '%': '%' };

export const UI = {
  standby: {
    hue: 'C deg hue', period: 'T s', floor: 'L % dual=peak', peak: 'L % dual=floor', ease: 'T s', snap: 'L sw',
  },
  shout: {
    useScene: 'C sw', fillColor: 'C col',
    whiten: 'L %', whitenFrom: 'W % dual=whitenTo', whitenTo: 'W % dual=whitenFrom', whitenCurve: 'T curve', fullWhite: 'W sw', fullWhiteAt: 'W %',
    lo: 'L %', hi: 'L %', headWhite: 'L %',
    flickStyle: 'L seg', flickerAt: 'W % dual=flickerEnd', flickerEnd: 'W % dual=flickerAt', rampAt: 'W %',
    hzSlow: 'T u:פעמים/שנייה', hzMid: 'T u:פעמים/שנייה', hzFast: 'T u:פעמים/שנייה', depthSlow: 'L %', depthFast: 'L %', flickOffMs: 'T ms',
    flickTo: 'C seg', flickOver: 'L sw', flickColor: 'C col', flickCols: 'C seg', flickC1: 'C col', flickC2: 'C col', flickC3: 'C col',
    sparkOn: 'W seg', sparkSync: 'L sw', sparkColor: 'C col', sparkAt: 'W % dual=sparkEnd', sparkEnd: 'W % dual=sparkAt', sparkPeakAt: 'W %', sparkCurve: 'T curve',
    sparkRateMin: 'T dual=sparkRate u:ניצוצות/שנייה', sparkRate: 'T dual=sparkRateMin u:ניצוצות/שנייה', sparkLife: 'T s', sparkCrackle: 'T u:פעמים/שנייה',
    boltOn: 'W sw !', boltSync: 'L sw', boltColor: 'C col', boltAt: 'W % dual=boltEnd', boltEnd: 'W % dual=boltAt', boltPeakAt: 'W %', boltCurve: 'T curve',
    boltRateMin: 'T dual=boltRate u:ברקים/שנייה', boltRate: 'T dual=boltRateMin u:ברקים/שנייה', boltRandom: 'L %', boltSpeedVar: 'L %', boltSpeed: 'T u:נורות/שנייה', boltTail: 'L led',
    cycMode: 'L seg', cycCount: 'C seg', cycC1: 'C col', cycC2: 'C col', cycC3: 'C col', cycAt: 'W % dual=cycEnd', cycEnd: 'W % dual=cycAt', cycMix: 'C %',
    cycHzMin: 'T dual=cycHz u:מחזורים/שנייה', cycHz: 'T dual=cycHzMin u:מחזורים/שנייה', cycCurve: 'T curve', cycWave: 'L led', cycSlowAt: 'W %', cycSlowSec: 'T s',
    capOn: 'W sw !', capMaxLift: 'L %', capBaseLift: 'L %', capRiseMs: 'T ms', capFallMs: 'T ms', capCurve: 'T curve', capGap: 'L seg', capTrailBri: 'L %', capSnap: 'L sw',
    capAt: 'W % dual=capEnd', capEnd: 'W % dual=capAt',
    blast: 'W sw !', blinkN: 'L step u:הבהובים', blinkHz: 'T u:פעמים/שנייה', blinkOffMs: 'T ms', fireSec: 'T s', fireC1: 'C col', fireC2: 'C col',
    mushSec: 'T s', mushColor: 'C col', capLen: 'L led', stemBri: 'L %', fwSec: 'T s', fwBursts: 'L u:פיצוצים', fwParts: 'L step u:ניצוצות',
    fwSpeed: 'T u:נורות/שנייה', fwGravity: 'T u:כוח', fwC1: 'C col', fwC2: 'C col', fwC3: 'C col',
  },
  fight: {
    mode: 'L sel', mix: 'L %', smoothness: 'L %', drums: 'L seg', hatSparkle: 'L %', gain: 'L x', showPunch: 'W sw', accents: 'W sw',
    fullSec: 'T s', fullDrainSec: 'T s', fullMinLit: 'L %', fullPower: 'W pow', fullHoldSec: 'T s', maxExtra: 'W step u:אפקטים',
  },
  dance: { growth: 'L seg' },
  punch: {
    dance: 'W sw', flash: 'W sw', flashFrom: 'W pow dual=flashTo', flashTo: 'W pow dual=flashFrom', rise: 'W sw', ring: 'W sw', riseFrom: 'W pow dual=riseTo', riseTo: 'W pow dual=riseFrom', tier: 'W sw',
    duck: 'L %', duckPad: 'T s', duckRecover: 'T s', duckFrom: 'W pow dual=duckTo', duckTo: 'W pow dual=duckFrom',
    // Punch v2 (punchv2.js)
    v2: 'W sw !', v2Hold: 'T ms', v2Fade: 'T ms', v2Low: 'L', v2High: 'L', v2WeakLen: 'T u:%', v2Thick: 'L led', v2Level: 'L', v2Trail: 'L led',
    v2RingFade: 'T ms', v2Height: 'L x', v2KickSize: 'L', v2KickMs: 'T ms', v2FullFrom: 'W', v2FullDim: 'L', v2BeatMs: 'T ms', v2BeatWin: 'W ms', v2ComboN: 'W step u:מכות',
    v2ComboGap: 'W s', v2WaveMs: 'T ms', v2WaveWidth: 'L led', v2WaveLevel: 'L', v2DescCol: 'W sw', v2DescRing: 'W sw', v2DescTable: 'W sw', v2DescSeg: 'W sw',
    v2RingLo: 'L %', v2RingHi: 'L %', v2DanceHold: 'T s', v2DanceEase: 'T s', v2DanceGap: 'L %',
  },
  ring: {
    ringOn: 'W sw !', fromPower: 'W pow dual=toPower', toPower: 'W pow dual=fromPower', thick: 'L led', soft: 'L %', level: 'L %', trail: 'L led', trailLevel: 'L %',
    color: 'C col', tint: 'C %', height: 'L x', upMs: 'T ms', downMs: 'T ms', thickByPower: 'L x', brightByPower: 'L %',
  },
  rise: {
    colOn: 'W sw',
    riseOn: 'W sw !', look: 'L seg', level: 'L %', byPower: 'L %', flashMs: 'T ms', speed: 'T x', height: 'L x', startAt: 'L %', snap: 'L sw',
    fromPower: 'W pow dual=toPower', peakPower: 'L pow', toPower: 'W pow dual=fromPower',
    baseOwn: 'C sw', baseColor: 'C col', strongOn: 'W sw !', strongColor: 'C col', strongFrom: 'W pow dual=festiveFrom', festiveFrom: 'W pow dual=strongFrom', festiveExp: 'C curve',
    sparkOn: 'W sw !', sparkFrom: 'W pow', sparkCount: 'L step u:ניצוצות', sparkMin: 'L step u:ניצוצות', sparkSpread: 'L % u:%_מהפס', sparkLife: 'T s', sparkBorn: 'T s',
    sparkDrift: 'T % u:%_מהפס/שנייה', sparkGain: 'L x',
    segment: 'W sw !', segFrom: 'W pow dual=segTo', segTo: 'W pow dual=segFrom', segColor: 'C col', segLevel: 'L %', fall: 'T s', segLen: 'L led', targetOn: 'L sw', targetLevel: 'L %',
  },
  flash: {
    flashOn: 'W sw !', ms: 'T ms', flashColor: 'C col', amp: 'L %', fromPower: 'W pow dual=toPower', peakPower: 'L pow', toPower: 'W pow dual=fromPower',
    strongOn: 'W sw !', strongFrom: 'W pow dual=festiveFrom', strongColor: 'C col', strongWhite: 'L %',
    echoOn: 'W sw !', echoes: 'L step u:הדהודים', strongAmp: 'L %', echoDecay: 'L %', echoHold: 'L %', echoGap: 'T s', echoZone: 'L u:%_מהפס', echoFadeMs: 'T ms',
    festiveOn: 'W sw !', festiveFrom: 'W pow dual=strongFrom', festiveExp: 'C curve',
  },
  fullstrip: {
    fullSec: 'T s', fullDrainSec: 'T s', fullPower: 'W pow', fullHoldSec: 'T s', ease: 'L seg',
    hOn: 'W sw !', hFrom: 'W % dual=hTo', hTo: 'W % dual=hFrom', floorT: 'L %', reachT: 'L %', boostReachT: 'L %', liftKneeT: 'L %',
    pumpOn: 'W sw !', pumpFrom: 'W % dual=pumpTo', pumpTo: 'W % dual=pumpFrom', pumpT: 'L %', kickHT: 'L %', lift: 'L x',
    restOn: 'W sw !', restFrom: 'W % dual=restTo', restTo: 'W % dual=restFrom', minLit: 'L %', restMul: 'L %',
    colOn: 'W sw !', colFrom: 'W % dual=colTo', colTo: 'W % dual=colFrom', zoneTintT: 'C %', fbOwn: 'C sw', fbColor: 'C col',
    danceOn: 'W sw !', danceFrom: 'W % dual=danceTo', danceTo: 'W % dual=danceFrom', danceLoT: 'L %', danceHiT: 'L %', danceDimT: 'L %', danceBedT: 'L %',
    envOn: 'W sw !', envAttack: 'T s', envRelease: 'T s', envFullAt: 'W %', envMaxRise: 'T u:שינויי_רמה/שנייה',
  },
  cooldown: {
    light: 'L %', level: 'L %', hue: 'C deg hue', useOwn: 'C sw', ownColor: 'C col', edge: 'L led', drainFrom: 'W s dual=drainTo', drainTo: 'W s dual=drainFrom', ease: 'T s',
    emberLevel: 'L %', emberTilt: 'L %', emberHue: 'C deg hue', emberSat: 'L %', emberUseOwn: 'C sw', emberColor: 'C col',
  },
  ko: {   // not a tab any more (the knock-out is not a game element); kept so its stored params still describe themselves
    withPunch: 'W seg', gain: 'L x', sec: 'T s', bag: 'L %', waitRise: 'W seg', delay: 'T s', whiteOn: 'W sw !', ringOn: 'W sw !', glowOn: 'W sw !', whiteColor: 'C col', glowColor: 'C col',
    whiteFrom: 'W s dual=flashEnd', flashEnd: 'W s dual=whiteFrom', whiteCap: 'L x', ringFrom: 'W s dual=ringTo', ringTo: 'W s dual=ringFrom', speed: 'T u:אורכי_פס/שנייה', ringAmp: 'L %',
    ringWidthFrac: 'L %', ringWidthLeds: 'L led', ringFade: 'L sw', glowFrom: 'W s dual=glowTo', glowTo: 'W s dual=glowFrom', glowAmp: 'L %', glowTau: 'T s',
  },
};
/** The FIGHT effects table (keys x_<effect>_<field>): one spec per field. */
export const FX_FIELDS = { on: 'W sw !', pFrom: 'W pow dual=pTo', pTo: 'W pow dual=pFrom', fFrom: 'W % dual=fTo', fTo: 'W % dual=fFrom', every: 'W step u:מכות', gain: 'L x', colMode: 'C seg' };
for (let i = 1; i <= 5; i++) FX_FIELDS[`C${i}`] = 'C col';

/** Names for the choices whose def carries none (value = min + index * step). */
export const NAMES = {
  shout: {
    useScene: ['צבע משלי', 'צבע הסצנה'],
    flickStyle: ['כבוי', 'כל הקו', 'רק הנורה העליונה', 'ריצוד'],
    flickTo: ['כיבוי', 'צבע אחד', 'סבב צבעים', 'צבע אקראי'],
    flickCols: ['צבעי טאב המעבר', 'שלושה משלו'],
    sparkOn: ['כבוי', 'נקודות', 'קשתות'],
    sparkSync: ['כל עמוד בנפרד', 'זהה בכולם'],
    boltSync: ['כל עמוד בנפרד', 'אותו ברק בכולם'],
    cycMode: ['כבוי', 'כל הקו', 'גל עולה', 'קפיצה'],
    cycCount: ['2 צבעים', '3 צבעים'],
    capGap: ['חשוך', 'שובל'],
  },
  rise: { baseOwn: ['צבע הסצנה', 'צבע משלי'] },
  fullstrip: { fbOwn: ['צבע הסצנה', 'צבע משלי'], ease: ['ליניארי', 'smoothstep'] },
  cooldown: { useOwn: ['גוון', 'צבע משלי'], emberUseOwn: ['גוון', 'צבע משלי'] },
  ko: { withPunch: ['בלי', 'עם'], waitRise: ['מיד', 'לשיא העלייה'] },
};

const FX_KEY = /^x_([a-z]+)_([A-Za-z0-9]+)$/;
const parse = (spec, d, names) => {
  const t = spec.split(' '), o = { h: t[0], type: 'slider', unit: '', scale: 1, flags: [], names };
  for (const x of t.slice(1)) {
    if (x === 'sw' || x === 'seg' || x === 'sel' || x === 'step' || x === 'col') o.type = x;
    else if (x.startsWith('dual=')) { o.type = 'dual'; o.pair = x.slice(5); }
    else if (x === '!') o.on = true;
    else if (x === 'hue' || x === 'curve') o.flags.push(x);
    else if (x === '%') { o.scale = 100; o.unit = '%'; }
    else if (x.startsWith('u:')) o.unit = x.slice(2).replaceAll('_', ' ');
    else if (UNITS[x]) o.unit = UNITS[x];
    else throw new Error(`paramui: unknown token "${x}" in "${spec}"`);
  }
  if (o.type === 'seg' && o.names?.length > 4) o.type = 'sel';
  return o;
};
/** What a param looks like: { h (W/L/C/T), type, unit, scale, pair?, on?, flags, names? } or null when the file / key is not declared. `file` = the effect file the def lives in. */
export function uiOf(file, d) {
  let spec = UI[file]?.[d.key];
  const fx = FX_KEY.exec(d.key);
  if (!spec && file === 'fight' && fx) spec = FX_FIELDS[fx[2]];
  if (!spec) return null;
  const names = Array.isArray(d.names) ? d.names : d.names ? Object.values(d.names) : NAMES[file]?.[d.key];
  const o = parse(spec, d, names);
  if (o.pair && file === 'fight' && fx) o.pair = `x_${fx[1]}_${o.pair}`;
  return o;
}
/** The mode names of a choice param, or null. */
export const namesOf = (file, d) => (Array.isArray(d.names) ? d.names : NAMES[file]?.[d.key] ?? null);

// ---------------------------------------------------------------- value text
const dec = (step, scale) => { const s = Math.abs(step * scale); if (!(s > 0)) return 0; for (let n = 0; n < 4; n++) if (Math.abs(s * 10 ** n - Math.round(s * 10 ** n)) < 1e-6) return n; return 3; };
/** A stored value as the number the person sees (the % of a 0..1 fraction, ...), rounded to the param's step. */
export const toShown = (v, ui, d) => { const n = dec(d.step, ui.scale); return Number((v * ui.scale).toFixed(n)); };
/** The number the person typed (or dragged to) as the stored value: scaled back, clamped to the def's range, snapped to its step. */
export function fromShown(x, ui, d) {
  const n = typeof x === 'number' ? x : parseTyped(x); if (n == null || !Number.isFinite(n)) return null;
  let v = n / ui.scale;
  v = Math.min(d.max, Math.max(d.min, v));
  if (d.step > 0) v = d.min + Math.round((v - d.min) / d.step) * d.step;
  return Number(Math.min(d.max, Math.max(d.min, v)).toFixed(6));
}
/** What a person typed into a number box, as a number in the shown scale, or null when it is not a plain number (empty, 'abc', '-', '12abc', 'NaN' ...): such text must never commit (it used to become 0 and wipe a tuned value). A trailing % is allowed. */
export function parseTyped(text) {
  const m = /^\s*(-?(?:\d+(?:\.\d+)?|\.\d+))\s*%?\s*$/.exec(String(text ?? ''));
  return m ? Number(m[1]) : null;
}
export const showText = (v, ui, d) => `${toShown(v, ui, d)}${ui.unit ? (ui.unit === '%' || ui.unit === '°' || ui.unit === '×' ? ui.unit : ` ${ui.unit}`) : ''}`;
/** Is a stored value away from its default? (numbers by a tolerance, colours case-insensitively.) */
export const differs = (v, d) => (d.type === 'color' ? String(v).toLowerCase() !== String(d.def).toLowerCase() : Math.abs(Number(v) - Number(d.def)) > 1e-9);
/** "Hebrew name" and its explanatory parenthesis: 'סגנון (0 כבוי, 1 כל הקו)' -> ['סגנון', '0 כבוי, 1 כל הקו']; a trailing technical name (Latin) is returned as `tech`. */
export function splitLabel(label) {
  const m = /^(.*?)\s*\(([^()]*)\)\s*$/.exec(label || '');
  if (!m) return { name: label || '', note: '', tech: '' };
  return /^[\x00-\x7f]+$/.test(m[2]) ? { name: m[1], note: '', tech: m[2] } : { name: m[1], note: m[2], tech: '' };
}
