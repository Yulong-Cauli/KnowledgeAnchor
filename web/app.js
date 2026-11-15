// KnowledgeAnchor Web UI (docs/local/archive/ka-web-ui-design.md §4).
// Vanilla JS, hash routing, no build step. The frontend only talks to the API;
// it never touches files (§9).
'use strict';
import { reviewBucket } from './review.mjs';
import { createReader, resolveLink, bindImageZoom } from './reader.mjs';
const reader = createReader(window.markdownit, window.katex);

const $ = (sel, root = document) => root.querySelector(sel);

function esc(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

async function api(path, options) {
  const res = await fetch(path, options);
  let body = null;
  try { body = await res.json(); } catch { /* non-JSON error body */ }
  if (!res.ok) {
    const message = body?.error === 'validation failed, nothing written' ? '校验未通过，未写入。请按下方字段提示修改。' : body?.error;
    const error = new Error(message ?? `HTTP ${res.status}`);
    error.status = res.status;
    error.details = body?.details;
    throw error;
  }
  return body;
}

let toastTimer = null;
function toast(message) {
  const el = $('#toast');
  el.textContent = message;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, 2500);
}

function renderMarkdown(src, source = '') { return reader.render(src, source).html; }

function sourceLink(source) {
  const target = resolveLink(source);
  return target ? `<a class="source-link" href="${esc(target.href)}"${target.external || target.kind === 'resource' ? ' target="_blank" rel="noopener noreferrer"' : ''}>${esc(source)}</a>` : `<span class="locator">${esc(source)}</span>`;
}

function goBack() {
  if (history.length > 1 && visitedNavigation) history.back();
  else location.hash = '#/materials';
}

let materialRequest = 0;
function highlight(text) {
  const terms = state.q.trim().split(/\s+/u).filter(Boolean).map((t) => t.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&'));
  if (!terms.length) return esc(text);
  const re = new RegExp('(' + terms.join('|') + ')', 'giu');
  return String(text ?? '').split(re).map((part, i) => i % 2 ? `<mark>${esc(part)}</mark>` : esc(part)).join('');
}

async function renderMaterials() {
  const ticket = ++materialRequest;
  const q = state.q;
  $('#main').innerHTML = '<div class="empty-state">正在读取资料…</div>';
  try {
    const result = await api('/api/search?q=' + encodeURIComponent(q));
    if (ticket !== materialRequest || !(location.hash === '#/materials' || !location.hash)) return;
    const notes = result.notes.filter((n) => !state.materialCategory || n.category === state.materialCategory);
    const claims = result.claims.filter((c) => state.statuses.has(c.status) && (!state.activeTag || c.tags.includes(state.activeTag)));
    $('#main').innerHTML = `
      <div class="view-head"><h1>${q.trim() ? '全库搜索' : '资料'}</h1><span class="sub">来源笔记 L1 · Claim 保留状态与立场</span></div>
      <p class="field-hint">${esc(result.rule)} 默认排除 assets 中的论文转换全文；目录文件单独标注。刷新或重新查询会重新读取文件。</p>
      <div class="material-filters">
        <label>笔记分类 <select id="material-category"><option value="">全部分类</option>${result.categories.map((c) => `<option value="${esc(c)}"${c === state.materialCategory ? ' selected' : ''}>${esc(c)}</option>`).join('')}</select></label>
        <label>结果类型 <select id="result-type">${[['all', '全部'], ['notes', '来源笔记'], ['claims', 'Claim']].map(([v, l]) => `<option value="${v}"${state.resultType === v ? ' selected' : ''}>${l}</option>`).join('')}</select></label>
      </div>
      ${state.resultType !== 'claims' ? `<h2 class="section-title">来源笔记 L1 · 筛选后 ${notes.length} / 匹配 ${result.notes.length}</h2>
      <div class="material-list">${notes.length ? notes.map((n) => `<a class="material-card" href="#/note/${encodeURIComponent(n.path + (n.anchor ? '#' + n.anchor : ''))}">
        <span class="badge badge-stance">${n.kind === 'directory' ? '目录入口' : '来源笔记 L1'}</span>
        <h3>${highlight(n.title)}</h3><div class="locator">${esc(n.path)}</div><p class="search-snippet">${highlight(n.snippet)}</p></a>`).join('') : '<div class="empty-state">没有匹配的来源笔记。</div>'}</div>` : ''}
      ${(q.trim() || state.resultType === 'claims') && state.resultType !== 'notes' ? `<h2 class="section-title">Claim · 筛选后 ${claims.length} / 匹配 ${result.claims.length}</h2>
      <div class="material-list">${claims.length ? claims.map((c) => `<a class="material-card" href="#/claim/${encodeURIComponent(c.id)}">
        <div class="chip-row">${badgeHtml(c.status)} ${stanceBadgeHtml(c.stance)}</div><h3>${highlight(c.title)}</h3>
        <div class="locator">${esc(c.path)}${c.note ? ' · ' + esc(c.note) : ''}</div><p class="search-snippet">${highlight(c.snippet)}</p></a>`).join('') : '<div class="empty-state">没有匹配的 claim。</div>'}</div>` : ''}`;
    $('#material-category').onchange = (e) => { state.materialCategory = e.target.value; renderMaterials(); };
    $('#result-type').onchange = (e) => { state.resultType = e.target.value; renderMaterials(); };
    restoreScroll();
  } catch (error) {
    if (ticket === materialRequest && (location.hash === '#/materials' || !location.hash)) $('#main').innerHTML = `<div class="empty-state">资料读取失败：${esc(error.message)}</div>`;
  }
}

async function renderNote(source) {
  const route = location.hash;
  $('#sidebar').classList.add('hidden');
  $('#main').innerHTML = '<div class="empty-state">正在读取笔记…</div>';
  try {
    const note = await api('/api/note?path=' + encodeURIComponent(source));
    if (location.hash !== route) return;
    const rendered = reader.render(note.content, note.path);
    $('#main').innerHTML = `
      <button class="back-link btn btn-quiet" type="button" data-go-back>← 返回上一页</button>
      <div class="reader-layout"><article class="detail-col reader-article">
        <div class="chip-row"><span class="badge badge-stance">来源笔记 L1 · 只读</span></div>
        <div class="reader-source"><span class="locator">${esc(note.path)}</span>
          <a class="btn btn-sm" href="/api/resource?path=${encodeURIComponent(note.path)}" target="_blank" rel="noopener">查看源文件</a></div>
        <details class="note-toc"><summary>章节目录</summary>${rendered.headings.map((h) => `<a style="padding-left:${Math.max(0, h.level - 1) * 10}px" href="#/note/${encodeURIComponent(note.path + '#' + h.id)}">${esc(h.text)}</a>`).join('')}</details>
        <div class="md" id="note-content">${rendered.html}</div></article>
        <aside class="detail-col related-notes"><h2>引用此笔记的 Claim</h2><p class="field-hint">只按明确的主要来源或证据引用关联。</p>
          ${note.related.length ? note.related.map((c) => `<a class="related-card" href="#/claim/${encodeURIComponent(c.id)}">
            <div class="chip-row">${badgeHtml(c.status)} ${stanceBadgeHtml(c.stance)}</div><h3>${esc(c.title)}</h3>
            <p class="field-hint">${[c.primary ? '主要来源' : '', c.evidence ? '证据引用' : ''].filter(Boolean).join(' · ')}</p>
            <p class="scope-preview">限定条件：${esc(c.scope)}</p><span class="locator">${esc(c.id)}</span></a>`).join('') : '<p class="field-hint">暂无明确引用此笔记的 claim。</p>'}
        </aside></div>`;
    $('[data-go-back]').onclick = goBack;
    bindImageZoom($('#main'));
    if (pendingScroll !== null) restoreScroll();
    else scrollToAnchor($('#note-content'), note.anchor);
  } catch (error) {
    if (location.hash === route) $('#main').innerHTML = `<div class="empty-state">笔记读取失败：${esc(error.message)}</div><a href="#/materials">返回资料</a>`;
  }
}

// ----------------------------------------------------------------- theme --

function applyTheme(theme) {
  document.documentElement.dataset.theme = theme;
  localStorage.setItem('ka-theme', theme);
  $('#theme-toggle').textContent = theme === 'dark' ? '☀' : '☾';
  const meta = $('#theme-color-meta');
  if (meta) meta.setAttribute('content', theme === 'dark' ? '#171717' : '#F7F7F8');
}

// ----------------------------------------------------------------- state --

const state = {
  meta: null,
  claims: [],
  loaded: false,
  readonly: false,
  q: '',
  queueView: 'today',
  materialCategory: '',
  resultType: 'all',
  dirty: false,
  statuses: new Set(['asserted', 'verified', 'refuted', 'stale']),
  activeTag: null,
  expandedId: null,
  detailCache: new Map(),
  sortBy: localStorage.getItem('ka-sort-claims') ?? 'id',
  queueSortBy: localStorage.getItem('ka-sort-queue') ?? 'due',
  tagQuery: '',
  tagShowAll: false,
  tagSort: 'count',
};

const STANCE_LABELS = { adopt: 'adopt · 采用', trial: 'trial · 试验', watch: 'watch · 关注', avoid: 'avoid · 避免' };

const STATUS_ORDER = { asserted: 0, verified: 1, refuted: 2, stale: 3 };

// Shared sorters. `due` puts missing review_due last (queue semantics, §4.2).
const SORTERS = {
  due: (a, b) => {
    const dueA = a.review_due ?? '9999-99-99';
    const dueB = b.review_due ?? '9999-99-99';
    return dueA.localeCompare(dueB) || a.id.localeCompare(b.id);
  },
  id: (a, b) => a.id.localeCompare(b.id),
  title: (a, b) => a.title.localeCompare(b.title, 'zh-Hans-CN') || a.id.localeCompare(b.id),
  status: (a, b) => (STATUS_ORDER[a.status] ?? 9) - (STATUS_ORDER[b.status] ?? 9) || a.id.localeCompare(b.id),
};

const SORT_LABELS = {
  due: '按到期日',
  id: '按 id',
  title: '按标题',
  status: '按状态',
};

function sortRows(rows, key) {
  return [...rows].sort(SORTERS[key] ?? SORTERS.id);
}

function statusLabel(status) {
  return { verified: 'verified · 用户已签署', refuted: 'refuted · 已推翻', stale: 'stale · 待用户处理' }[status] ?? status;
}

function dueLabel(due, today) {
  if (!due) return '';
  if (due < today) return `已于 ${due} 到期`;
  if (due === today) return '今天到期';
  return `到期 ${due}`;
}

function badgeHtml(status) {
  return `<span class="badge badge-status-${esc(status)}" title="status">${esc(statusLabel(status))}</span>`;
}

function stanceBadgeHtml(stance) {
  return `<span class="badge badge-stance" title="当前立场">${esc(STANCE_LABELS[stance] ?? stance)}</span>`;
}

function tagsHtml(tags, clickable, max = Infinity) {
  if (!tags?.length) return '';
  const shown = tags.slice(0, max);
  const chips = shown.map((tag) => (clickable
    ? `<button type="button" class="tag-chip tag-btn" data-tag="${esc(tag)}">${esc(tag)}</button>`
    : `<span class="tag-chip">${esc(tag)}</span>`));
  if (tags.length > shown.length) {
    chips.push(`<span class="tag-chip tag-overflow">+${tags.length - shown.length}</span>`);
  }
  return chips.join('');
}

// Scheduling is separate from the CLI's historical full attention list.
function queueRows() {
  return sortRows(state.claims
    .filter((row) => state.queueView === 'asserted' ? row.status === 'asserted' : reviewBucket(row, state.meta.today) === state.queueView)
    .filter((row) => state.statuses.has(row.status))
    .filter((row) => !state.activeTag || (row.tags ?? []).includes(state.activeTag))
    .filter(matchesQuery), state.queueSortBy);
}

function allRows() {
  return sortRows(state.claims
    .filter((row) => state.statuses.has(row.status))
    .filter((row) => !state.activeTag || (row.tags ?? []).includes(state.activeTag))
    .filter((row) => matchesQuery(row)), state.sortBy);
}

function sortSelectHtml(current, keyPrefix) {
  const options = ['due', 'id', 'title', 'status'];
  return `<label class="sort-control">排序
    <select id="${keyPrefix}-sort" data-sort-prefix="${keyPrefix}">
      ${options.map((key) => `<option value="${key}" ${current === key ? 'selected' : ''}>${SORT_LABELS[key]}</option>`).join('')}
    </select></label>`;
}

function bindSortSelect(prefix, onChange) {
  const select = $(`#${prefix}-sort`);
  if (!select) return;
  select.addEventListener('change', () => {
    if (prefix === 'queue') {
      state.queueSortBy = select.value;
      localStorage.setItem('ka-sort-queue', select.value);
    } else {
      state.sortBy = select.value;
      localStorage.setItem('ka-sort-claims', select.value);
    }
    onChange();
  });
}

function matchesQuery(row) {
  const terms = state.q.trim().toLowerCase().split(/\s+/u).filter(Boolean);
  const text = (row.search_text ?? [row.id, row.title, row.scope, ...(row.tags ?? [])].join('\n')).toLowerCase();
  return terms.every((term) => text.includes(term));
}

// -------------------------------------------------------------- data load --

async function loadData() {
  const [meta, claimsBody] = await Promise.all([api('/api/meta'), api('/api/claims')]);
  state.meta = meta;
  state.readonly = Boolean(meta.readonly);
  state.claims = claimsBody.claims;
  state.loaded = true;
  state.detailCache.clear();
  $('#new-link').hidden = state.readonly;
}

async function refresh() {
  await loadData();
  render();
}

// ------------------------------------------------------------- mobile UI --

// ≤720px: the sidebar becomes an off-canvas filter drawer and search collapses
// behind a topbar button (web/styles.css). Desktop keeps the original layout.
const MOBILE_QUERY = window.matchMedia('(max-width: 720px)');

function isMobile() {
  return MOBILE_QUERY.matches;
}

function openDrawer() {
  if (!isMobile()) return;
  $('#sidebar').classList.add('open');
  $('#drawer-overlay').hidden = false;
  document.body.classList.add('drawer-open');
}

function closeDrawer() {
  $('#sidebar').classList.remove('open');
  $('#drawer-overlay').hidden = true;
  document.body.classList.remove('drawer-open');
}

function toggleDrawer() {
  if ($('#sidebar').classList.contains('open')) closeDrawer();
  else openDrawer();
}

function setSearchOpen(open) {
  $('.topbar').classList.toggle('search-open', open);
  document.body.classList.toggle('search-open', open);
  $('#search-toggle').setAttribute('aria-expanded', String(open));
  if (open) $('#search').focus();
}

// --------------------------------------------------------------- sidebar --

// Tag panel: 382 distinct tags over ~180 cards — search + sort + collapse
// keep the list navigable (docs/local/archive/TODO.md #1).
const TAG_VISIBLE_DEFAULT = 30;

function visibleTagRows() {
  const q = state.tagQuery.trim().toLowerCase();
  let rows = state.meta.tags;
  if (q) rows = rows.filter(({ tag }) => tag.toLowerCase().includes(q));
  if (state.tagSort === 'name') {
    rows = [...rows].sort((a, b) => a.tag.localeCompare(b.tag, 'zh-Hans-CN'));
  } else {
    rows = [...rows].sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag, 'zh-Hans-CN'));
  }
  return rows;
}

