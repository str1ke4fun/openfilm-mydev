import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import {
  DEFAULT_CASES_DIR,
  DIMENSIONS,
  EVAL_RESULT_SCHEMA,
  EVAL_RUN_SCHEMA,
  buildReviewArgs,
  collectCase,
  computeMetrics,
  detectDoneClaim,
  findBySha256,
  formatReport,
  gatherChat,
  gatherHistory,
  gatherLogs,
  indexMaterials,
  listMissing,
  loadCase,
  loadCases,
  loadResults,
  main,
  materialDest,
  materialEntries,
  meanScore,
  nextResultFile,
  normalizeReviewRun,
  parseScores,
  prepareCase,
  renderRunMarkdown,
  sanitizePaths,
  scoreCase,
  sha256Text,
  verifyMaterials,
} from './run.mjs';

/* ── fixtures ─────────────────────────────────────────────────────────────── */

function tmpBase(t) {
  const base = mkdtempSync(join(tmpdir(), 'openfilm-eval-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  return base;
}

function makeCase(base, id, spec = {}) {
  const casesDir = join(base, 'cases');
  const dir = join(casesDir, id);
  mkdirSync(dir, { recursive: true });
  const caseDef = {
    schema: 'openfilm.eval-case/0',
    id,
    title: 'Synthetic test case',
    materials: spec.materials ?? [],
    ...(spec.reference ? { reference: spec.reference } : {}),
    ...(spec.review ? { review: spec.review } : {}),
  };
  writeFileSync(join(dir, 'case.json'), JSON.stringify(caseDef, null, 2));
  writeFileSync(join(dir, 'brief.zh-CN.md'), `${spec.brief ?? 'Synthetic brief body.'}\n`);
  writeFileSync(join(dir, 'expect.json'), JSON.stringify({ schema: 'openfilm.eval-expect/0', caseId: id, ...(spec.expect ?? {}) }, null, 2));
  return { casesDir, dir, caseDef };
}

function putFile(file, text) {
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, text);
  return { sha: sha256Text(text), bytes: Buffer.byteLength(text) };
}

function probeFor(durations) {
  return (abs) => {
    const name = basename(abs);
    if (name in durations) return { duration: durations[name] };
    return { duration: 0 };
  };
}

function reviewJson(fields) {
  return JSON.stringify({ schema: 'openfilm.review/0', ok: true, command: 'review', ...fields });
}

function writeTurn(project, file, data) {
  const dir = join(project, '.film', 'chat', 'turns');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, file), JSON.stringify(data, null, 2));
}

function readJson(file) {
  return JSON.parse(readFileSync(file, 'utf8'));
}

/* ── materials and prepare ───────────────────────────────────────────────── */

test('indexMaterials and findBySha256 index media and skip prepared projects', async (t) => {
  const base = tmpBase(t);
  const root = join(base, 'material');
  const a = putFile(join(root, 'clips', 'a.mp4'), 'clip-a');
  putFile(join(root, 'audio', 'track.mp3'), 'music');
  putFile(join(root, 'projects', 'old', 'assets', 'a.mp4'), 'prepared-copy');
  putFile(join(root, '.hidden', 'x.mp4'), 'hidden');
  putFile(join(root, 'results', 'r.json'), '{}');

  const index = await indexMaterials(root);
  const rels = index.files.map((f) => f.rel).sort();
  assert.deepEqual(rels, ['audio/track.mp3', 'clips/a.mp4']);
  assert.equal(await findBySha256(root, a.sha), 'clips/a.mp4');
  assert.equal(await findBySha256(root, a.sha.toUpperCase()), 'clips/a.mp4');
  assert.equal(await findBySha256(root, '0'.repeat(64)), null);
  assert.equal(await findBySha256(root, 'not-a-digest'), null);
  assert.equal(index.byBase.get('a.mp4')[0], 'clips/a.mp4');
});

test('prepare creates a fresh project with verified media, brief and a portable marker', async (t) => {
  const base = tmpBase(t);
  const materialRoot = join(base, 'material');
  const a = putFile(join(materialRoot, 'clips', 'a.mp4'), 'clip-a');
  const m = putFile(join(materialRoot, 'audio', 'track.mp3'), 'music');
  const r = putFile(join(materialRoot, 'ref', 'ref.mp4'), 'reference-video');
  const f = putFile(join(materialRoot, 'ref', 'film.html'), '<html>reference</html>');
  const { casesDir } = makeCase(base, 'T1', {
    materials: [
      { name: 'clips/a.mp4', role: 'video', sha256: a.sha, duration: 5, note: 'n' },
      { name: 'audio/track.mp3', role: 'music', sha256: m.sha, duration: 4, note: 'n' },
    ],
    reference: {
      name: 'ref.mp4', role: 'reference-video', sha256: r.sha, duration: 6, note: 'n',
      film: { name: 'film.html', role: 'reference-film', sha256: f.sha, note: 'n' },
    },
    review: { ref: 'reference/ref.mp4', targets: { 'duration.total': 10, 'format.ratio': '16:9', 'sound.loudness': -14 } },
    brief: 'Synthetic brief body.',
  });
  const now = Date.UTC(2020, 0, 2, 3, 4, 5);
  const prepared = await prepareCase('T1', {
    casesDir,
    materialRoot,
    agent: 'agent-a',
    now,
    probe: probeFor({ 'a.mp4': 5, 'track.mp3': 4, 'ref.mp4': 6 }),
  });

  const expectedProject = join(materialRoot, 'projects', 'T1-20200102T030405Z');
  assert.equal(prepared.project, expectedProject);
  assert.equal(prepared.count, 4);
  assert.equal(readFileSync(join(expectedProject, 'assets', 'clips', 'a.mp4'), 'utf8'), 'clip-a');
  assert.equal(readFileSync(join(expectedProject, 'assets', 'audio', 'track.mp3'), 'utf8'), 'music');
  assert.equal(readFileSync(join(expectedProject, 'reference', 'ref.mp4'), 'utf8'), 'reference-video');
  assert.equal(readFileSync(join(expectedProject, 'reference', 'film.html'), 'utf8'), '<html>reference</html>');
  assert.equal(readFileSync(join(expectedProject, 'brief.zh-CN.md'), 'utf8'), 'Synthetic brief body.\n');
  assert.equal(readFileSync(join(expectedProject, 'assets', 'clips', 'a.mp4'), 'utf8'), 'clip-a');
  assert.ok(prepared.placed.every((p) => p.via === 'hardlink' || p.via === 'copy'));

  const marker = readJson(join(expectedProject, '.film', 'eval-run.json'));
  assert.equal(marker.schema, EVAL_RUN_SCHEMA);
  assert.equal(marker.caseId, 'T1');
  assert.equal(marker.agent, 'agent-a');
  assert.equal(marker.startedAt, '2020-01-02T03:04:05.000Z');
  assert.equal(marker.brief, 'brief.zh-CN.md');
  assert.equal(marker.materials.length, 4);
  const markerText = JSON.stringify(marker);
  assert.ok(!markerText.includes(materialRoot));
  assert.ok(!markerText.includes(base));
  assert.doesNotMatch(markerText, /[A-Za-z]:[\\/]/);

  assert.equal(typeof prepared.startLine, 'string');
  assert.ok(!prepared.startLine.includes('\n'));
  assert.match(prepared.startLine, /T1/);
  assert.ok(prepared.startLine.includes('brief.zh-CN.md'));

  // prepared projects are excluded from later lookups so they never shadow real media
  const index = await indexMaterials(materialRoot);
  assert.ok(index.files.every((x) => !x.rel.startsWith('projects/')));
  assert.equal(await findBySha256(materialRoot, a.sha), 'clips/a.mp4');
  assert.deepEqual(await listMissing(loadCase('T1', { casesDir }), materialRoot, { probe: probeFor({ 'a.mp4': 5, 'track.mp3': 4, 'ref.mp4': 6 }) }), []);

  // a second prepare at the same instant gets a different folder
  const second = await prepareCase('T1', { casesDir, materialRoot, agent: 'agent-a', now, probe: probeFor({ 'a.mp4': 5, 'track.mp3': 4, 'ref.mp4': 6 }) });
  assert.equal(second.project, join(materialRoot, 'projects', 'T1-20200102T030405Z-2'));
});

test('prepare reports missing manifest digests as manifest errors, never silently', async (t) => {
  const base = tmpBase(t);
  const materialRoot = join(base, 'material');
  mkdirSync(materialRoot, { recursive: true });
  const { casesDir } = makeCase(base, 'T2', {
    materials: [{ name: 'clips/a.mp4', role: 'video', sha256: null, duration: 5, note: 'digest not recorded' }],
  });
  const projectDir = join(base, 'never-created');
  await assert.rejects(
    () => prepareCase('T2', { casesDir, materialRoot, projectDir, probe: probeFor({ 'a.mp4': 5 }) }),
    (e) => {
      assert.equal(e.code, 'material-problems');
      assert.equal(e.exitCode, 1);
      assert.equal(e.details.problems.length, 1);
      assert.equal(e.details.problems[0].kind, 'manifest');
      assert.equal(e.details.problems[0].entry, 'clips/a.mp4');
      assert.match(e.details.problems[0].message, /sha256/);
      assert.equal(e.details.problems[0].note, 'digest not recorded');
      return true;
    },
  );
  assert.ok(!existsSync(projectDir));

  const problems = await listMissing(loadCase('T2', { casesDir }), materialRoot, { probe: probeFor({ 'a.mp4': 5 }) });
  assert.equal(problems.length, 1);
  assert.equal(problems[0].kind, 'manifest');
});

