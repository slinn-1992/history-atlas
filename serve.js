// History Atlas dev server. Zero deps - just Node.
//
// Serves the worldatlas folder as static files AND proxies requests to a few
// upstream APIs that block direct browser access:
//   /met-api/*   -> https://collectionapi.metmuseum.org/public/collection/v1/*
//   /si-api/*    -> https://api.si.edu/openaccess/api/v1.0/* (Smithsonian)
//   /memory/*    -> MemPalace MCP server (spawned as child, stdio JSON-RPC)
//
// MemPalace setup (optional — atlas works without it):
//   pip install mempalace
//   mempalace init "<some folder>"
// We spawn `mempalace-mcp` ourselves and talk to it over stdio, so you do
// NOT need to start an MCP server in another terminal. Configure via env:
//   MEMPALACE_CMD     (default: 'mempalace-mcp') — path to MCP server exe
//   MEMPALACE_PALACE  (default: this folder)   — passed as --palace
//
// Run with:  node serve.js
// Then open: http://localhost:8765/history-atlas.html

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const url = require('url');
const { spawn } = require('child_process');

const PORT = Number(process.env.PORT) || 8765;   // DEPLOY.md documents PORT=3000 node serve.js

// MemPalace bridge config. /memory/* endpoints respond 503 with
// { error: 'memory_offline' } when the child can't be spawned or crashes.
// Defaults: the palace is the ./memory folder that ships with the project, and
// on Windows we look in the per-user Python installs for mempalace-mcp.exe,
// because pip's Scripts folder is often not on PATH.
function findMempalaceCmd() {
  if (process.platform !== 'win32' || !process.env.LOCALAPPDATA) return 'mempalace-mcp';
  const roots = [path.join(process.env.LOCALAPPDATA, 'Python'), path.join(process.env.LOCALAPPDATA, 'Programs', 'Python')];
  for (const root of roots) {
    let dirs = [];
    try { dirs = fs.readdirSync(root); } catch (_) { continue; }
    for (const d of dirs.sort().reverse()) {
      const exe = path.join(root, d, 'Scripts', 'mempalace-mcp.exe');
      if (fs.existsSync(exe)) return exe;
    }
  }
  return 'mempalace-mcp';
}
const MEMPALACE_CMD = process.env.MEMPALACE_CMD || findMempalaceCmd();
const MEMPALACE_PALACE = process.env.MEMPALACE_PALACE ||
  (fs.existsSync(path.join(__dirname, 'memory', 'chroma.sqlite3')) ? path.join(__dirname, 'memory') : __dirname);
const ROOT = __dirname;
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js':   'application/javascript; charset=utf-8',
  '.css':  'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg':  'image/svg+xml',
  '.png':  'image/png',
  '.jpg':  'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif':  'image/gif',
  '.ico':  'image/x-icon',
  '.ged':  'text/plain; charset=utf-8',
  '.txt':  'text/plain; charset=utf-8',
  '.map':  'application/json; charset=utf-8'
};

const PROXIES = [
  { prefix: '/met-api/', target: 'https://collectionapi.metmuseum.org/public/collection/v1/' },
  // /v1/search was retired 2026-10-01; search now lives on /v1.1/.
  { prefix: '/met-search/', target: 'https://collectionapi.metmuseum.org/public/collection/v1.1/' },
  { prefix: '/si-api/',  target: 'https://api.si.edu/openaccess/api/v1.0/' }
];

