#!/usr/bin/env node
// Documentation checker: internal links, document IDs, and index coverage.
// Zero dependencies. Usage: node scripts/check-docs.mjs [--json]

import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const INDEX_NAME = 'README.zh-CN.md';
const INDEX_LABEL = `docs/superpowers/${INDEX_NAME}`;
const ID_PATTERN = /^(?:SPEC|RES|OPS|TPL|EX)-\d{3}$/;
const REQUIRED_KEYS = ['id', 'type', 'status'];

function toPosix(value) {
  return value.split(path.sep).join('/');
}

function isExternal(target) {
  if (!target) return true;
  if (target.startsWith('#')) return true;
  if (target.startsWith('/')) return true;
  if (target.startsWith('//')) return true;
  return /^[a-z][a-z0-9+.-]*:/i.test(target);
}

function stripFragmentAndQuery(target) {
  let clean = target;
  const hash = clean.indexOf('#');
  if (hash >= 0) clean = clean.slice(0, hash);
  const query = clean.indexOf('?');
  if (query >= 0) clean = clean.slice(0, query);
  try {
    clean = decodeURIComponent(clean);
  } catch {
    // Keep the raw target; the missing-file error is still useful.
  }
  return clean;
}

async function exists(target) {
  try {
    await stat(target);
    return true;
  } catch {
    return false;
  }
}

async function walk(dir) {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  const files = [];
  for (const entry of entries) {
    const absolute = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...(await walk(absolute)));
    else if (entry.isFile()) files.push(absolute);
  }
  return files;
}

function lineAt(text, index) {
  return text.slice(0, index).split('\n').length;
}

function blank(match) {
  return match.replace(/[^\n]/g, ' ');
}

