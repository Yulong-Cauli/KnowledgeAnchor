// Self-test for the offline PWA (stage 1 of docs/iOS): the automatic checks,
// the verdicts of the checks that need a hand, and the report text, with no page
// dependencies. probe.mjs wires them to the screen; tests/probetest.mjs runs them
// in Node against storage and workers that fail in controlled ways. Shipped only
// by build-mobile --probe. Results stay in this app's storage until they are
// copied out of the report; nothing is sent anywhere.

export const KEY = 'ka-probe-v2';
export const BUILDER = 'ka-mobile-pwa';
export const CACHE_PREFIX = 'ka-shell-';
const PATTERN_BYTES = 4 << 20;
const OPFS_DIR = 'ka-probe';
export const LINK_URL = 'https://example.com/';

export const describe = (error) => `${error?.name ?? 'Error'}${error?.message ? `：${error.message}` : ''}`;
export const mib = (bytes) => `${(bytes / 1048576).toFixed(bytes < 10485760 ? 1 : 0)} MiB`;
// Sizes of picked files are reported to the byte as well: a package is compared by its byte count.
export const size = (bytes) => `${bytes.toLocaleString('en-US')} 字节（${mib(bytes)}）`;
const hex = (buffer) => [...new Uint8Array(buffer)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const seconds = (ms) => `${(ms / 1000).toFixed(ms % 1000 ? 1 : 0)} 秒`;
export const timed = async (work) => {
  const start = performance.now();
  return { value: await work(), ms: performance.now() - start };
};
// Rejects with a TimeoutError when the work is not done in time.
const within = (work, ms, stage) => new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(Object.assign(new Error(`${stage}超过 ${seconds(ms)}`), { name: 'TimeoutError' })), Math.max(0, ms));
  Promise.resolve(work).then((value) => { clearTimeout(timer); resolve(value); }, (error) => { clearTimeout(timer); reject(error); });
});

// ---------------------------------------------------------------- OPFS ---
// A file whose content depends on the offset of every byte, so a slice read from
// the wrong place, or one padded with zeros, cannot pass for the right one.
export function opfsPattern(size = PATTERN_BYTES) {
  const bytes = new Uint8Array(size);
  for (let i = 0; i < size; i += 1) {
    let mixed = Math.imul(i ^ 0x5bd1e995, 0x85ebca6b);
    mixed ^= mixed >>> 15;
    bytes[i] = (Math.imul(mixed, 0xc2b2ae35) ^ (Math.imul(i, 0x27d4eb2f) >>> 13)) & 255;
  }
  return bytes;
}

// Where the random reads look: [label, start, end].
export function opfsWindows(size = PATTERN_BYTES) {
  const K = 65536;
  return [
    ['文件开头 64 KiB（对齐）', 0, K],
    ['1 MiB 处 64 KiB（对齐）', 1 << 20, (1 << 20) + K],
    ['1 MiB+12345 处 64 KiB（非对齐）', (1 << 20) + 12345, (1 << 20) + 12345 + K],
    ['末尾 64 KiB（止于文件末尾）', size - K, size],
    ['末尾 4096+7 字节（非对齐，止于文件末尾）', size - 4096 - 7, size],
  ];
}

// Why a slice differs from the expected content, or null when it is exactly right.
export function sliceProblem(expected, got) {
  if (got.length !== expected.length) return `长度不对：读到 ${got.length} 字节，期望 ${expected.length} 字节`;
  let first = -1;
  for (let i = 0; i < got.length; i += 1) {
    if (got[i] !== expected[i]) { first = i; break; }
  }
  if (first < 0) return null;
  if (got.every((value) => value === 0)) return `内容不对：整段读到 0，从区间内第 ${first} 字节起就不对`;
  return `内容不对：区间内第 ${first} 字节应为 ${expected[first]}，读到 ${got[first]}`;
}

export const OPFS_IDS = ['opfs', 'opfs-slice', 'opfs-rename', 'opfs-overwrite', 'opfs-remove'];
export const OVERWRITE_FALLBACK = '覆盖不可用时的替代设计（阶段 2 定稿前待验证）：快照目录按内容版本命名，'
  + '「当前快照」指针放在 IndexedDB 的事务里，切换只改指针，不靠 move() 覆盖已有文件。';

// Failures that only mean "remove it another way".
const retryable = (error) => ['TypeError', 'InvalidModificationError'].includes(error?.name);

// Removes an entry: recursively when the device can, otherwise one by one.
// Returns the notes worth keeping. When both ways are refused, the refusal is
// reported, not the confusion it causes further down.
async function removeEntry(dir, name) {
  const notes = [];
  let refused;
  try { await dir.removeEntry(name, { recursive: true }); return ['removeEntry({recursive: true}) 可用']; }
  catch (error) {
    if (error?.name === 'NotFoundError') throw error;
    refused = error;
    notes.push(`removeEntry({recursive: true}) 不可用（${describe(error)}），改为逐项删除`);
  }
  try { await dir.removeEntry(name); return notes; }
  catch (error) { if (!retryable(refused) || !retryable(error)) throw retryable(refused) ? error : refused; }
  const child = await dir.getDirectoryHandle(name);
  for await (const key of child.keys()) {
    for (const note of await removeEntry(child, key)) if (!notes.includes(note)) notes.push(note);
  }
  await dir.removeEntry(name);
  return notes;
}

