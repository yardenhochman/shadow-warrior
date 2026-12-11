use figment::{
    providers::{Env, Format, Yaml, Serialized},
    Figment,
};
use crate::core::ArenaState;
use serde::{Deserialize, Serialize};
use std::path::PathBuf;

/// The whole configuration. Every section owns its defaults (`impl Default` next to it) and
/// `#[serde(default)]` fills what a stored section or a YAML file leaves out.
#[derive(Debug, Clone, Default, Deserialize, Serialize)]
#[serde(default)]
pub struct Config {
    pub server: ServerConfig,
    #[serde(deserialize_with = "arena_with_legacy_keys")]
    pub arena: ArenaConfig,
    pub ble: BleConfig,
    pub audio: AudioConfig,
    pub music: MusicConfig,
    pub wled: WledConfig,
    pub tasmota: TasmotaConfig,
    pub schedule: ScheduleConfig,
    pub presence: PresenceConfig,
    pub ble_status: BleStatusConfig,
    pub speaker: SpeakerConfig,
    pub sound: SoundConfig,
    pub station: StationConfig,
    pub led: LedConfig,
}

/// Look of the brain-rendered LED scenes (shout, fight; see docs/LEDS.md).
#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
#[serde(default)]
pub struct LedConfig {
    /// Shout meter colour, RGB 0..255 (the energy bar is red to amber: keep it different).
    pub shout_meter_color: [u8; 3],
    /// Meter intensity in the fight scene relative to shout (0 = no meter in the fight).
    pub shout_meter_fight_scale: f32,
    /// Meter intensity in the SHOUT scene, 0..1 (below 1 the red/amber points bar shows through).
    pub shout_meter_shout_scale: f32,
    /// FIGHT: strength 0..1 of the red shout bar (Yarden 10.12: "a red light when shouting in fight mode"): a saturated red bar from
    /// the floor, as high as the shout is loud (the larger of the live voice level and a detected shout's glow), over the dance and
    /// under the punch's flash and ring. Above 0 it replaces the cyan voice meter in FIGHT (`shout_meter_fight_scale`). 0 = FIGHT
    /// exactly as before it. Default 1. Read when a FIGHT starts.
    pub fight_shout_red: f32,
    /// SHOUT: strength 0..2 of the points-bar emphasis (the filled part at the full brightness of its own
    /// colours with a bright leading edge; 0 = the preset's own bar). The voice meter stays secondary.
    pub shout_fill_boost: f32,
    /// SHOUT: strength 0..2 of the low flame in the unfilled part that moves with the live voice level
    /// (speech included) and rises on every detected shout. 0 = off.
    pub shout_low_flame: f32,
    /// SHOUT: fill hue in degrees (0..360), or negative = a new hue per WARMING session from a pleasant palette
    /// (no white, not the idle purple). Default -1.
    pub shout_fill_hue: f32,
    /// SHOUT: bar level (0..1) from which the fill brightens and whitens, ending as a strong white at full. 1 = never. Default 0.65.
    pub shout_white_point: f32,
    /// SHOUT: exponent of that whitening ramp (1 = linear, higher = later and steeper). Default 1.
    pub shout_white_exp: f32,
    /// SHOUT: strength 0..1 of the alive fill (the preset's own flicker shows through the emphasis, plus a flicker that grows with the bar). 0 = off. Default 1.
    pub shout_alive: f32,
    /// SHOUT: strength 0..1 of the sparks off the fill line and the crackling line. 0 = off. Default 1.
    pub shout_sparks: f32,
    /// SHOUT: strength 0..1 of the charge-up near the top (arcs from 70 %, a faster pulse from 90 %, a strobe at full). 0 = off. Default 1.
    pub shout_charge: f32,
    /// SHOUT: strength 0..1 of the fill flicker whose rate follows the fill. 0 = off. Default 1.
    pub shout_flicker: f32,
    /// SHOUT: direction of that rate: 1 = fast and nervous at first, slowing into heavy pulses near the top; -1 = the
    /// opposite; 0 = a steady middle rate. Default 1.
    pub shout_flicker_dir: f32,
    /// SHOUT: strength 0..1 of the electricity from 45 % of the fill (arcs and crackle in the preset's accents). 0 = off. Default 1.
    pub shout_electric: f32,
    /// Effect presets that may be picked when SHOUT starts (names: `neon_dojo`, `storm`,
    /// `retro_arcade`, `ice_ghost`, `inferno`). Default all; an empty list keeps the classic
    /// energy-bar look.
    pub shout_presets: Vec<String>,
    /// Presets that may be picked when FIGHT starts and when the fight bar fills. Default all;
    /// an empty list keeps the classic ember fight look.
    pub fight_presets: Vec<String>,
    /// FIGHT look (Yarden 10.12: "the punch stage Neon dojo: let's save it"): the preset the FIGHT stage is drawn in, whatever
    /// `fight_presets` picks. The picker goes on as without it, so the COOLDOWN colour, `led_presets.fight` and every other stage
    /// are what they would be without this key; a running fight is never cut (also not by `POST /api/led/preset`). A preset name,
    /// `classic` (the ember fight), or `""` = none (the picker's preset). Default `neon_dojo`, the simulator's saved
    /// `prefs.fightLook` (picks.json; "Save my picks" writes this key). An unknown name is logged and treated as `""`.
    pub fight_look: String,
    /// Heavy punches (power >= 75) draw one of the six heavy signatures (THUNDER, GOLD RUSH,
    /// SHATTER, STROBE, SPLIT, SUPERNOVA) in every preset and in the classic fight. Off by default
    /// (event freeze until 2026-12-09; docs/LEDS.md "Heavy signatures").
    pub heavy_signatures: bool,
    /// FIGHT: draw the preset's ambient look (fire, lava, rain, the classic ember) between punches. Off by default (Yarden 5.12:
    /// between punches only the music beat shows); the simulator's Controls "FIGHT background look" is the same switch.
    pub fight_ambient: bool,
    /// FIGHT: echo flashes after a strong punch (0..6, default 3; docs/GAME.md "Fight").
    pub strong_echoes: u32,
    /// FIGHT: length in ms of the impact flash every punch starts with, before the light rises (20..300, default 130; 6.12: at
    /// 80 ms it read as a flicker on the real strip).
    pub punch_flash_ms: f32,
    /// FIGHT: percent 5..100 of the strip from LED 0 that a strong punch's echo flashes cover (default 100).
    pub echo_zone: f32,
    /// FIGHT: ms an echo flash fades out after its hold instead of cutting (0..300, default 120; 0 with `echo_zone` 100 = the
    /// old whole-strip blocks that take the frame over).
    pub echo_fade_ms: f32,
    /// Every FIGHT frame on its way to WLED (SHOUT and WARMING go out as drawn): ms each LED takes to fade out (instant attack, exponential release; 0..300,
    /// default 60, Yarden 6.12). A light the next frame drops fades instead of cutting; the flash and every rise land on their
    /// own frame, and the flash and the frame after it pass through unchanged. The simulator applies the same `smooth::OutputSmoother` to the frame it sends the bridge.
    pub out_release_ms: f32,
    /// COOLDOWN: brightness 0..1 of the yellow light that starts full and drains from the top down to empty exactly when the
    /// cooldown ends (Yarden 5.12). 0 = off: the old ember fade in the fight's colour. Default 1.
    pub cooldown_light: f32,
    /// STANDBY breath (docs/GAME.md "Standby breath", Yarden 6.12): the whole strip breathes in one colour between a floor
    /// and a peak, rendered by the brain (`wled.effects.standby.effect: realtime`, `led::standby`). Hue in degrees, 0 = red;
    /// default 138 (green, Yarden's lab values 6.12). The lab's STANDBY keys map one to one: hue, period, floor, peak, ease, snap.
    pub standby_hue: f32,
    /// STANDBY breath: one breath, seconds (default 4).
    pub standby_period_sec: f32,
    /// STANDBY breath: level 0..1 at the bottom of the breath (default 0.45; above 0 = never dark).
    pub standby_floor: f32,
    /// STANDBY breath: level 0..1 at the top of the breath (default 1).
    pub standby_peak: f32,
    /// STANDBY breath: seconds from dark up to the floor when STANDBY begins (default 4.2).
    pub standby_ease_sec: f32,
    /// STANDBY breath: move the colour to whole duty levels of the strip pipeline each frame, so every LED shows the same
    /// level through the PC bridge's dither (default true). Only the simulator engine applies it, with the bridge's status
    /// (brightness, gamma, WLED bus brightness); the brain streams to WLED with no bridge and no dither, so it has no effect there.
    pub standby_snap: bool,
    /// FIGHT timing mechanic: false (default) = the light segment that falls after each punch starts at the top (LED n-1)
    /// and falls to LED 0, the bottom the SHOUT bar fills from; true = the other way.
    pub timing_fall_from_led0: bool,
    /// Beat layer (card 930, docs/MUSIC.md "Play position"): in FIGHT the lower lights pump with
    /// the music's beat (grids from `<music.playlist_dir>/beats.json`) and punches make it bigger.
    /// Only adds light on top of the FIGHT frame. On by default since 5.12 (Yarden: the brain drives the strip at the
    /// event with the simulator's beat dance, mode 2).
    pub beat_layer: bool,
    /// Seconds the speaker plays behind the player's position (the sim's `BEAT_STYLE.latency`):
    /// 0 for a wired output; Bluetooth needs about 0.15-0.25, to be measured on the station.
    pub beat_latency: f32,
    /// Beat dance style (the simulator's "Lights dance to the beat" tunable `beat_dance`): 1 wave, 2 strong (default),
    /// 3 subtle; other values are not ported to the brain and fall back to 2 (logged).
    pub beat_dance: u8,
    /// Drum hits over the beat dance (the simulator's `drum_hits`): 0 off, 1 all together, 2 instruments (one column per
    /// instrument; default, Yarden's saved sim pick), 3 dance (whole columns on and off in patterns; in FIGHT they pump
    /// with the beat and punches raise them). Other values draw as 0 (logged).
    pub drum_hits: u8,
    /// Punch effects gallery roles (docs/GAME.md "Punch effects gallery"; the simulator's picks `prefs.fxBase`): the
    /// base look every punch gets: `base` (comet, default), `base_fill`, `base_white`, `base_amber`.
    pub punch_base: String,
    /// Strong-accent role (`prefs.fxrole:<id> = strong`): accent ids played after a strong punch, rotating; comma
    /// separated (one YAML scalar, so the simulator's picks export can write it). Default `strong`; empty = no accent.
    /// An id the renderer does not know is logged and skipped.
    pub punch_strong: String,
    /// Bar-full role (`prefs.fxrole:<id> = barfull`): accent ids that all play when the FIGHT bar fills. Default `explosion`.
    pub punch_barfull: String,
    /// FIGHT activity meter (docs/GAME.md "Activity meter", Yarden 5.12): the highest tier that may show, 0..3. 0 = fire
    /// only, nothing added; 1 (default) = a taller beat dance and a small accent on strong punches; 2 = arcade palette and
    /// arcade heavies; 3 = storm / neon palette and heavy effects. Fights start in inferno (fire) instead of a random preset.
    pub meter_max_tier: u32,
    /// FIGHT activity meter: seconds of sustained full-intensity punching that fill it from empty (2..120, default 20).
    pub meter_fill_sec: f32,
    /// FIGHT activity meter: seconds a full meter takes to empty once the punching stops (0.5..30, default 3).
    pub meter_drain_sec: f32,
    /// FIGHT full strip (Yarden 6.12): seconds of punching (once a second or more, power 30+, anyone) until the beat dance
    /// fills the whole strip (0.5..30, default 3). Only at `meter_max_tier` 1+.
    pub fullstrip_sec: f32,
    /// FIGHT full strip: seconds from the last punch until the dance is back to the lower part, eased (1.5..30, default 4).
    pub fullstrip_drain_sec: f32,
    /// FIGHT full strip: the dance's brightness between beats at a full strip, share of the beat (0..1, default 0.6).
    pub fullstrip_min_lit: f32,
    /// SHOUT: the lab look (`led::shout_fx`, Yarden 6.12; default on). Off = the older preset look drawn with the `shout_*`
    /// knobs above. The arena starts FIGHT only after the look's end sequence ([`LedConfig::shout_end_sec`]).
    pub shout_lab_look: bool,
    /// SHOUT lab look params, the lab's keys and values (`simulator/web/lab/effects/shout.js`; numbers, colours as
    /// `#rrggbb`) over Yarden's tuned defaults (`led::shout_fx::ShoutFxParams::default`). A lab export's `params` object
    /// pastes in as it is: `shadow-warrior-brain config set led.shout_fx '{...}'`. Unknown keys are logged and skipped.
    pub shout_fx: serde_json::Map<String, serde_json::Value>,
    /// FIGHT punch look over Yarden's lab values (6.12; `led::layers::fight_fx::PUNCH_PARAMS`): `amp0`, `strong_amp`, `strong_white`,
    /// `festive_exp`, `echo_gap`, `echo_decay`, `rise_strong` (1 = the strong colour and sparks on the rise), `rise_look` (0 = the lab's
    /// solid run, 1 = the game's old soft column), `rise_level`, `rise_by_power`, `rise_start_at`, `rise_snap` (0 = no whole-duty-level
    /// snapping; the Pi station has no strip pipeline wired). The open choices for 7.12 (docs/LEDS.md), off by default:
    /// `rise_shape` (0 column, 1 white ring, 2 both; the ring's look `ring_*`), `flash_guard` (1 = cap the punch flashes at
    /// `flash_guard_amp`, at most `flash_guard_per_sec` a second). Absent = the defaults. Unknown keys are logged and skipped.
    pub punch_fx: serde_json::Map<String, serde_json::Value>,
    /// FIGHT effects table over its defaults (heat ring on, the rest off; `led::fight_table`): the lab's `maxExtra` and
    /// `x_<effect>_<field>` keys. Unknown keys are logged and skipped.
    pub fight_fx: serde_json::Map<String, serde_json::Value>,
}

