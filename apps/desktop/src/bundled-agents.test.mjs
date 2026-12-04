import { test } from 'node:test';
import assert from 'node:assert/strict';
import { findQoder, findWorkBuddy, readWorkBuddyModel, workbuddyCliAt, newestBundledNode } from './bundled-agents.mjs';

/** A tiny file system: `files` are paths that exist, `dirs` are folders whose listing can be asked for. */
function fakeFs(files = [], folders = {}) {
  const key = (path) => String(path).replace(/\\/g, '/').toLowerCase();
  const set = new Set(files.map(key));
  const dirs = Object.fromEntries(Object.entries(folders).map(([name, entries]) => [key(name), entries]));
  return {
    exists: (path) => set.has(key(path)),
    readdir: (path) => {
      const found = dirs[key(path)];
      if (!found) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return found.map((name) => ({ name, isDirectory: () => true, isFile: () => false }));
    },
    readFile: (path) => {
      throw Object.assign(new Error(`no read for ${path}`), { code: 'ENOENT' });
    },
  };
}

const winHome = 'C:\\Users\\user\\home';
const workbuddyRoot = `${winHome}\\AppData\\Local\\Programs\\WorkBuddy`;
const cli = `${workbuddyRoot}\\resources\\app.asar.unpacked\\cli\\bin\\codebuddy`;
const node = `${winHome}\\.workbuddy\\binaries\\node\\versions\\22.22.2-6\\node.exe`;

test('WorkBuddy is found by its application folder, its bundled CLI and its bundled Node', () => {
  const fs = fakeFs([`${workbuddyRoot}\\WorkBuddy.exe`, cli, node],
    {
      [`${winHome}\\AppData\\Local\\Programs`]: ['WorkBuddy'],
      [`${winHome}\\.workbuddy\\binaries\\node\\versions`]: ['22.22.2-6'],
    });
  const found = findWorkBuddy({ home: winHome, platform: 'win32', ...fs });
  assert.equal(found.installed, true);
  assert.equal(found.app, `${workbuddyRoot}\\WorkBuddy.exe`);
  assert.equal(found.cli, cli);
  assert.equal(found.node, node);
  assert.equal(found.configDir, `${winHome}\\.workbuddy`);
});

test('a WorkBuddy folder without its CLI is installed but has no usable CLI', () => {
  const fs = fakeFs([`${workbuddyRoot}\\WorkBuddy.exe`], { [`${winHome}\\AppData\\Local\\Programs`]: ['WorkBuddy'] });
  const found = findWorkBuddy({ home: winHome, platform: 'win32', ...fs });
  assert.equal(found.installed, true);
  assert.equal(found.cli, null);
  assert.equal(found.node, null);
});

test('no WorkBuddy at all is absent, not a guess', () => {
  const fs = fakeFs([], {});
  const found = findWorkBuddy({ home: winHome, platform: 'win32', ...fs });
  assert.equal(found.installed, false);
  assert.equal(found.app, null);
  assert.equal(found.cli, null);
});

test('the newest bundled Node is the one DSH-style version folders offer', () => {
  const versions = `${winHome}\\.workbuddy\\binaries\\node\\versions`;
  const fs = fakeFs([`${versions}\\22.9.0\\node.exe`, `${versions}\\22.22.2-6\\node.exe`],
    { [versions]: ['22.9.0', '22.22.2-6'] });
  assert.equal(newestBundledNode(`${winHome}\\.workbuddy`, fs), `${versions}\\22.22.2-6\\node.exe`);
  assert.equal(newestBundledNode(`${winHome}\\.nope`, fs), null);
});

test('the CLI is inside the app archive folder on every platform', () => {
  assert.equal(workbuddyCliAt('/Applications/WorkBuddy.app'),
    '/Applications/WorkBuddy.app/Contents/Resources/app.asar.unpacked/cli/bin/codebuddy');
  assert.equal(workbuddyCliAt('C:\\WorkBuddy'), `${'C:\\WorkBuddy'}\\resources\\app.asar.unpacked\\cli\\bin\\codebuddy`);
});

