// Shadow Warrior Brain - Web UI

const MAX_LOG_LINES = 500;
const STALE_AFTER_MS = 10000;      // no SSE event and no successful poll for this long = stale
const RECONNECT_CAP_MS = 30000;    // SSE reconnect backoff cap; retries never stop

// Initial state and UI elements
let currentState = 'LOADING';
let devices = [];
let currentTunables = null;

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// ---- One API helper -----------------------------------------------------------------
// Resolves with the payload (`data` of the {success,data,error} envelope; the raw JSON for
// /api/devices, which answers {status}/{error} or a bare array). Throws an Error whose message
// is the server's error text on network failure, HTTP !ok, success:false or {error}.
async function api(method, path, body) {
    const opts = { method };
    if (body !== undefined) {
        opts.headers = { 'Content-Type': 'application/json' };
        opts.body = JSON.stringify(body);
    }
    let res;
    try {
        res = await fetch(path, opts);
    } catch (e) {
        throw new Error('network error: the brain is unreachable');
    }
    let j = null;
    try { j = await res.json(); } catch (e) { /* not JSON */ }
    if (j && typeof j === 'object' && !Array.isArray(j)) {
        if ('success' in j) {
            if (!j.success) throw new Error(j.error || `HTTP ${res.status}`);
            return j.data;
        }
        if (j.error) throw new Error(j.error);
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    if (j === null) throw new Error(`HTTP ${res.status}: answer is not JSON`);
    return j;
}

// ---- Shared notice area (toasts) ----------------------------------------------------
function dismissToast(key) {
    document.querySelectorAll('#toasts .toast').forEach((t) => { if (t.dataset.key === key) t.remove(); });
}

function toast(message, opts = {}) {
    const kind = opts.kind || 'error';
    const box = $('toasts');
    if (!box) { console.error(message); return; }
    if (opts.key) dismissToast(opts.key);
    const el = document.createElement('div');
    el.className = 'toast ' + kind;
    el.setAttribute('role', kind === 'error' ? 'alert' : 'status');
    if (opts.key) el.dataset.key = opts.key;
    const text = document.createElement('span');
    text.textContent = message;
    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'toast-close';
    close.setAttribute('aria-label', 'Dismiss');
    close.textContent = '×';
    close.addEventListener('click', () => el.remove());
    el.append(text, close);
    box.appendChild(el);
    while (box.children.length > 4) box.firstChild.remove();
    const ttl = opts.ttl !== undefined ? opts.ttl : (kind === 'error' ? 10000 : 2500);
    if (ttl) setTimeout(() => el.remove(), ttl);
}

// ---- One action wrapper -------------------------------------------------------------
// control: the element(s) that show the pending state (class "pending", aria-busy) and are
// disabled while the request runs; opts.lock: more elements disabled without the pending look.
// opts.optimistic() runs first and may return a snapshot that opts.revert(snapshot, error)
// gets on failure. A control that is already busy ignores a second submit.
async function runAction(control, fn, opts = {}) {
    const els = (Array.isArray(control) ? control : [control]).filter(Boolean);
    const locked = [...els, ...(opts.lock || []).filter(Boolean)];
    if (els.some((e) => e.getAttribute('aria-busy') === 'true')) return { ok: false, busy: true };
    const was = locked.map((e) => e.disabled);
    els.forEach((e) => { e.classList.add('pending'); e.setAttribute('aria-busy', 'true'); });
    locked.forEach((e) => { e.disabled = true; });
    let snapshot;
    let value;
    let error = null;
    try {
        if (opts.optimistic) snapshot = opts.optimistic();
        value = await fn();
    } catch (e) {
        error = e;
        console.warn(opts.label || 'action failed', e.message);
        if (opts.revert) {
            try { opts.revert(snapshot, e); } catch (re) { console.error('revert failed', re); }
        }
    } finally {
        els.forEach((e) => { e.classList.remove('pending'); e.removeAttribute('aria-busy'); });
        locked.forEach((e, i) => { e.disabled = was[i]; });
        if (opts.finally) opts.finally();
    }
    if (error) {
        const msg = opts.label ? `${opts.label}: ${error.message}` : error.message;
        toast(msg, { key: opts.key });
        if (opts.inline) showMsg(opts.inline, msg);
        return { ok: false, error };
    }
    if (opts.key) dismissToast(opts.key);      // the failure this toast reported is gone
    try {
        if (opts.success) opts.success(value);
    } catch (e) {
        console.error('success handler failed', e);
    }
    if (opts.okMsg) toast(opts.okMsg, { kind: 'ok', key: opts.key });
    return { ok: true, value };
}

// Form submit handlers get the submitting button from the event.
function btnOf(ev) {
    return (ev && (ev.submitter || ev.target.querySelector('[type=submit]'))) || null;
}

// Tab management
function showTab(tabId) {
    // Update buttons
    document.querySelectorAll('.tab-btn').forEach(btn => {
        btn.classList.remove('active');
        if (btn.textContent.toLowerCase() === tabId) {
            btn.classList.add('active');
        }
    });

    // Update content
    document.querySelectorAll('.tab-content').forEach(content => {
        content.classList.remove('active');
    });
    document.getElementById(tabId + 'Tab').classList.add('active');

    stopRecordPolling();
    // Load data if switching to config
    if (tabId === 'config') {
        loadConfig();
        startRecordPolling();
    } else if (tabId === 'schedule') {
        loadSchedule();
    } else if (tabId === 'lights') {
        loadWledLists();
    }
}

// Initialize
document.addEventListener('DOMContentLoaded', () => {
    console.log('Shadow Warrior Brain initializing...');
    renderLoading(false);
    renderConnection();
    refreshState();
    initStationClock();
    showBrainVersion();
    connectEventStream();
    connectLogStream();
    startUpdateLoop();
    showTab('arena'); // Default to arena tab
    audioTuner.load();
    arenaTuner.load();
    presenceTuner.load();
});

// The first paint, before any state arrived (or when it cannot be reached).
function renderLoading(failed) {
    $('stateBadge').className = 'state-badge loading';
    $('stateText').textContent = failed ? 'NO DATA' : 'LOADING';
    $('stateTimer').textContent = '--';
}

// ---- Freshness: any SSE event or successful poll counts as "alive" ------------------
let lastAlive = Date.now();
function alive() { lastAlive = Date.now(); }

// ---- Connection indicators (events + logs) ------------------------------------------
const conn = {
    events: { state: 'connecting', attempt: 0, dot: 'connectionStatus', text: 'connectionText', label: '' },
    logs: { state: 'connecting', attempt: 0, dot: 'logStatus', text: 'logText', label: 'Logs: ' },
};
let staleSec = 0;

function renderConnection() {
    for (const c of Object.values(conn)) {
        const dot = $(c.dot), text = $(c.text);
        if (!dot || !text) continue;
        const stale = c === conn.events && c.state === 'connected' && staleSec > 0;
        dot.classList.toggle('connected', c.state === 'connected' && !stale);
        dot.classList.toggle('reconnecting', c.state === 'reconnecting' || stale);
        text.textContent = c.label + (
            stale ? `Connected, no data for ${staleSec}s`
            : c.state === 'connected' ? 'Connected'
            : c.state === 'reconnecting' ? `Reconnecting (attempt ${c.attempt})`
            : 'Connecting...');
    }
}

setInterval(() => {
    const age = Date.now() - lastAlive;
    const stale = age > STALE_AFTER_MS;
    staleSec = stale ? Math.round(age / 1000) : 0;
    document.body.classList.toggle('stale', stale);
    const note = $('staleNotice');
    if (note) {
        note.hidden = !stale;
        if (stale) note.textContent = `Data is stale: nothing received for ${staleSec} s. Showing the last known values.`;
    }
    renderConnection();
}, 1000);

// An EventSource that is re-created forever with a capped backoff.
function openStream(name, url, bind, onOpen) {
    const c = conn[name];
    let es = null;
    function connect() {
        if (es) es.close();
        es = new EventSource(url);
        let healthy = null;   // backoff resets only once the stream proved itself
        const proven = () => { if (healthy) { clearTimeout(healthy); healthy = null; } c.attempt = 0; };
        es.onopen = () => {
            console.log(`${name} stream connected`);
            healthy = setTimeout(proven, 5000);
            c.state = 'connected';
            renderConnection();
            if (onOpen) onOpen();
        };
        es.onerror = () => {
            es.close();
            clearTimeout(healthy);
            c.attempt++;
            c.state = 'reconnecting';
            renderConnection();
            const delay = Math.min(1000 * Math.pow(2, c.attempt - 1), RECONNECT_CAP_MS);
            console.log(`${name} stream down, attempt ${c.attempt} in ${delay} ms`);
            setTimeout(connect, delay);
        };
        bind(es, proven);    // the first message also proves the stream
    }
    connect();
}

// Connect to SSE event stream
function connectEventStream() {
    openStream('events', '/api/events', bindEvents, () => {
        alive();
        refreshState();                 // whatever was missed while the stream was down
        if (!audioTuner.s.params.length) audioTuner.load();
        if (!arenaTuner.s.params.length) arenaTuner.load();
        if (!presenceTuner.s.params.length) presenceTuner.load();
        if (!devicesLoaded) loadDevices();
    });
}

function bindEvents(es, proven) {
    // Every event proves the brain is alive; JSON data is parsed once.
    const on = (name, fn) => es.addEventListener(name, (event) => {
        proven();
        alive();
        fn(event.data ? JSON.parse(event.data).data : undefined);
    });

    on('StateChanged', () => refreshState());

    // A fault appearing or clearing changes the OFF reason (and the OFF/STANDBY state).
    on('FaultChanged', () => refreshState());

    // LED effect preset of a mode changed (random pick, full fight bar, forced from here).
    on('PresetChanged', (d) => {
        presetNow[d.mode] = d.preset;
        showPreset();
    });

    // Fused presence detail, about once a second.
    on('PresenceStatus', (d) => showPresence(d));

    on('EnergyChanged', (d) => updateEnergy(d.energy, d.max_energy));

    // The FIGHT bar filled and was reset to 0 (the LED preset cuts to another one).
    on('FightBarFull', (d) => {
        const el = $('energyTitle');
        if (el) { el.textContent = `FIGHT bar (full x${d.n})`; }
    });

    on('PunchDetected', () => animatePunch());

    on('AudioLevelChanged', (d) => {
        updateAudioLevel(d.level_db);
        tuningState.bandDb = d.level_db;
    });

    on('ShoutLevel', (d) => {
        $('shoutMeter').style.width = Math.round(d.level * 100) + '%';
        tuningOnShoutLevel(d);
    });

    on('ShoutDetected', () => tuningOnShout());

    on('AdaptiveSensitivity', (d) => tuningOnAdaptive(d));

    on('MusicStarted', (d) => updateMusicStatus(true, d.track_name));

    on('MusicStopped', () => updateMusicStatus(false, null));
}

// ---- State refresh: only the newest response is applied -----------------------------
let stateSeq = 0;
let stateApplied = 0;
let stateLoaded = false;
let pollFailing = false;

async function refreshState() {
    const seq = ++stateSeq;
    try {
        const state = await api('GET', '/api/state');
        if (seq < stateApplied) return;       // a newer response was already applied
        stateApplied = seq;
        alive();
        updateState(state);
        stateLoaded = true;
        if (pollFailing) { pollFailing = false; dismissToast('poll'); }
    } catch (error) {
        console.error('Failed to refresh state:', error);
        if (!pollFailing) {
            pollFailing = true;
            toast(`State refresh failed: ${error.message}`, { key: 'poll', ttl: 0 });
        }
        if (!stateLoaded) renderLoading(true);
    }
}

// Update UI with state data
function updateState(state) {
    updateArenaState(state.arena);
    updateHardwareStatus(state.hardware);
    updateStatistics(state.statistics);
    if (state.led_presets) {
        presetNow.shout = state.led_presets.shout;
        presetNow.fight = state.led_presets.fight;
        presetList = state.led_presets.available || [];
        showPreset();
    }
}

// ---- Requested state: "requested -> X" until the server state shows X ---------------
let requestedState = null;

function requestState(state) {
    const token = {};
    requestedState = { state: state.toLowerCase(), token };
    renderRequested();
    // Fall back to what the server says if it never confirms.
    setTimeout(() => {
        if (requestedState && requestedState.token === token) { clearRequested(); refreshState(); }
    }, 8000);
}

function clearRequested() { requestedState = null; renderRequested(); }

function renderRequested() {
    const el = $('stateRequest');
    if (!el) return;
    el.hidden = !requestedState;
    el.textContent = requestedState ? `requested → ${requestedState.state.toUpperCase()}…` : '';
}

// ---- LED effect presets: label near the state badge, dropdown to force one (testing)
const presetNow = { shout: null, fight: null };
let presetList = [];

// The mode a preset applies to: FIGHT shows the fight preset, everything else the shout one.
function presetMode() { return currentState === 'fight' ? 'fight' : 'shout'; }

function presetLabel(name) {
    return (presetList.find((p) => p.name === name) || {}).label || name;
}

function showPreset() {
    const box = $('presetBox');
    if (!box) return;
    const mode = presetMode();
    const label = presetLabel(presetNow[mode]);
    $('presetName').textContent = label ? `${label} (${mode})` : `classic (${mode})`;
    const sel = $('presetSelect');
    if (sel.options.length <= 1) {
        for (const p of presetList) sel.add(new Option(p.label, p.name));
    }
}

function forcePreset(preset, ctl) {
    if (!preset) return Promise.resolve();
    const sel = $('presetSelect');
    const mode = presetMode();
    return runAction([ctl || sel], () => api('POST', '/api/led/preset', { mode, preset }), {
        label: 'LED preset change failed',
        key: 'preset',
        lock: [sel, $('presetNext')],
        // "next" is a random pick: nothing to show before the server answers.
        optimistic: preset === 'next' ? null : () => {
            $('presetName').textContent = `${presetLabel(preset)} (${mode})…`;
        },
        // Re-render from the latest known server preset (a PresetChanged may have arrived meanwhile).
        revert: () => showPreset(),
        success: () => { if (preset !== 'next') presetNow[mode] = preset; showPreset(); },
        finally: () => { sel.value = ''; },
    });
}

// Update arena state display
function updateArenaState(arena) {
    const stateBadge = document.getElementById('stateBadge');
    const stateText = document.getElementById('stateText');
    const stateTimer = document.getElementById('stateTimer');
    const energySection = document.getElementById('energySection');
    const fightSection = document.getElementById('fightSection');

    // Update state badge. The API sends OFF / STANDBY / SHOUT / FIGHT / COOLDOWN (names in
    // the JSON are Off, Standby, ...); the old names are mapped in case an old brain answers.
    const legacy = { suspended: 'off', idle: 'standby', warming: 'shout' };
    const state = legacy[arena.current_state.toLowerCase()] || arena.current_state.toLowerCase();
    stateText.textContent = state.toUpperCase();
    currentState = state;
    if (requestedState && requestedState.state === state) clearRequested();
    tuningDrawMarks();
    stateBadge.className = 'state-badge ' + state;

    // Why the arena is OFF: a fault (red / yellow light on the strip) or the schedule.
    const offReason = document.getElementById('offReason');
    if (state === 'off' && arena.off_reason) {
        const label = {
            error: 'Error (red light)',
            network: 'Network error (yellow light)',
            schedule: 'Scheduled off',
            manual: 'Switched off manually',
        }[arena.off_reason] || arena.off_reason;
        offReason.textContent = arena.fault_reason ? `${label}: ${arena.fault_reason}` : label;
        offReason.className = 'off-reason ' + arena.off_reason;
        offReason.style.display = 'block';
    } else {
        offReason.style.display = 'none';
    }

    // Update timer
    const minutes = Math.floor(arena.time_in_state_sec / 60);
    const seconds = Math.floor(arena.time_in_state_sec % 60);
    stateTimer.textContent = `${minutes}:${seconds.toString().padStart(2, '0')}`;

    // Show/hide state-specific sections
    // One bar at a time: the SHOUT bar in SHOUT, the FIGHT bar in FIGHT (arena.energy is the active one).
    activeBarState = state;
    energySection.style.display = (state === 'shout' || state === 'fight') ? 'block' : 'none';
    document.getElementById('energyTitle').textContent = state === 'fight'
        ? (arena.fight_bar_fills ? `FIGHT bar (full x${arena.fight_bar_fills})` : 'FIGHT bar')
        : 'SHOUT bar';
    fightSection.style.display = state === 'fight' ? 'block' : 'none';

    // Update energy bar
    if ((state === 'shout' || state === 'fight') && arena.energy !== undefined) {
        updateEnergy(arena.energy, arena.max_energy);
    }

    // Update fight stats
    if (state === 'fight') {
        if (arena.fight_remaining_sec !== undefined) {
            const mins = Math.floor(arena.fight_remaining_sec / 60);
            const secs = Math.floor(arena.fight_remaining_sec % 60);
            document.getElementById('fightTimeRemaining').textContent =
                `${mins}:${secs.toString().padStart(2, '0')}`;
        }

        if (arena.time_since_last_activity_sec !== undefined) {
            document.getElementById('inactivityTime').textContent =
                Math.floor(arena.time_since_last_activity_sec) + 's';
        }
    }
}

let activeBarState = null;

// Update energy bar
function updateEnergy(current, max) {
    let percentage = 0;
    if (typeof current === 'number' && typeof max === 'number' && max > 0) {
        percentage = (current / max) * 100;
    }

    if (isNaN(percentage)) {
        percentage = 0;
    }

    document.getElementById('energyFill').style.width = percentage + '%';
    document.getElementById('energyText').textContent = Math.round(percentage) + '%';
    const nums = document.getElementById('energyNumbers');
    if (nums && typeof current === 'number' && typeof max === 'number') {
        nums.textContent = `${Math.round(current)} / ${Math.round(max)} points`;
    }
}

// Update hardware status
function updateHardwareStatus(hardware) {
    // BLE
    const bleCard = document.getElementById('bleCard');
    const bleStatus = document.getElementById('bleStatus');
    if (hardware.ble.connected) {
        bleCard.classList.add('connected');
        bleStatus.textContent = 'Connected';
        bleStatus.classList.add('connected');
    } else {
        bleCard.classList.remove('connected');
        bleStatus.textContent = 'Disconnected';
        bleStatus.classList.remove('connected');
    }

    // Audio
    const audioCard = document.getElementById('audioCard');
    const audioStatus = document.getElementById('audioStatus');
    if (hardware.audio.connected) {
        audioCard.classList.add('connected');
        audioStatus.textContent = 'Connected';
        audioStatus.classList.add('connected');
    } else {
        audioCard.classList.remove('connected');
        audioStatus.textContent = 'Disconnected';
        audioStatus.classList.remove('connected');
    }

    // WLED
    const wledCard = document.getElementById('wledCard');
    const wledStatus = document.getElementById('wledStatus');
    
    // Check if any WLED controller is connected
    const wledConnected = hardware.wled && hardware.wled.length > 0 && hardware.wled.some(w => w.connected);
    
    if (wledConnected) {
        wledCard.classList.add('connected');
        wledStatus.textContent = `Connected (${hardware.wled.length})`;
        wledStatus.classList.add('connected');
    } else {
        wledCard.classList.remove('connected');
        wledStatus.textContent = 'Disconnected';
        wledStatus.classList.remove('connected');
    }

    // Music
    if (hardware.music.playing) {
        updateMusicStatus(true, hardware.music.current_track);
    } else {
        updateMusicStatus(false, null);
    }

    renderDeviceHealth(hardware.health);
}

// "12s ago", "5m ago", "3h ago" for an ISO timestamp
function relativeTime(iso) {
    if (!iso) return null;
    const sec = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 1000));
    if (sec < 5) return 'just now';
    if (sec < 60) return `${sec}s ago`;
    if (sec < 3600) return `${Math.floor(sec / 60)}m ago`;
    if (sec < 86400) return `${Math.floor(sec / 3600)}h ago`;
    return `${Math.floor(sec / 86400)}d ago`;
}

