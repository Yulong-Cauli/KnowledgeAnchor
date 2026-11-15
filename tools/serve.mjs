#!/usr/bin/env node
// KnowledgeAnchor local web UI server (docs/local/archive/ka-web-ui-design.md §3).
// Zero-dependency node:http. The filesystem stays the single source of truth:
// every request re-reads claims/, every write goes through handleWrite().
//   Usage: node tools/serve.mjs [--port 4780] [--host 127.0.0.1] [--readonly] [--data <dir>]
//   --readonly serves the same UI but rejects every write (PUT/POST) with 403.
//   Use it for the phone-facing instance so a tailnet device can only read.
//   --data points the server at another knowledge directory (default: data/
//   next to app/, same resolution as the CLI and MCP).
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  APP_ROOT,
  CLAIM_ID,
  MAX_ID_LENGTH,
  DATA_ROOT as DEFAULT_ROOT,
  buildIndex as indexAt,
  loadClaims as loadAt,
  loadClaimsFull as loadFullAt,
  serializeClaim,
  todayString,
  validateClaims as validateAt,
} from './lib/ka-lib.mjs';
import { addDays, reviewCounts } from '../web/review.mjs';
import { listNotes, searchCorpus, resolveResource, relatedClaims, claimSearchText } from './lib/materials.mjs';
import {
  MAX_IMPORT_UPLOAD,
  analyzeExport,
  applyImport,
  buildSharePackage,
  buildZip,
  planImport,
  stageImport,
  takeStaged,
  dropStaged,
  validateShareArchive,
  verifyPackageSelfContained,
} from './lib/ka-share.mjs';

const WEB_DIR = path.join(APP_ROOT, 'web');
const REVIEW_INTERVAL_DAYS = 90;
const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_PORT = 4780;
const EDITABLE_FIELDS = new Set([
  'title', 'scope', 'tags', 'note', 'paper', 'stance',
  'evidence', 'falsifiers', 'review_due', 'related', 'body',
]);

// ------------------------------------------------------------- helpers --

function parseArgs(argv) {
  const args = { host: DEFAULT_HOST, port: DEFAULT_PORT, readonly: false, data: DEFAULT_ROOT };
  for (let i = 2; i < argv.length; i += 1) {
    const arg = argv[i];
    const eq = arg.indexOf('=');
    const [rawKey, inlineValue] = eq === -1 ? [arg, null] : [arg.slice(0, eq), arg.slice(eq + 1)];
    if (rawKey === '--readonly' || rawKey === '--read-only') {
      args.readonly = true;
      continue;
    }
    if (rawKey !== '--port' && rawKey !== '--host' && rawKey !== '--data') {
      console.error(`ERROR: unknown option "${arg}"`);
      process.exit(2);
    }
    const value = inlineValue ?? argv[++i];
    if (value === undefined) {
      console.error(`ERROR: ${rawKey} needs a value`);
      process.exit(2);
    }
    if (rawKey === '--port') {
      const port = Number(value);
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        console.error(`ERROR: invalid port "${value}"`);
        process.exit(2);
      }
      args.port = port;
    } else if (rawKey === '--data') {
      args.data = path.resolve(value);
    } else {
      args.host = value;
    }
  }
  return args;
}