impl LedConfig {
    /// The SHOUT lab look's params: `shout_fx` over the defaults, with the keys that did not apply (unknown or wrong type).
    pub fn shout_fx_params(&self) -> (shadow_warrior_led::shout_fx::ShoutFxParams, Vec<String>) {
        use shadow_warrior_led::shout_fx::{ParamValue, ShoutFxParams};
        let mut p = ShoutFxParams::default();
        let mut bad = Vec::new();
        for (k, v) in &self.shout_fx {
            let ok = match v {
                serde_json::Value::Number(n) => n.as_f64().is_some_and(|x| p.set(k, ParamValue::Num(x as f32))),
                serde_json::Value::String(s) => p.set(k, ParamValue::Colour(s)),
                _ => false,
            };
            if !ok {
                bad.push(k.clone());
            }
        }
        (p, bad)
    }

    /// `(key, number)` pairs of a JSON object of numbers for the scene style, and the keys that are not numbers.
    fn num_pairs(m: &serde_json::Map<String, serde_json::Value>) -> (Vec<(String, f32)>, Vec<String>) {
        let (mut ok, mut bad) = (Vec::new(), Vec::new());
        for (k, v) in m {
            match v.as_f64().filter(|x| x.is_finite()) {
                Some(x) => ok.push((k.clone(), x as f32)),
                None => bad.push(k.clone()),
            }
        }
        (ok, bad)
    }

    /// `punch_fx` as scene style pairs, and the keys that did not apply (not a number, or not a punch look key).
    pub fn punch_fx_pairs(&self) -> (Vec<(String, f32)>, Vec<String>) {
        let (ok, mut bad) = Self::num_pairs(&self.punch_fx);
        let (ok, unknown): (Vec<_>, Vec<_>) = ok.into_iter().partition(|(k, _)| shadow_warrior_led::layers::fight_fx::PUNCH_PARAMS.contains(&k.as_str()));
        bad.extend(unknown.into_iter().map(|(k, _)| k));
        (ok, bad)
    }

    /// `fight_fx` as scene style pairs, and the keys that did not apply.
    pub fn fight_fx_pairs(&self) -> (Vec<(String, f32)>, Vec<String>) {
        let (ok, mut bad) = Self::num_pairs(&self.fight_fx);
        let mut probe = shadow_warrior_led::fight_table::FightTable::default();
        let (ok, unknown): (Vec<_>, Vec<_>) = ok.into_iter().partition(|(k, v)| probe.set(k, *v));
        bad.extend(unknown.into_iter().map(|(k, _)| k));
        (ok, bad)
    }

    /// Seconds from a full SHOUT bar to FIGHT: the lab look's end sequence, 0 with the older look.
    pub fn shout_end_sec(&self) -> f32 {
        if self.shout_lab_look { self.shout_fx_params().0.end_sec() } else { 0.0 }
    }
}

impl Default for LedConfig {
    fn default() -> Self {
        Self {
            shout_meter_color: [0, 200, 255],
            shout_meter_fight_scale: 0.5,
            shout_meter_shout_scale: 0.4,
            fight_shout_red: 1.0,
            shout_fill_boost: 1.0,
            shout_low_flame: 1.0,
            shout_fill_hue: -1.0,
            shout_white_point: 0.65,
            shout_white_exp: 1.0,
            shout_alive: 1.0,
            shout_sparks: 1.0,
            shout_charge: 1.0,
            shout_flicker: 1.0,
            shout_flicker_dir: 1.0,
            shout_electric: 1.0,
            shout_presets: crate::led::presets::all_names(),
            fight_presets: crate::led::presets::all_names(),
            fight_look: "neon_dojo".into(),
            heavy_signatures: false,
            fight_ambient: false,
            strong_echoes: 3,
            punch_flash_ms: 130.0,
            echo_zone: 100.0,
            echo_fade_ms: 120.0,
            out_release_ms: 60.0,
            cooldown_light: 1.0,
            standby_hue: 138.0,
            standby_period_sec: 4.0,
            standby_floor: 0.45,
            standby_peak: 1.0,
            standby_ease_sec: 4.2,
            standby_snap: true,
            timing_fall_from_led0: false,
            beat_layer: true,
            beat_latency: 0.0,
            beat_dance: 2,
            drum_hits: 2,
            punch_base: "base".into(),
            punch_strong: "strong".into(),
            punch_barfull: "explosion".into(),
            meter_max_tier: 1,
            meter_fill_sec: 20.0,
            meter_drain_sec: 3.0,
            fullstrip_sec: 3.0,
            fullstrip_drain_sec: 4.0,
            fullstrip_min_lit: 0.6,
            shout_lab_look: true,
            shout_fx: serde_json::Map::new(),
            punch_fx: serde_json::Map::new(),
            fight_fx: serde_json::Map::new(),
        }
    }
}

/// Sensor station link (services/station_manager.rs). Off unless `enabled`.
#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
#[serde(default)]
pub struct StationConfig {
    pub enabled: bool,
    /// UDP address the brain listens on for station frames (one frame per datagram).
    /// Unset (null) = no UDP transport.
    pub udp_bind: Option<String>,
    /// Where command frames go (`ip:4211`). Unset = the source address of the last datagram, port 4211.
    pub station_cmd_addr: Option<String>,
    /// USB serial device of the station (`/dev/ttyUSB0`, `/dev/cu.usbserial-0001`). Unset = no serial.
    /// Reopened every few seconds after unplugging.
    pub serial_port: Option<String>,
    /// 115200 for the default firmware, 921600 for the raw-audio build.
    pub serial_baud: u32,
    /// Ask the station for raw 16 kHz stereo audio and feed it to the shout detector
    /// (replaces the local microphone: `audio.input` capture is skipped).
    pub stream_audio: bool,
    /// Seconds without any frame before the station is reported disconnected.
    pub link_timeout_sec: f32,
    /// Seconds between link statistics events.
    pub stats_interval_sec: f32,
    /// BLE provisioning of stations without working Wi-Fi (services/station_provisioner.rs).
    pub provision: ProvisionConfig,
}

/// BLE provisioning of sensor stations (docs/STATION.md). Off unless `enabled`.
/// The three secrets never serialize and never appear in `Debug` output.
#[derive(Clone, Deserialize, Serialize, PartialEq)]
#[serde(default)]
pub struct ProvisionConfig {
    pub enabled: bool,
    /// Shared passphrase; the firmware has it as `STATION_PROVISION_KEY`.
    #[serde(skip_serializing)]
    pub provision_key: String,
    pub wifi_ssid: String,
    #[serde(skip_serializing)]
    pub wifi_pass: String,
    /// `ip[:port]` the station sends frames to. Empty = this host's LAN address (toward the
    /// default route) with the port of `station.udp_bind`.
    pub brain_addr: String,
    /// BlueZ adapter selector (same syntax as `ble.adapter`). Unset = `ble.adapter`.
    pub adapter: Option<String>,
    /// Seconds between scans.
    pub scan_interval_sec: f32,
    /// How long each scan listens for advertisements.
    pub scan_timeout_sec: f32,
    /// Seconds to wait for the station's UDP frames after the config write (it reboots into Wi-Fi mode).
    pub up_timeout_sec: f32,
    /// First retry delay for a station that failed; doubles per failure up to `retry_backoff_max_sec`.
    pub retry_backoff_sec: f32,
    pub retry_backoff_max_sec: f32,
}

impl Default for ProvisionConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            provision_key: String::new(),
            wifi_ssid: String::new(),
            wifi_pass: String::new(),
            brain_addr: String::new(),
            adapter: None,
            scan_interval_sec: 30.0,
            scan_timeout_sec: 8.0,
            up_timeout_sec: 60.0,
            retry_backoff_sec: 60.0,
            retry_backoff_max_sec: 900.0,
        }
    }
}

impl std::fmt::Debug for ProvisionConfig {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ProvisionConfig")
            .field("enabled", &self.enabled)
            .field("provision_key", &"<redacted>")
            .field("wifi_ssid", &self.wifi_ssid)
            .field("wifi_pass", &"<redacted>")
            .field("brain_addr", &self.brain_addr)
            .field("adapter", &self.adapter)
            .finish_non_exhaustive()
    }
}

/// UDP port the station firmware sends its frames to by default (`station.udp_bind`).
pub const DEFAULT_STATION_UDP_PORT: u16 = 4210;

