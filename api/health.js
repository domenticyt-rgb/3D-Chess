const db = require('../db');

module.exports = async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Cache-Control', 'no-store');
  if (req.method === 'OPTIONS') return res.status(204).end();
  res.status(200).json({
    ok: true,
    service: '3d-chess-vercel',
    database: db.hasCloudDb ? 'postgres' : 'memory',
    time: new Date().toISOString()
  });
};
