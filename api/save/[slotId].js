const db = require('../../db');

const SLOT_RE = /^[a-zA-Z0-9_-]{8,64}$/;
let dbReady = null;
function ensureDb() {
  if (!dbReady) dbReady = db.initDb().catch((err) => { dbReady = null; throw err; });
  return dbReady;
}

module.exports = async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,DELETE,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Cache-Control', 'no-store');
  if (req.method === 'OPTIONS') return res.status(204).end();

  const slotId = String(req.query?.slotId || '');
  if (!SLOT_RE.test(slotId)) return res.status(400).json({ error: 'Invalid slot ID' });

  try {
    await ensureDb();
    if (req.method === 'GET') {
      const saved = await db.loadOfflineGame(slotId);
      if (!saved) return res.status(200).json({ found: false });
      return res.status(200).json({ found: true, game: saved.game, updatedAt: saved.updatedAt });
    }
    if (req.method === 'DELETE') {
      await db.deleteOfflineGame(slotId);
      return res.status(200).json({ ok: true });
    }
    return res.status(405).json({ error: 'Method not allowed' });
  } catch (err) {
    console.error('[Vercel /api/save/[slotId] error]', err);
    return res.status(500).json({ error: 'Database error' });
  }
};
