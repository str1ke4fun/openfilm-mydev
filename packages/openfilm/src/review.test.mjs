import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, mkdir, readFile, appendFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import {
  REVIEW_SCHEMA, parseRatio, coerceTarget, parseTargetSpec, targetsFromPlan, normalizeExplicitTargets, applyTargets,
  deriveDone, waiverEffective, isNeverWaivable, isHumanOnly, isHostHuman, readReview, reviewPath, reviewStatus,
  runReview, waiveItem, unwaiveItem, confirmWaiver, recordSignoff, renderFileOf,
} from './review.mjs';

const BASE_FILM = [
  '<meta name="viewport" content="width=1920, height=1080">',
  '<section>',
  ...[0, 1, 2, 3, 4].map((i) => `  <video id="${'abcde'[i]}" src="${'abcde'[i]}.mp4#t=0,2" at="${i * 2}"></video>`),
  '</section>',
].join('\n');

const approvedPlan = (extra = {}) => ({
  schema: 'openfilm.plan/0',
  revision: 1,
  status: 'approved',
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
  brief: { goal: 'Make a 10 second montage', duration: 10, ratio: '16:9' },
  decisions: [{ questionId: null, via: 'host', answer: 'approve', decidedBy: 'person', at: '2026-12-01T00:00:00.000Z' }],
  ...extra,
});

async function makeProject(opts = {}) {
  const root = await mkdtemp(join(tmpdir(), 'of-review-'));
  await mkdir(join(root, '.film'), { recursive: true });
  await writeFile(join(root, 'film.html'), opts.film ?? BASE_FILM);
  for (const f of opts.files ?? ['a.mp4', 'b.mp4', 'c.mp4', 'd.mp4', 'e.mp4']) {
    await mkdir(dirname(join(root, f)), { recursive: true });
    await writeFile(join(root, f), f);
  }
  for (const [name, data] of Object.entries(opts.extraFiles ?? {})) {
    await mkdir(dirname(join(root, name)), { recursive: true });
    await writeFile(join(root, name), data);
  }
  if (opts.render !== false) await writeFile(join(root, `${basename(root)}.mp4`), 'render');
  if (opts.assets) await writeFile(join(root, '.film', 'assets.json'), JSON.stringify({ schema: 'openfilm.assets/0', assets: opts.assets }));
  if (opts.plan !== undefined) await writeFile(join(root, '.film', 'plan.json'), typeof opts.plan === 'string' ? opts.plan : JSON.stringify(opts.plan));
  if (opts.settings) await writeFile(join(root, '.film', 'settings.json'), JSON.stringify(opts.settings));
  return root;
}

function deps(over = {}) {
  return {
    probeMedia: () => ({ duration: 10, width: 1920, height: 1080, fps: 30, hasVideo: true, hasAudio: true }),
    watchFile: async () => [],
    loudnessOf: () => ({ lufs: -14.0, peak: -1.5 }),
    ...over,
  };
}

const itemOf = (review, id) => review.items.find((it) => it.id === id);

/* ── targets ─────────────────────────────────────────────────────────────── */

test('target specs parse item=value, delete on empty value, and reject bad items and values', () => {
  assert.deepEqual(parseTargetSpec('duration.total=60'), { item: 'duration.total', value: 60, delete: false, from: 'cli' });
  assert.deepEqual(parseTargetSpec('format.ratio=9:16'), { item: 'format.ratio', value: '9:16', delete: false, from: 'cli' });
  assert.deepEqual(parseTargetSpec('pace.shotLength=2.5'), { item: 'pace.shotLength', value: { p50: 2.5 }, delete: false, from: 'cli' });
  assert.deepEqual(parseTargetSpec('pace.shotLength=1:2:4'), { item: 'pace.shotLength', value: { p25: 1, p50: 2, p75: 4 }, delete: false, from: 'cli' });
  assert.deepEqual(parseTargetSpec('sound.loudness=-16'), { item: 'sound.loudness', value: -16, delete: false, from: 'cli' });
  assert.equal(parseTargetSpec('sound.loudness=').delete, true);
  assert.deepEqual(parseTargetSpec('beat.alignment=0.7', { from: 'person' }), { item: 'beat.alignment', value: 0.7, delete: false, from: 'person' });
  assert.throws(() => parseTargetSpec('nope=1'), (e) => e.code === 'unknown-target' && e.exitCode === 2);
  assert.throws(() => parseTargetSpec('duration.total'), (e) => e.code === 'invalid-target' && e.exitCode === 2);
  assert.throws(() => parseTargetSpec('duration.total=-1'), (e) => e.code === 'invalid-target');
  assert.throws(() => coerceTarget('sound.loudness', -3), (e) => e.code === 'invalid-target');
  assert.throws(() => coerceTarget('beat.alignment', 1.5), (e) => e.code === 'invalid-target');
  assert.throws(() => coerceTarget('format.ratio', 'wide'), (e) => e.code === 'invalid-target');
  assert.equal(parseRatio('16:9'), 16 / 9);
  assert.equal(parseRatio('1920x1080'), 1920 / 1080);
  assert.equal(parseRatio('16×9'), 16 / 9);
  assert.equal(parseRatio('wide'), null);
});

test('plan targets seed the merge; CLI overrides plan; a person target is locked against CLI', () => {
  const plan = targetsFromPlan(approvedPlan({ brief: { duration: 60, ratio: '9:16', delivery: 'H.264, loudness -16 LUFS' } }));
  assert.deepEqual(plan, { 'duration.total': 60, 'format.ratio': '9:16', 'sound.loudness': -16 });
  let targets = applyTargets({}, plan, normalizeExplicitTargets(['duration.total=30'], undefined, 'cli'));
  assert.deepEqual(targets['duration.total'], { value: 30, from: 'cli' });
  assert.deepEqual(targets['format.ratio'], { value: '9:16', from: 'plan' });
  assert.deepEqual(targets['sound.loudness'], { value: -16, from: 'plan' });
  // carried cli targets survive a rerun without the flag; plan entries are refreshed from the plan
  targets = applyTargets(targets, { 'format.ratio': '1:1' }, []);
  assert.deepEqual(targets['duration.total'], { value: 30, from: 'cli' });
  assert.deepEqual(targets['format.ratio'], { value: '1:1', from: 'plan' });
  // a person target overrides CLI and plan and cannot be overwritten or deleted by the CLI
  targets = applyTargets(targets, plan, normalizeExplicitTargets(['duration.total=45'], undefined, 'person'));
  assert.deepEqual(targets['duration.total'], { value: 45, from: 'person' });
  targets = applyTargets(targets, plan, normalizeExplicitTargets(['duration.total=10'], undefined, 'cli'));
  assert.deepEqual(targets['duration.total'], { value: 45, from: 'person' });
  assert.throws(() => applyTargets(targets, plan, normalizeExplicitTargets(['duration.total='], undefined, 'cli')), (e) => e.code === 'target-locked' && e.exitCode === 2);
  targets = applyTargets(targets, plan, normalizeExplicitTargets(['duration.total='], undefined, 'person'));
  assert.equal(targets['duration.total'], undefined);
  // --loudness is an explicit CLI target
  const loud = normalizeExplicitTargets(undefined, -18, 'cli');
  assert.deepEqual(loud, [{ item: 'sound.loudness', value: -18, delete: false, from: 'cli' }]);
  assert.throws(() => normalizeExplicitTargets(undefined, -2, 'cli'), (e) => e.code === 'invalid-target');
});

