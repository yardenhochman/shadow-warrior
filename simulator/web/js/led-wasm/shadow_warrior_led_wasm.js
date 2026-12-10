/**
 * The meter background eased for the real strip (`meter::BackgroundEnvelope`): the sim runs the brain's envelope on the
 * beat dance's light, column by column.
 */
export class BackgroundEnvelope {
    __destroy_into_raw() {
        const ptr = this.__wbg_ptr;
        this.__wbg_ptr = 0;
        BackgroundEnvelopeFinalization.unregister(this);
        return ptr;
    }
    free() {
        const ptr = this.__destroy_into_raw();
        wasm.__wbg_backgroundenvelope_free(ptr, 0);
    }
    /**
     * Column `column`: `after` (RGB 0..1 with the dance drawn) becomes `before` + the eased dance light.
     * @param {number} column
     * @param {Float32Array | number[]} before
     * @param {Float32Array} after
     * @param {number} dt
     * @param {number} level
     */
    apply(column, before, after, dt, level) {
        const val3 = +column;
        const val4 = +dt;
        const val5 = +level;
        let ptr0, len0, ptr1, len1;
        try {
            ptr0 = passArrayF32ToWasm0(before, wasm.__wbindgen_malloc);
            len0 = WASM_VECTOR_LEN;
            ptr1 = passArrayF32ToWasm0(after, wasm.__wbindgen_malloc);
            len1 = WASM_VECTOR_LEN;
        } catch (e) {
            if (ptr1) { wasm.__wbindgen_free(ptr1, len1 * 4, 4); }
            if (ptr0) { wasm.__wbindgen_free(ptr0, len0 * 4, 4); }
            throw e;
        }
        wasm.backgroundenvelope_apply(this.__wbg_ptr, val3, ptr0, len0, ptr1, len1, after, val4, val5);
    }
    constructor() {
        const ret = wasm.backgroundenvelope_new();
        this.__wbg_ptr = ret;
        BackgroundEnvelopeFinalization.register(this, this.__wbg_ptr, this);
        return this;
    }
    reset() {
        wasm.backgroundenvelope_reset(this.__wbg_ptr);
    }
}
if (Symbol.dispose) BackgroundEnvelope.prototype[Symbol.dispose] = BackgroundEnvelope.prototype.free;

/**
 * The COOLDOWN look (`led::cooldown`): the strip fades out in the colour of the preset the fight ran in.
 */