function proxyRequest(req, res, prefix, target) {
  const upstreamPath = req.url.slice(prefix.length);
  const upstreamUrl = target + upstreamPath;
  // Pretend to be a real browser. The Met's WAF (Cloudflare) started 403'ing
  // simple Node-style User-Agents, so we send Chrome-on-Windows headers a
  // normal browser would send.
  const isMet = prefix === '/met-api/';
  const opts = {
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
                    '(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
      'Accept': 'application/json, text/plain, */*',
      'Accept-Language': 'en-US,en;q=0.9',
      'Referer': isMet ? 'https://www.metmuseum.org/' : 'https://www.si.edu/'
    }
  };
  https.get(upstreamUrl, opts, (upstream) => {
    const status = upstream.statusCode || 502;
    // Met search returns plenty of object IDs that 404 on /objects/<id>
    // (withdrawn or restricted records). Browsers log every 404 as a red
    // line in DevTools even though the loader handles it gracefully.
    // Translate Met object 404s into a benign 200 with a flag.
    if (status === 404 && prefix === '/met-api/' && upstreamPath.indexOf('objects/') === 0) {
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Access-Control-Allow-Origin': '*',
        'Cache-Control': 'public, max-age=86400'
      });
      res.end(JSON.stringify({ _notFound: true, _id: upstreamPath.slice('objects/'.length) }));
      upstream.resume();
      return;
    }
    // The Met's Cloudflare WAF intermittently 403s certain country-targeted
    // search queries (Iran, Iraq, etc.) — likely geopolitical pattern matching.
    // Translate to a benign empty-result response so the loader doesn't
    // count it as an error and back off the entire source.
    if (status === 403 && prefix === '/met-api/') {
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Access-Control-Allow-Origin': '*',
        'Cache-Control': 'public, max-age=3600'
      });
      res.end(JSON.stringify({ total: 0, objectIDs: [], _blocked: true }));
      upstream.resume();
      return;
    }
    const headers = {
      'Content-Type': upstream.headers['content-type'] || 'application/json',
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'public, max-age=86400'
    };
    res.writeHead(status, headers);
    upstream.pipe(res);
  }).on('error', (err) => {
    res.writeHead(502, {
      'Content-Type': 'application/json',
      'Access-Control-Allow-Origin': '*'
    });
    res.end(JSON.stringify({ error: 'proxy_failed', detail: err.message, url: upstreamUrl }));
  });
}

// ---------------------------------------------------------------------------
// MemPalace bridge — spawns `mempalace mcp` as a long-lived child process and
// talks to it over stdio with newline-delimited JSON-RPC (MCP transport).
// ---------------------------------------------------------------------------

let memChild = null;
let memBuf = '';                    // stdout accumulator (line-delimited JSON)
let memNextId = 1;
const memPending = new Map();       // id -> { resolve, reject, timer }
let memInitialized = false;
let memInitializing = null;         // Promise<bool> while handshake in flight

function memSpawn() {
  if (memChild) return memChild;
  // On Windows, default spawn doesn't apply PATHEXT, so a bare command name
  // like 'mempalace' won't resolve to mempalace.exe. Append .exe ourselves
  // and rely on CreateProcess searching PATH — never use shell:true, because
  // cmd.exe's "/d /s /c \"...\"" wrapper mangles args containing spaces (e.g.
  // a palace path like "D:\\Storage Libraries\\..."), which causes the child
  // to exit immediately with code 0 from a bad --palace arg.
  let cmd = MEMPALACE_CMD;
  if (process.platform === 'win32' && !/\.(exe|cmd|bat|ps1)$/i.test(cmd)) {
    cmd = cmd + '.exe';
  }
  const args = ['--palace', MEMPALACE_PALACE];
  try {
    memChild = spawn(cmd, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true
    });
  } catch (e) {
    console.warn('[memory] failed to spawn ' + cmd + ': ' + e.message);
    memChild = null;
    return null;
  }
  memChild.on('error', (e) => {
    console.warn('[memory] child error: ' + e.message);
    memReset(e);
  });
  memChild.on('exit', (code) => {
    console.warn('[memory] child exited (' + code + ')');
    memReset(new Error('memory_child_exited'));
  });
  memChild.stdout.on('data', (chunk) => {
    const raw = chunk.toString('utf8');
    if (process.env.MEMORY_DEBUG) process.stderr.write('[memory:stdout] ' + raw);
    memBuf += raw;
    let nl;
    while ((nl = memBuf.indexOf('\n')) >= 0) {
      const line = memBuf.slice(0, nl).trim();
      memBuf = memBuf.slice(nl + 1);
      if (!line) continue;
      let msg = null;
      try { msg = JSON.parse(line); }
      catch (e) {
        // Non-JSON line on stdout — log it so we can see what MemPalace prints
        process.stderr.write('[memory:non-json] ' + line + '\n');
        continue;
      }
      if (msg && msg.id != null && memPending.has(msg.id)) {
        const p = memPending.get(msg.id);
        memPending.delete(msg.id);
        clearTimeout(p.timer);
        if (msg.error) p.reject(new Error(msg.error.message || 'memory_rpc_error'));
        else p.resolve(msg.result);
      }
    }
  });
  memChild.stderr.on('data', (chunk) => {
    process.stderr.write('[memory:stderr] ' + chunk.toString('utf8'));
  });
  return memChild;
}