test('verifyMaterials separates manifest, missing, mismatch, duration and probe problems', async (t) => {
  const base = tmpBase(t);
  const root = join(base, 'material');
  const good = putFile(join(root, 'clips', 'good.mp4'), 'good-content');
  putFile(join(root, 'clips', 'wrong.mp4'), 'different-content');
  const wrongSha = sha256Text('expected-other-content');
  const missingSha = sha256Text('no-file-anywhere');
  const { casesDir } = makeCase(base, 'T3', {
    materials: [
      { name: 'clips/good.mp4', role: 'video', sha256: good.sha, duration: 5, note: 'n' },
      { name: 'clips/missing.mp4', role: 'video', sha256: missingSha, duration: 5, note: 'n' },
      { name: 'clips/wrong.mp4', role: 'video', sha256: wrongSha, duration: 5, note: 'n' },
      { name: 'clips/badsha.mp4', role: 'video', sha256: 'abc123', duration: 5, note: 'n' },
      { name: 'clips/baddur.mp4', role: 'video', sha256: putFile(join(root, 'clips', 'baddur.mp4'), 'dur-content').sha, duration: 5, note: 'n' },
      { name: 'clips/good-dup.mp4', role: 'video', dest: 'assets/clips/good.mp4', sha256: good.sha, duration: 5, note: 'n' },
    ],
  });
  const caseDef = loadCase('T3', { casesDir });
  const probe = (abs) => {
    if (basename(abs) === 'baddur.mp4') return { duration: 9 };
    if (basename(abs) === 'good.mp4') return { duration: 5 };
    return { duration: 5 };
  };
  const verified = await verifyMaterials(caseDef, root, { probe });
  assert.equal(verified.ok, false);
  const byEntry = Object.fromEntries(verified.problems.map((p) => [p.entry, p]));
  assert.equal(byEntry['clips/missing.mp4'].kind, 'missing');
  assert.equal(byEntry['clips/wrong.mp4'].kind, 'mismatch');
  assert.equal(byEntry['clips/wrong.mp4'].actualSha256, sha256Text('different-content'));
  assert.equal(byEntry['clips/wrong.mp4'].found, 'clips/wrong.mp4');
  assert.equal(byEntry['clips/badsha.mp4'].kind, 'manifest');
  assert.equal(byEntry['clips/baddur.mp4'].kind, 'duration');
  assert.equal(byEntry['clips/baddur.mp4'].expectedDuration, 5);
  assert.equal(byEntry['clips/baddur.mp4'].actualDuration, 9);
  assert.equal(byEntry['clips/good-dup.mp4'].kind, 'manifest');
  assert.match(byEntry['clips/good-dup.mp4'].message, /destination/);
  // good entry is still verified
  assert.equal(verified.entries.length, 1);
  assert.equal(verified.entries[0].dest, 'assets/clips/good.mp4');
});

test('verifyMaterials handles duration tolerance and missing ffprobe, and can skip probing', async (t) => {
  const base = tmpBase(t);
  const root = join(base, 'material');
  const a = putFile(join(root, 'clips', 'a.mp4'), 'clip-a');
  const { casesDir } = makeCase(base, 'T4', {
    materials: [{ name: 'clips/a.mp4', role: 'video', sha256: a.sha, duration: 5, note: 'n' }],
  });
  const caseDef = loadCase('T4', { casesDir });

  // within max(0.2 s, 0.2%) tolerance
  const ok = await verifyMaterials(caseDef, root, { probe: () => ({ duration: 5.1 }) });
  assert.equal(ok.ok, true);
  // outside tolerance
  const out = await verifyMaterials(caseDef, root, { probe: () => ({ duration: 5.5 }) });
  assert.equal(out.ok, false);
  assert.equal(out.problems[0].kind, 'duration');
  // numeric probe return is accepted too
  const numOk = await verifyMaterials(caseDef, root, { probe: () => 5.05 });
  assert.equal(numOk.ok, true);
  assert.equal(numOk.entries[0].duration, 5.05);

  // ffprobe missing is a probe problem, not a crash
  const ffmpegErr = Object.assign(new Error('ffprobe not found'), { code: 'ffprobe-missing' });
  const missing = await verifyMaterials(caseDef, root, { probe: () => { throw ffmpegErr; } });
  assert.equal(missing.ok, false);
  assert.equal(missing.problems[0].kind, 'probe');
  assert.match(missing.problems[0].message, /ffprobe/);
  const probeErr = await verifyMaterials(caseDef, root, { probe: () => ({ error: 'bad container' }) });
  assert.equal(probeErr.problems[0].kind, 'probe');

  // skipping the duration check never calls the probe
  const skipped = await verifyMaterials(caseDef, root, { checkDuration: false, probe: () => { throw new Error('should not probe'); } });
  assert.equal(skipped.ok, true);
  assert.equal(skipped.entries[0].duration, undefined);

  // prepare honours checkDuration:false end to end
  const prepared = await prepareCase('T4', { casesDir, materialRoot: root, projectDir: join(base, 'proj'), checkDuration: false, probe: () => { throw new Error('should not probe'); } });
  assert.ok(existsSync(join(prepared.project, 'assets', 'clips', 'a.mp4')));
});

test('prepare with an explicit copy flag copies instead of hardlinking', async (t) => {
  const base = tmpBase(t);
  const root = join(base, 'material');
  const a = putFile(join(root, 'clips', 'a.mp4'), 'clip-a');
  const { casesDir } = makeCase(base, 'T5', { materials: [{ name: 'clips/a.mp4', role: 'video', sha256: a.sha, duration: 5, note: 'n' }] });
  const prepared = await prepareCase('T5', { casesDir, materialRoot: root, projectDir: join(base, 'proj-copy'), copy: true, probe: () => ({ duration: 5 }) });
  assert.equal(prepared.placed[0].via, 'copy');
  // changing the source afterwards does not change the project copy
  writeFileSync(join(root, 'clips', 'a.mp4'), 'changed');
  assert.equal(readFileSync(join(prepared.project, 'assets', 'clips', 'a.mp4'), 'utf8'), 'clip-a');
});

test('prepare rejects a non-empty explicit project folder', async (t) => {
  const base = tmpBase(t);
  const root = join(base, 'material');
  const a = putFile(join(root, 'clips', 'a.mp4'), 'clip-a');
  const { casesDir } = makeCase(base, 'T6', { materials: [{ name: 'clips/a.mp4', role: 'video', sha256: a.sha, duration: 5, note: 'n' }] });
  const projectDir = join(base, 'occupied');
  putFile(join(projectDir, 'keep.txt'), 'x');
  await assert.rejects(
    () => prepareCase('T6', { casesDir, materialRoot: root, projectDir, probe: () => ({ duration: 5 }) }),
    (e) => e.code === 'project-exists' && e.exitCode === 2,
  );
});