// Links inside code spans or fenced blocks are examples, not navigation.
// Mask them with spaces so offsets and line numbers stay valid.
function maskCode(text) {
  let masked = text.replace(
    /^[ \t]*(`{3,}|~{3,})[^\n]*\n[\s\S]*?^[ \t]*\1[^\n]*$/gm,
    blank,
  );
  masked = masked.replace(/`{2,}[^`]*`{2,}/g, blank);
  masked = masked.replace(/`[^`\n]*`/g, blank);
  return masked;
}

function collectLinks(text) {
  const searchable = maskCode(text);
  const links = [];
  const markdown = /!?\[[^\]]*\]\(\s*([^)\s]+)(?:\s+["'][^"']*["'])?\s*\)/g;
  for (const match of searchable.matchAll(markdown)) {
    links.push({ target: match[1], line: lineAt(text, match.index) });
  }
  const html = /(?:href|src)\s*=\s*["']([^"']+)["']/gi;
  for (const match of searchable.matchAll(html)) {
    links.push({ target: match[1], line: lineAt(text, match.index) });
  }
  return links;
}

function parseFrontmatter(text) {
  const normalized = text.replace(/^﻿/, '').replace(/\r\n/g, '\n');
  if (!normalized.startsWith('---\n')) return null;
  const end = normalized.indexOf('\n---', 4);
  if (end < 0) return null;
  const data = {};
  for (const line of normalized.slice(4, end).split('\n')) {
    const match = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (!match) continue;
    let value = match[2].trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    data[match[1]] = value;
  }
  return data;
}

function parseHtmlMeta(text) {
  const meta = {};
  for (const match of text.matchAll(/<meta\s+([^>]+)>/gi)) {
    const attrs = match[1];
    const name = attrs.match(/name\s*=\s*["']([^"']+)["']/i);
    const content = attrs.match(/content\s*=\s*["']([^"']*)["']/i);
    if (name && content) meta[name[1]] = content[1];
  }
  return meta;
}

function parseIndexRows(text) {
  const rows = [];
  for (const line of text.replace(/\r\n/g, '\n').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('|')) continue;
    const cells = trimmed
      .replace(/^\|/, '')
      .replace(/\|$/, '')
      .split('|')
      .map((cell) => cell.trim());
    if (!ID_PATTERN.test(cells[0])) continue;
    const links = [];
    for (const cell of cells) {
      for (const match of cell.matchAll(/\[[^\]]*\]\(([^)\s]+)\)/g)) {
        links.push(match[1]);
      }
    }
    rows.push({
      id: cells[0],
      rawPath: links[0] ?? null,
      type: cells[2] ?? '',
      status: cells[3] ?? '',
      links,
    });
  }
  return rows;
}

async function readIndexRows(registryPath) {
  try {
    return parseIndexRows(await readFile(registryPath, 'utf8'));
  } catch {
    return [];
  }
}

function resolveIndexTarget(registryPath, rawTarget) {
  return path.resolve(path.dirname(registryPath), stripFragmentAndQuery(rawTarget));
}

export async function docsIndex(root) {
  const registryPath = path.join(root, 'docs', 'superpowers', INDEX_NAME);
  const rows = await readIndexRows(registryPath);
  return rows.map((row) => ({
    id: row.id,
    path: row.rawPath ? toPosix(path.relative(root, resolveIndexTarget(registryPath, row.rawPath))) : null,
    type: row.type,
    status: row.status,
    links: row.links.map((link) =>
      isExternal(link) ? link : toPosix(path.relative(root, resolveIndexTarget(registryPath, link))),
    ),
  }));
}

export async function checkDocs(root) {
  const errors = [];
  let checkedLinks = 0;
  const rel = (absolute) => toPosix(path.relative(root, absolute));

  const docsRoot = path.join(root, 'docs');
  const superpowersRoot = path.join(docsRoot, 'superpowers');
  const registryPath = path.join(superpowersRoot, INDEX_NAME);

  if (!(await exists(registryPath))) {
    errors.push({ file: rel(registryPath), message: 'missing index file' });
  }
  const indexRows = await readIndexRows(registryPath);
  const indexPaths = new Set();

  for (const row of indexRows) {
    if (!row.rawPath) {
      errors.push({ file: rel(registryPath), message: `index entry ${row.id} has no document link` });
      continue;
    }
    const target = resolveIndexTarget(registryPath, row.rawPath);
    indexPaths.add(target);
    if (!(await exists(target))) {
      errors.push({
        file: rel(registryPath),
        message: `index path does not exist: ${row.rawPath}`,
      });
    }
  }

  // 1. Every relative Markdown/HTML link under docs/ must resolve.
  const linkFiles = (await walk(docsRoot)).filter((file) => /\.(md|html)$/i.test(file));
  for (const file of linkFiles) {
    const text = await readFile(file, 'utf8');
    for (const link of collectLinks(text)) {
      if (isExternal(link.target)) continue;
      const clean = stripFragmentAndQuery(link.target);
      if (!clean) continue;
      checkedLinks += 1;
      const target = path.resolve(path.dirname(file), clean);
      if (!(await exists(target))) {
        errors.push({ file: rel(file), line: link.line, message: `broken link: ${link.target}` });
      }
    }
  }

  // 2. Documents under specs/ and research/ carry a unique ID; those under
  // specs/ and research/ must also be listed in the index (JSON included).
  const documents = [];
  for (const folder of ['specs', 'research']) {
    const dir = path.join(superpowersRoot, folder);
    for (const file of await walk(dir)) {
      if (/\.(md|html|json)$/i.test(file)) documents.push(file);
    }
  }

  const idOwners = new Map();
  for (const file of documents) {
    const relative = rel(file);
    if (file.toLowerCase().endsWith('.json')) {
      // Examples cannot carry frontmatter; the index table is their registry.
      if (!indexPaths.has(file)) {
        errors.push({ file: relative, message: `not listed in ${INDEX_LABEL}` });
      }
      continue;
    }

    let id;
    if (file.toLowerCase().endsWith('.html')) {
      const meta = parseHtmlMeta(await readFile(file, 'utf8'));
      if (!meta['doc-id']) {
        errors.push({ file: relative, message: 'missing <meta name="doc-id">' });
        continue;
      }
      id = meta['doc-id'];
    } else {
      const frontmatter = parseFrontmatter(await readFile(file, 'utf8'));
      if (!frontmatter) {
        errors.push({ file: relative, message: 'missing frontmatter (id, type, status)' });
        continue;
      }
      const missing = REQUIRED_KEYS.filter((key) => !frontmatter[key]);
      if (missing.length > 0) {
        errors.push({ file: relative, message: `frontmatter missing: ${missing.join(', ')}` });
        continue;
      }
      id = frontmatter.id;
    }

    if (!ID_PATTERN.test(id)) {
      errors.push({ file: relative, message: `invalid document id: ${id}` });
    } else if (idOwners.has(id)) {
      errors.push({ file: relative, message: `duplicate id ${id} (also in ${idOwners.get(id)})` });
    } else {
      idOwners.set(id, relative);
    }

    if (!indexPaths.has(file)) {
      errors.push({ file: relative, message: `not listed in ${INDEX_LABEL}` });
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    checkedLinks,
    documents: documents.length,
  };
}

async function main() {
  const json = process.argv.includes('--json');
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const result = await checkDocs(root);

  if (json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else if (result.ok) {
    console.log(
      `docs check ok: ${result.documents} documents, ${result.checkedLinks} internal links, 0 errors`,
    );
  } else {
    const byFile = new Map();
    for (const error of result.errors) {
      if (!byFile.has(error.file)) byFile.set(error.file, []);
      byFile.get(error.file).push(error);
    }
    for (const [file, fileErrors] of byFile) {
      console.log(file);
      for (const error of fileErrors) {
        console.log(`  ${error.line ? `line ${error.line}: ` : ''}${error.message}`);
      }
    }
    console.error(`\ndocs check failed: ${result.errors.length} error(s)`);
  }

  process.exitCode = result.ok ? 0 : 2;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 2;
  });
}
