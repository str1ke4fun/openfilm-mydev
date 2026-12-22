import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ACTIONS, renderHelp } from './command-registry.mjs';
import { EXPERIENCE_SCHEMA, installPackage } from './experience.mjs';
import { experienceCli } from './experience-cli.mjs';

const tempDir = (prefix) => mkdtemp(join(tmpdir(), prefix));

function src(sourceId = 'src-1') {
  return { sourceId, origin: 'licensed-footage', fingerprint: `fp-${sourceId}`, authorization: { analysis: true, display: true, derivation: true }, groups: [], collectedAt: '2026-11-01T00:00:00.000Z' };
}
function kase(caseId, extra = {}) {
  return { caseId, question: 'exposure question', explanation: 'exposure explanation', dialogue: [], sourceId: 'src-1', version: 1, ...extra };
}
function card(cardId, extra = {}) {
  return { cardId, version: 1, state: 'published', validation: 'validated', question: 'exposure', conditions: [], premises: [], options: [], risk: '', reviewQuestions: [], counterexamples: [], supportCaseIds: [], counterCaseIds: [], sourceId: 'src-1', ...extra };
}

async function makeHome() {
  const home = await tempDir('af-exp-cli-home-');
  await installPackage({
    home,
    manifest: {
      packageId: 'cli-pkg', version: 1, scope: 'public', sources: [src('src-1')],
      modelVersions: { text: 'v1' }, indexVersion: 'idx-1',
    },
    cases: [
      kase('k-1', { question: 'exposure balance question', structure: { cutOffsetSec: 0.31, shotSize: 'medium', actionPhase: 'reach' } }),
      kase('k-2', { question: 'exposure dialogue question', structure: { cutOffsetSec: 0.10, shotSize: 'wide' } }),
    ],
    cards: [
      card('c-1', { version: 1, question: 'exposure balance', conditions: ['sentence end near cut'], supportCaseIds: ['k-1'] }),
      card('c-1', { version: 2, question: 'exposure balance v2', conditions: ['sentence end near cut'], supportCaseIds: ['k-1'] }),
      card('c-2', { question: 'exposure dialogue', supportCaseIds: ['k-2'] }),
      card('c-draft', { state: 'draft', question: 'exposure draft', supportCaseIds: ['k-1'] }),
    ],
    now: 1000,
  });
  return home;
}

function collector() {
  const out = [];
  const err = [];
  return { out, err, io: { out: (l) => out.push(l), err: (l) => err.push(l), env: {} } };
}

test('experience find --json emits one envelope line and supports --task without a project with --home', async () => {
  const home = await makeHome();
  const cwd = await tempDir('af-exp-cli-cwd-');
  const { out, err, io } = collector();
  const status = await experienceCli(['find', '--task', 't17', '--query', 'exposure balance', '--limit', '1', '--home', home, '--json'], { ...io, cwd });
  assert.equal(status, 0);
  assert.deepEqual(err, []);
  assert.equal(out.length, 1, 'JSON mode prints a single line');
  const env = JSON.parse(out[0]);
  assert.equal(env.schema, 'openfilm.cli-result/2');
  assert.equal(env.command, 'experience find');
  assert.equal(env.ok, true);
  assert.equal(env.status, 'ok');
  assert.deepEqual(Object.keys(env).sort(), ['command', 'data', 'nextActions', 'ok', 'schema', 'status', 'warnings']);
  assert.equal(env.data.familySchema, EXPERIENCE_SCHEMA);
  assert.equal(env.data.schema, 'openfilm.experience/1');
  assert.equal(env.data.results.length, 1);
  assert.equal(env.data.results[0].card.cardId, 'c-1');
  assert.ok(env.data.results[0].card.version === 1 || env.data.results[0].card.version === 2);
  assert.equal(env.data.results[0].routes[0].route, 'text');
  assert.deepEqual(env.warnings, []);
  assert.deepEqual(env.nextActions, []);

  /* default limit 3, no task needed when --home is explicit */
  const { out: out2, io: io2 } = collector();
  const status2 = await experienceCli(['find', '--query', 'exposure', '--home', home, '--json'], { ...io2, cwd });
  assert.equal(status2, 0);
  const env2 = JSON.parse(out2[0]);
  assert.equal(env2.data.results.length, 3);
  assert.ok(env2.data.results.every((r) => r.card.state === 'published'));
  assert.equal(env2.data.results.some((r) => r.card.cardId === 'c-draft'), false);
});

