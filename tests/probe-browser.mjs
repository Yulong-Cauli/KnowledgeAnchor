#!/usr/bin/env node
// Headless Chrome end-to-end for the iOS probe page. It builds the site into a
// temporary directory, runs the automatic checks in a fresh browser profile,
// drives the checks that need a hand, cuts the network, quits the whole browser
// and starts it again offline, and injects the service worker failures a device
// could run into. The exit code is non-zero when a required check is anything
// but a pass, is missing or did not finish, or when the page raised an error.
//
//   node tests/probe-browser.mjs            local: build, serve, test
//   node tests/probe-browser.mjs --live     also the published probe page (needs a network path)
//
// Dependencies: Node 22 or newer (global WebSocket and File) and Chrome or
// Chromium. Set KA_CHROME when it is not at the usual place; KA_PROXY=http://host:port
// routes the --live run through a proxy. Nothing is written outside the
// temporary directory and the browser profiles, all deleted afterwards.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { buildMobile } from '../tools/build-mobile.mjs';
import { createMobileServer } from '../tools/serve-mobile.mjs';
import { AUTO, KEY, MANUAL } from '../web/mobile/probe-core.mjs';

const CHROME = process.env.KA_CHROME ?? (process.platform === 'win32' ? 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe' : 'google-chrome');
const LIVE = 'https://yulong-cauli.github.io/KnowledgeAnchor/probe.html';
const MOUNT = '/KnowledgeAnchor/';
const WASM = 'vendor/pdfjs/wasm/openjpeg.wasm';
const STORAGE = ['opfs', 'opfs-slice', 'opfs-rename', 'opfs-overwrite', 'opfs-remove'];
// Checks that may end as a noted limit without failing the run: each has a way around it.
const LIMITABLE = new Set(['opfs-overwrite', 'persist']);
// Checks a device can only settle by hand. They are listed apart and never counted as passed here.
const BY_HAND = new Set(MANUAL.map(([id]) => id));

const failures = [];
const noted = [];
const say = (mark, text) => console.log(`${mark.padEnd(6)}${text}`);
const expect = (ok, label, detail = '') => {
  say(ok ? 'ok' : 'FAIL', `${label}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failures.push(label);
  return ok;
};
const section = (title) => console.log(`\n=== ${title} ===`);
const tallyOf = (text) => text.match(/通过 \d+ · 未过 \d+ · 限制 \d+ · 未执行 \d+ · 未做 \d+/u)?.[0] ?? '';

// Judges a finished run: every automatic check is printed with its own verdict.
function judgeRun(state, what, list = '服务器') {
  const run = state.run;
  if (!expect(run?.status === 'complete', `${what}: the run ended`, `status ${run?.status ?? 'none'}`)) return;
  if (run.checks.worker?.result === 'pass') shellVerified(state, what, list);
  for (const [id, title] of AUTO) {
    const entry = run.checks[id];
    const result = entry?.result ?? 'wait';
    if (result === 'pass') say('PASS', `${what}: ${title} — ${entry.detail}`);
    else if (result === 'limit' && LIMITABLE.has(id)) {
      say('LIMIT', `${what}: ${title} — ${entry.detail}`);
      noted.push(`${title}：${entry.limit ?? entry.detail}`);
    } else expect(false, `${what}: ${title}`, `${result === 'wait' ? 'not measured' : result}${entry ? `：${entry.detail}` : ''}`);
  }
}

// A pass has to show that the whole shell was verified against the manifest.
function shellVerified(state, what, source = '服务器') {
  const worker = state.run.checks.worker;
  expect(new RegExp(`与${source}一致；清单 \\d+ 项全部已缓存；本页已被接管`, 'u').test(worker?.detail ?? ''),
    `${what}: the shell was checked file by file against the published list`, worker?.detail);
}

// ------------------------------------------------------------- browser --
class Browser {
  static async start(profile, { proxy } = {}) {
    fs.mkdirSync(profile, { recursive: true });
    // Left over from an earlier start of the same profile; a new one is written when Chrome is up.
    fs.rmSync(path.join(profile, 'DevToolsActivePort'), { force: true });
    const args = ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--hide-scrollbars',
      '--remote-debugging-port=0', `--user-data-dir=${profile}`];
    if (proxy) args.push(`--proxy-server=${proxy}`);
    const child = spawn(CHROME, [...args, 'about:blank'], { stdio: 'ignore' });
    const portFile = path.join(profile, 'DevToolsActivePort');
    for (const end = Date.now() + 20000; !fs.existsSync(portFile);) {
      if (Date.now() > end) { child.kill(); throw new Error(`Chrome did not start from ${CHROME}`); }
      await delay(200);
    }
    const origin = `http://127.0.0.1:${fs.readFileSync(portFile, 'utf8').split('\n')[0].trim()}`;
    const version = await (await fetch(`${origin}/json/version`)).json();
    return new Browser(child, origin, version);
  }

  constructor(child, origin, version) {
    this.child = child;
    this.origin = origin;
    this.version = version;
    this.exited = new Promise((resolve) => child.once('exit', resolve));
  }

  async page() {
    const target = await (await fetch(`${this.origin}/json/new?about:blank`, { method: 'PUT' })).json();
    return Session.open(target.webSocketDebuggerUrl);
  }

  // Leaves the browser the way a user closes it, so that the profile is written out.
  async quit() {
    const socket = new WebSocket(this.version.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      socket.addEventListener('open', resolve, { once: true });
      socket.addEventListener('error', reject, { once: true });
    });
    socket.send(JSON.stringify({ id: 1, method: 'Browser.close' }));
    await Promise.race([this.exited, delay(10000).then(() => this.child.kill())]);
  }
}

