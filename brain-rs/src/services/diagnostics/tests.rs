use super::counters::SendOutcome;
use super::*;
use std::path::Path;

fn fixture() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("src/services/testdata/pi_vitals")
}

fn diag() -> Diagnostics {
    Diagnostics::new(Arc::default(), Arc::default(), Arc::default()).with_root(fixture())
}

/// Two samples 10 s apart; the second one sees the counters of `bump`.
fn sampled(d: &Diagnostics, bump: impl Fn(&mut Reading)) {
    let first = vitals::read_all(&d.root, None);
    let mut second = first.clone();
    bump(&mut second);
    let t0 = Instant::now() - Duration::from_secs(10);
    d.add_sample(t0, first);
    d.add_sample(Instant::now(), second);
}

#[test]
fn report_combines_controllers_routes_and_vitals() {
    let d = diag();
    d.wled.set_route("192.0.2.40", Some("192.0.2.40".parse().unwrap()), Some("192.0.2.10".parse().unwrap()));
    d.wled.set_route("198.51.100.7", Some("198.51.100.7".parse().unwrap()), Some("198.51.100.1".parse().unwrap()));
    sampled(&d, |r| {
        let w = r.ifaces.get_mut("wlan0").unwrap();
        w.tx_errs += 2;
        w.rx_drop += 50;
        r.udp.as_mut().unwrap().sndbuf_errors += 3;
        r.cpu.as_mut().unwrap().all.0 += 200;
        r.cpu.as_mut().unwrap().all.1 += 400;
    });
    let r = d.report();
    assert!(r.window_sec >= 9.0, "{}", r.window_sec);
    let eth = r.controllers.iter().find(|c| c.ip == "192.0.2.40").unwrap();
    assert_eq!((eth.iface.as_deref(), eth.gateway.as_deref()), (Some("eth0"), None));
    assert_eq!(eth.source_ip.as_deref(), Some("192.0.2.10"));
    let ap = r.controllers.iter().find(|c| c.ip == "198.51.100.7").unwrap();
    assert_eq!(ap.iface.as_deref(), Some("wlan0"));

    let s = r.system.as_ref().unwrap();
    assert_eq!(s.udp_sndbuf_errors_window, Some(3));
    assert!((s.cpu_pct.unwrap() - 50.0).abs() < 0.01);
    let wlan = s.interfaces.iter().find(|i| i.name == "wlan0").unwrap();
    assert_eq!(wlan.window.as_ref().unwrap().tx_errs, 2);

    let keys: Vec<&str> = r.issues.iter().map(|i| i.key.as_str()).collect();
    assert!(keys.contains(&"pi.undervoltage"), "fixture flags 0x50005: {keys:?}");
    assert!(keys.contains(&"pi.throttled"), "{keys:?}");
    assert!(keys.contains(&"net.sndbuf"), "{keys:?}");
    assert!(keys.contains(&"net.wlan0.errors"), "{keys:?}");
    assert!(!keys.iter().any(|k| k.starts_with("loop.")), "no realtime loop running: {keys:?}");
    assert_eq!(r.level, Level::Bad);
    assert_eq!(r.issues[0].level, Level::Bad, "worst first");
}

#[test]
fn send_errors_and_drops_in_the_window_are_network_issues() {
    let d = diag();
    sampled(&d, |_| {});
    d.wled.record_frame(&[("192.0.2.40", SendOutcome::Sent), ("192.0.2.41", SendOutcome::Error("Network is unreachable (os error 101)".into()))]);
    d.wled.record_frame(&[("192.0.2.40", SendOutcome::WouldBlock)]);
    let r = d.report();
    let net: Vec<&Issue> = r.issues.iter().filter(|i| i.area == Area::Network).collect();
    let t: Vec<&str> = net.iter().map(|i| i.text.as_str()).collect();
    assert!(t.iter().any(|t| t.contains("192.0.2.41: 1 UDP send errors (Network is unreachable")), "{t:?}");
    assert!(t.iter().any(|t| t.contains("192.0.2.40: 1 frames dropped")), "{t:?}");
}