test('a WorkBuddy models file in object shape is reported by presence, count and entry, never by value', () => {
  const models = `${winHome}\\.workbuddy\\models.json`;
  const fs = {
    ...fakeFs([`${workbuddyRoot}\\WorkBuddy.exe`, models], { [`${winHome}\\AppData\\Local\\Programs`]: ['WorkBuddy'] }),
    readFile: (path) => {
      assert.equal(path, models);
      return JSON.stringify({ providers: { one: { apiKey: 'sk-never-shown' }, two: { apiKey: 'sk-also-never-shown' } } });
    },
  };
  const found = findWorkBuddy({ home: winHome, platform: 'win32', ...fs });
  assert.equal(found.models.present, true);
  assert.equal(found.models.providers, 2);
  assert.deepEqual(found.models.entries, [
    { id: 'one', name: 'one', baseURL: '', models: ['one'], hasKey: true },
    { id: 'two', name: 'two', baseURL: '', models: ['two'], hasKey: true },
  ]);
  assert.equal(JSON.stringify(found).includes('sk-'), false);
});

test('a WorkBuddy models file in array shape names each built-in model, with no key value', () => {
  const models = `${winHome}\\.workbuddy\\models.json`;
  const fs = {
    ...fakeFs([`${workbuddyRoot}\\WorkBuddy.exe`, models], { [`${winHome}\\AppData\\Local\\Programs`]: ['WorkBuddy'] }),
    readFile: () => JSON.stringify([{
      id: 'claude-opus-5-5', name: 'claude-opus-5-5', vendor: 'Custom', url: 'https://api.example.com',
      apiKey: 'sk-workbuddy-never-shown', supportsToolCall: true, useCustomProtocol: false,
    }]),
  };
  const found = findWorkBuddy({ home: winHome, platform: 'win32', ...fs });
  assert.equal(found.models.present, true);
  assert.equal(found.models.providers, 1);
  assert.deepEqual(found.models.entries, [
    { id: 'claude-opus-5-5', name: 'claude-opus-5-5', baseURL: 'https://api.example.com', models: ['claude-opus-5-5'], hasKey: true },
  ]);
  assert.equal(JSON.stringify(found).includes('sk-'), false);
});

test('a models file with an unknown shape is still only its presence', () => {
  const models = `${winHome}\\.workbuddy\\models.json`;
  const fs = {
    ...fakeFs([`${workbuddyRoot}\\WorkBuddy.exe`, models], { [`${winHome}\\AppData\\Local\\Programs`]: ['WorkBuddy'] }),
    readFile: () => 'not json at all',
  };
  assert.deepEqual(findWorkBuddy({ home: winHome, platform: 'win32', ...fs }).models, { present: true, providers: null, entries: [] });
});

test('one built-in WorkBuddy model is read for the main process only: address, model and its stored key', () => {
  const fs = {
    readFile: () => JSON.stringify([
      { id: 'claude-opus-5-5', name: 'Claude Opus (custom)', url: 'https://api.example.com', apiKey: 'sk-main-only' },
      { id: 'other', name: 'Other', url: 'https://other.example.com', apiKey: 'sk-other' },
    ]),
  };
  const read = readWorkBuddyModel(`${winHome}\\.workbuddy`, 'claude-opus-5-5', fs);
  assert.deepEqual(read, { ok: true, entry: { name: 'Claude Opus (custom)', baseURL: 'https://api.example.com', model: 'claude-opus-5-5', key: 'sk-main-only' } });
  assert.deepEqual(readWorkBuddyModel(`${winHome}\\.workbuddy`, 'gone', fs), { ok: false, code: 'model-gone', error: 'That WorkBuddy model does not exist any more.' });
});

test('a built-in WorkBuddy model without a stored key is key-missing', () => {
  const fs = { readFile: () => JSON.stringify([{ id: 'claude-opus-5-5', name: 'No key', url: 'https://api.example.com' }]) };
  const read = readWorkBuddyModel(`${winHome}\\.workbuddy`, 'claude-opus-5-5', fs);
  assert.equal(read.ok, false);
  assert.equal(read.code, 'key-missing');
});

test('Qoder is found through its command names, and its config folder is reported, not required', () => {
  const bin = `${winHome}\\AppData\\Local\\Programs\\Qoder\\bin`;
  const fs = fakeFs([`${bin}\\qodercli.cmd`, `${winHome}\\.qoder\\config.json`]);
  const found = findQoder({ home: winHome, platform: 'win32', pathDirs: [bin], ...fs });
  assert.equal(found.installed, true);
  assert.equal(found.cli, `${bin}\\qodercli.cmd`);
  assert.equal(found.configDir, `${winHome}\\.qoder`);
});

test('Qoder not installed is absent and keeps the install page', () => {
  const fs = fakeFs([]);
  const found = findQoder({ home: winHome, platform: 'win32', pathDirs: [], ...fs });
  assert.equal(found.installed, false);
  assert.equal(found.cli, null);
  assert.equal(found.install, 'https://qoder.com/');
});
