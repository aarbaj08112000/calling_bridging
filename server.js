const express = require('express');
const http = require('http');
const WebSocket = require('ws');
const multer = require('multer');
const cors = require('cors');
const fs = require('fs');
const path = require('path');

// Load .env if present (zero external dependencies)
const envPath = path.join(__dirname, '.env');
if (fs.existsSync(envPath)) {
  fs.readFileSync(envPath, 'utf8').split(/\r?\n/).forEach((line) => {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) return;
    const idx = trimmed.indexOf('=');
    if (idx > 0) {
      const k = trimmed.slice(0, idx).trim();
      const v = trimmed.slice(idx + 1).trim().replace(/^["']|["']$/g, '');
      if (!process.env[k]) process.env[k] = v;
    }
  });
}

const PORT = process.env.PORT || 4000;
const DATA_DIR = path.join(__dirname, 'data');
const UPLOADS_DIR = path.join(__dirname, 'uploads');
const CALLS_FILE = path.join(DATA_DIR, 'calls.json');

fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(UPLOADS_DIR, { recursive: true });
if (!fs.existsSync(CALLS_FILE)) {
  fs.writeFileSync(CALLS_FILE, '[]', 'utf8');
}

const app = express();
app.use(cors());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(express.static(path.join(__dirname, 'public')));
app.use('/uploads', express.static(UPLOADS_DIR));

const storage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, UPLOADS_DIR),
  filename: (_req, file, cb) => {
    const safeName = file.originalname.replace(/[^a-zA-Z0-9._-]/g, '_');
    cb(null, `${Date.now()}_${safeName}`);
  },
});
const upload = multer({ storage, limits: { fileSize: 100 * 1024 * 1024 } });

function readCalls() {
  try {
    return JSON.parse(fs.readFileSync(CALLS_FILE, 'utf8'));
  } catch {
    return [];
  }
}

function appendCall(record) {
  const calls = readCalls();
  calls.unshift(record);
  fs.writeFileSync(CALLS_FILE, JSON.stringify(calls, null, 2), 'utf8');
  return record;
}

// Pairing tokens: pairToken -> { userId, displayName, expiresAt }
const pairingTokens = new Map();

// Connected CRM browser clients: Set<{ ws, userId, role }>
const crmClients = new Set();

// Connected Android devices: deviceId -> { ws, userId, userName, deviceId, deviceName, sims, callState, activeNumber, connectedAt, divertConfig, activeForward, forwardStatus, lastForwardSentAt }
const deviceClients = new Map();
const userDisplayNames = new Map();
const recentUploadKeys = new Map();
let divertRecomputeTimer = null;

function cleanForwardNumber(raw) {
  const digits = String(raw || '').replace(/\D/g, '');
  if (digits.length === 12 && digits.startsWith('91')) return digits.slice(2);
  if (digits.length === 11 && digits.startsWith('0')) return digits.slice(1);
  return digits.length >= 10 ? digits.slice(-10) : '';
}

function extractDevicePhoneNumber(device) {
  if (!device) return '';
  for (const s of device.sims || []) {
    const num = cleanForwardNumber(s?.label || '');
    if (num.length >= 10) return num;
  }
  const fromName = cleanForwardNumber(device.deviceName || '');
  return fromName.length >= 10 ? fromName : '';
}

function getAllPoolDevicesSnapshot() {
  return Array.from(deviceClients.values())
    .filter((d) => d.ws && d.ws.readyState === WebSocket.OPEN)
    .map((d) => ({
      userId: d.userId,
      userName: d.userName || userDisplayNames.get(d.userId) || d.deviceName,
      deviceId: d.deviceId,
      deviceName: d.deviceName,
      phoneNumber: extractDevicePhoneNumber(d),
      callState: d.callState || 'IDLE',
      divertConfig: d.divertConfig || { mode: 'SMART_BUSY', directTargetDeviceId: '', directTargetNumber: '' },
      activeForward: d.activeForward || null,
      forwardStatus: d.forwardStatus || '',
    }));
}