function memReset(err) {
  for (const [id, p] of memPending) { clearTimeout(p.timer); p.reject(err); }
  memPending.clear();
  memChild = null;
  memBuf = '';
  memInitialized = false;
  memInitializing = null;
}

function memSend(method, params) {
  return new Promise((resolve, reject) => {
    const child = memSpawn();
    if (!child) return reject(new Error('memory_spawn_failed'));
    const id = memNextId++;
    const msg = { jsonrpc: '2.0', id: id, method: method, params: params || {} };
    // Cold-starting ChromaDB on first call can take 20s+; give init plenty.
    const timeoutMs = method === 'initialize' ? 60000 : 30000;
    const timer = setTimeout(() => {
      if (memPending.has(id)) {
        memPending.delete(id);
        reject(new Error('memory_timeout (' + method + ')'));
      }
    }, timeoutMs);
    memPending.set(id, { resolve, reject, timer });
    try { child.stdin.write(JSON.stringify(msg) + '\n'); }
    catch (e) { clearTimeout(timer); memPending.delete(id); reject(e); }
  });
}

async function memEnsureInit() {
  if (memInitialized) return true;
  if (memInitializing) return memInitializing;
  memInitializing = (async () => {
    try {
      await memSend('initialize', {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'history-atlas-bridge', version: '1.0' }
      });
      // MCP spec: client must send 'initialized' notification before tools/call.
      const child = memSpawn();
      if (child) {
        try {
          child.stdin.write(JSON.stringify({
            jsonrpc: '2.0', method: 'notifications/initialized'
          }) + '\n');
        } catch (e) { /* ignore */ }
      }
      memInitialized = true;
      return true;
    } catch (e) {
      console.warn('[memory] initialize failed: ' + e.message);
      memInitialized = false;
      return false;
    } finally { memInitializing = null; }
  })();
  return memInitializing;
}

async function memrpc(toolName, args) {
  const ok = await memEnsureInit();
  if (!ok) throw new Error('memory_offline');
  return memSend('tools/call', { name: toolName, arguments: args || {} });
}

// node-style callback wrapper to keep the existing handlers small
function memrpcRaw(method, params, cb) {
  memrpc(method, params).then((r) => cb(null, { result: r }), (e) => cb(e));
}

function readJsonBody(req, max, cb) {
  let buf = ''; let bytes = 0;
  req.on('data', (c) => {
    bytes += c.length;
    if (bytes > max) { req.destroy(); return; }
    buf += c;
  });
  req.on('end', () => {
    if (!buf) { cb(null, {}); return; }
    try { cb(null, JSON.parse(buf)); }
    catch (e) { cb(e); }
  });
  req.on('error', cb);
}

function memReply(res, status, payload) {
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': '*'
  });
  res.end(JSON.stringify(payload));
}