class Session {
  static async open(url) {
    const session = new Session();
    session.ws = new WebSocket(url);
    session.pending = new Map();
    session.next = 0;
    session.exceptions = []; // errors in the page's own code that nothing handled
    session.console = []; // errors reported on the console
    session.documents = []; // top-level documents and who answered them
    session.ws.addEventListener('message', ({ data }) => {
      const message = JSON.parse(data);
      if (message.id) {
        const waiter = session.pending.get(message.id);
        session.pending.delete(message.id);
        if (message.error) waiter.reject(new Error(message.error.message));
        else waiter.resolve(message.result);
      } else session.event(message);
    });
    await new Promise((resolve, reject) => {
      session.ws.addEventListener('open', resolve, { once: true });
      session.ws.addEventListener('error', reject, { once: true });
    });
    for (const domain of ['Page', 'Runtime', 'Network', 'Log', 'DOM']) await session.send(domain + '.enable');
    await session.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
    return session;
  }

  event({ method, params }) {
    if (method === 'Runtime.exceptionThrown') {
      this.exceptions.push(params.exceptionDetails.exception?.description ?? params.exceptionDetails.text);
    } else if (method === 'Log.entryAdded' && params.entry.level === 'error') {
      this.console.push(`${params.entry.text} ${params.entry.url ?? ''}`);
    } else if (method === 'Network.responseReceived' && params.type === 'Document') {
      this.documents.push({ url: params.response.url, status: params.response.status, fromServiceWorker: params.response.fromServiceWorker });
    }
  }

  send(method, params = {}) {
    const id = ++this.next;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async evaluate(expression) {
    const { result, exceptionDetails } = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
    return result.value;
  }

  async until(expression, label, seconds = 60) {
    for (const end = Date.now() + seconds * 1000; Date.now() < end;) {
      try { if (await this.evaluate(expression)) return; } catch { /* the page is still loading */ }
      await delay(200);
    }
    throw new Error(`${label} timed out after ${seconds} s`);
  }

  offline(value) {
    return this.send('Network.emulateNetworkConditions',
      { offline: value, latency: 0, downloadThroughput: value ? 0 : -1, uploadThroughput: value ? 0 : -1 });
  }

  visit(url) { return this.send('Page.navigate', { url }).then((result) => result.errorText); }
  state() { return this.evaluate(`JSON.parse(localStorage.getItem(${JSON.stringify(KEY)}))`); }
  report() { return this.evaluate("document.querySelector('#report').value"); }
  lastLaunch() { return this.evaluate(`JSON.parse(localStorage.getItem(${JSON.stringify(KEY)})).launches.at(-1)`); }
  // True once no pick is waiting to be read: the last record on file is complete.
  lastPick(test) { return this.until(`(() => { const pick = JSON.parse(localStorage.getItem(${JSON.stringify(KEY)})).picks.at(-1); return pick && (${test}); })()`, 'pick'); }
  runOver() { return this.until("document.documentElement.dataset.probe === 'done'", 'automatic run', 150); }
  buttonUsable() { return this.evaluate("document.querySelector('#run').disabled === false"); }

  // Starts a run with the button and waits for this one, not an earlier one, to end.
  async runAgain() {
    const before = await this.evaluate(`JSON.parse(localStorage.getItem(${JSON.stringify(KEY)})).run?.id ?? 0`);
    await this.evaluate("document.querySelector('#run').click()");
    await this.until(`document.documentElement.dataset.probe === 'done' && Number(document.documentElement.dataset.probeRun) === ${before + 1}`, 'automatic run', 150);
    return this.state();
  }

  // A click the browser counts as made by a user, which a scripted one is not.
  async clickTrusted(selector) {
    const point = await this.evaluate(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); el.scrollIntoView({ block: 'center' });
      const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2, height: r.height }; })()`);
    for (const type of ['mousePressed', 'mouseReleased']) {
      await this.send('Input.dispatchMouseEvent', { type, x: point.x, y: point.y, button: 'left', clickCount: 1 });
    }
    // A finger does not tap twice within a frame; the page gets the same moment.
    await delay(300);
    return point;
  }

  // Hands files to one of the page's pickers the way the system picker would.
  async pick(kind, files) {
    const { result } = await this.send('Runtime.evaluate', { expression: `document.querySelector('input[data-pick-input="${kind}"]')` });
    await this.send('DOM.setFileInputFiles', { files, objectId: result.objectId });
  }

  cancelPick(kind) {
    return this.evaluate(`document.querySelector('input[data-pick-input="${kind}"]').dispatchEvent(new Event('cancel'))`);
  }

  choose(selector, value) {
    return this.evaluate(`(() => { const select = document.querySelector(${JSON.stringify(selector)}); select.value = ${JSON.stringify(value)};
      select.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  }

  async samples() {
    return this.evaluate(`({ formulas: document.querySelectorAll('#stage .katex').length, errors: document.querySelectorAll('#stage .katex-error').length,
      tables: document.querySelectorAll('#stage table').length, heading: document.querySelector('#stage h1')?.textContent,
      canvases: [...document.querySelectorAll('#stage canvas')].map((c) => { const p = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
        let ink = 0; for (let i = 0; i < p.length; i += 4 * 97) if (p[i] < 200) ink += 1; return { width: c.width, ink }; }) })`);
  }

  // Offline, a request for build.json that found no network is the browser doing
  // its part; it is not a fault of the page.
  async noErrors(what, { offline = false } = {}) {
    const console = this.console.filter((line) => !(offline && /ERR_INTERNET_DISCONNECTED[^\n]*build\.json/u.test(line)));
    expect(this.exceptions.length === 0, `${what}: nothing in the page went unhandled`, this.exceptions.join(' | '));
    expect(console.length === 0, `${what}: no error on the console`, console.join(' | '));
    this.exceptions.length = 0;
    this.console.length = 0;
  }
}

