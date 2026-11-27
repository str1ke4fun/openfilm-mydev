// @ts-check
/**
 * `.film/proposals.json`: the status read model of range proposals (`range-proposal-index/0`). The proposals
 * themselves are immutable evidence under `.film/analysis/<sha>/range.proposal/`; this file records only what was
 * decided about them. A missing or unreadable read model rebuilds every proposal as `proposed`: a lost index never
 * invents a decision.
 */
import { mkdir, readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { writeAtomic } from '../studio/server/atomic.mjs';
import { analysisDir } from './breakdown-host.mjs';

export const PROPOSALS_SCHEMA = 'range-proposal-index/0';
export const PROPOSALS_VERSION = 1;

/** The statuses a proposal may hold, and the moves out of each one (SPEC-019 §8.1). */
export const TRANSITIONS = Object.freeze(/** @type {Record<string, string[]>} */ ({
  proposed: ['confirmed', 'rejected'],
  confirmed: ['materialized', 'stale'],
  materialized: ['stale'],
  stale: ['confirmed'],
  rejected: [],
}));

/** @typedef {{ proposalId: string, status: string, decidedBy?: string, decidedAt?: string, because?: string,
 *   derivedIds: string[], updatedAt: string, [field: string]: any }} ProposalEntry */
/** @typedef {{ schema: string, updatedAt?: string, proposals: Record<string, ProposalEntry>, [field: string]: any }} ProposalBook */

/** @param {string} project */
export const proposalsFile = (project) => join(project, '.film', 'proposals.json');

/** @param {string} project @param {string} sha256 */
export const proposalEvidenceDir = (project, sha256) => join(analysisDir(project), String(sha256).toLowerCase(), 'range.proposal');

/**
 * @param {{ now?: number }} [options]
 * @returns {ProposalBook}
 */
export function emptyProposals({ now = Date.now() } = {}) {
  return { schema: PROPOSALS_SCHEMA, updatedAt: new Date(now).toISOString(), proposals: {} };
}

/** @param {unknown} raw @returns {raw is ProposalBook} */
function isBook(raw) {
  return Boolean(raw) && typeof raw === 'object' && /** @type {any} */ (raw).schema === PROPOSALS_SCHEMA
    && /** @type {any} */ (raw).proposals && typeof /** @type {any} */ (raw).proposals === 'object';
}

/** @param {any} entry @returns {ProposalEntry} */
function entryOf(entry) {
  return {
    proposalId: String(entry?.proposalId ?? ''),
    status: typeof entry?.status === 'string' ? entry.status : 'proposed',
    ...(entry?.decidedBy ? { decidedBy: String(entry.decidedBy) } : {}),
    ...(entry?.decidedAt ? { decidedAt: String(entry.decidedAt) } : {}),
    ...(entry?.because ? { because: String(entry.because) } : {}),
    derivedIds: Array.isArray(entry?.derivedIds) ? entry.derivedIds.map(String) : [],
    updatedAt: typeof entry?.updatedAt === 'string' ? entry.updatedAt : new Date().toISOString(),
  };
}

/**
 * Every proposal evidence file for one source, in id order. Files are read directly: the evidence store keeps one
 * set per (source, cap), and every proposal is a set of its own.
 * @param {string} project @param {string} sha256
 * @returns {Promise<any[]>} the `range-proposal/0` payloads, each with its `evidenceId`
 */
export async function readProposalEvidence(project, sha256) {
  const dir = proposalEvidenceDir(project, sha256);
  /** @type {string[]} */
  let names;
  try {
    names = await readdir(dir);
  } catch {
    return [];
  }
  /** @type {Map<string, { file: string, proposal: any }>} */
  const latest = new Map();
  for (const name of names.filter((entry) => entry.endsWith('.json')).sort()) {
    try {
      const set = JSON.parse(await readFile(join(dir, name), 'utf8'));
      for (const record of set?.records ?? []) {
        if (record?.cap !== 'range.proposal' || !record?.l?.id) continue;
        latest.set(String(record.l.id), { file: name, proposal: { ...record.l, evidenceId: record.evidenceId } });
      }
    } catch { /* a half-written or foreign file is skipped, not fatal */ }
  }
  return [...latest.values()]
    .sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0))
    .map(({ proposal }) => proposal);
}

/**
 * One proposal evidence payload by id, wherever its source lives.
 * @param {string} project @param {string} proposalId
 * @returns {Promise<any | null>}
 */
