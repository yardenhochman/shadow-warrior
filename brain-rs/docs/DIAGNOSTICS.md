# Performance diagnostics

When the LEDs stutter or lag on a station, these numbers say whether the cause is the
**network** to the WLED controllers, the **Pi** itself (power, heat, CPU), the brain's own
**LED loop**, the **audio input** or the brain's **async runtime**. They are always on and cost
next to nothing: counters in the hot paths, a few small `/proc` and `/sys` files read every 5 s.
They only observe: game behaviour, LED output and tunables are unchanged.

## Where to look

| Where | What |
|-------|------|
| Dashboard → **Hardware** → **Performance** | Verdict badge (OK / Warning / Problem), the problems in plain words, one card each for the LED loop, every WLED controller, the Pi, the Pi's network side, audio and runtime. A banner on every tab names the worst problem; click it to open the panel. |
| `curl http://<station>:8080/api/diagnostics` | The same report as JSON (`level`, `issues`, `realtime`, `controllers`, `system`, `audio`, `runtime`). |
| `journalctl -u shadow-brain` | A `diag ...` line every 30 s, and a `diag: new problem(s): ...` warning when a problem appears (a problem that clears and comes back within 5 minutes is not logged again). Use these after the fact: `journalctl -u shadow-brain --since "20:00" \| grep diag`. |

