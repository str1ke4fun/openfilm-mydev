// @ts-check
/**
 * The optional `ranges` summary on a card entry: how many proposals a file has, how many are confirmed, how many
 * clips of the film use it, and how many derived assets came from it. The counts are read from evidence and the film
 * each time, never accumulated: a card that missed a summary is repaired by the next `index`, `propose` or `derive`.
 * The entry keeps every field this writer does not know (SPEC-019 §7.2).
 */
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { analysisDir } from './breakdown-host.mjs';
import { openCards } from './cards-store.mjs';
import { openProposals, readProposalEvidence } from './proposals-store.mjs';
import { projectUsage } from './workspace.mjs';

/** @typedef {{ confirmed: number, used: number, proposed: number, derived: number }} RangeSummary */

/** @param {string} sha256 */
const sb = (sha256) => String(sha256 ?? '').toLowerCase();

/**
 * Derived assets by the sha of their parent. `.film/derived.json` stores them keyed by id; a missing or unreadable
 * index means no derived assets, not an error.
 * @param {string} project
 * @returns {Promise<Map<string, number>>}
 */
async function derivedByParent(project) {
  /** @type {Map<string, number>} */
  const out = new Map();
  /** @type {any} */
  let index;
  try {
    index = JSON.parse(await readFile(join(project, '.film', 'derived.json'), 'utf8'));
  } catch {
    return out;
  }
  const stored = index?.assets;
  const assets = Array.isArray(stored) ? stored : Object.values(stored ?? {});
  for (const asset of assets) {
    const sha = sb(asset?.derivedFrom?.sha256);
    if (sha) out.set(sha, (out.get(sha) ?? 0) + 1);
  }
  return out;
}

/**
 * Proposal counts by source sha: confirmed and materialized proposals count as confirmed; only `proposed` counts as
 * proposed. Rejected proposals are not part of the card.
 * @param {string} project
 * @returns {Promise<Map<string, { confirmed: number, proposed: number }>>}
 */
async function proposalsBySource(project) {
  /** @type {Map<string, { confirmed: number, proposed: number }>} */
  const out = new Map();
  /** @type {string[]} */
  let shas = [];
  try {
    shas = await readdir(analysisDir(project));
  } catch {
    return out;
  }
  const book = await openProposals(project);
  for (const sha of shas) {
    if (!/^[0-9a-f]{64}$/i.test(sha)) continue;
    for (const proposal of await readProposalEvidence(project, sha)) {
      const status = book.get(proposal.id)?.status ?? 'proposed';
      if (status === 'rejected') continue;
      const counts = out.get(sb(sha)) ?? { confirmed: 0, proposed: 0 };
      if (status === 'proposed') counts.proposed += 1;
      else counts.confirmed += 1;
      out.set(sb(sha), counts);
    }
  }
  return out;
}

/**
 * Every card's summary, by project path. Only paths the cards index knows get one: a summary without a card would
 * invent an entry.
 * @param {string} project
 * @returns {Promise<Map<string, RangeSummary>>}
 */
export async function rangeSummaries(project) {
  const cards = await openCards(project);
  const proposals = await proposalsBySource(project);
  const derived = await derivedByParent(project);
  const used = projectUsage(project).byPath;
  /** @type {Map<string, RangeSummary>} */
  const out = new Map();
  for (const [path, entry] of Object.entries(cards.raw.media ?? {})) {
    const sha = sb(entry?.sha256);
    if (!sha) continue;
    const counts = proposals.get(sha) ?? { confirmed: 0, proposed: 0 };
    out.set(path, { confirmed: counts.confirmed, used: used.get(path) ?? 0, proposed: counts.proposed, derived: derived.get(sha) ?? 0 });
  }
  return out;
}

/**
 * Write the summaries onto the cards, keeping every other field. Cards with nothing to say (no proposal, no use, no
 * derived asset) are left as they are.
 * @param {string} project
 * @returns {Promise<{ file: string, updated: number, summaries: Map<string, RangeSummary> }>}
 */
export async function refreshRangeSummaries(project) {
  const summaries = await rangeSummaries(project);
  const cards = await openCards(project);
  let updated = 0;
  for (const [path, entry] of Object.entries(cards.raw.media ?? {})) {
    const summary = summaries.get(path);
    if (!summary) continue;
    if (JSON.stringify(entry.ranges) === JSON.stringify(summary)) continue;
    cards.set(path, { ranges: summary });
    updated += 1;
  }
  if (updated) await cards.flush();
  return { file: cards.file, updated, summaries };
}
