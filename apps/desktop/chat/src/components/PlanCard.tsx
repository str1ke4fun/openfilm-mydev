'use client';

/**
 * A project's plan (`.film/plan.json`, SPEC-023 §6.7): what the agent means to do to the film, the questions it left
 * for the host, and the decision that lets it go on. Above the composer with the other cards, after the permission
 * and question cards — those are events of the turn running now, the plan is the project's and can wait.
 *
 * Approving, asking for changes and rejecting write the host's decision through the shell (lib/plan-actions); the
 * message that resumes the agent is the chat's own turn (App's sendPlanResume), shown as a notice, not as a message.
 */
import React from 'react';
import { AlertTriangle, Check, ClipboardCheck } from 'lucide-react';
import { useT } from '@/i18n';
import type { PlanQuestion, PlanView } from 'openfilm/plan';
import { CardActions, CardButton, ChoiceRow, ComposerCard } from '@/components/ComposerCard';
import { desktopBridge } from '@/lib/desktop-bridge';
import { answerPlan, decidePlan, planResumeMessage } from '@/lib/plan-actions';
import { refreshProjectPlan } from '@/lib/plan-store';

const FOLD_AT = 8;
const ERRORS_SHOWN = 5;

const STATUS_COLOR: Record<string, string> = {
  draft: 'text-[var(--text-faint)]',
  question_pending: 'text-[var(--warn)]',
  pending: 'text-[var(--text-muted)]',
  approved: 'text-[var(--ok)]',
  rejected: 'text-[var(--err)]',
  expired: 'text-[var(--warn)]',
  invalid: 'text-[var(--err)]',
};

const STATUS_KEY: Record<string, string> = {
  draft: 'plan.status.draft',
  question_pending: 'plan.status.questionPending',
  pending: 'plan.status.pending',
  approved: 'plan.status.approved',
  rejected: 'plan.status.rejected',
  expired: 'plan.status.expired',
  invalid: 'plan.status.invalid',
};

const answerText = (answer: string | string[]): string => (Array.isArray(answer) ? answer.join(', ') : answer);

const seconds = (value: number): string => (Number.isInteger(value) ? `${value}s` : `${Math.round(value * 10) / 10}s`);
const span = (range: [number, number]): string => `${range[0]}–${range[1]}`;

