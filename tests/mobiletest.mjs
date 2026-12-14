#!/usr/bin/env node
// Shared offline page (web/mobile): platform contract, shell wiring and build
// coverage. Everything here runs in Node without a browser; on-device behaviour
// is covered by the Android smoke script and the iOS probe page.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { test } from 'node:test';

const web = fileURLToPath(new URL('../web/', import.meta.url));
const APP_ROOT_FIXTURE = fileURLToPath(new URL('../', import.meta.url));
const mobile = path.join(web, 'mobile');
const java = fileURLToPath(new URL('../android/src/main/java/org/knowledgeanchor/mobile/', import.meta.url));
const read = (file) => fs.readFileSync(path.join(web, file), 'utf8');
const CONTRACT = ['action', 'api', 'fetchApi', 'resourceUrl'];
const adapters = fs.readdirSync(mobile).filter((name) => /^platform-[a-z]+\.mjs$/u.test(name));

test('every platform adapter exports the same contract', async () => {
  assert.ok(adapters.includes('platform-android.mjs'));
  for (const name of adapters) {
    const { platform } = await import(pathToFileURL(path.join(mobile, name)).href);
    assert.deepEqual(Object.keys(platform).sort(), CONTRACT, name);
    for (const member of CONTRACT) assert.equal(typeof platform[member], 'function', `${name}: ${member}`);
  }
});

test('the Android adapter emits the addresses the Java shell answers', async () => {
  const { platform } = await import(pathToFileURL(path.join(mobile, 'platform-android.mjs')).href);
  const note = 'library/中文 目录/笔记 #1.md';
  const encoded = encodeURIComponent(note);
  // Actions use form encoding (space -> '+'); Uri.getQueryParameter decodes that on the Java side.
  const form = (params) => new URLSearchParams(params).toString();
  assert.equal(platform.api('snapshot'), '/api/snapshot');
  assert.equal(platform.api('text', note, 'id-1'), `/api/text?path=${encoded}&id=id-1`);
  assert.equal(platform.resourceUrl(note, 'id-1'), `/api/resource?path=${encoded}&id=id-1`);

  const targets = [];
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'location');
  Object.defineProperty(globalThis, 'location', { configurable: true, writable: true,
    value: { set href(value) { targets.push(value); } } });
  try {
    platform.action('pick');
    platform.action('pdf', { path: note });
    platform.action('link', { url: 'https://example.org/a?b=1&c=2' });
  } finally {
    if (previous) Object.defineProperty(globalThis, 'location', previous);
    else delete globalThis.location;
  }
  assert.deepEqual(targets, ['/action/pick', `/action/pdf?${form({ path: note })}`,
    `/action/link?${form({ url: 'https://example.org/a?b=1&c=2' })}`]);

  let requested;
  const fetchBefore = globalThis.fetch;
  globalThis.fetch = (url, options) => { requested = { url, options }; return 'response'; };
  try {
    const signal = new AbortController().signal;
    assert.equal(await platform.fetchApi('/api/snapshot', { signal }), 'response');
  } finally { globalThis.fetch = fetchBefore; }
  assert.deepEqual(requested, { url: '/api/snapshot', options: { signal: requested.options.signal } });

  // The other end of each address and hook lives in the Java shell. Pin both
  // sides together so a change on one side fails here before it reaches a device.
  const content = fs.readFileSync(path.join(java, 'LocalContent.java'), 'utf8');
  for (const route of ['/api/snapshot', '/api/text', '/api/resource', 'getQueryParameter("stream")', 'X-KA-Truncated']) {
    assert.ok(content.includes(route), `LocalContent.java answers ${route}`);
  }
  const activity = fs.readFileSync(path.join(java, 'MainActivity.java'), 'utf8');
  for (const hook of ['"/action/pick"', '"/action/pdf"', '"/action/link"',
    'window.packageImportStarted', 'window.packageImportFinished']) {
    assert.ok(activity.includes(hook), `MainActivity.java uses ${hook}`);
  }
  const page = read('mobile/mobile.mjs');
  for (const hook of ['window.packageImportStarted = ', 'window.packageImportFinished = ']) {
    assert.ok(page.includes(hook), `the page defines ${hook}`);
  }
});