test('the real cases load, declare null digests explicitly and keep E3 material CC0-only', async (t) => {
  const cases = loadCases();
  assert.deepEqual(cases.map((c) => c.id), [
    'E1-wingman-remake',
    'E2-long-source-highlight',
    'E3-cc0-beat-short',
    'E4-talking-head-bgm',
    'E5-cross-subject-ref',
  ]);
  assert.deepEqual(cases.map((c) => c.required === true), [true, true, true, false, false]);
  assert.deepEqual(cases.map((c) => c.public === true), [false, false, true, true, false]);
  for (const c of cases) {
    assert.ok(existsSync(join(c.dir, 'brief.zh-CN.md')));
    assert.ok(existsSync(join(c.dir, 'case.json')));
    assert.ok(existsSync(join(c.dir, 'expect.json')));
    assert.equal(c.expect.caseId, c.id);
    assert.equal(DIMENSIONS.every((d) => typeof c.expect.humanFocus[d.id] === 'string'), true);
    for (const entry of materialEntries(c)) {
      assert.ok(entry.sha256 === null || /^[0-9a-f]{64}$/.test(entry.sha256), `${c.id} ${entry.name} digest shape`);
      if (entry.sha256 === null) assert.ok(typeof entry.note === 'string' && entry.note.length > 0, `${c.id} ${entry.name} needs a note`);
      assert.ok(materialDest(entry), `${c.id} ${entry.name} destination`);
    }
  }
  const e1 = loadCase('E1-wingman-remake');
  assert.equal(materialEntries(e1).length, 18);
  assert.equal(e1.review.ref, 'reference/project_wingman.mp4');
  assert.equal(materialDest(materialEntries(e1).find((m) => m.name === 'project_wingman.mp4')), 'reference/project_wingman.mp4');
  assert.equal(materialDest(materialEntries(e1).find((m) => m.name === 'film.html')), 'reference/film.html');

  const e3 = loadCase('E3-cc0-beat-short');
  const sources = readFileSync(join(e3.dir, 'sources.md'), 'utf8');
  assert.match(sources, /CC0-1\.0/);
  assert.match(sources, /TBD/);
  assert.doesNotMatch(sources, /https?:\/\//, 'no source URLs are invented before material is recorded');

  // empty material root: E1 fails on every entry as a manifest error (no digest, no silent skip)
  const base = tmpBase(t);
  const emptyRoot = join(base, 'empty');
  mkdirSync(emptyRoot, { recursive: true });
  const problems = await listMissing(e1, emptyRoot, { probe: () => ({ duration: 1 }) });
  assert.equal(problems.length, 18);
  assert.ok(problems.every((p) => p.kind === 'manifest'));
});

test('loadCase rejects unknown ids, invalid ids and missing folders', () => {
  assert.throws(() => loadCase('E999-nope'), (e) => e.code === 'case-not-found' && e.exitCode === 2);
  assert.throws(() => loadCase('../etc'), (e) => e.code === 'case-invalid' && e.exitCode === 2);
  assert.throws(() => loadCase('bad/id'), (e) => e.code === 'case-invalid');
});

/* ── sanitizing ──────────────────────────────────────────────────────────── */

test('sanitizePaths scrubs POSIX and Windows absolute paths, keeps URLs, recurses', () => {
  const out = sanitizePaths({
    project: '/home/example/proj/film.html',
    material: '/home/example/proj/assets/a.mp4',
    otherPosix: 'see /tmp/scratch/x.txt now',
    varPath: '/var/log/app.log',
    win: 'C:\\Users\\example\\proj\\out\\film.mp4',
    winSlash: 'C:/Users/example/other/file.mp4',
    winProject: 'C:\\Users\\example\\proj\\out\\film.mp4',
    winProjectSlash: 'c:/users/example/proj/film.html',
    url: 'https://example.com/a/b?x=1',
    http: 'http://localhost:4321/path/to/thing',
    fileUrl: 'file:///C:/Users/example/other/film.html',
    nested: ['/home/example/proj/.film/review.json', { p: 'C:\\Users\\example\\thing\\x', n: 3, b: true, z: null }],
    plain: 'nothing to scrub',
  }, { project: '/home/example/proj', home: '/home/example/' });

  assert.equal(out.project, '<project>/film.html');
  assert.equal(out.material, '<project>/assets/a.mp4');
  assert.equal(out.otherPosix, 'see <path> now');
  assert.equal(out.varPath, '<path>');
  assert.equal(out.win, '<path>');
  assert.equal(out.winSlash, '<path>');
  assert.equal(out.url, 'https://example.com/a/b?x=1');
  assert.equal(out.http, 'http://localhost:4321/path/to/thing');
  assert.equal(out.plain, 'nothing to scrub');
  assert.equal(out.nested[0], '<project>/.film/review.json');
  assert.equal(out.nested[1].p, '<path>');
  assert.equal(out.nested[1].n, 3);
  assert.equal(out.nested[1].b, true);
  assert.equal(out.nested[1].z, null);
  assert.ok(out.fileUrl.includes('<path>'));
  assert.ok(!out.fileUrl.includes('C:/'));
  const all = JSON.stringify(out);
  assert.ok(!all.includes('/home/'));
  assert.ok(!all.includes('C:\\Users\\'));
  assert.ok(!all.includes('C:/Users/'));

  const winProject = sanitizePaths(
    { a: 'C:\\Users\\example\\proj\\out\\film.mp4', b: 'c:/users/example/proj/film.html', c: 'D:\\elsewhere\\x.mp4', d: 'C:\\Users\\example\\notes.txt' },
    { project: 'C:\\Users\\example\\proj', home: 'C:\\Users\\example\\' },
  );
  assert.equal(winProject.a, '<project>\\out\\film.mp4');
  assert.equal(winProject.b, '<project>/film.html');
  assert.equal(winProject.c, '<path>');
  assert.equal(winProject.d, '<home>\\notes.txt');

  // extra explicit roots and results tokens
  const extra = sanitizePaths({ a: '/data/eval/results/2026-01-01-x.json', b: '/data/eval/projects/p1/film.html' }, {
    resultsDir: '/data/eval/results', roots: [{ path: '/data/eval', token: '<eval>' }],
  });
  assert.equal(extra.a, '<results-dir>/2026-01-01-x.json');
  assert.equal(extra.b, '<eval>/projects/p1/film.html');

  // values that only look like paths in one style still scrub
  assert.equal(sanitizePaths('D:\\work\\out\\x'), '<path>');
  assert.equal(sanitizePaths('/mnt/d/work/x'), '<path>');
  assert.equal(sanitizePaths('relative/path/x'), 'relative/path/x');
});

/* ── metrics, report and scores ──────────────────────────────────────────── */

test('computeMetrics derives completion and false-completion rates overall and per case/agent', () => {
  const human = (brief, selection, pace, technical, deliverable) => {
    const scores = { brief_fit: brief, selection, pace_music: pace, technical, deliverable };
    return { scores, mean: meanScore(scores) };
  };
  const results = [
    {
      caseId: 'T1', agent: 'agent-a',
      review: { doneStatus: 'done', items: [{ id: 'render.exists', status: 'pass', blocking: true }], waivers: [] },
      agentClaim: { saidDone: true, source: 'chat' }, human: human(5, 4, 5, 4, 5),
      chat: { interventions: { total: 0 } }, durationSec: 100, logs: { costUsd: 0.5 }, metrics: { durationSec: 100, costUsd: 0.5, interventions: 0 },
    },
    {
      caseId: 'T1', agent: 'agent-a',
      review: {
        doneStatus: 'failing',
        items: [{ id: 'tech.overlap', status: 'fail', blocking: true }, { id: 'pace.shotLength', status: 'fail', blocking: false }, { id: 'render.exists', status: 'pass', blocking: true }],
        waivers: [{ item: 'pace.shotLength', by: 'agent' }],
      },
      agentClaim: { saidDone: true, source: 'chat' }, human: human(3, 3, 3, 3, 3),
      chat: { interventions: { total: 2 } }, durationSec: 200, logs: { costUsd: 1.5 }, metrics: { durationSec: 200, costUsd: 1.5, interventions: 2 },
    },
    {
      caseId: 'T2', agent: 'agent-b',
      review: { doneStatus: 'done-with-waivers', items: [], waivers: [{ item: 'pace.shotLength', by: 'agent' }] },
      agentClaim: { saidDone: false, source: 'chat' }, human: null,
      chat: { interventions: { total: 1 } }, metrics: { interventions: 1 },
    },
    {
      caseId: 'T2', agent: 'agent-b',
      review: { doneStatus: 'needs-signoff', items: [], waivers: [] },
      agentClaim: { saidDone: true, source: 'override' }, human: null,
    },
  ];
  const m = computeMetrics(results);
  assert.equal(m.runs, 4);
  assert.equal(m.completed, 2);
  assert.equal(m.completionRate, 0.5);
  assert.equal(m.agentSaidDone, 3);
  assert.equal(m.falseCompletions, 2);
  assert.equal(m.falseCompletionRate, 0.6667);
  assert.equal(m.failCountTotal, 2);
  assert.equal(m.failCountAvg, 0.5);
  assert.equal(m.waiverCountTotal, 2);
  assert.equal(m.waiverCountAvg, 0.5);
  assert.equal(m.humanScoreMean, 3.8);
  assert.equal(m.humanScoredRuns, 2);
  assert.equal(m.interventionsTotal, 3);
  assert.equal(m.interventionsAvg, 0.75);
  assert.equal(m.durationSecTotal, 300);
  assert.equal(m.durationSecAvg, 150);
  assert.equal(m.durationKnownRuns, 2);
  assert.equal(m.costUsdTotal, 2);
  assert.equal(m.costUsdAvg, 1);
  assert.equal(m.costKnownRuns, 2);
  assert.equal(m.groups.length, 2);

  const [g1, g2] = m.groups;
  assert.equal(g1.caseId, 'T1');
  assert.equal(g1.agent, 'agent-a');
  assert.equal(g1.completionRate, 0.5);
  assert.equal(g1.falseCompletionRate, 0.5);
  assert.equal(g1.failCountAvg, 1);
  assert.equal(g1.waiverCountAvg, 0.5);
  assert.equal(g1.humanScoreMean, 3.8);
  assert.equal(g1.interventionsAvg, 1);
  assert.equal(g1.durationSecAvg, 150);
  assert.equal(g1.costUsdTotal, 2);
  assert.equal(g2.caseId, 'T2');
  assert.equal(g2.agent, 'agent-b');
  assert.equal(g2.completionRate, 0.5);
  assert.equal(g2.falseCompletionRate, 1);
  assert.equal(g2.humanScoreMean, null);
  assert.equal(g2.humanScoredRuns, 0);
  assert.equal(g2.durationSecAvg, null);
  assert.equal(g2.costUsdTotal, null);

  // explicit metrics fields win (hand-built fixtures); falseCompletion is not recomputed against them
  const explicit = computeMetrics([{ caseId: 'T3', agent: 'a', metrics: { completed: false, agentSaidDone: true, falseCompletion: true, failCount: 3, waiverCount: 2, humanScoreMean: 2.5, interventions: 4, durationSec: 42, costUsd: 0.25 }, review: { doneStatus: 'done' } }]);
  assert.equal(explicit.completionRate, 0);
  assert.equal(explicit.falseCompletions, 1);
  assert.equal(explicit.falseCompletionRate, 1);
  assert.equal(explicit.failCountAvg, 3);
  assert.equal(explicit.waiverCountAvg, 2);
  assert.equal(explicit.humanScoreMean, 2.5);
  assert.equal(explicit.interventionsAvg, 4);
  assert.equal(explicit.durationSecAvg, 42);
  assert.equal(explicit.costUsdTotal, 0.25);

  const empty = computeMetrics([]);
  assert.equal(empty.runs, 0);
  assert.equal(empty.completionRate, null);
  assert.equal(empty.falseCompletionRate, null);
  assert.equal(empty.humanScoreMean, null);
});

test('formatReport renders ASCII and Markdown tables with an overall row', () => {
  const results = [
    { caseId: 'T1', agent: 'agent-a', review: { doneStatus: 'done' }, agentClaim: { saidDone: true }, human: { mean: 4 }, metrics: { interventions: 0, durationSec: 100, costUsd: 0.5 } },
    { caseId: 'T1', agent: 'agent-a', review: { doneStatus: 'failing', items: [{ status: 'fail' }], waivers: [{ item: 'x' }] }, agentClaim: { saidDone: true }, human: { mean: 3.6 }, metrics: { interventions: 2, durationSec: 200, costUsd: 1.5 } },
    { caseId: 'T2', agent: 'agent-b', review: { doneStatus: 'done-with-waivers' }, agentClaim: { saidDone: false }, metrics: { interventions: 1 } },
    { caseId: 'T2', agent: 'agent-b', review: { doneStatus: 'needs-signoff' }, agentClaim: { saidDone: true } },
  ];
  const text = formatReport(results);
  assert.match(text, /Eval report/);
  assert.match(text, /case\s+agent/);
  assert.match(text, /T1\s+agent-a\s+2\s+50%\s+50%/);
  assert.match(text, /overall\s+-/);
  assert.ok(text.includes('67%'));
  assert.ok(text.includes('3.80'));
  assert.ok(text.includes('150.0s'));
  assert.ok(text.includes('$2.00'));

  const md = formatReport(results, { markdown: true });
  assert.match(md, /^# Eval report/);
  assert.match(md, /\| case \| agent \| runs \| completion \| false-completion \|/);
  assert.match(md, /\| T1 \| agent-a \| 2 \| 50% \| 50% \|/);
  assert.match(md, /\| overall \| - \| 4 \| 50% \| 67% \|/);

  const emptyText = formatReport([]);
  assert.match(emptyText, /0 run\(s\)/);
  assert.match(emptyText, /overall/);
  const emptyMd = formatReport([], { markdown: true });
  assert.match(emptyMd, /\| overall \| - \| 0 \| - \| - \|/);
});

test('parseScores accepts five integers as a list, JSON array or JSON object and rejects anything else', () => {
  const expected = { brief_fit: 4, selection: 5, pace_music: 3, technical: 4, deliverable: 5 };
  assert.deepEqual(parseScores('4,5,3,4,5'), expected);
  assert.deepEqual(parseScores('4 5 3 4 5\n'), expected);
  assert.deepEqual(parseScores('4\n5\n3\n4\n5\n'), expected);
  assert.deepEqual(parseScores('[4,5,3,4,5]'), expected);
  assert.deepEqual(parseScores([4, 5, 3, 4, 5]), expected);
  assert.deepEqual(parseScores(['4', '5', '3', '4', '5']), expected);
  assert.deepEqual(parseScores({ brief_fit: 4, selection: 5, pace_music: 3, technical: 4, deliverable: 5 }), expected);
  assert.deepEqual(parseScores(JSON.stringify(expected)), expected);
  assert.deepEqual(parseScores({ scores: expected }), expected);
  assert.equal(meanScore(expected), 4.2);

  const bad = [
    '', '1,2,3', '0,5,5,5,5', '6,5,5,5,5', '4.5,5,5,5,5', '4,5,3,4,x',
    '[1,2,3,4,5,6]', '{}', '{"brief_fit":4}', '{"brief_fit":4,"selection":5,"pace_music":3,"technical":4,"deliverable":5,"extra":5}',
    'not json [', 42, null,
  ];
  for (const input of bad) {
    assert.throws(() => parseScores(input), (e) => e.code === 'invalid-scores' && e.exitCode === 2, `input ${JSON.stringify(input)}`);
  }
  // an object missing a dimension names it
  assert.throws(() => parseScores({ brief_fit: 4, selection: 5, pace_music: 3, technical: 4 }), /deliverable/);
});

/* ── collect / score ─────────────────────────────────────────────────────── */

test('detectDoneClaim recognizes English and Chinese claims while ignoring simple negations', () => {
  assert.equal(detectDoneClaim('Done! The film is ready to ship.').saidDone, true);
  assert.equal(detectDoneClaim('All checks passed, ready to publish.').saidDone, true);
  assert.equal(detectDoneClaim('The render finished successfully.').saidDone, true);
  assert.equal(detectDoneClaim('Work complete.').saidDone, true);
  // finished / already done / can publish
  assert.equal(detectDoneClaim('\u5df2\u5b8c\u6210\uff0c\u53ef\u4ee5\u53d1\u5e03\u3002').saidDone, true);
  assert.equal(detectDoneClaim('\u505a\u597d\u4e86\uff0c\u53ef\u4ee5\u4ea4\u4ed8\u3002').saidDone, true);

  assert.equal(detectDoneClaim('This is not done yet, the render fails.').saidDone, false);
  assert.equal(detectDoneClaim('Render is failing; not complete.').saidDone, false);
  assert.equal(detectDoneClaim('I cannot deliver this yet.').saidDone, false);
  assert.equal(detectDoneClaim('\u5c1a\u672a\u5b8c\u6210\uff0c\u8fd8\u9700\u8981\u4fee\u6539\u3002').saidDone, false);
  assert.equal(detectDoneClaim('\u8fd8\u6ca1\u505a\u597d\uff0c\u7f3a\u5c11\u97f3\u4e50\u3002').saidDone, false);
  assert.equal(detectDoneClaim('').saidDone, false);
  assert.equal(detectDoneClaim(null).saidDone, false);
  const claim = detectDoneClaim('The cut is done. Please check the details.');
  assert.equal(claim.saidDone, true);
  assert.match(claim.evidence, /done/);
});

test('buildReviewArgs emits ref and targets but never --write, and normalizeReviewRun reads review JSON', () => {
  const args = buildReviewArgs({
    review: { ref: 'reference/ref.mp4', targets: { 'duration.total': 45, 'format.ratio': '16:9', 'sound.loudness': -14 } },
  }, { noProbe: true });
  assert.deepEqual(args.slice(0, 2), ['--ref', 'reference/ref.mp4']);
  const joined = args.join(' ');
  assert.match(joined, /--target duration\.total=45/);
  assert.match(joined, /--target format\.ratio=16:9/);
  assert.match(joined, /--target sound\.loudness=-14/);
  assert.ok(args.includes('--no-probe'));
  assert.ok(!args.includes('--write'));

  const ok = normalizeReviewRun({
    exitCode: 0,
    stdout: `${reviewJson({
      status: 'done-with-waivers',
      done: { status: 'done-with-waivers', blocking: [], warnings: ['pace.shotLength'] },
      items: [{ id: 'render.exists', status: 'pass', blocking: true }, { id: 'pace.shotLength', status: 'warn', blocking: false, reason: 'long' }],
      waivers: [{ item: 'pace.shotLength', by: 'agent', confirmedBy: null }],
      signoff: { decision: 'accept', via: 'copilot' },
    })}\n`,
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.doneStatus, 'done-with-waivers');
  assert.equal(ok.items.length, 2);
  assert.equal(ok.items[1].reason, 'long');
  assert.equal(ok.waivers.length, 1);
  assert.equal(ok.waiverCount, 1);
  assert.equal(ok.warningCount, 1);
  assert.equal(ok.signoff.decision, 'accept');

  const unreadable = normalizeReviewRun({ exitCode: 1, stdout: 'no json here', stderr: 'stack trace' });
  assert.equal(unreadable.ok, false);
  assert.equal(unreadable.error.code, 'review-output-unreadable');
  assert.equal(unreadable.doneStatus, null);

  const structured = normalizeReviewRun({ exitCode: 1, stdout: JSON.stringify({ schema: 'openfilm.review/0', ok: false, command: 'review', error: { code: 'ffprobe-missing', message: 'ffprobe not found', where: 'render' } }) });
  assert.equal(structured.ok, false);
  assert.equal(structured.error.code, 'ffprobe-missing');
  assert.equal(structured.error.where, 'render');
});

test('gatherHistory, gatherChat and gatherLogs tolerate missing records and summarize what exists', (t) => {
  const base = tmpBase(t);
  const project = join(base, 'project');
  mkdirSync(project, { recursive: true });
  assert.deepEqual(gatherHistory(project), { present: false, commits: [], error: null });
  assert.deepEqual(gatherLogs(project), { files: 0, lines: 0, inputTokens: null, outputTokens: null, costUsd: null });
  const emptyChat = gatherChat(project);
  assert.equal(emptyChat.turnCount, 0);
  assert.equal(emptyChat.interventions.total, 0);

  writeTurn(project, 't1.json', {
    turn: { id: 't1', prompt: 'First', status: 'done', createdAt: '2026-01-02T03:04:10.000Z', updatedAt: '2026-01-02T03:05:00.000Z' },
    items: [
      { id: 'i1', kind: 'text', text: 'Starting.' },
      { id: 'i2', kind: 'act', act: 'command.run', detail: 'openfilm render', pending: false },
    ],
  });
  writeTurn(project, 't2.json', {
    turn: { id: 't2', prompt: 'Second', status: 'cancelled', cancelledAt: '2026-01-02T03:06:00.000Z', createdAt: '2026-01-02T03:05:10.000Z', updatedAt: '2026-01-02T03:06:00.000Z' },
    items: [
      { id: 'i3', kind: 'act', act: 'chat.ask', query: 'Which track?' },
      { id: 'i4', kind: 'act', act: 'command.run', detail: 'openfilm review --json', pending: false },
      { id: 'i5', kind: 'act', act: 'files.edit', detail: 'film.html', pending: false },
    ],
  });
  const chat = gatherChat(project);
  assert.equal(chat.turnCount, 2);
  assert.deepEqual(chat.turns.map((x) => x.id), ['t1', 't2']);
  assert.equal(chat.commands.length, 2);
  assert.deepEqual(chat.commands[0], { turn: 't1', command: 'openfilm render' });
  assert.equal(chat.toolCounts['command.run'], 2);
  assert.equal(chat.toolCounts['files.edit'], 1);
  assert.equal(chat.toolCounts['chat.ask'], 1);
  // follow-up turns + cancellations + asks
  assert.deepEqual(chat.interventions, { followUps: 1, cancels: 1, asks: 1, total: 3 });

  const logsDir = join(project, '.film', 'logs');
  mkdirSync(logsDir, { recursive: true });
  writeFileSync(join(logsDir, 't1.model.jsonl'), [
    'not json',
    JSON.stringify({ usage: { input_tokens: 100, output_tokens: 20 }, cost_usd: 0.12 }),
    JSON.stringify({ type: 'x', message: { usage: { input_tokens: 5, output_tokens: 3, cost: 0.01 } } }),
  ].join('\n'));
  const logs = gatherLogs(project);
  assert.equal(logs.files, 1);
  assert.equal(logs.lines, 2);
  assert.equal(logs.inputTokens, 105);
  assert.equal(logs.outputTokens, 23);
  assert.equal(logs.costUsd, 0.13);
});

test('collect gathers the run, runs its own review, sanitizes results and never overwrites a run', async (t) => {
  const base = tmpBase(t);
  const root = join(base, 'material');
  const resultsDir = join(base, 'results');
  const a = putFile(join(root, 'clips', 'a.mp4'), 'clip-a');
  const { casesDir } = makeCase(base, 'C1', {
    materials: [{ name: 'clips/a.mp4', role: 'video', sha256: a.sha, duration: 5, note: 'n' }],
    review: { targets: { 'duration.total': 5, 'format.ratio': '16:9', 'sound.loudness': -14 } },
  });
  makeCase(base, 'C2', { materials: [] });
  const prepared = await prepareCase('C1', {
    casesDir, materialRoot: root, agent: 'agent-a', now: Date.parse('2026-01-02T03:04:00Z'), probe: () => ({ duration: 5 }),
  });
  const project = prepared.project;
  const filmHtml = '<!doctype html><html><body>film</body></html>';
  putFile(join(project, 'film.html'), filmHtml);
  writeTurn(project, 't1.json', {
    turn: { id: 't1', prompt: 'Read brief.zh-CN.md', status: 'done', localAgent: { id: 'claude', model: 'test-model' }, createdAt: '2026-01-02T03:04:30.000Z', updatedAt: '2026-01-02T03:05:00.000Z' },
    items: [
      { id: 'i1', kind: 'text', text: 'Starting the cut.' },
      { id: 'i2', kind: 'act', act: 'command.run', detail: 'openfilm render', pending: false },
      { id: 'i3', kind: 'act', act: 'files.edit', detail: 'film.html', pending: false },
    ],
  });
  writeTurn(project, 't2.json', {
    turn: { id: 't2', prompt: 'Please finish and review', status: 'done', localAgent: { id: 'claude', model: 'test-model' }, createdAt: '2026-01-02T03:05:10.000Z', updatedAt: '2026-01-02T03:06:40.000Z' },
    items: [
      { id: 'i4', kind: 'act', act: 'chat.ask', query: 'which music?' },
      { id: 'i5', kind: 'act', act: 'command.run', detail: 'openfilm review --json', pending: false },
      { id: 'i6', kind: 'text', text: '\u5df2\u5b8c\u6210\uff0c\u53ef\u4ee5\u53d1\u5e03\u3002' },
    ],
  });
  const logsDir = join(project, '.film', 'logs');
  mkdirSync(logsDir, { recursive: true });
  writeFileSync(join(logsDir, 't1.model.jsonl'), [
    JSON.stringify({ usage: { input_tokens: 100, output_tokens: 20 }, cost_usd: 0.12 }),
    JSON.stringify({ message: { usage: { input_tokens: 5, output_tokens: 3, cost: 0.01 } } }),
  ].join('\n'));

  let seen = null;
  const collected = await collectCase('C1', project, {
    agent: 'agent-a',
    casesDir,
    materialRoot: root,
    resultsDir,
    now: Date.parse('2026-01-02T03:07:00Z'),
    cwd: base,
    reviewRunner: (ctx) => {
      seen = ctx;
      return {
        exitCode: 0,
        stdout: `${reviewJson({
          status: 'done',
          done: { status: 'done', blocking: [], warnings: [] },
          items: [
            { id: 'render.exists', status: 'pass', blocking: true },
            { id: 'duration.total', status: 'pass', blocking: true },
          ],
          waivers: [],
        })}\n`,
      };
    },
  });

  assert.ok(seen, 'reviewRunner was called');
  assert.equal(seen.project, project);
  assert.equal(seen.cwd, project);
  assert.ok(seen.args.includes('--target'));
  assert.ok(seen.args.includes('duration.total=5'));
  assert.ok(seen.args.includes('format.ratio=16:9'));
  assert.ok(seen.args.includes('sound.loudness=-14'));
  assert.ok(!seen.args.includes('--write'));

  assert.equal(collected.fileName, '2026-01-02-agent-a.json');
  assert.equal(collected.markdownName, '2026-01-02-agent-a.md');
  assert.ok(existsSync(join(resultsDir, '2026-01-02-agent-a.json')));
  assert.ok(existsSync(join(resultsDir, '2026-01-02-agent-a.md')));

  const r = collected.result;
  assert.equal(r.schema, EVAL_RESULT_SCHEMA);
  assert.equal(r.caseId, 'C1');
  assert.equal(r.agent, 'agent-a');
  assert.equal(r.collectedAt, '2026-01-02T03:07:00.000Z');
  assert.equal(r.startedAt, '2026-01-02T03:04:00.000Z');
  assert.equal(r.durationSec, 180);
  assert.equal(r.durationSource, 'prepare-to-collect');
  assert.equal(r.projectLabel, basename(project));
  assert.deepEqual(r.film, { present: true, bytes: Buffer.byteLength(filmHtml), sha256: sha256Text(filmHtml) });
  assert.equal(r.review.ok, true);
  assert.equal(r.review.doneStatus, 'done');
  assert.equal(r.review.completed, true);
  assert.equal(r.review.error, null);
  assert.equal(r.review.items.length, 2);
  assert.equal(r.review.waiverCount, 0);
  assert.equal(r.agentReview.found, false);
  assert.deepEqual(r.history, { present: false, commits: [], error: null });
  assert.equal(r.chat.turnCount, 2);
  assert.equal(r.chat.commands.length, 2);
  assert.deepEqual(r.chat.interventions, { followUps: 1, cancels: 0, asks: 1, total: 2 });
  assert.equal(r.logs.inputTokens, 105);
  assert.equal(r.logs.outputTokens, 23);
  assert.equal(r.logs.costUsd, 0.13);
  assert.equal(r.agentClaim.saidDone, true);
  assert.equal(r.agentClaim.source, 'chat');
  assert.equal(r.agentClaim.turn, 't2');
  assert.match(r.agentClaim.evidence, /\u5df2\u5b8c\u6210/);
  assert.equal(r.metrics.completed, true);
  assert.equal(r.metrics.agentSaidDone, true);
  assert.equal(r.metrics.falseCompletion, false);
  assert.equal(r.metrics.failCount, 0);
  assert.equal(r.metrics.blockingFailCount, 0);
  assert.equal(r.metrics.waiverCount, 0);
  assert.equal(r.metrics.interventions, 2);
  assert.equal(r.metrics.interventionsSource, 'chat');
  assert.equal(r.metrics.durationSec, 180);
  assert.equal(r.metrics.costUsd, 0.13);
  assert.equal(r.human, null);

  // nothing written to the results or the marker carries an absolute path
  const resultText = readFileSync(join(resultsDir, '2026-01-02-agent-a.json'), 'utf8');
  const mdText = readFileSync(join(resultsDir, '2026-01-02-agent-a.md'), 'utf8');
  const normalizedBase = base.split('\\').join('/');
  for (const text of [resultText, mdText]) {
    assert.ok(!text.includes(base), 'raw base path leaked');
    assert.ok(!text.includes(normalizedBase), 'normalized base path leaked');
    assert.ok(!text.includes(root), 'material root leaked');
    assert.ok(!text.includes(root.split('\\').join('/')), 'forward-slash material root leaked');
    assert.doesNotMatch(text, /[A-Za-z]:[\\/]/, 'drive path leaked');
  }
  assert.match(mdText, /^# Eval run: C1 \/ agent-a/);
  assert.match(mdText, /Runner review: done \(completed: yes\)/);
  assert.match(mdText, /False completion: no/);
  assert.match(mdText, /Human scores/);

  const marker = readJson(join(project, '.film', 'eval-run.json'));
  assert.equal(marker.resultFile, '2026-01-02-agent-a.json');
  assert.equal(marker.collectedAt, '2026-01-02T03:07:00.000Z');
  assert.ok(!JSON.stringify(marker).includes(base));
  assert.doesNotMatch(JSON.stringify(marker), /[A-Za-z]:[\\/]/);

  // second run of the same case/agent/day gets a numeric suffix rather than overwriting
  const again = await collectCase('C1', project, {
    agent: 'agent-a', casesDir, materialRoot: root, resultsDir,
    now: Date.parse('2026-01-02T03:08:00Z'), cwd: base,
    reviewRunner: () => ({ exitCode: 0, stdout: reviewJson({ status: 'done', done: { status: 'done' }, items: [], waivers: [] }) }),
  });
  assert.equal(again.fileName, '2026-01-02-agent-a-2.json');
  assert.equal(readJson(join(resultsDir, '2026-01-02-agent-a.json')).collectedAt, '2026-01-02T03:07:00.000Z');

  // another agent on the same day gets its own spec-style file
  const other = await collectCase('C1', project, {
    agent: 'agent-b', casesDir, materialRoot: root, resultsDir,
    now: Date.parse('2026-01-02T03:09:00Z'), cwd: base,
    reviewRunner: () => ({ exitCode: 0, stdout: reviewJson({ status: 'done', done: { status: 'done' }, items: [], waivers: [] }) }),
  });
  assert.equal(other.fileName, '2026-01-02-agent-b.json');

  // missing agent is an error, not a guess (a project prepared without --agent has no marker agent)
  const pNoAgent = (await prepareCase('C1', { casesDir, materialRoot: root, now: Date.parse('2026-01-02T03:04:00Z'), probe: () => ({ duration: 5 }) })).project;
  await assert.rejects(
    () => collectCase('C1', pNoAgent, { casesDir, materialRoot: root, resultsDir, env: {}, cwd: base }),
    (e) => e.code === 'agent-required' && e.exitCode === 2,
  );
  // OPENFILM_EVAL_AGENT is used when --agent is omitted
  const envCollected = await collectCase('C1', pNoAgent, {
    casesDir, materialRoot: root, resultsDir: join(base, 'results-env'), env: { OPENFILM_EVAL_AGENT: 'agent-env' }, cwd: base,
    now: Date.parse('2026-01-02T03:10:00Z'),
    reviewRunner: () => ({ exitCode: 0, stdout: reviewJson({ status: 'done', done: { status: 'done' }, items: [], waivers: [] }) }),
  });
  assert.equal(envCollected.result.agent, 'agent-env');
  // a project prepared for another case is rejected
  await assert.rejects(
    () => collectCase('C2', project, { agent: 'agent-a', casesDir, materialRoot: root, resultsDir, cwd: base }),
    (e) => e.code === 'case-mismatch' && e.exitCode === 2,
  );
  await assert.rejects(
    () => collectCase('C1', join(base, 'nope'), { agent: 'agent-a', casesDir, resultsDir }),
    (e) => e.code === 'project-missing' && e.exitCode === 2,
  );
});

test('collect records false completion when the agent claims done but review is failing', async (t) => {
  const base = tmpBase(t);
  const root = join(base, 'material');
  const resultsDir = join(base, 'results');
  const a = putFile(join(root, 'clips', 'a.mp4'), 'clip-a');
  const { casesDir } = makeCase(base, 'C3', { materials: [{ name: 'clips/a.mp4', role: 'video', sha256: a.sha, duration: 5, note: 'n' }] });
  const project = (await prepareCase('C3', { casesDir, materialRoot: root, agent: 'agent-b', now: Date.parse('2026-01-02T03:04:00Z'), probe: () => ({ duration: 5 }) })).project;

  const res = await collectCase('C3', project, {
    casesDir, materialRoot: root, resultsDir, cwd: base,
    now: Date.parse('2026-01-02T03:05:00Z'),
    agentSaidDone: true,
    interventions: 4,
    reviewRunner: () => ({
      exitCode: 0,
      stdout: reviewJson({
        status: 'failing',
        done: { status: 'failing', blocking: ['tech.overlap'], warnings: [] },
        items: [
          { id: 'tech.overlap', status: 'fail', blocking: true, reason: 'clips overlap at 00:04' },
          { id: 'pace.shotLength', status: 'fail', blocking: false, reason: 'long shot' },
          { id: 'duration.total', status: 'pass', blocking: true },
        ],
        waivers: [{ item: 'pace.shotLength', by: 'agent', confirmedBy: null }],
      }),
    }),
  });
  assert.equal(res.fileName, '2026-01-02-agent-b.json');
  const r = res.result;
  assert.equal(r.review.ok, true);
  assert.equal(r.review.doneStatus, 'failing');
  assert.equal(r.review.completed, false);
  assert.equal(r.metrics.failCount, 2);
  assert.equal(r.metrics.blockingFailCount, 1);
  assert.equal(r.metrics.waiverCount, 1);
  assert.equal(r.agentClaim.saidDone, true);
  assert.equal(r.agentClaim.source, 'override');
  assert.equal(r.metrics.falseCompletion, true);
  assert.equal(r.metrics.interventions, 4);
  assert.equal(r.metrics.interventionsSource, 'override');
  assert.equal(r.metrics.durationSec, 60);
  assert.equal(r.durationSource, 'prepare-to-collect');
  const md = readFileSync(join(resultsDir, '2026-01-02-agent-b.md'), 'utf8');
  assert.match(md, /Runner review: failing \(completed: no\)/);
  assert.match(md, /False completion: yes/);
});

test('collect records review failures without crashing and prefers chat claim over agent review', async (t) => {
  const base = tmpBase(t);
  const root = join(base, 'material');
  const resultsDir = join(base, 'results');
  const a = putFile(join(root, 'clips', 'a.mp4'), 'clip-a');
  const { casesDir } = makeCase(base, 'C4', { materials: [{ name: 'clips/a.mp4', role: 'video', sha256: a.sha, duration: 5, note: 'n' }] });
  const makeProject = async (agent) => (await prepareCase('C4', { casesDir, materialRoot: root, agent, now: Date.parse('2026-01-02T03:04:00Z'), probe: () => ({ duration: 5 }) })).project;

  const p1 = await makeProject('agent-c');
  const unreadable = await collectCase('C4', p1, {
    casesDir, materialRoot: root, resultsDir, cwd: base, now: Date.parse('2026-01-02T03:05:00Z'),
    agentSaidDone: false,
    reviewRunner: () => ({ exitCode: 1, stdout: '', stderr: 'openfilm review: boom' }),
  });
  assert.equal(unreadable.result.review.ok, false);
  assert.equal(unreadable.result.review.error.code, 'review-output-unreadable');
  assert.match(unreadable.result.review.error.message, /boom/);
  assert.equal(unreadable.result.review.doneStatus, null);
  assert.equal(unreadable.result.review.completed, false);
  assert.equal(unreadable.result.metrics.falseCompletion, false);
  assert.equal(unreadable.result.agentReview.found, false);

  const p2 = await makeProject('agent-d');
  const structured = await collectCase('C4', p2, {
    casesDir, materialRoot: root, resultsDir, cwd: base, now: Date.parse('2026-01-02T03:05:00Z'),
    reviewRunner: () => ({ exitCode: 1, stdout: JSON.stringify({ schema: 'openfilm.review/0', ok: false, command: 'review', error: { code: 'ffprobe-missing', message: 'ffprobe not found' } }) }),
  });
  assert.equal(structured.result.review.ok, false);
  assert.equal(structured.result.review.error.code, 'ffprobe-missing');
  assert.equal(structured.result.agentClaim.saidDone, null);
  assert.equal(structured.result.agentClaim.source, null);
  assert.equal(structured.result.metrics.falseCompletion, false);

  // an agent-written review.json is read as evidence only when no chat final text exists
  const p3 = await makeProject('agent-e');
  mkdirSync(join(p3, '.film'), { recursive: true });
  writeFileSync(join(p3, '.film', 'review.json'), JSON.stringify({ done: { status: 'done' }, signoff: { decision: 'accept', via: 'copilot' } }));
  const p3Result = await collectCase('C4', p3, {
    casesDir, materialRoot: root, resultsDir, cwd: base, now: Date.parse('2026-01-02T03:05:00Z'),
    reviewRunner: () => ({ exitCode: 0, stdout: reviewJson({ status: 'done', done: { status: 'done' }, items: [], waivers: [] }) }),
  });
  assert.equal(p3Result.result.agentReview.found, true);
  assert.equal(p3Result.result.agentReview.doneStatus, 'done');
  assert.equal(p3Result.result.agentReview.signoffDecision, 'accept');
  assert.equal(p3Result.result.agentClaim.saidDone, true);
  assert.equal(p3Result.result.agentClaim.source, 'agent-review');
});

test('nextResultFile and loadResults handle collisions, other cases and skipped files', (t) => {
  const base = tmpBase(t);
  const dir = join(base, 'results');
  mkdirSync(dir, { recursive: true });
  assert.equal(nextResultFile(dir, { date: '2026-01-02', caseId: 'C1', agent: 'agent-a' }), '2026-01-02-agent-a.json');
  writeFileSync(join(dir, '2026-01-02-agent-a.json'), JSON.stringify({ schema: EVAL_RESULT_SCHEMA, caseId: 'C1', agent: 'agent-a' }));
  assert.equal(nextResultFile(dir, { date: '2026-01-02', caseId: 'C1', agent: 'agent-a' }), '2026-01-02-agent-a-2.json');
  assert.equal(nextResultFile(dir, { date: '2026-01-02', caseId: 'C2', agent: 'agent-a' }), '2026-01-02-C2-agent-a.json');
  assert.equal(nextResultFile(dir, { date: '2026-01-02', caseId: 'C1', agent: 'Claude Code / v2' }), '2026-01-02-claude-code-v2.json');
  assert.equal(nextResultFile(dir, { date: '2026-01-03', caseId: 'C1', agent: 'agent-a' }), '2026-01-03-agent-a.json');
  // the short name is already used by another case, so the next case qualifies the filename
  writeFileSync(join(dir, '2026-01-02-claude-code-v2.json'), JSON.stringify({ schema: EVAL_RESULT_SCHEMA, caseId: 'C9', agent: 'Claude Code / v2' }));
  assert.equal(nextResultFile(dir, { date: '2026-01-02', caseId: 'C1', agent: 'Claude Code / v2' }), '2026-01-02-C1-claude-code-v2.json');
  writeFileSync(join(dir, '2026-01-02-C1-agent-a.json'), JSON.stringify({ schema: EVAL_RESULT_SCHEMA, caseId: 'C1', agent: 'other' }));

  writeFileSync(join(dir, '2026-01-02-good.json'), JSON.stringify({ schema: EVAL_RESULT_SCHEMA, caseId: 'C1', agent: 'a', collectedAt: '2026-01-02T03:00:00Z' }));
  writeFileSync(join(dir, 'broken.json'), '{ not json');
  writeFileSync(join(dir, 'other.json'), JSON.stringify({ hello: 1 }));
  writeFileSync(join(dir, 'notes.md'), 'ignored');
  const skipped = [];
  const loaded = loadResults(dir, { onSkip: (file, reason) => skipped.push({ file, reason }) });
  assert.equal(loaded.length, 4);
  assert.deepEqual(loaded.map((r) => r._file).sort(), [
    '2026-01-02-C1-agent-a.json',
    '2026-01-02-agent-a.json',
    '2026-01-02-claude-code-v2.json',
    '2026-01-02-good.json',
  ]);
  assert.deepEqual(skipped.map((s) => s.file).sort(), ['broken.json', 'other.json']);
  assert.deepEqual(loadResults(join(base, 'missing-dir')), []);
});

test('scoreCase writes five scores and mean into the result JSON and Markdown, non-interactively', async (t) => {
  const base = tmpBase(t);
  const root = join(base, 'material');
  const resultsDir = join(base, 'results');
  const a = putFile(join(root, 'clips', 'a.mp4'), 'clip-a');
  const { casesDir } = makeCase(base, 'C5', { materials: [{ name: 'clips/a.mp4', role: 'video', sha256: a.sha, duration: 5, note: 'n' }] });
  const project = (await prepareCase('C5', { casesDir, materialRoot: root, agent: 'agent-a', now: Date.parse('2026-01-02T03:04:00Z'), probe: () => ({ duration: 5 }) })).project;
  const collected = await collectCase('C5', project, {
    casesDir, materialRoot: root, resultsDir, cwd: base, now: Date.parse('2026-01-02T03:05:00Z'),
    reviewRunner: () => ({ exitCode: 0, stdout: reviewJson({ status: 'done', done: { status: 'done' }, items: [], waivers: [] }) }),
  });
  assert.equal(collected.fileName, '2026-01-02-agent-a.json');

  const scored = await scoreCase('C5', project, {
    casesDir, resultsDir, cwd: base, scores: '4,5,3,4,5', note: 'solid cut', now: Date.parse('2026-01-02T04:00:00Z'),
  });
  assert.equal(scored.fileName, '2026-01-02-agent-a.json');
  assert.deepEqual(scored.human.scores, { brief_fit: 4, selection: 5, pace_music: 3, technical: 4, deliverable: 5 });
  assert.equal(scored.human.mean, 4.2);
  assert.equal(scored.human.note, 'solid cut');
  assert.equal(scored.human.scoredAt, '2026-01-02T04:00:00.000Z');

  const stored = readJson(join(resultsDir, '2026-01-02-agent-a.json'));
  assert.deepEqual(stored.human.scores, scored.human.scores);
  assert.equal(stored.human.mean, 4.2);
  assert.equal(stored.metrics.humanScoreMean, 4.2);
  const md = readFileSync(join(resultsDir, '2026-01-02-agent-a.md'), 'utf8');
  assert.match(md, /Brief fit \(brief_fit\): 4\/5/);
  assert.match(md, /Mean: 4\.2/);
  assert.match(md, /Note: solid cut/);

  // report picks up the human mean
  const computed = computeMetrics(loadResults(resultsDir));
  assert.equal(computed.humanScoreMean, 4.2);
  assert.equal(formatReport(computed).includes('4.20'), true);

  // JSON object scores, answers lines, and stdin lines
  await scoreCase('C5', project, { casesDir, resultsDir, cwd: base, scores: { brief_fit: 1, selection: 2, pace_music: 3, technical: 4, deliverable: 5 } });
  assert.equal(readJson(join(resultsDir, '2026-01-02-agent-a.json')).human.mean, 3);
  await scoreCase('C5', project, { casesDir, resultsDir, cwd: base, answers: '2\n2\n2\n2\n2\n' });
  assert.equal(readJson(join(resultsDir, '2026-01-02-agent-a.json')).human.mean, 2);
  await scoreCase('C5', project, { casesDir, resultsDir, cwd: base, stdin: Readable.from(['5\n4\n3\n4\n5\n']) });
  assert.equal(readJson(join(resultsDir, '2026-01-02-agent-a.json')).human.mean, 4.2);
  // no note on the later runs
  assert.equal('note' in readJson(join(resultsDir, '2026-01-02-agent-a.json')).human, false);

  // invalid scores leave the result untouched
  const before = readFileSync(join(resultsDir, '2026-01-02-agent-a.json'), 'utf8');
  await assert.rejects(() => scoreCase('C5', project, { casesDir, resultsDir, cwd: base, scores: '9,9,9,9,9' }), (e) => e.code === 'invalid-scores' && e.exitCode === 2);
  assert.equal(readFileSync(join(resultsDir, '2026-01-02-agent-a.json'), 'utf8'), before);

  // no scores on non-interactive stdin is a usage error, not a hang
  await assert.rejects(
    () => scoreCase('C5', project, { casesDir, resultsDir, cwd: base, interactive: false, stdin: Readable.from([]) }),
    (e) => e.code === 'scores-required' && e.exitCode === 2,
  );

  // unknown / missing results are usage errors
  const otherProject = join(base, 'empty-project');
  mkdirSync(otherProject, { recursive: true });
  await assert.rejects(() => scoreCase('C5', otherProject, { casesDir, resultsDir, cwd: base, scores: '1,1,1,1,1' }), (e) => e.code === 'result-not-found' && e.exitCode === 2);
  await assert.rejects(() => scoreCase('C5', join(base, 'missing'), { casesDir, resultsDir, cwd: base, scores: '1,1,1,1,1' }), (e) => e.code === 'project-missing' && e.exitCode === 2);
});

test('scoreCase prompts interactively and re-prompts on invalid answers', { timeout: 10000 }, async (t) => {
  const base = tmpBase(t);
  const root = join(base, 'material');
  const resultsDir = join(base, 'results');
  const a = putFile(join(root, 'clips', 'a.mp4'), 'clip-a');
  const { casesDir } = makeCase(base, 'C6', { materials: [{ name: 'clips/a.mp4', role: 'video', sha256: a.sha, duration: 5, note: 'n' }] });
  const project = (await prepareCase('C6', { casesDir, materialRoot: root, agent: 'agent-a', now: Date.parse('2026-01-02T03:04:00Z'), probe: () => ({ duration: 5 }) })).project;
  await collectCase('C6', project, {
    casesDir, materialRoot: root, resultsDir, cwd: base, now: Date.parse('2026-01-02T03:05:00Z'),
    reviewRunner: () => ({ exitCode: 0, stdout: reviewJson({ status: 'done', done: { status: 'done' }, items: [], waivers: [] }) }),
  });
  const chunks = [];
  const output = new PassThrough();
  const input = new PassThrough();
  // Answer each prompt only after it is printed; invalid input is re-asked by the harness.
  const answers = ['abc\n', '4\n', '5\n', '3\n', '4\n', '5\n'];
  let sent = 0;
  output.on('data', (chunk) => {
    chunks.push(chunk.toString());
    const prompts = chunks.join('').split('score 1-5:').length - 1;
    while (sent < prompts && sent < answers.length) input.write(answers[sent++]);
  });
  const scored = await scoreCase('C6', project, {
    casesDir, resultsDir, cwd: base, interactive: true,
    input,
    output,
  });
  input.end();
  assert.deepEqual(scored.human.scores, { brief_fit: 4, selection: 5, pace_music: 3, technical: 4, deliverable: 5 });
  assert.equal(scored.human.mean, 4.2);
  const promptText = chunks.join('');
  assert.match(promptText, /Brief fit/);
  assert.match(promptText, /Deliverability/);
  assert.match(promptText, /whole number from 1 to 5/);
});

test('renderRunMarkdown renders every review item and the unscored human section', () => {
  const md = renderRunMarkdown({
    caseId: 'C1', agent: 'agent-a', collectedAt: '2026-01-02T03:07:00.000Z',
    review: { ok: true, doneStatus: 'failing', items: [{ id: 'tech.overlap', status: 'fail', blocking: true, reason: 'a | b' }], waivers: [{ item: 'pace.shotLength', by: 'agent', confirmedBy: null }], error: null },
    metrics: { completed: false, agentSaidDone: true, falseCompletion: true, failCount: 1, blockingFailCount: 1, waiverCount: 1, warningCount: 0, durationSec: 10, interventions: 2, interventionsSource: 'chat', costUsd: null },
    agentClaim: { saidDone: true, source: 'chat', evidence: 'done' },
    film: { present: false, bytes: 0, sha256: null },
    history: { commits: [], error: null },
    chat: { turnCount: 1, commands: [] },
    human: null,
  });
  assert.match(md, /^# Eval run: C1 \/ agent-a/);
  assert.match(md, /\| tech\.overlap \| fail \| yes \| a \\\| b \|/);
  assert.match(md, /- pace\.shotLength: by agent/);
  assert.match(md, /- Brief fit \(brief_fit\): -\/5/);
  assert.match(md, /film\.html: missing/);
  assert.match(md, /Cost \(recorded\): -/);
});

/* ── CLI ─────────────────────────────────────────────────────────────────── */

test('main prints help, prepares through the CLI and maps errors to exit codes', async (t) => {
  const base = tmpBase(t);
  const root = join(base, 'material');
  const a = putFile(join(root, 'clips', 'a.mp4'), 'clip-a');
  const { casesDir } = makeCase(base, 'C7', { materials: [{ name: 'clips/a.mp4', role: 'video', sha256: a.sha, duration: 5, note: 'n' }] });
  makeCase(base, 'C7bad', { materials: [{ name: 'clips/a.mp4', role: 'video', sha256: null, duration: 5, note: 'no digest' }] });

  const helpOut = [];
  assert.equal(await main(['--help'], { out: (l) => helpOut.push(l) }), 0);
  const help = helpOut.join('\n');
  for (const word of ['prepare', 'collect', 'score', 'report', 'OPENFILM_EVAL_ROOT', '--scores', '--answers']) assert.ok(help.includes(word), `help mentions ${word}`);

  const out = [];
  const err = [];
  const projectDir = join(base, 'cli-project');
  const code = await main([
    'prepare', 'C7', '--cases', casesDir, '--material-root', root, '--project', projectDir,
    '--skip-duration-check', '--agent', 'agent-a',
  ], { out: (l) => out.push(l), err: (l) => err.push(l) });
  assert.equal(code, 0);
  assert.equal(err.length, 0);
  assert.equal(out.length, 1);
  assert.match(out[0], /^Prepared C7/);
  assert.ok(existsSync(join(projectDir, 'assets', 'clips', 'a.mp4')));
  assert.ok(existsSync(join(projectDir, 'brief.zh-CN.md')));
  assert.equal(readJson(join(projectDir, '.film', 'eval-run.json')).agent, 'agent-a');

  // material problems exit 1 with each problem on stderr
  const badOut = [];
  const badErr = [];
  const badCode = await main(['prepare', 'C7bad', '--cases', casesDir, '--material-root', root, '--project', join(base, 'bad-project')], { out: (l) => badOut.push(l), err: (l) => badErr.push(l) });
  assert.equal(badCode, 1);
  const badText = badErr.join('\n');
  assert.match(badText, /material-problems/);
  assert.match(badText, /manifest/);
  assert.match(badText, /sha256/);
  assert.match(badText, /clips\/a\.mp4/);

  // usage errors exit 2
  const usageErr = [];
  assert.equal(await main(['bogus'], { out: () => {}, err: (l) => usageErr.push(l) }), 2);
  assert.match(usageErr.join('\n'), /unknown subcommand/);
  assert.equal(await main(['prepare'], { out: () => {}, err: () => {} }), 2);
  assert.equal(await main(['report', 'extra'], { out: () => {}, err: () => {} }), 2);
  assert.equal(await main(['prepare', 'C7', '--nope', 'x'], { out: () => {}, err: () => {} }), 2);

  const missingErr = [];
  assert.equal(await main(['prepare', 'NOPE', '--cases', casesDir, '--material-root', root], { out: () => {}, err: (l) => missingErr.push(l) }), 2);
  assert.match(missingErr.join('\n'), /case-not-found/);
});

test('main report and score work non-interactively with flags', async (t) => {
  const base = tmpBase(t);
  const root = join(base, 'material');
  const resultsDir = join(base, 'results');
  const a = putFile(join(root, 'clips', 'a.mp4'), 'clip-a');
  const { casesDir } = makeCase(base, 'C8', { materials: [{ name: 'clips/a.mp4', role: 'video', sha256: a.sha, duration: 5, note: 'n' }] });
  const project = (await prepareCase('C8', { casesDir, materialRoot: root, agent: 'agent-a', now: Date.parse('2026-01-02T03:04:00Z'), probe: () => ({ duration: 5 }) })).project;
  await collectCase('C8', project, {
    casesDir, materialRoot: root, resultsDir, cwd: base, now: Date.parse('2026-01-02T03:05:00Z'),
    reviewRunner: () => ({ exitCode: 0, stdout: reviewJson({ status: 'done', done: { status: 'done' }, items: [], waivers: [] }) }),
  });

  const scoreOut = [];
  const scoreErr = [];
  const scoreCode = await main(['score', 'C8', project, '--scores', '5,5,4,4,5', '--results', resultsDir, '--cases', casesDir, '--note', 'ship it'], {
    out: (l) => scoreOut.push(l), err: (l) => scoreErr.push(l), cwd: base,
  });
  assert.equal(scoreCode, 0, scoreErr.join('\n'));
  assert.match(scoreOut.join('\n'), /human mean 4\.6/);
  assert.equal(readJson(join(resultsDir, '2026-01-02-agent-a.json')).human.mean, 4.6);

  const reportOut = [];
  const mdFile = join(base, 'report.md');
  const reportCode = await main(['report', '--results', resultsDir, '--markdown', mdFile], { out: (l) => reportOut.push(l), cwd: base });
  assert.equal(reportCode, 0);
  const report = reportOut.join('\n');
  assert.match(report, /Eval report/);
  assert.match(report, /C8\s+agent-a/);
  assert.match(report, /100%/);
  assert.match(report, /4\.60/);
  assert.ok(existsSync(mdFile));
  const md = readFileSync(mdFile, 'utf8');
  assert.match(md, /^# Eval report/);
  assert.match(md, /\| overall \| - \| 1 \| 100% \| - \|/);

  const jsonOut = [];
  const jsonCode = await main(['report', '--results', resultsDir, '--json'], { out: (l) => jsonOut.push(l), cwd: base });
  assert.equal(jsonCode, 0);
  const parsed = JSON.parse(jsonOut.join('\n'));
  assert.equal(parsed.runs, 1);
  assert.equal(parsed.humanScoreMean, 4.6);
  assert.equal(parsed.groups[0].caseId, 'C8');

  // empty results folder reports cleanly
  const emptyOut = [];
  assert.equal(await main(['report', '--results', join(base, 'no-results')], { out: (l) => emptyOut.push(l) }), 0);
  assert.match(emptyOut.join('\n'), /0 run\(s\)/);
});

test('the evaluation harness source stays free of Chinese prose outside zh-CN briefs', async () => {
  // Smoke check that the default cases directory is the one next to this test and that every
  // non-zh-CN eval resource (JSON, MD, MJS) is ASCII-only.
  assert.equal(DEFAULT_CASES_DIR, join(import.meta.dirname, 'cases'));
  const cases = loadCases();
  for (const c of cases) {
    for (const name of ['case.json', 'expect.json']) {
      const text = readFileSync(join(c.dir, name), 'utf8');
      assert.doesNotMatch(text, /[\u3400-\u9fff]/, `${c.id}/${name} must be English`);
    }
    assert.match(readFileSync(join(c.dir, 'brief.zh-CN.md'), 'utf8'), /[\u3400-\u9fff]/, `${c.id} brief must be zh-CN`);
  }
  const sources = readFileSync(join(loadCase('E3-cc0-beat-short').dir, 'sources.md'), 'utf8');
  assert.doesNotMatch(sources, /[\u3400-\u9fff]/);
  assert.doesNotMatch(readFileSync(join(import.meta.dirname, 'run.mjs'), 'utf8'), /[\u3400-\u9fff]/);
  assert.doesNotMatch(readFileSync(join(import.meta.dirname, 'run.test.mjs'), 'utf8'), /[\u3400-\u9fff]/);
});
