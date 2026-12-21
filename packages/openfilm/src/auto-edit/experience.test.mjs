import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, writeFile, readFile, cp, rm, readdir, stat, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sha256Hex } from './core.mjs';
import {
  EXPERIENCE_SCHEMA, PACKAGE_SCHEMA, CARD_SCHEMA, FEEDBACK_SCHEMA, LEAKAGE_SCHEMA, EVENT_KINDS, RRF_K,
  resolveExperienceHome, validatePackageData, loadPackages, loadRevocationLedger, advanceRevocationLedger,
  revokedSourcesOf, isRevokedSource, filterRevoked, installPackage, cascadeIndex,
  revokeSource, resumeRevocations, findCases, showCard,
  recordFeedback, isPreferenceEvidence, preferenceEvidenceOf, feedbackEvents, feedbackSummary,
  leakageCheck, splitEvalGroups, sourceRefsOf,
} from './experience.mjs';

const tempDir = (prefix) => mkdtemp(join(tmpdir(), prefix));

function src(sourceId = 'src-1', extra = {}) {
  return {
    sourceId,
    origin: 'licensed-footage',
    fingerprint: `fp-${sourceId}`,
    authorization: { analysis: true, display: true, derivation: true },
    groups: [],
    collectedAt: '2026-11-01T00:00:00.000Z',
    ...extra,
  };
}

function kase(caseId, extra = {}) {
  return {
    caseId,
    question: 'generic question',
    explanation: 'generic explanation',
    dialogue: [],
    sourceId: 'src-1',
    version: 1,
    ...extra,
  };
}

function card(cardId, extra = {}) {
  return {
    cardId,
    version: 1,
    state: 'published',
    validation: 'validated',
    question: 'generic question',
    conditions: [],
    premises: [],
    options: [],
    risk: '',
    reviewQuestions: [],
    counterexamples: [],
    supportCaseIds: [],
    counterCaseIds: [],
    sourceId: 'src-1',
    ...extra,
  };
}

async function installInline(home, { packageId = 'pkg', version = 1, scope = 'public', sources = [src()], cards = [], cases = [], extra = {} } = {}) {
  return installPackage({
    home,
    manifest: { packageId, version, scope, sources, ...extra },
    cards,
    cases,
    now: 1000,
  });
}

async function writePackageDir(dir, { packageId = 'pkg', version = 1, scope = 'public', sources = [src()], cards = [], cases = [], extra = {} } = {}) {
  await mkdir(dir, { recursive: true });
  const cardsText = cards.length ? `${cards.map((c) => JSON.stringify(c)).join('\n')}\n` : '';
  const casesText = cases.length ? `${cases.map((c) => JSON.stringify(c)).join('\n')}\n` : '';
  const manifest = {
    schema: PACKAGE_SCHEMA,
    packageId,
    version,
    scope,
    sources,
    contents: {
      cards: { path: 'cards.jsonl', sha256: `sha256:${sha256Hex(Buffer.from(cardsText, 'utf8'))}`, count: cards.length },
      cases: { path: 'cases.jsonl', sha256: `sha256:${sha256Hex(Buffer.from(casesText, 'utf8'))}`, count: cases.length },
    },
    revocationLedgerRev: 0,
    modelVersions: { text: 'v1' },
    indexVersion: 'idx-1',
    ...extra,
  };
  await writeFile(join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2));
  await writeFile(join(dir, 'cards.jsonl'), cardsText);
  await writeFile(join(dir, 'cases.jsonl'), casesText);
  return { dir, manifest };
}

/* ── package format, install and loading ─────────────────────────────────── */

test('install (inline + dir) validates refs/digests, updates pointer, and find only returns published usable cards', async () => {
  const home = await tempDir('af-exp-home-');
  const sources = [
    src('src-ok'),
    src('src-hidden', { authorization: { analysis: true, display: false, derivation: true } }),
    src('src-deriv', { authorization: { analysis: true, display: true, derivation: false } }),
    src('src-expired', { expiresAt: '2020-01-01T00:00:00.000Z' }),
  ];
  const cases = [
    kase('k-ok', { sourceId: 'src-ok', question: 'exposure' }),
    kase('k-draft', { sourceId: 'src-ok', question: 'exposure' }),
    kase('k-hidden', { sourceId: 'src-hidden', question: 'exposure' }),
    kase('k-deriv', { sourceId: 'src-deriv', question: 'exposure' }),
    kase('k-expired', { sourceId: 'src-expired', question: 'exposure' }),
  ];
  const cards = [
    card('c-ok', { question: 'exposure', supportCaseIds: ['k-ok'], sourceId: 'src-ok' }),
    card('c-draft', { question: 'exposure', state: 'draft', supportCaseIds: ['k-draft'], sourceId: 'src-ok' }),
    card('c-retracted', { question: 'exposure', state: 'retracted', supportCaseIds: ['k-ok'], sourceId: 'src-ok' }),
    card('c-badval', { question: 'exposure', state: 'published', validation: 'retracted', supportCaseIds: ['k-ok'], sourceId: 'src-ok' }),
    card('c-expired-card', { question: 'exposure', expiresAt: '2020-01-01T00:00:00.000Z', supportCaseIds: ['k-ok'], sourceId: 'src-ok' }),
    card('c-hidden', { question: 'exposure', supportCaseIds: ['k-hidden'], sourceId: 'src-hidden' }),
    card('c-deriv', { question: 'exposure', supportCaseIds: ['k-deriv'], sourceId: 'src-deriv' }),
    card('c-expired-src', { question: 'exposure', supportCaseIds: ['k-expired'], sourceId: 'src-expired' }),
    card('c-dangling', { question: 'exposure', supportCaseIds: ['k-ok', 'k-missing'], sourceId: 'src-ok' }),
    /* an unpublished card with an otherwise valid support case, to prove state filtering */
    card('c-preview', { question: 'exposure', state: 'preview', supportCaseIds: ['k-ok'], sourceId: 'src-ok' }),
  ];
  /* The dangling-ref card must be rejected at install time. */
  await assert.rejects(
    () => installInline(home, { packageId: 'bad-refs', sources, cases, cards }),
    (e) => e.code === 'package-invalid' && e.exitCode === 2 && /dangling-case-ref/.test(e.message),
  );
  assert.equal(existsSync(join(home, 'current.json')), false, 'rejected install leaves no pointer');

  /* inline content digests, when supplied, must match the supplied cards/cases */
  await assert.rejects(
    () => installPackage({
      home,
      manifest: { packageId: 'bad-digest', version: 1, sources, contents: { cards: { sha256: `sha256:${'0'.repeat(64)}` } } },
      cases,
      cards: cards.filter((c) => c.cardId !== 'c-dangling'),
    }),
    (e) => e.code === 'package-invalid' && /digest-mismatch:cards/.test(e.message),
  );
  assert.equal(existsSync(join(home, 'current.json')), false);

  const installable = cards.filter((c) => c.cardId !== 'c-dangling');
  const installed = await installInline(home, { packageId: 'pkg', sources, cases, cards: installable });
  assert.equal(installed.schema, 'openfilm.experience.install/1');
  assert.equal(installed.packageId, 'pkg');
  assert.equal(installed.version, 1);
  assert.equal(installed.active, true);
  assert.equal(installed.contents.cards.count, installable.length);
  assert.equal(installed.contents.cases.count, cases.length);
  assert.match(installed.contents.cards.sha256, /^sha256:[0-9a-f]{64}$/);

  const loaded = await loadPackages({ home });
  assert.equal(loaded.schema, 'openfilm.experience.load/1');
  assert.equal(loaded.packages.length, 1);
  assert.equal(loaded.packages[0].active, true);
  assert.deepEqual(loaded.unavailable, []);
  assert.deepEqual(loaded.pointers, { public: { packageId: 'pkg', version: 1 } });

  const refs = JSON.parse(await readFile(join(home, 'index', 'refs.json'), 'utf8'));
  assert.ok(refs.sources['src-ok'].caseIds.includes('k-ok'));
  assert.ok(refs.sources['src-ok'].cardIds.includes('c-ok'));

  const found = await findCases({ home, query: 'exposure', limit: 10 });
  assert.equal(found.schema, EXPERIENCE_SCHEMA);
  assert.deepEqual(found.results.map((r) => r.card.cardId), ['c-ok']);
  assert.equal(found.results[0].case.caseId, 'k-ok');
  assert.equal(found.results[0].score, 1 / (RRF_K + 1));
  assert.deepEqual(found.results[0].routes.map((r) => r.route), ['text']);
  assert.equal(found.results[0].routes[0].rank, 1);
  assert.equal(found.results[0].routes[0].matchedFields.includes('card.question'), true);
  assert.ok(found.results[0].routes[0].excerpt.includes('exposure'));
  assert.deepEqual(found.results[0].sourceRefs, ['src-ok']);
  assert.deepEqual(found.availableScopes, ['public']);
  assert.equal(found.total, 1);
  assert.equal(found.complete, true);

  const shown = await showCard({ home, cardId: 'c-ok' });
  assert.equal(shown.cardId, 'c-ok');
  assert.equal(shown.version, 1);
  for (const hidden of ['c-draft', 'c-retracted', 'c-badval', 'c-expired-card', 'c-hidden', 'c-deriv', 'c-expired-src', 'c-preview']) {
    await assert.rejects(() => showCard({ home, cardId: hidden }), (e) => e.code === 'card-missing' && e.exitCode === 2, hidden);
  }

  /* dir-based install to another home, then tampered v2 must not move the pointer */
  const home2 = await tempDir('af-exp-dir-');
  const goodDir = await writePackageDir(join(await tempDir('af-exp-pkgsrc-'), 'v1'), { packageId: 'dirpkg', version: 1, sources: [src('src-dir')], cases: [kase('k-dir', { sourceId: 'src-dir', question: 'exposure' })], cards: [card('c-dir', { question: 'exposure', supportCaseIds: ['k-dir'], sourceId: 'src-dir' })] });
  const dirRes = await installPackage({ home: home2, dir: goodDir.dir, now: 1000 });
  assert.equal(dirRes.packageId, 'dirpkg');
  assert.equal((await findCases({ home: home2, query: 'exposure' })).results[0].card.cardId, 'c-dir');
  const pointerBefore = await readFile(join(home2, 'current.json'), 'utf8');

  const badDir = await writePackageDir(join(await tempDir('af-exp-pkgsrc-'), 'v2'), { packageId: 'dirpkg', version: 2, sources: [src('src-dir')], cases: [kase('k-dir2', { sourceId: 'src-dir', question: 'exposure' })], cards: [card('c-dir2', { question: 'exposure', supportCaseIds: ['k-dir2'], sourceId: 'src-dir' })] });
  await writeFile(join(badDir.dir, 'cards.jsonl'), `${JSON.stringify(card('c-tampered', { question: 'exposure', supportCaseIds: ['k-dir2'], sourceId: 'src-dir' }))}\n`);
  await assert.rejects(
    () => installPackage({ home: home2, dir: badDir.dir, now: 1000 }),
    (e) => e.code === 'package-invalid' && e.exitCode === 2 && /digest-mismatch:cards/.test(e.message),
  );
  assert.equal(await readFile(join(home2, 'current.json'), 'utf8'), pointerBefore, 'failed install leaves the pointer unchanged');
  assert.equal((await findCases({ home: home2, query: 'exposure' })).results[0].card.cardId, 'c-dir');
});

