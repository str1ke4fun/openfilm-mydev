/**
 * The desktop shell's bridge. In the OpenFilm app (Electron) the window's page puts it on
 * `window.openfilmDesktop`; in a plain browser there is no such object.
 *
 * It holds only what a web page cannot do by itself, such as a system folder picker or showing a path
 * in Finder.
 *
 * The shape matches apps/desktop/shell/bridge.ts; change one, change the other.
 */
import type { Balance } from './balance';
import type { HostAgentCatalog } from 'openfilm/studio-ui/lib/host.ts';
import type { PlanView, PlanFile, PlanProblem, PlanDecision } from 'openfilm/plan';

/* A project's plan (.film/plan.json): one shape for the shell and the page, declared beside the module that reads it. */
export type { PlanView, PlanFile, PlanProblem, PlanDecision };

/** A plan write's answer: the view as written, or the code the shell refused it with (SPEC-023 §6.4). */
export type PlanResult = { ok: true; view: PlanView } | { ok: false; code: string; error: string };

/** The coding agents the shell can connect to its MCP endpoint. */
export type DesktopAgentId = 'claude' | 'codex' | 'cursor' | 'copilot' | 'opencode' | 'codebuddy' | 'devin';

/** The chat's agents: the person's own (Codex, Claude Code, Qwen Code, …), and the app's own on their own key. */
export type LocalAgentId = 'openfilm' | 'claude' | 'codex' | 'copilot' | 'cursor' | 'opencode' | 'codebuddy' | 'qwen' | 'kimi' | 'minimax' | 'deepseek' | 'antigravity' | 'byok';

/** One agent as the app's roster has it (apps/desktop/src/agent-roster.mjs; Studio's lib/host.ts HostAgent). */
export interface RosterAgent {
  id: LocalAgentId;
  name: string;
  shown: boolean;
  status: 'ready' | 'off' | 'sign-in' | 'waiting' | 'missing' | 'key' | 'checking';
  install?: string | null;
  setupRequired?: string | null;
  configurationRevision?: number;
  /** The detected native executable; bundled app updates may change it without a settings change. */
  path?: string | null;
  catalog?: HostAgentCatalog;
  openfilm?: { order: string[]; hidden: string[]; defaultOrder: string[]; model?: string; models: Array<{ id: string; name: string; shown: boolean; available: boolean; levels?: string[]; effort?: string }> };
  error?: string;
  /** Whose sign-in it uses, when the agent tells (no key or token). */
  account?: { method: string; email?: string; org?: string; plan?: string };
  /**
   * The own key's models, each set up on its own (its name, its service, the model asked for there), with the reasoning
   * efforts it offers and the one it starts on (apps/desktop src/pi-config.mjs EFFORTS); the first one to begin with.
   */
  byok?: { models: Array<{ id: string; name: string; format: 'responses' | 'chat' | 'anthropic'; baseUrl: string; model: string; levels: string[]; effort: string; last4: string }> };
}

/** One harness's readiness row (apps/desktop/src/setup-status.mjs `harnessState`): the staged state, why, and what
 *  can be done next, its actions as the chat's words (`nextKeys`) and as plain English (`nextActions`). */
export interface SetupRow {
  id: string;
  label: string;
  state: string;
  stage: string;
  cause: string;
  evidencePath: string | null;
  nextActions: string[];
  nextKeys: string[];
  dismissed: boolean;
}

/** What `setup.read()` answers: every harness's row, the person's dismissals, and their default agent. */
export interface SetupPanel {
  rows: SetupRow[];
  defaultAgent: string | null;
  dismissed: string[];
  ready: boolean;
  checkedAt?: string;
}

/** One provider of a harness (apps/desktop/src/harness-profile.mjs `publicProfile`): never the key, only its source. */
export interface HarnessProvider {
  id: string;
  displayName?: string;
  api?: string;
  baseURL?: string;
  apiKeyEnv?: string;
  models?: Array<{ id: string; name?: string; contextWindow?: number; maxTokens?: number }>;
  origin?: string;
  keyStatus?: 'openfilm' | 'dsh' | 'env' | 'missing' | string;
  last4?: string;
}

export interface HarnessProfile {
  harness?: string;
  profile?: string;
  path?: string | null;
  profileHash?: string | null;
  hash?: string | null;
  providers?: HarnessProvider[];
  defaultModel?: { provider: string; model: string } | null;
  acpModel?: { provider: string; model: string } | null;
  keyStatus?: Record<string, string>;
}

