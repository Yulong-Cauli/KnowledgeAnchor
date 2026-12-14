// On-device self-test page for the offline PWA (stage 1 of docs/iOS). It answers
// one question on a real iPad or iPhone: is everything the offline reader relies
// on available here? The checks and the report text live in probe-core.mjs; this
// file owns the screen, the stored state and the checks that need the page itself
// (rendering, picking, links). Shipped only by build-mobile --probe.
import { createReader } from './reader.mjs';
import { AUTO, KEY, LABEL, LINK_URL, LINK_WAYS, MANUAL, MAX_PICK_BYTES, PICKERS, beginRun, checkInflate, checkOpfs, checkPersist,
  checkSha256, checkWorker, coldStart, describe, describePick, finishRun, linkVerdict, loadState, mib, pickVerdict, readWholeFile, record,
  report, size, timed, workerLimits } from './probe-core.mjs';

const SAMPLE = ['# 渲染样例', '', '行内公式 $\\hat{\\theta} = (\\mathbf{X}^{\\top}\\mathbf{X})^{-1}\\mathbf{X}^{\\top}\\mathbf{y}$ 与表格：', '',
  '| 项目 | 期望 |', '| --- | --- |', '| 公式 | 正常 |', '| 字体 | KaTeX |', '', '$$', '\\mathcal{L}(\\theta) = -\\frac{1}{N}\\sum_{i=1}^{N}\\log p_{\\theta}(y_i \\mid x_i)', '$$'].join('\n');
// A step that has not ended by then is given up, so one hung check cannot keep the page busy.
const STEP_LIMIT = 120000;
const VISIBLE = { pass: '能看到并选中了 .ka', fail: '.ka 是灰的，选不了', note: '没试带过滤的选择器' };
const LINK_TEXT = { safari: '跳到了 Safari', inapp: '打开了应用内浏览器，能返回', nothing: '没有任何反应', other: '其他情况' };

const $ = (selector) => document.querySelector(selector);
const escape = (value) => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const clock = (iso) => new Date(iso).toLocaleTimeString('zh-CN', { hour12: false });
const now = () => new Date().toISOString();

const state = loadState(localStorage.getItem(KEY));
let running = false;
const live = { estimate: null, dialog: '' };
const save = () => localStorage.setItem(KEY, JSON.stringify(state));
const navigation = performance.getEntriesByType('navigation')[0];
const standalone = navigator.standalone === true || matchMedia('(display-mode: standalone)').matches;
const MODE_TEXT = standalone ? '主屏幕独立 App' : '浏览器标签页';
const params = new URLSearchParams(location.search);
const statusLine = $('#status');

