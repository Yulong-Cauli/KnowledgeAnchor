#!/usr/bin/env node
// Fault injection for the iOS probe page (web/mobile/probe-core.mjs). The
// checks run in Node against storage, workers and digests that fail in
// controlled ways, and each case asserts the verdict the page must show. Run
// with the rest: node --test tests/*test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AUTO, OPFS_IDS, OVERWRITE_FALLBACK, beginRun, checkInflate, checkOpfs, checkPersist, checkSha256, checkWorker, coldStart,
  describePick, finishRun, linkVerdict, loadState, opfsPattern, opfsWindows, pickVerdict, readWholeFile, record, report, sliceProblem,
  summarize, workerLimits } from '../web/mobile/probe-core.mjs';

const failure = (name, message = name) => Object.assign(new Error(message), { name });
const results = () => {
  const entries = {};
  return { entries, record: (id, entry) => { entries[id] = { ...entry, at: 'now' }; } };
};
const settled = (work) => {
  const done = results();
  return work(done.record).then(() => done.entries);
};

// ------------------------------------------------------------- storage ---
// An in-memory OPFS shaped like the real handles. The options make single
// operations lie, the way a broken implementation would.
function fakeOpfs({ write, slice, overwrite = 'replace', move, remove = 'recursive', seed } = {}) {
  class Entry {
    constructor(name, parent) { this.name = name; this.parent = parent; }
  }
  class FileHandle extends Entry {
    data = new Uint8Array();
    async createWritable() {
      const file = this;
      const parts = [];
      return {
        async write(data) { parts.push(typeof data === 'string' ? new TextEncoder().encode(data) : new Uint8Array(data)); },
        async close() {
          const joined = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
          let at = 0;
          for (const part of parts) { joined.set(part, at); at += part.length; }
          file.data = write ? write(file.name, joined) : joined;
        },
      };
    }
    // Like a real File: slice() is synchronous and returns a Blob.
    async getFile() {
      const file = this;
      const blobOf = (start, end) => new Blob([new Uint8Array(file.data.subarray(start, end))]);
      return {
        get size() { return file.data.length; },
        arrayBuffer: async () => new Uint8Array(file.data).buffer,
        slice(start, end) { const blob = blobOf(start, end); return slice ? slice(start, end, file, blob) : blob; },
        get stream() { return function* stream() {}; },
      };
    }
    async move(name) {
      if (move) return move(this, name);
      if (this.parent.entries.has(name) && overwrite !== 'replace') {
        if (overwrite === 'throw') throw failure('InvalidModificationError', 'A file with that name already exists');
        if (overwrite === 'noop') return;
        // Says nothing, yet the target ends up holding something else.
        this.parent.entries.set(name, Object.assign(new FileHandle(name, this.parent), { data: new TextEncoder().encode('garbage') }));
        this.parent.entries.delete(this.name);
        return;
      }
      this.parent.entries.delete(this.name);
      this.name = name;
      this.parent.entries.set(name, this);
    }
  }
  class DirectoryHandle extends Entry {
    entries = new Map();
    async getDirectoryHandle(name, { create = false } = {}) {
      const entry = this.entries.get(name);
      if (entry instanceof DirectoryHandle) return entry;
      if (entry || !create) throw failure('NotFoundError', `no directory ${name}`);
      const made = new DirectoryHandle(name, this);
      this.entries.set(name, made);
      return made;
    }
    async getFileHandle(name, { create = false } = {}) {
      const entry = this.entries.get(name);
      if (entry instanceof FileHandle) return entry;
      if (entry || !create) throw failure('NotFoundError', `no file ${name}`);
      const made = new FileHandle(name, this);
      this.entries.set(name, made);
      return made;
    }
    async *keys() { for (const key of this.entries.keys()) yield key; }
    async removeEntry(name, { recursive = false } = {}) {
      if (remove === 'noop') return;
      if (remove === 'throws') throw failure('NoModificationAllowedError', 'read-only file system');
      const entry = this.entries.get(name);
      if (!entry) throw failure('NotFoundError', `no entry ${name}`);
      if (remove === 'oneByOne') {
        if (recursive) throw new TypeError('The recursive option is not supported');
        if (entry instanceof DirectoryHandle && entry.entries.size) throw failure('InvalidModificationError', 'The directory is not empty');
      }
      this.entries.delete(name);
    }
  }
  const root = new DirectoryHandle('', null);
  if (seed) seed(root);
  return { getDirectory: async () => root, root };
}

// What an earlier run left behind: the probe directory with a correct a.bin in it.
const seedProbe = async (root, { stuck = false } = {}) => {
  const dir = await root.getDirectoryHandle('ka-probe', { create: true });
  const old = await dir.getFileHandle('a.bin', { create: true });
  old.data = opfsPattern();
  if (stuck) root.removeEntry = async () => {};
  return dir;
};

const WINDOWS = opfsWindows();
const UNALIGNED = WINDOWS[2][1];
const onlyAt = (start, change) => (from, end, file, blob) => (from === start ? change(from, end, file) : blob);

test('the OPFS pattern differs from offset to offset, so no slice can stand in for another', () => {
  const pattern = opfsPattern();
  const slices = WINDOWS.map(([, start, end]) => pattern.subarray(start, end));
  assert.ok(slices.every((slice) => slice.some((value) => value !== 0)), 'no window is all zeros');
  for (const [i, a] of slices.entries()) {
    for (const [j, b] of slices.entries()) if (i !== j) assert.notDeepEqual([...a], [...b], `windows ${i} and ${j} differ`);
  }
  assert.deepEqual(WINDOWS.map(([, start]) => start % 4096), [0, 0, 12345 % 4096, 0, 4089], 'aligned, unaligned and end-of-file windows are covered');
  assert.ok(WINDOWS[2][1] % 4096 !== 0 && WINDOWS.at(-1)[1] % 4096 !== 0, 'two windows start off the block boundary');
  assert.equal(WINDOWS.at(-1)[2], pattern.length);
  // The comparison reads everything, not two endpoints.
  const expected = new Uint8Array([1, 2, 3, 0, 0, 6]);
  assert.equal(sliceProblem(expected, new Uint8Array([1, 2, 3, 0, 0, 6])), null);
  assert.match(sliceProblem(expected, new Uint8Array([1, 2, 9, 0, 0, 6])), /第 2 字节应为 3，读到 9/u, 'a byte in the middle');
  assert.match(sliceProblem(expected, new Uint8Array([1, 2, 3])), /长度不对：读到 3 字节，期望 6 字节/u);
  assert.match(sliceProblem(expected, new Uint8Array(6)), /整段读到 0/u);
});