test('corrupt package is reported as unavailable with a reason and never breaks the editor', async () => {
  const home = await tempDir('af-exp-corrupt-');
  await installInline(home, {
    packageId: 'good',
    cards: [card('c-good', { question: 'exposure', supportCaseIds: ['k-good'] })],
    cases: [kase('k-good', { question: 'exposure' })],
  });
  const badDir = join(home, 'packages', 'broken', '1');
  await mkdir(badDir, { recursive: true });
  const { manifest } = await writePackageDir(badDir, { packageId: 'broken', cards: [card('c-bad')], cases: [kase('k-bad')] });
  manifest.contents.cards.sha256 = `sha256:${'0'.repeat(64)}`;
  await writeFile(join(badDir, 'manifest.json'), JSON.stringify(manifest));
  const garbageDir = join(home, 'packages', 'garbage', '1');
  await mkdir(garbageDir, { recursive: true });
  await writeFile(join(garbageDir, 'manifest.json'), '{ not json');

  const loaded = await loadPackages({ home });
  assert.deepEqual(loaded.packages.map((p) => p.packageId), ['good']);
  assert.equal(loaded.unavailable.length, 2);
  const broken = loaded.unavailable.find((u) => u.packageId === 'broken' || u.dir === badDir);
  assert.match(broken.reason, /digest-mismatch:cards/);
  assert.equal(loaded.packages[0].active, true);

  const found = await findCases({ home, query: 'exposure' });
  assert.deepEqual(found.results.map((r) => r.card.cardId), ['c-good']);
  assert.equal(found.complete, false);
  assert.ok(found.warnings.some((w) => w.code === 'package-unavailable' && /digest-mismatch:cards/.test(w.reason ?? '')));
  assert.equal((await showCard({ home, cardId: 'c-good' })).cardId, 'c-good');
});

test('validatePackageData catches schema, duplicate, dangling and digest problems', () => {
  const base = {
    manifest: { schema: PACKAGE_SCHEMA, packageId: 'p', version: 1, revocationLedgerRev: 0, contents: { cards: { sha256: 'sha256:' + '1'.repeat(64) }, cases: { sha256: 'sha256:' + '2'.repeat(64) } } },
    cards: [card('c1', { supportCaseIds: ['k1'] })],
    cases: [kase('k1')],
    sources: [],
  };
  assert.equal(validatePackageData(base).ok, true);
  const dupCard = validatePackageData({ ...base, cards: [base.cards[0], base.cards[0]] });
  assert.equal(dupCard.ok, false);
  assert.ok(dupCard.errors.some((e) => e.includes('duplicate-card')));
  const danglingSource = validatePackageData({ ...base, sources: [src('src-1')], cards: [card('c1', { supportCaseIds: ['k1'], sourceId: 'src-nope' })] });
  assert.equal(danglingSource.ok, false);
  assert.ok(danglingSource.errors.some((e) => e.startsWith('dangling-source')));
  const missingDigest = validatePackageData({ ...base, manifest: { ...base.manifest, contents: { cards: base.manifest.contents.cards } } });
  assert.ok(missingDigest.errors.includes('missing-content-digest:cases'));
  const mismatch = validatePackageData({ ...base, fileDigests: { cards: 'sha256:' + 'f'.repeat(64) } });
  assert.ok(mismatch.errors.includes('digest-mismatch:cards'));
  const badSchema = validatePackageData({ ...base, manifest: { ...base.manifest, schema: 'other/1' } });
  assert.equal(badSchema.ok, false);
});

