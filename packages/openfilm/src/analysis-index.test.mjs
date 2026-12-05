// The analysis index is a projection of `.film/analysis/`: every latest record is
// listed, rebuilding the same evidence yields the same digest, and a missing or
// broken index reads as null rather than as "no evidence".
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createAnalysisIndexer } from './analysis-index.mjs';
import { createBreakdownHost, loadBreakdown } from './breakdown-host.mjs';

const lib = await loadBreakdown();

async function project(t) {
  const root = await mkdtemp(join(tmpdir(), 'of-index-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, '.film'), { recursive: true });
  await mkdir(join(root, 'assets'), { recursive: true });
  await writeFile(join(root, 'assets', 'a.mp4'), '');
  return root;
}

test('the index matches the evidence it projects, and rebuilds to the same digest', async (t) => {
  const root = await project(t);
  const sha = 'a'.repeat(64);
  const providers = {
    frame: lib.createSyntheticFrameProvider({ width: 48, height: 27, frames: 8 }),
    audio: lib.createSyntheticAudioProvider({ seconds: 4 }),
  };
  const inspect = async () => ({ sha256: sha, duration: 4, tech: { width: 48, height: 27, fps: 8 } });
  const host = await createBreakdownHost({ project: root, providers, inspect });
  const source = await host.sourceOf(await host.lookup('assets/a.mp4'));
  await host.probe('stats', { source });
  await host.probe('beatGrid', { source });

  const index = await host.indexAnalysis();
  assert.equal(index.schema, 'analysis-index/0');
  assert.match(index.digest, /^[0-9a-f]{64}$/);
  const entry = index.sources[sha];
  assert.ok(entry, `source ${sha} is indexed`);

  const records = await host.recordsOf(sha);
  for (const cap of ['stats', 'beatGrid']) {
    const expected = records.filter((record) => record.cap === cap).map((record) => record.evidenceId).sort();
    assert.ok(expected.length > 0, `${cap} produced evidence`);
    assert.deepEqual(entry.caps[cap].records.slice().sort(), expected, `${cap} lists the stored evidence`);
    assert.ok(entry.caps[cap].version >= 1);
    assert.equal(Object.values(entry.caps[cap].confidence).reduce((sum, n) => sum + n, 0), expected.length);
  }

  const again = await host.indexAnalysis();
  assert.equal(again.digest, index.digest, 'the same evidence rebuilds to the same digest');
  assert.ok(!('index.json' in again.sources), 'the index file is not a source folder');

  const indexer = createAnalysisIndexer({ project: root });
  const read = await indexer.read();
  assert.equal(read?.digest, index.digest, 'the written index reads back');
  await rm(indexer.file);
  assert.equal(await indexer.read(), null, 'no index is null, not an empty one');
  await writeFile(indexer.file, '{oops');
  assert.equal(await indexer.read(), null, 'a broken index is null too');
});