function sendForwardCommand(device, forwardType, targetNumber, targetLabel) {
  if (!device || !device.ws || device.ws.readyState !== WebSocket.OPEN) return;
  // Cannot dial USSD/shortcodes while the phone is ringing or on an active call
  if (device.callState && device.callState !== 'IDLE') {
    return;
  }
  const force = Boolean(device.forceNextForward);
  const current = device.activeForward;
  if (!force && current && current.forwardType === forwardType && current.targetNumber === targetNumber) {
    return;
  }
  const now = Date.now();
  if (!force && device.lastForwardSentAt && now - device.lastForwardSentAt < 2500) {
    scheduleRecomputeSmartDiversions(1500);
    return;
  }
  const firstSim = (device.sims && device.sims[0]) || { simId: 'default' };
  device.forceNextForward = false;
  device.lastForwardSentAt = now;
  device.activeForward =
    forwardType === 'CANCEL_ALL' || forwardType === 'CANCEL_BUSY'
      ? null
      : { forwardType, targetNumber, targetLabel: targetLabel || targetNumber };

  device.ws.send(
    JSON.stringify({
      type: 'SET_FORWARD',
      forwardType,
      targetNumber,
      simId: firstSim.simId || 'default',
      force,
    })
  );
}

function recomputeSmartDiversions() {
  const onlineDevices = Array.from(deviceClients.values()).filter(
    (d) => d.ws && d.ws.readyState === WebSocket.OPEN
  );
  const idlePool = onlineDevices.filter((d) => d.callState === 'IDLE' && extractDevicePhoneNumber(d));

  onlineDevices.forEach((dev, idx) => {
    const myPhone = extractDevicePhoneNumber(dev);
    const cfg = dev.divertConfig || { mode: 'SMART_BUSY', directTargetDeviceId: '', directTargetNumber: '' };

    if (!myPhone) return;

    if (cfg.mode === 'OFF') {
      if (dev.activeForward) {
        sendForwardCommand(dev, 'CANCEL_ALL', '', '');
      }
      return;
    }

    if (cfg.mode === 'DIRECT') {
      const targetDev = cfg.directTargetDeviceId ? deviceClients.get(cfg.directTargetDeviceId) : null;
      const targetNum = cleanForwardNumber(
        (targetDev && extractDevicePhoneNumber(targetDev)) || cfg.directTargetNumber || ''
      );
      if (targetNum && targetNum !== myPhone) {
        sendForwardCommand(dev, 'UNCONDITIONAL', targetNum, targetDev?.deviceName || targetNum);
      } else if (dev.activeForward) {
        sendForwardCommand(dev, 'CANCEL_ALL', '', '');
      }
      return;
    }

    // SMART_BUSY: rotate through onlineDevices after idx to pick the next IDLE device != dev
    let chosen = null;
    for (let offset = 1; offset < onlineDevices.length; offset++) {
      const candidate = onlineDevices[(idx + offset) % onlineDevices.length];
      const candPhone = extractDevicePhoneNumber(candidate);
      if (candidate.deviceId !== dev.deviceId && candidate.callState === 'IDLE' && candPhone && candPhone !== myPhone) {
        chosen = { device: candidate, phone: candPhone };
        break;
      }
    }
    if (!chosen && idlePool.length > 0) {
      const fallback = idlePool.find((c) => c.deviceId !== dev.deviceId && extractDevicePhoneNumber(c) !== myPhone);
      if (fallback) {
        chosen = { device: fallback, phone: extractDevicePhoneNumber(fallback) };
      }
    }

    if (chosen) {
      sendForwardCommand(dev, 'BUSY', chosen.phone, chosen.device.deviceName);
    } else if (dev.activeForward) {
      sendForwardCommand(dev, 'CANCEL_BUSY', '', '');
    }
  });
}

function scheduleRecomputeSmartDiversions(delayMs = 1200) {
  if (divertRecomputeTimer) clearTimeout(divertRecomputeTimer);
  divertRecomputeTimer = setTimeout(() => {
    divertRecomputeTimer = null;
    recomputeSmartDiversions();
    sendDevicesSnapshotToAll();
  }, delayMs);
}

function broadcastToUser(userId, payload) {
  const msg = JSON.stringify(payload);
  for (const client of crmClients) {
    if (client.ws.readyState === WebSocket.OPEN && client.userId === userId) {
      client.ws.send(msg);
    }
  }
}

