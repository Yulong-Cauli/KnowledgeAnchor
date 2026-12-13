// On-device self-test for the offline PWA (stage 1 of docs/iOS). It answers one
// question on a real iPad or iPhone: is everything the offline reader relies on
// available here? Results stay in this app's storage until they are copied out
// of the report; nothing is sent anywhere. Shipped only by build-mobile --probe.
import { createReader } from './reader.mjs';

const KEY = 'ka-probe-v1';
const TEXT = 'KnowledgeAnchor 离线自检 raw-deflate ✓ '.repeat(40);
// zlib.deflateRawSync and gzipSync of TEXT: fixed vectors, so the check does not
// depend on CompressionStream being available.
const VECTORS = {
  'deflate-raw': '887LL89JTUlPdcxLzsgvUni+bPfzXftftK96trhBoSixXDclNS0nsSRV4dGcyQreo4pHFY8qHlU8qnhU8fBSDAA=',
  gzip: 'H4sIAAAAAAAACvPOyy/PSU1JT3XMS87IL1J4vmz38137X7Svera4QaEosVw3JTUtJ7EkVeHRnMkK3qOKRxWPKh5VPKp4VPHwUgwAcr9+kwgHAAA=',
};
const SHA256 = {
  empty: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
  abc: 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
};
const SAMPLE = ['# 渲染样例', '', '行内公式 $\\hat{\\theta} = (\\mathbf{X}^{\\top}\\mathbf{X})^{-1}\\mathbf{X}^{\\top}\\mathbf{y}$ 与表格：', '',
  '| 项目 | 期望 |', '| --- | --- |', '| 公式 | 正常 |', '| 字体 | KaTeX |', '', '$$', '\\mathcal{L}(\\theta) = -\\frac{1}{N}\\sum_{i=1}^{N}\\log p_{\\theta}(y_i \\mid x_i)', '$$'].join('\n');
const AUTO = [
  ['opfs', 'OPFS 写入并读回'],
  ['opfs-slice', 'OPFS 随机读取'],
  ['opfs-move', 'OPFS 改名与覆盖'],
  ['opfs-remove', 'OPFS 删除目录'],
  ['inflate', '解压流'],
  ['sha256', 'SHA-256 与大缓冲区'],
  ['worker', 'Service Worker 离线外壳'],
  ['reader', 'Markdown 与公式渲染'],
  ['pdf', 'pdf.js 渲染样例'],
  ['persist', '持久化存储申请'],
];
const MANUAL = [
  ['file-pick', '选择 .ka 文件'],
  ['file-visible', '选择器里能看到 .ka 吗'],
  ['file-read', '读完所选文件'],
  ['link', '打开外部链接'],
  ['back', '边缘右滑返回'],
];
const LABEL = { pass: '通过', fail: '未过', note: '备注', wait: '未做' };
const MARK = { pass: 'PASS', fail: 'FAIL', note: 'NOTE', wait: '----' };

const $ = (selector) => document.querySelector(selector);
const escape = (value) => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const describe = (error) => `${error?.name ?? 'Error'}${error?.message ? `：${error.message}` : ''}`;
const mib = (bytes) => `${(bytes / 1048576).toFixed(bytes < 10485760 ? 1 : 0)} MiB`;
const decode = (base64) => Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
const hex = (buffer) => [...new Uint8Array(buffer)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
const inflating = (format, bytes) => new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream(format)));
const localTime = (iso) => new Date(iso).toLocaleString('zh-CN', { hour12: false });
const timed = async (work) => {
  const start = performance.now();
  return { value: await work(), ms: performance.now() - start };
};

const saved = JSON.parse(localStorage.getItem(KEY) ?? '{}');
const state = { checks: {}, manual: {}, launches: [], events: [], ...saved };
const live = { estimate: null, dialog: '' };
const save = () => localStorage.setItem(KEY, JSON.stringify(state));
const navigation = performance.getEntriesByType('navigation')[0];
const standalone = navigator.standalone === true || matchMedia('(display-mode: standalone)').matches;
const statusLine = $('#status');