function renderSidebar() {
  const sidebar = $('#sidebar');
  const counts = state.meta.counts;
  const statuses = ['asserted', 'verified', 'refuted', 'stale'];
  const all = visibleTagRows();
  const total = state.meta.tags.length;
  const limit = state.tagShowAll || state.tagQuery.trim() ? all.length : TAG_VISIBLE_DEFAULT;
  const shown = all.slice(0, limit);
  const tagRows = shown
    .map(({ tag, count }) => `
      <button type="button" class="tag-item ${state.activeTag === tag ? 'active' : ''}" data-tag="${esc(tag)}">
        <span>${esc(tag)}</span><span class="n">${count}</span>
      </button>`)
    .join('');
  const overflow = all.length - shown.length;
  const tagFooter = all.length === 0
    ? `<span class="field-hint">${state.tagQuery ? '没有匹配的 tag' : '暂无 tag'}</span>`
    : `${overflow > 0
      ? `<button type="button" class="tag-more" id="tag-more">显示全部 ${all.length} 个（还有 ${overflow} 个）</button>`
      : (all.length > TAG_VISIBLE_DEFAULT && !state.tagQuery
        ? '<button type="button" class="tag-more" id="tag-more">收起</button>' : '')}`;
  sidebar.classList.remove('hidden');
  sidebar.innerHTML = `
    <div class="panel">
      <p class="side-title">全库今日待办</p>
      <div class="queue-count">${state.meta.queue}<span class="unit">张</span></div>
      <p class="field-hint">待用户处理 ${state.meta.reviews.manual} 张 · 全库 ${state.meta.total} 张</p>
      ${state.readonly ? '<p class="field-hint readonly-hint">只读模式 · 可浏览，不可编辑</p>' : ''}
    </div>
    <div class="panel">
      <p class="side-title">状态</p>
      ${statuses.map((status) => `
        <label class="check-row">
          <input type="checkbox" data-status="${status}" ${state.statuses.has(status) ? 'checked' : ''}>
          <span>${statusLabel(status)}</span>
          <span class="n">${counts[status] ?? 0}</span>
        </label>`).join('')}
    </div>
    <div class="panel">
      <p class="side-title">Tags · 共 ${total} 个${state.activeTag ? ` · <b>${esc(state.activeTag)}</b>` : ''}</p>
      <input id="tag-filter" class="search tag-filter" type="search" placeholder="筛选 tag…" autocomplete="off" spellcheck="false" value="${esc(state.tagQuery)}">
      <label class="sort-control tag-sort">排序
        <select id="tag-sort">
          <option value="count" ${state.tagSort !== 'name' ? 'selected' : ''}>按数量</option>
          <option value="name" ${state.tagSort === 'name' ? 'selected' : ''}>按名称</option>
        </select>
      </label>
      <div class="tag-list">
        ${state.activeTag ? '<button type="button" class="tag-item" data-tag-clear="1">清除 tag 筛选</button>' : ''}
        ${tagRows}
        ${tagFooter}
      </div>
    </div>`;

  sidebar.querySelectorAll('input[data-status]').forEach((input) => {
    input.addEventListener('change', () => {
      if (input.checked) state.statuses.add(input.dataset.status);
      else state.statuses.delete(input.dataset.status);
      renderMain();
    });
  });
  sidebar.querySelectorAll('.tag-item').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.activeTag = btn.dataset.tagClear ? null : btn.dataset.tag;
      render();
      if (isMobile()) closeDrawer();
    });
  });
  const tagFilter = $('#tag-filter');
  tagFilter.addEventListener('input', () => {
    state.tagQuery = tagFilter.value;
    // Re-render the sidebar; then restore focus and caret in the filter box.
    const query = state.tagQuery;
    renderSidebar();
    const nextFilter = $('#tag-filter');
    nextFilter.focus();
    nextFilter.setSelectionRange(query.length, query.length);
  });
  $('#tag-sort').addEventListener('change', (event) => {
    state.tagSort = event.target.value;
    renderSidebar();
  });
  const more = $('#tag-more');
  if (more) {
    more.addEventListener('click', () => {
      state.tagShowAll = !state.tagShowAll;
      renderSidebar();
    });
  }
}

// ----------------------------------------------------------------- queue --

async function renderQueue() {
  const rows = queueRows();
  if (state.expandedId && !rows.some((row) => row.id === state.expandedId)) state.expandedId = null;
  const expandedId = state.expandedId ?? rows[0]?.id ?? null;
  const today = state.meta.today;

  const labels = { today: '今日待办', future: '以后处理', unscheduled: '未安排', asserted: '全部未签署', manual: '待用户处理' };
  const total = state.meta.reviews[state.queueView];
  const listHtml = rows.length === 0
    ? '<div class="empty-state">' + (total ? '当前筛选无结果。清除关键词或调整筛选可查看待办。' : (state.queueView === 'today' ? '今天没有待办。可查看「未安排」或「全部未签署」，主动安排处理日期。' : '此分类暂无卡片。')) + '</div>'
    : '<div class="card-list">' + rows.map((row) => queueCardHtml(row, row.id === expandedId, today)).join('') + '</div>';
  $('#main').innerHTML = `
    <div class="view-head"><h1>今日复核</h1><span class="sub">筛选后 ${rows.length} 张 / 此分类全库 ${total} 张 · 服务端日期 ${today}</span>
    <span class="view-tools">${sortSelectHtml(state.queueSortBy, 'queue')}</span></div>
    <div class="review-tabs">${Object.entries(labels).map(([key, label]) => '<button type="button" class="btn ' + (state.queueView === key ? 'btn-primary' : '') + '" data-review-view="' + key + '">' + label + ' ' + state.meta.reviews[key] + '</button>').join('')}</div>
    <p class="field-hint">${state.queueView === 'manual' ? '此处列出 stale 卡片，请由用户在原文件中处理。' : '处理和顺延只安排下次日期，不代表验证通过。单纯阅读不改日期。'}</p>${listHtml}`;
  document.querySelectorAll('[data-review-view]').forEach((btn) => btn.onclick = () => { state.queueView = btn.dataset.reviewView; state.expandedId = null; renderMain(); });

  bindSortSelect('queue', renderMain);
  bindQueueEvents();
  if (expandedId) {
    const card = state.claims.find((row) => row.id === expandedId);
    if (card) await fillExpandedQuote(expandedId, card.path);
  }
}

function queueCardHtml(row, expanded, today) {
  const due = dueLabel(row.review_due, today);
  const actions = [
    !state.readonly && row.status === 'asserted' && `<button type="button" class="btn btn-primary btn-sm" data-act="reviewed" data-id="${esc(row.id)}">本次处理完成，下次 90 天后</button>`,
    `<button type="button" class="btn btn-sm" data-act="detail" data-id="${esc(row.id)}">打开详情</button>`,
    !state.readonly && row.status === 'asserted' && `<button type="button" class="btn btn-sm" data-act="postpone" data-id="${esc(row.id)}">顺延 30 天</button>`,
    !state.readonly && row.status === 'asserted' && state.queueView !== 'today' && '<button type="button" class="btn btn-sm" data-act="today" data-id="' + esc(row.id) + '">今天处理</button>',
  ].filter(Boolean).join('');
  return `
    <div class="card status-${esc(row.status)}" data-id="${esc(row.id)}">
      <div class="card-row">
        <span class="card-title">${esc(row.title)}</span>
        <span class="card-meta">
          ${due ? `<span class="due">${esc(due)}</span>` : ''}
          ${stanceBadgeHtml(row.stance)}
          ${badgeHtml(row.status)}
        </span>
      </div>
      ${expanded ? `
        <div class="card-expanded" data-expanded="${esc(row.id)}">
          <div class="expanded-body"><span class="field-hint">加载证据…</span></div>
          <div class="card-actions">${actions}</div>
        </div>` : ''}
    </div>`;
}

function bindQueueEvents() {
  $('#main').querySelectorAll('.card:not(.clickable) .card-row').forEach((rowEl) => {
    rowEl.addEventListener('click', (event) => {
      if (event.target.closest('button')) return;
      const id = rowEl.closest('.card').dataset.id;
      state.expandedId = state.expandedId === id ? null : id;
      renderMain();
    });
  });
  $('#main').querySelectorAll('[data-act]').forEach((btn) => {
    btn.addEventListener('click', () => runCardAction(btn.dataset.act, btn.dataset.id));
  });
  bindTagButtons();
}

async function fillExpandedQuote(id, relPath) {
  const container = $(`[data-expanded="${CSS.escape(id)}"] .expanded-body`);
  if (!container) return;
  try {
    const card = state.detailCache.get(id) ?? await api(`/api/claims/${encodeURIComponent(id)}`);
    state.detailCache.set(id, card);
    const first = card.evidence?.[0];
    const target = $(`[data-expanded="${CSS.escape(id)}"] .expanded-body`);
    if (!target) return;
    target.innerHTML = first
      ? `<blockquote class="quote-block md md-quote">${renderMarkdown(first.quote)}</blockquote>
         <span class="locator">${esc(first.locator)} · ${esc(first.source.replace(/^library\//, ''))}</span>`
      : '<span class="field-hint">此卡没有证据条目。</span>';
  } catch {
    if (container.isConnected) container.innerHTML = '<span class="field-hint">证据加载失败。</span>';
  }
}

async function runCardAction(action, id) {
  try {
    if (action === 'edit' || action === 'detail') {
      location.hash = `#/claim/${encodeURIComponent(id)}`;
      return;
    }
    if (action === 'today') {
      await api('/api/claims/' + encodeURIComponent(id) + '/today', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ actor: 'local' }) });
      toast('已安排今天处理；验证状态未改变。');
    } else if (action === 'reviewed') {
      await api(`/api/claims/${encodeURIComponent(id)}/reviewed`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ actor: 'local' }),
      });
      toast('已安排下次 90 天后；验证状态未改变。');
    } else if (action === 'postpone') {
      await api(`/api/claims/${encodeURIComponent(id)}/postpone`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ actor: 'local', days: 30 }),
      });
      toast(`已顺延：${id}（review_due → 今天 + 30 天）`);
    }
    state.detailCache.delete(id);
    await refresh();
  } catch (error) {
    toast(`操作失败：${error.message}`);
  }
}

// ---------------------------------------------------------------- claims --

function renderClaims() {
  const rows = allRows();
  const today = state.meta.today;
  $('#main').innerHTML = `
    <div class="view-head">
      <h1>全部 Claim</h1>
      <span class="sub">筛选后 ${rows.length} 张 / 全库 ${state.meta.total} 张 · ${SORT_LABELS[state.sortBy]}</span>
      <span class="view-tools">${sortSelectHtml(state.sortBy, 'claims')}</span>
    </div>
    ${rows.length === 0
      ? '<div class="empty-state">没有匹配的 claim。</div>'
      : `<div class="card-list">${rows.map((row) => `
          <div class="card clickable status-${esc(row.status)}" data-id="${esc(row.id)}">
            <div class="card-row">
              <span class="card-title">${esc(row.title)}</span>
              <span class="card-meta">
                ${dueLabel(row.review_due, today) ? `<span class="due">${esc(dueLabel(row.review_due, today))}</span>` : ''}
                ${tagsHtml(row.tags, false, 3)}
                ${stanceBadgeHtml(row.stance)}
                ${badgeHtml(row.status)}
              </span>
            </div>
          </div>`).join('')}
        </div>`}`;

  bindSortSelect('claims', renderMain);
  $('#main').querySelectorAll('.card.clickable').forEach((cardEl) => {
    cardEl.addEventListener('click', (event) => {
      if (event.target.closest('.tag-btn')) return;
      location.hash = `#/claim/${encodeURIComponent(cardEl.dataset.id)}`;
    });
  });
  bindTagButtons();
}