/** A provider profile in the model platform: the page sees its key source and last four, never the key. */
export interface ModelProfileView {
  id: string;
  harness: 'claude' | 'codex' | 'deepseek';
  name: string;
  api: string;
  baseURL: string;
  models: string[];
  defaultModel: string | null;
  providerId?: string | null;
  source: string;
  notes?: string;
  websiteUrl?: string;
  keyStatus: 'openfilm' | 'config' | 'env' | 'dsh' | 'missing' | string;
  last4: string | null;
  isCurrent: boolean;
  /* DSH: the providers of this DSH profile, and the default model object */
  providers?: Array<{ id: string; name: string; api: string; baseURL: string; apiKeyEnv?: string; models: string[]; keyStatus: string; last4: string | null; defaultModel?: unknown }>;
  path?: string;
  acpModel?: unknown;
}

export interface ModelHarnessView {
  id: 'claude' | 'codex' | 'deepseek';
  label: string;
  activeId: string | null;
  profiles: ModelProfileView[];
}

export interface ModelList {
  version: number;
  harnesses: ModelHarnessView[];
  imported?: { ccSwitch: boolean };
}

export interface LocalAgentState {  setupRequired?: 'code-tab' | null;
  id: LocalAgentId;
  label: string;
  /** The executable it uses: the one the person chose, one found on the PATH or in installers' folders, or the copy inside the maker's app. null = not installed. */
  cli: { path: string; source: 'chosen' | 'path' | 'app' } | null;
  /** Its own reported sign-in state; null when it cannot be asked. */
  signedIn: boolean | null;
  /** The official install page. When it is missing the UI points there; the app does not install it for the user. */
  install: string;
}

export interface LocalAgentSessionInfo {
  /** the agent's own id of the conversation: what `start` takes back as `resume` */
  sessionId: string;
  /** taken up where it stopped (the agent's own record, or the session still open), not a new one */
  resumed?: boolean;
  /** a message sent while it works can join the running turn (`steer`) */
  steering?: boolean;
  agentInfo: { name: string; title?: string; version?: string } | null;
  authMethods: Array<{ id: string; name: string; description?: string }>;
  /** Whether our MCP tools were handed over (not when the agent does not take HTTP). */
  mcp: boolean;
  models: { availableModels: Array<{ modelId: string; name: string; description?: string }>; currentModelId: string } | null;
  modes: { availableModes: Array<{ id: string; name: string; description?: string }>; currentModeId: string } | null;
  configOptions: Array<{ id: string; name: string; description?: string; category?: string; type?: string; currentValue?: unknown; options?: Array<{ value: unknown; name: string; description?: string; disabled?: boolean }> }> | null;
}

/** session/update as is (ACP's SessionUpdate); the UI picks what to draw by `sessionUpdate`. */
export type LocalAgentEvent =
  | { key: string; kind: 'update'; update: { sessionUpdate: string } & Record<string, unknown> }
  | { key: string; kind: 'permission'; requestId: string; params: { toolCall?: { title?: string }; options: Array<{ optionId: string; name: string; kind: string }> } }
  | { key: string; kind: 'question'; requestId: string; message: string; toolCallId: string | null; questions: LocalAgentQuestion[] }
  | { key: string; kind: 'exit'; code: number | null; stderr: string }
  /* the turn settled — also said on the channel, for a page that was reloaded while it ran */
  | { key: string; kind: 'done'; turnId: string; ok: boolean; stopReason?: string; error?: string; balance?: Balance };

/** A picture given to the agent with a message: base64 bytes and their type (an ACP image block). */
export interface PromptImage { data: string; mimeType: string }

/**
 * The short auto-edit project context delivered with a message (SPEC-031 §5.2). The required fields come from the
 * Studio context route; the optional routing fields let the shell assemble blocks and commit the cursor idempotently.
 */
export interface PromptContext {
  summary: string;
  snapshotId: string | null;
  attachmentRefs: string[];
  omitted: number;
  requestId?: string;
  deliveryId?: string;
  /** stable key for the cursor store: project, task, conversation and actual harness session id */
  cursorKey?: string;
  key?: string;
  turnSeq?: number;
  incremental?: boolean;
  budget?: number;
  cursor?: string | null;
  resetReason?: string | null;
  taskId?: string | null;
  turnId?: string | null;
}

