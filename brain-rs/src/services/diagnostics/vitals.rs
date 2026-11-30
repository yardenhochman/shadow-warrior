//! Host vitals from `/proc` and `/sys`: load, CPU use, temperature, Raspberry Pi throttling /
//! under-voltage, memory, per-interface packet errors and drops, UDP send-buffer drops and the
//! route to each controller. Small text files only, read a few times a minute; every reader
//! tolerates a missing file (Orange Pi, a dev PC) by leaving the value out.
//!
//! All paths are relative to a root directory ("/" on a station, a fixture directory in tests).
use serde::Serialize;
use std::collections::BTreeMap;
use std::net::Ipv4Addr;
use std::path::Path;

fn read(root: &Path, rel: &str) -> Option<String> {
    std::fs::read_to_string(root.join(rel)).ok()
}

/// `/proc/loadavg`: 1, 5 and 15 minute load averages.
pub fn parse_loadavg(s: &str) -> Option<[f32; 3]> {
    let mut it = s.split_whitespace().map(|v| v.parse::<f32>().ok());
    Some([it.next()??, it.next()??, it.next()??])
}

/// Jiffies of one `cpu` line of `/proc/stat`: (busy, total). Idle and iowait are not busy.
fn cpu_line(l: &str) -> Option<(u64, u64)> {
    let v: Vec<u64> = l.split_whitespace().skip(1).filter_map(|x| x.parse().ok()).collect();
    if v.len() < 4 {
        return None;
    }
    let total: u64 = v.iter().take(8).sum();
    let idle = v[3] + v.get(4).copied().unwrap_or(0);
    Some((total - idle, total))
}

/// `/proc/stat` counters: the aggregate `cpu` line and each `cpuN` line, as (busy, total) jiffies.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct CpuTimes {
    pub all: (u64, u64),
    pub cores: Vec<(u64, u64)>,
}

pub fn parse_stat(s: &str) -> Option<CpuTimes> {
    let mut t = CpuTimes::default();
    for l in s.lines() {
        if l.starts_with("cpu ") {
            t.all = cpu_line(l)?;
        } else if l.starts_with("cpu") {
            t.cores.push(cpu_line(l)?);
        }
    }
    (t.all.1 > 0).then_some(t)
}

/// Busy percentage between two counter readings.
fn pct(prev: (u64, u64), now: (u64, u64)) -> Option<f32> {
    let total = now.1.checked_sub(prev.1)?;
    let busy = now.0.checked_sub(prev.0)?;
    (total > 0).then(|| busy as f32 * 100.0 / total as f32)
}

/// (overall busy %, busiest core %) between two `/proc/stat` readings.
pub fn cpu_usage(prev: &CpuTimes, now: &CpuTimes) -> (Option<f32>, Option<f32>) {
    let busiest = prev
        .cores
        .iter()
        .zip(&now.cores)
        .filter_map(|(a, b)| pct(*a, *b))
        .fold(None, |m: Option<f32>, v| Some(m.map_or(v, |m| m.max(v))));
    (pct(prev.all, now.all), busiest)
}

/// `/proc/self/stat`: (utime + stime jiffies, threads, resident pages).
pub fn parse_self_stat(s: &str) -> Option<(u64, u64, u64)> {
    // The command name (field 2) may contain spaces: count fields after its closing ')'.
    let rest = &s[s.rfind(')')? + 1..];
    let f: Vec<&str> = rest.split_whitespace().collect();
    // rest[0] is field 3 (state); utime = 14, stime = 15, threads = 20, rss = 24.
    let n = |i: usize| f.get(i - 3)?.parse::<u64>().ok();
    Some((n(14)? + n(15)?, n(20)?, n(24)?))
}

/// `/proc/meminfo` `MemAvailable`, in MB.
pub fn parse_mem_available_mb(s: &str) -> Option<f32> {
    let l = s.lines().find(|l| l.starts_with("MemAvailable:"))?;
    let kb: f32 = l.split_whitespace().nth(1)?.parse().ok()?;
    Some(kb / 1024.0)
}

/// Raspberry Pi firmware throttling flags (`vcgencmd get_throttled`, or the
/// `soc:firmware/get_throttled` sysfs file). Bits 0-3 are "now", 16-19 "since boot".
#[derive(Debug, Clone, Copy, Default, Serialize, PartialEq)]
pub struct Throttled {
    pub raw: u32,
    pub under_voltage_now: bool,
    pub freq_capped_now: bool,
    pub throttled_now: bool,
    pub soft_temp_limit_now: bool,
    pub under_voltage_since_boot: bool,
    pub freq_capped_since_boot: bool,
    pub throttled_since_boot: bool,
    pub soft_temp_limit_since_boot: bool,
}

