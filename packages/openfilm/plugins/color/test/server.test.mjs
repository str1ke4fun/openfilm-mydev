// The color plugin's /looks routes (server.mjs), driven through the route factory as Studio calls them: the film's
// templates listed, fitted, applied at a strength, checked, and removed. The routes only work out; the files a make
// returns are written here, as the workbench writes them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import routesOf from '../server.mjs';

const BIN = fileURLToPath(new URL('../bin/', import.meta.url));

/** A project: a warm grey card (graded), a dim one, a second each. */
function project() {
  const root = mkdtempSync(join(tmpdir(), 'openfilm-color-routes-'));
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
  const graded = spawnSync(process.execPath, [join(BIN, 'balance.mjs'), 'card'], { cwd: root, encoding: 'utf8', env: { ...process.env, OPENFILM_PROJECT: '' } });
  assert.equal(graded.status, 0, graded.stderr);
  return root;
}

/** The plugin's routes over a project at `root`, with the body a request brought. */
function routesFor(root) {
  let body;
  const HttpError = class extends Error {
    constructor(status, message) { super(message); this.status = status; }
  };
  const routes = routesOf({ project: async () => ({ path: root }), HttpError, readJson: async () => body });
  const call = (method, path, { params = {}, json, search = '' } = {}) => {
    body = json;
    const handler = routes[`${method} ${path}`];
    assert.ok(handler, `no route ${method} ${path}`);
    return handler({ req: {}, res: {}, params: { project: 'p', ...params }, url: new URL(`http://studio.test/${search}`) });
  };
  return { call };
}

/** What a refused call threw: its status and what it said. */
async function refusal(promise) {
  try { await promise; } catch (e) { return { status: e.status, message: e.message }; }
  assert.fail('the route should have refused');
}

/** A project file written from a route's `files`, as the workbench writes them. */
function writeFiles(root, files) {
  for (const f of files) {
    const at = join(root, ...f.path.split('/'));
    mkdirSync(dirname(at), { recursive: true });
    writeFileSync(at, f.text);
  }
}