/** The shell's idempotent acknowledgement for a delivered context. */
export interface ContextDeliveryAck {
  deliveryId: string;
  requestId?: string | null;
  snapshotId?: string | null;
  turnSeq?: number;
  taskId?: string | null;
  resetReason?: string | null;
  committed: boolean;
  duplicate: boolean;
  cursorUpdated: boolean;
  staleCursor: boolean;
  reason?: string;
}

/** What the page hands the shell with a prompt, so a reloaded page can put the running turn back. */
export interface LocalAgentTurnMeta {
  turnId: string;
  projectId: string;
  projectTitle: string;
  sessionId: string;
  agent: LocalAgentId;
  /** the user's words (without the attachment note) */
  prompt: string;
  turnNo: number;
  startedAt: number;
  /** the chat row as it was sent (a Turn) */
  turn: unknown;
}

/** A turn the shell still holds: running, or finished and not yet taken by a page. */
export interface LocalAgentRunningTurn {
  key: string;
  agent: LocalAgentId;
  cwd: string;
  meta: LocalAgentTurnMeta;
  done: { ok: true; stopReason: string } | { ok: false; error: string; balance?: Balance } | null;
  events: Array<Record<string, unknown> & { kind: string }>;
}

/** A question a local agent asks the user (read by the shell from the ACP form, see formQuestions in apps/desktop/src/agents.mjs). */
export interface LocalAgentQuestion {
  id: string;
  question: string;
  header: string | null;
  options: Array<{ label: string; description?: string }>;
  /** The free-text field; null = options only (except for text-only questions). */
  customId: string | null;
  multi: boolean;
}

/** An answer: the option picked, or the text written. */
export type LocalAgentAnswer = { label: string } | { text: string };