"Window" means the last 30 s. In the log line, `+N` is a count from the last 30 s. Rates
(loop fps, a controller's sent fps, mic samples/s) count only from the start of the current
SHOUT / FIGHT scene or audio stream, so they are right during the first 30 s too.

## The log line

```
diag WARN | leds FIGHT 29.9/30fps int p50 33 p99 36 max 41 ms render p99 0.09 ms late +0 frozen +0
 | wled 192.0.2.40[eth0] 30fps err +0 blk +0 poll 14ms rssi -63, 198.51.100.7[wlan0] 30fps err +12 blk +0 poll 480ms rssi -79
 | pi load 0.61 cpu 23% core 41% brain 12% 58.4C thr 0x0 mem 610MB
 | net eth0 rxerr +0 rxdrop +0 txerr +0 txdrop +0, wlan0 rxerr +0 rxdrop +3 txerr +0 txdrop +9 udp sndbuf +0
 | audio 16000/16000Hz gap 21ms err +0 busy +0 | rt lag p99 1 max 4 ms bus skip +0
 | issues: WLED 198.51.100.7: 12 UDP send errors (...); ...
```

(It is one line in the journal; broken here for reading.)

## What each number means

**LED loop** (`realtime`; only while SHOUT / FIGHT stream frames, otherwise "idle")

| Field | Meaning | Healthy |
|-------|---------|---------|
| fps / target | Frames the loop produced per second vs `wled.udp_fps` (30, a 33 ms tick), since the scene started (at most 30 s back) | within 10 % |
| frame gap p50 / p99 / max (`interval`) | Real time between two frames | ~33 / < 50 / < 70 ms |
| late frames (`overruns`) | Frames more than 1.5 × 33 ms after the previous one (a missed tick) | ≤ 1 % of frames |
| freezes (`dt_capped`) | Gaps of 250 ms or more: the animation visibly stopped | 0 |
| render p99 | Time to compute every controller's pixels | < 1 ms (0.03-0.1 ms on a PC) |
| send() p99 | Time inside `send()`; the sockets are non-blocking, so this should be tiny | < 1 ms |

**Per WLED controller** (`controllers[]`)

| Field | Meaning |
|-------|---------|
| route: `iface`, `gateway`, `source_ip` | The Pi interface the kernel sends this controller's frames through, and the router in between (`null` / "direct link" = same network segment as that interface, no router hop). From `/proc/net/route` and the socket's source address. |
| fps (sent), `sent_share` | Frames per second that left for this controller: its share of the loop's frames in the window (`sent_share`, 0-1) times the loop fps. Below 1 = frames lost on the Pi side. `null` / "-" when no frame was meant for it (no realtime socket: its UDP connect failed) or the loop has produced fewer than 50 frames in the window. A removed controller disappears from the report. |
| send errors | `send()` failed: "No route to host", "Network is unreachable", "Connection refused" (nothing listens on the controller's port 21324). `last_error` keeps the text. |
| dropped, buffer full (`would_block`) | The socket's send buffer was full, the rest of that frame was skipped. The Pi cannot push packets out fast enough (busy or bad Wi-Fi link). |
| HTTP round trip (`poll_ms`, `poll_ms_max`) | The 30 s health poll `GET /json/info`, last and worst of ~5 minutes. A ping-like latency to the controller. |
| polls failed | Health polls that got no answer. |
| controller Wi-Fi (`wifi_rssi`, `wifi_signal`, `wifi_channel`) | What the controller says about its own Wi-Fi link. Below -75 dBm is weak. |
| controller fps (`wled_fps`) | The frame rate WLED reports itself at the poll. During SHOUT / FIGHT it should be close to the brain's. |
| uptime, restarts | Controller uptime; a restart (uptime went backwards) usually means its power supply browns out. |

**Pi** (`system`; `null` until the first sample, a few seconds after start)

| Field | Meaning |
|-------|---------|
| throttling / power (`throttled`) | Raspberry Pi firmware flags (`vcgencmd get_throttled`): under-voltage, frequency capped, throttled, soft temperature limit, now and since boot. `raw` is the hex value. "Now" flags are a problem; "since boot" flags are history only (the Pi card shows "none now; earlier since boot: ..."). Not available on the Orange Pi. |
| CPU temperature | `thermal_zone0`. Pis throttle from 80 °C. |
| load, CPU all / busiest core | Load average and busy %. The LED loop runs on one core: a single core near 100 % can starve it while "CPU all" looks low. |
| brain process | The brain's CPU (% of one core), memory, threads. |
| clock, free memory | Current CPU clock (drops when throttled), `MemAvailable`. |

**Network, Pi side**

| Field | Meaning |
|-------|---------|
| UDP dropped by kernel (`udp.sndbuf_errors`) | UDP packets the kernel threw away because a send buffer was full (`/proc/net/snmp`). System-wide: every program's UDP sockets count. It is only a problem for the LEDs when a controller's own sends also report "dropped, buffer full"; otherwise it is a warning saying system-wide. |
| per interface: rx/tx errors and drops | `/proc/net/dev` counters per interface (eth0, wlan0, ...), plus Wi-Fi signal when the Pi is a Wi-Fi client. `rx drop` also counts harmless packets of unknown protocols, so only rx errors and tx errors / drops raise a warning, and only on an interface a controller's route or the default route (`system.default_iface`) uses. Loopback, Tailscale, veth / docker / bridge interfaces never warn. |

**Audio and runtime**

| Field | Meaning |
|-------|---------|
| mic samples/s | Samples the microphone (or station stream) actually delivered vs its nominal rate, counted from the stream's start (or its resume after a pause over 1 s; the pause itself shows as a gap). Lower = audio is lost before the shout detector sees it. Not judged in the first 5 s of a stream. |
| longest callback gap | Longest pause between two audio callbacks of the same stream (the time a stream takes to reopen does not count). |
| input errors / xruns | cpal stream errors. Xruns are the buffer over/underruns ALSA reports: cpal's `BufferUnderrun`, or a read that failed with EPIPE ("Broken pipe"). Other backends may report xruns only as input errors, so a low xrun count is not proof there were none: read `last_error`. |
| blocks skipped (busy) | Audio blocks dropped because the front-end was still busy with the previous one. |
| music output errors | Errors of the music output stream. |
| timer lateness | How late a 200 ms sleep wakes up. A brain thread stuck in blocking work or a starved CPU shows here first. |
| event bus skips | Events a slow consumer skipped. `bus_lag_by_subscriber` names the worst: `c` = game events (the subscriber may be out of sync), `t` = telemetry (levels, sensors; harmless). High-rate telemetry has its own bounded channel, so it cannot push game events out. Logged per subscriber, at most every 10 s. |

## Telling the causes apart

| What you see | Points to |
|--------------|-----------|
| Loop fps on target, gaps ~33 ms, **send errors / would-block / polls failing / high round trip / weak controller Wi-Fi** for one or more controllers | **Network.** The brain produces frames on time; they do not arrive. Compare controllers on different interfaces or routes. |
| Loop fps on target, everything clean on the Pi, but the controller's own fps (`wled_fps`) is low or it **restarts** | **The controller or its power.** Packets leave; the controller does not keep up or reboots. |
| **Late frames / freezes**, timer lateness high, busiest core near 100 %, throttled or under-voltage, high temperature | **The Pi.** The loop does not get CPU time; it is not the network. |
| Late frames with **render p99 high** (several ms) | **The renderer** (not expected: it is ~0.1 ms). |
| Loop fps fine, network clean, Pi clean, but the **mic delivers fewer samples** or xruns rise | **Audio**: shouts register late, the LEDs only look laggy. |
| Everything clean while it stutters | The problem is past the Pi: Wi-Fi airtime, the access point, interference. Swap the path (below) and compare. |

## Direct-to-Pi vs through the router

Avishai suspects the stutter comes from controllers connected **directly to the Pi** instead of
through the router. These numbers confirm or rule that out:

1. **See which path each controller uses.** Each controller's card (and the log line) shows the
   Pi interface (`[eth0]`, `[wlan0]`, ...) and whether a router sits in between
   (`via <gateway>` / "direct link"). Controllers that join a Wi-Fi network the Pi itself
   provides show the Pi's Wi-Fi interface; controllers on the router's network show the interface
   facing the router.
2. **Compare the groups** during a FIGHT: send errors, frames dropped, round trip, controller
   Wi-Fi signal and restarts per controller, and the errors / drops of each Pi interface. If the
   directly connected controllers have the errors, drops or high latency and the router ones do
   not, the wiring is the cause.
3. **If the loop itself is late** (late frames, freezes, timer lateness) with a busy core or
   throttling, the wiring is not the cause: a Pi that also routes / serves Wi-Fi may just be
   short of CPU or power. Check `throttled` for under-voltage first.
4. **Test it:** move one controller to the other path, run a FIGHT for a minute, and compare its
   numbers before and after, or grep the two periods from the journal.

## Thresholds

The verdict (`level`, `issues`) uses fixed limits (`services/diagnostics/mod.rs`, `limits`); they
are not config keys:

| Check | Warning | Problem |
|-------|---------|---------|
| LED loop fps | < 90 % of target | < 75 % |
| Late frames in the window | > 1 % of frames | > 5 % of frames |
| Freeze ≥ 250 ms | - | any |
| Render p99 | - | > half the frame period |
| send() p99 | > 5 ms | - |
| Controller send errors | - | any in the window |
| Controller frames dropped / sends < 90 % of the loop's frames / failed polls | any | - |
| Controller round trip (worst of ~5 min) | > 200 ms | > 1000 ms |
| Controller Wi-Fi | < -75 dBm | - |
| Controller restarts | any | - |
| Under-voltage / throttling | - (since boot: history only) | now |
| CPU temperature | ≥ 70 °C | ≥ 80 °C |
| Load > cores, busiest core > 90 %, free memory < 50 MB | yes | - |
| Kernel UDP drops (system-wide) | any in the window | any, while LED sends also hit a full buffer |
| Interface rx errors, tx errors, tx drops (controller or default route interfaces) | any in the window | - |
| Mic delivers < 95 % of its rate, callback gap > 200 ms, input errors, busy drops | yes | - |
| Timer lateness | p99 > 20 ms | max > 250 ms |
| Event bus skips | any in the window | - |