let renderQueued = false;
function logEvent(kind, text) {
  state.events.push(`${new Date().toLocaleTimeString('zh-CN', { hour12: false })} ${kind}: ${String(text).slice(0, 240)}`);
  state.events = state.events.slice(-30);
  save();
  // The report on screen shows the event, but only once the current task is
  // over: a link the browser is about to follow has to stay in the page until then.
  if (renderQueued) return;
  renderQueued = true;
  setTimeout(() => {
    renderQueued = false;
    try { render(); }
    catch (error) { state.events.push(`${new Date().toLocaleTimeString('zh-CN', { hour12: false })} error: 报告没有刷新成功：${describe(error)}`); save(); }
  }, 0);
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

// ------------------------------------------------------- automatic run --

async function checkReader(put) {
  if (!window.markdownit || !window.katex) { put('reader', { result: 'fail', detail: 'markdown-it 或 KaTeX 没有加载' }); return; }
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
  const heading = stage.querySelector('h1')?.textContent === '渲染样例';
  const errors = stage.querySelectorAll('.katex-error').length;
  const formulas = stage.querySelectorAll('.katex').length;
  const table = stage.querySelectorAll('table').length;
  const fonts = width('KaTeX_Math') !== width('serif');
  put('reader', { result: heading && errors === 0 && formulas >= 2 && table === 1 && fonts ? 'pass' : 'fail',
    detail: `标题${heading ? '已' : '没有'}渲染；公式 ${formulas} 个（出错 ${errors}），表格 ${table} 个，KaTeX 字体${fonts ? '已生效' : '未生效'}；已加载字体 ${families.join(', ') || '无'}` });
}

async function checkPdf(put) {
  const notes = [];
  try {
    const pdfjs = await import('./vendor/pdfjs/pdf.min.mjs');
    notes.push(`pdf.js ${pdfjs.version}`);
    pdfjs.GlobalWorkerOptions.workerSrc = new URL('./vendor/pdfjs/pdf.worker.min.mjs', location.href).href;
    const data = new Uint8Array(await (await fetch('./probe-sample.pdf')).arrayBuffer());
    const pdfBytes = data.byteLength;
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
    notes.push(`${pages} 页，${size(pdfBytes)}，首页 ${width}×${height}，渲染 ${step.ms.toFixed(0)} ms，非白采样点 ${ink}`);
    put('pdf', { result: ink > 200 ? 'pass' : 'fail', detail: notes.join('；') });
  } catch (error) { put('pdf', { result: 'fail', detail: `${notes.join('；')}；${describe(error)}` }); }
}

const workerLimit = Number(params.get('workerLimit'));
const STEPS = [['opfs', '存储', (put) => checkOpfs(navigator.storage, put)],
  ['inflate', '解压', (put) => checkInflate(put)], ['sha256', '哈希', (put) => checkSha256(put, { subtle: crypto?.subtle, isSecureContext })],
  // fetch is handed over as a call: on its own, without the window, it refuses to run.
  ['worker', '离线外壳', (put) => checkWorker(put, { serviceWorker: navigator.serviceWorker, caches, fetch: (url, init) => fetch(url, init),
    scriptUrl: './sw.js', buildUrl: './build.json', baseUrl: location.href, isSecureContext, navigation, online: navigator.onLine },
  { limits: Number.isFinite(workerLimit) && workerLimit >= 250 ? workerLimits(workerLimit) : undefined })],
  ['reader', '渲染', checkReader], ['pdf', 'PDF', checkPdf],
  ['persist', '持久化', (put) => checkPersist(put, navigator.storage)]];

// One check with a recorder that stops accepting once the step is over, so a
// check that hangs or outlives its step cannot hold the page or overwrite what
// came after it.
async function step(id, check) {
  let open = true;
  const put = (target, entry) => { if (open) record(state, state.run.id, 'checks', target, entry); };
  let timer;
  try {
    const ended = await Promise.race([
      Promise.resolve().then(() => check(put)).then(() => true,
        (error) => { put(id, { result: 'fail', detail: `检查出错：${describe(error)}` }); return true; }),
      new Promise((resolve) => { timer = setTimeout(() => resolve(false), STEP_LIMIT); }),
    ]);
    if (!ended) put(id, { result: 'skip', detail: `超过 ${STEP_LIMIT / 1000} 秒没有结束，已放弃这一项` });
  } finally { clearTimeout(timer); open = false; }
}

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
  $('#reset').disabled = true;
  // A mark for automation: the "done" of an earlier run must not pass for this one's.
  delete document.documentElement.dataset.probe;
  // This round starts with nothing measured; what earlier rounds measured stays in the history.
  const run = beginRun(state, { at: now(), mode: standalone ? 'standalone' : 'tab', build: state.build?.version ?? null });
  document.documentElement.dataset.probeRun = String(run.id);
  $('#stage').innerHTML = '';
  save();
  render();
  logEvent('run', `开始第 ${run.id} 次自动检查（${MODE_TEXT}${run.build ? `，构建 ${run.build}` : ''}）`);
  try {
    live.estimate = await navigator.storage?.estimate?.().catch(() => null) ?? null;
    try { await measureDialog(); } catch (error) { live.dialog = describe(error); }
    run.measurements = environment().filter((line) => /^(触控点|全屏对话框|安全上下文)/u.test(line));
    for (const [id, label, check] of STEPS) {
      statusLine.textContent = `正在检查：${label}`;
      await step(id, check);
      save();
      render();
    }
    statusLine.textContent = '自动检查完成。接着做第二、三部分，然后复制报告。';
  } finally {
    // The samples are only on screen while this page is the one that drew them.
    state.samples = state.run.checks.reader?.result === 'pass' && state.run.checks.pdf?.result === 'pass' ? 'live' : 'stale';
    finishRun(state, { at: now() });
    running = false;
    $('#run').disabled = false;
    $('#reset').disabled = false;
    document.documentElement.dataset.probe = 'done';
    save();
    render();
  }
}

