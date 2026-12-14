#!/usr/bin/env node
// Assembles the offline PWA that iPad and iPhone install from a web server.
//
//   node tools/build-mobile.mjs [--out build/pwa] [--probe]
//
// Files are copied unchanged into one flat directory, so the page shared with
// the Android shell (web/mobile/) addresses everything by relative path and the
// site works from a server root or from a subdirectory. The generated files are
// build.json, the service worker and .nojekyll.
//
// build.json lists every file written together with the content version. It is
// the record that lets a later build replace its own output, and it tells the
// probe page which version it is running. A directory that holds anything else
// is refused: the build never clears a directory it cannot account for.
//
// --probe adds the self-test page for on-device checks. The app itself ships
// once web/mobile/platform-pwa.mjs exists; until then only the probe is built.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const APP_ROOT = fileURLToPath(new URL('../', import.meta.url));
const WEB = path.join(APP_ROOT, 'web');
const MOBILE = path.join(WEB, 'mobile');
const SHARED = ['reader.mjs', 'claim-format.mjs', 'knowledge-search.mjs', 'experiment-artifacts.mjs',
  'icon-180.png', 'icon-192.png', 'icon-512.png'];
const VENDOR = ['vendor/katex', 'vendor/markdown-it', 'vendor/pdfjs'];
const CACHE_PREFIX = 'ka-shell-';
const MARKER = 'build.json';
const BUILDER = 'ka-mobile-pwa';
const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');

class BuildError extends Error {}

function addTree(files, from, to) {
  if (!fs.existsSync(from)) throw new BuildError(`missing source: ${path.relative(APP_ROOT, from)}`);
  for (const entry of fs.readdirSync(from, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const source = path.join(from, entry.name);
    const target = to + '/' + entry.name;
    if (entry.isDirectory()) addTree(files, source, target);
    else if (entry.isFile()) files.set(target, source);
  }
}

// Output path -> source path, for everything that ends up in the site.
function plan({ probe }) {
  const files = new Map();
  const bridge = path.join(MOBILE, 'platform-pwa.mjs');
  const app = fs.existsSync(bridge);
  for (const name of SHARED) {
    const source = path.join(WEB, name);
    if (!fs.existsSync(source)) throw new BuildError(`missing source: ${path.relative(APP_ROOT, source)}`);
    files.set(name, source);
  }
  for (const directory of VENDOR) addTree(files, path.join(WEB, directory), directory);
  for (const entry of fs.readdirSync(MOBILE, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isFile() || /^platform-/u.test(entry.name)) continue;
    // Probe files are named probe*; they travel only with --probe.
    if (/^probe/u.test(entry.name) ? probe : app) files.set(entry.name, path.join(MOBILE, entry.name));
  }
  if (app) files.set('platform.mjs', bridge);
  return { files, app };
}

// Every address a shipped page or module writes must resolve inside the site.
export function checkReferences(files) {
  const problems = [];
  for (const [name, source] of files) {
    if (!/\.(?:html|mjs)$/u.test(name)) continue;
    const text = fs.readFileSync(source, 'utf8');
    const pattern = name.endsWith('.html')
      ? /\b(?:src|href)="\.\/([^"#?]+)/gu
      : /(?:from|import)\s*\(?\s*'\.\/([^'#?]+)'/gu;
    for (const [, target] of text.matchAll(pattern)) {
      if (!files.has(target)) problems.push(`${name} loads ./${target}, which is not part of the site`);
    }
    if (name.endsWith('.html') && /\b(?:src|href)="\/(?!\/)/u.test(text)) {
      problems.push(`${name} uses a root-absolute address; the site is published under a subdirectory`);
    }
  }
  if (problems.length) throw new BuildError(problems.join('\n'));
}

// ------------------------------------------------------------ output dir --
// All of this is path arithmetic on absolute names, so a dangerous --out is
// refused before anything is created, written or removed.

// True when child is parent itself or lies underneath it.
const inside = (parent, child) => {
  const relative = path.relative(parent, child);
  return relative === '' || (relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative));
};

// The absolute path with every link resolved, also when the last components do
// not exist yet, so a junction or symbolic link cannot hide a protected place.
function resolved(target) {
  let current = path.resolve(target);
  const tail = [];
  for (;;) {
    try { return path.join(fs.realpathSync.native(current), ...tail); }
    catch (error) {
      if (!['ENOENT', 'ENOTDIR'].includes(error.code)) throw error;
      const parent = path.dirname(current);
      if (parent === current) return path.join(current, ...tail);
      tail.unshift(path.basename(current));
      current = parent;
    }
  }
}

// Why `out` may not be used, or null when it may. The working directory, the
// repository and the knowledge base (with everything above them) are never
// written to; inside the repository only build/ receives build output.
export function outputProblem(out, { cwd = process.cwd(), appRoot = APP_ROOT, dataRoot } = {}) {
  const data = path.resolve(dataRoot ?? (process.env.KA_DATA ? process.env.KA_DATA : path.join(appRoot, '..', 'data')));
  const build = path.join(appRoot, 'build');
  const check = (candidate) => {
    if (/^\\\\[.?]\\/u.test(candidate)) return '设备路径不能作为输出目录';
    if (candidate === path.parse(candidate).root) return '文件系统根不能作为输出目录';
    if (inside(candidate, appRoot)) return '它包含仓库根目录';
    if (inside(candidate, cwd)) return '它包含当前工作目录';
    if (inside(appRoot, candidate) && !inside(build, candidate)) return '仓库内只有 build/ 放构建产物，源码目录不行';
    if (inside(candidate, data) || inside(data, candidate)) return '它与数据目录（知识库）重叠';
    return null;
  };
  const absolute = path.resolve(out);
  return check(absolute) ?? check(resolved(absolute));
}

function listFiles(dir, prefix = '') {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const name = prefix + entry.name;
    if (entry.isDirectory()) return listFiles(path.join(dir, entry.name), name + '/');
    if (!entry.isFile()) throw new BuildError('构建产物中不能有链接或特殊文件：' + name);
    return [name];
  });
}

