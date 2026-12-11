//! Finding a WLED controller again after its IP changed (new router, DHCP). Entries are
//! matched by mDNS instance/host name first, then by MAC (`/json/info` `mac` of each
//! candidate). The network side sits behind [`Locator`] so tests use a fake.
use async_trait::async_trait;
use std::time::{Duration, Instant};

use crate::config::WledController;
use crate::services::discovery_manager::{browse_wled, WledFound};

/// Consecutive failed contacts before a controller is looked for on the network.
pub(super) const REDISCOVER_AFTER_FAILS: u32 = 3;
/// At most one mDNS browse per this interval, however many controllers are down.
pub(super) const MIN_BROWSE_INTERVAL: Duration = Duration::from_secs(10);
const BROWSE_TIMEOUT: Duration = Duration::from_secs(3);

#[async_trait]
pub(crate) trait Locator: Send + Sync {
    /// Controllers currently announcing `_wled._tcp`.
    async fn browse(&self) -> Vec<WledFound>;
    /// MAC reported by the WLED at `ip` (`GET /json/info`), if reachable.
    async fn mac_at(&self, ip: &str) -> Option<String>;
}

/// mDNS browse plus a plain HTTP query.
pub(super) struct MdnsLocator {
    http: reqwest::Client,
}

impl MdnsLocator {
    pub(super) fn new() -> Self {
        let http = reqwest::Client::builder().timeout(Duration::from_secs(2)).build().expect("http client");
        Self { http }
    }
}

#[async_trait]
impl Locator for MdnsLocator {
    async fn browse(&self) -> Vec<WledFound> {
        match browse_wled(BROWSE_TIMEOUT).await {
            Ok(f) => f,
            Err(e) => {
                tracing::warn!("WLED mDNS browse failed: {e}");
                Vec::new()
            }
        }
    }

    async fn mac_at(&self, ip: &str) -> Option<String> {
        let v: serde_json::Value = self.http.get(format!("http://{ip}/json/info")).send().await.ok()?.json().await.ok()?;
        v["mac"].as_str().map(str::to_string)
    }
}

/// Lowercase hex without separators, so "AA:BB:cc..." equals "aabbcc...".
pub(super) fn norm_mac(mac: &str) -> String {
    mac.chars().filter(|c| c.is_ascii_hexdigit()).collect::<String>().to_ascii_lowercase()
}

/// The instance part of an mDNS service name ("wled-ab12cd._wled._tcp.local." -> "wled-ab12cd").
pub(super) fn instance_of(service: &str) -> &str {
    service.split_once("._").map_or(service, |(i, _)| i)
}

/// Same controller name, ignoring case and a trailing `.local.`.
pub(super) fn same_name(a: &str, b: &str) -> bool {
    let (a, b) = (norm_name(a), norm_name(b));
    !a.is_empty() && a == b
}

fn norm_name(n: &str) -> String {
    n.trim().trim_end_matches('.').trim_end_matches(".local").to_ascii_lowercase()
}

/// Rate limit for browsing: `allow` is true at most once per `min` interval.
pub(super) struct BrowseGate {
    min: Duration,
    last: std::sync::Mutex<Option<Instant>>,
}

impl BrowseGate {
    pub(super) fn new(min: Duration) -> Self {
        Self { min, last: Default::default() }
    }

    pub(super) fn allow(&self) -> bool {
        let mut last = self.last.lock().unwrap();
        if last.is_some_and(|t| t.elapsed() < self.min) {
            return false;
        }
        *last = Some(Instant::now());
        true
    }
}

pub(super) fn host_of(addr: &str) -> &str {
    addr.rsplit_once(':').map_or(addr, |(h, _)| h)
}

/// The new address of `c` among `found`, or `None` when it is not on the network.
/// `taken` holds addresses of the other configured controllers, never offered to `c`.
/// An old address with an HTTP port keeps one (the announced port).
pub(super) async fn locate(loc: &dyn Locator, c: &WledController, found: &[WledFound], taken: &[String]) -> Option<String> {
    let free = |f: &&WledFound| !taken.iter().any(|t| host_of(t) == f.ip);
    let mut hit: Option<WledFound> = None;
    let want_mac = c.mac.as_deref().map(norm_mac).filter(|m| !m.is_empty());
    if let Some(name) = c.name.as_deref().map(norm_name).filter(|n| !n.is_empty()) {
        hit = found.iter().filter(free).find(|f| norm_name(&f.instance) == name || norm_name(&f.hostname) == name).cloned();
        // a known MAC is the identity: a board answering to the name with another MAC is not it
        if let (Some(h), Some(want)) = (&hit, &want_mac) {
            if loc.mac_at(&h.ip).await.is_some_and(|got| norm_mac(&got) != *want) {
                hit = None;
            }
        }
    }
    if hit.is_none() {
        if let Some(want) = c.mac.as_deref().map(norm_mac).filter(|m| !m.is_empty()) {
            for f in found.iter().filter(free) {
                if loc.mac_at(&f.ip).await.is_some_and(|got| norm_mac(&got) == want) {
                    hit = Some(f.clone());
                    break;
                }
            }
        }
    }
    let hit = hit?;
    Some(if c.ip.contains(':') { format!("{}:{}", hit.ip, hit.port) } else { hit.ip })
}

