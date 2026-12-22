/**
 * A project's plan (`.film/plan.json`) watched for the chat (SPEC-023 §6.3): the plan view a host reads, pushed when
 * the file changes. It only reads the project's files; it never answers or decides a plan, and it knows nothing of
 * agents.
 *
 *   createPlanWatcher(project, send) → { start, stop, refresh }
 *
 * `send({ project, view })` is called when the plan file's hash changes (not for the first read `start` returns).
 * A read that fails becomes the view's own `invalid` / `absent`; nothing here throws because a person is still
 * writing the plan. `fs.watch` where it works, and a stat/hash poll beneath it for events it misses or no `.film`
 * folder to watch yet.
 */
import { existsSync, watch } from 'node:fs';
import { join } from 'node:path';
import { planView } from 'openfilm/plan';

/** How often the plan is read regardless of `fs.watch`: events can be missed, and some editors rename over the file. */
const POLL_MS = 750;

/**
 * @param {string} project the project root
 * @param {(event: { project: string, view: any }) => void} send
 * @param {{ read?: (project: string) => Promise<any>, listen?: typeof watch, pollMs?: number }} [options]
 */
export function createPlanWatcher(project, send, { read = planView, listen = watch, pollMs = POLL_MS } = {}) {
  let handle = null, timer = null, stopped = false, started = false;
  let watched = null, hash = null, view = null;
  let busy = false, queued = false;

  const target = () => {
    try { return existsSync(join(project, '.film')) ? join(project, '.film') : project; }
    catch { return project; }
  };

  const arm = () => {
    const next = target();
    if (handle && next === watched) return;
    if (handle) { try { handle.close(); } catch { /* already gone */ } handle = null; }
    watched = next;
    try { handle = listen(next, { persistent: false }, () => { void check(); }); }
    catch { handle = null; /* poll only */ }
  };

  /** A failed read is a view of this watcher's own: the card shows it as invalid, never as a crash. */
  const failed = (error) => ({
    project, plan: null, status: 'invalid', revision: null, planHash: hash,
    problems: [{ level: 'error', code: 'read-failed', message: String(error?.message ?? error) }],
    freshness: { stale: false, changed: [], baseRev: null }, updatedAt: null,
  });

  async function readOnce(emit) {
    if (busy) { queued = true; return view; }
    busy = true;
    queued = false;
    let next;
    try { next = await read(project); }
    catch (e) { next = failed(e); }
    busy = false;
    if (stopped) return view;
    const changed = started && next.planHash !== hash;
    hash = next.planHash;
    view = next;
    arm();
    if (emit && changed) send({ project, view: next });
    if (queued) { queued = false; return await readOnce(emit); }
    return next;
  }

  const check = () => readOnce(true);

  return {
    /** The first read, then watching. The first read is not sent: `start` returns it. */
    async start() {
      if (stopped) return view;
      if (started) return await readOnce(true);
      started = true;
      const first = await readOnce(false);
      if (!stopped) { timer = setInterval(() => { void check(); }, pollMs); timer.unref?.(); }
      return first;
    },
    /** Read now and send the view when it changed. */
    refresh() { return readOnce(true); },
    stop() {
      stopped = true;
      if (handle) { try { handle.close(); } catch { /* already gone */ } handle = null; }
      if (timer) { clearInterval(timer); timer = null; }
      watched = null;
    },
  };
}
