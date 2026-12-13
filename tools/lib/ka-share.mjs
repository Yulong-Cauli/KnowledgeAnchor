// .ka share packages: zero-dependency ZIP container, manifest, dependency
// analysis for export and full validation/merge planning for import.
//
// Package layout (ZIP, paths relative to a knowledge root):
//   manifest.json            {format, version, items, files}
//   library/**               notes + readable attachments (md/pdf/images)
//   claims/claim-*.md        complete claim cards, byte-for-byte
//   nightshift/*.md          only evidence files the sender explicitly approved
//   experiments/**           figures and explicitly approved result files
//
// `items` lists exactly what the user selected (notes and claims); every other
// packaged file is an attachment pulled in automatically or a dependency the
// sender confirmed in the preview. Notes may carry rewritten links in their
// packaged copy (old GitHub raw asset URLs become package-relative paths);
// claims are never rewritten.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { parseFrontmatter } from './ka-lib.mjs';
import { normalizeSource, resolveResource } from './materials.mjs';
import { experimentArtifactKind } from '../../web/experiment-artifacts.mjs';

export const SHARE_FORMAT = 'knowledgeanchor-share';
export const SHARE_VERSION = 1;
export const MAX_PACKAGE_FILES = 5000;
export const MAX_PACKAGE_BYTES = 512 * 1024 * 1024;
export const MAX_MANIFEST_BYTES = 8 * 1024 * 1024;
export const MAX_IMPORT_UPLOAD = 512 * 1024 * 1024;
const MAX_STAGED = 3;
const STAGE_TTL_MS = 30 * 60 * 1000;

// Reader-allowed file types per layer (mirrors materials.mjs / reader.mjs).
const LIBRARY_FILE_RE = /\.(md|pdf|png|jpe?g|gif|svg|webp|avif|bmp)$/iu;
const NIGHTSHIFT_FILE_RE = /\.md$/iu;
const CLAIM_FILE_RE = /^claims\/claim-[a-z\d-]+\.md$/iu;
const EVIDENCE_LAYERS = ['library', 'claims', 'nightshift', 'experiments'];

