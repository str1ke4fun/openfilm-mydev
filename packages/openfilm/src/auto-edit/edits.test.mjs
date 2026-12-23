import { test } from 'node:test';
import assert from 'node:assert/strict';
import { filmHtml, readFilmFile } from '../film-doc.mjs';
import { applyOps } from '../../studio/server/ops.mjs';
import { confirmToken, changedEntries, diffFilm, checkGate, inverseForOps, opsHashOf, planUndo, applyInverse, preserveProjection, projectAffected, undoMatchesBefore } from './edits.mjs';

/* §1 sample film and candidate A/B values, read back through filmHtml → readFilmFile. */
const sampleValue = {
  stage: { w: 1920, h: 1080 },
  tracks: [
    { clips: [
      { id: 'face', src: 'assets/talk.mp4', time: [2, 10.73], volume: 0 },
      { id: 'door', src: 'assets/door.mp4', at: 8.73, time: [12, 15.27], volume: 0 },
    ] },
    { clips: [{ id: 'a2', src: 'assets/talk.mp4', sound: true, time: [2, 14] }] },
    { clips: [], captions: { src: 'captions/zh.vtt' } },
  ],
};
const baseHtml = filmHtml(sampleValue, '');
const baseValue = () => readFilmFile(baseHtml).value;
const opsA = [
  { op: 'props', edits: [
    { clip: 'face', prop: 'end', value: 10.4 },
    { clip: 'door', prop: 'at', value: 8.4 },
    { clip: 'door', prop: 'start', value: 11.67 },
  ] },
];
const opsB = [
  { op: 'props', edits: [
    { clip: 'face', prop: 'end', value: 10.6 },
    { clip: 'door', prop: 'at', value: 8.6 },
    { clip: 'door', prop: 'start', value: 11.87 },
  ] },
];

/** Apply ops to a fresh copy of the sample and read the value back through filmHtml → readFilmFile. */
function readBack(value, ops, beforeText = baseHtml) {
  const after = applyOps(structuredClone(value), ops);
  return readFilmFile(filmHtml(after, beforeText)).value;
}

test('diff A against the base matches the §6.2 example data', () => {
  const v0 = baseValue();
  const vA = readBack(v0, opsA);
  const d = diffFilm(v0, vA);
  assert.deepEqual(d.affectedRanges, [[8.4, 8.73]]);
  assert.deepEqual(d.unchangedBindings, ['a2', 'captions/zh.vtt']);
  assert.equal(d.noChange, false);
  const face = d.changed.find((c) => c.clipId === 'face' && c.property === 'sourceEnd');
  assert.deepEqual([face.before, face.after], [10.73, 10.4]);
  assert.equal(face.class, 'source-range');
  const doorAt = d.changed.find((c) => c.clipId === 'door' && c.property === 'at');
  assert.deepEqual([doorAt.before, doorAt.after], [8.73, 8.4]);
  assert.equal(doorAt.class, 'moved');
  const doorStart = d.changed.find((c) => c.clipId === 'door' && c.property === 'sourceStart');
  assert.deepEqual([doorStart.before, doorStart.after], [12, 11.67]);
  assert.equal(doorStart.class, 'source-range');
  assert.ok(d.classes.shortened.some((c) => c.clipId === 'face'));
  assert.ok(d.classes.moved.some((c) => c.clipId === 'door'));
  assert.ok(d.classes.kept.some((c) => c.clipId === 'a2'));
  assert.equal(d.classes.removed.length, 0);
  assert.equal(d.classes.added.length, 0);
  assert.equal(d.classes.replaced.length, 0);
  assert.equal(d.classes.muted.length, 0);
});

test('diff B differs from A and no-change ops give noChange', () => {
  const v0 = baseValue();
  const vA = readBack(v0, opsA);
  const vB = readBack(v0, opsB);
  const dAB = diffFilm(vA, vB);
  assert.deepEqual(dAB.affectedRanges, [[8.4, 8.6], [8.73, 8.6]].filter(([a, b]) => b > a));
  assert.ok(dAB.changed.some((c) => c.clipId === 'face' && c.property === 'sourceEnd'));
  assert.equal(dAB.noChange, false);
  const same = diffFilm(v0, baseValue());
  assert.equal(same.noChange, true);
  assert.deepEqual(same.affectedRanges, []);
  assert.ok(same.unchangedBindings.includes('a2'));
  assert.ok(same.classes.kept.some((c) => c.clipId === 'face'));
});

test('diff classifies removed, replaced, muted, added, retimed and auto-adapted clips', () => {
  const v = {
    stage: { w: 1920, h: 1080 },
    tracks: [
      { clips: [
        { id: 'keep', src: 'assets/k.mp4', time: [0, 3], at: 0 },
        { id: 'cut', src: 'assets/c.mp4', time: [0, 3], at: 3 },
        { id: 'rep', src: 'assets/r1.mp4', time: [0, 3], at: 6 },
        { id: 'vol', src: 'assets/v.mp4', time: [0, 3], at: 9, volume: 1 },
        { id: 'spd', src: 'assets/s.mp4', time: [0, 4], at: 12 },
      ] },
      { clips: [{ id: 'snd', src: 'assets/s.mp3', time: [0, 5], at: 0 }, { id: 'gone', src: 'assets/g.mp3', time: [0, 2], at: 0 }] },
    ],
  };
  const html = filmHtml(v, '');
  const v0 = readFilmFile(html).value;
  const ops = [
    { op: 'remove', clip: 'gone' },
    { op: 'remove', clip: 'cut' },
    { op: 'set', clip: 'rep', field: 'src', value: 'assets/r2.mp4' },
    { op: 'props', edits: [{ clip: 'vol', prop: 'volume', value: 0 }, { clip: 'spd', prop: 'speed', value: 2 }] },
    { op: 'props', edits: [{ clip: 'vol', prop: 'muted', value: true }] },
    { op: 'insert', clip: { id: 'new', src: 'assets/n.mp4', time: [0, 2] }, at: 20 },
  ];
  const v1 = readFilmFile(filmHtml(applyOps(structuredClone(v0), ops), html)).value;
  const d = diffFilm(v0, v1);
  assert.ok(d.classes.removed.some((c) => c.clipId === 'cut'));
  assert.ok(d.classes.removed.some((c) => c.clipId === 'gone'));
  assert.ok(d.classes.replaced.some((c) => c.clipId === 'rep'));
  assert.ok(d.classes.muted.some((c) => c.clipId === 'vol'));
  assert.ok(d.classes.retimed.some((c) => c.clipId === 'spd'));
  assert.ok(d.classes.added.some((c) => c.clipId === 'new'));
  assert.ok(d.classes.kept.some((c) => c.clipId === 'keep'));
});