impl StationConfig {
    /// The port of `udp_bind` (`host:port`); None when unset or unparsable.
    pub fn udp_port(&self) -> Option<u16> {
        self.udp_bind.as_deref().and_then(|b| b.rsplit(':').next()).and_then(|p| p.parse().ok())
    }
}

impl Default for StationConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            udp_bind: Some(format!("0.0.0.0:{DEFAULT_STATION_UDP_PORT}")),
            station_cmd_addr: None,
            serial_port: None,
            serial_baud: 115_200,
            stream_audio: false,
            link_timeout_sec: 3.0,
            stats_interval_sec: 5.0,
            provision: ProvisionConfig::default(),
        }
    }
}

/// Keeps one paired+trusted Bluetooth speaker connected (services/speaker_manager.rs).
/// Off unless `address` is set. Linux/BlueZ only.
#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
#[serde(default)]
pub struct SpeakerConfig {
    /// Bluetooth address of the speaker (`10:94:97:40:6F:95`). Unset = disabled.
    pub address: Option<String>,
    /// Adapter the speaker is paired on: `hciN`, an index, `usb`, `usb:VVVV:PPPP` or
    /// `builtin` (same selectors as `ble.adapter`). Unset = first adapter.
    pub adapter: Option<String>,
    /// Seconds between link checks.
    pub check_interval_sec: u64,
    /// Longest wait between reconnect attempts while the speaker keeps failing.
    pub max_backoff_sec: u64,
    /// Master volume in percent (0..=100) of the default audio sink, set live by
    /// `POST /api/audio/volume` and reapplied whenever the sink (re)appears, e.g. after the
    /// speaker reconnects. Unset = the brain never touches the sink volume.
    pub volume: Option<u8>,
}

impl Default for SpeakerConfig {
    fn default() -> Self {
        Self { address: None, adapter: None, check_interval_sec: 10, max_backoff_sec: 60, volume: None }
    }
}

/// Event-triggered sound effects and voice lines (services/sound_manager.rs).
/// Off unless `enabled`; see docs/SOUND.md.
#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
#[serde(default)]
pub struct SoundConfig {
    pub enabled: bool,
    /// Cue files are looked up under this directory.
    pub dir: PathBuf,
    /// Master gain for all cues (linear).
    pub volume: f32,
    /// Music level while a cue plays, in dB (negative = quieter).
    pub music_duck_db: f32,
    /// Music stays ducked this long after the last cue ends.
    pub duck_ms: u64,
    /// Cues playing at once; further triggers are dropped.
    pub max_concurrent: usize,
    /// Punch power below this is a jab; from `heavy_from` up is a heavy; between is a hook.
    pub hook_from: f32,
    pub heavy_from: f32,
    /// Cue name -> files. The names the brain triggers are `SoundCue::name` in services/sound_manager.rs.
    pub cues: std::collections::BTreeMap<String, CueConfig>,
    /// The FIGHT inactivity heartbeat (services/heartbeat.rs, synthesized, no file needed): on by default, independent of
    /// `enabled`. It plays in the last `arena.fight_inactivity_warn_sec` before the fight ends for inactivity.
    pub heartbeat: bool,
    /// Linear gain of the heartbeat (its own level runs from 0.5 down to 0).
    pub heartbeat_volume: f32,
    /// The explosion when the SHOUT bar fills (services/explosion.rs: the simulator's blast, embedded in the binary, no file
    /// needed), its hit on the end sequence's fireball: on by default, independent of `enabled` and `volume`.
    pub explosion: bool,
    /// Linear gain of the explosion (1 = the simulator's level).
    pub explosion_volume: f32,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
#[serde(default)]
pub struct CueConfig {
    /// Files under `sound.dir`; one is picked at random, never the same one twice in a row.
    pub files: Vec<String>,
    /// Linear gain on top of `sound.volume`.
    pub gain: f32,
    /// Triggers closer than this to the last play of the same cue are dropped.
    pub min_interval_ms: u64,
}

impl Default for CueConfig {
    fn default() -> Self {
        Self { files: Vec::new(), gain: 1.0, min_interval_ms: 0 }
    }
}

impl Default for SoundConfig {
    fn default() -> Self {
        Self {
            // On with the two state cues (deploy.py copies their files into ./sounds); a missing file is logged once.
            enabled: true,
            dir: PathBuf::from("./sounds"),
            volume: 1.0,
            music_duck_db: -9.0,
            duck_ms: 300,
            max_concurrent: 4,
            hook_from: 45.0,
            heavy_from: 75.0,
            cues: [("shout_started", "shout-shout.mp3"), ("fight_started", "fight.mp3")]
                .into_iter()
                .map(|(cue, file)| (cue.to_string(), CueConfig { files: vec![file.to_string()], ..Default::default() }))
                .collect(),
            heartbeat: true,
            heartbeat_volume: 1.0,
            explosion: true,
            explosion_volume: 1.0,
        }
    }
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(default)]
pub struct ServerConfig {
    pub host: String,
    pub port: u16,
    pub log_level: String,
    /// A connected device with no event for this long is reported `stale` in
    /// `hardware.health`.
    pub health_stale_sec: u64,
    /// Advertise the brain as `<mdns_name>._shadow-brain._tcp` (host `<mdns_name>.local`); empty disables.
    pub mdns_name: String,
}

impl Default for ServerConfig {
    fn default() -> Self {
        ServerConfig {
            host: "0.0.0.0".to_string(),
            port: 8000,
            log_level: "info".to_string(),
            health_stale_sec: 300,
            mdns_name: default_mdns_name(),
        }
    }
}
/// Default mDNS instance / host name of the brain (`shadow-brain.local`).
pub const DEFAULT_MDNS_NAME: &str = "shadow-brain";

fn default_mdns_name() -> String {
    DEFAULT_MDNS_NAME.to_string()
}

/// How long a fault must persist before the arena goes OFF (services/fault_monitor.rs).
pub(crate) fn default_fault_grace_sec() -> u64 {
    30
}

/// The STANDBY look before 6.12, a built-in WLED effect: a dim red Solid under a white Fade (speed 45) blended by multiply
/// on WLED 16+, the single-segment Tri Fade `fallback` on 0.x (docs/LEDS.md "Standby on a built-in effect"). The tests of
/// the HTTP standby path configure it explicitly; config.yaml keeps it as a commented alternative.
#[cfg(test)]
pub(crate) fn legacy_standby_effect() -> WledEffect {
    WledEffect {
        effect: "Solid".to_string(),
        segments: vec![
            WledSegment {
                effect: "Solid".to_string(),
                colors: Some(vec![[255, 0, 0], [0, 0, 0], [0, 0, 0]]),
                brightness: Some(160),
                blend: Some("normal".to_string()),
                ..Default::default()
            },
            WledSegment {
                effect: "Fade".to_string(),
                speed: Some(45), // the breath speed (0 = the slowest, ~6 s)
                intensity: Some(128),
                // Fade white -> grey: the multiply never reaches black (floor 90/255).
                colors: Some(vec![[255, 255, 255], [90, 90, 90], [0, 0, 0]]),
                brightness: Some(255),
                blend: Some("multiply".to_string()),
                ..Default::default()
            },
        ],
        fallback: Some(Box::new(WledEffect {
            effect: "Tri Fade".to_string(),
            speed: Some(48), // slow breathing
            brightness: Some(110), // the controller's ABL (1000 mA) caps the peak
            colors: Some(vec![[255, 0, 0], [90, 0, 0], [90, 0, 0]]),
            ..Default::default()
        })),
        ..Default::default()
    }
}

/// Master brightness (0..255) of the STANDBY ambient light.
pub(crate) fn default_standby_brightness() -> u8 {
    110
}

/// Game scoring and timing (docs/GAME.md, Scoring / Fight / Tunables). Every numeric key is
/// live-tunable from the dashboard (services/tuning.rs, services/arena_tuning.rs) and saved in the `arena` section.
///
/// Older keys ([`ARENA_LEGACY_KEYS`]) are handled when `Config` loads (`arena_with_legacy_keys`):
/// `energy_bar_size` (one size for both bars, until 6.12) fills `shout_bar_size` and `fight_bar_size` where those are
/// absent (stored databases hold it); the pre-0da `warming_energy_threshold` and `energy_decay_rate` are read as aliases of
/// `energy_bar_size` / `energy_decay_per_sec`, but only when they differ from their old defaults (100 and 0.5, which
/// every seeded database stores and which would silently shrink the new 1000-point bar).
/// `shout_energy_multiplier` has no equivalent (points per event, not per second) and is ignored,
/// as is `warming_timeout_sec` and any other unknown key. Deserializing an `ArenaConfig` directly
/// does not apply the aliases.
#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(default)]
pub struct ArenaConfig {
    /// A device fault (WLED/station down, audio input or bag lost) must last this many
    /// seconds before the arena goes OFF with the error light (0 = immediately).
    pub fault_grace_sec: u64,
    /// SHOUT difficulty: points the SHOUT bar needs to fill (and start the fight). With the defaults about 13 s of
    /// continuous normal shouting (`scoring::shout_fill_secs`; the dashboard shows it under "SHOUT difficulty").
    pub shout_bar_size: f32,
    /// FIGHT difficulty: points of the round-1 FIGHT bar (a full bar is a knock-out); later rounds grow by `round_hp_growth`.
    pub fight_bar_size: f32,
    /// SHOUT bar only: points lost per second once the quiet grace has passed (200 = a full bar empties in 5 s). The FIGHT bar never decays.
    pub energy_decay_per_sec: f32,
    /// SHOUT bar drain starts only after this many quiet seconds since the last detected shout;
    /// while shouting there is no drain.
    pub shout_drain_grace_sec: f32,
    /// SHOUT bar fill curve k (0..0.8): the gain on shout points falls linearly from 1+k on an empty bar to 1-k
    /// on a full one (fast at first, slower at the end; Yarden 5.12). 0 = linear. The drain stays linear.
    pub energy_curve: f32,
    /// SHOUT bar top segment (Yarden 6.12: the last stretch has to be earned): from this fraction of the bar on (0.5..1,
    /// default 0.9) shout points count `1 / energy_top_cost` on top of the fill curve.
    pub energy_top_from: f32,
    /// SHOUT bar top segment cost (1..10, default 3): each percent above `energy_top_from` needs this many times the points.
    /// 1 = off.
    pub energy_top_cost: f32,
    /// Talk fill (Yarden 5.12): voice between this many dB above the floor and the shout margin moves the SHOUT bar a
    /// little, so people see the installation react to ordinary talk. 0 points at this level, full rate at 30 dB.
    pub talk_fill_min_db: f32,
    /// Talk fill rate at 30 dB above the floor (pts/s; 20 = 6 % of a 1000-point bar in 3 s).
    pub talk_points_per_sec: f32,
    /// Talk stops filling at this fraction of the bar (0..1); above it only shouts count. Talk also holds the bar there against the drain.
    pub talk_fill_cap: f32,
    /// Points per second of detected shouting (the detector's shout duration).
    pub shout_points_per_sec: f32,
    /// Strong-shout modifier at full loudness: 1x at `shout_strong_ref_db` above the noise
    /// floor, rising linearly to this at `shout_strong_full_db`.
    pub shout_strong_max_mult: f32,
    pub shout_strong_ref_db: f32,
    pub shout_strong_full_db: f32,
    /// Points of one normal punch (30 normal punches fill 1000).
    pub punch_points: f32,
    /// Strong-punch modifier reached at `punch_ref_power * punch_strong_max_mult` and above.
    pub punch_strong_max_mult: f32,
    /// `PunchDetected.power` (0..100) of a normal punch: modifier 1x here and below.
    pub punch_ref_power: f32,
    pub fight_duration_sec: u64,
    pub fight_inactivity_timeout_sec: u64,
    pub cooldown_duration_sec: u64,
    /// Power (0..100) from which a punch is strong (own colour and echo on the strip; a timing bonus
    /// never lifts a weaker punch to it). Default 75, the heavy tier.
    pub strong_punch_power: f32,
    /// Power from which a punch below the strong tier turns festive (docs/GAME.md "Festive punch", Yarden 5.12): its echoes,
    /// sparks and rise colour ramp toward the strong look up to `strong_punch_power`. Default 40.
    pub festive_from_power: f32,
    /// Timing mechanic: seconds the light segment takes to fall down the strip after a punch.
    pub timing_fall_sec: f32,
    /// A punch landing within this many seconds of the segment reaching the end gets the bonus.
    pub timing_window_sec: f32,
    /// Largest multiplier of the timing bonus (a punch exactly on time); linear down to 1 at the window edge.
    pub timing_max_mult: f32,
    /// FIGHT: the heartbeat warning starts when this many seconds of inactivity are left before the fight ends
    /// (5 s: from 7 s of no punch or shout to the 12 s timeout; 0 = no heartbeat). It starts at half level and fades out.
    pub fight_inactivity_warn_sec: f32,
    /// Rounds (5.12, ported from the simulator): each full FIGHT bar is a knock-out, and the next round's bar is this
    /// much bigger (0.3 = round 2 needs 1.3x the points, round 3 1.69x). 0 = every round the same.
    pub round_hp_growth: f32,
    /// Rounds: from round 2 the FIGHT bar drains `(round - 1) x this` points per second while nobody punches
    /// (after 1 s without a punch), the shadow healing. Default 4.4 = the sim's 4 HP/s on its 900 HP shadow. 0 = off.
    pub round_regen_per_sec: f32,
    /// The FIGHT bar drains this many points per second from round 1 on, while nobody punches (after 1 s without a
    /// punch), on top of the round healing above. The player has to keep hitting. Default 0 = off (the simulator
    /// has no such drain).
    pub fight_decay_per_sec: f32,
    /// EMERGENCY switch, off by default (Yarden 5.12, Q4): when the microphone is dead, a punch in SHOUT starts the fight
    /// and a lost microphone no longer turns the arena OFF. Manual only, never switched on automatically.
    pub punch_starts_fight: bool,
}

impl Default for ArenaConfig {
    fn default() -> Self {
        Self {
            fault_grace_sec: default_fault_grace_sec(),
            shout_bar_size: 1000.0,
            fight_bar_size: 1000.0,
            energy_decay_per_sec: 200.0,
            shout_drain_grace_sec: 0.7,
            energy_curve: 0.35,
            energy_top_from: 0.9,
            energy_top_cost: 7.5,
            talk_fill_min_db: 20.0,
            talk_points_per_sec: 20.0,
            talk_fill_cap: 0.15,
            shout_points_per_sec: 100.0,
            shout_strong_max_mult: 2.0,
            shout_strong_ref_db: 30.0,
            shout_strong_full_db: 65.0,
            punch_points: 1000.0 / 30.0,
            punch_strong_max_mult: 5.0,
            punch_ref_power: 20.0,
            fight_duration_sec: 180,
            fight_inactivity_timeout_sec: 30,
            cooldown_duration_sec: 30,
            strong_punch_power: 75.0,
            festive_from_power: 40.0,
            timing_fall_sec: 1.0,
            timing_window_sec: 0.2,
            timing_max_mult: 1.5,
            fight_inactivity_warn_sec: 5.0,
            round_hp_growth: 0.3,
            round_regen_per_sec: 4.4,
            fight_decay_per_sec: 0.0,
            punch_starts_fight: false,
        }
    }
}

/// Older keys that may still sit in a stored `arena` section. `energy_bar_size`, `warming_energy_threshold` and
/// `energy_decay_rate` are migrated, the other two are ignored (see [`ArenaConfig`]). Listed in
/// one place for the tuning store, which drops them on save (`services/arena_tuning.rs`);
/// `legacy_arena_keys_are_migrated_or_ignored` pins what each one does.
pub const ARENA_LEGACY_KEYS: &[&str] =
    &["energy_bar_size", "warming_energy_threshold", "energy_decay_rate", "shout_energy_multiplier", "warming_timeout_sec"];

/// `ArenaConfig` plus the migrated legacy keys.
#[derive(Deserialize)]
struct ArenaConfigWithLegacy {
    #[serde(flatten)]
    current: ArenaConfig,
    energy_bar_size: Option<f32>,
    warming_energy_threshold: Option<f32>,
    energy_decay_rate: Option<f32>,
}

/// `Config.arena` loader. A legacy key only counts where the new key is still at its default (the loader cannot tell an
/// absent key from one at its default: the defaults are merged in first). `energy_bar_size` (or the pre-0da
/// `warming_energy_threshold` when it is not its old default 100) fills `shout_bar_size` / `fight_bar_size`;
/// `energy_decay_rate` (when not its old default 0.5) fills `energy_decay_per_sec`. The tuning store drops the legacy keys
/// on save, so after the first save from the dashboard only the new keys remain.
fn arena_with_legacy_keys<'de, D: serde::Deserializer<'de>>(d: D) -> Result<ArenaConfig, D::Error> {
    let raw = ArenaConfigWithLegacy::deserialize(d)?;
    let defaults = ArenaConfig::default();
    let mut arena = raw.current;
    let old_size = raw.energy_bar_size.filter(|v| v.is_finite() && *v > 0.0)
        .or(raw.warming_energy_threshold.filter(|v| v.is_finite() && *v > 0.0 && *v != 100.0));
    if let Some(size) = old_size {
        if arena.shout_bar_size == defaults.shout_bar_size {
            arena.shout_bar_size = size;
        }
        if arena.fight_bar_size == defaults.fight_bar_size {
            arena.fight_bar_size = size;
        }
    }
    arena.energy_decay_per_sec = match raw.energy_decay_rate {
        Some(v) if arena.energy_decay_per_sec == defaults.energy_decay_per_sec && v != 0.5 && v > 0.0 => v,
        _ => arena.energy_decay_per_sec,
    };
    Ok(arena)
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(default)]
pub struct BleConfig {
    pub auto_connect: bool,
    pub scan_timeout_sec: u64,
    pub retry_interval_sec: u64,
    pub device_name_patterns: Vec<String>,
    /// BlueZ adapter to use: `hci1`, a numeric index (`1`), a name substring, or a
    /// hardware selector that survives `hciN` renumbering across boots: `usb`,
    /// `usb:VVVV:PPPP` (e.g. `usb:2357:0604`) or `builtin`. Unset = first adapter.
    pub adapter: Option<String>,