/// A report as a healthy station in FIGHT would produce it.
fn healthy() -> Report {
    Report {
        generated_at: Utc::now(),
        uptime_sec: 600,
        window_sec: 30.0,
        level: Level::Ok,
        issues: vec![],
        realtime: LoopReport {
            running: true,
            state: Some("FIGHT".into()),
            target_fps: 30.3,
            target_interval_ms: 33.0,
            fps: 30.2,
            window_sec: 30.0,
            interval: Some(Spread { p50_ms: 33.0, p99_ms: 36.0, max_ms: 40.0 }),
            render: Some(Spread { p50_ms: 0.05, p99_ms: 0.1, max_ms: 0.3 }),
            send: Some(Spread { p50_ms: 0.02, p99_ms: 0.05, max_ms: 0.2 }),
            frames_total: 18000,
            ..Default::default()
        },
        controllers: vec![ControllerReport {
            ip: "192.0.2.40".into(),
            iface: Some("eth0".into()),
            fps: Some(30.2),
            sent_share: Some(1.0),
            send_errors_window: Some(0),
            would_block_window: Some(0),
            polls_failed_window: Some(0),
            poll_ms: Some(12.0),
            poll_ms_max: Some(25.0),
            wifi_rssi: Some(-60),
            ..Default::default()
        }],
        system: Some(SystemReport {
            load: Some([0.4, 0.5, 0.5]),
            cpus: 4,
            cpu_pct: Some(20.0),
            busiest_core_pct: Some(40.0),
            temp_c: Some(55.0),
            mem_available_mb: Some(500.0),
            throttled: Some(Throttled::from_raw(0)),
            udp_sndbuf_errors_window: Some(0),
            ..Default::default()
        }),
        audio: AudioReport { active: true, nominal_rate: 16000, capture_rate: Some(16000.0), max_gap_ms: Some(12.0), ..Default::default() },
        runtime: RuntimeReport { lateness: Some(Spread { p50_ms: 0.2, p99_ms: 1.5, max_ms: 3.0 }), bus_skipped_window: Some(0), ..Default::default() },
    }
}

#[test]
fn a_healthy_station_has_no_issues() {
    assert_eq!(assess(&healthy()), vec![]);
}

#[test]
fn slow_loop_late_frames_and_stalls_are_flagged() {
    let mut r = healthy();
    r.realtime.fps = 21.0;
    r.realtime.overruns_window = 120;
    r.realtime.dt_capped_window = 2;
    r.realtime.interval = Some(Spread { p50_ms: 33.0, p99_ms: 80.0, max_ms: 400.0 });
    r.runtime.lateness = Some(Spread { p50_ms: 1.0, p99_ms: 60.0, max_ms: 300.0 });
    let issues = assess(&r);
    let find = |k: &str| issues.iter().find(|i| i.key == k).unwrap_or_else(|| panic!("{k} missing: {issues:?}"));
    assert_eq!(find("loop.fps").level, Level::Bad);
    assert_eq!(find("loop.overruns").level, Level::Bad);
    assert_eq!(find("loop.freeze").area, Area::Render);
    assert_eq!(find("rt.lag").level, Level::Bad);
    assert!(find("loop.fps").text.contains("21.0 fps (target 30)"), "{}", find("loop.fps").text);
}

#[test]
fn controller_and_pi_problems_are_flagged() {
    let mut r = healthy();
    let c = &mut r.controllers[0];
    c.fps = Some(18.0);
    c.sent_share = Some(0.6);
    c.wifi_rssi = Some(-82);
    c.reboots = 1;
    c.poll_ms_max = Some(1500.0);
    let s = r.system.as_mut().unwrap();
    s.temp_c = Some(82.0);
    s.throttled = Some(Throttled::from_raw(0x4));
    r.audio.capture_rate = Some(12000.0);
    r.audio.ingest_queue_drops_window = Some(3);
    r.audio.ingest_stale_drops_window = Some(2);
    let keys: Vec<String> = assess(&r).into_iter().map(|i| format!("{}:{:?}", i.key, i.level)).collect();
    for want in [
        "wled.192.0.2.40.fps:Warn",
        "wled.192.0.2.40.rssi:Warn",
        "wled.192.0.2.40.reboots:Warn",
        "wled.192.0.2.40.latency:Bad",
        "pi.temp:Bad",
        "pi.throttled:Bad",
        "audio.rate:Warn",
        "audio.ingest_drops:Warn",
        "audio.ingest_stale:Warn",
    ] {
        assert!(keys.iter().any(|k| k == want), "{want} missing: {keys:?}");
    }
}

#[test]
fn idle_loop_is_not_judged() {
    let mut r = healthy();
    r.realtime = LoopReport { running: false, fps: 0.0, ..Default::default() };
    assert_eq!(assess(&r), vec![]);
}

