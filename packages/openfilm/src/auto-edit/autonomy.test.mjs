import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DEFAULT_BUDGET, autonomySettingsHash, budgetTotals, effectiveAutonomy, effectiveDecision, emptyLedger,
  inferDecidedBy, readAutonomy, releaseBudget, reserveBudget, settleBudget, utcDayOf, verifyBudget, writeAutonomy,
} from './autonomy.mjs';

async function tempRoot() {
  const root = await mkdtemp(join(tmpdir(), 'openfilm-autonomy-'));
  await mkdir(join(root, '.film'), { recursive: true });
  return root;
}

const settingsPath = (root) => join(root, '.film', 'settings.json');

test('readAutonomy defaults to copilot without a settings file', async () => {
  const root = await tempRoot();
  try {
    const a = await readAutonomy(root);
    assert.equal(a.mode, 'copilot');
    assert.equal(a.setAt, null);
    assert.equal(a.configured, false);
    assert.deepEqual(a.budget, DEFAULT_BUDGET);
    assert.deepEqual(DEFAULT_BUDGET, { maxUsd: null, maxMin: null, maxReviewRounds: null, maxDestructiveOps: 0 });
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('writeAutonomy preserves every other settings key and round-trips', async () => {
  const root = await tempRoot();
  try {
    await writeFile(settingsPath(root), JSON.stringify({
      theme: 'dark',
      nested: { keep: [1, 2, 3] },
      autonomy: { legacy: 'keep-me' },
    }));
    const written = await writeAutonomy(root, {
      mode: 'autopilot',
      budget: { maxUsd: 2.5, maxMin: 30, maxReviewRounds: 3, maxDestructiveOps: 1 },
      setAt: '2026-12-17T00:00:00.000Z',
    });
    assert.equal(written.mode, 'autopilot');
    assert.equal(written.setAt, '2026-12-17T00:00:00.000Z');
    const raw = JSON.parse(await readFile(settingsPath(root), 'utf8'));
    assert.equal(raw.theme, 'dark');
    assert.deepEqual(raw.nested, { keep: [1, 2, 3] });
    assert.equal(raw.autonomy.mode, 'autopilot');
    assert.equal(raw.autonomy.legacy, 'keep-me');
    assert.deepEqual(raw.autonomy.budget, { maxUsd: 2.5, maxMin: 30, maxReviewRounds: 3, maxDestructiveOps: 1 });
    const read = await readAutonomy(root);
    assert.equal(read.mode, 'autopilot');
    assert.equal(read.configured, true);
    assert.deepEqual(read.budget, raw.autonomy.budget);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('writeAutonomy sets an ISO setAt when none is given and keeps the old budget on partial writes', async () => {
  const root = await tempRoot();
  try {
    await writeAutonomy(root, { budget: { maxUsd: 4 } });
    const second = await writeAutonomy(root, { mode: 'autopilot' });
    assert.equal(second.budget.maxUsd, 4);
    assert.equal(second.budget.maxDestructiveOps, 0);
    assert.match(second.setAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('writeAutonomy rejects bad modes, bad budgets and unknown budget keys with exit 2', async () => {
  const root = await tempRoot();
  try {
    for (const patch of [
      { mode: 'auto' },
      { budget: { maxUsd: -1 } },
      { budget: { maxUsd: 'many' } },
      { budget: { maxReviewRounds: 1.5 } },
      { budget: { unknown: 1 } },
      { budget: 'lots' },
      { setAt: 5 },
    ]) {
      await assert.rejects(() => writeAutonomy(root, patch), (err) => {
        assert.equal(err.code, 'invalid-autonomy');
        assert.equal(err.exitCode, 2);
        return true;
      });
    }
    // nothing was written by the rejected calls
    await assert.rejects(() => readFile(settingsPath(root), 'utf8'), { code: 'ENOENT' });
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('readAutonomy tolerates corrupt settings and invalid stored mode', async () => {
  const root = await tempRoot();
  try {
    await writeFile(settingsPath(root), '{ not json');
    assert.equal((await readAutonomy(root)).mode, 'copilot');
    await writeFile(settingsPath(root), JSON.stringify({ autonomy: { mode: 'yolo', budget: { maxUsd: -4, maxMin: 10 } } }));
    const a = await readAutonomy(root);
    assert.equal(a.mode, 'copilot');
    assert.equal(a.configured, true);
    assert.equal(a.budget.maxUsd, null);
    assert.equal(a.budget.maxMin, 10);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('effectiveAutonomy: OPENFILM_AUTONOMY only downgrades', async () => {
  const root = await tempRoot();
  try {
    await writeAutonomy(root, { mode: 'autopilot', budget: { maxUsd: 1 }, setAt: '2026-12-17T00:00:00.000Z' });
    const downgraded = await effectiveAutonomy(root, { env: { OPENFILM_AUTONOMY: 'copilot' } });
    assert.equal(downgraded.mode, 'copilot');
    assert.equal(downgraded.stored, 'autopilot');
    assert.equal(downgraded.source, 'env');
    assert.equal(downgraded.budget.maxUsd, 1);
    assert.equal(downgraded.warnings[0].code, 'autonomy-downgraded');

    const agreed = await effectiveAutonomy(root, { env: { OPENFILM_AUTONOMY: 'autopilot' } });
    assert.equal(agreed.mode, 'autopilot');
    assert.equal(agreed.source, 'env');

    const bogus = await effectiveAutonomy(root, { env: { OPENFILM_AUTONOMY: 'turbo' } });
    assert.equal(bogus.mode, 'autopilot');
    assert.equal(bogus.source, 'settings');
    assert.equal(bogus.warnings[0].code, 'autonomy-env-ignored');

    await writeAutonomy(root, { mode: 'copilot' });
    const refused = await effectiveAutonomy(root, { env: { OPENFILM_AUTONOMY: 'autopilot' } });
    assert.equal(refused.mode, 'copilot');
    assert.equal(refused.stored, 'copilot');
    assert.equal(refused.source, 'settings');
    assert.equal(refused.warnings[0].code, 'autonomy-upgrade-refused');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('inferDecidedBy follows the SPEC-026 table', () => {
  assert.deepEqual(inferDecidedBy({ env: {}, tty: true }), { via: 'host', decidedBy: 'person' });
  assert.deepEqual(inferDecidedBy({ env: {}, tty: false }), { via: 'agent', decidedBy: 'cli' });
  assert.deepEqual(inferDecidedBy({ env: { OPENFILM_AGENT: '1' }, tty: true }), { via: 'agent', decidedBy: 'agent:1' });
  assert.deepEqual(
    inferDecidedBy({ env: { OPENFILM_AGENT: '1', OPENFILM_AGENT_NAME: 'codex' }, tty: true }),
    { via: 'agent', decidedBy: 'agent:codex' },
  );
  assert.deepEqual(inferDecidedBy({ env: {}, stdinTTY: true, stdoutTTY: false }), { via: 'agent', decidedBy: 'cli' });
  assert.deepEqual(inferDecidedBy({ env: {}, stdinTTY: true, stdoutTTY: true }), { via: 'host', decidedBy: 'person' });
});

test('effectiveDecision: no trusted host is unmanaged and cannot self-claim person', async () => {
  const decided = await effectiveDecision({ action: 'commit', via: 'host', decidedBy: 'person' }, { env: {}, tty: false });
  assert.equal(decided.marker, 'unmanaged');
  assert.equal(decided.managed, false);
  assert.equal(decided.hostAuthorized, false);
  assert.equal(decided.via, 'agent');
  assert.equal(decided.decidedBy, 'cli');
  assert.equal(decided.counts, false);

  // a real terminal person still counts as a person decision, but the marker stays unmanaged
  const terminal = await effectiveDecision({ action: 'plan' }, { env: {}, tty: true });
  assert.equal(terminal.via, 'host');
  assert.equal(terminal.decidedBy, 'person');
  assert.equal(terminal.counts, true);
  assert.equal(terminal.marker, 'unmanaged');
  assert.equal(terminal.managed, false);
});

test('effectiveDecision: host authorization is the only trusted source', async () => {
  const seen = [];
  const hostAuthorize = async (req) => { seen.push(req); return { authorized: true, actor: 'person', via: 'host', mode: 'copilot', policyRev: 'p-7', budget: { maxUsd: 1 } }; };
  const decided = await effectiveDecision(
    { action: 'commit', via: 'host', decidedBy: 'person', policy: { policyRev: 'p-7' } },
    { env: { OPENFILM_AUTONOMY: 'autopilot' }, tty: false, hostAuthorize, autonomy: { mode: 'autopilot', budget: { maxUsd: 2 } } },
  );
  assert.equal(seen.length, 1);
  assert.equal(seen[0].action, 'commit');
  assert.equal(decided.hostAuthorized, true);
  assert.equal(decided.managed, true);
  assert.equal(decided.marker, null);
  assert.equal(decided.via, 'host');
  assert.equal(decided.decidedBy, 'person');
  assert.equal(decided.counts, true);
  assert.equal(decided.policyRev, 'p-7');
  assert.equal(decided.mode, 'copilot'); // env downgrade still wins over the host's reported autopilot
  assert.deepEqual(decided.budget, { maxUsd: 1 });

  const denied = await effectiveDecision({ action: 'commit', via: 'host', decidedBy: 'person' }, { hostAuthorize: async () => ({ authorized: false, reason: 'scope' }) });
  assert.equal(denied.hostAuthorized, false);
  assert.equal(denied.counts, false);
  assert.equal(denied.reason, 'scope');
  assert.equal(denied.managed, true);
});

test('effectiveDecision: autopilot agent decisions need matching policy, settings hash and host authorization', async () => {
  const settings = { mode: 'autopilot', budget: { maxUsd: 1 }, setAt: '2026-12-17T00:00:00.000Z' };
  const settingsHash = autonomySettingsHash(settings);
  const allow = async (req) => ({ authorized: true, actor: 'agent:worker', via: 'agent', mode: req.mode });

  const good = await effectiveDecision(
    { action: 'apply', via: 'agent', decidedBy: 'agent:worker', policy: { mode: 'autopilot', settingsHash } },
    { env: {}, tty: false, hostAuthorize: allow, autonomy: settings },
  );
  assert.equal(good.counts, true);
  assert.equal(good.reason, 'autopilot-agent-authorized');
  assert.equal(good.decidedBy, 'agent:worker');
  assert.equal(good.mode, 'autopilot');

  const staleHash = await effectiveDecision(
    { action: 'apply', via: 'agent', decidedBy: 'agent:worker', policy: { mode: 'autopilot', settingsHash: 'other' } },
    { env: {}, tty: false, hostAuthorize: allow, autonomy: settings },
  );
  assert.equal(staleHash.counts, false);
  assert.equal(staleHash.reason, 'agent-policy-settings-changed');

  const noPolicy = await effectiveDecision(
    { action: 'apply', via: 'agent', decidedBy: 'agent:worker' },
    { env: {}, tty: false, hostAuthorize: allow, autonomy: settings },
  );
  assert.equal(noPolicy.counts, false);
  assert.equal(noPolicy.reason, 'agent-policy-missing');

  const copilot = await effectiveDecision(
    { action: 'apply', via: 'agent', decidedBy: 'agent:worker', policy: { mode: 'autopilot', settingsHash } },
    { env: {}, tty: false, hostAuthorize: allow, autonomy: { ...settings, mode: 'copilot' } },
  );
  assert.equal(copilot.counts, false);
  assert.equal(copilot.reason, 'copilot-agent-not-allowed');

  const noHost = await effectiveDecision(
    { action: 'apply', via: 'agent', decidedBy: 'agent:worker', policy: { mode: 'autopilot', settingsHash } },
    { env: {}, tty: false, autonomy: settings },
  );
  assert.equal(noHost.counts, false);
  assert.equal(noHost.marker, 'unmanaged');
  assert.equal(noHost.reason, 'agent-requires-host-authorization');

  const cli = await effectiveDecision({ action: 'apply' }, { env: {}, tty: false, hostAuthorize: allow, autonomy: settings });
  assert.equal(cli.decidedBy, 'cli');
  assert.equal(cli.counts, false);
  assert.equal(cli.reason, 'cli-never-counts');
});

test('effectiveDecision: managed follows the host durability capability and denial downgrades the mode', async () => {
  const settings = { mode: 'autopilot', budget: { maxUsd: 1 }, setAt: '2026-12-17T00:00:00.000Z' };
  const deny = async () => ({
    authorized: false,
    reason: 'delegation-settings-changed',
    mode: 'copilot',
    managed: false,
    durability: { durability: 'best-effort' },
    policyRev: 'policy-x',
    budget: { maxUsd: 1, trusted: false },
  });
  const downgraded = await effectiveDecision(
    { action: 'apply', via: 'agent', decidedBy: 'agent:worker', policy: { mode: 'autopilot', policyRev: 'policy-old' } },
    { env: {}, tty: false, hostAuthorize: deny, autonomy: settings },
  );
  assert.equal(downgraded.managed, false);
  assert.equal(downgraded.marker, null, 'a host exists; only the absence of host authorization is unmanaged');
  assert.equal(downgraded.hostAuthorized, false);
  assert.equal(downgraded.counts, false);
  assert.equal(downgraded.reason, 'delegation-settings-changed');
  assert.equal(downgraded.mode, 'copilot', 'a host denial can downgrade a stale autopilot claim');
  assert.equal(downgraded.authorizationRef, null);
  assert.equal(downgraded.delegation, null);
  assert.deepEqual(downgraded.budget, { maxUsd: 1, trusted: false });

  // Explicit `managed` wins over durability; durability alone maps synced -> managed, best-effort -> unmanaged.
  const explicit = await effectiveDecision(
    { action: 'commit' },
    { env: {}, tty: false, hostAuthorize: async () => ({ authorized: true, actor: 'person', via: 'host', managed: false, durability: { durability: 'synced' } }) },
  );
  assert.equal(explicit.managed, false);
  const bestEffort = await effectiveDecision(
    { action: 'commit' },
    { env: {}, tty: false, hostAuthorize: async () => ({ authorized: false, reason: 'host-denied', durability: 'best-effort' }) },
  );
  assert.equal(bestEffort.managed, false);
  const synced = await effectiveDecision(
    { action: 'commit' },
    { env: {}, tty: false, hostAuthorize: async () => ({ authorized: false, reason: 'host-denied', durability: 'synced' }) },
  );
  assert.equal(synced.managed, true);
});

test('effectiveDecision: a valid delegation carries its authorization reference, delegation metadata and trusted budget', async () => {
  const settings = { mode: 'autopilot', budget: { maxUsd: 1 }, setAt: '2026-12-17T00:00:00.000Z' };
  const settingsHash = autonomySettingsHash(settings);
  const delegation = { projectId: 'p1', revision: 2, policyRev: 'policy-abc' };
  const hostAuthorize = async () => ({
    authorized: true,
    actor: 'agent:studio',
    via: 'agent',
    mode: 'autopilot',
    policyRev: 'policy-abc',
    managed: true,
    durability: { durability: 'synced' },
    budget: { ...settings.budget, trusted: true },
    authorizationRef: 'delegation:p1:r2',
    delegation,
  });
  const decided = await effectiveDecision(
    { action: 'commit', via: 'agent', decidedBy: 'agent:studio', policy: { mode: 'autopilot', settingsHash, policyRev: 'policy-abc' } },
    { env: {}, tty: false, hostAuthorize, autonomy: settings },
  );
  assert.equal(decided.counts, true);
  assert.equal(decided.reason, 'autopilot-agent-authorized');
  assert.equal(decided.via, 'agent');
  assert.equal(decided.decidedBy, 'agent:studio');
  assert.equal(decided.mode, 'autopilot');
  assert.equal(decided.managed, true);
  assert.equal(decided.policyRev, 'policy-abc');
  assert.equal(decided.authorizationRef, 'delegation:p1:r2');
  assert.deepEqual(decided.delegation, delegation);
  assert.deepEqual(decided.budget, { maxUsd: 1, trusted: true });
});

test('budget: reserve/settle are idempotent by callId', () => {
  const now = Date.UTC(2026, 11, 17, 10, 0, 0);
  const usage = { usd: 0, day: utcDayOf(now), trusted: true };
  const budget = { maxUsd: 1, maxMin: 10, maxReviewRounds: 4, maxDestructiveOps: 2, trusted: true };
  const r1 = reserveBudget({ budget, usage, request: { callId: 'c1', unit: 'usd', amount: 0.5 }, now });
  assert.equal(r1.replayed, false);
  assert.equal(r1.state, 'reserved');
  assert.equal(r1.committed, 0.5);
  assert.equal(r1.remaining, 0.5);

  const replay = reserveBudget({ budget, usage, request: { id: 'c1', unit: 'maxUsd', amount: 0.5 }, ledger: r1.ledger, now });
  assert.equal(replay.replayed, true);
  assert.equal(Object.keys(replay.ledger.entries).length, 1);
  assert.equal(replay.remaining, 0.5);

  assert.throws(
    () => reserveBudget({ budget, usage, request: { callId: 'c1', unit: 'usd', amount: 0.7 }, ledger: r1.ledger, now }),
    (err) => err.code === 'budget-conflict' && err.exitCode === 1,
  );

  const s1 = settleBudget({ ledger: r1.ledger, budget, usage, request: { callId: 'c1', actual: 0.3 }, now });
  assert.equal(s1.replayed, false);
  assert.equal(s1.entry.state, 'settled');
  assert.equal(s1.entry.actual, 0.3);
  const s2 = settleBudget({ ledger: s1.ledger, budget, usage, request: { callId: 'c1', actual: 0.3 }, now });
  assert.equal(s2.replayed, true);
  assert.equal(s2.entry.actual, 0.3);
  assert.throws(
    () => settleBudget({ ledger: s2.ledger, budget, usage, request: { callId: 'c1', actual: 0.9 }, now }),
    (err) => err.code === 'budget-conflict',
  );
  const rel = releaseBudget({ ledger: s2.ledger, request: { callId: 'c1' }, now });
  assert.equal(rel.ignored, 'settled');
  assert.equal(rel.entry.state, 'settled');
  const totals = budgetTotals(s2.ledger, { day: utcDayOf(now), usage });
  assert.equal(totals.totals.usd.settled, 0.3);
  assert.equal(totals.totals.usd.reserved, 0);
});

test('budget: reserve then release frees quota and release is idempotent', () => {
  const now = Date.UTC(2026, 11, 17, 10, 0, 0);
  const budget = { ...DEFAULT_BUDGET, maxDestructiveOps: 1, trusted: true };
  const usage = { destructiveOps: 0, day: utcDayOf(now), trusted: true };
  const r1 = reserveBudget({ budget, usage, request: { opId: 'op-1', unit: 'destructive' }, now }); // amount defaults to 1
  assert.equal(r1.amount, 1);
  assert.equal(r1.remaining, 0);
  assert.throws(
    () => reserveBudget({ budget, usage, request: { opId: 'op-2', unit: 'destructiveOps' }, ledger: r1.ledger, now }),
    (err) => err.code === 'over-budget' && err.actual === 2 && err.expected === 1,
  );
  const released = releaseBudget({ ledger: r1.ledger, request: { opId: 'op-1' }, now });
  assert.equal(released.replayed, false);
  assert.equal(released.entry.state, 'released');
  const again = releaseBudget({ ledger: released.ledger, request: { opId: 'op-1' }, now });
  assert.equal(again.replayed, true);
  const r2 = reserveBudget({ budget, usage, request: { opId: 'op-2', unit: 'destructiveOps' }, ledger: again.ledger, now });
  assert.equal(r2.replayed, false);
  assert.equal(r2.remaining, 0);
  const late = settleBudget({ ledger: r2.ledger, request: { opId: 'op-1' }, now });
  assert.equal(late.state, 'released');
  assert.equal(late.replayed, true);
});

test('budget: default zero destructive quota refuses destructive reservations', () => {
  const usage = { day: utcDayOf(), trusted: true };
  assert.throws(
    () => reserveBudget({ budget: { ...DEFAULT_BUDGET, trusted: true }, usage, request: { opId: 'del', unit: 'destructiveOps' } }),
    (err) => err.code === 'over-budget' && err.expected === 0,
  );
  /* accounting without an explicit trusted flag is refused as unverified, never treated as zero usage */
  assert.throws(
    () => reserveBudget({ budget: { ...DEFAULT_BUDGET, trusted: true }, usage: { day: utcDayOf() }, request: { opId: 'del', unit: 'destructiveOps' } }),
    (err) => err.code === 'budget-unverified' && /usage/.test(err.message),
  );
  assert.throws(
    () => reserveBudget({ budget: { ...DEFAULT_BUDGET }, usage, request: { opId: 'del', unit: 'destructiveOps' } }),
    (err) => err.code === 'budget-unverified' && /budget/.test(err.message),
  );
  assert.throws(
    () => verifyBudget({ ...DEFAULT_BUDGET }, 'destructiveOps', {}, usage),
    (err) => err.code === 'budget-unverified' && /budget/.test(err.message),
  );
  assert.throws(
    () => verifyBudget({ ...DEFAULT_BUDGET, trusted: true }, 'destructiveOps', {}, { day: utcDayOf() }),
    (err) => err.code === 'budget-unverified' && /usage/.test(err.message),
  );
});

test('budget: missing unit, quota, id or trusted accounting refuses with budget-unverified', () => {
  const now = Date.UTC(2026, 11, 17, 10, 0, 0);
  const usage = { usd: 0, day: utcDayOf(now), trusted: true };
  const budget = { maxUsd: 1, trusted: true };
  const cases = [
    () => reserveBudget({ budget: null, usage, request: { callId: 'x', unit: 'usd', amount: 1 }, now }),
    () => reserveBudget({ budget: { ...budget, maxUsd: null }, usage, request: { callId: 'x', unit: 'usd', amount: 1 }, now }),
    () => reserveBudget({ budget: { trusted: true }, usage, request: { callId: 'x', unit: 'usd', amount: 1 }, now }),
    () => reserveBudget({ budget: { ...budget, trusted: false }, usage, request: { callId: 'x', unit: 'usd', amount: 1 }, now }),
    () => reserveBudget({ budget, usage: { ...usage, trusted: false }, request: { callId: 'x', unit: 'usd', amount: 1 }, now }),
    () => reserveBudget({ budget, usage, request: { callId: 'x', unit: 'btc', amount: 1 }, now }),
    () => reserveBudget({ budget, usage, request: { unit: 'usd', amount: 1 }, now }),
    () => reserveBudget({ budget, usage, request: { callId: 'x', unit: 'usd' }, now }),
    () => reserveBudget({ budget, usage: { usd: 0, day: '2026-12-16' }, request: { callId: 'x', unit: 'usd', amount: 1 }, now }),
    () => reserveBudget({ budget, usage, request: { callId: 'x', unit: 'usd', amount: 1, trusted: false }, now }),
    () => settleBudget({ ledger: emptyLedger({ now }), request: { callId: 'missing', actual: 1 }, now }),
    () => reserveBudget({ budget, usage, request: { callId: 'x', unit: 'usd', amount: 2 }, now }),
  ];
  for (const fn of cases) {
    assert.throws(fn, (err) => {
      assert.ok(err.code === 'budget-unverified' || err.code === 'over-budget', `unexpected code ${err.code}`);
      assert.equal(err.exitCode, 1);
      return true;
    });
  }
  assert.throws(
    () => reserveBudget({ budget, usage, request: { callId: 'x', unit: 'usd', amount: 2 }, now }),
    (err) => err.code === 'over-budget',
  );
  // verifyBudget is directly usable by commit code
  assert.equal(verifyBudget(budget, 'usd', {}, usage), 1);
  assert.throws(() => verifyBudget({ ...budget, maxUsd: undefined }, 'usd', {}, usage), (err) => err.code === 'budget-unverified');
});

test('budget: UTC day window resets reserved quota but keeps idempotency history', () => {
  const day1 = Date.UTC(2026, 11, 17, 23, 59, 0);
  const day2 = Date.UTC(2026, 11, 18, 0, 1, 0);
  const budget = { ...DEFAULT_BUDGET, maxUsd: 1, trusted: true };
  const r1 = reserveBudget({ budget, usage: { usd: 0, day: utcDayOf(day1), trusted: true }, request: { callId: 'a', unit: 'usd', amount: 1 }, now: day1 });
  const r2 = reserveBudget({ budget, usage: { usd: 0, day: utcDayOf(day2), trusted: true }, request: { callId: 'b', unit: 'usd', amount: 1 }, ledger: r1.ledger, now: day2 });
  assert.equal(r2.replayed, false);
  assert.equal(r2.remaining, 0);
  assert.equal(r2.ledger.entries.a.day, '2026-12-17');
  assert.equal(r2.ledger.entries.b.day, '2026-12-18');
  assert.equal(budgetTotals(r2.ledger, { day: utcDayOf(day1) }).totals.usd.reserved, 1);
  assert.equal(budgetTotals(r2.ledger, { day: utcDayOf(day2) }).totals.usd.reserved, 1);
  // replaying day-1's id still works on day 2
  const replay = reserveBudget({ budget, usage: { usd: 0, day: utcDayOf(day2), trusted: true }, request: { callId: 'a', unit: 'usd', amount: 1 }, ledger: r2.ledger, now: day2 });
  assert.equal(replay.replayed, true);
  assert.equal(replay.ledger.entries.a.day, '2026-12-17');
});

test('unknown autonomy keys are preserved by read/write and bound into settingsHash', async () => {
  const root = await tempRoot();
  try {
    const base = { mode: 'autopilot', budget: { maxUsd: 1 } };
    const plainHash = autonomySettingsHash(base);
    const extraHash = autonomySettingsHash({ ...base, futurePolicy: { allow: true } });
    assert.notEqual(plainHash, extraHash, 'an unknown key must change the settings hash');
    await writeFile(settingsPath(root), JSON.stringify({ autonomy: { ...base, futurePolicy: { allow: true } } }));
    const read = await readAutonomy(root);
    assert.deepEqual(read.futurePolicy, { allow: true });
    assert.equal(autonomySettingsHash(read), extraHash);
    await writeAutonomy(root, { mode: 'autopilot' });
    const raw = JSON.parse(await readFile(settingsPath(root), 'utf8'));
    assert.deepEqual(raw.autonomy.futurePolicy, { allow: true });
    assert.equal(autonomySettingsHash(raw.autonomy), extraHash);
    const eff = await effectiveAutonomy(root);
    assert.deepEqual(eff.futurePolicy, { allow: true });
    assert.equal(eff.settingsHash, extraHash);
  } finally { await rm(root, { recursive: true, force: true }); }
});