// A name build.json may name: a plain relative path that stays inside the output.
const plainName = (name) => typeof name === 'string' && name !== '' && !name.startsWith('/')
  && !name.includes('\\') && name.split('/').every((part) => part !== '' && part !== '.' && part !== '..');

// Makes `out` ready for writing. A new or empty directory is taken as it is. A
// non-empty one is only reused when build.json shows that this builder wrote
// everything in it; then exactly that previous output is removed. Anything else
// stops the build with the directory untouched.
export function claimOutput(out) {
  if (!fs.existsSync(out)) return;
  if (!fs.lstatSync(out).isDirectory()) throw new BuildError(`输出位置已存在且不是目录：${out}`);
  if (fs.readdirSync(out).length === 0) return;
  const actual = listFiles(out);
  const marker = path.join(out, MARKER);
  if (actual.includes(MARKER) && fs.statSync(marker).nlink > 1) throw new BuildError('构建清单不能是硬链接');
  let manifest = null;
  try { manifest = JSON.parse(fs.readFileSync(path.join(out, MARKER), 'utf8')); } catch { /* absent or unreadable */ }
  if (manifest?.builder !== BUILDER || !Array.isArray(manifest.files) || !manifest.files.every((file) => plainName(file?.path))) {
    throw new BuildError(`输出目录不为空，且不是本构建器的产物（没有有效的 ${MARKER}）：${out}`
      + '\n  为保护已有文件，构建已停止。请换一个新目录或空目录；确认内容无用后也可手动清空。');
  }
  const known = new Set([MARKER, ...manifest.files.map((file) => file.path)]);
  const extra = actual.filter((name) => !known.has(name));
  if (extra.length) {
    throw new BuildError(`输出目录里有 ${extra.length} 个不是本构建器写入的文件，例如 ${extra.slice(0, 3).join('、')}：${out}`
      + '\n  为避免把它们混进发布包，构建已停止。请移走这些文件，或换一个输出目录。');
  }
  // Refuse edits even when a user file has the same name as a build product.
  const claimed = new Map(manifest.files.map((file) => [file.path, file.sha256]));
  for (const name of actual) {
    if (name !== MARKER && claimed.get(name) !== sha256(fs.readFileSync(path.join(out, name)))) {
      throw new BuildError('构建产物已被修改，停止覆盖：' + name);
    }
  }
  for (const name of actual) if (name !== MARKER) fs.unlinkSync(path.join(out, name));
  // Folders that only held the previous output go when they have become empty.
  const folders = [...new Set(actual.map((name) => path.posix.dirname(name)))].filter((name) => name !== '.');
  for (const folder of folders.sort((a, b) => b.length - a.length)) {
    const full = path.join(out, folder);
    if (fs.existsSync(full) && fs.readdirSync(full).length === 0) fs.rmdirSync(full);
  }
}