test('the /looks routes: listed, fitted from a shot, applied at a strength, checked, removed', async (t) => {
  const root = project();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { call } = routesFor(root);

  assert.deepEqual(await call('GET', '/projects/:project/looks'), { looks: [] });
  /* nothing is written by the fit: the files it returns are for the workbench to write */
  const made = await call('POST', '/projects/:project/looks', { json: { ref: 'card', name: 'card-look' } });
  assert.equal(made.slug, 'card-look');
  assert.equal(made.look.analysis.reference.paired, true);
  assert.deepEqual(made.files.map((f) => f.path), ['looks/templates/card-look/look-template.json', 'looks/look-card-look-100.ctf']);
  assert.equal(existsSync(join(root, 'looks', 'templates', 'card-look', 'look-template.json')), false);
  writeFiles(root, made.files);

  /* the list: each template as it says of itself, its whole manifest included so a page can compile it */
  const list = await call('GET', '/projects/:project/looks');
  assert.equal(list.looks.length, 1);
  assert.equal(list.looks[0].slug, 'card-look');
  assert.equal(list.looks[0].kind, 'layer');
  assert.deepEqual(list.looks[0].tree, made.look.tree.map((n) => n.type));
  assert.equal(list.looks[0].look.slug, 'card-look');
  assert.ok(list.looks[0].confidence > 0);
  assert.ok(Array.isArray(list.looks[0].warnings));
  /* one that does not read is listed with why, not answered with a 500 */
  mkdirSync(join(root, 'looks', 'templates', 'broken'), { recursive: true });
  writeFileSync(join(root, 'looks', 'templates', 'broken', 'look-template.json'), '{"version": 9}');
  const broken = await call('GET', '/projects/:project/looks');
  assert.equal(broken.looks.length, 2);
  assert.match(broken.looks.find((r) => r.slug === 'broken').error, /version/);
  rmSync(join(root, 'looks', 'templates', 'broken'), { recursive: true, force: true });

  /* applied at a percent, the same numbers as the CLI: 80 → 0.8, the compiled file and the clips' styled chains */
  const applied = await call('POST', '/projects/:project/looks/apply', { json: { look: 'card-look', clips: ['dim'], strength: 80 } });
  assert.equal(applied.strength, 0.8);
  assert.equal(applied.path, 'looks/look-card-look-80.ctf');
  assert.match(applied.text, /<Description>card-look, 80%<\/Description>/);
  assert.deepEqual(applied.styles.map((s) => s.id), ['dim']);
  assert.match(applied.styles[0].style, /url\(looks\/in-rec709\.ctf\) url\(looks\/look-card-look-80\.ctf\) url\(looks\/out-rec709\.ctf\)/);
  assert.equal(existsSync(join(root, 'looks', 'look-card-look-80.ctf')), false, 'the apply route works it out; the workbench writes it');
  /* what a call must say, and what a template that is not there is: a 400, then a 422 with the reason */
  assert.equal((await refusal(call('POST', '/projects/:project/looks', { json: {} }))).status, 400);
  assert.equal((await refusal(call('POST', '/projects/:project/looks', { json: { ref: 'nowhere.png' } }))).status, 422);
  assert.equal((await refusal(call('POST', '/projects/:project/looks/apply', { json: { look: 'card-look', clips: [] } }))).status, 400);
  const missing = await refusal(call('POST', '/projects/:project/looks/apply', { json: { look: 'nope', clips: ['dim'] } }));
  assert.equal(missing.status, 422);
  assert.match(missing.message, /no look template nope/);

  /* a page or a still takes only a screen template: refused with the reason */
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=0x7c5a3a:s=160x90', '-frames:v', '1', join(root, 'still.png')]);
  const html = readFileSync(join(root, 'film.html'), 'utf8').replace('</section>', '  <img id="still" src="still.png">\n</section>');
  writeFileSync(join(root, 'film.html'), html);
  const drawn = await refusal(call('POST', '/projects/:project/looks/apply', { json: { look: 'card-look', clips: ['still'], strength: 60 } }));
  assert.equal(drawn.status, 422);
  assert.match(drawn.message, /drawn by a page or a still/);
  assert.match(drawn.message, /--kind screen/);

  /* checked: the report against the template's own reference, and a baseline; only the report is written */
  const checked = await call('POST', '/projects/:project/looks/check', { json: { look: 'card-look', clips: ['dim'] } });
  assert.equal(checked.report.paired, true);
  assert.equal(checked.report.clips[0].clip, 'dim');
  assert.ok(checked.report.clips[0].metrics.deltaE00.p50 >= 0);
  assert.ok(checked.report.clips[0].metrics.ssim <= 1);
  assert.match(checked.file, /^looks\/templates\/card-look\/check-.*\.json$/);
  assert.ok(existsSync(join(root, ...checked.file.split('/'))));
  const none = await call('POST', '/projects/:project/looks/check', { json: { look: 'card-look', clips: ['dim'], baseline: 'none' } });
  assert.equal(none.report.clips[0].baseline.grade, 'none');

  /* removed: the compiled file a clip still names stays; one nothing names goes with the template */
  writeFileSync(join(root, 'looks', 'look-card-look-80.ctf'), applied.text);
  const styled = readFileSync(join(root, 'film.html'), 'utf8').replace(/<video id="dim"[^>]*>/, (tag) => tag.replace('<video id="dim"', `<video id="dim" style="${applied.styles[0].style}"`));
  writeFileSync(join(root, 'film.html'), styled);
  const removed = await call('DELETE', '/projects/:project/looks/:slug', { params: { slug: 'card-look' } });
  assert.deepEqual(removed, { slug: 'card-look', kept: ['look-card-look-80.ctf'], users: ['dim'] });
  assert.equal(existsSync(join(root, 'looks', 'templates', 'card-look')), false);
  assert.equal(existsSync(join(root, 'looks', 'look-card-look-100.ctf')), false);
  assert.equal(existsSync(join(root, 'looks', 'look-card-look-80.ctf')), true, 'still in the film.html#dim chain');
  assert.deepEqual(await call('GET', '/projects/:project/looks'), { looks: [] });
  assert.equal((await refusal(call('DELETE', '/projects/:project/looks/:slug', { params: { slug: 'card-look' } }))).status, 404);
});
