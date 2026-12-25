const crypto = require('crypto');
const { initial, play, claimDraw } = require('../shared/chessEngine');
const db = require('../db');

const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const CODE_RE = /^[A-Z2-9]{6}$/;
const TOKEN_RE = /^[a-f0-9]{32,128}$/i;

let dbReady = null;
function ensureDb() {
  if (!dbReady) dbReady = db.initDb().catch((err) => { dbReady = null; throw err; });
  return dbReady;
}

function makeCode() {
  const bytes = crypto.randomBytes(6);
  let out = '';
  for (let i = 0; i < 6; i++) out += CODE_CHARS[bytes[i] % CODE_CHARS.length];
  return out;
}

function seatFor(room, tokenHash) {
  if (room.whiteHash === tokenHash) return 'w';
  if (room.blackHash === tokenHash) return 'b';
  return null;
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

module.exports = async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Cache-Control', 'no-store');
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  try {
    await ensureDb();
    const payload = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
    const { type } = payload;
    const token = payload.token;

    if (typeof token !== 'string' || !TOKEN_RE.test(token)) {
      return res.status(400).json({ error: 'Invalid session' });
    }
    const tokenHash = db.hashToken(token);

    if (type === 'create') {
      let room = null;
      for (let i = 0; i < 12; i++) {
        room = await db.createRoom(makeCode(), token, initial());
        if (room) break;
      }
      if (!room) return res.status(503).json({ error: 'Try again later' });
      return res.status(200).json({ state: viewFor(room, 'w'), peer: false });
    }

    const code = String(payload.code || '').toUpperCase().trim();
    if (!CODE_RE.test(code)) return res.status(400).json({ error: 'Invalid code' });

    let room = await db.getRoom(code);
    if (!room) return res.status(404).json({ error: 'Room not found or expired' });

    let seat = seatFor(room, tokenHash);

    if (type === 'join' || type === 'poll') {
      if (!seat) {
        if (room.blackHash) return res.status(409).json({ error: 'Room is full' });
        if (type === 'poll') return res.status(403).json({ error: 'Invalid session' });
        const updated = await db.saveRoom({ ...room, blackHash: tokenHash }, room.rev);
        if (!updated) return res.status(409).json({ error: 'Room state changed, retry' });
        room = updated;
        seat = 'b';
      }
      return res.status(200).json({
        state: viewFor(room, seat),
        peer: Boolean(room.whiteHash && room.blackHash)
      });
    }

    if (!seat) return res.status(403).json({ error: 'Invalid session' });

    if (payload.rev != null && Number(payload.rev) !== room.rev) {
      return res.status(200).json({
        state: viewFor(room, seat),
        peer: Boolean(room.whiteHash && room.blackHash)
      });
    }

    if (type === 'move' || type === 'claim') {
      if (!room.blackHash) return res.status(409).json({ error: 'Waiting for opponent' });
      if (room.game.turn !== seat) return res.status(409).json({ error: 'Not your turn' });
      if (room.game.result) return res.status(409).json({ error: 'Game over' });

      let nextGame;
      try {
        nextGame = type === 'claim'
          ? claimDraw(room.game, payload.move || undefined)
          : play(room.game, payload.move);
      } catch (err) {
        return res.status(400).json({ error: err.message || 'Illegal move' });
      }

      const updated = await db.saveRoom({ ...room, game: nextGame, vote: null }, room.rev);
      if (!updated) return res.status(409).json({ error: 'Sync conflict, retry' });
      return res.status(200).json({ state: viewFor(updated, seat), peer: true });
    }

    if (type === 'rematch') {
      if (!room.blackHash) return res.status(409).json({ error: 'Waiting for opponent' });
      let nextRoom;
      if (room.vote && room.vote !== seat) {
        nextRoom = {
          ...room,
          whiteHash: room.blackHash,
          blackHash: room.whiteHash,
          round: room.round + 1,
          vote: null,
          game: initial()
        };
      } else {
        nextRoom = { ...room, vote: seat };
      }
      const updated = await db.saveRoom(nextRoom, room.rev);
      if (!updated) return res.status(409).json({ error: 'Sync conflict, retry' });
      const nextSeat = seatFor(updated, tokenHash);
      return res.status(200).json({ state: viewFor(updated, nextSeat), peer: true });
    }

    return res.status(400).json({ error: 'Unknown action' });
  } catch (err) {
    console.error('[Vercel /api/room error]', err);
    return res.status(500).json({ error: 'Server error' });
  }
};