// Flatten hardware.health into [{label, device}] rows
function healthRows(health) {
    if (!health) return [];
    const rows = [
        { label: 'BLE' + (health.ble.name ? ` (${health.ble.name})` : ''), device: health.ble },
        { label: 'Music', device: health.music },
    ];
    for (const [ip, d] of Object.entries(health.wled || {})) rows.push({ label: `WLED ${ip}`, device: d });
    for (const [name, d] of Object.entries(health.tasmota || {})) rows.push({ label: `Tasmota ${name}`, device: d });
    return rows;
}

function healthBadge(d) {
    if (!d.connected) return ['Disconnected', 'down'];
    if (d.stale) return ['Stale', 'stale'];
    return ['Connected', 'up'];
}

// Render hardware.health (status registry) as one row per device.
// Uses textContent only, so device-supplied error strings cannot inject markup.
function renderDeviceHealth(health) {
    const root = document.getElementById('deviceHealth');
    if (!root) return;
    const el = (tag, cls, text) => {
        const n = document.createElement(tag);
        if (cls) n.className = cls;
        if (text !== undefined) n.textContent = text;
        return n;
    };
    const fact = (k, v, cls) => {
        const row = el('div', 'health-fact' + (cls ? ' ' + cls : ''));
        row.appendChild(el('span', 'health-k', k));
        row.appendChild(el('span', 'health-v', v));
        return row;
    };
    root.replaceChildren();
    const rows = healthRows(health);
    if (rows.length === 0) {
        root.appendChild(el('div', 'health-empty', 'No health data'));
        return;
    }
    for (const { label, device: d } of rows) {
        const [badgeText, badgeCls] = healthBadge(d);
        const card = el('div', `health-row ${badgeCls}`);
        const head = el('div', 'health-head');
        head.appendChild(el('span', 'health-name', label));
        head.appendChild(el('span', `health-badge ${badgeCls}`, badgeText));
        card.appendChild(head);

        const seen = relativeTime(d.last_seen);
        card.appendChild(fact('Last seen', seen || 'never', d.stale ? 'warn' : ''));
        if (!d.connected) {
            const when = relativeTime(d.disconnected_at);
            card.appendChild(fact('Disconnected', when || 'never connected'));
            if (d.disconnect_reason) card.appendChild(fact('Reason', d.disconnect_reason, 'err'));
        }
        if (d.last_error) {
            const when = relativeTime(d.last_error_at);
            card.appendChild(fact('Last error', when ? `${d.last_error} (${when})` : d.last_error, 'err'));
        }
        if (d.error_count > 0) card.appendChild(fact('Errors', String(d.error_count)));
        if (d.battery_pct != null) card.appendChild(fact('Battery', `${d.battery_pct}%`, d.battery_pct < 20 ? 'warn' : ''));
        root.appendChild(card);
    }

    // Sensor station, microphone and speaker cards (built from health.station, audio_in, audio_out)
    for (const spec of [stationCard(health), micCard(health), speakerCard(health)]) {
        const card = el('div', `health-row ${spec.badge[1]}`);
        const head = el('div', 'health-head');
        head.appendChild(el('span', 'health-name', spec.label));
        head.appendChild(el('span', `health-badge ${spec.badge[1]}`, spec.badge[0]));
        card.appendChild(head);
        if (spec.note) card.appendChild(el('div', `health-note ${spec.note[1]}`, spec.note[0]));
        for (const [k, v, cls] of spec.facts) card.appendChild(fact(k, v, cls));
        if (spec.volume) card.appendChild(volumeRow(spec.volume));
        for (const [ch, db] of spec.bars || []) card.appendChild(levelBar(el, ch, db));
        if (spec.action) {
            const btn = el('button', 'btn btn-secondary btn-small health-action', spec.action.label);
            btn.type = 'button';
            if (spec.action.title) btn.title = spec.action.title;
            btn.onclick = () => spec.action.run(btn);
            card.appendChild(btn);
        }
        root.appendChild(card);
    }
}

