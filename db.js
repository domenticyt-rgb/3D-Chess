const { Pool } = require('pg');
const crypto = require('crypto');

const hashToken = (token) =>
  crypto.createHash('sha256').update(String(token)).digest('hex');

const hasCloudDb = Boolean(process.env.DATABASE_URL && process.env.DATABASE_URL.trim());
const ttlHours = Math.max(1, Number(process.env.ROOM_TTL_HOURS || 24));

let pool = null;
const memory = new Map();

function sanitizeRoomRow(row) {
  if (!row) return null;
  return {
    code: row.code,
    rev: Number(row.rev),
    round: Number(row.round),
    whiteHash: row.white_hash,
    blackHash: row.black_hash,
    vote: row.vote || null,
    game: typeof row.game_json === 'string' ? JSON.parse(row.game_json) : row.game_json,
    updatedAt: row.updated_at ? new Date(row.updated_at).getTime() : Date.now()
  };
}

async function initDb() {
  if (!hasCloudDb) {
    console.log('[DB] DATABASE_URL not set -> using in-memory room store (local test mode).');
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
      white_hash VARCHAR(64) NOT NULL,
      black_hash VARCHAR(64),
      vote VARCHAR(1),
      game_json JSONB NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_chess_rooms_updated_at
    ON chess_rooms (updated_at);
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS chess_saves (
      slot_id VARCHAR(64) PRIMARY KEY,
      game_json JSONB NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

  console.log('[DB] Connected to standalone Cloud PostgreSQL and verified schema.');
  return { mode: 'postgres' };
}

const memorySaves = new Map();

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
    game: typeof rows[0].game_json === 'string' ? JSON.parse(rows[0].game_json) : rows[0].game_json,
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

async function getRoom(code) {
  if (!pool) return memory.get(code) || null;
  const { rows } = await pool.query('SELECT * FROM chess_rooms WHERE code = $1', [code]);
  return sanitizeRoomRow(rows[0]);
}

async function createRoom(code, whiteToken, game) {
  const whiteHash = hashToken(whiteToken);
  if (!pool) {
    if (memory.has(code)) return null;
    const room = { code, rev: 1, round: 1, whiteHash, blackHash: null, vote: null, game, updatedAt: Date.now() };
    memory.set(code, room);
    return room;
  }
  const { rows } = await pool.query(
    `INSERT INTO chess_rooms (code, rev, round, white_hash, black_hash, vote, game_json)
     VALUES ($1, 1, 1, $2, NULL, NULL, $3::jsonb)
     ON CONFLICT (code) DO NOTHING
     RETURNING *`,
    [code, whiteHash, JSON.stringify(game)]
  );
  return sanitizeRoomRow(rows[0]);
}

async function saveRoom(room, expectedRev) {
  if (!pool) {
    const cur = memory.get(room.code);
    if (!cur || cur.rev !== expectedRev) return null;
    const next = { ...room, rev: expectedRev + 1, updatedAt: Date.now() };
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
         updated_at = NOW()
     WHERE code = $1 AND rev = $8
     RETURNING *`,
    [
      room.code,
      expectedRev + 1,
      room.round,
      room.whiteHash,
      room.blackHash,
      room.vote,
      JSON.stringify(room.game),
      expectedRev
    ]
  );
  return sanitizeRoomRow(rows[0]);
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

async function closeDb() {
  if (pool) await pool.end();
}

module.exports = {
  hasCloudDb,
  hashToken,
  initDb,
  getRoom,
  createRoom,
  saveRoom,
  cleanupExpiredRooms,
  saveOfflineGame,
  loadOfflineGame,
  deleteOfflineGame,
  closeDb
};
