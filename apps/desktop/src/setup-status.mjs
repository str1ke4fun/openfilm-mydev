/**
 * Readiness for the agents a person may connect: each harness's connection as the staged state from
 * `harness-providers.zh-CN.md` §5 (`stage`, `cause`, `evidencePath`, `nextActions`), the panel that keeps the rows
 * independent, and the small file that remembers dismissals and the default agent across restarts.
 *
 * The same judgement as `setup/preflight.ps1` is mirrored in `preflightExit`, so the app and an IT script agree on
 * what "ready" and the exit codes mean. Reads no Electron module, and no key: only its source and, at most, last four.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { aggregateState, redact } from './harness-profile.mjs';

/** The readiness file under the app's data folder (`%APPDATA%/OpenFilm/readiness.json` on Windows). */
export function readinessFile(dataDir) {
  return join(dataDir, 'readiness.json');
}

const stamp = (value) => (typeof value === 'string' && Number.isFinite(Date.parse(value)) ? value : null);

const normalizeReadiness = (raw) => ({
  version: 1,
  dismissed: [...new Set((Array.isArray(raw?.dismissed) ? raw.dismissed : []).filter((id) => typeof id === 'string' && id))],
  defaultAgent: typeof raw?.defaultAgent === 'string' && raw.defaultAgent ? raw.defaultAgent : null,
  /* the wizard's own memory: finished once, or closed within the last week (setup-flow.mjs shouldAutoOpen) */
  onboardedAt: stamp(raw?.onboardedAt),
  wizardDismissedAt: stamp(raw?.wizardDismissedAt),
});

export function readReadiness(dataDir, { readFile = readFileSync } = {}) {
  try {
    return normalizeReadiness(JSON.parse(readFile(readinessFile(dataDir), 'utf8')));
  } catch {
    return normalizeReadiness({});
  }
}

export function writeReadiness(dataDir, next, { writeFile = writeFileSync, rename = renameSync, mkdir = mkdirSync } = {}) {
  const normalized = normalizeReadiness(next);
  mkdir(dataDir, { recursive: true });
  const file = readinessFile(dataDir);
  const tmp = `${file}.tmp`;
  writeFile(tmp, `${JSON.stringify(normalized, null, 2)}\n`, { mode: 0o600 });
  rename(tmp, file);
  return normalized;
}

/** The readiness file as a small store: read, write whole, dismiss one harness, choose the default agent. */
export function createReadiness({ dataDir, readFile = readFileSync, writeFile = writeFileSync, rename = renameSync, mkdir = mkdirSync }) {
  const read = () => readReadiness(dataDir, { readFile });
  const write = (next) => writeReadiness(dataDir, next, { writeFile, rename, mkdir });
  return {
    read,
    write,
    dismiss(id) {
      const state = read();
      if (typeof id !== 'string' || !id) return state;
      return write({ ...state, dismissed: [...state.dismissed, id] });
    },
    setDefaultAgent(id) {
      const state = read();
      return write({ ...state, defaultAgent: typeof id === 'string' && id ? id : null });
    },
    /** The wizard was finished: it does not open by itself again. */
    complete(now = new Date()) {
      return write({ ...read(), onboardedAt: new Date(now).toISOString() });
    },
    /** The wizard was closed unfinished: it may open again after `DISMISS_DAYS`. */
    dismissWizard(now = new Date()) {
      return write({ ...read(), wizardDismissedAt: new Date(now).toISOString() });
    },
  };
}

const STAGE = {
  absent: 'detect', found: 'detect', 'cli-broken': 'cli', 'needs-login': 'login', 'profile-missing': 'profile',
  'provider-missing': 'provider', 'key-missing': 'key', 'model-invalid': 'model', testing: 'test', ready: 'ready', failed: 'test',
};

const NEXT = {
  absent: ['Install the harness', 'Choose the program by hand', 'Use another agent'],
  found: ['Check the connection again'],
  'cli-broken': ['Reinstall or repair the harness', 'Choose the program by hand', 'Open diagnostics'],
  'needs-login': ['Sign in to the harness', 'Switch account'],
  'profile-missing': ['Open the profile folder', 'Initialize the harness once', 'Check again'],
  'provider-missing': ['Apply the built-in provider', 'Add a provider', 'Open the configuration folder'],
  'key-missing': ['Enter a key', "Use the harness's own sign-in", 'Choose another provider'],
  'model-invalid': ['Choose an available model', 'Fix the default model'],
  testing: ['Wait for the test', 'Cancel'],
  ready: ['Start chatting', 'Set as default'],
  failed: ['Retry', 'Copy diagnostics', 'Choose another provider'],
};