export async function findProposalEvidence(project, proposalId) {
  /** @type {string[]} */
  let shas = [];
  try {
    shas = await readdir(analysisDir(project));
  } catch {
    return null;
  }
  for (const sha of shas) {
    if (!/^[0-9a-f]{64}$/i.test(sha)) continue;
    const hit = (await readProposalEvidence(project, sha)).find((proposal) => proposal.id === proposalId);
    if (hit) return hit;
  }
  return null;
}

/**
 * The read model rebuilt from evidence: every proposal comes back `proposed`, with no decisions.
 * @param {string} project
 * @returns {Promise<ProposalBook>}
 */export async function rebuildProposals(project) {
  /** @type {Record<string, ProposalEntry>} */
  const proposals = {};
  /** @type {string[]} */
  let shas = [];
  try {
    shas = await readdir(analysisDir(project));
  } catch { /* no analysis yet */ }
  for (const sha of shas) {
    if (!/^[0-9a-f]{64}$/i.test(sha)) continue;
    for (const proposal of await readProposalEvidence(project, sha)) {
      proposals[proposal.id] = {
        proposalId: proposal.id,
        status: 'proposed',
        derivedIds: [],
        updatedAt: typeof proposal.createdAt === 'string' ? proposal.createdAt : new Date().toISOString(),
      };
    }
  }
  return { schema: PROPOSALS_SCHEMA, updatedAt: new Date().toISOString(), proposals };
}

/**
 * Open the read model for one write session. `corrupt` says the file was there but unreadable; its proposals were
 * then rebuilt as `proposed`.
 * @param {string} project
 * @returns {Promise<{
 *   raw: ProposalBook, file: string, corrupt: boolean,
 *   get(proposalId: string): ProposalEntry | undefined,
 *   set(proposalId: string, entry: Partial<ProposalEntry>): void,
 *   flush(): Promise<string>
 * }>}
 */
export async function openProposals(project) {
  const file = proposalsFile(project);
  /** @type {ProposalBook} */
  let raw;
  let corrupt = false;
  try {
    const text = await readFile(file, 'utf8');
    const parsed = JSON.parse(text);
    if (isBook(parsed)) raw = parsed;
    else {
      raw = emptyProposals();
      corrupt = true;
    }
  } catch (error) {
    raw = emptyProposals();
    corrupt = /** @type {NodeJS.ErrnoException} */ (error).code !== 'ENOENT';
  }
  if (corrupt) {
    const rebuilt = await rebuildProposals(project);
    raw.proposals = { ...rebuilt.proposals, ...raw.proposals };
  }
  for (const [id, entry] of Object.entries(raw.proposals)) raw.proposals[id] = entryOf(entry);
  let dirty = false;

  return {
    raw,
    file,
    corrupt,
    /** @param {string} proposalId */
    get(proposalId) {
      return raw.proposals[proposalId];
    },
    /** Merge one entry; fields this writer does not know are kept. @param {string} proposalId @param {Partial<ProposalEntry>} entry */
    set(proposalId, entry) {
      raw.proposals[proposalId] = entryOf({ ...(raw.proposals[proposalId] ?? { proposalId }), ...entry, proposalId });
      dirty = true;
    },
    /** @returns {Promise<string>} */
    async flush() {
      if (!dirty) return file;
      raw.schema = PROPOSALS_SCHEMA;
      raw.updatedAt = new Date().toISOString();
      await mkdir(join(project, '.film'), { recursive: true });
      await writeAtomic(file, `${JSON.stringify(raw, null, 2)}\n`);
      dirty = false;
      return file;
    },
  };
}

/**
 * Store one proposal as immutable evidence: `cap: range.proposal`, its payload in `l`. The id names the file, so
 * every proposal has a set of its own.
 * @param {string} project
 * @param {{ sha256: string, duration: number }} source
 * @param {any} proposal a `range-proposal/0` payload
 * @returns {Promise<string>} the file written
 */
export async function writeProposalEvidence(project, source, proposal) {
  const dir = proposalEvidenceDir(project, source.sha256);
  const file = join(dir, `${proposal.id}.v1.json`);
  const set = {
    schema: 'evidence/0',
    source: { sha256: String(source.sha256).toLowerCase(), duration: Math.max(0, Number(source.duration) || 0) },
    version: 1,
    records: [
      {
        evidenceId: proposal.id,
        cap: 'range.proposal',
        target: { type: 'range', t0: proposal.range.t0, t1: proposal.range.t1 },
        paramsHash: proposal.id,
        method: { id: 'range.proposal', version: 1 },
        confidence: proposal.confidence,
        l: proposal,
      },
    ],
    relations: [],
  };
  await mkdir(dir, { recursive: true });
  await writeAtomic(file, `${JSON.stringify(set, null, 2)}\n`);
  return file;
}