// ------------------------------------------------------------ fixtures --
const freePort = () => new Promise((resolve) => {
  const probe = net.createServer().listen(0, '127.0.0.1', () => { const { port } = probe.address(); probe.close(() => resolve(port)); });
});

// The local stand-in for GitHub Pages. It can be stopped and started again on
// the same address, which is how the network is taken away.
class Site {
  constructor(root, port) { this.root = root; this.port = port; this.server = null; }
  get url() { return `http://127.0.0.1:${this.port}${MOUNT}probe.html`; }
  async start() {
    this.server = createMobileServer({ root: this.root, mount: MOUNT }).listen(this.port, '127.0.0.1');
    await new Promise((resolve) => this.server.once('listening', resolve));
  }
  async stop() {
    if (this.server) await new Promise((resolve) => this.server.close(resolve));
    this.server = null;
  }
}

const read = (dir, name) => fs.readFileSync(path.join(dir, name), 'utf8');
const write = (dir, name, text) => fs.writeFileSync(path.join(dir, name), text, 'utf8');
const copy = (from, to) => fs.cpSync(from, to, { recursive: true });

// A derived version of the site under a chosen id, for injecting faults. What
// `drop` names is removed but stays on the worker's list, so the worker still asks for it.
function variant(site, to, { id, drop = [], page = (text) => text, worker = (text) => text }) {
  copy(site, to);
  for (const name of drop) fs.rmSync(path.join(to, name));
  const manifest = JSON.parse(read(to, 'build.json'));
  write(to, 'probe.html', page(read(to, 'probe.html')));
  write(to, 'build.json', JSON.stringify({ ...manifest, version: id }, null, 1) + '\n');
  // The worker script carries the id, so a changed id is a new version for the browser.
  write(to, 'sw.js', worker(read(to, 'sw.js').split(manifest.version).join(id)));
}

// Milliseconds between the end of one check and the end of the next.
const stepMs = (state, id, after) => Date.parse(state.run.checks[id]?.at ?? '') - Date.parse(state.run.checks[after]?.at ?? '');