// Inject only the data root/clock for isolated HTTP tests; production uses the data/ directory.
export function createKnowledgeServer({ root = DEFAULT_ROOT, readonly = false, today = todayString } = {}) {
const ROOT = path.resolve(root);
const CLAIMS_DIR = path.join(ROOT, 'claims');
const args = { readonly };
const loadClaims = () => loadAt(ROOT);
const loadClaimsFull = () => loadFullAt(ROOT);
const validateClaims = (claims) => validateAt(claims, ROOT);
const buildIndex = (claims) => indexAt(claims, ROOT);
const versionOf = (text) => crypto.createHash('sha256').update(text).digest('hex');

function summaryOf(data, rel) {
  return {
    id: data.id,
    title: data.title,
    status: data.status,
    stance: data.stance,
    scope: data.scope,
    tags: data.tags ?? [],
    note: data.note ?? null,
    paper: data.paper ?? null,
    review_due: data.status === 'verified' ? null : data.review_due ?? null,
    path: rel,
  };
}

function fullCardOf(claim) {
  return { ...claim.data, body: claim.body, path: claim.rel, version: versionOf(claim.text ?? serializeClaim(claim)) };
}

// All write actions funnel through here (§9): a future auth layer only has
// to wrap this one function.
function handleWrite(actor, action, payload) {
  if (typeof actor !== 'string' || !actor.trim()) {
    return { status: 400, body: { error: 'actor is required for write operations' } };
  }
  const { claims, errors: loadErrors } = loadClaimsFull();
  if (loadErrors.length) {
    return { status: 400, body: { error: 'claims directory failed to load', details: loadErrors } };
  }
  switch (action) {
    case 'edit': return writeEdit(claims, payload);
    case 'create': return writeCreate(claims, payload);
    case 'sign': return writeSignoff(claims, payload);
    case 'reviewed': return writeReviewed(claims, payload);
    case 'postpone': return writePostpone(claims, payload);
    case 'today': return writeEdit(claims, { id: payload.id, patch: { review_due: today() } });
    default: return { status: 400, body: { error: `unknown write action "${action}"` } };
  }
}

function normalizeEvidence(value) {
  if (!Array.isArray(value)) return value;
  return value.map((item) => ({
    source: typeof item?.source === 'string' ? item.source : item?.source ?? null,
    locator: typeof item?.locator === 'string' ? item.locator : item?.locator ?? null,
    quote: typeof item?.quote === 'string' ? item.quote : item?.quote ?? null,
    relation: item?.relation,
  }));
}

function normalizeStringList(value) {
  if (!Array.isArray(value)) return value;
  const seen = new Set();
  const items = [];
  for (const entry of value) {
    const text = typeof entry === 'string' ? entry.trim() : entry;
    if (seen.has(text)) continue;
    seen.add(text);
    items.push(text);
  }
  return items;
}

// Apply an edit patch onto a parsed card; returns an error response or null.
function applyPatch(card, patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    return { status: 400, body: { error: 'patch must be an object' } };
  }
  for (const key of Object.keys(patch)) {
    if (!EDITABLE_FIELDS.has(key)) {
      return { status: 400, body: { error: `field "${key}" is not editable` } };
    }
  }
  const data = { ...card.data };
  for (const [key, value] of Object.entries(patch)) {
    if (key === 'body') continue;
    if (key === 'evidence') data.evidence = normalizeEvidence(value);
    else if (key === 'falsifiers') data.falsifiers = value;
    else if (key === 'tags' || key === 'related') data[key] = normalizeStringList(value);
    else if ((key === 'note' || key === 'review_due') && (value === '' || value === null)) delete data[key];
    else data[key] = value;
  }
  card.data = data;
  if (patch.body !== undefined) card.body = String(patch.body);
  return null;
}

function validateWholeSet(claims, targetRel, newData) {
  const hypothetical = claims.map((claim) =>
    claim.rel === targetRel ? { file: claim.file, rel: claim.rel, data: newData } : { file: claim.file, rel: claim.rel, data: claim.data }
  );
  if (!claims.some((claim) => claim.rel === targetRel)) {
    hypothetical.push({ file: path.join(ROOT, targetRel), rel: targetRel, data: newData });
  }
  return validateClaims(hypothetical);
}