export async function checkOpfs(storage, record, { fileSize = PATTERN_BYTES, fallback = OVERWRITE_FALLBACK } = {}) {
  const done = new Set();
  const put = (id, result, detail, limit) => { done.add(id); record(id, limit ? { result, detail, limit } : { result, detail }); };
  const skip = (id, why) => put(id, 'skip', `未执行：${why}`);
  const rest = (detail) => { for (const id of OPFS_IDS) if (!done.has(id)) put(id, 'fail', detail); };
  if (typeof storage?.getDirectory !== 'function') { rest('没有 OPFS（navigator.storage.getDirectory）'); return; }
  // True when opening the entry fails because it does not exist; any other error is real.
  const missing = async (open) => {
    try { await open(); return false; }
    catch (error) { if (error?.name === 'NotFoundError') return true; throw error; }
  };
  let root;
  let dir;
  const handle = (name) => dir.getFileHandle(name, { create: true });
  const write = async (name, data) => {
    const writable = await (await handle(name)).createWritable();
    await writable.write(data);
    await writable.close();
  };
  // Reads never create: a missing file must surface as an error, not as empty content.
  const read = async (name) => new Uint8Array(await (await (await dir.getFileHandle(name)).getFile()).arrayBuffer());
  const text = async (name) => new TextDecoder().decode(await read(name));

  let written = false;
  let pattern;
  const writeAndRead = async () => {
    try {
      pattern = opfsPattern(fileSize);
      const step = await timed(() => write('a.bin', pattern));
      const back = await read('a.bin');
      const problem = sliceProblem(pattern, back);
      written = problem === null;
      put('opfs', written ? 'pass' : 'fail',
        `写入并读回 ${mib(fileSize)}，${written ? '内容一致' : `内容不对：${problem}`}；写入 ${step.ms.toFixed(0)} ms`);
    } catch (error) { put('opfs', 'fail', `写入或读回失败：${describe(error)}`); }
  };
  const readSlices = async () => {
    if (!written) { skip('opfs-slice', '写入没有成功，不去读可能残留的旧文件'); return; }
    try {
      const file = await (await dir.getFileHandle('a.bin')).getFile();
      const notes = [];
      let wrong = 0;
      for (const [label, start, end] of opfsWindows(fileSize)) {
        const step = await timed(async () => new Uint8Array(await file.slice(start, end).arrayBuffer()));
        const problem = sliceProblem(pattern.subarray(start, end), step.value);
        if (problem) wrong += 1;
        notes.push(`${label}${problem ? `：${problem}` : `正确（${step.ms.toFixed(1)} ms）`}`);
      }
      put('opfs-slice', wrong ? 'fail' : 'pass',
        `File.slice 读 ${notes.length} 个区间，逐字节比对${wrong ? `有 ${wrong} 个不对` : '全部正确'}；${notes.join('；')}；Blob.stream ${typeof file.stream}`);
    } catch (error) { put('opfs-slice', 'fail', `随机读取失败：${describe(error)}`); }
  };
  const moves = async () => {
    try { await write('b.bin', 'second'); await write('a.bin', 'first'); }
    catch (error) { skip('opfs-rename', `准备写入失败（${describe(error)}）`); skip('opfs-overwrite', `准备写入失败（${describe(error)}）`); return; }
    let renamed = false;
    try {
      await (await dir.getFileHandle('b.bin')).move('renamed.bin');
      const content = await text('renamed.bin');
      const sourceGone = await missing(() => dir.getFileHandle('b.bin'));
      renamed = content === 'second' && sourceGone;
      put('opfs-rename', renamed ? 'pass' : 'fail', renamed ? 'move 改名成功：目标内容正确，源文件已消失'
        : `move 返回了，但${content === 'second' ? '目标内容正确' : `目标内容是「${content}」`}，源文件${sourceGone ? '已消失' : '仍在'}`);
    } catch (error) { put('opfs-rename', 'fail', `move 改名失败：${describe(error)}`); }
    if (!renamed) { skip('opfs-overwrite', '改名没有成功'); return; }
    // Overwrite is judged on its own. A refusal is a limit of the device, noted
    // with its reason; a silent no-op or wrong content is a failure.
    try {
      await (await dir.getFileHandle('renamed.bin')).move('a.bin');
      const content = await text('a.bin');
      const sourceGone = await missing(() => dir.getFileHandle('renamed.bin'));
      if (content === 'second' && sourceGone) put('opfs-overwrite', 'pass', 'move 可以覆盖已有文件：目标内容换成了源文件的内容，源路径已消失');
      else if (content === 'first' && !sourceGone) put('opfs-overwrite', 'fail', 'move 到已有文件名：没有报错，但什么也没发生（目标仍是旧内容，源文件仍在）');
      else put('opfs-overwrite', 'fail', `move 到已有文件名：结果不对（目标内容「${content}」，源文件${sourceGone ? '已消失' : '仍在'}）`);
    } catch (error) { put('opfs-overwrite', 'limit', `move 不能覆盖已有文件：${describe(error)}`, fallback); }
  };
  const remove = async () => {
    try {
      const nested = await dir.getDirectoryHandle('nested', { create: true });
      const writable = await (await nested.getFileHandle('x.bin', { create: true })).createWritable();
      await writable.write('x');
      await writable.close();
      const notes = await removeEntry(dir, 'nested');
      const still = !await missing(() => dir.getDirectoryHandle('nested'));
      for await (const name of dir.keys()) await removeEntry(dir, name);
      await root.removeEntry(OPFS_DIR);
      const gone = await missing(() => root.getDirectoryHandle(OPFS_DIR));
      put('opfs-remove', still || !gone ? 'fail' : 'pass',
        `删除后 nested 目录${still ? '仍在' : '已消失'}；清理后 ${OPFS_DIR} 目录${gone ? '已消失' : '仍在'}；${notes.join('；')}`);
    } catch (error) { put('opfs-remove', 'fail', `删除目录失败：${describe(error)}`); }
  };

  try {
    root = await storage.getDirectory();
    // Every run starts from nothing, so no result rests on what an earlier run left.
    if (!await missing(() => root.getDirectoryHandle(OPFS_DIR))) {
      await removeEntry(root, OPFS_DIR);
      if (!await missing(() => root.getDirectoryHandle(OPFS_DIR))) throw new Error(`上次留下的 ${OPFS_DIR} 目录删不掉`);
    }
    dir = await root.getDirectoryHandle(OPFS_DIR, { create: true });
  } catch (error) { rest(`无法从空目录开始检查：${describe(error)}`); return; }
  await writeAndRead();
  await readSlices();
  await moves();
  await remove();
}

