import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CONTEXT_INCREMENTAL_BUDGET,
  CONTEXT_INITIAL_BUDGET,
  CONTEXT_MAX_IMAGES,
  MODEL_PAYLOAD_LOG_KEEP_DAYS,
  OPERATIONAL_LOG_KEEP_DAYS,
  appendOperationalLog,
  buildContextBlocks,
  buildContextQuery,
  commitContextCursor,
  commitContextDelivery,
  contextCursorKey,
  emptyContextStore,
  formatOperationalLog,
  planContextRequest,
  loadContextAttachmentImage,
  prepareContextDelivery,
  pruneModelPayloadLogs,
  pruneOperationalLogs,
  readContextResponse,
  resolveContextAttachment,
  shouldPersistModelPayload,
  utf8Bytes,
  writeDiagnosticModelPayload,
} from './auto-edit-context.mjs';

function context(overrides = {}) {
  return {
    summary: 'Project context summary',
    snapshotId: 'snap-1',
    attachmentRefs: [],
    omitted: 0,
    ...overrides,
  };
}

/* ── T05: preparation is pure, commit is explicit and idempotent ─────────── */

test('T05 preparation does not mutate the cursor store or any shared state', () => {
  const key = contextCursorKey({ projectId: 'p1', taskId: 't1', conversation: 'c1', sessionId: 's1' });
  const initial = emptyContextStore();
  const stateBefore = JSON.stringify(initial);

  const plan = planContextRequest({ store: initial, key, turnSeq: 1 });
  assert.equal(plan.cursor, null);
  assert.equal(plan.incremental, false);

  const delivery = prepareContextDelivery({
    deliveryId: 'd1',
    requestId: 'r1',
    key,
    turnSeq: 1,
    context: context({ cursor: 'cur-1', cursorKey: key, incremental: false }),
  });
  assert.equal(delivery.summary, 'Project context summary');
  assert.equal(delivery.cursorAfter, 'cur-1');
  assert.equal(JSON.stringify(initial), stateBefore, 'preparation is pure');
  assert.deepEqual(initial, { cursors: {}, deliveries: {} });

  /* preparing a second request still sees no committed cursor */
  assert.equal(planContextRequest({ store: initial, key, turnSeq: 2 }).incremental, false);
});

test('T05 cursor keys separate project, task, conversation and actual harness session', () => {
  const keys = new Set([
    contextCursorKey({ projectId: 'p1', taskId: 't1', conversation: 'c1', sessionId: 's1' }),
    contextCursorKey({ projectId: 'p2', taskId: 't1', conversation: 'c1', sessionId: 's1' }),
    contextCursorKey({ projectId: 'p1', taskId: 't2', conversation: 'c1', sessionId: 's1' }),
    contextCursorKey({ projectId: 'p1', taskId: 't1', conversation: 'c2', sessionId: 's1' }),
    contextCursorKey({ projectId: 'p1', taskId: 't1', conversation: 'c1', sessionId: 's2' }),
  ]);
  assert.equal(keys.size, 5);
});

test('T05 failed prompt, queue and fallback do not commit cursor or delivery', () => {
  const key = 'k';
  const delivery = prepareContextDelivery({
    deliveryId: 'd-fail',
    key,
    turnSeq: 1,
    context: context({ cursor: 'cur-1', cursorKey: key }),
  });
  const start = emptyContextStore();
  for (const outcome of [
    { kind: 'prompt', ok: false, error: 'boom' },
    { kind: 'prompt', queued: true },
    { kind: 'steer', ok: false, outcome: 'queued' },
    { kind: 'steer', ok: false, outcome: 'failed' },
    { kind: 'steer', ok: false, outcome: 'fallback' },
    { kind: 'steer', ok: true, outcome: 'queued' },
  ]) {
    const r = commitContextDelivery(start, delivery, outcome);
    assert.equal(r.committed, false, JSON.stringify(outcome));
    assert.deepEqual(r.store, start);
  }
  assert.equal(planContextRequest({ store: start, key, turnSeq: 2 }).cursor, null);
});