test('diff widens for global stage and keyframes changes with reasons', () => {
  const v0 = baseValue();
  const v1 = readBack(v0, [{ op: 'stage', w: 1280, h: 720 }, { op: 'keyframes', set: { glow: '@keyframes glow { to { opacity: 1 } }' } }]);
  const d = diffFilm(v0, v1);
  assert.ok(d.reasons.some((r) => r.code === 'global-stage'));
  assert.ok(d.reasons.some((r) => r.code === 'global-keyframes'));
  assert.ok(d.changed.some((c) => c.clipId === null && c.property === 'stage' && c.class === 'stage'));
  assert.ok(d.changed.some((c) => c.clipId === null && c.property.startsWith('keyframes.') && c.class === 'keyframes'));
  assert.ok(d.affectedRanges.length >= 1);
  assert.ok(d.affectedRanges.some(([a, b]) => b - a >= 12));
});

test('checkGate rejects a speed change that alters timeline outside the allowed range', () => {
  const v0 = { stage: { w: 1920, h: 1080 }, tracks: [{ clips: [{ id: 'a', src: 'assets/a.mp4', time: [0, 4], at: 0 }] }] };
  const html = filmHtml(v0, '');
  const before = readFilmFile(html).value;
  const after = readFilmFile(filmHtml(applyOps(structuredClone(before), [{ op: 'props', edits: [{ clip: 'a', prop: 'speed', value: 2 }] }]), html)).value;
  const gate = checkGate({ baseValue: before, afterValue: after, scope: { range: [0, 1] } });
  assert.equal(gate.ok, false);
  assert.ok(gate.violations.some((v) => v.code === 'out-of-scope'));
  assert.ok(gate.outsideRanges.some(([a, b]) => a === 2 && b === 4));
  const within = checkGate({ baseValue: before, afterValue: after, scope: { range: [0, 4] } });
  assert.equal(within.ok, true);
});

test('checkGate protects audio volume, source coverage, mapping and surrounding mix', () => {
  const v0 = baseValue();
  const protect = [{ id: 'voice', kind: 'preserve-audio', clip: 'a2', range: [8, 11] }];
  const vA = readBack(v0, opsA);
  assert.equal(checkGate({ baseValue: v0, afterValue: vA, protect }).ok, true);
  /* volume change on the protected audio */
  const vol = readBack(v0, [{ op: 'props', edits: [{ clip: 'a2', prop: 'volume', value: 0.4 }] }]);
  const g1 = checkGate({ baseValue: v0, afterValue: vol, protect });
  assert.equal(g1.ok, false);
  assert.ok(g1.violations.some((v) => v.code === 'protected-changed' && v.reason === 'audio-props-changed'));
  /* source range no longer covered */
  const trim = readBack(v0, [{ op: 'props', edits: [{ clip: 'a2', prop: 'end', value: 10 }] }]);
  const g2 = checkGate({ baseValue: v0, afterValue: trim, protect });
  assert.ok(g2.violations.some((v) => v.reason === 'range-uncovered'));
  /* mapping changes (moved clip maps the range to another source segment) */
  const moved = readBack(v0, [{ op: 'props', edits: [{ clip: 'a2', prop: 'at', value: 1 }] }]);
  const g3 = checkGate({ baseValue: v0, afterValue: moved, protect });
  assert.ok(g3.violations.some((v) => v.reason === 'source-mapping-changed' || v.reason === 'timeline-mapping-changed'));
  /* new audible clip overlapping the protected window changes the mix */
  const mix = readBack(v0, [{ op: 'insert', clip: { id: 'voice2', src: 'assets/other.mp3', time: [0, 4], at: 7 }, track: 1 }]);
  const g4 = checkGate({ baseValue: v0, afterValue: mix, protect });
  assert.ok(g4.violations.some((v) => v.reason === 'mix-changed'));
  /* muted track on the protected clip's lane */
  const muted = readBack(v0, [{ op: 'track', track: 1, field: 'muted', value: true }]);
  const g5 = checkGate({ baseValue: v0, afterValue: muted, protect: [{ ...protect[0], range: [8, 11] }] });
  assert.equal(g5.ok, false);
});

test('checkGate protects declared files and rejects role violations', () => {
  const v0 = baseValue();
  const vA = readBack(v0, opsA);
  const protect = [{ id: 'words', kind: 'preserve-file', path: 'captions/zh.vtt' }];
  assert.equal(checkGate({ baseValue: v0, afterValue: vA, protect }).ok, true);
  /* removing the caption binding hits */
  const noCaps = readBack(v0, [{ op: 'uncaptions', src: 'captions/zh.vtt' }]);
  const g = checkGate({ baseValue: v0, afterValue: noCaps, protect });
  assert.ok(g.violations.some((v) => v.code === 'protected-changed' && v.reason === 'binding-changed'));
  /* file content change */
  const g2 = checkGate({ baseValue: v0, afterValue: vA, protect, depsChanges: ['captions/zh.vtt'] });
  assert.ok(g2.violations.some((v) => v.reason === 'dependency-changed'));
  /* reference-only source cannot be added to the film */
  const refOps = [{ op: 'insert', clip: { id: 'ref', src: 'assets/ref.mp4', time: [0, 2] }, at: 0 }];
  const vRef = readBack(v0, refOps);
  const g3 = checkGate({ baseValue: v0, afterValue: vRef, authorization: { roles: { 'assets/ref.mp4': 'reference' } } });
  assert.equal(g3.ok, false);
  assert.ok(g3.violations.some((v) => v.code === 'role-denied'));
  assert.equal(preserveProjection(v0, { ids: ['a2'], paths: ['captions/zh.vtt'] }).files['captions/zh.vtt'].bound, true);
});