export interface DesktopBridge {
  /** The shell's version, to spot an old shell when debugging. */
  version: string;
  /** IPC contract version; separate from the installed application's version. */
  bridgeVersion?: string;
  /** darwin / win32 / linux. */
  platform: string;
  /** Opens the system folder picker. null if the user cancels. */
  chooseFolder(opts?: { title?: string; defaultPath?: string }): Promise<string | null>;
  /** Shows this path in the system file manager. */
  revealPath(path: string): Promise<void>;
  /**
   * The system "Save As" dialog (where a local export goes). null if the user cancels.
   * `defaultPath` defaults to the `exportsRoot()` folder.
   */
  saveDialog?(opts: {
    title?: string;
    defaultPath?: string;
    filters?: { name: string; extensions: string[] }[];
  }): Promise<string | null>;
  /** Where exports go by default: `~/Movies/OpenFilm/Exports` (created by the shell). null when unavailable. */
  exportsRoot?(): Promise<string | null>;
  /** Opens a file or folder with its default app. An empty string on success, else the reason. */
  openPath?(path: string): Promise<string>;
  /**
   * The folder made for a new project in the library (already created, ready to use).
   *
   * The shell makes it rather than asking: when the person presses New they do not yet know what the
   * film will become, and should not be asked where to put it. The library root is fixed under the
   * system Movies folder.
   */
  newProjectDir?(title: string): Promise<{ ok: true; dir: string } | { ok: false; error: string }>;
  /** Where local projects are stored, shown in Settings. null on an old shell or when unavailable. */
  libraryRoot?(): Promise<string | null>;
  /** The menu's File → Open Folder… was clicked. Returns an unsubscribe function. */
  onOpenLocalFolder?(cb: () => void): () => void;
  onMenuAction?(cb: (action: 'settings') => void): () => void;
  /**
   * The absolute path on disk of a browser File (dragged in, or chosen with `<input type=file>`).
   * A pasted file has no path and gives an empty string; then its bytes can only be uploaded.
   */
  pathForFile(file: File): string;
  /**
   * Connects a local coding agent (see DesktopAgentId) to the app's MCP endpoint: the shell edits the
   * agent's own config file. On success, a sentence saying what to do next; on failure, the reason.
   */
  connectAgent?(agent: DesktopAgentId): Promise<
    | { ok: true; how: string; next: string }
    /* `code` is 'not-installed' / 'not-ready': the UI words those in its own language; otherwise it shows `error` as is. */
    | { ok: false; error: string; code?: string; install?: string }
  >;
  /**
   * Disconnects: removes our entry from its config.
   *
   * There is no "reconnect": the only case it would fix is a changed address, which disconnecting and
   * connecting again handles, without one more button to explain. So there are two states: connected or not.
   */
  disconnectAgent?(agent: DesktopAgentId): Promise<{ ok: true } | { ok: false; error: string }>;
  /**
   * `localAgents`: the user's own Claude Code / Codex in the chat panel (ACP, see
   * apps/desktop/src/local-agents-ipc.mjs). The thinking runs on the user's own subscription; the doing
   * is our MCP tools. Events come from `onEvent`.
   */
  /** The roster: the agents there are, connected or not, shown in the chat's menu or not. */
  agents?: {
    list(): Promise<RosterAgent[]>;
    connect(id: LocalAgentId): Promise<{ ok: boolean; error?: string }>;
    /** Switches an agent on in the chat's menu, or off (the same switch as Settings → Agents). Older shells lack it. */
    setShown?(id: LocalAgentId, shown: boolean): Promise<unknown>;
    onChange(listener: (agents: RosterAgent[]) => void): () => void;
    refreshModels?(id: LocalAgentId, options?: { model?: string; fresh?: boolean }): Promise<{ ok: boolean }>;
    /** The diagnostic report (the computer, the last week's problems, the agents) on the clipboard. Older shells lack it. */
    copyReport?(): Promise<{ ok: boolean }>;
  };
  /** Studio's Settings, on Agents (or Providers). */
  openSettings?(section?: 'agents' | 'providers'): void;
  /** A harness's providers (apps/desktop/src/harness-ipc.mjs): read, write the OpenFilm overlay, probe, set a key.
   *  No key value ever comes back: `keyStatus` and `last4` only. */
  harness?: {
    read(opts?: { harness?: string; profile?: string }): Promise<{ ok: boolean; profile?: HarnessProfile; overlayPath?: string | null; catalog?: unknown; code?: string; error?: string }>;
    save(opts?: Record<string, unknown>): Promise<{ ok: boolean; overlayPath?: string; warnings?: unknown[]; code?: string; error?: string }>;
    probe(opts: { providerId: string }): Promise<{ ok: boolean; latencyMs?: number; models?: string[]; error?: string; code?: string }>;
    setKey(opts: { providerId: string; key: string }): Promise<{ ok: boolean; last4?: string | null; error?: string }>;
    /** The first-run wizard's write: a provider merged into the OpenFilm overlay, never DSH's own file. */
    addProvider?(opts: { provider: Record<string, unknown>; apiKey: string; defaultModel?: Record<string, unknown> | null; sourceHash?: string | null }): Promise<{ ok: boolean; providerId?: string; probe?: { ok: boolean; latencyMs?: number; models?: string[]; error?: string } | null; code?: string; error?: string }>;
    /** Takes a provider (and its sealed key) out of the overlay again; the last one removes the overlay, with a backup. */
    removeProvider?(opts: { providerId: string; sourceHash?: string | null }): Promise<{ ok: boolean; providerId?: string; overlayPath?: string | null; code?: string; error?: string }>;
    /** Copies the saved overlay into DSH's own `desktop` profile, with a backup first. Explicit only. */
    sync?(opts?: { from?: 'acp'; to?: 'desktop' }): Promise<{ ok: boolean; path?: string; backup?: string | null; code?: string; error?: string }>;
    /** Keeps a manual copy of the current overlay before the person tries something. */
    backup?(): Promise<{ ok: boolean; path?: string; code?: string; error?: string }>;
  };
  /** Readiness (apps/desktop/src/setup-ipc.mjs): each harness's state, dismissals, the default agent. */
  setup?: {
    read(): Promise<SetupPanel>;
    check(): Promise<SetupPanel>;
    dismiss(id: string): Promise<unknown>;
    setDefaultAgent(id: string | null): Promise<unknown>;
    scan(deep?: boolean): Promise<{ ok: boolean; report?: unknown; code?: string; error?: string }>;
    start(id: string): Promise<{ ok: boolean; started?: boolean; code?: string; error?: string }>;
    /** The models the service at the draft's address serves, asked only when the person presses the button. */
    listModels?(input: { baseURL?: string; api?: string; key?: string }): Promise<{
      ok: boolean; models?: Array<{ id: string; name?: string }>; code?: string; error?: string; url?: string; status?: number;
    }>;
    configure(draft: Record<string, unknown>): Promise<{
      ok: boolean; code?: string; error?: string; destination?: string; harnessId?: string; providerId?: string;
      model?: string; modelId?: string; profileId?: string; file?: string; overlayPath?: string; backup?: string | null;
      warnings?: string[]; probe?: { ok: boolean; latencyMs?: number; models?: string[]; error?: string };
    }>;
    complete(): Promise<{ ok: boolean; onboardedAt?: string | null }>;
    dismissWizard(): Promise<{ ok: boolean; wizardDismissedAt?: string | null }>;
    open(): Promise<{ ok: boolean; open: boolean; preselect: string | null; onboardedAt?: string | null }>;
  };
  /** The model platform (apps/desktop/src/model-platform-ipc.mjs): Claude Code, Codex and DSH. */
  models?: {
    list(): Promise<ModelList>;
    switch(harness: string, id: string): Promise<{ ok: boolean; list?: ModelList; code?: string; error?: string; backup?: string | null }>;
    useDsh(profileId: string, providerId: string, model: string): Promise<{ ok: boolean; list?: ModelList; code?: string; error?: string }>;
    save(profile: Record<string, unknown>): Promise<{ ok: boolean; list?: ModelList; profile?: ModelProfileView; code?: string; error?: string }>;
    remove(harness: string, id: string): Promise<{ ok: boolean; list?: ModelList; code?: string; error?: string }>;
    setKey(harness: string, id: string, key: string): Promise<{ ok: boolean; list?: ModelList; code?: string; error?: string }>;
    probe(harness: string, id: string): Promise<{ ok: boolean; status?: number; latencyMs?: number; code?: string; error?: string }>;
    import(source: 'cc-switch' | 'current', harness?: string): Promise<{ ok: boolean; count?: number; profile?: ModelProfileView; code?: string; error?: string }>;
    /** Copies every DSH profile's providers into the ACP overlay the chat starts with. */
    importDsh(): Promise<{ ok: boolean; count?: number; added?: number; list?: ModelList; code?: string; error?: string }>;
  };
  /** Studio's language, whenever it changes (its <html lang>). */
  onLanguage?(listener: (language: string) => void): () => void;
  localAgents?: {
    list(): Promise<LocalAgentState[]>;
    /** Close OpenFilm's open sessions with it (its own login is left alone). Older shells lack it. */
    disconnect?(agent: LocalAgentId): Promise<{ ok: boolean }>;
    /** Opens Terminal to run its own sign-in command, which opens Anthropic's / OpenAI's sign-in page. */
    signIn(agent: LocalAgentId): Promise<{ ok: true } | { ok: false; error: string }>;
    /** Opens a session and closes it at once, only for its options. Sends no message, so costs nothing. */
    probe(agent: LocalAgentId, model?: string): Promise<{ ok: true; info: LocalAgentSessionInfo } | { ok: false; error: string; code?: string }>;
    /**
     * `resume`: the agent's own id of a conversation it had (an earlier start's info.sessionId), to go on with.
     * `meta`: the turn it starts for, whose log says why when it does not start.
     */
    start(agent: LocalAgentId, cwd: string, resume?: string | null, meta?: LocalAgentTurnMeta): Promise<
      | { ok: true; key: string; info: LocalAgentSessionInfo }
      | { ok: false; error: string; code?: string; install?: string }
    >;
    /** `images`: pictures sent after the text, to an agent that takes them (the shell asks the session) */
    /** `context`: auto-edit project context assembled after capability filtering, then committed by deliveryId */
    /** `balance`: the service the app's own agent runs on had no balance left for it */
    /** `model`: the model that answered, for an agent whose session names none (GitHub Copilot's, from its record) */
    prompt(key: string, text: string, meta?: LocalAgentTurnMeta, images?: PromptImage[], context?: PromptContext): Promise<{ ok: true; stopReason: string; model?: string; contextDelivery?: ContextDeliveryAck } | { ok: false; error: string; balance?: Balance; contextDelivery?: ContextDeliveryAck }>;
    /** Turns still held by the shell (a reload mid-turn). Older shells lack it. */
    running?(): Promise<LocalAgentRunningTurn[]>;
    /** The page has put this finished turn back: the shell forgets it. */
    ack?(key: string, turnId: string): Promise<{ ok: true }>;
    /** A message sent while a turn runs, into that turn; ok: false when it did not join it. Older shells lack it. */
    steer?(key: string, text: string, images?: PromptImage[], context?: PromptContext): Promise<{ ok: boolean; outcome: string; contextDelivery?: ContextDeliveryAck }>;
    /** What the agent does with nobody having written is the turn `turnId` (null: no longer), in its log. */
    adopt?(key: string, turnId: string | null, meta?: LocalAgentTurnMeta): Promise<{ ok: boolean }>;
    cancel(key: string): Promise<{ ok: true }>;
    setOption(key: string, configId: string, value: unknown): Promise<{ ok: boolean; error?: string; result?: { configOptions?: LocalAgentSessionInfo['configOptions'] } }>;
    answerPermission(key: string, requestId: string, optionId: string | null): Promise<{ ok: boolean }>;
    /** Answers its question; null = skip. Older shells lack it (and never ask). */
    answerQuestion?(key: string, requestId: string, answers: Record<string, LocalAgentAnswer> | null): Promise<{ ok: boolean }>;
    close(key: string): Promise<{ ok: true }>;
    onEvent(cb: (event: LocalAgentEvent) => void): () => void;
  };
  /**
   * A project's plan (`.film/plan.json`, SPEC-023): the card beside the chat, answered and decided on the host's side.
   * `answer` and `decide` say which revision they read: a plan changed since refuses as `plan-changed`.
   * Older shells, and the app started with OPENFILM_PLAN_CARD=0, lack it.
   */
  plan?: {
    watch(project: string): Promise<{ ok: boolean; view: PlanView }>;
    unwatch(project: string): Promise<{ ok: boolean }>;
    read(project: string): Promise<{ ok: boolean; view: PlanView }>;
    answer(project: string, questionId: string, answer: string | string[], expectedRevision: number): Promise<PlanResult>;
    decide(project: string, action: 'approve' | 'revise' | 'reject', note: string | null, expectedRevision: number): Promise<PlanResult>;
    /** a changed plan, sent to the pages watching the project */
    onEvent(listener: (event: { project: string; view: PlanView }) => void): () => void;
  };
  /** System notifications, the Dock badge, and coming back from a notification. */
  tasks?: {
    notify(payload: { title: string; body?: string; href?: string }): Promise<{ ok: boolean }>;
    setBadge(count: number): void;
    onNavigate(cb: (href: string) => void): () => void;
  };
  /** OpenFilm Studio only: the page runs in a plain browser */
  studio?: boolean;
  /**
   * The agents' status: the MCP endpoint's half (who is connected, who is remembered) plus each agent's
   * config file (who was connected). When the endpoint is not running the first half is empty;
   * `configured` still holds, since it reads files on disk.
   */
  agentStatus?(): Promise<DesktopAgentStatus | null>;
}