/* ── deriveDone ──────────────────────────────────────────────────────────── */

const item = (id, status, extra = {}) => ({ id, status, ...extra });
const baseReview = (extra = {}) => ({
  schema: REVIEW_SCHEMA, createdAt: '2026-12-01T00:00:00.000Z', filmRev: 'sha256:aaa', render: { path: 'p.mp4', mtime: null, duration: 10 },
  ref: null, mode: 'copilot', targets: {}, items: [item('render.exists', 'pass')], waivers: [], signoff: null,
  ...extra,
});
const accept = (filmRev = 'sha256:aaa') => ({ decision: 'accept', note: null, by: 'human', via: 'host', filmRev, at: '2026-12-01T00:00:00.000Z' });

test('deriveDone follows the seven-state order', () => {
  assert.equal(deriveDone(null, { reviewExists: false }).status, 'not-reviewed');
  assert.equal(deriveDone(baseReview(), { renderExists: false, filmRev: 'sha256:aaa' }).status, 'no-render');
  assert.equal(deriveDone(baseReview(), { filmRev: 'sha256:bbb' }).status, 'stale');
  assert.equal(deriveDone(baseReview(), { filmRev: 'sha256:aaa', renderMtimeMs: 100, filmMtimeMs: 200 }).status, 'stale');
  assert.equal(deriveDone(baseReview({ items: [item('render.exists', 'pass'), item('tech.missing-media', 'fail', { blocking: true })] }), { filmRev: 'sha256:aaa' }).status, 'failing');
  assert.equal(deriveDone(baseReview(), { filmRev: 'sha256:aaa' }).status, 'needs-signoff');
  assert.equal(deriveDone(baseReview({ signoff: accept() }), { filmRev: 'sha256:aaa' }).status, 'done');
  const waived = baseReview({
    items: [item('render.exists', 'pass'), item('plan.shots.s1', 'fail', { blocking: true })],
    waivers: [{ item: 'plan.shots.s1', reason: 'ok', by: 'agent', at: 'x', confirmedBy: null }],
    signoff: accept(),
  });
  assert.equal(deriveDone(waived, { filmRev: 'sha256:aaa', mode: 'copilot' }).status, 'failing', 'an agent waiver is only a proposal in copilot, so the blocking item still fails');
  assert.deepEqual(deriveDone(waived, { filmRev: 'sha256:aaa', mode: 'autopilot' }), { status: 'done-with-waivers', blocking: [], warnings: [], waived: ['plan.shots.s1'] });
  const confirmed = baseReview({
    items: [item('render.exists', 'pass'), item('plan.shots.s1', 'fail', { blocking: true })],
    waivers: [{ item: 'plan.shots.s1', reason: 'ok', by: 'agent', at: 'x', confirmedBy: { by: 'human', via: 'host', at: 'y' } }],
    signoff: accept(),
  });
  assert.equal(deriveDone(confirmed, { filmRev: 'sha256:aaa', mode: 'copilot' }).status, 'done-with-waivers');
  // autopilot skips the signoff requirement
  assert.equal(deriveDone(baseReview(), { filmRev: 'sha256:aaa', mode: 'autopilot' }).status, 'done');
  // warnings list non-blocking fails and warns, but not info items
  const warned = baseReview({ items: [item('render.exists', 'pass'), item('duration.total', 'fail', { blocking: false }), item('render.watch', 'warn'), item('tech.synthetic-disclosure', 'warn', { level: 'info' })] });
  assert.deepEqual(deriveDone(warned, { filmRev: 'sha256:aaa', mode: 'autopilot' }).warnings, ['duration.total', 'render.watch']);
});

test('deriveDone ignores agent-written signoff and done, and rejects stale signoffs', () => {
  const agentSigned = baseReview({ signoff: { decision: 'accept', by: 'agent', via: 'agent', filmRev: 'sha256:aaa' } });
  assert.equal(deriveDone(agentSigned, { filmRev: 'sha256:aaa' }).status, 'needs-signoff');
  const tampered = baseReview({ signoff: accept(), done: { status: 'done', blocking: [] } });
  assert.equal(deriveDone(tampered, { filmRev: 'sha256:bbb' }).status, 'stale', 'a stored done never overrides disk state');
  const oldSignoff = baseReview({ signoff: accept('sha256:old') });
  assert.equal(deriveDone(oldSignoff, { filmRev: 'sha256:aaa' }).status, 'needs-signoff');
  // host revise -> failing with signoff.revise, never waivable by an agent
  const revised = baseReview({ signoff: { decision: 'revise', note: 'tighten the intro', by: 'human', via: 'host', filmRev: 'sha256:aaa' } });
  const d = deriveDone(revised, { filmRev: 'sha256:aaa', mode: 'autopilot' });
  assert.equal(d.status, 'failing');
  assert.deepEqual(d.blocking, ['signoff.revise']);
  assert.equal(waiverEffective({ item: 'signoff.revise', by: 'agent', confirmedBy: null }, 'autopilot'), false);
  assert.equal(isHumanOnly('signoff.revise'), true);
  assert.equal(isNeverWaivable('render.exists'), true);
  assert.equal(isNeverWaivable('tech.missing-media'), true);
  assert.equal(isNeverWaivable('tech.overlap'), true);
  assert.equal(isNeverWaivable('plan.preserve.0'), false);
  assert.equal(isHumanOnly('plan.preserve.0'), true);
  assert.equal(isHostHuman('human'), true);
  assert.equal(isHostHuman({ via: 'agent', by: 'human' }), false);
  assert.equal(isHostHuman({ via: 'host', by: 'person' }), true);
  // a waiver on a never-waivable item never takes effect even when "confirmed"
  const bad = baseReview({ items: [item('render.exists', 'pass'), item('render.watch', 'fail', { blocking: true })], waivers: [{ item: 'render.watch', by: 'human', confirmedBy: { via: 'host', by: 'human' } }] });
  assert.equal(deriveDone(bad, { filmRev: 'sha256:aaa', mode: 'autopilot' }).status, 'failing');
});

/* ── runReview basics ────────────────────────────────────────────────────── */

