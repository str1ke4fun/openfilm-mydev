// `.film/enrich-plans.json` is a ledger, not a cache: a corrupt file reads as empty and says so, a write keeps what
// another writer knew, and the budget counts today only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkBudget, emptyEnrich, enrichFile, noteRun, openEnrich } from './enrich-store.mjs';

async function folder(t) {
  const root = await mkdtemp(join(tmpdir(), 'of-enrich-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, '.film'), { recursive: true });
  return root;
}

const planned = {
  plan: { planId: 'ep_1', field: 'text', tool: { id: 'ocr', version: 1 }, binding: { sourceSha: 'a'.repeat(64), revision: 2 } },
  source: { sha256: 'a'.repeat(64), id: 'assets/a.mp4', duration: 12 },
  status: 'planned',
  consent: 'confirm',
  createdAt: '2026-11-27T00:00:00.000Z',
};

test('a missing ledger opens empty, and the first write makes it', async (t) => {
  const root = await folder(t);
  const book = await openEnrich(root);
  assert.equal(book.corrupt, false);
  assert.deepEqual(book.raw.plans, {});
  assert.deepEqual(book.raw.audit, []);
  assert.equal(await openEnrich(root).then((again) => again.flush()), enrichFile(root), 'nothing to write, nothing written');

  book.set('ep_1', planned);
  book.audit({ action: 'plan', planId: 'ep_1' });
  await book.flush();

  const saved = JSON.parse(await readFile(enrichFile(root), 'utf8'));
  assert.equal(saved.schema, 'enrich-plans/0');
  assert.equal(saved.version, 1);
  assert.equal(saved.plans.ep_1.status, 'planned');
  assert.equal(saved.audit[0].action, 'plan');
  assert.ok(saved.audit[0].at);
});

test('a later write keeps the fields it does not know', async (t) => {
  const root = await folder(t);
  await writeFile(enrichFile(root), JSON.stringify({
    ...emptyEnrich(),
    extra: { from: 'a newer build' },
    plans: { ep_1: { ...planned, note: 'kept' } },
  }));
  const book = await openEnrich(root);
  book.set('ep_1', { ...planned, status: 'ran' });
  await book.flush();

  const saved = JSON.parse(await readFile(enrichFile(root), 'utf8'));
  assert.deepEqual(saved.extra, { from: 'a newer build' });
  assert.equal(saved.plans.ep_1.status, 'ran');
  assert.equal(saved.plans.ep_1.note, 'kept');
  assert.equal(saved.plans.ep_1.consent, 'confirm');
});

test('a corrupt ledger reads as empty and is reported', async (t) => {
  const root = await folder(t);
  await writeFile(enrichFile(root), '{ not json');
  const book = await openEnrich(root);
  assert.equal(book.corrupt, true);
  assert.deepEqual(book.raw.plans, {});
  book.set('ep_1', planned);
  await book.flush();
  assert.equal(JSON.parse(await readFile(enrichFile(root), 'utf8')).plans.ep_1.status, 'planned', 'the next write repairs the file');
});

test('the budget counts today, and a new day starts at zero', () => {
  const day = Date.UTC(2026, 10, 27, 12);
  assert.deepEqual(checkBudget(emptyEnrich({ now: day }), { now: day, limit: 2 }), { ok: true, used: 0, limit: 2, day: '2026-11-27' });
  const book = emptyEnrich({ now: day });
  noteRun(book, { now: day });
  noteRun(book, { now: day });
  assert.deepEqual(checkBudget(book, { now: day, limit: 2 }), { ok: false, reason: 'budget-exceeded', used: 2, limit: 2, day: '2026-11-27' });
  assert.equal(checkBudget(book, { now: day + 24 * 60 * 60 * 1000, limit: 2 }).ok, true, 'yesterday spent nothing today');
  noteRun(book, { now: day + 24 * 60 * 60 * 1000 });
  assert.deepEqual(book.budget, { day: '2026-11-28', runs: 1 });
});