// dB (-60..0) as a small bar: "L [=====   ] -23.4 dB"
function levelBar(el, channel, db) {
    const row = el('div', 'level-bar');
    row.appendChild(el('span', 'level-ch', channel));
    const track = el('div', 'level-track');
    const pct = db == null ? 0 : Math.max(0, Math.min(100, ((db + 60) / 60) * 100));
    const fill = el('div', 'level-fill' + (db != null && db > -6 ? ' hot' : ''));
    fill.style.width = `${pct}%`;
    track.appendChild(fill);
    row.appendChild(track);
    row.appendChild(el('span', 'level-val', db == null ? 'n/a' : `${db.toFixed(1)} dB`));
    return row;
}

// The station is found by its UDP frames, not stored in /api/devices; the device list shows it from live health.
let liveStation = null;
let liveStationSig = '';
function trackLiveStation(f, st) {
    const next = f.station_enabled ? st : null;
    const sig = next ? `${next.name}|${next.ip}|${next.connected}|${next.stale}` : '';
    if (sig === liveStationSig) return;
    liveStationSig = sig;
    liveStation = next;
    if (devicesLoaded) renderDevices(devices);
}

const fmtDb = (v) => (v == null ? 'n/a' : `${Number(v).toFixed(1)} dB`);

// Sensor station: link, sensors, frame counters and BLE provisioning per station.
function stationCard(health) {
    const f = health.features || {};
    const st = health.station || {};
    const label = 'Sensor station' + (st.name ? ` (${st.name})` : '');
    trackLiveStation(f, st);
    if (!f.station_enabled) {
        return { label, badge: ['Disabled', 'off'], note: ['Disabled in config (station.enabled: false)', 'off'], facts: [] };
    }
    const facts = [];
    let badge;
    if (!st.connected) badge = ['Disconnected', 'down'];
    else if (st.stale) badge = ['Stale', 'stale'];
    else badge = ['Connected', 'up'];
    facts.push(['Last seen', relativeTime(st.last_seen) || 'never', st.stale ? 'warn' : '']);
    // The station's own Wi-Fi address: shows which network it joined (the brain sees it as the datagram source).
    facts.push(['Station IP', st.ip || 'unknown (no frame yet)', st.ip ? '' : 'warn']);
    if (!st.connected && st.disconnect_reason) facts.push(['Reason', st.disconnect_reason, 'err']);
    if (st.detail) facts.push(['Firmware', st.detail.replace(/^fw /, '')]);
    if (st.radar_present != null) {
        const dist = st.radar_distance_cm != null ? ` at ${st.radar_distance_cm} cm` : '';
        facts.push(['Radar', st.radar_present ? `presence${dist}` : 'clear', st.radar_present ? 'ok' : '']);
    } else {
        facts.push(['Radar', 'no data']);
    }
    if (st.direction_deg != null) {
        const conf = st.direction_confidence != null ? ` (conf ${Number(st.direction_confidence).toFixed(2)})` : '';
        facts.push(['Direction', `${Number(st.direction_deg).toFixed(0)} deg${conf}`]);
    }
    facts.push(['Frames', `${st.frames} (lost ${st.frames_lost}, bad ${st.bad_frames})`,
        st.frames_lost > 0 || st.bad_frames > 0 ? 'warn' : '']);
    if (st.audio_gap_frames > 0) facts.push(['Audio gaps filled', String(st.audio_gap_frames), 'warn']);
    if (st.wifi) {
        const w = st.wifi;
        const ps = { 0: 'off', 1: 'min modem', 2: 'max modem' }[w.power_save] ?? '?';
        facts.push(['Station Wi-Fi', `${w.rssi_dbm} dBm, power save ${ps}`, w.power_save !== 0 || w.rssi_dbm < -75 ? 'warn' : '']);
        const drop = w.dropped > 0 ? `, ${w.dropped} failed (${w.dropped_frames} frames, errno ${w.last_errno})` : '';
        const retry = w.retries > 0 ? `, ${w.retries} retries` : '';
        facts.push(['Station sends', `${w.datagrams} datagrams, ${w.frames} frames${drop}${retry}`, w.dropped > 0 ? 'warn' : '']);
        if (w.heap_free > 0) {
            const kb = (b) => `${(b / 1024).toFixed(1)} KB`;
            facts.push(['Station memory', `${kb(w.heap_free)} free, lowest ${kb(w.heap_min)}`, w.heap_min < 16384 ? 'warn' : '']);
        }
    }
    if (st.last_error) {
        const when = relativeTime(st.last_error_at);
        facts.push(['Last error', when ? `${st.last_error} (${when})` : st.last_error, 'err']);
    }
    // BLE provisioning, one line per station: found | provisioning | connecting | up | failed(reason)
    const prov = Object.entries(health.station_provision || {});
    if (!f.provision_enabled) {
        facts.push(['Provisioning', 'off (station.provision.enabled: false)']);
    } else if (prov.length === 0) {
        facts.push(['Provisioning', 'no station seen yet']);
    }
    for (const [name, e] of prov) {
        const cls = e.state === 'failed' ? 'err' : e.state === 'up' ? 'ok' : 'warn';
        const text = e.state === 'failed' ? `failed: ${e.detail || 'unknown reason'}`
            : e.state === 'up' ? `up${e.detail ? ` (${e.detail})` : ''}`
            : e.state;
        facts.push([`Provision ${name}`, `${text} ${relativeTime(e.updated) || ''}`.trim(), cls]);
    }
    const bars = [['L', st.rms_dbfs_l], ['R', st.rms_dbfs_r]];
    const action = {
        label: 'Reprovision station Wi-Fi',
        title: 'Reboot the station into Bluetooth setup; the brain then writes the Wi-Fi settings from its config (station.provision.wifi_ssid / wifi_pass) and the station rejoins. About a minute without sensor data.',
        run: (btn) => reprovisionStation(btn, st.ip),
    };
    return { label, badge, facts, action: f.provision_enabled && st.ip ? action : null,
        bars: st.rms_dbfs_l == null && st.rms_dbfs_r == null ? [] : bars };
}

// Ask the station to reboot into BLE provisioning (authenticated command sent by the brain).
function reprovisionStation(btn, ip) {
    if (!window.confirm(`Reprovision the station at ${ip || 'its address'}? It reboots into Bluetooth setup and rejoins Wi-Fi with the settings in the brain config (about a minute).`)) return;
    return runAction(btn, () => api('POST', '/api/station/reprovision'), {
        label: 'Reprovision station',
        key: 'station-reprovision',
        okMsg: 'Station told to reprovision; watch the Provision line',
    });
}

// Audio in: the capture device the brain really uses, and whether anything is heard.
function micCard(health) {
    const a = health.audio_in || {};
    const au = health.audio || {};
    const label = 'Microphone (audio in)';
    const facts = [];
    const reason = a.reason || au.last_error || au.disconnect_reason;
    let badge, note;
    switch (a.status) {
        case 'disabled':
            return { label, badge: ['Disabled', 'off'], note: ['Audio input is off in config (audio.input: false)', 'off'], facts };
        case 'no_microphone':
            badge = ['No microphone', 'down'];
            note = [reason || 'no microphone', 'err'];
            facts.push(['Status', 'retrying until a microphone is plugged in', 'warn']);
            break;
        case 'signal':
            badge = ['Signal present', 'up'];
            break;
        case 'silent':
            badge = ['Silent', 'stale'];
            note = ['Capturing, but the level is below the signal threshold (-60 dB). Dead mic or quiet room.', 'warn'];
            break;
        default:
            badge = ['No data', 'stale'];
            note = ['Device open, no level reports in the last seconds', 'warn'];
    }
    if (a.source === 'station') {
        note = ['The sensor station is the audio source (station.stream_audio)', note ? note[1] : 'ok'];
        facts.push(['Source', 'sensor station stream']);
    } else if (a.source === 'microphone') {
        facts.push(['Source', 'local microphone']);
    }
    if (a.device) facts.push(['Device', a.device]);
    if (a.pulse_source) facts.push(['PipeWire source', a.pulse_source]);
    if (a.sample_rate) facts.push(['Sample rate', `${a.sample_rate} Hz`]);
    facts.push(['Level', fmtDb(a.level_db)]);
    facts.push(['Peak (3 s)', fmtDb(a.peak_db)]);
    if (a.status !== 'no_microphone' && au.last_error) {
        const when = relativeTime(au.last_error_at);
        facts.push(['Last error', when ? `${au.last_error} (${when})` : au.last_error, 'err']);
    }
    const bars = a.status === 'no_microphone' ? [] : [['', a.level_db]];
    return { label, badge, note, facts, bars };
}

// Audio out: Bluetooth speaker supervision and the sink the music is played through.
function speakerCard(health) {
    const o = health.audio_out || {};
    const sp = health.speaker || {};
    const f = health.features || {};
    const playing = !!(health.music && health.music.powered);
    const track = health.music && health.music.detail;
    const spName = sp.name || 'Bluetooth speaker';
    const label = 'Speakers (audio out)' + (sp.name ? ` (${sp.name})` : '');
    const sinkText = o.sink ? (o.sink_description || o.sink) : null;
    const facts = [];
    let badge, note;
    if (o.route === 'bluetooth') {
        note = [playing ? `Playing via ${spName}` : `Output is ${spName} (idle)`, 'ok'];
    } else if (f.speaker_configured) {
        note = [`Falling back to built-in audio${sinkText ? ` (${sinkText})` : ''}: ${spName} is not the output`, 'warn'];
    } else {
        note = [sinkText ? `No Bluetooth speaker configured; output is ${sinkText}` : 'No Bluetooth speaker configured', 'off'];
    }
    switch (o.speaker_state) {
        case 'connected': badge = ['Connected', o.route === 'bluetooth' ? 'up' : 'stale']; break;
        case 'connecting': badge = ['Connecting', 'stale']; break;
        case 'failed': badge = ['Failed', 'down']; break;
        default: badge = ['Not configured', 'off'];
    }
    if (o.speaker_state === 'failed') {
        note = [`${spName} is not connected: ${sp.last_error || 'unknown error'}. Playing via ${o.route === 'bluetooth' ? spName : 'built-in audio'}.`, 'err'];
    }
    if (f.speaker_configured) {
        facts.push(['Speaker link', o.speaker_state || 'unknown', o.speaker_state === 'failed' ? 'err' : o.speaker_state === 'connected' ? 'ok' : 'warn']);
        facts.push(['Last seen', relativeTime(sp.last_seen) || 'never', sp.stale ? 'warn' : '']);
        if (o.speaker_state === 'failed') {
            const retry = o.speaker_retry_in_sec != null ? `, next try in about ${o.speaker_retry_in_sec}s` : '';
            facts.push(['Retries', `${o.speaker_attempts} failed${retry}`, 'warn']);
        }
        if (sp.battery_pct != null) facts.push(['Battery', `${sp.battery_pct}%`, sp.battery_pct < 20 ? 'warn' : '']);
        if (sp.last_error) {
            const when = relativeTime(sp.last_error_at);
            facts.push(['Last error', when ? `${sp.last_error} (${when})` : sp.last_error, 'err']);
        }
    }
    facts.push(['Output sink', sinkText ? `${sinkText}` : 'unknown (no pactl)']);
    if (o.volume_pct != null) facts.push(['Volume', `${o.volume_pct}%${o.muted ? ' (muted)' : ''}`, o.muted ? 'warn' : '']);
    facts.push(['Music', playing ? `playing${track ? `: ${track}` : ''}` : 'stopped']);
    const volume = o.volume_pct != null ? { pct: o.volume_pct, muted: !!o.muted } : null;
    return { label, badge, note, facts, volume };
}

