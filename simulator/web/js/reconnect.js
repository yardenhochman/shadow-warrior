// A WebSocket to the bridge that comes back by itself, forever (8.12: pages open across a bridge restart stayed at `remotes: 0`).
// Used by LiveLink (game page, remote and engine pages: live.js) and the LED lab (lab/lab.js): one copy of the logic.
//  - the retry is scheduled FIRST in the close handler, before any page callback: a callback that throws (a status renderer, remote
//    mode falling back to local) can no longer kill the retry loop;
//  - capped backoff 0.5 s, 1 s, 2 s, then every 4 s; it restarts from 0.5 s once a socket has opened;
//  - a socket that never opens (a bridge that is starting up) is dropped after CONNECT_MS, an open one that has gone silent
//    (the bridge sends a status every second) after SILENT_MS, so a half-open connection also ends in a retry;
//  - a tab coming back (shown again, network back, restored from the back/forward cache) retries at once instead of waiting.
// Whatever the page says on first connect (its role and protocol are in the URL) is sent again on every new socket by `onOpen`.
export const CONNECT_MS = 8000, SILENT_MS = 6000, BACKOFF_MS = [500, 1000, 2000, 4000];

/** keepConnected({ url: () => string, binaryType, onSocket(ws), onOpen(ws), onMessage(ev, ws), onClose(ws, wasOpen), log(msg) }) -> { ws, up } */
export function keepConnected({ url, binaryType = 'arraybuffer', onSocket, onOpen, onMessage, onClose, log }) {
  let cur = null, open = false, tries = 0, timer = null, watch = null, lastMsg = 0;
  const safe = (what, fn) => { try { fn(); } catch (e) { console.error(`bridge link: ${what} failed`, e); log?.(`Bridge link: ${what} failed: ${e?.message || e}`); } };
  const schedule = (ms) => { clearTimeout(timer); timer = setTimeout(connect, ms); };
  function connect() {
    clearTimeout(timer); timer = null;
    if (cur && !cur.dead && cur.readyState <= 1) return; // CONNECTING / OPEN: already on it
    let ws;
    try { ws = new WebSocket(url()); } catch (e) { console.error('bridge link: cannot open a WebSocket', e); schedule(BACKOFF_MS[Math.min(tries++, BACKOFF_MS.length - 1)]); return; }
    ws.binaryType = binaryType;
    cur = ws; open = false; lastMsg = performance.now();
    safe('onSocket', () => onSocket?.(ws));
    clearInterval(watch);
    watch = setInterval(() => {
      if (cur !== ws) return;
      const quiet = performance.now() - lastMsg;
      if (ws.readyState === 0 ? quiet > CONNECT_MS : ws.readyState === 1 && quiet > SILENT_MS) { console.warn(`bridge link: ${ws.readyState === 0 ? 'no answer' : 'silent'} for ${(quiet / 1000).toFixed(0)} s, reconnecting`); try { ws.close(); } catch { /* gone */ } if (ws.readyState !== 3) setTimeout(() => { if (cur === ws) closed(ws); }, 1000); }
    }, 1000);
    ws.onopen = () => { if (cur !== ws) return; open = true; tries = 0; lastMsg = performance.now(); safe('onOpen', () => onOpen?.(ws)); };
    ws.onmessage = (e) => { if (cur !== ws) return; lastMsg = performance.now(); safe('onMessage', () => onMessage?.(e, ws)); };
    ws.onclose = () => closed(ws);
  }
  function closed(ws) {
    if (cur !== ws || ws.dead) return;
    ws.dead = true; clearInterval(watch);
    const was = open; open = false;
    schedule(BACKOFF_MS[Math.min(tries++, BACKOFF_MS.length - 1)]); // first: nothing below may stop the retry
    safe('onClose', () => onClose?.(ws, was));
  }
  const now = () => { if (!cur || cur.dead || cur.readyState > 1) { tries = 0; connect(); } };
  if (typeof document !== 'undefined') document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') now(); });
  if (typeof window !== 'undefined') { window.addEventListener('online', now); window.addEventListener('pageshow', now); }
  connect();
  return { get ws() { return cur; }, get up() { return open && cur?.readyState === 1; } };
}