export interface DesktopAgentStatus {
  /** Executable/app detection; leftover configuration is not installation evidence. */
  installed?: Partial<Record<DesktopAgentId, boolean>>;
  url: string;
  /** Whether the MCP endpoint is open (off by default; Connect opens it). */
  enabled?: boolean;
  sessions: Array<{
    id: string;
    clientName: string;
    clientVersion: string;
    createdAt: number;
    lastSeenAt: number;
    /** How it got in: the shell's pairing secret / approved in a dialog / test pass-through. */
    paired?: 'secret' | 'dialog' | 'auto';
    projectId?: string;
  }>;
  trusted: Array<{ name: string; approvedAt: number; expiresAt: number; secret?: true }>;
  audit: string;
  /**
   * The openfilm address each agent's config holds now; null if never connected.
   *
   * Not the same as `sessions`: connected only means the config is written; the agent connects on its
   * next start. The UI tells three states from the two: never connected / connected (waiting for the
   * agent) / live. An address that differs from `url` means the port changed: that entry is broken and
   * must be connected again.
   */
  configured?: Partial<Record<DesktopAgentId, string | null>>;
}

declare global {
  interface Window {
    openfilmDesktop?: DesktopBridge;
  }
}

/**
 * For a file with no path in a local project (a pasted image): the size up to which its bytes go in one
 * request; larger ones are streamed in parts. Not an upload limit. Files with a path (dragged from
 * Finder) are copied by path.
 */
export const LOCAL_PUT_MAX_BYTES = 15 * 1024 * 1024;

/** Whether this runs in the desktop shell. Always false during SSR. */
export function isDesktop(): boolean {
  return typeof window !== 'undefined' && !!window.openfilmDesktop;
}

export function desktopBridge(): DesktopBridge | null {
  return typeof window !== 'undefined' ? window.openfilmDesktop ?? null : null;
}