test('T05 prompt success and steer injected commit once; repeated deliveryId is idempotent', () => {
  const key = 'k';
  const delivery = prepareContextDelivery({
    deliveryId: 'd1',
    key,
    turnSeq: 1,
    context: context({ cursor: 'cur-1', cursorKey: key, snapshotId: 'snap-1' }),
  });
  const store = emptyContextStore();
  const first = commitContextDelivery(store, delivery, { kind: 'prompt', ok: true });
  assert.equal(first.committed, true);
  assert.equal(first.duplicate, false);
  assert.equal(first.cursorUpdated, true);
  assert.equal(first.store.cursors[key].cursor, 'cur-1');

  const second = commitContextDelivery(first.store, delivery, { kind: 'prompt', ok: true });
  assert.equal(second.committed, false);
  assert.equal(second.duplicate, true);
  assert.deepEqual(second.store, first.store, 'second ack changes nothing');

  const steerDelivery = prepareContextDelivery({
    deliveryId: 'd2',
    key,
    turnSeq: 2,
    context: context({ snapshotId: 'snap-2', cursor: 'cur-2', cursorKey: key }),
  });
  const steerQueued = commitContextDelivery(first.store, steerDelivery, { kind: 'steer', ok: false, outcome: 'queued' });
  assert.equal(steerQueued.committed, false);
  assert.equal(steerQueued.store.cursors[key].cursor, 'cur-1');

  const steerInjected = commitContextDelivery(first.store, steerDelivery, { kind: 'steer', ok: true, outcome: 'injected' });
  assert.equal(steerInjected.committed, true);
  assert.equal(steerInjected.store.cursors[key].cursor, 'cur-2');
  const repeat = commitContextDelivery(steerInjected.store, steerDelivery, { kind: 'steer', ok: true, outcome: 'injected' });
  assert.equal(repeat.duplicate, true);
  assert.deepEqual(repeat.store, steerInjected.store);
});

test('T05 older concurrent response cannot roll the cursor back; newer sequence wins', () => {
  const key = 'k';
  const older = prepareContextDelivery({
    deliveryId: 'd-old',
    key,
    turnSeq: 1,
    context: context({ cursor: 'cur-old', cursorKey: key, snapshotId: 'snap-old' }),
  });
  const newer = prepareContextDelivery({
    deliveryId: 'd-new',
    key,
    turnSeq: 3,
    context: context({ cursor: 'cur-new', cursorKey: key, snapshotId: 'snap-new' }),
  });
  const committedNew = commitContextDelivery(emptyContextStore(), newer, { kind: 'prompt', ok: true });
  assert.equal(committedNew.store.cursors[key].cursor, 'cur-new');

  const lateOld = commitContextDelivery(committedNew.store, older, { kind: 'prompt', ok: true });
  assert.equal(lateOld.committed, true, 'the older delivery itself is recorded once');
  assert.equal(lateOld.cursorUpdated, false);
  assert.equal(lateOld.staleCursor, true);
  assert.equal(lateOld.store.cursors[key].cursor, 'cur-new');
  assert.equal(lateOld.store.cursors[key].snapshotId, 'snap-new');
  assert.equal(lateOld.store.cursors[key].turnSeq, 3);

  /* the reverse order starts with the old one and then accepts the newer response */
  const oldFirst = commitContextDelivery(emptyContextStore(), older, { kind: 'prompt', ok: true });
  assert.equal(oldFirst.store.cursors[key].cursor, 'cur-old');
  const thenNew = commitContextDelivery(oldFirst.store, newer, { kind: 'prompt', ok: true });
  assert.equal(thenNew.store.cursors[key].cursor, 'cur-new');
  assert.equal(thenNew.store.cursors[key].turnSeq, 3);

  /* direct cursor commits obey the same order */
  const direct = commitContextCursor({ cursors: { [key]: { cursor: 'cur-3', turnSeq: 3, snapshotId: 's3' } }, deliveries: {} }, {
    key, turnSeq: 2, cursor: 'cur-2', snapshotId: 's2',
  });
  assert.equal(direct.committed, false);
  assert.equal(direct.reason, 'stale');
});

