/* ============================================================
   CONFIG — Replace with your actual values
   ============================================================ */
const CONFIG = {
  keyauth: {
    name:    "iP1OqKpJdJ",     // KeyAuth application name
    ownerId: "9fa2b452a4b6b9a6fd973d908506bf7f94da117de3e1c8be2573f6df949c9a39",     // KeyAuth owner ID
    version: "1.0"
  },
  // WebSocket endpoint. null = auto-detect current host
  wsEndpoint: null,
  tempRange:  { min: 20, max: 45 },  // gauge scale for temperature
  humRange:   { min: 0,  max: 100 }, // gauge scale for humidity
  reconnectDelay: 3000,
  maxReconnectAttempts: 10
};

/* ============================================================
   STATE
   ============================================================ */
const STATE = {
  sessionId: null,
  authKey: null,
  ws: null,
  wsConnected: false,
  reconnectAttempts: 0,
  reconnectTimer: null,
  currentData: {},
  targets: {},
  lastUpdate: null,
  manualOverrides: new Set()   // relays overridden manually
};

/* ============================================================
   UTILITIES
   ============================================================ */
const $ = (id) => document.getElementById(id);

function showToast(msg, type = 'success') {
  const toast = $('toast');
  const icon = type === 'error'
    ? '<i class="fas fa-circle-exclamation"></i>'
    : '<i class="fas fa-circle-check"></i>';
  toast.innerHTML = `${icon}<span>${msg}</span>`;
  toast.className = `toast show ${type}`;
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => toast.classList.remove('show'), 3000);
}

function setLoginLoading(loading) {
  const btn = $('login-btn');
  btn.disabled = loading;
  btn.innerHTML = loading
    ? '<i class="fas fa-spinner fa-spin"></i><span>Authenticating...</span>'
    : '<span>Authenticate</span><i class="fas fa-arrow-right"></i>';
}

function setConnectionStatus(status) {
  const el = $('connection-status');
  el.classList.remove('connected', 'disconnected');
  const text = el.querySelector('.status-text');

  if (status === 'connected') {
    el.classList.add('connected');
    text.textContent = 'Online';
  } else if (status === 'disconnected') {
    el.classList.add('disconnected');
    text.textContent = 'Offline';
  } else {
    text.textContent = 'Connecting';
  }
}

function setSaveLoading(loading) {
  const btn = $('save-settings-btn');
  btn.disabled = loading;
  btn.innerHTML = loading
    ? '<i class="fas fa-spinner fa-spin"></i><span>Saving...</span>'
    : '<i class="fas fa-check"></i><span>Save Changes</span>';
}

/* ============================================================
   KEYAUTH AUTHENTICATION
   ============================================================ */
async function keyauthInit() {
  const { name, ownerId, version } = CONFIG.keyauth;
  const url = `https://keyauth.win/api/1.3/?type=init&name=${encodeURIComponent(name)}&ownerid=${encodeURIComponent(ownerId)}&ver=${version}`;
  const res = await fetch(url);
  const data = await res.json();
  if (!data.sessionid) throw new Error('Failed to initialize session');
  return data.sessionid;
}

async function keyauthLicense(key, sessionId) {
  const { name, ownerId } = CONFIG.keyauth;
  const url = `https://keyauth.win/api/1.3/?type=license&key=${encodeURIComponent(key)}&sessionid=${sessionId}&name=${encodeURIComponent(name)}&ownerid=${encodeURIComponent(ownerId)}&hwid=WEB`;
  const res = await fetch(url);
  return await res.json();
}

/* ============================================================
   WEBSOCKET
   ============================================================ */
