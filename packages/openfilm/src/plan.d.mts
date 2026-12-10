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

export interface PlanShot {
  id: string;
  role?: string;
  source?: string;
  range?: [number, number];
  why?: string;
  evidenceIds?: string[];
  confidence?: 'exact' | 'partial' | 'guess';
}

export interface PlanPreserve {
  clipId: string;
  sourceRange?: [number, number];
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

export interface PlanDecision {
  id?: string;
  questionId: string | null;
  answer: string | string[];
  via: 'option' | 'text' | 'host' | 'skipped' | 'timeout';
  at: string;
  note?: string;
  decidedBy?: string;
  baseRevAtApproval?: string;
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
  brief: PlanBrief;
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

export interface PlanView {
  project: string;
  plan: PlanFile | null;
  status: PlanStatus;
  revision: number | null;
  problems: PlanProblem[];
  freshness: PlanFreshness;
  updatedAt: string | null;
  planHash: string | null;
}

export interface PlanValidation {
  errors: PlanProblem[];
  warnings: PlanProblem[];
}

export interface PlanCommandResult {
  code: number;
  lines: string[];
  stderr?: string[];
}

export declare const PLAN_SCHEMA: 'openfilm.plan/0';
export declare const PLAN_STATUSES: readonly string[];
export declare const CONFIDENCES: readonly string[];
export declare const VIAS: readonly string[];
export declare const PLAN_ACTIONS: readonly string[];
export declare const PLAN_HELP: string;
export declare class PlanError extends Error {
  code: string;
  constructor(code: string, message: string);
}
export declare function planPath(project: string): string;
export declare function validatePlan(plan: unknown, options: { project: string }): PlanValidation;
export declare function deriveStatus(plan: unknown, options?: { project?: string; freshness?: { stale?: boolean } | null; problems?: PlanProblem[] | null }): PlanStatus;
export declare function readPlan(project: string): { plan: PlanFile | null; error: { code: string; message: string } | null; bytes: Uint8Array | null };
export declare function filmRevision(project: string, plan: PlanFile | null): string | null;
export declare function planFreshness(project: string, plan: PlanFile): PlanFreshness;
export declare function planView(project: string): Promise<PlanView>;
export declare function writePlan(project: string, plan: PlanFile, options: { expectedRevision: number }): Promise<PlanView>;
export declare function answerQuestion(project: string, options: { questionId: string; answer: string | string[]; expectedRevision: number }): Promise<PlanView>;
export declare function decidePlan(project: string, options: { action: 'approve' | 'revise' | 'reject'; note?: string; expectedRevision: number; decidedBy?: string }): Promise<PlanView>;
export declare function formatPlan(view: PlanView): string[];
export declare function planCommand(argv: string[], options?: { run?: string; cwd?: string }): Promise<PlanCommandResult>;