    // Punching bag parameters
    pub alpha: f32,
    pub threshold: f32,
    /// After a punch, further above-threshold samples within this window are the
    /// same hit (the bag keeps swinging) and are not counted again.
    pub punch_refractory_ms: u64,
}

impl Default for BleConfig {
    fn default() -> Self {
        BleConfig {
            auto_connect: true,
            scan_timeout_sec: 5,
            retry_interval_sec: 10,
            device_name_patterns: vec![
                "shadow".to_string(),
                "warrior".to_string(),
                "punch".to_string(),
                "bag".to_string(),
            ],
            adapter: None,
            alpha: 0.8,
            threshold: 2.0,
            punch_refractory_ms: 350,
        }
    }
}

/// Read-only BLE GATT status service (BlueZ peripheral role, Linux only).
#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(default)]
pub struct BleStatusConfig {
    pub enabled: bool,
    /// Advertised name is `<name_prefix>-XXXX` (XXXX = last 2 bytes of the adapter address).
    pub name_prefix: String,
    /// BlueZ adapter for the peripheral role (`hci1`, index, name substring,
    /// `usb`, `usb:VVVV:PPPP` or `builtin`).
    /// Unset = same selection as `ble.adapter`.
    pub adapter: Option<String>,
    /// How often the brain state is sampled for change detection / notify.
    pub poll_ms: u64,
    /// Require an encrypted (paired/bonded) link to read characteristics. `false` is a
    /// debugging opt-out that lets any phone in range read the status; a warning is logged.
    pub require_encryption: bool,
    /// Also publish occupancy/activity data (presence, uptime, energy, fight stats).
    /// Off: only coarse state, schedule flag and per-device connected/stale.
    pub expose_activity: bool,
}

impl Default for BleStatusConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            name_prefix: "ShadowWarrior".into(),
            adapter: None,
            poll_ms: 1000,
            require_encryption: true,
            expose_activity: false,
        }
    }
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(default)]
pub struct AudioConfig {
    // `sample_rate`, `channels` and `buffer_size` were never read (the capture negotiates the
    // device format itself); stored databases may still carry them and they are ignored.
    // Legacy `shout_threshold_db` (absolute dB) was replaced by `shout_margin_db`
    // above the adaptive noise floor. Old config files may still contain the key;
    // serde ignores unknown fields, so it is accepted and dropped.
    /// Shout must be sustained (allowing short gaps) this long before it fires.
    pub shout_min_duration_sec: f32,
    pub shout_sensitivity: f32,
    pub vad_threshold: f32,
    /// Required band level above the adaptive noise floor, dB.
    pub shout_margin_db: f32,
    /// Extra margin added while our own speakers are playing, dB.
    pub shout_playback_margin_db: f32,
    /// VAD gate stays open this many frames (16ms each) after the last VAD-positive frame.
    pub vad_hangover_frames: u32,
    /// Voiced F0 range for a shout, Hz.
    pub shout_f0_min_hz: f32,
    pub shout_f0_max_hz: f32,
    /// Minimum autocorrelation pitch confidence (0..1) to count as voiced.
    pub shout_pitch_conf_min: f32,
    /// Minimum spectral centroid, Hz (shouts are bright).
    pub shout_centroid_min_hz: f32,
    /// Minimum spectral tilt, dB/kHz (shouts are less steeply falling than speech/bass).
    pub shout_tilt_min_db_per_khz: f32,
    /// Maximum spectral flatness (0..1); high values are noise (wind, crowd).
    pub shout_flatness_max: f32,
    /// How many of the 4 spectral/pitch checks (voiced, centroid, tilt, flatness) must pass.
    pub shout_min_features: u32,
    /// Score at which ShoutDetected fires (each shouty frame adds 1-2 x sensitivity).
    pub shout_score_threshold: f32,
    /// Per-frame multiplicative score decay on non-shouty frames.
    pub shout_score_decay: f32,
    /// Non-shouty frames tolerated inside a sustained shout.
    pub shout_gap_frames: u32,
    /// Shout meter (`ShoutLevel` events, services/shout_meter.rs): the meter reads 0 at
    /// `floor + shout_meter_lo_db` and 1 at `floor + shout_meter_hi_db` above the adaptive
    /// noise floor.
    pub shout_meter_lo_db: f32,
    pub shout_meter_hi_db: f32,
    /// SHOUT mode has its own range (the meter is silent in STANDBY and runs on the two keys
    /// above only in FIGHT): low enough that ordinary talking (~28 dB above the floor) shows.
    pub shout_meter_shout_lo_db: f32,
    pub shout_meter_shout_hi_db: f32,
    /// Attack time constant (ms) in SHOUT mode; short so talking looks responsive.
    pub shout_meter_shout_attack_ms: f32,
    /// Dim the meter for frames that do not look like a shout (voiced / centroid / tilt /
    /// flatness). `false`: level only.
    pub shout_meter_gate: bool,
    /// Meter release time constant, milliseconds (attack is immediate).
    pub shout_meter_release_ms: f32,
    /// Attack time constant (ms): how fast the meter rises. 0 = jump to the new level. A few tens of ms keeps
    /// key clicks and claps (shorter than the constant) from reaching full scale.
    pub shout_meter_attack_ms: f32,
    /// Adaptive sensitivity (services/adaptive.rs, docs/SOUND.md): a slow ambient-level
    /// estimate shifts `shout_margin_db` and the meter `lo`/`hi` by `adaptive_offset_db`
    /// (negative in a quiet room, positive in a noisy one). `false`: offset is always 0.
    pub adaptive_enabled: bool,
    /// Ambient band level (dBFS) at which the configured values apply unchanged.
    pub adaptive_ref_db: f32,
    /// dB of threshold change per dB of ambient change.
    pub adaptive_gain: f32,
    /// Largest tightening (positive offset), dB.
    pub adaptive_max_up_db: f32,
    /// Largest relaxing (negative offset), dB.
    pub adaptive_max_down_db: f32,
    /// Ambient deviation from the reference ignored around it (no breathing), dB.
    pub adaptive_deadband_db: f32,
    /// Time constant of the ambient estimate, seconds.
    pub adaptive_window_sec: f32,
    /// Largest change of the offset, dB per second.
    pub adaptive_slew_db_per_sec: f32,
    /// Directory where audio clips (wav + feature json) are written.
    pub clip_dir: PathBuf,
    /// Length of recorded clips in seconds.
    pub clip_seconds: f32,
    /// Automatically record a clip whenever a shout is detected.
    pub clip_on_shout: bool,
    /// Minimum seconds between automatic shout clips.
    pub clip_cooldown_sec: f32,
    /// Also write a raw (pre band-pass, device-rate) WAV next to each clip by default.
    pub clip_raw: bool,
    /// Keep at most this many top-level clip files (wav + json); oldest are deleted. 0 = unlimited.
    pub clip_max_files: usize,
    /// Keep at most this many MB of top-level clip files; oldest are deleted. 0 = unlimited.
    pub clip_max_mb: u64,
    /// Capture the default microphone. `false` (env `BRAIN_AUDIO='{input=false}'`): no
    /// capture at all, e.g. on a dev machine whose default source is a headset; shouts then
    /// come only from `POST /api/arena/shout`.
    pub input: bool,
    /// Capture this microphone: a case-insensitive part of its name as the dashboard's Microphone
    /// card shows it (e.g. `"USB"`, `"U202"`). Unset = the system default input. A configured
    /// device that is not plugged in is "no microphone" (retried; the arena shows the error light).
    pub device: Option<String>,
    /// Refuse a sink-monitor / loopback capture (the brain would hear its own playback):
    /// audio health becomes an error ("no microphone: only null/monitor devices present") and shout detection stays off.
    pub reject_monitor: bool,
    /// Long-session recorder: seconds of raw audio per WAV chunk.
    pub record_chunk_sec: f32,
    /// Long-session recorder: stop when free disk space drops below this (MiB).
    pub record_min_free_mb: u64,
    /// Long-session recorder: hard cap on session length, seconds.
    pub record_max_session_sec: f32,
    /// Long-session recorder: bounded queue (audio callbacks) between the audio
    /// thread and the writer; overflow drops frames and counts them.
    pub record_queue_len: usize,
}