#[test]
fn summary_line_is_one_greppable_line() {
    let mut r = healthy();
    let line = summary_line(&r);
    assert!(!line.contains('\n'));
    assert!(line.starts_with("diag OK | leds FIGHT 30.2/30fps int p50 33 p99 36 max 40 ms"), "{line}");
    assert!(line.contains("wled 192.0.2.40[eth0] 30fps err +0 blk +0 poll 12ms rssi -60"), "{line}");
    assert!(line.contains("pi load 0.40 cpu 20% core 40% brain -% 55.0C thr 0x0"), "{line}");
    assert!(line.contains("audio 16000/16000Hz"), "{line}");
    let c = &mut r.controllers[0];
    c.gateway = Some("192.0.2.1".into());
    c.send_errors_window = Some(4);
    c.last_error = Some("No route to host".into());
    r.issues = assess(&r);
    r.level = Level::Bad;
    let line = summary_line(&r);
    assert!(line.starts_with("diag BAD"), "{line}");
    assert!(line.contains("192.0.2.40[eth0 via 192.0.2.1]"), "{line}");
    assert!(line.contains("issues: WLED 192.0.2.40: 4 UDP send errors (No route to host)"), "{line}");
}

#[test]
fn report_without_samples_has_no_window() {
    let d = diag();
    let r = d.report();
    assert_eq!(r.window_sec, 0.0);
    assert!(r.system.is_none());
    assert_eq!(r.level, Level::Ok);
    assert!(summary_line(&r).contains("pi - | net -"));
}

const MS: fn(u64) -> Duration = Duration::from_millis;