function bindTagButtons() {
  $('#main').querySelectorAll('.tag-btn').forEach((btn) => {
    btn.addEventListener('click', (event) => {
      event.stopPropagation();
      state.activeTag = btn.dataset.tag;
      render();
    });
  });
}

// ---------------------------------------------------------------- detail --

function evidenceItemHtml(item) {
  return `
    <div class="evidence-item">
      <blockquote class="quote-block md md-quote">${renderMarkdown(item.quote)}</blockquote>
      <div><span class="locator">${esc(item.locator)}</span></div>
      <div>${sourceLink(item.source)} · <span class="badge badge-stance">${esc(item.relation === 'supports' ? '支持' : '反对')}</span></div>
    </div>`;
}

async function renderDetail(id) {
  const sidebar = $('#sidebar');
  sidebar.classList.add('hidden');
  let card;
  try {
    // Always re-read: the file on disk is the source of truth and may have
    // been edited by hand since the last visit.
    card = await api(`/api/claims/${encodeURIComponent(id)}`);
    if (location.hash !== `#/claim/${encodeURIComponent(id)}`) return;
  } catch (error) {
    $('#main').innerHTML = `<div class="empty-state">${esc(error.message)}</div>
      <div style="text-align:center"><a class="back-link" href="#/claims">← 返回列表</a></div>`;
    return;
  }
  state.detailCache.set(id, card);
  const editable = !state.readonly && card.status === 'asserted';
  const canSign = editable && ['127.0.0.1', 'localhost', '[::1]'].includes(location.hostname);
  const today = state.meta.today;
  const due = card.status === 'verified' ? '' : dueLabel(card.review_due, today);

  $('#main').innerHTML = `
    <button class="back-link btn btn-quiet" type="button" data-go-back>← 返回上一页</button>
    <div class="detail-grid single">
      <div class="detail-col">
        <span class="mono" style="color:var(--text-muted)">${esc(card.id)}</span>
        <h1 class="detail-title">${esc(card.title)}</h1>
        <div class="chip-row">${badgeHtml(card.status)} ${stanceBadgeHtml(card.stance)}
          ${state.readonly ? '<span class="badge badge-stance">只读</span>' : ''}
          ${due ? `<span class="due">${esc(due)}</span>` : ''}
          ${card.status === 'verified' ? `<span class="due">${esc(card.signoff?.by)} · ${esc(card.signoff?.at)}</span>` : ''}
        </div>
        <div class="card-actions">${editable ? '<button class="btn btn-primary" type="button" id="start-edit">编辑这张卡</button>' : ''}
          ${canSign ? '<button class="btn" type="button" id="start-signoff">签署</button>' : ''}
          <a class="btn btn-sm" target="_blank" rel="noopener" href="/api/resource?path=${encodeURIComponent(card.path)}">查看源文件</a></div>
        <p class="field-hint">验证状态与当前立场相互独立。高风险选型、部署和方案只使用 verified。</p>
        <div class="meta-block">
          ${card.paper ? `<div class="meta-item"><div class="label">paper</div><div>${esc(card.paper)}</div></div>` : ''}
          ${card.tags?.length ? `<div class="meta-item"><div class="label">tags</div><div class="chip-row">${tagsHtml(card.tags)}</div></div>` : ''}
          ${card.note ? `
            <div class="meta-item">
              <div class="label">来源笔记</div>
              <div class="mono">${sourceLink(card.note)}</div>
              <div><button type="button" class="btn btn-sm" id="note-toggle">展开笔记</button></div>
              <div id="note-panel" class="note-panel" hidden></div>
            </div>` : ''}
          <div class="meta-item"><div class="label">限定条件（scope）</div><div class="md md-compact">${renderMarkdown(card.scope, card.path)}</div></div>
        </div>
        <p class="section-title">证据来源</p>
        ${(card.evidence ?? []).map((item) => evidenceItemHtml(item)).join('')}
        ${card.falsifiers?.length ? `
          <p class="section-title">可推翻条件（falsifiers）</p>
          <ol class="falsifier-list">${card.falsifiers.map((item) => `<li><div class="md md-compact">${renderMarkdown(item)}</div></li>`).join('')}</ol>` : ''}
        ${(card.related?.length) ? `
          <p class="section-title">关联 claim</p>
          <div class="chip-row">${card.related.map((relId) => `<a class="chip" href="#/claim/${encodeURIComponent(relId)}">${esc(relId)}</a>`).join('')}</div>` : ''}
        <p class="section-title">正文</p>
        <div class="md">${renderMarkdown(card.body, card.path)}</div>
      </div>

    </div>`;

  bindNoteToggle(card);
  $('[data-go-back]').onclick = goBack;
  bindImageZoom($('#main'));
  if (canSign) $('#start-signoff').onclick = () => openSignoffDialog(card);
  if (editable) $('#start-edit').onclick = () => {
    const col = document.createElement('div'); col.className = 'detail-col'; col.id = 'edit-col'; col.innerHTML = editPanelHtml(card);
    const grid = $('.detail-grid'); grid.classList.remove('single'); grid.append(col); $('#start-edit').hidden = true;
    if (canSign) $('#start-signoff').hidden = true;
    bindEditPanel(card); col.scrollIntoView({ block: 'start' });
  };
}

function openSignoffDialog(card) {
  const today = state.meta.today;
  const dialog = document.createElement('dialog');
  dialog.className = 'signoff-dialog';
  dialog.setAttribute('aria-labelledby', 'signoff-title');
  dialog.innerHTML = `
    <h2 id="signoff-title">签署卡片</h2>
    <p>${esc(card.title)}</p>
    <form>
      <div class="field"><label for="signoff-by">签署名</label><input id="signoff-by" name="by" maxlength="100" required autofocus autocomplete="name"></div>
      <div class="field"><label for="signoff-at">签署日期</label><input type="date" id="signoff-at" name="at" value="${esc(today)}" required></div>
      <p class="field-hint">确认后，卡片将标记为 verified，并在网页中设为只读。</p>
      <p class="field-hint error" role="alert" hidden></p>
      <div class="card-actions">
        <button type="button" class="btn" data-cancel>取消</button>
        <button type="submit" class="btn btn-primary">确认签署</button>
      </div>
    </form>`;
  const form = $('form', dialog);
  const submit = $('[type="submit"]', form);
  const cancel = $('[data-cancel]', form);
  const errorBox = $('[role="alert"]', form);
  cancel.onclick = () => dialog.close();
  dialog.addEventListener('cancel', (event) => { if (submit.disabled) event.preventDefault(); });
  dialog.addEventListener('close', () => dialog.remove());
  form.onsubmit = async (event) => {
    event.preventDefault();
    if (submit.disabled) return;
    const fields = Object.fromEntries(new FormData(form));
    errorBox.hidden = true;
    submit.disabled = cancel.disabled = true;
    try {
      await api(`/api/claims/${encodeURIComponent(card.id)}/sign`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...fields, version: card.version }),
      });
    } catch (error) {
      errorBox.textContent = [error.message, ...(error.details ?? [])].join(' ');
      errorBox.hidden = false;
      submit.disabled = cancel.disabled = false;
      return;
    }
    dialog.close();
    try {
      await refresh();
      toast('已签署，卡片状态为 verified。');
    } catch (error) {
      toast('已签署。重新读取页面失败，请刷新查看。');
    }
  };
  $('#main').append(dialog);
  dialog.showModal();
}

function bindNoteToggle(card) {
  const toggle = $('#note-toggle');
  if (!toggle) return;
  const panel = $('#note-panel');
  let loaded = false;
  toggle.addEventListener('click', async () => {
    if (panel.hidden && !loaded) {
      toggle.textContent = '加载中…';
      try {
        const note = await api(`/api/note?path=${encodeURIComponent(card.note)}`);
        panel.innerHTML = `<div class="md">${renderMarkdown(note.content, note.path)}</div>`;
        loaded = true;
        panel.hidden = false;
        bindImageZoom(panel);
        scrollToAnchor(panel, note.anchor);
      } catch (error) {
        panel.innerHTML = `<span class="field-hint">笔记加载失败：${esc(error.message)}</span>`;
      }
      toggle.textContent = '收起笔记';
    } else if (panel.hidden) {
      toggle.textContent = '收起笔记';
    } else {
      toggle.textContent = '展开笔记';
    }
    panel.hidden = toggle.textContent === '展开笔记';
  });
}

function scrollToAnchor(panel, anchor) {
  if (!anchor) return;
  const target = [...panel.querySelectorAll('[id]')].find((h) => h.id === anchor || h.id.replaceAll('-', '') === anchor.replaceAll('-', ''));
  if (target) { target.classList.add('anchor-hl'); target.scrollIntoView({ block: 'start' }); }
}

// ------------------------------------------------------------ edit panel --

function editPanelHtml(card) {
  const evRows = (card.evidence ?? []).map((item, i) => `
    <div class="struct-row ev-row">
      <div class="row-head span-2"><span class="idx">证据 ${i + 1}</span>
        <button type="button" class="btn-remove" data-remove-ev="${i}" title="删除此条">✕</button></div>
      <div class="field"><label>来源路径 / 链接（source）</label><input class="ev-source" value="${esc(item.source)}" spellcheck="false"></div>
      <div class="field"><label>与主张的关系</label>
        <select class="ev-relation">
          ${['supports', 'contradicts'].map((rel) => `<option value="${rel}" ${item.relation === rel ? 'selected' : ''}>${rel}</option>`).join('')}
        </select></div>
      <div class="field"><label>章节 / 页码（locator）</label><input class="ev-locator" value="${esc(item.locator)}" spellcheck="false"></div>
      <div class="field"><label>逐字原文（quote）</label><textarea class="ev-quote" rows="2">${esc(item.quote)}</textarea></div>
    </div>`).join('');
  const falsRows = (card.falsifiers ?? []).map((item, i) => `
    <div class="struct-row fals-row">
      <div class="row-head span-2"><span class="idx">可推翻条件 ${i + 1}</span>
        <button type="button" class="btn-remove" data-remove-fals="${i}" title="删除此条">✕</button></div>
      <div class="field span-2"><textarea class="fals-text" rows="2">${esc(item)}</textarea></div>
    </div>`).join('');

  return `
    <div class="edit-head"><h2>编辑</h2><span class="field-hint">asserted 卡可编辑</span></div>
    <div id="form-errors"></div>
    <form id="edit-form" class="form-grid" autocomplete="off">
      <div class="field"><label>一句话主张（title）</label><input id="f-title" value="${esc(card.title)}"></div>
      <div class="field-row">
        <div class="field"><label>当前立场（stance）</label>
          <select id="f-stance">
            ${['adopt', 'trial', 'watch', 'avoid'].map((s) => `<option value="${s}" ${card.stance === s ? 'selected' : ''}>${esc(STANCE_LABELS[s])}</option>`).join('')}
          </select></div>
        <div class="field"><label>下次处理日期（不代表验证通过）</label><input id="f-due" type="date" value="${esc(card.review_due ?? '')}"></div>
      </div>
      <div class="field"><label>tags（逗号分隔）</label><input id="f-tags" value="${esc((card.tags ?? []).join(', '))}" spellcheck="false"></div>
      <div class="field"><label>限定条件（scope）</label><textarea id="f-scope" rows="3">${esc(card.scope)}</textarea></div>
      <div class="field-row">
        <div class="field"><label>论文出处（paper）</label><input id="f-paper" value="${esc(card.paper ?? '')}" spellcheck="false"></div>
        <div class="field"><label>note（library/…md#锚点）</label><input id="f-note" value="${esc(card.note ?? '')}" spellcheck="false"></div>
      </div>
      <div class="field"><label>related claim（逗号分隔 id）</label><input id="f-related" value="${esc((card.related ?? []).join(', '))}" spellcheck="false"></div>

      <p class="section-title" style="margin-top:8px">证据</p>
      <div class="struct-list" id="ev-list">${evRows}</div>
      <div><button type="button" class="btn btn-sm" id="add-ev">＋ 添加证据</button></div>

      <p class="section-title">可推翻条件（有待检验预测时填写）</p>
      <p class="field-hint">统计记录可留空；已有明确预测时，填写什么观察结果会推翻它。</p>
      <div class="struct-list" id="fals-list">${falsRows}</div>
      <div><button type="button" class="btn btn-sm" id="add-fals">＋ 添加 可推翻条件</button></div>

      <div class="field"><label>正文（markdown）</label><textarea id="f-body" rows="12" spellcheck="false">${esc(card.body)}</textarea></div>
      <div class="card-actions">
        <button type="submit" class="btn btn-primary">保存 → 自动校验</button>
        <button type="button" class="btn btn-quiet" id="f-cancel">取消</button>
      </div>
    </form>`;
}

function readEditForm() {
  return {
      title: $('#f-title').value,
      stance: $('#f-stance').value,
      review_due: $('#f-due').value,
      tags: $('#f-tags').value.split(',').map((s) => s.trim()).filter(Boolean),
      scope: $('#f-scope').value,
      paper: $('#f-paper').value,
      note: $('#f-note').value.trim(),
      related: $('#f-related').value.split(',').map((s) => s.trim()).filter(Boolean),
      evidence: [...$('#main').querySelectorAll('.ev-row')].map((row) => ({
        source: row.querySelector('.ev-source').value.trim(),
        locator: row.querySelector('.ev-locator').value,
        quote: row.querySelector('.ev-quote').value,
        relation: row.querySelector('.ev-relation').value,
      })),
      falsifiers: [...$('#main').querySelectorAll('.fals-row .fals-text')].map((el) => el.value),
      body: $('#f-body').value,
    };
}