test('checkGate rejects changes on a locked track and names it', () => {
  const v = {
    stage: { w: 1920, h: 1080 },
    tracks: [
      { locked: true, clips: [{ id: 'a', src: 'assets/a.mp4', time: [0, 4], at: 0 }] },
      { clips: [{ id: 'b', src: 'assets/b.mp4', time: [0, 4], at: 0 }] },
    ],
  };
  const html = filmHtml(v, '');
  const v0 = readFilmFile(html).value;
  const changed = readFilmFile(filmHtml(applyOps(structuredClone(v0), [{ op: 'props', edits: [{ clip: 'a', prop: 'end', value: 2 }] }]), html)).value;
  const g = checkGate({ baseValue: v0, afterValue: changed });
  assert.equal(g.ok, false);
  assert.ok(g.violations.some((v) => v.code === 'locked-track' && /Track 1 is locked/.test(v.message)));
  /* moving into a locked track */
  const moved = readFilmFile(filmHtml(applyOps(structuredClone(v0), [{ op: 'move', clip: 'b', at: 1, track: 0 }]), html)).value;
  assert.ok(checkGate({ baseValue: v0, afterValue: moved }).violations.some((v) => v.code === 'locked-track' && v.message === 'Track 1 is locked'));
  /* unlocking a locked track */
  const unlocked = readFilmFile(filmHtml(applyOps(structuredClone(v0), [{ op: 'track', track: 0, field: 'locked', value: false }]), html)).value;
  assert.ok(checkGate({ baseValue: v0, afterValue: unlocked }).violations.some((v) => v.code === 'locked-track' && v.message === 'Track 1 is locked'));
  assert.equal(checkGate({ baseValue: v0, afterValue: v0 }).ok, true);
});

test('confirmToken binds base hash and canonical ops, deterministically', () => {
  const base = `sha256:${'a'.repeat(64)}`;
  const t1 = confirmToken(base, opsA);
  const t2 = confirmToken(base, JSON.parse(JSON.stringify(opsA)));
  assert.equal(t1, t2);
  assert.match(t1, /^[0-9a-f]{12}$/);
  assert.notEqual(t1, confirmToken(base, opsB));
  assert.notEqual(t1, confirmToken(`sha256:${'b'.repeat(64)}`, opsA));
  assert.match(opsHashOf(opsA), /^sha256:[0-9a-f]{64}$/);
});

test('inverseForOps gives dedicated inverses for split, track-layout, captions, keyframes and speed', () => {
  const v = {
    stage: { w: 1920, h: 1080 },
    tracks: [
      { clips: [{ id: 'a', src: 'assets/a.mp4', time: [0, 6], at: 0 }, { id: 'b', src: 'assets/b.mp4', time: [0, 4], at: 6 }] },
      { clips: [{ id: 's', src: 'assets/s.mp3', time: [0, 3], at: 0 }] },
      { clips: [], captions: { src: 'captions/zh.vtt' } },
    ],
  };
  const html = filmHtml(v, '');
  const v0 = readFilmFile(html).value;
  const cases = [
    { name: 'split', ops: [{ op: 'split', clip: 'a', at: 2, time: [0, 2], restTime: [2, 6] }], kind: 'remove' },
    { name: 'split-speed', ops: [{ op: 'props', edits: [{ clip: 'a', prop: 'speed', value: 2 }] }, { op: 'split', clip: 'a', at: 1, time: [0, 1], restTime: [1, 3] }], kind: 'remove' },
    { name: 'track-layout', ops: [{ op: 'track-layout', at: 0, from: [['a', 'b']], to: [['a'], ['b']] }], kind: 'track-layout' },
    { name: 'captions-add', ops: [{ op: 'captions', at: 0, captions: { src: 'captions/en.vtt' } }], kind: 'uncaptions' },
    { name: 'captions-remove', ops: [{ op: 'uncaptions', src: 'captions/zh.vtt' }], kind: 'captions' },
    { name: 'keyframes', ops: [{ op: 'keyframes', set: { 'a--x': 'from {opacity:0} to {opacity:1}' } }], kind: 'keyframes' },
    { name: 'speed', ops: [{ op: 'props', edits: [{ clip: 'a', prop: 'speed', value: 2 }] }], kind: 'fields' },
    { name: 'remove-sound', ops: [{ op: 'remove', clip: 's' }], kind: 'insert' },
    { name: 'move-new-track', ops: [{ op: 'move', clip: 'a', at: 1, newTrack: 0 }], kind: 'move' },
    { name: 'stage', ops: [{ op: 'stage', w: 1280, h: 720 }], kind: 'stage' },
  ];
  for (const c of cases) {
    const v1 = readFilmFile(filmHtml(applyOps(structuredClone(v0), c.ops), html)).value;
    const { inverse, summary } = inverseForOps(v0, c.ops, v1);
    assert.ok(inverse.length > 0, `${c.name} inverse is non-empty`);
    assert.ok(summary.kinds.includes(c.kind), `${c.name} inverse includes ${c.kind}: ${JSON.stringify(summary.kinds)}`);
    const back = applyOps(structuredClone(v1), inverse);
    assert.deepEqual(JSON.parse(JSON.stringify({ ...back, keyframes: back.keyframes && Object.keys(back.keyframes).length ? back.keyframes : undefined })), JSON.parse(JSON.stringify({ ...v0, keyframes: v0.keyframes && Object.keys(v0.keyframes).length ? v0.keyframes : undefined })), `${c.name} reverse restores the film`);
  }
});

test('planUndo restores only the committed fields and preserves unrelated later subtitle edits', () => {
  const v0 = baseValue();
  const html = filmHtml(v0, baseHtml);
  const ops = [{ op: 'props', edits: [{ clip: 'face', prop: 'end', value: 10.4 }] }];
  const v1 = readFilmFile(filmHtml(applyOps(structuredClone(v0), ops), html)).value;
  /* later unrelated edits: a caption track added and a2's volume changed */
  const later = [
    { op: 'props', edits: [{ clip: 'a2', prop: 'volume', value: 0.8 }] },
    { op: 'captions', at: 3, captions: { src: 'captions/en.vtt' } },
  ];
  const v2 = readFilmFile(filmHtml(applyOps(structuredClone(v1), later), html)).value;
  const plan = planUndo({ currentValue: v2, targetOp: { ops, beforeValue: v0, afterValue: v1 }, currentRev: 'rev2' });
  assert.deepEqual(plan.blocked, []);
  assert.equal(plan.canUndo, true);
  const applied = applyInverse(v2, plan);
  assert.equal(applied.blocked, undefined);
  const out = applied.value;
  /* face restored */
  const face = out.tracks[0].clips.find((c) => c.id === 'face');
  assert.deepEqual(face.time, [2, 10.73]);
  /* unrelated later changes preserved */
  const a2 = out.tracks[1].clips.find((c) => c.id === 'a2');
  assert.equal(a2.volume, 0.8);
  assert.ok(out.tracks.some((t) => t.captions?.src === 'captions/en.vtt'));
  assert.ok(undoMatchesBefore(v0, v1, out));
  assert.notDeepEqual(out, v0, 'unrelated edits stay');
});