test('runReview writes .film/review.json, derives needs-signoff then done after a host signoff', async () => {
  const root = await makeProject({ plan: approvedPlan() });
  const review = await runReview(root, { deps: deps(), now: 1700000000000 });
  assert.equal(review.schema, REVIEW_SCHEMA);
  assert.equal(review.mode, 'copilot');
  assert.equal(review.render.path, `${basename(root)}.mp4`);
  assert.equal(review.done.status, 'needs-signoff');
  assert.equal(itemOf(review, 'duration.total').status, 'pass');
  assert.equal(itemOf(review, 'format.ratio').status, 'pass');
  assert.equal(itemOf(review, 'sound.loudness').status, 'pass');
  assert.equal(itemOf(review, 'render.duration').status, 'pass');
  assert.equal(itemOf(review, 'render.watch').status, 'pass');
  assert.equal(itemOf(review, 'plan.status').status, 'pass');
  assert.equal(itemOf(review, 'pace.cutsPerMinute').status, 'skip');
  const onDisk = JSON.parse(await readFile(reviewPath(root), 'utf8'));
  assert.equal(onDisk.done.status, 'needs-signoff');
  assert.equal(onDisk.targets['duration.total'].from, 'plan');

  // status re-derives from disk; a tampered done/signoff is ignored
  onDisk.done = { status: 'done', blocking: [], warnings: [], waived: [] };
  onDisk.signoff = { decision: 'accept', via: 'agent', by: 'agent', filmRev: onDisk.filmRev };
  await writeFile(reviewPath(root), JSON.stringify(onDisk));
  const st = await reviewStatus(root);
  assert.equal(st.status, 'needs-signoff');
  assert.equal(st.mode, 'copilot');

  const signed = await recordSignoff(root, { decision: 'accept', by: 'human', via: 'host' });
  assert.equal(signed.signoff.decision, 'accept');
  assert.equal(signed.done.status, 'done');
  const after = await reviewStatus(root);
  assert.equal(after.status, 'done');
  assert.equal(after.review.signoff.via, 'host');
});

test('review targets persist across runs and can be replaced or deleted', async () => {
  const root = await makeProject();
  let review = await runReview(root, { targets: ['duration.total=10', 'format.ratio=9:16'], deps: deps() });
  assert.deepEqual(review.targets['duration.total'], { value: 10, from: 'cli' });
  assert.equal(itemOf(review, 'duration.total').status, 'pass');
  assert.equal(itemOf(review, 'duration.total').targetFrom, 'cli');
  assert.equal(itemOf(review, 'format.ratio').status, 'fail');
  assert.equal(itemOf(review, 'format.ratio').blocking, true, 'a failing format target blocks');
  review = await runReview(root, { deps: deps() });
  assert.deepEqual(review.targets['duration.total'], { value: 10, from: 'cli' }, 'CLI targets persist until overwritten or deleted');
  assert.deepEqual(review.targets['format.ratio'], { value: '9:16', from: 'cli' });
  assert.equal(itemOf(review, 'format.ratio').status, 'fail');
  review = await runReview(root, { targets: ['duration.total=10.4', 'format.ratio='], deps: deps() });
  assert.deepEqual(review.targets['duration.total'], { value: 10.4, from: 'cli' });
  assert.equal(review.targets['format.ratio'], undefined);
  assert.equal(itemOf(review, 'format.ratio').status, 'skip');
  assert.match(itemOf(review, 'format.ratio').reason, /no aspect ratio target/);
  assert.equal(itemOf(review, 'duration.total').status, 'pass', '10 s is within 0.5 s of 10.4 s');
});

test('duration tolerance is max(0.5 s, 2%) and a failing duration target blocks', async () => {
  const root = await makeProject();
  // 10 s vs 10.4 s: within 0.5 s
  let r = await runReview(root, { targets: ['duration.total=10.4'], deps: deps() });
  assert.equal(itemOf(r, 'duration.total').status, 'pass');
  assert.equal(itemOf(r, 'duration.total').tolerance, 0.5);
  // 10 s vs 10.6 s: outside 0.5 s -> fail and block
  r = await runReview(root, { targets: ['duration.total=10.6'], deps: deps() });
  assert.equal(itemOf(r, 'duration.total').status, 'fail');
  assert.equal(itemOf(r, 'duration.total').blocking, true);
  assert.equal(itemOf(r, 'duration.total').targetFrom, 'cli');
  assert.equal(r.done.status, 'failing');
  assert.ok(r.done.blocking.includes('duration.total'));
  // 60 s target has a ±1.2 s tolerance; a person target cannot be overwritten by the CLI
  r = await runReview(root, { targets: ['duration.total=60'], targetFrom: 'person', deps: deps() });
  assert.equal(itemOf(r, 'duration.total').tolerance, 1.2);
  assert.equal(itemOf(r, 'duration.total').status, 'fail');
  assert.equal(itemOf(r, 'duration.total').blocking, true);
  assert.equal(itemOf(r, 'duration.total').targetFrom, 'person');
  r = await runReview(root, { targets: ['duration.total=10'], deps: deps() });
  assert.deepEqual(r.targets['duration.total'], { value: 60, from: 'person' }, 'a person target stays locked against CLI');
  // pace targets from the CLI fail without blocking; the same target from a person blocks
  const paceRoot = await makeProject();
  r = await runReview(paceRoot, { targets: ['pace.cutsPerMinute=12'], deps: deps() });
  assert.equal(itemOf(r, 'pace.cutsPerMinute').targetFrom, 'cli');
  assert.equal(itemOf(r, 'pace.cutsPerMinute').status, 'fail');
  assert.notEqual(itemOf(r, 'pace.cutsPerMinute').blocking, true);
  assert.equal(r.done.status, 'needs-signoff');
  r = await runReview(paceRoot, { targets: ['pace.cutsPerMinute=12'], targetFrom: 'person', deps: deps() });
  assert.equal(itemOf(r, 'pace.cutsPerMinute').targetFrom, 'person');
  assert.equal(itemOf(r, 'pace.cutsPerMinute').blocking, true);
  assert.equal(r.done.status, 'failing');
});

test('sound.loudness checks ±0.5 LU and true peak ≤ -1 dBTP, and reports silent audio', async () => {
  const root = await makeProject();
  let r = await runReview(root, { deps: deps({ loudnessOf: () => ({ lufs: -14.4, peak: -2 }) }) });
  assert.equal(itemOf(r, 'sound.loudness').status, 'pass');
  r = await runReview(root, { deps: deps({ loudnessOf: () => ({ lufs: -15.2, peak: -2 }) }) });
  assert.equal(itemOf(r, 'sound.loudness').status, 'fail');
  r = await runReview(root, { deps: deps({ loudnessOf: () => ({ lufs: -14, peak: -0.5 }) }) });
  assert.equal(itemOf(r, 'sound.loudness').status, 'fail');
  r = await runReview(root, { deps: deps({ loudnessOf: () => ({ lufs: -Infinity, peak: -Infinity }) }) });
  assert.equal(itemOf(r, 'sound.loudness').status, 'fail');
  assert.equal(itemOf(r, 'sound.loudness').value.silent, true);
  // --loudness overrides the default target
  r = await runReview(root, { loudness: -16, deps: deps({ loudnessOf: () => ({ lufs: -16, peak: -2 }) }) });
  assert.equal(itemOf(r, 'sound.loudness').target.lufs, -16);
  assert.equal(itemOf(r, 'sound.loudness').targetFrom, 'cli');
  assert.equal(itemOf(r, 'sound.loudness').status, 'pass');
  // a no-probe run skips the loudness measurement
  let called = false;
  r = await runReview(root, { noProbe: true, deps: deps({ loudnessOf: () => { called = true; return { lufs: -14, peak: -1 }; } }) });
  assert.equal(called, false);
  assert.equal(itemOf(r, 'sound.loudness').status, 'skip');
  assert.equal(itemOf(r, 'sound.loudness').reason, 'no-probe');
});