function bindEditPanel(card) {
  const form = $('#edit-form');
  const initialPatch = readEditForm();
  watchForm(form);
  $('#add-ev').addEventListener('click', () => {
    const list = $('#ev-list');
    const index = list.querySelectorAll('.ev-row').length;
    const row = document.createElement('div');
    row.className = 'struct-row ev-row';
    row.innerHTML = `
      <div class="row-head span-2"><span class="idx">证据 ${index + 1}</span>
        <button type="button" class="btn-remove" title="删除此条">✕</button></div>
      <div class="field"><label>来源路径 / 链接（source）</label><input class="ev-source" value="library/" spellcheck="false"></div>
      <div class="field"><label>与主张的关系</label>
        <select class="ev-relation"><option value="supports">supports</option><option value="contradicts">contradicts</option></select></div>
      <div class="field"><label>章节 / 页码（locator）</label><input class="ev-locator" value="" spellcheck="false"></div>
      <div class="field"><label>逐字原文（quote）</label><textarea class="ev-quote" rows="2"></textarea></div>`;
    row.querySelector('.btn-remove').addEventListener('click', () => row.remove());
    list.appendChild(row);
  });
  $('#add-fals').addEventListener('click', () => {
    const list = $('#fals-list');
    const row = document.createElement('div');
    row.className = 'struct-row fals-row';
    row.innerHTML = `
      <div class="row-head span-2"><span class="idx">可推翻条件</span>
        <button type="button" class="btn-remove" title="删除此条">✕</button></div>
      <div class="field span-2"><label>在限定条件内，会使我撤回主张的结果</label><textarea class="fals-text" rows="2"></textarea></div>`;
    row.querySelector('.btn-remove').addEventListener('click', () => row.remove());
    list.appendChild(row);
  });
  $('#main').querySelectorAll('[data-remove-ev]').forEach((btn) => btn.addEventListener('click', () => {
    btn.closest('.ev-row').remove();
  }));
  $('#main').querySelectorAll('[data-remove-fals]').forEach((btn) => btn.addEventListener('click', () => {
    btn.closest('.fals-row').remove();
  }));
  $('#f-cancel').addEventListener('click', () => confirmDiscard(() => renderDetail(card.id)));

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const errorsBox = $('#form-errors');
    errorsBox.innerHTML = '';
    const patch = Object.fromEntries(Object.entries(readEditForm()).filter(([key, value]) => JSON.stringify(value) !== JSON.stringify(initialPatch[key])));
    try {
      const saved = await api(`/api/claims/${encodeURIComponent(card.id)}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ actor: 'local', version: card.version, patch }),
      });
      state.detailCache.set(card.id, saved);
      state.dirty = false;
      toast('已保存，校验通过；验证状态未改变。');
      await refresh();
    } catch (error) {
      const details = error.details?.length
        ? `<ul>${error.details.map((d) => `<li>${esc(d)}</li>`).join('')}</ul>`
        : '';
      errorsBox.innerHTML = `<div class="form-error"><b>${esc(error.message)}</b>${details}</div>`;
      errorsBox.scrollIntoView({ block: 'nearest' });
    }
  });
}

// ------------------------------------------------------------------ new --

const NEW_CARD_BODY = [
  '## 这条主张是什么意思',
  '',
  '用两三句话交代问题、主张和适用条件。作者报告、本库实测、复算与理论推导按实际情况标明。',
  '',
  '## 证据支持到哪里',
  '',
  '说明哪条引文、表格或实验记录支持哪一部分。有影响结论的证据缺口时，说明缺哪项核查。',
  '',
  '## 可能的解释与未排除的因素',
  '',
  '区分作者解释、已有验证与自己的推测（标注依据与推断跨度）；理论卡可改为"假设与推导"。',
  '',
  '## 适用范围与迁移限制',
  '',
  '解释 scope 中真正影响结论的条件；迁移到其他项目时还需验证哪些变化。',
  '',
  '## 当前立场与下一步',
  '',
  '给一个优先执行的最小检查：要区分什么、改变和固定什么、观察什么；不同结果分别如何改变判断。',
  '',
  '## 核查记录',
  '',
  '按日期记录实际完成的核对与未解决事项；没有记录时不虚构。',
].join('\n');

function addDaysLocal(dateStr, days) {
  const [year, month, day] = dateStr.split('-').map(Number);
  return new Date(Date.UTC(year, month - 1, day + days)).toISOString().slice(0, 10);
}

function renderNew() {
  if (state.readonly) {
    $('#main').innerHTML = '<div class="empty-state">只读模式，无法新建 claim。<br>请在桌面端可写实例中操作。</div>';
    return;
  }
  const sidebar = $('#sidebar');
  sidebar.classList.add('hidden');
  const defaultDue = addDaysLocal(state.meta.today, 90);
  $('#main').innerHTML = `
    <a class="back-link" href="#/claims">← 返回列表</a>
    <div class="detail-col" style="max-width:860px">
      <div class="edit-head"><h2>起草新 Claim</h2><span class="field-hint">初始状态为 asserted（未签署）</span></div>
      <div id="form-errors"></div>
      <form id="new-form" class="form-grid" autocomplete="off">
        <div class="field">
          <label>id</label>
          <input id="n-id" class="mono" placeholder="claim-<论文或方法>-<结论>" spellcheck="false">
          <span class="field-hint" id="n-id-hint">claim-<论文或方法>-<结论>，小写 kebab-case，≤80 字符，提交后不可改名</span>
        </div>
        <div class="field"><label>一句话主张（title）</label><input id="n-title" placeholder="论文声称 / 方法主张，一句话"></div>
        <div class="field-row">
          <div class="field"><label>当前立场（stance）</label>
            <select id="n-stance">
              ${['adopt', 'trial', 'watch', 'avoid'].map((s) => `<option value="${s}" ${s === 'watch' ? 'selected' : ''}>${esc(STANCE_LABELS[s])}</option>`).join('')}
            </select>
            <span class="field-hint">adopt 采用 / trial 试验 / watch 关注 / avoid 避免；不替代验证状态，也不越过 verified 的高风险使用门槛</span></div>
          <div class="field"><label>下次处理日期（不代表验证通过）</label><input id="n-due" type="date" value="${esc(defaultDue)}"></div>
        </div>
        <div class="field-row">
          <div class="field"><label>tags（逗号分隔）</label><input id="n-tags" spellcheck="false"></div>
          <div class="field"><label>related claim（逗号分隔 id）</label><input id="n-related" spellcheck="false">
            <span class="field-hint">有关联的其他 claim；关联不等于支持</span></div>
        </div>
        <div class="field"><label>scope（主张成立所限定的条件）</label><textarea id="n-scope" rows="2"></textarea>
          <span class="field-hint">推荐顺序：数据集与 split → 模型/配置 → 比较基线 → 指标口径；只写与主张有关的条件</span></div>
        <div class="field-row">
          <div class="field"><label>论文出处（paper）</label><input id="n-paper" spellcheck="false"></div>
          <div class="field"><label>note（library/…md#锚点）</label><input id="n-note" spellcheck="false"></div>
        </div>

        <p class="section-title" style="margin-top:8px">证据</p>
        <div class="struct-list" id="n-ev-list"></div>
        <div><button type="button" class="btn btn-sm" id="n-add-ev">＋ 添加证据</button></div>

        <p class="section-title">可推翻条件（有待检验预测时填写）</p>
        <p class="field-hint">统计记录可留空；已有明确预测时，填写什么观察结果会推翻它。</p>
        <div class="struct-list" id="n-fals-list"></div>
        <div><button type="button" class="btn btn-sm" id="n-add-fals">＋ 添加 可推翻条件</button></div>

        <div class="field"><label>正文（Markdown）</label><textarea id="n-body" rows="12" spellcheck="false">${esc(NEW_CARD_BODY)}</textarea></div>
        <div class="card-actions">
          <button type="submit" class="btn btn-primary">创建 → 自动校验</button>
          <button type="button" class="btn btn-quiet" id="n-cancel">取消</button>
        </div>
      </form>
    </div>`;

  const idInput = $('#n-id');
  const idHint = $('#n-id-hint');
  idInput.addEventListener('input', () => {
    const value = idInput.value.trim();
    idInput.classList.remove('invalid');
    idHint.classList.remove('error', 'ok');
    if (!value) { idHint.textContent = 'claim-<论文或方法>-<结论>，小写 kebab-case，≤80 字符，提交后不可改名'; return; }
    const valid = /^claim-[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(value) && value.length <= 80;
    const exists = state.claims.some((row) => row.id === value);
    if (exists) {
      idInput.classList.add('invalid');
      idHint.classList.add('error');
      idHint.textContent = '此 id 已存在';
    } else if (valid) {
      idHint.classList.add('ok');
      idHint.textContent = 'id 可用';
    } else {
      idInput.classList.add('invalid');
      idHint.classList.add('error');
      idHint.textContent = '格式不符：小写 kebab-case，以 claim- 开头，≤80 字符';
    }
  });

  const addEv = () => {
    const list = $('#n-ev-list');
    const index = list.querySelectorAll('.ev-row').length;
    const row = document.createElement('div');
    row.className = 'struct-row ev-row';
    row.innerHTML = `
      <div class="row-head span-2"><span class="idx">证据 ${index + 1}</span>
        <button type="button" class="btn-remove" title="删除此条">✕</button></div>
      <div class="field"><label>来源路径 / 链接（source）</label><input class="ev-source" value="library/" spellcheck="false"></div>
      <div class="field"><label>与主张的关系</label>
        <select class="ev-relation"><option value="supports">supports</option><option value="contradicts">contradicts</option></select></div>
      <div class="field"><label>章节 / 页码（locator）</label><input class="ev-locator" placeholder="§X / p.N" spellcheck="false"></div>
      <div class="field"><label>逐字原文（quote）</label><textarea class="ev-quote" rows="2"></textarea>
        <span class="field-hint">只写逐字原文；翻译/概括/表格重排放正文并明确标记</span></div>`;
    row.querySelector('.btn-remove').addEventListener('click', () => row.remove());
    list.appendChild(row);
  };
  const addFals = () => {
    const list = $('#n-fals-list');
    const row = document.createElement('div');
    row.className = 'struct-row fals-row';
    row.innerHTML = `
      <div class="row-head span-2"><span class="idx">可推翻条件</span>
        <button type="button" class="btn-remove" title="删除此条">✕</button></div>
      <div class="field span-2"><label>在限定条件内，会使我撤回主张的结果</label><textarea class="fals-text" rows="2"></textarea></div>`;
    row.querySelector('.btn-remove').addEventListener('click', () => row.remove());
    list.appendChild(row);
  };
  addEv();
  watchForm($('#new-form'));
  $('#n-add-ev').addEventListener('click', addEv);
  $('#n-add-fals').addEventListener('click', addFals);
  $('#n-cancel').addEventListener('click', () => confirmDiscard(() => { location.hash = '#/claims'; }));

  $('#new-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const errorsBox = $('#form-errors');
    errorsBox.innerHTML = '';
    const payload = {
      actor: 'local',
      id: $('#n-id').value.trim(),
      title: $('#n-title').value,
      stance: $('#n-stance').value,
      review_due: $('#n-due').value,
      tags: $('#n-tags').value.split(',').map((s) => s.trim()).filter(Boolean),
      related: $('#n-related').value.split(',').map((s) => s.trim()).filter(Boolean),
      scope: $('#n-scope').value,
      paper: $('#n-paper').value,
      note: $('#n-note').value.trim(),
      evidence: [...$('#main').querySelectorAll('.ev-row')].map((row) => ({
        source: row.querySelector('.ev-source').value.trim(),
        locator: row.querySelector('.ev-locator').value,
        quote: row.querySelector('.ev-quote').value,
        relation: row.querySelector('.ev-relation').value,
      })),
      falsifiers: [...$('#main').querySelectorAll('.fals-row .fals-text')].map((el) => el.value),
      body: $('#n-body').value,
    };
    try {
      await api('/api/claims', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
      state.dirty = false;
      await loadData();
      toast(`已创建：${payload.id}`);
      location.hash = `#/claim/${encodeURIComponent(payload.id)}`;
    } catch (error) {
      const details = error.details?.length
        ? `<ul>${error.details.map((d) => `<li>${esc(d)}</li>`).join('')}</ul>`
        : '';
      errorsBox.innerHTML = `<div class="form-error"><b>${esc(error.message)}</b>${details}</div>`;
      errorsBox.scrollIntoView({ block: 'nearest' });
    }
  });
}

// ----------------------------------------------------------------- share --
// .ka 分享包：勾选笔记 / Claim → 预览依赖 → 导出；选择 .ka/.zip → 校验预览 → 导入。

const shareState = {
  selectedNotes: new Set(),
  selectedClaims: new Set(),
  list: null,
};

function shareRow(label, sub, checked, datasetAttrs, extraClass = '') {
  return `<label class="share-row ${extraClass}">
    <input type="checkbox" ${checked ? 'checked' : ''} ${datasetAttrs}>
    <span class="share-row-text"><b>${esc(label)}</b>${sub ? `<span class="share-sub">${esc(sub)}</span>` : ''}</span>
  </label>`;
}

function shareFilterList(rows, query) {
  const terms = query.trim().toLowerCase().split(/\s+/u).filter(Boolean);
  if (!terms.length) return rows;
  return rows.filter((row) => terms.every((term) => row.search.toLowerCase().includes(term)));
}

function shareReportList(title, rows, format) {
  if (!rows.length) return '';
  return `<div class="share-group"><h3>${esc(title)}（${rows.length}）</h3><ul class="share-list">${rows.map(format).join('')}</ul></div>`;
}