impl Throttled {
    pub fn from_raw(raw: u32) -> Self {
        let b = |n: u32| raw & (1 << n) != 0;
        Throttled {
            raw,
            under_voltage_now: b(0),
            freq_capped_now: b(1),
            throttled_now: b(2),
            soft_temp_limit_now: b(3),
            under_voltage_since_boot: b(16),
            freq_capped_since_boot: b(17),
            throttled_since_boot: b(18),
            soft_temp_limit_since_boot: b(19),
        }
    }

    #[cfg(test)]
    fn any_now(&self) -> bool {
        self.raw & 0xF != 0
    }
}

/// `throttled=0x50005` (vcgencmd) or `50005` (sysfs, hex without prefix).
pub fn parse_throttled(s: &str) -> Option<Throttled> {
    let v = s.trim();
    let v = v.strip_prefix("throttled=").unwrap_or(v);
    let v = v.strip_prefix("0x").unwrap_or(v);
    u32::from_str_radix(v, 16).ok().map(Throttled::from_raw)
}

/// Packet counters of one network interface (`/proc/net/dev`), plus Wi-Fi link figures from
/// `/proc/net/wireless` when it is a wireless interface.
#[derive(Debug, Clone, Default, Serialize, PartialEq)]
pub struct IfaceCounters {
    pub rx_packets: u64,
    pub rx_errs: u64,
    pub rx_drop: u64,
    pub tx_packets: u64,
    pub tx_errs: u64,
    pub tx_drop: u64,
    /// Wi-Fi link quality (driver scale, often /70) and signal level (dBm); `None` on wired links
    /// and on interfaces in access-point mode, where the driver reports nothing useful.
    pub wifi_link: Option<f32>,
    pub wifi_level_dbm: Option<f32>,
    /// Frames the Wi-Fi driver discarded or retried past its limit (cumulative).
    pub wifi_discarded: Option<u64>,
}

/// `/proc/net/dev`, loopback left out.
pub fn parse_net_dev(s: &str) -> BTreeMap<String, IfaceCounters> {
    let mut out = BTreeMap::new();
    for l in s.lines().skip(2) {
        let Some((name, rest)) = l.split_once(':') else { continue };
        let name = name.trim();
        if name == "lo" {
            continue;
        }
        let v: Vec<u64> = rest.split_whitespace().filter_map(|x| x.parse().ok()).collect();
        if v.len() < 12 {
            continue;
        }
        out.insert(
            name.to_string(),
            IfaceCounters { rx_packets: v[1], rx_errs: v[2], rx_drop: v[3], tx_packets: v[9], tx_errs: v[10], tx_drop: v[11], ..Default::default() },
        );
    }
    out
}

/// Fold `/proc/net/wireless` into the interface counters.
pub fn merge_wireless(s: &str, ifaces: &mut BTreeMap<String, IfaceCounters>) {
    for l in s.lines().skip(2) {
        let Some((name, rest)) = l.split_once(':') else { continue };
        let Some(c) = ifaces.get_mut(name.trim()) else { continue };
        let f: Vec<&str> = rest.split_whitespace().collect();
        let num = |i: usize| f.get(i).and_then(|v| v.trim_end_matches('.').parse::<f32>().ok());
        // status, link, level, noise, nwid, crypt, frag, retry, misc, beacon
        let (link, level) = (num(1), num(2));
        if link.unwrap_or(0.0) > 0.0 {
            c.wifi_link = link;
            c.wifi_level_dbm = level.filter(|l| *l < 0.0);
        }
        let discarded: u64 = (4..=8).filter_map(|i| f.get(i)?.parse::<u64>().ok()).sum();
        c.wifi_discarded = Some(discarded);
    }
}

/// UDP counters from `/proc/net/snmp`.
#[derive(Debug, Clone, Copy, Default, Serialize, PartialEq)]
pub struct UdpCounters {
    pub out_datagrams: u64,
    /// Datagrams dropped because the socket send buffer was full (the kernel could not queue them).
    pub sndbuf_errors: u64,
    pub in_errors: u64,
}