function handleMemory(req, res) {
  const parsed = url.parse(req.url, true);
  const subpath = parsed.pathname.slice('/memory'.length).replace(/^\/+/, '') || 'health';

  // GET /memory/health  -> ensure init, then list tools as a liveness check
  if (subpath === 'health' && req.method === 'GET') {
    memEnsureInit().then((ok) => {
      if (!ok) return memReply(res, 503, { error: 'memory_offline', detail: 'init_failed', palace: MEMPALACE_PALACE });
      memSend('tools/list', {}).then((out) => {
        const tools = (out && out.tools) || [];
        memReply(res, 200, { ok: true, palace: MEMPALACE_PALACE, toolCount: tools.length, tools: tools.map((t) => t.name) });
      }, (err) => {
        memReply(res, 503, { error: 'memory_offline', detail: String(err && err.message || err) });
      });
    });
    return;
  }

  // GET /memory/search?q=...&wing=...&limit=...
  if (subpath === 'search' && req.method === 'GET') {
    const q = parsed.query.q || '';
    const wing = parsed.query.wing || '';
    const limit = parseInt(parsed.query.limit, 10) || 20;
    const args = { query: q, top_k: limit };
    if (wing) args.wing = wing;
    memrpcRaw('mempalace_search', args, (err, out) => {
      if (err) return memReply(res, 503, { error: 'memory_offline', detail: String(err && err.message || err) });
      return memReply(res, 200, out && out.result || out);
    });
    return;
  }

  // POST /memory/store  body: { records: [ ...event-shaped objects ] }
  // Stores each record as a drawer entry; wing = source, room = cat.
  if (subpath === 'store' && req.method === 'POST') {
    readJsonBody(req, 5 * 1024 * 1024, (err, body) => {
      if (err) return memReply(res, 400, { error: 'bad_json', detail: String(err.message || err) });
      const records = Array.isArray(body && body.records) ? body.records : [];
      let pending = records.length;
      let ok = 0;
      let failed = 0;
      if (!pending) return memReply(res, 200, { stored: 0, failed: 0 });
      records.forEach((rec) => {
        const args = {
          wing: rec.source || 'history-atlas',
          room: rec.cat || 'event',
          drawer: rec.id || (rec.qid ? 'wd-' + rec.qid : ('rec-' + Math.random().toString(36).slice(2, 10))),
          content: JSON.stringify(rec),
          metadata: {
            year: rec.year, lat: rec.lat, lon: rec.lon,
            qid: rec.qid || null, source: rec.source || null,
            title: rec.title || null
          }
        };
        memrpcRaw('mempalace_add_drawer', args, (e) => {
          if (e) failed++; else ok++;
          if (--pending === 0) memReply(res, 200, { stored: ok, failed: failed });
        });
      });
    });
    return;
  }

  // POST /memory/rpc  body: { tool, args } - generic pass-through to any MCP tool
  if (subpath === 'rpc' && req.method === 'POST') {
    readJsonBody(req, 5 * 1024 * 1024, (err, body) => {
      if (err) return memReply(res, 400, { error: 'bad_json' });
      const tool = body && body.tool;
      if (!tool) return memReply(res, 400, { error: 'missing_tool' });
      memrpcRaw(tool, body.args || {}, (e, out) => {
        if (e) return memReply(res, 503, { error: 'memory_offline', detail: String(e.message || e) });
        return memReply(res, 200, out && out.result || out);
      });
    });
    return;
  }

  return memReply(res, 404, { error: 'not_found', detail: 'unknown /memory subpath: ' + subpath });
}

http.createServer((req, res) => {
  // CORS preflight: just answer OK.
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization'
    });
    res.end();
    return;
  }

  // Memory bridge?
  if (req.url.startsWith('/memory')) {
    handleMemory(req, res);
    return;
  }

  // Proxy?
  for (const p of PROXIES) {
    if (req.url.startsWith(p.prefix)) {
      proxyRequest(req, res, p.prefix, p.target);
      return;
    }
  }

  // Static file
  let p = decodeURIComponent(url.parse(req.url).pathname);
  if (p === '/' || p === '') p = '/history-atlas.html';
  const fsPath = path.normalize(path.join(ROOT, p));
  if (!fsPath.startsWith(ROOT)) { res.writeHead(403); res.end('Forbidden'); return; }

  fs.stat(fsPath, (err, stat) => {
    if (err || !stat.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Not found: ' + p);
      return;
    }
    const ext = path.extname(fsPath).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Cache-Control': 'no-store'
    });
    fs.createReadStream(fsPath).pipe(res);
  });
}).listen(PORT, () => {
  console.log('=========================================================');
  console.log(' History Atlas dev server (with API proxies)');
  console.log(' Folder: ' + ROOT);
  console.log(' URL:    http://localhost:' + PORT + '/history-atlas.html');
  console.log(' Proxies:');
  PROXIES.forEach((p) => console.log('   ' + p.prefix + '* -> ' + p.target + '*'));
  console.log('   /memory/* -> spawned `' + MEMPALACE_CMD + ' --palace ' + MEMPALACE_PALACE + '`');
  console.log(' Press Ctrl+C to stop.');
  console.log('=========================================================');
});