async function renderShare() {
  const host = $('#main');
  if (!shareState.list) {
    try { shareState.list = await api('/api/share/list'); }
    catch (error) { host.innerHTML = `<div class="empty-state">分享列表读取失败：${esc(error.message)}</div>`; return; }
  }
  const { notes, claims } = shareState.list;
  const noteRows = notes.filter((n) => n.kind === 'note').map((n) => ({ ...n, search: `${n.path} ${n.title}`.toLowerCase(), selected: shareState.selectedNotes.has(n.path) }));
  const claimRows = claims.map((c) => ({ ...c, search: `${c.id} ${c.title} ${(c.tags ?? []).join(' ')}`.toLowerCase(), selected: shareState.selectedClaims.has(c.id) }));
  host.innerHTML = `
  <div class="share-layout">
    <section class="card share-panel">
      <h2>导出分享包（.ka）</h2>
      <p class="share-hint">勾选要分享的笔记或 Claim，预览确认随包依赖后，导出到当前库的 <code>exports/</code>。接收方可用 KnowledgeAnchor 导入，或把 .ka 改名为 .zip 直接解压阅读。</p>
      <div class="share-columns">
        <div class="share-col">
          <div class="share-col-head"><h3>笔记</h3><input id="share-note-filter" class="share-filter" type="search" placeholder="筛选笔记…" autocomplete="off"></div>
          <div id="share-note-list" class="share-rows">${noteRows.map((n) => shareRow(n.title, n.path, n.selected, `data-note="${esc(n.path)}"`)).join('') || '<div class="empty-state">没有笔记</div>'}</div>
        </div>
        <div class="share-col">
          <div class="share-col-head"><h3>Claim</h3><input id="share-claim-filter" class="share-filter" type="search" placeholder="筛选 claim…" autocomplete="off"></div>
          <div id="share-claim-list" class="share-rows">${claimRows.map((c) => shareRow(c.title, `${c.id} · ${c.status} · ${c.stance}`, c.selected, `data-claim="${esc(c.id)}"`)).join('') || '<div class="empty-state">没有 claim</div>'}</div>
        </div>
      </div>
      <div class="card-actions">
        <span id="share-count" class="share-sub"></span>
        <button id="share-preview-btn" class="btn btn-primary" type="button">生成导出预览</button>
      </div>
    </section>
    <section class="card share-panel">
      <h2>导入分享包</h2>
      <p class="share-hint">从本地选择 .ka 或同格式的 .zip 文件；先校验格式、清单与校验值，再预览能合入的内容，确认后写入当前库。</p>
      <input id="share-file" type="file" accept=".ka,.zip">
      <div class="card-actions">
        <button id="share-import-btn" class="btn btn-primary" type="button" disabled>校验并预览</button>
      </div>
      <div id="share-import-status" class="share-sub"></div>
    </section>
  </div>`;

  const updateCount = () => {
    $('#share-count').textContent = `已选 ${shareState.selectedNotes.size} 篇笔记、${shareState.selectedClaims.size} 个 Claim`;
    $('#share-preview-btn').disabled = !shareState.selectedNotes.size && !shareState.selectedClaims.size;
  };
  host.querySelectorAll('input[data-note]').forEach((box) => box.addEventListener('change', () => {
    if (box.checked) shareState.selectedNotes.add(box.dataset.note); else shareState.selectedNotes.delete(box.dataset.note);
    updateCount();
  }));
  host.querySelectorAll('input[data-claim]').forEach((box) => box.addEventListener('change', () => {
    if (box.checked) shareState.selectedClaims.add(box.dataset.claim); else shareState.selectedClaims.delete(box.dataset.claim);
    updateCount();
  }));
  updateCount();
  for (const [inputId, listId, key, renderRow] of [
    ['share-note-filter', 'share-note-list', 'data-note', (n, checked) => shareRow(n.title, n.path, checked, `data-note="${esc(n.path)}"`)],
    ['share-claim-filter', 'share-claim-list', 'data-claim', (c, checked) => shareRow(c.title, `${c.id} · ${c.status} · ${c.stance}`, checked, `data-claim="${esc(c.id)}"`)],
  ]) {
    const input = host.querySelector(`#${inputId}`);
    const listEl = host.querySelector(`#${listId}`);
    const rows = inputId === 'share-note-filter' ? noteRows : claimRows;
    input.addEventListener('input', () => {
      const filtered = shareFilterList(rows, input.value);
      listEl.innerHTML = filtered.map((row) => renderRow(row, row.selected)).join('') || '<div class="empty-state">筛选无结果</div>';
      listEl.querySelectorAll('input').forEach((box) => box.addEventListener('change', () => {
        const keyName = box.getAttribute(key);
        const selection = key === 'data-note' ? shareState.selectedNotes : shareState.selectedClaims;
        if (box.checked) selection.add(keyName); else selection.delete(keyName);
        updateCount();
      }));
    });
  }

  $('#share-preview-btn').addEventListener('click', async () => {
    const button = $('#share-preview-btn');
    button.disabled = true;
    try {
      const report = await api('/api/share/preview', { method: 'POST', body: JSON.stringify({ notes: [...shareState.selectedNotes], claims: [...shareState.selectedClaims] }) });
      openExportPreviewDialog(report);
    } catch (error) {
      toast(`预览失败：${error.message}`);
    } finally { button.disabled = false; }
  });

  const fileInput = $('#share-file');
  const importBtn = $('#share-import-btn');
  fileInput.addEventListener('change', () => { importBtn.disabled = !fileInput.files.length; $('#share-import-status').textContent = fileInput.files.length ? `${fileInput.files[0].name}（${(fileInput.files[0].size / 1024).toFixed(1)} KB）` : ''; });
  importBtn.addEventListener('click', async () => {
    if (!fileInput.files.length) return;
    importBtn.disabled = true;
    const file = fileInput.files[0];
    $('#share-import-status').textContent = '正在校验…';
    try {
      const buffer = await file.arrayBuffer();
      const report = await api('/api/share/import/preview', { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: buffer });
      openImportPreviewDialog(report, file.name);
    } catch (error) {
      const details = error.details?.length ? `<ul class="share-list">${error.details.map((d) => `<li>${esc(d)}</li>`).join('')}</ul>` : '';
      $('#share-import-status').innerHTML = `<span class="form-error">校验未通过：${esc(error.message)}</span>${details}`;
    } finally { importBtn.disabled = false; }
  });
}

function openExportPreviewDialog(report) {
  const required = (row) => row.required ? '<span class="chip">必需</span>' : '<span class="chip chip-soft">可选</span>';
  const attachmentFormat = (a) => `<li><code>${esc(a.path)}</code> <span class="share-sub">来自 ${esc(a.fromNote)}</span>${a.exists ? '' : ' <span class="field-hint">缺失</span>'}</li>`;
  const noteFormat = (n) => `<li><code>${esc(n.path)}</code> ${required(n)} <span class="share-sub">${esc(n.reasons.join('；'))}（来自 ${esc(n.from)}）</span>
    <label class="share-inline"><input type="checkbox" data-extra-note="${esc(n.path)}" ${n.required ? 'checked' : ''}>随包</label></li>`;
  const claimFormat = (c) => `<li><code>${esc(c.id)}</code> ${required(c)} <span class="share-sub">${esc(c.reasons.join('；'))}（来自 ${esc(c.from)}）</span>
    <label class="share-inline"><input type="checkbox" data-extra-claim="${esc(c.id)}" ${c.required ? 'checked' : ''}>随包</label></li>`;
  const evidenceFormat = (e) => `<li><code>${esc(e.path)}</code> ${required(e)} <span class="share-sub">${esc(e.reasons.join('；'))}（来自 ${esc(e.from)}）</span>
    <label class="share-inline"><input type="checkbox" data-evidence="${esc(e.path)}">随包</label></li>`;
  const dialog = document.createElement('dialog');
  dialog.className = 'share-dialog';
  dialog.innerHTML = `
    <h2>导出预览</h2>
    ${shareReportList('所选笔记', report.notes, (n) => `<li><code>${esc(n.path)}</code> <span class="share-sub">${esc(n.title)}</span></li>`)}
    ${shareReportList('所选 Claim', report.claims, (c) => `<li><code>${esc(c.id)}</code> <span class="share-sub">${esc(c.title)}</span></li>`)}
    ${shareReportList('自动附带的图片与附件', report.attachments, attachmentFormat)}
    ${shareReportList('来源 / 关联笔记（勾选随包）', report.suggestions.notes, noteFormat)}
    ${shareReportList('关联 / 引用 Claim（勾选随包）', report.suggestions.claims, claimFormat)}
    ${shareReportList('核查材料证据（默认不随包）', report.suggestions.evidence, evidenceFormat)}
    ${shareReportList('缺失依赖', report.missing, (m) => `<li><code>${esc(m.dep)}</code> <span class="share-sub">被 ${esc(m.neededBy)} 需要</span></li>`)}
    ${report.warnings.length ? `<div class="share-group"><h3>提示（${report.warnings.length}）</h3><ul class="share-list">${report.warnings.map((w) => `<li>${esc(w)}</li>`).join('')}</ul></div>` : ''}
    <p class="share-sub">依赖未随包的 Claim 不会导出，会列在导出结果的待处理列表里。</p>
    <div class="card-actions">
      <button type="button" class="btn" data-cancel>取消</button>
      <button type="button" class="btn btn-primary" data-export>导出 .ka</button>
    </div>`;
  document.body.append(dialog);
  dialog.showModal();
  dialog.addEventListener('close', () => dialog.remove());
  dialog.querySelector('[data-cancel]').onclick = () => dialog.close();
  dialog.querySelector('[data-export]').onclick = async (event) => {
    const button = event.target;
    button.disabled = true;
    const payload = {
      notes: [...shareState.selectedNotes],
      claims: [...shareState.selectedClaims],
      extraNotes: [...dialog.querySelectorAll('input[data-extra-note]:checked')].map((box) => box.dataset.extraNote),
      extraClaims: [...dialog.querySelectorAll('input[data-extra-claim]:checked')].map((box) => box.dataset.extraClaim),
      evidence: [...dialog.querySelectorAll('input[data-evidence]:checked')].map((box) => box.dataset.evidence),
    };
    try {
      const result = await api('/api/share/export', { method: 'POST', body: JSON.stringify(payload) });
      dialog.close();
      openExportResultDialog(result);
    } catch (error) {
      const details = error.details?.length ? `<ul class="share-list">${error.details.map((d) => `<li>${esc(d)}</li>`).join('')}</ul>` : '';
      toast(`导出失败：${error.message}`);
      button.insertAdjacentHTML('afterend', `<div class="form-error">${esc(error.message)}${details}</div>`);
      button.disabled = false;
    }
  };
}

function openExportResultDialog(result) {
  const dialog = document.createElement('dialog');
  dialog.className = 'share-dialog';
  dialog.innerHTML = `
    <h2>导出完成</h2>
    <p>文件名：<code>${esc(result.file)}</code></p>
    <p class="share-sub">完整路径：${esc(result.path)}</p>
    <p class="share-sub">${result.items} 个所选条目，包内共 ${result.files} 个文件，${(result.bytes / 1024).toFixed(1)} KB。</p>
    ${shareReportList('待处理（未导出的 Claim）', result.pending, (p) => `<li><code>${esc(p.id)}</code> <span class="share-sub">${esc(p.reasons.join('；'))}</span></li>`)}
    ${shareReportList('提示', (result.warnings ?? []).map((w) => ({ text: w })), (w) => `<li>${esc(w.text)}</li>`)}
    <div class="card-actions"><button type="button" class="btn btn-primary" data-ok>好</button></div>`;
  document.body.append(dialog);
  dialog.showModal();
  dialog.addEventListener('close', () => dialog.remove());
  dialog.querySelector('[data-ok]').onclick = () => dialog.close();
}

function openImportPreviewDialog(report, filename) {
  const kindLabel = { claim: 'Claim 卡', library: '库文件', nightshift: '核查材料', figure: '实验图表', manifest: '清单' };
  const planList = (rows) => rows.map((r) => `<li><code>${esc(r.path)}</code> <span class="share-sub">${esc(kindLabel[r.kind] ?? r.kind ?? '')}${r.reasons ? '：' + esc(r.reasons.join('；')) : ''}</span></li>`).join('');
  const itemList = (item) => `<li><code>${esc(item.path)}</code> <span class="share-sub">${item.type === 'claim' ? esc(item.title ?? '') : '笔记'}</span></li>`;
  const dialog = document.createElement('dialog');
  dialog.className = 'share-dialog';
  dialog.innerHTML = `
    <h2>导入预览：${esc(filename)}</h2>
    <p class="share-sub">包内 ${report.counts.files} 个文件；新增 ${report.counts.add}，相同跳过 ${report.counts.skip}，同名冲突 ${report.counts.conflict}，待处理 ${report.counts.pending}。冲突一律保留接收方原件。</p>
    ${shareReportList('包内所选条目', report.items, itemList)}
    ${report.plan.add.length ? `<div class="share-group"><h3>将新增（${report.plan.add.length}）</h3><ul class="share-list">${planList(report.plan.add)}</ul></div>` : ''}
    ${report.plan.conflict.length ? `<div class="share-group"><h3>同名冲突（保留原件，${report.plan.conflict.length}）</h3><ul class="share-list">${planList(report.plan.conflict)}</ul></div>` : ''}
    ${report.plan.pending.length ? `<div class="share-group"><h3>待处理（暂不导入，${report.plan.pending.length}）</h3><ul class="share-list">${planList(report.plan.pending)}</ul></div>` : ''}
    ${report.plan.skip.length ? `<div class="share-group"><h3>相同跳过（${report.plan.skip.length}）</h3><ul class="share-list"><li><span class="share-sub">内容逐字节一致的文件已略过。</span></li></ul></div>` : ''}
    <div class="card-actions">
      <button type="button" class="btn" data-cancel>取消</button>
      <button type="button" class="btn btn-primary" data-apply ${report.plan.add.length ? '' : 'disabled'}>写入当前库</button>
    </div>`;
  document.body.append(dialog);
  dialog.showModal();
  dialog.addEventListener('close', () => dialog.remove());
  dialog.querySelector('[data-cancel]').onclick = () => dialog.close();
  dialog.querySelector('[data-apply]').onclick = async (event) => {
    event.target.disabled = true;
    try {
      const result = await api('/api/share/import/apply', { method: 'POST', body: JSON.stringify({ stageId: report.stageId }) });
      dialog.close();
      await loadData();
      const summary = `导入完成：新增 ${result.counts.add}，跳过 ${result.counts.skip}，冲突保留原件 ${result.counts.conflict}，待处理 ${result.counts.pending}。`;
      if (result.indexError) toast(`${summary} 注意：索引重建失败（${result.indexError}）`);
      else toast(summary);
      openImportResultDialog(result);
    } catch (error) {
      toast(`导入失败：${error.message}`);
      event.target.disabled = false;
    }
  };
}