export function PlanCard({
  project,
  view,
  busy,
  folded,
  onResume,
}: {
  project: string;
  view: PlanView;
  /** an agent works in the project now: an answer and a decision wait for it */
  busy: boolean;
  /** a question or permission card of the running turn is up: the plan waits as one line until opened */
  folded: boolean;
  /** send the agent on with this message; false when no turn could be started (the card keeps "Continue") */
  onResume: (text: string, meta: { revision: number; action: 'approve' | 'revise' }) => boolean;
}) {
  const t = useT();
  const [manual, setManual] = React.useState<boolean | null>(null);
  const [wide, setWide] = React.useState(false);
  const [revising, setRevising] = React.useState(false);
  const [note, setNote] = React.useState('');
  const [picks, setPicks] = React.useState<Record<string, { choice?: string; text: string }>>({});
  const [pending, setPending] = React.useState<string | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  /* the revision whose resume message went from this card: no "Continue" for it again */
  const [sent, setSent] = React.useState<number | null>(null);

  const plan = view.plan;
  const status = view.status;
  const revision = view.revision ?? 0;
  const errors = view.problems.filter((problem) => problem.level === 'error');
  if (status === 'absent' || (!plan && !errors.length)) return null;

  const decisions = Array.isArray(plan?.decisions) ? plan.decisions : [];
  const questions = Array.isArray(plan?.questions) ? plan.questions : [];
  const shots = Array.isArray(plan?.shots) ? plan.shots : [];
  const preserve = Array.isArray(plan?.preserve) ? plan.preserve : [];
  const steps = Array.isArray(plan?.steps) ? plan.steps : [];
  const warnings = view.problems.filter((problem) => problem.level === 'warning' && problem.code !== 'freshness-unknown');
  const stale = status === 'expired' || view.freshness.stale;
  const unknown = view.freshness.reason === 'freshness-unknown';
  const answered = new Set(decisions.filter((entry) => entry.questionId && entry.via !== 'timeout').map((entry) => entry.questionId));
  const open = questions.filter((question) => !answered.has(question.id));
  const blocking = open.filter((question) => question.blocking);
  const decision = decisions.filter((entry) => entry.questionId === null && entry.via === 'host').at(-1) ?? null;

  const answers = status === 'pending' || status === 'question_pending';
  const canAnswer = answers && !busy && !stale && !unknown && errors.length === 0;
  const canDecide = status === 'pending' && !busy && !stale && !unknown && errors.length === 0;

  const auto = status !== 'draft';
  const openCard = manual ?? auto;
  const collapsed = folded && !wide ? true : !openCard;
  const toggle = () => {
    if (folded && !wide) { setWide(true); return; }
    setManual(!openCard);
  };

  const brief = plan?.brief;
  const summary = [brief?.duration ? seconds(brief.duration) : null, brief?.ratio ?? null, brief?.kind ?? null]
    .filter(Boolean).join(' · ');

  async function submitAnswer(question: PlanQuestion) {
    const picked = picks[question.id];
    const value = (picked?.choice ?? picked?.text ?? '').trim();
    if (!value) return;
    setPending(`answer:${question.id}`);
    setError(null);
    const outcome = await answerPlan(project, question.id, value, revision);
    setPending(null);
    if (!outcome.ok) { setError(outcome.message); return; }
    setPicks((all) => { const next = { ...all }; delete next[question.id]; return next; });
  }

  function resume(action: 'approve' | 'revise', at: number, reason: string | null): void {
    if (onResume(planResumeMessage(action, at, reason), { revision: at, action })) setSent(at);
    else setError(t('plan.error.resume'));
  }

  async function decide(action: 'approve' | 'revise' | 'reject') {
    setPending(action);
    setError(null);
    const reason = action === 'revise' ? note.trim() : null;
    const outcome = await decidePlan(project, action, reason, revision);
    setPending(null);
    if (!outcome.ok) { setError(outcome.message); return; }
    setRevising(false);
    setNote('');
    if (action === 'reject') return;
    resume(action, outcome.view.revision ?? revision + 1, reason);
  }

  /* the plan was approved (here in an earlier mount, or in another window): the agent is sent on, nothing is written */
  function continueOn() {
    resume('approve', revision, null);
  }

  const statusWord = t(STATUS_KEY[status] ?? 'plan.status.pending');
  const title = folded && !wide ? (answers ? t('plan.waiting') : `${t('plan.title')} · ${statusWord}`) : (
    <>
      {t('plan.title')}
      {brief?.goal ? <span className="font-normal text-[var(--text-muted)]"> · {brief.goal}</span> : null}
      <span aria-live="polite" className={`ml-2 whitespace-nowrap rounded-full border border-[var(--border)] px-1.5 py-[1px] align-[1px] text-[10.5px] font-medium ${STATUS_COLOR[status] ?? 'text-[var(--text-muted)]'}`}>
        {statusWord}
      </span>
    </>
  );

  const actionName = decision ? answerText(decision.answer) : '';
  const decisionKey = actionName === 'approve' ? 'plan.approvedFor' : actionName === 'revise' ? 'plan.revisedFor' : 'plan.rejectedFor';
  const decisionLine = decision
    ? `${t(decisionKey).replace('{revision}', String(view.revision ?? revision))}${decision.at ? ` · ${t('plan.decidedAt').replace('{time}', new Date(decision.at).toLocaleString())}` : ''}`
    : null;
  const staleText = unknown ? t('plan.staleUnknown')
    : view.freshness.changed.length ? t('plan.staleWarning').replace('{files}', view.freshness.changed.join(', '))
    : t('plan.staleGeneric');

  const body = (
    <>
      {summary ? <p className="text-[12px] text-[var(--text-muted)]">{summary}</p> : null}
      {decisionLine ? <p className={`text-[12px] ${actionName === 'approve' ? 'text-[var(--ok)]' : 'text-[var(--err)]'}`}>{decisionLine}</p> : null}
      {decision?.note ? <p className="mt-1 whitespace-pre-wrap break-words text-[12px] text-[var(--text-muted)]">{t('plan.reason').replace('{note}', decision.note)}</p> : null}

      {stale || unknown ? (
        <p className="mt-2 flex items-start gap-1.5 text-[12px] leading-snug text-[var(--warn)]">
          <AlertTriangle size={13} aria-hidden className="mt-[1px] shrink-0" />
          <span className="break-words">{staleText}</span>
        </p>
      ) : null}
      {errors.length ? (
        <div className="mt-2 text-[12px] text-[var(--err)]">
          <p className="font-medium">{t('plan.invalid')}</p>
          <ul className="mt-1 list-disc pl-4">
            {errors.slice(0, ERRORS_SHOWN).map((problem, index) => (
              <li key={`${problem.code}:${index}`} className="break-words">{problem.path ? `${problem.path}: ` : ''}{problem.message}</li>
            ))}
          </ul>
          {errors.length > ERRORS_SHOWN ? <p className="mt-1">{t('plan.invalidMore').replace('{n}', String(errors.length - ERRORS_SHOWN))}</p> : null}
        </div>
      ) : null}
      {warnings.length ? (
        <ul className="mt-2 list-disc pl-4 text-[11.5px] text-[var(--text-faint)]">
          {warnings.slice(0, ERRORS_SHOWN).map((problem, index) => <li key={`${problem.code}:${index}`} className="break-words">{problem.message}</li>)}
        </ul>
      ) : null}

      {shots.length ? (
        <Section title={t('plan.shots').replace('{n}', String(shots.length))}>
          <Folding count={shots.length} more={t('plan.showAll').replace('{n}', String(shots.length))} fewer={t('plan.showFewer')}>
            {shots.map((shot) => (
              <div key={shot.id} className="break-words text-[12px] leading-snug text-[var(--text)]">
                <span className="mr-1.5 font-mono text-[11px] text-[var(--text-faint)]">{shot.id}</span>
                {shot.source ? <span className="font-mono text-[11.5px]">{shot.source}</span> : null}
                {shot.range ? <span className="ml-1.5 text-[var(--text-muted)]">{span(shot.range)}</span> : null}
                {shot.confidence ? <span className="ml-1.5 text-[10.5px] uppercase text-[var(--text-faint)]">{shot.confidence}</span> : null}
                {shot.why ? <div className="text-[11.5px] text-[var(--text-muted)]">{shot.why}</div> : null}
              </div>
            ))}
          </Folding>
        </Section>
      ) : null}

      {preserve.length ? (
        <Section title={t('plan.preserve').replace('{n}', String(preserve.length))}>
          <Folding count={preserve.length} more={t('plan.showAll').replace('{n}', String(preserve.length))} fewer={t('plan.showFewer')}>
            {preserve.map((item, index) => (
              <div key={`${item.clipId}:${index}`} className="break-words text-[12px] leading-snug text-[var(--text)]">
                <span className="mr-1.5 font-mono text-[11px] text-[var(--text-faint)]">{item.clipId}</span>
                {item.reason ?? ''}
                {item.sourceRange ? <span className="ml-1.5 text-[var(--text-muted)]">{span(item.sourceRange)}</span> : null}
                {item.track ? <span className="ml-1.5 font-mono text-[11px] text-[var(--text-faint)]">{item.track}</span> : null}
              </div>
            ))}
          </Folding>
        </Section>
      ) : null}

      {questions.length ? (
        <Section title={t('plan.decision').replace('{n}', String(open.length))}>
          <div className="flex flex-col gap-2.5">
            {questions.map((question) => {
              const answeredBy = decisions.find((entry) => entry.questionId === question.id && entry.via !== 'timeout');
              if (answeredBy) {
                return (
                  <div key={question.id} className="text-[12px] leading-snug">
                    <span className="text-[var(--text-muted)]">{question.header ? `${question.header}: ` : ''}{question.question}</span>
                    <div className="mt-0.5 flex items-start gap-1 text-[var(--ok)]"><Check size={12} aria-hidden className="mt-[2px] shrink-0" /><span className="break-words">{t('plan.answered').replace('{answer}', answerText(answeredBy.answer))}</span></div>
                  </div>
                );
              }
              const picked = picks[question.id];
              const options = Array.isArray(question.options) ? question.options : [];
              const value = (picked?.choice ?? picked?.text ?? '').trim();
              return (
                <div key={question.id} className="flex flex-col gap-1">
                  <div className="text-[12.5px] leading-snug text-[var(--text)]">
                    <span className="text-[var(--text-muted)]">{question.header ? `${question.header}: ` : ''}</span>{question.question}
                  </div>
                  {canAnswer ? (
                    <>
                      {options.length ? (
                        <div className="flex flex-col">
                          {options.map((option) => (
                            <ChoiceRow key={option.label} label={option.label} description={option.description} selected={picked?.choice === option.label}
                              onPick={() => setPicks((all) => ({ ...all, [question.id]: { choice: option.label, text: '' } }))} />
                          ))}
                        </div>
                      ) : null}
                      <div className="flex items-center gap-2">
                        <input
                          value={picked?.text ?? ''}
                          onChange={(event) => setPicks((all) => ({ ...all, [question.id]: { text: event.target.value } }))}
                          onKeyDown={(event) => { if (event.key === 'Enter' && value) { event.preventDefault(); void submitAnswer(question); } }}
                          placeholder={t('plan.answerPlaceholder')}
                          aria-label={question.question}
                          className="h-7 min-w-0 flex-1 rounded-lg border border-[var(--border)] bg-[var(--bg-field)] px-2 text-[12px] text-[var(--text)] outline-none placeholder:text-[var(--text-faint)] focus:border-[var(--border-strong)]"
                        />
                        <CardButton weight="primary" disabled={!value || pending !== null} onClick={() => void submitAnswer(question)}>{t('plan.answer')}</CardButton>
                      </div>
                      {question.blocking ? <p className="text-[11.5px] text-[var(--warn)]">{t('plan.blocking')}</p> : null}
                    </>
                  ) : question.default ? (
                    <div className="text-[12px] text-[var(--text-faint)]">{t('plan.default').replace('{answer}', question.default)}</div>
                  ) : null}
                </div>
              );
            })}
          </div>
        </Section>
      ) : null}

      {steps.length ? (
        <Section title={t('plan.steps').replace('{n}', String(steps.length))}>
          <Folding count={steps.length} more={t('plan.showAll').replace('{n}', String(steps.length))} fewer={t('plan.showFewer')}>
            {steps.map((step, index) => (
              <div key={`${step.id ?? index}`} className="break-words text-[12px] leading-snug text-[var(--text)]">
                {step.id ? <span className="mr-1.5 font-mono text-[11px] text-[var(--text-faint)]">{step.id}</span> : null}
                <span className="font-mono text-[11.5px]">{step.op}</span> <span className="font-mono text-[11.5px] text-[var(--text-muted)]">{step.target}</span>
                {step.destructive ? <span className="ml-1.5 text-[11px] text-[var(--err)]">· {t('plan.destructive')}</span> : null}
                {step.why ? <div className="text-[11.5px] text-[var(--text-muted)]">{step.why}</div> : null}
              </div>
            ))}
          </Folding>
        </Section>
      ) : null}

      {busy && status === 'pending' ? <p className="mt-2 text-[11.5px] text-[var(--text-faint)]">{t('plan.busy')}</p> : null}
      {error ? <p role="alert" className="mt-2 break-words text-[12px] text-[var(--err)]">{error}</p> : null}
    </>
  );

  return (
    <ComposerCard
      role="dialog"
      ariaLabel={t('plan.title')}
      icon={<ClipboardCheck size={14} />}
      title={title}
      body={body}
      bodyMax="max-h-[40vh]"
      collapse={{ collapsed, onToggle: toggle, label: t(collapsed ? 'plan.expand' : 'plan.collapse') }}
    >
      {stale || unknown ? (
        <CardActions>
          <CardButton weight="secondary" onClick={() => void refreshProjectPlan(project)}>{t('plan.reload')}</CardButton>
        </CardActions>
      ) : null}
      {status === 'invalid' ? (
        <CardActions>
          <CardButton weight="secondary" onClick={() => { void desktopBridge()?.revealPath(`${project.replace(/[\\/]+$/, '')}/.film/plan.json`); }}>{t('plan.openJson')}</CardButton>
        </CardActions>
      ) : null}

      {status === 'question_pending' && blocking.length ? (
        <p className="mt-3 text-[11.5px] text-[var(--warn)]">{t('plan.blockingDecision')}</p>
      ) : null}

      {canDecide ? (
        revising ? (
          <div className="mt-3 flex flex-col gap-2">
            <textarea
              value={note}
              onChange={(event) => setNote(event.target.value)}
              placeholder={t('plan.revisePlaceholder')}
              aria-label={t('plan.reviseTitle')}
              rows={3}
              className="min-h-[64px] w-full resize-y rounded-lg border border-[var(--border)] bg-[var(--bg-field)] px-2.5 py-2 text-[12.5px] leading-relaxed text-[var(--text)] outline-none placeholder:text-[var(--text-faint)] focus:border-[var(--border-strong)]"
            />
            <CardActions className="mt-0">
              <CardButton weight="quiet" onClick={() => { setRevising(false); setNote(''); }}>{t('plan.cancel')}</CardButton>
              <CardButton weight="primary" disabled={!note.trim() || pending !== null} onClick={() => void decide('revise')}>{t('plan.sendRevision')}</CardButton>
            </CardActions>
          </div>
        ) : (
          <CardActions>
            <CardButton weight="quiet" disabled={pending !== null} onClick={() => void decide('reject')}>{t('plan.reject')}</CardButton>
            <CardButton weight="secondary" disabled={pending !== null} onClick={() => setRevising(true)}>{t('plan.revise')}</CardButton>
            <CardButton weight="primary" disabled={pending !== null} onClick={() => void decide('approve')}>{t('plan.approve')}</CardButton>
          </CardActions>
        )
      ) : null}

      {status === 'approved' && sent !== view.revision ? (
        <CardActions>
          <CardButton weight="secondary" disabled={busy} onClick={continueOn}>{t('plan.resume')}</CardButton>
        </CardActions>
      ) : null}
    </ComposerCard>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="mt-3">
      <h4 className="mb-1 text-[11px] font-medium uppercase tracking-wide text-[var(--text-faint)]">{title}</h4>
      {children}
    </section>
  );
}

/** A list longer than FOLD_AT rows says how many there are and shows them all on request. */
function Folding({ count, more, fewer, children }: { count: number; more: string; fewer: string; children: React.ReactNode }) {
  const [all, setAll] = React.useState(false);
  const rows = React.Children.toArray(children);
  return (
    <>
      <div className="flex flex-col gap-1">{all ? rows : rows.slice(0, FOLD_AT)}</div>
      {count > FOLD_AT ? (
        <button type="button" onClick={() => setAll((value) => !value)} className="mt-1 text-[11.5px] text-[var(--text-muted)] underline underline-offset-2 hover:text-[var(--text)]">
          {all ? fewer : more}
        </button>
      ) : null}
    </>
  );
}
