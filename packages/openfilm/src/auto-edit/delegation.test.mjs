// @ts-check
/**
 * Host-owned delegation store tests (R-531): location under Studio's home, canonical path binding, monotonic
 * revisions, strict verification reasons and fail-closed behavior on corrupt state.
 */
import test, { beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { autonomySettingsHash } from './autonomy.mjs';
import {
  DELEGATION_SCHEMA, canonicalProjectPath, delegationFilePath, delegationPolicyRev, readDelegationRecord,
  revokeDelegationRecord, summarizeDelegation, verifyDelegation, writeDelegationRecord,
} from './delegation.mjs';

const ORIGINAL_HOME = process.env.OPENFILM_HOME;
/** @type {string | null} */
let studioHomeDir = null;

beforeEach(() => {
  studioHomeDir = mkdtempSync(join(tmpdir(), 'of-delegation-home-'));
  process.env.OPENFILM_HOME = studioHomeDir;
});

afterEach(() => {
  if (ORIGINAL_HOME === undefined) delete process.env.OPENFILM_HOME;
  else process.env.OPENFILM_HOME = ORIGINAL_HOME;
  if (studioHomeDir) rmSync(studioHomeDir, { recursive: true, force: true });
  studioHomeDir = null;
});

/** @param {import('node:test').TestContext} t */
function makeProject(t) {
  const dir = mkdtempSync(join(tmpdir(), 'of-delegation-project-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, '.film'), { recursive: true });
  return dir;
}

test('delegation store lives under Studio home and records a canonical, hashed, revisioned person grant', async (t) => {
  const root = makeProject(t);
  const home = /** @type {string} */ (studioHomeDir);
  const file = delegationFilePath();
  assert.equal(file, join(home, 'auto-edit-delegations.json'));
  assert.equal(delegationFilePath({ home: join(home, 'other') }), join(home, 'other', 'auto-edit-delegations.json'));
  assert.equal(file.startsWith(root), false, 'host state is outside the project directory');

  const budget = { maxUsd: 2, maxMin: 30, maxReviewRounds: 4, maxDestructiveOps: 1 };
  const settingsHash = autonomySettingsHash({ mode: 'autopilot', budget });
  const record = await writeDelegationRecord({ projectId: 'p1', root, mode: 'autopilot', budget }, { now: '2026-12-18T00:00:00.000Z' });
  assert.deepEqual(record, {
    schema: DELEGATION_SCHEMA,
    projectId: 'p1',
    realPath: realpathSync(root),
    mode: 'autopilot',
    budget,
    settingsHash,
    revision: 1,
    policyRev: delegationPolicyRev({ projectId: 'p1', revision: 1, mode: 'autopilot', budget, settingsHash }),
    updatedAt: '2026-12-18T00:00:00.000Z',
    updatedBy: 'person',
  });
  assert.equal(record.realPath, canonicalProjectPath(root));
  assert.equal(existsSync(file), true);
  assert.equal(existsSync(join(root, 'auto-edit-delegations.json')), false);
  assert.deepEqual(readDelegationRecord('p1'), record);
  assert.equal(readDelegationRecord('p2'), null);
  // Store keeps the per-project record under the schema envelope.
  const stored = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(stored.schema, DELEGATION_SCHEMA);
  assert.equal(stored.projects.p1.revision, 1);
});

test('revisions are strictly monotonic per project, other projects are preserved and revoke keeps the record', async (t) => {
  const rootA = makeProject(t);
  const rootB = makeProject(t);
  const r1 = await writeDelegationRecord({ projectId: 'p1', root: rootA, mode: 'autopilot', budget: { maxUsd: 1 } });
  assert.equal(r1.revision, 1);
  const other = await writeDelegationRecord({ projectId: 'p2', root: rootB, mode: 'autopilot', budget: { maxUsd: 5 } });
  assert.equal(other.revision, 1);

  const r2 = await writeDelegationRecord({ projectId: 'p1', root: rootA, mode: 'autopilot', budget: { maxUsd: 2 } });
  assert.equal(r2.revision, 2);
  assert.notEqual(r2.settingsHash, r1.settingsHash);
  assert.notEqual(r2.policyRev, r1.policyRev);
  assert.equal(readDelegationRecord('p2')?.budget.maxUsd, 5, 'updating one project keeps the other record untouched');

  const revoked = await revokeDelegationRecord({ projectId: 'p1', root: rootA });
  assert.equal(revoked.mode, 'copilot');
  assert.equal(revoked.revision, 3);
  assert.equal(revoked.budget.maxUsd, 2, 'revoking keeps the configured budget');
  assert.equal(readDelegationRecord('p1')?.mode, 'copilot');
  assert.equal(readDelegationRecord('p1')?.revision, 3);

  const revokedAgain = await revokeDelegationRecord({ projectId: 'p1', root: rootA });
  assert.equal(revokedAgain.revision, 4, 'a repeated revoke never resets the revision');
  assert.equal(readDelegationRecord('p1')?.revision, 4);
});

test('verifyDelegation distinguishes missing, project, path, settings and not-autopilot reasons', async (t) => {
  const root = makeProject(t);
  const record = await writeDelegationRecord({ projectId: 'p1', root, mode: 'autopilot', budget: { maxUsd: 1 } });
  const current = { record, projectId: 'p1', root, mode: 'autopilot', budget: record.budget, settingsHash: record.settingsHash };
  assert.deepEqual(verifyDelegation(current), { ok: true, reason: null });
  assert.deepEqual(verifyDelegation({ ...current, record: null }), { ok: false, reason: 'delegation-missing' });
  assert.deepEqual(verifyDelegation({ ...current, record: undefined }), { ok: false, reason: 'delegation-missing' });
  assert.deepEqual(verifyDelegation({ ...current, projectId: 'p2' }), { ok: false, reason: 'delegation-project-mismatch' });
  assert.deepEqual(verifyDelegation({ ...current, projectId: null }), { ok: false, reason: 'delegation-project-mismatch' });

  const copyRoot = makeProject(t);
  assert.deepEqual(verifyDelegation({ ...current, root: copyRoot }), { ok: false, reason: 'delegation-path-mismatch' });
  assert.deepEqual(verifyDelegation({ ...current, mode: 'copilot' }), { ok: false, reason: 'delegation-settings-changed' });
  assert.deepEqual(verifyDelegation({ ...current, budget: { ...record.budget, maxUsd: 99 } }), { ok: false, reason: 'delegation-settings-changed' });
  assert.deepEqual(verifyDelegation({ ...current, settingsHash: `sha256:${'0'.repeat(64)}` }), { ok: false, reason: 'delegation-settings-changed' });

  const revoked = await revokeDelegationRecord({ projectId: 'p1', root });
  assert.deepEqual(verifyDelegation({
    record: revoked, projectId: 'p1', root, mode: 'copilot', budget: revoked.budget, settingsHash: revoked.settingsHash,
  }), { ok: false, reason: 'delegation-not-autopilot' });
});

test('corrupt or missing host state fails closed and unsafe project ids are rejected', async (t) => {
  const root = makeProject(t);
  assert.equal(readDelegationRecord('p1'), null);
  const file = delegationFilePath();
  writeFileSync(file, '{ not json');
  assert.equal(readDelegationRecord('p1'), null);

  writeFileSync(file, JSON.stringify({ schema: DELEGATION_SCHEMA, projects: { p1: { schema: DELEGATION_SCHEMA, projectId: 'p1' } } }));
  assert.equal(readDelegationRecord('p1'), null, 'a partial/corrupt record is not trusted');

  for (const bad of ['', '   ', '../p1', 'a/b', 'a\\b', '__proto__', null, 42]) {
    assert.equal(readDelegationRecord(/** @type {any} */ (bad)), null);
    await assert.rejects(
      () => writeDelegationRecord({ projectId: /** @type {any} */ (bad), root, mode: 'autopilot', budget: {} }),
      (err) => /** @type {any} */ (err).code === 'invalid-project-id' && /** @type {any} */ (err).exitCode === 2,
    );
  }

  // After corruption a fresh write starts again and becomes readable.
  const fresh = await writeDelegationRecord({ projectId: 'p1', root, mode: 'autopilot', budget: {} });
  assert.equal(fresh.revision, 1);
  assert.equal(readDelegationRecord('p1')?.revision, 1);
});

test('policyRev changes with mode, budget, revision and project; summary stays non-secret', async (t) => {
  const root = makeProject(t);
  const a = await writeDelegationRecord({ projectId: 'p1', root, mode: 'autopilot', budget: { maxUsd: 1 } });
  const b = await writeDelegationRecord({ projectId: 'p1', root, mode: 'autopilot', budget: { maxUsd: 2 } });
  assert.notEqual(a.policyRev, b.policyRev);
  const revoked = await revokeDelegationRecord({ projectId: 'p1', root, budget: b.budget });
  assert.equal(revoked.mode, 'copilot');
  assert.notEqual(revoked.policyRev, b.policyRev);

  const base = { projectId: 'p1', revision: 1, mode: 'autopilot', budget: { maxUsd: 1 } };
  assert.match(delegationPolicyRev(base), /^policy-[0-9a-f]{16}$/);
  assert.notEqual(delegationPolicyRev(base), delegationPolicyRev({ ...base, revision: 2 }));
  assert.notEqual(delegationPolicyRev(base), delegationPolicyRev({ ...base, projectId: 'p2' }));
  assert.notEqual(delegationPolicyRev(base), delegationPolicyRev({ ...base, mode: 'copilot' }));
  assert.notEqual(delegationPolicyRev(base), delegationPolicyRev({ ...base, budget: { maxUsd: 2 } }));
  assert.notEqual(delegationPolicyRev(base), delegationPolicyRev({ ...base, settingsHash: `sha256:${'1'.repeat(64)}` }));

  const missing = summarizeDelegation(null);
  assert.deepEqual(missing, { configured: false, valid: false, mode: null, reason: 'delegation-missing', revision: null, policyRev: null });
  const valid = await writeDelegationRecord({ projectId: 'p1', root, mode: 'autopilot', budget: { maxUsd: 1 } });
  const verified = verifyDelegation({ record: valid, projectId: 'p1', root, mode: 'autopilot', budget: valid.budget, settingsHash: valid.settingsHash });
  const summary = summarizeDelegation(valid, verified);
  assert.deepEqual(summary, {
    configured: true, valid: true, mode: 'autopilot', reason: null, revision: valid.revision, policyRev: valid.policyRev,
  });
  assert.equal('realPath' in summary, false);
  assert.equal('budget' in summary, false);
});