test('render.exists/fresh/duration/watch: missing render, stale render, flash fail, dark in a declared fade passes', async () => {
  // no render -> no-render
  let root = await makeProject({ render: false });
  let r = await runReview(root, { deps: deps() });
  assert.equal(r.done.status, 'no-render');
  assert.equal(itemOf(r, 'render.exists').status, 'fail');
  assert.equal(itemOf(r, 'render.exists').blocking, true);
  assert.equal(itemOf(r, 'render.duration').status, 'skip');
  assert.equal(itemOf(r, 'render.watch').status, 'skip');

  // render older than film.html -> stale, render.fresh fails blocking
  root = await makeProject();
  const renderFile = join(root, `${basename(root)}.mp4`);
  const { utimes } = await import('node:fs/promises');
  const past = new Date(Date.now() - 60_000);
  await utimes(renderFile, past, past);
  r = await runReview(root, { deps: deps() });
  assert.equal(itemOf(r, 'render.fresh').status, 'fail');
  assert.equal(itemOf(r, 'render.fresh').blocking, true);
  assert.equal(r.done.status, 'stale');

  // duration off by more than one frame -> fail
  root = await makeProject();
  r = await runReview(root, { deps: deps({ probeMedia: () => ({ duration: 10.2, fps: 30, hasVideo: true, hasAudio: true }) }) });
  assert.equal(itemOf(r, 'render.duration').status, 'fail');
  assert.equal(itemOf(r, 'render.duration').tolerance, 0.033333);

  // flash/jump fail blocking; dark/still warn; dark inside a declared fade is accepted
  const film = [
    '<meta name="viewport" content="width=1920, height=1080">',
    '<section>',
    ...[0, 1, 2, 3, 4].map((i) => `  <video id="${'abcde'[i]}" src="${'abcde'[i]}.mp4#t=0,2" at="${i * 2}"${i === 1 ? ' overrides=\'[{"fade":[0.5,0]}]\'' : ''}></video>`),
    '</section>',
  ].join('\n');
  root = await makeProject({ film });
  r = await runReview(root, { deps: deps({ watchFile: async () => [{ kind: 'dark', from: 2.0, to: 2.4 }, { kind: 'still', from: 5, to: 6 }] }) });
  assert.equal(itemOf(r, 'render.watch').status, 'warn');
  assert.equal(itemOf(r, 'render.watch').value.acceptedDark.length, 1);
  assert.equal(itemOf(r, 'render.watch').value.dark.length, 0);
  assert.equal(itemOf(r, 'render.watch').value.still.length, 1);
  r = await runReview(root, { deps: deps({ watchFile: async () => [{ kind: 'dark', from: 6, to: 8 }, { kind: 'flash', from: 1, to: 1.1 }] }) });
  assert.equal(itemOf(r, 'render.watch').status, 'fail');
  assert.equal(itemOf(r, 'render.watch').blocking, true);
  assert.equal(itemOf(r, 'render.watch').value.dark.length, 1, 'dark outside a fade is a warning finding');
  assert.equal(itemOf(r, 'render.watch').value.flash.length, 1);
  assert.ok(r.done.status === 'failing');
  // no-probe skips probes and renders no evidence
  let probed = 0;
  r = await runReview(root, { noProbe: true, deps: deps({ probeMedia: () => { probed += 1; return { duration: 10, fps: 30, hasVideo: true, hasAudio: true }; }, watchFile: async () => { probed += 1; return []; } }) });
  assert.equal(probed, 0);
  assert.equal(itemOf(r, 'render.duration').status, 'skip');
  assert.equal(itemOf(r, 'render.watch').status, 'skip');
});

test('tech warnings become items: overlap and missing-media fail blocking, synthetic disclosure is info, music-not-analyzed warns', async () => {
  const film = [
    '<meta name="viewport" content="width=1920, height=1080">',
    '<section>',
    '<video id="a" src="a.mp4#t=0,3" at="0"></video>',
    '<video id="b" src="missing.mp4#t=0,2" at="1"></video>',
    '</section>',
  ].join('\n');
  const root = await makeProject({
    film,
    files: ['a.mp4'],
    assets: [
      { id: 'm1', role: 'music', path: 'a.mp4' },
      { id: 'g1', role: 'generated', path: 'a.mp4', policy: { syntheticContentDisclosure: [{ in: 0, text: 'AI-generated content' }] } },
    ],
  });
  const r = await runReview(root, { deps: deps() });
  assert.equal(itemOf(r, 'tech.overlap').status, 'fail');
  assert.equal(itemOf(r, 'tech.overlap').blocking, true);
  assert.equal(itemOf(r, 'tech.missing-media').status, 'fail');
  assert.equal(itemOf(r, 'tech.missing-media').blocking, true);
  assert.equal(itemOf(r, 'tech.synthetic-disclosure').status, 'warn');
  assert.equal(itemOf(r, 'tech.synthetic-disclosure').level, 'info');
  assert.equal(itemOf(r, 'tech.music-not-analyzed').status, 'warn');
  assert.ok(r.done.blocking.includes('tech.missing-media'));
  assert.ok(!r.done.warnings.includes('tech.synthetic-disclosure'));
  // a never-waivable item rejects a waiver with exit 1 and leaves done failing
  await assert.rejects(() => waiveItem(root, { item: 'tech.missing-media', reason: 'it is fine' }), (e) => e.code === 'not-waivable' && e.exitCode === 1);
  await assert.rejects(() => waiveItem(root, { item: 'tech.overlap', reason: 'it is fine' }), (e) => e.code === 'not-waivable');
  // no review yet -> waive fails with not-reviewed
  const empty = await makeProject();
  await assert.rejects(() => waiveItem(empty, { item: 'tech.overlap', reason: 'x' }), (e) => e.code === 'not-reviewed' && e.exitCode === 1);
  await assert.rejects(() => waiveItem(root, { item: 'tech.music-not-analyzed', reason: '   ' }), (e) => e.code === 'invalid-arguments' && e.exitCode === 2);
  await assert.rejects(() => waiveItem(root, { item: 'tech.music-not-analyzed', reason: 'x', by: 'robot' }), (e) => e.code === 'invalid-arguments' && e.exitCode === 2);
});

/* ── waivers, signoff, modes ─────────────────────────────────────────────── */