// ------------------------------------------------------------- streams ---
export const TEXT = 'KnowledgeAnchor 离线自检 raw-deflate ✓ '.repeat(40);
// zlib.deflateRawSync and gzipSync of TEXT: fixed vectors, so the check does not
// depend on CompressionStream being available.
export const VECTORS = {
  'deflate-raw': '887LL89JTUlPdcxLzsgvUni+bPfzXftftK96trhBoSixXDclNS0nsSRV4dGcyQreo4pHFY8qHlU8qnhU8fBSDAA=',
  gzip: 'H4sIAAAAAAAACvPOyy/PSU1JT3XMS87IL1J4vmz38137X7Svera4QaEosVw3JTUtJ7EkVeHRnMkK3qOKRxWPKh5VPKp4VPHwUgwAcr9+kwgHAAA=',
};
export const SHA256 = {
  empty: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
  abc: 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
};

const inflating = (env, format, bytes) => new env.Response(new env.Blob([bytes]).stream().pipeThrough(new env.DecompressionStream(format)));

export async function checkInflate(record, env = globalThis, { vectors = VECTORS, text = TEXT, big = 24 << 20 } = {}) {
  if (typeof env.DecompressionStream === 'undefined') { record('inflate', { result: 'fail', detail: '没有 DecompressionStream' }); return; }
  const notes = [];
  let ok = true;
  for (const [format, vector] of Object.entries(vectors)) {
    try {
      const unpacked = await inflating(env, format, Uint8Array.from(env.atob(vector), (char) => char.charCodeAt(0))).text();
      const good = unpacked === text;
      notes.push(`${format} 已知向量${good ? '正确' : `解出的内容不对（${unpacked.length} 字符）`}`);
      ok &&= good;
    } catch (error) { notes.push(`${format} 失败（${describe(error)}）`); ok = false; }
  }
  if (typeof env.CompressionStream !== 'undefined') {
    try {
      const data = new Uint8Array(big);
      for (let i = 0; i < data.length; i += 3) data[i] = (i * 7) & 255;
      const packed = new Uint8Array(await new env.Response(new env.Blob([data]).stream()
        .pipeThrough(new env.CompressionStream('deflate-raw'))).arrayBuffer());
      const step = await timed(async () => new Uint8Array(await inflating(env, 'deflate-raw', packed).arrayBuffer()));
      const same = step.value.length === data.length && step.value.every((value, i) => value === data[i]);
      notes.push(`${mib(data.length)} 解压 ${step.ms.toFixed(0)} ms（压缩后 ${mib(packed.length)}），内容${same ? '一致' : '不一致'}`);
      ok &&= same;
    } catch (error) { notes.push(`大块解压失败（${describe(error)}）`); ok = false; }
  }
  record('inflate', { result: ok ? 'pass' : 'fail', detail: notes.join('；') });
}

