/**
 * The chat's way to a project's plan (`.film/plan.json`, SPEC-023 §6.4):
 *
 *   desktop:plan:watch   { project } → { ok, view }   read the plan and start (or share) its watcher
 *   desktop:plan:unwatch { project } → { ok }         stop hearing about it (the last page to stop ends the watcher)
 *   desktop:plan:read    { project } → { ok, view }   the plan as it is now, watching or not
 *   desktop:plan:answer  { project, questionId, answer, expectedRevision } → { ok, view } | { ok: false, code }
 *   desktop:plan:decide  { project, action, note?, expectedRevision } → { ok, view } | { ok: false, code }
 *   desktop:plan:event   { project, view }            told to each page watching it when the file changes
 *
 * `project` is a folder Studio has as a project, and only that: the page cannot point the app at any other folder.
 * Writes refuse while an agent works in the project, so an approval and an agent's own write cannot cross. The
 * decisions are written here; the message that resumes the agent is the page's (plan-actions.ts in the chat).
 */
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { PlanError, answerQuestion, decidePlan, planView } from 'openfilm/plan';
import { createPlanWatcher } from './plan-watch.mjs';

/**
 * @param {import('electron').IpcMain} ipcMain * @param {{ trusted: (event: any) => boolean, projects: () => Promise<string[]>,
 *           isAgentWorking?: (project: string) => boolean, log?: (line: string) => void,
 *           pollMs?: number, createWatcher?: typeof createPlanWatcher }} opts
 */
export function registerPlanIpc(ipcMain, {
  trusted, projects = async () => [], isAgentWorking = () => false, log = () => {},
  pollMs, createWatcher = createPlanWatcher,
}) {
  /* the projects Studio has, asked again when a path is not among them (a project opened a moment ago) */
  let known = new Set();
  const project = async (path) => {
    if (typeof path !== 'string' || !path) throw new Error('which project?');
    const want = resolve(path);
    if (!known.has(want)) known = new Set((await projects()).map((p) => resolve(p)));
    if (!known.has(want)) throw new Error('not a project of Studio\'s');
    if (!existsSync(join(want, 'film.html'))) throw new Error('not a project');
    return want;
  };

  /** @type {Map<string, { watcher: any, view: any, senders: Set<any>, cleanup: Map<any, () => void> }>} */
  const entries = new Map();

  const unsubscribe = (path, sender) => {
    const entry = entries.get(path);
    if (!entry) return;
    entry.cleanup.get(sender)?.();
    entry.cleanup.delete(sender);
    entry.senders.delete(sender);
    if (entry.senders.size) return;
    entry.watcher?.stop();
    entries.delete(path);
  };

  const subscribe = (path, sender) => {
    let entry = entries.get(path);
    if (!entry) {
      entry = { watcher: null, view: null, senders: new Set(), cleanup: new Map() };
      const made = entry;
      made.watcher = createWatcher(path, (event) => {
        made.view = event.view;
        for (const page of made.senders) {
          if (page.isDestroyed()) { unsubscribe(path, page); continue; }
          try { page.send('desktop:plan:event', event); } catch { unsubscribe(path, page); }
        }
      }, pollMs === undefined ? undefined : { pollMs });
      entries.set(path, made);
    }
    if (!entry.senders.has(sender)) {
      entry.senders.add(sender);
      if (typeof sender.once === 'function') {
        const gone = () => unsubscribe(path, sender);
        sender.once('destroyed', gone);
        entry.cleanup.set(sender, () => { try { sender.removeListener?.('destroyed', gone); } catch { /* gone */ } });
      }
    }
    return entry;
  };

  /* the watcher reads too: after a write, the new view reaches the pages watching before the answer is returned */
  const nudge = (path) => {
    const reading = entries.get(path)?.watcher?.refresh();
    if (reading) reading.catch(() => {});
  };

  const handle = (channel, fn) => ipcMain.handle(channel, async (event, opts) => {
    if (!trusted(event)) throw new Error('not the window\'s page');
    try { return await fn(event, opts ?? {}); }
    catch (e) {
      log(`plan: ${e instanceof Error ? e.message : String(e)}\n`);
      if (e instanceof PlanError) return { ok: false, code: e.code, error: e.message };
      throw e;
    }
  });

  handle('desktop:plan:watch', async (event, { project: path }) => {
    const dir = await project(path);
    const entry = subscribe(dir, event.sender);
    if (!entry.view) entry.view = await entry.watcher.start();
    return { ok: true, view: entry.view };
  });

  handle('desktop:plan:unwatch', async (event, { project: path }) => {
    const dir = await project(path);
    unsubscribe(dir, event.sender);
    return { ok: true };
  });

  handle('desktop:plan:read', async (_event, { project: path }) => ({ ok: true, view: await planView(await project(path)) }));

  handle('desktop:plan:answer', async (event, { project: path, questionId, answer, expectedRevision }) => {
    const dir = await project(path);
    if (isAgentWorking(dir)) return { ok: false, code: 'agent-busy', error: 'The agent is still working in this project.' };
    const view = await answerQuestion(dir, { questionId, answer, expectedRevision });
    nudge(dir);
    return { ok: true, view };
  });

  handle('desktop:plan:decide', async (event, { project: path, action, note, expectedRevision }) => {
    const dir = await project(path);
    if (isAgentWorking(dir)) return { ok: false, code: 'agent-busy', error: 'The agent is still working in this project.' };
    const view = await decidePlan(dir, { action, note: typeof note === 'string' ? note : undefined, expectedRevision });
    nudge(dir);
    return { ok: true, view };
  });

  return {
    /** Every watcher stopped: the window is closing, or the app quitting. */
    stop() {
      for (const entry of entries.values()) entry.watcher?.stop();
      entries.clear();
    },
  };
}
