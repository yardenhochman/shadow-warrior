// The punch effects gallery (Yarden 5.12): every punch effect the LED renderer has, each with a role.
// - base: the one effect every punch gets. Always a flash at the hit, then a rise from the bottom, then the fall; the variants
//   only change the rise's colour or style (brain-rs led `layers::fight_fx::BaseLook`). Exactly one base.
// - strong: an accent after a strong punch (power >= 75); with several, the fight rotates through them.
// - barfull: an accent when the FIGHT bar fills (all of them play).
// - off.
// Accents come after the base and never replace it (they wait for the top of the rise). Nothing in a role = no accent.
// The renderer side is `presets::accent` (ids and names from the wasm build: accent_ids / accent_info / base_looks).
// Pure model, no DOM: the roles live in the picks layer as prefs keys `fxBase` and `fxrole:<id>` (only those that differ from
// the defaults are saved). The defaults are today's fight: the comet base, the strong punch's echo and sparks, the explosion.

export const ROLE_NAMES = { base: 'Base (every punch)', strong: 'Strong accent', barfull: 'Bar-full accent', off: 'Off' };
export const ACCENT_ROLES = ['strong', 'barfull', 'off'];
export const DEFAULT_BASE = 'base';
export const DEFAULT_ROLES = { strong: 'strong', explosion: 'barfull' };
/** The test buttons' punch powers (the Arena's Jab / Hook / Heavy). */
export const TEST_POWERS = { weak: 25, medium: 55, strong: 90 };

export const GROUP_NAMES = {
  base: 'Base: every punch (flash, rise, fall)', stage: 'Fight accents', classic: 'Classic look', signature: 'Heavy signatures',
  neon_dojo: 'Neon dojo', storm: 'Storm', retro_arcade: 'Retro arcade', ice_ghost: 'Ice / ghost', inferno: 'Inferno',
};

const BASE_INFO = {
  base: ['Comet', 'Flash at the hit, then a bright head with a tail rises from the bottom and falls back, in the preset\'s colour. Today\'s look.'],
  base_fill: ['Filling column', 'Flash at the hit, then the whole column fills up to the head and drains back, in the preset\'s colour.'],
  base_white: ['White comet', 'Flash at the hit, then a hot-white comet rises and falls, whatever the preset.'],
  base_amber: ['Amber comet', 'Flash at the hit, then an amber comet (the classic colour) rises and falls, whatever the preset.'],
};

/** Short plain descriptions per accent id (the renderer's names stay the titles). */
const DESC = {
  strong: 'The rise turns magenta, the flash echoes 3 times and sparks scatter at the top. Today\'s strong punch.',
  explosion: 'White flash, a shockwave from the bag height and an orange afterglow. Today\'s full-bar moment.',
  pulse: 'A shockwave runs up and down from the bag; bigger and whiter for harder punches.',
  'sig:thunder': 'Blue-violet lightning strikes, column by column.',
  'sig:gold_rush': 'A gold spark fountain rises and falls back.',
  'sig:shatter': 'A crimson flash, then the columns break into falling shards.',
  'sig:strobe': 'Colour strobe pops, inner and outer columns alternating.',
  'sig:split': 'Acid-green fronts split up and down from the bag.',
  'sig:supernova': 'A short blackout, then a rainbow-fringed explosion.',
  'neon_dojo:neon_blip': 'A thin neon line blinks at the hit.',
  'neon_dojo:dash_up': 'A neon dash shoots up one column.',
  'neon_dojo:slash': 'A neon band sweeps across the columns.',
  'neon_dojo:bracket': 'Two neon lines open up and down from the hit.',
  'neon_dojo:katana': 'A pink blade cut splits the columns.',
  'neon_dojo:overdrive': 'A violet strobe of neon lines.',
  'neon_dojo:neon_burst': 'A magenta burst flies out from the hit.',
  'storm:raindrop_streak': 'A raindrop streaks down one column.',
  'storm:static_spark': 'A flickering static spark.',
  'storm:gust': 'A gust of light sweeps across the columns.',
  'storm:rumble': 'Two low thumps: inner columns, then outer.',
  'storm:lightning': 'A yellow lightning bolt down the columns.',
  'storm:thunderclap': 'A deep blue blast with a flash.',
  'storm:hail': 'Hailstones bounce up and rain down.',
  'retro_arcade:pixel': 'One 8-bit block blinks.',
  'retro_arcade:coin_hop': 'A yellow coin block hops up.',
  'retro_arcade:block_runner': 'A block runs across the columns.',
  'retro_arcade:combo_stack': 'Blocks stack up, inner then outer columns.',
  'retro_arcade:k_o_flash': 'A yellow 8-bit strobe.',
  'retro_arcade:pixel_blast': 'Red pixel blocks blast outwards.',
  'retro_arcade:fireball': 'An orange fireball flies up and bursts.',
  'ice_ghost:ice_chip': 'A small ice chip glints.',
  'ice_ghost:snowflake_twinkle': 'Three snowflake sparkles twinkle.',
  'ice_ghost:frost_sweep': 'Frost sweeps across the columns.',
  'ice_ghost:cold_ring': 'A cold ring opens from the hit.',
  'ice_ghost:avalanche': 'Ice cracks, then shards slide down.',
  'ice_ghost:glacier': 'Blue ice fronts grow up and down.',
  'ice_ghost:spectre': 'A violet ghost burst.',
  'inferno:ember': 'An ember jumps up.',
  'inferno:cinder_burst': 'Three cinders scatter.',
  'inferno:flame_lick': 'A flame licks across the columns.',
  'inferno:heat_ring': 'A ring of heat opens from the hit.',
  'inferno:eruption': 'Lava erupts from the floor.',
  'inferno:meltdown': 'The columns glow orange and melt down.',
  'inferno:firestorm': 'Red fire fronts split up and down.',
};