export async function checkSha256(record, { subtle, isSecureContext, bigBytes = 96 << 20 } = {}) {
  if (typeof subtle?.digest !== 'function') { record('sha256', { result: 'fail', detail: `没有 crypto.subtle（安全上下文：${isSecureContext ? '是' : '否'}）` }); return; }
  const notes = [];
  let ok = true;
  const digest = async (data) => hex(await subtle.digest('SHA-256', data));
  try {
    const empty = await digest(new Uint8Array(0)) === SHA256.empty;
    const abc = await digest(new TextEncoder().encode('abc')) === SHA256.abc;
    ok = empty && abc;
    notes.push(`已知向量${ok ? '正确' : '错误'}`);
    // Package entries are hashed whole, so one entry must fit in memory.
    const big = new Uint8Array(bigBytes);
    big.fill(7, 0, 4096);
    big.fill(9, big.length - 4096);
    const step = await timed(() => digest(big));
    notes.push(`单个 ${mib(big.length)} 缓冲区求哈希 ${step.ms.toFixed(0)} ms`);
  } catch (error) { notes.push(describe(error)); ok = false; }
  record('sha256', { result: ok ? 'pass' : 'fail', detail: notes.join('；') });
}

// ----------------------------------------------------- service worker ---
// Limits for one run of the worker check, in milliseconds. Registration gets the
// whole budget: browsers differ in whether register() returns at once or only
// once an update has been installed.
export const WORKER_LIMITS = Object.freeze({ total: 30000, fetch: 8000, control: 5000, ask: 2000 });
export const workerLimits = (total) => ({ total, fetch: Math.min(WORKER_LIMITS.fetch, total / 4),
  control: Math.min(WORKER_LIMITS.control, total / 4), ask: Math.min(WORKER_LIMITS.ask, total / 8) });