/// A configured controller found at a new address by [`assign_at_startup`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct Moved {
    pub name: Option<String>,
    pub mac: Option<String>,
    pub old: String,
    pub new: String,
}

/// Startup: point every configured controller (one with a name or MAC) at where this browse
/// found it, before anything is sent. Addresses are assigned in one pass, so a controller may
/// take another's stored address (DHCP shuffle). A configured controller not found keeps its
/// stored address as a hint unless another was found there (then it has none and is looked
/// for later). Discovered entries are dropped when they sit at a configured controller's
/// address or were not seen on this browse. An empty browse changes nothing.
pub(super) async fn assign_at_startup(loc: &dyn Locator, controllers: &mut Vec<WledController>, found: &[WledFound]) -> Vec<Moved> {
    if found.is_empty() {
        return Vec::new();
    }
    let identified = |c: &WledController| !c.discovered && (c.name.is_some() || c.mac.is_some());
    // configured by address only: that address is theirs
    let mut taken: Vec<String> = controllers.iter().filter(|c| !c.discovered && !identified(c) && !c.ip.is_empty()).map(|c| c.ip.clone()).collect();
    let mut moved = Vec::new();
    let mut unfound = Vec::new();
    for i in 0..controllers.len() {
        if !identified(&controllers[i]) {
            continue;
        }
        let Some(new) = locate(loc, &controllers[i], found, &taken).await else {
            unfound.push(i);
            continue;
        };
        taken.push(new.clone());
        let c = &mut controllers[i];
        if c.ip != new {
            moved.push(Moved { name: c.name.clone(), mac: c.mac.clone(), old: std::mem::replace(&mut c.ip, new.clone()), new });
        }
    }
    let is_taken = |ip: &str| taken.iter().any(|t| host_of(t) == host_of(ip));
    for i in unfound {
        if is_taken(&controllers[i].ip) {
            controllers[i].ip.clear();
        }
    }
    let seen = |ip: &str| found.iter().any(|f| f.ip == host_of(ip));
    controllers.retain(|c| !c.discovered || (seen(&c.ip) && !is_taken(&c.ip)));
    moved
}

#[cfg(test)]
pub(super) mod fake {
    use super::*;
    use std::collections::HashMap;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Mutex;

    /// Scripted network: what mDNS lists and which MAC each address reports.
    #[derive(Default)]
    pub struct FakeLocator {
        pub found: Mutex<Vec<WledFound>>,
        pub macs: Mutex<HashMap<String, String>>,
        pub browses: AtomicUsize,
    }

    pub fn found(instance: &str, ip: &str) -> WledFound {
        WledFound {
            fullname: format!("{instance}._wled._tcp.local."),
            instance: instance.into(),
            hostname: instance.into(),
            ip: ip.into(),
            port: 80,
        }
    }

    #[async_trait]
    impl Locator for FakeLocator {
        async fn browse(&self) -> Vec<WledFound> {
            self.browses.fetch_add(1, Ordering::SeqCst);
            self.found.lock().unwrap().clone()
        }
        async fn mac_at(&self, ip: &str) -> Option<String> {
            self.macs.lock().unwrap().get(host_of(ip)).cloned()
        }
    }
}

#[cfg(test)]
mod tests {
    use super::fake::*;
    use super::*;

    fn entry(ip: &str, name: Option<&str>, mac: Option<&str>) -> WledController {
        WledController { ip: ip.into(), name: name.map(Into::into), mac: mac.map(Into::into), ..Default::default() }
    }

    #[tokio::test]
    async fn matches_by_name_case_insensitive() {
        let loc = FakeLocator::default();
        let f = vec![found("wled-other", "10.0.0.9"), found("WLED-AB12CD", "10.0.0.7")];
        let c = entry("192.168.1.5", Some("wled-ab12cd"), None);
        assert_eq!(locate(&loc, &c, &f, &[]).await.as_deref(), Some("10.0.0.7"));
    }

    #[tokio::test]
    async fn matches_by_mac_when_name_is_unknown() {
        let loc = FakeLocator::default();
        loc.macs.lock().unwrap().insert("10.0.0.8".into(), "AA:BB:CC:DD:EE:FF".into());
        loc.macs.lock().unwrap().insert("10.0.0.9".into(), "112233445566".into());
        let f = vec![found("x", "10.0.0.9"), found("y", "10.0.0.8")];
        let c = entry("192.168.1.5", None, Some("aabbccddeeff"));
        assert_eq!(locate(&loc, &c, &f, &[]).await.as_deref(), Some("10.0.0.8"));
    }

    #[tokio::test]
    async fn no_match_gives_none() {
        let loc = FakeLocator::default();
        loc.macs.lock().unwrap().insert("10.0.0.9".into(), "112233445566".into());
        let f = vec![found("other", "10.0.0.9")];
        assert_eq!(locate(&loc, &entry("a", Some("wled-ab12cd"), Some("aabbccddeeff")), &f, &[]).await, None);
        assert_eq!(locate(&loc, &entry("a", None, None), &f, &[]).await, None);
    }