test('home resolution and read-only default behaviour (explicit home > env > root > studio)', async () => {
  const root = await tempDir('af-exp-root-');
  const home = await tempDir('af-exp-explicit-');
  assert.equal(resolveExperienceHome({ home, root }), home);
  const prev = process.env.OPENFILM_EXPERIENCE_HOME;
  try {
    process.env.OPENFILM_EXPERIENCE_HOME = home;
    assert.equal(resolveExperienceHome({ root }), home);
    const explicit = join(home, 'explicit-wins');
    assert.equal(resolveExperienceHome({ root, home: explicit }), explicit);
    delete process.env.OPENFILM_EXPERIENCE_HOME;
    assert.equal(resolveExperienceHome({ root }), join(root, '.film', 'experience'));
  } finally {
    if (prev == null) delete process.env.OPENFILM_EXPERIENCE_HOME;
    else process.env.OPENFILM_EXPERIENCE_HOME = prev;
  }
  const empty = await tempDir('af-exp-empty-');
  const loaded = await loadPackages({ home: empty });
  assert.deepEqual(loaded.packages, []);
  assert.equal(loaded.revocationLedgerRev, 0);
  const emptySub = join(await tempDir('af-exp-empty2-'), 'not-created-yet');
  const missing = await findCases({ home: emptySub, query: 'anything' });
  assert.deepEqual(missing.results, []);
  assert.equal(missing.total, 0);
  assert.equal(missing.complete, true);
  assert.equal(existsSync(emptySub), false, 'reads never create the experience home');

  /* project-bound default home is <root>/.film/experience */
  const proj = await tempDir('af-exp-proj-');
  const projHome = join(proj, '.film', 'experience');
  await installInline(projHome, { packageId: 'p', cards: [card('c-proj', { question: 'exposure', supportCaseIds: ['k-proj'] })], cases: [kase('k-proj', { question: 'exposure' })] });
  const viaRoot = await findCases({ root: proj, query: 'exposure' });
  assert.equal(viaRoot.results[0].card.cardId, 'c-proj');
});

/* ── routes, RRF and dedupe ──────────────────────────────────────────────── */

test('text + structure routes fuse with RRF 1/(60+rank) and deterministic caseId tie-break', async () => {
  const home = await tempDir('af-exp-rrf-');
  const cases = [
    kase('caseA', { question: 'a', structure: { cutOffsetSec: 0.31, shotSize: 'medium', actionPhase: 'reach' } }),
    kase('caseB', { question: 'a', structure: { cutOffsetSec: 0.30, shotSize: 'medium', actionPhase: 'reach' } }),
    kase('caseC', { question: 'a', structure: { shotSize: 'wide', actionPhase: 'pull' } }),
  ];
  const cards = [
    card('card-a', { question: 'zoom', supportCaseIds: ['caseA'] }),
    card('card-b', { question: 'zoom punctuation', supportCaseIds: ['caseB'] }),
    card('card-c', { question: 'zoom', supportCaseIds: ['caseC'] }),
  ];
  await installInline(home, { packageId: 'rrf', cases, cards });

  const query = { text: 'zoom punctuation', structure: { cutOffsetSec: { value: 0.31, tolerance: 0.05 }, shotSize: 'medium', actionPhase: 'reach' } };
  const res = await findCases({ home, query, limit: 10 });
  assert.equal(res.total, 3);
  assert.deepEqual(res.results.map((r) => r.case.caseId), ['caseA', 'caseB', 'caseC']);

  const expected = 1 / (RRF_K + 1) + 1 / (RRF_K + 2);
  assert.ok(Math.abs(res.results[0].score - expected) < 1e-12, `caseA score ${res.results[0].score}`);
  assert.ok(Math.abs(res.results[1].score - expected) < 1e-12, `caseB score ${res.results[1].score}`);
  assert.ok(Math.abs(res.results[2].score - 1 / (RRF_K + 3)) < 1e-12, `caseC score ${res.results[2].score}`);

  const routesA = Object.fromEntries(res.results[0].routes.map((r) => [r.route, r.rank]));
  assert.deepEqual(routesA, { text: 2, structure: 1 });
  const routesB = Object.fromEntries(res.results[1].routes.map((r) => [r.route, r.rank]));
  assert.deepEqual(routesB, { text: 1, structure: 2 });
  assert.deepEqual(res.results[2].routes.map((r) => r.route), ['text']);
  const struct = res.results[0].routes.find((r) => r.route === 'structure');
  assert.ok(struct.matchedFields.includes('case.structure.cutOffsetSec'));
  assert.ok(struct.matchedFields.includes('case.structure.shotSize'));
  assert.ok(struct.matchedFields.includes('case.structure.actionPhase'));
  assert.ok(struct.excerpt.includes('caseA'));

  /* deterministic across repeated calls */
  const again = await findCases({ home, query, limit: 10 });
  assert.deepEqual(again.results.map((r) => r.case.caseId), ['caseA', 'caseB', 'caseC']);
  assert.deepEqual(again.results.map((r) => r.score), res.results.map((r) => r.score));

  /* structure-only query does not run a text route, missing modality is skipped */
  const structOnly = await findCases({ home, query: { structure: { cutOffsetSec: { value: 0.31, tolerance: 0.05 } } } });
  assert.deepEqual(structOnly.results.map((r) => r.case.caseId), ['caseA', 'caseB']);
  assert.ok(structOnly.results.every((r) => r.routes.every((x) => x.route === 'structure')));
  const textOnly = await findCases({ home, query: { text: 'zoom' } });
  assert.ok(textOnly.results.every((r) => r.routes.every((x) => x.route === 'text')));
  assert.ok(textOnly.results.every((r) => r.routes.length === 1));
  const textOnlyAgain = await findCases({ home, query: { text: 'zoom' } });
  assert.ok(textOnlyAgain.results.every((r) => typeof r.score === 'number'));

  /* vector route absent: skipped with a warning, text still contributes */
  const withVector = await findCases({ home, query: 'zoom', routes: ['text', 'vector'] });
  assert.ok(withVector.results.length > 0);
  assert.ok(withVector.warnings.some((w) => w.code === 'route-unavailable' && w.route === 'vector'));
  assert.equal(withVector.complete, false);
});

test('text route exposes matched fields, excerpt and dialogue timecodes', async () => {
  const home = await tempDir('af-exp-text-');
  await installInline(home, {
    packageId: 'txt',
    cases: [kase('k-time', { question: 'subtitle timing', dialogue: [{ text: 'keep the subtitle line short', start: 1.5, end: 3.2 }] })],
    cards: [card('c-time', { question: 'subtitle pacing', supportCaseIds: ['k-time'] })],
  });
  const res = await findCases({ home, query: 'subtitle' });
  assert.equal(res.results.length, 1);
  const route = res.results[0].routes[0];
  assert.equal(route.route, 'text');
  assert.ok(route.matchedFields.includes('case.dialogue[0]'));
  assert.ok(route.excerpt.includes('subtitle'));
  assert.deepEqual(route.timecodes, [{ field: 'case.dialogue[0]', start: 1.5, end: 3.2 }]);
});

test('alias normalization dedupes per canonical case+fingerprint+version and keeps different approaches', async () => {
  const home = await tempDir('af-exp-alias-');
  const sources = [src('src-1', { fingerprint: 'fp-shared' })];
  const cases = [
    kase('case-alias', { aliasOf: 'case-canon', sourceFingerprint: 'fp-shared', question: 'tempo' }),
    kase('case-canon', { sourceFingerprint: 'fp-shared', question: 'tempo' }),
  ];
  const cards = [
    card('card-alias', { question: 'tempo', supportCaseIds: ['case-alias', 'case-canon'] }),
    card('card-other', { question: 'tempo', supportCaseIds: ['case-canon'] }),
  ];
  await installInline(home, { packageId: 'alias', sources, cases, cards });
  const res = await findCases({ home, query: 'tempo', limit: 10 });
  assert.equal(res.total, 2);
  assert.deepEqual(res.results.map((r) => r.card.cardId), ['card-alias', 'card-other']);
  assert.equal(res.results.filter((r) => r.card.cardId === 'card-alias').length, 1);
  assert.ok(Math.abs(res.results[0].score - 1 / (RRF_K + 1)) < 1e-12);
  assert.ok(Math.abs(res.results[1].score - 1 / (RRF_K + 2)) < 1e-12);
  assert.equal(res.results[0].case.caseId, 'case-alias');
  assert.equal(res.results[1].case.caseId, 'case-canon');
});