// Is the offline shell of the published build ready here, and is this page using
// it? Three separate facts: this page is controlled, the active worker runs the
// published version with the whole shell cached, and the cold start is recorded
// separately in the launch log. Registration, installation, readiness and
// takeover each have a failure path and a limit.
//
// The verdict rests on which version the active worker reports. A worker seen
// installing is watched as well, so an installation that fails is reported at
// once; but a browser starts an update on its own time, a second or more after
// register() returns, and shows a failed one only briefly. So not seeing one is
// not evidence of anything, and the check waits out its budget instead.
//
// env: { serviceWorker, caches, fetch, scriptUrl, buildUrl, baseUrl, isSecureContext, navigation, online }
export async function checkWorker(record, env, { limits = WORKER_LIMITS } = {}) {
  const sw = env.serviceWorker;
  const started = performance.now();
  const left = () => limits.total - (performance.now() - started);
  const notes = [`安全上下文 ${env.isSecureContext ? '是' : '否'}`];
  const watched = []; // [registration, listener], taken off when the check ends
  // A worker that shows up installing is kept even when it is gone again before
  // the loop comes round: its last state still says how the installation ended.
  const arrived = new Set();
  const watch = (worker) => { if (worker) arrived.add(worker); };
  const listen = (registration) => {
    const found = () => watch(registration.installing);
    registration.addEventListener?.('updatefound', found);
    if (typeof registration.removeEventListener === 'function') watched.push([registration, found]);
    return registration;
  };
  // Ends the check: the stage that failed, or null when everything held.
  const done = (stage, extra) => {
    for (const [registration, found] of watched) registration.removeEventListener('updatefound', found);
    return record('worker', { result: stage ? 'fail' : 'pass', stage,
      detail: [...notes, extra, `用时 ${(performance.now() - started).toFixed(0)} ms`].filter(Boolean).join('；') });
  };
  if (!sw) return done('register', '没有 Service Worker');
  const ask = (worker) => new Promise((resolve) => {
    if (!worker) { resolve(null); return; }
    const finish = (version) => { clearTimeout(timer); sw.removeEventListener('message', onMessage); resolve(version); };
    const onMessage = (event) => { if (event.data?.type === 'ka-version' && (!event.source || event.source === worker)) finish(event.data.version); };
    const timer = setTimeout(() => finish(null), Math.max(0, Math.min(limits.ask, left())));
    sw.addEventListener('message', onMessage);
    try { worker.postMessage({ type: 'ka-version' }); } catch { finish(null); }
  });
  // Waits for a worker to end installing: activated, redundant, or out of time.
  const settle = (worker, deadline) => new Promise((resolve) => {
    const finish = (state) => { worker.removeEventListener('statechange', check); clearTimeout(timer); resolve(state); };
    const check = () => { if (worker.state === 'activated' || worker.state === 'redundant') finish(worker.state); };
    const timer = setTimeout(() => finish('timeout'), Math.max(0, deadline - performance.now()));
    worker.addEventListener('statechange', check);
    check();
  });

  // Registrations that exist already are watched from before register() is
  // called: a browser may install an update while that call is still pending.
  if (typeof sw.getRegistrations === 'function') {
    try { for (const known of await within(sw.getRegistrations(), Math.min(limits.ask, left()), '读取注册表')) listen(known); }
    catch { /* nothing to watch early; register() still hands out the registration */ }
  }
  let registration;
  try { registration = listen(await within(sw.register(env.scriptUrl), left(), '注册')); }
  catch (error) { return done('register', error.name === 'TimeoutError' ? error.message : `注册失败：${describe(error)}`); }
  notes.push(`已注册，scope ${new URL(registration.scope).pathname}`);

  // What the server publishes right now; offline, the copy the shell cached.
  let published = null;
  let source = '';
  let failure = null;
  // Offline by the browser's own account, asking the network only wastes time.
  const sources = env.online === false ? [[undefined, '外壳缓存的清单']] : [[{ cache: 'reload' }, '服务器'], [undefined, '外壳缓存的清单']];
  for (const [init, from] of sources) {
    try {
      const response = await within(env.fetch(env.buildUrl, init), Math.min(limits.fetch, left()), '读取 build.json');
      if (!response.ok) continue;
      const data = await within(response.json(), Math.min(limits.fetch, left()), '解析 build.json');
      if (data?.builder === BUILDER && typeof data.version === 'string' && Array.isArray(data.files)) { published = data; source = from; break; }
    } catch (error) { failure = error; }
  }
  if (!published) return done('manifest', `build.json 取不到${failure ? `（${describe(failure)}）` : ''}，没有核对版本和外壳清单`);
  const shellFiles = [...new Set(['build.json', ...published.files.map((file) => file.path)])]
    .filter((name) => name !== 'sw.js' && name !== '.nojekyll');
  if (!shellFiles.includes('probe.html') || !shellFiles.includes('probe.mjs')) return done('manifest', '构建清单缺少探针入口');
  // Shell files the cache of a version is missing, or null when that cache was never opened.
  const gaps = async (version) => {
    const cacheName = CACHE_PREFIX + version;
    if (!env.caches || !await env.caches.has(cacheName)) return null;
    const hits = await Promise.all(shellFiles.map((name) =>
      env.caches.match(new URL('./' + name, env.baseUrl).href, { cacheName })));
    return shellFiles.filter((_, index) => !hits[index]?.ok);
  };
  // What the cache of a version says about an installation that failed.
  const gapsNote = async (version) => {
    const missing = await within(gaps(version), left(), '核查缓存');
    const total = shellFiles.length;
    if (!missing) return `；${CACHE_PREFIX}${version} 缓存没有建立`;
    return missing.length
      ? `；${CACHE_PREFIX}${version} 里已有 ${total - missing.length}/${total} 项，缺：${missing.slice(0, 3).join('、')}${missing.length > 3 ? ' 等' : ''}`
      : `；${CACHE_PREFIX}${version} 里清单已全部缓存，失败发生在缓存之后`;
  };
  // Why the shell is not ready once the budget is spent.
  const overdue = (version, seen) => {
    const waited = seconds(limits.total);
    if (version === null) return seen.size
      ? { stage: 'ready', reason: '外壳已激活，但不回答版本查询，无法确认它是哪一版' }
      : { stage: 'install', reason: `注册后 ${waited}内没有出现可用的 Service Worker` };
    return seen.size
      ? { stage: 'ready', reason: `激活后的外壳是 ${version} 版，发布的是 ${published.version} 版` }
      : { stage: 'install', reason: `发布的是 ${published.version} 版，运行中的仍是 ${version} 版，${waited}内新版没有安装成功` };
  };

  // A worker that is installing or waiting is watched for how its installation
  // ends, but only while the running shell is not already the published one: a
  // registration may hold an old waiting worker that has nothing to do with this
  // build. Otherwise the active worker is compared with the published version.
  const stepEnd = started + limits.total;
  const seen = new Set();
  let last = null;
  let outcome;
  for (;;) {
    watch(registration.installing ?? registration.waiting);
    // An answer needs its full time: a rushed one would only come back empty.
    if (left() < limits.ask) { outcome = overdue(last, seen); break; }
    const version = await ask(registration.active);
    if (version) last = version;
    if (version && version === published.version) {
      // A worker that turned up since the last look and is the one running now finished installing meanwhile.
      if (arrived.has(registration.active) && !seen.has(registration.active)) { seen.add(registration.active); notes.push('新版本已安装并激活'); }
      outcome = { version };
      break;
    }
    for (const worker of arrived) {
      if (seen.has(worker)) continue;
      seen.add(worker);
      const state = await settle(worker, stepEnd);
      if (state === 'redundant') { outcome = { stage: 'install', reason: '新版本安装失败（worker 状态 redundant）' }; break; }
      if (state === 'timeout') {
        outcome = { stage: 'install', reason: `新版本${worker.state === 'installed' ? '已安装但一直未激活' : '安装'}超过 ${seconds(limits.total)}没有结束（状态 ${worker.state}）` };
        break;
      }
      notes.push('新版本已安装并激活');
    }
    arrived.clear();
    if (outcome) break;
    if (left() <= 0) { outcome = overdue(version ?? last, seen); break; }
    await sleep(25);
  }
  if (outcome.reason) {
    const gaps = left() > 0 ? await gapsNote(published.version).catch(() => '') : '';
    return done(outcome.stage, `${outcome.reason}${gaps}；${sw.controller ? '旧版本仍在控制本页' : '本页没有被接管'}`);
  }

  const { version } = outcome;
  try {
    const missing = await within(gaps(version), left(), '核查缓存');
    if (!missing) return done('cache', `外壳版本 ${version} 的缓存 ka-shell-${version} 不存在`);
    if (missing.length) return done('cache', `外壳版本 ${version} 的缓存缺 ${missing.length} 项：${missing.slice(0, 5).join('、')}`);
    notes.push(`离线外壳版本 ${version}，${published.version === version ? `与${source}一致` : `发布的是 ${published.version} 版`}；清单 ${shellFiles.length} 项全部已缓存`);
  } catch (error) { return done('cache', describe(error)); }

  if (sw.controller !== registration.active) {
    await within(new Promise((resolve) => sw.addEventListener('controllerchange', resolve, { once: true })), Math.min(limits.control, left()), '接管').catch(() => {});
  }
  if (!sw.controller) return done('control', `外壳版本 ${version} 已就绪，但本页没有被接管（重新打开一次页面通常可以解决）`);
  if (sw.controller !== registration.active) return done('control', '旧版本仍在控制本页，重新打开后再测');
  notes.push('本页已被接管');
  notes.push(`导航来源 ${env.navigation?.deliveryType || '未报告'}，传输 ${env.navigation?.transferSize ?? '?'} 字节`);
  done(null);
}