test('OPFS passes only when every window comes back complete and correct', async () => {
  const entries = await settled((record) => checkOpfs(fakeOpfs(), record));
  assert.deepEqual(Object.fromEntries(OPFS_IDS.map((id) => [id, entries[id].result])), Object.fromEntries(OPFS_IDS.map((id) => [id, 'pass'])));
  assert.match(entries['opfs-slice'].detail, /读 5 个区间，逐字节比对全部正确/u);
  for (const [label] of WINDOWS) assert.ok(entries['opfs-slice'].detail.includes(`${label}正确`), label);
  assert.match(entries['opfs-rename'].detail, /目标内容正确，源文件已消失/u);
  assert.match(entries['opfs-overwrite'].detail, /目标内容换成了源文件的内容，源路径已消失/u);
  assert.match(entries['opfs-remove'].detail, /删除后 nested 目录已消失；清理后 ka-probe 目录已消失/u);
});

test('a slice of zeros, a corrupted byte, a wrong offset and a short read each fail the read check', async () => {
  // The honest slice of a window, with a change applied to its bytes.
  const honest = (file, start, end) => new Blob([new Uint8Array(file.data.subarray(start, end))]);
  const changed = (change) => (start, end, file) => new Blob([change(new Uint8Array(file.data.subarray(start, end)))]);
  const zeros = (start, end) => new Blob([new Uint8Array(end - start)]);
  const cases = [
    ['all zeros', onlyAt(UNALIGNED, zeros), /非对齐.*内容不对：整段读到 0/u],
    ['one byte changed in the middle', onlyAt(UNALIGNED, changed((data) => { data[data.length >> 1] ^= 1; return data; })), /非对齐.*第 32768 字节应为 \d+，读到 \d+/u],
    ['content of another offset', onlyAt(UNALIGNED, (start, end, file) => honest(file, start + 4096, end + 4096)), /非对齐.*第 0 字节应为 \d+，读到 \d+/u],
    ['one byte short', onlyAt(UNALIGNED, (start, end, file) => honest(file, start, end - 1)), /非对齐.*长度不对：读到 65535 字节，期望 65536 字节/u],
    ['zeros at the end of the file', onlyAt(WINDOWS[3][1], zeros), /末尾 64 KiB（止于文件末尾）.*内容不对：整段读到 0/u],
    ['zeros in the first window', onlyAt(0, zeros), /文件开头 64 KiB（对齐）.*内容不对：整段读到 0/u],
    ['the last byte of the file wrong', onlyAt(WINDOWS[4][1], changed((data) => { data[data.length - 1] ^= 128; return data; })), /末尾 4096\+7 字节.*第 4102 字节/u],
  ];
  for (const [what, fault, reason] of cases) {
    const entries = await settled((record) => checkOpfs(fakeOpfs({ slice: fault }), record));
    assert.equal(entries.opfs.result, 'pass', what);
    assert.equal(entries['opfs-slice'].result, 'fail', what);
    assert.match(entries['opfs-slice'].detail, reason, what);
    // One wrong position among five is enough; the others are still reported.
    assert.match(entries['opfs-slice'].detail, /有 1 个不对/u, what);
    assert.equal(entries['opfs-slice'].detail.split('正确（').length - 1, 4, `${what}: the four sound windows pass`);
  }
});

test('a write that fails or stores something else never leaves an earlier success standing', async () => {
  const unchanged = { 'opfs-slice': /未执行：写入没有成功，不去读可能残留的旧文件/u };
  const cases = [
    ['the write throws', { seed: seedProbe, write: () => { throw failure('QuotaExceededError', 'quota'); } },
      /写入或读回失败：QuotaExceededError：quota/u, unchanged],
    ['the file comes back as zeros', { write: (name, data) => new Uint8Array(data.length) }, /内容不对：整段读到 0，从区间内第 0 字节起就不对/u, unchanged],
    ['the file comes back short', { write: (name, data) => data.subarray(0, 1000) }, /内容不对：长度不对：读到 1000 字节，期望 4194304 字节/u, unchanged],
    ['one byte is stored wrong', { seed: seedProbe, write: (name, data) => { data[2097153] ^= 4; return data; } }, /内容不对：区间内第 2097153 字节应为 \d+，读到 \d+/u, unchanged],
    ['the write reports success and stores nothing', { seed: seedProbe, write: () => new Uint8Array(0) }, /内容不对：长度不对：读到 0 字节，期望 4194304 字节/u, unchanged],
  ];
  for (const [what, options, reason, dependents] of cases) {
    // The old file holds exactly the right content: reading it would pass if the failed write were ignored.
    const entries = await settled((record) => checkOpfs(fakeOpfs(options), record));
    assert.equal(entries.opfs.result, 'fail', what);
    assert.match(entries.opfs.detail, reason, what);
    for (const [id, expected] of Object.entries(dependents)) {
      assert.equal(entries[id].result, 'skip', `${what}: ${id}`);
      assert.match(entries[id].detail, expected, what);
    }
  }
});

test('rename and overwrite are judged apart', async () => {
  const cases = [
    ['overwriting works', { overwrite: 'replace' }, 'pass', /可以覆盖已有文件/u, undefined],
    ['overwriting is refused', { overwrite: 'throw' }, 'limit', /不能覆盖已有文件：InvalidModificationError：A file with that name already exists/u, OVERWRITE_FALLBACK],
    ['overwriting silently does nothing', { overwrite: 'noop' }, 'fail', /没有报错，但什么也没发生/u, undefined],
    ['overwriting stores something else', { overwrite: 'wrong' }, 'fail', /结果不对（目标内容「garbage」，源文件已消失）/u, undefined],
  ];
  for (const [what, options, result, reason, limit] of cases) {
    const entries = await settled((record) => checkOpfs(fakeOpfs(options), record));
    assert.equal(entries['opfs-rename'].result, 'pass', what);
    assert.equal(entries['opfs-overwrite'].result, result, what);
    assert.match(entries['opfs-overwrite'].detail, reason, what);
    assert.equal(entries['opfs-overwrite'].limit, limit, what);
  }
  // A device where even renaming fails says so twice, and never claims overwrite works.
  const broken = await settled((record) => checkOpfs(fakeOpfs({ move: () => { throw failure('NotAllowedError', 'no move'); } }), record));
  assert.equal(broken['opfs-rename'].result, 'fail');
  assert.match(broken['opfs-rename'].detail, /move 改名失败：NotAllowedError：no move/u);
  assert.equal(broken['opfs-overwrite'].result, 'skip');
  assert.match(broken['opfs-overwrite'].detail, /未执行：改名没有成功/u);
  // A move that leaves the source in place is not a rename.
  const copied = await settled((record) => checkOpfs(fakeOpfs({ move: async (file, name) => {
    file.parent.entries.set(name, Object.assign(Object.create(Object.getPrototypeOf(file)), { name, parent: file.parent, data: file.data }));
  } }), record));
  assert.equal(copied['opfs-rename'].result, 'fail');
  assert.match(copied['opfs-rename'].detail, /目标内容正确，源文件仍在/u);
  assert.equal(copied['opfs-overwrite'].result, 'skip');
});

