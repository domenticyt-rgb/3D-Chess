const { Pool } = require('pg');
const crypto = require('crypto');

const hashToken = (token) =>
  crypto.createHash('sha256').update(String(token)).digest('hex');

const hasCloudDb = Boolean(process.env.DATABASE_URL && process.env.DATABASE_URL.trim());
const ttlHours = Math.max(1, Number(process.env.ROOM_TTL_HOURS || 24));

let pool = null;
const memory = new Map();
const memorySaves = new Map();
const memoryBans = new Map();
const memorySettings = new Map();

function normalizeVisibility(v) {
  return String(v || '').toUpperCase() === 'PUBLIC' ? 'PUBLIC' : 'PRIVATE';
}

function normalizeRoomName(name) {
  const cleaned = String(name || '')
    .replace(/[\u0000-\u001F\u007F\u202A-\u202E\u2066-\u2069]/g, '')
    .trim()
    .slice(0, 24);
  return cleaned || 'Chess Room';
}

function parseJson(val, fallback = null) {
  if (val == null) return fallback;
  if (typeof val === 'string') {
    try { return JSON.parse(val); } catch { return fallback; }
  }
  return val;
}

function sanitizeRoomRow(row) {
  if (!row) return null;
  return {
    code: row.code,
    rev: Number(row.rev),
    round: Number(row.round),
    whiteHash: row.white_hash || null,
    blackHash: row.black_hash || null,
    whiteSessionId: row.white_session_id || null,
    blackSessionId: row.black_session_id || null,
    whiteDeviceId: row.white_device_id || null,
    blackDeviceId: row.black_device_id || null,
    whiteMeta: parseJson(row.white_meta, null),
    blackMeta: parseJson(row.black_meta, null),
    roomName: row.room_name || 'Chess Room',
    visibility: normalizeVisibility(row.visibility),
    vote: row.vote || null,
    game: parseJson(row.game_json, {}),
    createdAt: row.created_at ? new Date(row.created_at).getTime() : Date.now(),
    updatedAt: row.updated_at ? new Date(row.updated_at).getTime() : Date.now()
  };
}

function sanitizeBanRow(row) {
  if (!row) return null;
  return {
    deviceId: row.device_id,
    maskedIp: row.masked_ip || '',
    location: parseJson(row.location_json, null),
    reason: row.reason || '',
    bannedAt: row.banned_at ? new Date(row.banned_at).getTime() : Date.now(),
    expiresAt: row.expires_at ? new Date(row.expires_at).getTime() : null,
    bannedBy: row.banned_by || 'Admin'
  };
}