// ---------------------------------------------------------------- main --
async function main() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ka-probe-browser-'));
  const live = process.argv.includes('--live');
  const site = path.join(base, 'site');
  const summary = buildMobile({ out: site, probe: true, dataRoot: path.join(base, 'knowledge-base') });
  const port = await freePort();
  const serving = path.join(base, 'serving'); // what the server hands out right now
  copy(site, serving);
  const www = new Site(serving, port);
  // Puts another copy of the site online; the previous one is kept aside.
  const swap = (next) => {
    copy(next, path.join(base, 'next'));
    fs.rmSync(path.join(base, 'held'), { recursive: true, force: true });
    fs.renameSync(serving, path.join(base, 'held'));
    fs.renameSync(path.join(base, 'next'), serving);
  };
  const files = {
    ka: path.join(base, 'demo.ka'), zip: path.join(base, 'notes.zip'), text: path.join(base, 'paper.txt'),
  };
  fs.writeFileSync(files.ka, randomBytes(6 << 20));
  fs.writeFileSync(files.zip, randomBytes(64 << 10));
  fs.writeFileSync(files.text, 'plain text, not a knowledge package');
  console.log(`built version ${summary.version}; workspace ${base}`);

  // A fresh profile that opens the probe page; with ?auto=1 it waits for the run to end.
  const fresh = async (name, query, options) => {
    const browser = await Browser.start(path.join(base, `profile-${name}`), options);
    const page = await browser.page();
    const error = await page.visit(www.url + query);
    if (error) { await browser.quit(); throw new Error(`${name}: the page did not open (${error})`); }
    if (/[?&]auto=1/u.test(query)) await page.runOver();
    else await page.until("document.querySelector('#report')?.value.startsWith('KnowledgeAnchor')", `${name}: the page is up`);
    return { browser, page, state: await page.state() };
  };
  // Runs a block with a browser and always closes the browser afterwards.
  const guarded = async (open, work) => {
    const first = await open();
    try { return await work(first); } finally { await first.browser.quit(); }
  };

  try {
    await www.start();
    await online(www, summary, files, fresh, guarded);
    await coldStart(www, summary, base, site, fresh, guarded);
    await injections(base, site, summary, www, swap, fresh, guarded);
    if (live) await published(base, summary);
  } catch (error) {
    failures.push(error.message);
    console.error(error.stack);
  } finally {
    await www.stop();
    // Chrome lets go of its profile a moment after it has exited.
    try { fs.rmSync(base, { recursive: true, force: true, maxRetries: 40, retryDelay: 250 }); }
    catch (error) { console.error(`the workspace ${base} could not be removed (${error.code})`); }
  }
  section('result');
  for (const item of new Set(noted)) say('LIMIT', `noted, not blocking: ${item}`);
  say('HAND', `by hand on a real device: ${BY_HAND.size} checks; each device reports its own`);
  console.log(failures.length ? `PROBE FAIL (${failures.length})\n  ${failures.join('\n  ')}` : 'PROBE PASS');
  process.exit(failures.length ? 1 : 0);
}

// A fresh profile, online: the run, the samples, the checks that need a hand, a
// failing second run and a run cut short.
async function online(www, summary, files, fresh, guarded) {
  section('online, fresh profile');
  await guarded(() => fresh('online', ''), async ({ page }) => {
    let state = await page.state();
    expect(state.run === null, 'a fresh page has no run to show');
    expect(state.build?.version === summary.version, 'the page learned the build version from the server', state.build?.version);
    expect((await page.lastLaunch()).controlled === false, 'the very first visit is not controlled yet');

    state = await page.runAgain();
    judgeRun(state, 'online');
    await page.noErrors('online');

    // The samples are on the page, not only counted.
    const drawn = await page.samples();
    expect(drawn.heading === '渲染样例' && drawn.tables === 1 && drawn.formulas >= 2 && drawn.errors === 0, 'formulas, table and heading are on the page', JSON.stringify(drawn));
    expect(drawn.canvases.length === 1 && drawn.canvases[0].ink > 200 && drawn.canvases[0].width > 100, 'the sample PDF is drawn on a canvas', JSON.stringify(drawn.canvases));
    expect(state.samples === 'live' && (await page.report()).includes('渲染样例：由本次运行画在页面'), 'the report says the samples on screen are from this run');
    expect(state.run.mode === 'tab' && state.run.build === summary.version && Date.parse(state.run.finishedAt) >= Date.parse(state.run.startedAt),
      'the run records mode, build and time', `${state.run.mode} ${state.run.build}`);
    expect((await page.report()).includes(`构建 ${summary.version}`), 'the report names the build version');

    await picks(page, files);
    await links(page, www);
    await failingSecondRun(page, state.run.id);
    await cutShort(page, www);
  });
}

