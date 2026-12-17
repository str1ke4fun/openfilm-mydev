export interface PlanProblem {
  level: 'error' | 'warning';
  code: string;
  path?: string;
  message: string;
}

export interface PlanBrief {
  goal: string;
  kind?: string;
  duration?: number;
  ratio?: string;
  audience?: string;
  delivery?: string;
}

/** A G10-exposed slot on a shot (SPEC-026 §5.1): only these six keys are allowed. */
export interface PlanSlot {
  at: number;
  duration: number;
  motion?: string;
  beats?: number[];
  flags?: string[];
  evidenceIds?: string[];
}

export interface PlanShot {
  id: string;
  role?: string | null;
  source?: string;
  range?: [number, number];
  why?: string;
  evidenceIds?: string[];
  confidence?: 'exact' | 'partial' | 'guess';
  slot?: PlanSlot;
  skip?: { why: string };
}

/** Where a reference draft came from and how it was scaled (SPEC-026 §5.1). */
export interface PlanReference {
  path: string;
  sha256: string;
  range?: [number, number];
  gate?: { version: number; corpus: string };
  scale?: { keep: 'pace' | 'count'; factor: number };
}

export interface PlanUnknown {
  what: string;
  why: string;
}

export interface PlanPreserve {
  clipId: string;
  sourceRange: [number, number];
  track?: string;
  reason?: string;
}

export interface PlanQuestionOption {
  label: string;
  description?: string;
}

export interface PlanQuestion {
  id: string;
  header?: string;
  question: string;
  options?: PlanQuestionOption[];
  default?: string;
  blocking?: boolean;
  multi?: boolean;
  detail?: string | null;
}

export interface PlanDecisionPolicy {
  mode: 'copilot' | 'autopilot';
  settingsHash: string;
}

export interface PlanDecision {
  id?: string;
  questionId: string | null;
  answer: string | string[];
  via: 'option' | 'text' | 'host' | 'skipped' | 'timeout' | 'agent';
  at: string;
  note?: string;
  decidedBy?: string;
  baseRevAtApproval?: string;
  policy?: PlanDecisionPolicy;
}

export interface PlanStep {
  id?: string;
  op: string;
  target: string;
  why?: string;
  destructive?: boolean;
}

export interface PlanFile {
  schema: 'openfilm.plan/0';
  revision: number;
  status: 'draft' | 'pending' | 'approved' | 'rejected' | 'expired';
  createdAt: string;
  updatedAt: string;
  goal?: string;
  brief?: PlanBrief;
  reference?: PlanReference;
  unknowns?: PlanUnknown[];
  shots?: PlanShot[];
  preserve?: PlanPreserve[];
  questions?: PlanQuestion[];
  decisions?: PlanDecision[];
  steps?: PlanStep[];
  baseRev?: string;
  [field: string]: unknown;
}

export type PlanStatus = 'absent' | 'invalid' | 'draft' | 'question_pending' | 'pending' | 'approved' | 'rejected' | 'expired';

export interface PlanFreshness {
  stale: boolean;
  reason?: string;
  changed: string[];
  baseRev: string | null;
}

export interface PlanBudget {
  maxUsd: number | null;
  maxMin: number | null;
  maxReviewRounds: number | null;
  maxDestructiveOps: number | null;
}

export interface PlanSpend {
  usd: number;
  min: number;
  reviewRounds: number;
  destructiveOps: number;
}

/** The `autonomy` projection `plan show --json` carries (SPEC-026 §5.5). Display only. */
export interface PlanAutonomyProjection {
  mode: 'copilot' | 'autopilot';
  policyRev: string | null;
  limits: PlanBudget;
  spent: PlanSpend;
  exhausted: string[];
}

export interface PlanView {
  project: string;
  plan: PlanFile | null;
  status: PlanStatus;
  revision: number | null;
  problems: PlanProblem[];
  freshness: PlanFreshness;
  updatedAt: string | null;
  planHash: string | null;
  preserve: PlanPreserve[];
  effective: PlanDecision | null;
  effectiveDecision: PlanDecision | null;
  autonomy: PlanAutonomyProjection;
}

export interface PlanValidation {
  errors: PlanProblem[];
  warnings: PlanProblem[];
}

export interface PlanCoverage {
  slots: { total: number; filled: number; skipped: number; empty: number };
  duration: { target: number; planned: number; delta: number };
}

export interface PlanCommandResult {
  code: number;
  lines: string[];
  stderr?: string[];
  json?: boolean;
}

/** A candidate range for one slot (SPEC-026 §5.2). */
export interface PlanCandidate {
  source: string;
  range: [number, number];
  score: number;
  parts: { durationFit: number; confirmedRange: number; motion: number; unused: number; semantic: null };
  evidenceIds: string[];
}

export interface PlanCandidateResult {
  ok: true;
  slot: string;
  need: { duration: number; motion: string | null };
  candidates: PlanCandidate[];
  excluded: { reference: number; used: number; tooShort: number };
}

export interface PlanAutonomyInput {
  mode?: string;
  stored?: string;
  setAt?: string | null;
  budget?: Partial<PlanBudget>;
  settingsHash?: string;
  [field: string]: unknown;
}

export interface PlanDecisionOptions {
  via?: 'host' | 'agent';
  decidedBy?: string;
  policy?: PlanDecisionPolicy;
  env?: Record<string, string | undefined>;
  tty?: boolean;
  stdinTTY?: boolean;
  stdoutTTY?: boolean;
  autonomy?: PlanAutonomyInput | null;
}

export interface PlanViewOptions {
  env?: Record<string, string | undefined>;
  autonomy?: PlanAutonomyInput | null;
}