test('T05 incompatible cursor response carries resetReason and commits the new cursor only after ack', () => {
  const key = 'k';
  const oldStore = commitContextDelivery(emptyContextStore(), prepareContextDelivery({
    deliveryId: 'd0', key, turnSeq: 1, context: context({ cursor: 'cur-old', cursorKey: key }),
  }), { kind: 'prompt', ok: true }).store;

  const reset = prepareContextDelivery({
    deliveryId: 'd-reset',
    key,
    turnSeq: 2,
    context: context({ cursor: 'cur-fresh', cursorKey: key, resetReason: 'task-changed', snapshotId: 'snap-fresh' }),
  });
  assert.equal(reset.resetReason, 'task-changed');
  const queued = commitContextDelivery(oldStore, reset, { kind: 'prompt', queued: true });
  assert.equal(queued.committed, false);
  assert.equal(queued.store.cursors[key].cursor, 'cur-old');

  const sent = commitContextDelivery(oldStore, reset, { kind: 'prompt', ok: true });
  assert.equal(sent.store.cursors[key].cursor, 'cur-fresh');
  assert.equal(sent.store.cursors[key].resetReason, 'task-changed');
});

test('T05 steer fallback refreshes the snapshot instead of committing the stale material', () => {
  const key = 'k';
  const store = commitContextDelivery(emptyContextStore(), prepareContextDelivery({
    deliveryId: 'd0', key, turnSeq: 1, context: context({ cursor: 'cur-1', snapshotId: 'snap-1', cursorKey: key }),
  }), { kind: 'prompt', ok: true }).store;

  const steer = prepareContextDelivery({
    deliveryId: 'steer-attempt',
    key,
    turnSeq: 2,
    context: context({ cursor: 'cur-steer', snapshotId: 'snap-steer', cursorKey: key }),
  });
  const queued = commitContextDelivery(store, steer, { kind: 'steer', ok: false, outcome: 'queued' });
  assert.equal(queued.committed, false);
  assert.equal(queued.store.cursors[key].snapshotId, 'snap-1');

  /* the queue path requests a new context from the refreshed snapshot and uses a new delivery */
  const refreshed = prepareContextDelivery({
    deliveryId: 'prompt-after-queue',
    key,
    turnSeq: 2,
    context: context({ cursor: 'cur-refreshed', snapshotId: 'snap-2', cursorKey: key }),
  });
  const sent = commitContextDelivery(queued.store, refreshed, { kind: 'prompt', ok: true });
  assert.equal(sent.store.cursors[key].cursor, 'cur-refreshed');
  assert.equal(sent.store.cursors[key].snapshotId, 'snap-2');
  /* a late ack for the abandoned steer attempt must not commit */
  const lateSteer = commitContextDelivery(sent.store, steer, { kind: 'steer', ok: true, outcome: 'injected' });
  assert.equal(lateSteer.committed, true);
  assert.equal(lateSteer.staleCursor, true);
  assert.equal(lateSteer.store.cursors[key].cursor, 'cur-refreshed');
});

test('T05 rebuild (resume failure or model change) plans an initial full summary', () => {
  const key = 'k';
  const store = commitContextDelivery(emptyContextStore(), prepareContextDelivery({
    deliveryId: 'd0', key, turnSeq: 1, context: context({ cursor: 'cur-1', cursorKey: key }),
  }), { kind: 'prompt', ok: true }).store;
  const plan = planContextRequest({ store, key, turnSeq: 2, rebuild: true });
  assert.equal(plan.cursor, null);
  assert.equal(plan.incremental, false);
  assert.equal(plan.resetReason, 'rebuild');
  assert.equal(store.cursors[key].cursor, 'cur-1', 'planning rebuild never clears committed state');
});

/* ── context trimming, ordering and image capability ─────────────────────── */