export class CooldownRenderer {
    __destroy_into_raw() {
        const ptr = this.__wbg_ptr;
        this.__wbg_ptr = 0;
        CooldownRendererFinalization.unregister(this);
        return ptr;
    }
    free() {
        const ptr = this.__destroy_into_raw();
        wasm.__wbg_cooldownrenderer_free(ptr, 0);
    }
    /**
     * `columns` strips of `leds` LEDs in the colour of `preset_name` (a fight preset or "classic").
     * @param {number} columns
     * @param {number} leds
     * @param {string} preset_name
     */
    constructor(columns, leds, preset_name) {
        const val2 = +columns;
        const val3 = +leds;
        const ptr0 = passStringToWasm0(preset_name, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.cooldownrenderer_new(val2, val3, ptr0, len0);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        this.__wbg_ptr = ret[0];
        CooldownRendererFinalization.register(this, this.__wbg_ptr, this);
        return this;
    }
    /**
     * Every column at `progress` 0..1 through the cooldown, `elapsed_sec` after it began, each `leds * 3` RGB bytes from LED 0.
     * @param {number} progress
     * @param {number} elapsed_sec
     * @returns {Uint8Array}
     */
    render(progress, elapsed_sec) {
        const ret = wasm.cooldownrenderer_render(this.__wbg_ptr, progress, elapsed_sec);
        var v1 = getArrayU8FromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
        return v1;
    }
    /**
     * `led.cooldown_light` 0..1: the yellow drain light's brightness; 0 = the ember fade in the preset's colour.
     * @param {number} light
     */
    set_light(light) {
        wasm.cooldownrenderer_set_light(this.__wbg_ptr, light);
    }
}
if (Symbol.dispose) CooldownRenderer.prototype[Symbol.dispose] = CooldownRenderer.prototype.free;

/**
 * One mode on every column, as the brain's realtime loop draws it.
 */
export class LedRenderer {
    static __wrap(ptr) {
        const obj = Object.create(LedRenderer.prototype);
        obj.__wbg_ptr = ptr;
        LedRendererFinalization.register(obj, obj.__wbg_ptr, obj);
        return obj;
    }
    __destroy_into_raw() {
        const ptr = this.__wbg_ptr;
        this.__wbg_ptr = 0;
        LedRendererFinalization.unregister(this);
        return ptr;
    }
    free() {
        const ptr = this.__destroy_into_raw();
        wasm.__wbg_ledrenderer_free(ptr, 0);
    }
    /**
     * An accent of the effect gallery (`presets::accent`): `id` from [`accent_ids`], `power` 0..100, `gain` 0..2. Right after a
     * punch it waits for the top of that punch's rise; alone it plays at once.
     * @param {string} id
     * @param {number} power
     * @param {number} gain
     */
    accent(id, power, gain) {
        const val2 = +power;
        const val3 = +gain;
        const ptr0 = passStringToWasm0(id, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.ledrenderer_accent(this.__wbg_ptr, ptr0, len0, val2, val3);
        if (ret[1]) {
            throw takeFromExternrefTable0(ret[0]);
        }
    }
    /**
     * An explosion: the fight starts, or the FIGHT bar filled. `strength` 0..2.
     * @param {number} strength
     */
    burst(strength) {
        wasm.ledrenderer_burst(this.__wbg_ptr, strength);
    }
    /**
     * @returns {number}
     */
    columns() {
        const ret = wasm.ledrenderer_columns(this.__wbg_ptr);
        return ret >>> 0;
    }
    /**
     * `EnergyChanged { energy, max_energy }`: the active bar (SHOUT bar in shout, FIGHT bar in fight).
     * @param {number} energy
     * @param {number} max_energy
     */
    energy(energy, max_energy) {
        wasm.ledrenderer_energy(this.__wbg_ptr, energy, max_energy);
    }
    /**
     * A punch flash holds on any column in the last `render`: the frame is one colour on every LED and the beat layer stays off it.
     * @returns {boolean}
     */
    flash_active() {
        const ret = wasm.ledrenderer_flash_active(this.__wbg_ptr);
        return ret !== 0;
    }
    /**
     * @returns {number}
     */
    leds() {
        const ret = wasm.ledrenderer_leds(this.__wbg_ptr);
        return ret >>> 0;
    }
    /**
     * How far the beat dance grows into the background, 0..1 (the level; 0 at max tier 0 or outside FIGHT).
     * @returns {number}
     */
    meter_background() {
        const ret = wasm.ledrenderer_meter_background(this.__wbg_ptr);
        return ret;
    }
    /**
     * The beat dance's fallback colour now (RGB 0..1) in the tier palette; empty at fire (the dance keeps its own).
     * @returns {Float32Array}
     */
    meter_beat_fallback() {
        const ret = wasm.ledrenderer_meter_beat_fallback(this.__wbg_ptr);
        var v1 = getArrayF32FromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 4, 4);
        return v1;
    }
    /**
     * The beat dance's minimum punch boost now (the brain's `BeatLayer::set_activity`).
     * @returns {number}
     */
    meter_beat_lift() {
        const ret = wasm.ledrenderer_meter_beat_lift(this.__wbg_ptr);
        return ret;
    }
    /**
     * The beat duck while a punch plays, given the plain one (0.1 .. 1): less deep while the meter is up.
     * @param {number} duck
     * @returns {number}
     */
    meter_duck(duck) {
        const ret = wasm.ledrenderer_meter_duck(this.__wbg_ptr, duck);
        return ret;
    }
    /**
     * The activity meter's fill level 0..1 (0 outside FIGHT).
     * @returns {number}
     */
    meter_level() {
        const ret = wasm.ledrenderer_meter_level(this.__wbg_ptr);
        return ret;
    }
    /**
     * The full strip's brightness between beats now (`led.fullstrip_min_lit` as the renderer clamped it; the argument of
     * [`meter_beat_targets`]).
     * @returns {number}
     */
    meter_min_lit() {
        const ret = wasm.ledrenderer_meter_min_lit(this.__wbg_ptr);
        return ret;
    }
    /**
     * Palette weights `[arcade, storm]` of the punch colours (the rest is fire, the scene's own).
     * @returns {Float32Array}
     */
    meter_palette() {
        const ret = wasm.ledrenderer_meter_palette(this.__wbg_ptr);
        var v1 = getArrayF32FromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 4, 4);
        return v1;
    }
    /**
     * The tier showing, 0..3 (capped at the max tier; 0 outside FIGHT).
     * @returns {number}
     */
    meter_tier() {
        const ret = wasm.ledrenderer_meter_tier(this.__wbg_ptr);
        return ret >>> 0;
    }
    /**
     * @returns {string}
     */
    mode() {
        let deferred1_0;
        let deferred1_1;
        try {
            const ret = wasm.ledrenderer_mode(this.__wbg_ptr);
            deferred1_0 = ret[0];
            deferred1_1 = ret[1];
            return getStringFromWasm0(ret[0], ret[1]);
        } finally {
            wasm.__wbindgen_free(deferred1_0, deferred1_1, 1);
        }
    }
    /**
     * `columns` strips of `leds` LEDs; `mode` is `shout` or `fight`; `preset` a preset name
     * (`neon_dojo`, `storm`, `retro_arcade`, `ice_ghost`, `inferno`) or "classic". The look
     * (shout meter colour and fight scale) is the brain's config default.
     * @param {number} columns
     * @param {number} leds
     * @param {string} mode_name
     * @param {string} preset_name
     */
    constructor(columns, leds, mode_name, preset_name) {
        const val3 = +columns;
        const val4 = +leds;
        let ptr0, len0, ptr1, len1;
        try {
            ptr0 = passStringToWasm0(mode_name, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            len0 = WASM_VECTOR_LEN;
            ptr1 = passStringToWasm0(preset_name, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            len1 = WASM_VECTOR_LEN;
        } catch (e) {
            if (ptr1) { wasm.__wbindgen_free(ptr1, len1 * 1, 1); }
            if (ptr0) { wasm.__wbindgen_free(ptr0, len0 * 1, 1); }
            throw e;
        }
        const ret = wasm.ledrenderer_new(val3, val4, ptr0, len0, ptr1, len1);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        this.__wbg_ptr = ret[0];
        LedRendererFinalization.register(this, this.__wbg_ptr, this);
        return this;
    }
    /**
     * The preset showing, "classic" for none.
     * @returns {string}
     */
    preset() {
        let deferred1_0;
        let deferred1_1;
        try {
            const ret = wasm.ledrenderer_preset(this.__wbg_ptr);
            deferred1_0 = ret[0];
            deferred1_1 = ret[1];
            return getStringFromWasm0(ret[0], ret[1]);
        } finally {
            wasm.__wbindgen_free(deferred1_0, deferred1_1, 1);
        }
    }
    /**
     * `PunchScored { intensity }` (0..100). Punch ids and the punch "rage" are derived from
     * these, as in the brain.
     * @param {number} intensity
     */
    punch(intensity) {
        wasm.ledrenderer_punch(this.__wbg_ptr, intensity);
    }
    /**
     * A scored punch below the strong tier with its festivity 0..1 (Yarden 5.12): from a medium punch its echoes, sparks and
     * rise colour ramp toward the strong punch's look (0 = the plain base, as `punch_scored` with `strong` false).
     * @param {number} intensity
     * @param {number} festive
     * @param {boolean} timed
     * @param {number} fall_sec
     */
    punch_festive(intensity, festive, timed, fall_sec) {
        wasm.ledrenderer_punch_festive(this.__wbg_ptr, intensity, festive, timed, fall_sec);
    }
    /**
     * `PunchScored { intensity, strong, timing > 1, fall_sec }`: a punch with the scoring's verdict (strong tier,
     * timing hit) and the fall time of the timing segment that follows it.
     * @param {number} intensity
     * @param {boolean} strong
     * @param {boolean} timed
     * @param {number} fall_sec
     */
    punch_scored(intensity, strong, timed, fall_sec) {
        wasm.ledrenderer_punch_scored(this.__wbg_ptr, intensity, strong, timed, fall_sec);
    }
    /**
     * Punch v2 on column `col`: `base` is the column as `render_base` gave it (RGB 0..1, LED 0 first), `frame` that with the beat dance
     * drawn over it; `frame` becomes the column to show. False (and `frame` untouched): v2 is off, `col` is not a column or the
     * buffers differ in length.
     * @param {number} col
     * @param {Float32Array | number[]} base
     * @param {Float32Array} frame
     * @returns {boolean}
     */
    punch_v2_compose(col, base, frame) {
        const val3 = +col;
        let ptr0, len0, ptr1, len1;
        try {
            ptr0 = passArrayF32ToWasm0(base, wasm.__wbindgen_malloc);
            len0 = WASM_VECTOR_LEN;
            ptr1 = passArrayF32ToWasm0(frame, wasm.__wbindgen_malloc);
            len1 = WASM_VECTOR_LEN;
        } catch (e) {
            if (ptr1) { wasm.__wbindgen_free(ptr1, len1 * 4, 4); }
            if (ptr0) { wasm.__wbindgen_free(ptr0, len0 * 4, 4); }
            throw e;
        }
        const ret = wasm.ledrenderer_punch_v2_compose(this.__wbg_ptr, val3, ptr0, len0, ptr1, len1, frame);
        return ret !== 0;
    }
    /**
     * Punch v2 (`led.punch_fx.v2`) is on: the host composes it with `punch_v2_compose`.
     * @returns {boolean}
     */
    punch_v2_on() {
        const ret = wasm.ledrenderer_punch_v2_on(this.__wbg_ptr);
        return ret !== 0;
    }
    /**
     * The next frame, `dt` seconds after the previous one: every column in order, each
     * `leds * 3` RGB bytes from the bottom LED up.
     *
     * With Punch v2 on (`led.punch_fx.v2`, on by default since 8.12) the punch (short flash, ring, combo wave) is composed over the strip here,
     * with no beat dance under it; a host that draws its own beat layer uses [`Self::render_base`], draws the dance over it and
     * calls [`Self::punch_v2_compose`] per column.
     * @param {number} dt
     * @returns {Uint8Array}
     */
    render(dt) {
        const ret = wasm.ledrenderer_render(this.__wbg_ptr, dt);
        var v1 = getArrayU8FromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
        return v1;
    }
    /**
     * Like `render`, but with Punch v2 on the strip WITHOUT the punch (flash, rings, wave) and the dance kick: draw the beat dance over
     * it, then call `punch_v2_compose` on each column. Without Punch v2 the same bytes as `render`.
     * @param {number} dt
     * @returns {Uint8Array}
     */
    render_base(dt) {
        const ret = wasm.ledrenderer_render_base(this.__wbg_ptr, dt);
        var v1 = getArrayU8FromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
        return v1;
    }
    /**
     * The effects table back to its defaults (the heat ring on for power 75+, the other rows off).
     */
    reset_fight_table() {
        wasm.ledrenderer_reset_fight_table(this.__wbg_ptr);
    }
    /**
     * The base punch's rise look (`base`, `base_fill`, `base_white`, `base_amber`); rebuilds the fight strips (an instant cut).
     * @param {string} id
     */
    set_base_look(id) {
        const ptr0 = passStringToWasm0(id, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.ledrenderer_set_base_look(this.__wbg_ptr, ptr0, len0);
        if (ret[1]) {
            throw takeFromExternrefTable0(ret[0]);
        }
    }
    /**
     * The distance in ms to the nearest beat of the song that is playing, for the next punch reported (Punch v2's "on the beat"; a
     * negative or non-finite value = no song). Call it right before `punch`, `punch_scored` or `punch_festive`; the punch uses it up.
     * @param {number} ms
     */
    set_beat_ms(ms) {
        wasm.ledrenderer_set_beat_ms(this.__wbg_ptr, ms);
    }
    /**
     * `led.echo_zone` / 100 and `led.echo_fade_ms` (defaults 1 and 120): the strong punch's echoes cover `zone` (0.05..1) of the
     * strip from LED 0 and fade out over `fade_ms` after their hold (0 = cut). 1 and 0 = the old whole-strip blocks. A change
     * rebuilds the fight strips.
     * @param {number} zone
     * @param {number} fade_ms
     */
    set_echo_style(zone, fade_ms) {
        wasm.ledrenderer_set_echo_style(this.__wbg_ptr, zone, fade_ms);
    }
    /**
     * `led.punch_flash_ms` (20..300, default 130: the impact flash of every punch). `led.strong_echoes` (0..6, default 3) and `led.timing_fall_from_led0` (default false: the segment starts at the top, LED n-1,
     * and falls to LED 0, the bottom the SHOUT bar fills from). A change rebuilds the fight strips (an instant cut).
     * @param {number} echoes
     * @param {boolean} fall_from_led0
     * @param {number} flash_ms
     */
    set_fight_fx(echoes, fall_from_led0, flash_ms) {
        wasm.ledrenderer_set_fight_fx(this.__wbg_ptr, echoes, fall_from_led0, flash_ms);
    }
    /**
     * `led.fight_shout_red` (0..1, brain default 1; Yarden 10.12): FIGHT's red shout bar from the floor, as high as the shout is loud,
     * under the punch's flash and ring; 0 = the faint cyan voice meter as before. A change rebuilds the fight strips (an instant cut).
     * @param {number} v
     */
    set_fight_shout_red(v) {
        wasm.ledrenderer_set_fight_shout_red(this.__wbg_ptr, v);
    }
    /**
     * `led.fight_fx`: one key of the FIGHT effects table (`maxExtra`, `x_<effect>_<field>`). False = unknown key or not finite.
     * @param {string} key
     * @param {number} value
     * @returns {boolean}
     */
    set_fight_table(key, value) {
        const val2 = +value;
        const ptr0 = passStringToWasm0(key, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.ledrenderer_set_fight_table(this.__wbg_ptr, ptr0, len0, val2);
        return ret !== 0;
    }
    /**
     * How strongly each FIGHT stage effect shows, 0 = off .. 2 (Controls sliders): punch flash, strong-punch
     * colour and echo, timing segment, explosions, the preset's FIGHT ambient look (brightness; 0 = dark between punches).
     * @param {number} flash
     * @param {number} strong
     * @param {number} timing
     * @param {number} burst
     * @param {number} ambient
     */
    set_fx_levels(flash, strong, timing, burst, ambient) {
        wasm.ledrenderer_set_fx_levels(this.__wbg_ptr, flash, strong, timing, burst, ambient);
    }
    /**
     * `led.heavy_signatures` (brain config, off by default): heavy punches draw one of the six
     * heavy signatures. A change rebuilds the fight strips (an instant cut).
     * @param {boolean} on
     */
    set_heavy_signatures(on) {
        wasm.ledrenderer_set_heavy_signatures(this.__wbg_ptr, on);
    }
    /**
     * FIGHT activity meter tunables (`led.meter_max_tier` 0..3, `led.meter_fill_sec`, `led.meter_drain_sec`, and the full
     * strip's `led.fullstrip_sec`, `led.fullstrip_drain_sec`, `led.fullstrip_min_lit`); the level is kept.
     * @param {number} max_tier
     * @param {number} fill_sec
     * @param {number} drain_sec
     * @param {number} full_sec
     * @param {number} full_drain_sec
     * @param {number} full_min_lit
     */
    set_meter(max_tier, fill_sec, drain_sec, full_sec, full_drain_sec, full_min_lit) {
        wasm.ledrenderer_set_meter(this.__wbg_ptr, max_tier, fill_sec, drain_sec, full_sec, full_drain_sec, full_min_lit);
    }
    /**
     * Cut to another preset (or "classic") on the next frame, as the brain does.
     * @param {string} preset_name
     */
    set_preset(preset_name) {
        const ptr0 = passStringToWasm0(preset_name, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.ledrenderer_set_preset(this.__wbg_ptr, ptr0, len0);
        if (ret[1]) {
            throw takeFromExternrefTable0(ret[0]);
        }
    }
    /**
     * `led.punch_fx`: one punch look knob (`amp0`, `strong_amp`, `strong_white`, `festive_exp`, `echo_gap`, `echo_decay`,
     * `rise_strong`, `rise_look`, `rise_level`, `rise_by_power`, `rise_start_at`, `rise_snap`; the open choices for 7.12: `rise_shape`,
     * `ring_*`, `flash_guard`, `flash_guard_amp`, `flash_guard_per_sec`; Punch v2: `v2` and the 25 `v2_*` knobs of
     * `punch_v2::V2_KEYS`). False = unknown key or not finite.
     * A change rebuilds the fight strips (an instant cut).
     * @param {string} key
     * @param {number} value
     * @returns {boolean}
     */
    set_punch_param(key, value) {
        const val2 = +value;
        const ptr0 = passStringToWasm0(key, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.ledrenderer_set_punch_param(this.__wbg_ptr, ptr0, len0, val2);
        return ret !== 0;
    }
    /**
     * `led.shout_flicker` (0..1, 1), `led.shout_flicker_dir` (-1..1, 1 = slows as the bar fills) and `led.shout_electric`
     * (0..1, 1): the SHOUT build-up. A change rebuilds the shout strips (an instant cut).
     * @param {number} flicker
     * @param {number} flicker_dir
     * @param {number} electric
     */
    set_shout_elec(flicker, flicker_dir, electric) {
        wasm.ledrenderer_set_shout_elec(this.__wbg_ptr, flicker, flicker_dir, electric);
    }
    /**
     * `led.shout_fill_hue` (degrees 0..360, negative = a new hue per WARMING session), the session `seed` (the sim advances it by
     * 3 per session so two sessions never repeat a hue), `led.shout_white_point` (0.65: the fill whitens from this bar level,
     * 1 = never) and `led.shout_white_exp` (1). A change rebuilds the shout strips (an instant cut).
     * @param {number} hue
     * @param {number} seed
     * @param {number} white_point
     * @param {number} white_exp
     */
    set_shout_fill(hue, seed, white_point, white_exp) {
        wasm.ledrenderer_set_shout_fill(this.__wbg_ptr, hue, seed, white_point, white_exp);
    }
    /**
     * `led.shout_alive` / `led.shout_sparks` / `led.shout_charge` (0..1, brain defaults 1, 1, 1): the alive fill, the sparks
     * and crackle, the charge-up near the top. A change rebuilds the shout strips (an instant cut).
     * @param {number} alive
     * @param {number} sparks
     * @param {number} charge
     */
    set_shout_fx(alive, sparks, charge) {
        wasm.ledrenderer_set_shout_fx(this.__wbg_ptr, alive, sparks, charge);
    }
    /**
     * `led.shout_fill_boost` / `led.shout_low_flame` (0..2, brain defaults 1 and 1): the SHOUT points-bar
     * emphasis and the low flame. A change rebuilds the shout strips (an instant cut).
     * @param {number} fill_boost
     * @param {number} low_flame
     */
    set_shout_look(fill_boost, low_flame) {
        wasm.ledrenderer_set_shout_look(this.__wbg_ptr, fill_boost, low_flame);
    }
    /**
     * `led.shout_meter_shout_scale` (0..1, brain default 0.4): the voice meter's strength over
     * the points bar in SHOUT. A change rebuilds the shout strips (an instant cut).
     * @param {number} scale
     */
    set_shout_meter_shout_scale(scale) {
        wasm.ledrenderer_set_shout_meter_shout_scale(this.__wbg_ptr, scale);
    }
    /**
     * The scoring numbers behind the shout multiplier: `arena.shout_strong_ref_db` / `_full_db` / `_max_mult`.
     * @param {number} ref_db
     * @param {number} full_db
     * @param {number} max_mult
     */
    set_shout_scoring(ref_db, full_db, max_mult) {
        wasm.ledrenderer_set_shout_scoring(this.__wbg_ptr, ref_db, full_db, max_mult);
    }
    /**
     * The beat under Punch v2's dance level this frame (9.12 fourth round): seconds since the track's last beat and that beat's length (beatlayer.js
     * `beatPhase`; NaN = no beat: no swing). Call every FIGHT frame before `punch_v2_compose`, which then cuts the dance at [`Self::v2_dance_cap`].
     * @param {number} since
     * @param {number} period
     */
    set_v2_beat(since, period) {
        wasm.ledrenderer_set_v2_beat(this.__wbg_ptr, since, period);
    }
    /**
     * `ShoutDetected { intensity }`.
     * @param {number} intensity
     */
    shout(intensity) {
        wasm.ledrenderer_shout(this.__wbg_ptr, intensity);
    }
    /**
     * Seconds into the SHOUT end sequence on column `c`; negative while it does not play.
     * @param {number} c
     * @returns {number}
     */
    shout_end_age(c) {
        const ret = wasm.ledrenderer_shout_end_age(this.__wbg_ptr, c);
        return ret;
    }
    /**
     * The hue the SHOUT fill is drawn in (degrees), or -1 outside SHOUT.
     * @returns {number}
     */
    shout_fill_hue() {
        const ret = wasm.ledrenderer_shout_fill_hue(this.__wbg_ptr);
        return ret;
    }
    /**
     * Back to Yarden's tuned defaults.
     */
    shout_fx_reset() {
        wasm.ledrenderer_shout_fx_reset(this.__wbg_ptr);
    }
    /**
     * `led.shout_fx`: one SHOUT lab param by its lab key (`simulator/web/lab/effects/shout.js`), `value` a number or a
     * `#rrggbb` colour as text. False for an unknown key or a bad value (nothing changes). Applies from the next frame.
     * @param {string} key
     * @param {string} value
     * @returns {boolean}
     */
    shout_fx_set(key, value) {
        let ptr0, len0, ptr1, len1;
        try {
            ptr0 = passStringToWasm0(key, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            len0 = WASM_VECTOR_LEN;
            ptr1 = passStringToWasm0(value, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            len1 = WASM_VECTOR_LEN;
        } catch (e) {
            if (ptr1) { wasm.__wbindgen_free(ptr1, len1 * 1, 1); }
            if (ptr0) { wasm.__wbindgen_free(ptr0, len0 * 1, 1); }
            throw e;
        }
        const ret = wasm.ledrenderer_shout_fx_set(this.__wbg_ptr, ptr0, len0, ptr1, len1);
        return ret !== 0;
    }
    /**
     * `ShoutLevel { level, db_above_floor }` (level 0..1, ~30 Hz while audio flows); the dB gives the scoring's shout
     * multiplier that lifts the SHOUT look's white head.
     * @param {number} level
     * @param {number} db_above_floor
     */
    shout_level(level, db_above_floor) {
        wasm.ledrenderer_shout_level(this.__wbg_ptr, level, db_above_floor);
    }
    /**
     * Punch v2's dance level now (`led::punch_v2::DanceLevel`, Yarden 9.12 third round: the dance lives under the height the last rings reached):
     * `[level, weight, lift]` (the height as a share of the strip, how far the beat style moves toward [`Self::v2_dance_targets`], the dance's
     * minimum punch boost); empty with Punch v2 off or outside FIGHT (the host then uses the activity meter, `meter_*`, as before).
     * @returns {Float32Array}
     */
    v2_dance() {
        const ret = wasm.ledrenderer_v2_dance(this.__wbg_ptr);
        var v1 = getArrayF32FromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 4, 4);
        return v1;
    }
    /**
     * The height (share of the strip) above which `punch_v2_compose` cuts the dance this frame: the level less the beat's drop, 1 = no cut
     * (no hold, Punch v2 off or not FIGHT).
     * @returns {number}
     */
    v2_dance_cap() {
        const ret = wasm.ledrenderer_v2_dance_cap(this.__wbg_ptr);
        return ret;
    }
    /**
     * The beat style fields Punch v2's dance level moves and their targets now, as `name=value` (`meter::dance_targets`); empty with
     * Punch v2 off or outside FIGHT.
     * @returns {string[]}
     */
    v2_dance_targets() {
        const ret = wasm.ledrenderer_v2_dance_targets(this.__wbg_ptr);
        var v1 = getArrayJsValueFromWasm0(ret[0], ret[1]);
        wasm.__wbindgen_free(ret[0], ret[1] * 4, 4);
        return v1;
    }
    /**
     * Like `new`; `lab_look` false = SHOUT draws the older preset look (`led.shout_lab_look` false).
     * @param {number} columns
     * @param {number} leds
     * @param {string} mode_name
     * @param {string} preset_name
     * @param {boolean} lab_look
     * @returns {LedRenderer}
     */
    static with_look(columns, leds, mode_name, preset_name, lab_look) {
        const val3 = +columns;
        const val4 = +leds;
        const val5 = +lab_look;
        let ptr0, len0, ptr1, len1;
        try {
            ptr0 = passStringToWasm0(mode_name, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            len0 = WASM_VECTOR_LEN;
            ptr1 = passStringToWasm0(preset_name, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            len1 = WASM_VECTOR_LEN;
        } catch (e) {
            if (ptr1) { wasm.__wbindgen_free(ptr1, len1 * 1, 1); }
            if (ptr0) { wasm.__wbindgen_free(ptr0, len0 * 1, 1); }
            throw e;
        }
        const ret = wasm.ledrenderer_with_look(val3, val4, ptr0, len0, ptr1, len1, val5);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return LedRenderer.__wrap(ret[0]);
    }
}
if (Symbol.dispose) LedRenderer.prototype[Symbol.dispose] = LedRenderer.prototype.free;

/**
 * A preset moment (`presets::moments`): the preset's idle look, its fight start ("open") or its
 * victory finale on `columns` strips of `leds` LEDs. Opt-in in the sim ("Preset moments"); the brain's
 * SHOUT / FIGHT frames do not use it.
 */
export class MomentRenderer {
    __destroy_into_raw() {
        const ptr = this.__wbg_ptr;
        this.__wbg_ptr = 0;
        MomentRendererFinalization.unregister(this);
        return ptr;
    }
    free() {
        const ptr = this.__destroy_into_raw();
        wasm.__wbg_momentrenderer_free(ptr, 0);
    }
    /**
     * Seconds since the moment started.
     * @returns {number}
     */
    age() {
        const ret = wasm.momentrenderer_age(this.__wbg_ptr);
        return ret;
    }
    /**
     * The open / victory has played to its end (never for idle).
     * @returns {boolean}
     */
    done() {
        const ret = wasm.momentrenderer_done(this.__wbg_ptr);
        return ret !== 0;
    }
    /**
     * @returns {string}
     */
    moment() {
        let deferred1_0;
        let deferred1_1;
        try {
            const ret = wasm.momentrenderer_moment(this.__wbg_ptr);
            deferred1_0 = ret[0];
            deferred1_1 = ret[1];
            return getStringFromWasm0(ret[0], ret[1]);
        } finally {
            wasm.__wbindgen_free(deferred1_0, deferred1_1, 1);
        }
    }
    /**
     * `preset` a preset name, `moment` `idle`, `open` or `victory`.
     * @param {number} columns
     * @param {number} leds
     * @param {string} preset_name
     * @param {string} moment_name
     */
    constructor(columns, leds, preset_name, moment_name) {
        const val3 = +columns;
        const val4 = +leds;
        let ptr0, len0, ptr1, len1;
        try {
            ptr0 = passStringToWasm0(preset_name, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            len0 = WASM_VECTOR_LEN;
            ptr1 = passStringToWasm0(moment_name, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            len1 = WASM_VECTOR_LEN;
        } catch (e) {
            if (ptr1) { wasm.__wbindgen_free(ptr1, len1 * 1, 1); }
            if (ptr0) { wasm.__wbindgen_free(ptr0, len0 * 1, 1); }
            throw e;
        }
        const ret = wasm.momentrenderer_new(val3, val4, ptr0, len0, ptr1, len1);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        this.__wbg_ptr = ret[0];
        MomentRendererFinalization.register(this, this.__wbg_ptr, this);
        return this;
    }
    /**
     * @returns {string}
     */
    preset() {
        let deferred1_0;
        let deferred1_1;
        try {
            const ret = wasm.momentrenderer_preset(this.__wbg_ptr);
            deferred1_0 = ret[0];
            deferred1_1 = ret[1];
            return getStringFromWasm0(ret[0], ret[1]);
        } finally {
            wasm.__wbindgen_free(deferred1_0, deferred1_1, 1);
        }
    }
    /**
     * The next frame, `dt` s after the previous one: every column in order, `leds * 3` RGB bytes each.
     * @param {number} dt
     * @returns {Uint8Array}
     */
    render(dt) {
        const ret = wasm.momentrenderer_render(this.__wbg_ptr, dt);
        var v1 = getArrayU8FromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
        return v1;
    }
}
if (Symbol.dispose) MomentRenderer.prototype[Symbol.dispose] = MomentRenderer.prototype.free;

/**
 * Output smoothing of the final strip frame (`shadow_warrior_led::smooth`, `led.out_release_ms`; js/live.js): instant attack,
 * exponential release of `release_ms` per LED, and a dim-floor snap `floor` (0..255, 0 = off; the sim's `out_floor`).
 */
export class OutputSmoother {
    __destroy_into_raw() {
        const ptr = this.__wbg_ptr;
        this.__wbg_ptr = 0;
        OutputSmootherFinalization.unregister(this);
        return ptr;
    }
    free() {
        const ptr = this.__destroy_into_raw();
        wasm.__wbg_outputsmoother_free(ptr, 0);
    }
    /**
     * Smooth one RGB frame in place (`dt` seconds since the previous one) and return it.
     * @param {Uint8Array | number[]} frame
     * @param {number} dt
     * @returns {Uint8Array}
     */
    apply(frame, dt) {
        const val2 = +dt;
        const ptr0 = passArray8ToWasm0(frame, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.outputsmoother_apply(this.__wbg_ptr, ptr0, len0, val2);
        var v3 = getArrayU8FromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
        return v3;
    }
    /**
     * @param {number} release_ms
     * @param {number} floor
     */
    constructor(release_ms, floor) {
        const ret = wasm.outputsmoother_new(release_ms, floor);
        this.__wbg_ptr = ret;
        OutputSmootherFinalization.register(this, this.__wbg_ptr, this);
        return this;
    }
    /**
     * @param {number} release_ms
     * @param {number} floor
     */
    set(release_ms, floor) {
        wasm.outputsmoother_set(this.__wbg_ptr, release_ms, floor);
    }
}
if (Symbol.dispose) OutputSmoother.prototype[Symbol.dispose] = OutputSmoother.prototype.free;

/**
 * The brain's preset rules (`PresetPicker`): a random enabled preset when a mode starts and
 * when the fight bar fills, never the one that ran last in that mode.
 */
export class PresetPicker {
    __destroy_into_raw() {
        const ptr = this.__wbg_ptr;
        this.__wbg_ptr = 0;
        PresetPickerFinalization.unregister(this);
        return ptr;
    }
    free() {
        const ptr = this.__destroy_into_raw();
        wasm.__wbg_presetpicker_free(ptr, 0);
    }
    /**
     * A mode starts, or the fight bar filled: the next preset.
     * @param {string} mode_name
     * @returns {string}
     */
    change(mode_name) {
        let deferred3_0;
        let deferred3_1;
        try {
            const ptr0 = passStringToWasm0(mode_name, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            const len0 = WASM_VECTOR_LEN;
            const ret = wasm.presetpicker_change(this.__wbg_ptr, ptr0, len0);
            var ptr2 = ret[0];
            var len2 = ret[1];
            if (ret[3]) {
                ptr2 = 0; len2 = 0;
                throw takeFromExternrefTable0(ret[2]);
            }
            deferred3_0 = ptr2;
            deferred3_1 = len2;
            return getStringFromWasm0(ptr2, len2);
        } finally {
            wasm.__wbindgen_free(deferred3_0, deferred3_1, 1);
        }
    }
    /**
     * The preset of `mode` now ("classic" for none).
     * @param {string} mode_name
     * @returns {string}
     */
    current(mode_name) {
        let deferred3_0;
        let deferred3_1;
        try {
            const ptr0 = passStringToWasm0(mode_name, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            const len0 = WASM_VECTOR_LEN;
            const ret = wasm.presetpicker_current(this.__wbg_ptr, ptr0, len0);
            var ptr2 = ret[0];
            var len2 = ret[1];
            if (ret[3]) {
                ptr2 = 0; len2 = 0;
                throw takeFromExternrefTable0(ret[2]);
            }
            deferred3_0 = ptr2;
            deferred3_1 = len2;
            return getStringFromWasm0(ptr2, len2);
        } finally {
            wasm.__wbindgen_free(deferred3_0, deferred3_1, 1);
        }
    }
    /**
     * A mode starts: FIGHT starts in the activity meter's fire base (inferno) when it is enabled, SHOUT picks at random.
     * @param {string} mode_name
     * @returns {string}
     */
    enter(mode_name) {
        let deferred3_0;
        let deferred3_1;
        try {
            const ptr0 = passStringToWasm0(mode_name, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            const len0 = WASM_VECTOR_LEN;
            const ret = wasm.presetpicker_enter(this.__wbg_ptr, ptr0, len0);
            var ptr2 = ret[0];
            var len2 = ret[1];
            if (ret[3]) {
                ptr2 = 0; len2 = 0;
                throw takeFromExternrefTable0(ret[2]);
            }
            deferred3_0 = ptr2;
            deferred3_1 = len2;
            return getStringFromWasm0(ptr2, len2);
        } finally {
            wasm.__wbindgen_free(deferred3_0, deferred3_1, 1);
        }
    }
    /**
     * Show `preset` in `mode` now (the dashboard's force).
     * @param {string} mode_name
     * @param {string} preset_name
     */
    force(mode_name, preset_name) {
        let ptr0, len0, ptr1, len1;
        try {
            ptr0 = passStringToWasm0(mode_name, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            len0 = WASM_VECTOR_LEN;
            ptr1 = passStringToWasm0(preset_name, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            len1 = WASM_VECTOR_LEN;
        } catch (e) {
            if (ptr1) { wasm.__wbindgen_free(ptr1, len1 * 1, 1); }
            if (ptr0) { wasm.__wbindgen_free(ptr0, len0 * 1, 1); }
            throw e;
        }
        const ret = wasm.presetpicker_force(this.__wbg_ptr, ptr0, len0, ptr1, len1);
        if (ret[1]) {
            throw takeFromExternrefTable0(ret[0]);
        }
    }
    /**
     * Enabled presets per mode (names; an empty list = the classic look), random `seed`.
     * @param {string[]} shout
     * @param {string[]} fight
     * @param {number} seed
     */
    constructor(shout, fight, seed) {
        const val3 = +seed;
        let ptr0, len0, ptr1, len1;
        try {
            ptr0 = passArrayJsValueToWasm0(shout, wasm.__wbindgen_malloc);
            len0 = WASM_VECTOR_LEN;
            ptr1 = passArrayJsValueToWasm0(fight, wasm.__wbindgen_malloc);
            len1 = WASM_VECTOR_LEN;
        } catch (e) {
            if (ptr1) { wasm.__externref_drop_slice(ptr1, len1); wasm.__wbindgen_free(ptr1, len1 * 4, 4); }
            if (ptr0) { wasm.__externref_drop_slice(ptr0, len0); wasm.__wbindgen_free(ptr0, len0 * 4, 4); }
            throw e;
        }
        const ret = wasm.presetpicker_new(ptr0, len0, ptr1, len1, val3);
        this.__wbg_ptr = ret;
        PresetPickerFinalization.register(this, this.__wbg_ptr, this);
        return this;
    }
}
if (Symbol.dispose) PresetPicker.prototype[Symbol.dispose] = PresetPicker.prototype.free;

/**
 * The STANDBY breath (`led::standby`): every column breathes in one colour between a floor and a peak.
 */
export class StandbyRenderer {
    __destroy_into_raw() {
        const ptr = this.__wbg_ptr;
        this.__wbg_ptr = 0;
        StandbyRendererFinalization.unregister(this);
        return ptr;
    }
    free() {
        const ptr = this.__destroy_into_raw();
        wasm.__wbg_standbyrenderer_free(ptr, 0);
    }
    /**
     * The ease-in actually used (the brain's clamp), for the caller's whole-breath wrap.
     * @returns {number}
     */
    ease() {
        const ret = wasm.standbyrenderer_ease(this.__wbg_ptr);
        return ret;
    }
    /**
     * `columns` strips of `leds` LEDs, the default look (Yarden's 6.12 values: green, 4 s, 0.45..1, 4.2 s ease-in, no snap).
     * @param {number} columns
     * @param {number} leds
     */
    constructor(columns, leds) {
        const ret = wasm.standbyrenderer_new(columns, leds);
        this.__wbg_ptr = ret;
        StandbyRendererFinalization.register(this, this.__wbg_ptr, this);
        return this;
    }
    /**
     * Every column `elapsed_sec` after STANDBY began, each `leds * 3` RGB bytes from LED 0.
     * @param {number} elapsed_sec
     * @returns {Uint8Array}
     */
    render(elapsed_sec) {
        const ret = wasm.standbyrenderer_render(this.__wbg_ptr, elapsed_sec);
        var v1 = getArrayU8FromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
        return v1;
    }
    /**
     * `led.standby_ease_sec`: seconds from dark up to the floor when STANDBY begins.
     * @param {number} ease_sec
     */
    set_ease(ease_sec) {
        wasm.standbyrenderer_set_ease(this.__wbg_ptr, ease_sec);
    }
    /**
     * `led.standby_snap`: move the colour to whole duty levels of the strip pipeline (the bridge's `brightness`, `gamma` and
     * WLED `bus_bri`, from its status) so every LED shows one level through the dither. `bus_bri` 0 = no snap.
     * @param {number} brightness
     * @param {number} gamma
     * @param {number} bus_bri
     */
    set_snap(brightness, gamma, bus_bri) {
        wasm.standbyrenderer_set_snap(this.__wbg_ptr, brightness, gamma, bus_bri);
    }
    /**
     * `led.standby_hue`, `led.standby_period_sec`, `led.standby_floor`, `led.standby_peak`.
     * @param {number} hue
     * @param {number} period_sec
     * @param {number} floor
     * @param {number} peak
     */
    set_style(hue, period_sec, floor, peak) {
        wasm.standbyrenderer_set_style(this.__wbg_ptr, hue, period_sec, floor, peak);
    }
}
if (Symbol.dispose) StandbyRenderer.prototype[Symbol.dispose] = StandbyRenderer.prototype.free;

/**
 * Every accent id of the effect gallery, in catalogue order (`strong`, `explosion`, `pulse`, `sig:*`, `<preset>:*`).
 * @returns {string[]}
 */
export function accent_ids() {
    const ret = wasm.accent_ids();
    var v1 = getArrayJsValueFromWasm0(ret[0], ret[1]);
    wasm.__wbindgen_free(ret[0], ret[1] * 4, 4);
    return v1;
}

/**
 * An accent's display name, group (`stage`, `classic`, `signature`, a preset) and tier (`jab`, `hook`, `heavy` or ""), joined by '|'.
 * @param {string} id
 * @returns {string}
 */
export function accent_info(id) {
    let deferred2_0;
    let deferred2_1;
    try {
        const ptr0 = passStringToWasm0(id, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.accent_info(ptr0, len0);
        deferred2_0 = ret[0];
        deferred2_1 = ret[1];
        return getStringFromWasm0(ret[0], ret[1]);
    } finally {
        wasm.__wbindgen_free(deferred2_0, deferred2_1, 1);
    }
}

/**
 * The base looks' ids (`base` first: the default).
 * @returns {string[]}
 */
export function base_looks() {
    const ret = wasm.base_looks();
    var v1 = getArrayJsValueFromWasm0(ret[0], ret[1]);
    wasm.__wbindgen_free(ret[0], ret[1] * 4, 4);
    return v1;
}

/**
 * The beat style fields the activity meter moves and their targets at a full strip (`meter::beat_targets(min_lit)`), as
 * `name=value` strings (beatlayer.js names); the sim moves `s[name]` toward value by the background level (`meter::beat_field`).
 * @param {number} min_lit
 * @returns {string[]}
 */
export function meter_beat_targets(min_lit) {
    const ret = wasm.meter_beat_targets(min_lit);
    var v1 = getArrayJsValueFromWasm0(ret[0], ret[1]);
    wasm.__wbindgen_free(ret[0], ret[1] * 4, 4);
    return v1;
}

/**
 * Length in seconds of a preset's `moment` (0 for idle, which runs until replaced; -1 if unknown).
 * @param {string} preset_name
 * @param {string} moment_name
 * @returns {number}
 */
export function moment_duration(preset_name, moment_name) {
    let ptr0, len0, ptr1, len1;
    try {
        ptr0 = passStringToWasm0(preset_name, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        len0 = WASM_VECTOR_LEN;
        ptr1 = passStringToWasm0(moment_name, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        len1 = WASM_VECTOR_LEN;
    } catch (e) {
        if (ptr1) { wasm.__wbindgen_free(ptr1, len1 * 1, 1); }
        if (ptr0) { wasm.__wbindgen_free(ptr0, len0 * 1, 1); }
        throw e;
    }
    const ret = wasm.moment_duration(ptr0, len0, ptr1, len1);
    return ret;
}

/**
 * Display name of a preset's `moment` ("Lava lamp"); "" if unknown.
 * @param {string} preset_name
 * @param {string} moment_name
 * @returns {string}
 */
export function moment_name(preset_name, moment_name) {
    let deferred3_0;
    let deferred3_1;
    try {
        let ptr0, len0, ptr1, len1;
        try {
            ptr0 = passStringToWasm0(preset_name, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            len0 = WASM_VECTOR_LEN;
            ptr1 = passStringToWasm0(moment_name, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            len1 = WASM_VECTOR_LEN;
        } catch (e) {
            if (ptr1) { wasm.__wbindgen_free(ptr1, len1 * 1, 1); }
            if (ptr0) { wasm.__wbindgen_free(ptr0, len0 * 1, 1); }
            throw e;
        }
        const ret = wasm.moment_name(ptr0, len0, ptr1, len1);
        deferred3_0 = ret[0];
        deferred3_1 = ret[1];
        return getStringFromWasm0(ret[0], ret[1]);
    } finally {
        wasm.__wbindgen_free(deferred3_0, deferred3_1, 1);
    }
}

/**
 * Display label of a preset name ("Neon dojo"); the name itself if unknown.
 * @param {string} preset_name
 * @returns {string}
 */
export function preset_label(preset_name) {
    let deferred2_0;
    let deferred2_1;
    try {
        const ptr0 = passStringToWasm0(preset_name, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.preset_label(ptr0, len0);
        deferred2_0 = ret[0];
        deferred2_1 = ret[1];
        return getStringFromWasm0(ret[0], ret[1]);
    } finally {
        wasm.__wbindgen_free(deferred2_0, deferred2_1, 1);
    }
}

/**
 * Every preset name, in registry order (the brain's default enabled list).
 * @returns {string[]}
 */
export function preset_names() {
    const ret = wasm.preset_names();
    var v1 = getArrayJsValueFromWasm0(ret[0], ret[1]);
    wasm.__wbindgen_free(ret[0], ret[1] * 4, 4);
    return v1;
}

/**
 * Seconds from a full SHOUT bar to FIGHT (the brain's `LedConfig::shout_end_sec`): the lab look's end sequence with
 * `keys[i] = values[i]` over the defaults (keys that do not apply are skipped), 0 with the older look.
 * @param {string[]} keys
 * @param {string[]} values
 * @param {boolean} lab_look
 * @returns {number}
 */
export function shout_end_sec(keys, values, lab_look) {
    const val3 = +lab_look;
    let ptr0, len0, ptr1, len1;
    try {
        ptr0 = passArrayJsValueToWasm0(keys, wasm.__wbindgen_malloc);
        len0 = WASM_VECTOR_LEN;
        ptr1 = passArrayJsValueToWasm0(values, wasm.__wbindgen_malloc);
        len1 = WASM_VECTOR_LEN;
    } catch (e) {
        if (ptr1) { wasm.__externref_drop_slice(ptr1, len1); wasm.__wbindgen_free(ptr1, len1 * 4, 4); }
        if (ptr0) { wasm.__externref_drop_slice(ptr0, len0); wasm.__wbindgen_free(ptr0, len0 * 4, 4); }
        throw e;
    }
    const ret = wasm.shout_end_sec(ptr0, len0, ptr1, len1, val3);
    return ret;
}

/**
 * Seconds from the start of the end sequence to its fireball's first frame (after the blackouts), for the same params as
 * [`shout_end_sec`]; negative with the older look or without an end sequence (`blast` 0).
 * @param {string[]} keys
 * @param {string[]} values
 * @param {boolean} lab_look
 * @returns {number}
 */
export function shout_fire_sec(keys, values, lab_look) {
    const val3 = +lab_look;
    let ptr0, len0, ptr1, len1;
    try {
        ptr0 = passArrayJsValueToWasm0(keys, wasm.__wbindgen_malloc);
        len0 = WASM_VECTOR_LEN;
        ptr1 = passArrayJsValueToWasm0(values, wasm.__wbindgen_malloc);
        len1 = WASM_VECTOR_LEN;
    } catch (e) {
        if (ptr1) { wasm.__externref_drop_slice(ptr1, len1); wasm.__wbindgen_free(ptr1, len1 * 4, 4); }
        if (ptr0) { wasm.__externref_drop_slice(ptr0, len0); wasm.__wbindgen_free(ptr0, len0 * 4, 4); }
        throw e;
    }
    const ret = wasm.shout_fire_sec(ptr0, len0, ptr1, len1, val3);
    return ret;
}

/**
 * The SHOUT lab look's params as `key=value` (Yarden's tuned defaults; colours `#rrggbb`), in the lab's order.
 * @returns {string[]}
 */
export function shout_fx_defaults() {
    const ret = wasm.shout_fx_defaults();
    var v1 = getArrayJsValueFromWasm0(ret[0], ret[1]);
    wasm.__wbindgen_free(ret[0], ret[1] * 4, 4);
    return v1;
}
function __wbg_get_imports() {
    const import0 = {
        __proto__: null,
        __wbg_Error_208446807d0d1e30: function(arg0, arg1) {
            const ret = Error(getStringFromWasm0(arg0, arg1));
            return ret;
        },
        __wbg___wbindgen_copy_to_typed_array_680b191e71920dc1: function(arg0, arg1, arg2) {
            new Uint8Array(arg2.buffer, arg2.byteOffset, arg2.byteLength).set(getArrayU8FromWasm0(arg0, arg1));
        },
        __wbg___wbindgen_string_get_7ce8eee7fd327545: function(arg0, arg1) {
            const obj = arg1;
            const ret = typeof(obj) === 'string' ? obj : undefined;
            var ptr1 = isLikeNone(ret) ? 0 : passStringToWasm0(ret, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            var len1 = WASM_VECTOR_LEN;
            getDataViewMemory0().setInt32((arg0 >>> 0) + 4 * 1, len1, true);
            getDataViewMemory0().setInt32((arg0 >>> 0) + 4 * 0, ptr1, true);
        },
        __wbg___wbindgen_throw_4c88d8bf264fd984: function(arg0, arg1) {
            throw new Error(getStringFromWasm0(arg0, arg1));
        },
        __wbindgen_generic_0000000000000001: function(arg0, arg1) {
            // Cast intrinsic for `Ref(String) -> Externref`.
            const ret = getStringFromWasm0(arg0, arg1);
            return ret;
        },
        __wbindgen_init_externref_table: function() {
            const table = wasm.__wbindgen_externrefs;
            table.set(0, undefined);
            table.set(1024, undefined);
            table.set(1025, null);
            table.set(1026, true);
            table.set(1027, false);
        },
    };
    return {
        __proto__: null,
        "./shadow_warrior_led_wasm_bg.js": import0,
    };
}

const BackgroundEnvelopeFinalization = (typeof FinalizationRegistry === 'undefined')
    ? { register: () => {}, unregister: () => {} }
    : new FinalizationRegistry(ptr => wasm.__wbg_backgroundenvelope_free(ptr, 1));
const CooldownRendererFinalization = (typeof FinalizationRegistry === 'undefined')
    ? { register: () => {}, unregister: () => {} }
    : new FinalizationRegistry(ptr => wasm.__wbg_cooldownrenderer_free(ptr, 1));
const LedRendererFinalization = (typeof FinalizationRegistry === 'undefined')
    ? { register: () => {}, unregister: () => {} }
    : new FinalizationRegistry(ptr => wasm.__wbg_ledrenderer_free(ptr, 1));
const MomentRendererFinalization = (typeof FinalizationRegistry === 'undefined')
    ? { register: () => {}, unregister: () => {} }
    : new FinalizationRegistry(ptr => wasm.__wbg_momentrenderer_free(ptr, 1));
const OutputSmootherFinalization = (typeof FinalizationRegistry === 'undefined')
    ? { register: () => {}, unregister: () => {} }
    : new FinalizationRegistry(ptr => wasm.__wbg_outputsmoother_free(ptr, 1));
const PresetPickerFinalization = (typeof FinalizationRegistry === 'undefined')
    ? { register: () => {}, unregister: () => {} }
    : new FinalizationRegistry(ptr => wasm.__wbg_presetpicker_free(ptr, 1));
const StandbyRendererFinalization = (typeof FinalizationRegistry === 'undefined')
    ? { register: () => {}, unregister: () => {} }
    : new FinalizationRegistry(ptr => wasm.__wbg_standbyrenderer_free(ptr, 1));

function addToExternrefTable0(obj) {
    const idx = wasm.__externref_table_alloc();
    wasm.__wbindgen_externrefs.set(idx, obj);
    return idx;
}

function getArrayF32FromWasm0(ptr, len) {
    ptr = ptr >>> 0;
    return getFloat32ArrayMemory0().subarray(ptr / 4, ptr / 4 + len);
}

function getArrayJsValueFromWasm0(ptr, len) {
    ptr = ptr >>> 0;
    const mem = getDataViewMemory0();
    const result = [];
    for (let i = ptr; i < ptr + 4 * len; i += 4) {
        result.push(wasm.__wbindgen_externrefs.get(mem.getUint32(i, true)));
    }
    wasm.__externref_drop_slice(ptr, len);
    return result;
}

function getArrayU8FromWasm0(ptr, len) {
    ptr = ptr >>> 0;
    return getUint8ArrayMemory0().subarray(ptr / 1, ptr / 1 + len);
}

let cachedDataViewMemory0 = null;
function getDataViewMemory0() {
    if (cachedDataViewMemory0 === null || cachedDataViewMemory0.buffer.detached === true || (cachedDataViewMemory0.buffer.detached === undefined && cachedDataViewMemory0.buffer !== wasm.memory.buffer)) {
        cachedDataViewMemory0 = new DataView(wasm.memory.buffer);
    }
    return cachedDataViewMemory0;
}

let cachedFloat32ArrayMemory0 = null;
function getFloat32ArrayMemory0() {
    if (cachedFloat32ArrayMemory0 === null || cachedFloat32ArrayMemory0.byteLength === 0) {
        cachedFloat32ArrayMemory0 = new Float32Array(wasm.memory.buffer);
    }
    return cachedFloat32ArrayMemory0;
}

function getStringFromWasm0(ptr, len) {
    ptr = ptr >>> 0;
    return decodeText(getUint8ArrayMemory0().subarray(ptr, ptr + len));
}

let cachedUint8ArrayMemory0 = null;
function getUint8ArrayMemory0() {
    if (cachedUint8ArrayMemory0 === null || cachedUint8ArrayMemory0.byteLength === 0) {
        cachedUint8ArrayMemory0 = new Uint8Array(wasm.memory.buffer);
    }
    return cachedUint8ArrayMemory0;
}

function isLikeNone(x) {
    return x === undefined || x === null;
}

function passArray8ToWasm0(arg, malloc) {
    const ptr = malloc(arg.length * 1, 1) >>> 0;
    getUint8ArrayMemory0().set(arg, ptr / 1);
    WASM_VECTOR_LEN = arg.length;
    return ptr;
}

function passArrayF32ToWasm0(arg, malloc) {
    const ptr = malloc(arg.length * 4, 4) >>> 0;
    getFloat32ArrayMemory0().set(arg, ptr / 4);
    WASM_VECTOR_LEN = arg.length;
    return ptr;
}

function passArrayJsValueToWasm0(array, malloc) {
    const ptr = malloc(array.length * 4, 4) >>> 0;
    for (let i = 0; i < array.length; i++) {
        const add = addToExternrefTable0(array[i]);
        getDataViewMemory0().setUint32(ptr + 4 * i, add, true);
    }
    WASM_VECTOR_LEN = array.length;
    return ptr;
}

function passStringToWasm0(arg, malloc, realloc) {
    if (realloc === undefined) {
        const buf = cachedTextEncoder.encode(arg);
        const ptr = malloc(buf.length, 1) >>> 0;
        getUint8ArrayMemory0().subarray(ptr, ptr + buf.length).set(buf);
        WASM_VECTOR_LEN = buf.length;
        return ptr;
    }

    let len = arg.length;
    let ptr = malloc(len, 1) >>> 0;

    const mem = getUint8ArrayMemory0();

    let offset = 0;

    for (; offset < len; offset++) {
        const code = arg.charCodeAt(offset);
        if (code > 0x7F) break;
        mem[ptr + offset] = code;
    }
    if (offset !== len) {
        if (offset !== 0) {
            arg = arg.slice(offset);
        }
        ptr = realloc(ptr, len, len = offset + arg.length * 3, 1) >>> 0;
        const view = getUint8ArrayMemory0().subarray(ptr + offset, ptr + len);
        const ret = cachedTextEncoder.encodeInto(arg, view);

        offset += ret.written;
        ptr = realloc(ptr, len, offset, 1) >>> 0;
    }

    WASM_VECTOR_LEN = offset;
    return ptr;
}

function takeFromExternrefTable0(idx) {
    const value = wasm.__wbindgen_externrefs.get(idx);
    wasm.__externref_table_dealloc(idx);
    return value;
}

let cachedTextDecoder = new TextDecoder('utf-8', { ignoreBOM: true });
cachedTextDecoder.decode();
const MAX_SAFARI_DECODE_BYTES = 2146435072;
let numBytesDecoded = 0;
function decodeText(bytes) {
    numBytesDecoded += bytes.length;
    if (numBytesDecoded >= MAX_SAFARI_DECODE_BYTES) {
        cachedTextDecoder = new TextDecoder('utf-8', { ignoreBOM: true });
        cachedTextDecoder.decode();
        numBytesDecoded = bytes.length;
    }
    return cachedTextDecoder.decode(bytes);
}

const cachedTextEncoder = new TextEncoder();

if (!('encodeInto' in cachedTextEncoder)) {
    cachedTextEncoder.encodeInto = function (arg, view) {
        const buf = cachedTextEncoder.encode(arg);
        view.set(buf);
        return {
            read: arg.length,
            written: buf.length
        };
    };
}

let WASM_VECTOR_LEN = 0;

let wasmModule, wasmInstance, wasm;
function __wbg_finalize_init(instance, module) {
    wasmInstance = instance;
    wasm = instance.exports;
    wasmModule = module;
    cachedDataViewMemory0 = null;
    cachedFloat32ArrayMemory0 = null;
    cachedUint8ArrayMemory0 = null;
    wasm.__wbindgen_start();
    return wasm;
}

async function __wbg_load(module, imports) {
    if (typeof Response === 'function' && module instanceof Response) {
        if (!module.ok) {
            throw new Error(`failed to fetch Wasm: ${module.status} ${module.statusText} fetching '${module.url}'`);
        }

        if (typeof WebAssembly.instantiateStreaming === 'function') {
            try {
                return await WebAssembly.instantiateStreaming(module, imports);
            } catch (e) {
                const validResponse = expectedResponseType(module.type);

                if (validResponse && module.headers.get('Content-Type') !== 'application/wasm') {
                    console.warn("`WebAssembly.instantiateStreaming` failed because your server does not serve Wasm with `application/wasm` MIME type. Falling back to `WebAssembly.instantiate` which is slower. Original error:\n", e);

                } else { throw e; }
            }
        }

        const bytes = await module.arrayBuffer();
        return await WebAssembly.instantiate(bytes, imports);
    } else {
        const instance = await WebAssembly.instantiate(module, imports);

        if (instance instanceof WebAssembly.Instance) {
            return { instance, module };
        } else {
            return instance;
        }
    }

    function expectedResponseType(type) {
        switch (type) {
            case 'basic': case 'cors': case 'default': return true;
        }
        return false;
    }
}

function initSync(module) {
    if (wasm !== undefined) return wasm;


    if (module !== undefined) {
        if (Object.getPrototypeOf(module) === Object.prototype) {
            ({module} = module)
        } else {
            console.warn('using deprecated parameters for `initSync()`; pass a single object instead')
        }
    }

    const imports = __wbg_get_imports();
    if (!(module instanceof WebAssembly.Module)) {
        module = new WebAssembly.Module(module);
    }
    const instance = new WebAssembly.Instance(module, imports);
    return __wbg_finalize_init(instance, module);
}

let __wbg_init_promise;
async function __wbg_init(module_or_path) {
    if (wasm !== undefined) return wasm;
    if (__wbg_init_promise === undefined) {
        __wbg_init_promise = __wbg_init_once(module_or_path);
        __wbg_init_promise.catch(() => { __wbg_init_promise = undefined; });
    }
    return __wbg_init_promise;
}

async function __wbg_init_once(module_or_path) {

    if (module_or_path !== undefined) {
        if (Object.getPrototypeOf(module_or_path) === Object.prototype) {
            ({module_or_path} = module_or_path)
        } else {
            console.warn('using deprecated parameters for the initialization function; pass a single object instead')
        }
    }

    if (module_or_path === undefined) {
        module_or_path = new URL('shadow_warrior_led_wasm_bg.wasm', import.meta.url);
    }
    const imports = __wbg_get_imports();

    if (typeof module_or_path === 'string' || (typeof Request === 'function' && module_or_path instanceof Request) || (typeof URL === 'function' && module_or_path instanceof URL)) {
        module_or_path = fetch(module_or_path);
    }

    const { instance, module } = await __wbg_load(await module_or_path, imports);

    return __wbg_finalize_init(instance, module);
}

export { initSync, __wbg_init as default };