pub fn parse_snmp_udp(s: &str) -> Option<UdpCounters> {
    let mut lines = s.lines().filter(|l| l.starts_with("Udp:"));
    let head: Vec<&str> = lines.next()?.split_whitespace().collect();
    let vals: Vec<&str> = lines.next()?.split_whitespace().collect();
    let get = |k: &str| head.iter().position(|h| *h == k).and_then(|i| vals.get(i)?.parse::<u64>().ok());
    Some(UdpCounters {
        out_datagrams: get("OutDatagrams")?,
        sndbuf_errors: get("SndbufErrors").unwrap_or(0),
        in_errors: get("InErrors").unwrap_or(0),
    })
}

/// One IPv4 route of `/proc/net/route`.
#[derive(Debug, Clone, PartialEq)]
pub struct Route {
    pub iface: String,
    dest: u32,
    mask: u32,
    /// `None`: the destination is on the interface's own link (no router in between).
    pub gateway: Option<Ipv4Addr>,
    metric: u32,
}

/// The kernel prints the addresses as host-order hex words; this runs on little-endian ARM / x86.
fn hex_addr(s: &str) -> Option<u32> {
    u32::from_str_radix(s, 16).ok().map(|v| u32::from_be_bytes(v.to_le_bytes()))
}

pub fn parse_routes(s: &str) -> Vec<Route> {
    s.lines()
        .skip(1)
        .filter_map(|l| {
            let f: Vec<&str> = l.split_whitespace().collect();
            let flags = u32::from_str_radix(f.get(3)?, 16).ok()?;
            if flags & 1 == 0 {
                return None; // not up
            }
            let gw = hex_addr(f.get(2)?)?;
            Some(Route {
                iface: f.first()?.to_string(),
                dest: hex_addr(f.get(1)?)?,
                mask: hex_addr(f.get(7)?)?,
                gateway: (gw != 0).then(|| Ipv4Addr::from(gw)),
                metric: f.get(6)?.parse().ok()?,
            })
        })
        .collect()
}

/// The route the kernel would pick for `to`: longest prefix, then lowest metric.
pub fn route_for(routes: &[Route], to: Ipv4Addr) -> Option<&Route> {
    let a = u32::from(to);
    routes
        .iter()
        .filter(|r| a & r.mask == r.dest & r.mask)
        .max_by(|x, y| x.mask.count_ones().cmp(&y.mask.count_ones()).then(y.metric.cmp(&x.metric)))
}

/// The default route (lowest metric), if any.
pub fn default_route(routes: &[Route]) -> Option<&Route> {
    routes.iter().filter(|r| r.mask == 0).min_by_key(|r| r.metric)
}

/// One reading of every source. Counters are cumulative; the sampler diffs consecutive readings.
#[derive(Debug, Clone, Default)]
pub struct Reading {
    pub load: Option<[f32; 3]>,
    pub cpus: usize,
    pub cpu: Option<CpuTimes>,
    /// (brain CPU jiffies, threads, resident pages)
    pub brain: Option<(u64, u64, u64)>,
    pub temp_c: Option<f32>,
    pub cpu_mhz: Option<f32>,
    pub mem_available_mb: Option<f32>,
    pub throttled: Option<Throttled>,
    pub ifaces: BTreeMap<String, IfaceCounters>,
    pub udp: Option<UdpCounters>,
    pub routes: Vec<Route>,
}

/// The sysfs file of the Raspberry Pi firmware's throttling flags (raspberrypi kernels).
pub const THROTTLED_SYSFS: &str = "sys/devices/platform/soc/soc:firmware/get_throttled";