function serviceWorker(shell, entry, version) {
  return `// Generated by tools/build-mobile.mjs. Do not edit.
// The shell is precached by a content version; knowledge packages live in the
// Origin Private File System and never pass through here.
const CACHE = ${JSON.stringify(CACHE_PREFIX + version)};
const VERSION = ${JSON.stringify(version)};
const ENTRY = ${JSON.stringify(entry)};
const SHELL = ${JSON.stringify(shell, null, 2)};
self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE)
    .then((cache) => Promise.all(SHELL.map((url) =>
      cache.add(new Request(new URL(url, self.location.href).href, { cache: 'reload' })))))
    .then(() => self.skipWaiting()));
});
self.addEventListener('activate', (event) => {
  event.waitUntil(caches.keys()
    .then((keys) => Promise.all(keys
      .filter((key) => key.startsWith(${JSON.stringify(CACHE_PREFIX)}) && key !== CACHE)
      .map((key) => caches.delete(key))))
    .then(() => self.clients.claim()));
});
self.addEventListener('message', (event) => {
  // The probe asks which version it is talking to.
  if (event.data?.type === 'ka-version' && event.source) {
    event.source.postMessage({ type: 'ka-version', version: VERSION });
  }
});
self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  const scope = new URL(self.registration.scope).pathname;
  if (!url.pathname.startsWith(scope)) return;
  const cached = () => caches.match(request);
  if (request.mode === 'navigate') {
    // The page routes by hash, so every in-scope address opens the cached entry.
    event.respondWith(cached().then((hit) => hit || caches.match(ENTRY)).then((hit) => hit || fetch(request)));
  } else if (SHELL.includes('./' + url.pathname.slice(scope.length))) {
    // A reload request is the probe asking the server which version is published.
    if (request.cache === 'reload') return;
    event.respondWith(cached().then((hit) => hit || fetch(request)));
  }
});
`;
}

export function buildMobile({ out = path.join(APP_ROOT, 'build', 'pwa'), probe = false, cwd, dataRoot } = {}) {
  const problem = outputProblem(out, { cwd, dataRoot });
  if (problem) throw new BuildError(`输出目录不能用：${problem}（${path.resolve(out)}）`);
  const { files, app } = plan({ probe });
  checkReferences(files);
  const hashes = new Map();
  for (const [name, source] of files) hashes.set(name, sha256(fs.readFileSync(source)));

  const entry = app ? './index.html' : './probe.html';
  if (!files.has(entry.slice(2))) throw new BuildError(`cannot build without ${entry}: nothing to open offline`);
  const shell = [...files.keys(), MARKER].map((name) => './' + name).sort();
  // Include changes to the worker itself and use the same order on every OS.
  const version = sha256(JSON.stringify([[...hashes].sort(), serviceWorker(shell, entry, '')])).slice(0, 12);
  const worker = serviceWorker(shell, entry, version);
  const manifest = {
    builder: BUILDER, version, entry, probe, app,
    files: [
      ...[...files].map(([name, source]) => ({ path: name, bytes: fs.statSync(source).size, sha256: hashes.get(name) })),
      { path: 'sw.js', bytes: Buffer.byteLength(worker), sha256: sha256(worker) },
      { path: '.nojekyll', bytes: 0, sha256: sha256('') },
    ],
  };

  claimOutput(out);
  fs.mkdirSync(out, { recursive: true });
  // The ownership record goes first, so an interrupted build leaves a directory
  // the next build is allowed to replace.
  fs.writeFileSync(path.join(out, MARKER), JSON.stringify(manifest, null, 1) + '\n', 'utf8');
  for (const [name, source] of files) {
    const target = path.join(out, name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(source, target);
  }
  fs.writeFileSync(path.join(out, 'sw.js'), worker, 'utf8');
  fs.writeFileSync(path.join(out, '.nojekyll'), '', 'utf8');
  return { out, app, probe, version, entry, count: files.size, bytes: manifest.files.slice(0, -2).reduce((sum, file) => sum + file.bytes, 0) };
}

function main(argv) {
  let out = path.join(APP_ROOT, 'build', 'pwa');
  let probe = false;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--out') {
      const value = argv[i + 1];
      if (value === undefined || value === '' || value.startsWith('--')) {
        console.error(`ERROR: --out needs a directory (got ${value === undefined ? 'nothing' : `"${value}"`})`);
        console.error('Usage: node tools/build-mobile.mjs [--out build/pwa] [--probe]');
        process.exit(2);
      }
      out = path.resolve(value);
      i += 1;
    } else if (argv[i] === '--probe') probe = true;
    else { console.error('Usage: node tools/build-mobile.mjs [--out build/pwa] [--probe]'); process.exit(2); }
  }
  try {
    const summary = buildMobile({ out, probe });
    console.log(`built ${summary.count} file(s), ${(summary.bytes / 1024 / 1024).toFixed(2)} MiB, version ${summary.version}`);
    console.log(`${summary.app ? 'app' : 'probe only'}: entry ${summary.entry} -> ${path.relative(process.cwd(), summary.out)}`);
  } catch (error) {
    console.error(`ERROR: ${error instanceof BuildError ? error.message : error.stack}`);
    process.exit(1);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main(process.argv.slice(2));