function getWsUrl() {
  if (CONFIG.wsEndpoint) return CONFIG.wsEndpoint;
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${location.host}/ws`;
}

function connectWebSocket() {
  if (STATE.ws && (STATE.ws.readyState === WebSocket.OPEN || STATE.ws.readyState === WebSocket.CONNECTING)) {
    return;
  }

  setConnectionStatus('connecting');
  const url = `${getWsUrl()}?role=dashboard&session=${encodeURIComponent(STATE.sessionId || '')}`;
  const ws = new WebSocket(url);

  ws.onopen = () => {
    STATE.ws = ws;
    STATE.wsConnected = true;
    STATE.reconnectAttempts = 0;
    setConnectionStatus('connected');
    // Request current state from server
    ws.send(JSON.stringify({ type: 'get_state' }));
  };

  ws.onmessage = (event) => {
    try {
      const msg = JSON.parse(event.data);
      handleServerMessage(msg);
    } catch (err) {
      console.warn('Invalid message from server:', event.data);
    }
  };

  ws.onclose = () => {
    STATE.wsConnected = false;
    setConnectionStatus('disconnected');
    scheduleReconnect();
  };

  ws.onerror = () => {
    setConnectionStatus('disconnected');
    ws.close();
  };

  STATE.ws = ws;
}

function scheduleReconnect() {
  if (STATE.reconnectTimer) return;
  if (STATE.reconnectAttempts >= CONFIG.maxReconnectAttempts) {
    showToast('Connection lost. Please refresh the page.', 'error');
    return;
  }
  STATE.reconnectAttempts++;
  STATE.reconnectTimer = setTimeout(() => {
    STATE.reconnectTimer = null;
    connectWebSocket();
  }, CONFIG.reconnectDelay);
}

function sendMessage(payload) {
  if (!STATE.wsConnected || !STATE.ws) {
    showToast('Not connected to server', 'error');
    return false;
  }
  STATE.ws.send(JSON.stringify(payload));
  return true;
}

/* ============================================================
   SERVER MESSAGES
   ============================================================ */
function handleServerMessage(msg) {
  switch (msg.type) {
    case 'sensor_data':
      STATE.currentData = { ...STATE.currentData, ...msg.data };
      renderLiveData();
      break;

    case 'settings':
    case 'settings_update':
      STATE.targets = { ...STATE.targets, ...msg.data };
      renderSettings(msg.data);
      renderLiveData();
      break;

    case 'relay_state':
      // { data: { heater1: 0|1, heater2: 0|1, ... } }  (0=ON, 1=OFF)
      STATE.currentData = { ...STATE.currentData, ...msg.data };
      renderRelays();
      break;

    case 'ack':
      // Command acknowledgement
      if (msg.message) showToast(msg.message);
      break;

    case 'error':
      showToast(msg.message || 'Server error', 'error');
      break;
  }
}

/* ============================================================
   UI RENDERING
   ============================================================ */
function calcPercent(value, range) {
  const pct = ((value - range.min) / (range.max - range.min)) * 100;
  return Math.min(100, Math.max(0, pct));
}

function setGauge(gaugeId, percent) {
  const circumference = 314.16;
  const offset = circumference * (1 - percent / 100);
  const el = $(gaugeId);
  if (el) el.style.strokeDashoffset = offset;
}

function flashValue(el) {
  el.classList.remove('flash');
  void el.offsetWidth;
  el.classList.add('flash');
}

function setStatusPill(id, value, min, max) {
  const el = $(id);
  el.classList.remove('ok', 'low', 'high');
  if (min == null || max == null || value == null) {
    el.textContent = '--';
    return;
  }
  if (value < min)        { el.textContent = 'Low';  el.classList.add('low');  }
  else if (value > max)   { el.textContent = 'High'; el.classList.add('high'); }
  else                    { el.textContent = 'OK';   el.classList.add('ok');   }
}

function renderLiveData() {
  const d = STATE.currentData;
  const t = STATE.targets;

  // Temperatures
  if (d.temp1 != null) {
    $('temp1').textContent = Number(d.temp1).toFixed(1);
    setGauge('gauge-temp1', calcPercent(d.temp1, CONFIG.tempRange));
    flashValue($('temp1'));
  }
  if (d.temp2 != null) {
    $('temp2').textContent = Number(d.temp2).toFixed(1);
    setGauge('gauge-temp2', calcPercent(d.temp2, CONFIG.tempRange));
    flashValue($('temp2'));
  }
  if (d.humidity != null) {
    $('humidity').textContent = Number(d.humidity).toFixed(1);
    setGauge('gauge-humidity', calcPercent(d.humidity, CONFIG.humRange));
    flashValue($('humidity'));
  }

  // Targets display
  $('target-temp1').textContent = t.minTemp1 != null && t.maxTemp1 != null
    ? `${t.minTemp1}–${t.maxTemp1}` : '--';
  $('target-temp2').textContent = t.minTemp2 != null && t.maxTemp2 != null
    ? `${t.minTemp2}–${t.maxTemp2}` : '--';
  $('target-hum').textContent = t.minHum != null && t.maxHum != null
    ? `${t.minHum}–${t.maxHum}` : '--';

  // Status pills
  setStatusPill('status-temp1', d.temp1, t.minTemp1, t.maxTemp1);
  setStatusPill('status-temp2', d.temp2, t.minTemp2, t.maxTemp2);
  setStatusPill('status-hum',  d.humidity, t.minHum, t.maxHum);

  // Runtime
  if (d.runtimeDays != null)  $('runtimeDays').value  = d.runtimeDays;
  if (d.runtimeHours != null) $('runtimeHours').value = d.runtimeHours;

  // Timestamp
  STATE.lastUpdate = new Date();
  $('last-updated').textContent = STATE.lastUpdate.toLocaleTimeString();

  // Relays
  renderRelays();
}

function renderRelays() {
  const d = STATE.currentData;
  const mapping = {
    heater1:       d.heater1,
    heater2:       d.heater2,
    humidityRelay: d.humidityRelay,
    trayRelay:     d.trayRelay
  };

  document.querySelectorAll('.relay-card').forEach(card => {
    const id = card.dataset.relay;
    const raw = mapping[id];
    if (raw == null) return;

    // ESP32 uses active-LOW: 0 = ON, 1 = OFF
    const isOn = raw === 0 || raw === false || raw === 'on';
    card.classList.toggle('on', isOn);
    card.querySelector('.relay-status').textContent = isOn ? 'ON' : 'OFF';
  });
}

function renderSettings(data) {
  const fields = [
    'minTemp1', 'maxTemp1', 'minTemp2', 'maxTemp2',
    'minHum', 'maxHum', 'trayIntervalMin', 'trayRunSec',
    'tempCal', 'humCal'
  ];
  fields.forEach(f => {
    const el = $(f);
    if (el && data[f] != null && document.activeElement !== el) {
      el.value = data[f];
    }
  });
}

/* ============================================================
   EVENT HANDLERS
   ============================================================ */
function setupLogin() {
  $('login-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const key = $('authKey').value.trim();
    const remember = $('rememberMe').checked;
    const errEl = $('login-error');

    if (!key) { errEl.textContent = 'Please enter your access key.'; return; }
    errEl.textContent = '';
    setLoginLoading(true);

    try {
      // 1. Init KeyAuth session
      const sessionId = await keyauthInit();
      STATE.sessionId = sessionId;

      // 2. Validate license
      const result = await keyauthLicense(key, sessionId);

      if (!result.success) {
        errEl.textContent = result.message || 'Invalid access key.';
        setLoginLoading(false);
        return;
      }

      // 3. Success
      STATE.authKey = key;
      if (remember) localStorage.setItem('incu_auth_key', key);
      else localStorage.removeItem('incu_auth_key');

      $('user-display').textContent = 'Operator';
      $('login-screen').classList.add('hidden');
      $('dashboard-screen').classList.remove('hidden');

      // 4. Connect to server
      connectWebSocket();

      showToast('Authenticated successfully');
    } catch (err) {
      console.error(err);
      errEl.textContent = 'Network error. Please try again.';
    } finally {
      setLoginLoading(false);
    }
  });
}

function setupLogout() {
  $('logout-btn').addEventListener('click', () => {
    if (STATE.ws) { STATE.ws.close(); STATE.ws = null; }
    if (STATE.reconnectTimer) { clearTimeout(STATE.reconnectTimer); STATE.reconnectTimer = null; }
    STATE.wsConnected = false;
    STATE.sessionId = null;
    STATE.authKey = null;

    $('dashboard-screen').classList.add('hidden');
    $('login-screen').classList.remove('hidden');
    $('login-form').reset();
    $('login-error').textContent = '';
    setConnectionStatus('connecting');
    showToast('Signed out safely');
  });
}

function setupRelayToggles() {
  document.querySelectorAll('.relay-card').forEach(card => {
    card.addEventListener('click', () => {
      const id = card.dataset.relay;
      const currentOn = card.classList.contains('on');
      const nextState = currentOn ? 'off' : 'on';

      const ok = sendMessage({
        type: 'command',
        action: 'relay',
        relay: id,
        state: nextState
      });

      if (ok) {
        // Optimistic UI update — real state will follow from server
        card.classList.toggle('on', nextState === 'on');
        card.querySelector('.relay-status').textContent = nextState.toUpperCase();
        showToast(`${id} → ${nextState.toUpperCase()}`);
      }
    });
  });
}

function setupSaveSettings() {
  $('save-settings-btn').addEventListener('click', () => {
    const data = {
      minTemp1:        parseFloat($('minTemp1').value),
      maxTemp1:        parseFloat($('maxTemp1').value),
      minTemp2:        parseFloat($('minTemp2').value),
      maxTemp2:        parseFloat($('maxTemp2').value),
      minHum:          parseFloat($('minHum').value),
      maxHum:          parseFloat($('maxHum').value),
      trayIntervalMin: parseInt($('trayIntervalMin').value, 10),
      trayRunSec:      parseInt($('trayRunSec').value, 10),
      tempCal:         parseFloat($('tempCal').value),
      humCal:          parseFloat($('humCal').value)
    };

    // Basic validation
    if (data.minTemp1 != null && data.maxTemp1 != null && data.minTemp1 >= data.maxTemp1) {
      showToast('Temp 1: Min must be less than Max', 'error'); return;
    }
    if (data.minTemp2 != null && data.maxTemp2 != null && data.minTemp2 >= data.maxTemp2) {
      showToast('Temp 2: Min must be less than Max', 'error'); return;
    }
    if (data.minHum != null && data.maxHum != null && data.minHum >= data.maxHum) {
      showToast('Humidity: Min must be less than Max', 'error'); return;
    }

    // Strip NaN/undefined
    Object.keys(data).forEach(k => {
      if (Number.isNaN(data[k])) delete data[k];
    });

    setSaveLoading(true);
    const ok = sendMessage({ type: 'command', action: 'update_settings', data });

    if (ok) {
      // Merge locally so UI reflects changes immediately
      STATE.targets = { ...STATE.targets, ...data };
      renderLiveData();
      showToast('Settings sent to ESP32');
    } else {
      showToast('Failed to send settings', 'error');
    }
    setSaveLoading(false);
  });
}

/* ============================================================
   INIT
   ============================================================ */
document.addEventListener('DOMContentLoaded', () => {
  // Prefill remembered key
  const saved = localStorage.getItem('incu_auth_key');
  if (saved) {
    $('authKey').value = saved;
    $('rememberMe').checked = true;
  }

  setupLogin();
  setupLogout();
  setupRelayToggles();
  setupSaveSettings();

  // Auto-login if key is remembered
  if (saved) {
    // Small delay so UI is ready
    setTimeout(() => $('login-form').requestSubmit(), 300);
  }
});

// Cleanup on unload
window.addEventListener('beforeunload', () => {
  if (STATE.ws) STATE.ws.close();
});