impl Default for AudioConfig {
    fn default() -> Self {
        AudioConfig {
            shout_min_duration_sec: 0.12,
            shout_sensitivity: 0.4,
            vad_threshold: 0.5,
            shout_margin_db: 30.0,
            shout_playback_margin_db: 8.0,
            vad_hangover_frames: 6,
            shout_f0_min_hz: 150.0,
            shout_f0_max_hz: 700.0,
            shout_pitch_conf_min: 0.4,
            shout_centroid_min_hz: 900.0,
            shout_tilt_min_db_per_khz: -25.0,
            shout_flatness_max: 0.5,
            shout_min_features: 3,
            shout_score_threshold: 12.0,
            shout_score_decay: 0.9,
            shout_gap_frames: 3,
            shout_meter_lo_db: 45.0,
            shout_meter_hi_db: 65.0,
            shout_meter_shout_lo_db: 13.0,
            shout_meter_shout_hi_db: 50.0,
            shout_meter_shout_attack_ms: 30.0,
            shout_meter_gate: false,
            shout_meter_release_ms: 200.0,
            shout_meter_attack_ms: 50.0,
            adaptive_enabled: true,
            adaptive_ref_db: -85.0,
            adaptive_gain: 0.5,
            adaptive_max_up_db: 15.0,
            adaptive_max_down_db: 10.0,
            adaptive_deadband_db: 4.0,
            adaptive_window_sec: 120.0,
            adaptive_slew_db_per_sec: 1.0,
            clip_dir: PathBuf::from("./clips"),
            clip_seconds: 5.0,
            clip_on_shout: true,
            clip_cooldown_sec: 10.0,
            clip_raw: true,
            clip_max_files: 300,
            clip_max_mb: 100,
            input: true,
            device: None,
            reject_monitor: true,
            record_chunk_sec: 60.0,
            record_min_free_mb: 500,
            record_max_session_sec: 4.0 * 3600.0,
            record_queue_len: 512,
        }
    }
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(default)]
pub struct MusicConfig {
    pub playlist_dir: PathBuf,
    pub formats: Vec<String>,
    pub shuffle: bool,
    pub volume: f32,
    /// Seconds the fight music takes to fade out from the start of COOLDOWN (0 = stop at once; capped by the cooldown
    /// length). Default 4: the simulator's `cooldown_music_fade_sec`, docs/GAME.md.
    pub cooldown_fade_sec: f32,
}

impl Default for MusicConfig {
    fn default() -> Self {
        MusicConfig {
            playlist_dir: PathBuf::from("./music"),
            formats: vec!["mp3".to_string(), "flac".to_string(), "wav".to_string(), "m4a".to_string()],
            shuffle: true,
            volume: 0.8,
            cooldown_fade_sec: 4.0,
        }
    }
}
#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(default)]
pub struct WledConfig {
    pub controllers: Vec<WledController>,
    /// Number of columns in the arena (4-5). Default: highest configured column + 1.
    pub columns: Option<usize>,
    pub udp_fps: u32,
    pub effects: WledEffects,
}

impl Default for WledConfig {
    fn default() -> Self {
        WledConfig {
            controllers: vec![],
            columns: None,
            udp_fps: 30,
            effects: WledEffects {
                // Same looks as config.yaml (see docs/LEDS.md): every state is UDP realtime, rendered by the
                // brain. Standby is the red breath (`led.standby_*`, Yarden 6.12; until then a built-in WLED
                // Solid x Fade overlay, `legacy_standby_effect`, which a config can still name).
                standby: WledEffect { effect: "realtime".to_string(), ..Default::default() },
                standby_brightness: default_standby_brightness(),
                shout: WledEffect {
                    effect: "realtime".to_string(),
                    palette: None,
                    speed: None,
                    ..Default::default()
                },
                fight: WledEffect {
                    effect: "realtime".to_string(),
                    palette: None,
                    speed: None,
                    ..Default::default()
                },
                // Realtime: the strip fades slowly out in the fight's colour over the cooldown (docs/GAME.md).
                // "Fire 2012" (+ palette "Lava") is the built-in alternative.
                cooldown: WledEffect {
                    effect: "realtime".to_string(),
                    palette: None,
                    speed: None,
                    ..Default::default()
                },
            },
        }
    }
}
/// One WLED controller. Its identity is `mac` (or `name`); `ip` is only where it was last
/// seen. Without `strips` it drives one strip of `num_leds` that is column
/// number "this controller's index". With `strips` (a controller hosting several columns)
/// the strips are laid out consecutively in the controller's LED order and `num_leds` may be
/// omitted (it is then the sum).
#[derive(Debug, Clone, Default, Deserialize, Serialize)]
pub struct WledController {
    /// Current address (`host` or `host:port`). May be omitted when `name` or `mac` is given:
    /// it is then resolved at startup by mDNS and re-resolved when the controller moves.
    #[serde(default)]
    pub ip: String,
    /// Stable identity: the mDNS instance or host name (e.g. "wled-ab12cd"). Used to find the
    /// controller again after its IP changed (new router, DHCP).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    /// Stable identity: MAC address as in WLED `/json/info` `mac`. Learned from the controller
    /// on first contact when not configured.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mac: Option<String>,
    #[serde(default)]
    pub num_leds: usize,
    #[serde(default)]
    pub strips: Vec<StripConfig>,
    /// Build the strips from the controller's LED outputs (`GET /json/cfg`, once per
    /// connect): one strip per output, the first on this controller's column, further
    /// ones on the next free columns. `num_leds` may then be omitted (180 until probed).
    /// Set for controllers found by discovery; opt in per controller in config.
    #[serde(default)]
    pub auto_layout: bool,
    /// Dead prefix: LEDs at the start of the wiring that are outside the column (the bit of
    /// strip before its tube). Realtime frames send them dark and draw the column above them.
    /// Applies to every strip of this controller that sets no `dead_leds` of its own.
    /// WLED's own effects (a built-in standby effect, the fault light) still light them.
    #[serde(default, skip_serializing_if = "is_zero")]
    pub dead_leds: usize,
    /// Runtime only: added by discovery (the device table or an mDNS find), not configured.
    /// When its MAC turns out to be a configured controller's, it is merged into that one.
    #[serde(skip)]
    pub discovered: bool,
}

fn is_zero(n: &usize) -> bool {
    *n == 0
}

/// LEDs on a typical column: one 3 m strip at 60 LEDs/m. Used when nothing else is known
/// (a controller found by discovery, before it reports its own count).
pub const DEFAULT_STRIP_LEDS: usize = 180;

/// One column's strip on a controller.
#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize, Serialize)]
pub struct StripConfig {
    /// Column number, 0-based, left to right.
    pub column: usize,
    /// All LEDs of the strip on the wire, the dead prefix included.
    pub leds: usize,
    /// The strip is wired top-down (serpentine): LED 0 is at the top of the column.
    #[serde(default)]
    pub reverse: bool,
    /// Dead prefix: the first `dead_leds` LEDs in wiring order (from LED 0, so the top for a
    /// `reverse` strip) are outside the column; realtime frames keep them dark.
    #[serde(default, skip_serializing_if = "is_zero")]
    pub dead_leds: usize,
}