// The build this page belongs to: asked of the server, or read from the shell
// when offline. A browser that says it is offline is not asked to try.
async function learnBuild() {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const attempts = navigator.onLine ? [{ cache: 'reload' }, {}] : [{}];
    for (const init of attempts) {
      try {
        const response = await fetch('./build.json', { ...init, signal: controller.signal });
        if (!response.ok) continue;
        const data = await response.json();
        if (data?.builder === 'ka-mobile-pwa' && typeof data.version === 'string') return data.version;
      } catch { /* offline: the next attempt is answered by the shell */ }
    }
    return null;
  } finally { clearTimeout(timer); }
}

// ------------------------------------------------------ manual checks --
const options = (entry, entries) => Object.entries(entries)
  .map(([value, text]) => `<option value="${value}"${entry?.answer === value ? ' selected' : ''}>${text}</option>`).join('');

function actions(id) {
  const entry = state.manual[id];
  if (id === 'file-pick') return Object.entries(PICKERS).map(([kind, picker]) => `<button type="button"${kind === 'ka' ? ' class="primary"' : ''} data-pick="${kind}">`
    + (kind === 'ka' ? '选择 .ka 文件' : '选择任意文件') + '</button>').join('');
  if (id === 'file-visible') return '<select data-answer="file-visible" aria-label="带过滤的选择器里 .ka 能否选中"><option value="">没有自动记录时手工选择…</option>'
    + options(entry, VISIBLE) + '</select>';
  if (id.startsWith('link-')) return LINK_WAYS[id.slice(-1)].html
    + `<select data-answer="${id}" aria-label="点击${id.slice(-1) === 'a' ? ' A 链接' : ' B 按钮'}后发生了什么"><option value="">点击后发生了什么？</option>`
    + options(entry, LINK_TEXT) + '</select>';
  if (id === 'cold-start' && !state.launches.at(-1)?.online && standalone) {
    return '<button type="button" data-confirm-cold>我已彻底退出并从主屏幕重开</button>';
  }
  if (id === 'back') return '<button type="button" data-back>压入一条历史记录</button>';
  return '';
}

const manualEntry = (id) => (id === 'cold-start' ? coldStart(state.launches) : state.manual[id]);

// Keeps what a check established. A success stands unless a later check also
// succeeds; what the user chose by hand is only replaced by a success.
function setManual(id, entry, by = 'auto') {
  const current = state.manual[id];
  if (by === 'auto' && entry.result !== 'pass' && (current?.result === 'pass' || current?.by === 'user')) return;
  state.manual[id] = { ...entry, by, at: now() };
}

const fileInputs = {};
for (const [kind, picker] of Object.entries(PICKERS)) {
  const input = document.createElement('input');
  input.type = 'file';
  input.hidden = true;
  input.dataset.pickInput = kind;
  if (picker.accept) input.accept = picker.accept;
  document.body.append(input);
  // Picking the same file again has to fire change again, so the input is emptied after every pick.
  input.addEventListener('change', () => { const file = input.files[0]; input.value = ''; picked(file, kind); });
  // A cancelled picker says nothing about picking .ka; it is only logged.
  input.addEventListener('cancel', () => {
    state.picks.push({ index: state.pickSeq += 1, at: now(), picker: kind, cancelled: true });
    state.picks = state.picks.slice(-20);
    logEvent('pick', `${picker.label}：取消了选择`);
    render();
  });
  fileInputs[kind] = input;
}

let reading = false;
let current = null; // the pick the read result belongs to
async function picked(file, kind) {
  if (!file) return;
  const pick = { ...describePick(file, kind), index: state.pickSeq += 1, at: now() };
  state.picks.push(pick);
  state.picks = state.picks.slice(-20);
  const verdict = pickVerdict(pick);
  setManual('file-pick', verdict['file-pick']);
  if (verdict['file-visible']) setManual('file-visible', verdict['file-visible']);
  // The read result belongs to this file only. An earlier success is never
  // carried over, and a result that arrives after another file was picked is
  // kept with its own file instead of standing for the newer one.
  const read = (entry) => {
    pick.read = entry;
    if (current === pick) state.manual['file-read'] = { ...entry, by: 'auto', at: now(), detail: `${pick.name}（${PICKERS[kind].label}）：${entry.detail}` };
    save();
    render();
  };
  current = pick;
  if (reading) { read({ result: 'fail', detail: '没有读取：上一个文件还没有读完' }); return; }
  if (file.size > MAX_PICK_BYTES) { read({ result: 'note', detail: `文件有 ${size(file.size)}，超过 ${mib(MAX_PICK_BYTES)}，没有读取` }); return; }
  reading = true;
  read({ result: 'skip', detail: '读取尚未结束' });
  statusLine.textContent = '正在读完所选文件…';
  try {
    const step = await timed(() => readWholeFile(file));
    const seconds = step.ms / 1000;
    read(step.value === file.size
      ? { result: 'pass', detail: `顺序读完 ${size(file.size)}，用时 ${seconds < 0.1 ? `${step.ms.toFixed(0)} ms` : `${seconds.toFixed(2)} 秒`}${seconds > 0 ? `，约 ${mib(file.size / seconds)}/s` : ''}` }
      : { result: 'fail', detail: `只读到 ${size(step.value)}，文件有 ${size(file.size)}` });
  } catch (error) { read({ result: 'fail', detail: `读取失败：${describe(error)}` }); }
  finally { reading = false; }
  statusLine.textContent = pick.read.result === 'pass' ? '文件读取完成。' : '文件读取没有完成，请看第二部分的说明。';
}

