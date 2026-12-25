const db = require('../db');

const SLOT_RE = /^[a-zA-Z0-9_-]{8,64}$/;
let dbReady = null;
function ensureDb() {
  if (!dbReady) dbReady = db.initDb().catch((err) => { dbReady = null; throw err; });
  return dbReady;
}

module.exports = async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Cache-Control', 'no-store');
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  try {
    await ensureDb();
    const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
    const { slotId, game } = body;
    if (!SLOT_RE.test(String(slotId || ''))) return res.status(400).json({ error: 'Invalid slot ID' });
    if (!game || !Array.isArray(game.board) || game.board.length !== 64) {
      return res.status(400).json({ error: 'Invalid game state' });
    }
    await db.saveOfflineGame(slotId, game);
    res.status(200).json({ ok: true, database: db.hasCloudDb ? 'postgres' : 'memory' });
  } catch (err) {
    console.error('[Vercel /api/save error]', err);
    res.status(500).json({ error: 'Failed to save game' });
  }
};
