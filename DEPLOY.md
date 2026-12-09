# History Atlas — Deployment Guide

## What works without a server

Everything except Met Museum / Smithsonian artifact loaders:

| Feature | Static hosting | With serve.js |
|---|---|---|
| ~320 bundled historical events | ✅ | ✅ |
| Wikidata live queries | ✅ | ✅ |
| Wikipedia summaries | ✅ | ✅ |
| EONET / USGS live data | ✅ | ✅ |
| 3D CesiumJS globe | ✅ | ✅ |
| All export / import / bookmarks | ✅ | ✅ |
| Met Museum artifacts | ✅ (Met now sends CORS headers; its rate limiter drops some object requests) | ✅ |
| Smithsonian Open Access | ❌ (CORS) | ✅ |
| MemPalace semantic memory | ❌ | ✅ |

---

## Option A — Static hosting (recommended for portfolio)

Copy these files to any web host, GitHub Pages, Netlify, or Vercel:

```
index.html
history-atlas.html
manifest.json
sw.js
data/
  external-loaders.js
  cesium-mode.js
  history-events.js
  gazetteer.js
og-image.png
```

### GitHub Pages (free, 1 minute setup)

```bash
# From inside this folder:
git remote add origin https://github.com/YOUR_USERNAME/history-atlas.git
git push -u origin master

# Then in GitHub repo Settings → Pages → Source: Deploy from branch → master / (root)
# Your app will be live at: https://YOUR_USERNAME.github.io/history-atlas/
```

### Netlify (drag-and-drop)

1. Go to https://app.netlify.com/drop
2. Drag the entire `worldatlas/` folder onto the page
3. Get a live URL instantly (e.g. `https://random-name.netlify.app`)
4. Optionally connect a custom domain

### Vercel

```bash
npm i -g vercel
vercel --prod
```

### Any web host (cPanel, shared hosting)

Upload all files via FTP to `public_html/history-atlas/` or a subdirectory.
Access at `https://yoursite.com/history-atlas/`.

---

## Option B — Full server (all features)

Requires Node.js on the host.

```bash
node serve.js          # starts on port 8765
# Or with a custom port:
PORT=3000 node serve.js
```

### Railway / Render / Fly.io

These platforms detect Node.js automatically. Add a `package.json`:

```json
{
  "name": "history-atlas",
  "version": "1.0.0",
  "scripts": { "start": "node serve.js" },
  "engines": { "node": ">=18" }
}
```

Then deploy via their GitHub integration or CLI.

---

## Customising before deploy

- **Your name / contact**: Edit the welcome modal in `history-atlas.html` (search for `id="welcome-panel"`)
- **Default year**: Change `value="1900"` on `#year-slider` in the HTML
- **OG image**: `og-image.png` (1200×630) is used for link previews; the `og:image` URL points at the GitHub Pages copy
- **Met/SI proxies**: If you have a Node backend, keep `serve.js`; otherwise those loaders silently degrade

---

## Taking a screenshot for og:image

1. Open the app at a good view (e.g. ancient Mediterranean, year 500 BCE)
2. Press **📷** in the top bar to download a PNG
3. Host the PNG and update `<meta property="og:image">` in the `<head>`

---

## External services that changed (checked 2026-12-09)

- **Carto basemaps** began returning "API KEY REQUIRED" tiles to keyless requests in late 2026. The default basemap is now Esri Dark Gray Canvas (no key); Satellite (Esri) and OpenStreetMap are alternates.
- **Met Museum** retired `/public/collection/v1/search` on 2026-10-01. Searches now go to `/v1.1/search` (paged; we ask for up to 500). `serve.js` proxies it at `/met-search/*`; object lookups stay on `/met-api/*` (v1).
- The Met's firewall still answers 403 for some country searches (e.g. Italy, Turkey, Iran, Iraq); the loader skips those.

## Running locally on Windows

Double-click `serve.bat`. It finds Node even when Node is not on PATH (`C:\Program Files
odejs
ode.exe`).
Set `PORT` first to use another port (`set PORT=8799` then `serve.bat`).
`serve.js` finds `mempalace-mcp.exe` in the per-user Python installs and uses the `memory/` folder as the palace, so the memory features work without extra setup.