test('material requirements and scope filters exclude non-applicable cards', async () => {
  const home = await tempDir('af-exp-material-');
  await installInline(home, {
    packageId: 'pub',
    scope: 'public',
    cases: [kase('k-mat', { question: 'exposure' })],
    cards: [card('c-needs-audio', { question: 'exposure', supportCaseIds: ['k-mat'], requirements: { hasAudio: true, sourceTypes: ['video'] } })],
  });
  const noMaterials = await findCases({ home, query: 'exposure', limit: 10 });
  assert.equal(noMaterials.results.length, 0);
  const withMaterials = await findCases({ home, query: { text: 'exposure', materials: { types: ['video'], hasAudio: true } }, limit: 10 });
  assert.deepEqual(withMaterials.results.map((r) => r.card.cardId), ['c-needs-audio']);
  const mat = { types: ['video'], hasAudio: true };
  const wrongScope = await findCases({ home, query: { text: 'exposure', scope: 'personal', materials: mat } });
  assert.equal(wrongScope.results.length, 0);
  const rightScope = await findCases({ home, query: { text: 'exposure', scope: 'public', materials: mat } });
  assert.equal(rightScope.results.length, 1);
});

test('showCard selects requested or highest published version from the active package', async () => {
  const home = await tempDir('af-exp-versions-');
  await installInline(home, {
    packageId: 'ver',
    cards: [
      card('c-multi', { version: 1, question: 'first version', supportCaseIds: ['k-ver'] }),
      card('c-multi', { version: 2, question: 'second version', supportCaseIds: ['k-ver'] }),
    ],
    cases: [kase('k-ver', { question: 'exposure' })],
  });
  assert.equal((await showCard({ home, cardId: 'c-multi' })).version, 2);
  assert.equal((await showCard({ home, cardId: 'c-multi', version: 1 })).question, 'first version');
  assert.equal((await showCard({ home, cardId: 'c-multi', version: 2 })).question, 'second version');
  await assert.rejects(() => showCard({ home, cardId: 'c-multi', version: 3 }), (e) => e.code === 'card-missing');
  await assert.rejects(() => showCard({ home, cardId: 'c-multi', version: 0 }), (e) => e.code === 'invalid-argument' && e.exitCode === 2);
  await assert.rejects(() => showCard({ home, cardId: '' }), (e) => e.code === 'invalid-argument');
});

/* ── two-phase revocation ────────────────────────────────────────────────── */

test('two-phase revocation hides immediately, survives interruption, resumes cleanup, and rollback/cache cannot resurrect', async () => {
  const home = await tempDir('af-exp-revoke-');
  const project = await tempDir('af-exp-feedback-');
  const userDir = await tempDir('af-exp-user-');
  await mkdir(userDir, { recursive: true });
  const userFile = join(userDir, 'source-src-1.mp4');
  await writeFile(userFile, 'precious user source');

  const sources = [src('src-1'), src('src-2')];
  const cases = [
    kase('k-1', { sourceId: 'src-1', question: 'alpha' }),
    kase('k-2', { sourceId: 'src-2', question: 'alpha' }),
  ];
  const cards = [
    card('c-1', { question: 'alpha', supportCaseIds: ['k-1'], sourceId: 'src-1' }),
    card('c-2', { question: 'alpha', supportCaseIds: ['k-2'], sourceId: 'src-2' }),
  ];
  await installInline(home, { packageId: 'pkg', sources, cases, cards });
  assert.equal((await findCases({ home, query: 'alpha' })).total, 2);

  /* seed managed caches/derived/index and keep a copy of the package outside the home as an "old package" */
  await mkdir(join(home, 'cache'), { recursive: true });
  await mkdir(join(home, 'derived'), { recursive: true });
  await writeFile(join(home, 'cache', 'vector-src1.json'), JSON.stringify({ sourceId: 'src-1', cards: ['c-1'] }));
  await writeFile(join(home, 'cache', 'vector-src2.json'), JSON.stringify({ sourceId: 'src-2', cards: ['c-2'] }));
  await writeFile(join(home, 'derived', 'embeddings.jsonl'), `${JSON.stringify({ sourceId: 'src-1', vec: [1, 2] })}\n${JSON.stringify({ sourceId: 'src-2', vec: [3, 4] })}\n`);
  await writeFile(join(home, 'index', 'alias-map.json'), JSON.stringify({ 'src-1': 'c-1' }));
  const backup = join(await tempDir('af-exp-backup-'), 'pkg-v1');
  await cp(join(home, 'packages', 'pkg', '1'), backup, { recursive: true });

  /* phase 1: revoking, cleanup interrupted */
  const first = await revokeSource({ home, sourceId: 'src-1', reason: 'rights withdrawal', interruptCleanup: true, now: 5000 });
  assert.equal(first.state, 'revoking');
  assert.equal(first.interrupted, true);
  assert.equal(first.revocationLedgerRev, 1);
  let ledger = await loadRevocationLedger({ home });
  assert.equal(ledger.sources['src-1'].state, 'revoking');
  assert.equal(ledger.revocationLedgerRev, 1);
  /* cache still present because cleanup has not run yet */
  assert.equal(existsSync(join(home, 'cache', 'vector-src1.json')), true);

  /* hidden immediately from find/show */
  const during = await findCases({ home, query: 'alpha', limit: 10 });
  assert.deepEqual(during.results.map((r) => r.card.cardId), ['c-2']);
  assert.equal(during.total, 1);
  await assert.rejects(() => showCard({ home, cardId: 'c-1' }), (e) => e.code === 'card-missing');
  assert.equal((await showCard({ home, cardId: 'c-2' })).cardId, 'c-2');
  /* delivery/use feedback is refused right away; historical revert stays recordable */
  await assert.rejects(
    () => recordFeedback({ root: project, home, taskId: 't-rev', eventId: 'e-deliver', payload: { kind: 'retrieved', cardId: 'c-1', sourceRefs: ['src-1'] }, now: 5000 }),
    (e) => e.code === 'source-revoked' && e.exitCode === 2,
  );
  await assert.rejects(
    () => recordFeedback({ root: project, home, taskId: 't-rev', eventId: 'e-card', payload: { kind: 'retrieved', cardId: 'c-1' }, now: 5000 }),
    (e) => e.code === 'card-revoked' && e.exitCode === 2,
  );
  const revertDuring = await recordFeedback({ root: project, home, taskId: 't-rev', eventId: 'e-revert', payload: { kind: 'reverted', cardId: 'c-1', userReason: 'rights issue' }, now: 5000 });
  assert.equal(revertDuring.kind, 'reverted');

  /* resume phase 2: cleanup completes and verifies */
  const resumed = await resumeRevocations({ home, now: 6000 });
  assert.deepEqual(resumed.resumed, ['src-1']);
  assert.equal(resumed.states['src-1'], 'revoked');
  assert.deepEqual(resumed.errors, {});
  ledger = await loadRevocationLedger({ home });
  assert.equal(ledger.sources['src-1'].state, 'revoked');
  assert.equal(ledger.sources['src-1'].revocationLedgerRev ?? ledger.revocationLedgerRev, 1);
  assert.ok(ledger.sources['src-1'].removedCaseIds.includes('k-1'));
  assert.ok(ledger.sources['src-1'].removedCardIds.includes('c-1'));
  assert.equal(existsSync(join(home, 'cache', 'vector-src1.json')), false);
  assert.equal(existsSync(join(home, 'cache', 'vector-src2.json')), true);
  assert.equal(existsSync(join(home, 'index', 'alias-map.json')), false);
  /* derived files that mention the revoked source are dropped as a whole; unrelated ones stay */
  assert.equal(existsSync(join(home, 'derived', 'embeddings.jsonl')), false);
  await writeFile(join(home, 'derived', 'embeddings-other.jsonl'), `${JSON.stringify({ sourceId: 'src-2', vec: [5, 6] })}\n`);
  assert.equal((await findCases({ home, query: 'alpha', limit: 10 })).total, 1);
  assert.equal(existsSync(join(home, 'derived', 'embeddings-other.jsonl')), true);
  assert.equal(await readFile(userFile, 'utf8'), 'precious user source');
  const loaded = await loadPackages({ home });
  assert.deepEqual(loaded.packages[0].cases.map((c) => c.caseId), ['k-2']);
  assert.deepEqual(loaded.packages[0].cards.map((c) => c.cardId), ['c-2']);
  const refs = JSON.parse(await readFile(join(home, 'index', 'refs.json'), 'utf8'));
  assert.equal(refs.sources['src-1'], undefined);
  assert.ok(refs.sources['src-2']);

  /* still hidden after completion and replay is idempotent */
  const after = await findCases({ home, query: 'alpha', limit: 10 });
  assert.deepEqual(after.results.map((r) => r.card.cardId), ['c-2']);
  await assert.rejects(() => showCard({ home, cardId: 'c-1' }), (e) => e.code === 'card-missing');
  const replay = await revokeSource({ home, sourceId: 'src-1', now: 7000 });
  assert.equal(replay.replayed, true);
  assert.equal(replay.state, 'revoked');
  assert.equal(replay.revocationLedgerRev, 1);

  /* old package + stale cache copied back cannot resurrect the revoked case */
  await rm(join(home, 'packages', 'pkg', '1'), { recursive: true, force: true });
  await cp(backup, join(home, 'packages', 'pkg', '1'), { recursive: true });
  await writeFile(join(home, 'cache', 'vector-src1.json'), JSON.stringify({ sourceId: 'src-1', cards: ['c-1'] }));
  const rolledBack = await findCases({ home, query: 'alpha', limit: 10 });
  assert.deepEqual(rolledBack.results.map((r) => r.card.cardId), ['c-2']);
  await assert.rejects(() => showCard({ home, cardId: 'c-1' }), (e) => e.code === 'card-missing');
  /* and an old package cannot be re-installed over the newer ledger */
  await assert.rejects(
    () => installPackage({ home, dir: backup, now: 7000 }),
    (e) => e.code === 'revocation-regression' && e.exitCode === 2,
  );
});