function getDevicesSnapshotForUser(userId) {
  return Array.from(deviceClients.values())
    .filter((d) => d.userId === userId)
    .map((d) => ({
      userId: d.userId,
      deviceId: d.deviceId,
      deviceName: d.deviceName,
      phoneNumber: extractDevicePhoneNumber(d),
      sims: d.sims || [],
      callState: d.callState || 'IDLE',
      activeNumber: d.activeNumber || '',
      connectedAt: d.connectedAt,
      divertConfig: d.divertConfig || { mode: 'SMART_BUSY', directTargetDeviceId: '', directTargetNumber: '' },
      activeForward: d.activeForward || null,
      forwardStatus: d.forwardStatus || '',
    }));
}

function sendDevicesSnapshotToAll() {
  const pool = getAllPoolDevicesSnapshot();
  for (const client of crmClients) {
    if (client.ws.readyState === WebSocket.OPEN) {
      client.ws.send(
        JSON.stringify({
          type: 'DEVICES_UPDATED',
          devices: getDevicesSnapshotForUser(client.userId, client.role),
          pool,
        })
      );
    }
  }
}

// Auth & Pairing API
app.post('/api/login', (req, res) => {
  const rawUser = (req.body.userId || req.body.username || '').trim().toLowerCase();
  if (!rawUser) {
    return res.status(400).json({ ok: false, message: 'User ID is required' });
  }
  const role = rawUser === 'admin' || req.body.role === 'admin' ? 'admin' : 'sales';
  const displayName = req.body.displayName || rawUser;
  res.json({ ok: true, user: { userId: rawUser, displayName, role } });
});

app.post('/api/pairing/create', (req, res) => {
  const userId = (req.body.userId || '').trim().toLowerCase();
  if (!userId) {
    return res.status(400).json({ ok: false, message: 'userId is required' });
  }
  const alreadyBound = Array.from(deviceClients.values()).some(
    (d) => d.userId === userId && d.ws.readyState === WebSocket.OPEN
  );
  if (alreadyBound) {
    return res.status(409).json({ ok: false, message: 'Only 1 phone can be bound per user. Unbind the current phone first.' });
  }
  const pairToken = Math.random().toString(36).substring(2, 8).toUpperCase();
  const displayName = (req.body.displayName || '').trim();
  if (displayName) userDisplayNames.set(userId, displayName);
  pairingTokens.set(pairToken, {
    userId,
    displayName: displayName || userId,
    expiresAt: Date.now() + 15 * 60 * 1000,
  });
  res.json({ ok: true, pairToken, userId });
});

app.post('/api/devices/unbind', (req, res) => {
  const userId = (req.body.userId || '').trim().toLowerCase();
  const deviceId = req.body.deviceId || '';
  let unbound = false;
  for (const [id, d] of deviceClients.entries()) {
    if ((deviceId && id === deviceId) || (userId && d.userId === userId)) {
      try {
        d.ws.send(JSON.stringify({ type: 'UNBOUND' }));
        d.ws.close(4002, 'Unbound from CRM');
      } catch (_e) {}
      deviceClients.delete(id);
      unbound = true;
    }
  }
  sendDevicesSnapshotToAll();
  res.json({ ok: true, unbound });
});

app.post('/api/pairing/claim', (req, res) => {
  const token = (req.body.pairToken || '').trim().toUpperCase();
  const entry = pairingTokens.get(token);
  if (!entry || entry.expiresAt < Date.now()) {
    return res.status(404).json({ ok: false, message: 'Invalid or expired pairing code' });
  }
  res.json({ ok: true, userId: entry.userId, displayName: entry.displayName });
});

// REST Endpoints
app.get('/api/health', (_req, res) => {
  res.json({ ok: true, devicesOnline: deviceClients.size, crmClients: crmClients.size });
});

app.get('/api/devices', (req, res) => {
  const userId = (req.query.userId || '').trim().toLowerCase();
  const role = req.query.role || 'sales';
  res.json({ devices: getDevicesSnapshotForUser(userId, role) });
});

app.get('/api/calls', (req, res) => {
  const userId = (req.query.userId || '').trim().toLowerCase();
  const role = req.query.role || 'sales';
  const calls = readCalls();
  const filtered = role === 'admin' || !userId ? calls : calls.filter((c) => c.userId === userId);
  res.json({ calls: filtered });
});

