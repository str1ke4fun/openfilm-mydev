/**
 * The color workbench's Looks tab (SPEC-015): a template fitted from the shot in hand is saved as its manifest and
 * its compiled .ctf, listed at once (the write is awaited before the list is read again), and applied to the film.
 * The page API takes the manifest too (studio/server/page-text.mjs); without that the fit was rolled back in silence.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { filmHtml } from '../src/film-doc.mjs';
import { openProject } from './server/projects.mjs';
import { startStudio } from './server/server.mjs';

test('a look fitted from the shot is saved, listed at once and applied to the film', { timeout: 180000 }, async () => {
  const scratch = await mkdtemp(join(tmpdir(), 'of-looks-tab-'));
  const names = ['HOME', 'SHARED_HOME', 'LIBRARY', 'SAVED', 'EXPORTS', 'TRASH_DIR'];
  const saved = new Map(names.map((name) => [`OPENFILM_${name}`, process.env[`OPENFILM_${name}`]]));
  for (const name of names) process.env[`OPENFILM_${name}`] = join(scratch, name.toLowerCase());
  let studio, browser;
  try {
    const root = join(process.env.OPENFILM_LIBRARY, 'Looks');
    await mkdir(join(root, 'assets'), { recursive: true });
    const mp4 = join(root, 'assets', 'ref.mp4');
    const enc = spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=s=640x360:r=12:d=2', '-pix_fmt', 'yuv420p', '-c:v', 'libx264', mp4]);
    assert.equal(enc.status, 0, String(enc.stderr));
    await writeFile(join(root, 'film.html'), filmHtml({ stage: { w: 640, h: 360 }, tracks: [{ clips: [{ id: 'shot', src: 'assets/ref.mp4', time: [0, 2] }] }] }));
    const project = await openProject(root);
    studio = await startStudio({ port: 0, openBrowser: () => {}, editorDir: process.env.OPENFILM_TEST_EDITOR_DIR });
    const on = await fetch(`${studio.origin}/api/plugins/color`, {
      method: 'PUT', headers: { 'x-studio-key': studio.key, 'content-type': 'application/json' }, body: JSON.stringify({ on: true }),
    });
    assert.equal(on.status, 200, await on.text());
    browser = await chromium.launch({ headless: true, args: ['--use-angle=swiftshader'] });
    const page = await browser.newPage({ viewport: { width: 1600, height: 1000 }, locale: 'en-US', reducedMotion: 'reduce' });
    page.setDefaultTimeout(15000);
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('response', (r) => { if (r.status() >= 500) errors.push(`http ${r.status()} ${r.request().method()} ${r.url()}`); });
    await page.addInitScript(() => {
      localStorage.setItem('openfilm.language', 'en');
      /* an existing project: the first-import risk checklist has been seen */
      localStorage.setItem('openfilm.risk.seen', 'import,detach,export');
    });
    await page.goto(`${studio.origin}/projects/${project.id}?key=${studio.key}`);
    await page.locator('[data-block-id]').first().waitFor({ state: 'visible' });

    /* the workbench switcher: Color */
    await page.getByRole('button', { name: 'Editors', exact: true }).click();
    await page.locator('[role="menuitemradio"][data-mode-option="color"]').click();
    const tabs = page.getByRole('tablist', { name: 'Grading tools' });
    await tabs.waitFor();
    assert.deepEqual(await tabs.getByRole('tab').allTextContents(), ['Basic', 'Wheels', 'Curves', 'Hue', 'Styles', 'Looks']);

    /* the looks tab: empty at first; a template fitted from the shot shows at once, without leaving the tab */
    await tabs.getByRole('tab', { name: 'Looks', exact: true }).click();
    await page.getByText('No looks yet').waitFor();
    await page.getByRole('button', { name: 'This shot', exact: true }).click();
    await page.getByText(/^Fitted /).waitFor({ timeout: 60000 });
    const all = page.getByRole('button', { name: /^Whole film \(1\)$/ });
    await all.waitFor({ timeout: 15000 });
    const made = await readdir(join(root, 'looks'));
    assert.ok(made.includes('templates'), `the template is saved: ${made.join(', ')}`);
    assert.ok(made.some((name) => /^look-.*\.ctf$/.test(name)), `its compiled file is saved: ${made.join(', ')}`);

    /* applied to the film: film.html gains the look chain, and a strength change is written */
    const before = await readFile(join(root, 'film.html'), 'utf8');
    assert.equal(before.includes('looks/'), false, 'the film has no look yet');
    await all.click();
    await page.getByText(/The look at \d+% on 1 shots|On 1 shots/).waitFor({ timeout: 30000 });
    let html = before;
    for (let i = 0; i < 50 && !html.includes('looks/'); i++) {
      html = await readFile(join(root, 'film.html'), 'utf8');
      if (!html.includes('looks/')) await page.waitForTimeout(200);
    }
    assert.ok(html.includes('looks/'), 'film.html names the look');
    const strength = page.locator('input[aria-label="Strength"]');
    await strength.focus();
    for (let i = 0; i < 4; i++) await page.keyboard.press('ArrowLeft');
    let committed = false;
    for (let i = 0; i < 50 && !committed; i++) {
      const now = await readFile(join(root, 'film.html'), 'utf8');
      committed = now !== html;
      if (!committed) await page.waitForTimeout(200);
    }
    assert.ok(committed, 'the strength change is written');

    assert.deepEqual(errors, []);
  } finally {
    await browser?.close();
    await studio?.close();
    for (const [name, value] of saved) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
    await rm(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
  }
});