test('removing a directory is confirmed by its absence, and no run depends on what the last one left', async () => {
  const working = fakeOpfs();
  const first = await settled((record) => checkOpfs(working, record));
  assert.equal(first['opfs-remove'].result, 'pass');
  assert.match(first['opfs-remove'].detail, /removeEntry\(\{recursive: true\}\) 可用/u);
  assert.equal(await working.root.getDirectoryHandle('ka-probe').then(() => 'still there', (error) => error.name), 'NotFoundError');
  const second = await settled((record) => checkOpfs(working, record));
  assert.equal(second['opfs-remove'].result, 'pass', 'running again on the same storage');

  const seeded = await settled((record) => checkOpfs(fakeOpfs({ seed: seedProbe }), record));
  assert.deepEqual(seeded['opfs-slice'].result, 'pass', 'the leftover file does not stand in for this run');

  const cases = [
    ['nothing is removed', { remove: 'noop' }, 'fail', /删除后 nested 目录仍在；清理后 ka-probe 目录仍在/u],
    ['recursive removal is refused', { remove: 'oneByOne' }, 'pass',
      /^删除后 nested 目录已消失；清理后 ka-probe 目录已消失；removeEntry\(\{recursive: true\}\) 不可用（TypeError：The recursive option is not supported），改为逐项删除$/u],
    ['removal throws', { remove: 'throws' }, 'fail', /^删除目录失败：NoModificationAllowedError：read-only file system$/u],
  ];
  for (const [what, options, result, reason] of cases) {
    const entries = await settled((record) => checkOpfs(fakeOpfs(options), record));
    assert.equal(entries['opfs-remove'].result, result, what);
    assert.match(entries['opfs-remove'].detail, reason, what);
  }
  // Leftovers that cannot be removed stop the storage checks before anything is measured.
  const stuck = await settled((record) => checkOpfs(fakeOpfs({ seed: (root) => seedProbe(root, { stuck: true }) }), record));
  for (const id of OPFS_IDS) assert.equal(stuck[id].result, 'fail', id);
  assert.match(stuck.opfs.detail, /无法从空目录开始检查：Error：上次留下的 ka-probe 目录删不掉/u);
  // No OPFS at all is a failure of every storage check, not a pass by absence.
  const none = await settled((record) => checkOpfs(undefined, record));
  for (const id of OPFS_IDS) assert.equal(none[id].result, 'fail', id);
  const broken = await settled((record) => checkOpfs({ getDirectory: async () => { throw failure('SecurityError', 'opaque origin'); } }, record));
  for (const id of OPFS_IDS) assert.equal(broken[id].result, 'fail', id);
});

test('the stream and hash checks fail when the result is wrong, not only when something throws', async () => {
  const one = await settled((record) => checkInflate(record, globalThis, { big: 1 << 20 }));
  assert.equal(one.inflate.result, 'pass');
  assert.match(one.inflate.detail, /deflate-raw 已知向量正确；gzip 已知向量正确.*内容一致/u);
  const vector = '887LL89JTUlPdcxLzsgvUni+bPfzXftftK96trhBoSixXDclNS0nsSRV4dGcyQreo4pHFY8qHlU8qnhU8fBSDAA=';
  const cases = [
    ['a vector with one byte changed', { vectors: { 'deflate-raw': vector.replace('887L', '887M') } }, /fail/u, /deflate-raw/u],
    ['nothing to decompress with', { DecompressionStream: undefined }, /fail/u, /没有 DecompressionStream/u],
    ['text that is not the expected one', { text: 'text that is not the expected one' }, /fail/u, /解出的内容不对/u],
  ];
  const streams = { DecompressionStream, CompressionStream, Response, Blob, atob };
  for (const [what, env, result, reason] of cases) {
    const entry = (await settled((record) => checkInflate(record, { ...streams, ...env }, env))).inflate;
    assert.equal(entry.result, 'fail', what);
    assert.match(entry.detail, reason, what);
  }
  const subtle = globalThis.crypto.subtle;
  const good = await settled((record) => checkSha256(record, { subtle, isSecureContext: true, bigBytes: 1 << 20 }));
  assert.equal(good.sha256.result, 'pass');
  assert.match(good.sha256.detail, /已知向量正确；单个 1(\.0)? MiB 缓冲区求哈希 \d+ ms/u);
  const hashing = [
    ['no crypto.subtle', {}, /没有 crypto\.subtle（安全上下文：是）/u],
    ['a digest that is off', { subtle: { digest: async () => new Uint8Array(32).buffer } }, /已知向量错误/u],
    ['a digest that throws', { subtle: { digest: async () => { throw failure('OperationError', 'blocked'); } } }, /OperationError：blocked/u],
  ];
  for (const [what, env, reason] of hashing) {
    const entry = (await settled((record) => checkSha256(record, { isSecureContext: true, bigBytes: 1 << 20, ...env }))).sha256;
    assert.equal(entry.result, 'fail', what);
    assert.match(entry.detail, reason, what);
  }
});