/* ── ledger monotonicity and package-local revocation union ──────────────── */

test('global ledger is monotonic, rejects regressions, and unions with package-local revocations', async () => {
  const home = await tempDir('af-exp-ledger-');
  const sources = [src('src-local'), src('src-other')];
  const cases = [
    kase('k-local', { sourceId: 'src-local', question: 'alpha' }),
    kase('k-other', { sourceId: 'src-other', question: 'alpha' }),
  ];
  const cards = [
    card('c-local', { question: 'alpha', supportCaseIds: ['k-local'], sourceId: 'src-local' }),
    card('c-other', { question: 'alpha', supportCaseIds: ['k-other'], sourceId: 'src-other' }),
  ];
  await installInline(home, { packageId: 'pkg', sources, cases, cards, extra: { revocations: ['src-local'] } });

  /* package-local revocation alone hides the source */
  const localOnly = await findCases({ home, query: 'alpha', limit: 10 });
  assert.deepEqual(localOnly.results.map((r) => r.card.cardId), ['c-other']);
  await assert.rejects(() => showCard({ home, cardId: 'c-local' }), (e) => e.code === 'card-missing');
  /* effective availability (global ∪ package-local) also gates delivery/use feedback */
  const project = await tempDir('af-exp-ledger-proj-');
  await assert.rejects(
    () => recordFeedback({ root: project, home, taskId: 't-loc', eventId: 'e-loc-src', payload: { kind: 'retrieved', cardId: 'c-local', sourceRefs: ['src-local'] }, now: 1000 }),
    (e) => e.code === 'source-revoked' && e.exitCode === 2,
  );
  await assert.rejects(
    () => recordFeedback({ root: project, home, taskId: 't-loc', eventId: 'e-loc-card', payload: { kind: 'adopted', cardId: 'c-local' }, now: 1000 }),
    (e) => e.code === 'card-revoked' && e.exitCode === 2,
  );

  const emptyLedger = await loadRevocationLedger({ home });
  assert.equal(emptyLedger.revocationLedgerRev, 0);
  const manifest = { revocations: ['src-local'] };
  assert.equal(isRevokedSource('src-local', { ledger: emptyLedger, manifest }), true);
  assert.equal(isRevokedSource('src-other', { ledger: emptyLedger, manifest }), false);
  const items = [{ id: 'a', sourceRefs: ['src-local'] }, { id: 'b', sourceRefs: ['src-other'] }, { id: 'c', sources: ['src-local', 'src-other'] }];
  assert.deepEqual(filterRevoked({ items, ledger: emptyLedger, manifest }).map((i) => i.id), ['b']);
  assert.deepEqual([...revokedSourcesOf(emptyLedger, manifest)], ['src-local']);

  /* global revocation adds to, never overrides, package-local */
  const rev = await revokeSource({ home, sourceId: 'src-other', now: 8000 });
  assert.equal(rev.state, 'revoked');
  assert.equal(rev.revocationLedgerRev, 1);
  const none = await findCases({ home, query: 'alpha', limit: 10 });
  assert.equal(none.total, 0);
  assert.deepEqual(none.results, []);
  await assert.rejects(() => showCard({ home, cardId: 'c-other' }), (e) => e.code === 'card-missing');

  /* monotonic ledger */
  await assert.rejects(() => advanceRevocationLedger({ home, to: 0 }), (e) => e.code === 'revocation-regression' && e.exitCode === 2);
  assert.equal((await loadRevocationLedger({ home })).revocationLedgerRev, 1);
  const advanced = await advanceRevocationLedger({ home, to: 3, now: 9000, reason: 'quarterly sync' });
  assert.equal(advanced.revocationLedgerRev, 3);
  const bumped = await advanceRevocationLedger({ home, by: 1, now: 9001 });
  assert.equal(bumped.revocationLedgerRev, 4);
  assert.equal((await advanceRevocationLedger({ home, to: 4 })).revocationLedgerRev, 4);
  assert.equal((await loadRevocationLedger({ home })).revocationLedgerRev, 4);
  await assert.rejects(() => advanceRevocationLedger({ home, by: -1 }), (e) => e.code === 'revocation-regression');

  /* installing an older-rev package is rejected and leaves the pointer alone */
  const pointerBefore = await readFile(join(home, 'current.json'), 'utf8');
  await assert.rejects(
    () => installInline(home, { packageId: 'stale', version: 1, sources: [src('src-new')], cases: [kase('k-new', { sourceId: 'src-new', question: 'beta' })], cards: [card('c-new', { question: 'beta', supportCaseIds: ['k-new'], sourceId: 'src-new' })], extra: { revocationLedgerRev: 1 } }),
    (e) => e.code === 'revocation-regression' && e.exitCode === 2,
  );
  assert.equal(await readFile(join(home, 'current.json'), 'utf8'), pointerBefore);
  /* a package built at the current global rev installs fine */
  const fresh = await installInline(home, { packageId: 'fresh', version: 1, sources: [src('src-new')], cases: [kase('k-new', { sourceId: 'src-new', question: 'beta' })], cards: [card('c-new', { question: 'beta', supportCaseIds: ['k-new'], sourceId: 'src-new' })], extra: { revocationLedgerRev: 4 } });
  assert.equal(fresh.revocationLedgerRev, 4);
  assert.equal((await findCases({ home, query: 'beta' })).results[0].card.cardId, 'c-new');

  /* corrupt ledger fails closed */
  const corruptHome = await tempDir('af-exp-badledger-');
  await writeFile(join(corruptHome, 'revocation-ledger.json'), '{ nope');
  await assert.rejects(() => loadRevocationLedger({ home: corruptHome }), (e) => e.code === 'revocation-ledger-invalid' && e.exitCode === 1);
  const failClosed = await findCases({ home: corruptHome, query: 'anything' });
  assert.deepEqual(failClosed.results, []);
  assert.equal(failClosed.complete, false);
  assert.ok(failClosed.warnings.some((w) => w.code === 'revocation-ledger-unavailable'));
});

/* ── feedback (T14) ──────────────────────────────────────────────────────── */