async function initDb() {
  if (!hasCloudDb) {
    console.log('[DB] DATABASE_URL not set -> using in-memory store (local test mode).');
    return { mode: 'memory' };
  }

  pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: process.env.PGSSLMODE === 'disable' ? false : { rejectUnauthorized: false },
    max: 10,
    idleTimeoutMillis: 30000
  });

  await pool.query(`
    CREATE TABLE IF NOT EXISTS chess_rooms (
      code VARCHAR(6) PRIMARY KEY,
      rev INTEGER NOT NULL DEFAULT 1,
      round INTEGER NOT NULL DEFAULT 1,
      white_hash VARCHAR(64),
      black_hash VARCHAR(64),
      vote VARCHAR(1),
      game_json JSONB NOT NULL,
      room_name VARCHAR(64) NOT NULL DEFAULT 'Chess Room',
      visibility VARCHAR(10) NOT NULL DEFAULT 'PRIVATE',
      white_session_id VARCHAR(64),
      black_session_id VARCHAR(64),
      white_device_id VARCHAR(128),
      black_device_id VARCHAR(128),
      white_meta JSONB,
      black_meta JSONB,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

  // Backward-compatible migrations for existing Neon tables
  const migrations = [
    `ALTER TABLE chess_rooms ALTER COLUMN white_hash DROP NOT NULL`,
    `ALTER TABLE chess_rooms ADD COLUMN IF NOT EXISTS room_name VARCHAR(64) NOT NULL DEFAULT 'Chess Room'`,
    `ALTER TABLE chess_rooms ADD COLUMN IF NOT EXISTS visibility VARCHAR(10) NOT NULL DEFAULT 'PRIVATE'`,
    `ALTER TABLE chess_rooms ADD COLUMN IF NOT EXISTS white_session_id VARCHAR(64)`,
    `ALTER TABLE chess_rooms ADD COLUMN IF NOT EXISTS black_session_id VARCHAR(64)`,
    `ALTER TABLE chess_rooms ADD COLUMN IF NOT EXISTS white_device_id VARCHAR(128)`,
    `ALTER TABLE chess_rooms ADD COLUMN IF NOT EXISTS black_device_id VARCHAR(128)`,
    `ALTER TABLE chess_rooms ADD COLUMN IF NOT EXISTS white_meta JSONB`,
    `ALTER TABLE chess_rooms ADD COLUMN IF NOT EXISTS black_meta JSONB`
  ];
  for (const sql of migrations) {
    try { await pool.query(sql); } catch (err) {
      console.warn('[DB migration warning]', err.message);
    }
  }

  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_chess_rooms_updated_at
    ON chess_rooms (updated_at);
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_chess_rooms_visibility
    ON chess_rooms (visibility, updated_at DESC);
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS chess_saves (
      slot_id VARCHAR(64) PRIMARY KEY,
      game_json JSONB NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS chess_bans (
      device_id VARCHAR(128) PRIMARY KEY,
      masked_ip VARCHAR(64),
      location_json JSONB,
      reason VARCHAR(160),
      banned_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      expires_at TIMESTAMPTZ,
      banned_by VARCHAR(64) NOT NULL DEFAULT 'Admin'
    );
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS chess_settings (
      device_id VARCHAR(128) PRIMARY KEY,
      settings_json JSONB NOT NULL DEFAULT '{}'::jsonb,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

  console.log('[DB] Connected to standalone Cloud PostgreSQL and verified schema.');
  return { mode: 'postgres' };
}

// --- Offline cloud saves ---
async function saveOfflineGame(slotId, game) {
  if (!pool) {
    const entry = { slotId, game, updatedAt: Date.now() };
    memorySaves.set(slotId, entry);
    return entry;
  }
  const { rows } = await pool.query(
    `INSERT INTO chess_saves (slot_id, game_json, updated_at)
     VALUES ($1, $2::jsonb, NOW())
     ON CONFLICT (slot_id) DO UPDATE
     SET game_json = EXCLUDED.game_json, updated_at = NOW()
     RETURNING slot_id, game_json, updated_at`,
    [slotId, JSON.stringify(game)]
  );
  return rows[0];
}

async function loadOfflineGame(slotId) {
  if (!pool) return memorySaves.get(slotId) || null;
  const { rows } = await pool.query(
    'SELECT slot_id, game_json, updated_at FROM chess_saves WHERE slot_id = $1',
    [slotId]
  );
  if (!rows[0]) return null;
  return {
    slotId: rows[0].slot_id,
    game: parseJson(rows[0].game_json, {}),
    updatedAt: new Date(rows[0].updated_at).getTime()
  };
}

async function deleteOfflineGame(slotId) {
  if (!pool) {
    memorySaves.delete(slotId);
    return true;
  }
  await pool.query('DELETE FROM chess_saves WHERE slot_id = $1', [slotId]);
  return true;
}

// --- Per-device persistent settings (e.g. Sound Effects ON/OFF) ---
async function saveDeviceSettings(deviceId, settings) {
  const safeSettings = { soundEffects: Boolean(settings?.soundEffects) };
  if (!pool) {
    const entry = { deviceId, settings: safeSettings, updatedAt: Date.now() };
    memorySettings.set(deviceId, entry);
    return entry;
  }
  const { rows } = await pool.query(
    `INSERT INTO chess_settings (device_id, settings_json, updated_at)
     VALUES ($1, $2::jsonb, NOW())
     ON CONFLICT (device_id) DO UPDATE
     SET settings_json = EXCLUDED.settings_json, updated_at = NOW()
     RETURNING device_id, settings_json, updated_at`,
    [deviceId, JSON.stringify(safeSettings)]
  );
  return {
    deviceId: rows[0].device_id,
    settings: parseJson(rows[0].settings_json, safeSettings),
    updatedAt: new Date(rows[0].updated_at).getTime()
  };
}

async function getDeviceSettings(deviceId) {
  if (!pool) return memorySettings.get(deviceId) || null;
  const { rows } = await pool.query(
    'SELECT device_id, settings_json, updated_at FROM chess_settings WHERE device_id = $1',
    [deviceId]
  );
  if (!rows[0]) return null;
  return {
    deviceId: rows[0].device_id,
    settings: parseJson(rows[0].settings_json, { soundEffects: false }),
    updatedAt: new Date(rows[0].updated_at).getTime()
  };
}

// --- Rooms ---
async function getRoom(code) {
  if (!pool) return memory.get(code) || null;
  const { rows } = await pool.query('SELECT * FROM chess_rooms WHERE code = $1', [code]);
  return sanitizeRoomRow(rows[0]);
}

async function createRoom(code, whiteToken, game, meta = {}) {
  const whiteHash = hashToken(whiteToken);
  const roomName = normalizeRoomName(meta.roomName);
  const visibility = normalizeVisibility(meta.visibility);
  const whiteSessionId = meta.sessionId ? String(meta.sessionId).slice(0, 64) : null;
  const whiteDeviceId = meta.deviceId ? String(meta.deviceId).slice(0, 128) : null;
  const whiteMeta = meta.clientMeta || null;

  if (!pool) {
    if (memory.has(code)) return null;
    const now = Date.now();
    const room = {
      code,
      rev: 1,
      round: 1,
      whiteHash,
      blackHash: null,
      whiteSessionId,
      blackSessionId: null,
      whiteDeviceId,
      blackDeviceId: null,
      whiteMeta,
      blackMeta: null,
      roomName,
      visibility,
      vote: null,
      game,
      createdAt: now,
      updatedAt: now
    };
    memory.set(code, room);
    return room;
  }

  const { rows } = await pool.query(
    `INSERT INTO chess_rooms (
       code, rev, round, white_hash, black_hash, vote, game_json,
       room_name, visibility, white_session_id, white_device_id, white_meta
     )
     VALUES ($1, 1, 1, $2, NULL, NULL, $3::jsonb, $4, $5, $6, $7, $8::jsonb)
     ON CONFLICT (code) DO NOTHING
     RETURNING *`,
    [
      code,
      whiteHash,
      JSON.stringify(game),
      roomName,
      visibility,
      whiteSessionId,
      whiteDeviceId,
      whiteMeta ? JSON.stringify(whiteMeta) : null
    ]
  );
  return sanitizeRoomRow(rows[0]);
}

async function saveRoom(room, expectedRev) {
  if (!pool) {
    const cur = memory.get(room.code);
    if (!cur || cur.rev !== expectedRev) return null;
    const next = {
      ...cur,
      ...room,
      roomName: normalizeRoomName(room.roomName ?? cur.roomName),
      visibility: normalizeVisibility(room.visibility ?? cur.visibility),
      rev: expectedRev + 1,
      updatedAt: Date.now()
    };
    memory.set(room.code, next);
    return next;
  }

  const { rows } = await pool.query(
    `UPDATE chess_rooms
     SET rev = $2,
         round = $3,
         white_hash = $4,
         black_hash = $5,
         vote = $6,
         game_json = $7::jsonb,
         room_name = $8,
         visibility = $9,
         white_session_id = $10,
         black_session_id = $11,
         white_device_id = $12,
         black_device_id = $13,
         white_meta = $14::jsonb,
         black_meta = $15::jsonb,
         updated_at = NOW()
     WHERE code = $1 AND rev = $16
     RETURNING *`,
    [
      room.code,
      expectedRev + 1,
      room.round,
      room.whiteHash || null,
      room.blackHash || null,
      room.vote || null,
      JSON.stringify(room.game),
      normalizeRoomName(room.roomName),
      normalizeVisibility(room.visibility),
      room.whiteSessionId || null,
      room.blackSessionId || null,
      room.whiteDeviceId || null,
      room.blackDeviceId || null,
      room.whiteMeta ? JSON.stringify(room.whiteMeta) : null,
      room.blackMeta ? JSON.stringify(room.blackMeta) : null,
      expectedRev
    ]
  );
  return sanitizeRoomRow(rows[0]);
}

async function deleteRoom(code) {
  if (!pool) {
    return memory.delete(code);
  }
  const { rowCount } = await pool.query('DELETE FROM chess_rooms WHERE code = $1', [code]);
  return (rowCount || 0) > 0;
}

async function listAllRooms(limit = 200) {
  if (!pool) {
    return Array.from(memory.values())
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, limit);
  }
  const { rows } = await pool.query(
    `SELECT * FROM chess_rooms ORDER BY updated_at DESC LIMIT $1`,
    [limit]
  );
  return rows.map(sanitizeRoomRow);
}

async function listPublicRooms(limit = 100) {
  if (!pool) {
    return Array.from(memory.values())
      .filter((r) => r.visibility === 'PUBLIC')
      .sort((a, b) => {
        const aw = !(a.whiteHash && a.blackHash) ? 0 : 1;
        const bw = !(b.whiteHash && b.blackHash) ? 0 : 1;
        return aw - bw || b.updatedAt - a.updatedAt;
      })
      .slice(0, limit);
  }
  const { rows } = await pool.query(
    `SELECT * FROM chess_rooms
     WHERE visibility = 'PUBLIC'
     ORDER BY (CASE WHEN white_hash IS NOT NULL AND black_hash IS NOT NULL THEN 1 ELSE 0 END), updated_at DESC
     LIMIT $1`,
    [limit]
  );
  return rows.map(sanitizeRoomRow);
}

async function cleanupExpiredRooms() {
  const cutoffMs = Date.now() - ttlHours * 3600 * 1000;
  if (!pool) {
    let removed = 0;
    for (const [code, room] of memory.entries()) {
      if (room.updatedAt < cutoffMs) {
        memory.delete(code);
        removed++;
      }
    }
    return removed;
  }
  const { rowCount } = await pool.query(
    `DELETE FROM chess_rooms WHERE updated_at < NOW() - ($1 || ' hours')::interval`,
    [String(ttlHours)]
  );
  return rowCount || 0;
}

// --- Bans (persisted in Neon PostgreSQL) ---
function computeExpiry(duration) {
  if (duration === '24h') return Date.now() + 24 * 3600 * 1000;
  if (duration === '7d') return Date.now() + 7 * 24 * 3600 * 1000;
  return null;
}

async function pruneExpiredBans() {
  const now = Date.now();
  if (!pool) {
    for (const [id, ban] of memoryBans.entries()) {
      if (ban.expiresAt && ban.expiresAt <= now) memoryBans.delete(id);
    }
    return;
  }
  await pool.query(
    `DELETE FROM chess_bans WHERE expires_at IS NOT NULL AND expires_at <= NOW()`
  );
}

async function getActiveBan(deviceId) {
  if (!deviceId) return null;
  const id = String(deviceId).trim();
  if (!id) return null;
  if (!pool) {
    const ban = memoryBans.get(id);
    if (!ban) return null;
    if (ban.expiresAt && ban.expiresAt <= Date.now()) {
      memoryBans.delete(id);
      return null;
    }
    return ban;
  }
  const { rows } = await pool.query(
    `SELECT * FROM chess_bans WHERE device_id = $1`,
    [id]
  );
  const ban = sanitizeBanRow(rows[0]);
  if (!ban) return null;
  if (ban.expiresAt && ban.expiresAt <= Date.now()) {
    await pool.query(`DELETE FROM chess_bans WHERE device_id = $1`, [id]);
    return null;
  }
  return ban;
}

async function listBans() {
  await pruneExpiredBans();
  if (!pool) {
    return Array.from(memoryBans.values()).sort((a, b) => b.bannedAt - a.bannedAt);
  }
  const { rows } = await pool.query(
    `SELECT * FROM chess_bans ORDER BY banned_at DESC LIMIT 500`
  );
  return rows.map(sanitizeBanRow);
}

async function createBan({ deviceId, maskedIp = '', location = null, reason = '', duration = '24h', bannedBy = 'Admin' }) {
  const id = String(deviceId || '').trim().slice(0, 128);
  if (!id) throw Error('Invalid device ID');
  const safeReason = String(reason || '').replace(/[\u0000-\u001F\u007F]/g, '').trim().slice(0, 150);
  const safeIp = String(maskedIp || '').slice(0, 64);
  const safeBy = String(bannedBy || 'Admin').slice(0, 64);
  const expiresAtMs = computeExpiry(duration);

  if (!pool) {
    const ban = {
      deviceId: id,
      maskedIp: safeIp,
      location: location || null,
      reason: safeReason,
      bannedAt: Date.now(),
      expiresAt: expiresAtMs,
      bannedBy: safeBy
    };
    memoryBans.set(id, ban);
    return ban;
  }

  const { rows } = await pool.query(
    `INSERT INTO chess_bans (device_id, masked_ip, location_json, reason, banned_at, expires_at, banned_by)
     VALUES ($1, $2, $3::jsonb, $4, NOW(), $5, $6)
     ON CONFLICT (device_id) DO UPDATE
     SET masked_ip = COALESCE(NULLIF(EXCLUDED.masked_ip, ''), chess_bans.masked_ip),
         location_json = COALESCE(EXCLUDED.location_json, chess_bans.location_json),
         reason = EXCLUDED.reason,
         banned_at = NOW(),
         expires_at = EXCLUDED.expires_at,
         banned_by = EXCLUDED.banned_by
     RETURNING *`,
    [
      id,
      safeIp,
      location ? JSON.stringify(location) : null,
      safeReason,
      expiresAtMs ? new Date(expiresAtMs).toISOString() : null,
      safeBy
    ]
  );
  return sanitizeBanRow(rows[0]);
}

async function removeBan(deviceId) {
  const id = String(deviceId || '').trim();
  if (!id) return false;
  if (!pool) return memoryBans.delete(id);
  const { rowCount } = await pool.query('DELETE FROM chess_bans WHERE device_id = $1', [id]);
  return (rowCount || 0) > 0;
}

async function closeDb() {
  if (pool) await pool.end();
}

module.exports = {
  hasCloudDb,
  hashToken,
  normalizeVisibility,
  normalizeRoomName,
  initDb,
  getRoom,
  createRoom,
  saveRoom,
  deleteRoom,
  listAllRooms,
  listPublicRooms,
  cleanupExpiredRooms,
  getActiveBan,
  listBans,
  createBan,
  removeBan,
  pruneExpiredBans,
  saveOfflineGame,
  loadOfflineGame,
  deleteOfflineGame,
  saveDeviceSettings,
  getDeviceSettings,
  closeDb
};