// ----------------------------------------------------- service worker ---
const PAGE = 'https://example.invalid/KnowledgeAnchor/probe.html';
const SCOPE = 'https://example.invalid/KnowledgeAnchor/';
const urlOf = (file) => new URL('./' + file, PAGE).href;
const FILES = ['probe.html', 'probe.mjs', 'vendor/pdfjs/wasm/openjpeg.wasm', 'build.json', 'sw.js', '.nojekyll'];
const build = (version, files = FILES) => ({ builder: 'ka-mobile-pwa', version, entry: './probe.html', files: files.map((path) => ({ path })) });
const cacheOf = (names) => {
  const caches = Object.fromEntries(Object.entries(names).map(([name, files]) => [name, new Set(files.map(urlOf))]));
  return {
    has: async (name) => name in caches,
    match: async (url, { cacheName }) => (caches[cacheName]?.has(url) ? { ok: true } : undefined),
  };
};

// A service worker container whose every stage can be made to fail. `old` is
// the version already running, `fresh` the one that registers now.
// fetch() hands the published manifest to the check; offline worlds say so.
function fakeWorkers({ old, fresh, leftover, outcome = 'activate', claim = true, controlled = true, silent = false, offline = false, online, register: hook,
  startAfter = 20, shown = 0, hold = false } = {}) {
  const listeners = new Map();
  const emit = (type, event = {}) => { for (const fn of [...(listeners.get(type) ?? [])]) fn(event); };
  const make = (version) => ({ version, state: 'parsed', handlers: new Map(),
    addEventListener(type, fn) { this.handlers.set(type, [...(this.handlers.get(type) ?? []), fn]); },
    removeEventListener(type, fn) { this.handlers.set(type, (this.handlers.get(type) ?? []).filter((f) => f !== fn)); },
    postMessage(data) {
      if (!silent && data?.type === 'ka-version') setTimeout(() => emit('message', { data: { type: 'ka-version', version }, source: this }), 0);
    } });
  // `leftover` is a worker an earlier build left waiting, never activated.
  const registration = { scope: SCOPE, installing: null, waiting: leftover ? Object.assign(make(leftover), { state: 'installed' }) : null,
    active: old ? make(old) : null, handlers: new Map(),
    addEventListener(type, fn) { this.handlers.set(type, [...(this.handlers.get(type) ?? []), fn]); },
    removeEventListener(type, fn) { this.handlers.set(type, (this.handlers.get(type) ?? []).filter((f) => f !== fn)); } };
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  const container = {
    controller: old && controlled ? registration.active : null,
    addEventListener: (type, fn) => listeners.set(type, [...(listeners.get(type) ?? []), fn]),
    removeEventListener: (type, fn) => listeners.set(type, (listeners.get(type) ?? []).filter((f) => f !== fn)),
    getRegistrations: async () => (old ? [registration] : []),
    register: async () => {
      if (hook) return hook(registration);
      if (fresh) {
        const worker = make(fresh);
        const change = (state) => { worker.state = state; for (const fn of [...(worker.handlers.get('statechange') ?? [])]) fn(); };
        // A browser starts an update on its own time, startAfter after register() has answered.
        // Infinity is never: nothing is scheduled, so no timer is left to hold the process open.
        if (startAfter < Infinity) setTimeout(() => {
          worker.state = 'installing';
          registration.installing = worker;
          for (const fn of [...(registration.handlers.get('updatefound') ?? [])]) fn();
          // …and shows the installation only for as long as `shown` before it ends one way or the other.
          setTimeout(() => {
            if (outcome === 'redundant') { change('redundant'); registration.installing = null; return; }
            if (outcome === 'stuck') return;
            change('installed');
            if (outcome === 'waiting') { registration.installing = null; registration.waiting = worker; return; }
            // Some browsers answer register() only once the update is installed.
            if (hold) release(registration);
            change('activating');
            change('activated');
            registration.installing = null;
            registration.active = worker;
            if (claim) setTimeout(() => { container.controller = worker; emit('controllerchange'); }, 5);
          }, shown);
        }, startAfter);
      }
      return hold ? held : registration;
    },
  };
  // fetch() answers with the manifest the check is given. Offline, the request
  // that insists on the network fails; only a shell that cached the list answers the other one.
  let asked = 0;
  const fetch = async (url, init) => {
    asked += 1;
    const fromServer = init?.cache === 'reload';
    if (offline && (fromServer || !served)) throw failure('TypeError', 'Failed to fetch');
    return { ok: true, json: async () => (fromServer ? published?.manifest ?? null : served) };
  };
  const run = (record, build, limits) => {
    published = build;
    return checkWorker(record, {
      serviceWorker: container, caches: cacheOf(build?.caches ?? {}), fetch,
      scriptUrl: './sw.js', buildUrl: './build.json', baseUrl: PAGE, isSecureContext: true, navigation: undefined, online,
    }, { limits });
  };
  let published = null;
  let served = null;
  return { run, registration, container, fetches: () => asked, offlineShell: (manifest) => { served = manifest; } };
};

const LIMIT = workerLimits(900); // short on purpose: a check that waits forever is the bug
const timedRun = async (world, published, limits = LIMIT) => {
  const done = results();
  let calls = 0;
  const start = performance.now();
  await world.run((id, entry) => { calls += 1; done.record(id, entry); }, published, limits);
  return { ...done.entries.worker, calls, ms: performance.now() - start };
};
const shell = (version, files = FILES) => ({ manifest: build(version, files), caches: { ['ka-shell-' + version]: files } });

test('the worker check passes when the published shell is installed, cached whole and in control', async () => {
  const fresh = await timedRun(fakeWorkers({ fresh: 'aaaa1111' }), shell('aaaa1111'));
  assert.equal(fresh.result, 'pass');
  assert.equal(fresh.stage, null);
  assert.equal(fresh.calls, 1, 'the check ends once');
  assert.match(fresh.detail, /已注册，scope \/KnowledgeAnchor\/；新版本已安装并激活；离线外壳版本 aaaa1111，与服务器一致；清单 4 项全部已缓存；本页已被接管；导航来源 未报告，传输 \? 字节/u);
  assert.ok(fresh.ms < LIMIT.total, `ends before the limit (${fresh.ms.toFixed(0)} ms)`);

  // An update that installs takes over from the version that was running.
  const update = await timedRun(fakeWorkers({ old: '0000aaaa', fresh: 'aaaa1111' }), shell('aaaa1111'));
  assert.equal(update.result, 'pass');
  assert.match(update.detail, /新版本已安装并激活；离线外壳版本 aaaa1111，与服务器一致/u);
  // A worker that an earlier build left waiting has nothing to do with this one.
  const leftover = await timedRun(fakeWorkers({ old: 'aaaa1111', leftover: '0000aaaa' }), shell('aaaa1111'));
  assert.equal(leftover.result, 'pass', 'the running shell is the published one');
  assert.ok(leftover.ms < 400, `not kept waiting on the old worker (${leftover.ms.toFixed(0)} ms)`);
});

