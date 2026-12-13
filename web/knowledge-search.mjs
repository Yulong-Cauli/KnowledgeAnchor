import { slugify } from './reader.mjs';

export function headingText(text) { return text.replace(/[*`_$]/gu, '').trim(); }

export function claimSearchText(card) {
  const d = card.data;
  return [d.id, d.title, ...(d.tags ?? []), d.scope, d.note, d.paper,
    ...(d.evidence ?? []).flatMap((e) => [e.source, e.locator, e.quote]), card.body].join('\n');
}

function snippetOf(text, terms) {
  const lower = text.toLowerCase();
  const positions = terms.map((term) => lower.indexOf(term)).filter((i) => i >= 0);
  const hit = positions.length ? Math.min(...positions) : 0;
  const start = Math.max(0, hit - 65);
  return { snippet: `${start ? '…' : ''}${text.slice(start, start + 230).replace(/\s+/gu, ' ')}${text.length > start + 230 ? '…' : ''}`, hit };
}

function headingAt(content, offset) {
  let anchor = '';
  let fenced = false;
  const used = new Map();
  let position = 0;
  for (const line of content.split('\n')) {
    if (position > offset) break;
    position += line.length + 1;
    if (/^\s*(```|~~~)/u.test(line)) fenced = !fenced;
    if (fenced) continue;
    const m = line.match(/^#{1,6}\s+(.+)$/u);
    if (!m) continue;
    const slug = slugify(headingText(m[1]));
    const count = used.get(slug) ?? 0;
    used.set(slug, count + 1);
    anchor = count ? `${slug}-${count}` : slug;
  }
  return anchor;
}

export function searchCorpus(notes, claims, query) {
  const terms = query.trim().toLowerCase().split(/\s+/u).filter(Boolean);
  const matches = (text) => terms.every((term) => text.toLowerCase().includes(term));
  const noteRows = notes.filter((n) => matches([n.title, n.path, n.content].join('\n'))).map((n) => {
    const { snippet, hit } = snippetOf(n.content, terms);
    return { ...n, content: undefined, snippet, anchor: headingAt(n.content, hit), layer: 'L1' };
  });
  const claimRows = claims.filter((c) => matches(claimSearchText(c))).map((c) => {
    const { snippet } = snippetOf([c.body, ...(c.data.evidence ?? []).map((e) => e.quote), c.data.scope].join('\n'), terms);
    return { id: c.data.id, title: c.data.title, path: c.rel, note: c.data.note, status: c.data.status,
      stance: c.data.stance, tags: c.data.tags ?? [], snippet, layer: 'claim' };
  });
  return { notes: noteRows, claims: claimRows, rule: '多个关键词以空白分隔，全部命中；不区分英文大小写。' };
}
