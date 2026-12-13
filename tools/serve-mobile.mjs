#!/usr/bin/env node
// Serves the built offline PWA on this machine, under the subdirectory GitHub
// Pages publishes it to, so relative addresses and the service worker scope can
// be exercised without a network. Loopback only, read-only.
//
//   node tools/build-mobile.mjs --probe
//   node tools/serve-mobile.mjs            http://127.0.0.1:4782/KnowledgeAnchor/
//
//   node tools/serve-mobile.mjs [--dir build/pwa] [--mount /KnowledgeAnchor/] [--port 4782]
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const APP_ROOT = fileURLToPath(new URL('../', import.meta.url));
const TYPES = {
  html: 'text/html; charset=utf-8', mjs: 'text/javascript; charset=utf-8', js: 'text/javascript; charset=utf-8',
  css: 'text/css; charset=utf-8', json: 'application/json; charset=utf-8', map: 'application/json; charset=utf-8',
  webmanifest: 'application/manifest+json; charset=utf-8', wasm: 'application/wasm', txt: 'text/plain; charset=utf-8',
  md: 'text/plain; charset=utf-8', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', svg: 'image/svg+xml',
  webp: 'image/webp', woff2: 'font/woff2', woff: 'font/woff', pdf: 'application/pdf',
};

export function createMobileServer({ root, mount = '/KnowledgeAnchor/' }) {
  if (!mount.startsWith('/') || !mount.endsWith('/')) throw new Error(`mount must start and end with '/': ${mount}`);
  const base = path.resolve(root);
  return http.createServer((req, res) => {
    const send = (status, type, body, headers = {}) => {
      res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store',
        'x-content-type-options': 'nosniff', ...headers });
      res.end(body);
    };
    let pathname;
    try { pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname); } catch {
      send(400, TYPES.txt, 'bad request');
      return;
    }
    if (pathname === mount.slice(0, -1)) {
      res.writeHead(308, { location: mount });
      res.end();
      return;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') { send(405, TYPES.txt, 'read-only server'); return; }
    if (!pathname.startsWith(mount)) { send(404, TYPES.txt, 'not found'); return; }
    const abs = path.resolve(base, pathname.slice(mount.length) || 'index.html');
    if (!abs.startsWith(base + path.sep) || !fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
      send(404, TYPES.txt, 'not found');
      return;
    }
    send(200, TYPES[path.extname(abs).slice(1)] ?? 'application/octet-stream', fs.readFileSync(abs));
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let root = path.join(APP_ROOT, 'build', 'pwa');
  let mount = '/KnowledgeAnchor/';
  let port = 4782;
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i += 2) {
    if (argv[i] === '--dir' && argv[i + 1]) root = path.resolve(argv[i + 1]);
    else if (argv[i] === '--mount' && argv[i + 1]) mount = argv[i + 1];
    else if (argv[i] === '--port' && argv[i + 1]) port = Number(argv[i + 1]);
    else { console.error('Usage: node tools/serve-mobile.mjs [--dir build/pwa] [--mount /KnowledgeAnchor/] [--port 4782]'); process.exit(2); }
  }
  if (!Number.isInteger(port)) { console.error('ERROR: --port must be a number'); process.exit(2); }
  createMobileServer({ root, mount }).listen(port, '127.0.0.1', () => {
    console.log(`Serving ${path.relative(process.cwd(), root)} at http://127.0.0.1:${port}${mount} (read-only, loopback only)`);
  });
}