test('the shared page reaches its host only through platform.mjs', () => {
  const page = read('mobile/mobile.mjs');
  assert.match(page, /import \{ platform \} from '\.\/platform\.mjs';/u);
  assert.doesNotMatch(page, /(?<![.\w])fetch\(|\/api\/|\/action\/|location\.href/u, 'mobile.mjs');
  assert.doesNotMatch(read('mobile/index.html'), /\b(?:src|href)="\/(?!\/)/u, 'index.html');
  assert.ok(!fs.existsSync(path.join(mobile, 'platform.mjs')),
    'platform.mjs is produced by a build and must not be edited in place');
});

test('the Android asset sync ships every file the page loads', () => {
  const gradle = fs.readFileSync(fileURLToPath(new URL('../android/build.gradle', import.meta.url)), 'utf8');
  const shipped = new Map(); // name inside the APK assets -> name under web/
  const directories = [];
  const skipped = [];
  for (const [, sub, body] of gradle.matchAll(/fileTree\('\.\.\/web(\/mobile)?'\)\s*\{([^}]*)\}/gu)) {
    // One include/exclude statement may list several comma-separated patterns.
    for (const [, action, list] of body.matchAll(/\b(include|exclude)\s+((?:'[^']+'\s*,?\s*)+)/gu)) {
      for (const [, pattern] of list.matchAll(/'([^']+)'/gu)) {
        if (!pattern.endsWith('/**')) { shipped.set(pattern, (sub ? 'mobile/' : '') + pattern); continue; }
        (action === 'include' ? directories : skipped).push(pattern.slice(0, -2));
      }
    }
  }
  for (const [, from, to] of gradle.matchAll(/'([^']+)':\s*'([^']+)'/gu)) {
    shipped.set(to, 'mobile/' + from);
    shipped.delete(from);
  }
  const available = (file) => shipped.has(file)
    || directories.some((dir) => file.startsWith(dir)) && !skipped.some((dir) => file.startsWith(dir));
  const assertShipped = (file, by) => {
    assert.ok(available(file), `Android build does not ship ${file}${by ? ` (loaded by ${by})` : ''}`);
    const source = shipped.get(file);
    if (source) assert.ok(fs.existsSync(path.join(web, source)), `web/${source} is listed but missing`);
  };

  const loaded = [...read('mobile/index.html').matchAll(/\b(?:src|href)="\.\/([^"]+)"/gu)].map((m) => m[1]);
  assert.ok(loaded.includes('mobile.mjs'), 'index.html loads the page module by a relative path');
  const queue = ['mobile.mjs'];
  const seen = new Set();
  while (queue.length) {
    const file = queue.pop();
    if (seen.has(file)) continue;
    seen.add(file);
    // A renamed bridge has no source under its shipped name; nothing to walk.
    const onDisk = [path.join(mobile, file), path.join(web, file)].find((candidate) => fs.existsSync(candidate));
    const source = onDisk ? fs.readFileSync(onDisk, 'utf8') : '';
    for (const [, target] of source.matchAll(/from '\.\/([^']+)'/gu)) {
      assertShipped(target, file);
      if (target.endsWith('.mjs')) queue.push(target);
    }
  }
  for (const file of [...loaded, ...seen]) assertShipped(file);
  assert.ok(seen.has('platform.mjs') && !available('platform-android.mjs'),
    'the Android bridge is shipped as platform.mjs only');
  assert.ok(available('vendor/katex/katex.min.js') && !available('vendor/pdfjs/pdf.min.mjs'),
    'the Android shell ships KaTeX but not the PWA-only PDF renderer');
});

test('page modules parse', () => {
  for (const name of fs.readdirSync(mobile).filter((file) => file.endsWith('.mjs'))) {
    execFileSync(process.execPath, ['--check', path.join(mobile, name)], { stdio: 'pipe' });
  }
});

const listFiles = (dir, prefix = '') => fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory()
  ? listFiles(path.join(dir, entry.name), prefix + entry.name + '/')
  : [prefix + entry.name]));

