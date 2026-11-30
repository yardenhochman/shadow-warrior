# 0003 Config defaults

Date: 2026-11-30. Status: accepted. Enforced by `config::load_tests::config_yaml_matches_the_built_in_defaults`.

- Each config section has `#[serde(default)]` and a single `impl Default` next to its struct. That impl
  is the one source of default values. `Config` derives `Default`.
- `brain-rs/config.yaml` seeds every new database and spells out those same defaults. If one of them
  changes, change the other as well, or the test fails.
- API request shapes take their defaults from the config. For example, the optional keys of
  `GameTunables` read `AudioConfig::default()`.
- Config keys that nothing reads get deleted. Stored databases may still contain them, and loading
  ignores unknown keys.
