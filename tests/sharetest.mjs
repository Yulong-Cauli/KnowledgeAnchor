#!/usr/bin/env node
// Share package regression: ZIP container safety, export dependency planning,
// import validation + merge idempotence, and the HTTP endpoints end to end.
// Runs entirely on disposable fixture roots; production data is never touched.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { test } from 'node:test';
import { loadClaims, buildIndex, serializeClaim, validateClaims } from '../tools/lib/ka-lib.mjs';
import { createKnowledgeServer } from '../tools/serve.mjs';
import {
  analyzeExport,
  applyImport,
  buildSharePackage,
  buildZip,
  planImport,
  readZip,
  stageImport,
  takeStaged,
  validateShareArchive,
  verifyPackageSelfContained,
} from '../tools/lib/ka-share.mjs';

const RAW_URL = 'https://raw.githubusercontent.com/Yulong-Cauli/KnowledgeAnchor/main/library/assets/ShareAssets/Figure1.svg';
const NOTE_A = 'library/A/笔记A.md';
const NOTE_B = 'library/B/笔记B.md';
const FIGURE = 'library/assets/ShareAssets/Figure1.svg';
const PAPER_PDF = 'library/assets/ShareAssets/paper 原件.pdf';
const EVIDENCE_MD = 'nightshift/verify/evidence.md';

function card(id, extra = {}, body = '## 正文\n\n内容。') {
  return { id, title: `卡 ${id}`, type: 'claim', status: 'asserted', scope: '测试范围', stance: 'watch',
    note: NOTE_A, tags: ['share'], evidence: [{ source: NOTE_A, locator: '§1', quote: '原文引用。', relation: 'supports' }],
    ...extra };
}

function writeClaim(root, data, body) {
  fs.writeFileSync(path.join(root, `claims/${data.id}.md`), serializeClaim({ data, body, fields: new Map() }));
}

// Root A (sender): two notes (A links B + GitHub raw asset), assets, evidence
// log, and claims covering every dependency shape:
//   alpha ⇄ beta (mutual related), beta carries nightshift evidence + signoff;
//   gamma's related points at a card that will never exist;
//   epsilon depends on gamma (transitive pending);
//   delta's note/evidence live in note B (conflict propagation).
function senderRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ka-share-a-'));
  fs.mkdirSync(path.join(root, 'claims'));
  fs.mkdirSync(path.join(root, 'library/A'), { recursive: true });
  fs.mkdirSync(path.join(root, 'library/B'), { recursive: true });
  fs.mkdirSync(path.join(root, 'library/assets/ShareAssets'), { recursive: true });
  fs.mkdirSync(path.join(root, 'nightshift/verify'), { recursive: true });
  fs.writeFileSync(path.join(root, NOTE_A), `# 笔记A\n\n![远程图](${RAW_URL})\n\n![本地图](../assets/ShareAssets/Figure1.svg)\n\n[论文](<../assets/ShareAssets/paper 原件.pdf>)\n\n[笔记B](${NOTE_B})\n\n引用 [另一卡](../../claims/claim-share-delta.md)。\n`);
  fs.writeFileSync(path.join(root, NOTE_B), '# 笔记B\n\n只被链接的笔记。\n');
  fs.writeFileSync(path.join(root, FIGURE), '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10"/></svg>');
  fs.writeFileSync(path.join(root, PAPER_PDF), '%PDF-1.4 fixture');
  fs.writeFileSync(path.join(root, EVIDENCE_MD), '# 核查证据日志\n\n夜班核查记录。\n');
  writeClaim(root, card('claim-share-alpha', {
    related: ['claim-share-beta'],
    evidence: [{ source: NOTE_A, locator: '§1', quote: '原文引用。', relation: 'supports' }, { source: PAPER_PDF, locator: 'p.2', quote: 'PDF 原文。', relation: 'supports' }],
  }));
  writeClaim(root, card('claim-share-beta', {
    status: 'verified', related: ['claim-share-alpha'],
    evidence: [{ source: EVIDENCE_MD, locator: 'L1', quote: '核查记录。', relation: 'supports' }],
    signoff: { by: '测试签署人', at: '2026-11-01' },
  }, '## 核查记录\n\n已签署卡。'));
  writeClaim(root, card('claim-share-gamma', { related: ['claim-share-missing'] }));
  writeClaim(root, card('claim-share-epsilon', { related: ['claim-share-gamma'] }));
  writeClaim(root, card('claim-share-delta', { note: NOTE_B, evidence: [{ source: NOTE_B, locator: '§1', quote: '笔记B 引用。', relation: 'supports' }] }));
  return root;
}