// -------------------------------------------------------- persistence ---
// Only persisted() === true counts as persistent. The request (persist) and the
// current state (persisted, read before and after the request) are kept apart,
// and the raw values stay in the report.
export async function checkPersist(record, storage) {
  const raw = {};
  const notes = [];
  const call = async (name, when) => {
    if (typeof storage?.[name] !== 'function') { raw[when] = { missing: true }; notes.push(`${name}()${when}接口不存在`); return; }
    try {
      const value = await storage[name]();
      raw[when] = typeof value === 'boolean' ? { value } : { other: String(value) };
      notes.push(`${name}()${when}= ${value === undefined ? 'undefined' : String(value)}`);
    } catch (error) { raw[when] = { error: describe(error) }; notes.push(`${name}()${when}抛出 ${describe(error)}`); }
  };
  await call('persisted', '（申请前）');
  await call('persist', '（申请）');
  await call('persisted', '（申请后）');
  const detail = notes.join('；');
  const hint = '系统可能在空间不足时清除本站数据。请保留原始 .ka 知识包，被清除后重新导入即可恢复阅读数据；'
    + '应用外壳的缓存也可能一起被清除，那时需要联网重新打开一次页面。';
  const after = raw['（申请后）'];
  if (after?.value === true) return record('persist', { result: 'pass', detail: `已持久化（申请后 persisted() = true）。${detail}` });
  // The request says one thing and the state another: neither can be believed.
  if (after?.value === false && raw['（申请）']?.value === true) {
    return record('persist', { result: 'fail', detail: `无法确认是否已持久化：结果不一致，persist() 返回 true，申请后 persisted() 仍是 false。${detail}` });
  }
  if (after?.value === false) {
    return record('persist', { result: 'limit', detail: `未获持久化（申请后 persisted() = false）。${detail}`, limit: `存储没有获得持久化：${hint}` });
  }
  const why = after.missing ? 'persisted() 接口不存在' : after.error ? `persisted() 抛出 ${after.error}`
    : `persisted() 返回 ${after.other}，不是布尔值`;
  record('persist', { result: 'fail', detail: `无法确认是否已持久化：${why}。${detail}` });
}

// ------------------------------------------------------ manual checks ---
export const PICKERS = {
  ka: { label: '带过滤的选择器', accept: '.ka,.zip', filtered: true },
  any: { label: '任意文件选择器', accept: '', filtered: false },
};
export const LINK_WAYS = {
  a: { title: '外链 A：链接方式', how: '<a target="_blank">',
    html: '<a class="button" href="https://example.com/" target="_blank" rel="noopener noreferrer" data-link="a">A 链接方式</a>' },
  b: { title: '外链 B：window.open', how: '点击事件里调用 window.open()',
    html: '<button type="button" data-link="b">B window.open</button>' },
};
export const LINK_ANSWERS = {
  safari: ['pass', '跳到了 Safari'], inapp: ['pass', '打开了应用内浏览器，能返回'],
  nothing: ['fail', '没有任何反应'], other: ['note', '其他情况'],
};
export const MAX_PICK_BYTES = 512 << 20;

// What a selected file is, kept apart from which picker offered it.
export function describePick(file, picker) {
  const name = String(file?.name ?? '');
  const dot = name.lastIndexOf('.');
  const extension = dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
  return { name, size: Number(file?.size ?? 0), type: file?.type || '', picker, filtered: PICKERS[picker].filtered,
    kind: extension === 'ka' ? 'ka' : extension === 'zip' ? 'zip' : 'other' };
}

