# 3D Chess — Standalone Admin Panel

This folder is a **completely separate website** for monitoring and moderating your 3D Chess game.

## Files
- `index.html` — Standalone Admin Dashboard & read-only Live 3D Match Spectator
- `vercel.json` — Security headers (`no-store`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`)

## Deploy as a Separate Website
- **Vercel / Netlify / Cloudflare Pages:** Upload just this `admin-panel` folder (or connect the repo and set **Root Directory** to `admin-panel`).
- **On your Chess Server (Render):** Set a strong secret `ADMIN_KEY` environment variable (and optionally `ADMIN_ALLOWED_ORIGIN=https://your-admin-domain.com`).
- **Connect:** Open the Admin Panel → click **Settings** → enter your Chess Server URL (e.g., `https://your-chess-server.onrender.com`) + your `ADMIN_KEY`.