test('recordFeedback is idempotent by eventId, rejects payload conflicts, validates kinds and writes atomically', async () => {
  const root = await tempDir('af-exp-fb-');
  const home = await tempDir('af-exp-fbhome-');
  const payload = { kind: 'retrieved', cardId: 'card-1', cardVersion: 1, hitReason: 'text', sourceRefs: ['src-1'] };
  const first = await recordFeedback({ root, home, taskId: 't17', eventId: 'evt-1', payload, now: 1000 });
  assert.equal(first.schema, FEEDBACK_SCHEMA);
  assert.equal(first.eventId, 'evt-1');
  assert.equal(first.taskId, 't17');
  assert.equal(first.kind, 'retrieved');
  assert.equal(first.cardId, 'card-1');
  assert.equal(first.cardVersion, 1);
  assert.equal(first.hitReason, 'text');
  assert.match(first.payloadHash, /^sha256:[0-9a-f]{64}$/);
  assert.deepEqual(first.sourceRefs, ['src-1']);
  assert.equal(first.processing.state, 'recorded');
  assert.equal(first.recordedAt, new Date(1000).toISOString());
  const file = join(root, '.film', 'auto-edit', 'tasks', 't17', 'feedback', 'evt-1.json');
  const stored = JSON.parse(await readFile(file, 'utf8'));
  assert.deepEqual(stored, first);

  /* replay with a differently ordered but equivalent payload is a no-op returning the existing record */
  const reordered = { sourceRefs: ['src-1'], hitReason: 'text', cardVersion: 1, cardId: 'card-1', kind: 'retrieved' };
  const replay = await recordFeedback({ root, home, taskId: 't17', eventId: 'evt-1', payload: reordered, now: 9999 });
  assert.deepEqual(replay, first);
  assert.equal(JSON.parse(await readFile(file, 'utf8')).recordedAt, first.recordedAt);
  assert.deepEqual((await readdir(join(root, '.film', 'auto-edit', 'tasks', 't17', 'feedback'))).sort(), ['evt-1.json']);

  /* same event id, different payload → conflict, existing record preserved */
  await assert.rejects(
    () => recordFeedback({ root, home, taskId: 't17', eventId: 'evt-1', payload: { ...payload, hitReason: 'structure' }, now: 10000 }),
    (e) => e.code === 'event-id-conflict' && e.exitCode === 2,
  );
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), first);

  /* event id embedded in payload must match */
  await assert.rejects(
    () => recordFeedback({ root, home, taskId: 't17', eventId: 'evt-x', payload: { kind: 'provided', eventId: 'other' } }),
    (e) => e.code === 'invalid-event' && e.exitCode === 2,
  );
  /* invalid kind is rejected without writing a file */
  await assert.rejects(
    () => recordFeedback({ root, home, taskId: 't17', eventId: 'evt-bad', payload: { kind: 'clicked', cardId: 'card-1' } }),
    (e) => e.code === 'invalid-event' && e.exitCode === 2 && /one of/.test(e.message),
  );
  assert.equal(existsSync(join(root, '.film', 'auto-edit', 'tasks', 't17', 'feedback', 'evt-bad.json')), false);
  assert.deepEqual(EVENT_KINDS, ['retrieved', 'provided', 'tried', 'adopted', 'reverted']);

  /* every kind records; ties to tried/adopted are reflected on the record */
  await recordFeedback({ root, home, taskId: 't17', eventId: 'evt-provided', payload: { kind: 'provided', cardId: 'card-1', cardVersion: 1 }, now: 2000 });
  await recordFeedback({ root, home, taskId: 't17', eventId: 'evt-tried', payload: { kind: 'tried', cardId: 'card-1', cardVersion: 1, candidateDiff: { cuts: 2 } }, now: 3000 });
  const adopted = await recordFeedback({ root, home, taskId: 't17', eventId: 'evt-adopted', payload: { kind: 'adopted', cardId: 'card-1', cardVersion: 1 }, now: 4000 });
  assert.equal(adopted.adopted, true);
  const summary = await feedbackSummary({ root, taskId: 't17' });
  assert.equal(summary.counts.retrieved, 1);
  assert.equal(summary.counts.provided, 1);
  assert.equal(summary.counts.tried, 1);
  assert.equal(summary.counts.adopted, 1);
  assert.equal(summary.counts.reverted, 0);
  assert.equal(summary.counts.total, 4);
  assert.ok(summary.byCard['card-1@1']);
});

test('a bare revert never becomes preference evidence; only explicit userReason does', async () => {
  const root = await tempDir('af-exp-pref-');
  const home = await tempDir('af-exp-prefhome-');
  const bare = await recordFeedback({
    root, home, taskId: 't18', eventId: 'rev-bare',
    payload: { kind: 'reverted', cardId: 'card-2', cardVersion: 1, candidateDiff: { removed: 'card-2' }, rework: { cuts: 3 } },
    now: 1000,
  });
  assert.equal(bare.explicit, false);
  assert.equal(bare.userReason, null);
  assert.equal(isPreferenceEvidence(bare), false);

  const changed = await recordFeedback({
    root, home, taskId: 't18', eventId: 'chg-bare',
    payload: { kind: 'reverted', cardId: 'card-2', cardVersion: 1, reason: 'changed mind' },
    now: 2000,
  });
  assert.equal(changed.explicit, false, 'a generic reason field is not an explicit userReason');
  assert.equal(isPreferenceEvidence(changed), false);

  const explicit = await recordFeedback({
    root, home, taskId: 't18', eventId: 'rev-explicit',
    payload: { kind: 'reverted', cardId: 'card-2', cardVersion: 1, userReason: '  节奏太赶，保留原来的停顿  ' },
    now: 3000,
  });
  assert.equal(explicit.explicit, true);
  assert.equal(explicit.userReason, '节奏太赶，保留原来的停顿');
  assert.equal(isPreferenceEvidence(explicit), true);

  const summary = await feedbackSummary({ root, taskId: 't18' });
  assert.equal(summary.counts.reverted, 3);
  assert.equal(summary.events.length, 3, 'raw events stay separate');
  assert.equal(summary.preferenceInference, 'explicit-user-reason-only');
  assert.deepEqual(summary.preferenceEvidence.map((p) => p.eventId), ['rev-explicit']);
  assert.equal(summary.preferenceEvidence[0].userReason, '节奏太赶，保留原来的停顿');
  assert.deepEqual(preferenceEvidenceOf([bare, changed, explicit]).map((p) => p.eventId), ['rev-explicit']);

  /* read back from disk */
  const stored = await feedbackEvents({ root, taskId: 't18' });
  assert.equal(stored.events.length, 3);
  assert.deepEqual(stored.events.map((e) => e.eventId), ['rev-bare', 'chg-bare', 'rev-explicit']);
  assert.deepEqual(stored.warnings, []);
  const all = await feedbackEvents({ root });
  assert.deepEqual(all.taskIds, ['t18']);
});

/* ── held-out eval leakage (T15) ─────────────────────────────────────────── */