/// Idle until `ago`, then FIGHT at 30 fps until now; `outcome` is what each frame's sends did.
fn fight_started(d: &Diagnostics, ago: Duration, outcome: impl Fn() -> Vec<(&'static str, SendOutcome)>) {
    let now = Instant::now();
    d.add_sample(now - WINDOW, vitals::read_all(&d.root, None));
    let t0 = now - ago;
    d.realtime.start_at(t0, "FIGHT", MS(33));
    for i in 1..(ago.as_millis() as u64 / 33) {
        d.realtime.record_at(t0 + MS(33 * i), Some(MS(33)), MS(0), MS(0));
        d.wled.record_frame(&outcome());
    }
}

/// The first 30 s after SHOUT / FIGHT starts: the controller's frames are not spread over the
/// idle part of the window.
#[test]
fn controller_rate_is_judged_on_the_running_scene_only() {
    let d = diag();
    fight_started(&d, Duration::from_secs(6), || vec![("192.0.2.40", SendOutcome::Sent)]);
    let r = d.report();
    assert!(r.realtime.running && r.realtime.window_sec >= 5.0);
    let keys: Vec<&str> = r.issues.iter().map(|i| i.key.as_str()).collect();
    assert!(!keys.contains(&"wled.192.0.2.40.fps"), "{:?}", r.issues);
    let fps = r.controllers[0].fps.unwrap();
    assert!((fps - r.realtime.fps).abs() < 1.0, "controller {fps} loop {}", r.realtime.fps);
}

/// Still flagged: a controller that really misses frames.
#[test]
fn controller_missing_frames_is_flagged() {
    let d = diag();
    let n = std::cell::Cell::new(0u32);
    fight_started(&d, Duration::from_secs(10), || {
        n.set(n.get() + 1);
        let b = if n.get() % 3 == 0 { SendOutcome::WouldBlock } else { SendOutcome::Sent };
        vec![("192.0.2.40", SendOutcome::Sent), ("192.0.2.41", b)]
    });
    let keys: Vec<String> = d.report().issues.into_iter().map(|i| i.key).collect();
    assert!(keys.contains(&"wled.192.0.2.41.fps".to_string()), "{keys:?}");
    assert!(!keys.contains(&"wled.192.0.2.40.fps".to_string()), "{keys:?}");
}

/// Polled but without a realtime socket (connect failed, or not in the loop): no frames are
/// expected, so no "0 fps" warning.
#[test]
fn controller_outside_the_loop_is_not_judged() {
    let d = diag();
    d.wled.record_poll("192.0.2.50", MS(12), None);
    fight_started(&d, Duration::from_secs(40), || vec![("192.0.2.40", SendOutcome::Sent)]);
    let r = d.report();
    assert!(!r.issues.iter().any(|i| i.key.starts_with("wled.192.0.2.50")), "{:?}", r.issues);
    assert_eq!(r.controllers.iter().find(|c| c.ip == "192.0.2.50").unwrap().fps, None);
}

/// A microphone opened 10 s ago: its rate is over those 10 s, not over the 30 s window.
#[test]
fn mic_rate_counts_from_the_stream_start() {
    let audio = Arc::new(AudioInputStats::started_ago(Duration::from_secs(60)));
    let d = Diagnostics::new(Arc::default(), Arc::default(), audio.clone()).with_root(fixture());
    d.add_sample(Instant::now() - WINDOW, vitals::read_all(&d.root, None));
    audio.stream_started_at(50_000_000, 16000);
    for i in 1..=1000u64 {
        audio.callback_at(50_000_000 + i * 10_000, 160);
    }
    let r = d.report();
    assert!(!r.issues.iter().any(|i| i.key == "audio.rate"), "{:?}", r.issues);
    let rate = r.audio.capture_rate.unwrap();
    assert!((rate - 16000.0).abs() < 500.0, "{rate}");
}

#[test]
fn system_wide_udp_drops_warn_unless_led_sends_block() {
    let mut r = healthy();
    r.system.as_mut().unwrap().udp_sndbuf_errors_window = Some(4);
    let i = assess(&r).into_iter().find(|i| i.key == "net.sndbuf").expect("still shown");
    assert_eq!(i.level, Level::Warn);
    assert!(i.text.contains("system-wide"), "{}", i.text);
    r.controllers[0].would_block_window = Some(2);
    let i = assess(&r).into_iter().find(|i| i.key == "net.sndbuf").unwrap();
    assert_eq!(i.level, Level::Bad);
}

#[test]
fn interface_errors_count_only_on_led_or_default_routes() {
    let mut r = healthy();
    let errs = |name: &str| IfaceReport {
        name: name.into(),
        window: Some(IfaceCounters { tx_errs: 3, ..Default::default() }),
        ..Default::default()
    };
    let s = r.system.as_mut().unwrap();
    s.default_iface = Some("wlan0".into());
    s.interfaces = ["eth0", "wlan0", "wlan1", "tailscale0", "veth1a2b", "lo"].map(errs).to_vec();
    let mut keys: Vec<String> = assess(&r).into_iter().map(|i| i.key).collect();
    keys.sort();
    assert_eq!(keys, ["net.eth0.errors", "net.wlan0.errors"]);
}

#[test]
fn a_single_late_frame_is_not_a_problem() {
    let mut r = healthy();
    r.realtime.overruns_window = 1;
    assert_eq!(assess(&r), vec![]);
    r.realtime.overruns_window = 20; // ~2 % of 906 frames
    assert_eq!(assess(&r)[0].level, Level::Warn);
    r.realtime.overruns_window = 60;
    assert_eq!(assess(&r)[0].level, Level::Bad);
}

/// Under-voltage or throttling earlier since boot is history (the Pi card shows it); only
/// "now" flags are problems.
#[test]
fn power_history_since_boot_is_not_a_standing_issue() {
    let mut r = healthy();
    r.system.as_mut().unwrap().throttled = Some(Throttled::from_raw(0x50000));
    assert_eq!(assess(&r), vec![]);
    r.system.as_mut().unwrap().throttled = Some(Throttled::from_raw(0x50005));
    let keys: Vec<String> = assess(&r).into_iter().map(|i| format!("{}:{:?}", i.key, i.level)).collect();
    assert_eq!(keys, ["pi.undervoltage:Bad", "pi.throttled:Bad"]);
}

#[test]
fn a_flapping_problem_is_logged_once_per_quiet_period() {
    let d = diag();
    let without = healthy();
    let mut with = healthy();
    with.issues = vec![Issue { level: Level::Warn, area: Area::Pi, key: "pi.temp".into(), text: "CPU at 71 °C".into() }];
    let t = Instant::now();
    assert_eq!(d.new_issues(&with, t), ["[pi] CPU at 71 °C"]);
    assert!(d.new_issues(&with, t + MS(5_000)).is_empty(), "still there");
    assert!(d.new_issues(&without, t + MS(10_000)).is_empty());
    assert!(d.new_issues(&with, t + MS(15_000)).is_empty(), "back within minutes: not logged again");
    assert!(d.new_issues(&without, t + MS(20_000)).is_empty());
    assert_eq!(d.new_issues(&with, t + Duration::from_secs(6 * 60)).len(), 1, "back after a quiet period");
}

#[test]
fn bus_lag_names_the_worst_subscriber_and_game_event_skips_say_so() {
    let lag = |n: &str, c, t| crate::core::events::SubscriberLag { name: n.into(), control_skipped: c, telemetry_skipped: t };
    let mut r = healthy();
    r.runtime.bus_skipped_window = Some(40);
    r.runtime.bus_control_skipped_window = Some(0);
    r.runtime.bus_lag_by_subscriber = vec![lag("sse", 0, 40)];
    let i = assess(&r).into_iter().find(|i| i.key == "rt.bus").expect("issue");
    assert!(i.text.contains("telemetry") && i.text.contains("sse"), "{}", i.text);
    r.runtime.bus_control_skipped_window = Some(3);
    r.runtime.bus_lag_by_subscriber = vec![lag("ble", 3, 0)];
    let i = assess(&r).into_iter().find(|i| i.key == "rt.bus").expect("issue");
    assert!(i.text.contains("game events") && i.text.contains("ble"), "{}", i.text);
}
