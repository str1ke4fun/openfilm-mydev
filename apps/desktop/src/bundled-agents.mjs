/**
 * Agents a desktop app carries inside itself, and the ones OpenFilm can only point at: where WorkBuddy keeps its
 * application, the CodeBuddy CLI it bundles (`resources/app.asar.unpacked/cli/bin/codebuddy`) and the Node it keeps
 * for that CLI, and where Qoder's command lives. Finding them is not using them: WorkBuddy's CLI asks WorkBuddy for
 * a gateway secret that exists only in the app's memory, so OpenFilm detects it and offers its own key (BYOK)
 * instead of starting it as an agent.
 *
 * `models.json` — WorkBuddy's own provider file, plain text on disk — is read for its presence, how many providers
 * it lists, and each entry's id, name, address, models and whether a key is stored. No key value is ever part of
 * what the scan returns; `readWorkBuddyModel` hands one key to the main process only, for an explicit import.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, posix, win32 } from 'node:path';

/** The path flavor a path belongs to: a backslash or a drive letter means Windows, whatever this machine runs. */
const pathOf = (path) => (/^[A-Za-z]:[\\/]|\\/.test(String(path)) ? win32 : posix);

/** Where WorkBuddy keeps its own data (`~/.workbuddy`): its CLI's config, its providers, its bundled runtimes. */
export const workbuddyConfigDir = (home = homedir()) => pathOf(home).join(home, '.workbuddy');

/** Qoder's install page, the only thing useful while its command is not there. */
export const QODER_INSTALL = 'https://qoder.com/';

/** Qoder's command names, its installer's and the short alias. */
export const QODER_NAMES = Object.freeze(['qodercli', 'qoder']);

/**
 * The CodeBuddy CLI inside a WorkBuddy installation folder: under `resources` on Windows and Linux, under
 * `Contents/Resources` inside the app bundle on a Mac.
 */
export function workbuddyCliAt(root) {
  const path = pathOf(root);
  const resources = /\.app$/i.test(root) ? path.join(root, 'Contents', 'Resources') : path.join(root, 'resources');
  return path.join(resources, 'app.asar.unpacked', 'cli', 'bin', 'codebuddy');
}

/** The newest bundled Node under `<config>/binaries/node/versions`, or null. */
export function newestBundledNode(configDir, { exists = existsSync, readdir = readdirSync } = {}) {
  const path = pathOf(configDir);
  const versions = path.join(configDir, 'binaries', 'node', 'versions');
  let names;
  try { names = readdir(versions).map((entry) => (typeof entry === 'string' ? entry : entry?.name)).filter(Boolean); } catch { return null; }
  const parts = (name) => (name.match(/\d+/g) ?? []).map(Number);
  const newer = (a, b) => {
    const left = parts(a); const right = parts(b);
    for (let i = 0; i < Math.max(left.length, right.length); i += 1) {
      const one = left[i] ?? 0; const two = right[i] ?? 0;
      if (one !== two) return one > two;
    }
    return false;
  };
  const best = names.sort((a, b) => (newer(a, b) ? -1 : newer(b, a) ? 1 : 0))[0];
  if (!best) return null;
  const node = path.join(versions, best, 'node.exe');
  return exists(node) ? node : path.join(versions, best, 'bin', 'node');
}

/** WorkBuddy's application folders to look in, by platform. Best effort: an unknown install there is simply absent. */
function workbuddyRoots({ home, platform, readdir }) {
  const path = pathOf(home);
  if (platform === 'win32') {
    const programs = path.join(home, 'AppData', 'Local', 'Programs');
    let named = [];
    try {
      named = readdir(programs).map((entry) => (typeof entry === 'string' ? entry : entry?.name))
        .filter((name) => /^WorkBuddy/i.test(name)).map((name) => path.join(programs, name));
    } catch { /* no folder: the fixed name may still be there */ }
    return [...new Set([...named, path.join(programs, 'WorkBuddy')])];
  }
  if (platform === 'darwin') return [`/Applications/WorkBuddy.app`, path.join(home, 'Applications', 'WorkBuddy.app')];
  return [path.join(home, '.local', 'share', 'WorkBuddy'), '/opt/WorkBuddy'];
}

/** The application program inside a WorkBuddy folder. */
function workbuddyAppAt(root, platform) {
  const path = pathOf(root);
  if (platform === 'darwin') return path.join(root, 'Contents', 'MacOS', 'WorkBuddy');
  if (platform === 'win32') return path.join(root, 'WorkBuddy.exe');
  return path.join(root, 'workbuddy');
}

/** A trimmed string from anything a models file may hold, or ''. */
const text = (value) => (typeof value === 'string' ? value.trim() : typeof value === 'number' ? String(value) : '');

/** The raw entries of WorkBuddy's models file, in either shape it writes: an array, or a providers/models map. */
function modelEntries(parsed) {
  if (Array.isArray(parsed)) return parsed.filter((entry) => entry && typeof entry === 'object');
  const map = parsed && typeof parsed === 'object'
    ? (parsed.providers && typeof parsed.providers === 'object' && !Array.isArray(parsed.providers) ? parsed.providers
      : parsed.models && typeof parsed.models === 'object' && !Array.isArray(parsed.models) ? parsed.models : null)
    : null;
  if (!map) return null;
  return Object.entries(map).map(([id, value]) => ({ id, ...(value && typeof value === 'object' && !Array.isArray(value) ? value : {}) }));
}