function entryNames(entries) {
  return new Set(entries.map((e) => e.name));
}

function manifestWith(entries, patch = {}) {
  const manifest = JSON.parse(entries.find((e) => e.name === 'manifest.json').data.toString('utf8'));
  return Buffer.from(JSON.stringify({ ...manifest, ...patch }));
}

test('experiment evidence requires approval and remains a dependency on import', (t) => {
  const sender = senderRoot();
  const receiver = fs.mkdtempSync(path.join(os.tmpdir(), 'ka-share-experiment-'));
  const redirected = fs.mkdtempSync(path.join(os.tmpdir(), 'ka-share-redirect-'));
  t.after(() => {
    for (const root of [sender, receiver, redirected]) fs.rmSync(root, { recursive: true, force: true });
  });
  const id = 'claim-share-experiment';
  const result = 'experiments/复算 示例/run-1/results/metrics.json';
  const resultBytes = '{"count":42}';
  fs.mkdirSync(path.dirname(path.join(sender, result)), { recursive: true });
  fs.writeFileSync(path.join(sender, result), resultBytes);
  writeClaim(sender, card(id, { note: undefined, evidence: [
    { source: result.replace(' ', '%20'), locator: 'run-1 / count', quote: '42', relation: 'supports' },
  ] }));
  const selection = { claims: [id] };
  const cardPath = `claims/${id}.md`;
  const preview = analyzeExport(sender, selection);
  assert.ok(preview.suggestions.evidence.some((row) => row.path === result && row.required));

  const unapproved = buildSharePackage(sender, selection);
  assert.equal(unapproved.pending[0].id, id);
  assert.ok(!unapproved.entries.some((entry) => entry.name === result || entry.name === cardPath));

  const checked = validateShareArchive(buildZip(buildSharePackage(sender, { ...selection, evidence: [result] }).entries));
  assert.deepEqual(checked.errors ?? [], []);
  assert.deepEqual(verifyPackageSelfContained(checked.files), []);
  const helpers = { loadClaims, buildIndex };
  const imported = applyImport(receiver, checked, [], helpers);
  assert.equal(imported.written, 2);
  assert.equal(imported.indexError, null);
  assert.equal(fs.readFileSync(path.join(receiver, result), 'utf8'), resultBytes);
  assert.deepEqual(validateClaims(loadClaims(receiver).claims, receiver), []);
  assert.equal(planImport(receiver, checked, loadClaims(receiver).claims).skip.length, 2);

  fs.mkdirSync(path.join(redirected, 'claims'));
  fs.symlinkSync(path.join(sender, 'experiments'), path.join(redirected, 'experiments'), process.platform === 'win32' ? 'junction' : 'dir');
  const blocked = applyImport(redirected, checked, [], helpers);
  assert.equal(blocked.written, 0);
  assert.ok(blocked.plan.pending.some((row) => row.path === cardPath));

  fs.unlinkSync(path.join(receiver, cardPath));
  fs.writeFileSync(path.join(receiver, result), '{"count":43}');
  const conflict = planImport(receiver, checked, []);
  assert.ok(conflict.conflict.some((row) => row.path === result));
  assert.ok(conflict.pending.some((row) => row.path === cardPath));
});

