import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { aggregate, createReadiness, harnessState, preflightExit, readinessFile, readReadiness, writeReadiness } from './setup-status.mjs';

const providers = [{ id: 'company-fatfish', models: [{ id: 'm1' }], keyStatus: 'openfilm' }];
const keySources = { 'company-fatfish': 'openfilm' };

const cases = [
  ['absent', { found: false }],
  ['found', { found: true }],
  ['cli-broken', { found: true, versionOk: false, error: 'exit code 1' }],
  ['needs-login', { found: true, signedIn: false }],
  ['profile-missing', { found: true, profileMissing: true, profile: { path: 'C:\\Users\\me\\.dsh\\profiles\\acp\\cordis.patch.yml' } }],
  ['provider-missing', { found: true, providers: [], profile: { path: 'C:\\Users\\me\\.dsh\\profiles\\acp\\cordis.patch.yml' } }],
  ['key-missing', { found: true, providers, keySources: { 'company-fatfish': 'missing' }, profile: { path: 'p' } }],
  ['model-invalid', { found: true, providers, keySources, defaultModel: { provider: 'company-fatfish', model: 'gone' }, profile: { path: 'p' } }],
  ['testing', { found: true, testing: true }],
  ['ready', { found: true, providers, keySources, defaultModel: { provider: 'company-fatfish', model: 'm1' }, profile: { path: 'p' } }],
  ['failed', { found: true, failed: true, error: 'HTTP 401' }],
];

test('every state carries a stage, a cause, evidence when there is a file, and a next action', () => {
  for (const [state, input] of cases) {
    const result = harnessState(input);
    assert.equal(result.state, state);
    assert.equal(typeof result.stage, 'string');
    assert.ok(result.stage, state);
    assert.equal(typeof result.cause, 'string');
    assert.ok(result.cause, state);
    assert.ok(Array.isArray(result.nextActions) && result.nextActions.length > 0, state);
    /* the same actions as i18n keys, one for one, so the panel can speak the person's language */
    assert.ok(Array.isArray(result.nextKeys) && result.nextKeys.length === result.nextActions.length, state);
    for (const key of result.nextKeys) assert.match(key, /^readiness\./, state);
    assert.ok('evidencePath' in result, state);
  }
  assert.equal(harnessState({ found: false }).evidencePath, null);
  assert.equal(harnessState(cases[4][1]).evidencePath, 'C:\\Users\\me\\.dsh\\profiles\\acp\\cordis.patch.yml');
  assert.equal(harnessState(cases[2][1]).evidencePath, null);
});

test('states move as the pieces change, without carrying old evidence', () => {
  assert.equal(harnessState({ found: true, checking: false }).state, 'found');
  assert.equal(harnessState({ found: true, versionOk: true }).state, 'found');
  assert.equal(harnessState({ found: true, signedIn: true }).state, 'found');
  assert.equal(harnessState({ found: true, providers, keySources: { 'company-fatfish': 'missing' } }).state, 'key-missing');
  assert.equal(harnessState({ found: true, providers, keySources }).state, 'ready');
});

test('no state ever carries a key, only where it came from', () => {
  const result = harnessState({ found: true, providers: [{ id: 'p', models: [{ id: 'm1' }], apiKeyEnv: 'COMPANY_API_KEY', keyStatus: 'openfilm', last4: '1234' }],
    keySources: { p: 'openfilm' }, defaultModel: { provider: 'p', model: 'm1' } });
  const text = JSON.stringify(result);
  assert.doesNotMatch(text, /sk-|\"key\"\s*:|Bearer\s+[A-Za-z0-9]/);
  assert.match(text, /key-missing|ready/);
});

test('readiness keeps dismissals and the default agent across a restart', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'openfilm-setup-'));
  const read = readReadiness(dataDir);
  assert.deepEqual(read, { version: 1, dismissed: [], defaultAgent: null, onboardedAt: null, wizardDismissedAt: null });
  const readiness = createReadiness({ dataDir });
  readiness.dismiss('deepseek');
  readiness.dismiss('deepseek');
  readiness.setDefaultAgent('codex');
  const kept = JSON.parse(readFileSync(readinessFile(dataDir), 'utf8'));
  assert.deepEqual(kept.dismissed, ['deepseek']);
  assert.equal(kept.defaultAgent, 'codex');
  assert.equal(readReadiness(dataDir).defaultAgent, 'codex');
  readiness.setDefaultAgent(null);
  assert.equal(readReadiness(dataDir).defaultAgent, null);
  assert.equal(existsSync(readinessFile(dataDir)), true);
  assert.equal(writeReadiness(dataDir, { dismissed: ['x'] }).dismissed[0], 'x');
});