test('a copilot agent waiver is a proposal (confirmedBy:null) and only takes effect after host confirmation', async () => {
  const plan = approvedPlan({ shots: [{ id: 's1', source: 'a.mp4', range: [0, 2], confidence: 'exact' }] });
  const root = await makeProject({ plan });
  // a.mp4 [0,2] covers the shot, so make it fail by pointing the plan at a broader range
  await writeFile(join(root, '.film', 'plan.json'), JSON.stringify(approvedPlan({ shots: [{ id: 's1', source: 'a.mp4', range: [0, 5], confidence: 'exact' }] })));
  let r = await runReview(root, { deps: deps() });
  const shot = itemOf(r, 'plan.shots.s1');
  assert.equal(shot.status, 'fail');
  assert.equal(shot.blocking, true);
  assert.equal(shot.value.coverage, 0.4);
  r = await recordSignoff(root, { decision: 'accept', by: 'human', via: 'host' });
  assert.equal(r.done.status, 'failing');

  const w = await waiveItem(root, { item: 'plan.shots.s1', reason: 'the wider range is not needed' });
  assert.equal(w.waiver.by, 'agent');
  assert.equal(w.waiver.confirmedBy, null);
  assert.equal(w.done.status, 'failing', 'copilot agent waiver does not take effect until a person confirms');
  assert.equal(JSON.parse(await readFile(reviewPath(root), 'utf8')).waivers[0].confirmedBy, null);

  // confirmation must come from the host
  await assert.rejects(() => confirmWaiver(root, { item: 'plan.shots.s1', via: 'agent', by: 'human' }), (e) => e.code === 'confirmation-required');
  await assert.rejects(() => confirmWaiver(root, { item: 'plan.shots.s1', via: 'host', by: 'agent' }), (e) => e.code === 'confirmation-required');
  const c = await confirmWaiver(root, { item: 'plan.shots.s1', by: 'human', via: 'host' });
  assert.deepEqual(c.waiver.confirmedBy, { by: 'human', via: 'host', at: c.waiver.confirmedBy.at });
  assert.equal(c.done.status, 'done-with-waivers');

  // unwaive restores failing
  const u = await unwaiveItem(root, { item: 'plan.shots.s1' });
  assert.equal(u.done.status, 'failing');
  await assert.rejects(() => unwaiveItem(root, { item: 'plan.shots.s1' }), (e) => e.code === 'not-waived' && e.exitCode === 1);

  // autopilot: an agent waiver takes effect directly, no signoff required
  await writeFile(join(root, '.film', 'settings.json'), JSON.stringify({ autonomy: { mode: 'autopilot' } }));
  r = await runReview(root, { deps: deps() });
  assert.equal(r.mode, 'autopilot');
  assert.equal(r.done.status, 'failing');
  r = await waiveItem(root, { item: 'plan.shots.s1', reason: 'autopilot says fine' });
  assert.equal(r.done.status, 'done-with-waivers');
});

test('human-only items reject an agent waiver but accept a host-confirmed person waiver; signoff revise blocks', async () => {
  // clip a only uses a.mp4#t=0,2, which does not contain the preserved [0,3] source range
  const plan = approvedPlan({ preserve: [{ clipId: 'a', sourceRange: [0, 3], reason: 'must keep' }] });
  const root = await makeProject({ plan });
  let r = await runReview(root, { deps: deps() });
  assert.equal(itemOf(r, 'plan.preserve.0').status, 'fail');
  assert.equal(itemOf(r, 'plan.preserve.0').blocking, true);
  assert.equal(r.done.status, 'failing');
  await assert.rejects(() => waiveItem(root, { item: 'plan.preserve.0', reason: 'drop it' }), (e) => e.code === 'not-waivable' && e.exitCode === 1);
  await assert.rejects(() => waiveItem(root, { item: 'plan.preserve.0', reason: 'drop it', by: 'human' }), (e) => e.code === 'confirmation-required');
  const w = await waiveItem(root, { item: 'plan.preserve.0', reason: 'person agreed', by: 'human', confirmedBy: { by: 'human', via: 'host', at: new Date().toISOString() } });
  assert.equal(w.done.status, 'needs-signoff', 'copilot still needs a signoff on the current film');
  const signed = await recordSignoff(root, { decision: 'accept', by: 'human', via: 'host' });
  assert.equal(signed.done.status, 'done-with-waivers');

  // host revise -> signoff.revise item, failing, needs a fresh review + signoff after the edit
  const rev = await recordSignoff(root, { decision: 'revise', note: 'tighten the intro', by: 'human', via: 'host' });
  assert.equal(rev.done.status, 'failing');
  assert.ok(rev.done.blocking.includes('signoff.revise'));
  assert.equal(itemOf(rev.review, 'signoff.revise').status, 'fail');
  const rev2 = await runReview(root, { deps: deps() });
  assert.equal(itemOf(rev2, 'signoff.revise').status, 'fail');
  assert.equal(rev2.done.status, 'failing');
  // after editing the film, the revise signoff no longer applies; the confirmed waiver is carried to the still-failing item
  await appendFile(join(root, 'film.html'), '\n<!-- edited -->\n');
  const fresh = await runReview(root, { deps: deps() });
  assert.equal(itemOf(fresh, 'signoff.revise'), undefined);
  assert.equal(fresh.signoff, null);
  assert.equal(itemOf(fresh, 'plan.preserve.0').status, 'fail');
  assert.equal(fresh.done.status, 'stale', 'the render predates the edited film, so re-render before expecting done');
  assert.ok(fresh.waivers.some((w) => w.item === 'plan.preserve.0' && w.confirmedBy), 'the confirmed waiver is carried to the still-failing item');
});

test('copilot and autopilot differ on plan.status; missing plan is a skip; invalid plan fails', async () => {
  const draft = approvedPlan({ status: 'draft', decisions: [] });
  let root = await makeProject({ plan: draft });
  let r = await runReview(root, { deps: deps() });
  assert.equal(itemOf(r, 'plan.status').status, 'fail');
  assert.equal(itemOf(r, 'plan.status').blocking, true);
  assert.equal(itemOf(r, 'plan.status').value, 'draft');
  assert.equal(r.done.status, 'failing');

  await writeFile(join(root, '.film', 'settings.json'), JSON.stringify({ autonomy: { mode: 'autopilot' } }));
  r = await runReview(root, { deps: deps() });
  assert.equal(r.mode, 'autopilot');
  assert.equal(itemOf(r, 'plan.status').status, 'warn');
  assert.notEqual(itemOf(r, 'plan.status').blocking, true);
  assert.equal(r.done.status, 'done', 'autopilot does not need a signoff; the plan warning does not block');
  assert.ok(r.done.warnings.includes('plan.status'));

  // no plan at all: only plan.status, as a skip
  root = await makeProject();
  r = await runReview(root, { deps: deps() });
  assert.equal(itemOf(r, 'plan.status').status, 'skip');
  assert.equal(itemOf(r, 'plan.questions'), undefined);
  assert.equal(r.done.status, 'needs-signoff');

  // corrupt plan: invalid, fails blocking in copilot
  root = await makeProject({ plan: '{ not json' });
  r = await runReview(root, { deps: deps() });
  assert.equal(itemOf(r, 'plan.status').status, 'fail');
  assert.equal(itemOf(r, 'plan.status').value, 'invalid');
  assert.equal(r.done.status, 'failing');
});

