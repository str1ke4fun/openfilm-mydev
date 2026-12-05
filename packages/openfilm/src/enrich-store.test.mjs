// `enrich-plans/0` budget: runs and money are both counted per project/day. A
// limit refuses the run; it never silently downgrades or truncates it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { checkBudget, dayOf, emptyEnrich, noteRun } from './enrich-store.mjs';

const now = Date.parse('2026-12-05T10:00:00Z');
const money = (amount, currency = 'USD') => ({ amount, currency, source: 'vendor' });

test('the run budget counts today and refuses at the limit', () => {
  const book = emptyEnrich({ now });
  assert.deepEqual(checkBudget(book, { now, limit: 2 }), { ok: true, used: 0, limit: 2, day: dayOf(now) });
  noteRun(book, { now });
  noteRun(book, { now });
  assert.deepEqual(checkBudget(book, { now, limit: 2 }), {
    ok: false, reason: 'runs', used: 2, limit: 2, day: dayOf(now),
  });
  const tomorrow = now + 24 * 60 * 60 * 1000;
  assert.equal(checkBudget(book, { now: tomorrow, limit: 2 }).ok, true, 'a new day starts from zero');
});

test('a money budget refuses the planned amount before it is spent', () => {
  const book = emptyEnrich({ now });
  book.limits = { money: { USD: 0.02 } };
  noteRun(book, { now, money: money(0.015) });
  const planned = checkBudget(book, { now, money: money(0.010417) });
  assert.equal(planned.ok, false);
  assert.equal(planned.reason, 'money');
  assert.equal(planned.currency, 'USD');
  assert.equal(planned.spent, 0.015);
  assert.equal(planned.planned, 0.010417);
  assert.equal(planned.limit, 0.02);
});

test('money is summed per currency and reset with the day', () => {
  const book = emptyEnrich({ now });
  noteRun(book, { now, money: money(0.01) });
  noteRun(book, { now, money: money(0.02) });
  assert.deepEqual(book.budget.money, { USD: 0.03 });
  assert.equal(book.budget.runs, 2);
  const tomorrow = now + 24 * 60 * 60 * 1000;
  noteRun(book, { now: tomorrow, money: money(0.05, 'EUR') });
  assert.deepEqual(book.budget, { day: dayOf(tomorrow), runs: 1, money: { EUR: 0.05 } });
});

test('an unknown price does not block on money, but runs still count', () => {
  const book = emptyEnrich({ now });
  book.limits = { money: { USD: 0 } };
  assert.equal(checkBudget(book, { now, money: null }).ok, true, 'unknown is not zero and not spent');
  assert.deepEqual(book.budget.money, {}, 'planning never charges');
});