async function picks(page, files) {
  section('file selection');
  const manual = async () => (await page.state()).manual;
  const settled = "pick.read && pick.read.result !== 'skip'";
  // A ZIP through the filtered picker says nothing about .ka.
  await page.pick('ka', [files.zip]);
  await page.lastPick(`pick.name === 'notes.zip' && ${settled}`);
  let state = await manual();
  expect(state['file-pick'].result === 'note' && /选中的是ZIP 压缩包/.test(state['file-pick'].detail), 'a ZIP does not confirm picking .ka', state['file-pick'].detail);
  expect(state['file-visible'] === undefined, 'a ZIP leaves the filter question unanswered');
  // A .ka through the open picker confirms picking, not the filter.
  await page.pick('any', [files.ka]);
  await page.lastPick(`pick.name === 'demo.ka' && ${settled}`);
  state = await manual();
  expect(state['file-pick'].result === 'pass' && /任意文件选择器/.test(state['file-pick'].detail), 'a .ka through the open picker confirms picking it', state['file-pick'].detail);
  expect(state['file-visible'].result === 'note', '…but not that the filter lets it through', state['file-visible'].detail);
  expect(/^demo\.ka（任意文件选择器）：顺序读完 6,291,456 字节（6\.0 MiB），用时 [\d.]+ (?:秒|ms)/u.test(state['file-read'].detail), 'the read is attributed to its own file, byte count included', state['file-read'].detail);
  // Cancelling changes nothing.
  await page.cancelPick('ka');
  await page.lastPick('pick.cancelled === true');
  state = await manual();
  expect(state['file-visible'].result === 'note' && state['file-pick'].result === 'pass', 'a cancelled picker confirms nothing', JSON.stringify(state['file-visible']));
  // The same file again, now through the filtered picker: it is a new record and it answers the filter question.
  await page.pick('ka', [files.ka]);
  await page.lastPick(`pick.picker === 'ka' && pick.name === 'demo.ka' && ${settled}`);
  state = await manual();
  expect(state['file-visible'].result === 'pass' && /带过滤的选择器（accept="\.ka,\.zip"）里选中了 \.ka/.test(state['file-visible'].detail), 'a .ka through the filtered picker confirms the filter', state['file-visible'].detail);
  const names = (await page.state()).picks.filter((pick) => !pick.cancelled).map((pick) => `${pick.picker}:${pick.name}:${pick.read.result}`);
  expect(names.join(' ') === 'ka:notes.zip:pass any:demo.ka:pass ka:demo.ka:pass', 'every selection is its own record', names.join(' '));
  // A plain file afterwards is on record by itself; it does not undo the success.
  await page.pick('any', [files.text]);
  await page.lastPick(`pick.name === 'paper.txt' && ${settled}`);
  state = await manual();
  expect(state['file-pick'].result === 'pass' && state['file-read'].detail.startsWith('paper.txt'), 'a later plain file is recorded as itself', state['file-read'].detail);

  // A read that throws fails for its own file; the next good read replaces it.
  await page.evaluate("window.__kaRead = Blob.prototype.arrayBuffer; Blob.prototype.arrayBuffer = () => Promise.reject(new DOMException('injected', 'NotReadableError'))");
  await page.pick('ka', [files.ka]);
  await page.until("JSON.parse(localStorage.getItem('ka-probe-v2')).manual['file-read']?.result === 'fail'", 'failing read');
  state = await manual();
  expect(/demo\.ka（带过滤的选择器）：读取失败：NotReadableError：injected/u.test(state['file-read'].detail), 'a read that throws fails for its own file', state['file-read'].detail);
  await page.evaluate('Blob.prototype.arrayBuffer = window.__kaRead');
  await page.pick('ka', [files.ka]);
  await page.until("JSON.parse(localStorage.getItem('ka-probe-v2')).manual['file-read']?.result === 'pass'", 'read after the failure');

  // Picking while a read is still going does not lend that read to the new file.
  await page.evaluate("Blob.prototype.arrayBuffer = function () { return new Promise((done) => setTimeout(done, 1500)).then(() => window.__kaRead.call(this)); }");
  await page.pick('any', [files.zip]);
  await delay(400);
  await page.pick('any', [files.text]);
  await page.lastPick("pick.name === 'paper.txt' && pick.read !== undefined");
  const during = (await page.state()).picks.slice(-2);
  expect(during[0].read.result === 'skip' && during[1].read.result === 'fail' && /没有读取：上一个文件还没有读完/.test(during[1].read.detail),
    'a file picked during a read is not credited with that read', during.map((pick) => `${pick.name}:${pick.read.result}`).join(' '));
  expect((await manual())['file-read'].result === 'fail', 'the latest pick shows that the file could not be read');
  await page.evaluate('Blob.prototype.arrayBuffer = window.__kaRead');
  await page.lastPick(`pick.name === 'paper.txt' && pick.read.result === 'fail'`);
  const text = await page.report();
  expect(/#\d+ [^\n]*带过滤的选择器 → demo\.ka · 6,291,456 字节（6\.0 MiB） → PASS 顺序读完 6,291,456 字节（6\.0 MiB），用时 [\d.]+ (?:秒|ms)/u.test(text), 'the report lists a selection with its byte count and its own read result');
  expect(/→ paper\.txt · [^\n]*→ FAIL 没有读取：上一个文件还没有读完/u.test(text), 'the report lists the file that was not read');
  expect(/取消了选择，不计入任何结论/u.test(text), 'the report lists the cancelled picker');
}

// Before the page's own scripts: count what the two ways really do.
const LINK_SPY = `window.__ka = { opens: [], anchors: 0 };
  window.open = (...args) => { window.__ka.opens.push({ args, active: navigator.userActivation?.isActive ?? null }); return null; };
  document.addEventListener('click', (event) => {
    if (event.target.closest?.('a[data-link="a"]')) { window.__ka.anchors += 1; event.preventDefault(); }
  }, true);`;

async function links(page, www) {
  section('external links');
  // The spy has to be in place before the page's handlers, so the page is loaded anew; the stored state stays.
  const { identifier } = await page.send('Page.addScriptToEvaluateOnNewDocument', { source: LINK_SPY });
  try {
    await page.visit(www.url);
    await page.until("document.querySelector('[data-link=\"b\"]') !== null", 'page with the spy');
    await page.clickTrusted('[data-link="b"]');
    const link = await page.clickTrusted('[data-link="a"]');
    expect(link.height >= 44, 'A is a touch target of at least 44 css px', `${link.height} px high`);
    const spy = await page.evaluate('window.__ka');
    expect(spy.opens.length === 1, 'B calls window.open exactly once', JSON.stringify(spy.opens));
    expect(JSON.stringify(spy.opens[0]?.args) === JSON.stringify(['https://example.com/', '_blank']), 'B opens the test address in a new context', JSON.stringify(spy.opens[0]?.args));
    expect(spy.opens[0]?.active === true, 'B calls window.open inside the click, while the user still activates the page', `userActivation.isActive = ${spy.opens[0]?.active}`);
    expect(spy.anchors === 1, 'A is followed once, by the anchor itself', `${spy.anchors} click(s)`);
    const state = await page.state();
    expect(state.linkClicks.a === 1 && state.linkClicks.b === 1, 'each way is on record as triggered once', JSON.stringify(state.linkClicks));
    expect(/返回 null/.test(state.linkOpen.b), 'B keeps what window.open returned', state.linkOpen.b);
    // Both results at once, each for its own way.
    await page.choose('select[data-answer="link-a"]', 'safari');
    await page.choose('select[data-answer="link-b"]', 'inapp');
    const text = await page.report();
    expect(/PASS 外链 A：链接方式 — <a target="_blank">：跳到了 Safari；点击了 1 次/u.test(text), 'A is reported on its own line');
    expect(/PASS 外链 B：window\.open — 点击事件里调用 window\.open\(\)：打开了应用内浏览器，能返回；点击了 1 次；window\.open 返回 null/u.test(text),
      'B is reported on its own line, with what window.open returned');
    await page.noErrors('links');
  } finally { await page.send('Page.removeScriptToEvaluateOnNewDocument', { identifier }); }
}

async function failingSecondRun(page, firstId) {
  section('a second run that fails');
  const text = await page.report();
  expect(/通过 1[01] · 未过 0/u.test(text) && /渲染样例：需要重跑/u.test(text), 'after a reload the complete run is still exported and the samples marked for a rerun', tallyOf(text));
  expect(/\[运行时测量\][^[]*全屏对话框：\d+×\d+/u.test(text), 'the original measurements survive a reload');
  // Storage refuses everything: only the storage checks fail, and nothing from the first run fills in for them.
  await page.evaluate("navigator.storage.getDirectory = async () => { throw new DOMException('injected', 'UnknownError'); }");
  const state = await page.runAgain();
  expect(state.run.id === firstId + 1 && state.run.status === 'complete', 'the second run is a run of its own', `id ${state.run.id}`);
  const checks = state.run.checks;
  expect(STORAGE.every((id) => checks[id].result === 'fail' && /UnknownError：injected/u.test(checks[id].detail)), 'every storage check fails with the injected error', STORAGE.map((id) => checks[id].detail).join(' | '));
  expect(['inflate', 'sha256', 'worker', 'reader', 'pdf'].every((id) => checks[id].result === 'pass'), 'the other checks are unaffected');
  const report = await page.report();
  const automatic = report.slice(report.indexOf('[自动检查]'), report.indexOf('[需要操作的检查]'));
  expect((automatic.match(/^FAIL OPFS/gmu) ?? []).length === 5 && !/^PASS OPFS/gmu.test(automatic), 'the report shows the five failures and no storage pass of the first run');
  expect(/未过 5/u.test(tallyOf(report)) && /未做 0/u.test(tallyOf(report)), 'the tally counts the failures', tallyOf(report));
  expect(/通过 1[01] · 未过 0/u.test(report.slice(report.indexOf('[历史运行'), report.indexOf('[启动记录'))), 'the first run is in the history with its own result');
  expect(state.history.length === 1 && state.history[0].id === firstId, 'the history holds the first run', JSON.stringify(state.history.map((run) => run.id)));
  await page.noErrors('second run');
}

async function cutShort(page, www) {
  section('a run cut short');
  // The worker check hangs for as long as the injected script stays.
  const { identifier } = await page.send('Page.addScriptToEvaluateOnNewDocument', { source: 'navigator.serviceWorker.register = () => new Promise(() => {});' });
  try {
    await page.visit(`${www.url}?auto=1&workerLimit=60000`);
    await page.until("document.querySelector('#status').textContent.includes('正在检查：离线外壳')", 'the run reaching the worker check');
  } finally { await page.send('Page.removeScriptToEvaluateOnNewDocument', { identifier }); }
  // The page is closed in the middle of that run and opened again.
  await page.visit(www.url);
  await page.until("document.querySelector('#report').value.includes('未完成')", 'page after the cut');
  const state = await page.state();
  expect(state.run.status === 'interrupted', 'the run that never ended is marked as cut short', state.run.status);
  const pending = AUTO.filter(([id]) => !state.run.checks[id]).map(([, title]) => title);
  expect(pending.join('、') === 'Service Worker 离线外壳、Markdown 与公式渲染、pdf.js 渲染样例、持久化存储申请', 'what it never reached is not measured', pending.join('、'));
  const report = await page.report();
  expect(/未完成（中途被打断，页面被关闭或重新加载）/u.test(report) && /渲染样例：需要重跑/u.test(report), 'the report says so and marks the samples for a rerun');
  expect(/未做 4/u.test(tallyOf(report)), 'the four unmeasured checks are counted', tallyOf(report));
  expect(await page.buttonUsable(), 'the button is usable again');
  // The earlier runs are still exported; a new run starts clean.
  const runs = (await page.report()).match(/^\d{4}\/\d+\/\d+ \d+:\d+:\d+ (?:已完成|未完成)/gmu) ?? [];
  expect(runs.length === 3, 'the interrupted run and the two before it are all exported', runs.join(' | '));
  const again = await page.runAgain();
  judgeRun(again, 'after the cut');
  expect(again.history.length === 3 && again.history.some((run) => run.status === 'interrupted'), 'the cut run moved to the history as it was', JSON.stringify(again.history.map((run) => run.status)));
  expect((await page.report()).includes('渲染样例：由本次运行画在页面'), 'a run on this page puts fresh samples on screen');
  await page.noErrors('cut short');
}

// The network cut in the same browser, then the whole browser closed and started
// again with the server gone.
async function coldStart(www, summary, base, site, fresh, guarded) {
  section('network cut');
  await guarded(() => fresh('cold', '?auto=1'), async ({ page, state }) => {
    judgeRun(state, 'online');
    await page.until('navigator.serviceWorker?.controller !== null', 'service worker takes control');
    await page.offline(true);
    await page.send('Page.reload');
    await page.runOver();
    state = await page.state();
    judgeRun(state, 'network cut', '外壳缓存的清单');
    await page.noErrors('network cut', { offline: true });
    const launch = await page.lastLaunch();
    expect(launch.online === false && launch.controlled === true, 'the launch was offline and controlled', JSON.stringify(launch));
    expect(page.documents.at(-1)?.fromServiceWorker === true, 'the page itself came from the service worker', JSON.stringify(page.documents.at(-1)));
    expect(/NOTE 断网冷启动 — 断网打开且页面受控/u.test(await page.report()), 'an offline reload alone is not a cold start');
    const drawn = await page.samples();
    expect(drawn.formulas >= 2 && drawn.canvases.length === 1, 'formulas and the sample PDF rendered offline', JSON.stringify(drawn));
  });

  section('cold start: browser closed, server stopped, started again offline');
  await www.stop();
  // Nothing is served even if a request got through.
  for (const name of fs.readdirSync(www.root)) fs.rmSync(path.join(www.root, name), { recursive: true, force: true });
  let restarted = null;
  try {
    restarted = await Browser.start(path.join(base, 'profile-cold'));
    const page = await restarted.page();
    await page.offline(true);
    const error = await page.visit(`${www.url}?auto=1`);
    expect(!error, 'the page opens with neither network nor server', error);
    await page.runOver();
    const state = await page.state();
    judgeRun(state, 'cold start', '外壳缓存的清单');
    await page.noErrors('cold start', { offline: true });
    const launch = await page.lastLaunch();
    expect(launch.online === false && launch.controlled === true, 'at this launch the page was already controlled', JSON.stringify(launch));
    expect(page.documents.at(-1)?.fromServiceWorker === true, 'the document was answered by the service worker', JSON.stringify(page.documents.at(-1)));
    expect(state.build?.version === summary.version, 'the build version is known offline', state.build?.version);
    const drawn = await page.samples();
    expect(drawn.formulas >= 2 && drawn.errors === 0 && drawn.canvases.length === 1, 'formulas and the sample PDF rendered after the cold start', JSON.stringify(drawn));
  } finally { await restarted?.quit(); }
  copy(site, www.root);
  await www.start();
}

// In isolated copies of the site: what the page reports when the shell cannot install.
async function injections(base, site, summary, www, swap, fresh, guarded) {
  // Puts the original site back online for the next case.
  const restore = () => swap(site);
  const ended = async (page, state, what, stage, reason, limit) => {
    const worker = state.run.checks.worker;
    expect(worker?.result === 'fail' && worker.stage === stage, `${what}: the worker check fails at "${stage}"`, JSON.stringify(worker));
    expect(reason.test(worker?.detail ?? ''), `${what}: the reason is kept`, worker?.detail);
    const took = stepMs(state, 'worker', 'sha256');
    expect(took <= limit + 2500, `${what}: the check ended inside its limit of ${limit} ms`, `${took} ms`);
    expect(['reader', 'pdf', 'persist'].every((id) => state.run.checks[id]), `${what}: the checks after it still ran`);
    expect(state.run.status === 'complete' && await page.buttonUsable(), `${what}: the run finished and the button works again`);
    const tally = tallyOf(await page.report());
    expect(/未过 [1-7] · 限制 \d · 未执行 \d · 未做 0/u.test(tally), `${what}: the report counts the failure and nothing as unmeasured`, tally);
    expect(page.exceptions.length === 0, `${what}: nothing in the page went unhandled`, page.exceptions.join(' | '));
  };

  section('injected: a shell file is missing (404 while installing)');
  const noWasm = path.join(base, 'no-wasm');
  variant(site, noWasm, { id: summary.version, drop: [WASM] });
  await guarded(async () => { swap(noWasm); return fresh('no-wasm', '?auto=1&workerLimit=4000'); }, async ({ page, state }) => {
    await ended(page, state, 'missing file', 'install', /新版本安装失败.*ka-shell-\w+ 里已有 \d+\/\d+ 项，缺：[^\n]*openjpeg\.wasm/u, 4000);
    // The file comes back: the same page retries and passes.
    fs.copyFileSync(path.join(site, WASM), path.join(www.root, WASM));
    const again = await page.runAgain();
    expect(again.run.checks.worker.result === 'pass', 'after the file is restored, a retry passes', again.run.checks.worker.detail);
    expect(again.history[0].checks.worker.result === 'fail', 'the failed attempt stays in the history');
    judgeRun(again, 'after the repair');
  });

  section('injected: registration fails (the worker script is not JavaScript)');
  const badScript = path.join(base, 'bad-script');
  variant(site, badScript, { id: summary.version, worker: () => 'this is not javascript' });
  await guarded(async () => { swap(badScript); return fresh('bad-script', '?auto=1&workerLimit=4000'); },
    ({ page, state }) => ended(page, state, 'bad script', 'register', /注册失败：/u, 4000));

  section('injected: installation never ends');
  const stuck = path.join(base, 'stuck');
  variant(site, stuck, { id: summary.version, worker: (text) => text.replace('.then(() => self.skipWaiting())', '.then(() => new Promise(() => {}))') });
  await guarded(async () => { swap(stuck); return fresh('stuck', '?auto=1&workerLimit=3000'); },
    ({ page, state }) => ended(page, state, 'never ends', 'install', /新版本安装超过 3 秒没有结束（状态 installing）/u, 3000));

  section('injected: an old version still controls the page and the new one fails');
  const second = path.join(base, 'second');
  const third = path.join(base, 'third');
  const nextPage = (text) => `${text}\n<!-- a later version -->\n`;
  variant(site, second, { id: 'bbbb2222cccc', drop: [WASM], page: nextPage });
  variant(site, third, { id: 'dddd4444eeee', page: nextPage });
  await guarded(() => { restore(); return fresh('update', '?auto=1'); }, async ({ page, state }) => {
    expect(state.run.checks.worker.result === 'pass', 'the first version installs', state.run.checks.worker.detail);
    // Chrome answers register() at once here and runs the update in the background, a second or so later.
    swap(second);
    await page.visit(`${www.url}?auto=1&workerLimit=6000`);
    await page.runOver();
    state = await page.state();
    const worker = state.run.checks.worker;
    expect(worker.result === 'fail' && worker.stage === 'install', 'the failed update is a failure', JSON.stringify(worker));
    expect(/新版本(安装失败（worker 状态 redundant）|没有安装成功)/u.test(worker.detail) && /旧版本仍在控制本页/u.test(worker.detail),
      'and it is not taken for the new version passing', worker.detail);
    expect(stepMs(state, 'worker', 'sha256') <= 6000 + 2500, 'the failed update is reported inside the limit', `${stepMs(state, 'worker', 'sha256')} ms`);
    expect(state.build?.version === 'bbbb2222cccc', 'the page saw the published version', state.build?.version);
    // The same step with all its files: it passes, as the version it is. Chrome
    // may hold register() until such an update is installed, so the budget is wider.
    swap(third);
    await page.visit(`${www.url}?auto=1&workerLimit=20000`);
    await page.runOver();
    state = await page.state();
    expect(state.run.checks.worker.result === 'pass' && /离线外壳版本 dddd4444eeee，与服务器一致/u.test(state.run.checks.worker.detail), 'a sound update passes under its own version', state.run.checks.worker.detail);
    expect(/新版本已安装并激活/u.test(state.run.checks.worker.detail), 'the update itself is on record', state.run.checks.worker.detail);
    expect(await page.evaluate('navigator.serviceWorker.controller !== null'), 'the new version controls the page');
    await page.noErrors('update');
  });
  restore();
}

async function published(base, summary) {
  section('published site');
  const browser = await Browser.start(path.join(base, 'profile-live'), { proxy: process.env.KA_PROXY });
  try {
    const page = await browser.page();
    const error = await page.visit(`${LIVE}?auto=1`);
    expect(!error, 'the published probe page opens', error);
    await page.runOver();
    let state = await page.state();
    judgeRun(state, 'published');
    await page.noErrors('published');
    expect(state.build?.version === summary.version, 'the published build is this one', `${state.build?.version} != ${summary.version}`);
    await page.until('navigator.serviceWorker?.controller !== null', 'service worker takes control');
    await page.offline(true);
    await page.send('Page.reload');
    await page.runOver();
    judgeRun(await page.state(), 'published, network cut', '外壳缓存的清单');
    expect(page.documents.at(-1)?.fromServiceWorker === true, 'offline, the published page comes from its service worker');
  } finally { await browser.quit(); }
}

main();