impl WledController {
    /// The strips this controller drives, in LED order. `index` is the controller's position
    /// in the list, the column of the implicit single strip.
    pub fn strip_specs(&self, index: usize) -> Vec<StripConfig> {
        if self.strips.is_empty() {
            vec![StripConfig { column: index, leds: self.num_leds, reverse: false, dead_leds: self.dead_leds }]
        } else {
            self.strips
                .iter()
                .map(|s| StripConfig { dead_leds: if s.dead_leds == 0 { self.dead_leds } else { s.dead_leds }, ..s.clone() })
                .collect()
        }
    }

    /// Make the implicit column explicit: a controller without `strips` gets one strip on
    /// column `index`. After this its column no longer depends on its list position, so
    /// removing an earlier controller cannot renumber it.
    pub fn pin_column(&mut self, index: usize) {
        if self.strips.is_empty() {
            // the strip inherits the controller's `dead_leds` instead of copying it, so a
            // later change of the controller's value still applies
            self.strips = vec![StripConfig { column: index, leds: self.num_leds, ..Default::default() }];
        }
    }
}

/// Pin the implicit columns of every controller (see [`WledController::pin_column`]).
pub fn pin_columns(controllers: &mut [WledController]) {
    for (i, c) in controllers.iter_mut().enumerate() {
        c.pin_column(i);
    }
}

impl WledConfig {
    /// Fill in `num_leds` of multi-strip controllers and reject layouts that cannot work.
    pub fn normalize(&mut self) -> Result<(), String> {
        let e = &self.effects;
        for (state, fx) in [("standby", &e.standby), ("shout", &e.shout), ("fight", &e.fight), ("cooldown", &e.cooldown)] {
            for seg in &fx.segments {
                if let Some(b) = seg.blend.as_deref().filter(|b| blend_mode_id(b).is_none()) {
                    return Err(format!("wled.effects.{state}: unknown blend mode '{b}' (one of {})", BLEND_MODES.join(", ")));
                }
            }
        }
        let mut seen = std::collections::BTreeSet::new();
        for (i, c) in self.controllers.iter_mut().enumerate() {
            if !c.strips.is_empty() {
                if let Some(s) = c.strips.iter().find(|s| s.leds == 0) {
                    return Err(format!("wled controller {}: strip of column {} has 0 leds", c.ip, s.column));
                }
                let sum: usize = c.strips.iter().map(|s| s.leds).sum();
                if c.num_leds == 0 {
                    c.num_leds = sum;
                } else if c.num_leds != sum {
                    return Err(format!(
                        "wled controller {}: num_leds {} != sum of its strips ({sum})",
                        c.ip, c.num_leds
                    ));
                }
            } else if c.num_leds == 0 && c.auto_layout {
                c.num_leds = DEFAULT_STRIP_LEDS;
            } else if c.num_leds == 0 {
                return Err(format!("wled controller {}: num_leds (or strips) is required", c.ip));
            }
            for s in c.strip_specs(i) {
                if s.dead_leds >= s.leds {
                    return Err(format!(
                        "wled controller {}: column {} has dead_leds {} but only {} leds",
                        c.ip, s.column, s.dead_leds, s.leds
                    ));
                }
                if !seen.insert(s.column) {
                    return Err(format!("wled: column {} is driven by more than one strip", s.column));
                }
            }
        }
        if let (Some(n), Some(&max)) = (self.columns, seen.iter().next_back()) {
            if max >= n {
                return Err(format!("wled: column {max} but columns is {n}"));
            }
        }
        // Resolve list-index columns once, here, so later removals cannot shift them.
        pin_columns(&mut self.controllers);
        Ok(())
    }
}

/// Lowest column no strip of `controllers` drives, or `None` when `configured` columns are all taken.
/// Without `configured` the arena can grow, so there is always a free column.
pub fn next_free_column(controllers: &[WledController], configured: Option<usize>) -> Option<usize> {
    let used: std::collections::BTreeSet<usize> = controllers
        .iter()
        .enumerate()
        .flat_map(|(i, c)| c.strip_specs(i))
        .map(|s| s.column)
        .collect();
    let free = (0..).find(|c| !used.contains(c))?;
    match configured {
        Some(n) if free >= n => None,
        _ => Some(free),
    }
}

/// Columns in the arena for `controllers`: `configured` or the highest column + 1.
pub fn columns_total(controllers: &[WledController], configured: Option<usize>) -> usize {
    let used = controllers
        .iter()
        .enumerate()
        .flat_map(|(i, c)| c.strip_specs(i))
        .map(|s| s.column + 1)
        .max()
        .unwrap_or(0);
    used.max(configured.unwrap_or(0))
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct WledEffects {
    /// STANDBY: minor ambient light: `realtime` (default, the brain's breath `led::standby`) or a built-in WLED effect. Old name: `idle`.
    pub standby: WledEffect,
    /// Master brightness (0..255) of the STANDBY light, applied on top of `standby`.
    #[serde(default = "default_standby_brightness")]
    pub standby_brightness: u8,
    /// SHOUT: energy bar + shout meter (UDP realtime). Old name: `warming`.
    pub shout: WledEffect,
    pub fight: WledEffect,
    pub cooldown: WledEffect,
}

/// A WLED effect description. `effect` and `palette` may be a name (resolved
/// against the device's own effect/palette list) or a numeric WLED id.
/// Everything except `effect` is optional and falls back to WLED defaults.
#[derive(Debug, Clone, Default, Deserialize, Serialize, PartialEq)]
#[serde(default)]
pub struct WledEffect {
    pub effect: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub palette: Option<String>,
    /// Effect speed (WLED `sx`)
    #[serde(skip_serializing_if = "Option::is_none")]
    pub speed: Option<u8>,
    /// Effect intensity (WLED `ix`)
    #[serde(skip_serializing_if = "Option::is_none")]
    pub intensity: Option<u8>,
    /// Master brightness (WLED `bri`)
    #[serde(skip_serializing_if = "Option::is_none")]
    pub brightness: Option<u8>,
    /// Transition time in 100ms units (WLED `transition`)
    #[serde(skip_serializing_if = "Option::is_none")]
    pub transition: Option<u16>,
    /// Segment colors (WLED `col`), up to 3 RGB triples
    #[serde(skip_serializing_if = "Option::is_none")]
    pub colors: Option<Vec<[u8; 3]>>,
    /// Overlaid segments (WLED 16+): when non-empty the effect is these layers, bottom first,
    /// all over the same LED range (each strip of a controller gets its own copy). The fields
    /// above except `brightness` (global) and `transition` are then ignored. See docs/LEDS.md.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub segments: Vec<WledSegment>,
    /// Single-segment look used when the controller runs WLED older than 16 (no blend modes).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fallback: Option<Box<WledEffect>>,
}

/// One overlaid WLED segment layer.
#[derive(Debug, Clone, Default, Deserialize, Serialize, PartialEq)]
#[serde(default)]
pub struct WledSegment {
    /// Effect name or numeric id (like `WledEffect::effect`).
    pub effect: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub palette: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub speed: Option<u8>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub intensity: Option<u8>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub colors: Option<Vec<[u8; 3]>>,
    /// Segment brightness (WLED seg `bri`)
    #[serde(skip_serializing_if = "Option::is_none")]
    pub brightness: Option<u8>,
    /// Blend mode against the layers below: a name (see [`blend_mode_id`]) or a number.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub blend: Option<String>,
}

/// WLED 16 segment blend modes (`bm`), in firmware order (FX.h `blendMode`; FX_fcn.cpp
/// `case 6` is multiply, `case 16` stencil).
pub const BLEND_MODES: [&str; 17] = [
    "normal", "bottom", "add", "subtract", "difference", "average", "multiply", "divide",
    "lighten", "darken", "screen", "overlay", "hardlight", "softlight", "dodge", "burn", "stencil",
];

/// `bm` for a blend mode name (case-insensitive; "top" = "normal") or a number 0..=16.
pub fn blend_mode_id(name: &str) -> Option<u8> {
    let n = name.trim().to_lowercase();
    if let Ok(i) = n.parse::<u8>() {
        return (usize::from(i) < BLEND_MODES.len()).then_some(i);
    }
    let n = if n == "top" { "normal" } else { n.as_str() }.to_string();
    BLEND_MODES.iter().position(|m| *m == n).map(|i| i as u8)
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(default)]
pub struct TasmotaConfig {
    pub plugs: Vec<TasmotaPlug>,
}

impl Default for TasmotaConfig {
    fn default() -> Self {
        TasmotaConfig { plugs: vec![] }
    }
}
#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct TasmotaPlug {
    pub ip: String,
    pub name: String,
    /// Arena states (case-insensitive: off, standby, shout, fight, cooldown; the old
    /// names suspended, idle, warming still work) during which this plug is ON; it is
    /// OFF in every other state. Empty (default) = never turned on by the game; the plug
    /// is only switched off when the arena goes STANDBY/OFF.
    #[serde(default)]
    pub on_states: Vec<String>,
}

/// Fused presence detection (services/presence.rs). Every key is optional.
#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
#[serde(default)]
pub struct PresenceConfig {
    /// Master switch for the automatic presence service (API-driven presence still works).
    pub enabled: bool,
    /// Mic: required dB above the adaptive noise floor (near-field gate).
    pub mic_margin_db: f32,
    /// Mic: extra margin while our own speakers play.
    pub mic_playback_margin_db: f32,
    /// Mic: VAD probability required for a frame to count.
    pub mic_vad_threshold: f32,
    /// Punch: evidence units one punch is worth (before the source weight).
    pub punch_units: f32,
    /// Radar: evidence units per `StationRadar` event while the station reports a target
    /// (those events come at most every 500 ms). The thresholds live on the station's own
    /// presence bool; the energies are not used.
    pub radar_units: f32,
    /// Per-source multiplier on evidence. Unknown sources (radar, motion...) use
    /// `default_weight`.
    pub source_weights: std::collections::HashMap<String, f32>,
    pub default_weight: f32,
    /// Accumulated evidence (weighted evidence-seconds) needed to enter.
    pub enter_threshold: f32,
    /// Accumulator leak, evidence-seconds per second. Must exceed the rate at
    /// which background noise leaks past the gate; this is what rejects bursts.
    pub decay_per_sec: f32,
    /// Accumulator cap (bounds how long a burst of evidence lingers).
    pub max_score: f32,
    /// Seconds without any evidence before leaving.
    pub leave_timeout_sec: f32,
    /// Dashboard "no sensor" switch: ignore the station radar (one that answers but is wrong,
    /// e.g. it keeps seeing a static object). Voice and punches wake the arena.
    pub no_sensor: bool,
    /// Leave timeout while the radar is not used (the switch is on or the station does not
    /// answer): seconds without voice or a punch before going back to STANDBY.
    pub no_sensor_leave_timeout_sec: f32,
    /// Mic counts as presence evidence while the radar is trusted. Off by default: at a party the
    /// room is never quiet, so the radar (and punches) decide; voice counts only without the radar.
    pub mic_with_radar: bool,
    /// Seconds without a radar report (the station sends one at least every 500 ms) after which
    /// the radar is not trusted and voice counts again, as if the station did not answer.
    pub radar_stale_sec: f32,
    /// Mic: the room baseline is this percentile (0..1) of the band level over the last
    /// `mic_baseline_window_sec`; a frame also needs `mic_baseline_margin_db` over it. Unlike the
    /// noise floor (which follows the quiet gaps), it sits at the level of steady music or crowd.
    pub mic_baseline_percentile: f32,
    pub mic_baseline_window_sec: f32,
    /// 0 turns the baseline check off.
    pub mic_baseline_margin_db: f32,
}

