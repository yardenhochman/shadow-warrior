# Sensor station: field configuration manual

For whoever sets up or moves the arena. No secrets are written here: the Wi-Fi password and the provisioning key live in
the brain's config database and in the firmware build, never in this repo.

Status: the code paths below are unit-tested on the host. Nothing here has been run on a real station yet; see
"Hardware verification" at the end.

## How a station gets its Wi-Fi settings

The station (ESP32) cannot run Wi-Fi and Bluetooth together, so every boot is one of two kinds:

- **Normal boot**: Wi-Fi only. Sends sensor frames to the brain over UDP. Bluetooth is off.
- **Provisioning boot**: Bluetooth only. The station advertises as `sw-station-<last 4 hex of its id>`. The brain
  (`station.provision`) finds it and writes the Wi-Fi name, password and the brain's address (encrypted). The station
  saves them and reboots into a normal boot about 1.5 s later.

The brain must run with `station.provision.enabled` for a provisioning boot to end well. Without it the station waits in
Bluetooth mode (10 minutes if it has stored settings, then it retries Wi-Fi; forever if it has none).

## Every way into provisioning

| Way | When to use | What you do | Notes |
|---|---|---|---|
| No stored Wi-Fi | New or wiped station | Power it on | Automatic. |
| **BOOT button at power-up** | Station is on the bench | Hold BOOT (GPIO0), apply power, release after 2 s | Needs access to the board. |
| **Triple power-cycle** | Station is in its enclosure | Power on, wait 2-3 s, power off; do this three times; the third power-on enters provisioning | Counts only cold power-ons. A run shorter than 15 s counts; a station that ran 15 s is "stable" and the count is cleared, so normal switching on and off never triggers it, and a mains flicker followed by a long run does not either. Restarts the station does itself (config saved, Wi-Fi fallback, crash) do not count. |
| **Reprovision from the dashboard / API** | Station is running and reachable; you changed the Wi-Fi settings in the brain | Dashboard, Sensor station card, **Reprovision station Wi-Fi**; or `curl -X POST http://<brain>:8000/api/station/reprovision` | The brain sends an authenticated command (below); the station reboots into Bluetooth mode and the brain provisions it again. About a minute without sensor data. Needs `station.enabled`, `station.provision.enabled` and a station that has sent at least one frame. |
| **5-minute Wi-Fi failure fallback** | Wrong password, access point moved or replaced | Nothing, wait | A normal boot whose Wi-Fi has failed for 5 minutes sets a one-shot flag and reboots into provisioning. The brain then writes whatever is in its config. |
| BLE `ClearConfig` command | Wipe the stored Wi-Fi from a BLE tool | Only inside a provisioning boot: write `2` to the command characteristic (`9108277a-...`) | Erases the stored settings and restarts. The running brain provisions it again at once. Not available in a normal boot (Bluetooth is off). `1` restarts, `3` re-runs the self test. |

The first five make a **one-shot** provisioning boot: the next restart is a normal boot again.

### Reprovision command security

`Reprovision` is a UDP command on the station's port 4211 with a 16-byte HMAC-SHA256 tag, keyed from the shared
provisioning key and bound to the command's sequence number. The station ignores it when the tag is wrong (other key,
tampering) or when the sequence number is not newer than the last accepted one (replay; the last number is kept in flash,
so it survives the reboot the command causes). The brain uses the unix time in seconds (modulo 65536) as the number.

Consequences: a station built with a different key ignores the command. A brain whose clock went backwards since the last
reprovision is ignored until the clock catches up (boards have no battery clock: check `date` after booting without
network). A captured frame becomes valid again only after the number wraps (about 9 hours of clock distance), so this is
replay protection for a LAN, not a strong guarantee. The older StartAudio/StopAudio commands are unchanged and
unauthenticated; the arena Wi-Fi is the trust boundary for them.

## Changing or wiping the Wi-Fi

Change the network the stations join:

1. Change the settings in the brain's database (not `config.yaml`) with the service stopped:
   ```
   sudo systemctl stop shadow-brain
   cd /opt/shadow-brain
   ./shadow-warrior-brain config set station.provision.wifi_ssid '"NewNetwork"'
   ./shadow-warrior-brain config set station.provision.wifi_pass '"the-password"'
   sudo systemctl start shadow-brain
   ```
   Use your own values. The password is not shown by the API or logged.
2. Reprovision every station (dashboard button or another way above). A station on a network that no longer exists falls
   back to provisioning by itself after 5 minutes; or use the triple power-cycle.
3. Check that it came back (next section).

To wipe a station (forget Wi-Fi and brain address): enter provisioning and send BLE `ClearConfig`, or erase the flash over
USB (below). Without a running provisioner a wiped station stays in Bluetooth mode.

## Which network is a station on