// Master volume: slider + mute for the default sink (POST /api/audio/volume). The control is one
// persistent element that every health re-render re-attaches, so a drag in progress survives the
// refresh; the confirmed value comes back with the next health refresh. Capped at 100 %.
const VOLUME_MAX = 100;
let volumeCtl = null;
function volumeControl() {
    if (volumeCtl) return volumeCtl;
    const root = document.createElement('div');
    root.className = 'health-volume';
    const range = document.createElement('input');
    range.type = 'range'; range.min = '0'; range.max = String(VOLUME_MAX); range.step = '1';
    range.setAttribute('aria-label', 'Master volume');
    const val = document.createElement('span');
    val.className = 'health-v volume-val';
    const mute = document.createElement('button');
    mute.type = 'button'; mute.className = 'btn btn-secondary btn-small';
    root.append(range, val, mute);
    const ctl = { root, range, val, mute, pending: false, timer: null, muted: false };
    const send = (muted) => {
        clearTimeout(ctl.timer);
        const percent = Number(range.value);
        return runAction(muted === undefined ? val : mute, () => api('POST', '/api/audio/volume', muted === undefined ? { percent } : { percent, muted }), {
            label: 'Set volume', key: 'audio-volume',
            success: (d) => { if (d && d.volume_pct != null) range.value = String(Math.min(VOLUME_MAX, d.volume_pct)); ctl.muted = !!(d && d.muted); paintVolume(ctl); },
            finally: () => { ctl.pending = false; paintVolume(ctl); },
        });
    };
    range.addEventListener('input', () => {
        ctl.pending = true;
        val.textContent = `${range.value}%`;
        clearTimeout(ctl.timer);
        ctl.timer = setTimeout(() => send(), 150);
    });
    range.addEventListener('change', () => send());
    mute.addEventListener('click', () => send(!ctl.muted));
    return (volumeCtl = ctl);
}
function paintVolume(ctl) {
    ctl.val.textContent = `${ctl.range.value}%${ctl.muted ? ' (muted)' : ''}`;
    ctl.mute.textContent = ctl.muted ? 'Unmute' : 'Mute';
    ctl.mute.setAttribute('aria-pressed', String(ctl.muted));
}
function volumeRow(v) {
    const ctl = volumeControl();
    if (!ctl.pending) {   // never move the slider under the user's finger
        ctl.range.value = String(Math.min(VOLUME_MAX, v.pct));
        ctl.muted = v.muted;
        paintVolume(ctl);
    }
    return ctl.root;
}

// ---- Station clock -----------------------------------------------------------------
// The Pi has no RTC and no NTP on-site: show its time against this device's and set it from here
// (POST /api/system/time). The epoch is read at click time, not at page load.
const CLOCK_WARN_MS = 2 * 60 * 1000;
const clockState = { piMs: null, fetchedAt: 0 };
function fmtClockDiff(ms) {            // ms = this device minus the Pi; > 0: the Pi is behind
    const abs = Math.abs(ms);
    if (abs < 1500) return 'Pi clock matches this device';
    const d = Math.floor(abs / 86400000), h = Math.floor((abs % 86400000) / 3600000);
    const m = Math.floor((abs % 3600000) / 60000), s = Math.floor((abs % 60000) / 1000);
    const parts = d ? [`${d} d`, `${h} h`] : h ? [`${h} h`, `${m} min`] : m ? [`${m} min`, `${s} s`] : [`${s} s`];
    return `Pi is ${parts.join(' ')} ${ms > 0 ? 'behind' : 'ahead'}`;
}
// ISO order, 24 h, this device's time zone ("2026-12-08 13:09:12"): the same on every phone locale.
function fmtClock(ms) {
    const d = new Date(ms), p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}
function paintStationClock() {
    const pi = $('clockPi'), me = $('clockBrowser'), diff = $('clockDiff');
    if (!pi || !me || !diff) return;
    const now = Date.now();
    me.textContent = fmtClock(now);
    if (clockState.piMs == null) { pi.textContent = 'unknown'; diff.textContent = ''; diff.className = 'health-note'; return; }
    const piNow = clockState.piMs + (performance.now() - clockState.fetchedAt);
    pi.textContent = fmtClock(piNow);
    const delta = now - piNow;
    const bad = Math.abs(delta) > CLOCK_WARN_MS;
    diff.textContent = bad ? `${fmtClockDiff(delta)}: set it before the event (the music day filter uses the date)` : fmtClockDiff(delta);
    diff.className = 'health-note ' + (bad ? 'warn' : 'ok');
}
async function showBrainVersion() {
    const el = $('brainVersion');
    if (!el) return;
    try {
        const v = await api('GET', '/api/version');
        el.textContent = `v${v.version} ${v.git}`;
    } catch (e) {
        el.textContent = 'version unknown';
    }
}
async function refreshStationClock() {
    try {
        const d = await api('GET', '/api/system/time');
        clockState.piMs = d.epoch_ms; clockState.fetchedAt = performance.now();
    } catch (e) {
        clockState.piMs = null;
    }
    paintStationClock();
}
function initStationClock() {
    const btn = $('clockSetBtn');
    if (!btn) return;
    btn.addEventListener('click', () => runAction(btn, () => api('POST', '/api/system/time', { epoch_ms: Date.now() }), {
        label: 'Set Pi clock', key: 'station-clock',
        success: () => { toast('Pi clock set', { kind: 'ok' }); refreshStationClock(); },
    }));
    refreshStationClock();
    setInterval(paintStationClock, 1000);
}

// Update statistics
function updateStatistics(stats) {
    document.getElementById('totalSessions').textContent = stats.total_sessions;
    document.getElementById('punchCount').textContent = stats.current_session_punches;
    document.getElementById('maxPower').textContent = Math.round(stats.current_session_max_power);

    // Update uptime
    const hours = Math.floor(stats.uptime_sec / 3600);
    const minutes = Math.floor((stats.uptime_sec % 3600) / 60);
    document.getElementById('uptime').textContent = `${hours}h ${minutes}m`;
}

// Update audio level meter
function updateAudioLevel(db) {
    // Convert dB to percentage (normalized from -60 to 0 dB)
    const percentage = Math.max(0, Math.min(100, ((db + 60) / 60) * 100));
    document.getElementById('audioMeter').style.width = percentage + '%';
}

// Update music status
function updateMusicStatus(playing, track) {
    const musicStatus = document.getElementById('musicStatus');
    const musicTrack = document.getElementById('musicTrack');
    const musicCard = document.getElementById('musicCard');

    if (playing) {
        musicStatus.textContent = 'Playing';
        musicStatus.classList.add('connected');
        musicCard.classList.add('connected');
        musicTrack.textContent = track || 'Unknown Track';
    } else {
        musicStatus.textContent = 'Stopped';
        musicStatus.classList.remove('connected');
        musicCard.classList.remove('connected');
        musicTrack.textContent = '';
    }
}

// Animate punch effect
function animatePunch() {
    const stateBadge = document.getElementById('stateBadge');
    stateBadge.style.transform = 'scale(1.1)';
    setTimeout(() => {
        stateBadge.style.transform = 'scale(1)';
    }, 100);
}

// Hardware Discovery & Management
async function scanHardware() {
    const scanBtn = $('scanBtn');
    const { ok } = await runAction(scanBtn, () => api('POST', '/api/discovery/scan'), {
        label: 'Scan failed', key: 'scan',
    });
    if (!ok) return;
    scanBtn.disabled = true;
    scanBtn.textContent = 'Scanning...';
    // Poll device list every 2s for 16s (covers mDNS 5s + SSDP 5s + BLE 5s)
    let polls = 0;
    const pollInterval = setInterval(async () => {
        await loadDevices();
        polls++;
        if (polls >= 8) clearInterval(pollInterval);
    }, 2000);
    setTimeout(() => {
        scanBtn.disabled = false;
        scanBtn.textContent = 'Scan Hardware (mDNS/SSDP/BLE)';
    }, 16000);
}

let devicesLoaded = false;

async function loadDevices() {
    try {
        renderDevices(await api('GET', '/api/devices'));
        devicesLoaded = true;
        dismissToast('devices');
    } catch (e) {
        console.error('Failed to load devices:', e);
        toast(`Could not load devices: ${e.message}`, { key: 'devices' });
        if (!devicesLoaded) {
            const c = $('deviceListContainer');
            if (c) c.textContent = `Could not load devices: ${e.message}`;
        }
    }
}

function renderDevices(list) {
    devices = list;
    const container = $('deviceListContainer');
    container.replaceChildren();
    if (list.length === 0 && !liveStation) {
        const p = document.createElement('p');
        p.textContent = 'No devices configured.';
        container.appendChild(p);
        return;
    }
    const mk = (tag, style, text) => {
        const n = document.createElement(tag);
        if (style) n.style.cssText = style;
        if (text !== undefined) n.textContent = text;
        return n;
    };
    const table = mk('table', 'width: 100%; border-collapse: collapse; margin-top: 10px;');
    table.className = 'table';
    const head = mk('tr', 'text-align: left; border-bottom: 1px solid #444;');
    for (const h of ['Name', 'Type', 'Address', 'Actions']) head.appendChild(mk('th', 'padding: 8px;', h));
    table.appendChild(mk('thead')).appendChild(head);
    const body = table.appendChild(mk('tbody'));
    for (const dev of list) {
        const tr = mk('tr', 'border-bottom: 1px solid #333;');
        tr.dataset.id = dev.id;
        tr.appendChild(mk('td', 'padding: 8px;', dev.name));
        const typeTd = mk('td', 'padding: 8px;');
        const badge = mk('span', '', dev.device_type);
        badge.className = 'badge ' + String(dev.device_type).replace(/[^\w-]/g, '');
        typeTd.appendChild(badge);
        tr.appendChild(typeTd);
        tr.appendChild(mk('td', 'padding: 8px;', `${dev.host}${dev.port > 0 ? ':' + dev.port : ''}`));
        const act = mk('td', 'padding: 8px;');
        const btn = mk('button', '', 'Remove');
        btn.type = 'button';
        btn.className = 'btn btn-small btn-danger';
        btn.addEventListener('click', () => deleteDevice(dev.id, btn));
        act.appendChild(btn);
        tr.appendChild(act);
        body.appendChild(tr);
    }
    if (liveStation) {
        const tr = mk('tr', 'border-bottom: 1px solid #333;');
        tr.appendChild(mk('td', 'padding: 8px;', liveStation.name || 'sensor station'));
        const typeTd = mk('td', 'padding: 8px;');
        const badge = mk('span', '', 'station');
        badge.className = 'badge station';
        typeTd.appendChild(badge);
        tr.appendChild(typeTd);
        const state = !liveStation.connected ? 'disconnected' : liveStation.stale ? 'stale' : 'connected';
        tr.appendChild(mk('td', 'padding: 8px;', `${liveStation.ip || 'unknown IP'} (${state})`));
        tr.appendChild(mk('td', 'padding: 8px;', 'auto-detected'));
        body.appendChild(tr);
    }
    container.appendChild(table);
}

function toggleAddDeviceForm() {
    const form = $('addDeviceForm');
    form.style.display = form.style.display === 'none' ? 'block' : 'none';
}