test('leakageCheck quarantines same-series/creator/source-material/near-duplicate eval groups', () => {
  const evalSetIds = ['e1', 'e2', 'e3', 'e4', 'e5'];
  const cases = [
    { caseId: 'e1', sourceMaterialId: 'material-A' },
    { caseId: 'i1', sourceMaterialId: 'material-A' },
    { caseId: 'e2', series: 'series-X' },
    { caseId: 'i2', seriesId: 'series-X' },
    { caseId: 'e3', creator: 'Alice' },
    { caseId: 'i3', author: 'Alice' },
    { caseId: 'e4', creator: 'Bob' },
    { caseId: 'i4', creator: 'Bob', nearDuplicateOf: 'e4' },
    { caseId: 'e5', creator: 'Carol' },
  ];
  const res = leakageCheck({ cases, evalSetIds });
  assert.equal(res.schema, LEAKAGE_SCHEMA);
  assert.deepEqual(res.evalSetIds, evalSetIds);
  assert.deepEqual(res.quarantinedIds, ['e1', 'e2', 'e3', 'e4']);
  assert.deepEqual(res.evalSet, ['e5']);
  assert.equal(res.clean, false);
  assert.deepEqual(res.leakedGroups.map((g) => g.type), ['creator', 'creator', 'near-duplicate', 'series', 'source-material']);
  assert.deepEqual(res.leakedGroups.find((g) => g.type === 'series').evalIds, ['e2']);
  assert.deepEqual(res.leakedGroups.find((g) => g.type === 'series').otherIds, ['i2']);
  assert.deepEqual(res.leakedGroups.find((g) => g.type === 'near-duplicate').evalIds, ['e4']);
  assert.deepEqual(res.leakedGroups.find((g) => g.type === 'near-duplicate').otherIds, ['i4']);

  /* a nearDuplicateOf reference alone (without shared creator) leaks its target */
  const ndOnly = leakageCheck({ evalSetIds: ['e6'], cases: [{ caseId: 'e6', creator: 'Erin' }, { caseId: 'i6', creator: 'Frank', nearDuplicateOf: 'e6' }] });
  assert.deepEqual(ndOnly.quarantinedIds, ['e6']);
  assert.equal(ndOnly.leakedGroups[0].type, 'near-duplicate');
  assert.deepEqual(ndOnly.leakedGroups[0].evalIds, ['e6']);
  assert.deepEqual(ndOnly.leakedGroups[0].otherIds, ['i6']);

  const clean = leakageCheck({ cases: [{ caseId: 'e5', creator: 'Carol' }, { caseId: 'i5', creator: 'Dan' }], evalSetIds: ['e5'] });
  assert.equal(clean.clean, true);
  assert.deepEqual(clean.quarantinedIds, []);
  assert.deepEqual(clean.evalSet, ['e5']);

  /* explicit groups: a group spanning eval and non-eval leaks even without case metadata */
  const explicit = leakageCheck({
    evalSetIds: ['s1', 's2', 's3'],
    groups: [
      { groupId: 'series-1', ids: ['s1', 's9'], type: 'series' },
      { ids: ['s2', 's8'] },
      { groupId: 'near-1', ids: ['s3'], nearDuplicateOf: 'i7' },
    ],
  });
  assert.deepEqual(explicit.quarantinedIds, ['s1', 's2', 's3']);
  assert.deepEqual(explicit.evalSet, []);
  assert.equal(explicit.leakedGroups.length, 3);

  /* splitEvalGroups keeps quarantined + non-eval samples in induction and leaves eval clean */
  const split = splitEvalGroups({ cases, evalSetIds });
  assert.deepEqual(split.evalIds, ['e5']);
  assert.deepEqual(split.evalSetIds, evalSetIds);
  assert.deepEqual(split.quarantinedIds, ['e1', 'e2', 'e3', 'e4']);
  for (const id of ['e1', 'e2', 'e3', 'e4', 'i1', 'i2', 'i3', 'i4']) assert.ok(split.inductionIds.includes(id), id);
  assert.equal(split.inductionIds.includes('e5'), false);
  assert.equal(split.evalIds.some((id) => split.inductionIds.includes(id)), false);
  assert.equal(split.clean, false);
});

test('sourceRefsOf reads the supported source reference shapes', () => {
  assert.deepEqual(sourceRefsOf({ sourceId: 'a' }), ['a']);
  assert.deepEqual(sourceRefsOf({ sourceRefs: ['a', { sourceId: 'b' }] }), ['a', 'b']);
  assert.deepEqual(sourceRefsOf({ sources: [{ sourceId: 'c' }], sourceIds: ['d'], source: 'e' }), ['c', 'd', 'e']);
  assert.deepEqual(sourceRefsOf({ sourceId: 'a', sourceRefs: ['a'] }), ['a']);
  assert.deepEqual(sourceRefsOf(null), []);
});

/* ── manifest path safety ────────────────────────────────────────────────── */

test('validatePackageData rejects traversal, absolute, drive, UNC, ADS, reserved and dot-only content paths', () => {
  const base = {
    manifest: {
      schema: PACKAGE_SCHEMA, packageId: 'p', version: 1, revocationLedgerRev: 0,
      contents: { cards: { sha256: `sha256:${'1'.repeat(64)}` }, cases: { sha256: `sha256:${'2'.repeat(64)}` } },
    },
    cards: [card('c1', { supportCaseIds: ['k1'] })],
    cases: [kase('k1')],
    sources: [],
  };
  const badPaths = [
    '../escape.jsonl',
    'data/../../escape.jsonl',
    '/abs/path.jsonl',
    'C:\\abs\\cards.jsonl',
    'C:cards.jsonl',
    '\\\\server\\share\\cards.jsonl',
    'cards:ads',
    'cards.jsonl::$DATA',
    'NUL',
    '.',
  ];
  for (const bad of badPaths) {
    const manifest = { ...base.manifest, contents: { ...base.manifest.contents, cards: { ...base.manifest.contents.cards, path: bad } } };
    const res = validatePackageData({ ...base, manifest });
    assert.equal(res.ok, false, bad);
    assert.ok(res.errors.includes('path-denied:cards'), `${bad}: ${res.errors.join(', ')}`);
  }
  const badSources = { ...base.manifest, contents: { ...base.manifest.contents, sources: { path: '../sources.jsonl' } } };
  const resSources = validatePackageData({ ...base, manifest: badSources });
  assert.equal(resSources.ok, false);
  assert.ok(resSources.errors.includes('path-denied:sources'));
  const resDigests = validatePackageData({ ...base, fileDigests: { '../escape.jsonl': `sha256:${'1'.repeat(64)}` } });
  assert.equal(resDigests.ok, false);
  assert.ok(resDigests.errors.includes('path-denied:fileDigests'));
});

test('install and load reject malicious manifest content paths without reading outside files', async () => {
  const sources = [src('src-1')];
  const cases = [kase('k-evil', { question: 'evil', sourceId: 'src-1' })];
  const cards = [card('c-evil', { question: 'evil', supportCaseIds: ['k-evil'], sourceId: 'src-1' })];
  const cardsText = `${cards.map((c) => JSON.stringify(c)).join('\n')}\n`;
  const casesText = `${cases.map((c) => JSON.stringify(c)).join('\n')}\n`;
  const cardsDigest = `sha256:${sha256Hex(Buffer.from(cardsText, 'utf8'))}`;
  const casesDigest = `sha256:${sha256Hex(Buffer.from(casesText, 'utf8'))}`;
  const root = await tempDir('af-exp-evil-');
  /* a valid cards file outside the package: if traversal were followed, install would accept it */
  await writeFile(join(root, 'escape.jsonl'), cardsText);
  const badPaths = ['../escape.jsonl', '../../../escape.jsonl', '/abs/path.jsonl', 'C:\\abs\\cards.jsonl', 'cards:ads'];
  for (const [i, bad] of badPaths.entries()) {
    const dir = join(root, `pkg-${i}`);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'cases.jsonl'), casesText);
    const manifest = {
      schema: PACKAGE_SCHEMA, packageId: `evil-${i}`, version: 1, scope: 'public', sources,
      contents: {
        cards: { path: bad, sha256: cardsDigest },
        cases: { path: 'cases.jsonl', sha256: casesDigest },
      },
      revocationLedgerRev: 0,
    };
    await writeFile(join(dir, 'manifest.json'), JSON.stringify(manifest));

    const home = join(root, `home-${i}`);
    await assert.rejects(
      () => installPackage({ home, dir, now: 1000 }),
      (e) => e.code === 'path-denied' && e.exitCode === 2,
      bad,
    );
    assert.equal(existsSync(join(home, 'current.json')), false, `${bad}: no pointer written`);
    assert.equal(existsSync(join(home, 'packages')), false, `${bad}: nothing copied`);

    /* the same manifest under home/packages is reported unavailable and never loaded */
    const evilDir = join(home, 'packages', 'evil', '1');
    await mkdir(evilDir, { recursive: true });
    await writeFile(join(evilDir, 'manifest.json'), JSON.stringify(manifest));
    await writeFile(join(evilDir, 'cases.jsonl'), casesText);
    const loaded = await loadPackages({ home });
    assert.equal(loaded.packages.length, 0, `${bad}: not loaded`);
    assert.equal(loaded.unavailable.length, 1, bad);
    assert.match(loaded.unavailable[0].reason, /path-denied/, bad);
  }

  const inlineHome = join(root, 'home-inline');
  await assert.rejects(
    () => installPackage({
      home: inlineHome,
      manifest: { packageId: 'inline-evil', version: 1, sources, contents: { cards: { path: '../escape.jsonl', sha256: cardsDigest } } },
      cards,
      cases,
    }),
    (e) => e.code === 'package-invalid' && /path-denied:cards/.test(e.message),
  );
  assert.equal(existsSync(join(inlineHome, 'current.json')), false);
});

