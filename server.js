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
const corsOrigins = ALLOWED_ORIGIN === '*' ? '*' : ALLOWED_ORIGIN.split(',').map(s => s.trim()).filter(Boolean);

const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const CODE_RE = /^[A-Z2-9]{6}$/;
const TOKEN_RE = /^[a-f0-9]{32,128}$/i;

function makeCode() {
  const bytes = crypto.randomBytes(6);
  let out = '';
  for (let i = 0; i < 6; i++) out += CODE_CHARS[bytes[i] % CODE_CHARS.length];
  return out;
}

function viewFor(room, seat) {
  return {
    code: room.code,
    rev: room.rev,
    round: room.round,
    ready: Boolean(room.whiteHash && room.blackHash),
    seat,
    vote: room.vote || null,
    game: room.game
  };
}

function seatFor(room, tokenHash) {
  if (room.whiteHash === tokenHash) return 'w';
  if (room.blackHash === tokenHash) return 'b';
  return null;
}

const app = express();
app.use(cors({ origin: corsOrigins, credentials: false }));
app.use(express.json({ limit: '16kb' }));

// Health check for cloud hosts (Render / Railway / uptime ping)
app.get('/health', async (_req, res) => {
  res.json({
    ok: true,
    service: '3d-chess-online',
    database: db.hasCloudDb ? 'postgres' : 'memory',
    time: new Date().toISOString()
  });
});