async function saveDevice(btn) {
    const payload = {
        name: $('devName').value,
        device_type: $('devType').value,
        host: $('devHost').value,
        port: parseInt($('devPort').value) || 0,
        metadata: null
    };

    if (!payload.name || !payload.host) {
        toast('Name and Host are required', { key: 'device-form' });
        return;
    }

    await runAction(btn, () => api('POST', '/api/devices', payload), {
        label: 'Could not save the device', key: 'device-form',
        success: () => { loadDevices(); toggleAddDeviceForm(); },
        okMsg: 'Device saved',
    });
}

async function deleteDevice(id, btn) {
    if (!confirm('Remove this device?')) return;
    const row = btn && btn.closest('tr');
    await runAction(btn, () => api('POST', `/api/devices/${id}`), { // POST for delete, as per the route
        label: 'Could not remove the device', key: 'device-delete',
        optimistic: () => { if (row) row.classList.add('removing'); },
        revert: () => { if (row) row.classList.remove('removing'); },
        success: () => loadDevices(),
    });
}

// Start periodic update loop (fallback)
function startUpdateLoop() {
    setInterval(refreshState, 5000); // Refresh every 5 seconds
    setInterval(refreshDiagnostics, 5000);
    refreshDiagnostics();
    loadDevices(); // Initial load
}

// ---- Performance diagnostics (GET /api/diagnostics, docs/DIAGNOSTICS.md) ---------------
// Read-only: the brain judges (issues, level); this only lays the report out. Network vs Pi vs
// LED loop is the question it answers, so each card is one of those.
let diagSeq = 0;
async function refreshDiagnostics() {
    const seq = ++diagSeq;
    try {
        const d = await api('GET', '/api/diagnostics');
        if (seq === diagSeq) renderDiagnostics(d);
    } catch (e) {
        if (seq === diagSeq) $('perfBadge').textContent = 'no data';
    }
}

const DIAG_LEVEL = { ok: ['OK', 'up'], warn: ['Warning', 'stale'], bad: ['Problem', 'down'] };
const fx = (v, digits = 0, unit = '') => (v == null ? '-' : `${Number(v).toFixed(digits)}${unit}`);
const worst = (...levels) => (levels.includes('bad') ? 'bad' : levels.includes('warn') ? 'warn' : 'ok');
const factCls = { ok: '', warn: 'warn', bad: 'err' };

function fmtUptime(sec) {
    if (sec == null) return '-';
    if (sec < 120) return `${sec}s`;
    if (sec < 7200) return `${Math.round(sec / 60)}m`;
    if (sec < 172800) return `${Math.round(sec / 3600)}h`;
    return `${Math.round(sec / 86400)}d`;
}

function renderDiagnostics(d) {
    const el = (tag, cls, text) => {
        const n = document.createElement(tag);
        if (cls) n.className = cls;
        if (text !== undefined) n.textContent = text;
        return n;
    };
    const badge = $('perfBadge');
    badge.textContent = DIAG_LEVEL[d.level][0];
    badge.className = `perf-badge ${d.level}`;

    const list = $('perfIssues');
    list.replaceChildren(...d.issues.map((i) => {
        const li = el('li', `perf-issue ${i.level}`);
        li.appendChild(el('span', 'perf-area', i.area));
        li.appendChild(el('span', '', i.text));
        return li;
    }));
    const note = $('perfNotice');
    note.hidden = d.issues.length === 0;
    if (d.issues.length) {
        const more = d.issues.length > 1 ? ` (+${d.issues.length - 1} more)` : '';
        note.textContent = `Performance: ${d.issues[0].text}${more}`;
        note.className = `perf-notice ${d.level}`;
    }

    // Level of a card = worst issue in its areas (and, for a controller, naming it).
    const levelOf = (pred) => worst(...d.issues.filter(pred).map((i) => i.level));
    const card = (title, level, facts) => {
        const [text, cls] = DIAG_LEVEL[level];
        const c = el('div', `health-row ${cls}`);
        const head = el('div', 'health-head');
        head.appendChild(el('span', 'health-name', title));
        head.appendChild(el('span', `health-badge ${cls}`, text));
        c.appendChild(head);
        for (const [k, v, lvl] of facts) {
            const row = el('div', `health-fact ${factCls[lvl || 'ok']}`);
            row.appendChild(el('span', 'health-k', k));
            row.appendChild(el('span', 'health-v', v));
            c.appendChild(row);
        }
        return c;
    };
    const has = (key) => d.issues.find((i) => i.key === key)?.level;
    const cards = [];

    const rt = d.realtime;
    const loopFacts = rt.running ? [
        ['State', rt.state || '-'],
        ['Frame rate', `${fx(rt.fps, 1)} / ${fx(rt.target_fps, 0)} fps`, has('loop.fps')],
        ['Frame gap p50 / p99 / max', rt.interval ? `${fx(rt.interval.p50_ms)} / ${fx(rt.interval.p99_ms)} / ${fx(rt.interval.max_ms)} ms` : '-', has('loop.overruns')],
        ['Late frames (30 s)', String(rt.overruns_window), has('loop.overruns')],
        ['Freezes ≥ 250 ms (30 s)', String(rt.dt_capped_window), has('loop.freeze')],
        ['Render p99', rt.render ? `${fx(rt.render.p99_ms, 2)} ms` : '-', has('loop.render')],
        ['send() p99', rt.send ? `${fx(rt.send.p99_ms, 2)} ms` : '-', has('loop.send')],
    ] : [
        ['State', 'idle (realtime runs in SHOUT / FIGHT)'],
        ['Late frames since start', String(rt.overruns_total)],
        ['Freezes since start', String(rt.dt_capped_total)],
    ];
    cards.push(card('LED loop', levelOf((i) => i.area === 'render' || i.key === 'loop.send'), loopFacts));

    for (const c of d.controllers) {
        const k = (s) => has(`wled.${c.ip}.${s}`);
        const route = c.iface ? `${c.iface}${c.gateway ? ` via router ${c.gateway}` : ' (direct link)'}` : '-';
        cards.push(card(`WLED ${c.ip}`, levelOf((i) => i.key.startsWith(`wled.${c.ip}.`)), [
            ['Route', route],
            ['Sent', rt.running ? `${fx(c.fps, 1)} fps` : `${c.frames_total} frames`, k('fps')],
            ['Send errors (30 s / total)', `${c.send_errors_window ?? '-'} / ${c.send_errors_total}`, k('send_errors')],
            ['Dropped, buffer full', `${c.would_block_window ?? '-'} / ${c.would_block_total}`, k('would_block')],
            ...(c.last_error ? [['Last send error', `${c.last_error} (${relativeTime(c.last_error_at) || '?'})`, 'warn']] : []),
            ['HTTP round trip (last / max)', `${fx(c.poll_ms)} / ${fx(c.poll_ms_max)} ms`, k('latency')],
            ['Polls failed (30 s / total)', `${c.polls_failed_window ?? '-'} / ${c.polls_failed}`, k('polls')],
            ['Controller Wi-Fi', c.wifi_rssi == null ? '-' : `${c.wifi_rssi} dBm (${fx(c.wifi_signal)}%, ch ${fx(c.wifi_channel)})`, k('rssi')],
            ['Controller fps / uptime', `${fx(c.wled_fps)} / ${fmtUptime(c.uptime_sec)}`],
            ['Restarts seen', String(c.reboots), k('reboots')],
        ]));
    }
    if (d.controllers.length === 0) cards.push(card('WLED', 'ok', [['Controllers', 'none known yet']]));

    const s = d.system;
    if (s) {
        const t = s.throttled;
        // "Since boot" flags are history, not a problem: only "now" flags raise an issue.
        const thrNow = t ? [t.under_voltage_now && 'UNDER-VOLTAGE', t.throttled_now && 'throttled', t.freq_capped_now && 'freq capped', t.soft_temp_limit_now && 'temp limit'].filter(Boolean) : [];
        const thrPast = t ? [t.under_voltage_since_boot && 'under-voltage', t.throttled_since_boot && 'throttled', t.freq_capped_since_boot && 'freq capped', t.soft_temp_limit_since_boot && 'temp limit'].filter(Boolean) : [];
        const thr = !t ? 'n/a (not a Raspberry Pi)'
            : t.raw === 0 ? 'none'
            : thrNow.length ? thrNow.join(', ')
            : `none now; earlier since boot: ${thrPast.join(', ') || '?'} (0x${t.raw.toString(16)})`;
        cards.push(card('Pi', levelOf((i) => i.area === 'pi'), [
            ['Throttling / power', thr, has('pi.undervoltage') || has('pi.throttled')],
            ['CPU temperature', fx(s.temp_c, 1, ' °C'), has('pi.temp')],
            ['Load (1 / 5 / 15 min)', s.load ? `${s.load.map((v) => v.toFixed(2)).join(' / ')} on ${s.cpus} cores` : '-', has('pi.load')],
            ['CPU all / busiest core', `${fx(s.cpu_pct, 0, '%')} / ${fx(s.busiest_core_pct, 0, '%')}`, has('pi.core')],
            ['Brain process', `${fx(s.brain_cpu_pct, 0, '% of a core')}, ${fx(s.brain_rss_mb, 0, ' MB')}, ${s.brain_threads ?? '-'} threads`],
            ['Clock / free memory', `${fx(s.cpu_mhz, 0, ' MHz')} / ${fx(s.mem_available_mb, 0, ' MB')}`, has('pi.mem')],
        ]));
        const net = [['UDP dropped by kernel, all programs (30 s / total)', `${s.udp_sndbuf_errors_window ?? '-'} / ${s.udp ? s.udp.sndbuf_errors : '-'}`, has('net.sndbuf')]];
        for (const i of s.interfaces) {
            const w = i.window;
            const wifi = i.totals.wifi_level_dbm != null ? `, signal ${i.totals.wifi_level_dbm} dBm` : '';
            net.push([i.name, w ? `rx err ${w.rx_errs} drop ${w.rx_drop}, tx err ${w.tx_errs} drop ${w.tx_drop} (30 s)${wifi}` : `collecting${wifi}`, has(`net.${i.name}.errors`)]);
        }
        cards.push(card('Network (Pi side)', levelOf((i) => i.key.startsWith('net.')), net));
    } else {
        cards.push(card('Pi', 'ok', [['Vitals', 'first sample in a few seconds']]));
    }

    const a = d.audio, r = d.runtime;
    cards.push(card('Audio & brain runtime', levelOf((i) => i.area === 'audio' || i.area === 'runtime'), [
        ['Mic samples/s', a.active ? `${fx(a.capture_rate)} of ${a.nominal_rate}` : 'no input', has('audio.rate')],
        ['Longest callback gap', a.active ? fx(a.max_gap_ms, 0, ' ms') : '-', has('audio.gap')],
        ['Input errors / xruns', `${a.stream_errors_window ?? '-'} (30 s), ${a.stream_errors_total} / ${a.xruns_total} total`, has('audio.errors')],
        ['Blocks skipped (busy)', `${a.busy_drops_window ?? '-'} / ${a.busy_drops_total}`, has('audio.busy')],
        ['Music output errors', `${a.music_output_errors_window ?? '-'} / ${a.music_output_errors_total}`, has('audio.music')],
        ['Timer lateness p99 / max', r.lateness ? `${fx(r.lateness.p99_ms, 1)} / ${fx(r.lateness.max_ms, 0)} ms` : '-', has('rt.lag')],
        ['Event bus skips (30 s / total)', `${r.bus_skipped_window ?? '-'} / ${r.bus_skipped_total}`, has('rt.bus')],
        ['Event bus lag by subscriber', (r.bus_lag_by_subscriber || []).slice(0, 3).map((l) => `${l.name} ${l.control_skipped}c/${l.telemetry_skipped}t`).join(', ') || 'none', has('rt.bus')],
    ]));

    $('perfCards').replaceChildren(...cards);
    $('perfFoot').textContent = `Window ${Math.round(d.window_sec)} s · brain up ${fmtUptime(d.uptime_sec)} · same numbers every 30 s in the brain log ("diag ...") · docs/DIAGNOSTICS.md`;
}