// A link is recorded in the click itself: A by the anchor, B by calling
// window.open right there, before anything asynchronous, as a reader would.
function linkClick(way) {
  const count = state.linkClicks[way] = (state.linkClicks[way] ?? 0) + 1;
  let opened = '';
  if (way === 'b') {
    try {
      const window_ = window.open(LINK_URL, '_blank');
      opened = window_ ? 'window.open 返回了窗口对象' : 'window.open 返回 null（没有打开新窗口，或被拦截）';
    } catch (error) { opened = `window.open 抛出 ${describe(error)}`; logEvent('error', opened); }
    state.linkOpen = { ...state.linkOpen, b: opened };
  }
  logEvent('link', `${LINK_WAYS[way].how}：第 ${count} 次点击${opened ? `，${opened}` : ''}`);
}

$('#manual').addEventListener('click', (event) => {
  const pick = event.target.closest('[data-pick]');
  if (pick) { fileInputs[pick.dataset.pick].click(); return; }
  const link = event.target.closest('[data-link]');
  if (link) { linkClick(link.dataset.link); return; }
  if (event.target.closest('[data-confirm-cold]')) {
    state.launches.at(-1).confirmed = true;
    save();
    render();
    return;
  }
  if (event.target.closest('[data-back]')) {
    history.pushState({ probeBack: Date.now() }, '', location.href);
    statusLine.textContent = '已压入历史记录。现在从屏幕左边缘向右滑动。';
  }
});
$('#manual').addEventListener('change', (event) => {
  const select = event.target.closest('select[data-answer]');
  if (!select?.value) return;
  const id = select.dataset.answer;
  if (id === 'file-visible') setManual(id, { result: select.value, detail: VISIBLE[select.value], answer: select.value }, 'user');
  else {
    const way = id.slice(-1);
    const verdict = linkVerdict(way, select.value);
    setManual(id, { ...verdict, answer: select.value,
      detail: `${verdict.detail}；点击了 ${state.linkClicks[way] ?? 0} 次${way === 'b' && state.linkOpen?.b ? `；${state.linkOpen.b}` : ''}` }, 'user');
  }
  save();
  render();
});
window.addEventListener('popstate', (event) => {
  if (event.state?.probeBack) return; // still on a pushed entry
  state.manual.back = { result: 'pass', detail: '返回手势触发了 popstate', by: 'auto', at: now() };
  save();
  render();
});

// --------------------------------------------------------------- view --
// iPads ask for desktop sites by default and then look like a Mac in the user
// agent, with the version frozen at 10.15.7; the model name never appears.
function deviceFacts() {
  const agent = navigator.userAgent;
  const model = /iPad/u.test(agent) || (agent.includes('Macintosh') && navigator.maxTouchPoints > 1) ? 'iPad' : /iPhone/u.test(agent) ? 'iPhone' : null;
  return { model, os: model === 'iPad' && agent.includes('Macintosh') ? null : agent.match(/OS (\d+_\d+(?:_\d+)?)/u)?.[0].slice(3).replaceAll('_', '.') ?? null };
}