test('zip container: unicode names round-trip, corruption and hazards rejected', () => {
  const zip = buildZip([
    { name: 'library/中文 目录/笔记.md', data: Buffer.from('# 你好\n\n内容', 'utf8') },
    { name: 'claims/claim-x.md', data: Buffer.from('---\nid: claim-x\n---\n', 'utf8') },
  ]);
  const { errors, files } = readZip(zip);
  assert.deepEqual(errors, []);
  assert.equal(files.length, 2);
  assert.equal(files[0].name, 'library/中文 目录/笔记.md');
  assert.equal(files[0].data.toString('utf8'), '# 你好\n\n内容');

  // Corrupt one byte inside the first entry's deflate stream → CRC/size error.
  const corrupted = Buffer.from(zip);
  const firstData = 30 + Buffer.from('library/中文 目录/笔记.md', 'utf8').length;
  corrupted[firstData + 2] ^= 0xff;
  const checked = validateShareArchive(corrupted);
  assert.ok(checked.errors?.some((e) => /CRC|解压|大小/.test(e)), JSON.stringify(checked.errors));

  // Not a zip at all.
  assert.ok(validateShareArchive(Buffer.from('plain text')).errors?.some((e) => /ZIP/.test(e)));

  // Traversal path is rejected by the entry-name safety rules.
  const traversal = readZip(buildZip([{ name: '../evil.txt', data: Buffer.from('x') }]));
  assert.ok(traversal.errors.some((e) => /越界路径/.test(e)));

  // Symlink entry (unix mode bits in the central directory) is rejected.
  const patched = Buffer.from(buildZip([{ name: 'library/x.md', data: Buffer.from('x') }]));
  const nameLen = Buffer.from('library/x.md', 'utf8').length;
  const centralOffset = 30 + nameLen + patched.readUInt32LE(18);
  patched.writeUInt32LE((0xa000 << 16) >>> 0, centralOffset + 38);
  const linkResult = readZip(patched);
  assert.ok(linkResult.errors.some((e) => /符号链接/.test(e)), JSON.stringify(linkResult.errors));

  // Two entries that would land on one Windows filename are rejected together.
  const collision = readZip(buildZip([
    { name: 'library/A.md', data: Buffer.from('1') },
    { name: 'library/a.md', data: Buffer.from('2') },
  ]));
  assert.ok(collision.errors.some((e) => /同一文件名/.test(e)));
  const reserved = readZip(buildZip([{ name: 'library/CON.md', data: Buffer.from('x') }]));
  assert.ok(reserved.errors.some((e) => /保留名/.test(e)));
});