// ---- Manual controls ----------------------------------------------------------------
// Presence: the badge flips at once ("requested"); the next PresenceStatus (about 1 s)
// is the authority, and a failure puts the last real value back.
let lastPresence = null;
let presenceRequested = null;

function renderPresenceRequested(detected) {
    const badge = $('presenceBadge');
    if (!badge) return;
    badge.textContent = (detected ? 'PRESENT' : 'NOBODY') + ' (requested)';
    badge.className = 'presence-badge pending ' + (detected ? 'present' : 'absent');
    const token = {};
    presenceRequested = token;
    setTimeout(() => {            // no PresenceStatus came: show what we last knew
        if (presenceRequested === token) restorePresence();
    }, 4000);
}

function restorePresence() {
    presenceRequested = null;
    if (lastPresence) { showPresence(lastPresence); return; }
    const badge = $('presenceBadge');
    badge.textContent = '--';
    badge.className = 'presence-badge';
}

function groupOf(btn) {
    return btn ? Array.from(btn.closest('.button-group').querySelectorAll('button')).filter((b) => b !== btn) : [];
}

function triggerPresence(detected, btn) {
    return runAction(btn, () => api('POST', '/api/arena/presence', { detected }), {
        label: 'Presence change failed', key: 'presence',
        lock: groupOf(btn),
        optimistic: () => renderPresenceRequested(detected),
        revert: restorePresence,
    });
}

function suspend(btn) {
    return runAction(btn, () => api('POST', '/api/arena/suspend'), {
        label: 'Switch off failed', key: 'suspend',
        lock: groupOf(btn),
        optimistic: () => requestState('off'),
        revert: () => { clearRequested(); refreshState(); },
        success: () => refreshState(),
    });
}

function simulateShout(btn) {
    return runAction(btn, () => api('POST', '/api/arena/shout', { intensity: 0.5 }), {
        label: 'Simulated shout failed', key: 'simulate', okMsg: 'Shout sent',
    });
}

function simulatePunch(btn) {
    return runAction(btn, () => api('POST', '/api/arena/punch', { power: 50.0 }), {
        label: 'Simulated punch failed', key: 'simulate', okMsg: 'Punch sent',
    });
}

function resetStats(btn) {
    if (!confirm('Are you sure you want to reset statistics?')) return Promise.resolve();
    return runAction(btn, () => api('POST', '/api/arena/reset_stats'), {
        label: 'Reset stats failed', key: 'reset-stats', okMsg: 'Statistics reset',
        success: () => refreshState(),
    });
}

function forceState(btn) {
    const sel = $('stateSelect');
    const state = sel.value;
    return runAction(btn, () => api('POST', '/api/arena/state', { state }), {
        label: 'Failed to change state', key: 'force-state',
        lock: [sel],
        optimistic: () => requestState(state),
        revert: () => { clearRequested(); refreshState(); },
        success: () => refreshState(),
    });
}

// Config Management
async function loadConfig() {
    try {
        currentTunables = await api('GET', '/api/arena/config');
        populateConfigForm(currentTunables);
        dismissToast('config-load');
    } catch (error) {
        console.error('Failed to load config:', error);
        toast(`Could not load the configuration: ${error.message}`, { key: 'config-load' });
    }
}

function populateConfigForm(tunables) {
    $('confPunchThreshold').value = tunables.punch_threshold;
    $('confPunchAlpha').value = tunables.punch_alpha;
}

// Punch keys only: the shout detector keys are owned by the Shout tuning sliders (card 915), and
// /api/arena/config leaves keys it does not get alone.
function saveConfig(ev) {
    const tunables = {
        punch_threshold: parseFloat($('confPunchThreshold').value),
        punch_alpha: parseFloat($('confPunchAlpha').value),
    };

    return runAction(btnOf(ev), () => api('POST', '/api/arena/config', tunables), {
        label: 'Failed to save configuration', key: 'config-save',
        success: () => { currentTunables = { ...currentTunables, ...tunables }; },
        okMsg: 'Configuration saved',
    });
}

function recordClip(ev) {
    showMsg('clipError', '');
    showMsg('clipOk', '');
    const body = { reason: $('clipReason').value.trim() || 'manual' };
    body.raw = $('clipRaw').checked;
    const secs = $('clipSeconds').value;
    if (secs !== '') body.seconds = parseFloat(secs);
    return runAction(btnOf(ev) || $('clipBtn'), () => api('POST', '/api/audio/clip', body), {
        label: 'Clip failed', key: 'clip', inline: 'clipError',
        success: (d) => showMsg('clipOk', 'Saved: ' + d.path + (d.raw_path ? ' (+ raw)' : '')),
    });
}

// ---- Record session (long recording) ----
let recTimer = null;
let recActive = false;

function fmtBytes(n) {
    if (n < 1024) return n + ' B';
    if (n < 1048576) return (n / 1024).toFixed(1) + ' KiB';
    if (n < 1073741824) return (n / 1048576).toFixed(1) + ' MiB';
    return (n / 1073741824).toFixed(2) + ' GiB';
}

function fmtElapsed(sec) {
    sec = Math.floor(sec);
    const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
    const mm = (h ? String(m).padStart(2, '0') : m) + ':' + String(s).padStart(2, '0');
    return h ? h + ':' + mm : mm;
}

function renderRecordStatus(st) {
    recActive = st.active;
    document.getElementById('recState').textContent = st.active ? 'Recording' : (st.stop_reason || 'Idle');
    document.getElementById('recElapsed').textContent = fmtElapsed(st.elapsed_sec || 0);
    document.getElementById('recBytes').textContent = fmtBytes(st.bytes || 0);
    document.getElementById('recDropped').textContent = st.dropped_frames || 0;
    document.getElementById('recDir').textContent = st.session_dir ? 'Folder: ' + st.session_dir : '';
    const btn = document.getElementById('recBtn');
    btn.textContent = st.active ? 'Stop Recording' : 'Start Recording';
    btn.classList.toggle('btn-danger', st.active);
    btn.classList.toggle('btn-primary', !st.active);
    document.getElementById('recLabel').disabled = st.active;
    showMsg('recError', st.error ? 'Recording ended: ' + st.error : '');
}


async function pollRecordStatus() {
    try {
        renderRecordStatus(await api('GET', '/api/audio/record/status'));
    } catch (e) {
        showMsg('recError', 'Status failed: ' + e.message);
    }
}

function startRecordPolling() {
    stopRecordPolling();
    pollRecordStatus();
    recTimer = setInterval(pollRecordStatus, 1000);
}

function stopRecordPolling() {
    if (recTimer) { clearInterval(recTimer); recTimer = null; }
}

function toggleRecording(ev) {
    showMsg('recError', '');
    const url = recActive ? '/api/audio/record/stop' : '/api/audio/record/start';
    const body = recActive ? {} : { label: $('recLabel').value.trim() || 'session' };
    return runAction(btnOf(ev) || $('recBtn'), () => api('POST', url, body), {
        label: 'Recording failed', key: 'record', inline: 'recError',
        success: renderRecordStatus,
    });
}

// Connect to logs SSE stream
function connectLogStream() {
    openStream('logs', '/api/logs', (es, proven) => {
        es.onmessage = (event) => { proven(); addLogLine(event.data); };
    });
}

function addLogLine(text) {
    const logViewer = document.getElementById('logViewer');
    if (!logViewer) return;

    // Detect level to style appropriately
    let levelClass = 'info';
    let lowerText = text.toLowerCase();
    if (lowerText.includes('warn') || lowerText.includes('⚠️')) {
        levelClass = 'warn';
    } else if (lowerText.includes('error') || lowerText.includes('fail') || lowerText.includes('🔥') || lowerText.includes('panic')) {
        levelClass = 'error';
    } else if (lowerText.includes('debug') || lowerText.includes('trace')) {
        levelClass = 'debug';
    } else if (lowerText.includes('info')) {
        levelClass = 'info';
    }

    const logEntry = document.createElement('div');
    logEntry.className = `log-entry ${levelClass}`;
    logEntry.textContent = text.trim();

    // Store level for filtering
    logEntry.dataset.level = levelClass;

    // Apply filtering if necessary
    const currentFilter = document.getElementById('logLevelSelect').value;
    if (currentFilter !== 'all' && levelClass !== currentFilter) {
        logEntry.style.display = 'none';
    }

    // Append to viewer
    logViewer.appendChild(logEntry);

    // Enforce ring buffer (MAX_LOG_LINES)
    while (logViewer.childNodes.length > MAX_LOG_LINES) {
        logViewer.removeChild(logViewer.firstChild);
    }

    // Auto-scroll
    const autoScroll = document.getElementById('autoScrollCheck').checked;
    if (autoScroll) {
        logViewer.scrollTop = logViewer.scrollHeight;
    }
}

function filterLogs() {
    const currentFilter = document.getElementById('logLevelSelect').value;
    const logViewer = document.getElementById('logViewer');
    if (!logViewer) return;

    const entries = logViewer.getElementsByClassName('log-entry');
    for (let entry of entries) {
        if (currentFilter === 'all' || entry.dataset.level === currentFilter) {
            entry.style.display = 'block';
        } else {
            entry.style.display = 'none';
        }
    }
    
    // Auto-scroll after filter change if enabled
    const autoScroll = document.getElementById('autoScrollCheck').checked;
    if (autoScroll) {
        logViewer.scrollTop = logViewer.scrollHeight;
    }
}

function clearLogs() {
    const logViewer = document.getElementById('logViewer');
    if (logViewer) {
        logViewer.innerHTML = '';
    }
}


// ---- Schedule ----
const SCHEDULE_DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

function showMsg(id, text) {
    const el = document.getElementById(id);
    if (el) el.textContent = text || '';
}

function addScheduleWindow(w) {
    if (!w || w instanceof Event) w = { days: [], start: '09:00', end: '17:00' };
    const days = (w.days || []).map(d => d.slice(0, 3).toLowerCase());
    const div = document.createElement('div');
    div.className = 'config-group schedule-window';
    const dayBoxes = SCHEDULE_DAYS.map(d =>
        `<label class="inline-check"><input type="checkbox" class="sw-day" value="${d}"${days.includes(d.toLowerCase()) ? ' checked' : ''}> ${d}</label>`
    ).join('');
    div.innerHTML = `
        <div class="sw-days">${dayBoxes}</div>
        <div class="sw-times">
            <input type="time" class="form-input sw-start" required>
            <span>to</span>
            <input type="time" class="form-input sw-end" required>
        </div>
        <label class="inline-check"><input type="checkbox" class="sw-enabled"> Enabled</label>
        <div class="hint">No days selected = every day. End before start = overnight.</div>
        <button type="button" class="btn btn-small btn-danger">Remove</button>`;
    div.querySelector('.sw-start').value = w.start;
    div.querySelector('.sw-end').value = w.end;
    div.querySelector('.sw-enabled').checked = w.enabled !== false;
    div.querySelector('button').onclick = () => div.remove();
    document.getElementById('scheduleWindows').appendChild(div);
}

function renderSchedule(status) {
    const cfg = status.config;
    document.getElementById('schedEnabled').checked = !!cfg.enabled;
    document.getElementById('scheduleWindows').innerHTML = '';
    (cfg.windows || []).forEach(addScheduleWindow);
    const el = document.getElementById('scheduleStatus');
    el.textContent = status.active ? 'Game is ACTIVE now' : 'Game is OFF (outside schedule)';
    el.className = 'schedule-status ' + (status.active ? 'on' : 'off');
}