The dashboard **Sensor station** card shows **Station IP**, the address its frames come from; compare it with the subnet
you expect. The same value is in `GET /api/state` at `hardware.health.station.ip` (null until the first frame). The
**Provision** line shows `found`, `provisioning`, `up (station-<id>)` or `failed: <reason>`. The brain log has the same
events (`journalctl -u shadow-brain | rg -i station`). Over USB, `cd station-fw && just monitor` prints
`net: joining ...` and `net: up, ip ...`.

## Brain settings (`station.provision`)

| Setting | Meaning |
|---|---|
| `station.enabled` | Station link on. Needed for the dashboard card, the station IP and Reprovision. |
| `station.provision.enabled` | The brain scans for stations in Bluetooth mode and provisions them. Off by default. |
| `station.provision.wifi_ssid` | Wi-Fi name for the stations (max 32 bytes). Required. 2.4 GHz only. |
| `station.provision.wifi_pass` | Wi-Fi password (max 64 bytes). Set with `config set`; never logged or served by the API. |
| `station.provision.brain_addr` | `ip[:port]` the station sends to. Empty = the brain's LAN address toward the default route plus the `udp_bind` port. Set it when the brain has several interfaces or another address on the stations' network. |
| `station.provision.provision_key` | Shared passphrase. Empty = environment `SYSTEM_SECRET` (usual: `EnvironmentFile=` of the service). **Must equal the key the firmware was built with** (`STATION_PROVISION_KEY`, taken from `SYSTEM_SECRET` by the station `justfile`). A mismatch shows as `failed: config rejected (wrong provision_key?)`, and the station silently ignores Reprovision. |
| `up_timeout_sec`, `scan_*`, `retry_backoff_*`, `adapter` | Timing and Bluetooth adapter; see `brain-rs/docs/STATION.md`. |

`config set` takes JSON or YAML values and works with the service stopped (`brain-rs/docs/STATION_INSTALL.md`). A station
just provisioned is not looked at again for `retry_backoff_sec` (60 s); a Reprovision request skips that wait.

## USB erase and reflash

For a station on the bench, with the toolchain from `station-fw/README.md` ("Toolchain setup"):

```
cd station-fw
just flash              # build and flash; keeps the stored Wi-Fi settings (NVS)
espflash erase-flash    # wipe everything: Wi-Fi, brain address, counters
just flash              # flash again; the station boots into provisioning
```

Set `SYSTEM_SECRET` (environment, or the gitignored `system.env` at the repo root) before `just flash`, to the value the
brain uses. Without it the firmware uses an insecure development key and logs a warning. `just monitor` follows the
serial console. `STATION_PORT=/dev/cu.usbserial-XXXX just flash` picks a port when several exist.

## Troubleshooting

- **Station never appears, dashboard says unknown IP**: is `station.enabled` on, and is UDP port 4210 reachable from the
  station's network? A station in provisioning mode advertises `sw-station-xxxx` (check with a phone BLE scanner). A station
  on a normal boot with wrong Wi-Fi falls back to that after 5 minutes.
- **`failed: config rejected (wrong provision_key?)`**: the brain's key differs from the firmware's. Reflash the station with
  the right `SYSTEM_SECRET` or fix the brain's.
- **`failed: no frames after provisioning`**: the station took the settings but could not join or reach the brain: wrong SSID
  or password, a 5 GHz-only network, wrong `brain_addr`, or client isolation on the access point. It returns to provisioning
  after 5 minutes and is retried with backoff.
- **Reprovision does nothing**: key mismatch (the station console says `Reprovision rejected`), the brain's clock went
  backwards (replay rule), or the firmware predates the command. Use the triple power-cycle or BOOT, or reflash.
- **Triple power-cycle does not trigger**: each run must be shorter than 15 s but long enough to boot (2-3 s). An EN-button
  reset or a crash is not a power-cycle. Try again.
- **Station reboots into Bluetooth mode by itself**: Wi-Fi failed for 5 minutes, or the power was cut three times within
  seconds (mains glitches can do that).
- **Bag reconnects are slow while provisioning**: brain and bag share one Bluetooth adapter and scans can delay a reconnect by
  up to `scan_timeout_sec`. Use a second adapter (`station.provision.adapter`).

## Not available yet

- **Access-point / web-page provisioning** (the station opens its own Wi-Fi and a configuration page, no brain needed) is
  deferred and not implemented. Until then a new site needs the brain, or a Bluetooth tool that can seal the payload.
- Reprovision from the brain targets the station that last sent a datagram: one station per brain for now.

## Hardware verification

Unit-tested on the host: command authentication and replay rules, the power-cycle decision logic, the brain sending the
command. Not yet tried on a station: triple power-cycle with real power cuts, reset-reason detection, the Reprovision reboot,
and the full re-provisioning over Bluetooth. Treat the first field run as the test.
