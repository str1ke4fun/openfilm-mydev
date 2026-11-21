import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { checkDocs, docsIndex } from './check-docs.mjs';

const INDEX = `# Docs index

| ID | Doc | Type | Status | Links |
| --- | --- | --- | --- | --- |
| SPEC-001 | [A](specs/2026-11-20-a-design.zh-CN.md) | spec | draft | R-001 |
`;

const SPEC = `---
id: SPEC-001
type: spec
status: draft
date: 2026-11-20
related: [R-001]
---

# A

[Project conventions](../../../CLAUDE.md)

[external](https://example.com/nope)

[anchor](#a)
`;

async function fixture(files) {
  const root = await mkdtemp(path.join(tmpdir(), 'check-docs-'));
  for (const [rel, content] of Object.entries(files)) {
    const absolute = path.join(root, rel);
    await mkdir(path.dirname(absolute), { recursive: true });
    await writeFile(absolute, content);
  }
  return root;
}

function errorText(result) {
  return result.errors.map((e) => `${e.file}: ${e.message}`).join('\n');
}

test('good fixture passes and counts internal links', async (t) => {
  const root = await fixture({
    'CLAUDE.md': '# claude\n',
    'docs/superpowers/README.zh-CN.md': INDEX,
    'docs/superpowers/specs/2026-11-20-a-design.zh-CN.md': SPEC,
  });
  t.after(() => rm(root, { recursive: true, force: true }));

  const result = await checkDocs(root);
  assert.equal(result.ok, true, errorText(result));
  assert.equal(result.errors.length, 0);
  assert.equal(result.checkedLinks, 2); // index row link + CLAUDE.md link
});

test('docsIndex returns the registry rows', async (t) => {
  const root = await fixture({
    'CLAUDE.md': '# claude\n',
    'docs/superpowers/README.zh-CN.md': INDEX,
    'docs/superpowers/specs/2026-11-20-a-design.zh-CN.md': SPEC,
  });
  t.after(() => rm(root, { recursive: true, force: true }));

  const index = await docsIndex(root);
  assert.deepEqual(index, [
    {
      id: 'SPEC-001',
      path: 'docs/superpowers/specs/2026-11-20-a-design.zh-CN.md',
      type: 'spec',
      status: 'draft',
      links: ['docs/superpowers/specs/2026-11-20-a-design.zh-CN.md'],
    },
  ]);
});

test('broken relative link fails', async (t) => {
  const root = await fixture({
    'CLAUDE.md': '# claude\n',
    'docs/superpowers/README.zh-CN.md': INDEX,
    'docs/superpowers/specs/2026-11-20-a-design.zh-CN.md': SPEC.replace(
      '[external](https://example.com/nope)',
      '[bad](missing-file.md)',
    ),
  });
  t.after(() => rm(root, { recursive: true, force: true }));

  const result = await checkDocs(root);
  assert.equal(result.ok, false);
  assert.match(errorText(result), /missing-file\.md/);
});

test('duplicate document IDs fail', async (t) => {
  const root = await fixture({
    'CLAUDE.md': '# claude\n',
    'docs/superpowers/README.zh-CN.md': `${INDEX}| SPEC-001 | [B](specs/2026-11-20-b-design.zh-CN.md) | spec | draft | R-001 |\n`,
    'docs/superpowers/specs/2026-11-20-a-design.zh-CN.md': SPEC,
    'docs/superpowers/specs/2026-11-20-b-design.zh-CN.md': SPEC,
  });
  t.after(() => rm(root, { recursive: true, force: true }));

  const result = await checkDocs(root);
  assert.equal(result.ok, false);
  assert.match(errorText(result), /duplicate id SPEC-001/i);
});

test('missing index entry fails', async (t) => {
  const root = await fixture({
    'CLAUDE.md': '# claude\n',
    'docs/superpowers/README.zh-CN.md': '# empty index\n',
    'docs/superpowers/specs/2026-11-20-a-design.zh-CN.md': SPEC,
  });
  t.after(() => rm(root, { recursive: true, force: true }));

  const result = await checkDocs(root);
  assert.equal(result.ok, false);
  assert.match(errorText(result), /not listed in docs\/superpowers\/README\.zh-CN\.md/i);
});

test('missing frontmatter fails', async (t) => {
  const root = await fixture({
    'CLAUDE.md': '# claude\n',
    'docs/superpowers/README.zh-CN.md': INDEX,
    'docs/superpowers/specs/2026-11-20-a-design.zh-CN.md': '# A\n\nno metadata\n',
  });
  t.after(() => rm(root, { recursive: true, force: true }));

  const result = await checkDocs(root);
  assert.equal(result.ok, false);
  assert.match(errorText(result), /frontmatter/i);
});

test('index path that does not exist fails', async (t) => {
  const root = await fixture({
    'docs/superpowers/README.zh-CN.md': INDEX,
  });
  t.after(() => rm(root, { recursive: true, force: true }));

  const result = await checkDocs(root);
  assert.equal(result.ok, false);
  assert.match(errorText(result), /does not exist/i);
});

test('link-like text inside code spans and fences is ignored', async (t) => {
  const root = await fixture({
    'CLAUDE.md': '# claude\n',
    'docs/superpowers/README.zh-CN.md': INDEX,
    'docs/superpowers/specs/2026-11-20-a-design.zh-CN.md': `${SPEC}
Text example: \`[SPEC-xxx](...)\`.

\`\`\`md
[broken](also-missing.md)
\`\`\`
`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));

  const result = await checkDocs(root);
  assert.equal(result.ok, true, errorText(result));
  assert.equal(result.checkedLinks, 2);
});
