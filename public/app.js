const wsProtocol = location.protocol === 'https:' ? 'wss' : 'ws';
let ws = null;
let devices = [];
let allCalls = [];
let sipUA = null;
let activeSipSession = null;
let ringingDeviceId = null;
let currentUser = JSON.parse(localStorage.getItem('crm_user') || 'null');

function switchTab(tab) {
  document.querySelectorAll('.tab').forEach((el, idx) => {
    el.classList.toggle('active', (tab === 'android' && idx === 0) || (tab === 'asterisk' && idx === 1));
  });
  document.getElementById('tab-android').classList.toggle('hidden', tab !== 'android');
  document.getElementById('tab-asterisk').classList.toggle('hidden', tab !== 'asterisk');
}

function openLoginModal() {
  document.getElementById('loginModal').classList.remove('hidden');
}

function quickLogin(u) {
  document.getElementById('loginUserId').value = u;
  submitLogin();
}

async function submitLogin() {
  const userId = document.getElementById('loginUserId').value.trim().toLowerCase();
  if (!userId) return alert('Enter a User ID.');
  const res = await fetch('/api/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ userId }),
  });
  const data = await res.json();
  if (!data.ok) return alert(data.message || 'Login failed');
  currentUser = data.user;
  localStorage.setItem('crm_user', JSON.stringify(currentUser));
  document.getElementById('loginModal').classList.add('hidden');
  updateUserBadge();
  if (ws) ws.close();
  connectWs();
  loadCalls();
}

function updateUserBadge() {
  const el = document.getElementById('userBadge');
  if (currentUser) {
    el.textContent = `User: ${currentUser.userId} (${currentUser.role})`;
    el.classList.add('ok');
  } else {
    el.textContent = 'User: Not logged in';
    el.classList.remove('ok');
  }
}

async function openQrModal() {
  if (!currentUser) return openLoginModal();
  const res = await fetch('/api/pairing/create', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ userId: currentUser.userId, displayName: currentUser.displayName }),
  });
  const data = await res.json();
  if (!data.ok) return alert('Failed to create pairing QR');

  const serverOrigin = location.hostname === '0.0.0.0' || location.hostname === 'localhost'
    ? `http://192.168.1.46:${location.port || 4000}`
    : location.origin;
  const qrPayload = JSON.stringify({
    serverUrl: serverOrigin,
    userId: data.userId,
    pairToken: data.pairToken,
  });

  document.getElementById('qrUserText').textContent = `Scan with CRM Calling Bridge to bind phone to "${currentUser.userId}"`;
  document.getElementById('qrCodeText').textContent = `Code: ${data.pairToken}`;
  document.getElementById('qrServerUrl').textContent = serverOrigin;
  QRCode.toCanvas(document.getElementById('qrCanvas'), qrPayload, { width: 220, margin: 1 });
  document.getElementById('qrModal').classList.remove('hidden');
}

function closeQrModal() {
  document.getElementById('qrModal').classList.add('hidden');
}

function connectWs() {
  if (!currentUser) return;
  const q = `role=crm&userId=${encodeURIComponent(currentUser.userId)}&userRole=${encodeURIComponent(currentUser.role)}`;
  ws = new WebSocket(`${wsProtocol}://${location.host}?${q}`);
  const statusEl = document.getElementById('wsStatus');

  ws.onopen = () => {
    statusEl.textContent = 'WS: Connected';
    statusEl.classList.add('ok');
  };

  ws.onclose = () => {
    statusEl.textContent = 'WS: Reconnecting...';
    statusEl.classList.remove('ok');
    setTimeout(connectWs, 2500);
  };

  ws.onmessage = (event) => {
    const msg = JSON.parse(event.data);
    if (msg.type === 'DEVICES_UPDATED') {
      devices = msg.devices || [];
      renderDevices();
    } else if (msg.type === 'DEVICE_PAIRED') {
      closeQrModal();
      document.getElementById('androidCallState').innerHTML =
        `<strong style="color:var(--green);">Phone Bound: ${msg.deviceName} -> ${msg.userId}</strong>`;
    } else if (msg.type === 'CALL_STATE') {
      const el = document.getElementById('androidCallState');
      el.innerHTML = `<strong>${msg.deviceName}</strong> — State: <strong>${msg.state}</strong><br/>Number: ${msg.number || '-'} ${msg.contactName ? `(${msg.contactName})` : ''}<br/>SIM: ${msg.simLabel || '-'}`;

      const stateStr = (msg.state || '').toUpperCase();
      if (stateStr.startsWith('RINGING')) {
        ringingDeviceId = msg.deviceId;
        document.getElementById('incomingCaller').textContent = msg.number || 'Incoming Customer Call';
        document.getElementById('incomingDevice').textContent = `${msg.deviceName} • ${msg.simLabel || 'Mobile SIM'}`;
        document.getElementById('incomingModal').classList.remove('hidden');
      } else if (stateStr.startsWith('OFFHOOK') || stateStr.startsWith('IDLE')) {
        ringingDeviceId = null;
        document.getElementById('incomingModal').classList.add('hidden');
      }
    } else if (msg.type === 'CALL_LOGGED') {
      loadCalls();
    } else if (msg.type === 'FAILOVER_USED') {
      document.getElementById('androidCallState').innerHTML = `<strong style="color:var(--amber);">${msg.message}</strong>`;
    } else if (msg.type === 'ERROR') {
      alert(msg.message);
    }
  };
}