test('a registration that fails, or never answers, ends the check at its limit with the stage named', async () => {
  const cases = [
    ['the browser rejects the registration', { register: () => { throw failure('TypeError', 'ServiceWorker cannot be started'); } },
      /注册失败：TypeError：ServiceWorker cannot be started/u, 350],
    ['the script has a syntax error', { register: async () => { throw failure('ServiceWorkerError', 'Script failed to parse'); } },
      /注册失败：ServiceWorkerError：Script failed to parse/u, 350],
    // register() may be held until an update has been installed, so it gets the whole budget and no less.
    ['the registration never settles', { register: () => new Promise(() => {}) },
      /注册超过 0\.9 秒/u, LIMIT.total + 250],
  ];
  for (const [what, options, reason, bound] of cases) {
    const entry = await timedRun(fakeWorkers(options), shell('aaaa1111'));
    assert.equal(entry.result, 'fail', what);
    assert.equal(entry.stage, 'register', what);
    assert.match(entry.detail, reason, what);
    assert.equal(entry.calls, 1, what);
    assert.ok(entry.ms < bound, `${what}: reports after ${entry.ms.toFixed(0)} ms`);
  }
  const none = await settled((record) => checkWorker(record, { serviceWorker: undefined }));
  assert.equal(none.worker.result, 'fail');
  assert.equal(none.worker.stage, 'register');
});

test('an installation that fails is reported at once, and never as a pass for the new version', async () => {
  const broken = '新版本安装失败（worker 状态 redundant）';
  // Fresh profile: there is nothing to fall back on.
  const fresh = await timedRun(fakeWorkers({ fresh: 'aaaa1111', outcome: 'redundant', claim: false }), shell('aaaa1111'));
  assert.equal(fresh.result, 'fail');
  assert.equal(fresh.stage, 'install');
  assert.match(fresh.detail, new RegExp(`${broken}；ka-shell-aaaa1111 里清单已全部缓存，失败发生在缓存之后；本页没有被接管`));
  assert.equal(fresh.calls, 1);
  assert.ok(fresh.ms < 300, `reported after ${fresh.ms.toFixed(0)} ms, long before the ${LIMIT.total} ms limit`);

  // An old version still controls the page: the new one failing is not the new one passing.
  const stale = await timedRun(fakeWorkers({ old: '0000aaaa', fresh: 'aaaa1111', outcome: 'redundant' }), shell('aaaa1111'));
  assert.equal(stale.result, 'fail');
  assert.equal(stale.stage, 'install');
  assert.match(stale.detail, /旧版本仍在控制本页/u);
  // What the failed version managed to cache is kept, so the missing file can be found.
  const cases = [
    ['the cache was never opened', { manifest: build('aaaa1111'), caches: {} }, 'ka-shell-aaaa1111 缓存没有建立'],
    ['some files got in', { manifest: build('aaaa1111'), caches: { 'ka-shell-aaaa1111': ['probe.html'] } },
      'ka-shell-aaaa1111 里已有 1/4 项，缺：build.json、probe.mjs、vendor/pdfjs/wasm/openjpeg.wasm'],
  ];
  for (const [what, published, note] of cases) {
    const entry = await timedRun(fakeWorkers({ fresh: 'aaaa1111', outcome: 'redundant' }), published);
    assert.equal(entry.result, 'fail', what);
    assert.match(entry.detail, new RegExp(`${broken}；${note}；本页没有被接管`), what);
  }
});

test('a shell that is installed but never ready, missing files or not in control is not a pass', async () => {
  const cases = [
    ['installation never ends', { fresh: 'aaaa1111', outcome: 'stuck' }, shell('aaaa1111'), 'install',
      /新版本安装超过 0\.9 秒没有结束（状态 installing）/u, LIMIT.total + 250],
    ['installed but never activated', { fresh: 'aaaa1111', outcome: 'waiting' }, shell('aaaa1111'), 'install',
      /新版本已安装但一直未激活超过 0\.9 秒没有结束（状态 installed）/u, LIMIT.total + 250],
    ['never takes control of the page', { fresh: 'aaaa1111', claim: false }, shell('aaaa1111'), 'control',
      /外壳版本 aaaa1111 已就绪，但本页没有被接管/u, LIMIT.total],
    ['one shell file is not cached', { fresh: 'aaaa1111' }, { manifest: build('aaaa1111'),
      caches: { 'ka-shell-aaaa1111': FILES.filter((file) => !file.endsWith('.wasm')) } }, 'cache',
      /外壳版本 aaaa1111 的缓存缺 1 项：vendor\/pdfjs\/wasm\/openjpeg\.wasm/u, LIMIT.total],
    ['the cache of the version is not there', { fresh: 'aaaa1111' }, { manifest: build('aaaa1111'), caches: {} }, 'cache',
      /外壳版本 aaaa1111 的缓存 ka-shell-aaaa1111 不存在/u, LIMIT.total],
    ['the new version never starts installing', { old: '0000aaaa' }, { manifest: build('aaaa1111'), caches: {} }, 'install',
      /发布的是 aaaa1111 版，运行中的仍是 0000aaaa 版，0\.9 秒内新版没有安装成功；ka-shell-aaaa1111 缓存没有建立；旧版本仍在控制本页/u, LIMIT.total + 250],
    ['no worker shows up at all', {}, shell('aaaa1111'), 'install',
      /注册后 0\.9 秒内没有出现可用的 Service Worker/u, LIMIT.total + 250],
    ['the worker does not say which version it is', { fresh: 'aaaa1111', silent: true }, shell('aaaa1111'), 'ready',
      /外壳已激活，但不回答版本查询，无法确认它是哪一版/u, LIMIT.total + 250],
    ['what got installed is not what is published', { old: '0000aaaa', fresh: '0000aaaa' }, shell('aaaa1111'), 'ready',
      /激活后的外壳是 0000aaaa 版，发布的是 aaaa1111 版/u, LIMIT.total + 250],
  ];
  for (const [what, options, published, stage, reason, bound] of cases) {
    const entry = await timedRun(fakeWorkers(options), published);
    assert.equal(entry.result, 'fail', what);
    assert.equal(entry.stage, stage, what);
    assert.match(entry.detail, reason, what);
    assert.equal(entry.calls, 1, what);
    assert.ok(entry.ms < bound, `${what}: ended after ${entry.ms.toFixed(0)} ms, the limit is ${bound} ms`);
  }
});