function record(group, id, result, detail) {
  state[group][id] = { result, detail, at: new Date().toISOString() };
  save();
  render();
}

function logEvent(kind, text) {
  state.events.push(`${new Date().toLocaleTimeString('zh-CN', { hour12: false })} ${kind}: ${String(text).slice(0, 240)}`);
  state.events = state.events.slice(-30);
  save();
}
window.addEventListener('error', (event) => logEvent('error', event.message || event.type));
window.addEventListener('unhandledrejection', (event) => logEvent('rejection', describe(event.reason)));
document.addEventListener('securitypolicyviolation', (event) => logEvent('csp',
  `${event.violatedDirective} 拦截了 ${event.blockedURI}（${event.sourceFile?.split('/').pop() ?? 'inline'}:${event.lineNumber}）`));
// Libraries report their own failures on the console; keep them for the report.
for (const level of ['error', 'warn']) {
  const original = console[level];
  console[level] = (...args) => { logEvent(`console.${level}`, args.map(String).join(' ')); original.apply(console, args); };
}

// ------------------------------------------------------------- storage --

async function checkOpfs(record) {
  if (!navigator.storage?.getDirectory) { record('opfs', 'fail', '没有 OPFS（navigator.storage.getDirectory）'); return; }
  const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle('ka-probe', { create: true });
  const handle = (name) => dir.getFileHandle(name, { create: true });
  const write = async (name, data) => {
    const writable = await (await handle(name)).createWritable();
    await writable.write(data);
    await writable.close();
  };
  // Reads never create: a missing file must surface as an error, not as empty content.
  const bytes = async (name) => new Uint8Array(await (await (await dir.getFileHandle(name)).getFile()).arrayBuffer());
  const text = async (name) => new TextDecoder().decode(await bytes(name));

  const pattern = new Uint8Array(4 << 20);
  for (let i = 0; i < pattern.length; i += 4096) pattern[i] = (i >>> 12) & 255;
  try {
    const step = await timed(() => write('a.bin', pattern));
    const back = await bytes('a.bin');
    const same = back.length === pattern.length && back.every((value, i) => value === pattern[i]);
    record('opfs', same ? 'pass' : 'fail',
      `写入并读回 ${mib(pattern.length)}，内容${same ? '一致' : `不一致（读回 ${back.length} 字节）`}；写入 ${step.ms.toFixed(0)} ms`);
  } catch (error) { record('opfs', 'fail', describe(error)); }

  try {
    const file = await (await dir.getFileHandle('a.bin')).getFile();
    const start = 1 << 20;
    const step = await timed(async () => new Uint8Array(await file.slice(start, start + 65536).arrayBuffer()));
    const ok = step.value.length === 65536 && step.value[0] === pattern[start] && step.value[65535] === pattern[start + 65535];
    record('opfs-slice', ok ? 'pass' : 'fail',
      `File.slice 读取 64 KiB：${ok ? '内容正确' : '内容错误'}，${step.ms.toFixed(1)} ms；Blob.stream ${typeof file.stream}`);
  } catch (error) { record('opfs-slice', 'fail', describe(error)); }

  // The snapshot switch needs an atomic pointer. Learn what move() promises here.
  try {
    const notes = [];
    await write('a.bin', 'first');
    await write('b.bin', 'second');
    await (await dir.getFileHandle('b.bin')).move('renamed.bin');
    const renamed = (await text('renamed.bin')) === 'second';
    notes.push(renamed ? '改名成功' : '改名后内容不对');
    try {
      await (await dir.getFileHandle('renamed.bin')).move('a.bin');
      notes.push(`move 覆盖已有文件：成功，内容为「${await text('a.bin')}」`);
    } catch (error) { notes.push(`move 不能覆盖已有文件（${error.name}）`); }
    record('opfs-move', renamed ? 'pass' : 'fail', notes.join('；'));
  } catch (error) { record('opfs-move', 'fail', `改名失败：${describe(error)}`); }

  try {
    const notes = [];
    const nested = await dir.getDirectoryHandle('nested', { create: true });
    const writable = await (await nested.getFileHandle('x.bin', { create: true })).createWritable();
    await writable.write('x');
    await writable.close();
    try {
      await dir.removeEntry('nested', { recursive: true });
      notes.push('removeEntry({recursive: true}) 可用');
    } catch (error) { notes.push(`removeEntry({recursive: true}) 不可用（${error.name}）`); }
    const names = [];
    for await (const name of dir.keys()) names.push(name);
    notes.push(`目录遍历 keys()：${names.length} 项`);
    for (const name of names) await dir.removeEntry(name);
    await (await navigator.storage.getDirectory()).removeEntry('ka-probe');
    record('opfs-remove', names.includes('nested') ? 'fail' : 'pass', notes.join('；'));
  } catch (error) { record('opfs-remove', 'fail', describe(error)); }
}