test('plan.questions requires every blocking question to be decided', async () => {
  const q = [{ id: 'q1', blocking: true, question: 'Which take?', options: ['a', 'b'] }];
  const at = '2026-12-01T00:00:00.000Z';
  let root = await makeProject({ plan: approvedPlan({ questions: q }) });
  let r = await runReview(root, { deps: deps() });
  assert.equal(itemOf(r, 'plan.questions').status, 'fail');
  assert.equal(itemOf(r, 'plan.questions').blocking, true);
  assert.deepEqual(itemOf(r, 'plan.questions').value.pending, ['q1']);
  // a timeout does not decide a question
  await writeFile(join(root, '.film', 'plan.json'), JSON.stringify(approvedPlan({ questions: q, decisions: [{ questionId: 'q1', answer: 'a', via: 'timeout', at }, ...approvedPlan().decisions] })));
  r = await runReview(root, { deps: deps() });
  assert.equal(itemOf(r, 'plan.questions').status, 'fail');
  await writeFile(join(root, '.film', 'plan.json'), JSON.stringify(approvedPlan({ questions: q, decisions: [{ questionId: 'q1', answer: 'a', via: 'host', decidedBy: 'person', at }, ...approvedPlan().decisions] })));
  r = await runReview(root, { deps: deps() });
  assert.equal(itemOf(r, 'plan.questions').status, 'pass');
});

test('plan.shots uses ≥50% visible source coverage; guess shots only warn', async () => {
  const root = await makeProject({
    plan: approvedPlan({ shots: [
      { id: 'ok', source: 'a.mp4', range: [0, 2], confidence: 'exact' },
      { id: 'half', source: 'b.mp4', range: [0, 4], confidence: 'exact' },
      { id: 'bad', source: 'c.mp4', range: [2, 4], confidence: 'exact' },
      { id: 'guess', source: 'd.mp4', range: [5, 10], confidence: 'guess' },
    ] }),
  });
  const r = await runReview(root, { deps: deps() });
  assert.equal(itemOf(r, 'plan.shots.ok').status, 'pass');
  assert.equal(itemOf(r, 'plan.shots.half').status, 'pass', 'clip b covers 2 of 4 s = 50%');
  assert.equal(itemOf(r, 'plan.shots.bad').value.coverage, 0);
  assert.equal(itemOf(r, 'plan.shots.bad').status, 'fail');
  assert.equal(itemOf(r, 'plan.shots.bad').blocking, true);
  assert.equal(itemOf(r, 'plan.shots.guess').status, 'warn');
  assert.notEqual(itemOf(r, 'plan.shots.guess').blocking, true);
  assert.equal(itemOf(r, 'plan.shots.guess').value.coverage, 0);
  assert.deepEqual(r.done.blocking, ['plan.shots.bad']);
});

test('plan.preserve checks existence, source range containment, hidden tracks and muted sound', async () => {
  const film = [
    '<meta name="viewport" content="width=1920, height=1080">',
    '<section>',
    '<video id="a" src="a.mp4#t=0,2" at="0"></video>',
    '<video id="b" src="b.mp4#t=0,2" at="2"></video>',
    '<audio id="m" src="m.mp3#t=0,2" at="4"></audio>',
    '</section>',
    '<section hidden><video id="h" src="c.mp4#t=0,2" at="0"></video></section>',
  ].join('\n');
  const plan = approvedPlan({ preserve: [
    { clipId: 'a', sourceRange: [0, 2] },
    { clipId: 'b', sourceRange: [0, 1.5] },
    { clipId: 'h', sourceRange: [0, 2] },
    { clipId: 'm', sourceRange: [0, 2] },
    { clipId: 'zz', sourceRange: [0, 1] },
  ] });
  let root = await makeProject({ film, files: ['a.mp4', 'b.mp4', 'c.mp4', 'm.mp3'], plan });
  let r = await runReview(root, { deps: deps() });
  assert.equal(itemOf(r, 'plan.preserve.0').status, 'pass');
  assert.equal(itemOf(r, 'plan.preserve.1').status, 'pass', 'the clip may use more source than the preserved range');
  assert.equal(itemOf(r, 'plan.preserve.2').status, 'fail', 'hidden track');
  assert.equal(itemOf(r, 'plan.preserve.3').status, 'pass', 'unmuted sound clip is fine');
  assert.equal(itemOf(r, 'plan.preserve.4').status, 'fail', 'missing clip');
  // muting the sound clip (volume=0) fails the preserved sound
  const mutedFilm = film.replace('src="m.mp3#t=0,2" at="4"', 'src="m.mp3#t=0,2" at="4" volume="0"');
  root = await makeProject({ film: mutedFilm, files: ['a.mp4', 'b.mp4', 'c.mp4', 'm.mp3'], plan });
  r = await runReview(root, { deps: deps() });
  assert.equal(itemOf(r, 'plan.preserve.3').status, 'fail');
  assert.match(itemOf(r, 'plan.preserve.3').reason, /muted/);
});

/* ── reference and pace ──────────────────────────────────────────────────── */

test('a video reference is always estimated: pace never fails, only warns', async () => {
  const root = await makeProject({ extraFiles: { 'ref.mp4': 'ref' } });
  let shotsCalled = 0;
  const r = await runReview(root, {
    ref: 'ref.mp4',
    deps: deps({ probeShots: async () => { shotsCalled += 1; return { duration: 10, shots: { confidence: 'exact', cuts: [{ t: 5, kind: 'cut' }, { t: 6, kind: 'flash' }] } }; } }),
  });
  assert.equal(shotsCalled, 1);
  assert.deepEqual(r.ref, { kind: 'video', path: 'ref.mp4', cutsFrom: 'probe:shots', confidence: 'estimated', duration: 10 });
  assert.equal(itemOf(r, 'pace.cutsPerMinute').status, 'warn', '12 vs 24 cuts/min, estimated reference -> warn, never fail');
  assert.equal(itemOf(r, 'pace.cutsPerMinute').confidence, 'estimated');
  assert.equal(itemOf(r, 'pace.cutsPerMinute').blocking, undefined);
  assert.equal(itemOf(r, 'pace.shotLength').status, 'warn');
  assert.equal(itemOf(r, 'pace.curve').status, 'warn');
  assert.equal(itemOf(r, 'pace.curve').blocking, undefined);
});

