// Derived on each request. No cache to invalidate after a manual file edit.
import fs from 'node:fs';
import path from 'node:path';
import { experimentArtifactKind } from '../../web/experiment-artifacts.mjs';
import { headingText } from '../../web/knowledge-search.mjs';
export { claimSearchText, searchCorpus } from '../../web/knowledge-search.mjs';
export { slugify } from '../../web/reader.mjs';

export function normalizeSource(value, layers = ['library', 'claims']) {
  if (typeof value !== 'string') return null;
  const hash = value.indexOf('#');
  let clean, anchor;
  try {
    clean = decodeURIComponent(hash < 0 ? value : value.slice(0, hash));
    anchor = decodeURIComponent(hash < 0 ? '' : value.slice(hash + 1));
  } catch { return null; }
  if (/[\\\x00-\x1f:]/u.test(clean) || !layers.includes(clean.split('/')[0])) return null;
  const normalized = path.posix.normalize(clean);
  if (normalized.split('/')[0] !== clean.split('/')[0]) return null;
  return { path: normalized, anchor };
}

export function resolveResource(root, rawPath, layers = ['library', 'claims']) {
  const source = normalizeSource(rawPath, layers);
  if (!source) return null;
  const experiment = source.path.startsWith('experiments/');
  const artifactKind = experiment ? experimentArtifactKind(source.path) : null;
  if (experiment && !artifactKind) return null;
  const base = path.join(root, source.path.split('/')[0]);
  const abs = path.resolve(root, source.path);
  try {
    const realBase = fs.realpathSync(base);
    const real = fs.realpathSync(abs);
    if (!real.startsWith(`${realBase}${path.sep}`) || !fs.statSync(real).isFile()) return null;
    if (experiment) {
      const realRel = path.relative(fs.realpathSync(root), real).split(path.sep).join('/');
      if (experimentArtifactKind(realRel) !== artifactKind) return null;
    } else {
      if (!/\.(md|pdf|png|jpe?g|gif|webp|svg|avif|bmp)$/iu.test(real)) return null;
      if (!source.path.startsWith('library/') && !source.path.endsWith('.md')) return null;
    }
    return { ...source, rel: source.path, abs: real };
  } catch { return null; }
}

export function listNotes(root) {
  const notes = [];
  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      // Do not traverse links, raw converted papers, or private hidden folders.
      if (entry.isSymbolicLink() || entry.name.startsWith('.')) continue;
      const abs = path.join(dir, entry.name);
      const rel = path.relative(root, abs).split(path.sep).join('/');
      if (entry.isDirectory() && rel !== 'library/assets') walk(abs);
      else if (entry.isFile() && entry.name.endsWith('.md')) {
        const filename = entry.name.toLowerCase();
        if (filename === 'agents.md') continue;
        const content = fs.readFileSync(abs, 'utf8');
        const title = headingText(content.match(/^#\s+(.+)$/mu)?.[1] ?? entry.name.replace(/\.md$/u, ''));
        const kind = filename === 'readme.md' || rel === 'library/INDEX.md' ? 'directory' : 'note';
        notes.push({ path: rel, title, category: rel.split('/').slice(1, -1).join('/') || '目录', kind, content });
      }
    }
  }
  walk(path.join(root, 'library'));
  return notes.sort((a, b) => a.path.localeCompare(b.path));
}

export function relatedClaims(claims, notePath) {
  return claims.flatMap((card) => {
    const primary = normalizeSource(card.data.note)?.path === notePath;
    const evidence = (card.data.evidence ?? []).some((e) => normalizeSource(e.source)?.path === notePath);
    return primary || evidence ? [{ id: card.data.id, title: card.data.title, status: card.data.status,
      stance: card.data.stance, scope: card.data.scope, primary, evidence }] : [];
  });
}
