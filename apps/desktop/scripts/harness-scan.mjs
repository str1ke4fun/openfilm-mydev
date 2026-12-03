#!/usr/bin/env node
/**
 * The harness scan as a command: the same report the desktop's wizard reads, printed as JSON for the branch
 * launcher. `--deep` also reads DSH's configuration; without it the scan only looks for programs.
 *
 *   node apps/desktop/scripts/harness-scan.mjs [--json] [--pretty] [--deep] [--timeout <ms>]
 *
 * The report never carries a key: providers are ids, model ids and a yes/no. Exit code 0 whenever a report was
 * produced, even with nothing installed; 1 only when the scan itself could not run.
 */
import { execFile } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

import { detectAgentInstallation } from '../src/agent-installation.mjs';
import { findQoder, findWorkBuddy } from '../src/bundled-agents.mjs';
import { createDiscovery } from '../src/harness-discovery.mjs';
import { createHarnessRuntime, dshCredentialRefs } from '../src/harness-ipc.mjs';

function parseArgs(argv) {
  const options = { json: false, pretty: false, deep: false, timeout: 10_000, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--json') options.json = true;
    else if (arg === '--pretty') options.pretty = true;
    else if (arg === '--deep') options.deep = true;
    else if (arg === '--help' || arg === '-h') options.help = true;
    else if (arg === '--timeout') options.timeout = Math.max(500, Number(argv[++i]) || options.timeout);
    else throw new Error(`Unknown option: ${arg}`);
  }
  return options;
}

const HELP = `Usage: harness-scan.mjs [--json] [--pretty] [--deep] [--timeout <ms>]

  --json       print the report as JSON (the default when stdout is not a terminal)
  --pretty     indent the JSON
  --deep       also read DSH's configuration (starts "dsh --dump-config")
  --timeout    how long DSH may take, in milliseconds (default 10000)
  --help       this text`;

/** `dsh --profile <p> --dump-config`, bounded; the only command the scan starts. */
function dumpFrom(cli, profile, timeout) {
  /* the found program is a path string; a caller that hands `{ path }` is accepted too */
  const program = typeof cli === 'string' ? cli : cli?.path ?? 'dsh';
  return new Promise((resolve, reject) => {
    execFile(program, ['--profile', profile, '--dump-config'], {
      timeout, windowsHide: true, maxBuffer: 8 * 1024 * 1024, shell: process.platform === 'win32',
    }, (error, stdout) => (error ? reject(error) : resolve(stdout)));
  });
}

/** A key store that holds nothing: the scan reads DSH's profile, never its keys. */
const noKeys = {
  get: () => null,
  set: () => ({ ok: false, code: 'read-only', error: 'The scan does not store keys.' }),
  redactAll: (text) => String(text),
};

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    process.stdout.write(`${HELP}\n`);
    return;
  }
  const detect = (id) => detectAgentInstallation(id);
  const harness = createHarnessRuntime({
    dataDir: mkdtempSync(join(tmpdir(), 'openfilm-scan-')),
    keys: noKeys,
    /* the same names-only judgement the app makes: a key DSH already holds is not missing */
    dshRefs: dshCredentialRefs(),
    detect: async () => {
      const found = detect('deepseek');
      return { installed: found.installed, cli: found.cli, source: found.source ?? null };
    },
    dump: async ({ cli, profile }) => dumpFrom(cli, profile, options.timeout),
  });
  const discovery = createDiscovery({
    home: homedir(),
    detect,
    harness,
    workbuddy: () => findWorkBuddy(),
    qoder: () => findQoder(),
  });
  const report = await discovery.scan({ deep: options.deep });
  const asJson = options.json || !process.stdout.isTTY || options.pretty;
  if (asJson) {
    process.stdout.write(`${JSON.stringify(report, null, options.pretty ? 2 : 0)}\n`);
    return;
  }
  process.stdout.write(`Harness scan (${report.platform}${report.deep ? ', deep' : ''})\n`);
  for (const entry of report.harnesses) {
    process.stdout.write(`  ${entry.state.padEnd(16)} ${entry.label}${entry.cli ? ` — ${entry.cli.path}` : ''}\n`);
  }
}

main().catch((error) => {
  process.stderr.write(`harness-scan: ${error?.message ?? error}\n`);
  process.exit(1);
});
