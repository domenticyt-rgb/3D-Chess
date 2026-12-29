const db = require('../../db');

const DEVICE_RE = /^[^\s/\\?#]{1,128}$/;

let dbReady = null;
function ensureDb() {
  if (!dbReady) dbReady = db.initDb().catch((err) => { dbReady = null; throw err; });
  return dbReady;
}

module.exports = async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type,Authorization');
  res.setHeader('Cache-Control', 'no-store');
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });

  try {
    await ensureDb();
    const deviceId = String(req.query.deviceId || '').trim();
    if (!deviceId || deviceId === '.' || deviceId === '..' || !DEVICE_RE.test(deviceId)) {
      return res.status(400).json({ error: 'Invalid device ID' });
    }
    const saved = await db.getDeviceSettings(deviceId);
    if (!saved) return res.status(200).json({ found: false });
    return res.status(200).json({
      found: true,
      settings: saved.settings,
      updatedAt: saved.updatedAt
    });
  } catch (err) {
    console.error('[Vercel /api/settings/[deviceId] error]', err);
    return res.status(500).json({ error: 'Failed to load settings' });
  }
};