/**
 * The catalogue from the renderer's lists: [{ id, kind: 'base'|'accent', name, desc, group, tier }], base looks first.
 * `info(id)` is the wasm accent_info ("name|group|tier").
 */
export function catalogue(baseIds, accentIds, info) {
  const out = baseIds.map((id) => ({ id, kind: 'base', name: BASE_INFO[id]?.[0] || id, desc: BASE_INFO[id]?.[1] || '', group: 'base', tier: '' }));
  for (const id of accentIds) {
    const [name, group, tier] = String(info(id) || '').split('|');
    out.push({ id, kind: 'accent', name: name || id, desc: DESC[id] || '', group: group || 'stage', tier: tier || '' });
  }
  return out;
}

/** Pick prefs keys: `fxBase` and one `fxrole:<id>` per accent, with their defaults. */
export function rolePrefDefaults(accentIds) {
  const d = { fxBase: DEFAULT_BASE };
  for (const id of accentIds) d[`fxrole:${id}`] = DEFAULT_ROLES[id] || 'off';
  return d;
}

/**
 * The live role state: { base, roles: {accentId: role} }. Unknown ids and bad roles are dropped (a stale picks.json
 * or command cannot break the fight).
 */
export class PunchRoles {
  constructor(baseIds, accentIds) {
    this.baseIds = baseIds; this.accentIds = accentIds;
    this.base = DEFAULT_BASE;
    this.roles = {};
    for (const id of accentIds) this.roles[id] = DEFAULT_ROLES[id] || 'off';
    this.turn = 0; // the strong-accent rotation
  }

  /** Set one effect's role; returns false when the id or role is unknown. Off on the base looks goes back to the default base. */
  set(id, role) {
    if (this.baseIds.includes(id)) {
      if (role === 'base') { this.base = id; return true; }
      if (role === 'off') { if (this.base === id) this.base = DEFAULT_BASE; return true; }
      return false;
    }
    if (!this.accentIds.includes(id) || !ACCENT_ROLES.includes(role)) return false;
    this.roles[id] = role;
    return true;
  }

  roleOf(id) { return this.baseIds.includes(id) ? (this.base === id ? 'base' : 'off') : this.roles[id] || 'off'; }

  /** The accents in a role, catalogue order. */
  inRole(role) { return this.accentIds.filter((id) => this.roles[id] === role); }

  /** The strong accent for the next strong punch: rotates through the assigned ones (null = none assigned). */
  nextStrong() {
    const list = this.inRole('strong');
    if (!list.length) return null;
    return list[this.turn++ % list.length];
  }

  /** As pick prefs (every key, the picks layer keeps only the differences). */
  toPrefs() {
    const o = { fxBase: this.base };
    for (const id of this.accentIds) o[`fxrole:${id}`] = this.roles[id];
    return o;
  }

  /** From pick prefs (missing keys = defaults). */
  fromPrefs(p) {
    const d = rolePrefDefaults(this.accentIds);
    const base = p?.fxBase ?? d.fxBase;
    this.base = this.baseIds.includes(base) ? base : DEFAULT_BASE;
    for (const id of this.accentIds) {
      const r = p?.[`fxrole:${id}`] ?? d[`fxrole:${id}`];
      this.roles[id] = ACCENT_ROLES.includes(r) ? r : d[`fxrole:${id}`];
    }
  }

  /** For engine_state: { base, roles } with only the non-off accents (small). */
  status() {
    return { base: this.base, roles: Object.fromEntries(this.accentIds.filter((id) => this.roles[id] !== 'off').map((id) => [id, this.roles[id]])) };
  }
}