test('the site references nothing outside the build output', async (t) => {
  const { checkReferences } = await import('../tools/build-mobile.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ka-pwa-refs-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const page = path.join(dir, 'page.html');
  const files = new Map([['page.html', page], ['page.mjs', path.join(dir, 'page.mjs')]]);
  fs.writeFileSync(path.join(dir, 'page.mjs'), "import './page.html'; await import('./page.html');", 'utf8');

  fs.writeFileSync(page, '<script type="module" src="./page.mjs"></script><link rel="stylesheet" href="./page.html">', 'utf8');
  assert.doesNotThrow(() => checkReferences(files));
  for (const [html, message] of [
    ['<script type="module" src="./missing.mjs"></script>', /page\.html loads \.\/missing\.mjs/u],
    ['<link rel="stylesheet" href="/styles.css">', /root-absolute address/u],
  ]) {
    fs.writeFileSync(page, html, 'utf8');
    assert.throws(() => checkReferences(files), message);
  }
});

const knowledgeBase = (base) => path.join(base, 'knowledge-base'); // an empty stand-in, never the real one
const write = (base, name, text) => {
  fs.mkdirSync(path.dirname(path.join(base, name)), { recursive: true });
  fs.writeFileSync(path.join(base, name), text, 'utf8');
};
// Every file with its content, by name: the order a directory lists is the file system's business.
const snapshot = (dir) => listFiles(dir).sort().map((name) => [name, fs.readFileSync(path.join(dir, name), 'utf8')]);

test('the offline PWA build is a closed set with a versioned shell', async (t) => {
  const { buildMobile } = await import('../tools/build-mobile.mjs');
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'ka-pwa-build-'));
  t.after(() => fs.rmSync(out, { recursive: true, force: true }));
  const summary = buildMobile({ out, probe: true, dataRoot: knowledgeBase(path.dirname(out)) });
  const shipped = listFiles(out).sort();
  const worker = fs.readFileSync(path.join(out, 'sw.js'), 'utf8');
  const shell = JSON.parse(worker.match(/const SHELL = (\[[\s\S]*?\]);/u)[1]);

  assert.deepEqual([...shell].sort(), shipped.filter((name) => name !== 'sw.js' && name !== '.nojekyll')
    .map((name) => './' + name).sort());
  for (const name of ['probe.html', 'probe.mjs', 'probe-core.mjs', 'probe-sample.pdf', 'build.json', '.nojekyll', 'reader.mjs',
    'claim-format.mjs', 'vendor/pdfjs/pdf.min.mjs', 'vendor/pdfjs/pdf.worker.min.mjs', 'vendor/pdfjs/wasm/openjpeg.wasm',
    'vendor/katex/fonts/KaTeX_Math-Italic.woff2']) assert.ok(shipped.includes(name), `the site ships ${name}`);
  assert.ok(!shipped.includes('platform-android.mjs'), 'the Android bridge never reaches the site');
  // The app page ships exactly when its PWA bridge exists.
  assert.equal(fs.existsSync(path.join(mobile, 'platform-pwa.mjs')), shipped.includes('platform.mjs'));
  assert.equal(shipped.includes('platform.mjs'), shipped.includes('index.html'));
  assert.equal(summary.entry, shipped.includes('index.html') ? './index.html' : './probe.html');
  assert.match(worker, new RegExp(`const CACHE = "ka-shell-${summary.version}";`, 'u'));
  // build.json accounts for every other file and carries the version of the tree.
  const manifest = JSON.parse(fs.readFileSync(path.join(out, 'build.json'), 'utf8'));
  assert.equal(manifest.builder, 'ka-mobile-pwa');
  assert.equal(manifest.version, summary.version);
  assert.equal(manifest.entry, summary.entry);
  assert.equal(manifest.probe, true);
  assert.deepEqual(manifest.files.map((file) => file.path).sort(), shipped.filter((name) => name !== 'build.json'));
  for (const name of ['probe.mjs', 'sw.js', 'vendor/pdfjs/wasm/openjpeg.wasm', '.nojekyll']) {
    const listed = manifest.files.find((file) => file.path === name);
    assert.equal(listed.sha256, createHash('sha256').update(fs.readFileSync(path.join(out, name))).digest('hex'), name);
    assert.equal(listed.bytes, fs.statSync(path.join(out, name)).size, name);
  }
  // Unchanged inputs give the same version, and a byte-identical site.
  assert.equal(buildMobile({ out, probe: true, dataRoot: knowledgeBase(path.dirname(out)) }).version, summary.version);
  const again = fs.mkdtempSync(path.join(os.tmpdir(), 'ka-pwa-build-'));
  t.after(() => fs.rmSync(again, { recursive: true, force: true }));
  buildMobile({ out: again, probe: true, dataRoot: knowledgeBase(path.dirname(again)) });
  assert.deepEqual(snapshot(again), snapshot(out), 'two builds of the same tree are byte-identical');
});