    #[tokio::test]
    async fn never_steals_another_controllers_address() {
        let loc = FakeLocator::default();
        let f = vec![found("wled-a", "10.0.0.7")];
        let c = entry("a", Some("wled-a"), None);
        assert_eq!(locate(&loc, &c, &f, &["10.0.0.7:80".to_string()]).await, None);
    }

    #[tokio::test]
    async fn a_name_hit_with_another_mac_is_not_the_controller() {
        let loc = FakeLocator::default();
        loc.macs.lock().unwrap().insert("10.0.0.8".into(), "112233445566".into());
        let c = entry("", Some("wled-a"), Some("aa:bb:cc:dd:ee:ff"));
        assert_eq!(locate(&loc, &c, &[found("wled-a", "10.0.0.8")], &[]).await, None);
        loc.macs.lock().unwrap().insert("10.0.0.8".into(), "AABBCCDDEEFF".into());
        assert_eq!(locate(&loc, &c, &[found("wled-a", "10.0.0.8")], &[]).await.as_deref(), Some("10.0.0.8"));
    }

    fn discovered(ip: &str) -> WledController {
        WledController { ip: ip.into(), discovered: true, ..Default::default() }
    }

    fn ips(cs: &[WledController]) -> Vec<&str> {
        cs.iter().map(|c| c.ip.as_str()).collect()
    }

    /// DHCP shuffled the addresses since the last run: every configured controller is found by
    /// name before anything is sent, even when its new address is another one's stored one.
    #[tokio::test]
    async fn startup_follows_shuffled_addresses() {
        let loc = FakeLocator::default();
        let mut cs = vec![entry("10.0.0.1", Some("led-a"), None), entry("10.0.0.2", Some("led-b"), None)];
        let f = vec![found("led-a", "10.0.0.2"), found("led-b", "10.0.0.3")];
        let moved = assign_at_startup(&loc, &mut cs, &f).await;
        assert_eq!(ips(&cs), ["10.0.0.2", "10.0.0.3"]);
        assert_eq!(moved.len(), 2);
    }

    /// A configured controller not on the network keeps its stored address as a hint, unless
    /// another controller was found there: then it has no address and is looked for later.
    #[tokio::test]
    async fn startup_clears_an_unfound_controllers_address_taken_by_another() {
        let loc = FakeLocator::default();
        let mut cs = vec![
            entry("10.0.0.1", Some("led-a"), None),
            entry("10.0.0.2", Some("led-b"), None),
            entry("10.0.0.9", Some("led-c"), None),
        ];
        let f = vec![found("led-a", "10.0.0.2")];
        assign_at_startup(&loc, &mut cs, &f).await;
        assert_eq!(ips(&cs), ["10.0.0.2", "", "10.0.0.9"]);
    }

    /// By MAC when the name is unknown; a discovered entry at a configured controller's address is
    /// that controller (dropped), and one not seen on this browse is an old address (dropped).
    #[tokio::test]
    async fn startup_drops_discovered_entries_that_are_configured_or_gone() {
        let loc = FakeLocator::default();
        loc.macs.lock().unwrap().insert("10.0.0.5".into(), "aabbccddeeff".into());
        let mut cs = vec![entry("10.0.0.1", None, Some("AA:BB:CC:DD:EE:FF")), discovered("10.0.0.5"), discovered("10.0.0.6"), discovered("10.0.0.7")];
        let f = vec![found("x", "10.0.0.5"), found("y", "10.0.0.7")];
        assign_at_startup(&loc, &mut cs, &f).await;
        assert_eq!(ips(&cs), ["10.0.0.5", "10.0.0.7"]);
        assert!(cs[1].discovered);
    }

    /// mDNS saw nothing (multicast blocked, browse failed): nothing changes.
    #[tokio::test]
    async fn startup_without_a_browse_result_keeps_everything() {
        let loc = FakeLocator::default();
        let mut cs = vec![entry("10.0.0.1", Some("led-a"), None), discovered("10.0.0.6")];
        assert!(assign_at_startup(&loc, &mut cs, &[]).await.is_empty());
        assert_eq!(ips(&cs), ["10.0.0.1", "10.0.0.6"]);
    }

    #[test]
    fn device_table_names_match_configured_names() {
        assert_eq!(instance_of("shadowled8._wled._tcp.local."), "shadowled8");
        assert_eq!(instance_of("shadowled8"), "shadowled8");
        assert!(same_name("ShadowLED8", instance_of("shadowled8._wled._tcp.local.")));
        assert!(same_name("shadowled8.local.", "shadowled8"));
        assert!(!same_name("shadowled8", "shadowled1"));
        assert!(!same_name("", ""));
    }

    #[test]
    fn gate_allows_one_browse_per_interval() {
        let g = BrowseGate::new(Duration::from_secs(10));
        assert!(g.allow());
        assert!(!g.allow());
        let g = BrowseGate::new(Duration::ZERO);
        assert!(g.allow() && g.allow());
    }
}