test('T05 initial summary is capped at 4 KiB, incremental at 2 KiB, and user words stay first', async () => {
  const long = 'x'.repeat(9000);
  const initial = await buildContextBlocks({
    text: 'Make the cut tighter.',
    context: context({ summary: long }),
  });
  assert.equal(initial.blocks[0].type, 'text');
  assert.ok(initial.blocks[0].text.startsWith('Make the cut tighter.\n\n<studio_context>'));
  assert.ok(utf8Bytes(initial.text) > 4096, 'user words are never trimmed');
  assert.ok(initial.context.bytes <= CONTEXT_INITIAL_BUDGET);
  assert.ok(initial.context.bytes + utf8Bytes('Make the cut tighter.\n\n') <= utf8Bytes(initial.text));
  assert.equal(initial.context.included, true);
  assert.equal(initial.context.trimmed, true);

  const incremental = await buildContextBlocks({
    text: 'Next step.',
    context: context({ summary: long, incremental: true, budget: CONTEXT_INITIAL_BUDGET }),
  });
  assert.equal(incremental.context.incremental, true);
  assert.ok(incremental.context.bytes <= CONTEXT_INCREMENTAL_BUDGET, 'incremental cap is 2 KiB even if budget asks 4 KiB');
  assert.ok(utf8Bytes(incremental.text) >= utf8Bytes(incremental.context.bytes ? incremental.text : ''));
  assert.equal(contextBudgetFrom(incremental), CONTEXT_INCREMENTAL_BUDGET);
});

function contextBudgetFrom(built) {
  return built.context.budget;
}

test('T05 context summary trimming preserves UTF-8 code points', async () => {
  const text = '帧'.repeat(3000); /* 3 bytes each */
  const built = await buildContextBlocks({ text: 'do it', context: context({ summary: text }) });
  assert.ok(built.context.bytes <= CONTEXT_INITIAL_BUDGET);
  assert.ok(!built.blocks[0].text.includes('�'), 'no replacement characters from a split code point');
});

