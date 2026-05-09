# History Atlas — Deployment Guide

## What works without a server

Everything except Met Museum / Smithsonian artifact loaders:

| Feature | Static hosting | With serve.js |
|---|---|---|
| 500+ bundled historical events | ✅ | ✅ |
| Wikidata live queries | ✅ | ✅ |
| Wikipedia summaries | ✅ | ✅ |
| EONET / USGS live data | ✅ | ✅ |
| 3D CesiumJS globe | ✅ | ✅ |
| All export / import / bookmarks | ✅ | ✅ |
| Met Museum artifacts | ❌ (CORS) | ✅ |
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
  places-gazetteer.js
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
- **OG image**: Replace the `og:image` meta tag URL with a screenshot of your app
- **Met/SI proxies**: If you have a Node backend, keep `serve.js`; otherwise those loaders silently degrade

---

## Taking a screenshot for og:image

1. Open the app at a good view (e.g. ancient Mediterranean, year 500 BCE)
2. Press **📷** in the top bar to download a PNG
3. Host the PNG and update `<meta property="og:image">` in the `<head>`