// Measured in Chrome 158: register() answers at once and an update shows up
// 0.25 to 1.3 s later; a failing installation is visible for about 100 ms; and
// register() is sometimes held until the update is installed.
test('how a browser times an update changes nothing in the verdict', async () => {
  const budget = workerLimits(3000);
  const cases = [
    ['an update that comes late and fails in passing', { old: '0000aaaa', fresh: 'aaaa1111', outcome: 'redundant', startAfter: 1200, shown: 100 }, shell('aaaa1111'),
      'fail', 'install', /新版本安装失败（worker 状态 redundant）；ka-shell-aaaa1111 里清单已全部缓存，失败发生在缓存之后；旧版本仍在控制本页/u, [1100, 2900]],
    // Nothing to wait for any more: the last eighth of the budget is kept for an answer that could still come.
    ['an update that never comes', { old: '0000aaaa', startAfter: Infinity }, { manifest: build('aaaa1111'), caches: {} },
      'fail', 'install', /发布的是 aaaa1111 版，运行中的仍是 0000aaaa 版，3 秒内新版没有安装成功；ka-shell-aaaa1111 缓存没有建立；旧版本仍在控制本页/u, [2400, 3250]],
    ['register() is held until the update is installed', { old: '0000aaaa', fresh: 'aaaa1111', hold: true, shown: 500 }, shell('aaaa1111'),
      'pass', null, /新版本已安装并激活；离线外壳版本 aaaa1111，与服务器一致/u, [500, 2900]],
    ['a registration that takes over a third of the budget and succeeds', { fresh: 'aaaa1111', startAfter: 1300 }, shell('aaaa1111'),
      'pass', null, /离线外壳版本 aaaa1111，与服务器一致；清单 4 项全部已缓存；本页已被接管/u, [1300, 2900]],
    ['a registration that outlives the whole budget', { fresh: 'aaaa1111', startAfter: Infinity }, shell('aaaa1111'),
      'fail', 'install', /注册后 3 秒内没有出现可用的 Service Worker/u, [2400, 3250]],
  ];
  for (const [what, options, published, result, stage, reason, [earliest, latest]] of cases) {
    const entry = await timedRun(fakeWorkers(options), published, budget);
    assert.equal(entry.result, result, what);
    assert.equal(entry.stage, stage, what);
    assert.match(entry.detail, reason, what);
    assert.ok(entry.ms >= earliest && entry.ms < latest, `${what}: ended after ${entry.ms.toFixed(0)} ms`);
  }
});

test('offline, the version is taken from the shell and a pass says what was and was not checked', async () => {
  const cached = fakeWorkers({ fresh: 'aaaa1111', offline: true, online: false });
  cached.offlineShell(build('aaaa1111', FILES));
  const entry = await timedRun(cached, shell('aaaa1111'));
  assert.equal(entry.result, 'pass');
  assert.match(entry.detail, /离线外壳版本 aaaa1111，与外壳缓存的清单一致；清单 4 项全部已缓存/u);
  assert.equal(cached.fetches(), 1, 'a browser that says offline is not sent to ask the network');
  const blindOffline = fakeWorkers({ fresh: 'ffff2222', offline: true });
  blindOffline.offlineShell(build('ffff2222', FILES));
  assert.equal((await timedRun(blindOffline, shell('ffff2222'))).result, 'pass', '…while a browser that still says online tries the network first');
  assert.equal(blindOffline.fetches(), 2);
  const unknown = await timedRun(fakeWorkers({ old: '0000aaaa', offline: true }), shell('bbbb2222'));
  assert.equal(unknown.result, 'fail');
  assert.equal(unknown.stage, 'manifest');
  assert.match(unknown.detail, /build\.json 取不到/u);
});

test('a stale controller or an incomplete offline manifest cannot pass', async () => {
  const stuck = await timedRun(fakeWorkers({ old: 'old', fresh: 'new', claim: false }), shell('new'));
  assert.equal(stuck.result, 'fail');
  assert.equal(stuck.stage, 'control');
  const partial = shell('new');
  partial.caches['ka-shell-new'] = FILES.filter((name) => name !== 'build.json');
  const entry = await timedRun(fakeWorkers({ old: 'new' }), partial);
  assert.equal(entry.stage, 'cache');
  assert.match(entry.detail, /缺 1 项：build\.json/u);
});

// -------------------------------------------------------- persistence ---
// A StorageManager whose two calls answer as told; an Error is thrown instead.
const yields = (value) => async () => { if (value instanceof Error) throw value; return value; };
const manager = (persist, persisted) => ({ persist, persisted });

test('storage counts as persistent only when persisted() says so after the request', async () => {
  const before = 'persisted()（申请前）';
  const request = 'persist()（申请）';
  const after = 'persisted()（申请后）';
  const raw = (a, b, c) => `${before}${a}；${request}${b}；${after}${c}`;
  const keep = /请保留原始 \.ka 知识包/u;
  const [T, F, U] = ['= true', '= false', '= undefined'];
  let calls = 0;
  const cases = [
    ['granted', manager(yields(true), yields(true)), 'pass', `已持久化（申请后 persisted() = true）。${raw(T, T, T)}`, undefined],
    ['already persistent, request refused', manager(yields(false), yields(true)), 'pass', `已持久化（申请后 persisted() = true）。${raw(T, F, T)}`, undefined],
    ['refused', manager(yields(false), yields(false)), 'limit', `未获持久化（申请后 persisted() = false）。${raw(F, F, F)}`, keep],
    ['persistent before the request, not after', manager(yields(false), async () => calls++ === 0), 'limit', `未获持久化（申请后 persisted() = false）。${raw(T, F, F)}`, keep],
  ];
  for (const [what, source, result, detail, limit] of cases) {
    calls = 0;
    const entry = (await settled((record) => checkPersist(record, source))).persist;
    assert.equal(entry.result, result, what);
    assert.equal(entry.detail, detail, what);
    if (limit) assert.match(entry.limit, limit, what);
  }
  // Nothing that cannot be confirmed is shown as persistent.
  const throws = (name, message) => async () => { throw failure(name, message); };
  const gone = '抛出 UnknownError：gone';
  const denied = '抛出 NotAllowedError：not allowed';
  const missing = '接口不存在';
  const unconfirmed = [
    ['the request says yes, the state says no', manager(yields(true), yields(false)), 'fail',
      `无法确认是否已持久化：结果不一致，persist() 返回 true，申请后 persisted() 仍是 false。${raw(F, T, F)}`],
    ['persist() is missing', { persisted: yields(false) }, 'limit', `未获持久化（申请后 persisted() = false）。${raw(F, missing, F)}`],
    ['persisted() is missing', { persist: yields(true) }, 'fail', `无法确认是否已持久化：persisted() 接口不存在。${raw(missing, T, missing)}`],
    ['persist() throws', manager(throws('NotAllowedError', 'not allowed'), yields(false)), 'limit', `未获持久化（申请后 persisted() = false）。${raw(F, denied, F)}`],
    ['persisted() throws', manager(yields(true), throws('UnknownError', 'gone')), 'fail', `无法确认是否已持久化：persisted() ${gone}。${raw(gone, T, gone)}`],
    ['persisted() returns something else', manager(yields(true), yields(undefined)), 'fail', `无法确认是否已持久化：persisted() 返回 undefined，不是布尔值。${raw(U, T, U)}`],
    ['no StorageManager at all', undefined, 'fail', `无法确认是否已持久化：persisted() 接口不存在。${raw(missing, missing, missing)}`],
  ];
  for (const [what, source, result, detail] of unconfirmed) {
    const entry = (await settled((record) => checkPersist(record, source))).persist;
    assert.equal(entry.result, result, what);
    assert.equal(entry.detail, detail, what);
  }
});

