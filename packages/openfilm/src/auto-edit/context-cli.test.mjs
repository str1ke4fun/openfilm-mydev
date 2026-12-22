import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { filmHtml } from '../film-doc.mjs';
import { sha256Hex } from './core.mjs';
import { ACTIONS, renderHelp } from './command-registry.mjs';
import { contextCli, CONTEXT_CLI_HELP as contextHelpExport } from './context-cli.mjs';

const FILM_VALUE = {
  stage: { w: 320, h: 180 },
  tracks: [{
    clips: [
      { id: 'other', src: 'assets/other.mp4', at: 0, time: [0, 2] },
      { id: 'door', src: 'assets/take.mp4', at: 8, time: [10, 14], speed: 2 },
    ],
  }],
};
const FILM = filmHtml(FILM_VALUE);

async function project(t) {
  const root = await mkdtemp(join(tmpdir(), 'openfilm-context-cli-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'assets'), { recursive: true });
  await mkdir(join(root, '.film'), { recursive: true });
  await mkdir(join(root, 'work'), { recursive: true });
  await writeFile(join(root, 'film.html'), FILM);
  await writeFile(join(root, 'assets', 'take.mp4'), 'take');
  await writeFile(join(root, 'assets', 'other.mp4'), 'other');
  await writeFile(join(root, '.film', 'assets.json'), JSON.stringify({
    version: 1,
    assets: [
      { id: 'a-take', path: 'assets/take.mp4', sha256: 'a'.repeat(64), kind: 'video', duration: 14, role: 'reference', description: 'A door opens slowly' },
      { id: 'a-other', path: 'assets/other.mp4', sha256: 'b'.repeat(64), kind: 'video', duration: 2 },
    ],
  }));
  return root;
}

function capture(cwd) {
  const out = [];
  const err = [];
  return {
    io: { cwd, out: (line) => out.push(line), err: (line) => err.push(line) },
    out, err,
  };
}

function parseEnvelope(out) {
  assert.equal(out.length, 1, `expected one output line, got ${out.length}: ${out.join(' | ')}`);
  return JSON.parse(out[0]);
}

async function tree(dir) {
  /** @type {Record<string, string>} */
  const out = {};
  const walk = async (d) => {
    for (const entry of await readdir(d, { withFileTypes: true })) {
      const abs = join(d, entry.name);
      const rel = relative(dir, abs).split('\\').join('/');
      if (entry.isDirectory()) { out[`${rel}/`] = 'dir'; await walk(abs); } else out[rel] = sha256Hex(await readFile(abs));
    }
  };
  await walk(dir);
  return out;
}

test('context project --json emits one openfilm.context/1 envelope from a nested cwd, and human mode prints the summary', async (t) => {
  const root = await project(t);
  const before = await tree(root);

  const nested = capture(join(root, 'work'));
  const code = await contextCli(['project', '--json'], nested.io);
  assert.equal(code, 0);
  assert.deepEqual(nested.err, []);
  const env = parseEnvelope(nested.out);
  assert.equal(env.schema, 'openfilm.cli-result/2');
  assert.equal(env.command, 'context project');
  assert.equal(env.ok, true);
  assert.equal(env.status, 'ok');
  assert.deepEqual(Object.keys(env).sort(), ['command', 'data', 'nextActions', 'ok', 'schema', 'status', 'warnings']);
  assert.equal(env.data.familySchema, 'openfilm.context/1');
  assert.equal(env.data.schema, 'openfilm.context/1');
  assert.equal(env.data.mode, 'project');
  assert.equal(env.data.projectRoot, root);
  assert.ok(env.data.bytes <= 4096);
  assert.ok(env.data.summary.length > 0);
  assert.equal(env.data.summary.includes('assets/take.mp4'), true);
  assert.ok(Array.isArray(env.nextActions) && env.nextActions.some((a) => a && a.id === 'bind-task'));
  assert.ok(env.nextActions.every((a) => a && ACTIONS[a.id]));

  /* --json accepted anywhere */
  const anywhere = capture(root);
  assert.equal(await contextCli(['--json', 'project'], anywhere.io), 0);
  assert.equal(parseEnvelope(anywhere.out).command, 'context project');

  /* human mode */
  const human = capture(root);
  assert.equal(await contextCli(['project'], human.io), 0);
  assert.equal(human.out.length, 1);
  assert.match(human.out[0], /(^|\n)coverage:/);

  /* paging-specific options are parsed */
  const paged = capture(root);
  assert.equal(await contextCli(['project', '--task', 'tmissing', '--json'], paged.io), 2);
  assert.equal(parseEnvelope(paged.out).error.code, 'task-missing');

  assert.deepEqual(await tree(root), before, 'CLI reads write nothing');
});

test('context material subcommands handle source, timeline and query modes with JSON and human output', async (t) => {
  const root = await project(t);

  const query = capture(root);
  assert.equal(await contextCli(['material', '--query', 'door', '--json'], query.io), 0);
  const qenv = parseEnvelope(query.out);
  assert.equal(qenv.schema, 'openfilm.cli-result/2');
  assert.equal(qenv.data.familySchema, 'openfilm.context/1');
  assert.equal(qenv.command, 'context material');
  assert.equal(qenv.ok, true);
  assert.equal(qenv.data.mode, 'query');
  assert.equal(qenv.data.view, 'material');
  assert.equal(qenv.data.materials[0].ref, 'assets/take.mp4');
  assert.ok(qenv.data.materials[0].hits.some((h) => h.category === 'human-description'));
  assert.ok(qenv.data.materials[0].hits.some((h) => h.category === 'file-name'));

  const humanQuery = capture(root);
  assert.equal(await contextCli(['material', '--query', 'door'], humanQuery.io), 0);
  assert.equal(humanQuery.out.length, 1);
  assert.match(humanQuery.out[0], /^material query "door": 1 shown/);
  assert.match(humanQuery.out[0], /hit human-description/);
  assert.match(humanQuery.out[0], /\ncoverage: /);

  const timeline = capture(root);
  assert.equal(await contextCli(['material', '--timeline', '8:10', '--json'], timeline.io), 0);
  const tenv = parseEnvelope(timeline.out);
  assert.equal(tenv.data.mode, 'timeline');
  assert.equal(tenv.data.materials[0].ref, 'assets/take.mp4');
  assert.deepEqual(tenv.data.materials[0].timelineWindows, [[8, 10]]);

  const source = capture(root);
  assert.equal(await contextCli(['material', '--source', 'assets/take.mp4', '--range', '12:16', '--neighbors', '1', '--json'], source.io), 0);
  const senv = parseEnvelope(source.out);
  assert.equal(senv.data.mode, 'source');
  assert.equal(senv.data.materials[0].ref, 'assets/take.mp4');
  assert.equal(senv.data.materials[0].usage.coveredSec, 2);
  assert.deepEqual(senv.data.materials[0].usage.uncovered, [[14, 16]]);

  /* fields limit the expanded fields and query categories */
  const fields = capture(root);
  assert.equal(await contextCli(['material', '--timeline', '8:10', '--fields', 'frames', '--json'], fields.io), 0);
  assert.deepEqual(parseEnvelope(fields.out).data.coverage.queriedFields, ['frames']);
  const cat = capture(root);
  assert.equal(await contextCli(['material', '--query', 'door', '--fields', 'transcript', '--json'], cat.io), 0);
  assert.equal(parseEnvelope(cat.out).data.coverage.searchCategories[0], 'transcript');
});

test('context argument, range and target errors map to exit 2 envelopes', async (t) => {
  const root = await project(t);
  const cases = [
    { argv: ['frobnicate', '--json'], code: 'invalid-arguments' },
    { argv: ['project', '--bogus', '1', '--json'], code: 'invalid-arguments' },
    { argv: ['project', 'extra', '--json'], code: 'invalid-arguments' },
    { argv: ['project', '--task', '--json'], code: 'invalid-arguments' },
    { argv: ['project', '--budget', 'zero', '--json'], code: 'invalid-arguments' },
    { argv: ['project', '--neighbors', '-1', '--json'], code: 'invalid-arguments' },
    { argv: ['material', '--json'], code: 'invalid-query' },
    { argv: ['material', '--source', 'assets/take.mp4', '--json'], code: 'invalid-query' },
    { argv: ['material', '--timeline', '8:10', '--query', 'door', '--json'], code: 'invalid-query' },
    { argv: ['material', '--timeline', '9:2', '--json'], code: 'invalid-range' },
    { argv: ['material', '--source', 'assets/take.mp4', '--range', 'bad', '--json'], code: 'invalid-range' },
    { argv: ['material', '--query', 'door', '--limit', '0', '--json'], code: 'invalid-arguments' },
    { argv: ['material', '--query', 'door', '--neighbors', 'x', '--json'], code: 'invalid-arguments' },
    { argv: ['material', '--timeline', '8:10', '--fields', 'nonsense', '--json'], code: 'invalid-arguments' },
    { argv: ['material', '--timeline', '8:10', '--target', 'candidate:missing', '--json'], code: 'target-missing' },
    { argv: ['material', '--range', '1:2', '--json'], code: 'invalid-query' },
  ];
  for (const { argv, code: expected } of cases) {
    const c = capture(root);
    const code = await contextCli(argv, c.io);
    assert.equal(code, 2, `exit code for ${argv.join(' ')}`);
    const env = parseEnvelope(c.out);
    assert.equal(env.schema, 'openfilm.cli-result/2');
    assert.equal(env.ok, false);
    assert.equal(env.status, 'error');
    assert.equal(env.error.code, expected, `error code for ${argv.join(' ')}`);
    assert.equal(env.error.exitCode, code, `error.exitCode equals the process exit for ${argv.join(' ')}`);
    assert.ok(env.nextActions.length > 0, `error nextActions for ${argv.join(' ')}`);
    assert.ok(env.nextActions.every((a) => a && ACTIONS[a.id]), `error nextActions registered for ${argv.join(' ')}`);
    assert.equal(c.err.length, 0);
  }

  /* human errors go to err with the code */
  const human = capture(root);
  assert.equal(await contextCli(['material', '--timeline', '9:2'], human.io), 2);
  assert.deepEqual(human.out, []);
  assert.match(human.err[0], /invalid-range/);

  /* help */
  const help = capture(root);
  assert.equal(await contextCli(['--help'], help.io), 0);
  assert.equal(help.out[0], renderHelp('context'));
  const helpSub = capture(root);
  assert.equal(await contextCli(['material', '--help'], helpSub.io), 0);
  assert.equal(helpSub.out[0], renderHelp('context'));
  const helpJson = capture(root);
  assert.equal(await contextCli(['--json', '--help'], helpJson.io), 0);
  const helpEnv = parseEnvelope(helpJson.out);
  assert.equal(helpEnv.schema, 'openfilm.cli-result/2');
  assert.equal(helpEnv.ok, true);
  assert.equal(helpEnv.data.usage, renderHelp('context'));
  assert.equal(helpEnv.data.familySchema, 'openfilm.context/1');
});

test('context material pages by cursor and a stale paging cursor maps to an exit 3 envelope', async (t) => {
  const root = await project(t);
  const before = await tree(root);

  const first = capture(root);
  assert.equal(await contextCli(['material', '--query', 'assets', '--limit', '1', '--json'], first.io), 0);
  const firstEnv = parseEnvelope(first.out);
  assert.equal(firstEnv.data.materials.length, 1);
  assert.equal(firstEnv.data.page.omitted, 1);
  assert.ok(firstEnv.data.page.nextCursor);

  const second = capture(root);
  assert.equal(await contextCli(['material', '--query', 'assets', '--limit', '1', '--cursor', firstEnv.data.page.nextCursor, '--json'], second.io), 0);
  const secondEnv = parseEnvelope(second.out);
  assert.equal(secondEnv.data.materials.length, 1);
  assert.notEqual(secondEnv.data.materials[0].ref, firstEnv.data.materials[0].ref);
  assert.equal(secondEnv.data.page.complete, true);

  /* incompatible cursor resets (still exit 0) with resetReason and a cursor-reset warning */
  const reset = capture(root);
  assert.equal(await contextCli(['material', '--query', 'door', '--limit', '1', '--cursor', firstEnv.data.page.nextCursor, '--json'], reset.io), 0);
  const resetEnv = parseEnvelope(reset.out);
  assert.equal(resetEnv.data.resetReason, 'filter-changed');
  assert.ok(resetEnv.warnings.some((w) => w.code === 'cursor-reset' && w.resetReason === 'filter-changed'));

  assert.deepEqual(await tree(root), before, 'paging reads write nothing');

  /* changed data under a paging cursor is cursor-stale with exit 3 */
  await writeFile(join(root, 'film.html'), filmHtml({ ...FILM_VALUE, stage: { w: 640, h: 360 } }));
  const stale = capture(root);
  const code = await contextCli(['material', '--query', 'assets', '--limit', '1', '--cursor', firstEnv.data.page.nextCursor, '--json'], stale.io);
  assert.equal(code, 3);
  const staleEnv = parseEnvelope(stale.out);
  assert.equal(staleEnv.schema, 'openfilm.cli-result/2');
  assert.equal(staleEnv.command, 'context material');
  assert.equal(staleEnv.ok, false);
  assert.equal(staleEnv.error.code, 'cursor-stale');
  assert.equal(staleEnv.error.exitCode, code);
  assert.equal(staleEnv.status, 'error');
  assert.ok(staleEnv.nextActions.length > 0 && staleEnv.nextActions.every((a) => a && ACTIONS[a.id]));

  const staleHuman = capture(root);
  assert.equal(await contextCli(['material', '--query', 'assets', '--limit', '1', '--cursor', firstEnv.data.page.nextCursor], staleHuman.io), 3);
  assert.match(staleHuman.err[0], /cursor-stale/);
});

test('context material query human output reports categories, counts, zero hits and skip reasons', async (t) => {
  const root = await project(t);
  await writeFile(join(root, 'assets', 'library.json'), JSON.stringify({
    schema: 'openfilm.library/1',
    entries: [
      { id: 'deck', path: 'assets/甲板.mp4', kind: 'video', note: '航母甲板晨光', internalMemo: '未登记的暗号' },
      { id: 'other', path: 'assets/other.mp4', kind: 'video', note: '普通画面' },
    ],
  }));

  const hit = capture(root);
  assert.equal(await contextCli(['material', '--query', '晨光'], hit.io), 0);
  assert.match(hit.out[0], /material query "晨光": 1 shown, 1 matched, 3 registered files, \d+ searchable fields, index=ok/);
  assert.match(hit.out[0], /categories: file-name, human-description, transcript, generation-prompt, model-description/);
  assert.match(hit.out[0], /skipped: assets\/library\.json assets\/甲板\.mp4 assets\/library\.json\.internalMemo \(unsupported-field\)/);

  const hidden = capture(root);
  assert.equal(await contextCli(['material', '--query', '暗号'], hidden.io), 0);
  assert.match(hidden.out[0], /zero hits: the query is valid; results only cover registered fields/);
  assert.match(hidden.out[0], /unsupported-field/);
});


test('context CLI validates --fields per resource, reports byte budgets and byte-unit help', async (t) => {
  const root = await project(t);
  const badProject = capture(root);
  assert.equal(await contextCli(['project', '--fields', 'clipCount,bogus', '--json'], badProject.io), 2);
  const badProjectEnv = parseEnvelope(badProject.out);
  assert.equal(badProjectEnv.error.code, 'invalid-arguments');
  assert.match(badProjectEnv.error.message, /allowed values: .*clipCount/);

  const badMaterial = capture(root);
  assert.equal(await contextCli(['material', '--timeline', '0:2', '--fields', 'id,bogus', '--json'], badMaterial.io), 2);
  const badMaterialEnv = parseEnvelope(badMaterial.out);
  assert.equal(badMaterialEnv.error.code, 'invalid-arguments');
  assert.match(badMaterialEnv.error.message, /id, path/);

  const projected = capture(root);
  assert.equal(await contextCli(['project', '--fields', 'clipCount,tracks', '--budget', '512', '--json'], projected.io), 0);
  const env = parseEnvelope(projected.out);
  assert.equal(env.data.clipCount, 2);
  assert.ok(Array.isArray(env.data.tracks));
  assert.equal('clips' in env.data, false);
  assert.equal('materials' in env.data, false);
  assert.deepEqual(env.data.queriedFields, ['clipCount', 'tracks']);
  assert.deepEqual(env.data.budget, { bytes: 512, unit: 'utf8-bytes', used: env.data.bytes });
  assert.equal(env.data.budgetUnit, 'utf8-bytes');

  const material = capture(root);
  assert.equal(await contextCli(['material', '--query', 'assets', '--fields', 'id,path', '--limit', '1', '--json'], material.io), 0);
  const materialEnv = parseEnvelope(material.out);
  assert.deepEqual(materialEnv.data.queriedFields, ['id', 'path']);
  assert.deepEqual(Object.keys(materialEnv.data.materials[0]).sort(), ['id', 'path']);
  assert.ok(materialEnv.data.page.nextCursor);

  const help = renderHelp('context');
  assert.equal(contextCliHelpText(), help);
  assert.match(help, /UTF-8 bytes/);
  assert.match(help, /Buffer\.byteLength/);
  assert.match(help, /--fields clipCount,tracks/);
});

function contextCliHelpText() {
  // The CLI exposes the same registry-rendered help text it prints for --help.
  // Import lazily through the module-level export path used by the implementation.
  return contextHelpExport;
}