// What one selection establishes about picking a .ka. Only a .ka that came
// through the filtered picker says anything about that picker.
export function pickVerdict(pick) {
  const used = PICKERS[pick.picker].label;
  if (pick.kind !== 'ka') {
    return { 'file-pick': { result: 'note', detail: `选中的是${pick.kind === 'zip' ? 'ZIP 压缩包' : '普通文件'}（${pick.name}），不是 .ka；还没有确认能选中 .ka` } };
  }
  return {
    'file-pick': { result: 'pass', detail: `${pick.name} · ${size(pick.size)} · type=${pick.type || '（空）'} · 用的是${used}` },
    'file-visible': pick.filtered
      ? { result: 'pass', detail: `${used}（accept="${PICKERS.ka.accept}"）里选中了 .ka：${pick.name}` }
      : { result: 'note', detail: '这个 .ka 是用「任意文件」选的，不能说明带过滤的选择器里 .ka 是否可选' },
  };
}

// Reads the whole file in order and returns the number of bytes read.
export async function readWholeFile(file, chunk = 4 << 20) {
  let total = 0;
  for (let offset = 0; offset < file.size; offset += chunk) {
    total += (await file.slice(offset, Math.min(file.size, offset + chunk)).arrayBuffer()).byteLength;
  }
  return total;
}

export function linkVerdict(way, answer) {
  const [result, detail] = LINK_ANSWERS[answer];
  return { result, detail: `${LINK_WAYS[way].how}：${detail}` };
}

// --------------------------------------------------------- run store ---
export const AUTO = [
  ['opfs', 'OPFS 写入并读回'], ['opfs-slice', 'OPFS 随机读取'], ['opfs-rename', 'OPFS 改名'], ['opfs-overwrite', 'OPFS 覆盖已有文件'],
  ['opfs-remove', 'OPFS 删除目录'], ['inflate', '解压流'], ['sha256', 'SHA-256 与大缓冲区'], ['worker', 'Service Worker 离线外壳'],
  ['reader', 'Markdown 与公式渲染'], ['pdf', 'pdf.js 渲染样例'], ['persist', '持久化存储申请'],
];
export const MANUAL = [
  ['file-pick', '选择 .ka 文件'], ['file-visible', '带过滤的选择器能选中 .ka 吗'], ['file-read', '读完所选文件'],
  ['link-a', LINK_WAYS.a.title], ['link-b', LINK_WAYS.b.title], ['back', '边缘右滑返回'], ['cold-start', '断网冷启动'],
];
export const LABEL = { pass: '通过', fail: '未过', limit: '限制', note: '备注', skip: '未执行', wait: '未做' };
export const MARK = { pass: 'PASS', fail: 'FAIL', limit: 'LIMIT', note: 'NOTE', skip: 'SKIP', wait: '----' };
const MODE = { standalone: '主屏幕独立 App', tab: '浏览器标签页' };
const STATUS = { running: '进行中', complete: '已完成', interrupted: '未完成（中途被打断，页面被关闭或重新加载）' };
const HISTORY = 5;
const PICKS = 10;
export const localTime = (iso) => new Date(iso).toLocaleString('zh-CN', { hour12: false });

export function loadState(text) {
  let saved = {};
  try { saved = JSON.parse(text ?? '{}') ?? {}; } catch { /* unreadable: start over, keep the launch log below */ }
  const state = { schema: 2, run: null, history: [], manual: {}, picks: [], pickSeq: 0, linkClicks: { a: 0, b: 0 },
    launches: [], events: [], device: {}, build: null, samples: 'stale', ...saved };
  // A run that never ended was cut short; what it did record stays marked as its own.
  if (state.run && !state.run.finishedAt) state.run.status = 'interrupted';
  return state;
}

// Starts a run with nothing measured yet; the previous run moves to the history.
export function beginRun(state, { at, mode, build }) {
  if (state.run) { state.history.push(state.run); state.history = state.history.slice(-HISTORY); }
  state.run = { id: (state.run?.id ?? 0) + 1, startedAt: at, finishedAt: null, status: 'running', mode, build, checks: {} };
  state.samples = 'pending';
  return state.run;
}

export function finishRun(state, { at }) {
  if (!state.run) return;
  state.run.finishedAt = at;
  state.run.status = 'complete';
}

// Records a result for the run that is current now. A check that outlived its
// run (or the step limit) cannot write into a later one.
export function record(state, runId, group, id, entry) {
  if (group === 'checks') {
    if (!state.run || state.run.id !== runId) return false;
    state.run.checks[id] = { ...entry, at: new Date().toISOString() };
  } else state.manual[id] = { ...entry, at: new Date().toISOString() };
  return true;
}

export function summarize(checks) {
  const tally = { pass: 0, fail: 0, limit: 0, skip: 0, wait: 0 };
  for (const [id] of AUTO) tally[checks?.[id]?.result ?? 'wait'] += 1;
  return tally;
}

