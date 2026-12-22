import { test } from 'node:test';
import assert from 'node:assert/strict';
import { filmHtml, readFilmFile } from '../film-doc.mjs';
import { applyOps } from '../../studio/server/ops.mjs';
import { confirmToken, diffFilm, checkGate, inverseForOps, opsHashOf, planUndo, applyInverse, preserveProjection, projectAffected, undoMatchesBefore } from './edits.mjs';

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
  const face = d.changed.find((c) => c.clipId === 'face');
  assert.deepEqual(face.sourceEnd, [10.73, 10.4]);
  const door = d.changed.find((c) => c.clipId === 'door');
  assert.deepEqual(door.at, [8.73, 8.4]);
  assert.deepEqual(door.sourceStart, [12, 11.67]);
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
  assert.ok(dAB.changed.some((c) => c.clipId === 'face' && c.sourceEnd));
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
  assert.ok(d.changed.some((c) => c.clipId === null && c.stage));
  assert.ok(d.changed.some((c) => c.clipId === null && c.keyframes));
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