// Atomic write + index rebuild. Runs inside the write queue.
function commitClaim(card, creating = false) {
  let content;
  try { content = serializeClaim(card); }
  catch (error) { throw Object.assign(new Error(`无法保存：${error.message}`), { statusCode: 400 }); }
  const target = card.file ?? path.join(CLAIMS_DIR, `${card.data.id}.md`);
  const tmp = `${target}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tmp, content, { encoding: 'utf8', flag: 'wx' });
    if (creating) fs.linkSync(tmp, target); // fails atomically if a file appeared
    else {
      if (card.text !== undefined && fs.readFileSync(target, 'utf8') !== card.text) {
        throw Object.assign(new Error('文件已被其他编辑器修改，请重新读取后合并。'), { statusCode: 409 });
      }
      fs.renameSync(tmp, target);
    }
  } finally { fs.rmSync(tmp, { force: true }); }
  card.text = content;
  try {
    const loaded = loadClaims();
    if (loaded.errors.length) throw new Error(loaded.errors.join('; '));
    buildIndex(loaded.claims);
  } catch (error) {
    throw Object.assign(new Error(`卡片已写入，但索引重建失败：${error.message}。请运行 node tools/ka.mjs index；不要重复创建。`), { statusCode: 500 });
  }
  return content;
}

function writeEdit(claims, { id, patch, version }) {
  const card = claims.find((claim) => claim.data.id === id);
  if (!card) return { status: 404, body: { error: `claim not found: ${id}` } };
  if (card.data.status !== 'asserted') {
    return { status: 403, body: { error: `claim ${id} is ${card.data.status} and read-only` } };
  }
  if (version && version !== versionOf(card.text)) return { status: 409, body: { error: '文件已被其他编辑器修改，请重新读取后合并；当前输入已保留。' } };
  const patchError = applyPatch(card, patch);
  if (patchError) return patchError;
  const validationErrors = validateWholeSet(claims, card.rel, card.data);
  if (validationErrors.length) {
    return { status: 400, body: { error: 'validation failed, nothing written', details: validationErrors } };
  }
  commitClaim(card);
  return { status: 200, body: fullCardOf(card) };
}

function writeSignoff(claims, { id, version, by, at }) {
  const card = claims.find((claim) => claim.data.id === id);
  if (!card) return { status: 404, body: { error: '卡片不存在。' } };
  if (card.data.status !== 'asserted') return { status: 403, body: { error: '只有未签署的 asserted 卡片可以签署。' } };
  if (!version || version !== versionOf(card.text)) {
    return { status: 409, body: { error: '卡片已更新，请关闭窗口并重新读取后签署。' } };
  }
  const signer = typeof by === 'string' ? by.trim() : '';
  if (!signer || signer.length > 100 || /[\x00-\x1f\x7f]/u.test(signer)) {
    return { status: 400, body: { error: '请填写签署名，最多 100 个字符。' } };
  }
  card.data = { ...card.data, status: 'verified', signoff: { by: signer, at } };
  delete card.data.review_due;
  const errors = validateWholeSet(claims, card.rel, card.data);
  if (errors.length) return { status: 400, body: { error: '签署校验未通过。', details: errors } };
  commitClaim(card);
  return { status: 200, body: fullCardOf(card) };
}

function writeCreate(claims, payload) {
  const id = typeof payload.id === 'string' ? payload.id.trim() : '';
  if (!CLAIM_ID.test(id)) {
    return { status: 400, body: { error: 'id must be "claim-" plus a lowercase kebab-case slug' } };
  }
  if (id.length > MAX_ID_LENGTH) {
    return { status: 400, body: { error: `id must be at most ${MAX_ID_LENGTH} characters` } };
  }
  if (claims.some((claim) => claim.data.id === id)) {
    return { status: 409, body: { error: `claim id already exists: ${id}` } };
  }
  if (fs.existsSync(path.join(CLAIMS_DIR, `${id}.md`))) return { status: 409, body: { error: `目标文件已存在：${id}.md` } };
  const data = {
    id,
    title: payload.title ?? '',
    type: 'claim',
    status: 'asserted',
    scope: payload.scope ?? '',
    tags: normalizeStringList(payload.tags ?? []),
    stance: payload.stance ?? 'watch',
    evidence: normalizeEvidence(payload.evidence ?? []),
    signoff: null,
  };
  if (payload.falsifiers !== undefined) data.falsifiers = payload.falsifiers;
  if (payload.note !== undefined && payload.note !== '') data.note = typeof payload.note === 'string' ? payload.note.trim() : payload.note;
  if (typeof payload.paper === 'string' && payload.paper.trim()) data.paper = payload.paper.trim();
  if (payload.review_due !== '' && payload.review_due !== null) data.review_due = payload.review_due ?? addDays(today(), REVIEW_INTERVAL_DAYS);
  if (payload.related !== undefined) data.related = normalizeStringList(payload.related);
  const card = { data, body: String(payload.body ?? ''), fields: new Map(), tail: undefined };
  const validationErrors = validateWholeSet(claims, `claims/${id}.md`, data);
  if (validationErrors.length) {
    return { status: 400, body: { error: 'validation failed, nothing written', details: validationErrors } };
  }
  commitClaim(card, true);
  return { status: 201, body: { ...data, body: card.body, path: `claims/${id}.md` } };
}

function writeReviewed(claims, { id }) {
  const card = claims.find((claim) => claim.data.id === id);
  if (!card) return { status: 404, body: { error: `claim not found: ${id}` } };
  if (card.data.status !== 'asserted') {
    return { status: 403, body: { error: `claim ${id} is ${card.data.status} and read-only` } };
  }
  card.data = { ...card.data, review_due: addDays(today(), REVIEW_INTERVAL_DAYS) };
  const errors = validateWholeSet(claims, card.rel, card.data);
  if (errors.length) return { status: 400, body: { error: 'validation failed, nothing written', details: errors } };
  commitClaim(card);
  return { status: 200, body: fullCardOf(card) };
}

function writePostpone(claims, { id, days }) {
  const card = claims.find((claim) => claim.data.id === id);
  if (!card) return { status: 404, body: { error: `claim not found: ${id}` } };
  if (card.data.status !== 'asserted') {
    return { status: 403, body: { error: `claim ${id} is ${card.data.status} and read-only` } };
  }
  const count = Number(days);
  if (!Number.isInteger(count) || count < 1 || count > 365) {
    return { status: 400, body: { error: 'days must be an integer between 1 and 365' } };
  }
  card.data = { ...card.data, review_due: addDays(today(), count) };
  const errors = validateWholeSet(claims, card.rel, card.data);
  if (errors.length) return { status: 400, body: { error: 'validation failed, nothing written', details: errors } };
  commitClaim(card);
  return { status: 200, body: fullCardOf(card) };
}

// ------------------------------------------------------------- routing --

function sendJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(payload);
}

function sendError(res, status, error, details) {
  sendJson(res, status, details ? { error, details } : { error });
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 5 * 1024 * 1024) {
        reject(Object.assign(new Error('request body too large'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) {
        resolve({});
        return;
      }
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('expected an object');
        resolve(body);
      } catch {
        reject(Object.assign(new Error('request body is not valid JSON'), { statusCode: 400 }));
      }
    });
    req.on('error', reject);
  });
}

// Binary upload for share packages (the browser sends the raw file bytes).
function readRawBody(req, limitBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limitBytes) {
        reject(Object.assign(new Error('request body too large'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

// ------------------------------------------------------ share (export/import) --

function claimTitleOf(text) {
  return text.match(/^title:\s*(.*)$/m)?.[1]?.replace(/^["']|["']$/g, '') ?? '';
}

function listShareCandidates() {
  const notes = listNotes(ROOT).map((n) => ({ path: n.path, title: n.title, category: n.category, kind: n.kind }));
  const { claims, errors } = loadClaimsFull();
  if (errors.length) return { errors };
  return {
    errors: [],
    notes,
    claims: claims.map((c) => ({ id: c.data.id, title: c.data.title, status: c.data.status, stance: c.data.stance, tags: c.data.tags ?? [] })),
  };
}

function uniqueExportPath(directory, base, extension) {
  const stamp = today().replaceAll('-', '');
  const time = new Date();
  const clock = `${String(time.getHours()).padStart(2, '0')}${String(time.getMinutes()).padStart(2, '0')}${String(time.getSeconds()).padStart(2, '0')}`;
  let candidate = `${base}-${stamp}-${clock}${extension}`;
  for (let n = 2; fs.existsSync(path.join(directory, candidate)); n += 1) {
    candidate = `${base}-${stamp}-${clock}-${n}${extension}`;
  }
  return candidate;
}

function handleShareExport(payload) {
  const selection = {
    notes: Array.isArray(payload.notes) ? payload.notes.filter((n) => typeof n === 'string') : [],
    claims: Array.isArray(payload.claims) ? payload.claims.filter((c) => typeof c === 'string') : [],
    extraNotes: Array.isArray(payload.extraNotes) ? payload.extraNotes.filter((n) => typeof n === 'string') : [],
    extraClaims: Array.isArray(payload.extraClaims) ? payload.extraClaims.filter((c) => typeof c === 'string') : [],
    evidence: Array.isArray(payload.evidence) ? payload.evidence.filter((n) => typeof n === 'string') : [],
  };
  if (!selection.notes.length && !selection.claims.length) {
    return { status: 400, body: { error: '请至少勾选一条笔记或一个 Claim。' } };
  }
  const built = buildSharePackage(ROOT, selection);
  if (built.error) return { status: 400, body: { error: built.error } };
  const zip = buildZip(built.entries);
  const reopened = validateShareArchive(zip);
  if (reopened.errors?.length) {
    return { status: 500, body: { error: '导出包未通过导入端自检，已取消保存。', details: reopened.errors } };
  }
  const dependencyProblems = verifyPackageSelfContained(reopened.files);
  if (dependencyProblems.length) {
    return { status: 500, body: { error: '导出包依赖自检未通过，已取消保存。', details: dependencyProblems } };
  }
  const exportsDir = path.join(ROOT, 'exports');
  fs.mkdirSync(exportsDir, { recursive: true });
  const filename = uniqueExportPath(exportsDir, 'ka-share', '.ka');
  const target = path.join(exportsDir, filename);
  const tmp = `${target}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tmp, zip, { flag: 'wx' });
    fs.renameSync(tmp, target);
  } catch (error) {
    fs.rmSync(tmp, { force: true });
    return { status: 500, body: { error: `保存分享包失败: ${error.message}` } };
  }
  return {
    status: 200,
    body: {
      file: filename,
      path: target,
      bytes: zip.length,
      items: built.items.length,
      files: built.manifest.files.length,
      pending: built.pending,
      warnings: built.warnings,
    },
  };
}