test('the build replaces only output it can account for', async (t) => {
  const { buildMobile } = await import('../tools/build-mobile.mjs');
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ka-pwa-own-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const kb = knowledgeBase(base);
  const build = (out) => buildMobile({ out, probe: true, dataRoot: kb, cwd: base });

  // A directory with unrelated content is refused and left exactly as it was.
  const stranger = path.join(base, 'stranger');
  write(base, 'stranger/keep.txt', 'keep me');
  write(base, 'stranger/notes/todo.md', '# todo');
  write(base, 'stranger/site/sw.js', 'written by someone else');
  const before = snapshot(stranger);
  assert.throws(() => build(stranger), /不是本构建器的产物/u);
  assert.deepEqual(snapshot(stranger), before, 'the refusal changes nothing');

  // A new directory and an empty one are taken.
  const fresh = build(path.join(base, 'fresh', 'site'));
  const empty = path.join(base, 'empty');
  fs.mkdirSync(empty);
  assert.equal(build(empty).version, fresh.version);

  // A file dropped into the output stops the build: it is neither published nor deleted.
  write(base, 'empty/keep.txt', 'keep me');
  assert.throws(() => build(empty), /不是本构建器写入的文件，例如 keep\.txt/u);
  assert.equal(fs.readFileSync(path.join(empty, 'keep.txt'), 'utf8'), 'keep me');
  assert.deepEqual(snapshot(stranger), before);
  fs.rmSync(path.join(empty, 'keep.txt'));

  const original = fs.readFileSync(path.join(empty, 'probe.html'));
  write(base, 'empty/probe.html', 'local edit');
  assert.throws(() => build(empty), /已被修改/u);
  assert.equal(fs.readFileSync(path.join(empty, 'probe.html'), 'utf8'), 'local edit');
  fs.writeFileSync(path.join(empty, 'probe.html'), original);

  // Output of an earlier build that is no longer produced goes away on rebuild.
  const stale = JSON.parse(fs.readFileSync(path.join(empty, 'build.json'), 'utf8'));
  stale.files.push({ path: 'vendor/gone.txt', bytes: 5, sha256: createHash('sha256').update('stale').digest('hex') });
  write(base, 'empty/build.json', JSON.stringify(stale));
  write(base, 'empty/vendor/gone.txt', 'stale');
  build(empty);
  assert.deepEqual(snapshot(empty), snapshot(fresh.out));

  // A manifest that names files outside the directory is not trusted.
  write(base, 'outside.txt', 'keep me');
  const escaped = { ...stale, files: [{ path: '../outside.txt' }] };
  write(base, 'empty/build.json', JSON.stringify(escaped));
  assert.throws(() => build(empty), /不是本构建器的产物/u);
  assert.equal(fs.readFileSync(path.join(base, 'outside.txt'), 'utf8'), 'keep me');

  // Something in the way that is not a directory is refused as well.
  write(base, 'blocker', 'not a directory');
  assert.throws(() => build(path.join(base, 'blocker')), /已存在且不是目录/u);
  assert.equal(fs.readFileSync(path.join(base, 'blocker'), 'utf8'), 'not a directory');
});

test('dangerous output paths are refused by path validation alone', async () => {
  const { outputProblem } = await import('../tools/build-mobile.mjs');
  // Names under a fixture root: nothing below exists, and the check only compares paths.
  const root = path.parse(APP_ROOT_FIXTURE).root;
  const place = (...parts) => path.join(root, 'ka-guard-fixture', ...parts);
  const project = { cwd: place('project', 'app', 'tools'), appRoot: place('project', 'app'), dataRoot: place('project', 'data') };
  const scratch = { ...project, cwd: place('scratch') };

  const refused = [
    ['the working directory', place('project', 'app', 'tools'), project, /包含当前工作目录/u],
    ['a directory above the working directory', place('project'), project, /包含仓库根目录/u],
    ['the repository root', place('project', 'app'), project, /包含仓库根目录/u],
    ['the workspace that holds the repository and the knowledge base', place(), project, /包含仓库根目录/u],
    ['a source directory', place('project', 'app', 'web', 'mobile'), project, /源码目录/u],
    ['a new directory inside a source directory', place('project', 'app', 'tools', 'out'), project, /源码目录/u],
    ['the knowledge base', place('project', 'data'), project, /知识库/u],
    ['a directory inside the knowledge base', place('project', 'data', 'pwa'), project, /知识库/u],
    ['a scratch working directory', place('scratch'), scratch, /包含当前工作目录/u],
    ['the file system root', root, project, /文件系统根/u],
  ];
  for (const [what, out, context, reason] of refused) {
    assert.match(outputProblem(out, context) ?? '', reason, `${what} is refused`);
  }
  for (const [what, out, context] of [
    ['the default location', place('project', 'app', 'build', 'pwa'), project],
    ['the build directory', place('project', 'app', 'build'), project],
    ['an unrelated directory', place('elsewhere', 'site'), project],
    ['a new directory inside a scratch working directory', place('scratch', 'site'), scratch],
  ]) assert.equal(outputProblem(out, context), null, `${what} is allowed`);
  if (process.platform === 'win32') {
    assert.match(outputProblem(path.toNamespacedPath(place('scratch', 'site')), scratch), /设备路径/u, 'a device path is refused');
  }
});