test('a film reference is exact: pace may fail but never blocks unless the target is from a person or the plan', async () => {
  const refFilm = [
    '<meta name="viewport" content="width=1920, height=1080">',
    '<section>',
    '<video id="r1" src="a.mp4#t=0,5" at="0"></video>',
    '<video id="r2" src="b.mp4#t=0,5" at="5"></video>',
    '</section>',
  ].join('\n');
  let root = await makeProject({ extraFiles: { 'ref.html': refFilm } });
  let r = await runReview(root, { ref: 'ref.html', deps: deps() });
  assert.deepEqual(r.ref, { kind: 'film', path: 'ref.html', cutsFrom: 'film.html', confidence: 'exact', duration: 10 });
  const cpm = itemOf(r, 'pace.cutsPerMinute');
  assert.equal(cpm.target, 6, 'one cut over 10 s = 6 cuts/min');
  assert.equal(cpm.status, 'fail', '24 vs 6 cuts/min: exact on both sides');
  assert.notEqual(cpm.blocking, true, 'a reference target never blocks');
  assert.equal(itemOf(r, 'pace.curve').status, 'warn', 'curve never fails');
  // same comparison against a person target blocks
  r = await runReview(root, { targets: ['pace.cutsPerMinute=6'], targetFrom: 'person', deps: deps() });
  assert.equal(itemOf(r, 'pace.cutsPerMinute').status, 'fail');
  assert.equal(itemOf(r, 'pace.cutsPerMinute').blocking, true);
  assert.equal(itemOf(r, 'pace.cutsPerMinute').targetFrom, 'person');
  // a plan target also blocks
  root = await makeProject({ plan: approvedPlan({ targets: { 'pace.cutsPerMinute': 6 } }) });
  r = await runReview(root, { deps: deps() });
  assert.equal(itemOf(r, 'pace.cutsPerMinute').targetFrom, 'plan');
  assert.equal(itemOf(r, 'pace.cutsPerMinute').blocking, true);
  // --no-probe with a video reference: reference items skip and no probe runs; a film reference still works
  let probed = 0;
  root = await makeProject({ extraFiles: { 'ref.mp4': 'ref', 'ref.html': refFilm } });
  r = await runReview(root, { ref: 'ref.mp4', noProbe: true, deps: deps({ probeShots: async () => { probed += 1; return { unavailable: 'no' }; } }) });
  assert.equal(probed, 0);
  assert.equal(r.ref, null);
  assert.equal(itemOf(r, 'pace.cutsPerMinute').status, 'skip');
  assert.match(itemOf(r, 'pace.cutsPerMinute').reason, /no-probe/);
  r = await runReview(root, { ref: 'ref.html', noProbe: true, deps: deps({ probeShots: async () => { probed += 1; return { unavailable: 'no' }; } }) });
  assert.equal(probed, 0);
  assert.equal(itemOf(r, 'pace.cutsPerMinute').status, 'fail');
});

test('shot length quantile targets compare p25/p50/p75 ratios within [0.75, 1.33]', async () => {
  // our shots are 2 s each: p25=p50=p75=2
  const root = await makeProject();
  let r = await runReview(root, { targets: ['pace.shotLength=2'], deps: deps() });
  assert.equal(itemOf(r, 'pace.shotLength').status, 'pass');
  assert.equal(itemOf(r, 'pace.shotLength').targetFrom, 'cli');
  assert.deepEqual(itemOf(r, 'pace.shotLength').value.ratios, { p50: 1 });
  r = await runReview(root, { targets: ['pace.shotLength=4'], targetFrom: 'person', deps: deps() });
  assert.equal(itemOf(r, 'pace.shotLength').status, 'fail');
  assert.equal(itemOf(r, 'pace.shotLength').blocking, true);
  assert.deepEqual(itemOf(r, 'pace.shotLength').value.ratios, { p50: 0.5 });
  r = await runReview(root, { targets: ['pace.shotLength=1.8:2:2.5'], targetFrom: 'person', deps: deps() });
  assert.equal(itemOf(r, 'pace.shotLength').status, 'pass');
  assert.deepEqual(Object.keys(itemOf(r, 'pace.shotLength').value.ratios).sort(), ['p25', 'p50', 'p75']);
});

/* ── beat alignment ──────────────────────────────────────────────────────── */

const MUSIC_FILM = [
  '<meta name="viewport" content="width=1920, height=1080">',
  '<section>',
  ...[0, 1, 2, 3, 4].map((i) => `  <video id="${'abcde'[i]}" src="${'abcde'[i]}.mp4#t=0,2" at="${i * 2}"></video>`),
  '  <audio id="m" src="m.mp3#t=0,10" at="0"></audio>',
  '</section>',
].join('\n');

test('beat.alignment reads sibling beat files, passes on the grid, warns off it, caps hypotheses and reports both octaves', async () => {
  const onBeats = { bpm: 120, confidence: 'estimated', beats: Array.from({ length: 21 }, (_, i) => i * 0.5) };
  const offBeats = { bpm: 120, confidence: 'estimated', beats: Array.from({ length: 21 }, (_, i) => i * 0.5 + 0.25) };
  let root = await makeProject({ film: MUSIC_FILM, files: ['a.mp4', 'b.mp4', 'c.mp4', 'd.mp4', 'e.mp4', 'm.mp3'], extraFiles: { 'm.beats.json': JSON.stringify(onBeats) } });
  let r = await runReview(root, { deps: deps() });
  const pass = itemOf(r, 'beat.alignment');
  assert.equal(pass.status, 'pass');
  assert.equal(pass.value.full, 1);
  assert.equal(pass.value.counted, 4);
  assert.equal(pass.confidence, 'estimated');
  assert.equal(pass.targetFrom, 'default');
  assert.equal(pass.target, 0.6);

  root = await makeProject({ film: MUSIC_FILM, files: ['a.mp4', 'b.mp4', 'c.mp4', 'd.mp4', 'e.mp4', 'm.mp3'], extraFiles: { 'm.beats.json': JSON.stringify(offBeats) } });
  r = await runReview(root, { deps: deps() });
  const off = itemOf(r, 'beat.alignment');
  assert.equal(off.status, 'warn');
  assert.equal(off.value.full, 0);
  assert.equal(off.value.half, 1);
  assert.notEqual(off.blocking, true);

  // a hypothesis beat grid stays a warning even when alignment is good
  root = await makeProject({ film: MUSIC_FILM, files: ['a.mp4', 'b.mp4', 'c.mp4', 'd.mp4', 'e.mp4', 'm.mp3'], extraFiles: { 'm.beats.json': JSON.stringify({ ...onBeats, confidence: 'hypothesis' }) } });
  r = await runReview(root, { deps: deps() });
  assert.equal(itemOf(r, 'beat.alignment').confidence, 'hypothesis');
  assert.equal(itemOf(r, 'beat.alignment').status, 'pass');
  // an unlabeled sibling beat file is a hypothesis, never exact
  root = await makeProject({ film: MUSIC_FILM, files: ['a.mp4', 'b.mp4', 'c.mp4', 'd.mp4', 'e.mp4', 'm.mp3'], extraFiles: { 'm.beats.json': JSON.stringify({ bpm: 120, beats: onBeats.beats }) } });
  r = await runReview(root, { deps: deps() });
  assert.equal(itemOf(r, 'beat.alignment').confidence, 'hypothesis');
  assert.equal(itemOf(r, 'beat.alignment').status, 'pass');

  // ambiguous tempo reports both octaves
  root = await makeProject({ film: MUSIC_FILM, files: ['a.mp4', 'b.mp4', 'c.mp4', 'd.mp4', 'e.mp4', 'm.mp3'], extraFiles: { 'm.beats.json': JSON.stringify({ ...onBeats, ambiguousBpm: [120, 240] }) } });
  r = await runReview(root, { deps: deps() });
  assert.deepEqual(itemOf(r, 'beat.alignment').value.octaves.map((o) => o.bpm), [120, 240]);
  assert.match(itemOf(r, 'beat.alignment').reason, /ambiguous tempo/);

  // no local evidence: a probe result may be injected; no-probe skips without calling it
  let beatCalls = 0;
  root = await makeProject({ film: MUSIC_FILM, files: ['a.mp4', 'b.mp4', 'c.mp4', 'd.mp4', 'e.mp4', 'm.mp3'] });
  r = await runReview(root, { noProbe: true, deps: deps({ probeBeats: async () => { beatCalls += 1; return null; } }) });
  assert.equal(beatCalls, 0);
  assert.equal(itemOf(r, 'beat.alignment').status, 'skip');
  assert.match(itemOf(r, 'beat.alignment').reason, /no-probe|no beat evidence/);
  r = await runReview(root, { deps: deps({ probeBeats: async () => { beatCalls += 1; return { beats: onBeats.beats, bpm: 120, confidence: 'estimated' }; } }) });
  assert.equal(beatCalls, 1);
  assert.equal(itemOf(r, 'beat.alignment').status, 'pass');
  assert.equal(existsSync(join(root, '.film', 'cache')), false, 'no analysis cache is written by review with injected deps');
});