const OWN_RAW_ASSET_RE = /^https:\/\/raw\.githubusercontent\.com\/Yulong-Cauli\/KnowledgeAnchor\/main\/(library\/assets\/[^\s)#]+)$/iu;

// ------------------------------------------------------------------ paths --

export function classifySharePath(rel) {
  if (typeof rel !== 'string' || !rel) return null;
  if (rel === 'manifest.json') return 'manifest';
  const clean = rel.replaceAll('\\', '/');
  if (CLAIM_FILE_RE.test(clean)) return 'claim';
  if (clean.startsWith('library/') && LIBRARY_FILE_RE.test(clean)) return 'library';
  if (clean.startsWith('nightshift/') && NIGHTSHIFT_FILE_RE.test(clean)) return 'nightshift';
  return experimentArtifactKind(clean);
}

function safePackagePath(raw) {
  // Returns {path} for an acceptable package-relative entry name or {error}.
  if (typeof raw !== 'string' || !raw.length || raw.length > 1024) return { error: '非法条目名' };
  if (raw.endsWith('/') || raw.endsWith('\\')) return { error: '目录条目' };
  if (/[\u0000-\u001f\u007f]/.test(raw)) return { error: '包含控制字符' };
  if (raw.includes('\\')) return { error: '包含反斜杠' };
  if (raw.startsWith('/') || /^[a-zA-Z]:/.test(raw)) return { error: '绝对路径' };
  if (/[<>:"|?*]/.test(raw)) return { error: '包含 Windows 非法字符' };
  if (/[. ]$/.test(raw)) return { error: 'Windows 会截断结尾的点或空格' };
  for (const segment of raw.split('/')) {
    if (!segment || segment === '.' || segment === '..') return { error: '越界路径' };
    const stem = segment.split('.')[0];
    if (/^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i.test(stem)) return { error: `Windows 保留名: ${segment}` };
  }
  return { path: raw };
}

// -------------------------------------------------------------------- zip --

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let c = 0xffffffff;
  for (let i = 0; i < buffer.length; i += 1) c = CRC_TABLE[(c ^ buffer[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function dosDateTime(date) {
  const time = ((date.getHours() & 0x1f) << 11) | ((date.getMinutes() & 0x3f) << 5) | (Math.floor(date.getSeconds() / 2) & 0x1f);
  const day = (((date.getFullYear() - 1980) & 0x7f) << 9) | (((date.getMonth() + 1) & 0xf) << 5) | (date.getDate() & 0x1f);
  return { time, day };
}

// Minimal ZIP writer: deflate every entry, UTF-8 names, no zip64 (the size
// limits enforced above keep entry count and offsets far below the classic
// boundaries).
export function buildZip(entries) {
  const chunks = [];
  const central = [];
  const now = dosDateTime(new Date());
  let offset = 0;
  for (const { name, data } of entries) {
    const nameBytes = Buffer.from(name, 'utf8');
    const compressed = zlib.deflateRawSync(data, { level: 6 });
    const crc = crc32(data);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(20, 4); // version needed
    header.writeUInt16LE(0x0800, 6); // UTF-8 names
    header.writeUInt16LE(8, 8); // deflate
    header.writeUInt16LE(now.time, 10);
    header.writeUInt16LE(now.day, 12);
    header.writeUInt32LE(crc, 14);
    header.writeUInt32LE(compressed.length, 18);
    header.writeUInt32LE(data.length, 22);
    header.writeUInt16LE(nameBytes.length, 26);
    header.writeUInt16LE(0, 28);
    chunks.push(header, nameBytes, compressed);
    const centralEntry = Buffer.alloc(46);
    centralEntry.writeUInt32LE(0x02014b50, 0);
    centralEntry.writeUInt16LE(20, 4);
    centralEntry.writeUInt16LE(20, 6);
    centralEntry.writeUInt16LE(0x0800, 8);
    centralEntry.writeUInt16LE(8, 10);
    centralEntry.writeUInt16LE(now.time, 12);
    centralEntry.writeUInt16LE(now.day, 14);
    centralEntry.writeUInt32LE(crc, 16);
    centralEntry.writeUInt32LE(compressed.length, 20);
    centralEntry.writeUInt32LE(data.length, 24);
    centralEntry.writeUInt16LE(nameBytes.length, 28);
    centralEntry.writeUInt32LE(0, 38); // external attrs: regular file
    centralEntry.writeUInt32LE(offset, 42);
    central.push(centralEntry, nameBytes);
    offset += header.length + nameBytes.length + compressed.length;
  }
  const centralStart = offset;
  let centralSize = 0;
  for (const chunk of central) { chunks.push(chunk); centralSize += chunk.length; }
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(centralStart, 16);
  chunks.push(eocd);
  return Buffer.concat(chunks);
}

// Reads a ZIP buffer and returns {errors, files:[{name, data}]}. Directory
// entries are skipped; every structural hazard the import rules reject is
// reported here, so export self-checks and import share the same reader.
export function readZip(buffer) {
  const errors = [];
  const files = [];
  let eocd = -1;
  for (let i = buffer.length - 22; i >= Math.max(0, buffer.length - 22 - 65535); i -= 1) {
    if (buffer.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd === -1) return { errors: ['不是有效的 ZIP 归档（未找到结束标记）'], files };
  const count = buffer.readUInt16LE(eocd + 8);
  const cdSize = buffer.readUInt32LE(eocd + 12);
  let ptr = buffer.readUInt32LE(eocd + 16);
  const cdEnd = ptr + cdSize;
  if (cdEnd > buffer.length) return { errors: ['ZIP 中央目录越界'], files };
  const seen = new Map();
  for (let i = 0; i < count && ptr + 4 <= cdEnd; i += 1) {
    if (buffer.readUInt32LE(ptr) !== 0x02014b50) { errors.push('中央目录条目损坏'); break; }
    const flags = buffer.readUInt16LE(ptr + 8);
    const method = buffer.readUInt16LE(ptr + 10);
    const crc = buffer.readUInt32LE(ptr + 16);
    const compressedSize = buffer.readUInt32LE(ptr + 20);
    const size = buffer.readUInt32LE(ptr + 24);
    const nameLen = buffer.readUInt16LE(ptr + 28);
    const extraLen = buffer.readUInt16LE(ptr + 30);
    const commentLen = buffer.readUInt16LE(ptr + 32);
    const externalAttrs = buffer.readUInt32LE(ptr + 38);
    const localOffset = buffer.readUInt32LE(ptr + 42);
    const name = buffer.subarray(ptr + 46, ptr + 46 + nameLen).toString('utf8');
    ptr += 46 + nameLen + extraLen + commentLen;
    if (flags & 0x1) { errors.push(`条目已加密: ${name}`); continue; }
    const attrType = ((externalAttrs >>> 16) & 0xf000) >>> 12;
    if (attrType === 0xa) { errors.push(`条目是符号链接: ${name}`); continue; }
    if (name.endsWith('/')) continue; // plain directory entry: nothing to import
    if (attrType !== 0) { errors.push(`条目不是常规文件: ${name}`); continue; }
    if (method !== 0 && method !== 8) { errors.push(`不支持的压缩方式: ${name}`); continue; }
    const safety = safePackagePath(name);
    if (safety.error) { errors.push(`${safety.error}: ${name}`); continue; }
    const key = safety.path.toLowerCase();
    if (seen.has(key)) { errors.push(`在 Windows 上会落到同一文件名的条目: ${seen.get(key)} 与 ${name}`); continue; }
    seen.set(key, name);
    if (localOffset + 30 > buffer.length) { errors.push(`条目越界: ${name}`); continue; }
    const localNameLen = buffer.readUInt16LE(localOffset + 26);
    const localExtraLen = buffer.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (buffer.readUInt32LE(localOffset) !== 0x04034b50 || dataEnd > buffer.length) {
      errors.push(`条目数据越界: ${name}`);
      continue;
    }
    let data;
    try {
      const raw = buffer.subarray(dataStart, dataEnd);
      // maxOutputLength caps decompression bombs: a corrupted or hostile
      // stream cannot make inflate allocate without bound.
      data = method === 8 ? zlib.inflateRawSync(raw, { maxOutputLength: MAX_PACKAGE_BYTES }) : Buffer.from(raw);
    } catch {
      errors.push(`解压失败: ${name}`);
      continue;
    }
    if (data.length !== size) { errors.push(`解压后大小不一致: ${name}`); continue; }
    if (crc32(data) !== crc) { errors.push(`CRC 校验失败: ${name}`); continue; }
    files.push({ name, data });
  }
  return { errors, files };
}

function sha256(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

// ------------------------------------------------------ note references --

function extractUrls(text) {
  const urls = [];
  for (const match of text.matchAll(/(!?)\[[^\]]*\]\(\s*(?:<([^<>\r\n]+)>|([^)\s<>]+))[^)]*\)/gu)) {
    urls.push({ raw: match[2] ?? match[3], kind: match[1] ? 'image' : 'link' });
  }
  for (const match of text.matchAll(/<img\b[^>]*?\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)')/giu)) urls.push({ raw: match[1] ?? match[2], kind: 'image' });
  return urls;
}

function decodeUrl(value) {
  try { return decodeURIComponent(value); } catch { return null; }
}

// Resolve one reference found inside a note into a knowledge-root-relative
// target plus its role. Mirrors the reader's link rules (including the old
// GitHub raw asset mapping) without a DOM.
export function resolveNoteReference(value, notePath) {
  const decoded = decodeUrl(value);
  if (!decoded || /[\u0000-\u001f\\]/u.test(decoded)) return null;
  const hashIndex = decoded.indexOf('#');
  const clean = hashIndex >= 0 ? decoded.slice(0, hashIndex) : decoded;
  if (!clean) return null;
  const ownAsset = clean.match(OWN_RAW_ASSET_RE);
  if (ownAsset) return { target: ownAsset[1], role: 'attachment' };
  if (/^https?:\/\//iu.test(clean) || /^[a-z][a-z\d+.-]*:/iu.test(clean) || clean.startsWith('//')) return { external: true };
  const rooted = /^(library|claims|nightshift|experiments)\//iu.test(clean);
  const baseDir = path.posix.dirname(notePath.split('#')[0]);
  const joined = rooted ? clean : path.posix.normalize(path.posix.join(baseDir === '.' ? '' : baseDir, clean));
  const target = path.posix.normalize(joined);
  if (/^(\.\.?(\/|$))/.test(target) || target.startsWith('/')) return null;
  if (CLAIM_FILE_RE.test(target)) return { target, role: 'claim-link' };
  if (target.startsWith('library/') && target.endsWith('.md')) return { target, role: 'note-link' };
  if (target.startsWith('library/') && LIBRARY_FILE_RE.test(target)) return { target, role: 'attachment' };
  if (target.startsWith('nightshift/') && NIGHTSHIFT_FILE_RE.test(target)) return { target, role: 'nightshift-ref' };
  if (experimentArtifactKind(target) === 'figure') return { target, role: 'attachment' };
  return null;
}

function collectNoteReferences(text, notePath) {
  const refs = { attachments: [], noteLinks: [], claimLinks: [], nightshiftRefs: [], externals: 0 };
  for (const { raw } of extractUrls(text)) {
    const resolved = resolveNoteReference(raw, notePath);
    if (!resolved) continue;
    if (resolved.external) { refs.externals += 1; continue; }
    if (resolved.role === 'attachment') refs.attachments.push(resolved.target);
    else if (resolved.role === 'note-link') refs.noteLinks.push(resolved.target);
    else if (resolved.role === 'claim-link') refs.claimLinks.push(resolved.target);
    else if (resolved.role === 'nightshift-ref') refs.nightshiftRefs.push(resolved.target);
  }
  for (const key of ['attachments', 'noteLinks', 'claimLinks', 'nightshiftRefs']) {
    refs[key] = [...new Set(refs[key])];
  }
  return refs;
}

// Rewrite the exported copy of a note: old GitHub raw asset URLs become
// package-relative links so the unpacked tree reads offline. Everything else
// is left untouched.
function rewriteNoteForPackage(text, notePath) {
  const dir = path.posix.dirname(notePath);
  return text.replace(/(\[[^\]]*\]\(\s*<?)(https:\/\/raw\.githubusercontent\.com\/Yulong-Cauli\/KnowledgeAnchor\/main\/library\/assets\/[^\s)#]+)(>?[^)]*\))/giu, (whole, prefix, url, suffix) => {
    const mapped = url.match(OWN_RAW_ASSET_RE);
    if (!mapped) return whole;
    return `${prefix}${path.posix.relative(dir, mapped[1])}${suffix}`;
  });
}

// ---------------------------------------------------------- claim helpers --

function listClaimFiles(root) {
  const files = new Map(); // 'claims/<id>.md' -> abs path
  const dir = path.join(root, 'claims');
  if (!fs.existsSync(dir)) return files;
  const stack = [dir];
  while (stack.length) {
    const current = stack.pop();
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.isFile() && entry.name.endsWith('.md')) files.set(`claims/${entry.name}`, full);
    }
  }
  return files;
}

function claimDependencies(text) {
  try {
    const { id, note, evidence, related = [] } = parseFrontmatter(text);
    if (typeof id !== 'string' || (note !== undefined && typeof note !== 'string')) return null;
    if (!Array.isArray(evidence) || evidence.some((item) => typeof item?.source !== 'string')) return null;
    if (!Array.isArray(related) || related.some((item) => typeof item !== 'string')) return null;
    return { id, note, evidence, related };
  } catch { return null; }
}

function localEvidencePath(source) {
  return normalizeSource(source, EVIDENCE_LAYERS)?.path
    ?? (/^(library|claims|nightshift|experiments)\//u.test(source) ? source.split('#')[0] : null);
}

function resolveEvidenceFile(root, relativePath) {
  return resolveResource(root, relativePath.split('/').map(encodeURIComponent).join('/'), EVIDENCE_LAYERS);
}

// --------------------------------------------------------- export planning --

// Analyze a selection for the export preview: what the user picked, what
// travels automatically, what needs confirmation, what is missing.
export function analyzeExport(root, { notes = [], claims = [] } = {}) {
  const claimFiles = listClaimFiles(root);
  const report = {
    notes: [], claims: [], attachments: [],
    suggestions: { notes: [], claims: [], evidence: [] },
    missing: [], warnings: [],
  };
  const selectedNotes = [];
  for (const notePath of notes) {
    const clean = typeof notePath === 'string' ? notePath.split('#')[0] : '';
    if (!clean.startsWith('library/') || !clean.endsWith('.md')) { report.warnings.push(`忽略非笔记路径: ${notePath}`); continue; }
    const abs = path.join(root, clean);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) { report.missing.push({ dep: clean, neededBy: '所选笔记' }); continue; }
    const text = fs.readFileSync(abs, 'utf8');
    const refs = collectNoteReferences(text, clean);
    selectedNotes.push({ path: clean, text, refs });
    report.notes.push({ path: clean, title: text.match(/^#\s+(.+)$/m)?.[1]?.trim() ?? path.basename(clean, '.md') });
    for (const attachment of refs.attachments) {
      const exists = fs.existsSync(path.join(root, attachment)) && fs.statSync(path.join(root, attachment)).isFile();
      report.attachments.push({ path: attachment, fromNote: clean, exists });
      if (!exists) report.warnings.push(`附件缺失（接收方导入时该笔记会进入待处理列表）: ${attachment}（被 ${clean} 引用）`);
    }
    for (const linked of refs.noteLinks) {
      report.suggestions.notes.push({ path: linked, reason: '笔记链接', required: false, from: clean });
    }
    for (const nightshift of refs.nightshiftRefs) {
      report.warnings.push(`笔记引用的核查材料默认不随包共享（外部链接保留原样）: ${nightshift}（被 ${clean} 引用）`);
    }
  }
  const selectedClaims = [];
  for (const id of claims) {
    const file = claimFiles.get(`claims/${id}.md`);
    if (!file) { report.missing.push({ dep: `claims/${id}.md`, neededBy: '所选 Claim' }); continue; }
    const text = fs.readFileSync(file, 'utf8');
    const data = claimDependencies(text);
    if (!data || data.id !== id) { report.warnings.push(`无法解析卡片，已跳过: ${id}`); continue; }
    selectedClaims.push({ id, text, data, path: `claims/${id}.md` });
    report.claims.push({ id, title: text.match(/^title:\s*(.*)$/m)?.[1]?.replace(/^["']|["']$/g, '') ?? id, path: `claims/${id}.md` });
    const note = data.note?.split('#')[0];
    if (note?.startsWith('library/')) report.suggestions.notes.push({ path: note, reason: 'Claim 来源笔记', required: true, from: id });
    for (const item of data.evidence ?? []) {
      const clean = localEvidencePath(item.source);
      if (!clean) continue;
      if (clean.startsWith('experiments/')) report.suggestions.evidence.push({ path: clean, reason: '实验结果', required: true, from: id });
      else if (clean.startsWith('nightshift/')) report.suggestions.evidence.push({ path: clean, reason: '证据文件（核查材料）', required: true, from: id });
      else if (clean.startsWith('claims/')) report.suggestions.claims.push({ id: path.basename(clean, '.md'), reason: '证据引用卡', required: true, from: id });
      else if (clean.endsWith('.md')) report.suggestions.notes.push({ path: clean, reason: '证据来源笔记', required: true, from: id });
      else {
        // Non-note evidence files under library/ travel automatically once the
        // claim is approved; show them in the attachment list.
        const exists = fs.existsSync(path.join(root, clean)) && fs.statSync(path.join(root, clean)).isFile();
        report.attachments.push({ path: clean, fromNote: id, exists });
      }
    }
    for (const related of data.related ?? []) {
      report.suggestions.claims.push({ id: related, reason: '关联卡', required: true, from: id });
    }
  }
  // Claims referencing the selected notes: an opt-in suggestion.
  for (const [name, file] of claimFiles) {
    const id = path.basename(name, '.md');
    if (selectedClaims.some((c) => c.id === id)) continue;
    const data = claimDependencies(fs.readFileSync(file, 'utf8'));
    if (!data || data.id !== id) continue;
    const hitNote = selectedNotes.find((n) => n.path === data.note?.split('#')[0]
      || (data.evidence ?? []).some((e) => e.source?.split('#')[0] === n.path));
    if (hitNote) report.suggestions.claims.push({ id, reason: `引用所选笔记 ${hitNote.path}`, required: false, from: hitNote.path });
  }
  // Transitive closure: a related/evidence claim the sender approves carries
  // its own required dependencies. Surface them too, otherwise a sender who
  // confirms every suggestion in the preview would still ship nothing.
  const claimCardOf = (id) => {
    const file = claimFiles.get(`claims/${id}.md`);
    if (!file) return null;
    const text = fs.readFileSync(file, 'utf8');
    const data = claimDependencies(text);
    return data && data.id === id ? { id, data } : null;
  };
  const seenClaims = new Set(selectedClaims.map((c) => c.id));
  const closureQueue = report.suggestions.claims.filter((c) => c.required).map((c) => c.id);
  while (closureQueue.length) {
    const id = closureQueue.shift();
    if (seenClaims.has(id)) continue;
    seenClaims.add(id);
    const card = claimCardOf(id);
    if (!card) continue;
    const note = card.data.note?.split('#')[0];
    if (note?.startsWith('library/')) {
      report.suggestions.notes.push({ path: note, reason: `关联卡 ${id} 的来源笔记`, required: true, from: id });
    }
    for (const item of card.data.evidence ?? []) {
      const clean = localEvidencePath(item.source);
      if (!clean) continue;
      if (clean.startsWith('experiments/')) {
        report.suggestions.evidence.push({ path: clean, reason: `关联卡 ${id} 的实验结果`, required: true, from: id });
      } else if (clean.startsWith('nightshift/')) {
        report.suggestions.evidence.push({ path: clean, reason: `关联卡 ${id} 的证据文件（核查材料）`, required: true, from: id });
      } else if (clean.startsWith('claims/')) {
        closureQueue.push(path.basename(clean, '.md'));
      } else if (clean.endsWith('.md')) {
        report.suggestions.notes.push({ path: clean, reason: `关联卡 ${id} 的证据来源笔记`, required: true, from: id });
      } else {
        const exists = fs.existsSync(path.join(root, clean)) && fs.statSync(path.join(root, clean)).isFile();
        report.attachments.push({ path: clean, fromNote: id, exists });
      }
    }
    for (const related of card.data.related ?? []) closureQueue.push(related);
  }
  // Deduplicate suggestions, merging reasons per target; `required` is the
  // OR over every sighting so an optional link never hides a hard dependency.
  const dedupe = (rows, keyOf) => {
    const merged = new Map();
    for (const row of rows) {
      const key = keyOf(row);
      if (!merged.has(key)) merged.set(key, { ...row, reasons: [row.reason] });
      else {
        const existing = merged.get(key);
        if (!existing.reasons.includes(row.reason)) existing.reasons.push(row.reason);
        existing.required = existing.required || row.required;
      }
    }
    return [...merged.values()];
  };
  report.suggestions.notes = dedupe(report.suggestions.notes, (r) => r.path)
    .map(({ reason, ...rest }) => rest);
  report.suggestions.claims = dedupe(report.suggestions.claims, (r) => r.id)
    .map(({ reason, ...rest }) => rest);
  report.suggestions.evidence = dedupe(report.suggestions.evidence, (r) => r.path)
    .map(({ reason, ...rest }) => rest);
  return report;
}

// Build the final package for a confirmed selection. Returns
// {entries, manifest, items, pending, warnings} or {error}.
export function buildSharePackage(root, { notes = [], claims = [], extraNotes = [], extraClaims = [], evidence = [] } = {}) {
  const claimFiles = listClaimFiles(root);
  const warnings = [];
  const files = new Map();
  const packagedNotes = new Set();
  const packagedClaims = new Set();

  const readClaimText = (id) => {
    const file = claimFiles.get(`claims/${id}.md`);
    return file ? fs.readFileSync(file, 'utf8') : null;
  };
  const addNote = (notePath) => {
    const clean = String(notePath ?? '').split('#')[0];
    if (!clean.startsWith('library/') || !clean.endsWith('.md') || packagedNotes.has(clean)) return packagedNotes.has(clean);
    const abs = path.join(root, clean);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) { warnings.push(`笔记缺失，未打包: ${clean}`); return false; }
    packagedNotes.add(clean);
    files.set(clean, Buffer.from(rewriteNoteForPackage(fs.readFileSync(abs, 'utf8'), clean), 'utf8'));
    return true;
  };
  const addClaim = (id) => {
    if (!/^claim-[a-z\d-]+$/u.test(String(id)) || packagedClaims.has(id)) return packagedClaims.has(id);
    const text = readClaimText(id);
    if (text === null) { warnings.push(`卡片缺失，未打包: ${id}`); return false; }
    packagedClaims.add(id);
    files.set(`claims/${id}.md`, Buffer.from(text, 'utf8'));
    return true;
  };
  const addAttachment = (target) => {
    if (files.has(target)) return;
    const kind = classifySharePath(target);
    if (kind !== 'library' && kind !== 'figure') return;
    const abs = kind === 'figure' ? resolveEvidenceFile(root, target)?.abs : path.join(root, target);
    if (!abs || !fs.existsSync(abs) || !fs.statSync(abs).isFile()) { warnings.push(`附件缺失: ${target}`); return; }
    files.set(target, fs.readFileSync(abs));
  };

  for (const notePath of notes) if (!addNote(notePath)) return { error: `所选笔记不可打包: ${notePath}` };
  for (const notePath of extraNotes) addNote(notePath);
  for (const id of claims) if (!addClaim(id)) return { error: `所选 Claim 不可打包: ${id}` };
  for (const id of extraClaims) addClaim(id);
  const approvedEvidence = new Set();
  for (const target of evidence ?? []) {
    const kind = classifySharePath(target);
    if (safePackagePath(target).error || !['nightshift', 'experiment-evidence', 'figure'].includes(kind)) {
      return { error: `不支持的证据文件路径: ${target}` };
    }
    const resource = resolveEvidenceFile(root, target);
    if (!resource) { warnings.push(`证据文件缺失或不可读取: ${target}`); continue; }
    files.set(target, fs.readFileSync(resource.abs));
    approvedEvidence.add(target);
  }

  // Evidence attachments of packaged claims (non-note local files, e.g. a PDF
  // under library/) travel automatically once the claim is approved.
  for (const id of packagedClaims) {
    const data = claimDependencies(readClaimText(id));
    for (const item of data?.evidence ?? []) {
      const clean = localEvidencePath(item.source);
      if (clean?.startsWith('library/') && !clean.endsWith('.md')) addAttachment(clean);
    }
  }
  // Auto-attachments referenced by every packaged note.
  for (const notePath of packagedNotes) {
    for (const attachment of collectNoteReferences(files.get(notePath).toString('utf8'), notePath).attachments) {
      addAttachment(attachment);
    }
  }

  // Required-dependency check per claim; extras are trimmed first so a
  // selected claim whose (approved) dependency was dropped also pends.
  const depReasons = (id) => {
    const data = claimDependencies(readClaimText(id));
    if (!data) return ['卡片结构无法解析'];
    const reasons = [];
    const notePath = data.note?.split('#')[0];
    if (notePath?.startsWith('library/') && !packagedNotes.has(notePath)) reasons.push(`来源笔记未随包: ${notePath}`);
    for (const item of data.evidence ?? []) {
      const clean = localEvidencePath(item.source);
      if (!clean) continue;
      if (clean.startsWith('experiments/') && !approvedEvidence.has(clean)) reasons.push(`实验结果未确认随包或不可读取: ${clean}`);
      else if (clean.startsWith('nightshift/') && !files.has(clean)) reasons.push(`证据文件未随包: ${clean}`);
      else if (clean.startsWith('library/') && !files.has(clean)) reasons.push(`证据文件未随包: ${clean}`);
      else if (clean.startsWith('claims/') && !packagedClaims.has(path.basename(clean, '.md'))) reasons.push(`证据卡未随包: ${path.basename(clean, '.md')}`);
    }
    for (const related of data.related ?? []) {
      if (!packagedClaims.has(related)) reasons.push(`关联卡未随包: ${related}`);
    }
    return reasons;
  };
  const dropped = new Set();
  for (const id of extraClaims) {
    if (!packagedClaims.has(id)) continue;
    const reasons = depReasons(id);
    if (reasons.length) {
      dropped.add(id);
      warnings.push(`关联卡依赖不完整，未打包: ${id}（${reasons.join('；')}）`);
    }
  }
  for (const id of dropped) { packagedClaims.delete(id); files.delete(`claims/${id}.md`); }

  const pending = [];
  const pendDropped = new Set();
  for (const id of claims) {
    const reasons = packagedClaims.has(id) ? depReasons(id) : ['卡片缺失'];
    if (reasons.length) { pending.push({ id, reasons }); pendDropped.add(id); }
  }
  for (const id of pendDropped) { packagedClaims.delete(id); files.delete(`claims/${id}.md`); }
  // A second pass: selected claims whose dependencies were just dropped.
  for (const id of claims) {
    if (pendDropped.has(id) || !packagedClaims.has(id)) continue;
    const reasons = depReasons(id);
    if (reasons.length) { pending.push({ id, reasons: [...reasons, '（依赖的关联卡在上一轮被裁剪）'] }); packagedClaims.delete(id); files.delete(`claims/${id}.md`); }
  }

  const items = [];
  for (const notePath of notes) {
    const clean = notePath.split('#')[0];
    if (packagedNotes.has(clean)) items.push({ type: 'note', path: clean });
  }
  for (const id of claims) {
    if (packagedClaims.has(id)) items.push({ type: 'claim', path: `claims/${id}.md` });
  }

  const entries = [];
  const manifestFiles = [];
  for (const [name, data] of files) {
    if (!classifySharePath(name)) return { error: `拒绝打包越界路径: ${name}` };
    entries.push({ name, data });
    manifestFiles.push({ path: name, bytes: data.length, sha256: sha256(data) });
  }
  manifestFiles.sort((a, b) => a.path.localeCompare(b.path));
  if (entries.length > MAX_PACKAGE_FILES) return { error: `文件数超过上限（${MAX_PACKAGE_FILES}）` };
  if (manifestFiles.reduce((sum, f) => sum + f.bytes, 0) > MAX_PACKAGE_BYTES) return { error: '解压后总大小超过上限' };
  const manifest = { format: SHARE_FORMAT, version: SHARE_VERSION, items, files: manifestFiles };
  entries.unshift({ name: 'manifest.json', data: Buffer.from(JSON.stringify(manifest, null, 2), 'utf8') });
  return { entries, manifest, pending, warnings, items };
}

// ------------------------------------------------------- import validation --

// Export self-check: every packaged claim's required dependencies must resolve
// inside the package itself (the receiver may not have anything). Returns a
// list of problems; empty means the package is self-contained.
export function verifyPackageSelfContained(files) {
  const byPath = new Map(files.map((f) => [f.name, f.data]));
  const claimIds = new Set();
  for (const name of byPath.keys()) {
    if (classifySharePath(name) === 'claim') claimIds.add(path.basename(name, '.md'));
  }
  const problems = [];
  for (const name of byPath.keys()) {
    if (classifySharePath(name) !== 'claim') continue;
    const data = claimDependencies(byPath.get(name).toString('utf8'));
    if (!data) { problems.push(`${name}: 卡片结构无法解析`); continue; }
    const notePath = data.note?.split('#')[0];
    if (notePath?.startsWith('library/') && !byPath.has(notePath)) problems.push(`${name}: 来源笔记未随包 ${notePath}`);
    for (const item of data.evidence ?? []) {
      const clean = localEvidencePath(item.source);
      if (!clean) continue;
      if (!byPath.has(clean)) problems.push(`${name}: 证据文件未随包 ${clean}`);
    }
    for (const related of data.related ?? []) {
      if (!claimIds.has(related)) problems.push(`${name}: 关联卡未随包 ${related}`);
    }
  }
  return problems;
}

// Full structural + manifest validation of a package buffer.
export function validateShareArchive(buffer) {
  const errors = [];
  const { errors: zipErrors, files } = readZip(buffer);
  errors.push(...zipErrors);
  const manifestEntry = files.find((f) => f.name === 'manifest.json');
  if (!manifestEntry) return { errors: [...errors, '缺少 manifest.json，不是 KnowledgeAnchor 分享包'] };
  if (manifestEntry.data.length > MAX_MANIFEST_BYTES) return { errors: ['manifest.json 超过大小上限'] };
  let manifest;
  try { manifest = JSON.parse(manifestEntry.data.toString('utf8')); }
  catch { return { errors: [...errors, 'manifest.json 不是有效的 UTF-8 JSON'] }; }
  if (manifest?.format !== SHARE_FORMAT) return { errors: [...errors, `format 不是 ${SHARE_FORMAT}，拒绝导入`] };
  if (manifest?.version !== SHARE_VERSION || !Number.isInteger(manifest.version)) {
    return { errors: [...errors, `不支持的分享包版本: ${JSON.stringify(manifest?.version)}`] };
  }
  if (!Array.isArray(manifest.items) || !Array.isArray(manifest.files)) {
    return { errors: [...errors, 'manifest 缺少 items 或 files 清单'] };
  }
  for (const item of manifest.items) {
    if (!item || (item.type !== 'note' && item.type !== 'claim') || typeof item.path !== 'string') {
      return { errors: [...errors, 'items 条目结构不合法'] };
    }
    if (item.type === 'note' && !/^library\/.+\.md$/u.test(item.path)) return { errors: [...errors, `items 笔记路径越界: ${item.path}`] };
    if (item.type === 'claim' && !CLAIM_FILE_RE.test(item.path)) return { errors: [...errors, `items claim 路径越界: ${item.path}`] };
  }
  const byPath = new Map(files.map((f) => [f.name, f]));
  const listed = new Set();
  let total = 0;
  for (const file of manifest.files) {
    if (!file || typeof file.path !== 'string' || !Number.isInteger(file.bytes) || file.bytes < 0
      || typeof file.sha256 !== 'string' || !/^[a-f\d]{64}$/u.test(file.sha256)) {
      return { errors: [...errors, 'files 清单条目结构不合法'] };
    }
    if (file.path === 'manifest.json') return { errors: [...errors, 'files 清单不应包含 manifest.json'] };
    if (listed.has(file.path)) return { errors: [...errors, `files 清单重复: ${file.path}`] };
    listed.add(file.path);
    const entry = byPath.get(file.path);
    if (!entry) return { errors: [...errors, `清单中的文件在包内不存在: ${file.path}`] };
    if (!classifySharePath(file.path)) {
      return { errors: [...errors, `包内文件越界或类型不受支持: ${file.path}`] };
    }
    if (entry.data.length !== file.bytes) return { errors: [...errors, `文件大小与清单不一致: ${file.path}`] };
    if (sha256(entry.data) !== file.sha256) return { errors: [...errors, `SHA-256 校验失败: ${file.path}`] };
    total += entry.data.length;
  }
  if (files.length - 1 !== manifest.files.length) {
    const extra = files.filter((f) => f.name !== 'manifest.json' && !listed.has(f.name)).map((f) => f.name);
    return { errors: [...errors, `包内存在清单之外的文件: ${extra.slice(0, 5).join(', ')}${extra.length > 5 ? '…' : ''}`] };
  }
  if (manifest.files.length > MAX_PACKAGE_FILES) return { errors: [`文件数超过上限（${MAX_PACKAGE_FILES}）`] };
  if (total > MAX_PACKAGE_BYTES) return { errors: ['解压后总大小超过上限'] };
  for (const item of manifest.items) {
    if (!listed.has(item.path)) return { errors: [...errors, `选中的条目不在包内: ${item.path}`] };
  }
  return { manifest, files };
}

// ----------------------------------------------------------- import planning --

function readReceiverFile(root, rel) {
  const abs = path.join(root, rel);
  if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) return null;
  return fs.readFileSync(abs);
}

function isSafeExperimentDestination(root, relativePath) {
  let target = root;
  const parts = relativePath.split('/');
  for (const [index, part] of parts.entries()) {
    target = path.join(target, part);
    const info = fs.lstatSync(target, { throwIfNoEntry: false });
    if (!info) return true;
    if (info.isSymbolicLink()) return false;
    if (index === parts.length - 1 ? !info.isFile() : !info.isDirectory()) return false;
  }
  return true;
}

// Compute the merge plan for a validated package against the receiver root.
// `corpus` is the receiver's parsed claim list (loadClaimsFull result) so
// related-id resolution matches the writer pipeline exactly.
export function planImport(root, packageData, corpus, failedArtifacts = new Set()) {
  const { manifest, files } = packageData;
  const byPath = new Map(files.map((f) => [f.name, f.data]));
  const claimTexts = new Map(); // 'claims/<id>.md' -> current receiver text
  for (const card of corpus) claimTexts.set(card.rel, card.text);

  const actions = new Map(); // path -> {action, kind}
  for (const file of manifest.files) {
    const kind = classifySharePath(file.path);
    if (file.path.startsWith('experiments/') && (failedArtifacts.has(file.path) || !isSafeExperimentDestination(root, file.path))) {
      actions.set(file.path, { action: 'blocked', kind });
      continue;
    }
    const current = claimTexts.get(file.path) ?? readReceiverFile(root, file.path);
    if (current === null) actions.set(file.path, { action: 'add', kind });
    else {
      const currentBuf = Buffer.isBuffer(current) ? current : Buffer.from(String(current), 'utf8');
      actions.set(file.path, currentBuf.equals(byPath.get(file.path)) ? { action: 'skip', kind } : { action: 'conflict', kind });
    }
  }
  // Receiver content after the merge (null = missing everywhere).
  const afterMerge = (target) => {
    const act = actions.get(target);
    if (act?.action === 'blocked') return null;
    if (act?.action === 'add') return byPath.get(target) ?? null;
    if (act && act.action !== 'add') return claimTexts.get(target) ? Buffer.from(claimTexts.get(target), 'utf8') : readReceiverFile(root, target);
    if (target.startsWith('experiments/') && (!experimentArtifactKind(target) || !isSafeExperimentDestination(root, target))) return null;
    return readReceiverFile(root, target) ?? byPath.get(target) ?? null;
  };
  const claimIdsAfter = new Set(corpus.map((card) => card.data.id));
  for (const [target, act] of actions) {
    if (act.action === 'add' && classifySharePath(target) === 'claim') claimIdsAfter.add(path.basename(target, '.md'));
  }

  const plan = { add: [], skip: [], conflict: [], pending: [], errors: [] };
  const pendingPaths = new Set();
  for (const [target, act] of actions) {
    if (act.action === 'skip') { plan.skip.push({ path: target, kind: act.kind }); continue; }
    if (act.action === 'conflict') { plan.conflict.push({ path: target, kind: act.kind }); continue; }
    if (act.action === 'blocked') { plan.pending.push({ path: target, kind: act.kind, reasons: ['实验结果路径不可写入'] }); continue; }
    if (act.kind === 'claim') {
      const text = byPath.get(target).toString('utf8');
      const data = claimDependencies(text);
      if (!data || data.id !== path.basename(target, '.md')) {
        pendingPaths.add(target);
        plan.pending.push({ path: target, reasons: ['卡片结构无法解析或 id 不匹配'] });
        continue;
      }
      const reasons = [];
      const notePath = data.note?.split('#')[0];
      if (notePath?.startsWith('library/') && !afterMerge(notePath)) reasons.push(`来源笔记缺失: ${notePath}`);
      for (const item of data.evidence ?? []) {
        const clean = localEvidencePath(item.source);
        if (!clean) continue;
        const attachmentAct = actions.get(clean);
        if (!afterMerge(clean)) reasons.push(`证据文件缺失: ${clean}`);
        else if (attachmentAct?.action === 'conflict') reasons.push(`证据文件与接收方同名文件冲突: ${clean}`);
      }
      for (const related of data.related ?? []) {
        if (!claimIdsAfter.has(related)) reasons.push(`关联卡缺失: ${related}`);
      }
      if (reasons.length) {
        pendingPaths.add(target);
        plan.pending.push({ path: target, reasons });
      }
      continue;
    }
    if (act.kind === 'library' && target.endsWith('.md')) {
      const refs = collectNoteReferences(byPath.get(target).toString('utf8'), target);
      const reasons = [];
      for (const attachment of refs.attachments) {
        const attachmentAct = actions.get(attachment);
        if (!afterMerge(attachment)) reasons.push(`必需附件缺失: ${attachment}`);
        else if (attachmentAct?.action === 'conflict') reasons.push(`必需附件与接收方同名文件冲突: ${attachment}`);
      }
      if (reasons.length) {
        pendingPaths.add(target);
        plan.pending.push({ path: target, reasons });
      }
      continue;
    }
  }
  // Transitive closure: a claim whose dependency claim is itself pending must
  // pend too, otherwise related-id validation would fail after the write.
  const pendingClaimIds = new Set([...pendingPaths]
    .filter((p) => classifySharePath(p) === 'claim').map((p) => path.basename(p, '.md')));
  let changed = true;
  while (changed) {
    changed = false;
    for (const [target, act] of actions) {
      if (act.action !== 'add' || act.kind !== 'claim' || pendingPaths.has(target)) continue;
      const data = claimDependencies(byPath.get(target).toString('utf8'));
      const dangling = [];
      for (const related of data?.related ?? []) if (pendingClaimIds.has(related)) dangling.push(`关联卡进入待处理: ${related}`);
      for (const item of data?.evidence ?? []) {
        const clean = localEvidencePath(item.source);
        if (clean?.startsWith('claims/') && pendingClaimIds.has(path.basename(clean, '.md'))) dangling.push(`证据卡进入待处理: ${path.basename(clean, '.md')}`);
      }
      if (dangling.length) {
        pendingPaths.add(target);
        pendingClaimIds.add(path.basename(target, '.md'));
        plan.pending.push({ path: target, reasons: dangling });
        changed = true;
      }
    }
  }
  for (const [target, act] of actions) {
    if (act.action === 'add' && !pendingPaths.has(target)) plan.add.push({ path: target, kind: act.kind });
  }
  plan.add.sort((a, b) => a.path.localeCompare(b.path));
  return plan;
}

// Apply a validated package: re-plan against the live filesystem, write 'add'
// entries atomically, rebuild the index, and report what actually happened.
// `helpers` = { loadClaims(root), buildIndex(claims, root) } from ka-lib.
export function applyImport(root, packageData, corpus, helpers) {
  const plan = planImport(root, packageData, corpus);
  const written = [];
  const writeEntry = (entry) => {
    const data = packageData.files.find((f) => f.name === entry.path).data;
    const target = path.join(root, entry.path);
    if (!path.resolve(target).startsWith(path.resolve(root) + path.sep)) {
      plan.errors.push(`目标越界，拒绝写入: ${entry.path}`);
      return false;
    }
    if (fs.existsSync(target)) { // re-check at write time (preview may be stale)
      plan.conflict.push({ path: entry.path, kind: entry.kind });
      return false;
    }
    const tmp = `${target}.import-${crypto.randomUUID()}.tmp`;
    try {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(tmp, data, { flag: 'wx' });
      fs.renameSync(tmp, target);
      written.push(entry.path);
      return true;
    } catch (error) {
      try { fs.rmSync(tmp, { force: true }); } catch { /* preserve the write error */ }
      plan.errors.push(`写入失败: ${entry.path}: ${error.message}`);
      return false;
    }
  };
  // Persist result files before the claims that cite them. If a result cannot
  // be written, re-plan the remaining writes with that dependency unavailable.
  const failedArtifacts = new Set();
  for (const entry of plan.add.filter((row) => row.path.startsWith('experiments/'))) {
    if (!isSafeExperimentDestination(root, entry.path) || !writeEntry(entry)) failedArtifacts.add(entry.path);
  }
  const remaining = failedArtifacts.size ? planImport(root, packageData, corpus, failedArtifacts) : plan;
  plan.pending = remaining.pending;
  for (const entry of remaining.add.filter((row) => !row.path.startsWith('experiments/'))) writeEntry(entry);
  const kept = new Set(written);
  plan.add = plan.add.filter((entry) => kept.has(entry.path));
  let indexError = null;
  if (written.length) {
    try {
      const reload = helpers.loadClaims(root);
      if (reload.errors.length) indexError = reload.errors.join('; ');
      else helpers.buildIndex(reload.claims, root);
    } catch (error) { indexError = error.message; }
  }
  return { plan, written: written.length, indexError };
}

// Staging between import preview and apply (single-user local server).
const staged = new Map();
let stageSwept = 0;
export function stageImport(buffer) {
  const now = Date.now();
  if (now - stageSwept > 60 * 1000) {
    for (const [id, entry] of staged) if (now - entry.at > STAGE_TTL_MS) staged.delete(id);
    stageSwept = now;
  }
  while (staged.size >= MAX_STAGED) {
    const oldest = [...staged.entries()].sort((a, b) => a[1].at - b[1].at)[0][0];
    staged.delete(oldest);
  }
  const id = crypto.randomUUID();
  staged.set(id, { buffer, at: now });
  return id;
}

export function takeStaged(id) {
  return staged.get(String(id)) ?? null;
}

export function dropStaged(id) {
  staged.delete(String(id));
}
