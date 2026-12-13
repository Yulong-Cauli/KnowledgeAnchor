import { parseFrontmatter, splitBody } from './claim-format.mjs';
import { claimSearchText, headingText, searchCorpus } from './knowledge-search.mjs';
import { bindImageZoom, createReader, resolveLink, slugify } from './reader.mjs';
import { setupImageGestures } from './image-gestures.mjs';

const content = document.querySelector('#content');
const searchPanel = document.querySelector('#search-panel');
const query = document.querySelector('#query');
const category = document.querySelector('#category');
const notice = document.querySelector('#notice');
const importButton = document.querySelector('#import-button');
const tabs = [...document.querySelectorAll('[data-tab]')];
const collator = new Intl.Collator('zh-CN', { numeric: true });
const state = {
  snapshot: null,
  paths: new Set(),
  rows: [],
  loading: true,
  tab: 'note',
  search: null,
  searchTimer: null,
  homeOffset: 0,
  renderVersion: 0,
};
const escape = (value) => String(value ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;')
  .replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;');
const basename = (value) => value.split('/').at(-1);
const imageFile = /\.(png|jpe?g|gif|svg|webp|avif|bmp)$/iu;
const isPdf = (path) => /\.pdf$/iu.test(path);
const routeHref = (kind, value) => '#/' + kind + '/' + encodeURIComponent(value);
const api = (endpoint, path, id) => '/api/' + endpoint + '?path=' + encodeURIComponent(path)
  + '&id=' + encodeURIComponent(id);
const native = (action, key, value) => {
  location.href = '/action/' + action + (key ? '?' + new URLSearchParams({ [key]: value }) : '');
};

function route() {
  const match = location.hash.match(/^#\/(note|claim|file)\/(.+)$/u);
  if (!match) return null;
  try {
    const value = decodeURIComponent(match[2]);
    if (match[1] === 'claim') return { kind: 'claim', path: 'claims/' + value + '.md', anchor: '' };
    const separator = value.indexOf('#');
    return { kind: match[1], path: separator < 0 ? value : value.slice(0, separator),
      anchor: separator < 0 ? '' : value.slice(separator + 1) };
  } catch {
    return null;
  }
}

function notify(message, error = false) {
  notice.hidden = !message;
  notice.classList.toggle('error', error);
  notice.textContent = message;
}

function resolveTarget(value, source, use) {
  let target;
  try { target = resolveLink(value, source); } catch { return null; }
  if (!target) return null;
  if (target.external) return use === 'image' ? null : target;
  if (use === 'image') {
    if (!state.paths.has(target.path) || !imageFile.test(target.path)) return null;
    return { ...target, href: api('resource', target.path, state.snapshot.id) };
  }
  if (target.kind === 'resource') {
    return { ...target, href: routeHref('file', target.path + (target.anchor ? '#' + target.anchor : '')) };
  }
  return target;
}

const reader = createReader(window.markdownit, window.katex, { resolve: resolveTarget });

function entryKind(path) {
  if (/^claims\/claim-[a-z0-9-]+\.md$/u.test(path)) return 'claim';
  if (path.startsWith('library/') && !path.startsWith('library/assets/') && path.endsWith('.md')) return 'note';
  return null;
}

async function readText(path, snapshot, signal) {
  const response = await fetch(api('text', path, snapshot.id), { signal });
  if (!response.ok) throw new Error(await response.text());
  return { text: await response.text(), truncated: response.headers.get('X-KA-Truncated') === '1' };
}

function readClaim(text, path) {
  const data = parseFrontmatter(text);
  if (!data || data.id !== basename(path).slice(0, -3) || typeof data.title !== 'string'
      || !['asserted', 'verified', 'refuted', 'stale'].includes(data.status)
      || !['adopt', 'trial', 'watch', 'avoid'].includes(data.stance)
      || (data.evidence != null && (!Array.isArray(data.evidence) || data.evidence.some((item) => !item)))
      || (data.related != null && !Array.isArray(data.related))
      || (data.tags != null && !Array.isArray(data.tags))) throw new Error('Claim 元数据无法读取');
  return { data, body: splitBody(text), rel: path };
}

async function describe(path, snapshot) {
  const kind = entryKind(path);
  const title = basename(path).slice(0, -3);
  const row = { kind, path, title };
  if (kind === 'note') row.category = path.split('/').slice(1, -1).join('/') || '目录';
  try {
    const { text } = await readText(path, snapshot);
    if (kind === 'note') {
      row.title = headingText(text.match(/^#\s+(.+)$/mu)?.[1] ?? title);
    } else {
      const { data } = readClaim(text, path);
      Object.assign(row, { id: data.id, title: data.title, status: data.status, stance: data.stance,
        sources: [data.note, ...(data.evidence ?? []).map((item) => item.source)] });
    }
  } catch {
    if (kind === 'claim') row.id = title;
  }
  return row;
}

async function loadSnapshot() {
  state.search?.abort();
  clearTimeout(state.searchTimer);
  state.loading = true;
  render();
  const response = await fetch('/api/snapshot');
  if (!response.ok) throw new Error('无法读取本地知识包');
  const snapshot = await response.json();
  state.snapshot = snapshot;
  state.paths = new Set(snapshot?.paths ?? []);
  state.rows = [];
  if (snapshot) {
    const paths = snapshot.paths.filter(entryKind).sort(collator.compare);
    for (let start = 0; start < paths.length; start += 6) {
      const chunk = paths.slice(start, start + 6);
      const rows = await Promise.all(chunk.map((path) => describe(path, snapshot)));
      state.rows.push(...rows);
    }
  }
  state.loading = false;
  const categories = [...new Set(state.rows.filter((row) => row.category).map((row) => row.category))];
  category.replaceChildren(new Option('全部分类', ''), ...categories.map((name) => new Option(name, name)));
  await render();
}

function rowHref(row) {
  return row.kind === 'note'
    ? routeHref('note', row.path + (row.anchor ? '#' + row.anchor : ''))
    : routeHref('claim', row.id);
}

function badges(row) {
  return row.status ? '<span class="badges"><span class="badge">' + escape(row.status)
    + '</span><span class="badge secondary">' + escape(row.stance) + '</span></span>' : '';
}

function list(rows) {
  return '<ul class="entry-list">' + rows.map((row) => '<li><a class="entry-link" href="' + escape(rowHref(row)) + '">'
    + '<span class="entry-title">' + escape(row.title) + '</span>'
    + '<span class="entry-detail">' + escape(row.kind === 'note' ? row.category : row.id) + '</span>'
    + badges(row) + (row.snippet ? '<span class="entry-snippet">' + escape(row.snippet) + '</span>' : '')
    + '</a></li>').join('') + '</ul>';
}

function snapshotSummary() {
  const date = new Date(state.snapshot.importedAt);
  const timestamp = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'short' }).format(date);
  return '<p class="snapshot-line muted">' + escape(state.snapshot.name) + ' · 导入于 ' + escape(timestamp) + '</p>';
}

async function searchLongDocument(row, value, snapshot, signal, prefix) {
  const terms = [...new Set(value.toLowerCase().split(/\s+/u).filter(Boolean))];
  const claim = row.kind === 'claim' ? readClaim(prefix, row.path) : null;
  const metadata = (claim ? claimSearchText({ ...claim, body: '' }) : row.title + '\n' + row.path).toLowerCase();
  const outstanding = new Set(terms.filter((term) => !metadata.includes(term)));
  if (!outstanding.size) return row;
  const overlap = Math.max(...terms.map((term) => term.length)) - 1;
  const url = api('text', row.path, snapshot.id) + '&stream=1';
  const response = await fetch(url, { signal });
  if (!response.ok) throw new Error(await response.text());

  // For claims, exclude the YAML frontmatter from full-text matching.
  const bodyStart = claim ? prefix.match(/^\s*---[^\S\r\n]*\r?\n[\s\S]*?^---[^\S\r\n]*(?:\r?\n|$)/mu)?.[0].length : 0;
  let skip = bodyStart ?? 0;
  const stream = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let carry = '';
  let snippet = '';
  try {
    while (!signal.aborted) {
      const { value: data, done } = await stream.read();
      if (done) break;
      if (skip >= data.length) {
        skip -= data.length;
        continue;
      }
      const fragment = carry + data.slice(skip);
      skip = 0;
      const text = fragment.toLowerCase();
      for (const term of outstanding) {
        const hit = text.indexOf(term);
        if (hit < 0) continue;
        if (!snippet) snippet = fragment.slice(Math.max(0, hit - 65), hit + 165).replace(/\s+/gu, ' ');
        outstanding.delete(term);
      }
      if (!outstanding.size) return { ...row, snippet };
      carry = overlap > 0 ? fragment.slice(-overlap) : '';
    }
    return null;
  } finally {
    await stream.cancel().catch(() => {});
  }
}

async function search(value, snapshot, signal) {
  const matches = [];
  for (let start = 0; start < state.rows.length; start += 4) {
    if (signal.aborted) return [];
    const rows = await Promise.all(state.rows.slice(start, start + 4).map(async (row) => {
      try {
        const { text, truncated } = await readText(row.path, snapshot, signal);
        if (truncated) return await searchLongDocument(row, value, snapshot, signal, text);
        const found = row.kind === 'note'
          ? searchCorpus([{ ...row, content: text }], [], value).notes[0]
          : searchCorpus([], [readClaim(text, row.path)], value).claims[0];
        return found ? { ...row, ...found } : null;
      } catch {
        return null;
      }
    }));
    matches.push(...rows.filter(Boolean));
  }
  return matches;
}

async function renderHome(version) {
  searchPanel.hidden = !state.snapshot || state.loading;
  if (state.loading) {
    content.innerHTML = '<p class="muted">正在读取本地资料…</p>';
    return;
  }
  if (!state.snapshot) {
    content.innerHTML = '<section class="empty"><h1>导入本地资料</h1>'
      + '<p>在电脑版 KnowledgeAnchor 导出 .ka 分享包，再从手机文件中选取。</p>'
      + '<button type="button" class="primary" data-pick>选择 .ka 文件</button></section>';
    return;
  }
  const term = query.value.trim();
  tabs.forEach((tab) => { tab.setAttribute('aria-pressed', String(tab.dataset.tab === state.tab)); });
  category.hidden = state.tab !== 'note' || Boolean(term);
  if (!term) {
    const rows = state.rows.filter((row) => row.kind === state.tab
      && (row.kind !== 'note' || !category.value || row.category === category.value));
    const title = state.tab === 'note' ? '笔记' : 'Claim';
    content.innerHTML = '<h1>' + title + ' <small class="muted">' + rows.length + '</small></h1>' + snapshotSummary()
      + (rows.length ? list(rows) : '<p class="muted">当前知识包中没有' + title + '。</p>');
  } else {
    content.innerHTML = '<p class="muted">正在搜索本地资料…</p>';
    const controller = new AbortController();
    state.search = controller;
    const matches = await search(term, state.snapshot, controller.signal);
    if (version !== state.renderVersion || controller.signal.aborted) return;
    const notes = matches.filter((row) => row.kind === 'note');
    const claims = matches.filter((row) => row.kind === 'claim');
    content.innerHTML = '<h1>搜索结果 <small class="muted">' + matches.length + '</small></h1>'
      + (notes.length ? '<h2>笔记</h2>' + list(notes) : '')
      + (claims.length ? '<h2>Claim</h2>' + list(claims) : '')
      + (!matches.length ? '<p class="muted">没有找到同时匹配这些关键词的资料。</p>' : '');
  }
  window.scrollTo(0, state.homeOffset);
}

function sourceLink(source, path) {
  if (typeof source !== 'string' || !source.trim()) return '';
  const target = resolveTarget(source, path, 'link');
  if (!target) return '<span class="muted">' + escape(source) + '</span>';
  return '<a href="' + escape(target.href) + '">' + escape(source) + '</a>'
    + (target.path && !state.paths.has(target.path) ? ' <span class="muted">未随包</span>' : '');
}

function markdown(text, path, withToc = false) {
  const { html, headings } = reader.render(text, path);
  const toc = withToc && headings.length > 1
    ? '<details><summary>章节目录</summary><ol class="toc">'
      + headings.map((entry) => '<li><a href="#contents" data-anchor="' + escape(entry.id) + '">'
        + escape(entry.text) + '</a></li>').join('') + '</ol></details>'
    : '';
  return toc + '<div class="md">' + html + '</div>';
}

function claimPage(text, path) {
  const { data, body } = readClaim(text, path);
  const signature = data.signoff?.by || data.signoff?.at
    ? '<dt>原签署</dt><dd>' + escape(data.signoff.by) + ' · ' + escape(data.signoff.at) + '</dd>' : '';
  const source = data.note ? '<dt>来源笔记</dt><dd>' + sourceLink(data.note, path) + '</dd>' : '';
  const paper = data.paper ? '<dt>论文明细</dt><dd>' + sourceLink(data.paper, path) + '</dd>' : '';
  const evidence = (data.evidence ?? []).map((item) => '<div class="evidence"><p>'
    + sourceLink(item.source, path) + '</p><p class="muted">' + escape([item.locator, item.relation].filter(Boolean).join(' · '))
    + '</p><blockquote>' + escape(item.quote) + '</blockquote></div>').join('');
  const related = (data.related ?? []).map((id) => '<li>'
    + sourceLink('claims/' + id + '.md', path) + '</li>').join('');
  return '<h1>' + escape(data.title) + '</h1>' + badges(data)
    + '<dl class="claim-fields"><dt>Claim ID</dt><dd>' + escape(data.id) + '</dd>'
    + '<dt>适用范围</dt><dd>' + escape(data.scope) + '</dd>' + source + paper + signature + '</dl>'
    + (evidence ? '<h2>证据</h2>' + evidence : '')
    + (related ? '<h2>关联 Claim</h2><ul>' + related + '</ul>' : '') + markdown(body, path);
}

function noteClaims(path) {
  const related = state.rows.filter((row) => row.kind === 'claim' && row.sources?.some((source) => (
    typeof source === 'string' && resolveTarget(source, row.path, 'link')?.path === path
  )));
  return related.length ? '<h2>引用此笔记的 Claim</h2>' + list(related) : '';
}

function filePage(path, text, snapshot) {
  const title = '<h1>' + escape(basename(path)) + '</h1>';
  if (isPdf(path)) return title + '<button type="button" class="primary" data-pdf="' + escape(path) + '">打开 PDF</button>';
  if (imageFile.test(path)) {
    return title + '<img class="attachment-image reader-image" tabindex="0" alt="' + escape(basename(path))
      + '" src="' + escape(api('resource', path, snapshot.id)) + '">';
  }
  return path.endsWith('.md') ? markdown(text, path, true)
    : title + '<pre class="attachment-text">' + escape(text) + '</pre>';
}

async function renderDetail(target, version) {
  searchPanel.hidden = true;
  const snapshot = state.snapshot;
  const { path, kind, anchor } = target;
  content.innerHTML = '<p class="muted">正在打开资料…</p>';
  if (!snapshot || !state.paths.has(path)) {
    content.innerHTML = '<section class="reader"><button class="back" type="button" data-back>‹ 返回</button>'
      + '<h1>资料未随包</h1><p class="crumb">' + escape(path) + '</p></section>';
    return;
  }
  try {
    const binary = kind === 'file' && (imageFile.test(path) || isPdf(path));
    const { text, truncated } = binary ? { text: '', truncated: false } : await readText(path, snapshot);
    if (version !== state.renderVersion) return;
    const body = kind === 'claim' ? claimPage(text, path) : kind === 'note'
      ? markdown(text, path, true) + noteClaims(path)
      : filePage(path, text, snapshot);
    content.innerHTML = '<section class="reader"><button class="back" type="button" data-back>‹ 返回</button>'
      + '<p class="crumb">' + escape(path) + '</p>'
      + (truncated ? '<p class="muted">此附件较大，显示前 8 MiB。</p>' : '')
      + '<article class="reader-card">' + body + '</article></section>';
    bindImageZoom(content, setupImageGestures);
    window.scrollTo(0, 0);
    if (anchor) scrollToAnchor(anchor);
  } catch (error) {
    if (version !== state.renderVersion) return;
    content.innerHTML = '<section class="reader"><button class="back" type="button" data-back>‹ 返回</button>'
      + '<h1>无法读取资料</h1><p class="muted">' + escape(error.message) + '</p></section>';
  }
}

function scrollToAnchor(anchor) {
  const heading = document.getElementById(anchor) ?? document.getElementById(slugify(anchor));
  heading?.scrollIntoView({ block: 'start' });
}

async function render() {
  const version = ++state.renderVersion;
  state.search?.abort();
  const target = route();
  if (target && !state.loading) await renderDetail(target, version);
  else await renderHome(version);
}

window.packageImportStarted = () => {
  importButton.disabled = true;
  const pick = content.querySelector('[data-pick]');
  if (pick) pick.disabled = true;
  notify('正在校验并导入知识包…');
};
window.packageImportFinished = async (error) => {
  importButton.disabled = false;
  const pick = content.querySelector('[data-pick]');
  if (pick) pick.disabled = false;
  if (error) {
    notify(error, true);
    return;
  }
  query.value = '';
  state.homeOffset = 0;
  state.tab = 'note';
  history.replaceState(null, '', '#/');
  try {
    await loadSnapshot();
    notify('知识包已导入');
  } catch (failure) {
    notify(failure.message, true);
  }
};

importButton.addEventListener('click', () => native('pick'));
category.addEventListener('change', () => { state.homeOffset = 0; render(); });
tabs.forEach((tab) => tab.addEventListener('click', () => {
  state.tab = tab.dataset.tab;
  state.homeOffset = 0;
  query.value = '';
  render();
}));
query.addEventListener('input', () => {
  state.search?.abort();
  clearTimeout(state.searchTimer);
  state.homeOffset = 0;
  state.searchTimer = setTimeout(render, 180);
});
query.addEventListener('keydown', (event) => {
  if (event.key === 'Enter') query.blur();
});
content.addEventListener('click', (event) => {
  const target = event.target.closest('a, button');
  if (!target) return;
  if (target.matches('[data-pick]')) return native('pick');
  if (target.matches('[data-back]')) {
    if (history.state?.kaDetail) history.back();
    else location.hash = '#/';
    return;
  }
  if (target.dataset.pdf) return native('pdf', 'path', target.dataset.pdf);
  if (target.dataset.anchor) {
    event.preventDefault();
    scrollToAnchor(target.dataset.anchor);
    return;
  }
  const href = target.getAttribute('href');
  if (!href) return;
  if (/^https?:\/\//iu.test(href)) {
    event.preventDefault();
    native('link', 'url', href);
  } else if (href.startsWith('#/')) {
    event.preventDefault();
    if (!route()) state.homeOffset = window.scrollY;
    if (href !== location.hash) history.pushState({ kaDetail: true }, '', href);
    render();
  }
});
window.addEventListener('popstate', render);
history.scrollRestoration = 'manual';
loadSnapshot().catch((error) => {
  state.loading = false;
  notify(error.message, true);
  render();
});