function environment() {
  const style = getComputedStyle($('#insets'));
  const facts = deviceFacts();
  const typed = (value) => value || '未填写';
  return [
    `运行方式：${standalone ? '主屏幕独立 App' : '浏览器标签页（请先添加到主屏幕再测）'}`,
    `机型：${facts.model ?? '自动识别不了（桌面式 UA，iPad 常这样）'} · 手工补录 ${typed(state.device.model)}`,
    `系统版本：${facts.os ?? '自动识别不了（iPad 桌面式 UA 固定报 10.15.7）'} · 手工补录 ${typed(state.device.os)}`,
    `触控点 ${navigator.maxTouchPoints} · 语言 ${navigator.language} · 深色 ${matchMedia('(prefers-color-scheme: dark)').matches ? '是' : '否'}`
      + ` · 视口 ${innerWidth}×${innerHeight} css px @${devicePixelRatio}x · 可视视口 ${Math.round(visualViewport.width)}×${Math.round(visualViewport.height)}`
      + ` · 屏幕 ${screen.width}×${screen.height}`,
    `全屏对话框：${live.dialog || '未测'} · 安全区 上/右/下/左：` + ['Top', 'Right', 'Bottom', 'Left'].map((side) => style['padding' + side]).join('/'),
    `安全上下文：${isSecureContext ? '是' : '否'} · 存储：${live.estimate
      ? `已用 ${mib(live.estimate.usage)}，配额 ${mib(live.estimate.quota)}` : '无法估计'}`,
    `UA：${navigator.userAgent}`,
  ];
}

function item([id, title], entry, action) {
  return `<li><span class="state state-${entry?.result ?? 'wait'}">${LABEL[entry?.result ?? 'wait']}</span>`
    + `<span class="title">${title}</span>`
    + (action ? `<span class="action">${action}</span>` : '')
    + (entry ? `<span class="detail">${escape(entry.detail)}</span>` : '') + '</li>';
}

function drawReport() {
  return report(state, { environment: environment() });
}

function render() {
  $('#auto').innerHTML = AUTO.map((row) => item(row, state.run?.checks[row[0]])).join('');
  $('#manual').innerHTML = MANUAL.map((row) => item(row, manualEntry(row[0]), actions(row[0]))).join('');
  $('#launches').innerHTML = state.launches.map((row) => `<li>${escape(clock(row.at))} 联网=${row.online ? '是' : '否'}`
    + ` 受控=${row.controlled ? '是' : '否'} 导航=${escape(row.delivery)} 独立=${row.standalone ? '是' : '否'}</li>`).join('') || '<li>（无）</li>';
  $('#report').value = drawReport();
}

$('#run').addEventListener('click', runAll);
$('#copy').addEventListener('click', async () => {
  $('#report').value = drawReport();
  try { await navigator.clipboard.writeText($('#report').value); statusLine.textContent = '报告已复制。'; } catch {
    $('#report').focus();
    $('#report').select();
    statusLine.textContent = '无法自动复制，已全选报告，请长按选择「拷贝」。';
  }
});
$('#share').addEventListener('click', async () => {
  const file = new File([drawReport()], 'KnowledgeAnchor-自检报告.txt', { type: 'text/plain' });
  try { await navigator.share({ files: [file], title: 'KnowledgeAnchor 自检报告' }); } catch (error) {
    statusLine.textContent = error.name === 'AbortError' ? '已取消分享。' : `无法分享（${describe(error)}），请用「复制报告」。`;
  }
});
$('#reset').addEventListener('click', () => {
  if (!confirm('清空这台设备上的自检记录？')) return;
  current = null;
  Object.assign(state, loadState(null), { build: state.build, linkOpen: {} });
  $('#device-model').value = $('#device-os').value = '';
  $('#stage').replaceChildren();
  live.dialog = '';
  live.estimate = null;
  save();
  render();
});
for (const [id, key] of [['device-model', 'model'], ['device-os', 'os']]) {
  const input = $('#' + id);
  input.value = state.device[key] ?? '';
  input.addEventListener('input', () => { state.device[key] = input.value.trim(); save(); $('#report').value = drawReport(); });
}

// ---------------------------------------------------------------- go --
state.launches.push({ at: now(), online: navigator.onLine, standalone,
  reload: navigation?.type === 'reload', controlled: Boolean(navigator.serviceWorker?.controller), delivery: navigation?.deliveryType || '未报告' });
state.launches = state.launches.slice(-12);
state.samples = 'stale'; // a fresh page has no samples until a run draws them
save();
render();
statusLine.textContent = standalone ? '已就绪。先点「开始自动检查」。' : '现在在浏览器里。建议先用分享菜单「添加到主屏幕」，再从主屏幕打开本页来测。';
learnBuild().then((version) => {
  state.build = version ? { version } : null;
  if (running && !state.run.build) state.run.build = version;
  save();
  render();
  if (params.has('auto')) runAll();
});