/** The models a raw entry names: its `models` list, its `model`, or its own id. */
function modelsOfEntry(entry) {
  const id = text(entry.id);
  const listed = Array.isArray(entry.models)
    ? entry.models.map((model) => (typeof model === 'string' ? text(model) : text(model?.id))).filter(Boolean)
    : [];
  const one = text(entry.model) || text(entry.modelId);
  return [...new Set([...listed, ...(one ? [one] : []), ...(id ? [id] : [])])];
}

/** The page's view of one entry: ids, names and whether a key exists — never the key itself. */
function publicModelEntry(entry) {
  const id = text(entry.id);
  return {
    id,
    name: text(entry.name) || id,
    baseURL: text(entry.url) || text(entry.baseURL),
    models: modelsOfEntry(entry),
    hasKey: Boolean(text(entry.apiKey)),
  };
}

/** WorkBuddy's models file as the scan reports it: a count and public entries, or null when its shape is unknown. */
function readModels(text) {
  let parsed;
  try { parsed = JSON.parse(text); } catch { return { providers: null, entries: [] }; }
  const entries = modelEntries(parsed);
  if (!entries) return { providers: null, entries: [] };
  return { providers: entries.length, entries: entries.map(publicModelEntry).filter((entry) => entry.id) };
}

/**
 * One built-in WorkBuddy model with the key WorkBuddy already stores, for the main process to copy into OpenFilm's
 * own sealed key store. The key is in this result and nowhere else: never in a scan report, an IPC result or a log.
 * @param {string} configDir @param {string} id
 * @param {{ readFile?: typeof readFileSync }} [options]
 */
export function readWorkBuddyModel(configDir, id, { readFile = readFileSync } = {}) {
  const missing = { ok: false, code: 'model-gone', error: 'That WorkBuddy model does not exist any more.' };
  let parsed;
  try { parsed = JSON.parse(String(readFile(pathOf(configDir).join(configDir, 'models.json'), 'utf8'))); } catch { return missing; }
  const entry = modelEntries(parsed)?.find((item) => text(item.id) === text(id));
  if (!entry) return missing;
  const model = text(entry.model) || text(entry.modelId) || text(entry.id);
  const baseURL = text(entry.url) || text(entry.baseURL);
  const key = text(entry.apiKey);
  if (!key) return { ok: false, code: 'key-missing', error: 'That WorkBuddy model has no stored key.' };
  return { ok: true, entry: { name: text(entry.name) || model, baseURL, model, key } };
}

/**
 * WorkBuddy as this computer has it: the application, the CLI it carries, the Node for that CLI, and whether its own
 * provider file is there. `models.providers` is a count, never a name or a value.
 * @param {{ home?: string, platform?: string, exists?: (path: string) => boolean, readdir?: typeof readdirSync,
 *           readFile?: typeof readFileSync }} [options]
 */
export function findWorkBuddy({ home = homedir(), platform = process.platform, exists = existsSync,
  readdir = readdirSync, readFile = readFileSync } = {}) {
  const configDir = workbuddyConfigDir(home);
  let root = null;
  let app = null;
  for (const candidate of workbuddyRoots({ home, platform, readdir })) {
    const program = workbuddyAppAt(candidate, platform);
    if (exists(program)) { root = candidate; app = program; break; }
  }
  const cli = root ? workbuddyCliAt(root) : null;
  const cliFound = cli && exists(cli) ? cli : null;
  const node = newestBundledNode(configDir, { exists, readdir });
  const modelsFile = pathOf(configDir).join(configDir, 'models.json');
  const present = exists(modelsFile);
  let models = { providers: null, entries: [] };
  if (present) {
    try { models = readModels(String(readFile(modelsFile, 'utf8'))); } catch { /* unreadable: only presence */ }
  }
  return {
    id: 'workbuddy',
    label: 'WorkBuddy',
    installed: Boolean(root),
    app,
    cli: cliFound,
    node,
    configDir,
    models: { present, ...models },
    /* its CLI needs the app's own gateway secret, so OpenFilm never starts it on its own */
    bundled: true,
  };
}

/**
 * Qoder as this computer has it: its command (only detection — its ACP support is unverified) and its config folder.
 * @param {{ home?: string, platform?: string, pathDirs?: string[], exists?: (path: string) => boolean,
 *           win?: boolean }} [options]
 */
export function findQoder({ home = homedir(), platform = process.platform, pathDirs = [], win = platform === 'win32',
  exists = existsSync } = {}) {
  const path = pathOf(home);
  const configDir = path.join(home, '.qoder');
  const dirs = [...pathDirs, ...(win ? [path.join(home, 'AppData', 'Local', 'Programs', 'Qoder', 'bin')] : [path.join(home, '.local', 'bin'), '/usr/local/bin'])];
  const suffixes = win ? ['.exe', '.cmd', '.bat', ''] : [''];
  let cli = null;
  search: for (const name of QODER_NAMES) {
    for (const dir of dirs) {
      for (const suffix of suffixes) {
        const file = path.join(dir, `${name}${suffix}`);
        if (exists(file)) { cli = file; break search; }
      }
    }
  }
  return {
    id: 'qoder',
    label: 'Qoder',
    installed: Boolean(cli),
    cli,
    configDir,
    configured: exists(configDir),
    install: QODER_INSTALL,
    /* ACP is named in its registry entry (`qodercli --acp`); not proven on this machine */
    acp: { command: 'qodercli', args: ['--acp'], verified: false },
  };
}
