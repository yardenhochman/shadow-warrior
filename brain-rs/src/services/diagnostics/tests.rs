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
    c.wifi_rssi = Some(-82);
    c.reboots = 1;
    c.poll_ms_max = Some(1500.0);
    let s = r.system.as_mut().unwrap();
    s.temp_c = Some(82.0);
    s.throttled = Some(Throttled::from_raw(0x20000));
    r.audio.capture_rate = Some(12000.0);
    let keys: Vec<String> = assess(&r).into_iter().map(|i| format!("{}:{:?}", i.key, i.level)).collect();
    for want in [
        "wled.192.0.2.40.fps:Warn",
        "wled.192.0.2.40.rssi:Warn",
        "wled.192.0.2.40.reboots:Warn",
        "wled.192.0.2.40.latency:Bad",
        "pi.temp:Bad",
        "pi.throttled_boot:Warn",
        "audio.rate:Warn",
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
