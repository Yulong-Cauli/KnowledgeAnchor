#!/usr/bin/env node
// KnowledgeAnchor CLI. Parsing / validation / indexing live in lib/ka-lib.mjs;
// this file is the command-line entry (validate | index | review | viz).
// The knowledge base defaults to the data/ directory next to app/ and can be
// pointed at another library with --data <dir> or the KA_DATA environment
// variable (the same override the web UI and MCP accept).
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import {
  APP_ROOT,
  DATA_ROOT,
  buildIndex,
  loadClaims,
  splitBody,
  todayString,
  validateClaims,
} from './lib/ka-lib.mjs';

const VIEW_TEMPLATE = path.join(APP_ROOT, 'resources', 'view-template.html');
const VIEW_PLACEHOLDER = '__KA_DATA__';

function parseDataRoot(argv) {
  let root = DATA_ROOT;
  for (let i = 2; i < argv.length; i += 1) {
    if (argv[i] === '--data') {
      if (argv[i + 1] === undefined) {
        console.error('ERROR: --data needs a directory');
        process.exit(2);
      }
      root = path.resolve(argv[i + 1]);
      argv.splice(i, 2);
      break;
    }
  }
  if (!fs.existsSync(path.join(root, 'claims'))) {
    console.error(`ERROR: claims/ not found under data root: ${root}`);
    process.exit(1);
  }
  return root;
}

function buildViz(claims, root) {
  if (!fs.existsSync(VIEW_TEMPLATE)) {
    console.error(`ERROR: view template not found: ${path.relative(APP_ROOT, VIEW_TEMPLATE)}`);
    process.exit(1);
  }
  const template = fs.readFileSync(VIEW_TEMPLATE, 'utf8');
  if (!template.includes(VIEW_PLACEHOLDER)) {
    console.error(`ERROR: ${path.basename(VIEW_TEMPLATE)} is missing the ${VIEW_PLACEHOLDER} placeholder`);
    process.exit(1);
  }
  fs.mkdirSync(path.join(root, 'index'), { recursive: true });
  const rows = claims
    .map(({ file, rel, data }) => ({
      id: data.id,
      title: data.title,
      status: data.status,
      stance: data.stance,
      scope: data.scope,
      tags: data.tags ?? [],
      note: data.note ?? null,
      paper: data.paper ?? null,
      review_due: data.status === 'verified' ? null : data.review_due ?? null,
      related: data.related ?? [],
      evidence: data.evidence ?? [],
      falsifiers: data.falsifiers ?? [],
      signoff: data.signoff ?? null,
      body: splitBody(fs.readFileSync(file, 'utf8')),
      path: rel,
    }))
    .sort((a, b) => a.id.localeCompare(b.id));
  const payload = JSON.stringify({ generated_at: todayString(), claims: rows }).replaceAll('<', '\\u003c');
  const output = path.join(root, 'index', 'view.html');
  fs.writeFileSync(output, template.replace(VIEW_PLACEHOLDER, () => payload), 'utf8');
  console.log(`wrote ${rows.length} claim(s) to ${path.relative(root, output)}`);
}

function review(claims) {
  const rows = claims
    .map(({ data, rel }) => ({ ...data, path: rel }))
    .filter((row) => row.status === 'asserted' || row.status === 'stale')
    .sort((a, b) => {
      const dueA = a.review_due ?? '9999-99-99';
      const dueB = b.review_due ?? '9999-99-99';
      return dueA.localeCompare(dueB) || a.id.localeCompare(b.id);
    });
  if (rows.length === 0) {
    console.log('review queue is empty');
    return;
  }
  for (const row of rows) {
    console.log(
      `${row.status.padEnd(8)} ${row.id}  stance=${row.stance}  due=${row.review_due ?? '-'}  ${row.title}`
    );
  }
  console.log(`\n${rows.length} claim(s) need attention`);
}

function printUsage() {
  console.log('Usage: node tools/ka.mjs <validate|index|review|viz> [--data <knowledge-dir>]');
}

// --data is consumed before dispatch so the data root is fixed for every
// command; help stays reachable without a valid data root.
const helpOnly = process.argv.length === 3 && (process.argv[2] === 'help' || process.argv[2] === '--help');
const DATA = helpOnly ? DATA_ROOT : parseDataRoot(process.argv);
const command = process.argv[2] ?? 'help';
const { claims, errors: loadErrors } = loadClaims(DATA);
const errors = [...loadErrors, ...(loadErrors.length ? [] : validateClaims(claims, DATA))];

if (command === 'help' || command === '--help') {
  printUsage();
  process.exit(0);
}

if (errors.length) {
  for (const error of errors) console.error(`ERROR: ${error}`);
  process.exit(1);
}

if (command === 'validate') {
  console.log(`OK: ${claims.length} claim(s) validated`);
} else if (command === 'index') {
  buildIndex(claims, DATA);
} else if (command === 'review') {
  review(claims);
} else if (command === 'viz') {
  buildViz(claims, DATA);
} else {
  printUsage();
  process.exit(2);
}