test('finishing or closing the wizard is remembered, and a bad stamp is dropped', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'openfilm-setup-'));
  const readiness = createReadiness({ dataDir });
  readiness.complete(new Date('2026-12-03T10:00:00Z'));
  assert.equal(readReadiness(dataDir).onboardedAt, '2026-12-03T10:00:00.000Z');
  readiness.dismissWizard(new Date('2026-12-04T10:00:00Z'));
  assert.equal(readReadiness(dataDir).wizardDismissedAt, '2026-12-04T10:00:00.000Z');
  assert.equal(readReadiness(dataDir).onboardedAt, '2026-12-03T10:00:00.000Z');
  assert.equal(writeReadiness(dataDir, { wizardDismissedAt: 'yesterday' }).wizardDismissedAt, null);
});

test('aggregate keeps each harness independent and marks the default', () => {
  const panel = aggregate([
    { id: 'deepseek', label: 'DSH', found: true, providers, keySources, defaultModel: { provider: 'company-fatfish', model: 'm1' } },
    { id: 'claude', label: 'Claude Code', found: false },
  ], { defaultAgent: 'deepseek', dismissed: ['claude'] });
  assert.equal(panel.rows.length, 2);
  assert.equal(panel.rows[0].state, 'ready');
  assert.equal(panel.rows[1].state, 'absent');
  assert.equal(panel.rows[1].dismissed, true);
  assert.equal(panel.defaultAgent, 'deepseek');
  assert.equal(panel.ready, true);
  assert.deepEqual(panel.rows.map((row) => row.id), ['deepseek', 'claude']);
});

test('preflightExit mirrors the PowerShell exit codes', () => {
  assert.equal(preflightExit({ supported: false }), 6);
  assert.equal(preflightExit({ harness: { found: false }, requireHarness: true }), 2);
  assert.equal(preflightExit({ harness: { found: false }, requireHarness: false }), 0);
  assert.equal(preflightExit({ harness: { found: true, cliOk: false }, requireHarness: true }), 3);
  assert.equal(preflightExit({ harness: { found: true, cliOk: true, profileOk: false }, requireHarness: true }), 4);
  assert.equal(preflightExit({ harness: { found: true, cliOk: true, profileOk: true }, openfilm: { installed: false }, requireOpenFilm: true }), 5);
  assert.equal(preflightExit({ harness: { found: true, cliOk: true, profileOk: true }, openfilm: { installed: true }, requireHarness: true, requireOpenFilm: true }), 0);
});

test('preflight.ps1 is read-only, supports the documented switches and exit codes, and never prints a key', () => {
  const root = fileURLToPath(new URL('../../../', import.meta.url));
  const script = readFileSync(join(root, 'setup', 'preflight.ps1'), 'utf8');
  assert.match(script, /\[switch\]\$Json/);
  assert.match(script, /\[switch\]\$RequireHarness/);
  assert.match(script, /\[switch\]\$RequireOpenFilm/);
  for (const code of [0, 2, 3, 4, 5, 6]) assert.match(script, new RegExp(`exit ${code}\\b`));
  /* read-only: no cmdlet that writes, installs, or changes the machine */
  assert.doesNotMatch(script, /\b(Set-Item|New-Item|Remove-Item|Set-Content|Add-Content|Out-File|Rename-Item|Copy-Item|Move-Item|New-ItemProperty|Set-ItemProperty|Remove-ItemProperty|Install-|Uninstall-|Start-Process)\b/);
  assert.doesNotMatch(script, /reg\s+(add|delete|import)/i);
  /* secret values are never written out: only whether apiKeyEnv exists */
  assert.doesNotMatch(script, /Write-(Output|Host).*\$env:/i);
  assert.match(script, /apiKeyEnv/i);
  assert.match(script, /GetEnvironmentVariable/);
  assert.doesNotMatch(script, /GetEnvironmentVariable\([^)]*\)\s*\)?\s*\|/);
  const readme = readFileSync(join(root, 'setup', 'README.md'), 'utf8');
  for (const word of ['preflight.ps1', '-Json', '-RequireHarness', '-RequireOpenFilm', 'SHA256SUMS.txt', 'release.json']) assert.match(readme, new RegExp(word.replace('.', '\\.')));
});