test('planUndo blocks when the same clip field was modified later and does not overwrite it', () => {
  const v0 = baseValue();
  const html = filmHtml(v0, baseHtml);
  const ops = [{ op: 'props', edits: [{ clip: 'face', prop: 'end', value: 10.4 }] }];
  const v1 = readFilmFile(filmHtml(applyOps(structuredClone(v0), ops), html)).value;
  /* later edit changes the same clip's in-point */
  const v2 = readFilmFile(filmHtml(applyOps(structuredClone(v1), [{ op: 'props', edits: [{ clip: 'face', prop: 'start', value: 1.5 }] }, { op: 'props', edits: [{ clip: 'face', prop: 'end', value: 9 }] }]), html)).value;
  const plan = planUndo({ currentValue: v2, targetOp: { ops, beforeValue: v0, afterValue: v1 }, currentRev: 'rev2' });
  assert.equal(plan.canUndo, false);
  assert.equal(plan.irreversible, true);
  assert.ok(plan.blocked.some((b) => b.code === 'undo-blocked' && b.clipId === 'face' && b.field === 'time'));
  /* blocked fields reported; applying returns the current film unchanged */
  const applied = applyInverse(v2, plan);
  assert.equal(applied.value, v2);
  assert.ok(applied.blocked.length > 0);
  assert.deepEqual(v2.tracks[0].clips.find((c) => c.id === 'face').time, [1.5, 9]);
});

test('planUndo skips fields already equal to before', () => {
  const v0 = baseValue();
  const html = filmHtml(v0, baseHtml);
  const ops = [{ op: 'props', edits: [{ clip: 'face', prop: 'end', value: 10.4 }, { clip: 'door', prop: 'at', value: 8.4 }] }];
  const v1 = readFilmFile(filmHtml(applyOps(structuredClone(v0), ops), html)).value;
  /* someone already put face back to the original end */
  const v2 = readFilmFile(filmHtml(applyOps(structuredClone(v1), [{ op: 'props', edits: [{ clip: 'face', prop: 'end', value: 10.73 }] }]), html)).value;
  const plan = planUndo({ currentValue: v2, targetOp: { ops, beforeValue: v0, afterValue: v1 } });
  assert.deepEqual(plan.blocked, []);
  assert.ok(plan.skipped.some((s) => s.clipId === 'face' && s.field === 'time'));
  const out = applyInverse(v2, plan).value;
  const door = out.tracks[0].clips.find((c) => c.id === 'door');
  assert.equal(door.at, 8.73);
  assert.deepEqual(door.time, [12, 15.27]);
});

test('planUndo handles split, captions and track-layout with typed guards', () => {
  const v = {
    stage: { w: 1920, h: 1080 },
    tracks: [
      { clips: [{ id: 'a', src: 'assets/a.mp4', time: [0, 6], at: 0 }] },
      { clips: [], captions: { src: 'captions/zh.vtt' } },
    ],
  };
  const html = filmHtml(v, '');
  const v0 = readFilmFile(html).value;
  /* split */
  const splitOps = [{ op: 'split', clip: 'a', at: 2, time: [0, 2], restTime: [2, 6], restId: 'a-2' }];
  const vSplit = readFilmFile(filmHtml(applyOps(structuredClone(v0), splitOps), html)).value;
  const pSplit = planUndo({ currentValue: vSplit, targetOp: { ops: splitOps, beforeValue: v0, afterValue: vSplit } });
  assert.deepEqual(pSplit.blocked, []);
  const uSplit = applyInverse(vSplit, pSplit).value;
  assert.deepEqual(uSplit, v0);
  /* captions added */
  const capOps = [{ op: 'captions', at: 1, captions: { src: 'captions/en.vtt' } }];
  const vCap = readFilmFile(filmHtml(applyOps(structuredClone(v0), capOps), html)).value;
  const pCap = planUndo({ currentValue: vCap, targetOp: { ops: capOps, beforeValue: v0, afterValue: vCap } });
  assert.deepEqual(pCap.blocked, []);
  assert.deepEqual(applyInverse(vCap, pCap).value, v0);
  /* captions removed */
  const uncapOps = [{ op: 'uncaptions', src: 'captions/zh.vtt' }];
  const vUncap = readFilmFile(filmHtml(applyOps(structuredClone(v0), uncapOps), html)).value;
  const pUncap = planUndo({ currentValue: vUncap, targetOp: { ops: uncapOps, beforeValue: v0, afterValue: vUncap } });
  assert.deepEqual(pUncap.blocked, []);
  assert.deepEqual(applyInverse(vUncap, pUncap).value, v0);
  /* track-layout: reverse layout applied, and blocked when the layout changed later */
  const layout = {
    stage: { w: 1920, h: 1080 },
    tracks: [{ clips: [{ id: 'a', src: 'assets/a.mp4', time: [0, 4], at: 0 }] }, { clips: [{ id: 'b', src: 'assets/b.mp4', time: [0, 4], at: 0 }] }],
  };
  const lhtml = filmHtml(layout, '');
  const l0 = readFilmFile(lhtml).value;
  const lOps = [{ op: 'track-layout', at: 0, from: [['a'], ['b']], to: [['a', 'b']] }];
  const l1 = readFilmFile(filmHtml(applyOps(structuredClone(l0), lOps), lhtml)).value;
  const pL = planUndo({ currentValue: l1, targetOp: { ops: lOps, beforeValue: l0, afterValue: l1 } });
  assert.deepEqual(pL.blocked, []);
  assert.deepEqual(applyInverse(l1, pL).value, l0);
  const l2 = readFilmFile(filmHtml(applyOps(structuredClone(l1), [{ op: 'track-layout', at: 0, from: [['a', 'b']], to: [['b', 'a']] }]), lhtml)).value;
  const pL2 = planUndo({ currentValue: l2, targetOp: { ops: lOps, beforeValue: l0, afterValue: l1 } });
  assert.equal(pL2.canUndo, false);
  assert.ok(pL2.blocked.some((b) => b.code === 'undo-blocked' && b.reason === 'track-layout-changed'));
});

test('planUndo restores a removed clip and blocks if its id was reused or modified', () => {
  const v = {
    stage: { w: 1920, h: 1080 },
    tracks: [
      { clips: [{ id: 'a', src: 'assets/a.mp4', time: [0, 4], at: 0 }, { id: 'b', src: 'assets/b.mp4', time: [0, 4], at: 4 }] },
    ],
  };
  const html = filmHtml(v, '');
  const v0 = readFilmFile(html).value;
  const ops = [{ op: 'remove', clip: 'b' }];
  const v1 = readFilmFile(filmHtml(applyOps(structuredClone(v0), ops), html)).value;
  const p = planUndo({ currentValue: v1, targetOp: { ops, beforeValue: v0, afterValue: v1 } });
  assert.deepEqual(p.blocked, []);
  assert.deepEqual(applyInverse(v1, p).value, v0);
  /* id reused by another clip → blocked */
  const reused = readFilmFile(filmHtml(applyOps(structuredClone(v1), [{ op: 'insert', clip: { id: 'b', src: 'assets/other.mp4', time: [0, 2] }, at: 1 }]), html)).value;
  const p2 = planUndo({ currentValue: reused, targetOp: { ops, beforeValue: v0, afterValue: v1 } });
  assert.equal(p2.canUndo, false);
  assert.ok(p2.blocked.some((b) => b.reason === 'the clip id was reused by a different clip'));
});