/// Read everything under `root`. `throttled_fallback` supplies the flags when the sysfs file is
/// missing (the sampler runs `vcgencmd get_throttled` now and then).
pub fn read_all(root: &Path, throttled_fallback: Option<Throttled>) -> Reading {
    let cpu = read(root, "proc/stat").and_then(|s| parse_stat(&s));
    let mut ifaces = read(root, "proc/net/dev").map(|s| parse_net_dev(&s)).unwrap_or_default();
    if let Some(w) = read(root, "proc/net/wireless") {
        merge_wireless(&w, &mut ifaces);
    }
    Reading {
        load: read(root, "proc/loadavg").and_then(|s| parse_loadavg(&s)),
        cpus: cpu.as_ref().map_or(0, |c| c.cores.len()),
        cpu,
        brain: read(root, "proc/self/stat").and_then(|s| parse_self_stat(&s)),
        temp_c: read(root, "sys/class/thermal/thermal_zone0/temp")
            .and_then(|s| s.trim().parse::<f32>().ok())
            .map(|m| m / 1000.0),
        cpu_mhz: read(root, "sys/devices/system/cpu/cpu0/cpufreq/scaling_cur_freq")
            .and_then(|s| s.trim().parse::<f32>().ok())
            .map(|k| k / 1000.0),
        mem_available_mb: read(root, "proc/meminfo").and_then(|s| parse_mem_available_mb(&s)),
        throttled: read(root, THROTTLED_SYSFS).and_then(|s| parse_throttled(&s)).or(throttled_fallback),
        ifaces,
        udp: read(root, "proc/net/snmp").and_then(|s| parse_snmp_udp(&s)),
        routes: read(root, "proc/net/route").map(|s| parse_routes(&s)).unwrap_or_default(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture() -> std::path::PathBuf {
        Path::new(env!("CARGO_MANIFEST_DIR")).join("src/services/testdata/pi_vitals")
    }

    #[test]
    fn reads_a_raspberry_pi_fixture() {
        let r = read_all(&fixture(), None);
        assert_eq!(r.load, Some([0.52, 0.61, 0.58]));
        assert_eq!(r.cpus, 4);
        assert!((r.temp_c.unwrap() - 61.224).abs() < 1e-3);
        assert_eq!(r.cpu_mhz, Some(1200.0));
        assert!((r.mem_available_mb.unwrap() - 612.5).abs() < 0.1);
        let t = r.throttled.unwrap();
        assert_eq!(t.raw, 0x50005);
        assert!(t.under_voltage_now && t.throttled_now && !t.freq_capped_now);
        assert!(t.under_voltage_since_boot && t.throttled_since_boot);
        assert_eq!(r.brain, Some((1234 + 567, 23, 9000)));
        let wlan = &r.ifaces["wlan0"];
        assert_eq!((wlan.rx_errs, wlan.rx_drop, wlan.tx_errs, wlan.tx_drop), (0, 17, 0, 3));
        assert_eq!(wlan.wifi_level_dbm, Some(-58.0));
        assert_eq!(wlan.wifi_discarded, Some(12 + 4));
        assert!(!r.ifaces.contains_key("lo"));
        assert_eq!(r.udp.unwrap().sndbuf_errors, 42);
        assert_eq!(r.udp.unwrap().out_datagrams, 987654);
    }

    #[test]
    fn missing_files_leave_values_out() {
        let r = read_all(Path::new("/nonexistent-root"), None);
        assert!(r.load.is_none() && r.temp_c.is_none() && r.throttled.is_none() && r.udp.is_none());
        assert!(r.ifaces.is_empty() && r.routes.is_empty());
    }

    #[test]
    fn throttled_parses_vcgencmd_and_sysfs_forms() {
        assert_eq!(parse_throttled("throttled=0x0\n").unwrap().raw, 0);
        let t = parse_throttled("throttled=0x80008").unwrap();
        assert!(t.soft_temp_limit_now && t.soft_temp_limit_since_boot && t.any_now());
        assert!(!parse_throttled("50000").unwrap().any_now());
        assert!(parse_throttled("garbage").is_none());
    }

    #[test]
    fn route_picks_the_direct_link_over_the_default_route() {
        let r = read_all(&fixture(), None);
        let lan = route_for(&r.routes, "192.0.2.40".parse().unwrap()).unwrap();
        assert_eq!(lan.iface, "eth0");
        assert_eq!(lan.gateway, None, "same subnet: on-link");
        let ap = route_for(&r.routes, "198.51.100.7".parse().unwrap()).unwrap();
        assert_eq!(ap.iface, "wlan0", "the Pi's own Wi-Fi network");
        let far = route_for(&r.routes, "203.0.113.9".parse().unwrap()).unwrap();
        assert_eq!(far.iface, "eth0");
        assert_eq!(far.gateway, Some("192.0.2.1".parse().unwrap()));
    }

    #[test]
    fn cpu_usage_between_readings() {
        let a = parse_stat("cpu  100 0 100 800 0 0 0 0\ncpu0 50 0 50 400 0 0 0 0\ncpu1 50 0 50 400 0 0 0 0\n").unwrap();
        let b = parse_stat("cpu  250 0 150 1000 0 0 0 0\ncpu0 180 0 70 450 0 0 0 0\ncpu1 70 0 80 550 0 0 0 0\n").unwrap();
        let (all, busiest) = cpu_usage(&a, &b);
        assert!((all.unwrap() - 50.0).abs() < 0.01);
        assert!((busiest.unwrap() - 75.0).abs() < 0.01);
    }
}