async function checkInflate(record) {
  if (typeof DecompressionStream === 'undefined') { record('inflate', 'fail', '没有 DecompressionStream'); return; }
  const notes = [];
  let ok = true;
  for (const [format, vector] of Object.entries(VECTORS)) {
    try {
      const text = await inflating(format, decode(vector)).text();
      const good = text === TEXT;
      notes.push(`${format} ${good ? '正确' : '内容不对'}`);
      ok &&= good;
    } catch (error) { notes.push(`${format} 失败（${describe(error)}）`); ok = false; }
  }
  if (typeof CompressionStream !== 'undefined') {
    const data = new Uint8Array(24 << 20);
    for (let i = 0; i < data.length; i += 3) data[i] = (i * 7) & 255;
    const packed = new Uint8Array(await new Response(new Blob([data]).stream()
      .pipeThrough(new CompressionStream('deflate-raw'))).arrayBuffer());
    const step = await timed(async () => new Uint8Array(await inflating('deflate-raw', packed).arrayBuffer()));
    notes.push(`${mib(data.length)} 解压 ${step.ms.toFixed(0)} ms（压缩后 ${mib(packed.length)}）`);
  }
  record('inflate', ok ? 'pass' : 'fail', notes.join('；'));
}

async function checkSha256(record) {
  if (!crypto?.subtle) { record('sha256', 'fail', `没有 crypto.subtle（安全上下文：${isSecureContext}）`); return; }
  const notes = [];
  let ok = true;
  const digest = async (data) => hex(await crypto.subtle.digest('SHA-256', data));
  try {
    const empty = await digest(new Uint8Array(0)) === SHA256.empty;
    const abc = await digest(new TextEncoder().encode('abc')) === SHA256.abc;
    ok = empty && abc;
    notes.push(`已知向量${ok ? '正确' : '错误'}`);
    // Package entries are hashed whole, so one entry must fit in memory.
    const big = new Uint8Array(96 << 20);
    big.fill(7, 0, 4096);
    big.fill(9, big.length - 4096);
    const step = await timed(() => digest(big));
    notes.push(`单个 ${mib(big.length)} 缓冲区求哈希 ${step.ms.toFixed(0)} ms`);
  } catch (error) { notes.push(describe(error)); ok = false; }
  record('sha256', ok ? 'pass' : 'fail', notes.join('；'));
}