test('export notes-only: auto attachments, GitHub URL rewrite, manifest hashes', () => {
  const root = senderRoot();
  try {
    const report = analyzeExport(root, { notes: [NOTE_A], claims: [] });
    assert.equal(report.notes.length, 1);
    assert.ok(report.attachments.some((a) => a.path === FIGURE && a.exists));
    assert.ok(report.suggestions.notes.some((n) => n.path === NOTE_B && !n.required), JSON.stringify(report.suggestions));
    assert.ok(report.suggestions.claims.some((c) => c.id === 'claim-share-alpha' && !c.required), JSON.stringify(report.suggestions.claims));

    const built = buildSharePackage(root, { notes: [NOTE_A] });
    assert.equal(built.error, undefined);
    const names = entryNames(built.entries);
    assert.ok(names.has('manifest.json') && names.has(NOTE_A) && names.has(FIGURE) && names.has(PAPER_PDF));
    assert.ok(!names.has(NOTE_B), '未确认的链接笔记不随包');

    const packagedNote = built.entries.find((e) => e.name === NOTE_A).data.toString('utf8');
    assert.ok(!packagedNote.includes('raw.githubusercontent.com'), '导出副本改写 GitHub 地址');
    assert.ok(packagedNote.includes('../assets/ShareAssets/Figure1.svg'));
    assert.equal(fs.readFileSync(path.join(root, NOTE_A), 'utf8').includes('raw.githubusercontent.com'), true, '原笔记不被改写');

    const reopened = validateShareArchive(buildZip(built.entries));
    assert.deepEqual(reopened.errors ?? [], []);
    assert.equal(verifyPackageSelfContained(reopened.files).length, 0);
    const manifestFile = reopened.manifest.files.find((f) => f.path === NOTE_A);
    assert.ok(manifestFile && manifestFile.bytes === built.entries.find((e) => e.name === NOTE_A).data.length);
    assert.deepEqual(built.items, [{ type: 'note', path: NOTE_A }]);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('export claims: pending without deps, packaged with approvals', () => {
  const root = senderRoot();
  try {
    // No approvals: alpha (note missing), beta (nightshift evidence not
    // approved), gamma (phantom related), epsilon (depends on gamma) all pend.
    let built = buildSharePackage(root, { notes: [], claims: ['claim-share-alpha', 'claim-share-beta', 'claim-share-gamma', 'claim-share-epsilon'] });
    assert.equal(built.error, undefined);
    assert.deepEqual(built.pending.map((p) => p.id).sort(),
      ['claim-share-alpha', 'claim-share-beta', 'claim-share-epsilon', 'claim-share-gamma'], JSON.stringify(built.pending));
    assert.ok(!entryNames(built.entries).has('claims/claim-share-alpha.md'), '待处理卡不进包');
    assert.equal(built.items.length, 0);

    // Approve the shared dependencies: alpha+beta pack; gamma still pends on
    // its phantom related, and epsilon follows gamma into the pending list.
    built = buildSharePackage(root, {
      notes: [], claims: ['claim-share-alpha', 'claim-share-beta', 'claim-share-gamma', 'claim-share-epsilon'],
      extraNotes: [NOTE_A], evidence: [EVIDENCE_MD], extraClaims: [],
    });
    assert.deepEqual(built.pending.map((p) => p.id), ['claim-share-gamma', 'claim-share-epsilon'], JSON.stringify(built.pending));
    const names = entryNames(built.entries);
    for (const expected of ['claims/claim-share-alpha.md', 'claims/claim-share-beta.md', NOTE_A, EVIDENCE_MD, PAPER_PDF, FIGURE]) {
      assert.ok(names.has(expected), `缺少 ${expected}`);
    }
    assert.ok(!names.has(NOTE_B));
    assert.deepEqual(built.items.map((i) => i.path).sort(), ['claims/claim-share-alpha.md', 'claims/claim-share-beta.md']);
    const reopened = validateShareArchive(buildZip(built.entries));
    assert.deepEqual(reopened.errors ?? [], []);
    assert.equal(verifyPackageSelfContained(reopened.files).length, 0, '依赖自检');

    // The verified card keeps its signoff byte-for-byte.
    const betaInPackage = built.entries.find((e) => e.name === 'claims/claim-share-beta.md').data.toString('utf8');
    assert.equal(betaInPackage, fs.readFileSync(path.join(root, 'claims/claim-share-beta.md'), 'utf8'));
    assert.match(betaInPackage, /by: 测试签署人/);

    // UI defaults: approving every required suggestion (transitive closure
    // included) must produce a complete package with nothing left pending.
    const report = analyzeExport(root, { notes: [], claims: ['claim-share-alpha'] });
    assert.ok(report.suggestions.claims.some((c) => c.id === 'claim-share-beta' && c.required));
    assert.ok(report.suggestions.evidence.some((e) => e.path === EVIDENCE_MD && e.required), '关联卡自身的证据进入传递闭包');
    const uiDefaults = {
      notes: [], claims: ['claim-share-alpha'],
      extraNotes: report.suggestions.notes.filter((n) => n.required).map((n) => n.path),
      extraClaims: report.suggestions.claims.filter((c) => c.required).map((c) => c.id),
      evidence: report.suggestions.evidence.filter((e) => e.required).map((e) => e.path),
    };
    const uiBuilt = buildSharePackage(root, uiDefaults);
    assert.equal(uiBuilt.error, undefined);
    assert.deepEqual(uiBuilt.pending, [], JSON.stringify(uiBuilt.pending));
    assert.deepEqual(uiBuilt.warnings, []);
    // items list only what the user selected; beta travels as a dependency.
    assert.deepEqual(uiBuilt.items.map((i) => i.path), ['claims/claim-share-alpha.md']);
    assert.ok(entryNames(uiBuilt.entries).has('claims/claim-share-beta.md'), '关联卡作为随附文件在包内');
    assert.equal(verifyPackageSelfContained(uiBuilt.entries).length, 0);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('import: adds, skip on repeat (idempotent), conflicts keep receiver originals', () => {
  const sender = senderRoot();
  const receiver = fs.mkdtempSync(path.join(os.tmpdir(), 'ka-share-b-'));
  try {
    fs.mkdirSync(path.join(receiver, 'claims'));
    const built = buildSharePackage(sender, {
      notes: [], claims: ['claim-share-alpha', 'claim-share-beta', 'claim-share-gamma'],
      extraNotes: [NOTE_A, NOTE_B], evidence: [EVIDENCE_MD], extraClaims: [],
    });
    assert.equal(built.error, undefined);
    const zip = buildZip(built.entries);
    const checked = validateShareArchive(zip);
    assert.deepEqual(checked.errors ?? [], []);

    const helpers = { loadClaims, buildIndex };
    // 1st import on an empty receiver: everything lands, index rebuilt.
    let corpus = loadClaims(receiver).claims;
    let plan = planImport(receiver, checked, corpus);
    assert.equal(plan.errors.length, 0);
    assert.equal(plan.conflict.length, 0);
    assert.equal(plan.skip.length, 0);
    const addPaths = plan.add.map((a) => a.path);
    assert.ok(addPaths.includes(NOTE_A) && addPaths.includes('claims/claim-share-alpha.md'));
    // gamma was pending at export, so it never entered the package.
    assert.ok(!addPaths.includes('claims/claim-share-gamma.md'));
    const result = applyImport(receiver, checked, corpus, helpers);
    assert.equal(result.written, plan.add.length);
    assert.equal(result.indexError, null);
    assert.ok(fs.existsSync(path.join(receiver, FIGURE)));
    assert.equal(fs.readFileSync(path.join(receiver, 'claims/claim-share-beta.md'), 'utf8'),
      fs.readFileSync(path.join(sender, 'claims/claim-share-beta.md'), 'utf8'), '签署卡逐字节一致');
    assert.ok(fs.readFileSync(path.join(receiver, 'index/claims.jsonl'), 'utf8').includes('claim-share-alpha'));

    // 2nd import: identical content → all skipped, files untouched.
    corpus = loadClaims(receiver).claims;
    plan = planImport(receiver, checked, corpus);
    assert.equal(plan.add.length, 0);
    assert.equal(plan.skip.length, checked.manifest.files.length);
    const before = corpus.map((c) => c.text).join('|');
    const result2 = applyImport(receiver, checked, corpus, helpers);
    assert.equal(result2.written, 0);
    assert.equal(loadClaims(receiver).claims.map((c) => c.text).join('|'), before);

    // 3rd: receiver's note B changed → conflict kept, dependent delta pends.
    fs.writeFileSync(path.join(receiver, NOTE_B), '# 笔记B\n\n接收方已修改。\n');
    const built2 = buildSharePackage(sender, { notes: [NOTE_B], claims: ['claim-share-delta'] });
    assert.equal(built2.error, undefined);
    const checked2 = validateShareArchive(buildZip(built2.entries));
    corpus = loadClaims(receiver).claims;
    plan = planImport(receiver, checked2, corpus);
    assert.ok(plan.conflict.some((c) => c.path === NOTE_B), JSON.stringify(plan));
    assert.ok(plan.pending.some((p) => p.path === 'claims/claim-share-delta.md'), '依赖冲突的卡进入待处理');
    const result3 = applyImport(receiver, checked2, corpus, helpers);
    assert.equal(result3.written, 0);
    assert.ok(fs.readFileSync(path.join(receiver, NOTE_B), 'utf8').includes('接收方已修改'), '保留接收方原件');

    // 4th: transitive pending on a fresh receiver whose evidence log conflicts:
    // beta pends on the conflicting nightshift evidence, so alpha (related to
    // beta) must pend too — never written with a dangling related id.
    const receiver2 = fs.mkdtempSync(path.join(os.tmpdir(), 'ka-share-c-'));
    fs.mkdirSync(path.join(receiver2, 'claims'));
    fs.mkdirSync(path.join(receiver2, 'nightshift/verify'), { recursive: true });
    fs.writeFileSync(path.join(receiver2, EVIDENCE_MD), '# 核查证据日志\n\n接收方自己的版本。\n');
    try {
      const built3 = buildSharePackage(sender, {
        notes: [], claims: ['claim-share-alpha', 'claim-share-beta'], extraNotes: [NOTE_A], evidence: [EVIDENCE_MD],
      });
      assert.equal(built3.pending.length, 0, JSON.stringify(built3.pending));
      const checked3 = validateShareArchive(buildZip(built3.entries));
      corpus = loadClaims(receiver2).claims;
      plan = planImport(receiver2, checked3, corpus);
      const pendingPaths = plan.pending.map((p) => p.path);
      assert.ok(pendingPaths.includes('claims/claim-share-beta.md'), JSON.stringify(plan.pending));
      assert.ok(pendingPaths.includes('claims/claim-share-alpha.md'), 'related 依赖进入待处理会传播');
      const result4 = applyImport(receiver2, checked3, corpus, helpers);
      assert.equal(result4.written, plan.add.length); // attachments still land
      assert.ok(!fs.existsSync(path.join(receiver2, 'claims/claim-share-beta.md')));
      assert.ok(!fs.existsSync(path.join(receiver2, 'claims/claim-share-alpha.md')));
    } finally { fs.rmSync(receiver2, { recursive: true, force: true }); }
  } finally {
    fs.rmSync(sender, { recursive: true, force: true });
    fs.rmSync(receiver, { recursive: true, force: true });
  }
});

test('import rejects: missing entry, extra file, unknown version, wrong format, out-of-scope layer', () => {
  const sender = senderRoot();
  try {
    const entries = buildSharePackage(sender, { notes: [NOTE_A] }).entries;
    // Manifest lists a file the archive does not contain.
    const ghostManifest = manifestWith(entries, { files: [
      ...JSON.parse(entries[0].data.toString('utf8')).files,
      { path: 'library/assets/ShareAssets/ghost.png', bytes: 3, sha256: 'a'.repeat(64) },
    ] });
    const ghostEntries = entries.map((e) => e.name === 'manifest.json' ? { name: e.name, data: ghostManifest } : e);
    assert.ok(validateShareArchive(buildZip(ghostEntries)).errors?.some((e) => /在包内不存在/.test(e)));
    // Archive carries a file the manifest does not list.
    const smuggled = [...entries, { name: 'library/assets/extra.png', data: Buffer.from('evil') }];
    assert.ok(validateShareArchive(buildZip(smuggled)).errors?.some((e) => /清单之外/.test(e)));
    // Unknown version and wrong format are rejected as a whole.
    assert.ok(validateShareArchive(buildZip(entries.map((e) => e.name === 'manifest.json' ? { name: e.name, data: manifestWith(entries, { version: 2 }) } : e))).errors?.some((e) => /版本/.test(e)));
    assert.ok(validateShareArchive(buildZip(entries.map((e) => e.name === 'manifest.json' ? { name: e.name, data: manifestWith(entries, { format: 'other-tool' }) } : e))).errors?.some((e) => /format/.test(e)));
    // Program sources never pass the layer check.
    const withSource = [...entries, { name: 'tools/ka.mjs', data: Buffer.from('abc') }];
    const sourceManifest = manifestWith(entries, { files: [
      ...JSON.parse(entries[0].data.toString('utf8')).files,
      { path: 'tools/ka.mjs', bytes: 3, sha256: 'b'.repeat(64) },
    ] });
    const sourceZip = buildZip(withSource.map((e) => e.name === 'manifest.json' ? { name: e.name, data: sourceManifest } : e));
    assert.ok(validateShareArchive(sourceZip).errors?.some((e) => /越界/.test(e)));
  } finally { fs.rmSync(sender, { recursive: true, force: true }); }
});

test('staging: take and miss', () => {
  const id = stageImport(Buffer.from('package'));
  assert.ok(takeStaged(id));
  assert.equal(takeStaged('nope'), null);
});

test('HTTP endpoints: list, preview, export writes .ka, import preview/apply, readonly 403', async (t) => {
  const sender = senderRoot();
  const receiver = fs.mkdtempSync(path.join(os.tmpdir(), 'ka-share-http-'));
  fs.mkdirSync(path.join(receiver, 'claims'));
  const serverA = createKnowledgeServer({ root: sender, today: () => '2026-11-15' });
  const serverB = createKnowledgeServer({ root: receiver, today: () => '2026-11-15' });
  const readonlyServer = createKnowledgeServer({ root: receiver, readonly: true, today: () => '2026-11-15' });
  t.after(() => {
    for (const server of [serverA, serverB, readonlyServer]) { server.closeAllConnections(); server.close(); }
    fs.rmSync(sender, { recursive: true, force: true });
    fs.rmSync(receiver, { recursive: true, force: true });
  });
  // Attach 'listening' waits BEFORE calling listen(): with all three servers
  // starting in one synchronous block, later events would otherwise fire
  // while this coroutine is still awaiting the first one.
  const upA = once(serverA, 'listening');
  const upB = once(serverB, 'listening');
  const upRo = once(readonlyServer, 'listening');
  serverA.listen(0, '127.0.0.1'); serverB.listen(0, '127.0.0.1'); readonlyServer.listen(0, '127.0.0.1');
  await upA; await upB; await upRo;
  const a = `http://127.0.0.1:${serverA.address().port}`;
  const b = `http://127.0.0.1:${serverB.address().port}`;
  const ro = `http://127.0.0.1:${readonlyServer.address().port}`;
  const json = async (url, endpoint, method = 'GET', body, headers = {}) => {
    const res = await fetch(url + endpoint, { method, headers: { ...(body !== undefined && typeof body === 'string' ? { 'content-type': 'application/json' } : {}), ...headers }, ...(body !== undefined ? { body } : {}) });
    return { status: res.status, body: await res.json() };
  };

  const list = await json(a, '/api/share/list');
  assert.equal(list.status, 200);
  assert.ok(list.body.notes.some((n) => n.path === NOTE_A));
  assert.ok(list.body.claims.some((c) => c.id === 'claim-share-alpha'));

  const preview = await json(a, '/api/share/preview', 'POST', JSON.stringify({ notes: [NOTE_A], claims: ['claim-share-alpha'] }));
  assert.equal(preview.status, 200);
  assert.ok(preview.body.suggestions.notes.some((n) => n.path === NOTE_B));
  assert.ok(preview.body.suggestions.claims.some((c) => c.id === 'claim-share-beta' && c.required));

  const exportResult = await json(a, '/api/share/export', 'POST', JSON.stringify({
    notes: [NOTE_A], claims: ['claim-share-alpha'], extraNotes: [NOTE_B], extraClaims: ['claim-share-beta'], evidence: [EVIDENCE_MD],
  }));
  assert.equal(exportResult.status, 200, JSON.stringify(exportResult.body));
  const kaPath = exportResult.body.path;
  assert.ok(fs.existsSync(kaPath) && kaPath.includes(`exports${path.sep}ka-share-`));
  const packageBytes = fs.readFileSync(kaPath);
  const checked = validateShareArchive(packageBytes);
  assert.deepEqual(checked.errors ?? [], []);

  // Readonly instance refuses export writes.
  const roExport = await json(ro, '/api/share/export', 'POST', JSON.stringify({ notes: [NOTE_A] }));
  assert.equal(roExport.status, 403);

  // Import preview on the receiver: plan then apply.
  const importPreview = await fetch(b + '/api/share/import/preview', { method: 'POST', body: packageBytes, headers: { 'content-type': 'application/octet-stream' } });
  const importBody = await importPreview.json();
  assert.equal(importPreview.status, 200, JSON.stringify(importBody));
  assert.equal(importBody.counts.add, checked.manifest.files.length);
  assert.ok(importBody.stageId);
  const apply = await json(b, '/api/share/import/apply', 'POST', JSON.stringify({ stageId: importBody.stageId }));
  assert.equal(apply.status, 200, JSON.stringify(apply.body));
  assert.equal(apply.body.written, importBody.counts.add);
  assert.ok(fs.existsSync(path.join(receiver, NOTE_A)));
  assert.ok(fs.readFileSync(path.join(receiver, 'index/claims.jsonl'), 'utf8').includes('claim-share-alpha'));

  // The staged entry is consumed; repeating apply with the same id fails cleanly.
  const again = await json(b, '/api/share/import/apply', 'POST', JSON.stringify({ stageId: importBody.stageId }));
  assert.equal(again.status, 404);

  // A broken package is rejected as a whole with reasons.
  const broken = await fetch(b + '/api/share/import/preview', { method: 'POST', body: Buffer.from('not a zip'), headers: { 'content-type': 'application/octet-stream' } });
  assert.equal(broken.status, 400);
  const brokenBody = await broken.json();
  assert.ok(brokenBody.error.includes('整包拒绝'));
});