impl Default for PresenceConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            mic_margin_db: 10.0,
            mic_playback_margin_db: 8.0,
            mic_vad_threshold: 0.5,
            punch_units: 1.0,
            radar_units: 0.5,
            source_weights: [
                ("mic".to_string(), 1.0),
                ("punch".to_string(), 1.0),
                ("radar".to_string(), 1.0),
            ]
                .into_iter()
                .collect(),
            default_weight: 1.0,
            enter_threshold: 1.0,
            decay_per_sec: 0.2,
            max_score: 2.0,
            leave_timeout_sec: 60.0,
            no_sensor: false,
            no_sensor_leave_timeout_sec: 30.0,
            mic_with_radar: false,
            radar_stale_sec: 5.0,
            mic_baseline_percentile: 0.3,
            mic_baseline_window_sec: 30.0,
            mic_baseline_margin_db: 8.0,
        }
    }
}

/// Daily schedule: the game is active only inside the configured windows.
#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Default)]
pub struct ScheduleConfig {
    /// When false the schedule is ignored and the game is always active.
    #[serde(default)]
    pub enabled: bool,
    #[serde(default)]
    pub windows: Vec<ScheduleWindow>,
}

/// One on-period. Times are local "HH:MM". If `end` <= `start` the window
/// wraps past midnight. Empty `days` means every day (day of the start time).
#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
pub struct ScheduleWindow {
    #[serde(default)]
    pub days: Vec<String>,
    pub start: String,
    pub end: String,
}

impl Config {
    /// Config from stored sections (services/config_store.rs): serde defaults, then the sections,
    /// then `BRAIN_*` env on top.
    pub fn from_sections(
        sections: &serde_json::Map<String, serde_json::Value>,
    ) -> Result<Self, Box<figment::Error>> {
        Self::from_sources(Figment::from(Serialized::defaults(sections)).merge(Env::prefixed("BRAIN_")))
    }

    /// Config from the YAML file `path` (a missing file means defaults) and `BRAIN_*` env, then `overrides`: dotted keys
    /// (`audio.shout_margin_db`) with YAML scalar values, applied last. Used by `eval-wav`.
    pub fn load_with(
        path: &std::path::Path,
        overrides: &[(String, serde_yaml::Value)],
    ) -> Result<Self, Box<figment::Error>> {
        let mut user = Figment::from(Yaml::file(path)).merge(Env::prefixed("BRAIN_"));
        for (k, v) in overrides {
            user = user.merge(Serialized::default(k, v));
        }
        Self::from_sources(user)
    }

    /// Defaults overlaid with `user` (YAML + env). A WLED effect the user configures replaces
    /// the default effect as a whole: merging key by key leaked defaults the user left out
    /// (e.g. the default idle `palette: ocean` under an idle effect with no palette).
    fn from_sources(user: Figment) -> Result<Self, Box<figment::Error>> {
        let mut cfg: Config = Figment::new()
            .merge(Serialized::defaults(Self::default()))
            .merge(user.clone())
            .extract()
            .map_err(Box::new)?;
        // A state's pre-rework key (`idle` for `standby`, ...) is read too: ArenaState::LEGACY_NAMES.
        for (state, slot) in [
            (ArenaState::Standby, &mut cfg.wled.effects.standby),
            (ArenaState::Shout, &mut cfg.wled.effects.shout),
            (ArenaState::Fight, &mut cfg.wled.effects.fight),
            (ArenaState::Cooldown, &mut cfg.wled.effects.cooldown),
        ] {
            let keys = std::iter::once(state.key()).chain(state.legacy_key().map(str::to_string));
            if let Some(path) = keys.map(|k| format!("wled.effects.{k}")).find(|p| user.find_value(p).is_ok()) {
                *slot = user.extract_inner(&path).map_err(Box::new)?;
            }
        }
        cfg.wled
            .normalize()
            .map_err(|e| Box::new(figment::Error::from(e)))?;
        Ok(cfg)
    }
}

#[cfg(test)]
mod load_tests {
    use super::*;

    const REAL_YAML: &str = include_str!("../config.yaml");

    /// `config.yaml` (the seed of every new database) spells out the built-in defaults: a value
    /// changed in one must change in the other. Floats compare to 4 significant digits (the YAML
    /// writes 1000/30 as 33.3333).
    #[test]
    fn config_yaml_matches_the_built_in_defaults() {
        fn diff(path: &str, a: &serde_json::Value, b: &serde_json::Value, out: &mut Vec<String>) {
            use serde_json::Value::*;
            match (a, b) {
                (Object(x), Object(y)) => {
                    for k in x.keys().chain(y.keys().filter(|k| !x.contains_key(*k))) {
                        diff(&format!("{path}.{k}"), x.get(k).unwrap_or(&Null), y.get(k).unwrap_or(&Null), out);
                    }
                }
                (Number(x), Number(y)) => {
                    let (x, y) = (x.as_f64().unwrap(), y.as_f64().unwrap());
                    if (x - y).abs() > 1e-4 * x.abs().max(y.abs()).max(1.0) {
                        out.push(format!("{path}: default {x} vs yaml {y}"));
                    }
                }
                _ if a != b => out.push(format!("{path}: default {a} vs yaml {b}")),
                _ => {}
            }
        }
        // As a seeded database loads it: the YAML sections over the defaults (services/config_store.rs).
        let sections: serde_json::Value = serde_yaml::from_str(REAL_YAML).unwrap();
        let yaml = Config::from_sections(sections.as_object().unwrap()).unwrap();
        let mut out = Vec::new();
        diff("", &serde_json::to_value(Config::default()).unwrap(), &serde_json::to_value(yaml).unwrap(), &mut out);
        assert!(out.is_empty(), "config.yaml and Config::default() disagree:\n{}", out.join("\n"));
    }

    /// The open choices for 7.12 as the simulator's "Save my picks" writes them into config.yaml (`picks_core.js` brainEntries: one
    /// `punch_fx` line, a YAML flow map of the changed keys): the brain reads them as punch look pairs, none skipped.
    #[test]
    fn the_picked_punch_fx_line_reaches_the_punch_look() {
        let yaml = "led:\n  punch_fx: {rise_shape: 2, flash_guard: 1, flash_guard_amp: 0.5, flash_guard_per_sec: 3}  # my pick (default {}; added)\n";
        let cfg = Config::from_sources(Figment::from(Yaml::string(yaml))).unwrap();
        let (ok, bad) = cfg.led.punch_fx_pairs();
        assert!(bad.is_empty(), "skipped {bad:?}");
        let mut ok: Vec<(String, f32)> = ok;
        ok.sort_by(|a, b| a.0.cmp(&b.0));
        assert_eq!(ok, vec![("flash_guard".into(), 1.0), ("flash_guard_amp".into(), 0.5), ("flash_guard_per_sec".into(), 3.0), ("rise_shape".into(), 2.0)]);
        assert!(Config::default().led.punch_fx.is_empty(), "no punch_fx by default: Yarden's look");
    }

    /// Punch v2 (docs/LEDS.md): the line Yarden's favourite look would be, and wrong-typed values reported as bad, not a panic.
    #[test]
    fn the_punch_v2_line_reaches_the_punch_look() {
        let yaml = "led:\n  punch_fx: {v2: 1, rise_shape: 2, v2_hold: 50}\n";
        let cfg = Config::from_sources(Figment::from(Yaml::string(yaml))).unwrap();
        let (mut ok, bad) = cfg.led.punch_fx_pairs();
        assert!(bad.is_empty(), "skipped {bad:?}");
        ok.sort_by(|a, b| a.0.cmp(&b.0));
        assert_eq!(ok, vec![("rise_shape".into(), 2.0), ("v2".into(), 1.0), ("v2_hold".into(), 50.0)]);
        let yaml = "led:\n  punch_fx: {v2: \"yes\", v2_hold: null, v2_fade: [1, 2], v2_nope: 1, v2_low: 0.4}\n";
        let cfg = Config::from_sources(Figment::from(Yaml::string(yaml))).unwrap();
        let (ok, mut bad) = cfg.led.punch_fx_pairs();
        bad.sort();
        assert_eq!(ok, vec![("v2_low".to_string(), 0.4)], "only the good number applies");
        assert!(bad.len() >= 3, "the wrong-typed and unknown keys are reported: {bad:?}");
    }

    /// 8.12: Punch v2 is the default punch. The station's config.yaml must not switch it off (no `v2` key in its punch_fx line), and the one line that does ({v2: 0}) reaches the renderer.
    #[test]
    fn the_station_config_leaves_punch_v2_on_and_v2_0_reaches_the_look() {
        let cfg = Config::from_sources(Figment::from(Yaml::string(REAL_YAML))).unwrap();
        let (ok, bad) = cfg.led.punch_fx_pairs();
        assert!(bad.is_empty(), "config.yaml punch_fx skipped {bad:?}");
        assert!(!ok.iter().any(|(k, _)| k == "v2"), "config.yaml must not set `v2` (the built-in default, on, applies): {ok:?}");
        let off = Config::from_sources(Figment::from(Yaml::string("led:\n  punch_fx: {v2: 0}\n"))).unwrap();
        assert_eq!(off.led.punch_fx_pairs().0, vec![("v2".to_string(), 0.0)]);
    }

    #[test]
    fn configured_effect_replaces_default_not_merges() {
        let cfg = Config::from_sources(Figment::from(Yaml::string(REAL_YAML))).unwrap();
        let idle = &cfg.wled.effects.standby;
        // STANDBY is the brain's realtime breath (6.12): no WLED overlay, no fallback
        assert_eq!((idle.effect.as_str(), idle.segments.len(), idle.fallback.is_none()), ("realtime", 0, true));
        assert_eq!(idle.palette, None, "default ocean palette must not leak");
        // config.yaml and the built-in defaults describe the same idle look
        assert_eq!(*idle, Config::default().wled.effects.standby);
        // an effect absent from the YAML keeps its default
        let cfg = Config::from_sources(Figment::from(Yaml::string("wled:\n  effects:\n    idle:\n      effect: Fade\n"))).unwrap();
        assert_eq!(cfg.wled.effects.cooldown, Config::default().wled.effects.cooldown);
        assert_eq!(cfg.wled.effects.standby.palette, None);
        // a configured idle replaces the default overlay and fallback as a whole
        assert!(cfg.wled.effects.standby.segments.is_empty());
        assert!(cfg.wled.effects.standby.fallback.is_none());
    }