function shareImportPreview(buffer) {
  const checked = validateShareArchive(buffer);
  if (checked.errors?.length) return { status: 400, body: { error: '分享包校验未通过，整包拒绝。', details: checked.errors } };
  const { claims, errors } = loadClaimsFull();
  if (errors.length) return { status: 400, body: { error: '当前 claims 目录无法读取，先修复后再导入。', details: errors } };
  const plan = planImport(ROOT, checked, claims);
  const stageId = stageImport(buffer);
  const items = checked.manifest.items.map((item) => ({
    ...item,
    title: item.type === 'claim' ? claimTitleOf(checked.files.find((f) => f.name === item.path).data.toString('utf8')) : null,
  }));
  return {
    status: 200,
    body: {
      stageId,
      items,
      counts: { files: checked.manifest.files.length, add: plan.add.length, skip: plan.skip.length, conflict: plan.conflict.length, pending: plan.pending.length },
      plan,
    },
  };
}

function shareImportApply(payload) {
  const staged = takeStaged(payload.stageId);
  if (!staged) return { status: 404, body: { error: '没有找到这份待导入的分享包（可能已过期或已导入），请重新选择文件。' } };
  const checked = validateShareArchive(staged.buffer);
  if (checked.errors?.length) return { status: 400, body: { error: '分享包校验未通过。', details: checked.errors } };
  const { claims, errors } = loadClaimsFull();
  if (errors.length) return { status: 400, body: { error: '当前 claims 目录无法读取，先修复后再导入。', details: errors } };
  const result = applyImport(ROOT, checked, claims, { loadClaims: loadAt, buildIndex: indexAt });
  dropStaged(payload.stageId); // consumed: a repeat apply must not re-write
  const plan = result.plan;
  return {
    status: 200,
    body: {
      written: result.written,
      counts: { add: plan.add.length, skip: plan.skip.length, conflict: plan.conflict.length, pending: plan.pending.length },
      plan,
      indexError: result.indexError,
    },
  };
}