function openImportResultDialog(result) {
  const kindLabel = { claim: 'Claim 卡', library: '库文件', nightshift: '核查材料', figure: '实验图表' };
  const planList = (rows) => rows.map((r) => `<li><code>${esc(r.path)}</code> <span class="share-sub">${esc(kindLabel[r.kind] ?? r.kind ?? '')}${r.reasons ? '：' + esc(r.reasons.join('；')) : ''}</span></li>`).join('');
  const dialog = document.createElement('dialog');
  dialog.className = 'share-dialog';
  dialog.innerHTML = `
    <h2>导入结果</h2>
    <p class="share-sub">实际写入 ${result.written} 个文件${result.indexError ? `；索引重建失败：${esc(result.indexError)}。请在 app/ 运行 node tools/ka.mjs index 重建。` : '，索引已重建，导入的笔记和 Claim 可直接搜索和阅读。'}重复导入同一分享包会得到相同的库内容。</p>
    ${result.plan.add.length ? `<div class="share-group"><h3>已写入（${result.plan.add.length}）</h3><ul class="share-list">${planList(result.plan.add)}</ul></div>` : ''}
    ${result.plan.conflict.length ? `<div class="share-group"><h3>冲突保留原件（${result.plan.conflict.length}）</h3><ul class="share-list">${planList(result.plan.conflict)}</ul></div>` : ''}
    ${result.plan.pending.length ? `<div class="share-group"><h3>待处理（${result.plan.pending.length}）</h3><ul class="share-list">${planList(result.plan.pending)}</ul></div>` : ''}
    <div class="card-actions"><button type="button" class="btn btn-primary" data-ok>好</button></div>`;
  document.body.append(dialog);
  dialog.showModal();
  dialog.addEventListener('close', () => dialog.remove());
  dialog.querySelector('[data-ok]').onclick = () => dialog.close();
}

// ----------------------------------------------------------------- graph --
// 图谱 v0.1 (design doc §10): force-directed canvas. "hubs" mode = paper notes
// radiating their claims (status-colored); "related" mode = claim↔claim network.
let graphRuntime = null; // kept across re-renders of the same view so filter tweaks don't reset the layout
let graphMode = 'hubs';