export const tallyLine = (tally) => `通过 ${tally.pass} · 未过 ${tally.fail} · 限制 ${tally.limit} · 未执行 ${tally.skip} · 未做 ${tally.wait}`;
export const failedTitles = (checks) => AUTO.filter(([id]) => ['fail', 'skip', 'wait'].includes(checks?.[id]?.result ?? 'wait')).map(([, title]) => title);

// The latest launch without a network. Being controlled at that launch is what
// shows the shell came from the service worker; a reported cache or network
// source says it did not.
export function coldStart(launches) {
  const last = launches.at(-1);
  if (!last || last.online) return null;
  const fromElsewhere = last.delivery === 'cache' || last.delivery === 'http';
  if (last.controlled && fromElsewhere) return { result: 'fail', detail: '页面受控，但导航来源为 ' + last.delivery };
  const ok = last.controlled && !fromElsewhere;
  if (ok && (!last.standalone || last.reload || !last.confirmed)) {
    return { result: 'note', detail: '断网打开且页面受控。需彻底退出后从主屏幕重开，并在第二部分确认。' };
  }
  return { result: ok ? 'pass' : 'fail', detail: `${localTime(last.at)} 断网打开：${ok ? '页面打开时受 Service Worker 控制' : '页面打开时不受 Service Worker 控制'}`
    + `（受控=${last.controlled ? '是' : '否'}，导航来源 ${last.delivery}）` };
}

export function report(state, { generatedAt = new Date().toISOString(), environment = [], samples = state.samples } = {}) {
  const line = ([id, title], entry) => `${MARK[entry?.result ?? 'wait']} ${title}${entry ? ` — ${entry.detail}` : ' — （未记录）'}`;
  const run = state.run;
  const manual = { ...state.manual };
  if (coldStart(state.launches)) manual['cold-start'] = coldStart(state.launches);
  const runLine = (item) => {
    const tally = summarize(item.checks);
    const seconds = (Date.parse(item.finishedAt) - Date.parse(item.startedAt)) / 1000;
    return `${localTime(item.startedAt)} ${STATUS[item.status]}${item.finishedAt ? `，用时 ${seconds.toFixed(1)} 秒` : ''} · 构建 ${item.build ?? '未知'}`
      + ` · ${MODE[item.mode] ?? item.mode} · ${tallyLine(tally)}${failedTitles(item.checks).length ? `；未过关：${failedTitles(item.checks).join('、')}` : ''}`;
  };
  const picks = state.picks.slice(-10).map((pick) => pick.cancelled
    ? `#${pick.index} ${localTime(pick.at)} ${PICKERS[pick.picker].label} → 取消了选择，不计入任何结论`
    : `#${pick.index} ${localTime(pick.at)} ${PICKERS[pick.picker].label} → ${pick.name || '（没有文件名）'} · ${size(pick.size)}`
      + ` → ${pick.read ? `${MARK[pick.read.result]} ${pick.read.detail}` : '没有读取'}`);
  const cold = coldStart(state.launches);
  const limits = [...AUTO.map((row) => ['自动检查 · ' + row[1], run?.checks[row[0]]]),
    ...MANUAL.map((row) => [row[1], manual[row[0]]])].filter(([, entry]) => entry?.limit).map(([title, entry]) => `LIMIT ${title} — ${entry.limit}`);
  return ['KnowledgeAnchor 离线版自检 · 报告版本 2', `生成时间 ${localTime(generatedAt)}`, '',
    '[自动检查的运行记录]',
    run ? runLine(run) : '还没有运行过自动检查。',
    `渲染样例：${samples === 'live' ? '由本次运行画在页面「四、渲染样例」里' : samples === 'pending' ? '自动检查还在进行'
      : run ? '需要重跑。页面重新打开后样例区是空的，自动检查的结果来自上一次运行；截图前请再点一次「开始自动检查」'
        : '还没有画。点「开始自动检查」后会画在页面「四、渲染样例」里'}`,
    ...(run?.measurements ? ['', '[运行时测量]', ...run.measurements] : []),
    '', '[环境]', ...environment, '',
    '[自动检查]', ...AUTO.map((row) => line(row, run?.checks[row[0]])), '',
    '[需要操作的检查]', ...MANUAL.map((row) => line(row, manual[row[0]])), '',
    '[文件选择记录（最近 10 次）]', ...(picks.length ? picks : ['（无）']), '',
    '[限制与可恢复性]', ...(limits.length ? limits : ['（无）']), '',
    '[历史运行（最早在上，最多 5 次）]', ...(state.history.length ? state.history.map(runLine) : ['（无）']), '',
    '[启动记录（最早在上，最多 12 条）]', ...(state.launches.length
      ? state.launches.map((row) => `${localTime(row.at)} 联网=${row.online ? '是' : '否'} 受控=${row.controlled ? '是' : '否'}`
        + ` 导航=${row.delivery} 独立=${row.standalone ? '是' : '否'}`) : ['（无）']), '',
    ...(cold ? ['[断网冷启动]', `${MARK[cold.result]} 最近一次：${cold.detail}`, ''] : []),
    '[页面事件（最近 30 条）]', ...(state.events.length ? state.events : ['（无）']), ''].join('\n');
}