test('symlinked content path escaping the package directory is denied on install, load and find', async (t) => {
  const linkErrors = new Set(['EPERM', 'EACCES', 'EINVAL', 'ENOSYS']);
  const root = await tempDir('af-exp-symlink-');
  const outside = join(root, 'outside');
  const pkgDir = join(root, 'pkg');
  await mkdir(outside, { recursive: true });
  await mkdir(pkgDir, { recursive: true });
  const cards = [card('c-link', { question: 'linked', supportCaseIds: ['k-link'] })];
  const cases = [kase('k-link', { question: 'linked' })];
  const cardsText = `${cards.map((c) => JSON.stringify(c)).join('\n')}\n`;
  const casesText = `${cases.map((c) => JSON.stringify(c)).join('\n')}\n`;
  await writeFile(join(outside, 'cards.jsonl'), cardsText);
  await writeFile(join(pkgDir, 'cases.jsonl'), casesText);

  let linked = false;
  try {
    await symlink(outside, join(pkgDir, 'link'), process.platform === 'win32' ? 'junction' : 'dir');
    linked = true;
  } catch (e) {
    try {
      await symlink(outside, join(pkgDir, 'link'), 'dir');
      linked = true;
    } catch (err) {
      if (!linkErrors.has(e.code) && !linkErrors.has(err.code)) throw err;
    }
  }
  if (!linked) {
    t.skip('symlink or junction creation is not permitted on this account');
    return;
  }

  const manifest = {
    schema: PACKAGE_SCHEMA, packageId: 'linked', version: 1, scope: 'public', sources: [],
    contents: {
      cards: { path: 'link/cards.jsonl', sha256: `sha256:${sha256Hex(Buffer.from(cardsText, 'utf8'))}` },
      cases: { path: 'cases.jsonl', sha256: `sha256:${sha256Hex(Buffer.from(casesText, 'utf8'))}` },
    },
    revocationLedgerRev: 0,
  };
  await writeFile(join(pkgDir, 'manifest.json'), JSON.stringify(manifest));

  const home = join(root, 'home');
  await assert.rejects(
    () => installPackage({ home, dir: pkgDir, now: 1000 }),
    (e) => e.code === 'path-denied' && e.exitCode === 2,
  );
  assert.equal(existsSync(join(home, 'current.json')), false);

  const evilDir = join(home, 'packages', 'linked', '1');
  await mkdir(evilDir, { recursive: true });
  await writeFile(join(evilDir, 'manifest.json'), JSON.stringify(manifest));
  await writeFile(join(evilDir, 'cases.jsonl'), casesText);
  await symlink(outside, join(evilDir, 'link'), process.platform === 'win32' ? 'junction' : 'dir');

  const loaded = await loadPackages({ home });
  assert.equal(loaded.packages.length, 0);
  assert.equal(loaded.unavailable.length, 1);
  assert.match(loaded.unavailable[0].reason, /path-denied/);
  const found = await findCases({ home, query: 'linked' });
  assert.equal(found.total, 0);
  assert.deepEqual(found.results, []);
});

test('revocation cleanup refuses path-escaping manifests and never rewrites outside files', async () => {
  const home = await tempDir('af-exp-cleanup-evil-');
  const dir = join(home, 'packages', 'evil', '1');
  await mkdir(dir, { recursive: true });
  const victim = join(home, 'packages', 'evil', 'victim.jsonl');
  const victimText = `${JSON.stringify(card('c-victim', { question: 'victim', sourceId: 'src-1' }))}\n`;
  const casesText = `${JSON.stringify(kase('k-victim', { question: 'victim', sourceId: 'src-1' }))}\n`;
  await writeFile(victim, victimText);
  await writeFile(join(dir, 'cases.jsonl'), casesText);
  const manifest = {
    schema: PACKAGE_SCHEMA, packageId: 'evil', version: 1, scope: 'public', sources: [], revocationLedgerRev: 0,
    contents: {
      cards: { path: '../victim.jsonl', sha256: `sha256:${sha256Hex(Buffer.from(victimText, 'utf8'))}` },
      cases: { path: 'cases.jsonl', sha256: `sha256:${sha256Hex(Buffer.from(casesText, 'utf8'))}` },
    },
  };
  await writeFile(join(dir, 'manifest.json'), JSON.stringify(manifest));
  const res = await revokeSource({ home, sourceId: 'src-1', now: 5000 });
  assert.equal(res.state, 'revoking', 'cleanup fails closed for a path-escaping manifest');
  assert.match(String(res.error ?? ''), /path-denied/);
  assert.equal(await readFile(victim, 'utf8'), victimText, 'outside file is untouched');
  assert.deepEqual(JSON.parse(await readFile(join(dir, 'manifest.json'), 'utf8')), manifest, 'package manifest is untouched');
});

test('legitimate nested manifest content paths still install, load and query', async () => {
  const root = await tempDir('af-exp-nested-');
  const dir = join(root, 'pkg');
  await mkdir(join(dir, 'data'), { recursive: true });
  await mkdir(join(dir, 'meta'), { recursive: true });
  const cards = [card('c-nest', { question: 'nested path', supportCaseIds: ['k-nest'] })];
  const cases = [kase('k-nest', { question: 'nested path' })];
  const cardsText = `${cards.map((c) => JSON.stringify(c)).join('\n')}\n`;
  const casesText = `${cases.map((c) => JSON.stringify(c)).join('\n')}\n`;
  const sourcesText = `${JSON.stringify(src())}\n`;
  await writeFile(join(dir, 'data', 'cards.jsonl'), cardsText);
  await writeFile(join(dir, 'data', 'cases.jsonl'), casesText);
  await writeFile(join(dir, 'meta', 'sources.jsonl'), sourcesText);
  const manifest = {
    schema: PACKAGE_SCHEMA, packageId: 'nested', version: 1, scope: 'public',
    contents: {
      cards: { path: 'data/cards.jsonl', sha256: `sha256:${sha256Hex(Buffer.from(cardsText, 'utf8'))}`, count: 1 },
      cases: { path: 'data\\cases.jsonl', sha256: `sha256:${sha256Hex(Buffer.from(casesText, 'utf8'))}`, count: 1 },
      sources: { path: 'meta/sources.jsonl', sha256: `sha256:${sha256Hex(Buffer.from(sourcesText, 'utf8'))}` },
    },
    revocationLedgerRev: 0,
  };
  await writeFile(join(dir, 'manifest.json'), JSON.stringify(manifest));
  const home = join(root, 'home');
  const res = await installPackage({ home, dir, now: 1000 });
  assert.equal(res.packageId, 'nested');
  const loaded = await loadPackages({ home });
  assert.deepEqual(loaded.unavailable, []);
  assert.deepEqual(loaded.packages[0].cases.map((c) => c.caseId), ['k-nest']);
  const found = await findCases({ home, query: 'nested path' });
  assert.deepEqual(found.results.map((r) => r.card.cardId), ['c-nest']);
});