// Option A: Android Companion uploads call metadata + recording
app.post('/api/calls/upload-recording', upload.single('recording'), async (req, res) => {
  const {
    userId = 'default',
    deviceId = '',
    deviceName = '',
    fromSim = '',
    toNumber = '',
    contactName = '',
    direction = 'OUTBOUND',
    durationSec = '0',
    startedAt = '',
    endedAt = '',
  } = req.body;

  const cleanUser = userId.trim().toLowerCase() || 'default';
  const dedupeKey = `${cleanUser}:${deviceId}:${toNumber}:${Number(durationSec) || 0}`;
  const now = Date.now();
  if (recentUploadKeys.has(dedupeKey) && now - recentUploadKeys.get(dedupeKey) < 20000) {
    return res.json({ ok: true, deduplicated: true });
  }
  recentUploadKeys.set(dedupeKey, now);

  const existingCalls = readCalls();
  const latest = existingCalls[0];
  if (
    latest &&
    latest.userId === cleanUser &&
    latest.deviceId === deviceId &&
    latest.toNumber === toNumber &&
    Number(latest.durationSec) === (Number(durationSec) || 0) &&
    Date.now() - new Date(latest.endedAt || latest.startedAt).getTime() < 15000
  ) {
    return res.json({ ok: true, call: latest, deduplicated: true });
  }

  const devEntry = deviceClients.get(deviceId);
  const pendingMeta = devEntry?.pendingCallMeta || {};
  if (devEntry) devEntry.pendingCallMeta = null;

  const record = appendCall({
    id: `call_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    architecture: 'android-sim-bridge',
    userId: cleanUser,
    deviceId,
    deviceName,
    fromSim,
    toNumber,
    contactName,
    direction,
    durationSec: Number(durationSec) || 0,
    startedAt: startedAt || new Date().toISOString(),
    endedAt: endedAt || new Date().toISOString(),
    recordingUrl: req.file ? `/uploads/${req.file.filename}` : null,
    recordingFilename: req.file ? req.file.filename : null,
  });

  // Sync directly to crm_Management MySQL call_logs
  const crmBase = (process.env.CRM_BASE_URL || 'http://127.0.0.1:3000').replace(/\/+$/, '');
  const proto = req.headers['x-forwarded-proto'] ? req.headers['x-forwarded-proto'].split(',')[0].trim() : 'http';
  const publicBridgeBase = (process.env.PUBLIC_BRIDGE_URL || `${proto}://${req.headers.host}`).replace(/\/+$/, '');
  const fullRecUrl = req.file ? `${publicBridgeBase}/uploads/${req.file.filename}` : null;
  const resolvedFrom = [fromSim, devEntry?.sims?.[0]?.label, deviceName]
    .map((v) => String(v || '').match(/(\+?\d{10,15})/)?.[1] || '')
    .find(Boolean) || fromSim || deviceName;

  try {
    const crmRes = await fetch(`${crmBase}/api/mobile-bridge/logs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        userId: cleanUser,
        sourceType: pendingMeta.sourceType || 'LEAD',
        sourceId: pendingMeta.sourceId || 0,
        fromNumber: resolvedFrom,
        toNumber,
        direction,
        durationSec: Number(durationSec) || 0,
        recordingUrl: fullRecUrl,
      }),
    });
    const crmData = await crmRes.json().catch(() => ({}));
    if (crmData?.id) {
      record.crmLogId = crmData.id;
    }
  } catch (err) {
    console.error('CRM log sync error:', err.message);
  }

  broadcastToUser(cleanUser, { type: 'CALL_LOGGED', call: record });
  res.json({ ok: true, call: record });
});

// Attach a manually shared/uploaded recording to the latest call of this user/device
app.post('/api/calls/attach-latest-recording', upload.single('recording'), async (req, res) => {
  if (!req.file) {
    return res.status(400).json({ ok: false, message: 'No recording file provided' });
  }
  const userId = (req.body.userId || '').trim().toLowerCase();
  const deviceId = (req.body.deviceId || '').trim();
  const proto = req.headers['x-forwarded-proto'] ? req.headers['x-forwarded-proto'].split(',')[0].trim() : 'http';
  const publicBridgeBase = (process.env.PUBLIC_BRIDGE_URL || `${proto}://${req.headers.host}`).replace(/\/+$/, '');
  const fullRecUrl = `${publicBridgeBase}/uploads/${req.file.filename}`;

  const calls = readCalls();
  let idx = -1;
  if (deviceId && userId) {
    idx = calls.findIndex((c) => c.deviceId === deviceId && c.userId === userId);
  }
  if (idx < 0 && deviceId) {
    idx = calls.findIndex((c) => c.deviceId === deviceId);
  }
  if (idx < 0 && userId) {
    idx = calls.findIndex((c) => c.userId === userId);
  }
  if (idx < 0 && calls.length > 0 && !userId && !deviceId) {
    idx = 0;
  }

  let matchedCall = null;
  if (idx >= 0) {
    calls[idx].recordingUrl = `/uploads/${req.file.filename}`;
    calls[idx].recordingFilename = req.file.filename;
    fs.writeFileSync(CALLS_FILE, JSON.stringify(calls, null, 2), 'utf8');
    matchedCall = calls[idx];
  }

  const resolvedUserId = matchedCall?.userId || userId;
  let crmSynced = false;
  if (resolvedUserId) {
    const crmBase = (process.env.CRM_BASE_URL || 'http://127.0.0.1:3000').replace(/\/+$/, '');
    try {
      const crmRes = await fetch(`${crmBase}/api/mobile-bridge/logs`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: matchedCall?.crmLogId || null,
          userId: resolvedUserId,
          recordingUrl: fullRecUrl,
        }),
      });
      const crmData = await crmRes.json().catch(() => ({}));
      crmSynced = Boolean(crmRes.ok && crmData?.success);
    } catch (err) {
      console.error('CRM recording attach sync error:', err.message);
    }
  }

  if (!matchedCall && !crmSynced) {
    return res.status(404).json({ ok: false, message: 'No recent call found to attach recording to' });
  }

  if (matchedCall) {
    broadcastToUser(resolvedUserId || 'default', { type: 'CALL_LOGGED', call: matchedCall });
  }
  res.json({ ok: true, recordingUrl: fullRecUrl, crmSynced, call: matchedCall });
});

// Option B: Asterisk / GSM Gateway CDR + recording webhook
app.post('/api/asterisk/cdr', upload.single('recording'), (req, res) => {
  const {
    userId = 'admin',
    fromSim = 'SIM-1',
    toNumber = '',
    contactName = '',
    direction = 'OUTBOUND',
    durationSec = '0',
    startedAt = '',
    endedAt = '',
    recordingUrl = '',
  } = req.body;

  const finalUrl = req.file ? `/uploads/${req.file.filename}` : recordingUrl || null;
  const record = appendCall({
    id: `ast_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    architecture: 'gsm-gateway-asterisk',
    userId,
    deviceId: 'asterisk-pbx',
    deviceName: 'GSM-SIP Gateway',
    fromSim,
    toNumber,
    contactName,
    direction,
    durationSec: Number(durationSec) || 0,
    startedAt: startedAt || new Date().toISOString(),
    endedAt: endedAt || new Date().toISOString(),
    recordingUrl: finalUrl,
    recordingFilename: req.file ? req.file.filename : null,
  });

  broadcastToUser(userId, { type: 'CALL_LOGGED', call: record });
  res.json({ ok: true, call: record });
});

const server = http.createServer(app);
const wss = new WebSocket.Server({ server });

wss.on('connection', (ws, req) => {
  ws.isAlive = true;
  ws.on('pong', () => {
    ws.isAlive = true;
  });
  const url = new URL(req.url, `http://${req.headers.host}`);
  const role = url.searchParams.get('role') || 'crm';

  if (role === 'device') {
    const deviceId = url.searchParams.get('deviceId') || `dev_${Date.now()}`;
    const deviceName = url.searchParams.get('deviceName') || 'Android Phone';
    const pairToken = (url.searchParams.get('pairToken') || '').trim().toUpperCase();
    let userId = (url.searchParams.get('userId') || '').trim().toLowerCase();

    let pairedDisplayName = '';
    if (pairToken && pairingTokens.has(pairToken)) {
      const entry = pairingTokens.get(pairToken);
      if (entry.expiresAt >= Date.now()) {
        userId = entry.userId;
        pairedDisplayName = entry.displayName || '';
      }
    }
    if (!userId) userId = 'default';
    if (pairedDisplayName) userDisplayNames.set(userId, pairedDisplayName);

    const existingForUser = Array.from(deviceClients.values()).find(
      (d) => d.userId === userId && d.deviceId !== deviceId && d.ws.readyState === WebSocket.OPEN
    );
    if (existingForUser) {
      ws.send(JSON.stringify({ type: 'ERROR', message: 'User already has a bound phone. Only 1 phone is allowed per user.' }));
      ws.close(4001, 'Only 1 phone allowed per user');
      return;
    }

    deviceClients.set(deviceId, {
      ws,
      userId,
      userName: pairedDisplayName || userDisplayNames.get(userId) || deviceName,
      deviceId,
      deviceName,
      sims: [],
      callState: 'IDLE',
      activeNumber: '',
      connectedAt: new Date().toISOString(),
      divertConfig: { mode: 'SMART_BUSY', directTargetDeviceId: '', directTargetNumber: '' },
      activeForward: null,
      forwardStatus: '',
      lastForwardSentAt: 0,
    });

    broadcastToUser(userId, {
      type: 'DEVICE_PAIRED',
      userId,
      deviceId,
      deviceName,
    });
    sendDevicesSnapshotToAll();

    ws.on('message', (raw) => {
      try {
        const msg = JSON.parse(raw.toString());
        if (msg.type === 'REGISTER_SIMS') {
          const entry = deviceClients.get(deviceId);
          if (entry) {
            entry.sims = msg.sims || [];
            entry.deviceName = msg.deviceName || entry.deviceName;
            scheduleRecomputeSmartDiversions(400);
            sendDevicesSnapshotToAll();
          }
        } else if (msg.type === 'CALL_STATE') {
          const entry = deviceClients.get(deviceId);
          const rawState = (msg.state || 'IDLE').toUpperCase();
          const normalized = rawState.startsWith('RINGING')
            ? 'RINGING'
            : rawState.startsWith('OFFHOOK')
              ? 'OFFHOOK'
              : 'IDLE';
          if (entry) {
            entry.callState = normalized;
            entry.activeNumber = normalized === 'IDLE' ? '' : (msg.number || entry.activeNumber || '');
          }
          scheduleRecomputeSmartDiversions(1200);
          sendDevicesSnapshotToAll();
          broadcastToUser(entry?.userId || userId, {
            type: 'CALL_STATE',
            userId: entry?.userId || userId,
            deviceId,
            deviceName: entry?.deviceName || deviceName,
            state: msg.state,
            number: msg.number || '',
            contactName: msg.contactName || '',
            simLabel: msg.simLabel || '',
            direction: msg.direction || '',
          });
        } else if (msg.type === 'FORWARD_STATUS') {
          const entry = deviceClients.get(deviceId);
          if (entry) {
            entry.forwardStatus = msg.message || (msg.ok ? 'Forwarding active' : 'Forwarding failed');
            sendDevicesSnapshotToAll();
          }
        } else if (msg.type === 'ADD_CALL_STATUS') {
          const entry = deviceClients.get(deviceId);
          broadcastToUser(entry?.userId || userId, {
            type: 'ADD_CALL_STATUS',
            ok: Boolean(msg.ok),
            message: msg.message || '',
          });
        }
      } catch (err) {
        console.error('Invalid device message:', err.message);
      }
    });

    ws.on('close', () => {
      deviceClients.delete(deviceId);
      scheduleRecomputeSmartDiversions(400);
      sendDevicesSnapshotToAll();
    });
  } else {
    // CRM web client
    const userId = (url.searchParams.get('userId') || 'default').trim().toLowerCase();
    const userRole = url.searchParams.get('userRole') || (userId === 'admin' ? 'admin' : 'sales');
    const userName = (url.searchParams.get('userName') || '').trim();
    if (userName) {
      userDisplayNames.set(userId, userName);
      for (const dev of deviceClients.values()) {
        if (dev.userId === userId) dev.userName = userName;
      }
    }
    const clientObj = { ws, userId, role: userRole };
    crmClients.add(clientObj);

    if (userName) {
      sendDevicesSnapshotToAll();
    } else {
      ws.send(
        JSON.stringify({
          type: 'DEVICES_UPDATED',
          devices: getDevicesSnapshotForUser(userId, userRole),
          pool: getAllPoolDevicesSnapshot(),
        })
      );
    }

    ws.on('message', (raw) => {
      try {
        const msg = JSON.parse(raw.toString());
        if (msg.type === 'CALL') {
          let target = deviceClients.get(msg.deviceId);
          if (target && userRole !== 'admin' && target.userId !== userId) {
            return ws.send(JSON.stringify({ type: 'ERROR', message: 'Device belongs to another user.' }));
          }

          let chosenSimId = msg.simId;
          let chosenSimLabel = msg.simLabel;

          if (msg.autoFailover && (!target || target.callState !== 'IDLE')) {
            const preferred = msg.fallbackDeviceId ? deviceClients.get(msg.fallbackDeviceId) : null;
            const idleFallback =
              preferred &&
              preferred.callState === 'IDLE' &&
              preferred.ws.readyState === WebSocket.OPEN &&
              (userRole === 'admin' || preferred.userId === userId)
                ? preferred
                : Array.from(deviceClients.values()).find(
                    (d) =>
                      d.deviceId !== msg.deviceId &&
                      (userRole === 'admin' || d.userId === userId) &&
                      d.callState === 'IDLE' &&
                      d.ws.readyState === WebSocket.OPEN
                  );

            if (idleFallback) {
              const firstSim = (idleFallback.sims && idleFallback.sims[0]) || { simId: 'default', label: 'Mobile SIM' };
              const prevName = target ? target.deviceName : msg.deviceId;
              target = idleFallback;
              chosenSimId = msg.fallbackDeviceId === idleFallback.deviceId && msg.fallbackSimId ? msg.fallbackSimId : firstSim.simId;
              chosenSimLabel = msg.fallbackDeviceId === idleFallback.deviceId && msg.fallbackSimLabel ? msg.fallbackSimLabel : firstSim.label;
              ws.send(
                JSON.stringify({
                  type: 'FAILOVER_USED',
                  message: `${prevName} was busy — routed call to ${idleFallback.deviceName} (${chosenSimLabel}).`,
                })
              );
            }
          }

          if (target && target.ws.readyState === WebSocket.OPEN) {
            target.pendingCallMeta = {
              sourceType: msg.sourceType || 'LEAD',
              sourceId: msg.sourceId || 0,
            };
            target.ws.send(
              JSON.stringify({
                ...msg,
                deviceId: target.deviceId,
                simId: chosenSimId,
                simLabel: chosenSimLabel,
              })
            );
          } else {
            ws.send(JSON.stringify({ type: 'ERROR', message: 'No bound phone is online for your user.' }));
          }
        } else if (['ANSWER', 'HANGUP', 'MUTE', 'ADD_CALL'].includes(msg.type)) {
          const target = deviceClients.get(msg.deviceId);
          if (target && (userRole === 'admin' || target.userId === userId) && target.ws.readyState === WebSocket.OPEN) {
            target.ws.send(JSON.stringify(msg));
          } else {
            ws.send(JSON.stringify({ type: 'ERROR', message: 'Target Android device is offline.' }));
          }
        } else if (msg.type === 'SET_DIVERT_CONFIG') {
          const target = deviceClients.get(msg.deviceId);
          if (target && (userRole === 'admin' || target.userId === userId)) {
            target.divertConfig = {
              mode: ['SMART_BUSY', 'DIRECT', 'OFF'].includes(msg.mode) ? msg.mode : 'SMART_BUSY',
              directTargetDeviceId: msg.directTargetDeviceId || '',
              directTargetNumber: msg.directTargetNumber || '',
            };
            target.activeForward = null;
            target.forceNextForward = true;
            target.lastForwardSentAt = 0;
            recomputeSmartDiversions();
            sendDevicesSnapshotToAll();
          }
        }
      } catch (err) {
        console.error('Invalid CRM message:', err.message);
      }
    });

    ws.on('close', () => {
      crmClients.delete(clientObj);
    });
  }
});

// Keep WebSockets alive through reverse proxies (Hostinger LiteSpeed / Nginx)
const heartbeatInterval = setInterval(() => {
  wss.clients.forEach((client) => {
    if (client.isAlive === false) {
      return client.terminate();
    }
    client.isAlive = false;
    try {
      client.ping();
    } catch (_e) {}
  });
}, 20000);

wss.on('close', () => {
  clearInterval(heartbeatInterval);
});

server.listen(PORT, () => {
  console.log(`CRM Calling Server running on port ${PORT}`);
});