// ------------------------------------------------------ manual checks ---
test('only a .ka picked through the filtered picker confirms that the filter lets .ka through', () => {
  const verdict = (name, picker = 'ka', size = 10) => pickVerdict(describePick({ name, size, type: '' }, picker));
  assert.deepEqual(Object.keys(verdict('notes.zip')), ['file-pick'], 'a ZIP says nothing about .ka');
  assert.equal(verdict('notes.zip')['file-pick'].result, 'note');
  assert.match(verdict('notes.zip')['file-pick'].detail, /选中的是ZIP 压缩包（notes\.zip），不是 \.ka；还没有确认能选中 \.ka/u);
  assert.deepEqual(Object.keys(verdict('demo.ka', 'any')), ['file-pick', 'file-visible']);
  assert.equal(verdict('demo.ka', 'any')['file-visible'].result, 'note', '.ka through the open picker does not confirm the filtered one');
  assert.match(verdict('demo.ka', 'any')['file-visible'].detail, /不能说明带过滤的选择器里 \.ka 是否可选/u);
  assert.equal(verdict('demo.ka')['file-visible'].result, 'pass');
  assert.match(verdict('demo.ka')['file-visible'].detail, /带过滤的选择器（accept="\.ka,\.zip"）里选中了 \.ka：demo\.ka/u);
  assert.equal(verdict('demo.KA')['file-pick'].result, 'pass', 'the extension is not case sensitive');
  assert.deepEqual(Object.keys(verdict('paper.pdf', 'any')), ['file-pick']);
  assert.equal(verdict('paper.pdf', 'any')['file-pick'].result, 'note');
  assert.equal(verdict('README', 'any')['file-pick'].result, 'note');
  assert.equal(describePick({ name: 'a.ka.zip', size: 1 }, 'ka').kind, 'zip', 'the last extension decides');
});

test('reading a file counts every byte, and a file that cannot be read says so', async () => {
  const file = new File(['abcdefghij'], 'demo.ka');
  assert.equal(await readWholeFile(file, 3), 10, 'a file read in chunks of 3');
  assert.equal(await readWholeFile(new File([], 'empty.ka')), 0);
  const unreadable = { size: 4096, slice: () => ({ arrayBuffer: async () => { throw failure('NotReadableError', 'gone'); } }) };
  await assert.rejects(readWholeFile(unreadable), /NotReadableError/u);
  const short = { size: 8192, slice: (start, end) => ({ arrayBuffer: async () => new Uint8Array(end - start - 1).buffer }) };
  assert.equal(await readWholeFile(short, 4096), 8190, 'a short read is visible in the total');
  assert.equal(await readWholeFile(short), 8191);
});

test('the two ways of opening a link are recorded apart', () => {
  assert.match(linkVerdict('a', 'safari').detail, /<a target="_blank">：跳到了 Safari/u);
  assert.equal(linkVerdict('a', 'safari').result, 'pass');
  assert.match(linkVerdict('b', 'nothing').detail, /点击事件里调用 window\.open\(\)：没有任何反应/u);
  assert.equal(linkVerdict('b', 'nothing').result, 'fail');
  assert.deepEqual([linkVerdict('b', 'inapp').result, linkVerdict('b', 'other').result], ['pass', 'note']);
});

// ---------------------------------------------------------- run store ---
const complete = (state) => {
  const run = beginRun(state, { at: '2026-12-14T01:00:00.000Z', mode: 'standalone', build: 'aaaa1111' });
  for (const [id] of AUTO) record(state, run.id, 'checks', id, { result: 'pass', detail: 'ok' });
  finishRun(state, { at: '2026-12-14T01:00:12.000Z' });
  return run;
};

test('a new run starts with nothing measured and keeps the earlier run apart', () => {
  const state = loadState(null);
  complete(state);
  assert.deepEqual(summarize(state.run.checks), { pass: AUTO.length, fail: 0, limit: 0, skip: 0, wait: 0 });
  const again = beginRun(state, { at: '2026-12-14T01:05:00.000Z', mode: 'standalone', build: 'bbbb2222' });
  assert.deepEqual(state.run.checks, {}, 'nothing is carried over');
  assert.deepEqual(summarize(state.run.checks), { pass: 0, fail: 0, limit: 0, skip: 0, wait: AUTO.length });
  assert.deepEqual(state.history.map((run) => run.id), [1]);

  // This round fails one check and skips another: no earlier pass fills the gaps.
  record(state, again.id, 'checks', 'opfs', { result: 'pass', detail: 'this round' });
  record(state, again.id, 'checks', 'worker', { result: 'fail', detail: '新版本安装失败' });
  record(state, again.id, 'checks', 'pdf', { result: 'skip', detail: '未执行' });
  const text = report(state, { generatedAt: '2026-12-14T01:05:09.000Z', samples: 'stale' });
  const automatic = text.slice(text.indexOf('[自动检查]'), text.indexOf('[需要操作的检查]'));
  assert.match(automatic, /PASS OPFS 写入并读回 — this round/u);
  assert.match(automatic, /FAIL Service Worker 离线外壳 — 新版本安装失败/u);
  assert.match(automatic, /SKIP pdf\.js 渲染样例 — 未执行/u);
  assert.match(automatic, /---- OPFS 随机读取 — （未记录）/u);
  assert.doesNotMatch(automatic, /PASS Markdown 与公式渲染/u, 'the pass of the earlier round is not repeated');
  assert.match(text, /通过 1 · 未过 1 · 限制 0 · 未执行 1 · 未做 8；未过关：OPFS 随机读取、/u);
  const history = text.slice(text.indexOf('[历史运行'), text.indexOf('[启动记录'));
  assert.match(history, /通过 11 · 未过 0 · 限制 0 · 未执行 0 · 未做 0/u, 'the earlier round is reported on its own');
  assert.match(text, /渲染样例：需要重跑/u);
});

