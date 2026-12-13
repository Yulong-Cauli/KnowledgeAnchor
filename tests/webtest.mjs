#!/usr/bin/env node
// Real HTTP handlers with a disposable data root; never writes production cards.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { test } from 'node:test';
import { createKnowledgeServer } from '../tools/serve.mjs';
import { serializeClaim, parseClaimFile } from '../tools/lib/ka-lib.mjs';

const TODAY = '2026-12-31';
function data(id, status = 'asserted', due) {
  return { id: `claim-fixture-${id}`, title: `Fixture ${id}`, type: 'claim', status, scope: '测试限定条件', stance: 'watch',
    note: 'library/中文 空格/笔记.md#章节', tags: ['test'], evidence: [{ source: 'library/中文 空格/笔记.md', locator: '§1', quote: '来源原文 EvidenceOnlyNeedle', relation: 'supports' }],
    falsifiers: ['限定条件内出现反例'], ...(due ? { review_due: due } : {}),
    signoff: status === 'verified' ? { by: 'fixture-user', at: '2026-01-01', method: 'read', evidence_hash: 'fixture-only' } : null };
}
function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ka-webtest-'));
  fs.mkdirSync(path.join(root, 'claims'));
  fs.mkdirSync(path.join(root, 'index'));
  fs.mkdirSync(path.join(root, 'library/中文 空格'), { recursive: true });
  fs.mkdirSync(path.join(root, 'library/assets/raw'), { recursive: true });
  fs.mkdirSync(path.join(root, 'nightshift'));
  fs.writeFileSync(path.join(root, 'nightshift/LOG.md'), '# Fixture evidence log');
  fs.writeFileSync(path.join(root, 'library/中文 空格/笔记.md'), '# 测试笔记\n\n## 章节\n\nBodyOnlyNeedle 中文检索。\n');
  fs.writeFileSync(path.join(root, 'library/assets/raw/full.md'), '# RawOnlyNeedle');
  const rows = [data('past', 'asserted', '2026-12-30'), data('today', 'asserted', TODAY), data('future', 'asserted', '2027-01-01'),
    data('no-date'), data('verified-due', 'verified', TODAY), data('verified-future', 'verified', '2027-01-01'), data('stale', 'stale'), data('refuted', 'refuted')];
  for (const d of rows) fs.writeFileSync(path.join(root, `claims/${d.id}.md`), serializeClaim({ data: d, body: '## 正文\nClaimBodyNeedle', fields: new Map() }));
  fs.writeFileSync(path.join(root, 'index/claims.jsonl'), 'original-index\n');
  return { root, rows };
}
async function start(options) {
  const server = createKnowledgeServer(options);
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  return { server, url: `http://127.0.0.1:${server.address().port}` };
}
function snapshot(root) {
  return Object.fromEntries(['claims', 'index'].flatMap((dir) => fs.readdirSync(path.join(root, dir)).map((f) => [dir + '/' + f, fs.readFileSync(path.join(root, dir, f), 'utf8')])));
}
async function request(url, endpoint, method = 'GET', body, headers = {}) {
  const res = await fetch(url + endpoint, { method, headers: { 'content-type': 'application/json', ...headers }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const payload = await res.json();
  return { status: res.status, body: payload };
}

test('create/edit validation, exact preservation, conflict and protection through real HTTP', async (t) => {
  const { root } = fixture();
  const { server, url } = await start({ root, today: () => TODAY });
  t.after(() => { server.closeAllConnections(); server.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const valid = { ...data('created'), actor: 'local', body: 'new body' };
  const before = snapshot(root);
  for (const patch of [{ title: '' }, { title: '  ' }, { title: [] }, { scope: '' }, { scope: '\t ' }, { evidence: [] }, { evidence: [''] },
    { evidence: [{ ...valid.evidence[0], quote: '  ' }] }, { evidence: [{ ...valid.evidence[0], source: 'library/missing.md' }] },
    { evidence: [{ ...valid.evidence[0], source: 'javascript:alert(1)' }] }, { falsifiers: null }, { falsifiers: '' }, { falsifiers: {} }, { falsifiers: [''] }, { falsifiers: [null] },
    { related: ['claim-unknown'] }, { related: [null] }, { note: null }, { tags: [null] },
    { note: 'library/../README.md' }, { note: 'library/中文 空格' }, { id: 'claim-fixture-past' }]) {
    const r = await request(url, '/api/claims', 'POST', { ...valid, ...patch });
    assert.ok([400, 409].includes(r.status), JSON.stringify({ patch, r }));
    assert.deepEqual(snapshot(root), before, 'rejected create leaves cards and index unchanged');
  }
  const conflict = path.join(root, 'claims/claim-fixture-conflict.md');
  fs.writeFileSync(conflict, serializeClaim({ data: data('elsewhere'), body: '', fields: new Map() }));
  const conflictedBefore = snapshot(root);
  assert.equal((await request(url, '/api/claims', 'POST', { ...valid, id: 'claim-fixture-conflict' })).status, 409);
  assert.deepEqual(snapshot(root), conflictedBefore);
  fs.rmSync(conflict);
  const created = await request(url, '/api/claims', 'POST', { ...valid, status: 'verified', signoff: { by: 'malicious' } });
  assert.equal(created.status, 201); assert.equal(created.body.status, 'asserted'); assert.equal(created.body.signoff, null);
  assert.equal(Object.hasOwn(created.body, 'review_due'), false);
  const file = path.join(root, 'claims/claim-fixture-created.md');
  const createdData = parseClaimFile(fs.readFileSync(file, 'utf8')).data;
  assert.equal(createdData.id, valid.id);
  assert.equal(Object.hasOwn(createdData, 'review_due'), false);
  assert.match(fs.readFileSync(path.join(root, 'index/claims.jsonl'), 'utf8'), /claim-fixture-created/);
  const card = (await request(url, '/api/claims/' + valid.id)).body;
  const beforeEdit = snapshot(root);
  for (const patch of [{ id: 'claim-renamed' }, { type: 'note' }, { status: 'verified' }, { signoff: null }, { title: ' ' }]) {
    assert.equal((await request(url, '/api/claims/' + valid.id, 'PUT', { actor: 'local', patch })).status, 400);
    assert.deepEqual(snapshot(root), beforeEdit);
  }
  const edited = await request(url, '/api/claims/' + valid.id, 'PUT', { actor: 'local', version: card.version, patch: { title: 'Changed' } });
  assert.equal(edited.status, 200);
  const oldText = beforeEdit['claims/' + valid.id + '.md'];
  const newText = fs.readFileSync(file, 'utf8');
  assert.equal(newText.replace('title: "Changed"', 'title: "Fixture created"'), oldText);
  for (const [name, text] of Object.entries(beforeEdit)) if (name.startsWith('claims/') && !name.endsWith(valid.id + '.md')) assert.equal(fs.readFileSync(path.join(root, name), 'utf8'), text);
  assert.equal((await request(url, '/api/claims/' + valid.id, 'PUT', { actor: 'local', version: card.version, patch: { title: 'Stale edit' } })).status, 409);
  for (const id of ['verified-due', 'stale', 'refuted']) {
    assert.equal((await request(url, '/api/claims/claim-fixture-' + id, 'PUT', { actor: 'local', patch: { title: 'Bad' } })).status, 403);
  }
  // Invalid pre-existing corpus prevents creating another card.
  fs.writeFileSync(path.join(root, 'claims/bad.md'), '---\nid: claim-bad\n---\n');
  const brokenBefore = snapshot(root);
  assert.equal((await request(url, '/api/claims', 'POST', { ...valid, id: 'claim-fixture-other' })).status, 400);
  assert.deepEqual(snapshot(root), brokenBefore);
});

test('local signing saves status and signoff together and protects the signed card', async (t) => {
  const { root } = fixture();
  const rw = await start({ root, today: () => TODAY });
  const ro = await start({ root, readonly: true, today: () => TODAY });
  t.after(() => {
    for (const { server } of [rw, ro]) { server.closeAllConnections(); server.close(); }
    fs.rmSync(root, { recursive: true, force: true });
  });
  const endpoint = '/api/claims/claim-fixture-future';
  const before = snapshot(root);
  const card = (await request(rw.url, endpoint)).body;
  const sign = { by: '  Test signer  ', at: TODAY, version: card.version };
  const localHeaders = (url) => ({ origin: url, 'sec-fetch-site': 'same-origin' });
  const submit = (body, headers = localHeaders(rw.url)) => request(rw.url, endpoint + '/sign', 'POST', body, headers);
  assert.equal((await submit(sign, {})).status, 403);
  assert.equal((await submit(sign, { origin: 'https://example.com', 'sec-fetch-site': 'cross-site' })).status, 403);
  assert.equal((await request(ro.url, endpoint + '/sign', 'POST', sign, localHeaders(ro.url))).status, 403);
  for (const fields of [{ by: '' }, { at: '2026-02-30' }]) {
    assert.equal((await submit({ ...sign, ...fields })).status, 400);
  }
  assert.equal((await submit({ ...sign, version: 'stale' })).status, 409);
  assert.deepEqual(snapshot(root), before);

  const saved = await submit(sign);
  assert.equal(saved.status, 200);
  assert.equal(saved.body.status, 'verified');
  assert.deepEqual(saved.body.signoff, { by: 'Test signer', at: TODAY });
  assert.equal(saved.body.review_due, card.review_due);
  const file = 'claims/claim-fixture-future.md';
  const after = snapshot(root);
  const parsed = parseClaimFile(after[file]);
  const original = parseClaimFile(before[file]);
  assert.deepEqual(parsed.data, { ...original.data, status: 'verified', signoff: saved.body.signoff });
  assert.equal(parsed.body, original.body);
  for (const [key, field] of original.fields) {
    if (!['status', 'signoff'].includes(key)) assert.equal(parsed.fields.get(key).raw, field.raw);
  }
  const indexed = after['index/claims.jsonl'].trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(indexed.find((row) => row.id === card.id).status, 'verified');
  assert.equal((await submit(sign)).status, 403);
  assert.equal((await request(rw.url, endpoint, 'PUT', { actor: 'local', patch: { title: 'Changed' } })).status, 403);
  assert.deepEqual(snapshot(root), after);
});

test('statistical records may omit or clear falsifiers; existing predictions remain editable', async (t) => {
  const { root } = fixture(); const { server, url } = await start({ root, today: () => TODAY });
  t.after(() => { server.closeAllConnections(); server.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const original = snapshot(root);
  const candidate = { ...data('statistic'), actor: 'local', body: 'Fixed-dataset descriptive result' };
  delete candidate.falsifiers;
  const created = await request(url, '/api/claims', 'POST', candidate);
  assert.equal(created.status, 201);
  assert.equal(Object.hasOwn(created.body, 'falsifiers'), false);
  const endpoint = '/api/claims/' + candidate.id;
  const file = path.join(root, 'claims', candidate.id + '.md');
  assert.equal(parseClaimFile(fs.readFileSync(file, 'utf8')).fields.has('falsifiers'), false);
  const edited = await request(url, endpoint, 'PUT', { actor: 'local', patch: { title: 'Updated statistic' } });
  assert.equal(edited.status, 200);
  assert.equal(Object.hasOwn(edited.body, 'falsifiers'), false, 'unrelated edit does not add a dummy field');
  const added = await request(url, endpoint, 'PUT', { actor: 'local', patch: { falsifiers: ['A specific predicted result is contradicted'] } });
  assert.equal(added.status, 200);
  assert.deepEqual(added.body.falsifiers, ['A specific predicted result is contradicted']);
  const cleared = await request(url, endpoint, 'PUT', { actor: 'local', patch: { falsifiers: [] } });
  assert.equal(cleared.status, 200);
  assert.deepEqual((await request(url, endpoint)).body.falsifiers, []);
  const empty = await request(url, '/api/claims', 'POST', { ...candidate, id: 'claim-fixture-empty-falsifiers', falsifiers: [] });
  assert.equal(empty.status, 201);
  for (const value of [null, '', {}, [''], [null]]) {
    const before = snapshot(root);
    assert.equal((await request(url, endpoint, 'PUT', { actor: 'local', patch: { falsifiers: value } })).status, 400);
    assert.deepEqual(snapshot(root), before, 'invalid optional values leave files and index unchanged');
  }
  for (const [name, text] of Object.entries(original)) {
    if (name.startsWith('claims/')) assert.equal(fs.readFileSync(path.join(root, name), 'utf8'), text);
  }
  assert.equal(parseClaimFile(fs.readFileSync(file, 'utf8')).data.signoff, null);
});

test('legacy review dates stay in source files and do not schedule or sort claims', async (t) => {
  const { root, rows } = fixture(); const { server, url } = await start({ root, today: () => TODAY });
  t.after(() => { server.closeAllConnections(); server.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const before = snapshot(root);
  const meta = (await request(url, '/api/meta')).body;
  assert.deepEqual(meta.counts, { asserted: 4, verified: 2, refuted: 1, stale: 1 });
  assert.equal(Object.hasOwn(meta, 'reviews'), false);
  const all = (await request(url, '/api/claims?status=asserted&sort=due')).body.claims;
  assert.deepEqual(all.map(({ id }) => id), rows.filter(({ status }) => status === 'asserted').map(({ id }) => id).sort());
  assert.ok(all.every((card) => !Object.hasOwn(card, 'review_due')));
  const endpoint = '/api/claims/claim-fixture-past';
  for (const action of ['reviewed', 'postpone', 'today']) {
    assert.equal((await request(url, `${endpoint}/${action}`, 'POST', { actor: 'local', days: 30 })).status, 404);
  }
  assert.equal((await request(url, endpoint, 'PUT', { actor: 'local', patch: { review_due: '' } })).status, 400);
  assert.deepEqual(snapshot(root), before);
  const edited = await request(url, endpoint, 'PUT', { actor: 'local', patch: { title: 'Updated legacy card' } });
  assert.equal(edited.status, 200);
  const file = 'claims/claim-fixture-past.md';
  const after = parseClaimFile(snapshot(root)[file]);
  assert.equal(after.fields.get('review_due').raw, parseClaimFile(before[file]).fields.get('review_due').raw);
  const created = await request(url, '/api/claims', 'POST', { ...data('retired-date', 'asserted', TODAY), actor: 'local' });
  assert.equal(created.status, 201);
  assert.equal(Object.hasOwn(created.body, 'review_due'), false);
  assert.equal(Object.hasOwn(parseClaimFile(snapshot(root)['claims/claim-fixture-retired-date.md']).data, 'review_due'), false);
});

test('full text search, links, deduplication, refresh, allowed resources and traversal protection', async (t) => {
  const { root } = fixture(); const { server, url } = await start({ root, today: () => TODAY });
  t.after(() => { server.closeAllConnections(); server.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const search = async (q) => (await request(url, '/api/search?q=' + encodeURIComponent(q))).body;
  const notes = await search('bodyonlyneedle 中文检索');
  assert.equal(notes.notes.length, 1); assert.match(notes.notes[0].snippet, /BodyOnlyNeedle/); assert.equal(notes.notes[0].anchor, '章节');
  assert.equal((await search('RawOnlyNeedle')).notes.length, 0);
  assert.equal((await search('EvidenceOnlyNeedle')).claims.length, 8);
  assert.equal((await search('ClaimBodyNeedle')).claims[0].stance, 'watch');
  assert.equal((await request(url, '/api/claims?q=ClaimBodyNeedle')).body.claims.length, 8);
  const noteUrl = '/api/note?path=' + encodeURIComponent('library/中文 空格/笔记.md#章节');
  assert.equal((await request(url, noteUrl)).body.related.length, 8);
  await request(url, '/api/claims/claim-fixture-past', 'PUT', { actor: 'local', patch: { note: '' } });
  const related = (await request(url, noteUrl)).body.related;
  assert.equal(related.length, 8); assert.equal(related.find((r) => r.id === 'claim-fixture-past').primary, false);
  fs.appendFileSync(path.join(root, 'library/中文 空格/笔记.md'), '\nFreshEditNeedle');
  assert.equal((await search('FreshEditNeedle')).notes.length, 1);
  assert.equal((await fetch(url + '/api/resource?path=' + encodeURIComponent('library/中文%20空格/笔记.md'))).status, 200);
  assert.equal((await fetch(url + '/api/resource?path=nightshift/LOG.md')).status, 200);
  assert.equal((await request(url, '/api/note?path=nightshift/LOG.md')).status, 404, 'evidence log is not presented as an L1 note');
  const figureDir = 'experiments/example/profile/figures';
  fs.mkdirSync(path.join(root, figureDir), { recursive: true });
  fs.writeFileSync(path.join(root, figureDir, 'plot.png'), 'fixture figure');
  fs.writeFileSync(path.join(root, figureDir, 'results.json'), '{}');
  fs.writeFileSync(path.join(root, 'experiments/example/plot.png'), 'outside figures');
  const resource = (rel) => url + '/api/resource?path=' + encodeURIComponent(rel);
  const figure = await fetch(resource(figureDir + '/plot.png'));
  assert.equal(figure.status, 200);
  assert.equal(figure.headers.get('content-type'), 'image/png');
  assert.equal(await figure.text(), 'fixture figure');
  for (const rel of [figureDir + '/results.json', 'experiments/example/plot.png', figureDir + '/../../plot.png']) {
    assert.equal((await fetch(resource(rel))).status, 404, rel);
  }
  for (const unsafe of ['library/../../README.md', 'library/%2e%2e/%2e%2e/README.md', 'library/..\\..\\README.md', 'C:/Windows/win.ini', 'library/%00.md', 'claims/../index/claims.jsonl', 'library/assets/no.js', 'library/%zz']) {
    assert.equal((await request(url, '/api/resource?path=' + encodeURIComponent(unsafe))).status, 404, unsafe);
  }
  // Junctions are available without symlink privileges on Windows.
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'ka-outside-'));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  fs.writeFileSync(path.join(outside, 'secret.md'), 'secret');
  fs.symlinkSync(outside, path.join(root, 'library/escape'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal((await request(url, '/api/resource?path=library/escape/secret.md')).status, 404);
  fs.writeFileSync(path.join(outside, 'plot.png'), 'outside repository');
  fs.symlinkSync(outside, path.join(root, 'experiments/example/figures'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal((await fetch(resource('experiments/example/figures/plot.png'))).status, 404);
});

test('readonly HTTP rejects all writes; disk/index failure is not reported as a complete save', async (t) => {
  const { root } = fixture(); const ro = await start({ root, readonly: true, today: () => TODAY });
  const rw = await start({ root, today: () => TODAY });
  t.after(() => { for (const s of [ro.server, rw.server]) { s.closeAllConnections(); s.close(); } fs.rmSync(root, { recursive: true, force: true }); });
  const before = snapshot(root);
  assert.equal((await request(ro.url, '/api/claims', 'POST', { ...data('new'), actor: 'local' })).status, 403);
  assert.equal((await request(ro.url, '/api/claims/claim-fixture-past', 'PUT', { actor: 'local', patch: { title: 'Bad' } })).status, 403);
  assert.equal((await request(ro.url, '/api/claims/claim-fixture-past/sign', 'POST', { by: 'Test signer', at: TODAY })).status, 403);
  assert.deepEqual(snapshot(root), before);
  // Block the temp index path to exercise partial persistence reporting.
  fs.mkdirSync(path.join(root, 'index/claims.jsonl.tmp'));
  const failed = await request(rw.url, '/api/claims/claim-fixture-past', 'PUT', { actor: 'local', patch: { title: 'Written before index failure' } });
  assert.equal(failed.status, 500); assert.match(failed.body.error, /卡片已写入.*索引重建失败/);
  assert.equal(fs.readFileSync(path.join(root, 'index/claims.jsonl'), 'utf8'), before['index/claims.jsonl']);
});

test('a claim can cite and open archived experiment results', async (t) => {
  const { root } = fixture();
  const { server, url } = await start({ root, today: () => TODAY });
  t.after(() => { server.closeAllConnections(); server.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const experiment = 'experiments/复算 示例';
  const results = `${experiment}/run-1/results`;
  const report = `${experiment}/run-1/RESULTS.md`;
  const metrics = `${results}/metrics.json`;
  const privateResult = `${experiment}/data/run-1/results/metrics.json`;
  for (const [file, content] of [[report, '# 结果'], [metrics, '{"count":42}'], [privateResult, '{}'], [`${results}/code.py`, 'pass']]) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), content);
  }
  const item = (source) => ({ source, locator: 'run-1 / count', quote: '42', relation: 'supports' });
  const candidate = { ...data('archived-experiment'), actor: 'local' };
  const evidence = [item(metrics.replace(' ', '%20')), item(report + '#结果')];
  const created = await request(url, '/api/claims', 'POST', { ...candidate, evidence });
  assert.equal(created.status, 201);
  assert.deepEqual(created.body.evidence, evidence);
  const resource = (source) => fetch(url + '/api/resource?path=' + encodeURIComponent(source));
  assert.deepEqual(await (await resource(metrics)).json(), { count: 42 });
  assert.equal(await (await resource(report)).text(), '# 结果');
  assert.equal((await request(url, '/api/note?path=' + encodeURIComponent(report))).status, 404);
  assert.equal((await request(url, '/api/search?q=metrics.json')).body.claims.length, 1);
  for (const source of [privateResult, `${results}/missing.json`, `${results}/code.py`]) {
    assert.equal((await resource(source)).status, 404);
    assert.equal((await request(url, `/api/claims/${candidate.id}`, 'PUT', { actor: 'local', patch: { evidence: [item(source)] } })).status, 400);
  }
});
