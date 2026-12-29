const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '.env') });
const fs = require('fs');
const http = require('http');
const crypto = require('crypto');
const express = require('express');
const cors = require('cors');
const { Server } = require('socket.io');
const { initial, play, claimDraw } = require('./shared/chessEngine');
const db = require('./db');

const PORT = Number(process.env.PORT || 3000);
const ALLOWED_ORIGIN = process.env.ALLOWED_ORIGIN || '*';
const ADMIN_ALLOWED_ORIGIN = process.env.ADMIN_ALLOWED_ORIGIN || ALLOWED_ORIGIN;
const ADMIN_KEY = String(process.env.ADMIN_KEY || '').trim();

const parseOrigins = (raw) =>
  raw === '*' ? '*' : raw.split(',').map((s) => s.trim()).filter(Boolean);

const corsOrigins = parseOrigins(ALLOWED_ORIGIN);
const adminCorsOrigins = parseOrigins(ADMIN_ALLOWED_ORIGIN);

const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const CODE_RE = /^[A-Z2-9]{6}$/;
const TOKEN_RE = /^[a-f0-9]{32,128}$/i;
const SLOT_RE = /^[a-zA-Z0-9_-]{8,64}$/;
const DEVICE_RE = /^[^\s/\\?#]{1,128}$/;

function isValidDeviceId(id) {
  if (typeof id !== 'string') return false;
  const trimmed = id.trim();
  if (!trimmed || trimmed === '.' || trimmed === '..') return false;
  return DEVICE_RE.test(trimmed);
}

function sanitizeText(val, maxLen = 150) {
  return String(val || '')
    .replace(/[\u0000-\u001F\u007F\u202A-\u202E\u2066-\u2069]/g, '')
    .trim()
    .slice(0, maxLen);
}

function makeCode() {
  const bytes = crypto.randomBytes(6);
  let out = '';
  for (let i = 0; i < 6; i++) out += CODE_CHARS[bytes[i] % CODE_CHARS.length];
  return out;
}

function makeSessionId() {
  return 'p_' + crypto.randomBytes(6).toString('hex');
}

function timingSafeKeyEqual(provided, expected) {
  if (!provided || !expected) return false;
  const a = crypto.createHash('sha256').update(String(provided)).digest();
  const b = crypto.createHash('sha256').update(String(expected)).digest();
  return crypto.timingSafeEqual(a, b);
}

function extractAdminKey(req) {
  const auth = String(req.headers.authorization || '');
  const match = /^Bearer\s+(.+)$/i.exec(auth);
  return match ? match[1].trim() : '';
}

function normalizeIp(raw) {
  const first = String(raw || '').split(',')[0].trim();
  return first.replace(/^::ffff:/i, '');
}

function isPrivateIp(ip) {
  if (!ip) return true;
  if (ip === '::1' || ip === '127.0.0.1' || ip === 'localhost') return true;
  if (/^10\./.test(ip) || /^192\.168\./.test(ip) || /^169\.254\./.test(ip)) return true;
  if (/^172\.(1[6-9]|2\d|3[0-1])\./.test(ip)) return true;
  if (/^(fc|fd|fe80):/i.test(ip)) return true;
  return false;
}

function maskIp(ip) {
  if (!ip) return '';
  if (ip.includes(':')) {
    const parts = ip.split(':').filter(Boolean);
    return parts.slice(0, 3).join(':') + ':…';
  }
  const parts = ip.split('.');
  if (parts.length === 4) return `${parts[0]}.${parts[1]}.${parts[2]}.×`;
  return '';
}

const geoCache = new Map();
const GEO_TTL_MS = 60 * 60 * 1000;

async function lookupGeo(ip) {
  if (isPrivateIp(ip)) return { city: 'Local', country: 'Network' };
  const cached = geoCache.get(ip);
  if (cached && cached.expires > Date.now()) return cached.location;

  const fallback = { city: '', country: '' };
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 3000);
  try {
    const res = await fetch(
      `https://ipwho.is/${encodeURIComponent(ip)}?fields=success,city,country`,
      { signal: ctrl.signal, headers: { Accept: 'application/json' } }
    );
    if (!res.ok) return fallback;
    const data = await res.json();
    const location = data && data.success
      ? { city: sanitizeText(data.city, 64), country: sanitizeText(data.country, 64) }
      : fallback;
    if (geoCache.size >= 2000) geoCache.delete(geoCache.keys().next().value);
    geoCache.set(ip, { location, expires: Date.now() + GEO_TTL_MS });
    return location;
  } catch {
    return fallback;
  } finally {
    clearTimeout(timer);
  }
}