function cssVar(name) {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

const STATUS_VARS = { asserted: '--c-asserted', verified: '--c-verified', refuted: '--c-refuted', stale: '--c-stale' };

function statusColor(status) {
  return cssVar(STATUS_VARS[status] ?? '--c-stale') || '#888';
}

function renderGraph() {
  const host = $('#main');
  if (graphRuntime && host.contains(graphRuntime.canvas)) {
    graphRuntime.refilter();
    return;
  }
  graphRuntime = null;
  host.innerHTML = '<div class="empty-state">图谱加载中…</div>';

  api('/api/graph').then((data) => {
    // Route may have changed while fetching.
    const hash = location.hash || '#/queue';
    if (hash !== '#/graph' || !host.isConnected) return;
    buildGraphView(data);
  }).catch((error) => {
    if ((location.hash || '#/queue') === '#/graph') {
      host.innerHTML = `<div class="empty-state">图谱加载失败：${esc(error.message)}</div>`;
    }
  });
}

function buildGraphView(data) {
  const host = $('#main');
  if (graphRuntime?.onWindowUp) window.removeEventListener('mouseup', graphRuntime.onWindowUp);
  if (graphRuntime?.onKeyDown) window.removeEventListener('keydown', graphRuntime.onKeyDown);
  const noteById = new Map(data.nodes.filter((n) => n.kind === 'note').map((n) => [n.id, n]));
  const claimById = new Map(data.nodes.filter((n) => n.kind === 'claim').map((n) => [n.id, n]));

  host.innerHTML = `
    <div class="view-head">
      <h1>图谱</h1>
      <span class="sub" id="graph-sub"></span>
      <span class="view-tools">
        <label class="sort-control">视图
          <select id="graph-mode">
            <option value="hubs" ${graphMode === 'hubs' ? 'selected' : ''}>论文归属图</option>
            <option value="related" ${graphMode === 'related' ? 'selected' : ''}>关联网络</option>
            <option value="topics" ${graphMode === 'topics' ? 'selected' : ''}>主题版图</option>
          </select>
        </label>
        <button type="button" class="btn btn-sm" id="graph-relayout">重新布局</button>
        <button type="button" class="btn btn-sm" id="graph-export">导出 PNG</button>
      </span>
    </div>
    <div class="graph-wrap">
      <canvas id="graph-canvas" class="graph-canvas"></canvas>
      <div class="graph-legend">
        <span class="lg"><i class="dot" style="background:var(--c-asserted)"></i>asserted</span>
        <span class="lg"><i class="dot" style="background:var(--c-verified)"></i>verified</span>
        <span class="lg"><i class="dot" style="background:var(--c-refuted)"></i>refuted</span>
        <span class="lg"><i class="dot" style="background:var(--c-stale)"></i>stale</span>
        <span class="lg"><i class="sq"></i>笔记（论文）</span>
        <span class="lg"><i class="ring"></i>已到复核日</span>
        <span class="lg hint">拖拽平移 · 滚轮缩放 · 右键聚焦 · 双击笔记打开</span>
      </div>
      <div class="graph-focus-chip" id="graph-focus-chip" hidden>
        <span id="graph-focus-label"></span>
        <button type="button" class="fc-close" id="graph-focus-close" aria-label="退出聚焦">×</button>
      </div>
      <div class="graph-tooltip" id="graph-tooltip" hidden></div>
    </div>`;

  const canvas = $('#graph-canvas');
  const wrap = canvas.parentElement;
  const tooltip = $('#graph-tooltip');
  const ctx = canvas.getContext('2d');
  let mode = graphMode;

  // ---- simulation state (positions survive filter changes) ----
  const pos = new Map(); // id -> {x, y, vx, vy}
  const ensurePos = (id, x, y) => {
    if (!pos.has(id)) pos.set(id, { x: x + (Math.random() - 0.5) * 40, y: y + (Math.random() - 0.5) * 40, vx: 0, vy: 0 });
    return pos.get(id);
  };
  let alpha = 0;            // simulation heat
  let raf = 0;
  let animUntil = 0;        // keep redrawing until this timestamp (pulse rings etc.)
  let view = { zoom: 1, panX: 0, panY: 0, autoFit: true, target: null };
  let hoverId = null;
  let focusId = null;       // sticky focus on any node (click note / right-click)
  let lastQ = null;         // search keyword the locate logic last ran for
  let pulseSet = new Map(); // id -> pulse start timestamp
  let topicCentroids = null;   // mode === 'topics': Map<topic, {x, y}>
  let topicCounts = new Map(); // mode === 'topics': Map<topic, claim count>
  let topicOfClaim = new Map(); // mode === 'topics': claim id -> topic
  let dragNode = null;
  let panning = null;
  let mouse = { x: 0, y: 0, inside: false };

  let nodes = [];           // active nodes [{...meta, x, y, vx, vy, r, deg}]
  let edges = [];           // active edges
  let neighbors = new Map();
  const claimIds = new Set();

  const resize = () => {
    const rect = wrap.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.max(1, Math.round(rect.width * dpr));
    canvas.height = Math.max(1, Math.round(rect.height * dpr));
    canvas.style.width = `${rect.width}px`;
    canvas.style.height = `${rect.height}px`;
    kick(0.08);
  };
  const resizeObserver = new ResizeObserver(resize);
  resizeObserver.observe(wrap);

  // ---- filtering ----
  function refilter() {
    const q = state.q.trim().toLowerCase();
    const claimVisible = (n) => state.statuses.has(n.status)
      && (!state.activeTag || n.tags.includes(state.activeTag))
      && (!q || String(`${n.label} ${n.id}`).toLowerCase().includes(q));

    const activeClaims = [...claimById.values()].filter(claimVisible);
    const noteHasVisible = new Map();
    for (const note of noteById.values()) noteHasVisible.set(note.id, false);
    const claimsOfNote = new Map();
    const nextEdges = [];
    neighbors = new Map();
    const bump = (a, b) => {
      if (!neighbors.has(a)) neighbors.set(a, new Set());
      neighbors.get(a).add(b);
    };
    topicCentroids = null; topicCounts = new Map(); topicOfClaim = new Map();
    let visibleClaims = activeClaims; // claims passing filters, before per-mode cuts

    if (mode === 'hubs') {
      const visibleSet = new Set(activeClaims.map((c) => c.id));
      for (const claim of activeClaims) {
        const notePath = claimIdNote.get(claim.id);
        if (notePath) {
          if (!claimsOfNote.has(notePath)) claimsOfNote.set(notePath, []);
          claimsOfNote.get(notePath).push(claim.id);
          noteHasVisible.set(notePath, true);
          nextEdges.push({ source: notePath, target: claim.id, kind: 'note' });
          bump(notePath, claim.id); bump(claim.id, notePath);
        }
      }
      for (const e of data.edges) {
        if (e.kind !== 'related') continue;
        if (!claimById.has(e.source) || !claimById.has(e.target)) continue;
        if (!visibleSet.has(e.source) || !visibleSet.has(e.target)) continue;
        nextEdges.push(e);
        bump(e.source, e.target); bump(e.target, e.source);
      }
      const activeNotes = [...noteById.values()].filter((n) => noteHasVisible.get(n.id) || n.id === focusId);
      set_active([...activeNotes, ...activeClaims], nextEdges);
    } else if (mode === 'topics') {
      // claims grouped by the note's top-level library directory; note nodes not drawn
      const topicClaims = new Map();
      for (const claim of activeClaims) {
        const noteId = claimIdNote.get(claim.id);
        const note = noteId ? noteById.get(noteId) : null;
        const seg = note ? ((note.path ?? note.id.slice(5)).split('/')[1] ?? '').replace(/\.md$/, '') : '';
        const topic = seg || '（无笔记）';
        topicOfClaim.set(claim.id, topic);
        if (!topicClaims.has(topic)) topicClaims.set(topic, []);
        topicClaims.get(topic).push(claim.id);
      }
      const topicNames = [...topicClaims.keys()]
        .sort((a, b) => topicClaims.get(b).length - topicClaims.get(a).length || a.localeCompare(b));
      const Rc = Math.max(200, Math.min(720, 90 * Math.sqrt(Math.max(1, activeClaims.length))));
      topicCentroids = new Map();
      topicNames.forEach((topic, i) => {
        const a = -Math.PI / 2 + (i / Math.max(1, topicNames.length)) * Math.PI * 2;
        topicCentroids.set(topic, { x: Math.cos(a) * Rc, y: Math.sin(a) * Rc });
      });
      topicCounts = new Map([...topicClaims].map(([topic, ids]) => [topic, ids.length]));
      const seeds = new Map();
      for (const claim of activeClaims) {
        const c = topicCentroids.get(topicOfClaim.get(claim.id));
        seeds.set(claim.id, { x: c.x + (Math.random() - 0.5) * 120, y: c.y + (Math.random() - 0.5) * 120 });
      }
      const visibleSet = new Set(activeClaims.map((c) => c.id));
      for (const e of data.edges) {
        if (e.kind !== 'related') continue;
        if (!visibleSet.has(e.source) || !visibleSet.has(e.target)) continue;
        nextEdges.push(e);
        bump(e.source, e.target); bump(e.target, e.source);
      }
      set_active(activeClaims, nextEdges, seeds);
    } else {
      const linked = new Set();
      for (const e of data.edges) {
        if (e.kind !== 'related') continue;
        if (!claimById.has(e.source) || !claimById.has(e.target)) continue;
        linked.add(e.source); linked.add(e.target);
      }
      const active = activeClaims.filter((c) => linked.has(c.id));
      visibleClaims = active;
      const activeSet = new Set(active.map((c) => c.id));
      for (const e of data.edges) {
        if (e.kind !== 'related') continue;
        if (activeSet.has(e.source) && activeSet.has(e.target)) {
          nextEdges.push(e);
          bump(e.source, e.target); bump(e.target, e.source);
        }
      }
      set_active(active, nextEdges);
    }
    $('#graph-sub').textContent = mode === 'topics'
      ? `显示 ${nodes.length} claim · ${edges.length} related 边 · ${topicCounts.size} 个主题`
      : `显示 ${nodes.length} 节点 · ${edges.length} 边（全库 ${data.counts.claims} claim · ${data.counts.notes} 笔记 · related ${data.counts.edgesRelated} 条）`;
    // a focused node that got filtered out must not leave a lingering ring
    if (focusId && !nodeById.has(focusId)) focusId = null;
    updateFocusChip();
    // search locate: only when the keyword itself changed (not on checkbox/tag tweaks)
    const qNow = state.q.trim();
    if (qNow !== lastQ) {
      lastQ = qNow;
      pulseSet.clear();
      if (qNow && visibleClaims.length > 0 && visibleClaims.length <= 5) {
        flyToNodes(new Set(visibleClaims.map((c) => c.id)));
        const t0 = performance.now();
        for (const c of visibleClaims) pulseSet.set(c.id, t0);
        animUntil = t0 + 1600;
        kick(0);
      }
    }
    kick(0.45);
  }

  // note path per claim id (claims may lack a note)
  const claimIdNote = new Map();
  for (const e of data.edges) {
    if (e.kind === 'note') {
      const claim = claimById.get(e.target);
      if (claim) claimIdNote.set(claim.id, e.source);
    }
  }

  function set_active(activeNodes, activeEdges, seedById = null) {
    const deg = new Map();
    for (const e of activeEdges) {
      deg.set(e.source, (deg.get(e.source) ?? 0) + 1);
      deg.set(e.target, (deg.get(e.target) ?? 0) + 1);
    }
    const w = canvas.clientWidth || 900;
    const h = canvas.clientHeight || 500;
    const noteIds = activeNodes.filter((n) => n.kind === 'note').map((n) => n.id);
    const R = Math.max(120, Math.min(560, 62 * Math.sqrt(Math.max(1, noteIds.length))));
    const placed = new Map();
    noteIds.forEach((id, i) => {
      const a = (i / Math.max(1, noteIds.length)) * Math.PI * 2;
      placed.set(id, { x: Math.cos(a) * R, y: Math.sin(a) * R });
    });
    nodes = activeNodes.map((meta) => {
      let seed;
      if (seedById?.has(meta.id)) seed = seedById.get(meta.id);
      else if (placed.has(meta.id)) seed = placed.get(meta.id);
      else {
        const noteId = claimIdNote.get(meta.id);
        const anchor = noteId && placed.get(noteId);
        seed = anchor
          ? { x: anchor.x + (Math.random() - 0.5) * 90, y: anchor.y + (Math.random() - 0.5) * 90 }
          : { x: (Math.random() - 0.5) * w * 0.8, y: (Math.random() - 0.5) * h * 0.8 };
      }
      const p = ensurePos(meta.id, seed.x, seed.y);
      const d = deg.get(meta.id) ?? 0;
      return { ...meta, ...p, deg: d, r: meta.kind === 'note' ? 6 : 3.5 + Math.min(d, 10) * 0.55 };
    });
    edges = activeEdges;
    nodeById = new Map(nodes.map((n) => [n.id, n]));
  }

  let nodeById = new Map();

  const chip = $('#graph-focus-chip');
  const chipLabel = $('#graph-focus-label');
  const updateFocusChip = () => {
    const node = focusId ? nodeById.get(focusId) : null;
    if (!node) { chip.hidden = true; return; }
    const label = node.label ?? node.id;
    chipLabel.textContent = `聚焦中：${label.length > 20 ? `${label.slice(0, 20)}…` : label} · Esc 退出`;
    chip.hidden = false;
  };

  // ease the camera so the given nodes fill the viewport (search locate)
  function flyToNodes(idSet, { minZoom = 1.2, maxZoom = 2.4 } = {}) {
    const pts = [];
    for (const id of idSet) {
      const n = nodeById.get(id);
      if (n) pts.push(n);
    }
    if (!pts.length) return;
    let minX = Infinity; let minY = Infinity; let maxX = -Infinity; let maxY = -Infinity;
    for (const n of pts) {
      if (n.x < minX) minX = n.x; if (n.x > maxX) maxX = n.x;
      if (n.y < minY) minY = n.y; if (n.y > maxY) maxY = n.y;
    }
    const w = canvas.clientWidth || 900;
    const h = canvas.clientHeight || 500;
    const bw = Math.max(50, maxX - minX);
    const bh = Math.max(50, maxY - minY);
    const z = Math.min(maxZoom, Math.max(minZoom, Math.min((w - 80) / bw, (h - 80) / bh)));
    view.target = { zoom: z, panX: (-(minX + maxX) / 2) * z, panY: (-(minY + maxY) / 2) * z };
    view.autoFit = false;
    kick(0);
  }

  // ---- simulation ----
  function tick() {
    const n = nodes.length;
    const repulsion = mode === 'hubs' ? 3400 : 2600;
    for (let i = 0; i < n; i += 1) {
      const a = nodes[i];
      for (let j = i + 1; j < n; j += 1) {
        const b = nodes[j];
        let dx = a.x - b.x; let dy = a.y - b.y;
        let d2 = dx * dx + dy * dy;
        if (d2 < 1) { dx = Math.random() - 0.5; dy = Math.random() - 0.5; d2 = 1; }
        if (d2 > 640000) continue; // cutoff: far pairs don't push
        const f = repulsion / d2;
        const d = Math.sqrt(d2);
        const fx = (dx / d) * f; const fy = (dy / d) * f;
        a.vx += fx; a.vy += fy;
        b.vx -= fx; b.vy -= fy;
      }
    }
    for (const e of edges) {
      const a = nodeById.get(e.source);
      const b = nodeById.get(e.target);
      if (!a || !b) continue;
      const target = e.kind === 'note' ? 110 : 150;
      const k = e.kind === 'note' ? 0.045 : 0.02;
      const dx = b.x - a.x; const dy = b.y - a.y;
      const d = Math.sqrt(dx * dx + dy * dy) || 1;
      const f = (d - target) * k;
      const fx = (dx / d) * f; const fy = (dy / d) * f;
      a.vx += fx; a.vy += fy;
      b.vx -= fx; b.vy -= fy;
    }
    for (const node of nodes) {
      const anchor = mode === 'topics' ? topicCentroids?.get(topicOfClaim.get(node.id)) : null;
      if (anchor) {
        node.vx += (anchor.x - node.x) * 0.01;
        node.vy += (anchor.y - node.y) * 0.01;
      } else {
        node.vx += -node.x * 0.0035;
        node.vy += -node.y * 0.0035;
      }
      if (dragNode === node.id) { node.vx = 0; node.vy = 0; continue; }
      node.vx *= 0.82; node.vy *= 0.82;
      node.x += node.vx * alpha;
      node.y += node.vy * alpha;
      const p = pos.get(node.id);
      if (p) { p.x = node.x; p.y = node.y; p.vx = node.vx; p.vy = node.vy; }
    }
    alpha *= 0.985;
    if (alpha < 0.02) alpha = 0;
  }

  function draw() {
    const dpr = window.devicePixelRatio || 1;
    const w = canvas.clientWidth;
    const h = canvas.clientHeight;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    // auto-fit while untouched
    if (view.autoFit && nodes.length) {
      let minX = Infinity; let minY = Infinity; let maxX = -Infinity; let maxY = -Infinity;
      for (const node of nodes) {
        if (node.x < minX) minX = node.x; if (node.x > maxX) maxX = node.x;
        if (node.y < minY) minY = node.y; if (node.y > maxY) maxY = node.y;
      }
      const bw = Math.max(50, maxX - minX); const bh = Math.max(50, maxY - minY);
      const z = Math.min(2.2, Math.max(0.25, Math.min((w - 80) / bw, (h - 80) / bh)));
      view.zoom = view.zoom * 0.9 + z * 0.1;
      view.panX = view.panX * 0.9 + (-(minX + maxX) / 2) * view.zoom * 0.1;
      view.panY = view.panY * 0.9 + (-(minY + maxY) / 2) * view.zoom * 0.1;
    }

    // ease toward an explicit camera target (fly-to from search locate); human input clears it
    if (!view.autoFit && view.target) {
      const t = view.target;
      view.zoom = view.zoom * 0.85 + t.zoom * 0.15;
      view.panX = view.panX * 0.85 + t.panX * 0.15;
      view.panY = view.panY * 0.85 + t.panY * 0.15;
      if (Math.abs(view.zoom - t.zoom) < 0.01 && Math.hypot(view.panX - t.panX, view.panY - t.panY) < 2) view.target = null;
      else kick(0); // not settled yet: keep redrawing
    }

    ctx.translate(w / 2 + view.panX, h / 2 + view.panY);
    ctx.scale(view.zoom, view.zoom);

    const focusSet = new Set();
    if (hoverId) focusSet.add(hoverId);
    if (focusId) focusSet.add(focusId);
    const highlight = (id) => (hoverId || focusId) && focusSet.has(id);
    const isNeighbor = (id) => (hoverId || focusId) && neighbors.get(hoverId ?? focusId)?.has(id);
    const dimming = Boolean(hoverId || focusId);

    // edges
    for (const e of edges) {
      const a = pos.get(e.source); const b = pos.get(e.target);
      if (!a || !b) continue;
      const activeEdge = (hoverId || focusId) && (e.source === (hoverId ?? focusId) || e.target === (hoverId ?? focusId));
      ctx.globalAlpha = dimming ? (activeEdge ? 0.9 : 0.08) : (e.kind === 'related' ? 0.55 : 0.4);
      ctx.strokeStyle = e.kind === 'related' ? cssVar('--brand') : cssVar('--border') || '#8888';
      ctx.lineWidth = activeEdge ? 1.8 : (e.kind === 'related' ? 1.2 : 1);
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
      ctx.stroke();
    }
    ctx.globalAlpha = 1;

    // nodes
    ctx.font = '11px var(--font-ui, sans-serif)';
    const showLabels = view.zoom >= 1.9;
    for (const node of nodes) {
      const dim = dimming && !highlight(node.id) && !isNeighbor(node.id);
      ctx.globalAlpha = dim ? 0.15 : 1;
      if (node.kind === 'note') {
        const s = node.r + 4;
        ctx.fillStyle = cssVar('--surface');
        ctx.strokeStyle = cssVar('--brand');
        ctx.lineWidth = 1.4;
        ctx.beginPath();
        ctx.moveTo(node.x, node.y - s);
        ctx.lineTo(node.x + s, node.y);
        ctx.lineTo(node.x, node.y + s);
        ctx.lineTo(node.x - s, node.y);
        ctx.closePath();
        ctx.fill();
        ctx.stroke();
      } else {
        ctx.fillStyle = statusColor(node.status);
        ctx.beginPath();
        ctx.arc(node.x, node.y, node.r, 0, Math.PI * 2);
        ctx.fill();
      }
      // due-for-review marker: a neutral dashed ring, no status judgement
      if (node.kind === 'claim' && node.review_due && state.meta?.today && node.review_due <= state.meta.today) {
        ctx.strokeStyle = cssVar('--text-muted');
        ctx.lineWidth = 1.3;
        ctx.setLineDash([3, 3]);
        ctx.beginPath();
        ctx.arc(node.x, node.y, node.r + 3.5, 0, Math.PI * 2);
        ctx.stroke();
        ctx.setLineDash([]);
      }
      // sticky focus ring
      if (focusId === node.id) {
        ctx.strokeStyle = cssVar('--brand');
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.arc(node.x, node.y, node.r + 5, 0, Math.PI * 2);
        ctx.stroke();
      }
      const label = node.kind === 'note' ? node.label : node.title ?? node.label;
      const wantLabel = node.kind === 'note' || showLabels || node.id === hoverId || (dimming && isNeighbor(node.id));
      if (wantLabel) {
        ctx.globalAlpha = dim ? 0.2 : (node.kind === 'note' ? 0.95 : 0.85);
        ctx.fillStyle = cssVar('--text-muted');
        ctx.textAlign = 'center';
        const text = label.length > 26 ? `${label.slice(0, 25)}…` : label;
        ctx.fillText(text, node.x, node.y + node.r + (node.kind === 'note' ? 16 : 11));
      }
      // search-hit pulse: an expanding ring, then gone
      if (pulseSet.has(node.id)) {
        const t = (performance.now() - pulseSet.get(node.id)) / 1600;
        if (t >= 1) pulseSet.delete(node.id);
        else {
          ctx.globalAlpha = (1 - t) * 0.8;
          ctx.strokeStyle = cssVar('--brand');
          ctx.lineWidth = 1.5;
          ctx.beginPath();
          ctx.arc(node.x, node.y, node.r + 4 + t * 14, 0, Math.PI * 2);
          ctx.stroke();
        }
      }
    }
    // topic centroid labels (恒显示, drawn on top so clusters stay readable)
    if (mode === 'topics' && topicCentroids?.size) {
      ctx.globalAlpha = 0.6;
      ctx.fillStyle = cssVar('--text-muted');
      ctx.textAlign = 'center';
      ctx.font = '12px var(--font-ui, sans-serif)';
      for (const [topic, c] of topicCentroids) {
        ctx.fillText(`${topic} · ${topicCounts.get(topic) ?? 0}`, c.x, c.y);
      }
    }
    ctx.globalAlpha = 1;
  }

  function loop() {
    raf = 0;
    if (alpha > 0) tick();
    draw();
    if (alpha > 0 || performance.now() < animUntil) kick(0);
  }

  function kick(initialAlpha) {
    if (initialAlpha > alpha) alpha = initialAlpha;
    if (!raf) raf = requestAnimationFrame(loop);
  }
  function pause() {
    if (raf) cancelAnimationFrame(raf);
    raf = 0;
    alpha = 0;
    animUntil = 0;
    pulseSet.clear();
  }

  // ---- interaction ----
  const toWorld = (event) => {
    const rect = canvas.getBoundingClientRect();
    const sx = event.clientX - rect.left - (rect.width / 2 + view.panX);
    const sy = event.clientY - rect.top - (rect.height / 2 + view.panY);
    return { x: sx / view.zoom, y: sy / view.zoom };
  };
  function pick(event) {
    const { x, y } = toWorld(event);
    let best = null; let bestD = Infinity;
    for (const node of nodes) {
      const d = Math.hypot(node.x - x, node.y - y);
      const hit = node.r + (node.kind === 'note' ? 6 : 5);
      if (d < hit && d < bestD) { best = node; bestD = d; }
    }
    return best;
  }

  canvas.addEventListener('mousemove', (event) => {
    mouse = { x: event.clientX, y: event.clientY, inside: true };
    if (dragNode) {
      const node = nodes.find((n) => n.id === dragNode);
      if (node) {
        const w = toWorld(event);
        node.x = w.x; node.y = w.y;
        const p = pos.get(node.id);
        if (p) { p.x = w.x; p.y = w.y; }
        kick(0.3);
      }
      return;
    }
    if (panning) {
      view.panX = panning.panX + (event.clientX - panning.x);
      view.panY = panning.panY + (event.clientY - panning.y);
      view.autoFit = false;
      kick(0);
      return;
    }
    const hit = pick(event);
    const changed = (hit?.id ?? null) !== hoverId;
    hoverId = hit?.id ?? null;
    if (hoverId) {
      const node = hit;
      const lines = node.kind === 'note'
        ? [`<b>${esc(node.label)}</b>`, `<span class="field-hint">笔记 · ${node.deg} 条边</span>`]
        : [`<b>${esc(node.label)}</b>`,
          `<span class="badge badge-status-${esc(node.status)}">${esc(node.status)}</span> <span class="badge badge-stance">${esc(node.stance)}</span>`,
          node.tags?.length ? `<span class="field-hint">${esc(node.tags.join(' · '))}</span>` : ''];
      tooltip.innerHTML = lines.filter(Boolean).join('<br>');
      tooltip.hidden = false;
      const rect = wrap.getBoundingClientRect();
      const tx = Math.min(event.clientX - rect.left + 14, rect.width - 280);
      const ty = Math.min(event.clientY - rect.top + 14, rect.height - 90);
      tooltip.style.left = `${Math.max(8, tx)}px`;
      tooltip.style.top = `${Math.max(8, ty)}px`;
      canvas.style.cursor = 'pointer';
    } else {
      tooltip.hidden = true;
      canvas.style.cursor = 'default';
    }
    if (changed) kick(0);
  });
  canvas.addEventListener('mouseleave', () => {
    mouse.inside = false;
    hoverId = null;
    tooltip.hidden = true;
    kick(0);
  });
  let downXY = null; // to distinguish a click from a drag
  canvas.addEventListener('mousedown', (event) => {
    if (event.button !== 0) return; // non-primary buttons never drag/pan (right button = focus)
    downXY = { x: event.clientX, y: event.clientY };
    const hit = pick(event);
    if (hit) {
      dragNode = hit.id;
      view.autoFit = false;
      view.target = null;
    } else {
      panning = { x: event.clientX, y: event.clientY, panX: view.panX, panY: view.panY };
      view.target = null;
    }
    kick(0.15);
  });
  const onWindowUp = (event) => {
    if (dragNode) {
      dragNode = null;
      kick(0.2);
      return;
    }
    if (panning) {
      const moved = Math.hypot(event.clientX - panning.x, event.clientY - panning.y);
      panning = null;
      if (moved < 4) {
        // plain click on background: clear sticky focus
        if (focusId) { focusId = null; updateFocusChip(); kick(0.2); }
      }
    }
  };
  window.addEventListener('mouseup', onWindowUp);
  canvas.addEventListener('contextmenu', (event) => {
    event.preventDefault();
    const hit = pick(event);
    if (!hit) return;
    focusId = focusId === hit.id ? null : hit.id;
    updateFocusChip();
    kick(0.2);
  });
  canvas.addEventListener('dblclick', (event) => {
    const hit = pick(event);
    if (!hit || hit.kind !== 'note' || !hit.path) return;
    location.hash = `#/note/${encodeURIComponent(hit.path)}`;
  });
  canvas.addEventListener('click', (event) => {
    if (event.target !== canvas) return;
    // ignore the click that ends a node drag / pan
    if (downXY && Math.hypot(event.clientX - downXY.x, event.clientY - downXY.y) > 4) return;
    const hit = pick(event);
    if (!hit) return;
    if (hit.kind === 'claim') {
      location.hash = `#/claim/${encodeURIComponent(hit.id)}`;
    } else {
      focusId = focusId === hit.id ? null : hit.id;
      updateFocusChip();
      kick(0.2);
    }
  });
  canvas.addEventListener('wheel', (event) => {
    event.preventDefault();
    const rect = canvas.getBoundingClientRect();
    const mx = event.clientX - rect.left - rect.width / 2;
    const my = event.clientY - rect.top - rect.height / 2;
    const factor = event.deltaY < 0 ? 1.12 : 1 / 1.12;
    const next = Math.min(6, Math.max(0.2, view.zoom * factor));
    const applied = next / view.zoom;
    view.panX = mx - (mx - view.panX) * applied;
    view.panY = my - (my - view.panY) * applied;
    view.zoom = next;
    view.autoFit = false;
    view.target = null;
    kick(0);
  }, { passive: false });

  const onKeyDown = (event) => {
    if ((location.hash || '#/queue') !== '#/graph') return;
    if (event.key !== 'Escape') return;
    const el = event.target;
    if (el instanceof HTMLElement && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT')) return;
    if (focusId) { focusId = null; updateFocusChip(); kick(0.2); }
  };
  window.addEventListener('keydown', onKeyDown);

  $('#graph-mode').addEventListener('change', (event) => {
    mode = event.target.value;
    graphMode = mode;
    focusId = null;
    updateFocusChip();
    refilter();
  });
  $('#graph-relayout').addEventListener('click', () => {
    pos.clear();
    view = { zoom: 1, panX: 0, panY: 0, autoFit: true, target: null };
    refilter();
  });
  $('#graph-focus-close').addEventListener('click', () => {
    focusId = null;
    updateFocusChip();
    kick(0.2);
  });
  $('#graph-export').addEventListener('click', () => {
    // composite onto an opaque canvas first: the live canvas background is transparent
    const out = document.createElement('canvas');
    out.width = canvas.width;
    out.height = canvas.height;
    const octx = out.getContext('2d');
    octx.fillStyle = cssVar('--surface') || '#ffffff';
    octx.fillRect(0, 0, out.width, out.height);
    octx.drawImage(canvas, 0, 0);
    out.toBlob((blob) => {
      if (!blob) return;
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `knowledgeanchor-graph-${state.meta?.today ?? new Date().toISOString().slice(0, 10)}.png`;
      a.click();
      URL.revokeObjectURL(a.href);
    }, 'image/png');
  });

  graphRuntime = {
    canvas,
    pause,
    refilter,
    onWindowUp,
    onKeyDown,
  };
  resize();
  refilter();
}

// ---------------------------------------------------------------- router --

let lastHash = location.hash || '#/materials';
let visitedNavigation = false;
let pendingScroll = null;
let renderVersion = 0;
const contexts = new Map();
function rememberContext(hash = lastHash) {
  contexts.set(hash, { q: state.q, statuses: [...state.statuses], activeTag: state.activeTag,
    materialCategory: state.materialCategory, resultType: state.resultType, queueView: state.queueView, scroll: window.scrollY });
}
function restoreScroll() {
  if (pendingScroll === null) return;
  const top = pendingScroll; pendingScroll = null;
  requestAnimationFrame(() => window.scrollTo({ top, behavior: 'instant' }));
}
function confirmDiscard(action) {
  if (!state.dirty) { action(); return; }
  if (document.querySelector('#discard-dialog')) return;
  const dialog = document.createElement('dialog'); dialog.id = 'discard-dialog'; dialog.className = 'discard-dialog';
  dialog.innerHTML = '<h2>还有未保存的内容</h2><p>离开会丢失这些修改。你也可以继续编辑。</p><div class="card-actions"><button type="button" class="btn btn-primary" data-keep>继续编辑</button><button type="button" class="btn" data-leave>放弃修改并离开</button></div>';
  document.body.append(dialog);
  dialog.querySelector('[data-keep]').onclick = () => dialog.close();
  dialog.querySelector('[data-leave]').onclick = () => { state.dirty = false; dialog.close(); action(); };
  dialog.addEventListener('close', () => dialog.remove()); dialog.showModal();
}
function watchForm(form) {
  const fingerprint = () => JSON.stringify([...form.querySelectorAll('input,select,textarea')].map((el) => [el.id, el.className, el.value]));
  const initial = fingerprint();
  const update = () => { state.dirty = fingerprint() !== initial; };
  form.addEventListener('input', update); form.addEventListener('change', update);
  form.addEventListener('click', () => setTimeout(update, 0));
}

async function renderMain() {
  graphRuntime?.pause();
  const version = ++renderVersion;
  const hash = location.hash || '#/materials';
  const isDetail = hash.startsWith('#/claim/') || hash.startsWith('#/note/') || hash === '#/new';
  document.body.classList.toggle('detail-view', isDetail);
  if (isDetail) { closeDrawer(); $('#sidebar').classList.add('hidden'); }
  const navName = hash.startsWith('#/note/') || hash === '#/materials' ? 'materials' : hash.startsWith('#/claim/') || hash === '#/new' || hash === '#/claims' ? 'claims' : hash === '#/graph' ? 'graph' : hash === '#/share' ? 'share' : 'queue';
  document.querySelectorAll('.nav a[data-nav]').forEach((a) => a.classList.toggle('active', a.dataset.nav === navName));
  if (hash.startsWith('#/claim/')) await renderDetail(decodeURIComponent(hash.slice(8)));
  else if (hash.startsWith('#/note/')) await renderNote(decodeURIComponent(hash.slice(7)));
  else if (hash === '#/new') renderNew();
  else if (hash === '#/graph') {
    if (isMobile()) $('#main').innerHTML = '<div class="empty-state">图谱视图暂未适配移动端，请在桌面查看。</div>';
    else renderGraph();
  } else if (hash === '#/claims') renderClaims();
  else if (hash === '#/share') await renderShare();
  else if (hash === '#/queue') await renderQueue();
  else await renderMaterials();
  if (version === renderVersion) restoreScroll();
}
function render() {
  if (!state.loaded) return;
  const hash = location.hash || '#/materials';
  if (!hash.startsWith('#/note/') && !hash.startsWith('#/claim/') && hash !== '#/new') renderSidebar();
  renderMain();
}

async function init() {
  applyTheme(document.documentElement.dataset.theme || 'light');
  $('#theme-toggle').onclick = () => applyTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark');
  $('#search-toggle').onclick = () => setSearchOpen(!$('.topbar').classList.contains('search-open'));
  $('#filter-toggle').onclick = toggleDrawer;
  $('#drawer-overlay').onclick = closeDrawer;
  $('#refresh-data').onclick = () => confirmDiscard(async () => { try { await refresh(); toast('已重新读取文件。'); } catch (e) { toast(e.message); } });
  document.addEventListener('keydown', (event) => { if (event.key === 'Escape') { closeDrawer(); setSearchOpen(false); } });
  MOBILE_QUERY.addEventListener('change', () => { closeDrawer(); setSearchOpen(false); });
  let searchTimer;
  $('#search').addEventListener('input', (event) => {
    if (state.dirty || location.hash.startsWith('#/claim/') || location.hash.startsWith('#/note/') || location.hash === '#/new') return;
    state.q = event.target.value;
    pendingScroll = null;
    clearTimeout(searchTimer); searchTimer = setTimeout(renderMain, 180);
  });
  document.addEventListener('click', (event) => {
    const a = event.target.closest('a[href]');
    if (!a) return;
    if (state.dirty && a.target !== '_blank' && a.getAttribute('href') !== location.hash) {
      event.preventDefault(); event.stopPropagation();
      confirmDiscard(() => { rememberContext(); if (a.target === '_blank') window.open(a.href, '_blank', 'noopener'); else location.href = a.href; });
      return;
    }
    rememberContext();
  }, true);
  window.addEventListener('scroll', () => {
    const saved = contexts.get(lastHash);
    if (saved) saved.scroll = window.scrollY;
  }, { passive: true });
  window.addEventListener('beforeunload', (event) => { if (state.dirty) { event.preventDefault(); event.returnValue = ''; } });
  window.addEventListener('hashchange', () => {
    const next = location.hash || '#/materials';
    if (state.dirty) {
      history.replaceState(null, '', lastHash);
      confirmDiscard(() => { location.hash = next; });
      return;
    }
    visitedNavigation = true;
    const saved = contexts.get(next);
    if (saved) {
      state.q = saved.q; state.statuses = new Set(saved.statuses); state.activeTag = saved.activeTag;
      state.materialCategory = saved.materialCategory; state.resultType = saved.resultType; state.queueView = saved.queueView; pendingScroll = saved.scroll;
    } else { pendingScroll = null; window.scrollTo(0, 0); }
    lastHash = next;
    $('#search').value = state.q;
    state.expandedId = null; closeDrawer(); setSearchOpen(false); render();
  });
  try { await loadData(); } catch (error) {
    $('#main').innerHTML = '<div class="empty-state">加载失败：' + esc(error.message) + '<br>请确认网页服务正在运行。</div>'; return;
  }
  render();
}
init();