function renderDevices() {
  document.getElementById('deviceCount').textContent = `Android Devices: ${devices.length}`;
  const select = document.getElementById('androidSimSelect');
  const fallbackSelect = document.getElementById('fallbackSimSelect');
  const listEl = document.getElementById('androidDevicesList');

  if (devices.length === 0) {
    select.innerHTML = '<option value="">Waiting for Android Companion App...</option>';
    fallbackSelect.innerHTML = '<option value="">Auto-pick any idle connected phone</option>';
    listEl.innerHTML = '<strong>Connected Phones:</strong> None';
    return;
  }

  let optionsHtml = '';
  let fallbackHtml = '<option value="">Auto-pick any idle connected phone</option>';
  let listHtml = '<strong>Connected Phones:</strong><ul style="margin:6px 0 0 18px;padding:0;">';

  for (const dev of devices) {
    const sims = dev.sims && dev.sims.length ? dev.sims : [{ simId: 'default', label: 'Default SIM' }];
    const state = dev.callState || 'IDLE';
    const stateColor = state === 'IDLE' ? 'var(--green)' : 'var(--amber)';
    listHtml += `<li style="margin-bottom:4px;"><strong>${dev.deviceName}</strong> — <span style="color:${stateColor};font-weight:600;">${state}</span> (${sims.length} SIMs)</li>`;
    for (const sim of sims) {
      const val = JSON.stringify({ deviceId: dev.deviceId, simId: sim.simId, simLabel: sim.label }).replace(/'/g, '&#39;');
      const opt = `<option value='${val}'>${dev.deviceName} (${state}) — ${sim.label}</option>`;
      optionsHtml += opt;
      fallbackHtml += opt;
    }
  }

  listHtml += '</ul>';
  select.innerHTML = optionsHtml;
  fallbackSelect.innerHTML = fallbackHtml;
  listEl.innerHTML = listHtml;
}

function getSelectedDevice() {
  const raw = document.getElementById('androidSimSelect').value;
  if (!raw) return null;
  return JSON.parse(raw);
}

function androidDial() {
  const sel = getSelectedDevice();
  const number = document.getElementById('androidNumber').value.trim();
  const contactName = document.getElementById('androidContact').value.trim();
  const autoFailover = document.getElementById('autoFailover').checked;
  const fallbackRaw = document.getElementById('fallbackSimSelect').value;
  const fallback = fallbackRaw ? JSON.parse(fallbackRaw) : null;

  if (!sel) return alert('No Android device connected.');
  if (!number) return alert('Enter a phone number.');

  ws.send(JSON.stringify({
    type: 'CALL',
    deviceId: sel.deviceId,
    simId: sel.simId,
    simLabel: sel.simLabel,
    number,
    contactName,
    autoFailover,
    fallbackDeviceId: fallback ? fallback.deviceId : null,
    fallbackSimId: fallback ? fallback.simId : null,
    fallbackSimLabel: fallback ? fallback.simLabel : null,
  }));
}

function androidAnswer() {
  const sel = getSelectedDevice();
  if (!sel) return alert('No Android device connected.');
  ws.send(JSON.stringify({ type: 'ANSWER', deviceId: sel.deviceId }));
}

function androidHangup() {
  const sel = getSelectedDevice();
  if (!sel) return alert('No Android device connected.');
  ws.send(JSON.stringify({ type: 'HANGUP', deviceId: sel.deviceId }));
}

function answerIncomingPopup() {
  if (!ringingDeviceId) return;
  ws.send(JSON.stringify({ type: 'ANSWER', deviceId: ringingDeviceId }));
  document.getElementById('incomingModal').classList.add('hidden');
}

function rejectIncomingPopup() {
  if (!ringingDeviceId) return;
  ws.send(JSON.stringify({ type: 'HANGUP', deviceId: ringingDeviceId }));
  document.getElementById('incomingModal').classList.add('hidden');
  ringingDeviceId = null;
}

function enableBusyForward() {
  const sel = getSelectedDevice();
  const num = document.getElementById('forwardToNumber').value.trim();
  if (!sel) return alert('Select a connected Phone / SIM first.');
  if (!num) return alert('Enter the backup user phone number to forward to.');
  ws.send(JSON.stringify({
    type: 'CALL',
    deviceId: sel.deviceId,
    simId: sel.simId,
    simLabel: sel.simLabel,
    number: `*67*${num}#`,
    contactName: 'Busy Forward Enable',
    autoFailover: false,
  }));
}

function disableBusyForward() {
  const sel = getSelectedDevice();
  if (!sel) return alert('Select a connected Phone / SIM first.');
  ws.send(JSON.stringify({
    type: 'CALL',
    deviceId: sel.deviceId,
    simId: sel.simId,
    simLabel: sel.simLabel,
    number: '#67#',
    contactName: 'Busy Forward Disable',
    autoFailover: false,
  }));
}

// OPTION B: JsSIP WebRTC
function sipConnect() {
  const wssUrl = document.getElementById('sipWss').value.trim();
  const uri = document.getElementById('sipUri').value.trim();
  const password = document.getElementById('sipPass').value;
  const sipStatus = document.getElementById('sipStatus');

  if (sipUA) sipUA.stop();

  const socket = new JsSIP.WebSocketInterface(wssUrl);
  sipUA = new JsSIP.UA({ sockets: [socket], uri, password });

  sipUA.on('registered', () => {
    sipStatus.textContent = 'Registered';
    sipStatus.classList.add('ok');
    document.getElementById('sipCallState').textContent = `Registered as ${uri}`;
  });
  sipUA.on('registrationFailed', (e) => {
    sipStatus.textContent = 'Reg Failed';
    sipStatus.classList.remove('ok');
    document.getElementById('sipCallState').textContent = `Registration failed: ${e.cause}`;
  });
  sipUA.on('newRTCSession', ({ session }) => {
    activeSipSession = session;
    bindSipSession(session);
  });

  sipUA.start();
}

function bindSipSession(session) {
  const stateEl = document.getElementById('sipCallState');
  stateEl.textContent = `Session ${session.direction}: ${session.remote_identity.uri.user}`;

  session.on('peerconnection', ({ peerconnection }) => {
    peerconnection.ontrack = (e) => {
      document.getElementById('remoteAudio').srcObject = e.streams[0];
    };
  });
  session.on('accepted', () => { stateEl.textContent = 'In Call (Audio in Browser)'; });
  session.on('ended', () => { stateEl.textContent = 'Call Ended'; activeSipSession = null; });
  session.on('failed', (e) => { stateEl.textContent = `Call Failed: ${e.cause}`; activeSipSession = null; });
}

function sipDial() {
  if (!sipUA) return alert('Connect WebRTC first.');
  const prefix = document.getElementById('gsmSimPrefix').value;
  const num = document.getElementById('sipNumber').value.trim();
  if (!num) return alert('Enter a number.');

  const domain = document.getElementById('sipUri').value.split('@')[1];
  const target = `sip:*${prefix}${num}@${domain}`;
  activeSipSession = sipUA.call(target, { mediaConstraints: { audio: true, video: false } });
  bindSipSession(activeSipSession);
}

function sipAnswer() {
  if (activeSipSession && activeSipSession.direction === 'incoming') {
    activeSipSession.answer({ mediaConstraints: { audio: true, video: false } });
  }
}

function sipHangup() {
  if (activeSipSession) {
    activeSipSession.terminate();
  }
}

async function loadCalls() {
  if (!currentUser) return;
  const q = `userId=${encodeURIComponent(currentUser.userId)}&role=${encodeURIComponent(currentUser.role)}`;
  const res = await fetch(`/api/calls?${q}`);
  const data = await res.json();
  allCalls = data.calls || [];
  updateCallFilterOptions();
  renderCallsTable();
}

function updateCallFilterOptions() {
  const filterEl = document.getElementById('callFilterDevice');
  const current = filterEl.value;
  const names = Array.from(new Set(allCalls.map((c) => c.deviceName).filter(Boolean)));
  filterEl.innerHTML = '<option value="">All Connected Phones</option>' +
    names.map((n) => `<option value="${n}">${n}</option>`).join('');
  if (names.includes(current)) filterEl.value = current;
}

function renderCallsTable() {
  const tbody = document.getElementById('callsTableBody');
  const filterVal = document.getElementById('callFilterDevice').value;
  const filtered = filterVal ? allCalls.filter((c) => c.deviceName === filterVal) : allCalls;

  if (filtered.length === 0) {
    tbody.innerHTML = '<tr><td colspan="8" style="color:var(--muted);">No calls logged yet.</td></tr>';
    return;
  }

  tbody.innerHTML = filtered.map((c) => `
    <tr>
      <td>${new Date(c.startedAt).toLocaleString()}</td>
      <td><span class="badge">${c.userId || '-'}</span></td>
      <td>${c.architecture === 'gsm-gateway-asterisk' ? 'GSM Gateway' : c.deviceName || 'Android'}</td>
      <td>${c.fromSim || '-'}</td>
      <td><strong>${c.toNumber || '-'}</strong>${c.contactName ? `<br/><small style="color:var(--muted)">${c.contactName}</small>` : ''}</td>
      <td>${c.direction}</td>
      <td>${c.durationSec}s</td>
      <td>${c.recordingUrl ? `<audio controls src="${c.recordingUrl}"></audio>` : '<span style="color:var(--muted)">No recording</span>'}</td>
    </tr>
  `).join('');
}

updateUserBadge();
if (currentUser) {
  connectWs();
  loadCalls();
} else {
  openLoginModal();
}