test('the report names the build, the time, the mode and whether the run ended', () => {
  const state = loadState(null);
  const text = report(state);
  assert.match(text, /还没有运行过自动检查/u);
  const run = beginRun(state, { at: '2026-12-14T01:00:00.000Z', mode: 'tab', build: 'aaaa1111' });
  let text2 = report(state, { samples: 'pending' });
  assert.match(text2, /构建 aaaa1111 · 浏览器标签页 · 通过 0 · 未过 0 · 限制 0 · 未执行 0 · 未做 11/u);
  assert.match(text2, /自动检查还在进行/u);
  record(state, run.id, 'checks', 'worker', { result: 'pass', detail: 'ok' });
  finishRun(state, { at: '2026-12-14T01:00:12.500Z' });
  text2 = report(state, { samples: 'live', environment: ['机型：自动识别 不了 · 手工补录 iPad Pro 11 英寸'] });
  assert.match(text2, /已完成，用时 12\.5 秒 · 构建 aaaa1111 · 浏览器标签页/u);
  assert.match(text2, /渲染样例：由本次运行画在页面「四、渲染样例」里/u);
  assert.match(text2, /手工补录 iPad Pro 11 英寸/u, 'a model typed by hand reaches the report');
  assert.match(text2, /通过 1 · 未过 0 · 限制 0 · 未执行 0 · 未做 10/u);
});

test('a run that was cut short is marked as such when the page comes back', () => {
  const state = loadState(null);
  const run = beginRun(state, { at: '2026-12-14T01:00:00.000Z', mode: 'standalone', build: 'aaaa1111' });
  record(state, run.id, 'checks', 'opfs', { result: 'pass', detail: 'ok' });
  record(state, run.id, 'checks', 'inflate', { result: 'pass', detail: 'ok' });
  // The page is closed here, without finishRun, and opened again.
  const reopened = loadState(JSON.stringify(state));
  assert.equal(reopened.run.status, 'interrupted');
  assert.equal(reopened.run.id, run.id, 'the same run, not a new one');
  const text = report(reopened, { samples: 'stale' });
  assert.match(text, /未完成（中途被打断，页面被关闭或重新加载）/u);
  assert.match(text, /通过 2 · 未过 0 · 限制 0 · 未执行 0 · 未做 9/u);
  assert.match(text, /渲染样例：需要重跑/u);
  // Whatever the closed page still tries to write is refused.
  assert.equal(record(reopened, run.id, 'checks', 'pdf', { result: 'pass', detail: 'late' }), true, 'the same run may still be written before a new one starts');
  beginRun(reopened, { at: '2026-12-14T01:09:00.000Z', mode: 'standalone', build: 'aaaa1111' });
  assert.equal(record(reopened, run.id, 'checks', 'pdf', { result: 'pass', detail: 'too late' }), false);
  assert.equal(reopened.run.checks.pdf, undefined);
});

test('limitations and the cold start are reported on their own lines', () => {
  const state = loadState(null);
  const run = beginRun(state, { at: '2026-12-14T01:00:00.000Z', mode: 'standalone', build: 'aaaa1111' });
  record(state, run.id, 'checks', 'opfs-overwrite', { result: 'limit', detail: 'move 不能覆盖已有文件：InvalidModificationError', limit: OVERWRITE_FALLBACK });
  record(state, run.id, 'checks', 'persist', { result: 'limit', detail: '未获持久化', limit: '存储没有获得持久化：请保留原始 .ka 知识包' });
  finishRun(state, { at: '2026-12-14T01:00:12.000Z' });
  const text = report(state);
  const limits = text.slice(text.indexOf('[限制与可恢复性]'), text.indexOf('[历史运行'));
  assert.match(limits, /LIMIT 自动检查 · OPFS 覆盖已有文件 — .*阶段 2 定稿前待验证.*IndexedDB 的事务里/u);
  assert.match(limits, /LIMIT 自动检查 · 持久化存储申请 — 存储没有获得持久化/u);
  assert.doesNotMatch(text.slice(text.indexOf('[自动检查]'), text.indexOf('[需要操作的检查]')), /LIMIT OPFS 改名/u);

  assert.equal(coldStart([]), null);
  assert.match(report(loadState(null)), /---- 断网冷启动 — （未记录）/u);
  const launch = (online, controlled, delivery) => ({ at: '2026-12-14T01:20:00.000Z', online, controlled, delivery, standalone: true, confirmed: true });
  assert.equal(coldStart([launch(true, false, '')])?.result ?? null, null, 'an online launch is not a cold start');
  assert.equal(coldStart([launch(true, false, ''), launch(false, true, '未报告')]).result, 'pass', 'without a reported source, being controlled is the evidence');
  assert.equal(coldStart([launch(false, true, 'service-worker')]).result, 'pass');
  for (const change of [{ reload: true }, { standalone: false }, { confirmed: false }]) {
    assert.equal(coldStart([{ ...launch(false, true, 'service-worker'), ...change }]).result, 'note');
  }
  assert.equal(coldStart([launch(false, true, ''), launch(true, true, '')]), null);
  assert.equal(coldStart([launch(false, true, 'service-worker'), launch(false, false, 'cache')]).result, 'fail', 'the latest offline launch decides');
  assert.match(coldStart([launch(false, true, 'cache')]).detail, /页面受控，但导航来源为 cache/u);
  assert.match(coldStart([launch(false, false, '')]).detail, /受控=否/u);
});
