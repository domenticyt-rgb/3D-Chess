const db = require('../db');

const DEVICE_RE = /^[^\s/\\?#]{1,128}$/;

let dbReady = null;
function ensureDb() {
  if (!dbReady) dbReady = db.initDb().catch((err) => { dbReady = null; throw err; });
  return dbReady;
}

module.exports = async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type,Authorization');
  res.setHeader('Cache-Control', 'no-store');
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  try {
    await ensureDb();
    const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
    const deviceId = String(body.deviceId || '').trim();
    if (!deviceId || deviceId === '.' || deviceId === '..' || !DEVICE_RE.test(deviceId)) {
      return res.status(400).json({ error: 'Invalid device ID' });
    }
    if (!body.settings || typeof body.settings !== 'object') {
      return res.status(400).json({ error: 'Invalid settings' });
    }
    const saved = await db.saveDeviceSettings(deviceId, body.settings);
    return res.status(200).json({
      ok: true,
      settings: saved.settings,
      updatedAt: saved.updatedAt,
      database: db.hasCloudDb ? 'postgres' : 'memory'
    });
  } catch (err) {
    console.error('[Vercel /api/settings error]', err);
    return res.status(500).json({ error: 'Failed to save settings' });
  }
};