test('a link to a protected place is refused before anything is written', async (t) => {
  const { buildMobile } = await import('../tools/build-mobile.mjs');
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ka-pwa-link-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const data = path.join(base, 'knowledge-base');
  write(base, 'knowledge-base/library/note.md', '# keep me');
  const link = path.join(base, 'link');
  fs.symlinkSync(data, link, process.platform === 'win32' ? 'junction' : 'dir');

  for (const out of [link, path.join(link, 'site')]) {
    assert.throws(() => buildMobile({ out, probe: true, dataRoot: data, cwd: base }), /知识库/u);
  }
  assert.deepEqual(listFiles(data), ['library/note.md']);
  assert.equal(fs.readFileSync(path.join(data, 'library', 'note.md'), 'utf8'), '# keep me');
});

test('the build command line accepts the options the Pages workflow passes', (t) => {
  const tool = fileURLToPath(new URL('../tools/build-mobile.mjs', import.meta.url));
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ka-pwa-cli-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  // Run from the temp directory: a relative --out must never touch the working tree.
  const run = (args, cwd = os.tmpdir()) => execFileSync(process.execPath, [tool, ...args],
    { encoding: 'utf8', cwd, env: { ...process.env, KA_DATA: knowledgeBase(base) }, stdio: ['ignore', 'pipe', 'pipe'] });
  const version = (text) => text.match(/version ([0-9a-f]{12})/u)?.[1];

  const absolute = path.join(base, 'site');
  const first = run(['--probe', '--out', absolute]);
  assert.match(first, /built \d+ file\(s\).*\n.*entry \.\/probe\.html/u);
  assert.ok(fs.existsSync(path.join(absolute, 'sw.js')));
  assert.equal(version(run(['--probe', '--out', absolute])), version(first), 'building again into the same directory succeeds');

  // A relative --out resolves against the working directory.
  fs.mkdirSync(path.join(base, 'work'));
  const work = path.join(base, 'work');
  const relative = path.relative(work, path.join(base, 'relative-site'));
  assert.match(run(['--probe', '--out', relative], work), /built \d+ file\(s\)/u);
  assert.ok(fs.existsSync(path.join(base, 'relative-site', 'sw.js')));
  assert.equal(version(run(['--probe', '--out', relative], work)), version(first), 'both spellings build the same version');

  assert.throws(() => run(['--probe', '--out']), /Usage:/u, 'a flag without its value is rejected');
  assert.throws(() => run(['--out', '--probe']), /--out needs a directory/u, 'the next flag is not taken for the directory');
  assert.throws(() => run(['--out', '']), /--out needs a directory/u, 'an empty value is rejected');
  assert.throws(() => run(['--force']), /Usage:/u, 'an unknown flag is rejected');

  // Refusals name the reason and exit non-zero with the directory untouched.
  const refused = (args, cwd, reason) => assert.throws(() => run(args, cwd),
    (error) => error.status === 1 && reason.test(error.stderr), `${args.join(' ')} is refused`);
  write(base, 'mine/keep.txt', 'keep me');
  write(base, 'mine/notes/todo.md', '# todo');
  const before = snapshot(path.join(base, 'mine'));
  refused(['--probe', '--out', path.join(base, 'mine')], work, /输出目录不能用|输出目录不为空，且不是本构建器的产物/u);
  refused(['--probe', '--out', '.'], path.join(base, 'mine'), /输出目录不能用：它包含当前工作目录/u);
  refused(['--probe', '--out', '..'], path.join(base, 'mine'), /包含当前工作目录/u);
  assert.deepEqual(snapshot(path.join(base, 'mine')), before);
});