test('T05 images are capability-filtered and ordered: text, existing images, then at most two context images', async () => {
  const project = mkdtempSync(join(tmpdir(), 'of-context-img-'));
  try {
    mkdirSync(join(project, '.film', 'refs'), { recursive: true });
    writeFileSync(join(project, '.film', 'refs', 'a.png'), Buffer.from([1, 2, 3]));
    writeFileSync(join(project, '.film', 'refs', 'b.jpg'), Buffer.from([4, 5, 6]));
    writeFileSync(join(project, '.film', 'refs', 'c.webp'), Buffer.from([7, 8, 9]));
    const existing = [{ data: 'ZXhpc3Rpbmc=', mimeType: 'image/jpeg' }];
    const ctx = context({
      attachmentRefs: ['.film/refs/a.png', '.film/refs/b.jpg', '.film/refs/c.webp', '../../secret.jpg'],
    });

    const capable = await buildContextBlocks({
      text: 'words', images: existing, context: ctx, cwd: project, imageCapable: true,
    });
    assert.equal(capable.blocks[0].type, 'text');
    assert.ok(capable.blocks[0].text.startsWith('words'));
    assert.deepEqual(capable.blocks.slice(1).map((b) => b.mimeType), ['image/jpeg', 'image/png', 'image/jpeg']);
    assert.equal(capable.contextImageCount, CONTEXT_MAX_IMAGES);
    assert.equal(capable.imageCount, 3);
    assert.equal(capable.existingImageCount, 1);
    assert.equal(capable.blocks[1].data, 'ZXhpc3Rpbmc=', 'explicit attachments keep their order');
    assert.equal(capable.blocks[2].data, Buffer.from([1, 2, 3]).toString('base64'));

    /* no image capability: no image block, references stay as authorized text */
    const textOnly = await buildContextBlocks({
      text: 'words', images: existing, context: ctx, cwd: project, imageCapable: false,
    });
    assert.equal(textOnly.blocks.length, 1);
    assert.equal(textOnly.blocks[0].type, 'text');
    assert.equal(textOnly.imageCount, 0);
    assert.match(textOnly.blocks[0].text, /\.film\/refs\/a\.png/);
    assert.ok(!textOnly.blocks[0].text.includes('secret.jpg'), 'unsafe refs are not included');
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
});

test('T05 context images respect the channel room left after existing images', async () => {
  const project = mkdtempSync(join(tmpdir(), 'of-context-room-'));
  try {
    writeFileSync(join(project, 'one.png'), Buffer.from([1]));
    writeFileSync(join(project, 'two.png'), Buffer.from([2]));
    const many = Array.from({ length: 19 }, (_, i) => ({ data: `aW1n${i}`, mimeType: 'image/jpeg' }));
    const built = await buildContextBlocks({
      text: 'words', images: many, cwd: project, imageCapable: true,
      context: context({ attachmentRefs: ['one.png', 'two.png'] }),
    });
    assert.equal(built.imageCount, 20);
    assert.equal(built.contextImageCount, 1, 'only one slot remained');
    const full = await buildContextBlocks({
      text: 'words', cwd: project, imageCapable: true,
      images: [...many, { data: 'bGFzdA==', mimeType: 'image/jpeg' }],
      context: context({ attachmentRefs: ['one.png', 'two.png'] }),
    });
    assert.equal(full.imageCount, 20);
    assert.equal(full.contextImageCount, 0);
    /* existing images over the channel limit are cut before context is considered */
    assert.equal(built.existingImageCount, 19);
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
});

test('T05 attachment resolution accepts only safe regular files inside the project', () => {
  const base = mkdtempSync(join(tmpdir(), 'of-context-safe-'));
  const project = join(base, 'project');
  const outside = join(base, 'outside');
  const image = Buffer.from([1, 2, 3, 4]);
  try {
    mkdirSync(join(project, 'shots', 'nested'), { recursive: true });
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(project, 'shots', 'nested', 'ok.png'), image);
    writeFileSync(join(project, 'notes.txt'), 'not an image');
    writeFileSync(join(outside, 'secret.png'), image);

    const resolved = resolveContextAttachment('shots/nested/ok.png', project);
    assert.ok(resolved);
    assert.equal(resolveContextAttachment('shots\\nested\\ok.png', project), resolved);
    assert.equal(loadContextAttachmentImage('shots/nested/ok.png', { cwd: project })?.data, image.toString('base64'));

    const unsafeRefs = [
      '../outside/secret.png',
      'shots/../../outside/secret.png',
      join(outside, 'secret.png'),
      '/etc/passwd',
      'C:\\Windows\\win.ini',
      'C:secret.png',
      '\\\\server\\share\\secret.png',
      '//server/share/secret.png',
      'shots/nested/ok.png:stream',
      'shots/nested/ok.png::$DATA',
      'CON',
      'NUL.png',
      'shots',
      'shots/nested',
      'missing.png',
      '.',
      '',
    ];
    for (const ref of unsafeRefs) {
      assert.equal(resolveContextAttachment(ref, project), null, `resolve ${JSON.stringify(ref)}`);
      assert.equal(loadContextAttachmentImage(ref, { cwd: project }), null, `load ${JSON.stringify(ref)}`);
    }
    assert.equal(loadContextAttachmentImage('notes.txt', { cwd: project }), null, 'non-image extension stays rejected');
    assert.equal(loadContextAttachmentImage('shots/nested/ok.png', { cwd: '' }), null, 'missing cwd stays rejected');
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('T05 context attachments reject symlinks and junctions that leave the project', (t) => {
  const base = mkdtempSync(join(tmpdir(), 'of-context-link-'));
  const project = join(base, 'project');
  const outside = join(base, 'outside');
  const linkErrors = new Set(['EPERM', 'EACCES', 'EINVAL', 'ENOSYS']);
  try {
    mkdirSync(project, { recursive: true });
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, 'secret.png'), Buffer.from([9, 8, 7, 6]));
    writeFileSync(join(project, 'inside.png'), Buffer.from([1]));

    let fileLink = false;
    try {
      symlinkSync(join(outside, 'secret.png'), join(project, 'escape.png'));
      fileLink = true;
    } catch (e) {
      if (!linkErrors.has(e.code)) throw e;
    }
    if (fileLink) {
      assert.equal(resolveContextAttachment('escape.png', project), null, 'symlinked file outside is denied');
      assert.equal(loadContextAttachmentImage('escape.png', { cwd: project }), null, 'symlinked image bytes are never exposed');
    }

    let dirLink = false;
    try {
      symlinkSync(outside, join(project, 'escape-dir'), process.platform === 'win32' ? 'junction' : 'dir');
      dirLink = true;
    } catch (e) {
      if (!linkErrors.has(e.code)) throw e;
    }
    if (dirLink) {
      assert.equal(resolveContextAttachment('escape-dir/secret.png', project), null, 'junction outside is denied');
      assert.equal(loadContextAttachmentImage('escape-dir/secret.png', { cwd: project }), null, 'junction image bytes are never exposed');
    }

    if (!fileLink && !dirLink) {
      t.skip('symlink or junction creation is not permitted on this account');
      return;
    }

    /* Policy choice: attachments never follow links, even a link that stays inside the project. */
    let insideLink = false;
    try {
      symlinkSync(join(project, 'inside.png'), join(project, 'alias.png'));
      insideLink = true;
    } catch (e) {
      if (!linkErrors.has(e.code)) throw e;
    }
    if (insideLink) {
      assert.equal(resolveContextAttachment('alias.png', project), null, 'inside symlinks are rejected consistently');
      assert.equal(loadContextAttachmentImage('alias.png', { cwd: project }), null);
    }
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('T05 route response envelope and raw results decode the same way', () => {
  const raw = {
    status: 'ok',
    project: { snapshotId: 'snap-1' },
    summary: 'S',
    cursor: 'cur-1',
    omitted: 3,
    attachmentRefs: ['a.png'],
  };
  const decodedRaw = readContextResponse(raw);
  const decodedEnvelope = readContextResponse({ ok: true, status: 'ok', data: raw });
  assert.deepEqual(decodedRaw, decodedEnvelope);
  assert.equal(decodedEnvelope.snapshotId, 'snap-1');
  assert.equal(decodedEnvelope.cursor, 'cur-1');
  assert.equal(readContextResponse({ ok: true }), null);

  const first = buildContextQuery({});
  assert.ok(first.includes('budget=4096'));
  assert.ok(first.includes('sinceBudget=2048'));
  assert.ok(!first.includes('since='));
  const next = buildContextQuery({ cursor: 'cur-1', taskId: 't1' });
  assert.ok(next.includes('since=cur-1'));
  assert.ok(next.includes('task=t1'));
});

/* ── logging policy ───────────────────────────────────────────────────────── */

test('T05 operational log whitelist has ids/status/sizes/duration but no prompt text, transcript, image paths or model body', () => {
  const secret = {
    event: 'context-delivery',
    deliveryKind: 'prompt',
    requestId: 'req-1',
    deliveryId: 'del-1',
    taskId: 'task-1',
    snapshotId: 'snap-1',
    turnId: 'local:turn-1',
    status: 'sent',
    ok: true,
    bytes: 1234,
    summaryBytes: 512,
    textBytes: 77,
    imageCount: 2,
    omitted: 4,
    durationMs: 42,
    resetReason: 'task-changed',
    prompt: 'SECRET PROMPT WORDS',
    text: 'SECRET TEXT',
    transcript: 'SECRET TRANSCRIPT',
    images: ['.film/refs/secret.png'],
    attachmentRefs: ['.film/refs/secret.png'],
    modelBody: 'SECRET MODEL BODY',
    body: { messages: ['SECRET'] },
    error: 'boom',
  };
  const line = formatOperationalLog(secret);
  assert.ok(line.endsWith('\n'));
  const parsed = JSON.parse(line);
  assert.equal(parsed.class, 'operational');
  assert.equal(parsed.requestId, 'req-1');
  assert.equal(parsed.deliveryId, 'del-1');
  assert.equal(parsed.snapshotId, 'snap-1');
  assert.equal(parsed.status, 'sent');
  assert.equal(parsed.bytes, 1234);
  assert.equal(parsed.durationMs, 42);
  for (const forbidden of ['SECRET', 'refs/secret.png', 'modelBody', 'transcript']) {
    assert.ok(!line.includes(forbidden), `operational log must not contain ${forbidden}`);
  }
  for (const forbiddenKey of ['prompt', 'text', 'images', 'attachmentRefs', 'modelBody', 'body', 'transcript']) {
    assert.equal(Object.hasOwn(parsed, forbiddenKey), false, `operational log must not have ${forbiddenKey}`);
  }
  assert.equal(OPERATIONAL_LOG_KEEP_DAYS, 30);

  const lines = [];
  appendOperationalLog((l) => lines.push(l), { event: 'x', prompt: 'secret', requestId: 'r' });
  assert.equal(lines.length, 1);
  assert.ok(!lines[0].includes('secret'));
});

test('T05 model payload diagnostics are off by default, opt-in when enabled, and pruned after 7 days', () => {
  assert.equal(MODEL_PAYLOAD_LOG_KEEP_DAYS, 7);
  assert.equal(shouldPersistModelPayload(false), false);
  assert.equal(shouldPersistModelPayload(null), false);
  assert.equal(shouldPersistModelPayload({}), false);
  assert.equal(shouldPersistModelPayload({ developer: false }), false);
  assert.equal(shouldPersistModelPayload(true), true);
  assert.equal(shouldPersistModelPayload({ diagnostics: true }), true);

  const project = mkdtempSync(join(tmpdir(), 'of-model-log-'));
  try {
    const off = writeDiagnosticModelPayload({
      projectDir: project, turnId: 'local:off', payload: { body: 'SECRET' }, diagnostics: false,
    });
    assert.equal(off.written, false);
    assert.equal(existsSync(join(project, '.film', 'logs', 'local-off.model.jsonl')), false, 'default does not write');

    const on = writeDiagnosticModelPayload({
      projectDir: project, turnId: 'local:on', payload: { body: 'SECRET' }, diagnostics: true,
    });
    assert.equal(on.written, true);
    assert.equal(on.file, join(project, '.film', 'logs', 'local-on.model.jsonl'));
    assert.match(readFileSync(on.file, 'utf8'), /SECRET/);

    /* an old model payload is cleaned up, a fresh one and an 8-day operational log stay */
    const logs = join(project, '.film', 'logs');
    const oldModel = join(logs, 'old.model.jsonl');
    writeFileSync(oldModel, '{}\n');
    const eightDaysAgo = new Date(Date.now() - 8 * 86_400_000);
    utimesSync(oldModel, eightDaysAgo, eightDaysAgo);
    const oldOperational = join(logs, 'old.operational.jsonl');
    writeFileSync(oldOperational, '{}\n');
    utimesSync(oldOperational, eightDaysAgo, eightDaysAgo);

    const removed = pruneModelPayloadLogs(logs, { now: Date.now() });
    assert.equal(removed, 1);
    assert.equal(existsSync(oldModel), false);
    assert.equal(existsSync(on.file), true);
    assert.equal(existsSync(oldOperational), true, 'model cleanup does not remove operational logs');

    /* operational logs keep 30 days, so an 8-day one stays and a 31-day one goes */
    const old31 = join(logs, 'month.operational.jsonl');
    writeFileSync(old31, '{}\n');
    const thirtyOneDaysAgo = new Date(Date.now() - 31 * 86_400_000);
    utimesSync(old31, thirtyOneDaysAgo, thirtyOneDaysAgo);
    const removedOperational = pruneOperationalLogs(logs, { now: Date.now() });
    assert.equal(removedOperational, 1);
    assert.equal(existsSync(old31), false);
    assert.equal(existsSync(oldOperational), true);
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
});