test('experience find accepts a JSON query with structure criteria and reports structure routes', async () => {
  const home = await makeHome();
  const cwd = await tempDir('af-exp-cli-cwd-');
  const query = JSON.stringify({ text: 'exposure', structure: { cutOffsetSec: { value: 0.31, tolerance: 0.05 }, shotSize: 'medium', actionPhase: 'reach' } });
  const { out, io } = collector();
  const status = await experienceCli(['find', '--query', query, '--home', home, '--json'], { ...io, cwd });
  assert.equal(status, 0);
  const env = JSON.parse(out[0]);
  assert.ok(env.data.results.length > 0);
  const first = env.data.results[0];
  assert.ok(first.routes.some((r) => r.route === 'structure'));
  const struct = first.routes.find((r) => r.route === 'structure');
  assert.ok(struct.matchedFields.includes('case.structure.cutOffsetSec'));
  assert.ok(struct.excerpt.includes('k-1'));
  assert.equal(first.case.caseId, 'k-1');
});

test('experience find resolves root from cwd and uses <root>/.film/experience when --home is omitted', async () => {
  const project = await tempDir('af-exp-cli-proj-');
  await writeFile(join(project, 'film.html'), '<html></html>');
  await mkdir(join(project, 'sub'), { recursive: true });
  const projectHome = join(project, '.film', 'experience');
  await installPackage({
    home: projectHome,
    manifest: { packageId: 'proj-pkg', version: 1, scope: 'team', sources: [src('src-p')] },
    cases: [kase('k-p', { sourceId: 'src-p', question: 'project bound query' })],
    cards: [card('c-p', { question: 'project bound query', supportCaseIds: ['k-p'], sourceId: 'src-p' })],
    now: 1000,
  });
  const { out, io } = collector();
  const status = await experienceCli(['find', '--task', 't17', '--query', 'project bound', '--json'], { ...io, cwd: join(project, 'sub') });
  assert.equal(status, 0);
  const env = JSON.parse(out[0]);
  assert.equal(env.data.results[0].card.cardId, 'c-p');
  assert.deepEqual(env.data.availableScopes, ['team']);
});

test('experience find fails with not-a-project when task-bound without project or --home, but accepts OPENFILM_EXPERIENCE_HOME', async () => {
  const home = await makeHome();
  const cwd = await tempDir('af-exp-cli-noproj-');
  const { out, err, io } = collector();
  const status = await experienceCli(['find', '--task', 't17', '--query', 'exposure', '--json'], { ...io, cwd });
  assert.equal(status, 2);
  assert.deepEqual(err, []);
  const env = JSON.parse(out[0]);
  assert.equal(env.ok, false);
  assert.equal(env.status, 'error');
  assert.equal(env.schema, 'openfilm.cli-result/2');
  assert.equal(env.command, 'experience find');
  assert.equal(env.data, null);
  assert.equal(env.error.code, 'not-a-project');
  assert.equal(env.error.exitCode, status);
  assert.ok(env.nextActions.length > 0 && env.nextActions.every((a) => a && ACTIONS[a.id]));

  const { out: out2, io: io2 } = collector();
  const status2 = await experienceCli(['find', '--task', 't17', '--query', 'exposure', '--json'], { ...io2, cwd, env: { OPENFILM_EXPERIENCE_HOME: home } });
  assert.equal(status2, 0);
  assert.equal(JSON.parse(out2[0]).data.results.length, 3);

  /* --home wins over OPENFILM_EXPERIENCE_HOME */
  const empty = await tempDir('af-exp-cli-empty-');
  const { out: out3, io: io3 } = collector();
  const status3 = await experienceCli(['find', '--query', 'exposure', '--home', home, '--json'], { ...io3, cwd, env: { OPENFILM_EXPERIENCE_HOME: empty } });
  assert.equal(status3, 0);
  assert.equal(JSON.parse(out3[0]).data.results.length, 3);
});

