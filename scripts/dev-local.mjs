#!/usr/bin/env node
// ============================================================
// CricTracker v2 — Zero-Dependency Local Full-Stack Dev Server
// Serves the static SPA + runs the exact Cloudflare Worker on local SQLite D1.
// Run: npm run dev:local   -> open http://localhost:8788
// ============================================================

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import worker from '../worker/src/index.js';
import { createLocalD1 } from '../test/d1-shim.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const PORT = Number(process.env.PORT) || 8788;
const DB_FILE = process.env.DB_FILE || path.join(ROOT, '.local-dev.sqlite');

const db = createLocalD1(DB_FILE);
const env = {
  DB: db,
  ADMIN_USER: process.env.ADMIN_USER || 'durga',
  ADMIN_PASSWORD: process.env.ADMIN_PASSWORD || 'petals',
  SESSION_SECRET: process.env.SESSION_SECRET || 'local-dev-secret-change-in-prod',
  ADMIN_BYPASS: process.env.ADMIN_BYPASS || 'admin_009',
  BACKUP_KEY: process.env.BACKUP_KEY || 'local-backup-key',
  CORS_ORIGIN: '*'
};

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml'
};

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);

  // Override config.deploy.js locally so browser talks to /api (local Worker + D1)
  if (url.pathname === '/config.deploy.js') {
    res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(`const CRICKET_API_URL = 'http://localhost:${PORT}/api';\n`);
    return;
  }

  // Forward /api to the exact Cloudflare Worker fetch handler
  if (url.pathname === '/api' || url.pathname.startsWith('/api/')) {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = chunks.length ? Buffer.concat(chunks) : undefined;
    const workerReq = new Request(url.toString(), {
      method: req.method,
      headers: req.headers,
      body: (req.method === 'GET' || req.method === 'HEAD') ? undefined : body
    });
    const workerRes = await worker.fetch(workerReq, env);
    res.writeHead(workerRes.status, Object.fromEntries(workerRes.headers.entries()));
    res.end(Buffer.from(await workerRes.arrayBuffer()));
    return;
  }

  // Static files
  const rel = url.pathname === '/' ? 'index.html' : url.pathname.replace(/^\/+/, '');
  const full = path.resolve(ROOT, rel);
  if (!full.startsWith(ROOT) || !fs.existsSync(full) || fs.statSync(full).isDirectory()) {
    res.writeHead(404);
    res.end('Not found');
    return;
  }
  const ext = path.extname(full);
  res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream', 'Cache-Control': 'no-store' });
  fs.createReadStream(full).pipe(res);
});

server.listen(PORT, () => {
  console.log(`CricTracker v2 local dev running at http://localhost:${PORT}`);
  console.log(`  API:    http://localhost:${PORT}/api  (Cloudflare Worker + SQLite D1 at ${path.basename(DB_FILE)})`);
  console.log(`  Login:  ${env.ADMIN_USER} / ${env.ADMIN_PASSWORD}`);
});
