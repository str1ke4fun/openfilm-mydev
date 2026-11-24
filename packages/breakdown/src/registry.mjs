// Capability descriptors and the registry. A capability is a pure function plus
// metadata; the registry validates descriptors, rejects duplicates and resolves
// dependencies in depth-first order. Adding a capability never changes the core.
import { COST_LEVELS } from './budget.mjs';

/** @typedef {'exact' | 'estimated' | 'model' | 'hypothesis' | 'unsupported' | 'unverified'} Confidence */
/** @typedef {'S' | 'M' | 'L' | 'XL'} Cost */
/** @typedef {{ id: string, version: number }} Method */

/**
 * @typedef {{
 *   id: string,
 *   version: number,
 *   inputs: string[],
 *   outputs: string[],
 *   cost: Cost,
 *   confidenceCap: Confidence,
 *   failureModes: string[],
 *   deps: string[],
 *   run: (ctx: any) => Promise<import('./schema/index.mjs').EvidenceRecord[]>
 * }} Capability
 */

const CONFIDENCE = new Set(['exact', 'estimated', 'model', 'hypothesis', 'unsupported', 'unverified']);

/**
 * @param {Capability} cap
 */
function validateCapability(cap) {
  if (!cap || typeof cap !== 'object') throw new Error('capability must be an object');
  if (typeof cap.id !== 'string' || cap.id.length === 0) throw new Error('capability.id must be a non-empty string');
  if (!Number.isInteger(cap.version) || cap.version < 1) throw new Error(`capability ${cap.id}: version must be a positive integer`);
  if (!Array.isArray(cap.inputs)) throw new Error(`capability ${cap.id}: inputs must be an array`);
  if (!Array.isArray(cap.outputs)) throw new Error(`capability ${cap.id}: outputs must be an array`);
  if (!COST_LEVELS.includes(cap.cost)) throw new Error(`capability ${cap.id}: unknown cost ${cap.cost}`);
  if (!CONFIDENCE.has(cap.confidenceCap)) throw new Error(`capability ${cap.id}: unknown confidenceCap ${cap.confidenceCap}`);
  if (!Array.isArray(cap.failureModes)) throw new Error(`capability ${cap.id}: failureModes must be an array`);
  if (!Array.isArray(cap.deps)) throw new Error(`capability ${cap.id}: deps must be an array`);
  if (typeof cap.run !== 'function') throw new Error(`capability ${cap.id}: run must be a function`);
}

export class Registry {
  constructor() {
    /** @type {Map<string, Capability>} */
    this.byId = new Map();
  }

  /**
   * @param {Capability} cap
   * @returns {this}
   */
  register(cap) {
    validateCapability(cap);
    if (this.byId.has(cap.id)) throw new Error(`capability already registered: ${cap.id}`);
    this.byId.set(cap.id, cap);
    return this;
  }

  /** @param {string} id */
  has(id) {
    return this.byId.has(id);
  }

  /**
   * @param {string} id
   * @returns {Capability}
   */
  get(id) {
    const cap = this.byId.get(id);
    if (!cap) throw new Error(`unknown capability: ${id}`);
    return cap;
  }

  /** @returns {Capability[]} */
  list() {
    return [...this.byId.values()];
  }

  /**
   * Resolve a list of capability ids into run order, including dependencies.
   * @param {string[]} ids
   * @returns {Capability[]}
   */
  order(ids) {
    /** @type {Capability[]} */
    const out = [];
    /** @type {Set<string>} */
    const done = new Set();
    /** @type {Set<string>} */
    const active = new Set();
    /** @param {string} id */
    const visit = (id) => {
      if (done.has(id)) return;
      if (active.has(id)) throw new Error(`capability dependency cycle at ${id}`);
      const cap = this.get(id);
      active.add(id);
      for (const dep of cap.deps) visit(dep);
      active.delete(id);
      done.add(id);
      out.push(cap);
    };
    for (const id of ids) visit(id);
    return out;
  }
}