test('experience show returns card JSON, honours --version, and fails card-missing for unpublished or unknown cards', async () => {
  const home = await makeHome();
  const cwd = await tempDir('af-exp-cli-cwd-');

  {
    const { out, io } = collector();
    const status = await experienceCli(['show', 'c-1', '--home', home, '--json'], { ...io, cwd });
    assert.equal(status, 0);
    assert.equal(out.length, 1);
    const env = JSON.parse(out[0]);
    assert.equal(env.schema, 'openfilm.cli-result/2');
    assert.equal(env.command, 'experience show');
    assert.equal(env.ok, true);
    assert.equal(env.data.familySchema, EXPERIENCE_SCHEMA);
    assert.equal(env.data.schema, 'openfilm.experience.card/1');
    assert.equal(env.data.cardId, 'c-1');
    assert.equal(env.data.version, 2);
    assert.equal(env.data.question, 'exposure balance v2');
    assert.equal(env.data.state, 'published');
    assert.deepEqual(env.data.conditions, ['sentence end near cut']);
  }
  {
    const { out, io } = collector();
    const status = await experienceCli(['show', 'c-1', '--version', '1', '--home', home, '--json'], { ...io, cwd });
    assert.equal(status, 0);
    const env = JSON.parse(out[0]);
    assert.equal(env.data.version, 1);
    assert.equal(env.data.question, 'exposure balance');
  }
  /* options may also appear before the positional */
  {
    const { out, io } = collector();
    const status = await experienceCli(['show', '--home', home, '--version', '1', '--json', 'c-1'], { ...io, cwd });
    assert.equal(status, 0);
    assert.equal(JSON.parse(out[0]).data.version, 1);
  }
  for (const [args, code] of [
    [['show', 'c-draft', '--home', home, '--json'], 'card-missing'],
    [['show', 'c-1', '--version', '9', '--home', home, '--json'], 'card-missing'],
    [['show', 'no-such-card', '--home', home, '--json'], 'card-missing'],
    [['show', 'c-1', '--version', '0', '--home', home, '--json'], 'invalid-argument'],
    [['show', '--home', home, '--json'], 'invalid-argument'],
  ]) {
    const { out, io } = collector();
    const status = await experienceCli(args, { ...io, cwd });
    assert.equal(status, 2, args.join(' '));
    assert.equal(out.length, 1);
    const env = JSON.parse(out[0]);
    assert.equal(env.ok, false);
    assert.equal(env.command, 'experience show');
    assert.equal(env.error.code, code, args.join(' '));
  }
});