test('planUndo handles keyframes and stage; projectAffected ignores unrelated parts', () => {
  const v0 = baseValue();
  const html = filmHtml(v0, baseHtml);
  const ops = [{ op: 'keyframes', set: { 'a--pulse': 'from {opacity:0} to {opacity:1}' } }, { op: 'stage', w: 1280, h: 720 }];
  const v1 = readFilmFile(filmHtml(applyOps(structuredClone(v0), ops), html)).value;
  const v2 = readFilmFile(filmHtml(applyOps(structuredClone(v1), [{ op: 'captions', at: 3, captions: { src: 'captions/en.vtt' } }]), html)).value;
  const plan = planUndo({ currentValue: v2, targetOp: { ops, beforeValue: v0, afterValue: v1 } });
  assert.deepEqual(plan.blocked, []);
  const out = applyInverse(v2, plan).value;
  assert.deepEqual(out.keyframes ?? {}, {});
  assert.deepEqual(out.stage, v0.stage);
  assert.ok(out.tracks.some((t) => t.captions?.src === 'captions/en.vtt'));
  assert.ok(undoMatchesBefore(v0, v1, out));
  assert.equal(typeof projectAffected(v0, v1, out), 'object');
});

test('T2 runOpsWrite shares base validation with dry-run and reports contentMatch without writing', async () => {
  const { mkdtemp, mkdir, writeFile, readFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { runOpsWrite } = await import('../../plugins/edit/apply.mjs');
  const { filmHashOf, filmRevOf } = await import('./core.mjs');
  const { readOpsLedger } = await import('./commit.mjs');
  const root = await mkdtemp(join(tmpdir(), 'openfilm-edits-runopswrite-'));
  try {
    await mkdir(join(root, 'assets'), { recursive: true });
    await mkdir(join(root, 'captions'), { recursive: true });
    await writeFile(join(root, 'film.html'), baseHtml);
    await writeFile(join(root, 'assets', 'talk.mp4'), 'talk');
    await writeFile(join(root, 'assets', 'door.mp4'), 'door');
    await writeFile(join(root, 'captions', 'zh.vtt'), 'WEBVTT\n');
    const beforeHash = filmHashOf(baseHtml);
    const wrongHash = filmHashOf(baseHtml + ' ');
    const ops = [{ op: 'props', edits: [{ clip: 'door', prop: 'at', value: 9 }] }];
    let hostCalls = 0;
    const io = { authorize: async (req) => { hostCalls += 1; return { allowed: true, mode: req.mode, actor: req.actor, reasons: ['host-allowed'] }; } };
    for (const dryRun of [true, false]) {
      await assert.rejects(() => runOpsWrite(root, {
        io, opId: `op_wrong_${dryRun}`, ops, requestedBaseHash: wrongHash, dryRun,
        baseRequired: true,
      }), (e) => {
        assert.equal(e.code, 'base-stale');
        assert.equal(e.exitCode, 3);
        assert.equal(e.data.requestedBaseHash, wrongHash);
        assert.equal(e.data.currentBaseHash, beforeHash);
        assert.equal(e.data.baseMatch, false);
        assert.equal(e.data.contentMatch, false);
        return true;
      });
    }
    assert.equal(hostCalls, 0);
    assert.equal(await readFile(join(root, 'film.html'), 'utf8'), baseHtml);
    assert.equal((await readOpsLedger(root)).events.length, 0);
    const preview = await runOpsWrite(root, {
      io, opId: 'op_preview', ops, requestedBaseHash: beforeHash, requestedBaseRev: filmRevOf(beforeHash), dryRun: true,
    });
    assert.equal(preview.dryRun, true);
    assert.equal(preview.requestedBaseHash, beforeHash);
    assert.equal(preview.currentBaseHash, beforeHash);
    assert.equal(preview.baseMatch, true);
    assert.equal(preview.contentMatch, true);
    assert.equal(preview.decision.mode, 'dry-run');
    assert.equal(await readFile(join(root, 'film.html'), 'utf8'), baseHtml);
    assert.equal((await readOpsLedger(root)).events.length, 0);
  } finally { await rm(root, { recursive: true, force: true }); }
});

async function t5Project(transform = (html) => html) {
  const { mkdtemp, mkdir, writeFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const root = await mkdtemp(join(tmpdir(), 'openfilm-edits-t5-'));
  await mkdir(join(root, 'assets'), { recursive: true });
  await mkdir(join(root, 'captions'), { recursive: true });
  await writeFile(join(root, 'film.html'), transform(baseHtml));
  await writeFile(join(root, 'assets', 'talk.mp4'), 'talk');
  await writeFile(join(root, 'assets', 'door.mp4'), 'door');
  await writeFile(join(root, 'captions', 'zh.vtt'), 'WEBVTT\n');
  return root;
}

test('T5 runOpsWrite success payload reports raw/content hashes and a semantic no-op writes nothing', async () => {
  const { readFile, rm } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const { runOpsWrite } = await import('../../plugins/edit/apply.mjs');
  const { filmHashOf, filmContentHashOf, contentRevOf } = await import('./core.mjs');
  const { readOpsLedger } = await import('./commit.mjs');
  const io = { authorize: async (req) => ({ allowed: true, mode: req.mode, actor: req.actor, reasons: ['host-allowed'] }) };
  const root = await t5Project();
  try {
    const beforeText = await readFile(join(root, 'film.html'), 'utf8');
    const beforeRaw = filmHashOf(beforeText);
    const beforeContent = filmContentHashOf(readFilmFile(beforeText).value);
    const ops = [{ op: 'props', edits: [{ clip: 'a2', prop: 'volume', value: 0.4 }] }];
    const payload = await runOpsWrite(root, { io, opId: 'op_t5_vol', ops, requestedBaseHash: beforeRaw });
    const afterText = await readFile(join(root, 'film.html'), 'utf8');
    const afterRaw = filmHashOf(afterText);
    const afterContent = filmContentHashOf(readFilmFile(afterText).value);
    assert.equal(payload.ok, true);
    assert.equal(payload.noOp, false);
    assert.equal(payload.rawHashBefore, beforeRaw);
    assert.equal(payload.rawHashAfter, afterRaw);
    assert.equal(payload.baseHash, beforeRaw);
    assert.equal(payload.filmHash, afterRaw);
    assert.equal(payload.contentHashBefore, beforeContent);
    assert.equal(payload.contentHashAfter, afterContent);
    assert.equal(payload.contentRevBefore, contentRevOf(beforeContent));
    assert.equal(payload.contentRevAfter, contentRevOf(afterContent));
    assert.equal(payload.bytesChanged, true);
    assert.equal(payload.semanticChanged, true);
    assert.notEqual(afterRaw, beforeRaw);
    assert.equal(payload.receipt.rawHashBefore, beforeRaw);
    assert.equal(payload.receipt.rawHashAfter, afterRaw);

    const noOpOps = [{ op: 'props', edits: [{ clip: 'face', prop: 'volume', value: 0 }] }];
    const preview = await runOpsWrite(root, {
      io, opId: 'op_t5_noop_preview', ops: noOpOps, requestedBaseHash: afterRaw, dryRun: true,
    });
    assert.equal(preview.noOp, true);
    const noOp = await runOpsWrite(root, { io, opId: 'op_t5_noop', ops: noOpOps, requestedBaseHash: afterRaw });
    assert.equal(noOp.noOp, true);
    assert.equal(noOp.bytesChanged, false);
    assert.equal(noOp.semanticChanged, false);
    assert.equal(noOp.rawHashBefore, afterRaw);
    assert.equal(noOp.rawHashAfter, afterRaw);
    assert.equal(noOp.contentHashBefore, afterContent);
    assert.equal(noOp.contentHashAfter, afterContent);
    assert.equal(await readFile(join(root, 'film.html'), 'utf8'), afterText);
    assert.equal((await readOpsLedger(root)).events.length, 1);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('T5 undo restores the exact pre-commit bytes without concurrency', async () => {
  const { readFile, rm } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const { runOpsWrite, runUndo } = await import('../../plugins/edit/apply.mjs');
  const { filmHashOf } = await import('./core.mjs');
  const io = { authorize: async (req) => ({ allowed: true, mode: req.mode, actor: req.actor, reasons: ['host-allowed'] }) };
  const original = baseHtml.replace('at="8.73"', 'at="8.730"');
  assert.notEqual(original, baseHtml);
  const root = await t5Project(() => original);
  try {
    const originalHash = filmHashOf(original);
    const ops = [{ op: 'props', edits: [{ clip: 'door', prop: 'at', value: 9 }] }];
    const payload = await runOpsWrite(root, { io, opId: 'op_t5_move', ops, requestedBaseHash: originalHash });
    assert.equal(payload.ok, true);
    const movedText = await readFile(join(root, 'film.html'), 'utf8');
    assert.notEqual(movedText, original);
    const undone = await runUndo(root, { targetOpId: 'op_t5_move', io });
    const restoredText = await readFile(join(root, 'film.html'), 'utf8');
    assert.equal(restoredText, original);
    assert.equal(filmHashOf(restoredText), originalHash);
    assert.equal(undone.filmHash, originalHash);
    assert.equal(undone.rawHashAfter, originalHash);
    assert.equal(undone.noOp, false);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('T5 undo preserves unrelated external field edits and reports typed conflicts for same-field changes', async () => {
  const { readFile, writeFile, rm } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const { runOpsWrite, runUndo } = await import('../../plugins/edit/apply.mjs');
  const { filmHashOf } = await import('./core.mjs');
  const io = { authorize: async (req) => ({ allowed: true, mode: req.mode, actor: req.actor, reasons: ['host-allowed'] }) };
  const root = await t5Project();
  try {
    const originalHash = filmHashOf(await readFile(join(root, 'film.html'), 'utf8'));
    const moveFace = [{ op: 'props', edits: [{ clip: 'face', prop: 'at', value: 1 }] }];
    await runOpsWrite(root, { io, opId: 'op_t5_face', ops: moveFace, requestedBaseHash: originalHash });
    const movedText = await readFile(join(root, 'film.html'), 'utf8');
    const movedHash = filmHashOf(movedText);
    const movedValue = readFilmFile(movedText).value;
    const external = applyOps(structuredClone(movedValue), [{ op: 'props', edits: [{ clip: 'door', prop: 'volume', value: 0.5 }] }]);
    await writeFile(join(root, 'film.html'), filmHtml(external, movedText));
    const externalHash = filmHashOf(await readFile(join(root, 'film.html'), 'utf8'));
    assert.notEqual(externalHash, movedHash);
    await runUndo(root, { targetOpId: 'op_t5_face', io });
    const afterUndoText = await readFile(join(root, 'film.html'), 'utf8');
    const afterUndo = readFilmFile(afterUndoText).value;
    const face = afterUndo.tracks[0].clips.find((c) => c.id === 'face');
    const door = afterUndo.tracks[0].clips.find((c) => c.id === 'door');
    assert.equal(face.at ?? 0, 0, 'target field restored');
    assert.equal(door.volume, 0.5, 'unrelated external field kept');

    const currentHash = filmHashOf(afterUndoText);
    const ops1 = [{ op: 'props', edits: [{ clip: 'a2', prop: 'at', value: 1 }] }];
    await runOpsWrite(root, { io, opId: 'op_t5_a2_1', ops: ops1, requestedBaseHash: currentHash });
    const hash1 = filmHashOf(await readFile(join(root, 'film.html'), 'utf8'));
    const ops2 = [{ op: 'props', edits: [{ clip: 'a2', prop: 'at', value: 3 }] }];
    await runOpsWrite(root, { io, opId: 'op_t5_a2_3', ops: ops2, requestedBaseHash: hash1 });
    await assert.rejects(() => runUndo(root, { targetOpId: 'op_t5_a2_1', io }), (err) => {
      assert.equal(err.name, 'AutoEditError');
      assert.equal(err.code, 'undo-blocked');
      assert.equal(err.exitCode, 4);
      assert.ok(Array.isArray(err.data.blocked) && err.data.blocked.length > 0);
      assert.ok(Array.isArray(err.data.conflicts) && err.data.conflicts.length > 0);
      const conflict = err.data.conflicts.find((c) => c.clipId === 'a2' && c.property === 'at');
      assert.ok(conflict, 'conflict names clip and property');
      assert.equal(conflict.track, 1);
      assert.equal(conflict.expected, 1);
      assert.equal(conflict.actual, 3);
      return true;
    });
  } finally { await rm(root, { recursive: true, force: true }); }
});

/* ── T6 unified changed[] schema (SPEC-032 §5.7) ─────────────────────────── */

const t6Value = {
  stage: { w: 1920, h: 1080 },
  tracks: [
    { clips: [
      { id: 'vol', src: 'assets/talk.mp4', time: [0, 4], at: 0, volume: 1 },
      { id: 'mute', src: 'assets/talk.mp4', time: [0, 4], at: 4, volume: 1 },
      { id: 'fade', src: 'assets/talk.mp4', time: [0, 4], at: 8, volume: 1 },
      { id: 'speed', src: 'assets/talk.mp4', time: [0, 4], at: 12, volume: 1 },
      { id: 'trim', src: 'assets/talk.mp4', time: [0, 4], at: 16, volume: 1 },
      { id: 'move', src: 'assets/talk.mp4', time: [0, 4], at: 20, volume: 1 },
    ] },
    { clips: [{ id: 'bed', src: 'assets/bed.mp4', time: [0, 6], at: 0, volume: 1 }] },
    { clips: [], captions: { src: 'captions/a.vtt' } },
  ],
};
const t6Html = filmHtml(t6Value, '');
const t6Ops = [
  { op: 'props', edits: [
    { clip: 'vol', prop: 'volume', value: 0.5 },
    { clip: 'mute', prop: 'volume', value: 0 },
    { clip: 'fade', prop: 'fade', value: [0.5, 0.5] },
    { clip: 'speed', prop: 'speed', value: 2 },
    { clip: 'trim', prop: 'end', value: 3 },
  ] },
  { op: 'move', clip: 'move', at: 21, track: 1 },
  { op: 'track', track: 1, field: 'muted', value: true },
  { op: 'uncaptions', src: 'captions/a.vtt' },
  { op: 'captions', captions: { src: 'captions/b.vtt' }, at: 2 },
];

function t6AfterValue() {
  const before = readFilmFile(t6Html).value;
  const applied = applyOps(structuredClone(before), t6Ops);
  return readFilmFile(filmHtml(applied, t6Html)).value;
}

function t6EntryShape(entry) {
  return Object.keys(entry).sort();
}

test('T6 changedEntries emits one unified item per property with class and timeline range', () => {
  const before = readFilmFile(t6Html).value;
  const after = t6AfterValue();
  const entries = changedEntries(before, after, t6Ops);
  const diff = diffFilm(before, after);
  assert.deepEqual(diff.changed, entries);
  const expectedKeys = ['after', 'before', 'class', 'clipId', 'property', 'range', 'track'];
  for (const entry of entries) assert.deepEqual(t6EntryShape(entry), expectedKeys);
  const find = (/** @type {any} */ p) => entries.find((e) => e.clipId === p.clipId && e.property === p.property);

  const vol = find({ clipId: 'vol', property: 'volume' });
  assert.deepEqual([vol.track, vol.before, vol.after, vol.class, vol.range], [0, 1, 0.5, 'volume', [0, 4]]);
  const mute = find({ clipId: 'mute', property: 'volume' });
  assert.deepEqual([mute.before, mute.after, mute.class], [1, 0, 'muted']);
  const fade = find({ clipId: 'fade', property: 'fade' });
  assert.deepEqual([fade.before, fade.after, fade.class, fade.range], [null, [0.5, 0.5], 'fade', [8, 12]]);
  const speed = find({ clipId: 'speed', property: 'speed' });
  assert.deepEqual([speed.before, speed.after, speed.class, speed.range], [1, 2, 'speed', [12, 14]]);
  const trim = find({ clipId: 'trim', property: 'sourceEnd' });
  assert.deepEqual([trim.before, trim.after, trim.class, trim.range], [4, 3, 'source-range', [16, 19]]);
  const movedAt = find({ clipId: 'move', property: 'at' });
  assert.deepEqual([movedAt.track, movedAt.before, movedAt.after, movedAt.class, movedAt.range], [1, 20, 21, 'moved', [21, 25]]);
  const movedTrack = find({ clipId: 'move', property: 'track' });
  assert.deepEqual([movedTrack.before, movedTrack.after, movedTrack.class, movedTrack.range], [0, 1, 'moved', [21, 25]]);

  const trackMute = entries.find((e) => e.clipId === null && e.track === 1 && e.property === 'muted');
  assert.deepEqual([trackMute.before, trackMute.after, trackMute.class], [false, true, 'muted']);
  assert.deepEqual(trackMute.range, [0, 25]);
  const captions = entries.find((e) => e.property === 'captions.src');
  assert.deepEqual([captions.clipId, captions.track, captions.before, captions.after, captions.class, captions.range], [null, 2, 'captions/a.vtt', 'captions/b.vtt', 'captions', null]);
  assert.equal(entries.length, 9);
});

test('T6 classifyChanges().changed matches changedEntries and formatDiff prints volume and fade lines', async () => {
  const { classifyChanges, formatDiff } = await import('../../plugins/edit/diff.mjs');
  const before = readFilmFile(t6Html).value;
  const after = t6AfterValue();
  const entries = changedEntries(before, after, t6Ops);
  const cls = classifyChanges(before, after, t6Ops);
  const pick = (/** @type {any} */ e) => ({
    clipId: e.clipId ?? null, track: e.track ?? null, property: e.property,
    before: e.before ?? null, after: e.after ?? null, class: e.class, range: e.range ?? null,
  });
  assert.deepEqual(cls.changed.map(pick), entries.map(pick));
  assert.ok(cls.changed.every((/** @type {any} */ c) => 'id' in c && typeof c.kind === 'string'));
  const text = formatDiff(cls.diff, cls.changed);
  assert.match(text, /vol volume 1 -> 0\.5/);
  assert.match(text, /fade fade null -> \[0\.5,0\.5\]/);
  assert.match(text, /track:1 muted false -> true/);
  assert.match(text, /^moved: move$/m);
  assert.match(text, new RegExp(formatDiff(cls.diff, cls.changed).split('\n')[0].replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.equal(formatDiff(cls.diff), text, 'formatDiff falls back to diff.changed');
});

async function t6Project() {
  const { mkdtemp, mkdir, writeFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const root = await mkdtemp(join(tmpdir(), 'openfilm-edits-t6-'));
  await mkdir(join(root, 'assets'), { recursive: true });
  await mkdir(join(root, 'captions'), { recursive: true });
  await writeFile(join(root, 'film.html'), t6Html);
  await writeFile(join(root, 'assets', 'talk.mp4'), 'talk');
  await writeFile(join(root, 'assets', 'bed.mp4'), 'bed');
  await writeFile(join(root, 'captions', 'a.vtt'), 'WEBVTT\n');
  await writeFile(join(root, 'captions', 'b.vtt'), 'WEBVTT\n');
  return root;
}

test('T6 propose, edit diff, apply and commitFilm receipt share the same changed[] schema', async () => {
  const { rm } = await import('node:fs/promises');
  const { runOpsWrite, changedFromReceiptDiff } = await import('../../plugins/edit/apply.mjs');
  const { createTask, TASK_INPUT_SCHEMA } = await import('./tasks.mjs');
  const { createTrial, proposeCandidate, commitCandidate } = await import('./trials.mjs');
  const { filmHashOf } = await import('./core.mjs');
  const baseHash = filmHashOf(t6Html);
  const before = readFilmFile(t6Html).value;
  const after = t6AfterValue();
  const expected = changedEntries(before, after, t6Ops).map((/** @type {any} */ e) => ({
    clipId: e.clipId, track: e.track, property: e.property, before: e.before, after: e.after, class: e.class, range: e.range,
  }));
  const pick = (/** @type {any} */ e) => ({
    clipId: e.clipId ?? null, track: e.track ?? null, property: e.property,
    before: e.before ?? null, after: e.after ?? null, class: e.class, range: e.range ?? null,
  });
  const io = { authorize: async (/** @type {any} */ req) => ({ allowed: true, mode: req.mode, actor: req.actor, reasons: ['host-allowed'] }) };

  /* propose + commit receipt in one temp project */
  const trialRoot = await t6Project();
  try {
    const created = await createTask(trialRoot, {
      schema: TASK_INPUT_SCHEMA, originRef: 'turn-t6', goal: 'Check unified diff', scope: { axis: 'timeline', range: [0, 30] },
      requirements: [], preferences: [], deliverables: [{ kind: 'project' }],
    }, { now: 1000 });
    const trial = await createTrial(trialRoot, { taskId: created.taskId, baseHash, trialId: 'tr6', now: 1001 });
    const candidate = await proposeCandidate(trialRoot, { trialId: trial.trialId, candidateId: 'cT6', ops: t6Ops, now: 1002 });
    assert.deepEqual(candidate.changed.map(pick), expected);
    const receipt = await commitCandidate(trialRoot, {
      candidateId: 'cT6', opId: 'op_t6_commit', baseHash, actor: { kind: 'user', id: 'person' }, now: 1003,
    });
    assert.ok(receipt.diff && Array.isArray(receipt.diff.changed));
    assert.deepEqual(receipt.diff.changed.map(pick), expected);
    assert.deepEqual(changedFromReceiptDiff(receipt.diff).map(pick), expected);
  } finally { await rm(trialRoot, { recursive: true, force: true }); }

  /* edit diff + apply in a second temp project */
  const editRoot = await t6Project();
  try {
    const preview = await runOpsWrite(editRoot, {
      io, command: 'edit diff', action: 'edit.diff', opId: 'op_t6_diff', ops: t6Ops,
      requestedBaseHash: null, rebase: false, expect: {}, dryRun: true, confirm: null, note: null,
    });
    assert.deepEqual(preview.changed.map(pick), expected);
    const applied = await runOpsWrite(editRoot, {
      io, opId: 'op_t6_apply', ops: t6Ops, requestedBaseHash: baseHash, confirm: confirmToken(baseHash, t6Ops),
    });
    assert.deepEqual(applied.changed.map(pick), expected);
    assert.ok(applied.receipt && applied.receipt.diff);
    assert.deepEqual(applied.receipt.diff.changed.map(pick), expected);
    assert.deepEqual(changedFromReceiptDiff(applied.receipt.diff).map(pick), expected);
  } finally { await rm(editRoot, { recursive: true, force: true }); }
});

test('planUndo reverses track reorders and props trackOrder, and blocks when tracks changed later', () => {
  const v0 = baseValue();
  const html = filmHtml(v0, baseHtml);
  for (const ops of [
    [{ op: 'reorder', from: 0, to: 1 }],
    [{ op: 'props', edits: [{ prop: 'trackOrder', value: { from: 0, to: 1 } }] }],
  ]) {
    const v1 = readFilmFile(filmHtml(applyOps(structuredClone(v0), ops), html)).value;
    assert.equal(v1.tracks[0].clips[0].id, 'a2', JSON.stringify(ops));
    assert.equal(v1.tracks[1].clips[0].id, 'face');
    assert.equal(undoMatchesBefore(v0, v1, v1), false, 'a reordered film does not match before');
    const plan = planUndo({ currentValue: v1, targetOp: { ops, beforeValue: v0, afterValue: v1 } });
    assert.deepEqual(plan.blocked, [], JSON.stringify(ops));
    assert.ok(plan.ops.some((o) => o.op === 'reorder'), `reorder inverse planned for ${JSON.stringify(ops)}`);
    const applied = applyInverse(v1, plan);
    assert.equal(applied.blocked, undefined, JSON.stringify(ops));
    assert.deepEqual(applied.value.tracks.map((t) => (t.clips ?? []).map((c) => c.id)), [['face', 'door'], ['a2'], []]);
    assert.ok(undoMatchesBefore(v0, v1, applied.value));
  }

  /* later unrelated caption track added after the reorder: undo restores the swapped lanes and keeps the new lane */
  const ops = [{ op: 'reorder', from: 0, to: 1 }];
  const v1 = readFilmFile(filmHtml(applyOps(structuredClone(v0), ops), html)).value;
  const v2 = readFilmFile(filmHtml(applyOps(structuredClone(v1), [{ op: 'captions', at: 3, captions: { src: 'captions/en.vtt' } }]), html)).value;
  const plan = planUndo({ currentValue: v2, targetOp: { ops, beforeValue: v0, afterValue: v1 } });
  assert.deepEqual(plan.blocked, []);
  const out = applyInverse(v2, plan).value;
  assert.equal(out.tracks[0].clips[0].id, 'face');
  assert.equal(out.tracks[1].clips[0].id, 'a2');
  assert.ok(out.tracks.some((t) => t.captions?.src === 'captions/en.vtt'));
  assert.ok(undoMatchesBefore(v0, v1, out));

  /* a later clip move to another lane blocks the undo and leaves the film untouched */
  const moved = readFilmFile(filmHtml(applyOps(structuredClone(v1), [{ op: 'props', edits: [{ clip: 'face', prop: 'track', value: 2 }] }]), html)).value;
  const blockedPlan = planUndo({ currentValue: moved, targetOp: { ops, beforeValue: v0, afterValue: v1 } });
  assert.equal(blockedPlan.canUndo, false);
  assert.ok(blockedPlan.blocked.some((b) => b.reason === 'track-order-changed'));
  assert.equal(applyInverse(moved, blockedPlan).value, moved);
});
