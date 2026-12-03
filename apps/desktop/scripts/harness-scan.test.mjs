import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('./harness-scan.mjs', import.meta.url));

/** The scan on an empty computer: a temporary home and no PATH to find anything in. */
function scan(args = ['--json'], home = mkdtempSync(join(tmpdir(), 'openfilm-scan-home-'))) {
  const env = {
    ...process.env,
    USERPROFILE: home,
    HOME: home,
    APPDATA: join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: join(home, 'AppData', 'Local'),
    PATH: '',
  };
  return new Promise((resolve) => {
    execFile(process.execPath, [script, ...args], { env, timeout: 30_000, windowsHide: true }, (error, stdout, stderr) => {
      resolve({ code: error?.code ?? 0, stdout, stderr });
    });
  });
}

test('an empty computer prints a report, all absent, and exits 0', async () => {
  const { code, stdout, stderr } = await scan();
  assert.equal(code, 0, stderr);
  const report = JSON.parse(stdout);
  assert.equal(report.version, 1);
  assert.equal(report.deep, false);
  assert.deepEqual(report.harnesses.map((entry) => entry.id), ['deepseek', 'claude', 'codex', 'workbuddy', 'qoder']);
  assert.ok(report.harnesses.every((entry) => entry.state === 'absent'));
  assert.equal(report.summary.found, 0);
  assert.equal(stdout.includes('sk-'), false);
  assert.equal(stdout.includes('last4'), false);
});

test('--pretty is JSON too, and --help is not a scan', async () => {
  const pretty = await scan(['--json', '--pretty']);
  assert.equal(pretty.code, 0);
  const report = JSON.parse(pretty.stdout);
  assert.equal(report.version, 1);
  assert.match(pretty.stdout, /\n  "/);
  const help = await scan(['--help']);
  assert.equal(help.code, 0);
  assert.match(`${help.stdout}${help.stderr}`, /Usage:/);
});

test('an unknown option fails loudly', async () => {
  const { code, stderr } = await scan(['--nope']);
  assert.equal(code, 1);
  assert.match(stderr, /Unknown option/);
});