test('experience CLI argument validation, exit codes, help and text mode', async () => {
  const home = await makeHome();
  const cwd = await tempDir('af-exp-cli-cwd-');

  {
    const { out, io } = collector();
    const status = await experienceCli(['find', '--home', home, '--json'], { ...io, cwd });
    assert.equal(status, 2);
    assert.equal(JSON.parse(out[0]).error.code, 'invalid-argument');
  }
  {
    const { out, io } = collector();
    const status = await experienceCli(['find', '--query', 'exposure', '--limit', 'abc', '--home', home, '--json'], { ...io, cwd });
    assert.equal(status, 2);
    assert.equal(JSON.parse(out[0]).error.code, 'invalid-argument');
  }
  {
    const { out, io } = collector();
    const status = await experienceCli(['find', '--query', '{bad json', '--home', home, '--json'], { ...io, cwd });
    assert.equal(status, 2);
    assert.equal(JSON.parse(out[0]).error.code, 'invalid-query');
  }
  {
    const { out, io } = collector();
    const status = await experienceCli(['find', '--query', 'exposure', '--limit', '-1', '--home', home, '--json'], { ...io, cwd });
    assert.equal(status, 2);
    assert.equal(JSON.parse(out[0]).error.code, 'invalid-argument');
  }
  {
    const { out, io } = collector();
    const status = await experienceCli(['bogus', '--json'], { ...io, cwd });
    assert.equal(status, 2);
    const env = JSON.parse(out[0]);
    assert.equal(env.ok, false);
    assert.equal(env.error.code, 'invalid-argument');
  }
  {
    /* text mode errors go to err, not stdout, and return exit 2 */
    const { out, err, io } = collector();
    const status = await experienceCli(['find', '--home', home], { ...io, cwd });
    assert.equal(status, 2);
    assert.deepEqual(out, []);
    assert.ok(err.length > 0);
    assert.match(err[0], /invalid-argument|--query/);
  }
  {
    const { out, err, io } = collector();
    const status = await experienceCli(['--help'], { ...io, cwd });
    assert.equal(status, 0);
    assert.ok(out.join('\n').includes('experience find'));
    assert.equal(out.join('\n'), renderHelp('experience'));
    assert.deepEqual(err, []);
  }
  {
    const { out, io } = collector();
    const status = await experienceCli(['find', '--help'], { ...io, cwd });
    assert.equal(status, 0);
    assert.ok(out.join('\n').includes('experience show'));
  }
  {
    const { out, io } = collector();
    const status = await experienceCli([], { ...io, cwd });
    assert.equal(status, 2);
    assert.ok(out.join('\n').includes('openfilm experience'));
  }
  {
    /* text mode find and show are human readable, not JSON */
    const { out, io } = collector();
    const status = await experienceCli(['find', '--query', 'exposure', '--limit', '1', '--home', home], { ...io, cwd });
    assert.equal(status, 0);
    const text = out.join('\n');
    assert.match(text, /c-1@\d/);
    assert.match(text, /text#\d/);
    assert.throws(() => JSON.parse(out[0]));
  }
  {
    const { out, io } = collector();
    const status = await experienceCli(['show', 'c-1', '--version', '2', '--home', home], { ...io, cwd });
    assert.equal(status, 0);
    const text = out.join('\n');
    assert.match(text, /c-1@2/);
    assert.match(text, /exposure balance v2/);
    assert.match(text, /conditions/);
    assert.throws(() => JSON.parse(out[0]));
  }
  {
    /* find with --task and project cwd works without --home */
    const project = await tempDir('af-exp-cli-proj2-');
    await writeFile(join(project, 'film.html'), '<html></html>');
    const homeInProj = join(project, '.film', 'experience');
    await installPackage({
      home: homeInProj,
      manifest: { packageId: 'p2', version: 1, scope: 'public', sources: [src('s2')] },
      cases: [kase('k2', { sourceId: 's2', question: 'needle' })],
      cards: [card('c2', { question: 'needle', supportCaseIds: ['k2'], sourceId: 's2' })],
      now: 1000,
    });
    const { out, io } = collector();
    const status = await experienceCli(['find', '--task', 't17', '--query', 'needle', '--json'], { ...io, cwd: project });
    assert.equal(status, 0);
    assert.equal(JSON.parse(out[0]).data.results[0].card.cardId, 'c2');
  }
});

test('the auto-edit CLI router dispatches experience through experienceCli and receives a numeric exit code', async () => {
  const home = await makeHome();
  const cwd = await tempDir('af-exp-cli-router-');
  const { autoEditCli } = await import('./cli.mjs');
  const out = [];
  const err = [];
  const status = await autoEditCli('experience', ['find', '--query', 'exposure', '--limit', '1', '--home', home, '--json'], { cwd, out: (l) => out.push(l), err: (l) => err.push(l) });
  assert.equal(status, 0);
  assert.deepEqual(err, []);
  assert.equal(out.length, 1);
  const env = JSON.parse(out[0]);
  assert.equal(env.schema, 'openfilm.cli-result/2');
  assert.equal(env.command, 'experience find');
  assert.equal(env.data.results.length, 1);

  const out2 = [];
  const status2 = await autoEditCli('experience', ['bogus', '--json'], { cwd, out: (l) => out2.push(l), err: () => {} });
  assert.equal(status2, 2);
  assert.equal(JSON.parse(out2[0]).error.code, 'invalid-argument');
});
