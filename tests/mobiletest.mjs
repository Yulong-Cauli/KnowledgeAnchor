#!/usr/bin/env node
// Shared offline page (web/mobile): platform contract, shell wiring and build
// coverage. Everything here runs in Node without a browser; on-device behaviour
// is covered by the Android smoke script and the iOS probe page.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { test } from 'node:test';

const web = fileURLToPath(new URL('../web/', import.meta.url));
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

test('the offline PWA build is a closed set with a versioned shell', async (t) => {
  const { buildMobile } = await import('../tools/build-mobile.mjs');
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'ka-pwa-build-'));
  t.after(() => fs.rmSync(out, { recursive: true, force: true }));
  const summary = buildMobile({ out, probe: true });
  const shipped = listFiles(out);
  const worker = fs.readFileSync(path.join(out, 'sw.js'), 'utf8');
  const shell = JSON.parse(worker.match(/const SHELL = (\[[\s\S]*?\]);/u)[1]);

  assert.deepEqual([...shell].sort(), shipped.filter((name) => name !== 'sw.js' && name !== '.nojekyll')
    .map((name) => './' + name).sort());
  for (const name of ['probe.html', 'probe.mjs', 'probe-sample.pdf', '.nojekyll', 'reader.mjs', 'claim-format.mjs',
    'vendor/pdfjs/pdf.min.mjs', 'vendor/pdfjs/pdf.worker.min.mjs', 'vendor/pdfjs/wasm/openjpeg.wasm',
    'vendor/katex/fonts/KaTeX_Math-Italic.woff2']) assert.ok(shipped.includes(name), `the site ships ${name}`);
  assert.ok(!shipped.includes('platform-android.mjs'), 'the Android bridge never reaches the site');
  // The app page ships exactly when its PWA bridge exists.
  assert.equal(fs.existsSync(path.join(mobile, 'platform-pwa.mjs')), shipped.includes('platform.mjs'));
  assert.equal(shipped.includes('platform.mjs'), shipped.includes('index.html'));
  assert.equal(summary.entry, shipped.includes('index.html') ? './index.html' : './probe.html');
  assert.match(worker, new RegExp(`const CACHE = "ka-shell-${summary.version}";`, 'u'));
  assert.equal(buildMobile({ out, probe: true }).version, summary.version, 'an unchanged tree rebuilds to the same version');
});

test('the build command line accepts the options the Pages workflow passes', (t) => {
  const tool = fileURLToPath(new URL('../tools/build-mobile.mjs', import.meta.url));
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ka-pwa-cli-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  // Run from the temp directory: a relative --out must never touch the working tree.
  const run = (args) => execFileSync(process.execPath, [tool, ...args],
    { encoding: 'utf8', cwd: os.tmpdir(), stdio: ['ignore', 'pipe', 'pipe'] });

  const absolute = path.join(base, 'site');
  assert.match(run(['--probe', '--out', absolute]), /built \d+ file\(s\).*\n.*entry \.\/probe\.html/u);
  assert.ok(fs.existsSync(path.join(absolute, 'sw.js')));
  assert.match(run(['--probe', '--out', path.basename(base)]), /built \d+ file\(s\)/u, 'a relative --out resolves against the working directory');
  assert.ok(fs.existsSync(path.join(base, 'sw.js')));
  assert.throws(() => run(['--probe', '--out']), /Usage:/u, 'a flag without its value is rejected');
  assert.throws(() => run(['--force']), /Usage:/u, 'an unknown flag is rejected');
});