export interface PlanWriteOptions {
  expectedRevision: number;
  env?: Record<string, string | undefined>;
  autonomy?: PlanAutonomyInput | null;
}

export declare const PLAN_SCHEMA: 'openfilm.plan/0';
export declare const PLAN_STATUSES: readonly string[];
export declare const CONFIDENCES: readonly string[];
export declare const VIAS: readonly string[];
export declare const PLAN_ACTIONS: readonly string[];
export declare const GATE_VERSION: 1;
export declare const GATE_CORPUS: 'res-019-wingman';
export declare const SLOT_KEYS: readonly string[];
export declare const REFERENCE_KEYS: readonly string[];
export declare const GATE_EXPOSE: readonly string[];
export declare const GATE_CANDIDATE: readonly string[];
export declare const GATE_VETO: readonly string[];
export declare const PLAN_HELP: string;
export declare class PlanError extends Error {
  code: string;
  constructor(code: string, message: string);
}
export declare function planPath(project: string): string;
export declare function validatePlan(plan: unknown, options: { project: string; autonomy?: PlanAutonomyInput | null; env?: Record<string, string | undefined> | null }): PlanValidation;
export declare function deriveStatus(plan: unknown, options?: { project?: string; freshness?: { stale?: boolean } | null; problems?: PlanProblem[] | null; autonomy?: PlanAutonomyInput | null; env?: Record<string, string | undefined> | null }): PlanStatus;
export declare function readPlan(project: string): { plan: PlanFile | null; error: { code: string; message: string } | null; bytes: Uint8Array | null };
export declare function filmRevision(project: string, plan: PlanFile | null): string | null;
export declare function planFreshness(project: string, plan: PlanFile): PlanFreshness;
export declare function readOpsEvents(project: string): any[];
export declare function deriveSpend(project: string, decided: PlanDecision | null, autonomy: PlanAutonomyInput | null): PlanSpend;
export declare function autonomyProjection(project: string, decided: PlanDecision | null, autonomy: PlanAutonomyInput | null): PlanAutonomyProjection;
export declare function planView(project: string, options?: PlanViewOptions): Promise<PlanView>;
export declare function writePlan(project: string, plan: PlanFile, options: PlanWriteOptions): Promise<PlanView>;
export declare function answerQuestion(project: string, options: { questionId: string; answer: string | string[]; expectedRevision: number } & PlanDecisionOptions): Promise<PlanView>;
export declare function decidePlan(project: string, options: { action: 'approve' | 'revise' | 'reject'; note?: string; expectedRevision: number } & PlanDecisionOptions): Promise<PlanView>;
export declare function formatPlan(view: PlanView): string[];
export declare function planCoverage(plan: PlanFile | null | unknown): PlanCoverage;
export declare function coverageOk(coverage: PlanCoverage): boolean;
export declare function sha256HexOf(value: unknown): string | null;
export declare function readEvidenceSets(project: string, sha256: unknown): Record<string, any>;
export declare function evidenceRecordsOf(project: string, sha256: unknown): any[];
export declare function normalizePlanAutonomy(autonomy: PlanAutonomyInput | null | undefined, env?: Record<string, string | undefined> | null): { mode: 'copilot' | 'autopilot'; stored: 'copilot' | 'autopilot'; settingsHash: string; budget: PlanBudget; setAt: string | null } | null;
export declare function effectiveDecision(plan: unknown, autonomy?: PlanAutonomyInput | null, options?: { env?: Record<string, string | undefined> | null }): PlanDecision | null;
export declare function planHash(target: string | PlanView): string | null;
export declare function revision(target: string | PlanView): number | null;
export declare function preserve(target: string | PlanView): PlanPreserve[];
export declare function locateProject(target: string, base: string): string;
export declare function planCommand(argv: string[], options?: { run?: string; cwd?: string; env?: Record<string, string | undefined> }): Promise<PlanCommandResult>;

/* plan-ref.mjs */
export declare const CANDIDATE_WEIGHTS: Readonly<{ durationFit: 0.4; confirmedRange: 0.3; motion: 0.2; unused: 0.1 }>;
export declare function motionLabel(raw: unknown): string | null;
export declare function parseShotsFrom(source: string | any, options?: { project: string; cwd?: string; duration?: number | null }): { shots: { index: number; sourceIndex: number; start: number; end: number; duration: number }[]; record?: any };
export declare function draftPlan(project: string, options?: {
  fromRef?: string | null; range?: string | [number, number] | null; goal: string; duration?: number | null;
  keep?: 'pace' | 'count' | null; noProbe?: boolean; shotsFrom?: string | any; cwd?: string;
  host?: any; makeHost?: (input: { project: string }) => Promise<any>; probe?: (cap: string, info: any) => Promise<any>;
  now?: string | number | Date | (() => string | number | Date); wallMs?: number;
}): Promise<PlanFile>;
export declare function candidatesForSlot(project: string, slotId: string, options?: { limit?: number; host?: any; makeHost?: (input: { project: string }) => Promise<any>; env?: Record<string, string | undefined> }): Promise<PlanCandidateResult>;

/* plan-cli.mjs */
export declare function planCli(argv?: string[], io?: {
  cwd?: string; out?: (line: string) => void; err?: (line: string) => void;
  env?: Record<string, string | undefined>; tty?: boolean; stdinTTY?: boolean; stdoutTTY?: boolean;
  host?: any; makeHost?: (input: { project: string }) => Promise<any>; probe?: (cap: string, info: any) => Promise<any>;
  now?: any;
}): Promise<number>;
export declare function runPlan(argv?: string[], io?: Record<string, any>): Promise<PlanCommandResult>;
export declare function planCommandLegacy(argv?: string[], options?: { run?: string; cwd?: string; env?: Record<string, string | undefined> }): Promise<PlanCommandResult>;