    /// 0da: the new scoring defaults, and the pre-0da keys as aliases (only when customised).
    #[test]
    fn arena_defaults_and_legacy_aliases() {
        let d = ArenaConfig::default();
        assert_eq!((d.shout_bar_size, d.fight_bar_size, d.energy_decay_per_sec, d.shout_points_per_sec), (1000.0, 1000.0, 200.0, 100.0));
        assert_eq!((d.shout_strong_max_mult, d.punch_strong_max_mult, d.punch_ref_power), (2.0, 5.0, 20.0));
        assert!((d.punch_points - 33.333).abs() < 0.01);
        assert_eq!((d.fight_duration_sec, d.fight_inactivity_timeout_sec, d.cooldown_duration_sec), (180, 30, 30));

        // The old seeded defaults must not shrink the new bar.
        let cfg = load("arena:\n  warming_energy_threshold: 100.0\n  energy_decay_rate: 0.5\n  shout_energy_multiplier: 10.0\n  fight_duration_sec: 120\n").unwrap();
        assert_eq!((cfg.arena.shout_bar_size, cfg.arena.fight_bar_size, cfg.arena.energy_decay_per_sec), (1000.0, 1000.0, 200.0));
        assert_eq!(cfg.arena.fight_duration_sec, 120);
        // A customised old key still counts, a new key wins over it.
        let cfg = load("arena:\n  warming_energy_threshold: 400.0\n  energy_decay_rate: 2.0\n").unwrap();
        assert_eq!((cfg.arena.shout_bar_size, cfg.arena.fight_bar_size, cfg.arena.energy_decay_per_sec), (400.0, 400.0, 2.0));
        let cfg = load("arena:\n  warming_energy_threshold: 400.0\n  energy_bar_size: 800.0\n").unwrap();
        assert_eq!((cfg.arena.shout_bar_size, cfg.arena.fight_bar_size), (800.0, 800.0));
    }

    /// 6.12: the shared `energy_bar_size` (still in stored databases) fills both per-stage sizes where they are absent (at
    /// their default); a customised per-stage size wins.
    #[test]
    fn energy_bar_size_fills_the_missing_stage_sizes() {
        let cfg = load("arena:\n  energy_bar_size: 1500\n").unwrap();
        assert_eq!((cfg.arena.shout_bar_size, cfg.arena.fight_bar_size), (1500.0, 1500.0));
        let cfg = load("arena:\n  energy_bar_size: 1500\n  shout_bar_size: 800\n").unwrap();
        assert_eq!((cfg.arena.shout_bar_size, cfg.arena.fight_bar_size), (800.0, 1500.0));
        let cfg = load("arena:\n  energy_bar_size: 1500\n  shout_bar_size: 700\n  fight_bar_size: 2000\n").unwrap();
        assert_eq!((cfg.arena.shout_bar_size, cfg.arena.fight_bar_size), (700.0, 2000.0));
        let cfg = load("arena:\n  shout_bar_size: 700\n").unwrap();
        assert_eq!((cfg.arena.shout_bar_size, cfg.arena.fight_bar_size), (700.0, 1000.0));
        // the database store hands the section over as JSON
        let a: Config = serde_json::from_value(serde_json::json!({"arena": {"energy_bar_size": 600.0, "fight_bar_size": 900.0}})).unwrap();
        assert_eq!((a.arena.shout_bar_size, a.arena.fight_bar_size), (600.0, 900.0));
    }

    /// `ARENA_LEGACY_KEYS` (dropped from the tuning store on save) is exactly the set the loader
    /// knows: three keys are migrated into current keys, the rest are accepted and ignored.
    #[test]
    fn legacy_arena_keys_are_migrated_or_ignored() {
        let migrated = [("energy_bar_size", "shout_bar_size"), ("energy_bar_size", "fight_bar_size"),
            ("warming_energy_threshold", "shout_bar_size"), ("energy_decay_rate", "energy_decay_per_sec")];
        let ignored = ["shout_energy_multiplier", "warming_timeout_sec"];
        let mut known: Vec<&str> = migrated.iter().map(|(old, _)| *old).chain(ignored).collect();
        known.sort_unstable();
        known.dedup();
        let mut listed = ARENA_LEGACY_KEYS.to_vec();
        listed.sort_unstable();
        assert_eq!(listed, known);

        let defaults = serde_json::to_value(ArenaConfig::default()).unwrap();
        for (old, new) in migrated {
            let cfg = load(&format!("arena:\n  {old}: 7.0\n")).unwrap();
            assert_eq!(serde_json::to_value(&cfg.arena).unwrap()[new], 7.0, "{old} -> {new}");
        }
        for old in ignored {
            let cfg = load(&format!("arena:\n  {old}: 7.0\n")).unwrap();
            assert_eq!(serde_json::to_value(&cfg.arena).unwrap(), defaults, "{old} is ignored");
        }
    }

    /// Config stored before the state rework: `warming_timeout_sec` is ignored, the effects
    /// under their old names `idle` / `warming` land in `standby` / `shout`.
    #[test]
    fn pre_rework_config_still_loads() {
        let cfg = load(
            "arena:\n  warming_timeout_sec: 120\nwled:\n  effects:\n    idle: {effect: Fade}\n    warming: {effect: realtime, speed: 7}\n",
        )
        .unwrap();
        assert_eq!(cfg.wled.effects.standby.effect, "Fade");
        assert_eq!(cfg.wled.effects.shout.speed, Some(7));
        assert_eq!(cfg.wled.effects.standby_brightness, default_standby_brightness());
        assert_eq!(cfg.arena.fault_grace_sec, default_fault_grace_sec());
        // the new names win when both are present
        let cfg = load("wled:\n  effects:\n    idle: {effect: Fade}\n    standby: {effect: Solid}\n    standby_brightness: 12\n").unwrap();
        assert_eq!(cfg.wled.effects.standby.effect, "Solid");
        assert_eq!(cfg.wled.effects.standby_brightness, 12);
    }

    #[test]
    fn blend_mode_names_and_validation() {
        assert_eq!(blend_mode_id("multiply"), Some(6));
        assert_eq!(blend_mode_id("Multiply"), Some(6));
        assert_eq!(blend_mode_id("normal"), Some(0));
        assert_eq!(blend_mode_id("top"), Some(0));
        assert_eq!(blend_mode_id("16"), Some(16));
        assert_eq!(blend_mode_id("17"), None);
        assert_eq!(blend_mode_id("nope"), None);
        let bad = "wled:\n  effects:\n    idle:\n      effect: Solid\n      segments:\n        - {effect: Fade, blend: nope}\n";
        assert!(load(bad).is_err());
    }

    fn load(yaml: &str) -> Result<Config, Box<figment::Error>> {
        Config::from_sources(Figment::from(Yaml::string(yaml)))
    }

    #[test]
    fn legacy_controller_is_one_strip_in_its_own_column() {
        let cfg = load("wled:\n  controllers:\n    - {ip: a, num_leds: 180}\n    - {ip: b, num_leds: 90}\n").unwrap();
        let strip = StripConfig { column: 1, leds: 90, reverse: false, dead_leds: 0 };
        assert_eq!(cfg.wled.controllers[1].strip_specs(1), vec![strip]);
        assert_eq!(columns_total(&cfg.wled.controllers, cfg.wled.columns), 2);
    }

    #[test]
    fn multi_strip_controller_derives_num_leds_and_columns() {
        let cfg = load("wled:\n  controllers:\n    - ip: a\n      strips: [{column: 0, leds: 180}, {column: 1, leds: 180, reverse: true}]\n    - {ip: b, num_leds: 180}\n");
        // controller b is implicitly column 1, which a already drives
        assert!(cfg.unwrap_err().to_string().contains("column 1"));
        let cfg = load("wled:\n  controllers:\n    - ip: a\n      strips: [{column: 0, leds: 180}, {column: 1, leds: 180, reverse: true}]\n    - ip: b\n      strips: [{column: 2, leds: 180}]\n").unwrap();
        assert_eq!(cfg.wled.controllers[0].num_leds, 360);
        assert!(cfg.wled.controllers[0].strips[1].reverse);
        assert_eq!(columns_total(&cfg.wled.controllers, cfg.wled.columns), 3);
    }

    #[test]
    fn normalize_pins_implicit_columns() {
        let cfg = load("wled:\n  controllers:\n    - {ip: a, num_leds: 90}\n    - {ip: b, num_leds: 180}\n").unwrap();
        let strip = |column, leds| StripConfig { column, leds, reverse: false, dead_leds: 0 };
        assert_eq!(cfg.wled.controllers[0].strips, vec![strip(0, 90)]);
        assert_eq!(cfg.wled.controllers[1].strips, vec![strip(1, 180)]);
    }

    #[test]
    fn dead_leds_per_controller_and_per_strip() {
        let cfg = load("wled:\n  controllers:\n    - {ip: a, num_leds: 180, dead_leds: 7}\n    - ip: b\n      dead_leds: 3\n      strips: [{column: 1, leds: 90}, {column: 2, leds: 90, dead_leds: 5}]\n").unwrap();
        let dead = |c: &WledController, i| c.strip_specs(i).iter().map(|s| s.dead_leds).collect::<Vec<_>>();
        assert_eq!(dead(&cfg.wled.controllers[0], 0), vec![7]);
        assert_eq!(dead(&cfg.wled.controllers[1], 1), vec![3, 5], "a strip's own value wins over the controller's");
        // the pinned strip inherits, so a later change of the controller's value applies
        let mut a = cfg.wled.controllers[0].clone();
        assert_eq!(a.strips[0].dead_leds, 0);
        a.dead_leds = 9;
        assert_eq!(dead(&a, 0), vec![9]);
        let all_dead = load("wled:\n  controllers:\n    - {ip: a, num_leds: 10, dead_leds: 10}\n");
        assert!(all_dead.unwrap_err().to_string().contains("dead_leds 10"));
    }

    #[test]
    fn auto_layout_controller_needs_only_an_ip() {
        let cfg = load("wled:\n  controllers:\n    - {ip: a, auto_layout: true}\n").unwrap();
        assert_eq!(cfg.wled.controllers[0].num_leds, DEFAULT_STRIP_LEDS);
        assert!(cfg.wled.controllers[0].auto_layout);
        assert!(load("wled:\n  controllers:\n    - {ip: a}\n").is_err());
    }

    #[test]
    fn invalid_strip_layouts_are_rejected() {
        let sum = load("wled:\n  controllers:\n    - {ip: a, num_leds: 100, strips: [{column: 0, leds: 60}, {column: 1, leds: 60}]}\n");
        assert!(sum.unwrap_err().to_string().contains("sum of its strips"));
        let dup = load("wled:\n  controllers:\n    - {ip: a, strips: [{column: 0, leds: 60}, {column: 0, leds: 60}]}\n");
        assert!(dup.unwrap_err().to_string().contains("column 0"));
        let beyond = load("wled:\n  columns: 4\n  controllers:\n    - {ip: a, strips: [{column: 4, leds: 60}]}\n");
        assert!(beyond.is_err());
        assert!(load("wled:\n  controllers:\n    - {ip: a}\n").is_err());
        let five = load("wled:\n  columns: 5\n  controllers:\n    - {ip: a, num_leds: 180}\n").unwrap();
        assert_eq!(columns_total(&five.wled.controllers, five.wled.columns), 5);
    }
}