async function loadSchedule() {
    showMsg('scheduleError', '');
    try {
        renderSchedule(await api('GET', '/api/schedule'));
    } catch (e) {
        showMsg('scheduleError', 'Failed to load schedule: ' + e.message);
    }
}

function saveSchedule(ev) {
    const windows = Array.from(document.querySelectorAll('#scheduleWindows .schedule-window')).map(div => ({
        days: Array.from(div.querySelectorAll('.sw-day:checked')).map(c => c.value),
        start: div.querySelector('.sw-start').value,
        end: div.querySelector('.sw-end').value,
        enabled: div.querySelector('.sw-enabled').checked
    }));
    const body = { enabled: $('schedEnabled').checked, windows };
    showMsg('scheduleError', '');
    return runAction(btnOf(ev), () => api('POST', '/api/schedule', body), {
        label: 'Failed to save schedule', key: 'schedule', inline: 'scheduleError',
        success: renderSchedule, okMsg: 'Schedule saved',
    });
}

// ---- WLED effects ----
async function loadWledLists() {
    showMsg('effectError', '');
    const errors = [];
    for (const [path, listId] of [['effects', 'fxEffectList'], ['palettes', 'fxPaletteList']]) {
        const list = $(listId);
        try {
            const data = await api('GET', '/api/wled/' + path);
            list.innerHTML = '';
            data.names.forEach(n => {
                const o = document.createElement('option');
                o.value = n;
                list.appendChild(o);
            });
        } catch (e) {
            errors.push(`Failed to load ${path}: ${e.message}`);
        }
    }
    showMsg('effectError', errors.join('; '));
}

function toggleEffectColors() {
    const on = document.getElementById('fxUseColors').checked;
    for (let i = 0; i < 3; i++) document.getElementById('fxColor' + i).disabled = !on;
}

function applyEffect(ev) {
    const num = id => parseInt($(id).value, 10);
    const effect = {
        effect: $('fxEffect').value.trim(),
        speed: num('fxSpeed'),
        intensity: num('fxIntensity'),
        brightness: num('fxBrightness')
    };
    const palette = $('fxPalette').value.trim();
    if (palette) effect.palette = palette;
    const tr = $('fxTransition').value;
    if (tr !== '') effect.transition = parseInt(tr, 10);
    if ($('fxUseColors').checked) {
        effect.colors = [0, 1, 2].map(i => {
            const v = $('fxColor' + i).value;
            return [1, 3, 5].map(p => parseInt(v.slice(p, p + 2), 16));
        });
    }
    showMsg('effectError', '');
    showMsg('effectOk', '');
    return runAction(btnOf(ev), () => api('POST', '/api/wled/effect', effect), {
        label: 'Failed to apply effect', key: 'effect', inline: 'effectError',
        success: (r) => showMsg('effectOk', `Applied to ${r.controllers_updated} controller(s)`),
    });
}

document.addEventListener('DOMContentLoaded', () => {
    ['Speed', 'Intensity', 'Brightness'].forEach(n => {
        const input = document.getElementById('fx' + n);
        if (input) input.addEventListener('input', () => {
            document.getElementById('fx' + n + 'Val').textContent = input.value;
        });
    });
});


// ---- Live tuning (audio.* and arena.* keys): one implementation, two endpoints ---------
// Each slider/number/checkbox edit is applied locally at once (optimistic), sent in a debounced
// partial update (~100 ms) and marked pending until the answer. A rejected edit is reverted to
// the last value the server confirmed and the row is marked failed. Sends are serialised and
// numbered, so an older answer never resets inputs changed since; Save waits for them and fails
// if the last change was rejected.
class Tuner {
    constructor(c) {
        this.c = c;
        this.s = c.state;
        this.pending = {};        // edits not yet sent
        this.inflight = {};       // key -> sends queued or running for it
        this.timer = null;
        this.seq = 0;             // numbers every flush; only the latest may rebuild the inputs
        this.confirmedSeq = 0;
        this.confirmed = null;    // values the server last confirmed
        this.tail = null;         // promise of the last queued send
        this.locked = false;      // Save / Reset in flight: inputs disabled so no edit can race them
    }

    // Disable every input of this tuner while Save/Reset runs (an edit sent meanwhile would be
    // overtaken by their response); returns the unlock function.
    lock() {
        const root = this.root();
        this.locked = true;
        root.classList.add('tuner-locked');
        const inputs = [...root.querySelectorAll('input')];
        inputs.forEach(i => { i.disabled = true; });
        return () => {
            this.locked = false;
            root.classList.remove('tuner-locked');
            // adopt() may have rebuilt the rows: enable whatever is there now
            root.querySelectorAll('input').forEach(i => { i.disabled = false; });
        };
    }

    root() { return $(this.c.rootId); }

    async load() {
        try {
            const data = await api('GET', this.c.base);
            this.accept(data);
            this.adopt(data, true);
        } catch (e) {
            showMsg(this.c.errId, `Could not load ${this.c.name}: ${e.message}`);
        }
    }

    accept(data) { this.confirmed = { ...data.values }; }

    // Take a server state. `rebuild` re-creates the rows; otherwise only values are refreshed.
    adopt(data, rebuild) {
        const s = this.s;
        s.params = data.params;
        s.values = data.values;
        if (data.defaults) s.defaults = data.defaults;
        s.builtin = data.builtin || {};
        s.modified = data.modified;
        s.readouts = data.readouts || {};
        const root = this.root();
        if (rebuild || !root.querySelector('.tune-row')) this.build(root);
        this.sync([]);
        if (this.c.onChange) this.c.onChange();
    }

    build(root) {
        root.innerHTML = '';
        for (const [gid, title] of this.c.groups) {
            const ps = this.s.params.filter(p => p.group === gid);
            if (!ps.length) continue;
            const box = document.createElement('div');
            box.className = 'config-group';
            const h = document.createElement('h3');
            h.textContent = title;
            box.appendChild(h);
            for (const p of ps) box.appendChild(this.row(p));
            // a derived figure for the whole group (e.g. "about 13 s of shouting to fill"), from the server's readouts
            const ro = document.createElement('div');
            ro.className = 'tune-readout';
            ro.dataset.group = gid;
            ro.setAttribute('aria-live', 'polite');
            box.appendChild(ro);
            root.appendChild(box);
        }
    }

    row(p) {
        const [rid, nid] = this.c.ids;
        const row = document.createElement('div');
        row.className = 'tune-row';
        row.dataset.key = p.key;
        const unit = p.unit ? ` <span class="tune-unit">${esc(p.unit)}</span>` : '';
        if (p.kind === 'bool') {
            row.innerHTML = `<label class="inline-check"><input type="checkbox"> <b>${esc(p.label)}</b></label>
                <button type="button" class="tune-default" hidden></button>
                <div class="tune-help">${esc(p.help)}</div><div class="tune-state" aria-live="polite"></div>`;
            const box = row.querySelector('input');
            box.addEventListener('change', e => this.set(p.key, e.target.checked));
            row.querySelector('.tune-default').addEventListener('click', () => {
                const d = this.builtinOf(p.key);
                if (d === undefined || this.locked) return;
                box.checked = !!d; this.set(p.key, !!d);
            });
            return row;
        }
        const lim = `min="${esc(p.min)}" max="${esc(p.max)}" step="${esc(p.step)}"`;
        row.innerHTML = `<div class="tune-head"><label for="${rid}${esc(p.key)}">${esc(p.label)}${unit}</label>
            <input type="number" class="form-input tune-num" id="${nid}${esc(p.key)}" ${lim} inputmode="decimal"></div>
            <input type="range" id="${rid}${esc(p.key)}" ${lim} list="${rid}dl_${esc(p.key)}">
            <datalist id="${rid}dl_${esc(p.key)}"><option></option></datalist>
            <button type="button" class="tune-default" hidden></button>
            <div class="tune-help">${esc(p.help)}</div><div class="tune-state" aria-live="polite"></div>`;
        const range = row.querySelector('input[type=range]');
        const num = row.querySelector('input[type=number]');
        // the built-in default: a tick on the slider and a button that sets it
        row.querySelector('.tune-default').addEventListener('click', () => {
            const d = this.builtinOf(p.key);
            if (d === undefined || this.locked) return;
            range.value = d; num.value = d; this.set(p.key, d);
        });
        range.addEventListener('input', () => { num.value = range.value; this.set(p.key, parseFloat(range.value)); });
        num.addEventListener('change', () => {
            const v = parseFloat(num.value);
            if (!isNaN(v)) { range.value = v; this.set(p.key, v); }
        });
        return row;
    }

    rowOf(key) { return this.root().querySelector(`.tune-row[data-key="${key}"]`); }

    // Built-in default of `key` (number or boolean), or undefined when the server sends none.
    builtinOf(key) { return (this.s.builtin || {})[key]; }

    // The "default X" hint of a row: hidden without a built-in default, marked when the value is it.
    paintDefault(p, row, v) {
        const btn = row.querySelector('.tune-default');
        if (!btn) return;
        const d = this.builtinOf(p.key);
        btn.hidden = d === undefined;
        if (d === undefined) return;
        const at = p.kind === 'bool' ? !!v === !!d : Number(v) === Number(d);
        const shown = p.kind === 'bool' ? (d ? 'on' : 'off') : `${d}${p.unit ? ' ' + p.unit : ''}`;
        btn.textContent = at ? `default: ${shown}` : `use default: ${shown}`;
        btn.classList.toggle('at-default', at);
        btn.disabled = at; // clicks while Save/Reset runs are ignored (set() checks the lock)
        btn.title = at ? 'The built-in default' : `Set to the built-in default (${shown})`;
        const opt = row.querySelector('datalist option');
        if (opt) opt.value = String(d);
    }

    // Refresh the inputs from this.s.values; `force` keys are written even if focused (revert).
    sync(force) {
        for (const p of this.s.params) {
            const row = this.rowOf(p.key);
            if (!row) continue;
            row.classList.toggle('modified', this.s.modified.includes(p.key));
            const v = this.s.values[p.key];
            this.paintDefault(p, row, v);
            if (p.kind === 'bool') { row.querySelector('input').checked = !!v; continue; }
            const range = row.querySelector('input[type=range]');
            const num = row.querySelector('input[type=number]');
            const f = force.includes(p.key);
            // Do not fight the user while they drag or type.
            if (f || document.activeElement !== range) range.value = v;
            if (f || document.activeElement !== num) num.value = v;
        }
        for (const ro of this.root().querySelectorAll('.tune-readout')) {
            const r = (this.s.readouts || {})[ro.dataset.group];
            ro.textContent = r ? r.text : '';
            ro.hidden = !r;
        }
        $(this.c.dirtyId).hidden = this.s.modified.length === 0;
    }

    mark(keys) {
        for (const k of keys) {
            const row = this.rowOf(k);
            if (!row) continue;
            const busy = this.pending[k] !== undefined || this.inflight[k] > 0;
            row.classList.toggle('pending', busy);
            if (busy) row.setAttribute('aria-busy', 'true'); else row.removeAttribute('aria-busy');
        }
    }

    fail(k, on, text) {
        const row = this.rowOf(k);
        if (!row) return;
        row.classList.toggle('failed', on);
        const st = row.querySelector('.tune-state');
        if (st) st.textContent = on ? text : '';
    }

    set(key, value) {
        if (this.locked) return;
        this.s.values[key] = value;
        this.pending[key] = value;
        this.fail(key, false);
        this.mark([key]);
        if (this.c.onChange) this.c.onChange();
        clearTimeout(this.timer);
        this.timer = setTimeout(() => this.flush().catch(() => {}), 100);
    }

