//! WledManager tests (kept out of wled_manager.rs so the manager stays readable).
use super::*;
use crate::config::Config;
use crate::core::status_registry::StatusRegistry;
use crate::core::EventBus;
use crate::services::database_manager::DatabaseManager;
use crate::led::presets::PresetId;
use crate::test_util::{dead_addr, mock_http};

async fn wait_connected(reg: &StatusRegistry, addr: &str, want: bool) -> bool {
    for _ in 0..100 {
        if reg
            .snapshot()
            .wled
            .get(addr)
            .is_some_and(|d| d.connected == want)
        {
            return true;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    false
}

/// Failing controller -> disconnected after N failures; device coming back
/// -> reconnected. Registry fed from the real bus.
#[tokio::test]
async fn http_failures_disconnect_and_success_reconnects() {
    let config = Config::default();
    let db = Arc::new(DatabaseManager::new("sqlite::memory:").await.unwrap());
    let bus: SharedEventBus = Arc::new(EventBus::new(100));
    let reg = Arc::new(StatusRegistry::new());
    reg.spawn(&bus);
    tokio::task::yield_now().await;
    let wled = WledManager::new(config.wled.clone(), db, bus.clone());

    let (addr, routes, _) =
        mock_http(&[("*", 200, "{}"), ("GET /json/effects", 200, r#"["Solid"]"#)]).await;
    wled.set_controllers_for_test(&[&addr]).await;
    let fx = WledEffect {
        effect: "solid".into(),
        ..Default::default()
    };

    assert_eq!(wled.apply_effect(&fx).await.unwrap(), 1);
    assert!(wait_connected(&reg, &addr, true).await);

    // device starts failing (HTTP 500): below the threshold stays connected
    routes.lock().await.insert("*".into(), (500, "{}".into()));
    for _ in 0..health::FAIL_THRESHOLD - 1 {
        wled.apply_effect(&fx).await.unwrap();
    }
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert!(reg.snapshot().wled[&addr].connected);
    wled.apply_effect(&fx).await.unwrap();
    assert!(wait_connected(&reg, &addr, false).await);
    let d = reg.snapshot().wled[&addr].clone();
    assert!(d.error_count >= health::FAIL_THRESHOLD as u64);
    assert!(d.disconnect_reason.is_some());

    // recovery
    routes.lock().await.insert("*".into(), (200, "{}".into()));
    wled.apply_effect(&fx).await.unwrap();
    assert!(wait_connected(&reg, &addr, true).await);
    assert!(reg.snapshot().wled[&addr].disconnect_reason.is_none());
}

/// A controller adopted at runtime gets the current state's effect resolved like any
/// other (device list, then protocol table), not through a stale private id table.
#[tokio::test]
async fn reapply_after_add_resolves_effect_by_device_list() {
    let mut config = Config::default();
    config.wled.effects.cooldown = WledEffect { effect: "Fire 2012".into(), ..Default::default() };
    let db = Arc::new(DatabaseManager::new("sqlite::memory:").await.unwrap());
    let bus: SharedEventBus = Arc::new(EventBus::new(100));
    let wled = Arc::new(WledManager::new(config.wled.clone(), db, bus));
    let (addr, _routes, seen) = mock_http(&[
        ("*", 200, "{}"),
        ("GET /json/effects", 200, r#"["Solid","Blink","Fire 2012"]"#),
    ])
    .await;
    wled.set_controllers_for_test(&[&addr]).await;
    *wled.current_state.write().await = ArenaState::Cooldown;
    wled.effect_cache.write().await.extend(["Solid", "Blink", "Fire 2012"].map(String::from));

    wled.apply_desired().await;
    wait_for_post(&seen).await;

    let seen = seen.lock().await;
    let post = seen.iter().find(|r| r.starts_with("POST /json/state")).expect("state posted");
    assert!(post.contains(r#""fx":2"#), "fx must be the device index of Fire 2012: {post}");
}

const INFO_16: &str = include_str!("fixtures/info_16_0_1.json");
const INFO_0: &str = include_str!("fixtures/info_0_15_4.json");

async fn idle_manager(info: &str, strips: usize) -> (WledManager, crate::test_util::Seen) {
    // the HTTP standby path: the built-in WLED look (the default standby is the realtime breath since 6.12)
    let mut config = Config::default();
    config.wled.effects.standby = crate::config::legacy_standby_effect();
    let db = Arc::new(DatabaseManager::new("sqlite::memory:").await.unwrap());
    let bus: SharedEventBus = Arc::new(EventBus::new(100));
    let wled = WledManager::new(config.wled.clone(), db, bus);
    let (addr, _routes, seen) = mock_http(&[
        ("*", 200, "{}"),
        ("GET /json/info", 200, info),
        ("GET /json/effects", 200, r#"["Solid","Blink","Breathe","Wipe","Wipe Random","Random Colors","Sweep","Dynamic","Colorloop","Rainbow","Scan","Scan Dual","Fade"]"#),
    ])
    .await;
    wled.set_controllers_for_test(&[&addr]).await;
    if let Some(ver) = serde_json::from_str::<serde_json::Value>(info).ok().and_then(|v| v["ver"].as_str().map(String::from)) {
        wled.versions.lock().unwrap().insert(addr.clone(), ver);
    }
    if strips > 0 {
        let mut c = wled.controllers.write().await;
        c[0].strips = (0..strips).map(|i| StripConfig { column: i, leds: 180, reverse: false, dead_leds: 0 }).collect();
        c[0].num_leds = 180 * strips;
    }
    (wled, seen)
}

async fn last_state_post(seen: &crate::test_util::Seen) -> serde_json::Value {
    let seen = seen.lock().await;
    let post = seen.iter().rev().find(|r| r.starts_with("POST /json/state")).expect("state posted");
    serde_json::from_str(&post[post.find("\r\n\r\n").unwrap() + 4..]).unwrap()
}

#[tokio::test]
async fn idle_posts_overlaid_segments_to_a_wled_16_controller() {
    let (wled, seen) = idle_manager(INFO_16, 0).await;
    wled.set_state_effect(ArenaState::Standby).await.unwrap();
    let p = last_state_post(&seen).await;
    let seg = p["seg"].as_array().unwrap();
    assert_eq!(seg[0]["fx"], 0);
    assert_eq!(seg[0]["bm"], 0);
    assert_eq!(seg[1]["fx"], 12, "Fade by device index");
    assert_eq!(seg[1]["bm"], 6);
    assert_eq!(seg[1]["sx"], 45);
    assert_eq!((seg[1]["start"].as_u64(), seg[1]["stop"].as_u64()), (Some(0), Some(10)));
}

#[tokio::test]
async fn idle_overlay_covers_every_strip_of_a_controller() {
    let (wled, seen) = idle_manager(INFO_16, 2).await;
    wled.set_state_effect(ArenaState::Standby).await.unwrap();
    let p = last_state_post(&seen).await;
    let seg = p["seg"].as_array().unwrap();
    assert_eq!(seg.len(), 16, "4 layers + removal of ids 4..=15");
    assert_eq!((seg[2]["id"].as_u64(), seg[2]["start"].as_u64(), seg[2]["stop"].as_u64()), (Some(2), Some(180), Some(360)));
    assert_eq!((seg[3]["id"].as_u64(), seg[3]["bm"].as_u64()), (Some(3), Some(6)));
}

#[tokio::test]
async fn pre_16_controller_gets_the_single_segment_fallback() {
    let (wled, seen) = idle_manager(INFO_0, 0).await;
    wled.set_state_effect(ArenaState::Standby).await.unwrap();
    let p = last_state_post(&seen).await;
    assert_eq!(p["bri"], 110, "standby_brightness overrides the fallback's own");
    let seg = p["seg"].as_array().unwrap();
    let seg0 = seg.iter().find(|s| s["id"] == 0 && s.get("fx").is_some()).unwrap();
    assert_eq!(seg0["sx"], 48);
    assert!(seg.iter().all(|s| s["bm"] != 6), "no multiply layer on 0.15.4");
    assert!(seg.iter().filter(|s| s["id"] != 0).all(|s| s["stop"] == 0));
}

#[tokio::test]
async fn leaving_idle_for_cooldown_removes_the_multiply_layer() {
    let (mut wled, seen) = idle_manager(INFO_16, 0).await;
    // the built-in alternative to the realtime fade (docs/LEDS.md): "Fire 2012" with the Lava palette
    wled.config.effects.cooldown = WledEffect { effect: "Fire 2012".into(), palette: Some("Lava".into()), speed: Some(150), ..Default::default() };
    wled.set_state_effect(ArenaState::Standby).await.unwrap();
    wled.set_state_effect(ArenaState::Cooldown).await.unwrap();
    let p = last_state_post(&seen).await;
    let seg = p["seg"].as_array().unwrap();
    assert!(seg.iter().any(|s| s["id"] == 1 && s["stop"] == 0), "segment 1 removed: {p}");
    let seg0 = seg.iter().find(|s| s["id"] == 0).unwrap();
    assert_eq!(seg0["bm"], 0);
    assert_eq!(seg0["fx"], 66, "Fire 2012 from the static table");
}

#[tokio::test]
async fn version_is_stored_by_the_health_poll() {
    let (wled, _seen) = idle_manager(INFO_16, 0).await;
    wled.poll_health_once().await;
    let ip = wled.controllers.read().await[0].ip.clone();
    assert_eq!(wled.versions.lock().unwrap().get(&ip).map(String::as_str), Some("16.0.1"));
}

#[tokio::test]
async fn connection_refused_counts_as_failure() {
    let config = Config::default();
    let db = Arc::new(DatabaseManager::new("sqlite::memory:").await.unwrap());
    let bus: SharedEventBus = Arc::new(EventBus::new(100));
    let mut rx = bus.subscribe();
    let wled = WledManager::new(config.wled.clone(), db, bus);
    let dead = dead_addr().await;
    wled.set_controllers_for_test(&[&dead]).await;
    let fx = WledEffect {
        effect: "solid".into(),
        ..Default::default()
    };
    for _ in 0..health::FAIL_THRESHOLD {
        assert_eq!(wled.apply_effect(&fx).await.unwrap(), 0);
    }
    let mut kinds = Vec::new();
    while let Some(e) = rx.try_recv() {
        kinds.push(e.event_type().to_string());
    }
    assert!(kinds.contains(&"WledDisconnected".to_string()), "{kinds:?}");
}

/// Idle controller: the health poll refreshes last_seen, and failures
/// eventually mark it disconnected without any effect traffic.
#[tokio::test]
async fn health_poll_tracks_idle_controller() {
    let config = Config::default();
    let db = Arc::new(DatabaseManager::new("sqlite::memory:").await.unwrap());
    let bus: SharedEventBus = Arc::new(EventBus::new(100));
    let reg = Arc::new(StatusRegistry::new());
    reg.spawn(&bus);
    tokio::task::yield_now().await;
    let wled = WledManager::new(config.wled.clone(), db, bus.clone());
    let (addr, routes, _) = mock_http(&[("GET /json/info", 200, "{}")]).await;
    wled.set_controllers_for_test(&[&addr]).await;

    wled.poll_health_once().await;
    assert!(wait_connected(&reg, &addr, true).await);

    routes
        .lock()
        .await
        .insert("GET /json/info".into(), (500, "{}".into()));
    for _ in 0..health::FAIL_THRESHOLD {
        wled.poll_health_once().await;
    }
    assert!(wait_connected(&reg, &addr, false).await);

    routes
        .lock()
        .await
        .insert("GET /json/info".into(), (200, "{}".into()));
    wled.poll_health_once().await;
    assert!(wait_connected(&reg, &addr, true).await);
}

/// No network / bad host must not abort startup.
#[tokio::test]
async fn start_survives_unconnectable_controller() {
    let mut config = Config::default();
    config.wled.controllers = vec![crate::config::WledController {
        ip: "no-such-host.invalid".into(),
        num_leds: 10,
        ..Default::default()
    }];
    let db = Arc::new(DatabaseManager::new("sqlite::memory:").await.unwrap());
    let bus: SharedEventBus = Arc::new(EventBus::new(100));
    let wled = WledManager::new(config.wled.clone(), db, bus);
    wled.start().await.expect("start must not fail offline");
    assert_eq!(wled.get_status().await.len(), 1);
    assert!(!wled.get_status().await[0].connected);
}

/// A controller without a UDP socket (skipped at boot) gets one once it is
/// seen alive again.
#[tokio::test]
async fn ensure_sockets_recovers_missing_socket() {
    let config = Config::default();
    let db = Arc::new(DatabaseManager::new("sqlite::memory:").await.unwrap());
    let bus: SharedEventBus = Arc::new(EventBus::new(100));
    let wled = WledManager::new(config.wled.clone(), db, bus);
    wled.set_controllers_for_test(&["127.0.0.1"]).await;
    assert!(!wled.get_status().await[0].connected);
    wled.ensure_sockets().await;
    assert!(wled.get_status().await[0].connected);
}

#[test]
fn realtime_frames_use_drgb_up_to_490_leds() {
    let rgb: Vec<u8> = (0..150 * 3).map(|i| i as u8).collect();
    let frames = encode_realtime_frames(&rgb, 2);
    assert_eq!(frames.len(), 1);
    assert_eq!(&frames[0][..2], &[2, 2], "protocol 2 = DRGB, then timeout");
    assert_eq!(&frames[0][2..], &rgb[..]);
    assert_eq!(encode_realtime_frames(&vec![0; 490 * 3], 2).len(), 1);
}

#[test]
fn realtime_frames_use_dnrgb_chunks_above_490_leds() {
    let leds = 1000;
    let rgb: Vec<u8> = (0..leds * 3).map(|i| (i % 251) as u8).collect();
    let frames = encode_realtime_frames(&rgb, 2);
    assert_eq!(frames.len(), 3); // 489 + 489 + 22
    let mut rebuilt = Vec::new();
    for (i, f) in frames.iter().enumerate() {
        assert_eq!(f[0], 4, "protocol 4 = DNRGB");
        let start = u16::from_be_bytes([f[2], f[3]]) as usize;
        assert_eq!(start, i * 489);
        assert!(f.len() - 4 <= 489 * 3);
        rebuilt.extend_from_slice(&f[4..]);
    }
    assert_eq!(rebuilt, rgb);
}

/// Each controller gets a frame sized to its own strip, not the first one's.
/// Multi-threaded: the blocking `recv_from` must not starve the sender task.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn realtime_sends_per_controller_led_counts() {
    // Both controllers are 127.0.0.1 (the only loopback address on macOS), so one
    // socket hears both; the frame sizes tell them apart.
    let rx = std::net::UdpSocket::bind("127.0.0.1:0").unwrap();
    rx.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
    let port = rx.local_addr().unwrap().port();
    let config = Config::default();
    let db = Arc::new(DatabaseManager::new("sqlite::memory:").await.unwrap());
    let bus: SharedEventBus = Arc::new(EventBus::new(100));
    let wled = WledManager::new(config.wled.clone(), db, bus).with_realtime_port(port);
    *wled.controllers.write().await = vec![
        WledController {
            ip: "127.0.0.1".into(),
            num_leds: 30,
            ..Default::default()
        },
        WledController {
            ip: "127.0.0.1".into(),
            num_leds: 200,
            ..Default::default()
        },
    ];
    wled.rebuild_sockets().await.unwrap();
    wled.start_realtime_mode(ArenaState::Fight).await.unwrap();
    let mut buf = [0u8; 2048];
    let mut sizes = std::collections::BTreeSet::new();
    for _ in 0..20 {
        let (n, _) = rx.recv_from(&mut buf).unwrap();
        assert_eq!(buf[0], 2, "DRGB");
        sizes.insert(n);
        if sizes.len() == 2 {
            break;
        }
    }
    assert_eq!(sizes, [2 + 30 * 3, 2 + 200 * 3].into_iter().collect());
    wled.stop_realtime_mode().await;
}

/// A strip's dead prefix (LEDs outside its tube) stays dark in the realtime frame and the
/// SHOUT bar starts right above it; a top-down strip has its prefix at the frame start too.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn shout_bar_starts_after_the_dead_prefix() {
    let rx = std::net::UdpSocket::bind("127.0.0.1:0").unwrap();
    rx.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
    let port = rx.local_addr().unwrap().port();
    let mut config = Config::default();
    config.wled.effects.shout.effect = "realtime".into();
    let db = Arc::new(DatabaseManager::new("sqlite::memory:").await.unwrap());
    let bus: SharedEventBus = Arc::new(EventBus::new(100));
    let mut m = WledManager::new(config.wled.clone(), db, bus.clone()).with_realtime_port(port);
    m.led.shout_lab_look = false;
    let wled = Arc::new(m);
    *wled.controllers.write().await = vec![WledController {
        ip: "127.0.0.1".into(),
        num_leds: 140,
        strips: vec![
            StripConfig { column: 0, leds: 70, reverse: false, dead_leds: 10 },
            StripConfig { column: 1, leds: 70, reverse: true, dead_leds: 0 },
        ],
        dead_leds: 4, // the default for strips without their own
        ..Default::default()
    }];
    wled.rebuild_sockets().await.unwrap();
    wled.clone().start_event_loop();
    bus.publish(Event::state_changed(ArenaState::Standby, ArenaState::Shout));
    last_of(&rx, 5); // SHOUT is drawing (entering it resets the energy)
    bus.publish(Event::energy_changed(50.0, 100.0));
    let f = last_of(&rx, 30);
    assert_eq!(f.len(), 140 * 3, "the frame covers every wired LED");
    let (up, down) = f.split_at(70 * 3);
    assert_eq!(lit(&up[..10 * 3]), 0, "own prefix of 10 is dark");
    assert!(up[10 * 3..11 * 3].iter().any(|&b| b > 100), "bar starts on the first LED after the prefix");
    assert!((25..=35).contains(&lit(&up[10 * 3..])), "half of the 60 visible LEDs, got {}", lit(&up[10 * 3..]));
    // top-down strip: LED 0 is the top, its inherited prefix of 4 is above the column; the bar
    // starts at the bottom, the last LED
    assert_eq!(lit(&down[..4 * 3]), 0, "inherited prefix of 4 is dark");
    assert!(down[down.len() - 3..].iter().any(|&b| b > 100), "bar starts at the bottom");
    assert!((29..=35).contains(&lit(&down[4 * 3..])), "half of the 66 visible LEDs, got {}", lit(&down[4 * 3..]));
    wled.stop_realtime_mode().await;
}

/// Read `n` consecutive packets and return the last RGB payload (after the 2 byte header).
fn last_of(rx: &std::net::UdpSocket, n: usize) -> Vec<u8> {
    let mut buf = [0u8; 2048];
    let mut last = Vec::new();
    for _ in 0..n {
        let (len, _) = rx.recv_from(&mut buf).expect("frames keep arriving");
        assert_eq!(buf[0], 2, "DRGB");
        last = buf[2..len].to_vec();
    }
    last
}

fn lit(rgb: &[u8]) -> usize {
    rgb.chunks(3).filter(|p| p[0] > 20).count()
}

fn total(rgb: &[u8]) -> u32 {
    rgb.iter().map(|&b| b as u32).sum()
}

/// WARMING over the real event path: StateChanged starts the scene, EnergyChanged sets the
/// bar length, ShoutDetected adds a glow that fades, and frames never stop. Uses
/// a free port on 127.0.0.1.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn warming_draws_energy_bar_and_shout_glow() {
    let rx = std::net::UdpSocket::bind("127.0.0.1:0").unwrap();
    rx.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
    let port = rx.local_addr().unwrap().port();
    let mut config = Config::default();
    config.wled.effects.shout.effect = "realtime".into();
    let db = Arc::new(DatabaseManager::new("sqlite::memory:").await.unwrap());
    let bus: SharedEventBus = Arc::new(EventBus::new(100));
    // the older SHOUT look (its shout glow); the lab look has no glow (led::shout_fx, stage_port parity)
    let mut m = WledManager::new(config.wled.clone(), db, bus.clone()).with_realtime_port(port);
    m.led.shout_lab_look = false; // (not with_led_config: that turns the presets on)
    let wled = Arc::new(m);
    *wled.controllers.write().await = vec![WledController {
        ip: "127.0.0.1".into(),
        num_leds: 60,
        ..Default::default()
    }];
    wled.rebuild_sockets().await.unwrap();
    wled.clone().start_event_loop();
    bus.publish(Event::state_changed(ArenaState::Standby, ArenaState::Shout));

    let empty = last_of(&rx, 5);
    assert_eq!(empty.len(), 60 * 3);
    assert_eq!(lit(&empty), 0, "no energy, no bar");

    bus.publish(Event::energy_changed(50.0, 100.0));
    let half = last_of(&rx, 30);
    let half_lit = lit(&half);
    assert!(
        (25..=35).contains(&half_lit),
        "half bar of 60 LEDs, got {half_lit}"
    );
    assert!(half[..3].iter().any(|&b| b > 100), "bar starts at LED 0");

    bus.publish(Event::energy_changed(30.0, 60.0)); // same ratio, tuned threshold
    assert_eq!(lit(&last_of(&rx, 30)), half_lit);

    bus.publish(Event::energy_changed(90.0, 100.0));
    let big = last_of(&rx, 30);
    assert!(
        lit(&big) > half_lit + 15,
        "bar grows with energy: {half_lit} -> {}",
        lit(&big)
    );

    let quiet = total(&big);
    bus.publish(Event::shout_detected(1.0, 0.5, -20.0));
    let glow = (0..6).map(|_| total(&last_of(&rx, 1))).max().unwrap();
    assert!(glow > quiet, "shout adds light: {quiet} -> {glow}");
    let after = total(&last_of(&rx, 60));
    assert!(
        after < glow && after <= quiet + 30,
        "glow fades: {glow} -> {after} (was {quiet})"
    );

    // leaving warming stops the packets
    wled.stop_realtime_mode().await;
    rx.set_read_timeout(Some(Duration::from_millis(300)))
        .unwrap();
    let mut buf = [0u8; 2048];
    while rx.recv_from(&mut buf).is_ok() {}
    assert!(rx.recv_from(&mut buf).is_err(), "no frames after stop");
}

/// `ShoutLevel` on the bus reaches the very next frame's inputs (warming and fight).
#[test]
fn shout_level_events_feed_the_next_frame() {
    for state in [ArenaState::Shout, ArenaState::Fight] {
        let bus = crate::core::EventBus::new(16);
        let mut rx = bus.subscribe();
        let mut scene = Scene::new(state, &LedConfig::default());
        bus.publish(Event::ShoutLevel { level: 0.6, db_above_floor: 20.0 });
        scene.drain_events(&mut rx);
        assert_eq!(scene.begin_frame(1.0 / 30.0).shout_level, 0.6);
    }
}

/// SHOUT / FIGHT start with a random enabled preset; FightBarFull cuts to a different one;
/// a forced preset replaces the scene on the next frame.
#[test]
fn presets_pick_on_entry_switch_on_fight_bar_full_and_can_be_forced() {
    let bus = Arc::new(crate::core::EventBus::new(64));
    let led = LedConfig { fight_look: String::new(), ..LedConfig::default() }; // the picker's presets (no FIGHT look: its own test below)
    let sel = Arc::new(PresetSelector::from_config(&led, Some(bus.clone())));
    let mut rx = bus.subscribe();
    let mut scene = Scene::with_presets(ArenaState::Fight, &led, sel.clone());
    let first = sel.current(PresetMode::Fight).expect("picked on entry");
    let inputs = Inputs::default();
    let strips = [ColumnLayout::new(0, 4, 60, false)];
    scene.begin_frame(0.033);
    assert_eq!(scene.render(0, &strips, &inputs, 0.033).len(), 180);
    // The fight opened with one explosion; every FIGHT bar fill plays one more and does NOT cut the preset (Yarden 5.12).
    scene.fight_start_burst();
    assert_eq!(scene.begin_frame(0.033).burst, 1, "the fight start explosion");
    for n in 1..=5u64 {
        bus.publish(Event::FightBarFull { n: n as u32 });
        scene.drain_events(&mut rx);
        assert_eq!(sel.current(PresetMode::Fight), Some(first), "bar full keeps the preset");
        assert_eq!(scene.begin_frame(0.033).burst, 1 + n, "one explosion per fill");
        assert_eq!(scene.active(), Some(first));
    }
    // a real change, whatever the random first pick was (forcing the preset already showing rebuilds nothing)
    let target = if first == PresetId::Inferno { PresetId::Storm } else { PresetId::Inferno };
    sel.force(PresetMode::Fight, target);
    scene.begin_frame(0.033);
    assert_eq!(scene.active(), Some(target));
    let Scene::Live { scene: arena, .. } = &scene else { unreachable!() };
    assert_eq!(arena.strips_built(), 0, "rebuilt on the next render");
    // shout: same mechanism
    let mut sh = Scene::with_presets(ArenaState::Shout, &led, sel.clone());
    sel.force(PresetMode::Shout, PresetId::Storm);
    sh.begin_frame(0.033);
    assert_eq!(sh.active(), Some(PresetId::Storm));
    // FightBarFull is ignored outside fight
    bus.publish(Event::FightBarFull { n: 2 });
    sh.drain_events(&mut rx);
    assert_eq!(sh.begin_frame(0.033).burst, 0, "no explosion in SHOUT");
}

/// A controller that reports a different LED count gets a bar of the new length.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn warming_rebuilds_the_compositor_when_the_led_count_changes() {
    let mut scene = Scene::new(ArenaState::Shout, &LedConfig::default());
    let inputs = Inputs {
        energy: 1.0,
        ..Default::default()
    };
    let a = scene.render(0, &[ColumnLayout::single(30)], &inputs, 0.033);
    assert_eq!(a.len(), 90);
    let b = scene.render(0, &[ColumnLayout::single(120)], &inputs, 0.033);
    assert_eq!(b.len(), 360);
    let c = scene.render(1, &[ColumnLayout::single(10)], &inputs, 0.033);
    assert_eq!(c.len(), 30, "second controller is independent");
}

/// A controller hosting two strips: one frame, each half is its own bar rising from its
/// own bottom; a `reverse` strip is flipped.
#[test]
fn multi_strip_frame_has_an_independent_bar_per_strip() {
    let mut scene = Scene::new(ArenaState::Shout, &LedConfig::default());
    let inputs = Inputs {
        energy: 0.5,
        ..Default::default()
    };
    let strips = [
        ColumnLayout::new(0, 4, 60, false),
        ColumnLayout::new(1, 4, 60, true),
    ];
    let mut frame = Vec::new();
    for _ in 0..30 {
        frame = scene.render(0, &strips, &inputs, 0.033);
    }
    assert_eq!(frame.len(), 120 * 3);
    let (a, b) = frame.split_at(60 * 3);
    assert!((25..=35).contains(&lit(a)), "first strip half lit: {}", lit(a));
    assert!((25..=35).contains(&lit(b)), "second strip half lit: {}", lit(b));
    assert!(a[..3].iter().any(|&v| v > 100), "forward strip: bar starts at its first LED");
    assert!(a[59 * 3..].iter().all(|&v| v < 20));
    assert!(b[59 * 3..].iter().any(|&v| v > 100), "reversed strip: bar starts at its last LED");
    assert!(b[..3].iter().all(|&v| v < 20));
}

/// Over UDP: the controller's one DRGB frame covers both strips; the single-strip
/// controller next to it is unchanged. Uses 127.0.0.1 only.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn realtime_sends_one_frame_for_a_multi_strip_controller() {
    use crate::config::StripConfig;
    let rx = std::net::UdpSocket::bind("127.0.0.1:0").unwrap();
    rx.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
    let port = rx.local_addr().unwrap().port();
    let config = Config::default();
    let db = Arc::new(DatabaseManager::new("sqlite::memory:").await.unwrap());
    let bus: SharedEventBus = Arc::new(EventBus::new(100));
    let wled = Arc::new(WledManager::new(config.wled.clone(), db, bus.clone()).with_realtime_port(port));
    *wled.controllers.write().await = vec![WledController {
        ip: "127.0.0.1".into(),
        num_leds: 120,
        strips: vec![
            StripConfig { column: 0, leds: 60, reverse: false, dead_leds: 0 },
            StripConfig { column: 1, leds: 60, reverse: true, dead_leds: 0 },
        ],
        auto_layout: false,
        ..Default::default()
    }];
    wled.rebuild_sockets().await.unwrap();
    {
        let socks = wled.udp_sockets.read().await;
        let strips = &socks[0].1;
        assert_eq!(strips.len(), 2);
        assert_eq!(strips[0].columns_total, 2);
    }
    wled.start_realtime_mode(ArenaState::Shout).await.unwrap();
    bus.publish(Event::energy_changed(50.0, 100.0));
    let frame = last_of(&rx, 40);
    assert_eq!(frame.len(), 120 * 3);
    let (a, b) = frame.split_at(60 * 3);
    assert!((25..=35).contains(&lit(a)) && (25..=35).contains(&lit(b)), "{} {}", lit(a), lit(b));
    assert!(a[..3].iter().any(|&v| v > 100));
    assert!(b[59 * 3..].iter().any(|&v| v > 100), "second strip is reversed");
    wled.stop_realtime_mode().await;
}

/// FIGHT over the real event path: PunchDetected makes a bright pulse that shows on the
/// strip nearest the bag before the outer one (both strips hang off one controller), a
/// heavy punch is brighter than a jab, the ember base alone stays dim, and the packets
/// stop when the realtime task is stopped (cooldown's HTTP effect takes over).
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn fight_punch_pulse_reaches_the_inner_strip_first() {
    use crate::config::StripConfig;
    let rx = std::net::UdpSocket::bind("127.0.0.1:0").unwrap();
    let port = rx.local_addr().unwrap().port();
    let mut config = Config::default();
    config.wled.effects.fight.effect = "realtime".into();
    let db = Arc::new(DatabaseManager::new("sqlite::memory:").await.unwrap());
    let bus: SharedEventBus = Arc::new(EventBus::new(100));
    // the old punch (Punch v2 has been the default since 8.12): this test measures the flash and the rise's head
    let wled = Arc::new(WledManager::new(config.wled.clone(), db, bus.clone()).with_realtime_port(port).with_led_config(super::led_golden::with_old_punch(&crate::config::LedConfig::default())));
    // three columns: column 1 hangs at the bag (distance 0), column 2 is the outermost
    *wled.controllers.write().await = vec![WledController {
        ip: "127.0.0.1".into(),
        num_leds: 120,
        strips: vec![
            StripConfig { column: 1, leds: 60, reverse: false, dead_leds: 0 },
            StripConfig { column: 2, leds: 60, reverse: false, dead_leds: 0 },
        ],
        auto_layout: false,
        ..Default::default()
    }];
    wled.rebuild_sockets().await.unwrap();
    wled.clone().start_event_loop();
    bus.publish(Event::state_changed(ArenaState::Shout, ArenaState::Fight));
    tokio::time::sleep(Duration::from_millis(1600)).await; // the fight-start explosion (1.1 s) has passed

    rx.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
    let calm = last_of(&rx, 10);
    assert_eq!(calm.len(), 120 * 3);
    assert!(calm.iter().all(|&b| b < 140), "ember alone stays dim");

    // Packets from before the punch may be queued; drop them.
    let drain = |rx: &std::net::UdpSocket| {
        rx.set_read_timeout(Some(Duration::from_millis(5))).unwrap();
        let mut buf = [0u8; 2048];
        while rx.recv_from(&mut buf).is_ok() {}
        rx.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
    };
    // peak of the pulse per half over the next 40 frames and the first frame each half is bright
    let capture = |rx: &std::net::UdpSocket| {
        let (mut peak, mut first) = ([0u32; 2], [None::<usize>; 2]);
        for k in 0..40 {
            let f = last_of(rx, 1);
            for (h, half) in f.chunks(60 * 3).enumerate() {
                peak[h] += half.iter().map(|&b| u32::from(b)).sum::<u32>(); // light summed over the capture: heavy gives more than a jab
                // the LED at bag height (0.45 of the strip) has no ember at rest
                let at_bag = half[8 * 3..40 * 3].iter().max().unwrap(); // the rise's head climbing through the lower part
                // the punch flash is one colour on the whole strip, the same time on every column: not the pulse's arrival
                let flash = half.chunks(3).all(|p| p == &half[..3]);
                if *at_bag > 60 && !flash && first[h].is_none() {
                    first[h] = Some(k);
                }
            }
        }
        (peak, first)
    };
    drain(&rx);
    bus.publish(Event::PunchScored { points: 0.0, intensity: 30.0, strong: 30.0 >= 75.0, timing: 1.0, fall_sec: 1.0, festive: 0.0 });
    let (jab, _) = capture(&rx);
    drain(&rx);
    bus.publish(Event::PunchScored { points: 0.0, intensity: 95.0, strong: 95.0 >= 75.0, timing: 1.0, fall_sec: 1.0, festive: 0.0 });
    let (heavy, _) = capture(&rx);
    assert!(heavy[0] > jab[0], "heavy brighter than jab: {jab:?} {heavy:?}");
    // a hook has no whole-strip flash: its arrival time shows the per-column delay. Frames run
    // on wall-clock time (dt up to 0.25 s), so a loaded machine can skip the frame where the
    // pulse passes bag height: measure up to 3 times, pulses apart; a real regression fails all.
    let mut seen = Vec::new();
    for _ in 0..3 {
        tokio::time::sleep(Duration::from_millis(2200)).await; // the previous pulse has ended
        drain(&rx);
        bus.publish(Event::PunchScored { points: 0.0, intensity: 60.0, strong: 60.0 >= 75.0, timing: 1.0, fall_sec: 1.0, festive: 0.0 });
        let (_, first) = capture(&rx);
        seen.push(first);
        if let [Some(inner), Some(outer)] = first {
            if inner < outer {
                break;
            }
        }
    }
    let last = *seen.last().unwrap();
    assert!(
        matches!(last, [Some(i), Some(o)] if i < o),
        "inner strip lit first (first bright frame per strip, per attempt): {seen:?}"
    );

    // pulses end: back to dim ember
    let after = last_of(&rx, 90);
    assert!(after.iter().all(|&b| b < 140), "pulse is over");

    wled.stop_realtime_mode().await;
    rx.set_read_timeout(Some(Duration::from_millis(300))).unwrap();
    let mut buf = [0u8; 2048];
    while rx.recv_from(&mut buf).is_ok() {}
    assert!(rx.recv_from(&mut buf).is_err(), "no frames after stop");
}

/// A device reporting another count resizes a single-strip controller but not a
/// multi-strip one (which strip would be off?).
#[tokio::test]
async fn led_count_adoption_scales_single_strip_only() {
    use crate::config::StripConfig;
    let config = Config::default();
    let db = Arc::new(DatabaseManager::new("sqlite::memory:").await.unwrap());
    let bus: SharedEventBus = Arc::new(EventBus::new(100));
    let wled = WledManager::new(config.wled.clone(), db, bus);
    *wled.controllers.write().await = vec![
        WledController { ip: "a".into(), num_leds: 120, strips: vec![
            StripConfig { column: 0, leds: 60, reverse: false, dead_leds: 0 },
            StripConfig { column: 1, leds: 60, reverse: false, dead_leds: 0 },
        ], auto_layout: false, ..Default::default() },
        WledController { ip: "b".into(), num_leds: 180, strips: vec![
            StripConfig { column: 2, leds: 180, reverse: false, dead_leds: 0 },
        ], auto_layout: false, ..Default::default() },
    ];
    wled.update_led_count("a", 90).await;
    wled.update_led_count("b", 150).await;
    let cs = wled.controllers.read().await;
    assert_eq!(cs[0].num_leds, 120, "multi-strip keeps its configuration");
    assert_eq!((cs[1].num_leds, cs[1].strips[0].leds), (150, 150));
}

#[test]
fn realtime_addr_strips_an_http_port() {
    assert_eq!(realtime_addr("192.168.1.203", REALTIME_PORT), "192.168.1.203:21324");
    assert_eq!(realtime_addr("wled.local", REALTIME_PORT), "wled.local:21324");
    assert_eq!(realtime_addr("127.0.0.1:8090", REALTIME_PORT), "127.0.0.1:21324");
    assert_eq!(realtime_addr("pi.local:8090", REALTIME_PORT), "pi.local:21324");
}

/// A controller given as host:port (HTTP port) gets realtime on the realtime port of that
/// host, not on its HTTP port.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn realtime_goes_to_the_realtime_port_of_a_host_port_controller() {
    let rx = std::net::UdpSocket::bind("127.0.0.1:0").unwrap();
    rx.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
    let port = rx.local_addr().unwrap().port();
    let config = Config::default();
    let db = Arc::new(DatabaseManager::new("sqlite::memory:").await.unwrap());
    let bus: SharedEventBus = Arc::new(EventBus::new(100));
    let wled = WledManager::new(config.wled.clone(), db, bus).with_realtime_port(port);
    *wled.controllers.write().await = vec![WledController {
        ip: "127.0.0.1:8090".into(),
        num_leds: 12,
        ..Default::default()
    }];
    wled.rebuild_sockets().await.unwrap();
    assert!(wled.get_status().await[0].connected);
    wled.start_realtime_mode(ArenaState::Fight).await.unwrap();
    let mut buf = [0u8; 256];
    let (n, _) = rx.recv_from(&mut buf).unwrap();
    assert_eq!((buf[0], n), (2, 2 + 12 * 3));
    wled.stop_realtime_mode().await;
}

/// The device's own LED count replaces the 180 guess (discovery) and the
/// frames are resized; a device that does not report one keeps its value.
#[tokio::test]
async fn health_poll_adopts_reported_led_count() {
    let config = Config::default();
    let db = Arc::new(DatabaseManager::new("sqlite::memory:").await.unwrap());
    let bus: SharedEventBus = Arc::new(EventBus::new(100));
    let wled = WledManager::new(config.wled.clone(), db, bus);
    let (addr, routes, _) =
        mock_http(&[("GET /json/info", 200, r#"{"leds":{"count":180}}"#)]).await;
    wled.set_controllers_for_test(&[&addr]).await;
    assert_eq!(wled.controllers.read().await[0].num_leds, 10);

    wled.poll_health_once().await;
    assert_eq!(wled.controllers.read().await[0].num_leds, 180);

    routes
        .lock()
        .await
        .insert("GET /json/info".into(), (200, "{}".into()));
    wled.poll_health_once().await;
    assert_eq!(
        wled.controllers.read().await[0].num_leds,
        180,
        "missing count keeps the known one"
    );
}

const CFG_ONE: &str = include_str!("fixtures/cfg_0_15_4_one_strip.json");
const CFG_TWO: &str = include_str!("fixtures/cfg_two_outputs.json");
const INFO_REAL: &str = include_str!("fixtures/info_0_15_4.json");

async fn probe_manager(controllers: Vec<WledController>, cfg: &str, info: &str) -> (WledManager, crate::test_util::Seen) {
    let config = Config::default();
    let db = Arc::new(DatabaseManager::new("sqlite::memory:").await.unwrap());
    let bus: SharedEventBus = Arc::new(EventBus::new(100));
    let wled = WledManager::new(config.wled.clone(), db, bus);
    let (addr, _routes, seen) =
        mock_http(&[("GET /json/cfg", 200, cfg), ("GET /json/info", 200, info)]).await;
    let controllers = controllers
        .into_iter()
        .map(|mut c| {
            c.ip = addr.clone();
            c
        })
        .collect();
    *wled.controllers.write().await = controllers;
    (wled, seen)
}

async fn cfg_gets(seen: &crate::test_util::Seen) -> usize {
    seen.lock().await.iter().filter(|r| r.starts_with("GET /json/cfg")).count()
}

fn one_strip(leds: usize) -> WledController {
    WledController {
        num_leds: leds,
        strips: vec![StripConfig { column: 0, leds, reverse: false, dead_leds: 0 }],
        ..Default::default()
    }
}

#[tokio::test]
async fn probe_matching_the_config_changes_nothing_and_runs_once() {
    let (wled, seen) = probe_manager(vec![one_strip(180)], CFG_ONE, INFO_REAL).await;
    wled.poll_health_once().await;
    wled.poll_health_once().await;
    wled.poll_health_once().await;
    assert_eq!(cfg_gets(&seen).await, 1, "layout is probed once per connect, not polled");
    assert_eq!(wled.controllers.read().await[0].num_leds, 180);
    let st = wled.get_status().await;
    assert_eq!(st[0].outputs, vec![WledOutput { start: 0, len: 180, rev: false, order: 0 }]);
}

#[tokio::test]
async fn probe_fills_in_the_length_of_a_single_strip() {
    // the info answer has no count, so only the probe can know
    let (wled, _) = probe_manager(vec![one_strip(90)], CFG_ONE, "{}").await;
    wled.poll_health_once().await;
    let c = wled.controllers.read().await;
    assert_eq!((c[0].num_leds, c[0].strips[0].leds), (180, 180));
}

#[tokio::test]
async fn auto_layout_builds_one_strip_per_output_and_ignores_wled_rev() {
    let c = WledController { num_leds: 180, auto_layout: true, ..Default::default() };
    let (wled, _) = probe_manager(vec![c], CFG_TWO, "{}").await;
    wled.poll_health_once().await;
    {
        let c = wled.controllers.read().await;
        assert_eq!(c[0].num_leds, 360);
        let specs = c[0].strip_specs(0);
        // WLED says the second output is rev; the brain's own `reverse` stays false
        assert_eq!(
            specs,
            vec![
                StripConfig { column: 0, leds: 180, reverse: false, dead_leds: 0 },
                StripConfig { column: 1, leds: 180, reverse: false, dead_leds: 0 },
            ]
        );
    }
    let st = wled.get_status().await;
    assert!(st[0].outputs[1].rev, "probed rev is reported");
    let socks = wled.udp_sockets.read().await;
    assert_eq!(socks[0].1.len(), 2);
}

#[tokio::test]
async fn probe_disagreeing_with_a_multi_strip_config_keeps_the_config() {
    let two = WledController {
        num_leds: 120,
        strips: vec![
            StripConfig { column: 0, leds: 60, reverse: false, dead_leds: 0 },
            StripConfig { column: 1, leds: 60, reverse: true, dead_leds: 0 },
        ],
        ..Default::default()
    };
    let (wled, _) = probe_manager(vec![two.clone()], CFG_ONE, "{}").await;
    wled.poll_health_once().await;
    assert_eq!(wled.controllers.read().await[0].strips, two.strips);
    // the same strips against a 2 x 180 device: still the config, no silent override
    let (wled, _) = probe_manager(vec![two.clone()], CFG_TWO, "{}").await;
    wled.poll_health_once().await;
    assert_eq!(wled.controllers.read().await[0].strips, two.strips);
    assert_eq!(wled.get_status().await[0].outputs.len(), 2);
}

#[tokio::test]
async fn unusable_cfg_falls_back_to_the_info_count() {
    for cfg in ["not json", "{}", r#"{"hw":{"led":{"ins":[]}}}"#] {
        let (wled, seen) = probe_manager(vec![one_strip(90)], cfg, INFO_REAL).await;
        wled.poll_health_once().await;
        wled.poll_health_once().await;
        assert_eq!(wled.controllers.read().await[0].num_leds, 180, "{cfg}");
        assert!(wled.get_status().await[0].outputs.is_empty());
        assert_eq!(cfg_gets(&seen).await, 1, "an unusable answer is not retried until reconnect");
    }
}

#[tokio::test]
async fn unreachable_cfg_is_retried_on_the_next_poll() {
    let (wled, seen) = probe_manager(vec![one_strip(180)], CFG_ONE, INFO_REAL).await;
    // the mock cannot refuse a connection for one path only: mark the probe as failed by hand
    wled.poll_health_once().await;
    wled.link.probe_failed(&wled.controllers.read().await[0].ip);
    wled.poll_health_once().await;
    assert_eq!(cfg_gets(&seen).await, 2);
}

fn ctrl(ip: &str, strips: Vec<StripConfig>) -> WledController {
    WledController { ip: ip.into(), num_leds: 180, strips, auto_layout: false, ..Default::default() }
}

#[test]
fn next_free_column_skips_taken_and_respects_limit() {
    let strip = |column| StripConfig { column, leds: 180, reverse: false, dead_leds: 0 };
    // implicit controller 0 drives column 0; an explicit strip drives column 2
    let cs = vec![ctrl("a", vec![]), ctrl("b", vec![strip(2)])];
    assert_eq!(next_free_column(&cs, None), Some(1));
    assert_eq!(next_free_column(&cs, Some(4)), Some(1));
    let full = vec![ctrl("a", vec![]), ctrl("b", vec![strip(1)])];
    assert_eq!(next_free_column(&full, Some(2)), None, "all configured columns taken");
    assert_eq!(next_free_column(&full, None), Some(2), "unconfigured arena grows");
    assert_eq!(next_free_column(&[], Some(4)), Some(0));
}

#[tokio::test]
async fn remove_controller_keeps_the_columns_of_the_others() {
    let config = Config::default().wled;
    let db = Arc::new(DatabaseManager::new("sqlite::memory:").await.unwrap());
    let bus: SharedEventBus = Arc::new(EventBus::new(100));
    let wled = Arc::new(WledManager::new(config, db, bus));
    let strip = |column| StripConfig { column, leds: 180, reverse: false, dead_leds: 0 };
    // implicit columns 0 and 1, then an explicit strip on column 2
    *wled.controllers.write().await =
        vec![ctrl("127.0.0.1:1", vec![]), ctrl("127.0.0.1:2", vec![]), ctrl("127.0.0.1:3", vec![strip(2)])];
    wled.remove_controller("127.0.0.1:1").await.unwrap();
    {
        let cs = wled.controllers.read().await;
        assert_eq!(cs.len(), 2);
        assert_eq!(cs[0].ip, "127.0.0.1:2");
        // would be column 0 by list index, and collide with nothing yet, but it was column 1
        assert_eq!(cs[0].strip_specs(0)[0].column, 1);
        assert_eq!(cs[1].strip_specs(1)[0].column, 2);
    }
    // the freed column is the next one a discovered controller takes
    assert_eq!(next_free_column(&wled.controllers.read().await, Some(4)), Some(0));
    let sockets = wled.udp_sockets.read().await;
    let cols: Vec<usize> = sockets.iter().flat_map(|(_, l, _)| l.iter().map(|c| c.column)).collect();
    assert_eq!(cols, vec![1, 2]);
}

#[tokio::test]
async fn add_controller_takes_free_column_and_rejects_dupes_and_full() {
    let mut config = Config::default().wled;
    config.columns = Some(3);
    let db = Arc::new(DatabaseManager::new("sqlite::memory:").await.unwrap());
    let bus: SharedEventBus = Arc::new(EventBus::new(100));
    let wled = Arc::new(WledManager::new(config, db, bus));
    let strip = |column| StripConfig { column, leds: 180, reverse: false, dead_leds: 0 };
    // configured: implicit column 0 and a two-column-gap layout (column 1 taken explicitly)
    *wled.controllers.write().await = vec![ctrl("127.0.0.1:1", vec![]), ctrl("127.0.0.1:2", vec![strip(1)])];

    let a = dead_addr().await;
    wled.add_controller(a.clone()).await.unwrap();
    wled.add_controller(a.clone()).await.unwrap(); // duplicate address: ignored
    let b = dead_addr().await;
    wled.add_controller(b.clone()).await.unwrap(); // columns full: rejected

    let cs = wled.controllers.read().await;
    assert_eq!(cs.len(), 3);
    assert_eq!(cs[2].ip, a);
    assert_eq!(cs[2].strip_specs(2)[0].column, 2);
    assert!(!cs.iter().any(|c| c.ip == b));
}

// ---- IP change / mDNS re-discovery ----

use super::rediscover::fake::{found, FakeLocator};
use std::sync::atomic::Ordering;

async fn manager_with(loc: Arc<FakeLocator>, interval: Duration) -> (WledManager, Arc<StatusRegistry>) {
    let db = Arc::new(DatabaseManager::new("sqlite::memory:").await.unwrap());
    let bus: SharedEventBus = Arc::new(EventBus::new(100));
    let reg = Arc::new(StatusRegistry::new());
    reg.spawn(&bus);
    tokio::task::yield_now().await;
    (WledManager::new(Config::default().wled, db, bus).with_locator(loc, interval), reg)
}

fn port_of(addr: &str) -> u16 {
    addr.rsplit_once(':').unwrap().1.parse().unwrap()
}

async fn poll_n(wled: &WledManager, n: u32) {
    for _ in 0..n {
        wled.poll_health_once().await;
    }
}

#[tokio::test]
async fn moved_controller_is_found_by_name() {
    let loc = Arc::new(FakeLocator::default());
    let (wled, reg) = manager_with(loc.clone(), Duration::ZERO).await;
    let dead = dead_addr().await;
    let (live, _, _) = mock_http(&[("*", 200, r#"{"ver":"16.0.1","mac":"aabbccddeeff"}"#)]).await;
    *wled.controllers.write().await =
        vec![WledController { ip: dead.clone(), name: Some("wled-ab12cd".into()), num_leds: 10, ..Default::default() }];
    loc.found.lock().unwrap().push({
        let mut f = found("wled-ab12cd", "127.0.0.1");
        f.port = port_of(&live);
        f
    });

    // Below the threshold nothing is browsed.
    poll_n(&wled, health::FAIL_THRESHOLD - 1).await;
    assert_eq!(loc.browses.load(Ordering::SeqCst), 0);
    assert_eq!(wled.controllers.read().await[0].ip, dead);

    poll_n(&wled, 1).await;
    assert_eq!(wled.controllers.read().await[0].ip, live);
    assert_eq!(wled.get_status().await[0].ip, live);
    assert!(wait_connected(&reg, &live, true).await, "re-polled at the new address");
    assert!(!reg.snapshot().wled.contains_key(&dead), "old registry key dropped");
    // Config-given name stays, MAC learned from the device after the move.
    assert_eq!(wled.controllers.read().await[0].mac.as_deref(), Some("aabbccddeeff"));
}

#[tokio::test]
async fn ip_only_controller_learns_mac_then_is_found_by_it() {
    let loc = Arc::new(FakeLocator::default());
    let (wled, _reg) = manager_with(loc.clone(), Duration::ZERO).await;
    let (old, old_routes, _) = mock_http(&[("*", 200, r#"{"ver":"16.0.1","mac":"AA:BB:CC:DD:EE:FF"}"#)]).await;
    let (new, _, _) = mock_http(&[("*", 200, r#"{"ver":"16.0.1","mac":"aabbccddeeff"}"#)]).await;
    *wled.controllers.write().await = vec![WledController { ip: old.clone(), num_leds: 10, ..Default::default() }];

    wled.poll_health_once().await;
    assert_eq!(wled.controllers.read().await[0].mac.as_deref(), Some("AA:BB:CC:DD:EE:FF"));

    // The device vanishes from `old`; mDNS lists some other unknown WLED and the real one.
    old_routes.lock().await.insert("*".into(), (500, "{}".into()));
    loc.found.lock().unwrap().extend([found("wled-other", "10.9.9.9"), {
        let mut f = found("wled-new", "127.0.0.1");
        f.port = port_of(&new);
        f
    }]);
    loc.macs.lock().unwrap().insert("10.9.9.9".into(), "001122334455".into());
    loc.macs.lock().unwrap().insert("127.0.0.1".into(), "aabbccddeeff".into());
    poll_n(&wled, health::FAIL_THRESHOLD).await;
    assert_eq!(wled.controllers.read().await[0].ip, new);
}

#[tokio::test]
async fn no_match_leaves_state_untouched() {
    let loc = Arc::new(FakeLocator::default());
    let (wled, _reg) = manager_with(loc.clone(), Duration::ZERO).await;
    let dead = dead_addr().await;
    *wled.controllers.write().await = vec![WledController {
        ip: dead.clone(),
        name: Some("wled-ab12cd".into()),
        mac: Some("aabbccddeeff".into()),
        num_leds: 10,
        ..Default::default()
    }];
    loc.found.lock().unwrap().push(found("wled-someone-else", "10.9.9.9"));
    loc.macs.lock().unwrap().insert("10.9.9.9".into(), "001122334455".into());
    poll_n(&wled, health::FAIL_THRESHOLD + 2).await;
    assert!(loc.browses.load(Ordering::SeqCst) >= 1);
    assert_eq!(wled.controllers.read().await[0].ip, dead);
    assert_eq!(wled.controllers.read().await.len(), 1);
}

#[tokio::test]
async fn mdns_browse_is_rate_limited() {
    let loc = Arc::new(FakeLocator::default());
    let (wled, _reg) = manager_with(loc.clone(), Duration::from_secs(10)).await;
    let dead = dead_addr().await;
    *wled.controllers.write().await =
        vec![WledController { ip: dead, name: Some("wled-ab12cd".into()), num_leds: 10, ..Default::default() }];
    poll_n(&wled, health::FAIL_THRESHOLD + 5).await;
    assert_eq!(loc.browses.load(Ordering::SeqCst), 1, "failing every poll still browses once per interval");
}

#[tokio::test]
async fn ip_swap_repoints_the_realtime_sender() {
    let loc = Arc::new(FakeLocator::default());
    let (wled, _reg) = manager_with(loc, Duration::ZERO).await;
    let listener = std::net::UdpSocket::bind("127.0.0.1:0").unwrap();
    listener.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
    let wled = wled.with_realtime_port(listener.local_addr().unwrap().port());
    // UDP connect() sends nothing, so a made-up old address is fine.
    *wled.controllers.write().await =
        vec![WledController { ip: "10.254.254.1".into(), name: Some("n".into()), num_leds: 10, ..Default::default() }];
    wled.rebuild_sockets().await.unwrap();
    assert_eq!(wled.udp_sockets.read().await[0].0.peer_addr().unwrap().ip().to_string(), "10.254.254.1");

    let moving = wled.controllers.read().await[0].clone();
    wled.apply_move(&moving, "127.0.0.1").await;

    let socks = wled.udp_sockets.read().await;
    assert_eq!(socks.len(), 1);
    assert_eq!(socks[0].0.peer_addr().unwrap().ip().to_string(), "127.0.0.1");
    socks[0].0.send(b"ping").unwrap();
    let mut buf = [0u8; 8];
    assert_eq!(listener.recv(&mut buf).unwrap(), 4);
}

#[tokio::test]
async fn address_less_controller_is_resolved_at_start() {
    let loc = Arc::new(FakeLocator::default());
    loc.found.lock().unwrap().push(found("wled-ab12cd", "10.254.254.7"));
    let db = Arc::new(DatabaseManager::new("sqlite::memory:").await.unwrap());
    let bus: SharedEventBus = Arc::new(EventBus::new(100));
    let mut config = Config::default();
    config.wled.controllers = vec![WledController { name: Some("wled-ab12cd".into()), num_leds: 10, ..Default::default() }];
    let wled = WledManager::new(config.wled, db, bus).with_locator(loc, Duration::ZERO);
    wled.start().await.unwrap();
    assert_eq!(wled.controllers.read().await[0].ip, "10.254.254.7");
}

#[test]
fn name_and_mac_are_optional_in_config() {
    let c: WledController = serde_yaml::from_str("{ip: 10.0.0.5, num_leds: 180}").unwrap();
    assert!(c.name.is_none() && c.mac.is_none());
    let c: WledController = serde_yaml::from_str("{name: wled-ab12cd, mac: 'AA:BB:CC:DD:EE:FF', num_leds: 180}").unwrap();
    assert!(c.ip.is_empty());
    assert_eq!(c.name.as_deref(), Some("wled-ab12cd"));
}

/// The realtime loop feeds the diagnostics counters: frames and timing per controller, and a
/// refused destination counts as send errors (the LED output itself is covered above).
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn realtime_loop_counts_frames_timing_and_send_errors() {
    let rx = std::net::UdpSocket::bind("127.0.0.1:0").unwrap();
    rx.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
    let port = rx.local_addr().unwrap().port();
    let config = Config::default();
    let db = Arc::new(DatabaseManager::new("sqlite::memory:").await.unwrap());
    let bus: SharedEventBus = Arc::new(EventBus::new(100));
    let wled = WledManager::new(config.wled.clone(), db, bus).with_realtime_port(port);
    wled.set_controllers_for_test(&["127.0.0.1"]).await;
    wled.rebuild_sockets().await.unwrap();
    wled.start_realtime_mode(ArenaState::Shout).await.unwrap();
    let mut buf = [0u8; 2048];
    for _ in 0..6 {
        rx.recv_from(&mut buf).unwrap();
    }
    let c = wled.stats().snapshot()["127.0.0.1"].clone();
    assert!(c.frames >= 5, "frames {}", c.frames);
    assert_eq!(c.send_errors, 0);
    assert_eq!(c.dest.map(|d| d.to_string()).as_deref(), Some("127.0.0.1"));
    assert!(c.source.is_some(), "the local source address is recorded");
    let r = wled.loop_stats().report(Duration::from_secs(30));
    assert!(r.running);
    assert_eq!(r.state.as_deref(), Some("SHOUT"));
    assert_eq!(r.target_interval_ms, 33.0);
    assert!(r.frames_total >= 5);
    let interval = r.interval.expect("intervals recorded");
    assert!(interval.p50_ms > 20.0 && interval.p50_ms < 60.0, "{interval:?}");

    // Nobody listens any more: loopback answers with ICMP port unreachable, the next sends fail.
    drop(rx);
    let mut errors = 0;
    for _ in 0..40 {
        tokio::time::sleep(Duration::from_millis(50)).await;
        errors = wled.stats().snapshot()["127.0.0.1"].send_errors;
        if errors > 0 {
            break;
        }
    }
    assert!(errors > 0, "refused sends are counted");
    assert!(wled.stats().snapshot()["127.0.0.1"].last_error.is_some());

    wled.stop_realtime_mode().await;
    assert!(!wled.loop_stats().report(Duration::from_secs(30)).running);
}

/// The health poll records its round trip and the controller's Wi-Fi figures.
#[tokio::test]
async fn health_poll_records_latency_and_wifi() {
    let info = r#"{"ver":"0.15.0","leds":{"count":30,"fps":29},"wifi":{"rssi":-67,"signal":66,"channel":11},"uptime":1234}"#;
    let (addr, _routes, _seen) = mock_http(&[("GET /json/info", 200, info), ("GET /json/cfg", 404, "")]).await;
    let config = Config::default();
    let db = Arc::new(DatabaseManager::new("sqlite::memory:").await.unwrap());
    let bus: SharedEventBus = Arc::new(EventBus::new(100));
    let wled = WledManager::new(config.wled.clone(), db, bus);
    wled.set_controllers_for_test(&[addr.as_str()]).await;
    wled.poll_health_once().await;
    let dead = dead_addr().await;
    wled.set_controllers_for_test(&[dead.as_str()]).await;
    wled.poll_health_once().await;
    let m = wled.stats().snapshot();
    let c = &m[&addr];
    assert_eq!((c.polls_ok, c.wifi_rssi, c.wled_fps, c.uptime_sec), (1, Some(-67), Some(29), Some(1234)));
    assert_eq!(c.poll_ms.len(), 1);
    assert_eq!(m[&dead].polls_failed, 1);
}

fn solid() -> WledEffect {
    WledEffect { effect: "solid".into(), ..Default::default() }
}

async fn manager() -> WledManager {
    let db = Arc::new(DatabaseManager::new("sqlite::memory:").await.unwrap());
    let bus: SharedEventBus = Arc::new(EventBus::new(100));
    WledManager::new(Config::default().wled, db, bus)
}

/// A blackholed controller (listed first) must not delay the live one: the live controller gets
/// the state at once, and the call returns after about one control timeout, not one per dead
/// controller.
#[tokio::test]
async fn blackholed_controller_does_not_delay_live_one() {
    let wled = manager().await;
    let (hole1, _) = crate::test_util::blackhole_addr().await;
    let (hole2, _) = crate::test_util::blackhole_addr().await;
    let (live, _, seen) = mock_http(&[("*", 200, "{}"), ("GET /json/effects", 200, r#"["Solid"]"#)]).await;
    wled.set_controllers_for_test(&[&hole1, &hole2, &live]).await;

    let fx = solid();
    let started = Instant::now();
    let applied = tokio::time::timeout(Duration::from_secs(5), async {
        let (n, _) = tokio::join!(wled.apply_effect(&fx), async {
            while !seen.lock().await.iter().any(|r| r.starts_with("POST /json/state")) {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
            assert!(started.elapsed() < Duration::from_millis(400), "live controller waited {:?}", started.elapsed());
        });
        n
    })
    .await
    .expect("apply_effect hung");
    assert_eq!(applied.unwrap(), 1);
    // Two dead controllers in parallel: one control timeout (1 s) plus the effect-list fetch.
    assert!(started.elapsed() < Duration::from_millis(2500), "took {:?}", started.elapsed());
}

/// Power and fault-light pushes and the health poll fan out too.
#[tokio::test]
async fn power_fault_and_health_poll_are_concurrent() {
    let wled = manager().await.with_http_timeouts(Duration::from_millis(300), Duration::from_millis(500));
    let (hole, _) = crate::test_util::blackhole_addr().await;
    let (live, _, seen) = mock_http(&[("*", 200, "{}")]).await;
    wled.set_controllers_for_test(&[&hole, &live]).await;
    let started = Instant::now();
    wled.set_power(false).await.unwrap();
    wled.set_fault_light(FaultKind::Error).await;
    wled.poll_health_once().await;
    // Three calls, each bounded by its own timeout (0.3 + 0.3 + 0.5), not summed per controller.
    assert!(started.elapsed() < Duration::from_millis(1600), "took {:?}", started.elapsed());
    let seen = seen.lock().await;
    assert!(seen.iter().filter(|r| r.starts_with("POST /json/state")).count() >= 2);
    assert!(seen.iter().any(|r| r.starts_with("GET /json/info")));
}

/// While a push to a slow controller is in flight, a newer one replaces the pending older one:
/// the superseded caller learns so at once and the stale payload is never sent.
#[tokio::test]
async fn newer_push_supersedes_pending_for_slow_controller() {
    let client = Client::builder().timeout(Duration::from_millis(400)).build().unwrap();
    let gate = push::PushGate::new(client);
    let (hole, accepted) = crate::test_util::blackhole_addr().await;
    let started = Instant::now();
    let a = gate.submit(&hole, json!({"n": "a"}));
    tokio::time::sleep(Duration::from_millis(50)).await; // a is in flight
    let b = gate.submit(&hole, json!({"n": "b"}));
    let c = gate.submit(&hole, json!({"n": "c"}));
    assert_eq!(b.await.unwrap(), Push::Superseded);
    assert!(started.elapsed() < Duration::from_millis(300), "superseded answer must not wait for the timeout");
    assert!(matches!(a.await.unwrap(), Push::Failed(_)));
    assert!(matches!(c.await.unwrap(), Push::Failed(_)));
    // a and c were sent (two connections), b never was.
    assert_eq!(accepted.load(std::sync::atomic::Ordering::SeqCst), 2);
}

/// A slow controller's backlog never delays another controller's pushes.
#[tokio::test]
async fn slow_controller_does_not_queue_behind_fast_one() {
    let client = Client::builder().timeout(Duration::from_millis(400)).build().unwrap();
    let gate = push::PushGate::new(client);
    let (hole, _) = crate::test_util::blackhole_addr().await;
    let (live, _, _) = mock_http(&[("*", 200, "{}")]).await;
    let slow = gate.submit(&hole, json!({"on": false}));
    let started = Instant::now();
    assert_eq!(gate.push(&live, json!({"on": true})).await, Push::Ok);
    assert!(started.elapsed() < Duration::from_millis(200));
    drop(slow);
}

/// End to end through the realtime loop: with `led.beat_layer` on and the music clock playing a
/// file with a grid, the FIGHT frames light the floor of each strip more than with the music
/// stopped (the loop reads the clock, switches grids and draws per strip).
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn fight_beat_layer_lights_the_floor_while_music_plays() {
    use crate::config::StripConfig;
    use crate::led::beat::BeatGrid;
    let rx = std::net::UdpSocket::bind("127.0.0.1:0").unwrap();
    let port = rx.local_addr().unwrap().port();
    let mut config = Config::default();
    config.wled.effects.fight.effect = "realtime".into();
    let db = Arc::new(DatabaseManager::new("sqlite::memory:").await.unwrap());
    let bus: SharedEventBus = Arc::new(EventBus::new(100));
    let (clock, pos) = crate::services::music_manager::MusicClock::fixed("song.mp3", 0.0);
    let grid = BeatGrid { beats: (0..2000).map(|i| i as f64 * 0.4).collect(), accent: vec![1.0; 2000], ..Default::default() };
    let grids = std::collections::HashMap::from([("song.mp3".to_string(), Arc::new(grid))]);
    let led = LedConfig { beat_layer: true, fight_presets: vec![], ..LedConfig::default() };
    let wled = Arc::new(
        WledManager::new(config.wled.clone(), db, bus.clone())
            .with_led_config(led)
            .with_beat_layer(BeatSource { clock, grids: Arc::new(grids) })
            .with_realtime_port(port),
    );
    *wled.controllers.write().await = vec![WledController {
        ip: "127.0.0.1".into(),
        num_leds: 120,
        strips: vec![StripConfig { column: 0, leds: 60, reverse: false, dead_leds: 0 }, StripConfig { column: 1, leds: 60, reverse: true, dead_leds: 0 }],
        auto_layout: false,
        ..Default::default()
    }];
    wled.rebuild_sockets().await.unwrap();
    wled.clone().start_event_loop();
    rx.set_read_timeout(Some(Duration::from_secs(2))).unwrap();

    // floor = the lowest 8 LEDs of each strip (strip 1 is reversed: the end of the frame)
    let floor_sum = |rx: &std::net::UdpSocket, frames: usize| -> u64 {
        (0..frames)
            .map(|_| {
                let f = last_of(rx, 1);
                f[..8 * 3].iter().chain(&f[f.len() - 8 * 3..]).map(|&b| b as u64).sum::<u64>()
            })
            .sum()
    };
    let mut t = 0.0;
    let ticker = {
        let pos = pos.clone();
        tokio::spawn(async move {
            loop {
                pos.set(Some(t));
                t += 0.02;
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
    };
    bus.publish(Event::state_changed(ArenaState::Shout, ArenaState::Fight));
    let _ = last_of(&rx, 5);
    let playing = floor_sum(&rx, 40);
    ticker.abort();
    pos.set(None);
    let _ = last_of(&rx, 5);
    let stopped = floor_sum(&rx, 40);
    eprintln!("beat floor: playing {playing}, stopped {stopped}");
    assert!(playing > stopped * 3 / 2, "beat glow on the floor: playing {playing}, stopped {stopped}");
    wled.stop_realtime_mode().await;
}

// ---- the event loop never waits for a controller ----

async fn wait_for_post(seen: &crate::test_util::Seen) {
    tokio::time::timeout(Duration::from_secs(3), async {
        while !seen.lock().await.iter().any(|r| r.starts_with("POST /json/state")) {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .expect("no state posted");
}

/// A running manager with SHOUT as a realtime scene and the given controllers.
async fn looping_manager(ips: &[&str]) -> (Arc<WledManager>, SharedEventBus) {
    let mut config = Config::default();
    config.wled.effects.shout.effect = "realtime".into();
    let db = Arc::new(DatabaseManager::new("sqlite::memory:").await.unwrap());
    let bus: SharedEventBus = Arc::new(EventBus::new(100));
    let wled = Arc::new(WledManager::new(config.wled.clone(), db, bus.clone()));
    wled.set_controllers_for_test(ips).await;
    wled.rebuild_sockets().await.unwrap();
    wled.clone().start_event_loop();
    (wled, bus)
}

/// With a controller that never answers, SHOUT after STANDBY starts streaming at once: the
/// realtime scene does not wait behind the STANDBY push.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn shout_realtime_starts_at_once_with_a_blackholed_controller() {
    let (hole, _) = crate::test_util::blackhole_addr().await;
    let (wled, bus) = looping_manager(&[&hole]).await;
    bus.publish(Event::state_changed(ArenaState::Off, ArenaState::Standby));
    tokio::time::sleep(Duration::from_millis(50)).await; // the STANDBY push is now stuck on the hole
    let started = Instant::now();
    bus.publish(Event::state_changed(ArenaState::Standby, ArenaState::Shout));
    let stats = wled.loop_stats();
    while !stats.report(Duration::from_secs(1)).running {
        assert!(started.elapsed() < Duration::from_millis(300), "SHOUT realtime started late");
        tokio::time::sleep(Duration::from_millis(2)).await;
    }
    while stats.frames_total() == 0 {
        assert!(started.elapsed() < Duration::from_millis(300), "first SHOUT frame late");
        tokio::time::sleep(Duration::from_millis(2)).await;
    }
    let latency = stats.report(Duration::from_secs(1)).start_latency_ms.expect("start latency recorded");
    assert!(latency < 100.0, "start to first frame {latency} ms");
}

/// The HTTP states still reach a live controller next to a dead one, and the latest wins.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn http_states_reach_a_live_controller_and_the_latest_wins() {
    let (hole, _) = crate::test_util::blackhole_addr().await;
    let (live, _, seen) = mock_http(&[("*", 200, "{}")]).await;
    let (wled, bus) = looping_manager(&[&hole, &live]).await;
    bus.publish(Event::state_changed(ArenaState::Off, ArenaState::Standby));
    bus.publish(Event::state_changed(ArenaState::Standby, ArenaState::Off));
    tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            let off = seen.lock().await.iter().any(|r| r.starts_with("POST /json/state") && r.ends_with(r#"{"on":false}"#));
            if off {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("OFF never reached the live controller");
    // Nothing newer than OFF follows it.
    tokio::time::sleep(Duration::from_millis(100)).await;
    let last = last_state_post(&seen).await;
    assert_eq!(last, json!({"on": false}));
    drop(wled);
}

/// Adopting a controller returns at once (its probe and flash run later), and the green flash
/// goes out through the gate.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn add_controller_returns_at_once_and_flashes_through_the_gate() {
    let (hole, accepted) = crate::test_util::blackhole_addr().await;
    let wled = Arc::new(manager().await);
    let started = Instant::now();
    wled.add_controller(hole.clone()).await.unwrap();
    assert!(started.elapsed() < Duration::from_millis(200), "add_controller took {:?}", started.elapsed());
    assert_eq!(wled.controllers.read().await.len(), 1);
    assert_eq!(wled.udp_sockets.read().await.len(), 1, "realtime socket exists at once");
    // The probe (a health-client GET) and the flash are made in the background.
    tokio::time::timeout(Duration::from_secs(2), async {
        while accepted.load(std::sync::atomic::Ordering::SeqCst) == 0 {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("background probe/flash never connected");

    let (live, _, seen) = mock_http(&[("*", 200, "{}")]).await;
    wled.add_controller(live).await.unwrap();
    wait_for_post(&seen).await;
    let green = last_state_post(&seen).await;
    assert_eq!(green["seg"][0]["col"][0], json!([0, 255, 0]));
}

/// Building the push payload reads the version cache only: an unknown version means the
/// fallback effect and no request, and the first version the poll learns re-applies the state.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn payload_building_makes_no_request_for_an_unknown_version() {
    let (wled, seen) = idle_manager(INFO_16, 0).await;
    wled.versions.lock().unwrap().clear();
    let wled = Arc::new(wled);
    let state = ArenaState::Standby;
    let pushes = wled.desired_pushes(state).await;
    assert_eq!(pushes.len(), 1);
    assert!(seen.lock().await.is_empty(), "no request while building: {:?}", seen.lock().await);
    assert!(pushes[0].1["seg"].as_array().unwrap().iter().all(|s| s["bm"] != 6), "fallback effect: no multiply layer");

    // The poll learns the version and wakes the applier, which now builds the overlay.
    wled.clone().spawn_applier();
    *wled.current_state.write().await = state;
    wled.poll_health_once().await;
    tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            let overlaid = seen.lock().await.iter().any(|r| r.starts_with("POST /json/state") && r.contains(r#""bm":6"#));
            if overlaid {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("applier did not re-apply after the version was learned");
}

/// STANDBY by default is the brain's realtime breath (Yarden 6.12): the HTTP side only switches the strip on at the
/// standby master brightness (after OFF it is off; SHOUT / FIGHT keep running at that brightness, as with the old
/// WLED effect), while OFF (Stop, schedule closed) still switches it off and streams nothing.
#[tokio::test]
async fn standby_breath_is_realtime_and_off_stays_dark() {
    let config = Config::default();
    let db = Arc::new(DatabaseManager::new("sqlite::memory:").await.unwrap());
    let bus: SharedEventBus = Arc::new(EventBus::new(100));
    let wled = WledManager::new(config.wled.clone(), db, bus);
    wled.set_controllers_for_test(&["127.0.0.1:9"]).await;
    assert!(wled.is_realtime(ArenaState::Standby));
    let pushes = wled.desired_pushes(ArenaState::Standby).await;
    assert_eq!(pushes.len(), 1);
    assert_eq!(pushes[0].1, json!({ "on": true, "bri": config.wled.effects.standby_brightness }));
    assert!(!wled.is_realtime(ArenaState::Off));
    let off = wled.desired_pushes(ArenaState::Off).await;
    assert_eq!(off[0].1, json!({ "on": false }), "OFF: the strip is switched off");
    assert!(matches!(Scene::new(ArenaState::Off, &crate::config::LedConfig::default()), Scene::Dark));
}

/// `/json/cfg` of a field controller (WLED 16.0.1): the strip plus a 1-LED 5-channel PWM output
/// overlapping it at 0 (left in the board's default config). The PWM output is not a strip.
#[test]
fn analog_outputs_are_not_strips() {
    let cfg: serde_json::Value = serde_json::from_str(include_str!("fixtures/cfg_16_0_1_strip_and_pwm.json")).unwrap();
    let outs = probe::parse_cfg(&cfg).unwrap();
    assert_eq!(outs, vec![WledOutput { start: 0, len: 180, rev: false, order: 0 }]);
}

const MAC_A: &str = "fc012c615044";
const INFO_MAC_A: &str = r#"{"mac":"fc012c615044","ver":"16.0.1","leds":{"count":180}}"#;

/// A configured controller (by MAC, with its column and dead prefix) whose address changed,
/// next to a discovered entry at the new address: the first poll there merges them, so the
/// device keeps its configured settings and is driven once.
#[tokio::test]
async fn a_discovered_controller_with_a_configured_mac_takes_over_that_configuration() {
    let config = Config::default();
    let db = Arc::new(DatabaseManager::new("sqlite::memory:").await.unwrap());
    let bus: SharedEventBus = Arc::new(EventBus::new(100));
    let mut events = bus.subscribe();
    let wled = WledManager::new(config.wled.clone(), db, bus);
    let (addr, _routes, _seen) = mock_http(&[("GET /json/cfg", 200, CFG_ONE), ("GET /json/info", 200, INFO_MAC_A)]).await;
    *wled.controllers.write().await = vec![
        WledController { ip: "10.254.254.1".into(), num_leds: 180, ..Default::default() }, // column 0, another device
        WledController {
            ip: "10.254.254.2".into(), // stale
            mac: Some("FC:01:2C:61:50:44".into()),
            num_leds: 180,
            strips: vec![StripConfig { column: 3, leds: 180, reverse: false, dead_leds: 0 }],
            dead_leds: 20,
            ..Default::default()
        },
        WledController { ip: addr.clone(), num_leds: 180, auto_layout: true, discovered: true, ..Default::default() },
    ];
    wled.poll_one(&addr).await;
    let cs = wled.controllers.read().await.clone();
    assert_eq!(cs.len(), 2, "the discovered duplicate is gone");
    assert_eq!(cs[0].strip_specs(0)[0].column, 0, "the other controller keeps its column");
    let c = &cs[1];
    assert_eq!(c.ip, addr);
    assert!(!c.discovered);
    assert_eq!((c.strips[0].column, c.strip_specs(1)[0].dead_leds), (3, 20), "configured column and dead prefix");
    let moved = std::iter::from_fn(|| events.try_recv()).any(|e| matches!(e, Event::WledMoved { ref new, .. } if *new == addr));
    assert!(moved, "WledMoved published");
    // later polls agree: nothing moves again
    wled.poll_one(&addr).await;
    assert_eq!(wled.controllers.read().await.len(), 2);
}

/// DHCP gave a configured controller's address to another device: the entry is not drawn on
/// that device; it is looked for again (address cleared) and keeps its settings.
#[tokio::test]
async fn a_configured_mac_answering_differently_is_looked_for_again() {
    let (wled, _seen) = probe_manager(
        vec![WledController { mac: Some("aabbccddeeff".into()), num_leds: 180, dead_leds: 5, ..Default::default() }],
        CFG_ONE,
        INFO_MAC_A,
    )
    .await;
    let ip = wled.controllers.read().await[0].ip.clone();
    wled.poll_one(&ip).await;
    let c = wled.controllers.read().await[0].clone();
    assert!(c.ip.is_empty(), "address cleared, got {}", c.ip);
    assert_eq!((c.mac.as_deref(), c.dead_leds), (Some("aabbccddeeff"), 5));
}

/// First contact with an entry without a MAC learns it (unchanged behaviour).
#[tokio::test]
async fn first_contact_learns_the_mac() {
    let (wled, _seen) = probe_manager(vec![one_strip(180)], CFG_ONE, INFO_MAC_A).await;
    let ip = wled.controllers.read().await[0].ip.clone();
    wled.poll_one(&ip).await;
    assert_eq!(wled.controllers.read().await[0].mac.as_deref(), Some(MAC_A));
}

/// Address swap: configured A was at X and is now at Y, where nobody is configured. The poll
/// of Y moves A there even though no entry was at Y.
#[tokio::test]
async fn a_configured_mac_answering_at_an_unknown_address_moves_there() {
    let config = Config::default();
    let db = Arc::new(DatabaseManager::new("sqlite::memory:").await.unwrap());
    let bus: SharedEventBus = Arc::new(EventBus::new(100));
    let wled = WledManager::new(config.wled.clone(), db, bus);
    let (addr, _routes, _seen) = mock_http(&[("GET /json/cfg", 200, CFG_ONE), ("GET /json/info", 200, INFO_MAC_A)]).await;
    *wled.controllers.write().await =
        vec![WledController { ip: String::new(), mac: Some(MAC_A.into()), num_leds: 180, dead_leds: 20, ..Default::default() }];
    wled.poll_one(&addr).await;
    let c = wled.controllers.read().await[0].clone();
    assert_eq!((c.ip.as_str(), c.dead_leds), (addr.as_str(), 20));
}

/// Unaddressed entries are not polled ("http:///json/info") and get no socket.
#[tokio::test]
async fn unaddressed_entries_get_no_socket() {
    let config = Config::default();
    let db = Arc::new(DatabaseManager::new("sqlite::memory:").await.unwrap());
    let bus: SharedEventBus = Arc::new(EventBus::new(100));
    let wled = WledManager::new(config.wled.clone(), db, bus);
    *wled.controllers.write().await = vec![
        WledController { mac: Some(MAC_A.into()), num_leds: 10, ..Default::default() },
        WledController { ip: "127.0.0.1".into(), num_leds: 10, strips: vec![StripConfig { column: 1, leds: 10, reverse: false, dead_leds: 0 }], ..Default::default() },
    ];
    wled.rebuild_sockets().await.unwrap();
    let socks = wled.udp_sockets.read().await;
    assert_eq!(socks.len(), 1);
    assert_eq!(socks[0].2, "127.0.0.1");
}

// ---- FIGHT's red shout bar through the brain (verifier, 10.12: `led.fight_shout_red`, led::layers::ShoutRed)

/// A station whose stored `led` section predates the key gets the red bar (code default 1); an explicit 0 stays 0.
#[test]
fn fight_shout_red_is_on_for_a_stored_led_section_without_the_key() {
    let mut sections = serde_json::Map::new();
    sections.insert("led".into(), serde_json::json!({ "shout_meter_fight_scale": 0.5, "beat_layer": true }));
    assert_eq!(Config::from_sections(&sections).unwrap().led.fight_shout_red, 1.0);
    assert_eq!(Config::from_sections(&serde_json::Map::new()).unwrap().led.fight_shout_red, 1.0, "empty database");
    sections.insert("led".into(), serde_json::json!({ "fight_shout_red": 0 }));
    assert_eq!(Config::from_sections(&sections).unwrap().led.fight_shout_red, 0.0);
    assert_eq!(scene_style(&LedConfig::default()).fight_shout_red, 1.0, "the default reaches the scene style");
}

/// End to end on the bytes the brain sends: default `led` config (presets, Punch v2, beat layer with a song playing), a strip with
/// a dead prefix (Avishai's offset) and a reversed one. A detected shout in FIGHT turns the strips pure red from the first visible
/// LED to about 0.85; a punch during the shout still flashes the whole visible strip; with the setting at 0 no red run shows.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn fight_shout_turns_the_strips_red_after_the_dead_prefix_and_a_punch_still_flashes() {
    use crate::config::StripConfig;
    use crate::led::beat::BeatGrid;
    async fn run(red: f32) -> (usize, usize, usize, bool) {
        let rx = std::net::UdpSocket::bind("127.0.0.1:0").unwrap();
        let port = rx.local_addr().unwrap().port();
        let mut config = Config::default();
        config.wled.effects.fight.effect = "realtime".into();
        let db = Arc::new(DatabaseManager::new("sqlite::memory:").await.unwrap());
        let bus: SharedEventBus = Arc::new(EventBus::new(100));
        let (clock, pos) = crate::services::music_manager::MusicClock::fixed("song.mp3", 0.0);
        let grid = BeatGrid { beats: (0..2000).map(|i| i as f64 * 0.4).collect(), accent: vec![1.0; 2000], ..Default::default() };
        let grids = std::collections::HashMap::from([("song.mp3".to_string(), Arc::new(grid))]);
        let led = LedConfig { beat_layer: true, fight_shout_red: red, ..LedConfig::default() };
        let wled = Arc::new(
            WledManager::new(config.wled.clone(), db, bus.clone())
                .with_led_config(led)
                .with_beat_layer(BeatSource { clock, grids: Arc::new(grids) })
                .with_realtime_port(port),
        );
        *wled.controllers.write().await = vec![WledController {
            ip: "127.0.0.1".into(),
            num_leds: 200,
            strips: vec![
                StripConfig { column: 0, leds: 100, reverse: false, dead_leds: 10 },
                StripConfig { column: 1, leds: 100, reverse: true, dead_leds: 0 },
            ],
            auto_layout: false,
            ..Default::default()
        }];
        wled.rebuild_sockets().await.unwrap();
        wled.clone().start_event_loop();
        rx.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
        let ticker = {
            let pos = pos.clone();
            tokio::spawn(async move {
                let mut t = 0.0;
                loop {
                    pos.set(Some(t));
                    t += 0.02;
                    tokio::time::sleep(Duration::from_millis(20)).await;
                }
            })
        };
        let pure = |p: &[u8]| p[0] >= 230 && p[1] <= 25 && p[2] <= 25;
        // red run from the floor: strip 0 after its 10 dead LEDs (90 visible), strip 1 from its last LED down (100 visible)
        let runs = |f: &[u8]| -> (usize, usize) {
            let (a, b) = f.split_at(100 * 3);
            (a[30..].chunks(3).take_while(|p| pure(p)).count(), b.chunks(3).rev().take_while(|p| pure(p)).count())
        };
        // packets queue in the socket while the test sleeps: drop them before each measurement
        let drain = |rx: &std::net::UdpSocket| {
            rx.set_read_timeout(Some(Duration::from_millis(5))).unwrap();
            let mut buf = [0u8; 2048];
            while rx.recv_from(&mut buf).is_ok() {}
            rx.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
        };
        bus.publish(Event::state_changed(ArenaState::Shout, ArenaState::Fight));
        tokio::time::sleep(Duration::from_millis(1600)).await; // the fight-start explosion has passed
        drain(&rx);
        let calm = (0..15).map(|_| { let f = last_of(&rx, 1); let (a, b) = runs(&f); a.max(b) }).max().unwrap();
        drain(&rx);
        bus.publish(Event::shout_detected(1.0, 0.5, -20.0));
        let mut best = (0, 0);
        let mut dead_dark = true;
        for _ in 0..12 {
            let f = last_of(&rx, 1);
            dead_dark &= f[..30].iter().all(|&v| v == 0);
            let r = runs(&f);
            best = (best.0.max(r.0), best.1.max(r.1));
        }
        // a punch while the shout is held up by more detections: the whole visible strip whitish on some frame
        drain(&rx);
        bus.publish(Event::shout_detected(1.0, 0.5, -20.0));
        bus.publish(Event::PunchScored { points: 0.0, intensity: 90.0, strong: true, timing: 1.0, fall_sec: 1.0, festive: 0.0 });
        let mut flash = false;
        for _ in 0..8 {
            let f = last_of(&rx, 1);
            flash |= f[30..].chunks(3).all(|p| p[1] >= 100 && p[2] >= 100);
        }
        ticker.abort();
        wled.stop_realtime_mode().await;
        (calm, best.0, best.1, flash && dead_dark)
    }
    let (calm, a, b, ok) = run(1.0).await;
    eprintln!("fight red: before {calm}, strip0 {a}/90, strip1 {b}/100, flash+dark prefix {ok}");
    assert!(calm < 5, "no red run before the shout: {calm}");
    assert!((72..=80).contains(&a), "strip 0: red from its first visible LED to about 0.85 of 90, got {a}");
    assert!((80..=88).contains(&b), "strip 1 (reversed): red from its bottom to about 0.85 of 100, got {b}");
    assert!(ok, "the punch flashes over the red and the dead prefix stays dark");
    let (_, a0, b0, _) = run(0.0).await;
    assert!(a0 < 5 && b0 < 5, "fight_shout_red 0: no red run ({a0}, {b0})");
}

// ---- startup detection, background detection, persisted addresses ----

/// A manager whose config (also stored in the config DB) lists `controllers`, on a scripted network.
async fn configured_manager(loc: Arc<FakeLocator>, controllers: Vec<WledController>) -> (Arc<WledManager>, SharedDatabaseManager) {
    let db = Arc::new(DatabaseManager::new("sqlite::memory:").await.unwrap());
    let bus: SharedEventBus = Arc::new(EventBus::new(100));
    let mut cfg = Config::default().wled;
    cfg.controllers = controllers;
    db.config().set_section("wled", serde_json::to_value(&cfg).unwrap(), "test").await.unwrap();
    (Arc::new(WledManager::new(cfg, db.clone(), bus).with_locator(loc, Duration::ZERO)), db)
}

fn named(ip: &str, name: &str) -> WledController {
    WledController { ip: ip.into(), name: Some(name.into()), num_leds: 10, ..Default::default() }
}

async fn stored_ips(db: &SharedDatabaseManager) -> Vec<String> {
    let wled = db.config().get_section("wled").await.unwrap().unwrap();
    wled["controllers"].as_array().unwrap().iter().map(|c| c["ip"].as_str().unwrap_or_default().to_string()).collect()
}

/// DHCP shuffled the controllers since the last run: start finds each one by name before the
/// first frame, remembers the new addresses, and keeps no device row at an old address.
#[tokio::test]
async fn start_finds_configured_controllers_at_their_new_addresses_and_remembers_them() {
    let loc = Arc::new(FakeLocator::default());
    loc.found.lock().unwrap().extend([found("led-a", "10.254.0.2"), found("led-b", "10.254.0.3")]);
    let (wled, db) = configured_manager(loc.clone(), vec![named("10.254.0.1", "led-a"), named("10.254.0.2", "led-b")]).await;
    db.add_device("led-a._wled._tcp.local.", "wled", "10.254.0.1", 80, None).await.unwrap();
    wled.start().await.unwrap();
    let ips: Vec<String> = wled.controllers.read().await.iter().map(|c| c.ip.clone()).collect();
    assert_eq!(ips, ["10.254.0.2", "10.254.0.3"]);
    assert_eq!(stored_ips(&db).await, ["10.254.0.2", "10.254.0.3"], "stored config follows");
    let rows: Vec<(String, String)> = db.get_devices().await.unwrap().into_iter().map(|d| (d.name, d.host)).collect();
    assert!(!rows.iter().any(|(_, h)| h == "10.254.0.1"), "no row at the old address: {rows:?}");
    assert_eq!(loc.browses.load(Ordering::SeqCst), 1, "one browse at startup");
}

/// Background detection: nothing is browsed while every configured controller answers; one that
/// has no address is looked for and, once found, its address is stored.
#[tokio::test]
async fn detection_browses_only_while_a_configured_controller_is_missing() {
    let loc = Arc::new(FakeLocator::default());
    let (wled, db) = configured_manager(loc.clone(), vec![named("10.254.0.1", "led-a"), named("10.254.0.2", "led-b")]).await;
    *wled.controllers.write().await = vec![named("10.254.0.1", "led-a"), named("10.254.0.2", "led-b")];
    wled.detect_once().await;
    assert_eq!(loc.browses.load(Ordering::SeqCst), 0, "all present: no browse");

    wled.controllers.write().await[1].ip.clear(); // led-b lost its address
    wled.detect_once().await;
    assert_eq!(loc.browses.load(Ordering::SeqCst), 1);
    assert_eq!(wled.controllers.read().await[1].ip, "", "not on the network yet");

    loc.found.lock().unwrap().push(found("led-b", "10.254.0.9"));
    wled.detect_once().await;
    assert_eq!(wled.controllers.read().await[1].ip, "10.254.0.9");
    assert_eq!(stored_ips(&db).await, ["10.254.0.1", "10.254.0.9"]);
}

/// A controller found again by its MAC under another address (health poll) is stored there too.
#[tokio::test]
async fn a_move_found_by_mac_is_stored() {
    let loc = Arc::new(FakeLocator::default());
    let (addr, _routes, _seen) = mock_http(&[("GET /json/cfg", 200, CFG_ONE), ("GET /json/info", 200, INFO_MAC_A)]).await;
    let stale = WledController { ip: "10.254.254.2".into(), mac: Some(MAC_A.into()), num_leds: 180, ..Default::default() };
    let (wled, db) = configured_manager(loc, vec![stale.clone()]).await;
    *wled.controllers.write().await =
        vec![stale, WledController { ip: addr.clone(), num_leds: 180, auto_layout: true, discovered: true, ..Default::default() }];
    wled.poll_one(&addr).await;
    assert_eq!(stored_ips(&db).await, [addr]);
}
