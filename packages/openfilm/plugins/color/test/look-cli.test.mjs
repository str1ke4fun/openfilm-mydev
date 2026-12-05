// `openfilm color look make|list|show|apply|check|rm` on a real project: a template fitted from a clip's grade, its
// files, its chain edits, and its fidelity report.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chainOf } from '../../../src/color/chain.mjs';
import { readLook } from '../../../src/color/look.mjs';

const BIN = fileURLToPath(new URL('../bin/', import.meta.url));

/** A project: a warm grey card (tungsten light, a daylight balance), a dim one, and bars, a second each. */
function project() {
  const root = mkdtempSync(join(tmpdir(), 'openfilm-color-look-'));
  const make = (name, source) => execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', source, '-t', '1', '-pix_fmt', 'yuv420p', '-c:v', 'libx264', '-crf', '12',
    '-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709', join(root, name)]);
  make('card.mp4', 'color=c=0xb39a7c:s=160x90:r=24');
  make('dim.mp4', 'color=c=0x3a3a3a:s=160x90:r=24');
  writeFileSync(join(root, 'film.html'), `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=1920, height=1080">
</head>
<body>
<section>
  <video id="card" src="card.mp4#t=0,1"></video>
  <video id="dim" src="dim.mp4#t=0,1" at="1"></video>
</section>
</body>
</html>
`);
  return root;
}

/** A command run in the project as an agent runs it: its lines, its errors, its exit status. */
const color = (root, command, ...words) => {
  const r = spawnSync(process.execPath, [join(BIN, `${command}.mjs`), ...words], { cwd: root, encoding: 'utf8', env: { ...process.env, OPENFILM_PROJECT: '' } });
  return { out: r.stdout, err: r.stderr, status: r.status };
};

const styleOf = (root, id) => readFileSync(join(root, 'film.html'), 'utf8').match(new RegExp(`id="${id}"[^>]*?(?:style="([^"]*)")?>`))?.[1] ?? '';

test('look make fits a template from a graded clip and saves its manifest and compiled file', async (t) => {
  const root = project();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  assert.equal(color(root, 'balance', 'card').status, 0);
  const made = color(root, 'look', 'make', 'card', '--name', 'card-look');
  assert.equal(made.status, 0, made.err);
  assert.match(made.out, /card-look {2}card-look {2}layer {2}confidence 0\.\d+ {2}ΔE00 p95 [\d.]+/);
  const file = join(root, 'looks', 'templates', 'card-look', 'look-template.json');
  assert.ok(existsSync(file), file);
  const look = readLook(readFileSync(file, 'utf8'));
  assert.equal(look.source.type, 'clip');
  assert.equal(look.source.ref, 'film.html#card');
  assert.ok(look.tree.some((n) => n.type === 'cdl'), look.tree.map((n) => n.type).join(' '));
  assert.equal(look.analysis.reference.paired, true);
  assert.ok(look.analysis.fit.deltaE00_p95 < 5, String(look.analysis.fit.deltaE00_p95));
  assert.ok(existsSync(join(root, 'looks', 'look-card-look-100.ctf')));

  const list = color(root, 'look', 'list');
  assert.equal(list.status, 0, list.err);
  assert.match(list.out, /^card-look {2}/m);
  const shown = color(root, 'look', 'show', 'card-look');
  assert.equal(JSON.parse(shown.out).slug, 'card-look');
});

test('look apply puts the template in a clip\'s chain at a strength; a page is refused for a layer look', async (t) => {
  const root = project();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  assert.equal(color(root, 'balance', 'card').status, 0);
  assert.equal(color(root, 'look', 'make', 'card', '--name', 'card-look').status, 0);
  const applied = color(root, 'look', 'apply', 'dim', '--look', 'card-look', '--strength', '60');
  assert.equal(applied.status, 0, applied.err);
  assert.deepEqual(chainOf(styleOf(root, 'dim')), ['looks/in-rec709.ctf', 'looks/look-card-look-60.ctf', 'looks/out-rec709.ctf']);
  assert.ok(existsSync(join(root, 'looks', 'look-card-look-60.ctf')));
  /* the same template again: a new strength, still one in the chain */
  assert.equal(color(root, 'look', 'apply', 'dim', '--look', 'card-look', '--strength', '80').status, 0);
  assert.deepEqual(chainOf(styleOf(root, 'dim')), ['looks/in-rec709.ctf', 'looks/look-card-look-80.ctf', 'looks/out-rec709.ctf']);
  assert.equal(color(root, 'look', 'apply', 'dim').status, 2, 'which template must be said');
  /* a still is drawn on the page path: the video look cannot be applied there */
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=0x7c5a3a:s=160x90', '-frames:v', '1', join(root, 'still.png')]);
  const html = readFileSync(join(root, 'film.html'), 'utf8').replace('</section>', '  <img id="still" src="still.png">\n</section>');
  writeFileSync(join(root, 'film.html'), html);
  const refused = color(root, 'look', 'apply', 'still', '--look', 'card-look');
  assert.equal(refused.status, 2);
  assert.match(refused.err, /drawn by a page or a still/);
});

test('look check measures the template against its reference and writes the report', async (t) => {
  const root = project();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  assert.equal(color(root, 'balance', 'card').status, 0);
  assert.equal(color(root, 'look', 'make', 'card', '--name', 'card-look').status, 0);
  const checked = color(root, 'look', 'check', 'dim', '--look', 'card-look', '--json');
  assert.equal(checked.status, 0, checked.err);
  const report = JSON.parse(checked.out);
  assert.equal(report.paired, true);
  assert.equal(report.clips[0].clip, 'dim');
  assert.ok(report.clips[0].metrics.deltaE00.p50 >= 0);
  assert.ok(report.clips[0].metrics.ssim <= 1);
  const dir = join(root, 'looks', 'templates', 'card-look');
  const reports = readdirSync(dir).filter((f) => /^check-.*\.json$/.test(f));
  assert.equal(reports.length, 1, reports.join(' '));
  const baseline = color(root, 'look', 'check', 'dim', '--look', 'card-look', '--baseline', 'none', '--json');
  assert.equal(baseline.status, 0, baseline.err);
  assert.equal(JSON.parse(baseline.out).clips[0].baseline.grade, 'none');
});

test('look make reads an external picture as unpaired, and rm keeps what the film still uses', async (t) => {
  const root = project();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=0x7c5a3a:s=160x90', '-frames:v', '1', join(root, 'still.png')]);
  const made = color(root, 'look', 'make', 'still.png', '--name', 'from-still');
  assert.equal(made.status, 0, made.err);
  const look = readLook(readFileSync(join(root, 'looks', 'templates', 'from-still', 'look-template.json'), 'utf8'));
  assert.equal(look.source.type, 'picture');
  assert.equal(look.analysis.reference.paired, false);
  assert.equal(look.analysis.fit.paired, false);
  assert.match(color(root, 'look', 'list').out, /^from-still .*Lab Δ q /m);

  assert.equal(color(root, 'look', 'apply', 'dim', '--look', 'from-still').status, 0);
  const removed = color(root, 'look', 'rm', 'from-still');
  assert.equal(removed.status, 0, removed.err);
  assert.ok(!existsSync(join(root, 'looks', 'templates', 'from-still')));
  assert.match(removed.out, /kept looks\/look-from-still-100\.ctf/);
  assert.ok(existsSync(join(root, 'looks', 'look-from-still-100.ctf')), 'still in dim\'s chain');
});