    // Moves the pending edits into a numbered, queued send. Resolves when the last queued send
    // is done (rejects if it failed); nothing queued resolves at once.
    flush() {
        clearTimeout(this.timer);
        const body = this.pending;
        this.pending = {};
        const keys = Object.keys(body);
        if (keys.length) {
            const seq = ++this.seq;
            keys.forEach(k => { this.inflight[k] = (this.inflight[k] || 0) + 1; });
            this.mark(keys);
            const prev = this.tail || Promise.resolve();
            const p = prev.catch(() => {}).then(() => this.send(body, keys, seq));
            this.tail = p;
            const clear = () => { if (this.tail === p) this.tail = null; };
            p.then(clear, clear);
        }
        return this.tail || Promise.resolve();
    }

    async send(body, keys, seq) {
        showMsg(this.c.errId, '');
        try {
            const data = await api('POST', this.c.base, body);
            if (seq > this.confirmedSeq) { this.confirmedSeq = seq; this.confirmed = { ...data.values }; }
            keys.forEach(k => this.fail(k, false));
            dismissToast('tune-' + this.c.base);
            // Only the newest answer rebuilds the inputs, and never over edits made since.
            if (seq === this.seq && !Object.keys(this.pending).length) this.adopt(data, false);
        } catch (e) {
            const reverted = [];
            for (const k of keys) {
                if (this.pending[k] !== undefined || this.inflight[k] > 1) continue; // edited again since
                if (this.confirmed && k in this.confirmed) this.s.values[k] = this.confirmed[k];
                this.fail(k, true, `rejected: ${e.message}`);
                reverted.push(k);
            }
            this.sync(reverted);
            if (this.c.onChange) this.c.onChange();
            showMsg(this.c.errId, e.message);
            toast(`${this.c.name}: ${e.message}`, { key: 'tune-' + this.c.base });
            throw e;
        } finally {
            keys.forEach(k => { this.inflight[k]--; });
            this.mark(keys);
        }
    }

    reset(btn) {
        return runAction(btn, async () => {
            showMsg(this.c.errId, '');
            showMsg(this.c.okId, '');
            const unlock = this.lock();
            try {
                clearTimeout(this.timer);
                const dropped = Object.keys(this.pending);
                this.pending = {};
                this.mark(dropped);           // dropped edits are no longer "sending"
                if (this.tail) await this.tail.catch(() => {});
                const data = await api('POST', this.c.base + '/reset', {});
                this.seq++; this.confirmedSeq = this.seq;
                this.accept(data);
                this.adopt(data, false);
                this.s.params.forEach(p => this.fail(p.key, false));
                showMsg(this.c.okId, this.c.resetOk);
            } finally { unlock(); }
        }, { label: `${this.c.name}: reset failed`, key: 'tune-' + this.c.base, inline: this.c.errId });
    }

    save(btn) {
        return runAction(btn, async () => {
            showMsg(this.c.errId, '');
            showMsg(this.c.okId, '');
            const unlock = this.lock();
            try {
                await this.flush();      // rejects if the last change was refused: never "Saved" then
                const data = await api('POST', this.c.base + '/save', {});
                this.seq++; this.confirmedSeq = this.seq;
                this.accept(data);
                this.adopt(data, false);
            } finally { unlock(); }
            showMsg(this.c.okId, 'Saved to the configuration database (undo: config history / config restore on the brain).');
        }, { label: `${this.c.name}: save failed`, key: 'tune-' + this.c.base, inline: this.c.errId });
    }
}

// ---- Shout tuning (live audio.* keys; descriptors come from GET /api/audio/tuning) ----
const tuningState = { params: [], values: {}, defaults: {}, modified: [], bandDb: null, count: 0, lastAt: null, dbAxisMax: 100 };
let tuningFlashTimer = null;

const audioTuner = new Tuner({
    name: 'Shout tuning', base: '/api/audio/tuning', state: tuningState, ids: ['tr_', 'tn_'],
    rootId: 'tuneGroups', dirtyId: 'tuneDirty', errId: 'tuneError', okId: 'tuneOk',
    groups: [['meter', 'LED meter'], ['detector', 'Shout detector (energy)'], ['adaptive', 'Adaptive sensitivity']],
    resetOk: 'Reset to config defaults.',
    onChange: () => tuningDrawMarks(),
});

// The live bar marks show the lo/hi of the pair the meter uses right now: FIGHT keeps
// shout_meter_lo/hi_db, SHOUT has its own pair, other states have no meter (the SHOUT pair is
// shown dimmed so it can still be tuned; the live bar stays idle until a player is in SHOUT).
function tuningDrawMarks() {
    const v = tuningState.values;
    if (v.shout_meter_lo_db === undefined) return;
    const fight = currentState === 'fight';
    const lo = fight ? v.shout_meter_lo_db : v.shout_meter_shout_lo_db;
    const hi = fight ? v.shout_meter_hi_db : v.shout_meter_shout_hi_db;
    const active = fight || currentState === 'shout';
    const max = tuningState.dbAxisMax;
    const pct = db => Math.max(0, Math.min(100, db / max * 100)) + '%';
    document.getElementById('tuneLoMark').style.left = pct(lo);
    document.getElementById('tuneHiMark').style.left = pct(hi);
    document.getElementById('tuneAxis').style.opacity = active ? '' : '0.5';
    const label = document.getElementById('tuneActiveMode');
    if (label) {
        label.textContent = fight ? 'FIGHT meter range'
            : currentState === 'shout' ? 'SHOUT meter range'
            : `no meter in ${String(currentState).toUpperCase()} (showing SHOUT range)`;
    }
}

function tuningOnShoutLevel(d) {
    const max = tuningState.dbAxisMax;
    const db = d.db_above_floor;
    document.getElementById('tuneDbFill').style.width = Math.max(0, Math.min(100, db / max * 100)) + '%';
    document.getElementById('tuneLevelFill').style.width = Math.round(d.level * 100) + '%';
    document.getElementById('tuneDb').textContent = db.toFixed(1) + ' dB';
    document.getElementById('tuneLevel').textContent = Math.round(d.level * 100) + ' %';
    if (tuningState.bandDb !== null) {
        document.getElementById('tuneFloor').textContent = (tuningState.bandDb - db).toFixed(1) + ' dB';
    }
    // Adaptive-sensitivity fields: shown only when the brain sends them.
    for (const [field, box, out] of [['ambient_db', 'tuneAmbientBox', 'tuneAmbient'], ['adaptive_offset_db', 'tuneAdaptBox', 'tuneAdapt']]) {
        const has = typeof d[field] === 'number';
        document.getElementById(box).hidden = !has;
        if (has) document.getElementById(out).textContent = d[field].toFixed(1) + ' dB';
    }
}

// Published ~1 Hz while audio flows (ShoutLevel only exists while the meter is active).
function tuningOnAdaptive(d) {
    for (const [field, box, out] of [['ambient_db', 'tuneAmbientBox', 'tuneAmbient'], ['adaptive_offset_db', 'tuneAdaptBox', 'tuneAdapt']]) {
        const has = typeof d[field] === 'number';
        document.getElementById(box).hidden = !has;
        if (has) document.getElementById(out).textContent = d[field].toFixed(1) + ' dB';
    }
}

function tuningOnShout() {
    tuningState.count++;
    tuningState.lastAt = Date.now();
    document.getElementById('tuneCount').textContent = tuningState.count;
    const flash = document.getElementById('tuneFlash');
    flash.classList.add('on');
    clearTimeout(tuningFlashTimer);
    tuningFlashTimer = setTimeout(() => flash.classList.remove('on'), 700);
}

setInterval(() => {
    const el = document.getElementById('tuneLast');
    if (!el || tuningState.lastAt === null) return;
    const s = Math.round((Date.now() - tuningState.lastAt) / 1000);
    el.textContent = s < 1 ? 'just now' : s + ' s ago';
}, 500);


// ---- Game scoring & timing tuning (arena.* keys; descriptors come from GET /api/arena/tuning) ----
const arenaTune = { params: [], values: {}, modified: [] };
const presenceTune = { params: [], values: {}, modified: [] };

const arenaTuner = new Tuner({
    name: 'Game tuning', base: '/api/arena/tuning', state: arenaTune, ids: ['ar_', 'an_'],
    rootId: 'arenaTuneGroups', dirtyId: 'arenaTuneDirty', errId: 'arenaTuneError', okId: 'arenaTuneOk',
    // SHOUT / FIGHT difficulty first, each with the server's live readout (scoring::difficulty_readouts) under it
    groups: [['shout_difficulty', 'SHOUT difficulty'], ['fight_difficulty', 'FIGHT difficulty'], ['shout', 'Shout loudness'],
        ['punch', 'Punch tiers and timing bonus'], ['timing', 'Fight and cooldown']],
    resetOk: 'Reset to the saved values.',
});

// Presence detection (STANDBY <-> SHOUT): the fusion of radar, punches and voice (services/presence_tuning.rs).
const presenceTuner = new Tuner({
    name: 'Presence tuning', base: '/api/presence/tuning', state: presenceTune, ids: ['pr_', 'pn_'],
    rootId: 'presenceTuneGroups', dirtyId: 'presenceTuneDirty', errId: 'presenceTuneError', okId: 'presenceTuneOk',
    groups: [['fusion', 'Enter and leave'], ['sensors', 'Radar and punches'], ['mic', 'Voice']],
    resetOk: 'Reset to the saved values.',
});

// "No sensor" switch and the sensor the fusion uses. The checkbox follows the server
// (PresenceStatus.sensor) unless a change is in flight.
const SENSOR_TEXT = {
    radar: 'radar + punches (voice ignored while the radar reports)',
    no_sensor_auto: 'station or its radar not answering: voice and punches only, 30 s to leave',
    no_sensor_switch: 'radar ignored: voice and punches only, 30 s to leave',
};
function showSensorMode(mode) {
    const box = document.getElementById('noSensorSwitch');
    if (!box || !mode) return;
    if (box.getAttribute('aria-busy') !== 'true') box.checked = mode === 'no_sensor_switch';
    document.getElementById('presenceSensorMode').textContent = SENSOR_TEXT[mode] || mode;
}

function setNoSensor(on, box) {
    return runAction(box, () => api('POST', '/api/presence/sensor', { no_sensor: on }), {
        label: 'No sensor switch failed', key: 'no-sensor',
        revert: () => { box.checked = !on; },
    });
}

// Presence panel: the fused state, the evidence score against the enter threshold, the time left
// before it times out, and when each source (mic, radar, punch) last gave evidence.
function showPresence(p) {
    const badge = document.getElementById('presenceBadge');
    if (!badge) { return; }
    lastPresence = p;
    presenceRequested = null;
    badge.textContent = p.present ? 'PRESENT' : 'NOBODY';
    badge.className = 'presence-badge ' + (p.present ? 'present' : 'absent');
    const max = Math.max(p.max_score, 0.001);
    document.getElementById('presenceFill').style.width = Math.min(100, (p.score / max) * 100) + '%';
    document.getElementById('presenceMark').style.left = Math.min(100, (p.enter_threshold / max) * 100) + '%';
    const leave = p.leave_in_sec == null ? '' : ` · leaves in ${Math.ceil(p.leave_in_sec)} s without new evidence`;
    document.getElementById('presenceNumbers').textContent =
        `${p.score.toFixed(1)} / ${p.enter_threshold.toFixed(1)} to enter${leave}`;
    showSensorMode(p.sensor);
    const box = document.getElementById('presenceSources');
    box.textContent = '';
    if (!p.sources.length) {
        box.textContent = 'no source has reported yet';
        return;
    }
    for (const s of p.sources) {
        const chip = document.createElement('span');
        const fresh = s.age_sec < 3;
        chip.className = 'presence-chip' + (fresh ? ' fresh' : '');
        chip.textContent = `${s.source}: ${fresh ? 'now' : Math.round(s.age_sec) + ' s ago'}`;
        box.appendChild(chip);
    }
}