/* ── color.look ──────────────────────────────────────────────────────────── */

test('color.look reads the latest paired check report, fails non-blocking above 2.0/5.0, skips unpaired', async () => {
  const report = (name, value) => ({ 'looks/templates/card/check-2026-12-01T00-00-00-000Z.json': JSON.stringify(value) });
  let root = await makeProject({ extraFiles: { ...report('good', { look: 'card', reference: 'ref.mp4', paired: true, created: '2026-12-01T00:00:00.000Z', clips: [{ clip: 'a', metrics: { deltaE00: { p50: 1.2, p95: 3.1 } } }, { clip: 'b', metrics: { deltaE00: { p50: 1.8, p95: 4.5 } } }] }) } });
  let r = await runReview(root, { deps: deps() });
  let c = itemOf(r, 'color.look');
  assert.equal(c.status, 'pass');
  assert.deepEqual(c.target, { p50: 2.0, p95: 5.0 });
  assert.equal(c.details.report, 'looks/templates/card/check-2026-12-01T00-00-00-000Z.json');

  root = await makeProject({ extraFiles: {
    'looks/templates/card/check-2026-12-01T00-00-00-000Z.json': JSON.stringify({ look: 'card', paired: true, created: '2026-12-01T00:00:00.000Z', clips: [{ clip: 'a', metrics: { deltaE00: { p50: 2.6, p95: 4 } } }] }),
    'looks/templates/card/check-2026-12-02T00-00-00-000Z.json': JSON.stringify({ look: 'card', paired: true, created: '2026-12-02T00:00:00.000Z', clips: [{ clip: 'a', metrics: { deltaE00: { p50: 1, p95: 6 } } }] }),
  } });
  r = await runReview(root, { deps: deps() });
  c = itemOf(r, 'color.look');
  assert.equal(c.status, 'fail');
  assert.notEqual(c.blocking, true, 'color.look never blocks');
  assert.equal(c.value.p95, 6);
  assert.equal(r.done.warnings.includes('color.look'), true);

  root = await makeProject({ extraFiles: { 'looks/templates/card/check-x.json': JSON.stringify({ look: 'card', paired: false, created: '2026-12-01T00:00:00.000Z', clips: [] }) } });
  r = await runReview(root, { deps: deps() });
  assert.equal(itemOf(r, 'color.look').status, 'skip');
  assert.match(itemOf(r, 'color.look').reason, /not paired/);

  root = await makeProject();
  r = await runReview(root, { deps: deps() });
  assert.equal(itemOf(r, 'color.look').status, 'skip');
});

/* ── failure semantics ───────────────────────────────────────────────────── */

test('a review failure (ffprobe missing) exits 1 and leaves the previous review.json untouched', async () => {
  const root = await makeProject({ plan: approvedPlan() });
  const first = await runReview(root, { deps: deps() });
  const before = await readFile(reviewPath(root), 'utf8');
  assert.equal(JSON.parse(before).createdAt, first.createdAt);

  const enoent = new Error('spawn ffprobe ENOENT');
  enoent.code = 'ENOENT';
  await assert.rejects(
    () => runReview(root, { deps: deps({ probeMedia: () => { throw enoent; } }) }),
    (e) => e.code === 'ffprobe-missing' && e.exitCode === 1,
  );
  const after = await readFile(reviewPath(root), 'utf8');
  assert.equal(after, before, 'the old review is left intact');

  // a corrupt review.json is a review failure, not "not reviewed"
  await writeFile(reviewPath(root), '{ broken');
  assert.throws(() => readReview(root), (e) => e.code === 'review-corrupt' && e.exitCode === 1);
  // runReview can overwrite a corrupt old review with a fresh one
  const fresh = await runReview(root, { deps: deps() });
  assert.equal(fresh.schema, REVIEW_SCHEMA);

  // a non-project is a usage error (exit 2)
  const bare = await mkdtemp(join(tmpdir(), 'of-bare-'));
  await assert.rejects(() => runReview(bare, { deps: deps() }), (e) => e.code === 'not-a-project' && e.exitCode === 2);
  await assert.rejects(() => reviewStatus(bare), (e) => e.code === 'not-a-project' && e.exitCode === 2);
});

test('renderFileOf picks only <projectDirName>.<mp4|mov|webm>, newest by mtime; never an arbitrary mp4', async () => {
  const root = await makeProject({ render: false, extraFiles: { 'other.mp4': 'x', 'clip.mp4': 'y' } });
  assert.equal(renderFileOf(root), null, 'unrelated mp4 files are never the render');
  await writeFile(join(root, `${basename(root)}.mp4`), 'render');
  const found = renderFileOf(root);
  assert.equal(found.rel, `${basename(root)}.mp4`);
  await writeFile(join(root, `${basename(root)}.webm`), 'webm');
  const { utimes } = await import('node:fs/promises');
  const future = new Date(Date.now() + 5000);
  await utimes(join(root, `${basename(root)}.webm`), future, future);
  assert.equal(renderFileOf(root).rel, `${basename(root)}.webm`);
});

test('a stale review becomes stale when film.html changes, and the next review needs a new signoff', async () => {
  const root = await makeProject({ plan: approvedPlan() });
  await runReview(root, { deps: deps() });
  await recordSignoff(root, { decision: 'accept', by: 'human', via: 'host' });
  assert.equal((await reviewStatus(root)).status, 'done');
  await appendFile(join(root, 'film.html'), '\n<!-- edited -->\n');
  let st = await reviewStatus(root);
  assert.equal(st.status, 'stale');
  assert.notEqual(st.filmRev, st.reviewedFilmRev);
  // re-run review: the film revision changed, so the old accept signoff is dropped
  let r = await runReview(root, { deps: deps() });
  assert.equal(r.done.status, 'stale', 'the render predates the edited film until it is rendered again');
  assert.equal(r.signoff, null);
  // simulate a fresh render: now the film is current again, but the old signoff is still gone
  const { utimes } = await import('node:fs/promises');
  const freshRender = new Date(Date.now() + 2000);
  await utimes(join(root, `${basename(root)}.mp4`), freshRender, freshRender);
  r = await runReview(root, { deps: deps() });
  assert.equal(r.done.status, 'needs-signoff');
  assert.equal(r.signoff, null);
  // --no-probe also never writes probe evidence
  const before = await readFile(reviewPath(root), 'utf8');
  await runReview(root, { noProbe: true, deps: deps() });
  assert.notEqual(await readFile(reviewPath(root), 'utf8'), before, 'the review itself is rewritten');
  assert.equal(existsSync(join(root, '.film', 'cache')), false);
});