function parseUserAgent(ua) {
  const s = String(ua || '');
  const isMobile = /Android|iPhone|iPad|iPod|Mobile|webOS|BlackBerry|IEMobile|Opera Mini/i.test(s);
  let os = 'Unknown';
  if (/Windows/i.test(s)) os = 'Windows';
  else if (/iPhone|iPad|iPod/i.test(s)) os = 'iOS';
  else if (/Android/i.test(s)) os = 'Android';
  else if (/Mac OS X|Macintosh/i.test(s)) os = 'macOS';
  else if (/Linux/i.test(s)) os = 'Linux';
  let browser = 'Browser';
  if (/Edg\//i.test(s)) browser = 'Edge';
  else if (/OPR\//i.test(s)) browser = 'Opera';
  else if (/Chrome\//i.test(s) && !/Edg\//i.test(s)) browser = 'Chrome';
  else if (/Firefox\//i.test(s)) browser = 'Firefox';
  else if (/Safari\//i.test(s) && !/Chrome\//i.test(s)) browser = 'Safari';
  return { platform: isMobile ? 'Mobile' : 'PC', os, browser };
}

function sanitizeClientInfo(raw, ua) {
  const fallback = parseUserAgent(ua);
  if (!raw || typeof raw !== 'object') return fallback;
  const plat = String(raw.platform || '').toLowerCase();
  const platform = plat === 'mobile' ? 'Mobile' : plat === 'pc' ? 'PC' : fallback.platform;
  return {
    platform,
    os: sanitizeText(raw.os, 32) || fallback.os,
    browser: sanitizeText(raw.browser, 32) || fallback.browser
  };
}

function viewFor(room, seat) {
  return {
    code: room.code,
    roomName: room.roomName || 'Chess Room',
    visibility: db.normalizeVisibility(room.visibility),
    rev: room.rev,
    round: room.round,
    ready: Boolean(room.whiteHash && room.blackHash),
    seat,
    vote: room.vote || null,
    game: room.game
  };
}

function seatFor(room, tokenHash) {
  if (room.whiteHash && room.whiteHash === tokenHash) return 'w';
  if (room.blackHash && room.blackHash === tokenHash) return 'b';
  return null;
}

function roomStatusOf(room) {
  if (room.game && room.game.result) return 'finished';
  if (room.whiteHash && room.blackHash) return 'playing';
  return 'waiting';
}

function publicRoomSummary(room) {
  const seated = (room.whiteHash ? 1 : 0) + (room.blackHash ? 1 : 0);
  return {
    code: room.code,
    name: room.roomName || 'Chess Room',
    visibility: 'PUBLIC',
    seated,
    ready: seated === 2,
    status: roomStatusOf(room),
    moves: Array.isArray(room.game?.history) ? room.game.history.length : 0,
    updatedAt: room.updatedAt
  };
}

function buildAdminRoomState(room) {
  return {
    code: room.code,
    name: room.roomName || 'Chess Room',
    visibility: db.normalizeVisibility(room.visibility),
    rev: room.rev,
    round: room.round,
    ready: Boolean(room.whiteHash && room.blackHash),
    seats: {
      w: room.whiteSessionId || (room.whiteHash ? 'white_seat' : null),
      b: room.blackSessionId || (room.blackHash ? 'black_seat' : null)
    },
    game: room.game,
    history: Array.isArray(room.game?.history) ? room.game.history : [],
    updatedAt: room.updatedAt
  };
}

const app = express();
app.set('trust proxy', true);
app.use(express.json({ limit: '24kb' }));

// Global CORS (with stricter allowlist option for /api/admin/*)
app.use('/api/admin', cors({
  origin: adminCorsOrigins,
  methods: ['GET', 'POST', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization'],
  credentials: false
}));
app.use(cors({
  origin: corsOrigins,
  methods: ['GET', 'POST', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization'],
  credentials: false
}));

// Security header for no-store API responses
function noStore(_req, res, next) {
  res.setHeader('Cache-Control', 'no-store');
  next();
}

function requireAdmin(req, res, next) {
  res.setHeader('Cache-Control', 'no-store');
  if (!ADMIN_KEY) {
    return res.status(403).json({ error: 'ADMIN_KEY is not configured on server' });
  }
  const key = extractAdminKey(req);
  if (!timingSafeKeyEqual(key, ADMIN_KEY)) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  next();
}

// Health check for cloud hosts (Render / Railway / uptime ping)
app.get('/health', noStore, (_req, res) => {
  res.json({
    ok: true,
    service: '3d-chess-online',
    database: db.hasCloudDb ? 'postgres' : 'memory',
    adminConfigured: Boolean(ADMIN_KEY),
    time: new Date().toISOString()
  });
});

// Cloud Save / Load API for offline 2-player matches (persisted in Neon PostgreSQL)
app.post('/api/save', noStore, async (req, res) => {
  try {
    const { slotId, game } = req.body || {};
    if (!SLOT_RE.test(String(slotId || ''))) return res.status(400).json({ error: 'Invalid slot ID' });
    if (!game || !Array.isArray(game.board) || game.board.length !== 64) {
      return res.status(400).json({ error: 'Invalid game state' });
    }
    await db.saveOfflineGame(slotId, game);
    res.json({ ok: true, database: db.hasCloudDb ? 'postgres' : 'memory' });
  } catch (err) {
    console.error('[Cloud save error]', err);
    res.status(500).json({ error: 'Failed to save game' });
  }
});

app.get('/api/save/:slotId', noStore, async (req, res) => {
  try {
    const { slotId } = req.params;
    if (!SLOT_RE.test(slotId)) return res.status(400).json({ error: 'Invalid slot ID' });
    const saved = await db.loadOfflineGame(slotId);
    if (!saved) return res.json({ found: false });
    res.json({ found: true, game: saved.game, updatedAt: saved.updatedAt });
  } catch (err) {
    console.error('[Cloud load error]', err);
    res.status(500).json({ error: 'Failed to load game' });
  }
});

app.delete('/api/save/:slotId', noStore, async (req, res) => {
  try {
    const { slotId } = req.params;
    if (!SLOT_RE.test(slotId)) return res.status(400).json({ error: 'Invalid slot ID' });
    await db.deleteOfflineGame(slotId);
    res.json({ ok: true });
  } catch (err) {
    console.error('[Cloud delete error]', err);
    res.status(500).json({ error: 'Failed to delete save' });
  }
});

// Per-device persistent settings (e.g., SOUND EFFECTS ON/OFF)
app.post('/api/settings', noStore, async (req, res) => {
  try {
    const { deviceId, settings } = req.body || {};
    if (!isValidDeviceId(deviceId)) return res.status(400).json({ error: 'Invalid device ID' });
    if (!settings || typeof settings !== 'object') return res.status(400).json({ error: 'Invalid settings' });
    const saved = await db.saveDeviceSettings(deviceId.trim(), settings);
    res.json({ ok: true, settings: saved.settings, updatedAt: saved.updatedAt, database: db.hasCloudDb ? 'postgres' : 'memory' });
  } catch (err) {
    console.error('[Settings save error]', err);
    res.status(500).json({ error: 'Failed to save settings' });
  }
});

app.get('/api/settings/:deviceId', noStore, async (req, res) => {
  try {
    const { deviceId } = req.params;
    if (!isValidDeviceId(deviceId)) return res.status(400).json({ error: 'Invalid device ID' });
    const saved = await db.getDeviceSettings(deviceId.trim());
    if (!saved) return res.json({ found: false });
    res.json({ found: true, settings: saved.settings, updatedAt: saved.updatedAt });
  } catch (err) {
    console.error('[Settings load error]', err);
    res.status(500).json({ error: 'Failed to load settings' });
  }
});

// Serve frontend game (strictly separate from standalone admin.html)
const publicDir = path.join(__dirname, 'public');
if (fs.existsSync(publicDir)) {
  app.use(express.static(publicDir, {
    setHeaders: (res, filePath) => {
      if (filePath.endsWith('.html') || filePath.endsWith('sw.js')) {
        res.setHeader('Cache-Control', 'no-cache');
      }
    }
  }));
}
app.get('/', (_req, res) => {
  const pubIndex = path.join(publicDir, 'index.html');
  const rootIndex = path.join(__dirname, 'index.html');
  if (fs.existsSync(pubIndex)) return res.sendFile(pubIndex);
  if (fs.existsSync(rootIndex)) return res.sendFile(rootIndex);
  return res.status(404).send('3D Chess client file missing.');
});

const server = http.createServer(app);
const io = new Server(server, {
  cors: {
    origin: '*',
    methods: ['GET', 'POST', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization']
  },
  pingInterval: 25000,
  pingTimeout: 60000,
  maxHttpBufferSize: 1e5
});

// Live tracking maps
// presence: Map<code, { w: Set<socketId>, b: Set<socketId> }>
const presence = new Map();
// players: Map<socketId, playerRecord>
const players = new Map();
// kickedHashes: Map<code, Set<tokenHash>> (invalidated kicked seats)
const kickedHashes = new Map();
// emptyRoomTimers: Map<code, Timeout> (auto-cleanup ghost rooms once empty)
const emptyRoomTimers = new Map();
// offlineMatches: Map<socketId, offlineRoomRecord> (live read-only mirror for online visitors playing PLAY OFFLINE)
const offlineMatches = new Map();
// Per-room async mutex
const roomLocks = new Map();

function makeOfflineCode(seed) {
  const digest = crypto.createHash('sha256').update(String(seed)).digest();
  let out = 'F';
  for (let i = 0; i < 5; i++) out += CODE_CHARS[digest[i] % CODE_CHARS.length];
  return out;
}

function findOfflineByCode(code) {
  for (const r of offlineMatches.values()) {
    if (r.code === code) return r;
  }
  return null;
}

function buildOfflineAdminRoomState(r) {
  return {
    code: r.code,
    name: r.name,
    visibility: 'PRIVATE',
    rev: r.rev,
    round: 1,
    ready: true,
    seats: { w: r.seatInfo, b: r.seatInfo },
    game: r.game,
    history: Array.isArray(r.game?.history) ? r.game.history : [],
    updatedAt: r.updatedAt
  };
}

function cancelEmptyRoomTimer(code) {
  const entry = emptyRoomTimers.get(code);
  if (entry) {
    clearTimeout(entry.timer || entry);
    if (entry.hideTimer) clearTimeout(entry.hideTimer);
    emptyRoomTimers.delete(code);
  }
}

async function scheduleEmptyRoomCleanup(code) {
  cancelEmptyRoomTimer(code);
  const room = await db.getRoom(code).catch(() => null);
  if (!room) return;
  const moves = Array.isArray(room.game?.history) ? room.game.history.length : 0;
  // 25s grace for empty 0-move/waiting/finished rooms; 2 min grace for in-progress games (allows mobile reconnects)
  const delayMs = (!room.game?.result && moves > 0 && room.whiteHash && room.blackHash)
    ? 120000
    : 25000;

  const since = Date.now();
  const hideTimer = setTimeout(() => {
    const info = emptyRoomTimers.get(code);
    if (info && info.since === since) {
      scheduleAdminOverview();
      schedulePublicRoomsUpdate();
    }
  }, 10500);
  if (hideTimer.unref) hideTimer.unref();

  const timer = setTimeout(async () => {
    emptyRoomTimers.delete(code);
    const live = presence.get(code);
    if (live && (live.w.size > 0 || live.b.size > 0)) return;
    await withRoomLock(code, async () => {
      const stillLive = presence.get(code);
      if (stillLive && (stillLive.w.size > 0 || stillLive.b.size > 0)) return;
      const cur = await db.getRoom(code).catch(() => null);
      if (!cur) return;
      const wasPublic = db.normalizeVisibility(cur.visibility) === 'PUBLIC';
      await db.deleteRoom(code).catch(() => {});
      kickedHashes.delete(code);
      presence.delete(code);
      io.to('watch:' + code).emit('admin:alert', { type: 'info', message: `Room ${code} expired (empty)` });
      scheduleAdminOverview();
      if (wasPublic) schedulePublicRoomsUpdate();
    });
  }, delayMs);
  if (timer.unref) timer.unref();
  emptyRoomTimers.set(code, { timer, hideTimer, since });
}

function withRoomLock(code, fn) {
  const prev = roomLocks.get(code) || Promise.resolve();
  const next = prev.then(fn, fn);
  roomLocks.set(code, next.finally(() => {
    if (roomLocks.get(code) === next) roomLocks.delete(code);
  }));
  return next;
}

function getPresence(code) {
  if (!presence.has(code)) presence.set(code, { w: new Set(), b: new Set() });
  return presence.get(code);
}

function findPlayerBySessionId(sessionId) {
  for (const p of players.values()) {
    if (p.sessionId === sessionId) return p;
  }
  return null;
}

function findPlayersByDeviceOrSession(deviceId, sessionId) {
  const list = [];
  for (const p of players.values()) {
    if ((deviceId && p.deviceId === deviceId) || (sessionId && p.sessionId === sessionId)) {
      list.push(p);
    }
  }
  return list;
}

function sanitizePlayerForAdmin(p, roomMap) {
  const r = p.code ? roomMap.get(p.code) : null;
  let status = 'Lobby';
  if (r) {
    const rs = roomStatusOf(r);
    status = rs === 'playing' ? 'Playing' : rs === 'waiting' ? 'Waiting' : 'Finished';
  }
  return {
    sessionId: p.sessionId,
    deviceId: p.deviceId || p.sessionId,
    clientInfo: p.clientInfo,
    code: p.code || '',
    seat: p.seat || '',
    status,
    ping: Number.isFinite(p.ping) ? p.ping : null,
    location: p.location || { city: '', country: '' },
    connectedAt: p.connectedAt,
    lastActiveAt: p.lastActiveAt
  };
}

const STATUS_RANK = { Playing: 4, Waiting: 3, Finished: 2, Lobby: 1 };

function deduplicatePlayers(list) {
  const byDevice = new Map();
  for (const p of list) {
    const key = p.deviceId || p.sessionId;
    const prev = byDevice.get(key);
    if (!prev) {
      byDevice.set(key, p);
      continue;
    }
    const curRank = STATUS_RANK[p.status] || 0;
    const prevRank = STATUS_RANK[prev.status] || 0;
    if (curRank > prevRank || (curRank === prevRank && (p.lastActiveAt || 0) >= (prev.lastActiveAt || 0))) {
      byDevice.set(key, {
        ...p,
        ping: p.ping != null ? p.ping : prev.ping,
        location: (p.location?.city || p.location?.country) ? p.location : prev.location
      });
    }
  }
  return Array.from(byDevice.values());
}

function roomSeatPing(room, playerList) {
  let maxPing = null;
  for (const p of playerList) {
    if (p.code === room.code && Number.isFinite(p.ping)) {
      maxPing = maxPing == null ? p.ping : Math.max(maxPing, p.ping);
    }
  }
  return maxPing;
}

async function buildAdminOverview() {
  const [rawRooms, bans] = await Promise.all([db.listAllRooms(200), db.listBans()]);
  const now = Date.now();
  // Keep rooms with live sockets OR briefly disconnected (<10s grace) so network blips don't flicker 1→0→1
  const rooms = rawRooms.filter((r) => {
    const entry = presence.get(r.code);
    const hasLive = Boolean(entry && (entry.w.size > 0 || entry.b.size > 0));
    if (hasLive) return true;
    const info = emptyRoomTimers.get(r.code);
    if (!info) return false;
    return (now - info.since) < 10000;
  });
  const roomMap = new Map(rooms.map((r) => [r.code, r]));
  const rawPlayerList = Array.from(players.values()).map((p) => sanitizePlayerForAdmin(p, roomMap));
  const playerList = deduplicatePlayers(rawPlayerList);
  const sessionMap = new Map(rawPlayerList.map((p) => [p.sessionId, p]));

  const roomRows = rooms.map((r) => {
    const wInfo = r.whiteSessionId ? sessionMap.get(r.whiteSessionId) : null;
    const bInfo = r.blackSessionId ? sessionMap.get(r.blackSessionId) : null;
    const seatW = wInfo || (r.whiteSessionId ? {
      sessionId: r.whiteSessionId,
      deviceId: r.whiteDeviceId || r.whiteSessionId,
      clientInfo: r.whiteMeta?.clientInfo || { platform: 'PC', os: '', browser: '' },
      location: r.whiteMeta?.location || { city: '', country: '' }
    } : null);
    const seatB = bInfo || (r.blackSessionId ? {
      sessionId: r.blackSessionId,
      deviceId: r.blackDeviceId || r.blackSessionId,
      clientInfo: r.blackMeta?.clientInfo || { platform: 'PC', os: '', browser: '' },
      location: r.blackMeta?.location || { city: '', country: '' }
    } : null);

    return {
      code: r.code,
      name: r.roomName || 'Chess Room',
      visibility: db.normalizeVisibility(r.visibility),
      seats: { w: seatW, b: seatB },
      ready: Boolean(r.whiteHash && r.blackHash),
      rev: r.rev,
      round: r.round,
      status: roomStatusOf(r),
      turn: r.game?.turn || 'w',
      check: Boolean(r.game?.check),
      result: r.game?.result || null,
      moves: Array.isArray(r.game?.history) ? r.game.history.length : 0,
      updatedAt: r.updatedAt,
      ping: roomSeatPing(r, playerList)
    };
  });

  const activeMatches = roomRows.filter((r) => r.status === 'playing').length;
  const waitingRooms = roomRows.filter((r) => r.status === 'waiting').length;

  // Include live PLAY OFFLINE matches (from devices with internet) as PRIVATE read-only spectator rows
  for (const off of offlineMatches.values()) {
    const pLive = players.get(off.socketId);
    if (!pLive) continue;
    const seatObj = {
      sessionId: pLive.sessionId,
      deviceId: pLive.deviceId || pLive.sessionId,
      clientInfo: pLive.clientInfo,
      location: pLive.location || { city: '', country: '' }
    };
    off.seatInfo = seatObj;
    const offStatus = off.game?.result ? 'finished' : 'playing';
    roomRows.push({
      code: off.code,
      name: off.name,
      visibility: 'PRIVATE',
      seats: { w: seatObj, b: seatObj },
      ready: true,
      rev: off.rev,
      round: 1,
      status: offStatus,
      turn: off.game?.turn || 'w',
      check: Boolean(off.game?.check),
      result: off.game?.result || null,
      moves: Array.isArray(off.game?.history) ? off.game.history.length : 0,
      updatedAt: off.updatedAt,
      ping: Number.isFinite(pLive.ping) ? pLive.ping : null
    });
  }

  return {
    stats: {
      onlinePlayers: playerList.length,
      activeMatches: roomRows.filter((r) => r.status === 'playing').length,
      waitingRooms,
      blockedDevices: bans.length
    },
    database: db.hasCloudDb ? 'postgres' : 'memory',
    players: playerList,
    rooms: roomRows,
    bans,
    time: Date.now()
  };
}

let overviewTimer = null;
function scheduleAdminOverview() {
  if (overviewTimer) return;
  overviewTimer = setTimeout(async () => {
    overviewTimer = null;
    try {
      const adminRoom = io.sockets.adapter.rooms.get('admins');
      if (!adminRoom || adminRoom.size === 0) return;
      const snapshot = await buildAdminOverview();
      io.to('admins').emit('admin:overview', snapshot);
    } catch (err) {
      console.error('[admin:overview broadcast error]', err.message);
    }
  }, 180);
}

let roomsUpdateTimer = null;
function schedulePublicRoomsUpdate(immediate=false) {
  if (immediate && roomsUpdateTimer) {
    clearTimeout(roomsUpdateTimer);
    roomsUpdateTimer = null;
  }
  if (roomsUpdateTimer) return;
  roomsUpdateTimer = setTimeout(async () => {
    roomsUpdateTimer = null;
    try {
      const pub = await db.listPublicRooms(100);
      const livePub = pub.filter((r) => {
        const entry = presence.get(r.code);
        return Boolean(entry && (entry.w.size > 0 || entry.b.size > 0)) && !emptyRoomTimers.has(r.code);
      });
      io.to('players').emit('rooms:update', { rooms: livePub.map(publicRoomSummary) });
    } catch (err) {
      console.error('[rooms:update broadcast error]', err.message);
    }
  }, immediate ? 0 : 40);
}

function broadcastPresence(code) {
  const entry = presence.get(code);
  if (!entry) return;
  for (const id of entry.w) io.to(id).emit('presence', entry.b.size > 0);
  for (const id of entry.b) io.to(id).emit('presence', entry.w.size > 0);
}

function broadcastState(room) {
  const entry = presence.get(room.code);
  if (entry) {
    for (const id of entry.w) io.to(id).emit('state', viewFor(room, 'w'));
    for (const id of entry.b) io.to(id).emit('state', viewFor(room, 'b'));
  }
  const watchRoom = io.sockets.adapter.rooms.get('watch:' + room.code);
  if (watchRoom && watchRoom.size > 0) {
    io.to('watch:' + room.code).emit('admin:roomState', buildAdminRoomState(room));
  }
  scheduleAdminOverview();
  if (db.normalizeVisibility(room.visibility) === 'PUBLIC') {
    schedulePublicRoomsUpdate();
  }
}

function attachSocket(socket, code, seat) {
  if (socket.data.code && (socket.data.code !== code || socket.data.seat !== seat)) {
    detachSocket(socket);
  }
  cancelEmptyRoomTimer(code);
  socket.data.code = code;
  socket.data.seat = seat;
  socket.join(code);
  getPresence(code)[seat].add(socket.id);
  const rec = players.get(socket.id);
  if (rec) {
    rec.code = code;
    rec.seat = seat;
    rec.lastActiveAt = Date.now();
  }
  broadcastPresence(code);
  scheduleAdminOverview();
}

function detachSocket(socket) {
  const { code, seat } = socket.data || {};
  if (code && seat) {
    socket.leave(code);
    const entry = presence.get(code);
    if (entry) {
      entry[seat].delete(socket.id);
      if (!entry.w.size && !entry.b.size) {
        presence.delete(code);
        scheduleEmptyRoomCleanup(code);
      } else {
        broadcastPresence(code);
      }
    }
  }
  socket.data.code = null;
  socket.data.seat = null;
  const rec = players.get(socket.id);
  if (rec) {
    rec.code = '';
    rec.seat = '';
    rec.lastActiveAt = Date.now();
  }
  scheduleAdminOverview();
}

// --- Moderation Core (shared by Socket.IO & REST admin routes) ---
async function performKick({ code, seat, sessionId, reason }) {
  const cleanCode = String(code || '').toUpperCase().trim();
  if (!CODE_RE.test(cleanCode)) return { error: 'Invalid room code' };
  if (seat !== 'w' && seat !== 'b') return { error: 'Invalid seat' };
  const safeReason = sanitizeText(reason, 150) || 'Removed by admin';

  return await withRoomLock(cleanCode, async () => {
    const room = await db.getRoom(cleanCode);
    if (!room) return { error: 'Room not found' };

    const targetHash = seat === 'w' ? room.whiteHash : room.blackHash;
    const targetSession = seat === 'w' ? room.whiteSessionId : room.blackSessionId;
    if (!targetHash && !targetSession) return { error: 'Seat is already empty' };
    if (sessionId && targetSession && targetSession !== sessionId) {
      return { error: 'Seat changed. Refresh first.' };
    }

    if (targetHash) {
      if (!kickedHashes.has(cleanCode)) kickedHashes.set(cleanCode, new Set());
      kickedHashes.get(cleanCode).add(targetHash);
    }

    // Emit kicked event and disconnect sockets seated here
    const entry = presence.get(cleanCode);
    const seatIds = entry ? Array.from(entry[seat]) : [];
    for (const sockId of seatIds) {
      const s = io.sockets.sockets.get(sockId);
      if (s) {
        s.emit('admin:kicked', { reason: safeReason });
        detachSocket(s);
        setTimeout(() => s.disconnect(true), 60);
      }
    }

    const updatedRoom = { ...room, vote: null };
    if (seat === 'w') {
      updatedRoom.whiteHash = null;
      updatedRoom.whiteSessionId = null;
      updatedRoom.whiteDeviceId = null;
      updatedRoom.whiteMeta = null;
    } else {
      updatedRoom.blackHash = null;
      updatedRoom.blackSessionId = null;
      updatedRoom.blackDeviceId = null;
      updatedRoom.blackMeta = null;
    }

    const wasPublic = db.normalizeVisibility(room.visibility) === 'PUBLIC';
    if (!updatedRoom.whiteHash && !updatedRoom.blackHash) {
      await db.deleteRoom(cleanCode);
      kickedHashes.delete(cleanCode);
      presence.delete(cleanCode);
      io.to('watch:' + cleanCode).emit('admin:alert', { type: 'info', message: `Room ${cleanCode} closed (empty)` });
    } else {
      const saved = await db.saveRoom(updatedRoom, room.rev);
      if (!saved) return { error: 'Room state changed, retry' };
      broadcastState(saved);
      broadcastPresence(cleanCode);
    }

    scheduleAdminOverview();
    if (wasPublic) schedulePublicRoomsUpdate();
    return { ok: true };
  });
}

async function performBan({ deviceId, sessionId, code, reason, duration }) {
  let targetDevice = String(deviceId || '').trim();
  const targetPlayer = (sessionId ? findPlayerBySessionId(sessionId) : null) ||
    (targetDevice ? findPlayersByDeviceOrSession(targetDevice, '')[0] : null);

  if (!targetDevice && targetPlayer) targetDevice = targetPlayer.deviceId || targetPlayer.sessionId;
  if (!isValidDeviceId(targetDevice)) return { error: 'Invalid device ID' };

  const safeDuration = ['24h', '7d', 'permanent'].includes(duration) ? duration : '24h';
  const safeReason = sanitizeText(reason, 150) || 'Blocked by admin';

  await db.createBan({
    deviceId: targetDevice,
    maskedIp: targetPlayer?.maskedIp || '',
    location: targetPlayer?.location || null,
    reason: safeReason,
    duration: safeDuration,
    bannedBy: 'Admin'
  });

  // Remove and disconnect ALL matching live player sockets (including lobby)
  const affected = findPlayersByDeviceOrSession(targetDevice, sessionId);
  for (const rec of affected) {
    const sock = io.sockets.sockets.get(rec.socketId);
    const activeCode = rec.code || code;
    const activeSeat = rec.seat;
    if (activeCode && (activeSeat === 'w' || activeSeat === 'b')) {
      await performKick({ code: activeCode, seat: activeSeat, sessionId: rec.sessionId, reason: safeReason }).catch(() => {});
    }
    if (sock) {
      sock.emit('admin:banned', { reason: safeReason });
      detachSocket(sock);
      setTimeout(() => sock.disconnect(true), 60);
    }
  }

  scheduleAdminOverview();
  return { ok: true };
}

async function performUnban({ deviceId }) {
  const target = String(deviceId || '').trim();
  if (!isValidDeviceId(target)) return { error: 'Invalid device ID' };
  const removed = await db.removeBan(target);
  if (!removed) return { error: 'Block no longer exists' };
  scheduleAdminOverview();
  return { ok: true };
}

async function performCloseRoom({ code, reason }) {
  const cleanCode = String(code || '').toUpperCase().trim();
  if (!CODE_RE.test(cleanCode)) return { error: 'Invalid room code' };
  const safeReason = sanitizeText(reason, 150) || 'Room closed by admin';

  const off = findOfflineByCode(cleanCode);
  if (off) {
    offlineMatches.delete(off.socketId);
    io.to('watch:' + cleanCode).emit('admin:alert', { type: 'info', message: `Offline match ${cleanCode} removed` });
    scheduleAdminOverview();
    return { ok: true };
  }

  return await withRoomLock(cleanCode, async () => {
    const room = await db.getRoom(cleanCode);
    if (!room) return { error: 'Room already closed' };

    const wasPublic = db.normalizeVisibility(room.visibility) === 'PUBLIC';
    const entry = presence.get(cleanCode);
    if (entry) {
      for (const sockId of [...entry.w, ...entry.b]) {
        const s = io.sockets.sockets.get(sockId);
        if (s) {
          s.emit('room:closed', { reason: safeReason });
          s.emit('admin:kicked', { reason: safeReason });
          detachSocket(s);
          setTimeout(() => s.disconnect(true), 60);
        }
      }
      presence.delete(cleanCode);
    }

    await db.deleteRoom(cleanCode);
    cancelEmptyRoomTimer(cleanCode);
    kickedHashes.delete(cleanCode);
    io.to('watch:' + cleanCode).emit('admin:alert', { type: 'info', message: `Room ${cleanCode} closed` });
    scheduleAdminOverview();
    if (wasPublic) schedulePublicRoomsUpdate();
    return { ok: true };
  });
}

// --- Admin REST API Endpoints ---
app.get('/api/admin/overview', requireAdmin, async (_req, res) => {
  try {
    res.json(await buildAdminOverview());
  } catch (err) {
    console.error('[Admin overview error]', err);
    res.status(500).json({ error: 'Failed to load overview' });
  }
});

app.get('/api/admin/room/:code', requireAdmin, async (req, res) => {
  try {
    const code = String(req.params.code || '').toUpperCase().trim();
    if (!CODE_RE.test(code)) return res.status(400).json({ error: 'Invalid room code' });
    const off = findOfflineByCode(code);
    if (off) return res.json(buildOfflineAdminRoomState(off));
    const room = await db.getRoom(code);
    if (!room) return res.status(404).json({ error: 'Room not found' });
    res.json(buildAdminRoomState(room));
  } catch (err) {
    console.error('[Admin room error]', err);
    res.status(500).json({ error: 'Failed to load room' });
  }
});

app.post('/api/admin/kick', requireAdmin, async (req, res) => {
  try {
    const result = await performKick(req.body || {});
    if (result.error) return res.status(409).json(result);
    res.json(result);
  } catch (err) {
    console.error('[Admin kick error]', err);
    res.status(500).json({ error: 'Kick failed' });
  }
});

app.post('/api/admin/ban', requireAdmin, async (req, res) => {
  try {
    const result = await performBan(req.body || {});
    if (result.error) return res.status(400).json(result);
    res.json(result);
  } catch (err) {
    console.error('[Admin ban error]', err);
    res.status(500).json({ error: 'Ban failed' });
  }
});

app.delete('/api/admin/ban/:deviceId', requireAdmin, async (req, res) => {
  try {
    const result = await performUnban({ deviceId: req.params.deviceId });
    if (result.error) return res.status(404).json(result);
    res.json(result);
  } catch (err) {
    console.error('[Admin unban error]', err);
    res.status(500).json({ error: 'Unban failed' });
  }
});

app.post('/api/admin/room/:code/close', requireAdmin, async (req, res) => {
  try {
    const result = await performCloseRoom({ code: req.params.code, reason: req.body?.reason });
    if (result.error) return res.status(404).json(result);
    res.json(result);
  } catch (err) {
    console.error('[Admin close room error]', err);
    res.status(500).json({ error: 'Close room failed' });
  }
});

// --- Socket.IO Auth Isolation (Admin vs Player) ---
io.use((socket, next) => {
  const auth = socket.handshake.auth || {};
  const hasAdminAuth = Object.prototype.hasOwnProperty.call(auth, 'adminKey');
  if (hasAdminAuth) {
    if (!ADMIN_KEY) {
      const err = new Error('Forbidden: ADMIN_KEY not configured');
      err.data = { status: 403 };
      return next(err);
    }
    if (!timingSafeKeyEqual(auth.adminKey, ADMIN_KEY)) {
      const err = new Error('Unauthorized: invalid key');
      err.data = { status: 401 };
      return next(err);
    }
    socket.data.isAdmin = true;
    return next();
  }
  socket.data.isAdmin = false;
  next();
});

function registerAdminHandlers(socket) {
  socket.join('admins');

  socket.on('admin:subscribe', async (_payload, ack) => {
    try {
      const snapshot = await buildAdminOverview();
      if (typeof ack === 'function') ack(snapshot);
      else socket.emit('admin:overview', snapshot);
    } catch (err) {
      if (typeof ack === 'function') ack({ error: 'Failed to load overview' });
    }
  });

  socket.on('admin:watch', async (payload, ack) => {
    const reply = (obj) => { if (typeof ack === 'function') ack(obj); };
    try {
      const code = String(payload?.code || '').toUpperCase().trim();
      if (!CODE_RE.test(code)) return reply({ error: 'Invalid room code' });
      const off = findOfflineByCode(code);
      if (off) {
        socket.join('watch:' + code);
        return reply({ data: buildOfflineAdminRoomState(off) });
      }
      const room = await db.getRoom(code);
      if (!room) return reply({ error: 'Room not found' });
      socket.join('watch:' + code);
      const state = buildAdminRoomState(room);
      reply({ data: state });
    } catch (err) {
      reply({ error: 'Failed to watch room' });
    }
  });

  socket.on('admin:unwatch', (payload) => {
    const code = String(payload?.code || '').toUpperCase().trim();
    if (CODE_RE.test(code)) socket.leave('watch:' + code);
  });

  socket.on('admin:kick', async (payload, ack) => {
    const reply = (obj) => { if (typeof ack === 'function') ack(obj); };
    try { reply(await performKick(payload || {})); }
    catch { reply({ error: 'Kick failed' }); }
  });

  socket.on('admin:ban', async (payload, ack) => {
    const reply = (obj) => { if (typeof ack === 'function') ack(obj); };
    try { reply(await performBan(payload || {})); }
    catch { reply({ error: 'Ban failed' }); }
  });

  socket.on('admin:unban', async (payload, ack) => {
    const reply = (obj) => { if (typeof ack === 'function') ack(obj); };
    try { reply(await performUnban(payload || {})); }
    catch { reply({ error: 'Unban failed' }); }
  });

  socket.on('admin:closeRoom', async (payload, ack) => {
    const reply = (obj) => { if (typeof ack === 'function') ack(obj); };
    try { reply(await performCloseRoom(payload || {})); }
    catch { reply({ error: 'Close room failed' }); }
  });
}

io.on('connection', (socket) => {
  // Strictly isolate admin sockets from player actions
  if (socket.data.isAdmin) {
    registerAdminHandlers(socket);
    return;
  }

  // Register connected player record (seed deviceId/clientInfo from handshake auth if provided)
  const hsAuth = socket.handshake.auth || {};
  const rawIp = normalizeIp(
    socket.handshake.headers['x-forwarded-for'] || socket.handshake.address
  );
  const ua = socket.handshake.headers['user-agent'] || '';
  const initialClientInfo = sanitizeClientInfo(hsAuth.clientInfo, ua);
  const initialDeviceId = isValidDeviceId(hsAuth.deviceId) ? hsAuth.deviceId.trim() : '';
  const sessionId = makeSessionId();
  const now = Date.now();

  const rec = {
    socketId: socket.id,
    sessionId,
    deviceId: initialDeviceId,
    clientInfo: initialClientInfo,
    code: '',
    seat: '',
    ping: null,
    location: { city: '', country: '' },
    maskedIp: maskIp(rawIp),
    connectedAt: now,
    lastActiveAt: now
  };
  players.set(socket.id, rec);
  socket.join('players');
  scheduleAdminOverview();

  // Immediately reject banned devices on connect handshake
  if (initialDeviceId) {
    db.getActiveBan(initialDeviceId).then((ban) => {
      if (ban && players.has(socket.id)) {
        socket.emit('admin:banned', { reason: ban.reason || 'Blocked by admin' });
        detachSocket(socket);
        players.delete(socket.id);
        setTimeout(() => socket.disconnect(true), 60);
        scheduleAdminOverview();
      }
    }).catch(() => {});
  }

  // Best-effort server-side geolocation (non-blocking)
  lookupGeo(rawIp).then((loc) => {
    if (!players.has(socket.id)) return;
    rec.location = loc;
    scheduleAdminOverview();
  }).catch(() => {});

  // Measure real ping/pong RTT automatically
  let pingSentAt = 0;
  socket.conn.on('packetCreate', (packet) => {
    if (packet.type === 'ping') pingSentAt = Date.now();
  });
  socket.conn.on('packet', (packet) => {
    if (packet.type === 'pong' && pingSentAt) {
      rec.ping = Math.max(1, Date.now() - pingSentAt);
      pingSentAt = 0;
    }
  });

  function updatePlayerMeta(payload) {
    if (payload?.deviceId && isValidDeviceId(payload.deviceId)) {
      rec.deviceId = payload.deviceId.trim();
    }
    if (payload?.clientInfo) {
      rec.clientInfo = sanitizeClientInfo(payload.clientInfo, ua);
    }
    rec.lastActiveAt = Date.now();
  }

  async function checkBan(deviceId) {
    const id = deviceId || rec.deviceId;
    if (id) {
      const ban = await db.getActiveBan(id);
      if (ban) return ban;
    }
    const bySession = await db.getActiveBan(rec.sessionId);
    return bySession || null;
  }

  socket.on('latency', (cb) => {
    rec.lastActiveAt = Date.now();
    if (typeof cb === 'function') cb();
  });

  // Live read-only mirror for PLAY OFFLINE matches (only when player device has internet)
  socket.on('offline:sync', (payload) => {
    try {
      const game = payload?.game;
      if (!game || !Array.isArray(game.board) || game.board.length !== 64) return;
      rec.lastActiveAt = Date.now();
      const prev = offlineMatches.get(socket.id);
      const code = prev?.code || makeOfflineCode(rec.deviceId || rec.sessionId);
      const seatInfo = {
        sessionId: rec.sessionId,
        deviceId: rec.deviceId || rec.sessionId,
        clientInfo: rec.clientInfo,
        location: rec.location || { city: '', country: '' }
      };
      const next = {
        socketId: socket.id,
        code,
        name: 'Offline Match',
        rev: (prev?.rev || 0) + 1,
        game,
        seatInfo,
        updatedAt: Date.now()
      };
      offlineMatches.set(socket.id, next);
      const watchRoom = io.sockets.adapter.rooms.get('watch:' + code);
      if (watchRoom && watchRoom.size > 0) {
        io.to('watch:' + code).emit('admin:roomState', buildOfflineAdminRoomState(next));
      }
      scheduleAdminOverview();
    } catch {}
  });

  socket.on('offline:end', () => {
    const prev = offlineMatches.get(socket.id);
    if (!prev) return;
    offlineMatches.delete(socket.id);
    io.to('watch:' + prev.code).emit('admin:alert', { type: 'info', message: `Offline match ${prev.code} ended` });
    scheduleAdminOverview();
  });

  socket.on('request', async (payload, ack) => {
    const reply = (obj) => { if (typeof ack === 'function') ack(obj); };
    try {
      if (!payload || typeof payload !== 'object') return reply({ error: 'Invalid request' });
      const { type } = payload;
      updatePlayerMeta(payload);

      // Active ban enforcement on ALL player requests
      const activeBan = await checkBan(rec.deviceId);
      if (activeBan) {
        socket.emit('admin:banned', { reason: activeBan.reason || 'Blocked by admin' });
        reply({ error: 'banned' });
        setTimeout(() => socket.disconnect(true), 60);
        return;
      }

      if (type === 'listRooms') {
        const pub = await db.listPublicRooms(100);
        const livePub = pub.filter((r) => {
          const entry = presence.get(r.code);
          return Boolean(entry && (entry.w.size > 0 || entry.b.size > 0)) && !emptyRoomTimers.has(r.code);
        });
        return reply({ rooms: livePub.map(publicRoomSummary) });
      }

      if (type === 'create') {
        const token = payload.token;
        if (typeof token !== 'string' || !TOKEN_RE.test(token)) {
          return reply({ error: 'Invalid session' });
        }
        // Clean up any prior empty waiting room created by this same device so 1 player never spawns duplicate public rooms
        if (rec.deviceId) {
          const existingRooms = await db.listAllRooms(200);
          for (const old of existingRooms) {
            if (old.whiteDeviceId === rec.deviceId && !old.blackHash && (!old.game?.history || old.game.history.length === 0)) {
              await db.deleteRoom(old.code).catch(() => {});
              cancelEmptyRoomTimer(old.code);
              kickedHashes.delete(old.code);
              presence.delete(old.code);
            }
          }
        }
        if (socket.data.code) detachSocket(socket);

        const roomName = db.normalizeRoomName(payload.roomName);
        const visibility = db.normalizeVisibility(payload.visibility);
        let room = null;
        for (let attempt = 0; attempt < 12; attempt++) {
          const code = makeCode();
          room = await db.createRoom(code, token, initial(), {
            roomName,
            visibility,
            sessionId: rec.sessionId,
            deviceId: rec.deviceId || rec.sessionId,
            clientMeta: { clientInfo: rec.clientInfo, location: rec.location }
          });
          if (room) break;
        }
        if (!room) return reply({ error: 'Try again later' });
        attachSocket(socket, room.code, 'w');
        if (visibility === 'PUBLIC') schedulePublicRoomsUpdate(true);
        return reply({ state: viewFor(room, 'w'), peer: false });
      }

      if (type === 'join') {
        const code = String(payload.code || '').toUpperCase().trim();
        const token = payload.token;
        if (!CODE_RE.test(code)) return reply({ error: 'Invalid code' });
        if (typeof token !== 'string' || !TOKEN_RE.test(token)) {
          return reply({ error: 'Invalid session' });
        }
        const tokenHash = db.hashToken(token);
        if (kickedHashes.get(code)?.has(tokenHash)) {
          return reply({ error: 'kicked' });
        }

        return await withRoomLock(code, async () => {
          let room = await db.getRoom(code);
          if (!room) return reply({ error: 'Room not found or expired' });

          let seat = seatFor(room, tokenHash);
          if (!seat) {
            if (!room.blackHash) {
              seat = 'b';
            } else if (!room.whiteHash) {
              seat = 'w';
            } else {
              return reply({ error: 'Room is full' });
            }

            const patch = seat === 'b'
              ? {
                  blackHash: tokenHash,
                  blackSessionId: rec.sessionId,
                  blackDeviceId: rec.deviceId || rec.sessionId,
                  blackMeta: { clientInfo: rec.clientInfo, location: rec.location }
                }
              : {
                  whiteHash: tokenHash,
                  whiteSessionId: rec.sessionId,
                  whiteDeviceId: rec.deviceId || rec.sessionId,
                  whiteMeta: { clientInfo: rec.clientInfo, location: rec.location }
                };

            const updated = await db.saveRoom({ ...room, ...patch }, room.rev);
            if (!updated) return reply({ error: 'Room state changed, retry' });
            room = updated;
            attachSocket(socket, room.code, seat);
            broadcastState(room);
            return reply({ state: viewFor(room, seat), peer: Boolean(room.whiteHash && room.blackHash) });
          }

          // Reconnect: keep public metadata fresh
          const metaPatch = seat === 'w'
            ? { whiteSessionId: rec.sessionId, whiteDeviceId: rec.deviceId || room.whiteDeviceId || rec.sessionId, whiteMeta: { clientInfo: rec.clientInfo, location: rec.location } }
            : { blackSessionId: rec.sessionId, blackDeviceId: rec.deviceId || room.blackDeviceId || rec.sessionId, blackMeta: { clientInfo: rec.clientInfo, location: rec.location } };
          const updated = await db.saveRoom({ ...room, ...metaPatch }, room.rev);
          if (updated) room = updated;

          attachSocket(socket, room.code, seat);
          broadcastPresence(room.code);
          return reply({ state: viewFor(room, seat), peer: Boolean(room.whiteHash && room.blackHash) });
        });
      }

      // All gameplay actions require an attached socket & valid room
      const { code, seat } = socket.data || {};
      if (!code || !seat) return reply({ error: 'Invalid session' });

      return await withRoomLock(code, async () => {
        let room = await db.getRoom(code);
        if (!room) return reply({ error: 'Room closed' });

        if (payload.rev != null && Number(payload.rev) !== room.rev) {
          return reply({ state: viewFor(room, seat) });
        }

        if (type === 'move' || type === 'claim') {
          if (!(room.whiteHash && room.blackHash)) return reply({ error: 'Waiting for opponent' });
          if (room.game.turn !== seat) return reply({ error: 'Not your turn' });
          if (room.game.result) return reply({ error: 'Game over' });

          let nextGame;
          try {
            nextGame = type === 'claim'
              ? claimDraw(room.game, payload.move || undefined)
              : play(room.game, payload.move);
          } catch (err) {
            return reply({ error: err.message || 'Illegal move' });
          }

          const updated = await db.saveRoom({ ...room, game: nextGame, vote: null }, room.rev);
          if (!updated) return reply({ error: 'Sync conflict, retry' });
          room = updated;
          broadcastState(room);
          return reply({ state: viewFor(room, seat) });
        }

        if (type === 'rematch') {
          if (!(room.whiteHash && room.blackHash)) return reply({ error: 'Waiting for opponent' });
          let nextRoom;
          if (room.vote && room.vote !== seat) {
            // Swap colors + seat metadata cleanly for round + 1
            nextRoom = {
              ...room,
              whiteHash: room.blackHash,
              blackHash: room.whiteHash,
              whiteSessionId: room.blackSessionId,
              blackSessionId: room.whiteSessionId,
              whiteDeviceId: room.blackDeviceId,
              blackDeviceId: room.whiteDeviceId,
              whiteMeta: room.blackMeta,
              blackMeta: room.whiteMeta,
              round: room.round + 1,
              vote: null,
              game: initial()
            };
            const updated = await db.saveRoom(nextRoom, room.rev);
            if (!updated) return reply({ error: 'Sync conflict, retry' });
            room = updated;
            const entry = presence.get(room.code);
            if (entry) {
              const oldW = entry.w;
              const oldB = entry.b;
              entry.w = oldB;
              entry.b = oldW;
              for (const id of entry.w) {
                const s = io.sockets.sockets.get(id);
                if (s) s.data.seat = 'w';
                const p = players.get(id);
                if (p) p.seat = 'w';
              }
              for (const id of entry.b) {
                const s = io.sockets.sockets.get(id);
                if (s) s.data.seat = 'b';
                const p = players.get(id);
                if (p) p.seat = 'b';
              }
            }
            broadcastState(room);
            broadcastPresence(room.code);
            return reply({ state: viewFor(room, socket.data.seat) });
          }

          const updated = await db.saveRoom({ ...room, vote: seat }, room.rev);
          if (!updated) return reply({ error: 'Sync conflict, retry' });
          room = updated;
          broadcastState(room);
          return reply({ state: viewFor(room, seat) });
        }

        return reply({ error: 'Unknown action' });
      });
    } catch (err) {
      console.error('[Socket request error]', err);
      return reply({ error: 'Server error' });
    }
  });

  socket.on('disconnect', () => {
    const prevOff = offlineMatches.get(socket.id);
    if (prevOff) offlineMatches.delete(socket.id);
    detachSocket(socket);
    players.delete(socket.id);
    scheduleAdminOverview();
  });
});

let cleanupTimer = null;

async function startServer() {
  await db.initDb();
  cleanupTimer = setInterval(async () => {
    db.cleanupExpiredRooms().catch((e) => console.error('[DB cleanup error]', e));
    db.pruneExpiredBans().catch((e) => console.error('[DB ban prune error]', e));
    // Also sweep any orphaned DB rooms that have zero live sockets (e.g. after server restart)
    try {
      const all = await db.listAllRooms(200);
      const staleCutoff = Date.now() - 10 * 60 * 1000;
      for (const r of all) {
        const entry = presence.get(r.code);
        const hasLive = Boolean(entry && (entry.w.size > 0 || entry.b.size > 0));
        if (!hasLive && !emptyRoomTimers.has(r.code) && r.updatedAt < staleCutoff) {
          await db.deleteRoom(r.code).catch(() => {});
        }
      }
      scheduleAdminOverview();
    } catch {}
  }, 60 * 1000);

  server.listen(PORT, '0.0.0.0', () => {
    console.log(`[3D Chess] Live server listening on http://localhost:${PORT}`);
    console.log(`[3D Chess] Mode: ${db.hasCloudDb ? 'Cloud PostgreSQL (24/7 persistent)' : 'In-memory local test mode'}`);
    console.log(`[3D Chess] Admin panel auth: ${ADMIN_KEY ? 'CONFIGURED' : 'DISABLED (set ADMIN_KEY in env)'}`);
  });
}

process.on('SIGINT', async () => {
  clearInterval(cleanupTimer);
  await db.closeDb();
  process.exit(0);
});

process.on('SIGTERM', async () => {
  clearInterval(cleanupTimer);
  await db.closeDb();
  process.exit(0);
});

startServer().catch((err) => {
  console.error('[Fatal startup error]', err);
  process.exit(1);
});