// Cloud Save / Load API for offline 2-player matches (persisted in Neon PostgreSQL)
const SLOT_RE = /^[a-zA-Z0-9_-]{8,64}$/;
app.post('/api/save', async (req, res) => {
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

app.get('/api/save/:slotId', async (req, res) => {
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

app.delete('/api/save/:slotId', async (req, res) => {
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

// Serve frontend (supports either /public/index.html or root index.html)
const publicDir = path.join(__dirname, 'public');
if (fs.existsSync(publicDir)) {
  app.use(express.static(publicDir));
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
    origin: corsOrigins,
    methods: ['GET', 'POST']
  },
  pingInterval: 10000,
  pingTimeout: 20000,
  maxHttpBufferSize: 1e5
});

// Track live connected sockets per room + seat: Map<code, { w: Set<socketId>, b: Set<socketId> }>
const presence = new Map();
// Simple per-room mutex so simultaneous requests never collide
const roomLocks = new Map();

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

function broadcastPresence(code) {
  const entry = presence.get(code);
  if (!entry) return;
  for (const id of entry.w) io.to(id).emit('presence', entry.b.size > 0);
  for (const id of entry.b) io.to(id).emit('presence', entry.w.size > 0);
}

function broadcastState(room) {
  const entry = presence.get(room.code);
  if (!entry) return;
  for (const id of entry.w) io.to(id).emit('state', viewFor(room, 'w'));
  for (const id of entry.b) io.to(id).emit('state', viewFor(room, 'b'));
}

function attachSocket(socket, code, seat) {
  if (socket.data.code && (socket.data.code !== code || socket.data.seat !== seat)) {
    detachSocket(socket);
  }
  socket.data.code = code;
  socket.data.seat = seat;
  socket.join(code);
  getPresence(code)[seat].add(socket.id);
  broadcastPresence(code);
}

function detachSocket(socket) {
  const { code, seat } = socket.data || {};
  if (!code || !seat) return;
  socket.leave(code);
  const entry = presence.get(code);
  if (entry) {
    entry[seat].delete(socket.id);
    if (!entry.w.size && !entry.b.size) presence.delete(code);
    else broadcastPresence(code);
  }
  socket.data.code = null;
  socket.data.seat = null;
}

io.on('connection', (socket) => {
  socket.on('latency', (cb) => {
    if (typeof cb === 'function') cb();
  });

  socket.on('request', async (payload, ack) => {
    const reply = (obj) => { if (typeof ack === 'function') ack(obj); };
    try {
      if (!payload || typeof payload !== 'object') return reply({ error: 'Invalid request' });
      const { type } = payload;

      if (type === 'create') {
        const token = payload.token;
        if (typeof token !== 'string' || !TOKEN_RE.test(token)) {
          return reply({ error: 'Invalid session' });
        }
        let room = null;
        for (let attempt = 0; attempt < 12; attempt++) {
          const code = makeCode();
          room = await db.createRoom(code, token, initial());
          if (room) break;
        }
        if (!room) return reply({ error: 'Try again later' });
        attachSocket(socket, room.code, 'w');
        return reply({ state: viewFor(room, 'w') });
      }

      if (type === 'join') {
        const code = String(payload.code || '').toUpperCase().trim();
        const token = payload.token;
        if (!CODE_RE.test(code)) return reply({ error: 'Invalid code' });
        if (typeof token !== 'string' || !TOKEN_RE.test(token)) {
          return reply({ error: 'Invalid session' });
        }
        const tokenHash = db.hashToken(token);

        return await withRoomLock(code, async () => {
          let room = await db.getRoom(code);
          if (!room) return reply({ error: 'Room not found or expired' });

          let seat = seatFor(room, tokenHash);
          if (!seat) {
            if (room.blackHash) return reply({ error: 'Room is full' });
            const updated = await db.saveRoom({ ...room, blackHash: tokenHash }, room.rev);
            if (!updated) return reply({ error: 'Room state changed, retry' });
            room = updated;
            seat = 'b';
            attachSocket(socket, room.code, seat);
            broadcastState(room);
            return reply({ state: viewFor(room, seat) });
          }

          attachSocket(socket, room.code, seat);
          broadcastPresence(room.code);
          return reply({ state: viewFor(room, seat) });
        });
      }

      // All gameplay actions require an attached socket & valid room
      const { code, seat } = socket.data || {};
      if (!code || !seat) return reply({ error: 'Invalid session' });

      return await withRoomLock(code, async () => {
        let room = await db.getRoom(code);
        if (!room) return reply({ error: 'Room expired' });

        if (payload.rev != null && Number(payload.rev) !== room.rev) {
          return reply({ state: viewFor(room, seat) });
        }

        if (type === 'move' || type === 'claim') {
          if (!room.blackHash) return reply({ error: 'Waiting for opponent' });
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
          if (!room.blackHash) return reply({ error: 'Waiting for opponent' });
          let nextRoom;
          if (room.vote && room.vote !== seat) {
            // Both players agreed -> swap White/Black colors and start a fresh round!
            nextRoom = {
              ...room,
              whiteHash: room.blackHash,
              blackHash: room.whiteHash,
              round: room.round + 1,
              vote: null,
              game: initial()
            };
            const updated = await db.saveRoom(nextRoom, room.rev);
            if (!updated) return reply({ error: 'Sync conflict, retry' });
            room = updated;
            // Swap live socket seat assignments to match the new round!
            const entry = presence.get(room.code);
            if (entry) {
              const oldW = entry.w;
              const oldB = entry.b;
              entry.w = oldB;
              entry.b = oldW;
              for (const id of entry.w) {
                const s = io.sockets.sockets.get(id);
                if (s) s.data.seat = 'w';
              }
              for (const id of entry.b) {
                const s = io.sockets.sockets.get(id);
                if (s) s.data.seat = 'b';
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
    detachSocket(socket);
  });
});

let cleanupTimer = null;

async function startServer() {
  await db.initDb();
  cleanupTimer = setInterval(() => {
    db.cleanupExpiredRooms().catch((e) => console.error('[DB cleanup error]', e));
  }, 60 * 60 * 1000);

  server.listen(PORT, '0.0.0.0', () => {
    console.log(`[3D Chess] Live server listening on http://localhost:${PORT}`);
    console.log(`[3D Chess] Mode: ${db.hasCloudDb ? 'Cloud PostgreSQL (24/7 persistent)' : 'In-memory local test mode'}`);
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
