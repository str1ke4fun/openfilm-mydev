import { test } from 'node:test';
import assert from 'node:assert/strict';
import { detachChecklist, exportChecklist, importChecklist, markRiskSeen, riskSeen } from './risk-checks.ts';
import { en } from '../i18n/en.ts';
import { zhCN } from '../i18n/zh-CN.ts';

/** A localStorage-shaped store that keeps its one value in a string. */
function store(initial = '') {
  let value = initial;
  return {
    getItem: () => value,
    setItem: (_key: string, next: string) => { value = next; },
    text: () => value,
  };
}

test('a first import is shown once and lists the two things that could surprise a person', () => {
  const first = importChecklist({ files: 1, seen: false });
  assert.equal(first.id, 'import');
  assert.equal(first.show, true);
  assert.deepEqual(first.points, ['risk.originalsReadOnly', 'risk.referenceExcluded']);
  assert.equal(importChecklist({ files: 1, seen: true }).show, false);
  assert.equal(importChecklist({ files: 0 }).show, false, 'nothing to import, nothing to warn about');
});

test('detaching a sound is shown once, and only when a video has one', () => {
  const first = detachChecklist({ clips: 2, seen: false });
  assert.equal(first.id, 'detach');
  assert.equal(first.show, true);
  assert.deepEqual(first.points, ['risk.audioLost', 'risk.timelineRecoverable']);
  assert.equal(detachChecklist({ clips: 1, seen: true }).show, false);
  assert.equal(detachChecklist({ clips: 0 }).show, false);
});

test('an export says a name is kept free, and an AI disclosure adds its own point', () => {
  const first = exportChecklist({ seen: false });
  assert.equal(first.id, 'export');
  assert.equal(first.show, true);
  assert.deepEqual(first.points, ['risk.overwriteAvoided']);
  assert.deepEqual(exportChecklist({ seen: false, aiDisclosure: true }).points, ['risk.overwriteAvoided', 'risk.aiDisclosure']);
  assert.equal(exportChecklist({ seen: true }).show, false);
});

test('what was seen is remembered once and survives a broken store', () => {
  const kept = store();
  assert.equal(riskSeen('import', kept), false);
  markRiskSeen('import', kept);
  assert.equal(riskSeen('import', kept), true);
  markRiskSeen('import', kept);
  assert.equal(kept.text(), 'import', 'marking twice does not repeat it');
  markRiskSeen('export', kept);
  assert.equal(riskSeen('export', kept), true);
  assert.equal(riskSeen('detach', kept), false);
  assert.equal(riskSeen('import', undefined), false);
  const broken = { getItem: () => { throw new Error('no storage'); }, setItem: () => { throw new Error('no storage'); } };
  assert.equal(riskSeen('import', broken), false);
  assert.doesNotThrow(() => markRiskSeen('import', broken));
});

test('every point has words in English and Chinese', () => {
  const points = [
    ...importChecklist({ files: 1 }).points,
    ...detachChecklist({ clips: 1 }).points,
    ...exportChecklist({ seen: false, aiDisclosure: true }).points,
  ];
  for (const path of new Set(points)) {
    const read = (table: unknown) => path.split('.').reduce<unknown>((at, part) => (at && typeof at === 'object' ? (at as Record<string, unknown>)[part] : null), table);
    assert.equal(typeof read(en), 'string', `${path} in English`);
    assert.equal(typeof read(zhCN), 'string', `${path} in Chinese`);
  }
  for (const text of ['risk.title.import', 'risk.title.detach', 'risk.title.export', 'risk.confirm', 'risk.cancel']) {
    const read = (table: unknown) => text.split('.').reduce<unknown>((at, part) => (at && typeof at === 'object' ? (at as Record<string, unknown>)[part] : null), table);
    assert.equal(typeof read(en), 'string', `${text} in English`);
    assert.equal(typeof read(zhCN), 'string', `${text} in Chinese`);
  }
});