function getMeta() {
  const { claims, errors } = loadClaims();
  const counts = { asserted: 0, verified: 0, refuted: 0, stale: 0 };
  const tagCounts = new Map();
  const currentDay = today();
  for (const { data } of claims) {
    counts[data.status] = (counts[data.status] ?? 0) + 1;
    for (const tag of data.tags ?? []) tagCounts.set(tag, (tagCounts.get(tag) ?? 0) + 1);
  }
  const tags = [...tagCounts.entries()]
    .map(([tag, count]) => ({ tag, count }))
    .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag));
  const reviews = reviewCounts(claims.map((c) => c.data), currentDay);
  return { today: currentDay, total: claims.length, counts, tags, queue: reviews.today, reviews, errors, readonly: args.readonly };
}

function filterClaims(url) {
  const { claims, errors } = loadClaimsFull();
  const params = url.searchParams;
  const statuses = (params.get('status') ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  const stances = (params.get('stance') ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  const tag = (params.get('tag') ?? '').trim();
  const q = (params.get('q') ?? '').trim().toLowerCase();
  const sort = params.get('sort') ?? 'id';
  let rows = claims.map((c) => ({ ...summaryOf(c.data, c.rel), search_text: claimSearchText(c) }));
  if (statuses.length) rows = rows.filter((row) => statuses.includes(row.status));
  if (stances.length) rows = rows.filter((row) => stances.includes(row.stance));
  if (tag) rows = rows.filter((row) => (row.tags ?? []).includes(tag));
  if (q) {
    rows = rows.filter((row) => q.split(/\s+/u).every((word) => row.search_text.toLowerCase().includes(word)));
  }
  if (sort === 'due') {
    rows.sort((a, b) => {
      const dueA = a.review_due ?? '9999-99-99';
      const dueB = b.review_due ?? '9999-99-99';
      return dueA.localeCompare(dueB) || a.id.localeCompare(b.id);
    });
  } else {
    rows.sort((a, b) => a.id.localeCompare(b.id));
  }
  return { rows, errors };
}

// Graph payload for the 图谱 view (design doc §10): paper notes as hub nodes
// radiating their claims (status-colored), plus claim↔claim `related` edges.
// Purely derived from claim frontmatter — no filesystem reads.
function buildGraph() {
  const { claims, errors } = loadClaims();
  const nodes = new Map();
  const edges = [];
  const seenEdge = new Set();
  const addClaimNode = (data) => {
    nodes.set(data.id, {
      id: data.id,
      kind: 'claim',
      label: data.title,
      status: data.status,
      stance: data.stance,
      tags: data.tags ?? [],
      paper: data.paper ?? null,
      review_due: data.status === 'verified' ? null : data.review_due ?? null,
    });
  };
  for (const { data } of claims) {
    addClaimNode(data);
    if (data.note) {
      const notePath = data.note.split('#', 2)[0];
      const noteId = `note:${notePath}`;
      if (!nodes.has(noteId)) {
        nodes.set(noteId, {
          id: noteId,
          kind: 'note',
          label: notePath.replace(/^library\//, '').replace(/\.md$/, ''),
          path: notePath,
        });
      }
      const edgeKey = `n|${noteId}|${data.id}`;
      if (!seenEdge.has(edgeKey)) {
        seenEdge.add(edgeKey);
        edges.push({ source: noteId, target: data.id, kind: 'note' });
      }
    }
  }
  for (const { data } of claims) {
    for (const relId of data.related ?? []) {
      if (relId === data.id || !nodes.has(relId)) continue;
      const key = `r|${[data.id, relId].sort().join('|')}`;
      if (seenEdge.has(key)) continue;
      seenEdge.add(key);
      edges.push({ source: data.id, target: relId, kind: 'related' });
    }
  }
  const list = [...nodes.values()];
  const degree = new Map();
  for (const edge of edges) {
    for (const id of [edge.source, edge.target]) degree.set(id, (degree.get(id) ?? 0) + 1);
  }
  for (const node of list) node.degree = degree.get(node.id) ?? 0;
  return {
    nodes: list,
    edges,
    counts: {
      claims: list.filter((n) => n.kind === 'claim').length,
      notes: list.filter((n) => n.kind === 'note').length,
      edgesNote: edges.filter((e) => e.kind === 'note').length,
      edgesRelated: edges.filter((e) => e.kind === 'related').length,
    },
    errors,
  };
}

const MIME_TYPES = new Map([
  ['.html', 'text/html; charset=utf-8'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.mjs', 'text/javascript; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.json', 'application/json; charset=utf-8'],
  ['.webmanifest', 'application/manifest+json; charset=utf-8'],
  ['.svg', 'image/svg+xml'],
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'], ['.jpeg', 'image/jpeg'], ['.gif', 'image/gif'],
  ['.webp', 'image/webp'], ['.avif', 'image/avif'], ['.bmp', 'image/bmp'],
  ['.pdf', 'application/pdf'], ['.md', 'text/plain; charset=utf-8'],
  ['.woff2', 'font/woff2'], ['.woff', 'font/woff'], ['.ttf', 'font/ttf'],
  ['.ico', 'image/x-icon'],
]);

function serveStatic(res, urlPath) {
  const rel = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
  const abs = path.resolve(WEB_DIR, decodeURIComponent(rel));
  if (abs !== WEB_DIR && !abs.startsWith(`${WEB_DIR}${path.sep}`)) {
    sendError(res, 404, 'not found');
    return;
  }
  if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
    sendError(res, 404, 'not found');
    return;
  }
  if (!fs.realpathSync(abs).startsWith(`${fs.realpathSync(WEB_DIR)}${path.sep}`)) { sendError(res, 404, 'not found'); return; }
  const type = MIME_TYPES.get(path.extname(abs)) ?? 'application/octet-stream';
  res.writeHead(200, { 'content-type': type, 'cache-control': 'no-store' });
  res.end(fs.readFileSync(abs));
}

// ------------------------------------------------------------ dispatch --

async function handleApi(req, res, url) {
  const { pathname } = url;
  const method = req.method;
  if (method === 'GET' && (pathname === '/api/materials' || pathname === '/api/search')) {
    const notes = listNotes(ROOT);
    const { claims, errors } = loadClaimsFull();
    if (errors.length) { sendError(res, 500, 'claims directory failed to load', errors); return; }
    const results = searchCorpus(notes, claims, url.searchParams.get('q') ?? '');
    sendJson(res, 200, { ...results, categories: [...new Set(notes.map((n) => n.category))] });
    return;
  }
  if (method === 'GET' && pathname === '/api/resource') {
    const resolved = resolveResource(ROOT, url.searchParams.get('path'), ['library', 'claims', 'nightshift', 'experiments']);
    if (!resolved) { sendError(res, 404, 'resource not found in allowed directories'); return; }
    res.writeHead(200, { 'content-type': MIME_TYPES.get(path.extname(resolved.abs).toLowerCase()) ?? 'application/octet-stream',
      'cache-control': 'no-store', 'x-content-type-options': 'nosniff',
      'content-security-policy': "sandbox; default-src 'none'; style-src 'unsafe-inline'" });
    res.end(fs.readFileSync(resolved.abs));
    return;
  }

  if (method === 'GET' && pathname === '/api/share/list') {
    const candidates = listShareCandidates();
    if (candidates.errors?.length) { sendError(res, 500, 'claims directory failed to load', candidates.errors); return; }
    sendJson(res, 200, { notes: candidates.notes, claims: candidates.claims });
    return;
  }

  if (method === 'POST' && pathname === '/api/share/preview') {
    const body = await readJsonBody(req);
    const report = analyzeExport(ROOT, body);
    sendJson(res, 200, report);
    return;
  }

  if (method === 'POST' && pathname === '/api/share/export') {
    const body = await readJsonBody(req);
    const result = handleShareExport(body);
    sendJson(res, result.status, result.body);
    return;
  }

  if (method === 'POST' && pathname === '/api/share/import/preview') {
    const buffer = await readRawBody(req, MAX_IMPORT_UPLOAD);
    if (!buffer.length) { sendError(res, 400, '请求体为空，请选择要导入的 .ka / .zip 文件。'); return; }
    const result = shareImportPreview(buffer);
    sendJson(res, result.status, result.body);
    return;
  }

  if (method === 'POST' && pathname === '/api/share/import/apply') {
    const body = await readJsonBody(req);
    const result = shareImportApply(body);
    sendJson(res, result.status, result.body);
    return;
  }

  if (method === 'GET' && pathname === '/api/meta') {
    const meta = getMeta();
    if (meta.errors.length) sendError(res, 500, 'claims directory failed to load', meta.errors);
    else sendJson(res, 200, meta);
    return;
  }

  if (method === 'GET' && pathname === '/api/claims') {
    const { rows, errors } = filterClaims(url);
    if (errors.length) sendError(res, 500, 'claims directory failed to load', errors);
    else sendJson(res, 200, { claims: rows });
    return;
  }

  if (method === 'GET' && pathname === '/api/graph') {
    const graph = buildGraph();
    if (graph.errors.length) sendError(res, 500, 'claims directory failed to load', graph.errors);
    else sendJson(res, 200, { nodes: graph.nodes, edges: graph.edges, counts: graph.counts });
    return;
  }

  const claimMatch = pathname.match(/^\/api\/claims\/([^/]+)$/);
  if (claimMatch && method === 'GET') {
    const id = decodeURIComponent(claimMatch[1]);
    const { claims, errors } = loadClaimsFull();
    if (errors.length) {
      sendError(res, 500, 'claims directory failed to load', errors);
      return;
    }
    const claim = claims.find((entry) => entry.data.id === id);
    if (!claim) {
      sendError(res, 404, `claim not found: ${id}`);
      return;
    }
    sendJson(res, 200, fullCardOf(claim));
    return;
  }

  if (method === 'GET' && pathname === '/api/note') {
    const resolved = resolveResource(ROOT, url.searchParams.get('path') ?? '');
    if (!resolved || !resolved.rel.startsWith('library/') || !resolved.rel.endsWith('.md')) {
      sendError(res, 404, 'note not found under library/');
      return;
    }
    try {
      const content = fs.readFileSync(resolved.abs, 'utf8');
      const { claims, errors } = loadClaims();
      if (errors.length) { sendError(res, 500, 'claims directory failed to load', errors); return; }
      sendJson(res, 200, { path: resolved.rel, anchor: resolved.anchor, content, related: relatedClaims(claims, resolved.rel) });
    } catch (error) {
      sendError(res, 500, `failed to read note: ${error.message}`);
    }
    return;
  }

  if (method === 'PUT' && claimMatch) {
    const id = decodeURIComponent(claimMatch[1]);
    const body = await readJsonBody(req);
    const result = handleWrite(body.actor, 'edit', { id, patch: body.patch, version: body.version });
    sendJson(res, result.status, result.body);
    return;
  }

  if (method === 'POST' && pathname === '/api/claims') {
    const body = await readJsonBody(req);
    const result = handleWrite(body.actor, 'create', body);
    sendJson(res, result.status, result.body);
    return;
  }

  const signoffMatch = pathname.match(/^\/api\/claims\/([^/]+)\/sign$/);
  if (signoffMatch && method === 'POST') {
    const localHost = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
    const localPeer = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress);
    if (!localHost || !localPeer || req.headers.origin !== url.origin || req.headers['sec-fetch-site'] !== 'same-origin') {
      sendError(res, 403, '请在本机可写网页中签署。');
      return;
    }
    const { version, by, at } = await readJsonBody(req);
    const id = decodeURIComponent(signoffMatch[1]);
    const result = handleWrite('local', 'sign', { id, version, by, at });
    sendJson(res, result.status, result.body);
    return;
  }

  const actionMatch = pathname.match(/^\/api\/claims\/([^/]+)\/(reviewed|postpone|today)$/);
  if (actionMatch && method === 'POST') {
    const id = decodeURIComponent(actionMatch[1]);
    const action = actionMatch[2];
    const body = await readJsonBody(req);
    const result = handleWrite(body.actor, action, action === 'postpone' ? { id, days: body.days } : { id });
    sendJson(res, result.status, result.body);
    return;
  }

  sendError(res, 404, 'not found');
}

// All write requests serialize through this promise chain: one file write at
// a time within this server. External editors use a best-effort version check.
let writeQueue = Promise.resolve();
function enqueueWrite(task) {
  const result = writeQueue.then(task);
  writeQueue = result.then(() => {}, () => {});
  return result;
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host ?? 'localhost'}`);
    res.setHeader('x-content-type-options', 'nosniff');
    if (!url.pathname.startsWith('/api/resource')) res.setHeader('content-security-policy',
      "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' https: http:; font-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'");
    if (url.pathname.startsWith('/api/')) {
      if (args.readonly && req.method !== 'GET' && req.method !== 'HEAD') {
        sendError(res, 403, 'this server is read-only');
        return;
      }
      if (req.method === 'PUT' || req.method === 'POST') {
        if (req.headers['sec-fetch-site'] === 'cross-site' || (req.headers.origin && new URL(req.headers.origin).host !== req.headers.host)) {
          sendError(res, 403, 'cross-origin writes are not allowed'); return;
        }
        await enqueueWrite(() => handleApi(req, res, url));
      } else {
        await handleApi(req, res, url);
      }
      return;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      sendError(res, 405, 'method not allowed');
      return;
    }
    serveStatic(res, url.pathname);
  } catch (error) {
    if (!res.headersSent) {
      sendError(res, error.statusCode ?? 500, error.message);
    } else {
      res.end();
    }
  }
});
return server;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
const args = parseArgs(process.argv);
if (!fs.existsSync(path.join(args.data, 'claims'))) {
  console.error(`ERROR: claims/ not found under data root: ${args.data}`);
  process.exit(1);
}
const server = createKnowledgeServer({ ...args, root: args.data });
server.listen(args.port, args.host, () => {
  console.log(`KnowledgeAnchor web UI: http://${args.host}:${args.port}/`);
  console.log(`data root: ${args.data}`);
  console.log(`mode: ${args.readonly ? 'read-only' : 'read-write'}`);
  console.log(`review interval: ${REVIEW_INTERVAL_DAYS} days`);
});
}