async function checkWorker(record) {
  if (!('serviceWorker' in navigator)) { record('worker', 'fail', '没有 Service Worker'); return; }
  const notes = [`安全上下文 ${isSecureContext ? '是' : '否'}`];
  try {
    await navigator.serviceWorker.register('./sw.js');
    const ready = await navigator.serviceWorker.ready;
    notes.push(`已注册，scope ${new URL(ready.scope).pathname}`);
    if (!navigator.serviceWorker.controller) {
      notes.push('首次打开，等待接管');
      await Promise.race([
        new Promise((resolve) => navigator.serviceWorker.addEventListener('controllerchange', resolve, { once: true })),
        new Promise((resolve) => setTimeout(resolve, 5000)),
      ]);
    }
    notes.push(`本页${navigator.serviceWorker.controller ? '已' : '未'}被接管`);
    notes.push(`导航来源 ${navigation?.deliveryType || '未报告'}，传输 ${navigation?.transferSize ?? '?'} 字节`);
    record('worker', navigator.serviceWorker.controller ? 'pass' : 'fail', notes.join('；'));
  } catch (error) { record('worker', 'fail', `${notes.join('；')}；${describe(error)}`); }
}

async function checkReader(record) {
  if (!window.markdownit || !window.katex) { record('reader', 'fail', 'markdown-it 或 KaTeX 没有加载'); return; }
  const stage = $('#stage');
  stage.innerHTML = '<div class="md">' + createReader(window.markdownit, window.katex).render(SAMPLE, 'library/probe.md').html + '</div>';
  await document.fonts.ready;
  const width = (family) => {
    const span = document.createElement('span');
    span.style.cssText = `position:absolute;visibility:hidden;white-space:nowrap;font-size:40px;font-family:${family}`;
    span.textContent = '∫∑√∞ABCDE';
    stage.append(span);
    const size = span.getBoundingClientRect().width;
    span.remove();
    return size;
  };
  const families = [...new Set([...document.fonts].filter((font) => font.status === 'loaded').map((font) => font.family.replace(/"/gu, '')))];
  const errors = stage.querySelectorAll('.katex-error').length;
  const formulas = stage.querySelectorAll('.katex').length;
  const table = stage.querySelectorAll('table').length;
  const fonts = width('KaTeX_Math') !== width('serif');
  record('reader', errors === 0 && formulas >= 2 && table === 1 && fonts ? 'pass' : 'fail',
    `公式 ${formulas} 个（出错 ${errors}），表格 ${table} 个，KaTeX 字体${fonts ? '已生效' : '未生效'}；已加载字体 ${families.join(', ') || '无'}`);
}

async function checkPdf(record) {
  const notes = [];
  try {
    const pdfjs = await import('./vendor/pdfjs/pdf.min.mjs');
    notes.push(`pdf.js ${pdfjs.version}`);
    pdfjs.GlobalWorkerOptions.workerSrc = new URL('./vendor/pdfjs/pdf.worker.min.mjs', location.href).href;
    const data = new Uint8Array(await (await fetch('./probe-sample.pdf')).arrayBuffer());
    const step = await timed(async () => {
      const task = pdfjs.getDocument({ data,
        wasmUrl: new URL('./vendor/pdfjs/wasm/', location.href).href });
      try {
        const pdf = await task.promise;
        const page = await pdf.getPage(1);
        const viewport = page.getViewport({ scale: 2 });
        const canvas = document.createElement('canvas');
        canvas.width = viewport.width;
        canvas.height = viewport.height;
        canvas.className = 'probe-canvas';
        canvas.setAttribute('aria-label', '样例 PDF 第 1 页');
        const context = canvas.getContext('2d');
        await page.render({ canvasContext: context, viewport }).promise;
        const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data;
        let ink = 0;
        for (let i = 0; i < pixels.length; i += 4 * 97) if (pixels[i] < 200) ink += 1;
        return { pages: pdf.numPages, canvas, ink, width: viewport.width, height: viewport.height };
      } finally { await task.destroy(); }
    });
    const { pages, canvas, ink, width, height } = step.value;
    $('#stage').append(canvas);
    notes.push(`${pages} 页，${mib(data.byteLength)}，首页 ${width}×${height}，渲染 ${step.ms.toFixed(0)} ms，非白采样点 ${ink}`);
    record('pdf', ink > 200 ? 'pass' : 'fail', notes.join('；'));
  } catch (error) { record('pdf', 'fail', `${notes.join('；')}；${describe(error)}`); }
}

async function checkPersist(record) {
  const notes = [];
  for (const call of ['persist', 'persisted']) {
    try { notes.push(`${call}() = ${await navigator.storage?.[call]?.()}`); } catch (error) { notes.push(`${call}() 失败（${error.name}）`); }
  }
  record('persist', 'pass', notes.join('；'));
}

const STEPS = [['opfs', '存储', checkOpfs], ['inflate', '解压', checkInflate], ['sha256', '哈希', checkSha256],
  ['worker', '离线外壳', checkWorker], ['reader', '渲染', checkReader], ['pdf', 'PDF', checkPdf],
  ['persist', '持久化', checkPersist]];
let running = false;

async function measureDialog() {
  const dialog = document.createElement('dialog');
  dialog.textContent = '视口测量';
  document.body.append(dialog);
  dialog.showModal();
  await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  const rect = dialog.getBoundingClientRect();
  live.dialog = `${Math.round(rect.width)}×${Math.round(rect.height)}，上偏移 ${Math.round(rect.top)}`;
  dialog.close();
  dialog.remove();
}

async function runAll() {
  if (running) return;
  running = true;
  $('#run').disabled = true;
  logEvent('run', `开始自动检查（${standalone ? '独立 App' : '浏览器标签页'}）`);
  try {
    live.estimate = await navigator.storage?.estimate?.().catch(() => null) ?? null;
    await measureDialog();
    for (const [id, label, check] of STEPS) {
      statusLine.textContent = `正在检查：${label}`;
      try { await check((target, result, detail) => record('checks', target, result, detail)); } catch (error) {
        record('checks', id, 'fail', describe(error));
      }
    }
    statusLine.textContent = '自动检查完成。接着做第二、三部分，然后复制报告。';
  } finally {
    running = false;
    $('#run').disabled = false;
    document.documentElement.dataset.probe = 'done';
    render();
  }
}

// ------------------------------------------------------ manual checks --

const ACTIONS = {
  'file-pick': '<button type="button" class="primary" data-pick="ka">选择 .ka 文件</button>'
    + '<button type="button" data-pick="any">选择任意文件</button>',
  'file-visible': '<select data-answer="file-visible" aria-label="选择器里能否看到 .ka"><option value="">请选择…</option>'
    + '<option value="pass">能看到并选中了 .ka</option><option value="fail">.ka 是灰的，选不了</option>'
    + '<option value="note">没试，用了「任意文件」</option></select>',
  link: '<a class="button" href="https://example.com/" target="_blank" rel="noopener noreferrer" data-link="A 链接方式">A 链接方式</a>'
    + '<button type="button" data-link="B window.open">B window.open</button>'
    + '<select data-answer="link" aria-label="点击后发生了什么"><option value="">点击后发生了什么？</option>'
    + '<option value="safari">跳到了 Safari</option><option value="inapp">打开了应用内浏览器，能返回</option>'
    + '<option value="nothing">没有任何反应</option><option value="other">其他情况</option></select>',
  back: '<button type="button" data-back>压入一条历史记录</button>',
};
const ANSWERS = {
  'file-visible': { pass: '带过滤的选择器能选中 .ka', fail: '带过滤的选择器里 .ka 不可选', note: '未用带过滤的选择器' },
  link: { safari: ['pass', '打开 Safari'], inapp: ['pass', '打开应用内浏览器'], nothing: ['fail', '没有任何反应'], other: ['note', '其他情况'] },
};
let lastLink = '';

const fileInputs = { ka: document.createElement('input'), any: document.createElement('input') };
for (const [kind, input] of Object.entries(fileInputs)) {
  input.type = 'file';
  input.hidden = true;
  if (kind === 'ka') input.accept = '.ka,.zip';
  document.body.append(input);
  input.addEventListener('change', () => picked(input.files[0], kind));
}

async function picked(file, kind) {
  if (!file) return;
  const filtered = kind === 'ka';
  record('manual', 'file-pick', 'pass', `${file.name} · ${file.size} 字节 · type=${file.type || '（空）'} · ${filtered ? '带过滤的选择器' : '任意文件'}`);
  if (!state.manual['file-visible'] && filtered) record('manual', 'file-visible', 'pass', '带过滤的选择器能选中 .ka');
  if (file.size > 512 << 20) { record('manual', 'file-read', 'note', `文件超过 512 MiB，未读取`); return; }
  statusLine.textContent = '正在读完所选文件…';
  try {
    const step = await timed(async () => {
      let total = 0;
      for (let offset = 0; offset < file.size; offset += 4 << 20) {
        total += (await file.slice(offset, Math.min(file.size, offset + (4 << 20))).arrayBuffer()).byteLength;
      }
      return total;
    });
    const seconds = step.ms / 1000;
    record('manual', 'file-read', step.value === file.size ? 'pass' : 'fail',
      `顺序读完 ${mib(file.size)} 用时 ${seconds.toFixed(2)} 秒，约 ${mib(file.size / seconds)}/s`);
  } catch (error) { record('manual', 'file-read', 'fail', describe(error)); }
  statusLine.textContent = '文件读取完成。';
}

$('#manual').addEventListener('click', (event) => {
  const pick = event.target.closest('[data-pick]');
  if (pick) fileInputs[pick.dataset.pick].click();
  const link = event.target.closest('[data-link]');
  if (link) lastLink = link.dataset.link;
  if (event.target.closest('[data-back]')) {
    history.pushState({ probeBack: Date.now() }, '', location.href);
    statusLine.textContent = '已压入历史记录。现在从屏幕左边缘向右滑动。';
  }
});
$('#manual').addEventListener('change', (event) => {
  const select = event.target.closest('select[data-answer]');
  if (!select?.value) return;
  const [result, detail] = select.dataset.answer === 'link' ? ANSWERS.link[select.value] : [select.value, ANSWERS[select.dataset.answer][select.value]];
  record('manual', select.dataset.answer, result, select.dataset.answer === 'link' ? `${lastLink}：${detail}` : detail);
});
window.addEventListener('popstate', (event) => {
  if (event.state?.probeBack) return; // still on a pushed entry
  record('manual', 'back', 'pass', '返回手势触发了 popstate');
});

// --------------------------------------------------------------- view --

function environment() {
  const style = getComputedStyle($('#insets'));
  const os = navigator.userAgent.match(/OS (\d+_\d+(?:_\d+)?)/u)?.[0].replaceAll('_', '.')
    ?? (navigator.userAgent.includes('Mac OS X') ? '桌面式 UA（iPad 常伪装成 Mac）' : '未知');
  return [
    `运行方式：${standalone ? '主屏幕独立 App' : '浏览器标签页（请先添加到主屏幕再测）'}`,
    `系统：${os} · 触控点 ${navigator.maxTouchPoints} · 语言 ${navigator.language}`
      + ` · 深色 ${matchMedia('(prefers-color-scheme: dark)').matches ? '是' : '否'}`,
    `视口：${innerWidth}×${innerHeight} css px @${devicePixelRatio}x · 可视视口 ${Math.round(visualViewport.width)}×${Math.round(visualViewport.height)}`
      + ` · 屏幕 ${screen.width}×${screen.height}`,
    `全屏对话框：${live.dialog || '未测'} · 安全区 上/右/下/左：`
      + ['Top', 'Right', 'Bottom', 'Left'].map((side) => style.getPropertyValue(`padding${side}`)).join('/'),
    `安全上下文：${isSecureContext ? '是' : '否'} · 存储：${live.estimate
      ? `已用 ${mib(live.estimate.usage)}，配额 ${mib(live.estimate.quota)}` : '无法估计'}`,
    `UA：${navigator.userAgent}`,
  ];
}

function report() {
  const line = ([id, title], entry) => `${MARK[entry?.result ?? 'wait']} ${title}${entry ? ` — ${entry.detail}` : '（未记录）'}`;
  const launches = state.launches.map((row) => `${localTime(row.at)} 联网=${row.online ? '是' : '否'} 受控=${row.controlled ? '是' : '否'}`
    + ` 导航=${row.delivery} 独立=${row.standalone ? '是' : '否'}`);
  return ['KnowledgeAnchor 离线版自检 · 报告版本 1', `生成时间 ${localTime(new Date().toISOString())}`, '',
    '[环境]', ...environment(), '', '[自动检查]', ...AUTO.map((row) => line(row, state.checks[row[0]])), '',
    '[需要操作的检查]', ...MANUAL.map((row) => line(row, state.manual[row[0]])), '',
    '[启动记录（最早在上，最多 12 条）]', ...(launches.length ? launches : ['（无）']), '',
    '[页面事件（最近 30 条）]', ...(state.events.length ? state.events : ['（无）']), ''].join('\n');
}

function item([id, title], entry, action) {
  return `<li><span class="state state-${entry?.result ?? 'wait'}">${LABEL[entry?.result ?? 'wait']}</span>`
    + `<span class="title">${title}</span>`
    + (action ? `<span class="action">${action}</span>` : '')
    + (entry ? `<span class="detail">${escape(entry.detail)}</span>` : '') + '</li>';
}

function render() {
  $('#auto').innerHTML = AUTO.map((row) => item(row, state.checks[row[0]])).join('');
  $('#manual').innerHTML = MANUAL.map((row) => item(row, state.manual[row[0]], ACTIONS[row[0]])).join('');
  $('#launches').innerHTML = state.launches.map((row) => `<li>${escape(localTime(row.at))} 联网=${row.online ? '是' : '否'}`
    + ` 受控=${row.controlled ? '是' : '否'} 导航=${escape(row.delivery)} 独立=${row.standalone ? '是' : '否'}</li>`).join('') || '<li>（无）</li>';
  $('#report').value = report();
}

$('#run').addEventListener('click', runAll);
$('#copy').addEventListener('click', async () => {
  $('#report').value = report();
  try { await navigator.clipboard.writeText($('#report').value); statusLine.textContent = '报告已复制。'; } catch {
    $('#report').focus();
    $('#report').select();
    statusLine.textContent = '无法自动复制，已全选报告，请长按选择「拷贝」。';
  }
});
$('#share').addEventListener('click', async () => {
  const file = new File([report()], 'KnowledgeAnchor-自检报告.txt', { type: 'text/plain' });
  try { await navigator.share({ files: [file], title: 'KnowledgeAnchor 自检报告' }); } catch (error) {
    statusLine.textContent = error.name === 'AbortError' ? '已取消分享。' : `无法分享（${describe(error)}），请用「复制报告」。`;
  }
});
$('#reset').addEventListener('click', () => {
  if (!confirm('清空这台设备上的自检记录？')) return;
  Object.assign(state, { checks: {}, manual: {}, launches: [], events: [] });
  save();
  render();
});

state.launches.push({ at: new Date().toISOString(), online: navigator.onLine, standalone,
  controlled: Boolean(navigator.serviceWorker?.controller), delivery: navigation?.deliveryType || '未报告' });
state.launches = state.launches.slice(-12);
save();
render();
statusLine.textContent = standalone ? '已就绪。先点「开始自动检查」。' : '现在在浏览器里。建议先用分享菜单「添加到主屏幕」，再从主屏幕打开本页来测。';
if (new URLSearchParams(location.search).has('auto')) runAll();