/** The same actions as words the chat can say (`apps/desktop/chat/src/i18n`), one for one with NEXT. */
const NEXT_KEYS = {
  absent: ['readiness.agent.install', 'readiness.agent.chooseProgram', 'readiness.agent.useAnother'],
  found: ['readiness.agent.checkAgain'],
  'cli-broken': ['readiness.agent.repair', 'readiness.agent.chooseProgram', 'readiness.agent.openDiagnostics'],
  'needs-login': ['readiness.agent.login', 'readiness.agent.switchAccount'],
  'profile-missing': ['readiness.agent.openFolder', 'readiness.agent.initialize', 'readiness.agent.checkAgain'],
  'provider-missing': ['readiness.provider.applyBuiltin', 'readiness.provider.add', 'readiness.provider.openFolder'],
  'key-missing': ['readiness.provider.enterKey', 'readiness.provider.signIn', 'readiness.provider.chooseAnother'],
  'model-invalid': ['readiness.provider.chooseModel', 'readiness.provider.fixDefault'],
  testing: ['readiness.provider.testing', 'readiness.provider.cancel'],
  ready: ['readiness.agent.startChatting', 'readiness.agent.setDefault'],
  failed: ['readiness.provider.retry', 'readiness.provider.copyDiagnostics', 'readiness.provider.chooseAnother'],
};

function firstMissingKey(input) {
  const sources = input.keySources ?? {};
  const missing = Object.entries(sources).find(([, source]) => source === 'missing');
  return missing?.[0] ?? null;
}

/**
 * One harness's connection as the page shows it: the state, the stage the person is at, why, where to look, and what
 * can be done next. Every state has at least one next action.
 * @param {any} input
 */
export function harnessState(input = {}) {
  const state = aggregateState(input);
  const evidencePath = input.evidencePath ?? input.profile?.path ?? input.cli?.path ?? input.program ?? null;
  let cause;
  switch (state) {
    case 'absent': cause = 'The harness program was not found on this computer.'; break;
    case 'found': cause = 'The harness was found; it has not been checked yet.'; break;
    case 'cli-broken': cause = input.error ? `The harness did not run: ${redact(input.error)}` : 'The harness program could not run.'; break;
    case 'needs-login': cause = 'The harness is installed but not signed in.'; break;
    case 'profile-missing': cause = 'The harness has no configuration profile yet.'; break;
    case 'provider-missing': cause = 'The harness is ready but has no model provider.'; break;
    case 'key-missing': {
      const provider = firstMissingKey(input);
      const wanted = provider ? input.providers?.find?.((p) => p.id === provider)?.apiKeyEnv : null;
      cause = wanted ? `No key is available for ${provider} (${wanted}).` : 'The model provider has no key.';
      break;
    }
    case 'model-invalid': cause = 'The default model is not one of the available models.'; break;
    case 'testing': cause = 'The connection is being tested.'; break;
    case 'failed': cause = input.error ? `The connection test failed: ${redact(input.error)}` : 'The connection test failed.'; break;
    case 'ready': cause = 'The harness and its provider can start a conversation.'; break;
    default: cause = 'The harness is not ready.'; break;
  }
  return {
    state, stage: STAGE[state] ?? 'detect', cause, evidencePath,
    nextActions: [...(NEXT[state] ?? NEXT.failed)],
    nextKeys: [...(NEXT_KEYS[state] ?? NEXT_KEYS.failed)],
  };
}

/**
 * The panel: one row per harness, each independent, the person's dismissals, and their default agent.
 * @param {Array<{ id: string, label?: string } & any>} detections
 * @param {{ defaultAgent?: string | null, dismissed?: string[] }} [options]
 */
export function aggregate(detections, { defaultAgent = null, dismissed = [] } = {}) {
  const list = Array.isArray(detections) ? detections : Object.entries(detections ?? {}).map(([id, value]) => ({ id, ...value }));
  const gone = new Set(dismissed ?? []);
  const rows = list.map((detection) => {
    const { id, label, ...input } = detection;
    return { id, label: label ?? id, ...harnessState(input), dismissed: gone.has(id) };
  });
  return { rows, defaultAgent: defaultAgent ?? null, dismissed: [...gone], ready: rows.some((row) => row.state === 'ready' && !row.dismissed) };
}

/**
 * The exit code `setup/preflight.ps1` gives for the same facts: 0 when the required checks pass, 2 no harness, 3 a
 * harness that cannot run, 4 an incomplete profile, 5 no OpenFilm, 6 an unsupported system.
 */
export function preflightExit({ supported = true, harness = {}, openfilm = {}, requireHarness = false, requireOpenFilm = false } = {}) {
  if (!supported) return 6;
  if (requireHarness) {
    if (!harness.found) return 2;
    if (harness.cliOk === false) return 3;
    if (harness.profileOk === false) return 4;
  }
  if (requireOpenFilm && !openfilm.installed) return 5;
  return 0;
}
